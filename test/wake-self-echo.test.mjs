// 「自我回显」守卫（2026-12-01 用户现场：ack 之后我们还是被自己的评论叫醒）。
//
// 现场：处理完一个 issue 的动作是「回评 + 打标签」。若这两步的**顺序**是
// 先 watch_ack、后 github 回评，那么评论数会变（2 → 3）⇒ `issueCursor()` 的
// comments 计数变 ⇒ 指纹变 ⇒ handled.cursor ≠ 当前 cursor ⇒ 决策房判 fresh
// ⇒ 立刻叫醒自己；醒来再评论一次 ⇒ 无限循环。
//
// 判据：「最后一条评论的作者是本人」⇒ 当前版本就是我们处理完的版本，判 handled。
// 反向：最后一条是对方 ⇒ 正常唤醒；查不到评论 ⇒ 保持唤醒（宁可多叫一次，不静默）。
import assert from 'node:assert/strict'
import test from 'node:test'

import { tempDir } from './fixtures/tmpdir.mjs'

process.env.DSH_SUPERAGENT_STATE = tempDir('zhuli-wake-self-echo-')
process.env.DSH_SUPERAGENT_NO_POLL = '1'
process.env.DSH_SUPERAGENT_OFFLINE = '1'

const { __test, apply } = await import('../lib/index.js?wake-self-echo=' + Date.now())
const { issueCursor } = await import('../lib/rooms/data-provider.js')
const { DEFAULT_ACK_LABEL } = await import('../lib/watch.js')

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const parsed = (items) => ({ status: 200, etag: null, body: JSON.stringify(items) })

const issue = (n, over = {}) => ({
  number: n,
  title: 't' + n,
  body: '',
  state: 'open',
  user: { login: 'u' },
  labels: [{ name: DEFAULT_ACK_LABEL }],
  assignees: [],
  comments: 0,
  html_url: 'https://github.com/o/r/issues/' + n,
  updated_at: '2026-12-01T00:00:00Z',
  ...over,
})

function makeCtx() {
  const agent = { status: 'idle', followup: () => {} }
  return {
    tools: { register() {} },
    webServer: { register: () => () => {} },
    agents: { currentInitiator: () => ({ id: 's1' }), get: () => agent },
    get: () => null,
    effect: (fn) => fn(),
    inject: () => {},
  }
}

function makeEntry(id, over = {}) {
  const entry = {
    id,
    repo: 'o/r',
    provider: 'github',
    sessionId: 's1',
    intervalSec: 60,
    enabled: true,
    observe: false,
    ackLabel: DEFAULT_ACK_LABEL,
    batchLimit: 5,
    wakeTimes: [],
    history: [],
    filters: { labels: [], ignoreLabels: [], skipBots: false, skipDrafts: false, skipClosed: false },
    watermarkVersion: 2,
    round: 1,
    obs: {},
    ...over,
  }
  const state = __test.readState()
  state.watchers = state.watchers || {}
  state.watchers[entry.id] = entry
  __test.writeState(state)
  return entry
}

function captureWake(sent) {
  return (ctx, sessionId, text, onSettled) => {
    sent.push(text)
    if (onSettled) onSettled({ ok: true })
    return { ok: true }
  }
}

/** 一条「已处置」的 obs 行：delivered 与 handled 都对齐到 ack 那一刻的 cursor。 */
function handledRow(cursor, round = 2) {
  return {
    cursor,
    delivered: { cursor, round: 1, at: '2026-12-01T00:00:00Z' },
    handled: { cursor, round, at: '2026-12-01T00:00:00Z' },
    retries: 0,
    round,
  }
}

/** 注入一个假的「拉最后评论」：只给第一条打 lastComment。 */
function fakeLastComment(info) {
  const calls = []
  const fn = async (repo, items) => {
    calls.push(items.map((item) => item.number))
    if (info) items[0].lastComment = { login: 'me', at: '2026-12-01T01:00:00Z', self: info.self, images: [] }
  }
  fn.calls = calls
  return fn
}

test('已 ack 后我们自己又回评：不唤醒（这就是「被自己的评论叫醒」）', async () => {
  const sent = []
  const ctx = makeCtx()
  apply(ctx)
  // ack 那一刻：comments=2
  const before = issue(9, { comments: 2 })
  // 现在：我们又回了一评 → comments=3，最后一条作者是本人
  const after = issue(9, { comments: 3 })
  const entry = makeEntry('o/echo1#s1', {
    obs: { 'issue:9': handledRow(issueCursor(before, { ackLabel: DEFAULT_ACK_LABEL })) },
  })
  const lastComment = fakeLastComment({ self: true })

  await __test.pollWithItems(ctx, entry, 60000, parsed([after]), null, {
    wake: captureWake(sent), fetchLastComments: lastComment,
  })
  await wait(30)

  assert.equal(sent.length, 0, '自己的回评不许把自己叫醒：' + (sent[0] || ''))
  assert.equal(lastComment.calls.length, 1, '应该查一次最后一条评论')
  assert.equal(entry.filterCounts['已 ack'], 1, '仍然要记账')
})

test('反向：对方回评时照常唤醒（不能被守卫吞掉）', async () => {
  const sent = []
  const ctx = makeCtx()
  apply(ctx)
  const before = issue(9, { comments: 2 })
  const after = issue(9, { comments: 3 })
  const entry = makeEntry('o/echo2#s1', {
    obs: { 'issue:9': handledRow(issueCursor(before, { ackLabel: DEFAULT_ACK_LABEL })) },
  })

  await __test.pollWithItems(ctx, entry, 60000, parsed([after]), null, {
    wake: captureWake(sent), fetchLastComments: fakeLastComment({ self: false }),
  })
  await wait(30)

  assert.equal(sent.length, 1, '对方回评必须唤醒（ack 不是话题终结）')
})

test('反向：查不到最后评论时保持唤醒（宁可多叫一次，不静默）', async () => {
  const sent = []
  const ctx = makeCtx()
  apply(ctx)
  const before = issue(9, { comments: 2 })
  const after = issue(9, { comments: 3 })
  const entry = makeEntry('o/echo3#s1', {
    obs: { 'issue:9': handledRow(issueCursor(before, { ackLabel: DEFAULT_ACK_LABEL })) },
  })
  // info=null → 不写 lastComment（探针失败 / 无权限的形状）
  const probe = fakeLastComment(null)

  await __test.pollWithItems(ctx, entry, 60000, parsed([after]), null, {
    wake: captureWake(sent), fetchLastComments: probe,
  })
  await wait(30)

  assert.equal(sent.length, 1, '探测失败不能变成静默丢消息')
})

test('反向：还没 ack（只有 delivered）时自己的回评仍唤醒', async () => {
  // 守卫只看 handled：没有 ack 就说明「没表态处理完」，自己的回评也不该被吞
  // （这条同时保证守卫不会把普通的「我们自己更新了 issue 正文」静默掉）。
  const sent = []
  const ctx = makeCtx()
  apply(ctx)
  const before = issue(9, { comments: 2 })
  const after = issue(9, { comments: 3 })
  const entry = makeEntry('o/echo4#s1', {
    obs: {
      'issue:9': {
        cursor: issueCursor(before, { ackLabel: DEFAULT_ACK_LABEL }),
        delivered: { cursor: issueCursor(before, { ackLabel: DEFAULT_ACK_LABEL }), round: 1, at: '2026-12-01T00:00:00Z' },
        handled: null,
        retries: 0,
        round: 1,
      },
    },
  })

  await __test.pollWithItems(ctx, entry, 60000, parsed([after]), null, {
    wake: captureWake(sent), fetchLastComments: fakeLastComment({ self: true }),
  })
  await wait(30)

  assert.equal(sent.length, 1, '没有 handled 时不走守卫')
})
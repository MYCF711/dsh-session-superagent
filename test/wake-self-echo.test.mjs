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

test('未 ack（只有 delivered）时自己的回评也不唤醒', async () => {
  /**
   * ⚠ **本条是 2026-12-06 语义翻转，不是放宽断言。**
   *
   * 2.0.8 时这里断言的是「必须唤醒 1 次」，理由是「守卫只看 handled：没有 ack 就说明没表态
   * 处理完」。真机否掉了这个前提：最常见的顺序是**先回评、后 ack**（甚至忘 ack），
   * 于是 `handled` 为 null 的行完全绕过守卫，形成「我留言 → 唤醒 → 我又留言 → 再唤醒」
   * 的死循环（真机三个样本见文件末尾注释）。
   *
   * 判据改了：**这一版的变化是我们自己写的 ⇒ 不是新动态**，与 ack 与否无关。
   * 本条原本还想保住的「我们自己更新 issue 正文不能被静默」由另一条覆盖：
   * 最后一条评论**是对方**时一律照常唤醒（见下方「对方评论区最新 → 照常唤醒」）。
   * 断言条数从 1 条变成 3 条，强度是提高的。
   */
  const sent = []
  const ctx = makeCtx()
  apply(ctx)
  const before = issue(9, { comments: 2 })
  const after = issue(9, { comments: 3 })
  const deliveredCursor = issueCursor(before, { ackLabel: DEFAULT_ACK_LABEL })
  const entry = makeEntry('o/echo4#s1', {
    obs: {
      'issue:9': {
        cursor: deliveredCursor,
        delivered: { cursor: deliveredCursor, round: 1, at: '2026-12-01T00:00:00Z' },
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

  assert.equal(sent.length, 0, '没有 handled 也要走守卫：自己的回评不是新动态')
  assert.equal(entry.obs['issue:9'].delivered.cursor, deliveredCursor, 'delivered 不许被改写')
  assert.equal(entry.obs['issue:9'].handled, null, '不许伪装成 handled')
})
// ─────────────────────────────────────────────────────────────────────────────
// 2026-12-06 真机缺陷：守卫只覆盖「已 ack」的行，**只投递未 ack** 的行完全绕过。
//
// 真机状态（~/.dsh/state/session-superagent/watchers.json）：
//   magpie-monkeycode issue:10  delivered=r6  handled=null  retries=1
//   magpie-croli     issue:4    delivered=r10 handled=null  retries=1
//   magpie-croli     issue:9    delivered=r3  handled=null  retries=1
// 这三行的最后一条评论作者全是本人（MYCF711），即「我们先被叫醒、回评、但还没 ack」——
// 正是最常见的处理顺序。守卫在这里 `continue` 掉，于是 comments 计数一变就又判 fresh，
// 形成「我留言 → 唤醒 → 我又留言 → 再唤醒」的循环（用户 2026-12-06 报的现场）。
//
// 判据不变（内容的最新变化是我们自己写的 ⇒ 不构成新动态），只是把作用域从
// 「已处置的行」扩到「已经告诉过会话的行」：有 handled 用 handled 位置对齐，
// 只有 delivered 则本轮判 unchanged（决策房见 `selfEcho` 输入）。
// 不变式 I4 仍然优先：`undelivered`（v1 迁移遗留、从未交付）一律照常唤醒。

test('真机形态：只 delivered 未 ack 时自己的回评也不唤醒（monkeycode#10 复现）', async () => {
  const sent = []
  const ctx = makeCtx()
  apply(ctx)
  // 投递那一刻：comments=1（对方那条），我们还没 ack
  const atDelivery = issue(10, { labels: [], comments: 1 })
  const deliveredCursor = issueCursor(atDelivery, { ackLabel: DEFAULT_ACK_LABEL })
  const entry = makeEntry('o/echo5#s-deliv', {
    sessionId: 's-echo5',
    obs: {
      'issue:10': {
        cursor: deliveredCursor,
        delivered: { cursor: deliveredCursor, round: 1, at: '2026-12-05T21:54:57.806Z' },
        handled: null,
        retries: 1,
        round: 1,
      },
    },
  })
  // 现在：我们自己回评了 → comments=2，最后一条作者是本人
  const now = issue(10, { labels: [], comments: 2 })

  await __test.pollWithItems(ctx, entry, 60000, parsed([now]), null, {
    wake: captureWake(sent), fetchLastComments: fakeLastComment({ self: true }),
  })
  await wait(30)

  assert.equal(sent.length, 0, '只投递未 ack 时自己的回评不许叫醒自己：' + (sent[0] || ''))
  // 不写状态：delivered / handled 原样保留（守卫只覆盖本轮内存里的 cursor）
  assert.equal(entry.obs['issue:10'].delivered.cursor, deliveredCursor, 'delivered 不许被改写')
  assert.equal(entry.obs['issue:10'].handled, null, '不许伪装成 handled')
  // 可解释：跳过原因里能看到「自评」
  assert.equal(entry.filterCounts['自评'], 1, '跳过原因要记账，用户才查得到「为什么没叫醒」')
})

test('真机形态反向：只 delivered 未 ack 时对方评论区最新 → 照常唤醒', async () => {
  const sent = []
  const ctx = makeCtx()
  apply(ctx)
  const atDelivery = issue(10, { labels: [], comments: 1 })
  const deliveredCursor = issueCursor(atDelivery, { ackLabel: DEFAULT_ACK_LABEL })
  const entry = makeEntry('o/echo6#s-deliv2', {
    sessionId: 's-echo6',
    obs: {
      'issue:10': {
        cursor: deliveredCursor,
        delivered: { cursor: deliveredCursor, round: 1, at: '2026-12-05T21:54:57.806Z' },
        handled: null,
        retries: 1,
        round: 1,
      },
    },
  })
  const now = issue(10, { labels: [], comments: 2 })

  await __test.pollWithItems(ctx, entry, 60000, parsed([now]), null, {
    wake: captureWake(sent), fetchLastComments: fakeLastComment({ self: false }),
  })
  await wait(30)

  assert.equal(sent.length, 1, '对方回评必须唤醒（守卫不许吞消息）')
})

test('真机形态反向：只 delivered 未 ack 且探测失败 → 保持唤醒（宁可多叫一次）', async () => {
  const sent = []
  const ctx = makeCtx()
  apply(ctx)
  const atDelivery = issue(10, { labels: [], comments: 1 })
  const deliveredCursor = issueCursor(atDelivery, { ackLabel: DEFAULT_ACK_LABEL })
  const entry = makeEntry('o/echo7#s-deliv3', {
    sessionId: 's-echo7',
    obs: {
      'issue:10': {
        cursor: deliveredCursor,
        delivered: { cursor: deliveredCursor, round: 1, at: '2026-12-05T21:54:57.806Z' },
        handled: null,
        retries: 1,
        round: 1,
      },
    },
  })
  const now = issue(10, { labels: [], comments: 2 })

  await __test.pollWithItems(ctx, entry, 60000, parsed([now]), null, {
    wake: captureWake(sent), fetchLastComments: fakeLastComment(null),
  })
  await wait(30)

  assert.equal(sent.length, 1, '探测失败不能变成静默丢消息')
})

test('多轮序列：别人评论 → 我回复（不唤醒）→ 别人再评论（要唤醒）', async () => {
  // 这是本次修复真正要保住的语义：只静默「自己是最后发言人」的那一轮，
  // 绝不吞掉对方后续的评论。
  const sent = []
  const ctx = makeCtx()
  apply(ctx)
  const entry = makeEntry('o/echo8#s-deliv4', { sessionId: 's-echo8', obs: {} })

  // 第 1 轮：对方评论（comments=1）→ 报首次同步唤醒
  await __test.pollWithItems(ctx, entry, 60000, parsed([issue(10, { labels: [], comments: 1 })]), null, {
    wake: captureWake(sent), fetchLastComments: fakeLastComment({ self: false }),
  })
  await wait(40)
  assert.equal(sent.length, 1, '对方评论要唤醒')

  // 第 2 轮：我们回评（comments=1 → 2），最后一条是本人 → 不许唤醒
  await __test.pollWithItems(ctx, entry, 60000, parsed([issue(10, { labels: [], comments: 2 })]), null, {
    wake: captureWake(sent), fetchLastComments: fakeLastComment({ self: true }),
  })
  await wait(40)
  assert.equal(sent.length, 1, '我们自己回评那一轮不许再叫醒：' + (sent[1] || ''))

  // 第 3 轮：对方又评论（comments=2 → 3）→ 必须唤醒
  await __test.pollWithItems(ctx, entry, 60000, parsed([issue(10, { labels: [], comments: 3 })]), null, {
    wake: captureWake(sent), fetchLastComments: fakeLastComment({ self: false }),
  })
  await wait(40)
  assert.equal(sent.length, 2, '对方再评论必须唤醒（不许被自评守卫吞掉）')
})

test('不变式 I4：undelivered（v1 迁移遗留、从未交付）时自己的回评仍要唤醒', async () => {
  const sent = []
  const ctx = makeCtx()
  apply(ctx)
  const atDelivery = issue(10, { labels: [], comments: 1 })
  const cursor = issueCursor(atDelivery, { ackLabel: DEFAULT_ACK_LABEL })
  const entry = makeEntry('o/echo9#s-undeliv', {
    sessionId: 's-echo9',
    obs: {
      'issue:10': {
        cursor,
        delivered: { cursor, round: 1, at: '2026-12-05T21:54:57.806Z' },
        handled: null,
        retries: 1,
        round: 1,
        undelivered: true,
      },
    },
  })

  await __test.pollWithItems(ctx, entry, 60000, parsed([issue(10, { labels: [], comments: 2 })]), null, {
    wake: captureWake(sent), fetchLastComments: fakeLastComment({ self: true }),
  })
  await wait(30)

  assert.equal(sent.length, 1, 'undelivered 是「必唤醒」标记，自评守卫不得覆盖它')
})

test('批量探测按 10 条分组：请求数是 ceil(N/10)，不是 N（守卫作用域扩大后的上限）', async () => {
  // buildCommentBatchQuery 的别名上限是 10。超了会「声明 10 个变量却传 N 个参数」
  // ⇒ GraphQL 报错并退化成逐条 REST（N 次请求）。扩到「已投递未 ack」后
  // 一个守的 obs 行可能全部进来（真机实测 14 行），所以必须分组。
  const sent = []
  const ctx = makeCtx()
  apply(ctx)
  const obs = {}
  const items = []
  for (let n = 1; n <= 23; n += 1) {
    const before = issue(n, { labels: [], comments: 1 })
    const cursor = issueCursor(before, { ackLabel: DEFAULT_ACK_LABEL })
    obs['issue:' + n] = {
      cursor,
      delivered: { cursor, round: 1, at: '2026-12-05T21:54:57.806Z' },
      handled: null,
      retries: 1,
      round: 1,
    }
    items.push(issue(n, { labels: [], comments: 2 }))
  }
  const entry = makeEntry('o/echo10#s-chunk', { sessionId: 's-echo10', obs })
  const batches = []
  const probe = async (_repo, list) => {
    batches.push(list.length)
    for (const item of list) item.lastComment = { login: 'me', at: '2026-12-05T22:00:00Z', self: true, images: [] }
  }

  await __test.pollWithItems(ctx, entry, 60000, parsed(items), null, { wake: captureWake(sent), fetchLastComments: probe })
  await wait(30)

  assert.deepEqual(batches, [10, 10, 3], '23 条要分成 10 / 10 / 3 三组，且每组都不超过别名上限')
  assert.equal(sent.length, 0, '全部是自评 ⇒ 一条都不许唤醒')
})

// issue 守「ack 之后继续跟踪」用例（2026-12-01）。
//
// 用户报的第 3 个洞：打了「主理鱼:已处理」标签之后，对方**又留言 / 重开 / 推新分支**，
// 旧实现第一行就 `continue`（`hasAckLabel` 一律跳过），这条 issue 再也不会被唤醒。
//
// 新语义（与 docs/设计-水位v2与房间划分.md 公理 1 一致）：
// - 标签仍然记账（filteredLog / filterCounts 里能看到「已 ack」，可解释性不丢）；
// - **本机没有水位**时只建立基线，不重报历史（原 `continue` 想保住的「换机器不重报」）；
// - **本机已有水位**时继续走水位判定：处置时的指纹（handled.cursor）才是「处理过」，
//   之后内容再变（新评论、重开、改标题）指纹就不同，仍要唤醒。
import assert from 'node:assert/strict'
import test from 'node:test'

import { tempDir } from './fixtures/tmpdir.mjs'

process.env.DSH_SUPERAGENT_STATE = tempDir('zhuli-ack-followup-')
process.env.DSH_SUPERAGENT_NO_POLL = '1'
process.env.DSH_SUPERAGENT_OFFLINE = '1'

const { __test, apply } = await import('../lib/index.js?ack-followup=' + Date.now())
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
  labels: [],
  assignees: [],
  comments: 0,
  html_url: 'https://github.com/o/r/issues/' + n,
  updated_at: '2026-12-01T00:00:00Z',
  ...over,
})

const ACKED = [{ name: DEFAULT_ACK_LABEL }]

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

/** pollWithItems 会回读盘上的条目（暂停/删除判定），每条守都要先落盘。 */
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

/** 一条「处置过」的 obs 行：delivered 与 handled 都对齐到处置时的 cursor。 */
function handledRow(cursor, round = 2) {
  return {
    cursor,
    delivered: { cursor, round: 1, at: '2026-12-01T00:00:00Z' },
    handled: { cursor, round, at: '2026-12-01T00:00:00Z' },
    retries: 0,
    round,
  }
}

test('已 ack 且本机没有水位：只建立基线，不重报历史（换机器场景）', async () => {
  const sent = []
  const ctx = makeCtx()
  apply(ctx)
  const entry = makeEntry('o/ack1#s1')
  const item = issue(9, { labels: ACKED })

  await __test.pollWithItems(ctx, entry, 60000, parsed([item]), null, { wake: captureWake(sent) })
  await wait(30)

  assert.equal(sent.length, 0, '新守看到历史上已 ack 的条目，不该叫醒一次')
  assert.ok(entry.obs['issue:9'], '但要建立基线，否则下一轮又当首次处理')
  assert.equal(entry.filterCounts['已 ack'], 1, '「已 ack」仍要出现在过滤原因里（可解释性）')
})

test('已 ack 且水位未变：不唤醒（同一版本不重复叫）', async () => {
  const sent = []
  const ctx = makeCtx()
  apply(ctx)
  const item = issue(11, { labels: ACKED, comments: 2 })
  const cursor = issueCursor(item, { ackLabel: DEFAULT_ACK_LABEL })
  const entry = makeEntry('o/ack2#s1', { obs: { 'issue:11': handledRow(cursor) } })

  await __test.pollWithItems(ctx, entry, 60000, parsed([item]), null, { wake: captureWake(sent) })
  await wait(30)

  assert.equal(sent.length, 0, 'ack 之后什么都没变，不许再叫')
  assert.equal(entry.filterCounts['已 ack'], 1)
})

test('已 ack 但对方又评论：唤醒（这就是原来丢掉的场景）', async () => {
  const sent = []
  const ctx = makeCtx()
  apply(ctx)
  // 处置时的指纹是 comments=2；对方又留言，评论计数变成 3
  const before = issue(12, { labels: ACKED, comments: 2 })
  const after = issue(12, { labels: ACKED, comments: 3 })
  const entry = makeEntry('o/ack3#s1', {
    obs: { 'issue:12': handledRow(issueCursor(before, { ackLabel: DEFAULT_ACK_LABEL })) },
  })

  await __test.pollWithItems(ctx, entry, 60000, parsed([after]), null, { wake: captureWake(sent) })
  await wait(30)

  assert.equal(sent.length, 1, '打了「已处理」标签之后的新评论必须能再叫醒')
  assert.match(sent[0], /#12/, sent[0])
})

test('已 ack 但被重新打开：唤醒（之前判「不做」可能已经过时）', async () => {
  const sent = []
  const ctx = makeCtx()
  apply(ctx)
  const before = issue(13, { labels: ACKED })
  const after = issue(13, { labels: ACKED, state_reason: 'reopened' })
  const entry = makeEntry('o/ack4#s1', {
    obs: { 'issue:13': handledRow(issueCursor(before, { ackLabel: DEFAULT_ACK_LABEL })) },
  })

  await __test.pollWithItems(ctx, entry, 60000, parsed([after]), null, { wake: captureWake(sent) })
  await wait(30)

  assert.equal(sent.length, 1, '重开是真实的新动态')
})

test('ack 标签本身不进指纹：打标签 / 摘标签都不会被当成新动态', async () => {
  const sent = []
  const ctx = makeCtx()
  apply(ctx)
  // 处置时的指纹是「不带 ack 标签」；之后我们自己把标签打上（watch_ack 的写操作）
  const before = issue(14, { labels: [] })
  const after = issue(14, { labels: ACKED })
  const entry = makeEntry('o/ack5#s1', {
    obs: { 'issue:14': handledRow(issueCursor(before, { ackLabel: DEFAULT_ACK_LABEL })) },
  })

  await __test.pollWithItems(ctx, entry, 60000, parsed([after]), null, { wake: captureWake(sent) })
  await wait(30)

  // 这是设计水位 v2 的硬约束（docs/设计-水位v2 §一）：「ack 自己的写操作不会再次变成
  // 新动态」。labelNames 把 ackLabel 从指纹里排除，正是为了守住它 —— 否则每次
  // watch_ack 之后下一轮都会自唤醒一次。
  assert.equal(sent.length, 0, 'ack 标签的增减不许被当成新动态')
  assert.equal(entry.filterCounts['已 ack'], 1, '标签在时要记账')
})

test('反向用例：未 ack 的条目行为不变（水位未变不叫、评论变了要叫）', async () => {
  const sent = []
  const ctx = makeCtx()
  apply(ctx)
  const item = issue(15, { comments: 1 })
  const cursor = issueCursor(item, { ackLabel: DEFAULT_ACK_LABEL })
  const entry = makeEntry('o/ack6#s1', { obs: { 'issue:15': handledRow(cursor) } })

  await __test.pollWithItems(ctx, entry, 60000, parsed([item]), null, { wake: captureWake(sent) })
  await wait(30)
  assert.equal(sent.length, 0, '没变化就不叫（与改动前一致）')

  await __test.pollWithItems(ctx, entry, 60000, parsed([issue(15, { comments: 2 })]), null, { wake: captureWake(sent) })
  await wait(30)
  assert.equal(sent.length, 1, '有变化仍要叫（不能因为改 ack 逻辑把这条弄坏）')
})
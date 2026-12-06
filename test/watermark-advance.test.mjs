// 「水位在安全时机推进」用例（2026-12-06，task-41）。
//
// ## 现场
//
// Hub 连续三轮叫醒同一批条目，而它们的 `acked` 里早有处理标记、`obs` 里也有 `handled`：
//
// ```
// magpie-croli       acked 3,4,5,6,7,13   cursor: null
// magpie-monkeycode  acked 11,13          cursor: null
// ```
//
// ## 真根因（**不是** `cursor: null`）
//
// `docs/设计-水位v2与房间划分.md` 公理 1 说得很清楚：条目是否新鲜，**只由该条自己的
// cursor 与交付/处置记录决定**；全局水位只用于首次同步。所以 `entry.cursor === null`
// 是 v2 的正常形态，`grep 'entry.cursor = ' lib/index.js` 零命中**不是**缺陷。
//
// 真正的故障在「读」那一半：`watch_ack` 走 `readState()` → 改盘 → `writeState()`，
// 拿的是盘上那份条目，**从不碰定时器闭包里的 `entry` 对象**；而 issue 轮询路径只在
// 唤醒成功后写盘、**判定前从不回读**。于是：
//
// ```
// 01:07:07  唤醒 #11              → 内存 obs: delivered={cursor:C, round:8}, handled=null
// 01:08:31  会话 watch_ack #11    → 只写盘：handled={cursor:C, round:8}
// 01:26:48  冷却(180s)后的下一轮  → 判定读的是那份过期内存快照 ⇒ handled 看不见
//                                   ⇒ 同 cursor 落进 retry ⇒ 再叫醒一次
// 01:27:16  第二次唤醒            → 同 cursor 重复投递，retries 1→2、delivered.round 顶高
// 之后      retries 打满 ⇒ exhausted ⇒ 这一条从此永久静默
// ```
//
// 真机 `watchers.json` 就是这个形状：`issue:13` 同时有
// `handled.round=7` 和 `delivered.round=19, retries=2`；`history` 里 01:07:07 与
// 01:26:48 两次唤醒的是**同一批编号**。PR 守路径（`pollPrOnce`）早就有 `afterFlush`
// 回读 `obs`/`round`，issue 路径漏了 —— 同一份状态在两条路径上有两种新鲜度。
//
// ## 三条不变式（本文件逐条锁死）
//
// 1. **整批列出 + 全部 ack ⇒ 下一轮判 `unchanged`**，不再唤醒（`retries` 不增长）。
// 2. **#131 场景不重现**：单条 ack 不得让「本轮只在『另有 N 条』里出现」的条目永久静默
//    （2026-11-20 真机：ack #133 把 cursor 推到 17:30，而 #131 的 updated_at 是 13:09）。
// 3. **cap / busy 挡住时不得推进水位**：那一轮 fresh 一条都没消费，
//    推进等于「攒着 = 丢掉」。
//
// 三条都直接打 `__test.pollWithItems`（生产入口）：判定、交付、结算同一套代码，
// 不另造一条平行实现来测。
import assert from 'node:assert/strict'
import test from 'node:test'

import { tempDir } from './fixtures/tmpdir.mjs'

process.env.DSH_SUPERAGENT_STATE = tempDir('zhuli-watermark-advance-')
process.env.DSH_SUPERAGENT_NO_POLL = '1'
process.env.DSH_SUPERAGENT_OFFLINE = '1'

const { __test, apply } = await import('../lib/index.js?watermark-advance=' + Date.now())
const { issueCursor } = await import('../lib/rooms/data-provider.js')
const { handle } = await import('../lib/rooms/watermark-state.js')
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

/** `pollWithItems` 会回读盘上的条目（暂停 / 删除 / 水位判定），每条守先落盘。 */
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
    acked: {},
    seen: {},
    filters: { labels: [], ignoreLabels: [], skipBots: false, skipDrafts: false, skipClosed: false },
    watermarkVersion: 2,
    round: 0,
    obs: {},
    cursor: null,
    ...over,
  }
  const state = __test.readState()
  state.watchers = state.watchers || {}
  state.watchers[entry.id] = entry
  __test.writeState(state)
  return entry
}

/**
 * 唤醒桩：**同步**回调 `onSettled`，并用短延迟避开 `WAKE_WINDOW_MS` 的合并窗口。
 * 三个入参缺一不可 —— 少传 `onSettled` 就等于「永远没有回执」，`advanceWatermark` 不成立。
 */
function captureWake(sent) {
  return (ctx, sessionId, text, onSettled) => {
    sent.push(text)
    if (onSettled) onSettled({ ok: true })
    return { ok: true }
  }
}

/**
 * 模拟真实的 `watch_ack`：**只写盘**，不碰定时器闭包里的那个 `entry`。
 *
 * 这一点是本次故障的关键，必须如实用真实路径复现 —— 直接 `Object.assign(entry, handle(...))`
 * 会把「内存 entry 落后于盘」这个前提消掉，用例就永远绿（挡不住回归）。
 * 这里走 `readState()` / `writeState()`，与 `watch_ack` 的 `live = readState().watchers[id]`
 * 完全同一形状。
 */
function ackOnDisk(id, numbers, cursors) {
  const disk = __test.readState()
  const live = disk.watchers[id]
  assert.ok(live, 'ack 前这条守必须已经在盘上')
  for (const number of numbers) {
    const cursor = cursors[number]
    assert.ok(cursor, '#' + number + ' 必须有已知 cursor')
    live.acked = { ...(live.acked || {}), [String(number)]: { at: new Date().toISOString(), note: 'ok' } }
    Object.assign(live, handle(live, 'issue:' + number, cursor, { round: live.round + 1 }))
  }
  __test.writeState(disk)
  return __test.readState().watchers[id]
}

const cursorsOf = (items) => Object.fromEntries(
  items.map((item) => [item.number, issueCursor(item, { ackLabel: DEFAULT_ACK_LABEL })]),
)

test('水位推进：整批列出 + 全部 ack ⇒ 下一轮判 unchanged，不再唤醒', async () => {
  const sent = []
  const ctx = makeCtx()
  apply(ctx)
  const entry = makeEntry('o/batch#s1')
  const items = [issue(11), issue(13), issue(17)]
  const cursors = cursorsOf(items)

  // 轮 1：三条都列进正文并送达 ⇒ delivered 写进各自那一行（commitV2Listed）。
  await __test.pollWithItems(ctx, entry, 60000, parsed(items), null, { wake: captureWake(sent) })
  await wait(40)
  assert.equal(sent.length, 1, '轮 1 应当唤醒一次：' + (sent[0] || '').split('\n')[0])
  assert.deepEqual(
    Object.keys(entry.obs || {}).sort(),
    ['issue:11', 'issue:13', 'issue:17'],
    '整批都列出去 ⇒ 三条都要提交 delivered',
  )
  const roundsAfterWake = Object.fromEntries(
    Object.entries(entry.obs).map(([key, row]) => [key, Number(row.delivered && row.delivered.round) || 0]),
  )

  // 会话把这批全部 ack —— 走真实的「只写盘」路径。
  const afterAck = ackOnDisk(entry.id, [11, 13, 17], cursors)
  for (const number of [11, 13, 17]) {
    const row = afterAck.obs['issue:' + number]
    assert.ok(row.handled, '#' + number + ' 的 ack 必须写进 handled')
    assert.equal(row.handled.cursor, cursors[number], '#' + number + ' 的 handled.cursor 是处置那一刻的指纹')
  }
  // 前提断言：定时器闭包里那份 entry **确实落后于盘**（否则这个用例测不到真故障）。
  assert.equal(
    Object.values(entry.obs).filter((row) => row.handled).length,
    0,
    '前提：ack 不碰 tick 内存里的 entry —— 内存里此时应该一条 handled 都没有',
  )

  // 轮 2：GitHub 上什么都没再更新。**必须一条都不叫醒。**
  sent.length = 0
  await __test.pollWithItems(ctx, entry, 60000, parsed(items), null, { wake: captureWake(sent) })
  await wait(40)
  assert.equal(sent.length, 0, '整批都已 ack ⇒ 下一轮必须判 unchanged，实际又叫醒了一次：'
    + (sent[0] || '').split('\n')[0])
  assert.equal(entry.deferReason, null, '零唤醒不是「被推迟」，deferReason 应当保持 null')

  // 轮 2 不许把 retries 顶高：那是「重复投递」的信号。修复前这里会从 1 涨到 2。
  // `row.round` 会因为 ack 合并（行级 LWW 取更晚的处置轮次）正常前进，所以这里比
  // **delivered.round** —— 它才只在真的重投时被顶高。
  for (const number of [11, 13, 17]) {
    const row = entry.obs['issue:' + number]
    assert.equal(Number(row.retries) || 0, 0, '#' + number + ' 的 retries 不许增长（重复投递会把它推向 exhausted）')
    assert.equal(Number(row.delivered && row.delivered.round) || 0, roundsAfterWake['issue:' + number],
      '#' + number + ' 的 delivered.round 不许被重复投递顶高')
    assert.ok(row.handled, '#' + number + ' 应当保持 handled（ack 结论不许被下一轮抹掉）')
  }

  // 轮 3：再跑一轮，仍不许唤醒 —— 「一次没唤醒」可能只是冷却，两轮都不唤醒才是稳定收敛。
  sent.length = 0
  await __test.pollWithItems(ctx, entry, 60000, parsed(items), null, { wake: captureWake(sent) })
  await wait(40)
  assert.equal(sent.length, 0, '连续两轮都必须判 unchanged')
})

test('水位推进：#131 场景不重现 —— 单条 ack 不得让未列出的条目永久静默', async () => {
  // 2026-11-20 真机（iJetLi/dsh-providers-hub）：一条守 batchLimit=2，一轮 5 条动态
  // 只把前两条铺进正文，PR #131 只出现在「（另有 3 条：…）」那一行。会话处理完正文
  // 里的 #133 后 ack，水位被推到当下（17:30），而 #131 的 updated_at 是 13:09
  // ⇒ 从此永久静默，一个标签都没打上。
  //
  // 本用例守两件事：
  //   (a) 单条 ack **不推进任何**整页水位（`entry.cursor` 仍为 null、别的行不动）；
  //   (b) 只出现在「另有」里的条目，下一轮**必须**重新进正文。
  const sent = []
  const ctx = makeCtx()
  apply(ctx)
  const entry = makeEntry('o/unlisted#s1', { batchLimit: 2 })
  const items = [
    issue(134, { updated_at: '2026-11-20T14:31:52.000Z' }),
    issue(133, { updated_at: '2026-11-20T13:22:37.000Z' }),
    issue(132, { updated_at: '2026-11-20T13:22:12.000Z' }),
    issue(131, { updated_at: '2026-11-20T13:09:06.000Z' }),
    issue(130, { updated_at: '2026-11-20T09:06:59.000Z' }),
  ]
  const cursors = cursorsOf(items)

  await __test.pollWithItems(ctx, entry, 60000, parsed(items), null, { wake: captureWake(sent) })
  await wait(40)
  assert.equal(sent.length, 1, '轮 1 必须唤醒一次')
  assert.match(sent[0], /另有 3 条/, '现场形态：#131 只出现在「另有 N 条」那一行')
  assert.equal(entry.obs['issue:131'], undefined, '未列出的 #131 不得提前写 delivered')

  // 会话只处理正文里的那两条（#134 / #133）—— 真实场景里没人会去 ack 没看见的条目。
  const cursorBefore = entry.cursor
  ackOnDisk(entry.id, [134, 133], cursors)

  const afterAck = __test.readState().watchers[entry.id]
  assert.equal(
    afterAck.cursor,
    cursorBefore,
    '单条（这里两条）ack 不许抬整页水位 —— v2 里根本没有「整页 cursor」这个动作，它必须保持原值',
  )
  assert.equal(afterAck.obs['issue:131'], undefined, 'ack 不许给没列出的条目凭空写基线')
  assert.ok(afterAck.obs['issue:134'].handled, '#134 的 ack 正常写进自己那一行')

  // 轮 2：GitHub 上没有新动态。**只出现在「另有」里的 #131 / #132 / #130 必须回到正文。**
  sent.length = 0
  await __test.pollWithItems(ctx, entry, 60000, parsed(items), null, { wake: captureWake(sent) })
  await wait(40)
  assert.equal(sent.length, 1, '轮 2 必须为没列出的条目再唤醒一次（否则就是永久静默）')
  assert.match(sent[0], /#131 \[open\]/, '#131 必须重新进正文行 —— 单条 ack 不得把它判成旧闻')
  assert.ok(entry.obs['issue:131'] && entry.obs['issue:131'].delivered,
    '轮 2 之后 #131 才提交 delivered')
})

test('水位推进：cap 挡住时不得推进水位，下一轮照常交付', async () => {
  const sent = []
  const ctx = makeCtx()
  apply(ctx)
  // 每小时上限 1 次、已经用掉 1 次 ⇒ 这一轮必然被 cap-watcher 挡下。
  const entry = makeEntry('o/cap#s1', { maxWakesPerHour: 1, wakeTimes: [Date.now()] })
  const items = [issue(21), issue(22)]
  const cursors = cursorsOf(items)

  await __test.pollWithItems(ctx, entry, 60000, parsed(items), null, { wake: captureWake(sent) })
  await wait(40)

  assert.equal(sent.length, 0, 'cap 用满时不许唤醒')
  assert.equal(entry.deferReason, 'cap-watcher', '必须记下真实原因（面板靠它区分「等待中」与「需要关注」）')
  // 一条都不许提交 delivered：那一轮 fresh 一条都没消费，推了就是「攒着 = 丢掉」
  // （AGENTS 坑表第 2 条的同类问题）。
  assert.deepEqual(
    Object.keys(entry.obs || {}),
    [],
    'cap 挡住时不得给任何条目写 delivered —— 水位必须原地不动：' + JSON.stringify(entry.obs || {}),
  )

  // 会话此时 ack 一条**它根本没被通知过**的条目（真机出现过：收件箱里另有线索）。
  // 这不该把整批一起吞掉。修复前这里的注释写着「pending 为空才推」，而 cap 挡住的
  // 那一轮 pending 本来就是空的 ⇒ 一次任意 ack 就把整页判成旧闻。
  const disk = __test.readState()
  const live = disk.watchers[entry.id]
  live.acked = { 21: { at: new Date().toISOString(), note: 'manual' } }
  Object.assign(live, handle(live, 'issue:21', cursors[21], { round: live.round + 1 }))
  __test.writeState(disk)
  assert.deepEqual(
    Object.keys(__test.readState().watchers[entry.id].obs || {}).sort(),
    ['issue:21'],
    'ack 只写自己那一行，不许给同页其它条目建行',
  )

  // 上限窗口过去之后，两条都必须照常交付 —— 尤其 #22，它从没被通知过。
  entry.wakeTimes = []
  sent.length = 0
  await __test.pollWithItems(ctx, entry, 60000, parsed(items), null, { wake: captureWake(sent) })
  await wait(40)
  assert.equal(sent.length, 1, 'cap 窗口过去后必须照常唤醒：' + (sent[0] || '').split('\n')[0])
  assert.match(sent[0], /#22 \[open\]/, '#22 从没被交付过，必须出现在正文里（不许被 ack 影响吞掉）')
  // #21 已 ack 到「当前指纹」⇒ 应当判 handled，不再重复通知。
  assert.doesNotMatch(sent[0], /#21 \[open\]/, '#21 已 ack 到当前指纹，不该再被列一次')
  assert.ok(entry.obs['issue:22'] && entry.obs['issue:22'].delivered, '#22 这一轮才提交 delivered')
})

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  WATERMARK_V2,
  createWatermarkState,
  observe,
  deliver,
  handle,
  mergeWatermarkStates,
  migrateV1Watermark,
} from '../lib/rooms/watermark-state.js'

const AT = '2026-11-21T12:00:00.000Z'

test('状态房：首次 observe 只建立该条基线，不产生交付或处置', () => {
  const empty = createWatermarkState()
  const next = observe(observe(empty, 'issue:1', 'h:one', { round: 1 }), 'issue:2', 20, { round: 2 })
  assert.equal(next.watermarkVersion, WATERMARK_V2)
  assert.equal(next.round, 2)
  assert.deepEqual(next.obs['issue:1'], {
    cursor: 'h:one', delivered: null, handled: null, retries: 0, round: 1,
  })
  assert.deepEqual(next.obs['issue:2'], {
    cursor: 20, delivered: null, handled: null, retries: 0, round: 2,
  })
  assert.deepEqual(empty, { watermarkVersion: WATERMARK_V2, round: 0, obs: {} }, '不得原地修改输入')
})

test('状态房：普通 observe 不推进已有条目的基线，未列条目不会因此被吞', () => {
  const initial = observe(createWatermarkState(), 'issue:131', 'old', { round: 1 })
  const seenAgain = observe(initial, 'issue:131', 'new', { round: 2 })
  assert.equal(seenAgain, initial, '未交付前重复看到新 cursor 不得吞掉它')
  assert.equal(seenAgain.obs['issue:131'].cursor, 'old')
  assert.equal(seenAgain.round, 1)
})

test('状态房：deliver 只写目标行，保留其他条目与各自重试计数', () => {
  let state = observe(createWatermarkState(), 'issue:7', 'a', { round: 1 })
  state = observe(state, 'issue:8', 'b', { round: 2 })
  const before8 = state.obs['issue:8']
  state = deliver(state, 'issue:7', 'a', { round: 3, at: AT })
  assert.deepEqual(state.obs['issue:8'], before8)
  assert.deepEqual(state.obs['issue:7'].delivered, { cursor: 'a', round: 3, at: AT })
  assert.equal(state.obs['issue:7'].retries, 1)
  assert.equal(state.round, 3)
  assert.throws(() => deliver(state, 'issue:7', 'a', { round: 3 }), /round/)
})

test('状态房：同一 cursor 的重提累加次数，新内容重新计数', () => {
  let state = observe(createWatermarkState(), 'issue:7', 'a', { round: 1 })
  state = deliver(state, 'issue:7', 'a', { round: 2, at: AT })
  state = deliver(state, 'issue:7', 'a', { round: 3, at: AT })
  assert.equal(state.obs['issue:7'].retries, 2)
  state = deliver(state, 'issue:7', 'b', { round: 4, at: AT })
  assert.equal(state.obs['issue:7'].retries, 1)
  assert.equal(state.obs['issue:7'].cursor, 'b')
})

test('状态房：handle 对齐该条处置后的 cursor，自清自 ack，不动其他行', () => {
  let state = observe(createWatermarkState(), 'issue:7', 'before', { round: 1 })
  state = observe(state, 'issue:8', 'untouched', { round: 2 })
  state = deliver(state, 'issue:7', 'before', { round: 3, at: AT })
  const other = state.obs['issue:8']
  state = handle(state, 'issue:7', 'after-own-ack', { round: 4, at: AT })
  assert.equal(state.obs['issue:7'].cursor, 'after-own-ack')
  assert.deepEqual(state.obs['issue:7'].handled, { cursor: 'after-own-ack', round: 4, at: AT })
  assert.equal(state.obs['issue:7'].retries, 0)
  assert.deepEqual(state.obs['issue:8'], other)
})

test('状态房：行级合并让旧轮询快照输给新 ack，pending 不会复活', () => {
  let oldPoll = observe(createWatermarkState(), 'issue:7', 'old', { round: 1 })
  oldPoll = deliver(oldPoll, 'issue:7', 'old', { round: 2, at: AT })
  const acked = handle(oldPoll, 'issue:7', 'acked', { round: 3, at: AT })
  const merged = mergeWatermarkStates(acked, oldPoll)
  assert.deepEqual(merged.obs['issue:7'].handled, acked.obs['issue:7'].handled)
  assert.equal(merged.obs['issue:7'].cursor, 'acked')
  assert.equal(merged.round, 3)
})

test('状态房：ack #7 的合并不影响未 ack 的 #8', () => {
  let stored = observe(createWatermarkState(), 'issue:7', 'a', { round: 1 })
  stored = observe(stored, 'issue:8', 'b', { round: 2 })
  stored = handle(stored, 'issue:7', 'ack-a', { round: 3, at: AT })
  let oldPoll = observe(createWatermarkState(), 'issue:7', 'a', { round: 1 })
  oldPoll = observe(oldPoll, 'issue:8', 'b', { round: 2 })
  oldPoll = deliver(oldPoll, 'issue:8', 'b', { round: 4, at: AT })
  const merged = mergeWatermarkStates(stored, oldPoll)
  assert.equal(merged.obs['issue:7'].handled.cursor, 'ack-a')
  assert.equal(merged.obs['issue:8'].delivered.cursor, 'b')
  assert.equal(merged.round, 4)
})

test('状态房：同轮冲突仍保留 handle，且 delivered/handled 各自单调', () => {
  const base = observe(createWatermarkState(), 'issue:7', 'a', { round: 1 })
  const delivered = deliver(base, 'issue:7', 'a', { round: 2, at: AT })
  const handled = handle(base, 'issue:7', 'ack', { round: 2, at: AT })
  const merged = mergeWatermarkStates(delivered, handled)
  assert.equal(merged.obs['issue:7'].delivered.round, 2)
  assert.equal(merged.obs['issue:7'].handled.cursor, 'ack')
  assert.equal(merged.obs['issue:7'].cursor, 'ack')
})

test('状态房：同 round 两个 deliver 合并后行 cursor 与 delivered 一致', () => {
  const base = observe(createWatermarkState(), 'issue:7', 'base', { round: 1 })
  const left = deliver(base, 'issue:7', 'left', { round: 2, at: '2026-11-21T00:20:00Z' })
  const right = deliver(base, 'issue:7', 'right', { round: 2, at: '2026-11-21T00:10:00Z' })
  const merged = mergeWatermarkStates(left, right)
  assert.equal(merged.obs['issue:7'].cursor, merged.obs['issue:7'].delivered.cursor)
})

test('状态房：同轮 deliver 与 legacy observe 合并后不得同时 undelivered', async () => {
  const { migrateV1Watermark } = await import('../lib/rooms/watermark-state.js')
  const legacy = migrateV1Watermark({ kind: 'issue', seen: { 7: 'old' }, pending: { 7: { tries: 0 } } })
  const deliveredState = deliver(legacy, 'issue:7', 'h:a', { round: 2 })
  const observedState = observe(legacy, 'issue:7', 'h:a', { round: 2 })
  const merged = mergeWatermarkStates(deliveredState, observedState)
  assert.ok(merged.obs['issue:7'].delivered)
  assert.equal(merged.obs['issue:7'].undelivered, undefined)
})

test('状态房：v1 seen/pending/acked 迁移保留含义，幂等且不改输入', () => {
  const legacy = {
    repo: 'o/r', kind: 'issue',
    seen: { 7: '2026-11-20T01:00:00Z', 8: '2026-11-20T02:00:00Z' },
    pending: { 7: { at: '2026-11-20T01:10:00Z', tries: 2 } },
    acked: { 8: { at: '2026-11-20T02:10:00Z' } },
    custom: 'keep-me',
  }
  const migrated = migrateV1Watermark(legacy)
  assert.equal(migrated.watermarkVersion, WATERMARK_V2)
  assert.equal(migrated.custom, 'keep-me')
  assert.equal(migrated.obs['issue:7'].legacy, true)
  assert.equal(migrated.obs['issue:7'].delivered.round < migrated.obs['issue:8'].handled.round, true)
  assert.equal(migrated.obs['issue:7'].retries, 2)
  assert.equal(legacy.watermarkVersion, undefined)
  assert.equal(migrateV1Watermark(migrated), migrated)
  assert.throws(() => migrateV1Watermark({ watermarkVersion: WATERMARK_V2 + 1 }), /newer/)
})

test('状态房：legacy 第一次 v2 observe 对齐当前 cursor，但不丢旧 pending', () => {
  const migrated = migrateV1Watermark({
    kind: 'issue', seen: { 7: 'old' }, pending: { 7: { at: AT, tries: 1 } },
  })
  const aligned = observe(migrated, 'issue:7', 'h:current', { round: migrated.round + 1 })
  assert.equal(aligned.obs['issue:7'].cursor, 'h:current')
  assert.equal(aligned.obs['issue:7'].delivered.cursor, 'h:current')
  assert.equal(aligned.obs['issue:7'].delivered.at, AT)
  assert.equal(aligned.obs['issue:7'].legacy, undefined)
  assert.equal(aligned.obs['issue:7'].retries, 1)
})

test('状态房：随机事件序列满足行轮次与合并不变式', () => {
  let state = createWatermarkState()
  let seed = 42
  const random = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 0x100000000 }
  for (let index = 0; index < 200; index += 1) {
    const before = state
    const key = 'issue:' + (1 + Math.floor(random() * 5))
    const cursor = 'h:' + Math.floor(random() * 8)
    const round = state.round + 1
    const choice = Math.floor(random() * 3)
    if (choice === 0) state = observe(state, key, cursor, { round })
    else if (choice === 1) state = deliver(state, key, cursor, { round, at: AT })
    else state = handle(state, key, cursor, { round, at: AT })
    assert.ok(state.round >= before.round)
    for (const row of Object.values(state.obs)) {
      assert.ok(row.round <= state.round)
      if (row.delivered) assert.ok(row.delivered.round <= row.round)
      if (row.handled) assert.ok(row.handled.round <= row.round)
    }
    const merged = mergeWatermarkStates(state, before)
    for (const [rowKey, row] of Object.entries(state.obs)) {
      assert.equal(merged.obs[rowKey].round, row.round)
      if (row.handled) assert.equal(merged.obs[rowKey].handled.round, row.handled.round)
      if (row.delivered) assert.equal(merged.obs[rowKey].delivered.round, row.delivered.round)
    }
  }
})

test('状态房：已 ack 的 cursor 不再记录重复投递（自唤醒的写入端防线）', () => {
  let state = observe(createWatermarkState(), 'issue:7', 'C', { round: 1 })
  state = deliver(state, 'issue:7', 'C', { round: 2, at: AT })
  state = handle(state, 'issue:7', 'C', { round: 3, at: AT })
  const before = JSON.stringify(state.obs['issue:7'])
  const after = deliver(state, 'issue:7', 'C', { round: 4, at: AT })
  assert.equal(JSON.stringify(after.obs['issue:7']), before, '★ 同 cursor 的重复投递必须被丢弃，不得把 delivered.round 顶高')
})

test('状态房：ack 时把指向同一 cursor 的 delivered 收敛掉', () => {
  let state = observe(createWatermarkState(), 'issue:7', 'C', { round: 1 })
  state = deliver(state, 'issue:7', 'C', { round: 2, at: AT })
  state = handle(state, 'issue:7', 'C', { round: 3, at: AT })
  assert.equal(state.obs['issue:7'].delivered, undefined, '★ 已处置的同版本不得再留「已投递未处置」')
})

test('状态房：legacy 行 handled + undelivered 必须收敛，不能永久 fresh（对抗审计打穿的硬伤）', () => {
  // ⚠️ 这条用例补的是「既有测试的选择性盲区」：下面那条「同轮 deliver 与 legacy observe
  // 合并后不得同时 undelivered」的 fixture **没有 handled**，正好绕开了 deliver() 的早退分支。
  //
  // 打穿的形状：v1→v2 迁移产出的 legacy 行（historically ack 过）同时带着 undelivered。
  // 而 undelivered 是决策端的「必唤醒」标记（decideWatermark 在 handled 判定**之前**
  // 就把它归进 fresh）。旧早退写法 `if (handled.cursor === position) return state` 会：
  //   决策端永远 fresh → 写入端永远早退 → delivered 永不写、retries 恒 0、undelivered 永不清
  //   ⇒ 每轮都唤醒、连 maxRetries 都拦不住 —— 与用户报的「自己叫醒自己」同一个症状。
  let state = observe(createWatermarkState(), 'issue:7', 'C', { round: 1 })
  state = handle(state, 'issue:7', 'C', { round: 2, at: AT })
  // 模拟迁移遗留：handled 与 undelivered 同时存在（lib/index.js 的 legacy 分支 + migrateV1Watermark）
  state = { ...state, obs: { ...state.obs, 'issue:7': { ...state.obs['issue:7'], undelivered: true } } }

  // 投递一次：即使 handled 同 cursor，也必须把那个一次性标记清掉
  const after = deliver(state, 'issue:7', 'C', { round: 3, at: AT })
  assert.equal(after.obs['issue:7'].undelivered, undefined, '★ 投递后 undelivered 必须消失，否则决策端永远 fresh')
  // delivered 可能是 null（行初始形状）或 undefined（被 handle 删掉），只要不是「新投递对象」即可
  assert.equal(after.obs['issue:7'].delivered ?? null, null, '★ 仍不得记录重复投递（不顶高 delivered）')
  assert.equal(JSON.stringify(after.obs['issue:7'].handled), JSON.stringify(state.obs['issue:7'].handled), '★ handled 不得被改动')

  // 再投一次：这次没有 undelivered 了，必须走「原样返回」的快路径（连对象都不换）
  const again = deliver(after, 'issue:7', 'C', { round: 4, at: AT })
  assert.equal(again, after, '★ 已收敛的行再次投递应当原样返回（不再无谓写状态）')
})

test('状态房：迁移直接产出的 handled + undelivered 组合也能收敛（不依赖时间戳运气）', () => {
  // 审计给的更硬变体：v1 状态 pending + lastAcked 会让 migrateV1Watermark 自己就产出
  // 「handled + undelivered」—— 不需要「seen 早于 updated_at」那种时间戳条件。
  const migrated = migrateV1Watermark({
    v: 1,
    seen: { 5: 'old-cursor' },
    pending: { 5: { tries: 0 } },
    lastAcked: { numbers: ['5'] },
  })
  const row = migrated.obs['issue:5']
  assert.ok(row, '迁移后应当有 issue:5 这一行')
  assert.ok(row.handled, '迁移应保留「已 ack」含义')
  assert.equal(row.undelivered, true, '迁移应保留「待投递」含义（正是打穿的前置条件）')
  const after = deliver(migrated, 'issue:5', row.cursor, { round: 9, at: AT })
  assert.equal(after.obs['issue:5'].undelivered, undefined, '★ 投递后必须收敛，否则该行永久 fresh')
})

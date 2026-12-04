import assert from 'node:assert/strict'
import test from 'node:test'

import { create, assign, wait, end, resume, history } from '../lib/rooms/ticket-state.js'

const T0 = '2026-11-21T12:00:00.000Z'
const T1 = '2026-11-21T12:01:00.000Z'
const T2 = '2026-11-21T12:02:00.000Z'
const T3 = '2026-11-21T12:03:00.000Z'
const T4 = '2026-11-21T12:04:00.000Z'
const THREAD = 'github:o/r#1'
const ASSIGNMENT = {
  sessionId: 'worker-session',
  workdir: 'D:/worktrees/issue-1',
  assignmentId: 'assign:ticket:github:o/r#1:1',
}

function openTicket(fields = {}) {
  return create({ threadKey: THREAD, at: T0, ...fields })
}

function assignedTicket(fields = {}) {
  return assign(openTicket(), { ...ASSIGNMENT, at: T1, ...fields })
}

test('Ticket：create 生成共享 DTO，默认派生 id，输入不被修改且输出深冻结', () => {
  const input = { threadKey: THREAD, at: T0 }
  const ticket = create(input)
  assert.deepEqual(ticket, {
    id: `ticket:${THREAD}`,
    threadKey: THREAD,
    status: 'open',
    ownerSessionId: null,
    workdir: null,
    assignmentId: null,
    resumeCount: 0,
    createdAt: T0,
    updatedAt: T0,
    endedAt: null,
    endReason: null,
    history: [{ at: T0, type: 'created', detail: '' }],
  })
  assert.deepEqual(input, { threadKey: THREAD, at: T0 })
  assert.equal(Object.isFrozen(ticket), true)
  assert.equal(Object.isFrozen(ticket.history), true)
  assert.equal(Object.isFrozen(ticket.history[0]), true)
  assert.throws(() => { ticket.status = 'ended' }, TypeError)
  assert.throws(() => ticket.history.push({}), TypeError)
  assert.equal(create({ id: 'custom', threadKey: THREAD, at: T0 }).id, 'custom')
})

test('Ticket：open→assigned 写入执行归属，旧快照和历史均不被原地修改', () => {
  const open = openTicket()
  const before = structuredClone(open)
  const assigned = assign(open, { ...ASSIGNMENT, at: T1, detail: 'claimed' })
  assert.notEqual(assigned, open)
  assert.deepEqual(open, before)
  assert.equal(assigned.status, 'assigned')
  assert.equal(assigned.ownerSessionId, ASSIGNMENT.sessionId)
  assert.equal(assigned.workdir, ASSIGNMENT.workdir)
  assert.equal(assigned.assignmentId, ASSIGNMENT.assignmentId)
  assert.equal(assigned.updatedAt, T1)
  assert.equal(assigned.createdAt, T0)
  assert.deepEqual(assigned.history.at(-1), { at: T1, type: 'assigned', detail: 'claimed' })
  assert.notEqual(assigned.history[0], open.history[0])
})

test('Ticket：assigned→waiting→ended 保留执行归属并记录结束原因', () => {
  const assigned = assignedTicket()
  const waiting = wait(assigned, { at: T2, detail: 'waiting for input' })
  assert.equal(waiting.status, 'waiting')
  assert.equal(waiting.ownerSessionId, ASSIGNMENT.sessionId)
  assert.equal(waiting.assignmentId, ASSIGNMENT.assignmentId)
  const ended = end(waiting, { at: T3, reason: 'done' })
  assert.equal(ended.status, 'ended')
  assert.equal(ended.endedAt, T3)
  assert.equal(ended.updatedAt, T3)
  assert.equal(ended.endReason, 'done')
  assert.equal(ended.ownerSessionId, ASSIGNMENT.sessionId)
  assert.deepEqual(ended.history.map((event) => event.type), ['created', 'assigned', 'waiting', 'ended'])
  assert.equal(assigned.status, 'assigned')
  assert.equal(waiting.status, 'waiting')
})

test('Ticket：open 可以直接 end，waiting 可以重新 assign', () => {
  const cancelled = end(openTicket(), { at: T1, reason: 'cancelled' })
  assert.equal(cancelled.status, 'ended')
  assert.equal(cancelled.endReason, 'cancelled')

  const waiting = wait(assignedTicket(), { at: T2 })
  const reassigned = assign(waiting, {
    sessionId: 'worker-session-2', workdir: null, assignmentId: 'assign:second', at: T3,
  })
  assert.equal(reassigned.status, 'assigned')
  assert.equal(reassigned.ownerSessionId, 'worker-session-2')
  assert.equal(reassigned.assignmentId, 'assign:second')
  assert.equal(reassigned.workdir, null)
  assert.deepEqual(reassigned.history.map((event) => event.type), ['created', 'assigned', 'waiting', 'assigned'])
})

test('Ticket：只有显式人类 resume 能重开 ended，并清空归属、保留全部历史', () => {
  const ended = end(wait(assignedTicket(), { at: T2 }), { at: T3, reason: 'done' })
  assert.throws(() => resume(ended, { at: T4 }), /human/)
  assert.throws(() => resume(ended, { actor: 'system', at: T4 }), /human/)

  const resumed = resume(ended, { actor: 'human', at: T4, detail: 'continue manually' })
  assert.equal(resumed.status, 'open')
  assert.equal(resumed.ownerSessionId, null)
  assert.equal(resumed.workdir, null)
  assert.equal(resumed.assignmentId, null)
  assert.equal(resumed.endedAt, null)
  assert.equal(resumed.endReason, null)
  assert.equal(resumed.resumeCount, 1)
  assert.equal(resumed.createdAt, T0)
  assert.deepEqual(resumed.history.slice(0, -1), ended.history)
  assert.deepEqual(resumed.history.at(-1), { at: T4, type: 'resumed', detail: 'continue manually' })
  assert.equal(ended.status, 'ended')
  assert.equal(ended.history.length, 4)
  assert.throws(() => resume(resumed, { actor: 'human' }), /ended status/)
})

test('Ticket：非法迁移被拒绝，终态不能被 assign/wait 暗中复活', () => {
  const open = openTicket()
  assert.throws(() => wait(open, { at: T1 }), /assigned status/)
  const ended = end(assignedTicket(), { at: T2 })
  assert.throws(() => assign(ended, { ...ASSIGNMENT, at: T3 }), /human resume/)
  assert.throws(() => wait(ended, { at: T3 }), /assigned status/)
})

test('Ticket：eventId 重放不重复追加历史，旧事件晚到也不覆盖新状态', () => {
  const open = openTicket({ eventId: 'create-1' })
  const assigned = assign(open, { ...ASSIGNMENT, at: T1, eventId: 'assign-1' })
  const waiting = wait(assigned, { at: T2, eventId: 'wait-1' })
  const replayedAssign = assign(waiting, { ...ASSIGNMENT, at: T3, eventId: 'assign-1' })
  assert.equal(replayedAssign, waiting)
  assert.equal(replayedAssign.history.length, 3)
  assert.equal(wait(waiting, { at: T3, eventId: 'wait-1' }), waiting)
  assert.deepEqual(history(waiting).map((event) => event.eventId), ['create-1', 'assign-1', 'wait-1'])
  assert.throws(() => end(waiting, { at: T3, eventId: 'wait-1' }), /already consumed as waiting/)
})

test('Ticket：无 eventId 的同内容命令与重复 end 也幂等', () => {
  const assigned = assignedTicket()
  assert.equal(assign(assigned, { ...ASSIGNMENT, at: T2 }), assigned)
  const waiting = wait(assigned, { at: T2 })
  assert.equal(wait(waiting, { at: T3 }), waiting)
  const ended = end(waiting, { at: T3, reason: 'done' })
  assert.equal(end(ended, { at: T4, reason: 'different late attempt' }), ended)
  assert.equal(ended.history.length, 4)
  assert.equal(ended.updatedAt, T3)
})

test('Ticket：history 返回深冻结副本，调用方无法改写状态历史', () => {
  const ticket = assignedTicket()
  const view = history(ticket)
  assert.deepEqual(view, ticket.history)
  assert.notEqual(view, ticket.history)
  assert.notEqual(view[0], ticket.history[0])
  assert.equal(Object.isFrozen(view), true)
  assert.equal(Object.isFrozen(view[0]), true)
  assert.throws(() => { view[0].type = 'ended' }, TypeError)
  assert.equal(ticket.history[0].type, 'created')
})

test('Ticket：JSON 重启快照保留 eventId 幂等性，后续转换仍不改旧快照', () => {
  const assigned = assignedTicket({ eventId: 'assign-restart-1' })
  const restored = JSON.parse(JSON.stringify(assigned))
  const duplicate = assign(restored, { ...ASSIGNMENT, at: T2, eventId: 'assign-restart-1' })
  assert.deepEqual(duplicate, restored)
  assert.equal(Object.isFrozen(duplicate.history[0]), true)
  assert.equal(duplicate.history.length, 2)

  const waiting = wait(restored, { at: T2, eventId: 'wait-restart-1' })
  assert.equal(waiting.status, 'waiting')
  assert.equal(restored.status, 'assigned')
  assert.equal(restored.history.length, 2)
  assert.deepEqual(history(waiting).map((event) => event.eventId), [undefined, 'assign-restart-1', 'wait-restart-1'])
})

test('Ticket：缺省时间只取一次，结束状态、更新时间与历史事件一致', () => {
  const ended = end(openTicket(), { reason: 'done' })
  assert.equal(ended.endedAt, ended.updatedAt)
  assert.equal(ended.history.at(-1).at, ended.updatedAt)
  assert.equal(Number.isNaN(Date.parse(ended.updatedAt)), false)
})

test('Ticket：必要标识与恢复参数有明确校验', () => {
  assert.throws(() => create(), /threadKey/)
  assert.throws(() => create({ threadKey: THREAD, id: '' }), /id/)
  assert.throws(() => assign(openTicket(), { sessionId: 's' }), /assignmentId/)
  assert.throws(() => assign(openTicket(), { assignmentId: 'a' }), /sessionId/)
  assert.throws(() => history(null), /ticket/)
})

// ── waiting 必须能区分「执行器空闲」与「等人给东西」──────────────────
// 原来 waiting 是复合语义：executor-host.js:70 把宿主 idle 映射成 waiting
// （执行器空闲，等它接活），而 ticket-state.wait 是从 assigned 转过来（等人/等外部条件）。
// 下游分不清 —— 一个不该告警，一个超时该告警。
// 取经 OpenAI Assistants 的 requires_action（独立状态 + 结构化 required_action）。
test('waiting 带 waitReason：合法值保留，非法值收敛成 needs-input', () => {
  const base = create({ ticketId: 't1', threadKey: 'tk', source: { eventId: 'e1' } })
  const a = assign(base, { eventId: 'e2', sessionId: 's1', assignmentId: 'a1' })

  for (const r of ['needs-human', 'executor-idle', 'needs-approval']) {
    const w = wait(a, { eventId: 'e-' + r, waitReason: r })
    assert.equal((w.state || w).waitReason, r, '合法 waitReason 要原样保留：' + r)
    assert.equal((w.state || w).status, 'waiting', '状态值本身不变')
  }

  // 非法值不能抛（会打断轮询），要收敛到一个明确的默认值
  const odd = wait(a, { eventId: 'e-odd', waitReason: 'whatever' })
  assert.equal((odd.state || odd).waitReason, 'needs-input')
})

test('waiting 与 executor-idle 可被下游区分（这是加 waitReason 的全部意义）', () => {
  const base = create({ ticketId: 't1', threadKey: 'tk', source: { eventId: 'e1' } })
  const a = assign(base, { eventId: 'e2', sessionId: 's1', assignmentId: 'a1' })
  const human = wait(a, { eventId: 'e3', waitReason: 'needs-human' })
  const idle = wait(a, { eventId: 'e4', waitReason: 'executor-idle' })
  const h = (human.state || human).waitReason
  const i = (idle.state || idle).waitReason
  assert.notEqual(h, i, '两种等待必须能分开，否则告警策略无从下手')
  assert.equal(h, 'needs-human')
  assert.equal(i, 'executor-idle')
})

// ── A5：ended 只能人类 resume，系统任何路径都不得回退（取经文档 A5 项）──
// 为什么必须反向锁死：Ticket 一旦被系统自己「复活」，就会绕过人的判断去重新派工，
// 而 it 曾经已经判定结束 —— 这会静默消耗执行资源，且从面板上看不出是谁按的。
// 这类约束只写注释不够，必须有断言钉住，否则下次重构很容易顺手放宽。
test('resume：系统 actor 一律拒绝，只有 human 能复活 ended Ticket', async () => {
  const { create, end, resume } = await import('../lib/rooms/ticket-state.js')
  const base = create({ id: 't1', source: 'github', threadKey: 'o/r#1', title: 'x' })
  const ended = end(base, { actor: 'system', at: '2026-12-04T00:00:00Z', reason: 'done' })
  assert.equal(ended.status, 'ended', '前置：Ticket 已结束')
  // 反向：所有非 human 的 actor 都必须被拒
  for (const actor of ['system', 'agent', 'executor', 'worker', 'automation', '']) {
    assert.throws(
      () => resume(ended, { actor, at: '2026-12-04T01:00:00Z' }),
      /explicit actor: human/,
      '非 human 的 actor「' + actor + '」必须被拒绝，否则系统能自己复活 Ticket',
    )
  }
  // 反向：actor 缺失也必须拒（不能默认放行）
  assert.throws(() => resume(ended, { at: '2026-12-04T01:00:00Z' }), /explicit actor: human/,
    'actor 缺失时必须拒绝，不能默认当成 human')
  // 正向：human 可以
  const back = resume(ended, { actor: 'human', at: '2026-12-04T01:00:00Z' })
  assert.equal(back.status, 'open', 'human 可以复活')
  assert.equal(back.resumeCount, 1, '要记录复活次数')
})

test('resume：非 ended 状态不能被 resume（终态不可越级）', async () => {
  const { create, end, resume } = await import('../lib/rooms/ticket-state.js')
  const base = create({ id: 't2', source: 'github', threadKey: 'o/r#2', title: 'y' })
  assert.throws(() => resume(base, { actor: 'human', at: '2026-12-04T01:00:00Z' }),
    /ended status is required/, '只有 ended 能 resume')
  const ended = end(base, { actor: 'human', at: '2026-12-04T00:00:00Z', reason: 'done' })
  const back = resume(ended, { actor: 'human', at: '2026-12-04T01:00:00Z' })
  // 复活后再 resume 应该又要求 ended —— 不能连续走两次
  assert.throws(() => resume(back, { actor: 'human', at: '2026-12-04T02:00:00Z' }),
    /ended status is required/, '已复活的 Ticket 不能再次 resume')
})
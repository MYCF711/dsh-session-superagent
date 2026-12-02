// Hub 分派 · 阶段 0：目标会话解析与零配置等价性（2026-12-02）
//
// 两个必须被测试锁死的契约：
//
// 1. **零配置等价**：不传 `targetSessionId` 时，守的 sessionId 必须是调用方自己，
//    `routed` 为 false。这是「轻量用户零改动」这条硬约束的机器可验形式 ——
//    任何让老路径多出一层判断或改变 id 的改动，都必须在这里红。
//
// 2. **目标必须活的**：传了 `targetSessionId` 但它不在宿主里时拒绝，且**不推进任何状态**。
//    否则会造出一条死守，这正是 issue #80 的症状（唤醒时报「会话已不在」）。
import assert from 'node:assert/strict'
import test from 'node:test'

import { tempDir } from './fixtures/tmpdir.mjs'

process.env.DSH_SUPERAGENT_STATE = tempDir('zhuli-target-session-')
process.env.DSH_SUPERAGENT_NO_POLL = '1'
process.env.DSH_SUPERAGENT_OFFLINE = '1'

const { __test } = await import('../lib/index.js?target-session=' + Date.now())

/** 造一个只提供 currentInitiator / get 的 agents 服务。 */
function makeCtx({ self = 'session-self', live = ['session-self'] } = {}) {
  const alive = new Set(live)
  return {
    get: (name) => (name === 'agents' ? {
      currentInitiator: () => (self ? { id: self } : undefined),
      get: (id) => (alive.has(id) ? { id, status: 'idle' } : undefined),
    } : null),
  }
}

test('不传 targetSessionId：target 就是调用方自己，routed=false', () => {
  const r = __test.resolveSessionTarget(makeCtx(), {})
  assert.equal(r.error, undefined)
  assert.equal(r.target, 'session-self')
  assert.equal(r.owner, 'session-self')
  assert.equal(r.routed, false, '零配置路径绝不能被标记成"已分派"')
})

test('传自己的 id：等价于不传（不能因为显式写了就变成 routed）', () => {
  const r = __test.resolveSessionTarget(makeCtx(), { targetSessionId: 'session-self' })
  assert.equal(r.routed, false)
  assert.equal(r.target, 'session-self')
})

test('传另一个活会话：target 指向它，owner 仍是调用方', () => {
  const r = __test.resolveSessionTarget(makeCtx({ live: ['session-self', 'session-other'] }), { targetSessionId: 'session-other' })
  assert.equal(r.error, undefined)
  assert.equal(r.target, 'session-other')
  assert.equal(r.owner, 'session-self', '建守人必须留下，否则建完就停不掉')
  assert.equal(r.routed, true)
})

test('目标不在宿主里：拒绝，不返回可用的 target', () => {
  const r = __test.resolveSessionTarget(makeCtx(), { targetSessionId: 'session-gone' })
  assert.ok(r.error, '必须报错')
  assert.match(r.error, /不在宿主里|#80/)
  assert.equal(r.target, undefined, '不许退回调用方自己——那会把活派错人')
})

test('worker- 子会话被拒绝（与 executor/assignment 抢同一个会话）', () => {
  const r = __test.resolveSessionTarget(makeCtx({ live: ['session-self', 'worker-abc'] }), { targetSessionId: 'worker-abc' })
  assert.ok(r.error)
  assert.match(r.error, /worker-/)
})

test('超长 targetSessionId 被拒绝（防状态文件被灌大）', () => {
  const r = __test.resolveSessionTarget(makeCtx(), { targetSessionId: 'x'.repeat(201) })
  assert.ok(r.error)
  assert.match(r.error, /太长|200/)
})

test('没有活跃会话时拒绝（工具只能从会话回合调用）', () => {
  const r = __test.resolveSessionTarget(makeCtx({ self: null }), {})
  assert.ok(r.error)
})

test('前后空白被裁掉：模型常把 id 包在空白里', () => {
  const r = __test.resolveSessionTarget(makeCtx({ live: ['session-self', 'session-other'] }), { targetSessionId: '  session-other  ' })
  assert.equal(r.target, 'session-other')
})
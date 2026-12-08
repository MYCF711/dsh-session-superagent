// Cordis「可选服务」读取守卫（2026-12-08 真机）。
//
// 现场错误：
//   Ticket 登记失败（唤醒已送达）：cannot get property "sessionController" without inject
// 面板显示「异常 / 轮询停了」，而唤醒其实**已经发出去**了。
//
// 根因：本插件 `inject = ['tools','agents','webServer']`，不含 `sessionController`。
// Cordis 的 Context 是代理——**未 inject 的服务直接读属性会抛**，`ctx.get(name)` 才是
// 可选服务入口。代码里却有几处直接写 `ctx.sessionController` / `ctx[name]`。
//
// 这里用一个「像 Cordis 代理一样会抛」的 ctx 钉住：这些路径必须按「宿主没提供」降级，
// 不许把可选服务读成致命错误。
import assert from 'node:assert/strict'
import test from 'node:test'

import { tempDir } from './fixtures/tmpdir.mjs'

process.env.DSH_SUPERAGENT_STATE = tempDir('zhuli-cordis-optional-')
process.env.DSH_SUPERAGENT_NO_POLL = '1'
process.env.DSH_SUPERAGENT_OFFLINE = '1'

const mod = await import('../lib/index.js?cordis-optional=' + Date.now())
const { createSessionCreator } = await import('../lib/rooms/session-create.js')
const { createDshExecutor } = await import('../lib/rooms/executor-host.js')

/** 模拟 Cordis 的 Context 代理：未 inject 的服务读属性直接抛。 */
function cordisLikeCtx(services = {}) {
  const allowed = new Set(['get', 'then', 'toJSON', 'constructor', 'inspect', 'valueOf', 'toString', Symbol.toPrimitive])
  return new Proxy({
    get(name) { return services[name] },
  }, {
    get(target, prop) {
      if (prop in target) return target[prop]
      if (typeof prop === 'symbol' || allowed.has(prop)) return undefined
      throw new Error('cannot get property "' + String(prop) + '" without inject')
    },
    has(target, prop) {
      // `'x' in ctx` 在 Cordis 里也是安全的（不抛），这里保持一致
      return prop in target
    },
  })
}

test('createSessionCreator：宿主没提供服务时按「缺能力」返回，不抛 Cordis 注入错误', () => {
  const creator = createSessionCreator(cordisLikeCtx())
  const capability = creator.capability()
  assert.equal(capability.ready, false)
  assert.deepEqual(capability.missing, [
    'workspaceRegistry.create',
    'sessionController.create',
    'sessionController.resolveAgent',
  ], '必须点名缺什么：' + JSON.stringify(capability))
})

test('createDshExecutor：缺 sessionController 抛的是「host capability missing」，不是 without inject', async () => {
  const executor = createDshExecutor(cordisLikeCtx())
  await assert.rejects(
    () => executor.status({ ticket: { id: 'o/r#7' } }),
    (error) => {
      assert.equal(/without inject/.test(String(error && error.message)), false,
        '不许把可选服务读成 Cordis 注入错误：' + error.message)
      assert.match(String(error && error.message), /host capability missing: sessionController/)
      return true
    },
  )
})

test('recordRuntimeDelivery：Cordis 代理下登记 Ticket 不抛（用户真机那条错误）', async () => {
  // 这就是面板上那条「Ticket 登记失败（唤醒已送达）」的来源：
  // recordRuntimeDelivery 里读 ctx.sessionController 决定要不要挂 worker executor。
  const entry = {
    id: 'o/r#session-cordis',
    repo: 'o/r',
    provider: 'github',
    sessionId: 'session-cordis',
    executionMode: 'inline',
    workdir: process.cwd(),
  }
  const item = {
    number: 7,
    title: 't7',
    cursor: 'h:abc',
    updated_at: '2026-12-08T00:00:00Z',
    lastComment: null,
  }
  // 不该抛；返回值是路由结果
  const routed = await mod.__test.recordRuntimeDelivery(entry, item, cordisLikeCtx())
  assert.ok(routed && typeof routed === 'object', '应返回路由结果：' + JSON.stringify(routed))
})

test('反向：宿主**确实提供** sessionController 时，worker executor 仍要挂上', async () => {
  const controller = {
    resolveAgent: async () => ({ agent: { id: 'worker-o-r-7', status: 'idle' } }),
    create: async () => ({ ok: true }),
  }
  const ctx = cordisLikeCtx({ sessionController: controller })
  const executor = createDshExecutor(ctx)
  const out = await executor.status({ ticket: { id: 'o/r#7' } })
  assert.equal(out.status, 'waiting', 'idle 的 worker 应映射成 waiting：' + JSON.stringify(out))
  assert.ok(out.sessionId, '应带 sessionId：' + JSON.stringify(out))
})
// 并发写收件箱的 worker：被 unrouted-concurrency.test.mjs 拉起。
// 单独成文件而不是内联 -e，是因为那段代码里既有 import 又有引号，
// 走 shell 传参会层层转义，实测写坏过三次。
//
// ── 没有参数就直接退出：这个文件住在 test/ 下，而 Node 的测试发现默认包含
//    `test/**/*.{js,mjs,cjs}` —— 也就是说**每次 `node --test` 都会把本文件当用例跑一遍**。
//    2026-12-03 实测到的后果：argv 缺失 → tag = 'undefined' → 往**真实**状态目录
//    （`~/.dsh/state/session-superagent/watchers.json`）写了 `pundefined-0`…`pundefined-9`
//    十条幽灵未路由事件，`seenCount` 一路涨到 45 —— 用户面板上凭空多出 10 条事件。
//    所以这里先看参数：不是被测试显式拉起，就当自己没被调用过，连 lib 都不 import。
import assert from 'node:assert/strict'
import { assertTempStateDir } from './tmpdir.mjs'

if (process.argv[2] === undefined || process.argv[3] === undefined) process.exit(0)
// 状态目录必须已经被显式指到临时目录（同名守卫，理由见 tmpdir.mjs）：万一将来有人
// 手工 `node test/fixtures/inbox-worker.mjs 0 tag` 跑它，也不该写进真实状态。
assertTempStateDir('test/fixtures/inbox-worker.mjs')

const mod = await import('../../lib/index.js?w=' + process.argv[3])

const bag = []
mod.apply({
  tools: { register: (t) => bag.push(t) },
  webServer: { register: () => () => {} },
  get: (n) => (n === 'agents'
    ? { currentInitiator: () => ({ id: 'h' }), get: (i) => ({ id: i, status: 'idle' }) }
    : null),
  effect: (fn) => fn(), inject: () => {}, on() {},
})

const route = bag.find((t) => t.name === 'hub_route')
assert.ok(route, 'hub_route 没注册出来 —— lib/index.js 的装配变了')
const tag = process.argv[2]
const count = Number(process.argv[4]) || 10
// 每次写都必须**确认真的落盘了**。
//
// 原来这里只 await 不检查回执 —— 于是锁超时（3 秒预算耗尽）导致写失败时，
// worker 照样退出码 0，测试只能从「最后少了几条」反推，看不到失败原因，
// 排查时容易误判成「锁被击穿」而不是「锁等不到就快速失败」。
// 现在把 recorded:false 直接暴露成非零退出码，现场一眼可读。
let writeFailures = 0
for (let i = 0; i < count; i += 1) {
  const subject = 'p' + tag + '-' + i
  const raw = await route.execute({ subject, rules: [], candidates: [], format: 'json' })
  let parsed = null
  try { parsed = JSON.parse(String(raw)) } catch { parsed = null }
  // recorded === false 表示「这次没落盘」。不抛异常，只记账 —— 让测试能一次性看到全部失败项。
  if (!parsed || parsed.recorded === false) {
    writeFailures += 1
    process.stderr.write('WRITE_NOT_RECORDED subject=' + subject
      + ' reason=' + String((parsed && (parsed.receipt || parsed.message)) || 'unknown') + '\n')
  }
}
if (writeFailures > 0) {
  process.stderr.write('TOTAL_NOT_RECORDED=' + writeFailures + '/' + count + '\n')
  process.exitCode = 3
}
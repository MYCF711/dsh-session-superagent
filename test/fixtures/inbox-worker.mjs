// 并发写收件箱的 worker：被 unrouted-concurrency.test.mjs 用 execFileSync 拉起。
// 单独成文件而不是内联 -e，是因为那段代码里既有 import 又有引号，
// 走 shell 传参会层层转义，实测写坏过三次。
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
const tag = process.argv[2]
const count = Number(process.argv[4]) || 10
for (let i = 0; i < count; i += 1) {
  await route.execute({ subject: 'p' + tag + '-' + i, rules: [], candidates: [] })
}

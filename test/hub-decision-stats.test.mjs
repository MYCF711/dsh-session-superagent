// 「试跑视图」：hub_inbox 回执里的 decisionStats。
//
// 取经 HiSeax/dsh-windows-superagent 的 `accept: observe` 一档 ——
// 先让用户看「本来会怎么做」，再让他打开自动（见 docs/kb/observe-before-auto.md）。
//
// 这个功能的两条硬约束，正是它「零代价」的全部理由：
//   ① 不占收件箱名额（收件箱上限 50 条，占名额就等于把统计变成故障）
//   ② 不写盘（每条事件多一次写 = 每条都付 12ms）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { tempDir } from './fixtures/tmpdir.mjs'

const boot = async (tag) => {
  const dir = tempDir(tag + '-')
  process.env.DSH_SUPERAGENT_STATE = dir
  process.env.DSH_SUPERAGENT_OFFLINE = '1'
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  const mod = await import('../lib/index.js?' + tag + '=' + Date.now())
  const bag = []
  mod.apply({
    tools: { register: (t) => bag.push(t) },
    webServer: { register: () => () => {} },
    get: (n) => (n === 'agents'
      ? { currentInitiator: () => ({ id: 'SELF' }), get: () => ({ id: 'SELF', status: 'idle' }) }
      : null),
    effect: (f) => f(), inject: () => {}, on() {},
  })
  return {
    route: bag.find((t) => t.name === 'hub_route'),
    inbox: bag.find((t) => t.name === 'hub_inbox'),
  }
}

test('hub_inbox.decisionStats：统计全部判定，且不占收件箱名额', async () => {
  const { route, inbox } = await boot('stats')
  // 3 条派给 S1，2 条派给 S2，1 条未命中
  for (let i = 0; i < 3; i += 1) {
    await route.execute({ subject: 'repo:a/' + i, rules: [{ kind: 'explicit', sessionId: 'S1' }], candidates: ['S1'], record: false })
  }
  for (let i = 0; i < 2; i += 1) {
    await route.execute({ subject: 'repo:b/' + i, rules: [{ kind: 'explicit', sessionId: 'S2' }], candidates: ['S2'], record: false })
  }
  await route.execute({ subject: 'repo:c/0', rules: [], candidates: ['S1'], record: false })

  const j = JSON.parse(String(await inbox.execute({ format: 'json' })))

  // ① 计数要看**全部流量**，不只是收件箱里那些
  assert.equal(j.decisionStats.routedTotal, 5, '派出去的也要计数')
  assert.equal(j.decisionStats.unrouted, 1, '未命中的要单独计')
  assert.deepEqual(j.decisionStats.routed,
    [{ sessionId: 'S1', count: 3 }, { sessionId: 'S2', count: 2 }],
    '按次数降序')

  // ② 不占名额 —— 这是「零代价」的核心：全部用 record:false，收件箱必须还是空的
  assert.equal(j.count, 0, '试跑统计不能把事件塞进收件箱（上限 50 条会被统计挤爆）')

  // ③ 重启会清零，所以必须带窗口起点，否则用户会把「本次启动以来」当成历史总量
  assert.ok(j.decisionStats.since, '必须带 since，说明统计窗口从哪开始')
})

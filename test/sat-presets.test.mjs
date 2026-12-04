// sat_presets 的产品承诺：读得到就列全、读不到就明说，且**绝不编造**。
//
// 主线②要求：「预设的可选项不写死，改为动态读取 DSH 当前可选的 agent 预设
// （能拿到就列出、拿不到就明确说拿不到，绝不编造）」。
//
// 这里只测「全都读不到」这一档 —— 「缺 config.name」那一档已由
// test/watch.test.mjs 的「sat_presets：缺显示名时必须显式标注」覆盖，
// 那条守的是刻意决策：**不拿 id 冒充显示名**，只加 hasName=false 标注。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { tempDir } from './fixtures/tmpdir.mjs'

test('sat_presets：完全读不到时说清「试过什么」，只列自带预设且标 built-in', async () => {
  const dir = tempDir('preset-none-')
  process.env.DSH_SUPERAGENT_STATE = dir
  process.env.DSH_SUPERAGENT_OFFLINE = '1'
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  // 仅供测试：关掉 patch 来源，模拟「宿主服务也没有、patch 也读不到」
  process.env.DSH_SUPERAGENT_NO_PATCH_PRESETS = '1'
  try {
    const mod = await import('../lib/index.js?presetnone=' + Date.now())
    const bag = []
    mod.apply({
      tools: { register: (t) => bag.push(t) },
      webServer: { register: () => () => {} },
      get: () => null, effect: (f) => f(), inject: () => {}, on() {},
    })
    const j = JSON.parse(String(await bag.find((x) => x.name === 'sat_presets').execute({ format: 'json' })))

    assert.equal(j.ok, false, '读不到就要报 ok:false，不能假装成功')
    assert.equal(j.partial, true, '要标出这不是完整列表')
    assert.ok(/agentPresets/.test(j.reason || ''),
      '要把试过的候选名列出来，实际：' + String(j.reason).slice(0, 80))

    // 绝不能编造：只允许出现自带那一个，且必须标明来源
    const presets = j.presets || []
    assert.equal(presets.length, 1, '读不到宿主列表时不能凭空多出预设，实际：' + JSON.stringify(presets.map((p) => p.id)))
    assert.equal(presets[0].source, 'built-in', '自带预设要单独标 source=built-in')
    assert.equal(presets[0].id, 'superagent', '自带的那个是 superagent')
  } finally {
    delete process.env.DSH_SUPERAGENT_NO_PATCH_PRESETS
  }
})

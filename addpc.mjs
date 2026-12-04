import { readFileSync, writeFileSync } from 'node:fs'
const p = 'test/hub-preset.test.mjs'
let s = readFileSync(p, 'utf8')

const block = String.raw`
// ── persona 提到的工具参数必须真实存在（双盲 B 组 2026-12-04 H3/H4）──
//
// persona 是**给模型看的说明书**。它说「把 workdir 原样传给 watch_start」、
// 说「delegatePreset 是派活时的默认目标预设」—— 而 delegatePreset 在
// watch_start 的参数表里根本不存在（全仓 lib/ client.js 出现 0 次）。
// 模型照着传，值被 schema 静默吞掉，不报错也不生效。
//
// 这类缺陷没有任何测试在管：persona 是 YAML 里的一段话，工具参数是 JS 对象，
// 两者之间没有契约。这条用例就是把它们接起来。
test('persona 里提到的 watch_start 参数必须真的存在于工具 schema', async () => {
  const { readFileSync } = await import('node:fs')
  const yml = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')

  const bag = []
  const dir = (await import('./fixtures/tmpdir.mjs')).tempDir('preset-params-')
  process.env.DSH_SUPERAGENT_STATE = dir
  process.env.DSH_SUPERAGENT_OFFLINE = '1'
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  const mod = await import('../lib/index.js?presetparams=' + Date.now())
  mod.apply({
    tools: { register: (t) => bag.push(t) },
    webServer: { register: () => () => {} },
    get: () => null, effect: (f) => f(), inject: () => {}, on() {},
  })
  const start = bag.find((t) => t.name === 'watch_start')
  assert.ok(start, 'watch_start 必须注册')
  const realParams = new Set(Object.keys(start.parameters || {}))

  // persona 里出现 `xxx` 且紧邻「传给 watch_start」的，必须是真参数
  const claimed = new Set()
  for (const m of yml.matchAll(/`([a-zA-Z][a-zA-Z0-9_]*)`[^\n]{0,40}watch_start\(\{/g)) {
    claimed.add(m[1])
  }
  for (const m of yml.matchAll(/`([a-zA-Z][a-zA-Z0-9_]*)`：\*\*只在 `isolated/g)) {
    claimed.add(m[1])
  }

  const missing = [...claimed].filter((name) => !realParams.has(name))
  assert.deepEqual(missing, [],
    'persona 提到的这些参数 watch_start 里没有：' + missing.join(',')
      + '（实际参数：' + [...realParams].join(',') + '）')

  // 反向：persona 若说某参数「是派活时的默认目标预设」，它必须真能生效 ——
  // delegatePreset 这种「声明了但没人消费」的必须被明确标成不生效。
  if (yml.includes('delegatePreset')) {
    const notEffective = /delegatePreset[^\n]{0,80}(无消费者|不会生效|没有它|不存在)/.test(yml)
    assert.ok(notEffective,
      'delegatePreset 在 watch_start 里不存在，persona 必须明确说它不生效，'
      + '否则模型会以为传了就有用')
  }
})
`

writeFileSync(p, s.replace(/\s*$/, '') + '\n' + block)
console.log('persona 参数契约测试已追加')

// JSON 输出字段的稳定性清单：新增字段必须登记，否则这里红。
//
// 为什么需要：有了 schemaVersion 还不够 —— 消费方要知道"哪个字段可以依赖"。
// 这份清单是**唯一口径**：stable 表示不会无故改名/删除；experimental 表示可能变。
import { test } from 'node:test'
import { tempDir } from './fixtures/tmpdir.mjs'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(readFileSync(join(root, 'test', 'fixtures', 'contract-stability.json'), 'utf8'))

async function loadTools() {
  const tools = []
  const dir = tempDir('zhuli-stab-')
  process.env.DSH_SUPERAGENT_STATE = dir
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  const ctx = {
    tools: { register: (tool) => tools.push(tool) },
    webServer: { register: () => () => {} },
    agents: { get: () => null, currentInitiator: () => ({ id: 'session-stab' }) },
    get: () => null, effect: (fn) => fn(), inject: () => {},
  }
  const mod = await import('../lib/index.js?stab=' + Date.now())
  mod.apply(ctx)
  // 审核 T30：把这份实例带回去给下面用 —— 以前下面用**裸 import**，
  // 可能拿到别的测试留下的实例（指向真实状态目录），`writeState` 会真的写进去。
  return { tools, mod }
}

const sameSet = (actual, expected) => {
  const a = [...new Set(actual)].sort()
  const b = [...new Set(expected)].sort()
  return a.length === b.length && a.every((item, index) => item === b[index])
}

// optional 只在特定状态出现；stable/experimental 仍必须实到，未知字段仍拒绝。
const sameSetWithOptional = (actual, expected, manifest = {}) => {
  const optional = new Set(Object.entries(manifest).filter(([, level]) => level === 'optional').map(([key]) => key))
  const required = Object.keys(manifest).filter((key) => !optional.has(key))
  return sameSet(actual, [...required, ...[...optional].filter((key) => actual.includes(key))])
}

test('结构化输出的每个字段都在稳定性清单里（新增字段必须登记）', async () => {
  const { tools, mod: mod0 } = await loadTools()
  const byName = (name) => tools.find((tool) => tool.name === name)

  await byName('watch_start').execute({ repo: 'o/stab', format: 'json' })
  // 造一条"有痕迹"的条目，让 watch_trace 真的返回 results[]（否则这段断言永远被跳过）
  // 审核 T30：这里以前是裸 import，可能指着真实状态目录 —— 现在复用上面那份实例。
  // 再加一道断言：状态目录必须是临时目录，绝不能是 `~/.dsh/...`。
  if (!String(process.env.DSH_SUPERAGENT_STATE || '').includes('zhuli-stab-')) {
    throw new Error('状态目录不是临时目录，拒绝写入：' + process.env.DSH_SUPERAGENT_STATE)
  }
  const st = mod0.__test.readState()
  const key = Object.keys(st.watchers)[0]
  st.watchers[key].seen = { 1: new Date().toISOString() }
  st.watchers[key].lastReported = { 1: new Date().toISOString() }
  st.watchers[key].filteredLog = [{ at: new Date().toISOString(), number: 2, title: 'x', reason: '已关闭' }]
  st.watchers[key].history = [{ at: new Date().toISOString(), numbers: [1], ok: true, reason: null }]
  mod0.__test.writeState(st)
  const status = JSON.parse(await byName('watch_status').execute({ format: 'json' }))
  const doctor = JSON.parse(await byName('watch_doctor').execute({ format: 'json' }))
  const trace = JSON.parse(await byName('watch_trace').execute({ number: 1, format: 'json' }))
  const start = JSON.parse(await byName('watch_start').execute({ repo: 'o/stab', format: 'json' }))
  const stop = JSON.parse(await byName('watch_stop').execute({ repo: 'o/stab', format: 'json' }))
  const ack = JSON.parse(await byName('watch_ack').execute({ repo: 'o/stab', number: 1, format: 'json' }))

  assert.ok(sameSetWithOptional(Object.keys(status), Object.keys(manifest.watch_status.root), manifest.watch_status.root), 'watch_status 根字段变了：' + Object.keys(status).join(','))
  assert.ok(sameSetWithOptional(Object.keys(status.watchers[0]), Object.keys(manifest.watch_status.watcher), manifest.watch_status.watcher), 'watcher 字段变了：' + Object.keys(status.watchers[0]).join(','))
  assert.ok(sameSet(Object.keys(status.session), Object.keys(manifest.watch_status.session)), 'session 字段变了：' + Object.keys(status.session).join(','))
  assert.ok(sameSet(Object.keys(doctor), Object.keys(manifest.watch_doctor.root)), 'watch_doctor 根字段变了')
  assert.ok(sameSet(Object.keys(doctor.checks[0]), Object.keys(manifest.watch_doctor.check)), 'check 字段变了')
  assert.ok(sameSet(Object.keys(trace), Object.keys(manifest.watch_trace.root)), 'watch_trace 根字段变了')
  // results[] 里每条的字段也要被登记（这是消费方真正解析的部分）
  assert.ok(Array.isArray(trace.results) && trace.results.length > 0,
    '这条断言需要非空 results —— 上面已造过痕迹，为空说明 trace 的筛选逻辑变了：' + JSON.stringify(trace).slice(0, 160))
  assert.ok(sameSet(Object.keys(trace.results[0]), Object.keys(manifest.watch_trace.result)),
    'results[] 字段变了：' + Object.keys(trace.results[0]).join(','))
  assert.ok(sameSet(Object.keys(start), Object.keys(manifest.watch_start.root)), 'watch_start 根字段变了：' + Object.keys(start).join(','))
  assert.ok(sameSet(Object.keys(stop), Object.keys(manifest.watch_stop.root)), 'watch_stop 根字段变了')
  // ack 会真的调 gh；调用失败时字段是 {schemaVersion, ok, error} —— 两种情况都允许
  const ackKeys = Object.keys(ack)
  const ackOk = ack.ok === true
  assert.ok(
    ackOk
      ? sameSetWithOptional(ackKeys, Object.keys(manifest.watch_ack.root), manifest.watch_ack.root)
      : (sameSet(ackKeys, ['schemaVersion', 'ok', 'error']) || sameSet(ackKeys, ['schemaVersion', 'ok', 'repo', 'acked', 'failed'])),
    'watch_ack 字段异常：' + ackKeys.join(','),
  )
})

test('清单里不能有已经不存在的字段（避免清单自己腐烂）', async () => {
  const { tools } = await loadTools()
  const byName = (name) => tools.find((tool) => tool.name === name)
  const status = JSON.parse(await byName('watch_status').execute({ format: 'json' }))
  // 空状态时 watchers 为空：先用结构清单校验根与 session
  assert.ok(sameSetWithOptional(Object.keys(status), Object.keys(manifest.watch_status.root), manifest.watch_status.root))
  const declared = Object.entries(manifest.watch_status.watcher).filter(([, level]) => level === 'stable').length
  assert.ok(declared > 0, '至少要有一个 stable 字段')
  for (const [, level] of Object.entries(manifest.watch_status.watcher)) {
    assert.ok(level === 'stable' || level === 'experimental' || level === 'optional', '级别只能是 stable / experimental / optional')
  }
})

test('optional 校验仍拒绝缺 stable 与未知字段，允许 optional 缺席或出现', () => {
  const shape = { required: 'stable', future: 'experimental', poll: 'optional' }
  assert.equal(sameSetWithOptional(['future'], Object.keys(shape), shape), false, '缺 stable 必须失败')
  assert.equal(sameSetWithOptional(['required', 'future', 'unknown'], Object.keys(shape), shape), false, '未知字段必须失败')
  assert.equal(sameSetWithOptional(['required', 'future'], Object.keys(shape), shape), true)
  assert.equal(sameSetWithOptional(['required', 'future', 'poll'], Object.keys(shape), shape), true)
})

// ── 新增登记的工具也要**真的被检查**（双盲 B 组 2026-12-04）──────────────
// 原来这段只对写死的 6 个工具做字段断言。往清单里加条目但测试不遍历，
// 等于给了一个「已登记」的假象 —— 字段改名照样没人拦。
//
// hub_route 是 Hub 预设的唯一数据入口（persona 直接教模型读它的 JSON），
// 它没有契约 = 改坏字段名不会有任何东西变红。
test('新登记的 hub_route / hub_inbox / sat_presets / watch_pr_status 字段也必须被核对', async () => {
  const { tools, mod: mod0 } = await loadTools()
  const byName = (name) => tools.find((tool) => tool.name === name)
  const parse = async (name, args) => JSON.parse(await byName(name).execute({ ...args, format: 'json' }))

  // hub_route：先建一条守，让 candidates 非空
  await byName('watch_start').execute({ repo: 'o/route', format: 'json' })
  const st = mod0.__test.readState()
  const sid = Object.values(st.watchers)[0].sessionId
  const route = await parse('hub_route', {
    subject: 'repo:o/route#1',
    rules: [{ kind: 'pattern', match: 'repo:o/', sessionId: sid }],
    candidates: [sid],
  })
  assert.ok(sameSetWithOptional(Object.keys(route), Object.keys(manifest.hub_route.root), manifest.hub_route.root),
    'hub_route 根字段变了：' + Object.keys(route).join(','))

  // hub_inbox：空箱也要能核对根字段
  const inbox = await parse('hub_inbox', {})
  assert.ok(sameSet(Object.keys(inbox), Object.keys(manifest.hub_inbox.root)),
    'hub_inbox 根字段变了：' + Object.keys(inbox).join(','))

  const presets = await parse('sat_presets', {})
  assert.ok(sameSetWithOptional(Object.keys(presets), Object.keys(manifest.sat_presets.root), manifest.sat_presets.root),
    'sat_presets 根字段变了：' + Object.keys(presets).join(','))
  // presets[] 的每条字段（有数据时才核）
  if (Array.isArray(presets.presets) && presets.presets.length) {
    assert.ok(sameSetWithOptional(Object.keys(presets.presets[0]),
      Object.keys(manifest.sat_presets.presets), manifest.sat_presets.presets),
      'sat_presets.presets[] 字段变了：' + Object.keys(presets.presets[0]).join(','))
  }

  const prStatus = await parse('watch_pr_status', {})
  assert.ok(sameSet(Object.keys(prStatus), Object.keys(manifest.watch_pr_status.root)),
    'watch_pr_status 根字段变了：' + Object.keys(prStatus).join(','))

  // **watcher 这一层以前一次都没核过**（双盲 B 组 2026-12-04 H7）：
  // 清单里登记了 8 个字段，实际漂到 24 个，没有任何测试会红。
  // 有数据时才核 —— 空列表没有 watcher[0]。
  if (Array.isArray(prStatus.watchers) && prStatus.watchers.length) {
    assert.ok(sameSetWithOptional(Object.keys(prStatus.watchers[0]),
      Object.keys(manifest.watch_pr_status.watcher), manifest.watch_pr_status.watcher),
      'watch_pr_status.watchers[] 字段变了：' + Object.keys(prStatus.watchers[0]).join(','))
  }
})

// ── 三个 PR 工具也要有契约（双盲 B 组 2026-12-04 M5）──────────────
//
// docs/json-契约.md 开篇承诺「除 repo_here 与 github 外的工具都支持 format:json」
// （即 13 个），但 watch_pr_start / watch_pr_stop / watch_pr_ack 三个**没有契约章节**，
// 清单里也没有条目。按清单写严格校验的适配层，在 PR 守这条线上完全失去依据。
test('watch_pr_start / watch_pr_stop / watch_pr_ack 的字段必须登记且被核对', async () => {
  const { tempDir } = await import('./fixtures/tmpdir.mjs')
  const { writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const dir = tempDir('pr-contract-')
  process.env.DSH_SUPERAGENT_STATE = dir
  process.env.DSH_SUPERAGENT_OFFLINE = '1'
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  const mod = await import('../lib/index.js?prcontract=' + Date.now())
  const bag = []
  mod.apply({
    tools: { register: (t) => bag.push(t) },
    webServer: { register: () => () => {} },
    get: (n) => (n === 'agents' ? { currentInitiator: () => ({ id: 'S1' }), get: () => ({ id: 'S1', status: 'idle' }) } : null),
    effect: (f) => f(), inject: () => {}, on() {},
  })
  const byName = (name) => bag.find((t) => t.name === name)
  const parse = async (name, args) => JSON.parse(String(await byName(name).execute({ ...args, format: 'json' })))

  const started = await parse('watch_pr_start', { repo: 'acme/p' })
  assert.ok(sameSetWithOptional(Object.keys(started),
    Object.keys(manifest.watch_pr_start.root), manifest.watch_pr_start.root),
    'watch_pr_start 字段变了：' + Object.keys(started).join(','))

  const stopped = await parse('watch_pr_stop', { repo: 'acme/p' })
  assert.ok(sameSetWithOptional(Object.keys(stopped),
    Object.keys(manifest.watch_pr_stop.root), manifest.watch_pr_stop.root),
    'watch_pr_stop 字段变了：' + Object.keys(stopped).join(','))

  // watch_pr_ack 需要 commentId 才不会去现查网络；离线桩下会走失败路径，
  // 两条形态都要能核对（成功形态用 before/seenCommentId/moved，失败形态带 error）。
  const acked = await parse('watch_pr_ack', { repo: 'acme/p', pr: 7, commentId: 1 })
  assert.ok(sameSetWithOptional(Object.keys(acked),
    Object.keys(manifest.watch_pr_ack.root), manifest.watch_pr_ack.root),
    'watch_pr_ack 字段变了：' + Object.keys(acked).join(','))
})

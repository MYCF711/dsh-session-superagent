// 寻址纯函数与未路由收件箱（Hub 阶段 1）
//
// 这个房回答一个问题：「一条守该不该叫醒、叫醒谁」。与 `decideWake` / `filterReason`
// 属同一个变化原因，所以放在 `lib/watch.js`，不另开文件。
//
// 两条必须锁死的契约：
// 1. **纯函数**：不读 env、不联网、不改入参 —— 写错一条规则不该让整个轮询停摆；
// 2. **未命中不静默丢弃**：返回 `unrouted`，由调用方进收件箱；不能塞 `filteredLog`
//    （那只有 5 条滑动窗口，三轮就被挤没）。
import assert from 'node:assert/strict'
import test from 'node:test'

import { resolveTarget, pushUnrouted, UNROUTED_MAX } from '../lib/watch.js'

const CANDIDATES = ['session-a', 'session-b']

test('空规则：返回 unrouted，且候选原样透出（零配置不影响旧行为）', () => {
  const r = resolveTarget({ subject: 'repo:acme/x', rules: [], candidates: CANDIDATES })
  assert.equal(r.targetSessionId, null)
  assert.equal(r.reason, 'unrouted')
  assert.deepEqual(r.candidates, CANDIDATES, '候选必须透出，否则预设无从选择')
})

test('显式绑定优先于一切，且不看 subject', () => {
  const r = resolveTarget({
    subject: '完全没关系的字符串',
    rules: [
      { kind: 'pattern', match: 'acme', sessionId: 'session-b' },
      { kind: 'explicit', sessionId: 'session-a' },
    ],
    candidates: CANDIDATES,
  })
  assert.equal(r.targetSessionId, 'session-a', '人工决定的优先级最高')
  assert.equal(r.reason, 'explicit')
})

test('正则命中返回对应会话；顺序敏感（首个命中即返回）', () => {
  const rules = [
    { id: 'first', kind: 'pattern', match: '^repo:acme/', sessionId: 'session-a' },
    { id: 'second', kind: 'pattern', match: 'acme', sessionId: 'session-b' },
  ]
  const r = resolveTarget({ subject: 'repo:acme/x', rules, candidates: CANDIDATES })
  assert.equal(r.targetSessionId, 'session-a')
  assert.equal(r.ruleId, 'first', '必须暴露命中的是哪条规则，否则出事无法追溯')
})

test('坏正则被跳过而不是抛错（一条写错的规则不该让轮询停摆）', () => {
  const rules = [
    { id: 'broken', kind: 'pattern', match: '([', sessionId: 'session-a' },
    { id: 'good', kind: 'pattern', match: 'acme', sessionId: 'session-b' },
  ]
  const r = resolveTarget({ subject: 'repo:acme/x', rules, candidates: CANDIDATES })
  assert.equal(r.targetSessionId, 'session-b', '坏规则跳过，后面的继续匹配')
})

test('正则不命中时继续往下走，最终 unrouted', () => {
  const r = resolveTarget({
    subject: 'repo:other/y',
    rules: [{ kind: 'pattern', match: '^repo:acme/', sessionId: 'session-a' }],
    candidates: CANDIDATES,
  })
  assert.equal(r.targetSessionId, null)
  assert.equal(r.reason, 'unrouted')
})

test('llm 级只透出候选、不做选择（房不调模型）', () => {
  const r = resolveTarget({
    subject: 'repo:acme/x',
    rules: [{ kind: 'llm', candidates: CANDIDATES }],
    candidates: CANDIDATES,
  })
  assert.equal(r.targetSessionId, null, '房不得替预设做选择')
  assert.equal(r.reason, 'llm')
  assert.deepEqual(r.candidates, CANDIDATES)
})

test('规则里 sessionId 为空/空白时跳过该条，不返回空目标', () => {
  for (const bad of ['', '   ', null, undefined]) {
    const r = resolveTarget({
      subject: 'repo:acme/x',
      rules: [{ kind: 'pattern', match: 'acme', sessionId: bad }],
      candidates: CANDIDATES,
    })
    assert.equal(r.targetSessionId, null, 'sessionId=' + JSON.stringify(bad) + ' 不该被当成目标')
    assert.equal(r.reason, 'unrouted')
  }
})

test('规则数组里的 null / 非对象被跳过，不炸', () => {
  const r = resolveTarget({ subject: 'x', rules: [null, 42, 'str', { kind: 'explicit', sessionId: 'session-a' }], candidates: CANDIDATES })
  assert.equal(r.targetSessionId, 'session-a')
})

test('候选里的空值被过滤', () => {
  const r = resolveTarget({ subject: 'x', rules: [], candidates: ['a', '', '  ', null, 'b'] })
  assert.deepEqual(r.candidates, ['a', 'b'])
})

test('纯函数：不修改入参（rules / candidates 原样）', () => {
  const rules = [{ kind: 'pattern', match: 'acme', sessionId: 'session-a' }]
  const candidates = [...CANDIDATES]
  const rulesSnapshot = JSON.stringify(rules)
  resolveTarget({ subject: 'repo:acme/x', rules, candidates })
  assert.equal(JSON.stringify(rules), rulesSnapshot, 'rules 不得被改')
  assert.deepEqual(candidates, CANDIDATES, 'candidates 不得被改')
})

// ── 未路由收件箱 ──────────────────────────────────────────────
test('pushUnrouted：追加到末尾，不改入参', () => {
  const before = [{ at: 't1' }]
  const after = pushUnrouted(before, { at: 't2' })
  assert.equal(before.length, 1, '入参不得被改（纯函数）')
  assert.equal(after.length, 2)
  assert.equal(after[after.length - 1].at, 't2', '新的在末尾')
})

test('pushUnrouted：超出上限丢最旧的，不是最新的', () => {
  // 用真实时间戳：截断按 `at` 排序丢最旧，假串（'t10' < 't2'）会排错
  const stamp = (i) => new Date(Date.UTC(2026, 11, 2, 10, 0, i)).toISOString()
  const many = Array.from({ length: UNROUTED_MAX }, (_, i) => ({ at: stamp(i) }))
  const after = pushUnrouted(many, { at: stamp(UNROUTED_MAX) })
  assert.equal(after.length, UNROUTED_MAX, '长度封顶')
  assert.ok(after.some((r) => r.at === stamp(UNROUTED_MAX)), '最新必须保留')
  assert.ok(!after.some((r) => r.at === stamp(0)), '丢掉的是最旧那条')
})

test('pushUnrouted 的容量必须明显大于 filteredLog 的 5 条', () => {
  assert.ok(UNROUTED_MAX >= 20, '收件箱是给人处理的队列，不能是 5 条调试窗口')
})

test('pushUnrouted：非数组入参当空数组处理', () => {
  assert.equal(pushUnrouted(null, { at: 'x' }).length, 1)
  assert.equal(pushUnrouted(undefined, { at: 'x' }).length, 1)
})

// ── hub_route 工具端到端：判定 + 收件箱落盘 ──────────────────────────
test('hub_route：命中返回目标，未命中记进收件箱且能在状态里读到', async () => {
  const { tempDir } = await import('./fixtures/tmpdir.mjs')
  const { readFileSync, mkdirSync } = await import('node:fs')
  const { join } = await import('node:path')
  const dir = tempDir('zhuli-hubroute-')
  mkdirSync(dir, { recursive: true })
  process.env.DSH_SUPERAGENT_STATE = dir
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  process.env.DSH_SUPERAGENT_OFFLINE = '1'

  const bag = []
  const me = { id: 'hub-a' }
  const mod = await import('../lib/index.js?hubroute=' + Date.now())
  mod.apply({
    tools: { register: (t) => bag.push(t) },
    webServer: { register: () => () => {} },
    get: (n) => (n === 'agents' ? { currentInitiator: () => me, get: (id) => ({ id, status: 'idle' }) } : null),
    effect: (fn) => fn(), inject: () => {}, on() {},
  })
  const route = bag.find((t) => t.name === 'hub_route')
  assert.ok(route, 'hub_route 必须已注册')

  // 命中
  const hit = JSON.parse(await route.execute({
    subject: 'repo:acme/x',
    rules: [{ kind: 'pattern', match: 'acme', sessionId: 'session-a' }],
    candidates: ['session-a'],
    format: 'json',
  }))
  assert.equal(hit.targetSessionId, 'session-a')
  assert.equal(hit.recorded, false, '命中不该进收件箱')

  // 未命中 → 落盘
  const miss = JSON.parse(await route.execute({
    subject: 'repo:other/y',
    rules: [{ kind: 'pattern', match: 'acme', sessionId: 'session-a' }],
    candidates: ['session-a', 'session-b'],
    format: 'json',
  }))
  assert.equal(miss.targetSessionId, null)
  assert.equal(miss.recorded, true, '未路由必须记进收件箱（绝不静默丢弃）')

  const state = JSON.parse(readFileSync(join(dir, 'watchers.json'), 'utf8'))
  assert.ok(Array.isArray(state.unrouted), '状态里必须有 unrouted 数组')
  assert.equal(state.unrouted.length, 1)
  const row = state.unrouted[0]
  assert.equal(row.subject, 'repo:other/y', '要记下当时的 subject，否则事后无法判断规则缺什么')
  assert.deepEqual(row.candidates, ['session-a', 'session-b'], '要记下当时的候选')
  assert.ok(row.at, '要有时间')
})

test('hub_route：record=false 时只判定、不落记录', async () => {
  const { tempDir } = await import('./fixtures/tmpdir.mjs')
  const { readFileSync, mkdirSync } = await import('node:fs')
  const { join } = await import('node:path')
  // 自己建目录，不读上一个测试留下的 process.env —— 那是隐式耦合，
  // CI 上并行/换序时就会红（2026-12-02 实际红过两次）。
  const dir = tempDir('zhuli-recfalse-')
  mkdirSync(dir, { recursive: true })
  process.env.DSH_SUPERAGENT_STATE = dir
  process.env.DSH_SUPERAGENT_OFFLINE = '1'
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  const before = (() => {
    try { return (JSON.parse(readFileSync(join(dir, 'watchers.json'), 'utf8')).unrouted || []).length } catch { return 0 }
  })()
  const bag = []
  const mod = await import('../lib/index.js?hubroute2=' + Date.now())
  mod.apply({
    tools: { register: (t) => bag.push(t) },
    webServer: { register: () => () => {} },
    get: (n) => (n === 'agents' ? { currentInitiator: () => ({ id: 'h' }), get: (id) => ({ id }) } : null),
    effect: (fn) => fn(), inject: () => {}, on() {},
  })
  const route = bag.find((t) => t.name === 'hub_route')
  const out = JSON.parse(await route.execute({ subject: 'x', rules: [], candidates: [], record: false, format: 'json' }))
  assert.equal(out.reason, 'unrouted')
  assert.equal(out.recorded, false, 'record=false 不得落记录')
  const after = (() => {
    try { return (JSON.parse(readFileSync(join(dir, 'watchers.json'), 'utf8')).unrouted || []).length } catch { return 0 }
  })()
  assert.equal(after, before, '收件箱条数不得变化')
})

test('hub_route：候选自动包含「已配置过的会话」（插件无法枚举宿主会话）', async () => {
  const { tempDir } = await import('./fixtures/tmpdir.mjs')
  const { writeFileSync, mkdirSync } = await import('node:fs')
  const { join } = await import('node:path')
  const dir = tempDir('zhuli-known-')
  mkdirSync(dir, { recursive: true })
  // 状态里已有：一条自守（sessionId=a）+ 一条分派（sessionId=b, owner=c）
  const base = { provider: 'github', enabled: true, intervalSec: 60, cursor: null, seen: {},
    lastReported: {}, cooldownMs: 0, ackLabel: '主理鱼:已处理', priority: {}, executionMode: 'inline', kind: 'issue' }
  writeFileSync(join(dir, 'watchers.json'), JSON.stringify({ watchers: {
    'o/a#session-a': { ...base, id: 'o/a#session-a', repo: 'o/a', sessionId: 'session-a' },
    'o/b#session-b': { ...base, id: 'o/b#session-b', repo: 'o/b', sessionId: 'session-b', ownerSessionId: 'session-c' },
  } }), 'utf8')
  process.env.DSH_SUPERAGENT_STATE = dir
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  process.env.DSH_SUPERAGENT_OFFLINE = '1'

  const bag = []
  const mod = await import('../lib/index.js?known=' + Date.now())
  mod.apply({
    tools: { register: (t) => bag.push(t) },
    webServer: { register: () => () => {} },
    // 以 session-c 身份调用：它是 o/b 那条分派守的 ownerSessionId。
    // 候选从『与我有关的会话』反推，所以调用方必须真的相关（2.0.23 起收紧了防泄露）。
    get: (n) => (n === 'agents' ? { currentInitiator: () => ({ id: 'session-c' }), get: (id) => ({ id }) } : null),
    effect: (fn) => fn(), inject: () => {}, on() {},
  })
  const route = bag.find((t) => t.name === 'hub_route')

  // 不传 candidates，靠状态反推
  const out = JSON.parse(await route.execute({ subject: 'x', rules: [{ kind: 'llm' }], format: 'json' }))
  assert.equal(out.reason, 'llm')
  // 只该看到「与我有关」的：session-b 是我（session-c）派出去的，session-a 无关。
  // 2.0.23 起候选不再是全量会话清单（那等于泄露别人 id），见下面的泄露测试。
  assert.ok(out.candidates.includes('session-b'), '候选里要有自己派出去的 session-b：' + JSON.stringify(out.candidates))
  assert.ok(!out.candidates.includes('session-a'), '无关会话不该出现：' + JSON.stringify(out.candidates))
  assert.ok(!out.candidates.includes('session-c'), '不该把自己列进候选')

  // 调用方显式给的也要并进去，且不重复
  const out2 = JSON.parse(await route.execute({
    subject: 'x',
    rules: [{ kind: 'llm' }],
    candidates: ['session-a', 'session-extra'],
    format: 'json',
  }))
  assert.ok(out2.candidates.includes('session-extra'), '显式候选必须保留')
  assert.equal(out2.candidates.filter((v) => v === 'session-a').length, 1, '去重')
})

// ── 快照时间必须可注入（否则门禁随日期漂移）───────────────────────
// 实测过的事故：`first-run.mjs` 用固定 NOW 造夹具（2026-11-02），但
// `stalenessNote` 没用传入的 now、退回 Date.now()，于是「今天 2026-12-02」
// 减「夹具 2026-11-02」正好 = 30 天，快照里凭空多出「躺了 30 天」。
// 这条 bug 被写进了快照基准，导致第三方跑 CI 换个日期就红。
test('stalenessNote 用传入的 now，不退回真实时钟', async () => {
  const { stalenessNote } = await import('../lib/gh-format.js')
  // 一个「60 天没动」的条目
  const item = { state: 'open', updated_at: '2026-01-01T00:00:00.000Z' }
  const fixedNow = Date.parse('2026-03-02T00:00:00.000Z') // 正好 60 天
  const withNow = stalenessNote(item, { now: fixedNow })
  assert.match(withNow, /躺了 60 天/, '传入 now 时必须按它算：' + withNow)
  // 同一条目、不同 now ⇒ 结果必须跟着变（证明真的用了参数，不是碰巧）
  const laterNow = Date.parse('2026-03-12T00:00:00.000Z') // 70 天
  assert.match(stalenessNote(item, { now: laterNow }), /躺了 70 天/)
})

test('快照生成把固定 NOW 传进渲染（不依赖今天几号）', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(new URL('../scripts/first-run.mjs', import.meta.url), 'utf8')
  const calls = src.match(/formatWatchText\([^)]*\{[\s\S]*?\}\)/g) || []
  assert.ok(calls.length >= 2, '至少两处 formatWatchText 调用')
  for (const call of calls) {
    assert.ok(/now:\s*NOW/.test(call), '每处都必须传 now: NOW，否则快照随日期漂移：\n' + call.slice(0, 160))
  }
})

// ── defer 原因不许被压成同一句 ─────────────────────────────────────
// 用户实机截图里，面板只显示「等待中 · 会话正忙，下一轮重试」——
// 而 `decideWake` 其实分得清「agent busy」与「N 个子任务在跑」。
// 把具体原因扔掉、统一写一句话，客户就分不清该等、该去停子任务，还是这是别的问题。
test('decideWake 的具体原因必须能被区分（不能被上层压成一句话）', async () => {
  const { decideWake } = await import('../lib/watch.js')
  const agentBusy = decideWake('running', { known: true, running: 0 })
  const subagentBusy = decideWake('idle', { known: true, running: 3 })

  assert.equal(agentBusy.ok, false)
  assert.equal(subagentBusy.ok, false)
  // 两条原因必须不同，否则上层只能给出一句含糊的「会话正忙」
  assert.notEqual(agentBusy.reason, subagentBusy.reason, '两种忙碌的原因必须可区分')
  assert.match(subagentBusy.reason, /子任务/, '子任务在跑要说出来')
  assert.match(agentBusy.reason, /busy|正忙/, 'agent 状态要说出来')
  // 都空闲才放行
  assert.equal(decideWake('idle', { known: true, running: 0 }).ok, true)
  // 子任务探测失败（known:false）不该把人挡在门外
  assert.equal(decideWake('idle', { known: false, running: 0 }).ok, true)
})

// ── 双盲 A 组发现的三个真缺陷（Lead 已独立复现，2026-12-02）────────────
test('ReDoS：可空分支重复 / 嵌套量词不会同步卡死（曾阻塞 1107ms）', async () => {
  const { resolveTarget } = await import('../lib/watch.js')
  const cases = [
    ['(a|a)*b', 'a'.repeat(24)],   // 可空分支重复
    ['(a+)+b', 'a'.repeat(24)],    // 嵌套量词
    ['(a*)*c', 'a'.repeat(24)],
  ]
  for (const [pattern, subject] of cases) {
    const t0 = Date.now()
    let ticks = 0
    const timer = setInterval(() => { ticks += 1 }, 10)
    const r = resolveTarget({ subject, rules: [{ kind: 'pattern', match: pattern, sessionId: 's1' }], candidates: ['s1'] })
    const ms = Date.now() - t0
    clearInterval(timer)
    // 判据：不能长时间占住事件循环（正常应当在几毫秒内）
    assert.ok(ms < 200, pattern + ' 阻塞了 ' + ms + 'ms（应 <200ms）')
    assert.equal(r.targetSessionId, null, pattern + ' 应被当成不命中跳过')
  }
})

test('正常正则仍然有效：防护不能把功能一起关掉', async () => {
  const { resolveTarget } = await import('../lib/watch.js')
  const ok = resolveTarget({
    subject: 'repo:acme/widgets',
    rules: [{ kind: 'pattern', match: '^repo:acme/', sessionId: 's1' }],
    candidates: ['s1'],
  })
  assert.equal(ok.targetSessionId, 's1', '普通正则该命中还是要命中')
  // 带分组的普通正则（非重复）也要能用
  const grouped = resolveTarget({
    subject: 'issue #42 bug',
    rules: [{ kind: 'pattern', match: '(issue|pr) #\\d+', sessionId: 's2' }],
    candidates: ['s2'],
  })
  assert.equal(grouped.targetSessionId, 's2', '分组但不重复的正则不该被误杀')
})

test('超长 subject 不喂给正则（外部输入不能无限长）', async () => {
  const { resolveTarget, PATTERN_SUBJECT_MAX } = await import('../lib/watch.js')
  const r = resolveTarget({
    subject: 'a'.repeat(PATTERN_SUBJECT_MAX + 1),
    rules: [{ kind: 'pattern', match: '^a+$', sessionId: 's1' }],
    candidates: ['s1'],
  })
  assert.equal(r.targetSessionId, null, '超长 subject 按不命中处理')
})

test('llm 规则不能吞掉它后面的规则（曾导致 explicit 永不被求值）', async () => {
  const { resolveTarget } = await import('../lib/watch.js')
  // llm 写在前面、explicit 写在后面：explicit 必须仍能命中
  const r = resolveTarget({
    subject: 'x',
    rules: [{ kind: 'llm' }, { kind: 'explicit', sessionId: 's9' }],
    candidates: ['s1', 's9'],
  })
  assert.equal(r.targetSessionId, 's9', 'llm 之后的显式绑定必须可达')
  assert.equal(r.reason, 'explicit')

  // 只有 llm、没有别的规则时，仍然返回 llm 候选给预设
  const only = resolveTarget({ subject: 'x', rules: [{ kind: 'llm' }], candidates: ['s1'] })
  assert.equal(only.reason, 'llm')
  assert.equal(only.targetSessionId, null, 'llm 级不做选择')
})

// ── Blocker 1：hub_route 不能谎报「已路由」────────────────────────────
// 以前只要规则命中就返回 targetSessionId，完全不看目标能否投递；而 watch_start
// 会独立拒绝死会话 / worker-* / 超长 id。两条判据不一致 ⇒ 事件既不在收件箱、
// 也没有任何 watcher = 凭空消失，违反「绝不静默丢弃」。
test('hub_route：目标不可达时降级为未路由并留痕，不谎报已路由', async () => {
  const { tempDir } = await import('./fixtures/tmpdir.mjs')
  const { mkdirSync } = await import('node:fs')
  const dir = tempDir('zhuli-unreach-')
  mkdirSync(dir, { recursive: true })
  process.env.DSH_SUPERAGENT_STATE = dir
  process.env.DSH_SUPERAGENT_OFFLINE = '1'
  process.env.DSH_SUPERAGENT_NO_POLL = '1'

  const bag = []
  const mod = await import('../lib/index.js?unreach=' + Date.now())
  mod.apply({
    tools: { register: (t) => bag.push(t) },
    webServer: { register: () => () => {} },
    // 关键：任何会话都不存在（get 返回 undefined）
    get: (n) => (n === 'agents' ? { currentInitiator: () => ({ id: 'hub' }), get: () => undefined } : null),
    effect: (fn) => fn(), inject: () => {}, on() {},
  })
  const route = bag.find((t) => t.name === 'hub_route')

  // 判据只看**工具返回值**，不读磁盘：落盘细节由上面那条 merge 测试单独负责。
  // 之前这条既查返回值又查磁盘内容，磁盘那份受同一目录里其它测试影响，
  // 在本机能过、在 CI 换序/并行时红（2026-12-02 红了两次）。
  const cases = [
    ['死会话', 'dead-session'],
    ['worker', 'worker-abc'],
    ['超长 id', 'x'.repeat(201)],
  ]
  for (const [label, sid] of cases) {
    const out = JSON.parse(await route.execute({
      subject: 'x', rules: [{ kind: 'explicit', sessionId: sid }], candidates: ['s1'], format: 'json',
    }))
    assert.equal(out.targetSessionId, null, label + ' 不可达时不该给出目标')
    assert.equal(out.recorded, true, label + ' 必须记进收件箱（否则事件消失）')
    assert.equal(out.reason, 'unrouted', label + ' 的 reason 应降级为 unrouted')
  }
})

// ── 收件箱并发合并（双盲 A 组 High，Lead 复现：4 进程各写 20 条只剩 24）──────
test('writeState 合并：未路由收件箱按内容并集，不是后写者覆盖', async () => {
  const { tempDir } = await import('./fixtures/tmpdir.mjs')
  const { mkdirSync, readFileSync, writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const dir = tempDir('zhuli-merge-')
  mkdirSync(dir, { recursive: true })
  process.env.DSH_SUPERAGENT_STATE = dir
  process.env.DSH_SUPERAGENT_OFFLINE = '1'
  process.env.DSH_SUPERAGENT_NO_POLL = '1'

  // 先落一份「盘上已有」的收件箱
  writeFileSync(join(dir, 'watchers.json'), JSON.stringify({
    watchers: {},
    unrouted: [
      { at: '2026-12-02T01:00:00.000Z', subject: 'disk-a', reason: 'unrouted' },
      { at: '2026-12-02T02:00:00.000Z', subject: 'disk-b', reason: 'unrouted' },
    ],
  }), 'utf8')

  const bag = []
  const mod = await import('../lib/index.js?mgmerge=' + Date.now())
  mod.apply({
    tools: { register: (t) => bag.push(t) },
    webServer: { register: () => () => {} },
    get: (n) => (n === 'agents' ? { currentInitiator: () => ({ id: 'hub' }), get: (id) => ({ id, status: 'idle' }) } : null),
    effect: (fn) => fn(), inject: () => {}, on() {},
  })
  const route = bag.find((t) => t.name === 'hub_route')
  await route.execute({ subject: 'mem-c', rules: [], candidates: [], format: 'json' })

  const state = JSON.parse(readFileSync(join(dir, 'watchers.json'), 'utf8'))
  const subjects = (state.unrouted || []).map((r) => r.subject)
  assert.ok(subjects.includes('disk-a'), '盘上原有条目不能被覆盖掉：' + JSON.stringify(subjects))
  assert.ok(subjects.includes('disk-b'))
  assert.ok(subjects.includes('mem-c'), '新写进去的也要在')
})

// ── 候选列表不能变成会话清单泄露通道（双盲 A 组 High）──────────────────
// 以前 knownSessions() 无条件返回全部会话 id：任意会话调一次 hub_route
// 就能拿到别人的 id（A 组实测 CAROL 拿到 ALICE/BOB）。
test('hub_route 候选只含与自己有关系的会话，不泄露无关会话', async () => {
  const { tempDir } = await import('./fixtures/tmpdir.mjs')
  const { mkdirSync, writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const dir = tempDir('zhuli-scope-')
  mkdirSync(dir, { recursive: true })
  const base = {
    provider: 'github', enabled: true, intervalSec: 60, cursor: null, seen: {}, lastReported: {},
    cooldownMs: 0, ackLabel: 'x', priority: {}, executionMode: 'inline', kind: 'issue',
  }
  writeFileSync(join(dir, 'watchers.json'), JSON.stringify({ watchers: {
    'o/a#ALICE': { ...base, id: 'o/a#ALICE', repo: 'o/a', sessionId: 'ALICE' },
    'o/b#BOB': { ...base, id: 'o/b#BOB', repo: 'o/b', sessionId: 'BOB', ownerSessionId: 'ALICE' },
  } }), 'utf8')
  process.env.DSH_SUPERAGENT_STATE = dir
  process.env.DSH_SUPERAGENT_OFFLINE = '1'
  process.env.DSH_SUPERAGENT_NO_POLL = '1'

  const as = async (who) => {
    const bag = []
    const mod = await import('../lib/index.js?scope=' + who + '=' + Date.now())
    mod.apply({
      tools: { register: (t) => bag.push(t) },
      webServer: { register: () => () => {} },
      get: (n) => (n === 'agents' ? { currentInitiator: () => ({ id: who }), get: (id) => ({ id, status: 'idle' }) } : null),
      effect: (fn) => fn(), inject: () => {}, on() {},
    })
    const r = bag.find((t) => t.name === 'hub_route')
    const out = JSON.parse(await r.execute({ subject: 'x', rules: [{ kind: 'llm' }], candidates: [], format: 'json' }))
    return out.candidates
  }

  const alice = await as('ALICE')
  assert.ok(alice.includes('BOB'), 'ALICE 应能看到自己派出去的 BOB：' + JSON.stringify(alice))
  assert.ok(!alice.includes('ALICE'), '不该把自己列进候选')
  const carol = await as('CAROL')
  assert.deepEqual(carol, [], '无关会话不该拿到任何别人的 id：' + JSON.stringify(carol))
})

// ── 收件箱去重（双盲 A 组 Medium：重复噪音挤掉真实事件）──────────────
test('pushUnroutedDedup：同 subject+reason 只留一条并累计次数', async () => {
  const { pushUnroutedDedup, unroutedKey } = await import('../lib/watch.js')
  assert.equal(unroutedKey({ subject: 'a', reason: 'r' }), unroutedKey({ subject: 'a', reason: 'r' }))
  assert.notEqual(unroutedKey({ subject: 'a', reason: 'r' }), unroutedKey({ subject: 'a', reason: 'llm' }))

  let list = []
  // 同一分钟内重复（真实场景：同一来源每分钟多次抖动），应按分钟粒度合并
  for (let i = 0; i < 10; i += 1) {
    list = pushUnroutedDedup(list, { subject: 'noisy', reason: 'unrouted', at: '2026-12-02T10:00:0' + (i % 10) + 'Z' })
  }
  assert.equal(list.length, 1, '同一分钟的同一条不该刷屏成 10 条')
  assert.equal(list[0].seenCount, 10, '要记下它其实来了 10 次')
  // 位置不变：不会因为反复出现而插队到最前
  list = pushUnroutedDedup(list, { subject: 'other', reason: 'unrouted', at: '2026-12-02T10:00:09Z' })
  assert.equal(list[0].subject, 'noisy', '先到的保持在原位')
})

test('收件箱去重后，真实事件不会被同类噪音挤出上限', async () => {
  const { tempDir } = await import('./fixtures/tmpdir.mjs')
  const { mkdirSync, readFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const dir = tempDir('zhuli-dedup-')
  mkdirSync(dir, { recursive: true })
  process.env.DSH_SUPERAGENT_STATE = dir
  process.env.DSH_SUPERAGENT_OFFLINE = '1'
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  const bag = []
  const mod = await import('../lib/index.js?dedup=' + Date.now())
  mod.apply({
    tools: { register: (t) => bag.push(t) },
    webServer: { register: () => () => {} },
    get: (n) => (n === 'agents' ? { currentInitiator: () => ({ id: 'hub' }), get: (id) => ({ id, status: 'idle' }) } : null),
    effect: (fn) => fn(), inject: () => {}, on() {},
  })
  const route = bag.find((t) => t.name === 'hub_route')
  // 60 条同类噪音 + 2 条真实事件
  for (let i = 0; i < 60; i += 1) await route.execute({ subject: 'noisy', rules: [], candidates: [], format: 'json' })
  for (const s of ['real-1', 'real-2']) await route.execute({ subject: s, rules: [], candidates: [], format: 'json' })

  const rows = JSON.parse(readFileSync(join(dir, 'watchers.json'), 'utf8')).unrouted || []
  const subjects = rows.map((r) => r.subject)
  assert.ok(subjects.includes('real-1') && subjects.includes('real-2'), '真实事件必须还在：' + JSON.stringify(subjects))
  assert.equal(subjects.filter((s) => s === 'noisy').length, 1, '同类噪音只留一条')
})

// ── 收件箱清理（双盲 A 组 Medium：只进不出）─────────────────────────
// 收件箱只进不出 = 一次误配刷进来的噪音永久占位，用户既处理不掉也看不全。
// 那不是「绝不静默丢弃」，而是「永不清理」。清理必须由人触发。
test('dropUnrouted 按 subject 匹配（不是按内部 key）', async () => {
  const { dropUnrouted } = await import('../lib/watch.js')
  const list = [
    { subject: 'repo:a', reason: 'unrouted' },
    { subject: 'repo:b', reason: 'unrouted' },
    { subject: 'repo:a', reason: 'llm' },
  ]
  const out = dropUnrouted(list, ['repo:a'])
  assert.deepEqual(out.map((r) => r.subject), ['repo:b'], '同一 subject 的不同 reason 一起清掉')
  assert.equal(list.length, 3, '不改入参')
  assert.deepEqual(dropUnrouted(list, []).length, 3, '空列表不动任何条目')
})

test('hub_inbox：能列出、能按 subject 移除、能清空、写操作要 confirm', async () => {
  const { tempDir } = await import('./fixtures/tmpdir.mjs')
  const { mkdirSync, readFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const dir = tempDir('zhuli-inbox-')
  mkdirSync(dir, { recursive: true })
  process.env.DSH_SUPERAGENT_STATE = dir
  process.env.DSH_SUPERAGENT_OFFLINE = '1'
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  const bag = []
  const mod = await import('../lib/index.js?inbox=' + Date.now())
  mod.apply({
    tools: { register: (t) => bag.push(t) },
    webServer: { register: () => () => {} },
    get: (n) => (n === 'agents' ? { currentInitiator: () => ({ id: 'hub' }), get: (id) => ({ id, status: 'idle' }) } : null),
    effect: (fn) => fn(), inject: () => {}, on() {},
  })
  const route = bag.find((t) => t.name === 'hub_route')
  const inbox = bag.find((t) => t.name === 'hub_inbox')
  assert.ok(inbox, 'hub_inbox 必须已注册')
  for (const s of ['a', 'b', 'c']) await route.execute({ subject: s, rules: [], candidates: [], format: 'json' })

  const listed = JSON.parse(await inbox.execute({ format: 'json' }))
  assert.equal(listed.count, 3)

  // 没有 confirm 不许写
  const refused = String(await inbox.execute({ clear: true }))
  assert.match(refused, /confirm/i, '写操作缺 confirm 必须被拒：' + refused)
  assert.equal(JSON.parse(readFileSync(join(dir, 'watchers.json'), 'utf8')).unrouted.length, 3, '被拒时不能动数据')

  // 按 subject 移除
  const dropped = JSON.parse(await inbox.execute({ drop: ['a'], confirm: true, format: 'json' }))
  assert.equal(dropped.removed, 1)
  const left = JSON.parse(readFileSync(join(dir, 'watchers.json'), 'utf8')).unrouted.map((r) => r.subject)
  assert.deepEqual(left, ['b', 'c'], '清理必须真的写进磁盘（不能被合并逻辑并回来）：' + JSON.stringify(left))

  // 清空
  const cleared = JSON.parse(await inbox.execute({ clear: true, confirm: true, format: 'json' }))
  assert.equal(cleared.removed, 2)
  assert.equal(JSON.parse(readFileSync(join(dir, 'watchers.json'), 'utf8')).unrouted.length, 0)

  // 清空后新事件仍能正常进
  await route.execute({ subject: 'after-clear', rules: [], candidates: [], format: 'json' })
  const after = JSON.parse(readFileSync(join(dir, 'watchers.json'), 'utf8')).unrouted.map((r) => r.subject)
  assert.deepEqual(after, ['after-clear'], '清空不应把收件箱弄坏')
})

// ── 去重不能误合并不同事件（Lead 自查发现的真缺陷）──────────────────
// 第一版去重 key 只有 subject+reason：同一仓库下的 issue #1 与 #2 被当成同一事件合并，
// 后者等于被静默丢弃 —— 收件箱存在的全部意义就是「绝不静默丢弃」。
test('去重按事件身份：不同 issue 不合并，同分钟噪音仍合并', async () => {
  const { pushUnroutedDedup } = await import('../lib/watch.js')
  // 不同 issue 靠 **subject 自己带编号** 区分（subject 就是调用方给的事件标识）：
  // `repo:acme/x#42` 与 `repo:acme/x#43` 天然不同。
  let byIssue = []
  byIssue = pushUnroutedDedup(byIssue, { subject: 'repo:acme/x#42', reason: 'unrouted', at: '2026-12-02T10:00:00Z' })
  byIssue = pushUnroutedDedup(byIssue, { subject: 'repo:acme/x#43', reason: 'unrouted', at: '2026-12-02T10:00:00Z' })
  assert.equal(byIssue.length, 2, 'subject 带编号时，不同 issue 必须分开')

  // 而同一 subject（调用方只给到仓库级）本就是「同一来源的连续动静」，合并是对的
  let byRepo = []
  byRepo = pushUnroutedDedup(byRepo, { subject: 'repo:acme/x', reason: 'unrouted', at: '2026-12-02T10:00:00Z' })
  byRepo = pushUnroutedDedup(byRepo, { subject: 'repo:acme/x', reason: 'unrouted', at: '2026-12-02T10:00:01Z' })
  assert.equal(byRepo.length, 1, '同 subject 应合并（去重身份不含时间）')
  assert.equal(byRepo[0].seenCount, 2)

  // 无标识但同一分钟：噪音应合并
  let noisy = []
  noisy = pushUnroutedDedup(noisy, { subject: 'noisy', reason: 'unrouted', at: '2026-12-02T10:00:01Z' })
  noisy = pushUnroutedDedup(noisy, { subject: 'noisy', reason: 'unrouted', at: '2026-12-02T10:00:45Z' })
  assert.equal(noisy.length, 1, '同一分钟内重复噪音应合并')
  assert.equal(noisy[0].seenCount, 2)

  // 同一 subject 跨时间：应合并为一条（去重身份不含时间）。
  // 带时间会让同一条事件的每次出现都变成新条目 —— 去重完全失效（实测隔一分钟就是 2 条）。
  let spread = []
  spread = pushUnroutedDedup(spread, { subject: 'noisy', reason: 'unrouted', at: '2026-12-02T10:00:01Z' })
  spread = pushUnroutedDedup(spread, { subject: 'noisy', reason: 'unrouted', at: '2026-12-02T10:05:01Z' })
  assert.equal(spread.length, 1, '同一 subject 的重复动静应合并')
  assert.equal(spread[0].seenCount, 2)
})

// ── 等待回执 / 回复通道（目标里明确要求的第 4 批）──────────────────
// 设计文档 3.3 留了一个未核实前提：插件能不能用宿主团队 API。本轮实测确认
// 拿不到（apply 与工具执行期 ctx.get 只请求过 agents，从不请求 agentTeams），
// 所以走「用 /state 的 history 展示『已投递、等待中』」这条分支 —— 判据全在已有字段上。
test('receiptState：投递后未 ack = 已投递等待中；ack 之后 = 已处理', async () => {
  const { receiptState } = await import('../lib/watch.js')
  const now = Date.parse('2026-12-02T10:10:00Z')

  // 发出去了，对方还没回执
  const waiting = receiptState({ lastWake: '2026-12-02T10:00:00Z', lastAcked: null }, now)
  assert.equal(waiting.state, 'delivered-waiting', '发出但没 ack 就是等待中')
  assert.equal(waiting.ageMs, 10 * 60 * 1000, '要能算出等了多久')

  // 对方 ack 了，且在投递之后
  const acked = receiptState({
    lastWake: '2026-12-02T10:00:00Z',
    lastAcked: { at: '2026-12-02T10:05:00Z', numbers: [1] },
  }, now)
  assert.equal(acked.state, 'acked', 'ack 在投递之后 = 已处理')

  // ack 是上一次的（早于本次投递）—— 不能当成这次已处理
  const stale = receiptState({
    lastWake: '2026-12-02T10:08:00Z',
    lastAcked: { at: '2026-12-02T09:00:00Z' },
  }, now)
  assert.equal(stale.state, 'delivered-waiting', '旧的 ack 不能算这次的已处理')
})

test('receiptState：投递失败与从未投递要分开', async () => {
  const { receiptState } = await import('../lib/watch.js')
  // 投递失败 = 未送达，不是「等待中」（否则用户会以为对方在忙）
  assert.equal(receiptState({ lastWake: 'failed: busy' }).state, 'not-delivered')
  // 从没投递过
  assert.equal(receiptState({}).state, 'idle')
  assert.equal(receiptState(null).state, 'idle')
  // 坏数据不能抛
  assert.equal(receiptState({ lastWake: 'not-a-date' }).state, 'idle')
})

// 回执文案必须真的出现在渲染结果里。
// 注意：不能用 panel-harness 的 render() 断言 —— 行标题走的是宿主 Orbit 组件，
// 裸 harness 里那条分支不成立（实测 title 属性根本不存在），单测会假过。
// 所以这里只钉住「服务端算出 receipt 并放进 /state」这一段，视觉由真实浏览器脚本验。
test('/state 投影带 receipt：issue 与 PR 两条路径都要有', async () => {
  const { receiptState } = await import('../lib/watch.js')
  // 服务端判据（纯函数）
  const r = receiptState({
    lastWake: '2026-12-02T10:00:00Z',
    lastAcked: null,
  }, Date.parse('2026-12-02T10:30:00Z'))
  assert.equal(r.state, 'delivered-waiting')
  assert.equal(r.ageMs, 30 * 60 * 1000)

  // 投影代码里两条路径都调用了 receiptState（静态断言，防只改一条）
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
  // 2.0.80 起 receiptState 多了两个参数（时间 + 会话状态探测），匹配模式相应放宽；仍要求两处。
  const hits = (src.match(/receipt: receiptState\(w[,)]/g) || []).length
  assert.equal(hits, 2, 'issue 与 PR 两条投影都要带 receipt，实际 ' + hits + ' 处')
})

// ── 投递通道优先级与「忙时注入」的实际边界 ─────────────────────────
// 文档说「忙时注入可能重复发送」，但那条从未验证过。这里把**能验证的部分**钉死：
// 忙时根本走不到 steer —— wake() 在投递之前就被 decideWake 挡住。
// 于是「改这道门」不是「让它更快」，而是「打开一条从没跑过的路径」。
test('wake：会话忙时被 decideWake 挡住，steer 一次都不会被调用', async () => {
  const { tempDir } = await import('./fixtures/tmpdir.mjs')
  const { mkdirSync } = await import('node:fs')
  const dir = tempDir('zhuli-busy-')
  mkdirSync(dir, { recursive: true })
  process.env.DSH_SUPERAGENT_STATE = dir
  process.env.DSH_SUPERAGENT_OFFLINE = '1'
  process.env.DSH_SUPERAGENT_NO_POLL = '1'

  const calls = []
  const busy = { status: 'running', followup: () => calls.push('followup'), steer: () => calls.push('steer') }
  const mod = await import('../lib/index.js?busy=' + Date.now())
  mod.apply({
    tools: { register: () => {} },
    webServer: { register: () => () => {} },
    get: (n) => (n === 'agents' ? { currentInitiator: () => ({ id: 'busy-1' }), get: () => busy } : undefined),
    effect: (fn) => fn(), inject: () => {}, on() {},
  })
  const wake = mod.__test && mod.__test.wake
  assert.equal(typeof wake, 'function', 'wake 必须通过 __test 暴露，否则这条断言无从验证')

  const r = wake({ get: (n) => (n === 'agents' ? { get: () => busy } : undefined) }, 'busy-1', '【主理鱼】a/b 有 1 条新动态')
  assert.equal(r.ok, false, '忙时必须拒绝')
  assert.equal(r.busy, true)
  assert.deepEqual(calls, [], '忙时一个投递通道都不该被调用（steer 也不行）')
})

test('wake：空闲时优先 followup（steer 只是没有 followup 时的兜底）', async () => {
  const { tempDir } = await import('./fixtures/tmpdir.mjs')
  const { mkdirSync } = await import('node:fs')
  const dir = tempDir('zhuli-idle-')
  mkdirSync(dir, { recursive: true })
  process.env.DSH_SUPERAGENT_STATE = dir
  process.env.DSH_SUPERAGENT_OFFLINE = '1'
  process.env.DSH_SUPERAGENT_NO_POLL = '1'

  const calls = []
  const idle = { status: 'idle', followup: () => calls.push('followup'), steer: () => calls.push('steer') }
  const mod = await import('../lib/index.js?idle=' + Date.now())
  mod.apply({
    tools: { register: () => {} },
    webServer: { register: () => () => {} },
    get: (n) => (n === 'agents' ? { currentInitiator: () => ({ id: 's1' }), get: () => idle } : undefined),
    effect: (fn) => fn(), inject: () => {}, on() {},
  })
  const r = mod.__test.wake({ get: (n) => (n === 'agents' ? { get: () => idle } : undefined) }, 's1', '【主理鱼】a/b 有 1 条新动态')
  assert.equal(r.ok, true)
  assert.equal(r.via, 'followup', '两个通道都在时选 followup（它会启动驱动，成为真正的用户轮次）')
  assert.deepEqual(calls, ['followup'], 'steer 不该被调用')
})

// ── Blocker：清理必须基于「锁内最新值」，不能用入口快照（双盲 B 组报，Lead 已复现）──
// 原实现：list = readUnrouted()（入口快照）→ next = drop(list) → writeState(unroutedReplace:true)。
// 「读快照之后、写回之前」别人写进来的事件被整条抹掉（实测 drop 后 CONCURRENT 消失）。
// 修复：走 unroutedMutator —— 拿到锁内 disk 的最新值才计算。
//
// 这里直接钉住**契约**而不是模拟时序：旧实现根本不接受 mutator，
// 所以只要断言「mutator 拿到的 base 是磁盘最新值」，退回旧算法就必然失败。
test('hub_inbox 清理：经由 unroutedMutator 基于锁内最新值计算', async () => {
  const { tempDir } = await import('./fixtures/tmpdir.mjs')
  const { mkdirSync, readFileSync, writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const dir = tempDir('zhuli-conc-')
  mkdirSync(dir, { recursive: true })
  process.env.DSH_SUPERAGENT_STATE = dir
  process.env.DSH_SUPERAGENT_OFFLINE = '1'
  process.env.DSH_SUPERAGENT_NO_POLL = '1'

  const bag = []
  const mod = await import('../lib/index.js?conc=' + Date.now())
  mod.apply({
    tools: { register: (t) => bag.push(t) },
    webServer: { register: () => () => {} },
    get: (n) => (n === 'agents' ? { currentInitiator: () => ({ id: 'hub' }), get: (id) => ({ id, status: 'idle' }) } : null),
    effect: (fn) => fn(), inject: () => {}, on() {},
  })
  const route = bag.find((t) => t.name === 'hub_route')
  const inbox = bag.find((t) => t.name === 'hub_inbox')
  for (const s of ['a', 'b']) await route.execute({ subject: s, rules: [], candidates: [], format: 'json' })

  // 直接验证 writeState 的契约：mutator 收到的 base 必须是**磁盘上的最新值**
  const { __test } = mod
  assert.ok(__test && typeof __test.writeState === 'function', 'writeState 应通过 __test 暴露')

  // 先让盘上有 CONCURRENT（模拟另一个写者）
  const st = JSON.parse(readFileSync(join(dir, 'watchers.json'), 'utf8'))
  st.unrouted.push({ subject: 'CONCURRENT', reason: 'unrouted', at: new Date().toISOString() })
  writeFileSync(join(dir, 'watchers.json'), JSON.stringify(st), 'utf8')

  let seenBase = null
  __test.writeState({ ...JSON.parse(readFileSync(join(dir, 'watchers.json'), 'utf8')), unrouted: [{ subject: 'STALE' }] }, {
    unroutedMutator: (current) => {
      seenBase = (current || []).map((r) => r.subject)
      return current
    },
  })
  assert.ok(seenBase && seenBase.includes('CONCURRENT'),
    'mutator 必须收到磁盘最新值（含并发写入的 CONCURRENT），实际 ' + JSON.stringify(seenBase))
  assert.ok(!seenBase.includes('STALE'),
    '不能把调用方手里的陈旧列表当成 base，实际 ' + JSON.stringify(seenBase))

  // 端到端：drop 后并发条目仍在
  const after = JSON.parse(readFileSync(join(dir, 'watchers.json'), 'utf8')).unrouted.map((x) => x.subject)
  assert.ok(after.includes('CONCURRENT'), '端到端也不能丢：' + JSON.stringify(after))
})

// ── 端到端：唤醒正文 → source.labels → subject → 规则命中 ──────────────
// 这条链路以前是断的：标签抽不出来（2.0.38 修了 source 侧），
// 但预设文档没告诉 Hub 拼 subject 时带上 labels，于是「按标签路由」照样命不中。
// 这里把整条链路一次走完，任何一环断掉都会红。
test('标签路由端到端：正文里的标签能一路走到规则命中', async () => {
  const { resolveTarget } = await import('../lib/watch.js')
  const mod = await import('../lib/index.js?label-e2e=' + Date.now())
  const facts = mod.__test.wakeSourceFacts
  // 反斜杠用 fromCharCode 构造，避免测试文件里的多层转义把它吃掉
  const BS = String.fromCharCode(92)

  const body = '【主理鱼】acme/widgets 有 1 条新动态\n'
    + '- #42 (issue) 标签: p1, bug 指派: @x https://github.com/acme/widgets/issues/42'
  const src = facts(body, 'github')
  assert.equal(src.labels, 'p1,bug', 'source 侧要能抽出标签')

  // 按预设文档指导拼 subject（能取到的段都带上）
  const subject = [
    'channel:' + src.channel,
    'repo:' + src.repo,
    'cause:' + src.cause,
    src.labels ? 'labels:' + src.labels : null,
  ].filter(Boolean).join(' ')
  assert.ok(subject.includes('labels:p1,bug'), 'subject 要带上标签段：' + subject)

  // 命中
  const hit = resolveTarget({ subject, rules: [{ kind: 'pattern', match: 'labels:p1' + BS + 'b', sessionId: 's-p1' }], candidates: [] })
  assert.equal(hit.targetSessionId, 's-p1', '标签规则必须命中')
  assert.equal(hit.reason, 'pattern')

  // 不误命中
  const miss = resolveTarget({ subject, rules: [{ kind: 'pattern', match: 'labels:p9' + BS + 'b', sessionId: 's-p9' }], candidates: [] })
  assert.equal(miss.targetSessionId, null, '别的标签不能误命中')
  assert.equal(miss.reason, 'unrouted')
})

// ── deferReason 必须跟着报错更新（实测踩到的告警缺陷）───────────────
// 面板按 deferReason 分档：'etag-stale' 这类属于「等待中」（灰），
// 'session-missing' 这类才用警告色。实测本机有一条守的目标会话已消失 **1210 分钟**，
// lastError 明明写着「会话已不在」，但 deferReason 还停在上一轮的 'etag-stale' ——
// 于是面板把它渲染成温和的“还在等”，用户完全看不出这是条废守。
test('setEntryError：带 code 时更新 deferReason，不带时清掉旧值', async () => {
  const mod = await import('../lib/index.js?defer=' + Date.now())
  const setErr = mod.__test.setEntryError
  assert.equal(typeof setErr, 'function', 'setEntryError 要暴露给单测')

  // 带 code：覆盖旧的温和分类
  const e1 = { deferReason: 'etag-stale', lastError: null }
  setErr(e1, '会话已不在', 'session-missing')
  assert.equal(e1.deferReason, 'session-missing', '报错要覆盖上一轮的 deferReason')
  assert.equal(e1.lastError, '会话已不在')
  assert.ok(e1.lastErrorAt, '要记时间')

  // 不带 code：旧值不能跨轮继续生效（否则又会渲染成“等待中”）
  const e2 = { deferReason: 'etag-stale' }
  setErr(e2, '其它错误')
  assert.equal(e2.deferReason, undefined, '旧 deferReason 必须清掉，否则掩盖真实故障')
})

// ── 收件箱满额时必须报出丢弃数（工具描述承诺「never silently dropped」）──
// 上限 50，超了按「丢最旧」截断 —— 取舍本身是对的（最新事件更该留），
// 但**以前完全无痕**：用户只看到 50 条，不知道已有 N 条被挤掉。
// 而 hub_route 的工具描述写着 never silently dropped。说了不丢、实际会丢、还不告诉你丢了几条。
test('hub_route：收件箱满后必须报出被上限挤掉的条数', async () => {
  const { tempDir } = await import('./fixtures/tmpdir.mjs')
  const { mkdirSync } = await import('node:fs')
  const dir = tempDir('zhuli-cap-')
  mkdirSync(dir, { recursive: true })
  process.env.DSH_SUPERAGENT_STATE = dir
  process.env.DSH_SUPERAGENT_OFFLINE = '1'
  process.env.DSH_SUPERAGENT_NO_POLL = '1'

  const bag = []
  const mod = await import('../lib/index.js?capmsg=' + Date.now())
  mod.apply({
    tools: { register: (t) => bag.push(t) },
    webServer: { register: () => () => {} },
    get: (n) => (n === 'agents' ? { currentInitiator: () => ({ id: 'h' }), get: (i) => ({ id: i, status: 'idle' }) } : null),
    effect: (fn) => fn(), inject: () => {}, on() {},
  })
  const route = bag.find((t) => t.name === 'hub_route')

  // 塞满 50 条（不触发丢弃）
  for (let i = 0; i < 50; i++) await route.execute({ subject: 'e-' + i, rules: [], candidates: [] })
  const first = JSON.parse(await route.execute({ subject: 'e-50', rules: [], candidates: [], format: 'json' }))
  assert.equal(first.droppedByCap, 1, '第 51 条进来时应有 1 条被挤掉')

  // 文本模式也要说清，不能只回「不会丢」
  const txt = await route.execute({ subject: 'e-51', rules: [], candidates: [] })
  assert.match(String(txt), /被上限挤掉|另有/, '文本输出必须点明有条目被挤掉，实际：' + txt)

  // 未满时不该无中生有
  const dir2 = tempDir('zhuli-cap2-')
  mkdirSync(dir2, { recursive: true })
  process.env.DSH_SUPERAGENT_STATE = dir2
  const bag2 = []
  const mod2 = await import('../lib/index.js?capmsg2=' + Date.now())
  mod2.apply({
    tools: { register: (t) => bag2.push(t) },
    webServer: { register: () => () => {} },
    get: (n) => (n === 'agents' ? { currentInitiator: () => ({ id: 'h' }), get: (i) => ({ id: i, status: 'idle' }) } : null),
    effect: (fn) => fn(), inject: () => {}, on() {},
  })
  const route2 = bag2.find((t) => t.name === 'hub_route')
  const ok = JSON.parse(await route2.execute({ subject: 'only', rules: [], candidates: [], format: 'json' }))
  assert.equal(ok.droppedByCap, undefined, '没满额时不该出现 droppedByCap')
})

// ── 目标不可达时必须说清「为什么」──
// 双盲 A 组 Blocker 的修复：规则算出了目标但那个会话不在，要降级成未路由并留痕（不能凭空消失）。
// 但**留痕只写进了收件箱，返回值里看不到** —— 调用方只知道 unrouted，
// 不知道「本来要投给 gone、因为会话不在所以没投」，排查得去翻状态文件。
test('hub_route：目标不可达时返回 rejectedTarget 说明原因', async () => {
  const { tempDir } = await import('./fixtures/tmpdir.mjs')
  const { mkdirSync } = await import('node:fs')
  const dir = tempDir('zhuli-rej-')
  mkdirSync(dir, { recursive: true })
  process.env.DSH_SUPERAGENT_STATE = dir
  process.env.DSH_SUPERAGENT_OFFLINE = '1'
  process.env.DSH_SUPERAGENT_NO_POLL = '1'

  const bag = []
  const mod = await import('../lib/index.js?rejvis=' + Date.now())
  mod.apply({
    tools: { register: (t) => bag.push(t) },
    webServer: { register: () => () => {} },
    // 'gone' 不可达；其它会话正常
    get: (n) => (n === 'agents'
      ? { currentInitiator: () => ({ id: 'h' }), get: (i) => (i === 'gone' ? undefined : { id: i, status: 'idle' }) }
      : null),
    effect: (fn) => fn(), inject: () => {}, on() {},
  })
  const route = bag.find((t) => t.name === 'hub_route')

  const r = JSON.parse(await route.execute({
    subject: 'evt', rules: [{ kind: 'explicit', sessionId: 'gone' }], candidates: ['alive'], format: 'json',
  }))
  assert.equal(r.targetSessionId, null, '不可达目标必须降级')
  assert.equal(r.reason, 'unrouted')
  assert.equal(r.recorded, true, '降级后必须留痕，不能凭空消失')
  assert.ok(r.rejectedTarget, '要报出被拒的目标，否则调用方不知道发生了什么')
  assert.equal(r.rejectedTarget.sessionId, 'gone')
  assert.match(String(r.rejectedTarget.reason), /不在宿主/, '要说清为什么不可达')

  // 文本模式也要说清
  const txt = await route.execute({ subject: 'e2', rules: [{ kind: 'explicit', sessionId: 'gone' }], candidates: ['alive'] })
  assert.match(String(txt), /不可达/, '文本输出要说明降级原因，实际：' + txt)
})

// ── ack 不等于结案（issue #82 的核心结论）──────────────────────────
// 「已处理」只是说这一批处理过了，不是这条守结束了。
// 现有回执测试覆盖了四态，但**没有一条专门钉住「acked 之后再来新事件要能重新变成待收」** ——
// 而这是 ack 语义的关键：如果 acked 是终态，回执一打，后续事件就再也不唤醒了。
test('receiptState：acked 之后的新唤醒必须回到 delivered-waiting（ack 不是终态）', async () => {
  const { receiptState } = await import('../lib/watch.js')
  const now = Date.parse('2026-12-03T00:00:00Z')

  // 1) 投递后、还没 ack
  const delivered = { lastWake: '2026-12-02T23:00:00Z', lastAcked: null }
  assert.equal(receiptState(delivered, now).state, 'delivered-waiting')

  // 2) ack 晚于投递 → 已处理
  const acked = { lastWake: '2026-12-02T23:00:00Z', lastAcked: { at: '2026-12-02T23:30:00Z' } }
  assert.equal(receiptState(acked, now).state, 'acked')

  // 3) 又来一次新唤醒（lastWake 晚于旧 ack）→ 必须回到待收，不能还显示“已处理”
  const again = { lastWake: '2026-12-02T23:50:00Z', lastAcked: { at: '2026-12-02T23:30:00Z' } }
  assert.equal(receiptState(again, now).state, 'delivered-waiting',
    'acked 若是终态，打一次回执后后续事件就永远不唤醒了 —— 这直接违反「绝不静默丢弃」')

  // 4) 投递失败要单独一档，不能混进“等待中”
  assert.equal(receiptState({ lastWake: 'failed: 网络错误' }, now).state, 'not-delivered')
})

// ── 「交给 LLM 挑」不是「没路由」，不该进收件箱 ───────────────────
// llm 规则返回 targetSessionId:null + 候选池，意思是「由预设从候选里挑」，
// 而收件箱是「无处可去的事件」的最后保障。
// 以前两者混为一谈：每走一次 LLM 兜底就往收件箱塞一条，
// 于是收件箱被「待挑选」的条目淹掉，分不清哪些是真没人管。
test('hub_route：llm 兜底不记收件箱，真未路由必须记', async () => {
  const { tempDir } = await import('./fixtures/tmpdir.mjs')
  const { mkdirSync, readFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const dir = tempDir('zhuli-llmrec-')
  mkdirSync(dir, { recursive: true })
  process.env.DSH_SUPERAGENT_STATE = dir
  process.env.DSH_SUPERAGENT_OFFLINE = '1'
  process.env.DSH_SUPERAGENT_NO_POLL = '1'

  const bag = []
  const mod = await import('../lib/index.js?llmrec=' + Date.now())
  mod.apply({
    tools: { register: (t) => bag.push(t) },
    webServer: { register: () => () => {} },
    get: (n) => (n === 'agents' ? { currentInitiator: () => ({ id: 'h' }), get: (i) => ({ id: i, status: 'idle' }) } : null),
    effect: (fn) => fn(), inject: () => {}, on() {},
  })
  const route = bag.find((t) => t.name === 'hub_route')

  // llm：有候选池 → 交预设挑，不记
  const llm = JSON.parse(await route.execute({ subject: 'e1', rules: [{ kind: 'llm' }], candidates: ['s1'], format: 'json' }))
  assert.equal(llm.reason, 'llm')
  assert.equal(llm.recorded, false, '「交给 LLM 挑」不是「没路由」，不该进收件箱')

  // 真未路由：必须记（绝不静默丢弃）
  const none = JSON.parse(await route.execute({ subject: 'e2', rules: [], candidates: [], format: 'json' }))
  assert.equal(none.reason, 'unrouted')
  assert.equal(none.recorded, true, '真没地方去的必须留痕')

  // 收件箱里只该有 e2
  const st = JSON.parse(readFileSync(join(dir, 'watchers.json'), 'utf8'))
  const subjects = (st.unrouted || []).map((x) => x.subject)
  assert.deepEqual(subjects, ['e2'], '收件箱不能被待挑选的条目污染：' + JSON.stringify(subjects))
})

// ── 模块重载后重放同一事件，不得重复记进收件箱 ──────────────────
// 「注入与幂等仍由插件承担」是 objective 明写的一条。
// 宿主重载 = 重新 import 一份模块（模块级变量全新），但状态文件是持久化的。
// 所以幂等必须靠状态文件，不能靠内存里那个 list。
// modular-production.test.mjs 覆盖了 worker 路径的重放幂等，
// 但 hub_route → 收件箱这条没有专门测试。
test('hub_route：模块重载后重放同一 subject，收件箱仍只有 1 条', async () => {
  const { tempDir } = await import('./fixtures/tmpdir.mjs')
  const { mkdirSync } = await import('node:fs')
  const dir = tempDir('zhuli-replay-')
  mkdirSync(dir, { recursive: true })
  process.env.DSH_SUPERAGENT_STATE = dir
  process.env.DSH_SUPERAGENT_OFFLINE = '1'
  process.env.DSH_SUPERAGENT_NO_POLL = '1'

  const mk = async (tag) => {
    const bag = []
    const mod = await import('../lib/index.js?' + tag + '=' + Date.now() + Math.random())
    mod.apply({
      tools: { register: (t) => bag.push(t) },
      webServer: { register: () => () => {} },
      get: (n) => (n === 'agents' ? { currentInitiator: () => ({ id: 'h' }), get: (i) => ({ id: i, status: 'idle' }) } : null),
      effect: (fn) => fn(), inject: () => {}, on() {},
    })
    return bag
  }

  // 第一次实例：记一条 X
  const bag1 = await mk('replayA')
  await bag1.find((t) => t.name === 'hub_route').execute({ subject: 'X', rules: [], candidates: [] })

  // 模拟宿主重载：全新的模块实例，内存里什么都没有
  const bag2 = await mk('replayB')
  await bag2.find((t) => t.name === 'hub_route').execute({ subject: 'X', rules: [], candidates: [] })

  const s = JSON.parse(await bag2.find((t) => t.name === 'hub_inbox').execute({ format: 'json' }))
  assert.equal(s.count, 1, '重放同一事件不能变成 2 条 —— 幂等必须靠持久化状态，不是内存')
  assert.deepEqual(s.entries.map((e) => e.subject), ['X'])
})

// ── llm 不记收件箱的配套口子：entity 必须能显式留痕 ────────────────
// 2.0.44 让 llm 不再默认记收件箱（否则每轮兜底都塞噪音，淹掉真没人管的事件）。
// 但这留下一个空档：预设拿到候选却什么都不做时，事件**彻底无痕消失** ——
// 实测确认收件箱 0 条、watchers 也没有。这违反「绝不静默丢弃」。
// 修法：保留默认不记，但允许 record: true 强制留痕。
test('hub_route：llm 默认不留痕，但 record:true 必须能强制记进收件箱', async () => {
  const { tempDir } = await import('./fixtures/tmpdir.mjs')
  const { mkdirSync, readFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const mk = async (tag) => {
    const dir = tempDir('zhuli-llmopt-' + tag + '-')
    mkdirSync(dir, { recursive: true })
    process.env.DSH_SUPERAGENT_STATE = dir
    process.env.DSH_SUPERAGENT_OFFLINE = '1'
    process.env.DSH_SUPERAGENT_NO_POLL = '1'
    const bag = []
    const mod = await import('../lib/index.js?' + tag + '=' + Date.now() + Math.random())
    mod.apply({
      tools: { register: (t) => bag.push(t) },
      webServer: { register: () => () => {} },
      get: (n) => (n === 'agents' ? { currentInitiator: () => ({ id: 'h' }), get: (i) => ({ id: i, status: 'idle' }) } : null),
      effect: (fn) => fn(), inject: () => {}, on() {},
    })
    return { route: bag.find((t) => t.name === 'hub_route'), dir }
  }

  // ① 默认：不记（避免噪音）
  const a = await mk('a')
  const r1 = JSON.parse(await a.route.execute({ subject: 'X', rules: [{ kind: 'llm' }], candidates: ['s1'], format: 'json' }))
  assert.equal(r1.reason, 'llm')
  assert.equal(r1.recorded, false, 'llm 默认不该往收件箱塞噪音')
  assert.equal((JSON.parse(readFileSync(join(a.dir, 'watchers.json'), 'utf8')).unrouted || []).length, 0)

  // ② 显式 record:true：必须留痕（否则「拿了候选却不处理」= 事件无痕消失）
  const b = await mk('b')
  const r2 = JSON.parse(await b.route.execute({ subject: 'Y', rules: [{ kind: 'llm' }], candidates: ['s1'], record: true, format: 'json' }))
  assert.equal(r2.recorded, true, 'record:true 必须能强制留痕')
  const subs = (JSON.parse(readFileSync(join(b.dir, 'watchers.json'), 'utf8')).unrouted || []).map((x) => x.subject)
  assert.deepEqual(subs, ['Y'])

  // ③ unrouted 不受影响，照记
  const c = await mk('c')
  const r3 = JSON.parse(await c.route.execute({ subject: 'Z', rules: [], candidates: [], format: 'json' }))
  assert.equal(r3.recorded, true, '真未路由必须留痕')
})

// ── 「为什么没派出去」要有可读原因（取经 Intercom 的 unassigned reason）──
// 原来只有一个机器码 reason:'unrouted'，用户看到收件箱条目也判断不出
// 是「规则没配」「配了但会话不在」还是「会话都在忙」—— 三种下一步动作完全不同。
import { unroutedExplain } from '../lib/watch.js'

test('unroutedExplain：四种「没派出去」给出不同且可执行的原因', () => {
  // ① 一个候选都没有、也从没配过守
  const a = unroutedExplain({ reason: 'unrouted', candidates: [] }, { knownSessions: 0 })
  assert.equal(a.code, 'no-candidate')
  assert.match(a.text, /watch_start/, '要告诉用户先配守')
  assert.equal(a.pool.knownSessions, 0)

  // ② 有候选但规则没命中 —— 与 ① 的下一步动作不同（补规则，不是配守）
  const b = unroutedExplain({ reason: 'unrouted', candidates: ['s1', 's2'] }, { knownSessions: 2, liveSessions: 2 })
  assert.equal(b.code, 'rule-missed')
  assert.match(b.text, /补规则/, '要告诉用户补规则')
  assert.equal(b.pool.candidates, 2)

  // ③ 规则命中了但目标会话不可达 —— 与前两者都不同（重建会话或改规则）
  const c = unroutedExplain({ reason: 'unrouted', candidates: ['s1'], rejectedTarget: 'gone' }, { knownSessions: 1 })
  assert.equal(c.code, 'target-unreachable')
  assert.match(c.text, /gone/, '要点名是哪个目标不可达')

  // ④ llm 拿了候选挑不出来
  const d = unroutedExplain({ reason: 'llm', candidates: ['s1'] }, { knownSessions: 1 })
  assert.equal(d.code, 'llm-undecided')

  // 四个 code 必须互不相同：否则「分不清」的问题只是换了个名字
  assert.equal(new Set([a.code, b.code, c.code, d.code]).size, 4)
})

test('unroutedExplain：纯函数，不读状态、不改入参', () => {
  const decision = { reason: 'unrouted', candidates: ['s1'] }
  const pool = { knownSessions: 1, liveSessions: 1 }
  const dBefore = JSON.stringify(decision)
  const pBefore = JSON.stringify(pool)
  unroutedExplain(decision, pool)
  assert.equal(JSON.stringify(decision), dBefore, '不得改入参 decision')
  assert.equal(JSON.stringify(pool), pBefore, '不得改入参 pool')
  // 缺参也要能返回，不能抛
  assert.ok(unroutedExplain(undefined).code)
})

// ── 默认执行者（取经 codeg 的 delegation-agent-defaults）────────────────
// 原来四级阶梯的最后一级是「未路由收件箱」—— 事件有动静、没规则命中，就只能等人来看。
// Codeg 把这个位置做成了**一等的「委派默认值」配置**：人先挑好一个默认目标。
//
// 优先级必须是 explicit > pattern > **default** > llm > unrouted：
// default 是「人已经决定过的」，llm 是「还没决定、让模型挑」——
// 让人明确指定过的目标再去问模型，等于把决定权又收回去了。
test('resolveTarget：default 兜底命中，且排在 llm 之前', () => {
  const candidates = ['s1', 's2']

  // pattern 命中时，default 不该抢
  const byPattern = resolveTarget({
    subject: 'repo:a/b', candidates,
    rules: [{ kind: 'pattern', match: 'a/b', sessionId: 's2' }, { kind: 'default', sessionId: 's1' }],
  })
  assert.equal(byPattern.targetSessionId, 's2', '明确规则优先于默认值')
  assert.equal(byPattern.reason, 'pattern')

  // 没有更明确的规则 → 落到 default
  const byDefault = resolveTarget({ subject: 'repo:x/y', candidates, rules: [{ kind: 'default', sessionId: 's1' }] })
  assert.equal(byDefault.targetSessionId, 's1')
  assert.equal(byDefault.reason, 'default')

  // ★ 核心断言：default 与 llm 同时存在时，人设的默认值赢
  const mixed = resolveTarget({ subject: 'repo:x/y', candidates, rules: [{ kind: 'default', sessionId: 's1' }, { kind: 'llm' }] })
  assert.equal(mixed.targetSessionId, 's1', '人已指定默认值时，不该再让模型去挑')
  assert.equal(mixed.reason, 'default')

  // 没有 default 时，llm 的老行为不能变
  const llmOnly = resolveTarget({ subject: 'repo:x/y', candidates, rules: [{ kind: 'llm' }] })
  assert.equal(llmOnly.targetSessionId, null)
  assert.equal(llmOnly.reason, 'llm')

  // 空 sessionId 的 default 当作没写，不能把目标定成空串
  const blank = resolveTarget({ subject: 'x', candidates, rules: [{ kind: 'default', sessionId: '   ' }] })
  assert.equal(blank.targetSessionId, null, '空目标不能算命中')
  assert.equal(blank.reason, 'unrouted')
})

test('resolveTarget：多条 default 只认第一条（幂等，不追后者）', () => {
  const r = resolveTarget({
    subject: 'repo:x/y', candidates: ['s1', 's2'],
    rules: [{ kind: 'default', sessionId: 's1' }, { kind: 'default', sessionId: 's2' }],
  })
  assert.equal(r.targetSessionId, 's1', '第一条 default 生效，后面的不该覆盖它')
})

// ── explicit 的优先级必须与它在数组里的位置无关（双盲 B 组 2026-12-04 Blocker）──
// 原来 explicit 与 pattern 混在同一个 for 里「首个命中即 return」：
// pattern 排在前面就赢，explicit 写在后面**永远不会被求值** ——
// 而工具描述明说「explicit 优先级最高」。两句话互相矛盾。
//
// 后果不是文案问题：Hub 预设把「人工指定的会话」排在规则表后面时，
// A 项目的事件会被送进 B 会话，而 A 侧没有任何留痕。
test('resolveTarget：explicit 排在第几位都要赢（不能被前面的 pattern 截胡）', async () => {
  const { resolveTarget } = await import('../lib/watch.js')
  const P = { kind: 'pattern', match: 'repo:acme', sessionId: 'sess-P' }
  const E = { kind: 'explicit', sessionId: 'sess-E' }
  const run = (rules) => resolveTarget({ subject: 'repo:acme', rules, candidates: ['sess-P', 'sess-E'] })

  const a = run([P, E])
  assert.equal(a.targetSessionId, 'sess-E', 'explicit 写在 pattern 后面也必须赢')
  assert.equal(a.reason, 'explicit')

  const b = run([E, P])
  assert.equal(b.targetSessionId, 'sess-E', 'explicit 写在前面时同样赢')

  assert.equal(a.targetSessionId, b.targetSessionId, '两种顺序必须给出同一个结果')

  // 没有 explicit 时，pattern 仍然正常命中
  assert.equal(run([P]).targetSessionId, 'sess-P')

  // explicit 的 sessionId 是空白串 = 没写，不能因为它在前面就吃掉一切
  const blank = run([{ kind: 'explicit', sessionId: '   ' }, P])
  assert.equal(blank.targetSessionId, 'sess-P', '空白 sessionId 的 explicit 必须被忽略并回落')
})
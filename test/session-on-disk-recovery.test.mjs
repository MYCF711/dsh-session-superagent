// `session-on-disk` 曾经是**终态** —— 守看上去全绿，实际永远不会再投递评测。
//
// ## 现场（2026-12-11，用户真机）
//
// 重启 DSH 加载 2.0.121 后，6 条守全部 `enabled=true`、`err=无`、都在实时轮询，
// **但一条动态都送不出来**，全部卡在 `deferReason: session-on-disk`：
//
// ```
// dsh-session-superagent   defer: session-on-disk
// magpie-monkeycode        defer: session-on-disk
// magpie-croli             defer: session-on-disk
// magpie-dumate-plus       defer: session-on-disk
// ```
//
// ## 根因（两层，缺一不可）
//
// **第一层：`agents.get()` 在定时器回调里可能拿不到。**
// `sessionPresence()` 原来只走一条路：
//
// ```js
// const inMemory = agents && typeof agents.get === 'function' ? agents.get(sessionId) : undefined
// ```
//
// 而 `agents.get(id)` 的实现是 `return this.store.get(id)?.agent`（只查宿主内存 Map，
// 见 `dsh-agent/lib/index.js:596`）。定时器跑在「非活跃上下文」里，cordis 的
// `ctx.get(name, strict=true)` 在提供方 fiber 非 active 时**静默返回 undefined**
// （`cordis/lib/index.js:1347-1360`）—— 于是 `agents` 是 undefined，`inMemory` 恒为 undefined。
//
// **第二层（真正致命的）：`session-on-disk` 是终态。**
// 就算第一层没发生（服务拿到了、只是 store 里没这个会话），旧代码也照样写一句
// 「打开会话就自动恢复」然后 `return`，**return 之前从不尝试恢复**。
// 而一条主理鱼守盯的正是用户本来就在用的会话：宿主重启后它不会被重新挂上，
// 也没人会为了一条不响的守专门去开窗口 ⇒ defer 变永久静默，面板上却一切正常。
//
// ## 修法
//
// 1. `findLiveAgent()`：`get()` 拿不到时用宿主的 `list()` 兜底（同一份 store 的数组形态）；
// 2. `recoverOrDeferSession()`：磁盘证据在 ⇒ 用宿主自己的
//    `sessionController.resolveAgent()` 把会话挂回来（官方 `dsh-schedule` 的定时唤醒
//    走的就是这条路，见 `dsh-schedule/lib/index.js:1576`），恢复成功就照常投递；
// 3. 文案分家：拿不到服务 ≠ 会话没打开，两种动作用户要做的事完全不同。
//
// 三条用例对应任务书要求的三个场景，最后一条是**注入验证**：
// 把恢复能力拆掉，前面那条「必须真投递」的断言必须变红。
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import { tempDir } from './fixtures/tmpdir.mjs'

process.env.DSH_SUPERAGENT_STATE = tempDir('zhuli-recover-')
process.env.DSH_SUPERAGENT_NO_POLL = '1'
process.env.DSH_SUPERAGENT_OFFLINE = '1'

const home = tempDir('zhuli-recover-home-')
process.env.DSH_HOME = home

const { __test } = await import('../lib/index.js?recover=' + Date.now())
const { DEFAULT_ACK_LABEL } = await import('../lib/watch.js')

const SESSION_ID = 'session-recover-target'

/** 造一条「磁盘上还在」的会话（形态与真机一致：<home>/sessions/<group>/<sid>/session.v4.jsonl.zstd）。 */
function seedSessionOnDisk(sessionId, group = 'group-r') {
  const dir = join(home, 'sessions', group, sessionId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), Buffer.from('zstd-placeholder'))
  return dir
}

/** pollWithItems 收的是 HTTP 形状的 parsed，不是裸数组。 */
const parsed = (items) => ({ status: 200, etag: null, body: JSON.stringify(items) })

/** 一条能触发投递路径的新动态。 */
const freshItem = (number = 11) => ({
  number,
  title: 'x',
  user: { login: 'a' },
  updated_at: '2026-12-11T00:00:00Z',
  html_url: 'u',
  state: 'open',
})

/**
 * 造 ctx。三个场景的差别**只在** `ctx.get('agents')` 返回什么：
 *   - `normal`         : 拿到 service，`get()` 也能查到（健康）
 *   - `service-nosess` : 拿到 service，`get()` 查不到、`list()` 也为空（= 会话没挂进宿主）
 *   - `inactive`       : `ctx.get` 返回 undefined（= 非活跃上下文，连服务都取不到）
 *   - `throws`         : `ctx.get` 直接抛（宿主换成会抛的实现）
 *   - `list-only`      : 拿到 service，`get()` 查不到但 `list()` 里有（list 兜底场景）
 */
function makeCtx(kind) {
  const base = {
    tools: { register() {} },
    webServer: { register: () => () => {} },
    effect: (fn) => fn(),
    inject: () => {},
  }
  if (kind === 'normal') {
    return { ...base, get: (n) => (n === 'agents' ? { get: () => ({ status: 'idle', followup() {} }), list: () => [] } : null) }
  }
  if (kind === 'service-nosess') {
    return { ...base, get: (n) => (n === 'agents' ? { get: () => undefined, list: () => [] } : null) }
  }
  if (kind === 'inactive') {
    // 非活跃上下文的真实形状：ctx.get 不抛，取不到就返回 undefined
    return { ...base, get: () => undefined }
  }
  if (kind === 'throws') {
    return { ...base, get: () => { throw new Error('cannot get required service "agents" in inactive context') } }
  }
  if (kind === 'list-only') {
    const agent = { id: SESSION_ID, status: 'idle', followup() {} }
    return { ...base, get: (n) => (n === 'agents' ? { get: () => undefined, list: () => [agent] } : null) }
  }
  throw new Error('unknown ctx kind: ' + kind)
}

function makeEntry(id, over = {}) {
  const entry = {
    id,
    repo: 'o/r',
    provider: 'github',
    sessionId: SESSION_ID,
    intervalSec: 60,
    enabled: true,
    observe: false,
    ackLabel: DEFAULT_ACK_LABEL,
    batchLimit: 5,
    wakeTimes: [],
    history: [],
    filters: { labels: [], ignoreLabels: [], skipBots: false, skipDrafts: false, skipClosed: false },
    watermarkVersion: 2,
    round: 1,
    obs: {},
    ...over,
  }
  const state = __test.readState()
  state.watchers = state.watchers || {}
  state.watchers[entry.id] = entry
  __test.writeState(state)
  return entry
}

/** gh 桩：任何调用都回空成功，避免真的去打网络。 */
const ghStub = async () => ({ code: 0, stdout: '{}', stderr: '' })

test.beforeEach(() => {
  __test.resetSessionIndex()
  __test.setSessionResumer(null)
})

// ── 场景 1：内存里有 —— 健康路径不受新逻辑影响（不回归） ─────────────────
test('场景一：内存里有 agent → 照常投递，不触发任何恢复动作', async () => {
  const entry = makeEntry('o/r#in-memory', { sessionId: 'session-in-memory-ok' })
  let woke = 0
  let resumeCalls = 0
  __test.setSessionResumer((sid) => { resumeCalls += 1; return { id: sid, status: 'idle', followup() {} } })

  await __test.pollWithItems(makeCtx('normal'), entry, 60000, parsed([freshItem()]), null, {
    wake: () => { woke += 1; return { ok: true, via: 'probe' } },
    ghRun: ghStub,
  })

  assert.equal(woke, 1, '内存里有 agent 就必须正常投递')
  assert.equal(resumeCalls, 0, '内存里有 agent 时不该去问宿主恢复会话（白跑一次 IO）')
  assert.equal(entry.deferReason, undefined, '健康路径不该留下 defer 原因')
  assert.equal(entry.sessionRecoveredAt, undefined, '没恢复过就不该写「恢复时间」')
})

// ── 场景 2：内存无、磁盘有 —— **核心用例**：必须自动挂回并真的投递 ────────
test('场景二：内存无、磁盘有 → 自动把会话挂回宿主，并在同一轮真的投递出去', async () => {
  const sessionId = 'session-recoverable'
  seedSessionOnDisk(sessionId)
  __test.resetSessionIndex()
  assert.equal(__test.sessionExistsOnDisk(sessionId), true, '前提：磁盘上确实有这条会话')

  const entry = makeEntry('o/r#recoverable', { sessionId })
  let woke = 0
  // 宿主的 resolveAgent 恢复成功：回一个能投递的 agent
  __test.setSessionResumer((sid) => ({ id: sid, status: 'idle', followup() {} }))

  await __test.pollWithItems(makeCtx('service-nosess'), entry, 60000, parsed([freshItem()]), null, {
    wake: () => { woke += 1; return { ok: true, via: 'probe' } },
    ghRun: ghStub,
  })

  // 核心断言：这一轮就送达了。旧代码在这里是 wake=0 + defer=session-on-disk（永久静默）。
  assert.equal(woke, 1,
    '磁盘上还在的会话必须被自动恢复并投递 —— 这正是修好的那个 bug：旧代码永不投递')
  assert.equal(entry.deferReason, null,
    '恢复成功后不该留下 defer 原因，实际：' + String(entry.deferReason))
  assert.ok(entry.sessionRecoveredAt,
    '必须留下「什么时候恢复的」证据，用户才能看出这一步发生过')
  const kinds = (entry.events || []).map((e) => e.kind)
  assert.ok(kinds.includes('session-recovered'),
    '恢复必须是**可见事件**，不能静默 —— 实际事件：' + JSON.stringify(kinds))
  // 文案要让人看懂发生了什么
  const recoveredEvent = (entry.events || []).find((e) => e.kind === 'session-recovered')
  assert.ok(String(recoveredEvent.text).includes('重新挂上'),
    '事件文案要说清「把会话挂回来了」，实际：' + recoveredEvent.text)
  assert.equal(entry.sessionMissingSince, null, '恢复成功后要清掉「从什么时候开始丢」')
})

// ── 场景 3：内存无、磁盘也无 —— 真的没了，仍然要判死（反向保证） ──────────
test('场景三：内存无、磁盘也无 → 仍然判 session-missing，不因为新逻辑把故障检测废掉', async () => {
  const entry = makeEntry('o/r#really-gone', {
    sessionId: 'session-never-existed-anywhere',
    sessionMissingSince: '2026-12-01T00:00:00.000Z',
  })
  let woke = 0
  let resumeCalls = 0
  __test.setSessionResumer((sid) => { resumeCalls += 1; return { id: sid, status: 'idle' } })

  await __test.pollWithItems(makeCtx('service-nosess'), entry, 60000, parsed([freshItem()]), null, {
    wake: () => { woke += 1; return { ok: true } },
    ghRun: ghStub,
  })

  assert.equal(woke, 0, '会话没了我就不该假装送达')
  assert.equal(entry.deferReason, 'session-missing', '内存和磁盘都没有，必须仍然判 session-missing')
  assert.equal(entry.enabled, false, '丢够久且磁盘也没了，才该自动停用')
  assert.equal(resumeCalls, 0,
    '磁盘上没有的会话不该去 resume —— 那是凭空造会话，也确实会失败')
  assert.ok(String(entry.lastError || '').includes('归档或删除'),
    '磁盘也没有时，「已归档或删除」才是准确的事实陈述，实际：' + entry.lastError)
})

// ── 服务取不到（非活跃上下文）：文案必须与「会话没打开」分家 ──────────────
test('拿不到 agents 服务时：文案要说「插件读不到服务」，不许说成「会话没打开」', async () => {
  const sessionId = 'session-service-missing'
  // 磁盘上有，但服务取不到 —— 旧代码会说「打开会话就恢复」，而开窗口根本没用
  seedSessionOnDisk(sessionId, 'group-svc')
  __test.resetSessionIndex()

  const entry = makeEntry('o/r#svc-missing', { sessionId })
  // 有意不给恢复能力：连服务都取不到，再去 resolveAgent 是白跑
  __test.setSessionResumer(() => { throw new Error('should not be called') })
  let woke = 0

  await __test.pollWithItems(makeCtx('inactive'), entry, 60000, parsed([freshItem()]), null, {
    wake: () => { woke += 1; return { ok: true } },
    ghRun: ghStub,
  })

  assert.equal(woke, 0, '服务取不到时投不出去，这是事实')
  assert.equal(entry.deferReason, 'agents-unavailable',
    '「取不到服务」要单独一档，别混进 session-on-disk')
  const text = String(entry.lastDeferred || '')
  assert.ok(text.includes('读不到宿主的会话服务'),
    '文案必须点明是拿不到服务，实际：' + text)
  assert.ok(text.includes('重载'),
    '必须给出可操作的动作（重载 DSH），实际：' + text)
  assert.ok(!text.includes('会话没打开'),
    '不许把插件侧故障讲成「会话没打开」—— 这正是上一轮被骗的地方，实际：' + text)
  // 也不许反过来把话说成「打开它就好了」：那是在暗示用户去开窗口，而开窗口没用。
  assert.ok(!/打开.*(就|即可|就能).*(好|恢复)/.test(text),
    '不许出现「打开会话就恢复」这类暗示（开窗口治不了插件上下文故障），实际：' + text)
  assert.ok(!text.includes('归档或删除'),
    '磁盘上还在时绝不能说「已归档或删除」，实际：' + text)
})

// ── list() 兜底：get() 查不到但 list() 里有 ⇒ 不许判成「没挂进宿主」 ──────
test('get() 查不到但 list() 里有这个 agent → 直接用，不必恢复', async () => {
  const agent = { id: SESSION_ID, status: 'idle', followup() {} }
  const found = __test.findLiveAgent({ get: () => undefined, list: () => [agent] }, SESSION_ID)
  assert.equal(found.via, 'list', '必须走 list 兜底')
  assert.equal(found.agent, agent, '必须把 list 里那个 agent 原样交回来')

  // 反过来：两个都没有时不能凭空造一个
  const none = __test.findLiveAgent({ get: () => undefined, list: () => [] }, SESSION_ID)
  assert.equal(none.agent, undefined, '没有就是没有，不许瞎猜')
  assert.equal(none.via, null, '没找到时 via 必须是 null')

  // 老宿主 / 自定义 factory 可能没有 agent.id，只有 session.id —— 也要能匹配
  const onlySessionId = { session: { id: SESSION_ID }, status: 'idle' }
  const viaSession = __test.findLiveAgent({ get: () => undefined, list: () => [onlySessionId] }, SESSION_ID)
  assert.equal(viaSession.agent, onlySessionId, '缺 agent.id 时要退到 session.id 匹配')
})

// ── 恢复失败不是终态：必须写清原因，且下一轮还会再试 ────────────────────
test('恢复失败时：defer 文案必须带上真实原因，并保持「下一轮还会再试」的语义', async () => {
  const sessionId = 'session-recover-fails'
  seedSessionOnDisk(sessionId, 'group-fail')
  __test.resetSessionIndex()

  const entry = makeEntry('o/r#recover-fails', { sessionId })
  __test.setSessionResumer(() => { throw new Error('session is archived') })
  let woke = 0

  await __test.pollWithItems(makeCtx('service-nosess'), entry, 60000, parsed([freshItem()]), null, {
    wake: () => { woke += 1; return { ok: true } },
    ghRun: ghStub,
  })

  assert.equal(woke, 0, '恢复失败当然投不出去')
  assert.equal(entry.deferReason, 'session-on-disk', '仍然归到「磁盘上还在」这一档')
  const text = String(entry.lastDeferred || '')
  assert.ok(text.includes('自动恢复失败'),
    '必须把「我试过恢复但失败了」说出来，实际：' + text)
  assert.ok(text.includes('session is archived'),
    '必须带上宿主的真实原因，否则用户没法判断该等还是该处理，实际：' + text)
  assert.notEqual(entry.enabled, false,
    '恢复失败绝不能自动停用 —— 那是把可恢复的故障判死')
  // 不是终态：这一轮 defer 了，但下一轮还会再试（由调用点每轮重新进入保证）
  assert.equal(entry.sessionMissingSince, null,
    '磁盘还在就不该开始计「丢多久」，否则迟早被误停用')
})

// ── 注入验证：把恢复能力拆掉，场景二的核心断言必须变红 ────────────────────
//
// 这条用例守的是「场景二真的在测恢复行为」：如果拆掉恢复后测试仍然绿，
// 说明 wake=1 根本不是恢复带来的（绿得毫无意义）—— 那才是最该被抓住的假绿。
test('注入验证：拆掉恢复能力后，磁盘上还在的会话会退回永久 defer（证明场景二断言有效）', async () => {
  const sessionId = 'session-inject-off'
  seedSessionOnDisk(sessionId, 'group-inject')
  __test.resetSessionIndex()
  assert.equal(__test.sessionExistsOnDisk(sessionId), true, '前提：磁盘上确实有')

  const entry = makeEntry('o/r#inject-off', { sessionId })
  // 宿主不再提供 sessionController.resolveAgent（等价于「修坏」）
  __test.setSessionResumer(null)
  const restore = () => { /* 默认实现里宿主桩没有 resolveAgent，必然失败 */ }
  let woke = 0

  await __test.pollWithItems(makeCtx('service-nosess'), entry, 60000, parsed([freshItem()]), null, {
    wake: () => { woke += 1; return { ok: true } },
    ghRun: ghStub,
  })
  restore()

  // 与场景二完全相反的断言：拆掉恢复之后就该退回「只 defer、不投递」。
  // 这一条绿 = 场景二的 wake=1 确实依赖恢复路径。
  assert.equal(woke, 0, '拆掉恢复后不该投递（否则场景二的 wake=1 不是恢复带来的）')
  assert.equal(entry.deferReason, 'session-on-disk', '拆掉恢复后应退回 session-on-disk 这一档')
  assert.equal(entry.sessionRecoveredAt, undefined, '没恢复成功就不该有恢复时间')
  assert.ok(!(entry.events || []).some((e) => e.kind === 'session-recovered'),
    '没恢复成功就不许记「已恢复」事件')
})

// ── #80 同源修复：宿主重启后守绑的会话「不在内存但磁盘上还在」────────────────
//
// #80 的现场：接收会话重启 → 守报「会话已不在」，Hub 活着但整条链路死。
// 根因与本次主 bug **完全相同**：判「目标在不在」只有 `agents.get()` 一条路，
// 而宿主重启后旧会话不在内存 store 里 —— 磁盘数据却完好无损。
// 修法也共用同一份判据（`findLiveAgent` + 磁盘证据），不再是另一套手写判断。
test('#80：目标会话不在内存但磁盘上还在 → 放行并标记「按磁盘证据放行」，不逼用户重建', () => {
  const sessionId = 'session-revived-by-disk'
  seedSessionOnDisk(sessionId, 'group-80')
  __test.resetSessionIndex()
  assert.equal(__test.sessionExistsOnDisk(sessionId), true, '前提：磁盘上有这条会话')

  // agents.get() 查不到（宿主重启后的真实形状）
  const ctx = {
    get: (name) => (name === 'agents'
      ? { currentInitiator: () => ({ id: 'session-self' }), get: () => undefined, list: () => [] }
      : null),
  }
  const r = __test.resolveSessionTarget(ctx, { targetSessionId: sessionId })

  assert.equal(r.error, undefined,
    '磁盘上还在的会话必须放行 —— 以前这里报「不在宿主里」，用户只能重建守（正是 #80）')
  assert.equal(r.target, sessionId, 'target 必须还是那个会话，不许退回调用方自己')
  assert.equal(r.routed, true, '显式指定了另一个会话，就是 routed')
  assert.equal(r.revived, true,
    '必须标记「这是按磁盘证据放行的」，调用方才能把这件事写进回执（不许静默）')
})

test('#80：目标既不在内存、磁盘也没有 → 仍然拒绝，不返回可用的 target', () => {
  const ctx = {
    get: (name) => (name === 'agents'
      ? { currentInitiator: () => ({ id: 'session-self' }), get: () => undefined, list: () => [] }
      : null),
  }
  const r = __test.resolveSessionTarget(ctx, { targetSessionId: 'session-nowhere-at-all' })

  assert.ok(r.error, '两边都没有就是真没有，必须报错')
  assert.equal(r.target, undefined, '不许退回调用方自己 —— 那会把活派错人')
  assert.match(r.error, /磁盘上也没有/,
    '文案要说清「内存和磁盘都没有」，实际：' + r.error)
})

test('#80：正常活会话不被标记成 revived（不回归）', () => {
  const ctx = {
    get: (name) => (name === 'agents'
      ? {
          currentInitiator: () => ({ id: 'session-self' }),
          get: (id) => (id === 'session-live' ? { id, status: 'idle' } : undefined),
          list: () => [],
        }
      : null),
  }
  const r = __test.resolveSessionTarget(ctx, { targetSessionId: 'session-live' })
  assert.equal(r.error, undefined)
  assert.equal(r.routed, true)
  assert.equal(r.revived, false, '活会话不该被标成「按磁盘证据放行」')
})

test('#80：list() 能查到也算活会话（get 查不到时的兜底一致性）', () => {
  const sessionId = 'session-list-only-80'
  const ctx = {
    get: (name) => (name === 'agents'
      ? {
          currentInitiator: () => ({ id: 'session-self' }),
          get: () => undefined,
          list: () => [{ id: sessionId, status: 'idle' }],
        }
      : null),
  }
  const r = __test.resolveSessionTarget(ctx, { targetSessionId: sessionId })
  assert.equal(r.error, undefined, 'list() 里有就应该算活着')
  assert.equal(r.revived, false, 'list 兜底找到了，就不该说「按磁盘证据放行」')
})

// ── 第二层：投递点不许自己再 get() 一次 ───────────────────────────────────
//
// 2026-12-11 真机第二轮暴露：恢复成功后，`wake()` 与投递前的复审**各自又调了一次
// agents.get()**。宿主 store 里那一刻还查不到 ⇒ 刚救回来的会话被再判死一次，
// 真实表现是 `session-recovered` 事件后面紧跟 `wake-failed`，deferReason 停在 busy。
//
// 这两条用例钉住「同一个 agent 一路传到底」，不靠桥接变量碰运气。
test('恢复得到的 agent 必须一路传到 wake()：投递点不许自己再 get() 一次', async () => {
  const sessionId = 'session-pass-agent-through'
  seedSessionOnDisk(sessionId, 'group-pass')
  __test.resetSessionIndex()

  const entry = makeEntry('o/r#pass-through', { sessionId })
  // 宿主 store 里始终查不到（模拟「恢复后 store 还没可见」）——
  // 若投递点自己 get() 一次，这里必然拿不到，投递就会失败。
  const recoveredAgent = { id: sessionId, status: 'idle', followup() {} }
  __test.setSessionResumer(() => recoveredAgent)
  let woke = 0

  await __test.pollWithItems(makeCtx('service-nosess'), entry, 60000, parsed([freshItem(31)]), null, {
    wake: () => { woke += 1; return { ok: true } },
    ghRun: ghStub,
  })

  assert.equal(woke, 1,
    '恢复成功后必须投递 —— 投递点自己 get() 一次会让它再判死（真机 wake-failed 就是这么来的）')
  assert.equal(entry.deferReason, null, '不该留下 defer 原因，实际：' + String(entry.deferReason))
  assert.ok(!(entry.events || []).some((e) => e.kind === 'wake-failed'),
    '不该出现 wake-failed —— 说明投递用的是恢复得到的 agent，而不是重新查')

  // 反过来：给 wake() 显式传 agent 时，即使宿主 store 完全空也得能投递。
  const direct = __test.wake(makeCtx('service-nosess'), sessionId, '测试正文', null, 'github', recoveredAgent)
  assert.equal(direct.ok, true,
    'wake() 必须优先用传入的 agent，而不是自己 get()，实际：' + JSON.stringify(direct))
  assert.equal(direct.via, 'followup', '应当走 followup 入口')
})

test('wake() 不传 agent 时仍然自己查（队列 flush / 直接调用路径不回归）', () => {
  // list() 兜底能查到 ⇒ 不传 agent 也能投递
  const agent = { id: SESSION_ID, status: 'idle', followup() {} }
  const ctx = {
    tools: { register() {} }, webServer: { register: () => () => {} },
    effect: (fn) => fn(), inject: () => {},
    get: (n) => (n === 'agents' ? { get: () => undefined, list: () => [agent] } : null),
  }
  const r = __test.wake(ctx, SESSION_ID, '测试正文')
  assert.equal(r.ok, true, 'list() 兜底应当让 wake() 找到 agent，实际：' + JSON.stringify(r))
})

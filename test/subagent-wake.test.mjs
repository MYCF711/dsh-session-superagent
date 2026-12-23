// 子代理（成员）会话的唤醒：宿主对 `origin:"subagent"` 的会话只认 `subagents` 投递。
//
// ## 现场（2026-12-23，用户问「为什么是你在做，而不是开启了主理鱼的成员在自己独自处理？」）
//
// 真机状态文件（2026-12-23 19:11 快照）：13 条守、9 条 enabled；其中 5 条 enabled 绑在**成员会话**
// （子代理）上，另 4 条绑在 lead 会话（session-9e779b10）上且正常唤醒。成员守里 3 条 `observe:true`
// （只记账、不会唤醒成员），2 条非 observe：d14c4b5f…（issue）与 66f9f3bf…（PR）。
// 快照里 8cf5242e…（observe）的 lastDeferred 带着：
//
// ```
// lastDeferred: …自动恢复失败：session "8cf5242e-…" is owned by subagent routing
// ```
//
// ## 根因
//
// 旧代码只认两条路：内存里的 `agents.get/list` 与 `sessionController.resolveAgent()`。
// 可宿主（`@deepseek-ai/dsh-api-session-controller/lib/index.js`，0.2.2-rc.2 `:136-138`，
// 0.3.0-rc.1 `:132-134`）对子代理会话一律拒绝通用恢复：
//
// ```
// new RemoteError("session/agent-busy",
//   `session "${sessionId}" is owned by subagent routing`,
//   { reason: "use subagent delivery for this child session" })
// ```
//
// 于是成员会话上的守永远停在 `session-on-disk`（「自动恢复失败」），永远不会唤醒成员。
//
// ## 修法
//
// `deliverWake()` 先看会话头 `origin`；是 `subagent` 就走宿主 `subagents` 服务的投递面
// （`requireManager().deliverPrompt(...)`，拿不到 manager 时退到 Remote 面 `prompt(...)`），
// 由宿主把冷掉的成员会话恢复回 lead 根下并投递。
//
// ## 用例与反向验证
//
// - 正例：成员会话 → 走 `subagents.deliverPrompt`，正文/来源/渠道与普通 wake 同形；
// - 反向（注入验证）：把 `subagents` 服务从 ctx 拿掉，必须退回 defer 且写明真实原因；
// - 回归：普通会话仍走 `wake()`（agent.followup），不能碰 subagents 服务。
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { zstdCompressSync } from 'node:zlib'

import { tempDir } from './fixtures/tmpdir.mjs'

process.env.DSH_SUPERAGENT_STATE = tempDir('zhuli-subagent-wake-')
process.env.DSH_SUPERAGENT_NO_POLL = '1'
process.env.DSH_SUPERAGENT_OFFLINE = '1'
process.env.DSH_SUPERAGENT_WAKE_WINDOW_MS = '5'

const home = tempDir('zhuli-subagent-wake-home-')
process.env.DSH_HOME = home

const { __test } = await import('../lib/index.js')
const { DEFAULT_ACK_LABEL } = await import('../lib/watch.js')

const LEAD_SESSION = 'session-lead-0001'
const SUBAGENT_SESSION = 'd14c4b5f-54b7-419c-a09d-9d512a489ab7'

/** 造一条会话日志：第一行是会话头（宿主真实形态），后面可再跟一条标题。 */
function seedSession(sessionId, header, title = null, group = 'group-s') {
  const dir = join(home, 'sessions', group, sessionId)
  mkdirSync(dir, { recursive: true })
  const lines = [JSON.stringify(header)]
  if (title) lines.push(JSON.stringify({ type: 'session/title', data: { title } }))
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(lines.join('\n') + '\n', 'utf8')))
  return dir
}

function seedSubagent(sessionId = SUBAGENT_SESSION, parent = LEAD_SESSION) {
  return seedSession(sessionId, {
    type: 'session', version: 4, id: sessionId, cwd: 'D:/work',
    parentSession: parent, origin: 'subagent', delegationDepth: 1,
  }, '你负责处理 magpie-monkeycode 的 PR')
}

function seedNormal(sessionId) {
  return seedSession(sessionId, { type: 'session', version: 4, id: sessionId, cwd: 'D:/work' }, '普通会话')
}

/** pollWithItems 收的是 HTTP 形状的 parsed，不是裸数组。 */
const parsed = (items) => ({ status: 200, etag: null, body: JSON.stringify(items) })
const freshItem = (number = 11) => ({
  number, title: 'x', user: { login: 'a' }, updated_at: '2026-12-23T00:00:00Z', html_url: 'u', state: 'open',
})
const ghStub = async () => ({ code: 0, stdout: '{}', stderr: '' })

function makeEntry(id, over = {}) {
  const entry = {
    id, repo: 'o/r', provider: 'github', sessionId: SUBAGENT_SESSION,
    intervalSec: 60, enabled: true, observe: false, ackLabel: DEFAULT_ACK_LABEL, batchLimit: 5,
    wakeTimes: [], history: [],
    filters: { labels: [], ignoreLabels: [], skipBots: false, skipDrafts: false, skipClosed: false },
    watermarkVersion: 2, round: 1, obs: {},
    ...over,
  }
  const state = __test.readState()
  state.watchers = state.watchers || {}
  state.watchers[entry.id] = entry
  __test.writeState(state)
  return entry
}

function makeCtx({ agent = undefined, subagents = null } = {}) {
  const agents = { get: () => agent, list: () => (agent ? [agent] : []), currentInitiator: () => agent || { id: LEAD_SESSION } }
  return {
    tools: { register() {} },
    webServer: { register: () => () => {} },
    effect: (fn) => fn(),
    inject: () => {},
    on: () => {},
    get: (name) => {
      if (name === 'agents') return agents
      if (name === 'subagents') return subagents
      return null
    },
  }
}
const fakeSubagents = (calls, { manager = true } = {}) => {
  const record = (childId, content, options) => {
    calls.push({ childId, content, options })
    return 'msg-1'
  }
  if (!manager) {
    return {
      prompt: async (request, signal) => { calls.push({ prompt: request, signal }); return { messageId: 'msg-prompt' } },
    }
  }
  return {
    requireManager: () => ({ deliverPrompt: async (childId, content, options) => record(childId, content, options) }),
  }
}
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test.beforeEach(() => {
  __test.resetSessionIndex()
})

test('会话头能区分成员会话与普通会话（只认 origin:"subagent"）', () => {
  seedSubagent()
  seedNormal('session-normal-0002')
  __test.resetSessionIndex()

  assert.equal(__test.isSubagentSession(SUBAGENT_SESSION), true, '成员会话必须被识别出来')
  assert.equal(__test.isSubagentSession('session-normal-0002'), false, '普通会话不能被误判成成员')
  assert.equal(__test.isSubagentSession('session-not-there'), false, '没有日志就是 null，不能猜')

  const facts = __test.sessionHeaderFacts(SUBAGENT_SESSION)
  assert.equal(facts.origin, 'subagent')
  assert.equal(facts.parentSession, LEAD_SESSION, 'parentSession 也要读出来，便于诊断')
})

test('deliverWake：成员会话走 subagents.deliverPrompt（正文/来源/渠道与普通 wake 同形）', async () => {
  seedSubagent()
  __test.resetSessionIndex()
  const calls = []
  const ctx = makeCtx({ subagents: fakeSubagents(calls) })

  const result = await __test.deliverWake(ctx, SUBAGENT_SESSION, '【主理鱼】o/r 有 1 条新动态', null, 'github')

  assert.equal(result.ok, true, '投递必须成功，实际：' + JSON.stringify(result))
  assert.equal(result.via, 'subagents.deliverPrompt', '必须走宿主 subagents 投递面')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].childId, SUBAGENT_SESSION)
  assert.equal(calls[0].content[0].text, '【主理鱼】o/r 有 1 条新动态')
  assert.equal(calls[0].options.delivery, 'queue', 'queue = 普通唤醒的 followup 语义，不打断在跑回合')
  assert.equal(calls[0].options.source.kind, 'superagent-wake',
    '机器注入的 source kind 必须保持（不能装成 user 提问）')
  assert.equal(calls[0].options.source.channel, 'github', '渠道事实也要带上')
  assert.ok(calls[0].options.signal, '必须传取消信号')
})

test('deliverWake：拿不到 manager 时退到 Remote 面 subagents.prompt', async () => {
  seedSubagent()
  __test.resetSessionIndex()
  const calls = []
  const ctx = makeCtx({ subagents: fakeSubagents(calls, { manager: false }) })

  const result = await __test.deliverWake(ctx, SUBAGENT_SESSION, '正文', null, 'github')

  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.via, 'subagents.prompt')
  assert.equal(result.messageId, 'msg-prompt')
  assert.equal(calls[0].prompt.childSessionId, SUBAGENT_SESSION)
  assert.equal(calls[0].prompt.delivery, 'queue')
  assert.ok(calls[0].prompt.requestId, 'requestId 必须带上')
})

test('deliverWake：投递失败要如实说原因（NOT_RESUMABLE / CONTINUATION_UNAVAILABLE）', async () => {
  seedSubagent()
  __test.resetSessionIndex()
  const failure = (code, message) => ({
    requireManager: () => ({ deliverPrompt: async () => { const e = new Error(message); e.code = code; throw e } }),
  })
  const ctxA = makeCtx({ subagents: failure('NOT_RESUMABLE', `subagent "${SUBAGENT_SESSION}" has no supported continuation state and cannot be resumed`) })
  const notResumable = await __test.deliverWake(ctxA, SUBAGENT_SESSION, '正文')
  assert.equal(notResumable.ok, false)
  assert.ok(notResumable.reason.includes('没有可续跑的记录'), '真不可恢复要说清：' + notResumable.reason)

  const ctxB = makeCtx({ subagents: failure('CONTINUATION_UNAVAILABLE', 'root not live') })
  const rootGone = await __test.deliverWake(ctxB, SUBAGENT_SESSION, '正文')
  assert.equal(rootGone.ok, false)
  assert.ok(rootGone.reason.includes('根会话'), '根会话不在要说清 lead：' + rootGone.reason)
  assert.ok(rootGone.reason.includes('下一轮'), '要给出「下一轮会再试」的下一步：' + rootGone.reason)
})

test('反向：目标父会话有子任务在跑时，成员唤醒也要让路（busy）', async () => {
  seedSubagent()
  __test.resetSessionIndex()
  const calls = []
  const ctx = makeCtx({ subagents: fakeSubagents(calls) })
  const result = await __test.deliverWake(ctx, SUBAGENT_SESSION, '正文', { known: true, running: 2 })
  assert.equal(result.ok, false)
  assert.equal(result.busy, true)
  assert.equal(calls.length, 0, '子任务在跑时不能投递')
})

test('回归：普通会话仍走 wake()（agent.followup），不碰 subagents 服务', async () => {
  seedNormal('session-normal-0003')
  __test.resetSessionIndex()
  let followed = 0
  const agent = { id: 'session-normal-0003', status: 'idle', followup: () => { followed += 1 } }
  const calls = []
  const ctx = makeCtx({ agent, subagents: fakeSubagents(calls) })

  const result = await __test.deliverWake(ctx, 'session-normal-0003', '正文')

  assert.equal(result.ok, true)
  assert.equal(result.via, 'followup')
  assert.equal(followed, 1, '普通会话必须仍然走 followup')
  assert.equal(calls.length, 0, '普通会话不能误走 subagents 投递')
})

test('反向：subagents 服务拿不到时，成员会话必须 defer 且写明真实原因（不能静默）', async () => {
  seedSubagent()
  __test.resetSessionIndex()
  const entry = makeEntry('o/r#subagent-no-service', { sessionId: SUBAGENT_SESSION })

  await __test.pollWithItems(makeCtx({ subagents: null }), entry, 60000, parsed([freshItem()]), null, { ghRun: ghStub })

  assert.equal(entry.deferReason, 'session-on-disk', '拿不到 subagents 服务时只能 defer')
  const text = String(entry.lastDeferred || '')
  assert.ok(text.includes('子代理'), '文案必须点明这是成员会话：' + text)
  assert.ok(text.includes('subagents'), '要指出缺的是哪条通道：' + text)
  assert.ok(text.includes('重载'), '要给出可操作动作：' + text)
  assert.equal(entry.enabled, true, '不能因此自动停用')
})

test('端到端正例：成员会话上的守有新动态 → 走 subagents 把唤醒送进成员，不再卡 session-on-disk', async () => {
  seedSubagent()
  __test.resetSessionIndex()
  const entry = makeEntry('o/r#subagent-e2e', { sessionId: SUBAGENT_SESSION })
  const calls = []
  const ctx = makeCtx({ subagents: fakeSubagents(calls) })

  await __test.pollWithItems(ctx, entry, 60000, parsed([freshItem()]), null, { ghRun: ghStub })

  // 唤醒走 wakeMerged 的合并窗口（5ms），再等结算落盘
  for (let i = 0; i < 100 && calls.length === 0; i += 1) await wait(10)
  assert.equal(calls.length, 1, '这一轮就必须把唤醒投进成员会话 —— 旧代码在这里是 0 次投递 + 永久 session-on-disk')
  assert.equal(calls[0].childId, SUBAGENT_SESSION)
  assert.ok(calls[0].content[0].text.includes('o/r'), '正文要带仓库名')

  await wait(50)
  assert.equal(entry.deferReason, null, '投递成功后不该留下 defer 原因，实际：' + String(entry.deferReason))
  assert.ok(entry.lastWake && !String(entry.lastWake).startsWith('failed:'), '必须记账「已唤醒」，实际：' + String(entry.lastWake))
  assert.equal(entry.enabled, true)
  const kinds = (entry.events || []).map((e) => e.kind)
  const lastHistory = (entry.history || []).at(-1)
  assert.equal(lastHistory && lastHistory.ok, true, 'history 最后一条必须是成功唤醒，实际：' + JSON.stringify(lastHistory))
  assert.ok(kinds.includes('wake') || kinds.includes('baseline'),
    '事件里必须有 wake（或首次同步 baseline），实际：' + JSON.stringify(kinds))
})

test('反向：成员会话投递失败时水位不推进（下一轮还会重报，不会丢事件）', async () => {
  seedSubagent()
  __test.resetSessionIndex()
  const entry = makeEntry('o/r#subagent-fail', { sessionId: SUBAGENT_SESSION })
  const subagents = {
    requireManager: () => ({ deliverPrompt: async () => { const e = new Error('root not live'); e.code = 'CONTINUATION_UNAVAILABLE'; throw e } }),
  }
  const ctx = makeCtx({ subagents })

  await __test.pollWithItems(ctx, entry, 60000, parsed([freshItem(12)]), null, { ghRun: ghStub })
  await wait(80)

  assert.ok(String(entry.lastWake || '').startsWith('failed:'),
    '投递失败必须记成 failed，不能当成已唤醒，实际：' + String(entry.lastWake))
  const lastHistory = (entry.history || []).at(-1)
  assert.equal(lastHistory && lastHistory.ok, false, 'history 最后一条必须是失败：' + JSON.stringify(lastHistory))
  assert.ok(String(entry.lastError || '').includes('根会话'),
    '失败原因要如实落盘（lastError）：' + String(entry.lastError))
  assert.equal(entry.deferReason, 'wake-failed',
    '投递失败要记 wake-failed，不能混进「等待中」的 busy（双盲 A 组 L1），实际：' + String(entry.deferReason))
  assert.equal(entry.enabled, true, '投递失败不能自动停用守')
  assert.equal(Object.keys(entry.obs || {}).length, 0, '失败时 v2 水位不能被推进（否则这条事件就丢了）')
})

test('大日志（多帧、头帧之后还有 200KB）也能只读头部识别成员会话', () => {
  const bigId = 'subagent-big-0001'
  const dir = join(home, 'sessions', 'group-big', bigId)
  mkdirSync(dir, { recursive: true })
  const header = JSON.stringify({
    type: 'session', version: 4, id: bigId, cwd: 'D:/work',
    parentSession: LEAD_SESSION, origin: 'subagent', delegationDepth: 1,
  }) + '\n'
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), Buffer.concat([
    zstdCompressSync(Buffer.from(header, 'utf8')),
    zstdCompressSync(Buffer.from('x'.repeat(200 * 1024), 'utf8')),
  ]))
  __test.resetSessionIndex()

  assert.equal(__test.isSubagentSession(bigId), true, '头帧之后有大段内容也不能影响会话头解析')
  assert.equal(__test.sessionHeaderFacts(bigId).parentSession, LEAD_SESSION)
  assert.equal(__test.sessionHeaderFacts('subagent-big-0001').origin, 'subagent')
})

test('会话头读不到时借宿主 sessionQuery 判断成员会话（可选 sqlite 后端场景）', async () => {
  // 磁盘上没有可读的 session.v4.jsonl.zstd（模拟可选 sqlite 后端 / 非默认布局）
  const sqliteId = 'sqlite-subagent-0001'
  __test.resetSessionIndex()
  assert.equal(__test.sessionHeaderFacts(sqliteId), null, '前提：磁盘头读不到')

  const calls = []
  const subagents = fakeSubagents(calls)
  const agents = { get: () => undefined, list: () => [], currentInitiator: () => ({ id: LEAD_SESSION }) }
  const sessionQuery = {
    observeSession: async (id) => {
      if (id !== sqliteId) throw new Error('not found')
      return { header: { id, origin: 'subagent', parentSession: LEAD_SESSION }, [Symbol.dispose]() {} }
    },
  }
  const ctx = {
    tools: { register() {} }, webServer: { register: () => () => {} }, effect: (fn) => fn(), inject: () => {}, on: () => {},
    get: (name) => (name === 'agents' ? agents : (name === 'subagents' ? subagents : (name === 'sessionQuery' ? sessionQuery : null))),
  }

  assert.equal(await __test.isSubagentTarget(ctx, sqliteId), true, 'sessionQuery 的 header 同样能识别成员会话')
  const delivered = await __test.deliverWake(ctx, sqliteId, '正文')
  assert.equal(delivered.ok, true, JSON.stringify(delivered))
  assert.equal(delivered.via, 'subagents.deliverPrompt')
  assert.equal(calls[0].childId, sqliteId)
})

test('反向：sessionController 报「owned by subagent routing」时也转走 subagents 投递（头部读不到也能救）', async () => {
  // 没有磁盘头（sessionHeaderFacts 为 null），但宿主恢复时明确报出子代理路由错误
  const sessionId = 'routing-error-subagent-0001'
  __test.resetSessionIndex()
  __test.setSessionExistsOnDisk(() => true)
  const calls = []
  const subagents = fakeSubagents(calls)
  const agents = { get: () => undefined, list: () => [], currentInitiator: () => ({ id: LEAD_SESSION }) }
  const ctx = {
    tools: { register() {} }, webServer: { register: () => () => {} }, effect: (fn) => fn(), inject: () => {}, on: () => {},
    get: (name) => (name === 'agents' ? agents : (name === 'subagents' ? subagents : null)),
  }
  __test.setSessionResumer(() => {
    const e = new Error('session "' + sessionId + '" is owned by subagent routing')
    e.code = 'session/agent-busy'
    throw e
  })
  try {
    const entry = makeEntry('o/r#routing-error', { sessionId })
    // 直接把 presence 造出来，避免 sessionPresence 依赖真实 session log
    const recovered = await __test.pollWithItems(ctx, entry, 60000, parsed([freshItem(21)]), null, { ghRun: ghStub })
    void recovered
    for (let i = 0; i < 100 && calls.length === 0; i += 1) await wait(10)
    assert.equal(calls.length, 1, '路由错误本身就说明是成员会话，应转走 subagents 投递')
    assert.equal(calls[0].childId, sessionId)
  } finally {
    __test.setSessionExistsOnDisk(null)
    __test.setSessionResumer(null)
  }
})

test('成员会话即使还在 agents 内存里，也必须走 subagents（不直接 followup 绕过准入）', async () => {
  seedSubagent()
  __test.resetSessionIndex()
  let followed = 0
  const agent = { id: SUBAGENT_SESSION, status: 'idle', followup: () => { followed += 1 } }
  const calls = []
  const ctx = makeCtx({ agent, subagents: fakeSubagents(calls) })

  const result = await __test.deliverWake(ctx, SUBAGENT_SESSION, '正文')

  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.via, 'subagents.deliverPrompt', '热成员也必须走 subagents 通道')
  assert.equal(followed, 0, '不能直接 agent.followup 绕过子代理树准入')
  assert.equal(calls.length, 1)
})

test('requireManager() 抛错时退到 prompt()，不把整次唤醒判死', async () => {
  seedSubagent()
  __test.resetSessionIndex()
  const calls = []
  const subagents = {
    requireManager: () => { throw new Error('manager unavailable') },
    prompt: async (request, signal) => { calls.push({ request, signal }); return { messageId: 'msg-fallback' } },
  }
  const ctx = makeCtx({ subagents })

  const result = await __test.deliverWake(ctx, SUBAGENT_SESSION, '正文', null, 'github')

  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.via, 'subagents.prompt')
  assert.equal(result.messageId, 'msg-fallback')
  assert.equal(calls.length, 1)
})

test('错误文案按宿主真实语义分流：NOT_RESUMABLE 的瞬时失败不能说成「不能续跑」', async () => {
  seedSubagent()
  __test.resetSessionIndex()
  const thrower = (code, message) => ({
    requireManager: () => ({ deliverPrompt: async () => { const e = new Error(message); e.code = code; throw e } }),
  })

  // 宿主 observeContinuation 的瞬时读盘失败也被包成 NOT_RESUMABLE —— 必须说「下一轮再试」
  const transient = await __test.deliverWake(
    makeCtx({ subagents: thrower('NOT_RESUMABLE', `subagent "${SUBAGENT_SESSION}" is unavailable`) }), SUBAGENT_SESSION, '正文')
  assert.equal(transient.ok, false)
  assert.ok(transient.reason.includes('下一轮' ), '瞬时失败要说下一轮会再试：' + transient.reason)
  assert.ok(!transient.reason.includes('不能唤醒它'),
    '不许在可重试时诱导用户重建守：' + transient.reason)

  // 明确没有续跑记录才是真不可恢复
  const permanent = await __test.deliverWake(
    makeCtx({ subagents: thrower('NOT_RESUMABLE', `subagent "${SUBAGENT_SESSION}" has no supported continuation state and cannot be resumed`) }),
    SUBAGENT_SESSION, '正文')
  assert.equal(permanent.ok, false)
  assert.ok(permanent.reason.includes('没有可续跑的记录'), '真不可恢复要说清：' + permanent.reason)

  // Remote 面把 DRAINING/并发满/根不在全折成 delivery-unavailable —— 不许断言是根不在
  const unavailable = await __test.deliverWake(
    makeCtx({ subagents: thrower('subagent/delivery-unavailable', 'subagent follow-up is temporarily unavailable') }),
    SUBAGENT_SESSION, '正文')
  assert.equal(unavailable.ok, false)
  assert.ok(!unavailable.reason.includes('根会话'),
    'delivery-unavailable 不能断言根会话不在：' + unavailable.reason)
  assert.ok(unavailable.reason.includes('下一轮'), '要给出下一步：' + unavailable.reason)
})

test('会话头缓存：同尺寸同 mtime 替换后也必须重新解析（mtime+size 不够）', () => {
  const staleId = 'stale-subagent-0001'
  const dir = seedSubagent(staleId)
  const subFile = join(dir, 'session.v4.jsonl.zstd')
  const subHeader = {
    type: 'session', version: 4, id: staleId, cwd: 'D:/work',
    parentSession: LEAD_SESSION, origin: 'subagent', delegationDepth: 1,
  }
  // 先写成「头帧 + 尾部空格」：zstd 解压会忽略帧后填充，于是两份文件可以做到**逐字节同长**
  const subCompressed = zstdCompressSync(Buffer.from(JSON.stringify(subHeader) + '\n', 'utf8'))
  const padded = Buffer.concat([subCompressed, Buffer.alloc(256, 32)])
  const fixed = new Date('2026-12-23T00:00:00.000Z')
  writeFileSync(subFile, padded)
  utimesSync(subFile, fixed, fixed)
  __test.resetSessionIndex()
  assert.equal(__test.isSubagentSession(staleId), true, '前提：先解析一次建立缓存')
  const subStat = statSync(subFile)

  const normalCompressed = zstdCompressSync(Buffer.from(JSON.stringify({
    type: 'session', version: 4, id: staleId, cwd: 'D:/work',
  }) + '\n', 'utf8'))
  assert.ok(normalCompressed.length <= padded.length, '测试夹具：普通头压缩后必须不超过填充后的长度')
  const normalPadded = Buffer.concat([normalCompressed, Buffer.alloc(padded.length - normalCompressed.length, 32)])
  writeFileSync(subFile, normalPadded)
  utimesSync(subFile, fixed, fixed)
  const afterStat = statSync(subFile)
  assert.equal(afterStat.size, subStat.size, '夹具：替换后尺寸必须完全相同')
  assert.equal(afterStat.mtimeMs, subStat.mtimeMs, '夹具：替换后 mtime 必须完全相同')

  assert.equal(__test.isSubagentSession(staleId), false,
    '同尺寸同 mtime 替换后仍返回旧分类 = 缓存键缺 ino/ctime 的缺陷（双盲 A 组 L2）')
})

test('根（lead）冷掉时：先替成员守把 lead 挂回来再投递（双盲 B 组 F1）', async () => {
  seedSubagent()
  seedNormal(LEAD_SESSION)
  __test.resetSessionIndex()
  let leadLive = false
  const resumed = []
  const calls = []
  __test.setSessionResumer((sid) => {
    resumed.push(sid)
    if (sid === LEAD_SESSION) {
      leadLive = true
      return { id: sid, status: 'idle', followup() {} }
    }
    return null
  })
  const subagents = {
    requireManager: () => ({
      deliverPrompt: async (childId, content, options) => {
        if (!leadLive) {
          const e = new Error('subagent tree root is not live')
          e.code = 'CONTINUATION_UNAVAILABLE'
          throw e
        }
        calls.push({ childId, content, options })
        return 'msg-root-resumed'
      },
    }),
  }
  const ctx = makeCtx({ subagents })

  try {
    const result = await __test.deliverWake(ctx, SUBAGENT_SESSION, '正文')
    assert.equal(result.ok, true, '先恢复 lead 后投递应成功：' + JSON.stringify(result))
    assert.deepEqual(resumed, [LEAD_SESSION], '必须替成员守把冷掉的 lead 根挂回来')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].childId, SUBAGENT_SESSION)
  } finally {
    __test.setSessionResumer(null)
  }
})

test('根恢复也失败时：错误文案要写清「已尝试恢复 lead 会话」与真实原因，不空说下一轮会再试', async () => {
  seedSubagent()
  seedNormal(LEAD_SESSION)
  __test.resetSessionIndex()
  __test.setSessionResumer(() => { throw new Error('lead session is archived') })
  const subagents = {
    requireManager: () => ({
      deliverPrompt: async () => {
        const e = new Error('subagent tree root is not live')
        e.code = 'CONTINUATION_UNAVAILABLE'
        throw e
      },
    }),
  }
  const ctx = makeCtx({ subagents })
  try {
    const result = await __test.deliverWake(ctx, SUBAGENT_SESSION, '正文')
    assert.equal(result.ok, false)
    assert.ok(result.reason.includes('已尝试恢复 lead 会话'), '必须说清恢复尝试：' + result.reason)
    assert.ok(result.reason.includes('lead session is archived'), '必须带上真实失败原因：' + result.reason)
  } finally {
    __test.setSessionResumer(null)
  }
})

test('超时/中止（AbortError，code=20）必须落到设计好的中文超时文案（双盲 B 组 F2）', async () => {
  seedSubagent()
  __test.resetSessionIndex()
  const subagents = {
    requireManager: () => ({
      deliverPrompt: async () => {
        const e = new Error('This operation was aborted')
        e.name = 'AbortError'
        e.code = 20
        throw e
      },
    }),
  }
  const ctx = makeCtx({ subagents })
  const result = await __test.deliverWake(ctx, SUBAGENT_SESSION, '正文')
  assert.equal(result.ok, false)
  assert.ok(result.reason.includes('超时'), '必须返回中文超时文案，不能漏出英文 raw abort：' + result.reason)
  assert.ok(!result.reason.includes('This operation was aborted'))
})

test('热成员 running 时也让路（busy），不往运行中的成员投递（双盲 B 组 F5）', async () => {
  seedSubagent()
  __test.resetSessionIndex()
  let followed = 0
  const calls = []
  const agent = { id: SUBAGENT_SESSION, status: 'running', followup: () => { followed += 1 } }
  const ctx = makeCtx({ agent, subagents: fakeSubagents(calls) })

  const result = await __test.deliverWake(ctx, SUBAGENT_SESSION, '正文')

  assert.equal(result.ok, false, 'running 的成员不能直接投递')
  assert.equal(result.busy, true, '要返回 busy（交给队列/下一轮），实际：' + JSON.stringify(result))
  assert.equal(calls.length, 0)
  assert.equal(followed, 0)
})

test('根的头也读不到时（可选 sqlite 布局）：借 sessionQuery 找到 lead 并恢复', async () => {
  seedSubagent()
  __test.resetSessionIndex() // lead 没有磁盘头
  let leadLive = false
  const resumed = []
  const calls = []
  __test.setSessionResumer((sid) => {
    resumed.push(sid)
    if (sid !== LEAD_SESSION) return null
    leadLive = true
    return { id: sid, status: 'idle', followup() {} }
  })
  const subagents = {
    requireManager: () => ({
      deliverPrompt: async (childId) => {
        if (!leadLive) { const e = new Error('root not live'); e.code = 'CONTINUATION_UNAVAILABLE'; throw e }
        calls.push(childId)
        return 'msg-sqlite-root'
      },
    }),
  }
  const agents = { get: () => undefined, list: () => [], currentInitiator: () => ({ id: LEAD_SESSION }) }
  const sessionQuery = {
    observeSession: async (id) => {
      if (id === LEAD_SESSION) return { header: { id }, [Symbol.dispose]() {} }
      const facts = __test.sessionHeaderFacts(id)
      if (facts) return { header: { id, origin: facts.origin || undefined, parentSession: facts.parentSession || undefined }, [Symbol.dispose]() {} }
      throw new Error('not found')
    },
  }
  const ctx = {
    tools: { register() {} }, webServer: { register: () => () => {} }, effect: (fn) => fn(), inject: () => {}, on: () => {},
    get: (name) => (name === 'agents' ? agents : (name === 'subagents' ? subagents : (name === 'sessionQuery' ? sessionQuery : null))),
  }

  try {
    const result = await __test.deliverWake(ctx, SUBAGENT_SESSION, '正文')
    assert.equal(result.ok, true, '找到根并恢复后应投递成功：' + JSON.stringify(result))
    assert.deepEqual(resumed, [LEAD_SESSION], '必须经 sessionQuery 找到 lead 并恢复它')
    assert.deepEqual(calls, [SUBAGENT_SESSION])
  } finally {
    __test.setSessionResumer(null)
  }
})

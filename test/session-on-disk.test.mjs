// 会话在磁盘上还在，却被判成「已删除」——守被误停（2026-12-09 真机事故）。
//
// ## 现场
//
// 用户报「我的 superagent 全部停了」：10 条守全部 `enabled:false`、
// `autoStopReason: session-missing`。但那个会话一直开着（用户就在里面），
// 手工 resume 后 6 条立刻恢复轮询。
//
// ## 根因
//
// 存活判定只看内存：
//
// ```js
// const aliveNow = aliveAgents.get(entry.sessionId)   // 宿主重启后 = undefined
// if (entry.executionMode !== 'worker' && !aliveNow) { ... session-missing ... }
// ```
//
// 宿主重启后旧会话不在内存里，**磁盘数据却完好**（1.3–1.8MB 的
// `session.v4.jsonl.zstd`）—— 于是一个活会话被判「已删除」，
// 满 60 分钟宽限就 `autoStopMissingSession()`。
//
// 更糟的是文案：「会话已归档或删除」是**错误的事实陈述**。
// 用户会以为会话被删了，去重建会话、丢掉全部上下文。
//
// ## 修法（用户拍板的方案 3）
//
// 判据落到**磁盘证据**：内存 **或** 磁盘上有 ⇒ 仍算存在。
// 只在「内存没有 **且** 磁盘也没有」时才判 missing。
//
// 四条用例对应用户要求验证的四件事，最后一条守「不许每轮扫盘」。
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import { tempDir } from './fixtures/tmpdir.mjs'

// 状态目录必须隔离到临时目录：否则会读写真实的 ~/.dsh 状态。
process.env.DSH_SUPERAGENT_STATE = tempDir('zhuli-on-disk-')
process.env.DSH_SUPERAGENT_NO_POLL = '1'
process.env.DSH_SUPERAGENT_OFFLINE = '1'

// 造一个假 DSH_HOME：会话日志按宿主工作区分 group 桶，与真机同构
// （`$DSH_HOME/sessions/<group>/<sessionId>/session.v4.jsonl.zstd`）。
const home = tempDir('zhuli-on-disk-home-')
process.env.DSH_HOME = home

const { __test } = await import('../lib/index.js?on-disk=' + Date.now())
const { DEFAULT_ACK_LABEL } = await import('../lib/watch.js')

/** 在假 DSH_HOME 里造一条「磁盘上还在」的会话。 */
function seedSessionOnDisk(sessionId, group = 'group-a') {
  const dir = join(home, 'sessions', group, sessionId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), Buffer.from('zstd-placeholder'))
  return dir
}

/** pollWithItems 收的是 HTTP 形状的 parsed，不是裸数组。 */
const parsed = (items) => ({ status: 200, etag: null, body: JSON.stringify(items) })

function makeCtx({ agent }) {
  return {
    tools: { register() {} },
    webServer: { register: () => () => {} },
    agents: {
      currentInitiator: () => ({ id: 's1' }),
      get: () => agent,
    },
    get: () => null,
    effect: (fn) => fn(),
    inject: () => {},
  }
}

function makeEntry(id, over = {}) {
  const entry = {
    id,
    repo: 'o/r',
    provider: 'github',
    sessionId: 's1',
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

// 每条用例自己从干净的索引开始：模块级缓存跨用例共享，
// 不清的话「上一条把 s1 造成磁盘有」会让下一条读到过期状态。
test.beforeEach(() => { __test.resetSessionIndex() })

test('内存没有、磁盘上还在 → 不算 missing、不停用（宿主重启后的正常情形）', async () => {
  const sessionId = 'session-still-on-disk'
  seedSessionOnDisk(sessionId)
  __test.resetSessionIndex()

  const entry = makeEntry('o/r#on-disk', {
    sessionId,
    // 模拟「早就查不到内存」：远超宽限期。旧代码在这里会直接自动停用。
    sessionMissingSince: '2026-12-01T00:00:00.000Z',
  })
  // agent 拿不到 = 会话不在宿主内存里
  const ctx = makeCtx({ agent: undefined })

  await __test.pollWithItems(ctx, entry, 60000, parsed([]), null, { wake: () => ({ ok: true }) })

  // 核心断言：磁盘证据在 ⇒ 不许判死
  assert.notEqual(entry.deferReason, 'session-missing',
    '磁盘上会话还在，不能判成 session-missing')
  assert.notEqual(entry.enabled, false,
    '磁盘上会话还在，绝不能自动停用（这正是用户 10 条守全停的根因）')
  assert.equal(entry.autoStopReason, undefined,
    '没停用就不该有停用原因')
  assert.ok(!String(entry.lastError || '').includes('会话已不在'),
    '不许写「会话已不在」—— 会话明明在，实际：' + entry.lastError)
  // 文案必须说清事实，且不能把人往「已删除」上带
  assert.equal(entry.deferReason, 'session-on-disk', '要单独分一档，面板才能说清为什么这轮没醒')
  assert.ok(String(entry.lastDeferred).includes('磁盘'),
    '文案要点明「会话数据还在磁盘上」，实际：' + entry.lastDeferred)
  assert.ok(!String(entry.lastDeferred).includes('归档或删除'),
    '磁盘上还在时绝不能说「已归档或删除」—— 那是错误的事实陈述')
  assert.ok(!String(entry.lastDeferred).includes('watch_stop'),
    '不许建议 watch_stop：这条守没坏，会话重新打开就自动恢复')
  // 缺失计时必须清零，否则下一轮会误报「丢了很久」
  assert.equal(entry.sessionMissingSince, null,
    '磁盘上还在时要把「从什么时候开始丢」清掉')
})

test('内存没有、磁盘上也没有 → 才算 missing，走原有停用逻辑', async () => {
  const entry = makeEntry('o/r#really-gone', {
    // 这条会话从没造过磁盘目录，内外都没有
    sessionId: 'session-never-existed-anywhere',
    sessionMissingSince: '2026-12-01T00:00:00.000Z',
  })
  const ctx = makeCtx({ agent: undefined })

  await __test.pollWithItems(ctx, entry, 60000, parsed([]), null, { wake: () => ({ ok: true }) })

  // 反向保证：放宽判据后，真的没了仍然要判死 —— 否则等于把故障检测整个废掉
  assert.equal(entry.deferReason, 'session-missing',
    '内存和磁盘都没有，必须仍然判 session-missing')
  assert.ok(String(entry.lastError || '').includes('会话已不在'),
    '要保留「会话已不在」的错误文案，实际：' + entry.lastError)
  assert.equal(entry.enabled, false,
    '丢了 7 天且磁盘也没了，才该自动停用')
  assert.equal(entry.autoStopReason, 'session-missing', '要留下停用原因')
  // 这一档才轮得到「已归档或删除」那句话
  assert.ok(String(entry.lastError).includes('归档或删除'),
    '磁盘也没有时，「已归档或删除」才是准确的事实陈述，实际：' + entry.lastError)
})

test('内存有 → 照常，不被新判据影响（不回归）', async () => {
  const entry = makeEntry('o/r#in-memory', {
    sessionId: 'session-in-memory',
    // 故意带着一个很久以前的 missingSince：会话回来后必须被清掉
    sessionMissingSince: '2026-12-01T00:00:00.000Z',
  })
  const ctx = makeCtx({ agent: { status: 'idle', followup: () => {} } })

  await __test.pollWithItems(ctx, entry, 60000, parsed([]), null, { wake: () => ({ ok: true }) })

  assert.notEqual(entry.deferReason, 'session-missing', '会话活着不能被判缺失')
  assert.equal(entry.sessionMissingSince, null, '会话回来了要把缺失计时清掉')
  assert.notEqual(entry.enabled, false, '会话活着不能被停用')
  assert.equal(entry.deferReason, null,
    '内存有就是最健康的状态，不该被标成「磁盘上还在」那一档')
})

test('磁盘检查复用 TTL 缓存 → 一段时间内只扫一次盘（不许每轮扫盘）', () => {
  const sessionId = 'session-cache-probe'
  seedSessionOnDisk(sessionId, 'group-cache')
  __test.resetSessionIndex()

  // 第一次必然重建索引
  assert.equal(__test.sessionExistsOnDisk(sessionId), true, '磁盘上造了就该判存在')
  const afterFirst = __test.sessionIndexBuilds()
  assert.equal(afterFirst, 1, '第一次查询要建一次索引，实际：' + afterFirst)

  // 再查 50 次（模拟 /state 每 5 秒 × 多条 watcher）：TTL 内一次都不许重建
  for (let i = 0; i < 50; i += 1) {
    assert.equal(__test.sessionExistsOnDisk(sessionId), true, 'TTL 内结果必须一致')
  }
  assert.equal(__test.sessionIndexBuilds(), afterFirst,
    '60 秒 TTL 内不许重复扫盘（sessionTitle 的注释记着实测：全量 readdir 把 0.6ms 拖成 130-500ms）')

  // 不存在的会话同样走缓存：miss 也是缓存结果，否则「有一个会话找不到」就会
  // 让每次 /state 都全量重建（这正是 sessionTitle 那段负缓存注释说的事）。
  for (let i = 0; i < 50; i += 1) {
    assert.equal(__test.sessionExistsOnDisk('session-not-here-at-all'), false,
      '不存在的会话要稳定返回 false')
  }
  assert.equal(__test.sessionIndexBuilds(), afterFirst,
    '未命中也必须走 TTL（负缓存），不许每轮重建索引')
})

// ── 注入验证 ────────────────────────────────────────────────────────
// 把「磁盘上有没有」短路成 false，第一条用例的核心断言必须变红。
//
// 这不是「再测一遍同样的东西」：如果短路后测试仍然绿，就说明那些断言
// 根本没走到磁盘判据上（绿得毫无意义）—— 那才是最该被抓住的假绿。
test('把磁盘判据短路成 false → 磁盘还在的守会立刻退化成 missing（证明断言真的在测这个行为）', async () => {
  const sessionId = 'session-shortcircuit'
  seedSessionOnDisk(sessionId, 'group-short')
  __test.resetSessionIndex()

  assert.equal(__test.sessionExistsOnDisk(sessionId), true, '短路前：磁盘上确实有')

  const restore = __test.setSessionExistsOnDisk(() => false)
  try {
    assert.equal(__test.sessionExistsOnDisk(sessionId), false, '短路后必须报 false')

    const entry = makeEntry('o/r#shortcircuit', {
      sessionId,
      sessionMissingSince: '2026-12-01T00:00:00.000Z',
    })
    const ctx = makeCtx({ agent: undefined })
    await __test.pollWithItems(ctx, entry, 60000, parsed([]), null, { wake: () => ({ ok: true }) })

    // 与第一条用例完全相反的断言：短路之后它就该被误判成 missing。
    // 这一条绿 = 第一条的断言确实依赖磁盘判据。
    assert.equal(entry.deferReason, 'session-missing',
      '短路成 false 后应当退化成 session-missing（否则第一条断言没测到东西）')
    assert.equal(entry.enabled, false, '短路成 false 后应当被自动停用')
  } finally {
    restore()
  }

  // 还原后立刻恢复正确判定 —— 证明注入缝是可逆的，不会污染后续用例
  __test.resetSessionIndex()
  assert.equal(__test.sessionExistsOnDisk(sessionId), true, '还原后磁盘判据要恢复正常')
})

test('走投递路径（有内容要唤醒）时同样不判死：磁盘还在就只顺延', async () => {
  const sessionId = 'session-on-disk-delivery'
  seedSessionOnDisk(sessionId, 'group-delivery')
  __test.resetSessionIndex()

  const entry = makeEntry('o/r#on-disk-delivery', {
    sessionId,
    sessionMissingSince: '2026-12-01T00:00:00.000Z',
    obs: {},
  })
  const ctx = makeCtx({ agent: undefined })
  let woke = 0
  // 这一轮**有**新条目：会走到投递路径的存活检查（profile 里第二处判据）
  const item = { number: 11, title: 'x', user: { login: 'a' }, updated_at: '2026-12-09T00:00:00Z', html_url: 'u', state: 'open' }

  await __test.pollWithItems(ctx, entry, 60000, parsed([item]), null, {
    wake: () => { woke += 1; return { ok: true } },
  })

  assert.equal(woke, 0, '会话没挂进宿主，投递不出去（本来就没入口），但也不能假装送达')
  assert.notEqual(entry.enabled, false,
    '有内容要投递时同样不能因为「内存没有」就自动停用 —— 磁盘证据还在')
  assert.ok(!String(entry.lastError || '').includes('会话已不在'),
    '不许写「会话已不在」，实际：' + entry.lastError)
  assert.equal(entry.deferReason, 'session-on-disk', '要说明是「磁盘上还在、宿主里没有」这一档')
})

// ── 跨后端：SQLite 后端启用时，会话目录里没有 session.v4.jsonl.zstd ──
//
// ⚠ 精确一点（2026-12-15 更正）：0.3.0-rc.1 的**默认**后端仍是 jsonl，
// 照样写 session.v4.jsonl.zstd（dsh-base 的 cordis.patch.yml:142 装的是
// session-persistence-jsonl，sqlite 在五个 preset 里出现 0 次）。
// SQLite 是**可选**后端 —— 这条用例模拟的是「有人启用它之后」的形态，
// 不是「0.3 默认就长这样」。
//
// 用户 2026-12-14 的要求是「兼容当前版本到最新版本」，不是只兼容两个版本。
// 所以这里不钉版本号，而是钉**判据本身对布局不敏感**：
//
//   0.2.x  <sessions>/<projectKey>/<sid>/session.v4.jsonl.zstd
//   0.3.x  <sessions>/<projectKey>/<sid>/            + <sessions>/sessions.sqlite
//
// 两代共同点是「每个会话一个目录、目录名就是 sessionId」（0.3 的 encodeSegment
// 对 [A-Za-z0-9._-] 是恒等，而会话 id 全是这类字符）。判据因此落在**目录**上。

test('SQLite 后端启用：目录在、但没有 session.v4.jsonl.zstd → 仍算在磁盘上（堵住可选后端的静默降级）', async () => {
  const sessionId = 'session-03-sqlite-layout'
  // 关键：故意不造 session.v4.jsonl.zstd，只留目录和别的文件
  const dir = join(home, 'sessions', 'group-03', sessionId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'lease.json'), '{"holder":"host"}')
  __test.resetSessionIndex()

  assert.equal(__test.sessionExistsOnDisk(sessionId), true,
    '0.3 把数据写进 sqlite 后，目录里没有旧日志文件 —— 判据不能因此说会话没了')

  const entry = makeEntry('o/r#03-layout', { sessionId, sessionMissingSince: '2026-12-01T00:00:00.000Z' })
  await __test.pollWithItems(makeCtx({ agent: undefined }), entry, 60000, parsed([]), null,
    { wake: () => ({ ok: true }) })

  assert.notEqual(entry.enabled, false, '新宿主上更不能因为「找不到旧文件名」就把守停掉')
  assert.ok(!String(entry.lastError || '').includes('归档或删除'),
    '数据明明在盘上，不许写「已归档或删除」，实际：' + entry.lastError)
})

test('空目录不算证据：会话被删后只留下空壳 → 仍然判 missing（不许无限留着）', async () => {
  const sessionId = 'session-03-empty-shell'
  const dir = join(home, 'sessions', 'group-03-empty', sessionId)
  mkdirSync(dir, { recursive: true })
  __test.resetSessionIndex()

  // 反向保证：放宽到「目录存在」之后，空壳目录不能被当成活会话，
  // 否则删掉的会话会永久留着、每轮白轮询一次。
  assert.equal(__test.sessionExistsOnDisk(sessionId), false,
    '空目录没有任何证据，不能判存在')

  const entry = makeEntry('o/r#03-empty', { sessionId, sessionMissingSince: '2026-12-01T00:00:00.000Z' })
  await __test.pollWithItems(makeCtx({ agent: undefined }), entry, 60000, parsed([]), null,
    { wake: () => ({ ok: true }) })
  assert.equal(entry.enabled, false, '空壳目录 + 内存没有 ⇒ 仍然要按 missing 停用')
})

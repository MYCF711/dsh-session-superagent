// Hub 分派 · 阶段 0：目标会话解析与零配置等价性（2026-12-02）
//
// 两个必须被测试锁死的契约：
//
// 1. **零配置等价**：不传 `targetSessionId` 时，守的 sessionId 必须是调用方自己，
//    `routed` 为 false。这是「轻量用户零改动」这条硬约束的机器可验形式 ——
//    任何让老路径多出一层判断或改变 id 的改动，都必须在这里红。
//
// 2. **目标必须活的**：传了 `targetSessionId` 但它不在宿主里时拒绝，且**不推进任何状态**。
//    否则会造出一条死守，这正是 issue #80 的症状（唤醒时报「会话已不在」）。
import assert from 'node:assert/strict'
import test from 'node:test'

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { tempDir } from './fixtures/tmpdir.mjs'

process.env.DSH_SUPERAGENT_STATE = tempDir('zhuli-target-session-')
process.env.DSH_SUPERAGENT_NO_POLL = '1'
process.env.DSH_SUPERAGENT_OFFLINE = '1'

const { __test } = await import('../lib/index.js?target-session=' + Date.now())

/** 造一个只提供 currentInitiator / get 的 agents 服务。 */
function makeCtx({ self = 'session-self', live = ['session-self'] } = {}) {
  const alive = new Set(live)
  return {
    get: (name) => (name === 'agents' ? {
      currentInitiator: () => (self ? { id: self } : undefined),
      get: (id) => (alive.has(id) ? { id, status: 'idle' } : undefined),
    } : null),
  }
}

test('不传 targetSessionId：target 就是调用方自己，routed=false', () => {
  const r = __test.resolveSessionTarget(makeCtx(), {})
  assert.equal(r.error, undefined)
  assert.equal(r.target, 'session-self')
  assert.equal(r.owner, 'session-self')
  assert.equal(r.routed, false, '零配置路径绝不能被标记成"已分派"')
})

test('传自己的 id：等价于不传（不能因为显式写了就变成 routed）', () => {
  const r = __test.resolveSessionTarget(makeCtx(), { targetSessionId: 'session-self' })
  assert.equal(r.routed, false)
  assert.equal(r.target, 'session-self')
})

test('传另一个活会话：target 指向它，owner 仍是调用方', () => {
  const r = __test.resolveSessionTarget(makeCtx({ live: ['session-self', 'session-other'] }), { targetSessionId: 'session-other' })
  assert.equal(r.error, undefined)
  assert.equal(r.target, 'session-other')
  assert.equal(r.owner, 'session-self', '建守人必须留下，否则建完就停不掉')
  assert.equal(r.routed, true)
})

test('目标不在宿主里：拒绝，不返回可用的 target', () => {
  const r = __test.resolveSessionTarget(makeCtx(), { targetSessionId: 'session-gone' })
  assert.ok(r.error, '必须报错')
  assert.match(r.error, /不在宿主里|#80/)
  assert.equal(r.target, undefined, '不许退回调用方自己——那会把活派错人')
})

test('worker- 子会话被拒绝（与 executor/assignment 抢同一个会话）', () => {
  const r = __test.resolveSessionTarget(makeCtx({ live: ['session-self', 'worker-abc'] }), { targetSessionId: 'worker-abc' })
  assert.ok(r.error)
  assert.match(r.error, /worker-/)
})

test('worker- 前缀大小写都不放过（拒绝判据不该依赖拼写大小写）', () => {
  for (const id of ['worker-abc', 'WORKER-abc', 'Worker-abc']) {
    const r = __test.resolveSessionTarget(makeCtx({ live: ['session-self', id] }), { targetSessionId: id })
    assert.ok(r.error, id + ' 必须被拒绝')
    assert.match(r.error, /worker-/i)
  }
})

test('超长 targetSessionId 被拒绝（防状态文件被灌大）', () => {
  const r = __test.resolveSessionTarget(makeCtx(), { targetSessionId: 'x'.repeat(201) })
  assert.ok(r.error)
  assert.match(r.error, /太长|200/)
})

test('没有活跃会话时拒绝（工具只能从会话回合调用）', () => {
  const r = __test.resolveSessionTarget(makeCtx({ self: null }), {})
  assert.ok(r.error)
})

test('前后空白被裁掉：模型常把 id 包在空白里', () => {
  const r = __test.resolveSessionTarget(makeCtx({ live: ['session-self', 'session-other'] }), { targetSessionId: '  session-other  ' })
  assert.equal(r.target, 'session-other')
})
// ── 状态文件等价性：这条是「轻量用户零改动」的硬证据 ─────────────────────
// 真实建一条守（走工具执行路径），断言零配置时 watcher 条目**不含** ownerSessionId。
// 若哪天有人把它改成无条件写入，这条会红 —— 那正是我们承诺"逐字段不变"被破坏的时刻。

const tools = []
const stateDir = tempDir('zhuli-target-state-')
const toolCtx = {
  tools: { register: (tool) => tools.push(tool) },
  webServer: { register: () => () => {} },
  agents: { get: () => null, currentInitiator: () => ({ id: 'session-self' }) },
  get: () => null, on() {}, effect: (fn) => fn(), inject: () => {},
}

test('零配置建守：watcher 条目不写入 ownerSessionId（状态文件与 2.0.8 等价）', async () => {
  process.env.DSH_SUPERAGENT_STATE = stateDir
  const mod = await import('../lib/index.js?target-state=' + Date.now())
  mod.apply(toolCtx)
  const start = tools.find((tool) => tool.name === 'watch_start')
  assert.ok(start, 'watch_start 必须已注册')
  await start.execute({ repo: 'acme/plain', format: 'json' })
  const state = JSON.parse(readFileSync(join(stateDir, 'watchers.json'), 'utf8'))
  const entry = Object.values(state.watchers || {})[0]
  assert.ok(entry, '必须建出一条守')
  assert.equal(entry.ownerSessionId, undefined,
    '零配置路径不得写入 ownerSessionId —— 这是"轻量用户状态文件逐字段不变"的机器可验形式')
  assert.equal(entry.sessionId, 'session-self')
})

// ── 归属与越权（审计 R1 的反向用例 7 / 8）─────────────────────────────
// 这批用例是审计打穿后补的：第一版只有 canManage 的"正向"没有"反向"，
// 实测确认过两个真实缺陷（第三个会话能改别人的守；stop 会停错）。

async function bootTools(sessionId, watchers) {
  const dir = tempDir('zhuli-owner-' + sessionId + '-')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'watchers.json'), JSON.stringify({ watchers }), 'utf8')
  process.env.DSH_SUPERAGENT_STATE = dir
  const bag = []
  const me = { id: sessionId }
  const mod = await import('../lib/index.js?owner=' + sessionId + '=' + Date.now())
  mod.apply({
    tools: { register: (t) => bag.push(t) },
    webServer: { register: () => () => {} },
    get: (n) => (n === 'agents' ? {
      currentInitiator: () => me,
      get: (id) => ({ id, status: 'idle' }),
    } : null),
    effect: (fn) => fn(), inject: () => {}, on() {},
  })
  const find = (name) => bag.find((t) => t.name === name)
  const read = () => {
    return JSON.parse(readFileSync(join(dir, 'watchers.json'), 'utf8')).watchers
  }
  return { dir, find, read, join, readFileSync: (await import('node:fs')).readFileSync }
}

const entryOf = (id, repo, sessionId, extra = {}) => ({
  id, repo, provider: 'github', sessionId, kind: 'issue', enabled: true, intervalSec: 60,
  cursor: null, seen: {}, lastReported: {}, cooldownMs: 0, ackLabel: '主理鱼:已处理',
  priority: {}, executionMode: 'inline', ...extra,
})

test('用例8：第三者（既非接收方也非建守人）不许改别人的守', async () => {
  const t = await bootTools('session-B', {
    'acme/x#target-x': entryOf('acme/x#target-x', 'acme/x', 'target-x', { ownerSessionId: 'hub-a' }),
  })
  const start = t.find('watch_start')
  const out = String(await start.execute({ repo: 'acme/x', targetSessionId: 'target-x', intervalSec: 600, format: 'json' }))
  assert.match(out, /无权修改/, '必须拒绝并说明归属')
  const w = JSON.parse(t.readFileSync(t.join(t.dir, 'watchers.json'), 'utf8')).watchers['acme/x#target-x']
  assert.equal(w.intervalSec, 60, 'intervalSec 不得被改掉 —— 这是实测确认过的越权')
  assert.equal(w.ownerSessionId, 'hub-a')
})

test('用例7：建守人（owner）能改自己派出去的守', async () => {
  const t = await bootTools('hub-a', {
    'acme/x#target-x': entryOf('acme/x#target-x', 'acme/x', 'target-x', { ownerSessionId: 'hub-a' }),
  })
  const start = t.find('watch_start')
  const out = String(await start.execute({ repo: 'acme/x', targetSessionId: 'target-x', intervalSec: 600, format: 'json' }))
  assert.doesNotMatch(out, /无权修改/)
  const w = JSON.parse(t.readFileSync(t.join(t.dir, 'watchers.json'), 'utf8')).watchers['acme/x#target-x']
  assert.equal(w.intervalSec, 600, 'owner 必须能改')
})

test('用例7/8：stop 必须停自己那条，不能停派给别人的那条', async () => {
  const t = await bootTools('hub-a', {
    'acme/dup#hub-a': entryOf('acme/dup#hub-a', 'acme/dup', 'hub-a'),
    'acme/dup#target-y': entryOf('acme/dup#target-y', 'acme/dup', 'target-y', { ownerSessionId: 'hub-a' }),
  })
  const stop = t.find('watch_stop')
  await stop.execute({ repo: 'acme/dup', format: 'json' })
  const w = JSON.parse(t.readFileSync(t.join(t.dir, 'watchers.json'), 'utf8')).watchers
  assert.equal(w['acme/dup#hub-a'].enabled, false, '自己的守必须被停掉（id 直查优先）')
  assert.equal(w['acme/dup#target-y'].enabled, true, '派给别人的那条不得被误停')
})

test('用例8 补充：第三者 stop 也停不掉别人的守', async () => {
  const t = await bootTools('session-B', {
    'acme/secret#victim': entryOf('acme/secret#victim', 'acme/secret', 'victim'),
  })
  const stop = t.find('watch_stop')
  const out = String(await stop.execute({ repo: 'acme/secret', format: 'json' }))
  assert.match(out, /no watcher|error/i, '必须找不到/拒绝')
  const w = JSON.parse(t.readFileSync(t.join(t.dir, 'watchers.json'), 'utf8')).watchers
  assert.equal(w['acme/secret#victim'].enabled, true, '别人的守必须还在跑')
})

// ── 可见性与面板写保护（审计 MEDIUM-1 的收尾）───────────────────────────
// 这三条锁住「分派后的守，接收方与建守人都能用；第三者既看不见也管不了」。

test('canManageWatcher：接收方与建守人都算，第三者不算', () => {
  const w = { sessionId: 'target-x', ownerSessionId: 'hub-a' }
  assert.equal(__test.canManageWatcher(w, 'target-x'), true, '接收方要能管')
  assert.equal(__test.canManageWatcher(w, 'hub-a'), true, '建守人要能管')
  assert.equal(__test.canManageWatcher(w, 'session-B'), false, '第三者不许管')
  // 老状态（无 ownerSessionId）：只有接收方能管，行为与旧版一致
  const old = { sessionId: 's1' }
  assert.equal(__test.canManageWatcher(old, 's1'), true)
  assert.equal(__test.canManageWatcher(old, 's2'), false)
  // 空值不应意外放行
  assert.equal(__test.canManageWatcher(null, 's1'), false)
  assert.equal(__test.canManageWatcher(w, ''), false)
})

test('watch_status 的可见性：建守人能看到自己派出去的守，第三者看不到', async () => {
  const mkState = (dir, extra) => {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'watchers.json'), JSON.stringify({ watchers: extra }), 'utf8')
  }
  const base = { provider: 'github', enabled: true, intervalSec: 60, cursor: null, seen: {},
    lastReported: {}, cooldownMs: 0, ackLabel: '主理鱼:已处理', priority: {}, executionMode: 'inline', kind: 'issue' }
  const watchers = {
    'acme/x#target-x': { ...base, id: 'acme/x#target-x', repo: 'acme/x', sessionId: 'target-x', ownerSessionId: 'hub-a' },
  }

  for (const [who, shouldSee] of [['hub-a', true], ['target-x', true], ['session-B', false]]) {
    const dir = tempDir('zhuli-vis-' + who + '-')
    mkState(dir, watchers)
    process.env.DSH_SUPERAGENT_STATE = dir
    const bag = []
    const me = { id: who }
    const mod = await import('../lib/index.js?vis=' + who + '=' + Date.now())
    mod.apply({
      tools: { register: (t) => bag.push(t) },
      webServer: { register: () => () => {} },
      get: (n) => (n === 'agents' ? { currentInitiator: () => me, get: (id) => ({ id, status: 'idle' }) } : null),
      effect: (fn) => fn(), inject: () => {}, on() {},
    })
    const status = JSON.parse(await bag.find((t) => t.name === 'watch_status').execute({ format: 'json' }))
    // statusView 的输出条目里没有 id（只给 repo/状态等），按 repo 匹配
    const seen = (status.watchers || []).some((w) => w.repo === 'acme/x')
    assert.equal(seen, shouldSee, who + ' 的可见性不对（期望 ' + shouldSee + '）')
  }
})

// ── 回执闭环（objective 的「等待回执」）──────────────────────────────
// 方案判定「回执不用新造代码」—— 这条测试就是那个判定的可执行证据。
// 核心：分派建的守，sessionId 是接收方，所以接收方 ack 时
// `currentInitiator() === w.sessionId` 天然相等，不需要在 #54 的跨会话保护上开口子。
test('回执闭环：接收方能 ack 自己收到的守，第三者不能', async () => {
  const mkState = (dir) => {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'watchers.json'), JSON.stringify({ watchers: {
      'acme/rx#target-x': {
        id: 'acme/rx#target-x', repo: 'acme/rx', provider: 'github', sessionId: 'target-x',
        ownerSessionId: 'hub-a', kind: 'issue', enabled: true, intervalSec: 60,
        cursor: null, seen: {}, lastReported: {}, cooldownMs: 0,
        ackLabel: '主理鱼:已处理', priority: {}, executionMode: 'inline',
      },
    } }), 'utf8')
  }
  const boot = async (who, dir) => {
    const bag = []
    const mod = await import('../lib/index.js?ack=' + who + '=' + Date.now())
    mod.apply({
      tools: { register: (t) => bag.push(t) },
      webServer: { register: () => () => {} },
      get: (n) => (n === 'agents' ? { currentInitiator: () => ({ id: who }), get: (id) => ({ id, status: 'idle' }) } : null),
      effect: (fn) => fn(), inject: () => {}, on() {},
    })
    return bag
  }

  // 接收方：必须成功
  const dirA = tempDir('zhuli-rx-a-')
  mkState(dirA)
  process.env.DSH_SUPERAGENT_STATE = dirA
  const bagA = await boot('target-x', dirA)
  const okOut = String(await bagA.find((t) => t.name === 'watch_ack').execute({ repo: 'acme/rx', number: 1, format: 'json' }))
  assert.ok(/"ok":\s*true/.test(okOut), '接收方必须能 ack 自己收到的守（回执闭环的前提）：' + okOut.slice(0, 200))

  // 第三者：必须被拒
  const dirB = tempDir('zhuli-rx-b-')
  mkState(dirB)
  process.env.DSH_SUPERAGENT_STATE = dirB
  const bagB = await boot('stranger', dirB)
  const badOut = String(await bagB.find((t) => t.name === 'watch_ack').execute({ repo: 'acme/rx', number: 1, format: 'json' }))
  assert.ok(/error|无权|没有|no /i.test(badOut), '第三者不该能 ack 别人的守：' + badOut.slice(0, 200))
})

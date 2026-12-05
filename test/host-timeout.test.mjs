// 宿主调用挂死时，轮询不能跟着冻死。
//
// 取经 orca 的 Sentinel Watchdog 那一档：「无人应答的提问不再无限阻塞会话与消息队列」。
// 我们此前 `await query.observeSession(...)` 是**无上限等待** —— 宿主一旦不回来，
// 整条轮询链停在那里，所有守都不再检查、不再唤醒，而面板上看起来只是「最近没动静」。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decideWake } from '../lib/watch.js'
import { tempDir } from './fixtures/tmpdir.mjs'

test('decideWake：查子任务超时时顺延这一轮，不要放行', () => {
  // 超时必须当「忙」——放行会在子任务还在跑的时候插消息进去
  const r = decideWake('idle', { known: false, running: 0, timedOut: true })
  assert.equal(r.ok, false, '超时不能放行')
  assert.equal(r.busy, true)
  assert.ok(/超时/.test(r.reason), '原因要说清是超时，实际：' + r.reason)

  // 对照：正常的 known:false（宿主没提供查询能力，不是超时）仍然是「只看会话状态」
  assert.equal(decideWake('idle', { known: false, running: 0 }).ok, true)
  // 对照：真的在跑要挡住
  assert.equal(decideWake('idle', { known: true, running: 2 }).ok, false)
})

test('runningSubagents：宿主不回应时在预算内返回超时标记，不无限等', async () => {
  // 宿主提供一个永不 resolve 的 observeSession
  let called = 0
  const ctx = {
    get: (name) => {
      if (name === 'sessionQuery') {
        return {
          observeSession: () => { called += 1; return new Promise(() => {}) },
        }
      }
      if (name === 'sessions') return { get: () => ({ id: 'x' }) }
      return undefined
    },
  }
  const dir = tempDir('timeout-')
  process.env.DSH_SUPERAGENT_STATE = dir
  process.env.DSH_SUPERAGENT_OFFLINE = '1'
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  const mod = await import('../lib/index.js?timeout=' + Date.now())
  const bag = []
  mod.apply({
    tools: { register: (t) => bag.push(t) },
    webServer: { register: () => () => {} },
    get: (n) => (n === 'agents' ? { currentInitiator: () => ({ id: 'S1' }), get: () => ({ id: 'S1', status: 'idle' }) } : null),
    effect: (f) => f(), inject: () => {}, on() {},
  })

  const started = Date.now()
  const r = await mod.runningSubagents(ctx, 'S1')
  const elapsed = Date.now() - started

  assert.ok(called > 0, '应该真的去问了宿主')
  assert.equal(r.timedOut, true, '超时要如实标记，实际：' + JSON.stringify(r))
  assert.equal(r.known, false, '超时不能当成「确认没有子任务」')
  assert.ok(elapsed < 15000, '必须在预算内返回，实际等了 ' + elapsed + 'ms')
})

test('sat_presets：宿主预设服务不回应时，在预算内返回并说清「问了没答」', async () => {
  const { mkdtempSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  process.env.DSH_SUPERAGENT_STATE = mkdtempSync(join(tmpdir(), 'preset-hang-'))
  process.env.DSH_SUPERAGENT_OFFLINE = '1'
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  // 也关掉 patch 来源，逼它走「宿主服务」这条线
  process.env.DSH_SUPERAGENT_NO_PATCH_PRESETS = '1'
  try {
    const mod = await import('../lib/index.js?presethang=' + Date.now())
    const bag = []
    mod.apply({
      tools: { register: (t) => bag.push(t) },
      webServer: { register: () => () => {} },
      // agentPresets 服务存在，但 list() 永不 resolve
      get: (name) => (name === 'agentPresets' ? { list: () => new Promise(() => {}) } : null),
      effect: (f) => f(), inject: () => {}, on() {},
    })
    const started = Date.now()
    const j = JSON.parse(String(await bag.find((x) => x.name === 'sat_presets').execute({ format: 'json' })))
    const elapsed = Date.now() - started

    assert.ok(elapsed < 15000, '必须在预算内返回，实际等了 ' + elapsed + 'ms')
    assert.equal(j.ok, false, '拿不到宿主列表就要报 ok:false')
    // 关键区分：「问了没答」不能写成「没有这个服务」
    assert.ok(/没有回应/.test(j.reason || ''),
      '要说清是「问了没答」，实际：' + String(j.reason).slice(0, 120))
    assert.ok(/agentPresets/.test(j.reason || ''), '要点名是哪个候选超时')
  } finally {
    delete process.env.DSH_SUPERAGENT_NO_PATCH_PRESETS
  }
})

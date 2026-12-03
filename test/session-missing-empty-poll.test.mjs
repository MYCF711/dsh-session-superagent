// 会话失效的守，在「本轮没有新条目」时也必须被标记出来。
//
// 实测 bug（2026-12-03，本机真实状态）：同一个目标会话挂着两条守，
// 一条报「会话已不在」，另一条什么都不报 —— 因为会话存活检查在
// 「有内容要投递」的路径上，而 `fresh.length === 0` 会先一步 `return`，
// 并且顺手把 `deferReason` 清成 null。
//
// 后果不只是「显示不一致」：一条目标会话早已消失的守，只要连续几轮没有新内容，
// 就会把自己洗成健康状态，用户根本发现不了它已经废了，而它还在按 interval 空转。
import assert from 'node:assert/strict'
import test from 'node:test'

import { tempDir } from './fixtures/tmpdir.mjs'

// 状态目录必须隔离到临时目录：否则会读写真实的 ~/.dsh 状态。
process.env.DSH_SUPERAGENT_STATE = tempDir('zhuli-gone-empty-poll-')
process.env.DSH_SUPERAGENT_NO_POLL = '1'
process.env.DSH_SUPERAGENT_OFFLINE = '1'

// 加时间戳绕开模块缓存：同在状态目录被隔离的测试之间不会互相污染。
const { __test } = await import('../lib/index.js?gone-empty=' + Date.now())
const { DEFAULT_ACK_LABEL } = await import('../lib/watch.js')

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

test('目标会话已不在 + 本轮没有新条目 → 仍要标 session-missing（不能洗成健康）', async () => {
  const entry = makeEntry('o/r#gone-empty', {
    // 模拟「早就丢了」：超过宽限期，应直接报错并给出可照做的动作
    sessionMissingSince: '2026-12-01T00:00:00.000Z',
  })
  // agent 拿不到 = 会话不在宿主里；本轮也没有任何新条目
  const ctx = makeCtx({ agent: undefined })

  await __test.pollWithItems(ctx, entry, 60000, parsed([]), null, {
    wake: () => ({ ok: true }),
  })

  const onDisk = entry   // pollWithItems 直接改传入对象，落盘由调用方负责
  assert.equal(onDisk.deferReason, 'session-missing',
    '没有新条目也必须标出来，否则废守会伪装成健康')
  assert.ok(String(onDisk.lastError || '').includes('会话已不在'),
    '要保留「会话已不在」的错误文案，实际：' + onDisk.lastError)
  assert.equal(onDisk.lastDeferred, null,
    '这是硬错误不是「延迟」—— 不能写进 lastDeferred')
})

test('目标会话还在 + 本轮没有新条目 → 不能被误标成 session-missing', async () => {
  const entry = makeEntry('o/r#alive-empty', {
    sessionMissingSince: '2026-12-01T00:00:00.000Z',
  })
  const ctx = makeCtx({ agent: { status: 'idle', followup: () => {} } })

  await __test.pollWithItems(ctx, entry, 60000, parsed([]), null, {
    wake: () => ({ ok: true }),
  })

  const onDisk = entry   // 同上：断言内存中的守对象
  assert.notEqual(onDisk.deferReason, 'session-missing',
    '会话活着的守不能被误判成缺失（反向用例）')
  assert.equal(onDisk.sessionMissingSince, null,
    '会话回来了要把「从什么时候开始丢」清掉，否则下次会误报成丢了很久')
})
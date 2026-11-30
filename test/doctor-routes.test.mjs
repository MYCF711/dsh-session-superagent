import assert from 'node:assert/strict'
import test from 'node:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { DEFAULT_ACK_LABEL } from '../lib/watch.js'
import { DEFAULT_ACK_LABEL_GITEE } from '../lib/gitee.js'
import { tempDir, assertTempStateDir } from './fixtures/tmpdir.mjs'

const STATE_DIR = tempDir('zhuli-doctor-routes-')
process.env.DSH_SUPERAGENT_STATE = STATE_DIR
process.env.DSH_SUPERAGENT_NO_POLL = '1'
process.env.DSH_SUPERAGENT_OFFLINE = '1'
process.env.DSH_SUPERAGENT_UPDATE_OFFLINE = '1'
assertTempStateDir('doctor-routes.test.mjs')

const tools = []
const routes = new Map()
const ctx = {
  tools: { register: (tool) => tools.push(tool) },
  webServer: {
    register: (route) => {
      routes.set(route.path, route)
      return () => {}
    },
  },
  agents: { get: () => null, currentInitiator: () => ({ id: 'session-doctor-routes' }) },
  get: () => null,
  on() {},
  effect: (fn) => fn(),
}

const mod = await import('../lib/index.js?doctor-routes=' + Date.now())
mod.apply(ctx)
const doctor = tools.find((tool) => tool.name === 'watch_doctor')

async function withServer(server, run) {
  const state = mod.__test.readState()
  state.server = server
  mod.__test.writeState(state)
  return run()
}

test('部分挂载失败使用真实 routes+failed 总数，不写死 /6', async () => {
  await withServer({ routes: 4, failed: ['duplicate /state'] }, async () => {
    const text = String(await doctor.execute({}))
    assert.match(text, /4\/5 成功/)
    assert.doesNotMatch(text, /\/6/)
  })
})

test('无失败时也报告记录中的真实路由数', async () => {
  await withServer({ routes: 7, failed: [] }, async () => {
    const text = String(await doctor.execute({}))
    assert.match(text, /面板接口挂载：7 条，无失败/)
    assert.doesNotMatch(text, /\/6/)
  })
})

test('旧版本没有 routes 数据时降级为未知，不编造数量', async () => {
  await withServer({ failed: ['legacy duplicate'] }, async () => {
    const text = String(await doctor.execute({}))
    assert.match(text, /面板接口部分失败（成功\/总数未知）/)
    assert.doesNotMatch(text, /\/6/)
  })

  await withServer({ failed: [] }, async () => {
    const text = String(await doctor.execute({}))
    assert.match(text, /路由数未知/)
    assert.doesNotMatch(text, /\/6/)
  })
})

test('/state watcher 投影带 ackLabel，缺失时按 provider 给默认标签', async () => {
  const state = mod.__test.readState()
  state.watchers = {
    'acme/custom#session-doctor-routes': {
      id: 'acme/custom#session-doctor-routes',
      repo: 'acme/custom',
      provider: 'github',
      sessionId: 'session-doctor-routes',
      intervalSec: 60,
      enabled: false,
      ackLabel: 'team:done',
    },
    'acme/default#session-doctor-routes': {
      id: 'acme/default#session-doctor-routes',
      repo: 'acme/default',
      provider: 'github',
      sessionId: 'session-doctor-routes',
      intervalSec: 60,
      enabled: false,
    },
    'gitee:acme/default#session-doctor-routes': {
      id: 'gitee:acme/default#session-doctor-routes',
      repo: 'acme/default',
      provider: 'gitee',
      sessionId: 'session-doctor-routes',
      intervalSec: 60,
      enabled: false,
    },
  }
  mod.__test.writeState(state)

  const res = {
    statusCode: 200,
    headers: {},
    chunks: [],
    setHeader(key, value) { this.headers[key] = value },
    end(chunk) { if (chunk !== undefined) this.chunks.push(chunk) },
  }
  await routes.get('/session-superagent/state').handler({
    method: 'GET',
    url: '/session-superagent/state',
    headers: {},
  }, res)

  assert.equal(res.statusCode, 200)
  const body = JSON.parse(res.chunks.join(''))
  const custom = body.watchers.find((watcher) => watcher.id === 'acme/custom#session-doctor-routes')
  const githubDefault = body.watchers.find((watcher) => watcher.id === 'acme/default#session-doctor-routes')
  const giteeDefault = body.watchers.find((watcher) => watcher.id === 'gitee:acme/default#session-doctor-routes')
  assert.equal(custom.ackLabel, 'team:done')
  assert.equal(githubDefault.ackLabel, DEFAULT_ACK_LABEL)
  assert.equal(giteeDefault.ackLabel, DEFAULT_ACK_LABEL_GITEE)
})

// ── 评论身份：watch_status / watch_doctor 必须跟得上 ───────────────────────
const status = tools.find((tool) => tool.name === 'watch_status')

function setWatcher(entry) {
  // writeState 会保留「盘上有、内存里没有」的条目（防丢守）；这里要独占场景，
  // 所以把其它 watcher 一并打墓碑，readState 之后只剩这一条。
  const state = mod.__test.readState()
  const deleted = { ...(state.deleted || {}) }
  for (const id of Object.keys(state.watchers || {})) {
    if (id !== entry.id) deleted[id] = new Date().toISOString()
  }
  state.deleted = deleted
  state.watchers = { [entry.id]: entry }
  mod.__test.writeState(state)
}

test('watch_status：文本与 JSON 都带评论设置（排除作者/排除评论者/评论身份）', async () => {
  setWatcher({
    id: 'acme/status#session-doctor-routes', repo: 'acme/status', provider: 'github',
    sessionId: 'session-doctor-routes', enabled: false, intervalSec: 60, wakeTimes: [],
    filters: { labels: [], ignoreLabels: [], onlyAssigned: false, onlyNewComments: true, assignee: null, allowAuthors: [], ignoreAuthors: ['dependabot'], ignoreCommenters: ['ci-bot', 'release[bot]'], commentIdentity: 'app' },
  })
  const text = String(await status.execute({}))
  assert.match(text, /排除作者 dependabot/, text)
  assert.match(text, /排除评论者 ci-bot,release\[bot\]/, text)
  assert.match(text, /评论身份 App/, text)
  const json = JSON.parse(await status.execute({ format: 'json' }))
  const w = json.watchers.find((item) => item.repo === 'acme/status')
  assert.deepEqual(w.ignoreAuthors, ['dependabot'])
  assert.deepEqual(w.ignoreCommenters, ['ci-bot', 'release[bot]'])
  assert.equal(w.commentIdentity, 'app')
})

test('watch_doctor：选了 App 但凭据缺失 -> FAIL 点名缺项，且不泄露路径', async () => {
  writeFileSync(join(STATE_DIR, 'secrets.json'), JSON.stringify({ githubApp: { appId: '123' } }))
  setWatcher({
    id: 'acme/app-doctor#session-doctor-routes', repo: 'acme/app-doctor', provider: 'github',
    sessionId: 'session-doctor-routes', enabled: false, intervalSec: 60, wakeTimes: [],
    filters: { commentIdentity: 'app' },
  })
  const text = String(await doctor.execute({}))
  assert.match(text, /评论身份：1 条守用 GitHub App/)
  assert.match(text, /FAIL 评论身份 App：凭据不完整（缺少 Installation ID、私钥文件路径）/)
  assert.match(text, /不会退回 gh 个人账号/)
  assert.doesNotMatch(text, /\/home\/|PRIVATE KEY|ghs_/)
})

test('watch_doctor：App 凭据完整 -> 私钥可读 + 离线时跳过令牌换取', async () => {
  const keyDir = tempDir('zhuli-doctor-key-')
  const keyPath = join(keyDir, 'app.pem')
  writeFileSync(keyPath, '-----BEGIN RSA PRIVATE KEY-----\nnot-real\n-----END RSA PRIVATE KEY-----\n', { mode: 0o600 })
  writeFileSync(join(STATE_DIR, 'secrets.json'), JSON.stringify({
    githubApp: { appId: '123', installationId: '456', privateKeyPath: keyPath },
  }))
  setWatcher({
    id: 'acme/app-ok#session-doctor-routes', repo: 'acme/app-ok', provider: 'github',
    sessionId: 'session-doctor-routes', enabled: false, intervalSec: 60, wakeTimes: [],
    filters: { commentIdentity: 'app' },
  })
  const text = String(await doctor.execute({}))
  assert.match(text, /OK   评论身份 App：私钥可读（指纹 [a-f0-9]{8}/)
  assert.match(text, /INFO 评论身份 App：离线模式，跳过安装令牌校验/)
  assert.doesNotMatch(text, /app\.pem/, '私钥路径不许出现在工具输出里')
})

test('watch_doctor：App 已配置但没人用 -> 明确说「默认仍是 gh」', async () => {
  writeFileSync(join(STATE_DIR, 'secrets.json'), JSON.stringify({
    githubApp: { appId: '123', installationId: '456', privateKeyPath: join(STATE_DIR, 'unused.pem') },
  }))
  setWatcher({
    id: 'acme/gh-doctor#session-doctor-routes', repo: 'acme/gh-doctor', provider: 'github',
    sessionId: 'session-doctor-routes', enabled: false, intervalSec: 60, wakeTimes: [],
    filters: {},
  })
  const text = String(await doctor.execute({}))
  assert.match(text, /INFO 评论身份：GitHub App 已配置，但当前没有守选用它（默认仍是 gh）/)
  assert.doesNotMatch(text, /评论身份 App：/, '没选 App 的守不该出现 App 检查行')
})


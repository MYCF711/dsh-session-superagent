// PR #229 采纳后的接线测试：工具入口的 per-watcher proxy、清除/轮换、面板删守清密码、GitLab http↔https 切换。
// 外部 229 分支只有面板入口能配代理；这里钉住维护者补上的工具入口与写盘合并的清除语义。
import { readFileSync } from 'node:fs'
import { tempDir } from './fixtures/tmpdir.mjs'
import { join } from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'

const STATE_DIR = tempDir('superagent-proxy-watcher-')
process.env.DSH_SUPERAGENT_STATE = STATE_DIR
process.env.DSH_SUPERAGENT_NO_POLL = '1'
const __envBaseline = { ...process.env }
test.afterEach?.(() => {
  for (const key of Object.keys(process.env)) { if (!(key in __envBaseline)) delete process.env[key] }
  Object.assign(process.env, __envBaseline)
})

const { apply } = await import('../lib/index.js')

const tools = []
const routes = new Map()
const ctx = {
  tools: { register: (tool) => tools.push(tool) },
  webServer: {
    getOrigin: () => 'http://127.0.0.1:65467',
    register: (route) => {
      routes.set(route.path, route)
      return () => {}
    },
  },
  agents: { currentInitiator: () => ({ id: 'session-proxy' }), get: () => null },
  get: () => null,
  effect: (fn) => fn(),
  inject: () => {},
}
apply(ctx)

const readState = () => JSON.parse(readFileSync(join(STATE_DIR, 'watchers.json'), 'utf8'))
const readSecrets = () => JSON.parse(readFileSync(join(STATE_DIR, 'secrets.json'), 'utf8'))
const tool = (name) => tools.find((item) => item.name === name)

function makeReq(method, url, body) {
  const handlers = {}
  const req = {
    method, url, headers: {},
    on(event, cb) { (handlers[event] ||= []).push(cb); return req },
    destroy() {},
  }
  queueMicrotask(() => {
    if (body !== undefined) for (const cb of handlers.data || []) cb(Buffer.from(body))
    for (const cb of handlers.end || []) cb()
  })
  return req
}
function makeRes() {
  return {
    statusCode: 200,
    headers: {},
    chunks: [],
    setHeader(k, v) { this.headers[k] = v },
    end(chunk) { if (chunk !== undefined) this.chunks.push(chunk) },
    get body() { return this.chunks.join('') },
    json() { return JSON.parse(this.body) },
  }
}
async function call(method, path, body) {
  const route = routes.get(path.split('?')[0])
  assert.ok(route, '路由不存在：' + path.split('?')[0])
  const res = makeRes()
  await route.handler(makeReq(method, path, body === undefined ? undefined : JSON.stringify(body)), res)
  return res
}

test('watch_start 工具支持 proxy：密码进 secrets、不进状态/回执，省略保留、mode:none 清除', async () => {
  const start = tool('watch_start')
  const stop = tool('watch_stop')
  const id = 'o/proxy#session-proxy'
  await start.execute({ repo: 'o/proxy', proxy: { mode: 'socks5', host: '127.0.0.1', port: 1080, username: 'u', password: 's3cret' } })
  let state = readState()
  assert.deepEqual(state.watchers[id].proxy, { mode: 'socks5', host: '127.0.0.1', port: 1080, username: 'u' })
  assert.equal(JSON.stringify(state).includes('s3cret'), false, '密码不能出现在 watchers.json')
  let secrets = readSecrets()
  assert.equal(secrets.proxyPasswords[id], 's3cret')

  // 只改代理地址、不给 password：旧密码保留（与面板一致）
  await start.execute({ repo: 'o/proxy', intervalSec: 120, proxy: { mode: 'http', host: '127.0.0.1', port: 8080 } })
  state = readState()
  assert.equal(state.watchers[id].proxy.mode, 'http')
  assert.equal(readSecrets().proxyPasswords[id], 's3cret')

  // mode:none 清除：proxy 键从状态里真正消失（writeState 的 merge 不能把旧值补回来）
  await start.execute({ repo: 'o/proxy', proxy: { mode: 'none' } })
  state = readState()
  assert.equal(Object.hasOwn(state.watchers[id], 'proxy'), false)
  assert.equal(Object.hasOwn(state.watchers[id], 'host'), false)
  secrets = readSecrets()
  assert.equal(secrets.proxyPasswords?.[id], undefined)
  await stop.execute({ repo: 'o/proxy' })
})

test('watch_start 工具：非法 proxy 直接拒绝，不建守', async () => {
  const start = tool('watch_start')
  const res = await start.execute({ repo: 'o/badproxy', proxy: { mode: 'ftp', host: '127.0.0.1' } })
  assert.match(String(res), /proxy:/)
  assert.equal(readState().watchers['o/badproxy#session-proxy'], undefined)
})

test('watch_pr_start 工具支持 proxy 并写 secrets；watch_pr_stop 清密码', async () => {
  const start = tool('watch_pr_start')
  const stop = tool('watch_pr_stop')
  const id = 'pr:o/prproxy#session-proxy'
  await start.execute({ repo: 'o/prproxy', proxy: { mode: 'http', host: '127.0.0.1', port: 8080, password: 'prpw' } })
  const state = readState()
  assert.deepEqual(state.watchers[id].proxy, { mode: 'http', host: '127.0.0.1', port: 8080 })
  assert.equal(readSecrets().proxyPasswords[id], 'prpw')
  await stop.execute({ repo: 'o/prproxy', delete: true })
  assert.equal(readSecrets().proxyPasswords?.[id], undefined)
})

test('面板删除守（/watch action:delete）也清代理密码（PR #229 复核 High）', async () => {
  const id = 'o/panelproxy#session-proxy'
  const created = await call('POST', '/session-superagent/watch', {
    repo: 'o/panelproxy', sessionId: 'session-proxy', intervalSec: 60,
    proxy: { mode: 'http', host: '127.0.0.1', port: 8080, username: 'u', password: 'panelpw' },
  })
  assert.equal(created.statusCode, 200, created.body)
  assert.equal(readSecrets().proxyPasswords[id], 'panelpw')
  assert.deepEqual(readState().watchers[id].proxy, { mode: 'http', host: '127.0.0.1', port: 8080, username: 'u' })

  const deleted = await call('POST', '/session-superagent/watch', { action: 'delete', id, sessionId: 'session-proxy' })
  assert.equal(deleted.statusCode, 200, deleted.body)
  assert.equal(readState().watchers[id], undefined)
  assert.equal(readSecrets().proxyPasswords?.[id], undefined, '删守后 secrets.proxyPasswords 不能留旧 id')
})

test('watch_start 添加前体检走 gitlab:http 的 scheme（不是默认 https）', async () => {
  const http = await import('node:http')
  const paths = []
  const server = http.createServer((req, res) => {
    paths.push(String(req.url || ''))
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      id: 1, name: 'proj', path_with_namespace: 'group/proj',
      permissions: { project_access: { access_level: 40 } }, issues_access_level: 'enabled',
    }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const prev = process.env.DSH_SUPERAGENT_NO_POLL
  process.env.DSH_SUPERAGENT_NO_POLL = '0'
  try {
    const res = await tool('watch_start').execute({ repo: 'gitlab:http://127.0.0.1:' + port + '/group/proj' })
    assert.ok(paths.some((path) => path.startsWith('/api/v4/projects/')), 'precheck 应打到 http 自建实例，实际请求：' + paths.join(','))
    assert.doesNotMatch(String(res), /没能确认这个 GitLab 项目/)
    await tool('watch_stop').execute({ repo: 'gitlab:http://127.0.0.1:' + port + '/group/proj' })
  } finally {
    process.env.DSH_SUPERAGENT_NO_POLL = prev
    await new Promise((resolve) => server.close(resolve))
  }
})

test('校验失败不改 secrets/proxy（watch_start 与面板 400 都不能留下错配/孤儿密码）', async () => {
  const start = tool('watch_start')
  const id = 'o/proxyfail#session-proxy'
  await start.execute({ repo: 'o/proxyfail', proxy: { mode: 'http', host: '127.0.0.1', port: 8080, password: 'oldpw' } })
  // 同一次调用里既有 proxy:none 又有非法 activeHours：后者拒绝，旧密码不能被清掉
  const bad = await start.execute({ repo: 'o/proxyfail', proxy: { mode: 'none' }, activeHours: '9-23' })
  assert.match(String(bad), /activeHours/)
  assert.equal(readSecrets().proxyPasswords[id], 'oldpw')
  assert.equal(readState().watchers[id].proxy.mode, 'http')

  // 新建守：proxy 带新密码、但 executionMode 非法 → 拒绝后不能留下孤儿密码
  await start.execute({ repo: 'o/proxyfail2', proxy: { mode: 'http', host: '127.0.0.1', port: 8080, password: 'pw-B' }, executionMode: 'bogus' })
  assert.equal(readSecrets().proxyPasswords?.['o/proxyfail2#session-proxy'], undefined)

  // 面板：非法 workdir 的 400 不能把新密码写进 secrets
  const res = await call('POST', '/session-superagent/watch', {
    repo: 'o/proxyfail', sessionId: 'session-proxy', intervalSec: 60,
    proxy: { mode: 'http', host: '127.0.0.1', port: 8080, password: 'newpw' }, workdir: 'relative/not-allowed',
  })
  assert.equal(res.statusCode, 400)
  assert.equal(readSecrets().proxyPasswords[id], 'oldpw')
  await tool('watch_stop').execute({ repo: 'o/proxyfail', delete: true })
})

test('GitLab http→https 切换能落盘（scheme 键可被显式清除）', async () => {
  const start = tool('watch_start')
  const stop = tool('watch_stop')
  const id = 'gitlab:gitlab.example/group/proj#session-proxy'
  await start.execute({ repo: 'gitlab:http://gitlab.example/group/proj' })
  let state = readState()
  assert.equal(state.watchers[id].scheme, 'http')
  assert.equal(state.watchers[id].host, 'gitlab.example')

  await start.execute({ repo: 'gitlab:gitlab.example/group/proj' })
  state = readState()
  assert.equal(Object.hasOwn(state.watchers[id], 'scheme'), false, '切回默认 https 后不能残留 scheme:http')
  assert.equal(state.watchers[id].host, 'gitlab.example')

  await start.execute({ repo: 'gitlab:http://gitlab.example/group/proj' })
  assert.equal(readState().watchers[id].scheme, 'http')
  await stop.execute({ repo: 'gitlab:gitlab.example/group/proj' })
})

// GitLab 接线的宿主侧集成测试（issue #210）。
//
// 适配层单测（test/gitlab.test.mjs）钉的是 REST 细节，这里钉的是**接线**：
// 仓库写法 → watcher id / host 落盘 / 面板回传 / 凭证按 host 存 / PR 阶段 2 的拒绝。
// 这些点全是「单测各自绿、拼起来错位」的高发区（id 形状一变，已有守就静默失联）。
import { readFileSync } from 'node:fs'
import { tempDir } from './fixtures/tmpdir.mjs'
import { join } from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'

const STATE_DIR = tempDir('superagent-gitlab-wiring-')
process.env.DSH_SUPERAGENT_STATE = STATE_DIR
process.env.DSH_SUPERAGENT_NO_POLL = '1'
const __envBaseline = { ...process.env }
test.afterEach?.(() => {
  for (const key of Object.keys(process.env)) { if (!(key in __envBaseline)) delete process.env[key] }
  Object.assign(process.env, __envBaseline)
})

const { apply, SERVER_VERSION } = await import('../lib/index.js')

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
  agents: { currentInitiator: () => ({ id: 'session-gitlab' }), get: () => null },
  get: () => null,
  effect: (fn) => fn(),
  inject: () => {},
}

apply(ctx)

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

const stateDirFile = (name) => join(STATE_DIR, name)

test('GitHub / Gitee 的 watcher id 形状一个字节都没变（升级不能把已有守弄丢）', async () => {
  const gh = (await call('POST', '/session-superagent/watch', { repo: 'o/keep', sessionId: 'session-gl', intervalSec: 60 })).json()
  assert.equal(gh.id, 'o/keep#session-gl', 'GitHub id 不能带 provider 前缀')
  const gt = (await call('POST', '/session-superagent/watch', { repo: 'gitee:o/keep', sessionId: 'session-gl', intervalSec: 60 })).json()
  assert.equal(gt.id, 'gitee:o/keep#session-gl', 'Gitee id 形状必须保持 gitee:<repo>#<sid>')
  const state = (await call('GET', '/session-superagent/state?sessionId=session-gl')).json()
  const byId = new Map(state.watchers.map((w) => [w.id, w]))
  assert.equal(byId.get('o/keep#session-gl').provider, 'github')
  assert.equal('host' in byId.get('o/keep#session-gl'), false, 'GitHub 条目不能凭空多出 host')
  assert.equal(byId.get('gitee:o/keep#session-gl').provider, 'gitee')
  assert.equal('host' in byId.get('gitee:o/keep#session-gl'), false, 'Gitee 条目不能凭空多出 host')
})

test('GitLab issue 守：id 带 host、host 落盘、面板按 provider+host 回传', async () => {
  const self = (await call('POST', '/session-superagent/watch', {
    repo: 'gitlab:gitlab.example.com/team/sub/app', sessionId: 'session-gl', intervalSec: 60,
  })).json()
  assert.equal(self.id, 'gitlab:gitlab.example.com/team/sub/app#session-gl',
    '自建实例的 id 必须带 host，否则两台实例上的同名项目会互相覆盖')

  // 省略 host = gitlab.com（默认实例），id 里也要显式写出来
  const dotcom = (await call('POST', '/session-superagent/watch', {
    repo: 'gitlab:team/app2', sessionId: 'session-gl', intervalSec: 60,
  })).json()
  assert.equal(dotcom.id, 'gitlab:gitlab.com/team/app2#session-gl')

  const raw = JSON.parse(readFileSync(stateDirFile('watchers.json'), 'utf8'))
  assert.equal(raw.watchers[self.id].provider, 'gitlab')
  assert.equal(raw.watchers[self.id].host, 'gitlab.example.com', 'host 必须落盘：轮询与 ack 都靠它选令牌')
  assert.equal(raw.watchers[self.id].repo, 'team/sub/app', 'repo 是完整项目路径（含嵌套组），不带 host')

  const state = (await call('GET', '/session-superagent/state?sessionId=session-gl')).json()
  const row = state.watchers.find((w) => w.id === self.id)
  assert.equal(row.provider, 'gitlab')
  assert.equal(row.host, 'gitlab.example.com', '面板靠 host 把 repo 拼回 gitlab:host/group/proj 再保存')
  assert.equal(row.ackLabel, '主理鱼:已处理', 'GitLab 的默认已处理标签允许半角冒号')
})

test('凭证按 host 存：只回 configured、永不回令牌；空令牌 = 删掉这台实例', async () => {
  const set = await call('POST', '/session-superagent/credentials', {
    gitlabHost: 'GitLab.Example.COM', gitlabToken: 'glpat-abcdefghijklmnopqrst',
  })
  assert.equal(set.statusCode, 200)
  assert.deepEqual(set.json().credentials.gitlabHosts, { 'gitlab.example.com': 'configured' },
    'host 要归一成小写，摘要只回 configured')

  const secrets = JSON.parse(readFileSync(stateDirFile('secrets.json'), 'utf8'))
  assert.equal(secrets.gitlabHosts['gitlab.example.com'].token, 'glpat-abcdefghijklmnopqrst')

  // /state 也下发同一份摘要，但绝不带令牌
  const state = (await call('GET', '/session-superagent/state')).json()
  assert.deepEqual(state.gitlabHosts, { 'gitlab.example.com': 'configured' })
  assert.equal(JSON.stringify(state).includes('glpat-'), false, '/state 里出现令牌就是安全事故')

  // 两张映射形式也收（脚本 / 迁移用）
  const mapped = await call('POST', '/session-superagent/credentials', {
    gitlabHosts: { 'gitlab.example.com': { token: '' }, 'gitlab.other.com': { token: 'glpat-zyxwvutsrqponmlkjihg' } },
  })
  assert.equal(mapped.statusCode, 200)
  assert.deepEqual(mapped.json().credentials.gitlabHosts, { 'gitlab.other.com': 'configured' },
    '空令牌必须删掉那台实例，别的实例不受影响')
})

test('GitLab 凭证形状校验：host 只收主机名，令牌必须是 glpat 形状', async () => {
  const badHost = await call('POST', '/session-superagent/credentials', {
    gitlabHost: 'https://gitlab.example.com/group', gitlabToken: 'glpat-abcdefghijklmnopqrst',
  })
  assert.equal(badHost.statusCode, 400)
  assert.match(badHost.json().error, /GitLab host 不合法/)

  const badToken = await call('POST', '/session-superagent/credentials', {
    gitlabHost: 'gitlab.example.com', gitlabToken: 'not-a-token',
  })
  assert.equal(badToken.statusCode, 400)
  assert.match(badToken.json().error, /GitLab 令牌/)

  // 端口是合法的（自建实例常见 :8443）
  const port = await call('POST', '/session-superagent/credentials', {
    gitlabHost: 'gitlab.internal:8443', gitlabToken: 'glpat-abcdefghijklmnopqrst',
  })
  assert.equal(port.statusCode, 200)
  assert.ok(port.json().credentials.gitlabHosts['gitlab.internal:8443'])
})

test('面板路由：GitLab PR 守当场拒绝（phase 2），不留一条每轮 404 的死守', async () => {
  const res = await call('POST', '/session-superagent/watch', {
    repo: 'gitlab:gitlab.example.com/team/sub/app', sessionId: 'session-gl', intervalSec: 60, watchKind: 'pr',
  })
  assert.equal(res.statusCode, 400)
  assert.equal(res.json().code, 'unsupported_provider')
  assert.match(res.json().error, /GitLab 的 MR 评审监控暂未支持/)

  // 拒绝之后状态文件里不能多出任何一条 star 守
  const raw = JSON.parse(readFileSync(stateDirFile('watchers.json'), 'utf8'))
  const pr = Object.keys(raw.watchers || {}).filter((id) => id.startsWith('pr:') && id.includes('gitlab'))
  assert.deepEqual(pr, [])
})

test('watch_start 工具收 GitLab 写法；watch_stop 用写法或纯 repo 都能停', async () => {
  const start = tools.find((t) => t.name === 'watch_start')
  assert.ok(start)
  const out = await start.execute({ repo: 'gitlab:gitlab.example.com/team/tool', intervalSec: 60, observe: true })
  assert.match(String(out), /watching team\/tool/, '回执用裸 repo 展示（与 GitHub/Gitee 一致），id 在状态里')
  let raw = JSON.parse(readFileSync(stateDirFile('watchers.json'), 'utf8'))
  const entry = Object.values(raw.watchers).find((w) => w && w.repo === 'team/tool')
  assert.ok(entry, '工具没把守写进状态')
  assert.equal(entry.provider, 'gitlab')
  assert.equal(entry.host, 'gitlab.example.com')
  // 工具建出来的 id 形状必须与面板一致，否则两条路径会建出两条守
  const id = 'gitlab:gitlab.example.com/team/tool#session-gitlab'
  assert.equal(entry.id, id)

  const stop = tools.find((t) => t.name === 'watch_stop')
  const stopped = await stop.execute({ repo: 'gitlab:gitlab.example.com/team/tool', delete: true })
  assert.match(String(stopped), /deleted|stopped|removed/i)
  raw = JSON.parse(readFileSync(stateDirFile('watchers.json'), 'utf8'))
  assert.equal(raw.watchers[id], undefined)

  // 纯 repo 名（不带 gitlab:host/）也要能停：用户从 watch_status 复制 repo 是常态
  await start.execute({ repo: 'gitlab:gitlab.example.com/team/tool', intervalSec: 60, observe: true })
  const stoppedAgain = await stop.execute({ repo: 'team/tool', delete: true })
  assert.match(String(stoppedAgain), /deleted|stopped|removed/i)
  raw = JSON.parse(readFileSync(stateDirFile('watchers.json'), 'utf8'))
  assert.equal(raw.watchers[id], undefined)
})

test('watch_pr_start 工具对 GitLab 写法报 phase 2，不建死守', async () => {
  const pr = tools.find((t) => t.name === 'watch_pr_start')
  assert.ok(pr)
  const out = await pr.execute({ repo: 'gitlab:gitlab.example.com/team/sub/app' })
  assert.match(String(out), /GitLab 的 MR 评审监控暂未支持/)
  const raw = JSON.parse(readFileSync(stateDirFile('watchers.json'), 'utf8'))
  assert.deepEqual(Object.keys(raw.watchers || {}).filter((id) => id.includes('gitlab') && id.startsWith('pr:')), [])
})

test('品牌化默认标签：defaultAckLabelGitlab 走配置，非法值回落', async () => {
  // 这里只钉「接线通了」：配置项经 apply 落到 resolved.defaultAckLabels.gitlab，
  // 再由 /state 与 statusView 同源下发。标签语法的细节在 brand-config.test.mjs。
  assert.ok(SERVER_VERSION.startsWith('2.'))
  const state = (await call('GET', '/session-superagent/state')).json()
  assert.equal(state.defaultAckLabels.gitlab, '主理鱼:已处理')
})

test('粘贴自建实例地址：带 /-/ 的链接直接认，裸项目地址在配过凭证后也认', async () => {
  const start = tools.find((t) => t.name === 'watch_start')
  const creds = routes.get('/session-superagent/credentials')
  assert.ok(start && creds, '缺工具或凭证路由')

  // ① 带 GitLab 网页尾巴的链接：不需要任何配置就能认出 host。
  await start.execute({ repo: 'https://code.corp.example/group/sub/app/-/issues/8', intervalSec: 60, observe: true })
  let raw = JSON.parse(readFileSync(stateDirFile('watchers.json'), 'utf8'))
  assert.ok(raw.watchers['gitlab:code.corp.example/group/sub/app#session-gitlab'], '带 /-/ 的地址没被认成 GitLab')

  // ② 裸项目地址：还没配这台实例的凭证时，工具拒绝而不是猜。
  const rejected = await start.execute({ repo: 'https://code.corp.example/group/sub/other', intervalSec: 60, observe: true })
  assert.match(String(rejected), /gitlab:host\/group\/project/, '拒绝时要说清写法：' + String(rejected).slice(0, 160))

  // ③ 面板里配好这台实例的凭证后，同一个裸地址就能直接建守（这是真机上最常见的操作顺序）。
  const saved = await call('POST', '/session-superagent/credentials', {
    gitlabHost: 'code.corp.example',
    gitlabToken: 'glpat-abcdefghijklmnopqrst',
  })
  assert.equal(saved.statusCode, 200, saved.body)
  const accepted = await start.execute({ repo: 'https://code.corp.example/group/sub/other', intervalSec: 60, observe: true })
  assert.match(String(accepted), /watching group\/sub\/other/, '配过凭证的实例应直接认：' + String(accepted).slice(0, 160))
  raw = JSON.parse(readFileSync(stateDirFile('watchers.json'), 'utf8'))
  const entry = raw.watchers['gitlab:code.corp.example/group/sub/other#session-gitlab']
  assert.ok(entry, '裸地址没被认成 GitLab')
  assert.equal(entry.host, 'code.corp.example')
})

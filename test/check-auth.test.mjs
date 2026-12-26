/**
 * `dsh-zhuli check` 的鉴权回归：
 * DSH 0.3 起插件路由默认要求登录，裸探 `/session-superagent/state` 会 401。
 * `--token` 必须按 DSH 入口 URL 换到 Cookie 后再探测，且 401 要给出可执行的提示。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { tempDir } from './fixtures/tmpdir.mjs'

const CHECK = fileURLToPath(new URL('../bin/check.mjs', import.meta.url))
const execFileAsync = promisify(execFile)

const startHost = async () => {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.pathname === '/' && url.searchParams.get('token') === 'good-token') {
      res.writeHead(303, {
        location: './',
        'set-cookie': 'dsh-auth-test=ok; Path=/; HttpOnly; SameSite=Strict',
      })
      res.end()
      return
    }
    if (url.pathname === '/session-superagent/state') {
      const cookie = String(req.headers.cookie || '')
      if (!cookie.includes('dsh-auth-test=ok')) {
        res.writeHead(401)
        res.end('unauthorized')
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ runningVersion: '9.9.9' }))
      return
    }
    res.writeHead(404)
    res.end('missing')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, port: server.address().port }
}

const runCheck = async (args) => {
  const options = {
    encoding: 'utf8',
    timeout: 20_000,
    env: {
      ...process.env,
      DSH_SUPERAGENT_STATE: tempDir('zhuli-check-state-'),
    },
  }
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CHECK, ...args], options)
    return { status: 0, stdout, stderr }
  } catch (error) {
    return { status: error.code ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' }
  }
}

test('check --token：按入口 URL 换 Cookie 后能读到宿主状态', async (t) => {
  const { server, port } = await startHost()
  t.after(() => { server.close() })
  const res = await runCheck(['--port', String(port), '--token', 'good-token'])
  assert.equal(res.status, 0, res.stdout + res.stderr)
  assert.match(res.stdout, /插件已加载，运行版本 9\.9\.9/)
})

test('check 裸探测 401：提示用 --token，而不是报成插件坏了', async (t) => {
  const { server, port } = await startHost()
  t.after(() => { server.close() })
  const res = await runCheck(['--port', String(port)])
  assert.equal(res.status, 1, res.stdout + res.stderr)
  assert.match(res.stdout, /HTTP 401/)
  assert.match(res.stdout, /--token/)
})

// 维护者补充（盲审 A 组 2.0.132）：无效端口会把 token 带进 fetch 的 error.message 打到 stdout；
// 错 token 与裸 401 也要区分；--cookie、等号形式、缺值/同时给两个参数都要有确定行为。
test('check 边界：无效端口不泄露 token、错 token 提示区分、--cookie 与等号形式', async (t) => {
  const { server, port } = await startHost()
  t.after(() => { server.close() })
  const secret = 'SECRET-TOKEN-123'
  const badPort = await runCheck(['--port', 'abc', '--token', secret])
  assert.equal(badPort.status, 1, badPort.stdout + badPort.stderr)
  assert.match(badPort.stdout, /端口不合法/)
  assert.doesNotMatch(badPort.stdout + badPort.stderr, new RegExp(secret), 'token 不能出现在输出里')

  const missing = await runCheck(['--token'])
  assert.equal(missing.status, 1, missing.stdout + missing.stderr)
  assert.match(missing.stdout, /缺少值/)

  const eq = await runCheck(['--port=' + String(port), '--token=good-token'])
  assert.equal(eq.status, 0, eq.stdout + eq.stderr)

  const wrong = await runCheck(['--port', String(port), '--token', 'wrong-token'])
  assert.equal(wrong.status, 1, wrong.stdout + wrong.stderr)
  assert.match(wrong.stdout, /入口没有换到 Cookie|token 可能无效/)

  const cookie = await runCheck(['--port', String(port), '--cookie', 'dsh-auth-test=ok'])
  assert.equal(cookie.status, 0, cookie.stdout + cookie.stderr)

  const both = await runCheck(['--port', String(port), '--token', 'good-token', '--cookie', 'dsh-auth-test=ok'])
  assert.equal(both.status, 1, both.stdout + both.stderr)
  assert.match(both.stdout, /只能给一个/)
})

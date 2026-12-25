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

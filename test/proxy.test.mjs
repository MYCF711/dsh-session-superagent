// 代理单测：纯函数 + 本机起真代理服务器 / 目标服务器，验证三种代理模式下的真实 HTTP 请求。
//
// 为什么必须是本机真 socket：createProxiedFetch 的自实现握手机制（绝对 URI、CONNECT 隧道、
// SOCKS5 RFC 1928/1929）只有真跑一遍才知道字节格式对不对。测试不联网，全部 127.0.0.1。
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { tempDir } from './fixtures/tmpdir.mjs'
import { join } from 'node:path'
import {
  PROXY_MODES, normalizeProxyConfig, proxyUrl, proxyEnv, proxySummary, createProxiedFetch,
} from '../lib/proxy.js'

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))
}
function close(server) {
  return new Promise((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections?.()
  })
}

test('normalizeProxyConfig：空 / none 表示不用代理', () => {
  for (const input of [null, undefined, {}, { mode: '' }, { mode: 'none' }, { mode: 'off' }]) {
    assert.deepEqual(normalizeProxyConfig(input), { ok: true, proxy: null })
  }
})

test('normalizeProxyConfig：只认 http / https / socks5，默认端口按协议补齐', () => {
  assert.deepEqual(normalizeProxyConfig({ mode: 'http', host: '127.0.0.1' }).proxy,
    { mode: 'http', host: '127.0.0.1', port: 8080 })
  assert.deepEqual(normalizeProxyConfig({ mode: 'https', host: 'proxy.corp' }).proxy,
    { mode: 'https', host: 'proxy.corp', port: 443 })
  assert.deepEqual(normalizeProxyConfig({ mode: 'socks5', host: '127.0.0.1' }).proxy,
    { mode: 'socks5', host: '127.0.0.1', port: 1080 })
  // 别名归一
  assert.equal(normalizeProxyConfig({ mode: 'socks5h', host: '127.0.0.1' }).proxy.mode, 'socks5')
  assert.equal(normalizeProxyConfig({ mode: 'SOCKS', host: '127.0.0.1' }).proxy.mode, 'socks5')
  // host 里带端口能拆开；显式 port 优先
  assert.deepEqual(normalizeProxyConfig({ mode: 'http', host: '127.0.0.1:7890' }).proxy,
    { mode: 'http', host: '127.0.0.1', port: 7890 })
  assert.equal(normalizeProxyConfig({ mode: 'http', host: '127.0.0.1:7890', port: 9999 }).proxy.port, 9999)
  assert.equal(PROXY_MODES.length, 3)
})

test('normalizeProxyConfig：非法输入给出清楚的错误，密码不进返回值', () => {
  const bad = [
    [{ mode: 'ftp', host: '1.2.3.4' }, /只支持/],
    [{ mode: 'http' }, /主机不能为空/],
    [{ mode: 'http', host: 'http://127.0.0.1' }, /不要带/],
    [{ mode: 'http', host: '127.0.0.1', port: '0' }, /1–65535/],
    [{ mode: 'http', host: '127.0.0.1', port: '70000' }, /1–65535/],
    [{ mode: 'http', host: '127.0.0.1', port: 'abc' }, /1–65535/],
    [{ mode: 'http', host: 'a b' }, /不合法/],
    [{ mode: 'http', host: '127.0.0.1', username: 'u\nv' }, /换行/],
  ]
  for (const [input, pattern] of bad) {
    const res = normalizeProxyConfig(input)
    assert.equal(res.ok, false, JSON.stringify(input))
    assert.match(res.error, pattern)
  }
  const withPass = normalizeProxyConfig({ mode: 'http', host: '127.0.0.1', username: 'alice', password: 'secret' })
  assert.equal(withPass.ok, true)
  assert.equal('password' in withPass.proxy, false, '密码由调用方单独存 secrets，不进 proxy 对象')
  assert.equal(withPass.proxy.username, 'alice')
})

test('proxyUrl / proxyEnv / proxySummary：socks5 → socks5h，密码只进 URL/env，摘要不回显', () => {
  const proxy = { mode: 'socks5', host: '127.0.0.1', port: 1080, username: 'a b' }
  assert.equal(proxyUrl(proxy, 'p@ss'), 'socks5h://a%20b:p%40ss@127.0.0.1:1080')
  assert.equal(proxyUrl({ mode: 'http', host: '127.0.0.1', port: 8080 }), 'http://127.0.0.1:8080')
  assert.equal(proxyUrl(null), '')

  const env = proxyEnv(proxy, 'p@ss', { PATH: '/bin', HTTP_PROXY: 'old' })
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
    assert.equal(env[key], 'socks5h://a%20b:p%40ss@127.0.0.1:1080', key)
  }
  assert.equal(env.SOCKS_PROXY, 'socks5h://a%20b:p%40ss@127.0.0.1:1080')
  assert.equal(env.PATH, '/bin')
  const none = proxyEnv(null, '', { PATH: '/bin' })
  assert.deepEqual(none, { PATH: '/bin' })

  assert.equal(proxySummary(null), null)
  const summary = proxySummary(proxy, true)
  assert.deepEqual(summary, { mode: 'socks5', host: '127.0.0.1', port: 1080, username: 'a b', hasPassword: true })
  assert.equal(JSON.stringify(summary).includes('p@ss'), false)
})

/** 本机目标 HTTP 服务器：回显 method / path / 带没带 Authorization / 自己看到的 host。 */
async function startTarget() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, path: req.url, method: req.method, host: req.headers.host, auth: req.headers.authorization || null }))
  })
  const port = await listen(server)
  return { server, port }
}

test('http 代理 → http 目标：绝对 URI 直发代理，带 Proxy-Authorization，不带密码到目标', async () => {
  const target = await startTarget()
  const seen = []
  const proxy = http.createServer((req, res) => {
    seen.push({ url: req.url, auth: req.headers['proxy-authorization'] || null })
    // 正向代理：把绝对 URI 转发给目标
    const upstream = new URL(req.url)
    const forward = http.request({ host: upstream.hostname, port: upstream.port, path: upstream.pathname + upstream.search, method: req.method, headers: { host: upstream.host, ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}) } }, (up) => {
      res.writeHead(up.statusCode, up.headers)
      up.pipe(res)
    })
    forward.on('error', (error) => { res.writeHead(502); res.end(String(error)) })
    forward.end()
  })
  const proxyPort = await listen(proxy)
  try {
    const proxyConfig = normalizeProxyConfig({ mode: 'http', host: '127.0.0.1', port: proxyPort, username: 'alice' }).proxy
    const doFetch = createProxiedFetch(proxyConfig, 's3cr3t')
    const res = await doFetch('http://127.0.0.1:' + target.port + '/data?x=1', { headers: { Authorization: 'Bearer tok' } })
    assert.equal(res.ok, true)
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.path, '/data?x=1')
    assert.equal(body.host, '127.0.0.1:' + target.port, 'Host 必须是目标主机，不是代理主机')
    assert.equal(body.auth, 'Bearer tok')
    assert.equal(seen.length, 1)
    assert.equal(seen[0].url, 'http://127.0.0.1:' + target.port + '/data?x=1', '发给 http 代理的是绝对 URI')
    assert.equal(seen[0].auth, 'Basic ' + Buffer.from('alice:s3cr3t').toString('base64'))
    // 模拟目标的另一端看不到代理密码
    assert.equal(body.auth.includes('s3cr3t'), false)
  } finally {
    await close(proxy)
    await close(target.server)
  }
})

test('http 代理拒绝认证：407 错误消息不含密码', async () => {
  const proxy = http.createServer((req, res) => {
    res.writeHead(407, { 'proxy-authenticate': 'Basic realm="x"' })
    res.end()
  })
  const proxyPort = await listen(proxy)
  try {
    const proxyConfig = { mode: 'http', host: '127.0.0.1', port: proxyPort, username: 'alice' }
    const doFetch = createProxiedFetch(proxyConfig, 's3cr3t')
    await assert.rejects(() => doFetch('http://127.0.0.1:9/x'), (error) => {
      assert.equal(String(error.message).includes('s3cr3t'), false, '错误消息不能带出密码：' + error.message)
      return true
    })
  } finally {
    await close(proxy)
  }
})

/** 一个够用的 SOCKS5 服务端（支持无认证 / 用户名密码），把 CONNECT 转到目标。 */
function startSocks5({ username = '', password = '' } = {}) {
  const clients = new Set()
  const server = net.createServer((client) => {
    clients.add(client)
    client.on('close', () => clients.delete(client))
    let stage = 'greeting'
    let buffer = Buffer.alloc(0)
    client.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      for (;;) {
        if (stage === 'greeting') {
          if (buffer.length < 2) return
          const methods = [...buffer.subarray(2, 2 + buffer[1])]
          buffer = buffer.subarray(2 + buffer[1])
          if (username) {
            if (!methods.includes(0x02)) { client.end(Buffer.from([0x05, 0xff])); return }
            client.write(Buffer.from([0x05, 0x02]))
            stage = 'auth'
          } else {
            if (!methods.includes(0x00)) { client.end(Buffer.from([0x05, 0xff])); return }
            client.write(Buffer.from([0x05, 0x00]))
            stage = 'request'
          }
          continue
        }
        if (stage === 'auth') {
          if (buffer.length < 2) return
          const ulen = buffer[1]
          if (buffer.length < 2 + ulen + 1) return
          const user = buffer.subarray(2, 2 + ulen).toString()
          const plen = buffer[2 + ulen]
          if (buffer.length < 3 + ulen + plen) return
          const pass = buffer.subarray(3 + ulen, 3 + ulen + plen).toString()
          buffer = buffer.subarray(3 + ulen + plen)
          if (user !== username || pass !== password) { client.end(Buffer.from([0x01, 0x01])); return }
          client.write(Buffer.from([0x01, 0x00]))
          stage = 'request'
          continue
        }
        if (stage === 'request') {
          if (buffer.length < 5) return
          const atyp = buffer[3]
          let host
          let offset
          if (atyp === 0x01) {
            host = [...buffer.subarray(4, 8)].join('.')
            offset = 8
          } else if (atyp === 0x03) {
            const len = buffer[4]
            host = buffer.subarray(5, 5 + len).toString()
            offset = 5 + len
          } else { client.end(); return }
          if (buffer.length < offset + 2) return
          const port = buffer.readUInt16BE(offset)
          buffer = buffer.subarray(offset + 2)
          stage = 'piping'
          const upstream = net.connect(port, host, () => {
            client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]))
            if (buffer.length) upstream.write(buffer)
            buffer = Buffer.alloc(0)
            upstream.pipe(client)
            client.pipe(upstream)
          })
          upstream.on('error', () => { try { client.end() } catch {} })
          client.on('error', () => {})
          return
        }
        return
      }
    })
    client.on('error', () => {})
  })
  return listen(server).then((port) => ({
    server,
    port,
    async close() {
      for (const client of clients) { try { client.destroy() } catch {} }
      await close(server)
    },
  }))
}

test('socks5 代理 → http 目标（含用户名密码认证）：握手走 RFC 1928/1929', async () => {
  const target = await startTarget()
  const socks = await startSocks5({ username: 'alice', password: 's3cr3t' })
  try {
    const proxyConfig = normalizeProxyConfig({ mode: 'socks5', host: '127.0.0.1', port: socks.port, username: 'alice' }).proxy
    const doFetch = createProxiedFetch(proxyConfig, 's3cr3t')
    const res = await doFetch('http://127.0.0.1:' + target.port + '/socks')
    assert.equal(res.ok, true)
    const body = await res.json()
    assert.equal(body.path, '/socks')
    assert.equal(body.host, '127.0.0.1:' + target.port)
    assert.equal(body.method, 'GET')
  } finally {
    await socks.close()
    await close(target.server)
  }
})

test('socks5 密码不对：明确报认证失败，消息不带密码', async () => {
  const target = await startTarget()
  const socks = await startSocks5({ username: 'alice', password: 'right' })
  try {
    const proxyConfig = { mode: 'socks5', host: '127.0.0.1', port: socks.port, username: 'alice' }
    const doFetch = createProxiedFetch(proxyConfig, 'wrongpass')
    await assert.rejects(() => doFetch('http://127.0.0.1:' + target.port + '/'), (error) => {
      assert.match(error.message, /代理连接失败/)
      assert.match(error.message, /用户名或密码不对/)
      assert.equal(error.message.includes('wrongpass'), false)
      return true
    })
  } finally {
    await socks.close()
    await close(target.server)
  }
})

test('https 目标经 http 代理：CONNECT 隧道 + TLS 到目标', async (t) => {
  let dir
  try {
    dir = tempDir('superagent-proxy-tls-')
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
      '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem')],
      { stdio: 'ignore' })
  } catch {
    t.skip('本机没有 openssl，跳过 TLS 隧道用例')
    return
  }
  const key = readFileSync(join(dir, 'key.pem'))
  const cert = readFileSync(join(dir, 'cert.pem'))
  const targetServer = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ path: req.url }))
  })
  const targetPort = await listen(targetServer)
  await new Promise((resolve) => targetServer.close(resolve))
  const httpsTarget = (await import('node:https')).createServer({ key, cert }, (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ path: req.url, enc: 'tls' }))
  })
  const httpsPort = await listen(httpsTarget)

  const connects = []
  const proxy = http.createServer()
  proxy.on('connect', (req, clientSocket, head) => {
    connects.push(req.url)
    const [host, port] = req.url.split(':')
    const upstream = net.connect(Number(port), host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head && head.length) upstream.write(head)
      upstream.pipe(clientSocket)
      clientSocket.pipe(upstream)
    })
    upstream.on('error', () => clientSocket.end())
    clientSocket.on('error', () => {})
  })
  const proxyPort = await listen(proxy)
  try {
    const proxyConfig = normalizeProxyConfig({ mode: 'http', host: '127.0.0.1', port: proxyPort }).proxy
    const doFetch = createProxiedFetch(proxyConfig, '', { ca: cert })
    const res = await doFetch('https://127.0.0.1:' + httpsPort + '/secure')
    assert.equal(res.ok, true)
    const body = await res.json()
    assert.equal(body.enc, 'tls')
    assert.equal(body.path, '/secure')
    assert.deepEqual(connects, ['127.0.0.1:' + httpsPort], 'https 目标必须先 CONNECT 隧道')
  } finally {
    await close(proxy)
    await close(httpsTarget)
  }
})

test('socks5 代理 → https 目标：SOCKS5 隧道 + TLS 到目标', async (t) => {
  let dir
  try {
    dir = tempDir('superagent-proxy-socks-tls-')
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
      '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem')],
      { stdio: 'ignore' })
  } catch {
    t.skip('本机没有 openssl，跳过 SOCKS5→HTTPS 用例')
    return
  }
  const key = readFileSync(join(dir, 'key.pem'))
  const cert = readFileSync(join(dir, 'cert.pem'))
  const httpsTarget = (await import('node:https')).createServer({ key, cert }, (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ path: req.url, enc: 'tls' }))
  })
  const httpsPort = await listen(httpsTarget)
  const socks = await startSocks5()
  try {
    const proxyConfig = normalizeProxyConfig({ mode: 'socks5', host: '127.0.0.1', port: socks.port }).proxy
    const doFetch = createProxiedFetch(proxyConfig, '', { ca: cert })
    const res = await doFetch('https://127.0.0.1:' + httpsPort + '/socks-secure')
    assert.equal(res.ok, true)
    const body = await res.json()
    assert.equal(body.enc, 'tls')
    assert.equal(body.path, '/socks-secure')
  } finally {
    await socks.close()
    await close(httpsTarget)
  }
})

test('https 目标为 IP：按目标 IP 校验证书（IP SAN 通过，localhost 证书拒绝）', async (t) => {
  let dir
  try {
    dir = tempDir('superagent-proxy-ip-tls-')
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
      '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1',
      '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem')], { stdio: 'ignore' })
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
      '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost',
      '-keyout', join(dir, 'key2.pem'), '-out', join(dir, 'cert2.pem')], { stdio: 'ignore' })
  } catch {
    t.skip('本机没有 openssl（或不支持 -addext），跳过 IP 证书用例')
    return
  }
  const key = readFileSync(join(dir, 'key.pem'))
  const cert = readFileSync(join(dir, 'cert.pem'))
  const key2 = readFileSync(join(dir, 'key2.pem'))
  const cert2 = readFileSync(join(dir, 'cert2.pem'))
  const { createServer } = await import('node:https')
  const goodServer = createServer({ key, cert }, (req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true })) })
  const badServer = createServer({ key: key2, cert: cert2 }, (req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true })) })
  const goodPort = await listen(goodServer)
  const badPort = await listen(badServer)
  const proxy = http.createServer()
  proxy.on('connect', (req, clientSocket, head) => {
    const [host, port] = req.url.split(':')
    const upstream = net.connect(Number(port), host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head && head.length) upstream.write(head)
      upstream.pipe(clientSocket)
      clientSocket.pipe(upstream)
    })
    upstream.on('error', () => clientSocket.end())
    clientSocket.on('error', () => {})
  })
  const proxyPort = await listen(proxy)
  try {
    const proxyConfig = normalizeProxyConfig({ mode: 'http', host: '127.0.0.1', port: proxyPort }).proxy
    const good = await createProxiedFetch(proxyConfig, '', { ca: cert })('https://127.0.0.1:' + goodPort + '/ip', { signal: AbortSignal.timeout(5000) })
    assert.equal(good.ok, true, '带 IP:127.0.0.1 SAN 的证书应通过校验')
    await assert.rejects(
      () => createProxiedFetch(proxyConfig, '', { ca: cert2 })('https://127.0.0.1:' + badPort + '/ip', { signal: AbortSignal.timeout(5000) }),
      (error) => {
        const message = String(error && error.message)
        assert.ok(/127\.0\.0\.1|IP:/.test(message), '应按目标 IP 校验证书：' + message)
        assert.equal(message.includes('Host: localhost'), false, '错误里的校验证书主机不能是 localhost：' + message)
        return true
      },
    )
  } finally {
    await close(proxy)
    await close(goodServer)
    await close(badServer)
  }
})

test('无代理时 createProxiedFetch 退回全局 fetch；非 http(s) 目标明确拒绝', async () => {
  const fallback = createProxiedFetch(null, '')
  assert.equal(typeof fallback, 'function')
  const proxyConfig = { mode: 'http', host: '127.0.0.1', port: 1 }
  const doFetch = createProxiedFetch(proxyConfig, '')
  await assert.rejects(() => doFetch('file:///etc/passwd'), /只支持 http\/https 目标/)
})

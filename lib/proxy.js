/**
 * 出站代理 —— 让某条「主理鱼」走 HTTP / HTTPS / SOCKS5 代理去拉仓库（含内网实例）。
 *
 * 为什么要自己写一层：Node 的全局 `fetch` 不读 `HTTP_PROXY` 环境变量，
 * 更不认 `socks5://`；而仓库里唯一的外部依赖是两个 DSH 包，不能为了代理引入
 * undici / socks-proxy-agent。所以这里用 `node:http` / `node:https` / `node:tls` /
 * `node:net` 自实现「代理隧道 + fetch 兼容响应」，零依赖。
 *
 * 三种代理的实际走法：
 *   - `http` 代理：目标 http → 把绝对 URL 直接发给代理（标准正向代理）；
 *     目标 https → 先 `CONNECT host:443`，隧道成功后在隧道上 `tls.connect` 到目标；
 *   - `https` 代理：先 `tls.connect` 到代理本身，再在其上 `CONNECT` / 发绝对 URL；
 *   - `socks5`：`net.connect` → RFC 1928 握手（无认证或 RFC 1929 用户名/密码）→
 *     `CONNECT` 目标（域名交给代理解析，等价 `socks5h`）。
 *
 * 响应对象只实现调用方真正用到的那几个成员：
 *   `status` / `ok` / `statusText` / `headers.get()` / `text()` / `json()` /
 *   `arrayBuffer()` / `discard()` / `body`（Node 流）。
 * 任何网络失败都抛普通 Error（调用方已有 `catch` 把它收成结构化失败）。
 */
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import tls from 'node:tls'

export const PROXY_MODES = Object.freeze(['http', 'https', 'socks5'])

const DEFAULT_PORTS = { http: 8080, https: 443, socks5: 1080 }
const MODE_ALIASES = { '': '', none: '', off: '', http: 'http', https: 'https', socks5: 'socks5', 'socks5h': 'socks5', socks: 'socks5', 'socks5+h': 'socks5' }

const HOST_RE = /^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/

/** 去掉 scheme / 尾斜杠后的主机名（允许 IPv4、域名；方括号 IPv6 原样去括号）。 */
function cleanHost(raw) {
  const value = String(raw ?? '').trim().toLowerCase().replace(/\/+$/, '')
  if (!value) return ''
  if (value.startsWith('[') && value.endsWith(']')) return value.slice(1, -1)
  return value
}

function hostLooksValid(host) {
  if (!host || host.length > 253) return false
  if (net.isIP(host)) return true
  if (/[\s/\\?#@:]/.test(host)) return false
  if (host.includes('..')) return false
  return HOST_RE.test(host)
}

/**
 * 归一 / 校验代理配置。
 *
 * 入参可以是对象 `{ mode, host, port, username, password }`；
 * 也接受 `host` 里带端口（`127.0.0.1:7890`）。`mode` 为空 / 'none' / 'off' 表示不用代理，
 * 返回 `{ ok: true, proxy: null }`。`password` 不进入返回值（它由调用方单独存 secrets）。
 *
 * 端口：缺省时按协议给默认值（http 8080 / https 443 / socks5 1080）；
 * 给了必须是 1–65535 的整数。
 */
export function normalizeProxyConfig(input) {
  if (input === null || input === undefined) return { ok: true, proxy: null }
  if (typeof input !== 'object' || Array.isArray(input)) return { ok: false, error: '代理配置格式不对' }
  const rawMode = String(input.mode ?? '').trim().toLowerCase()
  const mode = Object.prototype.hasOwnProperty.call(MODE_ALIASES, rawMode) ? MODE_ALIASES[rawMode] : null
  if (mode === null) return { ok: false, error: '代理模式只支持 http、https 或 socks5' }
  if (mode === '') return { ok: true, proxy: null }
  let host = cleanHost(input.host)
  let port = input.port
  // host 里带了端口（host:port），拆开来
  if (host && /^\[[^\]]+\]$/.test(String(input.host || '').trim())) host = cleanHost(input.host)
  if (host && !net.isIP(host) && host.includes(':')) {
    const idx = host.lastIndexOf(':')
    const maybePort = host.slice(idx + 1)
    if (/^\d{1,5}$/.test(maybePort)) {
      host = host.slice(0, idx)
      if (port === undefined || port === null || String(port).trim() === '') port = maybePort
    }
  }
  if (!host) return { ok: false, error: '代理主机不能为空' }
  if (host.includes('://')) return { ok: false, error: '代理主机只写主机名，不要带 http:// 这样的前缀' }
  if (!hostLooksValid(host)) return { ok: false, error: '代理主机不合法（只写主机名或 IP）' }
  const portText = port === undefined || port === null ? '' : String(port).trim()
  let portNumber
  if (portText === '') portNumber = DEFAULT_PORTS[mode]
  else {
    if (!/^\d{1,5}$/.test(portText)) return { ok: false, error: '代理端口必须是 1–65535 的数字' }
    portNumber = Number(portText)
    if (!(portNumber >= 1 && portNumber <= 65535)) return { ok: false, error: '代理端口必须是 1–65535 的数字' }
  }
  const username = input.username === undefined || input.username === null ? '' : String(input.username)
  if (/[\r\n]/.test(username)) return { ok: false, error: '代理用户名不能包含换行' }
  return { ok: true, proxy: { mode, host, port: portNumber, ...(username ? { username } : {}) } }
}

/** 代理 URL（http/https/socks5h），凭据做百分号编码。用于给 `gh` / 环境变量。 */
export function proxyUrl(proxy, password = '') {
  if (!proxy) return ''
  const scheme = proxy.mode === 'socks5' ? 'socks5h' : proxy.mode
  const userinfo = proxy.username
    ? encodeURIComponent(proxy.username) + (password ? ':' + encodeURIComponent(String(password)) : '') + '@'
    : ''
  return scheme + '://' + userinfo + proxy.host + ':' + proxy.port
}

/**
 * 合成带代理环境变量的 env（给 `gh` CLI 这类子进程用）。
 *
 * 两边大小写都设：Go 的 `httpproxy` 与 Node 都认 `HTTPS_PROXY`，但一些工具只读小写。
 * `NO_PROXY` 不动（由调用方决定）；没配代理时原样返回 baseEnv 的浅拷贝。
 */
export function proxyEnv(proxy, password = '', baseEnv = process.env) {
  const env = { ...(baseEnv || {}) }
  if (!proxy) return env
  const url = proxyUrl(proxy, password)
  env.HTTP_PROXY = url
  env.HTTPS_PROXY = url
  env.ALL_PROXY = url
  env.http_proxy = url
  env.https_proxy = url
  env.all_proxy = url
  // 兜底：gh/go 有时会用这套名字读 socks 代理
  if (proxy.mode === 'socks5') env.SOCKS_PROXY = url
  return env
}

/** /state 与面板用的摘要：绝不回显密码，只回「有没有密码」。 */
export function proxySummary(proxy, hasPassword = false) {
  if (!proxy) return null
  return {
    mode: proxy.mode,
    host: proxy.host,
    port: proxy.port,
    username: proxy.username || '',
    hasPassword: Boolean(hasPassword),
  }
}

/** 给错误消息加限定：不要把密码或整串 URL 带出来。 */
function proxyLabel(proxy) {
  return proxy.mode + '://' + proxy.host + ':' + proxy.port
}

function basicAuth(username, password) {
  return 'Basic ' + Buffer.from(String(username || '') + ':' + String(password || ''), 'utf8').toString('base64')
}

function abortError() {
  const error = new Error('aborted')
  error.name = 'AbortError'
  return error
}

/** 把 signal 接到一个销毁函数上；返回解除函数。 */
function wireAbort(signal, destroy) {
  if (!signal) return () => {}
  if (signal.aborted) {
    destroy(abortError())
    return () => {}
  }
  const onAbort = () => destroy(abortError())
  signal.addEventListener('abort', onAbort, { once: true })
  return () => signal.removeEventListener('abort', onAbort)
}

/** 在 socket 上发完一块数据再继续（小握手包，直接 write 即可，等 flush 不是必须）。 */
function writeAll(socket, buffer) {
  return new Promise((resolve, reject) => {
    socket.write(buffer, (error) => (error ? reject(error) : resolve()))
  })
}

/**
 * 精确读 n 字节（SOCKS 握手响应很短，但 TCP 可能分片到达）。
 *
 * 用 `readable` + `read()` 而不是 `data` 事件：`data` 监听会把 socket 切到流动模式，
 * 摘掉监听后后续到达的字节会被丢弃（多包到达 + 第二次读就会卡死）。`read()` 是拉模式，
 * 读剩下的字节留在 socket 缓冲里，交还给 http.request / tls.connect 时不会被吞。
 */
function readExactly(socket, n, signal) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    const cleanup = () => {
      socket.removeListener('readable', onReadable)
      socket.removeListener('error', onError)
      socket.removeListener('close', onClose)
      unwireAbort()
    }
    let unwireAbort = () => {}
    const onError = (error) => { cleanup(); reject(error) }
    const onClose = () => { cleanup(); reject(new Error('代理连接被关闭')) }
    const pull = () => {
      const chunk = socket.read()
      if (chunk) {
        chunks.push(chunk)
        total += chunk.length
        if (total < n) return
        cleanup()
        const all = Buffer.concat(chunks)
        if (total > n) socket.unshift(all.subarray(n))
        resolve(all.subarray(0, n))
        return
      }
      if (socket.readableEnded) onClose()
    }
    const onReadable = () => { pull() }
    socket.on('readable', onReadable)
    socket.on('error', onError)
    socket.on('close', onClose)
    if (signal) {
      const onAbort = () => { cleanup(); reject(abortError()) }
      signal.addEventListener('abort', onAbort, { once: true })
      unwireAbort = () => signal.removeEventListener('abort', onAbort)
      if (signal.aborted) onAbort()
    }
    pull()
  })
}

function connectSocket(options, signal) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(options)
    const unwire = wireAbort(signal, (error) => socket.destroy(error))
    const onError = (error) => { unwire(); reject(error) }
    socket.once('error', onError)
    socket.once('connect', () => {
      socket.removeListener('error', onError)
      unwire()
      resolve(socket)
    })
  })
}

function tlsWrap(socket, servername, signal, ca) {
  return new Promise((resolve, reject) => {
    const options = {
      socket,
      // 证书身份必须按目标主机校验：只给 socket 不给 host 时 Node 会回落到 localhost，
      // 于是任意 IP 目标只接受 localhost 证书、却拒绝带正确 IP SAN 的证书（PR #229 复核 High）。
      ...(servername ? { host: servername } : {}),
      ...(servername && net.isIP(servername) ? {} : { servername }),
    }
    if (ca) options.ca = ca
    const tlsSocket = tls.connect(options, () => {
      socket.removeListener('error', onError)
      resolve(tlsSocket)
    })
    const onError = (error) => {
      try { tlsSocket.destroy(error) } catch {}
      reject(error)
    }
    tlsSocket.once('error', onError)
    wireAbort(signal, (error) => tlsSocket.destroy(error))
  })
}

/** 解析 `CONNECT host:port` 的响应头（以 `\r\n\r\n` 结束）。 */
function readHttpHead(socket, signal) {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0)
    const cleanup = () => {
      socket.removeListener('readable', onReadable)
      socket.removeListener('error', onError)
      socket.removeListener('close', onClose)
      unwireAbort()
    }
    let unwireAbort = () => {}
    const onError = (error) => { cleanup(); reject(error) }
    const onClose = () => { cleanup(); reject(new Error('代理连接被关闭')) }
    const pull = () => {
      for (;;) {
        const chunk = socket.read()
        if (!chunk) break
        buffer = Buffer.concat([buffer, chunk])
        const end = buffer.indexOf('\r\n\r\n')
        if (end < 0) {
          if (buffer.length > 64 * 1024) { cleanup(); reject(new Error('代理响应头过长')); return }
          continue
        }
        const head = buffer.subarray(0, end).toString('latin1')
        const rest = buffer.subarray(end + 4)
        cleanup()
        if (rest.length > 0) socket.unshift(rest)
        resolve(head)
        return
      }
      if (socket.readableEnded && buffer.length === 0) onClose()
    }
    const onReadable = () => { pull() }
    socket.on('readable', onReadable)
    socket.on('error', onError)
    socket.on('close', onClose)
    if (signal) {
      const onAbort = () => { cleanup(); reject(abortError()) }
      signal.addEventListener('abort', onAbort, { once: true })
      unwireAbort = () => signal.removeEventListener('abort', onAbort)
      if (signal.aborted) onAbort()
    }
    pull()
  })
}

/**
 * 向 HTTP/HTTPS 代理发 CONNECT，拿到一条直通目标的 socket。
 * 代理本身是 https 时先 TLS 到代理（servername=代理主机）。
 */
async function openHttpTunnel(proxy, password, targetHost, targetPort, signal, ca) {
  let socket = await connectSocket({ host: proxy.host, port: proxy.port }, signal)
  try {
    if (proxy.mode === 'https') {
      socket = await tlsWrap(socket, proxy.host, signal, ca)
    }
    const authority = (targetHost.includes(':') && !targetHost.startsWith('[')) ? '[' + targetHost + ']:' + targetPort : targetHost + ':' + targetPort
    const lines = [
      'CONNECT ' + authority + ' HTTP/1.1',
      'Host: ' + authority,
    ]
    if (proxy.username) lines.push('Proxy-Authorization: ' + basicAuth(proxy.username, password))
    lines.push('', '')
    await writeAll(socket, Buffer.from(lines.join('\r\n'), 'latin1'))
    const head = await readHttpHead(socket, signal)
    const statusLine = head.split('\r\n')[0] || ''
    const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(statusLine)
    const status = match ? Number(match[1]) : 0
    if (status < 200 || status >= 300) {
      try { socket.destroy() } catch {}
      const reason = status === 407 ? '代理需要认证（用户名或密码不对）' : '代理拒绝了隧道（HTTP ' + (status || '?') + '）'
      throw new Error(reason)
    }
    return socket
  } catch (error) {
    try { socket.destroy() } catch {}
    if (error && error.name === 'AbortError') throw error
    throw new Error('代理连接失败（' + proxyLabel(proxy) + '）：' + String((error && error.message) || error))
  }
}

/** SOCKS5 握手 + CONNECT，返回直通目标的 socket（域名交给代理做 DNS 解析）。 */
async function openSocks5Tunnel(proxy, password, targetHost, targetPort, signal) {
  let socket
  try {
    socket = await connectSocket({ host: proxy.host, port: proxy.port }, signal)
  } catch (error) {
    if (error && error.name === 'AbortError') throw error
    throw new Error('代理连接失败（' + proxyLabel(proxy) + '）：' + String((error && error.message) || error))
  }
  try {
    const withAuth = Boolean(proxy.username)
    const greeting = Buffer.from(withAuth ? [0x05, 0x02, 0x00, 0x02] : [0x05, 0x01, 0x00])
    await writeAll(socket, greeting)
    const [version, method] = await readExactly(socket, 2, signal)
    if (version !== 0x05) throw new Error('这不是 SOCKS5 代理')
    if (method === 0xff) throw new Error(withAuth ? 'SOCKS5 代理不接受提供的认证方式' : 'SOCKS5 代理要求用户名密码认证')
    if (method === 0x02) {
      if (!withAuth) throw new Error('SOCKS5 代理要求用户名密码认证')
      const user = Buffer.from(proxy.username, 'utf8')
      const pass = Buffer.from(String(password || ''), 'utf8')
      // RFC 1929 的 UNAME/PASSWD 长度都是单字节，超长直接说清楚（截断会认证失败得莫名其妙）
      if (user.length > 255) throw new Error('SOCKS5 用户名过长（最多 255 字节）')
      if (pass.length > 255) throw new Error('SOCKS5 密码过长（最多 255 字节）')
      const packet = Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass])
      await writeAll(socket, packet)
      const [, status] = await readExactly(socket, 2, signal)
      if (status !== 0x00) throw new Error('SOCKS5 用户名或密码不对')
    } else if (method !== 0x00) {
      throw new Error('SOCKS5 代理要求不支持的认证方式')
    }
    // CONNECT 请求：ATYP domain（域名交给代理解析）/ IPv4 / IPv6
    let address
    let atyp
    if (net.isIPv4(targetHost)) {
      atyp = 0x01
      address = Buffer.from(targetHost.split('.').map((part) => Number(part)))
    } else if (net.isIPv6(targetHost)) {
      atyp = 0x04
      address = Buffer.from(ipv6Bytes(targetHost))
    } else {
      atyp = 0x03
      const hostBytes = Buffer.from(targetHost, 'utf8')
      address = Buffer.concat([Buffer.from([hostBytes.length]), hostBytes])
    }
    const portBytes = Buffer.alloc(2)
    portBytes.writeUInt16BE(targetPort, 0)
    const request = Buffer.concat([Buffer.from([0x05, 0x01, 0x00, atyp]), address, portBytes])
    await writeAll(socket, request)
    const head = await readExactly(socket, 4, signal)
    if (head[0] !== 0x05) throw new Error('SOCKS5 代理响应格式不对')
    if (head[1] !== 0x00) {
      const reasons = {
        0x01: '一般失败', 0x02: '规则不允许', 0x03: '网络不可达', 0x04: '主机不可达',
        0x05: '连接被拒', 0x06: 'TTL 过期', 0x07: '命令不支持', 0x08: '地址类型不支持',
      }
      throw new Error('SOCKS5 代理无法连接目标（' + (reasons[head[1]] || ('错误 ' + head[1])) + '）')
    }
    // 读掉绑定地址 + 端口
    const skip = head[3] === 0x01 ? 4 + 2 : head[3] === 0x04 ? 16 + 2 : (() => { return 0 })()
    if (head[3] === 0x03) {
      const len = await readExactly(socket, 1, signal)
      await readExactly(socket, len[0] + 2, signal)
    } else if (skip > 0) {
      await readExactly(socket, skip, signal)
    }
    return socket
  } catch (error) {
    try { socket.destroy() } catch {}
    if (error && error.name === 'AbortError') throw error
    throw new Error('代理连接失败（' + proxyLabel(proxy) + '）：' + String((error && error.message) || error))
  }
}

function ipv6Bytes(address) {
  const out = []
  const [left, right] = address.split('::')
  const expand = (part) => (part ? part.split(':') : [])
  let groups = expand(left)
  const tail = expand(right)
  if (right !== undefined) {
    const fill = 8 - groups.length - tail.length
    groups = groups.concat(new Array(Math.max(0, fill)).fill('0'), tail)
  }
  for (const group of groups) {
    const value = parseInt(group || '0', 16)
    out.push((value >> 8) & 0xff, value & 0xff)
  }
  return out
}

/** 把 node:http 的 IncomingMessage 包装成 fetch 风格的响应对象。 */
function wrapResponse(res, maxBytes, onDiscard) {
  const headerMap = new Map()
  for (const [key, value] of Object.entries(res.headers || {})) {
    headerMap.set(key.toLowerCase(), Array.isArray(value) ? value.join(', ') : String(value))
  }
  let bodyRead = false
  let bodyPromise = null
  const readBody = () => {
    if (bodyPromise) return bodyPromise
    bodyPromise = new Promise((resolve, reject) => {
      const chunks = []
      let total = 0
      const limit = Number(maxBytes) > 0 ? Number(maxBytes) : 0
      res.on('data', (chunk) => {
        total += chunk.length
        if (limit > 0 && total > limit) {
          const error = new Error('响应超过大小上限')
          error.code = 'IMAGE_TOO_LARGE'
          try { res.destroy() } catch {}
          reject(error)
          return
        }
        chunks.push(chunk)
      })
      res.on('end', () => resolve(Buffer.concat(chunks)))
      res.on('error', reject)
      res.on('aborted', () => reject(new Error('响应被中断')))
    })
    return bodyPromise
  }
  const response = {
    status: Number(res.statusCode) || 0,
    statusText: res.statusMessage || '',
    ok: Number(res.statusCode) >= 200 && Number(res.statusCode) < 300,
    headers: { get: (name) => headerMap.has(String(name).toLowerCase()) ? headerMap.get(String(name).toLowerCase()) : null },
    body: res,
    discard() {
      try { res.resume() } catch {}
      if (typeof onDiscard === 'function') onDiscard()
    },
    arrayBuffer() {
      bodyRead = true
      return readBody()
    },
    async text() {
      bodyRead = true
      return (await readBody()).toString('utf8')
    },
    async json() {
      bodyRead = true
      const text = (await readBody()).toString('utf8')
      return text ? JSON.parse(text) : null
    },
  }
  return response
}

/**
 * 造一个走代理的 fetch 兼容函数。
 *
 * @param {object} proxy   normalizeProxyConfig 返回的 proxy
 * @param {string} password 代理密码（存 secrets）
 * @param {object} [options] { ca } —— 自定义 CA（测试或私有 CA）
 * @returns {(url: string, init?: object) => Promise<object>}
 */
export function createProxiedFetch(proxy, password = '', options = {}) {
  if (!proxy) return (...args) => globalThis.fetch(...args)
  const ca = options.ca
  return async function proxiedFetch(url, init = {}) {
    const target = new URL(String(url))
    const targetProtocol = target.protocol
    if (targetProtocol !== 'http:' && targetProtocol !== 'https:') {
      throw new Error('代理只支持 http/https 目标：' + targetProtocol)
    }
    const targetHost = target.hostname
    const targetPort = Number(target.port) || (targetProtocol === 'https:' ? 443 : 80)
    const signal = init.signal
    const method = String(init.method || 'GET').toUpperCase()
    const headers = { ...(init.headers || {}) }
    const body = init.body
    const maxBytes = init.maxBytes
    const isHttps = targetProtocol === 'https:'
    let socket
    let requestOptions
    let requestModule
    let directToProxy = false

    if (proxy.mode === 'socks5') {
      socket = await openSocks5Tunnel(proxy, password, targetHost, targetPort, signal)
      if (isHttps) {
        socket = await tlsWrap(socket, targetHost, signal, ca)
        requestModule = https
      } else {
        requestModule = http
      }
      requestOptions = {
        host: targetHost,
        port: targetPort,
        path: (target.pathname || '/') + (target.search || ''),
        method,
        headers: { host: target.host, ...headers },
        agent: socketAgent(socket, requestModule),
        ...(isHttps && !net.isIP(targetHost) ? { servername: targetHost } : {}),
      }
    } else if (!isHttps) {
      directToProxy = true
      // http 目标 + http(s) 代理：绝对 URI 直接发给代理
      // 一包 headers 给两种代理共用：Host 必须写目标主机，不是代理主机
      const proxyHeaders = { host: target.host, ...headers }
      if (proxy.username) proxyHeaders['Proxy-Authorization'] = basicAuth(proxy.username, password)
      requestModule = proxy.mode === 'https' ? https : http
      requestOptions = { host: proxy.host, port: proxy.port, method, headers: proxyHeaders, path: target.toString() }
      if (ca) requestOptions.ca = ca
    } else {
      // https 目标：CONNECT 隧道后再 TLS 到目标
      socket = await openHttpTunnel(proxy, password, targetHost, targetPort, signal, ca)
      const tlsSocket = await tlsWrap(socket, targetHost, signal, ca)
      socket = tlsSocket
      requestModule = https
      requestOptions = {
        host: targetHost,
        port: targetPort,
        path: (target.pathname || '/') + (target.search || ''),
        method,
        headers: { host: target.host, ...headers },
        agent: socketAgent(tlsSocket, requestModule),
        ...(!net.isIP(targetHost) ? { servername: targetHost } : {}),
      }
    }

    return new Promise((resolve, reject) => {
      let settled = false
      let req
      const fail = (error) => {
        if (settled) return
        settled = true
        unwire()
        reject(wrapError(error))
      }
      const unwire = wireAbort(signal, (error) => {
        try { if (req) req.destroy(error) } catch {}
        try { if (socket) socket.destroy(error) } catch {}
        fail(error)
      })
      req = requestModule.request(requestOptions, (res) => {
        if (settled) { try { res.resume() } catch {}; return }
        settled = true
        unwire()
        // 407 是代理自己的认证失败：直接报得像回事，而不是让调用方看到一个莫名的 407 响应体。
        if (Number(res.statusCode) === 407 && directToProxy) {
          try { res.resume() } catch {}
          reject(new Error('代理需要认证（用户名或密码不对）'))
          return
        }
        resolve(wrapResponse(res, maxBytes))
      })
      req.on('error', (error) => fail(error))
      if (signal) {
        if (signal.aborted) { fail(abortError()); return }
      }
      if (body !== undefined && body !== null) req.write(body)
      req.end()
    })
  }
}

/**
 * 把已经握好手的 socket 交给 node:http(s).request：子类 Agent 的 createConnection
 * 直接返回它，不再让 http 自己建连接（也不走代理）。注意 `agent:false` 会忽略
 * `createConnection` 选项，所以必须用 Agent 子类。
 */
function socketAgent(socket, requestModule) {
  const Base = requestModule === https ? https.Agent : http.Agent
  class FixedSocketAgent extends Base {
    createConnection() { return socket }
  }
  return new FixedSocketAgent({ keepAlive: false, maxSockets: 1 })
}

function wrapError(error) {
  if (error && error.name === 'AbortError') return error
  if (error && error.code === 'IMAGE_TOO_LARGE') return error
  const message = String((error && error.message) || error)
  if (/^代理/.test(message)) return error
  return new Error('代理请求失败：' + message)
}

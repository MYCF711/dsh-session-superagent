/**
 * GitHub App 安装身份（issue 评论专用）。
 *
 * 只做三件事：用 App 私钥签 JWT、用 JWT 换指定仓库的短期 installation token、
 * 把 token 缓存在内存里并做提前刷新。评论/标签请求仍由调用方通过 gh 传输发出
 * （token 经 GH_TOKEN 注入），本模块不直接写评论。
 *
 * 安全边界（spec「凭据与安装令牌安全生命周期」）：
 * - 私钥只在服务端从本机文件读取；私钥内容、路径、JWT、安装令牌都不返回、不落盘、不进日志。
 * - 错误只给可操作的人话，绝不带路径 / JWT / token 片段。
 * - 缓存键 = 凭据世代（appId + installationId + 私钥路径 + 私钥指纹）+ 仓库：
 *   换私钥、换安装、换仓库都不会复用旧 token。
 * - 并发刷新合并：同一配置同一仓库同时只发一次换取请求。
 */
import { spawnSync } from 'node:child_process'
import { createHash, createSign } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { userInfo } from 'node:os'
import { isAbsolute } from 'node:path'

export const APP_DEFAULT_API_BASE = 'https://api.github.com'
/** 令牌到期前多久就刷新（GitHub 给的默认有效期是 1 小时）。 */
export const APP_TOKEN_REFRESH_WINDOW_MS = 60 * 1000
/** App JWT 有效期（官方要求 <= 10 分钟）：9 分钟，并回拨 60 秒容忍时钟偏差。 */
export const APP_JWT_TTL_SEC = 540
export const APP_JWT_SKEW_SEC = 60

export class GithubAppError extends Error {
  /**
   * @param {string} code 机器可读原因（测试与调用方按它分支）
   * @param {string} message 给用户看的一句话（不含路径/令牌）
   * @param {string} [hint] 下一步该做什么
   * @param {number} [status] 远端 HTTP 状态（0 = 没到远端）
   */
  constructor(code, message, hint = '', status = 0) {
    super(hint ? message + ' —— ' + hint : message)
    this.name = 'GithubAppError'
    this.code = code
    this.status = status
    this.hint = hint
  }
}

const digits = (value) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0
  ? String(value)
  : typeof value === 'string' && /^[0-9]{1,20}$/.test(value.trim()) ? value.trim() : null

/**
 * 归一化「设置 -> 凭证」里的 App 配置。只做形状校验；文件是否存在/可读由令牌换取时再报。
 *
 * @returns {{ ok: true, value: { appId: string, installationId: string, privateKeyPath: string, generation: string } } | { ok: false, error: string }}
 */
export function normalizeAppCredentials(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const appId = digits(input.appId)
  const installationId = digits(input.installationId)
  const privateKeyPath = typeof input.privateKeyPath === 'string' ? input.privateKeyPath.trim() : ''
  const missing = []
  if (!appId) missing.push('App ID')
  if (!installationId) missing.push('Installation ID')
  if (!privateKeyPath) missing.push('私钥文件路径')
  if (missing.length > 0) return { ok: false, error: '缺少 ' + missing.join('、') }
  if (!isAbsolute(privateKeyPath)) return { ok: false, error: '私钥文件路径必须是绝对路径' }
  return {
    ok: true,
    value: {
      appId,
      installationId,
      privateKeyPath,
      // 世代只由非秘密字段推导：私钥内容变化再叠加指纹（见 readKey）。
      generation: createHash('sha256')
        .update([appId, installationId, privateKeyPath].join('|'))
        .digest('hex').slice(0, 16),
    },
  }
}

/** 只回「配置到哪一步」—— 不含任何秘密，也不回路径本身。 */
export function describeAppCredentials(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const appId = Boolean(digits(input.appId))
  const installationId = Boolean(digits(input.installationId))
  const privateKeyPath = Boolean(typeof input.privateKeyPath === 'string' && input.privateKeyPath.trim())
  return {
    configured: appId && installationId && privateKeyPath,
    appId: appId ? 'configured' : 'missing',
    installationId: installationId ? 'configured' : 'missing',
    privateKeyPath: privateKeyPath ? 'configured' : 'missing',
    // 缺哪几项要能直接说出来（前端用它标红，不猜）
    missing: [
      ...(appId ? [] : ['App ID']),
      ...(installationId ? [] : ['Installation ID']),
      ...(privateKeyPath ? [] : ['私钥文件路径']),
    ],
  }
}

const b64url = (value) => Buffer.from(value).toString('base64url')

/** JWT 的 header/payload（单独导出，便于离线钉住声明形状）。 */
export function appJwtClaims(appId, now = Date.now()) {
  const iat = Math.floor(now / 1000)
  return {
    header: { alg: 'RS256', typ: 'JWT' },
    payload: { iat: iat - APP_JWT_SKEW_SEC, exp: iat + APP_JWT_TTL_SEC, iss: String(appId) },
  }
}

/**
 * 签 GitHub App JWT（RS256）。私钥格式不对时抛 app-private-key-invalid。
 * @param {{ appId: string, privateKey: string|Buffer, now?: number }} input
 */
export function signAppJwt({ appId, privateKey, now = Date.now() }) {
  if (!privateKey) throw new GithubAppError('app-private-key-invalid', 'GitHub App 私钥为空')
  const { header, payload } = appJwtClaims(appId, now)
  const data = b64url(JSON.stringify(header)) + '.' + b64url(JSON.stringify(payload))
  let signature
  try {
    signature = createSign('RSA-SHA256').update(data).sign(privateKey)
  } catch {
    // 具体错误里可能带 PEM 片段（Node 的 message 会带 openssl 输出），一个字都不往外抛。
    throw new GithubAppError('app-private-key-invalid', 'GitHub App 私钥无法用于签名',
      '确认「设置 → 凭证」里填的是 GitHub App 页面下载的 PEM 私钥文件')
  }
  return data + '.' + b64url(signature)
}

/**
 * 从 icacls 输出里取主体名（只取 principal:(perms) 里的 principal，跳过路径与权限串）。
 * 兼容 DOMAIN\\user / user / *S-1-5-… 三种写法；大小写由调用方归一。
 */
export function aclPrincipals(text) {
  const out = new Set()
  for (const match of String(text || '').matchAll(/([^\s:()]+\\[^\s:()]+|[^\s:()]+):\((?:[^)]*)\)/g)) {
    const principal = match[1]
    if (!principal || principal.includes(':')) continue
    out.add(principal.toLowerCase())
  }
  return [...out]
}

function currentPlatformUser() {
  try { return String(userInfo().username || '') } catch { return '' }
}

function defaultAclCheck(file) {
  try {
    const res = spawnSync('icacls', [file], { encoding: 'utf8', timeout: 15000 })
    return { ok: res.status === 0, text: String(res.stdout || res.stderr || '') }
  } catch (error) {
    return { ok: false, text: String((error && error.message) || error) }
  }
}

/**
 * 私钥权限检查：文件「读得到」不等于「该让谁都能读」。
 *
 * Unix：拒绝 group/world 的 rwx 位（0644/0666 在共享机器上等于泄露；可写还能换掉 App 身份）。
 * Windows：chmod 约等于无效，改查 icacls —— 只允许当前用户，出现其它主体就拒绝。
 * 与仓库既有做法一致（secrets.json 写 0600 + Windows icacls 收紧，见 hardenSecretsFile）。
 */
function assertKeyPermissions(file, info, options = {}) {
  const platform = options.platform || process.platform
  if (platform !== 'win32') {
    const raw = Number(info && info.mode)
    if (!Number.isFinite(raw)) return
    const mode = raw & 0o777
    if ((mode & 0o077) === 0) return
    throw new GithubAppError('app-private-key-too-open',
      'GitHub App 私钥权限过宽（当前 ' + mode.toString(8).padStart(3, '0') + '）',
      '执行 chmod 600 <私钥路径> 后重试；私钥等同该 App 的全量权限，不应让其他账户可读或可写')
  }
  const currentUser = String(options.currentUser || process.env.USERNAME || currentPlatformUser()).toLowerCase()
  const acl = typeof options.aclCheck === 'function' ? options.aclCheck(file) : defaultAclCheck(file)
  if (!acl || acl.ok !== true) {
    throw new GithubAppError('app-private-key-permissions-unverifiable', 'GitHub App 私钥 ACL 无法核验',
      '用管理员终端跑 icacls "<私钥路径>" 检查；只保留当前账户的访问权限后重试')
  }
  const principals = aclPrincipals(acl.text)
  const foreign = principals.filter((principal) => !currentUser
    || !(principal === currentUser || principal.endsWith('\\' + currentUser)))
  if (foreign.length > 0) {
    throw new GithubAppError('app-private-key-too-open',
      'GitHub App 私钥 ACL 允许其他账户访问（' + foreign.slice(0, 3).join('、') + '）',
      '管理员终端跑 icacls "<私钥路径>" /inheritance:r /grant:r "%USERNAME%:F" 后重试')
  }
}

/** 只读本地私钥；按 mtime+size 缓存，内容变了换指纹。 */
export function createKeyReader(options = {}) {
  const { readFile = readFileSync, stat = statSync } = options
  const cache = new Map()
  return function readKey(privateKeyPath) {
    let info
    try { info = stat(privateKeyPath) } catch {
      throw new GithubAppError('app-private-key-unreadable', 'GitHub App 私钥文件读不到',
        '去「设置 → 凭证」确认路径指向本机可读的私钥文件（改完再试）')
    }
    // 权限检查**不进缓存**：chmod 改过之后下一次调用必须重新判，不能拿旧结论。
    assertKeyPermissions(privateKeyPath, info, options)
    const cached = cache.get(privateKeyPath)
    if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached
    let pem
    try { pem = String(readFile(privateKeyPath, 'utf8')) } catch {
      throw new GithubAppError('app-private-key-unreadable', 'GitHub App 私钥文件读不到',
        '去「设置 → 凭证」确认路径指向本机可读的私钥文件（改完再试）')
    }
    if (!/-----BEGIN (?:RSA )?PRIVATE KEY-----/.test(pem) || !/-----END (?:RSA )?PRIVATE KEY-----/.test(pem)) {
      throw new GithubAppError('app-private-key-invalid', 'GitHub App 私钥文件格式不对',
        '需要 GitHub App 页面下载的 PEM 私钥（以 -----BEGIN RSA PRIVATE KEY----- 开头）')
    }
    const next = {
      pem,
      mtimeMs: info.mtimeMs,
      size: info.size,
      fingerprint: createHash('sha256').update(pem).digest('hex').slice(0, 16),
    }
    cache.set(privateKeyPath, next)
    return next
  }
}


function repoParts(repo) {
  const text = String(repo || '').trim()
  const match = text.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/)
  if (!match) return null
  return { owner: match[1], name: match[2], slug: match[1] + '/' + match[2] }
}

function httpError(status, bodyText) {
  const detail = (() => {
    try {
      const parsed = JSON.parse(String(bodyText || ''))
      return parsed && typeof parsed.message === 'string' ? parsed.message : ''
    } catch { return '' }
  })()
  if (status === 401) {
    return new GithubAppError('app-installation-unauthorized', 'GitHub App 认证被拒',
      'App ID / Installation ID / 私钥 三者不匹配，去「设置 → 凭证」核对后重试', status)
  }
  if (status === 403) {
    return new GithubAppError('app-installation-forbidden', '这个 App 安装没有目标仓库的 Issues 写权限',
      '在 GitHub App 的安装设置里把这个仓库加进授权仓库，并允许 Issues 读写', status)
  }
  if (status === 404) {
    return new GithubAppError('app-installation-not-found', '找不到这个 App 安装',
      'Installation ID 不对或 App 已被卸载，去「设置 → 凭证」核对', status)
  }
  if (status === 422) {
    return new GithubAppError('app-installation-forbidden', '目标仓库不在这个 App 安装的授权仓库里',
      '在 GitHub App 的安装设置里把这个仓库加进去', status)
  }
  if (status === 429) {
    return new GithubAppError('app-request-rate-limited', '换取 GitHub App 安装令牌被限流',
      '等一分钟再试；持续出现请检查是不是有别的进程在刷同一个 App', status)
  }
  return new GithubAppError('app-request-failed',
    'GitHub 拒绝了 App 安装令牌请求（HTTP ' + String(status || '?') + '）',
    detail ? '远端说明：' + detail.slice(0, 160) : '稍后重试；持续出现请检查网络代理', status)
}

/**
 * 创建安装令牌提供者。
 *
 * @param {{
 *   credentials: () => ({ appId: string, installationId: string, privateKeyPath: string } | null),
 *   fetchImpl?: Function, apiBase?: string, now?: () => number,
 *   readKey?: (path: string) => { pem: string, fingerprint: string },
 *   userAgent?: string,
 * }} options
 */
export function createAppTokenProvider(options = {}) {
  const credentialsOf = typeof options.credentials === 'function' ? options.credentials : () => null
  // 测试注入优先；否则**调用时**再取 globalThis.fetch（单测在 import 之后才换 stub 也能生效）。
  const injectedFetch = typeof options.fetchImpl === 'function' ? options.fetchImpl : null
  const apiBase = String(options.apiBase || APP_DEFAULT_API_BASE).replace(/\/+$/, '')
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const readKey = typeof options.readKey === 'function' ? options.readKey : createKeyReader()
  const userAgent = String(options.userAgent || 'dsh-session-superagent')

  // cacheKey -> { token, expiresAt, generation, repo }
  const cache = new Map()
  // cacheKey -> Promise（并发刷新合并）
  const inflight = new Map()
  // cachePrefix -> { login, id } | null（App 机器人账号，best-effort）
  const botCache = new Map()
  // cachePrefix -> { slug, name } | null（GET /app，私钥 JWT 身份；用于推导 <slug>[bot]）
  const metaCache = new Map()

  function currentConfig() {
    const normalized = normalizeAppCredentials(credentialsOf())
    if (!normalized.ok) {
      throw new GithubAppError('app-credentials-incomplete', 'GitHub App 凭据不完整',
        '「设置 → 凭证」里缺 ' + normalized.error + '，补齐后再试')
    }
    const key = readKey(normalized.value.privateKeyPath)
    // 私钥内容变了也要换缓存：把指纹并进缓存键，而不是保留旧 token。
    return { ...normalized.value, key, cachePrefix: normalized.value.generation + ':' + key.fingerprint }
  }

  async function request(url, init) {
    const fetchImpl = injectedFetch || (typeof globalThis.fetch === 'function' ? globalThis.fetch : null)
    if (!fetchImpl) throw new GithubAppError('app-request-failed', '当前运行环境没有 fetch，无法换取 App 安装令牌')
    let response
    try {
      response = await fetchImpl(url, init)
    } catch {
      throw new GithubAppError('app-request-failed', '连不上 GitHub 换取 App 安装令牌',
        '检查网络/代理后重试')
    }
    let text = ''
    try { text = await response.text() } catch { text = '' }
    return { status: Number(response && response.status) || 0, ok: Boolean(response && response.ok), text }
  }

  async function fetchToken(repo) {
    const parts = repoParts(repo)
    if (!parts) throw new GithubAppError('app-repo-invalid', '仓库名不合法（需要 owner/name）')
    const config = currentConfig()
    const jwt = signAppJwt({ appId: config.appId, privateKey: config.key.pem, now: now() })
    const url = apiBase + '/app/installations/' + config.installationId + '/access_tokens'
    const startedAt = now()
    const result = await request(url, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + jwt,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': userAgent,
        'content-type': 'application/json',
      },
      // 最小权限 + 只给目标仓库：不申请 Issues 之外的权限，也不放行安装里的其它仓库。
      body: JSON.stringify({ repositories: [parts.name], permissions: { issues: 'write' } }),
    })
    if (!result.ok || result.status < 200 || result.status >= 300) throw httpError(result.status, result.text)
    let parsed = null
    try { parsed = JSON.parse(result.text) } catch { parsed = null }
    const token = parsed && typeof parsed.token === 'string' ? parsed.token.trim() : ''
    if (!token) throw new GithubAppError('app-token-invalid-response', 'GitHub 返回的安装令牌无法解析',
      '可能是网络代理改写了响应，重试一次；持续出现请换网络')
    const expiresAt = Number.isFinite(Date.parse(String(parsed.expires_at || '')))
      ? Date.parse(String(parsed.expires_at))
      // 没有 expires_at 就保守地按 30 分钟算，绝不缓存成「永不过期」。
      : startedAt + 30 * 60 * 1000
    return { token, expiresAt, generation: config.cachePrefix, repo: parts.slug }
  }

  function fresh(entry) {
    return Boolean(entry) && entry.expiresAt - now() > APP_TOKEN_REFRESH_WINDOW_MS
  }

  const provider = {
    /** 当前配置世代（不含秘密）；配置不全时为 null。 */
    generation() {
      try { return currentConfig().cachePrefix } catch { return null }
    },
    /** 已缓存的安装令牌（只在内存里；测试用来断言「没有写盘」）。 */
    peekToken(repo) {
      const text = String(repo || '').toLowerCase()
      for (const [key, entry] of cache) {
        if (key.endsWith(':' + text) && fresh(entry)) return entry.token
      }
      return null
    },
    /** 丢掉缓存（凭据轮换/撤权时显式调用）。 */
    invalidate(repo) {
      if (typeof repo === 'string') {
        const suffix = ':' + repo.trim().toLowerCase()
        for (const key of [...cache.keys()]) if (key.endsWith(suffix)) cache.delete(key)
        for (const key of [...inflight.keys()]) if (key.endsWith(suffix)) inflight.delete(key)
        return
      }
      cache.clear()
      inflight.clear()
      botCache.clear()
      metaCache.clear()
    },
    /**
     * 取目标仓库的 installation token；到期提前刷新，并发请求合并成一次。
     * @returns {Promise<{ token: string, expiresAt: number, generation: string }>}
     */
    async getToken(repo) {
      const parts = repoParts(repo)
      if (!parts) throw new GithubAppError('app-repo-invalid', '仓库名不合法（需要 owner/name）')
      const config = currentConfig()
      const cacheKey = config.cachePrefix + ':' + parts.slug.toLowerCase()
      const cached = cache.get(cacheKey)
      if (fresh(cached)) return { token: cached.token, expiresAt: cached.expiresAt, generation: config.cachePrefix }
      const running = inflight.get(cacheKey)
      if (running) return running
      const pending = fetchToken(repo).then((entry) => {
        cache.set(cacheKey, entry)
        return { token: entry.token, expiresAt: entry.expiresAt, generation: entry.generation }
      }).finally(() => { inflight.delete(cacheKey) })
      inflight.set(cacheKey, pending)
      return pending
    },
    /**
     * App 元数据（GET /app，用私钥 JWT）：bot 登录名 = <slug>[bot]。
     * 为什么不用 GET /user：安装令牌只有 issues:write 时，/user 回 403
     * （真机实测 Resource not accessible by integration），拿不到 bot 身份。
     */
    async appMeta() {
      let config
      try { config = currentConfig() } catch { return null }
      if (metaCache.has(config.cachePrefix)) return metaCache.get(config.cachePrefix)
      const jwt = signAppJwt({ appId: config.appId, privateKey: config.key.pem, now: now() })
      const result = await request(apiBase + '/app', {
        method: 'GET',
        headers: {
          authorization: 'Bearer ' + jwt,
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
          'user-agent': userAgent,
        },
      })
      let parsed = null
      try { parsed = JSON.parse(result.text) } catch { parsed = null }
      const slug = result.ok && parsed && typeof parsed.slug === 'string' ? parsed.slug : ''
      const value = slug ? { slug, name: typeof parsed.name === 'string' ? parsed.name : '' } : null
      metaCache.set(config.cachePrefix, value)
      return value
    },
    /**
     * App 机器人账号（用于识别自己发的评论）。只是加强项：拿不到就返回 null，
     * 调用方继续用 marker 兜底，绝不因为查不出 bot 身份就停摆。
     */
    async botUser(repo) {
      let config
      try { config = currentConfig() } catch { return null }
      if (botCache.has(config.cachePrefix)) return botCache.get(config.cachePrefix)
      let value = null
      // ① 首选安装令牌的 /user（能拿到数字 id，最可靠；但需要 App 有相应用户权限）
      try {
        const token = (await provider.getToken(repo)).token
        const result = await request(apiBase + '/user', {
          method: 'GET',
          headers: {
            authorization: 'Bearer ' + token,
            accept: 'application/vnd.github+json',
            'x-github-api-version': '2022-11-28',
            'user-agent': userAgent,
          },
        })
        let parsed = null
        try { parsed = JSON.parse(result.text) } catch { parsed = null }
        const login = result.ok && parsed && typeof parsed.login === 'string' ? parsed.login : ''
        if (login) value = { login, id: parsed && Number.isFinite(Number(parsed.id)) ? Number(parsed.id) : null }
      } catch { /* 落到 /app 推导 */ }
      // ② 兜底：GET /app 的 slug -> <slug>[bot]（GitHub App bot 账号的官方命名规则）
      if (!value) {
        const meta = await provider.appMeta().catch(() => null)
        if (meta && meta.slug) value = { login: meta.slug + '[bot]', id: null }
      }
      // 失败也记一下（null）：避免每轮都为一个拿不到的 bot 身份打一次 API。
      botCache.set(config.cachePrefix, value)
      return value
    },
  }
  return provider
}


import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash, createVerify, generateKeyPairSync } from 'node:crypto'
import { chmodSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { tempDir } from './fixtures/tmpdir.mjs'

import {
  APP_JWT_TTL_SEC,
  GithubAppError,
  appJwtClaims,
  createAppTokenProvider,
  createKeyReader,
  describeAppCredentials,
  normalizeAppCredentials,
  signAppJwt,
} from '../lib/github-app.js'

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
})

function keyFile(pem = privateKey) {
  const dir = tempDir('zhuli-app-key-')
  const file = join(dir, 'app.pem')
  // 私钥必须 0600：权限校验会拒绝 group/world 可读（默认 umask 下 0644 会被拒）。
  writeFileSync(file, pem, { mode: 0o600 })
  return file
}

// 全局同一份私钥路径：每次调用都造一份新文件等于每次换世代，缓存永远不会命中。
const KEY = keyFile()

/** 假的 GitHub：记账每次请求，按 status 回包。 */
function fakeGithub({ token = 'ghs_install_1', status = 200, expiresInSec = 3600, userLogin = 'my-app[bot]', userId = 4242, body = null, clock } = {}) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: String(init.method || 'GET'), headers: init.headers || {}, body: init.body ? JSON.parse(init.body) : null })
    if (String(url).endsWith('/access_tokens')) {
      const now = clock ? clock() : Date.now()
      const payload = body !== null ? body : { token, expires_at: new Date(now + expiresInSec * 1000).toISOString() }
      return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(payload) }
    }
    if (String(url).endsWith('/user')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ login: userLogin, id: userId }) }
    }
    return { ok: false, status: 404, text: async () => '{"message":"not found"}' }
  }
  return { calls, fetchImpl }
}

test('App 配置归一化：缺项点名、相对路径拒绝、世代由非秘密字段推导', () => {
  const missing = normalizeAppCredentials({ appId: '123' })
  assert.equal(missing.ok, false)
  assert.match(missing.error, /Installation ID/)
  assert.match(missing.error, /私钥文件路径/)

  assert.equal(normalizeAppCredentials({ appId: '1', installationId: '2', privateKeyPath: 'relative/app.pem' }).ok, false)

  const ok = normalizeAppCredentials({ appId: 123, installationId: '456', privateKeyPath: '/keys/app.pem' })
  assert.equal(ok.ok, true)
  assert.equal(ok.value.appId, '123')
  assert.equal(ok.value.generation.length, 16)
  const same = normalizeAppCredentials({ appId: '123', installationId: '456', privateKeyPath: '/keys/app.pem' })
  assert.equal(same.value.generation, ok.value.generation, '同一配置世代必须稳定')
  const other = normalizeAppCredentials({ appId: '123', installationId: '457', privateKeyPath: '/keys/app.pem' })
  assert.notEqual(other.value.generation, ok.value.generation, '换安装必须换世代')

  const summary = describeAppCredentials({ appId: '123', installationId: '', privateKeyPath: '/k.pem' })
  assert.equal(summary.configured, false)
  assert.deepEqual(summary.missing, ['Installation ID'])
  // 路径本身绝不能回显（只回 configured/missing）
  assert.equal(JSON.stringify(summary).includes('/k.pem'), false)
})

test('JWT：RS256 可验签、声明形状符合 GitHub 要求、私钥坏掉时不含 PEM 片段', () => {
  const now = Date.UTC(2026, 10, 30, 1, 0, 0)
  const jwt = signAppJwt({ appId: '99', privateKey, now })
  const [head, payload, signature] = jwt.split('.')
  assert.deepEqual(JSON.parse(Buffer.from(head, 'base64url').toString()), { alg: 'RS256', typ: 'JWT' })
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString())
  assert.equal(claims.iss, '99')
  assert.equal(claims.exp - claims.iat, APP_JWT_TTL_SEC + 60)
  assert.ok(claims.exp * 1000 - now <= 10 * 60 * 1000, '有效期不得超过 GitHub 的 10 分钟上限')
  const verify = createVerify('RSA-SHA256')
  verify.update(head + '.' + payload)
  assert.equal(verify.verify(publicKey, Buffer.from(signature, 'base64url')), true)
  assert.deepEqual(appJwtClaims('99', now).payload.iss, '99')

  try {
    signAppJwt({ appId: '99', privateKey: 'not-a-pem' })
    assert.fail('坏私钥必须抛错')
  } catch (error) {
    assert.equal(error.code, 'app-private-key-invalid')
    assert.equal(String(error.message).includes('not-a-pem'), false, '错误里不许带私钥内容')
  }
})

test('私钥文件：读不到/格式不对给可操作错误且不泄露路径', () => {
  const reader = createKeyReader()
  assert.throws(() => reader('/definitely/not/here.pem'), (error) => {
    assert.equal(error.code, 'app-private-key-unreadable')
    assert.equal(String(error.message).includes('/definitely/not/here.pem'), false)
    return true
  })
  const bad = keyFile('-----BEGIN RSA PRIVATE KEY-----\nbroken\n')
  assert.throws(() => reader(bad), (error) => error.code === 'app-private-key-invalid')
  const good = keyFile()
  const first = reader(good)
  assert.equal(first.fingerprint, createHash('sha256').update(privateKey).digest('hex').slice(0, 16))
})

test('换取安装令牌：最小权限 + 只给目标仓库；缓存命中不再请求', async () => {
  const fake = fakeGithub()
  // 私钥路径必须是**同一个**：每次调用都造一份新文件等于每次换世代，缓存永远不会命中。
  const provider = createAppTokenProvider({
    credentials: () => ({ appId: '1', installationId: '2', privateKeyPath: KEY }),
    fetchImpl: fake.fetchImpl,
    apiBase: 'https://api.example',
  })
  const first = await provider.getToken('Acme/Widgets')
  const second = await provider.getToken('acme/widgets')
  assert.equal(first.token, 'ghs_install_1')
  assert.equal(second.token, 'ghs_install_1')
  assert.equal(fake.calls.length, 1, '同一仓库的 token 必须命中缓存')
  const call = fake.calls[0]
  assert.equal(call.url, 'https://api.example/app/installations/2/access_tokens')
  assert.match(call.headers.authorization, /^Bearer eyJ/)
  assert.deepEqual(call.body, { repositories: ['Widgets'], permissions: { issues: 'write' } },
    '只要 Issues 写权限 + 目标仓库：不许申请 Contents，也不许放行安装里的其它仓库')
  assert.equal(provider.peekToken('acme/widgets'), 'ghs_install_1')
})

test('令牌缓存按仓库隔离；到期提前刷新；并发刷新只发一次', async () => {
  let now = Date.UTC(2026, 10, 30, 1, 0, 0)
  const fake = fakeGithub({ clock: () => now, expiresInSec: 3600 })
  let seq = 0
  const provider = createAppTokenProvider({
    credentials: () => ({ appId: '1', installationId: '2', privateKeyPath: KEY }),
    fetchImpl: async (url, init) => {
      const result = await fake.fetchImpl(url, init)
      if (String(url).endsWith('/access_tokens')) {
        seq += 1
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ token: 'ghs_' + seq, expires_at: new Date(now + 3600 * 1000).toISOString() }),
        }
      }
      return result
    },
    now: () => now,
  })
  const [a, b] = await Promise.all([provider.getToken('o/a'), provider.getToken('o/a')])
  assert.equal(a.token, b.token, '并发请求必须共享同一次刷新')
  assert.equal(seq, 1)
  const other = await provider.getToken('o/b')
  assert.notEqual(other.token, a.token, '不同仓库不能复用同一个令牌')
  assert.equal(seq, 2)

  // 进入刷新窗口（剩 30 秒）后必须重新换，而不是继续用快过期的那个。
  now += 3570 * 1000
  const refreshed = await provider.getToken('o/a')
  assert.equal(refreshed.token, 'ghs_3')
  assert.equal(seq, 3)
})

test('凭据轮换与私钥内容变化都会换缓存，旧令牌不再使用', async () => {
  let creds = { appId: '1', installationId: '2', privateKeyPath: keyFile() }  // 轮换测试要换内容：先固定一份
  let seq = 0
  const provider = createAppTokenProvider({
    credentials: () => creds,
    fetchImpl: async () => {
      seq += 1
      return { ok: true, status: 200, text: async () => JSON.stringify({ token: 'ghs_' + seq, expires_at: new Date(Date.now() + 3600 * 1000).toISOString() }) }
    },
  })
  assert.equal((await provider.getToken('o/a')).token, 'ghs_1')
  // 换安装：世代变化 -> 必须重新换
  creds = { ...creds, installationId: '3' }
  assert.equal((await provider.getToken('o/a')).token, 'ghs_2')
  // 同路径换私钥内容：指纹变化 -> 也必须重新换
  writeFileSync(creds.privateKeyPath, privateKey + '\n')
  assert.equal((await provider.getToken('o/a')).token, 'ghs_3')
  assert.equal(seq, 3)
})

test('错误映射：401/403/404/422/网络/坏响应都是可操作的人话，不含令牌', async () => {
  const cases = [
    [401, 'app-installation-unauthorized'],
    [403, 'app-installation-forbidden'],
    [404, 'app-installation-not-found'],
    [422, 'app-installation-forbidden'],
    [500, 'app-request-failed'],
  ]
  for (const [status, code] of cases) {
    const provider = createAppTokenProvider({
      credentials: () => ({ appId: '1', installationId: '2', privateKeyPath: KEY }),
      fetchImpl: fakeGithub({ status, body: { message: 'nope' } }).fetchImpl,
    })
    await assert.rejects(provider.getToken('o/a'), (error) => {
      assert.equal(error.code, code)
      assert.equal(String(error.message).includes('eyJ'), false)
      assert.equal(String(error.message).includes(privateKey.slice(0, 20)), false)
      return true
    })
  }
  const offline = createAppTokenProvider({
    credentials: () => ({ appId: '1', installationId: '2', privateKeyPath: KEY }),
    fetchImpl: async () => { throw new TypeError('network down') },
  })
  await assert.rejects(offline.getToken('o/a'), (error) => error.code === 'app-request-failed')

  const garbage = createAppTokenProvider({
    credentials: () => ({ appId: '1', installationId: '2', privateKeyPath: KEY }),
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => '<html>proxy login</html>' }),
  })
  await assert.rejects(garbage.getToken('o/a'), (error) => error.code === 'app-token-invalid-response')

  const incomplete = createAppTokenProvider({ credentials: () => ({ appId: '1' }) })
  await assert.rejects(incomplete.getToken('o/a'), (error) => {
    assert.equal(error.code, 'app-credentials-incomplete')
    assert.match(error.message, /Installation ID|私钥/)
    return true
  })
})

test('bot 身份：拿得到就缓存，拿不到返回 null 而不是抛错', async () => {
  const fake = fakeGithub({ userLogin: 'octo-app[bot]', userId: 7 })
  const provider = createAppTokenProvider({
    credentials: () => ({ appId: '1', installationId: '2', privateKeyPath: KEY }),
    fetchImpl: fake.fetchImpl,
  })
  assert.deepEqual(await provider.botUser('o/a'), { login: 'octo-app[bot]', id: 7 })
  const before = fake.calls.filter((call) => call.url.endsWith('/user')).length
  assert.deepEqual(await provider.botUser('o/a'), { login: 'octo-app[bot]', id: 7 })
  assert.equal(fake.calls.filter((call) => call.url.endsWith('/user')).length, before, 'bot 身份要缓存')

  const broken = createAppTokenProvider({
    credentials: () => ({ appId: '1', installationId: '2', privateKeyPath: KEY }),
    fetchImpl: async () => ({ ok: false, status: 500, text: async () => 'boom' }),
  })
  assert.equal(await broken.botUser('o/a'), null)
})

test('GithubAppError 是 Error：调用方按 code 分支，不靠解析文案', () => {
  const error = new GithubAppError('app-x', '人话', '下一步', 403)
  assert.ok(error instanceof Error)
  assert.equal(error.code, 'app-x')
  assert.match(error.message, /人话 —— 下一步/)
})


test('bot 身份兜底：安装令牌没有用户权限（/user 403）时用 GET /app 的 slug 推导 <slug>[bot]', async () => {
  const calls = []
  const provider = createAppTokenProvider({
    credentials: () => ({ appId: '1', installationId: '2', privateKeyPath: KEY }),
    fetchImpl: async (url, init = {}) => {
      calls.push(String(url))
      if (String(url).endsWith('/access_tokens')) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ token: 'ghs_x', expires_at: new Date(Date.now() + 3600e3).toISOString() }) }
      }
      if (String(url).endsWith('/user')) return { ok: false, status: 403, text: async () => '{"message":"Resource not accessible by integration"}' }
      if (String(url).endsWith('/app')) return { ok: true, status: 200, text: async () => JSON.stringify({ slug: 'wy-whale', name: 'WY-Whale' }) }
      return { ok: false, status: 404, text: async () => '{}' }
    },
  })
  assert.deepEqual(await provider.botUser('o/a'), { login: 'wy-whale[bot]', id: null })
  assert.deepEqual(await provider.appMeta(), { slug: 'wy-whale', name: 'WY-Whale' })
  // 缓存：再问一次不再打 /app
  await provider.botUser('o/a')
  assert.equal(calls.filter((url) => url.endsWith('/app')).length, 1)
})


test('私钥权限：0644/0640 拒绝、0600 正常；Windows 只允许当前用户', () => {
  const dir = tempDir('zhuli-app-mode-')
  const file = join(dir, 'app.pem')
  writeFileSync(file, privateKey, { mode: 0o600 })

  chmodSync(file, 0o644)
  assert.throws(() => createKeyReader()(file), (error) => {
    assert.equal(error.code, 'app-private-key-too-open')
    assert.match(error.message, /644/)
    assert.match(error.message, /chmod 600/)
    assert.equal(String(error.message).includes(file), false, '错误里不带真实路径')
    return true
  })
  chmodSync(file, 0o640)
  assert.throws(() => createKeyReader()(file), (error) => error.code === 'app-private-key-too-open')
  chmodSync(file, 0o600)
  assert.equal(typeof createKeyReader()(file).fingerprint, 'string', '0600 必须正常读取')

  // Windows：chmod 无效，查 icacls；只允许当前用户
  const onlyMe = createKeyReader({
    platform: 'win32', currentUser: 'woisol',
    aclCheck: () => ({ ok: true, text: 'C:\\keys\\app.pem DESKTOP-ABC\\woisol:(R,W)' }),
  })
  assert.equal(typeof onlyMe(file).fingerprint, 'string')
  const someoneElse = createKeyReader({
    platform: 'win32', currentUser: 'woisol',
    aclCheck: () => ({ ok: true, text: 'C:\\keys\\app.pem DESKTOP-ABC\\woisol:(R,W)\n           BUILTIN\\Users:(R)' }),
  })
  assert.throws(() => someoneElse(file), (error) => {
    assert.equal(error.code, 'app-private-key-too-open')
    assert.match(error.message, /builtin\\users|BUILTIN\\Users/i)
    return true
  })
  const unverifiable = createKeyReader({
    platform: 'win32', currentUser: 'woisol',
    aclCheck: () => ({ ok: false, text: 'access denied' }),
  })
  assert.throws(() => unverifiable(file), (error) => error.code === 'app-private-key-permissions-unverifiable')
})


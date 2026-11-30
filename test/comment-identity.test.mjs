import assert from 'node:assert/strict'
import test from 'node:test'
import { generateKeyPairSync } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { tempDir, assertTempStateDir } from './fixtures/tmpdir.mjs'
import { createGithubProvider } from '../lib/rooms/data-provider.js'

const STATE_DIR = tempDir('zhuli-comment-identity-')
process.env.DSH_SUPERAGENT_STATE = STATE_DIR
process.env.DSH_SUPERAGENT_NO_POLL = '1'
process.env.DSH_SUPERAGENT_OFFLINE = '1'
process.env.DSH_SUPERAGENT_UPDATE_OFFLINE = '1'
assertTempStateDir('comment-identity.test.mjs')

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
})
const KEY_PATH = join(STATE_DIR, 'app.pem')
writeFileSync(KEY_PATH, privateKey, { mode: 0o600 })

const PANEL_TOKEN = 'ghp_' + 'a'.repeat(36)
const APP_CONFIG = { appId: '12345', installationId: '67890', privateKeyPath: KEY_PATH }

function writeSecrets(extra = {}) {
  writeFileSync(join(STATE_DIR, 'secrets.json'), JSON.stringify({ token: PANEL_TOKEN, githubApp: APP_CONFIG, ...extra }, null, 1))
}

const tools = []
const ctx = {
  tools: { register: (tool) => tools.push(tool) },
  webServer: { register: () => () => {} },
  agents: { get: () => null, currentInitiator: () => ({ id: 'session-comment-identity' }) },
  get: () => null, on() {}, effect: (fn) => fn(), inject: () => {},
}

// 假 GitHub：只实现换取安装令牌与 /user；账单式记账，方便断言「只换了一次」。
let tokenFetches = 0
let tokenStatus = 200
const originalFetch = globalThis.fetch
globalThis.fetch = async (url) => {
  const text = String(url)
  if (text.endsWith('/access_tokens')) {
    tokenFetches += 1
    if (tokenStatus !== 200) return { ok: false, status: tokenStatus, text: async () => '{"message":"bad credentials"}' }
    return {
      ok: true, status: 200,
      text: async () => JSON.stringify({ token: 'ghs_installation_1', expires_at: new Date(Date.now() + 3600 * 1000).toISOString() }),
    }
  }
  if (text.endsWith('/user')) {
    return { ok: true, status: 200, text: async () => JSON.stringify({ login: 'lh-app[bot]', id: 424242 }) }
  }
  return { ok: false, status: 404, text: async () => '{"message":"not found"}' }
}
process.on('exit', () => { globalThis.fetch = originalFetch })

writeSecrets()
const mod = await import('../lib/index.js?comment-identity=' + Date.now())
const { __test } = mod
mod.apply(ctx)
const start = tools.find((tool) => tool.name === 'watch_start')
const ack = tools.find((tool) => tool.name === 'watch_ack')

function resetFetch() {
  tokenFetches = 0
  tokenStatus = 200
  // 令牌缓存是进程级内存：用例之间必须清掉，否则「第一次失败」会命中上一个用例的缓存。
  __test.appTokenProvider.invalidate()
}

test('评论身份环境：gh 用面板 token；App 换成安装令牌并丢掉个人登录目录', async () => {
  resetFetch()
  const gh = await __test.commentEnvFor({ repo: 'acme/identity', filters: {} }, 'acme/identity')
  assert.equal(gh.identity, '')
  assert.equal(gh.env.GH_TOKEN, PANEL_TOKEN)

  const app = await __test.commentEnvFor({ repo: 'acme/identity', filters: { commentIdentity: 'app' } }, 'acme/identity')
  assert.equal(app.identity, 'app')
  assert.equal(app.env.GH_TOKEN, 'ghs_installation_1')
  assert.equal(Object.prototype.hasOwnProperty.call(app.env, 'GH_CONFIG_DIR'), false, 'App 身份时不允许 gh 账号目录抢身份')
  assert.equal(tokenFetches, 1)
  // 第二次命中内存缓存：不许每发一条评论就换一次令牌
  await __test.commentEnvFor({ repo: 'acme/identity', filters: { commentIdentity: 'app' } }, 'acme/identity')
  assert.equal(tokenFetches, 1)
})

test('App 评论失败不回退：错误带可操作说明、不带私钥/令牌', async () => {
  resetFetch()
  tokenStatus = 401
  const transport = __test.createAppCommentTransport({ repo: 'acme/identity', filters: { commentIdentity: 'app' } })
  const result = await transport({ repo: 'acme/identity', number: 7, body: 'hello' })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'app-installation-unauthorized')
  assert.match(result.error, /设置 → 凭证/)
  assert.equal(result.error.includes(privateKey.slice(0, 30)), false)
  assert.equal(result.error.includes('ghs_'), false)
  tokenStatus = 200
})

test('标签用 gh 身份、评论用 App 身份：两条路的环境必须分开', async () => {
  resetFetch()
  const calls = []
  const run = async (_file, args, options = {}) => {
    calls.push({ args, env: options.env || {} })
    const joined = args.join(' ')
    if (joined.includes('/labels') && joined.includes('POST')) return { code: 0, stdout: '{}', stderr: '' }
    if (joined.includes('/comments')) {
      return { code: 0, stdout: JSON.stringify({ id: 9001, user: { login: 'lh-app[bot]', id: 424242 }, created_at: new Date().toISOString() }), stderr: '' }
    }
    return { code: 0, stdout: JSON.stringify({ number: 7, title: 't', state: 'open', labels: [], assignees: [], comments: 1 }), stderr: '' }
  }
  const entry = { repo: 'acme/identity', filters: { commentIdentity: 'app' } }
  const provider = createGithubProvider({
    run,
    env: () => ({ GH_TOKEN: PANEL_TOKEN }),
    commentTransport: __test.createAppCommentTransport(entry, { run }),
  })
  const receipt = await provider.acknowledge({ repo: 'acme/identity', number: 7, label: '主理鱼:已处理', note: '处理完\n\n<!-- dsh-outbox:ack:1 -->' })
  assert.equal(receipt.ok, true)
  assert.equal(receipt.comment.login, 'lh-app[bot]')
  const labelCalls = calls.filter((call) => call.args.join(' ').includes('/labels'))
  const commentCalls = calls.filter((call) => call.args.join(' ').includes('/comments'))
  const readback = calls.filter((call) => /repos\/acme\/identity\/issues\/7$/.test(call.args.join(' ')))
  assert.ok(labelCalls.length >= 2 && commentCalls.length === 1 && readback.length === 1)
  assert.ok(labelCalls.every((call) => call.env.GH_TOKEN === PANEL_TOKEN), '标签必须仍由 gh 身份打')
  assert.equal(commentCalls[0].env.GH_TOKEN, 'ghs_installation_1', '评论必须用 App 安装令牌')
  assert.ok(readback.every((call) => call.env.GH_TOKEN === PANEL_TOKEN), '写后回读用 gh，与评论身份无关')
})

test('Outbox 身份绑定：守改回 gh 后，排队的 App 评论失败停下（不静默改个人身份）', async () => {
  resetFetch()
  const appEntry = {
    id: 'acme/bound#session-comment-identity', repo: 'acme/bound', provider: 'github',
    sessionId: 'session-comment-identity', enabled: true, createdAt: '2026-01-01T00:00:00.000Z',
    filters: { commentIdentity: 'app' },
  }
  const generation = __test.appTokenProvider.generation()
  assert.ok(generation)
  const message = {
    id: 'ack:bound-1', ticketId: 'ticket:github:acme/bound#7', body: 'done',
    channel: {
      type: 'ack', watcherId: appEntry.id, watcherCreatedAt: appEntry.createdAt, repo: 'acme/bound',
      number: '7', label: '主理鱼:已处理', kind: 'issue', comment: true,
      identity: { kind: 'app', generation },
    },
  }

  // ① 守被改回 gh：必须拒绝，且一次令牌都不换
  let state = __test.readState()
  state.watchers[appEntry.id] = { ...appEntry, filters: {} }
  __test.writeState(state)
  const revoked = await __test.sendRuntimeOutboxMessage(null, message, [])
  assert.equal(revoked.ok, false)
  assert.equal(revoked.code, 'app-identity-revoked')
  assert.equal(tokenFetches, 0)
  assert.match(revoked.error, /没有发送/)

  // ② 凭据世代变了（换了安装/私钥）：同样拒绝，而不是用新令牌冒充旧绑定
  state = __test.readState()
  state.watchers[appEntry.id] = { ...appEntry, filters: { commentIdentity: 'app' } }
  __test.writeState(state)
  const rotated = await __test.sendRuntimeOutboxMessage(null, { ...message, channel: { ...message.channel, identity: { kind: 'app', generation: 'stale-generation' } } }, [])
  assert.equal(rotated.ok, false)
  assert.equal(rotated.code, 'app-credential-changed')

  // ③ 绑定一致：正常走 App 评论（离线 gh 全部成功）
  const sent = await __test.sendRuntimeOutboxMessage(null, message, [])
  assert.equal(sent.ok, true)
  assert.ok(tokenFetches >= 1)
})

test('watch_ack：选了 App 但凭据不全时当场拒绝，标签与水位都不动', async () => {
  resetFetch()
  writeSecrets({ githubApp: { appId: '12345' } })
  await start.execute({ repo: 'acme/incomplete', intervalSec: 60 })
  const entryId = 'acme/incomplete#session-comment-identity'
  let state = __test.readState()
  state.watchers[entryId].filters = { ...state.watchers[entryId].filters, onlyNewComments: false, commentIdentity: 'app' }
  __test.writeState(state)

  const out = String(await ack.execute({ repo: 'acme/incomplete', number: 3, note: '处理完', comment: true }))
  assert.match(out, /GitHub App/)
  assert.match(out, /凭证/)
  assert.match(out, /没有执行/)
  state = __test.readState()
  assert.equal(state.watchers[entryId].lastAcked, undefined, '失败时不许写 ack 记录')
  assert.equal(tokenFetches, 0, '配置不全时连令牌都不该去换')
  writeSecrets()
})

test('watch_ack：App 身份评论成功，队列消息带非秘密身份引用，handled 水位照常提交', async () => {
  resetFetch()
  writeSecrets()
  await start.execute({ repo: 'acme/app-ack', intervalSec: 60 })
  const entryId = 'acme/app-ack#session-comment-identity'
  let state = __test.readState()
  state.watchers[entryId].filters = { ...state.watchers[entryId].filters, commentIdentity: 'app' }
  __test.writeState(state)

  const receipt = JSON.parse(await ack.execute({ repo: 'acme/app-ack', number: 5, note: '已修', comment: true, format: 'json' }))
  assert.equal(receipt.ok, true)
  assert.equal(receipt.commented, true)
  state = __test.readState()
  assert.equal(state.watchers[entryId].lastAcked.numbers[0], '5')
  const messages = Array.isArray(state.outbox) ? state.outbox : []
  const queued = messages.find((message) => String(message.id).startsWith('ack:'))
  assert.ok(queued, '必须真的进过 Outbox（可恢复、可查重）')
  assert.equal(queued.status, 'sent')
  assert.equal(queued.channel.identity.kind, 'app')
  assert.match(String(queued.channel.identity.generation), /^[a-f0-9]{16}:/, '身份引用只放世代哈希，不放秘密')
  assert.equal(JSON.stringify(queued).includes(privateKey.slice(0, 30)), false)
})

test('watcher 状态文件里只有非秘密的身份选择，没有私钥路径/内容/令牌', () => {
  const raw = readFileSync(join(STATE_DIR, 'watchers.json'), 'utf8')
  assert.equal(raw.includes(KEY_PATH), false, '私钥路径不许进 watcher 状态文件')
  assert.equal(raw.includes(privateKey.slice(0, 30)), false, '私钥内容更不许落盘')
  assert.equal(raw.includes('ghs_'), false, '安装令牌只许在内存缓存里')
  // 面板需要的身份信息来自 secretsSummary 的 describeAppCredentials：只回 configured/missing。
  const state = JSON.parse(raw)
  const withIdentity = Object.values(state.watchers).filter((watcher) => watcher.filters && watcher.filters.commentIdentity === 'app')
  assert.ok(withIdentity.length >= 1, '身份选择必须真的存进守配置')
})


test('Outbox 消息的仓库必须与守的仓库一致：不一致直接拒绝，不写别的仓库', async () => {
  resetFetch()
  const entry = {
    id: 'acme/scope#session-comment-identity', repo: 'acme/scope', provider: 'github',
    sessionId: 'session-comment-identity', enabled: true, createdAt: '2026-01-01T00:00:00.000Z',
    filters: { commentIdentity: 'gh' },
  }
  const state = __test.readState()
  state.watchers[entry.id] = entry
  __test.writeState(state)
  const message = {
    id: 'ack:scope-1', ticketId: 'ticket:github:acme/scope#7', body: 'done',
    channel: {
      type: 'ack', watcherId: entry.id, watcherCreatedAt: entry.createdAt, repo: 'acme/other',
      number: '7', label: '主理鱼:已处理', kind: 'issue', comment: true,
    },
  }
  const out = await __test.sendRuntimeOutboxMessage(null, message, [])
  assert.equal(out.ok, false)
  assert.match(out.error, /repo mismatch/)
  assert.equal(tokenFetches, 0, '跨仓消息连令牌都不该去换')
})


/**
 * issue #210 Phase 1：GitLab（含自建实例）作为第三种数据源的面板侧契约。
 *
 * 这些用例只钉「面板 ↔ 服务端」的接线，不重复 adapter/parseRepoSpec 的单元测试：
 *   ① 凭证分区有 GitLab 摘要（只回显 host，令牌永不出现在文本里）+ 两个输入；
 *   ② 保存凭证时 GitLab 两字段「成对且非空」才进 payload —— 空值 = 不改，绝不能发空串把实例删掉；
 *   ③ 编辑 GitLab 守保存时 repo 带 `gitlab:<host>/`，用服务端真实的 parseRepoSpec 解析回来
 *      必须和 /state 里这条守的 id 逐字相同（丢了 host 会静默新建一条 GitHub 孪生守）；
 *   ④ 回执标签回落：GitLab 用 `主理鱼:已处理`，Gitee 仍是短横线；
 *   ⑤ hook 队列与 deskHooks 完全一致（新增状态必须同步预览/测试桩，否则位置化队列静默错位）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { loadClient, walk, deskQueue, deskHooks, watcher } from './fixtures/panel-harness.mjs'
import { parseRepoSpec } from '../lib/watch.js'

const mainPanel = (registrations) =>
  registrations.find((r) => r.opts.name === 'main' && r.opts.key === 'session-superagent')

const textOf = (nodes) => nodes
  .filter((node) => typeof node.text === 'string')
  .map((node) => node.text)
  .join(' ')

const one = (list, message) => {
  assert.equal(list.length, 1, message + '（命中 ' + list.length + ' 个）')
  return list[0]
}

const response = (body) => ({
  ok: true,
  status: 200,
  headers: { get: () => null },
  json: async () => body,
  text: async () => JSON.stringify(body),
})

/** 记录请求的 client：GET /state 回最小快照，POST 一律 200。 */
const loadedClient = (stateBody = { watchers: [] }) => {
  const requests = []
  const client = loadClient({
    fetch: async (url, init = {}) => {
      requests.push({ url: String(url), init })
      return response(String(init.method || 'GET').toUpperCase() === 'POST' ? { ok: true } : stateBody)
    },
  })
  return { client, requests, desk: mainPanel(client.registrations) }
}

const posts = (requests, suffix) => requests
  .filter(({ url, init }) => String(init.method || '').toUpperCase() === 'POST' && url.endsWith(suffix))

const snapshot = (extra = {}) => ({
  loading: false,
  error: null,
  body: {
    sessionGoal: null,
    sessionTitle: 'GitLab 面板',
    credentials: { token: 'none', sshKeyPath: 'none', ghConfigDir: 'none', giteeToken: 'none' },
    gitlabHosts: { 'gitlab.example.com': 'configured' },
    gh: { ok: true, version: '2.0' },
    defaults: {},
    watchers: [],
    ...extra,
  },
})

const gitlabWatcher = (repo = 'group/sub/proj', extra = {}) => {
  const host = 'gitlab.example.com'
  const sessionId = 'session-gitlab'
  return watcher(repo, {
    id: 'gitlab:' + host + '/' + repo + '#' + sessionId,
    provider: 'gitlab',
    host,
    sessionId,
    intervalSec: 180,
    ...extra,
  })
}

/** 设置 → 凭证 的队列（父 24 槽 + GitLab 子组件 2 槽）。 */
const credsQueue = (snap = snapshot(), slots = {}) => {
  const queue = deskHooks({ snap, tab: 'settings', settingsSection: 'creds' })
  for (const [index, value] of Object.entries(slots)) queue[Number(index)] = value
  return queue
}

const findInput = (nodes, ariaLabel) => one(
  nodes.filter((node) => node.type === 'input' && node.props['aria-label'] === ariaLabel),
  '缺输入框：' + ariaLabel,
)

const findSaveCredentials = (nodes) => one(
  nodes.filter((node) => node.type === 'button' && textOf(walk(node)).includes('保存凭证')),
  '凭证分区缺「保存凭证」按钮',
)

test('凭证分区：GitLab 摘要只回显 host、两个输入（令牌不渲染）且老服务端缺字段时显示未配置', () => {
  const { client, desk } = loadedClient()
  const nodes = walk(client.render(desk, credsQueue()))
  const text = textOf(nodes)

  assert.ok(text.includes('GitLab 凭证'), '凭证摘要要有 GitLab 一行：' + text.slice(0, 300))
  assert.ok(text.includes('已配置：gitlab.example.com'), '摘要要列出已配置的实例域名')
  assert.ok(!text.includes('glpat-'), '令牌值绝不能出现在任何文本节点里')

  const host = findInput(nodes, 'GitLab 实例域名')
  assert.equal(host.props.placeholder, 'gitlab.com 或自建实例域名')
  assert.equal(host.props.value, '', '草稿初始为空（不回填已存的值）')

  const token = findInput(nodes, 'GitLab 令牌')
  assert.equal(token.props.type, 'password')
  assert.equal(token.props.placeholder, 'glpat-…（留空不改）')
  assert.equal(token.props.value, '', '令牌草稿初始为空（服务端只回 configured 状态）')

  // 老服务端没有 gitlabHosts：显示「未配置」，不能整块消失或报错。
  const legacy = walk(client.render(desk, credsQueue(snapshot({ gitlabHosts: undefined }))))
  assert.ok(textOf(legacy).includes('未配置'), '缺 gitlabHosts 时要显示未配置')
})

test('保存凭证：GitLab 两字段只在成对填写时才进 payload；空值不改，绝不发空串删除', async () => {
  // ① 域名 + 令牌都填了：一次 POST 同时带上两项。
  const filled = loadedClient()
  const filledNodes = walk(filled.client.render(filled.desk, credsQueue(snapshot(), {
    24: 'gitlab.example.com',
    25: 'glpat-abcdefghijklmnopqrst',
  })))
  const saved = await findSaveCredentials(filledNodes).props.onClick()
  assert.equal(saved, true, '成对填写时保存应当成功')
  const gitlabPost = one(posts(filled.requests, '/credentials'), '必须发一条 /credentials')
  assert.deepEqual(JSON.parse(gitlabPost.init.body), {
    gitlabHost: 'gitlab.example.com',
    gitlabToken: 'glpat-abcdefghijklmnopqrst',
  }, 'GitLab 两字段要一起提交（服务端按 host+token 成对 upsert）')

  // ② 只改 GitHub token：payload 里不能出现 GitLab 字段，也不能带空串。
  const githubOnly = loadedClient()
  const githubNodes = walk(githubOnly.client.render(githubOnly.desk, credsQueue(snapshot(), { 4: 'ghp_secret' })))
  await findSaveCredentials(githubNodes).props.onClick()
  const githubPost = one(posts(githubOnly.requests, '/credentials'), '只改 token 也要发一条 /credentials')
  assert.deepEqual(JSON.parse(githubPost.init.body), { token: 'ghp_secret' },
    '没填 GitLab 时不能带 gitlabHost/gitlabToken（空串会被服务端当成删除实例）')

  // ③ 只填一半：按钮禁用，直接调用也不发请求（空 token = 删除，误操作代价太大）。
  const half = loadedClient()
  const halfNodes = walk(half.client.render(half.desk, credsQueue(snapshot(), { 24: 'gitlab.example.com' })))
  const halfButton = findSaveCredentials(halfNodes)
  assert.equal(halfButton.props.disabled, true, '只填域名时「保存凭证」必须禁用')
  assert.equal(await halfButton.props.onClick(), false, '直接调用也只能返回 false')
  assert.equal(posts(half.requests, '/credentials').length, 0, '只填一半不许发 POST')

  // ④ 成功后清掉自己提交的草稿（父级 token/gitee/ghDir 由父级 afterReload 清）。
  const cleared = filled.client.stateCalls()
    .filter((call) => (call.index === 24 || call.index === 25) && call.next === '')
  assert.equal(cleared.length >= 2, true, '保存成功后要清空 GitLab 两个草稿：' + JSON.stringify(filled.client.stateCalls()))
})

test('编辑 GitLab 守：repo 带 gitlab:<host>/ 前缀，parseRepoSpec 解析回来必须还是同一条守', async () => {
  const repo = 'group/sub/proj'
  const host = 'gitlab.example.com'
  const target = gitlabWatcher(repo)
  const snap = snapshot({ watchers: [target] })
  const { client, requests, desk } = loadedClient(snap)
  // 行内编辑的 key 是「repo#sessionId」（不含 provider 前缀）；草稿改动让 SaveBar 渲染出来。
  const nodes = walk(client.render(desk, deskQueue(snap, repo + '#' + target.sessionId, { intervalSec: '600' })))
  const save = one(nodes.filter((node) => node.type === 'button' && textOf(walk(node)).includes('保存')),
    '行内编辑器里要有保存按钮')
  // 测试桩不重渲染：onChange 只把字段记进 touched（提交的仍是渲染时的草稿 600）。
  const interval = one(nodes.filter((node) => node.type === 'input' && String(node.props.value) === '600'),
    '行内编辑器里要有间隔输入框')
  interval.props.onChange({ target: { value: '900' } })

  await save.props.onClick()
  const post = one(posts(requests, '/watch'), '保存必须真的发一条 /watch')
  const body = JSON.parse(post.init.body)

  assert.equal(body.repo, 'gitlab:' + host + '/' + repo,
    'repo 丢了 gitlab:host/ 前缀 ⇒ 服务端按 GitHub 解析，会静默新建一条孪生守')
  assert.equal(body.sessionId, target.sessionId)
  assert.equal(body.intervalSec, 600, '改过的间隔要真的提交')

  // 服务端契约：id = (pr:?)+(gitlab:host/)?repo + '#' + sessionId。
  const spec = parseRepoSpec(body.repo)
  assert.equal(spec.ok, true, 'repo 必须是服务端认得的写法')
  assert.equal(spec.provider, 'gitlab')
  assert.equal(spec.repo, repo, '嵌套 group 要原样保留')
  assert.equal(spec.host, host, '自建实例的 host 不能丢')
  assert.equal('gitlab:' + spec.host + '/' + spec.repo + '#' + body.sessionId, target.id,
    '解析出的 id 与 /state 里的守不一致 ⇒ 保存会变成新建')
})

test('回执标签回落：GitLab 用「主理鱼:已处理」，Gitee 仍是短横线，/state 缺省值优先', () => {
  const renderAck = (target, extraSnap = {}) => {
    const snap = snapshot({ watchers: [target], ...extraSnap })
    const { client, desk } = loadedClient(snap)
    const nodes = walk(client.render(desk, deskQueue(snap, target.repo + '#' + target.sessionId, {})))
    return one(nodes.filter((node) => node.type === 'input'
      && typeof node.props.id === 'string' && node.props.id.endsWith('-ackLabel')),
    target.provider + ' 守缺「已处理标签」输入框')
  }

  assert.equal(renderAck(gitlabWatcher()).props.value, '主理鱼:已处理',
    'GitLab 标签允许冒号，和 GitHub 一样用「主理鱼:已处理」')
  const gitee = watcher('iJetLi/repo', { provider: 'gitee', sessionId: 'session-gitee', intervalSec: 180 })
  assert.equal(renderAck(gitee).props.value, '主理鱼-已处理', 'Gitee 不支持冒号，仍是短横线')
  const github = watcher('acme/widgets', { sessionId: 'session-github', intervalSec: 180 })
  assert.equal(renderAck(github).props.value, '主理鱼:已处理')
  assert.equal(renderAck(gitlabWatcher(), { defaultAckLabels: { gitlab: '已回复' } }).props.value, '已回复',
    '/state 的 defaultAckLabels.gitlab 要优先于本地回落')
})

test('hook 队列与 deskHooks 完全一致：父组件仍 24 槽，GitLab 草稿只占凭证分区的 24/25', () => {
  const snap = snapshot()
  const { client, desk } = loadedClient(snap)
  const renderQueue = (queue) => walk(client.render(desk, queue))

  // 基础队列不变：SuperagentPage 自己的 24 个 useState（客户端有「24 个状态槽」断言）。
  assert.equal(deskQueue(snap).length, 24, '父组件仍是 24 个位置槽')
  assert.equal(deskHooks({ snap }).length, 24, 'deskHooks 的基础长度必须等于父组件槽位数')

  const overview = deskHooks({ snap })
  assert.doesNotThrow(() => renderQueue(overview), '总览的 24 个槽必须刚好用完')
  assert.throws(() => renderQueue([...overview, undefined]), /状态槽位对不上/,
    '多传一个槽就抛 ⇒ 说明父组件新增了 useState 却没同步 deskQueue/deskHooks')

  // 凭证分区：父 24 + GitlabCredentialFields 的 2 个槽（24 = 实例域名，25 = 令牌）。
  const creds = deskHooks({ snap, tab: 'settings', settingsSection: 'creds' })
  assert.equal(creds.length, 28, '凭证分区要给 GitLab 草稿两个槽 + 两个 hint 的 InfoTip')
  assert.doesNotThrow(() => renderQueue(creds), '凭证分区的 28 个槽必须刚好用完')
  assert.throws(() => renderQueue([...creds, undefined]), /状态槽位对不上/,
    '凭证分区多传一个槽 = 有新 useState 没同步进 deskHooks')

  // 其它分区不追加 GitLab 占位（否则总览/判定页的队列会整体错位）。
  assert.equal(deskHooks({ snap, tab: 'settings', settingsSection: 'source' }).length, 24)
})

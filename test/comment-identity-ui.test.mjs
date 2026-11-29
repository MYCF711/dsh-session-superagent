import assert from 'node:assert/strict'
import test from 'node:test'
import { deskForm, deskQueue, loadClient, walk, watcher } from './fixtures/panel-harness.mjs'

const textOf = (nodes) => nodes.filter((node) => node.type === '#text').map((node) => node.text).join(' | ')

function deskOf(client) {
  return client.registrations.find((item) => item.opts.name === 'main' && item.opts.key === 'session-superagent')
}

function snapshot(watchers = [watcher('a/b', { id: 'a/b#session-a/b' })], credentials = { token: 'configured' }) {
  return {
    loading: false, error: null,
    body: { credentials, gh: { ok: true, version: '2.0' }, defaults: {}, watchers },
  }
}

/** 行内编辑：queue[8]=editing、queue[9]=draft（与生产一致的位置）。 */
function editNodes(snap, draft = {}) {
  const client = loadClient()
  const desk = deskOf(client)
  return walk(client.render(desk, deskQueue(snap, 'a/b#session-a/b', draft)))
}

function labelFor(nodes, label) {
  return nodes.find((node) => node.type === 'label' && textOf(walk(node)).trim() === label)
}

function inputForLabel(nodes, label) {
  const labelNode = labelFor(nodes, label)
  if (!labelNode) return undefined
  const id = labelNode.props.htmlFor
  return nodes.find((node) => node.type === 'input' && node.props.id === id)
}

test('GitHub 守的编辑表单有「评论身份」；选 App 且凭据缺失时标红并指向设置 → 凭证', () => {
  const appMissing = { configured: false, appId: 'configured', installationId: 'missing', privateKeyPath: 'missing', missing: ['Installation ID', '私钥文件路径'] }
  const nodes = editNodes(snapshot(undefined, { token: 'configured', githubApp: appMissing }), { commentIdentity: 'app' })
  const select = inputForLabel(nodes, '评论身份') || nodes.find((node) => node.type === 'select' && node.props['aria-label'] === '评论身份')
  assert.ok(select, '必须有「评论身份」选择控件')
  assert.equal(select.props.value, 'app', '必须回显已选的 App 身份')
  const options = (select.props.children || []).map((node) => node.props.value)
  assert.deepEqual(options, ['gh', 'app'])
  assert.equal(select.props['aria-invalid'], true, '缺项时控件要带 aria-invalid（不是只染红）')
  const describedBy = String(select.props['aria-describedby'] || '')
  assert.ok(describedBy, '错误要有 aria-describedby 指向说明')
  const alert = nodes.find((node) => node.props && node.props.role === 'alert' && describedBy.includes(node.props.id))
  assert.ok(alert, '错误说明必须是 role=alert 的独立节点')
  const alertText = textOf(walk(alert))
  assert.match(alertText, /设置 → 凭证/, '必须指路到设置 → 凭证：' + alertText)
  assert.match(alertText, /Installation ID/, '必须点名缺的那一项：' + alertText)
})

test('App 凭据配好后不再报错；默认 gh 身份不出现红字', () => {
  const configured = { configured: true, appId: 'configured', installationId: 'configured', privateKeyPath: 'configured', missing: [] }
  const app = editNodes(snapshot(undefined, { token: 'configured', githubApp: configured }), { commentIdentity: 'app' })
  assert.equal(app.some((node) => node.props && node.props.role === 'alert'), false, '配好了不该有 alert')
  const gh = editNodes(snapshot(), { commentIdentity: 'gh' })
  assert.equal(gh.some((node) => node.props && node.props.role === 'alert'), false, '默认 gh 与 App 配置无关')
})

test('Gitee 守与 PR 守都不显示「评论身份」（没有 App 安装身份 / 不走 watch_ack）', () => {
  const gitee = editNodes(snapshot([watcher('acme/gitee', { id: 'gitee:acme/gitee#session-a/b', provider: 'gitee' })]), { commentIdentity: 'gh' })
  assert.equal(labelFor(gitee, '评论身份'), undefined, 'Gitee 守不该有评论身份选择')
  const pr = editNodes(snapshot([watcher('a/b', { id: 'pr:a/b#session-a/b', kind: 'pr' })]), { commentIdentity: 'gh' })
  assert.equal(labelFor(pr, '评论身份'), undefined, 'PR 守不走 watch_ack，不该有评论身份选择')
})

test('两个排除项紧跟「只理这些人提的」，标签分别指向创建者与评论作者', () => {
  const nodes = editNodes(snapshot())
  const text = textOf(nodes)
  const at = (label) => text.indexOf(label)
  assert.ok(at('只理这些人提的') >= 0, '白名单要在')
  assert.ok(at('排除这些人提的') > at('只理这些人提的'), '创建者排除要跟在白名单后面')
  assert.ok(at('排除这些人的评论') > at('排除这些人提的'), '评论者排除要跟在创建者排除后面')
  assert.ok(at('评论身份') > at('排除这些人的评论'), '评论身份在同一组（评论设置）里，排在排除项之后')
})

test('设置 → 凭证有 App 三项与状态行；缺项在页面上如实说，不给「已配置」假象', () => {
  const appPartial = { configured: false, appId: 'configured', installationId: 'missing', privateKeyPath: 'missing', missing: ['Installation ID', '私钥文件路径'] }
  const client = loadClient()
  const desk = deskOf(client)
  const queue = deskQueue(snapshot(undefined, { token: 'configured', githubApp: appPartial }), null, {}, 'settings')
  queue[14] = 'creds'
  const nodes = walk(client.render(desk, queue))
  const text = textOf(nodes)
  assert.match(text, /GitHub App/, '要有 App 状态行')
  assert.match(text, /未完成 —— 缺 Installation ID \/ 私钥文件路径/, '缺哪几项要直接写出来：' + text.slice(0, 400))
  const alert = nodes.find((node) => node.props && node.props.role === 'alert' && /GitHub App 还缺/.test(textOf(walk(node))))
  assert.ok(alert, '凭证页也要有一条 role=alert 的缺项说明')
  for (const label of ['App ID', 'Installation ID', '私钥文件路径']) {
    assert.ok(inputForLabel(nodes, label), '缺输入框：' + label)
  }
  assert.ok(!text.includes('/keys/app.pem'), '服务端路径不许回显')
})

test('保存凭证只提交这次填写的 App 字段（空输入不清掉已有配置）', async () => {
  const requests = []
  const client = loadClient({
    fetch: async (url, init = {}) => {
      requests.push({ url: String(url), init })
      return { ok: true, status: 200, text: async () => JSON.stringify({ credentials: {} }) }
    },
  })
  const desk = deskOf(client)
  const queue = deskQueue(snapshot(undefined, { token: 'configured' }), null, {}, 'settings')
  queue[14] = 'creds'
  const nodes = walk(client.render(desk, queue))
  inputForLabel(nodes, 'App ID').props.onChange({ target: { value: '12345' } })
  inputForLabel(nodes, 'Installation ID').props.onChange({ target: { value: '67890' } })
  inputForLabel(nodes, '私钥文件路径').props.onChange({ target: { value: '/srv/keys/app.pem' } })
  // 测试桩不重渲染：把三项新输入写回位置化队列（24/25/26）再渲染一次，才能进入 dirty 分支。
  queue[24] = '12345'
  queue[25] = '67890'
  queue[26] = '/srv/keys/app.pem'
  const dirty = walk(client.render(desk, queue))
  const save = dirty.find((node) => node.type === 'button' && textOf(walk(node)) === '保存凭证')
  assert.ok(save, '要有保存凭证按钮')
  await save.props.onClick()
  const post = requests.find((request) => request.init.method === 'POST' && request.url.endsWith('/credentials'))
  assert.ok(post, '必须 POST /credentials')
  const body = JSON.parse(post.init.body)
  assert.equal(body.githubAppId, '12345')
  assert.equal(body.githubAppInstallationId, '67890')
  assert.equal(body.githubAppPrivateKeyPath, '/srv/keys/app.pem')
  assert.equal('token' in body, false, '没填的 token 不能顺带提交空串')
})


// 唤醒消息的 source 语义（2026-12-02）。
//
// 为什么要有这条：唤醒是**机器注入**，但旧实现把 source.kind 写成 'user'，
// 会话里看起来就像人问了一句话 —— 判别「人说的」和「注入的」的插件（例如
// dsh-gokifu-compact 的 injectionKind）会把它误判成人提问。
//
// 同时只带使用者需要知道的三件事：是注入、盯哪个仓库、什么事件。
// 插件名 / 版本 / 主页属于开发者排障信息，放 watch_status / watch_doctor，不进模型上下文。
import assert from 'node:assert/strict'
import test from 'node:test'

import { tempDir } from './fixtures/tmpdir.mjs'

process.env.DSH_SUPERAGENT_STATE = tempDir('zhuli-wake-source-')
process.env.DSH_SUPERAGENT_NO_POLL = '1'
process.env.DSH_SUPERAGENT_OFFLINE = '1'

const { __test } = await import('../lib/index.js?wake-source=' + Date.now())

test('唤醒 source 是注入语义，不再是 user', () => {
  const facts = __test.wakeSourceFacts('【主理鱼】MYCF711/dsh-session-superagent 有 1 条新动态：\n#88 ...')
  assert.equal(facts.repo, 'MYCF711/dsh-session-superagent')
  assert.equal(facts.cause, 'issue')
})

test('PR 响应首行的 cause 是 pr，且仍取得到仓库（#88 不能被当成仓库名一部分）', () => {
  const facts = __test.wakeSourceFacts('【PR 响应】MYCF711/dsh-session-superagent#88 有 2 条新动态（评论只展开前 1 条）')
  assert.equal(facts.repo, 'MYCF711/dsh-session-superagent', '编号不能混进仓库名')
  assert.equal(facts.cause, 'pr')
})

test('推新 commit / 评审这类没有「条新动态」字样的文本不能被误判成 issue', () => {
  const facts = __test.wakeSourceFacts('【主理鱼】o/r 有新 commit：abc1234 作者 @someone')
  assert.equal(facts.repo, 'o/r')
  assert.notEqual(facts.cause, 'issue', '没有新动态字样时不得猜成 issue')
})

test('认不出仓库时不编造 repo 字段（宁可缺，不许猜）', () => {
  const facts = __test.wakeSourceFacts('【watch】ping')
  assert.equal(facts.repo, undefined)
  assert.equal(typeof facts.cause, 'string')
})

test('channel 标明事件来自哪个平台，为后续 qq/飞书 预留（与 cause 分开：一个说平台，一个说事件）', () => {
  const github = __test.wakeSourceFacts('【主理鱼】o/r 有 1 条新动态：', 'github')
  assert.equal(github.channel, 'github')
  assert.equal(github.cause, 'issue')
  const gitee = __test.wakeSourceFacts('【主理鱼】o/r 有 1 条新动态：', 'gitee')
  assert.equal(gitee.channel, 'gitee')
  // 未传渠道时不编造 channel 字段（旧调用点不能凭空多出一个假值）
  assert.equal(__test.wakeSourceFacts('【主理鱼】o/r 有 1 条新动态：').channel, undefined)
})

test('同会话守多个仓库时 repo 必须带（否则模型不知道该看哪个仓库）', () => {
  const a = __test.wakeSourceFacts('【主理鱼】owner/repo-a 有 1 条新动态：', 'github')
  const b = __test.wakeSourceFacts('【主理鱼】owner/repo-b 有 1 条新动态：', 'github')
  assert.equal(a.repo, 'owner/repo-a')
  assert.equal(b.repo, 'owner/repo-b')
  assert.notEqual(a.repo, b.repo)
})

test('真实 wake 发出的消息 source.kind 是 superagent-wake，且带 repo/cause', () => {
  const sent = []
  const agent = { status: 'idle', followup: (message) => sent.push(message) }
  const ctx = { agents: { get: () => agent }, get: () => null }
  const result = __test.wake(ctx, 's1', '【主理鱼】MYCF711/dsh-session-superagent 有 1 条新动态：\n#88 ...', null, 'github')
  assert.equal(result.ok, true)
  assert.equal(sent.length, 1)
  const source = sent[0].source
  assert.equal(source.kind, 'superagent-wake', '不得再写成 user')
  assert.equal(source.repo, 'MYCF711/dsh-session-superagent')
  assert.equal(source.cause, 'issue')
  assert.equal(source.channel, 'github', '渠道要标明')
  assert.equal(source.plugin, undefined, '插件名不进模型上下文')
  assert.equal(source.pluginVersion, undefined, '版本不进模型上下文')
  assert.equal(source.homepage, undefined, '链接不进模型上下文')
})

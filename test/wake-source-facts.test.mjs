// 唤醒消息的**结构化事实**（不是正文）——Hub 靠它拼 subject 分流。
//
// 2026-12-08 对抗审计打穿的一点：`wakeSourceFacts` 以前只看首行前缀
// （`【PR 响应】` → pr，其余 → issue）。但 **issue 守也会监控到 PR**，
// 那时首行仍是 `【主理鱼】…`，于是 cause 被判成 issue，
// Hub 按 `cause:issue` 规则把「PR 里的新留言」路由到 issue 会话 ——
// 用户在 PR 里等回复，会话却在处理 issue。这与「唤醒文本分不清 PR/issue」
// 是同一个问题的两个面（一个给模型看，一个给路由看）。
import assert from 'node:assert/strict'
import test from 'node:test'

import { tempDir } from './fixtures/tmpdir.mjs'

process.env.DSH_SUPERAGENT_STATE = tempDir('zhuli-wake-source-')
process.env.DSH_SUPERAGENT_NO_POLL = '1'
process.env.DSH_SUPERAGENT_OFFLINE = '1'

const mod = await import('../lib/index.js?wake-source=' + Date.now())
const facts = (text, channel = 'github') => mod.__test.wakeSourceFacts(text, channel)

test('PR 经 issue 守监控时 cause 必须是 pr（否则被路由到 issue 会话）', () => {
  const text = [
    '【主理鱼】o/r 有 1 条新动态：',
    'PR #191 [open] feat(qurwork): 接入 QuWork — @x (PR) https://gitee.com/o/r/pulls/191 未认领',
    '',
    '接下来：先读仓库 AGENTS.md。',
  ].join('\n')
  const out = facts(text)
  assert.equal(out.cause, 'pr', '结构化的 cause 也要认 PR：' + JSON.stringify(out))
  assert.equal(out.repo, 'o/r')
})

test('issue 条目仍是 issue', () => {
  const text = '【主理鱼】o/r 有 1 条新动态：\n#42 [open] 登录页白屏 — @a (issue) https://x/42\n'
  assert.equal(facts(text).cause, 'issue')
})

test('混合批次保持 issue（不能把夹着的 issue 丢进 PR 会话）', () => {
  const text = '【主理鱼】o/r 有 2 条新动态：\n#42 [open] a — @a\nPR #77 [open] b — @b\n'
  assert.equal(facts(text).cause, 'issue', '混合批次没有单一类型，保守判 issue')
})

test('PR 响应守（首行就是【PR 响应】）仍然是 pr', () => {
  assert.equal(facts('【PR 响应】o/r#88 有 1 条新动：\n').cause, 'pr')
})

test('反向：旧格式（没有 `PR #` 行首、只有行中 (PR)）不能误判成 pr', () => {
  // 兼容：旧版文本 `#7 [open] t — @a (PR) https://x/7` 没有行首标记，
  // 只看行中 `(PR)` 会把任何人都能写的标题骗成分支 —— 所以判据只认行首。
  const text = '【主理鱼】o/r 有 1 条新动态：\n#7 [open] fix (PR) — @a https://x/7\n'
  assert.equal(facts(text).cause, 'issue')
})
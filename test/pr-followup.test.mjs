// PR 守「持续跟踪」补充用例（2026-12-01）。
//
// 用户报的第 1、2 个洞：
// 1. 对方改完代码**推了新 commit 但没留言** → 旧实现水位只有评论 id，永远判 unchanged，
//    会话再也不会被叫醒；
// 2. 对方只点 **Request changes / Approve**（GitHub 上不产生 issue comment）→ 同样静默。
//
// 这里的用例分两层：
// - 纯函数（lib/pr-watch.js）：cursor 编码、commit 作者判定、review 水位、消息格式；
// - 轮询（__test.pollPrOnce）：三通道合起来到底唤不唤醒、水位推到哪。
//
// 反向用例是重点：**我们自己 push** 不能自唤醒，**升级当轮**不能重报历史评论。
import assert from 'node:assert/strict'
import test from 'node:test'

import { tempDir, assertTempStateDir } from './fixtures/tmpdir.mjs'
import {
  prCursor, parsePrCursor, commitChanged, foreignCommit, pickNewReviews, buildPrWakeText,
} from '../lib/pr-watch.js'

// ── 纯函数 ────────────────────────────────────────────────────────────────

test('prCursor / parsePrCursor 往返，且能读老格式（纯评论 id 数字）', () => {
  const encoded = prCursor({ commentId: 123, reviewId: 45, headOid: 'ABC1234' })
  assert.equal(encoded, 'p1:123:45:abc1234', 'sha 统一小写，避免大小写差异被当成新提交')
  assert.deepEqual(parsePrCursor(encoded), { commentId: 123, reviewId: 45, headOid: 'abc1234' })

  // 老状态只存了评论 id 数字：必须读得出来，否则升级当轮全部 PR 都会重报历史评论
  assert.deepEqual(parsePrCursor(100), { commentId: 100, reviewId: 0, headOid: '' })
  // v1 迁移残留（v1:…）读不出评论 id → 当成没有基线，只建基线不唤醒
  assert.deepEqual(parsePrCursor('v1:2026-11-01T00:00:00Z'), { commentId: 0, reviewId: 0, headOid: '' })
  // 脏输入不抛：人手改坏状态文件时不能让整轮轮询崩掉
  for (const bad of [null, undefined, '', 'p1:', 'p1:abc', {}, []]) {
    assert.deepEqual(parsePrCursor(bad), { commentId: 0, reviewId: 0, headOid: '' }, '脏输入：' + JSON.stringify(bad))
  }
  // 空通道也要编出合法值（否则状态房会留下数字 cursor、下一轮又判一次新鲜）
  assert.equal(prCursor({}), 'p1:0:0:-')
})

test('commitChanged：首轮不算变化，大小写不敏感', () => {
  assert.equal(commitChanged('', 'abc'), false, '还没基线时只建立基线，不能白叫醒一次')
  assert.equal(commitChanged('abc', ''), false, '上游没给 sha 时不能判成变化')
  assert.equal(commitChanged('abc', 'abc'), false)
  assert.equal(commitChanged('abc', 'ABC'), false, '同一个 sha 的大小写差异不是新提交')
  assert.equal(commitChanged('abc', 'def'), true)
})

test('foreignCommit：只认「作者不是我们」的新提交', () => {
  // 我们自己的 fork 分支：自己 push 也会改 sha，不能自唤醒
  assert.equal(foreignCommit('a1', 'b2', 'me', 'me'), false, '自己的新提交不算对方的动态')
  assert.equal(foreignCommit('a1', 'b2', '@Me  ', 'me'), false, '大小写与 @ 不敏感')
  assert.equal(foreignCommit('a1', 'b2', 'alice', 'me'), true)
  // 作者认不出（提交邮箱没关联 GitHub 账号）：这个通道对该 PR 不生效
  assert.equal(foreignCommit('a1', 'b2', '', 'me'), false)
  // sha 没变时什么都不做
  assert.equal(foreignCommit('a1', 'a1', 'alice', 'me'), false)
})

test('pickNewReviews：review 与评论各自一套 id 空间', () => {
  const reviews = [{ id: 7 }, { id: 9 }]
  assert.deepEqual(pickNewReviews(reviews, 7).map((r) => r.id), [9])
  assert.equal(pickNewReviews(reviews, 0).length, 2)
  assert.equal(pickNewReviews(reviews, 99).length, 0)
  // 不修改入参
  assert.deepEqual(reviews.map((r) => r.id), [7, 9])
})

test('buildPrWakeText：只有评论时与旧版逐字一致（回归）', () => {
  const text = buildPrWakeText({
    base: 'o/r', number: 48, title: 'fix: x', branch: 'b',
    comments: [{ author: 'alice', body: '这里漏了边界', createdAt: '2026-12-01T00:00:00Z' }],
  })
  assert.equal(text.split('\n')[0], '【PR 响应】o/r#48 有 1 条新评论')
})

test('buildPrWakeText：只有新 review 时也要说清楚评审结论与行内评论条数', () => {
  const text = buildPrWakeText({
    base: 'o/r', number: 48, title: 'fix: x', branch: 'b',
    comments: [],
    reviews: [{ author: 'alice', state: 'CHANGES_REQUESTED', submittedAt: '2026-12-01T01:00:00Z', inlineCount: 2 }],
  })
  const lines = text.split('\n')
  assert.equal(lines[0], '【PR 响应】o/r#48 有 1 条新 review')
  assert.ok(lines.includes('评审: alice（非本人） 要求修改'), '英文 state 要翻成中文：' + text)
  assert.ok(lines.some((line) => line.startsWith('行内评论: 2 条')), '要给出条数，会话才知道去 Files changed 页看')
})

test('buildPrWakeText：只有新 commit 时给出短 sha 与同步提示', () => {
  const text = buildPrWakeText({
    base: 'o/r', number: 48, title: 'fix: x', branch: 'b',
    comments: [], commit: 'abcdef1234567',
  })
  const lines = text.split('\n')
  assert.equal(lines[0], '【PR 响应】o/r#48 有 commit abcdef1')
  assert.ok(lines.some((line) => line.startsWith('新 commit: abcdef1')), text)
  assert.match(text, /先同步/)
})

test('buildPrWakeText：三通道混合时标题按顺序列全', () => {
  const text = buildPrWakeText({
    base: 'o/r', number: 48, title: 'fix: x', branch: 'b',
    comments: [{ author: 'alice', body: '看一眼' }],
    reviews: [{ author: 'bob', state: 'APPROVED', submittedAt: 'x', inlineCount: 0 }],
    commit: 'abcdef1',
  })
  assert.equal(text.split('\n')[0], '【PR 响应】o/r#48 有 1 条新评论、1 条新 review、commit abcdef1')
})

// ── 轮询集成 ──────────────────────────────────────────────────────────────

const STATE_DIR = tempDir('zhuli-pr-followup-')
process.env.DSH_SUPERAGENT_STATE = STATE_DIR
process.env.DSH_SUPERAGENT_NO_POLL = '1'
process.env.DSH_SUPERAGENT_OFFLINE = '1'
process.env.DSH_SUPERAGENT_UPDATE_OFFLINE = '1'
assertTempStateDir('pr-followup.test.mjs')

const mod = await import('../lib/index.js?pr-followup=' + Date.now())

const comment = (id, author, body = 'body ' + id) => ({
  id, author, body, createdAt: '2026-12-01T00:00:0' + (id % 10) + 'Z',
})

/** 一个 PR 的 GraphQL 形状（parsePrSearch 的输入）。 */
function prNode(row) {
  return {
    number: row.number,
    title: row.title || 'PR ' + row.number,
    isDraft: false,
    headRefName: row.headRef || 'feature',
    headRepository: { nameWithOwner: row.headRepo || 'fork/r' },
    baseRepository: { nameWithOwner: row.baseRepo || 'o/r' },
    headRefOid: row.headOid || '',
    commits: { nodes: row.headOid ? [{ commit: { oid: row.headOid, author: { user: { login: row.headAuthor || '' } } } }] : [] },
    comments: {
      nodes: (row.comments || []).map((c) => ({
        databaseId: c.id, author: { login: c.author }, createdAt: c.createdAt, body: c.body,
      })),
    },
    reviews: {
      pageInfo: { hasPreviousPage: false },
      nodes: (row.reviews || []).map((r) => ({
        databaseId: r.id, state: r.state, submittedAt: r.submittedAt || '2026-12-01T02:00:00Z',
        author: { login: r.author }, comments: { totalCount: r.inlineCount || 0 },
      })),
    },
  }
}

function deps(rows) {
  return {
    selfLogin: 'me',
    ghRun: async (file, args) => {
      const joined = (args || []).join(' ')
      const rest = joined.match(/repos\/([^/\s]+)\/([^/\s]+)\/issues\/(\d+)\/comments/)
      if (rest) {
        const row = rows.find((item) => String(item.number) === String(rest[3]))
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify(((row && row.comments) || []).map((c) => ({
            id: c.id, user: { login: c.author }, body: c.body || '', created_at: c.createdAt || '',
          }))),
        }
      }
      return { code: 0, stderr: '', stdout: JSON.stringify({ data: { search: { nodes: rows.map(prNode) } } }) }
    },
  }
}

function fakeWake(result = { ok: true }) {
  const calls = []
  const wake = (ctx, sessionId, text, settled) => {
    calls.push(text)
    if (settled) settled(result)
    return { ok: Boolean(result && result.ok) }
  }
  wake.calls = calls
  return wake
}

const entryOf = (over = {}) => ({
  id: 'pr:o/r#session-followup',
  repo: 'o/r',
  provider: 'github',
  sessionId: 'session-followup',
  kind: 'pr',
  intervalSec: 300,
  enabled: true,
  observe: false,
  audit: false,
  adversarialAudit: false,
  auditMode: 'subagent',
  goal: null,
  seenComments: {},
  watermarkVersion: 2,
  round: 0,
  obs: {},
  ...over,
})

test('对方推新 commit（评论没变）→ 唤醒；同一 sha 不重复唤醒', async () => {
  const wake = fakeWake()
  const entry = entryOf()
  const first = [{ number: 7, headOid: 'aaa1111', headAuthor: 'alice', comments: [comment(5, 'alice')] }]
  await mod.__test.pollPrOnce({}, entry, 300_000, null, { ...deps(first), wake })
  assert.equal(wake.calls.length, 1, '首次订阅把已有评论交付一次（既有行为）')
  assert.equal(parsePrCursor(entry.obs['pr:7/comment'].delivered.cursor).headOid, 'aaa1111', '交付时把 sha 记进水位')

  // 对方改了代码推上来，没有留言
  const second = [{ number: 7, headOid: 'bbb2222', headAuthor: 'alice', comments: [comment(5, 'alice')] }]
  await mod.__test.pollPrOnce({}, entry, 300_000, null, { ...deps(second), wake })
  assert.equal(wake.calls.length, 2, '只有 commit 变化也必须叫醒')
  assert.match(wake.calls[1], /新 commit/, '消息里要写清楚是对方推了代码：' + wake.calls[1])
  assert.match(wake.calls[1], /bbb2222/)
  assert.equal(parsePrCursor(entry.obs['pr:7/comment'].delivered.cursor).headOid, 'bbb2222')

  // 同一 sha 再来一轮：不能重复叫醒
  await mod.__test.pollPrOnce({}, entry, 300_000, null, { ...deps(second), wake })
  assert.equal(wake.calls.length, 2, '同一 sha 不该再唤醒一次')
})

test('我们自己 push 的新 commit 不自唤醒（head 分支在我们的 fork 上）', async () => {
  const wake = fakeWake()
  const entry = entryOf()
  await mod.__test.pollPrOnce({}, entry, 300_000, null, {
    ...deps([{ number: 7, headOid: 'aaa1111', headAuthor: 'me', comments: [comment(5, 'alice')] }]),
    wake,
  })
  assert.equal(wake.calls.length, 1)
  const before = entry.obs['pr:7/comment'].delivered.cursor

  // 自己推了一版：sha 变了，但作者是我们
  await mod.__test.pollPrOnce({}, entry, 300_000, null, {
    ...deps([{ number: 7, headOid: 'self999', headAuthor: 'me', comments: [comment(5, 'alice')] }]),
    wake,
  })
  assert.equal(wake.calls.length, 1, '自己推的提交不许把自己叫醒')
  assert.equal(entry.obs['pr:7/comment'].delivered.cursor, before, '没交付就不许推进水位')
})

test('只有新 review（Request changes，无评论）→ 唤醒，且水位推进后不重复报', async () => {
  const wake = fakeWake()
  const entry = entryOf()
  await mod.__test.pollPrOnce({}, entry, 300_000, null, {
    ...deps([{ number: 7, headOid: 'aaa1111', headAuthor: 'alice', comments: [comment(5, 'alice')] }]),
    wake,
  })
  assert.equal(wake.calls.length, 1)

  const withReview = [{
    number: 7, headOid: 'aaa1111', headAuthor: 'alice', comments: [comment(5, 'alice')],
    reviews: [{ id: 88, author: 'alice', state: 'CHANGES_REQUESTED', inlineCount: 3 }],
  }]
  await mod.__test.pollPrOnce({}, entry, 300_000, null, { ...deps(withReview), wake })
  assert.equal(wake.calls.length, 2, 'review 也必须叫醒')
  assert.match(wake.calls[1], /要求修改/, wake.calls[1])
  assert.match(wake.calls[1], /行内评论: 3 条/, wake.calls[1])
  assert.equal(parsePrCursor(entry.obs['pr:7/comment'].delivered.cursor).reviewId, 88)

  await mod.__test.pollPrOnce({}, entry, 300_000, null, { ...deps(withReview), wake })
  assert.equal(wake.calls.length, 2, '同一个 review 不许重复叫醒')
})

test('老数字水位升级：不重报历史评论，但升级当轮新增的那条要唤醒', async () => {
  const wake = fakeWake()
  const entry = entryOf({
    seenComments: { 7: 5 },
    round: 1,
    obs: {
      'pr:7/comment': {
        cursor: 5,
        delivered: { cursor: 5, round: 1, at: '2026-11-30T00:00:00Z' },
        handled: null,
        retries: 0,
        round: 1,
      },
    },
  })
  // 5 是老的，6 是升级当轮刚到的新评论
  await mod.__test.pollPrOnce({}, entry, 300_000, null, {
    ...deps([{ number: 7, headOid: 'aaa1111', headAuthor: 'alice', comments: [comment(5, 'alice'), comment(6, 'alice')] }]),
    wake,
  })
  assert.equal(wake.calls.length, 1, '有新增就要唤醒')
  assert.match(wake.calls[0], /body 6/, '新评论必须带上：' + wake.calls[0])
  assert.doesNotMatch(wake.calls[0], /body 5/, '老评论不许重报')
})

test('老数字水位升级且没有新内容：不唤醒（否则每个已订阅 PR 都会刷一次）', async () => {
  const wake = fakeWake()
  const entry = entryOf({
    seenComments: { 7: 5 },
    round: 1,
    obs: {
      'pr:7/comment': {
        cursor: 5,
        delivered: { cursor: 5, round: 1, at: '2026-11-30T00:00:00Z' },
        handled: null,
        retries: 0,
        round: 1,
      },
    },
  })
  await mod.__test.pollPrOnce({}, entry, 300_000, null, {
    ...deps([{ number: 7, headOid: 'aaa1111', headAuthor: 'alice', comments: [comment(5, 'alice')] }]),
    wake,
  })
  assert.equal(wake.calls.length, 0, '只换了 cursor 格式，不许当成新动态')
  assert.equal(parsePrCursor(entry.obs['pr:7/comment'].cursor).headOid, 'aaa1111', '升级后基线里要带上当前 sha')
})

test('无评论也无 review 的 PR：首次订阅只建基线，之后对方推新 commit 必须唤醒', async () => {
  // 红队审计 2026-12-01 P0：这条 PR 既没有讨论也没有评审，`changes === 0` 时若直接
  // continue 就不会写 obs 行 → `seen.headOid` 永远是空串 → `commitChanged('', sha)` 恒 false
  // → commit 通道对「只有代码」的 PR 永久失效。这恰恰是最常见形态。
  const wake = fakeWake()
  const entry = entryOf()
  await mod.__test.pollPrOnce({}, entry, 300_000, null, {
    ...deps([{ number: 7, headOid: 'aaa1111', headAuthor: 'alice' }]),
    wake,
  })
  assert.equal(wake.calls.length, 0, '首次订阅什么都没有，不该叫醒')
  assert.ok(entry.obs['pr:7/comment'], '但必须建立基线，否则 commit 通道永远没有起点')
  assert.equal(parsePrCursor(entry.obs['pr:7/comment'].cursor).headOid, 'aaa1111')

  await mod.__test.pollPrOnce({}, entry, 300_000, null, {
    ...deps([{ number: 7, headOid: 'bbb2222', headAuthor: 'alice' }]),
    wake,
  })
  assert.equal(wake.calls.length, 1, '只有 commit 变化也必须叫醒（这就是 P0 的修复点）')
  assert.match(wake.calls[0], /新 commit/)
})

test('升级当轮刚到的新 review 不能被当成基线吞掉', async () => {
  // 红队审计 2026-12-01 P1：迁移基线如果拿「当前 review id」对齐，升级那轮刚到的
  // Approve / Request changes 会被并进基线 → 永久丢失。
  const wake = fakeWake()
  const entry = entryOf({
    seenComments: { 7: 5 },
    round: 1,
    obs: {
      'pr:7/comment': {
        cursor: 5,
        delivered: { cursor: 5, round: 1, at: '2026-11-30T00:00:00Z' },
        handled: null,
        retries: 0,
        round: 1,
      },
    },
  })
  await mod.__test.pollPrOnce({}, entry, 300_000, null, {
    ...deps([{
      number: 7, headOid: 'aaa1111', headAuthor: 'alice',
      comments: [comment(5, 'alice')],
      reviews: [{ id: 40, author: 'alice', state: 'APPROVED', inlineCount: 0 }],
    }]),
    wake,
  })
  assert.equal(wake.calls.length, 1, '升级当轮到的 review 必须唤醒')
  assert.match(wake.calls[0], /已批准/, wake.calls[0])
})

test('v1 legacy 行（已处置）+ 升级当轮的新评论：必须唤醒，不许被 handled 吞掉', async () => {
  // 正确性审计 2026-12-01 M1：legacy 行对齐时若传「在途最新值」，`observe()` 会把
  // cursor / delivered / handled 一起写成最新 → decideWatermark 判 handled →
  // 升级当轮刚到的那条评论永久丢失（主分支原来的 `legacyCursor: seenId` 是对的）。
  const wake = fakeWake()
  const entry = entryOf({
    seenComments: { 7: 5 },
    round: 3,
    obs: {
      'pr:7/comment': {
        cursor: 'v1:2026-11-30T00:00:00Z',
        delivered: { cursor: 'v1:2026-11-30T00:00:00Z', round: 2, at: '2026-11-30T00:00:00Z' },
        handled: { cursor: 'v1:2026-11-30T00:00:00Z', round: 3, at: '2026-11-30T01:00:00Z' },
        retries: 0,
        round: 3,
        legacy: true,
      },
    },
  })
  await mod.__test.pollPrOnce({}, entry, 300_000, null, {
    ...deps([{ number: 7, headOid: 'aaa1111', headAuthor: 'alice', comments: [comment(5, 'alice'), comment(6, 'alice')] }]),
    wake,
  })
  assert.equal(wake.calls.length, 1, 'legacy 对齐不得吞掉当轮新评论')
  assert.match(wake.calls[0], /body 6/)
  assert.doesNotMatch(wake.calls[0], /body 5/, '老评论仍不许重报')
})

test('升级后先 watch_pr_ack 再轮询：commit 通道要能补上基线并继续唤醒', async () => {
  // 正确性审计 2026-12-01 m1：watch_pr_ack 只写 `p1:<评论>:<review>:-`（没有 sha），
  // 若它发生在第一次轮询之前，`needsPrCursorMigration` 会因为「已经是 p1 格式」返回 false，
  // 基线里永远没有 sha → 这条 PR 的 commit 通道永久失效。
  const wake = fakeWake()
  const entry = entryOf({
    seenComments: { 7: 7 },
    round: 3,
    obs: {
      'pr:7/comment': {
        cursor: 'p1:7:0:-',
        delivered: { cursor: 5, round: 1, at: '2026-11-30T00:00:00Z' },
        handled: { cursor: 'p1:7:0:-', round: 3, at: '2026-11-30T01:00:00Z' },
        retries: 0,
        round: 3,
      },
    },
  })
  const base = [{ number: 7, headOid: 'aaa1111', headAuthor: 'alice', comments: [comment(7, 'alice')] }]
  await mod.__test.pollPrOnce({}, entry, 300_000, null, { ...deps(base), wake })
  assert.equal(wake.calls.length, 0, '首轮无新动态不该唤醒')
  assert.equal(parsePrCursor(entry.obs['pr:7/comment'].cursor).headOid, 'aaa1111', '必须把 sha 补进基线')

  await mod.__test.pollPrOnce({}, entry, 300_000, null, {
    ...deps([{ number: 7, headOid: 'bbb2222', headAuthor: 'alice', comments: [comment(7, 'alice')] }]),
    wake,
  })
  assert.equal(wake.calls.length, 1, '补上基线之后对方再推 commit 必须能唤醒')
  assert.match(wake.calls[0], /新 commit/)
})

test('itemTrace 对 PR 行只暴露评论 id，不是 p1 复合串（面板时间线要能显示）', async () => {
  // 正确性审计 2026-12-01 m2：`itemTrace` 绕过 seenComments 投影直接读 obs 行，
  // 于是客户可见的水位变成 `p1:12:88:abc`，面板把它当时间戳展示。
  const { itemTrace } = await import('../lib/watch.js')
  const trace = itemTrace({
    repo: 'o/r',
    obs: {
      'pr:7/comment': {
        cursor: 'p1:12:88:abc',
        delivered: { cursor: 'p1:12:88:abc', round: 2, at: '2026-11-30T00:00:00Z' },
        handled: { cursor: 'p1:12:88:abc', round: 3, at: '2026-11-30T01:00:00Z' },
        round: 3,
      },
    },
  }, 7)
  assert.equal(trace.seen, 12, '对外只给评论 id：' + JSON.stringify(trace.seen))
})

test('截断场景：commit 与 review 已经整条写进消息，交付后不再重复', async () => {
  const wake = fakeWake()
  const entry = entryOf()
  const comments = Array.from({ length: 12 }, (_, i) => comment(i + 1, 'alice'))
  const rows = [{
    number: 7, headOid: 'aaa1111', headAuthor: 'alice', comments,
    reviews: [{ id: 90, author: 'alice', state: 'APPROVED', inlineCount: 0 }],
  }]
  await mod.__test.pollPrOnce({}, entry, 300_000, null, { ...deps(rows), wake })
  const delivered = parsePrCursor(entry.obs['pr:7/comment'].delivered.cursor)
  assert.equal(delivered.commentId, 10, '评论只推进到展开的第 10 条')
  assert.equal(delivered.reviewId, 90, 'review 整条已写进消息，可以推进')
  assert.equal(delivered.headOid, 'aaa1111')
  // 第二轮：只剩没展开的 11/12，review / commit 不该再出现
  await mod.__test.pollPrOnce({}, entry, 300_000, null, { ...deps(rows), wake })
  assert.equal(wake.calls.length, 2)
  assert.doesNotMatch(wake.calls[1], /新 review/, 'review 已交付，不许重报')
  assert.doesNotMatch(wake.calls[1], /新 commit/, 'sha 已交付，不许重报')
  assert.match(wake.calls[1], /body 11/)
})
// GitLab 守的**生产调用链**用例（2026-12-11 评审 P0-1 / P0-2）。
//
// 为什么单列：test/gitlab-spec.test.mjs 打的是 `formatWatchText` 纯函数，走不到
// `lib/index.js` 的 wakeOptions；而 wakeOptions 里曾同时有两个 `provider` 键，
// 后者覆盖前者，于是 GitLab 守的正文写着「写回 GitHub」——纯函数用例全绿。
// 这里从 `__test.pollWithItems` 入口走一遍真实拼装，钉住正文与水位键。
import assert from 'node:assert/strict'
import test from 'node:test'

import { tempDir } from './fixtures/tmpdir.mjs'

process.env.DSH_SUPERAGENT_STATE = tempDir('zhuli-gitlab-wake-chain-')
process.env.DSH_SUPERAGENT_NO_POLL = '1'
process.env.DSH_SUPERAGENT_OFFLINE = '1'

const { __test, apply } = await import('../lib/index.js?gitlab-wake-chain=' + Date.now())
const { issueCursor } = await import('../lib/rooms/data-provider.js')
const { DEFAULT_ACK_LABEL_GITLAB } = await import('../lib/gitlab.js')

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const parsed = (items) => ({ status: 200, etag: null, body: JSON.stringify(items) })
const HOST = 'gitlab.example.com'

/** GitLab 条目（normalizeGitlabItem 的产物形状）。 */
const gitlabItem = (number, over = {}) => ({
  number: String(number),
  title: 't' + number,
  body: '',
  state: 'open',
  state_reason: null,
  user: { login: 'alice' },
  labels: [],
  assignees: [],
  comments: 0,
  html_url: 'https://' + HOST + '/g/p/-/issues/' + number,
  created_at: '2026-12-01T00:00:00Z',
  updated_at: '2026-12-01T00:00:00Z',
  ...over,
})

const mergeItem = (number, over = {}) => gitlabItem(number, {
  pull_request: { url: 'https://' + HOST + '/g/p/-/merge_requests/' + number },
  html_url: 'https://' + HOST + '/g/p/-/merge_requests/' + number,
  ...over,
})

function makeCtx() {
  const agent = { status: 'idle', followup: () => {} }
  return {
    tools: { register() {} },
    webServer: { register: () => () => {} },
    agents: { currentInitiator: () => ({ id: 's1' }), get: () => agent },
    get: () => null,
    effect: (fn) => fn(),
    inject: () => {},
  }
}

function makeEntry(id, over = {}) {
  const entry = {
    id,
    repo: 'g/p',
    provider: 'gitlab',
    host: HOST,
    sessionId: 's1',
    intervalSec: 60,
    enabled: true,
    observe: false,
    ackLabel: DEFAULT_ACK_LABEL_GITLAB,
    batchLimit: 5,
    wakeTimes: [],
    history: [],
    filters: { labels: [], ignoreLabels: [], skipBots: false, skipDrafts: true, skipClosed: true },
    watermarkVersion: 2,
    round: 1,
    obs: {},
    ...over,
  }
  const state = __test.readState()
  state.watchers = state.watchers || {}
  state.watchers[entry.id] = entry
  __test.writeState(state)
  return entry
}

function captureWake(sent) {
  return (ctx, sessionId, text, onSettled) => {
    sent.push(text)
    if (onSettled) onSettled({ ok: true })
    return { ok: true }
  }
}

/**
 * 把网络钉死成 404：本文件验的是**文本与水位**，不验 REST。
 * `fetchLastComments` 失败会走「宁可多叫一次也不能静默」的分支，正好覆盖生产路径。
 */
function stubFetch404(t) {
  const original = globalThis.fetch
  globalThis.fetch = async () => ({ ok: false, status: 404, text: async () => '{"message":"404 Not Found"}' })
  t.after(() => { globalThis.fetch = original })
}

test('GitLab 守的唤醒正文说「写回 GitLab」，不是「写回 GitHub」（生产链）', async (t) => {
  stubFetch404(t)
  const ctx = makeCtx()
  apply(ctx)
  const sent = []
  const entry = makeEntry('gitlab:' + HOST + '/g/p#s1')

  await __test.pollWithItems(ctx, entry, 60000, parsed([gitlabItem(1)]), null, { wake: captureWake(sent) })
  await wait(30)

  assert.equal(sent.length, 1, '新条目应该唤醒一次')
  assert.match(sent[0], /写回 GitLab（网页或 API 都行）/, '收尾行必须按 provider 说：' + sent[0])
  assert.equal(/写回 GitHub/.test(sent[0]), false, 'GitLab 守不许被叫去写回 GitHub')
})

test('issue #5 与 MR !5 同号并存：各占一个水位槽位，内容不变时不重复唤醒', async (t) => {
  stubFetch404(t)
  const ctx = makeCtx()
  apply(ctx)
  const sent = []
  const entry = makeEntry('gitlab:' + HOST + '/g/p#s1-dup')
  const items = [gitlabItem(5), mergeItem(5)]

  await __test.pollWithItems(ctx, entry, 60000, parsed(items), null, { wake: captureWake(sent) })
  await wait(30)
  assert.equal(sent.length, 1, '首轮只唤醒一次（两条同号条目合并成一批）')
  assert.ok(entry.obs['issue:5'], 'issue 占 issue:5 槽位')
  assert.ok(entry.obs['pr:5'], 'MR 占 pr:5 槽位（否则下一轮互相覆盖）')
  assert.notEqual(entry.obs['issue:5'].delivered.cursor, entry.obs['pr:5'].delivered.cursor,
    '同号不同物，两条的指纹必须不同')

  // 同样的列表再来两轮：一条字节都没变，绝不能再叫
  await __test.pollWithItems(ctx, entry, 60000, parsed(items), null, { wake: captureWake(sent) })
  await wait(30)
  await __test.pollWithItems(ctx, entry, 60000, parsed(items), null, { wake: captureWake(sent) })
  await wait(30)
  assert.equal(sent.length, 1, '内容未变化时重复轮询不许再唤醒：' + sent.length + ' 次')
})

test('升级迁移：旧状态里的 issue:5 行（其实是 MR）搬到 pr:5，历史水位保留、不重报', async (t) => {
  stubFetch404(t)
  const ctx = makeCtx()
  apply(ctx)
  const sent = []
  const mr = mergeItem(5)
  const cursor = issueCursor(mr, { ackLabel: DEFAULT_ACK_LABEL_GITLAB })
  // 2.0.123 之前所有条目都记在 issue:N：这行就是老 GitLab 守的历史水位
  const entry = makeEntry('gitlab:' + HOST + '/g/p#s1-migrate', {
    obs: {
      'issue:5': {
        cursor,
        delivered: { cursor, round: 1, at: '2026-12-01T00:00:00Z' },
        handled: { cursor, round: 2, at: '2026-12-01T00:10:00Z' },
        retries: 0,
        round: 1,
      },
    },
  })

  await __test.pollWithItems(ctx, entry, 60000, parsed([mr]), null, { wake: captureWake(sent) })
  await wait(30)

  assert.equal(sent.length, 0, '迁移后旧水位仍然对得上，不许重报一轮')
  assert.ok(!entry.obs['issue:5'], '旧的 issue:5 行必须搬走，否则新 pr:5 与它会各判各的')
  assert.ok(entry.obs['pr:5'], '搬到 pr:5')
  assert.equal(entry.obs['pr:5'].delivered.cursor, cursor, '水位语义原样保留')
})

test('ack 键：GitLab 的 MR 与 issue 分开认；GitHub / Gitee 的键一个字节不变', async () => {
  const { ackKeyFor } = __test
  const gitlab = { provider: 'gitlab', host: HOST, obs: { 'pr:9': { delivered: { cursor: 'x' } } } }

  assert.equal(ackKeyFor(gitlab, '9', 'pull'), 'pr:9', '显式 kind:pull → MR 槽位')
  assert.equal(ackKeyFor(gitlab, '9', 'issue'), 'issue:9', '显式 kind:issue → issue 槽位')
  assert.equal(ackKeyFor(gitlab, '9', undefined), 'pr:9', '没说 kind 时按唯一存在的槽位认（本轮被唤醒的是 MR）')
  assert.equal(ackKeyFor({ provider: 'gitlab', obs: {} }, '9', 'pull'), 'pr:9')
  assert.equal(ackKeyFor({ provider: 'gitlab', obs: {} }, '9', undefined), 'issue:9', '两个槽位都不存在时按 issue')

  // 向后兼容：GitHub / Gitee 的键形状与以前完全一致（升级后历史水位不受影响）
  for (const provider of ['github', 'gitee', undefined]) {
    assert.equal(ackKeyFor({ provider }, 9, 'pull'), 'issue:9', 'GitHub/Gitee 的键不变：' + provider)
    assert.equal(ackKeyFor({ provider }, 9, undefined), 'issue:9', 'GitHub/Gitee 的键不变：' + provider)
  }
})

test('面板条目追踪认得 GitLab 的 pr:N 水位行（与 GitHub/Gitee 的 pr:N/comment 是两种形状）', async () => {
  const { itemTrace } = await import('../lib/watch.js')
  const trace = itemTrace({ obs: { 'pr:5': { delivered: { cursor: 'h:abc', at: '2026-12-01T00:00:00Z' } } } }, 5)
  assert.ok(trace, '应能追踪到条目')
  assert.equal(trace.seen, 'h:abc', 'GitLab MR 的水位要能从 pr:N 读出来')
  // 既有形状不许回归
  const legacy = itemTrace({ obs: { 'pr:5/comment': { delivered: { cursor: 'p1:7:0:sha', at: '2026-12-01T00:00:00Z' } } } }, 5)
  assert.equal(legacy.seen, 7, 'GitHub/Gitee PR 的复合 cursor 仍只暴露评论 id')
})

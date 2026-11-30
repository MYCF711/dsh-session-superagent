import assert from 'node:assert/strict'
import test from 'node:test'

import { tempDir, assertTempStateDir } from './fixtures/tmpdir.mjs'
import {
  buildAuthorAwareResult,
  commentVerdict,
  filterComments,
  hasOutboxMarkerBody,
  isOwnAppComment,
  loginInList,
  newestComment,
  normalizeLoginList,
  toCommentRecord,
} from '../lib/rooms/comment-filter.js'
import { filterReason, mergeFilters, normalizeFilters } from '../lib/watch.js'

process.env.DSH_SUPERAGENT_STATE = tempDir('zhuli-comment-filters-')
process.env.DSH_SUPERAGENT_NO_POLL = '1'
process.env.DSH_SUPERAGENT_OFFLINE = '1'
process.env.DSH_SUPERAGENT_UPDATE_OFFLINE = '1'
assertTempStateDir('comment-filters.test.mjs')

const mod = await import('../lib/index.js?comment-filters=' + Date.now())
const { __test } = mod

const ctx = {
  agents: { get: () => ({ status: 'idle' }), currentInitiator: () => ({ id: 'session-comment-filters' }) },
  get: () => null,
}

const NOW = Date.now()
const atMin = (offset) => new Date(NOW + offset * 60000).toISOString()
const HUMAN = atMin(-30)
const HUMAN2 = atMin(-20)
const BOT = atMin(-10)
const BOT_NEWER = atMin(-5)
const MARKER = '<!-- dsh-outbox:ack:abc123 -->'

// ── 纯函数 ────────────────────────────────────────────────────────────────

test('名单归一化：去 @、去空白、大小写不敏感去重、非字符串丢弃', () => {
  assert.deepEqual(normalizeLoginList(['@Bob', ' bob ', 'alice', null, 42, '']), ['Bob', 'alice'])
  assert.equal(loginInList('BOB', ['bob']), true)
  assert.equal(loginInList('', ['bob']), false)
  assert.equal(normalizeLoginList(Array.from({ length: 80 }, (_, i) => 'u' + i)).length, 50, '名单有条数上限')
})

test('评论归一化：GraphQL / REST 两种形状都能吃，坏时间不当作评论', () => {
  assert.deepEqual(
    toCommentRecord({ databaseId: 3, author: { login: 'a', __typename: 'User', id: 77 }, createdAt: HUMAN, body: 'x' }),
    { login: 'a', id: 3, userId: 77, at: HUMAN, body: 'x', type: 'User' },
  )
  assert.deepEqual(
    toCommentRecord({ id: 4, user: { login: 'b', type: 'Bot', id: 88 }, created_at: BOT, body: 'y' }),
    { login: 'b', id: 4, userId: 88, at: BOT, body: 'y', type: 'Bot' },
  )
  assert.equal(toCommentRecord(null), null)
  // 时间不可解析时保留记录但 at=null：批量过滤会跳过它，而不是把整批判成失败。
  assert.equal(toCommentRecord({ login: 'a', at: 'not-a-date' }).at, null)
})

test('自身 App 评论：bot 账号 / bot id / Outbox marker 三条都认，别家 bot 不认', () => {
  assert.equal(isOwnAppComment({ login: 'my-app[bot]', body: '' }, { appBot: { login: 'My-App[bot]', id: 9 } }), true)
  // 可靠元数据是**作者用户 id**，不是评论 id：改名后仍能认出。
  assert.equal(isOwnAppComment({ login: 'renamed-bot', userId: 9, body: '' }, { appBot: { login: 'x', id: 9 } }), true)
  assert.equal(isOwnAppComment({ login: 'someone', id: 9, body: '' }, { appBot: { login: 'x', id: 9 } }), false,
    '评论 id 不能拿来比 bot 用户 id')
  assert.equal(isOwnAppComment({ login: 'someone', body: 'reply\n\n' + MARKER }), true)
  assert.equal(isOwnAppComment({ login: 'other-bot[bot]', body: 'unrelated' }), false)
  assert.equal(hasOutboxMarkerBody(MARKER), true)
  assert.equal(hasOutboxMarkerBody('dsh-outbox 只是想提一句'), false)
})

test('单条判定与批量过滤：被排除的评论者、自身 App 评论都有可追溯原因', () => {
  assert.equal(commentVerdict({ login: 'noisy', at: HUMAN, body: '' }, { ignoreCommenters: ['Noisy'] }).reason, '评论者已排除: @noisy')
  const { allowed, ignored } = filterComments([
    { login: 'noisy', at: HUMAN, body: 'noise' },
    { login: 'helper', at: HUMAN2, body: 'help' },
    { login: 'my-app[bot]', at: BOT, body: 'ack\n\n' + MARKER },
  ], { ignoreCommenters: ['noisy'], appBot: { login: 'my-app[bot]', id: 1 } })
  assert.deepEqual(allowed.map((comment) => comment.login), ['helper'])
  assert.deepEqual(ignored.map((comment) => comment.reason), ['评论者已排除: @noisy', '本插件自己发的评论'])
})

test('取最新合格评论：bot 评论排在人类评论之后时，人类那条仍然合格', () => {
  const result = buildAuthorAwareResult({
    discussion: [
      { login: 'helper', at: HUMAN, body: 'first' },
      { login: 'my-app[bot]', at: BOT_NEWER, body: 'ack\n\n' + MARKER },
    ],
    options: { appBot: { login: 'my-app[bot]', id: 2 } },
  })
  assert.equal(result.ok, true)
  assert.equal(result.at, HUMAN, '最新合格评论必须是人类那条，不能被后面的 bot 回评顶掉')
  assert.deepEqual(result.channels, [{ at: HUMAN }], 'channels 只放时间：条数变化不能造出新 cursor')
  assert.equal(result.filtered, 1)
  assert.equal(newestComment([{ login: 'a', at: HUMAN }, { login: 'b', at: BOT }]).at, BOT)
})

test('全被过滤时 at 为 null；任意一路失败时 ok=false（宁可这轮不唤醒）', () => {
  const empty = buildAuthorAwareResult({
    discussion: [{ login: 'noisy', at: BOT, body: 'x' }],
    options: { ignoreCommenters: ['noisy'] },
  })
  assert.equal(empty.ok, true)
  assert.equal(empty.at, null)
  const failed = buildAuthorAwareResult({ ok: false, discussion: [] })
  assert.equal(failed.ok, false)
  assert.equal(failed.at, null)
})

test('排除创建者与排除评论者是两个独立维度（filterReason）', () => {
  const filters = normalizeFilters({ ignoreAuthors: ['@BotUser'], ignoreCommenters: ['noisy'] })
  assert.equal(filterReason({ user: { login: 'botuser' }, state: 'open', labels: [] }, filters), '排除创建者: @botuser')
  assert.equal(filterReason({ user: { login: 'human' }, state: 'open', labels: [] }, filters), null, '评论者名单不影响创建者')
  // 排除优先于白名单（与 ignoreLabels 优先于 labels 同一口径）：同时点名时排除赢。
  const both = mergeFilters(filters, { allowAuthors: ['botuser'] })
  assert.equal(filterReason({ user: { login: 'botuser' }, state: 'open', labels: [] }, both), '排除创建者: @botuser',
    '同时出现在白名单与排除名单时，排除优先')
  assert.equal(filterReason({ user: { login: 'alice' }, state: 'open', labels: [] }, both), '作者不在名单: @alice',
    '白名单外的作者仍按白名单过滤（排除名单只负责「排除优先」，不放宽白名单）')
  // 部分更新不能清掉另外两项
  const merged = mergeFilters(filters, { ignoreCommenters: ['other'] })
  assert.deepEqual(merged.ignoreAuthors, ['BotUser'])
  assert.deepEqual(merged.ignoreCommenters, ['other'])
})

// ── 评论探针（作者感知模式）────────────────────────────────────────────────

const BASE = atMin(-60)
function makeEntry(extra = {}) {
  return {
    id: 'acme/filters#session-comment-filters',
    repo: 'acme/filters', provider: 'github', sessionId: 'session-comment-filters',
    enabled: true, observe: false, seen: {}, cursor: BASE, lastReported: {}, wakeTimes: [],
    filters: { ...normalizeFilters(), onlyNewComments: true },
    batchLimit: 5, maxWakesPerHour: 6, sessionMaxWakes: 12,
    ...extra,
  }
}

function makeItem(number = 1, extra = {}) {
  return {
    number, title: '条目 ' + number, state: 'open', updated_at: atMin(-90),
    user: { login: 'octocat' }, labels: [], assignees: [], comments: 1,
    html_url: 'https://github.com/acme/filters/issues/' + number,
    ...extra,
  }
}

function parsed(items, etag = 'W/"n"') {
  return { status: 200, etag, body: JSON.stringify(items) }
}

function probePayload(number, nodes, totalCount = nodes.length) {
  return {
    data: {
      repository: {
        i0: {
          number,
          comments: {
            totalCount,
            nodes: nodes.map((node, index) => ({
              databaseId: node.id ?? 1000 + index,
              author: { login: node.login, __typename: node.type || 'User' },
              createdAt: node.at,
              body: node.body || '',
            })),
          },
        },
      },
    },
  }
}

/** 作者感知探针的假 gh：GraphQL 回窗口，PR review 回 REST 列表，issue 评论 REST 只做兜底。 */
function awareDeps({ nodes = [], review = [], graphqlFails = false, restFails = false } = {}) {
  const calls = []
  return {
    calls,
    ghRun: async (_file, args) => {
      calls.push(args)
      if (args.includes('graphql')) {
        if (graphqlFails) return { code: 1, stdout: '', stderr: 'graphql down' }
        return { code: 0, stderr: '', stdout: JSON.stringify(probePayload(1, nodes)) }
      }
      if (args.some((arg) => String(arg).includes('/pulls/'))) {
        if (restFails) return { code: 1, stdout: '', stderr: 'review down' }
        return { code: 0, stderr: '', stdout: JSON.stringify(review) }
      }
      if (args.some((arg) => String(arg).includes('/issues/'))) {
        if (restFails) return { code: 1, stdout: '', stderr: 'comments down' }
        return { code: 0, stderr: '', stdout: nodes.map((node) => JSON.stringify({ id: node.id ?? 1, login: node.login, type: node.type || 'User', at: node.at, body: node.body || '' })).join('\n') }
      }
      throw new Error('意外 gh 调用：' + args.join(' '))
    },
    wake: async (_ctx, _session, message, done) => {
      calls.push(message)
      done({ ok: true })
    },
  }
}

async function poll(entry, items, deps) {
  await __test.pollWithItems(ctx, entry, 60000, parsed(items), null, deps)
  // 唤醒结算是异步的（wake 回调 -> settleWakeResult 里的 recordRuntimeDelivery 有 await），
  // 要让出事件循环才能读到 delivered/handled 行。
  await new Promise((resolve) => setTimeout(resolve, 120))
}

test('排除评论者：整批只有被排除的人说话 -> 不唤醒、不推水位、有一行可追溯原因', async () => {
  const entry = makeEntry({ filters: { ...normalizeFilters(), onlyNewComments: true, ignoreCommenters: ['noisy'] } })
  const state = __test.readState()
  state.watchers[entry.id] = entry
  __test.writeState(state)
  const deps = awareDeps({ nodes: [{ login: 'noisy', at: BOT }] })
  await poll(entry, [makeItem()], deps)
  assert.equal(entry.deferReason, null)
  assert.equal(entry.filterCounts['评论者已排除: @noisy'], 1)
  assert.ok(entry.filteredLog.some((row) => row.reason === '评论者已排除: @noisy'), '被过滤要有原因')
  assert.equal(entry.obs['issue:1'], undefined, '不唤醒就不该出现该条的交付/处置行')
  assert.equal(deps.calls.filter((args) => !Array.isArray(args)).length, 0, '不该发生唤醒')
})

test('排除评论者：同批里还有人类评论 -> 仍然唤醒一次，水位推到人类评论时间', async () => {
  const entry = makeEntry({ filters: { ...normalizeFilters(), onlyNewComments: true, ignoreCommenters: ['noisy'] } })
  const state = __test.readState()
  state.watchers[entry.id] = entry
  __test.writeState(state)
  const deps = awareDeps({ nodes: [{ login: 'noisy', at: BOT_NEWER }, { login: 'helper', at: HUMAN2 }] })
  await poll(entry, [makeItem()], deps)
  const messages = deps.calls.filter((item) => typeof item === 'string')
  assert.equal(messages.length, 1, '同批只唤醒一次')
  assert.ok(entry.obs['issue:1'].delivered, '唤醒成功后要写交付回执')
})

test('自身 App 评论不造成自唤醒：marker 回评之后同一批的人类评论只唤醒一次，下一轮不再唤醒', async () => {
  const entry = makeEntry({ filters: { ...normalizeFilters(), onlyNewComments: true, commentIdentity: 'app' } })
  const state = __test.readState()
  state.watchers[entry.id] = entry
  __test.writeState(state)
  const nodes = [
    { login: 'helper', at: HUMAN, body: '请看这个' },
    { login: 'my-app[bot]', at: BOT_NEWER, body: '已处理\n\n' + MARKER },
  ]
  const first = awareDeps({ nodes })
  await poll(entry, [makeItem()], first)
  assert.equal(first.calls.filter((item) => typeof item === 'string').length, 1, '人类评论仍要唤醒一次')
  const deliveredAt = entry.obs['issue:1'].delivered.at

  const second = awareDeps({ nodes })
  await poll(entry, [makeItem()], second)
  assert.equal(second.calls.filter((item) => typeof item === 'string').length, 0,
    '同一份评论状态不能再唤醒：这就是自唤醒回环')
  assert.equal(entry.obs['issue:1'].delivered.at, deliveredAt, '水位不能被后面的 bot 评论推动')
})

test('自身 App 评论在后、人类评论在前：新 cursor 只由人类评论时间决定', async () => {
  const entry = makeEntry({ filters: { ...normalizeFilters(), onlyNewComments: true, commentIdentity: 'app' } })
  const deps = awareDeps({ nodes: [
    { login: 'my-app[bot]', at: BOT, body: 'note\n\n' + MARKER },
    { login: 'helper', at: HUMAN, body: 'hi' },
  ] })
  await poll(entry, [makeItem()], deps)
  const cursor = entry.obs['issue:1'].delivered.cursor
  // cursor 是 channels 的哈希；用同一份「人类评论」直接算一遍，必须相等。
  const { createHash } = await import('node:crypto')
  const expected = 'c:' + createHash('sha256').update(JSON.stringify([{ at: HUMAN }])).digest('hex').slice(0, 20)
  assert.equal(cursor, expected, 'bot 评论的时间/条数不许进入 cursor')
})

test('作者感知探针失败：不唤醒、不推水位，并清掉 ETag 强制下轮重取', async () => {
  const entry = makeEntry({ filters: { ...normalizeFilters(), onlyNewComments: true, ignoreCommenters: ['noisy'] }, etag: 'W/"old"' })
  const deps = awareDeps({ graphqlFails: true, restFails: true })
  await poll(entry, [makeItem()], deps)
  assert.equal(entry.deferReason, null)
  assert.equal(entry.filterCounts['评论获取失败'], 1)
  assert.equal(entry.obs['issue:1'], undefined)
  assert.equal(entry.etag, undefined, '失败轮不能提交 ETag')
})

test('没配排除名单、也没选 App 身份时，仍走原来的严格探针（不多查、不改 cursor 形状）', async () => {
  const entry = makeEntry()
  const calls = []
  await poll(entry, [makeItem()], {
    ghRun: async (_file, args) => {
      calls.push(args)
      if (!args.includes('graphql')) throw new Error('只该查一条 GraphQL')
      return { code: 0, stderr: '', stdout: JSON.stringify({
        data: { repository: { i0: { number: 1, comments: { totalCount: 1, nodes: [{ author: { login: 'helper' }, createdAt: HUMAN }] } } } },
      }) }
    },
  })
  const graphql = calls.find((args) => args.includes('graphql')).join(' ')
  assert.ok(graphql.includes('comments(last: 1)'), '老探针窗口仍是 1 条：不能给没配过滤的守加负载')
  assert.equal(entry.observe, false)
})


test('Gitee 排除评论者：只有被排除的人说话时不唤醒，且留下一行原因', async () => {
  const entry = makeEntry({
    id: 'gitee:acme/filters#session-comment-filters', provider: 'gitee',
    filters: { ...normalizeFilters(), onlyNewComments: true, ignoreCommenters: ['noisy'] },
  })
  const live = __test.readState()
  live.watchers[entry.id] = entry
  __test.writeState(live)
  const calls = []
  const fetchImpl = async (url) => {
    calls.push(url)
    return { ok: true, status: 200, text: async () => JSON.stringify([{ id: 1, created_at: BOT, user: { login: 'noisy' }, body: 'ss' }]) }
  }
  await poll(entry, [makeItem()], { fetchImpl })
  assert.equal(entry.filterCounts['评论者已排除: @noisy'], 1)
  assert.ok(entry.filteredLog.some((row) => row.reason === '评论者已排除: @noisy'))
  assert.equal(entry.obs['issue:1'], undefined)
  assert.equal(calls.filter((url) => String(url).includes('comment_type=pr_comment')).length, 0)
})

test('Gitee 排除评论者：人类评论排在后面时仍唤醒', async () => {
  const entry = makeEntry({
    id: 'gitee:acme/filters#session-comment-filters', provider: 'gitee',
    filters: { ...normalizeFilters(), onlyNewComments: true, ignoreCommenters: ['noisy'] },
  })
  const live = __test.readState()
  live.watchers[entry.id] = entry
  __test.writeState(live)
  const fetchImpl = async () => ({
    ok: true, status: 200,
    text: async () => JSON.stringify([{ id: 2, created_at: HUMAN2, user: { login: 'helper' }, body: 'help' }]),
  })
  const deps = { fetchImpl, wake: async (_ctx, _session, _message, done) => { done({ ok: true }) } }
  await poll(entry, [makeItem()], deps)
  assert.ok(entry.obs['issue:1'].delivered, '人类评论必须能唤醒')
})


test('自身 App 评论判定：id 未知时不能把 null 当 0 误杀人类评论', () => {
  // 真机复现：appBot 只有 login（id=null，来自 /app 推导），人类评论没有 user id
  // → Number(null)===Number(undefined)===0 时曾把人类评论判成自身 App 评论。
  assert.equal(isOwnAppComment({ login: 'Woisol', userId: null, body: 'hi' }, { appBot: { login: 'wy-whale[bot]', id: null } }), false)
  assert.equal(isOwnAppComment({ login: 'Woisol', body: 'hi' }, { appBot: { login: 'wy-whale[bot]', id: null } }), false)
})


test('自身 App 评论：REST 的 <slug>[bot] 与 GraphQL 的 <slug>+Bot 都认，同名真人账号不认', () => {
  const appBot = { login: 'wy-whale[bot]', id: null }
  assert.equal(isOwnAppComment({ login: 'wy-whale[bot]', type: 'Bot', body: 'x' }, { appBot }), true)
  assert.equal(isOwnAppComment({ login: 'wy-whale', type: 'Bot', body: 'x' }, { appBot }), true,
    'GraphQL 里 App bot 的 login 没有 [bot] 后缀（真机实测）')
  assert.equal(isOwnAppComment({ login: 'wy-whale', type: 'User', body: 'x' }, { appBot }), false,
    '同名真人账号不能被当成 App')
  assert.equal(isOwnAppComment({ login: 'wy-whale-bot', type: 'Bot', body: 'x' }, { appBot }), false)
})


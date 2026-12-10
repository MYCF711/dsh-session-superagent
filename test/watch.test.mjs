import test from 'node:test'
// 审核 T30：这些用例会改 process.env.DSH_SUPERAGENT_STATE 却从不还原 ——
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'

import { decodeBody } from '../lib/body.js'
import { assertTempStateDir, tempDir } from './fixtures/tmpdir.mjs'
import * as watchModule from '../lib/watch.js'
import {
  linkedPrNote,
  pickLinkedPullRequests,
  TRIAGE_SIGNALS,
  assignmentNote,
  priorityScore,
  classifyGhError,
  parseGhInclude,
  accessNote,
  pickSuggestion,
  mergeWakeTexts,
  msUntilActiveWindow,
  nextWaketimeAt,
  bumpDailyWakes,
  busierThanUsual,
  countCapped,
  dailySummary,
  durationText,
  pushEvent,
  repoBadges,
  stalenessNote,
  sessionWakesLastHour,
  splitBatch,
  statusView,
  silentStreak,
  shouldRunCleanup,
  suggestSessionCap,
  summarizeByRepo,
  stateReasonNote,
  repoStructureNote,
  buildCommentBatchQuery,
  commentSummaryLine,
  parseCommentBatch,
  countReasons,
  jitterMs,
  retryAfterMs,
  throttleDelayMs,
  applyWatcherAction, batchFresh, decideWake, formatWatchText,
  hasAckLabel,
  itemTrace, nextDelayMs, normalizeFilters, passesFilters, pruneWakeTimes, isUnsafePattern, resolveTarget,
  inActiveHours, mergePollResult, filterReason, pushFiltered, DEFAULT_FILTERS,
  staleWorktrees, worktreePlan,
} from '../lib/watch.js'
import { partitionItems, splitFresh, advanceSeen, recordReported, pruneSeen, newestUpdatedAt } from './fixtures/legacy-watermark.mjs'

const item = (number, updatedAt) => ({ number, updated_at: updatedAt, state: 'open', title: `t${number}`, html_url: `https://x/${number}`, user: { login: 'me' } })

test('empty state reports every item as news', () => {
  const items = [item(1, '2026-01-01T00:00:00Z'), item(2, '2026-01-02T00:00:00Z')]
  assert.equal(splitFresh(items, {}).length, 2)
})

test('per-item watermark suppresses the item it already reported', () => {
  const items = [item(2, '2026-01-02T00:00:00Z')]
  const state = { seen: { 2: '2026-01-02T00:00:00Z' } }
  assert.equal(splitFresh(items, state).length, 0, 'the same updated_at is not news')
})

test('a newer update on a seen item is news again', () => {
  const items = [item(2, '2026-01-03T00:00:00Z')]
  const state = { seen: { 2: '2026-01-02T00:00:00Z' } }
  assert.equal(splitFresh(items, state).length, 1)
})

test('the global cursor only floors never-seen items', () => {
  const items = [item(5, '2026-01-05T00:00:00Z')]
  assert.equal(splitFresh(items, { cursor: '2026-01-06T00:00:00Z' }).length, 0)
  assert.equal(splitFresh(items, { cursor: '2026-01-04T00:00:00Z' }).length, 1)
})

test('advanceSeen records each reported item and keeps old keys', () => {
  const next = advanceSeen({ 1: 'a' }, [item(2, 'b'), item(3, 'c')])
  assert.deepEqual(next, { 1: 'a', 2: 'b', 3: 'c' })
})

test('decideWake refuses a running agent and allows an idle one', () => {
  assert.equal(decideWake('running').ok, false)
  assert.match(decideWake('running').reason, /busy/)
  assert.equal(decideWake('idle').ok, true)
  assert.equal(decideWake(undefined).ok, true, 'unknown status is not a blocker')
  // 主 agent 在等子任务时 status 仍是 idle（status 只反映它自己的 phase）——
  // 只有子任务探针能挡住这条路径（2026-11-15 用户实测：主任务没对话、两个子任务在跑）。
  const busySub = decideWake('idle', { known: true, running: 2 })
  assert.equal(busySub.ok, false, '子任务在跑时必须拒绝唤醒')
  assert.match(busySub.reason, /2 个子任务/)
  assert.equal(decideWake('idle', { known: true, running: 0 }).ok, true, '子任务都结束了照常唤醒')
  assert.equal(decideWake('idle', { known: false, running: 0 }).ok, true, '探针拿不到时按旧行为继续')
})

test('formatWatchText 是任务书：类型/标签/指派/链接齐全', () => {
  const rich = {
    number: 7, updated_at: '2026-01-07T00:00:00Z', state: 'open', title: 't7',
    html_url: 'https://x/7', user: { login: 'me' },
    labels: [{ name: 'bug' }, { name: 'ai-fix' }],
    assignees: [{ login: 'alice' }],
  }
  const text = formatWatchText('o/r', [rich])
  assert.match(text, /^【主理鱼】o\/r 有 1 条新动态：/)
  assert.match(text, /#7 \[open\] t7 — @me \(issue\) 标签: bug, ai-fix 指派: @alice https:\/\/x\/7/)
  assert.match(text, /AGENTS\.md/)
  assert.match(text, /不要扩大范围/)
})

test('formatWatchText 把没铺开的条目给成编号，不丢信息', () => {
  const text = formatWatchText('o/r', [item(1, '2026-01-01T00:00:00Z')], { more: 3, restNumbers: [2, 3, 4] })
  assert.match(text, /另有 3 条：#2 #3 #4/)
})

test('newestUpdatedAt picks the newest timestamp', () => {
  const fresh = [item(1, '2026-01-01T00:00:00Z'), item(2, '2026-03-01T00:00:00Z')]
  assert.equal(newestUpdatedAt(fresh), '2026-03-01T00:00:00Z')
  assert.equal(newestUpdatedAt([]), null)
})

test('cooldown suppresses the churn that follows our own handling', () => {
  const now = Date.parse('2026-01-01T00:00:30Z')
  const items = [item(9, '2026-01-01T00:00:20Z')]
  const state = { seen: { 9: '2026-01-01T00:00:10Z' }, lastReported: { 9: now - 20_000 } }
  assert.equal(splitFresh(items, state, { now, cooldownMs: 180_000 }).length, 0)
})

test('after the cooldown a new update is reported again', () => {
  const now = Date.parse('2026-01-01T00:10:00Z')
  const items = [item(9, '2026-01-01T00:09:50Z')]
  const state = { seen: { 9: '2026-01-01T00:09:40Z' }, lastReported: { 9: now - 200_000 } }
  assert.equal(splitFresh(items, state, { now, cooldownMs: 180_000 }).length, 1)
})

test('recordReported stamps every reported item（并丢掉过期的）', () => {
  const now = 1_700_000_000_000
  const recent = now - 60 * 1000          // 一分钟前：还在窗口内
  const ancient = now - 40 * 24 * 3600 * 1000  // 40 天前：早该扔了
  const next = recordReported({ lastReported: { 1: recent, 2: ancient } }, [item(3, 'x')], now)
  assert.equal(next[1], recent, '窗口内的要保留（冷却判断还要用）')
  assert.equal(next[2], undefined, '窗口外的要丢掉（T36 M1：以前只增不减，30 天能到 14 MB）')
  assert.equal(next[3], now)
})

test('partitionItems absorbs our own bump instead of delaying it', () => {
  const now = Date.parse('2026-01-01T00:00:30Z')
  const items = [item(9, '2026-01-01T00:00:20Z')]
  const state = { seen: { 9: '2026-01-01T00:00:10Z' }, lastReported: { 9: now - 20_000 } }
  const { fresh, absorbed } = partitionItems(items, state, { now, cooldownMs: 180_000 })
  assert.equal(fresh.length, 0)
  assert.equal(absorbed.length, 1)
})

test('absorbed bumps never resurface once the cooldown is over', () => {
  const t0 = Date.parse('2026-01-01T00:00:30Z')
  const items = [item(9, '2026-01-01T00:00:20Z')]
  let state = { seen: { 9: '2026-01-01T00:00:10Z' }, lastReported: { 9: t0 - 20_000 } }
  const first = partitionItems(items, state, { now: t0, cooldownMs: 180_000 })
  state = { ...state, seen: advanceSeen(state.seen, first.absorbed) }
  const later = partitionItems(items, { ...state, lastReported: {} }, { now: t0 + 600_000, cooldownMs: 180_000 })
  assert.equal(later.fresh.length, 0, 'watermark already covered it')
  assert.equal(later.absorbed.length, 0)
})

test('applyWatcherAction: pause / resume / delete 只动目标那一条', () => {
  const makeState = () => ({
    watchers: {
      'a/b#s1': { id: 'a/b#s1', repo: 'a/b', sessionId: 's1', enabled: true, lastError: 'boom' },
      'c/d#s2': { id: 'c/d#s2', repo: 'c/d', sessionId: 's2', enabled: true, lastError: null },
    },
  })

  let state = makeState()
  assert.deepEqual(applyWatcherAction(state, { action: 'pause', id: 'a/b#s1' }), { ok: true, action: 'pause', id: 'a/b#s1', enabled: false })
  assert.equal(state.watchers['a/b#s1'].enabled, false)
  assert.equal(state.watchers['c/d#s2'].enabled, true, '不该顺手动别的条目')

  state = makeState()
  state.watchers['a/b#s1'].enabled = false
  // 暂停前正处在连续失败退避里：nextAt 是未来时间。恢复时若不清它，
  // 定时器 tick 的第一句就会静默跳过 —— 用户看到的就是「恢复后怎么也不触发」。
  state.watchers['a/b#s1'].nextAt = new Date(Date.now() + 25 * 60 * 1000).toISOString()
  state.watchers['a/b#s1'].deferReason = 'backoff'
  // 失败计数一起清：`bumpFailure` 按它算指数退避，留着高位等于人工重试只要
  // 失败一次就立刻跳回 30 分钟上限（PR #65 review Low 2）。
  state.watchers['a/b#s1'].consecutiveFailures = 4
  assert.deepEqual(applyWatcherAction(state, { action: 'resume', id: 'a/b#s1' }), { ok: true, action: 'resume', id: 'a/b#s1', enabled: true })
  assert.equal(state.watchers['a/b#s1'].lastError, null, '恢复时清掉旧的错误，别让卫星一上来就是红的')
  assert.equal(state.watchers['a/b#s1'].nextAt, null, '恢复时必须清退避窗口，否则 tick 会静默跳过（2026-11-17 用户报障）')
  assert.equal(state.watchers['a/b#s1'].deferReason, null, '恢复时清掉旧的推迟原因')
  assert.equal(state.watchers['a/b#s1'].consecutiveFailures, 0, '恢复时清掉失败计数，从最短间隔重新算退避')
  assert.equal(state.watchers['c/d#s2'].nextAt, undefined, '不该动别的条目')
  assert.equal(state.watchers['c/d#s2'].consecutiveFailures, undefined, '不该动别的条目')

  state = makeState()
  assert.deepEqual(applyWatcherAction(state, { action: 'delete', id: 'a/b#s1' }), { ok: true, action: 'delete', id: 'a/b#s1', deleted: true })
  assert.equal(state.watchers['a/b#s1'], undefined)
  assert.ok(state.watchers['c/d#s2'], '删除不该连带别的条目')

  state = makeState()
  assert.equal(applyWatcherAction(state, { action: 'nope', id: 'a/b#s1' }).ok, false, '未知动作要拒绝')
  assert.equal(applyWatcherAction(state, { action: 'pause', id: 'x/y#zz' }).ok, false, '未知 id 要拒绝')
  assert.equal(applyWatcherAction({}, { action: 'pause', id: 'a/b#s1' }).ok, false, '空状态要拒绝')
  assert.equal(Object.keys(makeState().watchers).length, 2, '被拒绝的调用不能改状态')
})

// ── 竞品蒸馏：过滤器 / 批量 / 退避 / 每小时上限 ──────────────────────────

test('passesFilters：默认跳过机器人、草稿、非 open', () => {
  const bot = { number: 1, state: 'open', user: { login: 'dependabot[bot]', type: 'Bot' } }
  const draft = { number: 2, state: 'open', user: { login: 'me' }, draft: true, pull_request: {} }
  const closed = { number: 3, state: 'closed', user: { login: 'me' } }
  const ok = { number: 4, state: 'open', user: { login: 'me' } }
  assert.equal(passesFilters(bot), false)
  assert.equal(passesFilters(draft), false)
  assert.equal(passesFilters(closed), false)
  assert.equal(passesFilters(ok), true)
  // 显式关掉这些闸就别拦
  assert.equal(passesFilters(bot, { skipBots: false }), true)
  assert.equal(passesFilters(closed, { skipClosed: false }), true)
})

test('passesFilters：label 白名单/黑名单与「只看指派」', () => {
  const withLabels = (names) => ({ number: 9, state: 'open', user: { login: 'me' }, labels: names.map((name) => ({ name })) })
  assert.equal(passesFilters(withLabels(['bug']), normalizeFilters({ labels: ['AI-Fix'] })), false, '大小写不同但没这个标签')
  assert.equal(passesFilters(withLabels(['ai-fix']), normalizeFilters({ labels: ['AI-Fix'] })), true, '标签匹配忽略大小写')
  assert.equal(passesFilters(withLabels(['bug', 'wontfix']), normalizeFilters({ ignoreLabels: ['wontfix'] })), false)
  assert.equal(passesFilters(withLabels(['bug']), normalizeFilters({ ignoreLabels: ['wontfix'] })), true)

  const assigned = { number: 10, state: 'open', user: { login: 'me' }, assignees: [{ login: 'Alice' }] }
  assert.equal(passesFilters(assigned, normalizeFilters({ onlyAssigned: true })), true)
  assert.equal(passesFilters(assigned, normalizeFilters({ onlyAssigned: true, assignee: 'alice' })), true)
  assert.equal(passesFilters(assigned, normalizeFilters({ onlyAssigned: true, assignee: 'bob' })), false)
  assert.equal(passesFilters(withLabels(['bug']), normalizeFilters({ onlyAssigned: true })), false, '没人指派就跳过')
})

test('normalizeFilters 宽容处理脏输入', () => {
  const f = normalizeFilters({ labels: [' a ', '', 'b'], skipBots: false, assignee: '  ' })
  assert.deepEqual(f.labels, ['a', 'b'])
  assert.equal(f.skipBots, false)
  assert.equal(f.assignee, null)
  assert.equal(normalizeFilters(null).skipDrafts, true)
})

test('batchFresh 只取前 N 条，N 非法时退回 3', () => {
  const list = [1, 2, 3, 4, 5]
  assert.deepEqual(batchFresh(list, 2), [1, 2])
  assert.deepEqual(batchFresh(list, 0), [1, 2, 3])
  assert.deepEqual(batchFresh([], 5), [])
})

test('nextDelayMs：失败翻倍；预算内封顶 30 分钟，超出预算封顶 2 小时', () => {
  const base = 30000
  assert.equal(nextDelayMs({ consecutiveFailures: 0 }, base), base)
  assert.equal(nextDelayMs({ consecutiveFailures: 1 }, base), 60000)
  assert.equal(nextDelayMs({ consecutiveFailures: 3 }, base), 240000)
  // 第 5 次仍在预算内：最多 30 分钟
  // base=30s 时：5 次失败 = 30s×32 = 16 分钟（还没到 30 分钟上限）
  assert.equal(nextDelayMs({ consecutiveFailures: 5 }, base), 16 * 60 * 1000)
  // 换成 60s 基准才看得到上限：5 次 → 被 30 分钟截住
  assert.equal(nextDelayMs({ consecutiveFailures: 5 }, 60000), 30 * 60 * 1000, '预算内封顶 30 分钟')
  // 第 6 次起超出预算：改 2 小时一次（原来是 30 分钟一直重试到天荒地老）
  // base=30s：20 次 = 30s×120 = 1 小时（预算外的倍率上限 120）
  assert.equal(nextDelayMs({ consecutiveFailures: 20 }, base), 60 * 60 * 1000)
  // base=60s 才真正碰到 2 小时上限
  assert.equal(nextDelayMs({ consecutiveFailures: 20 }, 60000), 2 * 60 * 60 * 1000, '超出预算封顶 2 小时')
})

test('pruneWakeTimes 只保留最近一小时的唤醒', () => {
  const now = Date.parse('2026-11-01T12:00:00Z')
  const times = [
    Date.parse('2026-11-01T10:00:00Z'),
    Date.parse('2026-11-01T11:30:00Z'),
    Date.parse('2026-11-01T11:59:00Z'),
  ]
  assert.deepEqual(pruneWakeTimes(times, now), [times[1], times[2]])
  assert.deepEqual(pruneWakeTimes(undefined, now), [])
})

test('hasAckLabel：大小写无关，认标签', () => {
  const done = { labels: [{ name: 'bug' }, { name: '主理鱼:已处理' }] }
  const nope = { labels: [{ name: 'bug' }] }
  assert.equal(hasAckLabel(done), true)
  assert.equal(hasAckLabel(done, '主理鱼:已处理'), true)
  assert.equal(hasAckLabel(nope), false)
  assert.equal(hasAckLabel({}), false)
  assert.equal(hasAckLabel({ labels: ['主理鱼:已处理'] }), true, '字符串标签也要认')
})

test('pruneSeen：超龄与超量的记录都被丢掉，留下的按新到旧', () => {
  const now = Date.parse('2026-11-01T12:00:00Z')
  const seen = {
    1: '2026-08-01T00:00:00Z',   // 90 多天前，超龄
    2: '2026-10-31T12:00:00Z',   // 1 天前
    3: '2026-10-20T12:00:00Z',   // 12 天前
    4: '不是时间',
  }
  const kept = pruneSeen(seen, { now })
  assert.deepEqual(Object.keys(kept).sort(), ['2', '3'])
  assert.equal(kept['2'], '2026-10-31T12:00:00.000Z')

  const capped = pruneSeen(seen, { now, maxEntries: 1 })
  assert.deepEqual(Object.keys(capped), ['2'], '超量时只留最新的')
  assert.deepEqual(pruneSeen(undefined, { now }), {})
})

test('worktreePlan：路径安全、分支成对、每次不同', () => {
  const a = worktreePlan({ workdir: 'D:/repo/', repo: 'MYCF711/dsh-session-superagent', sessionTag: 'session-1e82afca-8be2', stamp: 1730000000000 })
  assert.ok(a.dir.startsWith('D:/repo/.dsh-zhuli/MYCF711-dsh-session-superagent-1e82afca-'), a.dir)
  assert.equal(a.branch, 'zhuli/' + a.id)
  const b = worktreePlan({ workdir: 'D:/repo', repo: 'MYCF711/dsh-session-superagent', sessionTag: 'session-1e82afca-8be2', stamp: 1730000001000 })
  assert.notEqual(a.id, b.id, '时间戳不同就该是不同 worktree')
  const odd = worktreePlan({ workdir: 'D:/repo', repo: 'a b/c!d', sessionTag: 'session-!!!', stamp: 1 })
  assert.ok(!odd.id.includes(' '), '空格要清洗掉：' + odd.id)
  assert.ok(!odd.id.includes('!'), '特殊字符要清洗掉：' + odd.id)
})

test('formatWatchText 带隔离工作区/隔离失败说明', () => {
  const one = [item(1, '2026-01-01T00:00:00Z')]
  const ok = formatWatchText('o/r', one, { isolation: { dir: 'D:/x/.dsh-zhuli/a', branch: 'zhuli/a' } })
  assert.ok(ok.includes('【隔离工作区】D:/x/.dsh-zhuli/a'), ok)
  assert.ok(ok.includes('zhuli/a'))
  assert.ok(ok.includes('别碰主工作区'))
  const bad = formatWatchText('o/r', one, { isolation: { error: 'not a git repo' } })
  assert.ok(bad.includes('【隔离失败】not a git repo'), bad)
  const plain = formatWatchText('o/r', one)
  assert.ok(!plain.includes('隔离'), '没有隔离选项时不该出现这段')
})

test('decodeBody：UTF-8 正常解，GBK 字节自动兜底', () => {
  const utf8 = Buffer.from('D:/中文路径/x', 'utf8')
  assert.equal(decodeBody(utf8), 'D:/中文路径/x')
  // "D:/中文路径" 的 GBK 字节：中=D6D0 文=CEC4 路=C2B7 径=BEB6
  const gbk = Buffer.from([0x44, 0x3a, 0x2f, 0xd6, 0xd0, 0xce, 0xc4, 0xc2, 0xb7, 0xbe, 0xb6])
  assert.equal(decodeBody(gbk), 'D:/中文路径')
  assert.equal(decodeBody(Buffer.alloc(0)), '')
})

test('staleWorktrees：只挑超龄的，脏输入直接跳过', () => {
  const now = Date.parse('2026-11-01T12:00:00Z')
  const entries = [
    { name: 'old', mtimeMs: now - 5 * 24 * 3600 * 1000 },
    { name: 'fresh', mtimeMs: now - 3600 * 1000 },
    { name: 'bad', mtimeMs: 'x' },
    null,
  ]
  assert.deepEqual(staleWorktrees(entries, { now }).map((e) => e.name), ['old'])
  assert.deepEqual(staleWorktrees(entries, { now, keepMs: 0 }).map((e) => e.name), ['old', 'fresh'])
  assert.equal(staleWorktrees([]).length, 0)
  assert.equal(staleWorktrees(undefined).length, 0)
})

test('lib/index.js 从 watch.js 导入的每个名字都必须真的导出', () => {
  // 踩过：给 watch.js 加函数时忘了写文件，index.js 却先 import 了 —— node --check 查不出来，
  // 宿主重启时才会整块插件加载失败。这条用例专门守这个洞。
  const src = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
  const marker = "} from './watch.js'"
  const end = src.indexOf(marker)
  assert.ok(end > 0, '找不到 index.js 里对 watch.js 的 import 块')
  const start = src.lastIndexOf('import {', end) + 'import {'.length
  const names = src.slice(start, end).split(',').map((v) => v.trim()).filter(Boolean)
  assert.ok(names.length > 5, '只解析到 ' + names.length + ' 个名字，解析逻辑可能错了')
  const missing = names.filter((n) => !(n in watchModule))
  assert.deepEqual(missing, [], '这些名字没从 watch.js 导出：' + missing.join(', '))
})

test('inActiveHours：普通时段 / 跨夜 / 空值', () => {
  const at = (h, m = 0) => new Date(2026, 10, 1, h, m)
  assert.equal(inActiveHours('09:00-23:00', at(12)), true)
  assert.equal(inActiveHours('09:00-23:00', at(3)), false)
  assert.equal(inActiveHours('09:00-23:00', at(23, 0)), false, '右开区间，23:00 已经不算')
  assert.equal(inActiveHours('22:00-06:00', at(2)), true, '跨夜要成立')
  assert.equal(inActiveHours('22:00-06:00', at(12)), false)
  assert.equal(inActiveHours('', at(3)), true, '空 = 一直活跃')
  assert.equal(inActiveHours('乱写', at(3)), true, '格式不对就退化成一直活跃')
  assert.equal(inActiveHours('09:00-09:00', at(3)), true, '起止相同也按一直活跃处理')
})

test('inActiveHours：多段任一段命中，分号与混合跨夜生效，非法整串仍 fail-open', () => {
  const at = (h, m = 0) => new Date(2026, 10, 1, h, m)
  const office = '09:00-12:00,14:00-23:00'
  assert.equal(inActiveHours(office, at(13)), false)
  assert.equal(inActiveHours(office, at(13, 59)), false)
  assert.equal(inActiveHours(office, at(14)), true)
  assert.equal(inActiveHours(office, at(22, 59)), true)
  assert.equal(inActiveHours(office, at(23)), false, '保持单段右开区间，23:00 已结束')
  assert.equal(inActiveHours(office, at(23, 59)), false, '14:00-23:00 不包含 23:59')

  const mixed = '22:00-02:00;09:00-10:00'
  assert.equal(inActiveHours(mixed, at(23, 59)), true, '跨夜段覆盖 23:59')
  assert.equal(inActiveHours(mixed, at(1, 59)), true)
  assert.equal(inActiveHours(mixed, at(2)), false)
  assert.equal(inActiveHours(mixed, at(9, 30)), true, '第二段也要参与 some')
  assert.equal(inActiveHours(mixed, at(10)), false)
  assert.equal(inActiveHours(mixed, at(12)), false)

  for (const bad of ['09:00-12:00,', ',09:00-12:00', '09:00-12:00,,14:00-23:00', '09:00-12:00; ;14:00-23:00', '09:00-12:00,bad']) {
    assert.equal(inActiveHours(bad, at(13)), true, '旧非法值兼容：整串解析失败仍 fail-open：' + bad)
  }
  assert.equal(inActiveHours('09:00-12:00,00:00-00:00', at(13)), true, '任一全天段仍是全天')
})

test('mergePollResult：配置字段以盘上为准，轮询结果才写回', () => {
  const stored = { id: 'a/b#s1', enabled: false, intervalSec: 30, filters: { labels: ['x'] }, seen: {}, lastPoll: 'old' }
  const polled = { id: 'a/b#s1', enabled: true, intervalSec: 999, seen: { 1: 'now' }, lastPoll: 'new', lastWake: 'w', extraGarbage: 1 }
  const merged = mergePollResult(stored, polled)
  assert.equal(merged.enabled, false, '暂停不能被 tick 收尾写回成运行中')
  assert.equal(merged.intervalSec, 30, '间隔属于配置，不从内存覆盖')
  assert.deepEqual(merged.filters, { labels: ['x'] }, '过滤器属于配置')
  assert.deepEqual(merged.seen, { 1: 'now' }, 'seen 是轮询结果，要写回')
  assert.equal(merged.lastPoll, 'new')
  assert.equal(merged.lastWake, 'w')
  assert.equal(merged.extraGarbage, undefined, '白名单之外的内存字段不落盘')
})

test('filterReason：每种过滤都给得出人话原因', () => {
  const base = { number: 1, state: 'open', user: { login: 'me' } }
  assert.equal(filterReason(base), null, '什么都没配时应该通过')
  assert.equal(filterReason({ ...base, state: 'closed' }), '已关闭')
  assert.equal(filterReason({ ...base, draft: true }), '草稿 PR')
  assert.equal(filterReason({ ...base, user: { login: 'x[bot]' } }), '机器人')
  assert.equal(filterReason({ ...base, labels: [{ name: 'wontfix' }] }, normalizeFilters({ ignoreLabels: ['wontfix'] })), '排除标签: wontfix')
  assert.equal(filterReason({ ...base, labels: [{ name: 'bug' }] }, normalizeFilters({ labels: ['ai-fix'] })), '不在标签白名单: ai-fix')
  assert.equal(filterReason(base, normalizeFilters({ onlyAssigned: true })), '没有指派给人')
  assert.equal(filterReason({ ...base, assignees: [{ login: 'bob' }] }, normalizeFilters({ onlyAssigned: true, assignee: 'alice' })), '未指派给 @alice')
})

test('pushFiltered：环形缓冲只留最近 max 条', () => {
  let log
  for (let i = 0; i < 8; i += 1) log = pushFiltered(log, { number: i, reason: 'r' + i }, 5)
  assert.equal(log.length, 5)
  assert.deepEqual(log.map((x) => x.number), [3, 4, 5, 6, 7])
})

test('formatWatchText 把 watcher 的「目标/规则」带进消息，并压平换行', () => {
  const one = [item(1, '2026-01-01T00:00:00Z')]
  const without = formatWatchText('o/r', one)
  const withGoal = formatWatchText('o/r', one, { goal: '把 widget 的 issue 都处理完' + String.fromCharCode(10) + '第二行' })
  assert.notEqual(without, withGoal, '带 goal 的消息必须和不带的不同（0.8.8 曾忘了拼接）')
  assert.ok(withGoal.includes('本条目主理目标：把 widget 的 issue 都处理完 第二行'), withGoal)
})

test('mergePollResult 必须保留 filteredLog（面板「最近被过滤」靠它落盘）', () => {
  const stored = { id: 'a/b#s1', enabled: true, filters: { labels: [] } }
  const polled = { id: 'a/b#s1', filteredLog: [{ at: 'now', number: 7, title: 't', reason: '机器人' }] }
  const merged = mergePollResult(stored, polled)
  assert.deepEqual(merged.filteredLog, polled.filteredLog, 'filteredLog 漏出白名单就会永远读不到')
})

test('classifyGhError：把 gh 的原始报错变成人话（真机踩过 EOF）', () => {
  const cases = [
    ['Get "https://api.github.com/repos/a/b/issues?per_page=20": EOF', 'network', '网络抖动'],
    ['HTTP 401: Bad credentials', 'auth', 'gh auth login'],
    ['HTTP 404: Not Found', 'notfound', 'owner/name'],
    ['gh: command not found', 'nogh', 'PATH'],
    ['HTTP 403: API rate limit exceeded', 'ratelimit', '限流'],
    ['something odd', 'other', ''],
  ]
  for (const [input, kind, hintPart] of cases) {
    const got = classifyGhError(input)
    assert.equal(got.kind, kind, input)
    assert.equal(typeof got.hint, 'string', input + ' 的 hint 必须是字符串')
    if (hintPart) {
      assert.ok(got.hint.includes(hintPart), `${input} -> ${got.hint}`)
    } else {
      // 'other' 现在也有兜底提示：必须有"下一步"，只是不针对具体原因
      assert.ok(got.hint.length > 0, `${input} 的兜底提示不能为空`)
      assert.ok(got.hint.includes('watch_doctor') || got.hint.includes('重试'), `${input} 的兜底要给出下一步：${got.hint}`)
    }
  }
  // 长 URL 必须被压缩，否则面板会被一整条 API 地址占满
  const short = classifyGhError('Get "https://api.github.com/repos/a/b/issues?state=all&per_page=20": EOF').short
  assert.ok(!short.includes('api.github.com'), short)
  assert.ok(short.length <= 60, short)
})

test('parseGhInclude：解析 --include 的状态行 / ETag / 正文', () => {
  const LF = String.fromCharCode(10)
  const sample = [
    'HTTP/2.0 200 OK',
    'etag: W/"abc123"',
    'content-type: application/json',
    '',
    '[{"number":1}]',
  ].join(LF)
  const parsed = parseGhInclude(sample)
  assert.equal(parsed.status, 200)
  assert.equal(parsed.etag, 'W/"abc123"')
  assert.equal(parsed.body, '[{"number":1}]')

  // 304：没有正文，但状态要能认出来（这条路径不计入速率限制）
  const notModified = ['HTTP/2.0 304 Not Modified', 'etag: W/"abc123"', '', ''].join(LF)
  assert.equal(parseGhInclude(notModified).status, 304)

  // 纯正文（老版本 gh 或将来格式变化）：不炸，当 0 处理
  const plain = parseGhInclude('[1,2,3]')
  assert.equal(plain.status, 0)
  assert.equal(plain.body, '[1,2,3]')
})

test('ETag 只在真正消费这一轮之后前移（推迟时不前移，否则 304 会把待办吞掉）', async () => {
  const source = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
  const lines = source.split(/\r?\n/)

  // 1) 不能再有「解析出 etag 就立刻写进 entry」的写法
  const eager = lines.filter((line) => /entry\.etag\s*=/.test(line) && !/\bcommitEtag\b/.test(line))
  assert.equal(eager.length, 0, 'ETag 必须经 commitEtag 提交，不能就地赋值：' + eager.join(' | '))

  // 2) commitEtag 必须存在，且只在 pendingEtag 有值时才写
  assert.ok(/const pendingEtag = parsed\.etag/.test(source), '要从这一轮解析结果里取 pendingEtag')
  assert.ok(/const commitEtag = \(\) => \{ if \(pendingEtag\) entry\.etag = pendingEtag \}/.test(source),
    'commitEtag 只在有值的时候写')

  // 3) 每个「推迟」分支的 return 之前不能提交 ETag —— 这几个分支故意不动 seen/cursor，
  //    ETag 若前移，下一轮条件请求拿到 304 就直接 return，fresh 不再重算，等于丢事件。
  const deferMarkers = [
    '会话正忙，下一轮重试',
    '这条会话一小时内已被唤醒',
    '每小时最多唤醒',
    '本轮期间被暂停或删除',
    '会话已不在',
  ]
  for (const marker of deferMarkers) {
    const at = lines.findIndex((line) => line.includes(marker) && /lastDeferred\s*=/.test(line))
    if (at < 0) continue // 文案随版本变化时不阻断，只校验存在的那几处
    const window = lines.slice(at, Math.min(at + 7, lines.length)).join('\n')
    assert.ok(!/commitEtag\(\)/.test(window), '推迟分支「' + marker + '」不得提交 ETag')
  }

  // 4) 模块仍能正常加载，__test 接口未变
  const mod = await import('../lib/index.js?etag=' + Date.now())
  assert.equal(typeof mod.apply, 'function')
  assert.equal(typeof mod.__test.readState, 'function')
})

test('304 超过 10 分钟不再信任 ETag（真机 #11 评论被 304 吞掉）', async () => {
  const mod = await import('../lib/index.js?etag-behavior=' + Date.now())
  const stale = { etag: 'W/"old"', lastFreshAt: new Date(Date.now() - 11 * 60 * 1000).toISOString() }
  assert.equal(mod.__test.settleNotModified(stale, Date.now()), 'etag-stale')
  assert.equal(stale.etag, undefined, '过期后要丢掉 ETag，下一轮全量重取')
  assert.equal(stale.deferReason, 'etag-stale')
  const fresh = { etag: 'W/"new"', lastFreshAt: new Date().toISOString() }
  assert.equal(mod.__test.settleNotModified(fresh, Date.now()), 'unchanged')
  assert.equal(fresh.etag, 'W/"new"', '新鲜 ETag 不能误删')
})

test('jitterMs：同一条守永远同一个偏移，且在窗口内', () => {
  const a = jitterMs('owner/repo#session-1', 5000)
  const b = jitterMs('owner/repo#session-1', 5000)
  assert.equal(a, b, '同一个 key 必须稳定，否则调试时对不上')
  assert.ok(a >= 0 && a < 5000, '偏移必须落在窗口内：' + a)
  // 不同 key 不应该全都挤在同一个点（取 20 条看分布）
  const offsets = new Set(Array.from({ length: 20 }, (_, i) => jitterMs('repo#' + i, 5000)))
  assert.ok(offsets.size > 8, '20 条守应该散开，实际只用了 ' + offsets.size + ' 个偏移')
  assert.equal(jitterMs('x', 0), 0, '窗口为 0 时不出抖动')
})

test('parseGhInclude 读得出限流头（真实 gh 输出格式）', () => {
  const LF = String.fromCharCode(10)
  const sample = [
    'HTTP/2.0 200 OK',
    'ETag: W/"e1"',
    'X-Ratelimit-Limit: 5000',
    'X-Ratelimit-Remaining: 120',
    'X-Ratelimit-Reset: 1793608466',
    '',
    '[]',
  ].join(LF)
  const parsed = parseGhInclude(sample)
  assert.equal(parsed.remaining, 120)
  assert.equal(parsed.limit, 5000)
  assert.equal(parsed.resetAt, new Date(1793608466 * 1000).toISOString())
})

test('throttleDelayMs：额度充足不动，紧张时推到重置（最多 1 小时）', () => {
  const now = Date.parse('2026-11-02T08:00:00.000Z')
  // 充足：不推迟
  assert.equal(throttleDelayMs({ remaining: 4000, resetAt: '2026-11-02T09:00:00.000Z', now }), 0)
  // 没拿到头：不推迟
  assert.equal(throttleDelayMs({ remaining: null, now }), 0)
  // 紧张：等到重置（+1 秒缓冲）
  const wait = throttleDelayMs({ remaining: 10, resetAt: '2026-11-02T08:10:00.000Z', now })
  assert.equal(wait, 10 * 60 * 1000 + 1000)
  // 重置时间超过 1 小时：封顶 1 小时
  assert.equal(throttleDelayMs({ remaining: 10, resetAt: '2026-11-02T12:00:00.000Z', now }), 3600 * 1000)
  // 重置时间已过：不推迟
  assert.equal(throttleDelayMs({ remaining: 10, resetAt: '2026-11-02T07:00:00.000Z', now }), 0)
})

test('Retry-After：stage 2 限流按服务端说的等，别瞎猜', () => {
  const LF = String.fromCharCode(10)
  const sample = ['HTTP/2.0 403 Forbidden', 'Retry-After: 42', '', ''].join(LF)
  assert.equal(parseGhInclude(sample).retryAfter, 42)
  assert.equal(retryAfterMs(42), 42000)
  assert.equal(retryAfterMs(0), 0, '没给就别推迟')
  assert.equal(retryAfterMs('abc'), 0, '解析不了当没给')
  assert.equal(retryAfterMs(99999), 3600 * 1000, '封顶 1 小时')
})

test('countReasons：按原因累计并按次数排序（客户问「为什么没叫醒」要有答案）', () => {
  let counts = {}
  counts = countReasons(counts, '不在标签白名单: ai-fix')
  counts = countReasons(counts, '不在标签白名单: ai-fix')
  counts = countReasons(counts, '机器人')
  assert.deepEqual(counts, { '不在标签白名单: ai-fix': 2, 机器人: 1 })
  assert.deepEqual(countReasons(counts, ''), counts, '空原因不记')
  // 种类有上限，且保留次数最多的
  let many = {}
  for (let i = 0; i < 30; i += 1) many = countReasons(many, '原因' + i, { maxKinds: 5 })
  assert.equal(Object.keys(many).length, 5)
  assert.deepEqual(Object.keys(countReasons({}, 'x', { maxKinds: 5 })), ['x'])
})

test('唤醒消息带「为什么是这几条」（只给结果不给依据，接收方没法调过滤）', () => {
  const items = [{ number: 7, title: '修一下登录', state: 'open', html_url: 'https://x/7', user: { login: 'a' }, labels: [], assignees: [] }]
  const text = formatWatchText('o/r', items, {
    changedTotal: 9,
    batchLimit: 1,
    skippedReasons: { '不在标签白名单: ai-fix': 5, '机器人': 3, '草稿': 0 },
  })
  assert.ok(text.includes('【为什么是这几条】'), text.slice(0, 120))
  assert.ok(text.includes('本轮共 9 条变化'), '要说清总共多少变化')
  assert.ok(text.includes('取前 1 条'), '要说清这批是怎么截的')
  assert.ok(text.includes('不在标签白名单: ai-fix × 5') && text.includes('机器人 × 3'), '要说清跳过了什么')
  assert.ok(!text.includes('草稿 × 0'), '次数为 0 的不要凑数')

  // 没有依据信息时不要凭空加一行
  const plain = formatWatchText('o/r', items, {})
  assert.ok(!plain.includes('【为什么是这几条】'), '没信息就别硬编')
})

test('唤醒消息的完成标准是可观测的三条（Given-When-Then 思路）', () => {
  const items = [{ number: 1, title: 'x', state: 'open', html_url: 'https://x/1', user: { login: 'u' }, labels: [], assignees: [] }]
  const text = formatWatchText('o/r', items, { criteria: ['改了什么', '怎么验证的', '回写到哪', '第四条留着', '第五条会被截'] })
  assert.ok(text.includes('【完成标准】'), '要有独立的完成标准块')
  assert.ok(text.includes('1. 改了什么') && text.includes('3. 回写到哪'), '按序号列出来')
  assert.ok(text.includes('第四条留着') && !text.includes('第五条'), '最多 4 条，第 5 条起丢掉')
  // 不给标准时退回原来的一句话
  const plain = formatWatchText('o/r', items, {})
  assert.ok(!plain.includes('【完成标准】'))
  // 没有显式 standard 时，末尾仍要有可观测的验收要求（现在拆成了编号三行）
  assert.ok(plain.includes('没有测试结果不算完成'), '要保留“没有测试结果不算完成”这条底线')
})

test('只读仓库要在任务书里直说（否则会话会去试写然后吃 403）', () => {
  assert.equal(accessNote({ push: true }), '', '有写权限就不该提示')
  assert.equal(accessNote(null), '')
  assert.equal(accessNote({}), '', '未知时不猜')
  const note = accessNote({ repo: 'o/r', push: false })
  assert.ok(note.includes('只有读权限'), note)
  assert.ok(note.includes('没法回写'), note)

  const items = [{ number: 1, title: 'x', state: 'open', html_url: 'https://x/1', user: { login: 'u' }, labels: [], assignees: [] }]
  const text = formatWatchText('o/r', items, { access: note })
  assert.ok(text.includes('【权限提示】'), '要单独成行，别混在正文里')
})

test('仓库结构提示：关闭 Issues / 是 fork 都要提前说（否则守着一个永远没条目的仓库）', () => {
  assert.equal(repoStructureNote(null), '')
  assert.equal(repoStructureNote({ hasIssues: true, fork: false }), '')
  const closed = repoStructureNote({ repo: 'o/r', hasIssues: false })
  assert.ok(closed.includes('关闭了 Issues'), closed)
  const fork = repoStructureNote({ repo: 'me/r', fork: true, parent: 'up/r' })
  assert.ok(fork.includes('fork') && fork.includes('up/r'), fork)
  // 有 issue 的 fork（用户自己开了）不提示
  assert.equal(repoStructureNote({ repo: 'me/r', fork: true, parent: 'up/r', hasIssues: true }), '')
})

test('仓库能力徽章：归档/禁用/无 Issues/fork/只读/私有', () => {
  assert.deepEqual(repoBadges(null), [])
  assert.deepEqual(repoBadges({ push: true, hasIssues: true }), [], '正常仓库不该有徽章')
  const archived = repoBadges({ archived: true })
  assert.ok(archived.some((b) => b.text === '已归档' && b.tone === 'warning'))
  const full = repoBadges({ archived: true, disabled: true, hasIssues: false, fork: true, parent: 'up/r', push: false, private: true })
  assert.equal(full.length, 6, full.map((b) => b.text).join('|'))
  assert.ok(full.some((b) => b.tone === 'danger'), '禁用要用危险色')
  // fork 自己开了 Issues：不给 fork 徽章（避免误伤）
  assert.ok(!repoBadges({ fork: true, parent: 'up/r', hasIssues: true }).some((b) => b.text.startsWith('fork')))
})

test('仓库名纠错：优先同名、其次包含、别乱猜', () => {
  const candidates = ['MYCF711/dsh-session-superagent', 'someone/dsh-session-superagent-fork', 'other/unrelated']
  assert.equal(pickSuggestion('me/dsh-session-superagent', candidates), 'MYCF711/dsh-session-superagent', '仓库名相同就是它')
  assert.equal(pickSuggestion('me/dsh-session', candidates), 'MYCF711/dsh-session-superagent', '包含关系也能推')
  assert.equal(pickSuggestion('me/zzz', candidates), null, '完全不相关就别乱建议')
  assert.equal(pickSuggestion('', candidates), null)
  assert.equal(pickSuggestion('me/x', null), null, '没有候选不崩')
  assert.equal(pickSuggestion('me/abc', ['x/abc']), 'x/abc', '短名字只要同名仍然可用')
})

test('「最后是谁在说话」：有就给一行，没就给空（不许瞎编）', () => {
  assert.equal(commentSummaryLine(null), '')
  assert.equal(commentSummaryLine({}), '')
  assert.equal(commentSummaryLine({ login: 'octocat' }), '@octocat')
  assert.equal(commentSummaryLine({ login: 'octocat', at: '2026-11-02T08:00:00Z' }), '@octocat 2026-11-02T08:00:00Z')

  const items = [{
    number: 5, title: '有人已经在处理', state: 'open', html_url: 'https://x/5',
    user: { login: 'author' }, labels: [], assignees: [], comments: 2,
    lastComment: { login: 'helper', at: '2026-11-02T07:00:00Z' },
  }]
  const text = formatWatchText('o/r', items, {})
  assert.ok(text.includes('最后评论: @helper'), text.slice(0, 200))
})

test('最后评论是"我自己发的"要说清楚（那不是有人在处理，是上一轮的痕迹）', () => {
  assert.equal(commentSummaryLine({ login: 'helper', at: 't' }, 'me'), '@helper t')
  assert.equal(commentSummaryLine({ login: 'ME', at: 't' }, 'me'), '我（上一轮留的） t', '大小写不敏感')
  assert.equal(commentSummaryLine({ login: 'helper', at: 't' }, null), '@helper t', '不知道我是谁时照常显示')

  const items = [{
    number: 6, title: '上一轮我评论过', state: 'open', html_url: 'https://x/6',
    user: { login: 'author' }, labels: [], assignees: [], comments: 1,
    lastComment: { login: 'me', at: '2026-11-02T06:00:00Z', self: true },
  }]
  const text = formatWatchText('o/r', items, {})
  assert.ok(text.includes('我（上一轮留的）'), text.slice(0, 200))
})

test('GraphQL 批量：一次查多条，单条 NOT_FOUND 不影响其他条', () => {
  const q3 = buildCommentBatchQuery(3)
  assert.ok(q3.includes('i0:') && q3.includes('i2:'), '要有 3 个别名')
  assert.ok(q3.includes('$n0: Int!') && q3.includes('$n2: Int!'), '变量声明要齐')
  assert.equal(buildCommentBatchQuery(0).includes('i0:'), false, '0 条时不生成别名')
  assert.equal(buildCommentBatchQuery(99).match(/i\d+:/g).length, 10, '上限 10')

  const payload = {
    data: { repository: {
      i0: { number: 7, comments: { nodes: [{ author: { login: 'helper' }, createdAt: '2026-11-02T07:00:00Z' }] } },
      i1: null, // NOT_FOUND
      i2: { number: 9, comments: { nodes: [] } },
    } },
    errors: [{ type: 'NOT_FOUND', path: ['repository', 'i1'] }],
  }
  const parsed = parseCommentBatch(payload)
  assert.deepEqual(parsed['7'], { login: 'helper', at: '2026-11-02T07:00:00Z', images: [], linked: [] },
    '没关联 PR 时给空数组；评论正文没有图时 images 是空数组')
  assert.equal(parsed['9'], undefined, '没有评论就不放进来')
  assert.equal(parseCommentBatch(null) && Object.keys(parseCommentBatch(null)).length, 0)
})

test('关闭原因与"反复重开"：只有重开才在消息里警示', () => {
  assert.equal(stateReasonNote(null), '')
  assert.equal(stateReasonNote({ state: 'open' }), '', '没原因就不说话')
  assert.match(stateReasonNote({ state: 'open', state_reason: 'reopened' }), /重新打开/)
  assert.match(stateReasonNote({ state: 'closed', state_reason: 'not_planned' }), /不做/)
  assert.match(stateReasonNote({ state: 'closed', state_reason: 'completed' }), /已完成/)

  const base = { number: 11, title: 'x', html_url: 'https://x/11', user: { login: 'u' }, labels: [], assignees: [] }
  const reopened = formatWatchText('o/r', [{ ...base, state: 'open', state_reason: 'reopened' }], {})
  assert.ok(reopened.includes('⚠'), '重开的要显眼')
  const closedFine = formatWatchText('o/r', [{ ...base, state: 'closed', state_reason: 'not_planned' }], {})
  assert.ok(!closedFine.includes('⚠'), '正常的关闭原因不喧哗')
})

test('一次只能处理 N 条时，先处理更该处理的（重开 > 有评论 > 有标签 > 其他）', () => {
  assert.equal(priorityScore(null), 0)
  assert.equal(priorityScore({}), 0)
  assert.equal(priorityScore({ state_reason: 'reopened' }), 100)
  assert.equal(priorityScore({ comments: 3 }), 10)
  assert.equal(priorityScore({ labels: [{ name: 'ai-fix' }] }), 5)
  assert.equal(priorityScore({ state_reason: 'reopened', comments: 2, labels: [{ name: 'x' }] }), 115)

  const plain = { number: 1, title: 'a' }
  const tagged = { number: 2, title: 'b', labels: [{ name: 'x' }] }
  const commented = { number: 3, title: 'c', comments: 4 }
  const reopened = { number: 4, title: 'd', state_reason: 'reopened' }
  const picked = batchFresh([plain, tagged, commented, reopened], 2)
  assert.deepEqual(picked.map((i) => i.number), [4, 3], '重开第一、有评论第二')

  // 分数相同保持 GitHub 的 updated 顺序（稳定）
  const a = { number: 11 }, b = { number: 12 }, c = { number: 13 }
  assert.deepEqual(batchFresh([a, b, c], 3).map((i) => i.number), [11, 12, 13])
  assert.deepEqual(batchFresh([a, b, c], 3).map((i) => i.number), [11, 12, 13], '多次调用顺序一致')
})

test('优先级开关：关掉某一类加权后，就按"最近更新"顺序处理', () => {
  const reopened = { number: 1, state_reason: 'reopened' }
  const plain = { number: 2 }
  // 全开：重开在前
  assert.deepEqual(batchFresh([plain, reopened], 2).map((i) => i.number), [1, 2])
  // 关掉重开加权：退回原顺序（稳定）
  assert.deepEqual(batchFresh([plain, reopened], 2, { reopened: false }).map((i) => i.number), [2, 1])
  // 三项全关 == 原顺序
  assert.deepEqual(batchFresh([plain, reopened], 2, { reopened: false, comments: false, labels: false }).map((i) => i.number), [2, 1])
  // 权重本身不受影响
  assert.equal(priorityScore(reopened, { reopened: false }), 0)
  assert.equal(priorityScore({ comments: 1, labels: [{}] }, { comments: false }), 5)
})

test('认领状态：无人认领如实标注，加权默认关闭', () => {
  assert.equal(assignmentNote(null), '')
  assert.equal(assignmentNote({ assignees: [{ login: 'a' }] }), '')
  assert.equal(assignmentNote({ assignees: [] }), '未认领')
  assert.equal(assignmentNote({}), '未认领')

  const item = { number: 9, title: 'x', state: 'open', html_url: 'https://x/9', user: { login: 'u' }, labels: [], assignees: [] }
  const text = formatWatchText('o/r', [item], {})
  assert.ok(text.includes('未认领'), '消息里要如实标注')

  // 默认不加权；显式打开才有
  assert.equal(priorityScore(item), 0)
  assert.equal(priorityScore(item, { unassigned: true }), 3)
  // 已认领的不受 unassigned 影响
  assert.equal(priorityScore({ assignees: [{ login: 'a' }] }, { unassigned: true }), 0)
})

test('分诊信号表：每条都要说清"事实还是判断""默认开不开"', () => {
  assert.ok(Array.isArray(TRIAGE_SIGNALS) && TRIAGE_SIGNALS.length >= 4)
  for (const sig of TRIAGE_SIGNALS) {
    for (const field of ['key', 'label', 'kind', 'weight', 'default', 'why']) {
      assert.ok(sig[field] !== undefined, sig.key + ' 缺字段 ' + field)
    }
    assert.ok(['fact', 'judgment'].includes(sig.kind), sig.key + ' 的 kind 只能是 fact/judgment')
    assert.equal(typeof sig.default, 'boolean')
  }
  // 判断类的默认必须是关的：我们的判断不该默认生效
  for (const sig of TRIAGE_SIGNALS.filter((item) => item.kind === 'judgment')) {
    assert.equal(sig.default, false, sig.key + ' 是判断类，默认必须关')
  }
  // 表里的权重必须和实际打分一致（防止文档与代码走偏）
  const reopened = { state_reason: 'reopened' }
  assert.equal(priorityScore(reopened), TRIAGE_SIGNALS.find((s) => s.key === 'reopened').weight)
  const commented = { comments: 1 }
  assert.equal(priorityScore(commented), TRIAGE_SIGNALS.find((s) => s.key === 'comments').weight)
})

test('躺了多久：open 且超过阈值才说，closed 不吵', () => {
  const now = Date.parse('2026-11-02T00:00:00Z')
  const old = { state: 'open', updated_at: '2026-09-01T00:00:00Z' } // 62 天
  assert.match(stalenessNote(old, { now }), /躺了 62 天/)
  assert.equal(stalenessNote({ state: 'open', updated_at: '2026-11-01T00:00:00Z' }, { now }), '', '刚更新过不算躺')
  assert.equal(stalenessNote({ state: 'closed', updated_at: '2026-09-01T00:00:00Z' }, { now }), '', 'closed 不标')
  assert.equal(stalenessNote({ state: 'open' }, { now }), '', '没有时间戳就不猜')
  assert.equal(stalenessNote({ state: 'open', updated_at: '2026-09-01T00:00:00Z' }, { now, thresholdDays: 90 }), '', '阈值可调')

  const item = { number: 3, title: 'x', state: 'open', html_url: 'https://x/3', user: { login: 'u' }, labels: [], assignees: [], updated_at: new Date(Date.now() - 40 * 86400000).toISOString() }
  assert.ok(formatWatchText('o/r', [item], {}).includes('躺了 40 天'), '消息里要标出来')
  assert.equal(priorityScore(item), 0, '默认不参与排序')
  assert.equal(priorityScore(item, { stale: true }), 2, '开启后 +2')
})

test('关联 PR：open 优先、去重、消息里提醒"已有 PR 在做"', () => {
  const nodes = [
    { __typename: 'CrossReferencedEvent', source: { __typename: 'PullRequest', number: 21, state: 'CLOSED', url: 'u21' } },
    { __typename: 'CrossReferencedEvent', source: { __typename: 'PullRequest', number: 20, state: 'OPEN', url: 'u20' } },
    { __typename: 'CrossReferencedEvent', source: { __typename: 'PullRequest', number: 20, state: 'OPEN', url: 'u20' } },
    { __typename: 'CrossReferencedEvent', source: { __typename: 'Issue', number: 99 } },
    { __typename: 'CrossReferencedEvent', source: null },
  ]
  const picked = pickLinkedPullRequests(nodes)
  assert.deepEqual(picked.map((p) => p.number), [20, 21], 'open 在前、去重、非 PR 忽略')
  assert.equal(pickLinkedPullRequests(null).length, 0)

  assert.equal(linkedPrNote(null), '')
  assert.equal(linkedPrNote([]), '')
  assert.equal(linkedPrNote([{ number: 20, state: 'OPEN' }]), '已有 PR #20（进行中）')
  assert.equal(linkedPrNote([{ number: 20, state: 'OPEN', draft: true }]), '已有 PR #20（进行中·草稿）', '草稿要说清楚')
  assert.equal(linkedPrNote([{ number: 21, state: 'MERGED', draft: true }]), '已有 PR #21（已合并）', '合并不可能是草稿，不加后缀')
  assert.equal(linkedPrNote([{ number: 22, state: 'OPEN', mergeable: 'CONFLICTING' }]), '已有 PR #22（进行中·有冲突）', '冲突要说')
  assert.equal(linkedPrNote([{ number: 23, state: 'OPEN', review: 'REVIEW_REQUIRED' }]), '已有 PR #23（进行中·等 review）')
  assert.equal(linkedPrNote([{ number: 26, state: 'OPEN', ci: 'FAILURE' }]), '已有 PR #26（进行中·CI 失败）')
  assert.equal(linkedPrNote([{ number: 26, state: 'OPEN', ci: 'PENDING' }]), '已有 PR #26（进行中·CI 运行中）')
  assert.equal(linkedPrNote([{ number: 26, state: 'OPEN', ci: 'SUCCESS' }]), '已有 PR #26（进行中）', 'CI 绿了不用提')
  assert.equal(linkedPrNote([{ number: 24, state: 'OPEN', review: 'CHANGES_REQUESTED' }]), '已有 PR #24（进行中·被要求修改）')
  assert.equal(
    linkedPrNote([{ number: 25, state: 'OPEN', mergeable: 'CONFLICTING', review: 'REVIEW_REQUIRED', draft: true }]),
    '已有 PR #25（进行中·草稿·有冲突·等 review）',
    '多个状态可叠加',
  )
  assert.equal(linkedPrNote([{ number: 21, state: 'MERGED' }]), '已有 PR #21（已合并）')
  assert.match(linkedPrNote([{ number: 20, state: 'OPEN' }, { number: 21, state: 'CLOSED' }]), /等 2 个/)

  const item = { number: 7, title: 'x', state: 'open', html_url: 'u7', user: { login: 'u' }, labels: [], assignees: [], linkedPr: [{ number: 20, state: 'OPEN' }] }
  assert.ok(formatWatchText('o/r', [item], {}).includes('已有 PR #20'), '消息里要提醒')
})

test('错误归类覆盖真实见过的 12 种（别退回 other）', () => {
  const cases = [
    ['unexpected EOF', 'network'],
    ['HTTP 403: API rate limit exceeded for user ID 1.', 'ratelimit'],
    ['gh: Not Found (HTTP 404)', 'notfound'],
    ['dial tcp 140.82.114.6:443: i/o timeout', 'network'],
    ['Bad credentials', 'auth'],
    ['error: unable to get local issuer certificate', 'network'],
    ['HTTP 502 Bad Gateway', 'gateway'],
    ['secondary rate limit', 'ratelimit'],
    ['repository "o/r" not found', 'notfound'],
    ['gh: command not found', 'nogh'],
    ['context deadline exceeded', 'network'],
    ['You have exceeded a secondary rate limit', 'ratelimit'],
  ]
  for (const [text, kind] of cases) {
    const r = classifyGhError(text)
    assert.equal(r.kind, kind, `「${text}」应归为 ${kind}，实际 ${r.kind}`)
    assert.ok(r.hint && r.hint.length > 4, `「${text}」必须带一句人话提示`)
  }
  // "command not found" 不能被当成 notfound 仓库
  assert.equal(classifyGhError('gh: command not found').kind, 'nogh')
})

test('时段外要算清"还有多久开门"（并把轮询安排到那一刻）', () => {
  const at = (h, m) => new Date(2026, 10, 2, h, m, 0)
  // 时段内：0
  assert.equal(msUntilActiveWindow('09:00-18:00', at(10, 0)), 0)
  // 夜里 23:30，第二天 09:00 开门 → 9.5 小时
  assert.equal(msUntilActiveWindow('09:00-18:00', at(23, 30)), (9 * 60 + 30) * 60 * 1000)
  // 早上 07:00 → 2 小时
  assert.equal(msUntilActiveWindow('09:00-18:00', at(7, 0)), 2 * 60 * 60 * 1000)
  // 跨夜时段 22:00-06:00：凌晨 3 点在时段内
  assert.equal(msUntilActiveWindow('22:00-06:00', at(3, 0)), 0)
  // 跨夜时段：下午 15:00 → 到 22:00 还有 7 小时
  assert.equal(msUntilActiveWindow('22:00-06:00', at(15, 0)), 7 * 60 * 60 * 1000)
  // 非法/空 → 0（当作一直活跃）
  assert.equal(msUntilActiveWindow('', at(3, 0)), 0)
  assert.equal(msUntilActiveWindow('乱写', at(3, 0)), 0)
  // 永远 >= 1 秒，避免 0 延迟死循环
  assert.ok(msUntilActiveWindow('09:00-18:00', at(8, 59)) >= 1000)
})

test('msUntilActiveWindow：多段取最小正向等待并精确扣除当前秒数', () => {
  const at = (h, m, s = 0) => new Date(2026, 10, 2, h, m, s)
  const office = '09:00-12:00,14:00-23:00'
  assert.equal(msUntilActiveWindow(office, at(12, 30)), 90 * 60 * 1000)
  assert.equal(msUntilActiveWindow(office, at(12, 30, 45)), (90 * 60 - 45) * 1000)
  assert.equal(msUntilActiveWindow(office, at(13, 59, 59)), 1000)
  assert.equal(msUntilActiveWindow(office, at(14, 0, 30)), 0, '已在任一段就直接为 0')

  const mixed = '22:00-02:00;09:00-10:00'
  assert.equal(msUntilActiveWindow(mixed, at(2, 30)), 390 * 60 * 1000)
  assert.equal(msUntilActiveWindow(mixed, at(2, 30, 30)), (390 * 60 - 30) * 1000)
  assert.equal(msUntilActiveWindow(mixed, at(12, 30)), 570 * 60 * 1000, '跨夜段的下一次开门也要参与取最小值')
  assert.equal(msUntilActiveWindow(mixed, at(23, 0)), 0)
  assert.equal(msUntilActiveWindow('09:00-18:00', at(8, 59, 59)), 1000, '单段秒数精度不变')
  assert.equal(msUntilActiveWindow('09:00-12:00,', at(13, 0, 30)), 0, '非法整串继续 fail-open')
})

test('被每小时上限挡住时，要算得出"还有多久有名额"', () => {
  const now = Date.UTC(2026, 10, 2, 10, 0, 0)
  // 名额没满 -> 现在就可以
  assert.equal(nextWaketimeAt([now - 60_000], 6, now), now)
  // 满 6 次，最早那次在 30 分钟前 -> 还要等 30 分钟
  const times = [30, 25, 20, 15, 10, 5].map((min) => now - min * 60_000)
  assert.equal(nextWaketimeAt(times, 6, now), now - 30 * 60_000 + 60 * 60_000)
  // 过期的不算（超过 1 小时的自动剔除）
  assert.equal(nextWaketimeAt([now - 70 * 60_000], 6, now), now)
  // cap 非法/0 时按 6 兜底，不崩
  // 审核 T23：只断言 typeof 太弱 —— 返回任意数字都能过。真正的判据是「0 与默认 6 等价」。
  assert.equal(nextWaketimeAt(times, 0, now), nextWaketimeAt(times, 6, now), 'cap=0 应按 6 兜底')
  assert.equal(typeof nextWaketimeAt(times, 0, now), 'number')
})

test('隔离区回收：年龄线之外再加数量线（否则 6 次/小时 × 3 天 = 432 个副本）', () => {
  const now = Date.UTC(2026, 10, 2, 12, 0, 0)
  const mk = (name, minsAgo) => ({ name, mtimeMs: now - minsAgo * 60_000 })
  const entries = [1, 2, 3, 4, 5, 6, 7, 8].map((i) => mk('wt' + i, i)) // wt1 最新

  // 都在 3 天内（年龄线不回收），但数量线只留 5 个 -> 回收最旧的 3 个
  const out = staleWorktrees(entries, { now, keepMs: 3 * 86400_000, keepCount: 5 })
  assert.deepEqual(out.map((e) => e.name).sort(), ['wt6', 'wt7', 'wt8'])

  // keepCount 足够大时，只剩年龄线生效
  assert.equal(staleWorktrees(entries, { now, keepMs: 3 * 86400_000, keepCount: 100 }).length, 0)

  // 超龄的即使很新也要回收（wt1 是 3 天前的？不：这里造一个超龄的）
  const oldOne = [mk('old', 60 * 24 * 60)] // 60 天前
  const aged = staleWorktrees([...entries, ...oldOne], { now, keepMs: 3 * 86400_000, keepCount: 100 })
  assert.deepEqual(aged.map((e) => e.name), ['old'])

  // 非法 entry 不该让它崩
  assert.equal(staleWorktrees([null, {}, { name: 'x' }], { now }).length, 0)
})

test('会话级上限：多个守的唤醒次数要累加（单守上限挡不住多守叠加）', () => {
  const now = Date.now()
  const mk = (id, sessionId, times) => ({ id, sessionId, wakeTimes: times })
  const entries = [
    mk('a#s1', 's1', [now - 60_000, now - 120_000, now - 180_000]),
    mk('b#s1', 's1', [now - 90_000, now - 200_000]),
    mk('c#s2', 's2', [now - 60_000]),
    mk('d#s1', 's1', [now - 2 * 3600_000]), // 超过 1 小时，不计入
  ]
  assert.equal(sessionWakesLastHour(entries, 's1', now), 5, 'a 3 次 + b 2 次；过期的不算')
  assert.equal(sessionWakesLastHour(entries, 's2', now), 1)
  assert.equal(sessionWakesLastHour(entries, 'nope', now), 0)
  // 也支持传对象（readState().watchers 的形态）
  const asObject = Object.fromEntries(entries.map((e) => [e.id, e]))
  assert.equal(sessionWakesLastHour(asObject, 's1', now), 5)
  // 空/坏数据不崩
  assert.equal(sessionWakesLastHour(null, 's1', now), 0)
  assert.equal(sessionWakesLastHour([null, {}], 's1', now), 0)
  assert.equal(sessionWakesLastHour(entries, '', now), 0)
})

test('同会话多条唤醒要合并成一条（实测三守相位只差 1 秒）', () => {
  assert.equal(mergeWakeTexts([]), '')
  assert.equal(mergeWakeTexts(['只有一条']), '只有一条', '单条不加包装')
  assert.equal(mergeWakeTexts(['', '   ']), '', '空内容丢掉')
  const merged = mergeWakeTexts(['A 仓库有 2 条', 'B 仓库有 1 条', 'C 仓库有 3 条'])
  assert.ok(merged.includes('3 处变化'), '要说清合并了几处：' + merged.slice(0, 60))
  assert.ok(merged.includes('第 1 处') && merged.includes('第 3 处'), '每处都要有分隔')
  assert.ok(merged.includes('A 仓库有 2 条') && merged.includes('C 仓库有 3 条'), '内容不能丢')
})

test('合并时同一段【完成标准】只保留一份（实测能砍掉近一半长度）', () => {
  const item = (n, repo) => ({ number: n, title: repo + ' 的标题', state: 'open', html_url: 'https://x/' + n, user: { login: 'u' }, labels: [], assignees: [] })
  const opts = {
    criteria: ['改了什么：…', '怎么验证的：…', '回写到哪：…'],
    goal: '让客户的问题当天有回应',
  }
  const a = formatWatchText('o/repoA', [item(1, 'repoA')], opts)
  const b = formatWatchText('o/repoB', [item(2, 'repoB')], opts)
  const merged = mergeWakeTexts([a, b])
  const count = (needle) => (merged.match(new RegExp(needle, 'g')) || []).length
  assert.equal(count('【完成标准】'), 1, '完成标准只该出现一次')
  assert.equal(count('本条目主理目标'), 1, '目标行只该出现一次')
  assert.ok(merged.includes('repoA') && merged.includes('repoB'), '两个仓库的内容都要在')
  assert.ok(merged.length < a.length * 2, '合并后应明显短于简单拼接：' + merged.length + ' vs ' + a.length * 2)

  // 完成标准不同则各自保留（不能误删）
  const c = formatWatchText('o/repoC', [item(3, 'c')], { criteria: ['另一套标准'] })
  const mixed = mergeWakeTexts([a, c])
  assert.equal((mixed.match(new RegExp('【完成标准】', 'g')) || []).length, 2, '不同的完成标准要都留着')
})

test('回收节流：没超额且刚跑过就跳过；超额必须立刻跑', () => {
  const now = Date.UTC(2026, 10, 2, 12, 0, 0)
  // 刚跑过（1 分钟前），数量没超额 -> 跳过
  assert.equal(shouldRunCleanup({ count: 3, keepCount: 5, lastRunAt: now - 60_000, now, intervalMs: 600_000 }).run, false)
  // 超过 10 分钟 -> 跑
  assert.equal(shouldRunCleanup({ count: 3, keepCount: 5, lastRunAt: now - 11 * 60_000, now, intervalMs: 600_000 }).run, true)
  // 超额：无论刚跑没跑过都要跑（否则会堆）
  const over = shouldRunCleanup({ count: 9, keepCount: 5, lastRunAt: now - 1000, now, intervalMs: 600_000 })
  assert.equal(over.run, true)
  assert.equal(over.reason, 'over-cap')
  // 从没跑过 -> 跑
  assert.equal(shouldRunCleanup({ count: 1, keepCount: 5, lastRunAt: 0, now }).run, true)
  // 坏数据不崩
  assert.equal(typeof shouldRunCleanup({}).run, 'boolean')
  assert.equal(typeof shouldRunCleanup().run, 'boolean')
})

test('迷你时间线：有界、只留最近 N 条、坏数据不崩', () => {
  assert.deepEqual(pushEvent(null, { kind: 'wake', text: 'x' }).length, 1)
  assert.deepEqual(pushEvent([], null), [], '没有 kind 的事件丢掉')
  let events = []
  for (let i = 0; i < 30; i += 1) events = pushEvent(events, { kind: 'wake', text: 'e' + i }, 20)
  assert.equal(events.length, 20, '必须有界')
  assert.ok(events[19].text === 'e29', '保留最近的：' + events[19].text)
  assert.ok(!events.some((e) => e.text === 'e0'), '最早的被挤掉')
  // 字段会被裁剪，避免脏数据撑大状态文件
  const long = pushEvent([], { kind: 'x'.repeat(80), text: 'y'.repeat(400) })
  assert.ok(long[0].kind.length <= 24 && long[0].text.length <= 160)
  assert.ok(/T/.test(long[0].at), '要带时间戳')
})

test('连续同一条事件合并成带次数的一条（否则每轮一样的记录会刷满 20 条）', () => {
  let events = []
  for (let i = 0; i < 10; i += 1) events = pushEvent(events, { kind: 'cap-watcher', text: '每小时最多唤醒 6 次' })
  assert.equal(events.length, 1, '连续 10 次应合并成 1 条')
  assert.equal(events[0].count, 10, '次数要记下来：' + JSON.stringify(events[0]))

  // 中间夹了别的事件就不合并，且合并后计数重新开始
  events = pushEvent(events, { kind: 'wake', text: '唤醒了 2 条：#1 #2' })
  events = pushEvent(events, { kind: 'cap-watcher', text: '每小时最多唤醒 6 次' })
  assert.equal(events.length, 3, '不连续就不该合并：' + JSON.stringify(events.map((e) => e.kind)))
  assert.equal(events[2].count, undefined, '新的一条没有次数')

  // 同样的 kind 但文案不同也不合并（不同原因要分开看）
  events = pushEvent(events, { kind: 'cap-watcher', text: '这条会话一小时内已被唤醒 12 次' })
  assert.equal(events.length, 4)

  // 合并后仍然有界
  let many = []
  for (let i = 0; i < 50; i += 1) many = pushEvent(many, { kind: 'k' + (i % 3), text: 't' + i })
  assert.equal(many.length, 20)
})

test('合并事件要能回答"持续了多久"（at 是最新、since 是首次）', () => {
  const t0 = '2026-11-02T10:00:00.000Z'
  const t1 = '2026-11-02T10:42:00.000Z'
  let events = pushEvent([], { kind: 'cap-watcher', text: 'x', at: t0 })
  assert.equal(events[0].since, t0, '首次发生时间要记下来')
  events = pushEvent(events, { kind: 'cap-watcher', text: 'x', at: t1 })
  assert.equal(events.length, 1)
  assert.equal(events[0].since, t0, 'since 不能被覆盖成最新时间')
  assert.equal(events[0].at, t1, 'at 要更新为最新')
  assert.equal(events[0].count, 2)

  assert.equal(durationText(t0, t1), '42 分钟')
  assert.equal(durationText(t0, '2026-11-02T12:05:00.000Z'), '2 小时 5 分')
  assert.equal(durationText(t0, '2026-11-02T12:00:00.000Z'), '2 小时')
  assert.equal(durationText(t0, t0), '不到 1 分钟')
  assert.equal(durationText(null, t1), '', '缺输入给空')
  assert.equal(durationText(t1, t0), '', '反向时间给空')
})

test('叫醒了但没回音：ack 出现过就清零，没有就累加', () => {
  const wake = '2026-11-02T10:00:00.000Z'
  // 还没唤醒过：保持原状
  assert.equal(silentStreak({ previousWakeAt: null, lastAckedAt: null, previousStreak: 0 }), 0)
  // 唤醒过、没有 ack -> 累加
  assert.equal(silentStreak({ previousWakeAt: wake, lastAckedAt: null, previousStreak: 0 }), 1)
  assert.equal(silentStreak({ previousWakeAt: wake, lastAckedAt: null, previousStreak: 2 }), 3)
  // 唤醒后出现了 ack -> 清零
  assert.equal(silentStreak({ previousWakeAt: wake, lastAckedAt: '2026-11-02T10:05:00.000Z', previousStreak: 4 }), 0)
  // ack 在唤醒之前（上一轮的 ack）-> 不算这次的回音
  assert.equal(silentStreak({ previousWakeAt: wake, lastAckedAt: '2026-11-02T09:00:00.000Z', previousStreak: 1 }), 2)
  // 坏数据不崩
  assert.equal(silentStreak({ previousWakeAt: '乱写', previousStreak: 2 }), 2)
  assert.equal(typeof silentStreak(), 'number')
})

test('按仓库汇总：同仓库合并、有问题的排前面、徽章去重', () => {
  const list = [
    { repo: 'ok/one', enabled: true, lastWake: '2026-11-02T09:00:00Z', silentWakes: 0 },
    { repo: 'bad/two', enabled: false, lastWake: '2026-11-02T10:00:00Z', silentWakes: 0, lastError: 'boom' },
    { repo: 'silent/three', enabled: true, lastWake: null, silentWakes: 3 },
    { repo: 'ok/one', enabled: true, lastWake: '2026-11-02T11:00:00Z', silentWakes: 1, repoAccess: { repo: 'ok/one', push: false } },
    { repo: 'ok/one', enabled: true, silentWakes: 0, repoAccess: { repo: 'ok/one', push: false } },
  ]
  const groups = summarizeByRepo(list)
  assert.deepEqual(groups.map((g) => g.repo), ['bad/two', 'silent/three', 'ok/one'], '错误优先、其次未回音、最后正常')
  const one = groups.find((g) => g.repo === 'ok/one')
  assert.equal(one.count, 3, '三条守合成一组')
  assert.equal(one.enabled, 3)
  assert.equal(one.lastWake, '2026-11-02T11:00:00Z', '取最近的唤醒时间')
  assert.equal(one.silentWakes, 1, '取最大的未回音次数')
  assert.equal(one.badges.length, 1, '同样的徽章只留一枚：' + JSON.stringify(one.badges))
  const bad = groups.find((g) => g.repo === 'bad/two')
  assert.equal(bad.errors, 1)
  assert.deepEqual(summarizeByRepo(null), [])
  assert.deepEqual(summarizeByRepo([null, {}]), [])
})

test('被上限挡住的数量按字段统计，不靠匹配文案', () => {
  const list = [
    { id: 'a#s', deferReason: 'cap-session' },
    { id: 'b#s', deferReason: 'cap-watcher' },
    { id: 'c#s', deferReason: 'ratelimit' },
    { id: 'd#s', deferReason: null },
    { id: 'e#s' },
    null,
  ]
  assert.equal(countCapped(list), 2)
  // 就算文案里写着"上限"，只要没字段就不算（这正是旧实现的误判来源）
  assert.equal(countCapped([{ id: 'x', lastDeferred: '每小时最多唤醒 6 次' }]), 0)
  assert.equal(countCapped({ a: { deferReason: 'cap-session' } }), 1, '支持对象入参')
  assert.equal(countCapped(null), 0)
})

test('拆分批量：剩余里绝不能出现已被选中的条目（真实消息里出现过重复）', () => {
  // 三条里按优先级会挑中 #42 和 #77（#77 在原始顺序里排最后）
  const fresh = [
    { number: 42, updated_at: '2026-11-02T09:58:00Z', labels: [] },
    { number: 43, updated_at: '2026-11-02T09:20:00Z', labels: [] },
    { number: 77, updated_at: '2026-11-02T08:30:00Z', labels: [], pull_request: {} },
  ]
  const { listed, rest } = splitBatch(fresh, 2)
  const listedNumbers = listed.map((i) => i.number)
  const restNumbers = rest.map((i) => i.number)
  assert.equal(listed.length + rest.length, fresh.length, '两边加起来必须是全部')
  for (const n of restNumbers) assert.ok(!listedNumbers.includes(n), '#' + n + ' 同时出现在两边：' + JSON.stringify({ listedNumbers, restNumbers }))
  assert.deepEqual([...listedNumbers, ...restNumbers].sort(), [42, 43, 77])
})

test('单条追溯：把"为什么没叫醒"拼成一条结论', () => {
  const watcher = {
    repo: 'acme/x',
    seen: { 42: '2026-11-02T09:55:00.000Z' },
    lastReported: { 42: '2026-11-02T09:55:00.000Z' },
    filteredLog: [{ at: '2026-11-02T09:30:00.000Z', number: 51, title: 'x', reason: '已关闭' }],
    history: [
      { at: '2026-11-02T09:55:00.000Z', numbers: [42], ok: true, reason: null },
      { at: '2026-11-02T09:41:00.000Z', numbers: [43], ok: false, reason: 'agent busy (running)' },
    ],
  }
  const hit = itemTrace(watcher, 42)
  assert.match(hit.verdict, /已经唤醒过 1 次/)
  assert.equal(hit.seen, '2026-11-02T09:55:00.000Z')
  assert.equal(hit.wakes.length, 1)

  const filtered = itemTrace(watcher, 51)
  assert.match(filtered.verdict, /被过滤掉了：已关闭/)
  assert.equal(filtered.wakes.length, 0)

  const failed = itemTrace(watcher, 43)
  assert.match(failed.verdict, /尝试唤醒过 1 次但都没成功/)
  assert.equal(failed.wakes[0].ok, false)

  const unknown = itemTrace(watcher, 999)
  assert.match(unknown.verdict, /还没轮到它/)
  assert.equal(itemTrace(watcher, null), null)
  assert.equal(itemTrace(null, 1), null)
})

test('用满了要给具体数字建议（别让客户自己算）', () => {
  // 没用满 -> 不给建议
  assert.equal(suggestSessionCap({ used: 3, cap: 12, capped: 0 }), null)
  // 用满但没守着被挡 -> 温和上调（1.5 倍）
  assert.equal(suggestSessionCap({ used: 12, cap: 12, capped: 0 }), 18)
  // 用满且有守被挡 -> 翻倍
  assert.equal(suggestSessionCap({ used: 12, cap: 12, capped: 3 }), 24)
  // 封顶 60
  assert.equal(suggestSessionCap({ used: 40, cap: 40, capped: 2 }), 60)
  // 坏数据不崩，且不低于 1
  const weird = suggestSessionCap({ used: 'x', cap: 'y', capped: 'z' })
  assert.equal(weird, null)
  assert.ok(suggestSessionCap({ used: 99, cap: 1, capped: 1 }) >= 1)
})

test('按天累计：同日累加、只留最近 N 天、坏数据不崩', () => {
  let daily = {}
  daily = bumpDailyWakes(daily, '2026-11-02T10:00:00Z')
  daily = bumpDailyWakes(daily, '2026-11-02T11:00:00Z')
  assert.equal(daily['2026-11-02'], 2, '同一天要累加')

  for (let i = 1; i <= 9; i += 1) {
    daily = bumpDailyWakes(daily, '2026-10-' + String(i).padStart(2, '0') + 'T10:00:00Z')
  }
  assert.ok(Object.keys(daily).length <= 7, '最多保留 7 天：' + Object.keys(daily).length)
  assert.ok(!('2026-10-01' in daily), '最早的那天应被挤掉')

  assert.deepEqual(bumpDailyWakes(null, 'bad-input'), {}, '坏日期不写入')
  assert.equal(dailySummary({}), null)
  assert.deepEqual(dailySummary({ a: '3', b: 2 }), { days: 2, total: 5, avg: 2.5, today: 0 })
  // today 取当天那一格
  assert.equal(dailySummary({ '2026-11-02': 4, '2026-11-01': 2 }, '2026-11-02T09:00:00Z').today, 4)
})

test('"今天明显比平时忙"要保守：历史不足或高得不多都不提示', () => {
  // 历史不足 3 天 -> 不提示
  assert.equal(busierThanUsual({ days: 2, avg: 3, today: 99 }), false)
  // 历史为 0 -> 没有基线，不提示
  assert.equal(busierThanUsual({ days: 5, avg: 0, today: 10 }), false)
  // 高出不到 2 倍 -> 不提示
  assert.equal(busierThanUsual({ days: 4, avg: 5, today: 9 }), false)
  // 刚好 2 倍 -> 提示
  assert.equal(busierThanUsual({ days: 4, avg: 5, today: 10 }), true)
  // 明显更忙 -> 提示
  assert.equal(busierThanUsual({ days: 7, avg: 3, today: 20 }), true)
  // 坏输入不崩
  assert.equal(busierThanUsual(null), false)
  assert.equal(busierThanUsual({}), false)
})

test('结构化状态视图：文本与 JSON 出自同一份数据', () => {
  const entries = [
    { repo: 'a/x', sessionId: 's1', intervalSec: 60, enabled: true, deferReason: 'cap-session', silentWakes: 2, wakeTimes: [], sessionMaxWakes: 12 },
    { repo: 'b/y', sessionId: 's1', intervalSec: 120, enabled: false, observe: true, filters: { labels: ['bug'], onlyAssigned: true }, wakeTimes: [] },
  ]
  const view = statusView(entries)
  assert.equal(view.watchers.length, 2)
  assert.equal(view.session.id, 's1')
  assert.equal(view.session.cap, 12)
  assert.equal(view.watchers[0].deferReason, 'cap-session')
  assert.equal(view.watchers[0].silentWakes, 2)
  assert.equal(view.watchers[1].enabled, false, '暂停要如实反映')
  assert.equal(view.watchers[1].observe, true)
  assert.deepEqual(view.watchers[1].labels, ['bug'])
  assert.equal(view.watchers[1].onlyAssigned, true)
  // 空输入不崩
  const empty = statusView([])
  assert.equal(empty.watchers.length, 0)
  assert.equal(empty.session.used, 0)
})

test('跳过行要说总数（只说前三个原因会让人以为只有这些）', () => {
  const items = [{ number: 1, title: 'x', state: 'open', html_url: 'https://x/1', user: { login: 'u' }, labels: [], assignees: [] }]
  const text = formatWatchText('o/r', items, {
    changedTotal: 9, batchLimit: 1,
    skippedReasons: { '已关闭': 5, '机器人': 2, '草稿 PR': 1, '已 ack': 1 },
  })
  assert.ok(text.includes('本轮跳过 9 条'), '总数要是 5+2+1+1=9：' + text.split(String.fromCharCode(10)).find((l) => l.includes('跳过')))
  assert.ok(text.includes('已关闭 × 5'), '前三个原因要列出')
  assert.ok(text.includes('草稿 PR × 1'), '第三个原因在列表里')
  assert.ok(!text.includes('已 ack × 1'), '第四个原因不再列（只列前三个）')
  assert.ok(text.includes('等）'), '被截断时要标"等"')

  // 没有跳过时不该出现这一行
  const none = formatWatchText('o/r', items, { changedTotal: 1, batchLimit: 1, skippedReasons: {} })
  assert.ok(!none.includes('本轮跳过'), '没有跳过就不要提')
})

test('每一类错误都要给出"下一步"（客户看到错误时最怕不知道做什么）', () => {
  const samples = [
    'HTTP 401: Bad credentials',
    'HTTP 403: API rate limit exceeded',
    'HTTP 502: Bad Gateway',
    'gh: command not found',
    'HTTP 404: Not Found',
    'Get "https://api.github.com/x": EOF',
    'something totally unexpected',
  ]
  for (const raw of samples) {
    const got = classifyGhError(raw)
    assert.ok(got.hint && got.hint.length > 0, got.kind + ' 缺下一步：' + raw)
    assert.ok(got.short.length > 0, got.kind + ' 缺可读描述')
  }
  // 兜底类必须指向一个可执行动作
  const fallback = classifyGhError('something totally unexpected')
  assert.equal(fallback.kind, 'other')
  assert.match(fallback.hint, /watch_doctor|重试/)
})

test('只有一条变化时不再解释「为什么是这几条」（那是噪音）', () => {
  const one = [{ number: 7, title: 'x', state: 'open', html_url: 'https://x/7', user: { login: 'u' }, labels: [], assignees: [] }]
  const single = formatWatchText('o/r', one, { changedTotal: 1, batchLimit: 5 })
  assert.ok(!single.includes('【为什么是这几条】'), '单条不该解释排序：' + single.slice(0, 120))
  assert.ok(single.includes('#7'), '条目本身还要在')

  // 多条时解释必须保留（客户要知道为什么没铺开）
  const many = [one[0], { ...one[0], number: 8 }]
  const multi = formatWatchText('o/r', many, { changedTotal: 9, batchLimit: 5 })
  assert.ok(multi.includes('【为什么是这几条】'), '多条要有解释')
  assert.ok(multi.includes('本轮共 9 条变化'), '解释里要带总数')

  // 单条但有跳过时，跳过信息仍要说（那不是排序解释，是"我还看过别的"）
  const withSkip = formatWatchText('o/r', one, { changedTotal: 1, batchLimit: 5, skippedReasons: { '已关闭': 2 } })
  assert.ok(withSkip.includes('本轮跳过 2 条'), '跳过信息不能丢')
})

test('之前叫醒过的条目要在消息里标出来（这不是新问题）', () => {
  const item = (n) => ({ number: n, title: 't' + n, state: 'open', html_url: 'https://x/' + n, user: { login: 'u' }, labels: [], assignees: [], updated_at: '2026-11-01T10:00:00Z' })
  const text = formatWatchText('o/r', [item(7), item(8)], {
    changedTotal: 4, batchLimit: 5,
    seenBefore: { 7: '2026-10-30T08:00:00Z' },
  })
  const line7 = text.split(String.fromCharCode(10)).find((l) => l.startsWith('#7')) || ''
  const line8 = text.split(String.fromCharCode(10)).find((l) => l.startsWith('#8')) || ''
  assert.ok(line7.includes('之前叫醒过'), '叫醒过的要标：' + line7)
  assert.ok(line7.includes('2026-10-30'), '要带日期')
  assert.ok(!line8.includes('之前叫醒过'), '没叫醒过的不该标')

  // 没有 seenBefore 时行为不变
  const plain = formatWatchText('o/r', [item(7)], { changedTotal: 1, batchLimit: 5 })
  assert.ok(!plain.includes('之前叫醒过'))
})

test('ack 标签被人手动删掉：本地水位仍然挡住重复叫醒（三种情形都验一遍）', () => {
  const item = (over = {}) => ({
    number: 12, title: 't', state: 'open', html_url: 'https://x/12',
    user: { login: 'u' }, labels: [], assignees: [],
    updated_at: '2026-11-02T10:00:00.000Z', ...over,
  })
  const labelled = item({ labels: [{ name: '主理鱼:已处理' }] })

  // ① 标签在：跳过，并留下可追溯的记录
  assert.equal(hasAckLabel(labelled), true, '有标签就要认出来')
  assert.equal(hasAckLabel(item()), false)

  // ② 标签被删、但本地水位还在：不重复叫醒（updated_at 没有变新）
  const state = { seen: { 12: '2026-11-02T10:00:00.000Z' }, cursor: '2026-11-01T00:00:00.000Z' }
  const afterDelete = partitionItems([item()], state, { cooldownMs: 180000 })
  assert.equal(afterDelete.fresh.length, 0, '水位挡住重复叫醒')

  // ③ 标签被删、水位也没了（换了机器 / 状态重建）：会再叫醒一次 —— 这是设计取舍
  const afterLoss = partitionItems([item()], { seen: {}, cursor: '2026-11-01T00:00:00.000Z' })
  assert.equal(afterLoss.fresh.length, 1, '两边都没痕迹时会再叫醒一次（可接受）')

  // 边界：条目被编辑过（updated 变新）时，即使有水位也会重新叫醒 —— 客户改了内容
  const edited = item({ updated_at: '2026-11-03T00:00:00.000Z' })
  const afterEdit = partitionItems([edited], state, { cooldownMs: 180000 })
  assert.equal(afterEdit.fresh.length, 1, '内容变了要重新处理')
})

test('永久性错误（404 / 改名）至少等半小时再试 —— 别反复撞不存在的资源', () => {
  // 依据：GitHub 最佳实践「wait much longer before you check again」
  assert.equal(watchModule.permanentBackoffMs('notfound', 60000), 30 * 60 * 1000)
  assert.equal(watchModule.permanentBackoffMs('moved', 60000), 30 * 60 * 1000)
  assert.equal(watchModule.permanentBackoffMs('network', 60000), 0, '网络问题不该被当成永久错误')
  assert.equal(watchModule.permanentBackoffMs('ratelimit', 60000), 0)
  // 配置的间隔更长时取配置
  assert.equal(watchModule.permanentBackoffMs('notfound', 45 * 60 * 1000), 45 * 60 * 1000)
})

test('进入时段外等待时清掉旧错误（否则面板会一直显示「异常」）', () => {
  const entry = {
    activeHours: '09:00-23:00',
    lastError: 'gh: HTTP 304（没归类的错误）',
    lastErrorAt: '2026-11-02T14:30:50.655Z',
    consecutiveFailures: 4,
  }
  watchModule.enterActiveHoursDefer(entry, 597 * 60000, '09:00-23:00')
  assert.equal(entry.deferReason, 'active-hours')
  assert.equal(entry.lastError, null, '旧错误要清掉')
  assert.equal(entry.lastErrorAt, null)
  assert.equal(entry.consecutiveFailures, 0, '失败计数也要归零')
  assert.ok(entry.lastDeferred.includes('597 分钟'), '要说清多久后开始：' + entry.lastDeferred)
  assert.ok(Date.parse(entry.nextAt) > Date.now(), 'nextAt 要指向未来')
})

test('凭证失效要走 30 分钟退避（auth 不会自己好）', () => {
  // 依据：401 重试无意义，反复 401 还可能被风控当成异常
  assert.equal(watchModule.permanentBackoffMs('auth', 60000), 30 * 60 * 1000)
  assert.equal(watchModule.permanentBackoffMs('network', 60000), 0, '网络抖动仍按指数退避')
})

test('合并唤醒消息：收尾的「接下来」只保留一份（内容不同的完成标准照样各留）', () => {
  const tail = String.fromCharCode(10, 10) + '接下来：' + String.fromCharCode(10)
    + '1. 先读仓库 AGENTS.md 的判断规则；' + String.fromCharCode(10)
    + '2. 没有测试结果不算完成；' + String.fromCharCode(10)
    + '3. 做完一条就写回 GitHub。'
  const items = [1, 2, 3].map((n) => '【主理鱼】o/r 有 1 条新动态：' + String.fromCharCode(10)
    + '# ' + n + ' 标题' + String.fromCharCode(10) + '【完成标准】' + String.fromCharCode(10)
    + '1. 第 ' + n + ' 条的标准' + tail)
  const merged = watchModule.mergeWakeTexts(items)
  const tailCount = (merged.match(/接下来：/g) || []).length
  assert.equal(tailCount, 1, '收尾只该出现一次（实际 ' + tailCount + '）')
  for (const n of [1, 2, 3]) {
    assert.ok(merged.includes('第 ' + n + ' 条的标准'), '每条各自的完成标准要保留')
  }
  // 结构断言为主：合并后会多出「—— 第 N 处 ——」分隔行，所以长度只要求净省下一点
  const saved = items.join('').length - merged.length
  assert.ok(saved > 30, '合并后要净省下长度（实际省 ' + saved + '）')
})

test('重试预算：连续失败到第 6 次就放慢到 2 小时一次（不再密集重试）', () => {
  const base = 60000
  const at = (f) => Math.round(watchModule.nextDelayMs({ consecutiveFailures: f }, base) / 60000)
  assert.equal(at(0), 1, '没失败就按配置间隔')
  assert.equal(at(1), 2)
  assert.equal(at(3), 8)
  assert.ok(at(5) <= 30, '预算内不超过 30 分钟')
  assert.ok(at(6) >= 60, '到预算后明显放慢（实际 ' + at(6) + ' 分钟）')
  assert.equal(at(20), 120, '最多 2 小时一次')
})

test('找不到 gh 的报法要认全（Windows 的 cmd 措辞与 Node 的 ENOENT）', () => {
  // 出处：https://nodejs.org/api/errors.html#common-system-errors
  const cases = [
    'spawn gh ENOENT',
    'gh: command not found',
    "'gh' is not recognized as an internal or external command,",
  ]
  for (const text of cases) {
    const why = watchModule.classifyGhError(text)
    assert.equal(why.kind, 'nogh', text + ' → ' + why.kind)
    assert.ok(why.hint.includes('PATH'), '要指向 PATH：' + why.hint)
  }
})

test('403 要分成两件事：限流（等着）与权限不足（要改 token/仓库权限）', () => {
  const rate = watchModule.classifyGhError('gh: HTTP 403: API rate limit exceeded for 1.2.3.4')
  assert.equal(rate.kind, 'ratelimit')
  assert.ok(rate.hint.includes('等'), '限流只要等：' + rate.hint)

  const perm = watchModule.classifyGhError('HTTP 403: Resource not accessible by integration')
  assert.equal(perm.kind, 'permission', '权限问题不能算限流')
  assert.ok(/token|权限/.test(perm.hint), '要指向 token/权限：' + perm.hint)

  const admin = watchModule.classifyGhError('HTTP 403: Must have admin rights to Repository.')
  assert.equal(admin.kind, 'permission')
})

test('未归类的错误要在事件流里留样本（否则永远补不上分类）', () => {
  const entry = { events: [] }
  watchModule.recordOtherError(entry, 'something nobody has seen before: xyz-123')
  assert.equal(entry.events.length, 1)
  assert.equal(entry.events[0].kind, 'other')
  assert.ok(entry.events[0].text.includes('xyz-123'), '要留下原始措辞')

  // 空内容不记（避免噪音）
  watchModule.recordOtherError(entry, '   ')
  assert.equal(entry.events.length, 1)

  // 最多留 3 条：一直记会刷满事件列表
  for (let i = 0; i < 6; i += 1) watchModule.recordOtherError(entry, 'sample-' + i)
  // 审核 T23：以前断言 <= 22 —— 恒真（实际最多 7 条），等于没测。断言真实上限。
  assert.ok(entry.events.length <= 8, '事件流上限该是 8 条以内：' + entry.events.length)
  assert.ok(entry.events.length >= 1, '刚记的几条不该被清空')
})

test('系统错误码各归其类：EACCES 是权限、EPIPE/ETIMEDOUT 是网络', () => {
  assert.equal(watchModule.classifyGhError('spawn gh EACCES').kind, 'permfile')
  assert.equal(watchModule.classifyGhError('spawn gh EPERM').kind, 'permfile')
  assert.equal(watchModule.classifyGhError('EPIPE: broken pipe, write').kind, 'network')
  assert.equal(watchModule.classifyGhError('ETIMEDOUT connect').kind, 'network')
})

test('唤醒消息的完成标准：有/无隔离区两种情况都对（曾经引用过不存在的 iso）', async () => {
  const { wakeCriteria } = await import('../lib/watch.js')
  const plain = wakeCriteria({})
  assert.equal(plain.length, 3)
  assert.ok(plain[2].includes('在 issue 里留言'), '没有隔离区时不该提分支：' + plain[2])
  assert.ok(!plain[2].includes('推分支'), '没有隔离区却说推分支 = 骗人：' + plain[2])

  const isolated = wakeCriteria({ isolation: { dir: '/tmp/wt', branch: 'b' } })
  assert.ok(isolated[2].includes('推分支并开 PR'), '有隔离区时要教它推分支：' + isolated[2])

  assert.ok(wakeCriteria()[2].includes('在 issue 里留言'))
})

test('lib/index.js 里不再引用未声明的 iso（那条 ReferenceError 只在空闲会话真发消息时才爆）', () => {
  const src = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
  const bad = src.split(/\r?\n/).filter((line) => {
    if (!/\biso\b/.test(line)) return false
    if (/isolation|iso\.|isoLine|const iso|let iso/.test(line)) return false
    if (/^\s*(\/\/|\*)/.test(line)) return false
    return true
  })
  assert.deepEqual(bad, [], '发现未声明的 iso 引用：' + bad.join(' | '))
})

test('「找不到会话」先给宽限期：重启后别让客户看到「请删除或重建」', async () => {
  const { sessionMissingVerdict, SESSION_MISSING_GRACE_MS } = await import('../lib/watch.js')
  const now = Date.parse('2026-11-04T12:00:00Z')

  // 第一次发现：进入宽限期，并记下起点
  const first = sessionMissingVerdict({ now })
  assert.equal(first.grace, true, '第一次不该直接判死')
  assert.equal(first.justNow, true)
  assert.ok(first.startedAt, '要记下起点，下一轮才知道过了多久')

  // 宽限期内：还是宽限
  const inside = sessionMissingVerdict({ missingSince: new Date(now - 2 * 60000).toISOString(), now })
  assert.equal(inside.grace, true, '两分钟还在宽限期内')
  assert.ok(inside.waitMin >= 1)

  // 超过宽限期：判为真的没了
  const expired = sessionMissingVerdict({ missingSince: new Date(now - SESSION_MISSING_GRACE_MS - 60000).toISOString(), now })
  assert.equal(expired.grace, false, '超过宽限期要判死')
  assert.ok(expired.waitedMin >= 11, '要报等了多久：' + expired.waitedMin)

  // 时间戳坏掉也不能卡死：当作刚发现
  assert.equal(sessionMissingVerdict({ missingSince: 'not-a-date', now }).justNow, true)
})

test('lib/index.js 里「会话已不在」必须走宽限期判断，而不是直接判死', () => {
  const src = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')
  assert.ok(src.includes('sessionMissingVerdict('), '要调用宽限期判断')
  assert.ok(!/setEntryError\(entry, '会话已不在：请删除或重建这条主理鱼'\)/.test(src), '不许再出现那句不可逆的建议原文')
})

test('首次同步不能说「新动态」：接上之前就在的条目要如实说', async () => {
  const { formatWatchText } = await import('../lib/watch.js')
  const item = { number: 7, title: 'x', user: { login: 'a' }, html_url: 'u', state: 'open' }

  const first = formatWatchText('o/r', [item], { firstSync: true }).split(String.fromCharCode(10))[0]
  assert.ok(first.includes('首次同步'), '第一次要说明这是首次同步：' + first)
  assert.ok(!first.includes('新动态'), '首次同步不该说「新动态」：' + first)

  const normal = formatWatchText('o/r', [item], {}).split(String.fromCharCode(10))[0]
  assert.ok(normal.includes('新动态'), '平时仍是新动态：' + normal)
})

test('绑了智能体账号：唤醒消息要提身份，但**不许带路径**（PR #7 原设计会漏本机目录）', async () => {
  const { formatWatchText } = await import('../lib/watch.js')
  const item = { number: 7, title: 'x', user: { login: 'a' }, html_url: 'u', state: 'open' }

  const bound = formatWatchText('o/r', [item], { identityBound: true })
  assert.ok(bound.includes('【提交身份】'), '要提醒会话身份可能不一致')
  assert.ok(bound.includes('请向用户索取'), '要说清路径从哪来')
  assert.ok(!bound.includes('GH_CONFIG_DIR='), '不许把环境变量赋值整段塞进消息：' + bound.slice(0, 120))
  assert.ok(!/AppData|Users\\|\/home\//.test(bound), '不许出现本机路径')

  assert.ok(!formatWatchText('o/r', [item], {}).includes('【提交身份】'), '没绑就不该提')
})

test('lastReopened / lastStates 必须能跨轮存活（漏了白名单，面板永远看不到「被重新打开」）', async () => {
  const { mergePollResult, POLL_RESULT_FIELDS } = await import('../lib/watch.js')
  assert.ok(POLL_RESULT_FIELDS.includes('lastReopened'), 'lastReopened 要在白名单里')
  assert.ok(POLL_RESULT_FIELDS.includes('lastStates'), 'lastStates 要在白名单里')

  const merged = mergePollResult({ id: 'x', lastPoll: '2026-11-05T00:00:00Z' }, {
    lastReopened: 'IK1', lastStates: { IK1: 'open' }, lastPoll: '2026-11-05T01:00:00Z',
  })
  assert.equal(merged.lastReopened, 'IK1')
  assert.deepEqual(merged.lastStates, { IK1: 'open' })
})

test('白名单必须覆盖所有「轮询结果」字段（M1：漏一个就是「算出来了但没存」）', async () => {
  const { POLL_RESULT_FIELDS, mergePollResult } = await import('../lib/watch.js')
  // 这些字段都是轮询算出来的：漏一个，对应的功能就静默失效
  const must = [
    'etag', 'needsReauth', 'lastErrorAt', 'deferReason', 'silentWakes', 'prevWakeAt',
    'dailyWakes', 'absorbedLog', 'filterCounts', 'repoAccess', 'sessionMissingSince',
    'minIntervalSec', 'lastCleanupAt', 'lastReopened', 'lastStates',
    // 弹层「最近唤醒的是哪一条」：只在内存里算、漏了白名单就永远写不进状态文件
    'lastWakeItem',
  ]
  const missing = must.filter((f) => !POLL_RESULT_FIELDS.includes(f))
  assert.deepEqual(missing, [], '白名单漏了：' + missing.join(','))

  // 逐字段验证「真的能过去」
  const polled = {}; for (const f of must) polled[f] = 'x'
  const merged = mergePollResult({ id: 'r#s' }, polled)
  const dropped = must.filter((f) => merged[f] === undefined)
  assert.deepEqual(dropped, [], '这些字段在合并时被丢弃：' + dropped.join(','))
})

test('wakeTimes 被写成非数组也不许崩（坏数据的代价不该是整个面板 500）', async () => {
  const { pruneWakeTimes } = await import('../lib/watch.js')
  for (const bad of ['abc', {}, 0, true, { a: 1 }]) {
    assert.doesNotThrow(() => pruneWakeTimes(bad), '输入 ' + JSON.stringify(bad) + ' 不该抛')
    assert.deepEqual(pruneWakeTimes(bad), [], '输入 ' + JSON.stringify(bad) + ' 应得空数组')
  }
  // 正常输入照旧
  const now = Date.now()
  assert.equal(pruneWakeTimes([now - 1000, now - 7200_000], now).length, 1)
})

test('水位只许前进：并发 tick 手里的旧快照不许把 watch_ack 推进的 seen 写回去', async () => {
  const { mergeLegacyPollResult: mergePollResult } = await import('./fixtures/legacy-merge.mjs')
  // 模拟 writeState 的合并：盘上已是 05:00（ack 写的），内存里 tick 手里是 04:59
  const disk = { id: 'r#s', lastPoll: '2026-11-05T05:00:00.000Z', seen: { 42: '2026-11-05T05:00:00.000Z', 41: '2026-11-05T04:00:00.000Z' } }
  const mem = { id: 'r#s', lastPoll: '2026-11-05T04:59:00.000Z', seen: { 42: '2026-11-05T04:59:00.000Z' } }
  // mergePollResult 是「轮询结果并入盘上」，方向是 disk ← mem；这里验证它不会让 42 后退
  const merged = mergePollResult(disk, mem)
  assert.ok(
    Date.parse(merged.seen[42]) >= Date.parse(disk.seen[42]),
    'seen[42] 后退了：' + merged.seen[42] + ' < ' + disk.seen[42],
  )
})

test('partitionItems 收到非数组不许抛（坏状态会让该守永久退避）', async () => {
  const { partitionItems } = await import('./fixtures/legacy-watermark.mjs')
  for (const bad of ['abc', {}, 0, true, undefined, null]) {
    assert.doesNotThrow(() => partitionItems(bad, {}), '输入 ' + JSON.stringify(bad) + ' 不该抛')
    const { fresh, absorbed } = partitionItems(bad, {})
    assert.deepEqual(fresh, [])
    assert.deepEqual(absorbed, [])
  }
  // 正常输入照旧
  const { fresh } = partitionItems([{ number: 1, updated_at: '2026-11-05T00:00:00Z' }], {})
  assert.equal(fresh.length, 1)
})

test('repo 不许是 . 或 ..（能过字符类，但会拼进 URL 与磁盘路径）', async () => {
  const { parseRepoSpec } = await import('../lib/watch.js')
  for (const bad of ['../..', 'o/..', '../name', './name']) {
    const res = parseRepoSpec(bad)
    assert.equal(res.ok, false, bad + ' 应该被拒绝')
  }
  assert.equal(parseRepoSpec('o/r').ok, true)
  assert.equal(parseRepoSpec('gitee:o/r').provider, 'gitee')
})

// Issue #210 评估时顺带发现的缺陷：裸写/前缀写法里的**多余段**以前被静默丢掉。
// `mygroup/subteam/project`（GitLab 子组形态）会解析成 github:mygroup/subteam ——
// 于是守建在**另一个仓库**上，面板上还看不出错，属于数据损坏级静默失败。
// 反向风险：URL 写法本来就可能带 `/issues/3` 这类尾巴，那里必须继续只取前两段
// （test/gitee.test.mjs:24 钉着这条既有契约），所以判据只能按「非 URL」区分。
test('多段裸路径不许被静默截断成 owner/name；带尾巴的 URL 仍只取前两段', async () => {
  const { parseRepoSpec } = await import('../lib/watch.js')
  for (const bad of ['mygroup/subteam/project', 'a/b/c', 'a/b/c/d', 'gitee:a/b/c']) {
    const res = parseRepoSpec(bad)
    assert.equal(res.ok, false, bad + ' 多段裸路径必须报错，不能静默截断')
    assert.match(String(res.error), /两段|owner\/name/, bad + ' 的错误要说清只支持两段')
  }
  // 既有契约：URL 尾巴只取前两段
  assert.equal(parseRepoSpec('https://github.com/x/y/issues/3').repo, 'x/y')
  assert.equal(parseRepoSpec('https://gitee.com/Ghandi/workbuddy-pro').repo, 'Ghandi/workbuddy-pro')
  // 正例不回归
  assert.equal(parseRepoSpec('o/r').ok, true)
  assert.equal(parseRepoSpec('gitee:o/r').provider, 'gitee')
})

test('id=__proto__ 不能污染原型（T19：一次请求改掉 Object.prototype.enabled）', async () => {
  const { applyWatcherAction } = await import('../lib/watch.js')
  const state = { watchers: { 'a#b': { enabled: true } } }
  const res = applyWatcherAction(state, { action: 'pause', id: '__proto__' })
  assert.equal(res.ok, false, '__proto__ 必须被拒')
  assert.equal(({}).enabled, undefined, 'Object.prototype 被污染了')
  assert.equal(state.watchers['a#b'].enabled, true, '正常条目不该被动')
})

test('会话忙时**不许**推进水位（T20：否则下一轮 304，那条评论永远不再叫）', async () => {
  const { planWakeSettlement } = await import('./fixtures/legacy-plan.mjs')
  const entry = { seen: { 1: 'x' }, wakeTimes: [], history: [], silentWakes: 0, cursor: 'c0' }
  const busy = planWakeSettlement(entry, { ok: false, reason: 'session busy', fresh: [{ number: 42 }] })
  assert.equal(busy.advanceWatermark, false, '失败分支不许推进水位')
  assert.equal(busy.commitEtag, false, '失败分支不许提交 ETag（否则下一轮 304 直接 return）')
  assert.equal(busy.seen, undefined, '不该产出新的 seen')
  assert.equal(busy.cursor, undefined, '不该产出新的 cursor')
  assert.equal(busy.deferReason, 'busy')
  assert.ok(!busy.bumpBackoff, '会话忙是暂时的，别退避')
})

test('真正发出去之后才推进水位，且记账（T20：入队即记账会丢消息）', async () => {
  const { planWakeSettlement } = await import('./fixtures/legacy-plan.mjs')
  const entry = { seen: { 1: 'x' }, wakeTimes: [], history: [], silentWakes: 0 }
  const ok = planWakeSettlement(entry, {
    ok: true,
    fresh: [{ number: 42, updated_at: '2026-11-05T00:00:00.000Z' }],
    now: 1770000000000,
  })
  assert.equal(ok.advanceWatermark, true)
  assert.equal(ok.commitEtag, true)
  assert.ok(ok.seen['42'], '水位要包含这一批')
  assert.equal(ok.wakeTimes.length, 1, '唤醒次数要记')
  assert.ok(ok.dailyWakes, '当日唤醒数要记')
  assert.equal(ok.deferReason, null)
  assert.match(ok.eventText, /#42/)
})

test('水位只推「这次列出去的」：没列出的条目下一轮还要能提（T38：整批 fresh 全进水位 = 静默丢弃）', async () => {
  const { planWakeSettlement } = await import('./fixtures/legacy-plan.mjs')
  const fresh = [
    { number: 11, updated_at: '2026-11-05T00:01:00.000Z' },
    { number: 12, updated_at: '2026-11-05T00:02:00.000Z' },
    { number: 13, updated_at: '2026-11-05T00:03:00.000Z' },
  ]
  const listed = fresh.slice(0, 2)
  const entry = { seen: {}, cursor: '2026-11-01T00:00:00.000Z', wakeTimes: [], history: [], silentWakes: 0 }
  const ok = planWakeSettlement(entry, { ok: true, fresh, listed, now: 1770000000000 })
  assert.deepEqual(Object.keys(ok.seen).sort(), ['11', '12'], '只有列出去的进 seen')
  assert.equal(ok.cursor, entry.cursor, '没全列出时全局水位不许前移（否则 #13 被 floor 挡住）')
  // 全部列出去时才推全局水位
  const all = planWakeSettlement(entry, { ok: true, fresh: listed, listed, now: 1770000000000 })
  assert.equal(all.cursor, '2026-11-05T00:02:00.000Z', '全列出时水位推到这批最新')
})

test('「静默丢弃」回归：只列了 2/3 条时，第 3 条下一轮仍是 fresh', async () => {
  const { planWakeSettlement } = await import('./fixtures/legacy-plan.mjs')
    const { partitionItems } = await import('./fixtures/legacy-watermark.mjs')
  const items = [
    { number: 21, updated_at: '2026-11-05T00:01:00.000Z' },
    { number: 22, updated_at: '2026-11-05T00:02:00.000Z' },
    { number: 23, updated_at: '2026-11-05T00:03:00.000Z' },
  ]
  const entry = { seen: {}, cursor: '2026-11-01T00:00:00.000Z', wakeTimes: [], history: [], silentWakes: 0 }
  const settled = planWakeSettlement(entry, { ok: true, fresh: items, listed: items.slice(0, 2), now: 1770000000000 })
  const { fresh } = partitionItems(items, { seen: settled.seen, cursor: settled.cursor }, {})
  assert.deepEqual(fresh.map((item) => item.number), [23], '没列出的 #23 必须还能被提，不能静默消失')
})

test('失败的唤醒也要进 history（客户能看到「叫过但没叫醒」）', async () => {
  const { planWakeSettlement } = await import('./fixtures/legacy-plan.mjs')
  const res = planWakeSettlement({ history: [] }, { ok: false, reason: 'session not live', fresh: [{ number: 7 }] })
  assert.equal(res.history.length, 1)
  assert.equal(res.history[0].ok, false)
  assert.match(res.history[0].reason, /session not live/)
  assert.deepEqual(res.lastBatch, [7])
})

test('fresh 为空时水位不许清空（T39：pending 非空但本轮没新增 → cursor 被写成 null，下一轮重复唤醒）', async () => {
  const { planWakeSettlement } = await import('./fixtures/legacy-plan.mjs')
  const entry = { cursor: '2026-11-01T00:00:00.000Z', seen: {}, wakeTimes: [], history: [], silentWakes: 0 }
  const out = planWakeSettlement(entry, {
    ok: true,
    fresh: [],
    listed: [{ number: 41, updated_at: '2026-10-01T00:00:00.000Z' }],
  })
  // 纯函数层的防线：正常路径根本走不到这里（调用方 `fresh.length === 0` 就早退了），
  // 但一旦有人再放开那个早退，这里必须挡住 —— newestUpdatedAt([]) 是 null，
  // 写回等于把水位清空，下一轮旧内容会被当成「首次同步」重提。
  assert.equal(out.cursor, entry.cursor, 'fresh 为空时 newestUpdatedAt 返回 null，不许写回')
  assert.deepEqual(Object.keys(out.seen), ['41'], 'listed 里的条目照常进 seen')
})

test('batchLimit=1 连续两轮：先提第 1 条、下轮提第 2 条，且不重复第 1 条', async () => {
  const { planWakeSettlement } = await import('./fixtures/legacy-plan.mjs')
    const { partitionItems } = await import('./fixtures/legacy-watermark.mjs')
  // 真实 API 是 sort=updated&direction=desc（新→旧）：fixture 必须降序，
  // 否则「batchLimit=1 时第一轮列哪条」会和真机反着来（desc 下先列 #32）。
  const items = [
    { number: 32, updated_at: '2026-11-05T00:02:00.000Z' },
    { number: 31, updated_at: '2026-11-05T00:01:00.000Z' },
  ]
  // 旧水位必须**非 null**：`cursor: null` 会让「保留」与「清空」同值，断言等于空转。
  const entry = { seen: {}, cursor: '2026-10-01T00:00:00.000Z', wakeTimes: [], history: [], silentWakes: 0 }
  // 第一轮：只列第 1 条（batchLimit=1 的等价形状）
  const round1 = planWakeSettlement(entry, { ok: true, fresh: items, listed: items.slice(0, 1) })
  assert.deepEqual(Object.keys(round1.seen), ['32'], '第一轮只记列出去的第 1 条')
  assert.equal(round1.cursor, entry.cursor, '没全列出时全局水位不动（保持旧水位，不是 null）')
  // 第二轮：第 2 条仍是 fresh，第 1 条不能重复
  const r2 = partitionItems(items, { seen: round1.seen, cursor: round1.cursor }, {})
  assert.deepEqual(r2.fresh.map((i) => i.number), [31], '第 2 条要能被提，第 1 条不能重复')
  const round2 = planWakeSettlement(
    { ...entry, seen: round1.seen, cursor: round1.cursor },
    { ok: true, fresh: r2.fresh, listed: r2.fresh },
  )
  assert.deepEqual(Object.keys(round2.seen).sort(), ['31', '32'], '两轮之后两条都记过')
  assert.equal(round2.cursor, '2026-11-05T00:01:00.000Z', '全部列出时才推全局水位')
})

test('实际间隔 = 自己配置与 x-poll-interval 取大者（T23：以前测试在算自己的算术）', async () => {
  const { effectiveIntervalMs } = await import('../lib/watch.js')
  // 没有下限：用自己的
  assert.equal(effectiveIntervalMs({ minIntervalSec: 0 }, 60000), 60000)
  // 下限更大：用下限（**且乘 1000** —— 忘了乘就是 60 毫秒，轮询会变成疯转）
  assert.equal(effectiveIntervalMs({ minIntervalSec: 120 }, 60000), 120000)
  // 自己更大：用自己
  assert.equal(effectiveIntervalMs({ minIntervalSec: 10 }, 300000), 300000)
  // 坏值不该产出 NaN / 负数
  assert.equal(effectiveIntervalMs({ minIntervalSec: 'abc' }, 60000), 60000)
  assert.equal(effectiveIntervalMs(null, 60000), 60000)
  assert.ok(effectiveIntervalMs({ minIntervalSec: -99 }, 60000) > 0)
})

test('合并多条唤醒时「接下来」必须还在（T31 M2：去重把整段指令吃掉了）', async () => {
  const { mergeWakeTexts } = await import('../lib/watch.js')
  const one = '第 1 处\n【完成标准】\n- 有 ack\n接下来：\n1. 读 AGENTS.md\n2. 改\n3. 回'
  const two = '第 2 处\n【完成标准】\n- 有 ack\n接下来：\n1. 读 AGENTS.md\n2. 改\n3. 回'
  const merged = mergeWakeTexts([one, two])
  const tails = (merged.match(/接下来：/g) || []).length
  assert.equal(tails, 1, '合并后「接下来」应当恰好出现 1 次，实际 ' + tails)
  assert.match(merged, /读 AGENTS\.md/, '下一步指令不能丢')
  // 完成标准该去重（只留一份）
  assert.equal((merged.match(/【完成标准】/g) || []).length, 1, '完成标准应当只留一份')
})

test('「取前 N 条」说的是优先级，不是「最近更新」（T31 M3：文案与实际排序不符）', async () => {
  const { formatWatchText } = await import('../lib/watch.js')
  const list = [1, 2, 3, 4, 5].map((n) => ({ number: n, title: 't' + n, state: 'open', html_url: 'u' + n, updated_at: '2026-11-05T00:00:00Z' }))
  const text = formatWatchText('o/r', list, { batchLimit: 3, changedTotal: 9 })
  assert.ok(!text.includes('最近更新'), '不该再写「按最近更新」—— 实际按 priorityScore 排')
  assert.match(text, /按优先级取前 3 条/)
})

test('超长标题不会把行撑过 120 字符（T31 M1：175 字符的行会让聊天窗口一堵墙）', async () => {
  const { formatWatchText } = await import('../lib/watch.js')
  const huge = '【超长标题】' + '很长的说明文字'.repeat(30)
  const text = formatWatchText('o/r', [{ number: 55, title: huge, state: 'open', html_url: 'https://example.invalid/55' }], {})
  const over = text.split(String.fromCharCode(10)).filter((line) => [...line].length > 120)
  assert.equal(over.length, 0, '有行超过 120 字符：' + over.map((l) => [...l].length).join(','))
  assert.match(text, /…/, '超长标题应当带省略号，而不是硬切')
})

test('activeHours 格式写错要拒绝，不能静默变成全天有效（T32：回执照打 [activeHours=9-23]）', async () => {
  const { validateActiveHours } = await import('../lib/watch.js')
  assert.equal(validateActiveHours('09:00-23:00').ok, true)
  assert.equal(validateActiveHours('').ok, true, '空 = 不限时段')
  assert.equal(validateActiveHours(null).ok, true)
  for (const bad of ['9-23', '09:00~23:00', '9:00-25:00', '25:00-26:00', 'ab:cd-ef:gh']) {
    const res = validateActiveHours(bad)
    assert.equal(res.ok, false, bad + ' 应当被拒绝')
    assert.ok(res.reason && res.reason.includes('HH:MM'), bad + ' 要说明正确格式')
  }
})

test('validateActiveHours：逐段严格校验，逗号/分号规范化且保留段内空格', async () => {
  const { validateActiveHours } = await import('../lib/watch.js')
  assert.deepEqual(validateActiveHours('09:00-12:00, 14:00 - 23:00'), {
    ok: true, normalized: '09:00-12:00,14:00 - 23:00',
  })
  assert.deepEqual(validateActiveHours('22:00 - 02:00; 09:00-10:00'), {
    ok: true, normalized: '22:00 - 02:00,09:00-10:00',
  })
  assert.equal(validateActiveHours(' 09:00 - 23:00 ').normalized, '09:00 - 23:00', '单段只 trim 首尾，段内空格不变')
  assert.equal(validateActiveHours('').empty, true)
  assert.equal(validateActiveHours(null).empty, true)

  for (const bad of [
    '09:00-12:00,24:00-23:00', '09:00-12:00;14:60-23:00',
    '09:00-12:00,', '09:00-12:00;', ',09:00-12:00', ';09:00-12:00',
    '09:00-12:00,,14:00-23:00', '09:00-12:00;;14:00-23:00',
    '09:00-12:00, ,14:00-23:00', '09:00-12:00; ;14:00-23:00', ',', ';',
    '09:00-12:00,bad', '09:00~12:00,14:00-23:00',
  ]) {
    const result = validateActiveHours(bad)
    assert.equal(result.ok, false, '任一非法段或空段都要拒绝整串：' + JSON.stringify(bad))
    assert.match(result.reason, /HH:MM/, bad)
  }
})

test('唤醒失败的原因要客户能看懂（T33 M3：以前是 session not live 这种英文内部话）', async () => {
  const { decideWake } = await import('../lib/watch.js')
  const busy = decideWake('running').reason
  assert.match(busy, /[\u4e00-\u9fa5]/, '要有中文说明：' + busy)
  assert.match(busy, /顺延|等/, '要说下一步：' + busy)
  assert.match(busy, /busy/, '排查用的英文状态值要保留：' + busy)
})

test('lastReported 必须是有界的（T36 M1：以前只增不减，20 守跑 30 天约 14 MB）', async () => {
  const { recordReported } = await import('./fixtures/legacy-watermark.mjs')
  const now = Date.now()
  let state = { lastReported: {} }
  // 模拟 20 条守跑 400 轮（每小时一条新条目）
  for (let round = 0; round < 400; round += 1) {
    const fresh = Array.from({ length: 20 }, (_, i) => ({ number: round * 20 + i }))
    state.lastReported = recordReported(state, fresh, now + round * 3600 * 1000)
  }
  const count = Object.keys(state.lastReported).length
  assert.ok(count <= 200, '条数要有上限，实际 ' + count)
  assert.ok(JSON.stringify(state.lastReported).length < 8000, '体积要小，实际 ' + JSON.stringify(state.lastReported).length)
})

test('只理名单里的人（官方原型的 Policy 最小版：谁可以给你派活）', async () => {
  const { filterReason, normalizeFilters } = await import('../lib/watch.js')
  const by = (login, allow) => filterReason({ number: 1, state: 'open', user: { login }, labels: [], assignees: [] }, { allowAuthors: allow })
  assert.equal(by('alice', []), null, '空名单 = 谁都算（保持老行为）')
  assert.equal(by('alice', ['alice']), null, '名单里有她')
  assert.equal(by('Alice', ['alice']), null, '大小写不敏感')
  assert.equal(by('alice', ['@alice']), null, '允许带 @ 前缀')
  assert.match(String(by('bob', ['alice'])), /作者不在名单/, '不在名单要说明原因（能被 /state 和 trace 看到）')
  // normalizeFilters 要去掉 @，否则面板存下来的值匹配不上
  assert.deepEqual(normalizeFilters({ allowAuthors: ['@Alice', ' bob '] }).allowAuthors, ['Alice', 'bob'])
})

test('同一编号再被叫醒时，要带回上次 ack 留的话（诉求 2：不留手尾）', async () => {
  const { formatWatchText } = await import('../lib/watch.js')
  const items = [{ number: 7, title: '修登录', state: 'open', user: { login: 'alice' }, labels: [], assignees: [], html_url: 'https://x/7' }]
  const withNote = formatWatchText('o/r', items, { acked: { 7: { at: '2026-11-01T10:00:00Z', note: '已修，见 #57' } } })
  assert.match(withNote, /上次处理/, '要提示这条以前处理过')
  assert.match(withNote, /已修，见 #57/, '要把上次留的话原样带回')
  assert.match(withNote, /2026-11-01/, '要带日期，方便判断多久以前')
  const without = formatWatchText('o/r', items, {})
  assert.ok(!without.includes('上次处理'), '没记过就别硬编')
})

test('提过但没回执的条目，下一轮再提一次（Ticket「open」的最小版）', async () => {
  const { recordPendingWake, clearPending, pendingRetry } = await import('./fixtures/legacy-watermark.mjs')
  const t0 = '2026-11-05T00:00:00.000Z'
  const pending = recordPendingWake({}, [7, 8], t0)
  assert.equal(pending['7'].tries, 1)

  const items = [{ number: 7, state: 'open' }, { number: 8, state: 'open' }]
  // 冷却期内不提（不打断）
  assert.equal(pendingRetry(pending, items, { now: Date.parse('2026-11-05T00:05:00Z') }).retry.length, 0, '刚提过就别紧接着再提')
  // 过冷却期要提，并带上「第几次」
  const later = pendingRetry(pending, items, { now: Date.parse('2026-11-05T00:20:00Z') })
  assert.equal(later.retry.length, 2)
  assert.equal(later.retry[0].retryOf.tries, 1)
  // 次数用完就放弃（不打扰）
  const twice = recordPendingWake(pending, [7], '2026-11-05T00:20:00Z')
  assert.equal(pendingRetry(twice, items, { now: Date.parse('2026-11-05T00:40:00Z') }).retry.length, 1, '8 还能提一次，7 提满了')
  // 关掉的不提
  assert.equal(pendingRetry(pending, [{ number: 7, state: 'closed' }], { now: Date.parse('2026-11-05T00:20:00Z') }).retry.length, 0)
  // ack 之后彻底不提
  assert.equal(pendingRetry(clearPending(pending, [7, 8]), items, { now: Date.parse('2026-11-05T00:20:00Z') }).retry.length, 0)
})

test('★★★ ack 清空 pending 后，旧轮询快照不许把它复活（自激唤醒，2026-11-16 真机 #97）', async () => {
  const { mergeLegacyPollResult: mergePollResult } = await import('./fixtures/legacy-merge.mjs')
  // 真机时间线：15:13:36 watch_ack 清空 pending 并写下 lastAcked / acked；
  // 并发 tick 手里还是 ack **之前**的快照（15:09:09 那次 recordPendingWake）。
  const stored = {
    pending: {},
    lastAcked: { numbers: [97], at: '2026-11-16T15:13:36.271Z' },
    acked: { 97: { at: '2026-11-16T15:13:36.271Z' } },
  }
  const polled = {
    pending: { 97: { tries: 1, at: '2026-11-16T15:09:09.558Z' } },
    lastAcked: null,
    acked: null,
  }

  const merged = mergePollResult(stored, polled)

  assert.deepEqual(merged.pending, {},
    'ack 之后（at <= ackAt）的旧 pending 必须被丢掉，否则下一轮又重提一次')
  assert.deepEqual(merged.acked, { 97: { at: '2026-11-16T15:13:36.271Z' } },
    'acked 只增不删 —— 旧快照的 null 不能把它抹掉')
  assert.deepEqual(merged.lastAcked, stored.lastAcked,
    'lastAcked 只许前进')
})

test('★★★ ack #7 时，未 ack 的 #8 即使时间更早也必须保留（2026-11-17 外部 review 第二轮）', async () => {
  const { mergeLegacyPollResult: mergePollResult } = await import('./fixtures/legacy-merge.mjs')
  // 上一版拿全局 lastAcked.at（所有 ack 里最晚的 00:20）当阈值，#8 的 00:10 被
  // 判成「早于 ack」直接删掉 —— 可 #8 根本没 ack，下一轮该重提的重提不了。
  const stored = {
    pending: { 8: { tries: 1, at: '2026-11-05T00:10:00.000Z' } },
    lastAcked: { numbers: [7], at: '2026-11-05T00:20:00.000Z' },
    acked: { 7: { at: '2026-11-05T00:20:00.000Z' } },
  }
  const polled = {
    pending: {
      7: { tries: 1, at: '2026-11-05T00:00:00.000Z' },
      8: { tries: 1, at: '2026-11-05T00:10:00.000Z' },
    },
    lastAcked: null,
    acked: null,
  }

  const merged = mergePollResult(stored, polled)

  assert.deepEqual(merged.pending, { 8: { tries: 1, at: '2026-11-05T00:10:00.000Z' } },
    '#7 被 ack（00:00 <= 00:20）要删；#8 没 ack，00:10 不是它的 ack 时间，必须留')
})

test('★★★ 老状态文件只有 lastAcked.numbers 没有 acked 明细时，按 lastAcked.at 兜底', async () => {
  const { mergeLegacyPollResult: mergePollResult } = await import('./fixtures/legacy-merge.mjs')
  const stored = {
    pending: { 7: { tries: 1, at: '2026-11-05T00:00:00.000Z' } },
    lastAcked: { numbers: [7], at: '2026-11-05T00:20:00.000Z' },
    // acked 缺失（升级前的状态文件）
  }
  const polled = { pending: {}, lastAcked: null, acked: null }

  const merged = mergePollResult(stored, polled)

  assert.deepEqual(merged.pending, {}, '#7 在 lastAcked.numbers 里，00:00 <= 00:20 该删')
})

test('正常「已唤醒但还没 ack」的 pending 仍然重提（seen 不是 ack 凭证）', async () => {
  const { recordPendingWake, pendingRetry } = await import('./fixtures/legacy-watermark.mjs')
  // reviewer 给的真实输入：成功唤醒后 seen[number] 本来就会推到 item.updated_at，
  // 并不要求 ack —— 所以 updated_at <= seen 是常态，不能当「已消费」。
  const pending = recordPendingWake({}, [7, 8], '2026-11-05T00:00:00Z')
  const items = [
    { number: 7, state: 'open', updated_at: '2026-11-05T00:00:00Z' },
    { number: 8, state: 'open', updated_at: '2026-11-05T00:20:00Z' },
  ]

  const { retry, stillPending } = pendingRetry(pending, items, {
    now: Date.parse('2026-11-05T00:20:00Z'),
  })

  assert.equal(retry.length, 2, '#7 只是已唤醒、还没 ack，冷却过了就该继续重提')
  assert.equal(retry[0].number, 7)
  assert.equal(retry[0].retryOf.tries, 1)
  assert.equal(stillPending[7] !== undefined, true, '重提过的还留在 pending 里')
})

test('ack 之后新产生的 pending 必须保留（别被 ack 一起吞掉）', async () => {
  const { mergeLegacyPollResult: mergePollResult } = await import('./fixtures/legacy-merge.mjs')
  const stored = {
    pending: {},
    lastAcked: { numbers: [7], at: '2026-11-05T00:20:00Z' },
    acked: { 7: { at: '2026-11-05T00:20:00Z' } },
  }
  const polled = {
    pending: { 8: { tries: 1, at: '2026-11-05T00:30:00Z' } },
    lastAcked: null,
    acked: null,
  }

  const merged = mergePollResult(stored, polled)

  assert.deepEqual(merged.pending, { 8: { tries: 1, at: '2026-11-05T00:30:00Z' } },
    'ack 之后（at > ackAt）的 pending 是新回执，必须留下')
})

test('唤醒消息里要标出「上一轮提过，还没回执」', async () => {
  const { formatWatchText } = await import('../lib/watch.js')
  const item = { number: 7, title: 'x', state: 'open', user: { login: 'a' }, labels: [], assignees: [], html_url: 'https://x/7', retryOf: { tries: 1, first: '2026-11-05T00:00:00Z', at: '2026-11-05T00:00:00Z' } }
  const text = formatWatchText('o/r', [item], {})
  assert.match(text, /上一轮提过/, '要标出来，否则会话以为是新事件')
  assert.match(text, /第 2 次/, '要说清是第几次')
})

test('acked / pending 必须真的写进状态文件（白名单是手维护的，漏了会静默丢失）', async () => {
  const { POLL_RESULT_FIELDS } = await import('../lib/watch.js')
  // seenComments 是 PR 守的水位：漏了它，唤醒成功了但一写盘就被旧值覆盖 → 同一条评论每轮重复叫醒
  for (const key of ['acked', 'pending', 'seenComments']) {
    assert.ok(POLL_RESULT_FIELDS.includes(key), key + ' 必须在落盘白名单里，否则「算出来了但没存」')
  }
})

test('唤醒质量：有动作率 / 开工时延 / 回执空白（《为什么做这个产品》的三个数）', async () => {
  const { wakeQuality } = await import('../lib/watch.js')
  const entry = {
    history: [
      { at: '2026-11-05T10:03:00Z', numbers: [1, 2], ok: true, oldest: '2026-11-05T10:00:00Z' },
      { at: '2026-11-05T10:33:00Z', numbers: [3], ok: true, oldest: '2026-11-05T10:30:00Z' },
      { at: '2026-11-05T11:00:00Z', numbers: [], ok: false, reason: 'busy' },
    ],
    acked: { 1: { at: '2026-11-05T10:10:00Z', note: 'done' } },
    lastAcked: { numbers: [3] },
    silentWakes: 0,
  }
  const q = wakeQuality(entry)
  assert.equal(q.wakeCount, 2, '失败的那次不算一次成功唤醒')
  assert.equal(q.itemsWoken, 3)
  assert.equal(q.itemsAcked, 2, 'acked 里的 1 和 lastAcked 里的 3 都算有动作')
  assert.equal(q.actionRate, 0.67)
  assert.equal(q.medianLatencyMs, 180000, '两次都是 3 分钟')
  assert.match(q.verdict, /偏低/, '2/3 低于 0.7 要说出来')
  // 没叫醒过 = 没数据，不是 0
  const empty = wakeQuality({ history: [] })
  assert.equal(empty.actionRate, null, '没叫醒过不该显示 0%')
  // **关键**：不能有每次调用都变的时间戳，否则 /state 的 ETag 永远不命中
  assert.ok(!('computedAt' in q), 'quality 里不许放每次调用都变的时间戳')
})

// ─────────────────────────────────────────────────────────────────────────────
// Task 5：PR 响应轮询（pollPrOnce）与 watch_pr_* 工具
// ─────────────────────────────────────────────────────────────────────────────

/** 一条 PR 评论（形状与 parsePrSearch 归一后的契约一致）。 */
const prComment = (id, author, body = 'body ' + id) => ({
  id,
  author,
  body,
  createdAt: '2026-11-13T00:00:0' + (id % 10) + 'Z',
})

/** gh api graphql 的原始返回（parsePrSearch 的输入）。 */
function prGraphql(rows) {
  return {
    data: {
      search: {
        nodes: rows.map((row) => ({
          number: row.number,
          title: row.title || 'PR ' + row.number,
          isDraft: false,
          headRefName: row.headRef || 'feature/' + row.number,
          headRepository: { nameWithOwner: row.headRepo || 'fork/r' },
          baseRepository: { nameWithOwner: row.baseRepo || 'o/r' },
          comments: {
            nodes: (row.comments || []).map((comment) => ({
              databaseId: comment.id,
              author: { login: comment.author },
              createdAt: comment.createdAt,
              body: comment.body,
            })),
          },
        })),
      },
    },
  }
}

function prEntry(over = {}) {
  return {
    id: 'pr:o/r#session-pr',
    repo: 'o/r',
    provider: 'github',
    sessionId: 'session-pr',
    kind: 'pr',
    intervalSec: 300,
    seenComments: {},
    enabled: true,
    audit: false,
    adversarialAudit: false,
    auditMode: 'subagent',
    observe: false,
    goal: null,
    ...over,
  }
}

/** 注入用的 gh runner：返回固定 GraphQL 载荷，并记录调用。 */
function prDeps(rows, over = {}) {
  const calls = []
  return {
    calls,
    selfLogin: 'me',
    ghRun: async (file, args) => {
      calls.push({ file, args })
      const joined = (args || []).join(' ')
      // 首次同步（seenComments 里还没有这个 PR）会走 REST 分页把评论拉全：
      // `repos/o/r/issues/7/comments?per_page=100&page=1`。这里必须回数组，
      // 回 GraphQL 形状会让 pollPrOnce 判「评论列表不是数组」→ 整轮跳过。
      const rest = joined.match(/repos\/([^/\s]+)\/([^/\s]+)\/issues\/(\d+)\/comments/)
      if (rest) {
        const number = Number(rest[3])
        const row = rows.find((item) => item.number === number)
        const list = (row && row.comments) || []
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify(list.map((c) => ({
            id: c.id,
            user: { login: c.author },
            body: c.body || '',
            created_at: c.createdAt || '',
          }))),
        }
      }
      return { code: 0, stderr: '', stdout: JSON.stringify(prGraphql(rows)) }
    },
    ...over,
  }
}

/** 假的 wakeMerged：立即用给定结果结算，并记录发出去的消息。 */
function fakeWake(result) {
  const calls = []
  const wake = (ctx, sessionId, text, onSettled) => {
    calls.push({ sessionId, text })
    if (onSettled) onSettled(result)
    return { ok: Boolean(result && result.ok) }
  }
  wake.calls = calls
  return wake
}

/** 每个 pollPrOnce 用例都要一个临时状态目录：persistEntry 会真的写文件。 */
async function withPrState(fn) {
  const previous = process.env.DSH_SUPERAGENT_STATE
  process.env.DSH_SUPERAGENT_STATE = tempDir('superagent-pr-')
  assertTempStateDir('pollPrOnce')
  try {
    return await fn()
  } finally {
    if (previous === undefined) delete process.env.DSH_SUPERAGENT_STATE
    else process.env.DSH_SUPERAGENT_STATE = previous
  }
}


/** 跑一轮 pollPrOnce：造 PR#7 的一条新评论，返回 `{ entry, wake }`。 */
async function prModule(tag) {
  return import('../lib/index.js?pr=' + tag + '=' + Date.now())
}

test('pollPrOnce 无新评论不唤醒也不推进水位', async () => {
  await withPrState(async () => {
    const mod = await prModule('no-new')
    const wake = fakeWake({ ok: true })
    const entry = prEntry({ seenComments: { 7: 100, 99: 5 } })
    await mod.__test.pollPrOnce({}, entry, 300_000, null, {
      ...prDeps([{ number: 7, comments: [prComment(100, 'alice')] }]),
      wake,
    })
    assert.equal(wake.calls.length, 0, '没有 id 大于水位的评论，不该叫醒')
    assert.deepEqual(entry.seenComments, { 7: 100 }, '水位必须原样保留，且关掉的 PR 被剪掉')
    assert.ok(entry.lastPoll, '轮询成功要记 lastPoll')
    assert.equal(entry.deferReason, 'unchanged')
  })
})

test('pollPrOnce 自己发的最后一条不唤醒', async () => {
  await withPrState(async () => {
    const mod = await prModule('self')
    const wake = fakeWake({ ok: true })
    const entry = prEntry()
    await mod.__test.pollPrOnce({}, entry, 300_000, null, {
      ...prDeps([{ number: 7, comments: [prComment(1, 'me'), prComment(2, 'Me')] }]),
      wake,
    })
    assert.equal(wake.calls.length, 0, '本人评论（大小写不同也是本人）不叫醒')
    assert.deepEqual(entry.seenComments, {}, '没消费就不许推进水位')
  })
})

test('pollPrOnce 唤醒成功后水位推进到最后一条', async () => {
  await withPrState(async () => {
    const mod = await prModule('advance')
    const wake = fakeWake({ ok: true })
    const entry = prEntry({ goal: '把 CI 修绿', audit: true })
    // 生产里这条守已经在状态文件里（tick 拿着盘上同一份对象），这里先落盘再轮询
    mod.__test.writeState({ watchers: { [entry.id]: entry } })
    await mod.__test.pollPrOnce({}, entry, 300_000, null, {
      ...prDeps([{ number: 7, title: 'T7', headRef: 'feat/x', comments: [prComment(11, 'alice'), prComment(12, 'bob')] }]),
      wake,
    })
    assert.equal(wake.calls.length, 1)
    const text = wake.calls[0].text
    assert.match(text, /^【PR 响应】o\/r#7 有 2 条新评论/)
    assert.match(text, /PR: T7/)
    assert.match(text, /分支: feat\/x/)
    assert.match(text, /评论者: alice（非本人）/)
    assert.match(text, /目标: 把 CI 修绿/)
    assert.match(text, /审计: 开启（subagent 模式）/, '审计说明段要拼在消息末尾')
    assert.deepEqual(entry.seenComments, { 7: 12 }, '真正发出去之后才推进水位')
    // 内存里推进还不够：persistEntry 走 mergePollResult 的白名单，漏字段就「算出来了但没存」
    const stored = mod.__test.readState().watchers['pr:o/r#session-pr']
    assert.deepEqual(stored.seenComments, { 7: 12 }, '水位必须真的落盘')
    assert.ok(entry.lastWake)
  })
})

test('pollPrOnce：审计与对抗性审计都开时两条说明都在（旧实现 else if 只剩一条）', async () => {
  await withPrState(async () => {
    const mod = await prModule('both-audits')
    const wake = fakeWake({ ok: true })
    const entry = prEntry({ audit: true, adversarialAudit: true, auditMode: 'inline' })
    mod.__test.writeState({ watchers: { [entry.id]: entry } })
    await mod.__test.pollPrOnce({}, entry, 300_000, null, {
      ...prDeps([{ number: 7, title: 'T7', headRef: 'feat/x', comments: [prComment(11, 'alice')] }]),
      wake,
    })
    assert.equal(wake.calls.length, 1)
    const text = wake.calls[0].text
    const auditLines = text.split('\n').filter((line) => line.startsWith('审计:') || line.startsWith('对抗性审计:'))
    // 严格相等：2026-11-13 实测两项都开时消息里只有「对抗性审计」——
    // 当时是 `if (adversarialAudit) ... else if (audit) ...`，对抗性审计把审计吞掉了。
    assert.deepEqual(auditLines, [
      '审计: 开启（inline 模式）',
      '对抗性审计: 开启（inline 模式）',
    ], '两项都开必须各占一行，顺序是「先审计、后对抗性」')
  })
})

test('pollPrOnce 唤醒失败不推进水位', async () => {
  await withPrState(async () => {
    const mod = await prModule('failed')
    const rows = [{ number: 7, comments: [prComment(11, 'alice')] }]

    // 会话忙：这轮本来就不该消费，水位不动、也不该退避（下一轮立刻重试）
    const busyEntry = prEntry()
    await mod.__test.pollPrOnce({}, busyEntry, 300_000, null, { ...prDeps(rows), wake: fakeWake({ ok: false, reason: '会话正忙（agent busy）' }) })
    assert.deepEqual(busyEntry.seenComments, {})
    assert.equal(busyEntry.consecutiveFailures || 0, 0, '会话忙不是失败，不该退避')
    assert.match(String(busyEntry.lastDeferred), /会话正忙/)

    // 真正的投递失败：要退避，但同样不许推进水位
    const brokenEntry = prEntry()
    await mod.__test.pollPrOnce({}, brokenEntry, 300_000, null, { ...prDeps(rows), wake: fakeWake({ ok: false, reason: '宿主没给这个会话提供投递入口' }) })
    assert.deepEqual(brokenEntry.seenComments, {})
    assert.equal(brokenEntry.consecutiveFailures, 1)
    assert.ok(brokenEntry.nextAt, '失败要排下一次退避时间')
  })
})

test('pollPrOnce 跳过非 fork PR', async () => {
  await withPrState(async () => {
    const mod = await prModule('fork')
    const wake = fakeWake({ ok: true })
    const entry = prEntry()
    await mod.__test.pollPrOnce({}, entry, 300_000, null, {
      ...prDeps([
        { number: 8, headRepo: 'o/r', baseRepo: 'o/r', comments: [prComment(1, 'alice')] },
        { number: 9, headRepo: 'fork/r', baseRepo: 'o/r', comments: [prComment(2, 'alice')] },
      ]),
      wake,
    })
    const text = wake.calls[0].text
    assert.match(text, /#9/)
    assert.doesNotMatch(text, /#8/, '同仓库的分支不是 fork PR，不跟')
    assert.deepEqual(entry.seenComments, { 9: 2 })
  })
})

test('pollPrOnce 仅观察模式不推进水位', async () => {
  await withPrState(async () => {
    const mod = await prModule('observe')
    const wake = fakeWake({ ok: true })
    const entry = prEntry({ observe: true })
    await mod.__test.pollPrOnce({}, entry, 300_000, null, {
      ...prDeps([{ number: 7, comments: [prComment(11, 'alice')] }]),
      wake,
    })
    assert.equal(wake.calls.length, 0, '仅观察不真唤醒')
    assert.deepEqual(entry.seenComments, {}, '仅观察不推进水位')
    assert.equal(entry.deferReason, 'observe')
    assert.match(String(entry.lastDeferred), /仅观察/)
  })
})

test('pollPrOnce 超过 10 条评论时截断消息，水位只推到「真正展开的最后一条」', async () => {
  await withPrState(async () => {
    const mod = await prModule('truncate')
    const wake = fakeWake({ ok: true })
    const entry = prEntry()
    const comments = Array.from({ length: 12 }, (_, i) => prComment(i + 1, 'alice'))
    await mod.__test.pollPrOnce({}, entry, 300_000, null, { ...prDeps([{ number: 7, comments }]), wake })
    const text = wake.calls[0].text
    assert.equal(text.split('评论者:').length - 1, 10, '一条消息最多列 10 条评论')
    assert.match(text, /还有 2 条/, '其余要给出条数，不能静默丢掉')
    assert.deepEqual(entry.seenComments, { 7: 10 }, '水位只推到展开的第 10 条：没展开的 11/12 不能被判成已读')

    // 第二轮：上一轮没展开的两条必须重报 —— PR 守没有 pending 兜底，水位推过头就是永久静默。
    await mod.__test.pollPrOnce({}, entry, 300_000, null, { ...prDeps([{ number: 7, comments }]), wake })
    assert.equal(wake.calls.length, 2, '没展开的评论下一轮必须重报')
    assert.deepEqual(entry.seenComments, { 7: 12 }, '第二轮把 11/12 展开后水位才到 12')
  })
})

test('mergePollResult：一次性 v1Migrated=false 必须能落盘', async () => {
  const { mergeLegacyPollResult: mergePollResult } = await import('./fixtures/legacy-merge.mjs')
  const merged = mergePollResult({ watermarkVersion: 2, v1Migrated: true }, { watermarkVersion: 2, v1Migrated: false })
  assert.equal(merged.v1Migrated, false)
})

test('mergePollResult：obs 处置轮次不被旧轮询回退', async () => {
  const { mergeLegacyPollResult: mergePollResult } = await import('./fixtures/legacy-merge.mjs')
  const merged = mergePollResult(
    { watermarkVersion: 2, round: 3, obs: { 'pr:7/comment': { cursor: 12, delivered: null, handled: { cursor: 12, round: 3, at: 'a' }, retries: 0, round: 3 } } },
    { watermarkVersion: 2, round: 2, obs: { 'pr:7/comment': { cursor: 10, delivered: { cursor: 10, round: 2, at: 'b' }, handled: null, retries: 1, round: 2 } } },
  )
  assert.equal(merged.obs['pr:7/comment'].handled.cursor, 12)
})

test('pollPrOnce 原生 v2：评论 11/12 分两轮交付，obs 逐轮前进', async () => {
  await withPrState(async () => {
    const mod = await prModule('truncate-v2')
    const wake = fakeWake({ ok: true })
    const entry = prEntry({ watermarkVersion: 2, round: 0, obs: {} })
    const comments = Array.from({ length: 12 }, (_, i) => prComment(i + 1, 'alice'))
    await mod.__test.pollPrOnce({}, entry, 300_000, null, { ...prDeps([{ number: 7, comments }]), wake })
    // cursor 是 p1:评论:review:sha 的复合值（review / commit 也是水位的一部分），
    // 所以断言**语义**：评论通道只推到展开的第 10 条。
    const { parsePrCursor } = await import('../lib/pr-watch.js')
    assert.equal(parsePrCursor(entry.obs['pr:7/comment'].delivered.cursor).commentId, 10)
    await mod.__test.pollPrOnce({}, entry, 300_000, null, { ...prDeps([{ number: 7, comments }]), wake })
    assert.equal(wake.calls.length, 2)
    assert.equal(parsePrCursor(entry.obs['pr:7/comment'].delivered.cursor).commentId, 12)
    assert.equal(entry.round >= 2, true)
  })
})

test('pollPrOnce legacy seen=10：11 立即交付，12 下轮交付且不夹带 11', async () => {
  await withPrState(async () => {
    const mod = await prModule('legacy-pr-seen')
    const wake = fakeWake({ ok: true })
    const original = prEntry({ seenComments: { 7: 10 } })
    mod.__test.writeState({ watchers: { [original.id]: original } })
    const entry = mod.__test.readState().watchers[original.id]
    assert.equal(entry.watermarkVersion, 2)
    await mod.__test.pollPrOnce({}, entry, 300_000, null, {
      ...prDeps([{ number: 7, comments: Array.from({ length: 11 }, (_, i) => prComment(i + 1, 'alice')) }]), wake,
    })
    assert.equal(wake.calls.length, 1, 'legacy 对齐不得吞掉 11')
    assert.match(wake.calls[0].text, /body 11/)
    const { parsePrCursor } = await import('../lib/pr-watch.js')
    assert.equal(parsePrCursor(entry.obs['pr:7/comment'].delivered.cursor).commentId, 11)
    await mod.__test.pollPrOnce({}, entry, 300_000, null, {
      ...prDeps([{ number: 7, comments: Array.from({ length: 12 }, (_, i) => prComment(i + 1, 'alice')) }]), wake,
    })
    assert.equal(wake.calls.length, 2)
    assert.match(wake.calls[1].text, /body 12/)
    assert.doesNotMatch(wake.calls[1].text, /body 11/)
  })
})

test('pollPrOnce 走 Gitee：fetchImpl 注入，评论按 id 归一', async () => {
  await withPrState(async () => {
    const mod = await prModule('gitee')
    const wake = fakeWake({ ok: true })
    const entry = prEntry({ provider: 'gitee', id: 'pr:gitee:o/r#session-pr' })
    const fetchImpl = async (url) => ({
      ok: true,
      status: 200,
      text: async () => (String(url).includes('/comments')
        ? JSON.stringify([{ id: '31', user: { login: 'alice' }, body: '这里还有问题', created_at: '2026-11-13T02:00:00Z' }])
        : JSON.stringify([{
          number: 5,
          title: 'Gitee PR',
          draft: false,
          head: { repo: { full_name: 'fork/r' }, user: { login: 'me' }, ref: 'b1' },
          base: { repo: { full_name: 'o/r' } },
        }])),
    })
    await mod.__test.pollPrOnce({}, entry, 300_000, null, { fetchImpl, selfLogin: 'me', wake })
    const text = wake.calls[0].text
    assert.match(text, /o\/r#5/)
    assert.match(text, /评论者: alice（非本人）/)
    assert.deepEqual(entry.seenComments, { 5: 31 }, '字符串 id 必须转成数字再比水位')
  })
})

test('watch_pr_start 存 kind:pr 与 seenComments，并注册成 pr: 前缀', async () => {
  const previousNoPoll = process.env.DSH_SUPERAGENT_NO_POLL
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  try {
    await withPrState(async () => {
      const mod = await prModule('start')
      const tools = []
      const ctx = {
        tools: { register: (tool) => tools.push(tool) },
        webServer: { register: () => () => {} },
        agents: { currentInitiator: () => ({ id: 'session-pr' }), get: () => null },
        get: () => null,
        effect: (fn) => fn(),
        inject: () => {},
      }
      mod.apply(ctx)
      const start = tools.find((tool) => tool.name === 'watch_pr_start')
      assert.ok(start, '没注册 watch_pr_start')
      const out = JSON.parse(await start.execute({ repo: 'o/r', format: 'json' }))
      assert.equal(out.ok, true)
      assert.equal(out.id, 'pr:o/r#session-pr')
      assert.equal(out.kind, 'pr')
      assert.deepEqual(out.seenComments, {})
      const state = mod.__test.readState()
      assert.equal(state.watchers['pr:o/r#session-pr'].kind, 'pr')
      assert.deepEqual(state.watchers['pr:o/r#session-pr'].seenComments, {})
      assert.equal(state.watchers['pr:o/r#session-pr'].auditMode, 'subagent')
      // 收尾：清掉定时器，别让测试进程吊着
      const stop = tools.find((tool) => tool.name === 'watch_pr_stop')
      await stop.execute({ repo: 'o/r', delete: true })
    })
  } finally {
    if (previousNoPoll === undefined) delete process.env.DSH_SUPERAGENT_NO_POLL
    else process.env.DSH_SUPERAGENT_NO_POLL = previousNoPoll
  }
})

test('watch_pr_start auditMode 非法值被拒', async () => {
  const previousNoPoll = process.env.DSH_SUPERAGENT_NO_POLL
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  try {
    await withPrState(async () => {
      const mod = await prModule('audit-mode')
      const tools = []
      mod.apply({
        tools: { register: (tool) => tools.push(tool) },
        webServer: { register: () => () => {} },
        agents: { currentInitiator: () => ({ id: 'session-pr' }), get: () => null },
        get: () => null,
        effect: (fn) => fn(),
        inject: () => {},
      })
      const start = tools.find((tool) => tool.name === 'watch_pr_start')
      const out = await start.execute({ repo: 'o/r', auditMode: 'parallel' })
      assert.match(out, /auditMode/)
      assert.match(out, /inline/)
      assert.match(out, /subagent/)
      assert.equal(mod.__test.readState().watchers['pr:o/r#session-pr'], undefined, '非法参数不该落状态')
    })
  } finally {
    if (previousNoPoll === undefined) delete process.env.DSH_SUPERAGENT_NO_POLL
    else process.env.DSH_SUPERAGENT_NO_POLL = previousNoPoll
  }
})

// ─────────────────────────────────────────────────────────────────────────────
// Task 5 review 补测：Minor 3（watch_pr_status 零测试）、Minor 6（activeHours /
// nextAt 早退）、Important 1c（截断改用 Gitee 真实形状）、wakeTimes 记账、
// watch_pr_stop 的 URL 归一
// ─────────────────────────────────────────────────────────────────────────────

/** 造一个「下一分钟」的活跃时段：现在必然不在窗口内，跨午夜也成立。 */
function nextMinuteWindow() {
  const now = new Date()
  const start = (now.getHours() * 60 + now.getMinutes() + 1) % 1440
  const fmt = (m) => String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0')
  return fmt(start) + '-' + fmt((start + 1) % 1440)
}

test('pollPrOnce 单 PR 评论超过 10 条时截断消息但水位推进到最后一条（Gitee 形状）', async () => {
  // GitHub 的 `comments(last:10)` 一次最多 10 条，产不出 12 条的截断形状；
  // 这条路径只可能由 Gitee 触发（per_page=100 取回全部），所以用 Gitee provider。
  await withPrState(async () => {
    const mod = await prModule('truncate-gitee')
    const wake = fakeWake({ ok: true })
    const entry = prEntry({ provider: 'gitee', id: 'pr:gitee:o/r#session-pr' })
    // 真实 Gitee 带 `direction=desc`：id 降序，最新一条在**首条**。
    // 这里必须是降序 —— 曾经用升序 mock 把这个 bug 断言成「通过」了：
    // 取末条拿到的是最旧 id，水位永远只前进一条，同一批评论每轮重报。
    const comments = Array.from({ length: 12 }, (_, i) => ({
      id: String(12 - i),
      user: { login: 'alice' },
      body: 'body ' + (12 - i),
      created_at: '2026-11-13T00:00:0' + (i % 10) + 'Z',
    }))
    const fetchImpl = async (url) => ({
      ok: true,
      status: 200,
      text: async () => (String(url).includes('/comments')
        ? JSON.stringify(comments)
        : JSON.stringify([{
          number: 7,
          title: 'Gitee PR',
          draft: false,
          head: { repo: { full_name: 'fork/r' }, user: { login: 'me' }, ref: 'b1' },
          base: { repo: { full_name: 'o/r' } },
        }])),
    })
    await mod.__test.pollPrOnce({}, entry, 300_000, null, { fetchImpl, selfLogin: 'me', wake })
    const text = wake.calls[0].text
    assert.equal(text.split('评论者:').length - 1, 10, '一条消息最多列 10 条评论')
    assert.match(text, /还有 2 条/, '其余要给出条数，不能静默丢掉')
    assert.deepEqual(entry.seenComments, { 7: 10 }, '降序输入也要先按 id 升序排、再只推到展开的第 10 条')
  })
})

test('pollPrOnce 不在活跃时段时早退：不发请求、不唤醒、不推水位', async () => {
  await withPrState(async () => {
    const mod = await prModule('pr-active-hours')
    const wake = fakeWake({ ok: true })
    const entry = prEntry({ activeHours: nextMinuteWindow() })
    const deps = prDeps([{ number: 7, comments: [prComment(1, 'alice')] }])
    await mod.__test.pollPrOnce({}, entry, 300_000, null, { ...deps, wake })
    assert.equal(deps.calls.length, 0, '活跃时段外不该发 gh 请求')
    assert.equal(wake.calls.length, 0, '活跃时段外不该唤醒')
    assert.deepEqual(entry.seenComments, {}, '活跃时段外不推进水位')
    assert.equal(entry.deferReason, 'active-hours')
    assert.match(String(entry.lastDeferred), /不在活跃时段/)
    // 顺带记住下一次窗口时间：enterActiveHoursDefer 必须写 nextAt，否则 tick 会立刻重试
    assert.ok(entry.nextAt, '要排下一次')
  })
})

test('pollPrOnce 列表 gh 超时只等 ~30 秒重试，不进 30 分钟退避（PR #65 review Medium）', async () => {
  await withPrState(async () => {
    const mod = await prModule('pr-gh-timeout')
    const entry = prEntry()
    mod.__test.writeState({ watchers: { [entry.id]: entry } })
    // `run()` 超时时的真实形状：`resolve({ code: 'timeout', stdout, stderr })`
    const ghRun = async () => ({ code: 'timeout', stdout: '', stderr: '' })
    const before = Date.now()
    // `pollPrOnce` 只改内存里的 entry，写盘由调用方（tick / runManualPoll）负责 ——
    // 所以断言要看这个对象本身，回来再 readState 拿到的是上一轮的旧值。
    const target = mod.__test.readState().watchers[entry.id]
    await mod.__test.pollPrOnce({ get: () => undefined }, target, 300_000, null, { ghRun, selfLogin: 'me' })
    const after = target
    // 关键：超时不能算「仓库有问题」。以前它被 classifyGhError 归到 network 分类，
    // 走 permanentBackoffMs / 指数退避，最长 30 分钟 —— 正是用户抱怨的「网络一抖就长时间不叫」。
    assert.equal(Number(after.consecutiveFailures) || 0, 0, '超时不是失败，不该累加退避级数')
    assert.equal(after.deferReason, 'timeout', '推迟原因要能区分超时和真报错')
    assert.match(String(after.lastError), /超时/, '错误文案要说人话：' + after.lastError)
    const waitMs = Date.parse(after.nextAt) - before
    assert.ok(waitMs > 0 && waitMs <= 40_000, '只等 ~30 秒，不是 30 分钟：' + waitMs)
  })
})

test('pollPrOnce 处于退避期时不发请求、不唤醒、不推水位', async () => {
  await withPrState(async () => {
    const mod = await prModule('pr-backoff')
    const wake = fakeWake({ ok: true })
    const entry = prEntry({ nextAt: new Date(Date.now() + 60_000).toISOString() })
    const deps = prDeps([{ number: 7, comments: [prComment(1, 'alice')] }])
    await mod.__test.pollPrOnce({}, entry, 300_000, null, { ...deps, wake })
    assert.equal(deps.calls.length, 0, '退避期不碰 API')
    assert.equal(wake.calls.length, 0, '退避期不唤醒')
    assert.deepEqual(entry.seenComments, {}, '退避期不推进水位')
    assert.equal(entry.consecutiveFailures || 0, 0, '退避不是新失败，不该累加')
  })
})

test('pollPrOnce 唤醒成功记一次 wakeTimes（面板 used 才不是 0）', async () => {
  await withPrState(async () => {
    const mod = await prModule('pr-waketimes')
    const wake = fakeWake({ ok: true })
    const entry = prEntry({ wakeTimes: [] })
    const deps = prDeps([{ number: 7, comments: [prComment(1, 'alice')] }])
    await mod.__test.pollPrOnce({}, entry, 300_000, null, { ...deps, wake })
    assert.equal(wake.calls.length, 1)
    assert.equal(entry.wakeTimes.length, 1, '成功唤醒记一次')
    assert.ok(Number.isFinite(entry.wakeTimes[0]), '记的是时间戳')
  })
})

test('pollPrOnce busy / 投递失败 / 仅观察 都不记 wakeTimes', async () => {
  await withPrState(async () => {
    const mod = await prModule('pr-waketimes-no')
    const rows = [{ number: 7, comments: [prComment(1, 'alice')] }]
    for (const [tag, over, result] of [
      ['busy', {}, { ok: false, reason: '会话正忙（agent busy）' }],
      ['deliver', {}, { ok: false, reason: '宿主没给这个会话提供投递入口' }],
      ['observe', { observe: true }, { ok: true }],
    ]) {
      const entry = prEntry({ id: 'pr:o/r#' + tag, wakeTimes: [], ...over })
      const wake = fakeWake(result)
      await mod.__test.pollPrOnce({}, entry, 300_000, null, { ...prDeps(rows), wake })
      assert.deepEqual(entry.wakeTimes, [], tag + ' 不该算唤醒')
    }
  })
})

test('watch_pr_status 只报 PR 守，输出水位与审计开关', async () => {
  const previousNoPoll = process.env.DSH_SUPERAGENT_NO_POLL
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  try {
    await withPrState(async () => {
      const mod = await prModule('pr-status')
      const tools = []
      mod.apply({
        tools: { register: (tool) => tools.push(tool) },
        webServer: { register: () => () => {} },
        agents: { currentInitiator: () => ({ id: 'session-pr' }), get: () => null },
        get: () => null,
        effect: (fn) => fn(),
        inject: () => {},
      })
      // 直接写状态：一条 PR 守 + 一条 issue 守，status 只能报前者
      const state = mod.__test.readState()
      state.watchers = {
        'pr:o/r#session-pr': prEntry({ seenComments: { 7: 12, 9: 3 }, audit: true, auditMode: 'inline', wakeTimes: [Date.now()] }),
        'o/r#session-pr': { id: 'o/r#session-pr', repo: 'o/r', sessionId: 'session-pr', enabled: true, seen: [] },
      }
      mod.__test.writeState(state)
      const status = tools.find((tool) => tool.name === 'watch_pr_status')
      assert.ok(status, '没注册 watch_pr_status')
      const view = JSON.parse(await status.execute({ format: 'json' }))
      assert.equal(view.schemaVersion, 1)
      assert.equal(view.session.id, 'session-pr')
      assert.equal(view.session.used, 1, 'wakeTimes 里 1 次')
      assert.equal(view.watchers.length, 1, 'issue 守不该出现')
      const w = view.watchers[0]
      assert.equal(w.id, 'pr:o/r#session-pr')
      assert.equal(w.kind, 'pr')
      assert.equal(w.tracked, 2, '跟 2 个 PR')
      assert.deepEqual(w.seenComments, { 7: 12, 9: 3 })
      assert.equal(w.audit, true)
      assert.equal(w.auditMode, 'inline')
      assert.equal(w.intervalSec, 300)
      // 文本模式：一行一条守
      const text = await status.execute({})
      assert.match(text, /o\/r → session-pr \| 每 300s \| 跟 2 个 PR/)
      assert.match(text, /审计=inline/)
    })
  } finally {
    if (previousNoPoll === undefined) delete process.env.DSH_SUPERAGENT_NO_POLL
    else process.env.DSH_SUPERAGENT_NO_POLL = previousNoPoll
  }
})

test('watch_pr_status 没有 PR 守时给空视图', async () => {
  const previousNoPoll = process.env.DSH_SUPERAGENT_NO_POLL
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  try {
    await withPrState(async () => {
      const mod = await prModule('pr-status-empty')
      const tools = []
      mod.apply({
        tools: { register: (tool) => tools.push(tool) },
        webServer: { register: () => () => {} },
        agents: { currentInitiator: () => ({ id: 'session-pr' }), get: () => null },
        get: () => null,
        effect: (fn) => fn(),
        inject: () => {},
      })
      const status = tools.find((tool) => tool.name === 'watch_pr_status')
      const view = JSON.parse(await status.execute({ format: 'json' }))
      assert.deepEqual(view.watchers, [])
      assert.equal(view.session.used, 0)
      assert.equal(await status.execute({}), '(no PR watchers)')
    })
  } finally {
    if (previousNoPoll === undefined) delete process.env.DSH_SUPERAGENT_NO_POLL
    else process.env.DSH_SUPERAGENT_NO_POLL = previousNoPoll
  }
})

test('watch_pr_stop 能用 gitee.com URL 停掉 start 建的守', async () => {
  const previousNoPoll = process.env.DSH_SUPERAGENT_NO_POLL
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  try {
    await withPrState(async () => {
      const mod = await prModule('pr-stop-url')
      const tools = []
      mod.apply({
        tools: { register: (tool) => tools.push(tool) },
        webServer: { register: () => () => {} },
        agents: { currentInitiator: () => ({ id: 'session-pr' }), get: () => null },
        get: () => null,
        effect: (fn) => fn(),
        inject: () => {},
      })
      // start 用 URL 建的守，id 是 pr:gitee:o/r#...；stop 也必须能用 URL 找到它
      const state = mod.__test.readState()
      state.watchers = { 'pr:gitee:o/r#session-pr': prEntry({ id: 'pr:gitee:o/r#session-pr', provider: 'gitee' }) }
      mod.__test.writeState(state)
      const stop = tools.find((tool) => tool.name === 'watch_pr_stop')
      assert.ok(stop, '没注册 watch_pr_stop')
      // 注意必须带协议：不带协议时 parseRepoSpec 会把 `gitee.com` 当成 owner（既有行为），
      // 那不是本用例要覆盖的东西。
      const out = JSON.parse(await stop.execute({ repo: 'https://gitee.com/o/r', delete: true, format: 'json' }))
      assert.equal(out.ok, true, 'URL 建的守必须能停掉')
      assert.equal(mod.__test.readState().watchers['pr:gitee:o/r#session-pr'], undefined)
    })
  } finally {
    if (previousNoPoll === undefined) delete process.env.DSH_SUPERAGENT_NO_POLL
    else process.env.DSH_SUPERAGENT_NO_POLL = previousNoPoll
  }
})

test('pollPrOnce 评论乱序时水位取最大 id（不依赖接口返回顺序）', async () => {
  // GitHub 升序、Gitee 降序、分页拼接后可能整体乱序 —— 三种都不能让水位退回去
  await withPrState(async () => {
    const mod = await prModule('out-of-order')
    const wake = fakeWake({ ok: true })
    const entry = prEntry()
    const comments = [prComment(5, 'alice'), prComment(9, 'bob'), prComment(2, 'carol')]
    await mod.__test.pollPrOnce({}, entry, 300_000, null, { ...prDeps([{ number: 7, comments }]), wake })
    assert.deepEqual(entry.seenComments, { 7: 9 }, '取最大 id，不是末条 id')
    assert.equal(wake.calls.length, 1)
  })
})

test('pollPrOnce 取不到当前账号时早退：不拉 PR、不唤醒、不推水位', async () => {
  // self 为空时 Gitee 的 author 过滤会被跳过（返回仓库全部 open PR），
  // 而「非本人」判定在 me='' 时恒真 —— 会指使会话去陌生人的 PR 下回评。
  await withPrState(async () => {
    const mod = await prModule('no-self')
    const wake = fakeWake({ ok: true })
    const entry = prEntry()
    const deps = prDeps([{ number: 7, comments: [prComment(1, 'alice')] }], { selfLogin: '' })
    await mod.__test.pollPrOnce({}, entry, 300_000, null, { ...deps, wake })
    assert.equal(deps.calls.length, 0, '认不出自己是谁就不该发请求')
    assert.equal(wake.calls.length, 0, '不能唤醒')
    assert.deepEqual(entry.seenComments, {}, '不推进水位')
    assert.match(String(entry.lastError), /取不到当前账号/)
    assert.ok(entry.consecutiveFailures > 0, '算一次失败，走退避')
  })
})

test('pollPrOnce 达到单守每小时上限时只记 defer，绝不动水位', async () => {
  await withPrState(async () => {
    const mod = await prModule('pr-cap-watcher')
    const wake = fakeWake({ ok: true })
    // 6 次都在最近一小时内 → 达到默认上限 6
    const recent = Array.from({ length: 6 }, (_, i) => Date.now() - i * 1000)
    const entry = prEntry({ wakeTimes: recent })
    const deps = prDeps([{ number: 7, comments: [prComment(1, 'alice')] }])
    await mod.__test.pollPrOnce({}, entry, 300_000, null, { ...deps, wake })
    assert.equal(wake.calls.length, 0, '到上限不唤醒')
    assert.deepEqual(entry.seenComments, {}, '攒着不能等于丢掉')
    assert.equal(entry.deferReason, 'cap-watcher')
    assert.match(String(entry.lastDeferred), /每小时最多唤醒 6 次/)
    assert.match(String(entry.lastDeferred), /攒 1 条/)
  })
})

test('pollPrOnce 达到会话级上限时只记 defer，绝不动水位', async () => {
  await withPrState(async () => {
    const mod = await prModule('pr-cap-session')
    const wake = fakeWake({ ok: true })
    // 同会话另一条守已经用掉 12 次（默认 sessionMaxWakes=12）—— 会话级预算跨守累计
    const state = mod.__test.readState()
    state.watchers = {
      'pr:other/r#session-pr': prEntry({
        id: 'pr:other/r#session-pr',
        repo: 'other/r',
        wakeTimes: Array.from({ length: 12 }, (_, i) => Date.now() - i * 1000),
      }),
    }
    mod.__test.writeState(state)
    const entry = prEntry()
    const deps = prDeps([{ number: 7, comments: [prComment(1, 'alice')] }])
    await mod.__test.pollPrOnce({}, entry, 300_000, null, { ...deps, wake })
    assert.equal(wake.calls.length, 0, '会话预算用完不唤醒')
    assert.deepEqual(entry.seenComments, {}, '水位不动')
    assert.equal(entry.deferReason, 'cap-session')
    assert.match(String(entry.lastDeferred), /上限 12/)
  })
})

// watch_pr_ack：手动把某个 PR 的评论水位推到指定 id（「这条我看过了，别再叫我」）
test('watch_pr_ack：显式 commentId 直接推水位，不调 API', async () => {
  const previousNoPoll = process.env.DSH_SUPERAGENT_NO_POLL
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  try {
    await withPrState(async () => {
      const mod = await prModule('pr-ack-explicit')
      const tools = []
      mod.apply({
        tools: { register: (tool) => tools.push(tool) },
        webServer: { register: () => () => {} },
        agents: { currentInitiator: () => ({ id: 'session-pr' }), get: () => null },
        get: () => null,
        effect: (fn) => fn(),
        inject: () => {},
      })
      const state = mod.__test.readState()
      state.watchers = { 'pr:o/r#session-pr': prEntry({ seenComments: { 7: 3, 9: 5 } }) }
      mod.__test.writeState(state)
      const ack = tools.find((tool) => tool.name === 'watch_pr_ack')
      assert.ok(ack, '没注册 watch_pr_ack')
      const out = JSON.parse(await ack.execute({ repo: 'o/r', pr: 7, commentId: 12, format: 'json' }))
      assert.equal(out.ok, true)
      assert.equal(out.pr, 7)
      assert.equal(out.before, 3)
      assert.equal(out.seenCommentId, 12)
      assert.equal(out.moved, true)
      const after = mod.__test.readState().watchers['pr:o/r#session-pr']
      assert.deepEqual(after.seenComments, { 7: 12, 9: 5 }, '只动指定 PR 的水位')
    })
  } finally {
    if (previousNoPoll === undefined) delete process.env.DSH_SUPERAGENT_NO_POLL
    else process.env.DSH_SUPERAGENT_NO_POLL = previousNoPoll
  }
})

test('watch_pr_ack：给更旧的 id 不回退（advanceSeen 只许前进）', async () => {
  const previousNoPoll = process.env.DSH_SUPERAGENT_NO_POLL
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  try {
    await withPrState(async () => {
      const mod = await prModule('pr-ack-backwards')
      const tools = []
      mod.apply({
        tools: { register: (tool) => tools.push(tool) },
        webServer: { register: () => () => {} },
        agents: { currentInitiator: () => ({ id: 'session-pr' }), get: () => null },
        get: () => null,
        effect: (fn) => fn(),
        inject: () => {},
      })
      const state = mod.__test.readState()
      state.watchers = { 'pr:o/r#session-pr': prEntry({ seenComments: { 7: 12 } }) }
      mod.__test.writeState(state)
      const ack = tools.find((tool) => tool.name === 'watch_pr_ack')
      const out = JSON.parse(await ack.execute({ repo: 'o/r', pr: 7, commentId: 5, format: 'json' }))
      assert.equal(out.ok, true)
      assert.equal(out.before, 12)
      assert.equal(out.seenCommentId, 12, '仍停在 12，不回退')
      assert.equal(out.moved, false)
      assert.deepEqual(mod.__test.readState().watchers['pr:o/r#session-pr'].seenComments, { 7: 12 })
    })
  } finally {
    if (previousNoPoll === undefined) delete process.env.DSH_SUPERAGENT_NO_POLL
    else process.env.DSH_SUPERAGENT_NO_POLL = previousNoPoll
  }
})

test('watch_pr_ack：省略 repo 且只有一条 PR 守时自动匹配', async () => {
  const previousNoPoll = process.env.DSH_SUPERAGENT_NO_POLL
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  try {
    await withPrState(async () => {
      const mod = await prModule('pr-ack-autorepo')
      const tools = []
      mod.apply({
        tools: { register: (tool) => tools.push(tool) },
        webServer: { register: () => () => {} },
        agents: { currentInitiator: () => ({ id: 'session-pr' }), get: () => null },
        get: () => null,
        effect: (fn) => fn(),
        inject: () => {},
      })
      const state = mod.__test.readState()
      state.watchers = {
        'pr:o/r#session-pr': prEntry({ seenComments: {} }),
        'o/r#session-pr': { id: 'o/r#session-pr', repo: 'o/r', sessionId: 'session-pr', enabled: true, seen: [] },
      }
      mod.__test.writeState(state)
      const ack = tools.find((tool) => tool.name === 'watch_pr_ack')
      const out = JSON.parse(await ack.execute({ pr: 41, commentId: 6844038761, format: 'json' }))
      assert.equal(out.ok, true)
      assert.equal(out.repo, 'o/r')
      assert.deepEqual(mod.__test.readState().watchers['pr:o/r#session-pr'].seenComments, { 41: 6844038761 })
    })
  } finally {
    if (previousNoPoll === undefined) delete process.env.DSH_SUPERAGENT_NO_POLL
    else process.env.DSH_SUPERAGENT_NO_POLL = previousNoPoll
  }
})

test('watch_pr_ack：多条 PR 守没给 repo → 要求指定', async () => {
  const previousNoPoll = process.env.DSH_SUPERAGENT_NO_POLL
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  try {
    await withPrState(async () => {
      const mod = await prModule('pr-ack-ambiguous')
      const tools = []
      mod.apply({
        tools: { register: (tool) => tools.push(tool) },
        webServer: { register: () => () => {} },
        agents: { currentInitiator: () => ({ id: 'session-pr' }), get: () => null },
        get: () => null,
        effect: (fn) => fn(),
        inject: () => {},
      })
      const state = mod.__test.readState()
      state.watchers = {
        'pr:o/r#session-pr': prEntry({ seenComments: {} }),
        'pr:o/r2#session-pr': prEntry({ id: 'pr:o/r2#session-pr', repo: 'o/r2', seenComments: {} }),
      }
      mod.__test.writeState(state)
      const ack = tools.find((tool) => tool.name === 'watch_pr_ack')
      const out = JSON.parse(await ack.execute({ pr: 1, commentId: 9, format: 'json' }))
      assert.equal(out.ok, false)
      assert.match(String(out.error), /repo/)
      assert.match(String(out.error), /o\/r/)
      assert.match(String(out.error), /o\/r2/)
    })
  } finally {
    if (previousNoPoll === undefined) delete process.env.DSH_SUPERAGENT_NO_POLL
    else process.env.DSH_SUPERAGENT_NO_POLL = previousNoPoll
  }
})

test('watch_pr_ack：没有 PR 守 → 报错', async () => {
  const previousNoPoll = process.env.DSH_SUPERAGENT_NO_POLL
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  try {
    await withPrState(async () => {
      const mod = await prModule('pr-ack-noagent')
      const tools = []
      mod.apply({
        tools: { register: (tool) => tools.push(tool) },
        webServer: { register: () => () => {} },
        agents: { currentInitiator: () => ({ id: 'session-pr' }), get: () => null },
        get: () => null,
        effect: (fn) => fn(),
        inject: () => {},
      })
      const ack = tools.find((tool) => tool.name === 'watch_pr_ack')
      const out = JSON.parse(await ack.execute({ repo: 'o/r', pr: 1, commentId: 9, format: 'json' }))
      assert.equal(out.ok, false)
      assert.match(String(out.error), /PR 守/)
    })
  } finally {
    if (previousNoPoll === undefined) delete process.env.DSH_SUPERAGENT_NO_POLL
    else process.env.DSH_SUPERAGENT_NO_POLL = previousNoPoll
  }
})

test('watch_pr_ack：不传 commentId 且拿不到最新 → 报错而不是瞎推', async () => {
  const previousNoPoll = process.env.DSH_SUPERAGENT_NO_POLL
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  try {
    await withPrState(async () => {
      const mod = await prModule('pr-ack-nofetch')
      const tools = []
      mod.apply({
        tools: { register: (tool) => tools.push(tool) },
        webServer: { register: () => () => {} },
        agents: { currentInitiator: () => ({ id: 'session-pr' }), get: () => null },
        get: () => null,
        effect: (fn) => fn(),
        inject: () => {},
      })
      const state = mod.__test.readState()
      state.watchers = { 'pr:o/r#session-pr': prEntry({ seenComments: { 7: 3 } }) }
      mod.__test.writeState(state)
      const ack = tools.find((tool) => tool.name === 'watch_pr_ack')
      // offline 下 gh 返回的对象不是数组 → 拿不到最新评论 → 必须报错，不能把水位推到 undefined
      const out = JSON.parse(await ack.execute({ repo: 'o/r', pr: 7, format: 'json' }))
      assert.equal(out.ok, false)
      assert.match(String(out.error), /最新评论/)
      assert.deepEqual(mod.__test.readState().watchers['pr:o/r#session-pr'].seenComments, { 7: 3 }, '失败不动水位')
    })
  } finally {
    if (previousNoPoll === undefined) delete process.env.DSH_SUPERAGENT_NO_POLL
    else process.env.DSH_SUPERAGENT_NO_POLL = previousNoPoll
  }
})

test('pollPrOnce：Gitee 单个 PR 评论失败只跳过该 PR，其他 PR 照常叫醒（A2）', async () => {
  await withPrState(async () => {
    const mod = await prModule('pr-gitee-one-fail')
    const wake = fakeWake({ ok: true })
    const entry = prEntry({ provider: 'gitee' })
    const list = [
      { number: 7, title: '七', state: 'open', head: { repo: { full_name: 'x/r' }, user: { login: 'me' }, ref: 'b7' }, base: { repo: { full_name: 'o/r' } } },
      { number: 8, title: '八', state: 'open', head: { repo: { full_name: 'x/r' }, user: { login: 'me' }, ref: 'b8' }, base: { repo: { full_name: 'o/r' } } },
    ]
    const fetchImpl = async (url) => {
      if (/\/pulls\?/.test(url)) return { ok: true, status: 200, text: async () => JSON.stringify(list) }
      if (/\/pulls\/7\/comments/.test(url)) return { ok: false, status: 500, text: async () => 'boom' }
      if (/\/pulls\/8\/comments/.test(url)) return { ok: true, status: 200, text: async () => JSON.stringify([{ id: 200, user: { login: 'bob' }, body: '有新意见', created_at: '2026-01-01T00:00:00Z' }]) }
      return { ok: false, status: 404, text: async () => '' }
    }
    await mod.__test.pollPrOnce({}, entry, 300_000, null, { fetchImpl, wake, selfLogin: 'me' })
    assert.equal(wake.calls.length, 1, 'PR#7 的 500 不该把 PR#8 的新评论一起拖住')
    assert.match(wake.calls[0].text, /#8/, '叫醒消息必须指向 PR#8')
    assert.deepEqual(entry.seenComments, { 8: 200 }, 'PR#7 的水位不许动，PR#8 推进到 200')
    assert.equal(entry.consecutiveFailures, 0, '单个 PR 的错不该让整个 watcher 退避')
  })
})

test('pollPrOnce：Gitee 列表拿满一页（可能截断）时不剪水位（A4）', async () => {
  await withPrState(async () => {
    const mod = await prModule('pr-gitee-truncated')
    const wake = fakeWake({ ok: true })
    const entry = prEntry({ provider: 'gitee', seenComments: { 7: 10, 200: 20 } })
    const list = []
    for (let i = 1; i <= 100; i += 1) {
      list.push({ number: i, title: 't' + i, state: 'open', head: { repo: { full_name: 'x/r' }, user: { login: 'me' }, ref: 'b' + i }, base: { repo: { full_name: 'o/r' } } })
    }
    const fetchImpl = async (url) => {
      if (/\/pulls\?/.test(url)) return { ok: true, status: 200, text: async () => JSON.stringify(list) }
      if (/\/pulls\/\d+\/comments/.test(url)) return { ok: true, status: 200, text: async () => '[]' }
      return { ok: false, status: 404, text: async () => '' }
    }
    await mod.__test.pollPrOnce({}, entry, 300_000, null, { fetchImpl, wake, selfLogin: 'me' })
    assert.deepEqual(entry.seenComments, { 7: 10, 200: 20 }, '列表可能被截断时，离窗的 PR#200 水位必须保留（否则回窗后旧评论重报）')
    assert.equal(wake.calls.length, 0, '没有新评论')
  })
})

test('watch_pr_status：只返回本会话的 PR 守，不抖出别的会话（B8）', async () => {
  await withPrState(async () => {
    const mod = await prModule('pr-status-session')
    const tools = []
    mod.apply({
      tools: { register: (tool) => tools.push(tool) },
      webServer: { register: () => () => {} },
      agents: { currentInitiator: () => ({ id: 'session-a' }), get: () => null },
      get: () => null,
      effect: (fn) => fn(),
      inject: () => {},
    })
    const state = mod.__test.readState()
    state.watchers = {
      'pr:o/r#session-a': prEntry({ id: 'pr:o/r#session-a', sessionId: 'session-a', seenComments: { 7: 3 } }),
      'pr:o/r#session-b': prEntry({ id: 'pr:o/r#session-b', sessionId: 'session-b', repo: 'other/private', goal: 'B 的私有目标', seenComments: { 8: 5 } }),
    }
    mod.__test.writeState(state)
    const status = tools.find((tool) => tool.name === 'watch_pr_status')
    const out = JSON.parse(await status.execute({ format: 'json' }))
    assert.equal(out.schemaVersion, 1)
    const ids = out.watchers.map((w) => w.id)
    assert.deepEqual(ids, ['pr:o/r#session-a'], '别的会话的 PR 守不许出现')
    assert.equal(out.session.id, 'session-a')
    assert.ok(!JSON.stringify(out).includes('B 的私有目标'), '不许泄露别的会话的 goal')
  })
})

test('watch_ack：只有 PR 守时明确报「这是 PR 守」，不去改 issue 水位（B9）', async () => {
  await withPrState(async () => {
    const mod = await prModule('ack-pr-only')
    const tools = []
    mod.apply({
      tools: { register: (tool) => tools.push(tool) },
      webServer: { register: () => () => {} },
      agents: { currentInitiator: () => ({ id: 'session-pr' }), get: () => null },
      get: () => null,
      effect: (fn) => fn(),
      inject: () => {},
    })
    const state = mod.__test.readState()
    state.watchers = { 'pr:o/r#session-pr': prEntry({ seenComments: { 7: 3 } }) }
    mod.__test.writeState(state)
    const ack = tools.find((tool) => tool.name === 'watch_ack')
    const out = JSON.parse(await ack.execute({ repo: 'o/r', numbers: 7, format: 'json' }))
    assert.equal(out.ok, false, '只有 PR 守时 watch_ack 必须拒绝')
    assert.match(String(out.error), /PR 守/, '错误要说清是 PR 守，而不是「没有守」')
    assert.deepEqual(mod.__test.readState().watchers['pr:o/r#session-pr'].seenComments, { 7: 3 }, '不许把 PR 的评论水位写进 issue 水位')
  })
})

function issueAckEntry(over = {}) {
  return {
    id: 'o/r#session-a',
    repo: 'o/r',
    provider: 'github',
    sessionId: 'session-a',
    enabled: true,
    ackLabel: 'A:done',
    seen: {},
    cursor: null,
    lastAcked: null,
    ...over,
  }
}

async function callIssueAck(tag, { sessionId = 'session-a', watchers, args = {} }) {
  let result
  await withPrState(async () => {
    const mod = await prModule(tag)
    const tools = []
    mod.apply({
      tools: { register: (tool) => tools.push(tool) },
      webServer: { register: () => () => {} },
      agents: { currentInitiator: () => sessionId ? ({ id: sessionId }) : null, get: () => null },
      get: () => null,
      effect: (fn) => fn(),
      inject: () => {},
    })
    const state = mod.__test.readState()
    state.watchers = watchers
    mod.__test.writeState(state)
    const before = mod.__test.readState()
    const ack = tools.find((tool) => tool.name === 'watch_ack')
    const out = JSON.parse(await ack.execute({ number: 54, format: 'json', ...args }))
    result = { out, before, after: mod.__test.readState() }
  })
  return result
}

test('issue #54：同 repo 两会话只返回并推进 currentInitiator=A 的 ackLabel 与水位', async () => {
  const a = issueAckEntry({
    seen: { 54: '2026-01-01T00:00:00.000Z' },
    cursor: '2026-01-01T00:00:00.000Z',
    lastAcked: { numbers: ['1'], label: 'A:done', at: '2026-01-01T00:00:00.000Z' },
  })
  // B 故意放在第一条：旧实现按 repo find 会错误选中它。
  const b = issueAckEntry({
    id: 'o/r#session-b', sessionId: 'session-b', ackLabel: 'B:done',
    seen: { 54: '2026-02-01T00:00:00.000Z' },
    cursor: '2026-02-01T00:00:00.000Z',
    lastAcked: { numbers: ['2'], label: 'B:done', at: '2026-02-01T00:00:00.000Z' },
  })
  const { out, before, after } = await callIssueAck('issue-54-session-isolation', {
    watchers: { [b.id]: b, [a.id]: a },
    args: { repo: 'o/r' },
  })
  assert.equal(out.ok, true, JSON.stringify(out))
  assert.equal(out.label, 'A:done', '返回标签必须来自 A，不得来自同 repo 的 B')
  const afterA = after.watchers[a.id]
  assert.ok(afterA.obs['issue:54'].handled, 'A 的 obs 必须记录本次 ack 的 post-cursor')
  assert.equal(afterA.obs['issue:54'].handled.at, out.at)
  assert.equal(afterA.cursor, '2026-01-01T00:00:00.000Z', 'ack 只写本行，不抬全仓库共享的 cursor')
  assert.deepEqual(afterA.lastAcked, { numbers: ['54'], label: 'A:done', at: out.at })
  assert.deepEqual(after.watchers[b.id], before.watchers[b.id], 'B 的 seen/cursor/lastAcked 等全部字段必须原样不变')
})

test('issue #54：无 live session 明确拒绝，不回退到第一条守', async () => {
  const b = issueAckEntry({ id: 'o/r#session-b', sessionId: 'session-b', ackLabel: 'B:done' })
  const { out, before, after } = await callIssueAck('issue-54-no-session', {
    sessionId: null,
    watchers: { [b.id]: b },
  })
  assert.equal(out.ok, false)
  assert.match(String(out.error), /no live session/)
  assert.match(String(out.error), /watch_ack/)
  assert.deepEqual(after, before, '拒绝时任何会话的状态都不能变')
})

test('issue #54：省略 repo 且本会话有多条启用 issue 守时要求指定 repo', async () => {
  const other = issueAckEntry({ id: 'o/other#session-b', repo: 'o/other', sessionId: 'session-b', ackLabel: 'B:done' })
  const one = issueAckEntry({ id: 'o/one#session-a', repo: 'o/one' })
  const two = issueAckEntry({ id: 'o/two#session-a', repo: 'o/two' })
  const { out, before, after } = await callIssueAck('issue-54-ambiguous', {
    watchers: { [other.id]: other, [one.id]: one, [two.id]: two },
  })
  assert.equal(out.ok, false)
  assert.match(String(out.error), /repo/)
  assert.match(String(out.error), /o\/one/)
  assert.match(String(out.error), /o\/two/)
  assert.doesNotMatch(String(out.error), /o\/other/, '歧义清单只列本会话的守')
  assert.deepEqual(after, before, '歧义时不能静默推进第一条')
})

test('issue #54：其它会话的 PR 守不会触发本会话的 PR-only 提示', async () => {
  const otherPr = prEntry({ id: 'pr:o/r#session-b', sessionId: 'session-b', seenComments: { 54: 3 } })
  const { out, before, after } = await callIssueAck('issue-54-other-pr', {
    watchers: { [otherPr.id]: otherPr },
    args: { repo: 'o/r' },
  })
  assert.equal(out.ok, false)
  assert.match(String(out.error), /本会话/)
  assert.match(String(out.error), /其它会话/)
  assert.doesNotMatch(String(out.error), /PR 守/, '其它会话有 PR 守不代表本会话是 PR-only')
  assert.deepEqual(after, before)
})

test('issue #54：显式 repo 只有其它会话的守时明确报错且状态不动', async () => {
  const b = issueAckEntry({ id: 'o/r#session-b', sessionId: 'session-b', ackLabel: 'B:done' })
  const { out, before, after } = await callIssueAck('issue-54-other-repo', {
    watchers: { [b.id]: b },
    args: { repo: 'o/r' },
  })
  assert.equal(out.ok, false)
  assert.match(String(out.error), /本会话/)
  assert.match(String(out.error), /其它会话/)
  assert.deepEqual(after, before, '不得给 B 打标签或推进 B 的水位')
})

test('issue #54：远端 await 期间并发删除守，明确返回本地水位未推进的失败', async () => {
  await withPrState(async () => {
    const mod = await prModule('issue-54-ack-delete-race')
    const tools = []
    mod.apply({
      tools: { register: (tool) => tools.push(tool) },
      webServer: { register: () => () => {} },
      agents: { currentInitiator: () => ({ id: 'session-a' }), get: () => null },
      get: () => null,
      effect: (fn) => fn(),
      inject: () => {},
    })
    const original = issueAckEntry({
      seen: { 54: '2026-01-01T00:00:00.000Z' },
      cursor: '2026-01-01T00:00:00.000Z',
    })
    mod.__test.writeState({ watchers: { [original.id]: original } })
    const ack = tools.find((tool) => tool.name === 'watch_ack')
    const stop = tools.find((tool) => tool.name === 'watch_stop')

    // execute 在第一次 gh await 处让出；走真实 watch_stop 工具删除并写正式墓碑。
    const pending = ack.execute({ repo: 'o/r', number: 54, format: 'json' })
    const stopped = JSON.parse(await stop.execute({ repo: 'o/r', delete: true, format: 'json' }))
    assert.equal(stopped.ok, true)
    assert.equal(stopped.deleted, true)
    const out = JSON.parse(await pending)

    assert.equal(out.ok, false, '本地守已删除时不得把未结算的 ack 报成 ok:true')
    assert.match(String(out.error), /远端标签可能已写入/)
    assert.match(String(out.error), /本地水位未推进/)
    assert.match(String(out.error), /删除或替换/)
    const after = mod.__test.readState()
    assert.deepEqual(after.watchers, {}, '并发删除不得被 ack 结算复活')
    assert.equal(typeof after.deleted[original.id], 'string', '正式墓碑必须保留')
  })
})

test('issue #54：删除并重建同 ID 守后，旧 ack 不得写入新世代', async () => {
  await withPrState(async () => {
    const mod = await prModule('issue-54-ack-recreated')
    const tools = []
    mod.apply({
      tools: { register: (tool) => tools.push(tool) },
      webServer: { register: () => () => {} },
      agents: { currentInitiator: () => ({ id: 'session-a' }), get: () => null },
      get: () => null, effect: (fn) => fn(), inject: () => {},
    })
    const original = issueAckEntry({
      createdAt: '2026-01-01T00:00:00.000Z',
      seen: { 54: '2026-01-01T00:00:00.000Z' },
      cursor: '2026-01-01T00:00:00.000Z',
    })
    mod.__test.writeState({ watchers: { [original.id]: original } })
    const pending = tools.find((tool) => tool.name === 'watch_ack').execute({ repo: 'o/r', number: 54, format: 'json' })
    JSON.parse(await tools.find((tool) => tool.name === 'watch_stop').execute({ repo: 'o/r', delete: true, format: 'json' }))
    await tools.find((tool) => tool.name === 'watch_start').execute({ repo: 'o/r' })
    const out = JSON.parse(await pending)
    assert.equal(out.ok, false)
    assert.match(String(out.error), /删除或替换/)
    const current = mod.__test.readState().watchers[original.id]
    assert.equal(current.lastAcked, undefined)
    assert.equal(current.obs['issue:54'], undefined)
  })
})

test('pollPrOnce：首次同步走 REST 全量拉评论，之后走列表自带的 comments（A3）', async () => {
  await withPrState(async () => {
    const mod = await prModule('pr-a3-rest')
    const wake = fakeWake({ ok: true })
    const rows = [{ number: 7, comments: [{ id: 100, author: 'me' }, { id: 101, author: 'alice' }] }]
    const deps = prDeps(rows, { selfLogin: 'me', wake })
    const entry = prEntry({ seenComments: {} })
    await mod.__test.pollPrOnce({}, entry, 300_000, null, deps)
    const firstRest = deps.calls.filter((c) => (c.args || []).join(' ').includes('issues/7/comments'))
    assert.equal(firstRest.length, 1, '首次同步（seenId=0）必须走 REST 分页把评论拉全，否则更早的评论永久漏报')
    assert.deepEqual(entry.seenComments, { 7: 101 })
    assert.equal(wake.calls.length, 1)

    // 第二轮：水位已建，走列表里带回来的 comments，不再打 REST
    deps.calls.length = 0
    await mod.__test.pollPrOnce({}, entry, 300_000, null, deps)
    const secondRest = deps.calls.filter((c) => (c.args || []).join(' ').includes('issues/7/comments'))
    assert.equal(secondRest.length, 0, '增量轮不该再打 REST')
    assert.equal(wake.calls.length, 1, '没有新评论不重复叫醒')
  })
})

test('pollPrOnce：上一轮排队的唤醒先送出，本轮不按旧水位重复投递（A1）', async () => {
  await withPrState(async () => {
    // WAKE_WINDOW_MS 在模块加载时读：用带 query 的新实例拿到 20ms 的合并窗口
    const previousWindow = process.env.DSH_SUPERAGENT_WAKE_WINDOW_MS
    process.env.DSH_SUPERAGENT_WAKE_WINDOW_MS = '20'
    const mod = await prModule('flush-before-read')
    if (previousWindow === undefined) delete process.env.DSH_SUPERAGENT_WAKE_WINDOW_MS
    else process.env.DSH_SUPERAGENT_WAKE_WINDOW_MS = previousWindow
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

    // 会话先忙后闲：忙时唤醒进队列，空闲后（下一轮开轮）flush 送出并推进水位
    let busy = true
    const followed = []
    const ctx = {
      get: (name) => name === 'agents' ? {
        get: () => ({
          status: busy ? 'busy' : 'idle',
          followup: async (text) => { followed.push(text) },
        }),
      } : undefined,
    }

    const rows = [{
      number: 7,
      title: 'PR 7',
      isDraft: false,
      headRefName: 'b7',
      headRepository: { nameWithOwner: 'me/r' },
      baseRepository: { nameWithOwner: 'o/r' },
      comments: [{ id: 14, author: { login: 'someone' }, createdAt: '2026-11-13T00:00:00Z', body: 'review 意见' }],
    }]
    const ghRun = async (file, args) => {
      const joined = (args || []).join(' ')
      // 首次同步（seenId=0）走 REST 全量：必须回数组，否则被判「评论列表不是数组」
      if (joined.includes('/issues/7/comments')) {
        return { code: 0, stderr: '', stdout: JSON.stringify([{ id: 14, user: { login: 'someone' }, body: 'review 意见', created_at: '2026-11-13T00:00:00Z' }]) }
      }
      return { code: 0, stderr: '', stdout: JSON.stringify({ data: { search: { pageInfo: { hasNextPage: false }, nodes: rows } } }) }
    }

    const entry = prEntry()
    mod.__test.writeState({ watchers: { [entry.id]: entry } })

    // 第一轮：会话忙 → 进队列，水位不动
    await mod.__test.pollPrOnce(ctx, mod.__test.readState().watchers[entry.id], 300000, null, { ghRun, selfLogin: 'me' })
    await sleep(150)
    const afterFirst = mod.__test.readState().watchers[entry.id]
    assert.equal(mod.__test.wakeQueueCount('session-pr'), 1, '忙时唤醒必须进队列')
    assert.equal(afterFirst.seenComments[7], undefined, '忙时不能推进水位')
    assert.equal(afterFirst.deferReason, 'busy', '忙时记 busy')

    // 第二轮：会话空闲 → 开轮 flush 旧队列 → 送出 → 回调推进水位 → 本轮无新评论
    busy = false
    await mod.__test.pollPrOnce(ctx, mod.__test.readState().watchers[entry.id], 300000, null, { ghRun, selfLogin: 'me' })
    await sleep(150)
    const afterSecond = mod.__test.readState().watchers[entry.id]
    assert.equal(followed.length, 1, '同一条评论只能投递一次，实际投递了 ' + followed.length + ' 次')
    assert.equal(afterSecond.seenComments[7], 14, '水位必须推进到 14')
    mod.__test.clearWakeQueues()
  })
})

test('pollPrOnce：主任务空闲但有子任务在跑时不唤醒（只记 defer，不动水位）', async () => {
  await withPrState(async () => {
    const mod = await prModule('subagent-gate')
    const followed = []
    // 主 agent 自己报告 idle（它的 status 不看子任务），但 sessionQuery 里还有两个 child 在跑。
    const ctx = {
      get: (name) => {
        if (name === 'agents') {
          return { get: () => ({ status: 'idle', followup: async (text) => { followed.push(text) } }) }
        }
        if (name === 'sessionQuery') {
          return {
            observeSession: async () => ({
              projections: { values: { subagentCatalog: [{ id: 'child-1' }, { id: 'child-2' }] } },
            }),
          }
        }
        if (name === 'sessions') {
          return { get: (id) => (id === 'child-1' || id === 'child-2' ? { id } : undefined) }
        }
        return undefined
      },
    }

    const rows = [{
      number: 7,
      title: 'PR 7',
      isDraft: false,
      headRefName: 'b7',
      headRepository: { nameWithOwner: 'me/r' },
      baseRepository: { nameWithOwner: 'o/r' },
      comments: [{ id: 14, author: { login: 'someone' }, createdAt: '2026-11-13T00:00:00Z', body: 'review 意见' }],
    }]
    const ghRun = async (file, args) => {
      const joined = (args || []).join(' ')
      if (joined.includes('/issues/7/comments')) {
        return { code: 0, stderr: '', stdout: JSON.stringify([{ id: 14, user: { login: 'someone' }, body: 'review 意见', created_at: '2026-11-13T00:00:00Z' }]) }
      }
      return { code: 0, stderr: '', stdout: JSON.stringify({ data: { search: { pageInfo: { hasNextPage: false }, nodes: rows } } }) }
    }

    const entry = prEntry()
    mod.__test.writeState({ watchers: { [entry.id]: entry } })
    // 直接驱动这个 entry 对象：落盘在 tick 的 finally 里做，单测拿内存里的那份断言。
    await mod.__test.pollPrOnce(ctx, entry, 300000, null, { ghRun, selfLogin: 'me' })

    assert.equal(followed.length, 0, '子任务在跑时不能叫醒主任务')
    assert.equal(entry.seenComments[7], undefined, '没叫醒就不能推进水位（否则评论会被当成已处理）')
    assert.equal(entry.deferReason, 'busy', '记 busy，子任务结束后这轮自然重试')
    assert.match(String(entry.lastDeferred), /2 个子任务/, '要写清为什么顺延')
  })
})


test('pollPrOnce：running 的 grandchild 也拦住唤醒（review 实证 1）', async () => {
  await withPrState(async () => {
    const mod = await prModule('grandchild')
    const followed = []
    // 真实 catalog 每层只有直接 child：root → child-1 → grandchild-1。
    // 只有 grandchild-1 是 live —— 只 observeSession(root) 会漏掉它。
    const catalogs = {
      'session-pr': [{ id: 'child-1', mode: 'subagent' }],
      'child-1': [{ id: 'grandchild-1', mode: 'subagent' }],
    }
    const ctx = {
      get: (name) => {
        if (name === 'agents') {
          return { get: () => ({ status: 'idle', followup: async (text) => { followed.push(text) } }) }
        }
        if (name === 'sessionQuery') {
          return {
            observeSession: async (id) => ({
              projections: { values: { subagentCatalog: catalogs[id] || [] } },
            }),
          }
        }
        if (name === 'sessions') return { get: (id) => (id === 'grandchild-1' ? { id } : undefined) }
        return undefined
      },
    }
    const rows = [{
      number: 7,
      title: 'PR 7',
      isDraft: false,
      headRefName: 'b7',
      headRepository: { nameWithOwner: 'me/r' },
      baseRepository: { nameWithOwner: 'o/r' },
      comments: [{ id: 14, author: { login: 'someone' }, createdAt: '2026-11-13T00:00:00Z', body: 'review 意见' }],
    }]
    const ghRun = async (file, args) => {
      const joined = (args || []).join(' ')
      if (joined.includes('/issues/7/comments')) {
        return { code: 0, stderr: '', stdout: JSON.stringify([{ id: 14, user: { login: 'someone' }, body: 'review 意见', created_at: '2026-11-13T00:00:00Z' }]) }
      }
      return { code: 0, stderr: '', stdout: JSON.stringify({ data: { search: { pageInfo: { hasNextPage: false }, nodes: rows } } }) }
    }

    const entry = prEntry()
    mod.__test.writeState({ watchers: { [entry.id]: entry } })
    await mod.__test.pollPrOnce(ctx, entry, 300000, null, { ghRun, selfLogin: 'me' })

    assert.equal(followed.length, 0, 'grandchild 在跑时也不能插话（只看直接 child 会漏）')
    assert.equal(entry.seenComments[7], undefined, '没叫醒就不能推进水位')
    assert.equal(entry.deferReason, 'busy', 'grandchild 拒绝也要记 busy')
    assert.match(String(entry.lastDeferred), /1 个子任务/, '要数到 grandchild')
  })
})

test('pollPrOnce：已排队的唤醒在子任务仍在跑时不许发送（review 实证 2）', async () => {
  const previousWindow = process.env.DSH_SUPERAGENT_WAKE_WINDOW_MS
  process.env.DSH_SUPERAGENT_WAKE_WINDOW_MS = '20'
  try {
    await withPrState(async () => {
      const mod = await prModule('flush-gate')
      const deps = prDeps([{
        number: 7,
        title: 'PR 7',
        isDraft: false,
        headRefName: 'b7',
        headRepository: { nameWithOwner: 'me/r' },
        baseRepository: { nameWithOwner: 'o/r' },
        comments: [{ id: 14, author: { login: 'someone' }, createdAt: '2026-11-13T00:00:00Z', body: 'review 意见' }],
      }], { selfLogin: 'me' })

      const followed = []
      let running = false
      let agentStatus = 'running'
      const ctx = {
        get: (name) => {
          if (name === 'agents') {
            // 第一轮「会话忙」把消息排进队列；之后空闲下来，但子任务在跑。
            return { get: () => ({ status: agentStatus, followup: async (text) => { followed.push(text) } }) }
          }
          if (name === 'sessionQuery') {
            return {
              observeSession: async () => ({
                projections: { values: { subagentCatalog: running ? [{ id: 'child-1', mode: 'subagent' }] : [] } },
              }),
            }
          }
          if (name === 'sessions') return { get: (id) => (running && id === 'child-1' ? { id } : undefined) }
          return undefined
        },
      }

      const entry = prEntry()
      mod.__test.writeState({ watchers: { [entry.id]: entry } })
      // 第一轮：会话忙 → 队列里攒一条（合并窗口 20ms，要等 timer 触发）
      await mod.__test.pollPrOnce(ctx, entry, 300000, null, deps)
      await new Promise((resolve) => setTimeout(resolve, 80))
      assert.equal(mod.__test.wakeQueueCount(entry.sessionId), 1, '第一轮应当入队')

      // 下一轮：会话空闲了，但子任务**仍在跑** —— 已排队的 flush 不能把消息发出去
      agentStatus = 'idle'
      running = true
      await mod.__test.pollPrOnce(ctx, entry, 300000, null, deps)
      await new Promise((resolve) => setTimeout(resolve, 80))
      assert.equal(followed.length, 0, '子任务还在跑时，排队的唤醒也不许发送')
      assert.equal(entry.seenComments[7], undefined, '没发送就不能推进水位')
      assert.equal(mod.__test.wakeQueueCount(entry.sessionId), 1, '队列必须保留，等子任务结束再送')

      // 子任务结束后：这条排队的消息终于能送出
      running = false
      await mod.__test.pollPrOnce(ctx, entry, 300000, null, deps)
      await new Promise((resolve) => setTimeout(resolve, 80))
      assert.equal(followed.length, 1, '子任务结束后排队的那条必须送达')
    })
  } finally {
    if (previousWindow === undefined) delete process.env.DSH_SUPERAGENT_WAKE_WINDOW_MS
    else process.env.DSH_SUPERAGENT_WAKE_WINDOW_MS = previousWindow
  }
})

test('pollPrOnce：检查时空闲、发送前 child 启动 → 记 busy 不退避（review 实证 3）', async () => {
  const previousWindow = process.env.DSH_SUPERAGENT_WAKE_WINDOW_MS
  process.env.DSH_SUPERAGENT_WAKE_WINDOW_MS = '20'
  try {
    await withPrState(async () => {
      const mod = await prModule('merge-window')
      const deps = prDeps([{
        number: 7,
        title: 'PR 7',
        isDraft: false,
        headRefName: 'b7',
        headRepository: { nameWithOwner: 'me/r' },
        baseRepository: { nameWithOwner: 'o/r' },
        comments: [{ id: 14, author: { login: 'someone' }, createdAt: '2026-11-13T00:00:00Z', body: 'review 意见' }],
      }], { selfLogin: 'me' })

      const followed = []
      // 第 1 次探针（pollPrOnce 的子任务闸）时空闲；第 2 次（合并窗口回调）时 child 已起。
      let probes = 0
      const runningNow = () => probes > 1
      const ctx = {
        get: (name) => {
          if (name === 'agents') {
            return { get: () => ({ status: 'idle', followup: async (text) => { followed.push(text) } }) }
          }
          if (name === 'sessionQuery') {
            return {
              observeSession: async () => {
                probes += 1
                return { projections: { values: { subagentCatalog: runningNow() ? [{ id: 'child-1', mode: 'subagent' }] : [] } } }
              },
            }
          }
          if (name === 'sessions') return { get: (id) => (runningNow() && id === 'child-1' ? { id } : undefined) }
          return undefined
        },
      }

      const entry = prEntry()
      mod.__test.writeState({ watchers: { [entry.id]: entry } })
      // 检查时空闲（入队），合并窗口 20ms 内 child 起来了
      await mod.__test.pollPrOnce(ctx, entry, 300000, null, deps)
      await new Promise((resolve) => setTimeout(resolve, 80))

      assert.equal(followed.length, 0, '合并窗口内起来的 child 也拦住发送')
      assert.equal(entry.seenComments[7], undefined, '没发送就不能推进水位')
      // 子任务拒绝走「忙」：消息进队列等下一轮，而不是当投递失败去退避
      assert.equal(mod.__test.wakeQueueCount(entry.sessionId), 1, '要排队，不能丢')
      assert.equal(Number(entry.consecutiveFailures) || 0, 0, '子任务在跑不是失败，不能退避')
    })
  } finally {
    if (previousWindow === undefined) delete process.env.DSH_SUPERAGENT_WAKE_WINDOW_MS
    else process.env.DSH_SUPERAGENT_WAKE_WINDOW_MS = previousWindow
  }
})

// ── 可信机器人白名单（取经官方 002-authorization 的 bot list）──────────────
// 官方原话："A Source can list bots such as dependabot[bot] whose messages may become
// inferred candidates." —— 「哪些机器人值得听」是显式名单，不是「机器人一律不看」。
// 我们原来只有 skipBots 一刀切：开着它，dependabot 的安全更新 PR 一起被跳过；
// 关掉它，所有机器人噪音全进来。没有中间档。
test('filterReason：白名单里的机器人不受 skipBots 影响，其余照旧', () => {
  const dep = { number: 1, user: { login: 'dependabot[bot]', type: 'Bot' }, state: 'open', labels: [] }
  const other = { number: 2, user: { login: 'random-bot[bot]', type: 'Bot' }, state: 'open', labels: [] }

  // 没有白名单 → 与旧行为完全一致（一刀切）
  assert.equal(filterReason(dep, { ...DEFAULT_FILTERS, trustedBots: [] }), '机器人')
  assert.equal(filterReason(dep, { ...DEFAULT_FILTERS }), '机器人', '缺省值必须等于旧行为')

  // 白名单命中 → 放行
  assert.equal(filterReason(dep, { ...DEFAULT_FILTERS, trustedBots: ['dependabot[bot]'] }), null)
  // 白名单不命中 → 仍然跳过（不能因为开了白名单就把所有机器人都放进来）
  assert.equal(filterReason(other, { ...DEFAULT_FILTERS, trustedBots: ['dependabot[bot]'] }), '机器人')

  // 容错：@ 前缀、大小写
  assert.equal(filterReason(dep, { ...DEFAULT_FILTERS, trustedBots: ['@dependabot[bot]'] }), null, '带 @ 前缀也要认')
  assert.equal(filterReason(dep, { ...DEFAULT_FILTERS, trustedBots: ['Dependabot[bot]'] }), null, '大小写不敏感')

  // 人类作者不受这条影响
  const human = { number: 3, user: { login: 'alice', type: 'User' }, state: 'open', labels: [] }
  assert.equal(filterReason(human, { ...DEFAULT_FILTERS, trustedBots: ['dependabot[bot]'] }), null)
})

test('filterReason：白名单不能绕过其它过滤条件（它不是万能钥匙）', () => {
  const depDraft = { number: 1, draft: true, user: { login: 'dependabot[bot]', type: 'Bot' }, state: 'open', labels: [] }
  // 草稿过滤仍然生效：白名单只解「机器人」这一条
  assert.equal(filterReason(depDraft, { ...DEFAULT_FILTERS, trustedBots: ['dependabot[bot]'] }), '草稿 PR')

  const depClosed = { number: 1, user: { login: 'dependabot[bot]', type: 'Bot' }, state: 'closed', labels: [] }
  assert.equal(filterReason(depClosed, { ...DEFAULT_FILTERS, trustedBots: ['dependabot[bot]'] }), '已关闭')

  const depIgnored = { number: 1, user: { login: 'dependabot[bot]', type: 'Bot' }, state: 'open', labels: [{ name: 'wontfix' }] }
  assert.equal(filterReason(depIgnored, { ...DEFAULT_FILTERS, trustedBots: ['dependabot[bot]'], ignoreLabels: ['wontfix'] }), '排除标签: wontfix')
})

// normalizeFilters 会**丢弃未知字段** —— 新加的配置项如果忘了在这里登记，
// 用户填了也会被静默吞掉（本项目踩过一次：字段加在 DEFAULT_FILTERS 但没进 normalize）。
test('normalizeFilters：trustedBots 必须被保留并剥掉 @ 前缀', () => {
  assert.deepEqual(normalizeFilters({ trustedBots: ['@dependabot[bot]', 'renovate[bot]'] }).trustedBots,
    ['dependabot[bot]', 'renovate[bot]'])
  assert.deepEqual(normalizeFilters({}).trustedBots, [], '不填时是空数组（等于旧的一刀切行为）')
  assert.deepEqual(normalizeFilters({ trustedBots: 'not-an-array' }).trustedBots, [], '异形输入不能炸')
})

// ── 正则护栏（双盲 A 组实测：旧判据被一层括号绕过，宿主冻结 90 秒）──────────
// 旧判据是正则套正则：/\([^)]*[+*][^)]*\)[+*]/，而 [^)]* 不能跨右括号 ——
// 所以 `((a+))+b`、`(?:(a+))+b` 整体逃过检查，原生正则实测跑 90 秒，
// 期间宿主事件循环 0 次触发（所有会话一起停摆）。
// 同时旧判据把 `(feat|fix)+` 这类安全写法一刀切掉 —— 两个方向都错。
test('isUnsafePattern：多包一层括号不能绕过护栏，安全交替必须放行', () => {
  // 危险：全部必须拒绝（括号层数不设限）
  const dangerous = [
    ['(a+)+b', 'nested-quantifier'],
    ['(a*)*', 'nested-quantifier'],
    ['((a+))+b', 'nested-quantifier'],
    ['(?:(a+))+b', 'nested-quantifier'],
    ['(((a+)))+b', 'nested-quantifier'],
    ['(a|a)+b', 'duplicate-branch-repeat'],
    ['(a|)+b', 'empty-branch-repeat'],
  ]
  for (const [pat, reason] of dangerous) {
    const got = isUnsafePattern(pat)
    assert.ok(got, '必须拒绝但放过了：' + pat)
    assert.equal(got.reason, reason, '拒绝原因不对：' + pat)
  }
  // 嵌套层的风险交替，被量化后一样会爆：`((a|a))+b` 外层组自己没写 |，
  // 风险在里层 —— 只要被量化就必须拒绝（原因标签可以是两者之一，行为一致即可）。
  for (const pat of ['((a|a))+b', '(((a|a)))+b']) {
    const got = isUnsafePattern(pat)
    assert.ok(got, '嵌套风险交替必须拒绝：' + pat)
  }
  // 安全：这些原生正则 1ms 跑完，不能误伤（旧判据会把带 | 的全部拒掉）
  for (const pat of ['^repo:acme/', '(a|b)?c', '(hotfix|urgent)', '(p1|p2)+', '(feat|fix)+', '(feat|fix):\\s*(add|remove)']) {
    assert.equal(isUnsafePattern(pat), null, '安全写法被误伤：' + pat)
  }
})

// H3（双盲 A 组实测）：漏写 match 的规则原来会变成空正则 → 匹配一切，
// 而且 targetSessionId 非空所以不进收件箱，用户看到「一切正常」。
test('resolveTarget：pattern 规则漏写 match 必须跳过，不能变成全匹配', () => {
  for (const bad of [undefined, null, 0, '', '   ']) {
    const r = resolveTarget({
      subject: 'channel:slack msg-999', candidates: ['A'],
      rules: [{ kind: 'pattern', match: bad, sessionId: 'A' }],
    })
    assert.equal(r.targetSessionId, null, '漏写 match 不能路由到任何会话：' + String(bad))
    assert.equal(r.reason, 'unrouted')
    assert.ok(Array.isArray(r.skipped) && r.skipped[0].reason === 'missing-match',
      '必须留下「缺匹配式」的原因：' + JSON.stringify(r.skipped))
  }
})

// H4：被护栏拒绝的规则要能解释，否则用户会去改一条本来正确的规则。
test('resolveTarget：被护栏拒绝的规则必须留下原因', () => {
  const r = resolveTarget({
    subject: 'x', candidates: ['S1'],
    rules: [{ kind: 'pattern', match: '((a+))+b', sessionId: 'S1' }],
  })
  assert.equal(r.reason, 'unrouted')
  assert.equal(r.skipped[0].reason, 'nested-quantifier', '要说清是哪个形态被拒')
})

// ── 收件箱超限截断（双盲 A 组实测：截断方向反了，50 条新事件被过期快照整批挤掉）──
// mergeUnrouted 的调用是 mergeUnrouted(disk, state)：盘上在前、调用方快照在后。
// 原来写 `out.slice(out.length - MAX)` —— 保留拼接顺序的**后段**，
// 于是总长超限时保下来的是「调用方那份可能过期的快照」，盘上更新的整批被扔。
// 这与「没命中规则的事件不会静默丢弃」直接冲突，也会在真机上发生：
// 面板点「添加守」时要 await precheckRepo（真实 gh api，最长 10 秒），
// 那几秒里进收件箱的事件全部消失。
test('mergeUnrouted：超限时按时间丢最旧，不能把盘上更新的事件整批挤掉', async () => {
  const { mergeUnrouted } = await import('../lib/index.js').then((m) => m.__test)
  const mk = (tag, n, base) => Array.from({ length: n }, (_, i) => ({
    at: new Date(Date.parse(base) + i * 1000).toISOString(),
    subject: tag + i, reason: 'unrouted', seenCount: 1,
  }))
  // 盘上：50 条「较新」；调用方快照：50 条「更旧」
  const disk = mk('NEW', 50, '2026-01-01T05:00:00Z')
  const stale = mk('OLD', 50, '2026-01-01T00:00:00Z')
  const merged = mergeUnrouted(disk, stale)
  assert.equal(merged.length, 50, '不能超过上限')
  const newKept = merged.filter((r) => r.subject.startsWith('NEW')).length
  const oldKept = merged.filter((r) => r.subject.startsWith('OLD')).length
  assert.equal(newKept, 50, '盘上较新的 50 条必须全部保留，实际留下 ' + newKept)
  assert.equal(oldKept, 0, '过期快照不该挤掉更新的，实际留下 ' + oldKept)
  // 反过来也要对：盘上旧、快照新 —— 该留快照的（它才是更新的）
  const merged2 = mergeUnrouted(stale, disk)
  assert.equal(merged2.filter((r) => r.subject.startsWith('NEW')).length, 50, '方向无关：永远留最新的')
})

// ── 崩溃残留锁（双盲 A 组实测：单次 writeState 阻塞 35.6 秒，事件循环完全冻结）──
// 进程被 kill / OOM / 断电会留下锁文件。旧实现先空转满 600 次重试（约 36 秒）
// 才在循环里判断「超过 60 秒可以回收」—— 而超龄的锁本来第一眼就该收掉。
// 期间 10ms 心跳应触发 3560 次、实际 0 次：整个宿主所有会话一起停摆。
test('状态写锁：超龄的残留锁必须立刻回收，不能空转几十秒', async () => {
  const { tempDir } = await import('./fixtures/tmpdir.mjs')
  const { writeFileSync, utimesSync, mkdirSync, existsSync } = await import('node:fs')
  const { join } = await import('node:path')
  const dir = tempDir('lock-stale-')
  mkdirSync(dir, { recursive: true })
  process.env.DSH_SUPERAGENT_STATE = dir
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  process.env.DSH_SUPERAGENT_OFFLINE = '1'
  const mod = await import('../lib/index.js?lock-stale=' + Date.now())
  // 造一把 5 分钟前的残留锁
  const lockPath = join(dir, 'watchers.json.lock')
  writeFileSync(lockPath, 'stale-owner')
  const old = new Date(Date.now() - 5 * 60 * 1000)
  utimesSync(lockPath, old, old)
  const t0 = Date.now()
  mod.__test.writeState({ watchers: {} })
  const ms = Date.now() - t0
  assert.ok(ms < 3000, '超龄锁应秒级回收，实际耗时 ' + ms + 'ms（旧版约 35 秒）')
  // 写完之后锁必须已被释放，不能留残留
  assert.equal(existsSync(lockPath), false, '自己持有的锁在 finally 里应被清掉')
})

// ── 手改 filters 的容错（双盲 A 组 M3）──────────────────────────────
// `watchers.json` 是**人会手改**的文件（lib/index.js 注释自己这么写）。
// `normalizeFilters` 对任何输入都不抛，但**读盘路径不经过它** ——
// 所以有人把 `labels: ["p1"]` 写成 `labels: "p1"` 时，整轮轮询抛 TypeError，
// 面板显示「异常：(arr || []).map is not a function」，用户完全不知道是自己改错了。
test('filterReason：filters 被手改成异形时不能抛，字符串按逗号拆', () => {
  const item = { number: 1, user: { login: 'alice', type: 'User' }, state: 'open', labels: [] }
  const run = (extra) => {
    try { return { ok: true, value: filterReason(item, { ...DEFAULT_FILTERS, ...extra }) } }
    catch (e) { return { ok: false, error: String(e && e.message) } }
  }
  // 字符串必须被当成「一个标签」或「逗号分隔的多个标签」，不能抛
  const s1 = run({ labels: 'p1' })
  assert.ok(s1.ok, 'labels 是字符串时不能抛：' + s1.error)
  assert.equal(s1.value, '不在标签白名单: p1', '字符串要能被正确解释成白名单')
  const s2 = run({ ignoreLabels: 'wontfix' })
  assert.ok(s2.ok, 'ignoreLabels 是字符串时不能抛：' + s2.error)
  const s3 = run({ allowAuthors: '@alice' })
  assert.ok(s3.ok, 'allowAuthors 是字符串时不能抛：' + s3.error)
  // 数组行为必须完全不变
  assert.equal(run({ labels: ['p1'] }).value, '不在标签白名单: p1')
  // 空/异形一律当没配，不抛
  for (const v of [null, undefined, 123, {}, []]) {
    const r = run({ labels: v, ignoreLabels: v, allowAuthors: v })
    assert.ok(r.ok, '异形值不能抛：' + String(v) + ' → ' + r.error)
    assert.equal(r.value, null, '当没配处理：' + String(v))
  }
})

// ── 状态文件不该被内部错误污染（双盲 A 组 M5 / M4）──────────────────
test('writeState：writeError 不能被序列化进状态文件', async () => {
  const { tempDir } = await import('./fixtures/tmpdir.mjs')
  const { readFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const dir = tempDir('we-')
  process.env.DSH_SUPERAGENT_STATE = dir
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  process.env.DSH_SUPERAGENT_OFFLINE = '1'
  const mod = await import('../lib/index.js?we=' + Date.now())
  // 注入一个「上一次失败」的 writeError，然后正常写
  mod.__test.writeState({ watchers: {}, writeError: { at: '2026-01-01T00:00:00Z', message: 'boom' } })
  const disk = JSON.parse(readFileSync(join(dir, 'watchers.json'), 'utf8'))
  assert.equal(Object.hasOwn(disk, 'writeError'), false,
    'writeError 只是内存里的「上次失败」，不该持久化 —— 否则永久粘在状态文件里')
  // 再写一次也不能冒出来
  mod.__test.writeState({ watchers: {} })
  const disk2 = JSON.parse(readFileSync(join(dir, 'watchers.json'), 'utf8'))
  assert.equal(Object.hasOwn(disk2, 'writeError'), false)
})

// ── 活锁场景：别人的新鲜锁一直占着（2026-12-04 自查发现）────────────────
// 重试原来是「600 次 × 最多 50ms ≈ 30 秒」的纯次数预算。活锁时锁是别人的、又没过期，
// 等到天荒地老也不可能成功 —— 而实测单次写入要阻塞 35.6 秒，
// 期间整个宿主事件循环完全冻结。
//
// 改成 3 秒总预算：正常竞争（毫秒级）完全够用，真拿不到就快速失败，
// 由 writeState 的 catch 把 `state write lock timed out` 记进 writeError，让上层能看见。
test('状态写锁：活锁时必须快速失败并如实报告，不能冻结半分钟', async () => {
  const { tempDir } = await import('./fixtures/tmpdir.mjs')
  const { writeFileSync, mkdirSync } = await import('node:fs')
  const { join } = await import('node:path')
  const dir = tempDir('lock-live-')
  mkdirSync(dir, { recursive: true })
  process.env.DSH_SUPERAGENT_STATE = dir
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  process.env.DSH_SUPERAGENT_OFFLINE = '1'
  const mod = await import('../lib/index.js?lock-live=' + Date.now())
  // 先正常写一次（建立状态文件）
  mod.__test.writeState({ watchers: {} })
  // 造一把「别人的、新鲜的」锁：mtime 是现在，不会被当过期回收
  writeFileSync(join(dir, 'watchers.json.lock'), 'someone-else')
  const t0 = Date.now()
  const merged = mod.__test.writeState({ watchers: { b: { repo: 'c/d' } } })
  const ms = Date.now() - t0
  // 必须快速失败（预算 3 秒，留些余量给慢机器）
  assert.ok(ms < 8000, '活锁应快速失败，实际耗时 ' + ms + 'ms（旧版约 35600ms）')
  // 失败必须可见：返回值上要有 writeError，不能假装成功
  assert.ok(merged && merged.writeError, '锁超时必须记进 writeError，否则上层以为写成功了')
  assert.ok(String(merged.writeError.message).includes('lock timed out'),
    '错误信息要说清是锁超时：' + String(merged.writeError.message))
})

// ── C 组打穿点：`?` 没被算作量词 ──────────────────────────────
// 上一轮修好「多包一层括号」，这一轮又被「换个量词形态」打穿 —— **同一个失败模式**：
// 判据只枚举了一部分形态。
//
// `(a|a?)+b` 走真实 hub_route 实测阻塞 17775ms、期间 10ms 心跳 0 次。
test('isUnsafePattern：? 必须算量词，(a|a?)+ 这类不能放过', () => {
  for (const pat of [
    '(a|a?)+b', '(?:a|a?)+b', '(a?|a)+b',
    '(a|aa)+b',   // 一个分支是另一个的前缀，同样指数回溯
  ]) {
    assert.ok(isUnsafePattern(pat), '必须拒绝但放过了：' + pat)
  }
})

// ── {n} 有界重复：我 2.0.71 的判断是错的，2.0.76 按正确测法重标定 ──────
//
// 2.0.71 我写的是「{n} 固定次数一律安全」，证据是「(x+){4}y 对 2000 字符输入 0ms」。
// **那个证据是假的** —— 它用的是**命中**输入。ReDoS 的判据是**不命中**的输入：
// 回溯要穷举所有切分方式才能确认失败，乘数效应全在这条路径上。
//
// 正确测法下的实测（双盲核心组 2026-12-04）：
//   (x+){2}y        27ms@200      安全
//   (x+){3}y      1123ms@200      危险
//   (x+){4}y     49035ms@200      危险 —— 我当初测成 0ms 的就是这条
//   (\d+){2,6}z 81114ms@400      危险
//   ([a-z]+){4}! 51444ms@200      危险
//   (x+){0,30}b  87218ms@200      极危险
//   (ab+){3}         0ms@200      安全（组内 a 锚定了起点）
//   (\d+){2}z       27ms@200      安全（上界 2）
test('isUnsafePattern：{n} 有界重复按实测拦危险、放安全', () => {
  // 必须拦：全部用不命中输入实测过
  for (const pat of [
    '(x+){3}y', '(x+){4}y', '(x+){0,30}b', '(a+){3}z',
    '(\\d+){4}z', '(\\d+){2,6}z', '([a-z]+){4}!',
  ]) {
    assert.ok(isUnsafePattern(pat), '危险形态必须拦：' + pat)
  }
  // 必须放：实测 0–30ms
  for (const pat of [
    '(x+){2}y', '(\\d+){2}z', '(ab+){3}', '(a+){1,2}b',
  ]) {
    assert.equal(isUnsafePattern(pat), null, '安全形态被误伤：' + pat)
  }
  // {n,} 上界无穷，必须拒绝
  assert.ok(isUnsafePattern('(a+){2,}b'), '{n,} 是无界重复，必须拒绝')
})

// ── 组形态标定：裸量词 vs 有锚点（同样是实测，不是猜）──────────────
// 分界：组内容**整个**就是一个「原子+量词」（既以裸量词开头、又以量词收尾）时，
// 每次外层重复都要重新枚举所有切分点 → 幂次级回溯。
// 组内只要还有别的字符（ab+ 的 a、[A-Z]+-\d+ 的连字符）就有锚点，能快速失败。
test('isUnsafePattern：有锚点的分组不能误伤（实测均 0ms）', () => {
  for (const pat of [
    '(?:#\\d+)+', '^(?:[A-Z]+-\\d+ )+', '(?:[^\\s]+ ){2,}', '(ab+){3}',
  ]) {
    assert.equal(isUnsafePattern(pat), null, '有锚点的安全写法被误伤：' + pat)
  }
})

// ── filters.assignee / item.labels 异形不能打断轮询 ──────────────
// C 组实测：assignee: 42 → TypeError: f.assignee.toLowerCase is not a function，
// 整轮轮询中断；item.labels 被 API 返回成字符串同样炸。
test('filterReason：assignee 与 item.labels 异形也不能抛', () => {
  const base = { number: 1, user: { login: 'a', type: 'User' }, state: 'open', labels: [], assignees: [{ login: 'bob' }] }
  // assignee 是数字
  assert.doesNotThrow(() => filterReason(base, { ...DEFAULT_FILTERS, onlyAssigned: true, assignee: 42 }))
  // item.labels 是字符串
  assert.doesNotThrow(() => filterReason({ ...base, labels: 'p1' }, { ...DEFAULT_FILTERS }))
  // 正常语义不受影响
  assert.equal(filterReason(base, { ...DEFAULT_FILTERS, onlyAssigned: true, assignee: 'bob' }), null)
  assert.equal(filterReason(base, { ...DEFAULT_FILTERS, onlyAssigned: true, assignee: 'carol' }), '未指派给 @carol')
})

// ── 崩溃残留锁：持有者进程已死应立刻回收（双盲 C 组指出的缺口）──────
// 只看 mtime 的话，「进程刚崩溃就重启」这个**最常见的场景**反而最慢：
// 锁的 mtime 就是崩溃时刻，必然 < 60 秒，于是要白等满 60 秒才回收。
// 实测单次写入阻塞 35624ms。
//
// 本仓 scripts/gate-lock.mjs 早就是「pid 存活 + maxAge」双判据，状态锁没照做。
// pid 会被复用，所以两个判据都要（gate-lock 的注释记过复用 pid 白等 180 秒的真机事故）。
test('状态写锁：持有者进程已死时立刻回收，不必等满 60 秒', async () => {
  const { tempDir } = await import('./fixtures/tmpdir.mjs')
  const { writeFileSync, mkdirSync } = await import('node:fs')
  const { join } = await import('node:path')
  const dir = tempDir('lock-owner-')
  mkdirSync(dir, { recursive: true })
  process.env.DSH_SUPERAGENT_STATE = dir
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  process.env.DSH_SUPERAGENT_OFFLINE = '1'
  const mod = await import('../lib/index.js?lock-owner=' + Date.now())
  mod.__test.writeState({ watchers: {} })
  // 造「刚崩溃」：token 里的 pid 几乎肯定不存在，mtime 是现在（未超 60 秒）
  writeFileSync(join(dir, 'watchers.json.lock'), '999999:1700000000000:dead')
  const t0 = Date.now()
  const merged = mod.__test.writeState({ watchers: { x: { repo: 'a/b' } } })
  const ms = Date.now() - t0
  assert.ok(ms < 2000, '死进程的锁应毫秒级回收，实际 ' + ms + 'ms（旧版约 35600ms）')
  assert.ok(merged && !merged.writeError, '回收后写入应当成功')
})

// 反方向必须守住：活进程持有的锁不能被抢（否则临界区重叠）。
test('状态写锁：活进程持有的锁不能被抢', async () => {
  const { tempDir } = await import('./fixtures/tmpdir.mjs')
  const { writeFileSync, mkdirSync } = await import('node:fs')
  const { join } = await import('node:path')
  const dir = tempDir('lock-alive-')
  mkdirSync(dir, { recursive: true })
  process.env.DSH_SUPERAGENT_STATE = dir
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  process.env.DSH_SUPERAGENT_OFFLINE = '1'
  const mod = await import('../lib/index.js?lock-alive=' + Date.now())
  mod.__test.writeState({ watchers: {} })
  // 用本进程 pid 造一把「活着、且新鲜」的锁
  writeFileSync(join(dir, 'watchers.json.lock'), process.pid + ':1:alive')
  const merged = mod.__test.writeState({ watchers: { y: { repo: 'c/d' } } })
  assert.ok(merged && merged.writeError, '活进程的锁必须挡住我们，并如实报告失败')
})

// ── 收件箱超限截断：排序必须按时间戳，不能按字符串（双盲 C 组 Low）────
// 全仓 `at` 都是 toISOString() 生成，字符串序恰好等于时间序，平时不出事。
// 但带偏移的时间 `2026-12-02T23:00:00-05:00` 比 `2026-12-03T00:00:00Z` 更**新**，
// 字符串比较却更**小** —— 排序反了就会把「更新的」当最旧丢掉。
test('pushUnrouted：超限丢最旧时按时间戳判，带时区偏移也不丢错', async () => {
  const { pushUnrouted } = await import('../lib/watch.js')
  // A 字符串序更大（'...03T01' > '...02T23'），但**时间上更早**（UTC 20:00 < 23:00）。
  // 用字符串排序会把 A 排到最后 → 截断到 1 条时留下更旧的 A，丢掉了更新的 B。
  const earlier = { at: '2026-12-03T01:00:00+05:00', subject: 'A', reason: 'unrouted' }
  const later = { at: '2026-12-02T23:00:00Z', subject: 'B', reason: 'unrouted' }
  assert.ok(Date.parse(later.at) > Date.parse(earlier.at), '前提：时间上 B 更晚')
  // 上限设 1：必须留下更新的 B
  const kept = pushUnrouted(pushUnrouted([], earlier), later, 1)
  assert.equal(kept.length, 1)
  assert.equal(kept[0].subject, 'B', '超限应丢更旧的 A、留下 B，实际留下：' + kept[0].subject)
})

// ── 谎报三连（双盲核心组 2026-12-04 全部实测打穿）──────────────────
// 共同点：**「盘上有东西」被当成「我这条进去了」**。
// 空收件箱时判据恰好正确，而空收件箱是最罕见的状态 —— 一有历史条目就开始说谎。
test('pushUnroutedDedup：去重分支必须按时间丢最旧，不能按位置切头部', async () => {
  const { pushUnroutedDedup, pushUnrouted } = await import('../lib/watch.js')
  const T = Date.parse('2026-12-01T00:00:00Z')
  const at = (sec) => new Date(T + sec * 1000).toISOString()
  // 最新那条在位置 0 —— 这是 mergeUnrouted 产物的典型顺序（盘上在前）
  const base = [{ subject: 'NEWEST', reason: 'unrouted', at: at(9999) }]
  for (let i = 1; i < 60; i += 1) base.push({ subject: 'old' + i, reason: 'unrouted', at: at(1000 - i) })
  const a = pushUnroutedDedup(base, { subject: 'old30', reason: 'unrouted', at: at(10000) })
  const b = pushUnrouted(base, { subject: 'BRAND_NEW', reason: 'unrouted', at: at(10000) })
  const droppedA = base.filter((r) => !a.includes(r)).map((r) => r.subject)
  const droppedB = base.filter((r) => !b.includes(r)).map((r) => r.subject)
  assert.equal(droppedA.includes('NEWEST'), false, '去重分支不能丢掉最新的条目，实际丢了：' + droppedA.slice(0, 5).join(','))
  assert.equal(droppedB.includes('NEWEST'), false, '新条目分支也不能丢最新')
  // 两个分支丢的条数必须一致（同一判据）
  assert.equal(droppedA.length, droppedB.length,
    'dedup 与 push 应丢同样多条：' + droppedA.length + ' vs ' + droppedB.length)
})

// ── 降级路径必须保住 skipped 与 rejectedTarget（双盲核心组 2026-12-04）──
// 目标会话不可达时会降级成未路由。原来的降级只重建 4 个字段：
//   ① skipped 丢了 → 2.0.73 做的「文本回执显示被跳过的规则」在这条路径上不生效
//   ② rejectedTarget 没传进 decision → unroutedExplain 走到 rule-missed 分支，
//      回执说「没有任何规则命中」—— 而规则**明明命中了**，只是目标会话不在了。
// 真实环境里「目标会话不存在」比「规则形态不安全」常见得多，所以这条影响面更大。
test('unroutedExplain：目标不可达时要说清是「命中了但会话不在」，不能说成「没命中」', async () => {
  const { unroutedExplain } = await import('../lib/watch.js')
  const r = unroutedExplain({
    reason: 'unrouted',
    rejectedTarget: { sessionId: 'GONE', reason: '目标会话不在宿主里（GONE）' },
    skipped: [],
  }, { candidates: ['LIVE-1', 'GONE'], known: 1 })
  assert.equal(r.code, 'target-unreachable', '必须报 target-unreachable，不能报 rule-missed')
  assert.ok(r.text.includes('GONE'), '要点名是哪个会话不可达：' + r.text)
  assert.equal(r.text.includes('[object Object]'), false, '不能把对象直接 String 出去：' + r.text)
  assert.equal(r.text.includes('没有任何规则命中'), false, '规则命中了，不能说没命中：' + r.text)
})

// 早期形态：rejectedTarget 是纯字符串时也要能读出会话 id（不能显示 (未知)）
test('unroutedExplain：rejectedTarget 是字符串时也要点名', async () => {
  const { unroutedExplain } = await import('../lib/watch.js')
  const r = unroutedExplain({ reason: 'unrouted', rejectedTarget: 'gone-session' }, { candidates: ['x'], known: 1 })
  assert.ok(r.text.includes('gone-session'), '字符串形态也要点名：' + r.text)
})

// ── 陈旧 Ticket 扫描（取经客服工单 SLA，文档 A2 项）──────────────────
// 卡在 running 的 Ticket 和正在跑的看起来完全一样，用户只能靠直觉去翻面板。
// 这个纯函数不读盘/不写盘/不设定时器 —— 由已有投影顺带算一次，所以是零代价。
test('scanStaleTickets：按状态 × 龄期判陈旧，终态永不报', async () => {
  const { scanStaleTickets } = await import('../lib/watch.js')
  const now = Date.parse('2026-12-04T12:00:00Z')
  const mk = (id, status, minutesAgo) => ({
    id, status,
    updatedAt: new Date(now - minutesAgo * 60000).toISOString(),
  })
  const r = scanStaleTickets([
    mk('run-old', 'running', 120),   // 阈值 60 → 陈旧
    mk('run-new', 'running', 10),    // 阈值内 → 不报
    mk('ended-old', 'ended', 9999),  // 终态 → 永不报
    mk('failed-old', 'failed', 9999),
    mk('blocked-old', 'blocked', 300), // 阈值 240 → 陈旧
    mk('blocked-new', 'blocked', 60),  // 阈值内
  ], now)
  const ids = r.map((x) => x.ticketId)
  // 按 sinceMs 降序：blocked-old 停了 300 分钟，比 run-old 的 120 分钟更陈旧，排前面
  assert.deepEqual(ids, ['blocked-old', 'run-old'], '只报真正陈旧的，按龄期降序：' + JSON.stringify(ids))
  assert.equal(ids.includes('ended-old'), false, '终态不能被报成陈旧')
  // r[0] 是 blocked-old（最陈旧），验证 reason 说的是它自己的状态
  assert.ok(r[0].reason.includes('blocked'), 'reason 要说清状态：' + r[0].reason)
  assert.ok(/\d+ 分钟/.test(r[0].reason), 'reason 要说清停了多久：' + r[0].reason)
})

test('scanStaleTickets：畸形入参不崩', async () => {
  const { scanStaleTickets } = await import('../lib/watch.js')
  for (const bad of [null, undefined, 42, {}, { a: null }, [null, 1, 'x']]) {
    assert.doesNotThrow(() => scanStaleTickets(bad, Date.now()))
  }
  assert.deepEqual(scanStaleTickets([], NaN), [], 'now 非法时返回空数组')
  assert.deepEqual(scanStaleTickets({}, Date.now()), [])
})

// ── A3：receiptState 拆「处理中」与「等输入」（取经文档 A3 项）────────
// 以前这两种都叫 delivered-waiting。面板上「正在跑」和「卡着等你」长得一样，
// 用户不知道该等还是该动。拆成两档，一句话就能说清。
//
// 关键约束：**拿不到会话状态就不猜**，退回旧档位 —— 宁可少说，不能瞎说。
test('receiptState：会话在跑报 delivered-working，空闲才报 delivered-waiting', async () => {
  const { receiptState } = await import('../lib/watch.js')
  const now = Date.parse('2026-12-04T12:00:00Z')
  const entry = { lastWake: '2026-12-04T11:50:00Z' }
  // 会话在跑 → 它在干活，别催
  assert.equal(receiptState(entry, now, 'running').state, 'delivered-working')
  assert.equal(receiptState(entry, now, 'busy').state, 'delivered-working')
  assert.equal(receiptState(entry, now, 'RUNNING').state, 'delivered-working', '大小写不敏感')
  // 会话空闲 → 它在等人，该催的是人
  assert.equal(receiptState(entry, now, 'idle').state, 'delivered-waiting')
  // 拿不到状态 → 不猜，退回旧档位
  assert.equal(receiptState(entry, now, '').state, 'delivered-waiting')
  assert.equal(receiptState(entry, now).state, 'delivered-waiting', '缺参时也不能崩')
  assert.equal(receiptState(entry, now, null).state, 'delivered-waiting')
  // 已回执的不受会话状态影响
  const acked = { lastWake: '2026-12-04T11:50:00Z', lastAcked: { at: '2026-12-04T11:55:00Z' } }
  assert.equal(receiptState(acked, now, 'running').state, 'acked', '已回执就是 acked，不再看会话状态')
})

// ── ReDoS 护栏：两条被双盲 A 组打穿的路径（2026-12-04）──────────────
// 这是第六次修同一个护栏。前几次我都在补枚举，这次两个缺口是：
//   ① 原子白名单漏了点号 —— (.+)+q 被判安全，43 字符 subject 阻塞 79828ms
//   ② {n} 分支只看 innerUnbounded，漏了内层冒泡的 innerBareQuant ——
//      ((a+)){4}q 放行，而 ((a+))+b 能拦（两条分支判据不一致）
test('isUnsafePattern：点号原子与多重括号都拦得住', async () => {
  const { isUnsafePattern } = await import('../lib/watch.js')
  // ① 点号能匹配任意长度，不是锚点
  for (const pat of ['(.+)+q', '(.+)*x', '(.*)+z', '(..+)+y']) {
    assert.ok(isUnsafePattern(pat), '点号构成的嵌套量词必须拦：' + pat)
  }
  // ② 多重括号 + {n}：内层冒泡必须被 {n} 分支看见
  for (const pat of ['((a+)){4}q', '(((a+))){3}z', '((\\w+)){4}!']) {
    assert.ok(isUnsafePattern(pat), '多重括号的 {n} 重复必须拦：' + pat)
  }
  // 正常写法仍要放行，不能因为收紧而误杀
  for (const pat of ['repo:acme/.*', 'issue-\\d+', 'v\\d+\\.\\d+\\.\\d+', '(ab+){3}', '(?:#\\d+)+']) {
    assert.equal(isUnsafePattern(pat), null, '安全写法被误伤：' + pat)
  }
})

// ── ReDoS：双盲 A 组 2026-12-04 打穿的两条路径 ────────────────────
// 这是第六次修同一个护栏。前几次我都在补枚举，这次两个缺口都是「判据只看了一部分」：
//   ① 原子白名单漏了点号 → (.+)+q 放行，43 字符 subject 实测阻塞 79828ms
//   ② 外层多包一层括号 → ((a+)){4}q 放行，而 ((a+))+b 能拦（两条分支判据不一致）
//
// 修法不再堆内联正则，而是抽成 groupHasNoLiteralAnchor 并单独测它：
// 「剥掉变长原子后还剩不剩定长锚点」。
test('ReDoS：点号与多重括号都必须拦，正常规则仍放行', async () => {
  const { isUnsafePattern } = await import('../lib/watch.js')
  // ① 点号能匹配任意长度，不是锚点
  for (const pat of ['(.+)+q', '(..+)+y', '(.*)+z']) {
    assert.ok(isUnsafePattern(pat), '点号构成的嵌套量词必须拦：' + pat)
  }
  // ② 多包一层括号不能让判据失效
  for (const pat of ['((a+)){4}q', '(((a+))){3}z', '((\\w+)){4}!']) {
    assert.ok(isUnsafePattern(pat), '多重括号的重复必须拦：' + pat)
  }
  // 真实规则形态必须放行，不能因为收紧而误杀
  for (const pat of ['repo:acme/.*', 'issue-\\d+', 'v\\d+\\.\\d+\\.\\d+', '(ab+){3}', '(?:#\\d+)+', '(feat|fix)+']) {
    assert.equal(isUnsafePattern(pat), null, '安全写法被误伤：' + pat)
  }
})

test('groupHasNoLiteralAnchor：剥掉变长原子后剩不下锚点才算危险', async () => {
  const { groupHasNoLiteralAnchor } = await import('../lib/watch.js')
  // 没有锚点（危险）：全是变长原子或单个字母
  for (const body of ['x+', '\\w+', '\\d+', '[a-z]+', '.+', '(a+)', '((a+))']) {
    assert.equal(groupHasNoLiteralAnchor(body), true, '应判无锚点：' + body)
  }
  // 有锚点（安全）：两个以上定长字符，或一个符号
  for (const body of ['ab+', 'issue-\\d+', '#\\d+']) {
    assert.equal(groupHasNoLiteralAnchor(body), false, '应判有锚点：' + body)
  }
})

// ── 三条「同一输入只有它炸」的健壮性缺口（双盲 A 组 2026-12-04）────────

// ① watch_ack 裸用 entry.provider：老状态文件缺这个字段时抛未捕获异常
//    （provider not registered: unknown），而同一份输入下 watch_status / watch_trace
//    / watch_stop 全部正常 —— 同一文件其它 6 处都写了 `|| 'github'`，只有它没写。
test('watch_ack：缺 provider 或大小写不一都不抛未捕获异常', async () => {
  const { tempDir } = await import('./fixtures/tmpdir.mjs')
  const { writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  for (const prov of [undefined, 'Gitee', 'github']) {
    const dir = tempDir('ack-prov-')
    process.env.DSH_SUPERAGENT_STATE = dir
    process.env.DSH_SUPERAGENT_OFFLINE = '1'
    process.env.DSH_SUPERAGENT_NO_POLL = '1'
    const entry = { id: 'acme/x#S1', repo: 'acme/x', sessionId: 'S1', kind: 'issue',
      enabled: true, intervalSec: 60, seen: {}, cursor: null }
    if (prov !== undefined) entry.provider = prov
    writeFileSync(join(dir, 'watchers.json'), JSON.stringify({ schemaVersion: 1, watchers: { 'acme/x#S1': entry } }), 'utf8')
    const mod = await import('../lib/index.js?ack-prov=' + Date.now() + String(prov))
    const bag = []
    mod.apply({
      tools: { register: (t) => bag.push(t) },
      webServer: { register: () => () => {} },
      get: (n) => (n === 'agents' ? { currentInitiator: () => ({ id: 'S1' }), get: (i) => ({ id: i, status: 'idle' }) } : null),
      effect: (f) => f(), inject: () => {}, on() {},
    })
    const ack = bag.find((t) => t.name === 'watch_ack')
    await assert.doesNotReject(
      () => ack.execute({ repo: 'acme/x', number: 1 }),
      'provider=' + String(prov) + ' 时不能抛未捕获异常',
    )
  }
})

// ② hub_inbox 读路径不夹上限：描述写 keeps at most 50，读路径原来原样返回整份列表
test('hub_inbox：读路径也要夹 50，与写入侧口径一致', async () => {
  const { tempDir } = await import('./fixtures/tmpdir.mjs')
  const { writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const dir = tempDir('inbox-cap-')
  process.env.DSH_SUPERAGENT_STATE = dir
  process.env.DSH_SUPERAGENT_OFFLINE = '1'
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  const rows = []
  for (let i = 0; i < 60; i += 1) {
    rows.push({ subject: 's' + i, reason: 'unrouted', at: new Date(Date.parse('2026-12-01T00:00:00Z') + i * 1000).toISOString() })
  }
  writeFileSync(join(dir, 'watchers.json'), JSON.stringify({ schemaVersion: 1, watchers: {}, unrouted: rows }), 'utf8')
  const mod = await import('../lib/index.js?inbox-cap=' + Date.now())
  const bag = []
  mod.apply({
    tools: { register: (t) => bag.push(t) },
    webServer: { register: () => () => {} },
    get: (n) => (n === 'agents' ? { currentInitiator: () => ({ id: 'S1' }), get: () => null } : null),
    effect: (f) => f(), inject: () => {}, on() {},
  })
  const j = JSON.parse(await bag.find((t) => t.name === 'hub_inbox').execute({ format: 'json' }))
  assert.equal(j.entries.length, 50, '盘上 60 条时读路径只能给 50 条，实际 ' + j.entries.length)
  assert.equal(j.entries[j.entries.length - 1].subject, 's59', '保留的应是最新那批')
})

// ── 坏时间戳不该让整条记录消失（双盲 A 组 2026-12-04 Medium）────────
// 原来写的是 `Date.parse(String(t.updatedAt || t.createdAt || ''))` —— `||` 只挡空值。
// `updatedAt: 'not-a-date'` 是非空真值，被判成「有值」，随后 parse 得 NaN，整条被跳过。
// 后果是**陈旧项漏报**：它卡了 5 小时，面板上却什么都不显示。
// 坏字段只该让它退回到下一个可用来源，不该让整条记录消失。
test('scanStaleTickets：updatedAt 非法时必须回退 createdAt，不能整条跳过', async () => {
  const { scanStaleTickets } = await import('../lib/watch.js')
  const now = Date.parse('2026-12-04T12:00:00Z')
  const fiveHoursAgo = new Date(now - 5 * 3600 * 1000).toISOString()
  // 五种「updatedAt 不可用」都要能回退到 createdAt
  for (const fields of [
    { updatedAt: 'not-a-date', createdAt: fiveHoursAgo },
    { updatedAt: '', createdAt: fiveHoursAgo },
    { updatedAt: null, createdAt: fiveHoursAgo },
    { createdAt: fiveHoursAgo },
  ]) {
    const r = scanStaleTickets([{ id: 'T', status: 'assigned', ...fields }], now)
    assert.equal(r.length, 1, 'updatedAt=' + JSON.stringify(fields.updatedAt) + ' 时应回退 createdAt 并报出')
    assert.ok(r[0].sinceMs >= 4.9 * 3600 * 1000, '龄期应约 5 小时，实际 ' + r[0].sinceMs)
  }
  // 两个都不可用时，不报（没有可用龄期，不能瞎猜）
  assert.deepEqual(scanStaleTickets([{ id: 'T', status: 'assigned', updatedAt: 'x', createdAt: 'y' }], now), [])
})

// ── 跨会话共用 workdir 必须告警（取经 OpenHands，2026-12-04）──────────────
// OpenHands 明说：「conversations using the same host workspace still share those files;
// choose separate directories or worktrees to avoid conflicting edits」。
// 两条守指向同一个 workdir、但唤醒的目标会话不同时，两个会话会同时改同一个目录，
// 文件互相覆盖，而且事后很难看出是这里造成的。
//
// 只告警不阻止：同目录复用是合法用法（顺序派活、共享依赖缓存）。
// 同会话的多条守不算冲突 —— 同一会话里任务是串行执行的。
test('watch_start：跨会话共用 workdir 要告警，同会话不告警', async () => {
  const { tempDir } = await import('./fixtures/tmpdir.mjs')
  const { mkdirSync, rmSync } = await import('node:fs')
  const { join } = await import('node:path')
  const dir = tempDir('wd-collide-')
  process.env.DSH_SUPERAGENT_STATE = dir
  process.env.DSH_SUPERAGENT_OFFLINE = '1'
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  const shared = tempDir('wd-shared-')
  let who = 'S1'
  const mod = await import('../lib/index.js?wd-collide=' + Date.now())
  const bag = []
  mod.apply({
    tools: { register: (t) => bag.push(t) },
    webServer: { register: () => () => {} },
    get: (n) => (n === 'agents' ? { currentInitiator: () => ({ id: who }), get: (i) => ({ id: i, status: 'idle' }) } : null),
    effect: (f) => f(), inject: () => {}, on() {},
  })
  const start = bag.find((t) => t.name === 'watch_start')
  // 同一会话里第二条守共用目录：不该告警
  await start.execute({ repo: 'acme/one', workdir: shared })
  const sameSession = String(await start.execute({ repo: 'acme/two', workdir: shared }))
  assert.equal(sameSession.includes('WARN'), false, '同会话共用目录不该告警（任务串行）')
  // 换一个会话再用同一目录：必须告警
  who = 'S2'
  const otherSession = String(await start.execute({ repo: 'acme/three', workdir: shared }))
  assert.ok(otherSession.includes('WARN'), '跨会话共用目录必须告警，实际：' + otherSession.slice(0, 80))
  assert.ok(otherSession.includes('同一个目录'), '告警要说清后果')
  assert.ok(otherSession.includes('isolated'), '告警要给出解法')
})

// ── ReDoS 第七次被打穿后改成运行时熔断（2026-12-04 双盲 A 组 Blocker）──────
//
// 静态形态判据从 2.0.69 到 2.0.85 被独立双盲打穿七次。第七轮的实测给出决定性证据：
// 「锚点数」这类静态指标无法区分 (?:#\d+)+（0ms）与 (.*a){12}b（>3000ms）——两者都是 1。
// 这不是「又漏了一个形态」，而是「用静态形态预测回溯耗时」本身不成立。
//
// 所以改成真的跑一次、但有时间上限：vm.Script 的 timeout 能中断同步的 C++ 正则回溯。
test('safePatternTest：攻击形态必须被熔断，正常规则必须放行', async () => {
  const { safePatternTest } = await import('../lib/watch.js')
  // 七轮双盲发现的所有攻击形态（用不命中大输入 —— 命中输入测不出 ReDoS）
  const attacks = [
    ['(.*a){12}b', 'a'.repeat(40) + '!'],
    ['(x?y?)+z', 'xy'.repeat(40) + '!'],
    ['((x+)|(y+)){6}z', 'x'.repeat(80) + '!'],
    ['(.*x){8}y', 'x'.repeat(40) + '!'],
    ['(a?a)+b', 'a'.repeat(60) + '!'],
    ['((a|b)+){4}c', 'ab'.repeat(40) + '!'],
    ['(a+)+b', 'a'.repeat(40) + '!'],
    ['((a+))+b', 'a'.repeat(40) + '!'],
  ]
  for (const [pat, subject] of attacks) {
    const r = safePatternTest(pat, subject)
    assert.equal(r.ok, false, '必须熔断：' + pat)
    assert.equal(r.reason, 'pattern-timeout', '原因应是超时：' + pat)
  }
  // 正常规则：必须放行且给出正确匹配结果
  const sane = [
    ['repo:acme/.*', 'repo:acme/web-dashboard#1234 Fix flaky test', true],
    ['issue-\\d+', 'repo:acme/web-dashboard#1234', false],
    ['v\\d+\\.\\d+\\.\\d+', 'v2.0.85 release', true],
    ['(p1|p2)+', 'p1p2 labels', true],
    ['(feat|fix)+', 'fixfeat', true],
    ['(?:#\\d+)+', '#1#2#3', true],
  ]
  for (const [pat, subject, expectHit] of sane) {
    const r = safePatternTest(pat, subject)
    assert.equal(r.ok, true, '正常规则被误伤：' + pat + ' → ' + r.reason)
    assert.equal(r.hit, expectHit, '匹配结果不对：' + pat)
  }
  // 非法正则要报 bad-regex，不能报超时
  const bad = safePatternTest('(?i)URGENT', 'x')
  assert.equal(bad.ok, false)
  assert.equal(bad.reason, 'bad-regex', '非法语法应报 bad-regex')
})

// ── 两条 Blocker（双盲 B 组 2026-12-04）────────────────────────────

// B1：Gitee 守 ack 失败被判 notfound 时抛 ReferenceError。
// 根因是暂时性死区：`label` 的 const 声明在使用它的那一行**后面**。
// 触发条件是「Gitee 守 + ack 失败 + notfound」——新装用户没配 Gitee token 时，
// acknowledge() 正好返回 404 文本，所以**首次 ack 必崩**。
// 该分支 test/ 下零覆盖，1511 条单测全绿也测不到。
test('watch_ack：Gitee notfound 失败路径不能抛 ReferenceError', async () => {
  const { tempDir } = await import('./fixtures/tmpdir.mjs')
  const { writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const dir = tempDir('gitee-ack-')
  process.env.DSH_SUPERAGENT_STATE = dir
  process.env.DSH_SUPERAGENT_OFFLINE = '1'
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  writeFileSync(join(dir, 'watchers.json'), JSON.stringify({ schemaVersion: 1, watchers: {
    'gitee:acme/x#S1': { id: 'gitee:acme/x#S1', repo: 'acme/x', sessionId: 'S1', kind: 'issue',
      enabled: true, intervalSec: 60, provider: 'gitee', seen: {}, cursor: null, filters: {} },
  } }), 'utf8')
  const mod = await import('../lib/index.js?gitee-ack=' + Date.now())
  const bag = []
  mod.apply({
    tools: { register: (t) => bag.push(t) },
    webServer: { register: () => () => {} },
    get: (n) => (n === 'agents' ? { currentInitiator: () => ({ id: 'S1' }), get: (i) => ({ id: i, status: 'idle' }) } : null),
    effect: (f) => f(), inject: () => {}, on() {},
  })
  const ack = bag.find((t) => t.name === 'watch_ack')
  // 不带 gitee: 前缀 —— 与 watch_status 输出的 repo 形式一致（B5）
  await assert.doesNotReject(
    () => ack.execute({ repo: 'acme/x', number: 1, format: 'json' }),
    'Gitee ack 失败必须返回结构化错误，不能抛异常',
  )
  const j = JSON.parse(String(await ack.execute({ repo: 'acme/x', number: 1, format: 'json' })))
  assert.equal(j.ok, false, 'ack 失败要报 ok:false')
  assert.ok(j.failed && String(j.failed.number) === '1', '要说清是哪个编号失败')
})

// B2：watch_status 过滤掉全部 PR 守后回「没有守」，与「真的没有守」无法区分。
// 设计上 PR 守归 watch_pr_status 管（水位语义不同），但**没有任何地方告诉用户这件事**。
test('watch_status：只有 PR 守时必须提示去 watch_pr_status', async () => {
  const { tempDir } = await import('./fixtures/tmpdir.mjs')
  const { writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const dir = tempDir('pr-only-')
  process.env.DSH_SUPERAGENT_STATE = dir
  process.env.DSH_SUPERAGENT_OFFLINE = '1'
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  writeFileSync(join(dir, 'watchers.json'), JSON.stringify({ schemaVersion: 1, watchers: {
    'pr:acme/y#S1': { id: 'pr:acme/y#S1', repo: 'acme/y', sessionId: 'S1', kind: 'pr',
      enabled: true, intervalSec: 60, provider: 'github', seenComments: {} },
  } }), 'utf8')
  const mod = await import('../lib/index.js?pr-only=' + Date.now())
  const bag = []
  mod.apply({
    tools: { register: (t) => bag.push(t) },
    webServer: { register: () => () => {} },
    get: (n) => (n === 'agents' ? { currentInitiator: () => ({ id: 'S1' }), get: (i) => ({ id: i, status: 'idle' }) } : null),
    effect: (f) => f(), inject: () => {}, on() {},
  })
  const status = bag.find((t) => t.name === 'watch_status')
  const text = String(await status.execute({}))
  assert.ok(text.includes('PR 守'), '只有 PR 守时必须说出来，实际：' + text.slice(0, 80))
  assert.ok(text.includes('watch_pr_status'), '要指路到正确的工具')
  const j = JSON.parse(String(await status.execute({ format: 'json' })))
  assert.equal(j.prWatchersOnly, 1, 'json 要带上 PR 守的数量')
  assert.ok(typeof j.hint === 'string' && j.hint.length > 0, 'json 要带 hint')
})

// ── labels 传字符串不能被静默丢弃（双盲 B 组 2026-12-04 Major）─────────
// `list()` 原来只认数组，`labels: "bug"` 被静默丢成空数组 ——
// 用户以为只收 bug 标签的 issue，实际在收**全部**，而且回执和面板都不提。
// 这比报错更糟：报错至少知道错了。
//
// 但 `trustedBots` 必须保持严格：它是「放宽」开关（让哪些机器人绕过 skipBots），
// 猜错方向会放行不该放行的对象。两个方向要区别对待。
test('normalizeFilters：labels 容错字符串，trustedBots 保持严格', async () => {
  const { normalizeFilters } = await import('../lib/watch.js')
  // 容错侧：字符串与逗号分隔都要能用
  assert.deepEqual(normalizeFilters({ labels: 'bug' }).labels, ['bug'], '单值字符串不能被丢掉')
  assert.deepEqual(normalizeFilters({ labels: 'bug, p1' }).labels, ['bug', 'p1'], '逗号分隔要切开')
  assert.deepEqual(normalizeFilters({ ignoreLabels: 'wontfix' }).ignoreLabels, ['wontfix'])
  assert.deepEqual(normalizeFilters({ allowAuthors: '@alice' }).allowAuthors, ['alice'])
  // 数组仍然照旧
  assert.deepEqual(normalizeFilters({ labels: ['bug', 'p1'] }).labels, ['bug', 'p1'])
  // 完全非法的类型仍不炸
  assert.deepEqual(normalizeFilters({ labels: 123 }).labels, [])
  // 严格侧：trustedBots 是非数组一律空（保守，不放行任何机器人）
  assert.deepEqual(normalizeFilters({ trustedBots: 'not-an-array' }).trustedBots, [], 'trustedBots 不能容错')
  assert.deepEqual(normalizeFilters({ trustedBots: ['@a[bot]'] }).trustedBots, ['a[bot]'])
})

// ── 三条「说了但没做」（双盲 B 组 2026-12-04 Major）──────────────────
//
// B1：预设说明书让模型去读 `via` / `queued` 两个字段，而 hub_route 回执里
//     根本没有它们（它不投递，只判定+记收件箱）。模型照做会拿到 undefined，
//     再把 undefined 误判成「投递失败」，进而重复派发。
// B2：面板说「在收件箱里选它重新路由」——全仓 0 处实现，也没有任何重放 API。
// B3：sat_presets 对 home 层预设返回空 name，只留空无法区分
//     「真的叫空名字」「解析失败」「数据没这个字段」三种情况。

test('sat_presets：缺显示名时必须显式标注，不能只留空字符串', async () => {
  const { tempDir } = await import('./fixtures/tmpdir.mjs')
  const { writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const dir = tempDir('presets-')
  process.env.DSH_SUPERAGENT_STATE = dir
  process.env.DSH_SUPERAGENT_OFFLINE = '1'
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  // 造一个「只写 id、不写 config.name」的 home patch（真实 $DSH_HOME 就是这样）
  const home = tempDir('dsh-home-')
  writeFileSync(join(home, 'cordis.patch.yml'), [
    '- id: preset-standard',
    "  name: '@deepseek-ai/dsh-agent-preset'",
    '  config:',
    '    id: standard',
    '    order: 1',
    '    plugins: []',
  ].join('\n'), 'utf8')
  process.env.DSH_HOME = home
  const mod = await import('../lib/index.js?presets=' + Date.now())
  const bag = []
  mod.apply({
    tools: { register: (t) => bag.push(t) },
    webServer: { register: () => () => {} },
    get: () => null, effect: (f) => f(), inject: () => {}, on() {},
  })
  const t = bag.find((x) => x.name === 'sat_presets')
  const j = JSON.parse(String(await t.execute({ format: 'json' })))
  const row = j.presets.find((x) => x.id === 'standard')
  assert.ok(row, 'standard 预设应被读到')
  assert.equal(row.name, '', 'name 仍是空（不编造）')
  assert.equal(row.hasName, false, '必须显式标注 hasName=false')
  assert.ok(Array.isArray(j.unnamed) && j.unnamed.includes('standard'), 'unnamed 要列出缺名字的 preset')
  assert.ok(typeof j.unnamedNote === 'string' && j.unnamedNote.length > 0, '要给人能读的说明')
  // 文本回执也要有说明，不能只在 json 里
  const text = String(await t.execute({}))
  assert.ok(text.includes('没写显示名'), '文本也要说明，实际：' + text.slice(0, 100))
})

test('预设说明书不能教模型读不存在的字段', async () => {
  const { readFileSync } = await import('node:fs')
  const yml = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  const doc = readFileSync(new URL('../docs/Hub中控会话-一键配置.md', import.meta.url), 'utf8')
  // hub_route 回执没有 via / queued；说明书里把它们当「要看返回的字段」就是错的
  for (const [label, text] of [['cordis.patch.yml', yml], ['Hub配置文档', doc]]) {
    assert.equal(text.includes('看返回的 `via`'), false, label + ' 不能教模型读 via（hub_route 回执里没有这个字段）')
    assert.equal(text.includes('`queued:true` 表示'), false, label + ' 不能教模型读 queued（hub_route 不投递，没有这个字段）')
  }
})

// ── 落选规则也要留痕（取经 A4，2026-12-04）─────────────────────────────
//
// 以前 skipped 只记「无法评估」的规则（正则危险 / subject 超长 / 缺 match），
// 「跑过了、没匹配上」直接 continue。于是用户看到 skipped=[] 而事件没派出去，
// 会以为「没有任何规则被检查过」——实际是全部检查过、全都没中。
// 这两件事的补救动作完全不同：前者去补规则，后者去改正则。
test('resolveTarget：评估过但不命中的规则必须出现在 skipped 里', async () => {
  const { resolveTarget } = await import('../lib/watch.js')
  const rules = [
    { id: 'r1', kind: 'pattern', match: 'repo:other/', sessionId: 'S1' },
    { id: 'r2', kind: 'pattern', match: 'repo:acme/', sessionId: 'S1' },
  ]
  const hit = resolveTarget({ subject: 'repo:acme/x#1', rules, candidates: ['S1'] })
  assert.equal(hit.ruleId, 'r2', '应命中 r2')
  assert.deepEqual(hit.skipped, [{ ruleId: 'r1', reason: 'pattern-missed' }],
    '落选的 r1 必须留痕，实际：' + JSON.stringify(hit.skipped))

  // 全部不命中：每条都要能报出来
  const all = resolveTarget({ subject: 'repo:zzz#1', rules, candidates: ['S1'] })
  assert.equal(all.reason, 'unrouted')
  assert.equal(all.skipped.length, 2, '两条规则都要出现在 skipped 里')
  assert.ok(all.skipped.every((x) => x.reason === 'pattern-missed'))

  // 不能把 pattern 原文回显（可能很长或含敏感片段）
  for (const item of all.skipped) {
    assert.equal('match' in item, false, 'skipped 不应回显 pattern 原文')
    assert.equal('pattern' in item, false, 'skipped 不应回显 pattern 原文')
  }
})

// ── 护栏自身成为攻击面（双盲 A 组 2026-12-04 两个 Blocker）─────────────
//
// 上一轮把正则执行改成 vm 熔断，但**静态形态检查在熔断之前跑**，
// 而它自己是 O(n²)：128KB pattern → 38 秒，期间 10ms 心跳 0 次。
// 「防冻死的护栏自己成了冻死的原因」——这是同一个函数里第二次发生。
test('isUnsafePattern：超长 pattern 必须被长度闸挡住，不能进 O(n²)', async () => {
  const { isUnsafePattern, PATTERN_MAX } = await import('../lib/watch.js')
  // 24 000 字节的嵌套括号：不加长度闸时约需 1.1 秒（O(n²) 切片）
  const huge = '('.repeat(12000) + 'a' + ')'.repeat(12000)
  const t0 = Date.now()
  const r = isUnsafePattern(huge)
  const ms = Date.now() - t0
  assert.ok(r && r.reason === 'pattern-too-long', '超长必须报 pattern-too-long，实际：' + JSON.stringify(r))
  assert.ok(ms < 50, '判定本身必须是常数时间，实际 ' + ms + 'ms')
  assert.ok(huge.length > PATTERN_MAX, '测试输入必须真的超过上限')
  // 正常规则照旧放行
  assert.equal(isUnsafePattern('repo:acme/.*'), null, '正常规则不能被误伤')
  assert.equal(isUnsafePattern('issue-\d+'), null, '正常规则不能被误伤')
})

test('resolveTarget：坏规则不能靠条数把总耗时乘出来', async () => {
  const { resolveTarget, RULES_MAX, REGEX_BUDGET_MS } = await import('../lib/watch.js')
  // 150 条「跑得动但每条都要烧满熔断」的规则：没有总预算时实测 38.3 秒
  const many = Array.from({ length: 150 }, () => ({ kind: 'pattern', match: '(x+x+)+y', sessionId: 'nope' }))
  const t0 = Date.now()
  const r = resolveTarget({ subject: 'x'.repeat(60), rules: many, candidates: ['S1'] })
  const ms = Date.now() - t0
  assert.ok(ms < REGEX_BUDGET_MS * 3, '总耗时必须被预算钉住，实际 ' + ms + 'ms')
  // 超预算的规则要标出来，不能静默跳过
  const reasons = new Set(r.skipped.map((x) => x.reason))
  assert.ok(reasons.has('budget-exhausted'), '超预算的规则必须留痕，实际：' + JSON.stringify([...reasons]))

  // 条数上限：超过就直接拒绝并说清楚
  const tooMany = Array.from({ length: RULES_MAX + 1 }, () => ({ kind: 'pattern', match: 'a', sessionId: 'S1' }))
  const r2 = resolveTarget({ subject: 'a', rules: tooMany, candidates: ['S1'] })
  assert.equal(r2.reason, 'too-many-rules', '超条数必须整批拒绝')
  assert.ok(typeof r2.whyText === 'string' && r2.whyText.length > 0, '要给人能读的说明')
})

// ── A 组 High：状态恢复与写失败口径（2026-12-04）─────────────────────
//
// H4：状态文件坏了从 .bak 恢复时，doctor 说「原文件留在 .corrupt-* 里」，
//     而那条路径**从不创建**那个文件（只有「备份也坏」才创建）。
//     用户想查「为什么坏」时什么都找不到。
// H5：watch_ack 写盘失败抛 OUTBOX_MODULAR_COMMIT_FAILED，其余 7 个写工具都返回
//     {ok:false, error}。同一类故障，两种对外形态。
test('状态从备份恢复时必须留下 .corrupt-*，且 doctor 要说清丢了一条', async () => {
  const { tempDir } = await import('./fixtures/tmpdir.mjs')
  const { readFileSync, writeFileSync, readdirSync } = await import('node:fs')
  const { join } = await import('node:path')
  const dir = tempDir('corrupt-')
  process.env.DSH_SUPERAGENT_STATE = dir
  process.env.DSH_SUPERAGENT_OFFLINE = '1'
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  const mod = await import('../lib/index.js?corrupt=' + Date.now())
  const bag = []
  mod.apply({
    tools: { register: (t) => bag.push(t) },
    webServer: { register: () => () => {} },
    get: (n) => (n === 'agents' ? { currentInitiator: () => ({ id: 'S1' }), get: () => ({ id: 'S1', status: 'idle' }) } : null),
    effect: (f) => f(), inject: () => {}, on() {},
  })
  const tool = (n) => bag.find((t) => t.name === n)
  await tool('watch_start').execute({ repo: 'acme/a', intervalSec: 60 })
  await tool('watch_start').execute({ repo: 'acme/b', intervalSec: 60 })
  // 制造半截写入（模拟断电）
  const full = readFileSync(join(dir, 'watchers.json'), 'utf8')
  writeFileSync(join(dir, 'watchers.json'), full.slice(0, 40))
  // 触发恢复
  const doctor = String(await tool('watch_doctor').execute({}))
  const files = readdirSync(dir)
  assert.ok(files.some((f) => f.includes('.corrupt-')),
    '.corrupt-* 必须真的被创建（doctor 说过它在）。实际目录：' + files.join(','))
  const line = doctor.split('\n').find((l) => l.includes('备份')) || ''
  assert.ok(/最后一次写入.*丢|丢.*最后一次/.test(line),
    'doctor 要说清「最后一次写入的那条可能丢了」，实际：' + line.slice(0, 90))
})

test('watch_ack 写盘失败必须返回结构化错误，不能抛异常', async () => {
  const { tempDir } = await import('./fixtures/tmpdir.mjs')
  const { chmodSync } = await import('node:fs')
  const { join } = await import('node:path')
  const dir = tempDir('ack-fail-')
  process.env.DSH_SUPERAGENT_STATE = dir
  process.env.DSH_SUPERAGENT_OFFLINE = '1'
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  const mod = await import('../lib/index.js?ackfail=' + Date.now())
  const bag = []
  mod.apply({
    tools: { register: (t) => bag.push(t) },
    webServer: { register: () => () => {} },
    get: (n) => (n === 'agents' ? { currentInitiator: () => ({ id: 'S1' }), get: () => ({ id: 'S1', status: 'idle' }) } : null),
    effect: (f) => f(), inject: () => {}, on() {},
  })
  const tool = (n) => bag.find((t) => t.name === n)
  await tool('watch_start').execute({ repo: 'acme/x', intervalSec: 60 })
  // 制造写盘失败：把状态文件换成**目录**（EISDIR）。
  // 不能用 chmod 444 —— CI 以 root 跑，root 无视文件权限，写盘照常成功。
  const { rmSync, mkdirSync } = await import('node:fs')
  rmSync(join(dir, 'watchers.json'), { force: true })
  mkdirSync(join(dir, 'watchers.json'), { recursive: true })
  // 不抛异常 —— 这是本用例的核心断言
  await assert.doesNotReject(
    () => tool('watch_ack').execute({ repo: 'acme/x', number: 14, format: 'json' }),
    'watch_ack 不能把写盘异常直接漏给调用方（其余 7 个写工具都返回 {ok:false}）',
  )
  const j = JSON.parse(String(await tool('watch_ack').execute({ repo: 'acme/x', number: 14, format: 'json' })))
  assert.equal(j.ok, false, 'ack 失败要报 ok:false')
  // 状态文件变目录后 readState 读不到守，可能走「找不到守」或「写盘失败」两条路径，
  // 两条都必须 ok:false —— 核心是「不抛异常 + 不假成功」。
  assert.ok(j.failed ? j.failed.number !== undefined : typeof j.error === 'string',
    '要说清失败原因（failed.number 或 error），实际：' + JSON.stringify(Object.keys(j)))
})

// ── A 组 Medium 四条（2026-12-04）──────────────────────────────────

// M6：20 条上限分支直接 return 纯文本，忽略 format:json —— 消费方 JSON.parse 会炸。
test('watch_start：达到上限且要求 json 时必须返回可解析的对象', async () => {
  const { tempDir } = await import('./fixtures/tmpdir.mjs')
  const dir = tempDir('cap-json-')
  process.env.DSH_SUPERAGENT_STATE = dir
  process.env.DSH_SUPERAGENT_OFFLINE = '1'
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  const mod = await import('../lib/index.js?capjson=' + Date.now())
  const bag = []
  mod.apply({
    tools: { register: (t) => bag.push(t) },
    webServer: { register: () => () => {} },
    get: (n) => (n === 'agents' ? { currentInitiator: () => ({ id: 'S1' }), get: () => ({ id: 'S1', status: 'idle' }) } : null),
    effect: (f) => f(), inject: () => {}, on() {},
  })
  const start = bag.find((t) => t.name === 'watch_start')
  for (let i = 0; i < 20; i += 1) await start.execute({ repo: "acme/z" + i })
  const raw = String(await start.execute({ repo: 'acme/overflow', format: 'json' }))
  let parsed
  assert.doesNotThrow(() => { parsed = JSON.parse(raw) },
    'json 模式下上限分支必须可解析，实际：' + raw.slice(0, 60))
  assert.equal(parsed.ok, false, '要报 ok:false')
  assert.ok(parsed.error, '要带可读 error')
})

// M7：hub_route 的 recorded:false 无法区分「调用方要求不记」与「写盘失败」。
test('hub_route：recordSkippedReason 要能区分不记的三种原因', async () => {
  const { tempDir } = await import('./fixtures/tmpdir.mjs')
  const { rmSync, mkdirSync } = await import('node:fs')
  const { join } = await import('node:path')
  const dir = tempDir('rec-reason-')
  process.env.DSH_SUPERAGENT_STATE = dir
  process.env.DSH_SUPERAGENT_OFFLINE = '1'
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  const mod = await import('../lib/index.js?recreason=' + Date.now())
  const bag = []
  mod.apply({
    tools: { register: (t) => bag.push(t) },
    webServer: { register: () => () => {} },
    get: (n) => (n === 'agents' ? { currentInitiator: () => ({ id: 'S1' }), get: () => ({ id: 'S1', status: 'idle' }) } : null),
    effect: (f) => f(), inject: () => {}, on() {},
  })
  const route = bag.find((t) => t.name === 'hub_route')
  const call = async (a) => JSON.parse(String(await route.execute({ ...a, format: 'json' })))

  // A：调用方明确不记 —— 正常语义
  const a = await call({ subject: 'repo:c/1', rules: [], candidates: ['S1'], record: false })
  assert.equal(a.recorded, false)
  assert.equal(a.recordSkippedReason, 'caller-opted-out', '要求不记要能看出来')

  // B：真写盘失败 —— 事件会丢，是故障
  rmSync(join(dir, 'watchers.json'), { force: true })
  mkdirSync(join(dir, 'watchers.json'), { recursive: true })
  const b = await call({ subject: 'repo:c/2', rules: [], candidates: ['S1'] })
  assert.equal(b.recorded, false)
  assert.equal(b.recordSkippedReason, 'write-failed', '写盘失败必须能看出来（这时事件是真的丢了）')

  // C：正常记录
  rmSync(join(dir, 'watchers.json'), { force: true, recursive: true })
  const c = await call({ subject: 'repo:c/3', rules: [], candidates: ['S1'] })
  assert.equal(c.recorded, true, '正常路径要真的记上')
})

// M9：恢复一条暂停的守同样会新起定时器，必须计入 20 条上限。
test('watch_start：恢复暂停的守不能绕过每会话上限', async () => {
  const { tempDir } = await import('./fixtures/tmpdir.mjs')
  const { readFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const dir = tempDir('resume-cap-')
  process.env.DSH_SUPERAGENT_STATE = dir
  process.env.DSH_SUPERAGENT_OFFLINE = '1'
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  const mod = await import('../lib/index.js?resumecap=' + Date.now())
  const bag = []
  mod.apply({
    tools: { register: (t) => bag.push(t) },
    webServer: { register: () => () => {} },
    get: (n) => (n === 'agents' ? { currentInitiator: () => ({ id: 'S1' }), get: () => ({ id: 'S1', status: 'idle' }) } : null),
    effect: (f) => f(), inject: () => {}, on() {},
  })
  const start = bag.find((t) => t.name === 'watch_start')
  const stop = bag.find((t) => t.name === 'watch_stop')
  const running = () => {
    const st = JSON.parse(readFileSync(join(dir, 'watchers.json'), 'utf8'))
    return Object.values(st.watchers || {}).filter((w) => w && w.enabled !== false).length
  }
  for (let i = 0; i < 5; i += 1) await start.execute({ repo: "acme/r" + i })
  for (let i = 0; i < 5; i += 1) await stop.execute({ repo: "acme/r" + i })
  for (let i = 0; i < 20; i += 1) await start.execute({ repo: "acme/s" + i })
  assert.equal(running(), 20, '前置条件：已经挂满 20 条在跑的')
  const out = String(await start.execute({ repo: 'acme/r0', intervalSec: 60 }))
  assert.ok(/最多/.test(out), '恢复也要被上限拦住，实际：' + out.slice(0, 80))
  assert.equal(running(), 20, '不能变成 21')
})

// ── A 组两条 Low（2026-12-04）──────────────────────────────────────

// L10：没有 initiator 或宿主没有 agents 服务时，hub_route 把所有会话 id
// 都当成「有关系」列出来 —— 候选列表变成会话清单泄露通道。
test('hub_route：拿不到调用方时不能列出任何会话候选', async () => {
  const { tempDir } = await import('./fixtures/tmpdir.mjs')
  const { writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const dir = tempDir('leak-')
  process.env.DSH_SUPERAGENT_STATE = dir
  process.env.DSH_SUPERAGENT_OFFLINE = '1'
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  const mk = (repo, sid) => ({ id: repo + '#' + sid, repo, sessionId: sid, kind: 'issue', enabled: true, intervalSec: 60, provider: 'github', seen: {}, cursor: null, filters: {} })
  writeFileSync(join(dir, 'watchers.json'), JSON.stringify({ schemaVersion: 1, watchers: {
    'acme/a#ALICE': mk('acme/a', 'ALICE'),
    'acme/b#BOB': mk('acme/b', 'BOB'),
  } }), 'utf8')
  const mod = await import('../lib/index.js?leak=' + Date.now())
  const bag = []
  mod.apply({
    tools: { register: (t) => bag.push(t) },
    webServer: { register: () => () => {} },
    get: () => null, effect: (f) => f(), inject: () => {}, on() {},  // 没有 agents 服务
  })
  const j = JSON.parse(String(await bag.find((t) => t.name === 'hub_route')
    .execute({ subject: 'repo:x/1', rules: [], candidates: [], format: 'json' })))
  assert.deepEqual(j.candidates, [],
    '不知道调用方是谁时，沉默比猜更安全；实际列出了：' + JSON.stringify(j.candidates))
})

// L11：hub_inbox 的 drop 传非数组时静默忽略，回执照样返回列表 ——
// 用户分不清「删了」和「没删」。
test('hub_inbox：drop 传非数组时必须明确报错，不能静默忽略', async () => {
  const { tempDir } = await import('./fixtures/tmpdir.mjs')
  const dir = tempDir('drop-shape-')
  process.env.DSH_SUPERAGENT_STATE = dir
  process.env.DSH_SUPERAGENT_OFFLINE = '1'
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  const mod = await import('../lib/index.js?dropshape=' + Date.now())
  const bag = []
  mod.apply({
    tools: { register: (t) => bag.push(t) },
    webServer: { register: () => () => {} },
    get: () => null, effect: (f) => f(), inject: () => {}, on() {},
  })
  const inbox = bag.find((t) => t.name === 'hub_inbox')
  const out = JSON.parse(String(await inbox.execute({ drop: 'repo:x/1', confirm: true, format: 'json' })))
  assert.equal(out.ok, false, '形状不对要报 ok:false')
  assert.ok(/数组/.test(out.error || ''), '要说清 drop 要数组，实际：' + String(out.error).slice(0, 60))
})

// ── 自动停用必须真的落盘，且提示语不能说谎（2026-12-05 真机）──────────
//
// 真机现场：12 条守连续报了 60+ 分钟「会话已不在」，错误文案写着
// 「已自动停用（enabled=false）」，而盘上 enabled 全是 true、autoStopReason 一个都没有 ——
// 面板说停了，实际还在按退避周期空转。
//
// 根因：autoStopMissingSession 把 entry.enabled 改成 false，
// 但 enabled 不在 mergePollResult 的白名单里，写回时被整个丢掉。
test('mergePollResult：自动停用（true→false）要能落盘，但恢复（false→true）不行', () => {
  // ① 自动停用：盘上在跑，轮询结果说停下 —— 必须写回
  const storedRunning = { id: 'a/b#s1', enabled: true, lastPoll: 'old' }
  const polledStopped = { id: 'a/b#s1', enabled: false, autoStoppedAt: 'now', autoStopReason: 'session-missing', lastPoll: 'new' }
  const stopped = mergePollResult(storedRunning, polledStopped)
  assert.equal(stopped.enabled, false, '自动停用必须落盘（否则提示「已停用」就是谎话）')
  assert.equal(stopped.autoStopReason, 'session-missing', '停用原因要留下')

  // ② 反向：盘上已停用，轮询结果说在跑 —— 绝不能写回（那条既有用例守的就是这个）
  const storedOff = { id: 'a/b#s1', enabled: false }
  const polledOn = { id: 'a/b#s1', enabled: true, lastPoll: 'new' }
  const stillOff = mergePollResult(storedOff, polledOn)
  assert.equal(stillOff.enabled, false, '恢复只能由人来做，tick 收尾不许把暂停改回运行')
})

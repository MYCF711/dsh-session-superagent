// GitLab 适配层的单元测试：不联网，全部用假 fetch。
//
// 为什么值得单独钉：GitLab 与 GitHub / Gitee 的条目形状不同（iid/全局 id、author.username、
// web_url、description、system notes、PUT add_labels）。这里错一处都不会报错，只会静默：
// 编号用错 → ack 404；系统记录没过滤 → 自己打的标签被当成「有人评论」，每轮自唤醒；
// user.login 读错 → 「自己留的评论」永远判不出来。
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  GITLAB_DEFAULT_HOST,
  DEFAULT_ACK_LABEL_GITLAB,
  isGitlabHost,
  normalizeGitlabState,
  normalizeGitlabItem,
  normalizeGitlabList,
  listGitlabItems,
  fetchGitlabLastComment,
  fetchGitlabItemComments,
  addGitlabComment,
  getGitlabItem,
  ensureGitlabLabel,
  addGitlabLabel,
  gitlabWhoami,
  gitlabProject,
  mapGitlabRepoAccess,
  gitlabLabels,
  gitlabHasLabel,
  isValidGitlabLabel,
  suggestGitlabLabel,
} from '../lib/gitlab.js'
import { createGitlabProvider, runProviderConformance } from '../lib/rooms/data-provider.js'

// ── 假 fetch 工具箱 ─────────────────────────────────────────────────────────

/** 伪造 200/201 响应；只有 ok/status/text 三个字段，和真实 Response 的消费面一致。 */
function jsonResponse(data, status = 200) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(data) }
}

/** 记录每次请求的假 fetch；handler 返回什么就原样交给适配层。 */
function makeFetch(handler) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init, method: String(init.method || 'GET').toUpperCase() })
    return handler(url, init, calls)
  }
  fetchImpl.calls = calls
  return fetchImpl
}

function userNotesPage(byPage) {
  return makeFetch((url) => {
    const page = Number(new URL(url).searchParams.get('page') || '1')
    return jsonResponse(byPage[page] || [])
  })
}

function note(login, extra = {}) {
  return { id: extra.id || login, body: extra.body || 'hi', created_at: extra.created_at || '2026-12-01T00:00:00Z', author: { username: login }, ...extra }
}

function systemNote(extra = {}) {
  return { id: 'sys', body: 'added label ~x', system: true, created_at: '2026-12-01T00:00:00Z', author: { username: 'me' }, ...extra }
}

/** 造 N 条满足最小形状的 issue/MR（iid 递增）。 */
function rawItems(count, from = 1, extra = {}) {
  return Array.from({ length: count }, (_, index) => ({ iid: from + index, title: 't' + (from + index), state: 'opened', updated_at: '2026-12-01T00:00:00Z', ...extra }))
}

// ── 纯函数：host / state / 归一化 ───────────────────────────────────────────

test('host 检查：带协议/路径/空白的写法在入口就拒，允许 host:port', () => {
  assert.equal(isGitlabHost('gitlab.com'), true)
  assert.equal(isGitlabHost('gitlab.example.com'), true)
  assert.equal(isGitlabHost('code.corp.example:8443'), true)
  assert.equal(isGitlabHost('localhost:8080'), true)
  assert.equal(isGitlabHost('https://gitlab.com'), false, '带协议必须拒：否则拼出 https://https://…')
  assert.equal(isGitlabHost('gitlab.com/group'), false, '带路径必须拒')
  assert.equal(isGitlabHost('gitlab.com/'), false)
  assert.equal(isGitlabHost('git lab.com'), false)
  assert.equal(isGitlabHost('gitlab.com?x=1'), false)
  assert.equal(isGitlabHost(''), false)
  assert.equal(isGitlabHost('gitlab.com:70000'), false, '端口越界')
  assert.equal(isGitlabHost('-gitlab.com'), false, '不能以连字符开头')
  assert.equal(isGitlabHost('GITLAB.EXAMPLE.COM'), true, '大小写由适配层内部归一，不在这里拒')
})

test('state 归一：opened→open、closed/merged→closed、locked 仍算 open', () => {
  assert.equal(normalizeGitlabState('opened'), 'open')
  assert.equal(normalizeGitlabState('open'), 'open')
  assert.equal(normalizeGitlabState('closed'), 'closed')
  assert.equal(normalizeGitlabState('merged'), 'closed', '合并掉的 MR 不能永远算开着')
  assert.equal(normalizeGitlabState('locked'), 'open', 'locked 是锁讨论，不是关闭')
  assert.equal(normalizeGitlabState(''), 'open')
  assert.equal(normalizeGitlabState(undefined), 'open')
})

test('issue 归一：iid 而不是全局 id，author.username / web_url / description 都要读对', () => {
  const item = normalizeGitlabItem({
    id: 34933085, iid: 7, title: '报告', description: '正文', state: 'opened',
    author: { username: 'ysl289' }, assignees: [{ username: 'MYCF711' }, { username: '' }],
    labels: ['bug', { name: 'ui' }, { name: '' }], web_url: 'https://gitlab.example.com/g/p/-/issues/7',
    created_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-04T10:00:00Z', user_notes_count: 3,
  })
  assert.equal(item.number, '7', '★ 必须是 iid：用全局 id 去 ack 就是 404')
  assert.equal(item.body, '正文', 'GitLab 的正文叫 description，只读 body 会永远为空')
  assert.equal(item.user.login, 'ysl289', '作者在 author.username，不是 user.login')
  assert.deepEqual(item.assignees, [{ login: 'MYCF711' }], '空用户名的指派要去掉')
  assert.deepEqual(item.labels, [{ name: 'bug' }, { name: 'ui' }], '字符串标签也要能用')
  assert.equal(item.html_url, 'https://gitlab.example.com/g/p/-/issues/7', 'GitLab 用 web_url')
  assert.equal(item.state, 'open')
  assert.equal(item.state_reason, null, 'GitLab 没有 state_reason，由 watcher 推导')
  assert.equal(item.comments, 3, 'comments = user_notes_count（只算用户评论）')
  assert.equal('pull_request' in item, false, 'issue 不能带 pull_request 标记')
})

test('MR 判定：kind / draft / work_in_progress 都要认；标题里的 Draft:/WIP: 只补 draft、不判 MR', () => {
  const byKind = normalizeGitlabItem({ iid: 1, title: 'x', state: 'opened', web_url: 'u' }, { kind: 'merge_request' })
  assert.deepEqual(byKind.pull_request, { url: 'u' })
  assert.equal(byKind.draft, false)
  assert.equal(byKind.number, '1')

  const draft = normalizeGitlabItem({ iid: 2, title: 'x', state: 'opened', draft: true })
  assert.ok(draft.pull_request, 'raw.draft 也要触发 MR 判定')
  assert.equal(draft.draft, true, 'draft 必须是布尔')

  const wip = normalizeGitlabItem({ iid: 3, title: 'x', state: 'opened', work_in_progress: true })
  assert.equal(wip.draft, true)

  const byTitle = normalizeGitlabItem({ iid: 4, title: 'Draft: 半成品' }, { kind: 'merge_request' })
  assert.equal(byTitle.draft, true, 'MR 的 Draft: 标题要标成草稿')
  assert.equal(normalizeGitlabItem({ iid: 5, title: 'WIP: 半成品' }, { kind: 'merge_request' }).draft, true, 'MR 的 WIP: 标题（旧写法）')
  assert.equal(normalizeGitlabItem({ iid: 6, title: 'Draft：全角冒号' }, { kind: 'merge_request' }).draft, true)
  assert.equal(normalizeGitlabItem({ iid: 7, title: '不是草稿' }).draft, undefined, '普通 issue 不带 draft')
})

// 2026-12-11 评审（P1-1）：Draft:/WIP: 是 MR 的约定，不是 issue 的字段。issue 标题这么起名
// 极常见（「WIP: 重构登录」），按标题判 MR 会三连击：唤醒里写成 PR #n、评论去查 /merge_requests（404）、
// 默认 skipDrafts 把它当草稿 PR 静默过滤 —— 永远不唤醒。
test('普通 issue 标题带 WIP:/Draft: 不能被当成 MR（会被 skipDrafts 静默吞掉）', () => {
  const issue = normalizeGitlabItem({ iid: 7, title: 'WIP: 重构登录', state: 'opened', html_url: 'u' }, { kind: 'issue' })
  assert.equal(issue.pull_request, undefined, 'issue 不能带 pull_request')
  assert.equal(issue.draft, undefined, 'issue 不能带 draft')
  assert.equal(issue.number, '7')
})

test('列表归一：issue + MR 合并、按 updated_at 倒序、没有 iid 的脏数据丢掉', () => {
  const list = normalizeGitlabList(
    [{ iid: 1, title: 'a', updated_at: '2026-11-01T00:00:00Z' }, { id: 99, title: '无 iid' }],
    [{ iid: 2, title: 'b', updated_at: '2026-11-03T00:00:00Z', state: 'opened' }],
  )
  assert.equal(list.length, 2, '没有 iid 的条目拼不出端点，必须丢弃')
  assert.equal(list[0].number, '2', '最近更新的排前面')
  assert.ok(list[0].pull_request, 'MR 要带 pull_request')
  assert.equal(list[1].number, '1')
  assert.deepEqual(normalizeGitlabList(null, {}), [], '非数组不能抛')
})

// ── listGitlabItems ─────────────────────────────────────────────────────────

test('拉列表：issue 与 MR 两个端点、编码后的项目路径、PRIVATE-TOKEN、since→updated_after', async () => {
  const fetchImpl = makeFetch((url) => {
    if (url.includes('/issues?')) {
      return jsonResponse([{ iid: 1, title: 'issue', state: 'opened', updated_at: '2026-11-01T00:00:00Z' }])
    }
    return jsonResponse([{ iid: 2, title: 'mr', state: 'opened', updated_at: '2026-11-05T00:00:00Z', web_url: 'https://gl/mr/2' }])
  })
  const out = await listGitlabItems({
    host: 'gitlab.example.com:8443', project: 'group/sub/proj', token: 'glpat-x',
    perPage: 20, since: '2026-11-04T00:00:00Z', fetchImpl,
  })
  assert.equal(out.ok, true)
  assert.equal(fetchImpl.calls.length, 2, 'issue 与 MR 各一个端点')
  const issueUrl = fetchImpl.calls.find((call) => call.url.includes('/issues?')).url
  assert.ok(issueUrl.startsWith('https://gitlab.example.com:8443/api/v4/projects/group%2Fsub%2Fproj/issues?'), issueUrl)
  assert.ok(issueUrl.includes('state=all'), issueUrl)
  assert.ok(issueUrl.includes('order_by=updated_at'), issueUrl)
  assert.ok(issueUrl.includes('sort=desc'), issueUrl)
  assert.ok(issueUrl.includes('per_page=20'), issueUrl)
  assert.ok(issueUrl.includes('updated_after=2026-11-04T00%3A00%3A00Z'), 'since 要走 updated_after：' + issueUrl)
  const mergeUrl = fetchImpl.calls.find((call) => call.url.includes('/merge_requests?')).url
  assert.ok(mergeUrl.startsWith('https://gitlab.example.com:8443/api/v4/projects/group%2Fsub%2Fproj/merge_requests?'), mergeUrl)
  for (const call of fetchImpl.calls) {
    assert.equal(call.init.headers['PRIVATE-TOKEN'], 'glpat-x', '认证头必须是 PRIVATE-TOKEN')
    assert.equal('authorization' in call.init.headers, false, '不能混用 Gitee/GitHub 的认证头')
    assert.ok(call.init.signal instanceof AbortSignal, '每个请求都要带超时用的 signal')
  }
  assert.deepEqual(out.items.map((item) => item.number), ['2', '1'], '合并后按 updated_at 倒序')
  assert.equal(out.partial, null)
  assert.equal(out.truncated, false)
})

test('拉列表：满一页标 truncated，一半失败标 partial，全失败才 ok:false', async () => {
  const full = makeFetch(() => jsonResponse(rawItems(2)))
  const fullOut = await listGitlabItems({ project: 'g/p', perPage: 2, fetchImpl: full })
  assert.equal(fullOut.ok, true)
  assert.equal(fullOut.truncated, true, '拿满一整页时可能还有下一页')
  assert.equal(fullOut.items.length, 4, 'issue + MR 各 2 条')

  const issueDown = makeFetch((url) => (url.includes('/issues?')
    ? { ok: false, status: 404, text: async () => '{"message":"404 Project Not Found"}' }
    : jsonResponse([{ iid: 9, title: 'mr', state: 'opened' }])))
  const partial = await listGitlabItems({ project: 'g/p', fetchImpl: issueDown })
  assert.equal(partial.ok, true, '一半成功仍算成功')
  assert.equal(partial.partial, 'issues')
  assert.deepEqual(partial.items.map((item) => item.number), ['9'])

  const mergeDown = makeFetch((url) => (url.includes('/merge_requests?')
    ? { ok: false, status: 500, text: async () => 'boom' }
    : jsonResponse([{ iid: 1, title: 'issue', state: 'opened' }])))
  const mergePartial = await listGitlabItems({ project: 'g/p', fetchImpl: mergeDown })
  assert.equal(mergePartial.partial, 'pulls', '与 Gitee 同口径：生产侧按 pulls 挑文案')

  const allDown = makeFetch(() => ({ ok: false, status: 401, text: async () => '401 Unauthorized' }))
  const failed = await listGitlabItems({ project: 'g/p', fetchImpl: allDown })
  assert.equal(failed.ok, false)
  assert.equal(failed.status, 401)
  assert.ok(failed.error.includes('401'))
})

test('拉列表：200 但正文不是数组也算那一半失败（网关会把错误包成对象）', async () => {
  const fetchImpl = makeFetch(() => jsonResponse({ message: 'oops' }))
  const out = await listGitlabItems({ project: 'g/p', fetchImpl })
  assert.equal(out.ok, false)
  assert.equal(out.items, undefined, '失败不能回空列表，否则调用方以为「一条都没有」')
  assert.ok(out.error.includes('is not an array'))
})

test('非法 host 直接拒，一个请求都不发', async () => {
  let calls = 0
  const fetchImpl = async () => { calls += 1; return jsonResponse([]) }
  const out = await listGitlabItems({ host: 'https://gitlab.com', project: 'g/p', fetchImpl })
  assert.equal(out.ok, false)
  assert.equal(out.status, 0)
  assert.equal(calls, 0)
  assert.ok(out.error.includes('invalid GitLab host'))
})

// ── 最后一条评论 ────────────────────────────────────────────────────────────

test('最后评论：翻到最后一页取末条，跳过 system note，标出是不是自己', async () => {
  const fetchImpl = userNotesPage({
    1: [note('a'), systemNote(), note('b')],
  })
  const res = await fetchGitlabLastComment({
    host: 'gitlab.com', project: 'g/p', token: 't', item: { number: '7' }, selfLogin: 'b', fetchImpl,
  })
  assert.equal(res.login, 'b', '系统记录不能算成最后评论')
  assert.equal(res.self, true, '自己留的评论要标 self')
  assert.equal(res.at, '2026-12-01T00:00:00Z')
  assert.ok(fetchImpl.calls[0].url.includes('/issues/7/notes?per_page=100&page=1'), fetchImpl.calls[0].url)

  const other = await fetchGitlabLastComment({ project: 'g/p', item: { number: '7' }, selfLogin: 'me', fetchImpl })
  assert.equal(other.self, false)
  assert.equal('ok' in other, false, '默认路径直接返回评论对象，不包 {ok}')
})

test('最后评论：只有系统记录时返回 null（不是「有人评论」）', async () => {
  const fetchImpl = userNotesPage({ 1: [systemNote(), systemNote()] })
  const res = await fetchGitlabLastComment({ project: 'g/p', item: { number: '7' }, fetchImpl })
  assert.equal(res, null)
  const strict = await fetchGitlabLastComment({ project: 'g/p', item: { number: '7' }, fetchImpl, withStatus: true })
  assert.deepEqual(strict, { ok: true, comment: null, truncated: false })
})

test('最后评论：MR 走 merge_requests/{iid}/notes，不是 issues', async () => {
  const fetchImpl = userNotesPage({ 1: [note('a')] })
  await fetchGitlabLastComment({ project: 'g/p', item: { number: '3', pull_request: { url: 'x' } }, fetchImpl })
  assert.ok(fetchImpl.calls[0].url.includes('/merge_requests/3/notes'), fetchImpl.calls[0].url)
})

test('最后评论：缺 number / 项目直接早退；默认路径失败返回 null，严格路径把失败带回来', async () => {
  let calls = 0
  const fetchImpl = async () => { calls += 1; return jsonResponse([]) }
  assert.equal(await fetchGitlabLastComment({ project: 'g/p', item: {}, fetchImpl }), null)
  assert.equal((await fetchGitlabLastComment({ project: 'g/p', item: {}, fetchImpl, withStatus: true })).ok, false)
  assert.equal(calls, 0)

  const denied = async () => ({ ok: false, status: 401, text: async () => '401 Unauthorized' })
  assert.equal(await fetchGitlabLastComment({ project: 'g/p', item: { number: '1' }, fetchImpl: denied }), null)
  assert.deepEqual(
    await fetchGitlabLastComment({ project: 'g/p', item: { number: '1' }, fetchImpl: denied, withStatus: true }),
    { ok: false, status: 401, error: '401 Unauthorized' },
    '严格模式绝不能把请求失败当成「没有新评论」',
  )
})

test('最后评论：5 页满时严格模式多探一页，空页才算恰好 500 条', async () => {
  const fiveFullPages = {}
  for (let page = 1; page <= 5; page += 1) {
    fiveFullPages[page] = Array.from({ length: 100 }, (_, index) => note('u' + page + '_' + index))
  }
  const exactly500 = userNotesPage({ ...fiveFullPages, 6: [] })
  const exact = await fetchGitlabLastComment({ project: 'g/p', item: { number: '1' }, fetchImpl: exactly500, withStatus: true })
  assert.equal(exact.ok, true)
  assert.equal(exact.truncated, false, '第 6 页为空 ⇒ 恰好 500 条，没有截断')
  assert.equal(exact.comment.login, 'u5_99', '取第 5 页最后一条')

  const more = userNotesPage({ ...fiveFullPages, 6: [note('u6_0')] })
  const truncated = await fetchGitlabLastComment({ project: 'g/p', item: { number: '1' }, fetchImpl: more, withStatus: true })
  assert.equal(truncated.truncated, true, '第 6 页非空 ⇒ 真截断')

  const defaultPath = userNotesPage(fiveFullPages)
  const comment = await fetchGitlabLastComment({ project: 'g/p', item: { number: '1' }, fetchImpl: defaultPath })
  assert.equal(defaultPath.calls.length, 5, '默认展示路径不多发第 6 页')
  assert.equal(comment.login, 'u5_99')
})

// ── 评论列表 ────────────────────────────────────────────────────────────────

test('评论列表：按创建时间正序、过滤 system note、user 给 {login}', async () => {
  const fetchImpl = userNotesPage({
    1: [
      { id: 10, body: '第一条', author: { username: 'a' }, created_at: '2026-12-01T00:00:00Z' },
      { id: 11, body: 'added label ~x', system: true, author: { username: 'me' }, created_at: '2026-12-01T01:00:00Z' },
      { id: 12, body: '第二条', author: { username: 'b' }, created_at: '2026-12-01T02:00:00Z' },
    ],
  })
  const out = await fetchGitlabItemComments({ project: 'g/p', number: '7', token: 't', fetchImpl })
  assert.equal(out.ok, true)
  assert.deepEqual(out.comments, [
    { id: 10, body: '第一条', user: { login: 'a' }, created_at: '2026-12-01T00:00:00Z' },
    { id: 12, body: '第二条', user: { login: 'b' }, created_at: '2026-12-01T02:00:00Z' },
  ])
  assert.equal(out.truncated, false)
  assert.ok(fetchImpl.calls[0].url.includes('/issues/7/notes?per_page=100&page=1'), fetchImpl.calls[0].url)
})

test('评论列表：MR 端点、perPage 夹到 100、满 5 页后探第 6 页判截断', async () => {
  const pages = {}
  for (let page = 1; page <= 5; page += 1) pages[page] = [{ id: page, body: 'b' }, { id: page + 10, body: 'b' }]
  pages[6] = [{ id: 99, body: 'one more' }]
  const fetchImpl = userNotesPage(pages)
  const out = await fetchGitlabItemComments({ project: 'g/p', number: '9', kind: 'merge_requests', perPage: 2, fetchImpl })
  assert.equal(out.ok, true)
  assert.equal(out.truncated, true)
  assert.ok(fetchImpl.calls[0].url.includes('/merge_requests/9/notes?per_page=2&page=1'), fetchImpl.calls[0].url)

  const clamped = userNotesPage({ 1: [] })
  await fetchGitlabItemComments({ project: 'g/p', number: '9', perPage: 500, fetchImpl: clamped })
  assert.ok(clamped.calls[0].url.includes('per_page=100'), clamped.calls[0].url)
})

test('评论列表：404 / 正文非数组 / 缺 number 都是明确失败（不是「没有评论」）', async () => {
  const notFound = makeFetch(() => ({ ok: false, status: 404, text: async () => '{"message":"404 Not Found"}' }))
  const missing = await fetchGitlabItemComments({ project: 'g/p', number: '1', fetchImpl: notFound })
  assert.equal(missing.ok, false)
  assert.equal(missing.status, 404)
  assert.equal(missing.comments, undefined)

  const badBody = makeFetch(() => jsonResponse({ message: 'oops' }))
  const bad = await fetchGitlabItemComments({ project: 'g/p', number: '1', fetchImpl: badBody })
  assert.equal(bad.ok, false)
  assert.equal(bad.comments, undefined)

  let calls = 0
  const never = async () => { calls += 1; return jsonResponse([]) }
  for (const badNumber of ['', null, undefined, 0]) {
    const out = await fetchGitlabItemComments({ project: 'g/p', number: badNumber, fetchImpl: never })
    assert.equal(out.ok, false, 'number=' + String(badNumber) + ' 应早退')
  }
  assert.equal(calls, 0)
})

// ── 写端点 ──────────────────────────────────────────────────────────────────

test('发评论：POST 到 notes，issue 与 MR 端点分开', async () => {
  const fetchImpl = makeFetch(() => jsonResponse({ id: 1 }, 201))
  await addGitlabComment({ project: 'g/p', token: 't', number: '5', body: '结论', fetchImpl })
  assert.equal(fetchImpl.calls[0].method, 'POST')
  assert.ok(fetchImpl.calls[0].url.endsWith('/projects/g%2Fp/issues/5/notes'), fetchImpl.calls[0].url)
  assert.deepEqual(JSON.parse(fetchImpl.calls[0].init.body), { body: '结论' })

  await addGitlabComment({ project: 'g/p', number: '5', body: 'x', kind: 'merge_request', fetchImpl })
  assert.ok(fetchImpl.calls[1].url.endsWith('/projects/g%2Fp/merge_requests/5/notes'), fetchImpl.calls[1].url)
})

test('打标签：PUT add_labels，MR 走 merge_requests；标签名原样进 body', async () => {
  const fetchImpl = makeFetch(() => jsonResponse({ iid: 5 }))
  const out = await addGitlabLabel({ project: 'g/p', token: 't', number: '5', label: '主理鱼:已处理', fetchImpl })
  assert.equal(out.ok, true)
  assert.equal(fetchImpl.calls[0].method, 'PUT')
  assert.ok(fetchImpl.calls[0].url.endsWith('/projects/g%2Fp/issues/5'), fetchImpl.calls[0].url)
  assert.deepEqual(JSON.parse(fetchImpl.calls[0].init.body), { add_labels: '主理鱼:已处理' })

  await addGitlabLabel({ project: 'g/p', number: '5', label: 'L', kind: 'merge_request', fetchImpl })
  assert.ok(fetchImpl.calls[1].url.endsWith('/projects/g%2Fp/merge_requests/5'), fetchImpl.calls[1].url)
})

test('读单条：issue / MR 端点分开、按 kind 归一、非对象正文算失败', async () => {
  const fetchImpl = makeFetch((url) => (url.includes('/merge_requests/')
    ? jsonResponse({ iid: 3, title: 'mr', state: 'opened', draft: true, web_url: 'u' })
    : jsonResponse({ iid: 3, title: 'issue', state: 'opened', description: 'b', author: { username: 'a' }, user_notes_count: 1 })))
  const issue = await getGitlabItem({ project: 'g/p', number: '3', token: 't', fetchImpl })
  assert.equal(issue.ok, true)
  assert.equal(issue.item.number, '3')
  assert.equal(issue.item.comments, 1)
  const merge = await getGitlabItem({ project: 'g/p', number: '3', kind: 'merge_request', fetchImpl })
  assert.equal(merge.ok, true)
  assert.ok(merge.item.pull_request)
  assert.equal(merge.item.draft, true)

  const bad = makeFetch(() => jsonResponse([]))
  const badOut = await getGitlabItem({ project: 'g/p', number: '3', fetchImpl: bad })
  assert.equal(badOut.ok, false)
  assert.ok(badOut.error.includes('not an object'))

  const notFound = makeFetch(() => ({ ok: false, status: 404, text: async () => 'not found' }))
  const missing = await getGitlabItem({ project: 'g/p', number: '3', fetchImpl: notFound })
  assert.equal(missing.ok, false)
  assert.equal(missing.status, 404)
})

// ── 标签 ensure ─────────────────────────────────────────────────────────────

test('ensure 标签：已存在只 GET 不 POST；不存在先查后建；409 视为已存在', async () => {
  const exists = makeFetch(() => jsonResponse([{ name: '主理鱼:已处理' }, { name: 'bug' }]))
  assert.deepEqual(
    await ensureGitlabLabel({ project: 'g/p', token: 't', label: '主理鱼:已处理', fetchImpl: exists }),
    { ok: true, created: false, reason: 'already-exists' },
  )
  assert.equal(exists.calls.length, 1, '已存在就不该发 POST')
  assert.ok(exists.calls[0].url.includes('/projects/g%2Fp/labels?per_page=100&page=1'), exists.calls[0].url)

  const missing = makeFetch((url, init) => (String(init.method || 'GET') === 'GET'
    ? jsonResponse([])
    : jsonResponse({ name: 'L' }, 201)))
  assert.deepEqual(
    await ensureGitlabLabel({ project: 'g/p', label: 'L', fetchImpl: missing }),
    { ok: true, created: true, reason: 'created' },
  )
  assert.deepEqual(missing.calls.map((call) => call.method), ['GET', 'POST'])
  assert.deepEqual(JSON.parse(missing.calls[1].init.body), { name: 'L', color: '#ededed' }, 'GitLab 要求颜色带 #（真机 400 过）')

  const conflict = makeFetch((url, init) => (String(init.method || 'GET') === 'GET'
    ? jsonResponse([])
    : { ok: false, status: 409, text: async () => '{"message":"Label already exists"}' }))
  assert.deepEqual(
    await ensureGitlabLabel({ project: 'g/p', label: 'L', fetchImpl: conflict }),
    { ok: true, created: false, reason: 'already-exists' },
    '并发下 409 不能卡住 ack',
  )
})

test('ensure 标签：列标签失败绝不盲发 POST；非法名在本地就拒', async () => {
  let posts = 0
  const denied = makeFetch((url, init) => {
    if (String(init.method || 'GET') !== 'GET') posts += 1
    return { ok: false, status: 403, text: async () => 'forbidden' }
  })
  const out = await ensureGitlabLabel({ project: 'g/p', label: 'L', fetchImpl: denied })
  assert.equal(out.ok, false)
  assert.equal(out.reason, 'list-failed')
  assert.equal(posts, 0, '读不到现有标签时绝不能往别人仓库写')

  const badList = makeFetch(() => jsonResponse({ message: 'oops' }))
  const nonArray = await ensureGitlabLabel({ project: 'g/p', label: 'L', fetchImpl: badList })
  assert.equal(nonArray.reason, 'list-failed')

  let requests = 0
  const never = async () => { requests += 1; return jsonResponse([]) }
  const invalid = await ensureGitlabLabel({ project: 'g/p', label: 'a,b', fetchImpl: never })
  assert.equal(invalid.ok, false)
  assert.equal(invalid.reason, 'invalid-name')
  assert.ok(invalid.suggestion)
  assert.equal(requests, 0, '非法标签名不该发任何请求')
  const empty = await ensureGitlabLabel({ project: 'g/p', label: '  ', fetchImpl: never })
  assert.equal(empty.ok, false)
})

test('ensure 标签：标签多到超过一页时要翻页，别把「已存在」判成不存在', async () => {
  const first = Array.from({ length: 100 }, (_, index) => ({ name: 'label-' + index }))
  const fetchImpl = makeFetch((url) => {
    const page = Number(new URL(url).searchParams.get('page') || '1')
    return jsonResponse(page === 1 ? first : [{ name: '主理鱼:已处理' }])
  })
  const out = await ensureGitlabLabel({ project: 'g/p', label: '主理鱼:已处理', fetchImpl })
  assert.deepEqual(out, { ok: true, created: false, reason: 'already-exists' })
  assert.equal(fetchImpl.calls.length, 2, '第一页满了必须翻第二页')
  assert.equal(fetchImpl.calls.filter((call) => call.method === 'POST').length, 0)
})

// ── 仓库 / 权限 / 标签规则 ──────────────────────────────────────────────────

test('whoami / project：端点正确、项目路径整体编码', async () => {
  const fetchImpl = makeFetch(() => jsonResponse({ username: 'me' }))
  const who = await gitlabWhoami({ host: 'gitlab.example.com', token: 't', fetchImpl })
  assert.equal(who.ok, true)
  assert.ok(fetchImpl.calls[0].url.endsWith('https://gitlab.example.com/api/v4/user'), fetchImpl.calls[0].url)

  await gitlabProject({ host: 'gitlab.example.com', project: 'group/sub/proj', token: 't', fetchImpl })
  assert.ok(fetchImpl.calls[1].url.endsWith('/projects/group%2Fsub%2Fproj'), fetchImpl.calls[1].url)
})

test('repoAccess：developer 30 起可写、guest/reporter 只读、permissions 缺失是 null', () => {
  const developer = mapGitlabRepoAccess('g/p', { permissions: { project_access: { access_level: 30 } }, visibility: 'private' })
  assert.equal(developer.push, true)
  assert.equal(developer.private, true)
  assert.equal(developer.repo, 'g/p')
  assert.match(developer.checkedAt, /^\d{4}-\d{2}-\d{2}T/)

  assert.equal(mapGitlabRepoAccess('g/p', { permissions: { project_access: { access_level: 20 } } }).push, false, 'reporter 只能读')
  assert.equal(mapGitlabRepoAccess('g/p', { permissions: { group_access: { access_level: 40 } } }).push, true, 'group 的 maintainer 也能写')
  assert.equal(mapGitlabRepoAccess('g/p', { permissions: { project_access: null, group_access: null } }).push, false)
  assert.equal(mapGitlabRepoAccess('g/p', {}).push, null, '没有 permissions 是「不知道」，不是「只读」')
  assert.equal(mapGitlabRepoAccess('g/p', { visibility: 'internal' }).private, false)
  assert.equal(mapGitlabRepoAccess('g/p', { issues_access_level: 'disabled' }).hasIssues, false)
  assert.equal(mapGitlabRepoAccess('g/p', { issues_access_level: 'enabled' }).hasIssues, true)
  assert.equal(mapGitlabRepoAccess('g/p', { archived: true }).archived, true)
  assert.equal(mapGitlabRepoAccess('g/p', { forked_from_project: { path_with_namespace: 'up/r' } }).fork, true)
  assert.equal(mapGitlabRepoAccess('g/p', { forked_from_project: { path_with_namespace: 'up/r' } }).parent, 'up/r')
})

test('标签名规则：半角冒号合法，逗号/分号/换行不合法，1–100 字符', () => {
  assert.equal(isValidGitlabLabel('主理鱼:已处理'), true, 'GitLab 允许半角冒号（与 Gitee 相反）')
  assert.equal(isValidGitlabLabel('a'), true)
  assert.equal(isValidGitlabLabel('a'.repeat(100)), true)
  assert.equal(isValidGitlabLabel('a'.repeat(101)), false)
  assert.equal(isValidGitlabLabel(''), false)
  assert.equal(isValidGitlabLabel('   '), false)
  assert.equal(isValidGitlabLabel('a,b'), false, 'add_labels 是逗号分隔列表，逗号会被拆成两个标签')
  assert.equal(isValidGitlabLabel('a;b'), false)
  assert.equal(isValidGitlabLabel('a\nb'), false)
  assert.equal(isValidGitlabLabel('a\rb'), false)
  assert.equal(isValidGitlabLabel(undefined), false)

  assert.equal(suggestGitlabLabel('a,b;c'), 'a-b-c')
  assert.equal(suggestGitlabLabel(''), DEFAULT_ACK_LABEL_GITLAB)
  assert.equal(isValidGitlabLabel(DEFAULT_ACK_LABEL_GITLAB), true, '默认 ack 标签本身必须合法')
  assert.equal(DEFAULT_ACK_LABEL_GITLAB, '主理鱼:已处理')
  assert.equal(GITLAB_DEFAULT_HOST, 'gitlab.com')
})

test('doctor 用标签列表：分页聚合 + 逐字比较', async () => {
  const first = Array.from({ length: 100 }, (_, index) => ({ name: 'l' + index }))
  const fetchImpl = makeFetch((url) => {
    const page = Number(new URL(url).searchParams.get('page') || '1')
    return jsonResponse(page === 1 ? first : [{ name: '主理鱼:已处理' }])
  })
  const res = await gitlabLabels({ project: 'g/p', token: 't', fetchImpl })
  assert.equal(res.ok, true)
  assert.equal(res.data.length, 101, '超过一页的标签也要聚合回来')
  assert.equal(gitlabHasLabel(res.data, '主理鱼:已处理'), true)
  assert.equal(gitlabHasLabel(res.data, '主理鱼-已处理'), false, '逐字比较，不做模糊匹配')
  assert.equal(gitlabHasLabel(null, 'x'), false, '拿不到列表时不能崩')
  assert.equal(gitlabHasLabel(res.data, ''), false)
})

// ── 失败面：脱敏 / 网络异常 / 超时信号 ──────────────────────────────────────

test('错误文本先脱敏：GitLab 回显的 PRIVATE-TOKEN 不能带回模型', async () => {
  const token = 'glpat-abcdefghij1234567890'
  const fetchImpl = makeFetch(() => ({
    ok: false,
    status: 401,
    text: async () => '{"message":"401 Unauthorized","echo":"PRIVATE-TOKEN: ' + token + '"}',
  }))
  const out = await listGitlabItems({ project: 'g/p', token, fetchImpl })
  assert.equal(out.ok, false)
  assert.equal(String(out.error).includes(token), false, '凭证不能出现在错误里')
  assert.ok(String(out.error).includes('***'))
})

test('网络抛错 / 假 fetch 抛错都变成结构化失败，接口永不 throw', async () => {
  const boom = async () => { throw new Error('socket hang up') }
  const out = await listGitlabItems({ project: 'g/p', fetchImpl: boom })
  assert.equal(out.ok, false)
  assert.equal(out.status, 0)
  assert.ok(out.error.includes('socket hang up'))
  const comment = await fetchGitlabLastComment({ project: 'g/p', item: { number: '1' }, fetchImpl: boom, withStatus: true })
  assert.equal(comment.ok, false)
})

// ── provider 针脚 ───────────────────────────────────────────────────────────

test('createGitlabProvider：针脚齐全、通过一致性套件、默认 host 是 gitlab.com', async () => {
  const fetchImpl = makeFetch(() => jsonResponse([]))
  const provider = createGitlabProvider({ token: 't', fetchImpl })
  assert.equal(provider.name, 'gitlab')
  assert.deepEqual(provider.capabilities(), ['issues', 'comments', 'ack'])
  const checks = await runProviderConformance(provider)
  assert.equal(checks.length >= 5, true)
  assert.equal(checks.every((check) => check.ok), true, JSON.stringify(checks))

  const out = await provider.list({ repo: 'group/sub/proj', perPage: 5, since: '2026-12-01T00:00:00Z' })
  assert.equal(out.ok, true)
  const listCalls = fetchImpl.calls.slice(-2)
  for (const call of listCalls) {
    assert.ok(call.url.startsWith('https://gitlab.com/api/v4/projects/group%2Fsub%2Fproj/'), call.url)
    assert.ok(call.url.includes('updated_after='), call.url)
  }
})

test('createGitlabProvider：host 固顶到 provider（自建实例不会打到 gitlab.com）', async () => {
  const fetchImpl = makeFetch(() => jsonResponse([]))
  const provider = createGitlabProvider({ host: 'gitlab.example.com:8443', token: 't', fetchImpl })
  await provider.list({ repo: 'g/p' })
  assert.ok(fetchImpl.calls.every((call) => call.url.startsWith('https://gitlab.example.com:8443/api/v4/')), JSON.stringify(fetchImpl.calls.map((call) => call.url)))
  assert.ok(fetchImpl.calls.every((call) => call.init.headers['PRIVATE-TOKEN'] === 't'))
})

test('createGitlabProvider：listComments 走 withStatus 包装并标 self', async () => {
  const fetchImpl = userNotesPage({ 1: [note('me')] })
  const provider = createGitlabProvider({ token: 't', fetchImpl })
  const out = await provider.listComments({ repo: 'g/p', item: { number: '7', pull_request: { url: 'x' } }, selfLogin: 'me' })
  assert.equal(out.ok, true)
  assert.equal(out.comment.login, 'me')
  assert.equal(out.comment.self, true)
  assert.equal(out.truncated, false)
  assert.ok(fetchImpl.calls[0].url.includes('/merge_requests/7/notes'), fetchImpl.calls[0].url)
})

test('createGitlabProvider：acknowledge 顺序 ensure→label→comment→readback，返回 post-cursor', async () => {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const method = String(init.method || 'GET').toUpperCase()
    calls.push({ url, method, body: init.body })
    if (method === 'GET' && url.includes('/labels?')) return jsonResponse([])
    if (method === 'POST' && url.endsWith('/labels')) return jsonResponse({ name: 'L' }, 201)
    if (method === 'PUT' && url.endsWith('/projects/g%2Fp/issues/3')) return jsonResponse({ iid: 3 })
    if (method === 'POST' && url.endsWith('/projects/g%2Fp/issues/3/notes')) return jsonResponse({ id: 9 }, 201)
    if (method === 'GET' && url.endsWith('/projects/g%2Fp/issues/3')) {
      return jsonResponse({ iid: 3, title: 'x', description: 'b', state: 'opened', labels: [{ name: 'L' }], user_notes_count: 1, updated_at: '2026-12-01T00:00:00Z' })
    }
    return jsonResponse({})
  }
  const provider = createGitlabProvider({ host: 'gitlab.example.com', token: 't', fetchImpl })
  const out = await provider.acknowledge({ repo: 'g/p', number: '3', label: 'L', note: '已处理' })
  assert.equal(out.ok, true)
  assert.equal(typeof out.cursor, 'string')
  assert.equal(out.cursor.length > 0, true)
  assert.equal(out.labelCreated, true)
  assert.deepEqual(calls.map((call) => call.method), ['GET', 'POST', 'PUT', 'POST', 'GET'])
  assert.deepEqual(JSON.parse(calls[2].body), { add_labels: 'L' })
  assert.deepEqual(JSON.parse(calls[3].body), { body: '已处理' })
  assert.ok(calls.every((call) => call.url.startsWith('https://gitlab.example.com/api/v4/')), 'host 必须来自 provider')
})

test('createGitlabProvider：acknowledge 失败时阶段名精确（ensure-label/label/comment/readback）', async () => {
  const makeProvider = (handler) => createGitlabProvider({ token: 't', fetchImpl: handler })

  const ensureFailed = makeProvider(makeFetch(() => ({ ok: false, status: 403, text: async () => 'forbidden' })))
  const ensureOut = await ensureFailed.acknowledge({ repo: 'g/p', number: '3', label: 'L' })
  assert.equal(ensureOut.ok, false)
  assert.equal(ensureOut.stage, 'ensure-label')

  const labelFailed = makeProvider(makeFetch((url, init) => {
    if (String(init.method || 'GET') === 'GET' && url.includes('/labels?')) return jsonResponse([])
    if (String(init.method) === 'POST' && url.endsWith('/labels')) return jsonResponse({ name: 'L' }, 201)
    return { ok: false, status: 401, text: async () => '401' }
  }))
  const labelOut = await labelFailed.acknowledge({ repo: 'g/p', number: '3', label: 'L' })
  assert.equal(labelOut.ok, false)
  assert.equal(labelOut.stage, 'label')

  const commentFailed = makeProvider(makeFetch((url, init) => {
    const method = String(init.method || 'GET').toUpperCase()
    if (method === 'GET' && url.includes('/labels?')) return jsonResponse([])
    if (method === 'POST' && url.endsWith('/labels')) return jsonResponse({ name: 'L' }, 201)
    if (method === 'PUT') return jsonResponse({ iid: 3 })
    return { ok: false, status: 500, text: async () => 'boom' }
  }))
  const commentOut = await commentFailed.acknowledge({ repo: 'g/p', number: '3', label: 'L', note: 'x' })
  assert.equal(commentOut.ok, false)
  assert.equal(commentOut.stage, 'comment')

  const readbackFailed = makeProvider(makeFetch((url, init) => {
    const method = String(init.method || 'GET').toUpperCase()
    if (method === 'GET' && url.includes('/labels?')) return jsonResponse([])
    if (method === 'POST' && url.endsWith('/labels')) return jsonResponse({ name: 'L' }, 201)
    if (method === 'PUT') return jsonResponse({ iid: 3 })
    return { ok: false, status: 500, text: async () => 'boom' }
  }))
  const readbackOut = await readbackFailed.acknowledge({ repo: 'g/p', number: '3', label: 'L' })
  assert.equal(readbackOut.ok, false)
  assert.equal(readbackOut.stage, 'readback')
})

test('createGitlabProvider：MR 的 ack 全部走 merge_requests 端点', async () => {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const method = String(init.method || 'GET').toUpperCase()
    calls.push({ url, method })
    if (method === 'GET' && url.includes('/labels?')) return jsonResponse([])
    if (method === 'POST' && url.endsWith('/labels')) return jsonResponse({ name: 'L' }, 201)
    if (method === 'PUT') return jsonResponse({ iid: 3, draft: true })
    return jsonResponse({ iid: 3, title: 'mr', state: 'opened', draft: true, labels: [{ name: 'L' }], web_url: 'u' })
  }
  const provider = createGitlabProvider({ token: 't', fetchImpl })
  const out = await provider.acknowledge({ repo: 'g/p', number: '3', label: 'L', kind: 'merge_request' })
  assert.equal(out.ok, true)
  assert.ok(calls.some((call) => call.method === 'PUT' && call.url.endsWith('/projects/g%2Fp/merge_requests/3')), JSON.stringify(calls))
  assert.ok(calls.some((call) => call.method === 'GET' && call.url.endsWith('/projects/g%2Fp/merge_requests/3')), JSON.stringify(calls))
})

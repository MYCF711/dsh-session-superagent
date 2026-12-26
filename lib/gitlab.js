/**
 * GitLab 适配层 —— 让「守」覆盖 GitLab（含自建实例），不再只能盯 GitHub / Gitee。
 *
 * 为什么要单独一层：GitLab 有自己的 REST v4（`/api/v4`），认证头是 `PRIVATE-TOKEN`，
 * 条目形状与 GitHub / Gitee 都不一样，照抄哪一家都会静默出错：
 *   - 编号：issue / MR 的**项目内**编号是 `iid`（全局 `id` 不能拼进 URL —— 拼了就是 404）；
 *   - 仓库：full path 可以嵌套（`group/sub/project`），进 URL 必须整体 `encodeURIComponent`，
 *     否则 `/` 会被当成路径分隔符，请求落到别的端点；
 *   - 字段名：作者是 `author.username`（不是 `user.login`），网页地址是 `web_url`（不是 `html_url`），
 *     正文是 `description`（不是 `body`）。这三处读错都不报错 —— `user.login` 恒空会让
 *     「自己留的评论」判不出来（自唤醒死循环），`body` 恒空会让去重指纹永远相同；
 *   - 评论：notes 里混着 `system: true` 的「added label ~x」系统记录，**必须过滤**，
 *     否则自己刚打的 ack 标签会被算成「有人评论」，每轮都重新叫醒自己；
 *   - 标签：GitLab 用 `PUT /issues/:iid { add_labels }` 追加，端点不存在「打标签」的独立 POST；
 *     标签名允许半角冒号（与 Gitee 相反）。
 *
 * 设计原则与 gitee.js 一致：
 *   1. 纯转换在这里做完，下游（轮询 / 筛选 / 唤醒 / ack）完全不用知道是哪家；
 *   2. 网络失败只返回结构化错误 `{ ok:false, status, error }`，**从不抛**；
 *   3. token 只出现在请求头里；错误正文先过 `redact()` 再返回，绝不把凭证带回模型。
 */
import { redact } from './redact.js'

export const GITLAB_DEFAULT_HOST = 'gitlab.com'

/** GitLab 的标签名允许半角冒号（与 Gitee 相反），所以默认 ack 标签可以沿用 GitHub 那种写法。 */
export const DEFAULT_ACK_LABEL_GITLAB = '主理鱼:已处理'

/**
 * host 基础检查：只接受 `host` 或 `host:port`，不带协议、路径、空白或查询串。
 *
 * 自建 GitLab 常见 `gitlab.example.com:8443`，所以端口必须允许；
 * 但 `https://…` / 带 `/` 的写法必须在入口就拒掉 —— 否则拼出来的 URL 形如
 * `https://https://x/api/v4/...`，fetch 只会给一个莫名其妙的 network 错误。
 */
export function isGitlabHost(host) {
  const value = String(host || '').trim()
  if (!value || value.length > 253) return false
  // 先一次性挡掉所有「不是主机名」的字符：协议、路径、查询、空白、用户信息
  if (/[\s/\\?#@]/.test(value)) return false
  if (value.includes('://')) return false
  const matched = /^([A-Za-z0-9.-]+)(?::(\d{1,5}))?$/.exec(value)
  if (!matched) return false
  const name = matched[1]
  // 不能以 . - 开头/结尾，也不能有连续点
  if (!/^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(name)) return false
  if (name.includes('..')) return false
  if (matched[2] !== undefined) {
    const port = Number(matched[2])
    if (!(port >= 1 && port <= 65535)) return false
  }
  return true
}

/** 统一 host：去空白、转小写（数据层约定 host 一律小写），缺省回落到 gitlab.com。 */
function normalizeHost(host) {
  const value = String(host || '').trim()
  return value ? value.toLowerCase() : GITLAB_DEFAULT_HOST
}

/** 目标协议：只认 http / https，其余一律回落 https（内网 GitLab 常只有 http 80 通）。 */
export function normalizeGitlabScheme(scheme) {
  return String(scheme || '').trim().toLowerCase() === 'http' ? 'http' : 'https'
}

function apiBase(host, scheme) {
  const value = normalizeHost(host)
  if (!isGitlabHost(value)) return null
  return normalizeGitlabScheme(scheme) + '://' + value + '/api/v4'
}

/** 项目 full path → URL 段。`group/sub/proj` 必须整体编码成 `group%2Fsub%2Fproj`。 */
function encodeProject(project) {
  const value = String(project || '').trim()
  return value ? encodeURIComponent(value) : ''
}

/** 条目类端点段：issue 与 MR 分属不同端点。 */
function itemSegment(kind) {
  const value = String(kind || '').toLowerCase()
  return value === 'merge_request' || value === 'merge_requests' || value === 'pull' || value === 'pulls' || value === 'mr'
    ? 'merge_requests'
    : 'issues'
}

/** 归一化用的 kind：只有两种，避免把 'pull' / 'pulls' 这种别名漏到下游。 */
function itemKind(kind) {
  return itemSegment(kind) === 'merge_requests' ? 'merge_request' : 'issue'
}

function isMergeKind(kind) {
  return itemSegment(kind) === 'merge_requests'
}

/** 兼容：调用方可能传 number 数字、字符串或缺失；缺失一律给空串（不发请求）。 */
function idOf(number) {
  if (number === null || number === undefined) return ''
  const value = String(number)
  return value === '0' ? '' : value // 0 在这两个项目里都不是合法 iid，直接当缺参
}

/**
 * GitLab 的 state → 内部沿用的 GitHub 口径。
 *
 * GitLab 的 issue 只有 `opened` / `closed` / `locked`，MR 多一个 `merged`。
 * `locked` 是「锁讨论」不是「关闭」—— 换算成 open，否则被锁的 issue 会永远消失。
 */
export function normalizeGitlabState(raw) {
  const state = String(raw || '').toLowerCase()
  if (state === 'closed' || state === 'merged') return 'closed'
  return 'open'
}

/** GitLab 的 user/author → 登录名（GitLab 用 username；login 仅作兜底）。 */
function loginOf(user) {
  if (!user) return ''
  if (typeof user === 'string') return user
  return String(user.username || user.login || '')
}

/** 草稿标题：GitLab 历史用 `WIP:`，现在用 `Draft:`，全角冒号也认（中文输入法常见）。 */
function hasDraftTitle(title) {
  return /^\s*(?:draft|wip)\s*[:：]/i.test(String(title || ''))
}

/** system note 是「added label ~x」这类自动记录，不是人话，任何计数/展示都要剔掉。 */
function isSystemNote(note) {
  return Boolean(note) && note.system === true
}

/** 评论作者形状：下游只看 `login`，与 Gitee 的 `comment.user.login` 保持同形。 */
function commentUser(raw) {
  const login = loginOf(raw && raw.author) || loginOf(raw && raw.user)
  return login ? { login } : null
}

/**
 * GitLab 条目 → 内部统一形状。
 *
 * `number` 必须是 `iid`：GitLab 的 `id` 是全局的，拿它做 ack / 去重就是全错。
 * 没有 iid 的脏数据给空串（由列表层过滤），**绝不**回落到 `id`。
 */
export function normalizeGitlabItem(raw, { kind = 'issue' } = {}) {
  const item = raw || {}
  const iid = item.iid === null || item.iid === undefined || item.iid === '' ? '' : String(item.iid)
  const title = String(item.title || '')
  const labels = Array.isArray(item.labels)
    ? item.labels.map((label) => (typeof label === 'string' ? { name: label } : { name: label && label.name })).filter((label) => label.name)
    : []
  const assigneeList = Array.isArray(item.assignees)
    ? item.assignees.map((user) => ({ login: loginOf(user) })).filter((user) => user.login)
    : (item.assignee ? [{ login: loginOf(item.assignee) }].filter((user) => user.login) : [])
  // MR 判定：调用方明确说了是 MR，或响应里带 MR 专属字段（pull_request / draft / work_in_progress）。
  // 这样即使列表端点传错 kind，也不会把 MR 当成 issue 丢掉 pull_request 标记。
  //
  // ⚠ 标题里的 `Draft:` / `WIP:` 只是 MR 的**约定**，普通 issue 也常这么起名（「WIP: 重构登录」）。
  // 拿它判「这是不是 MR」会把 issue 送到 `/merge_requests/:iid/notes`（404，最后一条评论信息全丢），
  // 还会被默认的 `skipDrafts` 当成草稿 PR 静默过滤掉 —— 那条 issue 永远不唤醒。
  // 所以 isMerge 只看调用方给的 kind 与 MR 专属字段；draft 才用标题补充。
  const draftByTitle = hasDraftTitle(title)
  const isMerge = itemKind(kind) === 'merge_request'
    || Boolean(item.pull_request)
    || item.draft === true
    || item.work_in_progress === true
  const state = normalizeGitlabState(item.state)
  const out = {
    // ⚠️ iid 是项目内编号，不是全局 id
    number: iid,
    title,
    // GitLab 的正文叫 description；只认 body 的话去重指纹里正文永远是空
    body: String(item.description !== null && item.description !== undefined ? item.description : (item.body || '')),
    state,
    // GitLab 没有 state_reason，「重新打开」由 lib/watch.js 按上一轮状态推导
    state_reason: item.state_reason === 'reopened' ? 'reopened' : null,
    user: { login: loginOf(item.author) || loginOf(item.user) || loginOf(item.assignee) || '?' },
    assignees: assigneeList,
    labels,
    // GitLab 的网页地址叫 web_url
    html_url: String(item.html_url || item.web_url || ''),
    created_at: item.created_at || null,
    updated_at: item.updated_at || null,
  }
  // user_notes_count 只算用户评论（系统记录不计），正好就是下游要的数。
  // 没有这个字段时不要硬塞 0：「未知」和「零条评论」在游标语义里不是一回事。
  if (item.user_notes_count !== undefined && item.user_notes_count !== null) {
    out.comments = Number(item.user_notes_count) || 0
  } else if (item.comments !== undefined && item.comments !== null) {
    out.comments = Number(item.comments) || 0
  }
  if (isMerge) {
    out.pull_request = { url: out.html_url }
    out.draft = Boolean(item.draft === true || item.work_in_progress === true || draftByTitle)
  }
  return out
}

/** issue 与 MR 两个端点合并后按 updated_at 倒序（与 Gitee 同规则）。 */
export function normalizeGitlabList(issues, merges) {
  const list = []
  // 200 但正文不是数组时不能抛（本文件「从不抛」约定）
  for (const raw of (Array.isArray(issues) ? issues : [])) list.push(normalizeGitlabItem(raw, { kind: 'issue' }))
  for (const raw of (Array.isArray(merges) ? merges : [])) list.push(normalizeGitlabItem(raw, { kind: 'merge_request' }))
  // 没有 iid 的条目拼不出 ack/评论端点，去掉比留一条 number='' 的脏数据安全
  return list
    .filter((item) => item.number !== '')
    .sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')))
}

/**
 * 统一请求：成功给 `{ok:true, data}`，失败给 `{ok:false, status, error}`，从不抛。
 *
 * 每次请求都挂 AbortController（20s）：GitLab 自建实例网关卡死时，
 * 没有超时的 fetch 会把一轮轮询永远吊住，后续所有仓库一起停摆。
 */
async function request(host, path, { token = '', method = 'GET', body = null, fetchImpl = globalThis.fetch, timeoutMs = 20000, scheme = 'https' } = {}) {
  const base = apiBase(host, scheme)
  if (!base) return { ok: false, status: 0, error: 'invalid GitLab host' }
  const url = base + path
  const init = {
    method,
    headers: {
      accept: 'application/json',
      // GitLab 的认证头是 PRIVATE-TOKEN（不是 Bearer、不是 Gitee 的 authorization: token）
      ...(token ? { 'PRIVATE-TOKEN': String(token) } : {}),
      ...(body ? { 'content-type': 'application/json; charset=utf-8' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }
  const controller = typeof AbortController === 'function' ? new AbortController() : null
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null
  if (controller) init.signal = controller.signal
  try {
    const res = await fetchImpl(url, init)
    const text = await res.text()
    if (!res.ok) {
      // 401/403 token 问题、404 无权或不存在、409 已存在、429 限流 —— 状态码原样带回去给调用方分类；
      // 正文可能回显请求头，先脱敏。
      return { ok: false, status: res.status, error: redact(String(text || '')).slice(0, 240) }
    }
    let data = null
    try { data = text ? JSON.parse(text) : null } catch { return { ok: false, status: res.status, error: 'non-json body' } }
    return { ok: true, status: res.status, data }
  } catch (error) {
    // 网络错误 / 超时（AbortError）/ 假 fetch：都变成结构化失败，绝不冒泡
    return { ok: false, status: 0, error: redact(String((error && error.message) || error)).slice(0, 200) }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** 列表端点结果归一：非数组（网关把错误包成对象还回 200）按失败算，不能当成「没有条目」。 */
function listOutcome(res, label) {
  if (!res.ok) return { ok: false, status: res.status, error: res.error || 'request failed' }
  if (!Array.isArray(res.data)) return { ok: false, status: res.status, error: label + ' list is not an array' }
  return { ok: true, list: res.data }
}

/**
 * 拉一页 issue + MR。`since` 走 GitLab 的 `updated_after`（缺 token 时公开项目也能读）。
 *
 * 两个端点分属不同路径，GitLab 没有「一次取全」的 REST；一半成功时用 `partial`
 * 说清缺的是哪一半 —— 否则客户会以为「MR 一条都没有」。
 */
export async function listGitlabItems({ host = GITLAB_DEFAULT_HOST, project, token = '', perPage = 20, since = '', fetchImpl, scheme = 'https' } = {}) {
  const projectId = encodeProject(project)
  if (!projectId) return { ok: false, status: 0, error: 'project is required' }
  const size = Math.max(1, Math.min(100, Number(perPage) || 20))
  const sinceQ = since ? '&updated_after=' + encodeURIComponent(String(since)) : ''
  const query = 'state=all&order_by=updated_at&sort=desc&per_page=' + size + sinceQ
  const [issues, merges] = await Promise.all([
    request(host, `/projects/${projectId}/issues?${query}`, { token, fetchImpl, scheme }),
    request(host, `/projects/${projectId}/merge_requests?${query}`, { token, fetchImpl, scheme }),
  ])
  const issueOut = listOutcome(issues, 'issues')
  const mergeOut = listOutcome(merges, 'merge_requests')
  if (!issueOut.ok && !mergeOut.ok) {
    return { ok: false, status: issueOut.status || mergeOut.status, error: issueOut.error || mergeOut.error }
  }
  // 只取一页时超出的部分会静默消失，而水位还会推进过去 —— 如实告诉调用方「满了，可能被截断」
  const truncated = [issueOut, mergeOut].some((out) => out.ok && out.list.length >= size)
  return {
    ok: true,
    items: normalizeGitlabList(
      issueOut.ok ? issueOut.list : [],
      mergeOut.ok ? mergeOut.list : [],
    ),
    // 与 Gitee 同口径（'pulls'）：生产侧按这个值挑文案，值域不一致就会说错是哪一半。
    partial: !issueOut.ok ? 'issues' : (!mergeOut.ok ? 'pulls' : null),
    truncated,
  }
}

/**
 * 某条 issue/MR 的最后一条**用户**评论（谁、什么时候）——唤醒消息用它回答「现在有人在等吗」。
 *
 * notes 按创建时间正序返回，所以翻到最后一页取末条；系统记录（system === true）跳过 ——
 * 自己打 ack 标签产生的「added label」note 不能算成有人评论，否则每轮都自己叫醒自己。
 * 默认路径（withStatus=false）失败就静默省略；严格路径把失败与「真的没有评论」分开，
 * 绝不能把网络失败当成「没有新评论」而推进水位。
 */
export async function fetchGitlabLastComment({ host = GITLAB_DEFAULT_HOST, project, token = '', item, selfLogin = '', fetchImpl, withStatus = false, scheme = 'https' } = {}) {
  const number = idOf(item && item.number)
  if (!number) return withStatus ? { ok: false, status: 0, error: 'number is required' } : null
  const projectId = encodeProject(project)
  if (!projectId) return withStatus ? { ok: false, status: 0, error: 'project is required' } : null
  const kind = item && (item.pull_request || isMergeKind(item.kind)) ? 'merge_requests' : 'issues'
  const path = `/projects/${projectId}/${kind}/${encodeURIComponent(number)}/notes`
  let last = null
  let truncated = false
  for (let page = 1; page <= 5; page += 1) {
    const res = await request(host, `${path}?per_page=100&page=${page}`, { token, fetchImpl, scheme })
    if (!res.ok || !Array.isArray(res.data)) {
      if (withStatus) return { ok: false, status: res.status, error: res.error || '评论列表不是数组' }
      break
    }
    if (res.data.length === 0) break
    for (const raw of res.data) {
      if (!isSystemNote(raw)) last = raw
    }
    if (res.data.length < 100) break
    // 第 5 页仍满：仅严格模式多查第 6 页。空页证明恰好 500 条；非空才是真的截断。
    // 默认展示路径不多发请求，继续保持原来的 5 页上限与失败静默语义。
    if (page === 5) {
      truncated = true
      if (withStatus) {
        const next = await request(host, `${path}?per_page=100&page=6`, { token, fetchImpl, scheme })
        if (!next.ok || !Array.isArray(next.data)) return { ok: false, status: next.status, error: next.error || '评论列表不是数组' }
        truncated = next.data.length > 0
      }
    }
  }
  if (!last) return withStatus ? { ok: true, comment: null, truncated } : null
  const login = loginOf(last.author) || loginOf(last.user)
  const comment = {
    login,
    at: last.created_at || null,
    // 自己留的评论不算「有人在等」——和 GitHub / Gitee 保持同一口径
    self: Boolean(selfLogin) && login === selfLogin,
  }
  return withStatus ? { ok: true, comment, truncated } : comment
}

/**
 * 回写处理结论 / outbox 去重用的完整评论列表。
 *
 * 与 Gitee 一致：5 页封顶，满页时严格探测第 6 页判断 `truncated`。
 * **系统记录必须过滤** —— 它们没有正文语义，混进来会让「评论条数 / 去重」对不上。
 */
export async function fetchGitlabItemComments({ host = GITLAB_DEFAULT_HOST, project, token = '', number, kind = 'issue', perPage = 100, fetchImpl, scheme = 'https' } = {}) {
  const id = idOf(number)
  if (!id) return { ok: false, status: 0, error: 'number is required' }
  const projectId = encodeProject(project)
  if (!projectId) return { ok: false, status: 0, error: 'project is required' }
  const size = Math.max(1, Math.min(100, Number(perPage) || 100))
  const path = `/projects/${projectId}/${itemSegment(kind)}/${encodeURIComponent(id)}/notes`
  const comments = []
  let truncated = false
  for (let page = 1; page <= 5; page += 1) {
    const res = await request(host, `${path}?per_page=${size}&page=${page}`, { token, fetchImpl, scheme })
    if (!res.ok) return { ok: false, status: res.status, error: res.error }
    if (!Array.isArray(res.data)) return { ok: false, status: res.status, error: '评论列表不是数组' }
    for (const raw of res.data) {
      if (isSystemNote(raw)) continue
      comments.push({
        id: raw && raw.id,
        body: String(raw && raw.body !== undefined && raw.body !== null ? raw.body : ''),
        user: commentUser(raw),
        created_at: (raw && raw.created_at) || null,
      })
    }
    // 用**原始页长度**判断是否到底：系统记录被过滤后长度会变短，不能拿过滤后的比
    if (res.data.length < size) return { ok: true, comments, truncated: false }
    if (page === 5) {
      const next = await request(host, `${path}?per_page=${size}&page=6`, { token, fetchImpl, scheme })
      if (!next.ok || !Array.isArray(next.data)) return { ok: false, status: next.status, error: next.error || '评论列表不是数组' }
      truncated = next.data.length > 0
    }
  }
  return { ok: true, comments, truncated }
}

/** 发一条评论（ack 的可选 Delivery / outbox）。issue 与 MR 端点不同，调用方必须给 kind。 */
export async function addGitlabComment({ host = GITLAB_DEFAULT_HOST, project, token = '', number, body, kind = 'issue', fetchImpl, scheme = 'https' } = {}) {
  const id = idOf(number)
  if (!id) return { ok: false, status: 0, error: 'number is required' }
  const projectId = encodeProject(project)
  if (!projectId) return { ok: false, status: 0, error: 'project is required' }
  return request(
    host,
    `/projects/${projectId}/${itemSegment(kind)}/${encodeURIComponent(id)}/notes`,
    { token, method: 'POST', body: { body: String(body || '') }, fetchImpl, scheme },
  )
}

/** 读单个 issue/MR（写后重读，供 ack 返回真实 post-cursor）。 */
export async function getGitlabItem({ host = GITLAB_DEFAULT_HOST, project, number, token = '', kind = 'issue', fetchImpl, scheme = 'https' } = {}) {
  const id = idOf(number)
  if (!id) return { ok: false, status: 0, error: 'number is required' }
  const projectId = encodeProject(project)
  if (!projectId) return { ok: false, status: 0, error: 'project is required' }
  const res = await request(host, `/projects/${projectId}/${itemSegment(kind)}/${encodeURIComponent(id)}`, { token, fetchImpl, scheme })
  if (!res.ok) return { ok: false, status: res.status, error: res.error }
  // 200 但不是对象：不能当成「读到了但全是空」，否则 ack 会拿一个空指纹推进水位
  if (!res.data || typeof res.data !== 'object' || Array.isArray(res.data)) {
    return { ok: false, status: res.status, error: 'issue is not an object' }
  }
  return { ok: true, item: normalizeGitlabItem(res.data, { kind: itemKind(kind) }) }
}

/**
 * 确保 ack 标签存在（GitLab 打标签时**不会**自动建标签）。
 *
 * 先 GET 再 POST 两条硬理由：
 *   1. 「已存在」的 POST 在 GitLab 上回 409，客户看到的是失败；
 *   2. 列标签失败时**不许盲发 POST** —— 这是唯一会往「别人仓库」写的路径，
 *      读不到现有标签就去建，等于在别人仓库里造重复标签。
 */
export async function ensureGitlabLabel({ host = GITLAB_DEFAULT_HOST, project, token = '', label, color = '#ededed', fetchImpl, scheme = 'https' } = {}) {
  const name = String(label || '').trim()
  // GitLab 要求颜色是 6 位 hex 且**带 `#`**（或 CSS 颜色名）。Gitee 那边是不带 `#` 的写法，
  // 照抄过来会 400 `must be a valid color code` —— 真机联调时就是这么被拦下的。
  const colorCode = (() => {
    const value = String(color || '').trim()
    if (!value) return '#ededed'
    if (/^#[0-9a-fA-F]{6}$/.test(value)) return value
    if (/^[0-9a-fA-F]{6}$/.test(value)) return '#' + value
    return '#ededed'
  })()
  if (!name) return { ok: false, reason: 'invalid-name', error: 'label is required' }
  // 先按 GitLab 规则校验：`add_labels` 是逗号分隔列表，名字里带逗号会被拆成两个标签
  if (!isValidGitlabLabel(name)) {
    return {
      ok: false,
      reason: 'invalid-name',
      error: 'GitLab 标签名需 1–100 字符，且不能包含逗号（add_labels 是逗号分隔列表）、分号或换行',
      suggestion: suggestGitlabLabel(name),
    }
  }
  const projectId = encodeProject(project)
  if (!projectId) return { ok: false, status: 0, error: 'project is required' }
  // 标签多了以后默认页（20 条）会把「已存在」判成不存在，翻到没有为止（最多 5 页 = 500 个）
  let listed = { ok: true, data: [] }
  for (let page = 1; page <= 5; page += 1) {
    const res = await request(host, `/projects/${projectId}/labels?per_page=100&page=${page}`, { token, fetchImpl, scheme })
    if (!res.ok) { listed = res; break }
    if (!Array.isArray(res.data)) { listed = { ok: false, status: res.status, error: '标签列表不是数组' }; break }
    listed.data = (listed.data || []).concat(res.data)
    if (res.data.length < 100) break
  }
  if (!listed.ok) {
    return {
      ok: false,
      reason: 'list-failed',
      status: listed.status,
      error: '查不到现有标签（HTTP ' + (listed.status || '?') + '）：' + String(listed.error || '').slice(0, 120),
    }
  }
  if (gitlabHasLabel(listed.data, name)) return { ok: true, created: false, reason: 'already-exists' }
  const created = await request(host, `/projects/${projectId}/labels`, { token, method: 'POST', body: { name, color: colorCode }, fetchImpl, scheme })
  if (created.ok) return { ok: true, created: true, reason: 'created' }
  // 并发下另一个请求可能刚好建好：409 / already exists 视为成功，别让 ack 卡在 ensure-label
  if (created.status === 409 || /already exists|已存在/i.test(String(created.error || ''))) {
    return { ok: true, created: false, reason: 'already-exists' }
  }
  return { ok: false, status: created.status, error: created.error, reason: 'create-failed' }
}

/**
 * 给 issue/MR 追加标签（ack 用）。
 *
 * GitLab 用 `PUT /projects/:id/{issues|merge_requests}/:iid` + `add_labels`；
 * 没有独立「打标签」端点（那是 GitHub 的形状）。`add_labels` 是逗号分隔列表，
 * 标签名里带逗号会被拆开 —— 所以 ensure 阶段先校验。
 */
export async function addGitlabLabel({ host = GITLAB_DEFAULT_HOST, project, token = '', number, label, kind = 'issue', fetchImpl, scheme = 'https' } = {}) {
  const id = idOf(number)
  if (!id) return { ok: false, status: 0, error: 'number is required' }
  const projectId = encodeProject(project)
  if (!projectId) return { ok: false, status: 0, error: 'project is required' }
  return request(
    host,
    `/projects/${projectId}/${itemSegment(kind)}/${encodeURIComponent(id)}`,
    { token, method: 'PUT', body: { add_labels: String(label || '') }, fetchImpl, scheme },
  )
}

/** 当前 token 是谁（doctor 用；GET /user）。 */
export async function gitlabWhoami({ host = GITLAB_DEFAULT_HOST, token = '', fetchImpl, scheme = 'https' } = {}) {
  return request(host, '/user', { token, fetchImpl, scheme })
}

/** 项目是否可读（doctor 用；GET /projects/:encoded）。 */
export async function gitlabProject({ host = GITLAB_DEFAULT_HOST, project, token = '', fetchImpl, scheme = 'https' } = {}) {
  const projectId = encodeProject(project)
  if (!projectId) return { ok: false, status: 0, error: 'project is required' }
  return request(host, `/projects/${projectId}`, { token, fetchImpl, scheme })
}

/**
 * GitLab 项目信息 → 内部 `repoAccess` 形状（与 GitHub / Gitee 同键）。
 *
 * GitLab 的写权限在 `permissions.{project_access,group_access}.access_level`，
 * 数值语义：10 guest / 20 reporter / 30 developer / 40 maintainer / 50 owner。
 * **30 起才能 push**；`permissions` 整个缺失时 `push` 是 `null`（不知道），
 * 不是 `false`（只读）—— 调用方按 `=== false` 才提示只读，猜错就是假警告。
 * `issues_access_level === 'disabled'` 表示项目关了 issue 功能。
 */
export function mapGitlabRepoAccess(project, info = {}) {
  const perms = info.permissions && typeof info.permissions === 'object' ? info.permissions : null
  let level = null
  if (perms) {
    const levels = [perms.project_access, perms.group_access]
      .map((access) => (access && Number(access.access_level)))
      .filter((value) => Number.isFinite(value))
    if (levels.length > 0) level = Math.max(...levels)
  }
  const hasIssues = info.issues_access_level
    ? info.issues_access_level !== 'disabled'
    : info.has_issues !== false
  const parent = info.forked_from_project || null
  return {
    repo: String(project || ''),
    push: perms ? (level === null ? false : level >= 30) : null,
    private: info.visibility ? info.visibility === 'private' : info.private === true,
    fork: Boolean(info.forked_from_project) || info.fork === true,
    hasIssues,
    archived: info.archived === true,
    disabled: info.disabled === true,
    parent: parent ? (String(parent.path_with_namespace || parent.full_name || '') || null) : null,
    checkedAt: new Date().toISOString(),
  }
}

/** 项目标签列表（doctor 用；只读）。分页聚合，避免标签超过 100 个时误判「没有」。 */
export async function gitlabLabels({ host = GITLAB_DEFAULT_HOST, project, token = '', fetchImpl, scheme = 'https' } = {}) {
  const projectId = encodeProject(project)
  if (!projectId) return { ok: false, status: 0, error: 'project is required' }
  const data = []
  for (let page = 1; page <= 5; page += 1) {
    const res = await request(host, `/projects/${projectId}/labels?per_page=100&page=${page}`, { token, fetchImpl, scheme })
    if (!res.ok) return res
    if (!Array.isArray(res.data)) return { ok: false, status: res.status, error: '标签列表不是数组' }
    data.push(...res.data)
    if (res.data.length < 100) break
  }
  return { ok: true, status: 200, data }
}

/** 标签列表里有没有这个名字（GitLab 标签名区分大小写，逐字比）。 */
export function gitlabHasLabel(list, name) {
  const target = String(name || '')
  if (!target) return false
  return (Array.isArray(list) ? list : []).some((item) => String(item && item.name) === target)
}

/**
 * GitLab 标签名校验：1–100 字符，不能含逗号 / 分号 / 换行。
 *
 * 逗号是硬约束：`add_labels` 的值是逗号分隔列表，名字里带逗号会被拆成两个标签。
 * 分号与换行同理（GitLab 会 400 或把它们当分隔符）。半角冒号**可以**用。
 */
export function isValidGitlabLabel(name) {
  const value = String(name || '').trim()
  if (!value || value.length > 100) return false
  return !/[,;\r\n]/.test(value)
}

/** 把非法字符换成连字符；换完还不合法就回落到默认 ack 标签。 */
export function suggestGitlabLabel(name) {
  const fixed = String(name || '').trim().replace(/[,;\r\n]+/g, '-').replace(/-{2,}/g, '-').slice(0, 100)
  return isValidGitlabLabel(fixed) ? fixed : DEFAULT_ACK_LABEL_GITLAB
}

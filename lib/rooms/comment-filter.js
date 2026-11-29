/**
 * 评论作者过滤（onlyNewComments 的严格评论探针专用）。
 *
 * 三件事，全部是纯函数：
 * 1. 名单归一化：排除创建者（ignoreAuthors）与排除评论者（ignoreCommenters）
 *    同形：去空白、去可选前缀 @、大小写不敏感去重、有条数上限。
 * 2. 单条评论的放行判定：被排除的评论者、当前 watcher 绑定的 App bot、
 *    带本插件 Outbox marker 的自己发的评论。
 * 3. 一批评论里「最新的一条合格评论」：过滤掉不合格的之后取最新。
 *
 * 为什么要「取最新合格评论」而不是「最新评论是否合格」：App 自己的回评常常紧跟在
 * 人类评论之后。只看最新一条会把人类那条一起吞掉（spec：bot 评论本身不触发自唤醒，
 * 但人类评论仍触发一次处理）。
 */

export const LOGIN_LIST_LIMIT = 50
export const COMMENT_WINDOW_LIMIT = 20

const outboxMarkerPattern = /<!--\s*dsh-outbox:[A-Za-z0-9:_.-]+\s*-->/

/**
 * 归一化用户名名单：去空白、去掉可选前缀 @、大小写不敏感去重，保留第一次出现的写法。
 * 非法项（空串/非字符串）直接丢掉，不报错：配置文件是用户手填的，容错优先。
 */
export function normalizeLoginList(raw, limit = LOGIN_LIST_LIMIT) {
  if (!Array.isArray(raw)) return []
  const seen = new Set()
  const out = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const login = item.trim().replace(/^@/, '')
    if (!login) continue
    const key = login.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(login)
    if (out.length >= limit) break
  }
  return out
}

/** 名单是否命中（大小写不敏感；调用方给的名单已归一化）。 */
export function loginInList(login, list) {
  const text = String(login || '').trim().toLowerCase()
  if (!text) return false
  return (Array.isArray(list) ? list : []).some((item) => String(item).trim().toLowerCase() === text)
}

/** 单条评论归一成 { login, id, at, body, type }（GraphQL 与 REST 两种形状都吃）。 */
export function toCommentRecord(raw) {
  if (!raw || typeof raw !== 'object') return null
  const user = raw.user && typeof raw.user === 'object' ? raw.user : null
  const author = raw.author && typeof raw.author === 'object' ? raw.author : null
  const login = String(raw.login ?? (author && author.login) ?? (user && user.login) ?? '').trim()
  const type = String(raw.type ?? (author && author.__typename) ?? (user && user.type) ?? '').trim()
  const id = Number.isFinite(Number(raw.id ?? raw.databaseId)) ? Number(raw.id ?? raw.databaseId) : null
  // 评论 id 与**作者用户 id**是两回事：识别「自己 App 的评论」必须用作者 id（GraphQL author.id /
  // REST user.id），不能拿评论 id 去比 bot 用户 id。
  const rawUserId = raw.userId ?? (author && author.id) ?? (user && user.id)
  const userId = Number.isFinite(Number(rawUserId)) ? Number(rawUserId) : null
  const at = typeof raw.at === 'string' && Number.isFinite(Date.parse(raw.at))
    ? raw.at
    : typeof raw.createdAt === 'string' && Number.isFinite(Date.parse(raw.createdAt))
      ? raw.createdAt
      : typeof raw.created_at === 'string' && Number.isFinite(Date.parse(raw.created_at))
        ? raw.created_at
        : null
  return { login, id, userId, at, body: String(raw.body || ''), type }
}

/** 本插件 Outbox 评论的稳定标记（崩溃恢复查重用的同一个形状）。 */
export function hasOutboxMarkerBody(body) {
  return outboxMarkerPattern.test(String(body || ''))
}

/**
 * 这条评论算不算「当前 watcher 自己 App 发的」。
 * 身份识别用服务端拿到的 bot 账号（login 或数字 id）；marker 是身份之外的第二道保险。
 */
/** GitHub 的两种登录名写法：REST 给 <slug>[bot]，GraphQL 给 <slug>（作者类型是 Bot）。 */
export function normalizeBotLogin(value) {
  return String(value || '').trim().toLowerCase().replace(/\[bot\]$/, '')
}

export function isOwnAppComment(comment, { appBot = null } = {}) {
  if (!comment) return false
  const login = String(comment.login || '').toLowerCase()
  const type = String(comment.type || '').toLowerCase()
  // 登录名要比对「去掉 [bot] 后缀」的形式；同时要求作者类型是 Bot，避免误杀同名的真人账号。
  // 真机事实：GraphQL 里 App bot 的 login 是 wy-whale（__typename=Bot），
  // REST 里是 wy-whale[bot]（user.type=Bot）。
  if (appBot && appBot.login && login
    && normalizeBotLogin(login) === normalizeBotLogin(appBot.login)
    && (type === 'bot' || !type || /\[bot\]$/.test(login))) return true
  // 作者用户 id 是可靠元数据（login 可能因改名而变）：GraphQL author.id / REST user.id。
  // 两端都必须是**真实数字**：null/undefined 不能靠 Number(null)===0 假匹配
  // （真机踩到：bot id 未知 + 人类评论 user id 为空时，人类评论被误判成自身 App 评论）。
  const botId = Number(appBot && appBot.id)
  const commentUserId = Number(comment.userId)
  if (appBot && appBot.id !== null && appBot.id !== undefined
    && comment.userId !== null && comment.userId !== undefined
    && Number.isFinite(botId) && Number.isFinite(commentUserId) && botId === commentUserId) return true
  return hasOutboxMarkerBody(comment.body)
}

/**
 * 单条评论的放行判定。
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function commentVerdict(comment, options = {}) {
  if (!comment) return { ok: false, reason: '评论无法识别' }
  if (isOwnAppComment(comment, options)) {
    return { ok: false, reason: hasOutboxMarkerBody(comment.body) ? '本插件自己发的评论' : '自身 App 评论' }
  }
  if (loginInList(comment.login, options.ignoreCommenters)) {
    return { ok: false, reason: '评论者已排除: @' + String(comment.login) }
  }
  return { ok: true }
}

/**
 * 一批评论 -> 合格的那些 + 被过滤的那些（带原因，便于写 filteredLog）。
 * 同一作者同一时刻的多条评论按列表顺序保留，最新时间用 max 而不是末条
 * （GitHub 与 Gitee 的排序方向相反，末条不可信）。
 */
export function filterComments(list, options = {}) {
  const allowed = []
  const ignored = []
  for (const raw of Array.isArray(list) ? list : []) {
    const comment = toCommentRecord(raw)
    if (!comment || !comment.at) continue
    const verdict = commentVerdict(comment, options)
    if (verdict.ok) allowed.push(comment)
    else ignored.push({ login: comment.login, id: comment.id, at: comment.at, reason: verdict.reason })
  }
  return { allowed, ignored }
}

/** 一批评论里最新的一条（at 最大值）；空批返回 null。 */
export function newestComment(list) {
  let newest = null
  for (const raw of Array.isArray(list) ? list : []) {
    const comment = toCommentRecord(raw)
    if (!comment || !comment.at) continue
    if (!newest || Date.parse(comment.at) > Date.parse(newest.at)) newest = comment
    else if (Date.parse(comment.at) === Date.parse(newest.at) && Number(comment.id) > Number(newest.id)) newest = comment
  }
  return newest
}

/**
 * 评论探针（作者感知模式）的结果。
 *
 * channels 只由「最新合格评论的时间」组成：不含条数、不含 channel 顺序。
 * 为什么不用条数：bot 评论会推高 GitHub 的 totalCount，一旦把总数写进 cursor，
 * 每来一条自己的回评就会变出一个新 cursor —— 正是要消除的自唤醒。
 *
 * @param {{ discussion?: any[], review?: any[], ok?: boolean }} input
 * @returns {{ ok: boolean, at: string|null, id: number|null, count: number, channels: {at:string}[], ignored: any[], filtered: number }}
 */
export function buildAuthorAwareResult(input = {}) {
  if (input.ok === false) {
    return { ok: false, at: null, id: null, count: 0, channels: [], ignored: [], filtered: 0 }
  }
  const discussion = Array.isArray(input.discussion) ? input.discussion : []
  const review = Array.isArray(input.review) ? input.review : []
  const filteredDiscussion = filterComments(discussion, input.options)
  const filteredReview = filterComments(review, input.options)
  const newest = newestComment([...filteredDiscussion.allowed, ...filteredReview.allowed])
  return {
    ok: true,
    at: newest ? newest.at : null,
    id: newest ? newest.id : null,
    count: filteredDiscussion.allowed.length + filteredReview.allowed.length,
    channels: newest ? [{ at: newest.at }] : [],
    ignored: [...filteredDiscussion.ignored, ...filteredReview.ignored],
    filtered: filteredDiscussion.ignored.length + filteredReview.ignored.length,
  }
}


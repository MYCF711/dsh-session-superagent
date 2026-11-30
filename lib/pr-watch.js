/**
 * PR 响应监控 · 纯函数层。
 *
 * 这里只回答三个问题，全部无 I/O、无 Date.now()（时间一律由调用方传入）：
 * 1. 哪条评论 / review / commit 算「新」；
 * 2. 要不要叫醒（作者不是我们自己）；
 * 3. 水位怎么编码、怎么读回来。
 *
 * 水位编码（v2 起）：`p1:<评论 id>:<review id>:<head sha|->`
 *
 * 为什么要把 review 与 commit 也编进同一个 cursor —— 水位 v2 的公理是「新鲜度只由该条
 * 自己的 cursor 决定」（docs/设计-水位v2与房间划分.md 公理 1）。只放评论 id 时，对方
 * 「推了新 commit 但不留言」「只点了 Request changes」都不产生新评论 id，cursor 不变，
 * 状态房判 unchanged，于是永远不会再唤醒 —— 2026-12-01 用户报的正是这个洞。
 *
 * 为什么用固定 3 段而不是 JSON：cursor 是不透明值，越短越好；`按 : 切` 比 JSON.parse
 * 少一层失败面，而且老状态里是**数字**（只有评论 id），parsePrCursor 必须能读。
 */

export function normalizeSelf(login) {
  return String(login ?? '').trim().replace(/^@+/, '').toLowerCase()
}

function normalizeRepo(name) {
  return String(name ?? '').trim().toLowerCase()
}

export function isForkPr(pr) {
  if (!pr || typeof pr !== 'object') return false
  const head = normalizeRepo(pr.headRepo)
  const base = normalizeRepo(pr.baseRepo)
  return Boolean(head && base && head !== base)
}

export function pickNewComments(comments, seenId) {
  const list = Array.isArray(comments) ? comments : []
  const threshold = Number(seenId) || 0
  return list.filter((comment) => {
    const id = Number(comment && comment.id)
    return Number.isFinite(id) && id > threshold
  })
}

/**
 * review 与评论是**两套 id 空间**（GitHub 的 review databaseId 和 issue comment databaseId
 * 各自递增，不能互相比较），所以水位分通道各推进各的。函数体与 pickNewComments 相同，
 * 单独命名是为了让「混用两个通道」这种错误在读代码时就能被发现。
 */
export function pickNewReviews(reviews, seenId) {
  return pickNewComments(reviews, seenId)
}

export function shouldWake(comments, self) {
  const list = Array.isArray(comments) ? comments : []
  const me = normalizeSelf(self)
  return list.some((comment) => normalizeSelf(comment && comment.author) !== me)
}

export const PR_CURSOR_PREFIX = 'p1:'

/** head sha 的空位：GitHub 对刚创建、还没有 commit 的 PR 会给空数组。 */
const EMPTY_OID = '-'

/**
 * 编码 PR 水位。
 *
 * 三个通道都缺省时仍返回合法 cursor（`p1:0:0:-`）—— 调用方不该因为「这个 PR 还没有
 * commit 对象」就短路，否则状态房里会留下数字 cursor，下一次又按老格式判一次新鲜。
 */
export function prCursor(parts = {}) {
  const source = parts && typeof parts === 'object' ? parts : {}
  const commentId = Math.max(0, Number(source.commentId) || 0)
  const reviewId = Math.max(0, Number(source.reviewId) || 0)
  const headOid = String(source.headOid ?? '').trim().toLowerCase()
  return PR_CURSOR_PREFIX + [commentId, reviewId, headOid || EMPTY_OID].join(':')
}

const EMPTY_CURSOR = { commentId: 0, reviewId: 0, headOid: '' }

/**
 * 读回 PR 水位。
 *
 * 三种输入都要认，否则升级当轮就会把老守的历史评论全部重报一遍：
 * - 数字：v2 早期只存评论 id（`seenComments[pr]` 的投影也是数字）；
 * - `p1:…`：本模块格式；
 * - 其它字符串（`v1:…` 等迁移残留）：当成「没有基线」，只建立基线不唤醒。
 */
export function parsePrCursor(value) {
  if (typeof value === 'number') {
    const n = Number.isSafeInteger(value) && value > 0 ? value : 0
    return { ...EMPTY_CURSOR, commentId: n }
  }
  const text = String(value ?? '').trim()
  if (!text) return { ...EMPTY_CURSOR }
  if (!text.startsWith(PR_CURSOR_PREFIX)) {
    const legacy = Number(text)
    return { ...EMPTY_CURSOR, commentId: Number.isFinite(legacy) && legacy > 0 ? Math.trunc(legacy) : 0 }
  }
  const [rawComment, rawReview, rawOid] = text.slice(PR_CURSOR_PREFIX.length).split(':')
  const oid = String(rawOid ?? '').trim().toLowerCase()
  return {
    commentId: Math.max(0, Number(rawComment) || 0),
    reviewId: Math.max(0, Number(rawReview) || 0),
    headOid: oid && oid !== EMPTY_OID ? oid : '',
  }
}

/**
 * 这个 head sha 是否算「对方又推了新东西」。
 *
 * `seenOid` 为空 = 还没建立基线（首次同步、或老状态迁移当轮）：**不**算变化，
 * 只把当前 sha 记进基线。否则每个 PR 在升级/首次订阅时都会白叫醒一次。
 */
export function commitChanged(seenOid, headOid) {
  const before = String(seenOid ?? '').trim().toLowerCase()
  const after = String(headOid ?? '').trim().toLowerCase()
  if (!before || !after) return false
  return before !== after
}

/**
 * 这次 head sha 变化是不是「**对方**推的新提交」。
 *
 * 为什么光比 sha 不够：PR 是我们提的，head 分支在我们自己的 fork 上 —— 我们改完代码
 * 自己也会 push。只看 sha 变化的话，每一轮「自己推一版」都会把自己叫醒一次。
 *
 * 认不出作者（`author` 为空，提交邮箱没关联 GitHub 账号）时返回 false：
 * 这个通道对该 PR 不生效。宁可漏掉「作者无法识别的新提交」，也不要制造每轮自唤醒的噪音；
 * 真正的评审意见与留言走 comments / reviews 两个通道，不会因为这里保守而丢。
 */
export function foreignCommit(seenOid, headOid, author, self) {
  if (!commitChanged(seenOid, headOid)) return false
  const who = normalizeSelf(author)
  if (!who) return false
  return who !== normalizeSelf(self)
}

/** GitHub review 的 state → 中文（写进唤醒消息，客户不需要记英文常量）。 */
const REVIEW_STATE_TEXT = {
  APPROVED: '已批准',
  CHANGES_REQUESTED: '要求修改',
  COMMENTED: '已评论',
  PENDING: '待提交',
  DISMISSED: '已驳回',
}

export function reviewStateText(state) {
  const key = String(state ?? '').trim().toUpperCase()
  return REVIEW_STATE_TEXT[key] || key || '评审'
}

function shortOid(oid) {
  const text = String(oid ?? '').trim()
  return text.length > 7 ? text.slice(0, 7) : text
}

/**
 * 唤醒消息标题：**只有评论时保持原样**（下游测试与客户习惯都锁着这一行），
 * 有 review / commit 时才把通道列出来。
 */
function headline(base, number, comments, reviews, commit) {
  const parts = []
  if (comments.length > 0) parts.push(comments.length + ' 条新评论')
  if (reviews.length > 0) parts.push(reviews.length + ' 条新 review')
  if (commit) parts.push('新 commit ' + shortOid(commit))
  if (parts.length === 0) return '【PR 响应】' + base + '#' + number + ' 有新动态'
  return '【PR 响应】' + base + '#' + number + ' 有 ' + parts.join('、')
}

/**
 * 构造 PR 唤醒消息。
 *
 * `comments` / `reviews` / `commit` 三个通道都可能单独出现：
 * - 只有评论 → 与旧版逐字一致（回归测试 `pr-watch.test.mjs` 锁着）；
 * - 只有 review（对方点 Request changes 没写字）→ 也要说清楚，否则会话不知道去改什么；
 * - 只有 commit（对方改完代码推上来没留言）→ 明确给出短 sha 与「先同步代码」。
 */
export function buildPrWakeText(opts) {
  const options = opts && typeof opts === 'object' ? opts : {}
  const comments = Array.isArray(options.comments) ? options.comments : []
  const reviews = Array.isArray(options.reviews) ? options.reviews : []
  const commit = String(options.commit ?? '').trim()
  const base = String(options.base ?? '')
  const number = String(options.number ?? '')
  const lines = [
    headline(base, number, comments, reviews, commit),
    '',
    'PR: ' + String(options.title ?? ''),
    '分支: ' + String(options.branch ?? ''),
  ]
  for (const review of reviews) {
    const item = review && typeof review === 'object' ? review : {}
    const inline = Number(item.inlineCount) || 0
    lines.push('评审: ' + String(item.author ?? '') + '（非本人）' + ' ' + reviewStateText(item.state))
    lines.push('时间: ' + String(item.submittedAt ?? ''))
    if (inline > 0) lines.push('行内评论: ' + inline + ' 条（正文在 PR 的 Files changed 页，需要自己去看）')
    lines.push('')
  }
  for (const comment of comments) {
    const item = comment && typeof comment === 'object' ? comment : {}
    const body = String(item.body ?? '').trim()
    lines.push('评论者: ' + String(item.author ?? '') + '（非本人）')
    lines.push('时间: ' + String(item.createdAt ?? ''))
    lines.push('')
    const bodyLines = body.length > 0 ? body.split(/\r\n|\n|\r/) : ['']
    for (const line of bodyLines) lines.push('> ' + line)
    lines.push('')
  }
  if (commit) {
    lines.push('新 commit: ' + shortOid(commit) + '（对方又推了代码，先同步再看改了什么）')
    lines.push('')
  }
  const auditMode = String(options.auditMode === 'inline' ? 'inline' : 'subagent')
  const audits = []
  if (options.audit === true) audits.push('审计')
  if (options.adversarialAudit === true) audits.push('对抗性审计')
  const review = audits.length > 0
    ? '自审（' + auditMode + ' 驱动的' + audits.join('和') + '）'
    : '自审'
  lines.push('处理建议: 阅读评论 → 从 remote 同步代码 → 修改代码 → ' + review + ' → 提交 → 回评')
  if (options.goal) lines.push('目标: ' + String(options.goal))
  return lines.join('\n')
}

/**
 * 未挂守仓库扫描 —— `watch_doctor` 里那段**只读**诊断的纯函数层。
 *
 * 要回答的问题：**「我有权限、但还没挂守、且有 open issue/PR 的仓库有哪些？」**
 *
 * 为什么需要它（真机缺口）：用户问「有新的 pr 和 issue，怎么没接进来？」——
 * 那个仓库**从来没挂过守**，Hub 完全不知道。用户名下十几个仓库只挂了几个，
 * 而「漏挂」这件事没有任何地方会主动说。
 *
 * 三条设计约束：
 * 1. **只读**：这里只构造读请求（REST 列表 + GraphQL 查询），没有任何写方法。
 *    `watch_doctor` 的既有承诺是"does not change any watcher config"，这段必须守。
 * 2. **批量**：58 个仓库串行 REST 就是 58 次调用，会卡也会吃配额。这里用 GraphQL
 *    别名一次查多个仓库的 open 计数，58 个仓库 = 3 次调用（每批 20）。
 * 3. **认人**：open 条目里**自己发起的**和**外部用户发起的**性质完全不同 ——
 *    前者是项目会话留下没合并的残留（自己忘了收尾），后者才是「别人在等你」。
 *    混在一起报会把 20 多条自己的残留当成待办砸给用户（真机已犯过这个错）。
 *    所以按 `author.login` 与当前 gh 登录账号比对，**分两段输出**。
 *
 * 为什么 GraphQL 的 issues 与 pullRequests 要**分开查**：`issues(states:OPEN)`
 * **不含 PR**（真机实测：`magpie-dumate-plus` issues=3 / PR=2，REST `issues?state=open`
 * 返回 5 条）。只查一个就会少算一半。
 */

/**
 * 每批 GraphQL 查多少个仓库（别名数量）。58 个未挂守仓库 → 2 次调用。
 *
 * 真机测过 20 / 30 / 58 / 100 四档（2026-12-07，58 个未挂守仓库）：
 * 调用数 4 / 3 / 2 / 2，总耗时 8.6s / 6.8s / 7.0s / 6.7s —— 单次调用本来就 ~2s，
 * 所以批越大越省；取 50 让「一般账号」落在 1~4 批，且不会撑成一条巨型查询。
 */
export const REPO_SCAN_BATCH = 50

/**
 * 同时在飞的 GraphQL 批次数上限。
 *
 * 为什么要并行：每批约 2 秒是**网络往返**，串行 4 批就是 8 秒纯等待。并行不改变
 * 调用次数、不改变结果，只把等待压成一批的时间 —— 没有代价。
 * 为什么要上限：GitHub 的 secondary rate limit 盯的是并发，全打出去（有人 200 个仓库时
 * 是 4 批，够用；真到 1000 个仓库会有 20 批）就不礼貌了。4 是「一批超大账号」的量级。
 */
export const REPO_SCAN_CONCURRENCY = 4
/** 输出里最多逐个列几个仓库，其余汇总成「另有 N 个」。 */
export const REPO_SCAN_MAX_LIST = 10
/** 单次 gh 调用超时：诊断不该把整个 watch_doctor 拖死。 */
export const REPO_SCAN_TIMEOUT_MS = 20000
/** open 条目明细一次最多取多少（GitHub 单页上限 100）。 */
export const REPO_SCAN_PAGE = 100

const REPO_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

/** 仓库名只接受 `owner/name`，且两段都不能是 `.` / `..`（拼进 GraphQL 前先挡）。 */
export function isValidRepoName(name) {
  if (typeof name !== 'string') return false
  const text = name.trim()
  if (!REPO_NAME.test(text)) return false
  const [owner, repo] = text.split('/')
  return owner !== '.' && owner !== '..' && repo !== '.' && repo !== '..'
}

/**
 * 解析 `gh api --paginate --jq '.[] | {…}' user/repos` 的输出。
 *
 * 为什么这样取：`--paginate` 下每个元素输出成**独立一行**（NDJSON），整段不是合法 JSON
 * —— 直接 `JSON.parse` 会失败，而失败会静默变成「没有有权限的仓库」，正是要修的那种漏。
 * 同时容忍「没加 --jq，gh 每页输出一个数组」的形态，两种都能读。
 */
export function parseRepoList(stdout) {
  const text = String(stdout ?? '')
  const rows = []
  const bad = []
  const push = (row) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return
    const full = typeof row.full_name === 'string' ? row.full_name.trim() : ''
    if (!isValidRepoName(full)) return
    rows.push({
      repo: full,
      // 字段名来自 --jq 投影；也兼容 REST 原始形状（permissions.push）
      push: row.push === true || (row.permissions && row.permissions.push === true),
      fork: row.fork === true,
      archived: row.archived === true,
      disabled: row.disabled === true,
    })
  }
  const trimmed = text.trim()
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (Array.isArray(parsed)) { for (const row of parsed) push(row); return { repos: rows, bad } }
    } catch { /* 落到按行解析 */ }
  }
  for (const line of text.split(String.fromCharCode(10))) {
    const one = line.trim()
    if (!one) continue
    try {
      push(JSON.parse(one))
    } catch {
      bad.push(one.slice(0, 80))
    }
  }
  return { repos: rows, bad }
}

/** 只留「我能推」的：push 权限、非 fork、非 archived、非 disabled。 */
export function permissionedRepos(repos) {
  const out = []
  const seen = new Set()
  for (const row of repos || []) {
    if (!row || row.push !== true) continue
    if (row.fork === true || row.archived === true || row.disabled === true) continue
    const key = row.repo.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(row.repo)
  }
  return out
}

/**
 * 从 watchers 汇总「已挂守」的仓库与覆盖形态。
 *
 * **为什么要区分 issue 守与 PR 守**：只挂了 PR 守的仓库，新 issue 一样会被静默漏掉 ——
 * 那不是「已覆盖」，是「半个覆盖」。所以这里记 hasIssue / hasPr，plan 阶段单独报。
 */
export function summarizeWatched(watchers) {
  const map = new Map()
  for (const entry of watchers || []) {
    if (!entry || typeof entry !== 'object') continue
    // Gitee / GitLab 的 repo 名与 GitHub 同形，混进来会让「已挂守」误判
    // （GitHub 的扫描结果只代表 GitHub；别家仓库要各自去各自的实例上查）。
    if (String(entry.provider || 'github').toLowerCase() !== 'github') continue
    const repo = String(entry.repo || '').trim()
    if (!repo) continue
    const key = repo.toLowerCase()
    const row = map.get(key) || { repo, hasIssue: false, hasPr: false }
    const isPr = entry.kind === 'pr' || String(entry.id || '').startsWith('pr:')
    if (isPr) row.hasPr = true
    else row.hasIssue = true
    map.set(key, row)
  }
  return map
}

/**
 * 差集：哪些仓库没挂守（要查），哪些只挂了 PR 守（issue 没人看，也要查）。
 */
export function planRepoScan({ permissioned = [], watched } = {}) {
  const watchedMap = watched instanceof Map ? watched : summarizeWatched([])
  const uncovered = []
  const partial = []
  for (const repo of permissioned) {
    const key = String(repo).toLowerCase()
    const row = watchedMap.get(key)
    if (!row) { uncovered.push(repo); continue }
    if (row.hasPr && !row.hasIssue) partial.push(repo)
  }
  return { uncovered, partial }
}

/**
 * 一批仓库的 GraphQL 查询：别名 + open 计数 + 明细（作者要用来分「谁发的」）。
 *
 * 为什么带 `nodes` 而不是只带 `totalCount`：只查计数还得再来一轮才知道谁发的，
 * 而那正是这功能的核心判断。带上明细省掉一整轮调用（57 个仓库 3 次 vs 5 次）。
 */
export function buildRepoScanQuery(repos) {
  const parts = ['query {', '  viewer { login }']
  repos.forEach((repo, index) => {
    const [owner, name] = String(repo).split('/')
    parts.push('  r' + index + ': repository(owner: ' + JSON.stringify(owner) + ', name: ' + JSON.stringify(name) + ') {'
      + ' nameWithOwner'
      // 只要 number + author：title 在这里用不到，扛回来只是白占带宽与 GraphQL 计点
      + ' issues(states: OPEN, first: ' + REPO_SCAN_PAGE + ') { totalCount nodes { number author { login } } }'
      + ' pullRequests(states: OPEN, first: ' + REPO_SCAN_PAGE + ') { totalCount nodes { number author { login } } }'
      + ' }')
  })
  parts.push('}')
  return parts.join(String.fromCharCode(10))
}

function normalizeConnection(connection) {
  const totalRaw = connection && connection.totalCount !== undefined ? Number(connection.totalCount) : 0
  const total = Number.isFinite(totalRaw) ? Math.max(0, Math.trunc(totalRaw)) : 0
  const nodes = Array.isArray(connection && connection.nodes) ? connection.nodes : []
  const items = []
  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue
    const number = Number(node.number)
    if (!Number.isFinite(number)) continue
    items.push({
      number,
      title: typeof node.title === 'string' ? node.title : '',
      // author 可能为 null（账号已注销 / 幽灵提交）—— 归空串，后面单独计「作者未知」
      author: node.author && typeof node.author.login === 'string' ? node.author.login : '',
    })
  }
  return { total, items }
}

/** 单条 GraphQL 的 `errors[]` 里取第一条可读信息。 */
function firstError(errors) {
  if (!Array.isArray(errors)) return ''
  for (const error of errors) {
    const text = error && typeof error === 'object' ? String(error.message || '').trim() : ''
    if (text) return text
  }
  return ''
}

/**
 * 解析一批的结果。
 *
 * 部分失败是可预期的（仓库被删 / 转私有 / 权限被收回）：GraphQL 会在 `errors` 里报，
 * 而同一个请求里**别的仓库照样有值**。所以只看 data，缺的记进 missing，绝不整体放弃。
 */
export function parseRepoScan(stdout) {
  const text = String(stdout ?? '').trim()
  if (!text) return { ok: false, viewer: '', repos: {}, missing: [], errors: ['gh 没有返回内容'] }
  let payload = null
  try {
    payload = JSON.parse(text)
  } catch {
    return { ok: false, viewer: '', repos: {}, missing: [], errors: ['返回内容不是合法 JSON'] }
  }
  const data = payload && payload.data
  if (!data || typeof data !== 'object') {
    return { ok: false, viewer: '', repos: {}, missing: [], errors: [firstError(payload && payload.errors) || '返回里没有 data'] }
  }
  const viewer = data.viewer && typeof data.viewer.login === 'string' ? data.viewer.login : ''
  const repos = {}
  const missing = []
  for (const [key, value] of Object.entries(data)) {
    if (key === 'viewer') continue
    if (!value || typeof value !== 'object' || typeof value.nameWithOwner !== 'string') {
      missing.push(key)
      continue
    }
    repos[value.nameWithOwner] = {
      issues: normalizeConnection(value.issues),
      prs: normalizeConnection(value.pullRequests),
    }
  }
  return { ok: true, viewer, repos, missing, errors: [] }
}

/**
 * 分类：外部待处理 / 只有自己发起的残留 / 作者未知 / 查不到。
 *
 * 判据只有一条：`author.login` 是否等于**当前 gh 登录账号**。
 * 「当前用户」必须查出来（GraphQL 的 `viewer.login`），不能硬编码 —— 换了账号就得跟着变。
 */
export function classifyRepoScan({ permissioned = [], watched, scan = {}, viewer = '' } = {}) {
  const plan = planRepoScan({ permissioned, watched })
  const me = String(viewer || '').trim().toLowerCase()
  const data = (scan && scan.repos) || {}
  let selfRepos = 0
  const mk = (repo, issues, prs) => {
    const externalItems = []
    const selfItems = []
    const unknownItems = []
    const take = (connection, kind) => {
      for (const item of connection.items) {
        const author = String(item.author || '').trim()
        const row = { kind, number: item.number, title: item.title, author }
        if (!author) unknownItems.push(row)
        else if (author.toLowerCase() === me) selfItems.push(row)
        else externalItems.push(row)
      }
      // totalCount 可能大于明细条数（>100 条 open）：多出来的连作者都拿不到，
      // 只能如实计成「作者未知」，不能假装已经分好类。
      const extra = Math.max(0, connection.total - connection.items.length)
      return extra
    }
    const extraIssues = take(issues, 'issue')
    const extraPrs = take(prs, 'pr')
    return {
      repo,
      issueCount: issues.total,
      prCount: prs.total,
      total: issues.total + prs.total,
      external: externalItems,
      self: selfItems,
      unknown: unknownItems,
      unclassified: extraIssues + extraPrs,
    }
  }

  const external = []
  const selfOnly = []
  const unknownOnly = []
  const failed = []
  let selfTotal = 0
  const consider = (repo) => {
    const entry = Object.entries(data).find(([key]) => String(key).toLowerCase() === repo.toLowerCase())
    if (!entry) { failed.push(repo); return }
    const [, value] = entry
    const row = mk(repo, value.issues, value.prs)
    if (row.total === 0) return
    selfTotal += row.self.length
    if (row.external.length > 0) {
      external.push(row)
      // 同一个仓库里既有别人发的、也有自己留的：A 类计数要算上它（真机 refactor 就是这种）
      if (row.self.length > 0) selfRepos += 1
      return
    }
    if (row.unknown.length > 0 || row.unclassified > 0) {
      unknownOnly.push(row)
      return
    }
    if (row.self.length > 0) { selfOnly.push(row); selfRepos += 1 }
  }
  for (const repo of plan.uncovered) consider(repo)
  // 只挂 PR 守的仓库：只在**有 open issue** 时才算「issue 没人看」
  const partial = []
  for (const repo of plan.partial) {
    const entry = Object.entries(data).find(([key]) => String(key).toLowerCase() === repo.toLowerCase())
    if (!entry) { failed.push(repo); continue }
    const value = entry[1]
    if (value.issues.total === 0) continue
    const row = mk(repo, value.issues, value.prs)
    partial.push(row)
    selfTotal += row.self.length
  }

  return {
    covered: permissioned.length,
    watchedCount: watched instanceof Map ? watched.size : 0,
    unwatched: plan.uncovered.length,
    withOpen: external.length + selfOnly.length + unknownOnly.length,
    external,
    selfOnly,
    unknownOnly,
    partial,
    failed,
    selfTotal,
    selfRepos,
    viewer: String(viewer || ''),
    missing: Array.isArray(scan.missing) ? scan.missing : [],
  }
}

/** 仓库名 + 计数那一行（外部段与残留段共用同一种形状，便于对比）。 */
function countLine(repo, issueCount, prCount) {
  const parts = []
  if (issueCount > 0) parts.push('issue ' + issueCount)
  if (prCount > 0) parts.push('PR ' + prCount)
  return '  ' + repo + '  ' + (issueCount + prCount) + ' 条（' + parts.join(' / ') + '）'
}

/**
 * 渲染成文本行（前缀沿用 doctor 的 OK/WARN/FAIL/INFO，JSON 消费方照旧解析）。
 *
 * `format=json` 只把这几行映射成 checks[]，所以**每行都要能独立读懂** ——
 * 不能出现「只写了一半、要靠上一行才成立」的行。
 */
export function formatRepoScanLines(result, options = {}) {
  const max = Number.isFinite(Number(options.max)) ? Math.max(1, Math.trunc(Number(options.max))) : REPO_SCAN_MAX_LIST
  const lines = []
  if (!result || result === null) return lines
  // 整体没跑成（离线 / gh 未登录 / 拉列表失败）：一句话说清，绝不静默
  if (result.reason) {
    lines.push('INFO 未挂守扫描：跳过 —— ' + result.reason)
    return lines
  }
  const external = Array.isArray(result.external) ? result.external : []
  const selfOnly = Array.isArray(result.selfOnly) ? result.selfOnly : []
  const unknownOnly = Array.isArray(result.unknownOnly) ? result.unknownOnly : []
  const partial = Array.isArray(result.partial) ? result.partial : []
  const failed = Array.isArray(result.failed) ? result.failed : []

  const shown = external.slice(0, max)
  if (external.length > 0) {
    lines.push('WARN 未挂守 · 外部待处理 ' + external.length + ' 个仓库 / '
      + external.reduce((sum, row) => sum + row.external.length, 0) + ' 条 —— 没挂守就不会叫醒任何会话')
    for (const row of shown) {
      lines.push(countLine(row.repo, row.external.filter((item) => item.kind === 'issue').length,
        row.external.filter((item) => item.kind === 'pr').length))
      lines.push('    watch_start repo=' + row.repo)
    }
    if (external.length > shown.length) {
      lines.push('INFO 另有 ' + (external.length - shown.length) + ' 个仓库也有外部待处理（只列前 ' + shown.length + ' 个）')
    }
  } else if (result.unwatched > 0 && !result.reason) {
    lines.push('OK 未挂守扫描：未挂守的 ' + result.unwatched + ' 个仓库里没有外部用户发起的 open 条目')
  }

  if (unknownOnly.length > 0) {
    const items = unknownOnly.reduce((sum, row) => sum + row.unknown.length + row.unclassified, 0)
    lines.push('WARN 有 ' + items + ' 条 open 条目**作者未知**（账号已注销或超过单页上限）：' + unknownOnly.length + ' 个仓库，值得自己看一眼')
  }

  // 自己发起的残留：只报数量、不展开 —— 这是「自己忘了收尾」，与「别人在等你」的处置完全不同
  if (Number(result.selfTotal) > 0) {
    const pure = selfOnly.reduce((sum, row) => sum + row.self.length, 0)
    lines.push('INFO 未挂守 · 自己发起的残留 ' + (result.selfRepos || selfOnly.length) + ' 个仓库 / '
      + result.selfTotal + ' 条（项目会话留下没合并的，不是别人在等你）')
    const mixed = (result.selfRepos || selfOnly.length) - selfOnly.length
    // 只有真的存在「同仓库既有别人发的、也有自己留的」时才说这句 —— 否则是噪音
    if (pure > 0 && mixed > 0) {
      lines.push('INFO 　其中 ' + selfOnly.length + ' 个仓库只有自留条目（' + pure + ' 条），另 '
        + mixed + ' 个也混在上面外部待处理里')
    }
  }

  for (const row of partial) {
    lines.push('WARN 只挂了 PR 守、issue 没人看：' + row.repo + '（' + row.issueCount + ' 条 open issue）—— 要接 issue 就再 watch_start')
  }

  if (failed.length > 0) {
    lines.push('INFO 未挂守扫描：' + failed.length + ' 个仓库查询失败（不影响其它结果）：' + failed.slice(0, 3).join('、'))
  }

  // 只扫了前 N 个：不写这句，「没报出来」会被读成「真的没有」
  if (Number(result.truncated) > 0) {
    lines.push('INFO 未挂守扫描：只查了最近推送的 ' + result.scanned + ' 个仓库，还有 ' + result.truncated
      + ' 个更早的没查（不影响上面已列的结论）')
  }

  if (result.covered !== undefined) {
    lines.push('INFO 未挂守扫描：有权限 ' + result.covered + ' 个 · 已挂守 ' + result.watchedCount
      + ' 个 · 未挂守 ' + result.unwatched + ' 个 · 有 open 条目 ' + result.withOpen + ' 个'
      + '（' + (result.apiCalls || 0) + ' 次 API 调用，只读；按 gh 登录账号 ' + (result.viewer || '未知') + ' 区分「别人发的」与「自己留的」）')
  }
  return lines
}

/** JSON 形态（`format=json` 时挂在 watch_doctor 根上的 `repoScan`）。 */
export function repoScanPayload(result) {
  if (!result) return { scanned: false, reason: '没有执行' }
  if (result.reason) return { scanned: false, reason: String(result.reason) }
  return {
    scanned: true,
    viewer: String(result.viewer || ''),
    covered: Number(result.covered) || 0,
    watched: Number(result.watchedCount) || 0,
    unwatched: Number(result.unwatched) || 0,
    withOpen: Number(result.withOpen) || 0,
    apiCalls: Number(result.apiCalls) || 0,
    scannedRepos: Number(result.scanned) || 0,
    truncated: Number(result.truncated) || 0,
    selfTotal: Number(result.selfTotal) || 0,
    selfRepos: Number(result.selfRepos) || 0,
    failed: (result.failed || []).map(String),
    external: (result.external || []).map((row) => ({
      repo: row.repo,
      issues: row.external.filter((item) => item.kind === 'issue').length,
      prs: row.external.filter((item) => item.kind === 'pr').length,
      items: row.external.slice(0, 10).map((item) => ({ kind: item.kind, number: item.number, author: item.author })),
    })),
    selfOnly: (result.selfOnly || []).map((row) => ({
      repo: row.repo, issues: row.issueCount, prs: row.prCount,
    })),
    partial: (result.partial || []).map((row) => ({ repo: row.repo, issues: row.issueCount })),
  }
}

/** `--paginate` 下每个仓库一行 NDJSON，只投影需要的四个字段。 */
export const REPO_LIST_JQ = '.[] | {full_name: .full_name, push: (.permissions.push == true), fork: .fork, archived: .archived, disabled: .disabled}'

/** 仓库总数上限：按最近推送倒序，只扫前这么多，超出的如实说「没扫」。 */
export const REPO_SCAN_MAX_REPOS = 200

/**
 * 真正跑一遍扫描。**所有外部调用都经 `exec` 注入**，因此可以完全离线测。
 *
 * `exec(args, { input })` 返回 `{ code, stdout, stderr }`；实现方在 index.js 里
 * 是 `run('gh', args, …)`。注入的意义：三条验收（正常 / 失败降级 / 只读）
 * 都能在不起网络的情况下跑，而不是靠真机手动看。
 *
 * 只读：这里只会构造 GET 类（`gh api` 默认 GET、`gh api graphql` 是 query），
 * 没有任何 -X / --method 写请求。
 */
export async function runRepoScan({ exec, watchers, limit = REPO_SCAN_MAX_REPOS, batch = REPO_SCAN_BATCH } = {}) {
  if (typeof exec !== 'function') return { reason: '内部错误：没有注入 exec' }
  const watched = watchers instanceof Map ? watchers : summarizeWatched(watchers)
  let apiCalls = 0

  // ⚠ 为什么**不**用 `viewer.repositories` 一次查完（那样只要 1 次调用）：
  // 真机实测两者集合不同 —— REST `user/repos` 90 个 / 可推 64 个，GraphQL
  // `viewer.repositories(affiliations:[OWNER, COLLABORATOR, ORGANIZATION_MEMBER])` 只有 82 个，
  // 少的正是**通过组织团队授权**的那些（如 `providers-aaaa/*` 8 个）。
  // 而其中 `providers-aaaa/magpie-qwenapp` 恰好有外部用户发起的 PR #1 ——
  // 用 GraphQL 取列表会把真待办静默漏掉，正是这个功能要修的毛病。
  // 所以：列表走 REST（权威），计数走 GraphQL（批量）。
  const list = await exec(['api', '--paginate', '--jq', REPO_LIST_JQ,
    'user/repos?sort=pushed&direction=desc&per_page=100'])
  if (!list || Number(list.code) !== 0) {
    const detail = String((list && (list.stderr || list.stdout)) || '').trim().slice(0, 100)
    return { reason: '拉「我有权限的仓库」失败' + (detail ? '：' + detail : ''), apiCalls }
  }
  const parsedList = parseRepoList(list.stdout)
  // --paginate 每页 100 条：页数就是真实 HTTP 次数
  apiCalls += Math.max(1, Math.ceil(parsedList.repos.length / REPO_SCAN_PAGE))
  const permissioned = permissionedRepos(parsedList.repos)
  const plan = planRepoScan({ permissioned, watched })
  const queue = []
  const seenKey = new Set()
  for (const repo of [...plan.uncovered, ...plan.partial]) {
    const key = repo.toLowerCase()
    if (seenKey.has(key)) continue
    seenKey.add(key)
    queue.push(repo)
  }
  const truncated = Math.max(0, queue.length - Math.max(0, Math.trunc(Number(limit) || REPO_SCAN_MAX_REPOS)))
  const target = queue.slice(0, Math.max(0, Math.trunc(Number(limit) || REPO_SCAN_MAX_REPOS)))

  const size = Math.max(1, Math.trunc(Number(batch) || REPO_SCAN_BATCH))
  const chunks = []
  for (let i = 0; i < target.length; i += size) chunks.push(target.slice(i, i + size))

  // 并行但有上限：每批是一次独立 `gh` 进程，互不共享状态，所以并发安全。
  // 顺序不影响结果（repos 是合并的映射，missing 只用于计数），因此不必保序。
  const outcomes = new Array(chunks.length)
  apiCalls += chunks.length
  let next = 0
  const worker = async () => {
    for (;;) {
      const index = next
      next += 1
      if (index >= chunks.length) return
      const query = buildRepoScanQuery(chunks[index])
      let res = null
      try {
        res = await exec(['api', 'graphql', '--input', '-'], { input: JSON.stringify({ query }) })
      } catch (error) {
        outcomes[index] = { ok: false, error: String((error && error.message) || error).slice(0, 100) }
        continue
      }
      if (!res || Number(res.code) !== 0) {
        outcomes[index] = { ok: false, error: String((res && (res.stderr || res.stdout)) || '').trim().slice(0, 100) }
        continue
      }
      outcomes[index] = parseRepoScan(res.stdout)
    }
  }
  const lanes = Math.min(REPO_SCAN_CONCURRENCY, Math.max(1, chunks.length))
  await Promise.all(Array.from({ length: lanes }, () => worker()))

  const repos = {}
  const unionMissing = []
  let viewer = ''
  let lastError = ''
  let okBatches = 0
  for (const one of outcomes) {
    if (!one) continue
    if (!one.ok) { lastError = one.error || (one.errors && one.errors[0]) || lastError; continue }
    okBatches += 1
    if (!viewer && one.viewer) viewer = one.viewer
    Object.assign(repos, one.repos)
    unionMissing.push(...one.missing)
  }

  // 一次都没成功 = 整体不可用；否则按「部分失败」降级（缺的仓库由 classify 记进 failed）
  if (target.length > 0 && okBatches === 0) {
    return { reason: '查 open 条目的 GraphQL 失败' + (lastError ? '：' + lastError : ''), apiCalls }
  }

  const result = classifyRepoScan({ permissioned, watched, scan: { repos, missing: unionMissing }, viewer })
  result.apiCalls = apiCalls
  // 只扫了前 limit 个：必须如实说，否则「没报出来」会被误读成「真的没有」
  result.truncated = truncated
  result.scanned = target.length
  return result
}

/**
 * 会话创建：把「插件能建会话」变成一条有据可查的路径。
 *
 * 为什么需要（用户 2026-12-05 明确要求）：
 *
 *   此前 SuperAgent 只能把事件分派给**已经存在**的会话，`sessionId` 必须由人在 GUI 里
 *   建好再手填。缺这一步，「工作区目录 + 全套 MD + GitHub 仓库」这些现成条件用不上 ——
 *   每个仓库都要人工点一次新建会话。
 *
 * 宿主确实有这个能力，只是藏在 worker 执行路径里：
 *   workspaceRegistry.create(workdir) → { id }
 *   sessionController.create({ sessionId, workspaceId, agentPreset })
 *   sessionController.resolveAgent(sessionId) → { agent } | { error }
 *
 * 本模块把这些包成一个**显式、可审计**的创建入口，并坚持三条：
 *
 *   ① **不猜 API**：每次都现探服务形状；缺什么就报什么名字，绝不静默降级成「假装建好了」。
 *   ② **不覆盖**：目标 sessionId 已存在就如实报告并返回它，不复用、不改配置。
 *   ③ **可回滚**：创建的会话 id 会写进回执，用户可据此在 GUI 里删掉。
 *
 * 这里只做纯逻辑（ID 规范化、入参校验、回执整形），宿主调用由调用方注入 ——
 * 这样规则本身能被单测钉住，不需要真宿主。
 */

/** 创建会话时的预设：默认 standard（能执行、能读写），Hub 只读预设不适合干活。 */
export const DEFAULT_CREATE_PRESET = 'standard'

/** 会话 id 只允许这套字符：它会被拼进 worker-xxx 路径，不允许出现分隔符。 */
const ID_SAFE = /^[a-z0-9][a-z0-9-]{0,62}$/

/**
 * 根据仓库名生成一个稳定、可读、可复现的会话 id。
 *
 * 为什么不用 randomUUID：用户要在面板里手填、要能一眼认出「这条守对应哪个会话」。
 * 同名仓库重复创建时由调用方加序号 —— 这里只保证**同样的输入得到同样的 id**。
 */
export function sessionIdForRepo(repo, prefix = 'agent') {
  const raw = String(repo || '').trim()
  if (!raw) throw new TypeError('repo is required')
  const slug = raw
    .toLowerCase()
    .replace(/[:#/\\]+/g, '-')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
  if (!slug) throw new TypeError('repo 里没有可用字符：' + raw)
  const head = String(prefix).toLowerCase().replace(/[^a-z0-9-]/g, '')
  const id = (head ? head + '-' : '') + slug
  // 63 是大多数实现的 id 上限；超了就截断，**保留尾部**（尾部通常是仓库名，更好认）
  const bounded = id.length > 63 ? id.slice(id.length - 63).replace(/^-/, '') : id
  if (!ID_SAFE.test(bounded)) throw new TypeError('生成的会话 id 不合法：' + bounded)
  return bounded
}

/**
 * 校验并规范化创建入参。
 *
 * `workdir` 必须是绝对路径：宿主 `workspaceRegistry.create` 拿它建工作区，
 * 相对路径会被解析成「相对宿主进程 cwd」——那是唯一一个用户以为 A、实际 B 的地方。
 */
export function planCreateSession({ repo, workdir, sessionId, preset, title } = {}) {
  const dir = String(workdir || '').trim()
  if (!dir) throw new TypeError('workdir is required（创建会话必须有绝对路径的工作目录）')
  // Windows 盘符 / UNC / POSIX 三种绝对路径都认
  const absolute = /^[a-zA-Z]:[\\/]/.test(dir) || /^\\\\/.test(dir) || /^\//.test(dir)
  if (!absolute) {
    throw new TypeError('workdir 必须是绝对路径：收到 ' + dir
      + '（相对路径会相对宿主进程的 cwd 解析，那不是你写的那个目录）')
  }
  const id = sessionId ? String(sessionId).trim() : sessionIdForRepo(repo)
  if (!ID_SAFE.test(id)) {
    throw new TypeError('sessionId 不合法（只允许小写字母 / 数字 / 连字符，且不以连字符开头）：' + id)
  }
  const chosen = String(preset || DEFAULT_CREATE_PRESET).trim()
  if (!chosen) throw new TypeError('preset 不能为空')
  return {
    sessionId: id,
    workdir: dir,
    preset: chosen,
    title: String(title || repo || id).trim(),
    repo: String(repo || '').trim(),
  }
}

/**
 * 把宿主返回值翻译成一条**说人话、能据以行动**的回执。
 *
 * 返回 `{ ok, sessionId?, code, reason?, reused? }`：
 *   - ok:true  → 会话可用（新建的或原本就在的，用 reused 区分）
 *   - ok:false → code 说明卡在哪一类，reason 说清「该做什么」
 *
 * 故意不抛异常：调用方是工具，工具应该把失败**当结果返回**，
 * 而不是让整个 turn 因为一个 TypeError 中断。
 */
export function interpretCreateResult({ sessionId, createResult, resolveResult } = {}) {
  const id = String(sessionId || '').trim()
  if (!id) return { ok: false, code: 'bad-input', reason: '没有 sessionId，无法创建' }

  // 已经存在：不覆盖，如实说「本来就有」
  if (createResult && createResult.exists) {
    return { ok: true, sessionId: id, reused: true, reason: '这个会话 id 已经存在，没有覆盖它' }
  }

  const error = createResult && createResult.error
  if (error) {
    const code = String(error.code || '')
    if (code === 'session/exists') {
      return { ok: true, sessionId: id, reused: true, reason: '这个会话 id 已经存在，没有覆盖它' }
    }
    return {
      ok: false,
      code: code || 'create-failed',
      reason: String(error.message || error) + '（宿主拒绝了创建，配置没有改动）',
    }
  }

  // 建完之后必须能解析出来 —— 「返回成功但拿不到 agent」是最难查的一种假成功。
  //
  // code 刻意用 created-but-unresolvable，而**不是**回传宿主的 session/not-found：
  // 两者都表示「拿不到」，但含义差很远 —— not-found 让人以为「从没建过，再试一次就好」，
  // 而这里已经建过了，再试只会得到第二个空壳。把宿主 code 放 detail 里保留线索。
  const resolved = resolveResult && resolveResult.agent
  if (!resolved) {
    const err = resolveResult && resolveResult.error
    return {
      ok: false,
      code: 'created-but-unresolvable',
      detail: err && err.code ? String(err.code) : undefined,
      reason: '宿主报告创建成功，但随后解析不到这个会话'
        + (err && err.message ? '：' + err.message : '')
        + '。这条不算成功，请到 GUI 确认会话是否真的出现。',
    }
  }

  return {
    ok: true,
    sessionId: id,
    reused: false,
    status: String(resolved.status || ''),
    reason: '会话已创建，可以直接绑守',
  }
}

/** 缺哪个宿主服务就点名报哪个 —— 不要用「宿主版本不支持」这种查不下去的说法。 */
export function missingServiceReason(missing) {
  const list = Array.isArray(missing) ? missing.filter(Boolean) : []
  if (list.length === 0) return ''
  return '宿主没有提供 ' + list.join(' / ')
    + '，无法创建会话。这不是配置问题：这个宿主版本不开放会话创建能力，'
    + '请在 GUI 里手动新建会话，再把它的 sessionId 填进守配置。'
}

/**
 * 宿主适配：把「探测 → 建工作区 → 建会话 → 拿 agent」这四步包起来。
 *
 * 关键约束：**每一步都现探**。宿主没提供某个服务时立刻停下并点名，
 * 不用 `try { ... } catch {}` 把失败吞成「返回 undefined 让上层猜」。
 */
export function createSessionCreator(ctx = {}) {
  function service(name) {
    if (ctx && typeof ctx.get === 'function') {
      try {
        const viaGet = ctx.get(name)
        if (viaGet) return viaGet
      } catch { /* 宿主 get 抛错就退回直接属性 */ }
    }
    // Cordis 代理对未 inject 的服务直接读属性会抛（cannot get property "X" without inject）：
    // 这里是「可选服务」，抛错必须按「没提供」处理，不能让探测本身把调用方打断。
    try { return ctx[name] } catch { return undefined }
  }

  return Object.freeze({
    /** 只探测，不改任何东西。用于「先看这台宿主到底能不能建」。 */
    capability() {
      const registry = service('workspaceRegistry')
      const controller = service('sessionController')
      const missing = []
      if (!registry || typeof registry.create !== 'function') missing.push('workspaceRegistry.create')
      if (!controller || typeof controller.create !== 'function') missing.push('sessionController.create')
      if (!controller || typeof controller.resolveAgent !== 'function') missing.push('sessionController.resolveAgent')
      return { ready: missing.length === 0, missing }
    },

    /**
     * 建一个会话。返回 `interpretCreateResult` 能理解的结构，不抛异常。
     *
     * 顺序是刻意的：先 resolveAgent 看它是否已经存在 —— 已存在就**不碰**，
     * 免得把用户正在用的会话按 workspaceId / preset 改写一遍。
     */
    async create(plan) {
      const capability = this.capability()
      if (!capability.ready) {
        return { createResult: { error: { code: 'host-capability-missing', message: missingServiceReason(capability.missing) } } }
      }
      const registry = service('workspaceRegistry')
      const controller = service('sessionController')

      // ① 已存在？只认「明确解析到 agent」。解析出错要区分 not-found 与其它错。
      let existing = null
      try {
        existing = await controller.resolveAgent(plan.sessionId)
      } catch (error) {
        existing = { error: { code: 'resolve-threw', message: String(error && error.message || error) } }
      }
      if (existing && existing.agent) {
        return { createResult: { exists: true }, resolveResult: existing }
      }
      const existingCode = String(existing && existing.error && existing.error.code || '')
      // 只有 not-found 才继续建；其它错误（鉴权、宿主内部错）应当原样上抛，不要硬建
      if (existingCode && existingCode !== 'session/not-found') {
        return { createResult: { error: { code: existingCode, message: '解析会话失败：' + String(existing.error.message || existingCode) } } }
      }

      // ② 建工作区（宿主用它的 id 把会话绑到那个目录）
      let workspace = null
      try {
        workspace = await registry.create(plan.workdir)
      } catch (error) {
        return { createResult: { error: { code: 'workspace-create-failed', message: '建工作区失败（' + plan.workdir + '）：' + String(error && error.message || error) } } }
      }
      const workspaceId = workspace && (workspace.id || workspace.workspaceId)
      if (!workspaceId) {
        return { createResult: { error: { code: 'workspace-no-id', message: '宿主建了工作区但没有返回 id，无法把会话绑上去' } } }
      }

      // ③ 建会话
      try {
        const created = await controller.create({ sessionId: plan.sessionId, workspaceId, agentPreset: plan.preset })
        if (created && created.error) return { createResult: created }
      } catch (error) {
        return { createResult: { error: { code: 'session-create-threw', message: '建会话抛错：' + String(error && error.message || error) } } }
      }

      // ④ 立刻解析回来 —— 「建了但拿不到」必须暴露，不能当成成功
      let after = null
      try {
        after = await controller.resolveAgent(plan.sessionId)
      } catch (error) {
        after = { error: { code: 'resolve-threw', message: String(error && error.message || error) } }
      }
      return { createResult: { ok: true, workspaceId }, resolveResult: after }
    },
  })
}

// ── 工具名冲突 ─────────────────────────────────────────────────────────
//
// DSH 的工具名在一个作用域里必须唯一：同名第二次 register 会抛
// `tool "x" is already registered`，而这个异常发生在插件 apply 中途时，
// cordis 会把整个插件回滚 —— 路由、工具、轮询一起消失，面板只剩 404。
//
// 2026-12-15 真机事故：`dsh-session-dm@0.5.1` 先注册了 `session_create`，
// 本插件后加载，16 条路由已经挂好，却在这个工具上抛错，整插件回滚；
// 状态文件里还留着「16 条路由成功」，watch_doctor 因此假绿。
//
// 所以建会话工具不能硬抢名字：首选名被占用就换 `superagent_session_create`；
// 两个都被占用时**跳过注册**（丢一个工具可以，丢整个插件不行），把原因写进状态。

/** 建会话工具的首选名：2.0.114 起的公开名字。 */
export const CREATE_TOOL_NAME = 'session_create'

/** 首选名被别的插件占用时的备用名：只在冲突时出现，不改变正常安装的工具名。 */
export const CREATE_TOOL_ALIAS = 'superagent_session_create'

/**
 * 注册建会话工具；撞名时自动让位，绝不因一个工具把整个插件带崩。
 *
 * @param {{get?: Function, register: Function}} tools - ctx.tools（旧宿主可能没有 get）。
 * @param {(name: string) => object} makeDefinition - 按名字生成工具定义（描述里可写明改名原因）。
 * @param {(plan: object) => void} [report] - 发生让位/跳过时回调，供状态与 doctor 落盘。
 * @returns {{name: string|null, alias: boolean, skipped: boolean, reason?: string}}
 */
export function registerCreateSessionTool(tools, makeDefinition, report = () => {}) {
  const probe = (name) => {
    if (!tools || typeof tools.get !== 'function') return false
    try {
      const found = tools.get(name)
      return found !== undefined && found !== null
    } catch {
      // 没有可用工具根时 get 会抛 TOOL_REGISTRY_UNAVAILABLE；
      // 这不等于「名字被占用」，交给 register 自己判。
      return false
    }
  }

  for (const name of [CREATE_TOOL_NAME, CREATE_TOOL_ALIAS]) {
    if (probe(name)) continue
    try {
      tools.register(makeDefinition(name))
      const plan = { name, alias: name !== CREATE_TOOL_NAME, skipped: false }
      if (plan.alias) report(plan)
      return plan
    } catch (error) {
      const message = String((error && error.message) || error)
      // 只吞「重名」这一种：schema 写错、宿主接口变了必须原样抛出去。
      // 不能用裸 `duplicate`：schema 报错里也可能带这个词（如 duplicate property），会被误吞。
      if (!/already registered|\bduplicate\s+(?:tool|name|registration)\b/i.test(message)) throw error
      // 探测与注册之间被抢：继续试下一个名字。
    }
  }

  const plan = {
    name: null,
    // 没有真正注册别名，只是两个名字都被占：alias 只在「改用备用名成功」时为 true。
    alias: false,
    skipped: true,
    reason: CREATE_TOOL_NAME + ' 与备用名 ' + CREATE_TOOL_ALIAS + ' 都已被其他插件注册',
  }
  report(plan)
  return plan
}

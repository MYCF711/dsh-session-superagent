// 会话创建：把「插件能建会话」钉成契约。
//
// 用户 2026-12-05 指出：工作区里有全套 MD 和 GitHub 仓库文件，却还要人工在 GUI 里
// 一个个新建会话 —— 这个能力应该由插件提供。
//
// 这里测的是规则本身（不需要真宿主）：id 生成、绝对路径校验、
// 以及**六种失败各自报什么**（不静默降级成「假装建好了」）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  sessionIdForRepo, planCreateSession, interpretCreateResult,
  missingServiceReason, createSessionCreator, DEFAULT_CREATE_PRESET,
  registerCreateSessionTool, CREATE_TOOL_NAME, CREATE_TOOL_ALIAS,
} from '../lib/rooms/session-create.js'

test('sessionIdForRepo：同样的仓库名得到同样的 id（可复现、可手填）', () => {
  assert.equal(sessionIdForRepo('MYCF711/dsh-session-superagent'), 'agent-mycf711-dsh-session-superagent')
  assert.equal(sessionIdForRepo('MYCF711/dsh-session-superagent'), 'agent-mycf711-dsh-session-superagent')
  assert.equal(sessionIdForRepo('gitee:o/r'), 'agent-gitee-o-r')
  // 空 / 全是分隔符要报错，不能静默返回一个空 id
  assert.throws(() => sessionIdForRepo(''), /repo is required/)
  assert.throws(() => sessionIdForRepo('///'), /没有可用字符/)
})

test('sessionIdForRepo：超长时截断但保持合法', () => {
  const id = sessionIdForRepo('a'.repeat(20) + '/' + 'b'.repeat(80))
  assert.ok(id.length <= 63, 'id 不能超长：' + id.length)
  assert.match(id, /^[a-z0-9][a-z0-9-]*$/, '截断后仍要合法：' + id)
})

test('planCreateSession：workdir 必须是绝对路径（相对路径会相对宿主 cwd 解析）', () => {
  assert.throws(() => planCreateSession({ repo: 'o/r', workdir: 'some/rel' }),
    /必须是绝对路径/)
  // 三种绝对路径都认
  for (const dir of ['D:\\a\\b', 'D:/a/b', '/posix/a', '\\\\server\\share']) {
    const plan = planCreateSession({ repo: 'o/r', workdir: dir })
    assert.equal(plan.workdir, dir)
  }
})

test('planCreateSession：默认 preset 是 standard（能干活，不是只读的 Hub）', () => {
  const plan = planCreateSession({ repo: 'o/r', workdir: 'D:/x' })
  assert.equal(plan.preset, DEFAULT_CREATE_PRESET)
  assert.equal(plan.preset, 'standard')
  // 显式指定就用指定的
  assert.equal(planCreateSession({ repo: 'o/r', workdir: 'D:/x', preset: 'shu' }).preset, 'shu')
})

test('planCreateSession：sessionId 非法字符要拦下来', () => {
  assert.throws(() => planCreateSession({ repo: 'o/r', workdir: 'D:/x', sessionId: 'a b' }), /不合法/)
  assert.throws(() => planCreateSession({ repo: 'o/r', workdir: 'D:/x', sessionId: '-lead' }), /不合法/)
})

test('interpretCreateResult：已存在就说「本来就有」，不假装新建成功', () => {
  const r = interpretCreateResult({ sessionId: 'x', createResult: { exists: true } })
  assert.equal(r.ok, true)
  assert.equal(r.reused, true)
  // 宿主用 session/exists 表达同一件事，也要认
  const r2 = interpretCreateResult({ sessionId: 'x', createResult: { error: { code: 'session/exists' } } })
  assert.equal(r2.ok, true)
  assert.equal(r2.reused, true)
})

test('interpretCreateResult：建了但解析不到 ⇒ 不算成功（最难查的假成功）', () => {
  const r = interpretCreateResult({
    sessionId: 'x',
    createResult: { ok: true, workspaceId: 'ws' },
    resolveResult: { error: { code: 'session/not-found', message: '没有' } },
  })
  assert.equal(r.ok, false, '拿不到 agent 绝不能算成功')
  assert.equal(r.code, 'created-but-unresolvable')
  assert.match(r.reason, /不算成功/)
})

test('interpretCreateResult：宿主拒绝创建时原样带回 code 与原因', () => {
  const r = interpretCreateResult({
    sessionId: 'x',
    createResult: { error: { code: 'session/quota', message: '会话数到上限' } },
  })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'session/quota')
  assert.match(r.reason, /会话数到上限/)
  assert.match(r.reason, /配置没有改动/)
})

test('createSessionCreator：宿主缺服务就点名，不静默失败', async () => {
  const c = createSessionCreator({})
  const cap = c.capability()
  assert.equal(cap.ready, false)
  assert.ok(cap.missing.includes('workspaceRegistry.create'))
  const out = await c.create({ sessionId: 'x', workdir: 'D:/x', preset: 'standard' })
  const r = interpretCreateResult({ sessionId: 'x', ...out })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'host-capability-missing')
  // 报的是具体服务名，不是「版本不支持」这种查不下去的说法
  assert.match(r.reason, /workspaceRegistry\.create/)
})

test('createSessionCreator：完整流程建出会话并解析回来', async () => {
  const calls = []
  const agents = new Map()
  const ctx = {
    workspaceRegistry: { async create(cwd) { calls.push(['workspace', cwd]); return { id: 'ws-1' } } },
    sessionController: {
      async resolveAgent(id) {
        calls.push(['resolve', id])
        return agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } }
      },
      async create({ sessionId, workspaceId, agentPreset }) {
        calls.push(['create', sessionId, workspaceId, agentPreset])
        agents.set(sessionId, { id: sessionId, status: 'idle' })
        return { ok: true }
      },
    },
  }
  const c = createSessionCreator(ctx)
  assert.equal(c.capability().ready, true)

  const out = await c.create({ sessionId: 'agent-x', workdir: 'D:/repo', preset: 'standard' })
  const r = interpretCreateResult({ sessionId: 'agent-x', ...out })
  assert.equal(r.ok, true)
  assert.equal(r.reused, false)
  // 参数要原样传到宿主，不能自己改写
  assert.deepEqual(calls.find((x) => x[0] === 'workspace'), ['workspace', 'D:/repo'])
  assert.deepEqual(calls.find((x) => x[0] === 'create'), ['create', 'agent-x', 'ws-1', 'standard'])
})

test('createSessionCreator：会话已存在时不覆盖、不重建工作区', async () => {
  const calls = []
  const ctx = {
    workspaceRegistry: { async create(cwd) { calls.push(['workspace', cwd]); return { id: 'ws-1' } } },
    sessionController: {
      async resolveAgent(id) { calls.push(['resolve', id]); return { agent: { id, status: 'idle' } } },
      async create() { calls.push(['create']); return { ok: true } },
    },
  }
  const out = await createSessionCreator(ctx).create({ sessionId: 'agent-x', workdir: 'D:/repo', preset: 'standard' })
  const r = interpretCreateResult({ sessionId: 'agent-x', ...out })
  assert.equal(r.ok, true)
  assert.equal(r.reused, true)
  assert.ok(!calls.some((x) => x[0] === 'create'), '不能覆盖已有会话')
  assert.ok(!calls.some((x) => x[0] === 'workspace'), '已存在就不该再建工作区')
})

test('createSessionCreator：解析阶段的非 not-found 错误要上抛，不硬建', async () => {
  const ctx = {
    workspaceRegistry: { async create() { return { id: 'ws' } } },
    sessionController: {
      async resolveAgent() { return { error: { code: 'auth/denied', message: '没权限' } } },
      async create() { throw new Error('不该走到这里') },
    },
  }
  const out = await createSessionCreator(ctx).create({ sessionId: 'x', workdir: 'D:/x', preset: 'standard' })
  const r = interpretCreateResult({ sessionId: 'x', ...out })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'auth/denied')
})

test('missingServiceReason：空链返回空串，不产生半句话', () => {
  assert.equal(missingServiceReason([]), '')
  assert.equal(missingServiceReason(null), '')
  assert.match(missingServiceReason(['a', 'b']), /a \/ b/)
})

// 2026-12-15 真机事故：`dsh-session-dm@0.5.1` 先注册了 `session_create`，
// 本插件后加载，`ctx.tools.register` 抛 "already registered" →
// cordis 回滚整个插件（连已挂好的 16 条路由一起没）。这组用例钉住「撞名只让位、不炸插件」。

function fakeTools({ taken = [], failWith = {} } = {}) {
  const registered = []
  return {
    registered,
    get(name) { return taken.includes(name) ? { name } : undefined },
    register(tool) {
      if (failWith[tool.name]) throw new Error(failWith[tool.name])
      if (registered.some((item) => item.name === tool.name)) {
        throw new Error('tool "' + tool.name + '" is already registered')
      }
      registered.push(tool)
    },
  }
}

test('registerCreateSessionTool：原名可用时行为不变（注册原名、不回调）', () => {
  const tools = fakeTools()
  const reports = []
  const plan = registerCreateSessionTool(tools, (name) => ({ name }), (r) => reports.push(r))
  assert.deepEqual(plan, { name: CREATE_TOOL_NAME, alias: false, skipped: false })
  assert.deepEqual(tools.registered.map((tool) => tool.name), [CREATE_TOOL_NAME])
  assert.equal(reports.length, 0, '正常安装不该产生撞名告警')
})

test('registerCreateSessionTool：原名被占时改注册备用名，并把原因报出来', () => {
  const tools = fakeTools({ taken: [CREATE_TOOL_NAME] })
  const reports = []
  const plan = registerCreateSessionTool(tools, (name) => ({ name }), (r) => reports.push(r))
  assert.deepEqual(plan, { name: CREATE_TOOL_ALIAS, alias: true, skipped: false })
  assert.deepEqual(tools.registered.map((tool) => tool.name), [CREATE_TOOL_ALIAS])
  assert.equal(reports.length, 1)
  assert.equal(reports[0].name, CREATE_TOOL_ALIAS)
})

test('registerCreateSessionTool：get 看不到但 register 仍撞名（竞态）也要让位', () => {
  const tools = fakeTools({ failWith: { [CREATE_TOOL_NAME]: 'tool "' + CREATE_TOOL_NAME + '" is already registered' } })
  const reports = []
  const plan = registerCreateSessionTool(tools, (name) => ({ name }), (r) => reports.push(r))
  assert.equal(plan.name, CREATE_TOOL_ALIAS)
  assert.equal(plan.skipped, false)
  assert.deepEqual(tools.registered.map((tool) => tool.name), [CREATE_TOOL_ALIAS])
  assert.equal(reports.length, 1)
})

test('registerCreateSessionTool：两个名字都被占就跳过，绝不让插件回滚', () => {
  const tools = fakeTools({ taken: [CREATE_TOOL_NAME, CREATE_TOOL_ALIAS] })
  const reports = []
  const plan = registerCreateSessionTool(tools, (name) => ({ name }), (r) => reports.push(r))
  assert.equal(plan.skipped, true)
  assert.equal(plan.name, null, '跳过时不能谎报一个已注册的名字')
  assert.equal(tools.registered.length, 0, '两个名字都占着就不注册，但也不能抛')
  assert.equal(reports.length, 1)
  assert.equal(reports[0].skipped, true)
})

test('registerCreateSessionTool：非重名错误必须原样抛出，不能被当成撞名吞掉', () => {
  const tools = fakeTools({ failWith: { [CREATE_TOOL_NAME]: 'schema invalid: parameters' } })
  assert.throws(() => registerCreateSessionTool(tools, (name) => ({ name })), /schema invalid/)
})

// 盲审 A 组 F1：裸 /duplicate/ 会把 schema 里的 "duplicate property" 当撞名吞掉，改判据后必须上抛。
test('registerCreateSessionTool：schema 报错里带 duplicate 也要原样抛出', () => {
  const tools = fakeTools({ failWith: { [CREATE_TOOL_NAME]: 'duplicate property "repo" in parameters schema' } })
  assert.throws(() => registerCreateSessionTool(tools, (name) => ({ name })), /duplicate property/)
  assert.deepEqual(tools.registered, [], '不能改注册别名把 schema 错误藏起来')
})

// 维护者补充（PR #228 采纳时）：旧宿主没有 tools.get / get 会抛时，不能被误判成「名字被占」。
test('registerCreateSessionTool：get 抛 TOOL_REGISTRY_UNAVAILABLE 时仍注册原名', () => {
  const registered = []
  const tools = {
    get() { throw new Error('TOOL_REGISTRY_UNAVAILABLE') },
    register(tool) { registered.push(tool.name) },
  }
  const plan = registerCreateSessionTool(tools, (name) => ({ name }))
  assert.deepEqual(plan, { name: CREATE_TOOL_NAME, alias: false, skipped: false })
  assert.deepEqual(registered, [CREATE_TOOL_NAME])
})

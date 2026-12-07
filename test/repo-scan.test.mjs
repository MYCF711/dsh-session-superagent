// 未挂守仓库扫描（`watch_doctor` 第 7 段）—— 只读诊断的验收。
//
// 为什么这些用例必须是**离线注入桩**而不是打真机：这段的整个卖点是「不漏」，
// 而漏掉时不会有任何东西变红。桩把这些性质钉死：
//   ① 只报「未挂守 + 有 open + 发起者不是我」的第 2 个仓库；
//   ② 自己发起的残留不与外部待办混在一起（真机犯过的错）；
//   ③ API 失败要降级，不能抛；
//   ④ 调用期间**没有任何写请求**、状态文件 mtime 不变（doctor 的只读承诺）。
import assert from 'node:assert/strict'
import test from 'node:test'
import { statSync } from 'node:fs'
import { join } from 'node:path'

import { tempDir, assertTempStateDir } from './fixtures/tmpdir.mjs'

const STATE_DIR = tempDir('zhuli-repo-scan-')
process.env.DSH_SUPERAGENT_STATE = STATE_DIR
process.env.DSH_SUPERAGENT_NO_POLL = '1'
process.env.DSH_SUPERAGENT_OFFLINE = '1'
process.env.DSH_SUPERAGENT_UPDATE_OFFLINE = '1'
assertTempStateDir('repo-scan.test.mjs')

const bag = []
const mod = await import('../lib/index.js?repo-scan=' + Date.now())
mod.apply({
  tools: { register: (tool) => bag.push(tool) },
  webServer: { register: () => () => {} },
  agents: { get: () => null, currentInitiator: () => ({ id: 'session-repo-scan' }) },
  get: () => null, on() {}, effect: (fn) => fn(), inject: () => {},
})
const doctor = bag.find((tool) => tool.name === 'watch_doctor')
assert.ok(doctor, 'watch_doctor 必须注册')

const ME = 'me-bot'
const REPO_LIST_JQ_HINT = 'user/repos?sort=pushed'

/** 造一个「仓库列表」的 NDJSON 输出（与 `--paginate --jq '.[] | {…}'` 同形）。 */
function repoListLines(rows) {
  return rows.map((row) => JSON.stringify({
    full_name: row.repo,
    push: row.push !== false,
    fork: row.fork === true,
    archived: row.archived === true,
    disabled: row.disabled === true,
  })).join(String.fromCharCode(10))
}

/** 造一批 GraphQL 结果（`viewer.login` + 每个仓库的 issues/pullRequests）。 */
function graphqlPayload(counts) {
  const data = { viewer: { login: ME } }
  counts.forEach((row, index) => {
    const conn = (items) => ({
      totalCount: items.length,
      nodes: items.map((item) => ({ number: item.number, title: item.title || '', author: item.author === null ? null : { login: item.author } })),
    })
    data['r' + index] = {
      nameWithOwner: row.repo,
      issues: conn(row.issues || []),
      // 注意：GraphQL 的 issues 不含 PR —— 桩也照这个真实口径造，否则测不出「只查 issues 会少算一半」
      pullRequests: conn(row.prs || []),
    }
  })
  return JSON.stringify({ data })
}

/** 一次扫描的桩：`list` 是仓库列表，`counts` 是每个仓库的 open 明细。 */
function stubExec({ list, counts, listFail = false, graphqlFail = false, calls = [] }) {
  return async (argv, options = {}) => {
    calls.push({ argv: [...argv], input: options.input })
    if (argv.some((one) => String(one).includes(REPO_LIST_JQ_HINT))) {
      if (listFail) return { code: 1, stdout: '', stderr: 'HTTP 401: Bad credentials' }
      return { code: 0, stdout: repoListLines(list), stderr: '' }
    }
    if (argv[1] === 'graphql') {
      if (graphqlFail) return { code: 1, stdout: '', stderr: 'GraphQL: Something went wrong' }
      // 从查询里把别名对应的仓库名按顺序捞出来（顺序即 list 里被扫的顺序）。
      // 注意 stdin 是 JSON（`{"query":"…"}`），引号在里面被转义过 —— 先 parse 再匹配。
      let query = ''
      try { query = String(JSON.parse(String(options.input || '{}')).query || '') } catch { query = '' }
      const asked = [...query.matchAll(/repository\(owner: "([^"]+)", name: "([^"]+)"\)/g)]
        .map((m) => m[1] + '/' + m[2])
      const mine = counts.filter((row) => asked.includes(row.repo))
      return { code: 0, stdout: graphqlPayload(mine), stderr: '' }
    }
    return { code: 0, stdout: '', stderr: '' }
  }
}

async function withExec(fn, run) {
  const restore = mod.__test.setRepoScanExec(fn)
  try {
    return await run()
  } finally {
    restore()
  }
}

function parseDoctor(text) {
  return JSON.parse(text)
}

test('未挂守扫描：三个有权限仓库里只报「未挂守 + 有 open 条目」的那一个', async () => {
  // 已挂守：watched/covered（不该被查）
  // 未挂守 + 有 open：unwatched-open（唯一该被报的）
  // 未挂守 + 无 open：unwatched-empty（查了但什么都不该说）
  await mod.__test.writeState({
    ...mod.__test.readState(),
    watchers: {
      'watched/covered#session-repo-scan': {
        id: 'watched/covered#session-repo-scan',
        repo: 'watched/covered',
        provider: 'github',
        kind: 'issue',
        sessionId: 'session-repo-scan',
        intervalSec: 60,
        enabled: false,
      },
    },
  })

  const calls = []
  const exec = stubExec({
    calls,
    list: [
      { repo: 'watched/covered' },
      { repo: 'acme/unwatched-open' },
      { repo: 'acme/unwatched-empty' },
      // 干扰项：fork / archived / 无 push 权限，一律不该进入扫描
      { repo: 'acme/a-fork', fork: true },
      { repo: 'acme/an-archive', archived: true },
      { repo: 'acme/a-disabled', disabled: true },
      { repo: 'acme/read-only', push: false },
    ],
    counts: [
      {
        repo: 'acme/unwatched-open',
        issues: [{ number: 7, author: 'someone-else' }],
        prs: [{ number: 8, author: 'someone-else' }],
      },
      { repo: 'acme/unwatched-empty' },
      { repo: 'watched/covered', issues: [{ number: 1, author: 'someone-else' }] },
    ],
  })

  await withExec(exec, async () => {
    const json = parseDoctor(await doctor.execute({ format: 'json' }))
    const scan = json.repoScan
    assert.ok(scan, 'format=json 必须带 repoScan（结构化消费方不解析中文文案）')
    assert.equal(scan.scanned, true)
    assert.equal(scan.covered, 3, '只有 push 权限且非 fork/archived/disabled 的三个进统计：' + JSON.stringify(scan))
    assert.equal(scan.watched, 1)
    assert.equal(scan.unwatched, 2)
    assert.deepEqual(scan.external.map((row) => row.repo), ['acme/unwatched-open'],
      '只该报未挂守且有 open 的那一个：' + JSON.stringify(scan.external))
    assert.equal(scan.external[0].issues, 1)
    assert.equal(scan.external[0].prs, 1, 'GraphQL 的 issues 不含 PR —— 分开查才拿到这 1 条')
    assert.equal(scan.external[0].items[0].author, 'someone-else')
    assert.deepEqual(scan.selfOnly, [], '没有自己发起的残留')
    // 已挂守的仓库一次都不该被查（省配额）
    const asked = calls.filter((call) => call.argv[1] === 'graphql').map((call) => String(call.input)).join(' ')
    assert.ok(!asked.includes('watched/covered'), '已挂守的仓库不该进 GraphQL 查询：' + asked.slice(0, 200))
  })
})

test('未挂守扫描：自己发起的残留与「别人在等你」分开呈现，不混在一起', async () => {
  await mod.__test.writeState({ ...mod.__test.readState(), watchers: {} })
  const exec = stubExec({
    list: [{ repo: 'acme/external' }, { repo: 'acme/my-leftover' }],
    counts: [
      // 外部用户发起的：这是真待办
      { repo: 'acme/external', issues: [{ number: 3, author: 'Zey0829' }], prs: [{ number: 4, author: 'Zey0829' }] },
      // 我自己发起的：项目会话留下没合并的残留
      { repo: 'acme/my-leftover', issues: [{ number: 9, author: ME }], prs: [{ number: 10, author: ME }] },
    ],
  })
  await withExec(exec, async () => {
    const text = String(await doctor.execute({}))
    const json = parseDoctor(await doctor.execute({ format: 'json' }))
    assert.deepEqual(json.repoScan.external.map((row) => row.repo), ['acme/external'])
    assert.deepEqual(json.repoScan.selfOnly.map((row) => row.repo), ['acme/my-leftover'],
      '自己发起的必须落到 selfOnly：' + JSON.stringify(json.repoScan.selfOnly))
    // 文案上也要分段：外部那段给可抄的 watch_start，残留那段只报数量
    assert.match(text, /外部待处理 1 个仓库/)
    assert.match(text, /watch_start repo=acme\/external/)
    assert.match(text, /自己发起的残留 1 个仓库 \/ 2 条/)
    assert.doesNotMatch(text.slice(text.indexOf('只有自己发起的残留')), /watch_start repo=acme\/my-leftover/,
      '残留段不该给 watch_start（那不是别人在等你）')
  })
})

test('未挂守扫描：API 失败时降级，不抛异常，也不把「没查成」说成「没有问题」', async () => {
  await mod.__test.writeState({ ...mod.__test.readState(), watchers: {} })
  // ① 拉仓库列表就失败
  await withExec(stubExec({ list: [], counts: [], listFail: true }), async () => {
    const text = String(await doctor.execute({}))
    const json = parseDoctor(await doctor.execute({ format: 'json' }))
    assert.equal(json.repoScan.scanned, false)
    assert.match(String(json.repoScan.reason), /拉「我有权限的仓库」失败/)
    assert.match(text, /未挂守扫描：跳过/)
    // 既有段落不能因此消失
    assert.match(text, /面板接口挂载|还没有挂载记录/)
  })
  // ② 列表成功但 GraphQL 全失败
  await withExec(stubExec({ list: [{ repo: 'acme/x' }], counts: [], graphqlFail: true }), async () => {
    const json = parseDoctor(await doctor.execute({ format: 'json' }))
    assert.equal(json.repoScan.scanned, false, '一次都没查成时必须 scanned=false，不能报「没有外部待办」')
    assert.match(String(json.repoScan.reason), /GraphQL/)
    assert.ok(Array.isArray(json.checks) && json.checks.length > 0, '其它自检段落仍然要在')
  })
  // ③ 桩直接抛异常：也不能冒泡到工具层
  await withExec(() => { throw new Error('boom') }, async () => {
    const json = parseDoctor(await doctor.execute({ format: 'json' }))
    assert.equal(json.repoScan.scanned, false)
    assert.match(String(json.repoScan.reason), /内部错误/)
  })
})

test('未挂守扫描：单仓库查询失败只跳过它，计入 failed，不让整段失败', async () => {
  await mod.__test.writeState({ ...mod.__test.readState(), watchers: {} })
  const base = stubExec({
    list: [{ repo: 'acme/ok' }, { repo: 'acme/gone' }],
    counts: [{ repo: 'acme/ok', issues: [{ number: 2, author: 'outsider' }] }],
  })
  // 让 acme/gone 那一批少返回一条：GraphQL 对不可见仓库就是 data 里没有它
  const exec = async (argv, options = {}) => base(argv, options)
  await withExec(exec, async () => {
    const json = parseDoctor(await doctor.execute({ format: 'json' }))
    const scan = json.repoScan
    assert.equal(scan.scanned, true, '部分失败不能整段判死')
    assert.deepEqual(scan.external.map((row) => row.repo), ['acme/ok'])
    assert.deepEqual(scan.failed, ['acme/gone'], '拿不到数据的仓库要单独计：' + JSON.stringify(scan.failed))
    const text = String(await doctor.execute({}))
    assert.match(text, /1 个仓库查询失败（不影响其它结果）/)
  })
})

test('未挂守扫描是只读的：调用期间没有任何写请求，状态文件 mtime 不变', async () => {
  await mod.__test.writeState({ ...mod.__test.readState(), watchers: {} })
  const stateFile = join(STATE_DIR, 'watchers.json')
  const before = statSync(stateFile).mtimeMs
  const calls = []
  const exec = stubExec({
    calls,
    list: [{ repo: 'acme/ro' }],
    counts: [{ repo: 'acme/ro', issues: [{ number: 1, author: 'outsider' }] }],
  })
  await withExec(exec, async () => {
    await doctor.execute({})
    await doctor.execute({ format: 'json' })
  })
  assert.ok(calls.length > 0, '桩必须真的被调用过，否则这条断言是空的')
  for (const call of calls) {
    const argv = call.argv.join(' ')
    assert.doesNotMatch(argv, /-X|--method/i, '只读：不许出现写方法：' + argv)
    assert.doesNotMatch(argv, /\b(POST|PATCH|PUT|DELETE)\b/, '只读：不许出现写方法：' + argv)
    // gh api 默认 GET；graphql 从 stdin 读一个 query —— 两者都不带写方法
    assert.ok(argv.includes('api'), '只该走 gh api：' + argv)
    if (call.input !== undefined) {
      const body = JSON.parse(String(call.input))
      assert.ok(String(body.query || '').trimStart().startsWith('query'), 'GraphQL 只许 query，不许 mutation')
    }
  }
  assert.equal(statSync(stateFile).mtimeMs, before,
    '只读承诺：watch_doctor 的未挂守扫描不许写状态文件')
})

test('未挂守扫描：指定 repo 时跳过（单仓排障不该付全账号扫描的代价）', async () => {
  await mod.__test.writeState({
    ...mod.__test.readState(),
    watchers: {
      'acme/one#session-repo-scan': {
        id: 'acme/one#session-repo-scan',
        repo: 'acme/one',
        provider: 'github',
        kind: 'issue',
        sessionId: 'session-repo-scan',
        intervalSec: 60,
        enabled: false,
      },
    },
  })
  const calls = []
  await withExec(stubExec({ calls, list: [{ repo: 'acme/one' }], counts: [] }), async () => {
    const json = parseDoctor(await doctor.execute({ repo: 'acme/one', format: 'json' }))
    assert.equal(json.repoScan, null, '指定 repo 时不出这一段')
  })
  assert.equal(calls.length, 0, '指定 repo 时一次 API 都不该发：' + JSON.stringify(calls))
})

test('未挂守扫描：结果有上限，超出的汇总成「另有 N 个」', async () => {
  await mod.__test.writeState({ ...mod.__test.readState(), watchers: {} })
  const list = []
  const counts = []
  for (let i = 0; i < 12; i += 1) {
    const repo = 'acme/open-' + i
    list.push({ repo })
    counts.push({ repo, issues: [{ number: i + 1, author: 'outsider-' + i }] })
  }
  await withExec(stubExec({ list, counts }), async () => {
    const text = String(await doctor.execute({}))
    const json = parseDoctor(await doctor.execute({ format: 'json' }))
    assert.equal(json.repoScan.external.length, 12, 'JSON 里给全量（消费方自己决定怎么展示）')
    assert.match(text, /外部待处理 12 个仓库/)
    assert.match(text, /另有 2 个仓库也有外部待处理/, '文本只列 10 个，其余汇总')
    assert.equal((text.match(/watch_start repo=/g) || []).length, 10, '最多给 10 条可抄的命令')
  })
})

test('未挂守扫描：只挂了 PR 守的仓库要指出 issue 没人看', async () => {
  await mod.__test.writeState({
    ...mod.__test.readState(),
    watchers: {
      'pr:acme/half#session-repo-scan': {
        id: 'pr:acme/half#session-repo-scan',
        repo: 'acme/half',
        provider: 'github',
        kind: 'pr',
        sessionId: 'session-repo-scan',
        intervalSec: 60,
        enabled: false,
      },
    },
  })
  await withExec(stubExec({
    list: [{ repo: 'acme/half' }],
    counts: [{ repo: 'acme/half', issues: [{ number: 5, author: 'outsider' }], prs: [{ number: 6, author: 'outsider' }] }],
  }), async () => {
    const json = parseDoctor(await doctor.execute({ format: 'json' }))
    assert.deepEqual(json.repoScan.partial.map((row) => row.repo), ['acme/half'])
    assert.equal(json.repoScan.partial[0].issues, 1)
    const text = String(await doctor.execute({}))
    assert.match(text, /只挂了 PR 守、issue 没人看：acme\/half/)
  })
})

// GitLab（含自建实例）仓库写法的单元测试：不联网，只测纯函数。
//
// 为什么单列：`parseRepoSpec` 是工具、HTTP 路由、面板共用的**唯一**写法解析器。
// 一旦把 GitLab 地址解析成 github 仓库，轮询会静默 404 —— 症状是「守建好了，
// 但永远不叫」，比直接报错难查得多。自建实例/嵌套组还多一层 host 与路径段规则。
import assert from 'node:assert/strict'
import test from 'node:test'

import { DEFAULT_ACK_LABEL_GITEE } from '../lib/gitee.js'
import { DEFAULT_ACK_LABEL_GITLAB } from '../lib/gitlab.js'
import { DEFAULT_ACK_LABEL, defaultAckLabelFor, formatWatchText, parseRepoSpec, statusView } from '../lib/watch.js'

const GITLAB = (repo, host) => ({ ok: true, provider: 'gitlab', repo, host, spec: 'gitlab:' + host + '/' + repo })

test('parseRepoSpec：GitLab 各种写法（前缀 / 自建 host / 协议 / 网页 URL / 嵌套组）', () => {
  const cases = [
    // ——— 既有 github/gitee 写法必须逐字段不变（返回对象没有新的 host 键）———
    ['owner/name', { ok: true, provider: 'github', repo: 'owner/name', spec: 'owner/name' }],
    ['github:owner/name', { ok: true, provider: 'github', repo: 'owner/name', spec: 'owner/name' }],
    ['gitee:owner/name', { ok: true, provider: 'gitee', repo: 'owner/name', spec: 'gitee:owner/name' }],
    ['gitee：owner/name', { ok: true, provider: 'gitee', repo: 'owner/name', spec: 'gitee:owner/name' }],
    ['https://github.com/owner/name', { ok: true, provider: 'github', repo: 'owner/name', spec: 'owner/name' }],
    ['https://gitee.com/owner/name.git', { ok: true, provider: 'gitee', repo: 'owner/name', spec: 'gitee:owner/name' }],
    ['https://github.com/owner/name/issues/3', { ok: true, provider: 'github', repo: 'owner/name', spec: 'owner/name' }],

    // ——— gitlab：默认 gitlab.com，组/项目两段 ———
    ['gitlab:group/proj', GITLAB('group/proj', 'gitlab.com')],
    ['gitlab：group/proj', GITLAB('group/proj', 'gitlab.com')],
    ['gitlab://gitlab.com/group/proj', GITLAB('group/proj', 'gitlab.com')],

    // ——— 嵌套组（GitLab 特有），2..10 段 ———
    ['gitlab:group/sub/proj', GITLAB('group/sub/proj', 'gitlab.com')],
    ['gitlab:a/b/c/d/e/f/g/h/i/j', GITLAB('a/b/c/d/e/f/g/h/i/j', 'gitlab.com')],

    // ——— 前缀显式 host：首段含 `.` 或 `:端口` ———
    ['gitlab:gitlab.example.com/group/proj', GITLAB('group/proj', 'gitlab.example.com')],
    ['gitlab:code.corp.example:8443/group/sub/proj', GITLAB('group/sub/proj', 'code.corp.example:8443')],
    ['gitlab:localhost:8080/group/proj', GITLAB('group/proj', 'localhost:8080')],
    // 两段时优先按 group/proj：组名带点是合法命名空间，不能静默吞成实例名。
    ['gitlab:my.group/proj', GITLAB('my.group/proj', 'gitlab.com')],

    // ——— gitlab:// 协议写法（自建实例）———
    ['gitlab://gitlab.corp.example/group/sub/proj', GITLAB('group/sub/proj', 'gitlab.corp.example')],
    ['gitlab://GitLab.Corp.Example/Group/Proj', GITLAB('Group/Proj', 'gitlab.corp.example')],
    ['gitlab://code.corp.example:8443/group/proj', GITLAB('group/proj', 'code.corp.example:8443')],

    // ——— https URL：gitlab.com 与首个主机标签恰好是 gitlab 的自建实例 ———
    ['https://gitlab.com/group/proj', GITLAB('group/proj', 'gitlab.com')],
    ['https://GitLab.Example.com/Group/Proj', GITLAB('Group/Proj', 'gitlab.example.com')],
    ['https://gitlab.corp.example/group/sub/proj', GITLAB('group/sub/proj', 'gitlab.corp.example')],
    ['https://gitlab.corp.example:8443/g/p', GITLAB('g/p', 'gitlab.corp.example:8443')],

    // ——— URL 尾巴：`/-/`、/issues/、/merge_requests/、.git、尾斜杠、查询串/锚点 ———
    ['https://gitlab.com/group/proj/-/issues/3', GITLAB('group/proj', 'gitlab.com')],
    ['https://gitlab.com/group/proj/-/merge_requests/7', GITLAB('group/proj', 'gitlab.com')],
    ['https://gitlab.com/group/sub/proj/issues/3', GITLAB('group/sub/proj', 'gitlab.com')],
    ['https://gitlab.com/group/proj/merge_requests/7', GITLAB('group/proj', 'gitlab.com')],
    ['https://gitlab.com/group/proj.git', GITLAB('group/proj', 'gitlab.com')],
    ['https://gitlab.com/group/proj/', GITLAB('group/proj', 'gitlab.com')],
    ['https://gitlab.com/group/proj?foo=bar#readme', GITLAB('group/proj', 'gitlab.com')],
    ['gitlab://gitlab.corp.example/group/proj/-/issues/3#note', GITLAB('group/proj', 'gitlab.corp.example')],
    // 无协议写法同样要剥网页尾巴：不剥会把 issues/3 当成 repo 的一部分（每轮 404 的死守）。
    ['gitlab:gitlab.example.com/group/proj/issues/3', GITLAB('group/proj', 'gitlab.example.com')],
    ['gitlab:group/proj/merge_requests/7', GITLAB('group/proj', 'gitlab.com')],
  ]
  for (const [input, expected] of cases) {
    assert.deepEqual(parseRepoSpec(input), expected, '写法：' + input)
  }
})

test('parseRepoSpec：GitLab 走 http 自建实例（前缀 + 协议 / http URL）', () => {
  const httpLab = (repo, host) => ({ ok: true, provider: 'gitlab', repo, host, scheme: 'http', spec: 'gitlab:http://' + host + '/' + repo })
  const cases = [
    ['gitlab:http://10.190.128.13/ChinaUnicomBigData/aikingsguard/akg-gr', httpLab('ChinaUnicomBigData/aikingsguard/akg-gr', '10.190.128.13')],
    ['gitlab:http://code.corp.example:8080/group/proj', httpLab('group/proj', 'code.corp.example:8080')],
    ['http://10.190.128.13/ChinaUnicomBigData/aikingsguard/akg-gr', httpLab('ChinaUnicomBigData/aikingsguard/akg-gr', '10.190.128.13')],
    ['http://10.190.128.13/group/proj/-/issues/3', httpLab('group/proj', '10.190.128.13')],
  ]
  const known = { gitlabHosts: ['10.190.128.13', 'code.corp.example:8080'] }
  for (const [input, expected] of cases) {
    // 裸 http URL 的 host 必须是已配凭证的实例（与 https 同规则：不靠猜）
    assert.deepEqual(parseRepoSpec(input, known), expected, '写法：' + input)
  }
  // 没配过凭证的裸 http URL 不猜成 GitLab
  assert.equal(parseRepoSpec('http://10.190.128.13/group/proj').ok, false)
  // https 显式写出来时不带 scheme 键（与既有断言一致），spec 仍是 gitlab:host/repo
  assert.deepEqual(parseRepoSpec('gitlab:https://gitlab.com/group/proj'), GITLAB('group/proj', 'gitlab.com'))
})

test('parseRepoSpec：GitLab 非法写法必须整条拒绝（不能猜成别的仓库）', () => {
  const bad = [
    '',
    '   ',
    'gitlab:group',                          // 只有一段：没有项目
    'gitlab:gitlab.example.com',              // 只有 host
    'gitlab://gitlab.example.com',            // 同上，协议写法
    'gitlab:///group/proj',                   // 缺 host
    'gitlab:a/b/c/d/e/f/g/h/i/j/k',           // 11 段，超过 GitLab 上限
    'https://gitlab.com/a/b/c/d/e/f/g/h/i/j/k',
    'gitlab:group/pro j',                     // 空格
    'gitlab:group/proj@1',                    // 字符类外
    'gitlab:group/../proj',                   // 路径段是 ..
    'gitlab:./proj',                          // 路径段是 .
    'gitlab:group/..',
    'gitlab://gitlab_example.com/group/proj', // 下划线不是合法 host
    'gitlab:gitlab_example.com/group/proj',   // 前缀显式 host 同样要校验
    'gitlab:gitlab.example.com:99999/g/p',    // 端口越界：与 isGitlabHost 同一份范围规则
    'gitlab:gitlab.example.com:0/g/p',        // 0 端口同样非法
    'gitlab://git lab.com/group/proj',        // host 里不许有空格
    'gitlab://-bad.example/group/proj',       // host 不能以短横线开头
    'gitlab://gitlab.example.com./group/proj',// host 不能以点结尾
    'gitlab://https://gitlab.com/group/proj', // host 里不许带协议
    'https://notgitlab.example.com/group/proj', // 首标签不是 gitlab → 不猜
    'https://example.com/group/proj',
  ]
  for (const input of bad) {
    const res = parseRepoSpec(input)
    assert.equal(res.ok, false, '写法应被拒绝：' + input)
    assert.equal(typeof res.error, 'string', '拒绝时必须给可读原因：' + input)
    assert.ok(res.error.length > 0)
  }
})

test('parseRepoSpec：未知 URL 域名的报错要同时说清三家 provider 与自建 GitLab 写法', () => {
  const { ok, error } = parseRepoSpec('https://example.com/group/proj')
  assert.equal(ok, false)
  for (const token of ['github', 'gitee', 'GitLab', 'gitlab:host/group/proj']) {
    assert.ok(String(error).includes(token), '报错缺少 ' + token + '：' + error)
  }
  // 一句话、不带换行：这段会原样出现在工具输出里。
  assert.ok(!String(error).includes('\n'))
})

test('parseRepoSpec：GitLab 不吞掉 github/gitee 的既有前缀语义', () => {
  // 老代码把 `gitee:` 以外的非 github provider 都拼成 `gitee:`；新增 gitlab 不能改变这两家。
  assert.equal(parseRepoSpec('gitee:owner/name').spec, 'gitee:owner/name')
  assert.equal(parseRepoSpec('github:owner/name').spec, 'owner/name')
  assert.equal(Object.prototype.hasOwnProperty.call(parseRepoSpec('owner/name'), 'host'), false, 'github 解析结果不许新增 host 字段')
  assert.equal(Object.prototype.hasOwnProperty.call(parseRepoSpec('gitee:owner/name'), 'host'), false, 'gitee 解析结果不许新增 host 字段')
})

test('defaultAckLabelFor：GitLab 用自己的默认标签，且不与 github/gitee 串用自定义值', () => {
  // GitLab 允许半角冒号（Gitee 不允许），所以默认标签与 GitHub 同名。
  assert.equal(DEFAULT_ACK_LABEL_GITLAB, '主理鱼:已处理')
  assert.equal(defaultAckLabelFor('gitlab', undefined), DEFAULT_ACK_LABEL_GITLAB)
  assert.equal(defaultAckLabelFor('gitlab', {}), DEFAULT_ACK_LABEL_GITLAB)
  assert.equal(defaultAckLabelFor('gitlab', { gitlab: 'team:done' }), 'team:done')
  assert.equal(defaultAckLabelFor('gitlab', { github: 'gh:done' }), DEFAULT_ACK_LABEL_GITLAB, '不能拿 github 的自定义值')
  assert.equal(defaultAckLabelFor('github', { gitlab: 'gl:done' }), DEFAULT_ACK_LABEL)
  assert.equal(defaultAckLabelFor('gitee', {}), DEFAULT_ACK_LABEL_GITEE)
  assert.equal(defaultAckLabelFor('gitee', { gitee: 'gitee-done' }), 'gitee-done')
})

// 这份键清单是 GitLab 之前 statusView watcher 投影的**形状快照**：
// 新增 provider/host 时，github/gitee 的 JSON 必须一个键都不多、一个键都不少
// （消费方拿这份 JSON 做 ETag 与缓存，多一个键就会换来一次无意义的刷新）。
const WATCHER_KEYS_BEFORE_GITLAB = [
  'ackLabel', 'activeHours', 'allowAuthors', 'assignee', 'batchLimit', 'cursor', 'deferReason',
  'enabled', 'executionMode', 'ignoreLabels', 'intervalSec', 'isolateKeepDays', 'isolated', 'labels',
  'lastDeferred', 'lastError', 'lastErrorKind', 'lastPoll', 'lastWake', 'maxIsolated', 'maxWakesPerHour',
  'observe', 'onlyAssigned', 'onlyNewComments', 'priority', 'provider', 'repo', 'sessionId',
  'sessionMaxWakes', 'silentWakes', 'workdir',
]

test('statusView：GitLab 投影 provider/host/ackLabel，github+gitee 的 JSON 零漂移', () => {
  const options = { defaultAckLabels: { github: 'gh:done', gitee: 'gitee-done', gitlab: 'gl:done' } }
  const githubEntry = {
    repo: 'acme/stable', provider: 'github', sessionId: 'session-a', wakeTimes: [],
    batchLimit: 2, maxWakesPerHour: 8, sessionMaxWakes: 16, isolateKeepDays: 5, maxIsolated: 4,
    ackLabel: 'stable:done', workdir: 'D:/stable',
    priority: { comments: false, stale: true },
    filters: { labels: ['bug'], ignoreLabels: ['wontfix'], assignee: 'octocat', allowAuthors: ['alice'] },
  }
  const giteeEntry = {
    repo: 'acme/gitee', provider: 'gitee', sessionId: 'session-a', wakeTimes: [],
    filters: { labels: ['bug'] },
  }

  const before = JSON.stringify(statusView([githubEntry, giteeEntry], options))
  const snapshot = statusView([githubEntry, giteeEntry], options)
  assert.equal(JSON.stringify(statusView([githubEntry, giteeEntry], options)), before, '同一状态重复投影必须逐字节一致（可做 ETag）')
  for (const watcher of snapshot.watchers) {
    assert.deepEqual(Object.keys(watcher).sort(), WATCHER_KEYS_BEFORE_GITLAB, 'github/gitee watcher 字段集合漂移了')
    assert.equal(Object.prototype.hasOwnProperty.call(watcher, 'host'), false, 'github/gitee 不许输出 host')
  }
  assert.equal(snapshot.watchers[0].provider, 'github')
  assert.equal(snapshot.watchers[1].provider, 'gitee')

  const gitlab = statusView([{
    repo: 'group/sub/proj', provider: 'gitlab', host: 'gitlab.example.com',
    sessionId: 'session-a', wakeTimes: [],
  }], options).watchers[0]
  assert.equal(gitlab.provider, 'gitlab', 'GitLab 不能被塌缩成 github')
  assert.equal(gitlab.host, 'gitlab.example.com')
  assert.equal(gitlab.ackLabel, 'gl:done', 'gitlab 的自定义默认标签要生效')

  // 未配置自定义标签时按 provider 回默认值（GitLab 允许半角冒号）。
  const fallback = statusView([{
    repo: 'group/proj', provider: 'gitlab', host: 'gitlab.com', sessionId: 'session-a', wakeTimes: [],
  }]).watchers[0]
  assert.equal(fallback.ackLabel, DEFAULT_ACK_LABEL_GITLAB)

  // 老状态文件没有 provider：仍按 github 投影，且不凭空长出一个 host。
  const legacy = statusView([{ repo: 'o/r', sessionId: 'session-a', wakeTimes: [] }]).watchers[0]
  assert.equal(legacy.provider, 'github')
  assert.equal(Object.prototype.hasOwnProperty.call(legacy, 'host'), false)

  // 明确写了 provider 但缺 host 的坏条目：不输出空 host 键，但 provider 不能错。
  const noHost = statusView([{ repo: 'g/p', provider: 'gitlab', sessionId: 'session-a', wakeTimes: [] }]).watchers[0]
  assert.equal(noHost.provider, 'gitlab')
  assert.equal(Object.prototype.hasOwnProperty.call(noHost, 'host'), false)
})

test('唤醒文案：GitLab 的「写回」提示不能写成 GitHub，github/gitee 文案保持原样', () => {
  const item = { number: 1, title: 't', state: 'open', user: { login: 'alice' }, updated_at: '2026-12-01T00:00:00Z' }
  const nextLine = (provider) => formatWatchText('o/r', [item], { provider }).split('\n').pop()
  assert.match(nextLine('gitlab'), /写回 GitLab/)
  assert.doesNotMatch(nextLine('gitlab'), /写回 GitHub/)
  assert.match(nextLine('gitee'), /写回 Gitee（网页或 API 都行）/)
  assert.equal(nextLine('github'), '接下来：先读仓库 AGENTS.md 定「修 / 回 / 待定」；没有测试结果不算完成；做完一条就写回 GitHub + watch_ack 打标签，不要扩大范围。')
})

test('parseRepoSpec：自建实例的粘贴地址（域名不含 gitlab）也要认，靠网页尾巴或已配置的 host', () => {
  // 真机（iris.hikvision.com.cn）联调发现的缺口：域名里根本没有 `gitlab`，
  // 从浏览器地址栏粘来的项目页/issue 页链接被整条拒掉 —— 客户看到的是一句报错，
  // 而不是「已经配好凭证的实例」。这里钉住三种可接受证据，以及「没证据仍然拒」。
  const marker = parseRepoSpec('https://iris.hikvision.com.cn/yingyiyang/dsh-hikvision-market/-/issues/3')
  assert.deepEqual(marker, GITLAB('yingyiyang/dsh-hikvision-market', 'iris.hikvision.com.cn'), '带 /-/ 的链接必须认')

  for (const tail of ['/-/merge_requests/7', '/-/tree/main', '/-/blob/main/README.md']) {
    const parsed = parseRepoSpec('https://code.corp.example/group/sub/proj' + tail)
    assert.equal(parsed.provider, 'gitlab', tail + ' 也要认：' + JSON.stringify(parsed))
    assert.equal(parsed.repo, 'group/sub/proj')
    assert.equal(parsed.host, 'code.corp.example')
  }

  // GitLab 18 的 issue 网页地址改成了 `/-/work_items/N`（真机 iris 18.11 实测），
  // `/-/` 前缀仍是同一套规则 —— 别只认 `/-/issues/`。
  for (const tail of ['/-/work_items/1', '/-/issues/1', '/-/merge_requests/7']) {
    assert.deepEqual(
      parseRepoSpec('https://code.corp.example/group/sub/proj' + tail),
      GITLAB('group/sub/proj', 'code.corp.example'),
      tail + ' 必须认',
    )
  }

  // 裸项目地址：不知道域名是不是 GitLab 时仍拒绝（不能把普通网页当仓库）。
  assert.equal(parseRepoSpec('https://iris.hikvision.com.cn/yingyiyang/dsh-hikvision-market').ok, false)

  // 但同一个地址，只要这台实例已经配过凭证，就该直接认 —— 面板里刚配完，再让用户背写法是多余的。
  const known = parseRepoSpec('https://iris.hikvision.com.cn/yingyiyang/dsh-hikvision-market', { gitlabHosts: ['iris.hikvision.com.cn'] })
  assert.deepEqual(known, GITLAB('yingyiyang/dsh-hikvision-market', 'iris.hikvision.com.cn'))

  // host 大小写不敏感（配置里写 GitLab.Example.com 也要命中）。
  const upper = parseRepoSpec('https://gitlab.example.com/group/proj', { gitlabHosts: ['GitLab.Example.com'] })
  assert.deepEqual(upper, GITLAB('group/proj', 'gitlab.example.com'))

  // 已知实例列表只影响「未知域名」这一支：github / gitee / gitlab.com 的结果逐字段不变。
  for (const spec of ['owner/name', 'gitee:owner/name', 'https://github.com/owner/name', 'https://gitee.com/owner/name', 'gitlab:group/proj']) {
    assert.deepEqual(parseRepoSpec(spec, { gitlabHosts: ['iris.hikvision.com.cn'] }), parseRepoSpec(spec), spec + ' 不能受已知实例列表影响')
  }

  // 配了凭证也不会把别的域名吞进来：列表外的裸地址照样拒。
  assert.equal(parseRepoSpec('https://other.example.com/group/proj', { gitlabHosts: ['iris.hikvision.com.cn'] }).ok, false)
})

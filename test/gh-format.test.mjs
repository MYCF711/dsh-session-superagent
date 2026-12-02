// Gitee / GitHub 错误文本分类的单元测试：只测纯函数 classifyGhError，不联网。
//
// 为什么单独一个文件：Gitee 的报错**没有** `HTTP <code>` 前缀，形状和 GitHub 完全不同，
// 而 classifyGhError 原来是照着 GitHub 的形状写的 —— 于是 Gitee 的 404 / 401 / 429
// 全落到 other，客户看到「没归类的错误」，根本想不到是标签名写错了。
//
// 真实响应（2026-11-05 本机 curl 复刻，可原样重放）：
//   $ curl -sS -o /dev/null -w 'HTTP %{http_code} | %{size_download} bytes | %{content_type}\n' \
//       https://gitee.com/MYCF711/workbuddy-pro/labels/__no_such__
//   HTTP 404 | 7187 bytes | text/html; charset=utf-8
//     <title>你所访问的页面不存在 (404)</title>
//     <h3>你所访问的页面不存在！</h3>
//   $ curl -sS https://gitee.com/api/v5/repos/MYCF711/workbuddy-pro/labels/__no_such__
//   HTTP 404 | 27 bytes | {"message":"404 Not Found"}
//   同一天另一个接口回的正文是 {"message":"Not Found Project"}（31 bytes）
//   token 失效：HTTP 401 | {"message":"401 Unauthorized: Access token does not exist"}
//   限流：      HTTP 429（只有状态行，没有正文）
import assert from 'node:assert/strict'
import test from 'node:test'

import { classifyGhError } from '../lib/gh-format.js'

// 真实 Gitee 404 页的骨架（原页 7187 字节，这里只留分类要用的那几行，其余是 CSS / JS / 页脚）。
const GITEE_HTML_404 = [
  '<!DOCTYPE html>',
  '<html>',
  '',
  '<head>',
  '  <meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />',
  '  <title>你所访问的页面不存在 (404)</title>',
  '</head>',
  '',
  '<body>',
  '  <div class="container error midCenter">',
  '    <div class="image-box"><img src="/static/errors/images/404.png"></div>',
  '    <h3>你所访问的页面不存在！</h3>',
  '    <p>资源不存在或者没有访问权限，<a href="/">点击这里</a>返回首页</p>',
  '  </div>',
  '</body>',
  '</html>',
].join('\n')

/** Gitee 的「标签/仓库/编号不存在」必须三个词都说到，否则客户还是不知道该去改哪。 */
function assertGiteeNotFound(why, label) {
  assert.equal(why.kind, 'notfound', label + ' 应归 notfound，实际 ' + why.kind + '（' + why.hint + '）')
  assert.match(why.hint, /Gitee/, label + ' 的提示要点名 Gitee：' + why.hint)
  for (const word of ['标签', '仓库', '编号']) {
    assert.ok(why.hint.includes(word), label + ' 的提示要提到「' + word + '」：' + why.hint)
  }
  assert.ok(why.hint.includes('不存在'), label + ' 的提示要说清是「不存在」：' + why.hint)
  assert.ok(why.short.length > 0, label + ' 缺可读描述')
}

test('Gitee 404 的 HTML 页：标签不存在要归 notfound，而不是「没归类」', () => {
  // 改之前这条是红的：整段 HTML 里既没有 `HTTP 404` 也没有 `Not Found`（只有「404」和「页面不存在」），
  // 于是命中文件末尾的兜底 → kind: 'other'，客户看到「（没归类的错误…）」。
  const why = classifyGhError(GITEE_HTML_404)
  assertGiteeNotFound(why, 'Gitee HTML 404 页')
})

test('Gitee 404 的 JSON 正文：Not Found Project 也要指向标签/仓库/编号', () => {
  const shapes = [
    '{"message":"Not Found Project"}',
    '{"message":"404 Not Found"}',
    // 真机把状态行、字节数、正文拼成一行时也要认（curl -w 那种输出）
    'HTTP 404 | 31 bytes | {"message":"Not Found Project"}',
    'HTTP 404 | 27 bytes | {"message":"404 Not Found"}',
  ]
  for (const text of shapes) {
    const why = classifyGhError(text)
    assertGiteeNotFound(why, text)
  }
})

test('Gitee 401：Access token does not exist 要归 auth，并指向 Gitee 私人令牌', () => {
  const shapes = [
    '{"message":"401 Unauthorized: Access token does not exist"}',
    'HTTP 401 | 65 bytes | {"message":"401 Unauthorized: Access token does not exist"}',
  ]
  for (const text of shapes) {
    const why = classifyGhError(text)
    assert.equal(why.kind, 'auth', text + ' 应归 auth，实际 ' + why.kind)
    assert.match(why.hint, /Gitee/, text + ' 的提示要点名 Gitee：' + why.hint)
    assert.ok(why.hint.includes('私人令牌'), text + ' 的提示要指向「Gitee 私人令牌」：' + why.hint)
  }
})

test('Gitee 429：只有状态行也要归 ratelimit（不是「没归类」）', () => {
  for (const text of ['HTTP 429', 'HTTP 429 | 0 bytes', '429 Too Many Requests']) {
    const why = classifyGhError(text)
    assert.equal(why.kind, 'ratelimit', text + ' 应归 ratelimit，实际 ' + why.kind)
    assert.ok(why.hint.length > 0, text + ' 缺下一步')
    assert.match(why.hint, /等/, text + ' 的提示要告诉客户「等」：' + why.hint)
  }
})

test('GitHub 的报错不能被 Gitee 规则抢走（措辞边界）', () => {
  // 401：GitHub 的正文是 Bad credentials，不是 401 Unauthorized
  const auth = classifyGhError('HTTP 401: Bad credentials')
  assert.equal(auth.kind, 'auth')
  assert.ok(auth.hint.includes('gh auth login'), 'GitHub 401 仍要指向 gh auth login：' + auth.hint)

  // 404：GitHub 的正文是 Not Found（没有 Project / 没有前缀 404）
  for (const text of ['HTTP 404: Not Found', '{"message":"Not Found"}']) {
    const why = classifyGhError(text)
    assert.equal(why.kind, 'notfound', text + ' → ' + why.kind)
    assert.ok(why.hint.includes('owner/name'), 'GitHub 404 仍要指向 owner/name：' + why.hint)
    assert.ok(!why.hint.includes('Gitee'), 'GitHub 的 404 不该提 Gitee：' + why.hint)
  }

  // 这几条老分类完全不变
  assert.equal(classifyGhError('gh: command not found').kind, 'nogh')
  assert.equal(classifyGhError('HTTP 403: API rate limit exceeded').kind, 'ratelimit')
  assert.equal(classifyGhError('HTTP 502 Bad Gateway').kind, 'gateway')
  assert.equal(classifyGhError('HTTP 304 Not Modified').kind, 'notmodified')
  assert.equal(classifyGhError('Repository has been moved').kind, 'moved')
  assert.equal(classifyGhError('Get "https://api.github.com/repos/a/b/issues?per_page=20": EOF').kind, 'network')
})

test('Gitee 的中文 401 也要归 auth（真机回的是中文）', async () => {
  const { classifyGhError } = await import('../lib/gh-format.js')
  // 真机实测：{"message":"登录失效，无权限访问该资源","code":40001}
  assert.equal(classifyGhError('{"message":"登录失效，无权限访问该资源","code":40001}').kind, 'auth')
  assert.equal(classifyGhError('登录失效').kind, 'auth')
})

test('Gitee 的 403 限流不能判成「凭证失效」（会让人去重生成 token）', async () => {
  const { classifyGhError } = await import('../lib/gh-format.js')
  // 线上真机形状：HTTP/1.1 403 + 正文 "403 Forbidden (Rate Limit Exceeded)"
  assert.equal(classifyGhError('403 Forbidden (Rate Limit Exceeded)').kind, 'ratelimit')
  // 纯 403（无正文）仍按「没权限」处理（不是限流）
  assert.equal(classifyGhError('HTTP 403 Forbidden').kind, 'permission')
})

test('`gh` 找不到的判据不能宽到抢走 404', async () => {
  const { classifyGhError } = await import('../lib/gh-format.js')
  // 以前 /not found.*gh/ 会把这条判成 nogh（安装 gh 命令）
  assert.notEqual(classifyGhError('HTTP 404: Not Found for owner/ghost-repo').kind, 'nogh')
  // 真正的「命令不存在」仍然要认
  assert.equal(classifyGhError('gh: command not found').kind, 'nogh')
})

// ── Issue #39 Bug 2：REST 兜底取「最后一条评论」 ─────────────────────────────
// 旧写法 `comments?per_page=1&sort=created&direction=desc` + `.[0]` 是错的：
// GitHub 的 issue comments 接口**不支持** `sort` / `direction`（那是 issue 列表的参数），
// 传了会被静默忽略，`per_page=1` 于是恒返回**最早**一条 —— 唤醒消息里的
// 「最后评论」永远停在第一条，会话误判成「对方没回复」后继续 ack 掉。
//
// 正确取法（lib/gh-format.js · lastCommentArgs）：`per_page=100` + `--paginate`，
// 再用 `--jq '.[-1] | {login: .user.login, at: .created_at}'`。`--paginate` 下
// `--jq` 是**逐页**执行的，stdout 每页一行，所以解析（parseLastComment）必须取
// **最后一行有效记录**，否则评论超过 100 条时只能看到第 100 条。

test('latestIdFromJqLines：--paginate 多行输出取**最后一行**（不是第一行）', async () => {
  const { latestIdFromJqLines } = await import('../lib/gh-format.js')
  // 单页：一行
  assert.equal(latestIdFromJqLines('7300382428'), 7300382428)
  // 多页：`--paginate` 对每页各跑一次 jq ⇒ 多行；最后一行才是最新的
  assert.equal(latestIdFromJqLines('111\n222\n333'), 333)
  assert.equal(latestIdFromJqLines('111\r\n222\r\n'), 222, 'CRLF 也要认（gh 在 Windows 下会带 \\r）')
  // 空数组：jq 输出 null；空输出同理 —— 都不能变成 NaN 或 0
  assert.equal(latestIdFromJqLines('null'), null)
  assert.equal(latestIdFromJqLines(''), null)
  assert.equal(latestIdFromJqLines('   \n  '), null)
  // 中间夹 null（某页空）：仍要取后面的有效 id
  assert.equal(latestIdFromJqLines('null\n999'), 999)
})

test('PR 最新评论 id：不能再依赖 `direction=desc`（GitHub issues comments 端点忽略它）', async () => {
  // 实证（2026-12-02，iJetLi/dsh-providers-hub#191）：
  //   comments?per_page=100 最后一条 → Endericedragon 2026-12-02T08:45:15Z
  //   comments?per_page=1&sort=created&direction=desc 第 1 条 → iJetLi 2026-11-28T13:54:47Z
  // 也就是说「倒序取第一条」实际拿到的是**最旧**那条，会把 PR 评论水位推回最旧。
  // 这里钉住实现方式：用 `per_page=100 --paginate --jq '.[-1].id'` 取最后一页最后一条。
  const { latestIdFromJqLines } = await import('../lib/gh-format.js')
  const src = await import('node:fs').then((fs) => fs.readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8'))
  const fn = src.slice(src.indexOf('async function fetchLatestPrCommentId'))
  const body = fn.slice(0, fn.indexOf('\n\nasync function fetchLastComments'))
  assert.ok(body.includes("'--paginate'"), '必须翻页，不能只看第一页')
  assert.ok(body.includes("'.[-1].id'"), '必须取最后一页的最后一条')
  assert.ok(!body.includes('per_page=1&sort=created&direction=desc'), '不许再用「倒序取第一条」的写法')
  // 行为兜底：多页输出取最后一行 = 最新
  assert.equal(latestIdFromJqLines('100\n200\n300'), 300)
})

test('REST 兜底取最后评论：参数形状严格锁死（per_page=100 + --paginate + .[-1]）', async () => {
  const mod = await import('../lib/gh-format.js')
  assert.equal(typeof mod.lastCommentArgs, 'function', '缺少 lastCommentArgs 纯函数（Issue #39 Bug 2）')
  // 严格相等：URL、分页、jq 表达式一个字都不许多、一个字都不许少
  assert.deepEqual(mod.lastCommentArgs('owner/repo', 89), [
    'api',
    'repos/owner/repo/issues/89/comments?per_page=100',
    '--paginate',
    '--jq',
    '.[-1] | {login: .user.login, at: .created_at, body: .body}',
  ])
  // 查询串只允许 per_page 一个参数，且值必须是 100（接口上限）
  const search = mod.lastCommentArgs('owner/repo', 89)[1].split('?')[1] || ''
  const params = new URLSearchParams(search)
  assert.deepEqual([...params.keys()], ['per_page'], '查询串只该有 per_page：' + search)
  assert.equal(params.get('per_page'), '100', '一页必须拉满 100 条，否则多页之间会漏评论')
})

test('REST 兜底取最后评论：反向锁住 sort / direction / per_page=1 / .[0] 四种旧写法', async () => {
  const mod = await import('../lib/gh-format.js')
  assert.equal(typeof mod.lastCommentArgs, 'function', '缺少 lastCommentArgs 纯函数（Issue #39 Bug 2）')
  const args = mod.lastCommentArgs('owner/repo', 89)
  const joined = args.join(' ')
  // 这四种写法每一种单独出现都会让「最后评论」退化（sort/direction 被忽略、per_page=1 取最早、.[0] 取首条）
  assert.ok(!joined.includes('sort='), '不许再带 sort=（comments 接口不认）：' + joined)
  assert.ok(!joined.includes('direction='), '不许再带 direction=（comments 接口不认）：' + joined)
  assert.ok(!/[?&]per_page=1(?:&|$)/.test(joined), '不许再出现 per_page=1（恒返回最早一条）：' + joined)
  assert.ok(!joined.includes('.[0]'), '不许再用 .[0]（取的是第一页第一条）：' + joined)
  assert.ok(joined.includes('--paginate'), '必须有 --paginate，否则超过 100 条时看不到最后一条：' + joined)
  assert.ok(joined.includes('.[-1]'), '必须用 .[-1] 取每页最后一条：' + joined)
})

test('REST 兜底取最后评论：多页 stdout 取最后一条有效记录（含 CRLF / 空行 / 空页 null）', async () => {
  const mod = await import('../lib/gh-format.js')
  assert.equal(typeof mod.parseLastComment, 'function', '缺少 parseLastComment 纯函数（Issue #39 Bug 2）')
  const page1 = '{"login":"first","at":"2026-11-09T02:19:11Z"}'
  const page2 = '{"login":"middle","at":"2026-11-09T03:00:00Z"}'
  const page3 = '{"login":"last","at":"2026-11-09T04:30:44Z"}'
  const last = { login: 'last', at: '2026-11-09T04:30:44Z', images: [] }
  // 三页（LF）：第 3 页的最后一条才是全线程最后一条
  assert.deepEqual(mod.parseLastComment([page1, page2, page3].join('\n')), last)
  // Windows / 真机 gh 可能吐 CRLF；行尾差异不能改变结果
  assert.deepEqual(mod.parseLastComment([page1, page2, page3].join('\r\n')), last)
  // 空行、行尾空白、末尾多一个换行都不该被当成一条记录
  assert.deepEqual(mod.parseLastComment([page1, '', page2, '  ', page3, '', ''].join('\r\n')), last)
  // --paginate 的最后一页为空时 jq 会输出 null：跳过它，取上一页的最后一条
  assert.deepEqual(mod.parseLastComment([page1, page2, page3, 'null', ''].join('\n')), last)
  // 单页只有一行：原样返回
  assert.deepEqual(mod.parseLastComment(page3 + '\n'), last)
  // 缺 at：login 仍然可用，at 补空串（消息里只显示人）
  assert.deepEqual(mod.parseLastComment('{"login":"helper"}'), { login: 'helper', at: '', images: [] })
})

test('REST 兜底取最后评论：评论正文里的图片 URL 必须带出来（issue 评论图的唯一来源）', async () => {
  const mod = await import('../lib/gh-format.js')
  const body = '复现步骤：\n<img width="1114" src="https://github.com/user-attachments/assets/4c5a7c7f-fe2b-4879-bd77-4f01b55e3de6" />\n'
    + '再补一张 ![shot](https://private-user-images.githubusercontent.com/123/a.png?jwt=x)'
  const line = JSON.stringify({ login: 'reporter', at: '2026-11-26T10:00:00Z', body })
  const parsed = mod.parseLastComment(line + '\n')
  assert.equal(parsed.login, 'reporter')
  assert.deepEqual(parsed.images, [
    'https://github.com/user-attachments/assets/4c5a7c7f-fe2b-4879-bd77-4f01b55e3de6',
    'https://private-user-images.githubusercontent.com/123/a.png?jwt=x',
  ], 'HTML img 与 markdown 两种写法都要提取，且保持出现顺序')
  // 没有 body 时必须是空数组而不是 undefined：调用方不该写 ?? [] 兜底
  assert.deepEqual(mod.parseLastComment(JSON.stringify({ login: 'x', at: 't' })).images, [])
})

test('REST 兜底取最后评论：空 / 坏 JSON / login 为空一律 null（不抛、不阻断唤醒）', async () => {
  const mod = await import('../lib/gh-format.js')
  assert.equal(typeof mod.parseLastComment, 'function', '缺少 parseLastComment 纯函数（Issue #39 Bug 2）')
  const cases = [
    '', '   ', '\r\n\r\n', 'null', 'undefined',
    'not json', '{"login":', '[]', '"just a string"', '123',
    '{"login":""}', '{"login":null}', '{"login":"   "}', '{"user":{"login":"x"}}',
    undefined, null,
  ]
  for (const bad of cases) {
    assert.equal(mod.parseLastComment(bad), null, '输入 ' + JSON.stringify(bad) + ' 应返回 null')
  }
  // 尾部坏 JSON 时不回退到上一条：宁可少一行，也不展示可能已经过期的评论
  assert.equal(mod.parseLastComment('{"login":"old","at":"2026-11-09T02:19:11Z"}\nnot json'), null)
})

test('额度推迟：deferReason 必须是稳定原因，时间只能出现在人读的那句话里（T20 真 bug 回归）', async () => {
  const { quotaDeferText, DEFER_REASONS } = await import('../lib/gh-format.js')
  const t = quotaDeferText(10, 30 * 60 * 1000, Date.parse('2026-11-05T09:00:00Z'))
  // 旧 bug：'quota' + '09:30' + 'Z' = 'quota09:30Z' —— 面板按 DEFER_LABELS 查不到，筛选永远空
  assert.equal(t.reason, 'quota')
  assert.ok(DEFER_REASONS.includes(t.reason), 'reason 必须是已知的稳定值')
  assert.ok(!t.reason.includes(':'), 'reason 里不许掺时间')
  assert.ok(t.text.includes('09:30'), '时间里该在人读的那句里')
  assert.ok(t.text.includes('剩余 10'), '要说清还剩多少')
  // 负数/非法不该崩
  assert.equal(quotaDeferText(1, -5000, Date.parse('2026-11-05T09:00:00Z')).reason, 'quota')
  assert.equal(quotaDeferText(1, 'x', 0).reason, 'quota')
})

// ── Task 2：PR 搜索的 GraphQL 构造与解析 ─────────────────────────────────────
// 为什么评论 id 必须用 `databaseId`：GraphQL 的 `id` 是 base64 的 node id
// （`PRRC_kwDO…`），既不能转数字也不能比大小；水位（seenComments）只认能排序的整数。
// 真机返回（2026-11-13 实测，PR #48）：`databaseId: 6843186090`。

test('buildPrSearchQuery 带 repo 与 author:@me', async () => {
  const { buildPrSearchQuery } = await import('../lib/gh-format.js')
  assert.equal(typeof buildPrSearchQuery, 'function', '缺少 buildPrSearchQuery 纯函数（Task 2）')
  const q = buildPrSearchQuery({ base: 'MYCF711/repo' })
  assert.match(q, /repo:MYCF711\/repo/)
  assert.match(q, /is:pr/)
  assert.match(q, /author:@me/)
  assert.match(q, /databaseId/)          // 必须是 databaseId，不是 id
  // 「包含某段文字」不算验证：查询串是对上游的固定契约，逐字符锁死（改一个字符就可能静默查不到）
  assert.equal(
    q,
    'query{search(query:"repo:MYCF711/repo is:pr is:open author:@me",type:ISSUE,first:20)'
      + '{pageInfo{hasNextPage}'
      + 'nodes{... on PullRequest{number title isDraft headRefName headRepository{nameWithOwner}'
      + ' baseRepository{nameWithOwner}'
      // headRefOid + commits(last:1)：sha 变化 + 作者，用于「对方推了新 commit」判定
      // （只有 sha 会被我们自己的 push 触发自唤醒，必须带作者）。
      // ⚠️ oid / author 在 `commit` 子对象里：PullRequestCommit 节点上没有这两个字段，
      // 写错会让 GitHub 整条查询报错（2026-12-01 线上事故）。
      + ' headRefOid commits(last:1){nodes{commit{oid author{user{login}}}}}'
      + ' comments(last:100){pageInfo{hasPreviousPage} nodes{databaseId author{login}'
      + ' createdAt body}}'
      // reviews：Request changes / Approve 不产生 issue comment，必须单独查。
      // last:5 是查配额定的：嵌套 comments{totalCount} 的计点按父级条目数相乘。
      + ' reviews(last:5){pageInfo{hasPreviousPage} nodes{databaseId state submittedAt'
      + ' author{login} comments{totalCount}}}}}}}',
    '查询串与实测形状不一致：' + q,
  )
  // first 默认 20（搜索页一次够用），传了就用传的
  assert.equal(buildPrSearchQuery({ base: 'a/b' }), buildPrSearchQuery({ base: 'a/b', first: 20 }))
  assert.match(buildPrSearchQuery({ base: 'a/b', first: 5 }), /first:5\)\{pageInfo\{hasNextPage\}nodes/)
})

test('buildPrSearchQuery 夹取 first 并转义仓库名', async () => {
  const { buildPrSearchQuery } = await import('../lib/gh-format.js')
  // GitHub 搜索一页上限 100，超了直接 400 —— 整轮轮询会因此失败，必须夹住
  assert.match(buildPrSearchQuery({ base: 'a/b', first: 500 }), /first:100\)\{pageInfo\{hasNextPage\}nodes/, '超上限要夹到 100')
  assert.match(buildPrSearchQuery({ base: 'a/b', first: 0 }), /first:1\)\{pageInfo\{hasNextPage\}nodes/, '下限夹到 1')
  assert.match(buildPrSearchQuery({ base: 'a/b', first: -3 }), /first:1\)\{pageInfo\{hasNextPage\}nodes/, '负数也夹到 1')
  // 非数字回落 20：传了 NaN / 字符串时不能拼出 `first:NaN` 让整条查询语法错
  assert.match(buildPrSearchQuery({ base: 'a/b', first: Number.NaN }), /first:20\)\{pageInfo\{hasNextPage\}nodes/)
  assert.match(buildPrSearchQuery({ base: 'a/b', first: 'abc' }), /first:20\)\{pageInfo\{hasNextPage\}nodes/)
  // 小数截断：GraphQL Int 不收 2.5
  assert.match(buildPrSearchQuery({ base: 'a/b', first: 2.9 }), /first:2\)\{pageInfo\{hasNextPage\}nodes/)
  // 仓库名里的 `"` 与 `\` 会把 GraphQL 字符串字面量提前闭合，gh 只回一句 "Expected Name"
  const escaped = buildPrSearchQuery({ base: 'a"b\\c' })
  assert.ok(escaped.includes('a\\"b\\\\c'), '双引号与反斜杠都要转义：' + escaped)
  // 空 base 不能让查询串缺 repo: 之外还带出 undefined
  assert.ok(buildPrSearchQuery({}).includes('repo: is:pr'), '空 base 输出空仓库名，不能出现 undefined')
})

test('parsePrSearch 解析真实返回形状', async () => {
  const { parsePrSearch } = await import('../lib/gh-format.js')
  assert.equal(typeof parsePrSearch, 'function', '缺少 parsePrSearch 纯函数（Task 2）')
  const stdout = JSON.stringify({ data: { search: { nodes: [{
    number: 48, title: 'fix', isDraft: false, headRefName: 'fix/a',
    headRepository: { nameWithOwner: 'iJetLi/repo' },
    baseRepository: { nameWithOwner: 'MYCF711/repo' },
    comments: { nodes: [{ databaseId: 6843186090, author: { login: 'MYCF711' }, createdAt: '2026-11-13T03:46:07Z', body: 'ok' }] },
  }] } } })
  const out = parsePrSearch(stdout)
  assert.equal(out.ok, true, '合法返回应 ok:true：' + JSON.stringify(out))
  assert.equal(out.prs.length, 1)
  assert.equal(out.prs[0].number, 48)
  assert.equal(out.prs[0].title, 'fix')
  assert.equal(out.prs[0].isDraft, false)
  assert.equal(out.prs[0].headRepo, 'iJetLi/repo')
  assert.equal(out.prs[0].baseRepo, 'MYCF711/repo')
  // 分支名：唤醒消息里要显示（Gitee 侧对应 head.ref）
  assert.equal(out.prs[0].headRef, 'fix/a')
  // 缺 headRefName 时给 null，不能抛（fork 已删除 / 权限不足时上游可能不给）
  assert.equal(parsePrSearch(JSON.stringify({ data: { search: { nodes: [{ number: 1, title: 't' }] } } })).prs[0].headRef, null)
  assert.equal(out.prs[0].comments[0].id, 6843186090)   // databaseId → id
  assert.equal(out.prs[0].comments[0].author, 'MYCF711')
  assert.equal(out.prs[0].comments[0].createdAt, '2026-11-13T03:46:07Z')
  assert.equal(out.prs[0].comments[0].body, 'ok')
})

test('parsePrSearch 读真实 commits 形状：oid / 作者在 nodes[0].commit 里（2026-12-01 线上事故回归）', async () => {
  const { parsePrSearch, buildPrSearchQuery } = await import('../lib/gh-format.js')
  // 真实响应：`gh api graphql -f query="$(buildPrSearchQuery …)"` 在 PR #85 上的返回片段。
  // 当时的 bug 是把 oid / author 直接挂在 PullRequestCommit 上，GitHub 报
  // 「Field 'oid' doesn't exist on type 'PullRequestCommit'」—— 整条查询失败、PR 守每轮都红、
  // 面板显示「轮询失败」。本地 fixture 照着想当然的形状写，所以测试全绿也没挡住。
  const live = JSON.stringify({ data: { search: { pageInfo: { hasNextPage: false }, nodes: [{
    number: 85,
    title: 'fix(watch): 已 ack 的同一 cursor 不再唤醒',
    isDraft: false,
    headRefName: 'fix/wake-self-echo',
    headRepository: { nameWithOwner: 'iJetLi/dsh-session-superagent' },
    baseRepository: { nameWithOwner: 'MYCF711/dsh-session-superagent' },
    headRefOid: '51bac5713ee77dd20f2fe5a8bb3577b1b56f9c20',
    commits: { nodes: [{ commit: { oid: '51bac5713ee77dd20f2fe5a8bb3577b1b56f9c20', author: { user: { login: 'iJetLi' } } } }] },
    comments: { pageInfo: { hasPreviousPage: false }, nodes: [] },
    reviews: { pageInfo: { hasPreviousPage: false }, nodes: [] },
  }] } } })
  const out = parsePrSearch(live)
  assert.equal(out.ok, true, JSON.stringify(out))
  assert.equal(out.prs[0].headOid, '51bac5713ee77dd20f2fe5a8bb3577b1b56f9c20')
  assert.equal(out.prs[0].headAuthor, 'iJetLi', '作者在 commit.author.user.login 上')

  // 反向：把 oid / author 挂在节点上（线上踩的错形状）必须读不出 —— 不能靠猜字段位置，
  // 只能退回 headRefOid，并把作者判成「认不出」（该通道保守关闭）。
  const wrong = JSON.parse(live)
  wrong.data.search.nodes[0].commits = { nodes: [{ oid: 'deadbeef', author: { user: { login: 'alice' } } }] }
  const bad = parsePrSearch(JSON.stringify(wrong))
  assert.equal(bad.prs[0].headOid, '51bac5713ee77dd20f2fe5a8bb3577b1b56f9c20', '退回 headRefOid，不读节点上的 oid')
  assert.equal(bad.prs[0].headAuthor, '', '节点上没有 author → 认不出作者')

  // 查询串本身也要把 commit 包一层（这条断言是给「改查询的人」的）
  const q = buildPrSearchQuery({ base: 'X/Y' })
  assert.ok(q.includes('commits(last:1){nodes{commit{oid author{user{login}}}}}'), '查询串形状不对：' + q)
})

test('parsePrSearch 坏 JSON 返回 ok:false', async () => {
  const { parsePrSearch } = await import('../lib/gh-format.js')
  assert.equal(parsePrSearch('not json').ok, false)
  assert.equal(parsePrSearch('').ok, false)
  // 空/坏输入必须带可读原因，否则面板只能显示「失败了」而不知道下一步
  assert.ok(parsePrSearch('not json').error.length > 0)
  assert.ok(parsePrSearch('').error.length > 0)
  // GraphQL 部分失败（仓库不可见 / 限流）时上游给的是 errors，不是 data.search
  const failed = parsePrSearch(JSON.stringify({ errors: [{ message: 'Could not resolve to a Repository' }] }))
  assert.equal(failed.ok, false)
  assert.match(failed.error, /Could not resolve/)
})

test('parsePrSearch 防御性归一：null 仓库 / 缺 comments / 非 PR 节点 / databaseId 转数值', async () => {
  const { parsePrSearch } = await import('../lib/gh-format.js')
  const payload = { data: { search: { nodes: [
    // type:ISSUE 的搜索结果是 union：Issue 上内联片段不成立，节点里没有 number —— 必须跳过
    {},
    // number 显式为 null 也要跳过：Number(null) 是 0（有限值），用 Number() 会收成 number=0 的脏 PR
    { number: null },
    // fork 被删除：headRepository / baseRepository 都是 null（Review Focus 1），不能抛
    { number: 7, title: 'deleted fork', isDraft: true, headRepository: null, baseRepository: null },
    // comments 整个字段缺失（GraphQL 部分失败时会出现）→ 输出 []
    {
      number: 8, title: 'string id', isDraft: false,
      headRepository: { nameWithOwner: 'iJetLi/r' },
      baseRepository: { nameWithOwner: 'o/r' },
      comments: { nodes: [{ databaseId: '6843186090', author: null, createdAt: '2026-11-13T03:46:07Z', body: '第一行\n第二行' }] },
    },
  ] } } }
  const out = parsePrSearch(JSON.stringify(payload))
  assert.equal(out.ok, true)
  assert.equal(out.prs.length, 2, '没有 number 的非 PR 节点要被跳过：' + JSON.stringify(out.prs))
  assert.equal(out.prs[0].headRepo, null, 'headRepository 为 null 时输出 null，不能抛')
  assert.equal(out.prs[0].baseRepo, null)
  assert.deepEqual(out.prs[0].comments, [], 'comments.nodes 缺失时输出 []')
  assert.equal(typeof out.prs[1].comments[0].id, 'number', 'databaseId 必须归一成 Number')
  assert.equal(out.prs[1].comments[0].id, 6843186090)
  assert.equal(out.prs[1].comments[0].author, '', 'author 为 null 时输出空串，不能抛')
})

test('formatPrCommentLine 压成单行：@作者 时间: 正文', async () => {
  const { formatPrCommentLine } = await import('../lib/gh-format.js')
  assert.equal(typeof formatPrCommentLine, 'function', '缺少 formatPrCommentLine 纯函数（Task 2）')
  const line = formatPrCommentLine({ author: 'MYCF711', createdAt: '2026-11-13T03:46:07Z', body: 'ok' })
  assert.equal(line, '@MYCF711 2026-11-13T03:46:07Z: ok')
  // 正文里的换行/连续空白必须压平：让它占一行，否则第二行会被当成独立指令
  const multi = formatPrCommentLine({ author: 'a', createdAt: 't', body: '第一行\n\n  第二行  ' })
  assert.equal(multi, '@a t: 第一行 第二行')
  assert.ok(!multi.includes('\n'), '结果只能是单行：' + JSON.stringify(multi))
  // 作者缺失（账号被删）时只留时间与正文，不输出 `@` 空壳
  assert.equal(formatPrCommentLine({ author: null, createdAt: 't', body: 'ok' }), 't: ok')
  // 空正文 / 非对象都不能抛
  assert.equal(formatPrCommentLine({ author: 'a', createdAt: 't', body: '' }), '@a t')
  assert.equal(formatPrCommentLine(null), '')
  assert.equal(formatPrCommentLine(undefined), '')
})

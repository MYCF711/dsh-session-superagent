#!/usr/bin/env node
/**
 * 维护一致性检查（本地化自 `magpie-plugin-scaffold` 的 check-maintenance）。
 *
 * 六条都在问同一件事：**这个版本到底发出去了没有**。它们全不报错、也全不崩，
 * 但任何一条不满足，用户拿到的就是旧版 —— 所以必须有一条命令把话说明白。
 *
 *   1. package.json 的 version 在 CHANGELOG 里有一节
 *   2. CHANGELOG 最上面那节 != 更老版本（即最新一条就是当前版本）
 *   3. 当前版本有本地 git tag `vX.Y.Z`
 *   4. 该 tag 指向已提交的 commit（不是悬空）
 *   5. README 徽章 / lib/index.js / client.js 的版本与 package.json 一致
 *   6. 自上个 tag 以来动过运行时 / 工装代码（`lib/`、`client.js`、`packages/dsh-gate/{lib,bin,gates}`、
 *      `scripts/`），但版本没 bump —— 提示（不判失败）
 *
 * 用法：node scripts/check-maintenance.mjs [--json]
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const JSON_OUT = process.argv.includes('--json')
const run = (cmd, argv) => {
  try { return execFileSync(cmd, argv, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim() } catch (error) { return String(error.stdout || '').trim() }
}

const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
const version = pkg.version
const tag = 'v' + version
const changelog = readFileSync('CHANGELOG.md', 'utf8')
const readme = readFileSync('README.md', 'utf8')
const serverSrc = readFileSync('lib/index.js', 'utf8')
const clientSrc = readFileSync('client.js', 'utf8')

const results = []
const check = (name, ok, detail) => results.push({ name, ok, detail })

// ① CHANGELOG 里有这一节
const hasSection = new RegExp('^## \\[' + version.replace(/\./g, '\\.') + '\\]', 'm').test(changelog)
check('CHANGELOG 有当前版本小节', hasSection, hasSection ? version : '缺 ## [' + version + ']')

// ② 最新一条就是当前版本
const firstHeading = (changelog.match(/^## \[(\d+\.\d+\.\d+)\]/m) || [])[1]
check('CHANGELOG 最新小节 = 当前版本', firstHeading === version, '最新是 ' + (firstHeading || '（无）') + '，package.json 是 ' + version)

// ③ 本地有 tag
const tags = new Set(run('git', ['tag', '-l']).split('\n').filter(Boolean))
// 审核（0.9.248 的 CI 红）：这条在 CI 上红过一次，原因是**推送顺序** ——
// 先推 main、再推 tag，中间那几秒 CI 已经开始跑，tag 还没到远端。
// 现在把话说明白：本地没有 vs 远端没有，是两种完全不同的处置。
const remoteTags = (() => { try { return run('git', ['ls-remote', '--tags', 'origin']).split(String.fromCharCode(10)) } catch { return [] } })()
const hasRemote = remoteTags.some((line) => line.trim().endsWith('refs/tags/' + tag) || line.includes('refs/tags/' + tag + '^{}'))
// ③④ 共用同一份「发布前中间态」判据。
//
// 2026-12-06 实测：只修 ④ 是不够的 —— preflight 把所有 FAIL 子项拼成一行展示，
// ③ 仍然报「当前版本有 git tag 缺 vX」并 exit 1，整项照样红、main CI 照样 failure。
// 所以 tag 相关的两条必须一起放宽，否则等于没修。
//
// 判据分三种局面：
//   · 有 tag            → 两条都严格要求（本地发布后自检的口径）
//   · 无 tag + CI=true  → 两条都 PASS（合并到 main 后、打 tag 之前的正常中间态）
//   · 无 tag + 非 CI    → 两条都 FAIL（本地不能假装发布成功）
const isCI = process.env.CI === 'true' || process.env.CI === '1'
const pendingRelease = !tags.has(tag) && isCI
const PENDING_REASON = 'tag 还没打（CI 上是发布前的正常中间态；发布后会打）'

// 防「放宽之后失明」—— 这条是放宽判据的**配套挡板**，不是第二条放宽。
//
// 放宽的依据是「CI 检出里能看到历史 tag，只是这个版本还没打」。如果 checkout 退化成
// 浅克隆（`ci.yml` 的 `fetch-depth: 0` 被改回默认值 1），检出里**一个 tag 都没有**，
// 于是 ③④ 会一起变绿 —— 门禁从此看不见「tag 到底有没有」，而它正是本仓库唯一
// 检查过这件事的地方。所以「浅克隆 + 零 tag」不认作中间态，直接红，并把根因写出来。
// 零 tag 但不是浅克隆（全新仓库第一次发版）仍是合法中间态，不受影响。
const shallowCheckout = run('git', ['rev-parse', '--is-shallow-repository']) === 'true'
const blindCheckout = isCI && !tags.has(tag) && shallowCheckout && tags.size === 0
const effectivePending = pendingRelease && !blindCheckout
const BLIND_REASON = '检出是浅克隆、一个 tag 都没有 —— 放宽失效，先查 ci.yml 的 fetch-depth（要 0）'

check(
  '当前版本有 git tag',
  tags.has(tag) || effectivePending,
  tags.has(tag)
    ? (hasRemote ? tag : tag + '（本地有、远端没有 —— 先 git push origin ' + tag + '）')
    : (blindCheckout ? BLIND_REASON
      : (effectivePending ? PENDING_REASON : '缺 ' + tag + '（跑 node scripts/release-gh.mjs --latest）'))
)

// ④ tag 指向真实 commit
//
// **CI 上这条要放宽**：push 到 main 的 CI 是在合并之后立刻跑的，而 tag 由发布流程
// 在这之后才打（release-gh.mjs）—— 那是正常中间态，不是缺陷。
//
// 2026-12-05 实测：main 上 79 条 ci_activity 失败通知全部来自这一条，
// 而手动 workflow_dispatch 同一个提交却 success（那时 tag 已打）。
// 两者差的就是时间点，所以判据必须区分「现在有没有 tag」与「tag 指得对不对」。
const tagSha = tags.has(tag) ? run('git', ['rev-parse', '--verify', tag + '^{commit}']) : ''
check('tag 指向已提交的 commit', /^[0-9a-f]{40}$/.test(tagSha) || effectivePending,
  tagSha ? tagSha.slice(0, 8)
    : (blindCheckout ? BLIND_REASON : (effectivePending ? PENDING_REASON : '解析不出 commit')))

// ⑤ 四处版本一致
const badge = (readme.match(/version-(\d+\.\d+\.\d+)-green\.svg/) || [])[1]
const serverV = (serverSrc.match(/SERVER_VERSION = '([^']+)'/) || [])[1]
const clientV = (clientSrc.match(/CLIENT_VERSION = '([^']+)'/) || [])[1]
const consistent = [badge, serverV, clientV].every((v) => v === version)
check('README 徽章 / lib / client 版本一致', consistent, 'package=' + version + ' badge=' + (badge || '?') + ' server=' + (serverV || '?') + ' client=' + (clientV || '?'))

// ⑥ 改了代码但没 bump（提示，不失败）
//
// 扫描范围（V1 R1 / Q1-7）：只扫根 `lib/` + `client.js` 会漏掉 v6 起真正在变的那一半 ——
// 只扫**随包发布**的运行时代码（`package.json` 的 `files` 里列出的那些）：根 `lib/`、`bin/`、
// `client.js`、两个 `ui-*.js`、`cordis.patch.yml`，以及门禁子包的 `lib` / `bin` / `gates`。
// **不扫 `scripts/`** —— 那是仓库验收工装，不进 npm 包；把它算进来会让「只改验收脚本」也逼着 bump 版本
// （2026-11-09 真实误报：PR #37 只改 `scripts/verify-ui-*.mjs` 的默认路径，main CI ⑥ 直接红）。
const CODE_PATHS = [
  'lib/',
  'bin/',
  'client.js',
  'ui-host-primitives.js',
  'ui-orbit-popover.js',
  'cordis.patch.yml',
  'packages/dsh-gate/lib/',
  'packages/dsh-gate/bin/',
  'packages/dsh-gate/gates/',
]
const since = tags.has(tag) ? run('git', ['diff', '--name-only', tag + '..HEAD', '--', ...CODE_PATHS]) : ''
const dirtyFiles = since.split('\n').filter(Boolean)
const dirty = dirtyFiles.length
check(
  '自上个 tag 起未改动运行时代码（未 bump 不算错，只提示）',
  dirty === 0,
  dirty === 0
    ? '干净（已扫 lib/ bin/ client.js ui-*.js cordis.patch.yml packages/dsh-gate/{lib,bin,gates}；scripts/ 是验收工装，不计）'
    : dirty + ' 个文件已改，尚未 bump 版本：' + dirtyFiles.slice(0, 5).join(' / ') + (dirty > 5 ? ' …' : ''),
)


// ⑦ 文档里的「当前版本 / tag / npm」不能与 package.json 矛盾
//
// 双盲 B 组 2026-12-04 M9：MAINTENANCE.md 那一行曾写成
//   「当前版本 | 2.0.99（已发布：tag v2.0.77 / Release v2.0.77 / npm latest=2.0.77）」
// 同一行里两个版本并存，而且都不报错 —— 维护文档是「现在到哪一版」的唯一出处。
{
  const doc = 'MAINTENANCE.md'
  try {
    const text = readFileSync(doc, 'utf8')
    const line = text.split('\n').find((l) => l.includes('当前版本')) || ''
    // 这一行里出现的所有 x.y.z 都必须等于当前版本（v 前缀允许）
    const seen = new Set([...line.matchAll(/v?(\d+\.\d+\.\d+)/g)].map((m) => m[1]))
    const stale = [...seen].filter((v) => v !== version)
    results.push({
      name: '文档版本行',
      ok: stale.length === 0,
      detail: stale.length === 0
        ? 'MAINTENANCE.md 的当前版本行只说 ' + version
        : 'MAINTENANCE.md 那一行还提到 ' + stale.join(' / ') + '（当前是 ' + version + '）',
    })
  } catch {
    results.push({ name: '文档版本行', ok: true, detail: '没有 MAINTENANCE.md，跳过' })
  }
}
const failed = results.filter((r) => !r.ok)
if (JSON_OUT) {
  console.log(JSON.stringify({ version, results }, null, 2))
} else {
  for (const r of results) console.log((r.ok ? 'PASS ' : 'FAIL ') + r.name + '  ' + r.detail)
  console.log(failed.length ? '\n' + failed.length + ' 项不一致 —— 版本没真正发出去，用户拿不到新版' : '\n维护一致性：' + results.length + ' 项通过')
}
if (failed.length) process.exitCode = 1

// 打包内容体检：`npm pack --dry-run` 里不该出现的东西（测试、临时文件、node_modules、.tgz）。
//
// 抽成独立脚本的原因：preflight 要它、注入验证也要它 ——
// 之前注入验证为了跑这一项得跑整套 preflight（多花 30 秒），
// 而"注入验证要快"是它能不能被经常跑的前提。
//
// 用法：node scripts/audit-pack.mjs
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { acquireGate } from './gate-lock.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

// **先拿锁再跑 npm pack**：反过来的话，别人正在改 package.json 时读到的是半成品，
// 锁等再久也不会重跑 —— 于是假红（文件早还原了，检查还报缺文件）。审核 M1 实测过。
let releaseGate = () => {}
try {
  releaseGate = acquireGate('mutate', { timeoutMs: 180000 })
} catch (error) {
  // 只读检查不该因为「别人正在跑门禁」而变红：明确说跳过，并给出是谁占着
  if (error && error.code === 'GATE_BUSY') {
    // 审核 M6：以前 exit 0 → preflight 的 record(..., res.status === 0) 记成 PASS，
    // 「全部通过（N 项检查）」里含一项**根本没跑**的检查。独立退出码 3 = 跳过（不是通过）。
    console.log('SKIP npm pack 内容  另一个门禁正在跑（pid ' + (error.owner && error.owner.pid) + '），本次跳过')
    process.exit(3)
  }
  throw error
}
process.on('exit', () => { try { releaseGate() } catch { /* 尽力而为 */ } })

// 打包用哪个包管理器？
// 本仓的 node_modules 是 pnpm 布局（symlink + .pnpm），npm pack 在这种结构上会
// `Exit handler never called!` 崩溃（npm 11.19.0 + Node 24 实测，2026-12-03）。
// 崩溃时输出里没有 `total files:`，于是这里读到 undefined、REQUIRED 全部判缺 ——
// 真机表现是「npm pack 内容」门禁红，进而 prepublishOnly 失败、发不出包。
// 所以优先用 pnpm；没有 pnpm 再退回 npm。
const packCmd = (() => {
  const hasPnpm = spawnSync(process.platform === 'win32' ? 'cmd.exe' : 'sh',
    process.platform === 'win32' ? ['/c', 'pnpm --version'] : ['-c', 'pnpm --version'],
    { cwd: ROOT, encoding: 'utf8' })
  return hasPnpm.status === 0 ? ['pnpm', ['pack', '--dry-run']] : null
})()
const res = packCmd
  ? spawnSync(process.platform === 'win32' ? 'cmd.exe' : 'sh',
      process.platform === 'win32' ? ['/c', packCmd[0] + ' ' + packCmd[1].join(' ')] : ['-c', packCmd[0] + ' ' + packCmd[1].join(' ')],
      { cwd: ROOT, encoding: 'utf8' })
  : spawnSync('npm', ['pack', '--dry-run'], { cwd: ROOT, encoding: 'utf8' })
const out = String(res.stdout || '') + String(res.stderr || '')
// 文件数：npm 输出 `total files: N`；pnpm 输出 `Tarball Contents` 段落（每行一个文件）。
// 两种都要认，否则在 pnpm 布局的仓里这里永远是 undefined。
const files = (out.match(/total files:s+(d+)/) || [])[1]
  || (() => {
    const at = out.indexOf('Tarball Contents')
    if (at < 0) return undefined
    const tail = out.slice(at)
    const end = tail.indexOf('Tarball Details')
    const body = end < 0 ? tail : tail.slice(0, end)
    const rows = body.split(String.fromCharCode(10)).slice(1).filter((l) => {
      const t = l.trim()
      return t && !/^(Tarball|package size|unpacked size|shasum|integrity|total files)/i.test(t)
    })
    return rows.length ? String(rows.length) : undefined
  })()
// 之前写成固定字符串 'npm notice test/'，而实际每行是 `npm notice 2.7kB test/x.mjs`
// —— 尺寸前缀一插进来，这条检查就永远匹配不到（等于没检查）。
// 必需文件：装了但缺任何一个，插件要么不挂载、要么面板空白
const REQUIRED = [
  'lib/index.js', 'lib/watch.js', 'lib/gh-format.js', 'lib/gitee.js', 'lib/redact.js', 'lib/body.js',
  'client.js', 'cordis.patch.yml', 'package.json', 'README.md', 'LICENSE',
  'CHANGELOG.md',
  'bin/check.mjs',
  'assets/icon-180.png',
  'UPDATING.md',
  'CHECKLIST.md',
  'MAINTENANCE.md',
  'docs/whats-new-0.9.md',
  'docs/json-契约.md',
]
// 从打包输出里取文件名，再逐条比对。
// npm 每行是 `npm notice 2.7kB test/x.mjs`；pnpm 是裸文件名 `test/x.mjs`。
//
// 这里有个走了两次弯路的教训（2026-12-03）：
//   ① 最初只认 `npm notice ` 前缀 → pnpm 布局下 listed 恒空、REQUIRED 全判缺；
//   ② 改成「先过滤掉 npm 行再取名字」→ 反过来把 **npm 的文件名行也过滤没了**，
//      本地用 pnpm 侥幸全绿，CI 用 npm 立刻 19 个必需文件全判缺。
// 正确做法：**先剥前缀，再判空行/标题行**，不要用「排除 npm 行」的方式过滤。
const listed = out.split(String.fromCharCode(10))
  .map((line) => line
    .trim()
    // 先剥掉 npm 的日志前缀（notice 行里的尺寸字段也一并去掉）
    .replace(/^npm (notice|info)\s+\S*\s*/, '')
    .trim())
  .filter((line) => line && !/^(npm|Tarball|package size|unpacked size|shasum|integrity|total files)/i.test(line))
  .map((line) => line.split(/\s+/).pop())
  .filter((name) => Boolean(name) && (name.includes('/') || /\.(md|js|mjs|json|yml|png|txt)$/.test(name) || /^(LICENSE|NOTICE|CHANGELOG|README|UPDATING|CHECKLIST|MAINTENANCE)$/i.test(name)))
const missingRequired = REQUIRED.filter((rel) => !listed.includes(rel))
const LEAK_PATTERNS = [
  ['test/', /(^|\s)npm notice .*\s(test\/)|^\s*test\//m],
  ['.tmp-', /\.tmp-/],
  ['preview-panel.html', /preview-panel\.html/],
  ['release/', /(^|\s)npm notice .*\s(release\/)|^\s*release\//m],
  ['node_modules/', /node_modules\//],
  // `.tgz` 只查内容清单里的（带路径或 npm notice 前缀）。pnpm 会在末尾单独打印
  // `dsh-session-superagent-2.0.51.tgz` 这个产物名，那是正常输出，不是混进包里的文件。
  ['.tgz', /npm notice \d+(\.\d+)?[kM]?B \S+\.tgz|(^|\s)\S+\/\S+\.tgz/m],
]
const leaked = []
for (const [name, pattern] of LEAK_PATTERNS) {
  if (pattern.test(out)) leaked.push(name)
}

if (res.status === 0 && leaked.length === 0 && missingRequired.length === 0) {
  console.log('PASS npm pack 内容  ' + files + ' 个文件')
} else {
  console.log('FAIL npm pack 内容  ' + files + ' 个文件'
    + (leaked.length ? '（含：' + leaked.join(', ') + '）' : '')
    + (missingRequired.length ? '（缺：' + missingRequired.join(', ') + '）' : ''))
  process.exitCode = 1
}

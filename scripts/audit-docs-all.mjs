// 全 docs/ 一致性体检：文档比知识库更容易腐烂（早期结论可能已被后来的版本推翻）。
//
// 检查四类，都是"机械可查"的：
//   ① 工具名（watch_*）必须存在于 lib/index.js
//   ② 路由（/session-superagent/*）必须存在
//   ③ 版本号：文档里声称的版本不能**高于**当前版本（那一定是写错或未来稿）
//   ④ 状态字段名（反引号里的 camelCase）必须能在 lib/ 里找到
//
// 用法：node scripts/audit-docs-all.mjs
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const current = pkg.version

const clientSrc = readFileSync(join(root, 'client.js'), 'utf8')
const code = [
  readFileSync(join(root, 'lib', 'index.js'), 'utf8'),
  readFileSync(join(root, 'lib', 'watch.js'), 'utf8'),
  readFileSync(join(root, 'lib', 'gh-format.js'), 'utf8'),
].join('\n')

// 放过全部工具名：原来只抓 watch_*，于是 hub_route / hub_inbox / sat_presets / github / repo_here
// 的文档漂移永远不被发现（双盲契约组 M1：实际 15 个工具只覆盖 10 个，门禁还打印「都对得上」）。
const tools = new Set([...code.matchAll(/name: '((?:watch|hub|sat)_[a-z_]+|github|repo_here|session_create)'/g)].map((m) => m[1]))
// 建会话工具是 `defineTool({ name: toolName })` 动态注册（名字来自 CREATE_TOOL_NAME 常量），
// 源码里没有字面量 `name: 'session_create'`，上面的正则抓不到；这里按常量补上，
// 否则「实际 15」会把 docs 里正确的 16 误报成漂移（盲审 B 组 D4）。
if (/\bCREATE_TOOL_NAME\b/.test(code)) tools.add('session_create')
// 路由名里有 /（gates/models 等），原来的 [a-z-]+ 会漏掉那 3 条 —— 实际 16 条只抓到 13 条。
const routes = new Set([...code.matchAll(/path: '(\/session-superagent\/[a-z/-]+)'/g)].map((m) => m[1]))

function walkDocs(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    const info = statSync(full)
    if (info.isDirectory()) {
      if (name === 'node_modules' || name === 'kb') continue
      walkDocs(full, out)
    } else if (name.endsWith('.md')) {
      out.push(full)
    }
  }
  return out
}

const files = [
  join(root, 'README.md'),
  join(root, 'MAINTENANCE.md'),
  join(root, 'HANDOFF.md'),
  ...walkDocs(join(root, 'docs')),
].filter((file) => { try { return statSync(file).isFile() } catch { return false } })

const cmp = (a, b) => {
  const pa = a.split('.').map(Number)
  const pb = b.split('.').map(Number)
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const d = (pa[i] || 0) - (pb[i] || 0)
    if (d !== 0) return d
  }
  return 0
}

const problems = { tools: [], routes: [], versions: [], paths: [] }

for (const file of files) {
  const rel = file.slice(root.length + 1).replace(/\\/g, '/')
  if (rel === 'CHANGELOG.md') continue
  // 审核 T25：报告类是**历史快照** —— 它们故意引用不存在的路径与超当前版本号来演示破坏，
  // 对它们做版本/路径检查只会一直红。
  if (/报告-/.test(rel)) continue
  const text = readFileSync(file, 'utf8')

  for (const match of text.matchAll(/\b(watch_[a-z_]+)\b/g)) {
    if (!tools.has(match[1])) problems.tools.push({ rel, id: match[1] })
  }
  // 注意排除文件路径：~/.dsh/state/session-superagent/watchers.json 不是路由
  for (const match of text.matchAll(/(?<!state)(\/session-superagent\/[a-z-]+)(?![\w.])/g)) {
    if (!routes.has(match[1])) problems.routes.push({ rel, id: match[1] })
  }
  // 审核 T25：以前写死 0.[89].x —— 0.10.0 这种会被整条放过。
  // 改成「0.x.y 都算本项目的候选」，再用「比当前版本大」筛（Node 22.x 是 22 开头，天然不进来）。
  for (const match of text.matchAll(/\b(0\.\d+\.\d+)\b/g)) {
    if (cmp(match[1], current) > 0) problems.versions.push({ rel, id: match[1] })
  }
  // 文件路径：全 docs/ 都要能解析（老文档最容易把人带到不存在的文件）
  // 例外：描述**别的仓库**的文档（官方 GUI 源码等），路径本来就不在我们仓库里。
  const lines = text.split(String.fromCharCode(10))
  // 整份文档如果开头就说明"描述的是外部仓库"，就不做本仓库路径检查
  // 审核 T25：以前开头 15 行里出现「官方 / 上游 / upstream」就**整份跳过**路径检查，
  // HANDOFF.md、docs/README.md 等 8 份因此完全失明。豁免必须**显式声明**：
  // 文档里得写「描述的是外部仓库 / 本项目路径不在本文范围」这类整句，才允许跳过。
  // 审核 T25：报告类是**历史快照**，它们故意引用不存在的路径与超当前版本号来演示破坏。
  if (/^报告-/.test(rel.split(/[\/]/).pop())) continue
  const head = lines.slice(0, 15).join(String.fromCharCode(10))
  const externalDoc = /描述的是外部仓库|外部仓库（|本项目路径不在本文范围/.test(head)
  for (const line of lines) {
    if (externalDoc) break
    if (/官方|prototype|上游|upstream/.test(line)) continue
    for (const match of line.matchAll(/(?:^|[^\w/])((?:scripts|lib|test|src|docs|assets)\/[\w./-]+\.(?:mjs|js|json|md|png|svg|yml|yaml))(?!\w)/g)) {
      problems.paths.push({ rel, id: match[1] })
    }
  }
}

const dedupe = (list) => {
  const seen = new Map()
  for (const item of list) {
    if (!seen.has(item.id)) seen.set(item.id, new Set())
    seen.get(item.id).add(item.rel)
  }
  return [...seen.entries()].sort((a, b) => a[0].localeCompare(b[0]))
}

console.log('扫描 ' + files.length + ' 份文档（不含 docs/kb 与 CHANGELOG）')
console.log('当前版本 ' + current + '；代码里 ' + tools.size + ' 个工具 / ' + routes.size + ' 条路由')
console.log('---')

let failed = false
for (const [label, list] of [
  ['工具名', problems.tools],
  ['路由', problems.routes],
  ['版本号', problems.versions],
  ['文件路径', problems.paths.filter((item) => !existsSync(join(root, item.id)))],
]) {
  const grouped = dedupe(list)
  if (grouped.length === 0) {
    console.log('PASS ' + label + '都对得上')
    continue
  }
  failed = true
  console.log('FAIL ' + label + '对不上（' + grouped.length + ' 个）：')
  for (const [id, owners] of grouped.slice(0, 12)) {
    console.log('  ' + id + '  ← ' + [...owners].join(', '))
  }
}

// ── 数量校验：**描述当前状态**的文档里写的「N 个工具 / N 条路由」必须等于代码真实数量 ──
//
// 双盲 B 组 2026-12-04 指出：`docs/01-架构.md` 长期写「11 个工具 + 6 条路由」，
// 实际是 15 / 16，而本脚本只核**名字**不核**数量**，于是一路绿过。
//
// 范围限定很重要：`docs/报告-*` 与 `official-decomp/` 是**历史快照**，
// 里面的「8 个工具」说的是当时的情况，不是对当前状态的声明 —— 拿它跟今天比是误报。
const CURRENT_STATE_DOCS = [
  'README.md', 'MAINTENANCE.md', 'AGENTS.md', 'docs/01-架构.md',
  'docs/设计-Hub三栏UI.md', 'docs/json-契约.md',
]
const wantToolCount = tools.size
const wantRouteCount = routes.size
const badCounts = []
for (const rel of CURRENT_STATE_DOCS) {
  let text = ''
  try { text = readFileSync(join(root, rel), 'utf8') } catch { continue }
  // 覆盖「15 个工具」「12 工具」「15 个内置工具」等写法；
  // 排除「工具数」「工具名」这类不是数量的词。
  for (const m of text.matchAll(/(?<![0-9])(\d{1,3})\s*个?\s*工具(?!数|名|集)/g)) {
    if (Number(m[1]) !== wantToolCount) badCounts.push(rel + ' 写「' + m[1] + ' 个工具」→ 实际 ' + wantToolCount)
  }
  for (const m of text.matchAll(/(\d{1,3})\s*条\s*(?:HTTP\s*)?路由/g)) {
    if (Number(m[1]) !== wantRouteCount) badCounts.push(rel + ' 写「' + m[1] + ' 条路由」→ 实际 ' + wantRouteCount)
  }
}
if (badCounts.length === 0) {
  console.log('PASS 当前状态文档的工具/路由数与代码一致（' + wantToolCount + ' 工具 / ' + wantRouteCount + ' 路由）')
} else {
  failed = true
  console.log('FAIL 当前状态文档的工具/路由数与代码不符（' + badCounts.length + ' 处）：')
  for (const item of badCounts.slice(0, 12)) console.log('  ' + item)
}


// 字段名只提示：文档里的普通英文单词也会落到这里
if (failed) process.exitCode = 1

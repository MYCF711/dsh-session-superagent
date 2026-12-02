import { readFileSync, writeFileSync } from 'node:fs'
const p = 'scripts/check-profile-version.mjs'
let s = readFileSync(p, 'utf8')
const old = `    const installed = String(installedPkg.version || '')
    // \`link:\` / \`file:\` 这类不是版本号，比不了也不该比
    if (!/^\d+\.\d+\.\d+/.test(String(declared))) continue
    rows.push({ name, declared: String(declared), installed, ok: String(declared) === installed })`
const nw = `    const installed = String(installedPkg.version || '')
    if (!/^\d+\.\d+\.\d+/.test(String(declared))) {
      // \`file:\` / \`link:\` 声明没有版本号可比 —— 但**不能直接跳过**。
      // 实测踩到（2026-12-03）：某个 profile 声明 \`file:<本仓>\`，node_modules 里却是
      // 一个月前的陈旧副本（0.10.12），而宿主加载的正是它 —— 于是所有修复都不生效。
      // 这里改成「与仓库源的 version 比」：不相等就是陈旧副本，必须重建。
      const repoPkg = readJson(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'))
      const want = repoPkg && repoPkg.version ? String(repoPkg.version) : ''
      if (!want) continue
      rows.push({
        name,
        declared: 'file:（跟仓库源比）',
        installed,
        ok: installed === want,
        note: installed === want ? '' : 'profile 里是陈旧副本，仓库源已是 ' + want + ' —— 跑 sync-profile --repair --dir <该 profile>',
      })
      continue
    }
    rows.push({ name, declared: String(declared), installed, ok: String(declared) === installed })`
if (!s.includes(old)) { console.log('MISS'); process.exit(1) }
s = s.replace(old, nw)
// 补 import
if (!s.includes("fileURLToPath")) {
  s = s.replace("import { join } from 'node:path'", "import { join, dirname } from 'node:path'\nimport { fileURLToPath } from 'node:url'")
}
writeFileSync(p, s)
console.log('FIXED')

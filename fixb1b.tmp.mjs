import { readFileSync, writeFileSync } from 'node:fs'
const p = 'lib/index.js'
let s = readFileSync(p, 'utf8')

const oldAssign = '      if (!rows && patchRows.length > 0) rows = patchRows'
const newAssign = [
  '      // **patch 扫到的不是完整列表**（双盲契约组 B1 抓的，我在 2.0.75 引入的缺陷）：',
  '      //',
  '      // 官方内置 bundle 声明的预设（preset-cordis / preset-minimal / preset-ptc 等）',
  '      // 其 patch 在 asar 内，文件系统读不到。所以 patch 来源天然是**有缺口的**。',
  '      //',
  '      // 原来这一档返回 ok:true 且没有 partial —— 模型会据此得出「本机只有 2 个预设」',
  '      // 的错误结论，进而漏选。而 README 承诺的是「读得到就列全，读不到会明说」。',
  '      // 只扫到一部分，既不是「列全」也不是「读不到」，必须单独说清楚。',
  '      let partial = false',
  '      if (!rows && patchRows.length > 0) { rows = patchRows; partial = true }',
].join('\n')
if (!s.includes(oldAssign)) { console.log('MISS assign'); process.exit(1) }
s = s.replace(oldAssign, newAssign)

const NOTE = "只包含能从 patch 文件读到的预设。官方内置 bundle 的预设其 patch 在 asar 内，本工具读不到，因此这里是**不完整**列表；完整名单看 GUI 新建会话时的模式选择器。"
const oldJson = "      if (wantJson) return JSON.stringify({ schemaVersion: 1, ok: true, source: sources, sources: rows && rows.some((r) => r && r.source) ? [...new Set(rows.map((r) => r.source))] : (from ? [from] : []), presets }, null, 2)"
const newJson = [
  '      const usedSources = rows && rows.some((r) => r && r.source)',
  '        ? [...new Set(rows.map((r) => r.source))]',
  '        : (from ? [from] : [])',
  '      if (wantJson) {',
  '        const out = { schemaVersion: 1, ok: true, source: sources, sources: usedSources, presets }',
  '        if (partial) {',
  '          out.partial = true',
  '          out.note = ' + JSON.stringify(NOTE),
  '        }',
  '        return JSON.stringify(out, null, 2)',
  '      }',
].join('\n')
if (!s.includes(oldJson)) { console.log('MISS json'); process.exit(1) }
s = s.replace(oldJson, newJson)

const oldText = "      return '当前可选预设（来自 ' + where + '，共 ' + presets.length + ' 个）：\n'"
const newText = [
  '      // 不完整时必须在这行之外再说一遍 —— 只看首行的人不会知道缺了什么。',
  '      const partialNote = partial',
  '        ? ' + JSON.stringify('\n注意：这是**不完整**列表 —— 官方内置 bundle 的预设（其 patch 在 asar 内）读不到。\n完整名单看 GUI 新建会话时的模式选择器。') + '',
  "        : ''",
].join('\n')
if (!s.includes(oldText)) { console.log('MISS text'); process.exit(1) }
s = s.replace(oldText, newText + '\n' + oldText)

// 在 return 语句末尾追加 partialNote
s = s.replace(
  "        + presets.map((p) => '- ' + p.id + (p.name ? ' · ' + p.name : '') + (p.description ? '\n  ' + p.description : '')).join('\n')",
  "        + presets.map((p) => '- ' + p.id + (p.name ? ' · ' + p.name : '') + (p.description ? '\n  ' + p.description : '')).join('\n')\n        + partialNote"
)
writeFileSync(p, s)
console.log('B1 已修')

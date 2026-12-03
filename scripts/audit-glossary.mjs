// 术语表 ↔ 面板用词双向对照：
//   ① 术语表里哪些词在面板文案里根本没出现（可能是死词，或面板已经不用这个说法）；
//   ② 面板里出现了哪些"看起来是术语"的词，但术语表没解释（客户会卡住）。
//
// 判据（审核 T25 FN-1：以前这个脚本**没有退出码**，连 audit-exit-codes 都看不见它）：
//   ① 术语表必须存在且非空（整块被删 = 客户再也查不到术语 → 红）；
//   ② 「面板在用但术语表没解释」必须为 0（这是客户真会卡住的地方 → 红）；
//   ③ 「术语表里但面板没出现」（死词）只报告，不红 —— 双向对齐是判断活。
//
// 用法：node scripts/audit-glossary.mjs
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const clientSource = readFileSync(join(ROOT, 'client.js'), 'utf8')

// ① 抽术语表。
// 2.0.59 起术语数据抽成 `glossaryRows()` 函数（弹层与设置页共用一份，避免两处漂移），
// 所以优先认函数体；老写法（直接内联在 Modal 里）仍然兜底 —— 别让脚本只认一种形状，
// 否则重构一次术语表就会「审计说全都没解释」。
const fnAt = clientSource.indexOf('const glossaryRows = () => [')
const glossaryBlock = fnAt >= 0
  ? clientSource.slice(fnAt, (() => {
      const end = clientSource.indexOf('\n      ]', fnAt)
      return end < 0 ? clientSource.length : end
    })())
  : (() => {
      const glossaryTitle = /title:\s*[^\n]*?术语表'/.exec(clientSource)
      const glossaryStart = glossaryTitle ? glossaryTitle.index : -1
      return glossaryStart < 0 ? '' : clientSource.slice(
        glossaryStart,
        clientSource.indexOf(']) })))', glossaryStart),
      )
    })()
// 值可能由品牌/配置拼接（如 `['唤醒', '...【' + BRAND + '】...']`），只取稳定的词条名。
const terms = [...glossaryBlock.matchAll(/\[\s*'([^']+)'\s*,/g)].map((m) => ({ term: m[1], meaning: '' }))

// ② 面板文案（直接跑快照脚本拿当前文本，避免读旧文件）
let copy = ''
try {
  copy = execFileSync('node', ['scripts/render-panel-copy.mjs'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
} catch {
  copy = readFileSync(join(ROOT, 'docs', '面板文案.md'), 'utf8')
}
const copyText = copy.split(String.fromCharCode(10)).filter((line) => line.startsWith('- ')).join(String.fromCharCode(10))

// ③ 面板里可能"需要解释"的词（固定词表，避免主观）
const TECHNICAL = ['上限', '限流', '轮询', '唤醒', '隔离', '副本', '过滤', '时段', '凭证', 'ack', 'goal', '盯办', '冷却', '水位', '去重', '幂等', '游标']

const deadTerms = terms.filter((t) => !copyText.includes(t.term))
const explained = new Set(terms.map((t) => t.term))
// "副本" 被 "临时副本" 覆盖、"上限" 被条目名覆盖，都算已解释（双向包含即算命中）
const isExplained = (word) => [...explained].some((term) => term.includes(word) || word.includes(term))
const unexplained = TECHNICAL.filter((word) => copyText.includes(word) && !isExplained(word))

console.log('术语表 ' + terms.length + ' 条 / 面板文案 ' + copyText.split(String.fromCharCode(10)).length + ' 行')
console.log('---')
if (deadTerms.length > 0) {
  console.log('术语表里但面板没出现（可能是死词，或面板换了说法）：')
  for (const t of deadTerms) console.log('  ' + t.term + ' —— ' + t.meaning.slice(0, 40))
} else {
  console.log('· 术语表里每个词都在面板里出现过（0 条死词）')
}
console.log('---')
if (terms.length === 0) {
  console.log('FAIL 术语表是空的：解析不到任何词条（Modal 被改名或被删了？）')
  process.exitCode = 1
} else if (unexplained.length > 0) {
  console.log('FAIL 面板在用但术语表没解释（客户可能卡住）：')
  for (const word of unexplained) console.log('  ' + word)
  process.exitCode = 1
} else {
  console.log('PASS 面板里的技术词都有解释（术语表 ' + terms.length + ' 条）')
}

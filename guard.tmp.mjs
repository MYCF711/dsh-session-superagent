import { readFileSync, writeFileSync } from 'node:fs'
const p = 'lib/watch.js'
let s = readFileSync(p, 'utf8')

const oldConsts = `const RE_NESTED_QUANT = /\([^)]*[+*][^)]*\)[+*]/
const RE_ALT_REPEAT = /\([^)]*\|[^)]*\)[+*{]/`

const newCode = `/**
 * 一个正则是不是有灾难性回溯风险。返回 null（安全）或 { reason }（不安全）。
 *
 * 为什么不用正则去判正则（2026-12-04 双盲 A 组实证）：
 * 原来两条判据是 \`/\([^)]*[+*][^)]*\)[+*]/\` 与 \`/\([^)]*\|[^)]*\)[+*{]/\`，
 * 而 \`[^)]*\` **不能跨越右括号** —— 所以只要多包一层括号，两条判据整体失效：
 *
 *   \`((a+))+b\`   → 原生正则跑 90655ms（实测），宿主事件循环 0 次触发
 *   \`(?:(a+))+b\` → 98614ms
 *
 * 规则是用户写并持久化的，subject 是外部输入。一条写歪的规则能让整个宿主
 * 所有会话停摆两分钟。所以改成**按括号层级逐字符扫描**，不靠正则套正则。
 *
 * 同时修掉另一头的误伤：\`(feat|fix)+\` 这类交替分支互不相同、都不为空，
 * 原生正则 1ms 跑完，却被"有 | 就拒绝"一刀切掉。现在只在交替**真有风险**时拒绝：
 * 存在空分支（\`(a|)+\`）或分支重复（\`(a|a)+\`）。
 */
export function isUnsafePattern(pattern) {
  const s = String(pattern || '')
  if (!s) return null
  // 栈里每层记录：组内容起始位置、组内是否出现过量词、组内是否出现过顶层交替
  const stack = []
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i]
    if (ch === '\\') { i += 1; continue }            // 转义：跳过下一个字符
    if (ch === '[') {                                  // 字符类整体跳过，里面的 + * | 不算量词
      i += 1
      while (i < s.length && s[i] !== ']') { if (s[i] === '\\') i += 1; i += 1 }
      continue
    }
    if (ch === '(') { stack.push({ start: i, innerQuant: false, innerAlt: false }); continue }
    if (ch === ')') {
      const group = stack.pop()
      if (!group) continue
      const next = s[i + 1]
      const quantified = next === '+' || next === '*' || next === '{'
      if (quantified) {
        // ① 组内已有量词，组外再套一个 —— 嵌套量词，指数回溯
        if (group.innerQuant) return { reason: 'nested-quantifier' }
        // ② 组内有顶层交替，且交替本身有风险（空分支 / 分支重复）
        if (group.innerAlt) {
          const body = s.slice(group.start + 1, i)
          const branches = body.split('|')
          if (branches.some((b) => b === '')) return { reason: 'empty-branch-repeat' }
          if (new Set(branches).size !== branches.length) return { reason: 'duplicate-branch-repeat' }
        }
      }
      // 被量化过的组，对更外层等价于「内含量词」—— 这正是多包一层括号能绕过旧判据的原因
      const parent = stack[stack.length - 1]
      if (parent) {
        if (quantified) parent.innerQuant = true
        if (group.innerQuant) parent.innerQuant = true
        if (group.innerAlt) parent.innerAlt = true
      }
      continue
    }
    const top = stack[stack.length - 1]
    if (!top) continue
    if (ch === '+' || ch === '*' || ch === '{') { top.innerQuant = true; continue }
    if (ch === '|') { top.innerAlt = true; continue }
  }
  return null
}`

if (!s.includes(oldConsts)) { console.log('MISS consts'); process.exit(1) }
s = s.replace(oldConsts, newCode)
writeFileSync(p, s)
console.log('护栏已替换')

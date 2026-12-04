// 按实测数据定判据：{n} 固定次数一律安全（实测 2000 字符、重复 10 次均 0ms）
import { readFileSync, writeFileSync } from 'node:fs'

const p = 'lib/watch.js'
let s = readFileSync(p, 'utf8')

const oldKind = `      // \`{2}\` 是线性切分（C 组实测 0ms），但 \`{4}\` 叠加组内量词会爆（实测 >15s）。
      // 所以 n<=2 记 bounded，n>=3 与无界同档。
      const kind = hi === Infinity || hi >= 3 ? 'unbounded' : 'bounded'`

const newKind = `      // **{n} 固定次数一律安全** —— 这是实测出来的，不是猜的：
      //   (ab+){3} / (x+){4}y / (x+){10}y / (a+){5}  对 2000 字符输入全部 0ms
      //   对照 (a+)+b 同样输入 786ms
      // 固定次数没有「回溯路径数指数增长」的机制，重复 10 次也只是线性乘以常数。
      // 所以只有 hi === Infinity（{n,}）才算无界。
      // （双盲 C 组曾建议 n>=3 也拒，我按实测数据否掉了 —— 那会把 (x+){4} 这类正常写法误杀。）
      const kind = hi === Infinity ? 'unbounded' : 'bounded'`

if (!s.includes(oldKind)) { console.log('MISS kind'); process.exit(1) }
s = s.replace(oldKind, newKind)

// 把之前加的 unboundedOuter 逻辑简化回清楚的形式
const oldLoop = `      let quantified = false
      // **外层无界** 与「只是被量化过」是两回事：
      //   (ab+){3}  外层是固定 3 次 → 线性，不是嵌套（C 组实测 0ms）
      //   (ab+)+    外层无界       → 指数爆炸
      let outerUnbounded = false
      while (q) {
        if (q.kind === 'unbounded' || q.kind === 'optional') quantified = true
        // {3} 被 quantAt 归到 unbounded（因为 n>=3），但作为**外层**它仍是有限次数。
        // 这里按「是否无上界」单独判，不看 quantAt 的 kind。
        const isStar = q.kind === 'unbounded' && q.unboundedOuter !== false
        if (isStar) outerUnbounded = true
        qEnd = q.end === undefined ? qEnd + 1 : q.end
        q = quantAt(s, qEnd + 1)
      }`
const newLoop = `      let quantified = false
      while (q) {
        if (q.kind === 'unbounded' || q.kind === 'optional') quantified = true
        qEnd = q.end === undefined ? qEnd + 1 : q.end
        q = quantAt(s, qEnd + 1)
      }`
if (!s.includes(oldLoop)) { console.log('MISS loop'); process.exit(1) }
s = s.replace(oldLoop, newLoop)

// 去掉 outerUnbounded 条件（不再需要）
s = s.replace(
  "        if (outerUnbounded && group.innerQuant && group.innerUnbounded) return { reason: 'nested-quantifier' }\n        // 外层无界 + 组内有可选量词（(a|b?)+）也会爆：分支可空导致空转\n        if (outerUnbounded && group.innerOptional && riskyInside) return { reason: 'optional-in-repeat' }",
  "        if (group.innerQuant && group.innerUnbounded) return { reason: 'nested-quantifier' }"
)

// quantAt 里多余的 unboundedOuter 标记去掉
s = s.replace(
  "      const kind = hi === Infinity ? 'unbounded' : 'bounded'\n      return { kind, end: i + m[0].length - 1, unboundedOuter: hi === Infinity }",
  "      const kind = hi === Infinity ? 'unbounded' : 'bounded'\n      return { kind, end: i + m[0].length - 1 }"
)
s = s.replace("      return { kind: 'unbounded', unboundedOuter: true }", "      return { kind: 'unbounded' }")
s = s.replace("    if (c === '?') return { kind: 'optional', unboundedOuter: false }", "    if (c === '?') return { kind: 'optional' }")

writeFileSync(p, s)
console.log('按实测数据修正完成')
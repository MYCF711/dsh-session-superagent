import { readFileSync, writeFileSync } from 'node:fs'
const p = 'lib/watch.js'
let s = readFileSync(p, 'utf8')

// 把 body / bareQuantAtStart / endsWithQuant 的定义提到判据 ① 之前，
// 并让 ① 也用「裸量词收尾」这个实测标定过的条件。
const oldBlock = [
  "        if (outerUnbounded && group.innerQuant && group.innerUnbounded) return { reason: 'nested-quantifier' }",
].join('\n')
if (!s.includes(oldBlock)) { console.log('MISS block'); process.exit(1) }

// 先删掉原来在 ①b 里的 body/bare/ends 三行定义
const oldDefs = String.raw`        const body = s.slice(group.start + 1, i).replace(/^\?(?:[:=!]|<[^>]*>)/, '')
        const bareQuantAtStart = /^(?:\\\\.|[A-Za-z0-9]|\\[[^\\]]*\\])[+*]/.test(body)
        const endsWithQuant = /[+*](?:\\?|\\+)?$/.test(body)
`
if (!s.includes(oldDefs)) {
  // 尝试匹配实际写入的形态
  const alt = String.raw`        const body = s.slice(group.start + 1, i).replace(/^\?(?:[:=!]|<[^>]*>)/, '')
        const bareQuantAtStart = /^(?:\\.|[A-Za-z0-9]|\[[^\]]*\])[+*]/.test(body)
        const endsWithQuant = /[+*](?:\?|\+)?$/.test(body)
`
  if (!s.includes(alt)) { console.log('MISS defs'); process.exit(1) }
  s = s.replace(alt, '')
} else {
  s = s.replace(oldDefs, '')
}

const newBlock = String.raw`        // === 组形态标定（所有判据共用）===
        //
        // 实测（全部用**不命中**的大输入，这是 ReDoS 的正确测法）：
        //   (x+){2}y      22ms      安全
        //   (x+){3}y    1123ms      危险
        //   (x+){0,30}b 87218ms     极危险
        //   ([a-z]+){4}! 62053ms    危险
        //   (ab+){3}       0ms      安全（a 锚定）
        //   (?:#\d+)+      0ms      安全（量词后跟 #）
        //   ^(?:[A-Z]+-\d+ )+  0ms  安全（量词后跟 - 和空格）
        //   (?:[^\s]+ ){2,}    0ms  安全（量词后跟空格）
        //   (\d+){2,6}z    0ms      安全（量词后跟 z）
        //
        // 分界：组内容**整个**就是一个「原子+量词」——既以裸量词开头、又以量词收尾。
        // 此时每次外层重复都要重新枚举该原子的所有切分点 → 幂次级回溯。
        // 组内只要还有别的字符（ab+ 的 a、[A-Z]+-\d+ 的连字符）就有锚点，能快速失败。
        const body = s.slice(group.start + 1, i).replace(/^\?(?:[:=!]|<[^>]*>)/, '')
        const bareQuantAtStart = /^(?:\\.|[A-Za-z0-9]|\[[^\]]*\])[+*]/.test(body)
        const endsWithQuant = /[+*](?:\?|\+)?$/.test(body)
        const bareQuantOnly = bareQuantAtStart && endsWithQuant

        // ① 外层无界 + 组内无界量词 + 组是裸量词结构 → 嵌套爆炸。
        //    加 bareQuantOnly 是实测标定：没有它，(?:#\d+)+ 这类安全写法会被误杀。
        if (outerUnbounded && group.innerUnbounded && bareQuantOnly) {
          return { reason: 'nested-quantifier' }
        }`

s = s.replace(oldBlock, newBlock)

// ①b 里不再重复定义 body/bare/ends，改用 bareQuantOnly
const oldJ1b = String.raw`        if (outerRepeatAtMost !== null && outerRepeatAtMost >= 3
          && group.innerUnbounded && bareQuantAtStart && endsWithQuant) {`
const newJ1b = String.raw`        if (outerRepeatAtMost !== null && outerRepeatAtMost >= 3
          && group.innerUnbounded && bareQuantOnly) {`
if (!s.includes(oldJ1b)) { console.log('MISS j1b'); process.exit(1) }
s = s.replace(oldJ1b, newJ1b)

writeFileSync(p, s)
console.log('判据 ① 与 ①b 已统一为实测标定')

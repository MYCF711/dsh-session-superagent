import { readFileSync, writeFileSync } from 'node:fs'
const p = 'scripts/audit-docs-all.mjs'
const lines = readFileSync(p, 'utf8').split('\n')

// 定位那两行（内容里含 matchAll 且含「个」或「条」）
let fixed = 0
for (let i = 0; i < lines.length; i += 1) {
  const l = lines[i]
  if (l.includes('matchAll') && l.includes('4') === false && l.includes('个') && l.includes('工具')) {
    lines[i] = '    for (const m of text.matchAll(/(\\d{1,3})\\s*个\\s*工具/g)) {'
    fixed += 1
  } else if (l.includes('matchAll') && l.includes('条') && l.includes('路由')) {
    lines[i] = '    for (const m of text.matchAll(/(\\d{1,3})\\s*条\\s*(?:HTTP\\s*)?路由/g)) {'
    fixed += 1
  }
}
if (fixed !== 2) { console.log('expected 2, fixed', fixed); process.exit(1) }
writeFileSync(p, lines.join('\n'))
console.log('两行正则已修正')

// B2：ok 判据必须是「我这一条真的进去了」，不是「盘上非空」
import { readFileSync, writeFileSync } from 'node:fs'

const p = 'lib/index.js'
let s = readFileSync(p, 'utf8')

const oldRet = [
  '    // 回读确认真的落盘了：writeState 的返回值只能说明「合并算出来了」，',
  '    // 不能说明「rename 成功了」。这一条是最便宜的兜底。',
  '    const onDisk = readUnrouted().length',
  '    return { count: onDisk > 0 ? onDisk : count, dropped, ok: onDisk > 0 }',
].join('\n')

const newRet = [
  '    // 回读确认**这一条**真的落盘了。',
  '    //',
  '    // 双盲 C 组实测的打脸点：原来判据是 `onDisk > 0` —— 那是「盘上有东西」，',
  '    // 不是「我这条进去了」。盘上本来就有 2 条时，写盘失败也会被判成功，',
  '    // 于是 `recorded: true` + 文本回执「已记进收件箱，不会丢」，而新事件根本没进盘。',
  '    // 产品最核心的承诺被自己的回执推翻。',
  '    //',
  '    // 正确判据：按 unroutedKey 找得到本次这条。',
  '    const wantKey = unroutedKey({ at: String(record && record.at || \'\'), ...record })',
  '    const onDiskList = readUnrouted()',
  '    const mineOnDisk = onDiskList.some((row) => unroutedKey(row) === wantKey)',
  '    return { count: onDiskList.length, dropped, ok: mineOnDisk }',
].join('\n')

if (!s.includes(oldRet)) { console.log('MISS'); process.exit(1) }
s = s.replace(oldRet, newRet)

writeFileSync(p, s)
console.log('B2 判据已修')
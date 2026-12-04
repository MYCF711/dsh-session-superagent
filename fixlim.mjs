import { readFileSync, writeFileSync } from 'node:fs'
const p = 'lib/index.js'
let s = readFileSync(p, 'utf8')

const oldBlock = `    // ── 锁内复核每会话上限 ────────────────────────────────────────────
    //
    // 工具路径的上限检查发生在**读状态之后、写之前**，是 check-then-act：
    // 并发时多个调用各自读到「还没满」，然后一起写进去。
    // 双盲 A 组 2026-12-04 实测：同进程 Promise.all 8 次 → 27 条；
    // 100 进程 → 100 条；屏障同步 6 进程 → 25 条。全都突破 20 的上限。
    //
    // 现在把复核放进写锁内：合并后的真实结果超限就不写，返回错误。
    // 这不是「更严格的限制」——上限本来就存在，只是原来能被并发绕过。
    {
      const bySession = new Map()
      for (const [id, w] of Object.entries(merged.watchers || {})) {
        if (!w || w.enabled === false) continue
        if (merged.deleted && merged.deleted[id]) continue
        bySession.set(w.sessionId, (bySession.get(w.sessionId) || 0) + 1)
      }
      for (const [sid, count] of bySession) {
        if (count > MAX_WATCHERS_PER_SESSION) {
          return { ...(state || {}), writeError: new Error(
            '一条会话最多同时挂 ' + MAX_WATCHERS_PER_SESSION + ' 条在跑的守（并发写入后发现 ' + count
            + ' 条）—— 这次写入已拒绝，先暂停或删除不用的守'), }
        }
      }
    }
`

const newBlock = `    // ── 锁内复核每会话上限（只拦「这次新增导致越界」）──────────────────
    //
    // 工具路径的上限检查发生在**读状态之后、写之前**，是 check-then-act：
    // 并发时多个调用各自读到「还没满」，然后一起写进去。
    // 双盲 A 组 2026-12-04 实测：同进程 Promise.all 8 次 → 27 条；
    // 100 进程 → 100 条；屏障同步 6 进程 → 25 条。全都突破 20 的上限。
    //
    // **判据必须只针对增量，不能针对存量：**
    // 第一版在这里无条件检查「合并后总数 > 20 就拒绝」，结果把
    // `test/state-write-lock.test.mjs`（故意塞 50 条来验证写锁）和
    // `/state` 的事件预算测试全打红了 —— 它们写的是**本来就存在**的条目，
    // 不是新增。无条件拦存量 = 让任何历史超额状态永远无法写回，
    // 连「删掉几条」这种修复操作都会被拒。
    //
    // 所以：算出这次写入**新出现**了哪些 (id)，只为这些新增条目计上限。
    {
      const diskIds = new Set(Object.keys(disk.watchers || {}))
      const addedBySession = new Map()
      for (const [id, w] of Object.entries(merged.watchers || {})) {
        if (!w || w.enabled === false) continue
        if (merged.deleted && merged.deleted[id]) continue
        if (diskIds.has(id)) continue
        addedBySession.set(w.sessionId, (addedBySession.get(w.sessionId) || 0) + 1)
      }
      for (const [sid, added] of addedBySession) {
        const total = Object.values(merged.watchers || {})
          .filter((w) => w && w.enabled !== false && w.sessionId === sid).length
        if (total > MAX_WATCHERS_PER_SESSION && added > 0) {
          return { ...(state || {}), writeError: new Error(
            '一条会话最多同时挂 ' + MAX_WATCHERS_PER_SESSION + ' 条在跑的守（这次并发写入后在盘上发现 '
            + total + ' 条）—— 本次新增已拒绝，先暂停或删除不用的守再重试'), }
        }
      }
    }
`

if (!s.includes(oldBlock)) {
  console.log('MISS oldBlock')
  process.exit(1)
}
s = s.replace(oldBlock, newBlock)
writeFileSync(p, s)
console.log('判据已改为只拦增量')

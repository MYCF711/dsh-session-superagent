// 收件箱「绝不静默丢弃」的并发验证。
//
// 背景：`writeState` 是「读旧快照 → 合并 → 落盘」。多个实例交替写时，
// 后写的那个会拿自己那份陈旧 `unrouted` 覆盖掉别人刚写的 —— 事件就消失了。
// 2.0.23 加过 mergeUnrouted 修这个，但**一直没有真并发测试**：
// cross-instance.test.mjs 只覆盖路由 disposer，不碰收件箱。
//
// 关键教训（第一版假过）：用 `execFileSync` 是**同步串行**，进程之间根本没有并发，
// 所以把合并逻辑改回「最后写入者获胜」测试照样 pass —— 空转。
// 必须用 spawn + Promise.all 让 4 个进程真的同时跑。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tempDir } from './fixtures/tmpdir.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const WORKER = join(HERE, 'fixtures', 'inbox-worker.mjs')

/** 并行拉起一个 worker，返回 { code, stderr }。 */
function runWorker(env, args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [WORKER, ...args], { env, stdio: ['ignore', 'ignore', 'pipe'] })
    let err = ''
    child.stderr.on('data', (c) => { err += c })
    const timer = setTimeout(() => { child.kill(); resolve({ code: -1, stderr: err + ' timeout' }) }, 120000)
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stderr: err }) })
  })
}

test('收件箱并发：4 进程同时各写 10 条，40 条一条都不能丢', async () => {
  const dir = tempDir('zhuli-inbox-conc-')
  mkdirSync(dir, { recursive: true })
  const procs = 4
  const per = 10
  const env = { ...process.env, DSH_SUPERAGENT_STATE: dir, DSH_SUPERAGENT_OFFLINE: '1', DSH_SUPERAGENT_NO_POLL: '1' }
  const stamp = String(Date.now())

  // **同时**拉起，不是一个个等
  const results = await Promise.all(
    Array.from({ length: procs }, (_, p) => runWorker(env, [String(p), stamp + p, String(per)])),
  )
  for (const r of results) {
    assert.equal(r.code, 0, 'worker 失败：' + r.stderr.slice(0, 300))
  }

  const state = JSON.parse(readFileSync(join(dir, 'watchers.json'), 'utf8'))
  const subjects = (state.unrouted || []).map((x) => x.subject)
  const missing = []
  for (let p = 0; p < procs; p += 1) {
    for (let i = 0; i < per; i += 1) {
      if (!subjects.includes('p' + p + '-' + i)) missing.push('p' + p + '-' + i)
    }
  }
  assert.deepEqual(missing, [],
    // 失败时把现场一起报出来：只有 missing 列表不足以判断是「写丢了」还是「被去重吞了」。
    // seenCount 能区分这两种：丢的条目 seenCount>1 说明是去重键碰撞，=1 才是真的丢了。
    '这些事件被并发写覆盖掉了（静默丢弃）：' + missing.slice(0, 8).join(',')
      + '，共 ' + missing.length + ' 条。现场：总条数=' + subjects.length
      + '，worker 失败数=' + results.filter((r) => r.code !== 0).length
      + '，dupSubjects=' + (subjects.length - new Set(subjects).size)
      + '，seenCount>1=' + (state.unrouted || []).filter((x) => (Number(x.seenCount) || 0) > 1).length)
  assert.equal(subjects.length, procs * per, '总条数不对：' + subjects.length)
})

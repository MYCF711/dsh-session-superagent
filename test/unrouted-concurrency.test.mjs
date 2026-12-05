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
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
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
  // 临时探针：失败时把完整现场写出去，用来查「缺的那条前后两条的 at 有没有断层」
  if (missing.length > 0) {
    try {
      const dump = {
        missing,
        total: subjects.length,
        workers: results.map((r) => ({ code: r.code, stderr: r.stderr.slice(0, 800) })),
        entries: (state.unrouted || []).map((x) => ({ subject: x.subject, at: x.at, seenCount: x.seenCount, reason: x.reason })),
      }
      writeFileSync(join(tmpdir(), 'inbox-flake-dump.json'), JSON.stringify(dump, null, 2))
    } catch { /* 探针失败不影响断言 */ }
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

// ── 写盘失败必须报错，不能假成功（双盲 A 组 2026-12-04 High）──────────
// writeState 的契约是「写失败静默吞掉，只记 writeError 并正常返回」，调用方不看就是假成功。
// 实测：chmod 444 之后 watch_start 回 ok:true / watching，而盘上 watchers 仍是 []；
// watch_stop / watch_pr_stop 回 stopped / deleted，盘上 enabled 还是 true、id 还在。
// 用户以为停了，实际守还在跑、还在花配额。
//
// hub_inbox 早就检查了 writeError —— 同一类缺陷只是没覆盖到这几个工具。
test('写盘失败时 watch_start / watch_stop / watch_pr_stop 都必须如实报错', async () => {
  const { tempDir } = await import('./fixtures/tmpdir.mjs')
  const { writeFileSync, chmodSync } = await import('node:fs')
  const { join } = await import('node:path')
  const dir = tempDir('write-fail-')
  process.env.DSH_SUPERAGENT_STATE = dir
  process.env.DSH_SUPERAGENT_OFFLINE = '1'
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  const sp = join(dir, 'watchers.json')
  writeFileSync(sp, JSON.stringify({
    schemaVersion: 1,
    watchers: {
      'acme/x#S1': { id: 'acme/x#S1', repo: 'acme/x', sessionId: 'S1', intervalSec: 60, enabled: true, provider: 'github' },
      'pr:acme/y#S1': { id: 'pr:acme/y#S1', repo: 'acme/y', sessionId: 'S1', intervalSec: 60, enabled: true, provider: 'github', kind: 'pr' },
    },
  }), 'utf8')
  const mod = await import('../lib/index.js?write-fail=' + Date.now())
  const bag = []
  mod.apply({
    tools: { register: (t) => bag.push(t) },
    webServer: { register: () => () => {} },
    get: (n) => (n === 'agents' ? { currentInitiator: () => ({ id: 'S1' }), get: (i) => ({ id: i, status: 'idle' }) } : null),
    effect: (f) => f(), inject: () => {}, on() {},
  })
  // 制造写盘必然失败 —— 不能用 chmod 444：CI 以 root 运行时 444 照样可写，那条路在 Linux 上根本没失败过。
  // 改成把状态文件路径变成一个**目录**：open/rename 必然 EISDIR，跨平台可靠。
  const { rmSync, mkdirSync } = await import("node:fs")
  rmSync(sp, { force: true })
  mkdirSync(sp, { recursive: true })
  const call = async (name, args) => String(await bag.find((t) => t.name === name).execute(args))
  const cases = [
    ['watch_start', { repo: 'acme/new' }, '建守'],
    ['watch_stop', { repo: 'acme/x' }, '暂停'],
    ['watch_stop', { repo: 'acme/x', delete: true }, '删除'],
    ['watch_pr_stop', { repo: 'acme/y' }, 'PR 暂停'],
    ['watch_pr_stop', { repo: 'acme/y', delete: true }, 'PR 删除'],
  ]
  for (const [name, args, label] of cases) {
    const out = await call(name, args)
    assert.ok(out.includes('[error:'), label + ' 写盘失败时必须报错，实际回：' + out.slice(0, 60))
    assert.equal(/^(watching|stopped|deleted)/.test(out), false, label + ' 不能回「成功」动词')
  }
})
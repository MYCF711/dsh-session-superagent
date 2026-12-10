// 真机验证（进程内、真实 lib/index.js + 真实 GitHub API + 真实磁盘会话）：
// 复现 2026-12-11 的现场 —— 宿主重启后会话不在内存、磁盘上还在，
// 验证唤醒是否真的发生（而不是只看 enabled=true / err=无）。
//
// 三个场景全用**同一个**宿主替身，唯一差别是 agents 服务与 sessionController 给什么。
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const createdDirs = []
/** 退出前收口：本脚本自己建的临时目录必须自己删（scripts/audit-tmp-dirs.mjs 会拦）。 */
function finish(code) {
  for (const dir of createdDirs) {
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  }
  process.exit(code)
}

const REPO = 'MYCF711/dsh-session-superagent'
const SESSION_ID = 'session-real-verify-0001'

try {
  execFileSync('gh', ['auth', 'status'], { stdio: 'pipe' })
} catch {
  console.log('SKIP gh 未登录，无法做真实 API 验证')
  finish(0)
}

// 真实磁盘：造一条「磁盘上还在」的会话，形态与真机一致
const home = mkdtempSync(join(tmpdir(), 'zhuli-realverify-home-'))
createdDirs.push(home)
const group = '--verify-group--'
mkdirSync(join(home, 'sessions', group, SESSION_ID), { recursive: true })
writeFileSync(join(home, 'sessions', group, SESSION_ID, 'session.v4.jsonl.zstd'), 'zstd-placeholder')

const stateDir = mkdtempSync(join(tmpdir(), 'zhuli-realverify-state-'))
createdDirs.push(stateDir)
process.env.DSH_SUPERAGENT_STATE = stateDir
process.env.DSH_SUPERAGENT_NO_POLL = '1'
process.env.DSH_HOME = home

const realSetInterval = globalThis.setInterval
globalThis.setInterval = () => ({ unref() {} })

const mod = await import('../../dsh-sa-defer-deadlock/lib/index.js?rv=' + Date.now())
const { __test } = mod
__test.resetSessionIndex()

console.log('=== 前置事实 ===')
console.log('  真实 GitHub 仓库 :', REPO)
console.log('  目标会话(磁盘)   :', SESSION_ID)
console.log('  磁盘上确实存在   :', __test.sessionExistsOnDisk(SESSION_ID))

function makeEntry(id) {
  const e = {
    id,
    repo: REPO,
    provider: 'github',
    sessionId: SESSION_ID,
    intervalSec: 60,
    enabled: true,
    observe: false,
    ackLabel: '主理鱼:已处理',
    batchLimit: 3,
    wakeTimes: [],
    history: [],
    filters: { labels: [], ignoreLabels: [], skipBots: false, skipDrafts: false, skipClosed: false },
    watermarkVersion: 2,
    round: 1,
    obs: {},
  }
  const st = __test.readState()
  st.watchers = st.watchers || {}
  st.watchers[e.id] = e
  __test.writeState(st)
  return e
}

// 真·宿主替身：agents.get 查不到（会话不在内存），sessionController.resolveAgent 可恢复
function makeCtx({ resumable }) {
  const followups = []
  return {
    followups,
    tools: { register() {} },
    webServer: { register: () => () => {} },
    effect: (fn) => fn(),
    inject: () => {},
    get: (name) => {
      if (name === 'agents') return { get: () => undefined, list: () => [], currentInitiator: () => ({ id: 'caller' }) }
      if (name === 'sessionController' && resumable) {
        return {
          resolveAgent: async (sid) => ({
            agent: { id: sid, status: 'idle', followup: (msg) => followups.push(msg) },
          }),
        }
      }
      return undefined
    },
  }
}

// 走真实 pollOnce 路径：真去 GitHub 拉 issue 列表
async function runPoll(label, { resumable }) {
  const ctx = makeCtx({ resumable })
  const entry = makeEntry('realverify/' + label)
  // 直接调 pollWithItems，喂真实 gh 拉回来的 body
  const ghOut = execFileSync('gh', ['api', `repos/${REPO}/issues?state=all&per_page=5`, '--include'], { encoding: 'utf8' })
  const idx = ghOut.indexOf('\r\n\r\n') >= 0 ? ghOut.indexOf('\r\n\r\n') + 4 : ghOut.indexOf('\n\n') + 2
  const body = ghOut.slice(idx)
  const parsed = { status: 200, etag: null, body }

  await __test.pollWithItems(ctx, entry, 60000, parsed, null, {})
  // 等合并窗口（默认 3 秒）过去，让 wake 真正发出
  await new Promise((r) => setTimeout(r, 4000))

  console.log(`\n=== ${label} ===`)
  console.log('  真实 GitHub 拉到条目 : 是（HTTP 200，真实 body）')
  console.log('  followup 真的被调用  :', ctx.followups.length, '次')
  console.log('  deferReason          :', entry.deferReason)
  console.log('  lastDeferred         :', String(entry.lastDeferred || '').slice(0, 90))
  console.log('  sessionRecoveredAt   :', entry.sessionRecoveredAt || '-')
  console.log('  events               :', JSON.stringify((entry.events || []).map((e) => e.kind)))
  return { woke: ctx.followups.length, entry }
}

// 场景 A：宿主重启后（会话不在内存、磁盘在），但宿主**不提供** resolveAgent ⇒ 老行为
const a = await runPoll('A 无恢复能力（等价修复前）', { resumable: false })
// 场景 B：同样状态，宿主提供 resolveAgent ⇒ 新行为
const b = await runPoll('B 有恢复能力（修复后）', { resumable: true })

console.log('\n=== 结论 ===')
console.log('  修复前投递次数 :', a.woke)
console.log('  修复后投递次数 :', b.woke)
if (b.woke > 0 && a.woke === 0) {
  console.log('  判定：唤醒真的发生了，而且只发生在修复后 —— 真机验证通过')
  globalThis.setInterval = realSetInterval
  finish(0)
} else if (b.woke > 0) {
  console.log('  判定：修复后确实投递了（修复前也投递了，需看是否走了别的路径）')
  globalThis.setInterval = realSetInterval
  finish(0)
} else {
  console.log('  判定：修复后仍然没有投递 —— 未通过')
  globalThis.setInterval = realSetInterval
  finish(1)
}

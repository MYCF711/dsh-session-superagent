// `test/` 下的每个 `.mjs` 都会被 `node --test` 当成用例跑一遍（Node 的测试发现默认识别
// `test/**/*.{js,mjs,cjs}`）。所以只要某个 helper / fixture 在**顶层**有副作用，它就会在
// 每次全量测试时被「无参数」执行一次。
//
// 这条守门来自一次真实事故（2026-12-03，本机）：
//   `test/fixtures/inbox-worker.mjs` 以为自己是「被 execFile 拉着跑的 worker」，
//   直接读 `process.argv[2..4]`。裸跑时 tag = 'undefined'、count = 10，
//   于是它把 `pundefined-0`…`pundefined-9` 十条**幽灵未路由事件**写进了
//   `~/.dsh/state/session-superagent/watchers.json`（真机状态文件），
//   `seenCount` 一路涨到 45 —— 用户面板上凭空多出 10 条「没人管的事件」。
//   而全量测试照常 1640/1640 全绿，没有任何东西报警。
//
// 判据不是「读代码看有没有副作用」（看不出来），而是**真的在没有参数的情况下跑一遍**，
// 看它有没有往状态目录里写东西。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tempDir } from './fixtures/tmpdir.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')

/** test/ 下（含 fixtures/）所有非 *.test.mjs 的脚本 —— 它们才会被当成用例裸跑。 */
function helperScripts(dir = HERE, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (name === 'node_modules') continue
    if (name.endsWith('.test.mjs')) continue
    if (name.endsWith('.mjs')) { out.push(full); continue }
    // fixtures/ 之类的一层目录
    if (!name.includes('.')) helperScripts(full, out)
  }
  return out
}

const SCRIPTS = helperScripts()

test('test/ 下的 helper 脚本裸跑不能往状态目录写东西', () => {
  assert.ok(SCRIPTS.length >= 5, '扫到的 helper 脚本太少（找目录的逻辑变了？）：' + SCRIPTS.length)
  const dirty = []
  for (const script of SCRIPTS) {
    const dir = tempDir('zhuli-naked-')
    const res = spawnSync(process.execPath, [script], {
      cwd: ROOT,
      // 状态目录必须显式指向临时目录：这样「写进去」是可观测的，而不是落到真实状态
      env: { ...process.env, DSH_SUPERAGENT_STATE: dir, DSH_SUPERAGENT_OFFLINE: '1', DSH_SUPERAGENT_NO_POLL: '1' },
      encoding: 'utf8',
      timeout: 60000,
      windowsHide: true,
    })
    const files = existsSync(dir) ? readdirSync(dir) : []
    if (files.length > 0) {
      let subjects = []
      const stateFile = join(dir, 'watchers.json')
      if (existsSync(stateFile)) {
        try {
          const state = JSON.parse(readFileSync(stateFile, 'utf8'))
          subjects = (state.unrouted || []).map((row) => row.subject)
        } catch { /* 不是合法 JSON 也一样算脏 */ }
      }
      dirty.push(relative(ROOT, script) + ' → 写了 ' + files.join(',')
        + (subjects.length > 0 ? '（幽灵事件：' + subjects.slice(0, 3).join(',') + '…）' : ''))
    }
    // 退出码也要正常：裸跑崩溃同样会在全量测试里变成一条红
    assert.equal(res.status, 0, relative(ROOT, script) + ' 裸跑退出码 ' + res.status
      + '：' + String(res.stderr || '').slice(0, 300))
  }
  assert.deepEqual(dirty, [],
    '这些 helper 在被 node --test 裸跑时会污染状态：要么加参数守卫（没有 argv 就 exit 0），'
    + '要么把它们移出 test/ 目录：' + dirty.join(' ｜ '))
})

test('收件箱并发 worker 的守卫本身要在（防止有人把参数守卫删掉）', () => {
  // 上一条是黑盒（跑一遍看有没有写盘）；这一条是白盒，保证**原因**还在文件里，
  // 免得有人只把写盘那段注释掉、守卫反而丢了，下次换个方向复发。
  const worker = readFileSync(join(HERE, 'fixtures', 'inbox-worker.mjs'), 'utf8')
  assert.match(worker, /process\.argv\[2\] === undefined/, '缺参数必须直接退出（否则裸跑会用 undefined 当 tag）')
  assert.match(worker, /assertTempStateDir/, '还要有「状态目录必须是临时目录」的守卫')
})
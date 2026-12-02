// `check-profile-version.mjs` 的有效性测试。
//
// 它盯的是一个**每次发版都会复发**的坑：`sync-profile --repair` 直接重建硬链接，
// 绕过 pnpm 的版本声明 —— 文件是新的、声明停在旧值，下次 `pnpm install` 静默降级。
//
// 这里用临时 DSH_HOME 复刻场景，不碰本机真实 profile。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tempDir } from './fixtures/tmpdir.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = join(ROOT, 'scripts', 'check-profile-version.mjs')
const PKG = 'dsh-session-superagent'

/** 造一个假 DSH_HOME：profiles/<name>/{package.json, node_modules/<pkg>/package.json}。 */
function makeHome({ declared, installed }) {
  const home = tempDir('zhuli-dshhome-')
  const prof = join(home, 'profiles', 'desktop')
  mkdirSync(join(prof, 'node_modules', PKG), { recursive: true })
  writeFileSync(join(prof, 'package.json'), JSON.stringify({
    name: 'profile-desktop',
    dependencies: { [PKG]: declared },
  }, null, 2), 'utf8')
  writeFileSync(join(prof, 'node_modules', PKG, 'package.json'), JSON.stringify({
    name: PKG, version: installed,
  }), 'utf8')
  return { home, prof }
}

function run(home, args = []) {
  try {
    const stdout = execFileSync(process.execPath, [SCRIPT, ...args], {
      encoding: 'utf8', env: { ...process.env, DSH_HOME: home }, stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { code: 0, out: stdout }
  } catch (error) {
    return { code: error.status ?? 1, out: String(error.stdout || '') + String(error.stderr || '') }
  }
}

test('声明与实装一致 → PASS、退出码 0', () => {
  const { home } = makeHome({ declared: '2.0.32', installed: '2.0.32' })
  const r = run(home)
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /2\.0\.32 = 实装 2\.0\.32/)
})

test('声明落后于实装 → FAIL、退出码 1，并点明「会静默降级」', () => {
  const { home } = makeHome({ declared: '2.0.29', installed: '2.0.32' })
  const r = run(home)
  assert.equal(r.code, 1, '漂移必须非零退出：' + r.out)
  assert.match(r.out, /FAIL/)
  assert.match(r.out, /静默降级/, '要说清后果，否则没人知道为什么要修：' + r.out)
})

test('--fix 把声明改成实装版本，且只改声明', () => {
  const { home, prof } = makeHome({ declared: '2.0.29', installed: '2.0.32' })
  const before = JSON.parse(readFileSync(join(prof, 'package.json'), 'utf8'))
  const r = run(home, ['--fix'])
  assert.equal(r.code, 0, r.out)
  const after = JSON.parse(readFileSync(join(prof, 'package.json'), 'utf8'))
  assert.equal(after.dependencies[PKG], '2.0.32', '--fix 后声明应等于实装')
  // 其余字段不能被动：只改这一个依赖
  assert.equal(after.name, before.name)
  assert.deepEqual(Object.keys(after.dependencies), Object.keys(before.dependencies))
  // 修完再查必须干净
  assert.equal(run(home).code, 0, '修完应一致')
})

test('--fix 幂等：已一致时再跑不报错、不再改写', () => {
  const { home, prof } = makeHome({ declared: '2.0.32', installed: '2.0.32' })
  const before = readFileSync(join(prof, 'package.json'), 'utf8')
  assert.equal(run(home, ['--fix']).code, 0)
  assert.equal(readFileSync(join(prof, 'package.json'), 'utf8'), before, '已一致时不该改写文件')
})

test('没有 profile 目录 → SKIP、退出码 2（不是失败）', () => {
  const empty = tempDir('zhuli-nohome-')
  const r = run(empty)
  assert.equal(r.code, 2, '没部署应按「跳过」处理，不能算红：' + r.out)
  assert.match(r.out, /SKIP/)
})

test('link: 这类非版本声明不参与比较', () => {
  const { home } = makeHome({ declared: 'link:../../dev', installed: '2.0.32' })
  const r = run(home)
  assert.equal(r.code, 2, '没有可比的版本号时应跳过：' + r.out)
})

// ── file: 声明的 profile 也要查（2026-12-03 真机踩到）──────────────
// 某个 profile 声明 `file:<本仓>`，node_modules 里却是**一个月前的陈旧副本**（0.10.12），
// 而宿主加载的正是它 —— 于是 2.0.40～2.0.49 的所有修复都不生效。
// 旧版本对 file: 直接 `continue` 跳过，于是「本机部署一致」永远是绿的。
test('file: 声明的 profile 陈旧副本必须报出来（不能静默跳过）', () => {
  const repoVersion = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version
  const home = tempDir('zhuli-file-')
  const prof = join(home, 'profiles', 'stale')
  mkdirSync(join(prof, 'node_modules', PKG), { recursive: true })
  // file: 指向本仓，但 node_modules 里塞一个很旧的版本
  writeFileSync(join(prof, 'package.json'), JSON.stringify({
    name: 'dsh-profile-stale',
    dependencies: { [PKG]: 'file:' + ROOT.split(String.fromCharCode(92)).join('/') },
  }, null, 2), 'utf8')
  writeFileSync(join(prof, 'node_modules', PKG, 'package.json'), JSON.stringify({ name: PKG, version: '0.10.12' }), 'utf8')

  const r = run(home)
  assert.equal(r.code, 1, 'file: 的陈旧副本必须判失败：' + r.out)
  assert.match(r.out, /FAIL/)
  assert.match(r.out, /陈旧副本/, '要说清它是陈旧副本，实际：' + r.out)
  assert.ok(r.out.includes(repoVersion), '要报出仓库源版本')
})

test('file: 指向**别的仓库**时不参与比较（不误伤）', () => {
  const home = tempDir('zhuli-other-')
  const prof = join(home, 'profiles', 'other')
  mkdirSync(join(prof, 'node_modules', PKG), { recursive: true })
  writeFileSync(join(prof, 'package.json'), JSON.stringify({
    name: 'dsh-profile-other',
    dependencies: { [PKG]: 'file:D:/别的仓库/dsh-session-superagent' },
  }, null, 2), 'utf8')
  writeFileSync(join(prof, 'node_modules', PKG, 'package.json'), JSON.stringify({ name: PKG, version: '0.9.275' }), 'utf8')

  const r = run(home)
  assert.equal(r.code, 2, '指向别的仓库时应 SKIP，不能判红：' + r.out)
  assert.match(r.out, /SKIP/)
})

test('--fix 不得改写 file: 声明（会把链接改成固定版本号）', () => {
  const home = tempDir('zhuli-nofix-')
  const prof = join(home, 'profiles', 'stale')
  mkdirSync(join(prof, 'node_modules', PKG), { recursive: true })
  const decl = 'file:' + ROOT.split(String.fromCharCode(92)).join('/')
  writeFileSync(join(prof, 'package.json'), JSON.stringify({
    name: 'dsh-profile-stale', dependencies: { [PKG]: decl },
  }, null, 2), 'utf8')
  writeFileSync(join(prof, 'node_modules', PKG, 'package.json'), JSON.stringify({ name: PKG, version: '0.10.12' }), 'utf8')

  run(home, ['--fix'])
  const after = JSON.parse(readFileSync(join(prof, 'package.json'), 'utf8'))
  assert.equal(after.dependencies[PKG], decl, 'file: 声明必须原样保留，不能被写成 0.10.12')
})

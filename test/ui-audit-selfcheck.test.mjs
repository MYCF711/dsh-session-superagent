// ui-audit 自身的有效性测试。
//
// 为什么需要：双盲 B 组指出 ui-audit 的两个检测是**自证**的 ——
// ① 「写死颜色」整块剔除 PORTED_CSS，往里面写 hex 检出恒为 0；
// ② 「自造 token」的官方集合是从我们自己的 PORTED_CSS 抓的，先写进去就自证通过。
// 门禁自证比没有门禁更危险：它给出「11/11 满分」的假信号。这里把「能抓到」钉死。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tempDir } from './fixtures/tmpdir.mjs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * 在临时副本里跑 ui-audit，返回「写死颜色」那一行的结果。
 * 用临时目录而不是改真仓库：门禁测试绝不能污染工作树。
 */
function runAuditWith(mutateClient) {
  // 用仓库统一的 tempDir：preflight 会检查「测试不许自己建临时目录」
  const dir = tempDir('zhuli-uiaudit-')
  try {
    // 只需要 client.js 与 scripts/ui-audit.mjs —— 其余依赖在 audit 里都是可选读取
    // ui-audit.mjs 用 import.meta.url 往上一级找 client.js，所以临时目录要复刻仓库结构：
    // <tmp>/client.js + <tmp>/scripts/ui-audit.mjs
    const scriptsDir = join(dir, 'scripts')
    mkdirSync(scriptsDir, { recursive: true })
    const clientSrc = readFileSync(join(ROOT, 'client.js'), 'utf8')
    writeFileSync(join(dir, 'client.js'), mutateClient(clientSrc), 'utf8')
    copyFileSync(join(ROOT, 'scripts', 'ui-audit.mjs'), join(scriptsDir, 'ui-audit.mjs'))
    let out = ''
    try {
      out = execFileSync(process.execPath, [join(dir, 'scripts', 'ui-audit.mjs')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      out = String((error && error.stdout) || '') + String((error && error.stderr) || '')
    }
    return out
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** 从 ui-audit 输出里取某一项的状态与数字。 */
function pick(output, label) {
  const line = output.split('\n').find((l) => l.includes(label))
  if (!line) return null
  const m = line.match(/(PASS|FAIL|SKIP)\s+\S.*?\s+(\d+)\s+目标/)
  return { raw: line.trim(), status: m ? m[1] : (line.includes('FAIL') ? 'FAIL' : 'PASS'), count: m ? Number(m[2]) : null }
}

test('ui-audit：干净代码时写死颜色为 0（基线不能自己先红）', () => {
  const out = runAuditWith((src) => src)
  const row = pick(out, '写死颜色')
  assert.ok(row, '要有「写死颜色」这一项：' + out.slice(0, 400))
  assert.equal(row.count, 0, '未改动的 client.js 应为 0：' + row.raw)
})

test('ui-audit：往 PORTED_CSS 里注入 hex 必须被检出（原来这里是盲区）', () => {
  // 关键回归：原实现整块剔除 PORTED_CSS，注入后检出恒为 0
  const out = runAuditWith((src) => {
    const at = src.indexOf('const PORTED_CSS = "')
    assert.ok(at > 0, 'client.js 里应有 PORTED_CSS')
    const anchor = src.indexOf('dt-', at)
    const inject = '.dt-hub3-probe { color: ' + String.fromCharCode(35) + 'ff00aa; } '
    return src.slice(0, anchor) + inject + src.slice(anchor)
  })
  const row = pick(out, '写死颜色')
  assert.ok(row, '要有「写死颜色」这一项')
  assert.ok(row.count >= 1, '注入到 PORTED_CSS 的 hex 必须被检出，实际 ' + row.count + '：' + row.raw)
})

test('ui-audit：mask-image 的蒙版色不算写死颜色（换 token 反而坏掉）', () => {
  const out = runAuditWith((src) => src)
  const row = pick(out, '写死颜色')
  assert.equal(row.count, 0, 'mask-image 里的 #000 属于蒙版必需值，不该计入：' + row.raw)
})

test('ui-audit：自造 token 的白名单不能只靠 PORTED 自证', () => {
  // 原实现 officialTokens 全部来自 PORTED_CSS；往自造样式里写一个不存在的 token 却写进 PORTED 就会自证通过。
  // 现在白名单还接受「形状合法的官方前缀族」，但拼错的键仍要能报出来。
  const out = runAuditWith((src) => {
    // 在自造区（非 PORTED）里塞一个明显不是官方的 token
    const at = src.indexOf('const PORTED_CSS = "')
    const end = src.indexOf('";', at) + 2
    const inject = 'const PROBE_CSS = `.dt-probe { color: var(' + String.fromCharCode(45, 45) + 'dsw-alias-totally-made-up-999); }`\n'
    return src.slice(0, end) + '\n' + inject + src.slice(end)
  })
  const row = pick(out, '自造 token')
  assert.ok(row, '要有「自造 token」这一项：' + out.slice(0, 400))
  assert.ok(row.count >= 1, '编造的 token 必须被检出，实际 ' + row.count + '：' + row.raw)
})

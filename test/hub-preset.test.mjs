// Hub 预设（`cordis.patch.yml` 里的 `preset-hub` 行）的契约测试。
//
// 这个预设是「中控 Hub」的产品形态：**只做分派，不做执行**。
//
// 它原来放在 `assets/hub-preset-snippet.yml` 里，要用户自己在 `$DSH_HOME/cordis.patch.yml`
// 粘一段、或跑 `scripts/install-hub-preset.ps1`（2026-12-03 撤掉）。那是**把这个插件没做完的
// 事推给用户**：装插件的人应该直接看到「中控 Hub」模式，而不是先读一份 patch 教程。
// 现在它由本包的 bundle patch 直接声明 —— 装插件 = 有预设。
//
// 这里把几条钉死（每一条都对应一个真实会静默出错的地方）：
//   1. 声明必须留在 `cordis.patch.yml` 里，且是 `insert` 行（不是让用户手工加的顶层行）；
//   2. 插件名必须都在**已知有效**的名单里（标准预设里出现过的 = 宿主确实提供）；
//   3. **不能**有执行类工具（bash / fs / pwsh / fs-search）—— 那是 Hub 的全部意义；
//   4. `agent-instructions` 必须带 `maxBytes` —— 漏了不是「用默认值」，而是整行 `broken`
//      （实测：`$.maxBytes missing required value`，Hub 直接无法开会话）；
//   5. 非浏览器 profile 里必须能自动关掉这一行（否则启动审计挂一条「等待服务」的行）；
//   6. `order` 不能撞官方四个模式（standard 1 / ptc 2 / minimal 3 / cordis 4）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const PATCH = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8')

/** 从 `preset-hub` 那一行往下取到下一个同级 `- id:`（或文件尾），得到预设块。 */
function hubBlock() {
  const lines = PATCH.split(String.fromCharCode(10))
  const start = lines.findIndex((line) => /^\s+- id: preset-hub$/.test(line))
  assert.notEqual(start, -1, 'cordis.patch.yml 里找不到 `- id: preset-hub` 行 —— 预设没了，装插件不会出现「中控 Hub」模式')
  let end = lines.length
  const indent = lines[start].search(/\S/)
  for (let i = start + 1; i < lines.length; i += 1) {
    if (!lines[i].trim()) continue
    const at = lines[i].search(/\S/)
    if (at <= indent && /^-\s/.test(lines[i].trim())) { end = i; break }
  }
  return lines.slice(start, end).join(String.fromCharCode(10))
}

const HUB = hubBlock()
/** 预设块里的插件名（`name: '...'`）。 */
const pluginNames = [...HUB.matchAll(/^\s+name: '([^']+)'/gm)].map((m) => m[1])

/** 取自本机已知可用的标准预设；同一份名单也用于校验「名字是否有效」。 */
const KNOWN_VALID = new Set([
  '@deepseek-ai/dsh-agent-preset',
  '@deepseek-ai/dsh-persona',
  '@deepseek-ai/dsh-agent-instructions',
  '@deepseek-ai/dsh-time-context',
  '@deepseek-ai/dsh-tool-bash',
  '@deepseek-ai/dsh-tool-pwsh',
  '@deepseek-ai/dsh-tool-fs',
  '@deepseek-ai/dsh-tool-fs-search',
  '@deepseek-ai/dsh-tool-jobs',
  '@deepseek-ai/dsh-tool-schedule',
  '@deepseek-ai/dsh-skill-filesystem',
  '@deepseek-ai/dsh-tool-skill',
  '@deepseek-ai/dsh-tool-ask-user',
  '@deepseek-ai/dsh-tool-present',
  '@deepseek-ai/dsh-tool-todo',
  '@deepseek-ai/dsh-tool-web',
  '@deepseek-ai/dsh-compaction-basic',
  '@deepseek-ai/dsh-command-compact',
  '@deepseek-ai/dsh-compaction-tool-result-pruner',
])
/** cordis 内建的 Composition 行（不是包名）。 */
const BUILTIN_ROWS = new Set(['cordis:group'])

/** 执行类工具：Hub 一旦装上这些，就违背了「只做分派」。 */
const EXEC_TOOLS = [
  '@deepseek-ai/dsh-tool-bash',
  '@deepseek-ai/dsh-tool-pwsh',
  '@deepseek-ai/dsh-tool-fs',
  '@deepseek-ai/dsh-tool-fs-search',
]

test('Hub 预设：由本包的 bundle patch 声明，不再要用户手工导入', () => {
  // 声明必须在 `- insert:` 之下（bundle 层插入），不能是顶层 `- id:` 补丁行 ——
  // 后者只能改**已存在**的行，宿主会给一句 `patch: entry "preset-hub" not found` 然后什么都不做。
  const insertAt = PATCH.indexOf('- insert:')
  assert.ok(insertAt >= 0, 'cordis.patch.yml 里没有 insert 段')
  const hubAt = PATCH.indexOf('- id: preset-hub')
  assert.ok(hubAt > insertAt, 'preset-hub 必须在 insert 段里（顶层行改不到不存在的行，会静默失效）')
  // 保留的兜底路径必须真的没了：留着就是两套声明、两处会漂
  for (const gone of ['assets/hub-preset-snippet.yml', 'scripts/install-hub-preset.ps1']) {
    assert.equal(existsSync(join(ROOT, gone)), false, gone + ' 不该再存在 —— 预设已由 bundle patch 声明，留着就是让用户做插件该做的事')
  }
})

test('Hub 预设：引用的插件名都在已知有效名单里（写错名字会静默失效）', () => {
  assert.ok(pluginNames.length >= 8, '解析到的插件名太少，结构可能变了：' + pluginNames.length)
  for (const name of pluginNames) {
    if (BUILTIN_ROWS.has(name)) continue
    assert.ok(KNOWN_VALID.has(name), '预设引用了未知插件：' + name + '（宿主上没有这个包，装上会静默失效）')
  }
})

test('Hub 预设：绝不能包含执行类工具（bash / pwsh / fs / fs-search）', () => {
  for (const tool of EXEC_TOOLS) {
    assert.ok(!pluginNames.includes(tool), 'Hub 预设里出现了执行类工具 ' + tool + ' —— 「只做分派不做执行」是该预设的全部意义')
  }
})

test('Hub 预设：必须有 persona 与分派所需的能力', () => {
  assert.ok(pluginNames.includes('@deepseek-ai/dsh-persona'), '要有 persona，否则 Hub 不知道自己只做分派')
  assert.ok(pluginNames.includes('@deepseek-ai/dsh-tool-ask-user'), 'Hub 判断不了时要能问人')
  assert.ok(pluginNames.includes('@deepseek-ai/dsh-tool-schedule'), 'Hub 要能按时间窗收事件')
  assert.ok(pluginNames.includes('@deepseek-ai/dsh-skill-filesystem'), 'Hub 需要能看来源清单/技能')
})

test('Hub 预设：agent-instructions 必须带 maxBytes（漏了整行 broken）', () => {
  // 实测（2026-12-03，宿主 0.2.2-rc.2 真启动）：漏 maxBytes 时
  //   agent-instructions (@deepseek-ai/dsh-agent-instructions): invalid config:
  //     - $.maxBytes missing required value (at maxBytes)
  // 结果不是「用默认值」，而是整条预设 `broken`，Hub 会话根本开不起来。
  const at = HUB.indexOf('- id: agent-instructions')
  assert.notEqual(at, -1, '预设里没有 agent-instructions')
  const after = HUB.slice(at, at + 400)
  assert.match(after, /maxBytes:\s*\d{4,}/, 'agent-instructions 必须显式给 maxBytes（这是必填项，不是默认值）')
})

test('Hub 预设：长会话要能压缩（compaction 组）', () => {
  // Hub 是常驻会话：没有压缩，第一次撞上下文墙就废了。
  assert.ok(pluginNames.includes('@deepseek-ai/dsh-compaction-basic'), '要有 compaction-basic')
  assert.match(HUB, /isolate:\s*\n\s+compaction:\s*true/, 'compaction 组必须 isolate，否则会与主 realm 冲突')
})

test('Hub 预设：persona 必须写明「只分派、不执行」和「不许硬挑」', () => {
  // 这两句是防「派错会话」的唯一防线：派错会让 A 的事件落到 B，而 A 侧水位已推进 = 永久丢单。
  const persona = (HUB.match(/suffix: \|([\s\S]*?)(?=\n\s{12}- id:|\n?$)/) || [])[1] || ''
  assert.ok(persona.length > 200, 'persona suffix 不该是空的（当前 ' + persona.length + ' 字符）')
  assert.match(persona, /只做分派|不做执行/, 'persona 要写明只做分派不做执行')
  assert.match(persona, /hub_route/, 'persona 要明确告诉它用 hub_route 逐条判定')
  assert.match(persona, /unrouted|不许硬挑/, 'persona 要禁止「没命中就硬挑一个」')
  assert.match(persona, /labels/, 'persona 要提醒 subject 带 labels —— 不带的话按标签路由永远命不中')
})

test('Hub 预设：结构与官方 preset 同构（id / name / config.id / plugins）', () => {
  assert.match(HUB, /^\s+- id: preset-hub$/m, '行 id 必须是 preset-hub')
  assert.match(HUB, /^\s+name: '@deepseek-ai\/dsh-agent-preset'$/m, 'name 必须是 agent-preset 包')
  assert.match(HUB, /^\s+id: hub$/m, 'config.id 必须是 hub（预设列表按它对上）')
  assert.match(HUB, /^\s+name: 中控 Hub$/m, '要有人看得懂的名字（模式选择器里显示它）')
  assert.match(HUB, /^\s+plugins:$/m)
})

test('Hub 预设：order 不与官方四个模式冲突', () => {
  const order = Number((HUB.match(/^\s+order:\s*(\d+)$/m) || [])[1])
  assert.ok(Number.isFinite(order), '预设要有数字 order')
  assert.ok(![1, 2, 3, 4].includes(order), 'order 撞了官方模式（standard 1 / ptc 2 / minimal 3 / cordis 4）：' + order)
  assert.ok(order >= 5, 'order 应排在官方四个之后：' + order)
})

test('Hub 预设：非浏览器 profile 里能自动关掉（否则启动审计多一条悬空行）', () => {
  // agent-preset 的声明需要 `agentPresets` 服务，它由 `@deepseek-ai/dsh-web-app` 提供。
  // headless/CLI profile 没有这个 bundle：不关掉的话这一行会以「等待服务」永久挂着。
  assert.match(
    HUB,
    /disabled:\s*!!js[\s\S]{0,200}startedBundles[\s\S]{0,120}dsh-web-app/,
    'preset-hub 行必须有基于 startedBundles 的 disabled 表达式（无 web-app 的 profile 里自动跳过）',
  )
})

// ── 重启脚本的静态契约 ─────────────────────────────────────────────
// `scripts/restart-dsh.ps1` 会停进程、动状态文件，出错代价高。
// 它必须：只校验模式能用、备份+哈希校验、按端口找 pid（不按名字杀）、给回滚、不碰 cordis.patch.yml。
const RESTART = readFileSync(join(ROOT, 'scripts', 'restart-dsh.ps1'), 'utf8')

test('重启脚本：必须有 -WhatIf 只校验模式，且校验分支提前退出', () => {
  assert.match(RESTART, /\[switch\]\$WhatIf/, '要支持 -WhatIf')
  const whatIfAt = RESTART.indexOf('if ($WhatIf)')
  assert.ok(whatIfAt > 0, '要有 -WhatIf 分支')
  const after = RESTART.slice(whatIfAt, whatIfAt + 400)
  assert.match(after, /exit 0/, '-WhatIf 必须在停进程之前退出')
  const stopAt = RESTART.indexOf('Stop-Process')
  assert.ok(stopAt > whatIfAt, 'Stop-Process 不能出现在 -WhatIf 分支之前')
})

test('重启脚本：按端口找 pid，不按进程名杀', () => {
  assert.match(RESTART, /Get-NetTCPConnection/, '要用端口定位')
  assert.match(RESTART, /Ownership|OwningProcess/, '要取端口归属的 pid')
  assert.match(RESTART, /Stop-Process -Id \$oldPid/, '只停那个 pid')
  assert.ok(!/Stop-Process -Name/.test(RESTART), '不许按进程名批量杀（会误伤别的实例）')
})

test('重启脚本：备份状态 + 哈希校验 + 给回滚', () => {
  assert.match(RESTART, /Copy-Item.*StateFile/, '要备份状态文件')
  assert.match(RESTART, /Get-FileHash/, '要校验备份哈希')
  assert.match(RESTART, /回滚/, '要打印回滚指令')
})

test('重启脚本：不碰 cordis.patch.yml、不改 profile', () => {
  const exec = RESTART.split(String.fromCharCode(10)).filter((l) => !/^\s*#/.test(l)).join(String.fromCharCode(10))
  assert.ok(!/cordis[.]patch[.]yml/.test(exec), '重启脚本不该动 patch（那是安装脚本的事）')
  assert.ok(!/pnpm\s+add|npm\s+install/.test(exec), '不该顺手改依赖')
})

test('重启脚本：文件必须是 UTF-8 BOM（PowerShell 5.1 否则读中文会乱码）', () => {
  const raw = readFileSync(join(ROOT, 'scripts', 'restart-dsh.ps1'))
  assert.equal(raw[0], 0xEF, '要以 EF 开头')
  assert.equal(raw[1], 0xBB, '要以 BB 开头')
  assert.equal(raw[2], 0xBF, '要以 BF 开头（实测无 BOM 时中文被并入变量名，整段语法错）')
})
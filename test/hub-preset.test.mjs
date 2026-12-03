// Hub 预设（`assets/hub-preset-snippet.yml`）的契约测试。
//
// 这个预设是「中控 Hub」的产品形态：**只做分派，不做执行**。
// 它此前完全没有测试覆盖 —— 一个写错的插件名、或者误把 `dsh-tool-fs` 加进去，
// 都不会有任何东西报错，直到用户装上之后才发现「Hub 竟然能改文件」。
//
// 这里把三条钉死：
//   1. 插件名必须都在**已知有效**的名单里（标准预设里出现过的 = 宿主确实提供）；
//   2. **不能**有执行类工具（bash / fs / pwsh / fs-search）—— 那是 Hub 的全部意义；
//   3. 必须有分派所需的工具与 persona 措辞（否则它不知道该干什么）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SNIPPET = readFileSync(join(ROOT, 'assets', 'hub-preset-snippet.yml'), 'utf8')

/** 从 YAML 片段里取出所有 `name: '...'`（只取插件名，不含 config.id 之类）。 */
const pluginNames = [...SNIPPET.matchAll(/^\s+name: '([^']+)'/gm)].map((m) => m[1])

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
])

/** 执行类工具：Hub 一旦装上这些，就违背了「只做分派」。 */
const EXEC_TOOLS = [
  '@deepseek-ai/dsh-tool-bash',
  '@deepseek-ai/dsh-tool-pwsh',
  '@deepseek-ai/dsh-tool-fs',
  '@deepseek-ai/dsh-tool-fs-search',
]

test('Hub 预设：引用的插件名都在已知有效名单里（写错名字会静默失效）', () => {
  assert.ok(pluginNames.length >= 5, '解析到的插件名太少，YAML 结构可能变了：' + pluginNames.length)
  for (const name of pluginNames) {
    assert.ok(KNOWN_VALID.has(name), '预设置引用了未知插件：' + name + '（宿主上没有这个包，装上会静默失效）')
  }
})

test('Hub 预设：绝不能包含执行类工具（bash / pwsh / fs / fs-search）', () => {
  for (const tool of EXEC_TOOLS) {
    assert.ok(!pluginNames.includes(tool), 'Hub 预设里出现了执行类工具 ' + tool + ' —— 「只做分派不做执行」是该预设的全部意义')
  }
})

test('Hub 预设：必须有 persona 与分派所需的能力', () => {
  // 官方预设外壳
  assert.ok(pluginNames.includes('@deepseek-ai/dsh-agent-preset'), '要有 preset 外壳，否则装不进预设列表')
  assert.ok(pluginNames.includes('@deepseek-ai/dsh-persona'), '要有 persona，否则 Hub 不知道自己只做分派')
  // 至少能派单/问人：没有这两个，Hub 连「交给谁」都问不出来
  assert.ok(
    pluginNames.includes('@deepseek-ai/dsh-tool-ask-user') || pluginNames.includes('@deepseek-ai/dsh-tool-schedule'),
    '至少要有 ask-user 或 schedule 之一，否则无法把事件派给目标会话',
  )
})

test('Hub 预设：persona 必须写明「只分派、不执行」和「不许硬挑」', () => {
  // 这两句是防「派错会话」的唯一防线：派错会让 A 的事件落到 B，而 A 侧水位已推进 = 永久丢单。
  // persona 文本被人顺手改掉时，这条会红。
  const persona = (SNIPPET.match(/suffix: \|([\s\S]*?)(?=\n\s{6}- id:|\n?$)/) || [])[1] || ''
  assert.ok(persona.length > 20, 'persona suffix 不该是空的')
  assert.match(persona, /只做分派|不做执行/, 'persona 要写明只做分派不做执行')
  assert.match(persona, /hub_route/, 'persona 要明确告诉它用 hub_route 逐条判定')
  assert.match(persona, /unrouted|不许硬挑|不许.*挑/, 'persona 要禁止「没命中就硬挑一个」')
})

test('Hub 预设：顶层结构与官方 preset 同构（id / name / config.id / plugins）', () => {
  assert.match(SNIPPET, /^- id: preset-hub$/m, '顶层必须是 `- id: preset-hub`')
  assert.match(SNIPPET, /^\s+name: '@deepseek-ai\/dsh-agent-preset'$/m)
  assert.match(SNIPPET, /^\s+id: hub$/m, 'config.id 必须是 hub（预设列表按它对上）')
  assert.match(SNIPPET, /^\s+plugins:$/m)
  // 顶层不能有缩进错误的游离行
  const strayTop = SNIPPET.split('\n').filter((l) => l.trim() && !/^\s/.test(l) && !l.startsWith('-'))
  assert.deepEqual(strayTop, [], '有缩进错误的顶层行：' + JSON.stringify(strayTop))
})

// ── 安装脚本的静态契约 ─────────────────────────────────────────────
// 这个脚本要改 `cordis.patch.yml`（DSH 启动配置），改错会让宿主起不来。
// 它此前**零测试**。这里做静态审查：既有的安全措施不能被顺手删掉。
const INSTALLER = readFileSync(join(ROOT, 'scripts', 'install-hub-preset.ps1'), 'utf8')

test('安装脚本：必须有备份 + 哈希校验 + 失败回滚', () => {
  assert.match(INSTALLER, /Copy-Item.*\$Backup/, '要先备份')
  assert.match(INSTALLER, /Get-FileHash/, '要校验备份哈希')
  assert.match(INSTALLER, /备份哈希不一致.*中止|backupHash -ne/, '哈希不一致必须中止')
  // 回滚必须在 **catch 里真的执行**，不能只是 Write-Output 打印一行让人自己敲 —— 两者都含 Copy-Item，只匹配字面会假过（实测删掉 catch 里的回滚仍然 pass）
  const rollbackExec = INSTALLER.split(String.fromCharCode(10))
    .filter((line) => !line.trim().startsWith('Write-Output'))
    .some((line) => new RegExp("Copy-Item -LiteralPath \\$Backup -Destination \\$Patch").test(line))
  assert.ok(rollbackExec, 'catch 里要真的回滚（不是只打印指令）')
})

test('安装脚本：必须幂等（已存在 preset-hub 就不再插）', () => {
  assert.match(INSTALLER, /已存在 \$Marker，无需重复安装|无需重复安装/, '要有幂等分支')
  assert.match(INSTALLER, /exit 0/, '幂等时应正常退出')
})

test('安装脚本：写入不能带 BOM（BOM 会让 YAML 第一行非法）', () => {
  // PowerShell 5.1 的 Set-Content -Encoding UTF8 会写 BOM —— 脚本注释里点名过这个坑
  assert.match(INSTALLER, /UTF8Encoding\(\$false\)/, '必须用不带 BOM 的 UTF8Encoding')
  // 只看**非注释行**：脚本第 47 行是在注释里点名这个坑，不该被判为违规
  // 只看**非注释行**：脚本第 47 行是在注释里点名这个坑，不该被判为违规
  const execLines = INSTALLER.split(String.fromCharCode(10))
    .filter((line) => !new RegExp("^\\s*#").test(line))
    .join(String.fromCharCode(10))
  assert.ok(!new RegExp("Set-Content[^\\n]*-Encoding\\s+UTF8\\b").test(execLines),
    '不能用会写 BOM 的 Set-Content -Encoding UTF8')
  assert.match(INSTALLER, /TrimStart\(\[char\]0xFEFF\)/, '片段要剥掉可能存在的 BOM')
})

test('安装脚本：拼接前把片段末尾规范成一个换行（否则多出空行）', () => {
  assert.match(INSTALLER, /TrimEnd\(\)\s*\+\s*\[Environment\]::NewLine/, '拼接前要 TrimEnd 再补一个换行')
})

test('安装脚本：不重启、不写 profile，只动 patch', () => {
  assert.ok(!/Stop-Process|taskkill|Restart-/i.test(INSTALLER), '安装脚本不许停/重启宿主（铁律 1）')
  assert.ok(!/profiles?[\/]/i.test(INSTALLER), '不该碰 profile 目录')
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
  // 停进程只能在 WhatIf 之后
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
  // 只看**非注释行**：脚本注释里写着「不改 cordis.patch.yml」，那是在说明边界，不算违规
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

// Hub 预设（`cordis.patch.yml` 里的 `preset-hub` 行）的契约测试。
//
// 这个预设是「SuperAgent」的产品形态：**只做分派，不做执行**。
//
// 它原来放在 `assets/hub-preset-snippet.yml` 里，要用户自己在 `$DSH_HOME/cordis.patch.yml`
// 粘一段、或跑 `scripts/install-hub-preset.ps1`（2026-12-03 撤掉）。那是**把这个插件没做完的
// 事推给用户**：装插件的人应该直接看到「SuperAgent」模式，而不是先读一份 patch 教程。
// 现在它由本包的 bundle patch 直接声明 —— 装插件 = 有预设。
//
// ── 这份测试为什么长得像「迷你 YAML 解析器」而不是一堆正则 ──────────────────
// 第一版是正则版，被一份独立黑盒审查打穿了五处（2026-12-03，全部可复现）：
//   · 把 `maxBytes: 65536` 从 `agent-instructions` **挪到隔壁 `time-context` 行** ——
//     宿主 `broken`、Hub 开不出来，而测试 15/15 全绿（正则只看「id 行后面 400 字符」）；
//   · 往预设里加 `dsh-tool-subagent` / `dsh-tool-web` —— 真的长出 `subagent` / `web_fetch`
//     并能实调用，测试仍全绿（白名单式 `EXEC_TOOLS` 只拦了 bash/pwsh/fs/fs-search）；
//   · 把 `disabled` 表达式的 `!` 去掉（语义反向：web profile 里 Hub 反而消失）—— 全绿；
//   · 插件行名写错 / 插件 `disabled` / `lib/index.js` 抛异常 —— Hub 名册照常在、
//     工具集从 22 塌到 8、`hub_route` 全套消失，测试全绿。
// 结论：**「包含某段文字」不算验证**（本仓 AGENTS 坑表第 7 条）。所以下面改成
// 先把预设块解析成结构（行 / 子树 / 标量），再对结构断言；能真求值的就真求值。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const PATCH_TEXT = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8')

// ── 迷你 YAML（只支持本文件用到的子集：块状 map / 序列、`|` 与 `>-` 折叠标量）────
//
// 为什么自己写：仓库的 node_modules 里没有 js-yaml，而测试**不允许联网装包**。
// 这个解析器只求能把 patch 读成「对象 + 数组」，不追求 YAML 全集。

/** 解析一个 `|` / `>-` 块标量的内容行（已去掉公共缩进）。 */
function foldScalar(lines, style) {
  if (style.startsWith('|')) return lines.join('\n') + (lines.length > 0 ? '\n' : '')
  // `>-` 与 `>`
  return lines.join(' ').replace(/\s+/g, ' ').trim()
}

/** 把一段文本解析成 JS 值（对象 / 数组）。缩进用空格数，两格一级。 */
function parseYaml(text) {
  const raw = text.split(/\r?\n/)
  let i = 0
  const indentOf = (line) => line.length - line.trimStart().length
  const isBlank = (line) => line.trim() === '' || line.trim().startsWith('#')

  /** 读一个块标量：从当前行往下收集缩进更深的行。 */
  function readBlockScalar(parentIndent) {
    const collected = []
    let bodyIndent = null
    while (i < raw.length) {
      const line = raw[i]
      if (line.trim() === '') { collected.push(''); i += 1; continue }
      if (indentOf(line) <= parentIndent) break
      if (bodyIndent === null) bodyIndent = indentOf(line)
      collected.push(line.slice(Math.min(bodyIndent, indentOf(line))))
      i += 1
    }
    while (collected.length > 0 && collected[collected.length - 1] === '') collected.pop()
    return collected
  }

  /** `!!js` 标签：保留表达式原文。 */
  function parseInlineValue(value) {
    const trimmed = value.trim()
    if (trimmed.startsWith('!!js')) {
      const body = trimmed.slice(4).trim()
      return { __jsExpr: body.replace(/^['"]|['"]$/g, '') }
    }
    if (trimmed.startsWith("'") && trimmed.endsWith("'")) return trimmed.slice(1, -1).replace(/''/g, "'")
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) return trimmed.slice(1, -1)
    if (trimmed === 'true') return true
    if (trimmed === 'false') return false
    if (trimmed === '[]') return []
    if (/^-?\d+$/.test(trimmed)) return Number(trimmed)
    return trimmed
  }

  /** 读一个序列项（`- key: v` 或 `- v`）及其后续同项的键。 */
  function readNode(indent) {
    const first = raw.findIndex((line, index) => index >= i && !isBlank(line))
    if (first < 0) { i = raw.length; return null }
    if (first > i) i = first
    const line = raw[i]
    if (isBlank(line)) { i += 1; return readNode(indent) }
    if (indentOf(line) < indent) return null
    if (line.trim().startsWith('- ') || line.trim() === '-') return readSequence(indentOf(line))
    return readMapping(indentOf(line))
  }

  function readSequence(indent) {
    const out = []
    while (i < raw.length) {
      const line = raw[i]
      if (isBlank(line)) { i += 1; continue }
      if (indentOf(line) !== indent || !line.trim().startsWith('-')) break
      const rest = line.trim().slice(1).trim()
      i += 1
      if (rest === '') {
        const child = readNode(indent + 1)
        out.push(child === null ? null : child)
        continue
      }
      // `- key: value` 形式：把这一项当 map 读，先手动灌入第一个键
      if (/^[\w$-]+:/.test(rest)) {
        const item = {}
        const childIndent = indent + 2
        applyKeyValue(item, rest, childIndent)
        // 后续同项的其它键（缩进 == childIndent）
        while (i < raw.length) {
          const next = raw[i]
          if (isBlank(next)) { i += 1; continue }
          if (indentOf(next) < childIndent) break
          if (indentOf(next) === childIndent && /^[\w$-]+:/.test(next.trim())) {
            const text = next.trim()
            i += 1
            applyKeyValue(item, text, childIndent)
            continue
          }
          break
        }
        out.push(item)
        continue
      }
      out.push(parseInlineValue(rest))
    }
    return out
  }

  /** 处理 `key: value` / `key:` + 子块 两种形态。 */
  function applyKeyValue(target, text, keyIndent) {
    const at = text.indexOf(':')
    const key = text.slice(0, at).trim()
    const rawValue = text.slice(at + 1).trim()
    if (rawValue === '') {
      const child = readNode(keyIndent + 1)
      target[key] = child === null ? null : child
      return
    }
    if (/^[|>][-+]?$/.test(rawValue)) {
      target[key] = foldScalar(readBlockScalar(keyIndent), rawValue)
      return
    }
    target[key] = parseInlineValue(rawValue)
  }

  function readMapping(indent) {
    const out = {}
    while (i < raw.length) {
      const line = raw[i]
      if (isBlank(line)) { i += 1; continue }
      if (indentOf(line) < indent) break
      if (indentOf(line) > indent) break
      if (line.trim().startsWith('- ')) break
      const text = line.trim()
      i += 1
      applyKeyValue(out, text, indent)
    }
    return out
  }

  const root = readNode(0)
  return root
}

/** 顶层 patch 列表。 */
const PATCH = parseYaml(PATCH_TEXT)

/** `- insert:` 段里的行（本包只用一个 insert 段）。 */
const INSERTED = (() => {
  const inserted = []
  for (const row of PATCH) {
    if (row && typeof row === 'object' && Array.isArray(row.insert)) inserted.push(...row.insert)
  }
  return inserted
})()

const HUB = INSERTED.find((row) => row && row.id === 'preset-hub')
const PLUGIN_ROW = INSERTED.find((row) => row && row.id === 'session-superagent')

/** preset-hub 的 `config.plugins` 子树。 */
const PLUGINS = HUB && HUB.config && Array.isArray(HUB.config.plugins) ? HUB.config.plugins : []
const pluginNames = PLUGINS.map((row) => row && row.name).filter(Boolean)

/** 各插件行的 id → 该行（用于「某个 config 挂在谁身上」这类断言）。 */
const byId = new Map(PLUGINS.filter((row) => row && row.id).map((row) => [row.id, row]))

/** 递归取全部 `name:`（含 compaction 子组里的）。 */
function allNames(rows, out = []) {
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== 'object') continue
    if (row.name) out.push(row.name)
    if (Array.isArray(row.config)) allNames(row.config, out)
  }
  return out
}

// ── 判据 1：声明位置 ────────────────────────────────────────────────
test('Hub 预设：由本包的 bundle patch 声明（insert 行），不再要用户手工导入', () => {
  assert.ok(HUB, 'cordis.patch.yml 的 insert 段里找不到 `- id: preset-hub` —— 装插件不会出现「SuperAgent」模式')
  // 顶层 `- id: preset-hub` 是「改一个已存在的行」：宿主只会打印 `patch: entry "preset-hub" not found`
  // （实测 stderr 是 0 字节，走 logger），然后什么都不做 —— 静默失效。
  const topLevel = PATCH.filter((row) => row && typeof row === 'object' && !Array.isArray(row.insert) && row.id === 'preset-hub')
  assert.deepEqual(topLevel, [], 'preset-hub 不能是顶层补丁行（顶层只能改已存在的行，宿主会静默跳过）')
  // 兜底路径必须真的没了：留着就是两套声明、两处会漂
  for (const gone of ['assets/hub-preset-snippet.yml', 'scripts/install-hub-preset.ps1']) {
    assert.equal(existsSync(join(ROOT, gone)), false, gone + ' 不该再存在 —— 预设已由 bundle patch 声明')
  }
})

test('Hub 预设：插件本体也在同一个 insert 段里（否则预设引用的工具不存在）', () => {
  // 独立审查实测：插件行名写错 / 被 disable / import 抛异常时，**Hub 仍然在名册里、
  // `broken` 仍然为空、会话照样能开**，只是工具集从 22 个塌到 8 个，`hub_route` 全套消失，
  // 且 stderr 只报插件那一行、不报 Hub。也就是说「Hub 存在」根本不能证明插件活着。
  // 测试能做的是钉住「两个声明必须同批一起发」，宿主的静默降级另见 docs 的已知限制。
  assert.ok(PLUGIN_ROW, 'insert 段里必须同时声明 `session-superagent` 插件本体')
  assert.equal(PLUGIN_ROW.name, 'dsh-session-superagent', '插件行的 name 必须是本包名')
  assert.equal(PLUGIN_ROW.disabled, undefined, '插件本体的声明不该被 disable（disabled 会让 Hub 静默降级到 8 工具）')
})

// ── 判据 2：插件名有效性 ────────────────────────────────────────────
/** 官方 preset 里出现过的包名（本机实测存在）+ cordis 内建 Composition 行。 */
const KNOWN_VALID = new Set([
  '@deepseek-ai/dsh-persona',
  '@deepseek-ai/dsh-agent-instructions',
  '@deepseek-ai/dsh-time-context',
  '@deepseek-ai/dsh-tool-schedule',
  '@deepseek-ai/dsh-skill-filesystem',
  '@deepseek-ai/dsh-tool-skill',
  '@deepseek-ai/dsh-tool-ask-user',
  '@deepseek-ai/dsh-tool-present',
  '@deepseek-ai/dsh-compaction-basic',
  '@deepseek-ai/dsh-command-compact',
  '@deepseek-ai/dsh-compaction-tool-result-pruner',
])
const BUILTIN_ROWS = new Set(['cordis:group'])

test('Hub 预设：引用的插件名都在已知有效名单里（写错名字会静默失效）', () => {
  assert.ok(pluginNames.length >= 8, '解析到的插件名太少，结构可能变了：' + pluginNames.length)
  for (const name of allNames(PLUGINS)) {
    if (BUILTIN_ROWS.has(name)) continue
    assert.ok(KNOWN_VALID.has(name), '预设引用了未知插件：' + name + '（宿主上没有这个包，装上会静默失效）')
  }
})

// ── 判据 3：不能有执行类工具（改成白名单外一律不许）──────────────────
/**
 * 允许出现在 Hub 预设里的插件（正面清单）。
 *
 * 为什么从「黑名单」改成「白名单」：黑名单天然漏项。独立审查实测往预设里加
 * `dsh-tool-subagent` 会长出 `subagent` 并真起子代理、加 `dsh-tool-web` 会长出 `web_fetch`，
 * 而当时只拦 bash/pwsh/fs/fs-search 的测试**全绿**。白名单的规矩是「没列进来就是不许加」，
 * 加一个新的必须同时改这里 —— 改的时候人会看到上面这段理由。
 */
const ALLOWED = new Set([
  '@deepseek-ai/dsh-persona',
  '@deepseek-ai/dsh-agent-instructions',
  '@deepseek-ai/dsh-time-context',
  '@deepseek-ai/dsh-tool-schedule',
  '@deepseek-ai/dsh-skill-filesystem',
  '@deepseek-ai/dsh-tool-skill',
  '@deepseek-ai/dsh-tool-ask-user',
  '@deepseek-ai/dsh-tool-present',
  '@deepseek-ai/dsh-compaction-basic',
  '@deepseek-ai/dsh-command-compact',
  '@deepseek-ai/dsh-compaction-tool-result-pruner',
  'cordis:group',
])

test('Hub 预设：只允许白名单里的插件（多一个都不行 —— 白名单才是真正的减法）', () => {
  for (const name of allNames(PLUGINS)) {
    assert.ok(ALLOWED.has(name), 'Hub 预设加了白名单外的插件：' + name
      + '。分派器不该有执行 / 联网 / 子代理能力；确需新增请同时更新 ALLOWED 与文档里的工具面清单')
  }
  // 明确的四个高危包再点一次名（防止有人把它们加进 ALLOWED 图省事）
  for (const tool of ['@deepseek-ai/dsh-tool-bash', '@deepseek-ai/dsh-tool-pwsh', '@deepseek-ai/dsh-tool-fs', '@deepseek-ai/dsh-tool-fs-search', '@deepseek-ai/dsh-tool-subagent', '@deepseek-ai/dsh-tool-web', '@deepseek-ai/dsh-tool-jobs', '@deepseek-ai/dsh-tool-workflow']) {
    assert.ok(!allNames(PLUGINS).includes(tool), 'Hub 预设里出现了执行类工具 ' + tool + ' —— 「只做分派不做执行」是该预设的全部意义')
  }
})

// ── 判据 4：必须有 persona / 分派能力 ───────────────────────────────
test('Hub 预设：必须有 persona 与分派所需的能力', () => {
  // 独立审查实测：删掉 persona 行后 Hub **正常 22 工具、零信号** ——
  // 也就是说「只做分派」这句话根本没进 prompt，而当时没有任何断言会红。
  const persona = byId.get('persona')
  assert.ok(persona, '要有 persona 行，否则 Hub 不知道自己只做分派')
  assert.equal(persona.name, '@deepseek-ai/dsh-persona')
  assert.ok(persona.config && typeof persona.config.suffix === 'string' && persona.config.suffix.length > 200,
    'persona 的 suffix 必须真的是一段提示词')
  assert.ok(byId.get('tool-ask-user'), 'Hub 判断不了时要能问人')
  assert.ok(byId.get('tool-schedule'), 'Hub 要能按时间窗收事件')
})

test('Hub 预设：skill-filesystem 必须挂官方技能目录（否则这行形同虚设）', () => {
  // 官方 `presets/standard.patch.yml` 给 skill-filesystem 配了 `customSkillDirs`，
  // 指向 `dsh-agent-preset` 自带的 `skills/`（实测解析到 …/@deepseek-ai/dsh-agent-preset/skills，
  // 里面是 `dsh-doc`）。2026-12-03 只照抄了包名、没照抄这段 config：行在、服务在，
  // 但 hub 会话看不到这些技能 —— 属于「装上了但瞎了」，静态测试也看不出来
  // （是我把两份 preset 的子行逐个比对时才发现的）。
  const row = byId.get('skill-filesystem')
  assert.ok(row, 'Hub 需要能看技能/来源清单，缺 skill-filesystem 行')
  const dirs = row.config && row.config.customSkillDirs
  assert.ok(Array.isArray(dirs) && dirs.length >= 1, 'skill-filesystem 必须配 customSkillDirs（照抄官方 standard），否则看不到随包技能')
  const expr = String((dirs[0] && dirs[0].__jsExpr) || dirs[0] || '')
  assert.match(expr, /dsh-agent-preset/, 'customSkillDirs 必须指向 dsh-agent-preset 的 skills 目录（官方做法）')
  assert.match(expr, /skills/, 'customSkillDirs 必须带上 skills 子目录')
  assert.ok(byId.get('tool-skill'), '有 skill-filesystem 就要有 tool-skill，否则模型调不到 skill 工具')
})

test('Hub 预设：persona 必须写明「只分派、不执行」和「不许硬挑」', () => {
  // 这两句是防「派错会话」的唯一防线：派错会让 A 的事件落到 B，而 A 侧水位已推进 = 永久丢单。
  const persona = byId.get('persona').config.suffix
  assert.match(persona, /只做分派|不做执行/, 'persona 要写明只做分派不做执行')
  assert.match(persona, /hub_route/, 'persona 要明确告诉它用 hub_route 逐条判定')
  assert.match(persona, /unrouted|不许硬挑/, 'persona 要禁止「没命中就硬挑一个」')
  assert.match(persona, /labels/, 'persona 要提醒 subject 带 labels —— 不带的话按标签路由永远命不中')
})

// ── 判据 5：agent-instructions 的 maxBytes 必须挂在**它自己**身上 ─────
test('Hub 预设：agent-instructions 必须带 maxBytes（漏了整行 broken）', () => {
  // 实测（2026-12-03，宿主 0.2.2-rc.2 真启动）：漏 maxBytes 时
  //   agent-instructions (@deepseek-ai/dsh-agent-instructions): invalid config:
  //     - $.maxBytes missing required value (at maxBytes)
  // 结果不是「用默认值」，而是整条预设 `broken`，Hub 会话根本开不起来。
  //
  // 这条以前是正则（看 id 行后 400 字符），审查把 `maxBytes` **挪到隔壁 time-context 行**
  // 就绕过去了：宿主 broken，测试仍全绿。所以现在读结构。
  const row = byId.get('agent-instructions')
  assert.ok(row, '预设里没有 agent-instructions 行')
  assert.ok(row.config && Number.isFinite(row.config.maxBytes) && row.config.maxBytes >= 4096,
    'agent-instructions 自己的 config 里必须有 maxBytes（这是必填项，不是默认值）：' + JSON.stringify(row.config))
  // 反向：不许把 maxBytes 挪到别的行上充数
  for (const [id, other] of byId) {
    if (id === 'agent-instructions' || !other.config || Array.isArray(other.config)) continue
    assert.equal(other.config.maxBytes, undefined, 'maxBytes 是 agent-instructions 的必填项，不该出现在 ' + id + ' 行上')
  }
})

// ── 判据 6：压缩组结构必须与官方一致 ─────────────────────────────────
test('Hub 预设：压缩组必须 isolate（否则 preset 服务报错）', () => {
  // 独立审查实测：删掉 isolate 后宿主报
  //   broken: Preset services require isolate realms: compaction, toolResultPruner
  // 但「删掉整个 compaction 组」Hub 照样 22 工具 —— 所以这条是**策略**断言（Hub 要能扛长会话），
  // 不是宿主要求。理由写在断言消息里，免得后来人以为可以随手删。
  const group = byId.get('compaction')
  assert.ok(group, 'Hub 是常驻会话：没有压缩，第一次撞上下文墙就废了')
  assert.equal(group.name, 'cordis:group')
  assert.equal(group.group, true)
  assert.deepEqual(group.isolate, { compaction: true, toolResultPruner: true },
    'isolate 必须与官方 standard 预设逐字一致（缺了宿主会报 Preset services require isolate realms）')
  const names = allNames(Array.isArray(group.config) ? group.config : [])
  assert.ok(names.includes('@deepseek-ai/dsh-compaction-basic'), '要有 compaction-basic')
  assert.ok(names.includes('@deepseek-ai/dsh-command-compact'), '要有 command-compact')
})

// ── 判据 7：结构与 order ────────────────────────────────────────────
test('Hub 预设：结构与官方 preset 同构（id / name / config.id / plugins）', () => {
  assert.equal(HUB.id, 'preset-hub', '行 id 必须是 preset-hub')
  assert.equal(HUB.name, '@deepseek-ai/dsh-agent-preset', 'name 必须是 agent-preset 包')
  // 2.0.60 改名：中控 Hub → SuperAgent。id 同步改为 superagent（代码里没有硬编码旧 id）。
  assert.equal(HUB.config.id, 'superagent', 'config.id 必须是 superagent（预设列表按它对上）')
  assert.equal(HUB.config.name, 'SuperAgent', '显示名要驼峰成 SuperAgent')
  assert.equal(HUB.config.name, 'SuperAgent', '要有人看得懂的名字（模式选择器里显示它）')
  assert.ok(typeof HUB.config.description === 'string' && HUB.config.description.length > 10, '要有 description（选择器副标题）')
  assert.ok(Array.isArray(HUB.config.plugins) && HUB.config.plugins.length >= 8, 'plugins 数量明显不对')
})

test('Hub 预设：order 不与官方四个模式冲突', () => {
  const order = HUB.config.order
  assert.ok(Number.isInteger(order), '预设要有整数 order')
  assert.ok(![1, 2, 3, 4].includes(order), 'order 撞了官方模式（standard 1 / ptc 2 / minimal 3 / cordis 4）：' + order)
})

// ── 判据 8：disabled 守卫要真的求值，不只看字符串 ─────────────────────
/** 用两个假的 profileContext 真求值一次 disabled 表达式。 */
function disabledValue(startedBundles) {
  const expr = HUB.disabled && HUB.disabled.__jsExpr
  assert.ok(expr, 'preset-hub 行必须有 disabled 表达式（否则 headless profile 里会挂一条等待服务的行）')
  const ctxStub = { get: (key) => (key === 'profileContext' ? { name: 'probe', startedBundles } : undefined) }
  // eslint-disable-next-line no-new-func -- 与 loader 同一语义：表达式里能直接用 ctx 上的服务
  return new Function('ctx', 'with (ctx) { return (' + expr + ') }')(ctxStub)
}

test('Hub 预设：disabled 守卫在两种 profile 下都求值正确（不是只看写法）', () => {
  // 独立审查实测：把表达式里的 `!` 去掉（语义反向）后，web profile 里 Hub **消失**，
  // 而当时的测试只正则匹配 "startedBundles...dsh-web-app"，全绿通过。
  assert.equal(disabledValue(['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-session-superagent']), false,
    '浏览器型 profile（有 web-app）里必须启用，否则装了插件也看不到「SuperAgent」')
  assert.equal(disabledValue(['@deepseek-ai/dsh-base', 'dsh-session-superagent']), true,
    'base-only / headless profile（无 web-app）里必须跳过，否则启动审计挂一条「等待服务」')
  assert.equal(disabledValue([]), true, '拿不到 bundle 列表时也必须跳过（宁可没有模式，不要悬空行）')
})

// ── 重启脚本的静态契约（与本预设无关，历史包袱，保留）──────────────────
const RESTART = readFileSync(join(ROOT, 'scripts', 'restart-dsh.ps1'), 'utf8')

test('重启脚本：必须有 -WhatIf 只校验模式，且校验分支提前退出', () => {
  assert.match(RESTART, /\[switch\]\$WhatIf/, '要支持 -WhatIf')
  const whatIfAt = RESTART.indexOf('if ($WhatIf)')
  assert.ok(whatIfAt > 0, '要有 -WhatIf 分支')
  assert.match(RESTART.slice(whatIfAt, whatIfAt + 400), /exit 0/, '-WhatIf 必须在停进程之前退出')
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
// ── sat_presets：预设列表必须现查，不能写死 ────────────────────────────
// 用户 2026-12-04 要求：「可选项不应该写死，而是动态读取，dsh 当前可选哪些预设就显示哪些」。
// 关键契约：**拿不到列表 ≠ 列表为空**。前者是「我不知道」，后者是「一个都没有」——
// 对调用方是相反的意思，混为一谈就会让人以为这个宿主不支持预设。
test('sat_presets：读不到注册表时返回 ok:false，不能伪装成空列表', async () => {
  process.env.DSH_SUPERAGENT_STATE = (await import('./fixtures/tmpdir.mjs')).tempDir('sat-presets-none-')
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  process.env.DSH_SUPERAGENT_NO_PATCH_PRESETS = '1'
  process.env.DSH_SUPERAGENT_OFFLINE = '1'
  const mod = await import('../lib/index.js?sat-presets-none=' + Date.now())
  const { createTestHost } = await import('./fixtures/host.mjs').catch(() => ({}))
  // 一个什么服务都不给的最小 ctx：预设服务缺席
  const registered = []
  const ctx = {
    tools: { register: (t) => registered.push(t) },
    webServer: { register: () => () => {} },
    agents: { currentInitiator: () => ({ id: 's1' }), get: () => undefined },
    get: () => undefined,
    effect: (fn) => fn(),
    inject: () => {},
  }
  if (typeof mod.apply === 'function') { try { await mod.apply(ctx) } catch {} }
  const tool = registered.find((t) => t.name === 'sat_presets')
  if (!tool) return // 装配方式不同则跳过，不假通过
  const out = JSON.parse(await tool.execute({ format: 'json' }))
  assert.equal(out.ok, false, '读不到要明确 ok:false')
  assert.ok(out.reason, '要给出为什么读不到')
  // 2.0.69 起语义细化：ok:false 仍表示「不是完整列表」，但 presets 里会给出
  // 本插件自己确定知道的那一个（不再返回空数组假装什么都没有）。
  assert.equal(out.partial, true, '要标明是部分结果')
  assert.ok(out.presets.some((x) => x.id === 'superagent'), '自带预设是确定事实，必须给出')
})

// 2026-12-04 实测：在真实 DSH 宿主上 `agentPresets` / `agentPreset` / `presets` /
// `presetRegistry` 四个候选**一个都没有** —— 也就是说 sat_presets 此前永远只回「拿不到」，
// 而 README 写着「可以现查本机有哪些预设可选」，名不副实。
//
// 改成两级：宿主注册表（拿得到最全）+ 本插件自己声明的（一定知道）。
// 仍然不编造：宿主没交出来的就是不知道，用 ok:false + partial:true 表达「这不是完整列表」。
test('sat_presets：拿不到宿主注册表时，仍要给出自己确定知道的预设', async () => {
  const { tempDir } = await import('./fixtures/tmpdir.mjs')
  process.env.DSH_SUPERAGENT_STATE = tempDir('sp-fallback-')
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  process.env.DSH_SUPERAGENT_NO_PATCH_PRESETS = '1'
  process.env.DSH_SUPERAGENT_OFFLINE = '1'
  const mod = await import('../lib/index.js?sp-fallback=' + Date.now())
  const bag = []
  mod.apply({
    tools: { register: (t) => bag.push(t) },
    webServer: { register: () => () => {} },
    // 一个什么预设服务都不给的 ctx：模拟真实宿主
    get: (n) => (n === 'agents' ? { currentInitiator: () => ({ id: 'h' }), get: (i) => ({ id: i, status: 'idle' }) } : null),
    effect: (f) => f(), inject: () => {}, on() {},
  })
  const tool = bag.find((t) => t.name === 'sat_presets')
  assert.ok(tool, 'sat_presets 必须注册')
  const out = JSON.parse(await tool.execute({ format: 'json' }))
  assert.equal(out.ok, false, 'ok:false 表示「这不是完整列表」，不是「什么都没读到」')
  assert.ok(out.reason, '要给出为什么读不到')
  assert.equal(out.partial, true, '必须标明是部分结果')
  // 自己声明的那一个必须给出
  const own = out.presets.find((x) => x.id === 'superagent')
  assert.ok(own, '本插件自带 superagent 预设是确定事实，必须列出来')
  assert.equal(own.name, 'SuperAgent')
  assert.equal(own.source, 'built-in')
  // 不能编造宿主里可能存在的其它预设
  for (const made of ['standard', 'ptc', 'minimal', 'cordis']) {
    assert.equal(out.presets.some((x) => x.id === made), false,
      '宿主没交出来的预设不能编造：' + made)
  }
})

// 取经 dsh-chief 6.1：它按宿主版本给三档兼容状态（完整可用/走适配层/提示升级）。
// 我们只在 package.json 声明了 engines.dsh 范围，**运行时从不检查**。
//
// 但关键约束是：**运行时版本号读不到就不能编**。
// 官方实现几乎都在 asar 内，profileContext 能确认的字段只有 startedBundles。
test('watch_doctor：宿主版本读不到时要明说，不能编造版本号', async () => {
  const { tempDir } = await import('./fixtures/tmpdir.mjs')
  process.env.DSH_SUPERAGENT_STATE = tempDir('ver-')
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  process.env.DSH_SUPERAGENT_NO_PATCH_PRESETS = '1'
  process.env.DSH_SUPERAGENT_OFFLINE = '1'
  const mod = await import('../lib/index.js?ver=' + Date.now())
  const bag = []
  mod.apply({
    tools: { register: (t) => bag.push(t) },
    webServer: { register: () => () => {} },
    // 一个不提供 profileContext 的 ctx：模拟真实宿主（我们确认它没给 version）
    get: (n) => (n === 'agents' ? { currentInitiator: () => ({ id: 'h' }), get: (i) => ({ id: i, status: 'idle' }) } : null),
    effect: (f) => f(), inject: () => {}, on() {},
  })
  const doctor = bag.find((t) => t.name === 'watch_doctor')
  assert.ok(doctor, 'watch_doctor 必须注册')
  const out = String(await doctor.execute({}))
  const line = out.split('\n').find((l) => l.includes('宿主版本'))
  assert.ok(line, '必须报告宿主版本档位：' + out.slice(0, 200))
  assert.ok(line.includes('读不到'), '读不到时要明说：' + line)
  assert.ok(line.includes('>=0.2.2-rc.1'), '要给出声明的兼容范围供人判断：' + line)
  // 反向：不能出现任何具体的伪版本号（声明范围自身带的版本号不算）
  const pkgRange = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).engines.dsh
  assert.ok(line.includes(pkgRange), '要报出与 package.json 完全相同的声明范围（单一来源）：' + line)
  const declared = pkgRange
  assert.equal(/\d+\.\d+\.\d+/.test(line.replace(declared, '')), false,
    '不能编造宿主版本号：' + line)
})

// watch_doctor 的宿主版本判定按 package.json 声明的分段范围逐段 [lo, hi) 比较：
// 0.4 线（0.4.0-alpha.1 起）在范围内，0.5.0 越界。0.4.0-alpha.1 在默认 semver 模式下
// 也只有在范围里写了 core=0.4.0 的那一段才会被接纳（与 test/dsh-engines.test.mjs 同一个坑）。
test('watch_doctor：宿主版本按声明范围判定（0.4 线在内，0.5.0 报超出）', async () => {
  const { tempDir } = await import('./fixtures/tmpdir.mjs')
  for (const [version, label] of [
    ['0.4.0-alpha.1', '在声明范围'],
    ['0.4.0-rc.1', '在声明范围'],
    ['0.4.0-alpha.1+build.1', '在声明范围'],
    ['0.3.5', '在声明范围'],
    ['0.2.2-rc.1', '在声明范围'],
    ['0.3.0-rc.1', '在声明范围'],
    ['0.4.0-alpha.0', '超出声明范围'],
    ['0.3.5-rc.1', '超出声明范围'],
    ['0.4.1-rc.1', '超出声明范围'],
    ['0.5.0-0', '超出声明范围'],
    ['0.5.0', '超出声明范围'],
  ]) {
    process.env.DSH_SUPERAGENT_STATE = tempDir('ver2-')
    process.env.DSH_SUPERAGENT_NO_POLL = '1'
    process.env.DSH_SUPERAGENT_NO_PATCH_PRESETS = '1'
    process.env.DSH_SUPERAGENT_OFFLINE = '1'
    const mod = await import('../lib/index.js?ver2=' + version + '-' + Date.now())
    const bag = []
    mod.apply({
      tools: { register: (t) => bag.push(t) },
      webServer: { register: () => () => {} },
      get: (n) => (n === 'profileContext'
        ? { version }
        : (n === 'agents' ? { currentInitiator: () => ({ id: 'h' }), get: (i) => ({ id: i, status: 'idle' }) } : null)),
      effect: (f) => f(), inject: () => {}, on() {},
    })
    const doctor = bag.find((t) => t.name === 'watch_doctor')
    assert.ok(doctor, 'watch_doctor 必须注册')
    const out = String(await doctor.execute({}))
    const line = out.split('\n').find((l) => l.includes('宿主版本：' + version))
    assert.ok(line, '要报出宿主版本：' + out.slice(0, 200))
    assert.ok(line.includes(label), `${version} 应判定为「${label}」：${line}`)
  }
})
// ── sat_presets 真正能列出预设了（主线②落地）────────────────────────
// 2.0.69 时只能诚实说「拿不到」。2.0.75 找到了真正可枚举的来源：
// **预设是声明在 patch 文件里的**，这是事实而非猜测。
//
// 关键区分（实测踩过）：顶层 `name:` 是插件包名，`config.name` 才是预设显示名；
// config 下面还有 plugins: 嵌套块，各带自己的 id/name。
// 一开始按「config 之后一律捕获」会把 standard 的显示名读成
// '@deepseek-ai/dsh-persona' —— 报给用户就是错的。
test('sat_presets：能从 patch 文件真正列出预设，且不把插件名当预设名', async () => {
  const { tempDir } = await import('./fixtures/tmpdir.mjs')
  process.env.DSH_SUPERAGENT_STATE = tempDir('sat-patch-')
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  process.env.DSH_SUPERAGENT_OFFLINE = '1'
  delete process.env.DSH_SUPERAGENT_NO_PATCH_PRESETS
  const mod = await import('../lib/index.js?sat-patch=' + Date.now())
  const bag = []
  mod.apply({
    tools: { register: (t) => bag.push(t) },
    webServer: { register: () => () => {} },
    agents: { currentInitiator: () => ({ id: 's1' }), get: () => undefined },
    get: () => undefined,
    effect: (fn) => fn(), inject: () => {},
  })
  const tool = bag.find((t) => t.name === 'sat_presets')
  assert.ok(tool, 'sat_presets 必须注册')
  const out = JSON.parse(await tool.execute({ format: 'json' }))
  assert.equal(out.ok, true, '能从 patch 读到就不该再说拿不到：' + (out.reason || ''))
  assert.ok(Array.isArray(out.sources) && out.sources.length > 0, '要说明来源：' + JSON.stringify(out.sources))
  // 本插件的预设必须在，且用的是 config.name（SuperAgent），不是插件包名
  const own = out.presets.find((x) => x.id === 'superagent')
  assert.ok(own, '必须列出本插件自带的 superagent 预设')
  assert.equal(own.name, 'SuperAgent', '要取 config.name，不是顶层插件名')
  // 反向：绝不能把 '@deepseek-ai/dsh-agent-preset' 或 '@deepseek-ai/dsh-persona'
  // 这类插件包名当成预设名报出去
  for (const p of out.presets) {
    assert.equal(String(p.name).startsWith('@deepseek-ai/'), false,
      '不能把插件包名当预设名：' + p.id + ' → ' + p.name)
  }
})

// ── B1：patch 来源必须标 partial，不能伪装成完整列表（双盲契约组抓的）────
// 官方内置 bundle 的预设（preset-cordis / preset-minimal / preset-ptc）其 patch 在 asar 内，
// 文件系统读不到。所以 patch 来源天然有缺口。
// 原来这一档返回 ok:true 且没 partial —— 模型会得出「本机只有 2 个预设」的错误结论。
test('sat_presets：patch 来源必须标 partial:true 并说明缺口', async () => {
  const { tempDir } = await import('./fixtures/tmpdir.mjs')
  process.env.DSH_SUPERAGENT_STATE = tempDir('sat-partial-')
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  process.env.DSH_SUPERAGENT_OFFLINE = '1'
  delete process.env.DSH_SUPERAGENT_NO_PATCH_PRESETS
  const mod = await import('../lib/index.js?sat-partial=' + Date.now())
  const bag = []
  mod.apply({
    tools: { register: (t) => bag.push(t) },
    webServer: { register: () => () => {} },
    agents: { currentInitiator: () => ({ id: 's1' }), get: () => undefined },
    get: () => undefined,
    effect: (fn) => fn(), inject: () => {},
  })
  const tool = bag.find((t) => t.name === 'sat_presets')
  const out = JSON.parse(await tool.execute({ format: 'json' }))
  // 走 patch 来源时必须明确不完整
  if (out.ok && Array.isArray(out.sources) && out.sources.some((x) => String(x).startsWith('patch:'))) {
    assert.equal(out.partial, true, 'patch 来源必须标 partial:true，否则模型会以为这是完整名单')
    assert.ok(out.note, 'partial 时必须说明缺的是什么')
    assert.ok(String(out.note).includes('asar'), 'note 要说清缺口原因：' + String(out.note).slice(0, 80))
  }
  // 文本输出也要警告
  const text = String(await tool.execute({}))
  if (out.partial) {
    assert.ok(text.includes('不完整'), '文本也要明说不完整：' + text.slice(0, 120))
  }
})

// ── YAML 扫描器不能把正文当结构（双盲核心组 2026-12-04 实测三缺陷）──
// ① 块标量（suffix: |）的正文里出现 `- id: preset-phantom` 会被当成真预设
//    用户照着建会话会得到空会话或错会话
// ② 行内注释 `name: Real   # 显示名` 被当成值的一部分
// ③ 块标量样式符 `|` / `>-` 被当成 description 的值
test('sat_presets：块标量正文与行内注释不能被当结构', async () => {
  const { tempDir } = await import('./fixtures/tmpdir.mjs')
  const { writeFileSync, mkdirSync } = await import('node:fs')
  const { join } = await import('node:path')
  const dir = tempDir('yaml-')
  mkdirSync(dir, { recursive: true })
  process.env.DSH_SUPERAGENT_STATE = dir
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  process.env.DSH_SUPERAGENT_OFFLINE = '1'
  const home = join(dir, 'fakehome')
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'cordis.patch.yml'), [
    '- id: preset-real',
    "  name: '@deepseek-ai/dsh-agent-preset'",
    '  config:',
    '    id: real',
    '    name: Real   # 显示名',
    '    description: |',
    '      文档示例：',
    '      - id: preset-phantom',
    '        config:',
    '          id: phantom',
    '          name: 幻觉预设',
  ].join('\n'), 'utf8')
  process.env.DSH_HOME = home
  const mod = await import('../lib/index.js?yaml-scan=' + Date.now())
  const bag = []
  mod.apply({
    tools: { register: (t) => bag.push(t) },
    webServer: { register: () => () => {} },
    get: () => null, effect: (f) => f(), inject: () => {}, on() {},
  })
  const out = JSON.parse(await bag.find((t) => t.name === 'sat_presets').execute({ format: 'json' }))
  assert.equal(out.presets.some((p) => p.id === 'phantom'), false,
    '块标量正文里的假预设不能被读出来：' + JSON.stringify(out.presets.map((p) => p.id)))
  const real = out.presets.find((p) => p.id === 'real')
  assert.ok(real, '真预设必须读出来')
  assert.equal(real.name, 'Real', '行内注释必须剥掉，实际：' + JSON.stringify(real.name))
  assert.equal(real.description, '', '块标量样式符不是值，实际：' + JSON.stringify(real.description))
})

// ── persona 提到的工具参数必须真实存在（双盲 B 组 2026-12-04 H3/H4）──
//
// persona 是**给模型看的说明书**。它说「把 workdir 原样传给 watch_start」、
// 说「delegatePreset 是派活时的默认目标预设」—— 而 delegatePreset 在
// watch_start 的参数表里根本不存在（全仓 lib/ client.js 出现 0 次）。
// 模型照着传，值被 schema 静默吞掉，不报错也不生效。
//
// 这类缺陷没有任何测试在管：persona 是 YAML 里的一段话，工具参数是 JS 对象，
// 两者之间没有契约。这条用例就是把它们接起来。
test('persona 里提到的工具参数必须真实存在', async () => {
  const { readFileSync } = await import('node:fs')
  const { tempDir } = await import('./fixtures/tmpdir.mjs')
  const yml = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')

  const bag = []
  const dir = tempDir('preset-params-')
  process.env.DSH_SUPERAGENT_STATE = dir
  process.env.DSH_SUPERAGENT_OFFLINE = '1'
  process.env.DSH_SUPERAGENT_NO_POLL = '1'
  const mod = await import('../lib/index.js?presetparams=' + Date.now())
  mod.apply({
    tools: { register: (t) => bag.push(t) },
    webServer: { register: () => () => {} },
    get: () => null, effect: (f) => f(), inject: () => {}, on() {},
  })
  const start = bag.find((t) => t.name === 'watch_start')
  assert.ok(start, 'watch_start 必须注册')
  const realParams = new Set(Object.keys(start.parameters || {}))

  // 找出 persona 里「这个值原样传给 watch_start({ xxx })」这种句式点到的参数名
  const claimed = new Set()
  const reCall = /`([a-zA-Z][a-zA-Z0-9_]*)`[^\n]{0,60}watch_start\(\{/g
  for (const m of yml.matchAll(reCall)) claimed.add(m[1])

  const missing = [...claimed].filter((name) => !realParams.has(name))
  assert.deepEqual(missing, [],
    'persona 提到的这些参数 watch_start 里没有：' + missing.join(',')
      + '（实际参数：' + [...realParams].join(',') + '）')

  // delegatePreset 是「声明了但没人消费」的典型：必须被明确标成不生效，
  // 否则模型会以为传了就有用。
  if (yml.includes('delegatePreset')) {
    const notEffective = /delegatePreset[^\n]{0,100}(无消费者|不会生效|没有它|不存在)/.test(yml)
    assert.ok(notEffective,
      'delegatePreset 在 watch_start 里不存在，persona 必须明确说它不生效')
  }
})

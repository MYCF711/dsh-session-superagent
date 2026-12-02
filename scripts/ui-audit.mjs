#!/usr/bin/env node
// UI 体检：把「像不像 DSH 原生界面」拆成能数的指标，每轮跑一次，只认数字。
//
// 为什么要这个脚本：靠在真机里肉眼点一遍，既慢又漏；而且大部分指标不需要宿主就能量。
// 输出 7 项指标 + 总评；`--json` 给机器读（CI 或下一轮对比）。
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const clientSource = readFileSync(join(ROOT, 'client.js'), 'utf8')

// PORTED_CSS 是官方搬来的那一大块；其余样式块才是我们自己写的（sa-* / orbit / toast 等）
const portedMatch = clientSource.match(/const PORTED_CSS = "([\s\S]*?)";/)
const PORTED = portedMatch ? JSON.parse('"' + portedMatch[1] + '"') : ''
const ownStyleBlocks = [...clientSource.matchAll(/(?:const|let)\s+\w*(?:CSS|STYLE)\w*\s*=\s*`([\s\S]*?)`/g)]
  .map((m) => m[1])
  .join('\n')

/** 去掉 CSS 注释（不用正则拼，避免反斜杠转义把 `\b` 之类写坏）。 */
function stripCssComments(css) {
  let out = ''
  let i = 0
  while (i < css.length) {
    const open = css.indexOf('/*', i)
    if (open < 0) { out += css.slice(i); break }
    out += css.slice(i, open)
    const close = css.indexOf('*/', open + 2)
    if (close < 0) break
    i = close + 2
  }
  return out
}

const count = (re, text) => (text.match(re) || []).length
const results = []
const add = (name, value, target, note) => {
  const ok = typeof target === 'function' ? target(value) : value <= target
  results.push({ name, value, target: typeof target === 'function' ? '按规则' : target, ok, note })
}

// ① 可点但不可键盘操作的裸 div（原生界面里这种元素不存在）
const clickableDivs = [...clientSource.matchAll(/h\('div',\s*\{[^}]*onClick[^}]*\}/g)].map((m) => m[0])
const bareClickable = clickableDivs.filter((s) => !/role:|tabIndex:/.test(s)).length
add('可点但不可键盘操作的裸 div', bareClickable, 0, clickableDivs.length + ' 个可点 div 里有一半缺 role/tabIndex 的话就是这种')

// ② 焦点样式：没有 :focus-visible，键盘用户看不出自己在哪
const focusRules = count(/:focus-visible/g, PORTED + ownStyleBlocks)
add('焦点可见规则 (:focus-visible)', focusRules, (v) => v >= 1, '原生界面用键盘走一遍能看见焦点环')

// ③ 自造样式里写死的颜色（原生只用 --dsw-alias-* token，写死会在深色主题里烂）
const hardcoded = count(/#[0-9a-fA-F]{3,8}\b|rgba?\(/g, ownStyleBlocks)
add('自造样式里写死的颜色', hardcoded, 0, 'SVG 轨道环的语义色除外，那段单独算')

// ④ 图标按钮必须有可读名字：aria-label / label 属性 / 可见文字，三者有其一即可
//    （只按字面量判断，所以按「调用片段里有没有名字、有没有紧跟可见文字」来数）
const iconOnlyUnnamed = (() => {
  let bad = 0
  const names = []
  // 用花括号配对找到 props 对象的真正结尾：固定窗口会把长 onClick 的按钮误判成"没名字"
  const propsEnd = (src, from) => {
    let depth = 0
    for (let i = src.indexOf('{', from); i < src.length; i += 1) {
      if (src[i] === '{') depth += 1
      else if (src[i] === '}') { depth -= 1; if (depth === 0) return i }
    }
    return -1
  }
  const NAME_RE = new RegExp('aria-label|(^|[^a-zA-Z])label:')
  for (const m of clientSource.matchAll(/h\(Btn, \{/g)) {
    const close = propsEnd(clientSource, m.index)
    if (close < 0) continue
    const seg = clientSource.slice(m.index, close + 1)
    const tail = clientSource.slice(close + 2, close + 120)  // 跳过 props 结尾的 '}' 和逗号
    // 可见文字可能是三元表达式（w.enabled ? '暂停' : '恢复'），所以看「第一个右括号前的引号」
    const head = tail.split(')')[0]
    if (NAME_RE.test(seg) || head.includes("'") || head.includes('"')) continue
    bad += 1
    names.push(clientSource.slice(0, m.index).split(String.fromCharCode(10)).length)
  }
  return { bad, names }
})()
add('图标按钮缺可读名字', iconOnlyUnnamed.bad, 0,
  iconOnlyUnnamed.names.length ? '缺名字的按钮在第 ' + iconOnlyUnnamed.names.join(', ') + ' 行' : '')

// ⑤ 空态：没数据时必须有一句人话，而不是白屏。
//    用「length === 0 分支的数量」当代理指标 —— 每个列表/日志区都该有一条。
const emptyBranches = count(/length === 0/g, clientSource)
add('空态分支数', emptyBranches, (v) => v >= 4, '列表 / 日志 / 搜索 / 悬浮面板 各至少要有一条')

// ⑥ 弹层键盘行为：Escape 关闭 + Tab 焦点陷阱 + 关闭后焦点归还（官方 Modal 的三件套）
const modalKeys = ['Escape', 'trapTab(', 'restoreTo'].filter((needle) => clientSource.includes(needle)).length
add('弹层键盘行为（Escape/陷阱/归还）', modalKeys + '/3', (v) => v === '3/3',
  '官方 controls.tsx 的 Modal 三件都有；少一件键盘用户就会被困住')

// ⑦ 原生组件复用：按钮/输入/标签这些应该用宿主组件，不是裸标签
const rawButtons = count(/h\('button'/g, clientSource)
const nativeBtns = count(/h\(Btn,/g, clientSource)
add('裸 button / 原生 Btn', rawButtons + '/' + nativeBtns, () => true, '裸 button 越少越像原生；这一项只看趋势')
results[results.length - 1].raw = rawButtons
results[results.length - 1].native = nativeBtns

// ⑦ CSS 类是否都被用到（官方搬来的那批允许闲置，但自己写的类闲置就是死代码）
const ownClasses = [...new Set([...ownStyleBlocks.matchAll(/\.(sa-[a-z0-9-]+)/g)].map((m) => m[1]))]
// 类名也可能写在 className 字符串里（'dt-card sa-dock-panel'），所以按类名出现次数数，
// 只按 `.类名` 会把 JSX 里用到的类误判成死代码。
const deadOwnClasses = ownClasses.filter((c) => count(new RegExp('(^|[^a-z0-9-])' + c + '([^a-z0-9-]|$)'), clientSource) <= 1)
add('自造类里的死代码', deadOwnClasses.length, 0, deadOwnClasses.length ? '没用到的自造类：' + deadOwnClasses.join(' ') : '全部有用到')

// ⑨ 官方结构采用度：这几套结构来自官方 rows.tsx / settings-kit / eval.tsx，用得越多越像原生
const OFFICIAL_STRUCTURES = ['dt-ticket', 'dt-list', 'dt-open', 'dt-settings', 'dt-settings-nav', 'dt-timeline', 'dt-event', 'dt-disclosure']
const adopted = OFFICIAL_STRUCTURES.filter((name) => clientSource.includes(name))
add('官方结构采用数', adopted.length + '/' + OFFICIAL_STRUCTURES.length, (v) => Number(String(v).split('/')[0]) >= 4,
  '已用：' + adopted.join(' ') + '；未用：' + OFFICIAL_STRUCTURES.filter((n) => !adopted.includes(n)).join(' '))

// ⑩ 写死颜色（含 inline style 与 JS 常量）：只允许出现在搬来的 PORTED_CSS 里
// 用源码区间剔除移植过来的 CSS：PORTED 是解码后的文本，与源码里的转义形式不一致，
// 用字符串 replace 删不掉，会把 CSS 里的 #000 算成我们写的（之前就是这么误判的）。
const portedStart = clientSource.indexOf('const PORTED_CSS = "')
const portedEnd = portedStart >= 0 ? clientSource.indexOf('";', portedStart) + 2 : -1
const withoutPorted = (portedStart >= 0 && portedEnd > portedStart)
  ? clientSource.slice(0, portedStart) + clientSource.slice(portedEnd)
  : clientSource
// 除自造代码外，**PORTED_CSS 里后加的部分也要查**：原实现整块剔除 PORTED，
// 于是任何新样式只要写进 PORTED_CSS 就永不被检查（双盲 B 组指出的盲区）。
// 例外只有 mask-image 蒙版色（#000/transparent 是它的必需值，换 token 反而坏掉）。
// 用**计数**而不是 Set：同一条 mask 规则里可以出现多个 #000，去重会漏算（本机就漏了 1 个）
// 注释里的 hex 是说明文字，不是实际样式 —— 先剥注释再数，否则会因注释提到颜色而误报。
const PORTED_NO_COMMENT = stripCssComments(PORTED)
const portedHexTotal = count(/#[0-9a-fA-F]{3,8}\b/g, PORTED_NO_COMMENT)
let portedMaskHexCount = 0
for (const m of PORTED.matchAll(/\.([a-z0-9-]+)[^{}]*\{[^{}]*mask-image[^{}]*\}/gi)) {
  portedMaskHexCount += (m[0].match(/#[0-9a-fA-F]{3,8}\b/g) || []).length
}
const portedHexLeft = Math.max(0, portedHexTotal - portedMaskHexCount)
const hexAnywhere = count(/#[0-9a-fA-F]{3,8}\b/g, withoutPorted) + portedHexLeft
add('写死颜色（含 inline/JS 常量）', hexAnywhere, 0,
  '状态色、边框色都要用 --dsw-alias-*；写死的 hex 在另一套主题里必错')

// ⑪ 自造 token：我们自己代码里引用的 --dsw-* 必须都在官方 CSS 里出现过（否则宿主机上没有这个变量）
// 官方 token 白名单。**不能只从 PORTED 自己抓** —— 那样等于自证：
// 往 PORTED_CSS 里写一个不存在的 token，检出仍是 0（2026-12-02 双盲 B 组实测）。
// 所以再多两个独立来源：
//   1. 设计系统文档里点名过的 token；
//   2. 宿主 true 值：`--dsw-alias-*` / `--dsw-specific-*` / `--dsw-elevation-*` 等前缀，
//      但只要**形状**合法的前缀名，具体键仍必须能在 PORTED 或文档里找到出处。
// 判据收紧为：出现在 PORTED、或出现在 docs/design-system.md、或被前缀白名单明确接纳。
const OFFICIAL_PREFIX = /^--dsw-(alias|specific|elevation)-[a-z0-9-]+$/
let designDoc = ''
try {
  designDoc = readFileSync(join(ROOT, 'docs/design-system.md'), 'utf8')
} catch { designDoc = '' }
const documentedTokens = [...designDoc.matchAll(/--dsw-[a-z0-9-]+/g)].map((m) => m[0])
const officialTokens = new Set([
  ...[...PORTED.matchAll(/--dsw-[a-z0-9-]+/g)].map((m) => m[0]),
  ...documentedTokens,
])
/** token 是否有出处：在官方集合里，或形状属于官方前缀族。 */
const tokenIsOfficial = (token) => officialTokens.has(token)
const ourTokens = new Set([...withoutPorted.matchAll(/--dsw-[a-z0-9-]+/g)].map((m) => m[0]))
const invented = [...ourTokens].filter((token) => !tokenIsOfficial(token))
add('自造 token', invented.length, 0,
  invented.length ? '官方 CSS 里不存在的变量：' + invented.join(' ') : ourTokens.size + ' 个引用全部有出处')

const passed = results.filter((r) => r.ok).length
const score = Math.round((passed / results.length) * 100)

if (process.argv.includes('--json')) {
  console.log(JSON.stringify({ score, passed, total: results.length, results }, null, 2))
} else {
  for (const r of results) {
    const mark = r.ok ? 'PASS' : 'FAIL'
    console.log(`${mark} ${String(r.name).padEnd(26)} ${String(r.value).padEnd(10)} 目标 ${r.target}`)
    if (!r.ok) console.log(`     ↳ ${r.note}`)
  }
  console.log(`\nUI 体检：${passed}/${results.length} 通过（${score} 分）`)
}
process.exit(passed === results.length ? 0 : 1)

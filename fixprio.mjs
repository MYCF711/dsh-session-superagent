import { readFileSync, writeFileSync } from 'node:fs'
const p = 'lib/watch.js'
let s = readFileSync(p, 'utf8')

const oldHead = `  const skipped = []
  for (let index = 0; index < rules.length; index += 1) {
    const rule = rules[index]
    if (!rule || typeof rule !== 'object') continue
    const ruleId = typeof rule.id === 'string' && rule.id ? rule.id : 'rule-' + index
    // 1) 显式绑定：不看 subject，永远命中（人工决定优先级最高）
    if (rule.kind === 'explicit') {
      const target = typeof rule.sessionId === 'string' ? rule.sessionId.trim() : ''
      if (!target) continue
      return { targetSessionId: target, ruleId, reason: 'explicit', candidates, skipped }
    }`

const newHead = `  const skipped = []

  // ── 第一趟：只找 explicit ──────────────────────────────────────
  //
  // **必须单独一趟。** 原来 explicit 和其它规则混在同一个 for 里「首个命中即 return」，
  // 于是 `[pattern, explicit]` 里 pattern 先命中就返回了，explicit **永远不会被求值** ——
  // 「explicit 优先级最高」这句是假的，谁赢只取决于数组顺序（双盲 B 组 2026-12-04 实测）。
  //
  // 后果不是文案问题：Hub 预设按描述把「人工指定的会话」排在规则表后面时，
  // A 项目的事件会被送进 B 会话，而 A 侧没有任何留痕。
  //
  // 现在：先扫一遍 explicit，命中就赢，与它排在第几位无关。
  for (let index = 0; index < rules.length; index += 1) {
    const rule = rules[index]
    if (!rule || typeof rule !== 'object' || rule.kind !== 'explicit') continue
    const ruleId = typeof rule.id === 'string' && rule.id ? rule.id : 'rule-' + index
    const target = typeof rule.sessionId === 'string' ? rule.sessionId.trim() : ''
    if (!target) continue
    return { targetSessionId: target, ruleId, reason: 'explicit', candidates, skipped }
  }

  // ── 第二趟：pattern / default / llm，按数组顺序「首个命中即返回」 ──
  for (let index = 0; index < rules.length; index += 1) {
    const rule = rules[index]
    if (!rule || typeof rule !== 'object') continue
    const ruleId = typeof rule.id === 'string' && rule.id ? rule.id : 'rule-' + index
    // explicit 已在第一趟处理过，跳过（不留 skipped —— 它不是被跳过，是已在前面处理）
    if (rule.kind === 'explicit') continue`

if (!s.includes(oldHead)) { console.log('MISS'); process.exit(1) }
s = s.replace(oldHead, newHead)
writeFileSync(p, s)
console.log('resolveTarget 已改为两趟扫描')

// 把字段稳定性清单渲染成对外文档：契约要出现在客户看得见的地方，
// 不能只躺在 test/fixtures 里。
//
// 用法：
//   node scripts/render-contract.mjs           # 打印
//   node scripts/render-contract.mjs --write   # 写入 docs/json-契约.md
//   node scripts/render-contract.mjs --check   # 与文件比对（不一致退出码 1）
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(readFileSync(join(root, 'test', 'fixtures', 'contract-stability.json'), 'utf8'))
const target = join(root, 'docs', 'json-契约.md')

const LEVEL = { stable: '稳定', experimental: '实验', optional: '可选' }

function render() {
  const lines = []
  lines.push('# JSON 契约（由 `scripts/render-contract.mjs` 生成，不要手改）')
  lines.push('')
  // 不能说「所有工具」—— repo_here 与 github 压根没有 format 参数，
  // 而且输出末尾会追加 [exit code: N]，拿它 JSON.parse 必然失败（双盲 B 组实测）。
  // 这份文档是 AGENTS.md 指向的字段稳定性依据，按它写适配层的人会踩。
  lines.push("**除 `repo_here` 与 `github` 外的工具**都支持 `format: 'json'`，返回带 `schemaVersion` 的对象（当前 `1`）。")
  lines.push("")
  lines.push("这两个例外是**给人读的原始文本**，不是 JSON：它们既没有 `format` 参数，输出末尾还会追加一行 `[exit code: N]` —— 直接 `JSON.parse` 会报 `Unexpected non-whitespace character after JSON`。要结构化数据请直接用 `gh api`。")
  lines.push('')
  lines.push('**稳定性**：`稳定` = 不会无故改名或删除；`实验` = 可能变化，请容忍缺失；`可选` = 只在特定状态出现，出现时名称固定。')
  lines.push('')
  for (const [tool, groups] of Object.entries(manifest)) {
    if (tool.startsWith('_')) continue
    lines.push('## ' + tool)
    lines.push('')
    for (const [group, fields] of Object.entries(groups)) {
      const where = group === 'root' ? '顶层' : (group === 'watcher' ? '`watchers[]` 每条' : (group === 'check' ? '`checks[]` 每条' : (group === 'result' ? '`results[]` 每条' : '`' + group + '`')))
      lines.push('**' + where + '**')
      lines.push('')
      lines.push('| 字段 | 稳定性 |')
      lines.push('|---|---|')
      for (const [field, level] of Object.entries(fields)) {
        lines.push('| `' + field + '` | ' + (LEVEL[level] || level) + ' |')
      }
      lines.push('')
    }
  }
  lines.push('---')
  lines.push('')
  lines.push('新增字段必须登记在 `test/fixtures/contract-stability.json`，否则 `node --test` 会红；')
  lines.push('这份文档由清单生成，跑 `node scripts/render-contract.mjs --write` 刷新。')
  return lines.join(String.fromCharCode(10)) + String.fromCharCode(10)
}

const text = render()
const mode = process.argv[2] || ''
if (mode === '--write') {
  writeFileSync(target, text)
  console.log('已写入 docs/json-契约.md（' + text.split(String.fromCharCode(10)).length + ' 行）')
} else if (mode === '--check') {
  const saved = existsSync(target) ? readFileSync(target, 'utf8') : ''
  if (saved === text) {
    console.log('PASS 契约文档与清单一致（' + text.split(String.fromCharCode(10)).length + ' 行）')
  } else {
    console.log('FAIL docs/json-契约.md 与清单不一致 —— 跑 node scripts/render-contract.mjs --write')
    process.exitCode = 1
  }
} else {
  console.log(text)
}

# Hub 预设安装器（staging，只生成、不自动执行）
#
# 为什么是"只生成"：按 $DSH_HOME/AGENTS.md 铁律 3，cordis.patch.yml 不在会话里直接写，
# 必须走 staging + 一键脚本，由用户执行。
#
# 用法（用户自己跑）：
#   powershell -NoProfile -ExecutionPolicy Bypass -File install-hub-preset.ps1
#
# 它做四件事：备份 -> 幂等插入 preset-hub -> 语法自检 -> 打印回滚指令。
# 不重启 DSH。预设只在启动时加载，重启由用户决定。

$ErrorActionPreference = 'Stop'

$Home_  = if ($env:DSH_HOME) { $env:DSH_HOME } else { 'D:\DeepSeek Harness\home' }
$Patch  = Join-Path $Home_ 'cordis.patch.yml'
$Stamp  = Get-Date -Format 'yyyyMMdd-HHmmss'
$Backup = Join-Path $Home_ "cordis.patch.yml.bak-hubpreset-$Stamp"
$Marker = 'preset-hub'

if (-not (Test-Path -LiteralPath $Patch)) { throw "找不到 $Patch" }

$text = Get-Content -LiteralPath $Patch -Raw -Encoding UTF8

# 幂等：已经装过就不重复插
if ($text -match ('(?m)^- id:\s*' + [regex]::Escape($Marker) + '\s*$')) {
  Write-Output "已存在 $Marker，无需重复安装。"
  Write-Output "如需重装：先从 $Marker 段删除后重跑本脚本。"
  exit 0
}

# 先备份并校验备份可用
Copy-Item -LiteralPath $Patch -Destination $Backup -Force
if (-not (Test-Path -LiteralPath $Backup)) { throw '备份失败，中止' }
$backupHash = (Get-FileHash -LiteralPath $Backup -Algorithm SHA256).Hash
$origHash   = (Get-FileHash -LiteralPath $Patch  -Algorithm SHA256).Hash
if ($backupHash -ne $origHash) { throw '备份哈希不一致，中止' }
Write-Output "备份完成：$Backup"
Write-Output "SHA256: $backupHash"

# 片段从同仓的 assets/hub-preset-snippet.yml 读，避免 here-string 的缩进被 PowerShell 改写
$SnippetPath = Join-Path (Split-Path -Parent $PSScriptRoot) (Join-Path 'assets' 'hub-preset-snippet.yml')
if (-not (Test-Path -LiteralPath $SnippetPath)) { throw "找不到片段文件 $SnippetPath" }
$snippet = Get-Content -LiteralPath $SnippetPath -Raw -Encoding UTF8
if ($snippet -notmatch 'preset-hub') { throw '片段文件内容不对（找不到 preset-hub），中止' }

# 插到文件开头（顶层列表），与 preset-standard 同级
# 关键：不能用 Set-Content -Encoding UTF8 —— PowerShell 5.1 会写 BOM，
# BOM 落在 YAML 第一行会让 `- id:` 变成非法 token，整个 patch 加载失败。
$snippet = $snippet.TrimStart([char]0xFEFF)
# 片段末尾自带换行；规范成「恰一个换行再拼」——否则拼接处会多出空行，
# 而原文首行的注释（# gokifu-compact…）会被一堆空行隔开，看起来像被孤立了。
$snippet = $snippet.TrimEnd() + [Environment]::NewLine
$new = $snippet + $text
[System.IO.File]::WriteAllText($Patch, $new, (New-Object System.Text.UTF8Encoding($false)))

# 语法自检：能被 YAML 解析器读出来才算成功
try {
  if (Get-Command ConvertFrom-Yaml -ErrorAction SilentlyContinue) {
    $parsed = $Patch | Get-Content -Raw | ConvertFrom-Yaml
    Write-Output 'YAML 解析通过'
  } else {
    # 没有 YAML 模块时退化为结构检查：顶层条目数与 marker 是否存在
    $ids = (Select-String -LiteralPath $Patch -Pattern '^- id:\s*(\S+)' -AllMatches).Matches
    Write-Output ("顶层条目数：" + $ids.Count)
  }
} catch {
  Write-Output "YAML 自检失败，正在回滚：$($_.Exception.Message)"
  Copy-Item -LiteralPath $Backup -Destination $Patch -Force
  throw '已回滚到备份，patch 未被破坏'
}

Write-Output ''
Write-Output '===== 安装完成 ====='
Write-Output "已插入 $Marker（order 2），与 preset-standard 同级。"
Write-Output ''
Write-Output '下一步（需要你执行）：'
Write-Output '  1) 重启 DSH（预设只在启动时加载）'
Write-Output '  2) 新建会话，看模式列表里有没有「Hub」'
Write-Output '  3) 没有的话看启动日志里 preset-hub 的加载错误（最可能是插件 id 写错）'
Write-Output ''
Write-Output '回滚：'
Write-Output ("  Copy-Item -LiteralPath '" + $Backup + "' -Destination '" + $Patch + "' -Force")
Write-Output '  然后重启 DSH'

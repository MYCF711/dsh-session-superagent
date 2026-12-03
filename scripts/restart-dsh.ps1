# DSH 重启器（staging，**只准备、不自动执行**）
#
# 为什么要重启：本仓没有 `dsh-hmr`，服务端改动一律要重启宿主才生效。
# 2026-12-03 实测：GUI 端口 55196 由 PID 48580（12-02 16:07 启动）持有，
# 而插件已经更新到 2.0.51 —— 文件比进程新，跑的还是 2.0.13。
#
# 用法（由用户执行）：
#   powershell -NoProfile -ExecutionPolicy Bypass -File restart-dsh.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File restart-dsh.ps1 -WhatIf
#
# 它做五件事：
#   1. 校验：可执行文件存在、当前 GUI 进程确实在跑、插件磁盘版本与仓库源一致
#   2. 备份状态文件（watchers.json 等）到带时间戳的目录
#   3. 停掉 **持有 GUI 端口的那个进程**（不是按名字杀，避免误伤别的实例）
#   4. 用原路径重新拉起
#   5. 校验新进程启动时间晚于插件 mtime，并打印回滚指令
#
# 不做的事：不改 cordis.patch.yml、不动 profile 依赖、不碰其它进程。

param(
  [switch]$WhatIf,
  [int]$WaitSeconds = 45
)

$ErrorActionPreference = 'Stop'

$Exe        = 'D:\DeepSeek Harness\Desktop-0.2.2-rc.2\DeepSeek Harness.exe'
$RepoRoot   = 'D:\DeepSeek Harness\大肥鱼工作区\dsh-session-superagent'
$Port       = 55196
$StateFile  = Join-Path $env:USERPROFILE '.dsh\state\session-superagent\watchers.json'

# ── 1. 校验 ──────────────────────────────────────────────
if (-not (Test-Path -LiteralPath $Exe)) { throw "找不到可执行文件：$Exe" }

$listener = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $listener) { throw "端口 $Port 没有被监听 —— 宿主可能已经关了，先确认再跑本脚本" }
$oldPid = [int]$listener.OwningProcess
$oldProc = Get-Process -Id $oldPid -ErrorAction SilentlyContinue
if (-not $oldProc) { throw ("端口归属的进程已不在：" + $oldPid + "，状态异常，先手工确认") }

# 插件磁盘版本 vs 仓库源版本：不一致就先别重启，免得重启到错版本
$pluginPkg = Join-Path $env:DSH_HOME 'profiles\desktop-web-test\node_modules\dsh-session-superagent\package.json'
$repoPkg   = Join-Path $RepoRoot 'package.json'
$pluginVer = if (Test-Path -LiteralPath $pluginPkg) { (Get-Content -LiteralPath $pluginPkg -Raw | ConvertFrom-Json).version } else { '(未装)' }
$repoVer   = (Get-Content -LiteralPath $repoPkg -Raw | ConvertFrom-Json).version
if ($pluginVer -ne $repoVer) {
  throw "插件磁盘版本 $pluginVer ≠ 仓库源 $repoVer —— 先跑 sync-profile --repair 再重启"
}

Write-Output "校验通过"
Write-Output "  可执行文件 : $Exe"
Write-Output "  当前 PID   : ${oldPid}（启动于 $($oldProc.StartTime)）"
Write-Output "  插件版本   : ${pluginVer}（仓库源一致）"

# ── 2. 备份状态 ──────────────────────────────────────────
$stamp  = Get-Date -Format 'yyyyMMdd-HHmmss'
$Backup = Join-Path $env:USERPROFILE ".dsh\state-backup-$stamp"
if (Test-Path -LiteralPath $StateFile) {
  New-Item -ItemType Directory -Path $Backup -Force | Out-Null
  Copy-Item -LiteralPath $StateFile -Destination $Backup -Force
  $h1 = (Get-FileHash -LiteralPath $StateFile -Algorithm SHA256).Hash
  $h2 = (Get-FileHash -LiteralPath (Join-Path $Backup 'watchers.json') -Algorithm SHA256).Hash
  if ($h1 -ne $h2) { throw '状态备份哈希不一致，中止' }
  Write-Output "  状态备份   : $Backup (SHA256 $($h1.Substring(0,12))…)"
} else {
  Write-Output '  状态备份   : 状态文件不存在，跳过'
}

if ($WhatIf) {
  Write-Output ''
  Write-Output '===== -WhatIf：只校验，不动进程 ====='
  Write-Output "若执行，将停止 PID $oldPid 并用原路径重新拉起。"
  exit 0
}

# ── 3. 停止 ──────────────────────────────────────────────
Write-Output ''
Write-Output "正在停止 PID $oldPid …"
Stop-Process -Id $oldPid -Force
$deadline = (Get-Date).AddSeconds(20)
while ((Get-Process -Id $oldPid -ErrorAction SilentlyContinue) -and (Get-Date) -lt $deadline) {
  Start-Sleep -Milliseconds 300
}
if (Get-Process -Id $oldPid -ErrorAction SilentlyContinue) { throw "PID $oldPid 停不下来，中止（状态已备份在 ${Backup}）" }
Write-Output '已停止'

# ── 4. 拉起 ──────────────────────────────────────────────
Write-Output '正在重新启动 …'
Start-Process -FilePath $Exe -WorkingDirectory (Split-Path -Parent $Exe)

# ── 5. 校验新进程 ────────────────────────────────────────
$pluginMtime = if (Test-Path -LiteralPath $pluginPkg) { (Get-Item -LiteralPath $pluginPkg).LastWriteTime } else { Get-Date }
$ok = $false
$newProc = $null
$deadline = (Get-Date).AddSeconds($WaitSeconds)
while ((Get-Date) -lt $deadline) {
  Start-Sleep -Seconds 2
  $newProc = Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue |
    Where-Object { $_.Id -ne $oldPid } |
    Sort-Object StartTime -Descending |
    Select-Object -First 1
  if ($newProc -and $newProc.StartTime -gt $pluginMtime) { $ok = $true; break }
}

Write-Output ''
if ($ok) {
  Write-Output '===== 重启完成 ====='
  Write-Output "  新 PID : $($newProc.Id)（启动于 $($newProc.StartTime)）"
  Write-Output "  插件   : ${pluginVer}（mtime ${pluginMtime}）"
  Write-Output '  新进程晚于插件 mtime ⇒ 这次加载的是新代码'
} else {
  Write-Output '===== 已拉起，但没能确认版本 ====='
  Write-Output '  可能启动较慢。手工核对：'
  Write-Output "    Get-Process -Name 'DeepSeek Harness' | Select-Object Id,StartTime"
  Write-Output "    插件 mtime = $pluginMtime"
  Write-Output '  只要进程 StartTime 晚于插件 mtime，就是新代码。'
}

Write-Output ''
Write-Output "页面：http://127.0.0.1:$Port"
Write-Output ''
Write-Output '回滚（恢复重启前的守状态）：'
Write-Output ("  Copy-Item -LiteralPath '" + (Join-Path $Backup 'watchers.json') + "' -Destination '" + $StateFile + "' -Force")

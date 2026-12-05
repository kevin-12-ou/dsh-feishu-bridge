<#
桥的代码同步 —— 以「仓库那份」为唯一源头，推送到正在运行的部署副本。

为什么要这个脚本：同一份代码在两处存在过
  - 仓库：  F:\code harness\dsh-feishu-bridge\bridge   （git 跟踪，唯一源头）
  - 运行：  F:\code harness\dsh-bridge                  （常驻桥实际跑的）
手工维护必然分叉（已经分叉过：inbound 的 @机器人 逻辑、downloadImage vs downloadFile）。
这个脚本把「改完同步」变成一条命令，并且能随时查出有没有分叉。

用法：
  .\tools\sync-runtime.ps1 -Check     # 只报告有没有分叉，不改任何文件
  .\tools\sync-runtime.ps1            # 同步：仓库 → 运行副本
  .\tools\sync-runtime.ps1 -Restart   # 同步并重启常驻桥（supervisor 会自动拉起）

只同步代码：根目录 *.mjs、tools\*.mjs、tests\**。
不同步运行期产物（bridge-state.json / feishu-state.json / *.log / media / 私有 bridge-config.json）。
#>
param(
  [string]$Repo = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path,
  [string]$Live = 'F:\code harness\dsh-bridge',
  [switch]$Check,
  [switch]$Restart
)

$ErrorActionPreference = 'Stop'

if (-not (Test-Path $Live)) { Write-Host "运行副本不存在：$Live" -ForegroundColor Red; exit 2 }

function Get-Sha([string]$path) {
  if (-not (Test-Path $path)) { return '' }
  (Get-FileHash $path -Algorithm SHA256).Hash
}

# 收集要同步的相对路径：根 *.mjs + tools\*.mjs + tests\**
$rel = @()
$rel += (Get-ChildItem $Repo -File -Filter *.mjs | ForEach-Object { $_.Name })
if (Test-Path (Join-Path $Repo 'tools')) {
  $rel += (Get-ChildItem (Join-Path $Repo 'tools') -File -Filter *.mjs | ForEach-Object { 'tools\' + $_.Name })
}
if (Test-Path (Join-Path $Repo 'tests')) {
  $rel += (Get-ChildItem (Join-Path $Repo 'tests') -Recurse -File | ForEach-Object {
    'tests\' + $_.FullName.Substring((Join-Path $Repo 'tests').Length).TrimStart('\')
  })
}

$differ = @()
$missing = @()
foreach ($r in $rel) {
  $src = Join-Path $Repo $r
  $dst = Join-Path $Live $r
  if (-not (Test-Path $dst)) { $missing += $r; continue }
  if ((Get-Sha $src) -ne (Get-Sha $dst)) { $differ += $r }
}

Write-Host "仓库：$Repo"
Write-Host "运行：$Live"
Write-Host "文件数：$($rel.Count)"

if (-not $differ.Count -and -not $missing.Count) {
  Write-Host "两边一致，没有分叉。" -ForegroundColor Green
  exit 0
}

if ($missing.Count) { Write-Host "运行副本缺少 $($missing.Count) 个文件：" -ForegroundColor Yellow; $missing | ForEach-Object { Write-Host "  + $_" } }
if ($differ.Count)  { Write-Host "内容不同 $($differ.Count) 个文件：" -ForegroundColor Yellow; $differ | ForEach-Object { Write-Host "  ~ $_" } }

if ($Check) {
  Write-Host "（-Check 模式：未改动任何文件）" -ForegroundColor Cyan
  exit 1
}

$dirs = @($Live, (Join-Path $Live 'tools'), (Join-Path $Live 'tests'))
if ($rel -match '^tests\\') { $dirs += (Join-Path $Live 'tests\mutants') }
foreach ($d in $dirs) { if (-not (Test-Path $d)) { New-Item -ItemType Directory -Path $d -Force | Out-Null } }

foreach ($r in ($differ + $missing)) {
  $src = Join-Path $Repo $r
  $dst = Join-Path $Live $r
  $dstDir = Split-Path $dst -Parent
  if (-not (Test-Path $dstDir)) { New-Item -ItemType Directory -Path $dstDir -Force | Out-Null }
  Copy-Item $src $dst -Force
}

Write-Host "已同步 $($differ.Count + $missing.Count) 个文件到运行副本。" -ForegroundColor Green

if ($Restart) {
  $procs = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'bridge\.mjs' }
  if ($procs) {
    Write-Host "重启常驻桥（PID $($procs.ProcessId -join ', ')），supervisor 会在 15 秒内拉起……"
    $procs | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Start-Sleep -Seconds 25
    $now = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'bridge\.mjs' }
    if ($now) { Write-Host "桥已重启：PID $($now.ProcessId -join ', ')" -ForegroundColor Green }
    else { Write-Host "桥没起来，去看 F:\code harness\dsh-bridge\logs\wrapper.log" -ForegroundColor Red; exit 3 }
  } else {
    Write-Host "没找到正在运行的桥，跳过重启。" -ForegroundColor Yellow
  }
}

# 每日推送（微信 / 任意 webhook）
#
# 用法：
#   powershell -File notify.ps1 -Title "今日简报" -ContentFile data/brief.txt
#   powershell -File notify.ps1 -Title "发布失败" -Content "最后 200 字错误..."
#
# 配置（二选一）：
#   A. 环境变量 PUSHPLUS_TOKEN
#   B. 文件 data/pushplus-token.txt（一行纯 token）
# 都没有就静默跳过，写一行到 notify-log.txt，绝不影响主流程。
#
# 换别的通道（企业微信 / 飞书 / Bark / ntfy）：
#   把下面 $uri 和 $body 换掉即可，其余逻辑不用动。

param(
  [Parameter(Mandatory=$true)][string]$Title,
  [string]$Content = '',
  [string]$ContentFile = '',
  [string]$Level = 'normal'
)

$ErrorActionPreference = 'SilentlyContinue'

# —— 路径：脚本所在目录的上一级就是仓库根 ——
$repoRoot  = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$dataDir   = if ($env:AGENT_OUT_DIR) { $env:AGENT_OUT_DIR } else { Join-Path $repoRoot 'data' }
if (-not (Test-Path $dataDir)) { New-Item -ItemType Directory -Force -Path $dataDir | Out-Null }

$tokenFile = Join-Path $dataDir 'pushplus-token.txt'
$logFile   = Join-Path $dataDir 'notify-log.txt'
$stamp = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'

function Log($m) {
  [System.IO.File]::AppendAllText($logFile, "[$stamp] $m`r`n", (New-Object System.Text.UTF8Encoding $true))
}

if ($ContentFile -and (Test-Path $ContentFile)) {
  $Content = (Get-Content $ContentFile -Raw -Encoding UTF8)
}
if (-not $Content) { $Content = '(空)' }

$token = $env:PUSHPLUS_TOKEN
if (-not $token -and (Test-Path $tokenFile)) {
  $token = (Get-Content $tokenFile -Raw -Encoding UTF8).Trim()
}
if (-not $token) { Log "SKIP no-token | $Title"; Write-Output "NO_TOKEN"; exit 0 }

$body = @{
  token    = $token
  title    = $Title
  content  = $Content
  template = 'txt'
} | ConvertTo-Json -Compress

try {
  $r = Invoke-RestMethod -Uri 'https://www.pushplus.plus/send' -Method Post -Body $body `
        -ContentType 'application/json; charset=utf-8' -TimeoutSec 15
  Log ("SEND code={0} msg={1} | {2}" -f $r.code, $r.msg, $Title)
  Write-Output ("PUSH code={0} {1}" -f $r.code, $r.msg)
} catch {
  Log ("FAIL {0} | {1}" -f $_.Exception.Message, $Title)
  Write-Output ("PUSH_FAIL " + $_.Exception.Message)
}

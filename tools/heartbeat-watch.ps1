# Heartbeat watchdog (ASCII only). Runs from a scheduled task in session 1.
# Restarts the bot when: process missing, duplicate instances, or heartbeat stale
# (event loop wedged after sleep/wake, console blocked, etc.).
$ErrorActionPreference = 'SilentlyContinue'
$root = Split-Path -Parent $PSScriptRoot
$hb = Join-Path $root 'data\heartbeat.json'
$log = Join-Path $root 'data\watchdog.log'

function Log($m) {
    $line = "[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $m
    try { Add-Content -Path $log -Value $line -Encoding UTF8 } catch { }
}
function GetBots {
    @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
        Where-Object { $_.CommandLine -and $_.CommandLine -match 'src[\\/]index\.ts' })
}
function RestartBot($why) {
    Log ("restart: " + $why)
    foreach ($b in GetBots) { Stop-Process -Id $b.ProcessId -Force -ErrorAction SilentlyContinue }
    Start-Sleep -Seconds 2
    Start-ScheduledTask -TaskName 'QQBotRun'
}

Get-Item $hb -ErrorAction SilentlyContinue | Out-Null
$age = -1
if (Test-Path $hb) { $age = [Math]::Round(((Get-Date) - (Get-Item $hb).LastWriteTime).TotalSeconds, 0) }

$bots = GetBots
if ($bots.Count -eq 0) {
    RestartBot "bot process missing (heartbeat_age=${age}s)"
    exit 0
}
if ($bots.Count -gt 1) {
    RestartBot "duplicate instances=$($bots.Count)"
    exit 0
}

$proc = Get-Process -Id $bots[0].ProcessId -ErrorAction SilentlyContinue
if (-not $proc) {
    RestartBot "process row vanished"
    exit 0
}
$uptime = ((Get-Date) - $proc.StartTime).TotalSeconds
# Give a fresh process 5 minutes of grace, otherwise restart on stale heartbeat (>210s).
if ($age -gt 210 -and $uptime -gt 300) {
    RestartBot "heartbeat stale=${age}s uptime=$([Math]::Round($uptime, 0))s"
    exit 0
}
Log "OK pid=$($proc.Id) heartbeat_age=${age}s uptime=$([Math]::Round($uptime, 0))s"
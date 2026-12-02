# Locate the QQ main chat window (read-only scan; no clicking). ASCII-only.
# Prints one compact JSON line:
#   {ok,pid,hwnd,x,y,w,h,visible,minimized,mode,ambiguous,pids,boundPid,boundAlive,boundIsQQ,qq}
# Selection tiers:
#   1) visible, not minimized, >=480x360  -> the real chat window
#   2) any window >=100px wide            -> parked (tray/minimized) main window
#   3) any Chrome_WidgetWin_1 window      -> tray blobs still identify the right PID
$ErrorActionPreference = 'SilentlyContinue'
Add-Type @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class FqWin {
    public delegate bool EnumProc(IntPtr h, IntPtr p);
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L; public int T; public int R; public int B; }
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc f, IntPtr p);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
    public static List<string> WindowsOf(uint pid) {
        var rows = new List<string>();
        EnumWindows(delegate(IntPtr h, IntPtr p) {
            uint wpid; GetWindowThreadProcessId(h, out wpid);
            if (wpid != pid) return true;
            var cls = new StringBuilder(256); GetClassName(h, cls, 256);
            var cn = cls.ToString();
            if (!cn.StartsWith("Chrome_WidgetWin")) return true;
            RECT r; if (!GetWindowRect(h, out r)) return true;
            rows.Add(string.Format("{0}|{1}|{2}|{3}|{4}|{5}|{6}|{7}",
                h.ToInt64(), IsWindowVisible(h) ? 1 : 0, IsIconic(h) ? 1 : 0,
                r.L, r.T, r.R - r.L, r.B - r.T, cn));
            return true;
        }, IntPtr.Zero);
        return rows;
    }
}
"@

Add-Type @"
using System;
using System.Runtime.InteropServices;
public class FqDpi {
    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    public static void Apply() {
        // PER_MONITOR_AWARE_V2 = -4; 改分辨率/缩放后无需重启也能拿到物理坐标
        try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch {}
        SetProcessDPIAware();
    }
}
"@
[FqDpi]::Apply()
$root = Split-Path -Parent $PSScriptRoot
$pidFile = Join-Path $root 'data\bot-pid.txt'

$bound = 0; $boundAlive = $false; $boundIsQQ = $false
try { $raw = (Get-Content -LiteralPath $pidFile -Raw).Trim(); if ($raw -match '^[0-9]+$') { $bound = [int]$raw } } catch {}
if ($bound -gt 0) {
    $pr = Get-Process -Id $bound -ErrorAction SilentlyContinue
    if ($pr) { $boundAlive = $true; $boundIsQQ = ($pr.ProcessName -eq 'QQ') }
}

$qps = @(Get-Process QQ -ErrorAction SilentlyContinue)
$cands = New-Object System.Collections.ArrayList
foreach ($p in $qps) {
    foreach ($line in [FqWin]::WindowsOf([uint32]$p.Id)) {
        $f = $line -split '\|'
        # Chrome_WidgetWin_0 is QQ's invisible host frame; never treat it as the chat window.
        if ($f[7] -ne 'Chrome_WidgetWin_1') { continue }
        [void]$cands.Add([pscustomobject]@{
            pid = $p.Id; hwnd = [int64]$f[0];
            vis = ($f[1] -eq '1'); min = ($f[2] -eq '1');
            x = [int]$f[3]; y = [int]$f[4]; w = [int]$f[5]; h = [int]$f[6]
        })
    }
}

$pick = $null; $mode = ''
$tier1 = @($cands | Where-Object { $_.vis -and (-not $_.min) -and $_.w -ge 480 -and $_.h -ge 360 })
if ($tier1.Count -gt 0) {
    $pick = $tier1 | Sort-Object @{Expression = { $_.w * $_.h }; Descending = $true} | Select-Object -First 1
    $mode = 'visible'
}
if (-not $pick) {
    $tier2 = @($cands | Where-Object { $_.w -ge 100 })
    if ($tier2.Count -gt 0) {
        $pick = $tier2 | Sort-Object @{Expression = { $_.w * $_.h }; Descending = $true} | Select-Object -First 1
        $mode = 'parked'
    }
}
if (-not $pick -and $cands.Count -gt 0) {
    $pick = $cands | Sort-Object @{Expression = { $_.w * $_.h }; Descending = $true} | Select-Object -First 1
    $mode = 'fallback'
}

$pids = @($cands | ForEach-Object { $_.pid } | Sort-Object -Unique)
if (-not $pick) {
    $reason = 'no-window'
    if ($qps.Count -eq 0) { $reason = 'no-qq-process' }
    $o = [ordered]@{
        ok = $false; reason = $reason; qq = $qps.Count
        boundPid = $bound; boundAlive = $boundAlive; boundIsQQ = $boundIsQQ
    }
    Write-Output ($o | ConvertTo-Json -Compress)
    exit 0
}

$out = [ordered]@{
    ok = $true; pid = $pick.pid; hwnd = $pick.hwnd
    x = $pick.x; y = $pick.y; w = $pick.w; h = $pick.h
    visible = $pick.vis; minimized = $pick.min; mode = $mode
    ambiguous = ($pids.Count -gt 1); pids = $pids; qq = $qps.Count
    boundPid = $bound; boundAlive = $boundAlive; boundIsQQ = $boundIsQQ
}
Write-Output ($out | ConvertTo-Json -Compress)
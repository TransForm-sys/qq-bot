# P2 health probe (read-only). Runs under the bot process (session 1) so it CAN see
# QQ windows. Prints one compact JSON line: qq count / bot-pid alive / window state.
$ErrorActionPreference = 'SilentlyContinue'
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class GWin {
    public delegate bool EnumProc(IntPtr h, IntPtr p);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc f, IntPtr p);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
    public static string WindowState(uint pid) {
        bool vis = false, min = false, hid = false, found = false;
        EnumWindows(delegate(IntPtr h, IntPtr p) {
            uint wpid; GetWindowThreadProcessId(h, out wpid);
            if (wpid != pid) return true;
            var cls = new StringBuilder(256); GetClassName(h, cls, 256);
            if (!cls.ToString().StartsWith("Chrome_WidgetWin")) return true;
            found = true;
            if (!IsWindowVisible(h)) hid = true;
            else if (IsIconic(h)) min = true;
            else vis = true;
            return true;
        }, IntPtr.Zero);
        if (!found) return "missing";
        if (vis) return "visible";
        if (min) return "minimized";
        if (hid) return "hidden";
        return "unknown";
    }
}
"@
$root = Split-Path -Parent $PSScriptRoot
$bp = 0
try { $r = (Get-Content (Join-Path $root 'data\bot-pid.txt') -Raw).Trim(); if ($r -match '^[0-9]+$') { $bp = [int]$r } } catch {}
$qq = @(Get-Process QQ -ErrorAction SilentlyContinue).Count
$alive = $false; $isqq = $false; $win = ""
if ($bp -gt 0) {
    $pr = Get-Process -Id $bp -ErrorAction SilentlyContinue
    if ($pr) { $alive = $true; $isqq = ($pr.ProcessName -eq 'QQ'); $win = [GWin]::WindowState([uint32]$bp) }
}
$o = [ordered]@{ qq = $qq; botPid = $bp; botPidAlive = $alive; botPidIsQQ = $isqq; window = $win }
Write-Output ($o | ConvertTo-Json -Compress)
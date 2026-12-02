# S23 resident UI executor. Runs ONCE (powershell -STA -File executor.ps1), then loops
# reading tab-separated commands from stdin and writing one response line per command.
# Implements the hot UI ops so Node no longer spawns a fresh powershell per action.
# ASCII-only (PS 5.1). Semantics mirror ui-focus-ok/ui-click/ui-clear/ui-paste/ui-probe.
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class Ex {
    public delegate bool EnumProc(IntPtr h, IntPtr p);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, IntPtr e);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc f, IntPtr p);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
    public static IntPtr LargestVisible(uint pid) {
        IntPtr best = IntPtr.Zero; long bestArea = -1;
        EnumWindows(delegate(IntPtr h, IntPtr p) {
            uint wpid; GetWindowThreadProcessId(h, out wpid);
            if (wpid != pid) return true;
            var cls = new StringBuilder(256); GetClassName(h, cls, 256);
            if (!cls.ToString().StartsWith("Chrome_WidgetWin_1")) return true;
            if (!IsWindowVisible(h)) return true;
            RECT r; if (!GetWindowRect(h, out r)) return true;
            long a = (long)(r.R - r.L) * (r.B - r.T);
            if (a > bestArea) { bestArea = a; best = h; }
            return true;
        }, IntPtr.Zero);
        return best;
    }
    public static int VisibleCount(uint pid) {
        int c = 0;
        EnumWindows(delegate(IntPtr h, IntPtr p) {
            uint wpid; GetWindowThreadProcessId(h, out wpid);
            if (wpid != pid) return true;
            var cls = new StringBuilder(256); GetClassName(h, cls, 256);
            if (!cls.ToString().StartsWith("Chrome_WidgetWin")) return true;
            if (!IsWindowVisible(h)) return true;
            c++; return true;
        }, IntPtr.Zero);
        return c;
    }
}
"@

Add-Type @"
using System;
using System.Runtime.InteropServices;
public class ExDpi {
    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    public static void Apply() {
        // PER_MONITOR_AWARE_V2 = -4; 改分辨率/缩放后无需重启也能拿到物理坐标
        try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch {}
        SetProcessDPIAware();
    }
}
"@
[ExDpi]::Apply()
$root = Split-Path -Parent $PSScriptRoot
$botPidFile = Join-Path $root 'data\bot-pid.txt'
function GetBotPid {
    try { $r = (Get-Content -LiteralPath $botPidFile -Raw).Trim(); if ($r -match '^[0-9]+$') { return [uint32]$r } } catch {}
    return [uint32]0
}
function Emit($s) { [Console]::Out.WriteLine([string]$s); [Console]::Out.Flush() }
while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    $line = $line.TrimEnd()
    if ($line -eq '') { continue }
    $p = $line.Split([char]9)
    $verb = $p[0]
    try {
        switch ($verb) {
            'PING' { Emit 'OK pong' }
            'FOCUSOK' {
                $bp = GetBotPid
                if ($bp -eq 0) { Emit 'ERR_NO_BOTPID'; break }
                $proc = Get-Process -Id $bp -ErrorAction SilentlyContinue
                if (-not $proc) { Emit ("ERR_BOT_PID_GONE pid=$bp"); break }
                if ($proc.ProcessName -ne 'QQ') { Emit ("ERR_BOT_PID_NOT_QQ pid=$bp"); break }
                $fg = [Ex]::GetForegroundWindow()
                if ($fg -eq [IntPtr]::Zero) { Emit 'ERR_NO_FOREGROUND'; break }
                $fgPid = [uint32]0
                [void][Ex]::GetWindowThreadProcessId($fg, [ref]$fgPid)
                if ($fgPid -ne $bp) { Emit ("ERR_FOCUS_LOST fgPid=$fgPid botPid=$bp"); break }
                if ([Ex]::VisibleCount($bp) -eq 0) { Emit ("ERR_NO_BOT_WINDOW pid=$bp"); break }
                Emit ("OK pid=$bp fg=" + $fg.ToInt64())
            }
            'CLICK' {
                $x = [int]$p[1]; $y = [int]$p[2]; $dbl = ($p[3] -eq 'D')
                [Ex]::SetCursorPos($x, $y) | Out-Null
                Start-Sleep -Milliseconds 120
                [Ex]::mouse_event(0x02, 0, 0, 0, [IntPtr]::Zero)
                Start-Sleep -Milliseconds 60
                [Ex]::mouse_event(0x04, 0, 0, 0, [IntPtr]::Zero)
                if ($dbl) {
                    Start-Sleep -Milliseconds 80
                    [Ex]::mouse_event(0x02, 0, 0, 0, [IntPtr]::Zero)
                    Start-Sleep -Milliseconds 60
                    [Ex]::mouse_event(0x04, 0, 0, 0, [IntPtr]::Zero)
                }
                Emit ("clicked $x,$y double=$dbl")
            }
            'CLEAR' {
                Start-Sleep -Milliseconds 80
                [System.Windows.Forms.SendKeys]::SendWait('^a')
                Start-Sleep -Milliseconds 120
                [System.Windows.Forms.SendKeys]::SendWait('{DELETE}')
                Start-Sleep -Milliseconds 120
                Emit 'cleared'
            }
            'PASTE' {
                $txt = ''
                if ($p[1]) { $txt = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($p[1])) }
                $enter = ($p[2] -eq '1')
                if ([string]::IsNullOrEmpty($txt)) {
                    if ($enter) { [System.Windows.Forms.SendKeys]::SendWait('{ENTER}') }
                    Emit 'pasted len=0 skipped'
                } else {
                    $old = $null
                    try { $old = [System.Windows.Forms.Clipboard]::GetText() } catch {}
                    [System.Windows.Forms.Clipboard]::SetText($txt)
                    Start-Sleep -Milliseconds 150
                    [System.Windows.Forms.SendKeys]::SendWait('^v')
                    Start-Sleep -Milliseconds 250
                    if ($enter) {
                        [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
                        Start-Sleep -Milliseconds 250
                    }
                    if ($old) {
                        Start-Sleep -Milliseconds 600
                        try { [System.Windows.Forms.Clipboard]::SetText($old) } catch {}
                    }
                    Emit ("pasted len=" + $txt.Length + " enter=$enter")
                }
            }
            'PROBE' {
                $x = [int]$p[1]; $y = [int]$p[2]; $w = [int]$p[3]; $h = [int]$p[4]; $outp = $p[5]
                if ($w -le 0 -or $h -le 0 -or -not $outp) { Emit 'ERR_BAD_RECT'; break }
                $bmp = New-Object System.Drawing.Bitmap $w, $h, ([System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
                $g = [System.Drawing.Graphics]::FromImage($bmp)
                $g.CopyFromScreen($x, $y, 0, 0, (New-Object System.Drawing.Size $w, $h))
                $g.Dispose()
                $dir = Split-Path $outp -Parent
                if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
                $bmp.Save($outp, [System.Drawing.Imaging.ImageFormat]::Bmp)
                $bmp.Dispose()
                Emit ("ok ${w}x${h}")
            }
            'OPEN' {
                $u = $p[1]
                if (-not $u) { Emit 'ERR_NO_URL'; break }
                Start-Process -FilePath $u
                Start-Sleep -Milliseconds 200
                Emit 'OPENED'
            }
            'MIN' {
                $bp = GetBotPid
                if ($bp -eq 0) { Emit 'ERR_NO_BOTPID'; break }
                $h = [IntPtr]::Zero
                $fg = [Ex]::GetForegroundWindow()
                if ($fg -ne [IntPtr]::Zero) {
                    $fpid = [uint32]0
                    [void][Ex]::GetWindowThreadProcessId($fg, [ref]$fpid)
                    if ($fpid -eq $bp) { $h = $fg }
                }
                if ($h -eq [IntPtr]::Zero) { $h = [Ex]::LargestVisible($bp) }
                if ($h -eq [IntPtr]::Zero) { Emit ("ERR_NO_BOT_WINDOW pid=$bp"); break }
                [Ex]::ShowWindow($h, 9) | Out-Null
                Start-Sleep -Milliseconds 250
                [Ex]::ShowWindow($h, 6) | Out-Null
                Start-Sleep -Milliseconds 250
                Emit ("MINIMIZED hwnd=" + $h.ToInt64())
            }
            default { Emit ("ERR_UNKNOWN " + $verb) }
        }
    } catch {
        Emit ("ERR_EX " + $_.Exception.Message)
    }
}
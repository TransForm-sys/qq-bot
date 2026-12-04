# Click a point inside the message area, then Ctrl+C, and write the clipboard to a UTF-8 file.
# Run with -STA. ASCII-only.
# QQNT does NOT support Ctrl+A on the transcript; a single click selects the message under the
# cursor (Ctrl+C then copies the message group). The caller must pass window-absolute -X/-Y.
param(
    [string]$Out,
    [int]$X = -1,
    [int]$Y = -1,
    [switch]$Esc
)
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class ClipClick {
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, IntPtr e);
    public static void Click(int x, int y) {
        SetCursorPos(x, y);
        System.Threading.Thread.Sleep(120);
        mouse_event(0x02, 0, 0, 0, IntPtr.Zero);
        System.Threading.Thread.Sleep(60);
        mouse_event(0x04, 0, 0, 0, IntPtr.Zero);
    }
}
"@

# Remember the user's clipboard: a bot must not eat whatever they had copied.
$old = $null
try { $old = [System.Windows.Forms.Clipboard]::GetText() } catch {}

if ($X -ge 0 -and $Y -ge 0) {
    [ClipClick]::Click($X, $Y)
    Start-Sleep -Milliseconds 300
}

# Clear first: if ^c silently fails, GetText() would otherwise return the stale clipboard.
try { [System.Windows.Forms.Clipboard]::Clear() } catch {}
Start-Sleep -Milliseconds 80
[System.Windows.Forms.SendKeys]::SendWait('^c')
Start-Sleep -Milliseconds 600

$txt = ""
try { $txt = [System.Windows.Forms.Clipboard]::GetText() } catch {}
if ($null -eq $txt) { $txt = "" }

if (-not [string]::IsNullOrEmpty($Out)) {
    [System.IO.File]::WriteAllText($Out, $txt, (New-Object System.Text.UTF8Encoding($false)))
}

if ($Esc) {
    [System.Windows.Forms.SendKeys]::SendWait("{ESC}")
    Start-Sleep -Milliseconds 120
}

# Put the user's clipboard back (after a short delay so QQ does not read it again).
if (-not [string]::IsNullOrEmpty($old)) {
    Start-Sleep -Milliseconds 400
    try { [System.Windows.Forms.Clipboard]::SetText($old) } catch {}
}

Write-Output "copied len=$($txt.Length)"
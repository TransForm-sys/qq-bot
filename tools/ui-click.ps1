# Click at screen coordinates. ASCII-only.
param([int]$X, [int]$Y, [switch]$Double)
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class Mouse {
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, IntPtr e);
}
"@

Add-Type @"
using System;
using System.Runtime.InteropServices;
public class MouseDpi {
    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    public static void Apply() {
        // PER_MONITOR_AWARE_V2 = -4; 改分辨率/缩放后无需重启也能拿到物理坐标
        try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch {}
        SetProcessDPIAware();
    }
}
"@
[MouseDpi]::Apply()
[Mouse]::SetCursorPos($X, $Y) | Out-Null
Start-Sleep -Milliseconds 120
[Mouse]::mouse_event(0x02, 0, 0, 0, [IntPtr]::Zero)
Start-Sleep -Milliseconds 60
[Mouse]::mouse_event(0x04, 0, 0, 0, [IntPtr]::Zero)
if ($Double) {
    Start-Sleep -Milliseconds 80
    [Mouse]::mouse_event(0x02, 0, 0, 0, [IntPtr]::Zero)
    Start-Sleep -Milliseconds 60
    [Mouse]::mouse_event(0x04, 0, 0, 0, [IntPtr]::Zero)
}
Write-Output "clicked $X,$Y double=$Double"
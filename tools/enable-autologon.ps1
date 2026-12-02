# Enable Windows auto-logon for a DEDICATED bot VM (ASCII only).
# Run in the VM console as Administrator:
#   powershell -NoProfile -ExecutionPolicy Bypass -File enable-autologon.ps1        (local account)
#   powershell -NoProfile -ExecutionPolicy Bypass -File enable-autologon.ps1 -Msa   (Microsoft account)
# The password is typed locally (hidden) and stored in the Winlogon registry value; it is NOT sent anywhere.
# Use -Disable to turn auto-logon off again.
param([switch]$Disable, [switch]$Force, [switch]$Msa)

$ErrorActionPreference = 'Stop'
$key = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon'

if ($Disable) {
    Set-ItemProperty -Path $key -Name AutoAdminLogon -Value '0' -Type String
    Remove-ItemProperty -Path $key -Name DefaultPassword -ErrorAction SilentlyContinue
    Write-Output 'AUTOLOGON_DISABLED'
    exit 0
}

Add-Type @"
using System;
using System.Runtime.InteropServices;
public class Lt {
    [DllImport("advapi32.dll", SetLastError = true)]
    public static extern bool LogonUser(string u, string d, string p, int type, int provider, out IntPtr token);
    [DllImport("kernel32.dll")]
    public static extern bool CloseHandle(IntPtr h);
}
"@

function TestLogon([string]$user, [string]$domain, [string]$pwd) {
    $h = [IntPtr]::Zero
    $ok = [Lt]::LogonUser($user, $domain, $pwd, 2, 0, [ref]$h)
    $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
    if ($h -ne [IntPtr]::Zero) { [Lt]::CloseHandle($h) | Out-Null }
    return @{ ok = $ok; err = $err }
}

function ReadPlain([string]$prompt) {
    $sec = Read-Host -AsSecureString $prompt
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
    $p = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    return $p
}

function SetAutoLogon([string]$user, [string]$domain, [string]$pwd) {
    Set-ItemProperty -Path $key -Name AutoAdminLogon -Value '1' -Type String
    Set-ItemProperty -Path $key -Name DefaultUserName -Value $user -Type String
    Set-ItemProperty -Path $key -Name DefaultDomainName -Value $domain -Type String
    Set-ItemProperty -Path $key -Name DefaultPassword -Value $pwd -Type String
    Remove-ItemProperty -Path $key -Name AutoLogonCount -ErrorAction SilentlyContinue
}

# ---- Microsoft account mode: a Windows Hello PIN does NOT work here; needs the real MSA password. ----
if ($Msa) {
    $detected = ''
    try {
        $detected = (Get-ChildItem 'HKCU:\Software\Microsoft\IdentityCRL\StoredIdentities' -ErrorAction SilentlyContinue | Select-Object -First 1).PSChildName
    } catch { }
    $hint = ''
    if ($detected) { $hint = " [$detected]" }
    $email = Read-Host ('Microsoft account email' + $hint)
    if (-not $email) { $email = $detected }
    if (-not $email) { Write-Output 'NO_EMAIL'; exit 1 }
    $pwd = ReadPlain 'Microsoft account password (NOT the 6-digit PIN)'
    if ([string]::IsNullOrEmpty($pwd)) { Write-Output 'EMPTY_PASSWORD'; exit 1 }

    $t = TestLogon $email 'MicrosoftAccount' $pwd
    if (-not $t.ok) {
        Write-Output ('MSA_LOGON_TEST_FAILED err=' + $t.err)
        Write-Output 'The password was rejected by Windows. Reset it at account.microsoft.com, then retry.'
        exit 1
    }
    SetAutoLogon $email 'MicrosoftAccount' $pwd
    $pwd = $null
    Write-Output 'MSA_AUTOLOGON_ENABLED'
    Write-Output 'Reboot to verify. If Windows still shows the sign-in screen, the account may be passwordless/2FA -> use a local account fallback.'
    exit 0
}

# ---- Local account mode (default) ----
$acc = Get-LocalUser -Name $env:USERNAME -ErrorAction SilentlyContinue
if ($acc -and $acc.PrincipalSource -eq 'MicrosoftAccount' -and -not $Force) {
    Write-Output 'WARNING_MSA_ACCOUNT'
    Write-Output 'This account is a Microsoft account. A 6-digit PIN is NOT a password and cannot be used for auto-logon.'
    Write-Output 'Use -Msa with the Microsoft account password, or switch to a local account and run this script normally.'
    Write-Output 'Use -Force to write settings anyway.'
    exit 2
}

Write-Output ("User: {0}\{1}" -f $env:COMPUTERNAME, $env:USERNAME)
$pwd = ReadPlain 'Enter the Windows password for this local account (input hidden)'
if ([string]::IsNullOrEmpty($pwd)) { Write-Output 'EMPTY_PASSWORD'; exit 1 }

$t = TestLogon $env:USERNAME $env:COMPUTERNAME $pwd
if (-not $t.ok) {
    Write-Output ('LOGON_TEST_FAILED err=' + $t.err)
    Write-Output 'The password was rejected by Windows. Check it and retry.'
    exit 1
}
SetAutoLogon $env:USERNAME $env:COMPUTERNAME $pwd
$pwd = $null

Write-Output 'AUTOLOGON_ENABLED'
Write-Output 'Reboot the VM to verify: it should log in by itself and start QQ + bot within ~1 minute.'
Write-Output 'Note: the password is stored in the registry (Winlogon DefaultPassword). Only use on a dedicated VM.'
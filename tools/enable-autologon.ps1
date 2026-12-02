# Enable Windows auto-logon for a DEDICATED bot VM (ASCII only).
# Run in the VM console as Administrator:  powershell -NoProfile -ExecutionPolicy Bypass -File enable-autologon.ps1
# The password is typed locally (hidden) and stored in the Winlogon registry value; it is NOT sent anywhere.
# Use -Disable to turn auto-logon off again.
param([switch]$Disable, [switch]$Force)

$ErrorActionPreference = 'Stop'
$key = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon'

if ($Disable) {
    Set-ItemProperty -Path $key -Name AutoAdminLogon -Value '0' -Type String
    Remove-ItemProperty -Path $key -Name DefaultPassword -ErrorAction SilentlyContinue
    Write-Output 'AUTOLOGON_DISABLED'
    exit 0
}

# A Microsoft account signs in with a PIN (Windows Hello) in day-to-day use, but
# AutoAdminLogon needs the real account PASSWORD. Detect and refuse to avoid a
# silent "still stuck at the sign-in screen" after reboot.
$acc = Get-LocalUser -Name $env:USERNAME -ErrorAction SilentlyContinue
if ($acc -and $acc.PrincipalSource -eq 'MicrosoftAccount' -and -not $Force) {
    Write-Output 'WARNING_MSA_ACCOUNT'
    Write-Output 'This account is a Microsoft account. Your 6-digit PIN is NOT a password and cannot be used for auto-logon.'
    Write-Output 'Recommended: Settings -> Accounts -> Your info -> Sign in with a local account instead, set a password, then run this script again.'
    Write-Output 'Alternative: use the Microsoft account password (Account -> Sign-in options) and set DefaultDomainName=MicrosoftAccount (less reliable, may break with 2FA/passwordless).'
    Write-Output 'Use -Force to write settings anyway.'
    exit 2
}

Write-Output ("User: {0}\{1}" -f $env:COMPUTERNAME, $env:USERNAME)
$secure = Read-Host -AsSecureString 'Enter the Windows password for this account (input hidden)'
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
$plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
if ([string]::IsNullOrEmpty($plain)) {
    Write-Output 'EMPTY_PASSWORD'
    exit 1
}

Set-ItemProperty -Path $key -Name AutoAdminLogon -Value '1' -Type String
Set-ItemProperty -Path $key -Name DefaultUserName -Value $env:USERNAME -Type String
Set-ItemProperty -Path $key -Name DefaultDomainName -Value $env:COMPUTERNAME -Type String
Set-ItemProperty -Path $key -Name DefaultPassword -Value $plain -Type String
Remove-ItemProperty -Path $key -Name AutoLogonCount -ErrorAction SilentlyContinue
$plain = $null

Write-Output 'AUTOLOGON_ENABLED'
Write-Output 'Reboot the VM to verify: it should log in by itself and start QQ + bot within ~1 minute.'
Write-Output 'Note: the password is stored in the registry (Winlogon DefaultPassword). Only use on a dedicated VM.'
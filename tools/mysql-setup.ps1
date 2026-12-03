# MySQL 8.4 noinstall setup for Windows (ASCII only).
# Run elevated:  powershell -NoProfile -ExecutionPolicy Bypass -File mysql-setup.ps1 -Zip %USERPROFILE%\mysql-8.4.5-winx64.zip -RootPass <rootpass> -UserPass <userpass>
param(
    [string]$Zip = "$env:USERPROFILE\mysql-8.4.5-winx64.zip",
    [string]$Base = "C:\mysql",
    [int]$Port = 3306,
    [string]$RootPass = "",
    [string]$UserPass = "",
    [string]$DbName = "qqbot",
    [string]$ServiceName = "MySQLBot"
)
$ErrorActionPreference = "Continue"

function Say($m) { Write-Output $m }

if ((Get-Service -Name $ServiceName -ErrorAction SilentlyContinue)) {
    Say "SERVICE_EXISTS"
    Say ((Get-Service -Name $ServiceName).Status)
    exit 0
}

Say "=== VC++ runtime check ==="
if (-not (Test-Path "C:\Windows\System32\vcruntime140_1.dll")) {
    Say "installing VC++ redist"
    $vc = Join-Path $env:TEMP "vc_redist.x64.exe"
    if (-not (Test-Path $vc)) {
        Invoke-WebRequest -Uri "https://aka.ms/vs/17/release/vc_redist.x64.exe" -OutFile $vc -UseBasicParsing
    }
    Start-Process -FilePath $vc -ArgumentList "/install /quiet /norestart" -Wait
}
Say "VC_OK"

if (-not (Test-Path $Zip)) { Say "ZIP_MISSING: $Zip"; exit 1 }

if (-not (Test-Path (Join-Path $Base "bin\mysqld.exe"))) {
    Say "=== extract ==="
    if (Test-Path $Base) { Remove-Item -Recurse -Force $Base }
    Expand-Archive -Path $Zip -DestinationPath "C:\" -Force
    $extracted = Get-ChildItem "C:\" -Directory | Where-Object { $_.Name -like "mysql-8.4*wix64*" -or $_.Name -like "mysql-8.4*winx64*" } | Select-Object -First 1
    if (-not $extracted) { Say "EXTRACT_NOT_FOUND"; exit 1 }
    Move-Item $extracted.FullName $Base
}
Say "BIN_OK"

$ini = Join-Path $Base "my.ini"
$data = Join-Path $Base "data"
$iniText = @"
[mysqld]
basedir=$($Base -replace '\\','/')
datadir=$($data -replace '\\','/')
port=$Port
bind-address=127.0.0.1
character-set-server=utf8mb4
collation-server=utf8mb4_0900_ai_ci
default-time-zone=+08:00
"@
Set-Content -Path $ini -Value $iniText -Encoding ASCII
Say "INI_OK"

if (-not (Test-Path (Join-Path $data "mysql"))) {
    Say "=== initialize (insecure) ==="
    & (Join-Path $Base "bin\mysqld.exe") --defaults-file=$ini --initialize-insecure --console
    if ($LASTEXITCODE -ne 0) { Say "INIT_FAILED $LASTEXITCODE"; exit 1 }
}
Say "DATA_OK"

Say "=== install service ==="
& (Join-Path $Base "bin\mysqld.exe") --install $ServiceName --defaults-file=$ini
Start-Sleep -Seconds 2
Start-Service -Name $ServiceName
Start-Sleep -Seconds 3

$admin = Join-Path $Base "bin\mysqladmin.exe"
$mysql = Join-Path $Base "bin\mysql.exe"
for ($i = 0; $i -lt 30; $i++) {
    & $admin -u root --skip-password -h 127.0.0.1 -P $Port ping 2>$null
    if ($LASTEXITCODE -eq 0) { break }
    Start-Sleep -Seconds 2
}
if ($LASTEXITCODE -ne 0) { Say "PING_FAILED"; exit 1 }
Say "PING_OK"

$sql = "ALTER USER 'root'@'localhost' IDENTIFIED BY '$RootPass'; CREATE DATABASE IF NOT EXISTS $DbName CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci; CREATE DATABASE IF NOT EXISTS ${DbName}_restore CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci; CREATE USER IF NOT EXISTS '$DbName'@'localhost' IDENTIFIED BY '$UserPass'; CREATE USER IF NOT EXISTS '$DbName'@'127.0.0.1' IDENTIFIED BY '$UserPass'; GRANT ALL PRIVILEGES ON $DbName.* TO '$DbName'@'localhost'; GRANT ALL PRIVILEGES ON $DbName.* TO '$DbName'@'127.0.0.1'; GRANT ALL PRIVILEGES ON ${DbName}_restore.* TO '$DbName'@'localhost'; GRANT ALL PRIVILEGES ON ${DbName}_restore.* TO '$DbName'@'127.0.0.1'; FLUSH PRIVILEGES;"
& $mysql -u root --skip-password -h 127.0.0.1 -P $Port -e $sql
if ($LASTEXITCODE -ne 0) { Say "SQL_FAILED"; exit 1 }
Say "SQL_OK"

& $mysql -u $DbName "-p$UserPass" -h 127.0.0.1 -P $Port -e "SELECT 1 AS ok;" $DbName
if ($LASTEXITCODE -ne 0) { Say "LOGIN_FAILED"; exit 1 }
Say "READY port=$Port db=$DbName"
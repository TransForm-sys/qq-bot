param([string]$Url)
if (-not $Url) { Write-Output "ERR_NO_URL"; exit 2 }
try {
    Start-Process -FilePath $Url
    Write-Output "OPENED"
} catch {
    Write-Output ("ERR_OPEN " + $_.Exception.Message)
    exit 2
}
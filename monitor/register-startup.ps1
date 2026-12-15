# Register LocalAideMonitor to auto-start minimized on Windows login (no admin required)
$ErrorActionPreference = 'Stop'
$distDir = Join-Path $PSScriptRoot 'dist'
$exePath = Join-Path $distDir 'LocalAideMonitor.exe'
if (-not (Test-Path -LiteralPath $exePath)) {
    $exePath = Join-Path $PSScriptRoot 'bin\Release\net6.0-windows\LocalAideMonitor.exe'
}
if (-not (Test-Path -LiteralPath $exePath)) {
    throw "LocalAideMonitor.exe not found in $distDir or bin\Release"
}

$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
Set-ItemProperty -Path $runKey -Name 'LocalAideMonitor' -Value "`"$exePath`" --minimized"
Write-Host "Registered Windows Startup: LocalAideMonitor -> `"$exePath`" --minimized"

# Add LAN inbound firewall rule for port 11435 if elevated (used on ServerPC host mode)
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if ($isAdmin) {
    $existing = Get-NetFirewallRule -DisplayName 'LocalAideMonitor LAN 11435' -ErrorAction SilentlyContinue
    if (-not $existing) {
        New-NetFirewallRule -DisplayName 'LocalAideMonitor LAN 11435' -Direction Inbound -Protocol TCP -LocalPort 11435 -Action Allow -Profile Private,Domain | Out-Null
        Write-Host "Added Windows Firewall inbound rule for TCP 11435 (Private/Domain)."
    }
} else {
    Write-Host "Note: If running on a LAN GPU host and client PCs cannot reach port 11435, allow TCP 11435 inbound in Windows Firewall (run this script once as Administrator)."
}

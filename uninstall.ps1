# Uninstall local-aide startup entry, shortcuts, and IDE hooks/rules
$ErrorActionPreference = 'SilentlyContinue'
Write-Host "=== Uninstalling local-aide ===" -ForegroundColor Yellow

Get-Process -Name 'LocalAideMonitor' | Stop-Process -Force
Remove-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name 'LocalAideMonitor'
Remove-Item -Path (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Local-Aide Monitor.lnk') -Force
Remove-Item -Path (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup\LocalAideMonitor.lnk') -Force

$cursor = Join-Path $env:USERPROFILE '.cursor'
if (Test-Path $cursor) {
    Remove-Item "$cursor\rules\local-aide.mdc", "$cursor\agents\local-worker.md" -Force
    Remove-Item "$cursor\skills\local-aide" -Recurse -Force
    Write-Host "Removed Cursor rules/skills/agent. (Review $cursor\hooks.json and $cursor\mcp.json if you have other entries.)"
}

$agyPlugin = Join-Path $env:USERPROFILE '.gemini\config\plugins\local-aide'
if (Test-Path $agyPlugin) {
    Remove-Item $agyPlugin -Recurse -Force
    Write-Host "Removed Antigravity plugin at $agyPlugin."
}

Write-Host "Uninstall complete. Local data remains in $env:USERPROFILE\local-aide (delete manually if desired)." -ForegroundColor Green

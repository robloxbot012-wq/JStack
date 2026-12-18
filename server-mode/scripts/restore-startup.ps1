#Requires -Version 5.1
<#
.SYNOPSIS
    Restores previously disabled startup entries from ram-optimizer backup.

.DESCRIPTION
    Reads disabled-startup-backup.json created by ram-optimizer.ps1 and restores
    any previously disabled HKCU Run registry entries.

.PARAMETER LogDir
    Directory containing the backup file. Default: <script-dir>/../logs

.PARAMETER WhatIf
    Shows what would be restored without making changes.

.EXAMPLE
    .\restore-startup.ps1
    Restores all backed-up startup entries.

.EXAMPLE
    .\restore-startup.ps1 -WhatIf
    Shows what would be restored without making changes.
#>

[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [string]$LogDir = (Join-Path $PSScriptRoot '..\logs')
)

$BackupFile = Join-Path $LogDir 'disabled-startup-backup.json'
$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'

if (-not (Test-Path $BackupFile)) {
    Write-Host "No backup file found at: $BackupFile" -ForegroundColor Yellow
    Write-Host "Nothing to restore." -ForegroundColor Yellow
    exit 0
}

try {
    $backup = Get-Content -Path $BackupFile -Raw | ConvertFrom-Json
} catch {
    Write-Host "Error reading backup file: $_" -ForegroundColor Red
    exit 1
}

if ($backup -isnot [System.Management.Automation.PSCustomObject]) {
    Write-Host "Invalid backup file format." -ForegroundColor Red
    exit 1
}

$restored = 0
$skipped = 0

foreach ($prop in $backup.PSObject.Properties) {
    $entryName = $prop.Name
    $entryValue = $prop.Value
    
    if ($PSCmdlet.ShouldProcess($entryName, "Restore startup entry")) {
        # Check if entry already exists
        $existing = Get-ItemProperty -Path $runKey -Name $entryName -ErrorAction SilentlyContinue
        
        if ($existing) {
            Write-Host "Skipping '$entryName' - already exists in registry." -ForegroundColor Yellow
            $skipped++
        } else {
            try {
                New-ItemProperty -Path $runKey -Name $entryName -Value $entryValue -PropertyType String -Force | Out-Null
                Write-Host "Restored: $entryName" -ForegroundColor Green
                $restored++
            } catch {
                Write-Host "Failed to restore '$entryName': $_" -ForegroundColor Red
            }
        }
    }
}

Write-Host ""
Write-Host "Restore complete. Restored: $restored, Skipped: $skipped" -ForegroundColor Cyan
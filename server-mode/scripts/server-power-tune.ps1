#Requires -Version 5.1
<#
.SYNOPSIS
    Configures Windows power settings for server/inference workloads.

.DESCRIPTION
    Sets power plan to High Performance (or Ultimate Performance if available),
    disables sleep/hibernate/disk spindown/monitor timeout on AC,
    disables PCIe Link State Power Management, and disables USB selective suspend.
    Optionally boosts inference process priority.

.PARAMETER Apply
    Applies the power settings (requires Administrator for system-wide changes).

.PARAMETER StatusOnly
    Shows current power settings without making changes.

.PARAMETER BoostInferencePriority
    Sets PriorityClass = 'High' on running llama-server / ollama processes.

.EXAMPLE
    .\server-power-tune.ps1 -StatusOnly
    Shows current power configuration.

.EXAMPLE
    .\server-power-tune.ps1 -Apply
    Applies all power optimizations (may require admin).

.EXAMPLE
    .\server-power-tune.ps1 -Apply -BoostInferencePriority
    Applies power settings and boosts inference process priority.
#>

[CmdletBinding()]
param(
    [switch]$Apply,
    [switch]$StatusOnly,
    [switch]$BoostInferencePriority
)

function Test-Administrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Get-PowerPlanInfo {
    $plans = powercfg /list
    $activeLine = $plans | Where-Object { $_ -match '\(Active\)' }
    if ($activeLine) {
        $guid = ($activeLine -split '\s+')[1]
        return $guid
    }
    return $null
}

function Set-PowerSetting {
    param(
        [string]$SchemeGuid,
        [string]$SubGroup,
        [string]$Setting,
        [string]$ValueAC
    )
    
    if (-not $isAdmin) {
        Write-Host "  [SKIP] $Setting (requires admin)" -ForegroundColor Yellow
        return
    }
    
    try {
        powercfg /setacvalueindex $SchemeGuid $SubGroup $Setting $ValueAC 2>&1 | Out-Null
        powercfg /setactive $SchemeGuid 2>&1 | Out-Null
        Write-Host "  [OK] $Setting = $ValueAC" -ForegroundColor Green
    } catch {
        Write-Host "  [FAIL] $Setting : $_" -ForegroundColor Red
    }
}

$isAdmin = Test-Administrator

Write-Host "=== Server Power Tune ===" -ForegroundColor Cyan
Write-Host "Administrator: $isAdmin" -ForegroundColor $(if ($isAdmin) { 'Green' } else { 'Yellow' })
Write-Host ""

# --- Status Only Mode ---
if ($StatusOnly) {
    Write-Host "Current Power Plan:" -ForegroundColor Cyan
    $activeGuid = Get-PowerPlanInfo
    if ($activeGuid) {
        powercfg /getactivescheme
    } else {
        Write-Host "  Could not determine active power plan." -ForegroundColor Yellow
    }
    
    Write-Host ""
    Write-Host "AC Sleep/Hibernate Status:" -ForegroundColor Cyan
    $sleepAc = powercfg /query SCHEME_CURRENT SUB_SLEEP STANDBYIDLE | Select-String 'AC Setting Index'
    $hibernateAc = powercfg /query SCHEME_CURRENT SUB_SLEEP HIBERNATEIDLE | Select-String 'AC Setting Index'
    
    if ($sleepAc) { Write-Host "  Standby (AC): $($sleepAc.Line.Trim())" }
    if ($hibernateAc) { Write-Host "  Hibernate (AC): $($hibernateAc.Line.Trim())" }
    
    Write-Host ""
    Write-Host "Inference Processes:" -ForegroundColor Cyan
    $inferenceProcs = Get-Process -Name 'llama-server', 'ollama' -ErrorAction SilentlyContinue
    if ($inferenceProcs) {
        foreach ($proc in $inferenceProcs) {
            Write-Host "  $($proc.Name) (PID: $($proc.Id)) - Priority: $($proc.PriorityClass)"
        }
    } else {
        Write-Host "  No inference processes running."
    }
    
    exit 0
}

# --- Apply Mode ---
if (-not $Apply) {
    Write-Host "No action specified. Use -Apply to make changes or -StatusOnly to view current settings." -ForegroundColor Yellow
    exit 0
}

Write-Host "Applying power optimizations..." -ForegroundColor Cyan
Write-Host ""

# --- Set Power Plan ---
Write-Host "[1/6] Setting Power Plan..." -ForegroundColor Cyan

$highPerfGuid = '8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c'
$ultimateGuid = 'e9a42b02-d5df-448d-aa00-03f14749eb61'

# Check if Ultimate Performance is available
$ultimateAvailable = powercfg /list | Select-String $ultimateGuid

if ($ultimateAvailable) {
    $targetGuid = $ultimateGuid
    $planName = 'Ultimate Performance'
} else {
    $targetGuid = $highPerfGuid
    $planName = 'High Performance'
}

if ($isAdmin) {
    try {
        powercfg /setactive $targetGuid 2>&1 | Out-Null
        Write-Host "  [OK] Active plan: $planName" -ForegroundColor Green
    } catch {
        Write-Host "  [FAIL] Could not set power plan: $_" -ForegroundColor Red
    }
} else {
    Write-Host "  [SKIP] Power plan change (requires admin)" -ForegroundColor Yellow
}

# --- Disable AC Sleep ---
Write-Host "[2/6] Disabling AC Sleep..." -ForegroundColor Cyan
Set-PowerSetting -SchemeGuid $targetGuid -SubGroup 'SUB_SLEEP' -Setting 'STANDBYIDLE' -ValueAC '0'

# --- Disable Hibernate ---
Write-Host "[3/6] Disabling Hibernate..." -ForegroundColor Cyan
Set-PowerSetting -SchemeGuid $targetGuid -SubGroup 'SUB_SLEEP' -Setting 'HIBERNATEIDLE' -ValueAC '0'

# --- Disable Disk Spindown ---
Write-Host "[4/6] Disabling Disk Spindown..." -ForegroundColor Cyan
Set-PowerSetting -SchemeGuid $targetGuid -SubGroup 'SUB_DISK' -Setting 'DISKIDLE' -ValueAC '0'

# --- Disable Monitor Timeout ---
Write-Host "[5/6] Disabling Monitor Timeout..." -ForegroundColor Cyan
Set-PowerSetting -SchemeGuid $targetGuid -SubGroup 'SUB_VIDEO' -Setting 'VIDEOIDLE' -ValueAC '0'

# --- Disable PCIe Link State Power Management ---
Write-Host "[6/6] Disabling PCIe Link State Power Management..." -ForegroundColor Cyan
Set-PowerSetting -SchemeGuid $targetGuid -SubGroup 'SUB_PCIEXPRESS' -Setting 'ASPM' -ValueAC '0'

# --- Disable USB Selective Suspend ---
Write-Host "Disabling USB Selective Suspend..." -ForegroundColor Cyan
Set-PowerSetting -SchemeGuid $targetGuid -SubGroup '2a737441-1930-4402-8d77-b2bebba308a3' -Setting '48e6b7a6-50f5-4782-a5d4-53f8827e2261' -ValueAC '0'

# --- Boost Inference Priority ---
if ($BoostInferencePriority) {
    Write-Host ""
    Write-Host "Boosting Inference Process Priority..." -ForegroundColor Cyan
    
    $inferenceProcs = Get-Process -Name 'llama-server', 'ollama' -ErrorAction SilentlyContinue
    if ($inferenceProcs) {
        foreach ($proc in $inferenceProcs) {
            try {
                $proc.PriorityClass = 'High'
                Write-Host "  [OK] $($proc.Name) (PID: $($proc.Id)) -> High" -ForegroundColor Green
            } catch {
                Write-Host "  [FAIL] $($proc.Name) (PID: $($proc.Id)): $_" -ForegroundColor Red
            }
        }
    } else {
        Write-Host "  No inference processes found." -ForegroundColor Yellow
    }
}

Write-Host ""
Write-Host "=== Power Tune Complete ===" -ForegroundColor Cyan

if (-not $isAdmin) {
    Write-Host ""
    Write-Host "Note: Some system-wide power settings require Administrator privileges." -ForegroundColor Yellow
    Write-Host "Run as Administrator for full effect." -ForegroundColor Yellow
}
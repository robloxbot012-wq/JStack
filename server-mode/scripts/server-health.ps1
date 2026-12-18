#Requires -Version 5.1
<#
.SYNOPSIS
    Read-only diagnostic snapshot for Windows Server Mode health monitoring.

.DESCRIPTION
    Prints system health information including RAM usage, power settings,
    NVIDIA GPU stats (if available), and scheduled task state.

.EXAMPLE
    .\server-health.ps1
    Displays current system health snapshot.
#>

[CmdletBinding()]
param()

function Format-Size {
    param([long]$Bytes)
    
    if ($Bytes -ge 1GB) {
        return "{0:N2} GB" -f ($Bytes / 1GB)
    } elseif ($Bytes -ge 1MB) {
        return "{0:N2} MB" -f ($Bytes / 1MB)
    } elseif ($Bytes -ge 1KB) {
        return "{0:N2} KB" -f ($Bytes / 1KB)
    } else {
        return "$Bytes B"
    }
}

Write-Host "=== Server Health Snapshot ===" -ForegroundColor Cyan
Write-Host "Generated: $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')" -ForegroundColor Gray
Write-Host ""

# --- RAM Information ---
Write-Host "[RAM]" -ForegroundColor Yellow
$os = Get-CimInstance Win32_OperatingSystem
$totalRam = $os.TotalVisibleMemorySize * 1KB
$freeRam = $os.FreePhysicalMemory * 1KB
$usedRam = $totalRam - $freeRam
$usedPercent = [math]::Round(($usedRam / $totalRam) * 100, 1)

Write-Host "  Total RAM:     $(Format-Size $totalRam)"
Write-Host "  Free RAM:      $(Format-Size $freeRam)"
Write-Host "  Used RAM:      $(Format-Size $usedRam) ($usedPercent%)"

# Memory Compression
$memCompression = Get-Process -Name 'Memory Compression' -ErrorAction SilentlyContinue
if ($memCompression) {
    $compressionMB = [math]::Round($memCompression.WorkingSet64 / 1MB, 2)
    Write-Host "  Mem Compression: $compressionMB MB"
} else {
    Write-Host "  Mem Compression: N/A"
}

Write-Host ""
Write-Host "  Top 10 RAM Processes:" -ForegroundColor Gray
$topProcesses = Get-Process | Sort-Object WorkingSet64 -Descending | Select-Object -First 10
foreach ($proc in $topProcesses) {
    $wsMB = [math]::Round($proc.WorkingSet64 / 1MB, 2)
    $pmMB = [math]::Round($proc.PrivateMemorySize64 / 1MB, 2)
    Write-Host "    $($proc.Name.PadRight(25)) WS: $($wsMB.ToString().PadLeft(8)) MB  PM: $($pmMB.ToString().PadLeft(8)) MB"
}

Write-Host ""

# --- Power Settings ---
Write-Host "[Power]" -ForegroundColor Yellow
$activePlan = powercfg /getactivescheme
if ($activePlan) {
    Write-Host "  Active Plan: $activePlan"
} else {
    Write-Host "  Active Plan: Unknown" -ForegroundColor Yellow
}

$sleepStatus = powercfg /query SCHEME_CURRENT SUB_SLEEP STANDBYIDLE | Select-String 'AC Setting Index'
$hibernateStatus = powercfg /query SCHEME_CURRENT SUB_SLEEP HIBERNATEIDLE | Select-String 'AC Setting Index'

if ($sleepStatus) {
    $sleepValue = ($sleepStatus.Line -split ':')[-1].Trim()
    $sleepState = if ($sleepValue -eq '0') { 'Disabled' } else { "Enabled ($sleepValue sec)" }
    Write-Host "  AC Sleep:     $sleepState"
}

if ($hibernateStatus) {
    $hibernateValue = ($hibernateStatus.Line -split ':')[-1].Trim()
    $hibernateState = if ($hibernateValue -eq '0') { 'Disabled' } else { "Enabled ($hibernateValue sec)" }
    Write-Host "  AC Hibernate: $hibernateState"
}

Write-Host ""

# --- NVIDIA GPU Stats ---
Write-Host "[GPU]" -ForegroundColor Yellow
$nvidiaSmi = Get-Command nvidia-smi -ErrorAction SilentlyContinue

if ($nvidiaSmi) {
    try {
        $gpuInfo = & nvidia-smi --query-gpu=name,utilization.gpu,memory.used,memory.free,power.draw,power.limit,clocks.current.graphics,clocks.current.memory,temperature.gpu,clocks_throttle_reasons.active --format=csv,noheader,nounits 2>&1
        
        if ($LASTEXITCODE -eq 0 -and $gpuInfo) {
            $lines = $gpuInfo -split "`n" | Where-Object { $_.Trim() }
            $gpuIndex = 0
            
            foreach ($line in $lines) {
                $fields = $line -split ',\s*'
                if ($fields.Count -ge 10) {
                    Write-Host "  GPU $gpuIndex :" -ForegroundColor Gray
                    Write-Host "    Name:           $($fields[0])"
                    Write-Host "    Utilization:    $($fields[1])%"
                    Write-Host "    VRAM Used:      $($fields[2]) MB"
                    Write-Host "    VRAM Free:      $($fields[3]) MB"
                    Write-Host "    Power Draw:     $($fields[4]) W"
                    Write-Host "    Power Limit:    $($fields[5]) W"
                    Write-Host "    GPU Clock:      $($fields[6]) MHz"
                    Write-Host "    Mem Clock:      $($fields[7]) MHz"
                    Write-Host "    Temperature:    $($fields[8]) C"
                    Write-Host "    Throttle:       $($fields[9])"
                    Write-Host ""
                    $gpuIndex++
                }
            }
        } else {
            Write-Host "  nvidia-smi returned no data or error." -ForegroundColor Yellow
        }
    } catch {
        Write-Host "  Error running nvidia-smi: $_" -ForegroundColor Red
    }
} else {
    Write-Host "  nvidia-smi not found (NVIDIA driver not installed or not in PATH)" -ForegroundColor Yellow
}

Write-Host ""

# --- Scheduled Task State ---
Write-Host "[Scheduled Tasks]" -ForegroundColor Yellow
$ramGuardTask = Get-ScheduledTask -TaskName 'ServerModeRamGuard' -ErrorAction SilentlyContinue

if ($ramGuardTask) {
    $taskInfo = $ramGuardTask | Get-ScheduledTaskInfo
    Write-Host "  ServerModeRamGuard:" -ForegroundColor Gray
    Write-Host "    State:      $($ramGuardTask.State)"
    Write-Host "    Last Run:   $($taskInfo.LastRunTime)"
    Write-Host "    Last Result: $($taskInfo.LastTaskResult)"
    Write-Host "    Next Run:   $($taskInfo.NextRunTime)"
} else {
    Write-Host "  ServerModeRamGuard: Not registered" -ForegroundColor Yellow
}

Write-Host ""
Write-Host "=== End of Snapshot ===" -ForegroundColor Cyan
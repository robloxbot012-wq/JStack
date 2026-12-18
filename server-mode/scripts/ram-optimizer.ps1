#Requires -Version 5.1
<#
.SYNOPSIS
    RAM Optimizer for Windows Server Mode - disables startup bloat, closes idle processes,
    and optionally registers a logon scheduled task for automatic cleanup.

.DESCRIPTION
    Default behavior (no switches): enables -DisableStartupBloat, -CloseRunningBloat, -IncludeWslShutdown.
    All actions are logged with before/after FreeRAM and exact MB freed.

.PARAMETER DisableStartupBloat
    Backs up and removes common desktop bloat from HKCU Run registry key.
    Creates a reversible JSON backup in $LogDir.

.PARAMETER CloseRunningBloat
    Closes idle desktop bloat processes and optionally shuts down WSL.

.PARAMETER RegisterTask
    Creates a wrapper .cmd file and registers a logon Scheduled Task (45s delay).

.PARAMETER IncludeWslShutdown
    Runs 'wsl --shutdown' when vmmemWSL process is detected.

.PARAMETER TerminalThresholdMb
    Minimum private memory (MB) for WindowsTerminal to be considered runaway. Default: 500.

.PARAMETER LogDir
    Directory for logs and backups. Default: <script-dir>/../logs

.EXAMPLE
    .\ram-optimizer.ps1
    Runs default: disable startup bloat, close running bloat, include WSL shutdown.

.EXAMPLE
    .\ram-optimizer.ps1 -DisableStartupBloat -CloseRunningBloat
    Explicitly runs both actions.

.EXAMPLE
    .\ram-optimizer.ps1 -RegisterTask
    Only registers the scheduled task.
#>

[CmdletBinding()]
param(
    [switch]$DisableStartupBloat,
    [switch]$CloseRunningBloat,
    [switch]$RegisterTask,
    [switch]$IncludeWslShutdown,
    [int]$TerminalThresholdMb = 500,
    [string]$LogDir = (Join-Path $PSScriptRoot '..\logs')
)

# --- Default behavior: if no action switch passed, enable all three ---
if (-not $DisableStartupBloat -and -not $CloseRunningBloat -and -not $RegisterTask) {
    $DisableStartupBloat = $true
    $CloseRunningBloat = $true
    $IncludeWslShutdown = $true
}

# --- Ensure log directory exists ---
if (-not (Test-Path $LogDir)) {
    New-Item -ItemType Directory -Path $LogDir -Force | Out-Null
}

$LogFile = Join-Path $LogDir 'ram-optimizer.log'
$BackupFile = Join-Path $LogDir 'disabled-startup-backup.json'

function Write-Log {
    param([string]$Message)
    $timestamp = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
    $logLine = "[$timestamp] $Message"
    Add-Content -Path $LogFile -Value $logLine
    Write-Host $logLine
}

function Get-FreeRamMB {
    $os = Get-CimInstance Win32_OperatingSystem
    return [math]::Round($os.FreePhysicalMemory / 1024, 2)
}

# --- Action: Disable Startup Bloat ---
if ($DisableStartupBloat) {
    Write-Log "=== Disabling Startup Bloat ==="
    
    $runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
    $bloatEntries = @(
        'Docker Desktop',
        'OneDrive',
        'AMDNoiseSuppression',
        'Discord',
        'Spotify',
        'Steam',
        'EpicGamesLauncher',
        'Teams'
    )
    
    $backup = @{}
    $removed = @()
    
    if (Test-Path $runKey) {
        $currentValues = Get-ItemProperty -Path $runKey -ErrorAction SilentlyContinue
        
        foreach ($entry in $bloatEntries) {
            if ($currentValues.PSObject.Properties.Name -contains $entry) {
                $backup[$entry] = $currentValues.$entry
                Remove-ItemProperty -Path $runKey -Name $entry -ErrorAction SilentlyContinue
                $removed += $entry
                Write-Log "Removed startup entry: $entry"
            }
        }
    }
    
    if ($backup.Count -gt 0) {
        $backup | ConvertTo-Json -Depth 3 | Set-Content -Path $BackupFile -Encoding UTF8
        Write-Log "Backup saved to: $BackupFile"
    }
    
    # Disable common desktop bloat scheduled tasks
    $taskPatterns = @(
        'StartCN',
        'StartDVR',
        'Launch Adobe CCXProcess',
        'AMD Install Manager*',
        'OneDrive*'
    )
    
    foreach ($pattern in $taskPatterns) {
        $tasks = Get-ScheduledTask -TaskName $pattern -ErrorAction SilentlyContinue
        foreach ($task in $tasks) {
            try {
                Disable-ScheduledTask -TaskName $task.TaskName -TaskPath $task.TaskPath -ErrorAction Stop
                Write-Log "Disabled scheduled task: $($task.TaskName)"
            } catch {
                Write-Log "Could not disable task $($task.TaskName): $_"
            }
        }
    }
    
    Write-Log "Startup bloat disabled. Removed $($removed.Count) registry entries."
}

# --- Action: Close Running Bloat ---
if ($CloseRunningBloat) {
    Write-Log "=== Closing Running Bloat ==="
    
    $freeBefore = Get-FreeRamMB
    Write-Log "Free RAM before: $freeBefore MB"
    
    $bloatProcesses = @(
        'Docker Desktop',
        'com.docker.backend',
        'com.docker.build',
        'OneDrive',
        'AMDNoiseSuppression',
        'RadeonSoftware',
        'AMDRSServ',
        'AMDRSSrcExt',
        'CCXProcess',
        'Creative Cloud',
        'AdobeIPCBroker',
        'chrome',
        'msedge',
        'msedgewebview2',
        'PhoneExperienceHost',
        'Widgets',
        'GameBar'
    )
    
    $closed = 0
    foreach ($procName in $bloatProcesses) {
        $procs = Get-Process -Name $procName -ErrorAction SilentlyContinue
        foreach ($proc in $procs) {
            try {
                Stop-Process -Id $proc.Id -Force -ErrorAction Stop
                $closed++
                Write-Log "Closed process: $($procName) (PID: $($proc.Id))"
            } catch {
                Write-Log "Could not close $($procName) (PID: $($proc.Id)): $_"
            }
        }
    }
    
    # Optionally shutdown WSL
    if ($IncludeWslShutdown) {
        $vmmem = Get-Process -Name 'vmmemWSL' -ErrorAction SilentlyContinue
        if ($vmmem) {
            Write-Log "Detected vmmemWSL, shutting down WSL..."
            try {
                wsl --shutdown 2>&1 | Out-Null
                Write-Log "WSL shutdown complete."
            } catch {
                Write-Log "WSL shutdown failed: $_"
            }
        }
    }
    
    # Close runaway idle WindowsTerminal instances
    $terminals = Get-Process -Name 'WindowsTerminal' -ErrorAction SilentlyContinue
    foreach ($term in $terminals) {
        if ($term.PrivateMemorySize64 -ge ($TerminalThresholdMb * 1MB)) {
            # Check for non-shell child/grandchild processes
            $children = Get-CimInstance Win32_Process -Filter "ParentProcessId = $($term.Id)" -ErrorAction SilentlyContinue
            $hasNonShellChild = $false
            
            foreach ($child in $children) {
                $grandchildren = Get-CimInstance Win32_Process -Filter "ParentProcessId = $($child.ProcessId)" -ErrorAction SilentlyContinue
                if ($grandchildren.Count -gt 0) {
                    $hasNonShellChild = $true
                    break
                }
            }
            
            if (-not $hasNonShellChild -and $children.Count -eq 0) {
                try {
                    Stop-Process -Id $term.Id -Force -ErrorAction Stop
                    Write-Log "Closed runaway idle WindowsTerminal (PID: $($term.Id), Memory: $([math]::Round($term.PrivateMemorySize64 / 1MB, 2)) MB)"
                } catch {
                    Write-Log "Could not close WindowsTerminal (PID: $($term.Id)): $_"
                }
            }
        }
    }
    
    Start-Sleep -Seconds 2
    $freeAfter = Get-FreeRamMB
    $freed = [math]::Round($freeAfter - $freeBefore, 2)
    
    Write-Log "Free RAM after: $freeAfter MB"
    Write-Log "RAM freed: $freed MB"
    Write-Log "Closed $closed bloat processes."
}

# --- Action: Register Scheduled Task ---
if ($RegisterTask) {
    Write-Log "=== Registering Scheduled Task ==="
    
    $wrapperCmd = Join-Path $LogDir 'run-ram-optimizer.cmd'
    $scriptPath = Join-Path $PSScriptRoot 'ram-optimizer.ps1'
    
    # Create wrapper .cmd file
    $cmdContent = @"
@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$scriptPath" -DisableStartupBloat -CloseRunningBloat -IncludeWslShutdown
"@
    
    Set-Content -Path $wrapperCmd -Value $cmdContent -Encoding ASCII
    Write-Log "Created wrapper: $wrapperCmd"
    
    # Register scheduled task
    $taskName = 'ServerModeRamGuard'
    $existingTask = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    
    if ($existingTask) {
        Write-Log "Task '$taskName' already exists. Unregistering..."
        Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
    }
    
    $action = New-ScheduledTaskAction -Execute $wrapperCmd
    $trigger = New-ScheduledTaskTrigger -AtLogOn
    $trigger.Delay = 'PT45S'  # 45 second delay
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
    
    try {
        Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Description "Server Mode RAM Optimizer - runs 45s after logon" -ErrorAction Stop
        Write-Log "Registered scheduled task: $taskName"
    } catch {
        Write-Log "Failed to register task: $_"
    }
}

Write-Log "=== RAM Optimizer Complete ==="
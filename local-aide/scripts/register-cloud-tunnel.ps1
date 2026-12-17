<#
.SYNOPSIS
    Registers a Scheduled Task to run the LocalAide cloud tunnel at user logon.
.DESCRIPTION
    Idempotent script that creates/updates a Scheduled Task named 'LocalAideCloudGateway'
    to execute start-cloud-tunnel.ps1 at user logon with Limited run level and Hidden window.
.PARAMETER TunnelName
    Optional Cloudflare tunnel name to pass to start-cloud-tunnel.ps1
.PARAMETER StartNow
    Immediately run the task after registration
.PARAMETER Unregister
    Remove the scheduled task and exit
.EXAMPLE
    .\register-cloud-tunnel.ps1
    .\register-cloud-tunnel.ps1 -TunnelName "my-tunnel" -StartNow
    .\register-cloud-tunnel.ps1 -Unregister
#>
param(
    [string]$TunnelName = '',
    [switch]$StartNow,
    [switch]$Unregister
)

$ErrorActionPreference = "Stop"

$TaskName = "LocalAideCloudGateway"
$ScriptPath = Join-Path $PSScriptRoot "start-cloud-tunnel.ps1"

# Validate script exists
if (-not (Test-Path -LiteralPath $ScriptPath)) {
    Write-Error "Cannot find start-cloud-tunnel.ps1 at: $ScriptPath"
    exit 1
}

# Handle -Unregister
if ($Unregister) {
    $existingTask = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($existingTask) {
        Write-Host "Unregistering scheduled task '$TaskName'..."
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
        Write-Host "Task '$TaskName' removed successfully."
    } else {
        Write-Host "Task '$TaskName' does not exist; nothing to unregister."
    }
    exit 0
}

# Build action arguments
$ActionArgs = @()
if ($TunnelName) {
    if ($TunnelName -notmatch '^[A-Za-z0-9._-]+$') {
        throw "Invalid -TunnelName '$TunnelName'. Only letters, digits, '.', '_', and '-' are allowed."
    }
    $ActionArgs += "-TunnelName `"$TunnelName`""
}

# Create scheduled task action
$Action = New-ScheduledTaskAction `
    -Execute "powershell.exe" `
    -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$ScriptPath`" $($ActionArgs -join ' ')" `
    -WorkingDirectory $PSScriptRoot

# Create trigger: at user logon
$Trigger = New-ScheduledTaskTrigger -AtLogOn

# Create principal: run as current user with limited privileges
$UserId = if ($env:USERDOMAIN) { "$($env:USERDOMAIN)\$($env:USERNAME)" } else { $env:USERNAME }
$Principal = New-ScheduledTaskPrincipal `
    -UserId $UserId `
    -LogonType Interactive `
    -RunLevel Limited

# Create settings
$Settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -ExecutionTimeLimit (New-TimeSpan -Hours 0)

# Check if task already exists
$existingTask = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue

if ($existingTask) {
    Write-Host "Scheduled task '$TaskName' already exists; updating..."
    Set-ScheduledTask -TaskName $TaskName `
        -Action $Action `
        -Trigger $Trigger `
        -Principal $Principal `
        -Settings $Settings | Out-Null
    Write-Host "Task '$TaskName' updated successfully."
} else {
    Write-Host "Registering scheduled task '$TaskName'..."
    Register-ScheduledTask `
        -TaskName $TaskName `
        -Action $Action `
        -Trigger $Trigger `
        -Principal $Principal `
        -Settings $Settings `
        -Description "Runs LocalAide cloud gateway and optional Cloudflare tunnel at user logon" | Out-Null
    Write-Host "Task '$TaskName' registered successfully."
}

# Handle -StartNow
if ($StartNow) {
    Write-Host "Starting task '$TaskName' now..."
    Start-ScheduledTask -TaskName $TaskName
    Write-Host "Task '$TaskName' started."
}

Write-Host "Done."
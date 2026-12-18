param(
    [switch]$SkipPowerTune,
    [switch]$SkipFirewall,
    [switch]$SkipRamCleanup,
    [switch]$NoTask,
    [int[]]$FirewallPorts = @(11434, 11435)
)

$ErrorActionPreference = "Stop"

function Write-Header {
    param([string]$Message)
    Write-Host "`n=== $Message ===" -ForegroundColor Cyan
}

function Write-Success {
    param([string]$Message)
    Write-Host "[SUCCESS] $Message" -ForegroundColor Green
}

function Write-Warning {
    param([string]$Message)
    Write-Host "[WARNING] $Message" -ForegroundColor Yellow
}

function Write-Error {
    param([string]$Message)
    Write-Host "[ERROR] $Message" -ForegroundColor Red
}

# Check if running as Administrator
$isAdmin = ([Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

Write-Header "Local-AI-Server Setup"

# Step 1: RAM Optimizer
if (-not $SkipRamCleanup) {
    Write-Header "Step 1: RAM Optimizer"
    try {
        $ramOptimizerArgs = @("-DisableStartupBloat", "-CloseRunningBloat")
        if (-not $NoTask) {
            $ramOptimizerArgs += "-RegisterTask"
        }
        
        & ".\scripts\ram-optimizer.ps1" @ramOptimizerArgs
        Write-Success "RAM optimization completed"
    }
    catch {
        Write-Error "Failed to run RAM optimizer: $_"
    }
}
else {
    Write-Warning "Skipping RAM cleanup (as requested)"
}

# Step 2: Power Tuning
if (-not $SkipPowerTune) {
    Write-Header "Step 2: Power Tuning"
    try {
        & ".\scripts\server-power-tune.ps1" -Apply
        Write-Success "Power tuning applied"
    }
    catch {
        Write-Error "Failed to apply power tuning: $_"
    }
}
else {
    Write-Warning "Skipping power tuning (as requested)"
}

# Step 3: Firewall Configuration
if (-not $SkipFirewall) {
    Write-Header "Step 3: Firewall Configuration"
    if ($isAdmin) {
        try {
            & ".\scripts\configure-firewall.ps1" -Ports $FirewallPorts
            Write-Success "Firewall rules configured for ports: $($FirewallPorts -join ', ')"
        }
        catch {
            Write-Error "Failed to configure firewall: $_"
        }
    }
    else {
        Write-Warning "Not running as Administrator. To configure firewall rules, please re-run this script with elevated privileges."
        Write-Warning "Firewall configuration skipped."
    }
}
else {
    Write-Warning "Skipping firewall configuration (as requested)"
}

# Step 4: Health Check
Write-Header "Step 4: Server Health Check"
try {
    & ".\scripts\server-health.ps1"
    Write-Success "Health check completed"
}
catch {
    Write-Error "Failed to run health check: $_"
}

Write-Header "Setup Complete"
Write-Host "Local-AI-Server setup has been completed. Review the health check output above for any issues." -ForegroundColor Green
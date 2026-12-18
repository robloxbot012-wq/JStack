#Requires -Version 5.1
<#
.SYNOPSIS
    Configures Windows Firewall rules for Server Mode LAN ports.

.DESCRIPTION
    Adds or removes inbound TCP firewall rules for specified ports on the Private profile.
    Requires Administrator privileges.

.PARAMETER Ports
    Array of TCP port numbers to configure. Default: 11434, 11435 (Ollama ports).

.PARAMETER RulePrefix
    Prefix for firewall rule names. Default: 'ServerModeLanPort'.

.PARAMETER Remove
    Removes existing firewall rules instead of creating them.

.EXAMPLE
    .\configure-firewall.ps1
    Adds firewall rules for ports 11434 and 11435.

.EXAMPLE
    .\configure-firewall.ps1 -Ports 8080,9000
    Adds firewall rules for ports 8080 and 9000.

.EXAMPLE
    .\configure-firewall.ps1 -Remove
    Removes all ServerModeLanPort* firewall rules.
#>

[CmdletBinding()]
param(
    [int[]]$Ports = @(11434, 11435),
    [string]$RulePrefix = 'ServerModeLanPort',
    [switch]$Remove
)

function Test-Administrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

$isAdmin = Test-Administrator

if (-not $isAdmin) {
    Write-Host "Error: Administrator privileges required to modify firewall rules." -ForegroundColor Red
    Write-Host "Please run this script as Administrator." -ForegroundColor Yellow
    exit 1
}

Write-Host "=== Firewall Configuration ===" -ForegroundColor Cyan
Write-Host "Mode: $(if ($Remove) { 'Remove' } else { 'Add' })" -ForegroundColor Gray
Write-Host ""

if ($Remove) {
    # Remove existing rules
    Write-Host "Removing existing firewall rules..." -ForegroundColor Cyan
    
    $existingRules = Get-NetFirewallRule -DisplayName "$RulePrefix*" -ErrorAction SilentlyContinue
    
    if ($existingRules) {
        foreach ($rule in $existingRules) {
            try {
                Remove-NetFirewallRule -DisplayName $rule.DisplayName -ErrorAction Stop
                Write-Host "  [OK] Removed: $($rule.DisplayName)" -ForegroundColor Green
            } catch {
                Write-Host "  [FAIL] Could not remove $($rule.DisplayName): $_" -ForegroundColor Red
            }
        }
        Write-Host ""
        Write-Host "Removed $($existingRules.Count) rule(s)." -ForegroundColor Cyan
    } else {
        Write-Host "  No existing rules found with prefix '$RulePrefix'." -ForegroundColor Yellow
    }
} else {
    # Add new rules
    Write-Host "Adding firewall rules for ports: $($Ports -join ', ')" -ForegroundColor Cyan
    Write-Host ""
    
    $added = 0
    $skipped = 0
    
    foreach ($port in $Ports) {
        $ruleName = "$RulePrefix-$port"
        
        # Check if rule already exists
        $existingRule = Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue
        
        if ($existingRule) {
            Write-Host "  [SKIP] $ruleName (already exists)" -ForegroundColor Yellow
            $skipped++
        } else {
            try {
                New-NetFirewallRule `
                    -DisplayName $ruleName `
                    -Direction Inbound `
                    -Protocol TCP `
                    -LocalPort $port `
                    -Action Allow `
                    -Profile Private `
                    -Description "Server Mode LAN access for port $port" `
                    -ErrorAction Stop | Out-Null
                
                Write-Host "  [OK] Added: $ruleName (TCP/$port)" -ForegroundColor Green
                $added++
            } catch {
                Write-Host "  [FAIL] Could not add $ruleName : $_" -ForegroundColor Red
            }
        }
    }
    
    Write-Host ""
    Write-Host "Added: $added, Skipped: $skipped" -ForegroundColor Cyan
}

Write-Host ""
Write-Host "=== Firewall Configuration Complete ===" -ForegroundColor Cyan
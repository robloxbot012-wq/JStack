#Requires -Version 5.1
<#
.SYNOPSIS
    Thin delegation shim for Local-Aide ServerPC RAM cleanup.
    Delegates 100% of startup/bloat/task logic to canonical JStack/server-mode (single source of truth).
    Preserves path compatibility with local-aide/mirror-manifest.json.
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [switch]$DisableStartupBloat,
    [switch]$CloseRunningBloat,
    [switch]$RegisterTask,
    [ValidateSet('Safe', 'DedicatedAI')][string]$Profile = 'DedicatedAI',
    [switch]$DryRun,
    [string]$ConfigPath
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$candidates = @(
    $env:SERVER_MODE_DIR,
    (Join-Path (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)) 'server-mode'),
    'C:\ProgramData\LocalAideServerMode\bin',
    (Join-Path $env:USERPROFILE 'local-aide-server')
) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }

$serverModeRoot = $null
foreach ($c in $candidates) {
    if (Test-Path -LiteralPath (Join-Path $c 'scripts\ram-optimizer.ps1')) {
        $serverModeRoot = $c
        break
    }
}

if (-not $serverModeRoot) {
    throw "Cannot locate canonical server-mode toolkit (searched: $($candidates -join ', '))."
}

# Retire legacy duplicate logon task in favor of canonical ServerModeRamGuard
if ($RegisterTask -and -not ($DryRun -or $WhatIfPreference)) {
    $legacy = Get-ScheduledTask -TaskName 'LocalAideServerPcRamGuard' -ErrorAction SilentlyContinue
    if ($legacy) {
        Unregister-ScheduledTask -TaskName 'LocalAideServerPcRamGuard' -Confirm:$false -ErrorAction SilentlyContinue
    }
}

$fwd = @{ Profile = $Profile }
if ($DisableStartupBloat) { $fwd['DisableStartupBloat'] = $true }
if ($CloseRunningBloat)   { $fwd['CloseRunningBloat'] = $true }
if ($RegisterTask)        { $fwd['RegisterTask'] = $true }
if ($DryRun -or $WhatIfPreference) { $fwd['DryRun'] = $true }
if ($ConfigPath)          { $fwd['ConfigPath'] = $ConfigPath }

$res = & (Join-Path $serverModeRoot 'scripts\ram-optimizer.ps1') @fwd
if ($res -is [System.Collections.IDictionary] -and $res['status'] -eq 'Failed') {
    exit 1
}
exit 0

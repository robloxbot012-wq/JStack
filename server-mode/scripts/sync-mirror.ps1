#Requires -Version 5.1
<#
.SYNOPSIS
    Deterministic SHA-256 mirror sync and parity verifier from JStack/server-mode
    to a standalone mirror repository (e.g. C:\Users\Jaydon\local-aide-server).
    Preserves .git/, state/, logs/, benchmarks/, and server-mode.local.json.
#>
[CmdletBinding()]
param(
    [string]$SourceDir,
    [Parameter(Mandatory = $true)][string]$TargetDir,
    [switch]$VerifyOnly,
    [switch]$Prune
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if ([string]::IsNullOrWhiteSpace($SourceDir)) { $SourceDir = Split-Path -Parent $PSScriptRoot }

$excludeTop = @('.git', 'state', 'logs', 'benchmarks')
$excludeFiles = @('server-mode.local.json', 'disabled-startup-backup.json', 'run-ram-optimizer.cmd')

function Get-ManagedFiles {
    param([string]$Root)
    if (-not (Test-Path -LiteralPath $Root)) { return @() }
    $resolvedRoot = (Resolve-Path -LiteralPath $Root).Path.TrimEnd('\')
    $items = Get-ChildItem -LiteralPath $resolvedRoot -Recurse -File -Force | Where-Object {
        $rel = $_.FullName.Substring($resolvedRoot.Length + 1)
        $parts = $rel -split '\\'
        if ($excludeTop -contains $parts[0]) { return $false }
        if ($excludeFiles -contains $_.Name) { return $false }
        if ($_.Extension -in @('.log', '.tmp')) { return $false }
        return $true
    }
    $map = [ordered]@{}
    foreach ($f in ($items | Sort-Object FullName)) {
        $rel = $f.FullName.Substring($resolvedRoot.Length + 1)
        $map[$rel] = [pscustomobject]@{
            RelativePath = $rel
            FullName     = $f.FullName
            Sha256       = (Get-FileHash -LiteralPath $f.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
        }
    }
    return $map
}

$srcMap = Get-ManagedFiles -Root $SourceDir
$dstMap = Get-ManagedFiles -Root $TargetDir

$copied = 0
$pruned = 0
$mismatches = @()

if ($VerifyOnly) {
    foreach ($rel in $srcMap.Keys) {
        if (-not $dstMap.Contains($rel)) {
            $mismatches += "MISSING: $rel"
        } elseif ($dstMap[$rel].Sha256 -ne $srcMap[$rel].Sha256) {
            $mismatches += "HASH_DIFF: $rel"
        }
    }
    foreach ($rel in $dstMap.Keys) {
        if (-not $srcMap.Contains($rel)) {
            $mismatches += "EXTRA: $rel"
        }
    }
    if ($mismatches.Count -gt 0) {
        Write-Host "MIRROR PARITY FAILED ($($mismatches.Count) differences):" -ForegroundColor Red
        foreach ($m in $mismatches) { Write-Host "  $m" -ForegroundColor Red }
        exit 1
    }
    Write-Host "MIRROR PARITY OK ($($srcMap.Count) files verified SHA-256 identical)." -ForegroundColor Green
    exit 0
}

if (-not (Test-Path -LiteralPath $TargetDir)) {
    New-Item -ItemType Directory -Path $TargetDir -Force | Out-Null
}

foreach ($rel in $srcMap.Keys) {
    $dstPath = Join-Path $TargetDir $rel
    $needsCopy = (-not $dstMap.Contains($rel)) -or ($dstMap[$rel].Sha256 -ne $srcMap[$rel].Sha256)
    if ($needsCopy) {
        $parent = Split-Path -Parent $dstPath
        if ($parent -and -not (Test-Path -LiteralPath $parent)) {
            New-Item -ItemType Directory -Path $parent -Force | Out-Null
        }
        $tmpPath = "$dstPath.$PID.tmp"
        Copy-Item -LiteralPath $srcMap[$rel].FullName -Destination $tmpPath -Force
        Move-Item -LiteralPath $tmpPath -Destination $dstPath -Force
        $copied++
        Write-Host "  [SYNC] $rel" -ForegroundColor Green
    }
}

if ($Prune) {
    foreach ($rel in $dstMap.Keys) {
        if (-not $srcMap.Contains($rel)) {
            Remove-Item -LiteralPath $dstMap[$rel].FullName -Force
            $pruned++
            Write-Host "  [PRUNE] $rel" -ForegroundColor Yellow
        }
    }
}

# Post-sync SHA-256 verification
$postMap = Get-ManagedFiles -Root $TargetDir
foreach ($rel in $srcMap.Keys) {
    if (-not $postMap.Contains($rel) -or $postMap[$rel].Sha256 -ne $srcMap[$rel].Sha256) {
        Write-Error "Post-sync SHA-256 mismatch on $rel"
        exit 1
    }
}

Write-Host "Mirror sync complete. Copied: $copied, Pruned: $pruned, Total verified: $($srcMap.Count)" -ForegroundColor Cyan
exit 0

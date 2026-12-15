# Token-savings dashboard for local-aide
$logPath = Join-Path (Join-Path $PSScriptRoot 'state') 'usage.log'
if (-not (Test-Path -LiteralPath $logPath)) {
    Write-Host "No usage.log found yet at $logPath"
    exit 0
}

$lines = Get-Content -LiteralPath $logPath -Encoding UTF8 | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }
$totalCalls = 0
$cacheHits = 0
$totalPromptBytes = 0L
$totalReplyBytes = 0L
$byMode = @{}

foreach ($l in $lines) {
    $parts = $l -split "`t"
    if ($parts.Count -lt 5) { continue }
    $totalCalls++
    $mode = $parts[3]
    $pBytes = [long]$parts[4]
    $rBytes = if ($parts.Count -ge 6) { [long]$parts[5] } else { 0L }
    if ($mode -like 'cache-hit:*' -or $mode -like 'reuse:*') { $cacheHits++ }
    $totalPromptBytes += $pBytes
    $totalReplyBytes += $rBytes
    if (-not $byMode.ContainsKey($mode)) { $byMode[$mode] = 0 }
    $byMode[$mode]++
}

$estInputTokensOffloaded = [int][Math]::Round($totalPromptBytes / 4.0)
$estOutputTokensOffloaded = [int][Math]::Round($totalReplyBytes / 4.0)
$estTotalSaved = $estInputTokensOffloaded + $estOutputTokensOffloaded
$hitRate = if ($totalCalls -gt 0) { [Math]::Round(($cacheHits / $totalCalls) * 100, 1) } else { 0 }

Write-Host "=== Local-Aide Token Savings Dashboard ==="
Write-Host "Log file          : $logPath"
Write-Host "Total local calls : $totalCalls (Cache/Reuse hits: $cacheHits, $hitRate%)"
Write-Host "Est. cloud tokens saved: ~$estTotalSaved (~$estInputTokensOffloaded input + ~$estOutputTokensOffloaded output)"
Write-Host ""
Write-Host "Breakdown by mode:"
$byMode.GetEnumerator() | Sort-Object Value -Descending | ForEach-Object {
    Write-Host ("  {0,-22} {1}" -f $_.Key, $_.Value)
}

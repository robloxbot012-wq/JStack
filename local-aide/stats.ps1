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
    $pBytes = 0L
    $rBytes = 0L
    if (-not [long]::TryParse($parts[4], [ref]$pBytes)) { continue }
    if ($parts.Count -ge 6) { [void][long]::TryParse($parts[5], [ref]$rBytes) }
    $totalCalls++
    $mode = $parts[3]
    if ($mode -like 'cache-hit:*' -or $mode -like 'reuse:*') { $cacheHits++ }
    $totalPromptBytes += $pBytes
    $totalReplyBytes += $rBytes
    if (-not $byMode.ContainsKey($mode)) { $byMode[$mode] = 0 }
    $byMode[$mode]++
}

$estInputTokensOffloaded = [long][Math]::Round($totalPromptBytes / 4.0)
$estOutputTokensOffloaded = [long][Math]::Round($totalReplyBytes / 4.0)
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

$cbPath = Join-Path (Join-Path $PSScriptRoot 'state') 'circuit-breaker.json'
if (Test-Path -LiteralPath $cbPath) {
    try {
        $cb = Get-Content -LiteralPath $cbPath -Raw | ConvertFrom-Json
        $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        $remSec = [Math]::Max(0, [int][Math]::Ceiling(([long]$cb.openUntilMs - $nowMs) / 1000.0))
        $cbState = if ($remSec -gt 0) { "OPEN (${remSec}s left — $($cb.lastError))" } else { "CLOSED (consecutive failures: $($cb.consecutiveFailures))" }
        Write-Host ""
        Write-Host "Circuit breaker   : $cbState"
    } catch {}
}

$toolCacheDir = Join-Path (Join-Path $PSScriptRoot 'state') 'tool-cache'
$toolCacheCount = 0
$toolCacheBytes = 0L
if (Test-Path -LiteralPath $toolCacheDir) {
    $tcFiles = @(Get-ChildItem -LiteralPath $toolCacheDir -Filter '*.log' -File -ErrorAction SilentlyContinue)
    $toolCacheCount = $tcFiles.Count
    foreach ($f in $tcFiles) { $toolCacheBytes += $f.Length }
}
$toolCacheKB = [Math]::Round($toolCacheBytes / 1024.0, 1)
Write-Host ""
Write-Host "Tool-cache archive: $toolCacheCount files (${toolCacheKB} KB in state\tool-cache)"

$blocksPath = Join-Path (Join-Path $PSScriptRoot 'state') 'hook-blocks.jsonl'
if (Test-Path -LiteralPath $blocksPath) {
    $blockLines = @(Get-Content -LiteralPath $blocksPath -Encoding UTF8 | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
    $byHook = @{}
    $overwriteCount = 0
    $denyCount = 0
    foreach ($bl in $blockLines) {
        try {
            $b = $bl | ConvertFrom-Json
            $hName = [string]$b.hook
            $k = "$hName/$($b.platform)"
            if (-not $byHook.ContainsKey($k)) { $byHook[$k] = 0 }
            $byHook[$k]++
            if ($hName -like '*-overwrite') { $overwriteCount++ } else { $denyCount++ }
        } catch {}
    }
    Write-Host "Hook events logged: $($blockLines.Count) ($denyCount denials, $overwriteCount silent overwrites)"
    $byHook.GetEnumerator() | Sort-Object Value -Descending | ForEach-Object {
        Write-Host ("  {0,-28} {1}" -f $_.Key, $_.Value)
    }
}

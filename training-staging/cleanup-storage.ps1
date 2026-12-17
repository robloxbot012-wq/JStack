# Cleanup obsolete merged GGUFs, temp dirs, rejected adapters, and non-live Qwen4 Ollama tags
param(
    [string]$ConfigPath = 'A:\qwen4-lora\config.json',
    [int]$KeepPromotedPeftCount = 2
)
$ErrorActionPreference = 'Stop'

$cfg = Get-Content -LiteralPath $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
$liveTag = [string]$cfg.ollama_live_tag
$adaptersDir = [string]$cfg.adapters_dir
$freedBytes = [long]0

function Remove-FileCounted([string]$Path) {
    if (Test-Path -LiteralPath $Path) {
        $item = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
        if ($item -and -not $item.PSIsContainer) {
            $script:freedBytes += $item.Length
            Remove-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
        }
    }
}

function Remove-DirCounted([string]$DirPath) {
    if (Test-Path -LiteralPath $DirPath) {
        $sz = (Get-ChildItem -LiteralPath $DirPath -Recurse -File -Force -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum
        if ($sz) { $script:freedBytes += [long]$sz }
        Remove-Item -LiteralPath $DirPath -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# 1. Verify base backups & hardlinks exist BEFORE removing any Ollama -base tag
$fitShard1 = 'C:\Users\Jaydon\qwen4-fit\Qwen4-35B-A3B-DMix-IQ4_XS-00001-of-00002.gguf'
$fitShard2 = 'C:\Users\Jaydon\qwen4-fit\Qwen4-35B-A3B-DMix-IQ4_XS-00002-of-00002.gguf'
$coldShard1 = 'A:\qwen4-lora\base-gguf\Qwen4-35B-A3B-DMix-IQ4_XS-00001-of-00002.gguf'
if (-not ((Test-Path -LiteralPath $fitShard1) -and (Test-Path -LiteralPath $fitShard2) -and (Test-Path -LiteralPath $coldShard1))) {
    throw "Safety abort: base GGUF shards in qwen4-fit or A:\qwen4-lora\base-gguf are missing!"
}

# 2. Delete all large merged *.gguf shards (>100 MB) inside adapters\*
if (Test-Path -LiteralPath $adaptersDir) {
    Get-ChildItem -LiteralPath $adaptersDir -Recurse -File -Filter '*.gguf' -ErrorAction SilentlyContinue | Where-Object { $_.Length -gt 100MB } | ForEach-Object {
        Write-Output ("Removing merged GGUF shard: {0} ({1:N2} GB)" -f $_.FullName, ($_.Length / 1GB))
        $freedBytes += $_.Length
        Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue
    }

    # Remove _checkpoints, _offload contents
    foreach ($sub in @('_checkpoints', '_offload')) {
        $p = Join-Path $adaptersDir $sub
        if (Test-Path -LiteralPath $p) {
            Remove-DirCounted $p
        }
    }

    # Prune version folders: keep promoted versions (check promoted.ok OR active/known baseline v2,v3) up to KeepPromotedPeftCount
    $promotedVersions = New-Object System.Collections.Generic.HashSet[string]
    $statusPath = [string]$cfg.status_file
    if (Test-Path -LiteralPath $statusPath) {
        try {
            $st = Get-Content -LiteralPath $statusPath -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($st.activeVersion -and ($st.activeVersion -match '^v\d+$')) {
                [void]$promotedVersions.Add([string]$st.activeVersion)
            }
        } catch {}
    }
    $reportsDir = 'A:\qwen4-lora\reports'
    if (Test-Path -LiteralPath $reportsDir) {
        Get-ChildItem -LiteralPath $reportsDir -Filter 'eval-*.json' -File -ErrorAction SilentlyContinue | ForEach-Object {
            try {
                $r = Get-Content $_.FullName -Raw -Encoding UTF8 | ConvertFrom-Json
                if ($r.promoted -eq $true -and $r.version) { [void]$promotedVersions.Add([string]$r.version) }
            } catch {}
        }
    }
    # Legacy v2 & v3 fallback if promoted.ok flags haven't been stamped yet
    foreach ($legacy in @('v2', 'v3')) {
        if ((Test-Path -LiteralPath (Join-Path $adaptersDir $legacy)) -and ($promotedVersions.Count -eq 0)) {
            [void]$promotedVersions.Add($legacy)
        }
    }

    $verDirs = Get-ChildItem -LiteralPath $adaptersDir -Directory -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -match '^v\d+$' } |
        Sort-Object { [int]($_.Name -replace '^v','') } -Descending

    $keptPromoted = New-Object System.Collections.Generic.List[string]
    foreach ($vd in $verDirs) {
        $ver = $vd.Name
        $isPromoted = $promotedVersions.Contains($ver) -or (Test-Path -LiteralPath (Join-Path $vd.FullName 'promoted.ok'))
        if ($isPromoted -and $keptPromoted.Count -lt $KeepPromotedPeftCount) {
            $keptPromoted.Add($ver)
            # Clean any leftover Modelfile or huge gguf inside kept version
            Remove-FileCounted (Join-Path $vd.FullName 'Modelfile')
            Write-Output "Keeping promoted PEFT adapter: $ver"
        } else {
            Write-Output "Pruning unneeded adapter dir: $ver (promoted=$isPromoted)"
            Remove-DirCounted $vd.FullName
        }
    }

    if ($keptPromoted.Count -gt 0) {
        $latestVer = $keptPromoted[0]
        [System.IO.File]::WriteAllText((Join-Path $adaptersDir 'latest.txt'), $latestVer, (New-Object System.Text.UTF8Encoding($false)))
        $latestDir = Join-Path $adaptersDir 'latest'
        $srcPeft = Join-Path (Join-Path $adaptersDir $latestVer) 'peft'
        if (-not (Test-Path -LiteralPath $srcPeft)) { $srcPeft = Join-Path $adaptersDir $latestVer }
        if (Test-Path -LiteralPath (Join-Path $srcPeft 'adapter_model.safetensors')) {
            if (Test-Path -LiteralPath $latestDir) {
                Remove-Item -LiteralPath $latestDir -Recurse -Force -ErrorAction SilentlyContinue
            }
            New-Item -ItemType Directory -Path $latestDir -Force | Out-Null
            Get-ChildItem -LiteralPath $srcPeft -File | Where-Object { $_.Length -lt 100MB } | ForEach-Object {
                Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $latestDir $_.Name) -Force
            }
        }
    } else {
        Remove-FileCounted (Join-Path $adaptersDir 'latest.txt')
    }
}

# 3. Clean round_tmp and leftover stage temp files
Remove-DirCounted 'A:\qwen4-lora\state\round_tmp'
New-Item -ItemType Directory -Path 'A:\qwen4-lora\state\round_tmp' -Force | Out-Null

# 4. Remove all non-live qwen4 Ollama tags (-candidate, -prev, -base, etc.) only if Ollama API is reachable
$removedTags = @()
$afterTags = @()
$ollamaUp = $false
try {
    [void](Invoke-RestMethod -Uri 'http://127.0.0.1:11434/api/tags' -TimeoutSec 2 -ErrorAction Stop)
    $ollamaUp = $true
} catch {}
if ($ollamaUp) {
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $ollamaList = (& ollama list 2>$null) -split "`r?`n" | Select-Object -Skip 1
    foreach ($line in $ollamaList) {
        if ($line -match '^(qwen4-35b-a3b:\S+)') {
            $tag = $Matches[1]
            if ($tag -ne $liveTag) {
                Write-Output "Removing non-live Ollama tag: $tag"
                & ollama rm $tag 2>$null | Out-Null
                if ($LASTEXITCODE -eq 0) { $removedTags += $tag }
            }
        }
    }
    $ollamaAfter = (& ollama list 2>$null) -split "`r?`n" | Select-Object -Skip 1
    foreach ($line in $ollamaAfter) {
        if ($line -match '^(qwen4-35b-a3b:\S+)') { $afterTags += $Matches[1] }
    }
    $ErrorActionPreference = $prevEap
} else {
    $afterTags += $liveTag
}
$fitOk = (Test-Path -LiteralPath $fitShard1) -and ((Get-Item -LiteralPath $fitShard1).Length -gt 10GB) -and (Test-Path -LiteralPath $fitShard2)

$freedGb = [math]::Round($freedBytes / 1GB, 2)
Write-Output ("CLEANUP_RESULT freed_gb={0} removed_tags={1} remaining_qwen4_tags={2} qwen4_fit_ok={3}" -f $freedGb, ($removedTags -join ','), ($afterTags -join ','), $fitOk)

# Call the ServerPC qwen4-35b-a3b:iq4xs model. This script does not start Ollama.
# A reuse exit 0 with stdout is the answer. A miss is recorded, then the script POSTs.
# Supports host auto-detection (127.0.0.1 on ServerPC, 192.168.137.1 on LAN), -Files for zero-cloud-token local file reading, and up to 3 concurrent slots.
param(
    [string]$Prompt,
    [string]$SystemPrompt = '',
    [string[]]$Files = @(),
    [string]$FilesJson = '',
    [string]$SearchDir = '',
    [string]$Pattern = '',
    [switch]$GitDiff,
    [string]$RepoDir = '.',
    [switch]$Staged,
    [string]$Command = '',
    [string]$Cwd = '.',
    [switch]$StdinJson,
    [switch]$Doctor,
    [switch]$Offline
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$utf8 = New-Object System.Text.UTF8Encoding $false
[Console]::OutputEncoding = $utf8
$OutputEncoding = $utf8

if ($Doctor) {
    $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
    $nodeExe = if ($nodeCmd) { $nodeCmd.Source } else { Join-Path $env:USERPROFILE '.grok\tools\node-v22.22.0-win-x64\node.exe' }
    $docArgs = @((Join-Path $PSScriptRoot 'scripts\doctor.mjs'))
    if ($Offline) { $docArgs += '--offline' }
    & $nodeExe @docArgs
    exit $LASTEXITCODE
}

$UserConfig = $null
$UserConfigPath = Join-Path $PSScriptRoot 'config.json'
if (Test-Path -LiteralPath $UserConfigPath) {
    try { $UserConfig = Get-Content -LiteralPath $UserConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json } catch { $UserConfig = $null }
}
$JStackLocalConfig = $null
$JStackLocalConfigPath = Join-Path (Split-Path $PSScriptRoot -Parent) 'jstack.local.json'
if (Test-Path -LiteralPath $JStackLocalConfigPath) {
    try { $JStackLocalConfig = Get-Content -LiteralPath $JStackLocalConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json } catch { $JStackLocalConfig = $null }
}

$Port = if ($UserConfig -and $UserConfig.ollamaPort) { [int]$UserConfig.ollamaPort } else { 11434 }
$Model = if ($env:LOCAL_AIDE_MODEL) { $env:LOCAL_AIDE_MODEL } elseif ($UserConfig -and $UserConfig.model) { [string]$UserConfig.model } else { 'qwen4-35b-a3b:iq4xs' }
$ConnectMs = 1000
$MaxSlots = 4

function Get-CircuitBreakerReason {
    if ($env:LOCAL_AIDE_IGNORE_CIRCUIT -eq '1') { return $null }
    if ($env:LOCAL_AIDE_FORCE_CIRCUIT -eq '1') { return 'circuit-breaker open (forced test)' }
    $cbFile = if ($env:LOCAL_AIDE_CIRCUIT_FILE) { $env:LOCAL_AIDE_CIRCUIT_FILE } else { Join-Path (Join-Path $PSScriptRoot 'state') 'circuit-breaker.json' }
    if (-not (Test-Path -LiteralPath $cbFile)) { return $null }
    try {
        $cb = Get-Content -LiteralPath $cbFile -Raw -Encoding UTF8 | ConvertFrom-Json
        $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        $remMs = [long]$cb.openUntilMs - $nowMs
        if ($remMs -gt 0) {
            $remSec = [Math]::Max(1, [int][Math]::Ceiling($remMs / 1000.0))
            return "circuit-breaker open (${remSec}s remaining: $($cb.lastError))"
        }
    } catch {}
    return $null
}

function Fail([int]$Code, [string]$Message) {
    [Console]::Error.WriteLine("local-aide: $Message")
    exit $Code
}

function Test-CanceledMessage([string]$Message) {
    if ([string]::IsNullOrWhiteSpace($Message)) { return $false }
    return $Message -match 'A task was canceled|The operation was canceled|The request was canceled|TaskCanceledException|reuse lookup'
}

function Test-TcpPort([string]$TargetHost, [int]$TargetPort, [int]$TimeoutMs) {
    $tcp = New-Object System.Net.Sockets.TcpClient
    try {
        $wait = $tcp.BeginConnect($TargetHost, $TargetPort, $null, $null)
        if (-not $wait.AsyncWaitHandle.WaitOne($TimeoutMs, $false)) { return $false }
        try {
            $tcp.EndConnect($wait)
            return $true
        } catch {
            return $false
        }
    } catch {
        return $false
    } finally {
        $tcp.Close()
    }
}

function Test-QuietHours {
    if ($env:LOCAL_AIDE_IGNORE_QUIET -eq '1') { return $false }
    if ($env:LOCAL_AIDE_FORCE_QUIET -eq '1') { return $true }
    try {
        $now = [TimeZoneInfo]::ConvertTime([DateTimeOffset]::UtcNow, [TimeZoneInfo]::FindSystemTimeZoneById('China Standard Time'))
        $hm = $now.Hour * 100 + $now.Minute
        return ($hm -ge 30 -and $hm -lt 600)
    } catch { return $false }
}

function Sync-ActiveModelFromStatus($Ts) {
    if (-not $Ts) { return }
    try {
        $digest = if ($Ts.ContainsKey('activeModelDigest') -and $Ts['activeModelDigest']) { ([string]$Ts['activeModelDigest']).Trim() } else { '' }
        $ver = if ($Ts.ContainsKey('activeVersion') -and $Ts['activeVersion']) { ([string]$Ts['activeVersion']).Trim() } else { 'base' }
        if ([string]::IsNullOrWhiteSpace($digest)) { return }
        $stateDir = Join-Path $PSScriptRoot 'state'
        $amPath = Join-Path $stateDir 'active-model.json'
        $curDigest = ''
        if (Test-Path -LiteralPath $amPath) {
            try {
                $cur = $serializer.DeserializeObject((Get-Content -LiteralPath $amPath -Raw -Encoding UTF8))
                if ($cur -and $cur.ContainsKey('digest')) { $curDigest = ([string]$cur['digest']).Trim() }
            } catch { }
        }
        if ($curDigest -ne $digest) {
            if (-not (Test-Path -LiteralPath $stateDir)) { New-Item -ItemType Directory -Path $stateDir -Force | Out-Null }
            $payload = $serializer.Serialize(@{ model = $Model; version = $ver; digest = $digest; syncedUtc = [DateTimeOffset]::UtcNow.ToString('o') })
            [System.IO.File]::WriteAllText($amPath, $payload, (New-Object System.Text.UTF8Encoding($false)))
            $cDir = Join-Path $stateDir 'cache'
            if (Test-Path -LiteralPath $cDir) {
                Get-ChildItem -LiteralPath $cDir -File -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
            }
        }
    } catch { }
}

function Get-TrainingActiveReason {
    if ($env:LOCAL_AIDE_FORCE_TRAINING -eq '1') { return 'LoRA training is active (forced_test)' }
    if ($env:LOCAL_AIDE_IGNORE_TRAINING -eq '1') { return $null }
    try {
        $contFile = 'A:\qwen4-lora\state\continuous-mode.json'
        if (Test-Path -LiteralPath $contFile) {
            $cm = $serializer.DeserializeObject((Get-Content -LiteralPath $contFile -Raw -Encoding UTF8))
            if ($cm -and $cm.ContainsKey('continuousEnabled') -and [bool]$cm['continuousEnabled']) {
                return 'LoRA continuous training is currently armed on ServerPC'
            }
        }
    } catch { }
    try {
        $localStatus = 'A:\qwen4-lora\state\training-status.json'
        if (Test-Path -LiteralPath $localStatus) {
            $ts = $serializer.DeserializeObject((Get-Content -LiteralPath $localStatus -Raw -Encoding UTF8))
            Sync-ActiveModelFromStatus $ts
            if ($ts -and $ts.ContainsKey('continuousEnabled') -and [bool]$ts['continuousEnabled']) {
                return 'LoRA continuous training is currently armed on ServerPC'
            }
            if ($ts -and $ts.ContainsKey('state')) {
                $st = ([string]$ts['state']).Trim().ToLowerInvariant()
                $tpid = if ($ts.ContainsKey('pid') -and $ts['pid']) { [int]$ts['pid'] } else { 0 }
                if (($st -eq 'running' -or $st -eq 'evaluating') -and $tpid -gt 0 -and (Get-Process -Id $tpid -ErrorAction SilentlyContinue)) {
                    $stage = if ($ts.ContainsKey('stage') -and $ts['stage']) { ": $($ts['stage'])" } else { '' }
                    return "LoRA training is currently active on ServerPC ($st$stage)"
                }
            }
            return $null
        }
    } catch { }
    $probeHosts = @()
    if ($HostAddr -ne 'offline') { $probeHosts += $HostAddr }
    $candList = @('192.168.137.1', '192.168.1.29')
    if ($UserConfig -and $UserConfig.hosts) {
        foreach ($uh in $UserConfig.hosts) { if ($uh -and $uh -ne '127.0.0.1' -and $candList -notcontains $uh) { $candList += [string]$uh } }
    }
    if ($JStackLocalConfig -and $JStackLocalConfig.localAide -and $JStackLocalConfig.localAide.tailscaleHost) {
        $tsHost = [string]$JStackLocalConfig.localAide.tailscaleHost
        if ($tsHost -and $candList -notcontains $tsHost) { $candList += $tsHost }
    }
    foreach ($candHost in $candList) {
        if ($probeHosts -notcontains $candHost) { $probeHosts += $candHost }
    }
    foreach ($ph in $probeHosts) {
        try {
            $req = [System.Net.HttpWebRequest]::Create("http://${ph}:${TelemetryPort}/stats")
            $req.Method = 'GET'
            $req.Timeout = 450
            $req.ReadWriteTimeout = 450
            $req.Proxy = $null
            $req.KeepAlive = $false
            $resp = $req.GetResponse()
            $sr = New-Object System.IO.StreamReader($resp.GetResponseStream(), [Text.Encoding]::UTF8)
            try { $body = $sr.ReadToEnd() } finally { $sr.Close(); $resp.Close() }
            $snap = $serializer.DeserializeObject($body)
            if ($snap -and $snap.ContainsKey('trainingStatus') -and $snap['trainingStatus']) {
                $ts = $snap['trainingStatus']
                Sync-ActiveModelFromStatus $ts
                $contArmed = ($ts.ContainsKey('continuousEnabled') -and [bool]$ts['continuousEnabled'])
                $st = if ($ts.ContainsKey('state') -and $ts['state']) { ([string]$ts['state']).Trim().ToLowerInvariant() } else { 'idle' }
                if ($contArmed -or $st -eq 'running' -or $st -eq 'evaluating') {
                    $stage = if ($ts.ContainsKey('stage') -and $ts['stage']) { ": $($ts['stage'])" } else { '' }
                    return "LoRA training is currently active on ServerPC ($st$stage)"
                }
            }
            break
        } catch { }
    }
    return $null
}

$cbReason = Get-CircuitBreakerReason
if ($cbReason) {
    Fail 1 $cbReason
}

$LanHosts = @()
if ($UserConfig -and $UserConfig.hosts) {
    foreach ($h in $UserConfig.hosts) {
        $hs = ([string]$h).Trim()
        if ($hs -and ($LanHosts -notcontains $hs)) { $LanHosts += $hs }
    }
}
foreach ($h in @('127.0.0.1', '192.168.137.1', '192.168.1.29')) {
    if ($LanHosts -notcontains $h) { $LanHosts += $h }
}

$HostAddr = 'offline'
$IsLocalHost = $false
$RemoteBearerToken = ''
if ($env:LOCAL_AIDE_FORCE_REMOTE -ne '1') {
    foreach ($cand in $LanHosts) {
        $tmo = if ($cand -eq '127.0.0.1') { 300 } else { $ConnectMs }
        if (Test-TcpPort $cand $Port $tmo) {
            $HostAddr = $cand
            if ($cand -eq '127.0.0.1') { $IsLocalHost = $true }
            break
        }
    }
}
if ($HostAddr -eq 'offline') {
    $remUrl = if ($env:LOCAL_AIDE_URL) { $env:LOCAL_AIDE_URL.Trim().TrimEnd('/') } elseif ($UserConfig -and $UserConfig.remoteUrl) { ([string]$UserConfig.remoteUrl).Trim().TrimEnd('/') } else { '' }
    $remTok = if ($env:LOCAL_AIDE_TOKEN) { $env:LOCAL_AIDE_TOKEN.Trim() } elseif ($UserConfig -and $UserConfig.remoteToken) { ([string]$UserConfig.remoteToken).Trim() } else { '' }
    if ($remUrl -match '^https?://') {
        $HostAddr = ([Uri]$remUrl).Host
        $Url = "$remUrl/api/chat"
        $RemoteBearerToken = $remTok
    } else {
        $Url = "http://offline:${Port}/api/chat"
    }
} else {
    $Url = "http://${HostAddr}:${Port}/api/chat"
}
$TelemetryPort = 11435
$JobId = [Guid]::NewGuid().ToString('N').Substring(0, 12)
$JobStartUtc = [DateTimeOffset]::UtcNow

Add-Type -AssemblyName System.Web.Extensions
$serializer = New-Object System.Web.Script.Serialization.JavaScriptSerializer
$serializer.MaxJsonLength = [int]::MaxValue

if ($StdinJson) {
    $rawStdin = [Console]::In.ReadToEnd()
    if (-not [string]::IsNullOrWhiteSpace($rawStdin)) {
        $inObj = $serializer.DeserializeObject($rawStdin)
        if ($inObj) {
            if ($inObj.ContainsKey('prompt') -and $null -ne $inObj['prompt']) { $Prompt = [string]$inObj['prompt'] }
            if ($inObj.ContainsKey('systemPrompt') -and $null -ne $inObj['systemPrompt']) { $SystemPrompt = [string]$inObj['systemPrompt'] }
            if ($inObj.ContainsKey('files') -and $inObj['files']) { $Files = @($inObj['files'] | ForEach-Object { [string]$_ }) }
            if ($inObj.ContainsKey('searchDir') -and $null -ne $inObj['searchDir']) { $SearchDir = [string]$inObj['searchDir'] }
            if ($inObj.ContainsKey('pattern') -and $null -ne $inObj['pattern']) { $Pattern = [string]$inObj['pattern'] }
            if ($inObj.ContainsKey('gitDiff') -and $inObj['gitDiff']) { $GitDiff = [switch]$true }
            if ($inObj.ContainsKey('repoDir') -and $null -ne $inObj['repoDir']) { $RepoDir = [string]$inObj['repoDir'] }
            if ($inObj.ContainsKey('staged') -and $inObj['staged']) { $Staged = [switch]$true }
            if ($inObj.ContainsKey('command') -and $null -ne $inObj['command']) { $Command = [string]$inObj['command'] }
            if ($inObj.ContainsKey('cwd') -and $null -ne $inObj['cwd']) { $Cwd = [string]$inObj['cwd'] }
        }
    }
} elseif ([string]::IsNullOrWhiteSpace($Prompt) -and -not $GitDiff -and [string]::IsNullOrWhiteSpace($Command) -and [string]::IsNullOrWhiteSpace($SearchDir) -and (-not $Files -or $Files.Count -eq 0)) {
    if ([Console]::IsInputRedirected) {
        $Prompt = [Console]::In.ReadToEnd()
    }
}
$ModeTag = 'prompt'
if (-not [string]::IsNullOrWhiteSpace($SearchDir) -and -not [string]::IsNullOrWhiteSpace($Pattern)) {
    $ModeTag = 'search'
    $rgCmd = Get-Command rg -ErrorAction SilentlyContinue
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        if ($rgCmd) {
            $searchOut = (& rg -n --max-count 50 --no-heading $Pattern $SearchDir 2>&1 | Out-String)
        } else {
            try {
                $searchOut = (Get-ChildItem -Path $SearchDir -Recurse -File -ErrorAction SilentlyContinue | Select-String -Pattern $Pattern -ErrorAction Stop | Select-Object -First 100 | ForEach-Object { "$($_.Path):$($_.LineNumber):$($_.Line)" }) -join "`n"
            } catch {
                $searchOut = (Get-ChildItem -Path $SearchDir -Recurse -File -ErrorAction SilentlyContinue | Select-String -SimpleMatch -Pattern $Pattern -ErrorAction SilentlyContinue | Select-Object -First 100 | ForEach-Object { "$($_.Path):$($_.LineNumber):$($_.Line)" }) -join "`n"
            }
        }
    } finally {
        $ErrorActionPreference = $prevEap
    }
    if ([string]::IsNullOrWhiteSpace($searchOut)) { $searchOut = '(no matches)' }
    if ($searchOut.Length -gt 24000) { $searchOut = $searchOut.Substring(0, 24000) + "`n...(truncated)" }
    $Prompt = "$Prompt`n`n=== SEARCH ($Pattern in $SearchDir) ===`n$searchOut"
} elseif ($GitDiff) {
    $ModeTag = 'diff'
    $diffArgs = @('-C', $RepoDir, 'diff')
    if ($Staged) { $diffArgs += '--staged' }
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $diffOut = (& git @diffArgs 2>&1 | Out-String)
    } finally {
        $ErrorActionPreference = $prevEap
    }
    if ([string]::IsNullOrWhiteSpace($diffOut)) { $diffOut = '(empty diff)' }
    if ($diffOut.Length -gt 24000) { $diffOut = $diffOut.Substring(0, 24000) + "`n...(truncated)" }
    if ([string]::IsNullOrWhiteSpace($Prompt)) { $Prompt = 'Summarize and review this git diff concisely.' }
    $Prompt = "$Prompt`n`n=== GIT DIFF ===`n$diffOut"
} elseif (-not [string]::IsNullOrWhiteSpace($Command)) {
    $ModeTag = 'triage'
    Push-Location $Cwd
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $cmdCode = 0
    try {
        $global:LASTEXITCODE = 0
        $cmdOut = (Invoke-Expression $Command 2>&1 | Out-String)
        if (-not $?) { $cmdCode = 1 } elseif ($null -ne $global:LASTEXITCODE -and $global:LASTEXITCODE -ne 0) { $cmdCode = $global:LASTEXITCODE }
    } catch {
        $cmdOut = ($_ | Out-String)
        $cmdCode = 1
    } finally {
        $ErrorActionPreference = $prevEap
        Pop-Location
    }
    if ($cmdOut.Length -gt 24000) { $cmdOut = $cmdOut.Substring(0, 24000) + "`n...(truncated)" }
    if ([string]::IsNullOrWhiteSpace($Prompt)) { $Prompt = "Triage this command output (exit code $cmdCode) concisely." }
    $Prompt = "$Prompt`n`n=== COMMAND ($Command, exit=$cmdCode) ===`n$cmdOut"
}

if (-not [string]::IsNullOrWhiteSpace($FilesJson)) {
    $parsedFiles = $serializer.DeserializeObject($FilesJson)
    if ($parsedFiles) {
        $Files = @($parsedFiles | ForEach-Object { [string]$_ })
    }
} elseif ($Files.Count -eq 1 -and $Files[0] -match ',' -and -not (Test-Path -LiteralPath $Files[0])) {
    $Files = @($Files[0] -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
}
if ($Files -and $Files.Count -gt 0) {
    $ModeTag = 'files'
    $fileBlocks = New-Object System.Collections.Generic.List[string]
    foreach ($f in $Files) {
        if ([string]::IsNullOrWhiteSpace($f)) { continue }
        if (-not (Test-Path -LiteralPath $f)) {
            Fail 2 "file not found: $f"
        }
        $content = Get-Content -LiteralPath $f -Raw -Encoding UTF8
        $fileBlocks.Add("=== FILE: $f ===`n$content")
    }
    if ($fileBlocks.Count -gt 0) {
        $joinedFiles = ($fileBlocks -join "`n`n")
        if ($joinedFiles.Length -gt 120000) {
            $joinedFiles = $joinedFiles.Substring(0, 120000) + "`n...(truncated at 120KB to keep ServerPC latency bounded)"
        }
        if ([string]::IsNullOrWhiteSpace($Prompt)) {
            $Prompt = $joinedFiles
        } else {
            $Prompt = "$Prompt`n`n$joinedFiles"
        }
    }
}
if ([string]::IsNullOrWhiteSpace($Prompt)) {
    Fail 2 'empty prompt'
}

$bytes = [Text.Encoding]::UTF8.GetByteCount($Prompt)
$httpSeconds = [int][Math]::Ceiling($bytes / 1000.0) + 90
# Keep bounded below Antigravity's 180s MCP deadline so orphaned requests never clog Ollama GPU slots.
if ($httpSeconds -lt 120) { $httpSeconds = 120 }
if ($httpSeconds -gt 145) { $httpSeconds = 145 }

function Write-ReuseMiss([string]$Reason) {
    try {
        $dir = Join-Path $PSScriptRoot 'state'
        if (-not (Test-Path -LiteralPath $dir)) {
            New-Item -ItemType Directory -Path $dir | Out-Null
        }
        $now = [TimeZoneInfo]::ConvertTime([DateTimeOffset]::UtcNow, [TimeZoneInfo]::FindSystemTimeZoneById('China Standard Time'))
        $line = $now.ToString('yyyy-MM-dd HH:mm:ss zzz') + ' miss ' + $Reason
        Add-Content -Path (Join-Path $dir 'reuse-miss.log') -Value $line -Encoding utf8
    } catch { }
}

function Get-ReuseResult([string]$Text) {
    if (-not [string]::IsNullOrWhiteSpace($SystemPrompt)) { return $null }
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    if ($IsLocalHost -and (Test-Path -LiteralPath 'C:\Users\Jaydon\ollama-pool\plugin\reuse.mjs')) {
        $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
        $nodeExe = if ($nodeCmd) { $nodeCmd.Source } else { Join-Path $env:USERPROFILE '.grok\tools\node-v22.22.0-win-x64\node.exe' }
        if (-not (Test-Path -LiteralPath $nodeExe)) { return $null }
        $psi.FileName = $nodeExe
        $psi.Arguments = 'C:\Users\Jaydon\ollama-pool\plugin\reuse.mjs'
    } else {
        return $null
    }
    $psi.RedirectStandardInput = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $proc = New-Object System.Diagnostics.Process
    $proc.StartInfo = $psi
    try {
        if (-not $proc.Start()) { Write-ReuseMiss 'ssh-start'; return $null }
        $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
        $stderrTask = $proc.StandardError.ReadToEndAsync()
        $proc.StandardInput.Write($Text)
        $proc.StandardInput.Close()
        if (-not $proc.WaitForExit(8000)) {
            try { $proc.Kill() } catch { }
            Write-ReuseMiss 'ssh-timeout'
            return $null
        }
        $saved = ''
        try { $saved = $stdoutTask.Result } catch { Write-ReuseMiss 'canceled-read'; return $null }
        try { [void]$stderrTask.Result } catch { }
        try { $proc.WaitForExit() } catch { Write-ReuseMiss 'ssh-exit'; return $null }
        if ($proc.ExitCode -ne 0) { Write-ReuseMiss ('exit-' + $proc.ExitCode); return $null }
        $saved = ([string]$saved).Trim()
        if ([string]::IsNullOrWhiteSpace($saved)) { Write-ReuseMiss 'empty'; return $null }
        if (Test-CanceledMessage $saved) { Write-ReuseMiss 'canceled-text'; return $null }
        return $saved
    } catch {
        try { if (-not $proc.HasExited) { $proc.Kill() } } catch { }
        Write-ReuseMiss 'ssh-error'
        return $null
    }
}

function Get-TaskSummary([string]$RawPrompt, [string]$Mode) {
    $first = ($RawPrompt -split "`r?`n" | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | Select-Object -First 1)
    if ([string]::IsNullOrWhiteSpace($first)) { $first = "$Mode task" }
    $clean = ($first -replace '\s+', ' ').Trim()
    if ($clean.Length -gt 90) { $clean = $clean.Substring(0, 87) + '...' }
    return $clean
}

function Get-PlainEnglishSummary([string]$RawPrompt, [string]$Mode, [string]$Fallback) {
    try {
        $snippet = if ($RawPrompt.Length -gt 450) { $RawPrompt.Substring(0, 450) } else { $RawPrompt }
        $sumPayload = $serializer.Serialize(@{
            model    = $Model
            messages = @(@{
                role    = 'user'
                content = "In 5-10 words of plain English (past tense, e.g. 'Summarized serial driver reliability fixes'), state what this task did. Output ONLY that one short phrase.`n`nMode: $Mode`nPrompt: $snippet"
            })
            stream   = $false
            think    = $false
            options  = @{ temperature = 0; num_predict = 28 }
        })
        $r = Invoke-Completion $sumPayload 2500
        if ($r.Ok -and -not [string]::IsNullOrWhiteSpace($r.Body)) {
            $p = $serializer.DeserializeObject([string]$r.Body)
            if ($p -and $p.ContainsKey('message') -and $p['message'] -and $p['message']['content']) {
                $line = ([string]$p['message']['content'] -replace '\s+', ' ').Trim().Trim('"')
                if (-not [string]::IsNullOrWhiteSpace($line)) {
                    if ($line.Length -gt 90) { $line = $line.Substring(0, 87) + '...' }
                    return $line
                }
            }
        }
    } catch { }
    return $Fallback
}

function Send-TelemetryEvent([string]$PathSuffix, [hashtable]$Obj) {
    try {
        if ($HostAddr -eq 'offline') { return }
        $uri = "http://${HostAddr}:${TelemetryPort}${PathSuffix}"
        $req = [System.Net.HttpWebRequest]::Create($uri)
        $req.Method = 'POST'
        $req.ContentType = 'application/json; charset=utf-8'
        $req.Timeout = 1500
        $req.ReadWriteTimeout = 1500
        $req.Proxy = $null
        $req.KeepAlive = $false
        $req.ServicePoint.Expect100Continue = $false
        $bodyBytes = [Text.Encoding]::UTF8.GetBytes($serializer.Serialize($Obj))
        $req.ContentLength = $bodyBytes.Length
        $s = $req.GetRequestStream()
        try { $s.Write($bodyBytes, 0, $bodyBytes.Length) } finally { $s.Close() }
        $resp = $req.GetResponse()
        $resp.Close()
    } catch { }
}

function Write-TelemetryRecord([hashtable]$Rec) {
    try {
        $dir = Join-Path $PSScriptRoot 'state'
        if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
        $line = $serializer.Serialize($Rec)
        Add-Content -Path (Join-Path $dir 'telemetry.jsonl') -Value $line -Encoding utf8
    } catch { }
    Send-TelemetryEvent '/ingest/finish' $Rec
}

function Write-UsageLog([string]$Mode, [int]$PromptBytes, [int]$ReplyBytes) {
    try {
        $dir = Join-Path $PSScriptRoot 'state'
        if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
        $now = [TimeZoneInfo]::ConvertTime([DateTimeOffset]::UtcNow, [TimeZoneInfo]::FindSystemTimeZoneById('China Standard Time'))
        $line = "$($now.ToString('yyyy-MM-dd HH:mm:ss zzz'))`t$env:COMPUTERNAME`t$HostAddr`t$Mode`t$PromptBytes`t$ReplyBytes"
        Add-Content -Path (Join-Path $dir 'usage.log') -Value $line -Encoding utf8
        if ($env:LOCAL_AIDE_BACKGROUND -ne '1') {
            Set-Content -Path (Join-Path $dir 'last-call.txt') -Value $now.ToString('o') -Encoding utf8 -NoNewline
            Set-Content -Path (Join-Path $dir 'last-llm-call.txt') -Value $now.ToString('o') -Encoding utf8 -NoNewline
        }
    } catch { }
}

function Redact-TrainingText([string]$Text) {
    if ([string]::IsNullOrEmpty($Text)) { return '' }
    $s = $Text
    # 1. PEM private keys (multiline)
    $s = [regex]::Replace($s, '(?s)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?-----END [A-Z0-9 ]*PRIVATE KEY-----', '[REDACTED_PRIVATE_KEY]')
    # 2. DB connection strings with credentials
    $s = [regex]::Replace($s, '(?i)\b(postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|mssql|sqlserver)://[^\s"''<>]+:[^\s"''<>@]+@[^\s"''<>]+', '$1://[REDACTED_DB_URI]')
    # 3. Anthropic sk-ant- keys
    $s = [regex]::Replace($s, 'sk-ant-[A-Za-z0-9_-]{16,}', '[REDACTED_ANTHROPIC_KEY]')
    # 4. OpenAI / generic sk- keys
    $s = [regex]::Replace($s, 'sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}', '[REDACTED_API_KEY]')
    # 5. Google AIza keys
    $s = [regex]::Replace($s, 'AIza[0-9A-Za-z_-]{30,}', '[REDACTED_GOOGLE_KEY]')
    # 6. GitHub PATs (ghp_, etc.)
    $s = [regex]::Replace($s, '(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}', '[REDACTED_GITHUB_TOKEN]')
    # 7. AWS Access Key IDs (AKIA/ASIA)
    $s = [regex]::Replace($s, '\b(?:AKIA|ASIA)[0-9A-Z]{16}\b', '[REDACTED_AWS_KEY]')
    # 8. JWTs
    $s = [regex]::Replace($s, '\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b', '[REDACTED_JWT]')
    # 9. Bearer tokens
    $s = [regex]::Replace($s, '(?i)\bBearer\s+[A-Za-z0-9._~+/=-]{12,}', 'Bearer [REDACTED_TOKEN]')
    # 10. password= / secret= assignments
    $s = [regex]::Replace($s, '(?i)\b(password|passwd|pwd|secret|api_key|apikey|access_token)\s*([:=])\s*("[^"\r\n]*"|''[^''\r\n]*''|[^\s,;&"''\r\n]+)', '$1$2[REDACTED_SECRET]')
    return $s
}

function Write-TrainingSample([string]$Mode, [string]$SysPrompt, [string]$UsrPrompt, [string]$RespText, [double]$TpsVal) {
    if ($env:LOCAL_AIDE_BACKGROUND -eq '1') { return }
    try {
        $dir = Join-Path $PSScriptRoot 'state'
        if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
        $sample = @{
            ts           = [DateTimeOffset]::UtcNow.ToString('o')
            mode         = $Mode
            systemPrompt = (Redact-TrainingText $SysPrompt)
            prompt       = (Redact-TrainingText $UsrPrompt)
            response     = (Redact-TrainingText $RespText)
            tokensPerSec = $TpsVal
        }
        $line = $serializer.Serialize($sample)
        $inboxPath = Join-Path $dir 'training-inbox.jsonl'
        [System.IO.File]::AppendAllText($inboxPath, $line + "`n", $utf8)
        if (-not $IsLocalHost) {
            Send-TelemetryEvent '/ingest/sample' $sample
        }
    } catch { }
}

function Get-ActiveModelGeneration {
    $amPath = Join-Path (Join-Path $PSScriptRoot 'state') 'active-model.json'
    if (Test-Path -LiteralPath $amPath) {
        try {
            $am = $serializer.DeserializeObject((Get-Content -LiteralPath $amPath -Raw -Encoding UTF8))
            $ver = if ($am -and $am.ContainsKey('version') -and $am['version']) { [string]$am['version'] } else { 'base' }
            $dig = if ($am -and $am.ContainsKey('digest') -and $am['digest']) { ([string]$am['digest']) -replace '^sha256:', '' } else { '' }
            if ($dig.Length -gt 12) { $dig = $dig.Substring(0, 12) }
            if (-not [string]::IsNullOrWhiteSpace($dig)) { return "${ver}@${dig}" }
            return $ver
        } catch { }
    }
    return 'base'
}

function Get-PromptHash([string]$Mdl, [string]$Sys, [string]$Usr) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $modelGen = Get-ActiveModelGeneration
        $raw = [Text.Encoding]::UTF8.GetBytes("v3|$($Mdl.Length):$Mdl@$modelGen|$($Sys.Length):$Sys|$($Usr.Length):$Usr")
        $hashBytes = $sha.ComputeHash($raw)
        return ([BitConverter]::ToString($hashBytes) -replace '-', '').ToLowerInvariant()
    } finally {
        $sha.Dispose()
    }
}

if (Test-QuietHours) {
    Fail 1 'disabled during quiet hours (00:30-06:00 Asia/Shanghai) — proceed directly on cloud model'
}
$trainReason = Get-TrainingActiveReason
if ($trainReason) {
    Fail 1 "disabled: $trainReason — proceed directly on cloud model"
}

$cacheDir = Join-Path (Join-Path $PSScriptRoot 'state') 'cache'
$cacheHash = Get-PromptHash $Model $SystemPrompt $Prompt
$cacheFile = Join-Path $cacheDir "$cacheHash.txt"
$cacheMetaFile = Join-Path $cacheDir "$cacheHash.meta.json"
if (Test-Path -LiteralPath $cacheFile) {
    $rawCache = Get-Content -LiteralPath $cacheFile -Raw -Encoding UTF8 -ErrorAction SilentlyContinue
    if ($null -ne $rawCache) {
        $cachedText = $rawCache.TrimEnd()
        if (-not [string]::IsNullOrWhiteSpace($cachedText)) {
            $replyBytes = [Text.Encoding]::UTF8.GetByteCount($cachedText)
            $durMs = [int][Math]::Max(1, ([DateTimeOffset]::UtcNow - $JobStartUtc).TotalMilliseconds)
            $pTok = 0
            $cTok = 0
            $cachedSummary = Get-TaskSummary $Prompt $ModeTag
            if (Test-Path -LiteralPath $cacheMetaFile) {
                try {
                    $meta = $serializer.DeserializeObject((Get-Content -LiteralPath $cacheMetaFile -Raw -Encoding UTF8))
                    if ($meta) {
                        if ($meta.ContainsKey('promptTokens')) { $pTok = [int]$meta['promptTokens'] }
                        if ($meta.ContainsKey('completionTokens')) { $cTok = [int]$meta['completionTokens'] }
                        if ($meta.ContainsKey('summary') -and -not [string]::IsNullOrWhiteSpace([string]$meta['summary'])) { $cachedSummary = [string]$meta['summary'] }
                    }
                } catch { }
            }
            Write-UsageLog "cache-hit:$ModeTag" $bytes $replyBytes
            Write-TelemetryRecord @{
                ts               = [DateTimeOffset]::UtcNow.ToString('o')
                jobId            = $JobId
                sourceHost       = $env:COMPUTERNAME
                targetHost       = $HostAddr
                model            = $Model
                mode             = $ModeTag
                summary          = $cachedSummary
                promptTokens     = $pTok
                completionTokens = $cTok
                tokensPerSec     = 0.0
                durationMs       = $durMs
                cacheHit         = $true
                status           = 'done'
            }
            [Console]::Out.WriteLine($cachedText)
            exit 0
        }
    }
}

if ($HostAddr -eq 'offline') {
    Fail 1 "127.0.0.1:${Port}, 192.168.137.1:${Port}, and 192.168.1.29:${Port} closed or unreachable"
}

$reused = Get-ReuseResult $Prompt
if (-not [string]::IsNullOrWhiteSpace($reused)) {
    $replyBytes = [Text.Encoding]::UTF8.GetByteCount($reused)
    Write-UsageLog "reuse:$ModeTag" $bytes $replyBytes
    [Console]::Out.WriteLine($reused)
    exit 0
}

$messages = @()
if (-not [string]::IsNullOrWhiteSpace($SystemPrompt)) {
    $messages += @{ role = 'system'; content = $SystemPrompt }
}
$messages += @{ role = 'user'; content = $Prompt }
$payload = @{
    model    = $Model
    messages = $messages
    stream   = $true
    think    = $false
    options  = @{ temperature = 0; num_predict = 4096 }
}
$json = $serializer.Serialize($payload)

function Acquire-Slot {
    $slotDir = Join-Path (Join-Path $PSScriptRoot 'state') 'slots'
    if (-not (Test-Path -LiteralPath $slotDir)) {
        New-Item -ItemType Directory -Path $slotDir -Force | Out-Null
    }
    $deadline = [DateTime]::UtcNow.AddMinutes(10)
    while ([DateTime]::UtcNow -lt $deadline) {
        foreach ($idx in 1..$MaxSlots) {
            $slotPath = Join-Path $slotDir "slot-$idx.lock"
            if (Test-Path -LiteralPath $slotPath) {
                try {
                    $item = Get-Item -LiteralPath $slotPath -ErrorAction Stop
                    $age = ([DateTime]::UtcNow - $item.LastWriteTimeUtc).TotalMinutes
                    $stale = $age -gt 95
                    if (-not $stale) {
                        $owner = (Get-Content -LiteralPath $slotPath -Raw -ErrorAction SilentlyContinue)
                        if ($owner -match "^$([regex]::Escape($env:COMPUTERNAME)):(\d+)") {
                            $ownerPid = [int]$Matches[1]
                            if (-not (Get-Process -Id $ownerPid -ErrorAction SilentlyContinue)) { $stale = $true }
                        }
                    }
                    if ($stale) { Remove-Item -LiteralPath $slotPath -Force -ErrorAction SilentlyContinue }
                } catch { }
            }
            try {
                $fs = [System.IO.File]::Open($slotPath, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
                $info = [Text.Encoding]::UTF8.GetBytes("$env:COMPUTERNAME`:$PID`n")
                $fs.Write($info, 0, $info.Length)
                $fs.Close()
                return $slotPath
            } catch [System.IO.IOException] {
                # Slot in use
            }
        }
        Start-Sleep -Milliseconds 500
    }
    return $null
}

function Release-Slot([string]$SlotPath) {
    if (-not [string]::IsNullOrWhiteSpace($SlotPath)) {
        Remove-Item -LiteralPath $SlotPath -Force -ErrorAction SilentlyContinue
    }
}

function Invoke-Completion([string]$BodyJson, [int]$TimeoutMs) {
    $request = [System.Net.HttpWebRequest]::Create($Url)
    $request.Method = 'POST'
    $request.ContentType = 'application/json; charset=utf-8'
    $request.Accept = 'application/json'
    if ($RemoteBearerToken) { $request.Headers.Add('Authorization', "Bearer $RemoteBearerToken") }
    $request.Timeout = $TimeoutMs
    $request.ReadWriteTimeout = [Math]::Min($TimeoutMs, 60000)
    $request.Proxy = $null
    $request.KeepAlive = $false
    $request.ServicePoint.Expect100Continue = $false
    $payloadBytes = [Text.Encoding]::UTF8.GetBytes($BodyJson)
    $request.ContentLength = $payloadBytes.Length
    try {
        $requestStream = $request.GetRequestStream()
        try {
            $requestStream.Write($payloadBytes, 0, $payloadBytes.Length)
        } finally {
            $requestStream.Close()
        }
        $response = $request.GetResponse()
    } catch {
        $ex = $_.Exception
        while ($ex.InnerException -and $ex -isnot [System.Net.WebException]) {
            $ex = $ex.InnerException
        }
        $httpResponse = $null
        if ($ex -is [System.Net.WebException]) { $httpResponse = $ex.Response }
        $errBody = ''
        $status = 0
        if ($httpResponse) {
            $status = [int]$httpResponse.StatusCode
            $reader = New-Object System.IO.StreamReader($httpResponse.GetResponseStream())
            try { $errBody = $reader.ReadToEnd() } finally { $reader.Close(); $httpResponse.Close() }
        } else {
            $errBody = [string]$ex.Message
        }
        return @{ Ok = $false; Status = $status; Body = $errBody }
    }
    $okReader = New-Object System.IO.StreamReader($response.GetResponseStream(), [Text.Encoding]::UTF8)
    try {
        $okBody = $okReader.ReadToEnd()
    } finally {
        $okReader.Close()
        $response.Close()
    }
    return @{ Ok = $true; Status = 200; Body = $okBody }
}

function Invoke-StreamingCompletion([string]$BodyJson, [int]$TimeoutMs) {
    $request = [System.Net.HttpWebRequest]::Create($Url)
    $request.Method = 'POST'
    $request.ContentType = 'application/json; charset=utf-8'
    $request.Accept = 'application/x-ndjson'
    if ($RemoteBearerToken) { $request.Headers.Add('Authorization', "Bearer $RemoteBearerToken") }
    $request.Timeout = $TimeoutMs
    $request.ReadWriteTimeout = [Math]::Min($TimeoutMs, 60000)
    $request.Proxy = $null
    $request.KeepAlive = $false
    $request.ServicePoint.Expect100Continue = $false
    $payloadBytes = [Text.Encoding]::UTF8.GetBytes($BodyJson)
    $request.ContentLength = $payloadBytes.Length
    try {
        $requestStream = $request.GetRequestStream()
        try { $requestStream.Write($payloadBytes, 0, $payloadBytes.Length) } finally { $requestStream.Close() }
        $response = $request.GetResponse()
    } catch {
        $ex = $_.Exception
        while ($ex.InnerException -and $ex -isnot [System.Net.WebException]) { $ex = $ex.InnerException }
        $httpResponse = $null
        if ($ex -is [System.Net.WebException]) { $httpResponse = $ex.Response }
        $errBody = ''
        $status = 0
        if ($httpResponse) {
            $status = [int]$httpResponse.StatusCode
            $reader = New-Object System.IO.StreamReader($httpResponse.GetResponseStream())
            try { $errBody = $reader.ReadToEnd() } finally { $reader.Close(); $httpResponse.Close() }
        } else {
            $errBody = [string]$ex.Message
        }
        return @{ Ok = $false; Status = $status; Body = $errBody }
    }

    $sb = New-Object System.Text.StringBuilder
    $evalCount = 0
    $evalDuration = 0.0
    $promptEvalCount = 0
    $tokChunks = 0
    $streamSw = [Diagnostics.Stopwatch]::StartNew()
    $firstTokMs = -1L
    $lastTickMs = 0L
    $prevTickChunks = 0
    $reader = New-Object System.IO.StreamReader($response.GetResponseStream(), [Text.Encoding]::UTF8)
    try {
        while ($null -ne ($line = $reader.ReadLine())) {
            if ([string]::IsNullOrWhiteSpace($line)) { continue }
            $chunk = $null
            try { $chunk = $serializer.DeserializeObject($line) } catch { continue }
            if (-not $chunk) { continue }
            if ($chunk.ContainsKey('message') -and $chunk['message']) {
                $msgObj = $chunk['message']
                $hasTok = $false
                if ($msgObj.ContainsKey('content') -and $msgObj['content']) {
                    [void]$sb.Append([string]$msgObj['content'])
                    $hasTok = $true
                } elseif ($msgObj.ContainsKey('thinking') -and $msgObj['thinking']) {
                    $hasTok = $true
                }
                if ($hasTok) {
                    if ($firstTokMs -lt 0) {
                        $firstTokMs = $streamSw.ElapsedMilliseconds
                        $lastTickMs = $firstTokMs
                    }
                    $tokChunks++
                }
            }
            $nowMs = $streamSw.ElapsedMilliseconds
            if ($firstTokMs -ge 0 -and ($nowMs - $lastTickMs) -ge 500 -and $tokChunks -gt $prevTickChunks) {
                $dtSec = ($nowMs - $lastTickMs) / 1000.0
                $deltaChunks = $tokChunks - $prevTickChunks
                $liveTps = if ($deltaChunks -ge 3 -and $dtSec -ge 0.25) {
                    [Math]::Round($deltaChunks / $dtSec, 1)
                } else {
                    [Math]::Round($tokChunks / [Math]::Max(0.1, ($nowMs - $firstTokMs) / 1000.0), 1)
                }
                $lastTickMs = $nowMs
                $prevTickChunks = $tokChunks
                Send-TelemetryEvent '/ingest/tick' @{
                    jobId        = $JobId
                    slot         = $slotNum
                    sourceHost   = $env:COMPUTERNAME
                    mode         = $ModeTag
                    summary      = $taskSummary
                    tokensPerSec = $liveTps
                }
            }
            if ($chunk.ContainsKey('done') -and $chunk['done'] -eq $true) {
                if ($chunk.ContainsKey('eval_count') -and $chunk['eval_count']) { $evalCount = [int]$chunk['eval_count'] }
                if ($chunk.ContainsKey('eval_duration') -and $chunk['eval_duration']) { $evalDuration = [double]$chunk['eval_duration'] }
                if ($chunk.ContainsKey('prompt_eval_count') -and $chunk['prompt_eval_count']) { $promptEvalCount = [int]$chunk['prompt_eval_count'] }
            }
        }
    } finally {
        $reader.Close()
        $response.Close()
    }
    $assembled = $serializer.Serialize(@{
        message           = @{ role = 'assistant'; content = $sb.ToString() }
        eval_count        = $evalCount
        eval_duration     = $evalDuration
        prompt_eval_count = $promptEvalCount
    })
    return @{ Ok = $true; Status = 200; Body = $assembled }
}

$slotPath = Acquire-Slot
if (-not $slotPath) {
    Fail 1 'all 3 local-aide slots busy (timeout)'
}
$slotNum = 0
if ($slotPath -match 'slot-(\d+)\.lock$') { $slotNum = [int]$Matches[1] }
$taskSummary = Get-TaskSummary $Prompt $ModeTag
Send-TelemetryEvent '/ingest/start' @{
    ts         = [DateTimeOffset]::UtcNow.ToString('o')
    jobId      = $JobId
    slot       = $slotNum
    sourceHost = $env:COMPUTERNAME
    targetHost = $HostAddr
    model      = $Model
    mode       = $ModeTag
    summary    = $taskSummary
    status     = 'running'
}
$genSw = [Diagnostics.Stopwatch]::StartNew()
try {
    $timeoutMs = $httpSeconds * 1000
    $result = $null
    foreach ($attempt in 1..3) {
        $result = Invoke-StreamingCompletion $json $timeoutMs
        if ($result.Ok -and -not (Test-CanceledMessage ([string]$result.Body))) { break }
        if ($result.Status -ge 400 -and $result.Status -lt 500) { break }
    }
} finally {
    $genSw.Stop()
    Release-Slot $slotPath
}
if (-not $result.Ok) {
    Write-TelemetryRecord @{
        ts               = [DateTimeOffset]::UtcNow.ToString('o')
        jobId            = $JobId
        slot             = $slotNum
        sourceHost       = $env:COMPUTERNAME
        targetHost       = $HostAddr
        model            = $Model
        mode             = $ModeTag
        summary          = $taskSummary
        promptTokens     = 0
        completionTokens = 0
        tokensPerSec     = 0.0
        durationMs       = [int]$genSw.ElapsedMilliseconds
        cacheHit         = $false
        status           = 'error'
    }
    if (Test-CanceledMessage ([string]$result.Body)) {
        Fail 1 'model request did not finish'
    }
    if ($result.Status -gt 0) {
        $snippet = [string]$result.Body
        if ($snippet.Length -gt 300) { $snippet = $snippet.Substring(0, 300) }
        Fail 1 "HTTP $($result.Status) $snippet"
    }
    $detail = [string]$result.Body
    if ([string]::IsNullOrWhiteSpace($detail)) { $detail = 'model request failed' }
    Fail 1 $detail
}

$body = [string]$result.Body
$parsed = $serializer.DeserializeObject($body)
$message = $null
if ($parsed -and $parsed.ContainsKey('message') -and $parsed['message']) {
    $message = $parsed['message']
} elseif ($parsed -and $parsed.ContainsKey('choices') -and $parsed['choices'] -and $parsed['choices'].Count -ge 1) {
    $message = $parsed['choices'][0]['message']
}
if (-not $message) {
    Fail 1 'response had no message'
}
$reply = $message['content']
if ($reply -is [System.Collections.IEnumerable] -and $reply -isnot [string]) {
    $parts = New-Object System.Collections.Generic.List[string]
    foreach ($part in $reply) {
        if ($part -is [string]) {
            $parts.Add($part)
        } elseif ($part -and $part['text']) {
            $parts.Add([string]$part['text'])
        }
    }
    $text = ($parts -join '').Trim()
} else {
    $text = ([string]$reply).Trim()
}
if ([string]::IsNullOrWhiteSpace($text)) {
    $keys = @()
    if ($message) {
        foreach ($key in @($message.Keys)) { $keys += [string]$key }
    }
    Fail 1 ("empty completion; message keys: " + ($keys -join ', '))
}
if (Test-CanceledMessage $text) {
    Fail 1 'model request did not finish'
}
$replyBytes = [Text.Encoding]::UTF8.GetByteCount($text)
$pTok = if ($parsed.ContainsKey('prompt_eval_count') -and $parsed['prompt_eval_count']) { [int]$parsed['prompt_eval_count'] } else { 0 }
$cTok = if ($parsed.ContainsKey('eval_count') -and $parsed['eval_count']) { [int]$parsed['eval_count'] } else { 0 }
$tps = 0.0
if ($parsed.ContainsKey('eval_duration') -and [double]$parsed['eval_duration'] -gt 0 -and $cTok -gt 0) {
    $tps = [Math]::Round($cTok / ([double]$parsed['eval_duration'] / 1000000000.0), 2)
} elseif ($genSw.Elapsed.TotalSeconds -gt 0.05 -and $cTok -gt 0) {
    $tps = [Math]::Round($cTok / $genSw.Elapsed.TotalSeconds, 2)
}
$plainSummary = Get-PlainEnglishSummary $Prompt $ModeTag $taskSummary
if ($env:LOCAL_AIDE_TEST -ne '1') {
    try {
        if (-not (Test-Path -LiteralPath $cacheDir)) { New-Item -ItemType Directory -Path $cacheDir -Force | Out-Null }
        [System.IO.File]::WriteAllText($cacheFile, $text, $utf8)
        $metaJson = $serializer.Serialize(@{ promptTokens = $pTok; completionTokens = $cTok; summary = $plainSummary })
        [System.IO.File]::WriteAllText($cacheMetaFile, $metaJson, $utf8)
    } catch { }
}
Write-UsageLog $ModeTag $bytes $replyBytes
Write-TelemetryRecord @{
    ts               = [DateTimeOffset]::UtcNow.ToString('o')
    jobId            = $JobId
    slot             = $slotNum
    sourceHost       = $env:COMPUTERNAME
    targetHost       = $HostAddr
    model            = $Model
    mode             = $ModeTag
    summary          = $plainSummary
    promptTokens     = $pTok
    completionTokens = $cTok
    tokensPerSec     = $tps
    durationMs       = [int]$genSw.ElapsedMilliseconds
    cacheHit         = $false
    status           = 'done'
}
Write-TrainingSample $ModeTag $SystemPrompt $Prompt $text $tps
[Console]::Out.WriteLine($text)
exit 0

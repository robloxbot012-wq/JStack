# Keeps the ServerPC aide busy with text chores. Does not start Ollama.
# Tails the Grok daemon log in chunks and drains inbox\*.txt.
# One in-flight aide process per chat, 5 overall. Rewrites state\activity.json
# every loop for the pool TUI. Pauses 00:30-06:00 Asia/Shanghai.
# A file named STOP in this folder ends the loop.

$ErrorActionPreference = 'Stop'
$Root = $PSScriptRoot
$Aide = Join-Path $Root 'local-aide.ps1'
$Log = Join-Path $env:USERPROFILE '.grok\agent-host-daemon\daemon.log'
$TranscriptRoot = Join-Path $env:USERPROFILE '.grok\agent-host-daemon\projects'
$Inbox = Join-Path $Root 'inbox'
$OutDir = Join-Path $Root 'out'
$StateDir = Join-Path $Root 'state'
$OffsetFile = Join-Path $StateDir 'daemon.offset'
$StatusFile = Join-Path $StateDir 'status.txt'
$ActivityFile = Join-Path $StateDir 'activity.json'
$StopFile = Join-Path $Root 'STOP'
$TitleHelper = Join-Path $Root 'chat-title.ps1'
$Cap = 3
$PerChat = 1
$ChunkBytes = 7000
$ReadAhead = 40

foreach ($dir in @($Inbox, $OutDir, $StateDir)) {
    if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir | Out-Null }
}

$created = $false
$mutex = New-Object System.Threading.Mutex($true, 'LocalAideBusyWork', [ref]$created)
if (-not $created) { exit 0 }

$script:Utf8 = New-Object System.Text.UTF8Encoding $false
$script:titles = @{}
$script:titleHelperLoaded = $false
$script:inflight = New-Object System.Collections.Generic.List[object]
$script:heldLog = New-Object System.Collections.Generic.List[object]
$script:heldInbox = New-Object System.Collections.Generic.List[object]
$script:seq = 0

function In-QuietHours {
    $now = [TimeZoneInfo]::ConvertTimeBySystemTimeZoneId([DateTimeOffset]::UtcNow, 'China Standard Time')
    $minutes = $now.Hour * 60 + $now.Minute
    if (($minutes -ge (0 * 60 + 30)) -and ($minutes -lt (6 * 60))) { return $true }
    # Also pause when LoRA training is active on ServerPC
    $trainRoot = if ($env:LOCAL_AIDE_TRAINING_DIR) { $env:LOCAL_AIDE_TRAINING_DIR } else { 'A:\qwen4-lora' }
    $contFile = Join-Path $trainRoot 'state\continuous-mode.json'
    if (Test-Path -LiteralPath $contFile) {
        try {
            $cm = Get-Content -LiteralPath $contFile -Raw | ConvertFrom-Json
            if ($cm.continuousEnabled -eq $true) { return $true }
        } catch {}
    }
    $tsFile = Join-Path $trainRoot 'state\training-status.json'
    if (Test-Path -LiteralPath $tsFile) {
        try {
            $ts = Get-Content -LiteralPath $tsFile -Raw | ConvertFrom-Json
            if ($ts.continuousEnabled -eq $true) { return $true }
            $st = ([string]$ts.state).Trim().ToLowerInvariant()
            if (($st -eq 'running' -or $st -eq 'evaluating') -and $ts.pid) {
                $p = Get-Process -Id ([int]$ts.pid) -ErrorAction SilentlyContinue
                if ($null -ne $p) { return $true }
            }
        } catch {}
    }
    return $false
}

function Redact([string]$Text) {
    $Text = [regex]::Replace($Text, '(?i)(api[_-]?key|token|password|secret|authorization)\s*[:=]\s*\S+', '$1=[redacted]')
    $Text = [regex]::Replace($Text, 'sk-[A-Za-z0-9]{8,}', '[redacted]')
    $Text = [regex]::Replace($Text, 'Bearer\s+\S+', 'Bearer [redacted]')
    return $Text
}

function Read-Offset {
    if (-not (Test-Path $OffsetFile)) { return [int64]0 }
    $raw = (Get-Content -Path $OffsetFile -Raw).Trim()
    $n = [int64]0
    if ([int64]::TryParse($raw, [ref]$n)) { return $n }
    return [int64]0
}

function Save-Offset([int64]$Value) {
    Set-Content -Path $OffsetFile -Value $Value -Encoding ascii
}

function Read-LogChunk([ref]$Offset) {
    if (-not (Test-Path $Log)) { return $null }
    $fs = [System.IO.File]::Open($Log, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
    try {
        if ($Offset.Value -gt $fs.Length) { $Offset.Value = 0 }
        $available = $fs.Length - $Offset.Value
        if ($available -lt 800) { return $null }
        $want = [Math]::Min($ChunkBytes, [int]$available)
        $buf = New-Object byte[] $want
        $fs.Position = $Offset.Value
        $n = $fs.Read($buf, 0, $want)
        if ($n -le 0) { return $null }
        $cut = $n
        $more = $fs.Length -gt ($Offset.Value + $n)
        if ($more) {
            for ($i = $n - 1; $i -ge 200; $i--) {
                if ($buf[$i] -eq 10) { $cut = $i + 1; break }
            }
        }
        $text = [System.Text.Encoding]::UTF8.GetString($buf, 0, $cut)
        $start = $Offset.Value
        $Offset.Value = $Offset.Value + $cut
        return @{ Kind = 'log'; Start = $start; Text = $text }
    } finally {
        $fs.Dispose()
    }
}

function Take-Inbox {
    $file = Get-ChildItem -Path $Inbox -Filter *.txt -File -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime |
        Select-Object -First 1
    if (-not $file) { return $null }
    $text = [System.IO.File]::ReadAllText($file.FullName)
    if ([string]::IsNullOrWhiteSpace($text)) {
        Remove-Item -Path $file.FullName -Force
        return $null
    }
    $dest = Join-Path $StateDir ('inbox-' + $file.Name)
    Move-Item -Path $file.FullName -Destination $dest -Force
    return @{ Kind = 'inbox'; Name = $file.BaseName; Text = $text }
}

function ConvertTo-JsonText([string]$Text) {
    if ($null -eq $Text) { return '' }
    $sb = New-Object System.Text.StringBuilder
    foreach ($ch in $Text.ToCharArray()) {
        $code = [int]$ch
        if ($ch -eq '"') { [void]$sb.Append('\"') }
        elseif ($ch -eq '\') { [void]$sb.Append('\\') }
        elseif ($code -lt 32) { [void]$sb.Append(' ') }
        else { [void]$sb.Append($ch) }
    }
    return $sb.ToString()
}

function One-Line([string]$Text, [int]$Max) {
    if ($null -eq $Text) { return '' }
    $Text = ($Text -replace '\s+', ' ').Trim()
    if ($Text.Length -gt $Max) { return $Text.Substring(0, $Max).TrimEnd() }
    return $Text
}

function Get-ChunkChatId([string]$Text) {
    $rx = [regex]'conversationId"?:\s*"([0-9a-fA-F-]{36})"'
    $counts = @{}
    $order = New-Object System.Collections.Generic.List[string]
    foreach ($m in $rx.Matches($Text)) {
        $id = $m.Groups[1].Value.ToLowerInvariant()
        if (-not $counts.ContainsKey($id)) {
            $counts[$id] = 0
            $order.Add($id)
        }
        $counts[$id]++
    }
    if ($order.Count -eq 0) { return 'daemon' }
    $best = $order[0]
    $bestN = [int]$counts[$best]
    foreach ($id in $order) {
        $n = [int]$counts[$id]
        if ($n -gt $bestN) {
            $best = $id
            $bestN = $n
        }
    }
    return $best
}

function Get-TranscriptTitle([string]$ChatId) {
    $wild = Join-Path $TranscriptRoot ('*\agent-transcripts\' + $ChatId + '\' + $ChatId + '.jsonl')
    $file = Get-ChildItem -Path $wild -File -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $file) { return '' }
    $reader = $null
    try {
        $reader = New-Object System.IO.StreamReader($file.FullName, $script:Utf8, $true)
        while ($null -ne ($line = $reader.ReadLine())) {
            $start = $line.IndexOf('<user_query>')
            if ($start -lt 0) { continue }
            $end = $line.IndexOf('</user_query>', $start)
            if ($end -lt 0) { continue }
            $inner = $line.Substring($start + 12, $end - ($start + 12))
            $inner = [regex]::Replace($inner, '<timestamp>.*?</timestamp>', '')
            $inner = $inner -replace '</?user_query>', ''
            $inner = $inner -replace '\\n', ' '
            $inner = $inner -replace '\\r', ' '
            $inner = One-Line $inner 60
            if (-not [string]::IsNullOrWhiteSpace($inner)) { return $inner }
        }
    } catch {
        return ''
    } finally {
        if ($reader) { $reader.Dispose() }
    }
    return ''
}

function Get-ChatTitleCached([string]$ChatId) {
    if ($script:titles.ContainsKey($ChatId)) { return [string]$script:titles[$ChatId] }
    $title = ''
    if (Test-Path -LiteralPath $TitleHelper) {
        if (-not $script:titleHelperLoaded) {
            try { . $TitleHelper } catch { }
            $script:titleHelperLoaded = $true
        }
        if (Get-Command Get-ChatTitle -ErrorAction SilentlyContinue) {
            try { $title = [string](Get-ChatTitle $ChatId) } catch { $title = '' }
        }
    }
    $title = One-Line $title 60
    if ([string]::IsNullOrWhiteSpace($title)) { $title = Get-TranscriptTitle $ChatId }
    if ([string]::IsNullOrWhiteSpace($title)) { $title = $ChatId }
    $script:titles[$ChatId] = $title
    return $title
}

function Resolve-ItemChat($Item) {
    if ($Item.Kind -eq 'inbox') {
        $Item.ChatId = [string]$Item.Name
        $Item.Chat = One-Line $Item.Name 60
        $Item.Doing = 'inbox'
        $Item.Summary = One-Line ('Running inbox file ' + $Item.Chat) 180
        return
    }
    $id = Get-ChunkChatId $Item.Text
    if ($id -eq 'daemon') {
        $Item.ChatId = 'daemon'
        $Item.Chat = 'daemon log'
    } else {
        $Item.ChatId = $id
        $Item.Chat = Get-ChatTitleCached $id
    }
    $Item.Doing = 'summarize'
    $Item.Summary = One-Line ('Summarizing a log chunk for ' + $Item.Chat) 180
}

function New-Prompt($Item) {
    if ($Item.Kind -eq 'inbox') { return (Redact $Item.Text) }
    $body = Redact $Item.Text
    $chat = $Item.Chat
    $id = $Item.ChatId
    return "Summarize this daemon log chunk in at most 8 lines for chat `"$chat`" ($id). Keep times and error text. Skip routine info.`r`n`r`n$body"
}

function Start-Aide($Item, [string]$OutPath) {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = 'powershell.exe'
    $psi.Arguments = '-NoProfile -ExecutionPolicy Bypass -File "' + $Aide + '"'
    $psi.UseShellExecute = $false
    $psi.EnvironmentVariables['LOCAL_AIDE_BACKGROUND'] = '1'
    $psi.RedirectStandardInput = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $proc = New-Object System.Diagnostics.Process
    $proc.StartInfo = $psi
    [void]$proc.Start()
    $outTask = $proc.StandardOutput.ReadToEndAsync()
    $errTask = $proc.StandardError.ReadToEndAsync()
    $proc.StandardInput.Write((New-Prompt $Item))
    $proc.StandardInput.Close()
    return @{
        Proc    = $proc
        OutTask = $outTask
        ErrTask = $errTask
        OutPath = $OutPath
        Kind    = $Item.Kind
        Doing   = $Item.Doing
        ChatId  = $Item.ChatId
        Chat    = $Item.Chat
        Summary = $Item.Summary
    }
}

function Test-ChatBusy([string]$ChatId) {
    $n = 0
    foreach ($job in $script:inflight) {
        if ($job.ChatId -eq $ChatId) { $n++ }
    }
    return $n -ge $PerChat
}

function Start-TrackedAide($Item) {
    if ($script:inflight.Count -ge $Cap) { return $false }
    if (Test-ChatBusy $Item.ChatId) { return $false }
    $script:seq++
    $name = if ($Item.Kind -eq 'inbox') { 'inbox-' + $Item.Name + '.txt' } else { 'daemon-{0:d6}.txt' -f $script:seq }
    $script:inflight.Add((Start-Aide $Item (Join-Path $OutDir $name)))
    return $true
}

function Try-StartHeld($Queue) {
    for ($i = 0; $i -lt $Queue.Count; $i++) {
        $item = $Queue[$i]
        if (Test-ChatBusy $item.ChatId) { continue }
        if (Start-TrackedAide $item) {
            $Queue.RemoveAt($i)
            return $true
        }
        return $false
    }
    return $false
}

function Complete-Finished {
    $still = New-Object System.Collections.Generic.List[object]
    foreach ($job in $script:inflight) {
        if (-not $job.Proc.HasExited) {
            $still.Add($job)
            continue
        }
        $stdout = ''
        $stderr = ''
        try { $stdout = $job.OutTask.Result } catch { $stderr = $_.Exception.Message }
        try { if ($job.ErrTask.Result) { $stderr = ($stderr + $job.ErrTask.Result) } } catch { }
        $exit = $job.Proc.ExitCode
        $body = if ($exit -eq 0) { $stdout.Trim() } else { ('exit ' + $exit + "`r`n" + $stderr.Trim()) }
        Set-Content -Path $job.OutPath -Value $body -Encoding utf8
        Set-Content -Path (Join-Path $OutDir 'latest.txt') -Value $body -Encoding utf8
    }
    $script:inflight = $still
}

function Write-Activity {
    $lines = New-Object System.Collections.Generic.List[string]
    $seen = @{}
    foreach ($job in $script:inflight) {
        if ($lines.Count -ge $Cap) { break }
        if ([string]::IsNullOrWhiteSpace($job.ChatId)) { continue }
        if ($seen.ContainsKey($job.ChatId)) { continue }
        $seen[$job.ChatId] = $true
        $lines.Add(
            '    {"doing": "' + (ConvertTo-JsonText $job.Doing) +
            '", "chatId": "' + (ConvertTo-JsonText $job.ChatId) +
            '", "chat": "' + (ConvertTo-JsonText $job.Chat) +
            '", "summary": "' + (ConvertTo-JsonText $job.Summary) + '"}'
        )
    }
    $jobsJson = '[]'
    if ($lines.Count -gt 0) {
        $jobsJson = "[`r`n" + ($lines -join ",`r`n") + "`r`n  ]"
    }
    $text = "{`r`n  `"cap`": $Cap,`r`n  `"perChat`": $PerChat,`r`n  `"jobs`": $jobsJson`r`n}`r`n"
    $tmp = $ActivityFile + '.tmp'
    [System.IO.File]::WriteAllText($tmp, $text, $script:Utf8)
    if ([System.IO.File]::Exists($ActivityFile)) {
        try {
            [System.IO.File]::Replace($tmp, $ActivityFile, $null)
        } catch {
            [System.IO.File]::WriteAllText($ActivityFile, $text, $script:Utf8)
            Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
        }
    } else {
        [System.IO.File]::Move($tmp, $ActivityFile)
    }
}

function Fill-Slots([ref]$Offset) {
    $pulled = 0
    $logOpen = $true
    while ($script:inflight.Count -lt $Cap) {
        if (Try-StartHeld $script:heldLog) { continue }
        if (-not $logOpen) { break }
        if ($pulled -ge $ReadAhead) { break }
        $chunk = Read-LogChunk $Offset
        if (-not $chunk) { $logOpen = $false; break }
        Save-Offset $Offset.Value
        $pulled++
        Resolve-ItemChat $chunk
        if ((Test-ChatBusy $chunk.ChatId) -or -not (Start-TrackedAide $chunk)) {
            $script:heldLog.Add($chunk)
        }
    }
    if ($script:inflight.Count -ge $Cap) { return }
    if ($logOpen) { return }
    while ($script:inflight.Count -lt $Cap) {
        if (Try-StartHeld $script:heldInbox) { continue }
        $item = Take-Inbox
        if (-not $item) { break }
        Resolve-ItemChat $item
        if ((Test-ChatBusy $item.ChatId) -or -not (Start-TrackedAide $item)) {
            $script:heldInbox.Add($item)
        }
    }
}

$offset = Read-Offset
try {
    while (-not (Test-Path $StopFile)) {
        Complete-Finished
        if (In-QuietHours) {
            Write-Activity
            Set-Content -Path $StatusFile -Value ('paused quiet-hours offset=' + $offset + ' running=' + $script:inflight.Count) -Encoding ascii
            Start-Sleep -Seconds 30
            continue
        }
        Fill-Slots ([ref]$offset)
        Write-Activity
        $line = 'running=' + $script:inflight.Count + ' held=' + $script:heldLog.Count + ' offset=' + $offset + ' seq=' + $script:seq
        Set-Content -Path $StatusFile -Value $line -Encoding ascii
        if ($script:inflight.Count -eq 0) { Start-Sleep -Seconds 2 } else { Start-Sleep -Milliseconds 400 }
    }
} finally {
    if ($mutex) {
        try { [void]$mutex.ReleaseMutex() } catch { }
    }
}

# Dot-source defines Get-ChatTitle. No process starts and nothing is written.

function Get-ChatTitle([string]$ConversationId) {
    $titleCache = Get-Variable -Name ChatTitleCache -Scope Script -ErrorAction SilentlyContinue
    if ($null -eq $titleCache) {
        $script:ChatTitleCache = @{}
    }
    $pathCache = Get-Variable -Name ChatTranscriptPath -Scope Script -ErrorAction SilentlyContinue
    if ($null -eq $pathCache) {
        $script:ChatTranscriptPath = @{}
    }

    $id = ''
    if ($null -ne $ConversationId) {
        $id = $ConversationId.Trim()
    }
    if ($script:ChatTitleCache.ContainsKey($id)) {
        return [string]$script:ChatTitleCache[$id]
    }

    $title = Resolve-ChatTitleUncached $id
    if ($null -ne $title) {
        $script:ChatTitleCache[$id] = $title
        return [string]$title
    }
    return (Get-ChatTitleLabel $id)
}

function Get-ChatTitleLabel([string]$Id) {
    $prefix = $Id
    if ($prefix.Length -gt 8) {
        $prefix = $prefix.Substring(0, 8)
    }
    return ($prefix + '...')
}

function Resolve-ChatTitleUncached([string]$Id) {
    $path = Find-ChatTranscript $Id
    if ([string]::IsNullOrEmpty($path)) {
        return (Get-ChatTitleLabel $Id)
    }
    try {
        $query = Read-FirstUserQuery $path
    } catch {
        return $null
    }
    return (Format-ChatTitle $query $Id)
}

function Find-ChatTranscript([string]$Id) {
    if ($script:ChatTranscriptPath.ContainsKey($Id)) {
        return $script:ChatTranscriptPath[$Id]
    }

    $found = $null
    $unsafe = [string]::IsNullOrWhiteSpace($Id) -or $Id -eq '.' -or $Id -eq '..'
    if (-not $unsafe) {
        $bad = $Id.IndexOfAny([char[]]@('\', '/', ':', '*', '?', '"', '<', '>', '|'))
        $unsafe = $bad -ge 0
    }
    if (-not $unsafe) {
        $projectDirs = @(
            (Join-Path $env:USERPROFILE '.grok\agent-host-daemon\projects'),
            (Join-Path $env:USERPROFILE '.cursor\projects')
        )
        foreach ($projects in $projectDirs) {
            if (-not (Test-Path -LiteralPath $projects)) { continue }
            $roots = @(Get-ChildItem -Path $projects -Directory -ErrorAction SilentlyContinue)
            foreach ($root in $roots) {
                $transcripts = Join-Path $root.FullName 'agent-transcripts'
                if (-not (Test-Path -LiteralPath $transcripts)) {
                    continue
                }
                $hits = @(Get-ChildItem -Path $transcripts -Directory -Filter $Id -ErrorAction SilentlyContinue)
                foreach ($hit in $hits) {
                    $file = Join-Path $hit.FullName ($Id + '.jsonl')
                    if (Test-Path -LiteralPath $file) {
                        $found = $file
                        break
                    }
                }
                if ($null -ne $found) { break }
            }
            if ($null -ne $found) { break }
        }
    }

    $script:ChatTranscriptPath[$Id] = $found
    return $found
}

function Read-FirstUserQuery([string]$Path) {
    $stream = [System.IO.File]::Open(
        $Path,
        [System.IO.FileMode]::Open,
        [System.IO.FileAccess]::Read,
        [System.IO.FileShare]::ReadWrite)
    $reader = $null
    try {
        $utf8 = New-Object System.Text.UTF8Encoding $false
        $reader = New-Object System.IO.StreamReader($stream, $utf8, $true)
        while ($null -ne ($line = $reader.ReadLine())) {
            if ([string]::IsNullOrWhiteSpace($line)) {
                continue
            }
            try {
                $record = $line | ConvertFrom-Json
            } catch {
                continue
            }
            if ($null -eq $record) {
                continue
            }
            $role = ''
            if ($record.PSObject.Properties.Name -contains 'role') {
                $role = [string]$record.role
            }
            if ($role -ne 'user') {
                continue
            }
            $raw = Get-RecordText $record
            $match = [regex]::Match($raw, '(?s)<user_query>(.*?)</user_query>')
            if ($match.Success) {
                return [string]$match.Groups[1].Value
            }
            return $null
        }
    } finally {
        if ($null -ne $reader) {
            $reader.Dispose()
        } else {
            $stream.Dispose()
        }
    }
    return $null
}

function Get-RecordText($Record) {
    $content = $null
    if ($Record.PSObject.Properties.Name -contains 'message' -and $null -ne $Record.message) {
        if ($Record.message.PSObject.Properties.Name -contains 'content') {
            $content = $Record.message.content
        }
    }
    if ($content -is [string]) {
        return [string]$content
    }
    $pieces = New-Object System.Collections.Generic.List[string]
    foreach ($part in @($content)) {
        if ($null -eq $part) {
            continue
        }
        if ($part -is [string]) {
            $pieces.Add($part)
            continue
        }
        $names = @($part.PSObject.Properties.Name)
        if ($names -contains 'text' -and $part.text) {
            $pieces.Add([string]$part.text)
        }
    }
    if ($pieces.Count -eq 0) {
        return ''
    }
    return [string]::Join("`n", $pieces.ToArray())
}

function Format-ChatTitle([string]$Text, [string]$Id) {
    if ([string]::IsNullOrWhiteSpace($Text)) {
        return (Get-ChatTitleLabel $Id)
    }
    $flat = [regex]::Replace($Text, '\s+', ' ').Trim()
    $flat = [regex]::Replace($flat, '(?i)(api[_-]?key|token|password|secret|authorization)\s*[:=]\s*\S+', '$1=[redacted]')
    $flat = [regex]::Replace($flat, 'sk-[A-Za-z0-9]{8,}', '[redacted]')
    $flat = [regex]::Replace($flat, '(?i)\bBearer\s+\S+', 'Bearer [redacted]')
    if ([string]::IsNullOrWhiteSpace($flat)) {
        return (Get-ChatTitleLabel $Id)
    }
    if ($flat.Length -gt 80) {
        return $flat.Substring(0, 80)
    }
    return $flat
}

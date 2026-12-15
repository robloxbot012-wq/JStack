# One-command installer for local-aide (Cursor + Antigravity + LocalAideMonitor)
param(
    [string]$OllamaHost = '',
    [int]$OllamaPort = 11434,
    [int]$TelemetryPort = 11435,
    [string]$Model = '',
    [int]$MaxSlots = 3,
    [switch]$SkipMonitor,
    [switch]$NonInteractive
)

$ErrorActionPreference = 'Stop'
$src = $PSScriptRoot
$dst = Join-Path $env:USERPROFILE 'local-aide'

Write-Host "=== local-aide Installer ===" -ForegroundColor Cyan

# 1. Check Node.js
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
    throw "Node.js (v18+) is required on PATH. Install from https://nodejs.org/ and re-run."
}
$nodeExe = $nodeCmd.Source
Write-Host "Found Node.js: $nodeExe"

# 2. Configure Ollama host & model
if ([string]::IsNullOrWhiteSpace($OllamaHost)) {
    if ($NonInteractive) {
        $OllamaHost = '127.0.0.1'
    } else {
        $inputHost = Read-Host "Ollama host IP/hostname [127.0.0.1]"
        $OllamaHost = if ([string]::IsNullOrWhiteSpace($inputHost)) { '127.0.0.1' } else { $inputHost.Trim() }
    }
}

$hostsList = @($OllamaHost)
if ($OllamaHost -ne '127.0.0.1' -and $OllamaHost -ne 'localhost') {
    $hostsList = @('127.0.0.1', $OllamaHost)
}

$availableModels = @()
try {
    $tags = Invoke-RestMethod -Uri "http://${OllamaHost}:${OllamaPort}/api/tags" -TimeoutSec 3
    if ($tags -and $tags.models) {
        $availableModels = @($tags.models | ForEach-Object { [string]$_.name })
    }
} catch {
    Write-Warning "Could not reach Ollama at http://${OllamaHost}:${OllamaPort}/api/tags (continuing anyway)."
}

if ([string]::IsNullOrWhiteSpace($Model)) {
    $defaultModel = if ($availableModels.Count -gt 0) { $availableModels[0] } else { 'qwen2.5-coder:14b' }
    if ($NonInteractive) {
        $Model = $defaultModel
    } else {
        if ($availableModels.Count -gt 0) {
            Write-Host "`nInstalled Ollama models on ${OllamaHost}:" -ForegroundColor Green
            for ($i = 0; $i -lt $availableModels.Count; $i++) {
                Write-Host "  [$($i + 1)] $($availableModels[$i])"
            }
            $pick = Read-Host "Select model number or type model name [$defaultModel]"
            if ([string]::IsNullOrWhiteSpace($pick)) {
                $Model = $defaultModel
            } elseif ($pick -match '^\d+$' -and [int]$pick -ge 1 -and [int]$pick -le $availableModels.Count) {
                $Model = $availableModels[[int]$pick - 1]
            } else {
                $Model = $pick.Trim()
            }
        } else {
            $pick = Read-Host "Ollama model name [$defaultModel]"
            $Model = if ([string]::IsNullOrWhiteSpace($pick)) { $defaultModel } else { $pick.Trim() }
        }
    }
}
Write-Host "Using Ollama hosts: $($hostsList -join ', ') | Model: $Model"

# 3. Install core files & config.json
New-Item -ItemType Directory -Path "$dst\scripts", "$dst\state\cache", "$dst\state\slots", "$dst\state\optout", "$dst\state\sessions" -Force | Out-Null
Copy-Item "$src\local-aide.ps1", "$src\stats.ps1" -Destination $dst -Force
Copy-Item "$src\scripts\*.mjs" -Destination "$dst\scripts" -Force

$configObj = [ordered]@{
    ollamaHosts            = $hostsList
    ollamaPort             = $OllamaPort
    telemetryPort          = $TelemetryPort
    model                  = $Model
    maxSlots               = $MaxSlots
    readGuardMaxLines      = 150
    readGuardRangeMaxLines = 120
    quietHours             = [ordered]@{ enabled = $false; start = '00:30'; end = '06:00'; utcOffsetHours = 0 }
    swarm                  = [ordered]@{
        localAgentsFirst       = 3
        tiersBelowOrchestrator = 1
        modelLadder            = @(
            'Claude Opus 5.5 (High)',
            'Gemini 4 Carbon (High)',
            'Gemini 4 Carbon (Medium)',
            'Gemini 4 Neon (High)',
            'Gemini 4 Neon (Medium)',
            'Gemini 4 Hydrogen (High)',
            'Gemini 4 Hydrogen (Medium)',
            'Gemini 4 Hydrogen (Low)'
        )
        agent                  = [ordered]@{
            maxSteps         = 30
            maxMinutes       = 20
            commandAllowList = @('dotnet build', 'dotnet test', 'npm test', 'npm run', 'node', 'python -m pytest', 'pytest', 'git status', 'git diff')
        }
    }
}
$configObj | ConvertTo-Json -Depth 6 | Set-Content -Path (Join-Path $dst 'config.json') -Encoding UTF8

$mcpScript = Join-Path $dst 'scripts\local-aide-mcp.mjs'
$readHook = Join-Path $dst 'scripts\guard-read-hook.mjs'
$writeHook = Join-Path $dst 'scripts\guard-write-hook.mjs'
$swarmHook = Join-Path $dst 'scripts\guard-swarm-hook.mjs'
$trackHook = Join-Path $dst 'scripts\track-local-call.mjs'

function Format-Cmd([string]$Exe, [string]$Script, [string]$ExtraArgs) {
    $tail = if ([string]::IsNullOrWhiteSpace($ExtraArgs)) { '' } else { " $ExtraArgs" }
    if ($Exe -match '\s' -or $Script -match '\s') {
        return "`"`"$Exe`" `"$Script`"$tail`""
    }
    return "$Exe $Script$tail"
}

# 4. Configure Cursor if present
$cursor = Join-Path $env:USERPROFILE '.cursor'
if (Test-Path $cursor) {
    Write-Host "Configuring Cursor ($cursor)..."
    New-Item -ItemType Directory -Path "$cursor\rules", "$cursor\agents", "$cursor\skills\local-aide" -Force | Out-Null
    Copy-Item "$src\templates\local-aide.mdc" -Destination "$cursor\rules\local-aide.mdc" -Force
    Copy-Item "$src\templates\local-worker.md" -Destination "$cursor\agents\local-worker.md" -Force
    Copy-Item "$src\templates\SKILL.md" -Destination "$cursor\skills\local-aide\SKILL.md" -Force

    $cursorHooks = [ordered]@{
        version = 1
        hooks   = [ordered]@{
            beforeSubmitPrompt = @(@{ command = "`"$nodeExe`" `"$readHook`" --platform cursor --mode optout"; timeout = 3 })
            preToolUse         = @(
                @{ command = "`"$nodeExe`" `"$readHook`" --platform cursor"; matcher = '^Read$'; timeout = 5 },
                @{ command = "`"$nodeExe`" `"$writeHook`" --platform cursor"; matcher = '^Write$'; timeout = 5 },
                @{ command = "`"$nodeExe`" `"$swarmHook`" --platform cursor"; matcher = '^Task$'; timeout = 5 }
            )
            subagentStart      = @(@{ command = "`"$nodeExe`" `"$swarmHook`" --platform cursor"; timeout = 5 })
            postToolUse        = @(@{ command = "`"$nodeExe`" `"$trackHook`""; matcher = 'local_|Shell'; timeout = 3 })
        }
    }
    $cursorHooks | ConvertTo-Json -Depth 6 | Set-Content -Path "$cursor\hooks.json" -Encoding UTF8

    $cursorMcpPath = Join-Path $cursor 'mcp.json'
    $cursorMcp = if (Test-Path $cursorMcpPath) { Get-Content $cursorMcpPath -Raw | ConvertFrom-Json } else { [PSCustomObject]@{ mcpServers = [PSCustomObject]@{} } }
    if (-not $cursorMcp.mcpServers) { $cursorMcp | Add-Member -NotePropertyName mcpServers -NotePropertyValue ([PSCustomObject]@{}) -Force }
    $cursorMcp.mcpServers | Add-Member -NotePropertyName 'local-aide' -NotePropertyValue ([PSCustomObject]@{ command = $nodeExe; args = @($mcpScript) }) -Force
    $cursorMcp | ConvertTo-Json -Depth 6 | Set-Content -Path $cursorMcpPath -Encoding UTF8
}

# 5. Configure Antigravity if present
$geminiCfg = Join-Path $env:USERPROFILE '.gemini\config'
if (Test-Path $geminiCfg) {
    $pluginDir = Join-Path $geminiCfg 'plugins\local-aide'
    Write-Host "Configuring Antigravity plugin ($pluginDir)..."
    New-Item -ItemType Directory -Path "$pluginDir\rules", "$pluginDir\agents", "$pluginDir\skills\local-aide" -Force | Out-Null
    @{ name = 'local-aide'; displayName = 'Local-Aide'; version = '3.2.0'; description = 'Zero-cloud-token local Ollama routing, hooks, and swarm workers.' } | ConvertTo-Json | Set-Content "$pluginDir\plugin.json" -Encoding UTF8
    Copy-Item "$src\templates\local-aide.md" -Destination "$pluginDir\rules\local-aide.md" -Force
    Copy-Item "$src\templates\local-worker.md" -Destination "$pluginDir\agents\local-worker.md" -Force
    Copy-Item "$src\templates\SKILL.md" -Destination "$pluginDir\skills\local-aide\SKILL.md" -Force

    $agyHooks = [ordered]@{
        'local-aide-read-guard'      = @{ PreToolUse = @(@{ matcher = '^(read_file|view_file)$'; hooks = @(@{ type = 'command'; command = (Format-Cmd $nodeExe $readHook '--platform antigravity'); timeout = 5 }) }) }
        'local-aide-write-guard'     = @{ PreToolUse = @(@{ matcher = '^(write_file|edit_file|replace_file_content|multi_replace_file_content|write_to_file)$'; hooks = @(@{ type = 'command'; command = (Format-Cmd $nodeExe $writeHook '--platform antigravity'); timeout = 5 }) }) }
        'local-aide-swarm-guard'     = @{ PreToolUse = @(@{ matcher = '^swarm$'; hooks = @(@{ type = 'command'; command = (Format-Cmd $nodeExe $swarmHook ''); timeout = 5 }) }) }
        'local-aide-session-tracker' = @{ PostToolUse = @(@{ matcher = 'local_|run_command'; hooks = @(@{ type = 'command'; command = (Format-Cmd $nodeExe $trackHook ''); timeout = 3 }) }) }
    }
    $agyHooks | ConvertTo-Json -Depth 8 | Set-Content -Path "$pluginDir\hooks.json" -Encoding UTF8

    $agyMcp = [ordered]@{
        mcpServers = [ordered]@{
            'local-aide' = [ordered]@{
                command = $nodeExe
                args    = @($mcpScript)
                tools   = [ordered]@{
                    local_aide       = @{ eager = $true }
                    local_skeleton   = @{ eager = $true }
                    local_repomap    = @{ eager = $true }
                    local_search     = @{ eager = $true }
                    local_diff       = @{ eager = $true }
                    local_run_triage = @{ eager = $true }
                    local_compact      = @{ eager = $true }
                    local_swarm        = @{ eager = $true }
                    local_agent_start  = @{ eager = $true }
                    local_agent_status = @{ eager = $true }
                    local_agent_wait   = @{ eager = $true }
                }
            }
        }
    }
    $agyMcp | ConvertTo-Json -Depth 6 | Set-Content -Path "$pluginDir\mcp_config.json" -Encoding UTF8
}

# 6. Build & install native WPF LocalAideMonitor
if (-not $SkipMonitor) {
    $dotnet = Get-Command dotnet -ErrorAction SilentlyContinue
    if ($dotnet) {
        Write-Host "Building LocalAideMonitor WPF app..."
        $monDst = Join-Path $dst 'monitor'
        $distDir = Join-Path $monDst 'dist'
        New-Item -ItemType Directory -Path $distDir -Force | Out-Null
        Get-Process -Name 'LocalAideMonitor' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
        & dotnet build (Join-Path $src 'monitor\LocalAideMonitor.csproj') -c Release --nologo | Out-Null
        Copy-Item (Join-Path $src 'monitor\bin\Release\net6.0-windows\*') -Destination $distDir -Force
        Copy-Item (Join-Path $src 'monitor\register-startup.ps1') -Destination $monDst -Force
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $monDst 'register-startup.ps1')

        $exePath = Join-Path $distDir 'LocalAideMonitor.exe'
        $lnk = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Local-Aide Monitor.lnk'
        $ws = New-Object -ComObject WScript.Shell
        $sc = $ws.CreateShortcut($lnk)
        $sc.TargetPath = $exePath
        $sc.WorkingDirectory = $distDir
        $sc.Description = 'Local-Aide Monitor'
        $sc.Save()

        Start-Process -FilePath $exePath -ArgumentList '--minimized'
        Write-Host "LocalAideMonitor started in the Windows System Tray." -ForegroundColor Green
    } else {
        Write-Warning ".NET 6+ SDK not found; skipped building LocalAideMonitor WPF app. Install .NET SDK and re-run to enable the tray monitor."
    }
}

Write-Host "`nDone! Restart Cursor / Antigravity to activate local-aide." -ForegroundColor Cyan

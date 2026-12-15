<#
.SYNOPSIS
Starts the Bearer-authenticated local-aide cloud gateway (127.0.0.1:11437) and
an optional Cloudflare Quick Tunnel (cloudflared) on ServerPC so remote PCs and
Cursor Cloud Agents can reach ServerPC qwen4 over HTTPS with zero Tailscale/VPN.
#>
param(
    [string]$TunnelName = "",
    [int]$GatewayPort = 11437
)

$ErrorActionPreference = "Stop"
$RootDir = Split-Path -Parent $PSScriptRoot
$StateDir = Join-Path $RootDir "state"
New-Item -ItemType Directory -Path $StateDir -Force | Out-Null

$NodeCmd = Get-Command node -ErrorAction SilentlyContinue
$NodeExe = if ($NodeCmd) { $NodeCmd.Source } else { Join-Path $env:USERPROFILE ".grok\tools\node-v22.22.0-win-x64\node.exe" }
if (-not (Test-Path -LiteralPath $NodeExe)) { throw "node.exe not found" }

$GatewayScript = Join-Path $PSScriptRoot "cloud-gateway.mjs"
$GwLog = Join-Path $StateDir "cloud-gateway.log"
$env:LOCAL_AIDE_GATEWAY_PORT = "$GatewayPort"

# Start gateway if GatewayPort is not already listening
$listening = Get-NetTCPConnection -LocalPort $GatewayPort -State Listen -ErrorAction SilentlyContinue
if (-not $listening) {
    Start-Process -FilePath $NodeExe -ArgumentList @($GatewayScript) -WindowStyle Hidden -RedirectStandardOutput $GwLog -RedirectStandardError "$GwLog.err"
    for ($i = 0; $i -lt 20; $i++) {
        Start-Sleep -Milliseconds 250
        $listening = Get-NetTCPConnection -LocalPort $GatewayPort -State Listen -ErrorAction SilentlyContinue
        if ($listening) { break }
    }
    if (-not $listening) { throw "cloud-gateway failed to listen on 127.0.0.1:$GatewayPort (see $GwLog.err)" }
}

$TokenFile = Join-Path $StateDir "gateway-token.txt"
$Token = if (Test-Path -LiteralPath $TokenFile) { (Get-Content -LiteralPath $TokenFile -Raw).Trim() } else { "" }

$CfExe = "C:\Program Files (x86)\cloudflared\cloudflared.exe"
if (-not (Test-Path -LiteralPath $CfExe)) {
    $cfCmd = Get-Command cloudflared -ErrorAction SilentlyContinue
    if ($cfCmd) { $CfExe = $cfCmd.Source }
}

if (Test-Path -LiteralPath $CfExe) {
    $CfLog = Join-Path $StateDir "cloudflared-local-aide.log"
    if ($TunnelName) {
        Start-Process -FilePath $CfExe -ArgumentList @("tunnel", "run", $TunnelName) -WindowStyle Hidden -RedirectStandardError $CfLog
        Write-Output "Started named Cloudflare Tunnel '$TunnelName' -> http://127.0.0.1:$GatewayPort"
    } else {
        # Stop any prior cloudflared Quick Tunnel targeting this exact GatewayPort
        Get-CimInstance Win32_Process -Filter "Name='cloudflared.exe'" -ErrorAction SilentlyContinue |
            Where-Object { $_.CommandLine -like "*http://127.0.0.1:$GatewayPort*" } |
            ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
        Start-Sleep -Milliseconds 300
        $url = ""
        for ($attempt = 1; $attempt -le 3; $attempt++) {
            if (Test-Path $CfLog) { Remove-Item $CfLog -Force -ErrorAction SilentlyContinue }
            $cfProc = Start-Process -FilePath $CfExe -ArgumentList @("tunnel", "--url", "http://127.0.0.1:$GatewayPort", "--no-autoupdate") -WindowStyle Hidden -RedirectStandardError $CfLog -PassThru
            for ($i = 0; $i -lt 30; $i++) {
                Start-Sleep -Milliseconds 500
                if (Test-Path $CfLog) {
                    $txt = Get-Content $CfLog -Raw -ErrorAction SilentlyContinue
                    if ($txt -match 'https://[a-z0-9-]+\.trycloudflare\.com') {
                        $url = $Matches[0]
                        break
                    }
                }
                if ($cfProc.HasExited) { break }
            }
            if ($url) { break }
            if ($attempt -lt 3) {
                try { if (-not $cfProc.HasExited) { Stop-Process -Id $cfProc.Id -Force -ErrorAction SilentlyContinue } } catch {}
                Start-Sleep -Seconds (5 * $attempt)
            }
        }
        if ($url) {
            Set-Content -Path (Join-Path $StateDir "tunnel-url.txt") -Value $url -Encoding utf8 -NoNewline
            Write-Output "LOCAL_AIDE_URL=$url"
        } else {
            Write-Output "Tunnel starting — inspect $CfLog for URL"
        }
    }
} else {
    Write-Output "cloudflared not found; gateway running locally at http://127.0.0.1:$GatewayPort"
}
if ($Token) {
    Write-Output "LOCAL_AIDE_TOKEN=$Token"
}

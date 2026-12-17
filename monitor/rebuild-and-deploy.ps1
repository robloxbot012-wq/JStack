[CmdletBinding()]
param(
    [switch]$StageOnly,
    [switch]$SkipServerPc,
    [switch]$SyncNas,
    [string]$ServerPcSshHost = $env:LOCAL_AIDE_SERVER_SSH
)

$ErrorActionPreference = 'Stop'
$MonitorDir = $PSScriptRoot
$RepoRoot   = Split-Path -Parent $MonitorDir
$StageDir   = Join-Path $MonitorDir 'dist-stage'
$DistDir    = Join-Path $MonitorDir 'dist'
$StageExe   = Join-Path $StageDir 'LocalAideMonitor.exe'
$DistExe    = Join-Path $DistDir  'LocalAideMonitor.exe'
$StateDir   = Join-Path $RepoRoot 'state'

if (Test-Path $StageDir) {
    Remove-Item $StageDir -Recurse -Force
}

Write-Host '[1/4] Publishing LocalAideMonitor (Release, win-x64, single-file)...' -ForegroundColor Cyan
dotnet publish (Join-Path $MonitorDir 'LocalAideMonitor.csproj') -c Release -r win-x64 --self-contained true -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true -o $StageDir
if ($LASTEXITCODE -ne 0) { throw "dotnet publish failed (exit $LASTEXITCODE)" }

Write-Host '[2/4] Running --self-test on staged binary...' -ForegroundColor Cyan
$stProc = Start-Process -FilePath $StageExe -ArgumentList '--self-test' -Wait -PassThru
if ($stProc.ExitCode -ne 0) {
    $errLog = Join-Path $StateDir 'self-test-error.log'
    if (Test-Path $errLog) {
        Write-Warning (Get-Content $errLog -Raw)
    }
    throw "LocalAideMonitor --self-test failed (exit $($stProc.ExitCode))"
}

if ($StageOnly) {
    Write-Host "StageOnly complete: verified $StageExe (--self-test exit 0). Running tray process and dist/ untouched." -ForegroundColor Green
    exit 0
}

Write-Host '[3/4] Cleaning dist/, replacing & relaunching LocalAideMonitor on this PC...' -ForegroundColor Cyan
Get-Process -Name LocalAideMonitor -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Milliseconds 600
New-Item -ItemType Directory -Path $DistDir -Force | Out-Null

foreach ($pattern in @('*.dll', '*.pdb', '*.deps.json', '*.runtimeconfig.json')) {
    Get-ChildItem -Path $DistDir -Filter $pattern -File -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
}

Copy-Item $StageExe $DistExe -Force
Start-Process $DistExe
Remove-Item $StageDir -Recurse -Force -ErrorAction SilentlyContinue

if (-not $SkipServerPc) {
    $Key = Join-Path $env:USERPROFILE '.ssh\id_ed25519_serverpc'
    if ([string]::IsNullOrWhiteSpace($ServerPcSshHost)) {
        Write-Host '[4/4] Skipping ServerPC SSH deploy (set LOCAL_AIDE_SERVER_SSH or pass -ServerPcSshHost).' -ForegroundColor Yellow
    } elseif (-not (Test-Path $Key)) {
        Write-Host "[4/4] Skipping ServerPC SSH deploy (SSH key not found at $Key)." -ForegroundColor Yellow
    } else {
        Write-Host "[4/4] Deploying to ServerPC ($ServerPcSshHost) without stopping training..." -ForegroundColor Cyan
        scp -o BatchMode=yes -o ConnectTimeout=5 -i $Key $DistExe "${ServerPcSshHost}:C:/Users/Jaydon/local-aide/monitor/dist/LocalAideMonitor.exe.new"
        if ($LASTEXITCODE -eq 0) {
            $psCmd = {
                $remoteDist = 'C:\Users\Jaydon\local-aide\monitor\dist'
                Get-Process -Name LocalAideMonitor -ErrorAction SilentlyContinue | Stop-Process -Force
                Start-Sleep -Milliseconds 600
                foreach ($pat in @('*.dll', '*.pdb', '*.deps.json', '*.runtimeconfig.json')) {
                    Get-ChildItem -Path $remoteDist -Filter $pat -File -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
                }
                Move-Item (Join-Path $remoteDist 'LocalAideMonitor.exe.new') (Join-Path $remoteDist 'LocalAideMonitor.exe') -Force
                $sp = Start-Process -FilePath (Join-Path $remoteDist 'LocalAideMonitor.exe') -ArgumentList '--self-test' -Wait -PassThru
                if ($sp.ExitCode -ne 0) { throw "ServerPC --self-test failed (exit $($sp.ExitCode))" }
                $t = Get-ScheduledTask | Where-Object { $_.TaskName -match 'LocalAideMonitor' } | Select-Object -First 1
                if ($t) { Start-ScheduledTask -TaskName $t.TaskName }
                else { Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = (Join-Path $remoteDist 'LocalAideMonitor.exe') } | Out-Null }
                Write-Output 'SERVERPC_DEPLOY_OK'
            }.ToString()
            $b64 = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($psCmd))
            ssh -o BatchMode=yes -o ConnectTimeout=5 -i $Key $ServerPcSshHost "powershell -NoProfile -EncodedCommand $b64"
        }
    }
} else {
    Write-Host '[4/4] Skipping ServerPC deploy (-SkipServerPc).' -ForegroundColor Yellow
}

if ($SyncNas) {
    $syncScript = Join-Path $RepoRoot 'scripts\sync-to-nas.mjs'
    if (Test-Path $syncScript) {
        Write-Host '[NAS] Running sync-to-nas.mjs...' -ForegroundColor Cyan
        node $syncScript
        if ($LASTEXITCODE -ne 0) { throw "sync-to-nas.mjs failed (exit $LASTEXITCODE)" }
    } else {
        Write-Warning "Skipping NAS sync: $syncScript not found."
    }
}

Write-Host 'Done! Open Local-Aide Monitor -> Training tab -> Saved Graph.' -ForegroundColor Green

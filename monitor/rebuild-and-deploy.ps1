$ErrorActionPreference = 'Stop'
$MonitorDir = 'C:\Users\Jaydon\local-aide\monitor'
$StageDir   = Join-Path $MonitorDir 'dist-stage'
$DistDir    = Join-Path $MonitorDir 'dist'
$StageExe   = Join-Path $StageDir 'LocalAideMonitor.exe'
$DistExe    = Join-Path $DistDir  'LocalAideMonitor.exe'

Write-Host '[1/4] Publishing LocalAideMonitor (Release, win-x64, single-file)...' -ForegroundColor Cyan
dotnet publish (Join-Path $MonitorDir 'LocalAideMonitor.csproj') -c Release -r win-x64 --self-contained true -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true -o $StageDir
if ($LASTEXITCODE -ne 0) { throw "dotnet publish failed (exit $LASTEXITCODE)" }

Write-Host '[2/4] Running --self-test on staged binary...' -ForegroundColor Cyan
$stProc = Start-Process -FilePath $StageExe -ArgumentList '--self-test' -Wait -PassThru
if ($stProc.ExitCode -ne 0) { throw "LocalAideMonitor --self-test failed (exit $($stProc.ExitCode))" }

Write-Host '[3/4] Replacing & relaunching LocalAideMonitor on this PC...' -ForegroundColor Cyan
Get-Process -Name LocalAideMonitor -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Milliseconds 600
New-Item -ItemType Directory -Path $DistDir -Force | Out-Null
Copy-Item $StageExe $DistExe -Force
Start-Process $DistExe
Remove-Item $StageDir -Recurse -Force -ErrorAction SilentlyContinue

Write-Host '[4/4] Deploying to ServerPC (100.68.207.44) without stopping training...' -ForegroundColor Cyan
$Key = 'C:/Users/Jaydon/.ssh/id_ed25519_serverpc'
if (Test-Path $Key) {
    scp -o BatchMode=yes -o ConnectTimeout=5 -i $Key $DistExe 'Jaydon@100.68.207.44:C:/Users/Jaydon/local-aide/monitor/dist/LocalAideMonitor.exe.new'
    if ($LASTEXITCODE -eq 0) {
        $psCmd = {
            Get-Process -Name LocalAideMonitor -ErrorAction SilentlyContinue | Stop-Process -Force
            Start-Sleep -Milliseconds 600
            Move-Item 'C:\Users\Jaydon\local-aide\monitor\dist\LocalAideMonitor.exe.new' 'C:\Users\Jaydon\local-aide\monitor\dist\LocalAideMonitor.exe' -Force
            $sp = Start-Process -FilePath 'C:\Users\Jaydon\local-aide\monitor\dist\LocalAideMonitor.exe' -ArgumentList '--self-test' -Wait -PassThru
            if ($sp.ExitCode -ne 0) { throw "ServerPC --self-test failed (exit $($sp.ExitCode))" }
            $t = Get-ScheduledTask | Where-Object { $_.TaskName -match 'LocalAideMonitor' } | Select-Object -First 1
            if ($t) { Start-ScheduledTask -TaskName $t.TaskName }
            else { Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = 'C:\Users\Jaydon\local-aide\monitor\dist\LocalAideMonitor.exe' } | Out-Null }
            Write-Output 'SERVERPC_DEPLOY_OK'
        }.ToString()
        $b64 = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($psCmd))
        ssh -o BatchMode=yes -o ConnectTimeout=5 -i $Key Jaydon@100.68.207.44 "powershell -NoProfile -EncodedCommand $b64"
    }
}
Write-Host 'Done! Open Local-Aide Monitor -> Training tab -> Saved Graph.' -ForegroundColor Green

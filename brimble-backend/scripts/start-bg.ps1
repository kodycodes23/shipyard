$root = Split-Path -Parent $PSScriptRoot
$pidFile = Join-Path $root ".backend.pid"
$stdoutLogFile = Join-Path $root ".backend.out.log"
$stderrLogFile = Join-Path $root ".backend.err.log"
$defaultRailpackBin = Join-Path $env:LOCALAPPDATA "Railpack\railpack.exe"

if (Test-Path $pidFile) {
    $existingPid = Get-Content $pidFile -ErrorAction SilentlyContinue
    if ($existingPid) {
        $existingProc = Get-Process -Id $existingPid -ErrorAction SilentlyContinue
        if ($existingProc) {
            Write-Output "Backend is already running in background. PID: $existingPid"
            exit 0
        }
    }

    Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
}

$listener = Get-NetTCPConnection -State Listen -LocalPort 4000 -ErrorAction SilentlyContinue | Select-Object -First 1
if ($listener) {
    Write-Output "Port 4000 is already in use by PID $($listener.OwningProcess). Run npm run kill:4000 first."
    exit 1
}

if (-not $env:RAILPACK_BIN -and (Test-Path $defaultRailpackBin)) {
    $env:RAILPACK_BIN = $defaultRailpackBin
    Write-Output "Using Railpack from $defaultRailpackBin"
}

$process = Start-Process -FilePath "npm.cmd" `
    -ArgumentList @("run", "start") `
    -WorkingDirectory $root `
    -RedirectStandardOutput $stdoutLogFile `
    -RedirectStandardError $stderrLogFile `
    -PassThru

if (-not $process) {
    Write-Output "Failed to start backend in background."
    exit 1
}

Set-Content -Path $pidFile -Value $process.Id
Write-Output "Backend started in background. PID: $($process.Id)"
Write-Output "Stdout log: $stdoutLogFile"
Write-Output "Stderr log: $stderrLogFile"
Write-Output "Stop command: npm run stop:bg"

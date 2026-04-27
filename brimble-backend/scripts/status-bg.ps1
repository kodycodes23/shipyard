$root = Split-Path -Parent $PSScriptRoot
$pidFile = Join-Path $root ".backend.pid"

if (-not (Test-Path $pidFile)) {
    Write-Output "Backend background PID file not found."
}
else {
    $existingPid = Get-Content $pidFile -ErrorAction SilentlyContinue
    if ($existingPid) {
        $proc = Get-Process -Id $existingPid -ErrorAction SilentlyContinue
        if ($proc) {
            Write-Output "Background backend is running. PID: $existingPid"
        }
        else {
            Write-Output "PID file exists but process $existingPid is not running."
        }
    }
}

$listeners = Get-NetTCPConnection -State Listen -LocalPort 4000 -ErrorAction SilentlyContinue
if ($listeners) {
    $processIds = $listeners | Select-Object -ExpandProperty OwningProcess -Unique
    Write-Output "Port 4000 listeners: $($processIds -join ', ')"
}
else {
    Write-Output "Port 4000 listeners: none"
}

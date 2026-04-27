$root = Split-Path -Parent $PSScriptRoot
$pidFile = Join-Path $root ".backend.pid"

if (-not (Test-Path $pidFile)) {
    Write-Output "No background PID file found."
}
else {
    $existingPid = Get-Content $pidFile -ErrorAction SilentlyContinue
    if ($existingPid) {
        try {
            Stop-Process -Id $existingPid -Force -ErrorAction Stop
            Write-Output "Stopped backend process PID $existingPid."
        }
        catch {
            Write-Output "PID $existingPid was not running."
        }
    }

    Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
}

$listeners = Get-NetTCPConnection -State Listen -LocalPort 4000 -ErrorAction SilentlyContinue
if ($listeners) {
    $processIds = $listeners | Select-Object -ExpandProperty OwningProcess -Unique
    foreach ($processId in $processIds) {
        try {
            Stop-Process -Id $processId -Force -ErrorAction Stop
            Write-Output "Also killed PID $processId on port 4000."
        }
        catch {
            Write-Output "Could not kill PID ${processId}: $($_.Exception.Message)"
        }
    }
}

Write-Output "Backend background process stopped and port 4000 cleaned."

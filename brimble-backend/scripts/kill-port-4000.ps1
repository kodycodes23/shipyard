$listeners = Get-NetTCPConnection -State Listen -LocalPort 4000 -ErrorAction SilentlyContinue

if ($null -eq $listeners) {
    Write-Output "Port 4000 is already clear."
    exit 0
}

$processIds = $listeners | Select-Object -ExpandProperty OwningProcess -Unique

foreach ($processId in $processIds) {
    try {
        Stop-Process -Id $processId -Force -ErrorAction Stop
        Write-Output "Killed process $processId on port 4000."
    }
    catch {
        Write-Output "Failed to kill process ${processId}: $($_.Exception.Message)"
        exit 1
    }
}

Write-Output "Port 4000 is now clear."

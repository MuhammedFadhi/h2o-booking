# Stops only what start.ps1 started, by PID (local-backend\.pids), not by
# scanning for "any node.exe running wrangler/server.js" - that broad match
# could kill an unrelated project's process with the same command line.
# Stops each saved PID's full process tree (wrangler's cmd.exe window
# spawns a child node.exe that Stop-Process alone would otherwise orphan),
# then the PostgREST process and the h2o-pg-bridge container as before.
$ErrorActionPreference = "SilentlyContinue"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$pidsFile = Join-Path $root ".pids"

function Stop-Tree($procId) {
  Get-CimInstance Win32_Process -Filter "ParentProcessId=$procId" -ErrorAction SilentlyContinue |
    ForEach-Object { Stop-Tree $_.ProcessId }
  Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
}

if (Test-Path $pidsFile) {
  Write-Host "Stopping processes from $pidsFile..."
  Get-Content $pidsFile | ForEach-Object {
    $procId = $_.Trim()
    if ($procId -match '^\d+$') { Stop-Tree ([int]$procId) }
  }
  Remove-Item $pidsFile -ErrorAction SilentlyContinue
} else {
  Write-Host "No $pidsFile found - nothing recorded by start.ps1 to stop."
}

Write-Host "Stopping PostgREST (if still up)..."
Get-Process postgrest -ErrorAction SilentlyContinue | Stop-Process -Force

Write-Host "Stopping h2o-pg-bridge container..."
docker stop h2o-pg-bridge | Out-Null

Write-Host "Done."

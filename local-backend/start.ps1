# Starts the local H2O Postgres backend: the h2o-pg-bridge container (if
# stopped), PostgREST, the Node auth+storage backend, and wrangler dev on
# 127.0.0.1:8787. Does not touch any other container (whatsapp-ai-crm-*,
# relay-*, h2o-pg/h2o-auth/h2o-rest/h2o-kong from the earlier Docker attempt).
#
# wrangler runs in a VISIBLE cmd.exe /k window (its own logs stay on screen
# and the window can just be closed by hand) instead of a hidden process.
# Every PID this script starts (postgrest, the Node backend, and the cmd.exe
# window wrapping wrangler) is saved to local-backend\.pids so stop.ps1 can
# stop exactly those processes — never a broad "any node.exe running
# wrangler/server.js" scan, which could kill an unrelated project's process.
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$repo = Split-Path -Parent $root
$pidsFile = Join-Path $root ".pids"
Remove-Item $pidsFile -ErrorAction SilentlyContinue
$startedPids = @()

$bridge = docker ps -a --filter "name=h2o-pg-bridge" --format "{{.Names}}:{{.State}}"
if (-not $bridge) {
  Write-Host "Creating h2o-pg-bridge..."
  docker run -d --name h2o-pg-bridge --network whatsapp-ai-crm_crm -p 127.0.0.1:55432:5432 alpine/socat `
    TCP-LISTEN:5432,fork,reuseaddr TCP:whatsapp-ai-crm-postgres-1:5432 | Out-Null
} elseif ($bridge -notmatch ":running") {
  Write-Host "Starting existing h2o-pg-bridge..."
  docker start h2o-pg-bridge | Out-Null
} else {
  Write-Host "h2o-pg-bridge already running."
}

Write-Host "Starting PostgREST on 127.0.0.1:3100..."
$p = Start-Process -FilePath "$root\bin\postgrest.exe" -ArgumentList "$root\postgrest.conf" -WorkingDirectory $root -WindowStyle Hidden -PassThru
$startedPids += $p.Id

Write-Host "Starting Node auth+storage backend on 127.0.0.1:9100..."
$p = Start-Process -FilePath "node" -ArgumentList "server.js" -WorkingDirectory $root -WindowStyle Hidden -PassThru
$startedPids += $p.Id

Write-Host "Starting wrangler dev on 127.0.0.1:8787 (visible window)..."
$p = Start-Process -FilePath "cmd.exe" -ArgumentList '/k', 'npx wrangler dev --ip 127.0.0.1 --port 8787' -WorkingDirectory $repo -PassThru
$startedPids += $p.Id

$startedPids | Set-Content $pidsFile

Write-Host "Done. Give it a few seconds, then open http://127.0.0.1:8787/admin/login.html"
Write-Host "PIDs saved to $pidsFile - run stop.ps1 to stop exactly these processes."

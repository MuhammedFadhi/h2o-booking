# Stops exactly the processes recorded in api\pids.json (started by start-realapi.ps1), after checking each is still the same program.
. "$PSScriptRoot\..\common.ps1"
$f = Join-Path $script:TestRoot 'api\pids.json'
if (-not (Test-Path $f)) { 'no pids.json: nothing to stop'; return }
$pids = Get-Content $f -Raw | ConvertFrom-Json
foreach ($n in 'web','auth','postgrest') {
  $id = $pids.$n; if (-not $id) { continue }
  $p = Get-Process -Id $id -ErrorAction SilentlyContinue
  $expect = if ($n -eq 'postgrest') { 'postgrest' } else { 'node' }
  if ($p -and $p.ProcessName -eq $expect) { Stop-Process -Id $id -Force; "stopped $n (pid $id)" } else { "$n (pid $id) is not running as $expect; left alone" }
}
Remove-Item $f -ErrorAction SilentlyContinue

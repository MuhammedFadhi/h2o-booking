# Shared helpers for the isolated inventory test database.
# Dot-source this file:  . "$PSScriptRoot\common.ps1"
#
# Everything here talks ONLY to 127.0.0.1:54329 / h2o_inventory_test. The host,
# port and database are fixed in this file (not parameters), and guard.sql
# re-verifies host, port, database AND the real data directory inside the
# session before any other statement runs. The password is never in this repo:
# it is read by libpq from a pgpass file that lives inside the test-cluster
# folder (outside every repository).

$script:PgBin      = 'C:\Program Files\PostgreSQL\18\bin'
$script:TestRoot   = 'C:\Users\jithi\h2o-inventory-testdb'
$script:PgHost     = '127.0.0.1'
$script:PgPort     = '54329'
# ISO_DB=scratch selects the second isolated database on the SAME cluster (guard.sql whitelists exactly these two names).
$script:PgDb       = switch ($env:ISO_DB) { 'scratch' { 'h2o_inventory_scratch' } 'clean' { 'h2o_inventory_clean' } 'devlike' { 'h2o_inventory_devlike' } 'rollback' { 'h2o_inventory_rollback' } default { 'h2o_inventory_test' } }
$script:PgAdmin    = 'inv_test_admin'
$script:GuardFile  = Join-Path $PSScriptRoot 'guard.sql'
$script:Repo       = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$env:PGPASSFILE    = Join-Path $script:TestRoot 'pgpass.conf'
$env:PGCLIENTENCODING = 'UTF8'

function Test-IsolatedCluster {
  # Cheap pre-check from the client side: the listener on 54329 must be the
  # postmaster recorded in OUR data directory. (Never touches port 5432.)
  $pidFile = Join-Path $script:TestRoot 'data\postmaster.pid'
  if (-not (Test-Path $pidFile)) { throw "Isolated cluster is not running (no $pidFile)." }
  $pmPid = [int](Get-Content $pidFile -TotalCount 1)
  $listen = Get-NetTCPConnection -State Listen -LocalPort ([int]$script:PgPort) -ErrorAction SilentlyContinue
  if (-not $listen) { throw 'Nothing is listening on 54329.' }
  if (($listen | Select-Object -ExpandProperty OwningProcess -Unique) -notcontains $pmPid) {
    throw "Port 54329 is held by a process that is not the isolated postmaster ($pmPid)."
  }
}

function Invoke-IsoSql {
  <#
    Run SQL files and/or a command against the isolated database, always
    behind guard.sql. -AsRole prepends SET ROLE (inside the same transaction
    when -SingleTransaction is used). Returns psql's output; throws on error.
  #>
  param(
    [string[]] $Files = @(),
    [string]   $Command,
    [string]   $AsRole,
    [switch]   $SingleTransaction,
    [switch]   $Tuples
  )
  Test-IsolatedCluster
  $psql = Join-Path $script:PgBin 'psql.exe'
  $args = @('-h',$script:PgHost,'-p',$script:PgPort,'-U',$script:PgAdmin,'-d',$script:PgDb,
            '-X','-v','ON_ERROR_STOP=1','-w')
  if ($SingleTransaction) { $args += '-1' }
  if ($Tuples)            { $args += @('-At') }
  $args += @('-f',$script:GuardFile)
  $tmp = $null
  if ($AsRole) {
    $tmp = [System.IO.Path]::GetTempFileName()
    Set-Content -Path $tmp -Value "SET SESSION AUTHORIZATION $AsRole;" -Encoding ASCII
    $args += @('-f',$tmp)
  }
  foreach ($f in $Files) { $args += @('-f',$f) }
  if ($Command) { $args += @('-c',$Command) }
  # Windows PowerShell 5.1 turns native stderr (psql NOTICE/WARNING lines) into
  # error records; success is judged by psql's exit code only.
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $out = & $psql @args 2>&1 | ForEach-Object { "$_" }
    $code = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prevEap
    if ($tmp) { Remove-Item $tmp -ErrorAction SilentlyContinue }
  }
  if ($code -ne 0) {
    throw ("psql failed (exit $code):`n" + (($out | Out-String).Trim()))
  }
  return ($out | Out-String)
}

# Applies the repo-derived baseline (supabase_schema.sql + migrations through v144)
# to the ISOLATED test database only, in the order given by migration_order.txt.
#
#   -Bootstrap          also run bootstrap.sql first (roles, extensions, auth/storage stand-ins)
#   -ContinueOnError    keep going after a failure (every failure is still printed and the
#                       exit code is non-zero). Default: stop at the first failure.
#
# Each file runs as role "postgres" in its own transaction. Nothing is skipped
# silently and no migration file is ever edited by this script.
param([switch] $Bootstrap, [switch] $ContinueOnError, [switch] $Reset)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\common.ps1"

if ($Reset) {
  # Rebuild from scratch. Only ever runs inside the disposable test database
  # (guard.sql still verifies host, port, database and data directory first).
  Write-Host 'RESET: dropping schemas public and inventory in the isolated test database ...'
  Invoke-IsoSql -SingleTransaction -Command @"
DROP SCHEMA IF EXISTS inventory CASCADE;
DROP SCHEMA public CASCADE;
CREATE SCHEMA public AUTHORIZATION postgres;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
DELETE FROM storage.objects; DELETE FROM storage.buckets; DELETE FROM auth.users;
"@ | Out-Null
}

$logDir = Join-Path $script:TestRoot 'logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$log = Join-Path $logDir ("baseline-{0:yyyyMMdd-HHmmss}.txt" -f (Get-Date))

if ($Bootstrap) {
  Write-Host 'Bootstrapping roles / extensions / auth+storage stand-ins ...'
  Invoke-IsoSql -Files (Join-Path $PSScriptRoot 'bootstrap.sql') -SingleTransaction | Out-Null
}

$files = Get-Content (Join-Path $PSScriptRoot 'migration_order.txt') | Where-Object { $_ -and -not $_.StartsWith('#') }
$failed = @(); $ok = 0
foreach ($rel in $files) {
  $path = Join-Path $script:Repo $rel
  try {
    Invoke-IsoSql -Files $path -AsRole 'postgres' -SingleTransaction | Out-Null
    $ok++
    Add-Content $log "OK    $rel"
  } catch {
    $first = (($_.Exception.Message -split "`n") | Where-Object { $_ -match 'ERROR|FATAL' } | Select-Object -First 1)
    $failed += [pscustomobject]@{ File = $rel; Error = $first }
    Add-Content $log "FAIL  $rel  :: $first"
    Write-Host "FAIL  $rel  :: $first" -ForegroundColor Red
    if (-not $ContinueOnError) { break }
  }
}
Write-Host ("Applied OK: {0}   Failed: {1}   (log: {2})" -f $ok, $failed.Count, $log)
if ($failed.Count) { exit 1 }

# Builds the SCRATCH database (h2o_inventory_scratch) on the SAME isolated cluster (127.0.0.1:54329) and applies, in order:
#   bootstrap -> baseline v22..v144 (migration_order.txt) -> v145 -> v146 -> v148 -> v149 -> v150 -> v151 -> v152 -> v153 -> v155.
# v147 is NOT applied here (use apply-v147-scratch.ps1, which only ever targets the scratch database).
# The existing h2o_inventory_test database is only used as the connection point to issue CREATE DATABASE; it is not modified.
# Refuses to run if the scratch database already exists (nothing is dropped or reset here).
param([ValidateSet('scratch','clean')][string] $Target = 'scratch', [switch] $WithV147)
$ErrorActionPreference = 'Stop'
$env:ISO_DB = ''   # first step connects to h2o_inventory_test (guarded) just to create the database
. "$PSScriptRoot\common.ps1"
Test-IsolatedCluster
$exists = (Invoke-IsoSql -Tuples -Command "SELECT count(*) FROM pg_database WHERE datname = 'h2o_inventory_$Target';").Trim() -split "`r?`n" | Select-Object -Last 1
if ($exists -ne '0') { throw "h2o_inventory_$Target already exists; refusing to rebuild it (nothing was changed)." }
Invoke-IsoSql -Command "CREATE DATABASE h2o_inventory_$Target TEMPLATE template0 ENCODING 'UTF8';" | Out-Null
Write-Host "created h2o_inventory_$Target"

# From here on every script targets the scratch database; guard.sql re-verifies host, port, database and data directory.
$env:ISO_DB = $Target
. "$PSScriptRoot\common.ps1"
if ($script:PgDb -ne "h2o_inventory_$Target") { throw 'target selection failed' }
& "$PSScriptRoot\apply-baseline.ps1" -Bootstrap -ContinueOnError
if ($LASTEXITCODE -ne 0) { throw 'baseline failed on the scratch database' }
foreach ($m in 'v145_inventory_foundation.sql','v146_inventory_stock_engine.sql','v148_inventory_warehouse_management.sql','v149_inventory_documents.sql','v150_inventory_pir_reconciliation.sql','v151_inventory_generic_warehouses.sql','v152_inventory_booking_stock_reversal.sql','v153_inventory_master_approval.sql','v155_inventory_pir_units.sql') {
  Invoke-IsoSql -Files (Join-Path $script:Repo "migrations\$m") -AsRole 'postgres' -SingleTransaction | Out-Null
  Write-Host "applied $m"
}
if ($WithV147) {
  $f = Join-Path $env:TEMP "inv_v147_$Target.sql"
  Set-Content $f ("SET inventory.v147_reviewed_and_approved = 'YES';`n" + (Get-Content "$script:Repo\migrations\v147_inventory_booking_hardening.sql" -Raw)) -Encoding UTF8
  try { Invoke-IsoSql -Files $f -AsRole 'postgres' -SingleTransaction | Out-Null; Write-Host 'applied v147 (approved scope: scratch/clean databases only)' } finally { Remove-Item $f -ErrorAction SilentlyContinue }
}
Write-Host "h2o_inventory_$Target ready (v147 applied: $WithV147)"

# Applies the (corrected) v147 booking-hardening migration to the SCRATCH database ONLY (approved scope). It is idempotent
# (DROP ... IF EXISTS before every CREATE), so it can be re-applied after a correction. Never targets h2o_inventory_test.
$ErrorActionPreference = 'Stop'
$env:ISO_DB = 'scratch'
. "$PSScriptRoot\common.ps1"
if ($script:PgDb -ne 'h2o_inventory_scratch') { throw 'must target the scratch database' }
$f = Join-Path $env:TEMP 'inv_v147_apply.sql'
$body = Get-Content "$script:Repo\migrations\v147_inventory_booking_hardening.sql" -Raw
# the approval gate is a SESSION setting, set only here and only for this connection
Set-Content $f ("SET inventory.v147_reviewed_and_approved = 'YES';`n" + $body) -Encoding UTF8
try { Invoke-IsoSql -Files $f -AsRole 'postgres' -SingleTransaction | Out-Null; Write-Host 'v147 applied to the scratch database' } finally { Remove-Item $f -ErrorAction SilentlyContinue }

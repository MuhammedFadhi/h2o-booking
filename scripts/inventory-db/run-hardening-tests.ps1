# Runs hardening_tests.sql against the SCRATCH database only. v147 is applied INSIDE the test transaction (flag set for that
# session only) and everything is rolled back, so this works whether or not v147 is already committed there.
# If v147 is already applied for real (apply-v147-scratch.ps1), the in-transaction apply is skipped.
$ErrorActionPreference = 'Stop'
if (-not $env:ISO_DB) { $env:ISO_DB = 'scratch' }   # scratch by default; ISO_DB=clean targets the clean regression database
. "$PSScriptRoot\common.ps1"
if ($script:PgDb -notin 'h2o_inventory_scratch','h2o_inventory_clean','h2o_inventory_devlike') { throw 'must target the scratch or clean database' }
$t = Join-Path $PSScriptRoot 'tests'; $f = Join-Path $env:TEMP 'inv_hardening_compose.sql'
$applied = (Invoke-IsoSql -Tuples -Command "SELECT count(*) FROM pg_trigger WHERE tgname = 'trg_bookings_installer_column_guard' AND NOT tgisinternal;").Trim() -split "`r?`n" | Select-Object -Last 1
$mid = ''
if ($applied -eq '0') {
  $mid = "`nSET inventory.v147_reviewed_and_approved = 'YES';`nSET SESSION AUTHORIZATION postgres;`n" + (Get-Content "$script:Repo\migrations\v147_inventory_booking_hardening.sql" -Raw) + "`nRESET SESSION AUTHORIZATION;`n"
}
$text = (Get-Content "$t\_helpers.sql" -Raw) + $mid + (Get-Content "$t\_fixtures.sql" -Raw) + "`n" + (Get-Content "$t\hardening_tests.sql" -Raw) + "`nROLLBACK;`n"
Set-Content $f $text -Encoding UTF8
try { $out = Invoke-IsoSql -Files $f } catch { $out = $_.Exception.Message } finally { Remove-Item $f -ErrorAction SilentlyContinue }
$lines = ($out -split "`r?`n") | Where-Object { $_ -match 'RESULT\||ERROR|FATAL' }
$lines | ForEach-Object { if ($_.Length -gt 330) { $_.Substring(0,330) } else { $_ } }
$p = @($lines | Where-Object { $_ -match 'RESULT\|PASS' }).Count; $fl = @($lines | Where-Object { $_ -match 'RESULT\|FAIL|ERROR|FATAL' }).Count
Write-Host "HARDENING (v147 in-transaction apply: $($applied -eq '0'))  PASS $p  FAIL/ERROR $fl"
if ($fl) { exit 1 }

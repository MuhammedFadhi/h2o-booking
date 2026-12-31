# Runs ONE composed test file (helpers + fixtures + test + ROLLBACK) against an isolated database chosen by ISO_DB
# (scratch, clean or devlike). Nothing is committed. Usage:  $env:ISO_DB='devlike'; .\run-sql-test.ps1 -Test pir_access_tests.sql
param([Parameter(Mandatory)][string] $Test)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\common.ps1"
if ($script:PgDb -notin 'h2o_inventory_scratch','h2o_inventory_clean','h2o_inventory_devlike','h2o_inventory_rollback') { throw 'choose scratch, clean, devlike or rollback' }
$t = Join-Path $PSScriptRoot 'tests'; $f = Join-Path $env:TEMP "inv_one_test_$PID.sql"
Set-Content $f ((Get-Content "$t\_helpers.sql" -Raw) + (Get-Content "$t\_fixtures.sql" -Raw) + "`n" + (Get-Content "$t\$Test" -Raw) + "`nROLLBACK;`n") -Encoding UTF8
try { $out = Invoke-IsoSql -Files $f } catch { $out = $_.Exception.Message } finally { Remove-Item $f -ErrorAction SilentlyContinue }
$lines = ($out -split "`r?`n") | Where-Object { $_ -match 'RESULT\||ERROR|FATAL' }
$lines | ForEach-Object { if ($_.Length -gt 260) { $_.Substring(0,260) } else { $_ } }
$p = @($lines | Where-Object { $_ -match 'RESULT\|PASS' }).Count; $fl = @($lines | Where-Object { $_ -match 'RESULT\|FAIL|\d: ERROR:|FATAL' }).Count
Write-Host "$Test on $($script:PgDb): PASS $p  FAIL/ERROR $fl"
if ($fl) { exit 1 }

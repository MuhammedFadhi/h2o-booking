# Steps for the dev-like database (ISO_DB is forced to devlike). Each step is idempotent where the migration is.
#   -Step state      print policy/trigger/function/warehouse summary
#   -Step inventory  apply v145, v146, v148-v152 (module stays off), check the 9 warehouses are untouched
#   -Step v147       apply v147 with its review flag
#   -Step undo       apply the v147 undo with its flag
#   -Step fp -Out f  write the public-schema fingerprint (policies, triggers, functions, grants, columns, row counts) to a file
param([Parameter(Mandatory)][ValidateSet('state','inventory','v147','undo','fp')][string] $Step, [string] $Out)
$ErrorActionPreference = 'Stop'
$env:ISO_DB = 'devlike'
. "$PSScriptRoot\common.ps1"
if ($script:PgDb -ne 'h2o_inventory_devlike') { throw 'devlike only' }
$m = Join-Path $script:Repo 'migrations'
function Apply-Gated([string] $file, [string] $flag) {
  $tmp = Join-Path $env:TEMP 'devlike_gated.sql'
  $body = Get-Content (Join-Path $m $file) -Raw
  Set-Content $tmp ($(if ($flag) { "SET $flag = 'YES';`n" } else { '' }) + $body) -Encoding UTF8
  try { Invoke-IsoSql -Files $tmp -AsRole 'postgres' -SingleTransaction | Out-Null; Write-Host "applied $file" } finally { Remove-Item $tmp -ErrorAction SilentlyContinue }
}
switch ($Step) {
  'inventory' {
    $before = Invoke-IsoSql -Tuples -Command "SELECT id||'|'||name||'|'||created_at FROM public.warehouses ORDER BY id"
    foreach ($f in 'v145_inventory_foundation.sql','v146_inventory_stock_engine.sql','v148_inventory_warehouse_management.sql','v149_inventory_documents.sql','v150_inventory_pir_reconciliation.sql','v151_inventory_generic_warehouses.sql','v152_inventory_booking_stock_reversal.sql') { Apply-Gated $f $null }
    $after = Invoke-IsoSql -Tuples -Command "SELECT id||'|'||name||'|'||created_at FROM public.warehouses ORDER BY id"
    "warehouses before: $((($before -split "`r?`n") | Where-Object { $_ }).Count), after: $((($after -split "`r?`n") | Where-Object { $_ }).Count), identical (id, name, created_at): $($before.Trim() -eq $after.Trim())"
  }
  'v147' { Apply-Gated 'v147_inventory_booking_hardening.sql' 'inventory.v147_reviewed_and_approved' }
  'undo' { Apply-Gated 'v147_inventory_booking_hardening_undo.sql' 'inventory.v147_undo_approved' }
  'fp'   { $raw = Invoke-IsoSql -Files (Join-Path $PSScriptRoot 'fingerprint.sql') -Tuples
           (($raw -split "`r?`n") | Where-Object { $_ -match '\|' -and $_ -notmatch '^(rows|data\.)' -and $_ -notmatch '^(func|grant|col|con|idx)\|(inv_|.*inventory)' } | ForEach-Object { $_.Trim() } | Sort-Object) | Set-Content $Out -Encoding ASCII
           "fingerprint lines: $((Get-Content $Out).Count)" }
  'state' {
    Invoke-IsoSql -Tuples -Command @"
SELECT 'warehouses: ' || count(*) || ' (max id ' || max(id) || ', id 9 = ' || coalesce((SELECT name FROM public.warehouses WHERE id = 9), 'MISSING') || ')' FROM public.warehouses;
SELECT 'policy ' || tablename || '.' || policyname FROM pg_policies WHERE schemaname='public' AND tablename IN ('inspection_reports','booking_items') OR (tablename='bookings' AND policyname IN ('bookings update all','bookings_admin_all')) ORDER BY 1;
SELECT 'trigger guard present: ' || count(*) FROM pg_trigger WHERE tgname='trg_bookings_installer_column_guard' AND NOT tgisinternal;
SELECT 'snapshot table: ' || coalesce(to_regclass('public._v147_policy_snapshot')::text, 'none');
SELECT 'inventory schema: ' || coalesce(to_regnamespace('inventory')::text, 'absent');
"@ 2>&1
  }
}
$env:ISO_DB = ''

# v156 + v157 apply / undo / re-apply on a DISPOSABLE database that matches dev, in the TRUE dev order:
# dev-like baseline (9 warehouses) + v145-v155 (bundles 10..76) + the v147 hardening (80), THEN v156 (77) and v157 (78).
# Run as the NON-superuser migration role "postgres" (SET SESSION AUTHORIZATION) using the exact paste-ready bundle files, one file per transaction.
# Isolated cluster 127.0.0.1:54329, database h2o_inventory_rollback only.
#   1. apply 10..76 and 80 -> the dev-matching starting point; fingerprint it
#   2. apply 77 (v156) and 78 (v157), facts        3. a second apply of each is harmless
#   4. undo 000_undo_v157 then 000_undo_v156 -> must equal the starting point
#   5. re-apply 77 and 78 -> must equal step 2     6. leave it applied (the SQL suites use it)
param([string] $Bundles = 'C:\Users\jithi\h2o-dev-sql-v157', [switch] $SkipBase)
$ErrorActionPreference = 'Stop'
$env:ISO_DB = 'rollback'
. "$PSScriptRoot\common.ps1"
if ($script:PgDb -ne 'h2o_inventory_rollback') { throw 'rollback database only' }
Test-IsolatedCluster
function Fp {
  $a = Invoke-IsoSql -Files (Join-Path $PSScriptRoot 'fingerprint.sql') -Tuples
  $b = Invoke-IsoSql -Files (Join-Path $PSScriptRoot 'fingerprint_inventory.sql') -Tuples
  (($a + "`n" + $b) -split "`r?`n" | Where-Object { $_ -match '^[a-z._]+\|' } | Sort-Object)
}
function Sql([string] $q) { (Invoke-IsoSql -Tuples -Command $q) -split "`r?`n" | Where-Object { $_ -and $_ -ne 'DO' } }
function Run-File([string] $path) {
  try { Invoke-IsoSql -Files $path -AsRole 'postgres' | Out-Null; return 'APPLIED' }
  catch { return 'REFUSED/ERROR: ' + ((($_.Exception.Message -split "`n") | Where-Object { $_ -match 'ERROR' } | Select-Object -First 1) -replace '^.*ERROR:\s*','').Trim() }
}
function Facts {
  Sql @"
SELECT 'warehouses=' || count(*) || ' md5=' || md5(string_agg(id || '|' || name || '|' || created_at, ',' ORDER BY id)) FROM public.warehouses;
SELECT 'v156: create_product in admin constraint=' || (pg_get_constraintdef((SELECT oid FROM pg_constraint WHERE conname='admin_emails_permissions_chk')) LIKE '%create_product%')
    || ' create_product_with_stock=' || (to_regprocedure('public.create_product_with_stock(boolean,text,text,text,integer,boolean,boolean,integer,integer,integer,numeric,boolean,boolean,text,text,text,text,boolean)') IS NOT NULL)
    || ' api_create_item_with_product=' || (EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='inventory' AND p.proname='api_create_item_with_product'));
SELECT 'v157: stock.view rules=' || (SELECT count(*) FROM inventory.permission_rule WHERE action='stock.view')
    || ' installer rules=' || (SELECT count(*) FROM inventory.permission_rule WHERE role='installer')
    || ' can_stock_view=' || (to_regprocedure('inventory.can_stock_view(uuid,text)') IS NOT NULL)
    || ' role check allows installer=' || (EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='inventory.permission_rule'::regclass AND contype='c' AND pg_get_constraintdef(oid) LIKE '%installer%'));
SELECT 'inventory tables=' || count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'inventory' AND c.relkind IN ('r','p');
"@
}
$pre = Get-ChildItem $Bundles -File -Filter '*.sql' | Where-Object { $_.Name -match '^(10|20|30|40|50|60|70|75|76|80)_' } | Sort-Object Name
$v156 = Join-Path $Bundles '77_v156_create_product_permission.sql'; $v157 = Join-Path $Bundles '78_v157_inventory_stock_visibility.sql'
$u157 = Join-Path $Bundles 'rollback\000_undo_v157_stock_visibility.sql'; $u156 = Join-Path $Bundles 'rollback\000_undo_v156_create_product.sql'
foreach ($f in @($v156, $v157, $u157, $u156)) { if (-not (Test-Path $f)) { throw 'run make-dev-bundles.ps1 first' } }
"== migration role: " + ((Sql "SELECT 'postgres rolsuper=' || rolsuper || ' createrole=' || rolcreaterole FROM pg_roles WHERE rolname = 'postgres'") -join '')
"== SHA-256 of the exact files"
foreach ($f in @($v156, $v157, $u157, $u156)) { "{0}  {1}" -f (Get-FileHash $f -Algorithm SHA256).Hash.ToLower(), $f.Replace($Bundles + '\', '') }
if (-not $SkipBase) {
  "== 1. dev-matching start: apply v145..v155 and the v147 hardening"
  foreach ($f in $pre) { "{0,-48} {1}" -f $f.Name, (Run-File $f.FullName) }
}
$base = Fp; "   starting-point fingerprint lines: $($base.Count)"; Facts | ForEach-Object { "   $_" }
"== 2. apply v156, then v157"
"{0,-48} {1}" -f '77_v156_create_product_permission.sql', (Run-File $v156)
"{0,-48} {1}" -f '78_v157_inventory_stock_visibility.sql', (Run-File $v157)
$after = Fp; "   after-apply fingerprint lines: $($after.Count)"; Facts | ForEach-Object { "   $_" }
"== 3. applying each a second time must be harmless (idempotent)"
"{0,-48} {1}" -f '77 (second time)', (Run-File $v156)
"{0,-48} {1}" -f '78 (second time)', (Run-File $v157)
$same = Compare-Object $after (Fp)
"RESULT second apply left the database unchanged: " + $(if ($same) { "NO ($($same.Count) differences)" } else { 'yes (0 differences)' })
"== 4. undo v157, then v156"
"{0,-48} {1}" -f '000_undo_v157_stock_visibility.sql', (Run-File $u157)
"{0,-48} {1}" -f '000_undo_v156_create_product.sql', (Run-File $u156)
$d = Compare-Object $base (Fp)
"RESULT undo vs starting point: " + $(if ($d) { "NOT IDENTICAL ($($d.Count) differences)" } else { '0 differences (identical)' })
if ($d) { $d | Select-Object -First 15 | ForEach-Object { "   $($_.SideIndicator) $($_.InputObject)" } }
Facts | ForEach-Object { "   $_" }
"== 5. re-apply v156, then v157"
"{0,-48} {1}" -f '77_v156_create_product_permission.sql', (Run-File $v156)
"{0,-48} {1}" -f '78_v157_inventory_stock_visibility.sql', (Run-File $v157)
$d2 = Compare-Object $after (Fp)
"RESULT re-apply vs first apply: " + $(if ($d2) { "NOT IDENTICAL ($($d2.Count) differences)" } else { '0 differences (identical)' })
if ($d2) { $d2 | Select-Object -First 15 | ForEach-Object { "   $($_.SideIndicator) $($_.InputObject)" } }
Facts | ForEach-Object { "   $_" }
$env:ISO_DB = ''

# v153 apply / undo / re-apply on a DISPOSABLE database that matches dev: dev-like baseline (9 warehouses) + v145-v152 + v147 applied,
# run as the NON-superuser migration role "postgres" (SET SESSION AUTHORIZATION) using the exact paste-ready bundle files
# (make-dev-bundles.ps1, one file per transaction). Isolated cluster 127.0.0.1:54329, database h2o_inventory_rollback only.
#   1. apply 10..70 and 80 (v147)  -> this is the dev-matching starting point; fingerprint it
#   2. apply 75 (v153), read-only checks      3. a second apply is refused      4. undo 00 -> must equal the starting point
#   5. re-apply 75 -> must equal step 2       6. leave it applied (the SQL suites use it)
param([string] $Bundles = 'C:\Users\jithi\h2o-dev-sql', [switch] $SkipBase)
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
SELECT 'self_approved column=' || (EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='inventory' AND table_name='approval' AND column_name='self_approved'))
    || ' backup table=' || coalesce(to_regclass('inventory.v153_rule_backup')::text, 'none')
    || ' approval audit trigger=' || (EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='inventory.approval'::regclass AND tgname='audit' AND NOT tgisinternal));
SELECT 'approval rules: ' || string_agg(r.action || '/' || r.role || '=' || r.scope || CASE WHEN r.configurable THEN '(cfg)' ELSE '(fixed)' END, ', ' ORDER BY r.action, r.role)
  FROM inventory.permission_rule r WHERE r.action IN ('grn.approve','gin.approve','request.approve','transfer.approve');
SELECT 'inventory tables=' || count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'inventory' AND c.relkind IN ('r','p');
"@
}
$pre  = Get-ChildItem $Bundles -File -Filter '*.sql' | Where-Object { $_.Name -match '^(10|20|30|40|50|60|70|80)_' } | Sort-Object Name
$v153 = Join-Path $Bundles '75_v153_inventory_master_approval.sql'
$undo = Join-Path $Bundles 'rollback\00_undo_v153_master_approval.sql'
if (-not (Test-Path $v153) -or -not (Test-Path $undo)) { throw 'run make-dev-bundles.ps1 first' }
"== migration role: " + ((Sql "SELECT 'postgres rolsuper=' || rolsuper || ' createrole=' || rolcreaterole FROM pg_roles WHERE rolname = 'postgres'") -join '')
"== SHA-256 of the exact files"
foreach ($f in @($v153, $undo)) { "{0}  {1}" -f (Get-FileHash $f -Algorithm SHA256).Hash.ToLower(), $f.Replace($Bundles + '\', '') }
if (-not $SkipBase) {
  "== 1. dev-matching start: apply v145..v152 and v147"
  foreach ($f in $pre) { "{0,-48} {1}" -f $f.Name, (Run-File $f.FullName) }
}
$base = Fp; "   starting-point fingerprint lines: $($base.Count)"; Facts | ForEach-Object { "   $_" }
"== 2. apply v153"
"{0,-48} {1}" -f '75_v153_inventory_master_approval.sql', (Run-File $v153)
$after = Fp; "   after-apply fingerprint lines: $($after.Count)"; Facts | ForEach-Object { "   $_" }
"== 3. applying v153 a second time must be refused"
"{0,-48} {1}" -f '75_v153 (second time)', (Run-File $v153)
$same = Compare-Object $after (Fp)
"RESULT refused re-apply left the database unchanged: " + $(if ($same) { "NO ($($same.Count) differences)" } else { 'yes (0 differences)' })
"== 4. undo v153"
"{0,-48} {1}" -f '00_undo_v153_master_approval.sql', (Run-File $undo)
$d = Compare-Object $base (Fp)
"RESULT undo vs starting point: " + $(if ($d) { "NOT IDENTICAL ($($d.Count) differences)" } else { '0 differences (identical)' })
if ($d) { $d | Select-Object -First 15 | ForEach-Object { "   $($_.SideIndicator) $($_.InputObject)" } }
Facts | ForEach-Object { "   $_" }
"== 5. re-apply v153"
"{0,-48} {1}" -f '75_v153_inventory_master_approval.sql', (Run-File $v153)
$d2 = Compare-Object $after (Fp)
"RESULT re-apply vs first apply: " + $(if ($d2) { "NOT IDENTICAL ($($d2.Count) differences)" } else { '0 differences (identical)' })
if ($d2) { $d2 | Select-Object -First 15 | ForEach-Object { "   $($_.SideIndicator) $($_.InputObject)" } }
Facts | ForEach-Object { "   $_" }
"== undo twice is harmless (nothing to undo is reported, not an error): skipped here; the SQL suite covers the refusal with self-approved rows"
$env:ISO_DB = ''

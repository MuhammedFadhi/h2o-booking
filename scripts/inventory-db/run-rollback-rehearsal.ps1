# Rollback rehearsal on the DISPOSABLE database h2o_inventory_rollback (built by build-devlike.ps1 -Target rollback: dev-like baseline, 9 warehouses).
# Uses the EXACT generated files in the bundle folder (make-dev-bundles.ps1), run through psql as the non-superuser migration role "postgres"
# (SET SESSION AUTHORIZATION postgres), one file per transaction (the files carry their own BEGIN/COMMIT).
#   1. baseline fingerprint            2. apply 10..70 (read-only check after each)      3. undo 01..07 -> compare with the baseline
#   4. re-apply 10..70 -> compare with step 2        5. (Inventory OFF) add + delete a warehouse as an H2O Admin with the dashboard's calls, then undo 01..07 again:
#      the first refusal is reported as is (nothing is overridden)
param([string] $Bundles = 'C:\Users\jithi\h2o-dev-sql')
$ErrorActionPreference = 'Stop'
$env:ISO_DB = 'rollback'
. "$PSScriptRoot\common.ps1"
if ($script:PgDb -ne 'h2o_inventory_rollback') { throw 'rollback database only' }
Test-IsolatedCluster
function Fp { $raw = Invoke-IsoSql -Files (Join-Path $PSScriptRoot 'fingerprint.sql') -Tuples; ($raw -split "`r?`n" | Where-Object { $_ -match '^[a-z._]+\|' } | Sort-Object) }
function Sql([string] $q) { (Invoke-IsoSql -Tuples -Command $q) -split "`r?`n" | Where-Object { $_ -and $_ -ne 'DO' } }
function Run-File([string] $path) {
  try { Invoke-IsoSql -Files $path -AsRole 'postgres' | Out-Null; return 'APPLIED' }
  catch { return 'REFUSED/ERROR: ' + ((($_.Exception.Message -split "`n") | Where-Object { $_ -match 'ERROR' } | Select-Object -First 1) -replace '^.*ERROR:\s*','').Trim() }
}
function Check([string] $label) {
  $q = @"
SELECT 'warehouses=' || count(*) || ' md5=' || md5(string_agg(id || '|' || name || '|' || created_at, ',' ORDER BY id)) FROM public.warehouses;
SELECT 'rows bookings/booking_items/customers/inspection_reports/invoices=' || (SELECT count(*) FROM public.bookings) || '/' || (SELECT count(*) FROM public.booking_items) || '/' || (SELECT count(*) FROM public.customers) || '/' || (SELECT count(*) FROM public.inspection_reports) || '/' || (SELECT count(*) FROM public.invoices);
SELECT 'inventory tables=' || (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'inventory' AND c.relkind IN ('r','p')) || ' public inv_ functions=' || (SELECT count(*) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname LIKE 'inv\_%') || ' non-inventory public policies=' || (SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND policyname NOT LIKE 'inv\_%') || ' module=' || coalesce((xpath('/row/c/text()', query_to_xml('select state as c from inventory.setting', false, true, '')))[1]::text, 'n/a');
"@
  $q = $q.Replace("coalesce((xpath('/row/c/text()', query_to_xml('select state as c from inventory.setting', false, true, '')))[1]::text, 'n/a')", "CASE WHEN to_regclass('inventory.setting') IS NULL THEN 'n/a' ELSE (xpath('/row/c/text()', query_to_xml('select state as c from inventory.setting', false, true, '')))[1]::text END")
  "   [check after $label] " + ((Sql $q) -join ' | ')
}
$apply = Get-ChildItem $Bundles -File -Filter '*.sql' | Where-Object { $_.Name -match '^(10|20|30|40|50|60|70)_' } | Sort-Object Name
$undo  = Get-ChildItem (Join-Path $Bundles 'rollback') -File -Filter '*.sql' | Sort-Object Name
if ($apply.Count -ne 7 -or $undo.Count -ne 7) { throw "expected 7 apply and 7 undo files, found $($apply.Count) / $($undo.Count)" }
"== migration role: " + ((Sql "SELECT 'postgres rolsuper=' || rolsuper || ' createrole=' || rolcreaterole FROM pg_roles WHERE rolname = 'postgres'") -join '') + " (files run with SET SESSION AUTHORIZATION postgres)"
"== SHA-256 of the exact files"
foreach ($f in @($apply) + @($undo)) { "{0}  {1}" -f (Get-FileHash $f.FullName -Algorithm SHA256).Hash.ToLower(), $f.FullName.Replace($Bundles + '\', '') }
$base = Fp; Check 'baseline'
"== baseline fingerprint lines: $($base.Count)"
"== 2. apply the seven migrations"
foreach ($f in $apply) { "{0,-52} {1}" -f $f.Name, (Run-File $f.FullName); Check $f.Name }
$applied = Fp; "   applied fingerprint lines: $($applied.Count)"
"== 3. undo the seven (newest first)"
foreach ($f in $undo) { "{0,-52} {1}" -f $f.Name, (Run-File $f.FullName); Check $f.Name }
$d = Compare-Object $base (Fp)
"RESULT undo-all vs baseline: " + $(if ($d) { "NOT IDENTICAL ($($d.Count) differences)" } else { '0 differences (identical)' })
if ($d) { $d | Select-Object -First 15 | ForEach-Object { "   $($_.SideIndicator) $($_.InputObject)" } }
"== 4. re-apply the seven"
foreach ($f in $apply) { "{0,-52} {1}" -f $f.Name, (Run-File $f.FullName) }
$d2 = Compare-Object $applied (Fp)
"RESULT re-apply vs first apply: " + $(if ($d2) { "NOT IDENTICAL ($($d2.Count) differences)" } else { '0 differences (identical)' })
if ($d2) { $d2 | Select-Object -First 15 | ForEach-Object { "   $($_.SideIndicator) $($_.InputObject)" } }
Check 're-apply'
"== 5. Inventory OFF: add and delete a warehouse as an H2O Admin (the dashboard's calls: dbAdmin.from('warehouses').insert({name}) and .delete().eq('id', id))"
Invoke-IsoSql -AsRole 'postgres' -Command "INSERT INTO public.admin_emails (email, name) VALUES ('rb-admin@test.local', 'Rollback Admin') ON CONFLICT DO NOTHING;" | Out-Null
$adm = @"
BEGIN;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', json_build_object('sub', '00000000-0000-0000-0000-0000000000ad', 'email', 'rb-admin@test.local', 'role', 'authenticated')::text, true);
SELECT 'is_admin=' || public.is_admin();
INSERT INTO public.warehouses (name) VALUES ('Rollback Test WH');
SELECT 'inserted id=' || id FROM public.warehouses WHERE name = 'Rollback Test WH';
DELETE FROM public.warehouses WHERE name = 'Rollback Test WH';
SELECT 'left after delete=' || count(*) FROM public.warehouses WHERE name = 'Rollback Test WH';
COMMIT;
"@
try { "   " + ((Sql $adm) -join ' | ') } catch { "   FAILED: " + $_.Exception.Message.Split("`n")[0] }
Check 'admin add/delete'
"   audit/history rows now: " + ((Sql "SELECT (xpath('/row/c/text()', query_to_xml('select count(*) as c from inventory.audit_log', false, true, '')))[1]::text") -join '')
"== 5b. undo again (newest first, no override): the first refusal is reported, nothing is weakened"
foreach ($f in $undo) { $r = Run-File $f.FullName; "{0,-52} {1}" -f $f.Name, $r; if ($r -ne 'APPLIED') { break } }
Check 'second undo attempt'
$env:ISO_DB = ''

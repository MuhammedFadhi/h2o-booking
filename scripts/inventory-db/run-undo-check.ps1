# Verifies the two undo files on the ISOLATED test database only.
#   A. with inventory history present, both undo files must REFUSE
#   B. on a clean foundation, undo v146 -> undo v145 must restore the exact pre-foundation
#      fingerprint, and re-applying v145 + v146 must restore the exact post-foundation one.
# Run after run-foundation.ps1 (clean) -- and, for part A, after run-tests.ps1 (history exists).
param([ValidateSet('A','B','C','D','E')] [string] $Part = 'B')
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\common.ps1"
$logs = Join-Path $script:TestRoot 'logs'
$m = Join-Path $script:Repo 'migrations'
function Try-Apply([string] $file) {
  try { Invoke-IsoSql -Files (Join-Path $m $file) -AsRole postgres -SingleTransaction | Out-Null; return 'APPLIED' }
  catch { $e = ($_.Exception.Message -split "`n" | Where-Object { $_ -match 'ERROR' } | Select-Object -First 1); return "REFUSED: $e" }
}
function Get-Fp {
  $raw = Invoke-IsoSql -Files (Join-Path $PSScriptRoot 'fingerprint.sql') -Tuples
  ($raw -split "`r?`n" | Where-Object { $_ -match '^[a-z._]+\|' } | Sort-Object)
}
function Get-InvFp {
  $raw = Invoke-IsoSql -Files (Join-Path $PSScriptRoot 'fingerprint_inventory.sql') -Tuples
  ($raw -split "`r?`n" | Where-Object { $_ -match '^(invfunc|pubinv|invcol|invtrg|invpolicy|whgrant|rule|invcon|ownergrant)\|' } | Sort-Object)
}
if ($Part -eq 'E') {
  # The whole stack, newest first, on the disposable database only (override needed because history exists):
  # v152 -> v151 -> v150 -> v149 -> v148 -> v146 -> v145 undone must give back EXACTLY the pre-foundation fingerprint of the repository-derived
  # baseline; re-applying v145, v146, v148, v149, v150, v151, v152 must restore the exact public and inventory fingerprints.
  # DESTRUCTIVE to inventory test data (the override says so): run it only when that is acceptable.
  $pubBefore = Get-Fp; $invBefore = Get-InvFp
  $pre = Get-Content (Join-Path $logs 'fingerprint-pre.txt')
  $ov = Join-Path $env:TEMP 'inv_undo_override.sql'
  Set-Content $ov "SET inventory.undo_confirm = 'DESTROY INVENTORY HISTORY';" -Encoding ASCII
  function Run-Undo([string] $file) {
    try { Invoke-IsoSql -Files @($ov, (Join-Path $m $file)) -AsRole postgres -SingleTransaction | Out-Null; return 'APPLIED' }
    catch { return 'REFUSED: ' + ($_.Exception.Message -split "`n" | Where-Object { $_ -match 'ERROR' } | Select-Object -First 1) }
  }
  "E0a undo v152 -> " + (Run-Undo 'v152_inventory_booking_stock_reversal_undo.sql')
  "E0b undo v151 -> " + (Run-Undo 'v151_inventory_generic_warehouses_undo.sql')
  "E1 undo v150 -> " + (Run-Undo 'v150_inventory_pir_reconciliation_undo.sql')
  "E2 undo v149 -> " + (Run-Undo 'v149_inventory_documents_undo.sql')
  "E3 undo v148 -> " + (Run-Undo 'v148_inventory_warehouse_management_undo.sql')
  "E4 undo v146 -> " + (Run-Undo 'v146_inventory_stock_engine_undo.sql')
  "E5 undo v145 -> " + (Run-Undo 'v145_inventory_foundation_undo.sql')
  Remove-Item $ov -ErrorAction SilentlyContinue
  $d = Compare-Object $pre (Get-Fp)
  "E6 fingerprint after all seven undos equals the pre-foundation fingerprint: " + ($(if ($d) { "NO ($($d.Count) differences)" } else { 'YES' }))
  if ($d) { $d | Select-Object -First 20 | ForEach-Object { "   $($_.SideIndicator) $($_.InputObject)" } }
  $left = Invoke-IsoSql -Tuples -Command "SELECT 'left_inventory_schema=' || (SELECT count(*) FROM pg_namespace WHERE nspname='inventory') || ';left_inv_public_fns=' || (SELECT count(*) FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname LIKE 'inv\_%');"
  "E7 " + (($left -split "`r?`n" | Where-Object { $_ -like 'left_*' }) -join '')
  foreach ($f in @('v145_inventory_foundation.sql','v146_inventory_stock_engine.sql','v148_inventory_warehouse_management.sql','v149_inventory_documents.sql','v150_inventory_pir_reconciliation.sql','v151_inventory_generic_warehouses.sql','v152_inventory_booking_stock_reversal.sql')) { "E8 re-apply $f -> " + (Try-Apply $f) }
  $d1 = Compare-Object $pubBefore (Get-Fp); $d2 = Compare-Object $invBefore (Get-InvFp)
  "E9 public fingerprint after re-apply equals the one before: " + ($(if ($d1) { "NO ($($d1.Count) differences)" } else { 'YES' }))
  "E10 inventory fingerprint after re-apply equals the one before: " + ($(if ($d2) { "NO ($($d2.Count) differences)" } else { 'YES' }))
  foreach ($x in @($d1, $d2)) { if ($x) { $x | Select-Object -First 20 | ForEach-Object { "   $($_.SideIndicator) $($_.InputObject)" } } }
  return
}
if ($Part -eq 'D') {
  # v150 then v149 (newest first), on the disposable database only: with history present both undos must refuse
  # (v150 refuses once a usage event exists; v149 refuses once a v149 document exists). With the override, both must
  # remove every object they added, and re-applying v149 then v150 must restore the exact fingerprint.
  $before = Get-InvFp
  "D1 v149 undo while v150 is applied -> " + (Try-Apply 'v149_inventory_documents_undo.sql')
  "D2 v149 undo with the override but v150 still applied -> must refuse"
  $ov = Join-Path $env:TEMP 'inv_undo_override.sql'
  Set-Content $ov "SET inventory.undo_confirm = 'DESTROY INVENTORY HISTORY';" -Encoding ASCII
  function Run-Undo([string] $file) {
    try { Invoke-IsoSql -Files @($ov, (Join-Path $m $file)) -AsRole postgres -SingleTransaction | Out-Null; return 'APPLIED' }
    catch { return 'REFUSED: ' + ($_.Exception.Message -split "`n" | Where-Object { $_ -match 'ERROR' } | Select-Object -First 1) }
  }
  "D2 -> " + (Run-Undo 'v149_inventory_documents_undo.sql')
  $d0 = Compare-Object $before (Get-InvFp)
  "D3 refused undos changed nothing: " + ($(if ($d0) { "NO ($($d0.Count) differences)" } else { 'YES' }))
  "D4 v150 undo (override) -> " + (Run-Undo 'v150_inventory_pir_reconciliation_undo.sql')
  "D5 v149 undo (override) -> " + (Run-Undo 'v149_inventory_documents_undo.sql')
  Remove-Item $ov -ErrorAction SilentlyContinue
  $left = Invoke-IsoSql -Tuples -Command @"
SELECT 'left_pub=' || (SELECT count(*) FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname IN ('inv_doc_save','inv_doc_submit','inv_doc_decide','inv_doc_cancel','inv_doc_post','inv_transfer_dispatch','inv_transfer_receive','inv_doc_list','inv_doc_get','inv_dn_list','inv_dn_get','inv_ledger','inv_available_serials','inv_pick_items','inv__with_users','inv_installation_complete','inv_recon_list','inv_recon_count','inv_recon_retry','inv_recon_dismiss'))
 || ';left_api=' || (SELECT count(*) FROM pg_proc WHERE pronamespace='inventory'::regnamespace AND (proname LIKE 'api\_doc%' OR proname LIKE 'api\_dn%' OR proname LIKE 'api\_transfer%' OR proname LIKE 'api\_recon%' OR proname IN ('api_installation_complete','api_ledger','api_available_serials','api_pick_items','install_run','install_enabled','install_gate_open','recon_open','recon_visible','make_delivery_note','write_lines','can_see_doc','doc_phase','doc_wh','doc_action','check_stock_warehouse')))
 || ';tables=' || (SELECT count(*) FROM pg_class WHERE relnamespace='inventory'::regnamespace AND relname IN ('delivery_note','usage_event','reconciliation'))
 || ';doc_cols=' || (SELECT count(*) FROM information_schema.columns WHERE table_schema='inventory' AND table_name='document' AND column_name IN ('recipient_name','recipient_ref','dispatched_at','dispatched_by'))
 || ';rules=' || (SELECT count(*) FROM inventory.permission_rule WHERE action IN ('transfer.approve','delivery_note.view'))
 || ';owner_grants=' || (SELECT count(*) FROM information_schema.column_privileges WHERE table_schema='public' AND grantee='inventory_owner' AND table_name IN ('bookings','inspection_reports','installers','booking_items'))
 || ';approval_via_known=' || (SELECT count(*) FROM pg_constraint WHERE conname='approval_decided_via_known')
 || ';guard_is_v146=' || (SELECT (prosrc NOT LIKE '%install_gate_open%')::text FROM pg_proc WHERE pronamespace='inventory'::regnamespace AND proname='document_guard');
"@
  "D6 after both undos: " + (($left -split "`r?`n" | Where-Object { $_ -like 'left_pub*' }) -join '')
  "D6 expected        : left_pub=0;left_api=0;tables=0;doc_cols=0;rules=0;owner_grants=0;approval_via_known=0;guard_is_v146=true"
  "D7 re-apply v149 -> " + (Try-Apply 'v149_inventory_documents.sql')
  "D8 re-apply v150 -> " + (Try-Apply 'v150_inventory_pir_reconciliation.sql')
  $d1 = Compare-Object $before (Get-InvFp)
  "D9 fingerprint after re-apply equals the fingerprint before the undos: " + ($(if ($d1) { "NO ($($d1.Count) differences)" } else { 'YES' }))
  if ($d1) { $d1 | Select-Object -First 20 | ForEach-Object { "   $($_.SideIndicator) $($_.InputObject)" } }
  return
}
if ($Part -eq 'C') {
  # v148 only: with history present the undo must refuse; with the disposable-database override it must
  # remove every v148 object, restore the v145 definitions, and re-applying v148 must restore the exact fingerprint.
  $before = Get-InvFp
  "C1 v148 undo with history present -> " + (Try-Apply 'v148_inventory_warehouse_management_undo.sql')
  $d0 = Compare-Object $before (Get-InvFp)
  "C2 refused undo changed nothing: " + ($(if ($d0) { "NO ($($d0.Count) differences)" } else { 'YES' }))
  $ov = Join-Path $env:TEMP 'inv_undo_override.sql'
  Set-Content $ov "SET inventory.undo_confirm = 'DESTROY INVENTORY HISTORY';" -Encoding ASCII
  try { Invoke-IsoSql -Files @($ov, (Join-Path $m 'v148_inventory_warehouse_management_undo.sql')) -AsRole postgres -SingleTransaction | Out-Null; "C3 v148 undo (override, disposable db) -> APPLIED" }
  catch { "C3 v148 undo (override) -> FAILED: " + ($_.Exception.Message -split "`n" | Where-Object { $_ -match 'ERROR' } | Select-Object -First 2) }
  finally { Remove-Item $ov -ErrorAction SilentlyContinue }
  $left = Invoke-IsoSql -Tuples -Command @"
SELECT 'left_pub_wrappers=' || (SELECT count(*) FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname IN ('inv_list_warehouses','inv_warehouse_detail','inv_create_warehouse','inv_edit_warehouse','inv_set_warehouse_active','inv_set_warehouse_stock','inv_list_assignments','inv_list_candidates','inv_list_permission_rules','inv_set_permission_rule','inv_list_items','inv_unmapped_products','inv_update_item','inv_get_settings','inv_audit_log','inv__user_names'))
 || ';left_api=' || (SELECT count(*) FROM pg_proc WHERE pronamespace='inventory'::regnamespace AND proname IN ('api_authorize','api_list_warehouses','api_warehouse_detail','api_create_warehouse','api_edit_warehouse','api_set_warehouse_active','api_set_warehouse_stock','api_list_assignments','api_list_permission_rules','api_set_permission_rule','api_list_items','api_unmapped_products','api_update_item','api_get_settings','api_audit_log','warehouse_json','has_any','ledger_item_guard','item_has_history'))
 || ';stock_enabled_col=' || (SELECT count(*) FROM information_schema.columns WHERE table_schema='inventory' AND table_name='item' AND column_name='stock_enabled')
 || ';v148_rules=' || (SELECT count(*) FROM inventory.permission_rule WHERE action IN ('warehouse.view','audit.view','permission.manage'))
 || ';guard_has_children=' || (SELECT (prosrc LIKE '%has_children%')::text FROM pg_proc WHERE pronamespace='inventory'::regnamespace AND proname='warehouse_guard')
 || ';my_access_permissions=' || (SELECT (prosrc LIKE '%permissions%')::text FROM pg_proc WHERE pronamespace='inventory'::regnamespace AND proname='api_my_access')
 || ';inv_owner_insert_policy=' || (SELECT count(*) FROM pg_policies WHERE tablename='warehouses' AND policyname='inv_owner_insert');
"@
  "C4 after undo: " + (($left -split "`r?`n" | Where-Object { $_ -like 'left_pub*' }) -join '')
  "C4 expected     : left_pub_wrappers=0;left_api=0;stock_enabled_col=0;v148_rules=0;guard_has_children=false;my_access_permissions=false;inv_owner_insert_policy=0  (v145 has no row for these rules)"
  "C5 re-apply v148 -> " + (Try-Apply 'v148_inventory_warehouse_management.sql')
  $d1 = Compare-Object $before (Get-InvFp)
  "C6 fingerprint after re-apply equals the fingerprint before the undo: " + ($(if ($d1) { "NO ($($d1.Count) differences)" } else { 'YES' }))
  if ($d1) { $d1 | Select-Object -First 20 | ForEach-Object { "   $($_.SideIndicator) $($_.InputObject)" } }
  return
}
if ($Part -eq 'A') {
  "A1 v146 undo with history -> " + (Try-Apply 'v146_inventory_stock_engine_undo.sql')
  "A2 v145 undo with v146 present -> " + (Try-Apply 'v145_inventory_foundation_undo.sql')
  return
}
$pre  = Get-Content (Join-Path $logs 'fingerprint-pre.txt')
$post = Get-Content (Join-Path $logs 'fingerprint-post.txt')
"B1 v146 undo (clean) -> " + (Try-Apply 'v146_inventory_stock_engine_undo.sql')
"B2 v145 undo (clean) -> " + (Try-Apply 'v145_inventory_foundation_undo.sql')
$d = Compare-Object $pre (Get-Fp)
"B3 fingerprint after both undos equals the pre-foundation fingerprint: " + ($(if ($d) { "NO ($($d.Count) differences)" } else { 'YES' }))
if ($d) { $d | Select-Object -First 20 | ForEach-Object { "   $($_.SideIndicator) $($_.InputObject)" } }
"B4 re-apply v145 -> " + (Try-Apply 'v145_inventory_foundation.sql')
"B5 re-apply v146 -> " + (Try-Apply 'v146_inventory_stock_engine.sql')
$d2 = Compare-Object $post (Get-Fp)
"B6 fingerprint after re-apply equals the post-foundation fingerprint: " + ($(if ($d2) { "NO ($($d2.Count) differences)" } else { 'YES' }))
if ($d2) { $d2 | Select-Object -First 20 | ForEach-Object { "   $($_.SideIndicator) $($_.InputObject)" } }

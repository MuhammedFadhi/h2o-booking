# Writes paste-ready SQL files for the Supabase SQL editor into an output folder OUTSIDE the repository.
# Reads migrations only; connects to nothing, changes nothing. Each file is wrapped in BEGIN/COMMIT.
#   powershell -File make-dev-bundles.ps1 -Out C:\Users\jithi\h2o-dev-sql
param([Parameter(Mandatory)][string] $Out)
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$Out = [IO.Path]::GetFullPath($Out)
if ($Out.StartsWith($repo, [StringComparison]::OrdinalIgnoreCase)) { throw 'Choose a folder outside the repository.' }
New-Item -ItemType Directory -Force $Out | Out-Null
$plan = @(
  @{ n = '10_v145_inventory_foundation';           f = 'v145_inventory_foundation.sql' },
  @{ n = '20_v146_inventory_stock_engine';         f = 'v146_inventory_stock_engine.sql' },
  @{ n = '30_v148_inventory_warehouse_management'; f = 'v148_inventory_warehouse_management.sql' },
  @{ n = '40_v149_inventory_documents';            f = 'v149_inventory_documents.sql' },
  @{ n = '50_v150_inventory_pir_reconciliation';   f = 'v150_inventory_pir_reconciliation.sql' },
  @{ n = '60_v151_inventory_generic_warehouses';   f = 'v151_inventory_generic_warehouses.sql' },
  @{ n = '70_v152_inventory_booking_stock_reversal'; f = 'v152_inventory_booking_stock_reversal.sql' },
  @{ n = '75_v153_inventory_master_approval';      f = 'v153_inventory_master_approval.sql' },
  @{ n = '76_v155_inventory_pir_units';            f = 'v155_inventory_pir_units.sql' },
  @{ n = '77_v156_create_product_permission';      f = 'v156_create_product_permission.sql' },
  @{ n = '78_v157_inventory_stock_visibility';      f = 'v157_inventory_stock_visibility.sql' },
  @{ n = '80_v147_hardening_AFTER_API_AND_PAGES';  f = 'v147_inventory_booking_hardening.sql'; gate = "SET inventory.v147_reviewed_and_approved = 'YES';" },
  @{ n = '90_v147_UNDO_only_if_needed';            f = 'v147_inventory_booking_hardening_undo.sql'; gate = "SET inventory.v147_undo_approved = 'YES';" }
)
foreach ($p in $plan) {
  $body = (Get-Content (Join-Path $repo "migrations\$($p.f)") -Raw) -replace "`r`n", "`n"
  $gate = if ($p.gate) { "$($p.gate)`n" } else { '' }
  $text = "-- $($p.f): paste into the DEV Supabase SQL editor and run once. Rollback: the matching _undo file.`nBEGIN;`n$gate$body`nCOMMIT;`n"
  [IO.File]::WriteAllText((Join-Path $Out "$($p.n).sql"), $text, (New-Object Text.UTF8Encoding($false)))
  "{0,-48} {1,8} bytes" -f "$($p.n).sql", $text.Length
}

# Rollback bundles (newest first). Same wrapping: BEGIN/COMMIT around the exact undo file. Each refuses by itself once inventory history exists.
$rb = Join-Path $Out 'rollback'
New-Item -ItemType Directory -Force $rb | Out-Null
$undo = @(
  @{ n = '000_undo_v157_stock_visibility';         f = 'v157_inventory_stock_visibility_undo.sql' },
  @{ n = '000_undo_v156_create_product';          f = 'v156_create_product_permission_undo.sql' },
  @{ n = '00_undo_v155_pir_units';               f = 'v155_inventory_pir_units_undo.sql' },
  @{ n = '01_undo_v153_master_approval';         f = 'v153_inventory_master_approval_undo.sql' },
  @{ n = '02_undo_v152_booking_stock_reversal';  f = 'v152_inventory_booking_stock_reversal_undo.sql' },
  @{ n = '03_undo_v151_generic_warehouses';      f = 'v151_inventory_generic_warehouses_undo.sql' },
  @{ n = '04_undo_v150_pir_reconciliation';      f = 'v150_inventory_pir_reconciliation_undo.sql' },
  @{ n = '05_undo_v149_documents';               f = 'v149_inventory_documents_undo.sql' },
  @{ n = '06_undo_v148_warehouse_management';    f = 'v148_inventory_warehouse_management_undo.sql' },
  @{ n = '07_undo_v146_stock_engine';            f = 'v146_inventory_stock_engine_undo.sql' },
  @{ n = '08_undo_v145_foundation';              f = 'v145_inventory_foundation_undo.sql' }
)
foreach ($p in $undo) {
  $body = (Get-Content (Join-Path $repo "migrations\$($p.f)") -Raw) -replace "`r`n", "`n"
  $text = "-- UNDO of $($p.f): run only to roll back, in file-number order (v155 first, v145 last). Refuses while inventory data exists.`nBEGIN;`n$body`nCOMMIT;`n"
  [IO.File]::WriteAllText((Join-Path $rb "$($p.n).sql"), $text, (New-Object Text.UTF8Encoding($false)))
  "rollback\{0,-40} {1,8} bytes" -f "$($p.n).sql", $text.Length
}

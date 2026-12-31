# Rebuilds the ISOLATED test database from the repo and applies the inventory foundation:
#   reset -> bootstrap -> baseline (v22..v144, see migration_order.txt) -> fingerprint (PRE)
#   -> v145 -> v146 -> fingerprint (POST) -> diff -> v148 -> v149 -> v150 -> v151 -> v152.
# v147 (booking hardening) is review-only and is deliberately NOT in this script.
# Talks to 127.0.0.1:54329 / h2o_inventory_test only (guard.sql re-verifies host, port,
# database and data directory inside every session).
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\common.ps1"
$logs = Join-Path $script:TestRoot 'logs'

& "$PSScriptRoot\apply-baseline.ps1" -Reset -Bootstrap -ContinueOnError
if ($LASTEXITCODE -ne 0) { throw 'Baseline had failures; stopping before the foundation.' }

function Get-Fingerprint([string] $outFile) {
  $raw = Invoke-IsoSql -Files (Join-Path $PSScriptRoot 'fingerprint.sql') -Tuples
  ($raw -split "`r?`n" | Where-Object { $_ -match '^[a-z._]+\|' } | Sort-Object) | Set-Content $outFile
}
Get-Fingerprint (Join-Path $logs 'fingerprint-pre.txt')

foreach ($m in 'v145_inventory_foundation.sql', 'v146_inventory_stock_engine.sql') {
  Invoke-IsoSql -Files (Join-Path $script:Repo "migrations\$m") -AsRole 'postgres' -SingleTransaction | Out-Null
  Write-Host "applied $m"
}
Get-Fingerprint (Join-Path $logs 'fingerprint-post.txt')

$pre  = Get-Content (Join-Path $logs 'fingerprint-pre.txt')
$post = Get-Content (Join-Path $logs 'fingerprint-post.txt')
$diff = Compare-Object $pre $post
$removed = @($diff | Where-Object SideIndicator -eq '<=' | ForEach-Object InputObject)
$added   = @($diff | Where-Object SideIndicator -eq '=>' | ForEach-Object InputObject)
Write-Host ("pre={0} post={1} removed/changed={2} added/changed={3}" -f $pre.Count, $post.Count, $removed.Count, $added.Count)
Write-Host '--- lines that CHANGED or DISAPPEARED (should only be the warehouses table definition):'
$removed | ForEach-Object { Write-Host "  - $_" }
Write-Host '--- lines ADDED, by kind:'
$added | Group-Object { ($_ -split '\|')[0] } | ForEach-Object { Write-Host ("  {0}: {1}" -f $_.Name, $_.Count) }
$added | Set-Content (Join-Path $logs 'fingerprint-added.txt')

# The application layers on top of the foundation (fingerprint-pre/post above stay "foundation only", which run-undo-check.ps1 -Part B uses).
foreach ($m in 'v148_inventory_warehouse_management.sql', 'v149_inventory_documents.sql', 'v150_inventory_pir_reconciliation.sql', 'v151_inventory_generic_warehouses.sql', 'v152_inventory_booking_stock_reversal.sql') {
  Invoke-IsoSql -Files (Join-Path $script:Repo "migrations\$m") -AsRole 'postgres' -SingleTransaction | Out-Null
  Write-Host "applied $m"
}

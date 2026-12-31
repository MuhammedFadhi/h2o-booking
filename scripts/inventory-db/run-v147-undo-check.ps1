# Rehearses the v147 rollback on the SCRATCH database only (127.0.0.1:54329, h2o_inventory_scratch):
#   A = fingerprint with v147 applied   -> undo -> C must equal the PRE-v147 structure of h2o_inventory_test (no v147)
#   -> re-apply v147 -> D must equal A.   Data rows are excluded (the databases hold different test data).
$ErrorActionPreference = 'Stop'
$out = Join-Path $env:TEMP 'v147-undo-check'; New-Item -ItemType Directory -Force $out | Out-Null
function Get-Struct([string] $db, [string] $file) {
  $env:ISO_DB = $db; . "$PSScriptRoot\common.ps1"
  $raw = Invoke-IsoSql -Files (Join-Path $PSScriptRoot 'fingerprint.sql') -Tuples
  $lines = ($raw -split "`r?`n") | Where-Object { $_ -match '\|' } | ForEach-Object { $_.Trim() } |
    Where-Object { $_ -notmatch '^(rows|data\.)' -and $_ -notmatch '^(func|grant|col)\|(inv_|.*inventory)' }
  $lines | Sort-Object | Set-Content $file -Encoding ASCII
  return $lines.Count
}
function Run-Gated([string] $db, [string] $flag, [string] $sqlFile) {
  $env:ISO_DB = $db; . "$PSScriptRoot\common.ps1"
  if ($script:PgDb -ne 'h2o_inventory_scratch') { throw 'rollback rehearsal must target the scratch database' }
  $tmp = Join-Path $env:TEMP 'v147_gated.sql'
  Set-Content $tmp ("SET $flag = 'YES';`n" + (Get-Content $sqlFile -Raw)) -Encoding UTF8
  try { Invoke-IsoSql -Files $tmp -AsRole 'postgres' -SingleTransaction | Out-Null } finally { Remove-Item $tmp -ErrorAction SilentlyContinue }
}
$env:ISO_DB = 'scratch'; . "$PSScriptRoot\common.ps1"; $mig = Join-Path $script:Repo 'migrations'
$n0 = Get-Struct ''        "$out\pre.txt"        # h2o_inventory_test = repo state without v147
$nA = Get-Struct 'scratch' "$out\A_with_v147.txt"
Run-Gated 'scratch' 'inventory.v147_undo_approved' "$mig\v147_inventory_booking_hardening_undo.sql"
$nC = Get-Struct 'scratch' "$out\C_after_undo.txt"
Run-Gated 'scratch' 'inventory.v147_reviewed_and_approved' "$mig\v147_inventory_booking_hardening.sql"
$nD = Get-Struct 'scratch' "$out\D_reapplied.txt"
"lines: pre=$n0 A=$nA C=$nC D=$nD"
$d1 = Compare-Object (Get-Content "$out\pre.txt") (Get-Content "$out\C_after_undo.txt")
$d2 = Compare-Object (Get-Content "$out\A_with_v147.txt") (Get-Content "$out\D_reapplied.txt")
$dv = Compare-Object (Get-Content "$out\pre.txt") (Get-Content "$out\A_with_v147.txt")
"v147 changes vs pre (expected policy/trigger/func lines only): $(@($dv).Count)"; $dv | ForEach-Object { "  $($_.SideIndicator) $($_.InputObject)" }
"undo vs pre differences: $(@($d1).Count)"; $d1 | ForEach-Object { "  $($_.SideIndicator) $($_.InputObject)" }
"re-apply vs original differences: $(@($d2).Count)"; $d2 | ForEach-Object { "  $($_.SideIndicator) $($_.InputObject)" }
$env:ISO_DB = ''

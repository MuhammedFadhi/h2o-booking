# Backup / restore rehearsal on the ISOLATED cluster only (127.0.0.1:54329). Dumps h2o_inventory_clean (read-only),
# restores it into a NEW database h2o_inventory_restorecheck and compares the full fingerprint (structure, policies,
# functions, grants, row counts, warehouse + product data). Refuses to run if that database already exists.
$ErrorActionPreference = 'Stop'
$env:ISO_DB = 'clean'; . "$PSScriptRoot\common.ps1"; Test-IsolatedCluster
$bin = $script:PgBin; $h = @('-h',$script:PgHost,'-p',$script:PgPort,'-U',$script:PgAdmin,'-w')
$dump = Join-Path $env:TEMP 'h2o_inventory_clean.dump'; $new = 'h2o_inventory_restorecheck'
$exists = & "$bin\psql.exe" @h -d h2o_inventory_clean -X -At -c "SELECT count(*) FROM pg_database WHERE datname='$new'"
if ($exists.Trim() -ne '0') { throw "$new already exists; refusing" }
& "$bin\pg_dump.exe" @h -d h2o_inventory_clean -Fc -f $dump; if ($LASTEXITCODE) { throw 'pg_dump failed' }
"dump bytes: $((Get-Item $dump).Length)"
& "$bin\psql.exe" @h -d h2o_inventory_clean -X -c "CREATE DATABASE $new TEMPLATE template0" | Out-Null; if ($LASTEXITCODE) { throw 'create db failed' }
& "$bin\pg_restore.exe" @h -d $new --exit-on-error $dump 2>&1 | Select-Object -Last 5; "restore exit: $LASTEXITCODE"
$fp = Join-Path $PSScriptRoot 'fingerprint.sql'; $fpi = Join-Path $PSScriptRoot 'fingerprint_inventory.sql'
foreach ($d in 'h2o_inventory_clean', $new) {
  foreach ($f in @($fp, $fpi)) {
    $o = & "$bin\psql.exe" @h -d $d -X -At -f $f
    $o | Sort-Object | Set-Content (Join-Path $env:TEMP ("fp_{0}_{1}.txt" -f $d, (Split-Path $f -Leaf))) -Encoding ASCII
  }
}
foreach ($f in 'fingerprint.sql','fingerprint_inventory.sql') {
  $a = Get-Content (Join-Path $env:TEMP "fp_h2o_inventory_clean_$f.txt"); $b = Get-Content (Join-Path $env:TEMP "fp_${new}_$f.txt")
  $diff = @(Compare-Object $a $b)
  "$f : lines clean=$($a.Count) restored=$($b.Count) differences=$($diff.Count)"; $diff | Select-Object -First 10 | ForEach-Object { "  $($_.SideIndicator) $($_.InputObject)" }
}
Remove-Item $dump -ErrorAction SilentlyContinue

# Runs the inventory foundation tests against the ISOLATED test database only.
#   1. foundation_tests.sql  - one transaction, rolled back (nothing stays)
#   2. concurrency test      - committed fixtures + parallel psql sessions (needs real concurrency)
# Output: RESULT lines, a summary, and a non-zero exit code if anything failed.
param([switch] $SkipConcurrency, [string] $Suite)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\common.ps1"
$results = New-Object System.Collections.Generic.List[object]
function Add-Result($name, $ok, $detail) { $results.Add([pscustomobject]@{ Name = $name; Ok = $ok; Detail = $detail }) }

# ---- 1. rolled-back suites (helpers + fixtures + suite + ROLLBACK; nothing stays) ----
$suites = @('foundation_tests', 'warehouse_mgmt_tests', 'documents_tests', 'pir_tests', 'access_tests', 'approval_v153_tests')
if ($Suite) { $suites = @($Suite) }
$tdir = Join-Path $PSScriptRoot 'tests'
foreach ($suite in $suites) {
  $composed = Join-Path $env:TEMP ("inv_suite_{0}.sql" -f $suite)
  $text = (Get-Content (Join-Path $tdir '_helpers.sql') -Raw) + "`n" + (Get-Content (Join-Path $tdir '_fixtures.sql') -Raw) + "`n" +
          (Get-Content (Join-Path $tdir "$suite.sql") -Raw) + "`nROLLBACK;`n"
  Set-Content -Path $composed -Value $text -Encoding UTF8
  try { $out = Invoke-IsoSql -Files $composed } finally { Remove-Item $composed -ErrorAction SilentlyContinue }
  foreach ($line in ($out -split "`r?`n")) {
    if ($line -match 'RESULT\|(PASS|FAIL)\|([^|]*)\|(.*)$') { Add-Result $Matches[2] ($Matches[1] -eq 'PASS') $Matches[3] }
  }
  $out | Set-Content (Join-Path $script:TestRoot "logs\$suite-last.txt")
}

# ---- 2. concurrency ------------------------------------------------------------
if (-not $SkipConcurrency) {
  # every run uses its own suffix for warehouses, items, serials and document keys, so the stage can be repeated on one database
  $tag = (Get-Date).ToString('ddHHmmss')
  function Invoke-TaggedSql([string] $name) {
    $tmp = Join-Path $env:TEMP ("inv_conc_{0}_{1}.sql" -f $name, $tag)
    (Get-Content (Join-Path $PSScriptRoot "tests\$name.sql") -Raw).Replace('@@TAG@@', $tag) | Set-Content -Path $tmp -Encoding UTF8
    try { return Invoke-IsoSql -Files $tmp -SingleTransaction } finally { Remove-Item $tmp -ErrorAction SilentlyContinue }
  }
  Invoke-TaggedSql 'concurrency_setup' | Out-Null
  $psql = Join-Path $script:PgBin 'psql.exe'
  function Start-Workers([string[]] $keys) {
    $go = (Get-Date).ToUniversalTime().AddSeconds(6).ToString('yyyy-MM-dd HH:mm:ss.fff+00')
    $jobs = foreach ($k in $keys) {
      Start-Job -ArgumentList $psql, $script:PgHost, $script:PgPort, $script:PgAdmin, $script:PgDb, $script:GuardFile,
                (Join-Path $PSScriptRoot 'tests\concurrency_worker.sql'), $k, $go, $env:PGPASSFILE -ScriptBlock {
        param($psql, $h, $p, $u, $db, $guard, $worker, $key, $go, $passfile)
        $env:PGPASSFILE = $passfile
        $o = & $psql -h $h -p $p -U $u -d $db -X -w -v ON_ERROR_STOP=1 -v "doc_key=$key" -v "go=$go" -f $guard -f $worker 2>&1 | ForEach-Object { "$_" }
        $o -join "`n"
      }
    }
    $jobs | Wait-Job | Out-Null
    $o = $jobs | Receive-Job
    $jobs | Remove-Job
    return $o
  }
  # 2a. eight different documents compete for 10 units (3 each): at most 3 may succeed
  $o1 = Start-Workers (1..8 | ForEach-Object { "conc-gin-$_-$tag" })
  $ok1 = @($o1 | Where-Object { $_ -match 'WORKER_RESULT' }).Count
  $short1 = @($o1 | Where-Object { $_ -match 'Not enough stock' }).Count
  Add-Result '10.01 8 parallel issues of 3 against 10 units: exactly 3 succeed' ($ok1 -eq 3) "succeeded=$ok1 refused-for-stock=$short1"
  Add-Result '10.02 the other 5 are refused with a clear stock error' ($short1 -eq 5) "refused=$short1"
  $chk = Invoke-IsoSql -Tuples -Command @"
SELECT 'bal=' || coalesce((SELECT b.on_hand::text FROM inventory.balance b JOIN inventory.item i ON i.id=b.item_id WHERE i.sku='CONC-1-$tag' AND b.bucket='available'),'none')
  || ';ledger=' || (SELECT count(*) FROM inventory.ledger l JOIN inventory.item i ON i.id=l.item_id WHERE i.sku='CONC-1-$tag')
  || ';neg=' || (SELECT count(*) FROM inventory.balance WHERE on_hand < 0)
  || ';diff=' || (SELECT count(*) FROM inventory.ledger_differences());
"@
  $chk = ($chk -split "`r?`n" | Where-Object { $_ -like 'bal=*' } | Select-Object -First 1)
  Add-Result '10.03 final stock is 1 (10 - 3x3), never negative' ($chk -match 'bal=1\.000;') $chk
  Add-Result '10.04 ledger has exactly 1 receipt + 3 issues for that item' ($chk -match 'ledger=4;') $chk
  Add-Result '10.05 ledger and balances agree after the race' ($chk -match 'diff=0' -and $chk -match 'neg=0') $chk

  # 2b. the SAME document posted by eight sessions at once: one deduction only
  $o2 = Start-Workers (1..8 | ForEach-Object { "conc-dup-$tag" })
  $fresh = @($o2 | Where-Object { $_ -match 'replayed=false' }).Count
  $rep   = @($o2 | Where-Object { $_ -match 'replayed=true' }).Count
  Add-Result '10.06 same document posted by 8 sessions: exactly one real posting' ($fresh -eq 1) "fresh=$fresh replayed=$rep"
  Add-Result '10.07 the other 7 are replays (no error, no second deduction)' ($rep -eq 7) "fresh=$fresh replayed=$rep"
  $chk2 = Invoke-IsoSql -Tuples -Command @"
SELECT 'bal=' || (SELECT b.on_hand::text FROM inventory.balance b JOIN inventory.item i ON i.id=b.item_id WHERE i.sku='CONC-2-$tag' AND b.bucket='available')
  || ';docledger=' || (SELECT count(*) FROM inventory.ledger l JOIN inventory.document d ON d.id=l.document_id WHERE d.posting_key='conc-dup-$tag')
  || ';diff=' || (SELECT count(*) FROM inventory.ledger_differences());
"@
  $chk2 = ($chk2 -split "`r?`n" | Where-Object { $_ -like 'bal=*' } | Select-Object -First 1)
  Add-Result '10.08 stock fell once: 5 - 2 = 3' ($chk2 -match 'bal=3\.000;') $chk2
  Add-Result '10.09 exactly one ledger line for that document' ($chk2 -match 'docledger=1;') $chk2
  Add-Result '10.10 ledger and balances agree' ($chk2 -match 'diff=0') $chk2

  # 2c. the public API path (inventory.api_*): eight sessions race on dispatch, receipt and post of the SAME documents
  $setup2 = Invoke-TaggedSql 'concurrency_setup2'
  $ids = [regex]::Match(($setup2 -join "`n"), 'IDS\|st1=([0-9a-f-]{36})\|st2=([0-9a-f-]{36})\|grn=([0-9a-f-]{36})')
  if (-not $ids.Success) { throw "concurrency_setup2.sql did not report its document ids:`n$setup2" }
  $st1 = $ids.Groups[1].Value; $st2 = $ids.Groups[2].Value; $grn = $ids.Groups[3].Value
  function Start-Workers2($specs) {
    $go = (Get-Date).ToUniversalTime().AddSeconds(6).ToString('yyyy-MM-dd HH:mm:ss.fff+00')
    $jobs = foreach ($s in $specs) {
      Start-Job -ArgumentList $psql, $script:PgHost, $script:PgPort, $script:PgAdmin, $script:PgDb, $script:GuardFile,
                (Join-Path $PSScriptRoot 'tests\concurrency_worker2.sql'), $s.op, $s.doc, $s.key, $go, $env:PGPASSFILE, $tag -ScriptBlock {
        param($psql, $h, $p, $u, $db, $guard, $worker, $op, $doc, $key, $go, $passfile, $tag)
        $env:PGPASSFILE = $passfile
        $o = & $psql -h $h -p $p -U $u -d $db -X -w -v ON_ERROR_STOP=1 -v "op=$op" -v "doc_id=$doc" -v "rkey=$key" -v "tag=$tag" -v "go=$go" -f $guard -f $worker 2>&1 | ForEach-Object { "$_" }
        $o -join "`n"
      }
    }
    $jobs | Wait-Job | Out-Null
    $o = $jobs | Receive-Job
    $jobs | Remove-Job
    return $o
  }
  function Get-Facts([string] $sql) {
    $r = Invoke-IsoSql -Tuples -Command $sql
    return (($r -split "`r?`n") | Where-Object { $_ -like 'F|*' } | Select-Object -First 1)
  }
  $balSql = "SELECT coalesce((SELECT sum(b.on_hand) FROM inventory.balance b JOIN inventory.item i ON i.id=b.item_id JOIN public.warehouses w ON w.id=b.warehouse_id WHERE i.sku='CONC-3-$tag' AND w.name='{0}-$tag' AND b.bucket='{1}'),0)"

  $o3 = Start-Workers2 (1..8 | ForEach-Object { @{ op = 'dispatch'; doc = $st1; key = '-' } })
  $fresh3 = @($o3 | Where-Object { $_ -match 'replayed=false' }).Count; $rep3 = @($o3 | Where-Object { $_ -match 'replayed=true' }).Count; $err3 = @($o3 | Where-Object { $_ -match 'ERROR:' }).Count
  Add-Result '10.11 same transfer dispatched by 8 sessions: exactly one real dispatch, 7 replays, no error' ($fresh3 -eq 1 -and $rep3 -eq 7 -and $err3 -eq 0) "fresh=$fresh3 replayed=$rep3 errors=$err3"
  $f = Get-Facts ("SELECT 'F|out=' || (SELECT count(*) FROM inventory.document WHERE posting_key = 'xfer-out:$st1')" +
    " || ';availA=' || ($($balSql -f 'ZZ-CONC-A','available')) || ';transitB=' || ($($balSql -f 'ZZ-CONC-B','in_transit'))" +
    " || ';serTransit=' || (SELECT count(*) FROM inventory.serial_unit WHERE serial_no IN ('CS1-$tag','CS2-$tag') AND state='in_transit')" +
    " || ';diff=' || (SELECT count(*) FROM inventory.ledger_differences()) || ';neg=' || (SELECT count(*) FROM inventory.balance WHERE on_hand < 0);")
  Add-Result '10.12 one movement document, stock left A once (10-4-3=3), 7 in transit to B (4+3), both serials in transit' ($f -match 'out=1;' -and $f -match 'availA=3(\.0+)?;' -and $f -match 'transitB=7(\.0+)?;' -and $f -match 'serTransit=2;') $f
  Add-Result '10.13 ledger and balances agree, nothing negative' ($f -match 'diff=0;neg=0') $f

  $o4 = Start-Workers2 (1..8 | ForEach-Object { @{ op = 'receive'; doc = $st1; key = 'conc-rcpt' } })
  $fresh4 = @($o4 | Where-Object { $_ -match 'replayed=false' }).Count; $rep4 = @($o4 | Where-Object { $_ -match 'replayed=true' }).Count; $err4 = @($o4 | Where-Object { $_ -match 'ERROR:' }).Count
  Add-Result '10.14 same receipt (same key) sent by 8 sessions: one real receipt, 7 replays, no error' ($fresh4 -eq 1 -and $rep4 -eq 7 -and $err4 -eq 0) "fresh=$fresh4 replayed=$rep4 errors=$err4"
  $f = Get-Facts ("SELECT 'F|in=' || (SELECT count(*) FROM inventory.document WHERE posting_key LIKE 'xfer-in:${st1}:%')" +
    " || ';availB=' || ($($balSql -f 'ZZ-CONC-B','available')) || ';transitB=' || ($($balSql -f 'ZZ-CONC-B','in_transit'))" +
    " || ';serInB=' || (SELECT count(*) FROM inventory.serial_unit u JOIN public.warehouses w ON w.id=u.warehouse_id WHERE u.serial_no IN ('CS1-$tag','CS2-$tag') AND u.state='in_stock' AND w.name='ZZ-CONC-B-$tag')" +
    " || ';st1=' || (SELECT status FROM inventory.document WHERE id = '$st1') || ';diff=' || (SELECT count(*) FROM inventory.ledger_differences());")
  Add-Result '10.15 exactly one receipt document, B holds 4 available, 3 still in transit (the other transfer), both serials in stock in B, transfer complete' ($f -match 'in=1;' -and $f -match 'availB=4(\.0+)?;' -and $f -match 'transitB=3(\.0+)?;' -and $f -match 'serInB=2;' -and $f -match 'st1=posted;') $f
  Add-Result '10.16 ledger and balances agree after the receipt race' ($f -match 'diff=0') $f

  $o5 = Start-Workers2 (1..8 | ForEach-Object { @{ op = 'receive'; doc = $st2; key = "conc-rk-$_" } })
  $ok5 = @($o5 | Where-Object { $_ -match 'WORKER2\|receive' }).Count; $err5 = @($o5 | Where-Object { $_ -match 'ERROR:' }).Count
  Add-Result '10.17 8 sessions each receive the SAME transfer with a DIFFERENT key: exactly one succeeds, 7 are refused (no double addition)' ($ok5 -eq 1 -and $err5 -eq 7) "succeeded=$ok5 refused=$err5"
  $f = Get-Facts ("SELECT 'F|in=' || (SELECT count(*) FROM inventory.document WHERE posting_key LIKE 'xfer-in:${st2}:%')" +
    " || ';availB=' || ($($balSql -f 'ZZ-CONC-B','available')) || ';transitB=' || ($($balSql -f 'ZZ-CONC-B','in_transit'))" +
    " || ';diff=' || (SELECT count(*) FROM inventory.ledger_differences()) || ';neg=' || (SELECT count(*) FROM inventory.balance WHERE on_hand < 0);")
  Add-Result '10.18 one receipt document, B holds 7 available (4+3), nothing left in transit, ledger agrees, nothing negative' ($f -match 'in=1;' -and $f -match 'availB=7(\.0+)?;' -and $f -match 'transitB=0(\.0+)?;' -and $f -match 'diff=0;neg=0') $f

  $o6 = Start-Workers2 (1..8 | ForEach-Object { @{ op = 'post'; doc = $grn; key = '-' } })
  $fresh6 = @($o6 | Where-Object { $_ -match 'replayed=false' }).Count; $rep6 = @($o6 | Where-Object { $_ -match 'replayed=true' }).Count; $err6 = @($o6 | Where-Object { $_ -match 'ERROR:' }).Count
  Add-Result '10.19 same approved GRN posted by 8 sessions: one real posting, 7 replays, no error' ($fresh6 -eq 1 -and $rep6 -eq 7 -and $err6 -eq 0) "fresh=$fresh6 replayed=$rep6 errors=$err6"
  $f = Get-Facts ("SELECT 'F|availA=' || ($($balSql -f 'ZZ-CONC-A','available')) || ';ledger=' || (SELECT count(*) FROM inventory.ledger l WHERE l.document_id = '$grn')" +
    " || ';diff=' || (SELECT count(*) FROM inventory.ledger_differences());")
  Add-Result '10.20 stock in A rose once (3+7=10) with one ledger line for the GRN, and the ledger agrees' ($f -match 'availA=10(\.0+)?;' -and $f -match 'ledger=1;' -and $f -match 'diff=0') $f

  # leave the module off again, and remove the two committed test "master" accounts
  Invoke-IsoSql -Command "SET ROLE inventory_owner; UPDATE inventory.setting SET state = 'off';" | Out-Null
  Invoke-IsoSql -Command "DELETE FROM public.owner_emails WHERE email IN ('conc-m1@test.local','conc-m2@test.local');" | Out-Null
}

# ---- summary --------------------------------------------------------------------
$results | ForEach-Object { '{0}  {1}{2}' -f ($(if ($_.Ok) { 'PASS' } else { 'FAIL' })), $_.Name, $(if (-not $_.Ok) { "   <- $($_.Detail)" } else { '' }) }
$fail = @($results | Where-Object { -not $_.Ok }).Count
Write-Host ("`nTOTAL {0}   PASS {1}   FAIL {2}" -f $results.Count, ($results.Count - $fail), $fail)
if ($fail) { exit 1 }

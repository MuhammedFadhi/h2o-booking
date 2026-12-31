# Runs H2O's EXISTING command-line regression scripts (rbac-check, workflow-check, staff-check, customer-self-check, analytics-*) against the
# ISOLATED scratch stack, WITHOUT editing them and without putting any secret into the repository:
#   * the repository is copied (no .git, no node_modules) to <test cluster folder>\api\legacy ; that copy is rebuilt on every run
#   * in the COPY only, the shared local port 8787 is replaced by the isolated web port 18787
#   * the copy gets its own local-backend\.env and .dev.vars generated from the isolated secrets (never printed)
# Needs the isolated stack running against the scratch database (ISO_DB=scratch setup-realapi.ps1 / start-realapi.ps1).
$ErrorActionPreference = 'Stop'
$env:ISO_DB = 'scratch'
. "$PSScriptRoot\..\common.ps1"
Test-IsolatedCluster
if ($script:PgDb -ne 'h2o_inventory_scratch') { throw 'scratch database required' }
foreach ($p in 13100,19100,18787) { if (-not (Get-NetTCPConnection -State Listen -LocalPort $p -ErrorAction SilentlyContinue)) { throw "isolated stack is not running (port $p)" } }
$api = Join-Path $script:TestRoot 'api'; $legacy = Join-Path $api 'legacy'
$sec = Get-Content (Join-Path $api 'secrets.json') -Raw | ConvertFrom-Json
$tok = Get-Content (Join-Path $api 'tokens.json') -Raw | ConvertFrom-Json
$be  = Get-Content (Join-Path $api 'backend\.env') -Raw
if ($legacy -notlike "$($script:TestRoot)\api\legacy") { throw 'unexpected legacy path' }
if (Test-Path $legacy) { Remove-Item $legacy -Recurse -Force }
New-Item -ItemType Directory -Force -Path $legacy | Out-Null
& robocopy $script:Repo $legacy /E /XD .git node_modules /NFL /NDL /NJH /NJS /NP | Out-Null
foreach ($f in (Get-ChildItem (Join-Path $legacy 'scripts') -Recurse -Filter *.js)) {
  $t = Get-Content $f.FullName -Raw; if ($t -match '8787') { [IO.File]::WriteAllText($f.FullName, ($t -replace '127\.0\.0\.1:8787','127.0.0.1:18787'), (New-Object Text.UTF8Encoding($false))) }
}
# the Cloudflare worker (copy only) hard-codes the SHARED local ports 3100 / 9100; point the copy at the isolated 13100 / 19100
$w = Join-Path $legacy 'worker\index.js'
$wt = Get-Content $w -Raw; [IO.File]::WriteAllText($w, ($wt -replace '127\.0\.0\.1:3100','127.0.0.1:13100' -replace '127\.0\.0\.1:9100','127.0.0.1:19100'), (New-Object Text.UTF8Encoding($false)))
$otp = [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes('otp|' + $sec.customer))).Replace('-','').ToLower()
($be.TrimEnd() + "`nH2O_SERVICE_ROLE_KEY=$($tok.service)`nH2O_ANON_KEY=$($tok.anon)`nH2O_TEST_PASSWORD=$($sec.testPw)`nH2O_WRANGLER_PORT=18787`nH2O_APP_BASE_URL=http://127.0.0.1:18787`n") | Set-Content (Join-Path $legacy 'local-backend\.env') -Encoding ASCII
"CUSTOMER_TOKEN_SECRET=$($sec.customer)`nOTP_HASH_SECRET=$otp`nSMS_DRY_RUN=1`nWHATSAPP_DRY_RUN=1`nLLM_DRY_RUN=1`nSUPABASE_URL=http://127.0.0.1:18787`nSUPABASE_SERVICE_ROLE_KEY=$($tok.service)`n" | Set-Content (Join-Path $legacy '.dev.vars') -Encoding ASCII

$env:NODE_PATH = 'C:\Users\jithi\h2o-booking\local-backend\node_modules;C:\Users\jithi\h2o-booking\node_modules'
$env:H2O_APP_BASE_URL = 'http://127.0.0.1:18787'
$ErrorActionPreference = "Continue"   # native stderr (Node warnings) must not abort the run
Push-Location $legacy
try {
  "== create the standard local test accounts in the SCRATCH database (idempotent)"
  & node local-backend\scripts\create_test_accounts.js 2>&1 | ForEach-Object { "$_" } | Select-Object -Last 3
  foreach ($s in 'rbac-check.js','workflow-check.js','staff-check.js','customer-self-check.js','analytics-accuracy-check.js','analytics-drilldown-check.js') {
    "== $s"
    $out = & node (Join-Path 'scripts' $s) 2>&1 | ForEach-Object { "$_" }
    $code = $LASTEXITCODE
    ($out | Where-Object { $_ -match 'FAIL|SKIP|checks passed|ALL CHECKS|passed|failed|Error' } | Select-Object -Last 14) | ForEach-Object { if ($_.Length -gt 260) { $_.Substring(0,260) } else { $_ } }
    "-> $s exit code $code"
  }
} finally { Pop-Location }

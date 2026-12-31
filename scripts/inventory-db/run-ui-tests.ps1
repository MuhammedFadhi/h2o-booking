# Browser test of the Inventory UI against the ISOLATED database only (see ui/ui-harness.mjs for what is and is not covered).
# Needs Node and Playwright; it uses the Playwright install of the ORIGINAL H2O working tree (no install, no server, no network).
param([string] $PlaywrightRoot = 'C:\Users\jithi\h2o-booking', [switch] $WithBaseline, [string] $Script = 'ui\ui-harness.mjs')
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\common.ps1"
Test-IsolatedCluster
$env:PW_ROOT   = $PlaywrightRoot
$env:REPO_ROOT = $script:Repo
$env:SHOT_DIR  = Join-Path $script:TestRoot 'logs\ui-screenshots'
$env:PGHOST = $script:PgHost; $env:PGPORT = "$($script:PgPort)"; $env:PGUSER = $script:PgAdmin; $env:PGDATABASE = $script:PgDb
$env:PSQL = Join-Path $script:PgBin 'psql.exe'; $env:GUARD_FILE = $script:GuardFile
$tmp = $null
if ($WithBaseline) {
  # the dashboard as it was before the inventory edits (git HEAD), written next to it so relative paths resolve
  $tmp = Join-Path $script:Repo 'admin\_baseline_dashboard_tmp.html'
  git -C $script:Repo show 'HEAD:admin/dashboard.html' | Set-Content -Path $tmp -Encoding UTF8
  $env:BASELINE_HTML = $tmp
}
try { & node (Join-Path $PSScriptRoot $Script) } finally { if ($tmp) { Remove-Item $tmp -ErrorAction SilentlyContinue } }
exit $LASTEXITCODE

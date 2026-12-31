# Prepares the isolated real-API stack for the database chosen by ISO_DB (scratch, clean or devlike): setup (writes the stack
# configuration for that database, adds the h2o_authenticator login objects) and the test accounts. Secrets stay outside the repo.
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\..\common.ps1"
if ($script:PgDb -notin 'h2o_inventory_scratch','h2o_inventory_clean','h2o_inventory_devlike') { throw 'choose scratch, clean or devlike' }
& "$PSScriptRoot\setup-realapi.ps1"
$api = Join-Path $script:TestRoot 'api'
$env:RA_SECRETS = Join-Path $api 'secrets.json'
$env:BCRYPT_PATH = 'C:\Users\jithi\h2o-booking\local-backend\node_modules\bcryptjs'
$sql = Join-Path $env:TEMP 'ra_seed.sql'
& node (Join-Path $PSScriptRoot 'seed-users.mjs') | Set-Content $sql -Encoding ASCII
try { Invoke-IsoSql -Files $sql | Out-Null; "test accounts ready in $($script:PgDb)" } finally { Remove-Item $sql -ErrorAction SilentlyContinue }

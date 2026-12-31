# One-time, additive setup for the ISOLATED real-API test stack. Creates files only OUTSIDE the repository
# (C:\Users\jithi\h2o-inventory-testdb\api) and adds a few objects to the ISOLATED database (see realapi-db.sql).
# Never touches port 5432, the shared local stack (3100/9100/8787), Docker, or any live project. Secrets are generated here,
# written only to files under the api folder, and never printed.
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\..\common.ps1"
Test-IsolatedCluster
$api = Join-Path $script:TestRoot 'api'
$be  = Join-Path $api 'backend'
$origLB = 'C:\Users\jithi\h2o-booking\local-backend'      # read-only source of postgrest.exe and node_modules
$repoLB = Join-Path $script:Repo 'local-backend'
New-Item -ItemType Directory -Force -Path $api, $be, (Join-Path $be 'scripts'), (Join-Path $be 'storage') | Out-Null

if (-not (Test-Path (Join-Path $api 'postgrest.exe'))) { Copy-Item (Join-Path $origLB 'bin\postgrest.exe') (Join-Path $api 'postgrest.exe') }
foreach ($f in 'server.js','auth.js','db.js','jwt.js','storage.js','package.json') { Copy-Item (Join-Path $repoLB $f) (Join-Path $be $f) -Force }
Copy-Item (Join-Path $repoLB 'scripts\_loadenv.js') (Join-Path $be 'scripts\_loadenv.js') -Force

$secretsFile = Join-Path $api 'secrets.json'
if (-not (Test-Path $secretsFile)) {
  function New-Secret([int] $n) { $b = New-Object byte[] $n; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); ([Convert]::ToBase64String($b) -replace '[^A-Za-z0-9]', '').Substring(0, [Math]::Min(40, $n)) }
  $s = [ordered]@{ jwt = (New-Secret 64); authPw = (New-Secret 64); customer = (New-Secret 64); testPw = ((New-Secret 64) + 'aA1!') }
  $s | ConvertTo-Json | Set-Content $secretsFile -Encoding ASCII
}
$sec = Get-Content $secretsFile -Raw | ConvertFrom-Json

# database objects + the login role's password (statement text is not logged by this cluster: log_statement defaults to none)
Invoke-IsoSql -Files (Join-Path $PSScriptRoot 'realapi-db.sql') | Out-Null
Invoke-IsoSql -Command ("ALTER ROLE h2o_authenticator PASSWORD '" + $sec.authPw + "';") | Out-Null

@"
H2O_PG_HOST=127.0.0.1
H2O_PG_PORT=54329
H2O_PG_DATABASE=$($script:PgDb)
H2O_PG_APP_USER=h2o_authenticator
H2O_PG_APP_PASSWORD=$($sec.authPw)
H2O_JWT_SECRET=$($sec.jwt)
H2O_BACKEND_PORT=19100
H2O_POSTGREST_PORT=13100
"@ | Set-Content (Join-Path $be '.env') -Encoding ASCII
# the backend's _loadenv.js regex does not match lines that end in CR: store the file with LF only
[IO.File]::WriteAllText((Join-Path $be '.env'), ([IO.File]::ReadAllText((Join-Path $be '.env')) -replace "`r`n", "`n"), (New-Object Text.UTF8Encoding($false)))

@"
db-uri = "postgres://h2o_authenticator:$($sec.authPw)@127.0.0.1:54329/$($script:PgDb)"
db-schemas = "public"
db-anon-role = "anon"
db-pool = 10
jwt-secret = "$($sec.jwt)"
server-host = "127.0.0.1"
server-port = 13100
log-level = "error"
"@ | Set-Content (Join-Path $api 'postgrest.conf') -Encoding ASCII

# anon + service tokens signed with the isolated secret (10 years); jwt.js is the same signer the auth stand-in uses
$env:RA_JWT = $sec.jwt
$tok = node -e "const j=require(process.argv[1]);const n=Math.floor(Date.now()/1000);const t=r=>j.sign({role:r,iss:'h2o-local-pg',iat:n,exp:n+315360000},process.env.RA_JWT);console.log(JSON.stringify({anon:t('anon'),service:t('service_role')}))" (Join-Path $be 'jwt.js')
Remove-Item Env:RA_JWT
$tok | Set-Content (Join-Path $api 'tokens.json') -Encoding ASCII
'setup complete (no secret printed). Files: ' + ((Get-ChildItem $api -Recurse -File | Measure-Object).Count) + ' under ' + $api

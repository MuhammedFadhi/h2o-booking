# Starts the three ISOLATED real-API processes on 127.0.0.1:13100 (PostgREST), :19100 (auth+storage stand-in), :18787 (web+proxy).
# Refuses to start if any of those ports (or 8787/3100/9100, the shared stack's) is in use, or if the isolated cluster check fails.
# Every PID started here is written to api\pids.json; stop-realapi.ps1 stops exactly those. Does NOT use Docker or wrangler.
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\..\common.ps1"
Test-IsolatedCluster
$api = Join-Path $script:TestRoot 'api'; $be = Join-Path $api 'backend'
foreach ($f in 'postgrest.exe','postgrest.conf','secrets.json','tokens.json') { if (-not (Test-Path (Join-Path $api $f))) { throw "missing $f - run setup-realapi.ps1 first" } }
foreach ($p in 13100,19100,18787) { if (Get-NetTCPConnection -State Listen -LocalPort $p -ErrorAction SilentlyContinue) { throw "port $p is already in use; not starting" } }
$sec = Get-Content (Join-Path $api 'secrets.json') -Raw | ConvertFrom-Json
$tok = Get-Content (Join-Path $api 'tokens.json') -Raw | ConvertFrom-Json
$pids = [ordered]@{}
$logs = Join-Path $api 'logs'; New-Item -ItemType Directory -Force -Path $logs | Out-Null

$p1 = Start-Process -FilePath (Join-Path $api 'postgrest.exe') -ArgumentList (Join-Path $api 'postgrest.conf') -WorkingDirectory $api -WindowStyle Hidden -PassThru -RedirectStandardError (Join-Path $logs 'postgrest.err.log') -RedirectStandardOutput (Join-Path $logs 'postgrest.out.log')
$pids.postgrest = $p1.Id

$env:NODE_PATH = 'C:\Users\jithi\h2o-booking\local-backend\node_modules'
$p2 = Start-Process -FilePath 'node' -ArgumentList 'server.js' -WorkingDirectory $be -WindowStyle Hidden -PassThru -RedirectStandardError (Join-Path $logs 'auth.err.log') -RedirectStandardOutput (Join-Path $logs 'auth.out.log')
$pids.auth = $p2.Id

# the anon key the pages ship for 127.0.0.1
$m = [regex]::Match((Get-Content (Join-Path $script:Repo 'admin\dashboard.html') -Raw), "SUPABASE_ANON_KEY = IS_LOCAL_HOST\s*\?\s*'([^']+)'")
if (-not $m.Success) { throw 'could not find the page anon key' }
$env:RA_PORT = '18787'; $env:RA_ROOT = $script:Repo; $env:RA_POSTGREST = 'http://127.0.0.1:13100'; $env:RA_AUTH = 'http://127.0.0.1:19100'
$env:RA_ANON_TOKEN = $tok.anon; $env:RA_SERVICE_TOKEN = $tok.service; $env:RA_PAGE_ANON_KEY = $m.Groups[1].Value
$env:CUSTOMER_TOKEN_SECRET = $sec.customer
$env:NODE_PATH = 'C:\Users\jithi\h2o-booking\node_modules'
$p3 = Start-Process -FilePath 'node' -ArgumentList (Join-Path $PSScriptRoot 'server.mjs') -WorkingDirectory $api -WindowStyle Hidden -PassThru -RedirectStandardError (Join-Path $logs 'web.err.log') -RedirectStandardOutput (Join-Path $logs 'web.out.log')
$pids.web = $p3.Id
Remove-Item Env:RA_ANON_TOKEN, Env:RA_SERVICE_TOKEN, Env:RA_PAGE_ANON_KEY, Env:CUSTOMER_TOKEN_SECRET -ErrorAction SilentlyContinue
$pids | ConvertTo-Json | Set-Content (Join-Path $api 'pids.json') -Encoding ASCII

$ok = $false
for ($i = 0; $i -lt 40 -and -not $ok; $i++) {
  Start-Sleep -Milliseconds 500
  try { $r = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:18787/rest/v1/' -Headers @{ apikey = $tok.anon; Authorization = "Bearer $($tok.anon)" } -TimeoutSec 3; $ok = ($r.StatusCode -eq 200) } catch { }
}
foreach ($p in 13100,19100,18787) { $c = Get-NetTCPConnection -State Listen -LocalPort $p -ErrorAction SilentlyContinue; "{0}: {1}" -f $p, $(if ($c) { ($c | ForEach-Object { $_.LocalAddress } | Sort-Object -Unique) -join ',' } else { 'NOT LISTENING' }) }
"pids: " + ($pids | ConvertTo-Json -Compress)
"ready through the proxy: $ok"

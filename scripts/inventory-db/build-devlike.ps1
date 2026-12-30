# Builds a disposable database on the isolated cluster (127.0.0.1:54329): the repository baseline (v22..v144) adjusted to a development-project
# state (a reduced policy set on inspection_reports and 9 warehouses, the 9th named Calicut).
# No inventory migration and no v147 is applied here (run-devlike.ps1 applies them step by step). Refuses if the database exists.
param([ValidateSet('devlike','rollback')][string] $Target = 'devlike')   # 'rollback' = a second, disposable copy used only for the rollback rehearsal
$ErrorActionPreference = 'Stop'
$env:ISO_DB = ''
. "$PSScriptRoot\common.ps1"
Test-IsolatedCluster
$exists = (Invoke-IsoSql -Tuples -Command "SELECT count(*) FROM pg_database WHERE datname = 'h2o_inventory_$Target';").Trim() -split "`r?`n" | Select-Object -Last 1
if ($exists -ne '0') { throw "h2o_inventory_$Target already exists; refusing to rebuild it." }
Invoke-IsoSql -Command "CREATE DATABASE h2o_inventory_$Target TEMPLATE template0 ENCODING 'UTF8';" | Out-Null
$env:ISO_DB = $Target
. "$PSScriptRoot\common.ps1"
if ($script:PgDb -ne "h2o_inventory_$Target") { throw 'target selection failed' }
& "$PSScriptRoot\apply-baseline.ps1" -Bootstrap -ContinueOnError
if ($LASTEXITCODE -ne 0) { throw 'baseline failed' }
$sql = @'
DROP POLICY IF EXISTS reports_admin_all ON public.inspection_reports;
DROP POLICY IF EXISTS reports_installer_all ON public.inspection_reports;
DROP POLICY IF EXISTS reports_anon_read ON public.inspection_reports;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'inspection_reports' AND policyname = 'inspection_reports open') THEN
    CREATE POLICY "inspection_reports open" ON public.inspection_reports FOR ALL USING (true) WITH CHECK (true);
  END IF;
END $$;
INSERT INTO public.warehouses (id, name) VALUES (9, 'Calicut');
SELECT setval(pg_get_serial_sequence('public.warehouses', 'id'), 9);
'@
$f = Join-Path $env:TEMP 'devlike_adjust.sql'; Set-Content $f $sql -Encoding ASCII
try { Invoke-IsoSql -Files $f -AsRole 'postgres' -SingleTransaction | Out-Null } finally { Remove-Item $f -ErrorAction SilentlyContinue }
Write-Host "h2o_inventory_$Target ready (baseline + dev-state adjustments)"

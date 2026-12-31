# Read-only: prints the inventory switches and the v147 state of each isolated database on 127.0.0.1:54329.
$ErrorActionPreference = 'Stop'
foreach ($name in '', 'scratch', 'clean') {
  $env:ISO_DB = $name
  . "$PSScriptRoot\common.ps1"
  $q = "SELECT current_database() || ' | module=' || s.state || ' autoGIN=' || s.install_auto_gin || ' hardening_verified=' || coalesce(s.booking_hardening_verified_at::text, 'NULL') || ' | policy bookings-update-all present=' || (SELECT count(*) FROM pg_policies WHERE policyname = 'bookings update all') || ' | v147 guard trigger present=' || (SELECT count(*) FROM pg_trigger WHERE tgname = 'trg_bookings_installer_column_guard' AND NOT tgisinternal) || ' | warehouses=' || (SELECT count(*) FROM public.warehouses) FROM inventory.setting s;"
  (Invoke-IsoSql -Tuples -Command $q) -split "`r?`n" | Where-Object { $_ -match '\|' }
}
$env:ISO_DB = ''

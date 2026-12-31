-- Fingerprint of the private inventory schema's behaviour-relevant definitions plus the public.inv_* surface.
-- One line per object: kind|object|md5. Used to prove undo/redo round trips of v148.
SELECT * FROM (
  SELECT 'invfunc' AS k, p.proname||'('||pg_get_function_identity_arguments(p.oid)||')' AS o,
         md5(p.prosrc||coalesce(p.proconfig::text,'')||p.prosecdef::text||p.proowner::regrole::text||coalesce(p.proacl::text,'')) AS h
    FROM pg_proc p WHERE p.pronamespace = 'inventory'::regnamespace
  UNION ALL
  SELECT 'pubinv', p.proname||'('||pg_get_function_identity_arguments(p.oid)||')',
         md5(p.prosrc||coalesce(p.proconfig::text,'')||p.prosecdef::text||p.proowner::regrole::text||coalesce(p.proacl::text,''))
    FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'inv\_%'
  UNION ALL
  SELECT 'invcol', c.table_name||'.'||c.column_name, md5(c.data_type||'/'||c.is_nullable||'/'||coalesce(c.column_default,''))
    FROM information_schema.columns c WHERE c.table_schema = 'inventory'
  UNION ALL
  SELECT 'invtrg', tgrelid::regclass::text||'.'||tgname, md5(pg_get_triggerdef(oid))
    FROM pg_trigger WHERE NOT tgisinternal AND (tgrelid::regclass::text LIKE 'inventory.%' OR tgrelid::regclass::text = 'warehouses')
  UNION ALL
  SELECT 'invpolicy', schemaname||'.'||tablename||'.'||policyname, md5(cmd||'/'||roles::text||'/'||coalesce(qual,'')||'/'||coalesce(with_check,''))
    FROM pg_policies WHERE schemaname = 'inventory' OR (schemaname = 'public' AND (tablename = 'warehouses' OR policyname = 'inv_owner_read'))
  UNION ALL
  SELECT 'invcon', conrelid::regclass::text||'.'||conname, md5(pg_get_constraintdef(oid))
    FROM pg_constraint WHERE connamespace = 'inventory'::regnamespace
  UNION ALL
  SELECT 'ownergrant', table_name||'.'||privilege_type||'.'||column_name, 'x'
    FROM information_schema.column_privileges WHERE table_schema = 'public' AND grantee = 'inventory_owner'
     AND table_name IN ('bookings', 'inspection_reports', 'installers', 'booking_items')
  UNION ALL
  SELECT 'whgrant', grantee||'.'||privilege_type||'.'||coalesce(column_name,'*'), 'x'
    FROM information_schema.column_privileges WHERE table_schema = 'public' AND table_name = 'warehouses' AND grantee = 'inventory_owner'
  UNION ALL
  SELECT 'rule', action||'.'||role, md5(scope||configurable::text||allowed_scopes::text)
    FROM inventory.permission_rule
) q ORDER BY 1, 2;

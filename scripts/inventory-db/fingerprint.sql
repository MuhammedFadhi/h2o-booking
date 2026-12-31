-- Stable fingerprint of everything in schema public that the existing H2O
-- application depends on. One line per object: kind|object|md5.
-- Run before and after the inventory migrations and diff the sorted output:
-- the only expected differences are the additive warehouses columns, its new
-- guard trigger, and the new public.inv_* functions.
SELECT * FROM (
  SELECT 'col' AS k, c.table_name||'.'||c.column_name AS o,
         md5(c.data_type||'/'||c.is_nullable||'/'||coalesce(c.column_default,'')) AS h
    FROM information_schema.columns c WHERE c.table_schema='public'
  UNION ALL
  SELECT 'con', conrelid::regclass::text||'.'||conname, md5(pg_get_constraintdef(oid))
    FROM pg_constraint WHERE connamespace='public'::regnamespace
  UNION ALL
  SELECT 'idx', tablename||'.'||indexname, md5(indexdef)
    FROM pg_indexes WHERE schemaname='public'
  UNION ALL
  SELECT 'policy', tablename||'.'||policyname,
         md5(cmd||'/'||roles::text||'/'||coalesce(qual,'')||'/'||coalesce(with_check,''))
    FROM pg_policies WHERE schemaname='public'
  UNION ALL
  SELECT 'trigger', tgrelid::regclass::text||'.'||tgname, md5(pg_get_triggerdef(oid))
    FROM pg_trigger WHERE NOT tgisinternal AND tgrelid::regclass::text NOT LIKE 'inventory.%'
  UNION ALL
  SELECT 'func', p.proname||'('||pg_get_function_identity_arguments(p.oid)||')',
         md5(p.prosrc||coalesce(p.proconfig::text,'')||p.prosecdef::text)
    FROM pg_proc p WHERE p.pronamespace='public'::regnamespace
  UNION ALL
  SELECT 'grant', table_name||'.'||grantee||'.'||privilege_type, 'x'
    FROM information_schema.role_table_grants WHERE table_schema='public'
  UNION ALL
  SELECT 'rls', c.relname, (c.relrowsecurity::text||c.relforcerowsecurity::text||pg_get_userbyid(c.relowner))
    FROM pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relkind='r'
  UNION ALL
  -- data: every public table's row count, and a content hash for the two tables
  -- the inventory foundation relates to (warehouses compared on its ORIGINAL columns only)
  SELECT 'rows', relname, (xpath('/row/n/text()', query_to_xml(format('select count(*) as n from public.%I', relname), false, true, '')))[1]::text
    FROM pg_class WHERE relnamespace='public'::regnamespace AND relkind='r'
  UNION ALL
  SELECT 'data.warehouses', id::text, md5(id||'|'||name||'|'||created_at::text) FROM public.warehouses
  UNION ALL
  SELECT 'data.product_models', id::text, md5(to_jsonb(p)::text) FROM public.product_models p
) f ORDER BY 1, 2;

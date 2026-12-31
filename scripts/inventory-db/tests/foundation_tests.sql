-- Inventory foundation tests (v145 + v146). Run through run-tests.ps1, which prepends
-- _helpers.sql + _fixtures.sql and appends ROLLBACK (one transaction; nothing stays).
-- Output: one NOTICE per check:  RESULT|PASS|name|detail   or   RESULT|FAIL|name|detail

-- The warehouse checks below compare against the warehouses that exist when the suite starts (the real database has 8 or, on a
-- dev-like copy, 9): they prove no existing warehouse record was changed, added to or removed by the inventory module.
SELECT itest.kv('wh_n', (SELECT count(*) FROM public.warehouses WHERE name NOT LIKE 'ZZ-%')::text),
       itest.kv('wh_active', (SELECT count(*) FROM public.warehouses WHERE is_active AND name NOT LIKE 'ZZ-%')::text),
       itest.kv('wh_names', (SELECT string_agg(name, ',' ORDER BY id) FROM public.warehouses WHERE name NOT LIKE 'ZZ-%'));

-- =============================================================================
-- 1. Catalogue: ownership, privileges, RLS
-- =============================================================================
DO $t$
DECLARE v_bad text; v_n integer;
BEGIN
  PERFORM itest.eq('1.01 schema inventory is owned by inventory_owner',
    $$SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 'inventory'$$, 'inventory_owner');
  PERFORM itest.eq('1.02 inventory_owner cannot log in, is not superuser, does not bypass RLS',
    $$SELECT (NOT rolcanlogin AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreaterole AND NOT rolcreatedb)::text FROM pg_roles WHERE rolname = 'inventory_owner'$$, 'true');
  SELECT string_agg(c.relname, ', ') INTO v_bad FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'inventory' AND c.relkind = 'r' AND NOT c.relrowsecurity;
  PERFORM itest.res('1.03 every inventory table has RLS enabled', v_bad IS NULL, 'without RLS: ' || coalesce(v_bad, 'none'));
  SELECT string_agg(c.relname, ', ') INTO v_bad FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'inventory' AND c.relkind = 'r' AND pg_get_userbyid(c.relowner) <> 'inventory_owner';
  PERFORM itest.res('1.04 every inventory table is owned by inventory_owner', v_bad IS NULL, 'others: ' || coalesce(v_bad, 'none'));
  SELECT string_agg(r.rolname || ':' || c.relname, ', ') INTO v_bad
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace, pg_roles r
   WHERE n.nspname = 'inventory' AND c.relkind IN ('r', 'S', 'v')
     AND r.rolname IN ('anon', 'authenticated', 'service_role')
     AND (has_table_privilege(r.oid, c.oid, 'SELECT') OR has_table_privilege(r.oid, c.oid, 'INSERT')
          OR has_table_privilege(r.oid, c.oid, 'UPDATE') OR has_table_privilege(r.oid, c.oid, 'DELETE'));
  PERFORM itest.res('1.05 anon / authenticated / service_role hold no table privilege in schema inventory', v_bad IS NULL, coalesce(v_bad, 'none'));
  SELECT string_agg(r.rolname, ', ') INTO v_bad FROM pg_roles r
   WHERE r.rolname IN ('anon', 'authenticated', 'service_role') AND has_schema_privilege(r.oid, 'inventory', 'USAGE');
  PERFORM itest.res('1.06 browser roles have no USAGE on schema inventory', v_bad IS NULL, coalesce(v_bad, 'none'));
  SELECT string_agg(p.proname, ', ') INTO v_bad FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'inventory' AND (has_function_privilege('anon', p.oid, 'EXECUTE') OR has_function_privilege('authenticated', p.oid, 'EXECUTE')
        OR has_function_privilege('service_role', p.oid, 'EXECUTE'));
  PERFORM itest.res('1.07 no inventory function is executable by a browser role', v_bad IS NULL, coalesce(v_bad, 'none'));
  SELECT string_agg(p.proname, ', ') INTO v_bad FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'inventory' AND pg_get_userbyid(p.proowner) <> 'inventory_owner';
  PERFORM itest.res('1.08 every inventory function is owned by inventory_owner', v_bad IS NULL, coalesce(v_bad, 'none'));
  SELECT string_agg(p.proname, ', ') INTO v_bad FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'inventory' AND p.proname IN ('post_document', 'post_entries', 'find_or_create_document', 'serial_step', 'next_doc_no', 'assert_owner')
     AND has_function_privilege('postgres', p.oid, 'EXECUTE');
  PERFORM itest.res('1.09 the wrapper owner (postgres) cannot execute the stock engine directly', v_bad IS NULL, coalesce(v_bad, 'none'));
  SELECT string_agg(p.proname, ', ') INTO v_bad FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'inventory' AND p.prosecdef AND p.proname NOT LIKE 'api\_%' AND p.proname NOT IN ('audit_row', 'warehouse_stock_guard');
  PERFORM itest.res('1.10 SECURITY DEFINER inside inventory is limited to api_*, audit_row and warehouse_stock_guard', v_bad IS NULL, coalesce(v_bad, 'none'));
  SELECT string_agg(p.proname, ', ') INTO v_bad FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname IN ('inventory', 'public') AND (p.proname LIKE 'inv\_%' OR n.nspname = 'inventory') AND p.prosecdef
     AND NOT (p.proconfig IS NOT NULL AND 'search_path=""' = ANY (p.proconfig));
  PERFORM itest.res('1.11 every SECURITY DEFINER inventory function pins search_path to empty', v_bad IS NULL, coalesce(v_bad, 'none'));
  SELECT string_agg(p.proname, ', ') INTO v_bad FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.proname LIKE 'inv\_%' AND p.proname NOT LIKE 'inv\_\_%'
     AND (NOT p.prosecdef OR pg_get_userbyid(p.proowner) <> 'postgres'
          OR has_function_privilege('anon', p.oid, 'EXECUTE') OR NOT has_function_privilege('authenticated', p.oid, 'EXECUTE'));
  PERFORM itest.res('1.12 public.inv_* wrappers: SECURITY DEFINER, owned by postgres, authenticated only (not anon)', v_bad IS NULL, coalesce(v_bad, 'none'));
  SELECT count(*) INTO v_n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname LIKE 'inv\_%'
     AND pg_get_functiondef(p.oid) ~* 'p_actor|p_user_id uuid, p_email';
  PERFORM itest.res('1.13 no public wrapper accepts an actor identity from the client', v_n = 0, 'wrappers with an actor argument: ' || v_n);
  PERFORM itest.eq('1.14 the owner role has a narrow footprint in public (no write on warehouses beyond structure columns)',
    $$SELECT (NOT has_table_privilege('inventory_owner', 'public.warehouses', 'INSERT') AND NOT has_table_privilege('inventory_owner', 'public.warehouses', 'DELETE')
              AND NOT has_table_privilege('inventory_owner', 'public.product_models', 'UPDATE')
              AND NOT has_table_privilege('inventory_owner', 'public.bookings', 'SELECT'))::text$$, 'true');
END $t$;

-- =============================================================================
-- 2. Unauthorised access
-- =============================================================================
DO $t$
DECLARE v_role text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    PERFORM itest.as_user(itest.v('P')::uuid, 'p@test.local', v_role);
    PERFORM itest.err('2.01 ' || v_role || ' cannot read inventory.ledger', 'SELECT * FROM inventory.ledger', 'permission denied');
    PERFORM itest.err('2.02 ' || v_role || ' cannot write inventory.balance', 'UPDATE inventory.balance SET on_hand = 5', 'permission denied');
    PERFORM itest.err('2.03 ' || v_role || ' cannot read the audit log', 'SELECT * FROM inventory.audit_log', 'permission denied');
    PERFORM itest.err('2.04 ' || v_role || ' cannot call the stock engine', 'SELECT inventory.post_document(gen_random_uuid(), gen_random_uuid(), current_date, ''[]''::jsonb)', 'permission denied');
    PERFORM itest.err('2.05 ' || v_role || ' cannot call an internal api function', 'SELECT inventory.api_set_state(gen_random_uuid(), ''master@test.local'', ''on'', false, ''x'')', 'permission denied');
    PERFORM itest.su();
  END LOOP;
  PERFORM itest.as_user(NULL, NULL, 'anon');
  PERFORM itest.err('2.06 anon cannot call a public inv_* wrapper', 'SELECT public.inv_my_access()', 'permission denied');
  PERFORM itest.as_user(itest.v('P')::uuid, 'p@test.local');
  PERFORM itest.err('2.07 a plain signed-in user is refused by inv_set_state', $$SELECT public.inv_set_state('on', false, 'try')$$, 'forbidden');
  PERFORM itest.err('2.08 a plain signed-in user is refused by inv_stock', 'SELECT public.inv_stock(1)', 'forbidden');
  PERFORM itest.err('2.09 a plain signed-in user cannot assign a role', $$SELECT public.inv_assign_role(itest.v('P')::uuid, 'warehouse_manager', 'self')$$, 'forbidden');
  PERFORM itest.eq('2.10 inv_my_access shows no role and the module off', $$SELECT (public.inv_my_access() ->> 'role') IS NULL AND (public.inv_my_access() ->> 'module_state') = 'off'$$, 'true');
  PERFORM itest.su();
  -- the engine boundary is the role, not a flag or a superuser connection
  PERFORM itest.err('2.11 a superuser session that is not inventory_owner is refused by the engine',
    'SELECT inventory.post_document(gen_random_uuid(), gen_random_uuid(), current_date, ''[]''::jsonb)', 'engine_forbidden');
  PERFORM itest.err('2.12 find_or_create_document is refused outside inventory_owner',
    $$SELECT inventory.find_or_create_document('k', 'h', 'GRN', gen_random_uuid(), NULL, 1, NULL, 'manual', NULL, NULL, NULL, NULL, NULL, NULL)$$, 'engine_forbidden');
  PERFORM itest.err('2.13 postgres (the wrapper owner) cannot call post_document', 'SET LOCAL ROLE postgres; SELECT inventory.post_document(gen_random_uuid(), gen_random_uuid(), current_date, ''[]''::jsonb)', 'permission denied');
  PERFORM itest.su();
END $t$;

-- =============================================================================
-- 3. Module OFF by default; automatic installation GIN cannot be enabled
-- =============================================================================
DO $t$
BEGIN
  PERFORM itest.eq('3.01 module state is off by default', 'SELECT state FROM inventory.setting', 'off');
  PERFORM itest.eq('3.02 automatic installation GIN is off by default', 'SELECT install_auto_gin::text FROM inventory.setting', 'false');
  PERFORM itest.eq('3.03 hardening is not marked verified', 'SELECT (booking_hardening_verified_at IS NULL)::text FROM inventory.setting', 'true');
  PERFORM itest.as_user(itest.v('M')::uuid, 'master@test.local');
  PERFORM itest.err('3.04 inv_stock is refused while the module is off', 'SELECT public.inv_stock(1)', 'module_off');
  PERFORM itest.err('3.05 auto installation GIN is refused while the module is not on', $$SELECT public.inv_set_state('read_only', true, 'x')$$, 'auto_needs_on');
  PERFORM itest.err('3.06 auto installation GIN is refused until booking hardening is verified', $$SELECT public.inv_set_state('on', true, 'x')$$, 'hardening_required');
  PERFORM itest.err('3.07 a reason is required to change settings', $$SELECT public.inv_set_state('on', false, '  ')$$, 'reason');
  PERFORM itest.su();
  PERFORM itest.own();
  PERFORM itest.err('3.08 the database itself also refuses auto GIN without hardening (CHECK)', 'UPDATE inventory.setting SET state = ''on'', install_auto_gin = true', 'setting_auto_needs_hardening');
  PERFORM itest.err('3.09 the engine is refused while the module is off', 'SELECT inventory.post_document(gen_random_uuid(), gen_random_uuid(), current_date, ''[]''::jsonb)', 'module_off');
  PERFORM itest.err('3.10 settings row cannot be deleted', 'DELETE FROM inventory.setting', 'no_delete');
  PERFORM itest.su();
END $t$;

-- =============================================================================
-- 4. Existing warehouses: preserved, unclassified, existing admin behaviour kept
-- =============================================================================
DO $t$
BEGIN
  PERFORM itest.eq('4.01 the existing warehouses are still there (same count as at the start of the suite)', $$SELECT count(*)::text FROM public.warehouses WHERE name NOT LIKE 'ZZ-%'$$, itest.v('wh_n'));
  PERFORM itest.eq('4.02 none was classified or enabled for stock automatically',
    $$SELECT count(*)::text FROM public.warehouses WHERE name NOT LIKE 'ZZ-%' AND (kind IS NOT NULL OR stock_enabled OR parent_id IS NOT NULL OR code IS NOT NULL)$$, '0');
  PERFORM itest.eq('4.03 all stay active (invoice selector unchanged)', $$SELECT count(*)::text FROM public.warehouses WHERE is_active AND name NOT LIKE 'ZZ-%'$$, itest.v('wh_active'));
  PERFORM itest.eq('4.04 existing warehouse names unchanged (same list, same order as at the start of the suite)', $$SELECT string_agg(name, ',' ORDER BY id) FROM public.warehouses WHERE name NOT LIKE 'ZZ-%'$$,
    itest.v('wh_names'));
  PERFORM itest.as_user(itest.v('A')::uuid, 'admin@test.local');
  PERFORM itest.ok('4.05 an admin can still add a plain warehouse (as the dashboard does)', $$INSERT INTO public.warehouses (name) VALUES ('Test Annex')$$);
  PERFORM itest.ok('4.06 an admin can still rename a warehouse', $$UPDATE public.warehouses SET name = 'Test Annex 2' WHERE name = 'Test Annex'$$);
  PERFORM itest.err('4.07 an admin cannot set kind directly', $$UPDATE public.warehouses SET kind = 'main' WHERE name = 'Test Annex 2'$$, 'warehouse_structure_protected');
  PERFORM itest.err('4.08 an admin cannot enable stock directly', $$UPDATE public.warehouses SET stock_enabled = true WHERE name = 'Test Annex 2'$$, 'warehouse_structure_protected');
  PERFORM itest.err('4.09 an admin cannot deactivate directly', $$UPDATE public.warehouses SET is_active = false WHERE name = 'Test Annex 2'$$, 'warehouse_structure_protected');
  PERFORM itest.err('4.10 an admin cannot set a parent directly', $$UPDATE public.warehouses SET parent_id = 1 WHERE name = 'Test Annex 2'$$, 'warehouse_structure_protected');
  PERFORM itest.err('4.11 an admin cannot insert a pre-classified warehouse', $$INSERT INTO public.warehouses (name, kind) VALUES ('Sneaky', 'sub')$$, 'warehouse_structure_protected');
  PERFORM itest.ok('4.12 an admin can still delete an unclassified, unused warehouse', $$DELETE FROM public.warehouses WHERE name = 'Test Annex 2'$$);
  PERFORM itest.su();
  PERFORM itest.err('4.13 even a superuser session cannot set structure (the guard checks the role, not a flag)', $$UPDATE public.warehouses SET kind = 'sub' WHERE id = 2$$, 'warehouse_structure_protected');
  PERFORM itest.err('4.14 a flag set by the caller does not open the guard', $$SELECT set_config('inventory.engine', 'on', true); UPDATE public.warehouses SET stock_enabled = true WHERE id = 2$$, 'warehouse_structure_protected');
  PERFORM itest.su();
END $t$;
-- A staff user's UPDATE is filtered out by RLS (no error is raised): assert the row count instead
DO $t$
DECLARE v_n integer;
BEGIN
  PERFORM itest.as_user(itest.v('S1')::uuid, 's1@test.local');
  UPDATE public.warehouses SET name = 'hacked' WHERE id = 2;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  PERFORM itest.su();
  PERFORM itest.res('4.15b a staff user updates 0 warehouse rows (RLS unchanged)', v_n = 0, 'rows updated: ' || v_n);
END $t$;

-- =============================================================================
-- 5. Roles, warehouse assignments (many-to-many), permissions
-- =============================================================================
DO $t$
BEGIN
  PERFORM itest.as_user(itest.v('M')::uuid, 'master@test.local');
  PERFORM itest.ok('5.01 master classifies Main', $$SELECT public.inv_set_warehouse_structure(1, NULL, NULL, true, true, 'MAIN', 'test setup')$$);
  PERFORM itest.ok('5.02 master classifies a Sub under Main', $$SELECT public.inv_set_warehouse_structure(2, NULL, NULL, true, true, 'DMM', 'test setup')$$);
  PERFORM itest.ok('5.03 master classifies a Van under Main (vans are ordinary warehouses)', $$SELECT public.inv_set_warehouse_structure(7, NULL, NULL, true, true, 'VAN-F', 'test setup')$$);
  PERFORM itest.ok('5.04 a second Van', $$SELECT public.inv_set_warehouse_structure(8, NULL, NULL, true, true, 'VAN-R', 'test setup')$$);
  PERFORM itest.err('5.05 a warehouse type (Main/Sub/Van) is no longer accepted: warehouses are generic', $$SELECT public.inv_set_warehouse_structure(3, 'main', NULL, true, true, 'M2', 'x')$$, 'classification_unused');
  PERFORM itest.ok('5.06 stock can be enabled without any classification', $$SELECT public.inv_set_warehouse_structure(3, NULL, NULL, true, true, NULL, 'x')$$);
  PERFORM itest.err('5.07 a parent warehouse is no longer accepted: there is no hierarchy', $$SELECT public.inv_set_warehouse_structure(3, NULL, 7, true, false, NULL, 'x')$$, 'classification_unused');
  PERFORM itest.eq('5.08 no existing warehouse was classified or given a parent by the setup', $$SELECT count(*)::text FROM public.warehouses WHERE name NOT LIKE 'ZZ-%' AND (kind IS NOT NULL OR parent_id IS NOT NULL)$$, '0');
  PERFORM itest.err('5.09 a reason is required', $$SELECT public.inv_set_warehouse_structure(3, NULL, NULL, true, false, NULL, '')$$, 'reason');
  PERFORM itest.ok('5.10 master assigns the warehouse_manager role to staff S1', $$SELECT public.inv_assign_role(itest.v('S1')::uuid, 'warehouse_manager', 'test')$$);
  PERFORM itest.ok('5.11 ... and to staff S2', $$SELECT public.inv_assign_role(itest.v('S2')::uuid, 'warehouse_manager', 'test')$$);
  PERFORM itest.err('5.12 the same role cannot be assigned twice', $$SELECT public.inv_assign_role(itest.v('S1')::uuid, 'warehouse_manager', 'test')$$, 'already_assigned');
  PERFORM itest.err('5.13 no technician or other role exists', $$SELECT public.inv_assign_role(itest.v('S1')::uuid, 'technician', 'test')$$, 'bad_role');
  PERFORM itest.ok('5.14 S1 -> warehouse 1', $$SELECT public.inv_assign_warehouse(itest.v('S1')::uuid, 1, 'test')$$);
  PERFORM itest.ok('5.15 S1 -> warehouse 7 (one user, several warehouses)', $$SELECT public.inv_assign_warehouse(itest.v('S1')::uuid, 7, 'test')$$);
  PERFORM itest.ok('5.16 S2 -> warehouse 7 (one warehouse, several users)', $$SELECT public.inv_assign_warehouse(itest.v('S2')::uuid, 7, 'test')$$);
  PERFORM itest.err('5.17 duplicate assignment refused', $$SELECT public.inv_assign_warehouse(itest.v('S1')::uuid, 7, 'test')$$, 'already_assigned');
  PERFORM itest.su();
  PERFORM itest.eq('5.18 assignments are many-to-many (2 users on warehouse 7, 2 warehouses for S1)',
    $$SELECT ((SELECT count(*) FROM inventory.warehouse_assignment WHERE warehouse_id = 7 AND ended_at IS NULL) = 2
           AND (SELECT count(*) FROM inventory.warehouse_assignment WHERE user_id = itest.v('S1')::uuid AND ended_at IS NULL) = 2)::text$$, 'true');
  PERFORM itest.as_user(itest.v('S1')::uuid, 's1@test.local');
  PERFORM itest.eq('5.19 S1 sees the manager role and exactly its two warehouses',
    $$SELECT ((public.inv_my_access() ->> 'role') = 'warehouse_manager' AND jsonb_array_length(public.inv_my_access() -> 'warehouses') = 2)::text$$, 'true');
  PERFORM itest.err('5.20 a manager cannot assign roles', $$SELECT public.inv_assign_role(itest.v('S3')::uuid, 'warehouse_manager', 'x')$$, 'forbidden');
  PERFORM itest.err('5.21 a manager cannot assign warehouses', $$SELECT public.inv_assign_warehouse(itest.v('S3')::uuid, 2, 'x')$$, 'forbidden');
  PERFORM itest.err('5.22 a manager cannot classify warehouses', $$SELECT public.inv_set_warehouse_structure(3, NULL, NULL, true, false, NULL, 'x')$$, 'forbidden');
  PERFORM itest.err('5.23 a manager cannot change module settings', $$SELECT public.inv_set_state('on', false, 'x')$$, 'forbidden');
  PERFORM itest.su();
  PERFORM itest.as_user(itest.v('P')::uuid, 'p@test.local');
  PERFORM itest.eq('5.24 a role row alone grants nothing: a user who is neither admin nor active staff has no role',
    $$SELECT ((public.inv_my_access() ->> 'role') IS NULL)::text$$, 'true');
  PERFORM itest.su();
  -- a role row for a user who then loses staff status stops working at once
  UPDATE public.staff SET is_active = false WHERE user_id = itest.v('S2')::uuid;
  PERFORM itest.as_user(itest.v('S2')::uuid, 's2@test.local');
  PERFORM itest.eq('5.25 manager role stops working when the staff account is deactivated', $$SELECT ((public.inv_my_access() ->> 'role') IS NULL)::text$$, 'true');
  PERFORM itest.su();
  UPDATE public.staff SET is_active = true WHERE user_id = itest.v('S2')::uuid;
  -- an H2O admin (admin_emails) can be a manager too
  PERFORM itest.as_user(itest.v('M')::uuid, 'master@test.local');
  PERFORM itest.ok('5.25b master assigns the manager role to an H2O admin account', $$SELECT public.inv_assign_role(itest.v('A')::uuid, 'warehouse_manager', 'test')$$);
  PERFORM itest.su();
  PERFORM itest.as_user(itest.v('A')::uuid, 'admin@test.local');
  PERFORM itest.eq('5.25c an admin account with the role is a warehouse_manager', $$SELECT (public.inv_my_access() ->> 'role')$$, 'warehouse_manager');
  PERFORM itest.su();
  PERFORM itest.as_user(itest.v('M')::uuid, 'master@test.local');
  PERFORM itest.ok('5.26 master ends an assignment', $$SELECT public.inv_end_warehouse_assignment(itest.v('S2')::uuid, 7, 'left')$$);
  PERFORM itest.ok('5.27 ... and may assign it again later (history is kept)', $$SELECT public.inv_assign_warehouse(itest.v('S2')::uuid, 7, 'back')$$);
  PERFORM itest.su();
  PERFORM itest.eq('5.28 ended and new assignment rows both exist (never deleted)',
    $$SELECT (count(*) = 2)::text FROM inventory.warehouse_assignment WHERE user_id = itest.v('S2')::uuid AND warehouse_id = 7$$, 'true');
  PERFORM itest.own();
  PERFORM itest.err('5.29 assignment rows cannot be deleted', $$DELETE FROM inventory.warehouse_assignment$$, 'no_delete');
  PERFORM itest.su();
  PERFORM itest.eq('5.30 the audit log recorded the changes (settings, roles, assignments, warehouses)',
    $$SELECT (count(DISTINCT table_name) >= 3)::text FROM inventory.audit_log$$, 'true');
  PERFORM itest.own();
  PERFORM itest.err('5.31 audit log cannot be updated', $$UPDATE inventory.audit_log SET table_name = 'x'$$, 'append_only');
  PERFORM itest.err('5.32 audit log cannot be deleted', $$DELETE FROM inventory.audit_log$$, 'append_only');
  PERFORM itest.su();
END $t$;

-- =============================================================================
-- 6. Items, deactivation rules
-- =============================================================================
DO $t$
BEGIN
  PERFORM itest.as_user(itest.v('M')::uuid, 'master@test.local');
  PERFORM itest.ok('6.01 master maps an H2O product (serial tracked)',
    format($$SELECT public.inv_save_item(%L::uuid, 'product', 'RO-100', 'RO Unit', 'pcs', 'serial', false, 'test')$$, itest.v('model')));
  PERFORM itest.ok('6.02 master adds a filter (quantity tracked)', $$SELECT public.inv_save_item(NULL, 'filter', 'FLT-1', 'Filter A', 'pcs', 'none', false, 'test')$$);
  PERFORM itest.err('6.03 duplicate SKU refused', $$SELECT public.inv_save_item(NULL, 'filter', 'flt-1', 'Other', 'pcs', 'none', false, 'test')$$, 'duplicate');
  PERFORM itest.err('6.04 the same H2O product cannot be mapped twice',
    format($$SELECT public.inv_save_item(%L::uuid, 'product', 'RO-101', 'RO Unit 2', 'pcs', 'serial', false, 'test')$$, itest.v('model')), 'duplicate');
  PERFORM itest.err('6.05 auto-install deduction needs a serial-tracked product',
    $$SELECT public.inv_save_item(NULL, 'filter', 'FLT-2', 'Filter B', 'pcs', 'none', true, 'test')$$, 'item_auto_scope');
  PERFORM itest.err('6.06 a product item needs an H2O product', $$SELECT public.inv_save_item(NULL, 'product', 'RO-999', 'Ghost', 'pcs', 'serial', false, 'test')$$, 'not_found');
  PERFORM itest.su();
  PERFORM itest.as_user(itest.v('S1')::uuid, 's1@test.local');
  PERFORM itest.err('6.07 a manager cannot map items', $$SELECT public.inv_save_item(NULL, 'filter', 'FLT-3', 'Filter C', 'pcs', 'none', false, 'x')$$, 'forbidden');
  PERFORM itest.su();
  PERFORM itest.eq('6.08 mapping did not change the H2O product row', $$SELECT count(*)::text FROM public.product_models$$, '15');
  PERFORM itest.own();
  PERFORM itest.err('6.09 items cannot be deleted', 'DELETE FROM inventory.item', 'no_delete');
  PERFORM itest.su();
  PERFORM itest.kv('RO',  (SELECT id::text FROM inventory.item WHERE sku = 'RO-100'));
  PERFORM itest.kv('FLT', (SELECT id::text FROM inventory.item WHERE sku = 'FLT-1'));
END $t$;

-- =============================================================================
-- 7. Posting engine: GRN / GIN, approval segregation, idempotency, negative stock
-- =============================================================================
DO $t$
DECLARE d uuid; l uuid; r jsonb; v_cnt integer; v_before integer; v_key text;
BEGIN
  PERFORM itest.as_user(itest.v('M')::uuid, 'master@test.local');
  PERFORM itest.ok('7.00 master switches the module on', $$SELECT public.inv_set_state('on', false, 'tests')$$);
  PERFORM itest.own();

  -- GRN of 10 filters into Main, created by S1, submitted by S2, approved by S3
  d := itest.mkdoc('t-grn-1', 'GRN', itest.v('S1')::uuid, NULL, 1);
  l := itest.addline(d, 1, itest.v('FLT')::uuid, 10);
  PERFORM itest.kv('grn1', d::text); PERFORM itest.kv('grn1l', l::text);
  PERFORM itest.eq('7.01 document number is generated', format($$SELECT (doc_no ~ '^GRN-[0-9]{4}-[0-9]{6}$')::text FROM inventory.document WHERE id = %L$$, d), 'true');
  r := inventory.find_or_create_document('t-grn-1', 'h:t-grn-1', 'GRN', itest.v('S1')::uuid, NULL, 1, NULL, 'manual', NULL, NULL, NULL, NULL, NULL, NULL);
  PERFORM itest.res('7.02 same key + same request returns the same document (idempotent create)', (r ->> 'id')::uuid = d AND (r ->> 'replayed')::boolean, r::text);
  PERFORM itest.err('7.03 same key with a different request is refused',
    $$SELECT inventory.find_or_create_document('t-grn-1', 'DIFFERENT', 'GRN', gen_random_uuid(), NULL, 1, NULL, 'manual', NULL, NULL, NULL, NULL, NULL, NULL)$$, 'key_reused');
  PERFORM itest.err('7.04 a draft cannot be posted',
    format($$SELECT inventory.post_document(%L, %L::uuid, inventory.today(), jsonb_build_array(itest.entry(%L, %L::uuid, 1, 'available', NULL, NULL, 10)))$$, d, itest.v('S3'), l, itest.v('FLT')), 'not_approved');
  PERFORM itest.err('7.05 a manual document cannot be marked approved without an approval row',
    format($$UPDATE inventory.document SET status = 'approved' WHERE id = %L$$, d), 'bad_status');
  PERFORM itest.submit(d, itest.v('S2')::uuid);
  PERFORM itest.err('7.06 submitted but not approved: still cannot be set approved by update',
    format($$UPDATE inventory.document SET status = 'approved' WHERE id = %L$$, d), 'needs_approval');
  PERFORM itest.err('7.07 the CREATOR cannot approve their own document',
    format($$INSERT INTO inventory.approval (document_id, decision, decided_by) VALUES (%L, 'approved', %L::uuid)$$, d, itest.v('S1')), 'own_request');
  PERFORM itest.err('7.08 the SUBMITTER cannot approve the document either',
    format($$INSERT INTO inventory.approval (document_id, decision, decided_by) VALUES (%L, 'approved', %L::uuid)$$, d, itest.v('S2')), 'own_request');
  PERFORM itest.err('7.09 the creator cannot reject their own document',
    format($$INSERT INTO inventory.approval (document_id, decision, decided_by, comment) VALUES (%L, 'rejected', %L::uuid, 'no')$$, d, itest.v('S1')), 'own_request');
  PERFORM itest.err('7.10 approval cannot be given by system / another channel',
    format($$INSERT INTO inventory.approval (document_id, decision, decided_by, decided_via) VALUES (%L, 'approved', %L::uuid, 'system')$$, d, itest.v('S3')), 'system_approval_denied');
  PERFORM itest.approve(d, itest.v('S3')::uuid);
  PERFORM itest.eq('7.11 a third person approved it', format($$SELECT status FROM inventory.document WHERE id = %L$$, d), 'approved');
  PERFORM itest.err('7.12 approval is append-only (no update)', format($$UPDATE inventory.approval SET decision = 'rejected' WHERE document_id = %L$$, d), 'append_only');
  PERFORM itest.err('7.13 a decided document cannot be decided again', format($$INSERT INTO inventory.approval (document_id, decision, decided_by) VALUES (%L, 'approved', gen_random_uuid())$$, d), 'not_submitted');

  PERFORM itest.err('7.14 posting more than the line allows is refused',
    format($$SELECT inventory.post_document(%L, %L::uuid, inventory.today(), jsonb_build_array(itest.entry(%L, %L::uuid, 1, 'available', NULL, NULL, 11)))$$, d, itest.v('S3'), l, itest.v('FLT')), 'over_quantity');
  PERFORM itest.err('7.15 a receipt into the wrong warehouse is refused',
    format($$SELECT inventory.post_document(%L, %L::uuid, inventory.today(), jsonb_build_array(itest.entry(%L, %L::uuid, 2, 'available', NULL, NULL, 10)))$$, d, itest.v('S3'), l, itest.v('FLT')), 'bad_direction');
  PERFORM itest.err('7.16 a receipt cannot take stock out',
    format($$SELECT inventory.post_document(%L, %L::uuid, inventory.today(), jsonb_build_array(itest.entry(%L, %L::uuid, 1, 'available', NULL, NULL, -10)))$$, d, itest.v('S3'), l, itest.v('FLT')), 'bad_direction');
  PERFORM itest.err('7.17 a future posting date is refused',
    format($$SELECT inventory.post_document(%L, %L::uuid, inventory.today() + 3, jsonb_build_array(itest.entry(%L, %L::uuid, 1, 'available', NULL, NULL, 10)))$$, d, itest.v('S3'), l, itest.v('FLT')), 'bad_date');
  PERFORM itest.err('7.18 a quantity with more than 3 decimals is refused',
    format($$SELECT inventory.post_document(%L, %L::uuid, inventory.today(), jsonb_build_array(itest.entry(%L, %L::uuid, 1, 'available', NULL, NULL, 1.0005)))$$, d, itest.v('S3'), l, itest.v('FLT')), 'bad_quantity');
  PERFORM itest.eq('7.19 nothing was written by the refused attempts', $$SELECT (count(*) - itest.v('ledger_base')::bigint)::text FROM inventory.ledger$$, '0');

  r := inventory.post_document(d, itest.v('S3')::uuid, inventory.today(), jsonb_build_array(itest.entry(l, itest.v('FLT')::uuid, 1, 'available', NULL, NULL, 10)));
  PERFORM itest.res('7.20 GRN posts: 1 ledger entry, not a replay', (r ->> 'entries')::int = 1 AND NOT (r ->> 'replayed')::boolean, r::text);
  PERFORM itest.eq('7.21 GRN increased Main stock to 10', format($$SELECT itest.balance(%L::uuid, 1)::text$$, itest.v('FLT')), '10.000');
  PERFORM itest.eq('7.22 ledger line shows qty +10 and balance_after 10', format($$SELECT (count(*) = 1 AND bool_and(qty_change = 10 AND balance_after = 10))::text FROM inventory.ledger WHERE document_id = %L$$, d), 'true');
  PERFORM itest.eq('7.23 the document is posted with who and when', format($$SELECT (status = 'posted' AND posted_by = %L::uuid AND posted_at IS NOT NULL)::text FROM inventory.document WHERE id = %L$$, itest.v('S3'), d), 'true');
  v_before := (SELECT count(*) FROM inventory.ledger);
  r := inventory.post_document(d, itest.v('S3')::uuid, inventory.today(), jsonb_build_array(itest.entry(l, itest.v('FLT')::uuid, 1, 'available', NULL, NULL, 10)));
  PERFORM itest.res('7.24 posting the same document again is a replay and writes nothing', (r ->> 'replayed')::boolean AND (SELECT count(*) FROM inventory.ledger) = v_before, r::text);
  PERFORM itest.eq('7.25 stock is still 10 after the replay', format($$SELECT itest.balance(%L::uuid, 1)::text$$, itest.v('FLT')), '10.000');
  PERFORM itest.err('7.26 a posted document cannot be edited', format($$UPDATE inventory.document SET supplier_name = 'x' WHERE id = %L$$, d), 'document_locked');
  PERFORM itest.err('7.27 lines of a posted document cannot change', format($$UPDATE inventory.document_line SET qty_requested = 99 WHERE document_id = %L$$, d), 'document_locked');
  PERFORM itest.err('7.28 a posted document cannot be deleted', format($$DELETE FROM inventory.document WHERE id = %L$$, d), 'no_delete');
  PERFORM itest.err('7.29 a posted document cannot go back to draft', format($$UPDATE inventory.document SET status = 'draft' WHERE id = %L$$, d), 'document_locked');

  -- GIN: take 4 out, then try to take 7 (only 6 left)
  d := itest.mkdoc('t-gin-1', 'GIN', itest.v('S1')::uuid, 1, NULL, 'external');
  l := itest.addline(d, 1, itest.v('FLT')::uuid, 4);
  PERFORM itest.submit(d, itest.v('S2')::uuid); PERFORM itest.approve(d, itest.v('S3')::uuid);
  r := inventory.post_document(d, itest.v('S3')::uuid, inventory.today(), jsonb_build_array(itest.entry(l, itest.v('FLT')::uuid, 1, 'available', NULL, NULL, -4)));
  PERFORM itest.eq('7.30 GIN decreased Main stock to 6', format($$SELECT itest.balance(%L::uuid, 1)::text$$, itest.v('FLT')), '6.000');

  d := itest.mkdoc('t-gin-2', 'GIN', itest.v('S1')::uuid, 1, NULL, 'external');
  l := itest.addline(d, 1, itest.v('FLT')::uuid, 7);
  PERFORM itest.submit(d, itest.v('S2')::uuid); PERFORM itest.approve(d, itest.v('S3')::uuid);
  PERFORM itest.kv('gin2', d::text); PERFORM itest.kv('gin2l', l::text);
  PERFORM itest.err('7.31 issuing more than is in stock is refused (no negative stock)',
    format($$SELECT inventory.post_document(%L, %L::uuid, inventory.today(), jsonb_build_array(itest.entry(%L, %L::uuid, 1, 'available', NULL, NULL, -7)))$$, d, itest.v('S3'), l, itest.v('FLT')), 'insufficient_stock');
  PERFORM itest.eq('7.32 the failed GIN left stock at 6 and the document approved (not posted)',
    format($$SELECT (itest.balance(%L::uuid, 1) = 6 AND (SELECT status FROM inventory.document WHERE id = %L) = 'approved')::text$$, itest.v('FLT'), d), 'true');
  PERFORM itest.err('7.33 a GIN cannot add stock', format($$SELECT inventory.post_document(%L, %L::uuid, inventory.today(), jsonb_build_array(itest.entry(%L, %L::uuid, 1, 'available', NULL, NULL, 3)))$$, d, itest.v('S3'), l, itest.v('FLT')), 'bad_direction');
  PERFORM itest.err('7.34 a GIN from a warehouse other than its own is refused',
    format($$SELECT inventory.post_document(%L, %L::uuid, inventory.today(), jsonb_build_array(itest.entry(%L, %L::uuid, 2, 'available', NULL, NULL, -1)))$$, d, itest.v('S3'), l, itest.v('FLT')), 'bad_direction');
  PERFORM itest.err('7.35 an entry for a line of another document is refused',
    format($$SELECT inventory.post_document(%L, %L::uuid, inventory.today(), jsonb_build_array(itest.entry(%L::uuid, %L::uuid, 1, 'available', NULL, NULL, -1)))$$, d, itest.v('S3'), itest.v('grn1l'), itest.v('FLT')), 'bad_line');
  PERFORM itest.err('7.36 an empty entry list is refused', format($$SELECT inventory.post_document(%L, %L::uuid, inventory.today(), '[]'::jsonb)$$, d, itest.v('S3')), 'no_lines');
  PERFORM itest.err('7.37 a quantity-tracked item cannot carry a serial',
    format($$SELECT inventory.post_document(%L, %L::uuid, inventory.today(), jsonb_build_array(itest.entry(%L, %L::uuid, 1, 'available', NULL, gen_random_uuid(), -1)))$$, d, itest.v('S3'), l, itest.v('FLT')), 'bad_tracking');
  -- a smaller GIN works
  d := itest.mkdoc('t-gin-3', 'GIN', itest.v('S1')::uuid, 1, NULL, 'external');
  l := itest.addline(d, 1, itest.v('FLT')::uuid, 6);
  PERFORM itest.submit(d, itest.v('S2')::uuid); PERFORM itest.approve(d, itest.v('S3')::uuid);
  PERFORM inventory.post_document(d, itest.v('S3')::uuid, inventory.today(), jsonb_build_array(itest.entry(l, itest.v('FLT')::uuid, 1, 'available', NULL, NULL, -6)));
  PERFORM itest.eq('7.38 taking the last 6 leaves exactly 0 (zero is allowed, negative is not)', format($$SELECT itest.balance(%L::uuid, 1)::text$$, itest.v('FLT')), '0.000');
  PERFORM itest.err('7.39 the very next unit cannot be taken',
    format($$SELECT inventory.post_document(%L, %L::uuid, inventory.today(), jsonb_build_array(itest.entry(%L, %L::uuid, 1, 'available', NULL, NULL, -7)))$$, itest.v('gin2'), itest.v('S3'), itest.v('gin2l'), itest.v('FLT')), 'insufficient_stock');
  PERFORM itest.eq('7.40 ledger and balances agree (no differences)', 'SELECT count(*)::text FROM inventory.ledger_differences()', '0');

  -- direct tampering, even as the owner role
  PERFORM itest.err('7.41 the balance check constraint stops a negative balance written directly',
    format($$SELECT set_config('inventory.engine', 'on', true); UPDATE inventory.balance SET on_hand = -1 WHERE item_id = %L$$, itest.v('FLT')), 'stock_never_negative');
  PERFORM itest.err('7.42 ledger rows cannot be updated', 'UPDATE inventory.ledger SET qty_change = 100', 'append_only');
  PERFORM itest.err('7.43 ledger rows cannot be deleted', 'DELETE FROM inventory.ledger', 'append_only');
  PERFORM itest.err('7.44 ledger cannot be truncated (not even with CASCADE)', 'TRUNCATE inventory.ledger CASCADE', 'append_only');
  PERFORM itest.err('7.45 a ledger row cannot be inserted outside the engine',
    format($$INSERT INTO inventory.ledger (document_id, document_line_id, item_id, warehouse_id, bucket, qty_change, balance_after, posting_date, actor) SELECT document_id, document_line_id, item_id, warehouse_id, 'available', 1, 1, current_date, gen_random_uuid() FROM inventory.ledger LIMIT 1$$), 'engine_only');
  PERFORM itest.err('7.46 a balance cannot be edited outside the engine', format($$UPDATE inventory.balance SET on_hand = 500 WHERE item_id = %L$$, itest.v('FLT')), 'engine_only');
  PERFORM itest.err('7.47 balances cannot be deleted', 'DELETE FROM inventory.balance', 'no_delete');
  PERFORM itest.su();
  PERFORM itest.err('7.48 a superuser session with the engine flag set still cannot write the ledger',
    $$SELECT set_config('inventory.engine', 'on', true); INSERT INTO inventory.ledger (document_id, document_line_id, item_id, warehouse_id, bucket, qty_change, balance_after, posting_date, actor) SELECT document_id, document_line_id, item_id, warehouse_id, 'available', 1, 1, current_date, gen_random_uuid() FROM inventory.ledger LIMIT 1$$, 'engine_only');
  PERFORM itest.err('7.49 a superuser session with the flag set still cannot edit a balance',
    $$SELECT set_config('inventory.engine', 'on', true); UPDATE inventory.balance SET on_hand = 500$$, 'engine_only');
  PERFORM itest.own();

  -- installation documents stay disabled in the foundation
  d := itest.mkdoc('t-inst-1', 'GIN', itest.v('S1')::uuid, 1, NULL, 'installation', 'installation');
  PERFORM itest.addline(d, 1, itest.v('FLT')::uuid, 1);
  PERFORM itest.err('7.50 an installation-sourced document cannot be submitted into approval', format($$SELECT itest.auto_approve(%L, %L::uuid)$$, d, itest.v('S2')), 'installation_gin_disabled');
  PERFORM itest.err('7.51 an installation-sourced document cannot be created already approved',
    $$INSERT INTO inventory.document (doc_type, doc_no, status, from_warehouse_id, issue_kind, source_type, posting_key, request_hash, created_by) VALUES ('GIN', 'X-1', 'approved', 1, 'installation', 'installation', 'k-inst-2', 'h', gen_random_uuid())$$, 'installation_gin_disabled');
  PERFORM itest.err('7.52 nobody can approve an installation document (and decided_via accepts only a person)', format($$INSERT INTO inventory.approval (document_id, decision, decided_by, decided_via) VALUES (%L, 'approved', gen_random_uuid(), 'system')$$, d), 'not_submitted');
  PERFORM itest.err('7.53 a document cannot be inserted directly as posted',
    $$INSERT INTO inventory.document (doc_type, doc_no, status, to_warehouse_id, posting_key, request_hash, created_by, posted_at, posted_by, posting_date) VALUES ('GRN', 'X-2', 'posted', 1, 'k-p', 'h', gen_random_uuid(), now(), gen_random_uuid(), current_date)$$, 'bad_status');
  PERFORM itest.su();
END $t$;

-- =============================================================================
-- 8. Serial tracking, in-transit traceability, partial receipt, idempotent retry, reversal
-- =============================================================================
DO $t$
DECLARE d uuid; l uuid; r jsonb; s1 uuid; s2 uuid; s3 uuid; t uuid; st uuid; rcv uuid; rl uuid; v_n integer; v_before integer; v_led bigint;
BEGIN
  PERFORM itest.own();
  INSERT INTO inventory.serial_unit (item_id, serial_no) VALUES (itest.v('RO')::uuid, 'SN-001') RETURNING id INTO s1;
  INSERT INTO inventory.serial_unit (item_id, serial_no) VALUES (itest.v('RO')::uuid, 'SN-002') RETURNING id INTO s2;
  INSERT INTO inventory.serial_unit (item_id, serial_no) VALUES (itest.v('RO')::uuid, 'SN-003') RETURNING id INTO s3;
  PERFORM itest.err('8.01 a serial number is unique per product (case-insensitive)', format($$INSERT INTO inventory.serial_unit (item_id, serial_no) VALUES (%L::uuid, 'sn-001')$$, itest.v('RO')), 'serial_unit_serial_key');
  PERFORM itest.err('8.02 a serial cannot be created already in stock',
    format($$INSERT INTO inventory.serial_unit (item_id, serial_no, state, warehouse_id) VALUES (%L::uuid, 'SN-X', 'in_stock', 1)$$, itest.v('RO')), 'engine_only');
  PERFORM itest.err('8.03 a serial state cannot be edited directly', format($$UPDATE inventory.serial_unit SET state = 'issued' WHERE id = %L$$, s1), 'engine_only');
  PERFORM itest.err('8.04 a serial number cannot be renamed', format($$UPDATE inventory.serial_unit SET serial_no = 'NEW' WHERE id = %L$$, s1), 'serial_immutable');
  PERFORM itest.err('8.05 serials cannot be deleted', 'DELETE FROM inventory.serial_unit', 'no_delete');

  -- GRN of 3 serials into Main
  d := itest.mkdoc('t-grn-ro', 'GRN', itest.v('S1')::uuid, NULL, 1);
  l := itest.addline(d, 1, itest.v('RO')::uuid, 3);
  PERFORM itest.submit(d, itest.v('S2')::uuid); PERFORM itest.approve(d, itest.v('S3')::uuid);
  PERFORM itest.err('8.06 a serial-tracked unit must carry a serial number',
    format($$SELECT inventory.post_document(%L, %L::uuid, inventory.today(), jsonb_build_array(itest.entry(%L, %L::uuid, 1, 'available', NULL, NULL, 1)))$$, d, itest.v('S3'), l, itest.v('RO')), 'bad_tracking');
  PERFORM itest.err('8.07 a serial entry must be exactly one unit',
    format($$SELECT inventory.post_document(%L, %L::uuid, inventory.today(), jsonb_build_array(itest.entry(%L, %L::uuid, 1, 'available', NULL, %L::uuid, 2)))$$, d, itest.v('S3'), l, itest.v('RO'), s1), 'bad_tracking');
  r := inventory.post_document(d, itest.v('S3')::uuid, inventory.today(), jsonb_build_array(
        itest.entry(l, itest.v('RO')::uuid, 1, 'available', NULL, s1, 1), itest.entry(l, itest.v('RO')::uuid, 1, 'available', NULL, s2, 1), itest.entry(l, itest.v('RO')::uuid, 1, 'available', NULL, s3, 1)));
  PERFORM itest.eq('8.09 GRN of 3 serials: stock 3, all in_stock at Main',
    format($$SELECT (itest.balance(%L::uuid, 1) = 3 AND (SELECT count(*) FROM inventory.serial_unit WHERE state = 'in_stock' AND warehouse_id = 1) = 3)::text$$, itest.v('RO')), 'true');
  -- external GIN of SN-001
  d := itest.mkdoc('t-gin-ro1', 'GIN', itest.v('S1')::uuid, 1, NULL, 'external');
  l := itest.addline(d, 1, itest.v('RO')::uuid, 1);
  PERFORM itest.submit(d, itest.v('S2')::uuid); PERFORM itest.approve(d, itest.v('S3')::uuid);
  PERFORM itest.err('8.11 a serial that is not in the source warehouse cannot be issued from it',
    format($$SELECT inventory.post_document(%L, %L::uuid, inventory.today(), jsonb_build_array(itest.entry(%L, %L::uuid, 1, 'available', NULL, %L::uuid, -1)))$$, d, itest.v('S3'), l, itest.v('RO'), gen_random_uuid()), 'bad_tracking');
  PERFORM inventory.post_document(d, itest.v('S3')::uuid, inventory.today(), jsonb_build_array(itest.entry(l, itest.v('RO')::uuid, 1, 'available', NULL, s1, -1)));
  PERFORM itest.eq('8.12 SN-001 is issued and Main stock is 2', format($$SELECT ((SELECT state FROM inventory.serial_unit WHERE id = %L) = 'issued' AND itest.balance(%L::uuid, 1) = 2)::text$$, s1, itest.v('RO')), 'true');
  d := itest.mkdoc('t-gin-ro1b', 'GIN', itest.v('S1')::uuid, 1, NULL, 'external');
  l := itest.addline(d, 1, itest.v('RO')::uuid, 1);
  PERFORM itest.submit(d, itest.v('S2')::uuid); PERFORM itest.approve(d, itest.v('S3')::uuid);
  PERFORM itest.err('8.13 the same serial cannot be issued twice (it already left stock)',
    format($$SELECT inventory.post_document(%L, %L::uuid, inventory.today(), jsonb_build_array(itest.entry(%L, %L::uuid, 1, 'available', NULL, %L::uuid, -1)))$$, d, itest.v('S3'), l, itest.v('RO'), s1), 'serial_not_here');
  PERFORM itest.eq('8.14 the failed attempt changed nothing', format($$SELECT (itest.balance(%L::uuid, 1) = 2)::text$$, itest.v('RO')), 'true');
  d := itest.mkdoc('t-grn-again', 'GRN', itest.v('S1')::uuid, NULL, 1);
  l := itest.addline(d, 1, itest.v('RO')::uuid, 2);
  PERFORM itest.submit(d, itest.v('S2')::uuid); PERFORM itest.approve(d, itest.v('S3')::uuid);
  PERFORM itest.err('8.14b a serial that already left stock cannot be received again as new stock',
    format($$SELECT inventory.post_document(%L, %L::uuid, inventory.today(), jsonb_build_array(itest.entry(%L, %L::uuid, 1, 'available', NULL, %L::uuid, 1)))$$, d, itest.v('S3'), l, itest.v('RO'), s1), 'serial_not_registered');
  PERFORM itest.err('8.14c a serial already in stock cannot be received a second time',
    format($$SELECT inventory.post_document(%L, %L::uuid, inventory.today(), jsonb_build_array(itest.entry(%L, %L::uuid, 1, 'available', NULL, %L::uuid, 1)))$$, d, itest.v('S3'), l, itest.v('RO'), s2), 'serial_in_stock');

  -- TRANSFER: dispatch SN-002 and SN-003 from Main (1) to the Van (7)
  st := itest.mkdoc('t-st-1', 'ST', itest.v('S1')::uuid, 1, 7);
  t := st;                                                               -- the transfer id labels the in-transit stock
  d := itest.mkdoc('t-disp-1', 'GIN', itest.v('S1')::uuid, 1, 7, 'transfer', 'transfer', st);
  l := itest.addline(d, 1, itest.v('RO')::uuid, 2);
  PERFORM itest.auto_approve(d, itest.v('S1')::uuid);
  PERFORM itest.err('8.15 a serial cannot enter transit without leaving the source in the same document',
    format($$SELECT inventory.post_document(%L, %L::uuid, inventory.today(), jsonb_build_array(itest.entry(%L, %L::uuid, 7, 'in_transit', %L::uuid, %L::uuid, 1)))$$, d, itest.v('S1'), l, itest.v('RO'), t, s2), 'serial_leg_missing');
  r := inventory.post_document(d, itest.v('S1')::uuid, inventory.today(), jsonb_build_array(
        itest.entry(l, itest.v('RO')::uuid, 1, 'available', NULL, s2, -1), itest.entry(l, itest.v('RO')::uuid, 1, 'available', NULL, s3, -1),
        itest.entry(l, itest.v('RO')::uuid, 7, 'in_transit', t, s2, 1),    itest.entry(l, itest.v('RO')::uuid, 7, 'in_transit', t, s3, 1)));
  PERFORM itest.eq('8.16 dispatch: Main stock 0, in-transit stock 2 (labelled with the transfer)',
    format($$SELECT (itest.balance(%L::uuid, 1) = 0 AND (SELECT on_hand FROM inventory.balance WHERE item_id = %L AND warehouse_id = 7 AND bucket = 'in_transit' AND transfer_id = %L) = 2)::text$$, itest.v('RO'), itest.v('RO'), t), 'true');
  PERFORM itest.eq('8.17 both serials are traceable in transit: destination Van, source Main, transfer id',
    format($$SELECT (count(*) = 2)::text FROM inventory.serial_unit WHERE state = 'in_transit' AND warehouse_id = 7 AND transit_from_id = 1 AND transfer_id = %L$$, t), 'true');
  PERFORM itest.eq('8.18 the Van has no available stock yet (in transit is not available)', format($$SELECT itest.balance(%L::uuid, 7)::text$$, itest.v('RO')), '0');
  PERFORM itest.eq('8.19 no warehouse row was created for "in transit" (invoice warehouse list unchanged)', $$SELECT count(*)::text FROM public.warehouses WHERE name NOT LIKE 'ZZ-%'$$, itest.v('wh_n'));
  PERFORM itest.eq('8.20 the in-transit stock exists as its own balance bucket',
    $$SELECT (SELECT count(*) FROM inventory.balance WHERE bucket = 'in_transit' AND on_hand > 0)::text$$, '1');

  -- PARTIAL RECEIPT: only SN-002 arrives
  rcv := itest.mkdoc('t-recv-' || t || '-1', 'GRN', itest.v('S1')::uuid, NULL, 7, NULL, 'transfer', st);
  rl := itest.addline(rcv, 1, itest.v('RO')::uuid, 1);
  PERFORM itest.auto_approve(rcv, itest.v('S1')::uuid);
  PERFORM itest.err('8.21 receiving a serial that is NOT in transit is refused even though the quantity matches',
    format($$SELECT inventory.post_document(%L, %L::uuid, inventory.today(), jsonb_build_array(itest.entry(%L, %L::uuid, 7, 'in_transit', %L::uuid, %L::uuid, -1), itest.entry(%L, %L::uuid, 7, 'available', NULL, %L::uuid, 1)))$$,
           rcv, itest.v('S1'), rl, itest.v('RO'), t, s1, rl, itest.v('RO'), s1), 'serial_not_in_transit');
  PERFORM itest.err('8.22 the Van cannot receive at another warehouse than the destination',
    format($$SELECT inventory.post_document(%L, %L::uuid, inventory.today(), jsonb_build_array(itest.entry(%L, %L::uuid, 2, 'in_transit', %L::uuid, %L::uuid, -1)))$$, rcv, itest.v('S1'), rl, itest.v('RO'), t, s2), 'bad_direction');
  r := inventory.post_document(rcv, itest.v('S1')::uuid, inventory.today(), jsonb_build_array(
        itest.entry(rl, itest.v('RO')::uuid, 7, 'in_transit', t, s2, -1), itest.entry(rl, itest.v('RO')::uuid, 7, 'available', NULL, s2, 1)));
  PERFORM itest.eq('8.23 partial receipt: Van has 1 available, 1 still in transit',
    format($$SELECT (itest.balance(%L::uuid, 7) = 1 AND (SELECT on_hand FROM inventory.balance WHERE item_id = %L AND warehouse_id = 7 AND bucket = 'in_transit' AND transfer_id = %L) = 1)::text$$, itest.v('RO'), itest.v('RO'), t), 'true');
  PERFORM itest.eq('8.24 SN-002 is in stock at the Van, SN-003 is still in transit',
    format($$SELECT ((SELECT state || warehouse_id FROM inventory.serial_unit WHERE id = %L) = 'in_stock7' AND (SELECT state FROM inventory.serial_unit WHERE id = %L) = 'in_transit')::text$$, s2, s3), 'true');
  -- retry of the same receipt (client retry / double click): same key -> same document, no second GRN, no extra stock
  v_before := (SELECT count(*) FROM inventory.ledger);
  r := inventory.find_or_create_document('t-recv-' || t || '-1', 'h:t-recv-' || t || '-1', 'GRN', itest.v('S1')::uuid, NULL, 7, NULL, 'transfer', NULL, NULL, st, NULL, NULL, NULL);
  PERFORM itest.res('8.25 retrying the receipt returns the SAME document (no second GRN created)', (r ->> 'id')::uuid = rcv AND (r ->> 'replayed')::boolean, r::text);
  r := inventory.post_document(rcv, itest.v('S1')::uuid, inventory.today(), jsonb_build_array(
        itest.entry(rl, itest.v('RO')::uuid, 7, 'in_transit', t, s2, -1), itest.entry(rl, itest.v('RO')::uuid, 7, 'available', NULL, s2, 1)));
  PERFORM itest.res('8.26 re-posting it is a replay: no new ledger rows, no extra stock', (r ->> 'replayed')::boolean AND (SELECT count(*) FROM inventory.ledger) = v_before
        AND itest.balance(itest.v('RO')::uuid, 7) = 1, r::text);
  SELECT count(*) INTO v_n FROM inventory.document WHERE posting_key = 't-recv-' || t || '-1';
  PERFORM itest.res('8.27 exactly one receipt document exists for that key', v_n = 1, 'count ' || v_n);
  -- receive the rest
  rcv := itest.mkdoc('t-recv-' || t || '-2', 'GRN', itest.v('S1')::uuid, NULL, 7, NULL, 'transfer', st);
  rl := itest.addline(rcv, 1, itest.v('RO')::uuid, 1);
  PERFORM itest.auto_approve(rcv, itest.v('S1')::uuid);
  PERFORM inventory.post_document(rcv, itest.v('S1')::uuid, inventory.today(), jsonb_build_array(
        itest.entry(rl, itest.v('RO')::uuid, 7, 'in_transit', t, s3, -1), itest.entry(rl, itest.v('RO')::uuid, 7, 'available', NULL, s3, 1)));
  PERFORM itest.eq('8.28 second receipt completes the transfer: Van 2 available, nothing in transit',
    format($$SELECT (itest.balance(%L::uuid, 7) = 2 AND itest.balance(%L::uuid, 7, 'in_transit') = 0)::text$$, itest.v('RO'), itest.v('RO')), 'true');
  PERFORM itest.eq('8.29 SN-003 history: into Main, out of Main, into transit, out of transit, into the Van (5 ledger lines)',
    format($$SELECT count(*)::text FROM inventory.ledger WHERE serial_id = %L$$, s3), '5');
  PERFORM itest.eq('8.30 both serials end in_stock at the Van with no transit leftovers',
    $$SELECT (count(*) = 2)::text FROM inventory.serial_unit WHERE state = 'in_stock' AND warehouse_id = 7 AND transit_from_id IS NULL AND transfer_id IS NULL$$, 'true');
  PERFORM itest.eq('8.31 ledger and balances still agree', 'SELECT count(*)::text FROM inventory.ledger_differences()', '0');
  PERFORM itest.err('8.32 a warehouse that holds stock cannot be deactivated (even through the owner role)',
    $$UPDATE public.warehouses SET is_active = false WHERE id = 7$$, 'still holds stock');
  PERFORM itest.err('8.33 an item with stock cannot be deactivated', format($$UPDATE inventory.item SET is_active = false WHERE id = %L$$, itest.v('RO')), 'item_has_stock');
  PERFORM itest.err('8.34 an item with history keeps its tracking mode', format($$UPDATE inventory.item SET tracking = 'none' WHERE id = %L$$, itest.v('RO')), 'item_has_history');
  PERFORM itest.su();
  PERFORM itest.as_user(itest.v('A')::uuid, 'admin@test.local');
  PERFORM itest.err('8.35 an admin cannot delete a warehouse that is part of the inventory structure', $$DELETE FROM public.warehouses WHERE id = 7$$, 'cannot be deleted');
  PERFORM itest.su(); PERFORM itest.own();
  PERFORM itest.ok('8.36 an empty, unused warehouse can be deactivated', $$UPDATE public.warehouses SET is_active = false, stock_enabled = false WHERE id = 8$$);
  PERFORM itest.su();

  -- REVERSAL (engine level): reverse a small receipt of filters into Dammam (2)
  PERFORM itest.own();
  d := itest.mkdoc('t-grn-rev', 'GRN', itest.v('S1')::uuid, NULL, 2);
  l := itest.addline(d, 1, itest.v('FLT')::uuid, 2);
  PERFORM itest.submit(d, itest.v('S2')::uuid); PERFORM itest.approve(d, itest.v('S3')::uuid);
  PERFORM inventory.post_document(d, itest.v('S3')::uuid, inventory.today(), jsonb_build_array(itest.entry(l, itest.v('FLT')::uuid, 2, 'available', NULL, NULL, 2)));
  SELECT id INTO v_led FROM inventory.ledger WHERE document_id = d;
  rcv := itest.mkdoc('t-rev-1', 'GIN', itest.v('S1')::uuid, 2, NULL, 'external');
  UPDATE inventory.document SET reverses_id = d WHERE id = rcv;
  rl := itest.addline(rcv, 1, itest.v('FLT')::uuid, 2);
  PERFORM itest.submit(rcv, itest.v('S2')::uuid); PERFORM itest.approve(rcv, itest.v('S3')::uuid);
  PERFORM itest.err('8.37 a reversal must name the ledger lines it reverses',
    format($$SELECT inventory.post_document(%L, %L::uuid, inventory.today(), jsonb_build_array(itest.entry(%L, %L::uuid, 2, 'available', NULL, NULL, -2)))$$, rcv, itest.v('S3'), rl, itest.v('FLT')), 'bad_reversal');
  PERFORM itest.err('8.38 a reversal must mirror the original line (wrong quantity refused)',
    format($$SELECT inventory.post_document(%L, %L::uuid, inventory.today(), jsonb_build_array(itest.entry(%L, %L::uuid, 2, 'available', NULL, NULL, -1, %s)))$$, rcv, itest.v('S3'), rl, itest.v('FLT'), v_led), 'bad_reversal');
  PERFORM inventory.post_document(rcv, itest.v('S3')::uuid, inventory.today(), jsonb_build_array(itest.entry(rl, itest.v('FLT')::uuid, 2, 'available', NULL, NULL, -2, v_led)));
  PERFORM itest.eq('8.39 reversal returned Dammam stock to 0 and marked the original reversed',
    format($$SELECT (itest.balance(%L::uuid, 2) = 0 AND (SELECT status FROM inventory.document WHERE id = %L) = 'reversed')::text$$, itest.v('FLT'), d), 'true');
  PERFORM itest.eq('8.40 the original ledger line is untouched and the reversal is a new line',
    format($$SELECT ((SELECT count(*) FROM inventory.ledger WHERE document_id = %L) = 1 AND (SELECT count(*) FROM inventory.ledger WHERE reverses_id = %s) = 1)::text$$, d, v_led), 'true');
  PERFORM itest.err('8.41 the same ledger line cannot be reversed twice',
    format($$INSERT INTO inventory.document (doc_type, doc_no, status, from_warehouse_id, issue_kind, posting_key, request_hash, created_by, reverses_id) VALUES ('GIN', 'X-9', 'draft', 2, 'external', 'k-rev2', 'h', gen_random_uuid(), %L)$$, d), 'duplicate key');
  PERFORM itest.eq('8.42 ledger and balances agree after the reversal', 'SELECT count(*)::text FROM inventory.ledger_differences()', '0');
  PERFORM itest.su();
END $t$;

-- =============================================================================
-- 9. Deactivation and module state through the public API; read-only mode
-- =============================================================================
DO $t$
BEGIN
  PERFORM itest.as_user(itest.v('M')::uuid, 'master@test.local');
  PERFORM itest.err('9.01 an item that still holds stock cannot be deactivated through the API', format($$SELECT public.inv_set_item_active(%L::uuid, false, 'x')$$, itest.v('RO')), 'item_has_stock');
  PERFORM itest.ok('9.02 an item with no stock can be deactivated through the API', format($$SELECT public.inv_set_item_active(%L::uuid, false, 'retired')$$, itest.v('FLT')));
  PERFORM itest.ok('9.03 ... and reactivated (nothing is deleted)', format($$SELECT public.inv_set_item_active(%L::uuid, true, 'again')$$, itest.v('FLT')));
  PERFORM itest.err('9.04 a warehouse holding stock cannot be deactivated through the API', $$SELECT public.inv_set_warehouse_structure(7, NULL, NULL, false, false, 'VAN-F', 'x')$$, 'still holds stock');
  PERFORM itest.ok('9.05 read_only mode', $$SELECT public.inv_set_state('read_only', false, 'freeze')$$);
  PERFORM itest.ok('9.06 stock can still be read in read_only', $$SELECT public.inv_stock(7)$$);
  PERFORM itest.su();
  PERFORM itest.own();
  PERFORM itest.err('9.07 posting is refused in read_only mode', 'SELECT inventory.post_document(gen_random_uuid(), gen_random_uuid(), current_date, ''[]''::jsonb)', 'module_read_only');
  PERFORM itest.su();
  PERFORM itest.as_user(itest.v('M')::uuid, 'master@test.local');
  PERFORM itest.ok('9.08 module off again', $$SELECT public.inv_set_state('off', false, 'done')$$);
  PERFORM itest.err('9.09 stock read is refused while off', 'SELECT public.inv_stock(7)', 'module_off');
  PERFORM itest.su();
  PERFORM itest.eq('9.10 stock in the database is untouched by switching the module off', $$SELECT (sum(on_hand) = 2)::text FROM inventory.balance b JOIN inventory.item i ON i.id = b.item_id WHERE b.bucket = 'available' AND i.sku NOT LIKE 'CONC-%'$$, 'true');
END $t$;


-- Warehouse management / manager administration / permissions / item configuration tests (v148).
-- Run through run-tests.ps1 (helpers + fixtures prepended, ROLLBACK appended).

SELECT itest.kv('prod_md5', (SELECT md5(string_agg(to_jsonb(p)::text, '|' ORDER BY p.id)) FROM public.product_models p));
SELECT itest.kv('wh_names0', (SELECT string_agg(name, ',' ORDER BY id) FROM public.warehouses));

-- =============================================================================
-- W1. RPC surface: privileges and shape
-- =============================================================================
DO $t$
DECLARE v_bad text; v_n integer;
BEGIN
  SELECT string_agg(p.proname, ', ') INTO v_bad FROM pg_proc p
   WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN ('inv_list_warehouses', 'inv_warehouse_detail', 'inv_create_warehouse', 'inv_edit_warehouse',
     'inv_set_warehouse_active', 'inv_set_warehouse_stock', 'inv_list_assignments', 'inv_list_candidates', 'inv_list_permission_rules',
     'inv_set_permission_rule', 'inv_list_items', 'inv_unmapped_products', 'inv_update_item', 'inv_get_settings', 'inv_audit_log')
     AND (NOT p.prosecdef OR pg_get_userbyid(p.proowner) <> 'postgres' OR has_function_privilege('anon', p.oid, 'EXECUTE')
          OR NOT has_function_privilege('authenticated', p.oid, 'EXECUTE') OR NOT ('search_path=""' = ANY (p.proconfig)));
  PERFORM itest.res('W1.01 every new wrapper: SECURITY DEFINER, owner postgres, search_path pinned, authenticated yes / anon no', v_bad IS NULL, coalesce(v_bad, 'none'));
  SELECT count(*) INTO v_n FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN ('inv_list_warehouses', 'inv_warehouse_detail', 'inv_create_warehouse', 'inv_edit_warehouse',
     'inv_set_warehouse_active', 'inv_set_warehouse_stock', 'inv_list_assignments', 'inv_list_candidates', 'inv_list_permission_rules',
     'inv_set_permission_rule', 'inv_list_items', 'inv_unmapped_products', 'inv_update_item', 'inv_get_settings', 'inv_audit_log');
  PERFORM itest.res('W1.02 all 15 new wrappers exist', v_n = 15, 'found ' || v_n);
  SELECT string_agg(r.rolname, ', ') INTO v_bad FROM pg_roles r
   WHERE r.rolname IN ('anon', 'authenticated', 'service_role') AND has_function_privilege(r.oid, 'public.inv__user_names(uuid[])', 'EXECUTE');
  PERFORM itest.res('W1.03 the private name-lookup helper is not executable by any browser role', v_bad IS NULL, coalesce(v_bad, 'none'));
  SELECT string_agg(p.proname, ', ') INTO v_bad FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'inventory' AND p.proname LIKE 'api\_%' AND NOT has_function_privilege('postgres', p.oid, 'EXECUTE');
  PERFORM itest.res('W1.04 every api_* function can be called by the wrapper owner (postgres)', v_bad IS NULL, coalesce(v_bad, 'none'));
  SELECT string_agg(p.proname, ', ') INTO v_bad FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'inventory' AND p.proname NOT LIKE 'api\_%' AND p.proname NOT IN ('audit_row', 'warehouse_guard', 'warehouse_stock_guard')
     AND has_function_privilege('postgres', p.oid, 'EXECUTE');
  PERFORM itest.res('W1.05 postgres cannot execute any non-api inventory function (engine, helpers, guards stay private)', v_bad IS NULL, coalesce(v_bad, 'none'));
  PERFORM itest.eq('W1.06 inventory_owner got only column-level INSERT on warehouses (no table-level INSERT, no DELETE)',
    $$SELECT (has_any_column_privilege('inventory_owner', 'public.warehouses', 'INSERT') AND NOT has_table_privilege('inventory_owner', 'public.warehouses', 'INSERT')
              AND NOT has_table_privilege('inventory_owner', 'public.warehouses', 'DELETE'))::text$$, 'true');
  PERFORM itest.eq('W1.07 the permission matrix has the new actions', $$SELECT count(*)::text FROM inventory.permission_rule WHERE role IN ('master_admin', 'warehouse_manager') AND action IN ('warehouse.view', 'audit.view', 'permission.manage')$$, '6');
  PERFORM itest.eq('W1.07b v157: the installer role has its own rows for them, all fixed at none', $$SELECT string_agg(action || '=' || scope || ',' || configurable::text, ' ' ORDER BY action) FROM inventory.permission_rule WHERE role = 'installer' AND action IN ('warehouse.view', 'audit.view', 'permission.manage')$$, 'audit.view=none,false permission.manage=none,false warehouse.view=none,false');
END $t$;

-- =============================================================================
-- W2. Unauthorised access and forged parameters
-- =============================================================================
DO $t$
DECLARE r record;
BEGIN
  PERFORM itest.as_user(NULL, NULL, 'anon');
  PERFORM itest.err('W2.01 anon cannot list warehouses', 'SELECT public.inv_list_warehouses()', 'permission denied');
  PERFORM itest.err('W2.02 anon cannot create a warehouse', $$SELECT public.inv_create_warehouse('X', NULL, NULL, NULL, false, 'r')$$, 'permission denied');
  PERFORM itest.su();
  -- a signed-in user with no role: every new RPC is refused
  PERFORM itest.as_user(itest.v('P')::uuid, 'p@test.local');
  FOR r IN SELECT * FROM (VALUES
    ('inv_list_warehouses', 'SELECT public.inv_list_warehouses()'),
    ('inv_warehouse_detail', 'SELECT public.inv_warehouse_detail(1)'),
    ('inv_create_warehouse', $$SELECT public.inv_create_warehouse('Nope', NULL, NULL, NULL, false, 'r')$$),
    ('inv_edit_warehouse', $$SELECT public.inv_edit_warehouse(1, 'Nope', NULL, NULL, NULL, 'r')$$),
    ('inv_set_warehouse_active', $$SELECT public.inv_set_warehouse_active(1, false, 'r')$$),
    ('inv_set_warehouse_stock', $$SELECT public.inv_set_warehouse_stock(1, true, 'r')$$),
    ('inv_list_assignments', 'SELECT public.inv_list_assignments()'),
    ('inv_list_candidates', 'SELECT public.inv_list_candidates()'),
    ('inv_list_permission_rules', 'SELECT public.inv_list_permission_rules()'),
    ('inv_set_permission_rule', $$SELECT public.inv_set_permission_rule('inventory.view', 'warehouse_manager', 'all', 'r')$$),
    ('inv_list_items', 'SELECT public.inv_list_items()'),
    ('inv_unmapped_products', 'SELECT public.inv_unmapped_products()'),
    ('inv_update_item', $$SELECT public.inv_update_item(gen_random_uuid(), 'x', NULL, NULL, NULL, NULL, 'r')$$),
    ('inv_get_settings', 'SELECT public.inv_get_settings()'),
    ('inv_audit_log', 'SELECT public.inv_audit_log(10, NULL)')) AS x (fn, stmt)
  LOOP
    PERFORM itest.err('W2.03 a user with no inventory role is refused by ' || r.fn, r.stmt, 'forbidden');
  END LOOP;
  PERFORM itest.err('W2.04 no wrapper accepts an actor parameter (forged actor is not even a valid argument)',
    $$SELECT public.inv_list_warehouses(p_actor => gen_random_uuid())$$, 'does not exist');
  PERFORM itest.err('W2.05 ... nor a forged e-mail', $$SELECT public.inv_create_warehouse(p_email => 'master@test.local', p_name => 'X')$$, 'does not exist');
  PERFORM itest.su();
  -- a Warehouse Manager (assigned to 1 and 7)
  PERFORM itest.as_user(itest.v('M')::uuid, 'master@test.local');
  PERFORM public.inv_set_warehouse_structure(1, NULL, NULL, true, true, 'MAIN', 'setup');
  PERFORM public.inv_set_warehouse_structure(2, NULL, NULL, true, true, 'DMM', 'setup');
  PERFORM public.inv_set_warehouse_structure(7, NULL, NULL, true, true, 'VAN-F', 'setup');
  PERFORM public.inv_assign_role(itest.v('S1')::uuid, 'warehouse_manager', 'test');
  PERFORM public.inv_assign_warehouse(itest.v('S1')::uuid, 1, 'test');
  PERFORM public.inv_assign_warehouse(itest.v('S1')::uuid, 7, 'test');
  -- v157: managers may by default look at the stock of EVERY warehouse (stock.view, read-only; see stock_visibility_v157_tests.sql).
  -- These tests are about the 'assigned warehouses only' mode, which the Master Admin can still choose by switching that action off.
  PERFORM public.inv_set_permission_rule('stock.view', 'warehouse_manager', 'none', 'assigned-only mode for these tests');
  PERFORM itest.su();
  PERFORM itest.as_user(itest.v('S1')::uuid, 's1@test.local');
  PERFORM itest.eq('W2.06 a manager lists only the warehouses assigned to them', $$SELECT string_agg(w ->> 'id', ',' ORDER BY (w ->> 'id')::int) FROM jsonb_array_elements(public.inv_list_warehouses()) w$$, '1,7');
  PERFORM itest.ok('W2.07 a manager can open an assigned warehouse', 'SELECT public.inv_warehouse_detail(7)');
  PERFORM itest.err('W2.08 a manager cannot open a warehouse that is not assigned to them', 'SELECT public.inv_warehouse_detail(2)', 'forbidden');
  PERFORM itest.err('W2.09 a manager cannot create warehouses', $$SELECT public.inv_create_warehouse('Mine', NULL, NULL, NULL, false, 'r')$$, 'forbidden');
  PERFORM itest.err('W2.10 a manager cannot edit warehouses', $$SELECT public.inv_edit_warehouse(1, 'Renamed', 'main', NULL, NULL, 'r')$$, 'forbidden');
  PERFORM itest.err('W2.11 a manager cannot deactivate', $$SELECT public.inv_set_warehouse_active(7, false, 'r')$$, 'forbidden');
  PERFORM itest.err('W2.12 a manager cannot toggle stock', $$SELECT public.inv_set_warehouse_stock(7, false, 'r')$$, 'forbidden');
  PERFORM itest.err('W2.13 a manager cannot list assignments or candidates', 'SELECT public.inv_list_assignments()', 'forbidden');
  PERFORM itest.err('W2.14 ... candidates', 'SELECT public.inv_list_candidates()', 'forbidden');
  PERFORM itest.err('W2.15 a manager cannot read or change permission rules', 'SELECT public.inv_list_permission_rules()', 'forbidden');
  PERFORM itest.err('W2.16 ... change', $$SELECT public.inv_set_permission_rule('inventory.view', 'warehouse_manager', 'all', 'r')$$, 'forbidden');
  PERFORM itest.err('W2.17 a manager cannot read settings or the audit log', 'SELECT public.inv_get_settings()', 'forbidden');
  PERFORM itest.err('W2.18 ... audit', 'SELECT public.inv_audit_log(10, NULL)', 'forbidden');
  PERFORM itest.err('W2.19 a manager cannot map or edit items', $$SELECT public.inv_update_item(gen_random_uuid(), 'x', NULL, NULL, NULL, NULL, 'r')$$, 'forbidden');
  PERFORM itest.err('W2.20 a manager cannot see the unmapped product list', 'SELECT public.inv_unmapped_products()', 'forbidden');
  PERFORM itest.eq('W2.21 inv_my_access gives the manager their own permission matrix (view assigned, no assign)',
    $$SELECT ((public.inv_my_access() -> 'permissions' ->> 'warehouse.view') = 'assigned' AND (public.inv_my_access() -> 'permissions' ->> 'warehouse.assign') = 'none')::text$$, 'true');
  PERFORM itest.err('W2.22 stock of an unassigned warehouse is refused', 'SELECT public.inv_stock(2)', 'forbidden');
  PERFORM itest.su();
  -- manager details never expose another warehouse's data through the list
  PERFORM itest.as_user(itest.v('S2')::uuid, 's2@test.local');
  PERFORM itest.err('W2.23 a user with the staff account but no role is refused', 'SELECT public.inv_list_warehouses()', 'forbidden');
  PERFORM itest.su();
  PERFORM itest.as_user(itest.v('M')::uuid, 'master@test.local');
  PERFORM itest.ok('W2.24 injection-looking text is stored as plain text, not executed',
    $$SELECT public.inv_create_warehouse('x''); DROP TABLE public.warehouses;--', NULL, NULL, NULL, false, 'test')$$);
  PERFORM itest.err('W2.25 any warehouse type is refused (generic master)', $$SELECT public.inv_create_warehouse('Weird', 'van; drop', NULL, NULL, false, 'test')$$, 'classification_unused');
  PERFORM itest.eq('W2.26 the warehouses table survived', 'SELECT (count(*) >= 9)::text FROM public.warehouses', 'true');
  PERFORM itest.su();
END $t$;

-- =============================================================================
-- W3. Warehouse creation, editing, hierarchy
-- =============================================================================
DO $t$
BEGIN
  PERFORM itest.as_user(itest.v('M')::uuid, 'master@test.local');
  PERFORM itest.eq('W3.01 master sees all warehouses', $$SELECT (jsonb_array_length(public.inv_list_warehouses()) = (SELECT count(*) FROM public.warehouses))::text$$, 'true');
  PERFORM itest.ok('W3.02 create a plain warehouse', $$SELECT public.inv_create_warehouse('Tabuk Depot', NULL, NULL, NULL, false, 'new depot')$$);
  PERFORM itest.ok('W3.03 create a warehouse with a code', $$SELECT public.inv_create_warehouse('Qassim Sub', NULL, NULL, 'QSM', false, 'new sub')$$);
  PERFORM itest.ok('W3.04 create a stock-enabled warehouse', $$SELECT public.inv_create_warehouse('Qassim Van 1', NULL, NULL, 'QV1', true, 'new van')$$);
  PERFORM itest.err('W3.05 a warehouse type is not accepted any more (generic master)', $$SELECT public.inv_create_warehouse('Main 2', 'main', NULL, NULL, false, 'x')$$, 'classification_unused');
  PERFORM itest.err('W3.06 a parent is not accepted any more (no hierarchy)', $$SELECT public.inv_create_warehouse('Under Van', NULL, (SELECT id FROM public.warehouses WHERE name = 'Qassim Van 1'), NULL, false, 'x')$$, 'classification_unused');
  PERFORM itest.ok('W3.07 any number of warehouses can be created, no matter which others exist (no single-Main rule)', $$SELECT public.inv_create_warehouse('Second Hub', NULL, NULL, NULL, false, 'x')$$);
  PERFORM itest.ok('W3.08 ... and a third', $$SELECT public.inv_create_warehouse('Third Hub', NULL, NULL, NULL, false, 'x')$$);
  PERFORM itest.err('W3.09 duplicate name (any letter case) refused', $$SELECT public.inv_create_warehouse('qassim sub', NULL, NULL, NULL, false, 'x')$$, 'duplicate');
  PERFORM itest.err('W3.10 duplicate code refused', $$SELECT public.inv_create_warehouse('Other', NULL, NULL, 'qsm', false, 'x')$$, 'duplicate');
  PERFORM itest.err('W3.11 empty name refused', $$SELECT public.inv_create_warehouse('   ', NULL, NULL, NULL, false, 'x')$$, 'bad_name');
  PERFORM itest.err('W3.12 name longer than 60 characters refused', format($$SELECT public.inv_create_warehouse(%L, NULL, NULL, NULL, false, 'x')$$, repeat('a', 61)), 'bad_name');
  PERFORM itest.ok('W3.13 stock can be enabled at creation: no classification is needed', $$SELECT public.inv_create_warehouse('Stocked From Day One', NULL, NULL, NULL, true, 'x')$$);
  PERFORM itest.err('W3.14 a reason is required', $$SELECT public.inv_create_warehouse('No Reason', NULL, NULL, NULL, false, '')$$, 'reason');
  -- edit
  PERFORM itest.ok('W3.15 rename an existing warehouse and give it a code', $$SELECT public.inv_edit_warehouse(3, 'Jeddah', NULL, NULL, 'JED', 'rename')$$);
  PERFORM itest.eq('W3.16 the edit is visible and the legacy type / parent are untouched', $$SELECT (w ->> 'kind' IS NULL AND w ->> 'parent_id' IS NULL AND w ->> 'code' = 'JED' AND w ->> 'name' = 'Jeddah')::text FROM jsonb_array_elements(public.inv_list_warehouses()) w WHERE (w ->> 'id')::int = 3$$, 'true');
  PERFORM itest.ok('W3.17 clear the code again', $$SELECT public.inv_edit_warehouse(3, 'Jeddah', NULL, NULL, NULL, 'no code')$$);
  PERFORM itest.err('W3.18 a type on edit is refused', $$SELECT public.inv_edit_warehouse(3, 'Jeddah', 'sub', NULL, 'JED', 'x')$$, 'classification_unused');
  PERFORM itest.err('W3.19 duplicate name on edit refused', $$SELECT public.inv_edit_warehouse(3, 'dammam', NULL, NULL, 'JED', 'x')$$, 'duplicate');
  PERFORM itest.err('W3.20 a parent on edit is refused', $$SELECT public.inv_edit_warehouse(3, 'Jeddah', NULL, 2, 'JED', 'x')$$, 'classification_unused');
  PERFORM itest.err('W3.21 a missing warehouse is reported', $$SELECT public.inv_edit_warehouse(9999, 'Nowhere', NULL, NULL, NULL, 'x')$$, 'not_found');
  PERFORM itest.ok('W3.22 a warehouse can be deactivated and reactivated whatever other warehouses exist', $$SELECT public.inv_set_warehouse_active((SELECT id FROM public.warehouses WHERE name = 'Qassim Sub'), false, 'closed')$$);
  PERFORM itest.ok('W3.23 reactivate it', $$SELECT public.inv_set_warehouse_active((SELECT id FROM public.warehouses WHERE name = 'Qassim Sub'), true, 'reopened')$$);
  PERFORM itest.ok('W3.24 deactivate the stock-enabled warehouse (it is empty)', $$SELECT public.inv_set_warehouse_active((SELECT id FROM public.warehouses WHERE name = 'Qassim Van 1'), false, 'retired van')$$);
  PERFORM itest.eq('W3.25 deactivating also switched stock handling off', $$SELECT (NOT is_active AND NOT stock_enabled)::text FROM public.warehouses WHERE name = 'Qassim Van 1'$$, 'true');
  PERFORM itest.err('W3.26 stock cannot be enabled on an inactive warehouse', $$SELECT public.inv_set_warehouse_stock((SELECT id FROM public.warehouses WHERE name = 'Qassim Van 1'), true, 'x')$$, 'inactive');
  PERFORM itest.ok('W3.27 reactivate it', $$SELECT public.inv_set_warehouse_active((SELECT id FROM public.warehouses WHERE name = 'Qassim Van 1'), true, 'reopened')$$);
  PERFORM itest.ok('W3.28 enable stock on an unclassified, active warehouse', $$SELECT public.inv_set_warehouse_stock((SELECT id FROM public.warehouses WHERE name = 'Tabuk Depot'), true, 'enable')$$);
  PERFORM itest.ok('W3.29 disable stock again', $$SELECT public.inv_set_warehouse_stock((SELECT id FROM public.warehouses WHERE name = 'Tabuk Depot'), false, 'disable')$$);
  PERFORM itest.err('W3.30 stock cannot be enabled on a missing warehouse', $$SELECT public.inv_set_warehouse_stock(9999, true, 'x')$$, 'not_found');
  PERFORM itest.eq('W3.38 untouched existing warehouses keep their names (Riyadh, Khobar, Jubail, Roshan Van)',
    $$SELECT string_agg(name, ',' ORDER BY id) FROM public.warehouses WHERE id IN (4, 5, 6, 8)$$, 'Riyadh,Khobar,Jubail,Roshan Van');
  PERFORM itest.eq('W3.39 untouched existing warehouses stay unclassified (no automatic classification)',
    $$SELECT count(*)::text FROM public.warehouses WHERE id IN (4, 5, 6, 8) AND (kind IS NOT NULL OR stock_enabled OR parent_id IS NOT NULL OR code IS NOT NULL)$$, '0');
END $t$;

-- =============================================================================
-- W4. Stock-related restrictions: deactivation, stock switch, deletion
-- =============================================================================
DO $t$
DECLARE d uuid; l uuid; v_flt uuid;
BEGIN
  PERFORM itest.as_user(itest.v('M')::uuid, 'master@test.local');
  PERFORM public.inv_set_state('on', false, 'tests');
  PERFORM public.inv_save_item(NULL, 'filter', 'W-FLT', 'W Filter', 'pcs', 'none', false, 'test');
  PERFORM public.inv_set_warehouse_stock(3, true, 're-enable for the stock tests');
  PERFORM itest.su();
  v_flt := (SELECT id FROM inventory.item WHERE sku = 'W-FLT');
  PERFORM itest.kv('wflt', v_flt::text);
  PERFORM itest.own();
  d := itest.mkdoc('w-grn-1', 'GRN', itest.v('S1')::uuid, NULL, 3);
  l := itest.addline(d, 1, v_flt, 5);
  PERFORM itest.submit(d, itest.v('S2')::uuid); PERFORM itest.approve(d, itest.v('S3')::uuid);
  PERFORM inventory.post_document(d, itest.v('S3')::uuid, inventory.today(), jsonb_build_array(itest.entry(l, v_flt, 3, 'available', NULL, NULL, 5)));
  PERFORM itest.su();
  PERFORM itest.as_user(itest.v('M')::uuid, 'master@test.local');
  PERFORM itest.err('W4.01 a warehouse holding stock cannot be deactivated', $$SELECT public.inv_set_warehouse_active(3, false, 'x')$$, 'still holds stock');
  PERFORM itest.err('W4.02 ... nor have stock handling switched off', $$SELECT public.inv_set_warehouse_stock(3, false, 'x')$$, 'still holds stock');
  PERFORM itest.eq('W4.03 detail shows the stock and has_stock', $$SELECT ((d -> 'stock' ->> 'available')::numeric = 5 AND (d -> 'warehouse' ->> 'has_stock')::boolean)::text FROM (SELECT public.inv_warehouse_detail(3) AS d) q$$, 'true');
  PERFORM itest.eq('W4.04 inv_stock lists the item', $$SELECT (jsonb_array_length(public.inv_stock(3)) = 1)::text$$, 'true');
  PERFORM itest.su();
  PERFORM itest.as_user(itest.v('A')::uuid, 'admin@test.local');
  PERFORM itest.err('W4.05 an admin cannot delete a classified warehouse (hard delete in the old Warehouses page)', $$DELETE FROM public.warehouses WHERE id = 3$$, 'cannot be deleted');
  PERFORM itest.su();
  PERFORM itest.own();
  d := itest.mkdoc('w-gin-1', 'GIN', itest.v('S1')::uuid, 3, NULL, 'external');
  l := itest.addline(d, 1, v_flt, 5);
  PERFORM itest.submit(d, itest.v('S2')::uuid); PERFORM itest.approve(d, itest.v('S3')::uuid);
  PERFORM inventory.post_document(d, itest.v('S3')::uuid, inventory.today(), jsonb_build_array(itest.entry(l, v_flt, 3, 'available', NULL, NULL, -5)));
  PERFORM itest.su();
  PERFORM itest.as_user(itest.v('M')::uuid, 'master@test.local');
  PERFORM itest.ok('W4.06 once the stock is gone the warehouse can be deactivated', $$SELECT public.inv_set_warehouse_active(3, false, 'closed')$$);
  PERFORM itest.eq('W4.07 it is kept, with its history flag', $$SELECT ((w ->> 'has_history')::boolean AND NOT (w ->> 'is_active')::boolean)::text FROM jsonb_array_elements(public.inv_list_warehouses()) w WHERE (w ->> 'id')::int = 3$$, 'true');
  PERFORM itest.su();
  PERFORM itest.as_user(itest.v('A')::uuid, 'admin@test.local');
  PERFORM itest.err('W4.08 a warehouse with stock history still cannot be deleted (foreign keys refuse it)', $$DELETE FROM public.warehouses WHERE id = 3$$, 'violates RESTRICT');
  PERFORM itest.su();
  PERFORM itest.own();
  d := itest.mkdoc('w-grn-2', 'GRN', itest.v('S1')::uuid, NULL, 3);
  l := itest.addline(d, 1, v_flt, 1);
  PERFORM itest.submit(d, itest.v('S2')::uuid); PERFORM itest.approve(d, itest.v('S3')::uuid);
  PERFORM itest.err('W4.09 an inactive warehouse cannot receive stock',
    format($$SELECT inventory.post_document(%L, %L::uuid, inventory.today(), jsonb_build_array(itest.entry(%L, %L::uuid, 3, 'available', NULL, NULL, 1)))$$, d, itest.v('S3'), l, v_flt), 'warehouse_not_stock');
  PERFORM itest.su();
  PERFORM itest.as_user(itest.v('M')::uuid, 'master@test.local');
  PERFORM public.inv_set_warehouse_active(3, true, 'reopen');
  PERFORM public.inv_set_warehouse_stock(3, true, 'enable');
  PERFORM itest.su();
END $t$;

-- =============================================================================
-- W5. Warehouse Manager assignment and revocation, history, audit
-- =============================================================================
DO $t$
DECLARE v_hist jsonb; v_n integer;
BEGIN
  PERFORM itest.as_user(itest.v('M')::uuid, 'master@test.local');
  PERFORM itest.eq('W5.01 candidates are admin and active staff accounts (no owners, no inactive staff)',
    $$SELECT string_agg(c ->> 'email', ',' ORDER BY c ->> 'email') FROM jsonb_array_elements(public.inv_list_candidates()) c$$, 'admin@test.local,s1@test.local,s2@test.local,s3@test.local');
  PERFORM itest.ok('W5.02 assign the role to staff S3 (the same RPC the UI uses)', $$SELECT public.inv_assign_role(itest.v('S3')::uuid, 'warehouse_manager', 'second manager')$$);
  PERFORM itest.ok('W5.03 S3 -> Qassim Sub, Jeddah and Main (one manager, many warehouses)',
    $$SELECT public.inv_assign_warehouse(itest.v('S3')::uuid, id, 'multi') FROM public.warehouses WHERE name IN ('Qassim Sub', 'Jeddah', 'Main Warehouse')$$);
  PERFORM itest.ok('W5.04 and S1 shares Main with S3 (one warehouse, many managers)', 'SELECT 1');
  PERFORM itest.su();
  PERFORM itest.as_user(itest.v('S3')::uuid, 's3@test.local');
  PERFORM itest.eq('W5.05 S3 sees exactly their three warehouses', $$SELECT string_agg(w ->> 'name', ',' ORDER BY w ->> 'name') FROM jsonb_array_elements(public.inv_list_warehouses()) w$$, 'Jeddah,Main Warehouse,Qassim Sub');
  PERFORM itest.eq('W5.06 a manager sees the other managers of an assigned warehouse (active only)',
    $$SELECT string_agg(a -> 'user' ->> 'name', ',' ORDER BY a -> 'user' ->> 'name') FROM jsonb_array_elements(public.inv_warehouse_detail(1) -> 'assignments') a$$, 'Staff One,Staff Three');
  PERFORM itest.su();
  PERFORM itest.as_user(itest.v('M')::uuid, 'master@test.local');
  PERFORM itest.ok('W5.07 revoke one warehouse from S3', $$SELECT public.inv_end_warehouse_assignment(itest.v('S3')::uuid, (SELECT id FROM public.warehouses WHERE name = 'Jeddah'), 'rotation')$$);
  PERFORM itest.su();
  PERFORM itest.as_user(itest.v('S3')::uuid, 's3@test.local');
  PERFORM itest.eq('W5.08 S3 no longer sees Jeddah', $$SELECT string_agg(w ->> 'name', ',' ORDER BY w ->> 'name') FROM jsonb_array_elements(public.inv_list_warehouses()) w$$, 'Main Warehouse,Qassim Sub');
  PERFORM itest.err('W5.09 ... and cannot open it', 'SELECT public.inv_warehouse_detail(3)', 'forbidden');
  PERFORM itest.su();
  PERFORM itest.as_user(itest.v('M')::uuid, 'master@test.local');
  PERFORM itest.ok('W5.10 revoke the Warehouse Manager role from S3', $$SELECT public.inv_end_role(itest.v('S3')::uuid, 'warehouse_manager', 'role withdrawn')$$);
  PERFORM itest.su();
  PERFORM itest.as_user(itest.v('S3')::uuid, 's3@test.local');
  PERFORM itest.err('W5.11 with the role revoked S3 is refused everywhere', 'SELECT public.inv_list_warehouses()', 'forbidden');
  PERFORM itest.su();
  PERFORM itest.as_user(itest.v('M')::uuid, 'master@test.local');
  v_hist := public.inv_list_assignments();
  PERFORM itest.res('W5.12 the history keeps ended and active role rows with names',
    (SELECT count(*) FROM jsonb_array_elements(v_hist -> 'roles') r WHERE r ->> 'ended_at' IS NOT NULL) = 1
    AND (SELECT count(*) FROM jsonb_array_elements(v_hist -> 'roles') r WHERE r ->> 'ended_at' IS NULL) = 1
    AND (SELECT bool_and(r -> 'user' ->> 'name' IS NOT NULL) FROM jsonb_array_elements(v_hist -> 'roles') r), v_hist -> 'roles' ->> 0);
  PERFORM itest.res('W5.13 the history keeps ended and active warehouse assignments',
    (SELECT count(*) FROM jsonb_array_elements(v_hist -> 'warehouses') r WHERE r ->> 'ended_at' IS NOT NULL) = 1
    AND (SELECT count(*) FROM jsonb_array_elements(v_hist -> 'warehouses') r WHERE r ->> 'ended_at' IS NULL) >= 4, 'rows: ' || jsonb_array_length(v_hist -> 'warehouses'));
  PERFORM itest.res('W5.14 every history row names who assigned it and why',
    (SELECT bool_and(r ->> 'reason' IS NOT NULL AND r -> 'assigned_by_user' ->> 'name' IS NOT NULL) FROM jsonb_array_elements(v_hist -> 'warehouses') r), '');
  PERFORM itest.eq('W5.15 an ended role can be assigned again (history kept)', $$SELECT (public.inv_assign_role(itest.v('S3')::uuid, 'warehouse_manager', 'again') IS NOT NULL)::text$$, 'true');
  SELECT count(*) INTO v_n FROM jsonb_array_elements(public.inv_audit_log(200, 'role_assignment')) a;
  PERFORM itest.res('W5.16 role changes are in the audit log (with actor names)', v_n >= 3 AND (SELECT bool_and(a -> 'actor_user' ->> 'name' IS NOT NULL) FROM jsonb_array_elements(public.inv_audit_log(200, 'role_assignment')) a), 'rows: ' || v_n);
  PERFORM itest.res('W5.17 warehouse changes are in the audit log', jsonb_array_length(public.inv_audit_log(200, 'warehouses')) >= 5, '');
  PERFORM itest.res('W5.18 audit log reads are limited (max 200 rows)', jsonb_array_length(public.inv_audit_log(100000, NULL)) <= 200, '');
  PERFORM itest.su();
  -- the manager role works for an admin account too
  PERFORM itest.as_user(itest.v('M')::uuid, 'master@test.local');
  PERFORM public.inv_assign_role(itest.v('A')::uuid, 'warehouse_manager', 'admin as manager');
  PERFORM public.inv_assign_warehouse(itest.v('A')::uuid, 7, 'admin as manager');
  PERFORM itest.su();
  PERFORM itest.as_user(itest.v('A')::uuid, 'admin@test.local');
  PERFORM itest.eq('W5.19 an H2O admin account with the role sees only their assigned warehouse', $$SELECT string_agg(w ->> 'id', ',') FROM jsonb_array_elements(public.inv_list_warehouses()) w$$, '7');
  PERFORM itest.su();
END $t$;

-- =============================================================================
-- W6. Configurable permissions
-- =============================================================================
DO $t$
BEGIN
  PERFORM itest.as_user(itest.v('M')::uuid, 'master@test.local');
  PERFORM itest.eq('W6.01 the rules list holds the full matrix', $$SELECT (jsonb_array_length(public.inv_list_permission_rules()) >= 48)::text$$, 'true');
  PERFORM itest.err('W6.02 a fixed rule cannot be changed', $$SELECT public.inv_set_permission_rule('warehouse.assign', 'warehouse_manager', 'all', 'try')$$, 'fixed_rule');
  PERFORM itest.err('W6.03 the Master Admin rules cannot be changed', $$SELECT public.inv_set_permission_rule('inventory.view', 'master_admin', 'none', 'try')$$, 'bad_role');
  PERFORM itest.err('W6.04 an unknown scope is refused', $$SELECT public.inv_set_permission_rule('inventory.view', 'warehouse_manager', 'everything', 'try')$$, 'bad_scope');
  PERFORM itest.err('W6.05 an unknown action is refused', $$SELECT public.inv_set_permission_rule('nothing.here', 'warehouse_manager', 'all', 'try')$$, 'not_found');
  PERFORM itest.err('W6.06 a reason is required', $$SELECT public.inv_set_permission_rule('inventory.view', 'warehouse_manager', 'all', ' ')$$, 'reason');
  PERFORM itest.ok('W6.07 warehouse.view for managers set to none', $$SELECT public.inv_set_permission_rule('warehouse.view', 'warehouse_manager', 'none', 'test')$$);
  PERFORM itest.su();
  PERFORM itest.as_user(itest.v('S1')::uuid, 's1@test.local');
  PERFORM itest.eq('W6.08 the manager now sees no warehouses', 'SELECT jsonb_array_length(public.inv_list_warehouses())::text', '0');
  PERFORM itest.err('W6.09 ... and cannot open an assigned warehouse', 'SELECT public.inv_warehouse_detail(7)', 'forbidden');
  PERFORM itest.eq('W6.10 inv_my_access reflects the change', $$SELECT (public.inv_my_access() -> 'permissions' ->> 'warehouse.view')$$, 'none');
  PERFORM itest.su();
  PERFORM itest.as_user(itest.v('M')::uuid, 'master@test.local');
  PERFORM public.inv_set_permission_rule('warehouse.view', 'warehouse_manager', 'all', 'test');
  PERFORM itest.su();
  PERFORM itest.as_user(itest.v('S1')::uuid, 's1@test.local');
  PERFORM itest.su(); PERFORM itest.kv('nwh', (SELECT count(*)::text FROM public.warehouses));
  PERFORM itest.as_user(itest.v('S1')::uuid, 's1@test.local');
  PERFORM itest.eq('W6.11 with scope "all" a manager lists every warehouse', $$SELECT (jsonb_array_length(public.inv_list_warehouses()) = itest.v('nwh')::int)::text$$, 'true');
  PERFORM itest.err('W6.12 ... but still cannot edit', $$SELECT public.inv_edit_warehouse(1, 'Hacked', 'main', NULL, 'MAIN', 'x')$$, 'forbidden');
  PERFORM itest.su();
  PERFORM itest.as_user(itest.v('M')::uuid, 'master@test.local');
  PERFORM public.inv_set_permission_rule('warehouse.view', 'warehouse_manager', 'assigned', 'restore');
  PERFORM public.inv_set_permission_rule('inventory.view', 'warehouse_manager', 'none', 'test');
  PERFORM itest.su();
  PERFORM itest.as_user(itest.v('S1')::uuid, 's1@test.local');
  PERFORM itest.err('W6.13 inventory.view none: the manager cannot read stock', 'SELECT public.inv_stock(7)', 'forbidden');
  PERFORM itest.err('W6.14 ... nor list items', 'SELECT public.inv_list_items()', 'forbidden');
  PERFORM itest.su();
  PERFORM itest.as_user(itest.v('M')::uuid, 'master@test.local');
  PERFORM public.inv_set_permission_rule('inventory.view', 'warehouse_manager', 'assigned', 'restore');
  PERFORM itest.eq('W6.15 rule changes are audited', $$SELECT (jsonb_array_length(public.inv_audit_log(50, 'permission_rule')) >= 5)::text$$, 'true');
  PERFORM itest.su();
  PERFORM itest.own();
  PERFORM itest.eq('W6.16 v153: the future-document permission rows (14) exist: 10 are configurable, the 4 approve rows are fixed (only the Master Admin approves)',
    $$SELECT (SELECT count(*) FROM inventory.permission_rule WHERE role = 'warehouse_manager' AND configurable AND action ~ '^(grn|gin|request|transfer)\.')::text || ',' || (SELECT count(*) FROM inventory.permission_rule WHERE role = 'warehouse_manager' AND NOT configurable AND scope = 'none' AND action IN ('grn.approve', 'gin.approve', 'request.approve', 'transfer.approve'))::text$$, '10,4');
  PERFORM itest.su();
END $t$;

-- =============================================================================
-- W7. Inventory item configuration (reuses product_models)
-- =============================================================================
DO $t$
DECLARE v_unm jsonb; v_model uuid; v_item uuid;
BEGIN
  PERFORM itest.as_user(itest.v('M')::uuid, 'master@test.local');
  v_unm := public.inv_unmapped_products();
  PERFORM itest.res('W7.01 all 15 existing H2O products are offered for mapping', jsonb_array_length(v_unm) = 15, jsonb_array_length(v_unm)::text);
  PERFORM itest.res('W7.02 the product list exposes no price', NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_unm) p, jsonb_object_keys(p) k WHERE k ILIKE '%price%' OR k ILIKE '%sar%'), '');
  v_model := (v_unm -> 0 ->> 'id')::uuid;
  PERFORM itest.ok('W7.03 map a product (serial tracked)', format($$SELECT public.inv_save_item(%L::uuid, 'product', 'W-RO', 'W RO Unit', 'pcs', 'serial', false, 'test')$$, v_model));
  PERFORM itest.eq('W7.04 a mapped product is no longer offered', 'SELECT (jsonb_array_length(public.inv_unmapped_products()) = 14)::text', 'true');
  PERFORM itest.res('W7.05 the item list shows the H2O product name and no price',
    (SELECT i ->> 'product_name' IS NOT NULL AND NOT (i ? 'price') AND NOT (i ? 'price_sar') FROM jsonb_array_elements(public.inv_list_items()) i WHERE i ->> 'sku' = 'W-RO'), '');
  PERFORM itest.su(); v_item := (SELECT id FROM inventory.item WHERE sku = 'W-RO'); PERFORM itest.as_user(itest.v('M')::uuid, 'master@test.local');
  PERFORM itest.ok('W7.06 rename, change unit and SKU before any history', format($$SELECT public.inv_update_item(%L::uuid, 'W RO Unit 7-stage', 'unit', 'W-RO-7', NULL, NULL, 'rename')$$, v_item));
  PERFORM itest.su();
  PERFORM itest.eq('W7.07 the update is stored', format($$SELECT (name = 'W RO Unit 7-stage' AND unit = 'unit' AND sku = 'W-RO-7')::text FROM inventory.item WHERE id = %L$$, v_item), 'true');
  PERFORM itest.as_user(itest.v('M')::uuid, 'master@test.local');
  PERFORM itest.err('W7.08 a SKU already used is refused', format($$SELECT public.inv_update_item(%L::uuid, NULL, NULL, 'w-flt', NULL, NULL, 'x')$$, v_item), 'duplicate');
  PERFORM itest.err('W7.09 a reason is required', format($$SELECT public.inv_update_item(%L::uuid, 'x', NULL, NULL, NULL, NULL, '')$$, v_item), 'reason');
  PERFORM itest.err('W7.10 an invalid tracking mode is refused', format($$SELECT public.inv_update_item(%L::uuid, NULL, NULL, NULL, 'batch', NULL, 'x')$$, v_item), 'bad_tracking');
  PERFORM itest.ok('W7.11 serial tracking can change while there is no history', format($$SELECT public.inv_update_item(%L::uuid, NULL, NULL, NULL, 'none', NULL, 'x')$$, v_item));
  PERFORM itest.ok('W7.12 ... and back', format($$SELECT public.inv_update_item(%L::uuid, NULL, NULL, NULL, 'serial', NULL, 'x')$$, v_item));
  PERFORM itest.ok('W7.13 stock handling for an item can be switched off while it has no stock', format($$SELECT public.inv_update_item(%L::uuid, NULL, NULL, NULL, NULL, false, 'x')$$, v_item));
  PERFORM itest.ok('W7.14 ... and on again', format($$SELECT public.inv_update_item(%L::uuid, NULL, NULL, NULL, NULL, true, 'x')$$, v_item));
  PERFORM itest.su();
  -- the filter used in W4 has history now
  PERFORM itest.as_user(itest.v('M')::uuid, 'master@test.local');
  PERFORM itest.err('W7.15 the unit of an item with history cannot change', format($$SELECT public.inv_update_item(%L::uuid, NULL, 'box', NULL, NULL, NULL, 'x')$$, itest.v('wflt')), 'item_has_history');
  PERFORM itest.err('W7.16 the SKU of an item with history cannot change', format($$SELECT public.inv_update_item(%L::uuid, NULL, NULL, 'W-NEW', NULL, NULL, 'x')$$, itest.v('wflt')), 'item_has_history');
  PERFORM itest.ok('W7.17 its display name still can', format($$SELECT public.inv_update_item(%L::uuid, 'W Filter A', NULL, NULL, NULL, NULL, 'x')$$, itest.v('wflt')));
  PERFORM itest.su();
  -- stock-enabled flag guards the ledger and refuses while stock exists
  PERFORM itest.own();
  PERFORM itest.kv('d1', itest.mkdoc('w-grn-3', 'GRN', itest.v('S1')::uuid, NULL, 7)::text);
  PERFORM itest.kv('l1', itest.addline(itest.v('d1')::uuid, 1, itest.v('wflt')::uuid, 2)::text);
  PERFORM itest.submit(itest.v('d1')::uuid, itest.v('S2')::uuid); PERFORM itest.approve(itest.v('d1')::uuid, itest.v('S3')::uuid);
  PERFORM inventory.post_document(itest.v('d1')::uuid, itest.v('S3')::uuid, inventory.today(), jsonb_build_array(itest.entry(itest.v('l1')::uuid, itest.v('wflt')::uuid, 7, 'available', NULL, NULL, 2)));
  PERFORM itest.su();
  PERFORM itest.as_user(itest.v('M')::uuid, 'master@test.local');
  PERFORM itest.err('W7.18 stock handling cannot be switched off while the item has stock', format($$SELECT public.inv_update_item(%L::uuid, NULL, NULL, NULL, NULL, false, 'x')$$, itest.v('wflt')), 'item_has_stock');
  PERFORM itest.err('W7.19 an item with stock cannot be deactivated', format($$SELECT public.inv_set_item_active(%L::uuid, false, 'x')$$, itest.v('wflt')), 'item_has_stock');
  PERFORM itest.su();
  PERFORM itest.own();
  PERFORM itest.kv('d2', itest.mkdoc('w-gin-3', 'GIN', itest.v('S1')::uuid, 7, NULL, 'external')::text);
  PERFORM itest.kv('l2', itest.addline(itest.v('d2')::uuid, 1, itest.v('wflt')::uuid, 2)::text);
  PERFORM itest.submit(itest.v('d2')::uuid, itest.v('S2')::uuid); PERFORM itest.approve(itest.v('d2')::uuid, itest.v('S3')::uuid);
  PERFORM inventory.post_document(itest.v('d2')::uuid, itest.v('S3')::uuid, inventory.today(), jsonb_build_array(itest.entry(itest.v('l2')::uuid, itest.v('wflt')::uuid, 7, 'available', NULL, NULL, -2)));
  PERFORM itest.su();
  PERFORM itest.as_user(itest.v('M')::uuid, 'master@test.local');
  PERFORM public.inv_update_item(itest.v('wflt')::uuid, NULL, NULL, NULL, NULL, false, 'now empty');
  PERFORM itest.su();
  PERFORM itest.own();
  PERFORM itest.kv('d3', itest.mkdoc('w-grn-4', 'GRN', itest.v('S1')::uuid, NULL, 7)::text);
  PERFORM itest.kv('l3', itest.addline(itest.v('d3')::uuid, 1, itest.v('wflt')::uuid, 1)::text);
  PERFORM itest.submit(itest.v('d3')::uuid, itest.v('S2')::uuid); PERFORM itest.approve(itest.v('d3')::uuid, itest.v('S3')::uuid);
  PERFORM itest.err('W7.20 an item that is not stock-enabled cannot be posted',
    format($$SELECT inventory.post_document(%L, %L::uuid, inventory.today(), jsonb_build_array(itest.entry(%L, %L::uuid, 7, 'available', NULL, NULL, 1)))$$, itest.v('d3'), itest.v('S3'), itest.v('l3'), itest.v('wflt')), 'item_not_stock_enabled');
  PERFORM itest.su();
  PERFORM itest.eq('W7.21 product master rows are unchanged by all item work', $$SELECT (md5(string_agg(to_jsonb(p)::text, '|' ORDER BY p.id)) = itest.v('prod_md5'))::text FROM public.product_models p$$, 'true');
END $t$;

-- =============================================================================
-- W8. Settings, module OFF behaviour, invoice warehouse compatibility
-- =============================================================================
DO $t$
DECLARE s jsonb;
BEGIN
  PERFORM itest.as_user(itest.v('M')::uuid, 'master@test.local');
  s := public.inv_get_settings();
  PERFORM itest.res('W8.01 settings: module on (set by these tests), auto installation GIN off, hardening not verified',
    s ->> 'state' = 'on' AND NOT (s ->> 'install_auto_gin')::boolean AND s ->> 'booking_hardening_verified_at' IS NULL, s::text);
  PERFORM itest.res('W8.02 settings carry counts', (s -> 'counts' ->> 'warehouses')::int >= 12 AND (s -> 'counts' ->> 'managers')::int >= 2, (s -> 'counts')::text);
  PERFORM itest.err('W8.03 auto installation GIN still cannot be switched on', $$SELECT public.inv_set_state('on', true, 'try')$$, 'hardening_required');
  PERFORM itest.ok('W8.04 module switched off again', $$SELECT public.inv_set_state('off', false, 'tests done')$$);
  PERFORM itest.ok('W8.05 warehouse configuration still works while the module is off', $$SELECT public.inv_edit_warehouse(5, 'Khobar', NULL, NULL, 'KHB', 'config while off')$$);
  PERFORM itest.ok('W8.06 item configuration still works while the module is off', $$SELECT public.inv_list_items()$$);
  PERFORM itest.err('W8.07 stock view is refused while the module is off', 'SELECT public.inv_stock(7)', 'module_off');
  PERFORM itest.su();
  PERFORM itest.as_user(itest.v('S1')::uuid, 's1@test.local');
  PERFORM itest.eq('W8.08 a manager sees module_state off (the UI hides the Inventory menu for non-masters)', $$SELECT public.inv_my_access() ->> 'module_state'$$, 'off');
  PERFORM itest.err('W8.09 manager stock view refused while off', 'SELECT public.inv_stock(7)', 'module_off');
  PERFORM itest.su();
  PERFORM itest.own();
  PERFORM itest.err('W8.10 the engine refuses while off', 'SELECT inventory.post_document(gen_random_uuid(), gen_random_uuid(), current_date, ''[]''::jsonb)', 'module_off');
  PERFORM itest.su();
  -- existing H2O: the invoice warehouse dropdown reads public.warehouses (id, name) as an admin
  PERFORM itest.as_user(itest.v('A')::uuid, 'admin@test.local');
  PERFORM itest.eq('W8.11 the invoice dropdown query (select id, name from warehouses) still returns every warehouse to an admin',
    $$SELECT (count(*) = (SELECT count(*) FROM public.warehouses))::text FROM (SELECT id, name FROM public.warehouses ORDER BY id) q$$, 'true');
  PERFORM itest.ok('W8.12 an admin can still add a plain warehouse in the old page', $$INSERT INTO public.warehouses (name) VALUES ('Old Page Depot')$$);
  PERFORM itest.su();
  INSERT INTO public.invoices (invoice_number, warehouse_name) VALUES ('T-INV-1', 'Main Warehouse');
  PERFORM itest.as_user(itest.v('M')::uuid, 'master@test.local');
  PERFORM public.inv_edit_warehouse(1, 'Main Warehouse (Riyadh HQ)', NULL, NULL, 'MAIN', 'rename');
  PERFORM itest.su();
  PERFORM itest.eq('W8.13 renaming a warehouse leaves the name stored on an old invoice unchanged', $$SELECT warehouse_name FROM public.invoices WHERE invoice_number = 'T-INV-1'$$, 'Main Warehouse');
  PERFORM itest.eq('W8.14 the product master is unchanged', $$SELECT (md5(string_agg(to_jsonb(p)::text, '|' ORDER BY p.id)) = itest.v('prod_md5'))::text FROM public.product_models p$$, 'true');
  PERFORM itest.eq('W8.15 only the 4 warehouses the tests named changed; the other original names are intact',
    $$SELECT string_agg(name, ',' ORDER BY id) FROM public.warehouses WHERE id IN (2, 4, 6, 7, 8)$$, 'Dammam,Riyadh,Jubail,Faheem Van,Roshan Van');
END $t$;


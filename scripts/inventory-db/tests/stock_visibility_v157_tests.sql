-- v157: read-only stock visibility (stock.view) for managers and installers, management still limited to assigned warehouses, the installer role.
-- Runs inside the rolled-back test transaction (helpers + fixtures first). Result lines: RESULT|PASS|FAIL|name|detail.
CREATE FUNCTION itest.line(p_item text, p_qty numeric, p_serial text DEFAULT NULL) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('item_id', itest.v(p_item), 'qty', p_qty) || CASE WHEN p_serial IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('serial_no', p_serial) END $$;
CREATE FUNCTION itest.as(p_who text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM itest.as_user(CASE p_who WHEN 'M' THEN itest.v('M')::uuid WHEN 'S1' THEN itest.v('S1')::uuid WHEN 'S2' THEN itest.v('S2')::uuid WHEN 'P' THEN itest.v('P')::uuid
                                   WHEN 'A' THEN itest.v('A')::uuid WHEN 'I1' THEN '00000000-0000-0000-0000-0000000000c1'::uuid WHEN 'I2' THEN '00000000-0000-0000-0000-0000000000c2'::uuid END,
                        CASE p_who WHEN 'M' THEN 'master@test.local' WHEN 'S1' THEN 's1@test.local' WHEN 'S2' THEN 's2@test.local' WHEN 'P' THEN 'p@test.local'
                                   WHEN 'A' THEN 'admin@test.local' WHEN 'I1' THEN 'inst1@test.local' WHEN 'I2' THEN 'inst2@test.local' END);
END $$;

-- (warehouse count taken as the table owner, before any test user is signed in)
SELECT set_config('itest.nw', (SELECT count(*) FROM public.warehouses)::text, false);

-- ---- setup -----------------------------------------------------------------------------------------------
INSERT INTO auth.users (id, email) VALUES ('00000000-0000-0000-0000-0000000000c1', 'inst1@test.local'), ('00000000-0000-0000-0000-0000000000c2', 'inst2@test.local')
  ON CONFLICT DO NOTHING;
INSERT INTO public.installers (id, name, email, is_active) VALUES
  ('00000000-0000-0000-0000-0000000000c1', 'Installer One', 'inst1@test.local', true),
  ('00000000-0000-0000-0000-0000000000c2', 'Installer Two (inactive)', 'inst2@test.local', false);

DO $t$
DECLARE d jsonb;
BEGIN
  PERFORM itest.as('M');
  PERFORM public.inv_set_state('on', NULL, 'v157 tests');
  PERFORM public.inv_set_warehouse_stock(1, true, 's'); PERFORM public.inv_set_warehouse_stock(2, true, 's'); PERFORM public.inv_set_warehouse_stock(7, true, 's');
  PERFORM public.inv_assign_role(itest.v('S1')::uuid, 'warehouse_manager', 'v157'); PERFORM public.inv_assign_role(itest.v('S2')::uuid, 'warehouse_manager', 'v157');
  PERFORM public.inv_assign_warehouse(itest.v('S1')::uuid, 1, 'v157'); PERFORM public.inv_assign_warehouse(itest.v('S2')::uuid, 2, 'v157');
  PERFORM public.inv_assign_warehouse('00000000-0000-0000-0000-0000000000c1'::uuid, 7, 'the installer van');
  PERFORM public.inv_save_item(NULL, 'filter', 'VIS-FLT', 'Vis Filter', 'pcs', 'none', NULL, 'v157');
  PERFORM itest.su();
  PERFORM itest.kv('i', (SELECT id::text FROM inventory.item WHERE sku = 'VIS-FLT'));
  PERFORM itest.as('M');
  d := public.inv_doc_save('vis-grn-2', NULL, 'GRN', jsonb_build_object('to_warehouse_id', 2), jsonb_build_array(itest.line('i', 10)));
  PERFORM public.inv_doc_submit((d ->> 'id')::uuid); PERFORM public.inv_doc_post((d ->> 'id')::uuid, NULL);
  PERFORM itest.kv('grn2', d ->> 'id');
  PERFORM itest.su();
  PERFORM itest.res('S0.01 setup complete (2 managers at warehouses 1 and 2, an installer at van 7, 10 units in warehouse 2)', true, '');
END $t$;

-- =============================================================================
-- S1. rules
-- =============================================================================
DO $t$
BEGIN
  PERFORM itest.eq('S1.01 stock.view: Master and installer fixed at all; manager all, switchable to none only',
    $$SELECT string_agg(role || '=' || scope || ',' || configurable::text || ',' || array_to_string(allowed_scopes, '/'), ' ' ORDER BY role) FROM inventory.permission_rule WHERE action = 'stock.view'$$,
    'installer=all,false,all master_admin=all,false,all warehouse_manager=all,true,all/none');
  PERFORM itest.eq('S1.02 the installer may only request and receive stock at assigned warehouses; every other action is none and fixed',
    $$SELECT string_agg(action, ',' ORDER BY action) FROM inventory.permission_rule WHERE role = 'installer' AND (scope <> 'none' OR configurable) AND action <> 'stock.view'$$, 'request.create,transfer.receive');
  PERFORM itest.eq('S1.03 the installer has a rule row for every action the Master Admin has',
    $$SELECT ((SELECT count(*) FROM inventory.permission_rule WHERE role = 'installer') = (SELECT count(*) FROM inventory.permission_rule WHERE role = 'master_admin'))::text$$, 'true');
  PERFORM itest.err('S1.04 a rule for an unknown role is still refused', $$INSERT INTO inventory.permission_rule (action, role, scope, configurable, allowed_scopes) VALUES ('x.y', 'janitor', 'none', false, ARRAY['none'])$$, 'role_check');
  PERFORM itest.as('M');
  PERFORM itest.err('S1.05 the Master Admin cannot give an installer approval rights (fixed rules)',
    $$SELECT public.inv_set_permission_rule('gin.approve', 'installer', 'all', 'no')$$, 'Warehouse Manager rules');
  PERFORM itest.su();
END $t$;

-- =============================================================================
-- S2. a manager sees every warehouse, manages only theirs
-- =============================================================================
DO $t$
DECLARE n_wh int := (SELECT count(*) FROM public.warehouses);
BEGIN
  PERFORM itest.as('S1');
  PERFORM itest.eq('S2.01 a manager lists EVERY warehouse (read-only visibility)', 'SELECT jsonb_array_length(public.inv_list_warehouses())::text', n_wh::text);
  PERFORM itest.eq('S2.02 ... and sees the stock of a warehouse they are not assigned to', $$SELECT (public.inv_stock(2) -> 0 ->> 'on_hand')$$, '10.000');
  PERFORM itest.ok('S2.03 ... can open its detail page', 'SELECT public.inv_warehouse_detail(2)');
  PERFORM itest.eq('S2.04 ... but the people and reasons of a warehouse they are not assigned to are not shown to them',
    $$SELECT jsonb_array_length(public.inv_warehouse_detail(2) -> 'assignments')::text$$, '0');
  PERFORM itest.eq('S2.05 ... while their own warehouse shows them', $$SELECT (jsonb_array_length(public.inv_warehouse_detail(1) -> 'assignments') > 0)::text$$, 'true');
  PERFORM itest.ok('S2.06 the item list is readable', 'SELECT public.inv_list_items()');
  PERFORM itest.err('S2.07 an unassigned warehouse is read-only: no GRN into it', $$SELECT public.inv_doc_save('vis-x1', NULL, 'GRN', jsonb_build_object('to_warehouse_id', 2), jsonb_build_array(itest.line('i', 1)))$$, 'forbidden');
  PERFORM itest.err('S2.08 ... no issue out of it', $$SELECT public.inv_doc_save('vis-x2', NULL, 'GIN', jsonb_build_object('from_warehouse_id', 2, 'issue_kind', 'sale'), jsonb_build_array(itest.line('i', 1)))$$, 'forbidden');
  PERFORM itest.err('S2.09 ... and no change to the warehouse itself', $$SELECT public.inv_edit_warehouse(2, 'Hacked', 'main', NULL, NULL, 'x')$$, 'forbidden');
  PERFORM itest.ok('S2.10 their own warehouse is still manageable (a draft GRN into it)', $$SELECT public.inv_doc_save('vis-own1', NULL, 'GRN', jsonb_build_object('to_warehouse_id', 1), jsonb_build_array(itest.line('i', 1)))$$);
  PERFORM itest.err('S2.11 stock visibility does not widen the ledger: the ledger of another warehouse is refused', 'SELECT public.inv_ledger(2, NULL, 20)', 'forbidden');
  PERFORM itest.eq('S2.12 ... nor the documents: the other warehouse''s GRN is not listed',
    $$SELECT count(*)::text FROM jsonb_array_elements(public.inv_doc_list(NULL, NULL, NULL, 50) -> 'data') x WHERE x ->> 'id' = itest.v('grn2')$$, '0');
  PERFORM itest.eq('S2.13 inv_my_access says they can view stock', $$SELECT (public.inv_my_access() ->> 'can_view_stock')$$, 'true');
  PERFORM itest.su();
  PERFORM itest.as('S2');
  PERFORM itest.eq('S2.14 the manager assigned to warehouse 2 does see its people', $$SELECT (jsonb_array_length(public.inv_warehouse_detail(2) -> 'assignments') > 0)::text$$, 'true');
  PERFORM itest.ok('S2.15 ... and its ledger', 'SELECT public.inv_ledger(2, NULL, 20)');
  PERFORM itest.su();
END $t$;

-- =============================================================================
-- S3. the Master Admin can switch it off
-- =============================================================================
DO $t$
BEGIN
  PERFORM itest.as('M');
  PERFORM public.inv_set_permission_rule('stock.view', 'warehouse_manager', 'none', 'assigned only');
  PERFORM itest.as('S1');
  PERFORM itest.eq('S3.01 with stock.view off a manager lists only their own warehouse', $$SELECT string_agg(w ->> 'id', ',') FROM jsonb_array_elements(public.inv_list_warehouses()) w$$, '1');
  PERFORM itest.err('S3.02 ... and cannot read another warehouse''s stock', 'SELECT public.inv_stock(2)', 'forbidden');
  PERFORM itest.err('S3.03 ... nor open its detail', 'SELECT public.inv_warehouse_detail(2)', 'forbidden');
  PERFORM itest.eq('S3.04 inv_my_access reflects it', $$SELECT (public.inv_my_access() ->> 'can_view_stock')$$, 'false');
  PERFORM itest.as('I1');
  PERFORM itest.eq('S3.05 the installer is not affected by the manager rule', 'SELECT jsonb_array_length(public.inv_list_warehouses())::text', current_setting('itest.nw'));
  PERFORM itest.as('M');
  PERFORM public.inv_set_permission_rule('stock.view', 'warehouse_manager', 'all', 'back to default');
  PERFORM itest.su();
END $t$;

-- =============================================================================
-- S4. the installer
-- =============================================================================
DO $t$
BEGIN
  PERFORM itest.as('I1');
  PERFORM itest.eq('S4.01 an active installer has the role "installer"', $$SELECT public.inv_my_access() ->> 'role'$$, 'installer');
  PERFORM itest.eq('S4.02 ... their own warehouse (van) is listed as theirs', $$SELECT string_agg(w ->> 'id', ',') FROM jsonb_array_elements(public.inv_my_access() -> 'warehouses') w$$, '7');
  PERFORM itest.eq('S4.03 they list every warehouse (read-only)', 'SELECT jsonb_array_length(public.inv_list_warehouses())::text', current_setting('itest.nw'));
  PERFORM itest.eq('S4.04 they see stock in every warehouse', $$SELECT (public.inv_stock(2) -> 0 ->> 'item')$$, 'Vis Filter');
  PERFORM itest.ok('S4.05 they can read the item list', 'SELECT public.inv_list_items()');
  PERFORM itest.eq('S4.06 the stock lines carry no serial numbers, people or costs', $$SELECT (SELECT string_agg(k, ',' ORDER BY k) FROM jsonb_object_keys(public.inv_stock(2) -> 0) k)$$, 'bucket,item,item_id,on_hand,sku,transfer_id');
  PERFORM itest.eq('S4.07 the detail page of a warehouse shows stock totals but no people', $$SELECT jsonb_array_length(public.inv_warehouse_detail(7) -> 'assignments')::text$$, '0');
  PERFORM itest.err('S4.08 they cannot create warehouses', $$SELECT public.inv_create_warehouse('Mine', NULL, NULL, NULL, false, 'x')$$, 'forbidden');
  PERFORM itest.err('S4.09 ... nor items', $$SELECT public.inv_save_item(NULL, 'filter', 'INST-X', 'Inst X', 'pcs', 'none', NULL, 'x')$$, 'forbidden');
  PERFORM itest.err('S4.10 ... nor receive goods into their own van (GRN is not theirs)', $$SELECT public.inv_doc_save('vis-i1', NULL, 'GRN', jsonb_build_object('to_warehouse_id', 7), jsonb_build_array(itest.line('i', 1)))$$, 'forbidden');
  PERFORM itest.err('S4.11 ... nor issue stock (GIN)', $$SELECT public.inv_doc_save('vis-i2', NULL, 'GIN', jsonb_build_object('from_warehouse_id', 7, 'issue_kind', 'sale'), jsonb_build_array(itest.line('i', 1)))$$, 'forbidden');
  PERFORM itest.err('S4.12 ... nor read the audit log, settings or assignments', $$SELECT public.inv_list_assignments()$$, 'forbidden');
  PERFORM itest.err('S4.13 ... nor change the module state', $$SELECT public.inv_set_state('off', NULL, 'x')$$, 'forbidden');
  PERFORM itest.err('S4.14 ... nor read another warehouse''s ledger', 'SELECT public.inv_ledger(2, NULL, 10)', 'forbidden');
  PERFORM itest.err('S4.15 ... nor list reconciliations', 'SELECT public.inv_recon_list(NULL, NULL)', 'forbidden');
  PERFORM itest.eq('S4.16 they see no documents of other warehouses', $$SELECT count(*)::text FROM jsonb_array_elements(public.inv_doc_list(NULL, NULL, NULL, 50) -> 'data') x WHERE x ->> 'id' = itest.v('grn2')$$, '0');
  PERFORM itest.ok('S4.17 they may request stock for their own van (request.create at an assigned warehouse)',
    $$SELECT public.inv_doc_save('vis-sr1', NULL, 'SR', jsonb_build_object('from_warehouse_id', 2, 'to_warehouse_id', 7), jsonb_build_array(itest.line('i', 2)))$$);
  PERFORM itest.err('S4.18 ... but not for a warehouse that is not theirs', $$SELECT public.inv_doc_save('vis-sr2', NULL, 'SR', jsonb_build_object('from_warehouse_id', 2, 'to_warehouse_id', 1), jsonb_build_array(itest.line('i', 2)))$$, 'forbidden');
  PERFORM itest.su();
  PERFORM itest.as('I2');
  PERFORM itest.eq('S4.19 an inactive installer has no inventory role', $$SELECT coalesce(public.inv_my_access() ->> 'role', 'none')$$, 'none');
  PERFORM itest.err('S4.20 ... and cannot read stock', 'SELECT public.inv_stock(2)', 'forbidden');
  PERFORM itest.as('M');
  PERFORM itest.err('S4.21 the installer stock.view rule is fixed: the Master Admin cannot switch it off through the rule API', $$SELECT public.inv_set_permission_rule('stock.view', 'installer', 'none', 'off')$$, 'Warehouse Manager rules');
  PERFORM itest.as('I1');
  PERFORM itest.eq('S4.22 ... and the installer still sees the stock afterwards', $$SELECT ((public.inv_stock(2) -> 0 ->> 'item_id') IS NOT NULL)::text$$, 'true');
  PERFORM itest.su();
END $t$;

-- =============================================================================
-- S5. everybody else stays out
-- =============================================================================
DO $t$
BEGIN
  PERFORM itest.as('P');
  PERFORM itest.err('S5.01 a signed-in user with no role cannot read stock', 'SELECT public.inv_stock(2)', 'forbidden');
  PERFORM itest.err('S5.02 ... nor list warehouses', 'SELECT public.inv_list_warehouses()', 'forbidden');
  PERFORM itest.as('A');
  PERFORM itest.err('S5.03 an admin without the Warehouse module access cannot read stock', 'SELECT public.inv_stock(2)', 'forbidden');
  PERFORM itest.err('S5.04 ... nor the item list', 'SELECT public.inv_list_items()', 'forbidden');
  PERFORM itest.as_user(NULL, NULL, 'anon');
  PERFORM itest.err('S5.05 an anonymous caller cannot execute the stock function', 'SELECT public.inv_stock(2)', 'permission denied');
  PERFORM itest.err('S5.06 ... nor list warehouses', 'SELECT public.inv_list_warehouses()', 'permission denied');
  PERFORM itest.err('S5.07 ... nor read the stock tables directly', 'SELECT * FROM inventory.balance', 'permission denied');
  PERFORM itest.as('I1');
  PERFORM itest.err('S5.08 the internal helper is not callable from the browser', $$SELECT inventory.can_stock_view(NULL, NULL)$$, 'permission denied');
  PERFORM itest.err('S5.09 ... and the installer cannot read the stock tables directly', 'SELECT * FROM inventory.balance', 'permission denied');
  PERFORM itest.su();
END $t$;

-- =============================================================================
-- S6. people who can be assigned, and the module switch
-- =============================================================================
DO $t$
BEGIN
  PERFORM itest.as('M');
  PERFORM itest.eq('S6.01 candidates: staff, admins and ACTIVE installers; no owners, no inactive installers',
    $$SELECT string_agg(c ->> 'type' || ':' || (c ->> 'email'), ',' ORDER BY c ->> 'type', c ->> 'email') FROM jsonb_array_elements(public.inv_list_candidates()) c$$,
    'admin:admin@test.local,installer:inst1@test.local,staff:s1@test.local,staff:s2@test.local,staff:s3@test.local');
  PERFORM itest.ok('S6.02 an installer can be assigned to a warehouse with the same RPC', $$SELECT public.inv_assign_warehouse('00000000-0000-0000-0000-0000000000c1'::uuid, 1, 'second assignment')$$);
  PERFORM itest.ok('S6.03 ... and removed again', $$SELECT public.inv_end_warehouse_assignment('00000000-0000-0000-0000-0000000000c1'::uuid, 1, 'removed')$$);
  PERFORM itest.as('S1');
  PERFORM itest.err('S6.04 a manager cannot list the candidates', 'SELECT public.inv_list_candidates()', 'forbidden');
  PERFORM itest.as('M');
  PERFORM public.inv_set_state('off', NULL, 'off');
  PERFORM itest.as('S1');
  PERFORM itest.err('S6.05 with the module off, stock cannot be read even by people who may look', 'SELECT public.inv_stock(2)', 'module_off');
  PERFORM itest.su();
  PERFORM itest.as('M');
  PERFORM public.inv_set_state('on', NULL, 'on');
  PERFORM itest.su();
END $t$;

-- =============================================================================
-- S7. Admins: no Warehouse module access = no stock; the module access switch (the Warehouse Manager role) = read-only stock everywhere
--     until warehouses are assigned
-- =============================================================================
DO $t$
BEGIN
  PERFORM itest.as('A');
  PERFORM itest.eq('S7.01 an Admin without Warehouse access has no inventory role', $$SELECT coalesce(public.inv_my_access() ->> 'role', 'none')$$, 'none');
  PERFORM itest.eq('S7.02 ... and cannot view stock (the sidebar and every read are closed)', $$SELECT coalesce(public.inv_my_access() ->> 'can_view_stock', 'false')$$, 'false');
  PERFORM itest.err('S7.03 ... a direct call is refused', 'SELECT public.inv_stock(1)', 'forbidden');
  PERFORM itest.as('M');
  PERFORM public.inv_assign_role(itest.v('A')::uuid, 'warehouse_manager', 'Warehouse access granted from Manage Access');
  PERFORM itest.as('A');
  PERFORM itest.eq('S7.04 once the Master Admin grants Warehouse access, the Admin views the stock of EVERY warehouse', $$SELECT (public.inv_stock(2) -> 0 ->> 'item_id') IS NOT NULL$$, 'true');
  PERFORM itest.eq('S7.05 ... and lists every stock warehouse', $$SELECT (jsonb_array_length(public.inv_list_warehouses()) >= 3)::text$$, 'true');
  PERFORM itest.err('S7.06 ... but with no warehouse assigned manages nothing (a GRN draft is refused)',
    $$SELECT public.inv_doc_save('s7-grn', NULL, 'GRN', jsonb_build_object('to_warehouse_id', 2), jsonb_build_array(itest.line('i', 1)))$$, 'forbidden');
  PERFORM itest.as('M');
  PERFORM public.inv_assign_warehouse(itest.v('A')::uuid, 1, 'assigned');
  PERFORM itest.as('A');
  PERFORM itest.ok('S7.07 assigned to warehouse 1, the Admin can work in warehouse 1', $$SELECT public.inv_doc_save('s7-grn1', NULL, 'GRN', jsonb_build_object('to_warehouse_id', 1), jsonb_build_array(itest.line('i', 1)))$$);
  PERFORM itest.err('S7.08 ... and still not in warehouse 2', $$SELECT public.inv_doc_save('s7-grn2', NULL, 'GRN', jsonb_build_object('to_warehouse_id', 2), jsonb_build_array(itest.line('i', 1)))$$, 'forbidden');
  PERFORM itest.as('M');
  PERFORM public.inv_end_role(itest.v('A')::uuid, 'warehouse_manager', 'Warehouse access revoked from Manage Access');
  PERFORM itest.as('A');
  PERFORM itest.err('S7.09 revoking Warehouse access closes stock viewing again at once', 'SELECT public.inv_stock(2)', 'forbidden');
  PERFORM itest.su();
END $t$;

-- =============================================================================
-- S8. What an installer may and may not do (supported: view all stock, request stock for an ASSIGNED warehouse, receive stock arriving there;
--     everything else refused). Approval rules and the automatic installation deduction are untouched.
-- =============================================================================
DO $t$
DECLARE d jsonb; sr uuid; ln uuid;
BEGIN
  PERFORM itest.as('I1');
  PERFORM itest.err('S8.01 an installer cannot create a GRN, even at their own van', $$SELECT public.inv_doc_save('s8-grn', NULL, 'GRN', jsonb_build_object('to_warehouse_id', 7), jsonb_build_array(itest.line('i', 1)))$$, 'forbidden');
  PERFORM itest.err('S8.02 ... nor a GIN from their van', $$SELECT public.inv_doc_save('s8-gin', NULL, 'GIN', jsonb_build_object('from_warehouse_id', 7, 'recipient_name', 'x'), jsonb_build_array(itest.line('i', 1)))$$, 'forbidden');
  PERFORM itest.err('S8.03 ... nor prepare a transfer out of it', $$SELECT public.inv_doc_save('s8-st', NULL, 'ST', jsonb_build_object('from_warehouse_id', 7, 'to_warehouse_id', 1), jsonb_build_array(itest.line('i', 1)))$$, 'forbidden');
  PERFORM itest.err('S8.04 ... nor request stock FOR a warehouse that is not theirs', $$SELECT public.inv_doc_save('s8-sr-other', NULL, 'SR', jsonb_build_object('from_warehouse_id', 2, 'to_warehouse_id', 1), jsonb_build_array(itest.line('i', 1)))$$, 'forbidden');
  d := public.inv_doc_save('s8-sr', NULL, 'SR', jsonb_build_object('from_warehouse_id', 2, 'to_warehouse_id', 7), jsonb_build_array(itest.line('i', 3)));
  sr := (d ->> 'id')::uuid;
  PERFORM itest.res('S8.05 they CAN request stock for their own van', sr IS NOT NULL, d::text);
  PERFORM itest.ok('S8.06 ... and submit it', format($$SELECT public.inv_doc_submit(%L)$$, sr));
  PERFORM itest.err('S8.07 ... but cannot approve it (the Master Admin approves stock requests)', format($$SELECT public.inv_doc_decide(%L, 'approved', 'x', NULL)$$, sr), 'master_only');
  ln := ((public.inv_doc_get(sr) -> 'data' -> 'lines' -> 0) ->> 'id')::uuid;
  PERFORM itest.err('S8.08 ... nor dispatch it', format($$SELECT public.inv_transfer_dispatch(%L, jsonb_build_object('lines', jsonb_build_array(jsonb_build_object('line_id', %L, 'qty', 3))))$$, sr, ln), 'forbidden');
  PERFORM itest.as_user(itest.v('M2')::uuid, 'master2@test.local');
  PERFORM itest.ok('S8.09 another Master Admin approves it', format($$SELECT public.inv_doc_decide(%L, 'approved', 'ok', NULL)$$, sr));
  PERFORM itest.as('S2');
  PERFORM itest.ok('S8.10 the manager of the supplying warehouse dispatches it', format($$SELECT public.inv_transfer_dispatch(%L, jsonb_build_object('lines', jsonb_build_array(jsonb_build_object('line_id', %L, 'qty', 3))))$$, sr, ln));
  PERFORM itest.as('I1');
  PERFORM itest.ok('S8.11 the installer RECEIVES the stock into their van', format($$SELECT public.inv_transfer_receive(%L, 's8-rcpt-1', jsonb_build_object('lines', jsonb_build_array(jsonb_build_object('line_id', %L, 'qty', 3))))$$, sr, ln));
  PERFORM itest.su();
  PERFORM itest.eq('S8.12 the van now holds 3 units and the supplier lost them', $$SELECT (SELECT sum(on_hand) FROM inventory.balance WHERE warehouse_id = 7 AND bucket = 'available')::text || '/' || (SELECT sum(on_hand) FROM inventory.balance WHERE warehouse_id = 2 AND bucket = 'available')::text$$, '3.000/7.000');
  PERFORM itest.as('I2');
  PERFORM itest.err('S8.13 an inactive installer can do none of it', format($$SELECT public.inv_transfer_receive(%L, 's8-rcpt-2', jsonb_build_object('lines', '[]'::jsonb))$$, sr), 'forbidden');
  PERFORM itest.as('I1');
  PERFORM itest.err('S8.14 an installer cannot create or edit a warehouse', $$SELECT public.inv_create_warehouse('S8 Depot', NULL, NULL, 'S8', true, 'x')$$, 'forbidden');
  PERFORM itest.err('S8.15 ... nor assign people', $$SELECT public.inv_assign_warehouse(itest.v('S1')::uuid, 7, 'x')$$, 'forbidden');
  PERFORM itest.err('S8.16 ... nor configure items', $$SELECT public.inv_save_item(NULL, 'consumable', 'S8-X', 'S8 X', 'pcs', 'none', false, 'x')$$, 'forbidden');
  PERFORM itest.err('S8.17 ... nor change a permission rule', $$SELECT public.inv_set_permission_rule('stock.view', 'warehouse_manager', 'none', 'x')$$, 'forbidden');
  PERFORM itest.err('S8.18 ... nor read the audit log or the ledger of another warehouse', 'SELECT public.inv_ledger(2, NULL, 5)', 'forbidden');
  PERFORM itest.err('S8.19 ... nor list the pending reconciliations', $$SELECT public.inv_recon_list('open', 5)$$, 'forbidden');
  PERFORM itest.su();
  PERFORM itest.res('S8.20 the automatic installation switch is still closed by these tests (install_enabled is not opened by anyone here)', NOT inventory.install_enabled(), 'install_enabled=' || inventory.install_enabled()::text);
END $t$;

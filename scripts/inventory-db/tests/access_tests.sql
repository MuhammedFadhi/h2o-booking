-- v151: generic Warehouse Master, transfer connections, per-user / per-warehouse / per-action permissions, staff access.
-- Runs inside the rolled-back test transaction (helpers + fixtures first). Result lines: RESULT|PASS|FAIL|name|detail.
CREATE FUNCTION itest.as(p_who text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM itest.as_user(itest.v(p_who)::uuid, CASE p_who WHEN 'M' THEN 'master@test.local' WHEN 'M2' THEN 'master2@test.local' WHEN 'S1' THEN 's1@test.local' WHEN 'S2' THEN 's2@test.local'
                                                         WHEN 'S3' THEN 's3@test.local' WHEN 'P' THEN 'p@test.local' WHEN 'A' THEN 'admin@test.local' END);
END $$;
CREATE FUNCTION itest.line(p_item text, p_qty numeric, p_serial text DEFAULT NULL) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('item_id', itest.v(p_item), 'qty', p_qty) || CASE WHEN p_serial IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('serial_no', p_serial) END $$;

-- =============================================================================
-- G0. Setup through the real RPCs
-- =============================================================================
DO $t$
BEGIN
  PERFORM itest.as('M');
  PERFORM public.inv_set_state('on', NULL, 'access tests');
  PERFORM public.inv_set_warehouse_stock(1, true, 's'); PERFORM public.inv_set_warehouse_stock(2, true, 's');
  PERFORM public.inv_set_warehouse_stock(7, true, 's'); PERFORM public.inv_set_warehouse_stock(8, true, 's');
  PERFORM public.inv_assign_role(itest.v('S1')::uuid, 'warehouse_manager', 'access tests');
  PERFORM public.inv_assign_role(itest.v('S2')::uuid, 'warehouse_manager', 'access tests');
  PERFORM public.inv_assign_role(itest.v('S3')::uuid, 'warehouse_manager', 'access tests');
  PERFORM public.inv_assign_warehouse(itest.v('S1')::uuid, 1, 'a'); PERFORM public.inv_assign_warehouse(itest.v('S1')::uuid, 2, 'a');
  PERFORM public.inv_assign_warehouse(itest.v('S2')::uuid, 1, 'a');
  PERFORM public.inv_assign_warehouse(itest.v('S3')::uuid, 7, 'a');
  PERFORM public.inv_save_item(NULL, 'filter', 'G-FLT', 'G Filter', 'pcs', 'none', NULL, 'access tests');
  PERFORM itest.su();
  PERFORM itest.kv('i_flt', (SELECT id::text FROM inventory.item WHERE sku = 'G-FLT'));
  PERFORM itest.res('G0.01 setup complete (3 staff managers, 4 stock warehouses, 1 item)', true, '');
END $t$;

-- =============================================================================
-- G1. Generic Warehouse Master: no classification, no hierarchy
-- =============================================================================
DO $t$
DECLARE v_id integer; d jsonb;
BEGIN
  PERFORM itest.su();
  PERFORM itest.eq('G1.01 the eight original warehouses are untouched: no type, no parent, no code, stock off (before the setup above)',
    $$SELECT count(*)::text FROM public.warehouses WHERE id IN (3, 4, 5, 6) AND (kind IS NOT NULL OR parent_id IS NOT NULL OR code IS NOT NULL OR stock_enabled)$$, '0');
  PERFORM itest.as('M');
  v_id := public.inv_create_warehouse('G Depot A', NULL, NULL, NULL, true, 'generic test');
  PERFORM itest.res('G1.02 a warehouse is created and stock-enabled in one step, with no type or parent', v_id IS NOT NULL, v_id::text);
  PERFORM itest.eq('G1.03 several warehouses can coexist whatever their names', $$SELECT (public.inv_create_warehouse('G Depot B', NULL, NULL, NULL, true, 'x') IS NOT NULL
        AND public.inv_create_warehouse('G Depot C', NULL, NULL, NULL, true, 'x') IS NOT NULL)::text$$, 'true');
  PERFORM itest.err('G1.04 a type is refused', $$SELECT public.inv_create_warehouse('G Typed', 'van', NULL, NULL, false, 'x')$$, 'classification_unused');
  PERFORM itest.err('G1.05 a parent is refused', $$SELECT public.inv_create_warehouse('G Child', NULL, 1, NULL, false, 'x')$$, 'classification_unused');
  PERFORM itest.ok('G1.06 rename and code', format($$SELECT public.inv_edit_warehouse(%s, 'G Depot A2', NULL, NULL, 'GDA', 'rename')$$, v_id));
  PERFORM itest.eq('G1.07 type / parent are still empty after the edit', format($$SELECT (kind IS NULL AND parent_id IS NULL AND name = 'G Depot A2')::text FROM public.warehouses WHERE id = %s$$, v_id), 'true');
  -- stock and open documents block deactivation
  PERFORM itest.as('S1');
  PERFORM itest.ok('G1.10 a manager creates a GRN draft for warehouse 2',
    $$SELECT public.inv_doc_save('g-grn-1', NULL, 'GRN', jsonb_build_object('to_warehouse_id', 2), jsonb_build_array(itest.line('i_flt', 10)))$$);
  PERFORM itest.as('M');
  PERFORM itest.err('G1.11 a warehouse with an open document cannot be deactivated', $$SELECT public.inv_set_warehouse_active(2, false, 'x')$$, 'open_documents');
  PERFORM itest.as('S1');
  d := public.inv_doc_save('g-grn-2', NULL, 'GRN', jsonb_build_object('to_warehouse_id', 1), jsonb_build_array(itest.line('i_flt', 50)));
  PERFORM public.inv_doc_submit((d ->> 'id')::uuid);
  PERFORM itest.as('M'); PERFORM public.inv_doc_decide((d ->> 'id')::uuid, 'approved', NULL, NULL); PERFORM public.inv_doc_post((d ->> 'id')::uuid, NULL);
  PERFORM itest.as('M');
  PERFORM itest.err('G1.12 a warehouse that holds stock cannot be deactivated', $$SELECT public.inv_set_warehouse_active(1, false, 'x')$$, 'has_stock');
  PERFORM itest.ok('G1.13 an empty warehouse with no open document can be deactivated', $$SELECT public.inv_set_warehouse_active(8, false, 'retire')$$);
  PERFORM itest.ok('G1.14 ... and reactivated', $$SELECT public.inv_set_warehouse_active(8, true, 'back')$$);
  PERFORM itest.su();
  PERFORM itest.eq('G1.15 stock and history are intact after those attempts', $$SELECT (SELECT sum(on_hand) FROM inventory.balance WHERE warehouse_id = 1)::text$$, '50.000');
  PERFORM itest.as_user(itest.v('A')::uuid, 'admin@test.local');
  PERFORM itest.err('G1.16 an admin cannot set a type directly on the table', $$UPDATE public.warehouses SET kind = 'main' WHERE id = 5$$, 'warehouse_structure_protected');
  PERFORM itest.su();
END $t$;

-- =============================================================================
-- G2. Transfer connections
-- =============================================================================
DO $t$
DECLARE v jsonb; st uuid; l uuid;
BEGIN
  PERFORM itest.as('M');
  PERFORM itest.eq('G2.01 the Master lists the connections', $$SELECT (jsonb_array_length(public.inv_list_routes()) > 0)::text$$, 'true');
  PERFORM itest.ok('G2.02 the Master switches the connection Main -> van off', $$SELECT public.inv_set_route(1, 7, false, 'no longer used')$$);
  PERFORM itest.as('S1');
  PERFORM itest.err('G2.03 a transfer along a switched-off connection is refused', $$SELECT public.inv_doc_save('g-st-x', NULL, 'ST', jsonb_build_object('from_warehouse_id', 1, 'to_warehouse_id', 7), jsonb_build_array(itest.line('i_flt', 1)))$$, 'no_route');
  PERFORM itest.as('S3');
  PERFORM itest.err('G2.04 ... and so is a Stock Request along it', $$SELECT public.inv_doc_save('g-sr-x', NULL, 'SR', jsonb_build_object('from_warehouse_id', 1, 'to_warehouse_id', 7), jsonb_build_array(itest.line('i_flt', 1)))$$, 'no_route');
  PERFORM itest.as('S1');
  PERFORM itest.ok('G2.05 the reverse direction is a different connection and still works (van -> Main is not what was switched off)',
    $$SELECT public.inv_doc_save('g-st-rev', NULL, 'ST', jsonb_build_object('from_warehouse_id', 2, 'to_warehouse_id', 1), jsonb_build_array(itest.line('i_flt', 1)))$$);
  PERFORM itest.as('M');
  PERFORM itest.ok('G2.06 the Master switches it on again', $$SELECT public.inv_set_route(1, 7, true, 'needed again')$$);
  PERFORM itest.as('S1');
  v := public.inv_doc_save('g-st-1', NULL, 'ST', jsonb_build_object('from_warehouse_id', 1, 'to_warehouse_id', 7), jsonb_build_array(itest.line('i_flt', 5)));
  st := (v ->> 'id')::uuid; PERFORM itest.kv('g_st', st::text);
  PERFORM itest.res('G2.07 now the transfer is created', v ->> 'doc_no' ~ '^ST-', v::text);
  PERFORM public.inv_doc_submit(st);
  PERFORM itest.as('M'); PERFORM public.inv_doc_decide(st, 'approved', NULL, NULL);
  PERFORM itest.as('M'); PERFORM public.inv_set_route(1, 7, false, 'closed after approval');
  PERFORM itest.as('S2');
  PERFORM itest.err('G2.08 an approved transfer cannot be dispatched once its connection is off', format($$SELECT public.inv_transfer_dispatch(%L, NULL)$$, st), 'no_route');
  PERFORM itest.su();
  PERFORM itest.eq('G2.09 nothing moved', $$SELECT (SELECT sum(on_hand) FROM inventory.balance WHERE warehouse_id = 1)::text$$, '50.000');
  PERFORM itest.as('M'); PERFORM public.inv_set_route(1, 7, true, 'open again');
  PERFORM itest.as('S2');
  PERFORM itest.ok('G2.10 dispatch works again when the connection is back', format($$SELECT public.inv_transfer_dispatch(%L, NULL)$$, st));
  PERFORM itest.as('M'); PERFORM public.inv_set_route(1, 7, false, 'closed while in transit');
  PERFORM itest.as('S3');
  PERFORM itest.ok('G2.11 stock already in transit can still be received (receiving is never blocked by a connection)',
    format($$SELECT public.inv_transfer_receive(%L, 'g-rcv-1', NULL)$$, st));
  PERFORM itest.su();
  PERFORM itest.eq('G2.12 the van received the stock', $$SELECT (SELECT sum(on_hand) FROM inventory.balance WHERE warehouse_id = 7 AND bucket = 'available')::text$$, '5.000');
  -- management of connections
  PERFORM itest.as('S1');
  PERFORM itest.err('G2.20 a warehouse manager cannot change connections', $$SELECT public.inv_set_route(2, 8, true, 'x')$$, 'forbidden');
  PERFORM itest.ok('G2.21 ... but can see them', $$SELECT public.inv_list_routes()$$);
  PERFORM itest.eq('G2.21a ... only the ones that touch a warehouse they are assigned to (1 or 2)',
    $$SELECT (jsonb_array_length(public.inv_list_routes()) > 0 AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(public.inv_list_routes()) r
        WHERE (r ->> 'from_warehouse_id')::int NOT IN (1, 2) AND (r ->> 'to_warehouse_id')::int NOT IN (1, 2)))::text$$, 'true');
  PERFORM itest.as('S3');
  PERFORM itest.eq('G2.21b a manager assigned only to warehouse 7 sees only connections touching 7',
    $$SELECT (jsonb_array_length(public.inv_list_routes()) > 0 AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(public.inv_list_routes()) r
        WHERE (r ->> 'from_warehouse_id')::int <> 7 AND (r ->> 'to_warehouse_id')::int <> 7))::text$$, 'true');
  PERFORM itest.as('M');
  PERFORM itest.eq('G2.21c the Master Admin still sees every connection (the 56 fixture connections among warehouses 1-8, plus any others)',
    $$SELECT (jsonb_array_length(public.inv_list_routes()) >= 56)::text$$, 'true');
  PERFORM itest.as('P');
  PERFORM itest.err('G2.22 a user without an inventory role cannot see them', $$SELECT public.inv_list_routes()$$, 'forbidden');
  SET LOCAL ROLE anon;
  PERFORM itest.err('G2.23 anonymous callers cannot call the connection functions', $$SELECT public.inv_list_routes()$$, 'permission denied');
  PERFORM itest.err('G2.24 ... either way', $$SELECT public.inv_set_route(1, 2, true, 'x')$$, 'permission denied');
  PERFORM itest.as('M');
  PERFORM itest.err('G2.25 a connection needs two different warehouses', $$SELECT public.inv_set_route(1, 1, true, 'x')$$, 'same_warehouse');
  PERFORM itest.err('G2.26 a reason is required', $$SELECT public.inv_set_route(1, 2, true, '')$$, 'reason');
  PERFORM itest.err('G2.27 a connection to a warehouse without stock handling cannot be enabled', $$SELECT public.inv_set_route(1, 3, true, 'x')$$, 'warehouse_not_stock');
  PERFORM itest.err('G2.28 an unknown warehouse is refused', $$SELECT public.inv_set_route(1, 9999, true, 'x')$$, 'not_found');
  PERFORM itest.ok('G2.29 a brand-new connection can be created by the Master', $$SELECT public.inv_set_route((SELECT id FROM public.warehouses WHERE name = 'G Depot B'), (SELECT id FROM public.warehouses WHERE name = 'G Depot C'), true, 'new connection')$$);
  PERFORM itest.err('G2.30 the actor cannot be forged (no actor parameter exists)', $$SELECT public.inv_set_route(p_actor => gen_random_uuid(), p_from => 1, p_to => 2, p_enabled => true, p_reason => 'x')$$, 'does not exist');
  PERFORM itest.own();
  PERFORM itest.err('G2.31 connections are never deleted', $$DELETE FROM inventory.warehouse_route$$, 'no_delete');
  PERFORM itest.eq('G2.32 every connection change is in the audit log', $$SELECT (count(*) >= 5)::text FROM inventory.audit_log WHERE table_name = 'warehouse_route'$$, 'true');
  PERFORM itest.su();
  PERFORM itest.as_user(itest.v('A')::uuid, 'admin@test.local');
  PERFORM itest.err('G2.33 browser roles cannot read the connection table', $$SELECT * FROM inventory.warehouse_route$$, 'permission denied');
  PERFORM itest.su();
END $t$;

-- =============================================================================
-- G3. Per-user / per-warehouse / per-action permissions
-- =============================================================================
DO $t$
DECLARE v jsonb;
BEGIN
  PERFORM itest.as('M');
  PERFORM itest.ok('G3.01 deny S1 the action grn.create at warehouse 1 only', $$SELECT public.inv_set_user_permission(itest.v('S1')::uuid, 1, 'grn.create', 'deny', 'restricted')$$);
  PERFORM itest.as('S1');
  PERFORM itest.err('G3.02 S1 cannot create a GRN for warehouse 1 any more', $$SELECT public.inv_doc_save('g-grn-d1', NULL, 'GRN', jsonb_build_object('to_warehouse_id', 1), jsonb_build_array(itest.line('i_flt', 1)))$$, 'forbidden');
  PERFORM itest.ok('G3.03 ... but still can for warehouse 2 (warehouse-specific)', $$SELECT public.inv_doc_save('g-grn-d2', NULL, 'GRN', jsonb_build_object('to_warehouse_id', 2), jsonb_build_array(itest.line('i_flt', 1)))$$);
  PERFORM itest.ok('G3.04 ... and keeps other actions at warehouse 1 (action-specific): can create a GIN there',
    $$SELECT public.inv_doc_save('g-gin-1', NULL, 'GIN', jsonb_build_object('from_warehouse_id', 1, 'recipient_name', 'X'), jsonb_build_array(itest.line('i_flt', 1)))$$);
  PERFORM itest.as('S2');
  PERFORM itest.ok('G3.05 S2 (no override) can still create a GRN for warehouse 1', $$SELECT public.inv_doc_save('g-grn-d3', NULL, 'GRN', jsonb_build_object('to_warehouse_id', 1), jsonb_build_array(itest.line('i_flt', 1)))$$);
  PERFORM itest.as('M');
  PERFORM itest.ok('G3.06 back to the role default', $$SELECT public.inv_set_user_permission(itest.v('S1')::uuid, 1, 'grn.create', 'clear', 'restored')$$);
  PERFORM itest.as('S1');
  PERFORM itest.ok('G3.07 S1 can create a GRN for warehouse 1 again', $$SELECT public.inv_doc_save('g-grn-d4', NULL, 'GRN', jsonb_build_object('to_warehouse_id', 1), jsonb_build_array(itest.line('i_flt', 1)))$$);

  -- v153: approving is the Master Admin's alone: no rule change and no per-user override can hand it to a manager
  PERFORM itest.as('M');
  PERFORM itest.err('G3.10a v153: the approval rule cannot be changed to "none"', $$SELECT public.inv_set_permission_rule('grn.approve', 'warehouse_manager', 'none', 'approvals centralised')$$, 'fixed_rule');
  PERFORM itest.err('G3.10b v153: ... nor to "assigned" or "all"', $$SELECT public.inv_set_permission_rule('gin.approve', 'warehouse_manager', 'all', 'x')$$, 'fixed_rule');
  PERFORM itest.as('S1'); v := public.inv_doc_save('g-grn-ap', NULL, 'GRN', jsonb_build_object('to_warehouse_id', 1), jsonb_build_array(itest.line('i_flt', 2)));
  PERFORM itest.kv('g_ap', v ->> 'id'); PERFORM public.inv_doc_submit((v ->> 'id')::uuid);
  PERFORM itest.as('S2');
  PERFORM itest.err('G3.10 v153: a manager of the warehouse cannot approve', format($$SELECT public.inv_doc_decide(%L, 'approved', NULL, NULL)$$, itest.v('g_ap')), 'master_only');
  PERFORM itest.as('M');
  PERFORM itest.err('G3.11 v153: the Master cannot allow S2 to approve GRNs (the rule is fixed)', $$SELECT public.inv_set_user_permission(itest.v('S2')::uuid, 1, 'grn.approve', 'allow', 'designated approver')$$, 'fixed_rule');
  PERFORM itest.err('G3.11b v153: ... for any of the four approval actions', $$SELECT public.inv_set_user_permission(itest.v('S2')::uuid, 1, 'transfer.approve', 'allow', 'designated approver')$$, 'fixed_rule');
  PERFORM itest.as('S2');
  PERFORM itest.err('G3.12 v153: S2 still cannot approve', format($$SELECT public.inv_doc_decide(%L, 'approved', NULL, NULL)$$, itest.v('g_ap')), 'master_only');
  PERFORM itest.as('S1');
  PERFORM itest.err('G3.13 v153: S1 (no override) cannot approve either', $$SELECT public.inv_doc_decide(itest.v('g_ap')::uuid, 'approved', NULL, NULL)$$, 'master_only');
  -- an allow on another (configurable) action at a warehouse the manager is not assigned to is stored but gives nothing
  PERFORM itest.as('M');
  PERFORM itest.ok('G3.14 an allow at a warehouse S2 is not assigned to is stored but gives nothing', $$SELECT public.inv_set_user_permission(itest.v('S2')::uuid, 2, 'grn.create', 'allow', 'x')$$);
  PERFORM itest.as('S2');
  PERFORM itest.err('G3.15 ... S2 cannot create a GRN at warehouse 2 (not assigned there)', $$SELECT public.inv_doc_save('g-grn-ap2', NULL, 'GRN', jsonb_build_object('to_warehouse_id', 2), jsonb_build_array(itest.line('i_flt', 2)))$$, 'forbidden');
  PERFORM itest.as('M');
  PERFORM itest.ok('G3.16 the assignment of S2 to warehouse 1 ends', $$SELECT public.inv_end_warehouse_assignment(itest.v('S2')::uuid, 1, 'moved')$$);
  PERFORM itest.as('S2');
  PERFORM itest.err('G3.17 v153: S2 (no longer assigned) still cannot approve', format($$SELECT public.inv_doc_decide(%L, 'approved', NULL, NULL)$$, itest.v('g_ap')), 'master_only');

  -- nobody but a Master can approve; a manager's own document is no exception
  PERFORM itest.as('M');
  PERFORM public.inv_assign_warehouse(itest.v('S2')::uuid, 1, 're-assigned');
  PERFORM itest.ok('G3.19 an allow on grn.create for the creator S1 at warehouse 2 (kept as an extra override row)', $$SELECT public.inv_set_user_permission(itest.v('S1')::uuid, 2, 'grn.create', 'allow', 'extra')$$);
  PERFORM itest.ok('G3.19b a deny and its clearing leave an ended row', $$SELECT public.inv_set_user_permission(itest.v('S2')::uuid, 1, 'grn.create', 'deny', 'tmp')$$);
  PERFORM itest.ok('G3.19c ...', $$SELECT public.inv_set_user_permission(itest.v('S2')::uuid, 1, 'grn.create', 'clear', 'tmp')$$);
  PERFORM itest.err('G3.20 v153: the Master cannot allow the creator S1 to approve at warehouse 1', $$SELECT public.inv_set_user_permission(itest.v('S1')::uuid, 1, 'grn.approve', 'allow', 'test of segregation')$$, 'fixed_rule');
  PERFORM itest.as('S1'); v := public.inv_doc_save('g-grn-own', NULL, 'GRN', jsonb_build_object('to_warehouse_id', 1), jsonb_build_array(itest.line('i_flt', 2)));
  PERFORM public.inv_doc_submit((v ->> 'id')::uuid);
  PERFORM itest.err('G3.21 v153: nobody but the Master Admin can approve (not even the creator)', format($$SELECT public.inv_doc_decide(%L, 'approved', NULL, NULL)$$, v ->> 'id'), 'master_only');
  PERFORM itest.as('M');
  PERFORM itest.ok('G3.22 the Master Admin (not the creator or submitter) can approve it', format($$SELECT public.inv_doc_decide(%L, 'approved', NULL, NULL)$$, v ->> 'id'));
  PERFORM itest.su();
  PERFORM itest.eq('G3.23 v153: the four approval rules are fixed: managers none, Master all', $$SELECT string_agg(role || '=' || scope || ',' || configurable::text, ' ' ORDER BY role) FROM (SELECT DISTINCT role, scope, configurable FROM inventory.permission_rule WHERE role IN ('master_admin', 'warehouse_manager') AND action IN ('grn.approve', 'gin.approve', 'request.approve', 'transfer.approve')) q$$, 'master_admin=all,false warehouse_manager=none,false');
  PERFORM itest.as('M');

  -- rules of the override itself
  PERFORM itest.err('G3.30 a fixed permission cannot be overridden', $$SELECT public.inv_set_user_permission(itest.v('S1')::uuid, 1, 'warehouse.manage', 'allow', 'x')$$, 'fixed_rule');
  PERFORM itest.err('G3.31 an unknown permission is refused', $$SELECT public.inv_set_user_permission(itest.v('S1')::uuid, 1, 'nope.nope', 'deny', 'x')$$, 'not_found');
  PERFORM itest.err('G3.32 an unknown effect is refused', $$SELECT public.inv_set_user_permission(itest.v('S1')::uuid, 1, 'grn.create', 'maybe', 'x')$$, 'bad_value');
  PERFORM itest.err('G3.33 a reason is required', $$SELECT public.inv_set_user_permission(itest.v('S1')::uuid, 1, 'grn.create', 'deny', '')$$, 'reason');
  PERFORM itest.err('G3.34 an unknown warehouse is refused', $$SELECT public.inv_set_user_permission(itest.v('S1')::uuid, 9999, 'grn.create', 'deny', 'x')$$, 'not_found');
  PERFORM itest.as('S1');
  PERFORM itest.err('G3.35 a warehouse manager cannot grant or deny anything', $$SELECT public.inv_set_user_permission(itest.v('S2')::uuid, 1, 'grn.create', 'deny', 'x')$$, 'forbidden');
  PERFORM itest.err('G3.36 ... nor read the overrides', $$SELECT public.inv_list_user_permissions()$$, 'forbidden');
  SET LOCAL ROLE anon;
  PERFORM itest.err('G3.37 anonymous callers cannot call them', $$SELECT public.inv_list_user_permissions()$$, 'permission denied');
  PERFORM itest.as('M');
  v := public.inv_list_user_permissions();
  PERFORM itest.res('G3.40 the Master lists active and ended overrides with the people named', jsonb_array_length(v) >= 4 AND v -> 0 ->> 'warehouse_name' IS NOT NULL
                    AND EXISTS (SELECT 1 FROM jsonb_array_elements(v) x WHERE x ->> 'ended_at' IS NOT NULL), left(v::text, 200));
  PERFORM itest.own();
  PERFORM itest.err('G3.41 overrides are never deleted', $$DELETE FROM inventory.user_permission$$, 'no_delete');
  PERFORM itest.eq('G3.42 every override change is in the audit log', $$SELECT (count(*) >= 5)::text FROM inventory.audit_log WHERE table_name = 'user_permission'$$, 'true');
  PERFORM itest.su();
  PERFORM itest.as_user(itest.v('A')::uuid, 'admin@test.local');
  PERFORM itest.err('G3.43 browser roles cannot read the override table', $$SELECT * FROM inventory.user_permission$$, 'permission denied');
  PERFORM itest.su();
END $t$;

-- =============================================================================
-- G4. Staff and admin access; independent approval for Master Admin documents
-- =============================================================================
DO $t$
DECLARE v jsonb;
BEGIN
  PERFORM itest.as('S1');
  v := public.inv_my_access();
  PERFORM itest.res('G4.01 an active staff account with the manager role has inventory access', v ->> 'role' = 'warehouse_manager', v ->> 'role');
  PERFORM itest.as('P');
  v := public.inv_my_access();
  PERFORM itest.res('G4.02 an ordinary signed-in user has none', v ->> 'role' IS NULL, coalesce(v ->> 'role', 'none'));
  PERFORM itest.as('M');
  PERFORM public.inv_assign_role(itest.v('A')::uuid, 'warehouse_manager', 'admin account as manager');
  PERFORM itest.as('A');
  PERFORM itest.res('G4.03 an admin account can be a warehouse manager too', public.inv_my_access() ->> 'role' = 'warehouse_manager', public.inv_my_access() ->> 'role');
  PERFORM itest.su();
  UPDATE public.staff SET is_active = false WHERE user_id = itest.v('S3')::uuid;
  PERFORM itest.as('S3');
  PERFORM itest.res('G4.04 a deactivated staff account loses inventory access at once', public.inv_my_access() ->> 'role' IS NULL, coalesce(public.inv_my_access() ->> 'role', 'none'));
  PERFORM itest.err('G4.05 ... and cannot act', $$SELECT public.inv_doc_save('g-s3', NULL, 'GRN', jsonb_build_object('to_warehouse_id', 7), jsonb_build_array(itest.line('i_flt', 1)))$$, 'forbidden');
  PERFORM itest.su();
  UPDATE public.staff SET is_active = true WHERE user_id = itest.v('S3')::uuid;
  PERFORM itest.as('S3');
  PERFORM itest.res('G4.06 reactivated: access returns (the role assignment was never touched)', public.inv_my_access() ->> 'role' = 'warehouse_manager', public.inv_my_access() ->> 'role');
  PERFORM itest.as('M');
  v := public.inv_doc_save('g-m-grn', NULL, 'GRN', jsonb_build_object('to_warehouse_id', 1), jsonb_build_array(itest.line('i_flt', 3)));
  PERFORM itest.res('G4.10 v153: a Master Admin document is approved at submission (self-approval)', (public.inv_doc_submit((v ->> 'id')::uuid)) ->> 'status' = 'approved', '');
  PERFORM itest.as('S2');
  PERFORM itest.err('G4.11 v153: a manager cannot approve (or decide on) the Master Admin document', format($$SELECT public.inv_doc_decide(%L, 'approved', NULL, NULL)$$, v ->> 'id'), 'master_only');
  PERFORM itest.as('M');
  PERFORM itest.ok('G4.12 and it can be posted', format($$SELECT public.inv_doc_post(%L, NULL)$$, v ->> 'id'));
  PERFORM itest.as('M');
  PERFORM itest.eq('G4.13 the Master Admin sees every document and the whole audit trail',
    $$SELECT (jsonb_array_length(public.inv_doc_list(NULL, NULL, NULL, 200) -> 'data') >= 8 AND jsonb_array_length(public.inv_audit_log(50, NULL)) > 0)::text$$, 'true');
  PERFORM itest.as('S1');
  PERFORM itest.err('G4.14 a manager cannot read the audit log', $$SELECT public.inv_audit_log(10, NULL)$$, 'forbidden');
  PERFORM itest.su();
  PERFORM itest.eq('G4.20 ledger and balances still agree', $$SELECT count(*)::text FROM inventory.ledger_differences()$$, '0');
  PERFORM itest.eq('G4.21 no negative balance', $$SELECT count(*)::text FROM inventory.balance WHERE on_hand < 0$$, '0');
  PERFORM itest.eq('G4.22 the module switches (off) are unchanged by these tests apart from the test transaction itself',
    $$SELECT (install_auto_gin = false AND booking_hardening_verified_at IS NULL)::text FROM inventory.setting$$, 'true');
END $t$;

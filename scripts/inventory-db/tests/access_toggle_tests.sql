-- Warehouse module access switched from Manage Access (grant / revoke the warehouse_manager role). Runs inside the rolled-back test transaction.
-- Uses the same RPCs the Permissions dialog calls: inv_list_candidates, inv_list_assignments, inv_assign_role, inv_end_role.
CREATE FUNCTION itest.as(p_who text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM itest.as_user(itest.v(p_who)::uuid, CASE p_who WHEN 'M' THEN 'master@test.local' WHEN 'M2' THEN 'master2@test.local' WHEN 'S1' THEN 's1@test.local' WHEN 'S2' THEN 's2@test.local'
                                                         WHEN 'S3' THEN 's3@test.local' WHEN 'P' THEN 'p@test.local' WHEN 'A' THEN 'admin@test.local' END);
END $$;

DO $t$
DECLARE v jsonb; r jsonb; c jsonb;
BEGIN
  PERFORM itest.as('M');
  PERFORM public.inv_set_state('on', NULL, 'toggle tests');
  PERFORM public.inv_set_warehouse_stock(1, true, 's');
  PERFORM public.inv_assign_role(itest.v('S1')::uuid, 'warehouse_manager', 'toggle tests');
  PERFORM public.inv_assign_warehouse(itest.v('S1')::uuid, 1, 'a');

  -- the dialog reads the current state from these two lists
  c := public.inv_list_candidates(); r := public.inv_list_assignments();
  PERFORM itest.res('T1.01 the Master Admin sees the admin account as a candidate', EXISTS (SELECT 1 FROM jsonb_array_elements(c) x WHERE x ->> 'id' = itest.v('A')), c::text);
  PERFORM itest.res('T1.02 ... and the active manager role of staff S1', EXISTS (SELECT 1 FROM jsonb_array_elements(r -> 'roles') x WHERE x ->> 'user_id' = itest.v('S1') AND x ->> 'role' = 'warehouse_manager' AND x ->> 'ended_at' IS NULL), '');

  -- before any grant the admin has no warehouse module access, at the database
  PERFORM itest.as('A');
  PERFORM itest.res('T2.01 an admin without the switch has no inventory role', public.inv_my_access() ->> 'role' IS NULL, coalesce(public.inv_my_access() ->> 'role', 'none'));
  PERFORM itest.err('T2.02 ... and cannot list warehouses', $$SELECT public.inv_list_warehouses()$$, 'forbidden');
  PERFORM itest.err('T2.03 ... cannot read items', $$SELECT public.inv_list_items()$$, 'forbidden');

  -- grant from Manage Access
  PERFORM itest.as('M');
  PERFORM itest.ok('T3.01 the Master Admin grants warehouse access to the admin', $$SELECT public.inv_assign_role(itest.v('A')::uuid, 'warehouse_manager', 'Warehouse access granted from Manage Access')$$);
  PERFORM itest.as('A');
  PERFORM itest.res('T3.02 the admin now has the warehouse_manager role', public.inv_my_access() ->> 'role' = 'warehouse_manager', coalesce(public.inv_my_access() ->> 'role', 'none'));
  PERFORM itest.ok('T3.03 ... and the module opens for them (items readable)', $$SELECT public.inv_list_items()$$);
  PERFORM itest.res('T3.04 ... but no warehouse is theirs until one is assigned', jsonb_array_length(public.inv_my_access() -> 'warehouses') = 0, public.inv_my_access() ->> 'warehouses');
  PERFORM itest.err('T3.05 the admin cannot grant or revoke access (Master only)', $$SELECT public.inv_assign_role(itest.v('P')::uuid, 'warehouse_manager', 'x')$$, 'forbidden');
  PERFORM itest.err('T3.06 ... nor end a role', $$SELECT public.inv_end_role(itest.v('S1')::uuid, 'warehouse_manager', 'x')$$, 'forbidden');

  -- revoke from Manage Access
  PERFORM itest.as('M');
  PERFORM itest.err('T4.01 revoking needs a reason', $$SELECT public.inv_end_role(itest.v('A')::uuid, 'warehouse_manager', '')$$, 'reason_required');
  PERFORM itest.ok('T4.02 the Master Admin revokes warehouse access', $$SELECT public.inv_end_role(itest.v('A')::uuid, 'warehouse_manager', 'Warehouse access revoked from Manage Access')$$);
  PERFORM itest.as('A');
  PERFORM itest.res('T4.03 the admin has no inventory role at once', public.inv_my_access() ->> 'role' IS NULL, coalesce(public.inv_my_access() ->> 'role', 'none'));
  PERFORM itest.err('T4.04 ... and every inventory call is refused', $$SELECT public.inv_list_warehouses()$$, 'forbidden');
  PERFORM itest.err('T4.05 ... including saving a document', $$SELECT public.inv_doc_save('t-a', NULL, 'GRN', jsonb_build_object('to_warehouse_id', 1), '[]'::jsonb)$$, 'forbidden');
  PERFORM itest.as('M');
  PERFORM itest.err('T4.06 revoking twice is refused (nothing to revoke)', $$SELECT public.inv_end_role(itest.v('A')::uuid, 'warehouse_manager', 'again')$$, 'not_found');
  PERFORM itest.su();
  PERFORM itest.res('T4.07 the history is kept: ended row with who, when and why',
    (SELECT count(*) FROM inventory.role_assignment WHERE user_id = itest.v('A')::uuid AND ended_at IS NOT NULL AND ended_by IS NOT NULL AND end_reason LIKE '%Manage Access%') = 1, '');
  PERFORM itest.res('T4.08 the audit log has the grant and the revoke',
    (SELECT count(*) FROM inventory.audit_log WHERE table_name = 'role_assignment' AND row_id IS NOT NULL) >= 3, '');

  -- grant again
  PERFORM itest.as('M');
  PERFORM itest.ok('T5.01 the access can be granted again', $$SELECT public.inv_assign_role(itest.v('A')::uuid, 'warehouse_manager', 'Warehouse access granted from Manage Access')$$);
  PERFORM itest.as('A');
  PERFORM itest.res('T5.02 ... and works again', public.inv_my_access() ->> 'role' = 'warehouse_manager', '');

  -- staff: revoke keeps the assignment history untouched, the access is gone
  PERFORM itest.as('M');
  PERFORM itest.ok('T6.01 revoke staff S1', $$SELECT public.inv_end_role(itest.v('S1')::uuid, 'warehouse_manager', 'Warehouse access revoked from Manage Access')$$);
  PERFORM itest.as('S1');
  PERFORM itest.res('T6.02 staff S1 has no inventory role', public.inv_my_access() ->> 'role' IS NULL, '');
  PERFORM itest.err('T6.03 ... and cannot read stock of the warehouse they were assigned to', $$SELECT public.inv_stock(1)$$, 'forbidden');
  PERFORM itest.su();
  PERFORM itest.res('T6.04 the warehouse assignment itself was not changed', (SELECT count(*) FROM inventory.warehouse_assignment WHERE user_id = itest.v('S1')::uuid AND warehouse_id = 1 AND ended_at IS NULL) = 1, '');

  -- the Master Admin is not affected by anything above
  PERFORM itest.as('M');
  PERFORM itest.res('T7.01 the Master Admin keeps full access', public.inv_my_access() ->> 'role' = 'master_admin', coalesce(public.inv_my_access() ->> 'role', 'none'));
  PERFORM itest.err('T7.02 a Master Admin has no role row to end (access comes from being an owner)', $$SELECT public.inv_end_role(itest.v('M')::uuid, 'warehouse_manager', 'try')$$, 'not_found');
  PERFORM itest.as('M2');
  PERFORM itest.res('T7.03 a second Master Admin also has full access', public.inv_my_access() ->> 'role' = 'master_admin', '');
  PERFORM itest.as('P');
  PERFORM itest.err('T7.04 an ordinary signed-in user cannot grant themselves access', $$SELECT public.inv_assign_role(itest.v('P')::uuid, 'warehouse_manager', 'self')$$, 'forbidden');
END $t$;

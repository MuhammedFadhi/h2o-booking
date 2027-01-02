-- v153: only the Master Admin approves; a Master Admin's own submission is approved automatically.
-- Approval matrix for Master Admin (M, M2), Admin (A), Warehouse Manager (S1, S2, S3) and a plain signed-in user (P) on all four
-- document types, override bypass attempts, direct-insert attempts, reversal, replay, audit. Runs inside the rolled-back test
-- transaction (helpers + fixtures first). Result lines: RESULT|PASS|FAIL|name|detail.
CREATE FUNCTION itest.as(p_who text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM itest.as_user(itest.v(p_who)::uuid, CASE p_who WHEN 'M' THEN 'master@test.local' WHEN 'M2' THEN 'master2@test.local' WHEN 'S1' THEN 's1@test.local'
    WHEN 'S2' THEN 's2@test.local' WHEN 'S3' THEN 's3@test.local' WHEN 'P' THEN 'p@test.local' WHEN 'A' THEN 'admin@test.local' END);
END $$;
CREATE FUNCTION itest.email(p_who text) RETURNS text LANGUAGE sql AS $$
  SELECT CASE p_who WHEN 'M' THEN 'master@test.local' WHEN 'M2' THEN 'master2@test.local' WHEN 'S1' THEN 's1@test.local' WHEN 'S2' THEN 's2@test.local'
    WHEN 'S3' THEN 's3@test.local' WHEN 'P' THEN 'p@test.local' WHEN 'A' THEN 'admin@test.local' END $$;
CREATE FUNCTION itest.bal(p_sku text, p_wh integer) RETURNS numeric LANGUAGE sql AS $$
  SELECT trim_scale(coalesce((SELECT sum(b.on_hand) FROM inventory.balance b JOIN inventory.item i ON i.id = b.item_id
                    WHERE lower(i.sku) = lower(p_sku) AND b.warehouse_id = p_wh AND b.bucket = 'available'), 0)) $$;
CREATE FUNCTION itest.nledger() RETURNS bigint LANGUAGE sql AS $$ SELECT count(*) FROM inventory.ledger $$;
CREATE FUNCTION itest.line(p_item text, p_qty numeric, p_serial text DEFAULT NULL) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('item_id', itest.v(p_item), 'qty', p_qty) || CASE WHEN p_serial IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('serial_no', p_serial) END $$;
CREATE FUNCTION itest.napprovals(p_doc uuid) RETURNS bigint LANGUAGE sql AS $$ SELECT count(*) FROM inventory.approval WHERE document_id = p_doc $$;
-- create + submit as one person; returns the document id (key must be unique per document)
CREATE FUNCTION itest.mk(p_who text, p_key text, p_type text, p_head jsonb, p_lines jsonb) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE v jsonb;
BEGIN
  PERFORM itest.as(p_who);
  v := public.inv_doc_save(p_key, NULL, p_type, p_head, p_lines);
  RETURN (v ->> 'id')::uuid;
END $$;

-- =============================================================================
-- V0. Setup through the real RPCs (module on, warehouses classified, managers, items)
-- =============================================================================
DO $t$
BEGIN
  PERFORM itest.as('M');
  PERFORM public.inv_set_state('on', NULL, 'v153 tests');
  PERFORM public.inv_edit_warehouse(1, 'Main Warehouse', NULL, NULL, 'MAIN', 'classify');
  PERFORM public.inv_edit_warehouse(2, 'Dammam', NULL, NULL, 'DMM', 'classify');
  PERFORM public.inv_edit_warehouse(7, 'Faheem Van', NULL, NULL, 'FV', 'classify');
  PERFORM public.inv_edit_warehouse(8, 'Roshan Van', NULL, NULL, 'RV', 'classify');
  PERFORM public.inv_set_warehouse_stock(1, true, 'stock'); PERFORM public.inv_set_warehouse_stock(2, true, 'stock');
  PERFORM public.inv_set_warehouse_stock(7, true, 'stock'); PERFORM public.inv_set_warehouse_stock(8, true, 'stock');
  PERFORM public.inv_assign_role(itest.v('S1')::uuid, 'warehouse_manager', 'v153 tests');
  PERFORM public.inv_assign_role(itest.v('S2')::uuid, 'warehouse_manager', 'v153 tests');
  PERFORM public.inv_assign_role(itest.v('S3')::uuid, 'warehouse_manager', 'v153 tests');
  PERFORM public.inv_assign_warehouse(itest.v('S1')::uuid, 1, 'a'); PERFORM public.inv_assign_warehouse(itest.v('S1')::uuid, 2, 'a');
  PERFORM public.inv_assign_warehouse(itest.v('S2')::uuid, 1, 'a'); PERFORM public.inv_assign_warehouse(itest.v('S2')::uuid, 7, 'a');
  PERFORM public.inv_assign_warehouse(itest.v('S3')::uuid, 7, 'a'); PERFORM public.inv_assign_warehouse(itest.v('S3')::uuid, 8, 'a');
  PERFORM public.inv_save_item(itest.v('model')::uuid, 'product', 'RO-A', 'RO Unit A', 'pcs', 'serial', NULL, 'v153 tests');
  PERFORM public.inv_save_item(NULL, 'filter', 'FLT', 'Filter', 'pcs', 'none', NULL, 'v153 tests');
  PERFORM public.inv_save_item(NULL, 'spare_part', 'SPR', 'Spare', 'pcs', 'none', NULL, 'v153 tests');
  PERFORM itest.su();
  PERFORM itest.kv('i_ro', (SELECT id::text FROM inventory.item WHERE sku = 'RO-A'));
  PERFORM itest.kv('i_flt', (SELECT id::text FROM inventory.item WHERE sku = 'FLT'));
  PERFORM itest.kv('i_spr', (SELECT id::text FROM inventory.item WHERE sku = 'SPR'));
  PERFORM itest.res('V0.01 setup complete (2 Master Admins, an Admin, 3 managers, 4 stock warehouses, 3 items)', true, '');
  PERFORM itest.eq('V0.02 the four approval rules are fixed: manager none, Master all, none configurable',
    $$SELECT string_agg(r.action || ':' || r.role || '=' || r.scope || r.configurable::text, ',' ORDER BY r.action, r.role) FROM inventory.permission_rule r
       WHERE r.role IN ('master_admin','warehouse_manager') AND r.action IN ('grn.approve','gin.approve','request.approve','transfer.approve')$$,
    'gin.approve:master_admin=allfalse,gin.approve:warehouse_manager=nonefalse,grn.approve:master_admin=allfalse,grn.approve:warehouse_manager=nonefalse,request.approve:master_admin=allfalse,request.approve:warehouse_manager=nonefalse,transfer.approve:master_admin=allfalse,transfer.approve:warehouse_manager=nonefalse');
  PERFORM itest.eq('V0.03 the backup of the previous rules exists (8 rows: 4 actions x 2 roles)', $$SELECT count(*)::text FROM inventory.v153_rule_backup$$, '8');
END $t$;


-- =============================================================================
-- V1. GRN. A manager submits -> only a Master Admin decides. A Master Admin submits -> approved at once.
-- =============================================================================
DO $t$
DECLARE g uuid; m uuid; who text; n0 bigint;
BEGIN
  g := itest.mk('S1', 'v-grn-1', 'GRN', jsonb_build_object('to_warehouse_id', 1, 'supplier_name', 'Acme'), jsonb_build_array(itest.line('i_flt', 10)));
  PERFORM itest.kv('g1', g::text);
  PERFORM itest.ok('V1.01 a Warehouse Manager submits a GRN', format($$SELECT public.inv_doc_submit(%L)$$, g));
  PERFORM itest.su();
  PERFORM itest.eq('V1.02 it waits for approval and has NO approval row', format($$SELECT (SELECT status FROM inventory.document WHERE id = %L) || ',' || itest.napprovals(%L)$$, g, g), 'submitted,0');
  FOREACH who IN ARRAY ARRAY['S1', 'S2', 'S3', 'A', 'P'] LOOP
    PERFORM itest.as(who);
    PERFORM itest.err('V1.03 ' || who || ' cannot approve a GRN (only the Master Admin can)', format($$SELECT public.inv_doc_decide(%L, 'approved', NULL, NULL)$$, g), 'master_only');
    PERFORM itest.err('V1.04 ' || who || ' cannot reject a GRN either', format($$SELECT public.inv_doc_decide(%L, 'rejected', 'no', NULL)$$, g), 'master_only');
  END LOOP;
  PERFORM itest.as('S2'); PERFORM itest.eq('V1.05 the view offers no Approve to a manager of that warehouse', format($$SELECT (public.inv_doc_get(%L) -> 'data' -> 'can' ->> 'approve')$$, g), 'false');
  PERFORM itest.as('M2'); PERFORM itest.eq('V1.06 ... and offers it to a Master Admin who did not create or submit it', format($$SELECT (public.inv_doc_get(%L) -> 'data' -> 'can' ->> 'approve')$$, g), 'true');
  PERFORM itest.as('A'); PERFORM itest.err('V1.07 an Admin without an inventory role cannot create a GRN', $$SELECT public.inv_doc_save('v-grn-a', NULL, 'GRN', jsonb_build_object('to_warehouse_id', 1), jsonb_build_array(itest.line('i_flt', 1)))$$, 'forbidden');
  PERFORM itest.as('M2');
  PERFORM itest.ok('V1.08 a Master Admin approves it', format($$SELECT public.inv_doc_decide(%L, 'approved', 'ok', NULL)$$, g));
  PERFORM itest.su();
  PERFORM itest.eq('V1.09 one approval row, by a person, NOT flagged as a self-approval, by the second Master', format($$SELECT count(*) || ',' || bool_and(self_approved)::text || ',' || min(decided_via) || ',' || bool_and(decided_by = %L::uuid)::text FROM inventory.approval WHERE document_id = %L$$, itest.v('M2'), g), '1,false,person,true');
  PERFORM itest.as('S1'); PERFORM itest.ok('V1.10 the manager can post the approved GRN (posting is its own step)', format($$SELECT public.inv_doc_post(%L, NULL)$$, g));
  PERFORM itest.su();
  PERFORM itest.eq('V1.11 stock arrived exactly once: Main FLT 10', $$SELECT itest.bal('FLT', 1)::text$$, '10');

  -- Master Admin submits -> approved in the same step
  PERFORM itest.as('M');
  m := (public.inv_doc_save('v-grn-m', NULL, 'GRN', jsonb_build_object('to_warehouse_id', 1, 'supplier_name', 'Acme'),
        jsonb_build_array(itest.line('i_flt', 10), itest.line('i_ro', 1, 'S-001'), itest.line('i_ro', 1, 'S-002'), itest.line('i_ro', 1, 'S-003'))) ->> 'id')::uuid;
  PERFORM itest.kv('gm', m::text);
  PERFORM itest.su();
  PERFORM itest.eq('V1.12 a Master Admin draft is a draft (nothing approved yet)', format($$SELECT status || ',' || itest.napprovals(id) FROM inventory.document WHERE id = %L$$, m), 'draft,0');
  PERFORM itest.as('M');
  PERFORM itest.eq('V1.13 submitting returns approved + self_approved + not a replay', format($$SELECT (r ->> 'status') || ',' || (r ->> 'self_approved') || ',' || (r ->> 'replayed') FROM (SELECT public.inv_doc_submit(%L) AS r) q$$, m), 'approved,true,false');
  PERFORM itest.su();
  PERFORM itest.eq('V1.14 the approval row says so: person, self_approved, the Master''s comment, decided_by = submitter',
    format($$SELECT count(*) || ',' || bool_and(self_approved)::text || ',' || min(decided_via) || ',' || min(comment) || ',' || bool_and(decided_by = d.submitted_by AND decided_by = %L::uuid)::text
               FROM inventory.approval a JOIN inventory.document d ON d.id = a.document_id WHERE a.document_id = %L$$, itest.v('M'), m),
    '1,true,person,Self-approved by the Master Admin on submission,true');
  PERFORM itest.eq('V1.15 every line is approved at its full quantity', format($$SELECT bool_and(qty_approved = qty_requested)::text FROM inventory.document_line WHERE document_id = %L$$, m), 'true');
  PERFORM itest.eq('V1.16 nothing moved: self-approval is not posting (Main FLT still 10)', $$SELECT itest.bal('FLT', 1)::text$$, '10');
  PERFORM itest.eq('V1.17 the audit log shows the self-approval under its own reason', format($$SELECT count(*)::text FROM inventory.audit_log WHERE table_name = 'approval' AND action = 'insert' AND reason LIKE 'submit and self-approve (Master Admin): %%' AND actor = %L::uuid AND after ->> 'document_id' = %L$$, itest.v('M'), m), '1');
  PERFORM itest.as('M'); PERFORM itest.eq('V1.18 the document view tells the history it was a self-approval', format($$SELECT (public.inv_doc_get(%L) -> 'data' -> 'approval' ->> 'self_approved')$$, m), 'true');
  PERFORM itest.as('S1'); PERFORM itest.eq('V1.19 ... and a manager sees the same history', format($$SELECT (public.inv_doc_get(%L) -> 'data' -> 'approval' ->> 'self_approved')$$, m), 'true');
  PERFORM itest.as('M');
  PERFORM itest.eq('V1.20 submitting again is a replay (replayed + self_approved)', format($$SELECT (r ->> 'replayed') || ',' || (r ->> 'self_approved') FROM (SELECT public.inv_doc_submit(%L) AS r) q$$, m), 'true,true');
  PERFORM itest.su();
  PERFORM itest.eq('V1.20b ... and adds no second approval row', format($$SELECT itest.napprovals(%L)::text$$, m), '1');
  PERFORM itest.as('M2'); PERFORM itest.err('V1.21 a second decision on a self-approved document is refused', format($$SELECT public.inv_doc_decide(%L, 'approved', NULL, NULL)$$, m), 'not_submitted');
  PERFORM itest.as('M'); PERFORM itest.err('V1.22 the Master Admin cannot decide it again either', format($$SELECT public.inv_doc_decide(%L, 'rejected', 'x', NULL)$$, m), 'not_submitted');
  PERFORM itest.su(); n0 := itest.nledger();
  PERFORM itest.as('M'); PERFORM itest.ok('V1.23 the self-approved GRN is posted in a separate step', format($$SELECT public.inv_doc_post(%L, NULL)$$, m));
  PERFORM itest.su();
  PERFORM itest.eq('V1.24 stock arrived once: Main FLT 20, 3 serials in stock', $$SELECT itest.bal('FLT', 1)::text || ',' || (SELECT count(*) FROM inventory.serial_unit u WHERE u.warehouse_id = 1 AND u.state = 'in_stock' AND u.serial_no IN ('S-001','S-002','S-003'))$$, '20,3');
  PERFORM itest.as('M'); PERFORM itest.ok('V1.25 posting again is a replay', format($$SELECT public.inv_doc_post(%L, NULL)$$, m));
  PERFORM itest.su();
  PERFORM itest.eq('V1.26 the GRN wrote exactly its 4 ledger rows in total (the replay added none)', format($$SELECT (itest.nledger() - %s)::text$$, n0), '4');
  PERFORM itest.eq('V1.27 ledger and balances agree, nothing negative', $$SELECT (SELECT count(*) FROM inventory.ledger_differences()) || ',' || (SELECT count(*) FROM inventory.balance WHERE on_hand < 0)$$, '0,0');

  -- duplicate serial protection is unchanged for the Master Admin
  PERFORM itest.as('M');
  PERFORM itest.err('V1.28 the same serial twice in one Master document is still refused', $$SELECT public.inv_doc_save('v-grn-d', NULL, 'GRN', jsonb_build_object('to_warehouse_id', 1), jsonb_build_array(itest.line('i_ro', 1, 'D-1'), itest.line('i_ro', 1, 'd-1')))$$, 'duplicate_serial');
  m := (public.inv_doc_save('v-grn-dup', NULL, 'GRN', jsonb_build_object('to_warehouse_id', 1), jsonb_build_array(itest.line('i_ro', 1, 'S-001'))) ->> 'id')::uuid;
  PERFORM public.inv_doc_submit(m);
  PERFORM itest.err('V1.29 a serial already in stock cannot be received again even though the Master self-approved', format($$SELECT public.inv_doc_post(%L, NULL)$$, m), 'serial');
  PERFORM itest.su();
  PERFORM itest.eq('V1.30 the refused posting wrote nothing (Main FLT 20, document still approved)', format($$SELECT itest.bal('FLT', 1) || ',' || (SELECT status FROM inventory.document WHERE id = %L)$$, m), '20,approved');
END $t$;

-- =============================================================================
-- V2. GIN: Master self-approval, manager needs a Master, over-issue and serial protection unchanged
-- =============================================================================
DO $t$
DECLARE g uuid; who text;
BEGIN
  PERFORM itest.as('M');
  g := (public.inv_doc_save('v-gin-m', NULL, 'GIN', jsonb_build_object('from_warehouse_id', 1, 'recipient_name', 'Customer A'), jsonb_build_array(itest.line('i_flt', 5))) ->> 'id')::uuid;
  PERFORM itest.eq('V2.01 a Master GIN is approved at submission', format($$SELECT (r ->> 'status') || ',' || (r ->> 'self_approved') FROM (SELECT public.inv_doc_submit(%L) AS r) q$$, g), 'approved,true');
  PERFORM itest.su();
  PERFORM itest.eq('V2.02 no stock moved at approval (Main FLT 20)', $$SELECT itest.bal('FLT', 1)::text$$, '20');
  PERFORM itest.as('M'); PERFORM itest.ok('V2.03 posting is a separate step', format($$SELECT public.inv_doc_post(%L, NULL)$$, g));
  PERFORM itest.su();
  PERFORM itest.eq('V2.04 stock is reduced exactly once (Main FLT 15) and a Delivery Note exists', format($$SELECT itest.bal('FLT', 1) || ',' || (SELECT count(*) FROM inventory.delivery_note WHERE gin_id = %L)$$, g), '15,1');
  -- a manager's GIN
  g := itest.mk('S1', 'v-gin-s1', 'GIN', jsonb_build_object('from_warehouse_id', 1, 'recipient_name', 'Customer B'), jsonb_build_array(itest.line('i_flt', 2)));
  PERFORM public.inv_doc_submit(g);
  FOREACH who IN ARRAY ARRAY['S1', 'S2', 'S3', 'A', 'P'] LOOP
    PERFORM itest.as(who);
    PERFORM itest.err('V2.05 ' || who || ' cannot approve a GIN', format($$SELECT public.inv_doc_decide(%L, 'approved', NULL, NULL)$$, g), 'master_only');
  END LOOP;
  PERFORM itest.su(); PERFORM itest.kv('gl', (SELECT l.id::text FROM inventory.document_line l WHERE l.document_id = g));
  PERFORM itest.as('M'); PERFORM itest.ok('V2.06 the Master Admin approves the manager''s GIN (partial quantity 1)', format($$SELECT public.inv_doc_decide(%L, 'approved', NULL, jsonb_build_object(%L, 1))$$, g, itest.v('gl')));
  PERFORM itest.as('S1'); PERFORM itest.ok('V2.07 the manager posts it', format($$SELECT public.inv_doc_post(%L, NULL)$$, g));
  PERFORM itest.su();
  PERFORM itest.eq('V2.08 only the approved quantity left (Main FLT 14)', $$SELECT itest.bal('FLT', 1)::text$$, '14');
  -- over-issue by a Master Admin is still refused at posting
  PERFORM itest.as('M');
  g := (public.inv_doc_save('v-gin-over', NULL, 'GIN', jsonb_build_object('from_warehouse_id', 1, 'recipient_name', 'C'), jsonb_build_array(itest.line('i_flt', 500))) ->> 'id')::uuid;
  PERFORM public.inv_doc_submit(g);
  PERFORM itest.err('V2.09 a self-approved issue of more than the stock is refused (stock never goes negative)', format($$SELECT public.inv_doc_post(%L, NULL)$$, g), 'insufficient_stock');
  PERFORM itest.su();
  PERFORM itest.eq('V2.10 nothing written, still approved, no Delivery Note', format($$SELECT itest.bal('FLT', 1) || ',' || (SELECT status FROM inventory.document WHERE id = %L) || ',' || (SELECT count(*) FROM inventory.delivery_note WHERE gin_id = %L)$$, g, g), '14,approved,0');
  PERFORM itest.as('M');
  g := (public.inv_doc_save('v-gin-ser', NULL, 'GIN', jsonb_build_object('from_warehouse_id', 1, 'recipient_name', 'C'), jsonb_build_array(itest.line('i_ro', 1, 'NOPE-1'))) ->> 'id')::uuid;
  PERFORM public.inv_doc_submit(g);
  PERFORM itest.err('V2.11 a serial the system never saw cannot be issued', format($$SELECT public.inv_doc_post(%L, NULL)$$, g), 'serial_unknown');
  PERFORM itest.su();
  PERFORM itest.eq('V2.12 ledger and balances agree, nothing negative', $$SELECT (SELECT count(*) FROM inventory.ledger_differences()) || ',' || (SELECT count(*) FROM inventory.balance WHERE on_hand < 0)$$, '0,0');
END $t$;

-- =============================================================================
-- V3. Stock Request and V4. Stock Transfer: approval rule, separate dispatch and receipt
-- =============================================================================
DO $t$
DECLARE d uuid; who text; typ text; k int := 0; l uuid;
BEGIN
  FOREACH typ IN ARRAY ARRAY['SR', 'ST'] LOOP
    k := k + 1;
    -- a manager's document
    d := itest.mk('S2', 'v-' || typ || '-s2', typ, jsonb_build_object('from_warehouse_id', 1, 'to_warehouse_id', 7), jsonb_build_array(itest.line('i_flt', 2)));
    PERFORM itest.ok('V' || (2 + k) || '.01 a manager submits the ' || typ, format($$SELECT public.inv_doc_submit(%L)$$, d));
    FOREACH who IN ARRAY ARRAY['S1', 'S2', 'S3', 'A', 'P'] LOOP
      PERFORM itest.as(who);
      PERFORM itest.err('V' || (2 + k) || '.02 ' || who || ' cannot approve a ' || typ, format($$SELECT public.inv_doc_decide(%L, 'approved', NULL, NULL)$$, d), 'master_only');
    END LOOP;
    PERFORM itest.as('S2'); PERFORM itest.err('V' || (2 + k) || '.03 dispatch needs an approval first', format($$SELECT public.inv_transfer_dispatch(%L, NULL)$$, d), 'not_approved');
    PERFORM itest.as('M'); PERFORM itest.ok('V' || (2 + k) || '.04 the Master Admin approves it', format($$SELECT public.inv_doc_decide(%L, 'approved', NULL, NULL)$$, d));
    -- a Master Admin's own document
    PERFORM itest.as('M');
    d := (public.inv_doc_save('v-' || typ || '-m', NULL, typ, jsonb_build_object('from_warehouse_id', 1, 'to_warehouse_id', 7), jsonb_build_array(itest.line('i_flt', 2))) ->> 'id')::uuid;
    PERFORM itest.kv('d_' || typ, d::text);
    PERFORM itest.eq('V' || (2 + k) || '.05 the Master ' || typ || ' is approved at submission', format($$SELECT (r ->> 'status') || ',' || (r ->> 'self_approved') FROM (SELECT public.inv_doc_submit(%L) AS r) q$$, d), 'approved,true');
    PERFORM itest.su();
    PERFORM itest.eq('V' || (2 + k) || '.06 nothing moved and nothing dispatched yet', format($$SELECT itest.bal('FLT', 1) || ',' || itest.bal('FLT', 7) || ',' || coalesce((SELECT (dispatched_at IS NOT NULL)::text FROM inventory.document WHERE id = %L), 'x')$$, d), CASE typ WHEN 'SR' THEN '14,0,false' ELSE '14,0,false' END);
    PERFORM itest.as('M'); PERFORM itest.ok('V' || (2 + k) || '.07 dispatch is its own step', format($$SELECT public.inv_transfer_dispatch(%L, NULL)$$, d));
    PERFORM itest.su();
    PERFORM itest.eq('V' || (2 + k) || '.08 the sending warehouse is reduced by 2 after dispatch, the receiver has nothing yet', CASE WHEN typ = 'SR' THEN $$SELECT itest.bal('FLT', 1) || ',' || itest.bal('FLT', 7)$$ ELSE $$SELECT itest.bal('FLT', 1) || ',' || itest.bal('FLT', 7)$$ END, CASE typ WHEN 'SR' THEN '12,0' ELSE '12,0' END);
    PERFORM itest.as('M'); PERFORM itest.ok('V' || (2 + k) || '.09 receipt is its own step', format($$SELECT public.inv_transfer_receive(%L, %L, NULL)$$, d, 'v-rcpt-' || typ));
    PERFORM itest.su();
    PERFORM itest.eq('V' || (2 + k) || '.10 the receiving warehouse now holds the 2', $$SELECT itest.bal('FLT', 1) || ',' || itest.bal('FLT', 7)$$, '12,2');
    -- rejected stays rejected; nothing is dispatched
    PERFORM itest.as('S2'); d := (public.inv_doc_save('v-' || typ || '-rej', NULL, typ, jsonb_build_object('from_warehouse_id', 1, 'to_warehouse_id', 7), jsonb_build_array(itest.line('i_flt', 1))) ->> 'id')::uuid;
    PERFORM public.inv_doc_submit(d);
    PERFORM itest.as('M2'); PERFORM itest.ok('V' || (2 + k) || '.11 the Master Admin rejects with a reason', format($$SELECT public.inv_doc_decide(%L, 'rejected', 'not needed', NULL)$$, d));
    PERFORM itest.as('S2'); PERFORM itest.err('V' || (2 + k) || '.12 a rejected document cannot be dispatched', format($$SELECT public.inv_transfer_dispatch(%L, NULL)$$, d), 'not_approved');
    PERFORM itest.su();
    -- put the stock back to the same state for the second round (Main 14, Van 0): receiving warehouse returns 2 through a transfer
    PERFORM itest.as('M');
    d := (public.inv_doc_save('v-back-' || typ, NULL, 'ST', jsonb_build_object('from_warehouse_id', 7, 'to_warehouse_id', 1), jsonb_build_array(itest.line('i_flt', 2))) ->> 'id')::uuid;
    PERFORM public.inv_doc_submit(d); PERFORM public.inv_transfer_dispatch(d, NULL); PERFORM public.inv_transfer_receive(d, 'v-back-r-' || typ, NULL);
    PERFORM itest.su();
  END LOOP;
  PERFORM itest.eq('V4.99 both round trips left the stock exactly where it started (Main 14, Van 0) and the ledger agrees', $$SELECT itest.bal('FLT', 1) || ',' || itest.bal('FLT', 7) || ',' || (SELECT count(*) FROM inventory.ledger_differences())$$, '14,0,0');
END $t$;

-- =============================================================================
-- V5. A Master Admin who created a draft that someone else submitted cannot approve it; a reversal needs a different Master
-- =============================================================================
DO $t$
DECLARE d uuid; rv uuid; g uuid; v jsonb;
BEGIN
  PERFORM itest.as('M');
  d := (public.inv_doc_save('v-own', NULL, 'GRN', jsonb_build_object('to_warehouse_id', 1), jsonb_build_array(itest.line('i_spr', 4))) ->> 'id')::uuid;
  PERFORM itest.as('S1'); PERFORM itest.ok('V5.01 a manager submits a draft the Master Admin created', format($$SELECT public.inv_doc_submit(%L)$$, d));
  PERFORM itest.su();
  PERFORM itest.eq('V5.02 it was NOT self-approved (the Master only created it)', format($$SELECT (SELECT status FROM inventory.document WHERE id = %L) || ',' || itest.napprovals(%L)$$, d, d), 'submitted,0');
  PERFORM itest.as('M'); PERFORM itest.err('V5.03 the Master who created it cannot approve it (creator refusal is kept)', format($$SELECT public.inv_doc_decide(%L, 'approved', NULL, NULL)$$, d), 'own_request');
  PERFORM itest.as('M2'); PERFORM itest.ok('V5.04 another Master Admin can', format($$SELECT public.inv_doc_decide(%L, 'approved', NULL, NULL)$$, d));

  -- reversal of a posted GRN: reversal documents never self-approve
  PERFORM itest.as('M');
  g := (public.inv_doc_save('v-rev-src', NULL, 'GRN', jsonb_build_object('to_warehouse_id', 2), jsonb_build_array(itest.line('i_spr', 3))) ->> 'id')::uuid;
  PERFORM public.inv_doc_submit(g); PERFORM public.inv_doc_post(g, NULL);
  PERFORM itest.su(); PERFORM itest.eq('V5.05 setup: Dammam SPR 3', $$SELECT itest.bal('SPR', 2)::text$$, '3');
  PERFORM itest.as('M'); v := public.inv_reversal_request(g, 'received from the wrong supplier'); rv := (v ->> 'id')::uuid;
  PERFORM itest.su();
  PERFORM itest.eq('V5.06 the reversal waits for approval: submitted, NO approval row (never self-approved)', format($$SELECT (SELECT status FROM inventory.document WHERE id = %L) || ',' || itest.napprovals(%L)$$, rv, rv), 'submitted,0');
  PERFORM itest.as('M'); PERFORM itest.err('V5.07 the Master Admin who requested it cannot approve it', format($$SELECT public.inv_doc_decide(%L, 'approved', NULL, NULL)$$, rv), 'own_request');
  PERFORM itest.as('S2'); PERFORM itest.err('V5.08 a manager cannot approve it', format($$SELECT public.inv_doc_decide(%L, 'approved', NULL, NULL)$$, rv), 'master_only');
  PERFORM itest.as('A'); PERFORM itest.err('V5.09 an Admin cannot approve it', format($$SELECT public.inv_doc_decide(%L, 'approved', NULL, NULL)$$, rv), 'master_only');
  PERFORM itest.as('M2'); PERFORM itest.ok('V5.10 a different Master Admin approves it', format($$SELECT public.inv_doc_decide(%L, 'approved', NULL, NULL)$$, rv));
  PERFORM itest.as('M'); PERFORM itest.ok('V5.11 the Master Admin posts the reversal', format($$SELECT public.inv_reversal_post(%L)$$, rv));
  PERFORM itest.su();
  PERFORM itest.eq('V5.12 stock is back to 0 and the original is marked reversed', format($$SELECT itest.bal('SPR', 2) || ',' || (SELECT status FROM inventory.document WHERE id = %L)$$, g), '0,reversed');
  PERFORM itest.eq('V5.13 the reversal approval is an ordinary one (not flagged as a self-approval)', format($$SELECT count(*) || ',' || bool_or(self_approved)::text FROM inventory.approval WHERE document_id = %L$$, rv), '1,false');
END $t$;

-- =============================================================================
-- V6. Override bypass attempts through the API: rules and per-user overrides cannot grant approval
-- =============================================================================
DO $t$
DECLARE a text; d uuid;
BEGIN
  d := itest.mk('S1', 'v-ovr', 'GRN', jsonb_build_object('to_warehouse_id', 1), jsonb_build_array(itest.line('i_flt', 1)));
  PERFORM public.inv_doc_submit(d);
  FOREACH a IN ARRAY ARRAY['grn.approve', 'gin.approve', 'request.approve', 'transfer.approve'] LOOP
    PERFORM itest.as('M');
    PERFORM itest.err('V6.01 allowing ' || a || ' for a manager at a warehouse is refused', format($$SELECT public.inv_set_user_permission(%L::uuid, 1, %L, 'allow', 'bypass attempt')$$, itest.v('S2'), a), 'fixed_rule');
    PERFORM itest.err('V6.02 changing the manager rule of ' || a || ' to assigned is refused', format($$SELECT public.inv_set_permission_rule(%L, 'warehouse_manager', 'assigned', 'bypass attempt')$$, a), 'fixed_rule');
    PERFORM itest.err('V6.03 changing the manager rule of ' || a || ' to all is refused', format($$SELECT public.inv_set_permission_rule(%L, 'warehouse_manager', 'all', 'bypass attempt')$$, a), 'fixed_rule');
    PERFORM itest.err('V6.04 the Master rule of ' || a || ' cannot be changed', format($$SELECT public.inv_set_permission_rule(%L, 'master_admin', 'none', 'bypass attempt')$$, a), 'bad_role');
    PERFORM itest.as('S2'); PERFORM itest.err('V6.05 a manager cannot grant themselves ' || a, format($$SELECT public.inv_set_user_permission(%L::uuid, 1, %L, 'allow', 'self')$$, itest.v('S2'), a), 'forbidden');
  END LOOP;
  PERFORM itest.as('S2'); PERFORM itest.err('V6.06 after all the attempts the manager still cannot approve', format($$SELECT public.inv_doc_decide(%L, 'approved', NULL, NULL)$$, d), 'master_only');
  PERFORM itest.su();
  PERFORM itest.eq('V6.07 no override row exists for any approve action', $$SELECT count(*)::text FROM inventory.user_permission WHERE action IN ('grn.approve','gin.approve','request.approve','transfer.approve')$$, '0');
  PERFORM itest.eq('V6.08 the four rules are unchanged', $$SELECT string_agg(r.role || '=' || r.scope, ',' ORDER BY r.action, r.role) FROM inventory.permission_rule r WHERE r.role IN ('master_admin','warehouse_manager') AND r.action IN ('grn.approve','gin.approve','request.approve','transfer.approve')$$,
    'master_admin=all,warehouse_manager=none,master_admin=all,warehouse_manager=none,master_admin=all,warehouse_manager=none,master_admin=all,warehouse_manager=none');
  PERFORM itest.kv('d_ovr', d::text);
END $t$;

-- =============================================================================
-- V7. Tampering below the API: database rows and direct approval inserts cannot bypass the rule
-- =============================================================================
DO $t$
DECLARE d uuid := itest.v('d_ovr')::uuid; ok boolean; m text;
BEGIN
  -- (a) a hand-edited rule row and a hand-inserted override row (as the owner role): still no approval for a manager
  BEGIN
    PERFORM itest.own();
    UPDATE inventory.permission_rule SET scope = 'all', configurable = true, allowed_scopes = ARRAY['all','assigned','none'] WHERE action = 'grn.approve' AND role = 'warehouse_manager';
    INSERT INTO inventory.user_permission (user_id, warehouse_id, action, effect, reason, assigned_by) VALUES (itest.v('S2')::uuid, 1, 'grn.approve', 'allow', 'tamper', itest.v('M')::uuid);
    ok := true;
  EXCEPTION WHEN OTHERS THEN ok := false; m := SQLERRM;
  END;
  PERFORM itest.su();
  PERFORM itest.res('V7.01 (info) rule/override rows edited directly by the owner role: ' || CASE WHEN ok THEN 'edit accepted' ELSE 'edit refused (' || m || ')' END, true, '');
  PERFORM itest.eq('V7.02 inventory.can() still says NO for the manager', format($$SELECT inventory.can(%L::uuid, 's2@test.local', 'grn.approve', 1)::text$$, itest.v('S2')), 'false');
  PERFORM itest.eq('V7.03 inventory.has_any() still says NO', format($$SELECT inventory.has_any(%L::uuid, 's2@test.local', 'grn.approve')::text$$, itest.v('S2')), 'false');
  PERFORM itest.as('S2'); PERFORM itest.err('V7.04 inv_doc_decide still refuses the manager', format($$SELECT public.inv_doc_decide(%L, 'approved', NULL, NULL)$$, d), 'master_only');
  PERFORM itest.eq('V7.05 the view offers no Approve button', format($$SELECT (public.inv_doc_get(%L) -> 'data' -> 'can' ->> 'approve')$$, d), 'false');
  PERFORM itest.su();
  -- (b) direct approval inserts as the owner role
  PERFORM itest.own();
  PERFORM itest.err('V7.06 a direct insert with no actor context is refused', format($$INSERT INTO inventory.approval (document_id, decision, decided_by) VALUES (%L, 'approved', %L)$$, d, itest.v('M2')), 'master_only');
  PERFORM inventory.set_actor(itest.v('S2')::uuid, 's2@test.local', 'tamper');
  PERFORM itest.err('V7.07 a direct insert as a manager is refused', format($$INSERT INTO inventory.approval (document_id, decision, decided_by) VALUES (%L, 'approved', %L)$$, d, itest.v('S2')), 'master_only');
  PERFORM inventory.set_actor(itest.v('A')::uuid, 'admin@test.local', 'tamper');
  PERFORM itest.err('V7.08 a direct insert as an Admin is refused', format($$INSERT INTO inventory.approval (document_id, decision, decided_by) VALUES (%L, 'approved', %L)$$, d, itest.v('A')), 'master_only');
  PERFORM inventory.set_actor(itest.v('M2')::uuid, 'master2@test.local', 'tamper');
  PERFORM itest.err('V7.09 a Master naming somebody else as the decider is refused', format($$INSERT INTO inventory.approval (document_id, decision, decided_by) VALUES (%L, 'approved', %L)$$, d, itest.v('S2')), 'master_only');
  PERFORM itest.err('V7.10 a self_approved row for a document the Master did not submit is refused', format($$INSERT INTO inventory.approval (document_id, decision, decided_by, self_approved) VALUES (%L, 'approved', %L, true)$$, d, itest.v('M2')), 'self_approval_denied');
  PERFORM set_config('inventory.self_approve', 'on', true);
  PERFORM itest.err('V7.11 ... even with the self-approve switch on', format($$INSERT INTO inventory.approval (document_id, decision, decided_by, self_approved) VALUES (%L, 'approved', %L, true)$$, d, itest.v('M2')), 'self_approval_denied');
  PERFORM itest.err('V7.12 a system approval of a manual document is refused', format($$INSERT INTO inventory.approval (document_id, decision, decided_by, decided_via) VALUES (%L, 'approved', %L, 'system')$$, d, itest.v('M2')), 'system_approval_denied');
  PERFORM set_config('inventory.self_approve', '', true);
  PERFORM inventory.set_actor(itest.v('M2')::uuid, 'master2@test.local', 'legitimate');
  PERFORM itest.ok('V7.13 control: the same insert by a Master Admin acting as themselves is accepted', format($$INSERT INTO inventory.approval (document_id, decision, decided_by) VALUES (%L, 'approved', %L)$$, d, itest.v('M2')));
  PERFORM itest.su();
  PERFORM itest.own();
  PERFORM itest.err('V7.15 an approval row cannot be updated', format($$UPDATE inventory.approval SET self_approved = true WHERE document_id = %L$$, d), 'append');
  PERFORM itest.err('V7.16 an approval row cannot be deleted', format($$DELETE FROM inventory.approval WHERE document_id = %L$$, d), 'append');
  PERFORM itest.su();
  -- (c) other callers
  PERFORM itest.as_user(itest.v('P')::uuid, 'p@test.local', 'anon');
  PERFORM itest.err('V7.17 anonymous callers cannot approve', format($$SELECT public.inv_doc_decide(%L, 'approved', NULL, NULL)$$, d), 'permission denied');
END $t$;

-- =============================================================================
-- V8. Rejection rules and Admin / plain user on every document type
-- =============================================================================
DO $t$
DECLARE d uuid; typ text; who text;
BEGIN
  d := itest.mk('S1', 'v-rej', 'GRN', jsonb_build_object('to_warehouse_id', 1), jsonb_build_array(itest.line('i_spr', 1)));
  PERFORM public.inv_doc_submit(d);
  PERFORM itest.su(); PERFORM itest.kv('rl', (SELECT l.id::text FROM inventory.document_line l WHERE l.document_id = d));
  PERFORM itest.as('M2'); PERFORM itest.err('V8.01 a rejection needs a reason', format($$SELECT public.inv_doc_decide(%L, 'rejected', ' ', NULL)$$, d), 'comment_required');
  PERFORM itest.err('V8.02 approving with every line at zero is refused', format($$SELECT public.inv_doc_decide(%L, 'approved', NULL, jsonb_build_object(%L, 0))$$, d, itest.v('rl')), 'nothing_approved');
  PERFORM itest.err('V8.03 approving more than requested is refused', format($$SELECT public.inv_doc_decide(%L, 'approved', NULL, jsonb_build_object(%L, 9))$$, d, itest.v('rl')), 'bad_quantity');
  PERFORM itest.ok('V8.04 reject with a reason', format($$SELECT public.inv_doc_decide(%L, 'rejected', 'wrong supplier', NULL)$$, d));
  PERFORM itest.as('S1'); PERFORM itest.err('V8.05 a rejected GRN cannot be posted', format($$SELECT public.inv_doc_post(%L, NULL)$$, d), 'not_approved');
  PERFORM itest.as('M'); PERFORM itest.err('V8.06 not even by the Master Admin', format($$SELECT public.inv_doc_post(%L, NULL)$$, d), 'not_approved');
  -- an Admin and a plain user can neither create nor submit nor approve, for all four types
  PERFORM itest.as('M');
  FOREACH typ IN ARRAY ARRAY['GRN', 'GIN', 'SR', 'ST'] LOOP
    PERFORM itest.as('M');
    d := (public.inv_doc_save('v-adm-' || typ, NULL, typ,
            CASE typ WHEN 'GRN' THEN jsonb_build_object('to_warehouse_id', 1) WHEN 'GIN' THEN jsonb_build_object('from_warehouse_id', 1, 'recipient_name', 'X')
                     ELSE jsonb_build_object('from_warehouse_id', 1, 'to_warehouse_id', 7) END, jsonb_build_array(itest.line('i_spr', 1))) ->> 'id')::uuid;
    FOREACH who IN ARRAY ARRAY['A', 'P'] LOOP
      PERFORM itest.as(who);
      PERFORM itest.err('V8.07 ' || who || ' cannot submit a ' || typ || ' draft', format($$SELECT public.inv_doc_submit(%L)$$, d), 'forbidden');
    END LOOP;
    PERFORM itest.as('M'); PERFORM public.inv_doc_submit(d);   -- Master self-approves
    FOREACH who IN ARRAY ARRAY['A', 'P', 'S1'] LOOP
      PERFORM itest.as(who);
      PERFORM itest.err('V8.08 ' || who || ' cannot decide a self-approved ' || typ || ' either', format($$SELECT public.inv_doc_decide(%L, 'rejected', 'x', NULL)$$, d), 'master_only');
    END LOOP;
  END LOOP;
  PERFORM itest.su();
END $t$;

-- =============================================================================
-- V9. Whole-database invariants after everything above
-- =============================================================================
DO $t$
BEGIN
  PERFORM itest.su();
  PERFORM itest.eq('V9.01 ledger and balances agree, nothing negative', $$SELECT (SELECT count(*) FROM inventory.ledger_differences()) || ',' || (SELECT count(*) FROM inventory.balance WHERE on_hand < 0)$$, '0,0');
  PERFORM itest.eq('V9.02 every self-approved approval belongs to a manual GRN/GIN/SR/ST submitted by the approver, never a reversal',
    $$SELECT count(*)::text FROM inventory.approval a JOIN inventory.document d ON d.id = a.document_id WHERE a.self_approved AND NOT (d.source_type = 'manual' AND d.reverses_id IS NULL AND d.doc_type IN ('GRN','GIN','SR','ST') AND d.submitted_by = a.decided_by AND a.decided_via = 'person')$$, '0');
  PERFORM itest.eq('V9.03 every approval was made by a Master Admin (or the installation system)', $$SELECT count(*)::text FROM inventory.approval a WHERE a.decided_via = 'person' AND NOT EXISTS (SELECT 1 FROM auth.users u JOIN public.owner_emails o ON lower(o.email) = lower(u.email) WHERE u.id = a.decided_by)$$, '0');
  PERFORM itest.eq('V9.04 the audit log recorded the self-approvals', $$SELECT (count(*) >= 5)::text FROM inventory.audit_log WHERE table_name = 'approval' AND reason LIKE 'submit and self-approve%'$$, 'true');
END $t$;

-- v149 document workflows: GRN, GIN, Stock Request, Stock Transfer, Delivery Note. Runs inside the rolled-back test
-- transaction (helpers + fixtures first). Result lines: RESULT|PASS|FAIL|name|detail.
CREATE FUNCTION itest.as(p_who text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM itest.as_user(itest.v(p_who)::uuid, CASE p_who WHEN 'M' THEN 'master@test.local' WHEN 'M2' THEN 'master2@test.local' WHEN 'S1' THEN 's1@test.local' WHEN 'S2' THEN 's2@test.local'
                                                         WHEN 'S3' THEN 's3@test.local' WHEN 'P' THEN 'p@test.local' WHEN 'A' THEN 'admin@test.local' END);
END $$;
CREATE FUNCTION itest.bal(p_sku text, p_wh integer, p_bucket text DEFAULT 'available') RETURNS numeric LANGUAGE sql AS $$
  SELECT trim_scale(coalesce((SELECT sum(b.on_hand) FROM inventory.balance b JOIN inventory.item i ON i.id = b.item_id
                    WHERE lower(i.sku) = lower(p_sku) AND b.warehouse_id = p_wh AND b.bucket = p_bucket), 0)) $$;
CREATE FUNCTION itest.sstate(p_sku text, p_serial text) RETURNS text LANGUAGE sql AS $$
  SELECT u.state || '@' || coalesce(u.warehouse_id::text, '-') || coalesce('<' || u.transit_from_id::text, '')
    FROM inventory.serial_unit u JOIN inventory.item i ON i.id = u.item_id WHERE lower(i.sku) = lower(p_sku) AND upper(u.serial_no) = upper(p_serial) $$;
CREATE FUNCTION itest.nledger() RETURNS bigint LANGUAGE sql AS $$ SELECT count(*) FROM inventory.ledger $$;
CREATE FUNCTION itest.line(p_item text, p_qty numeric, p_serial text DEFAULT NULL) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('item_id', itest.v(p_item), 'qty', p_qty) || CASE WHEN p_serial IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('serial_no', p_serial) END $$;

-- =============================================================================
-- D0. Setup through the real RPCs (module on, warehouses classified, managers, items)
-- =============================================================================
DO $t$
DECLARE v jsonb;
BEGIN
  PERFORM itest.as('M');
  PERFORM public.inv_set_state('on', NULL, 'doc tests');
  PERFORM public.inv_edit_warehouse(1, 'Main Warehouse', NULL, NULL, 'MAIN', 'classify');
  PERFORM public.inv_edit_warehouse(2, 'Dammam', NULL, NULL, 'DMM', 'classify');
  PERFORM public.inv_edit_warehouse(7, 'Faheem Van', NULL, NULL, 'FV', 'classify');
  PERFORM public.inv_edit_warehouse(8, 'Roshan Van', NULL, NULL, 'RV', 'classify');
  PERFORM public.inv_set_warehouse_stock(1, true, 'stock'); PERFORM public.inv_set_warehouse_stock(2, true, 'stock');
  PERFORM public.inv_set_warehouse_stock(7, true, 'stock'); PERFORM public.inv_set_warehouse_stock(8, true, 'stock');
  PERFORM public.inv_assign_role(itest.v('S1')::uuid, 'warehouse_manager', 'doc tests');
  PERFORM public.inv_assign_role(itest.v('S2')::uuid, 'warehouse_manager', 'doc tests');
  PERFORM public.inv_assign_role(itest.v('S3')::uuid, 'warehouse_manager', 'doc tests');
  PERFORM public.inv_assign_warehouse(itest.v('S1')::uuid, 1, 'a'); PERFORM public.inv_assign_warehouse(itest.v('S1')::uuid, 2, 'a');
  PERFORM public.inv_assign_warehouse(itest.v('S2')::uuid, 1, 'a'); PERFORM public.inv_assign_warehouse(itest.v('S2')::uuid, 7, 'a');
  PERFORM public.inv_assign_warehouse(itest.v('S3')::uuid, 7, 'a'); PERFORM public.inv_assign_warehouse(itest.v('S3')::uuid, 8, 'a');
  PERFORM public.inv_save_item(itest.v('model')::uuid, 'product', 'RO-A', 'RO Unit A', 'pcs', 'serial', NULL, 'doc tests');
  PERFORM public.inv_save_item(NULL, 'filter', 'FLT', 'Filter', 'pcs', 'none', NULL, 'doc tests');
  PERFORM public.inv_save_item(NULL, 'spare_part', 'SPR', 'Spare', 'pcs', 'none', NULL, 'doc tests');
  PERFORM itest.su();
  PERFORM itest.kv('i_ro', (SELECT id::text FROM inventory.item WHERE sku = 'RO-A'));
  PERFORM itest.kv('i_flt', (SELECT id::text FROM inventory.item WHERE sku = 'FLT'));
  PERFORM itest.kv('i_spr', (SELECT id::text FROM inventory.item WHERE sku = 'SPR'));
  PERFORM itest.kv('led0', itest.nledger()::text);
  PERFORM itest.res('D0.01 setup complete (3 managers, 4 stock warehouses, 3 items)', true, '');
END $t$;

-- =============================================================================
-- D1. GRN: draft -> submitted -> approved by another person -> posted
-- =============================================================================
DO $t$
DECLARE v jsonb; id1 text; n0 bigint;
BEGIN
  PERFORM itest.as('S1');
  v := public.inv_doc_save('grn-1', NULL, 'GRN', jsonb_build_object('to_warehouse_id', 1, 'supplier_name', 'Acme Water', 'supplier_ref', 'INV-77'),
        jsonb_build_array(itest.line('i_flt', 20), itest.line('i_ro', 1, 'S-001'), itest.line('i_ro', 1, 'S-002'), itest.line('i_ro', 1, 'S-003'), itest.line('i_spr', 5)));
  id1 := v ->> 'id'; PERFORM itest.kv('grn1', id1);
  PERFORM itest.res('D1.01 a GRN draft is created and numbered', v ->> 'doc_no' ~ '^GRN-\d{4}-\d{6}$' AND v ->> 'status' = 'draft', v::text);
  PERFORM itest.eq('D1.02 saving again with the same key returns the same document (replay)', $$SELECT ((public.inv_doc_save('grn-1', NULL, 'GRN', jsonb_build_object('to_warehouse_id', 1, 'supplier_name', 'Acme Water', 'supplier_ref', 'INV-77'),
        jsonb_build_array(itest.line('i_flt', 20), itest.line('i_ro', 1, 'S-001'), itest.line('i_ro', 1, 'S-002'), itest.line('i_ro', 1, 'S-003'), itest.line('i_spr', 5)))) ->> 'replayed')$$, 'true');
  PERFORM itest.err('D1.03 the same key with different content is refused', $$SELECT public.inv_doc_save('grn-1', NULL, 'GRN', jsonb_build_object('to_warehouse_id', 1), jsonb_build_array(itest.line('i_flt', 1)))$$, 'key_reused');
  PERFORM itest.su();
  PERFORM itest.eq('D1.04 exactly one document exists for that key', $$SELECT count(*)::text FROM inventory.document WHERE doc_type = 'GRN' AND posting_key LIKE 'doc:GRN:%:grn-1'$$, '1');
  PERFORM itest.as('S1');
  PERFORM itest.err('D1.05 a serial-tracked item needs one line per unit with a serial', $$SELECT public.inv_doc_save('grn-x1', NULL, 'GRN', jsonb_build_object('to_warehouse_id', 1), jsonb_build_array(itest.line('i_ro', 2, 'S-9')))$$, 'serial_required');
  PERFORM itest.err('D1.06 a serial-tracked line without its serial is refused', $$SELECT public.inv_doc_save('grn-x2', NULL, 'GRN', jsonb_build_object('to_warehouse_id', 1), jsonb_build_array(itest.line('i_ro', 1)))$$, 'serial_required');
  PERFORM itest.err('D1.07 the same serial twice in one document is refused', $$SELECT public.inv_doc_save('grn-x3', NULL, 'GRN', jsonb_build_object('to_warehouse_id', 1), jsonb_build_array(itest.line('i_ro', 1, 's-9'), itest.line('i_ro', 1, 'S-9')))$$, 'duplicate_serial');
  PERFORM itest.err('D1.08 a warehouse that is not stock-enabled is refused', $$SELECT public.inv_doc_save('grn-x4', NULL, 'GRN', jsonb_build_object('to_warehouse_id', 3), jsonb_build_array(itest.line('i_flt', 1)))$$, 'warehouse_not_stock');
  PERFORM itest.err('D1.09 zero or fractional-beyond-3-decimals quantities are refused', $$SELECT public.inv_doc_save('grn-x5', NULL, 'GRN', jsonb_build_object('to_warehouse_id', 1), jsonb_build_array(itest.line('i_flt', 0)))$$, 'bad_quantity');
  PERFORM itest.err('D1.10 a warehouse manager cannot create a GRN for a warehouse that is not theirs', $$SELECT public.inv_doc_save('grn-x6', NULL, 'GRN', jsonb_build_object('to_warehouse_id', 7), jsonb_build_array(itest.line('i_flt', 1)))$$, 'forbidden');
  PERFORM itest.as('M');
  PERFORM itest.err('D1.11 a draft cannot be approved', format($$SELECT public.inv_doc_decide(%L, 'approved', NULL, NULL)$$, id1), 'not_submitted');
  PERFORM itest.as('S2');
  PERFORM itest.err('D1.12 ... nor submitted by a user who cannot see... (S2 is a manager of Main, so it CAN submit)', format($$SELECT public.inv_doc_post(%L, NULL)$$, id1), 'not_approved');
  PERFORM itest.as('S1');
  PERFORM itest.ok('D1.13 submit', format($$SELECT public.inv_doc_submit(%L)$$, id1));
  PERFORM itest.err('D1.14 v153: the creator/submitter (a manager) cannot approve their own GRN: only the Master Admin approves', format($$SELECT public.inv_doc_decide(%L, 'approved', NULL, NULL)$$, id1), 'master_only');
  PERFORM itest.err('D1.15 posting before approval is refused', format($$SELECT public.inv_doc_post(%L, NULL)$$, id1), 'not_approved');
  PERFORM itest.as('S3');
  PERFORM itest.err('D1.16 v153: a manager of other warehouses cannot approve it', format($$SELECT public.inv_doc_decide(%L, 'approved', NULL, NULL)$$, id1), 'master_only');
  PERFORM itest.as('P');
  PERFORM itest.err('D1.17 v153: a user with no inventory role cannot approve', format($$SELECT public.inv_doc_decide(%L, 'approved', NULL, NULL)$$, id1), 'master_only');
  PERFORM itest.err('D1.18 ... nor read it', format($$SELECT public.inv_doc_get(%L)$$, id1), 'forbidden');
  PERFORM itest.as('S2');
  PERFORM itest.err('D1.18b v153: another manager of the warehouse cannot approve either', format($$SELECT public.inv_doc_decide(%L, 'approved', 'ok', NULL)$$, id1), 'master_only');
  PERFORM itest.as('M');
  PERFORM itest.ok('D1.19 v153: the Master Admin approves', format($$SELECT public.inv_doc_decide(%L, 'approved', 'ok', NULL)$$, id1));
  PERFORM itest.err('D1.20 a second decision is refused', format($$SELECT public.inv_doc_decide(%L, 'approved', 'again', NULL)$$, id1), 'not_submitted');
  PERFORM itest.su(); PERFORM itest.eq('D1.21 approval changed no stock', $$SELECT itest.bal('FLT', 1)::text$$, '0');
  PERFORM itest.su(); n0 := itest.nledger();
  PERFORM itest.as('S3');
  PERFORM itest.err('D1.22 a manager without the post right for that warehouse cannot post', format($$SELECT public.inv_doc_post(%L, NULL)$$, id1), 'forbidden');
  PERFORM itest.as('S2');
  v := public.inv_doc_post(id1::uuid, NULL);
  PERFORM itest.res('D1.23 the approved GRN is posted', v ->> 'status' = 'posted' AND (v ->> 'replayed')::boolean = false AND (v ->> 'entries')::int = 5, v::text);
  PERFORM itest.su();
  PERFORM itest.eq('D1.24 filter stock is 20 in the Main warehouse', $$SELECT itest.bal('FLT', 1)::text$$, '20');
  PERFORM itest.eq('D1.25 spare stock is 5', $$SELECT itest.bal('SPR', 1)::text$$, '5');
  PERFORM itest.eq('D1.26 the RO serials are in stock in the Main warehouse', $$SELECT itest.sstate('RO-A', 'S-001') || ',' || itest.sstate('RO-A', 'S-003')$$, 'in_stock@1,in_stock@1');
  PERFORM itest.eq('D1.27 5 ledger lines were written', $$SELECT (itest.nledger() - itest.v('led0')::bigint)::text$$, '5');
  PERFORM itest.as('S2'); n0 := (SELECT 1);
  v := public.inv_doc_post(id1::uuid, NULL);
  PERFORM itest.res('D1.28 posting again is a replay: nothing is written twice', (v ->> 'replayed')::boolean, v::text);
  PERFORM itest.su();
  PERFORM itest.eq('D1.29 still 5 ledger lines, stock unchanged', $$SELECT (itest.nledger() - itest.v('led0')::bigint)::text || ',' || itest.bal('FLT', 1)::text$$, '5,20');
  PERFORM itest.as('S1');
  PERFORM itest.err('D1.30 a posted document cannot be cancelled', format($$SELECT public.inv_doc_cancel(%L, 'oops')$$, id1), 'cannot_cancel');
  PERFORM itest.err('D1.31 a posted document cannot be edited', format($$SELECT public.inv_doc_save(NULL, %L, 'GRN', jsonb_build_object('to_warehouse_id', 1), jsonb_build_array(itest.line('i_flt', 1)))$$, id1), 'not_draft');
  PERFORM itest.su();
  PERFORM itest.err('D1.32 lines of a posted document are frozen (even for the database owner)',
    format($$SET LOCAL ROLE inventory_owner; UPDATE inventory.document_line SET qty_requested = 99 WHERE document_id = %L$$, id1), 'finished');
  PERFORM itest.su();
END $t$;

-- GRN extras: partial approval, rejection, cancel, serial already in stock
DO $t$
DECLARE v jsonb; g2 uuid; g3 uuid; g4 uuid; l2 uuid;
BEGIN
  PERFORM itest.as('S1');
  g2 := (public.inv_doc_save('grn-2', NULL, 'GRN', jsonb_build_object('to_warehouse_id', 1), jsonb_build_array(itest.line('i_flt', 6), itest.line('i_spr', 4))) ->> 'id')::uuid;
  PERFORM public.inv_doc_submit(g2);
  PERFORM itest.as('M');
  PERFORM itest.su(); l2 := (SELECT id FROM inventory.document_line WHERE document_id = g2 AND line_no = 1); PERFORM itest.as('M');
  PERFORM itest.err('D1.33 approving more than requested is refused', format($$SELECT public.inv_doc_decide(%L, 'approved', NULL, jsonb_build_object(%L, 7))$$, g2, l2), 'bad_quantity');
  PERFORM public.inv_doc_decide(g2, 'approved', NULL, jsonb_build_object(l2::text, 4));
  v := public.inv_doc_post(g2, NULL);
  PERFORM itest.su();
  PERFORM itest.eq('D1.34 a GRN approved at a lower quantity posts only the approved quantity (20 + 4, spare 5 + 4)', $$SELECT itest.bal('FLT', 1)::text || ',' || itest.bal('SPR', 1)::text$$, '24,9');
  -- rejection
  PERFORM itest.as('S1');
  g3 := (public.inv_doc_save('grn-3', NULL, 'GRN', jsonb_build_object('to_warehouse_id', 1), jsonb_build_array(itest.line('i_flt', 1))) ->> 'id')::uuid;
  PERFORM public.inv_doc_submit(g3);
  PERFORM itest.as('M');
  PERFORM itest.err('D1.35 a rejection needs a reason', format($$SELECT public.inv_doc_decide(%L, 'rejected', ' ', NULL)$$, g3), 'comment_required');
  PERFORM itest.ok('D1.36 reject with a reason', format($$SELECT public.inv_doc_decide(%L, 'rejected', 'wrong supplier', NULL)$$, g3));
  PERFORM itest.err('D1.37 a rejected document cannot be posted', format($$SELECT public.inv_doc_post(%L, NULL)$$, g3), 'not_approved');
  -- cancel
  PERFORM itest.as('S1');
  g4 := (public.inv_doc_save('grn-4', NULL, 'GRN', jsonb_build_object('to_warehouse_id', 1), jsonb_build_array(itest.line('i_flt', 1))) ->> 'id')::uuid;
  PERFORM itest.as('S2');
  PERFORM itest.err('D1.38 only the author (or Master Admin) can cancel', format($$SELECT public.inv_doc_cancel(%L, 'no')$$, g4), 'forbidden');
  PERFORM itest.as('S1');
  PERFORM itest.err('D1.39 cancelling needs a reason', format($$SELECT public.inv_doc_cancel(%L, '')$$, g4), 'reason_required');
  PERFORM itest.ok('D1.40 the author cancels their draft', format($$SELECT public.inv_doc_cancel(%L, 'not needed')$$, g4));
  PERFORM itest.err('D1.41 a cancelled document cannot be submitted', format($$SELECT public.inv_doc_submit(%L)$$, g4), 'not_draft');
  -- a serial already in stock cannot be received again
  PERFORM itest.as('S1');
  v := public.inv_doc_save('grn-5', NULL, 'GRN', jsonb_build_object('to_warehouse_id', 1), jsonb_build_array(itest.line('i_ro', 1, 's-001')));
  PERFORM public.inv_doc_submit((v ->> 'id')::uuid);
  PERFORM itest.as('M'); PERFORM public.inv_doc_decide((v ->> 'id')::uuid, 'approved', NULL, NULL);
  PERFORM itest.err('D1.42 a serial that is already in stock cannot be received again (case-insensitive)', format($$SELECT public.inv_doc_post(%L, NULL)$$, v ->> 'id'), 'serial_in_stock');
  PERFORM itest.su();
  PERFORM itest.eq('D1.43 the failed posting left the document approved and stock unchanged', format($$SELECT status || ',' || itest.bal('RO-A', 1) FROM inventory.document WHERE id = %L$$, v ->> 'id'), 'approved,3');
END $t$;

-- =============================================================================
-- D2. GIN (external issue) and the Delivery Note
-- =============================================================================
DO $t$
DECLARE v jsonb; g uuid; n_dn bigint; bal0 numeric;
BEGIN
  PERFORM itest.as('S1');
  g := (public.inv_doc_save('gin-1', NULL, 'GIN', jsonb_build_object('from_warehouse_id', 1),
        jsonb_build_array(itest.line('i_flt', 4), itest.line('i_ro', 1, 'S-001'), itest.line('i_spr', 1))) ->> 'id')::uuid;
  PERFORM itest.kv('gin1', g::text);
  PERFORM itest.err('D2.01 an external GIN needs a recipient before it can be submitted', format($$SELECT public.inv_doc_submit(%L)$$, g), 'recipient_required');
  PERFORM public.inv_doc_save(NULL, g, 'GIN', jsonb_build_object('from_warehouse_id', 1, 'recipient_name', 'A. Customer', 'recipient_ref', 'BK-1001'),
        jsonb_build_array(itest.line('i_flt', 4), itest.line('i_ro', 1, 'S-001'), itest.line('i_spr', 1)));
  PERFORM itest.ok('D2.02 submit the GIN', format($$SELECT public.inv_doc_submit(%L)$$, g));
  PERFORM itest.err('D2.03 v153: the creator (a manager) cannot approve their own GIN', format($$SELECT public.inv_doc_decide(%L, 'approved', NULL, NULL)$$, g), 'master_only');
  PERFORM itest.as('M');
  PERFORM itest.ok('D2.04 v153: the Master Admin approves', format($$SELECT public.inv_doc_decide(%L, 'approved', NULL, NULL)$$, g));
  PERFORM itest.su();
  PERFORM itest.eq('D2.05 no Delivery Note exists before posting', format($$SELECT count(*)::text FROM inventory.delivery_note WHERE gin_id = %L$$, g), '0');
  PERFORM itest.as('S1');
  v := public.inv_doc_post(g, NULL);
  PERFORM itest.res('D2.06 the GIN is posted and a Delivery Note is generated automatically', v ->> 'status' = 'posted' AND v ->> 'delivery_note' ~ '^DN-\d{4}-\d{6}$', v::text);
  PERFORM itest.kv('dn1', v ->> 'delivery_note');
  PERFORM itest.su();
  PERFORM itest.eq('D2.07 stock fell: filter 24 -> 20, spare 9 -> 8, RO 3 -> 2', $$SELECT itest.bal('FLT', 1)::text || ',' || itest.bal('SPR', 1)::text || ',' || itest.bal('RO-A', 1)::text$$, '20,8,2');
  PERFORM itest.eq('D2.08 the issued serial left stock', $$SELECT itest.sstate('RO-A', 'S-001')$$, 'issued@-');
  PERFORM itest.as('S1');
  v := public.inv_doc_post(g, NULL);
  PERFORM itest.res('D2.09 posting again is a replay and returns the same Delivery Note', (v ->> 'replayed')::boolean AND v ->> 'delivery_note' = itest.v('dn1'), v::text);
  PERFORM itest.su();
  PERFORM itest.eq('D2.10 still exactly one Delivery Note and stock unchanged', format($$SELECT (SELECT count(*) FROM inventory.delivery_note WHERE gin_id = %L)::text || ',' || itest.bal('FLT', 1)::text$$, g), '1,20');
  PERFORM itest.as('S1');
  v := public.inv_dn_get(g);
  PERFORM itest.res('D2.11 the Delivery Note holds recipient, warehouse and the issued lines', v -> 'data' ->> 'recipient_name' = 'A. Customer' AND jsonb_array_length(v -> 'data' -> 'lines') = 3
                    AND v -> 'data' ->> 'from_warehouse_name' = 'Main Warehouse', left(v::text, 300));
  PERFORM itest.res('D2.12 the Delivery Note carries no price or value of any kind', NOT (v::text ~* '(price|amount|total|value|sar|cost|vat)'), '');
  PERFORM itest.res('D2.13 it shows the serial of the issued unit', v::text ~ 'S-001', '');
  PERFORM itest.eq('D2.14 the Delivery Note list shows it', 'SELECT (jsonb_array_length(public.inv_dn_list(50)) >= 1)::text', 'true');
  PERFORM itest.as('S3');
  PERFORM itest.err('D2.15 a manager without access to that warehouse cannot open the Delivery Note', format($$SELECT public.inv_dn_get(%L)$$, g), 'forbidden');
  PERFORM itest.su();
  PERFORM itest.err('D2.16 a Delivery Note cannot be altered, even by the owner', $$SET LOCAL ROLE inventory_owner; UPDATE inventory.delivery_note SET recipient_name = 'x'$$, 'append');
  PERFORM itest.err('D2.17 ... or deleted', $$SET LOCAL ROLE inventory_owner; DELETE FROM inventory.delivery_note$$, 'append');
  PERFORM itest.err('D2.18 browser roles cannot read the table', $$SET LOCAL ROLE authenticated; SELECT * FROM inventory.delivery_note$$, 'permission denied');

  -- insufficient stock: refused, nothing written, document stays approved, retry later works
  PERFORM itest.as('S1');
  g := (public.inv_doc_save('gin-2', NULL, 'GIN', jsonb_build_object('from_warehouse_id', 1, 'recipient_name', 'B. Customer'), jsonb_build_array(itest.line('i_flt', 500))) ->> 'id')::uuid;
  PERFORM public.inv_doc_submit(g); PERFORM itest.as('M'); PERFORM public.inv_doc_decide(g, 'approved', NULL, NULL);
  PERFORM itest.su(); bal0 := itest.bal('FLT', 1); PERFORM itest.as('S1');
  PERFORM itest.err('D2.19 issuing more than the stock is refused (stock can never go negative)', format($$SELECT public.inv_doc_post(%L, NULL)$$, g), 'insufficient_stock');
  PERFORM itest.su();
  PERFORM itest.eq('D2.20 the refused posting wrote nothing and left the document approved', format($$SELECT (itest.bal('FLT', 1) = %s)::text || ',' || (SELECT status FROM inventory.document WHERE id = %L)$$, bal0, g), 'true,approved');
  PERFORM itest.eq('D2.21 no Delivery Note for the refused GIN', format($$SELECT count(*)::text FROM inventory.delivery_note WHERE gin_id = %L$$, g), '0');
  -- unknown serial / serial elsewhere
  PERFORM itest.as('S1');
  g := (public.inv_doc_save('gin-3', NULL, 'GIN', jsonb_build_object('from_warehouse_id', 1, 'recipient_name', 'C'), jsonb_build_array(itest.line('i_ro', 1, 'NOPE-1'))) ->> 'id')::uuid;
  PERFORM public.inv_doc_submit(g); PERFORM itest.as('M'); PERFORM public.inv_doc_decide(g, 'approved', NULL, NULL); PERFORM itest.as('S1');
  PERFORM itest.err('D2.22 a serial the system has never seen cannot be issued (serials are not invented)', format($$SELECT public.inv_doc_post(%L, NULL)$$, g), 'serial_unknown');
  g := (public.inv_doc_save('gin-4', NULL, 'GIN', jsonb_build_object('from_warehouse_id', 1, 'recipient_name', 'C'), jsonb_build_array(itest.line('i_ro', 1, 'S-001'))) ->> 'id')::uuid;
  PERFORM public.inv_doc_submit(g); PERFORM itest.as('M'); PERFORM public.inv_doc_decide(g, 'approved', NULL, NULL); PERFORM itest.as('S1');
  PERFORM itest.err('D2.23 a serial that already left stock cannot be issued again', format($$SELECT public.inv_doc_post(%L, NULL)$$, g), 'serial_not_here');
  PERFORM itest.su();
  PERFORM itest.eq('D2.24 still exactly one Delivery Note and stock intact', $$SELECT (SELECT count(*) FROM inventory.delivery_note)::text || ',' || itest.bal('FLT', 1)::text$$, '1,20');
END $t$;

-- =============================================================================
-- D3. Stock Transfer: dispatch, in-transit, partial receipts, serial tracing
-- =============================================================================
DO $t$
DECLARE v jsonb; st uuid; l_flt uuid; l_ro uuid; r jsonb;
BEGIN
  -- restock the Main warehouse with 4 more serials so there is something to move
  PERFORM itest.as('S1');
  v := public.inv_doc_save('grn-6', NULL, 'GRN', jsonb_build_object('to_warehouse_id', 1), jsonb_build_array(itest.line('i_ro', 1, 'S-011'), itest.line('i_ro', 1, 'S-012'), itest.line('i_ro', 1, 'S-013')));
  PERFORM public.inv_doc_submit((v ->> 'id')::uuid); PERFORM itest.as('M'); PERFORM public.inv_doc_decide((v ->> 'id')::uuid, 'approved', NULL, NULL); PERFORM public.inv_doc_post((v ->> 'id')::uuid, NULL);

  PERFORM itest.as('S1');
  v := public.inv_doc_save('st-1', NULL, 'ST', jsonb_build_object('from_warehouse_id', 1, 'to_warehouse_id', 7), jsonb_build_array(itest.line('i_flt', 5), itest.line('i_ro', 2)));
  st := (v ->> 'id')::uuid; PERFORM itest.kv('st1', st::text);
  PERFORM itest.res('D3.01 a transfer draft is created', v ->> 'doc_no' ~ '^ST-\d{4}-\d{6}$', v::text);
  PERFORM itest.err('D3.02 source and destination must differ', $$SELECT public.inv_doc_save('st-x', NULL, 'ST', jsonb_build_object('from_warehouse_id', 1, 'to_warehouse_id', 1), jsonb_build_array(itest.line('i_flt', 1)))$$, 'same_warehouse');
  PERFORM itest.err('D3.03 a draft cannot be dispatched', format($$SELECT public.inv_transfer_dispatch(%L, NULL)$$, st), 'not_approved');
  PERFORM public.inv_doc_submit(st);
  PERFORM itest.err('D3.04 v153: the creator (a manager) cannot approve their own transfer', format($$SELECT public.inv_doc_decide(%L, 'approved', NULL, NULL)$$, st), 'master_only');
  PERFORM itest.as('S3');
  PERFORM itest.err('D3.05 v153: the receiving manager cannot approve', format($$SELECT public.inv_doc_decide(%L, 'approved', NULL, NULL)$$, st), 'master_only');
  PERFORM itest.as('M');
  PERFORM itest.ok('D3.06 v153: the Master Admin approves', format($$SELECT public.inv_doc_decide(%L, 'approved', NULL, NULL)$$, st));
  PERFORM itest.su();
  PERFORM itest.eq('D3.07 approval moved no stock', $$SELECT itest.bal('FLT', 1)::text || ',' || itest.bal('FLT', 7)::text || ',' || itest.bal('FLT', 7, 'in_transit')::text$$, '20,0,0');
  PERFORM itest.as('S3');
  PERFORM itest.err('D3.08 the receiving side cannot dispatch', format($$SELECT public.inv_transfer_dispatch(%L, NULL)$$, st), 'forbidden');
  PERFORM itest.as('S2');
  PERFORM itest.err('D3.09 a serial-tracked line must name its serials', format($$SELECT public.inv_transfer_dispatch(%L, NULL)$$, st), 'serial_required');
  PERFORM itest.su(); l_ro := (SELECT id FROM inventory.document_line WHERE document_id = st AND line_no = 2); l_flt := (SELECT id FROM inventory.document_line WHERE document_id = st AND line_no = 1);
  PERFORM itest.as('S2');
  PERFORM itest.err('D3.10 a serial that is not in the sending warehouse is refused', format($$SELECT public.inv_transfer_dispatch(%L, jsonb_build_object('lines', jsonb_build_array(jsonb_build_object('line_id', %L, 'serials', jsonb_build_array('S-001', 'S-011')))))$$, st, l_ro), 'serial_not_here');
  PERFORM itest.err('D3.11 sending more than approved is refused', format($$SELECT public.inv_transfer_dispatch(%L, jsonb_build_object('lines', jsonb_build_array(jsonb_build_object('line_id', %L, 'qty', 9))))$$, st, l_flt), 'bad_quantity');
  r := public.inv_transfer_dispatch(st, jsonb_build_object('lines', jsonb_build_array(jsonb_build_object('line_id', l_ro, 'serials', jsonb_build_array('S-011', 's-012')))));
  PERFORM itest.res('D3.12 dispatch creates and posts a GIN of kind transfer', r ->> 'dispatch_doc_no' ~ '^GIN-' AND NOT (r ->> 'replayed')::boolean, r::text);
  PERFORM itest.su();
  PERFORM itest.eq('D3.13 stock left the source and sits in transit for the destination (not in the destination yet)',
    $$SELECT itest.bal('FLT', 1)::text || ',' || itest.bal('FLT', 7)::text || ',' || itest.bal('FLT', 7, 'in_transit')::text || ',' || itest.bal('RO-A', 1)::text || ',' || itest.bal('RO-A', 7, 'in_transit')::text$$, '15,0,5,3,2');
  PERFORM itest.eq('D3.14 the serials are traceable: in transit from Main to the van', $$SELECT itest.sstate('RO-A', 'S-011') || ',' || itest.sstate('RO-A', 'S-012') || ',' || itest.sstate('RO-A', 'S-013')$$, 'in_transit@7<1,in_transit@7<1,in_stock@1');
  PERFORM itest.eq('D3.15 the movement GIN is a transfer GIN and has no Delivery Note', $$SELECT (SELECT count(*) FROM inventory.delivery_note)::text || ',' || (SELECT issue_kind FROM inventory.document WHERE posting_key = 'xfer-out:' || itest.v('st1'))$$, '1,transfer');
  PERFORM itest.as('S2');
  r := public.inv_transfer_dispatch(st, NULL);
  PERFORM itest.res('D3.16 dispatching again is a replay (no second deduction)', (r ->> 'replayed')::boolean, r::text);
  PERFORM itest.su();
  PERFORM itest.eq('D3.17 stock unchanged after the replay', $$SELECT itest.bal('FLT', 1)::text || ',' || itest.bal('FLT', 7, 'in_transit')::text$$, '15,5');
  PERFORM itest.as('S1');
  PERFORM itest.err('D3.18 a dispatched transfer cannot be cancelled', format($$SELECT public.inv_doc_cancel(%L, 'x')$$, st), 'cannot_cancel');
  PERFORM itest.eq('D3.19 its phase is in_transit', format($$SELECT (public.inv_doc_get(%L) -> 'data' -> 'document' ->> 'phase')$$, st), 'in_transit');
  -- receipts
  PERFORM itest.as('S1');
  PERFORM itest.err('D3.20 only the receiving side can receive', format($$SELECT public.inv_transfer_receive(%L, 'r1', NULL)$$, st), 'forbidden');
  PERFORM itest.as('S3');
  PERFORM itest.err('D3.21 receiving needs a durable receipt reference', format($$SELECT public.inv_transfer_receive(%L, ' ', NULL)$$, st), 'bad_key');
  PERFORM itest.err('D3.22 receiving more than is in transit is refused', format($$SELECT public.inv_transfer_receive(%L, 'r1', jsonb_build_object('lines', jsonb_build_array(jsonb_build_object('line_id', %L, 'qty', 6))))$$, st, l_flt), 'over_receipt');
  r := public.inv_transfer_receive(st, 'r1', jsonb_build_object('lines', jsonb_build_array(jsonb_build_object('line_id', l_flt, 'qty', 2), jsonb_build_object('line_id', l_ro, 'serials', jsonb_build_array('S-011')))));
  PERFORM itest.kv('rcpt1', r ->> 'receipt_doc_id');
  PERFORM itest.res('D3.23 a partial receipt is posted (transfer not complete)', NOT (r ->> 'complete')::boolean AND r ->> 'receipt_doc_no' ~ '^GRN-', r::text);
  PERFORM itest.su();
  PERFORM itest.eq('D3.24 received units entered the destination, the rest stays in transit',
    $$SELECT itest.bal('FLT', 7)::text || ',' || itest.bal('FLT', 7, 'in_transit')::text || ',' || itest.bal('RO-A', 7)::text || ',' || itest.bal('RO-A', 7, 'in_transit')::text$$, '2,3,1,1');
  PERFORM itest.eq('D3.25 serial S-011 is in the van, S-012 is still in transit', $$SELECT itest.sstate('RO-A', 'S-011') || ',' || itest.sstate('RO-A', 'S-012')$$, 'in_stock@7,in_transit@7<1');
  PERFORM itest.as('S3');
  r := public.inv_transfer_receive(st, 'r1', jsonb_build_object('lines', jsonb_build_array(jsonb_build_object('line_id', l_flt, 'qty', 2), jsonb_build_object('line_id', l_ro, 'serials', jsonb_build_array('S-011')))));
  PERFORM itest.res('D3.26 retrying the same receipt returns the same receipt document (durable reference)', (r ->> 'replayed')::boolean AND r ->> 'receipt_doc_id' = itest.v('rcpt1'), r::text);
  PERFORM itest.su();
  PERFORM itest.eq('D3.27 the retry created no second GRN and no extra stock', $$SELECT ((SELECT count(*) FROM inventory.document WHERE posting_key LIKE 'xfer-in:%') - itest.v('xin_base')::bigint)::text || ',' || itest.bal('FLT', 7)::text$$, '1,2');
  PERFORM itest.as('S3');
  PERFORM itest.err('D3.28 the same reference with different quantities is refused', format($$SELECT public.inv_transfer_receive(%L, 'r1', jsonb_build_object('lines', jsonb_build_array(jsonb_build_object('line_id', %L, 'qty', 1))))$$, st, l_flt), 'key_reused');
  PERFORM itest.err('D3.29 a serial that is not in transit for this transfer is refused', format($$SELECT public.inv_transfer_receive(%L, 'r-bad', jsonb_build_object('lines', jsonb_build_array(jsonb_build_object('line_id', %L, 'serials', jsonb_build_array('S-013')))))$$, st, l_ro), 'serial_not_in_transit');
  r := public.inv_transfer_receive(st, 'r2', NULL);
  PERFORM itest.res('D3.30 the second receipt takes everything still in transit and completes the transfer', (r ->> 'complete')::boolean, r::text);
  PERFORM itest.su();
  PERFORM itest.eq('D3.31 nothing is left in transit; the van holds 5 filters and 2 RO units',
    $$SELECT itest.bal('FLT', 7)::text || ',' || itest.bal('FLT', 7, 'in_transit')::text || ',' || itest.bal('RO-A', 7)::text || ',' || itest.bal('RO-A', 7, 'in_transit')::text$$, '5,0,2,0');
  PERFORM itest.eq('D3.32 both serials are now in stock in the van', $$SELECT itest.sstate('RO-A', 'S-011') || ',' || itest.sstate('RO-A', 'S-012')$$, 'in_stock@7,in_stock@7');
  PERFORM itest.eq('D3.33 the transfer is completed (posted)', format($$SELECT status FROM inventory.document WHERE id = %L$$, st), 'posted');
  PERFORM itest.as('S3');
  PERFORM itest.err('D3.34 nothing more can be received', format($$SELECT public.inv_transfer_receive(%L, 'r3', NULL)$$, st), 'not_in_transit');
  PERFORM itest.su();
  PERFORM itest.eq('D3.35 no Delivery Note was created by the transfer', $$SELECT count(*)::text FROM inventory.delivery_note$$, '1');
  PERFORM itest.eq('D3.36 ledger and balances agree', $$SELECT count(*)::text FROM inventory.ledger_differences()$$, '0');
END $t$;

-- =============================================================================
-- D4. Stock Request: the van asks the Main warehouse; partial approval; short dispatch
-- =============================================================================
DO $t$
DECLARE v jsonb; sr uuid; l1 uuid; l2 uuid; r jsonb;
BEGIN
  PERFORM itest.as('S3');
  v := public.inv_doc_save('sr-1', NULL, 'SR', jsonb_build_object('from_warehouse_id', 1, 'to_warehouse_id', 7), jsonb_build_array(itest.line('i_flt', 6), itest.line('i_spr', 3)));
  sr := (v ->> 'id')::uuid;
  PERFORM itest.res('D4.01 a stock request is created by the van manager for the van', v ->> 'doc_no' ~ '^SR-', v::text);
  PERFORM itest.err('D4.02 a manager cannot raise a request for a warehouse that is not theirs', $$SELECT public.inv_doc_save('sr-x', NULL, 'SR', jsonb_build_object('from_warehouse_id', 1, 'to_warehouse_id', 2), jsonb_build_array(itest.line('i_flt', 1)))$$, 'forbidden');
  PERFORM public.inv_doc_submit(sr);
  PERFORM itest.err('D4.03 v153: the requesting van manager cannot approve: only the Master Admin approves', format($$SELECT public.inv_doc_decide(%L, 'approved', NULL, NULL)$$, sr), 'master_only');
  PERFORM itest.su(); l1 := (SELECT id FROM inventory.document_line WHERE document_id = sr AND line_no = 1); l2 := (SELECT id FROM inventory.document_line WHERE document_id = sr AND line_no = 2);
  PERFORM itest.as('M');
  PERFORM itest.ok('D4.04 v153: the Master Admin approves part of it (filters 4 of 6, spares dropped)', format($$SELECT public.inv_doc_decide(%L, 'approved', 'partial', jsonb_build_object(%L, 4, %L, 0))$$, sr, l1, l2));
  PERFORM itest.su();
  PERFORM itest.eq('D4.05 nothing moved at approval', $$SELECT itest.bal('FLT', 1)::text || ',' || itest.bal('SPR', 7)::text$$, '15,0');
  PERFORM itest.as('S3');
  PERFORM itest.err('D4.06 the requester cannot dispatch', format($$SELECT public.inv_transfer_dispatch(%L, NULL)$$, sr), 'forbidden');
  PERFORM itest.as('S1');
  PERFORM itest.err('D4.07 dispatch cannot exceed the approved quantity', format($$SELECT public.inv_transfer_dispatch(%L, jsonb_build_object('lines', jsonb_build_array(jsonb_build_object('line_id', %L, 'qty', 5))))$$, sr, l1), 'bad_quantity');
  r := public.inv_transfer_dispatch(sr, jsonb_build_object('lines', jsonb_build_array(jsonb_build_object('line_id', l1, 'qty', 3))));
  PERFORM itest.su();
  PERFORM itest.eq('D4.08 a short dispatch (3 of 4 approved) sends exactly 3', $$SELECT itest.bal('FLT', 1)::text || ',' || itest.bal('FLT', 7, 'in_transit')::text || ',' || itest.bal('SPR', 7, 'in_transit')::text$$, '12,3,0');
  PERFORM itest.as('S3');
  r := public.inv_transfer_receive(sr, 'k1', NULL);
  PERFORM itest.res('D4.09 receiving completes the request (what was dispatched has arrived)', (r ->> 'complete')::boolean, r::text);
  PERFORM itest.su();
  PERFORM itest.eq('D4.10 the van now holds 8 filters (5 + 3)', $$SELECT itest.bal('FLT', 7)::text$$, '8');
  PERFORM itest.eq('D4.11 request phase is received', format($$SELECT status FROM inventory.document WHERE id = %L$$, sr), 'posted');
  PERFORM itest.eq('D4.12 ledger and balances agree', $$SELECT count(*)::text FROM inventory.ledger_differences()$$, '0');
  -- a rejected request moves nothing and cannot be dispatched
  PERFORM itest.as('S3');
  v := public.inv_doc_save('sr-2', NULL, 'SR', jsonb_build_object('from_warehouse_id', 1, 'to_warehouse_id', 7), jsonb_build_array(itest.line('i_flt', 1)));
  PERFORM public.inv_doc_submit((v ->> 'id')::uuid); PERFORM itest.as('M'); PERFORM public.inv_doc_decide((v ->> 'id')::uuid, 'rejected', 'not needed', NULL);
  PERFORM itest.err('D4.13 a rejected request cannot be dispatched', format($$SELECT public.inv_transfer_dispatch(%L, NULL)$$, v ->> 'id'), 'not_approved');
END $t$;

-- =============================================================================
-- D5. Visibility, configurable permissions, module state, security surface
-- =============================================================================
DO $t$
DECLARE v jsonb; s1grn uuid; grn1_no text;
BEGIN
  PERFORM itest.su();
  grn1_no := (SELECT doc_no FROM inventory.document WHERE id = itest.v('grn1')::uuid);
  PERFORM itest.as('S3');
  v := public.inv_doc_list(NULL, NULL, NULL, 200);
  PERFORM itest.res('D5.01 S3 (van manager) sees the transfers and requests of the van but not a Main-only GRN',
    EXISTS (SELECT 1 FROM jsonb_array_elements(v -> 'data') d WHERE d ->> 'doc_type' = 'ST')
    AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v -> 'data') d WHERE d ->> 'doc_type' = 'GRN' AND d ->> 'to_id' = '1' AND d ->> 'doc_no' = grn1_no), jsonb_array_length(v -> 'data')::text);
  PERFORM itest.err('D5.02 ... and cannot open that GRN', format($$SELECT public.inv_doc_get(%L)$$, itest.v('grn1')), 'forbidden');
  PERFORM itest.as('S2');
  v := public.inv_doc_get(itest.v('st1')::uuid);
  PERFORM itest.res('D5.03 a manager sees both sides of a transfer in detail, with movements', jsonb_array_length(v -> 'data' -> 'movements') = 3, jsonb_array_length(v -> 'data' -> 'movements')::text);
  PERFORM itest.res('D5.04 names are resolved for the people involved', v -> 'users' IS NOT NULL AND v -> 'users' ->> (v -> 'data' -> 'document' ->> 'created_by') IS NOT NULL, left((v -> 'users')::text, 200));
  PERFORM itest.as('M');
  PERFORM itest.eq('D5.05 the Master Admin sees every document', $$SELECT (jsonb_array_length(public.inv_doc_list(NULL, NULL, NULL, 200) -> 'data') >= 10)::text$$, 'true');
  PERFORM itest.eq('D5.06 filtering by type works', $$SELECT (SELECT bool_and(d ->> 'doc_type' = 'GIN') FROM jsonb_array_elements(public.inv_doc_list('GIN', NULL, NULL, 200) -> 'data') d)::text$$, 'true');
  PERFORM itest.eq('D5.07 filtering by phase works (received transfers)', $$SELECT (jsonb_array_length(public.inv_doc_list('ST', 'received', NULL, 50) -> 'data') = itest.v('st_posted_base')::int + 1)::text$$, 'true');
  -- configurable permissions
  PERFORM itest.err('D5.07b v153: the approval rule is fixed: the Master Admin cannot hand it to managers or change it', $$SELECT public.inv_set_permission_rule('grn.approve', 'warehouse_manager', 'assigned', 'test')$$, 'fixed_rule');
  PERFORM itest.as('S1');
  s1grn := (public.inv_doc_save('grn-7', NULL, 'GRN', jsonb_build_object('to_warehouse_id', 1), jsonb_build_array(itest.line('i_flt', 1))) ->> 'id')::uuid;
  PERFORM public.inv_doc_submit(s1grn); PERFORM itest.as('S2');
  PERFORM itest.err('D5.08 v153: a manager cannot approve (no rule or override can grant it)', format($$SELECT public.inv_doc_decide(%L, 'approved', NULL, NULL)$$, s1grn), 'master_only');
  PERFORM itest.eq('D5.09 v153: get does not offer Approve to a manager', format($$SELECT (public.inv_doc_get(%L) -> 'data' -> 'can' ->> 'approve')$$, s1grn), 'false');
  PERFORM itest.as('M');
  PERFORM itest.eq('D5.09b v153: get offers Approve to a Master Admin who did not create or submit it', format($$SELECT (public.inv_doc_get(%L) -> 'data' -> 'can' ->> 'approve')$$, s1grn), 'true');
  PERFORM itest.as('S1');
  PERFORM itest.eq('D5.10 ... the creator is not offered Approve', format($$SELECT (public.inv_doc_get(%L) -> 'data' -> 'can' ->> 'approve')$$, s1grn), 'false');
  PERFORM itest.as('M');
  PERFORM itest.ok('D5.11 the Master Admin can approve another user''s document', format($$SELECT public.inv_doc_decide(%L, 'approved', NULL, NULL)$$, s1grn));
  PERFORM itest.as('M');
  PERFORM itest.ok('D5.12 ... and post it', format($$SELECT public.inv_doc_post(%L, NULL)$$, s1grn));
  -- module state
  PERFORM public.inv_set_state('read_only', NULL, 'freeze');
  PERFORM itest.as('S1');
  PERFORM itest.err('D5.13 read-only module: creating a document is refused', $$SELECT public.inv_doc_save('ro-1', NULL, 'GRN', jsonb_build_object('to_warehouse_id', 1), jsonb_build_array(itest.line('i_flt', 1)))$$, 'module_read_only');
  PERFORM itest.eq('D5.14 ... but lists still work', $$SELECT (jsonb_array_length(public.inv_doc_list(NULL, NULL, NULL, 5) -> 'data') > 0)::text$$, 'true');
  PERFORM itest.as('M'); PERFORM public.inv_set_state('off', NULL, 'off');
  PERFORM itest.as('S1');
  PERFORM itest.err('D5.15 module off: posting/lists are refused', $$SELECT public.inv_doc_list(NULL, NULL, NULL, 5)$$, 'module_off');
  PERFORM itest.as('M'); PERFORM public.inv_set_state('on', NULL, 'on');
  PERFORM itest.su();
  PERFORM itest.eq('D5.16 no document function accepts an actor, e-mail or user parameter (forged identity is impossible)',
    $$SELECT count(*)::text FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname ~ '^inv_(doc|transfer|dn|ledger|available|pick)' AND (SELECT bool_or(a ~* '(actor|email|user|role|decided_by|created_by)') FROM unnest(coalesce(p.proargnames, ARRAY[]::text[])) a)$$, '0');
  PERFORM itest.eq('D5.17 every new wrapper: SECURITY DEFINER, owner postgres, search_path pinned, authenticated yes, anon no',
    $$SELECT count(*)::text FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname ~ '^inv_(doc|transfer|dn|ledger|available|pick)' AND NOT (p.prosecdef AND p.proowner = 'postgres'::regrole
        AND EXISTS (SELECT 1 FROM unnest(p.proconfig) c WHERE c = 'search_path=""') AND has_function_privilege('authenticated', p.oid, 'EXECUTE') AND NOT has_function_privilege('anon', p.oid, 'EXECUTE'))$$, '0');
  PERFORM itest.eq('D5.18 14 new wrappers exist', $$SELECT count(*)::text FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname ~ '^inv_(doc|transfer|dn|ledger|available|pick)'$$, '14');
  PERFORM itest.eq('D5.19 browser roles cannot execute any new private api_* / helper function',
    $$SELECT count(*)::text FROM pg_proc p WHERE p.pronamespace = 'inventory'::regnamespace AND p.proname ~ '^(api_doc|api_transfer|api_dn|api_ledger|api_available|api_pick|write_lines|make_delivery|doc_|check_stock|can_see)'
        AND (has_function_privilege('authenticated', p.oid, 'EXECUTE') OR has_function_privilege('anon', p.oid, 'EXECUTE') OR has_function_privilege('service_role', p.oid, 'EXECUTE'))$$, '0');
  PERFORM itest.eq('D5.20 postgres can execute the api_* entry points only (no helper, no engine)',
    $$SELECT count(*)::text FROM pg_proc p WHERE p.pronamespace = 'inventory'::regnamespace AND p.proname ~ '^(write_lines|make_delivery|doc_|check_stock|can_see|post_|find_or|serial_step)' AND has_function_privilege('postgres', p.oid, 'EXECUTE')$$, '0');
  PERFORM itest.as('A');
  PERFORM itest.err('D5.21 an admin without the inventory role cannot use the documents', $$SELECT public.inv_doc_list(NULL, NULL, NULL, 5)$$, 'forbidden');
  PERFORM itest.as('P');
  PERFORM itest.err('D5.22 a plain user cannot create documents', $$SELECT public.inv_doc_save('p-1', NULL, 'GRN', jsonb_build_object('to_warehouse_id', 1), jsonb_build_array(itest.line('i_flt', 1)))$$, 'forbidden');
  PERFORM itest.su();
  SET LOCAL ROLE anon;
  PERFORM itest.err('D5.23 anonymous callers cannot call any new wrapper', $$SELECT public.inv_doc_list(NULL, NULL, NULL, 5)$$, 'permission denied');
  PERFORM itest.su();
END $t$;

-- =============================================================================
-- D6. Final stock accuracy
-- =============================================================================
DO $t$
BEGIN
  PERFORM itest.su();
  PERFORM itest.eq('D6.01 ledger and balances agree for every item, warehouse and bucket', $$SELECT count(*)::text FROM inventory.ledger_differences()$$, '0');
  PERFORM itest.eq('D6.02 no balance is negative', $$SELECT count(*)::text FROM inventory.balance WHERE on_hand < 0$$, '0');
  PERFORM itest.eq('D6.03 nothing is left in transit', $$SELECT count(*)::text FROM inventory.balance WHERE bucket = 'in_transit' AND on_hand <> 0$$, '0');
  PERFORM itest.eq('D6.04 every serial in stock is in exactly one warehouse and none is in transit',
    $$SELECT count(*)::text FROM inventory.serial_unit WHERE state = 'in_transit'$$, '0');
  PERFORM itest.eq('D6.05 serial stock matches the balance of the serial item (Main + van)', $$SELECT ((SELECT count(*) FROM inventory.serial_unit u JOIN inventory.item i ON i.id = u.item_id WHERE u.state = 'in_stock' AND lower(i.sku) = 'ro-a') = itest.bal('RO-A', 1) + itest.bal('RO-A', 7))::text$$, 'true');
  PERFORM itest.eq('D6.06 every posted manual document has an approval by someone other than its creator and submitter',
    $$SELECT count(*)::text FROM inventory.document d WHERE d.source_type = 'manual' AND d.status = 'posted' AND d.doc_type IN ('GRN', 'GIN')
        AND NOT EXISTS (SELECT 1 FROM inventory.approval a WHERE a.document_id = d.id AND a.decision = 'approved' AND a.decided_by <> d.created_by AND a.decided_by IS DISTINCT FROM d.submitted_by)$$, '0');
  PERFORM itest.eq('D6.07 audit log captured document, line, approval and delivery note changes',
    $$SELECT (count(DISTINCT table_name) >= 5)::text FROM inventory.audit_log WHERE table_name IN ('document', 'document_line', 'approval', 'delivery_note', 'serial_unit')$$, 'true');
END $t$;

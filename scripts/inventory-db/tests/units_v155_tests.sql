-- v155: several products and serial numbers in one installation PIR, mapping by H2O product id, visible reconciliation, no historical deductions.
-- Rolled-back transaction (helpers + fixtures first). The installation switch is turned ON inside this transaction only.
CREATE FUNCTION itest.asx(p_who text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM itest.as_user(itest.v(p_who)::uuid, CASE p_who WHEN 'M' THEN 'master@test.local' WHEN 'S1' THEN 's1@test.local' WHEN 'S2' THEN 's2@test.local' WHEN 'S3' THEN 's3@test.local'
    WHEN 'P' THEN 'p@test.local' WHEN 'A' THEN 'admin@test.local' WHEN 'I1' THEN 'inst1@test.local' WHEN 'I2' THEN 'inst2@test.local' END);
END $$;
CREATE FUNCTION itest.bal(p_item uuid, p_wh integer) RETURNS numeric LANGUAGE sql AS $$
  SELECT trim_scale(coalesce((SELECT sum(b.on_hand) FROM inventory.balance b WHERE b.item_id = p_item AND b.warehouse_id = p_wh AND b.bucket = 'available'), 0)) $$;
CREATE FUNCTION itest.sstate(p_serial text) RETURNS text LANGUAGE sql AS $$
  SELECT u.state || '@' || coalesce(u.warehouse_id::text, '-') FROM inventory.serial_unit u WHERE upper(u.serial_no) = upper(p_serial) $$;
CREATE FUNCTION itest.nledger() RETURNS bigint LANGUAGE sql AS $$ SELECT count(*) FROM inventory.ledger $$;
CREATE FUNCTION itest.gate(p_open boolean) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM itest.su();
  IF p_open THEN UPDATE inventory.setting SET state = 'on', install_auto_gin = true, booking_hardening_verified_at = coalesce(booking_hardening_verified_at, now()) WHERE id = 1;
  ELSE UPDATE inventory.setting SET install_auto_gin = false, booking_hardening_verified_at = NULL WHERE id = 1; END IF;
END $$;
-- a booking with booking_items (the first model is also the booking's own product, as the booking form writes it)
CREATE FUNCTION itest.mkb(p_inst uuid, p_models text[], p_qtys integer[], p_status text DEFAULT 'installed') RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE v uuid; i integer;
BEGIN
  PERFORM itest.su();
  INSERT INTO public.bookings (customer_name, customer_phone, slot_date, slot_hour, installer_id, status, product_model, product_qty)
  VALUES ('Test Customer', '0500000000', current_date, 10, p_inst, p_status, p_models[1], p_qtys[1]) RETURNING id INTO v;
  FOR i IN 1 .. array_length(p_models, 1) LOOP INSERT INTO public.booking_items (booking_id, product_model, qty, is_serialized) VALUES (v, p_models[i], p_qtys[i], true); END LOOP;
  RETURN v;
END $$;
CREATE FUNCTION itest.mid(p_name text) RETURNS uuid LANGUAGE sql AS $$ SELECT id FROM public.product_models WHERE model_name = p_name $$;
CREATE FUNCTION itest.un(p_model text, p_serial text) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('product_model_id', itest.mid(p_model), 'model', p_model, 'serial_no', p_serial) $$;
CREATE FUNCTION itest.mkpir(p_booking uuid, p_inst uuid, p_units jsonb, p_status text DEFAULT 'submitted', p_visit text DEFAULT 'installation') RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE v uuid;
BEGIN
  PERFORM itest.su();
  INSERT INTO public.inspection_reports (booking_id, installer_id, visit_type, units, ro_model, serial_no, status, submitted_at)
  VALUES (p_booking, p_inst, p_visit, p_units, p_units -> 0 ->> 'model', p_units -> 0 ->> 'serial_no', p_status, CASE WHEN p_status = 'submitted' THEN now() END) RETURNING id INTO v;
  RETURN v;
END $$;
CREATE FUNCTION itest.grn(p_wh integer, p_item uuid, p_serials text[], p_key text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE v jsonb; s text; l jsonb := '[]'::jsonb;
BEGIN
  FOREACH s IN ARRAY p_serials LOOP l := l || jsonb_build_array(jsonb_build_object('item_id', p_item, 'qty', 1, 'serial_no', s)); END LOOP;
  PERFORM itest.asx('S1');
  v := public.inv_doc_save(p_key, NULL, 'GRN', jsonb_build_object('to_warehouse_id', p_wh), l);
  PERFORM public.inv_doc_submit((v ->> 'id')::uuid);
  PERFORM itest.asx('M'); PERFORM public.inv_doc_decide((v ->> 'id')::uuid, 'approved', NULL, NULL); PERFORM public.inv_doc_post((v ->> 'id')::uuid, NULL);
END $$;
CREATE FUNCTION itest.ev(p_booking uuid, p_col text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE r text;
BEGIN
  PERFORM itest.su();
  EXECUTE format('SELECT %s::text FROM inventory.usage_event WHERE booking_id = %L', p_col, p_booking) INTO r;
  RETURN coalesce(r, '-');
END $$;
CREATE FUNCTION itest.rc(p_booking uuid) RETURNS text LANGUAGE plpgsql AS $$
DECLARE r text;
BEGIN
  PERFORM itest.su();
  SELECT string_agg(r.reason_code || ':' || r.status, ',' ORDER BY r.opened_at) INTO r FROM inventory.reconciliation r JOIN inventory.usage_event e ON e.id = r.usage_event_id WHERE e.booking_id = p_booking;
  RETURN coalesce(r, '-');
END $$;

-- =============================================================================
-- V0. Setup: products A, B (mapped, automatic ON), C (serialized, NOT mapped), D (mapped, automatic OFF), stock in van 7 and main 1
-- =============================================================================
DO $t$
BEGIN
  PERFORM itest.su();
  INSERT INTO auth.users (id, email) VALUES ('00000000-0000-0000-0000-0000000000b1', 'inst1@test.local'), ('00000000-0000-0000-0000-0000000000b2', 'inst2@test.local');
  INSERT INTO public.installers (id, name, email, is_active) VALUES
    ('00000000-0000-0000-0000-0000000000b1', 'Installer One', 'inst1@test.local', true), ('00000000-0000-0000-0000-0000000000b2', 'Installer Two', 'inst2@test.local', true);
  PERFORM itest.kv('I1', '00000000-0000-0000-0000-0000000000b1'); PERFORM itest.kv('I2', '00000000-0000-0000-0000-0000000000b2');
  INSERT INTO public.product_models (model_name, is_catalogue, is_serialized) VALUES ('V154 Model A', true, true), ('V154 Model B', true, true), ('V154 Model C', true, true), ('V154 Model D', true, true);
  PERFORM itest.asx('M');
  PERFORM public.inv_set_state('on', NULL, 'v155 tests');
  PERFORM public.inv_edit_warehouse(1, 'Main Warehouse', NULL, NULL, 'MAIN', 'classify');
  PERFORM public.inv_edit_warehouse(7, 'Faheem Van', NULL, NULL, 'FV', 'classify');
  PERFORM public.inv_set_warehouse_stock(1, true, 'stock'); PERFORM public.inv_set_warehouse_stock(7, true, 'stock');
  PERFORM public.inv_assign_role(itest.v('S1')::uuid, 'warehouse_manager', 'v155'); PERFORM public.inv_assign_role(itest.v('S2')::uuid, 'warehouse_manager', 'v155');
  PERFORM public.inv_assign_warehouse(itest.v('S1')::uuid, 1, 'a'); PERFORM public.inv_assign_warehouse(itest.v('S1')::uuid, 7, 'a');
  PERFORM public.inv_assign_warehouse(itest.v('S2')::uuid, 1, 'a'); PERFORM public.inv_assign_warehouse(itest.v('S2')::uuid, 7, 'a');
  PERFORM public.inv_assign_warehouse(itest.v('I1')::uuid, 7, 'van');            -- installer one has the van; installer two has nothing
  PERFORM itest.kv('iA', public.inv_save_item(itest.mid('V154 Model A'), 'product', 'V-A', 'Unit A', 'pcs', 'serial', true, 'v155')::text);
  PERFORM itest.kv('iB', public.inv_save_item(itest.mid('V154 Model B'), 'product', 'V-B', 'Unit B', 'pcs', 'serial', true, 'v155')::text);
  PERFORM itest.kv('iD', public.inv_save_item(itest.mid('V154 Model D'), 'product', 'V-D', 'Unit D', 'pcs', 'serial', false, 'v155')::text);   -- mapped, intentionally NOT deducted
  PERFORM itest.grn(7, itest.v('iA')::uuid, ARRAY['A-1','A-2','A-3','A-4','A-5','A-6','A-7','A-8'], 'ga7');
  PERFORM itest.grn(7, itest.v('iB')::uuid, ARRAY['B-1','B-2','B-3','B-4','B-5','B-6','B-7','B-8'], 'gb7');
  PERFORM itest.grn(1, itest.v('iA')::uuid, ARRAY['A-91','A-92'], 'ga1');
  PERFORM itest.grn(7, itest.v('iD')::uuid, ARRAY['D-1','D-2'], 'gd7');
  PERFORM itest.gate(true);
  PERFORM itest.kv('led0', itest.nledger()::text);
  PERFORM itest.res('V0.01 setup: van 7 holds 8 A and 8 B, main 1 holds 2 A, switch ON, 4 products (A, B mapped; C unmapped; D mapped with automatic deduction off)',
    itest.bal(itest.v('iA')::uuid, 7) = 8 AND itest.bal(itest.v('iB')::uuid, 7) = 8 AND itest.bal(itest.v('iA')::uuid, 1) = 2 AND (SELECT install_auto_gin FROM inventory.setting), '');
END $t$;

-- =============================================================================
-- V1. Historical PIRs are never deducted automatically
-- =============================================================================
DO $t$
DECLARE b uuid; r jsonb; v_cut timestamptz;
BEGIN
  PERFORM itest.su(); SELECT unit_capture_from INTO v_cut FROM inventory.setting;
  b := itest.mkb(itest.v('I1')::uuid, ARRAY['V154 Model A'], ARRAY[1]);
  INSERT INTO public.inspection_reports (booking_id, installer_id, visit_type, ro_model, serial_no, status, submitted_at)
  VALUES (b, itest.v('I1')::uuid, 'installation', 'V154 Model A', 'A-1', 'submitted', v_cut - interval '1 day');
  PERFORM itest.asx('I1'); r := public.inv_installation_complete(b);
  PERFORM itest.res('V1.01 a PIR submitted before v155 (no units) is historical: recorded=false, reason historical_pir', r ->> 'reason' = 'historical_pir' AND NOT (r ->> 'recorded')::boolean, r::text);
  PERFORM itest.su();
  PERFORM itest.eq('V1.02 nothing recorded: no usage event, no reconciliation, serial untouched, no ledger line',
    format($$SELECT (SELECT count(*) FROM inventory.usage_event WHERE booking_id = %L)::text || ',' || (SELECT count(*) FROM inventory.reconciliation)::text || ',' || itest.sstate('A-1') || ',' || (itest.nledger() - itest.v('led0')::bigint)::text$$, b),
    '0,0,in_stock@7,0');
  PERFORM itest.kv('b_hist', b::text);
  PERFORM itest.asx('M'); r := public.inv_installation_process(b, 7);
  PERFORM itest.res('V1.03 even a person processing it cannot deduct a historical booking', r ->> 'reason' = 'historical_pir', r::text);
  PERFORM itest.asx('M');
  PERFORM itest.eq('V1.04 the historical booking is not in the unprocessed list', format($$SELECT count(*)::text FROM jsonb_array_elements(public.inv_installations_unprocessed(100)) x WHERE x ->> 'booking_id' = %L$$, b), '0');
END $t$;

-- =============================================================================
-- V2. One PIR, two products, three units: ONE automatic GIN, correct deduction, no duplicate
-- =============================================================================
DO $t$
DECLARE b uuid; r jsonb; n0 bigint; g uuid; r2 jsonb;
BEGIN
  b := itest.mkb(itest.v('I1')::uuid, ARRAY['V154 Model A', 'V154 Model B'], ARRAY[1, 2]); PERFORM itest.kv('b_two', b::text);
  PERFORM itest.mkpir(b, itest.v('I1')::uuid, jsonb_build_array(itest.un('V154 Model A', 'A-1'), itest.un('V154 Model B', 'B-1'), itest.un('V154 Model B', 'B-2')));
  n0 := itest.nledger();
  PERFORM itest.asx('I1'); r := public.inv_installation_complete(b);
  PERFORM itest.res('V2.01 the hook returns posted with 3 units from the van (installer assignment, no booking source)', r ->> 'status' = 'posted' AND (r ->> 'units')::int = 3 AND (r ->> 'warehouse_id')::int = 7, r::text);
  PERFORM itest.su();
  PERFORM itest.eq('V2.02 serials are issued', $$SELECT itest.sstate('A-1') || ',' || itest.sstate('B-1') || ',' || itest.sstate('B-2')$$, 'issued@-,issued@-,issued@-');
  PERFORM itest.eq('V2.03 balances fell by exactly the installed units', $$SELECT itest.bal(itest.v('iA')::uuid, 7)::text || ',' || itest.bal(itest.v('iB')::uuid, 7)::text$$, '7,6');
  PERFORM itest.eq('V2.04 exactly ONE installation GIN with 3 lines, approved automatically (system) and posted',
    format($$SELECT (SELECT count(*) FROM inventory.document WHERE source_type = 'installation' AND source_id = %L)::text || ',' ||
             (SELECT count(*) FROM inventory.document_line l JOIN inventory.document d ON d.id = l.document_id WHERE d.source_id = %L)::text || ',' ||
             (SELECT d.status FROM inventory.document d WHERE d.source_id = %L) || ',' ||
             (SELECT a.decided_via FROM inventory.approval a JOIN inventory.document d ON d.id = a.document_id WHERE d.source_id = %L)$$, b, b, b, b), '1,3,posted,system');
  PERFORM itest.eq('V2.05 three ledger lines, no more', format($$SELECT (itest.nledger() - %s)::text$$, n0), '3');
  PERFORM itest.asx('I1'); r2 := public.inv_installation_complete(b);
  PERFORM itest.res('V2.06 a second call (double submit) is a replay: posted, replayed, no second deduction', r2 ->> 'status' = 'posted' AND (r2 ->> 'replayed')::boolean, r2::text);
  PERFORM itest.su();
  PERFORM itest.eq('V2.07 still 3 ledger lines and the same balances', format($$SELECT (itest.nledger() - %s)::text || ',' || itest.bal(itest.v('iA')::uuid, 7)::text || ',' || itest.bal(itest.v('iB')::uuid, 7)::text$$, n0), '3,7,6');
  PERFORM itest.eq('V2.08 no reconciliation was opened', format($$SELECT itest.rc(%L)$$, b), '-');
END $t$;

-- =============================================================================
-- V3. Missing serial: pending + visible reconciliation, nothing deducted; the PIR itself is never blocked
-- =============================================================================
DO $t$
DECLARE b uuid; r jsonb; n0 bigint; rid uuid; r2 jsonb;
BEGIN
  b := itest.mkb(itest.v('I1')::uuid, ARRAY['V154 Model A', 'V154 Model B'], ARRAY[1, 1]); PERFORM itest.kv('b_noserial', b::text);
  PERFORM itest.mkpir(b, itest.v('I1')::uuid, jsonb_build_array(itest.un('V154 Model A', 'A-2'), itest.un('V154 Model B', NULL)));
  n0 := itest.nledger();
  PERFORM itest.asx('I1'); r := public.inv_installation_complete(b);
  PERFORM itest.res('V3.01 a missing serial returns pending/serial_missing without raising', r ->> 'status' = 'pending' AND r ->> 'reason' = 'serial_missing', r::text);
  PERFORM itest.su();
  PERFORM itest.eq('V3.02 an open reconciliation exists and NOTHING was deducted (the other product is not posted either)',
    format($$SELECT itest.rc(%L) || ',' || itest.sstate('A-2') || ',' || (itest.nledger() - %s)::text$$, b, n0), 'serial_missing:open,in_stock@7,0');
  -- the installer fixes the report (PIR is edited), a manager retries
  UPDATE public.inspection_reports SET units = jsonb_build_array(itest.un('V154 Model A', 'A-2'), itest.un('V154 Model B', 'B-3')) WHERE booking_id = b;
  SELECT r.id INTO rid FROM inventory.reconciliation r JOIN inventory.usage_event e ON e.id = r.usage_event_id WHERE e.booking_id = b AND r.status = 'open';
  PERFORM itest.asx('M'); r2 := public.inv_recon_retry(rid, NULL, false);
  PERFORM itest.res('V3.03 after the PIR is corrected a retry posts both units (one GIN) and closes the reconciliation', r2 ->> 'status' = 'posted' AND (r2 ->> 'units')::int = 2, r2::text);
  PERFORM itest.su();
  PERFORM itest.eq('V3.04 reconciliation resolved, balances down by one each', format($$SELECT itest.rc(%L) || ',' || itest.bal(itest.v('iA')::uuid, 7)::text || ',' || itest.bal(itest.v('iB')::uuid, 7)::text$$, b), 'serial_missing:resolved,6,5');
END $t$;

-- =============================================================================
-- V4. A whole product missing from the PIR
-- =============================================================================
DO $t$
DECLARE b uuid; r jsonb; rid uuid; r2 jsonb;
BEGIN
  b := itest.mkb(itest.v('I1')::uuid, ARRAY['V154 Model A', 'V154 Model B'], ARRAY[1, 1]);
  PERFORM itest.mkpir(b, itest.v('I1')::uuid, jsonb_build_array(itest.un('V154 Model A', 'A-4')));
  PERFORM itest.asx('I1'); r := public.inv_installation_complete(b);
  PERFORM itest.res('V4.01 a product with no unit in the PIR: pending units_missing naming that product', r ->> 'reason' = 'units_missing' AND r ->> 'detail' LIKE '%V154 Model B%', r::text);
  PERFORM itest.su();
  PERFORM itest.eq('V4.02 nothing deducted', $$SELECT itest.sstate('A-4')$$, 'in_stock@7');
  SELECT r.id INTO rid FROM inventory.reconciliation r JOIN inventory.usage_event e ON e.id = r.usage_event_id WHERE e.booking_id = b AND r.status = 'open';
  PERFORM itest.asx('M'); r2 := public.inv_recon_retry(rid, NULL, true);
  PERFORM itest.res('V4.03 a manager may confirm the smaller quantity: the one unit that is listed is posted', r2 ->> 'status' = 'posted' AND (r2 ->> 'units')::int = 1, r2::text);
  PERFORM itest.su();
  PERFORM itest.eq('V4.04 that unit is issued', $$SELECT itest.sstate('A-4')$$, 'issued@-');
  -- an empty units list and a PIR with no units at all (submitted after v155 by an old page): visible, not silent
  b := itest.mkb(itest.v('I1')::uuid, ARRAY['V154 Model A'], ARRAY[1]);
  PERFORM itest.mkpir(b, itest.v('I1')::uuid, '[]'::jsonb);
  PERFORM itest.asx('I1'); r := public.inv_installation_complete(b);
  PERFORM itest.res('V4.05 an empty unit list is units_missing, not a silent skip', r ->> 'reason' = 'units_missing', r::text);
  b := itest.mkb(itest.v('I1')::uuid, ARRAY['V154 Model A'], ARRAY[1]);
  PERFORM itest.su();
  INSERT INTO public.inspection_reports (booking_id, installer_id, visit_type, status, submitted_at) VALUES (b, itest.v('I1')::uuid, 'installation', 'submitted', now());
  PERFORM itest.asx('I1'); r := public.inv_installation_complete(b);
  PERFORM itest.res('V4.06 a PIR submitted after v155 with neither units nor a model is units_missing too', r ->> 'reason' = 'units_missing', r::text);
END $t$;

-- =============================================================================
-- V5. Unmapped serialized product is visible; an intentionally OFF product is not
-- =============================================================================
DO $t$
DECLARE b uuid; r jsonb; rid uuid; r2 jsonb; n0 bigint;
BEGIN
  b := itest.mkb(itest.v('I1')::uuid, ARRAY['V154 Model A', 'V154 Model C'], ARRAY[1, 1]);
  PERFORM itest.mkpir(b, itest.v('I1')::uuid, jsonb_build_array(itest.un('V154 Model A', 'A-5'), itest.un('V154 Model C', 'C-1')));
  PERFORM itest.asx('I1'); r := public.inv_installation_complete(b);
  PERFORM itest.res('V5.01 a serialized product with no inventory item: pending product_not_mapped naming it', r ->> 'reason' = 'product_not_mapped' AND r ->> 'detail' LIKE '%V154 Model C%', r::text);
  PERFORM itest.su();
  PERFORM itest.eq('V5.02 nothing deducted for the mapped product either (all or nothing)', $$SELECT itest.sstate('A-5')$$, 'in_stock@7');
  -- the Master Admin links C and switches automatic deduction OFF (it is not tracked): then a retry posts A only and opens nothing
  SELECT r.id INTO rid FROM inventory.reconciliation r JOIN inventory.usage_event e ON e.id = r.usage_event_id WHERE e.booking_id = b AND r.status = 'open';
  PERFORM itest.asx('M');
  PERFORM itest.kv('iC', public.inv_save_item(itest.mid('V154 Model C'), 'product', 'V-C', 'Unit C', 'pcs', 'serial', false, 'v155')::text);
  r2 := public.inv_recon_retry(rid, NULL, false);
  PERFORM itest.res('V5.03 after mapping C with automatic deduction OFF, the retry posts A only', r2 ->> 'status' = 'posted' AND (r2 ->> 'units')::int = 1, r2::text);
  PERFORM itest.su();
  PERFORM itest.eq('V5.04 A issued; C was never touched', $$SELECT itest.sstate('A-5')$$, 'issued@-');
  -- a booking whose only product is intentionally off: not applicable, records nothing at all
  b := itest.mkb(itest.v('I1')::uuid, ARRAY['V154 Model D'], ARRAY[1]); n0 := itest.nledger();
  PERFORM itest.mkpir(b, itest.v('I1')::uuid, jsonb_build_array(itest.un('V154 Model D', 'D-1')));
  PERFORM itest.asx('I1'); r := public.inv_installation_complete(b);
  PERFORM itest.res('V5.05 only a product whose automatic deduction is OFF: not_applicable, nothing recorded, no reconciliation', r ->> 'reason' = 'not_applicable' AND NOT (r ->> 'recorded')::boolean, r::text);
  PERFORM itest.su();
  PERFORM itest.eq('V5.06 no event, no reconciliation, serial untouched', format($$SELECT itest.ev(%L, 'status') || ',' || itest.rc(%L) || ',' || itest.sstate('D-1') || ',' || (itest.nledger() - %s)::text$$, b, b, n0), '-,-,in_stock@7,0');
  -- a booking with only a non-serialized / non-catalogue product is ignored too
  b := itest.mkb(itest.v('I1')::uuid, ARRAY['Some Accessory Not In The Catalogue'], ARRAY[1]);
  PERFORM itest.mkpir(b, itest.v('I1')::uuid, '[]'::jsonb);
  PERFORM itest.asx('I1'); r := public.inv_installation_complete(b);
  PERFORM itest.res('V5.07 a product that is not an H2O catalogue product is ignored (not_applicable)', r ->> 'reason' = 'not_applicable', r::text);
END $t$;

-- =============================================================================
-- V6. Stock: insufficient / unknown serials, never negative; duplicates; stray units
-- =============================================================================
DO $t$
DECLARE b uuid; r jsonb; n0 bigint;
BEGIN
  PERFORM itest.su(); n0 := itest.nledger();
  b := itest.mkb(itest.v('I1')::uuid, ARRAY['V154 Model A'], ARRAY[1]);                          -- A-91 is in MAIN (1), the van is the source
  PERFORM itest.mkpir(b, itest.v('I1')::uuid, jsonb_build_array(itest.un('V154 Model A', 'A-91')));
  PERFORM itest.asx('I1'); r := public.inv_installation_complete(b);
  PERFORM itest.res('V6.01 a serial that is in another warehouse: pending serial_not_available', r ->> 'reason' = 'serial_not_available', r::text);
  b := itest.mkb(itest.v('I1')::uuid, ARRAY['V154 Model A'], ARRAY[1]);
  PERFORM itest.mkpir(b, itest.v('I1')::uuid, jsonb_build_array(itest.un('V154 Model A', 'NEVER-RECEIVED')));
  PERFORM itest.asx('I1'); r := public.inv_installation_complete(b);
  PERFORM itest.res('V6.02 a serial that was never received: pending serial_unknown', r ->> 'reason' = 'serial_unknown', r::text);
  b := itest.mkb(itest.v('I1')::uuid, ARRAY['V154 Model B'], ARRAY[2]);
  PERFORM itest.mkpir(b, itest.v('I1')::uuid, jsonb_build_array(itest.un('V154 Model B', 'B-4'), itest.un('V154 Model B', 'b-4')));
  PERFORM itest.asx('I1'); r := public.inv_installation_complete(b);
  PERFORM itest.res('V6.03 the same serial twice (any case) is one unit: a quantity of 2 is units_incomplete, never a double deduction', r ->> 'reason' = 'units_incomplete', r::text);
  b := itest.mkb(itest.v('I1')::uuid, ARRAY['V154 Model A'], ARRAY[1]);
  PERFORM itest.mkpir(b, itest.v('I1')::uuid, jsonb_build_array(itest.un('V154 Model B', 'B-5')));
  PERFORM itest.asx('I1'); r := public.inv_installation_complete(b);
  PERFORM itest.res('V6.04 a unit for a product that is not on the booking: pending unit_not_on_booking, nothing deducted', r ->> 'reason' = 'unit_not_on_booking', r::text);
  b := itest.mkb(itest.v('I1')::uuid, ARRAY['V154 Model A'], ARRAY[1]);
  PERFORM itest.mkpir(b, itest.v('I1')::uuid, jsonb_build_array(jsonb_build_object('product_model_id', 'not-a-uuid', 'model', 'V154 Model A', 'serial_no', 'A-6')));
  PERFORM itest.asx('I1'); r := public.inv_installation_complete(b);
  PERFORM itest.res('V6.05 a malformed product id counts for no product: refused visibly (units_missing), it cannot deduct anything', r ->> 'reason' = 'units_missing', r::text);
  PERFORM itest.su();
  PERFORM itest.eq('V6.06 none of those moved stock; no balance is negative', format($$SELECT (itest.nledger() - %s)::text || ',' || itest.sstate('A-91') || ',' || itest.sstate('B-4') || ',' || itest.sstate('B-5') || ',' || itest.sstate('A-6') || ',' ||
    (SELECT count(*) FROM inventory.balance WHERE on_hand < 0)::text$$, n0), '0,in_stock@1,in_stock@7,in_stock@7,in_stock@7,0');
  PERFORM itest.eq('V6.07 the four with their own reason (the malformed id is units_missing, see V6.05) are visible as open reconciliations', $$SELECT count(*)::text FROM inventory.reconciliation WHERE status = 'open' AND reason_code IN ('serial_not_available', 'serial_unknown', 'units_incomplete', 'unit_not_on_booking')$$, '4');
END $t$;

-- =============================================================================
-- V7. Source warehouse: booking source beats the installer's assignment; none = visible reconciliation
-- =============================================================================
DO $t$
DECLARE b uuid; r jsonb; rid uuid; r2 jsonb; b2 uuid;
BEGIN
  b := itest.mkb(itest.v('I2')::uuid, ARRAY['V154 Model A'], ARRAY[1]);                     -- installer two has no warehouse
  PERFORM itest.mkpir(b, itest.v('I2')::uuid, jsonb_build_array(itest.un('V154 Model A', 'A-91')));
  PERFORM itest.asx('I2'); r := public.inv_installation_complete(b);
  PERFORM itest.res('V7.01 no source warehouse and no installer assignment: pending warehouse_unresolved', r ->> 'reason' = 'warehouse_unresolved', r::text);
  PERFORM itest.su();
  SELECT r.id INTO rid FROM inventory.reconciliation r JOIN inventory.usage_event e ON e.id = r.usage_event_id WHERE e.booking_id = b AND r.status = 'open';
  PERFORM itest.asx('M'); PERFORM public.inv_set_booking_source(b, 1, 'main store supplies this job');
  r2 := public.inv_recon_retry(rid, NULL, false);
  PERFORM itest.res('V7.02 with an authorised source selected (installer assignment NOT needed) the retry posts from that warehouse', r2 ->> 'status' = 'posted' AND (r2 ->> 'warehouse_id')::int = 1, r2::text);
  -- the choice made at assignment is used by the automatic run itself, and it beats the installer's own van
  b2 := itest.mkb(itest.v('I1')::uuid, ARRAY['V154 Model A'], ARRAY[1]);
  PERFORM itest.asx('M'); PERFORM public.inv_set_booking_source(b2, 1, 'main store supplies this job');
  PERFORM itest.mkpir(b2, itest.v('I1')::uuid, jsonb_build_array(itest.un('V154 Model A', 'A-92')));
  PERFORM itest.asx('I1'); r := public.inv_installation_complete(b2);
  PERFORM itest.res('V7.03 the booking source (main) is used instead of installer one''s van', r ->> 'status' = 'posted' AND (r ->> 'warehouse_id')::int = 1, r::text);
END $t$;

-- =============================================================================
-- V8. Old single-field PIRs (submitted after v155 by an old page) still work; other visit types and malformed units do not break anything
-- =============================================================================
DO $t$
DECLARE b uuid; r jsonb;
BEGIN
  b := itest.mkb(itest.v('I1')::uuid, ARRAY['V154 Model A'], ARRAY[1]);
  PERFORM itest.su();
  INSERT INTO public.inspection_reports (booking_id, installer_id, visit_type, ro_model, serial_no, status, submitted_at) VALUES (b, itest.v('I1')::uuid, 'installation', 'V154 Model A', 'A-7', 'submitted', now());
  PERFORM itest.asx('I1'); r := public.inv_installation_complete(b);
  PERFORM itest.res('V8.01 a post-v155 PIR from an old page (ro_model/serial_no only) is still processed by product', r ->> 'status' = 'posted', r::text);
  b := itest.mkb(itest.v('I1')::uuid, ARRAY['V154 Model A'], ARRAY[1]);
  PERFORM itest.mkpir(b, itest.v('I1')::uuid, jsonb_build_array(itest.un('V154 Model A', 'A-8')), 'submitted', 'service');
  PERFORM itest.asx('I1'); r := public.inv_installation_complete(b);
  PERFORM itest.res('V8.02 a service-visit PIR is not an installation: no_submitted_pir', r ->> 'reason' = 'no_submitted_pir', r::text);
  b := itest.mkb(itest.v('I1')::uuid, ARRAY['V154 Model A'], ARRAY[1]);
  PERFORM itest.su();
  INSERT INTO public.inspection_reports (booking_id, installer_id, visit_type, units, status, submitted_at) VALUES (b, itest.v('I1')::uuid, 'installation', '"nonsense"'::jsonb, 'submitted', now());
  PERFORM itest.asx('I1'); r := public.inv_installation_complete(b);
  PERFORM itest.res('V8.03 units that are not a list never raise: the hook answers (units_missing, visible)', r ->> 'reason' = 'units_missing', r::text);
  PERFORM itest.gate(false); PERFORM itest.asx('I1');
  r := public.inv_installation_complete(b);
  PERFORM itest.res('V8.04 automatic installation switched off: "disabled", never blocks', r ->> 'reason' = 'disabled', r::text);
  PERFORM itest.gate(true);
END $t$;

-- =============================================================================
-- V9. Automatic deduction switch (Master Admin, audited) and product mapping by id
-- =============================================================================
DO $t$
DECLARE b uuid; r jsonb; n0 bigint; nid uuid;
BEGIN
  PERFORM itest.asx('S1');
  PERFORM itest.err('V9.01 a warehouse manager cannot change automatic deduction', format($$SELECT public.inv_set_item_auto_deduct(%L, false, 'x')$$, itest.v('iA')), 'forbidden');
  PERFORM itest.asx('M');
  PERFORM itest.err('V9.02 a reason is required', format($$SELECT public.inv_set_item_auto_deduct(%L, false, ' ')$$, itest.v('iA')), 'reason_required');
  nid := public.inv_save_item(NULL, 'spare_part', 'V-SP', 'A spare', 'pcs', 'none', false, 'v155');
  PERFORM itest.err('V9.03 it cannot be switched on for an item that is not a serial-tracked product', format($$SELECT public.inv_set_item_auto_deduct(%L, true, 'x')$$, nid), 'invalid');
  PERFORM itest.su(); n0 := (SELECT count(*) FROM inventory.audit_log);
  PERFORM itest.asx('M'); PERFORM public.inv_set_item_auto_deduct(itest.v('iB')::uuid, false, 'tracked by hand for now');
  PERFORM itest.su();
  PERFORM itest.eq('V9.04 switching off is applied and audited', format($$SELECT (SELECT auto_install_deduct FROM inventory.item WHERE id = %L)::text || ',' || ((SELECT count(*) FROM inventory.audit_log) > %s)::text$$, itest.v('iB'), n0), 'false,true');
  b := itest.mkb(itest.v('I1')::uuid, ARRAY['V154 Model B'], ARRAY[1]);
  PERFORM itest.mkpir(b, itest.v('I1')::uuid, jsonb_build_array(itest.un('V154 Model B', 'B-6')));
  PERFORM itest.asx('I1'); r := public.inv_installation_complete(b);
  PERFORM itest.res('V9.05 with automatic deduction off the product is intentionally skipped: not_applicable, no reconciliation', r ->> 'reason' = 'not_applicable', r::text);
  PERFORM itest.asx('M'); PERFORM public.inv_set_item_auto_deduct(itest.v('iB')::uuid, true, 'back on');
  PERFORM itest.asx('I1'); r := public.inv_installation_complete(b);
  PERFORM itest.res('V9.06 switched on again, the same booking is processed now', r ->> 'status' = 'posted', r::text);
  PERFORM itest.asx('M');
  PERFORM itest.err('V9.07 the same H2O product cannot be mapped twice (no duplicate items)', format($$SELECT public.inv_save_item(%L, 'product', 'V-A2', 'Unit A again', 'pcs', 'serial', true, 'dup')$$, itest.mid('V154 Model A')), 'duplicate');
END $t$;

-- =============================================================================
-- V10. Installed bookings whose hook never ran are visible and can be processed by a person with the right
-- =============================================================================
DO $t$
DECLARE b uuid; r jsonb; n integer;
BEGIN
  b := itest.mkb(itest.v('I1')::uuid, ARRAY['V154 Model A'], ARRAY[1]); PERFORM itest.kv('b_unproc', b::text);
  PERFORM itest.mkpir(b, itest.v('I1')::uuid, jsonb_build_array(itest.un('V154 Model A', 'A-3')));      -- submitted, but the hook was never called
  PERFORM itest.asx('M');
  PERFORM itest.res('V10.01 the Master Admin sees it in the unprocessed list with its product',
    EXISTS (SELECT 1 FROM jsonb_array_elements(public.inv_installations_unprocessed(100)) x WHERE x ->> 'booking_id' = b::text AND x ->> 'products' LIKE '%V154 Model A%'), '');
  PERFORM itest.asx('I1');
  PERFORM itest.err('V10.02 an installer cannot list or process', format($$SELECT public.inv_installation_process(%L, 7)$$, b), 'forbidden');
  PERFORM itest.asx('M'); r := public.inv_installation_process(b, 7);
  PERFORM itest.res('V10.03 processing it posts the installation stock once', r ->> 'status' = 'posted' AND (r ->> 'units')::int = 1, r::text);
  PERFORM itest.asx('M'); r := public.inv_installation_process(b, 7);
  PERFORM itest.res('V10.04 processing again is a replay (no second deduction)', r ->> 'status' = 'posted' AND (r ->> 'replayed')::boolean, r::text);
  PERFORM itest.eq('V10.05 it has left the unprocessed list', format($$SELECT count(*)::text FROM jsonb_array_elements(public.inv_installations_unprocessed(100)) x WHERE x ->> 'booking_id' = %L$$, b), '0');
  PERFORM itest.su();
  UPDATE public.inspection_reports SET units = jsonb_build_array(itest.un('V154 Model A', 'A-3-CHANGED')) WHERE booking_id = b;
  PERFORM itest.asx('M'); r := public.inv_installation_process(b, 7);
  PERFORM itest.res('V10.06 serials changed after posting are flagged (changed_after_posting), never re-deducted', r ->> 'status' = 'posted' AND (r ->> 'changed_after_posting')::boolean, r::text);
  PERFORM itest.su();
  PERFORM itest.eq('V10.07 ... as an open reconciliation, with the original deduction untouched', format($$SELECT itest.rc(%L) || ',' || itest.sstate('A-3')$$, b), 'changed_after_posting:open,issued@-');
END $t$;

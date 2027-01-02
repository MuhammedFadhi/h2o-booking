-- v150: installation (PIR) stock usage + reconciliation. Rolled-back transaction (helpers + fixtures first).
-- The installation switch is OFF in the real database. Tests that need it ON turn it on INSIDE this rolled-back transaction only.
CREATE FUNCTION itest.asx(p_who text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM itest.as_user(itest.v(p_who)::uuid, CASE p_who WHEN 'M' THEN 'master@test.local' WHEN 'M2' THEN 'master2@test.local' WHEN 'S1' THEN 's1@test.local' WHEN 'S2' THEN 's2@test.local'
    WHEN 'S3' THEN 's3@test.local' WHEN 'P' THEN 'p@test.local' WHEN 'A' THEN 'admin@test.local'
    WHEN 'I1' THEN 'inst1@test.local' WHEN 'I2' THEN 'inst2@test.local' WHEN 'I3' THEN 'inst3@test.local' WHEN 'I4' THEN 'inst4@test.local' END);
END $$;
CREATE FUNCTION itest.bal(p_sku text, p_wh integer) RETURNS numeric LANGUAGE sql AS $$
  SELECT trim_scale(coalesce((SELECT sum(b.on_hand) FROM inventory.balance b JOIN inventory.item i ON i.id = b.item_id
                    WHERE lower(i.sku) = lower(p_sku) AND b.warehouse_id = p_wh AND b.bucket = 'available'), 0)) $$;
CREATE FUNCTION itest.sstate(p_serial text) RETURNS text LANGUAGE sql AS $$
  SELECT u.state || '@' || coalesce(u.warehouse_id::text, '-') FROM inventory.serial_unit u WHERE upper(u.serial_no) = upper(p_serial) $$;
CREATE FUNCTION itest.nledger() RETURNS bigint LANGUAGE sql AS $$ SELECT count(*) FROM inventory.ledger $$;
CREATE FUNCTION itest.gate(p_open boolean) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM itest.su();
  IF p_open THEN UPDATE inventory.setting SET state = 'on', install_auto_gin = true, booking_hardening_verified_at = coalesce(booking_hardening_verified_at, now()) WHERE id = 1;
  ELSE UPDATE inventory.setting SET install_auto_gin = false, booking_hardening_verified_at = NULL WHERE id = 1; END IF;
END $$;
CREATE FUNCTION itest.mkbooking(p_inst uuid, p_status text DEFAULT 'installed', p_qty integer DEFAULT 1) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE v uuid;
BEGIN
  PERFORM itest.su();
  INSERT INTO public.bookings (customer_name, customer_phone, slot_date, slot_hour, installer_id, status, product_model, product_qty)
  VALUES ('Test Customer', '0500000000', current_date, 10, p_inst, p_status, (SELECT model_name FROM public.product_models WHERE id = itest.v('model')::uuid), p_qty) RETURNING id INTO v;
  RETURN v;
END $$;
CREATE FUNCTION itest.mkpir(p_booking uuid, p_inst uuid, p_serial text, p_visit text DEFAULT 'installation', p_status text DEFAULT 'submitted') RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM itest.su();
  INSERT INTO public.inspection_reports (booking_id, installer_id, visit_type, ro_model, serial_no, status, submitted_at)
  VALUES (p_booking, p_inst, p_visit, (SELECT model_name FROM public.product_models WHERE id = itest.v('model')::uuid), p_serial, p_status, CASE WHEN p_status = 'submitted' THEN now() END);
END $$;
-- receives serials into a warehouse through the real GRN workflow (S1 creates, S2 approves and posts)
CREATE FUNCTION itest.grn(p_wh integer, p_serials text[], p_key text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE v jsonb; s text; l jsonb := '[]'::jsonb;
BEGIN
  FOREACH s IN ARRAY p_serials LOOP l := l || jsonb_build_array(jsonb_build_object('item_id', itest.v('i_ro'), 'qty', 1, 'serial_no', s)); END LOOP;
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

-- =============================================================================
-- E0. Setup (installation switch stays OFF)
-- =============================================================================
DO $t$
DECLARE i uuid;
BEGIN
  PERFORM itest.su();
  INSERT INTO auth.users (id, email) VALUES ('00000000-0000-0000-0000-0000000000b1', 'inst1@test.local'), ('00000000-0000-0000-0000-0000000000b2', 'inst2@test.local'),
    ('00000000-0000-0000-0000-0000000000b3', 'inst3@test.local'), ('00000000-0000-0000-0000-0000000000b4', 'inst4@test.local');
  INSERT INTO public.installers (id, name, email, is_active) VALUES
    ('00000000-0000-0000-0000-0000000000b1', 'Installer One', 'inst1@test.local', true), ('00000000-0000-0000-0000-0000000000b2', 'Installer Two', 'inst2@test.local', true),
    ('00000000-0000-0000-0000-0000000000b3', 'Installer Three', 'inst3@test.local', true), ('00000000-0000-0000-0000-0000000000b4', 'Installer Four (inactive)', 'inst4@test.local', false);
  PERFORM itest.kv('I1', '00000000-0000-0000-0000-0000000000b1'); PERFORM itest.kv('I2', '00000000-0000-0000-0000-0000000000b2');
  PERFORM itest.kv('I3', '00000000-0000-0000-0000-0000000000b3'); PERFORM itest.kv('I4', '00000000-0000-0000-0000-0000000000b4');
  PERFORM itest.asx('M');
  PERFORM public.inv_set_state('on', NULL, 'pir tests');
  PERFORM public.inv_edit_warehouse(1, 'Main Warehouse', NULL, NULL, 'MAIN', 'classify');
  PERFORM public.inv_edit_warehouse(7, 'Faheem Van', NULL, NULL, 'FV', 'classify');
  PERFORM public.inv_edit_warehouse(8, 'Roshan Van', NULL, NULL, 'RV', 'classify');
  PERFORM public.inv_set_warehouse_stock(1, true, 'stock'); PERFORM public.inv_set_warehouse_stock(7, true, 'stock'); PERFORM public.inv_set_warehouse_stock(8, true, 'stock');
  PERFORM public.inv_assign_role(itest.v('S1')::uuid, 'warehouse_manager', 'pir'); PERFORM public.inv_assign_role(itest.v('S2')::uuid, 'warehouse_manager', 'pir');
  PERFORM public.inv_assign_role(itest.v('S3')::uuid, 'warehouse_manager', 'pir');
  PERFORM public.inv_assign_warehouse(itest.v('S1')::uuid, 1, 'a'); PERFORM public.inv_assign_warehouse(itest.v('S1')::uuid, 7, 'a');
  PERFORM public.inv_assign_warehouse(itest.v('S2')::uuid, 1, 'a'); PERFORM public.inv_assign_warehouse(itest.v('S2')::uuid, 7, 'a');
  PERFORM public.inv_assign_warehouse(itest.v('S3')::uuid, 8, 'a');
  -- installer I1 -> van 7 only; I2 -> nothing; I3 -> two vans
  PERFORM public.inv_assign_warehouse(itest.v('I1')::uuid, 7, 'van'); PERFORM public.inv_assign_warehouse(itest.v('I3')::uuid, 7, 'van'); PERFORM public.inv_assign_warehouse(itest.v('I3')::uuid, 8, 'van');
  -- the RO product is stock-managed and flagged for installation deduction (serial-tracked)
  PERFORM public.inv_save_item(itest.v('model')::uuid, 'product', 'RO-A', 'RO Unit A', 'pcs', 'serial', true, 'pir tests');
  PERFORM itest.su(); PERFORM itest.kv('i_ro', (SELECT id::text FROM inventory.item WHERE sku = 'RO-A'));
  PERFORM itest.grn(7, ARRAY['RO-1001', 'RO-1002', 'RO-1003', 'RO-1004', 'RO-1005', 'RO-1006'], 'g-van');
  PERFORM itest.grn(1, ARRAY['RO-2001', 'RO-2002'], 'g-main');
  PERFORM itest.su();
  PERFORM itest.res('E0.01 setup complete: van holds 6 RO units, main 2; the installation switch is OFF', itest.bal('RO-A', 7) = 6 AND itest.bal('RO-A', 1) = 2
                    AND NOT (SELECT install_auto_gin FROM inventory.setting) AND (SELECT booking_hardening_verified_at IS NULL FROM inventory.setting), '');
  PERFORM itest.kv('led0', itest.nledger()::text);
END $t$;

-- =============================================================================
-- E1. Switch OFF: nothing happens, nothing is recorded, nothing blocks
-- =============================================================================
DO $t$
DECLARE b uuid; r jsonb;
BEGIN
  b := itest.mkbooking(itest.v('I1')::uuid); PERFORM itest.mkpir(b, itest.v('I1')::uuid, 'RO-1001'); PERFORM itest.kv('b_off', b::text);
  PERFORM itest.asx('I1');
  r := public.inv_installation_complete(b);
  PERFORM itest.res('E1.01 switch OFF: the call returns "disabled" and does not raise (PIR is never blocked)', r ->> 'reason' = 'disabled' AND NOT (r ->> 'recorded')::boolean, r::text);
  PERFORM itest.su();
  PERFORM itest.eq('E1.02 nothing recorded: no usage event, no reconciliation, no installation document, no ledger line',
    format($$SELECT (SELECT count(*) FROM inventory.usage_event)::text || ',' || (SELECT count(*) FROM inventory.reconciliation)::text || ',' ||
             (SELECT count(*) FROM inventory.document WHERE source_type = 'installation')::text || ',' || (itest.nledger() - itest.v('led0')::bigint)::text$$), '0,0,0,0');
  PERFORM itest.eq('E1.03 the serial is untouched', $$SELECT itest.sstate('RO-1001')$$, 'in_stock@7');
  PERFORM itest.asx('M');
  PERFORM itest.err('E1.04 the switch cannot be turned on before the booking hardening is verified', $$SELECT public.inv_set_state('on', true, 'try')$$, 'hardening_required');
  PERFORM itest.su();
  PERFORM itest.ok('E1.05a (setup) an installation DRAFT can exist as a harmless record',
    $$SET LOCAL ROLE inventory_owner; INSERT INTO inventory.document (doc_type, doc_no, status, from_warehouse_id, issue_kind, source_type, source_id, posting_key, request_hash, created_by)
      VALUES ('GIN', 'GIN-TEST-1', 'draft', 7, 'installation', 'installation', gen_random_uuid(), 'k-e1', 'h', gen_random_uuid()); RESET ROLE; $$);
  PERFORM itest.err('E1.05 ... but even the database owner cannot submit/approve/post it while the switch is off',
    $$SET LOCAL ROLE inventory_owner; UPDATE inventory.document SET status = 'submitted', submitted_by = gen_random_uuid(), submitted_at = now() WHERE doc_no = 'GIN-TEST-1'$$, 'installation_gin_disabled');
  PERFORM itest.asx('M'); PERFORM public.inv_set_state('read_only', NULL, 'x'); PERFORM itest.asx('I1');
  r := public.inv_installation_complete(b);
  PERFORM itest.res('E1.06 module read-only: still "disabled", no write', r ->> 'reason' = 'disabled', r::text);
  PERFORM itest.asx('M'); PERFORM public.inv_set_state('on', NULL, 'x');
  PERFORM itest.su();
  PERFORM itest.err('E1.07 a system approval cannot be written for a manual document (switch off)',
    $$SET LOCAL ROLE inventory_owner; INSERT INTO inventory.approval (document_id, decision, decided_by, decided_via) SELECT id, 'approved', gen_random_uuid(), 'system' FROM inventory.document WHERE source_type = 'manual' AND status = 'posted' LIMIT 1$$, 'not_submitted');
END $t$;

-- =============================================================================
-- E2. Switch ON (inside this rolled-back transaction): the happy path
-- =============================================================================
DO $t$
DECLARE b uuid := itest.v('b_off')::uuid; r jsonb; n0 bigint; b2 uuid;
BEGIN
  PERFORM itest.gate(true);
  n0 := itest.nledger();
  PERFORM itest.asx('I1');
  r := public.inv_installation_complete(b);
  PERFORM itest.res('E2.01 a validated, submitted installation PIR posts one installation GIN', r ->> 'status' = 'posted' AND r ->> 'gin_doc_no' ~ '^GIN-' AND (r ->> 'units')::int = 1 AND (r ->> 'warehouse_id')::int = 7, r::text);
  PERFORM itest.su();
  PERFORM itest.eq('E2.02 stock of the van fell by one and the serial is issued', $$SELECT itest.bal('RO-A', 7)::text || ',' || itest.sstate('RO-1001')$$, '5,issued@-');
  PERFORM itest.eq('E2.03 the GIN is an installation GIN, posted, with a SYSTEM approval, created by the installer',
    format($$SELECT d.issue_kind || ',' || d.source_type || ',' || d.status || ',' || a.decided_via || ',' || (d.created_by = %L::uuid)::text || ',' || (d.source_id = %L::uuid)::text
               FROM inventory.document d JOIN inventory.approval a ON a.document_id = d.id WHERE d.source_type = 'installation'$$, itest.v('I1'), b), 'installation,installation,posted,system,true,true');
  PERFORM itest.eq('E2.04 no Delivery Note is created for an installation GIN (PIR carries the acknowledgement)', $$SELECT count(*)::text FROM inventory.delivery_note dn JOIN inventory.document d ON d.id = dn.gin_id WHERE d.source_type = 'installation'$$, '0');
  PERFORM itest.eq('E2.05 the usage event is posted and linked to the document', format($$SELECT itest.ev(%L, 'status') || ',' || itest.ev(%L, 'attempts')$$, b, b), 'posted,1');
  PERFORM itest.eq('E2.06 the customer name and booking reference are on the GIN', format($$SELECT (d.recipient_name = 'Test Customer' AND d.recipient_ref IS NOT DISTINCT FROM e.booking_reference)::text FROM inventory.document d JOIN inventory.usage_event e ON e.gin_id = d.id WHERE e.booking_id = %L$$, b), 'true');
  PERFORM itest.asx('I1');
  r := public.inv_installation_complete(b);
  PERFORM itest.res('E2.07 a repeated PIR submission is a replay: no second deduction', (r ->> 'replayed')::boolean AND r ->> 'status' = 'posted', r::text);
  PERFORM itest.su();
  UPDATE public.bookings SET status = 'completed' WHERE id = b;
  PERFORM itest.asx('I1'); r := public.inv_installation_complete(b);
  PERFORM itest.res('E2.08 installed -> completed: still the same single GIN, no second deduction', (r ->> 'replayed')::boolean, r::text);
  PERFORM itest.su();
  PERFORM itest.eq('E2.09 one installation GIN for the booking, one ledger line, stock 5', format($$SELECT (SELECT count(*) FROM inventory.document WHERE source_id = %L)::text || ',' || (itest.nledger() - %s)::text || ',' || itest.bal('RO-A', 7)::text$$, b, n0), '1,1,5');
  PERFORM itest.eq('E2.10 ledger and balances agree', $$SELECT count(*)::text FROM inventory.ledger_differences()$$, '0');
  -- the PIR is edited and resubmitted (one PIR per booking: UNIQUE(booking_id)); same serial, different case = no change
  PERFORM itest.su(); UPDATE public.inspection_reports SET serial_no = lower(serial_no) WHERE booking_id = b;
  PERFORM itest.asx('I1'); r := public.inv_installation_complete(b);
  PERFORM itest.res('E2.11 a resubmitted PIR for the same serial (any case) is still a plain replay', (r ->> 'replayed')::boolean AND NOT coalesce((r ->> 'changed_after_posting')::boolean, false), r::text);
  -- a PIR that now lists a different serial after posting: no automatic reversal, a reconciliation instead (D10)
  PERFORM itest.su(); UPDATE public.inspection_reports SET serial_no = 'RO-1006' WHERE booking_id = b;
  PERFORM itest.asx('I1'); r := public.inv_installation_complete(b);
  PERFORM itest.res('E2.12 a PIR that changes after posting is flagged, not re-deducted', (r ->> 'changed_after_posting')::boolean, r::text);
  PERFORM itest.su();
  PERFORM itest.eq('E2.13 a reconciliation "changed_after_posting" is open; stock and serials are unchanged', format($$SELECT (SELECT reason_code FROM inventory.reconciliation WHERE status = 'open') || ',' || itest.bal('RO-A', 7)::text || ',' || itest.sstate('RO-1006')$$), 'changed_after_posting,5,in_stock@7');
END $t$;

-- =============================================================================
-- E3. Who may trigger it, and what counts as an installation
-- =============================================================================
DO $t$
DECLARE b uuid; r jsonb;
BEGIN
  b := itest.mkbooking(itest.v('I1')::uuid); PERFORM itest.mkpir(b, itest.v('I1')::uuid, 'RO-1002'); PERFORM itest.kv('b_e3', b::text);
  PERFORM itest.asx('I2');
  PERFORM itest.err('E3.01 another installer cannot post stock for this booking', format($$SELECT public.inv_installation_complete(%L)$$, b), 'forbidden');
  PERFORM itest.asx('S1');
  PERFORM itest.err('E3.02 a warehouse manager is not the installer and cannot trigger it', format($$SELECT public.inv_installation_complete(%L)$$, b), 'forbidden');
  PERFORM itest.asx('M');
  PERFORM itest.err('E3.03 not even the Master Admin can post a booking that is not theirs through this door', format($$SELECT public.inv_installation_complete(%L)$$, b), 'forbidden');
  PERFORM itest.su(); SET LOCAL ROLE anon;
  PERFORM itest.err('E3.04 an anonymous caller cannot execute it', format($$SELECT public.inv_installation_complete(%L)$$, b), 'permission denied');
  PERFORM itest.su();
  PERFORM itest.eq('E3.05 none of those attempts recorded anything', format($$SELECT itest.ev(%L, 'status')$$, b), '-');
  -- inactive installer
  b := itest.mkbooking(itest.v('I4')::uuid); PERFORM itest.mkpir(b, itest.v('I4')::uuid, 'RO-1003');
  PERFORM itest.asx('I4'); PERFORM itest.err('E3.06 an inactive installer is refused', format($$SELECT public.inv_installation_complete(%L)$$, b), 'forbidden');
  -- booking not installed yet
  b := itest.mkbooking(itest.v('I1')::uuid, 'upcoming'); PERFORM itest.mkpir(b, itest.v('I1')::uuid, 'RO-1003');
  PERFORM itest.asx('I1'); r := public.inv_installation_complete(b);
  PERFORM itest.res('E3.07 a booking that is not installed/completed yet is not processed (status alone is never enough, and not required alone)', r ->> 'reason' = 'booking_not_installed', r::text);
  -- draft PIR only
  b := itest.mkbooking(itest.v('I1')::uuid); PERFORM itest.mkpir(b, itest.v('I1')::uuid, 'RO-1003', 'installation', 'draft');
  PERFORM itest.asx('I1'); r := public.inv_installation_complete(b);
  PERFORM itest.res('E3.08 a DRAFT PIR is not a submitted PIR', r ->> 'reason' = 'no_submitted_pir', r::text);
  -- service / filter visits are not installations (D11)
  b := itest.mkbooking(itest.v('I1')::uuid); PERFORM itest.mkpir(b, itest.v('I1')::uuid, 'RO-1003', 'service');
  PERFORM itest.asx('I1'); r := public.inv_installation_complete(b);
  PERFORM itest.res('E3.09 a service visit never deducts stock (RO installations only)', r ->> 'reason' IN ('no_submitted_pir', 'not_applicable'), r::text);
  -- PIR written by a different installer than the booking's own
  b := itest.mkbooking(itest.v('I1')::uuid); PERFORM itest.mkpir(b, itest.v('I3')::uuid, 'RO-1003');
  PERFORM itest.asx('I1'); r := public.inv_installation_complete(b);
  PERFORM itest.res('E3.10 a PIR by someone other than the assigned installer is ignored', r ->> 'reason' = 'no_submitted_pir', r::text);
  -- extra_services alone never triggers anything
  b := itest.mkbooking(itest.v('I1')::uuid); PERFORM itest.su(); UPDATE public.bookings SET extra_services = ARRAY['x'] WHERE id = b;
  PERFORM itest.asx('I1'); r := public.inv_installation_complete(b);
  PERFORM itest.res('E3.11 extra_services without a submitted installation PIR does nothing', r ->> 'reason' = 'no_submitted_pir', r::text);
  -- a PIR whose model is not the booking's product (v155: visible, never silently skipped)
  b := itest.mkbooking(itest.v('I1')::uuid); PERFORM itest.su();
  INSERT INTO public.inspection_reports (booking_id, installer_id, visit_type, ro_model, serial_no, status, submitted_at) VALUES (b, itest.v('I1')::uuid, 'installation', 'Some Unmapped Model', 'X-1', 'submitted', now());
  PERFORM itest.asx('I1'); r := public.inv_installation_complete(b);
  PERFORM itest.res('E3.12 (v155) a PIR that lists no unit of the booking''s stock-managed product is NOT skipped silently: a pending event with the reason units_missing', r ->> 'reason' = 'units_missing' AND r ->> 'status' = 'pending', r::text);
  PERFORM itest.su();
  PERFORM itest.eq('E3.13 the E2 event and the unmapped-product event exist', $$SELECT count(*)::text FROM inventory.usage_event$$, '2');
  PERFORM itest.eq('E3.14 no balance became negative; ledger agrees', $$SELECT (SELECT count(*) FROM inventory.balance WHERE on_hand < 0)::text || ',' || (SELECT count(*) FROM inventory.ledger_differences())::text$$, '0,0');
END $t$;

-- =============================================================================
-- E4. Cannot be validated: PIR is preserved, a pending reconciliation is opened, stock never guessed
-- =============================================================================
DO $t$
DECLARE b uuid; r jsonb; n0 bigint := itest.nledger();
BEGIN
  -- serial missing
  b := itest.mkbooking(itest.v('I1')::uuid); PERFORM itest.mkpir(b, itest.v('I1')::uuid, NULL); PERFORM itest.kv('b_miss', b::text);
  PERFORM itest.asx('I1'); r := public.inv_installation_complete(b);
  PERFORM itest.res('E4.01 serial missing: no error, status pending (serials are never invented)', r ->> 'status' = 'pending' AND r ->> 'reason' = 'serial_missing', r::text);
  PERFORM itest.su();
  PERFORM itest.eq('E4.02 an open reconciliation exists and nothing was deducted', format($$SELECT (SELECT count(*) FROM inventory.reconciliation r JOIN inventory.usage_event e ON e.id = r.usage_event_id WHERE e.booking_id = %L AND r.status = 'open')::text || ',' || (itest.nledger() - %s)::text$$, b, n0), '1,0');
  -- serial unknown
  b := itest.mkbooking(itest.v('I1')::uuid); PERFORM itest.mkpir(b, itest.v('I1')::uuid, 'NEVER-RECEIVED'); PERFORM itest.kv('b_unk', b::text);
  PERFORM itest.asx('I1'); r := public.inv_installation_complete(b);
  PERFORM itest.res('E4.03 an unknown serial is pending "serial_unknown"', r ->> 'status' = 'pending' AND r ->> 'reason' = 'serial_unknown', r::text);
  -- serial in another warehouse
  b := itest.mkbooking(itest.v('I1')::uuid); PERFORM itest.mkpir(b, itest.v('I1')::uuid, 'RO-2001'); PERFORM itest.kv('b_oth', b::text);
  PERFORM itest.asx('I1'); r := public.inv_installation_complete(b);
  PERFORM itest.res('E4.04 a serial that sits in another warehouse is pending "serial_not_available"', r ->> 'status' = 'pending' AND r ->> 'reason' = 'serial_not_available', r::text);
  -- serial already issued
  b := itest.mkbooking(itest.v('I1')::uuid); PERFORM itest.mkpir(b, itest.v('I1')::uuid, 'RO-1001');
  PERFORM itest.asx('I1'); r := public.inv_installation_complete(b);
  PERFORM itest.res('E4.05 a serial that already left stock is pending (cannot be deducted twice through another booking)', r ->> 'reason' = 'serial_not_available', r::text);
  -- installer with no assigned warehouse / with two
  b := itest.mkbooking(itest.v('I2')::uuid); PERFORM itest.mkpir(b, itest.v('I2')::uuid, 'RO-1003'); PERFORM itest.kv('b_nowh', b::text);
  PERFORM itest.asx('I2'); r := public.inv_installation_complete(b);
  PERFORM itest.res('E4.06 no assigned warehouse: pending "warehouse_unresolved" (never guessed)', r ->> 'reason' = 'warehouse_unresolved', r::text);
  b := itest.mkbooking(itest.v('I3')::uuid); PERFORM itest.mkpir(b, itest.v('I3')::uuid, 'RO-1003'); PERFORM itest.kv('b_two', b::text);
  PERFORM itest.asx('I3'); r := public.inv_installation_complete(b);
  PERFORM itest.res('E4.07 two assigned warehouses: pending "warehouse_unresolved" (never guessed)', r ->> 'reason' = 'warehouse_unresolved' AND r ->> 'detail' ~ 'more than one', r::text);
  -- sold 2, installed 1
  b := itest.mkbooking(itest.v('I1')::uuid, 'installed', 2); PERFORM itest.mkpir(b, itest.v('I1')::uuid, 'RO-1004'); PERFORM itest.kv('b_part', b::text);
  PERFORM itest.asx('I1'); r := public.inv_installation_complete(b);
  PERFORM itest.res('E4.08 sold quantity is not trusted as installed: 2 sold, 1 confirmed -> pending "units_incomplete"', r ->> 'reason' = 'units_incomplete', r::text);
  -- the normal one-unit installation with a valid serial in the installer's single van
  b := itest.mkbooking(itest.v('I1')::uuid); PERFORM itest.mkpir(b, itest.v('I1')::uuid, 'RO-1005');
  PERFORM itest.asx('I1'); r := public.inv_installation_complete(b);
  PERFORM itest.res('E4.09 a valid installation posts one GIN with one line', r ->> 'status' = 'posted' AND (r ->> 'units')::int = 1, r::text);
  PERFORM itest.su();
  PERFORM itest.eq('E4.10 van stock 5 - 1 = 4; RO-1005 issued, RO-1006 untouched', $$SELECT itest.bal('RO-A', 7)::text || ',' || itest.sstate('RO-1005') || ',' || itest.sstate('RO-1006')$$, '4,issued@-,in_stock@7');
  PERFORM itest.eq('E4.11 pending items stay pending: 8 events pending, none counted as posted stock', $$SELECT count(*)::text FROM inventory.usage_event WHERE status = 'pending'$$, '8');
  PERFORM itest.eq('E4.12 balances never went negative; ledger agrees', $$SELECT (SELECT count(*) FROM inventory.balance WHERE on_hand < 0)::text || ',' || (SELECT count(*) FROM inventory.ledger_differences())::text$$, '0,0');
END $t$;

-- =============================================================================
-- E5. Reconciliation list, notification count, retry, dismiss
-- =============================================================================
DO $t$
DECLARE r jsonb; rid uuid; v jsonb;
BEGIN
  PERFORM itest.asx('S1');
  PERFORM itest.eq('E5.01 a manager of the warehouse sees the open reconciliations (in-app notification count)', $$SELECT (public.inv_recon_count() >= 5)::text$$, 'true');
  v := public.inv_recon_list('open', 100);
  PERFORM itest.res('E5.02 the list shows booking, installer, reason, units; no customer contact data', jsonb_array_length(v) >= 5 AND (v -> 0) ? 'booking_reference' AND (v -> 0) ? 'installer_name' AND NOT (v::text ~* 'phone|0500000000|email'), left(v::text, 200));
  PERFORM itest.asx('S3');
  PERFORM itest.eq('E5.03 a manager of ANOTHER warehouse does not see reconciliations of warehouse 7, only those with no warehouse yet', $$SELECT (SELECT count(*) FROM jsonb_array_elements(public.inv_recon_list('open', 100)) x WHERE (x ->> 'warehouse_id') = '7')::text$$, '0');
  PERFORM itest.asx('P');
  PERFORM itest.err('E5.04 an ordinary user cannot list reconciliations', $$SELECT public.inv_recon_list('open', 10)$$, 'forbidden');
  PERFORM itest.eq('E5.05 ... and the count is 0 for them', $$SELECT public.inv_recon_count()::text$$, '0');
  PERFORM itest.asx('I1');
  PERFORM itest.err('E5.06 the installer cannot list reconciliations or retry', $$SELECT public.inv_recon_list('open', 10)$$, 'forbidden');

  -- the warehouse is chosen by a manager (unresolved)
  PERFORM itest.su(); rid := (SELECT r.id FROM inventory.reconciliation r JOIN inventory.usage_event e ON e.id = r.usage_event_id WHERE e.booking_id = itest.v('b_nowh')::uuid AND r.status = 'open');
  PERFORM itest.asx('S1');
  PERFORM itest.err('E5.07 a manager cannot post from a warehouse they are not authorised for', format($$SELECT public.inv_recon_retry(%L, 8, false)$$, rid), 'forbidden');
  r := public.inv_recon_retry(rid, 7, false);
  PERFORM itest.res('E5.08 the manager picks the van; the retry posts one GIN', r ->> 'status' = 'posted' AND (r ->> 'warehouse_id')::int = 7, r::text);
  PERFORM itest.su();
  PERFORM itest.eq('E5.09 the reconciliation is resolved, the event is posted, stock 3 -> 2', format($$SELECT (SELECT status FROM inventory.reconciliation WHERE id = %L) || ',' || itest.ev(%L, 'status') || ',' || itest.bal('RO-A', 7)::text$$, rid, itest.v('b_nowh')), 'resolved,posted,3');
  PERFORM itest.asx('S1');
  PERFORM itest.err('E5.10 a closed reconciliation cannot be retried again', format($$SELECT public.inv_recon_retry(%L, 7, false)$$, rid), 'not_open');

  -- "stock received later" : the unknown serial is received, then the retry posts
  PERFORM itest.grn(7, ARRAY['NEVER-RECEIVED'], 'g-late');
  PERFORM itest.su(); rid := (SELECT r.id FROM inventory.reconciliation r JOIN inventory.usage_event e ON e.id = r.usage_event_id WHERE e.booking_id = itest.v('b_unk')::uuid AND r.status = 'open');
  PERFORM itest.asx('S2'); r := public.inv_recon_retry(rid, NULL, false);
  PERFORM itest.res('E5.11 after the stock is received, the SAME idempotency reference retries safely and posts once', r ->> 'status' = 'posted' AND NOT (r ->> 'replayed')::boolean, r::text);
  PERFORM itest.asx('I1'); r := public.inv_installation_complete(itest.v('b_unk')::uuid);
  PERFORM itest.res('E5.11b the installer re-submitting the PIR afterwards is just a replay', (r ->> 'replayed')::boolean, r::text);
  PERFORM itest.su();
  PERFORM itest.eq('E5.12 exactly one installation GIN for that booking', format($$SELECT count(*)::text FROM inventory.document WHERE source_id = %L$$, itest.v('b_unk')), '1');

  -- accept the smaller quantity
  PERFORM itest.su(); rid := (SELECT r.id FROM inventory.reconciliation r JOIN inventory.usage_event e ON e.id = r.usage_event_id WHERE e.booking_id = itest.v('b_part')::uuid AND r.status = 'open');
  PERFORM itest.asx('S1'); r := public.inv_recon_retry(rid, NULL, false);
  PERFORM itest.res('E5.13 a plain retry does not accept the smaller quantity', r ->> 'reason' = 'units_incomplete', r::text);
  r := public.inv_recon_retry(rid, NULL, true);
  PERFORM itest.res('E5.14 the manager confirms the smaller quantity: the validated unit posts', r ->> 'status' = 'posted' AND (r ->> 'units')::int = 1, r::text);

  -- dismiss: Master Admin only, with a reason
  PERFORM itest.su(); rid := (SELECT r.id FROM inventory.reconciliation r JOIN inventory.usage_event e ON e.id = r.usage_event_id WHERE e.booking_id = itest.v('b_miss')::uuid AND r.status = 'open');
  PERFORM itest.asx('S1'); PERFORM itest.err('E5.15 a manager cannot dismiss', format($$SELECT public.inv_recon_dismiss(%L, 'x')$$, rid), 'forbidden');
  PERFORM itest.asx('M'); PERFORM itest.err('E5.16 dismissing needs a reason', format($$SELECT public.inv_recon_dismiss(%L, ' ')$$, rid), 'reason_required');
  PERFORM itest.ok('E5.17 the Master Admin dismisses it with a reason', format($$SELECT public.inv_recon_dismiss(%L, 'installed from a different batch, handled manually')$$, rid));
  PERFORM itest.su();
  PERFORM itest.eq('E5.18 the event is dismissed, no stock moved for it', format($$SELECT itest.ev(%L, 'status')$$, itest.v('b_miss')), 'dismissed');
  PERFORM itest.asx('I1'); r := public.inv_installation_complete(itest.v('b_miss')::uuid);
  PERFORM itest.res('E5.19 a dismissed event stays dismissed on later PIR submissions', r ->> 'status' = 'dismissed', r::text);
  PERFORM itest.su();
  PERFORM itest.eq('E5.20 ledger and balances still agree', $$SELECT count(*)::text FROM inventory.ledger_differences()$$, '0');
END $t$;

-- =============================================================================
-- E6. A failure in the posting itself: PIR preserved, nothing half-posted, safe retry
-- =============================================================================
DO $t$
DECLARE b uuid; r jsonb; rid uuid; n0 bigint;
BEGIN
  PERFORM itest.su();
  CREATE FUNCTION itest.boom() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'simulated posting failure' USING HINT = 'posting_boom'; END $f$;
  b := itest.mkbooking(itest.v('I1')::uuid); PERFORM itest.mkpir(b, itest.v('I1')::uuid, 'RO-1002'); PERFORM itest.kv('b_boom', b::text);
  PERFORM itest.su(); n0 := itest.nledger();
  CREATE TRIGGER boom BEFORE INSERT ON inventory.ledger FOR EACH ROW EXECUTE FUNCTION itest.boom();
  PERFORM itest.asx('I1'); r := public.inv_installation_complete(b);
  PERFORM itest.res('E6.01 a failure while posting does not raise to the installer; it becomes a pending reconciliation', r ->> 'status' = 'pending' AND r ->> 'reason' = 'posting_boom', r::text);
  PERFORM itest.su();
  PERFORM itest.eq('E6.02 nothing half-posted: no installation document, no ledger line, serial still in stock',
    format($$SELECT (SELECT count(*) FROM inventory.document WHERE source_id = %L)::text || ',' || (itest.nledger() - %s)::text || ',' || itest.sstate('RO-1002')$$, b, n0), '0,0,in_stock@7');
  PERFORM itest.eq('E6.03 the usage event is pending with an open reconciliation', format($$SELECT itest.ev(%L, 'status') || ',' || (SELECT count(*) FROM inventory.reconciliation r JOIN inventory.usage_event e ON e.id = r.usage_event_id WHERE e.booking_id = %L AND r.status = 'open')::text$$, b, b), 'pending,1');
  DROP TRIGGER boom ON inventory.ledger;
  PERFORM itest.asx('I1'); r := public.inv_installation_complete(b);
  PERFORM itest.res('E6.04 the next call retries with the same reference and posts exactly once', r ->> 'status' = 'posted', r::text);
  PERFORM itest.su();
  PERFORM itest.eq('E6.05 one document, one ledger line, reconciliation resolved', format($$SELECT (SELECT count(*) FROM inventory.document WHERE source_id = %L)::text || ',' || (itest.nledger() - %s)::text || ',' ||
        (SELECT r.status FROM inventory.reconciliation r JOIN inventory.usage_event e ON e.id = r.usage_event_id WHERE e.booking_id = %L)$$, b, n0, b), '1,1,resolved');
END $t$;

-- =============================================================================
-- E7. The gate: automatic approval exists only inside the installation process
-- =============================================================================
DO $t$
DECLARE d uuid; g uuid;
BEGIN
  PERFORM itest.su();
  -- an installation draft exists only for a booking; build one by hand (as the owner) to attack the guards
  d := gen_random_uuid();
  SET LOCAL ROLE inventory_owner;
  INSERT INTO inventory.document (id, doc_type, doc_no, status, from_warehouse_id, issue_kind, source_type, source_id, posting_key, request_hash, created_by)
  SELECT d, 'GIN', 'GIN-ATTACK-1', 'draft', 7, 'installation', 'installation', b.id, 'install:' || b.id::text || 'x', 'h', itest.v('I1')::uuid FROM public.bookings b LIMIT 1;
  PERFORM itest.res('E7.00 (setup) an installation draft was written by the owner', true, '');
  RESET ROLE;
  PERFORM itest.err('E7.01 gate open but not inside the process: submitting an installation document is refused', format($$SET LOCAL ROLE inventory_owner; UPDATE inventory.document SET status = 'submitted', submitted_by = %L, submitted_at = now() WHERE id = %L$$, itest.v('I1'), d), 'installation_gin_disabled');
  PERFORM itest.su();
  PERFORM itest.err('E7.02 ... and a system approval cannot be written (not submitted / gate)', format($$SET LOCAL ROLE inventory_owner; INSERT INTO inventory.approval (document_id, decision, decided_by, decided_via) VALUES (%L, 'approved', %L, 'system')$$, d, itest.v('I1')), 'not_submitted');
  -- a manual GIN: system approval refused, even with the gate open
  PERFORM itest.asx('S1');
  g := (public.inv_doc_save('e7-gin', NULL, 'GIN', jsonb_build_object('from_warehouse_id', 7, 'recipient_name', 'Z'), jsonb_build_array(jsonb_build_object('item_id', itest.v('i_ro'), 'qty', 1, 'serial_no', 'RO-1003'))) ->> 'id')::uuid;
  PERFORM public.inv_doc_submit(g);
  PERFORM itest.su();
  PERFORM itest.err('E7.03 a manual document can never be approved by "system", even with the gate open', format($$SET LOCAL ROLE inventory_owner; INSERT INTO inventory.approval (document_id, decision, decided_by, decided_via) VALUES (%L, 'approved', %L, 'system')$$, g, itest.v('M')), 'system_approval_denied');
  PERFORM itest.asx('S1'); PERFORM itest.err('E7.04 v153: the creator (a manager) still cannot approve a manual GIN', format($$SELECT public.inv_doc_decide(%L, 'approved', NULL, NULL)$$, g), 'master_only');
  PERFORM itest.asx('M'); PERFORM itest.err('E7.05 an installation document cannot be decided through the manual approval RPC', format($$SELECT public.inv_doc_decide(%L, 'approved', NULL, NULL)$$, d), 'not_found');
  PERFORM itest.err('E7.06 ... nor posted through the manual posting RPC', format($$SELECT public.inv_doc_post(%L, NULL)$$, d), 'No such document');
  -- gate closed: even the full process refuses
  PERFORM itest.gate(false);
  PERFORM itest.err('E7.07 gate closed: the installation document cannot move even as the owner', format($$SET LOCAL ROLE inventory_owner; UPDATE inventory.document SET status = 'submitted', submitted_by = %L, submitted_at = now() WHERE id = %L$$, itest.v('I1'), d), 'installation_gin_disabled');
  PERFORM itest.su();
  PERFORM itest.su();
  PERFORM itest.res('E7.08 (setup) an open reconciliation exists for the retry test', EXISTS (SELECT 1 FROM inventory.reconciliation WHERE status = 'open'), '');
  PERFORM itest.kv('open_recon', (SELECT id::text FROM inventory.reconciliation WHERE status = 'open' LIMIT 1));
  PERFORM itest.asx('S1');
  PERFORM itest.err('E7.09 retry with the switch off is refused (no stock is posted while it is off)', format($$SELECT public.inv_recon_retry(%L, 7, false)$$, itest.v('open_recon')), 'switched off');
END $t$;

-- =============================================================================
-- E8. Privileges and surface
-- =============================================================================
DO $t$
BEGIN
  PERFORM itest.su();
  PERFORM itest.eq('E8.01 the 5 new wrappers: SECURITY DEFINER, owner postgres, search_path pinned, authenticated yes, anon no',
    $$SELECT count(*)::text FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN ('inv_installation_complete','inv_recon_list','inv_recon_count','inv_recon_retry','inv_recon_dismiss')
        AND p.prosecdef AND p.proowner = 'postgres'::regrole AND EXISTS (SELECT 1 FROM unnest(p.proconfig) c WHERE c = 'search_path=""')
        AND has_function_privilege('authenticated', p.oid, 'EXECUTE') AND NOT has_function_privilege('anon', p.oid, 'EXECUTE')$$, '5');
  PERFORM itest.eq('E8.02 no new wrapper takes an actor, e-mail or user argument (identity comes from the session)',
    $$SELECT count(*)::text FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN ('inv_installation_complete','inv_recon_list','inv_recon_count','inv_recon_retry','inv_recon_dismiss')
        AND (SELECT bool_or(a ~* '(actor|email|user|installer|decided|resolved_by)') FROM unnest(coalesce(p.proargnames, ARRAY[]::text[])) a)$$, '0');
  PERFORM itest.eq('E8.03 browser roles cannot execute install_run, the api_* functions or the gate helpers',
    $$SELECT count(*)::text FROM pg_proc p WHERE p.pronamespace = 'inventory'::regnamespace AND p.proname IN ('install_run','install_enabled','install_gate_open','recon_open','recon_visible','api_installation_complete','api_recon_list','api_recon_count','api_recon_retry','api_recon_dismiss')
        AND (has_function_privilege('authenticated', p.oid, 'EXECUTE') OR has_function_privilege('anon', p.oid, 'EXECUTE') OR has_function_privilege('service_role', p.oid, 'EXECUTE'))$$, '0');
  PERFORM itest.eq('E8.04 browser roles have no privilege on the new tables',
    $$SELECT count(*)::text FROM (VALUES ('inventory.usage_event'), ('inventory.reconciliation')) t(n), unnest(ARRAY['anon','authenticated','service_role']) r
       WHERE has_table_privilege(r, t.n, 'SELECT') OR has_table_privilege(r, t.n, 'INSERT') OR has_table_privilege(r, t.n, 'UPDATE') OR has_table_privilege(r, t.n, 'DELETE')$$, '0');
  PERFORM itest.eq('E8.05 the owner role has no WRITE grant on any H2O booking table (read-only, column-scoped)',
    $$SELECT count(*)::text FROM (VALUES ('public.bookings'), ('public.inspection_reports'), ('public.installers'), ('public.booking_items')) t(n)
       WHERE has_table_privilege('inventory_owner', t.n, 'INSERT') OR has_table_privilege('inventory_owner', t.n, 'UPDATE') OR has_table_privilege('inventory_owner', t.n, 'DELETE') OR has_table_privilege('inventory_owner', t.n, 'SELECT')$$, '0');
  PERFORM itest.asx('P');
  PERFORM itest.err('E8.06 a browser user cannot read the usage table directly', $$SELECT * FROM inventory.usage_event$$, 'permission denied');
  PERFORM itest.su();
  PERFORM itest.eq('E8.07 the real switch is still OFF in the database (tests only opened it inside a rolled-back transaction)', $$SELECT (NOT install_auto_gin)::text FROM inventory.setting$$, 'true');
  PERFORM itest.eq('E8.08 no table, trigger or cron job was added to bookings or inspection_reports',
    $$SELECT count(*)::text FROM pg_trigger t WHERE t.tgrelid IN ('public.bookings'::regclass, 'public.inspection_reports'::regclass, 'public.installers'::regclass, 'public.booking_items'::regclass)
        AND NOT t.tgisinternal AND t.tgfoid IN (SELECT p.oid FROM pg_proc p WHERE p.pronamespace = 'inventory'::regnamespace)$$, '0');
  PERFORM itest.eq('E8.09 audit log captured usage events and reconciliations', $$SELECT (count(DISTINCT table_name) = 2)::text FROM inventory.audit_log WHERE table_name IN ('usage_event', 'reconciliation')$$, 'true');
END $t$;


-- =============================================================================
-- B. v152: central booking assignment - stock check and source warehouse (information only, no reservation)
-- =============================================================================
DO $t$
DECLARE b uuid; b2 uuid; r jsonb;
BEGIN
  PERFORM itest.su();
  PERFORM itest.kv('b_led0', itest.nledger()::text); PERFORM itest.kv('b_bal1', itest.bal('RO-A', 1)::text); PERFORM itest.kv('b_bal7', itest.bal('RO-A', 7)::text);
  b := itest.mkbooking(itest.v('I1')::uuid, 'upcoming', 2); PERFORM itest.kv('b_stock', b::text);
  b2 := itest.mkbooking(NULL, 'upcoming', 1); PERFORM itest.kv('b_stock2', b2::text);
  PERFORM itest.asx('S1');
  r := public.inv_booking_stock(b);
  PERFORM itest.res('B1.01 a manager sees the product the booking needs, mapped to the inventory item, with the quantity required',
    jsonb_array_length(r -> 'lines') = 1 AND (r -> 'lines' -> 0 ->> 'required')::numeric = 2 AND r -> 'lines' -> 0 ->> 'sku' = 'RO-A' AND (r -> 'lines' -> 0 ->> 'tracked')::boolean, left(r::text, 300));
  PERFORM itest.res('B1.02 availability is listed per AUTHORISED warehouse only (S1: Main + van; shortage only if they hold less than the 2 required)',
    (r -> 'lines' -> 0 ->> 'total_available')::numeric = itest.v('b_bal1')::numeric + itest.v('b_bal7')::numeric
    AND (r -> 'lines' -> 0 ->> 'shortage')::numeric = greatest(2 - (itest.v('b_bal1')::numeric + itest.v('b_bal7')::numeric), 0) AND jsonb_array_length(r -> 'lines' -> 0 -> 'warehouses') = 2, r -> 'lines' -> 0 ->> 'total_available');
  PERFORM itest.res('B1.03 no customer data is returned', r::text NOT ILIKE '%Test Customer%' AND r::text NOT ILIKE '%0500000000%', '');
  PERFORM itest.asx('S3');
  r := public.inv_booking_stock(b);
  PERFORM itest.res('B1.04 another manager (only warehouse 8, empty) sees a SHORTAGE of 2 and only their own warehouse',
    (r -> 'lines' -> 0 ->> 'shortage')::numeric = 2 AND jsonb_array_length(r -> 'lines' -> 0 -> 'warehouses') = 1, left((r -> 'lines' -> 0)::text, 250));
  PERFORM itest.asx('P');
  PERFORM itest.err('B1.05 a user without an inventory role cannot use it', format($$SELECT public.inv_booking_stock(%L)$$, b), 'forbidden');
  SET LOCAL ROLE anon;
  PERFORM itest.err('B1.06 anonymous callers cannot', format($$SELECT public.inv_booking_stock(%L)$$, b), 'permission denied');
  PERFORM itest.asx('S1');
  PERFORM itest.err('B1.07 an unknown booking is reported', $$SELECT public.inv_booking_stock(gen_random_uuid())$$, 'not_found');

  -- choosing the source
  PERFORM itest.ok('B2.01 S1 chooses the van (7) as the source for the booking', format($$SELECT public.inv_set_booking_source(%L, 7, 'nearest to the customer')$$, b));
  PERFORM itest.eq('B2.02 the choice is shown', format($$SELECT (public.inv_booking_stock(%L) ->> 'selected_warehouse_id')$$, b), '7');
  PERFORM itest.su();
  PERFORM itest.eq('B2.03 nothing was reserved: balances are unchanged and no ledger line was written', $$SELECT (itest.bal('RO-A', 7) - itest.v('b_bal7')::numeric)::text || ',' || (itest.nledger() - itest.v('b_led0')::bigint)::text$$, '0,0');
  PERFORM itest.asx('S3');
  PERFORM itest.err('B2.04 a manager cannot choose a warehouse they are not assigned to', format($$SELECT public.inv_set_booking_source(%L, 7, 'x')$$, b), 'forbidden');
  PERFORM itest.err('B2.05 ... nor change a choice made at a warehouse they cannot use', format($$SELECT public.inv_set_booking_source(%L, 8, 'x')$$, b), 'forbidden');
  PERFORM itest.ok('B2.06 a shortage does not stop a choice (warehouse 8 is empty)', format($$SELECT public.inv_set_booking_source(%L, 8, 'will be restocked')$$, b2));
  PERFORM itest.asx('S1');
  PERFORM itest.err('B2.07 a reason is required', format($$SELECT public.inv_set_booking_source(%L, 1, '')$$, b), 'reason');
  PERFORM itest.asx('M');
  PERFORM itest.err('B2.08 a warehouse without stock handling is refused', format($$SELECT public.inv_set_booking_source(%L, 3, 'x')$$, b), 'warehouse_not_stock');
  PERFORM itest.asx('S1');
  PERFORM itest.ok('B2.09 the choice can be changed to another assigned warehouse', format($$SELECT public.inv_set_booking_source(%L, 1, 'changed')$$, b));
  PERFORM itest.ok('B2.10 and cleared', format($$SELECT public.inv_set_booking_source(%L, NULL, 'not decided yet')$$, b));
  PERFORM itest.ok('B2.11 chosen again for the next checks', format($$SELECT public.inv_set_booking_source(%L, 1, 'main')$$, b));
  PERFORM itest.asx('P');
  PERFORM itest.err('B2.12 an ordinary user cannot choose', format($$SELECT public.inv_set_booking_source(%L, 1, 'x')$$, b), 'forbidden');
  PERFORM itest.own();
  PERFORM itest.eq('B2.13 the choice lives in a private table and is audited', $$SELECT ((SELECT count(*) FROM inventory.booking_source) >= 2 AND (SELECT count(*) FROM inventory.audit_log WHERE table_name = 'booking_source') >= 4)::text$$, 'true');
  PERFORM itest.su();
  PERFORM itest.asx('A');
  PERFORM itest.err('B2.14 browser roles cannot read the table', $$SELECT * FROM inventory.booking_source$$, 'permission denied');
  PERFORM itest.su();
  PERFORM itest.ok('B2.15 booking assignment itself is unaffected: the booking row can still be updated by the existing H2O path (service level here)',
    format($$UPDATE public.bookings SET installer_id = %L WHERE id = %L$$, itest.v('I2'), b2));
END $t$;

-- the chosen source is what the (disabled-by-default) installation posting uses
DO $t$
DECLARE b uuid; r jsonb;
BEGIN
  b := itest.v('b_stock')::uuid;
  PERFORM itest.su();
  UPDATE public.bookings SET installer_id = itest.v('I1')::uuid, status = 'installed', product_qty = 1 WHERE id = b;
  PERFORM itest.mkpir(b, itest.v('I1')::uuid, 'RO-2001');
  PERFORM itest.gate(true);
  PERFORM itest.asx('I1');
  r := public.inv_installation_complete(b);
  PERFORM itest.res('B3.01 the unit is deducted from the CHOSEN warehouse (Main), not from the installer''s van assignment',
    r ->> 'status' = 'posted' AND (r ->> 'warehouse_id')::int = 1, r::text);
  PERFORM itest.su();
  PERFORM itest.eq('B3.02 Main fell by one, the van is untouched, the serial is issued', $$SELECT (itest.v('b_bal1')::numeric - itest.bal('RO-A', 1))::text || ',' || (itest.bal('RO-A', 7) - itest.v('b_bal7')::numeric)::text || ',' || itest.sstate('RO-2001')$$, '1,0,issued@-');
  PERFORM itest.asx('S1');
  PERFORM itest.err('B3.03 once posted the source cannot be changed', format($$SELECT public.inv_set_booking_source(%L, 7, 'x')$$, b), 'already_posted');
  PERFORM itest.gate(false);
  PERFORM itest.su();
  PERFORM itest.eq('B3.04 the switch is closed again', $$SELECT (NOT install_auto_gin)::text FROM inventory.setting$$, 'true');
END $t$;

-- =============================================================================
-- R. v152: Master-authorised reversal of a posted GRN / GIN (independent approval, append-only ledger)
-- =============================================================================
DO $t$
DECLARE v jsonb; g uuid; rv uuid; n0 bigint;
BEGIN
  PERFORM itest.grn(1, ARRAY['RV-1', 'RV-2'], 'g-rev');
  PERFORM itest.su();
  g := (SELECT id FROM inventory.document WHERE posting_key LIKE 'doc:GRN:%:g-rev');
  PERFORM itest.kv('g_rev', g::text);
  PERFORM itest.eq('R1.01 setup: Main holds the two new serials', $$SELECT itest.sstate('RV-1') || ',' || itest.sstate('RV-2')$$, 'in_stock@1,in_stock@1');
  PERFORM itest.asx('S1');
  PERFORM itest.err('R1.02 a warehouse manager cannot request a reversal', format($$SELECT public.inv_reversal_request(%L, 'wrong supplier')$$, g), 'forbidden');
  PERFORM itest.asx('M');
  PERFORM itest.err('R1.03 a reason is required', format($$SELECT public.inv_reversal_request(%L, '')$$, g), 'reason');
  v := public.inv_reversal_request(g, 'received from the wrong supplier');
  rv := (v ->> 'id')::uuid; PERFORM itest.kv('rv', rv::text);
  PERFORM itest.res('R1.04 the Master Admin requests the reversal: a numbered, submitted document mirroring the 2 lines', v ->> 'doc_no' ~ '^GIN-' AND (v ->> 'lines')::int = 2, v::text);
  PERFORM itest.su();
  PERFORM itest.eq('R1.05 nothing moved yet', $$SELECT itest.bal('RO-A', 1)::text$$, '3');
  PERFORM itest.asx('M');
  PERFORM itest.err('R1.06 the Master Admin cannot approve their own request (independent approval is kept)', format($$SELECT public.inv_doc_decide(%L, 'approved', NULL, NULL)$$, rv), 'own_request');
  PERFORM itest.err('R1.07 and cannot post it before it is approved', format($$SELECT public.inv_reversal_post(%L)$$, rv), 'not_approved');
  PERFORM itest.asx('S1');
  PERFORM itest.err('R1.08 an ordinary manager cannot post a reversal even when approved', format($$SELECT public.inv_reversal_post(%L)$$, rv), 'forbidden');
  PERFORM itest.asx('S2');
  PERFORM itest.err('R1.08b v153: a manager (even of that warehouse) cannot approve a reversal: only a Master Admin', format($$SELECT public.inv_doc_decide(%L, 'approved', NULL, NULL)$$, rv), 'master_only');
  PERFORM itest.asx('M2');
  PERFORM itest.ok('R1.09 v153: a DIFFERENT Master Admin approves it', format($$SELECT public.inv_doc_decide(%L, 'approved', NULL, NULL)$$, rv));
  PERFORM itest.err('R1.10 the normal posting path cannot post a reversal (it must name the lines it reverses)', format($$SELECT public.inv_doc_post(%L, NULL)$$, rv), 'reversal');
  PERFORM itest.asx('M');
  PERFORM itest.su(); n0 := itest.nledger(); PERFORM itest.asx('M');
  PERFORM itest.ok('R1.11 the Master Admin posts the reversal', format($$SELECT public.inv_reversal_post(%L)$$, rv));
  PERFORM itest.su();
  PERFORM itest.eq('R1.12 stock is back: Main 3 -> 1, both serials registered again (not invented, not deleted)', $$SELECT itest.bal('RO-A', 1)::text || ',' || itest.sstate('RV-1') || ',' || itest.sstate('RV-2')$$, '1,registered@-,registered@-');
  PERFORM itest.eq('R1.13 two NEW ledger lines were added; the original lines are untouched', format($$SELECT ((itest.nledger() - %s) = 2 AND (SELECT count(*) FROM inventory.ledger WHERE document_id = %L) = 2
        AND (SELECT count(*) FROM inventory.ledger WHERE reverses_id IN (SELECT id FROM inventory.ledger WHERE document_id = %L)) = 2)::text$$, n0, g, g), 'true');
  PERFORM itest.eq('R1.14 the original document is marked reversed', format($$SELECT status FROM inventory.document WHERE id = %L$$, g), 'reversed');
  PERFORM itest.eq('R1.15 ledger and balances still agree', $$SELECT count(*)::text FROM inventory.ledger_differences()$$, '0');
  PERFORM itest.asx('M');
  PERFORM itest.su(); n0 := itest.nledger(); PERFORM itest.asx('M');
  PERFORM itest.ok('R1.16 posting the reversal again is a replay', format($$SELECT public.inv_reversal_post(%L)$$, rv));
  PERFORM itest.su();
  PERFORM itest.eq('R1.17 ... that writes nothing', format($$SELECT (itest.nledger() - %s)::text$$, n0), '0');
  PERFORM itest.asx('M');
  PERFORM itest.err('R1.18 the same document cannot be reversed twice', format($$SELECT public.inv_reversal_request(%L, 'again')$$, g), 'already_reversed');
  PERFORM itest.err('R1.19 a reversal cannot itself be reversed', format($$SELECT public.inv_reversal_request(%L, 'x')$$, rv), 'is_reversal');
  PERFORM itest.su(); PERFORM itest.kv('draft_doc', coalesce((SELECT id::text FROM inventory.document WHERE status IN ('draft', 'submitted', 'approved') AND doc_type IN ('GRN', 'GIN') AND reverses_id IS NULL LIMIT 1), gen_random_uuid()::text)); PERFORM itest.asx('M');
  PERFORM itest.err('R1.20 a document that is not posted cannot be reversed', $$SELECT public.inv_reversal_request(itest.v('draft_doc')::uuid, 'x')$$, 'not_');
END $t$;

DO $t$
DECLARE v jsonb; g uuid; rv uuid; k jsonb;
BEGIN
  -- a receipt whose stock has already left cannot be reversed
  PERFORM itest.grn(1, ARRAY['RV-3'], 'g-rev3');
  PERFORM itest.su();
  g := (SELECT id FROM inventory.document WHERE posting_key LIKE 'doc:GRN:%:g-rev3');
  PERFORM itest.asx('S1');
  v := public.inv_doc_save('gin-rv3', NULL, 'GIN', jsonb_build_object('from_warehouse_id', 1, 'recipient_name', 'Customer X'), jsonb_build_array(jsonb_build_object('item_id', itest.v('i_ro'), 'qty', 1, 'serial_no', 'RV-3')));
  PERFORM public.inv_doc_submit((v ->> 'id')::uuid);
  PERFORM itest.asx('M'); PERFORM public.inv_doc_decide((v ->> 'id')::uuid, 'approved', NULL, NULL); PERFORM public.inv_doc_post((v ->> 'id')::uuid, NULL);
  PERFORM itest.su(); PERFORM itest.kv('gin_rv3', v ->> 'id');
  PERFORM itest.eq('R2.01 setup: the serial left in an issue', $$SELECT itest.sstate('RV-3')$$, 'issued@-');
  PERFORM itest.asx('M');
  v := public.inv_reversal_request(g, 'attempt after the unit was issued'); rv := (v ->> 'id')::uuid;
  PERFORM itest.asx('M2'); PERFORM public.inv_doc_decide(rv, 'approved', NULL, NULL);
  PERFORM itest.asx('M');
  PERFORM itest.err('R2.02 the engine refuses to reverse a receipt whose unit has moved on', format($$SELECT public.inv_reversal_post(%L)$$, rv), 'serial_moved_since');
  PERFORM itest.su();
  PERFORM itest.eq('R2.03 nothing changed', format($$SELECT (SELECT status FROM inventory.document WHERE id = %L) || ',' || itest.sstate('RV-3')$$, g), 'posted,issued@-');

  -- reversing an issue puts the unit back into the same warehouse; the Delivery Note is untouched
  PERFORM itest.asx('M');
  k := public.inv_reversal_request(itest.v('gin_rv3')::uuid, 'goods returned by the customer');
  PERFORM itest.res('R3.01 reversal of a GIN is a GRN-type document', k ->> 'doc_no' ~ '^GRN-', k::text);
  PERFORM itest.asx('M2'); PERFORM public.inv_doc_decide((k ->> 'id')::uuid, 'approved', NULL, NULL);
  PERFORM itest.asx('M'); PERFORM public.inv_reversal_post((k ->> 'id')::uuid);
  PERFORM itest.su();
  PERFORM itest.eq('R3.02 the unit is back in Main and the issue is marked reversed', format($$SELECT itest.sstate('RV-3') || ',' || (SELECT status FROM inventory.document WHERE id = %L)$$, itest.v('gin_rv3')), 'in_stock@1,reversed');
  PERFORM itest.eq('R3.03 the Delivery Note of the issue still exists (append-only)', format($$SELECT count(*)::text FROM inventory.delivery_note WHERE gin_id = %L$$, itest.v('gin_rv3')), '1');
  PERFORM itest.eq('R3.04 ledger and balances agree', $$SELECT count(*)::text FROM inventory.ledger_differences()$$, '0');
  -- transfer movements are never reversed this way
  PERFORM itest.su(); PERFORM itest.kv('xfer_doc', coalesce((SELECT id::text FROM inventory.document WHERE source_type = 'transfer' AND doc_type = 'GIN' LIMIT 1), gen_random_uuid()::text)); PERFORM itest.asx('M');
  PERFORM itest.err('R3.05 a transfer movement cannot be reversed (transfer back instead)', $$SELECT public.inv_reversal_request(itest.v('xfer_doc')::uuid, 'x')$$, 'not_found');
END $t$;

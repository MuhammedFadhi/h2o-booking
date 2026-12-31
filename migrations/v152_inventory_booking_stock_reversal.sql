-- v152: booking stock check + source warehouse selection, and Master-authorised reversals.
-- Requires v145-v151. Undo: v152_inventory_booking_stock_reversal_undo.sql.
--
--   * Central booking assignment (NO reservation, NO blocking):
--       - inv_booking_stock(booking): the products the booking needs (booking items, else the booking's product), mapped to
--         inventory items, with the available quantity per AUTHORISED warehouse and any shortage. Informational only: a shortage
--         never prevents assigning a technician or anything else about the booking.
--       - inv_set_booking_source(booking, warehouse, reason): remembers which warehouse the units will come from. Stored in a private
--         table; nothing is reserved and no stock moves. install_run (v150) uses this choice in preference to the installer's own
--         assignment when the installation is recorded (the automatic switch itself stays closed).
--       - new configurable actions booking.stock_view and booking.source_select (Warehouse Manager default: assigned warehouses).
--   * Reversal of a POSTED manual GRN / GIN (and of an installation GIN):
--       - inv_reversal_request(doc, reason): Master Admin only. Creates a submitted reversal document that mirrors the original
--         ledger lines. It needs the SAME independent approval as any manual document: a different, authorised person approves it
--         with inv_doc_decide. The Master Admin cannot approve their own request.
--       - inv_reversal_post(doc): Master Admin only. Posts the approved reversal through the engine: new ledger lines that name the
--         lines they reverse. Nothing is edited or deleted; the original becomes 'reversed'. A GRN whose stock was already used,
--         or a serial that moved since, cannot be reversed (the engine refuses).
--       Transfer movements are NOT reversible this way (the engine refuses): returns use a transfer back along a connection.

DO $pre$
BEGIN
  IF to_regclass('inventory.warehouse_route') IS NULL OR to_regprocedure('inventory.install_run(uuid,uuid,text,boolean,integer,boolean)') IS NULL THEN
    RAISE EXCEPTION 'v152 prerequisites missing' USING HINT = 'Apply v145-v151 first. Nothing was changed.';
  END IF;
END
$pre$;

SET LOCAL ROLE inventory_owner;

-- ---- 1. chosen source warehouse per booking ---------------------------------------
CREATE TABLE IF NOT EXISTS inventory.booking_source (
  booking_id   uuid PRIMARY KEY REFERENCES public.bookings (id) ON DELETE CASCADE,
  warehouse_id integer NOT NULL REFERENCES public.warehouses (id) ON DELETE RESTRICT,
  selected_by  uuid NOT NULL,
  selected_at  timestamptz NOT NULL DEFAULT now()
);
DROP TRIGGER IF EXISTS audit ON inventory.booking_source;
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON inventory.booking_source FOR EACH ROW EXECUTE FUNCTION inventory.audit_row();
ALTER TABLE inventory.booking_source ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON inventory.booking_source FROM PUBLIC, anon, authenticated, service_role;

INSERT INTO inventory.permission_rule (action, role, scope, configurable, allowed_scopes, note) VALUES
  ('booking.stock_view',    'master_admin',      'all',      true, ARRAY['all','assigned','none'], 'PROPOSED default, pending management confirmation'),
  ('booking.stock_view',    'warehouse_manager', 'assigned', true, ARRAY['all','assigned','none'], 'PROPOSED default, pending management confirmation'),
  ('booking.source_select', 'master_admin',      'all',      true, ARRAY['all','assigned','none'], 'PROPOSED default, pending management confirmation'),
  ('booking.source_select', 'warehouse_manager', 'assigned', true, ARRAY['all','assigned','none'], 'PROPOSED default, pending management confirmation')
ON CONFLICT (action, role) DO NOTHING;

-- ---- 2. installation: prefer the source chosen at assignment ------------------------
CREATE OR REPLACE FUNCTION inventory.install_run(p_booking uuid, p_caller uuid, p_email text, p_manager boolean, p_wh integer, p_partial boolean) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  b record; ev inventory.usage_event; v_units jsonb; v_n_applicable integer; v_n_missing integer; v_n_dup integer; v_wh integer;
  v_hash text; v_expected numeric; v_models text[]; u record; v_prob_code text; v_prob text; v_whs integer[]; v_doc jsonb; v_gin uuid; v_gin_no text;
  v_line uuid; v_i integer := 0; v_serial uuid; v_entries jsonb := '[]'::jsonb; v_res jsonb; v_hint text; v_msg text;
BEGIN
  PERFORM inventory.assert_owner();
  PERFORM pg_advisory_xact_lock(hashtextextended('inventory.install:' || p_booking::text, 0));
  SELECT bk.id, bk.installer_id, bk.status, bk.product_model, bk.product_qty, bk.booking_reference, bk.customer_name
    INTO b FROM public.bookings bk WHERE bk.id = p_booking;

  -- the units the validated, SUBMITTED installation PIRs say were installed (by the booking's own installer)
  SELECT coalesce(jsonb_agg(jsonb_build_object('pir_id', x.pir_id, 'model', x.model, 'item_id', x.item_id, 'serial_no', x.serial_no) ORDER BY x.serial_no, x.pir_id), '[]'::jsonb),
         count(*) FILTER (WHERE x.item_id IS NOT NULL),
         count(*) FILTER (WHERE x.item_id IS NOT NULL AND x.serial_no IS NULL),
         array_agg(DISTINCT lower(x.model)) FILTER (WHERE x.item_id IS NOT NULL)
    INTO v_units, v_n_applicable, v_n_missing, v_models
    FROM (
      SELECT DISTINCT ON (coalesce(upper(nullif(btrim(r.serial_no), '')), r.id::text), i.id)
             r.id AS pir_id, btrim(r.ro_model) AS model, i.id AS item_id, nullif(btrim(r.serial_no), '') AS serial_no
        FROM public.inspection_reports r
        LEFT JOIN public.product_models m ON lower(btrim(m.model_name)) = lower(btrim(r.ro_model))
        LEFT JOIN inventory.item i ON i.product_model_id = m.id AND i.kind = 'product' AND i.is_active AND i.stock_enabled AND i.auto_install_deduct AND i.tracking = 'serial'
       WHERE r.booking_id = b.id AND r.installer_id = b.installer_id AND r.status = 'submitted' AND r.visit_type = 'installation'
       ORDER BY coalesce(upper(nullif(btrim(r.serial_no), '')), r.id::text), i.id, r.submitted_at DESC NULLS LAST, r.id
    ) x;

  IF v_n_applicable = 0 THEN        -- relocation / service / a model that inventory does not manage: nothing to do, nothing recorded
    RETURN jsonb_build_object('recorded', false, 'reason', 'not_applicable');
  END IF;

  SELECT count(*) INTO v_n_dup FROM (SELECT upper(e ->> 'serial_no') s FROM jsonb_array_elements(v_units) e WHERE e ->> 'item_id' IS NOT NULL AND e ->> 'serial_no' IS NOT NULL
                                      GROUP BY 1 HAVING count(*) > 1) q;
  v_hash := md5(coalesce((SELECT string_agg(upper(e ->> 'serial_no'), ',' ORDER BY upper(e ->> 'serial_no')) FROM jsonb_array_elements(v_units) e WHERE e ->> 'item_id' IS NOT NULL), ''));

  SELECT * INTO ev FROM inventory.usage_event WHERE booking_id = b.id;
  IF FOUND THEN
    IF ev.status = 'posted' THEN                 -- replay: never a second deduction (also installed -> completed)
      IF ev.units_hash IS DISTINCT FROM v_hash THEN
        PERFORM inventory.recon_open(ev.id, 'changed_after_posting',
          'The PIR now lists different serial numbers than the ones already deducted. No stock was changed; correct it with an authorised reversal/return.', ev.source_warehouse_id);
      END IF;
      RETURN jsonb_build_object('recorded', true, 'status', 'posted', 'replayed', true, 'gin_doc_no', (SELECT doc_no FROM inventory.document WHERE id = ev.gin_id),
                                'changed_after_posting', ev.units_hash IS DISTINCT FROM v_hash);
    ELSIF ev.status = 'dismissed' THEN
      RETURN jsonb_build_object('recorded', true, 'status', 'dismissed', 'replayed', true);
    END IF;
    UPDATE inventory.usage_event SET units = v_units, attempts = attempts + 1, last_attempt_at = now() WHERE id = ev.id RETURNING * INTO ev;
  ELSE
    INSERT INTO inventory.usage_event (posting_key, booking_id, booking_reference, installer_id, status, units, attempts, last_attempt_at)
    VALUES ('install:' || b.id::text, b.id, b.booking_reference, b.installer_id, 'pending', v_units, 1, now()) RETURNING * INTO ev;
  END IF;

  -- ---- validation: the first problem becomes the reconciliation reason --------
  v_prob_code := NULL;
  IF v_n_missing > 0 THEN
    v_prob_code := 'serial_missing'; v_prob := format('%s installed unit(s) in the PIR have no serial number. Serial numbers are never invented; correct the PIR.', v_n_missing);
  ELSIF v_n_dup > 0 THEN
    v_prob_code := 'serial_duplicate'; v_prob := 'The same serial number appears more than once for this booking.';
  END IF;

  IF v_prob_code IS NULL AND NOT coalesce(p_partial, false) THEN        -- sold quantity is a check, never the source of truth (D-rule)
    v_expected := coalesce((SELECT sum(bi.qty) FROM public.booking_items bi WHERE bi.booking_id = b.id AND lower(btrim(bi.product_model)) = ANY (v_models)),
                           CASE WHEN lower(btrim(coalesce(b.product_model, ''))) = ANY (v_models) THEN b.product_qty END);
    IF v_expected IS NOT NULL AND v_n_applicable < v_expected THEN
      v_prob_code := 'units_incomplete';
      v_prob := format('The booking has %s unit(s) of this product but only %s installed unit(s) are confirmed in submitted PIRs. A manager can confirm the smaller quantity.', trim_scale(v_expected), v_n_applicable);
    END IF;
  END IF;

  IF v_prob_code IS NULL THEN                                            -- source warehouse: never guessed (D4)
    IF p_wh IS NOT NULL THEN
      v_wh := p_wh;
    ELSIF EXISTS (SELECT 1 FROM inventory.booking_source s WHERE s.booking_id = b.id) THEN        -- chosen at booking assignment (v152)
      SELECT s.warehouse_id INTO v_wh FROM inventory.booking_source s WHERE s.booking_id = b.id;
    ELSE
      SELECT array_agg(a.warehouse_id) INTO v_whs FROM inventory.warehouse_assignment a JOIN public.warehouses w ON w.id = a.warehouse_id
       WHERE a.user_id = b.installer_id AND a.ended_at IS NULL AND w.is_active AND w.stock_enabled;
      IF coalesce(array_length(v_whs, 1), 0) = 1 THEN v_wh := v_whs[1];
      ELSE
        v_prob_code := 'warehouse_unresolved';
        v_prob := CASE WHEN coalesce(array_length(v_whs, 1), 0) = 0 THEN 'The installer has no stock warehouse assigned.' ELSE 'The installer is assigned to more than one stock warehouse.' END
                  || ' A manager must choose the warehouse the units came from.';
      END IF;
    END IF;
    IF v_prob_code IS NULL AND NOT EXISTS (SELECT 1 FROM public.warehouses w WHERE w.id = v_wh AND w.is_active AND w.stock_enabled) THEN
      v_prob_code := 'warehouse_not_stock'; v_prob := 'The chosen warehouse is not active and enabled for stock.';
    END IF;
  END IF;

  IF v_prob_code IS NULL THEN                                            -- every serial must be known and physically in that warehouse
    FOR u IN SELECT e ->> 'serial_no' AS serial_no, (e ->> 'item_id')::uuid AS item_id FROM jsonb_array_elements(v_units) e WHERE e ->> 'item_id' IS NOT NULL ORDER BY 1 LOOP
      IF NOT EXISTS (SELECT 1 FROM inventory.serial_unit s WHERE s.item_id = u.item_id AND upper(s.serial_no) = upper(u.serial_no)) THEN
        v_prob_code := 'serial_unknown'; v_prob := format('Serial %s is not known to inventory (it was never received).', u.serial_no); EXIT;
      ELSIF NOT EXISTS (SELECT 1 FROM inventory.serial_unit s WHERE s.item_id = u.item_id AND upper(s.serial_no) = upper(u.serial_no) AND s.state = 'in_stock' AND s.warehouse_id = v_wh) THEN
        v_prob_code := 'serial_not_available'; v_prob := format('Serial %s is not in stock in the source warehouse.', u.serial_no); EXIT;
      END IF;
    END LOOP;
  END IF;

  IF v_prob_code IS NOT NULL THEN
    PERFORM inventory.recon_open(ev.id, v_prob_code, v_prob, v_wh);
    RETURN jsonb_build_object('recorded', true, 'status', 'pending', 'reason', v_prob_code, 'detail', v_prob);
  END IF;

  -- ---- posting (all or nothing; a failure leaves a reconciliation, never a half-posted document) --------
  BEGIN
    PERFORM set_config('inventory.install_ctx', 'on', true);
    PERFORM inventory.set_actor(p_caller, p_email, 'installation');
    v_doc := inventory.find_or_create_document('install:' || b.id::text, md5(b.id::text || ':' || v_hash || ':' || v_wh::text), 'GIN', ev.installer_id, v_wh, NULL,
                                               'installation', 'installation', b.id, b.booking_reference, NULL, NULL, NULL, 'Installation PIR');
    v_gin := (v_doc ->> 'id')::uuid; v_gin_no := v_doc ->> 'doc_no';
    UPDATE inventory.document SET recipient_name = b.customer_name, recipient_ref = b.booking_reference WHERE id = v_gin;
    FOR u IN SELECT e ->> 'serial_no' AS serial_no, (e ->> 'item_id')::uuid AS item_id FROM jsonb_array_elements(v_units) e WHERE e ->> 'item_id' IS NOT NULL ORDER BY 1 LOOP
      v_i := v_i + 1;
      SELECT s.id INTO v_serial FROM inventory.serial_unit s WHERE s.item_id = u.item_id AND upper(s.serial_no) = upper(u.serial_no);
      INSERT INTO inventory.document_line (document_id, line_no, item_id, serial_id, serial_no_entered, unit, qty_requested, qty_approved, qty_sent)
      SELECT v_gin, v_i, u.item_id, v_serial, u.serial_no, i.unit, 1, 1, 1 FROM inventory.item i WHERE i.id = u.item_id
      RETURNING id INTO v_line;
      v_entries := v_entries || jsonb_build_array(jsonb_build_object('line_id', v_line, 'item_id', u.item_id, 'serial_id', v_serial, 'bucket', 'available',
                                                  'transfer_id', NULL, 'warehouse_id', v_wh, 'qty', -1));
    END LOOP;
    UPDATE inventory.document SET status = 'submitted', submitted_by = ev.installer_id, submitted_at = now() WHERE id = v_gin AND status = 'draft';
    INSERT INTO inventory.approval (document_id, decision, decided_by, decided_via, comment)
    VALUES (v_gin, 'approved', ev.installer_id, 'system', 'Automatic: submitted installation PIR validated');
    UPDATE inventory.document SET status = 'approved' WHERE id = v_gin;
    v_res := inventory.post_document(v_gin, ev.installer_id, inventory.today(), v_entries);
    PERFORM set_config('inventory.install_ctx', '', true);
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT, v_msg = MESSAGE_TEXT;
    PERFORM set_config('inventory.install_ctx', '', true);
    PERFORM inventory.recon_open(ev.id, coalesce(nullif(v_hint, ''), 'posting_failed'), left(v_msg, 400), v_wh);
    RETURN jsonb_build_object('recorded', true, 'status', 'pending', 'reason', coalesce(nullif(v_hint, ''), 'posting_failed'), 'detail', left(v_msg, 400));
  END;

  UPDATE inventory.usage_event SET status = 'posted', gin_id = v_gin, units_hash = v_hash, source_warehouse_id = v_wh, posted_at = now() WHERE id = ev.id;
  UPDATE inventory.reconciliation SET status = 'resolved', resolved_at = now(), resolved_by = p_caller,
         resolution = CASE WHEN p_manager THEN 'posted after manager retry' ELSE 'posted automatically on retry' END
   WHERE usage_event_id = ev.id AND status = 'open';
  RETURN jsonb_build_object('recorded', true, 'status', 'posted', 'replayed', false, 'gin_doc_no', v_gin_no, 'units', v_i, 'warehouse_id', v_wh);
END $$;


-- ---- 3. booking stock check and source selection ---------------------------------------
CREATE OR REPLACE FUNCTION inventory.api_booking_stock(p_actor uuid, p_email text, p_booking uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE b record; v_sel integer; v_lines jsonb;
BEGIN
  IF p_actor IS NULL THEN PERFORM inventory.fail('not_signed_in', 'Sign in to continue.'); END IF;
  IF NOT inventory.has_any(p_actor, p_email, 'booking.stock_view') THEN PERFORM inventory.fail('forbidden', 'You do not have permission to do this.'); END IF;
  PERFORM inventory.require_module(false);
  SELECT bk.id, bk.booking_reference, bk.status, bk.product_model, bk.product_qty, bk.installer_id INTO b FROM public.bookings bk WHERE bk.id = p_booking;
  IF NOT FOUND THEN PERFORM inventory.fail('not_found', 'No such booking.'); END IF;
  SELECT s.warehouse_id INTO v_sel FROM inventory.booking_source s WHERE s.booking_id = b.id;
  WITH need AS (
    SELECT lower(btrim(x.model)) AS model_key, min(btrim(x.model)) AS model, sum(x.qty)::numeric AS qty
      FROM (SELECT bi.product_model AS model, bi.qty FROM public.booking_items bi WHERE bi.booking_id = b.id
            UNION ALL SELECT b.product_model, coalesce(b.product_qty, 1) WHERE NOT EXISTS (SELECT 1 FROM public.booking_items bi WHERE bi.booking_id = b.id)
                                                                          AND btrim(coalesce(b.product_model, '')) <> '') x
     GROUP BY 1),
  mapped AS (
    SELECT n.model, n.qty, i.id AS item_id, i.name AS item_name, i.sku, i.tracking
      FROM need n
      LEFT JOIN public.product_models m ON lower(btrim(m.model_name)) = n.model_key
      LEFT JOIN inventory.item i ON i.product_model_id = m.id AND i.kind = 'product' AND i.is_active AND i.stock_enabled),
  per AS (
    SELECT mp.*, coalesce((SELECT jsonb_agg(jsonb_build_object('warehouse_id', w.id, 'name', w.name,
                              'available', coalesce((SELECT sum(bl.on_hand) FROM inventory.balance bl WHERE bl.item_id = mp.item_id AND bl.warehouse_id = w.id AND bl.bucket = 'available'), 0),
                              'selected', w.id IS NOT DISTINCT FROM v_sel) ORDER BY w.name)
                             FROM public.warehouses w
                            WHERE mp.item_id IS NOT NULL AND w.is_active AND w.stock_enabled AND inventory.can(p_actor, p_email, 'booking.stock_view', w.id)), '[]'::jsonb) AS whs
      FROM mapped mp)
  SELECT coalesce(jsonb_agg(jsonb_build_object('model', p.model, 'required', p.qty, 'item_id', p.item_id, 'item_name', p.item_name, 'sku', p.sku,
                                               'tracked', p.item_id IS NOT NULL, 'serial_tracked', p.tracking = 'serial', 'warehouses', p.whs,
                                               'total_available', coalesce((SELECT sum((x ->> 'available')::numeric) FROM jsonb_array_elements(p.whs) x), 0),
                                               'shortage', CASE WHEN p.item_id IS NULL THEN NULL
                                                                ELSE greatest(p.qty - coalesce((SELECT sum((x ->> 'available')::numeric) FROM jsonb_array_elements(p.whs) x), 0), 0) END,
                                               'selected_available', CASE WHEN v_sel IS NULL THEN NULL
                                                                          ELSE coalesce((SELECT (x ->> 'available')::numeric FROM jsonb_array_elements(p.whs) x WHERE (x ->> 'warehouse_id')::int = v_sel), 0) END)
                              ORDER BY p.model), '[]'::jsonb)
    INTO v_lines FROM per p;
  RETURN jsonb_build_object('booking', jsonb_build_object('id', b.id, 'reference', b.booking_reference, 'status', b.status, 'installer_id', b.installer_id),
                            'selected_warehouse_id', v_sel,
                            'selected_warehouse_name', (SELECT w.name FROM public.warehouses w WHERE w.id = v_sel),
                            'lines', v_lines,
                            'can_select', inventory.has_any(p_actor, p_email, 'booking.source_select'),
                            'note', 'Information only. Nothing is reserved and nothing here blocks the booking.');
END $$;

CREATE OR REPLACE FUNCTION inventory.api_set_booking_source(p_actor uuid, p_email text, p_booking uuid, p_warehouse integer, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_cur integer; b record;
BEGIN
  IF p_actor IS NULL THEN PERFORM inventory.fail('not_signed_in', 'Sign in to continue.'); END IF;
  PERFORM inventory.require_module(true);
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN PERFORM inventory.fail('reason_required', 'Give a reason.'); END IF;
  SELECT bk.id, bk.status INTO b FROM public.bookings bk WHERE bk.id = p_booking;
  IF NOT FOUND THEN PERFORM inventory.fail('not_found', 'No such booking.'); END IF;
  IF b.status = 'cancelled' THEN PERFORM inventory.fail('booking_cancelled', 'This booking is cancelled.'); END IF;
  IF EXISTS (SELECT 1 FROM inventory.usage_event e WHERE e.booking_id = p_booking AND e.status = 'posted') THEN
    PERFORM inventory.fail('already_posted', 'Stock for this booking has already been deducted; the source cannot be changed.');
  END IF;
  SELECT s.warehouse_id INTO v_cur FROM inventory.booking_source s WHERE s.booking_id = p_booking;
  IF p_warehouse IS NULL THEN
    IF v_cur IS NULL THEN RETURN; END IF;
    PERFORM inventory.require(p_actor, p_email, 'booking.source_select', v_cur);
    PERFORM inventory.set_actor(p_actor, p_email, p_reason);
    DELETE FROM inventory.booking_source WHERE booking_id = p_booking;
    RETURN;
  END IF;
  PERFORM inventory.require(p_actor, p_email, 'booking.source_select', p_warehouse);
  IF v_cur IS NOT NULL AND v_cur <> p_warehouse THEN PERFORM inventory.require(p_actor, p_email, 'booking.source_select', v_cur); END IF;
  PERFORM inventory.check_stock_warehouse(p_warehouse, 'Source warehouse');
  PERFORM inventory.set_actor(p_actor, p_email, p_reason);
  INSERT INTO inventory.booking_source (booking_id, warehouse_id, selected_by) VALUES (p_booking, p_warehouse, p_actor)
  ON CONFLICT (booking_id) DO UPDATE SET warehouse_id = EXCLUDED.warehouse_id, selected_by = EXCLUDED.selected_by, selected_at = now();
END $$;

-- ---- 4. reversal of a posted document ------------------------------------------------------
CREATE OR REPLACE FUNCTION inventory.api_reversal_request(p_actor uuid, p_email text, p_doc_id uuid, p_reason text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE d inventory.document; r jsonb; v_new uuid; v_type text; v_n integer := 0; o record;
BEGIN
  IF p_actor IS NULL THEN PERFORM inventory.fail('not_signed_in', 'Sign in to continue.'); END IF;
  PERFORM inventory.require(p_actor, p_email, 'reversal.post');
  PERFORM inventory.require_module(true);
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN PERFORM inventory.fail('reason_required', 'Give a reason.'); END IF;
  SELECT * INTO d FROM inventory.document WHERE id = p_doc_id FOR UPDATE;
  IF NOT FOUND OR d.doc_type NOT IN ('GRN', 'GIN') OR d.source_type = 'transfer' THEN PERFORM inventory.fail('not_found', 'No receipt or issue with that id (transfer movements cannot be reversed; transfer the stock back instead).'); END IF;
  IF d.reverses_id IS NOT NULL THEN PERFORM inventory.fail('is_reversal', 'A reversal cannot itself be reversed.'); END IF;
  IF d.status = 'reversed' THEN PERFORM inventory.fail('already_reversed', 'This document was already reversed.'); END IF;
  IF d.status <> 'posted' THEN PERFORM inventory.fail('not_posted', 'Only a posted document can be reversed.'); END IF;
  PERFORM inventory.set_actor(p_actor, p_email, p_reason);
  v_type := CASE d.doc_type WHEN 'GRN' THEN 'GIN' ELSE 'GRN' END;
  r := inventory.find_or_create_document('rev:' || d.id::text, md5('rev:' || d.id::text || ':' || btrim(p_reason)), v_type, p_actor,
         CASE WHEN v_type = 'GIN' THEN d.to_warehouse_id END, CASE WHEN v_type = 'GRN' THEN d.from_warehouse_id END,
         CASE WHEN v_type = 'GIN' THEN 'external' END, 'manual', NULL, 'Reversal of ' || d.doc_no, d.id, NULL, NULL, btrim(p_reason));
  IF (r ->> 'replayed')::boolean THEN RETURN r; END IF;
  v_new := (r ->> 'id')::uuid;
  UPDATE inventory.document SET reverses_id = d.id WHERE id = v_new;
  FOR o IN SELECT l.item_id, l.serial_id, abs(l.qty_change) AS qty, i.unit, s.serial_no
             FROM inventory.ledger l JOIN inventory.item i ON i.id = l.item_id LEFT JOIN inventory.serial_unit s ON s.id = l.serial_id
            WHERE l.document_id = d.id ORDER BY l.id LOOP
    v_n := v_n + 1;
    INSERT INTO inventory.document_line (document_id, line_no, item_id, serial_id, serial_no_entered, unit, qty_requested, qty_approved)
    VALUES (v_new, v_n, o.item_id, o.serial_id, o.serial_no, o.unit, o.qty, o.qty);
  END LOOP;
  IF v_n = 0 THEN PERFORM inventory.fail('no_lines', 'The document has no stock lines to reverse.'); END IF;
  UPDATE inventory.document SET status = 'submitted', submitted_by = p_actor, submitted_at = now() WHERE id = v_new;
  RETURN r || jsonb_build_object('lines', v_n);
END $$;

CREATE OR REPLACE FUNCTION inventory.api_reversal_post(p_actor uuid, p_email text, p_doc_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE d inventory.document; v_entries jsonb := '[]'::jsonb; v_n integer := 0; o record; v_line uuid; v_res jsonb;
BEGIN
  IF p_actor IS NULL THEN PERFORM inventory.fail('not_signed_in', 'Sign in to continue.'); END IF;
  PERFORM inventory.require(p_actor, p_email, 'reversal.post');
  PERFORM inventory.require_module(true);
  SELECT * INTO d FROM inventory.document WHERE id = p_doc_id AND reverses_id IS NOT NULL AND source_type = 'manual' FOR UPDATE;
  IF NOT FOUND THEN PERFORM inventory.fail('not_found', 'No such reversal.'); END IF;
  IF d.status IN ('posted', 'reversed') THEN RETURN inventory.post_document(d.id, p_actor, inventory.today(), '[]'::jsonb); END IF;   -- replay
  IF d.status <> 'approved' THEN PERFORM inventory.fail('not_approved', 'The reversal must first be approved by another authorised person.'); END IF;
  PERFORM inventory.set_actor(p_actor, p_email, 'reversal');
  FOR o IN SELECT l.id AS ledger_id, l.item_id, l.warehouse_id, l.serial_id, l.qty_change, row_number() OVER (ORDER BY l.id) AS rn
             FROM inventory.ledger l WHERE l.document_id = d.reverses_id ORDER BY l.id LOOP
    SELECT dl.id INTO v_line FROM inventory.document_line dl WHERE dl.document_id = d.id AND dl.line_no = o.rn;
    IF v_line IS NULL THEN PERFORM inventory.fail('bad_reversal', 'The reversal does not match the original document.'); END IF;
    v_entries := v_entries || jsonb_build_array(jsonb_build_object('line_id', v_line, 'item_id', o.item_id, 'serial_id', o.serial_id, 'bucket', 'available',
                                                'transfer_id', NULL, 'warehouse_id', o.warehouse_id, 'qty', -o.qty_change, 'reverses_id', o.ledger_id));
    v_n := v_n + 1;
  END LOOP;
  v_res := inventory.post_document(d.id, p_actor, inventory.today(), v_entries);
  RETURN v_res;
END $$;

REVOKE ALL ON FUNCTION
  inventory.api_booking_stock(uuid, text, uuid), inventory.api_set_booking_source(uuid, text, uuid, integer, text),
  inventory.api_reversal_request(uuid, text, uuid, text), inventory.api_reversal_post(uuid, text, uuid)
FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION
  inventory.api_booking_stock(uuid, text, uuid), inventory.api_set_booking_source(uuid, text, uuid, integer, text),
  inventory.api_reversal_request(uuid, text, uuid, text), inventory.api_reversal_post(uuid, text, uuid)
TO postgres;

RESET ROLE;

CREATE OR REPLACE FUNCTION public.inv_booking_stock(p_booking uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN RETURN inventory.api_booking_stock(auth.uid(), auth.jwt() ->> 'email', p_booking); END $$;
CREATE OR REPLACE FUNCTION public.inv_set_booking_source(p_booking uuid, p_warehouse integer, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN PERFORM inventory.api_set_booking_source(auth.uid(), auth.jwt() ->> 'email', p_booking, p_warehouse, p_reason); END $$;
CREATE OR REPLACE FUNCTION public.inv_reversal_request(p_doc_id uuid, p_reason text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN RETURN inventory.api_reversal_request(auth.uid(), auth.jwt() ->> 'email', p_doc_id, p_reason); END $$;
CREATE OR REPLACE FUNCTION public.inv_reversal_post(p_doc_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN RETURN inventory.api_reversal_post(auth.uid(), auth.jwt() ->> 'email', p_doc_id); END $$;

REVOKE ALL ON FUNCTION public.inv_booking_stock(uuid), public.inv_set_booking_source(uuid, integer, text),
  public.inv_reversal_request(uuid, text), public.inv_reversal_post(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.inv_booking_stock(uuid), public.inv_set_booking_source(uuid, integer, text),
  public.inv_reversal_request(uuid, text), public.inv_reversal_post(uuid) TO authenticated;

NOTIFY pgrst, 'reload schema';

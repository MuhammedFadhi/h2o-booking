-- Undo of v152_inventory_booking_stock_reversal.sql. Leaves v145-v151 in place.
-- SAFETY: refuses while any booking source choice or reversal document exists, unless on a disposable database:
--   SET inventory.undo_confirm = 'DESTROY INVENTORY HISTORY';
-- Restores install_run() exactly as in v150. Reversal documents are ordinary documents; once the API is gone they cannot be posted.
SET LOCAL ROLE inventory_owner;
DO $guard$
DECLARE v_n bigint; v_conf text := coalesce(current_setting('inventory.undo_confirm', true), '');
BEGIN
  IF to_regclass('inventory.booking_source') IS NULL THEN RAISE NOTICE 'v152 is not applied; nothing to undo.'; RETURN; END IF;
  SELECT (SELECT count(*) FROM inventory.booking_source) + (SELECT count(*) FROM inventory.document WHERE reverses_id IS NOT NULL) INTO v_n;
  IF v_n > 0 AND v_conf <> 'DESTROY INVENTORY HISTORY' THEN
    RAISE EXCEPTION 'v152 undo refused: % booking source / reversal row(s) exist.', v_n
      USING HINT = 'Restore from backup, or on a disposable database set inventory.undo_confirm.';
  END IF;
END
$guard$;
RESET ROLE;

DROP FUNCTION IF EXISTS public.inv_booking_stock(uuid);
DROP FUNCTION IF EXISTS public.inv_set_booking_source(uuid, integer, text);
DROP FUNCTION IF EXISTS public.inv_reversal_request(uuid, text);
DROP FUNCTION IF EXISTS public.inv_reversal_post(uuid);

SET LOCAL ROLE inventory_owner;
DROP FUNCTION IF EXISTS inventory.api_booking_stock(uuid, text, uuid);
DROP FUNCTION IF EXISTS inventory.api_set_booking_source(uuid, text, uuid, integer, text);
DROP FUNCTION IF EXISTS inventory.api_reversal_request(uuid, text, uuid, text);
DROP FUNCTION IF EXISTS inventory.api_reversal_post(uuid, text, uuid);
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

DROP TABLE IF EXISTS inventory.booking_source;
DELETE FROM inventory.permission_rule WHERE action IN ('booking.stock_view', 'booking.source_select');
RESET ROLE;
NOTIFY pgrst, 'reload schema';

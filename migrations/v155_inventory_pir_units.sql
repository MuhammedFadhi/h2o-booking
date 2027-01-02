-- v155: several products and serial numbers in ONE installation PIR, product-ID based mapping, visible reconciliation instead of silent skips.
-- Requires v145-v153 (v147 is not required to apply it). Undo: v155_inventory_pir_units_undo.sql.
--
--   * public.inspection_reports.units (jsonb, nullable): the installed units the installer entered, [{product_model_id, model, serial_no}, ...].
--     Saved WITH the PIR (the existing save path), so it survives a failed stock hook. The old ro_model / serial_no columns keep the FIRST unit.
--   * inventory.setting.unit_capture_from: set to the time this migration is applied. A PIR submitted BEFORE it (units NULL) is HISTORICAL:
--     it never causes an automatic deduction (a booking that already has a stock record keeps its replay / retry behaviour).
--   * inventory.booking_needs(booking): what a booking needs, matched to inventory items by H2O PRODUCT ID (not by text typed on the PIR):
--       eligible  = mapped, active, stock-enabled, serial-tracked, automatic deduction ON
--       off       = mapped but intentionally not deducted automatically (no reconciliation, nothing recorded)
--       unmapped  = a serialized H2O product with no inventory item at all (reconciliation: product_not_mapped)
--       ignore    = not a catalogue product / not serialized and not mapped
--   * inventory.install_run: ALL eligible units of the booking in ONE automatic GIN (all or nothing), one source warehouse per booking.
--     New visible reconciliation reasons instead of silently doing nothing: product_not_mapped, units_missing, unit_not_on_booking
--     (existing: serial_missing, serial_duplicate, units_incomplete, warehouse_unresolved, warehouse_not_stock, serial_unknown, serial_not_available).
--   * inv_set_item_auto_deduct (Master Admin, audited), inv_installations_unprocessed / inv_installation_process (installed bookings whose
--     stock hook never ran: visible and processable by a person with the reconciliation right), inv_booking_stock now reports per product.
-- Nothing here reserves, moves or deletes stock, and nothing touches an existing booking, PIR, warranty or document.

DO $pre$
BEGIN
  IF to_regprocedure('inventory.install_run(uuid,uuid,text,boolean,integer,boolean)') IS NULL OR to_regclass('inventory.booking_source') IS NULL THEN
    RAISE EXCEPTION 'v155 prerequisites missing' USING HINT = 'Apply v145-v153 first. Nothing was changed.';
  END IF;
END
$pre$;

-- ---- 1. data: the units on the PIR, the cut-off, read rights for the owner role --------------
ALTER TABLE public.inspection_reports ADD COLUMN IF NOT EXISTS units jsonb;
COMMENT ON COLUMN public.inspection_reports.units IS 'Installed units [{product_model_id, model, serial_no}]; NULL on reports submitted before v155.';
GRANT SELECT (units) ON public.inspection_reports TO inventory_owner;
GRANT SELECT (id, installed_at) ON public.bookings TO inventory_owner;
GRANT SELECT (booking_id, product_model, qty, is_serialized) ON public.booking_items TO inventory_owner;

SET LOCAL ROLE inventory_owner;
ALTER TABLE inventory.setting ADD COLUMN IF NOT EXISTS unit_capture_from timestamptz NOT NULL DEFAULT now();
COMMENT ON COLUMN inventory.setting.unit_capture_from IS 'PIRs submitted before this moment (without units) are historical: never deducted automatically.';

-- ---- 2. what a booking needs, by product id -----------------------------------------------------
CREATE OR REPLACE FUNCTION inventory.booking_needs(p_booking uuid)
RETURNS TABLE (model text, model_id uuid, qty numeric, serialized boolean, item_id uuid, item_name text, sku text, tracking text,
               item_active boolean, stock_enabled boolean, auto boolean, cls text)
LANGUAGE sql STABLE SET search_path = '' AS $$
  WITH b AS (SELECT bk.id, bk.product_model, bk.product_qty FROM public.bookings bk WHERE bk.id = p_booking),
  raw AS (
    SELECT bi.product_model AS model, bi.qty, bi.is_serialized AS ser FROM public.booking_items bi WHERE bi.booking_id = p_booking
    UNION ALL
    SELECT b.product_model, coalesce(b.product_qty, 1), NULL::boolean FROM b
     WHERE btrim(coalesce(b.product_model, '')) <> '' AND NOT EXISTS (SELECT 1 FROM public.booking_items bi WHERE bi.booking_id = p_booking)),
  g AS (SELECT lower(btrim(r.model)) AS k, min(btrim(r.model)) AS model, sum(r.qty)::numeric AS qty, bool_or(r.ser) AS ser FROM raw r GROUP BY 1)
  SELECT g.model, m.id, g.qty, coalesce(g.ser, m.is_serialized, false), i.id, i.name, i.sku, i.tracking, i.is_active, i.stock_enabled, i.auto_install_deduct,
         CASE WHEN m.id IS NULL THEN 'ignore'
              WHEN i.id IS NULL THEN CASE WHEN coalesce(g.ser, m.is_serialized, false) THEN 'unmapped' ELSE 'ignore' END
              WHEN i.is_active AND i.stock_enabled AND i.auto_install_deduct AND i.tracking = 'serial' THEN 'eligible'
              ELSE 'off' END
    FROM g
    LEFT JOIN LATERAL (SELECT pm.id, pm.is_serialized FROM public.product_models pm WHERE lower(btrim(pm.model_name)) = g.k
                        ORDER BY pm.is_catalogue DESC NULLS LAST, pm.id LIMIT 1) m ON true
    LEFT JOIN inventory.item i ON i.product_model_id = m.id AND i.kind = 'product'
$$;

-- ---- 3. the installation run ------------------------------------------------------------------------
-- p_caller   : who is acting (the installer, or the person processing / retrying) - taken from the session by the wrapper
-- p_manager  : true when a person retries (then p_wh / p_partial may be given and their right is checked by the caller)
-- Returns jsonb; NEVER raises for business reasons (only for identity/permission, checked by the api_* function before).
CREATE OR REPLACE FUNCTION inventory.install_run(p_booking uuid, p_caller uuid, p_email text, p_manager boolean, p_wh integer, p_partial boolean) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  b record; ev inventory.usage_event; v_units jsonb; v_n_applicable integer; v_n_missing integer; v_n_dup integer; v_wh integer; v_stray integer;
  v_hash text; u record; v_prob_code text; v_prob text; v_whs integer[]; v_doc jsonb; v_gin uuid; v_gin_no text;
  v_line uuid; v_i integer := 0; v_serial uuid; v_entries jsonb := '[]'::jsonb; v_res jsonb; v_hint text; v_msg text;
  v_cut timestamptz; v_has_ev boolean; v_hist boolean; v_n_elig integer; v_unmapped text; v_zero text; v_short text;
BEGIN
  PERFORM inventory.assert_owner();
  PERFORM pg_advisory_xact_lock(hashtextextended('inventory.install:' || p_booking::text, 0));
  SELECT bk.id, bk.installer_id, bk.status, bk.product_model, bk.product_qty, bk.booking_reference, bk.customer_name
    INTO b FROM public.bookings bk WHERE bk.id = p_booking;
  SELECT s.unit_capture_from INTO v_cut FROM inventory.setting s WHERE s.id = 1;
  SELECT EXISTS (SELECT 1 FROM inventory.usage_event e WHERE e.booking_id = b.id) INTO v_has_ev;

  -- what the booking needs, by H2O product id
  SELECT count(*) FILTER (WHERE n.cls = 'eligible'),
         string_agg(n.model, ', ' ORDER BY n.model) FILTER (WHERE n.cls = 'unmapped')
    INTO v_n_elig, v_unmapped FROM inventory.booking_needs(b.id) n;

  IF NOT v_has_ev AND v_n_elig = 0 AND v_unmapped IS NULL THEN       -- relocation / service / products inventory is told not to deduct: nothing to do
    RETURN jsonb_build_object('recorded', false, 'reason', 'not_applicable');
  END IF;

  -- historical: every submitted installation PIR of this booking is older than v155 and has no units
  v_hist := EXISTS (SELECT 1 FROM public.inspection_reports r WHERE r.booking_id = b.id AND r.installer_id = b.installer_id AND r.status = 'submitted' AND r.visit_type = 'installation')
        AND NOT EXISTS (SELECT 1 FROM public.inspection_reports r WHERE r.booking_id = b.id AND r.installer_id = b.installer_id AND r.status = 'submitted' AND r.visit_type = 'installation'
                           AND (jsonb_typeof(r.units) = 'array' OR r.submitted_at IS NULL OR r.submitted_at >= v_cut));
  IF v_hist AND NOT v_has_ev THEN
    RETURN jsonb_build_object('recorded', false, 'reason', 'historical_pir');
  END IF;

  -- the installed units the SUBMITTED installation PIRs of the booking's own installer list, matched to the booking's products by product id
  WITH nd AS (SELECT * FROM inventory.booking_needs(b.id)),
  raw AS (
    SELECT r.id AS pir_id, x.n, 'new'::text AS src,
           CASE WHEN (x.e ->> 'product_model_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN (x.e ->> 'product_model_id')::uuid END AS pm,
           nullif(btrim(x.e ->> 'model'), '') AS model, nullif(btrim(x.e ->> 'serial_no'), '') AS serial_no, r.submitted_at
      FROM public.inspection_reports r CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(r.units) = 'array' THEN r.units ELSE '[]'::jsonb END) WITH ORDINALITY x(e, n)
     WHERE r.booking_id = b.id AND r.installer_id = b.installer_id AND r.status = 'submitted' AND r.visit_type = 'installation' AND jsonb_typeof(r.units) = 'array'
    UNION ALL
    -- a report without units (the older form): honoured only when this booking already has a stock record, or it was submitted after v155 (an old page)
    SELECT r.id, 1, 'old', (SELECT pm.id FROM public.product_models pm WHERE lower(btrim(pm.model_name)) = lower(btrim(r.ro_model)) ORDER BY pm.is_catalogue DESC NULLS LAST, pm.id LIMIT 1),
           nullif(btrim(r.ro_model), ''), nullif(btrim(r.serial_no), ''), r.submitted_at
      FROM public.inspection_reports r
     WHERE r.booking_id = b.id AND r.installer_id = b.installer_id AND r.status = 'submitted' AND r.visit_type = 'installation'
       AND (r.units IS NULL OR jsonb_typeof(r.units) <> 'array') AND nullif(btrim(r.ro_model), '') IS NOT NULL
       AND (v_has_ev OR r.submitted_at >= v_cut)),
  res AS (
    SELECT DISTINCT ON (coalesce(upper(q.serial_no), q.pir_id::text || ':' || q.n::text), q.pm)
           q.*, nd.item_id, nd.cls, nd.model AS need_model
      FROM raw q LEFT JOIN nd ON nd.model_id = q.pm
     ORDER BY coalesce(upper(q.serial_no), q.pir_id::text || ':' || q.n::text), q.pm, q.submitted_at DESC NULLS LAST, q.pir_id)
  SELECT coalesce(jsonb_agg(jsonb_build_object('pir_id', s.pir_id, 'product_model_id', s.pm, 'model', coalesce(s.model, s.need_model), 'item_id', s.item_id, 'serial_no', s.serial_no)
                            ORDER BY s.serial_no, s.pir_id) FILTER (WHERE s.cls = 'eligible'), '[]'::jsonb),
         count(*) FILTER (WHERE s.cls = 'eligible'),
         count(*) FILTER (WHERE s.cls = 'eligible' AND s.serial_no IS NULL),
         count(*) FILTER (WHERE s.src = 'new' AND s.pm IS NOT NULL AND s.need_model IS NULL)
    INTO v_units, v_n_applicable, v_n_missing, v_stray
    FROM res s;

  SELECT count(*) INTO v_n_dup FROM (SELECT upper(e ->> 'serial_no') s FROM jsonb_array_elements(v_units) e WHERE e ->> 'item_id' IS NOT NULL AND e ->> 'serial_no' IS NOT NULL
                                      GROUP BY 1 HAVING count(*) > 1) q;
  v_hash := md5(coalesce((SELECT string_agg(upper(e ->> 'serial_no'), ',' ORDER BY upper(e ->> 'serial_no')) FROM jsonb_array_elements(v_units) e WHERE e ->> 'item_id' IS NOT NULL), ''));

  SELECT * INTO ev FROM inventory.usage_event WHERE booking_id = b.id;
  IF FOUND THEN
    IF ev.status = 'posted' THEN                 -- replay: never a second deduction (also installed -> completed)
      IF ev.units_hash IS DISTINCT FROM v_hash AND v_n_elig > 0 THEN
        PERFORM inventory.recon_open(ev.id, 'changed_after_posting',
          'The PIR now lists different serial numbers than the ones already deducted. No stock was changed; correct it with an authorised reversal/return.', ev.source_warehouse_id);
      END IF;
      RETURN jsonb_build_object('recorded', true, 'status', 'posted', 'replayed', true, 'gin_doc_no', (SELECT doc_no FROM inventory.document WHERE id = ev.gin_id),
                                'changed_after_posting', ev.units_hash IS DISTINCT FROM v_hash AND v_n_elig > 0);
    ELSIF ev.status = 'dismissed' THEN
      RETURN jsonb_build_object('recorded', true, 'status', 'dismissed', 'replayed', true);
    END IF;
    UPDATE inventory.usage_event SET units = v_units, attempts = attempts + 1, last_attempt_at = now() WHERE id = ev.id RETURNING * INTO ev;
  ELSE
    INSERT INTO inventory.usage_event (posting_key, booking_id, booking_reference, installer_id, status, units, attempts, last_attempt_at)
    VALUES ('install:' || b.id::text, b.id, b.booking_reference, b.installer_id, 'pending', v_units, 1, now()) RETURNING * INTO ev;
  END IF;

  -- ---- validation: the first problem becomes the reconciliation reason (nothing is ever skipped silently) ----
  v_prob_code := NULL;
  SELECT string_agg(n.model, ', ' ORDER BY n.model) FILTER (WHERE coalesce(c.k, 0) = 0),
         string_agg(format('%s (%s of %s)', n.model, c.k, trim_scale(n.qty)), ', ' ORDER BY n.model) FILTER (WHERE coalesce(c.k, 0) > 0 AND c.k < n.qty)
    INTO v_zero, v_short
    FROM inventory.booking_needs(b.id) n
    LEFT JOIN (SELECT (e ->> 'product_model_id')::uuid AS pm, count(*) AS k FROM jsonb_array_elements(v_units) e GROUP BY 1) c ON c.pm = n.model_id
   WHERE n.cls = 'eligible';

  IF v_unmapped IS NOT NULL THEN
    v_prob_code := 'product_not_mapped';
    v_prob := format('The booking has serialized product(s) with no inventory item: %s. Link the H2O product in Items (Add product); if it is not tracked, link it and switch automatic deduction off.', v_unmapped);
  ELSIF v_stray > 0 THEN
    v_prob_code := 'unit_not_on_booking';
    v_prob := format('%s unit(s) in the PIR are for a product that is not on this booking. No stock was changed; correct the PIR.', v_stray);
  ELSIF v_n_elig > 0 AND (v_n_applicable = 0 OR (v_zero IS NOT NULL AND NOT coalesce(p_partial, false))) THEN
    v_prob_code := 'units_missing';
    v_prob := format('The installation report lists no installed unit for: %s. Serial numbers are never invented; correct the PIR or confirm a smaller quantity.', coalesce(v_zero, 'the booking''s products'));
  ELSIF v_n_missing > 0 THEN
    v_prob_code := 'serial_missing'; v_prob := format('%s installed unit(s) in the PIR have no serial number. Serial numbers are never invented; correct the PIR.', v_n_missing);
  ELSIF v_n_dup > 0 THEN
    v_prob_code := 'serial_duplicate'; v_prob := 'The same serial number appears more than once for this booking.';
  ELSIF v_short IS NOT NULL AND NOT coalesce(p_partial, false) THEN          -- sold quantity is a check, never the source of truth (D-rule)
    v_prob_code := 'units_incomplete';
    v_prob := format('The booking has more units than the PIR confirms: %s. A manager can confirm the smaller quantity.', v_short);
  END IF;

  IF v_prob_code IS NULL THEN                                            -- source warehouse: never guessed (D4); ONE per booking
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
        v_prob := CASE WHEN coalesce(array_length(v_whs, 1), 0) = 0 THEN 'No source warehouse was chosen for this booking and the installer has no stock warehouse assigned.' ELSE 'The installer is assigned to more than one stock warehouse.' END
                  || ' A manager must choose the warehouse the units came from.';
      END IF;
    END IF;
    IF v_prob_code IS NULL AND NOT EXISTS (SELECT 1 FROM public.warehouses w WHERE w.id = v_wh AND w.is_active AND w.stock_enabled) THEN
      v_prob_code := 'warehouse_not_stock'; v_prob := 'The chosen warehouse is not active and enabled for stock.';
    END IF;
  END IF;

  IF v_prob_code IS NULL THEN                                            -- every serial must be known and physically in that warehouse (so stock can never go negative)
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

-- ---- 4. booking stock check, per product (information only; never blocks, never reserves) -------------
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
  WITH per AS (
    SELECT n.*, (n.item_id IS NOT NULL AND n.item_active AND n.stock_enabled) AS tracked,
           coalesce((SELECT jsonb_agg(jsonb_build_object('warehouse_id', w.id, 'name', w.name,
                              'available', coalesce((SELECT sum(bl.on_hand) FROM inventory.balance bl WHERE bl.item_id = n.item_id AND bl.warehouse_id = w.id AND bl.bucket = 'available'), 0),
                              'selected', w.id IS NOT DISTINCT FROM v_sel) ORDER BY w.name)
                             FROM public.warehouses w
                            WHERE n.item_id IS NOT NULL AND n.item_active AND n.stock_enabled AND w.is_active AND w.stock_enabled
                              AND inventory.can(p_actor, p_email, 'booking.stock_view', w.id)), '[]'::jsonb) AS whs
      FROM inventory.booking_needs(b.id) n)
  SELECT coalesce(jsonb_agg(jsonb_build_object('model', p.model, 'model_id', p.model_id, 'required', p.qty, 'item_id', p.item_id, 'item_name', p.item_name, 'sku', p.sku,
                                               'tracked', p.tracked, 'serial_tracked', p.tracking = 'serial', 'auto_deduct', coalesce(p.auto, false), 'class', p.cls,
                                               'warehouses', p.whs,
                                               'total_available', coalesce((SELECT sum((x ->> 'available')::numeric) FROM jsonb_array_elements(p.whs) x), 0),
                                               'shortage', CASE WHEN NOT p.tracked THEN NULL
                                                                ELSE greatest(p.qty - coalesce((SELECT sum((x ->> 'available')::numeric) FROM jsonb_array_elements(p.whs) x), 0), 0) END,
                                               'selected_available', CASE WHEN v_sel IS NULL THEN NULL
                                                                          ELSE coalesce((SELECT (x ->> 'available')::numeric FROM jsonb_array_elements(p.whs) x WHERE (x ->> 'warehouse_id')::int = v_sel), 0) END)
                              ORDER BY p.model), '[]'::jsonb)
    INTO v_lines FROM per p;
  RETURN jsonb_build_object('booking', jsonb_build_object('id', b.id, 'reference', b.booking_reference, 'status', b.status, 'installer_id', b.installer_id),
                            'selected_warehouse_id', v_sel,
                            'selected_warehouse_name', (SELECT w.name FROM public.warehouses w WHERE w.id = v_sel),
                            'installer_warehouse_ids', coalesce((SELECT jsonb_agg(a.warehouse_id ORDER BY a.warehouse_id) FROM inventory.warehouse_assignment a
                                                                  WHERE a.user_id = b.installer_id AND a.ended_at IS NULL), '[]'::jsonb),
                            'lines', v_lines,
                            'can_select', inventory.has_any(p_actor, p_email, 'booking.source_select'),
                            'note', 'Information only. Nothing is reserved and nothing here blocks the booking.');
END $$;

-- ---- 5. automatic deduction switch per item (Master Admin only, audited) ---------------------------
CREATE OR REPLACE FUNCTION inventory.api_set_item_auto_deduct(p_actor uuid, p_email text, p_item_id uuid, p_enabled boolean, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE i inventory.item;
BEGIN
  IF p_actor IS NULL THEN PERFORM inventory.fail('not_signed_in', 'Sign in to continue.'); END IF;
  PERFORM inventory.require(p_actor, p_email, 'item.manage');
  IF NOT inventory.is_master(p_email) THEN PERFORM inventory.fail('forbidden', 'Only the Master Admin can change automatic deduction.'); END IF;
  IF p_enabled IS NULL THEN PERFORM inventory.fail('invalid', 'Choose on or off.'); END IF;
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN PERFORM inventory.fail('reason_required', 'Give a reason.'); END IF;
  SELECT * INTO i FROM inventory.item WHERE id = p_item_id FOR UPDATE;
  IF NOT FOUND THEN PERFORM inventory.fail('not_found', 'No such item.'); END IF;
  IF p_enabled AND (i.kind <> 'product' OR i.tracking <> 'serial') THEN
    PERFORM inventory.fail('invalid', 'Automatic deduction needs an H2O product that is tracked by serial number.');
  END IF;
  IF i.auto_install_deduct = p_enabled THEN RETURN; END IF;
  PERFORM inventory.set_actor(p_actor, p_email, p_reason);
  UPDATE inventory.item SET auto_install_deduct = p_enabled WHERE id = p_item_id;
END $$;

-- ---- 6. installed bookings whose stock hook never ran: visible, and processable by a person who may resolve reconciliations ----
CREATE OR REPLACE FUNCTION inventory.api_installations_unprocessed(p_actor uuid, p_email text, p_limit integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_cut timestamptz;
BEGIN
  IF p_actor IS NULL THEN PERFORM inventory.fail('not_signed_in', 'Sign in to continue.'); END IF;
  IF NOT inventory.has_any(p_actor, p_email, 'reconciliation.resolve') THEN PERFORM inventory.fail('forbidden', 'You do not have permission to do this.'); END IF;
  PERFORM inventory.require_module(false);
  SELECT s.unit_capture_from INTO v_cut FROM inventory.setting s WHERE s.id = 1;
  RETURN coalesce((SELECT jsonb_agg(x.j ORDER BY x.at DESC) FROM (
    SELECT b.installed_at AS at, jsonb_build_object('booking_id', b.id, 'booking_reference', b.booking_reference, 'installed_at', b.installed_at,
             'installer_id', b.installer_id, 'installer_name', (SELECT i.name FROM public.installers i WHERE i.id = b.installer_id),
             'products', (SELECT string_agg(n.model, ', ' ORDER BY n.model) FROM inventory.booking_needs(b.id) n WHERE n.cls IN ('eligible', 'unmapped')),
             'source_warehouse_id', (SELECT s2.warehouse_id FROM inventory.booking_source s2 WHERE s2.booking_id = b.id)) AS j
      FROM public.bookings b
     WHERE b.status IN ('installed', 'completed')
       AND NOT EXISTS (SELECT 1 FROM inventory.usage_event e WHERE e.booking_id = b.id)
       AND EXISTS (SELECT 1 FROM public.inspection_reports r WHERE r.booking_id = b.id AND r.installer_id = b.installer_id AND r.status = 'submitted' AND r.visit_type = 'installation'
                      AND (jsonb_typeof(r.units) = 'array' OR r.submitted_at >= v_cut))
       AND EXISTS (SELECT 1 FROM inventory.booking_needs(b.id) n WHERE n.cls IN ('eligible', 'unmapped'))
     ORDER BY b.installed_at DESC NULLS LAST LIMIT least(greatest(coalesce(p_limit, 50), 1), 200)) x), '[]'::jsonb);
END $$;

CREATE OR REPLACE FUNCTION inventory.api_installation_process(p_actor uuid, p_email text, p_booking uuid, p_warehouse integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE b record;
BEGIN
  IF p_actor IS NULL THEN PERFORM inventory.fail('not_signed_in', 'Sign in to continue.'); END IF;
  IF NOT inventory.has_any(p_actor, p_email, 'reconciliation.resolve') THEN PERFORM inventory.fail('forbidden', 'You do not have permission to do this.'); END IF;
  PERFORM inventory.require_module(true);
  IF p_warehouse IS NOT NULL THEN PERFORM inventory.require(p_actor, p_email, 'reconciliation.resolve', p_warehouse); END IF;
  IF NOT inventory.install_enabled() THEN PERFORM inventory.fail('auto_gin_off', 'Automatic installation stock posting is switched off.'); END IF;
  SELECT bk.id, bk.installer_id, bk.status INTO b FROM public.bookings bk WHERE bk.id = p_booking;
  IF NOT FOUND THEN PERFORM inventory.fail('not_found', 'No such booking.'); END IF;
  IF b.status NOT IN ('installed', 'completed') THEN PERFORM inventory.fail('not_installed', 'The booking is not installed yet.'); END IF;
  IF NOT EXISTS (SELECT 1 FROM public.inspection_reports r WHERE r.booking_id = b.id AND r.installer_id = b.installer_id AND r.status = 'submitted' AND r.visit_type = 'installation') THEN
    PERFORM inventory.fail('no_pir', 'There is no submitted installation PIR for this booking.');
  END IF;
  PERFORM inventory.set_actor(p_actor, p_email, 'process installation');
  RETURN inventory.install_run(b.id, p_actor, p_email, true, p_warehouse, false);
END $$;

-- Items list: also report whether automatic deduction is on (the Items page shows and toggles it).
CREATE OR REPLACE FUNCTION inventory.api_list_items(p_actor uuid, p_email text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF p_actor IS NULL THEN PERFORM inventory.fail('not_signed_in', 'Sign in to continue.'); END IF;
  IF NOT (inventory.has_any(p_actor, p_email, 'inventory.view') OR inventory.can(p_actor, p_email, 'item.manage')) THEN
    PERFORM inventory.fail('forbidden', 'You do not have permission to do this.');
  END IF;
  RETURN coalesce((SELECT jsonb_agg(jsonb_build_object(
      'id', i.id, 'product_model_id', i.product_model_id, 'product_name', m.model_name, 'kind', i.kind, 'sku', i.sku, 'name', i.name, 'unit', i.unit,
      'tracking', i.tracking, 'is_active', i.is_active, 'stock_enabled', i.stock_enabled, 'auto_install_deduct', i.auto_install_deduct,
      'on_hand', coalesce((SELECT sum(b.on_hand) FROM inventory.balance b WHERE b.item_id = i.id AND b.bucket = 'available'), 0),
      'has_history', inventory.item_has_history(i.id)) ORDER BY i.name)
    FROM inventory.item i LEFT JOIN public.product_models m ON m.id = i.product_model_id), '[]'::jsonb);
END $$;

REVOKE ALL ON FUNCTION
  inventory.booking_needs(uuid), inventory.install_run(uuid, uuid, text, boolean, integer, boolean),
  inventory.api_booking_stock(uuid, text, uuid), inventory.api_set_item_auto_deduct(uuid, text, uuid, boolean, text),
  inventory.api_installations_unprocessed(uuid, text, integer), inventory.api_installation_process(uuid, text, uuid, integer)
FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION
  inventory.api_booking_stock(uuid, text, uuid), inventory.api_set_item_auto_deduct(uuid, text, uuid, boolean, text),
  inventory.api_installations_unprocessed(uuid, text, integer), inventory.api_installation_process(uuid, text, uuid, integer)
TO postgres;

RESET ROLE;

-- ---- 7. public wrappers -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.inv_set_item_auto_deduct(p_item_id uuid, p_enabled boolean, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN PERFORM inventory.api_set_item_auto_deduct(auth.uid(), auth.jwt() ->> 'email', p_item_id, p_enabled, p_reason); END $$;
CREATE OR REPLACE FUNCTION public.inv_installations_unprocessed(p_limit integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN RETURN inventory.api_installations_unprocessed(auth.uid(), auth.jwt() ->> 'email', p_limit); END $$;
CREATE OR REPLACE FUNCTION public.inv_installation_process(p_booking uuid, p_warehouse integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN RETURN inventory.api_installation_process(auth.uid(), auth.jwt() ->> 'email', p_booking, p_warehouse); END $$;

REVOKE ALL ON FUNCTION public.inv_set_item_auto_deduct(uuid, boolean, text), public.inv_installations_unprocessed(integer),
  public.inv_installation_process(uuid, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.inv_set_item_auto_deduct(uuid, boolean, text), public.inv_installations_unprocessed(integer),
  public.inv_installation_process(uuid, integer) TO authenticated;

NOTIFY pgrst, 'reload schema';

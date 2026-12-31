-- v150: installation (PIR) stock usage + reconciliation. Requires v145, v146, v148, v149.
--
-- WHAT THIS DOES
--   * Adds the ONLY door through which an installation GIN can exist: inventory.install_run(), reached
--     from public.inv_installation_complete(booking) (the installer) or public.inv_recon_retry() (a manager).
--   * That door is closed unless ALL of these hold: module state 'on', install_auto_gin = true AND
--     booking_hardening_verified_at is set (v147 reviewed, applied and verified). All three are OFF/NULL
--     after this migration, so after it NOTHING is recorded, approved, posted or deducted.
--   * It never trusts a bookings status change. The caller is the authenticated session (auth.uid()); the
--     function re-reads the booking, the installer, the SUBMITTED installation PIR(s), the item mapping,
--     the serial and the source warehouse itself.
--   * Anything that cannot be validated is NOT an error for the installer: the usage is recorded
--     (inventory.usage_event) and an OPEN reconciliation (inventory.reconciliation) is created for the
--     warehouse managers. Stock is never guessed, never negative, serials are never invented (D7).
--   * One installation GIN per booking (DD8): posting_key 'install:<booking_id>' is unique, so a repeated
--     PIR submission, a retry, or installed -> completed cannot deduct twice.
--   * Automatic approval is a 'system' approval row and is accepted ONLY for an installation document, inside
--     the gate. Manual documents can never be system-approved (guard below).
--   * No automatic reversal (D10). A PIR that changes after posting opens a reconciliation; the physical
--     movement is corrected by an authorised reversal/return workflow (not part of this migration).
--   * Nothing here calls the PIR screens, adds a bookings trigger, a cron job, e-mail or SMS.
--
-- WHAT IT DOES NOT DO: it does not touch bookings, inspection_reports, PIR UI, warranty, invoicing or ZATCA.
--
-- UNDO: v150_inventory_pir_reconciliation_undo.sql (refuses once any usage event exists).
-- =============================================================================
-- 0. Prerequisites
-- =============================================================================
DO $pre$
DECLARE v_missing text[] := ARRAY[]::text[]; x text;
BEGIN
  FOREACH x IN ARRAY ARRAY['inventory.document','inventory.document_line','inventory.approval','inventory.ledger','inventory.balance',
                           'inventory.serial_unit','inventory.item','inventory.setting','inventory.delivery_note',
                           'public.bookings','public.inspection_reports','public.installers','public.booking_items','public.product_models'] LOOP
    IF to_regclass(x) IS NULL THEN v_missing := v_missing || ('table ' || x); END IF;
  END LOOP;
  FOREACH x IN ARRAY ARRAY['inventory.post_document(uuid,uuid,date,jsonb)','inventory.find_or_create_document(text,text,text,uuid,integer,integer,text,text,uuid,text,uuid,text,text,text)',
                           'inventory.make_delivery_note(uuid,uuid)','inventory.has_any(uuid,text,text)','public.inv__user_names(uuid[])'] LOOP
    IF to_regprocedure(x) IS NULL THEN v_missing := v_missing || ('function ' || x); END IF;
  END LOOP;
  IF array_length(v_missing, 1) > 0 THEN
    RAISE EXCEPTION 'v150 prerequisites missing: %', array_to_string(v_missing, '; ')
      USING HINT = 'Apply v145, v146, v148 and v149 first. Nothing was changed.';
  END IF;
END
$pre$;

-- The validation reads a few columns of four H2O tables, as the no-login owner role only. READ-ONLY and column-scoped;
-- no write grant on any H2O table. (REFERENCES on bookings(id) is for the one-GIN-per-booking foreign key.)
GRANT SELECT (id, installer_id, status, product_model, product_qty, booking_reference, customer_name) ON public.bookings TO inventory_owner;
GRANT REFERENCES (id) ON public.bookings TO inventory_owner;
GRANT SELECT (id, booking_id, installer_id, visit_type, status, ro_model, serial_no, submitted_at) ON public.inspection_reports TO inventory_owner;
GRANT SELECT (id, name, is_active) ON public.installers TO inventory_owner;
GRANT SELECT (booking_id, product_model, qty) ON public.booking_items TO inventory_owner;
DO $pol$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['bookings', 'inspection_reports', 'installers', 'booking_items'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS inv_owner_read ON public.%I', t);
    EXECUTE format('CREATE POLICY inv_owner_read ON public.%I FOR SELECT TO inventory_owner USING (true)', t);
  END LOOP;
END
$pol$;

SET LOCAL ROLE inventory_owner;

-- =============================================================================
-- 1. Tables: usage_event (what was used) and reconciliation (what needs a person)
-- =============================================================================
CREATE TABLE IF NOT EXISTS inventory.usage_event (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  posting_key         text NOT NULL UNIQUE CHECK (posting_key = 'install:' || booking_id::text),
  booking_id          uuid NOT NULL UNIQUE REFERENCES public.bookings (id) ON DELETE RESTRICT,   -- one installation GIN per booking
  booking_reference   text,
  installer_id        uuid NOT NULL,
  status              text NOT NULL CHECK (status IN ('pending', 'posted', 'dismissed')),
  units               jsonb NOT NULL DEFAULT '[]'::jsonb,        -- [{pir_id, model, item_id, serial_no}] as read at the last attempt
  units_hash          text,                                      -- hash of the unit set that was posted
  source_warehouse_id integer REFERENCES public.warehouses (id) ON DELETE RESTRICT,
  gin_id              uuid UNIQUE REFERENCES inventory.document (id) ON DELETE RESTRICT,
  attempts            integer NOT NULL DEFAULT 0,
  first_seen_at       timestamptz NOT NULL DEFAULT now(),
  last_attempt_at     timestamptz,
  posted_at           timestamptz,
  CHECK ((status = 'posted') = (gin_id IS NOT NULL))
);
CREATE TABLE IF NOT EXISTS inventory.reconciliation (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  usage_event_id uuid NOT NULL REFERENCES inventory.usage_event (id) ON DELETE RESTRICT,
  reason_code    text NOT NULL,
  detail         text,
  warehouse_id   integer REFERENCES public.warehouses (id) ON DELETE RESTRICT,   -- known source warehouse, if any
  status         text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dismissed')),
  opened_at      timestamptz NOT NULL DEFAULT now(),
  resolved_at    timestamptz,
  resolved_by    uuid,
  resolution     text,
  CHECK ((status = 'open') = (resolved_at IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS reconciliation_one_open ON inventory.reconciliation (usage_event_id) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS reconciliation_status_idx ON inventory.reconciliation (status, opened_at DESC);

DO $t$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['usage_event', 'reconciliation'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS no_delete ON inventory.%I', t);
    EXECUTE format('CREATE TRIGGER no_delete BEFORE DELETE OR TRUNCATE ON inventory.%I FOR EACH STATEMENT EXECUTE FUNCTION inventory.no_delete()', t);
    EXECUTE format('DROP TRIGGER IF EXISTS audit ON inventory.%I', t);
    EXECUTE format('CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON inventory.%I FOR EACH ROW EXECUTE FUNCTION inventory.audit_row()', t);
    EXECUTE format('ALTER TABLE inventory.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON inventory.%I FROM PUBLIC, anon, authenticated, service_role', t);
  END LOOP;
END
$t$;

-- =============================================================================
-- 2. The gate, and the guards that only the gate can open
-- =============================================================================
-- Enabled = module on + automatic installation GIN on + booking hardening verified.
CREATE OR REPLACE FUNCTION inventory.install_enabled() RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT coalesce((SELECT s.state = 'on' AND s.install_auto_gin AND s.booking_hardening_verified_at IS NOT NULL FROM inventory.setting s WHERE s.id = 1), false)
$$;

-- Open only while inventory.install_run() is executing (transaction-local flag set by that function) AND enabled.
CREATE OR REPLACE FUNCTION inventory.install_gate_open() RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT current_user = 'inventory_owner' AND current_setting('inventory.install_ctx', true) IS NOT DISTINCT FROM 'on' AND inventory.install_enabled()
$$;

-- A system approval exists, and only for installation documents (checked in approval_guard).
DO $c$
DECLARE v_name text;
BEGIN
  SELECT c.conname INTO v_name FROM pg_constraint c
   WHERE c.conrelid = 'inventory.approval'::regclass AND c.contype = 'c' AND pg_get_constraintdef(c.oid) ILIKE '%decided_via%';
  IF v_name IS NOT NULL THEN EXECUTE format('ALTER TABLE inventory.approval DROP CONSTRAINT %I', v_name); END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'inventory.approval'::regclass AND conname = 'approval_decided_via_known') THEN
    ALTER TABLE inventory.approval ADD CONSTRAINT approval_decided_via_known CHECK (decided_via IN ('person', 'system'));
  END IF;
END
$c$;

CREATE OR REPLACE FUNCTION inventory.approval_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE d inventory.document;
BEGIN
  SELECT * INTO d FROM inventory.document WHERE id = NEW.document_id FOR UPDATE;
  IF d.status <> 'submitted' THEN
    PERFORM inventory.fail('not_submitted', 'Only a submitted document can be approved or rejected.');
  END IF;
  IF d.source_type = 'installation' THEN
    -- the single automatic path: a system approval of an installation GIN, inside the open gate
    IF NEW.decided_via <> 'system' OR NEW.decision <> 'approved' OR d.doc_type <> 'GIN' OR d.issue_kind IS DISTINCT FROM 'installation'
       OR d.posting_key <> 'install:' || coalesce(d.source_id::text, '') OR NOT inventory.install_gate_open() THEN
      PERFORM inventory.fail('installation_gin_disabled', 'Installation documents can only be approved by the validated installation process, and only when it is enabled.');
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.decided_via <> 'person' THEN
    PERFORM inventory.fail('system_approval_denied', 'Only an installation document can be approved automatically.');
  END IF;
  IF NEW.decided_by = d.created_by OR NEW.decided_by = d.submitted_by THEN
    PERFORM inventory.fail('own_request', 'You cannot approve or reject a document that you created or submitted.');
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION inventory.document_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.source_type = 'installation' AND NEW.status <> 'draft' THEN
      PERFORM inventory.fail('installation_gin_disabled', 'Installation documents can only be drafts when created.');
    END IF;
    IF NEW.source_type = 'manual' AND NEW.status <> 'draft' THEN
      PERFORM inventory.fail('bad_status', 'A manual document starts as a draft.');
    END IF;
    IF NEW.status IN ('posted', 'reversed') THEN
      PERFORM inventory.fail('bad_status', 'A document becomes posted only through the posting engine.');
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status IN ('posted', 'reversed', 'rejected', 'cancelled')
     AND NOT (OLD.status = 'posted' AND NEW.status = 'reversed' AND to_jsonb(NEW) - 'status' = to_jsonb(OLD) - 'status') THEN
    PERFORM inventory.fail('document_locked', format('%s is %s and cannot be changed.', OLD.doc_no, OLD.status));
  END IF;
  IF (NEW.doc_type, NEW.doc_no, NEW.posting_key, NEW.created_by, NEW.source_type) IS DISTINCT FROM
     (OLD.doc_type, OLD.doc_no, OLD.posting_key, OLD.created_by, OLD.source_type) THEN
    PERFORM inventory.fail('document_locked', 'The type, number, key, source and author of a document cannot be changed.');
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
       (OLD.status = 'draft'     AND NEW.status IN ('submitted', 'cancelled'))
    OR (OLD.status = 'submitted' AND NEW.status IN ('approved', 'rejected', 'cancelled'))
    OR (OLD.status = 'approved'  AND NEW.status IN ('posted', 'cancelled'))
    OR (OLD.status = 'posted'    AND NEW.status = 'reversed')) THEN
    PERFORM inventory.fail('bad_status', format('A document cannot go from %s to %s.', OLD.status, NEW.status));
  END IF;
  IF NEW.source_type = 'installation' AND NEW.status IS DISTINCT FROM OLD.status AND NEW.status IN ('submitted', 'approved', 'posted') THEN
    IF NOT inventory.install_gate_open() THEN
      PERFORM inventory.fail('installation_gin_disabled', 'Installation documents move only through the validated installation process, and only when it is enabled.');
    END IF;
    IF NEW.status = 'approved' AND NOT EXISTS (SELECT 1 FROM inventory.approval a WHERE a.document_id = NEW.id AND a.decision = 'approved' AND a.decided_via = 'system') THEN
      PERFORM inventory.fail('needs_approval', 'An installation document needs its system approval record.');
    END IF;
  END IF;
  IF NEW.status = 'approved' AND OLD.status <> 'approved' AND NEW.source_type = 'manual'
     AND NOT EXISTS (SELECT 1 FROM inventory.approval a WHERE a.document_id = NEW.id AND a.decision = 'approved' AND a.decided_via = 'person') THEN
    PERFORM inventory.fail('needs_approval', 'A manual document needs an approval from another person.');
  END IF;
  IF NEW.status = 'posted' AND OLD.status <> 'posted'
     AND (current_user <> 'inventory_owner' OR current_setting('inventory.engine', true) IS DISTINCT FROM 'on') THEN
    PERFORM inventory.fail('engine_only', 'A document becomes posted only through the posting engine.');
  END IF;
  RETURN NEW;
END $$;

-- Posting engine: identical to v146 except for the installation branch, which now needs the open gate,
-- the validated key and a SYSTEM approval. Everything else is unchanged.
CREATE OR REPLACE FUNCTION inventory.post_document(p_document_id uuid, p_actor uuid, p_posting_date date, p_entries jsonb) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE d inventory.document; v_n integer; v_prev text := coalesce(current_setting('inventory.engine', true), ''); v_orig_rows integer; v_rev_rows integer;
BEGIN
  PERFORM inventory.assert_owner();
  PERFORM inventory.require_module(true);
  SELECT * INTO d FROM inventory.document WHERE id = p_document_id FOR UPDATE;
  IF NOT FOUND THEN PERFORM inventory.fail('not_found', 'The document does not exist.'); END IF;
  IF d.status = 'posted' OR d.status = 'reversed' THEN        -- idempotent replay: nothing is written
    RETURN jsonb_build_object('document_id', d.id, 'status', d.status, 'replayed', true,
                              'entries', (SELECT count(*) FROM inventory.ledger l WHERE l.document_id = d.id));
  END IF;
  IF d.status <> 'approved' THEN PERFORM inventory.fail('not_approved', 'Only an approved document can be posted.'); END IF;
  IF d.source_type = 'installation' THEN
    IF NOT inventory.install_gate_open() OR d.doc_type <> 'GIN' OR d.issue_kind IS DISTINCT FROM 'installation'
       OR d.posting_key <> 'install:' || coalesce(d.source_id::text, '')
       OR NOT EXISTS (SELECT 1 FROM inventory.approval a WHERE a.document_id = d.id AND a.decision = 'approved' AND a.decided_via = 'system') THEN
      PERFORM inventory.fail('installation_gin_disabled', 'Installation documents can be posted only by the validated installation process, and only when it is enabled.');
    END IF;
  ELSIF d.source_type = 'manual' THEN
    IF NOT EXISTS (SELECT 1 FROM inventory.approval a
                    WHERE a.document_id = d.id AND a.decision = 'approved' AND a.decided_via = 'person'
                      AND a.decided_by <> d.created_by AND a.decided_by IS DISTINCT FROM d.submitted_by) THEN
      PERFORM inventory.fail('needs_approval', 'A manual document needs an approval from someone other than its creator and submitter.');
    END IF;
  ELSIF d.ref_document_id IS NULL THEN
    PERFORM inventory.fail('bad_source', 'A transfer movement must reference its transfer document.');
  END IF;

  v_n := inventory.post_entries(d.id, p_entries, p_actor, p_posting_date);
  IF d.reverses_id IS NOT NULL THEN                            -- a reversal must undo the whole original, not a part
    SELECT count(*) INTO v_orig_rows FROM inventory.ledger l WHERE l.document_id = d.reverses_id;
    SELECT count(DISTINCT l.reverses_id) INTO v_rev_rows FROM inventory.ledger l WHERE l.document_id = d.id;
    IF v_orig_rows <> v_rev_rows THEN PERFORM inventory.fail('partial_reversal', 'A reversal must cover every line of the original document.'); END IF;
  END IF;
  PERFORM set_config('inventory.engine', 'on', true);
  UPDATE inventory.document SET status = 'posted', posting_date = p_posting_date, posted_by = p_actor, posted_at = now() WHERE id = d.id;
  IF d.reverses_id IS NOT NULL THEN UPDATE inventory.document SET status = 'reversed' WHERE id = d.reverses_id; END IF;
  PERFORM set_config('inventory.engine', v_prev, true);
  RETURN jsonb_build_object('document_id', d.id, 'status', 'posted', 'replayed', false, 'entries', v_n);
END $$;

-- =============================================================================
-- 3. The installation process
-- =============================================================================
-- Opens (or updates) the ONE open reconciliation of an event and keeps the event pending.
CREATE OR REPLACE FUNCTION inventory.recon_open(p_event uuid, p_code text, p_detail text, p_wh integer) RETURNS void
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  INSERT INTO inventory.reconciliation (usage_event_id, reason_code, detail, warehouse_id) VALUES (p_event, p_code, p_detail, p_wh)
  ON CONFLICT (usage_event_id) WHERE status = 'open'
  DO UPDATE SET reason_code = EXCLUDED.reason_code, detail = EXCLUDED.detail, warehouse_id = coalesce(EXCLUDED.warehouse_id, inventory.reconciliation.warehouse_id);
END $$;

-- p_caller   : who is acting (the installer, or the manager retrying) - taken from the session by the wrapper
-- p_manager  : true when a manager retries (then p_wh / p_partial may be given and the manager's right is checked by the caller)
-- Returns jsonb; NEVER raises for business reasons (only for identity/permission, checked by the api_* function before).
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

-- =============================================================================
-- 4. API (SECURITY DEFINER, owner inventory_owner, executable by postgres only)
-- =============================================================================
-- The installer reports "my installation PIR is submitted". The caller must be the booking's assigned installer.
CREATE OR REPLACE FUNCTION inventory.api_installation_complete(p_actor uuid, p_email text, p_booking_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE b record;
BEGIN
  IF p_actor IS NULL THEN PERFORM inventory.fail('not_signed_in', 'Sign in to continue.'); END IF;
  IF NOT inventory.install_enabled() THEN          -- closed gate: nothing is read, recorded, approved or deducted
    RETURN jsonb_build_object('recorded', false, 'reason', 'disabled');
  END IF;
  SELECT bk.id, bk.installer_id, bk.status INTO b FROM public.bookings bk WHERE bk.id = p_booking_id;
  IF NOT FOUND OR b.installer_id IS DISTINCT FROM p_actor
     OR NOT EXISTS (SELECT 1 FROM public.installers i WHERE i.id = p_actor AND i.is_active) THEN
    PERFORM inventory.fail('forbidden', 'This booking is not assigned to you.');
  END IF;
  IF b.status NOT IN ('installed', 'completed') THEN
    RETURN jsonb_build_object('recorded', false, 'reason', 'booking_not_installed');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.inspection_reports r WHERE r.booking_id = b.id AND r.installer_id = b.installer_id AND r.status = 'submitted' AND r.visit_type = 'installation') THEN
    RETURN jsonb_build_object('recorded', false, 'reason', 'no_submitted_pir');
  END IF;
  RETURN inventory.install_run(b.id, p_actor, p_email, false, NULL, false);
END $$;

-- Who may see a reconciliation: Master Admin; a manager with the right for its warehouse, or (warehouse not known yet) any manager with the right somewhere.
CREATE OR REPLACE FUNCTION inventory.recon_visible(p_actor uuid, p_email text, p_wh integer) RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT CASE WHEN p_wh IS NULL THEN inventory.has_any(p_actor, p_email, 'reconciliation.resolve')
              ELSE inventory.can(p_actor, p_email, 'reconciliation.resolve', p_wh) END
$$;

CREATE OR REPLACE FUNCTION inventory.api_recon_list(p_actor uuid, p_email text, p_status text, p_limit integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF p_actor IS NULL THEN PERFORM inventory.fail('not_signed_in', 'Sign in to continue.'); END IF;
  IF NOT inventory.has_any(p_actor, p_email, 'reconciliation.resolve') THEN PERFORM inventory.fail('forbidden', 'You do not have permission to do this.'); END IF;
  PERFORM inventory.require_module(false);
  RETURN coalesce((SELECT jsonb_agg(x.j ORDER BY x.opened DESC) FROM (
    SELECT r.opened_at AS opened, jsonb_build_object(
        'id', r.id, 'status', r.status, 'reason_code', r.reason_code, 'detail', r.detail, 'opened_at', r.opened_at, 'resolved_at', r.resolved_at, 'resolution', r.resolution,
        'warehouse_id', r.warehouse_id, 'warehouse_name', (SELECT w.name FROM public.warehouses w WHERE w.id = r.warehouse_id),
        'booking_id', e.booking_id, 'booking_reference', e.booking_reference, 'installer_id', e.installer_id,
        'installer_name', (SELECT i.name FROM public.installers i WHERE i.id = e.installer_id), 'attempts', e.attempts, 'event_status', e.status,
        'units', coalesce((SELECT jsonb_agg(jsonb_build_object('model', u ->> 'model', 'serial_no', u ->> 'serial_no')) FROM jsonb_array_elements(e.units) u WHERE u ->> 'item_id' IS NOT NULL), '[]'::jsonb)) AS j
      FROM inventory.reconciliation r JOIN inventory.usage_event e ON e.id = r.usage_event_id
     WHERE (p_status IS NULL OR r.status = p_status) AND inventory.recon_visible(p_actor, p_email, r.warehouse_id)
     ORDER BY r.opened_at DESC LIMIT least(greatest(coalesce(p_limit, 100), 1), 200)) x), '[]'::jsonb);
END $$;

CREATE OR REPLACE FUNCTION inventory.api_recon_count(p_actor uuid, p_email text) RETURNS integer
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF p_actor IS NULL OR NOT inventory.has_any(p_actor, p_email, 'reconciliation.resolve') OR inventory.module_state() = 'off' THEN RETURN 0; END IF;
  RETURN (SELECT count(*)::integer FROM inventory.reconciliation r WHERE r.status = 'open' AND inventory.recon_visible(p_actor, p_email, r.warehouse_id));
END $$;

-- A manager retries after fixing the cause (stock received, serial corrected, warehouse chosen, smaller quantity confirmed).
CREATE OR REPLACE FUNCTION inventory.api_recon_retry(p_actor uuid, p_email text, p_recon_id uuid, p_warehouse_id integer, p_accept_partial boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE r inventory.reconciliation; e inventory.usage_event; v_wh integer;
BEGIN
  IF p_actor IS NULL THEN PERFORM inventory.fail('not_signed_in', 'Sign in to continue.'); END IF;
  SELECT * INTO r FROM inventory.reconciliation WHERE id = p_recon_id;
  IF NOT FOUND THEN PERFORM inventory.fail('not_found', 'No such reconciliation.'); END IF;
  SELECT * INTO e FROM inventory.usage_event WHERE id = r.usage_event_id;
  v_wh := coalesce(p_warehouse_id, r.warehouse_id);
  IF NOT inventory.recon_visible(p_actor, p_email, r.warehouse_id) THEN PERFORM inventory.fail('forbidden', 'You do not have permission to do this.'); END IF;
  IF v_wh IS NOT NULL THEN PERFORM inventory.require(p_actor, p_email, 'reconciliation.resolve', v_wh); END IF;     -- may only post from a warehouse they may resolve for
  IF NOT inventory.install_enabled() THEN PERFORM inventory.fail('auto_gin_off', 'Automatic installation stock posting is switched off.'); END IF;
  IF r.status <> 'open' THEN PERFORM inventory.fail('not_open', 'This reconciliation is already closed.'); END IF;
  PERFORM inventory.set_actor(p_actor, p_email, 'reconciliation retry');
  RETURN inventory.install_run(e.booking_id, p_actor, p_email, true, v_wh, coalesce(p_accept_partial, false));
END $$;

-- Closing without posting stock: Master Admin only, with a reason. (The physical difference must then be handled outside.)
CREATE OR REPLACE FUNCTION inventory.api_recon_dismiss(p_actor uuid, p_email text, p_recon_id uuid, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE r inventory.reconciliation;
BEGIN
  IF p_actor IS NULL THEN PERFORM inventory.fail('not_signed_in', 'Sign in to continue.'); END IF;
  IF NOT inventory.is_master(p_email) THEN PERFORM inventory.fail('forbidden', 'Only the Master Admin can close a reconciliation without posting stock.'); END IF;
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN PERFORM inventory.fail('reason_required', 'Give a reason.'); END IF;
  SELECT * INTO r FROM inventory.reconciliation WHERE id = p_recon_id FOR UPDATE;
  IF NOT FOUND OR r.status <> 'open' THEN PERFORM inventory.fail('not_open', 'This reconciliation is not open.'); END IF;
  PERFORM inventory.set_actor(p_actor, p_email, p_reason);
  UPDATE inventory.reconciliation SET status = 'dismissed', resolved_at = now(), resolved_by = p_actor, resolution = btrim(p_reason) WHERE id = r.id;
  UPDATE inventory.usage_event SET status = 'dismissed' WHERE id = r.usage_event_id AND status = 'pending';
END $$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA inventory FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION
  inventory.api_installation_complete(uuid, text, uuid), inventory.api_recon_list(uuid, text, text, integer),
  inventory.api_recon_count(uuid, text), inventory.api_recon_retry(uuid, text, uuid, integer, boolean),
  inventory.api_recon_dismiss(uuid, text, uuid, text)
TO postgres;

RESET ROLE;

-- =============================================================================
-- 5. Public wrappers (owner postgres, SECURITY DEFINER, no actor argument)
-- =============================================================================
CREATE OR REPLACE FUNCTION public.inv_installation_complete(p_booking_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN RETURN inventory.api_installation_complete(auth.uid(), auth.jwt() ->> 'email', p_booking_id); END $$;

CREATE OR REPLACE FUNCTION public.inv_recon_list(p_status text, p_limit integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN RETURN inventory.api_recon_list(auth.uid(), auth.jwt() ->> 'email', p_status, p_limit); END $$;

CREATE OR REPLACE FUNCTION public.inv_recon_count() RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN RETURN inventory.api_recon_count(auth.uid(), auth.jwt() ->> 'email'); END $$;

CREATE OR REPLACE FUNCTION public.inv_recon_retry(p_recon_id uuid, p_warehouse_id integer, p_accept_partial boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN RETURN inventory.api_recon_retry(auth.uid(), auth.jwt() ->> 'email', p_recon_id, p_warehouse_id, p_accept_partial); END $$;

CREATE OR REPLACE FUNCTION public.inv_recon_dismiss(p_recon_id uuid, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN PERFORM inventory.api_recon_dismiss(auth.uid(), auth.jwt() ->> 'email', p_recon_id, p_reason); END $$;

REVOKE ALL ON FUNCTION
  public.inv_installation_complete(uuid), public.inv_recon_list(text, integer), public.inv_recon_count(),
  public.inv_recon_retry(uuid, integer, boolean), public.inv_recon_dismiss(uuid, text)
FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION
  public.inv_installation_complete(uuid), public.inv_recon_list(text, integer), public.inv_recon_count(),
  public.inv_recon_retry(uuid, integer, boolean), public.inv_recon_dismiss(uuid, text)
TO authenticated;

NOTIFY pgrst, 'reload schema';

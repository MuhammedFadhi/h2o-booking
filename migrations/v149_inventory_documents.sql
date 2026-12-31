-- v149: inventory document workflows (GRN, GIN, Stock Request, Stock Transfer, Delivery Note). Requires v145, v146, v148.
--
-- WHAT THIS DOES
--   * GRN (goods receipt):   draft -> submitted -> approved by ANOTHER person -> posted (stock +).
--   * GIN (external issue):  draft -> submitted -> approved by ANOTHER person -> posted (stock -).
--                            A Delivery Note is created in the same transaction as a posted EXTERNAL GIN
--                            (never for transfers). A Delivery Note moves no stock and carries no money.
--   * Stock Request (SR):    the receiving warehouse asks a supplying warehouse. Stock Transfer (ST): the sending
--                            side prepares a move. Both: draft -> submitted -> approved by ANOTHER person ->
--                            dispatched (a GIN of kind "transfer" is created and posted: stock leaves the source and
--                            becomes in-transit stock) -> received, in one or more receipts (each receipt is a GRN
--                            movement; stock leaves transit and enters the destination). The approval of the SR/ST
--                            covers the movement documents, they need no second approval.
--                            PROPOSED reading of "approved request converted into GIN": the supplying manager's
--                            dispatch creates and posts that GIN. Pending management confirmation.
--   * Retries are safe: every create / dispatch / receipt carries a durable key; the same key and content returns
--     the same document and never posts twice; the same key with other content is refused.
--   * Read functions for lists, detail, ledger history, serial pick lists, delivery notes.
--
-- WHAT THIS DOES NOT DO
--   No reversal workflow, no rejection / return of short or damaged transfer quantities (stock stays in transit
--   until received), no PIR integration (v150), no financial values anywhere.
--
-- Undo: v149_inventory_documents_undo.sql (refuses if any document exists).

-- =============================================================================
-- 0. Prerequisites
-- =============================================================================
DO $pre$
DECLARE v_missing text[] := ARRAY[]::text[]; x text;
BEGIN
  FOREACH x IN ARRAY ARRAY['inventory.document','inventory.document_line','inventory.approval','inventory.ledger','inventory.balance',
                           'inventory.serial_unit','inventory.item','inventory.permission_rule','inventory.doc_sequence'] LOOP
    IF to_regclass(x) IS NULL THEN v_missing := v_missing || ('table ' || x); END IF;
  END LOOP;
  FOREACH x IN ARRAY ARRAY['inventory.post_document(uuid,uuid,date,jsonb)','inventory.find_or_create_document(text,text,text,uuid,integer,integer,text,text,uuid,text,uuid,text,text,text)',
                           'inventory.next_doc_no(text)','inventory.api_authorize(uuid,text,text,integer)','inventory.item_has_history(uuid)',
                           'public.inv__user_names(uuid[])','inventory.has_any(uuid,text,text)'] LOOP
    IF to_regprocedure(x) IS NULL THEN v_missing := v_missing || ('function ' || x); END IF;
  END LOOP;
  IF array_length(v_missing, 1) > 0 THEN
    RAISE EXCEPTION 'v149 prerequisites missing: %', array_to_string(v_missing, '; ')
      USING HINT = 'Apply v145, v146 and v148 first. Nothing was changed.';
  END IF;
END
$pre$;

SET LOCAL ROLE inventory_owner;

-- =============================================================================
-- 1. Schema additions (additive)
-- =============================================================================
ALTER TABLE inventory.document
  ADD COLUMN IF NOT EXISTS recipient_name text,
  ADD COLUMN IF NOT EXISTS recipient_ref  text,
  ADD COLUMN IF NOT EXISTS dispatched_at  timestamptz,
  ADD COLUMN IF NOT EXISTS dispatched_by  uuid;

CREATE TABLE IF NOT EXISTS inventory.delivery_note (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dn_no               text NOT NULL UNIQUE,
  gin_id              uuid NOT NULL UNIQUE REFERENCES inventory.document (id) ON DELETE RESTRICT,
  gin_no              text NOT NULL,
  from_warehouse_id   integer NOT NULL REFERENCES public.warehouses (id) ON DELETE RESTRICT,
  from_warehouse_name text NOT NULL,
  recipient_name      text,
  recipient_ref       text,
  posting_date        date NOT NULL,
  issued_by           uuid NOT NULL,
  issued_at           timestamptz NOT NULL DEFAULT now(),
  -- A frozen copy of what left the warehouse. By construction there is no price or value in it.
  lines               jsonb NOT NULL
);
DROP TRIGGER IF EXISTS append_only ON inventory.delivery_note;
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON inventory.delivery_note FOR EACH STATEMENT EXECUTE FUNCTION inventory.append_only();
DROP TRIGGER IF EXISTS audit ON inventory.delivery_note;
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON inventory.delivery_note FOR EACH ROW EXECUTE FUNCTION inventory.audit_row();
ALTER TABLE inventory.delivery_note ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON inventory.delivery_note FROM PUBLIC, anon, authenticated, service_role;

INSERT INTO inventory.permission_rule (action, role, scope, configurable, allowed_scopes, note) VALUES
  ('transfer.approve',   'master_admin',      'all',      true, ARRAY['all','assigned','none'], 'PROPOSED default, pending management confirmation'),
  ('transfer.approve',   'warehouse_manager', 'assigned', true, ARRAY['all','assigned','none'], 'PROPOSED default, pending management confirmation'),
  ('delivery_note.view', 'master_admin',      'all',      true, ARRAY['all','assigned','none'], 'PROPOSED default, pending management confirmation'),
  ('delivery_note.view', 'warehouse_manager', 'assigned', true, ARRAY['all','assigned','none'], 'PROPOSED default, pending management confirmation')
ON CONFLICT (action, role) DO NOTHING;

-- =============================================================================
-- 2. Helpers (no browser role can execute any of them)
-- =============================================================================
-- permission action and warehouse that govern one step of one document type
CREATE OR REPLACE FUNCTION inventory.doc_action(p_type text, p_step text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT CASE p_type
    WHEN 'GRN' THEN 'grn.' || CASE p_step WHEN 'cancel' THEN 'create' ELSE p_step END
    WHEN 'GIN' THEN 'gin.' || CASE p_step WHEN 'cancel' THEN 'create' ELSE p_step END
    WHEN 'SR'  THEN CASE p_step WHEN 'approve' THEN 'request.approve' ELSE 'request.create' END
    WHEN 'ST'  THEN CASE p_step WHEN 'approve' THEN 'transfer.approve' ELSE 'transfer.prepare' END
  END
$$;

CREATE OR REPLACE FUNCTION inventory.doc_wh(d inventory.document, p_step text) RETURNS integer
LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT CASE d.doc_type
    WHEN 'GRN' THEN d.to_warehouse_id
    WHEN 'GIN' THEN d.from_warehouse_id
    WHEN 'SR'  THEN CASE WHEN p_step IN ('create', 'submit', 'cancel') THEN d.to_warehouse_id ELSE d.from_warehouse_id END
    WHEN 'ST'  THEN d.from_warehouse_id
  END
$$;

CREATE OR REPLACE FUNCTION inventory.check_stock_warehouse(p_id integer, p_what text) RETURNS void
LANGUAGE plpgsql STABLE SET search_path = '' AS $$
DECLARE w public.warehouses;
BEGIN
  SELECT * INTO w FROM public.warehouses WHERE id = p_id;
  IF NOT FOUND THEN PERFORM inventory.fail('bad_warehouse', format('%s: choose a warehouse.', p_what)); END IF;
  IF NOT w.is_active OR NOT w.stock_enabled THEN
    PERFORM inventory.fail('warehouse_not_stock', format('%s: "%s" is not active and enabled for stock.', p_what, w.name));
  END IF;
END $$;

-- Replaces the lines of a DRAFT. GRN/GIN: one line per unit for serial-tracked items (serial required).
-- SR/ST: quantity lines (the serial numbers are chosen at dispatch).
CREATE OR REPLACE FUNCTION inventory.write_lines(p_doc inventory.document, p_lines jsonb) RETURNS integer
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE l jsonb; v_item inventory.item; v_n integer := 0; v_qty numeric; v_serial text; v_seen text[] := ARRAY[]::text[];
BEGIN
  IF p_lines IS NULL OR jsonb_typeof(p_lines) <> 'array' OR jsonb_array_length(p_lines) = 0 THEN
    PERFORM inventory.fail('no_lines', 'Add at least one line.');
  END IF;
  IF jsonb_array_length(p_lines) > 200 THEN PERFORM inventory.fail('too_many_lines', 'A document can have at most 200 lines.'); END IF;
  DELETE FROM inventory.document_line WHERE document_id = p_doc.id;
  FOR l IN SELECT * FROM jsonb_array_elements(p_lines) LOOP
    BEGIN
      SELECT * INTO v_item FROM inventory.item WHERE id = nullif(l ->> 'item_id', '')::uuid;
      v_qty := (l ->> 'qty')::numeric;
    EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
      PERFORM inventory.fail('bad_line', 'A line has an invalid item or quantity.');
    END;
    IF v_item.id IS NULL OR NOT v_item.is_active OR NOT v_item.stock_enabled THEN
      PERFORM inventory.fail('bad_item', 'A line uses an item that does not exist or is not active and stock-enabled.');
    END IF;
    IF v_qty IS NULL OR v_qty <= 0 OR v_qty <> round(v_qty, 3) THEN
      PERFORM inventory.fail('bad_quantity', format('%s: the quantity must be greater than zero with at most 3 decimals.', v_item.name));
    END IF;
    v_serial := nullif(btrim(coalesce(l ->> 'serial_no', '')), '');
    IF p_doc.doc_type IN ('GRN', 'GIN') AND v_item.tracking = 'serial' THEN
      IF v_qty <> 1 OR v_serial IS NULL THEN
        PERFORM inventory.fail('serial_required', format('%s is serial-tracked: add one line per unit, each with its serial number.', v_item.name));
      END IF;
      IF upper(v_serial) = ANY (v_seen) THEN PERFORM inventory.fail('duplicate_serial', format('Serial %s appears twice.', v_serial)); END IF;
      v_seen := v_seen || upper(v_serial);
    ELSE
      v_serial := NULL;
    END IF;
    IF p_doc.doc_type IN ('SR', 'ST') AND v_item.tracking = 'serial' AND v_qty <> trunc(v_qty) THEN
      PERFORM inventory.fail('bad_quantity', format('%s is serial-tracked: whole units only.', v_item.name));
    END IF;
    v_n := v_n + 1;
    INSERT INTO inventory.document_line (document_id, line_no, item_id, serial_no_entered, unit, qty_requested, note)
    VALUES (p_doc.id, v_n, v_item.id, v_serial, v_item.unit, v_qty, nullif(btrim(coalesce(l ->> 'note', '')), ''));
  END LOOP;
  RETURN v_n;
END $$;

-- Delivery Note for a POSTED EXTERNAL GIN. One per GIN (unique), written once, never changed.
CREATE OR REPLACE FUNCTION inventory.make_delivery_note(p_gin uuid, p_actor uuid) RETURNS text
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE d inventory.document; v_no text;
BEGIN
  SELECT * INTO d FROM inventory.document WHERE id = p_gin;
  IF NOT FOUND OR d.doc_type <> 'GIN' OR d.issue_kind IS DISTINCT FROM 'external' OR d.status <> 'posted' THEN RETURN NULL; END IF;
  SELECT dn_no INTO v_no FROM inventory.delivery_note WHERE gin_id = d.id;
  IF v_no IS NOT NULL THEN RETURN v_no; END IF;
  v_no := inventory.next_doc_no('DN');
  INSERT INTO inventory.delivery_note (dn_no, gin_id, gin_no, from_warehouse_id, from_warehouse_name, recipient_name, recipient_ref, posting_date, issued_by, lines)
  SELECT v_no, d.id, d.doc_no, d.from_warehouse_id, w.name, d.recipient_name, d.recipient_ref, d.posting_date, p_actor,
         coalesce(jsonb_agg(jsonb_build_object('line_no', l.line_no, 'sku', i.sku, 'item', i.name, 'unit', l.unit,
                    'qty', coalesce(l.qty_sent, l.qty_approved, l.qty_requested), 'serial_no', l.serial_no_entered) ORDER BY l.line_no), '[]'::jsonb)
    FROM inventory.document_line l JOIN inventory.item i ON i.id = l.item_id
    JOIN public.warehouses w ON w.id = d.from_warehouse_id
   WHERE l.document_id = d.id AND coalesce(l.qty_sent, l.qty_approved, l.qty_requested) > 0
   GROUP BY w.name;
  RETURN v_no;
END $$;

-- =============================================================================
-- 3. Create / edit a draft
-- =============================================================================
-- p_header: {from_warehouse_id, to_warehouse_id, supplier_name, supplier_ref, recipient_name, recipient_ref, reason}
-- p_lines : [{item_id, qty, serial_no, note}]
-- A new document needs p_key (a client-made reference, kept stable across retries of the same save).
CREATE OR REPLACE FUNCTION inventory.api_doc_save(p_actor uuid, p_email text, p_key text, p_doc_id uuid, p_type text, p_header jsonb, p_lines jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  d inventory.document; r jsonb; v_hash text; v_key text; v_id uuid; h jsonb := coalesce(p_header, '{}'::jsonb);
  v_from integer; v_to integer; v_master boolean;
BEGIN
  IF p_actor IS NULL THEN PERFORM inventory.fail('not_signed_in', 'Sign in to continue.'); END IF;
  PERFORM inventory.require_module(true);
  IF p_type IS NULL OR p_type NOT IN ('GRN', 'GIN', 'SR', 'ST') THEN PERFORM inventory.fail('bad_type', 'Unknown document type.'); END IF;
  BEGIN
    v_from := nullif(h ->> 'from_warehouse_id', '')::integer; v_to := nullif(h ->> 'to_warehouse_id', '')::integer;
  EXCEPTION WHEN invalid_text_representation THEN PERFORM inventory.fail('bad_warehouse', 'Choose a valid warehouse.'); END;
  IF p_type = 'GRN' THEN v_from := NULL; PERFORM inventory.check_stock_warehouse(v_to, 'Receiving warehouse');
    PERFORM inventory.require(p_actor, p_email, 'grn.create', v_to);
  ELSIF p_type = 'GIN' THEN v_to := NULL; PERFORM inventory.check_stock_warehouse(v_from, 'Issuing warehouse');
    PERFORM inventory.require(p_actor, p_email, 'gin.create', v_from);
  ELSE
    PERFORM inventory.check_stock_warehouse(v_from, 'Sending warehouse'); PERFORM inventory.check_stock_warehouse(v_to, 'Receiving warehouse');
    IF v_from = v_to THEN PERFORM inventory.fail('same_warehouse', 'The sending and receiving warehouse must differ.'); END IF;
    IF p_type = 'SR' THEN PERFORM inventory.require(p_actor, p_email, 'request.create', v_to);
    ELSE PERFORM inventory.require(p_actor, p_email, 'transfer.prepare', v_from); END IF;
  END IF;
  PERFORM inventory.set_actor(p_actor, p_email, nullif(btrim(h ->> 'reason'), ''));
  v_master := inventory.is_master(p_email);

  IF p_doc_id IS NULL THEN
    IF p_key IS NULL OR btrim(p_key) = '' OR length(p_key) > 80 THEN PERFORM inventory.fail('bad_key', 'A reference key (1 to 80 characters) is required.'); END IF;
    v_key  := 'doc:' || p_type || ':' || p_actor::text || ':' || btrim(p_key);
    v_hash := md5(jsonb_build_object('t', p_type, 'h', h, 'l', coalesce(p_lines, '[]'::jsonb))::text);
    r := inventory.find_or_create_document(v_key, v_hash, p_type, p_actor, v_from, v_to, CASE WHEN p_type = 'GIN' THEN 'external' END,
                                           'manual', NULL, NULL, NULL, nullif(btrim(h ->> 'supplier_name'), ''), nullif(btrim(h ->> 'supplier_ref'), ''),
                                           nullif(btrim(h ->> 'reason'), ''));
    IF (r ->> 'replayed')::boolean THEN RETURN r; END IF;
    v_id := (r ->> 'id')::uuid;
  ELSE
    SELECT * INTO d FROM inventory.document WHERE id = p_doc_id FOR UPDATE;
    IF NOT FOUND OR d.doc_type <> p_type OR d.source_type <> 'manual' THEN PERFORM inventory.fail('not_found', 'No such document.'); END IF;
    IF d.status <> 'draft' THEN PERFORM inventory.fail('not_draft', 'Only a draft can be edited.'); END IF;
    IF d.created_by <> p_actor AND NOT v_master THEN PERFORM inventory.fail('forbidden', 'Only the author of a draft (or the Master Admin) can edit it.'); END IF;
    UPDATE inventory.document SET from_warehouse_id = v_from, to_warehouse_id = v_to, supplier_name = nullif(btrim(h ->> 'supplier_name'), ''),
           supplier_ref = nullif(btrim(h ->> 'supplier_ref'), ''), reason = nullif(btrim(h ->> 'reason'), '') WHERE id = d.id;
    v_id := d.id;
  END IF;
  IF p_type = 'GIN' THEN
    UPDATE inventory.document SET recipient_name = nullif(btrim(h ->> 'recipient_name'), ''), recipient_ref = nullif(btrim(h ->> 'recipient_ref'), '') WHERE id = v_id;
  END IF;
  SELECT * INTO d FROM inventory.document WHERE id = v_id;
  PERFORM inventory.write_lines(d, p_lines);
  RETURN jsonb_build_object('id', d.id, 'doc_no', d.doc_no, 'status', d.status, 'replayed', false);
END $$;

-- =============================================================================
-- 4. Submit, decide, cancel
-- =============================================================================
CREATE OR REPLACE FUNCTION inventory.api_doc_submit(p_actor uuid, p_email text, p_doc_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE d inventory.document;
BEGIN
  IF p_actor IS NULL THEN PERFORM inventory.fail('not_signed_in', 'Sign in to continue.'); END IF;
  PERFORM inventory.require_module(true);
  SELECT * INTO d FROM inventory.document WHERE id = p_doc_id AND source_type = 'manual' AND doc_type IN ('GRN','GIN','SR','ST') FOR UPDATE;
  IF NOT FOUND THEN PERFORM inventory.fail('not_found', 'No such document.'); END IF;
  PERFORM inventory.require(p_actor, p_email, inventory.doc_action(d.doc_type, 'submit'), inventory.doc_wh(d, 'submit'));
  IF d.status = 'submitted' THEN RETURN jsonb_build_object('id', d.id, 'status', d.status, 'replayed', true); END IF;
  IF d.status <> 'draft' THEN PERFORM inventory.fail('not_draft', 'Only a draft can be submitted.'); END IF;
  IF NOT EXISTS (SELECT 1 FROM inventory.document_line l WHERE l.document_id = d.id) THEN PERFORM inventory.fail('no_lines', 'Add at least one line.'); END IF;
  IF d.doc_type = 'GIN' AND nullif(btrim(coalesce(d.recipient_name, '')), '') IS NULL THEN
    PERFORM inventory.fail('recipient_required', 'An issue to a customer or other party needs the recipient''s name (it appears on the delivery note).');
  END IF;
  PERFORM inventory.set_actor(p_actor, p_email, 'submit');
  UPDATE inventory.document SET status = 'submitted', submitted_by = p_actor, submitted_at = now() WHERE id = d.id;
  RETURN jsonb_build_object('id', d.id, 'status', 'submitted', 'replayed', false);
END $$;

-- p_approved: optional {"<line_id>": qty} to approve less than requested (0 = drop the line)
CREATE OR REPLACE FUNCTION inventory.api_doc_decide(p_actor uuid, p_email text, p_doc_id uuid, p_decision text, p_comment text, p_approved jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE d inventory.document; l inventory.document_line; v_q numeric; v_any boolean := false;
BEGIN
  IF p_actor IS NULL THEN PERFORM inventory.fail('not_signed_in', 'Sign in to continue.'); END IF;
  PERFORM inventory.require_module(true);
  IF p_decision IS NULL OR p_decision NOT IN ('approved', 'rejected') THEN PERFORM inventory.fail('bad_decision', 'Choose approve or reject.'); END IF;
  SELECT * INTO d FROM inventory.document WHERE id = p_doc_id AND source_type = 'manual' AND doc_type IN ('GRN','GIN','SR','ST') FOR UPDATE;
  IF NOT FOUND THEN PERFORM inventory.fail('not_found', 'No such document.'); END IF;
  PERFORM inventory.require(p_actor, p_email, inventory.doc_action(d.doc_type, 'approve'), inventory.doc_wh(d, 'approve'));
  IF d.status <> 'submitted' THEN PERFORM inventory.fail('not_submitted', 'Only a submitted document can be approved or rejected.'); END IF;
  IF p_decision = 'rejected' AND btrim(coalesce(p_comment, '')) = '' THEN PERFORM inventory.fail('comment_required', 'Give a reason for the rejection.'); END IF;
  PERFORM inventory.set_actor(p_actor, p_email, p_decision);
  -- the database refuses the creator and the submitter here (approval_guard, code own_request)
  INSERT INTO inventory.approval (document_id, decision, decided_by, comment) VALUES (d.id, p_decision, p_actor, nullif(btrim(coalesce(p_comment, '')), ''));
  IF p_decision = 'approved' THEN
    FOR l IN SELECT * FROM inventory.document_line WHERE document_id = d.id ORDER BY line_no LOOP
      v_q := l.qty_requested;
      IF p_approved IS NOT NULL AND p_approved ? l.id::text THEN
        BEGIN v_q := (p_approved ->> l.id::text)::numeric;
        EXCEPTION WHEN invalid_text_representation THEN PERFORM inventory.fail('bad_quantity', 'Invalid approved quantity.'); END;
        IF v_q IS NULL OR v_q < 0 OR v_q > l.qty_requested OR v_q <> round(v_q, 3) THEN
          PERFORM inventory.fail('bad_quantity', format('Line %s: approve between 0 and %s.', l.line_no, trim_scale(l.qty_requested)));
        END IF;
      END IF;
      IF v_q > 0 THEN v_any := true; END IF;
      UPDATE inventory.document_line SET qty_approved = v_q WHERE id = l.id;
    END LOOP;
    IF NOT v_any THEN PERFORM inventory.fail('nothing_approved', 'Approve at least one line, or reject the document.'); END IF;
  END IF;
  UPDATE inventory.document SET status = p_decision WHERE id = d.id;
  RETURN jsonb_build_object('id', d.id, 'status', p_decision);
END $$;

CREATE OR REPLACE FUNCTION inventory.api_doc_cancel(p_actor uuid, p_email text, p_doc_id uuid, p_reason text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE d inventory.document;
BEGIN
  IF p_actor IS NULL THEN PERFORM inventory.fail('not_signed_in', 'Sign in to continue.'); END IF;
  PERFORM inventory.require_module(true);
  IF btrim(coalesce(p_reason, '')) = '' THEN PERFORM inventory.fail('reason_required', 'Give a reason.'); END IF;
  SELECT * INTO d FROM inventory.document WHERE id = p_doc_id AND source_type = 'manual' AND doc_type IN ('GRN','GIN','SR','ST') FOR UPDATE;
  IF NOT FOUND THEN PERFORM inventory.fail('not_found', 'No such document.'); END IF;
  PERFORM inventory.require(p_actor, p_email, inventory.doc_action(d.doc_type, 'cancel'), inventory.doc_wh(d, 'cancel'));
  IF d.created_by <> p_actor AND NOT inventory.is_master(p_email) THEN PERFORM inventory.fail('forbidden', 'Only the author (or the Master Admin) can cancel a document.'); END IF;
  IF d.status = 'cancelled' THEN RETURN jsonb_build_object('id', d.id, 'status', 'cancelled', 'replayed', true); END IF;
  IF d.status NOT IN ('draft', 'submitted', 'approved') OR d.dispatched_at IS NOT NULL THEN
    PERFORM inventory.fail('cannot_cancel', 'A posted, dispatched or finished document cannot be cancelled.');
  END IF;
  PERFORM inventory.set_actor(p_actor, p_email, p_reason);
  UPDATE inventory.document SET status = 'cancelled', reason = coalesce(reason || E'\n', '') || 'Cancelled: ' || btrim(p_reason) WHERE id = d.id;
  RETURN jsonb_build_object('id', d.id, 'status', 'cancelled', 'replayed', false);
END $$;

-- =============================================================================
-- 5. Post a GRN or a manual GIN
-- =============================================================================
CREATE OR REPLACE FUNCTION inventory.api_doc_post(p_actor uuid, p_email text, p_doc_id uuid, p_posting_date date) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  d inventory.document; l inventory.document_line; v_item inventory.item; v_entries jsonb := '[]'::jsonb; v_serial uuid; v_qty numeric;
  v_res jsonb; v_dn text; v_date date := coalesce(p_posting_date, inventory.today());
BEGIN
  IF p_actor IS NULL THEN PERFORM inventory.fail('not_signed_in', 'Sign in to continue.'); END IF;
  PERFORM inventory.require_module(true);
  SELECT * INTO d FROM inventory.document WHERE id = p_doc_id FOR UPDATE;
  IF NOT FOUND OR d.source_type <> 'manual' OR d.doc_type NOT IN ('GRN', 'GIN') THEN PERFORM inventory.fail('not_found', 'No such document.'); END IF;
  PERFORM inventory.require(p_actor, p_email, inventory.doc_action(d.doc_type, 'post'), inventory.doc_wh(d, 'post'));
  IF d.status IN ('posted', 'reversed') THEN                                    -- replay: nothing is written twice
    v_res := inventory.post_document(d.id, p_actor, v_date, '[]'::jsonb);
    RETURN v_res || jsonb_build_object('delivery_note', (SELECT dn.dn_no FROM inventory.delivery_note dn WHERE dn.gin_id = d.id));
  END IF;
  IF d.status <> 'approved' THEN PERFORM inventory.fail('not_approved', 'Only an approved document can be posted.'); END IF;
  PERFORM inventory.set_actor(p_actor, p_email, 'post');

  FOR l IN SELECT * FROM inventory.document_line WHERE document_id = d.id ORDER BY line_no LOOP
    v_qty := coalesce(l.qty_approved, l.qty_requested);
    CONTINUE WHEN v_qty = 0;
    SELECT * INTO v_item FROM inventory.item WHERE id = l.item_id;
    v_serial := NULL;
    IF v_item.tracking = 'serial' THEN
      SELECT u.id INTO v_serial FROM inventory.serial_unit u WHERE u.item_id = l.item_id AND upper(u.serial_no) = upper(l.serial_no_entered);
      IF v_serial IS NULL THEN
        IF d.doc_type = 'GIN' THEN
          PERFORM inventory.fail('serial_unknown', format('Serial %s is not known for %s.', l.serial_no_entered, v_item.name));
        END IF;
        INSERT INTO inventory.serial_unit (item_id, serial_no) VALUES (l.item_id, l.serial_no_entered) RETURNING id INTO v_serial;
      END IF;
    END IF;
    UPDATE inventory.document_line SET serial_id = v_serial,
           qty_received = CASE WHEN d.doc_type = 'GRN' THEN v_qty END, qty_sent = CASE WHEN d.doc_type = 'GIN' THEN v_qty END WHERE id = l.id;
    v_entries := v_entries || jsonb_build_array(jsonb_build_object(
      'line_id', l.id, 'item_id', l.item_id, 'serial_id', v_serial, 'bucket', 'available', 'transfer_id', NULL,
      'warehouse_id', CASE d.doc_type WHEN 'GRN' THEN d.to_warehouse_id ELSE d.from_warehouse_id END,
      'qty', CASE d.doc_type WHEN 'GRN' THEN v_qty ELSE -v_qty END));
  END LOOP;
  IF jsonb_array_length(v_entries) = 0 THEN PERFORM inventory.fail('no_lines', 'Nothing to post: every line was approved at zero.'); END IF;
  v_res := inventory.post_document(d.id, p_actor, v_date, v_entries);
  IF d.doc_type = 'GIN' AND d.issue_kind = 'external' THEN v_dn := inventory.make_delivery_note(d.id, p_actor); END IF;
  RETURN v_res || jsonb_build_object('delivery_note', v_dn);
END $$;

-- =============================================================================
-- 6. Transfers: dispatch and receive (Stock Request or Stock Transfer, once approved)
-- =============================================================================
-- p_payload: {"lines": [{"line_id": "...", "qty": 2, "serials": ["S1","S2"]}]}   (omit a line to send its full approved quantity;
-- serial-tracked lines MUST name their serials)
CREATE OR REPLACE FUNCTION inventory.api_transfer_dispatch(p_actor uuid, p_email text, p_doc_id uuid, p_payload jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  d inventory.document; mv jsonb; mv_id uuid; l inventory.document_line; v_item inventory.item; v_pl jsonb; v_qty numeric; v_max numeric;
  v_entries jsonb := '[]'::jsonb; v_ser jsonb; v_s text; v_su inventory.serial_unit; v_line uuid; v_n integer := 0; v_sent integer := 0;
  v_pay jsonb := coalesce(p_payload, '{}'::jsonb);
BEGIN
  IF p_actor IS NULL THEN PERFORM inventory.fail('not_signed_in', 'Sign in to continue.'); END IF;
  PERFORM inventory.require_module(true);
  SELECT * INTO d FROM inventory.document WHERE id = p_doc_id AND source_type = 'manual' AND doc_type IN ('SR', 'ST') FOR UPDATE;
  IF NOT FOUND THEN PERFORM inventory.fail('not_found', 'No such request or transfer.'); END IF;
  PERFORM inventory.require(p_actor, p_email, 'transfer.dispatch', d.from_warehouse_id);
  IF d.dispatched_at IS NOT NULL THEN                                              -- replay
    SELECT id INTO mv_id FROM inventory.document WHERE posting_key = 'xfer-out:' || d.id::text;
    RETURN jsonb_build_object('id', d.id, 'dispatch_doc_id', mv_id, 'dispatch_doc_no', (SELECT m.doc_no FROM inventory.document m WHERE m.id = mv_id), 'replayed', true);
  END IF;
  IF d.status <> 'approved' THEN PERFORM inventory.fail('not_approved', 'Only an approved request or transfer can be dispatched.'); END IF;
  PERFORM inventory.set_actor(p_actor, p_email, 'dispatch');
  mv := inventory.find_or_create_document('xfer-out:' || d.id::text, md5(v_pay::text), 'GIN', p_actor, d.from_warehouse_id, d.to_warehouse_id,
                                          'transfer', 'transfer', d.id, d.doc_no, d.id, NULL, NULL, NULL);
  mv_id := (mv ->> 'id')::uuid;

  FOR l IN SELECT * FROM inventory.document_line WHERE document_id = d.id ORDER BY line_no LOOP
    v_max := coalesce(l.qty_approved, l.qty_requested);
    CONTINUE WHEN v_max = 0;
    v_pl := (SELECT x FROM jsonb_array_elements(coalesce(v_pay -> 'lines', '[]'::jsonb)) x WHERE x ->> 'line_id' = l.id::text LIMIT 1);
    v_qty := coalesce((v_pl ->> 'qty')::numeric,
                      CASE WHEN jsonb_typeof(v_pl -> 'serials') = 'array' AND jsonb_array_length(v_pl -> 'serials') > 0 THEN jsonb_array_length(v_pl -> 'serials')::numeric END,
                      v_max);   -- naming serials without a quantity means "these units"
    IF v_qty < 0 OR v_qty > v_max OR v_qty <> round(v_qty, 3) THEN
      PERFORM inventory.fail('bad_quantity', format('Line %s: send between 0 and %s.', l.line_no, trim_scale(v_max)));
    END IF;
    CONTINUE WHEN v_qty = 0;
    SELECT * INTO v_item FROM inventory.item WHERE id = l.item_id;
    IF v_item.tracking = 'none' THEN
      INSERT INTO inventory.document_line (document_id, line_no, item_id, unit, qty_requested) VALUES (mv_id, v_n + 1, l.item_id, l.unit, v_qty) RETURNING id INTO v_line;
      v_n := v_n + 1;
      v_entries := v_entries || jsonb_build_array(
        jsonb_build_object('line_id', v_line, 'item_id', l.item_id, 'bucket', 'available', 'warehouse_id', d.from_warehouse_id, 'qty', -v_qty),
        jsonb_build_object('line_id', v_line, 'item_id', l.item_id, 'bucket', 'in_transit', 'transfer_id', d.id, 'warehouse_id', d.to_warehouse_id, 'qty', v_qty));
    ELSE
      IF v_qty <> trunc(v_qty) THEN PERFORM inventory.fail('bad_quantity', format('%s is serial-tracked: whole units only.', v_item.name)); END IF;
      v_ser := coalesce(v_pl -> 'serials', '[]'::jsonb);
      IF jsonb_typeof(v_ser) <> 'array' OR jsonb_array_length(v_ser) <> v_qty::integer THEN
        PERFORM inventory.fail('serial_required', format('%s: name exactly %s serial number(s) to send.', v_item.name, trim_scale(v_qty)));
      END IF;
      FOR v_s IN SELECT jsonb_array_elements_text(v_ser) LOOP
        SELECT * INTO v_su FROM inventory.serial_unit u WHERE u.item_id = l.item_id AND upper(u.serial_no) = upper(btrim(v_s));
        IF NOT FOUND OR v_su.state <> 'in_stock' OR v_su.warehouse_id IS DISTINCT FROM d.from_warehouse_id THEN
          PERFORM inventory.fail('serial_not_here', format('Serial %s is not in the sending warehouse.', v_s));
        END IF;
        INSERT INTO inventory.document_line (document_id, line_no, item_id, serial_id, serial_no_entered, unit, qty_requested)
        VALUES (mv_id, v_n + 1, l.item_id, v_su.id, v_su.serial_no, l.unit, 1) RETURNING id INTO v_line;
        v_n := v_n + 1;
        v_entries := v_entries || jsonb_build_array(
          jsonb_build_object('line_id', v_line, 'item_id', l.item_id, 'serial_id', v_su.id, 'bucket', 'available', 'warehouse_id', d.from_warehouse_id, 'qty', -1),
          jsonb_build_object('line_id', v_line, 'item_id', l.item_id, 'serial_id', v_su.id, 'bucket', 'in_transit', 'transfer_id', d.id, 'warehouse_id', d.to_warehouse_id, 'qty', 1));
      END LOOP;
    END IF;
    UPDATE inventory.document_line SET qty_sent = v_qty WHERE id = l.id;
    v_sent := v_sent + 1;
  END LOOP;
  IF v_sent = 0 THEN PERFORM inventory.fail('nothing_to_send', 'Nothing to dispatch.'); END IF;
  UPDATE inventory.document SET status = 'submitted', submitted_by = p_actor, submitted_at = now() WHERE id = mv_id;
  UPDATE inventory.document SET status = 'approved' WHERE id = mv_id;          -- covered by the approval of the request / transfer
  PERFORM inventory.post_document(mv_id, p_actor, inventory.today(), v_entries);
  UPDATE inventory.document SET dispatched_at = now(), dispatched_by = p_actor WHERE id = d.id;
  RETURN jsonb_build_object('id', d.id, 'dispatch_doc_id', mv_id, 'dispatch_doc_no', mv ->> 'doc_no', 'replayed', false);
END $$;

-- p_receipt_key: durable reference of ONE receipt (retrying the same receipt never posts twice).
-- p_payload: {"lines": [{"line_id": "...", "qty": 1, "serials": ["S1"]}]}   (omit a line to receive everything still in transit for it)
CREATE OR REPLACE FUNCTION inventory.api_transfer_receive(p_actor uuid, p_email text, p_doc_id uuid, p_receipt_key text, p_payload jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  d inventory.document; l inventory.document_line; v_item inventory.item; v_pl jsonb; v_qty numeric; v_rem numeric; v_key text; v_hash text; ex inventory.document;
  mv jsonb; mv_id uuid; v_entries jsonb := '[]'::jsonb; v_line uuid; v_n integer := 0; v_got integer := 0; v_su inventory.serial_unit; v_s text; v_ser jsonb;
  v_pay jsonb := coalesce(p_payload, '{}'::jsonb); v_open integer; v_prev text;
BEGIN
  IF p_actor IS NULL THEN PERFORM inventory.fail('not_signed_in', 'Sign in to continue.'); END IF;
  PERFORM inventory.require_module(true);
  IF p_receipt_key IS NULL OR btrim(p_receipt_key) = '' OR length(p_receipt_key) > 80 THEN PERFORM inventory.fail('bad_key', 'A receipt reference (1 to 80 characters) is required.'); END IF;
  SELECT * INTO d FROM inventory.document WHERE id = p_doc_id AND source_type = 'manual' AND doc_type IN ('SR', 'ST') FOR UPDATE;
  IF NOT FOUND THEN PERFORM inventory.fail('not_found', 'No such request or transfer.'); END IF;
  PERFORM inventory.require(p_actor, p_email, 'transfer.receive', d.to_warehouse_id);
  v_key := 'xfer-in:' || d.id::text || ':' || btrim(p_receipt_key);
  v_hash := md5(v_pay::text);
  SELECT * INTO ex FROM inventory.document WHERE posting_key = v_key;
  IF FOUND THEN                                                                      -- the same receipt again
    IF ex.request_hash <> v_hash THEN PERFORM inventory.fail('key_reused', 'This receipt reference was already used for different quantities.'); END IF;
    RETURN jsonb_build_object('id', d.id, 'receipt_doc_id', ex.id, 'receipt_doc_no', ex.doc_no, 'status', d.status, 'replayed', true);
  END IF;
  IF d.dispatched_at IS NULL THEN PERFORM inventory.fail('not_dispatched', 'Nothing has been dispatched yet.'); END IF;
  IF d.status <> 'approved' THEN PERFORM inventory.fail('not_in_transit', 'Everything has already been received.'); END IF;
  PERFORM inventory.set_actor(p_actor, p_email, 'receive');
  mv := inventory.find_or_create_document(v_key, v_hash, 'GRN', p_actor, d.from_warehouse_id, d.to_warehouse_id, NULL, 'transfer', d.id, d.doc_no, d.id, NULL, NULL, NULL);
  mv_id := (mv ->> 'id')::uuid;

  FOR l IN SELECT * FROM inventory.document_line WHERE document_id = d.id AND coalesce(qty_sent, 0) > 0 ORDER BY line_no LOOP
    v_rem := coalesce(l.qty_sent, 0) - coalesce(l.qty_received, 0);
    v_pl := (SELECT x FROM jsonb_array_elements(coalesce(v_pay -> 'lines', '[]'::jsonb)) x WHERE x ->> 'line_id' = l.id::text LIMIT 1);
    IF jsonb_array_length(coalesce(v_pay -> 'lines', '[]'::jsonb)) > 0 AND v_pl IS NULL THEN CONTINUE; END IF;   -- a partial receipt names its lines
    v_qty := coalesce((v_pl ->> 'qty')::numeric,
                      CASE WHEN jsonb_typeof(v_pl -> 'serials') = 'array' AND jsonb_array_length(v_pl -> 'serials') > 0 THEN jsonb_array_length(v_pl -> 'serials')::numeric END,
                      v_rem);   -- naming serials without a quantity means "these units"
    IF v_qty < 0 OR v_qty > v_rem OR v_qty <> round(v_qty, 3) THEN
      PERFORM inventory.fail('over_receipt', format('Line %s: only %s is still in transit.', l.line_no, trim_scale(v_rem)));
    END IF;
    CONTINUE WHEN v_qty = 0;
    SELECT * INTO v_item FROM inventory.item WHERE id = l.item_id;
    IF v_item.tracking = 'none' THEN
      INSERT INTO inventory.document_line (document_id, line_no, item_id, unit, qty_requested) VALUES (mv_id, v_n + 1, l.item_id, l.unit, v_qty) RETURNING id INTO v_line;
      v_n := v_n + 1;
      v_entries := v_entries || jsonb_build_array(
        jsonb_build_object('line_id', v_line, 'item_id', l.item_id, 'bucket', 'in_transit', 'transfer_id', d.id, 'warehouse_id', d.to_warehouse_id, 'qty', -v_qty),
        jsonb_build_object('line_id', v_line, 'item_id', l.item_id, 'bucket', 'available', 'warehouse_id', d.to_warehouse_id, 'qty', v_qty));
    ELSE
      v_ser := coalesce(v_pl -> 'serials', '[]'::jsonb);
      IF jsonb_array_length(v_ser) = 0 THEN        -- default: the first units still in transit for this transfer
        v_ser := coalesce((SELECT jsonb_agg(u.serial_no ORDER BY u.serial_no) FROM (
                    SELECT u2.serial_no FROM inventory.serial_unit u2 WHERE u2.item_id = l.item_id AND u2.state = 'in_transit' AND u2.transfer_id = d.id
                     ORDER BY u2.serial_no LIMIT v_qty::integer) u), '[]'::jsonb);
      END IF;
      IF jsonb_array_length(v_ser) <> v_qty::integer THEN
        PERFORM inventory.fail('serial_required', format('%s: name exactly %s serial number(s) received.', v_item.name, trim_scale(v_qty)));
      END IF;
      FOR v_s IN SELECT jsonb_array_elements_text(v_ser) LOOP
        SELECT * INTO v_su FROM inventory.serial_unit u WHERE u.item_id = l.item_id AND upper(u.serial_no) = upper(btrim(v_s));
        IF NOT FOUND OR v_su.state <> 'in_transit' OR v_su.transfer_id IS DISTINCT FROM d.id OR v_su.warehouse_id IS DISTINCT FROM d.to_warehouse_id THEN
          PERFORM inventory.fail('serial_not_in_transit', format('Serial %s is not in transit for this transfer.', v_s));
        END IF;
        INSERT INTO inventory.document_line (document_id, line_no, item_id, serial_id, serial_no_entered, unit, qty_requested)
        VALUES (mv_id, v_n + 1, l.item_id, v_su.id, v_su.serial_no, l.unit, 1) RETURNING id INTO v_line;
        v_n := v_n + 1;
        v_entries := v_entries || jsonb_build_array(
          jsonb_build_object('line_id', v_line, 'item_id', l.item_id, 'serial_id', v_su.id, 'bucket', 'in_transit', 'transfer_id', d.id, 'warehouse_id', d.to_warehouse_id, 'qty', -1),
          jsonb_build_object('line_id', v_line, 'item_id', l.item_id, 'serial_id', v_su.id, 'bucket', 'available', 'warehouse_id', d.to_warehouse_id, 'qty', 1));
      END LOOP;
    END IF;
    UPDATE inventory.document_line SET qty_received = coalesce(qty_received, 0) + v_qty WHERE id = l.id;
    v_got := v_got + 1;
  END LOOP;
  IF v_got = 0 THEN PERFORM inventory.fail('nothing_to_receive', 'Nothing to receive.'); END IF;
  UPDATE inventory.document SET status = 'submitted', submitted_by = p_actor, submitted_at = now() WHERE id = mv_id;
  UPDATE inventory.document SET status = 'approved' WHERE id = mv_id;
  PERFORM inventory.post_document(mv_id, p_actor, inventory.today(), v_entries);
  SELECT count(*) INTO v_open FROM inventory.document_line x WHERE x.document_id = d.id AND coalesce(x.qty_sent, 0) > coalesce(x.qty_received, 0);
  IF v_open = 0 THEN                                           -- everything dispatched has arrived: the request / transfer is complete
    v_prev := coalesce(current_setting('inventory.engine', true), '');
    PERFORM set_config('inventory.engine', 'on', true);
    UPDATE inventory.document SET status = 'posted', posting_date = inventory.today(), posted_by = p_actor, posted_at = now() WHERE id = d.id;
    PERFORM set_config('inventory.engine', v_prev, true);
  END IF;
  RETURN jsonb_build_object('id', d.id, 'receipt_doc_id', mv_id, 'receipt_doc_no', mv ->> 'doc_no', 'complete', v_open = 0, 'replayed', false);
END $$;

-- =============================================================================
-- 7. Reads
-- =============================================================================
CREATE OR REPLACE FUNCTION inventory.can_see_doc(p_actor uuid, p_email text, d inventory.document) RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT inventory.effective_role(p_actor, p_email) IS NOT NULL
     AND (d.created_by = p_actor
          OR (d.from_warehouse_id IS NOT NULL AND inventory.can(p_actor, p_email, 'inventory.view', d.from_warehouse_id))
          OR (d.to_warehouse_id   IS NOT NULL AND inventory.can(p_actor, p_email, 'inventory.view', d.to_warehouse_id)))
$$;

CREATE OR REPLACE FUNCTION inventory.doc_phase(d inventory.document) RETURNS text
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT CASE
    WHEN d.doc_type IN ('SR', 'ST') AND d.status = 'approved' THEN
      CASE WHEN d.dispatched_at IS NULL THEN 'awaiting_dispatch'
           WHEN NOT EXISTS (SELECT 1 FROM inventory.document_line l WHERE l.document_id = d.id AND coalesce(l.qty_received, 0) > 0) THEN 'in_transit'
           ELSE 'partially_received' END
    WHEN d.doc_type IN ('SR', 'ST') AND d.status = 'posted' THEN 'received'
    ELSE d.status END
$$;

CREATE OR REPLACE FUNCTION inventory.api_doc_list(p_actor uuid, p_email text, p_type text, p_status text, p_warehouse_id integer, p_limit integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF p_actor IS NULL THEN PERFORM inventory.fail('not_signed_in', 'Sign in to continue.'); END IF;
  IF inventory.effective_role(p_actor, p_email) IS NULL THEN PERFORM inventory.fail('forbidden', 'You do not have permission to do this.'); END IF;
  PERFORM inventory.require_module(false);
  RETURN coalesce((SELECT jsonb_agg(x.j ORDER BY x.created DESC, x.no DESC) FROM (
    SELECT d.created_at AS created, d.doc_no AS no, jsonb_build_object(
        'id', d.id, 'doc_no', d.doc_no, 'doc_type', d.doc_type, 'status', d.status, 'phase', inventory.doc_phase(d), 'issue_kind', d.issue_kind, 'source_type', d.source_type,
        'from_id', d.from_warehouse_id, 'from_name', fw.name, 'to_id', d.to_warehouse_id, 'to_name', tw.name, 'created_at', d.created_at, 'created_by', d.created_by,
        'supplier_name', d.supplier_name, 'recipient_name', d.recipient_name, 'parent_doc_no', d.source_ref,
        'lines', (SELECT count(*) FROM inventory.document_line l WHERE l.document_id = d.id),
        'qty', (SELECT coalesce(sum(coalesce(l.qty_approved, l.qty_requested)), 0) FROM inventory.document_line l WHERE l.document_id = d.id),
        'delivery_note', (SELECT dn.dn_no FROM inventory.delivery_note dn WHERE dn.gin_id = d.id)) AS j
      FROM inventory.document d
      LEFT JOIN public.warehouses fw ON fw.id = d.from_warehouse_id LEFT JOIN public.warehouses tw ON tw.id = d.to_warehouse_id
     WHERE d.doc_type IN ('GRN', 'GIN', 'SR', 'ST')
       AND (p_type IS NULL OR d.doc_type = p_type)
       AND (p_status IS NULL OR d.status = p_status OR inventory.doc_phase(d) = p_status)
       AND (p_warehouse_id IS NULL OR d.from_warehouse_id = p_warehouse_id OR d.to_warehouse_id = p_warehouse_id)
       AND inventory.can_see_doc(p_actor, p_email, d)
     ORDER BY d.created_at DESC, d.doc_no DESC LIMIT least(greatest(coalesce(p_limit, 100), 1), 200)) x), '[]'::jsonb);
END $$;

CREATE OR REPLACE FUNCTION inventory.api_doc_get(p_actor uuid, p_email text, p_doc_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE d inventory.document; v_master boolean; v_manual boolean; v_dispatch boolean; v_receive boolean;
BEGIN
  IF p_actor IS NULL THEN PERFORM inventory.fail('not_signed_in', 'Sign in to continue.'); END IF;
  PERFORM inventory.require_module(false);
  SELECT * INTO d FROM inventory.document WHERE id = p_doc_id AND doc_type IN ('GRN', 'GIN', 'SR', 'ST');
  IF NOT FOUND OR NOT inventory.can_see_doc(p_actor, p_email, d) THEN PERFORM inventory.fail('forbidden', 'You do not have permission to do this.'); END IF;
  v_master := inventory.is_master(p_email); v_manual := d.source_type = 'manual';
  RETURN jsonb_build_object(
    'document', jsonb_build_object('id', d.id, 'doc_no', d.doc_no, 'doc_type', d.doc_type, 'status', d.status, 'phase', inventory.doc_phase(d), 'issue_kind', d.issue_kind,
        'source_type', d.source_type, 'source_ref', d.source_ref, 'ref_document_id', d.ref_document_id,
        'from_id', d.from_warehouse_id, 'from_name', (SELECT w.name FROM public.warehouses w WHERE w.id = d.from_warehouse_id),
        'to_id', d.to_warehouse_id, 'to_name', (SELECT w.name FROM public.warehouses w WHERE w.id = d.to_warehouse_id),
        'supplier_name', d.supplier_name, 'supplier_ref', d.supplier_ref, 'recipient_name', d.recipient_name, 'recipient_ref', d.recipient_ref, 'reason', d.reason,
        'created_by', d.created_by, 'created_at', d.created_at, 'submitted_by', d.submitted_by, 'submitted_at', d.submitted_at,
        'posted_by', d.posted_by, 'posted_at', d.posted_at, 'posting_date', d.posting_date, 'dispatched_at', d.dispatched_at, 'dispatched_by', d.dispatched_by),
    'lines', coalesce((SELECT jsonb_agg(jsonb_build_object('id', l.id, 'line_no', l.line_no, 'item_id', l.item_id, 'sku', i.sku, 'item', i.name, 'tracking', i.tracking, 'unit', l.unit,
        'serial_no', l.serial_no_entered, 'qty_requested', l.qty_requested, 'qty_approved', l.qty_approved, 'qty_sent', l.qty_sent, 'qty_received', l.qty_received, 'note', l.note,
        'transit_serials', CASE WHEN i.tracking = 'serial' AND d.doc_type IN ('SR', 'ST') THEN
            coalesce((SELECT jsonb_agg(u.serial_no ORDER BY u.serial_no) FROM inventory.serial_unit u
                       WHERE u.item_id = l.item_id AND u.state = 'in_transit' AND u.transfer_id = d.id), '[]'::jsonb) END)
        ORDER BY l.line_no) FROM inventory.document_line l JOIN inventory.item i ON i.id = l.item_id WHERE l.document_id = d.id), '[]'::jsonb),
    'approval', (SELECT jsonb_build_object('decision', a.decision, 'decided_by', a.decided_by, 'decided_at', a.decided_at, 'comment', a.comment)
                   FROM inventory.approval a WHERE a.document_id = d.id),
    'movements', coalesce((SELECT jsonb_agg(jsonb_build_object('id', m.id, 'doc_no', m.doc_no, 'doc_type', m.doc_type, 'status', m.status, 'posting_date', m.posting_date,
        'posted_by', m.posted_by, 'lines', (SELECT count(*) FROM inventory.document_line ml WHERE ml.document_id = m.id)) ORDER BY m.created_at)
        FROM inventory.document m WHERE m.ref_document_id = d.id), '[]'::jsonb),
    'delivery_note', (SELECT jsonb_build_object('id', dn.id, 'dn_no', dn.dn_no) FROM inventory.delivery_note dn WHERE dn.gin_id = d.id),
    'can', jsonb_build_object(
      'edit',     v_manual AND d.status = 'draft' AND (d.created_by = p_actor OR v_master) AND inventory.can(p_actor, p_email, inventory.doc_action(d.doc_type, 'create'), inventory.doc_wh(d, 'create')),
      'submit',   v_manual AND d.status = 'draft' AND inventory.can(p_actor, p_email, inventory.doc_action(d.doc_type, 'submit'), inventory.doc_wh(d, 'submit')),
      'approve',  v_manual AND d.status = 'submitted' AND p_actor IS DISTINCT FROM d.created_by AND p_actor IS DISTINCT FROM d.submitted_by
                  AND inventory.can(p_actor, p_email, inventory.doc_action(d.doc_type, 'approve'), inventory.doc_wh(d, 'approve')),
      'post',     v_manual AND d.doc_type IN ('GRN', 'GIN') AND d.status = 'approved' AND inventory.can(p_actor, p_email, inventory.doc_action(d.doc_type, 'post'), inventory.doc_wh(d, 'post')),
      'cancel',   v_manual AND d.status IN ('draft', 'submitted', 'approved') AND d.dispatched_at IS NULL AND (d.created_by = p_actor OR v_master)
                  AND inventory.can(p_actor, p_email, inventory.doc_action(d.doc_type, 'cancel'), inventory.doc_wh(d, 'cancel')),
      'dispatch', v_manual AND d.doc_type IN ('SR', 'ST') AND d.status = 'approved' AND d.dispatched_at IS NULL AND inventory.can(p_actor, p_email, 'transfer.dispatch', d.from_warehouse_id),
      'receive',  v_manual AND d.doc_type IN ('SR', 'ST') AND d.status = 'approved' AND d.dispatched_at IS NOT NULL AND inventory.can(p_actor, p_email, 'transfer.receive', d.to_warehouse_id)));
END $$;

CREATE OR REPLACE FUNCTION inventory.api_dn_list(p_actor uuid, p_email text, p_limit integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF p_actor IS NULL THEN PERFORM inventory.fail('not_signed_in', 'Sign in to continue.'); END IF;
  IF inventory.effective_role(p_actor, p_email) IS NULL THEN PERFORM inventory.fail('forbidden', 'You do not have permission to do this.'); END IF;
  PERFORM inventory.require_module(false);
  RETURN coalesce((SELECT jsonb_agg(jsonb_build_object('id', n.id, 'dn_no', n.dn_no, 'gin_id', n.gin_id, 'gin_no', n.gin_no, 'from_warehouse_name', n.from_warehouse_name,
                 'recipient_name', n.recipient_name, 'posting_date', n.posting_date, 'issued_at', n.issued_at, 'lines', jsonb_array_length(n.lines)) ORDER BY n.issued_at DESC)
    FROM (SELECT * FROM inventory.delivery_note x WHERE inventory.can(p_actor, p_email, 'delivery_note.view', x.from_warehouse_id)
           ORDER BY x.issued_at DESC LIMIT least(greatest(coalesce(p_limit, 100), 1), 200)) n), '[]'::jsonb);
END $$;

CREATE OR REPLACE FUNCTION inventory.api_dn_get(p_actor uuid, p_email text, p_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE n inventory.delivery_note;
BEGIN
  IF p_actor IS NULL THEN PERFORM inventory.fail('not_signed_in', 'Sign in to continue.'); END IF;
  PERFORM inventory.require_module(false);
  SELECT * INTO n FROM inventory.delivery_note WHERE id = p_id OR gin_id = p_id;
  IF NOT FOUND THEN PERFORM inventory.fail('not_found', 'No such delivery note.'); END IF;
  PERFORM inventory.require(p_actor, p_email, 'delivery_note.view', n.from_warehouse_id);
  RETURN to_jsonb(n) - 'issued_by' || jsonb_build_object('issued_by', n.issued_by);
END $$;

CREATE OR REPLACE FUNCTION inventory.api_ledger(p_actor uuid, p_email text, p_warehouse_id integer, p_item_id uuid, p_limit integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM inventory.require(p_actor, p_email, 'inventory.view', p_warehouse_id);
  PERFORM inventory.require_module(false);
  RETURN coalesce((SELECT jsonb_agg(x.j ORDER BY x.id DESC) FROM (
    SELECT l.id, jsonb_build_object('id', l.id, 'posted_at', l.posted_at, 'posting_date', l.posting_date, 'doc_no', d.doc_no, 'doc_type', d.doc_type, 'issue_kind', d.issue_kind,
             'item', i.name, 'sku', i.sku, 'bucket', l.bucket, 'qty_change', l.qty_change, 'balance_after', l.balance_after, 'serial_no', u.serial_no, 'actor', l.actor) AS j
      FROM inventory.ledger l JOIN inventory.document d ON d.id = l.document_id JOIN inventory.item i ON i.id = l.item_id
      LEFT JOIN inventory.serial_unit u ON u.id = l.serial_id
     WHERE (p_warehouse_id IS NULL OR l.warehouse_id = p_warehouse_id) AND (p_item_id IS NULL OR l.item_id = p_item_id)
     ORDER BY l.id DESC LIMIT least(greatest(coalesce(p_limit, 100), 1), 500)) x), '[]'::jsonb);
END $$;

CREATE OR REPLACE FUNCTION inventory.api_available_serials(p_actor uuid, p_email text, p_item_id uuid, p_warehouse_id integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM inventory.require(p_actor, p_email, 'inventory.view', p_warehouse_id);
  PERFORM inventory.require_module(false);
  RETURN coalesce((SELECT jsonb_agg(u.serial_no ORDER BY u.serial_no) FROM inventory.serial_unit u
                    WHERE u.item_id = p_item_id AND u.state = 'in_stock' AND u.warehouse_id = p_warehouse_id), '[]'::jsonb);
END $$;

-- items that can be put on a document (active + stock-enabled), for the line pickers
CREATE OR REPLACE FUNCTION inventory.api_pick_items(p_actor uuid, p_email text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF p_actor IS NULL THEN PERFORM inventory.fail('not_signed_in', 'Sign in to continue.'); END IF;
  IF inventory.effective_role(p_actor, p_email) IS NULL THEN PERFORM inventory.fail('forbidden', 'You do not have permission to do this.'); END IF;
  RETURN coalesce((SELECT jsonb_agg(jsonb_build_object('id', i.id, 'sku', i.sku, 'name', i.name, 'unit', i.unit, 'tracking', i.tracking, 'kind', i.kind) ORDER BY i.name)
                     FROM inventory.item i WHERE i.is_active AND i.stock_enabled), '[]'::jsonb);
END $$;

-- =============================================================================
-- 8. Function access
-- =============================================================================
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA inventory FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION
  inventory.api_doc_save(uuid, text, text, uuid, text, jsonb, jsonb), inventory.api_doc_submit(uuid, text, uuid),
  inventory.api_doc_decide(uuid, text, uuid, text, text, jsonb), inventory.api_doc_cancel(uuid, text, uuid, text),
  inventory.api_doc_post(uuid, text, uuid, date), inventory.api_transfer_dispatch(uuid, text, uuid, jsonb),
  inventory.api_transfer_receive(uuid, text, uuid, text, jsonb), inventory.api_doc_list(uuid, text, text, text, integer, integer),
  inventory.api_doc_get(uuid, text, uuid), inventory.api_dn_list(uuid, text, integer), inventory.api_dn_get(uuid, text, uuid),
  inventory.api_ledger(uuid, text, integer, uuid, integer), inventory.api_available_serials(uuid, text, uuid, integer),
  inventory.api_pick_items(uuid, text)
TO postgres;

RESET ROLE;

-- =============================================================================
-- 9. Public wrappers (owner postgres, SECURITY DEFINER, no actor argument)
-- =============================================================================
-- Adds a "users" map (id -> name/email/type) so the screen can show names instead of ids.
CREATE OR REPLACE FUNCTION public.inv__with_users(p jsonb, p_ids uuid[]) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT jsonb_build_object('data', p, 'users', public.inv__user_names(p_ids))
$$;
REVOKE ALL ON FUNCTION public.inv__with_users(jsonb, uuid[]) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.inv_doc_save(p_key text, p_doc_id uuid, p_type text, p_header jsonb, p_lines jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN RETURN inventory.api_doc_save(auth.uid(), auth.jwt() ->> 'email', p_key, p_doc_id, p_type, p_header, p_lines); END $$;

CREATE OR REPLACE FUNCTION public.inv_doc_submit(p_doc_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN RETURN inventory.api_doc_submit(auth.uid(), auth.jwt() ->> 'email', p_doc_id); END $$;

CREATE OR REPLACE FUNCTION public.inv_doc_decide(p_doc_id uuid, p_decision text, p_comment text, p_approved jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN RETURN inventory.api_doc_decide(auth.uid(), auth.jwt() ->> 'email', p_doc_id, p_decision, p_comment, p_approved); END $$;

CREATE OR REPLACE FUNCTION public.inv_doc_cancel(p_doc_id uuid, p_reason text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN RETURN inventory.api_doc_cancel(auth.uid(), auth.jwt() ->> 'email', p_doc_id, p_reason); END $$;

CREATE OR REPLACE FUNCTION public.inv_doc_post(p_doc_id uuid, p_posting_date date) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN RETURN inventory.api_doc_post(auth.uid(), auth.jwt() ->> 'email', p_doc_id, p_posting_date); END $$;

CREATE OR REPLACE FUNCTION public.inv_transfer_dispatch(p_doc_id uuid, p_payload jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN RETURN inventory.api_transfer_dispatch(auth.uid(), auth.jwt() ->> 'email', p_doc_id, p_payload); END $$;

CREATE OR REPLACE FUNCTION public.inv_transfer_receive(p_doc_id uuid, p_receipt_key text, p_payload jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN RETURN inventory.api_transfer_receive(auth.uid(), auth.jwt() ->> 'email', p_doc_id, p_receipt_key, p_payload); END $$;

CREATE OR REPLACE FUNCTION public.inv_doc_list(p_type text, p_status text, p_warehouse_id integer, p_limit integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE d jsonb := inventory.api_doc_list(auth.uid(), auth.jwt() ->> 'email', p_type, p_status, p_warehouse_id, p_limit);
BEGIN
  RETURN public.inv__with_users(d, ARRAY(SELECT DISTINCT (x ->> 'created_by')::uuid FROM jsonb_array_elements(d) x WHERE x ->> 'created_by' IS NOT NULL));
END $$;

CREATE OR REPLACE FUNCTION public.inv_doc_get(p_doc_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE d jsonb := inventory.api_doc_get(auth.uid(), auth.jwt() ->> 'email', p_doc_id);
BEGIN
  RETURN public.inv__with_users(d, ARRAY(SELECT DISTINCT x::uuid FROM (
    SELECT d -> 'document' ->> 'created_by' AS x UNION SELECT d -> 'document' ->> 'submitted_by' UNION SELECT d -> 'document' ->> 'posted_by'
    UNION SELECT d -> 'document' ->> 'dispatched_by' UNION SELECT d -> 'approval' ->> 'decided_by'
    UNION SELECT m ->> 'posted_by' FROM jsonb_array_elements(d -> 'movements') m) q WHERE x IS NOT NULL));
END $$;

CREATE OR REPLACE FUNCTION public.inv_dn_list(p_limit integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN RETURN inventory.api_dn_list(auth.uid(), auth.jwt() ->> 'email', p_limit); END $$;

CREATE OR REPLACE FUNCTION public.inv_dn_get(p_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE d jsonb := inventory.api_dn_get(auth.uid(), auth.jwt() ->> 'email', p_id);
BEGIN RETURN public.inv__with_users(d, ARRAY[(d ->> 'issued_by')::uuid]); END $$;

CREATE OR REPLACE FUNCTION public.inv_ledger(p_warehouse_id integer, p_item_id uuid, p_limit integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE d jsonb := inventory.api_ledger(auth.uid(), auth.jwt() ->> 'email', p_warehouse_id, p_item_id, p_limit);
BEGIN
  RETURN public.inv__with_users(d, ARRAY(SELECT DISTINCT (x ->> 'actor')::uuid FROM jsonb_array_elements(d) x WHERE x ->> 'actor' IS NOT NULL));
END $$;

CREATE OR REPLACE FUNCTION public.inv_available_serials(p_item_id uuid, p_warehouse_id integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN RETURN inventory.api_available_serials(auth.uid(), auth.jwt() ->> 'email', p_item_id, p_warehouse_id); END $$;

CREATE OR REPLACE FUNCTION public.inv_pick_items() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN RETURN inventory.api_pick_items(auth.uid(), auth.jwt() ->> 'email'); END $$;

REVOKE ALL ON FUNCTION
  public.inv_doc_save(text, uuid, text, jsonb, jsonb), public.inv_doc_submit(uuid), public.inv_doc_decide(uuid, text, text, jsonb),
  public.inv_doc_cancel(uuid, text), public.inv_doc_post(uuid, date), public.inv_transfer_dispatch(uuid, jsonb),
  public.inv_transfer_receive(uuid, text, jsonb), public.inv_doc_list(text, text, integer, integer), public.inv_doc_get(uuid),
  public.inv_dn_list(integer), public.inv_dn_get(uuid), public.inv_ledger(integer, uuid, integer),
  public.inv_available_serials(uuid, integer), public.inv_pick_items()
FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION
  public.inv_doc_save(text, uuid, text, jsonb, jsonb), public.inv_doc_submit(uuid), public.inv_doc_decide(uuid, text, text, jsonb),
  public.inv_doc_cancel(uuid, text), public.inv_doc_post(uuid, date), public.inv_transfer_dispatch(uuid, jsonb),
  public.inv_transfer_receive(uuid, text, jsonb), public.inv_doc_list(text, text, integer, integer), public.inv_doc_get(uuid),
  public.inv_dn_list(integer), public.inv_dn_get(uuid), public.inv_ledger(integer, uuid, integer),
  public.inv_available_serials(uuid, integer), public.inv_pick_items()
TO authenticated;

NOTIFY pgrst, 'reload schema';

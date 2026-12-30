-- v146: inventory stock engine (part 2 of 2). Requires v145.
--
-- WHAT THIS DOES
--   * inventory.item: minimal mapping of an H2O product (public.product_models.id) or a
--     part / filter / consumable to a stockable item. Serial tracking is per item.
--   * inventory.serial_unit: a serial is uniquely traceable: registered -> in_stock ->
--     in_transit (with source and destination) -> in_stock, or issued.
--   * inventory.document / document_line / approval: STRUCTURES ONLY (no save/submit/
--     approve/post workflow functions yet). The approval table already refuses the
--     creator AND the submitter approving their own document.
--   * inventory.balance + append-only inventory.ledger, two buckets: 'available' and
--     'in_transit' (in-transit stock is a bucket labelled with the transfer, never a
--     warehouse row, so the invoice warehouse selector is unchanged).
--   * inventory.post_document / post_entries: the transactional posting engine.
--     Idempotent, row-locked, never negative, append-only. Callable ONLY as inventory_owner:
--     browser roles cannot even see the schema, and the engine also refuses any other
--     database role. A session flag is only a second line of defence, never the boundary.
--   * public.inv_* wrappers for item mapping, warehouse structure and a read of stock.
--
-- WHAT THIS DOES NOT DO
--   No GRN/GIN/request/transfer/delivery-note WORKFLOW functions, no screens, no observer
--   on bookings or PIR. Documents that come from an installation can NOT be approved or
--   posted: that path is disabled in the database until the PIR phase.
--
-- Undo: v146_inventory_stock_engine_undo.sql (refuses if any inventory history exists).

-- =============================================================================
-- 0. Prerequisites
-- =============================================================================
DO $pre$
DECLARE v_missing text[] := ARRAY[]::text[]; x text;
BEGIN
  FOREACH x IN ARRAY ARRAY['inventory.setting','inventory.role_assignment','inventory.warehouse_assignment',
                           'inventory.permission_rule','inventory.audit_log','public.warehouses','public.product_models'] LOOP
    IF to_regclass(x) IS NULL THEN v_missing := v_missing || ('table ' || x); END IF;
  END LOOP;
  FOREACH x IN ARRAY ARRAY['inventory.fail(text,text,jsonb)','inventory.audit_row()','inventory.require(uuid,text,text,integer)',
                           'inventory.require_module(boolean)','inventory.today()','inventory.append_only()','inventory.no_delete()',
                           'inventory.warehouse_guard()','inventory.set_actor(uuid,text,text)'] LOOP
    IF to_regprocedure(x) IS NULL THEN v_missing := v_missing || ('function ' || x); END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'inventory_owner') THEN v_missing := v_missing || 'role inventory_owner'; END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='warehouses' AND column_name='stock_enabled') THEN
    v_missing := v_missing || 'column public.warehouses.stock_enabled (v145)';
  END IF;
  IF array_length(v_missing, 1) > 0 THEN
    RAISE EXCEPTION 'v146 prerequisites missing: %', array_to_string(v_missing, '; ')
      USING HINT = 'Apply v145_inventory_foundation.sql first. Nothing was changed.';
  END IF;
END
$pre$;

SET LOCAL ROLE inventory_owner;

-- =============================================================================
-- 1. Guards used by several tables
-- =============================================================================
-- Ledger and balance accept changes only (a) from a session running AS inventory_owner
-- and (b) while the posting engine has switched its flag on. The flag alone is not trusted.
CREATE OR REPLACE FUNCTION inventory.engine_only() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF current_user <> 'inventory_owner' OR current_setting('inventory.engine', true) IS DISTINCT FROM 'on' THEN
    PERFORM inventory.fail('engine_only', format('%s changes only through the posting engine.', TG_TABLE_NAME));
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION inventory.assert_owner() RETURNS void LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF current_user <> 'inventory_owner' THEN
    PERFORM inventory.fail('engine_forbidden', 'The stock engine cannot be called from here.');
  END IF;
END $$;

-- =============================================================================
-- 2. Document numbers
-- =============================================================================
CREATE TABLE IF NOT EXISTS inventory.doc_sequence (
  doc_type text NOT NULL, year integer NOT NULL, last_no integer NOT NULL CHECK (last_no > 0),
  PRIMARY KEY (doc_type, year)
);
-- GRN-2026-000001. Runs inside the caller's transaction: if that fails the number is given back.
CREATE OR REPLACE FUNCTION inventory.next_doc_no(p_doc_type text) RETURNS text LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_year integer := extract(year FROM inventory.today()); v_no integer;
BEGIN
  INSERT INTO inventory.doc_sequence AS s (doc_type, year, last_no) VALUES (p_doc_type, v_year, 1)
  ON CONFLICT (doc_type, year) DO UPDATE SET last_no = s.last_no + 1 RETURNING last_no INTO v_no;
  RETURN p_doc_type || '-' || v_year || '-' || lpad(v_no::text, 6, '0');
END $$;

-- =============================================================================
-- 3. Items and serial units
-- =============================================================================
CREATE TABLE IF NOT EXISTS inventory.item (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_model_id    uuid UNIQUE REFERENCES public.product_models (id) ON DELETE RESTRICT,
  kind                text NOT NULL DEFAULT 'product' CHECK (kind IN ('product', 'spare_part', 'filter', 'consumable')),
  sku                 text NOT NULL CHECK (btrim(sku) <> ''),
  name                text NOT NULL CHECK (btrim(name) <> ''),
  unit                text NOT NULL DEFAULT 'pcs' CHECK (btrim(unit) <> ''),
  tracking            text NOT NULL DEFAULT 'none' CHECK (tracking IN ('none', 'serial')),
  is_active           boolean NOT NULL DEFAULT true,
  -- RO installations only, initially. Setting this does nothing yet: the observer does not exist.
  auto_install_deduct boolean NOT NULL DEFAULT false,
  created_by          uuid NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT item_product_needs_model CHECK (kind <> 'product' OR product_model_id IS NOT NULL),
  CONSTRAINT item_auto_scope CHECK (NOT auto_install_deduct OR (kind = 'product' AND tracking = 'serial'))
);
CREATE UNIQUE INDEX IF NOT EXISTS item_sku_key ON inventory.item (lower(sku));

CREATE TABLE IF NOT EXISTS inventory.serial_unit (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  item_id         uuid NOT NULL REFERENCES inventory.item (id) ON DELETE RESTRICT,
  serial_no       text NOT NULL CHECK (serial_no = btrim(serial_no) AND serial_no <> ''),
  -- registered: known serial that has never been in stock. in_stock: warehouse_id is where it is.
  -- in_transit: warehouse_id is the destination, transit_from_id the source, transfer_id the transfer.
  -- issued: left stock (customer / installation). Validity of every change is checked by the engine.
  state           text NOT NULL DEFAULT 'registered' CHECK (state IN ('registered', 'in_stock', 'in_transit', 'issued')),
  warehouse_id    integer REFERENCES public.warehouses (id) ON DELETE RESTRICT,
  transit_from_id integer REFERENCES public.warehouses (id) ON DELETE RESTRICT,
  transfer_id     uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, item_id),
  CONSTRAINT serial_state_shape CHECK (
       (state = 'in_stock'   AND warehouse_id IS NOT NULL AND transit_from_id IS NULL AND transfer_id IS NULL)
    OR (state = 'in_transit' AND warehouse_id IS NOT NULL AND transit_from_id IS NOT NULL AND transfer_id IS NOT NULL
                             AND warehouse_id <> transit_from_id)
    OR (state IN ('registered', 'issued') AND warehouse_id IS NULL AND transit_from_id IS NULL AND transfer_id IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS serial_unit_serial_key ON inventory.serial_unit (item_id, upper(serial_no));
CREATE INDEX IF NOT EXISTS serial_unit_state_idx ON inventory.serial_unit (state, warehouse_id);

-- A serial row may be created only as 'registered'. Any change of its state or place is the
-- engine's job. (No H2O QR scan or warranty status can ever make a serial "valid": only a row here.)
CREATE OR REPLACE FUNCTION inventory.serial_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'registered' AND (current_user <> 'inventory_owner' OR current_setting('inventory.engine', true) IS DISTINCT FROM 'on') THEN
      PERFORM inventory.fail('engine_only', 'A serial number is created as registered; the posting engine moves it.');
    END IF;
  ELSIF (NEW.state, NEW.warehouse_id, NEW.transit_from_id, NEW.transfer_id, NEW.item_id, NEW.serial_no)
        IS DISTINCT FROM (OLD.state, OLD.warehouse_id, OLD.transit_from_id, OLD.transfer_id, OLD.item_id, OLD.serial_no) THEN
    IF (NEW.item_id, NEW.serial_no) IS DISTINCT FROM (OLD.item_id, OLD.serial_no) THEN
      PERFORM inventory.fail('serial_immutable', 'A serial number and its product cannot be changed.');
    END IF;
    IF current_user <> 'inventory_owner' OR current_setting('inventory.engine', true) IS DISTINCT FROM 'on' THEN
      PERFORM inventory.fail('engine_only', 'A serial number moves only through the posting engine.');
    END IF;
    NEW.updated_at := now();
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS serial_guard ON inventory.serial_unit;
CREATE TRIGGER serial_guard BEFORE INSERT OR UPDATE ON inventory.serial_unit FOR EACH ROW EXECUTE FUNCTION inventory.serial_guard();
DROP TRIGGER IF EXISTS no_delete ON inventory.serial_unit;
CREATE TRIGGER no_delete BEFORE DELETE OR TRUNCATE ON inventory.serial_unit FOR EACH STATEMENT EXECUTE FUNCTION inventory.no_delete();
DROP TRIGGER IF EXISTS no_delete ON inventory.item;
CREATE TRIGGER no_delete BEFORE DELETE OR TRUNCATE ON inventory.item FOR EACH STATEMENT EXECUTE FUNCTION inventory.no_delete();

-- =============================================================================
-- 4. Documents, lines, approvals (structures + integrity only)
-- =============================================================================
CREATE TABLE IF NOT EXISTS inventory.document (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  doc_type          text NOT NULL CHECK (doc_type IN ('GRN', 'GIN', 'SR', 'ST')),   -- ST = stock transfer, SR = stock request
  doc_no            text NOT NULL,
  status            text NOT NULL CHECK (status IN ('draft', 'submitted', 'approved', 'rejected', 'posted', 'reversed', 'cancelled')),
  posting_date      date,
  from_warehouse_id integer REFERENCES public.warehouses (id) ON DELETE RESTRICT,
  to_warehouse_id   integer REFERENCES public.warehouses (id) ON DELETE RESTRICT,
  issue_kind        text CHECK (issue_kind IN ('external', 'installation', 'transfer')),   -- GIN only
  supplier_name     text,                                                                   -- optional (D6): no supplier master
  supplier_ref      text,
  source_type       text NOT NULL DEFAULT 'manual' CHECK (source_type IN ('manual', 'transfer', 'installation')),
  source_id         uuid,
  source_ref        text,
  ref_document_id   uuid REFERENCES inventory.document (id) ON DELETE RESTRICT,
  -- One business event = one key = one document. A repeat with the same key and the same
  -- request_hash returns the same document; the same key with different content is refused.
  posting_key       text NOT NULL UNIQUE CHECK (btrim(posting_key) <> ''),
  request_hash      text NOT NULL,
  reverses_id       uuid UNIQUE REFERENCES inventory.document (id) ON DELETE RESTRICT,
  reason            text,
  created_by        uuid NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  submitted_by      uuid,
  submitted_at      timestamptz,
  posted_by         uuid,
  posted_at         timestamptz,
  UNIQUE (doc_type, doc_no),
  CHECK (reverses_id IS DISTINCT FROM id),
  CHECK ((doc_type = 'GIN') = (issue_kind IS NOT NULL)),
  CHECK ((status IN ('posted', 'reversed')) = (posted_at IS NOT NULL)
         AND (posted_at IS NULL) = (posted_by IS NULL) AND (posted_at IS NULL OR posting_date IS NOT NULL)),
  CHECK ((submitted_at IS NULL) = (submitted_by IS NULL)),
  -- A manual document that has left draft was submitted by someone.
  CHECK (source_type <> 'manual' OR status IN ('draft', 'cancelled') OR submitted_by IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS document_status_idx ON inventory.document (status, created_at DESC);
CREATE INDEX IF NOT EXISTS document_source_idx ON inventory.document (source_type, source_id);

CREATE TABLE IF NOT EXISTS inventory.document_line (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id     uuid NOT NULL REFERENCES inventory.document (id) ON DELETE RESTRICT,
  line_no         integer NOT NULL CHECK (line_no > 0),
  item_id         uuid NOT NULL REFERENCES inventory.item (id) ON DELETE RESTRICT,
  serial_id       uuid,
  serial_no_entered text,
  unit            text NOT NULL,
  qty_requested   numeric(14,3) NOT NULL CHECK (qty_requested > 0),
  qty_approved    numeric(14,3) CHECK (qty_approved >= 0),
  qty_sent        numeric(14,3) CHECK (qty_sent >= 0),
  qty_received    numeric(14,3) CHECK (qty_received >= 0),
  qty_rejected    numeric(14,3) CHECK (qty_rejected >= 0),
  note            text,
  UNIQUE (document_id, line_no),
  UNIQUE (id, document_id),
  FOREIGN KEY (serial_id, item_id) REFERENCES inventory.serial_unit (id, item_id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS inventory.approval (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id uuid NOT NULL UNIQUE REFERENCES inventory.document (id) ON DELETE RESTRICT,
  decision    text NOT NULL CHECK (decision IN ('approved', 'rejected')),
  decided_by  uuid NOT NULL,
  -- Only a person can decide in the foundation. A system approval for installation documents
  -- does not exist and cannot be created until the PIR phase adds it deliberately.
  decided_via text NOT NULL DEFAULT 'person' CHECK (decided_via = 'person'),
  decided_at  timestamptz NOT NULL DEFAULT now(),
  comment     text,
  CONSTRAINT approval_reject_needs_comment CHECK (decision <> 'rejected' OR btrim(coalesce(comment, '')) <> '')
);
DROP TRIGGER IF EXISTS append_only ON inventory.approval;
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON inventory.approval FOR EACH STATEMENT EXECUTE FUNCTION inventory.append_only();

-- Segregation: neither the CREATOR nor the SUBMITTER of a document may approve or reject it.
-- Enforced here, in the database, for every writer. The document must be waiting for a decision.
CREATE OR REPLACE FUNCTION inventory.approval_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE d inventory.document;
BEGIN
  SELECT * INTO d FROM inventory.document WHERE id = NEW.document_id FOR UPDATE;
  IF d.status <> 'submitted' THEN
    PERFORM inventory.fail('not_submitted', 'Only a submitted document can be approved or rejected.');
  END IF;
  IF NEW.decided_by = d.created_by OR NEW.decided_by = d.submitted_by THEN
    PERFORM inventory.fail('own_request', 'You cannot approve or reject a document that you created or submitted.');
  END IF;
  IF d.source_type = 'installation' THEN
    PERFORM inventory.fail('installation_gin_disabled', 'Installation documents cannot be approved yet (feature disabled).');
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS approval_guard ON inventory.approval;
CREATE TRIGGER approval_guard BEFORE INSERT ON inventory.approval FOR EACH ROW EXECUTE FUNCTION inventory.approval_guard();

-- A finished document stays as it is. Status moves only along the allowed steps, and a manual
-- document cannot become 'approved' without an approval row by someone else.
CREATE OR REPLACE FUNCTION inventory.document_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.source_type = 'installation' AND NEW.status <> 'draft' THEN
      PERFORM inventory.fail('installation_gin_disabled', 'Installation documents can only be drafts (feature disabled).');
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
  IF NEW.source_type = 'installation' AND NEW.status IN ('approved', 'posted') THEN
    PERFORM inventory.fail('installation_gin_disabled', 'Installation documents cannot be approved or posted yet (feature disabled).');
  END IF;
  IF NEW.status = 'approved' AND OLD.status <> 'approved' AND NEW.source_type = 'manual'
     AND NOT EXISTS (SELECT 1 FROM inventory.approval a WHERE a.document_id = NEW.id AND a.decision = 'approved') THEN
    PERFORM inventory.fail('needs_approval', 'A manual document needs an approval from another person.');
  END IF;
  IF NEW.status = 'posted' AND OLD.status <> 'posted'
     AND (current_user <> 'inventory_owner' OR current_setting('inventory.engine', true) IS DISTINCT FROM 'on') THEN
    PERFORM inventory.fail('engine_only', 'A document becomes posted only through the posting engine.');
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS document_guard ON inventory.document;
CREATE TRIGGER document_guard BEFORE INSERT OR UPDATE ON inventory.document FOR EACH ROW EXECUTE FUNCTION inventory.document_guard();
DROP TRIGGER IF EXISTS no_delete ON inventory.document;
CREATE TRIGGER no_delete BEFORE DELETE OR TRUNCATE ON inventory.document FOR EACH STATEMENT EXECUTE FUNCTION inventory.no_delete();

-- Lines of a posted document are frozen.
CREATE OR REPLACE FUNCTION inventory.line_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_status text;
BEGIN
  SELECT d.status INTO v_status FROM inventory.document d WHERE d.id = coalesce(NEW.document_id, OLD.document_id);
  IF TG_OP = 'DELETE' THEN
    IF v_status <> 'draft' THEN PERFORM inventory.fail('document_locked', 'Lines can only be removed from a draft.'); END IF;
    RETURN OLD;
  END IF;
  IF v_status IN ('posted', 'reversed', 'rejected', 'cancelled') THEN
    PERFORM inventory.fail('document_locked', 'The document is finished; its lines cannot change.');
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS line_guard ON inventory.document_line;
CREATE TRIGGER line_guard BEFORE INSERT OR UPDATE OR DELETE ON inventory.document_line FOR EACH ROW EXECUTE FUNCTION inventory.line_guard();

-- =============================================================================
-- 5. Ledger (append-only) and balance
-- =============================================================================
CREATE TABLE IF NOT EXISTS inventory.ledger (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  document_id      uuid NOT NULL,
  document_line_id uuid NOT NULL,
  item_id          uuid NOT NULL REFERENCES inventory.item (id) ON DELETE RESTRICT,
  warehouse_id     integer NOT NULL REFERENCES public.warehouses (id) ON DELETE RESTRICT,
  bucket           text NOT NULL CHECK (bucket IN ('available', 'in_transit')),
  transfer_id      uuid,
  serial_id        uuid,
  qty_change       numeric(14,3) NOT NULL CHECK (qty_change <> 0),
  balance_after    numeric(14,3) NOT NULL CHECK (balance_after >= 0),
  posting_date     date NOT NULL,
  posted_at        timestamptz NOT NULL DEFAULT now(),
  actor            uuid NOT NULL,
  -- UNIQUE: one ledger line can be reversed once, never twice.
  reverses_id      bigint UNIQUE REFERENCES inventory.ledger (id) ON DELETE RESTRICT,
  FOREIGN KEY (document_line_id, document_id) REFERENCES inventory.document_line (id, document_id) ON DELETE RESTRICT,
  FOREIGN KEY (serial_id, item_id) REFERENCES inventory.serial_unit (id, item_id) ON DELETE RESTRICT,
  CONSTRAINT ledger_bucket_shape CHECK ((bucket = 'available') = (transfer_id IS NULL)),
  CONSTRAINT ledger_serial_is_one CHECK (serial_id IS NULL OR abs(qty_change) = 1)
);
CREATE INDEX IF NOT EXISTS ledger_key_idx      ON inventory.ledger (item_id, warehouse_id, bucket, id);
CREATE INDEX IF NOT EXISTS ledger_document_idx ON inventory.ledger (document_id);
CREATE INDEX IF NOT EXISTS ledger_serial_idx   ON inventory.ledger (serial_id, id) WHERE serial_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS inventory.balance (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  item_id        uuid NOT NULL REFERENCES inventory.item (id) ON DELETE RESTRICT,
  warehouse_id   integer NOT NULL REFERENCES public.warehouses (id) ON DELETE RESTRICT,
  bucket         text NOT NULL CHECK (bucket IN ('available', 'in_transit')),
  transfer_id    uuid,
  on_hand        numeric(14,3) NOT NULL DEFAULT 0,
  last_ledger_id bigint REFERENCES inventory.ledger (id) ON DELETE RESTRICT,
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT balance_key UNIQUE NULLS NOT DISTINCT (item_id, warehouse_id, bucket, transfer_id),
  CONSTRAINT stock_never_negative CHECK (on_hand >= 0),
  CONSTRAINT balance_bucket_shape CHECK ((bucket = 'available') = (transfer_id IS NULL))
);
CREATE INDEX IF NOT EXISTS balance_warehouse_idx ON inventory.balance (warehouse_id);

DROP TRIGGER IF EXISTS append_only ON inventory.ledger;
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON inventory.ledger FOR EACH STATEMENT EXECUTE FUNCTION inventory.append_only();
DROP TRIGGER IF EXISTS engine_only ON inventory.ledger;
CREATE TRIGGER engine_only BEFORE INSERT ON inventory.ledger FOR EACH STATEMENT EXECUTE FUNCTION inventory.engine_only();
DROP TRIGGER IF EXISTS engine_only ON inventory.balance;
CREATE TRIGGER engine_only BEFORE INSERT OR UPDATE ON inventory.balance FOR EACH STATEMENT EXECUTE FUNCTION inventory.engine_only();
DROP TRIGGER IF EXISTS no_delete ON inventory.balance;
CREATE TRIGGER no_delete BEFORE DELETE OR TRUNCATE ON inventory.balance FOR EACH STATEMENT EXECUTE FUNCTION inventory.no_delete();

-- =============================================================================
-- 6. Safe deactivation of items and warehouses; immutability once history exists
-- =============================================================================
CREATE OR REPLACE FUNCTION inventory.item_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF OLD.is_active AND NOT NEW.is_active THEN
    IF EXISTS (SELECT 1 FROM inventory.balance b WHERE b.item_id = OLD.id AND b.on_hand > 0)
       OR EXISTS (SELECT 1 FROM inventory.serial_unit s WHERE s.item_id = OLD.id AND s.state IN ('in_stock', 'in_transit')) THEN
      PERFORM inventory.fail('item_has_stock', 'This item still has stock or stock in transit. Move or issue it first, then deactivate.');
    END IF;
  END IF;
  IF (NEW.kind, NEW.product_model_id, NEW.tracking, NEW.sku) IS DISTINCT FROM (OLD.kind, OLD.product_model_id, OLD.tracking, OLD.sku)
     AND (EXISTS (SELECT 1 FROM inventory.ledger l WHERE l.item_id = OLD.id)
          OR EXISTS (SELECT 1 FROM inventory.serial_unit s WHERE s.item_id = OLD.id)
          OR EXISTS (SELECT 1 FROM inventory.document_line d WHERE d.item_id = OLD.id)) THEN
    PERFORM inventory.fail('item_has_history', 'An item with history keeps its type, product link, tracking and SKU.');
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS item_guard ON inventory.item;
CREATE TRIGGER item_guard BEFORE UPDATE ON inventory.item FOR EACH ROW EXECUTE FUNCTION inventory.item_guard();

-- Runs with the owner's rights (the caller has none on the inventory schema) and blocks an
-- unsafe change from ANY role, including inventory_owner: a warehouse that holds stock, stock in
-- transit to or from it, or serials cannot be deactivated or taken out of stock handling.
CREATE OR REPLACE FUNCTION inventory.warehouse_stock_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF (OLD.is_active AND NOT NEW.is_active) OR (OLD.stock_enabled AND NOT NEW.stock_enabled) THEN
    IF EXISTS (SELECT 1 FROM inventory.balance b WHERE b.warehouse_id = OLD.id AND b.on_hand > 0)
       OR EXISTS (SELECT 1 FROM inventory.serial_unit s WHERE s.state IN ('in_stock', 'in_transit')
                                                          AND OLD.id IN (s.warehouse_id, s.transit_from_id)) THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', HINT = 'warehouse_has_stock',
        MESSAGE = format('Warehouse "%s" still holds stock or stock in transit and cannot be deactivated.', OLD.name);
    END IF;
  END IF;
  RETURN NEW;
END $$;

-- =============================================================================
-- 7. The posting engine (INVOKER rights + owner assertion: callable only as inventory_owner)
-- =============================================================================
-- Idempotent document creation: the same key with the same request returns the same document.
CREATE OR REPLACE FUNCTION inventory.find_or_create_document(
  p_key text, p_hash text, p_doc_type text, p_actor uuid, p_from integer, p_to integer, p_issue_kind text,
  p_source_type text, p_source_id uuid, p_source_ref text, p_ref_document_id uuid,
  p_supplier_name text, p_supplier_ref text, p_reason text) RETURNS jsonb
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE d inventory.document;
BEGIN
  PERFORM inventory.assert_owner();
  PERFORM pg_advisory_xact_lock(hashtextextended('inventory.document:' || p_key, 0));   -- same key = one at a time
  SELECT * INTO d FROM inventory.document WHERE posting_key = p_key;
  IF FOUND THEN
    IF d.request_hash <> p_hash THEN
      PERFORM inventory.fail('key_reused', 'This reference was already used for a different request.');
    END IF;
    RETURN jsonb_build_object('id', d.id, 'doc_no', d.doc_no, 'status', d.status, 'replayed', true);
  END IF;
  INSERT INTO inventory.document (doc_type, doc_no, status, from_warehouse_id, to_warehouse_id, issue_kind, supplier_name, supplier_ref,
                                  source_type, source_id, source_ref, ref_document_id, posting_key, request_hash, reason, created_by)
  VALUES (p_doc_type, inventory.next_doc_no(p_doc_type), 'draft', p_from, p_to, p_issue_kind, p_supplier_name, p_supplier_ref,
          p_source_type, p_source_id, p_source_ref, p_ref_document_id, p_key, p_hash, p_reason, p_actor)
  RETURNING * INTO d;
  RETURN jsonb_build_object('id', d.id, 'doc_no', d.doc_no, 'status', d.status, 'replayed', false);
END $$;

-- One serial's state change for ONE ledger entry. See the table of allowed moves in the header.
CREATE OR REPLACE FUNCTION inventory.serial_step(
  p_doc_id uuid, p_doc_type text, p_serial_id uuid, p_bucket text, p_transfer uuid,
  p_warehouse integer, p_qty numeric, p_reverses_id bigint) RETURNS void
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE s inventory.serial_unit; o inventory.ledger; leg inventory.ledger; v_last bigint;
BEGIN
  SELECT * INTO s FROM inventory.serial_unit WHERE id = p_serial_id;
  IF p_reverses_id IS NULL THEN
    IF p_bucket = 'available' AND p_qty < 0 THEN                       -- leaves a warehouse
      IF s.state <> 'in_stock' OR s.warehouse_id IS DISTINCT FROM p_warehouse THEN
        PERFORM inventory.fail('serial_not_here', format('Serial %s is not in that warehouse.', s.serial_no), jsonb_build_object('serial', s.serial_no, 'state', s.state));
      END IF;
      UPDATE inventory.serial_unit SET state = 'issued', warehouse_id = NULL, transit_from_id = NULL, transfer_id = NULL WHERE id = s.id;
    ELSIF p_bucket = 'in_transit' AND p_qty > 0 THEN                   -- enters transit (same document took it out)
      SELECT * INTO leg FROM inventory.ledger l
       WHERE l.document_id = p_doc_id AND l.serial_id = p_serial_id AND l.bucket = 'available' AND l.qty_change = -1 ORDER BY l.id DESC LIMIT 1;
      IF s.state <> 'issued' OR NOT FOUND THEN
        PERFORM inventory.fail('serial_leg_missing', format('Serial %s can enter transit only in the same document that takes it out of a warehouse.', s.serial_no));
      END IF;
      IF leg.warehouse_id = p_warehouse THEN
        PERFORM inventory.fail('same_warehouse', 'Source and destination of a transfer must differ.');
      END IF;
      UPDATE inventory.serial_unit SET state = 'in_transit', warehouse_id = p_warehouse, transit_from_id = leg.warehouse_id, transfer_id = p_transfer WHERE id = s.id;
    ELSIF p_bucket = 'in_transit' AND p_qty < 0 THEN                   -- leaves transit (receipt)
      IF s.state <> 'in_transit' OR s.warehouse_id IS DISTINCT FROM p_warehouse OR s.transfer_id IS DISTINCT FROM p_transfer THEN
        PERFORM inventory.fail('serial_not_in_transit', format('Serial %s is not in transit for this transfer.', s.serial_no), jsonb_build_object('serial', s.serial_no, 'state', s.state));
      END IF;
      UPDATE inventory.serial_unit SET state = 'issued', warehouse_id = NULL, transit_from_id = NULL, transfer_id = NULL WHERE id = s.id;
    ELSE                                                               -- (available, +1): into a warehouse
      IF s.state = 'registered' THEN
        IF p_doc_type <> 'GRN' THEN PERFORM inventory.fail('serial_needs_receipt', 'A new serial number enters stock only through a goods receipt.'); END IF;
        UPDATE inventory.serial_unit SET state = 'in_stock', warehouse_id = p_warehouse WHERE id = s.id;
      ELSIF s.state = 'issued' THEN
        SELECT * INTO leg FROM inventory.ledger l
         WHERE l.document_id = p_doc_id AND l.serial_id = p_serial_id AND l.bucket = 'in_transit' AND l.qty_change = -1 ORDER BY l.id DESC LIMIT 1;
        IF NOT FOUND THEN
          PERFORM inventory.fail('serial_not_registered', format('Serial %s already left stock and cannot be received again.', s.serial_no));
        END IF;
        IF leg.warehouse_id <> p_warehouse THEN
          PERFORM inventory.fail('wrong_destination', format('Serial %s can only be received at its destination warehouse.', s.serial_no));
        END IF;
        UPDATE inventory.serial_unit SET state = 'in_stock', warehouse_id = p_warehouse, transit_from_id = NULL, transfer_id = NULL WHERE id = s.id;
      ELSE
        PERFORM inventory.fail('serial_in_stock', format('Serial %s is already in stock or in transit.', s.serial_no));
      END IF;
    END IF;
  ELSE                                                                 -- reversal of an earlier ledger line
    SELECT * INTO o FROM inventory.ledger WHERE id = p_reverses_id;
    SELECT max(l.id) INTO v_last FROM inventory.ledger l WHERE l.serial_id = p_serial_id;
    IF o.serial_id IS DISTINCT FROM p_serial_id OR o.bucket <> 'available' OR v_last IS DISTINCT FROM o.id THEN
      PERFORM inventory.fail('serial_moved_since', format('Serial %s moved after that entry and it cannot be reversed.', s.serial_no));
    END IF;
    IF o.qty_change = -1 THEN                                          -- reverse an issue: back into the same warehouse
      IF s.state <> 'issued' OR o.warehouse_id <> p_warehouse THEN PERFORM inventory.fail('serial_moved_since', format('Serial %s cannot be returned there.', s.serial_no)); END IF;
      UPDATE inventory.serial_unit SET state = 'in_stock', warehouse_id = p_warehouse WHERE id = s.id;
    ELSE                                                               -- reverse a receipt: serial becomes 'registered' again
      IF s.state <> 'in_stock' OR s.warehouse_id <> p_warehouse THEN PERFORM inventory.fail('serial_moved_since', format('Serial %s is no longer in that warehouse.', s.serial_no)); END IF;
      UPDATE inventory.serial_unit SET state = 'registered', warehouse_id = NULL WHERE id = s.id;
    END IF;
  END IF;
END $$;

-- The core: validates and writes ledger lines and balances for one document.
--   p_entries = [{line_id, item_id, warehouse_id, bucket, transfer_id, serial_id, qty, reverses_id}]
--   qty is signed, in the item's unit: minus = out, plus = in.
CREATE OR REPLACE FUNCTION inventory.post_entries(p_document_id uuid, p_entries jsonb, p_actor uuid, p_date date) RETURNS integer
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  d inventory.document; e record; v_bal inventory.balance; v_item inventory.item; v_wh public.warehouses; v_line inventory.document_line;
  o inventory.ledger; v_after numeric; v_id bigint; v_count integer := 0; v_cap numeric;
  v_prev text := coalesce(current_setting('inventory.engine', true), '');
BEGIN
  PERFORM inventory.assert_owner();
  IF p_actor IS NULL THEN PERFORM inventory.fail('bad_actor', 'An actor is required.'); END IF;
  IF p_entries IS NULL OR jsonb_typeof(p_entries) <> 'array' OR jsonb_array_length(p_entries) = 0 THEN
    PERFORM inventory.fail('no_lines', 'There is nothing to post.');
  END IF;
  IF p_date IS NULL OR p_date > inventory.today() THEN PERFORM inventory.fail('bad_date', 'The stock date cannot be empty or in the future.'); END IF;
  SELECT * INTO d FROM inventory.document WHERE id = p_document_id;
  IF NOT FOUND THEN PERFORM inventory.fail('not_found', 'The document does not exist.'); END IF;
  IF d.doc_type NOT IN ('GRN', 'GIN') THEN PERFORM inventory.fail('not_postable', 'Only receipts and issues move stock.'); END IF;
  PERFORM set_config('inventory.engine', 'on', true);

  -- 1. Lock every balance row, always in the same order: two posters wait for each other and never deadlock.
  FOR e IN
    SELECT DISTINCT x.item_id, x.warehouse_id, x.bucket, x.transfer_id
    FROM jsonb_to_recordset(p_entries) AS x (item_id uuid, warehouse_id integer, bucket text, transfer_id uuid)
    WHERE x.item_id IS NOT NULL AND x.warehouse_id IS NOT NULL AND x.bucket IN ('available', 'in_transit')
    ORDER BY x.item_id, x.warehouse_id, x.bucket, x.transfer_id NULLS FIRST
  LOOP
    INSERT INTO inventory.balance (item_id, warehouse_id, bucket, transfer_id) VALUES (e.item_id, e.warehouse_id, e.bucket, e.transfer_id)
    ON CONFLICT ON CONSTRAINT balance_key DO NOTHING;
    PERFORM 1 FROM inventory.balance b
     WHERE b.item_id = e.item_id AND b.warehouse_id = e.warehouse_id AND b.bucket = e.bucket
       AND b.transfer_id IS NOT DISTINCT FROM e.transfer_id FOR UPDATE;
  END LOOP;
  PERFORM 1 FROM inventory.serial_unit u
   WHERE u.id IN (SELECT x.serial_id FROM jsonb_to_recordset(p_entries) AS x (serial_id uuid) WHERE x.serial_id IS NOT NULL)
   ORDER BY u.id FOR UPDATE;

  -- 2. Per-line limits: what the document asked for (or what was approved) is the ceiling in each direction.
  FOR e IN
    SELECT x.line_id, sum(CASE WHEN x.qty > 0 THEN x.qty ELSE 0 END) AS pos, sum(CASE WHEN x.qty < 0 THEN -x.qty ELSE 0 END) AS neg
    FROM jsonb_to_recordset(p_entries) AS x (line_id uuid, qty numeric) GROUP BY x.line_id
  LOOP
    SELECT * INTO v_line FROM inventory.document_line l WHERE l.id = e.line_id AND l.document_id = d.id;
    IF NOT FOUND THEN PERFORM inventory.fail('bad_line', 'An entry does not belong to this document.'); END IF;
    v_cap := coalesce(v_line.qty_approved, v_line.qty_requested);
    IF e.pos > v_cap OR e.neg > v_cap THEN
      PERFORM inventory.fail('over_quantity', format('Line %s allows %s.', v_line.line_no, trim_scale(v_cap)),
                             jsonb_build_object('line_no', v_line.line_no, 'allowed', v_cap));
    END IF;
  END LOOP;

  -- 3. Write, stock-out before stock-in so a document can never rely on stock it brings in itself.
  FOR e IN
    SELECT x.line_id, x.item_id, x.warehouse_id, x.bucket, x.transfer_id, x.serial_id, x.qty, x.reverses_id, x.ord
    FROM ROWS FROM (jsonb_to_recordset(p_entries) AS (line_id uuid, item_id uuid, warehouse_id integer, bucket text, transfer_id uuid,
                                                      serial_id uuid, qty numeric, reverses_id bigint)) WITH ORDINALITY AS x (line_id, item_id, warehouse_id, bucket, transfer_id, serial_id, qty, reverses_id, ord)
    ORDER BY (x.qty > 0), x.ord
  LOOP
    IF e.qty IS NULL OR e.qty = 0 OR e.qty <> round(e.qty, 3) THEN PERFORM inventory.fail('bad_quantity', 'A quantity cannot be empty, zero or have more than 3 decimals.'); END IF;
    IF e.bucket NOT IN ('available', 'in_transit') OR (e.bucket = 'available') <> (e.transfer_id IS NULL) THEN
      PERFORM inventory.fail('bad_bucket', 'An in-transit entry needs a transfer, an available entry must not have one.');
    END IF;
    SELECT * INTO v_line FROM inventory.document_line l WHERE l.id = e.line_id AND l.document_id = d.id;
    IF NOT FOUND OR v_line.item_id IS DISTINCT FROM e.item_id THEN PERFORM inventory.fail('bad_line', 'An entry does not match its document line.'); END IF;
    SELECT * INTO v_item FROM inventory.item WHERE id = e.item_id;
    SELECT * INTO v_wh FROM public.warehouses WHERE id = e.warehouse_id;
    IF NOT FOUND OR NOT v_item.is_active THEN PERFORM inventory.fail('inactive', 'The product or warehouse does not exist or is not active.'); END IF;
    IF NOT v_wh.is_active OR NOT v_wh.stock_enabled THEN
      PERFORM inventory.fail('warehouse_not_stock', format('Warehouse "%s" is not enabled for stock.', v_wh.name));
    END IF;
    IF (v_item.tracking = 'none' AND e.serial_id IS NOT NULL) OR (v_item.tracking = 'serial' AND (e.serial_id IS NULL OR abs(e.qty) <> 1)) THEN
      PERFORM inventory.fail('bad_tracking', format('%s: %s.', v_item.name, CASE v_item.tracking WHEN 'serial' THEN 'give one serial number per unit' ELSE 'it has no serial numbers' END));
    END IF;
    IF e.serial_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM inventory.serial_unit u WHERE u.id = e.serial_id AND u.item_id = e.item_id) THEN
      PERFORM inventory.fail('bad_tracking', 'That serial number belongs to another product.');
    END IF;

    -- direction and place rules per document type
    IF d.reverses_id IS NULL THEN
      IF e.reverses_id IS NOT NULL THEN PERFORM inventory.fail('bad_reversal', 'Only a reversal document may reverse ledger lines.'); END IF;
      IF d.doc_type = 'GRN' AND NOT ((e.bucket = 'available' AND e.qty > 0 AND e.warehouse_id IS NOT DISTINCT FROM d.to_warehouse_id)
                                  OR (e.bucket = 'in_transit' AND e.qty < 0 AND e.warehouse_id IS NOT DISTINCT FROM d.to_warehouse_id)) THEN
        PERFORM inventory.fail('bad_direction', 'A receipt adds to its warehouse (or takes from its own transit).');
      END IF;
      IF d.doc_type = 'GIN' AND NOT ((e.bucket = 'available' AND e.qty < 0 AND e.warehouse_id IS NOT DISTINCT FROM d.from_warehouse_id)
                                  OR (e.bucket = 'in_transit' AND e.qty > 0 AND e.warehouse_id IS NOT DISTINCT FROM d.to_warehouse_id)) THEN
        PERFORM inventory.fail('bad_direction', 'An issue takes from its warehouse (or puts into transit to its destination).');
      END IF;
    ELSE
      IF e.reverses_id IS NULL THEN PERFORM inventory.fail('bad_reversal', 'Every line of a reversal must name the line it reverses.'); END IF;
      SELECT * INTO o FROM inventory.ledger l WHERE l.id = e.reverses_id;
      IF NOT FOUND OR o.reverses_id IS NOT NULL OR o.bucket <> 'available'
         OR (o.item_id, o.warehouse_id, o.serial_id) IS DISTINCT FROM (e.item_id, e.warehouse_id, e.serial_id)
         OR o.qty_change <> -e.qty OR o.document_id IS DISTINCT FROM d.reverses_id
         OR EXISTS (SELECT 1 FROM inventory.document od WHERE od.id = o.document_id AND od.source_type = 'transfer') THEN
        PERFORM inventory.fail('bad_reversal', 'That ledger line cannot be reversed this way.');
      END IF;
    END IF;

    SELECT * INTO v_bal FROM inventory.balance b
     WHERE b.item_id = e.item_id AND b.warehouse_id = e.warehouse_id AND b.bucket = e.bucket AND b.transfer_id IS NOT DISTINCT FROM e.transfer_id;
    IF e.qty < 0 AND v_bal.on_hand + e.qty < 0 THEN
      PERFORM inventory.fail('insufficient_stock',
        format('Not enough stock of %s in %s. Available: %s.', v_item.name, v_wh.name, trim_scale(v_bal.on_hand)),
        jsonb_build_object('item', v_item.name, 'warehouse', v_wh.name, 'needed', -e.qty, 'on_hand', v_bal.on_hand));
    END IF;
    IF e.serial_id IS NOT NULL THEN
      PERFORM inventory.serial_step(d.id, d.doc_type, e.serial_id, e.bucket, e.transfer_id, e.warehouse_id, e.qty, e.reverses_id);
    END IF;
    v_after := v_bal.on_hand + e.qty;
    INSERT INTO inventory.ledger (document_id, document_line_id, item_id, warehouse_id, bucket, transfer_id, serial_id,
                                  qty_change, balance_after, posting_date, actor, reverses_id)
    VALUES (d.id, e.line_id, e.item_id, e.warehouse_id, e.bucket, e.transfer_id, e.serial_id, e.qty, v_after, p_date, p_actor, e.reverses_id)
    RETURNING id INTO v_id;
    UPDATE inventory.balance SET on_hand = v_after, last_ledger_id = v_id, updated_at = now() WHERE id = v_bal.id;
    v_count := v_count + 1;
  END LOOP;
  PERFORM set_config('inventory.engine', v_prev, true);
  RETURN v_count;
END $$;

-- Posts an APPROVED document once. A second call returns the first result and writes nothing.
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
    PERFORM inventory.fail('installation_gin_disabled', 'Installation documents cannot be posted yet (feature disabled).');
  ELSIF d.source_type = 'manual' THEN
    IF NOT EXISTS (SELECT 1 FROM inventory.approval a
                    WHERE a.document_id = d.id AND a.decision = 'approved'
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

-- Ledger vs balance. Every difference is a bug or a manual change; the list must be empty.
CREATE OR REPLACE FUNCTION inventory.ledger_differences() RETURNS TABLE (item_id uuid, warehouse_id integer, bucket text, transfer_id uuid, balance numeric, ledger_sum numeric)
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT b.item_id, b.warehouse_id, b.bucket, b.transfer_id, b.on_hand, coalesce(s.total, 0)
    FROM inventory.balance b
    LEFT JOIN (SELECT l.item_id, l.warehouse_id, l.bucket, l.transfer_id, sum(l.qty_change) AS total
                 FROM inventory.ledger l GROUP BY 1, 2, 3, 4) s
      ON s.item_id = b.item_id AND s.warehouse_id = b.warehouse_id AND s.bucket = b.bucket AND s.transfer_id IS NOT DISTINCT FROM b.transfer_id
   WHERE b.on_hand <> coalesce(s.total, 0)
$$;

-- =============================================================================
-- 8. Audit on the new tables, RLS, privileges
-- =============================================================================
DO $aud$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['item', 'serial_unit', 'document', 'document_line', 'approval'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS audit ON inventory.%I', t);
    EXECUTE format('CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON inventory.%I FOR EACH ROW EXECUTE FUNCTION inventory.audit_row()', t);
  END LOOP;
END
$aud$;

DO $sec$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['doc_sequence','item','serial_unit','document','document_line','approval','ledger','balance'] LOOP
    EXECUTE format('ALTER TABLE inventory.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON inventory.%I FROM PUBLIC, anon, authenticated, service_role', t);
  END LOOP;
END
$sec$;

-- =============================================================================
-- 9. Internal API for the wrappers (SECURITY DEFINER as inventory_owner)
-- =============================================================================
CREATE OR REPLACE FUNCTION inventory.api_save_item(p_actor uuid, p_email text, p_product_model_id uuid, p_kind text, p_sku text,
  p_name text, p_unit text, p_tracking text, p_auto_install_deduct boolean, p_reason text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_id uuid;
BEGIN
  PERFORM inventory.require(p_actor, p_email, 'item.manage');
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN PERFORM inventory.fail('reason_required', 'Give a reason.'); END IF;
  IF p_kind = 'product' AND NOT EXISTS (SELECT 1 FROM public.product_models m WHERE m.id = p_product_model_id) THEN
    PERFORM inventory.fail('not_found', 'That H2O product does not exist.');
  END IF;
  PERFORM inventory.set_actor(p_actor, p_email, p_reason);
  INSERT INTO inventory.item (product_model_id, kind, sku, name, unit, tracking, auto_install_deduct, created_by)
  VALUES (p_product_model_id, p_kind, p_sku, p_name, coalesce(p_unit, 'pcs'), coalesce(p_tracking, 'none'), coalesce(p_auto_install_deduct, false), p_actor)
  RETURNING id INTO v_id;
  RETURN v_id;
EXCEPTION WHEN unique_violation THEN
  PERFORM inventory.fail('duplicate', 'That product or SKU is already mapped.');
END $$;

CREATE OR REPLACE FUNCTION inventory.api_set_item_active(p_actor uuid, p_email text, p_item_id uuid, p_active boolean, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM inventory.require(p_actor, p_email, 'item.manage');
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN PERFORM inventory.fail('reason_required', 'Give a reason.'); END IF;
  PERFORM inventory.set_actor(p_actor, p_email, p_reason);
  UPDATE inventory.item SET is_active = p_active WHERE id = p_item_id;
  IF NOT FOUND THEN PERFORM inventory.fail('not_found', 'No such item.'); END IF;
END $$;

CREATE OR REPLACE FUNCTION inventory.api_set_warehouse_structure(p_actor uuid, p_email text, p_warehouse_id integer, p_kind text,
  p_parent_id integer, p_is_active boolean, p_stock_enabled boolean, p_code text, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM inventory.require(p_actor, p_email, 'warehouse.manage');
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN PERFORM inventory.fail('reason_required', 'Give a reason.'); END IF;
  IF p_kind IS NOT NULL AND p_kind NOT IN ('main', 'sub', 'van') THEN PERFORM inventory.fail('bad_kind', 'Kind must be main, sub or van.'); END IF;
  IF coalesce(p_stock_enabled, false) AND p_kind IS NULL THEN PERFORM inventory.fail('kind_required', 'Classify the warehouse before enabling stock.'); END IF;
  IF p_kind = 'main' AND EXISTS (SELECT 1 FROM public.warehouses w WHERE w.kind = 'main' AND w.is_active AND w.id <> p_warehouse_id) THEN
    PERFORM inventory.fail('main_exists', 'There is already an active Main warehouse.');
  END IF;
  PERFORM inventory.set_actor(p_actor, p_email, p_reason);
  UPDATE public.warehouses SET kind = p_kind, parent_id = p_parent_id, is_active = coalesce(p_is_active, true),
         stock_enabled = coalesce(p_stock_enabled, false), code = p_code WHERE id = p_warehouse_id;
  IF NOT FOUND THEN PERFORM inventory.fail('not_found', 'No such warehouse.'); END IF;
END $$;

CREATE OR REPLACE FUNCTION inventory.api_stock(p_actor uuid, p_email text, p_warehouse_id integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM inventory.require(p_actor, p_email, 'inventory.view', p_warehouse_id);
  PERFORM inventory.require_module(false);
  RETURN coalesce((SELECT jsonb_agg(jsonb_build_object('item_id', b.item_id, 'item', i.name, 'sku', i.sku, 'bucket', b.bucket,
                                                       'transfer_id', b.transfer_id, 'on_hand', b.on_hand) ORDER BY i.name, b.bucket)
                     FROM inventory.balance b JOIN inventory.item i ON i.id = b.item_id
                    WHERE b.warehouse_id = p_warehouse_id AND b.on_hand > 0), '[]'::jsonb);
END $$;

-- =============================================================================
-- 10. Function access: nobody but the owner, except the wrapper owner for the api_* functions
-- =============================================================================
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA inventory FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION
  inventory.api_save_item(uuid, text, uuid, text, text, text, text, text, boolean, text),
  inventory.api_set_item_active(uuid, text, uuid, boolean, text),
  inventory.api_set_warehouse_structure(uuid, text, integer, text, integer, boolean, boolean, text, text),
  inventory.api_stock(uuid, text, integer),
  inventory.warehouse_stock_guard()
TO postgres;
-- (the earlier-granted functions keep their grants; REVOKE above only removes browser-facing roles)

RESET ROLE;

-- =============================================================================
-- 11. Triggers on public.warehouses and public wrappers
-- =============================================================================
DROP TRIGGER IF EXISTS inv_warehouse_stock_guard ON public.warehouses;
CREATE TRIGGER inv_warehouse_stock_guard BEFORE UPDATE ON public.warehouses
  FOR EACH ROW EXECUTE FUNCTION inventory.warehouse_stock_guard();

CREATE OR REPLACE FUNCTION public.inv_save_item(p_product_model_id uuid, p_kind text, p_sku text, p_name text, p_unit text,
  p_tracking text, p_auto_install_deduct boolean, p_reason text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN RETURN inventory.api_save_item(auth.uid(), auth.jwt() ->> 'email', p_product_model_id, p_kind, p_sku, p_name, p_unit, p_tracking, p_auto_install_deduct, p_reason); END $$;

CREATE OR REPLACE FUNCTION public.inv_set_item_active(p_item_id uuid, p_active boolean, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN PERFORM inventory.api_set_item_active(auth.uid(), auth.jwt() ->> 'email', p_item_id, p_active, p_reason); END $$;

CREATE OR REPLACE FUNCTION public.inv_set_warehouse_structure(p_warehouse_id integer, p_kind text, p_parent_id integer,
  p_is_active boolean, p_stock_enabled boolean, p_code text, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN PERFORM inventory.api_set_warehouse_structure(auth.uid(), auth.jwt() ->> 'email', p_warehouse_id, p_kind, p_parent_id, p_is_active, p_stock_enabled, p_code, p_reason); END $$;

CREATE OR REPLACE FUNCTION public.inv_stock(p_warehouse_id integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN RETURN inventory.api_stock(auth.uid(), auth.jwt() ->> 'email', p_warehouse_id); END $$;

REVOKE ALL ON FUNCTION
  public.inv_save_item(uuid, text, text, text, text, text, boolean, text), public.inv_set_item_active(uuid, boolean, text),
  public.inv_set_warehouse_structure(integer, text, integer, boolean, boolean, text, text), public.inv_stock(integer)
FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION
  public.inv_save_item(uuid, text, text, text, text, text, boolean, text), public.inv_set_item_active(uuid, boolean, text),
  public.inv_set_warehouse_structure(integer, text, integer, boolean, boolean, text, text), public.inv_stock(integer)
TO authenticated;

NOTIFY pgrst, 'reload schema';

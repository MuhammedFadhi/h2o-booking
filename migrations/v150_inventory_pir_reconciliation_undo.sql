-- Undo of v150_inventory_pir_reconciliation.sql. Leaves v145, v146, v148 and v149 in place.
--
-- SAFETY: refuses to run once any installation usage event or reconciliation exists (they are the audit trail of
-- stock that was or was not deducted). On a disposable database only, run
--   SET inventory.undo_confirm = 'DESTROY INVENTORY HISTORY';
-- first. Production: restore from the verified backup instead.
--
-- What it restores: the v146 definitions of inventory.approval_guard(), inventory.document_guard() and
-- inventory.post_document() (copied from v146 unchanged) and the approval.decided_via = 'person' rule.
-- What it removes: every object v150 added, including the read-only column grants and owner-only policies on
-- public.bookings / inspection_reports / installers / booking_items. Installation documents that were
-- posted stay in the ledger (append-only); they simply have no usage event any more.

SET LOCAL ROLE inventory_owner;
DO $guard$
DECLARE v_n bigint := 0; v_t text; v_conf text := coalesce(current_setting('inventory.undo_confirm', true), '');
BEGIN
  IF to_regclass('inventory.usage_event') IS NULL THEN
    RAISE NOTICE 'v150 is not applied; nothing to undo.';
    RETURN;
  END IF;
  FOREACH v_t IN ARRAY ARRAY['usage_event', 'reconciliation'] LOOP
    EXECUTE format('SELECT count(*) FROM inventory.%I', v_t) INTO v_n;
    IF v_n > 0 AND v_conf <> 'DESTROY INVENTORY HISTORY' THEN
      RAISE EXCEPTION 'v150 undo refused: inventory.% holds % row(s).', v_t, v_n
        USING HINT = 'Inventory history must not be dropped. Restore from backup, or on a disposable database set inventory.undo_confirm.';
    END IF;
  END LOOP;
END
$guard$;
RESET ROLE;

-- 1. browser-facing wrappers (owner postgres)
DROP FUNCTION IF EXISTS public.inv_installation_complete(uuid);
DROP FUNCTION IF EXISTS public.inv_recon_list(text, integer);
DROP FUNCTION IF EXISTS public.inv_recon_count();
DROP FUNCTION IF EXISTS public.inv_recon_retry(uuid, integer, boolean);
DROP FUNCTION IF EXISTS public.inv_recon_dismiss(uuid, text);

SET LOCAL ROLE inventory_owner;
-- 2. private functions
DROP FUNCTION IF EXISTS inventory.api_installation_complete(uuid, text, uuid);
DROP FUNCTION IF EXISTS inventory.api_recon_list(uuid, text, text, integer);
DROP FUNCTION IF EXISTS inventory.api_recon_count(uuid, text);
DROP FUNCTION IF EXISTS inventory.api_recon_retry(uuid, text, uuid, integer, boolean);
DROP FUNCTION IF EXISTS inventory.api_recon_dismiss(uuid, text, uuid, text);
DROP FUNCTION IF EXISTS inventory.install_run(uuid, uuid, text, boolean, integer, boolean);
DROP FUNCTION IF EXISTS inventory.recon_visible(uuid, text, integer);
DROP FUNCTION IF EXISTS inventory.recon_open(uuid, text, text, integer);

-- 3. tables
DROP TABLE IF EXISTS inventory.reconciliation;
DROP TABLE IF EXISTS inventory.usage_event;

-- 4. v146 definitions, restored unchanged (they refuse every installation document again)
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

DROP FUNCTION IF EXISTS inventory.install_gate_open();
DROP FUNCTION IF EXISTS inventory.install_enabled();

DO $c$
BEGIN
  ALTER TABLE inventory.approval DROP CONSTRAINT IF EXISTS approval_decided_via_known;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'inventory.approval'::regclass AND conname = 'approval_decided_via_check') THEN
    -- NOT VALID: on a disposable database that still holds a 'system' approval row the old rule must not block the undo
    ALTER TABLE inventory.approval ADD CONSTRAINT approval_decided_via_check CHECK (decided_via = 'person') NOT VALID;
  END IF;
END
$c$;
RESET ROLE;

-- 5. read-only access to the H2O tables
DROP POLICY IF EXISTS inv_owner_read ON public.bookings;
DROP POLICY IF EXISTS inv_owner_read ON public.inspection_reports;
DROP POLICY IF EXISTS inv_owner_read ON public.installers;
DROP POLICY IF EXISTS inv_owner_read ON public.booking_items;
REVOKE ALL ON public.bookings, public.inspection_reports, public.installers, public.booking_items FROM inventory_owner;

NOTIFY pgrst, 'reload schema';

-- Undo of v153_inventory_master_approval.sql. Leaves v145-v152 in place. Paste-ready: make-dev-bundles.ps1 wraps it in BEGIN/COMMIT, so it stops on the first error and changes nothing.
-- SAFETY: refuses while any self-approved approval exists, because dropping the self_approved flag would lose that part of the
-- history (the approval rows and their comment "Self-approved by the Master Admin on submission" stay), unless on a disposable
-- database:   SET inventory.undo_confirm = 'DESTROY INVENTORY HISTORY';
-- Restores, exactly as before v153: inventory.api_doc_submit and inventory.api_doc_decide (v149), inventory.approval_guard (v150),
-- inventory.can and inventory.has_any (v151), the four approval rows in inventory.permission_rule (from the backup table made by v153).
-- Documents that were approved while v153 was on stay approved; documents waiting for a decision can again be decided by the
-- warehouse managers the v149 rules allow (and by a Master Admin as in v149: not their own).
SET LOCAL ROLE inventory_owner;
DO $guard$
DECLARE v_n bigint := 0; v_conf text := coalesce(current_setting('inventory.undo_confirm', true), '');
BEGIN
  IF to_regclass('inventory.v153_rule_backup') IS NULL THEN RAISE NOTICE 'v153 is not applied; nothing to undo.'; RETURN; END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'inventory' AND table_name = 'approval' AND column_name = 'self_approved') THEN
    EXECUTE 'SELECT count(*) FROM inventory.approval WHERE self_approved' INTO v_n;
  END IF;
  IF v_n > 0 AND v_conf <> 'DESTROY INVENTORY HISTORY' THEN
    RAISE EXCEPTION 'v153 undo refused: % self-approved approval(s) exist.', v_n
      USING HINT = 'Restore from backup, or on a disposable database set inventory.undo_confirm.';
  END IF;
END
$guard$;

-- the four approval rows come back exactly as they were
DO $rules$
BEGIN
  IF to_regclass('inventory.v153_rule_backup') IS NOT NULL THEN
    PERFORM inventory.set_actor(NULL, 'v153 undo', 'v153 undo: approval rules restored');
    UPDATE inventory.permission_rule r
       SET scope = b.scope, configurable = b.configurable, allowed_scopes = b.allowed_scopes, note = b.note, updated_by = b.updated_by, updated_at = b.updated_at
      FROM inventory.v153_rule_backup b WHERE r.action = b.action AND r.role = b.role;
  END IF;
END
$rules$;

-- v151 can() / has_any()
CREATE OR REPLACE FUNCTION inventory.can(p_actor uuid, p_email text, p_action text, p_warehouse_id integer DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql STABLE SET search_path = '' AS $$
DECLARE v_role text := inventory.effective_role(p_actor, p_email); v_scope text; v_ovr text; v_rule inventory.permission_rule;
BEGIN
  IF v_role IS NULL THEN RETURN false; END IF;
  SELECT * INTO v_rule FROM inventory.permission_rule r WHERE r.action = p_action AND r.role = v_role;
  v_scope := v_rule.scope;
  IF v_role = 'warehouse_manager' AND p_warehouse_id IS NOT NULL AND v_rule.configurable THEN
    SELECT u.effect INTO v_ovr FROM inventory.user_permission u
     WHERE u.user_id = p_actor AND u.warehouse_id = p_warehouse_id AND u.action = p_action AND u.ended_at IS NULL;
    IF v_ovr = 'deny' THEN RETURN false; END IF;
    IF v_ovr = 'allow' THEN
      RETURN 'assigned' = ANY (v_rule.allowed_scopes)
         AND EXISTS (SELECT 1 FROM inventory.warehouse_assignment a WHERE a.user_id = p_actor AND a.warehouse_id = p_warehouse_id AND a.ended_at IS NULL);
    END IF;
  END IF;
  IF v_scope = 'all' THEN RETURN true; END IF;
  IF v_scope = 'assigned' AND p_warehouse_id IS NOT NULL THEN
    RETURN EXISTS (SELECT 1 FROM inventory.warehouse_assignment a
                    WHERE a.user_id = p_actor AND a.warehouse_id = p_warehouse_id AND a.ended_at IS NULL);
  END IF;
  RETURN false;
END $$;

CREATE OR REPLACE FUNCTION inventory.has_any(p_actor uuid, p_email text, p_action text) RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT EXISTS (SELECT 1 FROM inventory.permission_rule r
                  WHERE r.action = p_action AND r.role = inventory.effective_role(p_actor, p_email) AND r.scope IN ('all', 'assigned'))
      OR (inventory.effective_role(p_actor, p_email) = 'warehouse_manager'
          AND EXISTS (SELECT 1 FROM inventory.user_permission u
                       JOIN inventory.permission_rule r ON r.action = u.action AND r.role = 'warehouse_manager' AND r.configurable
                       JOIN inventory.warehouse_assignment a ON a.user_id = u.user_id AND a.warehouse_id = u.warehouse_id AND a.ended_at IS NULL
                      WHERE u.user_id = p_actor AND u.action = p_action AND u.effect = 'allow' AND u.ended_at IS NULL))
$$;

-- v150 approval_guard()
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

-- v149 api_doc_submit()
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

-- v149 api_doc_decide()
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

ALTER TABLE inventory.approval DROP COLUMN IF EXISTS self_approved;
DROP TABLE IF EXISTS inventory.v153_rule_backup;
-- posting as it was in v150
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

DROP FUNCTION IF EXISTS inventory.api_approval_is_self(uuid);

RESET ROLE;
-- the document view as it was in v149
CREATE OR REPLACE FUNCTION public.inv_doc_get(p_doc_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE d jsonb := inventory.api_doc_get(auth.uid(), auth.jwt() ->> 'email', p_doc_id);
BEGIN
  RETURN public.inv__with_users(d, ARRAY(SELECT DISTINCT x::uuid FROM (
    SELECT d -> 'document' ->> 'created_by' AS x UNION SELECT d -> 'document' ->> 'submitted_by' UNION SELECT d -> 'document' ->> 'posted_by'
    UNION SELECT d -> 'document' ->> 'dispatched_by' UNION SELECT d -> 'approval' ->> 'decided_by'
    UNION SELECT m ->> 'posted_by' FROM jsonb_array_elements(d -> 'movements') m) q WHERE x IS NOT NULL));
END $$;

NOTIFY pgrst, 'reload schema';

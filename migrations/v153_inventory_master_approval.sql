-- v153: approval rule. Only the Master Admin approves; a Master Admin's own submission is approved automatically.
-- Requires v145-v152. Undo: v153_inventory_master_approval_undo.sql. Paste-ready: scripts/inventory-db/make-dev-bundles.ps1 wraps the file
-- in BEGIN/COMMIT for the SQL editor (it sets and resets its own role); on the first error nothing is changed.
--
--   RULE (management decision):
--     * Master Admin: submitting a GRN, GIN, Stock Request or Stock Transfer approves it in the same step ("self-approval").
--       Posting, dispatch and receipt stay separate steps. The approval is recorded as an ordinary row in inventory.approval with
--       self_approved = true and the comment "Self-approved by the Master Admin on submission", and the audit log shows the
--       submission and the approval together under that reason.
--     * Everybody else (Admin, Warehouse Manager, Staff, anyone): cannot approve or reject. Only a Master Admin can. A per-user
--       permission override, a changed rule or a manager role cannot grant it: inventory.can() answers false for the four approval
--       actions unless the caller is the Master Admin, the rows in inventory.permission_rule are fixed ('none' for managers) and not
--       configurable, and the database guard on inventory.approval refuses any other decider.
--     * The role is decided on the server: inventory.is_master(e-mail from the verified session). The browser sends no role.
--   UNCHANGED: reversal rules (a reversal is requested by a Master Admin and still needs a DIFFERENT Master Admin to approve it:
--     the self-approval path is closed for reversal documents); installation (automatic PIR) approvals; the creator/submitter
--     refusal for every other approval; all stock, duplicate, serial and negative-stock protections; posting, dispatch, receipt.
--   NOTE FOR MANAGEMENT: because only a Master Admin can approve, a reversal needs a second Master Admin. With a single Master
--   Admin account a reversal request cannot be approved. This is the consequence of keeping the reversal rule unchanged.
--
--   No public API changes: inv_doc_submit / inv_doc_decide keep their signatures; inv_doc_submit now also returns
--   {"status": "approved", "self_approved": true} for a Master Admin. No new table except a small backup of the four rule rows.

DO $pre$
BEGIN
  IF to_regclass('inventory.warehouse_route') IS NULL OR to_regprocedure('inventory.install_run(uuid,uuid,text,boolean,integer,boolean)') IS NULL
     OR to_regclass('inventory.approval') IS NULL OR to_regprocedure('inventory.api_doc_decide(uuid,text,uuid,text,text,jsonb)') IS NULL THEN
    RAISE EXCEPTION 'v153 prerequisites missing' USING HINT = 'Apply v145-v152 first. Nothing was changed.';
  END IF;
  IF to_regclass('inventory.v153_rule_backup') IS NOT NULL THEN
    RAISE EXCEPTION 'v153 appears to be applied already' USING HINT = 'Run the v153 undo first if you want to apply it again. Nothing was changed.';
  END IF;
END
$pre$;

SET LOCAL ROLE inventory_owner;

-- ---- 1. the approval record can say it was a self-approval --------------------------------------
ALTER TABLE inventory.approval ADD COLUMN IF NOT EXISTS self_approved boolean NOT NULL DEFAULT false;

-- (inventory.approval already has the audit trigger from v146: INSERT, UPDATE and DELETE. It is left exactly as it is.)

-- ---- 2. the four approval actions belong to the Master Admin only -------------------------------
-- keep the previous rows so the undo can restore them exactly
CREATE TABLE inventory.v153_rule_backup AS
  SELECT action, role, scope, configurable, allowed_scopes, note, updated_by, updated_at
    FROM inventory.permission_rule WHERE action IN ('grn.approve', 'gin.approve', 'request.approve', 'transfer.approve');
ALTER TABLE inventory.v153_rule_backup ENABLE ROW LEVEL SECURITY;

SELECT inventory.set_actor(NULL, 'v153 migration', 'v153: only the Master Admin approves or rejects documents');
UPDATE inventory.permission_rule
   SET scope = 'none', configurable = false, allowed_scopes = ARRAY['none'], note = 'Only the Master Admin approves or rejects (v153)',
       updated_at = now()
 WHERE role = 'warehouse_manager' AND action IN ('grn.approve', 'gin.approve', 'request.approve', 'transfer.approve');
UPDATE inventory.permission_rule
   SET scope = 'all', configurable = false, allowed_scopes = ARRAY['all'], note = 'Only the Master Admin approves or rejects (v153)',
       updated_at = now()
 WHERE role = 'master_admin' AND action IN ('grn.approve', 'gin.approve', 'request.approve', 'transfer.approve');

-- ---- 3. can() / has_any(): the approval actions are never granted to anyone but the Master Admin ----
-- identical to v151 except for the marked lines
CREATE OR REPLACE FUNCTION inventory.can(p_actor uuid, p_email text, p_action text, p_warehouse_id integer DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql STABLE SET search_path = '' AS $$
DECLARE v_role text := inventory.effective_role(p_actor, p_email); v_scope text; v_ovr text; v_rule inventory.permission_rule;
BEGIN
  IF v_role IS NULL THEN RETURN false; END IF;
  -- v153: only the Master Admin approves, whatever a rule or a per-user override says
  IF p_action IN ('grn.approve', 'gin.approve', 'request.approve', 'transfer.approve') AND v_role <> 'master_admin' THEN RETURN false; END IF;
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
  SELECT coalesce(p_action NOT IN ('grn.approve', 'gin.approve', 'request.approve', 'transfer.approve') OR inventory.effective_role(p_actor, p_email) = 'master_admin', false)   -- v153 (never NULL)
     AND (
       EXISTS (SELECT 1 FROM inventory.permission_rule r
                WHERE r.action = p_action AND r.role = inventory.effective_role(p_actor, p_email) AND r.scope IN ('all', 'assigned'))
       OR (inventory.effective_role(p_actor, p_email) = 'warehouse_manager'
           AND EXISTS (SELECT 1 FROM inventory.user_permission u
                        JOIN inventory.permission_rule r ON r.action = u.action AND r.role = 'warehouse_manager' AND r.configurable
                        JOIN inventory.warehouse_assignment a ON a.user_id = u.user_id AND a.warehouse_id = u.warehouse_id AND a.ended_at IS NULL
                       WHERE u.user_id = p_actor AND u.action = p_action AND u.effect = 'allow' AND u.ended_at IS NULL)))
$$;

-- ---- 4. the database guard on approvals --------------------------------------------------------
-- v150 guard plus: (a) the flagged self-approval, only inside inv_doc_submit, only by a Master Admin who submitted a plain manual
-- document (never a reversal), (b) for every other decision the decider must be the Master Admin. The decider's identity comes
-- from the transaction's actor context that the API functions set from the verified session.
CREATE OR REPLACE FUNCTION inventory.approval_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE d inventory.document; v_actor text := coalesce(current_setting('inventory.actor', true), ''); v_email text := nullif(current_setting('inventory.actor_email', true), '');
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
  IF NEW.self_approved THEN
    IF NEW.decision <> 'approved' OR d.source_type <> 'manual' OR d.reverses_id IS NOT NULL OR d.doc_type NOT IN ('GRN', 'GIN', 'SR', 'ST')
       OR NEW.decided_by IS DISTINCT FROM d.submitted_by
       OR current_setting('inventory.self_approve', true) IS DISTINCT FROM 'on'
       OR v_actor <> NEW.decided_by::text OR NOT inventory.is_master(v_email) THEN
      PERFORM inventory.fail('self_approval_denied', 'Only a Master Admin who submits a document can approve it in the same step, and a reversal is never approved that way.');
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.decided_by = d.created_by OR NEW.decided_by = d.submitted_by THEN
    PERFORM inventory.fail('own_request', 'You cannot approve or reject a document that you created or submitted.');
  END IF;
  IF v_actor <> NEW.decided_by::text OR NOT inventory.is_master(v_email) THEN
    PERFORM inventory.fail('master_only', 'Only the Master Admin can approve or reject a document.');
  END IF;
  RETURN NEW;
END $$;

-- ---- 5. submit: a Master Admin's own submission is approved in the same step ----------------------
-- identical to v149 except for the marked block
CREATE OR REPLACE FUNCTION inventory.api_doc_submit(p_actor uuid, p_email text, p_doc_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE d inventory.document; v_master boolean;
BEGIN
  IF p_actor IS NULL THEN PERFORM inventory.fail('not_signed_in', 'Sign in to continue.'); END IF;
  PERFORM inventory.require_module(true);
  SELECT * INTO d FROM inventory.document WHERE id = p_doc_id AND source_type = 'manual' AND doc_type IN ('GRN','GIN','SR','ST') FOR UPDATE;
  IF NOT FOUND THEN PERFORM inventory.fail('not_found', 'No such document.'); END IF;
  PERFORM inventory.require(p_actor, p_email, inventory.doc_action(d.doc_type, 'submit'), inventory.doc_wh(d, 'submit'));
  IF d.status = 'submitted' THEN RETURN jsonb_build_object('id', d.id, 'status', d.status, 'replayed', true); END IF;
  -- v153: a replay after a self-approval returns the same answer
  IF d.status = 'approved' AND EXISTS (SELECT 1 FROM inventory.approval a WHERE a.document_id = d.id AND a.self_approved) THEN
    RETURN jsonb_build_object('id', d.id, 'status', 'approved', 'replayed', true, 'self_approved', true);
  END IF;
  IF d.status <> 'draft' THEN PERFORM inventory.fail('not_draft', 'Only a draft can be submitted.'); END IF;
  IF NOT EXISTS (SELECT 1 FROM inventory.document_line l WHERE l.document_id = d.id) THEN PERFORM inventory.fail('no_lines', 'Add at least one line.'); END IF;
  IF d.doc_type = 'GIN' AND nullif(btrim(coalesce(d.recipient_name, '')), '') IS NULL THEN
    PERFORM inventory.fail('recipient_required', 'An issue to a customer or other party needs the recipient''s name (it appears on the delivery note).');
  END IF;
  v_master := inventory.is_master(p_email);
  PERFORM inventory.set_actor(p_actor, p_email, CASE WHEN v_master THEN 'submit and self-approve (Master Admin): ' || d.doc_no ELSE 'submit' END);
  UPDATE inventory.document SET status = 'submitted', submitted_by = p_actor, submitted_at = now() WHERE id = d.id;
  IF v_master THEN
    IF NOT EXISTS (SELECT 1 FROM inventory.document_line l WHERE l.document_id = d.id AND l.qty_requested > 0) THEN
      PERFORM inventory.fail('nothing_approved', 'Approve at least one line: every line has a zero quantity.');
    END IF;
    PERFORM set_config('inventory.self_approve', 'on', true);
    INSERT INTO inventory.approval (document_id, decision, decided_by, decided_via, comment, self_approved)
    VALUES (d.id, 'approved', p_actor, 'person', 'Self-approved by the Master Admin on submission', true);
    PERFORM set_config('inventory.self_approve', '', true);
    UPDATE inventory.document_line SET qty_approved = qty_requested WHERE document_id = d.id;
    UPDATE inventory.document SET status = 'approved' WHERE id = d.id;
    RETURN jsonb_build_object('id', d.id, 'status', 'approved', 'replayed', false, 'self_approved', true);
  END IF;
  RETURN jsonb_build_object('id', d.id, 'status', 'submitted', 'replayed', false);
END $$;

-- ---- 6. decide: only the Master Admin ------------------------------------------------------------
-- identical to v149 except that the Master Admin check replaces the per-warehouse permission check
CREATE OR REPLACE FUNCTION inventory.api_doc_decide(p_actor uuid, p_email text, p_doc_id uuid, p_decision text, p_comment text, p_approved jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE d inventory.document; l inventory.document_line; v_q numeric; v_any boolean := false;
BEGIN
  IF p_actor IS NULL THEN PERFORM inventory.fail('not_signed_in', 'Sign in to continue.'); END IF;
  PERFORM inventory.require_module(true);
  IF NOT inventory.is_master(p_email) THEN   -- v153: the role is decided here, from the verified session, never from a rule or an override
    PERFORM inventory.fail('master_only', 'Only the Master Admin can approve or reject a document.');
  END IF;
  IF p_decision IS NULL OR p_decision NOT IN ('approved', 'rejected') THEN PERFORM inventory.fail('bad_decision', 'Choose approve or reject.'); END IF;
  SELECT * INTO d FROM inventory.document WHERE id = p_doc_id AND source_type = 'manual' AND doc_type IN ('GRN','GIN','SR','ST') FOR UPDATE;
  IF NOT FOUND THEN PERFORM inventory.fail('not_found', 'No such document.'); END IF;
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

-- ---- 6b. posting accepts the Master Admin's self-approval ----------------------------------------
-- identical to v150 except for the marked condition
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
                      AND ((a.decided_by <> d.created_by AND a.decided_by IS DISTINCT FROM d.submitted_by)
                           OR (a.self_approved AND d.reverses_id IS NULL))) THEN   -- v153: a Master Admin's own approval at submission counts (the guard allows it only for plain manual documents)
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

-- helper for the document view (the public wrapper belongs to the migration role, which cannot read inventory.approval)
CREATE OR REPLACE FUNCTION inventory.api_approval_is_self(p_doc_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT coalesce((SELECT a.self_approved FROM inventory.approval a WHERE a.document_id = p_doc_id), false)
$$;
REVOKE ALL ON FUNCTION inventory.api_approval_is_self(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION inventory.api_approval_is_self(uuid) TO postgres;

RESET ROLE;   -- the public functions belong to the migration role, as in v149

-- ---- 7. the document view tells the approval history whether the approval was a self-approval ------
-- identical to v149 plus the marked block (the signature and the grants do not change)
CREATE OR REPLACE FUNCTION public.inv_doc_get(p_doc_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE d jsonb := inventory.api_doc_get(auth.uid(), auth.jwt() ->> 'email', p_doc_id);
BEGIN
  -- v153: the approval record says whether it was a Master Admin's self-approval
  IF d -> 'approval' IS NOT NULL AND jsonb_typeof(d -> 'approval') = 'object' THEN
    d := jsonb_set(d, '{approval,self_approved}', to_jsonb(inventory.api_approval_is_self(p_doc_id)));
  END IF;
  RETURN public.inv__with_users(d, ARRAY(SELECT DISTINCT x::uuid FROM (
    SELECT d -> 'document' ->> 'created_by' AS x UNION SELECT d -> 'document' ->> 'submitted_by' UNION SELECT d -> 'document' ->> 'posted_by'
    UNION SELECT d -> 'document' ->> 'dispatched_by' UNION SELECT d -> 'approval' ->> 'decided_by'
    UNION SELECT m ->> 'posted_by' FROM jsonb_array_elements(d -> 'movements') m) q WHERE x IS NOT NULL));
END $$;

NOTIFY pgrst, 'reload schema';

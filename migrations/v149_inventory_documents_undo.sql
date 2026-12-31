-- Undo of v149_inventory_documents.sql. Leaves v145, v146 and v148 in place. Undo v150 FIRST.
--
-- SAFETY: refuses to run once any document created through the v149 workflows (keys doc:*, xfer-out:*, xfer-in:*)
-- or any Delivery Note exists. On a disposable database only, run
--   SET inventory.undo_confirm = 'DESTROY INVENTORY HISTORY';
-- first. Production: restore from the verified backup instead.
--
-- What it removes: the workflow functions and wrappers, the delivery_note table, the four document columns
-- (recipient_name, recipient_ref, dispatched_at, dispatched_by) and the permission rows transfer.approve and
-- delivery_note.view. Ledger rows are append-only and stay.

SET LOCAL ROLE inventory_owner;
DO $guard$
DECLARE v_n bigint := 0; v_conf text := coalesce(current_setting('inventory.undo_confirm', true), '');
BEGIN
  IF to_regclass('inventory.delivery_note') IS NULL THEN
    RAISE NOTICE 'v149 is not applied; nothing to undo.';
    RETURN;
  END IF;
  IF to_regclass('inventory.usage_event') IS NOT NULL THEN
    RAISE EXCEPTION 'v149 undo refused: v150 is still applied.' USING HINT = 'Undo v150 first.';
  END IF;
  SELECT (SELECT count(*) FROM inventory.delivery_note) +
         (SELECT count(*) FROM inventory.document WHERE posting_key LIKE 'doc:%' OR posting_key LIKE 'xfer-out:%' OR posting_key LIKE 'xfer-in:%') INTO v_n;
  IF v_n > 0 AND v_conf <> 'DESTROY INVENTORY HISTORY' THEN
    RAISE EXCEPTION 'v149 undo refused: % document/delivery-note row(s) exist.', v_n
      USING HINT = 'Inventory history must not be dropped. Restore from backup, or on a disposable database set inventory.undo_confirm.';
  END IF;
END
$guard$;
RESET ROLE;

-- 1. browser-facing wrappers (owner postgres)
DROP FUNCTION IF EXISTS public.inv_doc_save(text, uuid, text, jsonb, jsonb);
DROP FUNCTION IF EXISTS public.inv_doc_submit(uuid);
DROP FUNCTION IF EXISTS public.inv_doc_decide(uuid, text, text, jsonb);
DROP FUNCTION IF EXISTS public.inv_doc_cancel(uuid, text);
DROP FUNCTION IF EXISTS public.inv_doc_post(uuid, date);
DROP FUNCTION IF EXISTS public.inv_transfer_dispatch(uuid, jsonb);
DROP FUNCTION IF EXISTS public.inv_transfer_receive(uuid, text, jsonb);
DROP FUNCTION IF EXISTS public.inv_doc_list(text, text, integer, integer);
DROP FUNCTION IF EXISTS public.inv_doc_get(uuid);
DROP FUNCTION IF EXISTS public.inv_dn_list(integer);
DROP FUNCTION IF EXISTS public.inv_dn_get(uuid);
DROP FUNCTION IF EXISTS public.inv_ledger(integer, uuid, integer);
DROP FUNCTION IF EXISTS public.inv_available_serials(uuid, integer);
DROP FUNCTION IF EXISTS public.inv_pick_items();
DROP FUNCTION IF EXISTS public.inv__with_users(jsonb, uuid[]);

SET LOCAL ROLE inventory_owner;
-- 2. private functions
DROP FUNCTION IF EXISTS inventory.api_doc_save(uuid, text, text, uuid, text, jsonb, jsonb);
DROP FUNCTION IF EXISTS inventory.api_doc_submit(uuid, text, uuid);
DROP FUNCTION IF EXISTS inventory.api_doc_decide(uuid, text, uuid, text, text, jsonb);
DROP FUNCTION IF EXISTS inventory.api_doc_cancel(uuid, text, uuid, text);
DROP FUNCTION IF EXISTS inventory.api_doc_post(uuid, text, uuid, date);
DROP FUNCTION IF EXISTS inventory.api_transfer_dispatch(uuid, text, uuid, jsonb);
DROP FUNCTION IF EXISTS inventory.api_transfer_receive(uuid, text, uuid, text, jsonb);
DROP FUNCTION IF EXISTS inventory.api_doc_list(uuid, text, text, text, integer, integer);
DROP FUNCTION IF EXISTS inventory.api_doc_get(uuid, text, uuid);
DROP FUNCTION IF EXISTS inventory.api_dn_list(uuid, text, integer);
DROP FUNCTION IF EXISTS inventory.api_dn_get(uuid, text, uuid);
DROP FUNCTION IF EXISTS inventory.api_ledger(uuid, text, integer, uuid, integer);
DROP FUNCTION IF EXISTS inventory.api_available_serials(uuid, text, uuid, integer);
DROP FUNCTION IF EXISTS inventory.api_pick_items(uuid, text);
DROP FUNCTION IF EXISTS inventory.can_see_doc(uuid, text, inventory.document);
DROP FUNCTION IF EXISTS inventory.doc_phase(inventory.document);
DROP FUNCTION IF EXISTS inventory.make_delivery_note(uuid, uuid);
DROP FUNCTION IF EXISTS inventory.write_lines(inventory.document, jsonb);
DROP FUNCTION IF EXISTS inventory.check_stock_warehouse(integer, text);
DROP FUNCTION IF EXISTS inventory.doc_wh(inventory.document, text);
DROP FUNCTION IF EXISTS inventory.doc_action(text, text);

-- 3. table, columns, permission rows
DROP TABLE IF EXISTS inventory.delivery_note;
ALTER TABLE inventory.document DROP COLUMN IF EXISTS recipient_name, DROP COLUMN IF EXISTS recipient_ref,
                               DROP COLUMN IF EXISTS dispatched_at, DROP COLUMN IF EXISTS dispatched_by;
DELETE FROM inventory.permission_rule
 WHERE (action, role) IN (('transfer.approve', 'master_admin'), ('transfer.approve', 'warehouse_manager'),
                          ('delivery_note.view', 'master_admin'), ('delivery_note.view', 'warehouse_manager'));
RESET ROLE;

NOTIFY pgrst, 'reload schema';

-- Undo of v146_inventory_stock_engine.sql. Leaves v145 in place.
--
-- SAFETY: this REFUSES to run once any inventory data exists (items, serials, documents, ledger,
-- balances, approvals). The ledger is append-only on purpose: dropping it destroys the stock
-- history. If you really must throw everything away (a disposable database only), run
--   SET inventory.undo_confirm = 'DESTROY INVENTORY HISTORY';
-- in the same session first. Production: restore from the verified backup instead.

-- the checks read the inventory tables, which only inventory_owner may read
SET LOCAL ROLE inventory_owner;
DO $guard$
DECLARE v_n bigint := 0; v_t text; v_conf text := coalesce(current_setting('inventory.undo_confirm', true), '');
BEGIN
  IF to_regclass('inventory.ledger') IS NULL THEN
    RAISE NOTICE 'v146 is not applied; nothing to undo.';
    RETURN;
  END IF;
  FOREACH v_t IN ARRAY ARRAY['item', 'serial_unit', 'document', 'document_line', 'approval', 'ledger', 'balance', 'doc_sequence'] LOOP
    EXECUTE format('SELECT count(*) FROM inventory.%I', v_t) INTO v_n;
    IF v_n > 0 AND v_conf <> 'DESTROY INVENTORY HISTORY' THEN
      RAISE EXCEPTION 'v146 undo refused: inventory.% holds % row(s).', v_t, v_n
        USING HINT = 'Inventory history must not be dropped. Restore from backup, or on a disposable database set inventory.undo_confirm.';
    END IF;
  END LOOP;
END
$guard$;
RESET ROLE;

DROP FUNCTION IF EXISTS public.inv_save_item(uuid, text, text, text, text, text, boolean, text);
DROP FUNCTION IF EXISTS public.inv_set_item_active(uuid, boolean, text);
DROP FUNCTION IF EXISTS public.inv_set_warehouse_structure(integer, text, integer, boolean, boolean, text, text);
DROP FUNCTION IF EXISTS public.inv_stock(integer);
DROP TRIGGER IF EXISTS inv_warehouse_stock_guard ON public.warehouses;

DO $drop$
BEGIN
  IF to_regclass('inventory.ledger') IS NULL THEN RETURN; END IF;
  SET LOCAL ROLE inventory_owner;
  DROP TABLE IF EXISTS inventory.ledger, inventory.balance, inventory.approval, inventory.document_line, inventory.document,
                       inventory.serial_unit, inventory.item, inventory.doc_sequence CASCADE;
  DROP FUNCTION IF EXISTS inventory.api_save_item(uuid, text, uuid, text, text, text, text, text, boolean, text);
  DROP FUNCTION IF EXISTS inventory.api_set_item_active(uuid, text, uuid, boolean, text);
  DROP FUNCTION IF EXISTS inventory.api_set_warehouse_structure(uuid, text, integer, text, integer, boolean, boolean, text, text);
  DROP FUNCTION IF EXISTS inventory.api_stock(uuid, text, integer);
  DROP FUNCTION IF EXISTS inventory.warehouse_stock_guard();
  DROP FUNCTION IF EXISTS inventory.ledger_differences();
  DROP FUNCTION IF EXISTS inventory.post_document(uuid, uuid, date, jsonb);
  DROP FUNCTION IF EXISTS inventory.post_entries(uuid, jsonb, uuid, date);
  DROP FUNCTION IF EXISTS inventory.serial_step(uuid, text, uuid, text, uuid, integer, numeric, bigint);
  DROP FUNCTION IF EXISTS inventory.find_or_create_document(text, text, text, uuid, integer, integer, text, text, uuid, text, uuid, text, text, text);
  DROP FUNCTION IF EXISTS inventory.next_doc_no(text);
  DROP FUNCTION IF EXISTS inventory.engine_only();
  DROP FUNCTION IF EXISTS inventory.assert_owner();
  DROP FUNCTION IF EXISTS inventory.serial_guard();
  DROP FUNCTION IF EXISTS inventory.approval_guard();
  DROP FUNCTION IF EXISTS inventory.document_guard();
  DROP FUNCTION IF EXISTS inventory.line_guard();
  DROP FUNCTION IF EXISTS inventory.item_guard();
  RESET ROLE;
END
$drop$;

NOTIFY pgrst, 'reload schema';

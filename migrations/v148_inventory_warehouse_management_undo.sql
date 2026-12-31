-- Undo of v148_inventory_warehouse_management.sql. Leaves v145 and v146 in place.
--
-- SAFETY: refuses to run once any inventory data exists (items, serials, documents, ledger, balances,
-- approvals), because the ledger is append-only on purpose and v148's item.stock_enabled column and
-- the permission rows belong to that history. On a disposable database only, run
--   SET inventory.undo_confirm = 'DESTROY INVENTORY HISTORY';
-- first. Production: restore from the verified backup instead.
--
-- What it restores: the v145 definitions of inventory.warehouse_guard() and inventory.api_my_access()
-- (copied from v145 unchanged). What it removes: every object v148 added.
-- Warehouse rows, the assignment/role history tables and the audit log are NOT touched.

SET LOCAL ROLE inventory_owner;
DO $guard$
DECLARE v_n bigint := 0; v_t text; v_conf text := coalesce(current_setting('inventory.undo_confirm', true), '');
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'inventory' AND table_name = 'item' AND column_name = 'stock_enabled') THEN
    RAISE NOTICE 'v148 is not applied; nothing to undo.';
    RETURN;
  END IF;
  FOREACH v_t IN ARRAY ARRAY['item', 'serial_unit', 'document', 'document_line', 'approval', 'ledger', 'balance'] LOOP
    EXECUTE format('SELECT count(*) FROM inventory.%I', v_t) INTO v_n;
    IF v_n > 0 AND v_conf <> 'DESTROY INVENTORY HISTORY' THEN
      RAISE EXCEPTION 'v148 undo refused: inventory.% holds % row(s).', v_t, v_n
        USING HINT = 'Inventory history must not be dropped. Restore from backup, or on a disposable database set inventory.undo_confirm.';
    END IF;
  END LOOP;
END
$guard$;
RESET ROLE;

-- 1. browser-facing wrappers (owner postgres)
DROP FUNCTION IF EXISTS public.inv_list_warehouses();
DROP FUNCTION IF EXISTS public.inv_warehouse_detail(integer);
DROP FUNCTION IF EXISTS public.inv_create_warehouse(text, text, integer, text, boolean, text);
DROP FUNCTION IF EXISTS public.inv_edit_warehouse(integer, text, text, integer, text, text);
DROP FUNCTION IF EXISTS public.inv_set_warehouse_active(integer, boolean, text);
DROP FUNCTION IF EXISTS public.inv_set_warehouse_stock(integer, boolean, text);
DROP FUNCTION IF EXISTS public.inv_list_assignments();
DROP FUNCTION IF EXISTS public.inv_list_candidates();
DROP FUNCTION IF EXISTS public.inv_list_permission_rules();
DROP FUNCTION IF EXISTS public.inv_set_permission_rule(text, text, text, text);
DROP FUNCTION IF EXISTS public.inv_list_items();
DROP FUNCTION IF EXISTS public.inv_unmapped_products();
DROP FUNCTION IF EXISTS public.inv_update_item(uuid, text, text, text, text, boolean, text);
DROP FUNCTION IF EXISTS public.inv_get_settings();
DROP FUNCTION IF EXISTS public.inv_audit_log(integer, text);
DROP FUNCTION IF EXISTS public.inv__user_names(uuid[]);

-- 2. private functions, trigger, permission rows, column, restored v145 definitions
SET LOCAL ROLE inventory_owner;
DROP FUNCTION IF EXISTS inventory.api_authorize(uuid, text, text, integer);
DROP FUNCTION IF EXISTS inventory.api_list_warehouses(uuid, text);
DROP FUNCTION IF EXISTS inventory.api_warehouse_detail(uuid, text, integer);
DROP FUNCTION IF EXISTS inventory.api_create_warehouse(uuid, text, text, text, integer, text, boolean, text);
DROP FUNCTION IF EXISTS inventory.api_edit_warehouse(uuid, text, integer, text, text, integer, text, text);
DROP FUNCTION IF EXISTS inventory.api_set_warehouse_active(uuid, text, integer, boolean, text);
DROP FUNCTION IF EXISTS inventory.api_set_warehouse_stock(uuid, text, integer, boolean, text);
DROP FUNCTION IF EXISTS inventory.api_list_assignments(uuid, text);
DROP FUNCTION IF EXISTS inventory.api_list_permission_rules(uuid, text);
DROP FUNCTION IF EXISTS inventory.api_set_permission_rule(uuid, text, text, text, text, text);
DROP FUNCTION IF EXISTS inventory.api_list_items(uuid, text);
DROP FUNCTION IF EXISTS inventory.api_unmapped_products(uuid, text);
DROP FUNCTION IF EXISTS inventory.api_update_item(uuid, text, uuid, text, text, text, text, boolean, text);
DROP FUNCTION IF EXISTS inventory.api_get_settings(uuid, text);
DROP FUNCTION IF EXISTS inventory.api_audit_log(uuid, text, integer, text);
DROP FUNCTION IF EXISTS inventory.warehouse_json(integer);
DROP FUNCTION IF EXISTS inventory.has_any(uuid, text, text);

DROP TRIGGER IF EXISTS ledger_item_guard ON inventory.ledger;
DROP FUNCTION IF EXISTS inventory.ledger_item_guard();
DROP FUNCTION IF EXISTS inventory.item_has_history(uuid);
ALTER TABLE inventory.item DROP COLUMN IF EXISTS stock_enabled;

DELETE FROM inventory.permission_rule
 WHERE (action, role) IN (('warehouse.view', 'master_admin'), ('warehouse.view', 'warehouse_manager'),
                          ('audit.view', 'master_admin'), ('audit.view', 'warehouse_manager'),
                          ('permission.manage', 'master_admin'), ('permission.manage', 'warehouse_manager'));

-- v145 definitions, restored unchanged
CREATE OR REPLACE FUNCTION inventory.warehouse_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_parent record; v_cur integer; v_hops integer := 0;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.kind IS NOT NULL OR OLD.stock_enabled OR OLD.parent_id IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', HINT = 'warehouse_protected',
        MESSAGE = format('Warehouse "%s" is part of the inventory structure and cannot be deleted. Deactivate it instead.', OLD.name);
    END IF;
    RETURN OLD;
  END IF;

  IF current_user <> 'inventory_owner' THEN
    IF TG_OP = 'INSERT' AND (NEW.kind IS NOT NULL OR NEW.parent_id IS NOT NULL OR NEW.stock_enabled
                             OR NEW.is_active IS DISTINCT FROM true OR NEW.code IS NOT NULL) THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', HINT = 'warehouse_structure_protected',
        MESSAGE = 'Warehouse structure (kind, parent, active, stock, code) is set through the inventory administration only.';
    ELSIF TG_OP = 'UPDATE' AND (NEW.kind, NEW.parent_id, NEW.stock_enabled, NEW.is_active, NEW.code)
                              IS DISTINCT FROM (OLD.kind, OLD.parent_id, OLD.stock_enabled, OLD.is_active, OLD.code) THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', HINT = 'warehouse_structure_protected',
        MESSAGE = 'Warehouse structure (kind, parent, active, stock, code) is set through the inventory administration only.';
    END IF;
  END IF;

  IF NEW.parent_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.parent_id IS DISTINCT FROM OLD.parent_id) THEN
    SELECT w.kind, w.is_active INTO v_parent FROM public.warehouses w WHERE w.id = NEW.parent_id;
    IF NOT FOUND OR v_parent.kind IS NULL OR v_parent.kind NOT IN ('main', 'sub') OR NOT v_parent.is_active THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', HINT = 'bad_parent',
        MESSAGE = 'A parent must be an active, classified Main or Sub warehouse (a Van cannot contain other warehouses).';
    END IF;
    v_cur := NEW.parent_id;                       -- walk up: no loops
    WHILE v_cur IS NOT NULL AND v_hops < 50 LOOP
      IF TG_OP = 'UPDATE' AND v_cur = NEW.id THEN
        RAISE EXCEPTION USING ERRCODE = 'P0001', HINT = 'bad_parent', MESSAGE = 'This parent would create a loop.';
      END IF;
      SELECT w.parent_id INTO v_cur FROM public.warehouses w WHERE w.id = v_cur;
      v_hops := v_hops + 1;
    END LOOP;
  END IF;
  IF TG_OP = 'UPDATE' THEN NEW.updated_at := now(); END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION inventory.api_my_access(p_actor uuid, p_email text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_role text := inventory.effective_role(p_actor, p_email);
BEGIN
  IF p_actor IS NULL THEN PERFORM inventory.fail('not_signed_in', 'Sign in to continue.'); END IF;
  RETURN jsonb_build_object(
    'module_state', inventory.module_state(),
    'role', v_role,
    'warehouses', CASE WHEN v_role IS NULL THEN '[]'::jsonb ELSE coalesce((
        SELECT jsonb_agg(jsonb_build_object('id', w.id, 'name', w.name, 'kind', w.kind) ORDER BY w.name)
          FROM public.warehouses w
         WHERE v_role = 'master_admin'
            OR EXISTS (SELECT 1 FROM inventory.warehouse_assignment a
                        WHERE a.user_id = p_actor AND a.warehouse_id = w.id AND a.ended_at IS NULL)), '[]'::jsonb) END);
END $$;

RESET ROLE;

-- 3. extra rights on public.warehouses
DROP POLICY IF EXISTS inv_owner_insert ON public.warehouses;
REVOKE INSERT (name, code, kind, parent_id, is_active, stock_enabled) ON public.warehouses FROM inventory_owner;
REVOKE UPDATE (name) ON public.warehouses FROM inventory_owner;
DO $seq$
BEGIN EXECUTE format('REVOKE USAGE ON SEQUENCE %s FROM inventory_owner', pg_get_serial_sequence('public.warehouses', 'id')); END
$seq$;

NOTIFY pgrst, 'reload schema';

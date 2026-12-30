-- Undo of v145_inventory_foundation.sql. Apply v146_inventory_stock_engine_undo.sql FIRST.
--
-- SAFETY: refuses to run while v146 is applied, and refuses once the module has been used
-- (role assignments, warehouse assignments, any classified/stock-enabled/parented/deactivated
-- warehouse). The audit log is also kept as evidence: if it holds rows beyond the initial
-- setup, undo refuses. On a disposable database only:
--   SET inventory.undo_confirm = 'DESTROY INVENTORY HISTORY';
-- Production: restore from the verified backup instead.
--
-- The no-login role inventory_owner is left in place on purpose (roles are cluster-wide and a
-- re-apply of v145 reuses it). It owns nothing after this script and has no privileges.

-- the checks read the inventory tables, which only inventory_owner may read
SET LOCAL ROLE inventory_owner;
DO $guard$
DECLARE v_conf text := coalesce(current_setting('inventory.undo_confirm', true), ''); v_n bigint;
BEGIN
  IF to_regnamespace('inventory') IS NULL THEN RAISE NOTICE 'v145 is not applied; nothing to undo.'; RETURN; END IF;
  IF to_regclass('inventory.ledger') IS NOT NULL THEN
    RAISE EXCEPTION 'v145 undo refused: v146 is still applied. Run v146_inventory_stock_engine_undo.sql first.';
  END IF;
  IF v_conf <> 'DESTROY INVENTORY HISTORY' THEN
    SELECT count(*) INTO v_n FROM inventory.role_assignment;
    IF v_n > 0 THEN RAISE EXCEPTION 'v145 undo refused: % role assignment(s) exist.', v_n; END IF;
    SELECT count(*) INTO v_n FROM inventory.warehouse_assignment;
    IF v_n > 0 THEN RAISE EXCEPTION 'v145 undo refused: % warehouse assignment(s) exist.', v_n; END IF;
    SELECT count(*) INTO v_n FROM public.warehouses
     WHERE kind IS NOT NULL OR parent_id IS NOT NULL OR code IS NOT NULL OR stock_enabled OR NOT is_active;
    IF v_n > 0 THEN RAISE EXCEPTION 'v145 undo refused: % warehouse(s) were classified, enabled or deactivated.', v_n; END IF;
    SELECT count(*) INTO v_n FROM inventory.audit_log WHERE table_name <> 'setting' AND table_name <> 'permission_rule';
    IF v_n > 0 THEN RAISE EXCEPTION 'v145 undo refused: the audit log holds % inventory row(s).', v_n; END IF;
    SELECT count(*) INTO v_n FROM inventory.setting WHERE state <> 'off' OR install_auto_gin;
    IF v_n > 0 THEN RAISE EXCEPTION 'v145 undo refused: switch the module off first.'; END IF;
  END IF;
END
$guard$;
RESET ROLE;

DROP FUNCTION IF EXISTS public.inv_my_access();
DROP FUNCTION IF EXISTS public.inv_set_state(text, boolean, text);
DROP FUNCTION IF EXISTS public.inv_assign_role(uuid, text, text);
DROP FUNCTION IF EXISTS public.inv_end_role(uuid, text, text);
DROP FUNCTION IF EXISTS public.inv_assign_warehouse(uuid, integer, text);
DROP FUNCTION IF EXISTS public.inv_end_warehouse_assignment(uuid, integer, text);
DROP TRIGGER IF EXISTS inv_warehouse_guard ON public.warehouses;
DROP TRIGGER IF EXISTS inv_audit ON public.warehouses;

DROP POLICY IF EXISTS inv_owner_read  ON public.warehouses;
DROP POLICY IF EXISTS inv_owner_write ON public.warehouses;
DROP POLICY IF EXISTS inv_owner_read  ON public.product_models;
DROP POLICY IF EXISTS inv_owner_read  ON public.owner_emails;
DROP POLICY IF EXISTS inv_owner_read  ON public.admin_emails;

-- additive columns, constraints and indexes on warehouses (the original id/name/created_at are untouched)
DROP INDEX IF EXISTS public.warehouses_one_active_main;
DROP INDEX IF EXISTS public.warehouses_code_key;
ALTER TABLE public.warehouses DROP CONSTRAINT IF EXISTS warehouses_main_no_parent;
ALTER TABLE public.warehouses DROP CONSTRAINT IF EXISTS warehouses_not_own_parent;
ALTER TABLE public.warehouses DROP CONSTRAINT IF EXISTS warehouses_stock_needs_kind;
ALTER TABLE public.warehouses DROP CONSTRAINT IF EXISTS warehouses_kind_chk;
ALTER TABLE public.warehouses DROP COLUMN IF EXISTS parent_id, DROP COLUMN IF EXISTS kind, DROP COLUMN IF EXISTS code,
                              DROP COLUMN IF EXISTS is_active, DROP COLUMN IF EXISTS stock_enabled, DROP COLUMN IF EXISTS updated_at;

SET LOCAL ROLE inventory_owner;           -- the schema belongs to inventory_owner
DROP SCHEMA IF EXISTS inventory CASCADE;
RESET ROLE;

REVOKE ALL ON public.warehouses, public.product_models, public.owner_emails, public.admin_emails FROM inventory_owner;
REVOKE EXECUTE ON FUNCTION public.is_staff() FROM inventory_owner;
REVOKE USAGE ON SCHEMA public FROM inventory_owner;

NOTIFY pgrst, 'reload schema';

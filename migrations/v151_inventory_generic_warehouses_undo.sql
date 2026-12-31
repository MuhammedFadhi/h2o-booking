-- Undo of v151_inventory_generic_warehouses.sql. Leaves v145-v150 in place.
--
-- SAFETY: refuses to run while any transfer connection or per-user permission override exists, because those
-- rows are audited configuration history. On a disposable database only, run
--   SET inventory.undo_confirm = 'DESTROY INVENTORY HISTORY';
-- first. Production: restore from the verified backup instead.
--
-- Restores the v145 / v146 / v148 definitions of can(), has_any(), warehouse_guard() and the warehouse API
-- (copied unchanged). The CHECK constraint "stock needs a kind" and "a Main has no parent" are re-added NOT VALID
-- (they apply to new and changed rows only; existing rows are never rewritten or classified). The "one active Main"
-- unique index is re-created only if it is still satisfiable. Warehouse rows are NOT touched.

SET LOCAL ROLE inventory_owner;
DO $guard$
DECLARE v_n bigint := 0; v_t text; v_conf text := coalesce(current_setting('inventory.undo_confirm', true), '');
BEGIN
  IF to_regclass('inventory.warehouse_route') IS NULL THEN
    RAISE NOTICE 'v151 is not applied; nothing to undo.';
    RETURN;
  END IF;
  FOREACH v_t IN ARRAY ARRAY['warehouse_route', 'user_permission'] LOOP
    EXECUTE format('SELECT count(*) FROM inventory.%I', v_t) INTO v_n;
    IF v_n > 0 AND v_conf <> 'DESTROY INVENTORY HISTORY' THEN
      RAISE EXCEPTION 'v151 undo refused: inventory.% holds % row(s).', v_t, v_n
        USING HINT = 'Configuration history must not be dropped. Restore from backup, or on a disposable database set inventory.undo_confirm.';
    END IF;
  END LOOP;
END
$guard$;
RESET ROLE;

DROP FUNCTION IF EXISTS public.inv_list_routes();
DROP FUNCTION IF EXISTS public.inv_set_route(integer, integer, boolean, text);
DROP FUNCTION IF EXISTS public.inv_list_user_permissions();
DROP FUNCTION IF EXISTS public.inv_set_user_permission(uuid, integer, text, text, text);

SET LOCAL ROLE inventory_owner;
DROP TRIGGER IF EXISTS route_guard ON inventory.document;
DROP FUNCTION IF EXISTS inventory.doc_route_guard();
DROP FUNCTION IF EXISTS inventory.route_enabled(integer, integer);
DROP FUNCTION IF EXISTS inventory.api_list_routes(uuid, text);
DROP FUNCTION IF EXISTS inventory.api_set_route(uuid, text, integer, integer, boolean, text);
DROP FUNCTION IF EXISTS inventory.api_list_user_permissions(uuid, text);
DROP FUNCTION IF EXISTS inventory.api_set_user_permission(uuid, text, uuid, integer, text, text, text);

-- can() and has_any() BEFORE their tables go (they reference user_permission)
CREATE OR REPLACE FUNCTION inventory.can(p_actor uuid, p_email text, p_action text, p_warehouse_id integer DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql STABLE SET search_path = '' AS $$
DECLARE v_role text := inventory.effective_role(p_actor, p_email); v_scope text;
BEGIN
  IF v_role IS NULL THEN RETURN false; END IF;
  SELECT r.scope INTO v_scope FROM inventory.permission_rule r WHERE r.action = p_action AND r.role = v_role;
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
$$;

DROP TABLE IF EXISTS inventory.user_permission;
DROP TABLE IF EXISTS inventory.warehouse_route;
DELETE FROM inventory.permission_rule WHERE action = 'route.manage' AND role IN ('master_admin', 'warehouse_manager');

-- warehouse API as of v146 / v148 and warehouse_guard as of v148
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

  IF TG_OP = 'UPDATE' THEN
    -- a warehouse that still contains active child warehouses must stay an active Main or Sub
    IF ((OLD.is_active AND NOT NEW.is_active) OR NEW.kind IS NULL OR NEW.kind NOT IN ('main', 'sub'))
       AND EXISTS (SELECT 1 FROM public.warehouses c WHERE c.parent_id = OLD.id AND c.is_active) THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', HINT = 'has_children',
        MESSAGE = format('Warehouse "%s" still contains active child warehouses. Move or deactivate them first.', OLD.name);
    END IF;
    NEW.updated_at := now();
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION inventory.api_create_warehouse(p_actor uuid, p_email text, p_name text, p_kind text, p_parent_id integer,
  p_code text, p_stock_enabled boolean, p_reason text) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_name text := btrim(coalesce(p_name, '')); v_code text := nullif(btrim(coalesce(p_code, '')), ''); v_id integer;
BEGIN
  PERFORM inventory.require(p_actor, p_email, 'warehouse.manage');
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN PERFORM inventory.fail('reason_required', 'Give a reason.'); END IF;
  IF v_name = '' OR length(v_name) > 60 THEN PERFORM inventory.fail('bad_name', 'The warehouse name must be 1 to 60 characters.'); END IF;
  IF p_kind IS NOT NULL AND p_kind NOT IN ('main', 'sub', 'van') THEN PERFORM inventory.fail('bad_kind', 'Kind must be main, sub or van.'); END IF;
  IF coalesce(p_stock_enabled, false) AND p_kind IS NULL THEN PERFORM inventory.fail('kind_required', 'Classify the warehouse before enabling stock.'); END IF;
  IF p_kind = 'main' AND EXISTS (SELECT 1 FROM public.warehouses w WHERE w.kind = 'main' AND w.is_active) THEN
    PERFORM inventory.fail('main_exists', 'There is already an active Main warehouse.');
  END IF;
  IF EXISTS (SELECT 1 FROM public.warehouses w WHERE lower(w.name) = lower(v_name)) THEN PERFORM inventory.fail('duplicate', 'A warehouse with that name already exists.'); END IF;
  PERFORM inventory.set_actor(p_actor, p_email, p_reason);
  INSERT INTO public.warehouses (name, code, kind, parent_id, is_active, stock_enabled)
  VALUES (v_name, v_code, p_kind, p_parent_id, true, coalesce(p_stock_enabled, false)) RETURNING id INTO v_id;
  RETURN v_id;
EXCEPTION
  WHEN unique_violation THEN PERFORM inventory.fail('duplicate', 'That name or code is already used by another warehouse.'); RETURN NULL;
  WHEN check_violation THEN PERFORM inventory.fail('invalid', 'That combination of kind, parent and stock is not allowed.', jsonb_build_object('constraint', 'check')); RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION inventory.api_edit_warehouse(p_actor uuid, p_email text, p_id integer, p_name text, p_kind text, p_parent_id integer,
  p_code text, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_name text := btrim(coalesce(p_name, '')); v_code text := nullif(btrim(coalesce(p_code, '')), '');
BEGIN
  PERFORM inventory.require(p_actor, p_email, 'warehouse.manage');
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN PERFORM inventory.fail('reason_required', 'Give a reason.'); END IF;
  IF v_name = '' OR length(v_name) > 60 THEN PERFORM inventory.fail('bad_name', 'The warehouse name must be 1 to 60 characters.'); END IF;
  IF p_kind IS NOT NULL AND p_kind NOT IN ('main', 'sub', 'van') THEN PERFORM inventory.fail('bad_kind', 'Kind must be main, sub or van.'); END IF;
  IF NOT EXISTS (SELECT 1 FROM public.warehouses w WHERE w.id = p_id) THEN PERFORM inventory.fail('not_found', 'No such warehouse.'); END IF;
  IF p_kind = 'main' AND EXISTS (SELECT 1 FROM public.warehouses w WHERE w.kind = 'main' AND w.is_active AND w.id <> p_id) THEN
    PERFORM inventory.fail('main_exists', 'There is already an active Main warehouse.');
  END IF;
  IF EXISTS (SELECT 1 FROM public.warehouses w WHERE lower(w.name) = lower(v_name) AND w.id <> p_id) THEN PERFORM inventory.fail('duplicate', 'A warehouse with that name already exists.'); END IF;
  PERFORM inventory.set_actor(p_actor, p_email, p_reason);
  UPDATE public.warehouses SET name = v_name, kind = p_kind, parent_id = p_parent_id, code = v_code WHERE id = p_id;
EXCEPTION
  WHEN unique_violation THEN PERFORM inventory.fail('duplicate', 'That name or code is already used by another warehouse.');
  WHEN check_violation THEN PERFORM inventory.fail('invalid', 'That combination of kind, parent and stock is not allowed (a stock-enabled warehouse must be classified and active; a Main has no parent; a warehouse cannot be its own parent).');
END $$;

CREATE OR REPLACE FUNCTION inventory.api_set_warehouse_active(p_actor uuid, p_email text, p_id integer, p_active boolean, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM inventory.require(p_actor, p_email, 'warehouse.manage');
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN PERFORM inventory.fail('reason_required', 'Give a reason.'); END IF;
  IF p_active IS NULL THEN PERFORM inventory.fail('bad_value', 'Choose active or inactive.'); END IF;
  IF NOT EXISTS (SELECT 1 FROM public.warehouses w WHERE w.id = p_id) THEN PERFORM inventory.fail('not_found', 'No such warehouse.'); END IF;
  PERFORM inventory.set_actor(p_actor, p_email, p_reason);
  -- deactivating also switches stock handling off (a stock-enabled warehouse must be active)
  UPDATE public.warehouses SET is_active = p_active, stock_enabled = CASE WHEN p_active THEN stock_enabled ELSE false END WHERE id = p_id;
EXCEPTION
  WHEN unique_violation THEN PERFORM inventory.fail('main_exists', 'There is already an active Main warehouse.');
END $$;

CREATE OR REPLACE FUNCTION inventory.api_set_warehouse_stock(p_actor uuid, p_email text, p_id integer, p_enabled boolean, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_w public.warehouses;
BEGIN
  PERFORM inventory.require(p_actor, p_email, 'warehouse.manage');
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN PERFORM inventory.fail('reason_required', 'Give a reason.'); END IF;
  IF p_enabled IS NULL THEN PERFORM inventory.fail('bad_value', 'Choose enabled or disabled.'); END IF;
  SELECT * INTO v_w FROM public.warehouses w WHERE w.id = p_id;
  IF NOT FOUND THEN PERFORM inventory.fail('not_found', 'No such warehouse.'); END IF;
  IF p_enabled AND v_w.kind IS NULL THEN PERFORM inventory.fail('kind_required', 'Classify the warehouse (Main, Sub or Van) before enabling stock.'); END IF;
  IF p_enabled AND NOT v_w.is_active THEN PERFORM inventory.fail('inactive', 'Activate the warehouse before enabling stock.'); END IF;
  PERFORM inventory.set_actor(p_actor, p_email, p_reason);
  UPDATE public.warehouses SET stock_enabled = p_enabled WHERE id = p_id;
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

GRANT EXECUTE ON FUNCTION inventory.warehouse_guard() TO postgres;
RESET ROLE;

-- public.warehouses constraints as of v145 (NOT VALID: existing rows are never rewritten)
ALTER TABLE public.warehouses DROP CONSTRAINT IF EXISTS warehouses_stock_needs_active;
ALTER TABLE public.warehouses DROP CONSTRAINT IF EXISTS warehouses_stock_needs_kind;
ALTER TABLE public.warehouses ADD CONSTRAINT warehouses_stock_needs_kind CHECK (NOT stock_enabled OR (kind IS NOT NULL AND is_active)) NOT VALID;
ALTER TABLE public.warehouses DROP CONSTRAINT IF EXISTS warehouses_main_no_parent;
ALTER TABLE public.warehouses ADD CONSTRAINT warehouses_main_no_parent CHECK (kind IS DISTINCT FROM 'main' OR parent_id IS NULL) NOT VALID;
DO $idx$
BEGIN
  CREATE UNIQUE INDEX IF NOT EXISTS warehouses_one_active_main ON public.warehouses ((true)) WHERE kind = 'main' AND is_active;
EXCEPTION WHEN unique_violation THEN
  RAISE NOTICE 'warehouses_one_active_main NOT restored: more than one active Main warehouse exists.';
END
$idx$;

NOTIFY pgrst, 'reload schema';

-- v151: generic Warehouse Master, configurable transfer connections, per-user / per-warehouse / per-action permissions.
-- Requires v145, v146, v148, v149, v150. Undo: v151_inventory_generic_warehouses_undo.sql.
--
-- MANAGEMENT DIRECTION IMPLEMENTED HERE
--   * ONE generic Warehouse Master. Main / Sub / Van classification and a warehouse hierarchy are NO LONGER
--     required or enforced:
--       - stock handling can be enabled for any active warehouse (no "kind" needed);
--       - the "only one Main" rule, the parent rules and the loop / active-children rules are removed;
--       - public.warehouses.kind / parent_id stay as dormant legacy columns. Nothing writes them any more and
--         NOTHING here classifies, edits or deletes an existing warehouse row.
--   * Warehouse-to-warehouse transfer CONNECTIONS (inventory.warehouse_route): a Stock Request / Stock Transfer
--     can only run along a connection the Master Admin has enabled (from sender to receiver). None exist by
--     default. Enforced by a trigger on inventory.document, so no code path can bypass it.
--   * Per-user, per-warehouse, per-action permission overrides (inventory.user_permission): the Master Admin can
--     deny, or additionally allow, ONE action for ONE user at ONE warehouse. They only refine the role defaults:
--       - a deny always wins;
--       - an allow works only for a CONFIGURABLE action, only for an active Warehouse Manager, and only at a
--         warehouse that user is currently assigned to;
--       - nothing here can weaken second-person approval (approval_guard is untouched) and fixed rules stay fixed.
--   * Deactivating a warehouse is refused while it holds stock (incl. in-transit units) or has open documents.
--
-- No stock movement, no document logic and no booking / PIR change is made here.

-- =============================================================================
-- 0. Prerequisites
-- =============================================================================
DO $pre$
DECLARE v_missing text[] := ARRAY[]::text[]; x text;
BEGIN
  FOREACH x IN ARRAY ARRAY['inventory.document', 'inventory.balance', 'inventory.serial_unit', 'inventory.warehouse_assignment',
                           'inventory.permission_rule', 'inventory.audit_log', 'inventory.reconciliation'] LOOP
    IF to_regclass(x) IS NULL THEN v_missing := v_missing || ('table ' || x); END IF;
  END LOOP;
  FOREACH x IN ARRAY ARRAY['inventory.api_doc_save(uuid,text,text,uuid,text,jsonb,jsonb)', 'inventory.api_transfer_dispatch(uuid,text,uuid,jsonb)',
                           'inventory.api_create_warehouse(uuid,text,text,text,integer,text,boolean,text)', 'inventory.can(uuid,text,text,integer)',
                           'inventory.install_enabled()'] LOOP
    IF to_regprocedure(x) IS NULL THEN v_missing := v_missing || ('function ' || x); END IF;
  END LOOP;
  IF array_length(v_missing, 1) > 0 THEN
    RAISE EXCEPTION 'v151 prerequisites missing: %', array_to_string(v_missing, '; ')
      USING HINT = 'Apply v145, v146, v148, v149 and v150 first. Nothing was changed.';
  END IF;
END
$pre$;

-- =============================================================================
-- 1. public.warehouses: classification no longer required
-- =============================================================================
ALTER TABLE public.warehouses DROP CONSTRAINT IF EXISTS warehouses_stock_needs_kind;
DO $c$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'warehouses_stock_needs_active' AND conrelid = 'public.warehouses'::regclass) THEN
    ALTER TABLE public.warehouses ADD CONSTRAINT warehouses_stock_needs_active CHECK (NOT stock_enabled OR is_active);
  END IF;
END
$c$;
ALTER TABLE public.warehouses DROP CONSTRAINT IF EXISTS warehouses_main_no_parent;
DROP INDEX IF EXISTS public.warehouses_one_active_main;

SET LOCAL ROLE inventory_owner;

-- =============================================================================
-- 2. warehouse_guard (replaced): structure is still admin-only, but there is no hierarchy
-- =============================================================================
CREATE OR REPLACE FUNCTION inventory.warehouse_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    -- (assignments, connections, documents and ledger rows are protected by their own RESTRICT foreign keys)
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
        MESSAGE = 'Warehouse structure (active, stock, code) is set through the inventory administration only.';
    ELSIF TG_OP = 'UPDATE' AND (NEW.kind, NEW.parent_id, NEW.stock_enabled, NEW.is_active, NEW.code)
                              IS DISTINCT FROM (OLD.kind, OLD.parent_id, OLD.stock_enabled, OLD.is_active, OLD.code) THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', HINT = 'warehouse_structure_protected',
        MESSAGE = 'Warehouse structure (active, stock, code) is set through the inventory administration only.';
    END IF;
  END IF;
  IF TG_OP = 'UPDATE' THEN NEW.updated_at := now(); END IF;
  RETURN NEW;
END $$;

-- =============================================================================
-- 3. Transfer connections
-- =============================================================================
CREATE TABLE IF NOT EXISTS inventory.warehouse_route (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  from_warehouse_id integer NOT NULL REFERENCES public.warehouses (id) ON DELETE RESTRICT,
  to_warehouse_id   integer NOT NULL REFERENCES public.warehouses (id) ON DELETE RESTRICT,
  enabled           boolean NOT NULL DEFAULT true,
  reason            text NOT NULL CHECK (btrim(reason) <> ''),
  created_by        uuid NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_by        uuid,
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT route_distinct CHECK (from_warehouse_id <> to_warehouse_id),
  CONSTRAINT route_unique UNIQUE (from_warehouse_id, to_warehouse_id)
);
CREATE INDEX IF NOT EXISTS warehouse_route_to_idx ON inventory.warehouse_route (to_warehouse_id);
DROP TRIGGER IF EXISTS no_delete ON inventory.warehouse_route;
CREATE TRIGGER no_delete BEFORE DELETE OR TRUNCATE ON inventory.warehouse_route FOR EACH STATEMENT EXECUTE FUNCTION inventory.no_delete();
DROP TRIGGER IF EXISTS audit ON inventory.warehouse_route;
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON inventory.warehouse_route FOR EACH ROW EXECUTE FUNCTION inventory.audit_row();

CREATE OR REPLACE FUNCTION inventory.route_enabled(p_from integer, p_to integer) RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT EXISTS (SELECT 1 FROM inventory.warehouse_route r WHERE r.from_warehouse_id = p_from AND r.to_warehouse_id = p_to AND r.enabled)
$$;

-- A manual Stock Request / Transfer may only be created, re-pointed or dispatched along an enabled connection.
-- (Receiving is never blocked: the stock is already in transit.)
CREATE OR REPLACE FUNCTION inventory.doc_route_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF NEW.doc_type IN ('SR', 'ST') AND NEW.source_type = 'manual' THEN
    IF TG_OP = 'INSERT'
       OR (NEW.from_warehouse_id, NEW.to_warehouse_id) IS DISTINCT FROM (OLD.from_warehouse_id, OLD.to_warehouse_id)
       OR (OLD.dispatched_at IS NULL AND NEW.dispatched_at IS NOT NULL) THEN
      IF NOT inventory.route_enabled(NEW.from_warehouse_id, NEW.to_warehouse_id) THEN
        PERFORM inventory.fail('no_route', 'These two warehouses are not connected for transfers. Ask the Master Admin to enable the connection.',
                               jsonb_build_object('from', NEW.from_warehouse_id, 'to', NEW.to_warehouse_id));
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS route_guard ON inventory.document;
CREATE TRIGGER route_guard BEFORE INSERT OR UPDATE ON inventory.document FOR EACH ROW EXECUTE FUNCTION inventory.doc_route_guard();

-- =============================================================================
-- 4. Per-user / per-warehouse / per-action overrides
-- =============================================================================
CREATE TABLE IF NOT EXISTS inventory.user_permission (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL,
  warehouse_id integer NOT NULL REFERENCES public.warehouses (id) ON DELETE RESTRICT,
  action       text NOT NULL,
  effect       text NOT NULL CHECK (effect IN ('allow', 'deny')),
  reason       text NOT NULL CHECK (btrim(reason) <> ''),
  assigned_by  uuid NOT NULL,
  assigned_at  timestamptz NOT NULL DEFAULT now(),
  ended_by     uuid,
  ended_at     timestamptz,
  end_reason   text,
  CHECK ((ended_at IS NULL) = (ended_by IS NULL) AND (ended_at IS NULL) = (end_reason IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS user_permission_one_active ON inventory.user_permission (user_id, warehouse_id, action) WHERE ended_at IS NULL;
DROP TRIGGER IF EXISTS no_delete ON inventory.user_permission;
CREATE TRIGGER no_delete BEFORE DELETE OR TRUNCATE ON inventory.user_permission FOR EACH STATEMENT EXECUTE FUNCTION inventory.no_delete();
DROP TRIGGER IF EXISTS audit ON inventory.user_permission;
CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON inventory.user_permission FOR EACH ROW EXECUTE FUNCTION inventory.audit_row();

INSERT INTO inventory.permission_rule (action, role, scope, configurable, allowed_scopes, note) VALUES
  ('route.manage', 'master_admin',      'all',  false, ARRAY['all'],  'Fixed by management decision'),
  ('route.manage', 'warehouse_manager', 'none', false, ARRAY['none'], 'Fixed by management decision')
ON CONFLICT (action, role) DO NOTHING;

-- can(): the role default, refined by an active override of the SAME user / warehouse / action.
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

-- =============================================================================
-- 5. Warehouse API (same signatures as v146 / v148; type and parent are not used any more)
-- =============================================================================
CREATE OR REPLACE FUNCTION inventory.api_create_warehouse(p_actor uuid, p_email text, p_name text, p_kind text, p_parent_id integer,
  p_code text, p_stock_enabled boolean, p_reason text) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_name text := btrim(coalesce(p_name, '')); v_code text := nullif(btrim(coalesce(p_code, '')), ''); v_id integer;
BEGIN
  PERFORM inventory.require(p_actor, p_email, 'warehouse.manage');
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN PERFORM inventory.fail('reason_required', 'Give a reason.'); END IF;
  IF v_name = '' OR length(v_name) > 60 THEN PERFORM inventory.fail('bad_name', 'The warehouse name must be 1 to 60 characters.'); END IF;
  IF p_kind IS NOT NULL OR p_parent_id IS NOT NULL THEN
    PERFORM inventory.fail('classification_unused', 'Warehouses are generic: warehouse type and parent are not used.');
  END IF;
  IF EXISTS (SELECT 1 FROM public.warehouses w WHERE lower(w.name) = lower(v_name)) THEN PERFORM inventory.fail('duplicate', 'A warehouse with that name already exists.'); END IF;
  PERFORM inventory.set_actor(p_actor, p_email, p_reason);
  INSERT INTO public.warehouses (name, code, is_active, stock_enabled) VALUES (v_name, v_code, true, coalesce(p_stock_enabled, false)) RETURNING id INTO v_id;
  RETURN v_id;
EXCEPTION
  WHEN unique_violation THEN PERFORM inventory.fail('duplicate', 'That name or code is already used by another warehouse.'); RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION inventory.api_edit_warehouse(p_actor uuid, p_email text, p_id integer, p_name text, p_kind text, p_parent_id integer,
  p_code text, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_name text := btrim(coalesce(p_name, '')); v_code text := nullif(btrim(coalesce(p_code, '')), '');
BEGIN
  PERFORM inventory.require(p_actor, p_email, 'warehouse.manage');
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN PERFORM inventory.fail('reason_required', 'Give a reason.'); END IF;
  IF v_name = '' OR length(v_name) > 60 THEN PERFORM inventory.fail('bad_name', 'The warehouse name must be 1 to 60 characters.'); END IF;
  IF p_kind IS NOT NULL OR p_parent_id IS NOT NULL THEN
    PERFORM inventory.fail('classification_unused', 'Warehouses are generic: warehouse type and parent are not used.');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.warehouses w WHERE w.id = p_id) THEN PERFORM inventory.fail('not_found', 'No such warehouse.'); END IF;
  IF EXISTS (SELECT 1 FROM public.warehouses w WHERE lower(w.name) = lower(v_name) AND w.id <> p_id) THEN PERFORM inventory.fail('duplicate', 'A warehouse with that name already exists.'); END IF;
  PERFORM inventory.set_actor(p_actor, p_email, p_reason);
  UPDATE public.warehouses SET name = v_name, code = v_code WHERE id = p_id;   -- kind / parent_id are never touched
EXCEPTION
  WHEN unique_violation THEN PERFORM inventory.fail('duplicate', 'That name or code is already used by another warehouse.');
END $$;

CREATE OR REPLACE FUNCTION inventory.api_set_warehouse_active(p_actor uuid, p_email text, p_id integer, p_active boolean, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM inventory.require(p_actor, p_email, 'warehouse.manage');
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN PERFORM inventory.fail('reason_required', 'Give a reason.'); END IF;
  IF p_active IS NULL THEN PERFORM inventory.fail('bad_value', 'Choose active or inactive.'); END IF;
  IF NOT EXISTS (SELECT 1 FROM public.warehouses w WHERE w.id = p_id) THEN PERFORM inventory.fail('not_found', 'No such warehouse.'); END IF;
  IF NOT p_active THEN
    IF EXISTS (SELECT 1 FROM inventory.balance b WHERE b.warehouse_id = p_id AND b.on_hand <> 0)
       OR EXISTS (SELECT 1 FROM inventory.serial_unit s WHERE s.state IN ('in_stock', 'in_transit') AND p_id IN (s.warehouse_id, s.transit_from_id)) THEN
      PERFORM inventory.fail('has_stock', 'This warehouse still holds stock (or units in transit). Move the stock out before deactivating it.');
    END IF;
    IF EXISTS (SELECT 1 FROM inventory.document d WHERE p_id IN (d.from_warehouse_id, d.to_warehouse_id) AND d.status IN ('draft', 'submitted', 'approved')) THEN
      PERFORM inventory.fail('open_documents', 'This warehouse has open documents (draft, submitted or approved). Finish or cancel them first.');
    END IF;
  END IF;
  PERFORM inventory.set_actor(p_actor, p_email, p_reason);
  UPDATE public.warehouses SET is_active = p_active, stock_enabled = CASE WHEN p_active THEN stock_enabled ELSE false END WHERE id = p_id;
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
  IF p_kind IS NOT NULL OR p_parent_id IS NOT NULL THEN
    PERFORM inventory.fail('classification_unused', 'Warehouses are generic: warehouse type and parent are not used.');
  END IF;
  PERFORM inventory.set_actor(p_actor, p_email, p_reason);
  UPDATE public.warehouses SET is_active = coalesce(p_is_active, true), stock_enabled = coalesce(p_stock_enabled, false) AND coalesce(p_is_active, true),
         code = p_code WHERE id = p_warehouse_id;
  IF NOT FOUND THEN PERFORM inventory.fail('not_found', 'No such warehouse.'); END IF;
END $$;

-- =============================================================================
-- 6. Connection and override API
-- =============================================================================
CREATE OR REPLACE FUNCTION inventory.api_list_routes(p_actor uuid, p_email text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF p_actor IS NULL THEN PERFORM inventory.fail('not_signed_in', 'Sign in to continue.'); END IF;
  IF inventory.effective_role(p_actor, p_email) IS NULL THEN PERFORM inventory.fail('forbidden', 'You do not have permission to do this.'); END IF;
  RETURN coalesce((SELECT jsonb_agg(jsonb_build_object('id', r.id, 'from_warehouse_id', r.from_warehouse_id, 'from_name', f.name,
                                                       'to_warehouse_id', r.to_warehouse_id, 'to_name', t.name, 'enabled', r.enabled,
                                                       'reason', r.reason, 'updated_at', r.updated_at)
                                    ORDER BY f.name, t.name)
                     FROM inventory.warehouse_route r JOIN public.warehouses f ON f.id = r.from_warehouse_id JOIN public.warehouses t ON t.id = r.to_warehouse_id
                    -- a manager sees only connections that touch a warehouse they may view (the Master Admin sees all)
                    WHERE inventory.can(p_actor, p_email, 'warehouse.view', r.from_warehouse_id) OR inventory.can(p_actor, p_email, 'warehouse.view', r.to_warehouse_id)),
                  '[]'::jsonb);
END $$;

CREATE OR REPLACE FUNCTION inventory.api_set_route(p_actor uuid, p_email text, p_from integer, p_to integer, p_enabled boolean, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_w public.warehouses;
BEGIN
  PERFORM inventory.require(p_actor, p_email, 'route.manage');
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN PERFORM inventory.fail('reason_required', 'Give a reason.'); END IF;
  IF p_enabled IS NULL THEN PERFORM inventory.fail('bad_value', 'Choose enabled or disabled.'); END IF;
  IF p_from IS NULL OR p_to IS NULL OR p_from = p_to THEN PERFORM inventory.fail('same_warehouse', 'Choose two different warehouses.'); END IF;
  FOR v_w IN SELECT * FROM public.warehouses w WHERE w.id IN (p_from, p_to) LOOP
    IF p_enabled AND NOT (v_w.is_active AND v_w.stock_enabled) THEN
      PERFORM inventory.fail('warehouse_not_stock', format('"%s" is not active and enabled for stock.', v_w.name));
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM public.warehouses w WHERE w.id IN (p_from, p_to)) <> 2 THEN PERFORM inventory.fail('not_found', 'No such warehouse.'); END IF;
  PERFORM inventory.set_actor(p_actor, p_email, p_reason);
  INSERT INTO inventory.warehouse_route (from_warehouse_id, to_warehouse_id, enabled, reason, created_by, updated_by)
  VALUES (p_from, p_to, p_enabled, btrim(p_reason), p_actor, p_actor)
  ON CONFLICT (from_warehouse_id, to_warehouse_id)
  DO UPDATE SET enabled = EXCLUDED.enabled, reason = EXCLUDED.reason, updated_by = p_actor, updated_at = now();
END $$;

CREATE OR REPLACE FUNCTION inventory.api_list_user_permissions(p_actor uuid, p_email text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM inventory.require(p_actor, p_email, 'permission.manage');
  RETURN coalesce((SELECT jsonb_agg(to_jsonb(x) ORDER BY (x.ended_at IS NOT NULL), x.assigned_at DESC)
                     FROM (SELECT u.id, u.user_id, u.warehouse_id, w.name AS warehouse_name, u.action, u.effect, u.reason, u.assigned_by, u.assigned_at,
                                  u.ended_by, u.ended_at, u.end_reason
                             FROM inventory.user_permission u JOIN public.warehouses w ON w.id = u.warehouse_id
                            ORDER BY u.assigned_at DESC LIMIT 1000) x), '[]'::jsonb);
END $$;

-- p_effect: 'allow' | 'deny' | 'clear' (ends the active override, back to the role default)
CREATE OR REPLACE FUNCTION inventory.api_set_user_permission(p_actor uuid, p_email text, p_user uuid, p_warehouse integer, p_action text,
  p_effect text, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_rule inventory.permission_rule; v_active inventory.user_permission;
BEGIN
  PERFORM inventory.require(p_actor, p_email, 'permission.manage');
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN PERFORM inventory.fail('reason_required', 'Give a reason.'); END IF;
  IF p_effect IS NULL OR p_effect NOT IN ('allow', 'deny', 'clear') THEN PERFORM inventory.fail('bad_value', 'Choose allow, deny or default.'); END IF;
  IF p_user IS NULL OR NOT EXISTS (SELECT 1 FROM public.warehouses w WHERE w.id = p_warehouse) THEN PERFORM inventory.fail('not_found', 'Choose a user and a warehouse.'); END IF;
  SELECT * INTO v_rule FROM inventory.permission_rule r WHERE r.action = p_action AND r.role = 'warehouse_manager';
  IF NOT FOUND THEN PERFORM inventory.fail('not_found', 'No such permission.'); END IF;
  IF NOT v_rule.configurable THEN PERFORM inventory.fail('fixed_rule', 'This permission is fixed and cannot be changed.'); END IF;
  IF p_effect = 'allow' AND NOT ('assigned' = ANY (v_rule.allowed_scopes)) THEN PERFORM inventory.fail('bad_scope', 'This permission cannot be granted per warehouse.'); END IF;
  PERFORM inventory.set_actor(p_actor, p_email, p_reason);
  SELECT * INTO v_active FROM inventory.user_permission u
   WHERE u.user_id = p_user AND u.warehouse_id = p_warehouse AND u.action = p_action AND u.ended_at IS NULL FOR UPDATE;
  IF FOUND THEN
    IF v_active.effect = p_effect THEN RETURN; END IF;                                          -- already in force
    UPDATE inventory.user_permission SET ended_by = p_actor, ended_at = now(), end_reason = btrim(p_reason) WHERE id = v_active.id;
  END IF;
  IF p_effect <> 'clear' THEN
    INSERT INTO inventory.user_permission (user_id, warehouse_id, action, effect, reason, assigned_by) VALUES (p_user, p_warehouse, p_action, p_effect, btrim(p_reason), p_actor);
  END IF;
END $$;

-- =============================================================================
-- 7. Table security and grants
-- =============================================================================
DO $sec$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['warehouse_route', 'user_permission'] LOOP
    EXECUTE format('ALTER TABLE inventory.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON inventory.%I FROM PUBLIC, anon, authenticated, service_role', t);
  END LOOP;
END
$sec$;

REVOKE ALL ON FUNCTION
  inventory.route_enabled(integer, integer), inventory.doc_route_guard(),
  inventory.api_list_routes(uuid, text), inventory.api_set_route(uuid, text, integer, integer, boolean, text),
  inventory.api_list_user_permissions(uuid, text), inventory.api_set_user_permission(uuid, text, uuid, integer, text, text, text),
  inventory.api_create_warehouse(uuid, text, text, text, integer, text, boolean, text), inventory.api_edit_warehouse(uuid, text, integer, text, text, integer, text, text),
  inventory.api_set_warehouse_active(uuid, text, integer, boolean, text), inventory.api_set_warehouse_stock(uuid, text, integer, boolean, text),
  inventory.api_set_warehouse_structure(uuid, text, integer, text, integer, boolean, boolean, text, text)
FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION
  inventory.api_list_routes(uuid, text), inventory.api_set_route(uuid, text, integer, integer, boolean, text),
  inventory.api_list_user_permissions(uuid, text), inventory.api_set_user_permission(uuid, text, uuid, integer, text, text, text)
TO postgres;

RESET ROLE;

-- =============================================================================
-- 8. Public wrappers
-- =============================================================================
CREATE OR REPLACE FUNCTION public.inv_list_routes() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN RETURN inventory.api_list_routes(auth.uid(), auth.jwt() ->> 'email'); END $$;

CREATE OR REPLACE FUNCTION public.inv_set_route(p_from integer, p_to integer, p_enabled boolean, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN PERFORM inventory.api_set_route(auth.uid(), auth.jwt() ->> 'email', p_from, p_to, p_enabled, p_reason); END $$;

CREATE OR REPLACE FUNCTION public.inv_list_user_permissions() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE d jsonb := inventory.api_list_user_permissions(auth.uid(), auth.jwt() ->> 'email'); names jsonb;
BEGIN
  names := public.inv__user_names(ARRAY(SELECT DISTINCT x::uuid FROM (
             SELECT a ->> 'user_id' AS x FROM jsonb_array_elements(d) a UNION SELECT a ->> 'assigned_by' FROM jsonb_array_elements(d) a) q WHERE x IS NOT NULL));
  RETURN coalesce((SELECT jsonb_agg(a || jsonb_build_object('user', names -> (a ->> 'user_id'), 'assigned_by_user', names -> (a ->> 'assigned_by')) ORDER BY ord)
                     FROM jsonb_array_elements(d) WITH ORDINALITY AS t(a, ord)), '[]'::jsonb);
END $$;

CREATE OR REPLACE FUNCTION public.inv_set_user_permission(p_user uuid, p_warehouse integer, p_action text, p_effect text, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN PERFORM inventory.api_set_user_permission(auth.uid(), auth.jwt() ->> 'email', p_user, p_warehouse, p_action, p_effect, p_reason); END $$;

REVOKE ALL ON FUNCTION public.inv_list_routes(), public.inv_set_route(integer, integer, boolean, text),
  public.inv_list_user_permissions(), public.inv_set_user_permission(uuid, integer, text, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.inv_list_routes(), public.inv_set_route(integer, integer, boolean, text),
  public.inv_list_user_permissions(), public.inv_set_user_permission(uuid, integer, text, text, text) TO authenticated;

NOTIFY pgrst, 'reload schema';

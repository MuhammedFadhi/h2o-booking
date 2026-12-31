-- v148: warehouse management, warehouse-manager administration and item configuration (RPC layer).
-- Requires v145 + v146. Undo: v148_inventory_warehouse_management_undo.sql.
--
-- WHAT THIS ADDS (no stock movement, no documents, no PIR/booking hooks):
--   * inventory_owner may INSERT warehouses and rename them (column-level grants + one policy).
--     It still cannot DELETE a warehouse, and browser roles still cannot touch structure directly.
--   * warehouse_guard (replaced): additionally refuses to deactivate, or turn into a Van / unclassified,
--     a warehouse that still has ACTIVE child warehouses.
--   * inventory.item.stock_enabled + a ledger guard: an item with stock_enabled = false cannot be posted.
--   * New permission actions: warehouse.view (configurable), audit.view and permission.manage (fixed:
--     Master Admin only).
--   * api_my_access also returns the caller's permission matrix.
--   * Internal api_* functions (SECURITY DEFINER, owner inventory_owner, executable by postgres only) and
--     thin public.inv_* wrappers (no actor argument: the actor is auth.uid() from the verified session):
--       warehouses : inv_list_warehouses, inv_warehouse_detail, inv_create_warehouse, inv_edit_warehouse,
--                    inv_set_warehouse_active, inv_set_warehouse_stock
--       people     : inv_list_candidates, inv_list_assignments (role + warehouse assignment history)
--       permissions: inv_list_permission_rules, inv_set_permission_rule
--       items      : inv_list_items, inv_unmapped_products, inv_update_item
--       settings   : inv_get_settings, inv_audit_log
--   * public.inv__user_names: private helper (not executable by any browser role) that turns user ids
--     into name / e-mail / account type for the wrappers above.
--
-- Nothing here prices, invoices or changes any existing H2O table other than what v145 already extended.

-- =============================================================================
-- 0. Prerequisites
-- =============================================================================
DO $pre$
DECLARE v_missing text[] := ARRAY[]::text[]; x text;
BEGIN
  FOREACH x IN ARRAY ARRAY['inventory.item', 'inventory.ledger', 'inventory.balance', 'inventory.permission_rule', 'inventory.warehouse_assignment',
                           'inventory.role_assignment', 'inventory.setting', 'inventory.audit_log', 'public.staff', 'public.admin_emails',
                           'public.owner_emails', 'auth.users'] LOOP
    IF to_regclass(x) IS NULL THEN v_missing := v_missing || ('table ' || x); END IF;
  END LOOP;
  FOREACH x IN ARRAY ARRAY['inventory.api_my_access(uuid,text)', 'inventory.warehouse_guard()', 'inventory.require(uuid,text,text,integer)',
                           'inventory.can(uuid,text,text,integer)', 'inventory.post_document(uuid,uuid,date,jsonb)', 'inventory.api_stock(uuid,text,integer)'] LOOP
    IF to_regprocedure(x) IS NULL THEN v_missing := v_missing || ('function ' || x); END IF;
  END LOOP;
  IF array_length(v_missing, 1) > 0 THEN
    RAISE EXCEPTION 'v148 prerequisites missing: %', array_to_string(v_missing, '; ')
      USING HINT = 'Apply v145 and v146 first. Nothing was changed.';
  END IF;
END
$pre$;

-- =============================================================================
-- 1. Narrow additional rights for inventory_owner on public.warehouses
-- =============================================================================
GRANT INSERT (name, code, kind, parent_id, is_active, stock_enabled) ON public.warehouses TO inventory_owner;
GRANT UPDATE (name) ON public.warehouses TO inventory_owner;
DO $seq$
BEGIN EXECUTE format('GRANT USAGE ON SEQUENCE %s TO inventory_owner', pg_get_serial_sequence('public.warehouses', 'id')); END
$seq$;
DROP POLICY IF EXISTS inv_owner_insert ON public.warehouses;
CREATE POLICY inv_owner_insert ON public.warehouses FOR INSERT TO inventory_owner WITH CHECK (true);

SET LOCAL ROLE inventory_owner;

-- =============================================================================
-- 2. Items: stock_enabled + ledger guard
-- =============================================================================
ALTER TABLE inventory.item ADD COLUMN IF NOT EXISTS stock_enabled boolean NOT NULL DEFAULT true;

CREATE OR REPLACE FUNCTION inventory.ledger_item_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM inventory.item i WHERE i.id = NEW.item_id AND i.stock_enabled) THEN
    PERFORM inventory.fail('item_not_stock_enabled', 'This product is not enabled for stock management.');
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS ledger_item_guard ON inventory.ledger;
CREATE TRIGGER ledger_item_guard BEFORE INSERT ON inventory.ledger FOR EACH ROW EXECUTE FUNCTION inventory.ledger_item_guard();

CREATE OR REPLACE FUNCTION inventory.item_has_history(p_item uuid) RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT EXISTS (SELECT 1 FROM inventory.ledger l WHERE l.item_id = p_item)
      OR EXISTS (SELECT 1 FROM inventory.serial_unit s WHERE s.item_id = p_item)
      OR EXISTS (SELECT 1 FROM inventory.document_line d WHERE d.item_id = p_item)
$$;

-- =============================================================================
-- 3. Permission actions
-- =============================================================================
INSERT INTO inventory.permission_rule (action, role, scope, configurable, allowed_scopes, note) VALUES
  ('warehouse.view',    'master_admin',      'all',      true,  ARRAY['all','assigned','none'], 'PROPOSED default, pending management confirmation (DD2)'),
  ('warehouse.view',    'warehouse_manager', 'assigned', true,  ARRAY['all','assigned','none'], 'PROPOSED default, pending management confirmation (DD2)'),
  ('audit.view',        'master_admin',      'all',      false, ARRAY['all'],                   'Fixed by management decision'),
  ('audit.view',        'warehouse_manager', 'none',     false, ARRAY['none'],                  'Fixed by management decision'),
  ('permission.manage', 'master_admin',      'all',      false, ARRAY['all'],                   'Fixed by management decision'),
  ('permission.manage', 'warehouse_manager', 'none',     false, ARRAY['none'],                  'Fixed by management decision')
ON CONFLICT (action, role) DO NOTHING;

-- =============================================================================
-- 4. warehouse_guard (replaced): same rules as v145 + active children
-- =============================================================================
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

-- =============================================================================
-- 5. api_my_access: add the caller's permission matrix
-- =============================================================================
CREATE OR REPLACE FUNCTION inventory.api_my_access(p_actor uuid, p_email text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_role text := inventory.effective_role(p_actor, p_email);
BEGIN
  IF p_actor IS NULL THEN PERFORM inventory.fail('not_signed_in', 'Sign in to continue.'); END IF;
  RETURN jsonb_build_object(
    'module_state', inventory.module_state(),
    'role', v_role,
    'permissions', CASE WHEN v_role IS NULL THEN '{}'::jsonb
                        ELSE (SELECT coalesce(jsonb_object_agg(r.action, r.scope), '{}'::jsonb) FROM inventory.permission_rule r WHERE r.role = v_role) END,
    'warehouses', CASE WHEN v_role IS NULL THEN '[]'::jsonb ELSE coalesce((
        SELECT jsonb_agg(jsonb_build_object('id', w.id, 'name', w.name, 'kind', w.kind) ORDER BY w.name)
          FROM public.warehouses w
         WHERE v_role = 'master_admin'
            OR EXISTS (SELECT 1 FROM inventory.warehouse_assignment a
                        WHERE a.user_id = p_actor AND a.warehouse_id = w.id AND a.ended_at IS NULL)), '[]'::jsonb) END);
END $$;

-- =============================================================================
-- 6. Internal API
-- =============================================================================
CREATE OR REPLACE FUNCTION inventory.has_any(p_actor uuid, p_email text, p_action text) RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT EXISTS (SELECT 1 FROM inventory.permission_rule r
                  WHERE r.action = p_action AND r.role = inventory.effective_role(p_actor, p_email) AND r.scope IN ('all', 'assigned'))
$$;

CREATE OR REPLACE FUNCTION inventory.api_authorize(p_actor uuid, p_email text, p_action text, p_warehouse_id integer DEFAULT NULL) RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN PERFORM inventory.require(p_actor, p_email, p_action, p_warehouse_id); END $$;

-- ---- warehouses ---------------------------------------------------------------
CREATE OR REPLACE FUNCTION inventory.warehouse_json(p_id integer) RETURNS jsonb LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT jsonb_build_object(
    'id', w.id, 'name', w.name, 'code', w.code, 'kind', w.kind, 'parent_id', w.parent_id, 'parent_name', p.name,
    'is_active', w.is_active, 'stock_enabled', w.stock_enabled, 'created_at', w.created_at,
    'assignments', (SELECT count(*) FROM inventory.warehouse_assignment a WHERE a.warehouse_id = w.id AND a.ended_at IS NULL),
    'children', (SELECT count(*) FROM public.warehouses c WHERE c.parent_id = w.id),
    'active_children', (SELECT count(*) FROM public.warehouses c WHERE c.parent_id = w.id AND c.is_active),
    'has_stock', (EXISTS (SELECT 1 FROM inventory.balance b WHERE b.warehouse_id = w.id AND b.on_hand > 0)
                  OR EXISTS (SELECT 1 FROM inventory.serial_unit s WHERE s.state IN ('in_stock', 'in_transit') AND w.id IN (s.warehouse_id, s.transit_from_id))),
    'has_history', EXISTS (SELECT 1 FROM inventory.ledger l WHERE l.warehouse_id = w.id))
  FROM public.warehouses w LEFT JOIN public.warehouses p ON p.id = w.parent_id WHERE w.id = p_id
$$;

CREATE OR REPLACE FUNCTION inventory.api_list_warehouses(p_actor uuid, p_email text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF p_actor IS NULL THEN PERFORM inventory.fail('not_signed_in', 'Sign in to continue.'); END IF;
  IF inventory.effective_role(p_actor, p_email) IS NULL THEN PERFORM inventory.fail('forbidden', 'You do not have permission to do this.'); END IF;
  RETURN coalesce((SELECT jsonb_agg(inventory.warehouse_json(w.id) ORDER BY w.id) FROM public.warehouses w
                    WHERE inventory.can(p_actor, p_email, 'warehouse.view', w.id)), '[]'::jsonb);
END $$;

CREATE OR REPLACE FUNCTION inventory.api_warehouse_detail(p_actor uuid, p_email text, p_id integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_master boolean;
BEGIN
  PERFORM inventory.require(p_actor, p_email, 'warehouse.view', p_id);
  IF NOT EXISTS (SELECT 1 FROM public.warehouses w WHERE w.id = p_id) THEN PERFORM inventory.fail('not_found', 'No such warehouse.'); END IF;
  v_master := inventory.effective_role(p_actor, p_email) = 'master_admin';
  RETURN jsonb_build_object(
    'warehouse', inventory.warehouse_json(p_id),
    'children', coalesce((SELECT jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name, 'kind', c.kind, 'is_active', c.is_active) ORDER BY c.name)
                            FROM public.warehouses c WHERE c.parent_id = p_id), '[]'::jsonb),
    'stock', jsonb_build_object(
      'lines', (SELECT count(*) FROM inventory.balance b WHERE b.warehouse_id = p_id AND b.on_hand > 0),
      'available', coalesce((SELECT sum(b.on_hand) FROM inventory.balance b WHERE b.warehouse_id = p_id AND b.bucket = 'available'), 0),
      'in_transit', coalesce((SELECT sum(b.on_hand) FROM inventory.balance b WHERE b.warehouse_id = p_id AND b.bucket = 'in_transit'), 0)),
    'assignments', coalesce((SELECT jsonb_agg(jsonb_build_object('id', a.id, 'user_id', a.user_id, 'reason', a.reason, 'assigned_by', a.assigned_by,
                                                                 'assigned_at', a.assigned_at, 'ended_at', a.ended_at, 'ended_by', a.ended_by, 'end_reason', a.end_reason)
                                             ORDER BY a.ended_at IS NOT NULL, a.assigned_at DESC)
                               FROM inventory.warehouse_assignment a
                              WHERE a.warehouse_id = p_id AND (v_master OR a.ended_at IS NULL)), '[]'::jsonb),
    'can_manage', inventory.can(p_actor, p_email, 'warehouse.manage'),
    'can_assign', inventory.can(p_actor, p_email, 'warehouse.assign'));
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

-- ---- assignments and candidates ---------------------------------------------------
CREATE OR REPLACE FUNCTION inventory.api_list_assignments(p_actor uuid, p_email text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM inventory.require(p_actor, p_email, 'warehouse.assign');
  RETURN jsonb_build_object(
    'roles', coalesce((SELECT jsonb_agg(to_jsonb(r) ORDER BY (r.ended_at IS NOT NULL), r.assigned_at DESC)
                         FROM (SELECT id, user_id, role, reason, assigned_by, assigned_at, ended_by, ended_at, end_reason
                                 FROM inventory.role_assignment ORDER BY assigned_at DESC LIMIT 500) r), '[]'::jsonb),
    'warehouses', coalesce((SELECT jsonb_agg(to_jsonb(a) ORDER BY (a.ended_at IS NOT NULL), a.assigned_at DESC)
                              FROM (SELECT x.id, x.user_id, x.warehouse_id, w.name AS warehouse_name, x.reason, x.assigned_by, x.assigned_at,
                                           x.ended_by, x.ended_at, x.end_reason
                                      FROM inventory.warehouse_assignment x JOIN public.warehouses w ON w.id = x.warehouse_id
                                     ORDER BY x.assigned_at DESC LIMIT 1000) a), '[]'::jsonb));
END $$;

-- ---- permission rules -------------------------------------------------------------
CREATE OR REPLACE FUNCTION inventory.api_list_permission_rules(p_actor uuid, p_email text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM inventory.require(p_actor, p_email, 'permission.manage');
  RETURN coalesce((SELECT jsonb_agg(jsonb_build_object('action', r.action, 'role', r.role, 'scope', r.scope, 'configurable', r.configurable,
                                                        'allowed_scopes', r.allowed_scopes, 'note', r.note, 'updated_at', r.updated_at)
                                    ORDER BY r.action, r.role) FROM inventory.permission_rule r), '[]'::jsonb);
END $$;

CREATE OR REPLACE FUNCTION inventory.api_set_permission_rule(p_actor uuid, p_email text, p_action text, p_role text, p_scope text, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_rule inventory.permission_rule;
BEGIN
  PERFORM inventory.require(p_actor, p_email, 'permission.manage');
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN PERFORM inventory.fail('reason_required', 'Give a reason.'); END IF;
  IF p_role IS DISTINCT FROM 'warehouse_manager' THEN PERFORM inventory.fail('bad_role', 'Only the Warehouse Manager rules can be changed; the Master Admin always has full access.'); END IF;
  SELECT * INTO v_rule FROM inventory.permission_rule r WHERE r.action = p_action AND r.role = p_role FOR UPDATE;
  IF NOT FOUND THEN PERFORM inventory.fail('not_found', 'No such permission.'); END IF;
  IF NOT v_rule.configurable THEN PERFORM inventory.fail('fixed_rule', 'This permission is fixed and cannot be changed.'); END IF;
  IF p_scope IS NULL OR NOT (p_scope = ANY (v_rule.allowed_scopes)) THEN PERFORM inventory.fail('bad_scope', 'That scope is not allowed for this permission.'); END IF;
  PERFORM inventory.set_actor(p_actor, p_email, p_reason);
  UPDATE inventory.permission_rule SET scope = p_scope, updated_by = p_actor, updated_at = now() WHERE action = p_action AND role = p_role;
END $$;

-- ---- items --------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION inventory.api_list_items(p_actor uuid, p_email text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF p_actor IS NULL THEN PERFORM inventory.fail('not_signed_in', 'Sign in to continue.'); END IF;
  IF NOT (inventory.has_any(p_actor, p_email, 'inventory.view') OR inventory.can(p_actor, p_email, 'item.manage')) THEN
    PERFORM inventory.fail('forbidden', 'You do not have permission to do this.');
  END IF;
  RETURN coalesce((SELECT jsonb_agg(jsonb_build_object(
      'id', i.id, 'product_model_id', i.product_model_id, 'product_name', m.model_name, 'kind', i.kind, 'sku', i.sku, 'name', i.name, 'unit', i.unit,
      'tracking', i.tracking, 'is_active', i.is_active, 'stock_enabled', i.stock_enabled,
      'on_hand', coalesce((SELECT sum(b.on_hand) FROM inventory.balance b WHERE b.item_id = i.id AND b.bucket = 'available'), 0),
      'has_history', inventory.item_has_history(i.id)) ORDER BY i.name)
    FROM inventory.item i LEFT JOIN public.product_models m ON m.id = i.product_model_id), '[]'::jsonb);
END $$;

CREATE OR REPLACE FUNCTION inventory.api_unmapped_products(p_actor uuid, p_email text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM inventory.require(p_actor, p_email, 'item.manage');
  RETURN coalesce((SELECT jsonb_agg(jsonb_build_object('id', m.id, 'name', m.model_name, 'is_serialized', m.is_serialized) ORDER BY m.model_name)
                     FROM public.product_models m WHERE NOT EXISTS (SELECT 1 FROM inventory.item i WHERE i.product_model_id = m.id)), '[]'::jsonb);
END $$;

CREATE OR REPLACE FUNCTION inventory.api_update_item(p_actor uuid, p_email text, p_item_id uuid, p_name text, p_unit text, p_sku text,
  p_tracking text, p_stock_enabled boolean, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE i inventory.item;
BEGIN
  PERFORM inventory.require(p_actor, p_email, 'item.manage');
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN PERFORM inventory.fail('reason_required', 'Give a reason.'); END IF;
  SELECT * INTO i FROM inventory.item WHERE id = p_item_id FOR UPDATE;
  IF NOT FOUND THEN PERFORM inventory.fail('not_found', 'No such item.'); END IF;
  IF p_tracking IS NOT NULL AND p_tracking NOT IN ('none', 'serial') THEN PERFORM inventory.fail('bad_tracking', 'Tracking must be none or serial.'); END IF;
  IF p_unit IS NOT NULL AND btrim(p_unit) <> '' AND btrim(p_unit) <> i.unit AND inventory.item_has_history(i.id) THEN
    PERFORM inventory.fail('item_has_history', 'The unit of measurement cannot change once the item has stock history.');
  END IF;
  IF p_stock_enabled IS NOT NULL AND NOT p_stock_enabled AND i.stock_enabled
     AND (EXISTS (SELECT 1 FROM inventory.balance b WHERE b.item_id = i.id AND b.on_hand > 0)
          OR EXISTS (SELECT 1 FROM inventory.serial_unit s WHERE s.item_id = i.id AND s.state IN ('in_stock', 'in_transit'))) THEN
    PERFORM inventory.fail('item_has_stock', 'This item still has stock or stock in transit. Move or issue it first.');
  END IF;
  PERFORM inventory.set_actor(p_actor, p_email, p_reason);
  UPDATE inventory.item SET name = coalesce(nullif(btrim(p_name), ''), name), unit = coalesce(nullif(btrim(p_unit), ''), unit),
         sku = coalesce(nullif(btrim(p_sku), ''), sku), tracking = coalesce(p_tracking, tracking),
         stock_enabled = coalesce(p_stock_enabled, stock_enabled)
   WHERE id = p_item_id;
EXCEPTION
  WHEN unique_violation THEN PERFORM inventory.fail('duplicate', 'That SKU is already used by another item.');
  WHEN check_violation THEN PERFORM inventory.fail('invalid', 'That combination is not allowed (automatic installation deduction needs a serial-tracked product).');
END $$;

-- ---- settings and audit -----------------------------------------------------------
CREATE OR REPLACE FUNCTION inventory.api_get_settings(p_actor uuid, p_email text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE s inventory.setting;
BEGIN
  PERFORM inventory.require(p_actor, p_email, 'settings.manage');
  SELECT * INTO s FROM inventory.setting WHERE id = 1;
  RETURN jsonb_build_object('state', s.state, 'install_auto_gin', s.install_auto_gin,
    'booking_hardening_verified_at', s.booking_hardening_verified_at, 'updated_at', s.updated_at,
    'counts', jsonb_build_object(
      'warehouses', (SELECT count(*) FROM public.warehouses),
      'classified', (SELECT count(*) FROM public.warehouses w WHERE w.kind IS NOT NULL),
      'stock_enabled', (SELECT count(*) FROM public.warehouses w WHERE w.stock_enabled),
      'items', (SELECT count(*) FROM inventory.item),
      'managers', (SELECT count(*) FROM inventory.role_assignment r WHERE r.ended_at IS NULL),
      'assignments', (SELECT count(*) FROM inventory.warehouse_assignment a WHERE a.ended_at IS NULL)));
END $$;

CREATE OR REPLACE FUNCTION inventory.api_audit_log(p_actor uuid, p_email text, p_limit integer, p_table text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM inventory.require(p_actor, p_email, 'audit.view');
  RETURN coalesce((SELECT jsonb_agg(to_jsonb(a) ORDER BY a.id DESC)
                     FROM (SELECT id, at, actor, actor_email, action, table_name, row_id, reason, before, after
                             FROM inventory.audit_log WHERE p_table IS NULL OR table_name = p_table
                            ORDER BY id DESC LIMIT least(greatest(coalesce(p_limit, 50), 1), 200)) a), '[]'::jsonb);
END $$;

-- =============================================================================
-- 7. Privileges: nobody but the owner; the wrapper owner (postgres) may call api_* only
-- =============================================================================
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA inventory FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION
  inventory.api_authorize(uuid, text, text, integer),
  inventory.api_list_warehouses(uuid, text), inventory.api_warehouse_detail(uuid, text, integer),
  inventory.api_create_warehouse(uuid, text, text, text, integer, text, boolean, text),
  inventory.api_edit_warehouse(uuid, text, integer, text, text, integer, text, text),
  inventory.api_set_warehouse_active(uuid, text, integer, boolean, text),
  inventory.api_set_warehouse_stock(uuid, text, integer, boolean, text),
  inventory.api_list_assignments(uuid, text),
  inventory.api_list_permission_rules(uuid, text), inventory.api_set_permission_rule(uuid, text, text, text, text, text),
  inventory.api_list_items(uuid, text), inventory.api_unmapped_products(uuid, text),
  inventory.api_update_item(uuid, text, uuid, text, text, text, text, boolean, text),
  inventory.api_get_settings(uuid, text), inventory.api_audit_log(uuid, text, integer, text)
TO postgres;

RESET ROLE;

-- =============================================================================
-- 8. Public wrappers (owner postgres, SECURITY DEFINER, no actor argument)
-- =============================================================================
-- Private helper: user id -> name / e-mail / account type. Not callable by any browser role.
CREATE OR REPLACE FUNCTION public.inv__user_names(p_ids uuid[]) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT coalesce(jsonb_object_agg(x.id, jsonb_build_object('name', x.name, 'email', x.email, 'type', x.type)), '{}'::jsonb)
  FROM (
    SELECT i.id::text AS id,
           coalesce(s.name, a.name, o.name, split_part(coalesce(u.email, s.email), '@', 1)) AS name,
           coalesce(u.email, s.email, a.email) AS email,
           CASE WHEN o.email IS NOT NULL THEN 'owner' WHEN a.email IS NOT NULL THEN 'admin' WHEN s.user_id IS NOT NULL THEN 'staff' ELSE 'user' END AS type
      FROM unnest(p_ids) AS i(id)
      LEFT JOIN auth.users u ON u.id = i.id
      LEFT JOIN public.staff s ON s.user_id = i.id
      LEFT JOIN public.admin_emails a ON lower(a.email) = lower(u.email)
      LEFT JOIN public.owner_emails o ON lower(o.email) = lower(u.email)
     WHERE i.id IS NOT NULL) x
$$;
REVOKE ALL ON FUNCTION public.inv__user_names(uuid[]) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.inv_list_warehouses() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN RETURN inventory.api_list_warehouses(auth.uid(), auth.jwt() ->> 'email'); END $$;

CREATE OR REPLACE FUNCTION public.inv_warehouse_detail(p_id integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE d jsonb := inventory.api_warehouse_detail(auth.uid(), auth.jwt() ->> 'email', p_id); names jsonb;
BEGIN
  names := public.inv__user_names(ARRAY(SELECT DISTINCT x::uuid FROM (
             SELECT a ->> 'user_id' AS x FROM jsonb_array_elements(d -> 'assignments') a
             UNION SELECT a ->> 'assigned_by' FROM jsonb_array_elements(d -> 'assignments') a
             UNION SELECT a ->> 'ended_by' FROM jsonb_array_elements(d -> 'assignments') a) q WHERE x IS NOT NULL));
  RETURN jsonb_set(d, '{assignments}', coalesce((SELECT jsonb_agg(a || jsonb_build_object('user', names -> (a ->> 'user_id'),
                                                                                           'assigned_by_user', names -> (a ->> 'assigned_by')))
                                                   FROM jsonb_array_elements(d -> 'assignments') a), '[]'::jsonb));
END $$;

CREATE OR REPLACE FUNCTION public.inv_create_warehouse(p_name text, p_kind text, p_parent_id integer, p_code text, p_stock_enabled boolean, p_reason text) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN RETURN inventory.api_create_warehouse(auth.uid(), auth.jwt() ->> 'email', p_name, p_kind, p_parent_id, p_code, p_stock_enabled, p_reason); END $$;

CREATE OR REPLACE FUNCTION public.inv_edit_warehouse(p_id integer, p_name text, p_kind text, p_parent_id integer, p_code text, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN PERFORM inventory.api_edit_warehouse(auth.uid(), auth.jwt() ->> 'email', p_id, p_name, p_kind, p_parent_id, p_code, p_reason); END $$;

CREATE OR REPLACE FUNCTION public.inv_set_warehouse_active(p_id integer, p_active boolean, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN PERFORM inventory.api_set_warehouse_active(auth.uid(), auth.jwt() ->> 'email', p_id, p_active, p_reason); END $$;

CREATE OR REPLACE FUNCTION public.inv_set_warehouse_stock(p_id integer, p_enabled boolean, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN PERFORM inventory.api_set_warehouse_stock(auth.uid(), auth.jwt() ->> 'email', p_id, p_enabled, p_reason); END $$;

CREATE OR REPLACE FUNCTION public.inv_list_assignments() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE d jsonb := inventory.api_list_assignments(auth.uid(), auth.jwt() ->> 'email'); names jsonb;
BEGIN
  names := public.inv__user_names(ARRAY(SELECT DISTINCT x::uuid FROM (
             SELECT a ->> 'user_id' AS x FROM jsonb_array_elements(d -> 'roles') a UNION SELECT a ->> 'assigned_by' FROM jsonb_array_elements(d -> 'roles') a
             UNION SELECT a ->> 'ended_by' FROM jsonb_array_elements(d -> 'roles') a
             UNION SELECT a ->> 'user_id' FROM jsonb_array_elements(d -> 'warehouses') a UNION SELECT a ->> 'assigned_by' FROM jsonb_array_elements(d -> 'warehouses') a
             UNION SELECT a ->> 'ended_by' FROM jsonb_array_elements(d -> 'warehouses') a) q WHERE x IS NOT NULL));
  RETURN jsonb_build_object(
    'roles', coalesce((SELECT jsonb_agg(a || jsonb_build_object('user', names -> (a ->> 'user_id'), 'assigned_by_user', names -> (a ->> 'assigned_by'), 'ended_by_user', names -> (a ->> 'ended_by')))
                         FROM jsonb_array_elements(d -> 'roles') a), '[]'::jsonb),
    'warehouses', coalesce((SELECT jsonb_agg(a || jsonb_build_object('user', names -> (a ->> 'user_id'), 'assigned_by_user', names -> (a ->> 'assigned_by'), 'ended_by_user', names -> (a ->> 'ended_by')))
                              FROM jsonb_array_elements(d -> 'warehouses') a), '[]'::jsonb));
END $$;

-- People a Master Admin may give the Warehouse Manager role to: H2O admin accounts and ACTIVE staff accounts
-- (DD3). Owners are Master Admins already. Technicians/installers are deliberately not offered.
CREATE OR REPLACE FUNCTION public.inv_list_candidates() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM inventory.api_authorize(auth.uid(), auth.jwt() ->> 'email', 'warehouse.assign');
  RETURN coalesce((SELECT jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name, 'email', c.email, 'type', c.type) ORDER BY c.type, c.name)
    FROM (
      SELECT s.user_id AS id, s.name, s.email, 'staff' AS type FROM public.staff s WHERE s.is_active AND s.deleted_at IS NULL
      UNION ALL
      SELECT u.id, coalesce(a.name, split_part(a.email, '@', 1)), a.email, 'admin'
        FROM public.admin_emails a JOIN auth.users u ON lower(u.email) = lower(a.email)
       WHERE NOT EXISTS (SELECT 1 FROM public.owner_emails o WHERE lower(o.email) = lower(a.email))
    ) c), '[]'::jsonb);
END $$;

CREATE OR REPLACE FUNCTION public.inv_list_permission_rules() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN RETURN inventory.api_list_permission_rules(auth.uid(), auth.jwt() ->> 'email'); END $$;

CREATE OR REPLACE FUNCTION public.inv_set_permission_rule(p_action text, p_role text, p_scope text, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN PERFORM inventory.api_set_permission_rule(auth.uid(), auth.jwt() ->> 'email', p_action, p_role, p_scope, p_reason); END $$;

CREATE OR REPLACE FUNCTION public.inv_list_items() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN RETURN inventory.api_list_items(auth.uid(), auth.jwt() ->> 'email'); END $$;

CREATE OR REPLACE FUNCTION public.inv_unmapped_products() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN RETURN inventory.api_unmapped_products(auth.uid(), auth.jwt() ->> 'email'); END $$;

CREATE OR REPLACE FUNCTION public.inv_update_item(p_item_id uuid, p_name text, p_unit text, p_sku text, p_tracking text, p_stock_enabled boolean, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN PERFORM inventory.api_update_item(auth.uid(), auth.jwt() ->> 'email', p_item_id, p_name, p_unit, p_sku, p_tracking, p_stock_enabled, p_reason); END $$;

CREATE OR REPLACE FUNCTION public.inv_get_settings() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN RETURN inventory.api_get_settings(auth.uid(), auth.jwt() ->> 'email'); END $$;

CREATE OR REPLACE FUNCTION public.inv_audit_log(p_limit integer, p_table text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE d jsonb := inventory.api_audit_log(auth.uid(), auth.jwt() ->> 'email', p_limit, p_table); names jsonb;
BEGIN
  names := public.inv__user_names(ARRAY(SELECT DISTINCT (a ->> 'actor')::uuid FROM jsonb_array_elements(d) a WHERE a ->> 'actor' IS NOT NULL));
  RETURN coalesce((SELECT jsonb_agg(a || jsonb_build_object('actor_user', names -> (a ->> 'actor')) ORDER BY (a ->> 'id')::bigint DESC) FROM jsonb_array_elements(d) a), '[]'::jsonb);
END $$;

REVOKE ALL ON FUNCTION
  public.inv_list_warehouses(), public.inv_warehouse_detail(integer), public.inv_create_warehouse(text, text, integer, text, boolean, text),
  public.inv_edit_warehouse(integer, text, text, integer, text, text), public.inv_set_warehouse_active(integer, boolean, text),
  public.inv_set_warehouse_stock(integer, boolean, text), public.inv_list_assignments(), public.inv_list_candidates(),
  public.inv_list_permission_rules(), public.inv_set_permission_rule(text, text, text, text), public.inv_list_items(),
  public.inv_unmapped_products(), public.inv_update_item(uuid, text, text, text, text, boolean, text), public.inv_get_settings(),
  public.inv_audit_log(integer, text)
FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION
  public.inv_list_warehouses(), public.inv_warehouse_detail(integer), public.inv_create_warehouse(text, text, integer, text, boolean, text),
  public.inv_edit_warehouse(integer, text, text, integer, text, text), public.inv_set_warehouse_active(integer, boolean, text),
  public.inv_set_warehouse_stock(integer, boolean, text), public.inv_list_assignments(), public.inv_list_candidates(),
  public.inv_list_permission_rules(), public.inv_set_permission_rule(text, text, text, text), public.inv_list_items(),
  public.inv_unmapped_products(), public.inv_update_item(uuid, text, text, text, text, boolean, text), public.inv_get_settings(),
  public.inv_audit_log(integer, text)
TO authenticated;

NOTIFY pgrst, 'reload schema';

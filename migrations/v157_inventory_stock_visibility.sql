-- v157: read-only stock visibility for everyone who works with stock, and an Installer role for the warehouse screens.
-- Requires v145-v155 (v156 is independent). Undo: v157_inventory_stock_visibility_undo.sql.
--
--   * New permission action stock.view = "see the stock of EVERY warehouse, read-only". Master Admin: always. Warehouse Manager: on by default (the Master Admin can switch it off); Installer: fixed on,
--     the Master Admin can switch it off per role. It is separate from inventory.view on purpose: inventory.view also decides which DOCUMENTS (GRN, GIN,
--     requests, transfers) and which ledger rows a person sees, and that stays limited to their own warehouses.
--   * Managing is unchanged: every write still needs its own action at the warehouse in question (assigned warehouses only, configured permissions,
--     Master Admin approval rules). A warehouse the person is not assigned to is read-only.
--   * New role 'installer' (derived, nothing to assign): an ACTIVE installer account (public.installers, by e-mail) who holds no higher role.
--     Rights: stock.view, and request.create / transfer.receive at the warehouses they are assigned to (for example their van). Everything else: none.
--     It grants nothing in the Admin dashboard; it is only what the inventory functions let them call from the Installer app.
--   * Read functions now accept stock.view: inv_stock, inv_list_warehouses, inv_warehouse_detail, inv_list_items. Other warehouses' assignment
--     details (people, reasons) are shown only to the Master Admin and to people assigned to that warehouse.
--   * inv_my_access reports can_view_stock; inv_list_candidates also lists installers (people who can be assigned to a warehouse).
-- Nothing here changes a stock balance, ledger row, document, item, warehouse or assignment.

DO $pre$
BEGIN
  IF to_regprocedure('inventory.install_run(uuid,uuid,text,boolean,integer,boolean)') IS NULL
     OR to_regprocedure('inventory.api_list_items(uuid,text)') IS NULL OR to_regclass('inventory.user_permission') IS NULL THEN
    RAISE EXCEPTION 'v157 prerequisites missing' USING HINT = 'Apply v145-v155 first. Nothing was changed.';
  END IF;
END
$pre$;

-- The inventory functions run as inventory_owner: it may read only the installer columns it needs (same pattern as admin_emails).
-- v150 already lets inventory_owner read installers (id, name, is_active) through the policy inv_owner_read; v157 only adds the e-mail column
-- (the installer role is found by e-mail). The policy is created only if it is somehow missing.
GRANT SELECT (email) ON public.installers TO inventory_owner;
DO $p$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'installers' AND policyname = 'inv_owner_read') THEN
    CREATE POLICY inv_owner_read ON public.installers FOR SELECT TO inventory_owner USING (true);
  END IF;
END $p$;

SET LOCAL ROLE inventory_owner;

-- ---- 1. rules: the installer role and the stock.view action ---------------------------------------------
DO $c$
DECLARE r record;
BEGIN
  FOR r IN SELECT conname FROM pg_constraint
            WHERE conrelid = 'inventory.permission_rule'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%master_admin%' LOOP
    EXECUTE format('ALTER TABLE inventory.permission_rule DROP CONSTRAINT %I', r.conname);
  END LOOP;
END
$c$;
ALTER TABLE inventory.permission_rule ADD CONSTRAINT permission_rule_role_check CHECK (role IN ('master_admin', 'warehouse_manager', 'installer'));

INSERT INTO inventory.permission_rule (action, role, scope, configurable, allowed_scopes, note) VALUES
  ('stock.view', 'master_admin',       'all', false, ARRAY['all'],         'Fixed: the Master Admin sees the stock of every warehouse'),
  ('stock.view', 'warehouse_manager',  'all', true,  ARRAY['all', 'none'], 'Read-only stock of every warehouse (v157). Managing stays limited to assigned warehouses.'),
  ('stock.view', 'installer',          'all', false, ARRAY['all'],         'Fixed: an active installer sees the stock of every warehouse, read-only (v157)')
ON CONFLICT (action, role) DO NOTHING;

-- Installer: nothing except reading stock, and requesting / receiving stock at the warehouses they are assigned to (their van).
INSERT INTO inventory.permission_rule (action, role, scope, configurable, allowed_scopes, note)
SELECT a.action, 'installer',
       CASE WHEN a.action IN ('request.create', 'transfer.receive') THEN 'assigned' ELSE 'none' END,
       false,
       CASE WHEN a.action IN ('request.create', 'transfer.receive') THEN ARRAY['assigned'] ELSE ARRAY['none'] END,
       'Installer role (v157)'
  FROM (SELECT DISTINCT action FROM inventory.permission_rule WHERE role = 'master_admin' AND action <> 'stock.view') a
ON CONFLICT (action, role) DO NOTHING;

-- ---- 2. who is an installer -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION inventory.effective_role(p_actor uuid, p_email text) RETURNS text
LANGUAGE plpgsql STABLE SET search_path = '' AS $$
BEGIN
  IF p_actor IS NULL THEN RETURN NULL; END IF;
  IF inventory.is_master(p_email) THEN RETURN 'master_admin'; END IF;
  IF EXISTS (SELECT 1 FROM inventory.role_assignment r
              WHERE r.user_id = p_actor AND r.role = 'warehouse_manager' AND r.ended_at IS NULL)
     AND (public.is_staff() OR EXISTS (SELECT 1 FROM public.admin_emails a WHERE a.email = p_email)) THEN
    RETURN 'warehouse_manager';
  END IF;
  IF p_email IS NOT NULL AND EXISTS (SELECT 1 FROM public.installers i WHERE lower(i.email) = lower(p_email) AND i.is_active IS NOT FALSE) THEN
    RETURN 'installer';
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION inventory.can_stock_view(p_actor uuid, p_email text) RETURNS boolean
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT coalesce((SELECT r.scope = 'all' FROM inventory.permission_rule r
                    WHERE r.action = 'stock.view' AND r.role = inventory.effective_role(p_actor, p_email)), false)
$$;

-- ---- 3. read functions that accept stock.view ------------------------------------------------------------------
CREATE OR REPLACE FUNCTION inventory.api_stock(p_actor uuid, p_email text, p_warehouse_id integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF p_actor IS NULL THEN PERFORM inventory.fail('not_signed_in', 'Sign in to continue.'); END IF;
  IF NOT (inventory.can_stock_view(p_actor, p_email) OR inventory.can(p_actor, p_email, 'inventory.view', p_warehouse_id)) THEN
    PERFORM inventory.fail('forbidden', 'You do not have permission to do this.', jsonb_build_object('action', 'stock.view'));
  END IF;
  PERFORM inventory.require_module(false);
  RETURN coalesce((SELECT jsonb_agg(jsonb_build_object('item_id', b.item_id, 'item', i.name, 'sku', i.sku, 'bucket', b.bucket,
                                                       'transfer_id', b.transfer_id, 'on_hand', b.on_hand) ORDER BY i.name, b.bucket)
                     FROM inventory.balance b JOIN inventory.item i ON i.id = b.item_id
                    WHERE b.warehouse_id = p_warehouse_id AND b.on_hand > 0), '[]'::jsonb);
END $$;

CREATE OR REPLACE FUNCTION inventory.api_list_warehouses(p_actor uuid, p_email text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF p_actor IS NULL THEN PERFORM inventory.fail('not_signed_in', 'Sign in to continue.'); END IF;
  IF inventory.effective_role(p_actor, p_email) IS NULL THEN PERFORM inventory.fail('forbidden', 'You do not have permission to do this.'); END IF;
  RETURN coalesce((SELECT jsonb_agg(inventory.warehouse_json(w.id) ORDER BY w.id) FROM public.warehouses w
                    WHERE inventory.can(p_actor, p_email, 'warehouse.view', w.id) OR inventory.can_stock_view(p_actor, p_email)), '[]'::jsonb);
END $$;

CREATE OR REPLACE FUNCTION inventory.api_warehouse_detail(p_actor uuid, p_email text, p_id integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_master boolean; v_own boolean;
BEGIN
  IF p_actor IS NULL THEN PERFORM inventory.fail('not_signed_in', 'Sign in to continue.'); END IF;
  IF NOT (inventory.can_stock_view(p_actor, p_email) OR inventory.can(p_actor, p_email, 'warehouse.view', p_id)) THEN
    PERFORM inventory.fail('forbidden', 'You do not have permission to do this.', jsonb_build_object('action', 'warehouse.view'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.warehouses w WHERE w.id = p_id) THEN PERFORM inventory.fail('not_found', 'No such warehouse.'); END IF;
  v_master := inventory.effective_role(p_actor, p_email) = 'master_admin';
  -- who works at a warehouse is shown to the Master Admin and to people who work there, not to everyone who may only look at its stock
  v_own := v_master OR inventory.can(p_actor, p_email, 'warehouse.view', p_id);
  RETURN jsonb_build_object(
    'warehouse', inventory.warehouse_json(p_id),
    'children', coalesce((SELECT jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name, 'kind', c.kind, 'is_active', c.is_active) ORDER BY c.name)
                            FROM public.warehouses c WHERE c.parent_id = p_id), '[]'::jsonb),
    'stock', jsonb_build_object(
      'lines', (SELECT count(*) FROM inventory.balance b WHERE b.warehouse_id = p_id AND b.on_hand > 0),
      'available', coalesce((SELECT sum(b.on_hand) FROM inventory.balance b WHERE b.warehouse_id = p_id AND b.bucket = 'available'), 0),
      'in_transit', coalesce((SELECT sum(b.on_hand) FROM inventory.balance b WHERE b.warehouse_id = p_id AND b.bucket = 'in_transit'), 0)),
    'assignments', CASE WHEN NOT v_own THEN '[]'::jsonb ELSE coalesce((SELECT jsonb_agg(jsonb_build_object('id', a.id, 'user_id', a.user_id, 'reason', a.reason, 'assigned_by', a.assigned_by,
                                                                 'assigned_at', a.assigned_at, 'ended_at', a.ended_at, 'ended_by', a.ended_by, 'end_reason', a.end_reason)
                                             ORDER BY a.ended_at IS NOT NULL, a.assigned_at DESC)
                               FROM inventory.warehouse_assignment a
                              WHERE a.warehouse_id = p_id AND (v_master OR a.ended_at IS NULL)), '[]'::jsonb) END,
    'can_manage', inventory.can(p_actor, p_email, 'warehouse.manage'),
    'can_assign', inventory.can(p_actor, p_email, 'warehouse.assign'));
END $$;

CREATE OR REPLACE FUNCTION inventory.api_list_items(p_actor uuid, p_email text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF p_actor IS NULL THEN PERFORM inventory.fail('not_signed_in', 'Sign in to continue.'); END IF;
  IF NOT (inventory.has_any(p_actor, p_email, 'inventory.view') OR inventory.can(p_actor, p_email, 'item.manage') OR inventory.can_stock_view(p_actor, p_email)) THEN
    PERFORM inventory.fail('forbidden', 'You do not have permission to do this.');
  END IF;
  RETURN coalesce((SELECT jsonb_agg(jsonb_build_object(
      'id', i.id, 'product_model_id', i.product_model_id, 'product_name', m.model_name, 'kind', i.kind, 'sku', i.sku, 'name', i.name, 'unit', i.unit,
      'tracking', i.tracking, 'is_active', i.is_active, 'stock_enabled', i.stock_enabled, 'auto_install_deduct', i.auto_install_deduct,
      'on_hand', coalesce((SELECT sum(b.on_hand) FROM inventory.balance b WHERE b.item_id = i.id AND b.bucket = 'available'), 0),
      'has_history', inventory.item_has_history(i.id)) ORDER BY i.name)
    FROM inventory.item i LEFT JOIN public.product_models m ON m.id = i.product_model_id), '[]'::jsonb);
END $$;

CREATE OR REPLACE FUNCTION inventory.api_my_access(p_actor uuid, p_email text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_role text := inventory.effective_role(p_actor, p_email);
BEGIN
  IF p_actor IS NULL THEN PERFORM inventory.fail('not_signed_in', 'Sign in to continue.'); END IF;
  RETURN jsonb_build_object(
    'module_state', inventory.module_state(),
    'role', v_role,
    'can_view_stock', inventory.can_stock_view(p_actor, p_email),
    'permissions', CASE WHEN v_role IS NULL THEN '{}'::jsonb
                        ELSE (SELECT coalesce(jsonb_object_agg(r.action, r.scope), '{}'::jsonb) FROM inventory.permission_rule r WHERE r.role = v_role) END,
    'warehouses', CASE WHEN v_role IS NULL THEN '[]'::jsonb ELSE coalesce((
        SELECT jsonb_agg(jsonb_build_object('id', w.id, 'name', w.name, 'kind', w.kind) ORDER BY w.name)
          FROM public.warehouses w
         WHERE v_role = 'master_admin'
            OR EXISTS (SELECT 1 FROM inventory.warehouse_assignment a
                        WHERE a.user_id = p_actor AND a.warehouse_id = w.id AND a.ended_at IS NULL)), '[]'::jsonb) END);
END $$;

REVOKE ALL ON FUNCTION inventory.can_stock_view(uuid, text) FROM PUBLIC, anon, authenticated, service_role;

RESET ROLE;

-- ---- 4. people who can be assigned to a warehouse: also installers ---------------------------------------------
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
      UNION ALL
      SELECT u.id, coalesce(i.name, split_part(i.email, '@', 1)), i.email, 'installer'
        FROM public.installers i JOIN auth.users u ON lower(u.email) = lower(i.email)
       WHERE i.is_active IS NOT FALSE
         AND NOT EXISTS (SELECT 1 FROM public.owner_emails o WHERE lower(o.email) = lower(i.email))
         AND NOT EXISTS (SELECT 1 FROM public.admin_emails a2 WHERE lower(a2.email) = lower(i.email))
    ) c), '[]'::jsonb);
END $$;

NOTIFY pgrst, 'reload schema';

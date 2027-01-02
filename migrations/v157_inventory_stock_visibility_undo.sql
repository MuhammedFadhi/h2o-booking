-- UNDO of v157_inventory_stock_visibility.sql: restores the previous functions (exact texts of v145/v146/v148/v155) and removes the installer role
-- and the stock.view action. Nothing is deleted except those rule rows; no stock, document, item, warehouse or assignment is touched.

SET LOCAL ROLE inventory_owner;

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
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION inventory.api_stock(p_actor uuid, p_email text, p_warehouse_id integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM inventory.require(p_actor, p_email, 'inventory.view', p_warehouse_id);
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

CREATE OR REPLACE FUNCTION inventory.api_list_items(p_actor uuid, p_email text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF p_actor IS NULL THEN PERFORM inventory.fail('not_signed_in', 'Sign in to continue.'); END IF;
  IF NOT (inventory.has_any(p_actor, p_email, 'inventory.view') OR inventory.can(p_actor, p_email, 'item.manage')) THEN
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
    'permissions', CASE WHEN v_role IS NULL THEN '{}'::jsonb
                        ELSE (SELECT coalesce(jsonb_object_agg(r.action, r.scope), '{}'::jsonb) FROM inventory.permission_rule r WHERE r.role = v_role) END,
    'warehouses', CASE WHEN v_role IS NULL THEN '[]'::jsonb ELSE coalesce((
        SELECT jsonb_agg(jsonb_build_object('id', w.id, 'name', w.name, 'kind', w.kind) ORDER BY w.name)
          FROM public.warehouses w
         WHERE v_role = 'master_admin'
            OR EXISTS (SELECT 1 FROM inventory.warehouse_assignment a
                        WHERE a.user_id = p_actor AND a.warehouse_id = w.id AND a.ended_at IS NULL)), '[]'::jsonb) END);
END $$;

DROP FUNCTION IF EXISTS inventory.can_stock_view(uuid, text);

DELETE FROM inventory.permission_rule WHERE role = 'installer' OR action = 'stock.view';
DO $c$
DECLARE r record;
BEGIN
  FOR r IN SELECT conname FROM pg_constraint
            WHERE conrelid = 'inventory.permission_rule'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%master_admin%' LOOP
    EXECUTE format('ALTER TABLE inventory.permission_rule DROP CONSTRAINT %I', r.conname);
  END LOOP;
END
$c$;
ALTER TABLE inventory.permission_rule ADD CONSTRAINT permission_rule_role_check CHECK (role IN ('master_admin', 'warehouse_manager'));

RESET ROLE;

-- only what v157 added: the e-mail column (the policy and the id/name/is_active grant belong to v150 and stay)
REVOKE SELECT (email) ON public.installers FROM inventory_owner;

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

NOTIFY pgrst, 'reload schema';

-- v156: a "Create Product" permission, and ONE place to create products (with their stock configuration).
-- Requires v133 (admin permissions) and v145-v155 (inventory). Undo: v156_create_product_permission_undo.sql.
--
--   * admin_emails.permissions may now contain 'create_product'. Nobody gets it by default: only the Master Admin grants or revokes it
--     (the existing set-admin-permissions path). It does NOT grant product editing, deletion or pricing.
--   * product_models INSERT policy: Master Admin, or an admin holding create_product who creates a product WITHOUT a price and NOT
--     published to the customer catalogue (the Master Admin sets those afterwards). The old rule (any admin with "settings") is gone, so a
--     direct REST call by anyone else is refused by the database, not just hidden in the screen.
--     UPDATE and DELETE policies (Decision B): Master Admin only, so Create Product and the older "settings" permission grant no edit or delete.
--   * public.create_product_with_stock(): the single creation RPC used by Units & Sales > Products > Add Product. In ONE transaction it creates
--     the H2O product and, when "manage stock" is ticked, its inventory item (SKU, unit, serial tracking, automatic deduction). It can also
--     create an inventory-only item (spare part / filter / consumable) that is not a customer product.
--     Creating an item writes NO stock: no ledger row, no balance, no serial. Quantity stays zero until a posted document changes it.
-- Nothing here changes an existing product, item, warehouse, booking, PIR or document.

DO $pre$
BEGIN
  IF to_regprocedure('public.has_admin_perm(text)') IS NULL OR to_regclass('inventory.item') IS NULL
     OR to_regprocedure('inventory.install_run(uuid,uuid,text,boolean,integer,boolean)') IS NULL THEN
    RAISE EXCEPTION 'v156 prerequisites missing' USING HINT = 'Apply v133 and v145-v155 first. Nothing was changed.';
  END IF;
END
$pre$;

-- ---- 1. the permission key ---------------------------------------------------------------------
ALTER TABLE public.admin_emails DROP CONSTRAINT IF EXISTS admin_emails_permissions_chk;
ALTER TABLE public.admin_emails ADD CONSTRAINT admin_emails_permissions_chk
  CHECK (permissions <@ ARRAY['analytics','reports','team','settings','finance','integrations','create_product']::text[]);

CREATE OR REPLACE FUNCTION public.my_admin_access()
RETURNS json
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM owner_emails WHERE email = auth.jwt() ->> 'email')
      THEN json_build_object(
        'is_owner', true,
        'permissions', ARRAY['analytics','reports','team','settings','finance','integrations','create_product']
      )
    WHEN EXISTS (SELECT 1 FROM admin_emails WHERE email = auth.jwt() ->> 'email')
      THEN json_build_object(
        'is_owner', false,
        'permissions', (SELECT permissions FROM admin_emails WHERE email = auth.jwt() ->> 'email')
      )
    ELSE json_build_object('is_owner', false, 'permissions', ARRAY[]::text[])
  END;
$$;
GRANT EXECUTE ON FUNCTION public.my_admin_access() TO authenticated;

-- ---- 2. product_models: who may insert ----------------------------------------------------------
DROP POLICY IF EXISTS product_models_admin_write ON public.product_models;
CREATE POLICY product_models_admin_write ON public.product_models
  FOR INSERT TO authenticated
  WITH CHECK (
    EXISTS (SELECT 1 FROM public.owner_emails o WHERE o.email = auth.jwt() ->> 'email')
    OR (public.has_admin_perm('create_product') AND price_sar IS NULL AND is_catalogue = false)
  );

-- Editing and deleting products is the Master Admin's alone (the Products screen already says so; "settings" never included Products, see the label in
-- Manage Access). Before v156 the database still let ANY admin holding "settings" update or delete a product through a direct API call; that gap is closed
-- here too. The dashboard's only writers of product_models are the Products screen's save and delete, which are Master-Admin-only.
DROP POLICY IF EXISTS product_models_admin_update ON public.product_models;
CREATE POLICY product_models_admin_update ON public.product_models
  FOR UPDATE TO authenticated
  USING (EXISTS (SELECT 1 FROM public.owner_emails o WHERE o.email = auth.jwt() ->> 'email'))
  WITH CHECK (EXISTS (SELECT 1 FROM public.owner_emails o WHERE o.email = auth.jwt() ->> 'email'));
DROP POLICY IF EXISTS product_models_admin_delete ON public.product_models;
CREATE POLICY product_models_admin_delete ON public.product_models
  FOR DELETE TO authenticated
  USING (EXISTS (SELECT 1 FROM public.owner_emails o WHERE o.email = auth.jwt() ->> 'email'));

-- ---- 3. internal: create the inventory item (no permission check: only the public wrapper below may call it) ----
SET LOCAL ROLE inventory_owner;

CREATE OR REPLACE FUNCTION inventory.api_create_item_with_product(p_actor uuid, p_email text, p_product_model_id uuid, p_kind text,
  p_sku text, p_name text, p_unit text, p_tracking text, p_auto boolean) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_id uuid;
BEGIN
  PERFORM inventory.set_actor(p_actor, p_email, 'Created together with the product');
  INSERT INTO inventory.item (product_model_id, kind, sku, name, unit, tracking, auto_install_deduct, created_by)
  VALUES (p_product_model_id, p_kind, p_sku, p_name, coalesce(nullif(btrim(p_unit), ''), 'pcs'), coalesce(p_tracking, 'none'), coalesce(p_auto, false), p_actor)
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;

REVOKE ALL ON FUNCTION inventory.api_create_item_with_product(uuid, text, uuid, text, text, text, text, text, boolean)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION inventory.api_create_item_with_product(uuid, text, uuid, text, text, text, text, text, boolean) TO postgres;

RESET ROLE;

-- ---- 4. public wrapper: the only creation path ------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.create_product_with_stock(
  p_h2o_product boolean, p_model_name text, p_description text, p_image_url text, p_sort_order integer,
  p_in_stock boolean, p_is_serialized boolean, p_filter_days integer, p_service_days integer, p_warranty_days integer,
  p_price_sar numeric, p_is_catalogue boolean,
  p_manage_stock boolean, p_item_kind text, p_sku text, p_unit text, p_tracking text, p_auto_deduct boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_uid   uuid := auth.uid();
  v_email text := auth.jwt() ->> 'email';
  v_owner boolean;
  v_name  text := btrim(coalesce(p_model_name, ''));
  v_sku   text := btrim(coalesce(p_sku, ''));
  v_pid   uuid;
  v_item  uuid;
  v_kind  text;
  v_track text;
  v_auto  boolean;
  v_con   text;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Sign in to continue.' USING ERRCODE = '28000'; END IF;
  v_owner := EXISTS (SELECT 1 FROM public.owner_emails o WHERE o.email = v_email);
  IF NOT (v_owner OR public.has_admin_perm('create_product')) THEN
    RAISE EXCEPTION 'You do not have permission to create products.' USING ERRCODE = '42501';
  END IF;
  IF v_name = '' OR length(v_name) > 200 THEN RAISE EXCEPTION 'Enter a product name (up to 200 characters).' USING ERRCODE = '22023'; END IF;
  IF coalesce(p_price_sar, 0) < 0 THEN RAISE EXCEPTION 'Enter a valid price.' USING ERRCODE = '22023'; END IF;
  IF NOT v_owner AND (p_price_sar IS NOT NULL OR coalesce(p_is_catalogue, false)) THEN
    RAISE EXCEPTION 'Only the Master Admin sets prices and customer catalogue visibility.' USING ERRCODE = '42501';
  END IF;

  IF coalesce(p_h2o_product, true) THEN
    v_kind  := 'product';
    v_track := CASE WHEN coalesce(p_is_serialized, false) THEN 'serial' ELSE 'none' END;
    IF coalesce(p_manage_stock, false) AND v_sku = '' THEN RAISE EXCEPTION 'Enter a SKU for stock management.' USING ERRCODE = '22023'; END IF;
    -- Automatic deduction: default ON for a serial product; only the Master Admin can choose otherwise at creation.
    v_auto := v_track = 'serial' AND (CASE WHEN v_owner THEN coalesce(p_auto_deduct, true) ELSE true END);
    INSERT INTO public.product_models (model_name, description, image_url, sort_order, in_stock, is_serialized, filter_interval_days,
                                       service_interval_days, warranty_interval_days, price_sar, is_catalogue)
    VALUES (v_name, nullif(btrim(coalesce(p_description, '')), ''), nullif(btrim(coalesce(p_image_url, '')), ''), coalesce(p_sort_order, 999),
            coalesce(p_in_stock, true), coalesce(p_is_serialized, false), coalesce(p_filter_days, 90), coalesce(p_service_days, 365),
            coalesce(p_warranty_days, 730), p_price_sar, coalesce(p_is_catalogue, false))
    RETURNING id INTO v_pid;
    IF coalesce(p_manage_stock, false) THEN
      v_item := inventory.api_create_item_with_product(v_uid, v_email, v_pid, v_kind, v_sku, v_name, p_unit, v_track, v_auto);
    END IF;
  ELSE
    -- Inventory-only item (not sold to customers, no warranty): spare part, filter or consumable.
    v_kind := p_item_kind;
    IF v_kind IS NULL OR v_kind NOT IN ('spare_part', 'filter', 'consumable') THEN
      RAISE EXCEPTION 'Choose spare part, filter or consumable.' USING ERRCODE = '22023';
    END IF;
    IF v_sku = '' THEN RAISE EXCEPTION 'Enter a SKU.' USING ERRCODE = '22023'; END IF;
    v_track := CASE WHEN p_tracking = 'serial' THEN 'serial' ELSE 'none' END;
    v_item := inventory.api_create_item_with_product(v_uid, v_email, NULL, v_kind, v_sku, v_name, p_unit, v_track, false);
  END IF;

  RETURN jsonb_build_object('product_id', v_pid, 'item_id', v_item);
EXCEPTION WHEN unique_violation THEN
  GET STACKED DIAGNOSTICS v_con = CONSTRAINT_NAME;
  IF v_con = 'product_models_model_name_key' THEN RAISE EXCEPTION 'A product with that name already exists.' USING ERRCODE = '23505'; END IF;
  RAISE EXCEPTION 'That SKU is already used by another item.' USING ERRCODE = '23505';
END $$;

REVOKE ALL ON FUNCTION public.create_product_with_stock(boolean, text, text, text, integer, boolean, boolean, integer, integer, integer,
  numeric, boolean, boolean, text, text, text, text, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_product_with_stock(boolean, text, text, text, integer, boolean, boolean, integer, integer, integer,
  numeric, boolean, boolean, text, text, text, text, boolean) TO authenticated;

NOTIFY pgrst, 'reload schema';

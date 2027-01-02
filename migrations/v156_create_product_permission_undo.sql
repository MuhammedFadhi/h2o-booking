-- UNDO of v156_create_product_permission.sql.
-- Refuses while any admin still holds 'create_product' (revoke it first in Manage Access), so no one silently loses a permission.
-- Products and inventory items already created are kept: nothing is deleted.

DO $guard$
BEGIN
  IF EXISTS (SELECT 1 FROM public.admin_emails WHERE 'create_product' = ANY (permissions)) THEN
    RAISE EXCEPTION 'An admin still holds the Create Product permission' USING HINT = 'Revoke it in Manage Access first. Nothing was changed.';
  END IF;
END
$guard$;

DROP FUNCTION IF EXISTS public.create_product_with_stock(boolean, text, text, text, integer, boolean, boolean, integer, integer, integer,
  numeric, boolean, boolean, text, text, text, text, boolean);
SET LOCAL ROLE inventory_owner;   -- the internal function is owned by inventory_owner, so only its owner may drop it
DROP FUNCTION IF EXISTS inventory.api_create_item_with_product(uuid, text, uuid, text, text, text, text, text, boolean);
RESET ROLE;

DROP POLICY IF EXISTS product_models_admin_write ON public.product_models;
CREATE POLICY product_models_admin_write ON public.product_models
  FOR INSERT TO authenticated WITH CHECK (public.has_admin_perm('settings'));

DROP POLICY IF EXISTS product_models_admin_update ON public.product_models;
CREATE POLICY product_models_admin_update ON public.product_models
  FOR UPDATE TO authenticated USING (public.has_admin_perm('settings')) WITH CHECK (public.has_admin_perm('settings'));
DROP POLICY IF EXISTS product_models_admin_delete ON public.product_models;
CREATE POLICY product_models_admin_delete ON public.product_models
  FOR DELETE TO authenticated USING (public.has_admin_perm('settings'));

ALTER TABLE public.admin_emails DROP CONSTRAINT IF EXISTS admin_emails_permissions_chk;
ALTER TABLE public.admin_emails ADD CONSTRAINT admin_emails_permissions_chk
  CHECK (permissions <@ ARRAY['analytics','reports','team','settings','finance','integrations']::text[]);

CREATE OR REPLACE FUNCTION public.my_admin_access()
RETURNS json
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM owner_emails WHERE email = auth.jwt() ->> 'email')
      THEN json_build_object(
        'is_owner', true,
        'permissions', ARRAY['analytics','reports','team','settings','finance','integrations']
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

NOTIFY pgrst, 'reload schema';

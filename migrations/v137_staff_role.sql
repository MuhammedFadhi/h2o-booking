-- Apply to the DEV/STAGING project only, after review. Do NOT run against
-- production without a separate, explicit go-ahead.
-- =============================================================================
-- SA'DA H2O — v137  Staff role (day-to-day sections only)
--
-- A "staff" login is an ordinary Supabase Auth user with a row in public.staff
-- and a list of granted dashboard sections. Because every signed-in user shares
-- the `authenticated` database role, and several older policies are USING (true)
-- for that role, granting is not enough: staff must also be NARROWED. Three
-- layers do that, all of them inert for everybody who is not staff:
--
--   1. staff_limit_*  RESTRICTIVE policies on every public table. They are ANDed
--      with the existing permissive policies, so for a staff account only the
--      table/command pairs in staff_table_sections() remain reachable.
--   2. staff_grant_*  PERMISSIVE policies for exactly those same pairs.
--   3. staff_write_guard trigger. SECURITY DEFINER functions bypass RLS (some,
--      e.g. change_customer_phone, never check the caller), so writes made by a
--      staff session are checked again row by row. Writes made BY triggers
--      (history rows, incentive recompute) are not re-checked.
--
-- staff_table_sections() is the single source of truth for 1-3.
-- No anon access is added, and no existing policy is dropped or changed.
-- NOTE for future migrations: a NEW table needs these policies and the trigger
-- too — re-running this file adds them (it is idempotent).
--
-- Rollback: migrations/rollback/v137_staff_role_rollback.sql (keeps the data).
-- =============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. The staff table
--    user_id has deliberately NO foreign key to auth.users: a deleted staff
--    member's row must stay (deleted_at) so that an access token issued before
--    the deletion is still recognised as staff, and therefore still blocked.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.staff (
  user_id              uuid PRIMARY KEY,
  name                 text NOT NULL,
  email                text NOT NULL,
  phone                text,
  is_active            boolean NOT NULL DEFAULT true,
  sections             text[] NOT NULL DEFAULT ARRAY['bookings','leads','followups','whatsapp','customers']::text[],
  created_by           text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  sessions_revoked_at  timestamptz,
  deleted_at           timestamptz,
  disabled_by_rollback boolean NOT NULL DEFAULT false,
  CONSTRAINT staff_sections_chk CHECK (sections <@ ARRAY[
    'crm_overview','whatsapp','leads','followups','bookings','booking_link',
    'customers','active_units','amc','inspection_reports']::text[])
);
CREATE UNIQUE INDEX IF NOT EXISTS staff_email_live_idx ON public.staff (lower(email)) WHERE deleted_at IS NULL;

ALTER TABLE public.staff ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.staff FROM PUBLIC, anon;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.staff FROM authenticated;
GRANT SELECT ON public.staff TO authenticated;
GRANT ALL ON public.staff TO service_role;
DROP POLICY IF EXISTS staff_team_read ON public.staff;
CREATE POLICY staff_team_read ON public.staff FOR SELECT TO authenticated USING (public.has_admin_perm('team'));
-- No write policy: only the service role (api/admin/user-ops.js) writes.

-- ---------------------------------------------------------------------------
-- 2. Who is calling
-- ---------------------------------------------------------------------------
-- Any staff login, including deactivated / deleted / signed-out ones. An admin
-- or Master Admin is never treated as staff, whatever else is in the table.
CREATE OR REPLACE FUNCTION public.is_staff_account()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT auth.uid() IS NOT NULL
     AND EXISTS (SELECT 1 FROM staff s WHERE s.user_id = auth.uid())
     AND NOT public.is_admin();
$$;

-- An active staff member whose token was issued after the last forced sign-out.
CREATE OR REPLACE FUNCTION public.is_staff()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (
    SELECT 1 FROM staff s
     WHERE s.user_id = auth.uid()
       AND s.is_active AND s.deleted_at IS NULL
       AND (s.sessions_revoked_at IS NULL
            OR COALESCE((auth.jwt() ->> 'iat')::bigint, 0) > floor(extract(epoch FROM s.sessions_revoked_at)))
  ) AND NOT public.is_admin();
$$;

CREATE OR REPLACE FUNCTION public.has_staff_section(p_key text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT public.is_staff()
     AND EXISTS (SELECT 1 FROM staff s WHERE s.user_id = auth.uid() AND p_key = ANY (s.sections));
$$;

-- ---------------------------------------------------------------------------
-- 3. The one table of "which sections need which table"
--    p_op is select | insert | update | delete. NULL/empty = staff never.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.staff_table_sections(p_table text, p_op text)
RETURNS text[] LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE((
    SELECT CASE p_op WHEN 'select' THEN m.sel WHEN 'insert' THEN m.ins WHEN 'update' THEN m.upd ELSE m.del END
    FROM (VALUES
      -- table                  select                                                                 insert                                    update                                    delete
      ('cities',                '{crm_overview,whatsapp,leads,followups,bookings,booking_link,customers,active_units,amc,inspection_reports}'::text[], '{}'::text[], '{}'::text[], '{}'::text[]),
      ('service_regions',       '{crm_overview,whatsapp,leads,followups,bookings,booking_link,customers,active_units,amc,inspection_reports}', '{}', '{}', '{}'),
      ('product_models',        '{crm_overview,whatsapp,leads,followups,bookings,booking_link,customers,active_units,amc,inspection_reports}', '{}', '{}', '{}'),
      ('sms_settings',          '{crm_overview,whatsapp,leads,followups,bookings,booking_link,customers,active_units,amc,inspection_reports}', '{}', '{}', '{}'),
      ('activity_log',          '{}', '{crm_overview,whatsapp,leads,followups,bookings,booking_link,customers,active_units,amc,inspection_reports}', '{}', '{}'),
      ('bookings',              '{bookings,customers,active_units,amc,inspection_reports}',           '{bookings}',                             '{bookings}',                             '{}'),
      ('booking_items',         '{bookings,customers,active_units,inspection_reports}',               '{bookings}',                             '{bookings}',                             '{bookings}'),
      ('availability_slots',    '{bookings}',                                                         '{}',                                     '{bookings}',                             '{}'),
      ('promo_codes',           '{bookings}',                                                         '{}',                                     '{}',                                     '{}'),
      ('installers',            '{bookings,inspection_reports}',                                      '{}',                                     '{}',                                     '{}'),
      ('customers',             '{crm_overview,leads,followups,bookings,customers,active_units,amc,inspection_reports}', '{bookings,customers,active_units}', '{bookings,customers,active_units}', '{}'),
      ('warranties',            '{bookings,customers,active_units,amc,inspection_reports}',           '{bookings,customers,active_units}',      '{bookings,customers,active_units}',      '{}'),
      ('warranty_service_history','{bookings,customers,active_units,amc,inspection_reports}',         '{bookings,customers,active_units}',      '{}',                                     '{}'),
      ('amc_contracts',         '{bookings,customers,active_units,amc}',                              '{amc}',                                  '{amc}',                                  '{}'),
      ('inspection_reports',    '{bookings,customers,inspection_reports}',                            '{inspection_reports}',                   '{inspection_reports}',                   '{}'),
      ('leads',                 '{crm_overview,whatsapp,leads,followups}',                            '{whatsapp,leads}',                       '{whatsapp,leads,followups}',             '{}'),
      ('lead_followups',        '{crm_overview,leads,followups}',                                     '{leads,followups}',                      '{leads,followups}',                      '{leads,followups}'),
      ('customer_followups',    '{crm_overview,leads,followups,customers}',                           '{followups,customers}',                  '{followups,customers}',                  '{followups,customers}'),
      ('whatsapp_followups',    '{crm_overview,whatsapp,leads,followups}',                            '{whatsapp,followups}',                   '{whatsapp,followups}',                   '{whatsapp,followups}'),
      ('whatsapp_conversations','{crm_overview,whatsapp,leads,followups}',                            '{}',                                     '{whatsapp,leads}',                       '{}'),
      ('whatsapp_messages',     '{whatsapp}',                                                         '{}',                                     '{}',                                     '{}'),
      ('whatsapp_quick_replies','{whatsapp}',                                                         '{}',                                     '{}',                                     '{}'),
      ('whatsapp_message_templates','{whatsapp}',                                                     '{}',                                     '{}',                                     '{}')
    ) AS m(tbl, sel, ins, upd, del)
    WHERE m.tbl = p_table
  ), '{}'::text[]);
$$;

CREATE OR REPLACE FUNCTION public.staff_can(p_table text, p_op text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT public.is_staff()
     AND EXISTS (SELECT 1 FROM staff s WHERE s.user_id = auth.uid()
                  AND s.sections && public.staff_table_sections(p_table, p_op));
$$;

-- What the dashboard and the API ask once after sign-in.
CREATE OR REPLACE FUNCTION public.my_staff_access()
RETURNS json LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT json_build_object(
    'is_staff_account', public.is_staff_account(),
    'active',   public.is_staff(),
    'name',     (SELECT s.name FROM staff s WHERE s.user_id = auth.uid()),
    'sections', CASE WHEN public.is_staff()
                     THEN (SELECT s.sections FROM staff s WHERE s.user_id = auth.uid())
                     ELSE ARRAY[]::text[] END
  );
$$;

-- Forced sign-out. Access tokens already issued stop working through
-- sessions_revoked_at; refresh is stopped in the auth schema (hosted Supabase
-- has auth.sessions, the local stand-in only auth.refresh_tokens).
CREATE OR REPLACE FUNCTION public.staff_revoke_sessions(p_user uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  UPDATE staff SET sessions_revoked_at = now(), updated_at = now() WHERE user_id = p_user;
  IF NOT FOUND THEN RAISE EXCEPTION 'No such staff account'; END IF;
  IF to_regclass('auth.sessions') IS NOT NULL THEN
    EXECUTE 'DELETE FROM auth.sessions WHERE user_id = $1' USING p_user;
  ELSE
    EXECUTE 'UPDATE auth.refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL' USING p_user;
  END IF;
END $$;

-- Postgres (and Supabase default privileges) would let anon execute these.
REVOKE ALL ON FUNCTION public.is_staff_account(), public.is_staff(), public.has_staff_section(text),
  public.staff_table_sections(text, text), public.staff_can(text, text), public.my_staff_access(),
  public.staff_revoke_sessions(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_staff_account(), public.is_staff(), public.has_staff_section(text),
  public.staff_table_sections(text, text), public.staff_can(text, text), public.my_staff_access()
  TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.staff_revoke_sessions(uuid) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.staff_revoke_sessions(uuid) TO service_role;

-- ---------------------------------------------------------------------------
-- 4. Write guard (covers SECURITY DEFINER functions, which skip RLS)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.staff_write_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_row_new jsonb;
  v_row_old jsonb;
  k text;
BEGIN
  -- depth > 1 = a write made by another trigger on the caller's behalf
  IF pg_trigger_depth() > 1 OR auth.uid() IS NULL OR NOT public.is_staff_account() THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;

  IF NOT public.staff_can(TG_TABLE_NAME::text, lower(TG_OP)) THEN
    -- change_customer_phone() re-keys a customer's invoices and reports. Allow
    -- that one column to follow the customer, and nothing else.
    IF TG_OP = 'UPDATE' AND TG_TABLE_NAME IN ('invoices', 'inspection_reports')
       AND public.staff_can('customers', 'update')
       AND to_jsonb(NEW) - ARRAY['customer_phone','updated_at'] = to_jsonb(OLD) - ARRAY['customer_phone','updated_at'] THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Your staff account does not have access to this.' USING ERRCODE = '42501';
  END IF;

  -- Completing a booking raises an invoice (finance/ZATCA), which staff never do.
  IF TG_TABLE_NAME = 'bookings' AND TG_OP IN ('INSERT', 'UPDATE') THEN
    v_row_new := to_jsonb(NEW);
    v_row_old := CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) ELSE '{}'::jsonb END;
    IF (v_row_new ->> 'status' = 'completed') IS DISTINCT FROM (COALESCE(v_row_old ->> 'status', '') = 'completed') THEN
      RAISE EXCEPTION 'Staff cannot complete or reopen a completed booking.' USING ERRCODE = '42501';
    END IF;
    FOREACH k IN ARRAY ARRAY['payment_method','invoice_number','invoice_url','invoiced_at',
                             'invoice_not_needed_reason','invoice_not_needed_note','invoice_not_needed_by','invoice_not_needed_at'] LOOP
      IF (v_row_new ->> k) IS DISTINCT FROM (v_row_old ->> k) THEN
        RAISE EXCEPTION 'Staff cannot change invoice or payment details.' USING ERRCODE = '42501';
      END IF;
    END LOOP;
    IF COALESCE(v_row_new ->> 'invoice_not_needed', 'false') IS DISTINCT FROM COALESCE(v_row_old ->> 'invoice_not_needed', 'false') THEN
      RAISE EXCEPTION 'Staff cannot change invoice or payment details.' USING ERRCODE = '42501';
    END IF;
    IF v_row_old ->> 'status' = 'completed' AND (
         (v_row_new ->> 'order_total') IS DISTINCT FROM (v_row_old ->> 'order_total')
      OR (v_row_new ->> 'discount_amount') IS DISTINCT FROM (v_row_old ->> 'discount_amount')
      OR (v_row_new ->> 'promo_code') IS DISTINCT FROM (v_row_old ->> 'promo_code')) THEN
      RAISE EXCEPTION 'Staff cannot change the price of a completed booking.' USING ERRCODE = '42501';
    END IF;
  END IF;

  -- A staff member cannot log an action under somebody else's name.
  IF TG_TABLE_NAME = 'activity_log' AND TG_OP = 'INSERT' THEN
    NEW.actor := auth.jwt() ->> 'email';
  END IF;

  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.staff_write_guard() FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 5. Attach the policies and the guard to every public table
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  r record;
  v_op text;
  v_limit text;
  v_grant text;
BEGIN
  -- A view that runs with its owner's rights would walk around all of this.
  FOR r IN
    SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('v', 'm')
       AND has_table_privilege('authenticated', c.oid, 'SELECT')
       AND NOT COALESCE(c.reloptions::text[] && ARRAY['security_invoker=true','security_invoker=on'], false)
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')
  LOOP
    RAISE EXCEPTION 'v137: view public.% is readable by signed-in users and is not security_invoker — review before applying', r.relname;
  END LOOP;

  FOR r IN
    SELECT c.relname, c.relrowsecurity AS rls,
           pg_has_role(current_user, c.relowner, 'USAGE') AS owned,
           has_table_privilege('authenticated', c.oid, 'SELECT,INSERT,UPDATE,DELETE') AS reachable
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')
     ORDER BY c.relname
  LOOP
    IF NOT r.rls OR NOT r.owned THEN
      IF r.reachable THEN
        RAISE EXCEPTION 'v137: public.% is reachable by signed-in users but cannot be restricted (rls=%, owned=%)', r.relname, r.rls, r.owned;
      END IF;
      CONTINUE;  -- no privileges for signed-in users at all (e.g. customer_otps)
    END IF;

    FOREACH v_op IN ARRAY ARRAY['select', 'insert', 'update', 'delete'] LOOP
      v_limit := format('(SELECT NOT public.is_staff_account()) OR (SELECT public.staff_can(%L, %L))', r.relname, v_op);
      v_grant := format('(SELECT public.staff_can(%L, %L))', r.relname, v_op);
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', 'staff_limit_' || v_op, r.relname);
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', 'staff_grant_' || v_op, r.relname);
      EXECUTE format('CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR %s TO authenticated %s',
        'staff_limit_' || v_op, r.relname, v_op,
        CASE v_op WHEN 'insert' THEN format('WITH CHECK (%s)', v_limit)
                  WHEN 'update' THEN format('USING (%s) WITH CHECK (%s)', v_limit, v_limit)
                  ELSE format('USING (%s)', v_limit) END);
      IF cardinality(public.staff_table_sections(r.relname, v_op)) > 0 THEN
        EXECUTE format('CREATE POLICY %I ON public.%I FOR %s TO authenticated %s',
          'staff_grant_' || v_op, r.relname, v_op,
          CASE v_op WHEN 'insert' THEN format('WITH CHECK (%s)', v_grant)
                    WHEN 'update' THEN format('USING (%s) WITH CHECK (%s)', v_grant, v_grant)
                    ELSE format('USING (%s)', v_grant) END);
      END IF;
    END LOOP;

    EXECUTE format('DROP TRIGGER IF EXISTS staff_write_guard ON public.%I', r.relname);
    EXECUTE format('CREATE TRIGGER staff_write_guard BEFORE INSERT OR UPDATE OR DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.staff_write_guard()', r.relname);
  END LOOP;
END $$;

-- Files: staff may only use the job-photo bucket. (Hosted Supabase enforces
-- this; the local storage stand-in does not evaluate storage policies.)
DO $$
BEGIN
  IF to_regclass('storage.objects') IS NOT NULL THEN
    DROP POLICY IF EXISTS staff_limit_files ON storage.objects;
    CREATE POLICY staff_limit_files ON storage.objects AS RESTRICTIVE FOR ALL TO authenticated
      USING ((SELECT NOT public.is_staff_account())
             OR (bucket_id = 'installation-proofs' AND (SELECT public.has_staff_section('inspection_reports') OR public.has_staff_section('bookings'))))
      WITH CHECK ((SELECT NOT public.is_staff_account())
             OR (bucket_id = 'installation-proofs' AND (SELECT public.has_staff_section('inspection_reports') OR public.has_staff_section('bookings'))));
  END IF;
EXCEPTION WHEN insufficient_privilege THEN
  RAISE WARNING 'v137: could not restrict storage.objects — add the staff_limit_files policy from the Supabase dashboard';
END $$;

-- ---------------------------------------------------------------------------
-- 6. Re-applying after a rollback: let back in the people the rollback locked out
-- ---------------------------------------------------------------------------
UPDATE auth.users u SET banned_until = NULL
  FROM public.staff s
 WHERE s.user_id = u.id AND s.disabled_by_rollback AND s.is_active AND s.deleted_at IS NULL;
UPDATE public.staff SET disabled_by_rollback = false WHERE disabled_by_rollback;

NOTIFY pgrst, 'reload schema';

COMMIT;

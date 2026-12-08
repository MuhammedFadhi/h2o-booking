-- ROLLBACK of v137_staff_role.sql. Lives outside the forward path on purpose.
-- =============================================================================
-- Removes the staff policies, guard and functions. KEEPS public.staff and every
-- row in it, so re-applying v137 restores each person's sections.
--
-- Without v137's restrictive policies a staff login would be an ordinary
-- `authenticated` user and could read whatever older USING (true) policies
-- allow. So this file first LOCKS OUT every staff login (banned, sessions
-- ended). Re-applying v137 lifts the ban for those who were active.
-- A staff access token issued before this runs can still be used until it
-- expires (at most 1 hour) — wait that out if that matters.
--
-- Guarded: refuses to run unless the same session first runs
--   SET app.confirm_rollback = 'v137';
--   psql ... -c "SET app.confirm_rollback = 'v137';" -f v137_staff_role_rollback.sql
-- =============================================================================

DO $$
BEGIN
  IF current_setting('app.confirm_rollback', true) IS DISTINCT FROM 'v137' THEN
    RAISE EXCEPTION 'v137 rollback refused: run SET app.confirm_rollback = ''v137''; in this same session first.';
  END IF;
END $$;

BEGIN;

-- 1. Lock out staff logins
UPDATE public.staff s SET disabled_by_rollback = true
  FROM auth.users u
 WHERE u.id = s.user_id AND s.is_active AND s.deleted_at IS NULL;
UPDATE auth.users u SET banned_until = now() + interval '100 years'
  FROM public.staff s WHERE s.user_id = u.id;
SELECT public.staff_revoke_sessions(user_id) FROM public.staff;

-- 2. Policies and triggers
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT schemaname, tablename, policyname FROM pg_policies
            WHERE schemaname = 'public' AND (policyname LIKE 'staff\_limit\_%' OR policyname LIKE 'staff\_grant\_%') LOOP
    EXECUTE format('DROP POLICY %I ON %I.%I', r.policyname, r.schemaname, r.tablename);
  END LOOP;
  FOR r IN SELECT c.relname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
             JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public' AND t.tgname = 'staff_write_guard' AND NOT t.tgisinternal LOOP
    EXECUTE format('DROP TRIGGER staff_write_guard ON public.%I', r.relname);
  END LOOP;
  IF to_regclass('storage.objects') IS NOT NULL THEN
    DROP POLICY IF EXISTS staff_limit_files ON storage.objects;
  END IF;
END $$;
DROP POLICY IF EXISTS staff_team_read ON public.staff;   -- table stays, service role only

-- 3. Functions
DROP FUNCTION IF EXISTS public.staff_write_guard();
DROP FUNCTION IF EXISTS public.staff_revoke_sessions(uuid);
DROP FUNCTION IF EXISTS public.my_staff_access();
DROP FUNCTION IF EXISTS public.staff_can(text, text);
DROP FUNCTION IF EXISTS public.staff_table_sections(text, text);
DROP FUNCTION IF EXISTS public.has_staff_section(text);
DROP FUNCTION IF EXISTS public.is_staff();
DROP FUNCTION IF EXISTS public.is_staff_account();

NOTIFY pgrst, 'reload schema';

COMMIT;

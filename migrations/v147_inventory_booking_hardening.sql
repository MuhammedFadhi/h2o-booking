-- v147: tightens the permissions on bookings, booking_items and inspection_reports.
--
-- Review gate: it refuses to run unless a reviewer deliberately sets the session flag below. Idempotent (every CREATE is preceded
-- by DROP ... IF EXISTS). Step 0 checks the prerequisites and snapshots every policy this migration replaces, so the undo restores
-- the database's previous state. Apply it only after api/customer-self.js and the customer pages are deployed: customers then read
-- and write through the API instead of the browser's database client.
--
--   Step 1  bookings: one update policy is removed (writes go through the admin, installer and staff policies and the API).
--   Step 2  bookings: installers may change only the columns the PIR flow writes (allow-list trigger).
--   Step 3  booking_items: blanket policies are replaced by admin and installer ones (customers use 'booking-items-add').
--   Step 4  inspection_reports: explicit admin and installer policies replace the open policy (customers use the
--           'reports-list' / 'report-get' actions of api/customer-self.js).
--
-- Tested by scripts/inventory-db/tests/hardening_tests.sql and the real HTTP/browser suites in scripts/inventory-db/realapi.
-- After it is applied and verified, a Master Admin may record the verification (audited) with, as inventory_owner:
--   UPDATE inventory.setting SET booking_hardening_verified_at = now();
-- Only then can inv_set_state(..., install_auto_gin => true) be called.

-- =============================================================================
-- Review gate
-- =============================================================================
DO $gate$
BEGIN
  IF coalesce(current_setting('inventory.v147_reviewed_and_approved', true), '') <> 'YES' THEN
    RAISE EXCEPTION 'v147 is a REVIEW DRAFT and is not approved to run.'
      USING HINT = 'Read the header. Nothing was changed.';
  END IF;
END
$gate$;

-- =============================================================================
-- Step 0. Prerequisites (abort with a clear message, changing nothing) and snapshot of the policies this migration replaces
-- =============================================================================
DO $pre$
DECLARE v_missing text[] := ARRAY[]::text[]; x text;
BEGIN
  FOREACH x IN ARRAY ARRAY['bookings','booking_items','inspection_reports','installers','staff'] LOOP
    IF to_regclass('public.' || x) IS NULL THEN v_missing := v_missing || ('table public.' || x); END IF;
  END LOOP;
  FOREACH x IN ARRAY ARRAY['is_admin()','is_staff_account()','is_installer()'] LOOP
    IF to_regprocedure('public.' || x) IS NULL THEN v_missing := v_missing || ('function public.' || x); END IF;
  END LOOP;
  -- policies on bookings that remain after step 1 and that the booking flows rely on
  FOREACH x IN ARRAY ARRAY['bookings_admin_all','bookings_installer_update'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'bookings' AND policyname = x) THEN
      v_missing := v_missing || ('policy bookings.' || x);
    END IF;
  END LOOP;
  IF array_length(v_missing, 1) IS NOT NULL THEN
    RAISE EXCEPTION 'v147 prerequisites missing: %', array_to_string(v_missing, ', ')
      USING HINT = 'Nothing was changed. Apply the earlier booking migrations first.';
  END IF;
END
$pre$;

-- The snapshot is written ONCE (the first successful run) so that a later re-run cannot overwrite the original state.
DO $snap$
BEGIN
  -- (skipped when an older v147 revision is already in place: a snapshot taken now would record the hardened state, not the original)
  IF to_regclass('public._v147_policy_snapshot') IS NULL
     AND NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_bookings_installer_column_guard' AND NOT tgisinternal) THEN
    CREATE TABLE public._v147_policy_snapshot AS
      SELECT tablename::text AS tbl, policyname::text AS policyname, cmd::text AS cmd, permissive::text AS permissive,
             roles::text[] AS roles, qual, with_check, now() AS taken_at
        FROM pg_policies
       WHERE schemaname = 'public'
         AND ((tablename = 'bookings'           AND policyname IN ('bookings update all'))
           OR (tablename = 'booking_items'      AND policyname IN ('booking_items_auth_all', 'booking_items_anon_read', 'booking_items_anon_insert',
                                                                    'booking_items_admin_all', 'booking_items_installer_read'))
           OR (tablename = 'inspection_reports' AND policyname IN ('inspection_reports open', 'reports_admin_all', 'reports_installer_all', 'reports_anon_read')));
    ALTER TABLE public._v147_policy_snapshot ENABLE ROW LEVEL SECURITY;      -- no policy: browser roles see nothing
    REVOKE ALL ON public._v147_policy_snapshot FROM PUBLIC, anon, authenticated, service_role;
  END IF;
END
$snap$;

-- =============================================================================
-- Step 1. bookings: remove the broad UPDATE policy
-- =============================================================================
DROP POLICY IF EXISTS "bookings update all" ON public.bookings;
-- Remaining UPDATE paths (all already present): bookings_admin_all, bookings_installer_claim,
-- bookings_installer_update, staff_grant_update (+ the RESTRICTIVE staff_limit_update).

-- =============================================================================
-- Step 2. bookings: installers may change only the PIR columns
--         Allow-list, so a column added later is protected by default.
-- =============================================================================
CREATE OR REPLACE FUNCTION public.bookings_installer_column_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$   -- public.is_admin() resolves its tables through the caller's path
DECLARE
  v_changed text[];
  v_allowed constant text[] := ARRAY['status', 'proof_photo_url', 'proof_qr_url', 'proof_qr_code', 'completed_by',
                                     'completed_at', 'installed_at', 'latitude', 'longitude', 'location_updated_by',
                                     'location_updated_at', 'installer_id'];
BEGIN
  -- only constrain a plain signed-in installer: admins, staff (their own restrictive policies),
  -- the service role and database owners are not affected
  IF current_user <> 'authenticated' OR public.is_admin() OR public.is_staff_account() THEN RETURN NEW; END IF;
  IF OLD.installer_id IS NOT DISTINCT FROM auth.uid() OR (OLD.installer_id IS NULL AND NEW.installer_id = auth.uid()) THEN
    SELECT array_agg(n.key) INTO v_changed
      FROM jsonb_each(to_jsonb(NEW)) n JOIN jsonb_each(to_jsonb(OLD)) o USING (key)
     WHERE n.value IS DISTINCT FROM o.value;
    IF v_changed IS NOT NULL AND EXISTS (SELECT 1 FROM unnest(v_changed) c WHERE c <> ALL (v_allowed)) THEN
      RAISE EXCEPTION 'installers may not change these booking fields: %',
        (SELECT string_agg(c, ', ') FROM unnest(v_changed) c WHERE c <> ALL (v_allowed));
    END IF;
    IF NEW.installer_id IS DISTINCT FROM OLD.installer_id AND NOT (OLD.installer_id IS NULL AND NEW.installer_id = auth.uid()) THEN
      RAISE EXCEPTION 'an installer may only claim an unassigned booking for themselves';
    END IF;
    IF NEW.status IS DISTINCT FROM OLD.status AND NEW.status NOT IN ('installed', 'in_progress') THEN
      RAISE EXCEPTION 'an installer may only move a booking to installed or in_progress';
    END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_bookings_installer_column_guard ON public.bookings;
CREATE TRIGGER trg_bookings_installer_column_guard BEFORE UPDATE ON public.bookings
  FOR EACH ROW EXECUTE FUNCTION public.bookings_installer_column_guard();

-- =============================================================================
-- Step 3. booking_items: replace the blanket policies
--
-- The customer pages (customer/book.html, customer/portal.html) send the basket to api/customer-self.js, action 'booking-items-add'
-- (service role; ONE validated batch for a brand-new, unassigned booking, and only the customer's own booking when a token is sent).
-- Admin / installer / staff policies are unchanged apart from dropping the blanket authenticated policy.
-- DEPLOY ORDER (matters): 1) api/customer-self.js, 2) the two customer pages, 3) this migration. A cached old page that still
-- inserts directly then fails to save items (the booking itself is still created with its product summary).
-- =============================================================================
DROP POLICY IF EXISTS booking_items_auth_all ON public.booking_items;
DROP POLICY IF EXISTS booking_items_admin_all ON public.booking_items;
CREATE POLICY booking_items_admin_all ON public.booking_items FOR ALL TO authenticated
  USING (public.is_admin()) WITH CHECK (public.is_admin());
DROP POLICY IF EXISTS booking_items_installer_read ON public.booking_items;
-- An installer sees the lines of (a) their own bookings and (b) the unassigned upcoming bookings of the available pool, exactly the
-- bookings they can already see (v22 bookings_installer_read, v23 bookings_installer_browse_available): the installer portal shows the
-- product lines on every card ("what to load in the van") including the pool, and found while testing the real portal.
CREATE POLICY booking_items_installer_read ON public.booking_items FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.bookings b WHERE b.id = booking_items.booking_id
                  AND (b.installer_id = auth.uid() OR (b.installer_id IS NULL AND b.status = 'upcoming' AND public.is_installer()))));
-- (staff accounts keep their own staff_grant_* / staff_limit_* policies from v137; they are not touched here)
DROP POLICY IF EXISTS booking_items_anon_read ON public.booking_items;     -- customer reads go through /api/customer-self (service key)
DROP POLICY IF EXISTS booking_items_anon_insert ON public.booking_items;   -- customer writes go through 'booking-items-add'
DROP FUNCTION IF EXISTS public.booking_items_first_batch_ok(uuid);         -- rev 2 helper, never applied anywhere

-- =============================================================================
-- Step 4. inspection_reports: replace the open policy by explicit ones
--   * reports_admin_all      Admins (is_admin()) keep full access.
--   * reports_installer_all  an installer reads and writes only their own reports, and only for a booking that is theirs.
--   * staff_grant_* / staff_limit_* are untouched.
--   * reports_anon_read is dropped where it exists. The customer portal lists, opens and prints a customer's own reports through
--     /api/customer-self ('reports-list', 'report-get'; the phone comes from the verified token). The policy is part of the snapshot,
--     so the undo puts it back wherever it existed. DEPLOY ORDER: API, then customer pages, then this migration.
-- =============================================================================
DROP POLICY IF EXISTS reports_admin_all ON public.inspection_reports;
CREATE POLICY reports_admin_all ON public.inspection_reports FOR ALL TO authenticated
  USING (public.is_admin()) WITH CHECK (public.is_admin());
DROP POLICY IF EXISTS reports_installer_all ON public.inspection_reports;
CREATE POLICY reports_installer_all ON public.inspection_reports FOR ALL TO authenticated
  USING (installer_id = auth.uid())
  WITH CHECK (installer_id = auth.uid()
              AND EXISTS (SELECT 1 FROM public.bookings b WHERE b.id = inspection_reports.booking_id AND b.installer_id = auth.uid()));
DROP POLICY IF EXISTS "inspection_reports open" ON public.inspection_reports;
DROP POLICY IF EXISTS reports_anon_read ON public.inspection_reports;   -- a no-op where it does not exist; customer reads go through /api/customer-self

NOTIFY pgrst, 'reload schema';

-- ROLLBACK: run v147_inventory_booking_hardening_undo.sql. It restores the policies from public._v147_policy_snapshot (the database's
-- own state before this migration ran), drops the policies and trigger created here, and drops the snapshot. If the snapshot is missing
-- (an older revision was applied) it falls back to the repository-defined policies.

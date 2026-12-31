-- v147 UNDO (rev 5): puts the booking / booking-item / inspection-report permissions back EXACTLY as they were before v147 ran.
-- Idempotent. Touches only policies, one trigger, one function and the snapshot table. No data, no inventory objects.
--
-- HOW: v147 step 0 stored every policy it replaces in public._v147_policy_snapshot (first run only). This script drops the
-- policies and trigger that v147 created, recreates the snapshot policies word for word, then drops the snapshot. A policy that
-- did not exist before v147 is therefore NOT recreated.
-- FALLBACK: if the snapshot is missing (an earlier v147 revision was applied) it restores the repository-defined state instead.
--
-- WARNING: this restores the permissions v147 replaced (see the v147 header). Use it only to back out a faulty v147.
-- Customer pages that use api/customer-self.js 'booking-items-add' keep working (service role). Old cached pages that insert
-- booking_items directly work again.
--
-- Gate: SET inventory.v147_undo_approved = 'YES';  (session setting, same pattern as v147)
DO $gate$
BEGIN
  IF coalesce(current_setting('inventory.v147_undo_approved', true), '') <> 'YES' THEN
    RAISE EXCEPTION 'v147 undo is not approved to run.' USING HINT = 'Set inventory.v147_undo_approved = YES for this session. Nothing was changed.';
  END IF;
END
$gate$;

-- 0. Safety: with the policies re-opened, automatic installation GIN must not stay enabled or "verified".
--    inventory.setting belongs to inventory_owner; if this role cannot become inventory_owner the step only warns, and the
--    operator must run as inventory_owner:  UPDATE inventory.setting SET install_auto_gin = false, booking_hardening_verified_at = NULL;
DO $safety$
BEGIN
  IF to_regclass('inventory.setting') IS NOT NULL THEN
    BEGIN
      SET LOCAL ROLE inventory_owner;
      UPDATE inventory.setting SET install_auto_gin = false, booking_hardening_verified_at = NULL
       WHERE install_auto_gin OR booking_hardening_verified_at IS NOT NULL;
      RESET ROLE;
    EXCEPTION WHEN insufficient_privilege THEN
      RESET ROLE;
      RAISE NOTICE 'Could not clear install_auto_gin / booking_hardening_verified_at (not permitted for this role). Do it manually as inventory_owner BEFORE using the system.';
    END;
  END IF;
END
$safety$;

-- 1. Remove everything v147 created (also the policies it replaced; they come back from the snapshot below)
DROP TRIGGER IF EXISTS trg_bookings_installer_column_guard ON public.bookings;
DROP FUNCTION IF EXISTS public.bookings_installer_column_guard();
DROP POLICY IF EXISTS booking_items_admin_all ON public.booking_items;
DROP POLICY IF EXISTS booking_items_installer_read ON public.booking_items;
DROP POLICY IF EXISTS reports_admin_all ON public.inspection_reports;
DROP POLICY IF EXISTS reports_installer_all ON public.inspection_reports;

-- 2. Restore the previous state
DO $restore$
DECLARE r record; v_sql text;
BEGIN
  IF to_regclass('public._v147_policy_snapshot') IS NOT NULL THEN
    FOR r IN SELECT * FROM public._v147_policy_snapshot ORDER BY tbl, policyname LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', r.policyname, r.tbl);
      v_sql := format('CREATE POLICY %I ON public.%I AS %s FOR %s TO %s', r.policyname, r.tbl, r.permissive, r.cmd, array_to_string(r.roles, ', '));
      IF r.qual IS NOT NULL THEN v_sql := v_sql || ' USING (' || r.qual || ')'; END IF;
      IF r.with_check IS NOT NULL THEN v_sql := v_sql || ' WITH CHECK (' || r.with_check || ')'; END IF;
      EXECUTE v_sql;
    END LOOP;
    DROP TABLE public._v147_policy_snapshot;
    RAISE NOTICE 'v147 undo: policies restored from the snapshot';
  ELSE
    RAISE NOTICE 'v147 undo: no snapshot found, restoring the repository-defined policies';
    DROP POLICY IF EXISTS "bookings update all" ON public.bookings;
    CREATE POLICY "bookings update all" ON public.bookings FOR UPDATE USING (true) WITH CHECK (true);
    DROP POLICY IF EXISTS booking_items_anon_read ON public.booking_items;
    DROP POLICY IF EXISTS booking_items_anon_insert ON public.booking_items;
    DROP POLICY IF EXISTS booking_items_auth_all ON public.booking_items;
    CREATE POLICY booking_items_anon_read   ON public.booking_items FOR SELECT TO anon USING (true);
    CREATE POLICY booking_items_anon_insert ON public.booking_items FOR INSERT TO anon WITH CHECK (true);
    CREATE POLICY booking_items_auth_all    ON public.booking_items FOR ALL TO authenticated USING (true) WITH CHECK (true);
    DROP POLICY IF EXISTS "inspection_reports open" ON public.inspection_reports;
    CREATE POLICY "inspection_reports open" ON public.inspection_reports FOR ALL USING (true) WITH CHECK (true);
    CREATE POLICY reports_installer_all ON public.inspection_reports FOR ALL TO authenticated
      USING (installer_id = auth.uid()) WITH CHECK (installer_id = auth.uid());
    CREATE POLICY reports_admin_all ON public.inspection_reports FOR ALL TO authenticated
      USING (public.is_admin()) WITH CHECK (public.is_admin());
    DROP POLICY IF EXISTS reports_anon_read ON public.inspection_reports;
    CREATE POLICY reports_anon_read ON public.inspection_reports FOR SELECT TO anon USING (status = 'submitted');
  END IF;
END
$restore$;

NOTIFY pgrst, 'reload schema';

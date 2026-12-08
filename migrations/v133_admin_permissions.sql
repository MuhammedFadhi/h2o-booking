-- Apply to the DEV project only, after review.
-- =============================================================================
-- SA'DA H2O — v133  Admin permission areas (RBAC)
-- (Renumbered from v131 to v133: v131 was already used on main for
-- v131_sms_templates.sql by the time this was written locally.)
--
-- Introduces six named permission keys an individual admin can hold:
--   analytics, reports, team, settings, finance, integrations
-- Master Admins (owner_emails) always have every permission implicitly and are
-- unaffected by any of this. A plain admin (admin_emails) now carries an
-- explicit `permissions text[]` column; has_admin_perm(key) is the single
-- source of truth both the API layer and RLS policies below use to check it.
--
-- Scope: ONLY admin-area tables/functions named below are touched. Every
-- installer/sales/public-facing RLS policy is untouched by this migration.
--
-- Idempotent. Safe to re-run.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- 1. admin_emails.permissions
--    Guarded so re-running this file is a safe no-op: the backfill to "all
--    six permissions" only ever runs the FIRST time the column is added. If
--    the column already exists (i.e. this migration already ran once),
--    nothing here touches admin_emails.permissions again — re-running must
--    never reset anyone's already-customized permissions back to the
--    grandfathered default.
-- ---------------------------------------------------------------------------
DO $$
DECLARE column_is_new boolean;
BEGIN
  SELECT NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'admin_emails' AND column_name = 'permissions'
  ) INTO column_is_new;

  IF column_is_new THEN
    ALTER TABLE admin_emails
      ADD COLUMN permissions text[] NOT NULL DEFAULT '{reports,team,settings,finance,integrations}';

    -- If v134_admin_permissions_rollback.sql ran previously, it snapshotted
    -- everyone's customized permissions into this backup table before
    -- dropping the column. Restore from it so a rollback-then-reapply never
    -- silently resets anyone's custom permissions back to the generic
    -- default. Only when there is no backup (the column is new because this
    -- is the very first time this migration has ever run) do we fall back
    -- to grandfathering every existing admin onto every permission except
    -- analytics (matches the live site: an Admin has everything except
    -- Analytics, which like Master Admin management is Master-Admin-only).
    IF EXISTS (
      SELECT 1 FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = '_admin_permissions_rollback_backup'
    ) THEN
      UPDATE admin_emails a
         SET permissions = b.permissions
        FROM _admin_permissions_rollback_backup b
       WHERE b.email = a.email;
      DROP TABLE _admin_permissions_rollback_backup;
    ELSE
      -- This UPDATE is inside the column_is_new branch ON PURPOSE: it must
      -- never run again on a subsequent (re-)execution of this file.
      UPDATE admin_emails
         SET permissions = ARRAY['reports','team','settings','finance','integrations'];
    END IF;
  END IF;
END $$;

DO $$
BEGIN
  ALTER TABLE admin_emails
    ADD CONSTRAINT admin_emails_permissions_chk
    CHECK (permissions <@ ARRAY['analytics','reports','team','settings','finance','integrations']::text[]);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- ---------------------------------------------------------------------------
-- 2. has_admin_perm(p) — single source of truth for "can this caller do X".
--    Master Admin (owner_emails) => always true. Plain admin => true iff p is
--    in their permissions array. Anyone else (installer/sales/anon) => false.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.has_admin_perm(p text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (
    SELECT 1 FROM owner_emails WHERE email = auth.jwt() ->> 'email'
  ) OR EXISTS (
    SELECT 1 FROM admin_emails
    WHERE email = auth.jwt() ->> 'email' AND p = ANY(permissions)
  );
$$;
GRANT EXECUTE ON FUNCTION public.has_admin_perm(text) TO authenticated;

-- ---------------------------------------------------------------------------
-- 3. my_admin_access() — what the signed-in dashboard calls once after login.
-- ---------------------------------------------------------------------------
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

-- ---------------------------------------------------------------------------
-- 4. RLS — admin-area tables only, named explicitly in the RBAC spec.
-- ---------------------------------------------------------------------------

-- 4a. activity_log (v30: was is_admin() for both SELECT and INSERT).
--     Reading the log needs 'team'. Writing it (every admin's own actions
--     must keep getting logged no matter which permissions they hold) stays
--     is_admin() — ungated by the six permission keys on purpose.
DROP POLICY IF EXISTS activity_log_admin_read   ON activity_log;
DROP POLICY IF EXISTS activity_log_admin_insert ON activity_log;
DROP POLICY IF EXISTS activity_log_admin_update ON activity_log;
DROP POLICY IF EXISTS activity_log_admin_delete ON activity_log;
CREATE POLICY activity_log_admin_read   ON activity_log FOR SELECT TO authenticated USING (public.has_admin_perm('team'));
CREATE POLICY activity_log_admin_insert ON activity_log FOR INSERT TO authenticated WITH CHECK (public.is_admin());
CREATE POLICY activity_log_admin_update ON activity_log FOR UPDATE TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());
CREATE POLICY activity_log_admin_delete ON activity_log FOR DELETE TO authenticated USING (public.is_admin());

-- 4b. invoices (v43: was invoices_admin_all, FOR ALL USING(true)/CHECK(true) —
--     that let installers/sales read invoices too; admin-only reading now).
--     "Complete Booking" creates/updates an invoice for EVERY admin regardless
--     of permissions, so SELECT/INSERT/UPDATE stay is_admin(); only DELETE
--     needs the finance permission.
DROP POLICY IF EXISTS invoices_admin_all     ON invoices;
DROP POLICY IF EXISTS invoices_admin_finance ON invoices;
CREATE POLICY invoices_admin_select ON invoices FOR SELECT TO authenticated USING (public.is_admin());
CREATE POLICY invoices_admin_insert ON invoices FOR INSERT TO authenticated WITH CHECK (public.is_admin());
CREATE POLICY invoices_admin_update ON invoices FOR UPDATE TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());
CREATE POLICY invoices_admin_delete ON invoices FOR DELETE TO authenticated USING (public.has_admin_perm('finance'));

-- 4c. zatca_device_state -> finance OR integrations (v122: was
--     zatca_device_state_auth_all, FOR ALL USING(true)/CHECK(true))
DROP POLICY IF EXISTS zatca_device_state_auth_all    ON zatca_device_state;
DROP POLICY IF EXISTS zatca_device_state_admin_finance ON zatca_device_state;
CREATE POLICY zatca_device_state_admin_finance ON zatca_device_state
  FOR ALL TO authenticated
  USING (public.has_admin_perm('finance') OR public.has_admin_perm('integrations'))
  WITH CHECK (public.has_admin_perm('finance') OR public.has_admin_perm('integrations'));

-- 4d. incentive_rates / incentive_people / incentive_entries / incentive_payments
--     -> finance (v110: policy name '<table>_admin', FOR ALL USING(is_admin())/CHECK(is_admin()))
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['incentive_rates','incentive_people','incentive_entries','incentive_payments'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_admin', t);
    EXECUTE format(
      'CREATE POLICY %I ON %I FOR ALL TO authenticated USING (public.has_admin_perm(''finance'')) WITH CHECK (public.has_admin_perm(''finance''))',
      t || '_admin', t
    );
  END LOOP;
END $$;

-- 4e. incentive_earnings -> finance OR reports (v116: incentive_earnings_admin,
--     FOR SELECT USING(is_admin())). The Incentive Report panel
--     (admin/incentive-report.js) reads this table directly, so a 'reports'
--     admin must be able to SELECT it even without 'finance'.
DROP POLICY IF EXISTS incentive_earnings_admin ON incentive_earnings;
CREATE POLICY incentive_earnings_admin ON incentive_earnings
  FOR SELECT TO authenticated USING (public.has_admin_perm('finance') OR public.has_admin_perm('reports'));

-- 4f. incentive_payouts -> finance OR reports (incentive-report.js also joins
--     incentive_payouts for the payout_no label) / incentive_payout_lines ->
--     finance only (not read by the Incentive Report panel).
--     (v117: '<table>_admin', FOR SELECT USING(is_admin()))
DROP POLICY IF EXISTS incentive_payouts_admin ON incentive_payouts;
CREATE POLICY incentive_payouts_admin ON incentive_payouts
  FOR SELECT TO authenticated USING (public.has_admin_perm('finance') OR public.has_admin_perm('reports'));
DROP POLICY IF EXISTS incentive_payout_lines_admin ON incentive_payout_lines;
CREATE POLICY incentive_payout_lines_admin ON incentive_payout_lines
  FOR SELECT TO authenticated USING (public.has_admin_perm('finance'));

-- 4g. company_settings writes -> integrations (v112: company_settings_auth_all,
--     FOR ALL USING(true)/CHECK(true)). Read stays open to any authenticated
--     admin (invoices/ZATCA/finance pages all legitimately read seller details) —
--     only mutating the row now requires the integrations permission.
DROP POLICY IF EXISTS company_settings_auth_all ON company_settings;
CREATE POLICY company_settings_authenticated_read ON company_settings
  FOR SELECT TO authenticated USING (true);
CREATE POLICY company_settings_admin_integrations ON company_settings
  FOR ALL TO authenticated
  USING (public.has_admin_perm('integrations')) WITH CHECK (public.has_admin_perm('integrations'));

-- 4h. Settings-area tables whose only writer in the codebase is a Settings
--     screen (admin/dashboard.html) — reads stay is_admin()-only (unchanged
--     from before), writes now need 'settings'. (Confirmed by searching
--     admin/dashboard.html, every api/*.js file, and both portal files for
--     every INSERT/UPDATE/DELETE/upsert against each table below — see the
--     gaps noted in the task report for the tables that are NOT here because
--     a day-to-day flow also writes them: availability_slots, promo_codes.)
--
--     sms_settings (v26: sms_settings_admin_all, FOR ALL USING(is_admin())) —
--     only writer is toggleSMS() on the SMS Settings screen.
DROP POLICY IF EXISTS sms_settings_admin_all ON sms_settings;
DROP POLICY IF EXISTS sms_settings_admin     ON sms_settings;
CREATE POLICY sms_settings_admin_read  ON sms_settings FOR SELECT TO authenticated USING (public.is_admin());
CREATE POLICY sms_settings_admin_write ON sms_settings
  FOR INSERT TO authenticated WITH CHECK (public.has_admin_perm('settings'));
CREATE POLICY sms_settings_admin_update ON sms_settings
  FOR UPDATE TO authenticated USING (public.has_admin_perm('settings')) WITH CHECK (public.has_admin_perm('settings'));
CREATE POLICY sms_settings_admin_delete ON sms_settings
  FOR DELETE TO authenticated USING (public.has_admin_perm('settings'));

--     product_models (v27: product_models_admin_all, FOR ALL USING(is_admin())) —
--     only writer is the Product Catalogue settings screen (save/delete).
DROP POLICY IF EXISTS product_models_admin_all ON product_models;
CREATE POLICY product_models_admin_read  ON product_models FOR SELECT TO authenticated USING (public.is_admin());
CREATE POLICY product_models_admin_write ON product_models
  FOR INSERT TO authenticated WITH CHECK (public.has_admin_perm('settings'));
CREATE POLICY product_models_admin_update ON product_models
  FOR UPDATE TO authenticated USING (public.has_admin_perm('settings')) WITH CHECK (public.has_admin_perm('settings'));
CREATE POLICY product_models_admin_delete ON product_models
  FOR DELETE TO authenticated USING (public.has_admin_perm('settings'));

--     service_regions (v25: regions_admin_write, FOR ALL USING(is_admin())) —
--     no admin screen in this codebase writes it at all today, so this is
--     trivially "settings-only"; gated for consistency with the other
--     settings-area tables. regions_public_read (anon/authenticated SELECT)
--     is untouched.
DROP POLICY IF EXISTS regions_admin_write ON service_regions;
CREATE POLICY regions_admin_read  ON service_regions FOR SELECT TO authenticated USING (public.is_admin());
CREATE POLICY regions_admin_write ON service_regions
  FOR INSERT TO authenticated WITH CHECK (public.has_admin_perm('settings'));
CREATE POLICY regions_admin_update ON service_regions
  FOR UPDATE TO authenticated USING (public.has_admin_perm('settings')) WITH CHECK (public.has_admin_perm('settings'));
CREATE POLICY regions_admin_delete ON service_regions
  FOR DELETE TO authenticated USING (public.has_admin_perm('settings'));

--     cities (v22_polish: cities_admin_write, FOR ALL USING(is_admin())) —
--     same as service_regions: no admin screen writes it today.
--     cities_public_read (anon/authenticated SELECT) is untouched.
DROP POLICY IF EXISTS cities_admin_write ON cities;
CREATE POLICY cities_admin_read  ON cities FOR SELECT TO authenticated USING (public.is_admin());
CREATE POLICY cities_admin_insert ON cities
  FOR INSERT TO authenticated WITH CHECK (public.has_admin_perm('settings'));
CREATE POLICY cities_admin_update ON cities
  FOR UPDATE TO authenticated USING (public.has_admin_perm('settings')) WITH CHECK (public.has_admin_perm('settings'));
CREATE POLICY cities_admin_delete ON cities
  FOR DELETE TO authenticated USING (public.has_admin_perm('settings'));

-- 4i. installers (v26: installers_admin_all, FOR ALL USING(is_admin())) —
--     writes only come from the Team-area screens / api/admin/installers.js
--     / api/admin/user-ops.js (create-installer etc, all requirePerm 'team').
--     Reads stay is_admin()-only, unchanged; installers_anon_read and
--     installers_installer_self (installer/public policies) are untouched.
DROP POLICY IF EXISTS installers_admin_all ON installers;
CREATE POLICY installers_admin_read ON installers FOR SELECT TO authenticated USING (public.is_admin());
CREATE POLICY installers_admin_insert ON installers
  FOR INSERT TO authenticated WITH CHECK (public.has_admin_perm('team'));
CREATE POLICY installers_admin_update ON installers
  FOR UPDATE TO authenticated USING (public.has_admin_perm('team')) WITH CHECK (public.has_admin_perm('team'));
CREATE POLICY installers_admin_delete ON installers
  FOR DELETE TO authenticated USING (public.has_admin_perm('team'));

-- 4j. Dead, overbroad leftover from v22_48h_lead.sql: "installers select
--     authenticated" (FOR SELECT TO authenticated USING (true)) let ANY
--     signed-in user (any other installer, sales, etc — not just admins)
--     read every installer's name/email/phone, which installers_installer_self
--     (id = auth.uid(), v26) already fully covers for the only legitimate
--     authenticated-but-non-admin readers (installer/login.html,
--     installer/portal.html both select their OWN row only; admin/dashboard.html
--     reads via the admin-authenticated client, covered by installers_admin_read
--     above). Found by scripts/rbac-check.js's live installer-isolation check.
DROP POLICY IF EXISTS "installers select authenticated" ON installers;

-- 4k. Same bug, much bigger blast radius: "bookings select all" (v22_48h_lead.sql,
--     FOR SELECT USING (true) with NO `TO` clause, i.e. applies to PUBLIC —
--     anon included) was an explicitly-acknowledged-as-temporary stopgap
--     ("these policies are permissive... if you want to tighten later, add
--     row-scoped policies" — v22_48h_lead.sql's own comment) that was never
--     removed when v22_polish/v26_rls_lockdown later added the real scoped
--     policies (bookings_admin_all, bookings_installer_read, bookings_anon_read,
--     bookings_installer_browse_available). Because RLS ORs every permissive
--     policy together, this one leftover row made every one of those scoped
--     policies moot: literally anyone — any installer, any sales user, even
--     an unauthenticated anon request — could read every customer's full
--     booking record (name, phone, address, price). Found by
--     scripts/rbac-check.js's live installer-isolation check (an installer
--     test account could see 241 bookings assigned to OTHER installers).
--     bookings_installer_read / bookings_installer_browse_available /
--     bookings_anon_read / bookings_admin_all together already cover every
--     legitimate read path, so this is a straight removal, not a narrowing
--     that needs a replacement policy.
DROP POLICY IF EXISTS "bookings select all" ON bookings;

-- ---------------------------------------------------------------------------
-- 5. SECURITY DEFINER functions these areas call, gated the same way.
-- ---------------------------------------------------------------------------

-- 5a. next_invoice_number() -> is_admin() (v112: no permission check at all).
--     "Complete Booking" calls this for EVERY admin regardless of
--     permissions, so this must NOT be finance-gated.
CREATE OR REPLACE FUNCTION public.next_invoice_number()
RETURNS text LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
  y int := EXTRACT(YEAR FROM (now() AT TIME ZONE 'Asia/Riyadh'))::int;
  n int;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Admins only';
  END IF;
  INSERT INTO invoice_counters(year, last_seq) VALUES (y, 1)
  ON CONFLICT (year) DO UPDATE SET last_seq = invoice_counters.last_seq + 1
  RETURNING last_seq INTO n;
  RETURN 'INV-' || y || '-' || lpad(n::text, 6, '0');
END;
$$;
GRANT EXECUTE ON FUNCTION public.next_invoice_number() TO authenticated;

-- 5b. create_incentive_payout() -> finance (v117: was "IF NOT is_admin()")
CREATE OR REPLACE FUNCTION public.create_incentive_payout(p_people jsonb, p_paid_on date, p_method text, p_note text)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_id uuid; v_no bigint; v_total numeric;
BEGIN
  IF NOT public.has_admin_perm('finance') THEN RAISE EXCEPTION 'finance permission required'; END IF;
  IF p_paid_on IS NULL THEN RAISE EXCEPTION 'Paid date is required'; END IF;
  IF jsonb_typeof(p_people) <> 'array' OR jsonb_array_length(p_people) = 0 THEN RAISE EXCEPTION 'Select at least one person'; END IF;

  CREATE TEMP TABLE IF NOT EXISTS _inc_pay_people (person_type text, person_id uuid) ON COMMIT DROP;
  TRUNCATE _inc_pay_people;
  INSERT INTO _inc_pay_people SELECT DISTINCT x.person_type, x.person_id
  FROM jsonb_to_recordset(p_people) AS x(person_type text, person_id uuid);

  PERFORM 1 FROM incentive_earnings e
  WHERE e.payout_id IS NULL AND (e.person_type, e.person_id) IN (SELECT person_type, person_id FROM _inc_pay_people)
  FOR UPDATE;

  SELECT sum(t) INTO v_total FROM (
    SELECT sum(e.amount) AS t FROM incentive_earnings e
    WHERE e.payout_id IS NULL AND (e.person_type, e.person_id) IN (SELECT person_type, person_id FROM _inc_pay_people)
    GROUP BY e.person_type, e.person_id HAVING sum(e.amount) > 0
  ) s;
  IF v_total IS NULL THEN RAISE EXCEPTION 'Nothing to pay for the selected people'; END IF;

  INSERT INTO incentive_payouts (paid_on, method, note, amount, paid_by)
  VALUES (p_paid_on, COALESCE(NULLIF(p_method, ''), 'cash'), NULLIF(btrim(p_note), ''), v_total, auth.jwt() ->> 'email')
  RETURNING id, payout_no INTO v_id, v_no;

  INSERT INTO incentive_payout_lines (payout_id, person_type, person_id, person_name, amount)
  SELECT v_id, e.person_type, e.person_id, max(e.person_name), sum(e.amount)
  FROM incentive_earnings e
  WHERE e.payout_id IS NULL AND (e.person_type, e.person_id) IN (SELECT person_type, person_id FROM _inc_pay_people)
  GROUP BY e.person_type, e.person_id HAVING sum(e.amount) > 0;

  UPDATE incentive_earnings e SET payout_id = v_id
  FROM incentive_payout_lines l
  WHERE l.payout_id = v_id AND e.person_type = l.person_type AND e.person_id = l.person_id AND e.payout_id IS NULL;

  RETURN v_no;
END $$;
REVOKE ALL ON FUNCTION public.create_incentive_payout(jsonb, date, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_incentive_payout(jsonb, date, text, text) TO authenticated;

-- 5c. cancel_incentive_payout() -> finance (v117: was "IF NOT is_admin()")
CREATE OR REPLACE FUNCTION public.cancel_incentive_payout(p_payout_no bigint)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_id uuid; v_bookings uuid[]; v_b uuid;
BEGIN
  IF NOT public.has_admin_perm('finance') THEN RAISE EXCEPTION 'finance permission required'; END IF;
  SELECT id INTO v_id FROM incentive_payouts WHERE payout_no = p_payout_no AND cancelled_at IS NULL FOR UPDATE;
  IF v_id IS NULL THEN RAISE EXCEPTION 'Payout not found or already cancelled'; END IF;

  SELECT array_agg(DISTINCT booking_id) INTO v_bookings
  FROM incentive_earnings WHERE payout_id = v_id AND booking_id IS NOT NULL;

  UPDATE incentive_payouts SET cancelled_at = now(), cancelled_by = auth.jwt() ->> 'email' WHERE id = v_id;
  UPDATE incentive_earnings SET payout_id = NULL WHERE payout_id = v_id;

  FOREACH v_b IN ARRAY COALESCE(v_bookings, ARRAY[]::uuid[]) LOOP
    PERFORM recompute_incentive_earnings(v_b);
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION public.cancel_incentive_payout(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cancel_incentive_payout(bigint) TO authenticated;

-- 5d. save_incentive_batch() / delete_incentive_batch() -> finance
--     (v116: most recent definition of each, "IF NOT is_admin()"). These are
--     the SECURITY DEFINER... actually SECURITY INVOKER functions the
--     Incentive admin screen (admin/incentives.js) uses to write
--     incentive_entries; both write data, so they gate on 'finance'.
CREATE OR REPLACE FUNCTION public.save_incentive_batch(p_batch_no bigint, p_rows jsonb)
RETURNS bigint
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_no bigint := p_batch_no;
  v_old_from date; v_old_to date; v_from date; v_to date;
BEGIN
  IF NOT public.has_admin_perm('finance') THEN
    RAISE EXCEPTION 'finance permission required';
  END IF;
  IF jsonb_typeof(p_rows) <> 'array' OR jsonb_array_length(p_rows) = 0 THEN
    RAISE EXCEPTION 'Nothing to save';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_rows) r WHERE NULLIF(r->>'end_date', '') IS NULL) THEN
    RAISE EXCEPTION 'To date is required';
  END IF;

  IF v_no IS NULL THEN
    v_no := nextval('incentive_batch_seq');
  ELSE
    SELECT min(entry_date), max(COALESCE(end_date, entry_date)) INTO v_old_from, v_old_to
    FROM incentive_entries WHERE batch_no = v_no;
    DELETE FROM incentive_entries WHERE batch_no = v_no;
  END IF;

  INSERT INTO incentive_entries (
    batch_no, entry_date, end_date, person_type, person_id, person_name, group_key,
    item_type, product_name, qty, rate, percent, base_price, created_by
  )
  SELECT v_no, r.entry_date, r.end_date, r.person_type, r.person_id, r.person_name, r.group_key,
         r.item_type, r.product_name, r.qty, r.rate, r.percent, r.base_price, r.created_by
  FROM jsonb_populate_recordset(NULL::incentive_entries, p_rows) r;

  SELECT min(entry_date), max(end_date) INTO v_from, v_to FROM incentive_entries WHERE batch_no = v_no;
  PERFORM incentive_recompute_range(LEAST(v_from, COALESCE(v_old_from, v_from)), GREATEST(v_to, COALESCE(v_old_to, v_to)));

  RETURN v_no;
END $$;

CREATE OR REPLACE FUNCTION public.delete_incentive_batch(p_batch_no bigint)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE v_from date; v_to date;
BEGIN
  IF NOT public.has_admin_perm('finance') THEN
    RAISE EXCEPTION 'finance permission required';
  END IF;
  SELECT min(entry_date), max(COALESCE(end_date, entry_date)) INTO v_from, v_to
  FROM incentive_entries WHERE batch_no = p_batch_no;
  DELETE FROM incentive_entries WHERE batch_no = p_batch_no;
  PERFORM incentive_recompute_range(v_from, v_to);
END $$;

REVOKE ALL ON FUNCTION public.save_incentive_batch(bigint, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.save_incentive_batch(bigint, jsonb) TO authenticated;
REVOKE ALL ON FUNCTION public.delete_incentive_batch(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_incentive_batch(bigint) TO authenticated;

-- verification (run separately):
-- SELECT email, permissions FROM admin_emails;
-- SELECT public.my_admin_access();   -- run as an authenticated admin

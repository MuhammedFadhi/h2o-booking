-- Apply to the DEV project only, after review.
-- =============================================================================
-- SA'DA H2O — v134 ROLLBACK (renumbered from v131) — reverses v133_admin_permissions.sql exactly,
-- restoring every policy/function to its pre-v131 definition and dropping the
-- new column/functions.
--
-- THIS IS DESTRUCTIVE: it drops the `permissions` column, `has_admin_perm()`
-- and `my_admin_access()`, and reverts every RBAC-aware policy this
-- migration touched back to the old is_admin()-only version. Running it by
-- accident (e.g. a migration runner that doesn't distinguish "_rollback"
-- files from forward ones) would silently revert the whole RBAC feature.
--
-- Safety guard: this file refuses to run at all unless the SAME session
-- that runs it has explicitly set app.confirm_rollback = 'v134' first — not
-- a prompt (SQL files can't interactively ask), but a value no ordinary
-- migration runner or "run this file" tool would ever set by accident. Each
-- separate CLI/psql invocation is its own session, so this only works if the
-- SET statement runs in the SAME connection as the rest of this file —
-- either prepend it to a local copy of this file, or (psql) run:
--   psql ... -c "SET app.confirm_rollback = 'v134';" -f v134_admin_permissions_rollback.sql
-- on a single connection (psql's -c and -f on one invocation share a session).
-- Wrapped in one transaction: if anything after this point fails, nothing
-- here is left half-reverted.
-- =============================================================================

DO $$
BEGIN
  IF current_setting('app.confirm_rollback', true) IS DISTINCT FROM 'v134' THEN
    RAISE EXCEPTION 'v134 rollback refused: run SET app.confirm_rollback = ''v134''; in this same session first. This is deliberate — see the header comment.';
  END IF;
END $$;

BEGIN;

-- ---------------------------------------------------------------------------
-- 5. Restore SECURITY DEFINER / INVOKER functions to their pre-v131 bodies.
-- ---------------------------------------------------------------------------

-- 5d. save_incentive_batch() / delete_incentive_batch() -> back to is_admin()
DROP FUNCTION IF EXISTS public.save_incentive_batch(bigint, jsonb);
CREATE OR REPLACE FUNCTION save_incentive_batch(p_batch_no bigint, p_rows jsonb)
RETURNS bigint
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_no bigint := p_batch_no;
  v_old_from date; v_old_to date; v_from date; v_to date;
BEGIN
  IF NOT is_admin() THEN
    RAISE EXCEPTION 'Admins only';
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

DROP FUNCTION IF EXISTS public.delete_incentive_batch(bigint);
CREATE OR REPLACE FUNCTION delete_incentive_batch(p_batch_no bigint)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE v_from date; v_to date;
BEGIN
  IF NOT is_admin() THEN
    RAISE EXCEPTION 'Admins only';
  END IF;
  SELECT min(entry_date), max(COALESCE(end_date, entry_date)) INTO v_from, v_to
  FROM incentive_entries WHERE batch_no = p_batch_no;
  DELETE FROM incentive_entries WHERE batch_no = p_batch_no;
  PERFORM incentive_recompute_range(v_from, v_to);
END $$;

REVOKE ALL ON FUNCTION save_incentive_batch(bigint, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION save_incentive_batch(bigint, jsonb) TO authenticated;
REVOKE ALL ON FUNCTION delete_incentive_batch(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION delete_incentive_batch(bigint) TO authenticated;

-- 5c / 5b. cancel_incentive_payout() / create_incentive_payout() -> back to is_admin()
CREATE OR REPLACE FUNCTION public.next_invoice_number()
RETURNS text LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
  y int := EXTRACT(YEAR FROM (now() AT TIME ZONE 'Asia/Riyadh'))::int;
  n int;
BEGIN
  INSERT INTO invoice_counters(year, last_seq) VALUES (y, 1)
  ON CONFLICT (year) DO UPDATE SET last_seq = invoice_counters.last_seq + 1
  RETURNING last_seq INTO n;
  RETURN 'INV-' || y || '-' || lpad(n::text, 6, '0');
END;
$$;
GRANT EXECUTE ON FUNCTION public.next_invoice_number() TO authenticated;

CREATE OR REPLACE FUNCTION public.create_incentive_payout(p_people jsonb, p_paid_on date, p_method text, p_note text)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_id uuid; v_no bigint; v_total numeric;
BEGIN
  IF NOT is_admin() THEN RAISE EXCEPTION 'Admins only'; END IF;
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

CREATE OR REPLACE FUNCTION public.cancel_incentive_payout(p_payout_no bigint)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_id uuid; v_bookings uuid[]; v_b uuid;
BEGIN
  IF NOT is_admin() THEN RAISE EXCEPTION 'Admins only'; END IF;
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

-- ---------------------------------------------------------------------------
-- 4. Restore RLS policies to their pre-v131 definitions.
-- ---------------------------------------------------------------------------

-- 4i. installers
DROP POLICY IF EXISTS installers_admin_read   ON installers;
DROP POLICY IF EXISTS installers_admin_insert ON installers;
DROP POLICY IF EXISTS installers_admin_update ON installers;
DROP POLICY IF EXISTS installers_admin_delete ON installers;
CREATE POLICY installers_admin_all ON installers FOR ALL TO authenticated USING (is_admin()) WITH CHECK (is_admin());

-- 4h. Settings-area tables: cities, service_regions, product_models, sms_settings
DROP POLICY IF EXISTS cities_admin_read   ON cities;
DROP POLICY IF EXISTS cities_admin_insert ON cities;
DROP POLICY IF EXISTS cities_admin_update ON cities;
DROP POLICY IF EXISTS cities_admin_delete ON cities;
CREATE POLICY cities_admin_write ON cities FOR ALL TO authenticated USING (is_admin()) WITH CHECK (is_admin());

DROP POLICY IF EXISTS regions_admin_read   ON service_regions;
DROP POLICY IF EXISTS regions_admin_write  ON service_regions;
DROP POLICY IF EXISTS regions_admin_update ON service_regions;
DROP POLICY IF EXISTS regions_admin_delete ON service_regions;
CREATE POLICY regions_admin_write ON service_regions FOR ALL TO authenticated USING (is_admin()) WITH CHECK (is_admin());

DROP POLICY IF EXISTS product_models_admin_read   ON product_models;
DROP POLICY IF EXISTS product_models_admin_write  ON product_models;
DROP POLICY IF EXISTS product_models_admin_update ON product_models;
DROP POLICY IF EXISTS product_models_admin_delete ON product_models;
CREATE POLICY product_models_admin_all ON product_models FOR ALL TO authenticated USING (is_admin()) WITH CHECK (is_admin());

DROP POLICY IF EXISTS sms_settings_admin_read   ON sms_settings;
DROP POLICY IF EXISTS sms_settings_admin_write  ON sms_settings;
DROP POLICY IF EXISTS sms_settings_admin_update ON sms_settings;
DROP POLICY IF EXISTS sms_settings_admin_delete ON sms_settings;
CREATE POLICY sms_settings_admin_all ON sms_settings FOR ALL TO authenticated USING (is_admin()) WITH CHECK (is_admin());

-- 4g. company_settings
DROP POLICY IF EXISTS company_settings_authenticated_read  ON company_settings;
DROP POLICY IF EXISTS company_settings_admin_integrations  ON company_settings;
CREATE POLICY company_settings_auth_all ON company_settings
  FOR ALL TO authenticated USING (true) WITH CHECK (true);

-- 4f. incentive_payouts / incentive_payout_lines
DROP POLICY IF EXISTS incentive_payouts_admin ON incentive_payouts;
CREATE POLICY incentive_payouts_admin ON incentive_payouts
  FOR SELECT TO authenticated USING (public.is_admin());
DROP POLICY IF EXISTS incentive_payout_lines_admin ON incentive_payout_lines;
CREATE POLICY incentive_payout_lines_admin ON incentive_payout_lines
  FOR SELECT TO authenticated USING (public.is_admin());

-- 4e. incentive_earnings
DROP POLICY IF EXISTS incentive_earnings_admin ON incentive_earnings;
CREATE POLICY incentive_earnings_admin ON incentive_earnings
  FOR SELECT TO authenticated USING (public.is_admin());

-- 4d. incentive_rates / incentive_people / incentive_entries / incentive_payments
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['incentive_rates','incentive_people','incentive_entries','incentive_payments'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_admin', t);
    EXECUTE format(
      'CREATE POLICY %I ON %I FOR ALL TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin())',
      t || '_admin', t
    );
  END LOOP;
END $$;

-- 4c. zatca_device_state
DROP POLICY IF EXISTS zatca_device_state_admin_finance ON zatca_device_state;
CREATE POLICY zatca_device_state_auth_all ON zatca_device_state
  FOR ALL TO authenticated USING (true) WITH CHECK (true);

-- 4b. invoices
DROP POLICY IF EXISTS invoices_admin_select ON invoices;
DROP POLICY IF EXISTS invoices_admin_insert ON invoices;
DROP POLICY IF EXISTS invoices_admin_update ON invoices;
DROP POLICY IF EXISTS invoices_admin_delete ON invoices;
CREATE POLICY invoices_admin_all ON invoices
  FOR ALL TO authenticated USING (true) WITH CHECK (true);

-- 4a. activity_log
DROP POLICY IF EXISTS activity_log_admin_read   ON activity_log;
DROP POLICY IF EXISTS activity_log_admin_insert ON activity_log;
DROP POLICY IF EXISTS activity_log_admin_update ON activity_log;
DROP POLICY IF EXISTS activity_log_admin_delete ON activity_log;
CREATE POLICY activity_log_admin_read   ON activity_log FOR SELECT TO authenticated USING (is_admin());
CREATE POLICY activity_log_admin_insert ON activity_log FOR INSERT TO authenticated WITH CHECK (is_admin());

-- ---------------------------------------------------------------------------
-- 3 & 2. Drop the new functions.
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.my_admin_access();
DROP FUNCTION IF EXISTS public.has_admin_perm(text);

-- ---------------------------------------------------------------------------
-- 1. Drop the permissions column (and its CHECK constraint, dropped with it).
--    Before dropping, snapshot every admin's CURRENT (possibly customized)
--    permissions into a backup table. If v133 is re-applied later, it
--    restores from this snapshot instead of grandfathering everyone back
--    onto the generic 5-permission default — so a rollback-then-reapply
--    rehearsal (or a real rollback-then-fix-forward-again in production)
--    never silently discards an admin's custom permission set.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS _admin_permissions_rollback_backup (
  email text PRIMARY KEY,
  permissions text[] NOT NULL,
  saved_at timestamptz NOT NULL DEFAULT now()
);
TRUNCATE _admin_permissions_rollback_backup;
INSERT INTO _admin_permissions_rollback_backup (email, permissions)
  SELECT email, permissions FROM admin_emails;

ALTER TABLE admin_emails DROP COLUMN IF EXISTS permissions;

COMMIT;

-- Apply to the DEV/STAGING project only, after review. Do NOT run against
-- production without a separate, explicit go-ahead — see the Phase 5
-- integration report for why.
-- =============================================================================
-- SA'DA H2O — v135  Tighten anon RLS on bookings/customers/warranties/
-- warranty_service_history
--
-- Production inspection (read-only, via authenticated wrangler/supabase CLI)
-- found these policies live right now:
--   bookings:   "Customers read own bookings" / bookings_anon_read   (SELECT, USING (true))
--               "Customers update own bookings" / bookings_anon_update (UPDATE, USING (true))
--   customers:  "Customers can read own record" / customers_anon_read (SELECT, USING (true))
--               "Customers can update own record" / customers_anon_update (UPDATE, USING (true))
--               "Allow delete customers" (DELETE, USING (true), no TO clause — applies to EVERY role)
--   warranties: warranties_anon_read (SELECT, USING (true))
--   warranty_service_history: wsh_anon_read (SELECT, USING (true))
--
-- USING (true) means "every row", full stop — there's no way for RLS alone
-- to know which customer an anon REST caller is, since that identity lives
-- entirely in api/otp.js's HMAC-signed token, outside Postgres. Any anon
-- caller can therefore read or update ANY customer's booking, read or update
-- ANY customer's name/phone/address, read ANY customer's warranty/service
-- history, and (customers only) delete ANY customer record outright.
--
-- Fix: drop every anon/no-TO-clause SELECT/UPDATE/DELETE policy on these four
-- tables. The already-scoped anon INSERT policies (bookings_anon_insert,
-- customers_anon_insert, "Customers can insert own record",
-- warranties_anon_insert) are UNCHANGED — creating a new row for yourself was
-- never the problem. All authenticated-role policies (admin/installer
-- access) are UNCHANGED.
--
-- What replaces the dropped read/update capability for legitimate customers:
-- api/customer-self.js — verifies the same HMAC token api/otp.js issues,
-- then uses the service role (which bypasses RLS) but manually enforces the
-- phone/customer_id match in code. See that file for the full action list.
--
-- Idempotent. Safe to re-run.
-- =============================================================================

BEGIN;

-- bookings
DROP POLICY IF EXISTS "Customers read own bookings" ON public.bookings;
DROP POLICY IF EXISTS "Customers update own bookings" ON public.bookings;
DROP POLICY IF EXISTS bookings_anon_read ON public.bookings;
DROP POLICY IF EXISTS bookings_anon_update ON public.bookings;

-- customers
DROP POLICY IF EXISTS "Customers can read own record" ON public.customers;
DROP POLICY IF EXISTS "Customers can update own record" ON public.customers;
DROP POLICY IF EXISTS "Allow delete customers" ON public.customers;
DROP POLICY IF EXISTS customers_anon_read ON public.customers;
DROP POLICY IF EXISTS customers_anon_update ON public.customers;
-- Local Postgres bootstrap only (not seen on the real Supabase dump) — an
-- even broader PUBLIC/ALL-commands catch-all than the production policies.
DROP POLICY IF EXISTS "customers open" ON public.customers;

-- warranties
DROP POLICY IF EXISTS warranties_anon_read ON public.warranties;

-- warranty_service_history
DROP POLICY IF EXISTS wsh_anon_read ON public.warranty_service_history;

COMMIT;

-- verification (run separately):
--   SELECT tablename, policyname, roles, cmd, qual
--   FROM pg_policies
--   WHERE tablename IN ('bookings','customers','warranties','warranty_service_history')
--   ORDER BY tablename, policyname;
-- Expect: no remaining policy on these four tables with `roles` including
-- '{anon}' (or empty/PUBLIC) for SELECT/UPDATE/DELETE — only the *_insert
-- ones and the authenticated/admin ones should remain.

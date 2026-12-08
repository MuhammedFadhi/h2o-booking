-- Apply to the DEV project only, after review.
-- =============================================================================
-- SA'DA H2O — v132  customer_otps table
--
-- api/otp.js (send/verify actions) already assumes this table exists —
-- it upserts a row per phone with a hashed code, and reads it back during
-- verify. The local Postgres bootstrap never created it, so 'send' has been
-- silently swallowing its own upsert error (supabase-js call result wasn't
-- checked) and still returning 200 OK, while 'verify' always failed with
-- "No code issued" right after. This migration just adds the missing table
-- so that code path actually works, locally and in dev/prod alike.
--
-- Only ever written/read by the SERVICE ROLE (api/otp.js's admin client) —
-- anon/authenticated have no business ever touching OTP hashes directly, so
-- RLS is enabled with zero policies and the table's grant is explicitly
-- revoked from both, the same deliberate "RLS-on/no-policies/REVOKE ALL"
-- pattern already used for sales_users (migrations/v51_sales_users.sql).
--
-- Idempotent. Safe to re-run.
-- =============================================================================

CREATE TABLE IF NOT EXISTS customer_otps (
  phone      text PRIMARY KEY,
  code_hash  text NOT NULL,
  expires_at timestamptz NOT NULL,
  attempts   int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE customer_otps ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON customer_otps FROM anon, authenticated;

-- This table didn't exist when local-backend/setup/004_schema_grants.sql's
-- one-time "GRANT ALL ON ALL TABLES IN SCHEMA public" bootstrap ran, so
-- service_role never actually got a grant on it - BYPASSRLS alone does not
-- substitute for a table-level GRANT, so api/otp.js's upsert (and select,
-- update, delete) would fail with "permission denied for table
-- customer_otps" despite RLS being irrelevant to a bypassrls role. Without
-- this, api/otp.js's unchecked upsert() result silently swallows that
-- error and 'send' still returns 200 OK, while 'verify' always fails right
-- after with "No code issued" - the exact bug this whole migration exists
-- to fix stays half-fixed without this grant too.
GRANT ALL ON customer_otps TO service_role;

-- verification (run separately):
-- SELECT * FROM customer_otps LIMIT 1;

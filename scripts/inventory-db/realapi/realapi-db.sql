-- Additive objects the isolated real-API stack needs. ISOLATED DATABASE ONLY (run through guard.sql by setup-realapi.ps1).
-- Nothing here is part of the product migrations. It does not touch any public table.
-- The login role's password is set separately by setup-realapi.ps1 (never in this file).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'h2o_authenticator') THEN
    CREATE ROLE h2o_authenticator LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE;
  END IF;
END $$;
GRANT anon, authenticated, service_role TO h2o_authenticator;
GRANT USAGE ON SCHEMA public, auth TO h2o_authenticator;

CREATE TABLE IF NOT EXISTS auth.refresh_tokens (
  token       text PRIMARY KEY,
  user_id     uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  revoked_at  timestamptz
);
CREATE INDEX IF NOT EXISTS refresh_tokens_user_id_idx ON auth.refresh_tokens(user_id);
GRANT SELECT, INSERT, UPDATE, DELETE ON auth.refresh_tokens TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON auth.users TO service_role;

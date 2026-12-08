-- LOCAL-ONLY replication of Supabase's own project-bootstrap grants, which
-- are NOT part of the repo's migrations (migrations only add RLS policies
-- on top of an assumed pre-existing broad grant). Real Supabase projects
-- grant anon/authenticated/service_role blanket table/sequence/function
-- access in `public`, then rely on RLS policies alone to restrict rows.
SET ROLE h2o_owner;

GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
GRANT ALL ON ALL TABLES IN SCHEMA public TO anon, authenticated, service_role;
GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO anon, authenticated, service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO anon, authenticated, service_role;

ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT ALL ON TABLES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;

-- installers: narrow anon back down to id/name/is_active. The blanket
-- "GRANT ALL ON ALL TABLES ... TO anon" above would otherwise leave anon
-- able to read every installer's phone/email through installers_anon_read
-- (RLS qual true, needed for the public "installer name" join on the
-- customer portal) -- real Supabase projects never had the full-table grant
-- undo this column restriction, since migrations/v26_rls_lockdown.sql's own
-- REVOKE/GRANT already assumes a narrower starting grant than this file's
-- blanket one. Keep in sync with that migration's intent.
REVOKE ALL ON installers FROM anon;
GRANT SELECT (id, name, is_active) ON installers TO anon;

RESET ROLE;

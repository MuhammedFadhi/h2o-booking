-- LOCAL-ONLY. Applied once against h2o_booking before the repo's real schema.
-- All four are "trusted" extensions in PG13+, installable without superuser
-- by a role with CREATE on the target schema.
SET ROLE h2o_owner;
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
RESET ROLE;

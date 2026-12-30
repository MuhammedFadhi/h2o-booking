-- v145: inventory module foundation (part 1 of 2; part 2 is v146).
--
-- WHAT THIS DOES
--   * A private schema "inventory", owned by a NO-LOGIN role "inventory_owner" that has
--     almost no rights on any H2O table. Browser roles (anon, authenticated) and
--     service_role get NO access to the schema: they can only call the thin
--     public.inv_* wrapper functions, which take no "actor" argument (the actor is
--     auth.uid() from the verified session).
--   * Module settings. The module is OFF. The automatic installation GIN switch is OFF
--     and cannot be turned on until a hardening review is recorded (see v147, review-only).
--   * Warehouse Manager role rows and generic many-to-many user <-> warehouse assignments.
--   * A configurable permission-rule table (defaults are PROPOSED, pending management).
--   * An append-only audit log with triggers.
--   * An ADDITIVE extension of public.warehouses (kind, parent, active, stock_enabled, code).
--     Existing rows keep their names and ids. kind is left NULL (unclassified): a
--     warehouse cannot be stock-enabled until someone with authority classifies it.
--     Structural columns can only be changed through inventory_owner-owned functions.
--
-- WHAT THIS DOES NOT DO
--   No documents, no stock movement, no screens, no booking/PIR observer, no change to
--   any existing function, policy or table other than the additive warehouses columns,
--   one guard trigger on warehouses and a few policies/grants scoped TO inventory_owner (read: warehouses,
--   product_models, owner_emails, admin_emails; update of the structure columns of warehouses).
--
-- Apply to the DEV database first; run on live only when this goes live. Requires v139
-- (warehouses), v92 (owner_emails), v137 (staff, is_staff). Undo: v145_..._undo.sql
-- (apply v146's undo first). PostgreSQL 15 or later.

-- =============================================================================
-- 0. Prerequisite and dependency checks (fail early with a clear list)
-- =============================================================================
DO $pre$
DECLARE
  v_missing text[] := ARRAY[]::text[];
  x text;
BEGIN
  IF current_setting('server_version_num')::int < 150000 THEN
    v_missing := v_missing || ('PostgreSQL 15+ (found ' || current_setting('server_version') || ')');
  END IF;
  FOREACH x IN ARRAY ARRAY['warehouses','product_models','owner_emails','admin_emails','staff','installers','bookings'] LOOP
    IF to_regclass('public.' || x) IS NULL THEN v_missing := v_missing || ('table public.' || x); END IF;
  END LOOP;
  FOREACH x IN ARRAY ARRAY['public.is_admin()','public.is_staff()','auth.uid()','auth.jwt()'] LOOP
    IF to_regprocedure(x) IS NULL THEN v_missing := v_missing || ('function ' || x); END IF;
  END LOOP;
  IF to_regclass('public.warehouses') IS NOT NULL THEN
    FOREACH x IN ARRAY ARRAY['id','name','created_at'] LOOP
      IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                      WHERE table_schema='public' AND table_name='warehouses' AND column_name=x) THEN
        v_missing := v_missing || ('column public.warehouses.' || x);
      END IF;
    END LOOP;
  END IF;
  IF NOT (SELECT rolsuper OR rolcreaterole FROM pg_roles WHERE rolname = current_user) THEN
    v_missing := v_missing || ('role ' || current_user || ' needs CREATEROLE to create inventory_owner');
  END IF;
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'inventory')
     AND (SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 'inventory') <> 'inventory_owner' THEN
    v_missing := v_missing || 'schema "inventory" already exists and is not owned by inventory_owner';
  END IF;
  IF array_length(v_missing, 1) > 0 THEN
    RAISE EXCEPTION 'v145 prerequisites missing: %', array_to_string(v_missing, '; ')
      USING HINT = 'Apply the earlier migrations (through v139 / v137 / v92) first. Nothing was changed.';
  END IF;
END
$pre$;

-- =============================================================================
-- 1. The owner role and the private schema
-- =============================================================================
DO $role$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'inventory_owner') THEN
    CREATE ROLE inventory_owner NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  -- The migration role must be able to SET ROLE inventory_owner to create objects as it,
  -- but it does NOT inherit its privileges (INHERIT FALSE exists from PostgreSQL 16).
  IF current_setting('server_version_num')::int >= 160000 THEN
    EXECUTE format('GRANT inventory_owner TO %I WITH INHERIT FALSE, SET TRUE', current_user);
  ELSE
    EXECUTE format('GRANT inventory_owner TO %I', current_user);
  END IF;
END
$role$;

CREATE SCHEMA IF NOT EXISTS inventory AUTHORIZATION inventory_owner;
-- (schema access list and default privileges are set in section 3, as inventory_owner)

-- The few rights inventory_owner needs on H2O tables (it is subject to RLS, so each
-- gets a policy that applies to inventory_owner ONLY; no other role is affected).
GRANT USAGE ON SCHEMA public TO inventory_owner;
GRANT SELECT, REFERENCES ON public.warehouses, public.product_models TO inventory_owner;
GRANT SELECT ON public.owner_emails, public.admin_emails TO inventory_owner;
-- public.is_admin() is NOT used: it is SECURITY DEFINER but has no pinned search_path (it resolves
-- admin_emails through the CALLER's path), so it fails inside our search_path='' functions. The
-- same rule (admin_emails or owner_emails, by the verified JWT e-mail) is applied directly instead.
GRANT EXECUTE ON FUNCTION public.is_staff() TO inventory_owner;

DROP POLICY IF EXISTS inv_owner_read ON public.warehouses;
CREATE POLICY inv_owner_read ON public.warehouses FOR SELECT TO inventory_owner USING (true);
DROP POLICY IF EXISTS inv_owner_write ON public.warehouses;
CREATE POLICY inv_owner_write ON public.warehouses FOR UPDATE TO inventory_owner USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS inv_owner_read ON public.product_models;
CREATE POLICY inv_owner_read ON public.product_models FOR SELECT TO inventory_owner USING (true);
DROP POLICY IF EXISTS inv_owner_read ON public.owner_emails;
CREATE POLICY inv_owner_read ON public.owner_emails FOR SELECT TO inventory_owner USING (true);
DROP POLICY IF EXISTS inv_owner_read ON public.admin_emails;
CREATE POLICY inv_owner_read ON public.admin_emails FOR SELECT TO inventory_owner USING (true);

-- =============================================================================
-- 2. Additive extension of public.warehouses
-- =============================================================================
ALTER TABLE public.warehouses ADD COLUMN IF NOT EXISTS code          text;
ALTER TABLE public.warehouses ADD COLUMN IF NOT EXISTS kind          text;   -- NULL = not yet classified
ALTER TABLE public.warehouses ADD COLUMN IF NOT EXISTS parent_id     integer REFERENCES public.warehouses (id) ON DELETE RESTRICT;
ALTER TABLE public.warehouses ADD COLUMN IF NOT EXISTS is_active     boolean NOT NULL DEFAULT true;
ALTER TABLE public.warehouses ADD COLUMN IF NOT EXISTS stock_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE public.warehouses ADD COLUMN IF NOT EXISTS updated_at    timestamptz NOT NULL DEFAULT now();

DO $con$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'warehouses_kind_chk' AND conrelid = 'public.warehouses'::regclass) THEN
    ALTER TABLE public.warehouses ADD CONSTRAINT warehouses_kind_chk CHECK (kind IS NULL OR kind IN ('main','sub','van'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'warehouses_stock_needs_kind' AND conrelid = 'public.warehouses'::regclass) THEN
    ALTER TABLE public.warehouses ADD CONSTRAINT warehouses_stock_needs_kind CHECK (NOT stock_enabled OR (kind IS NOT NULL AND is_active));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'warehouses_not_own_parent' AND conrelid = 'public.warehouses'::regclass) THEN
    ALTER TABLE public.warehouses ADD CONSTRAINT warehouses_not_own_parent CHECK (parent_id IS NULL OR parent_id <> id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'warehouses_main_no_parent' AND conrelid = 'public.warehouses'::regclass) THEN
    ALTER TABLE public.warehouses ADD CONSTRAINT warehouses_main_no_parent CHECK (kind IS DISTINCT FROM 'main' OR parent_id IS NULL);
  END IF;
END
$con$;
CREATE UNIQUE INDEX IF NOT EXISTS warehouses_one_active_main ON public.warehouses ((true)) WHERE kind = 'main' AND is_active;
CREATE UNIQUE INDEX IF NOT EXISTS warehouses_code_key ON public.warehouses (lower(code)) WHERE code IS NOT NULL;
COMMENT ON COLUMN public.warehouses.kind IS 'main | sub | van. NULL until a Master Admin classifies it. Changes only through inventory_owner functions.';

GRANT UPDATE (code, kind, parent_id, is_active, stock_enabled, updated_at) ON public.warehouses TO inventory_owner;

-- =============================================================================
-- 3. Everything below is created as inventory_owner
-- =============================================================================
SET LOCAL ROLE inventory_owner;

REVOKE ALL ON SCHEMA inventory FROM PUBLIC;
GRANT USAGE ON SCHEMA inventory TO postgres;   -- the wrapper-owner role; nobody else
COMMENT ON SCHEMA inventory IS 'Inventory module (private). Reachable only through public.inv_* wrappers.';
-- PostgreSQL lets everybody run a new function by default. Not for this owner.
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- Every refusal goes through here: sentence for the person, fixed code in HINT, numbers in DETAIL.
CREATE OR REPLACE FUNCTION inventory.fail(p_code text, p_message text, p_detail jsonb DEFAULT '{}')
RETURNS void LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = p_message, HINT = p_code, DETAIL = p_detail::text;
END $$;

CREATE OR REPLACE FUNCTION inventory.today() RETURNS date LANGUAGE sql STABLE SET search_path = '' AS
$$ SELECT (now() AT TIME ZONE 'Asia/Riyadh')::date $$;

CREATE OR REPLACE FUNCTION inventory.append_only() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  PERFORM inventory.fail('append_only', format('%s rows cannot be changed or deleted. Post a reversal instead.', TG_TABLE_NAME));
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION inventory.no_delete() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  PERFORM inventory.fail('no_delete', format('%s rows cannot be deleted. Deactivate or end them instead.', TG_TABLE_NAME));
  RETURN NULL;
END $$;

-- ---- settings ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS inventory.setting (
  id                            smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  state                         text NOT NULL DEFAULT 'off' CHECK (state IN ('off', 'read_only', 'on')),
  install_auto_gin              boolean NOT NULL DEFAULT false,
  -- Set only after the booking-permission hardening (v147) is applied AND tested. Until
  -- then the automatic installation GIN switch cannot be turned on (DD6).
  booking_hardening_verified_at timestamptz,
  retry_batch                   integer NOT NULL DEFAULT 20 CHECK (retry_batch BETWEEN 1 AND 100),
  updated_by                    uuid,
  updated_at                    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT setting_auto_needs_on        CHECK (NOT install_auto_gin OR state = 'on'),
  CONSTRAINT setting_auto_needs_hardening CHECK (NOT install_auto_gin OR booking_hardening_verified_at IS NOT NULL)
);
INSERT INTO inventory.setting (id) VALUES (1) ON CONFLICT DO NOTHING;
DROP TRIGGER IF EXISTS no_delete ON inventory.setting;
CREATE TRIGGER no_delete BEFORE DELETE OR TRUNCATE ON inventory.setting FOR EACH STATEMENT EXECUTE FUNCTION inventory.no_delete();

-- ---- Warehouse Manager role (explicit) and warehouse assignments -------------
-- user_id has deliberately NO foreign key to auth.users (same reasoning as public.staff):
-- history must survive account deletion. A role row grants nothing unless the caller
-- is CURRENTLY an admin or an active staff account (checked at use time).
CREATE TABLE IF NOT EXISTS inventory.role_assignment (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL,
  role        text NOT NULL CHECK (role IN ('warehouse_manager')),
  reason      text NOT NULL CHECK (btrim(reason) <> ''),
  assigned_by uuid NOT NULL,
  assigned_at timestamptz NOT NULL DEFAULT now(),
  ended_by    uuid,
  ended_at    timestamptz,
  end_reason  text,
  CHECK ((ended_at IS NULL) = (ended_by IS NULL) AND (ended_at IS NULL) = (end_reason IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS role_assignment_one_active ON inventory.role_assignment (user_id, role) WHERE ended_at IS NULL;

-- Many-to-many: any number of users per warehouse and warehouses per user. Nothing here is
-- special to vans or technicians. Rows are ended, never deleted.
CREATE TABLE IF NOT EXISTS inventory.warehouse_assignment (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL,
  warehouse_id integer NOT NULL REFERENCES public.warehouses (id) ON DELETE RESTRICT,
  reason       text NOT NULL CHECK (btrim(reason) <> ''),
  assigned_by  uuid NOT NULL,
  assigned_at  timestamptz NOT NULL DEFAULT now(),
  ended_by     uuid,
  ended_at     timestamptz,
  end_reason   text,
  CHECK ((ended_at IS NULL) = (ended_by IS NULL) AND (ended_at IS NULL) = (end_reason IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS warehouse_assignment_one_active ON inventory.warehouse_assignment (user_id, warehouse_id) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS warehouse_assignment_wh_idx ON inventory.warehouse_assignment (warehouse_id);
DROP TRIGGER IF EXISTS no_delete ON inventory.role_assignment;
CREATE TRIGGER no_delete BEFORE DELETE OR TRUNCATE ON inventory.role_assignment FOR EACH STATEMENT EXECUTE FUNCTION inventory.no_delete();
DROP TRIGGER IF EXISTS no_delete ON inventory.warehouse_assignment;
CREATE TRIGGER no_delete BEFORE DELETE OR TRUNCATE ON inventory.warehouse_assignment FOR EACH STATEMENT EXECUTE FUNCTION inventory.no_delete();

-- ---- permission rules (action x role). Defaults are PROPOSED, not confirmed. --
-- Roles: master_admin (derived from public.owner_emails) and warehouse_manager (explicit).
-- No technician inventory role (DD3). "assigned" = the user holds an active assignment
-- for that warehouse. Approval segregation is enforced separately in the database.
CREATE TABLE IF NOT EXISTS inventory.permission_rule (
  action         text NOT NULL,
  role           text NOT NULL CHECK (role IN ('master_admin', 'warehouse_manager')),
  scope          text NOT NULL CHECK (scope IN ('all', 'assigned', 'none')),
  configurable   boolean NOT NULL DEFAULT true,
  allowed_scopes text[] NOT NULL DEFAULT ARRAY['all','assigned','none'],
  note           text,
  updated_by     uuid,
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (action, role),
  CHECK (scope = ANY (allowed_scopes))
);
INSERT INTO inventory.permission_rule (action, role, scope, configurable, allowed_scopes, note)
SELECT a.action, r.role, r.scope, a.configurable,
       CASE WHEN a.configurable THEN ARRAY['all','assigned','none'] ELSE ARRAY[r.scope] END,
       CASE WHEN a.configurable THEN 'PROPOSED default, pending management confirmation (DD2)'
            ELSE 'Fixed by management decision' END
FROM (VALUES
  ('inventory.view',        true),  ('grn.create',        true), ('grn.submit',        true),
  ('grn.approve',           true),  ('grn.post',          true), ('gin.create',        true),
  ('gin.submit',            true),  ('gin.approve',       true), ('gin.post',          true),
  ('request.create',        true),  ('request.approve',   true), ('transfer.prepare',  true),
  ('transfer.dispatch',     true),  ('transfer.receive',  true), ('reconciliation.resolve', true),
  ('reversal.post',         false), ('settings.manage',   false), ('role.assign',      false),
  ('warehouse.assign',      false), ('warehouse.manage',  false), ('item.manage',      false)
) AS a (action, configurable)
CROSS JOIN LATERAL (VALUES
  ('master_admin', 'all'),
  ('warehouse_manager', CASE WHEN a.configurable THEN 'assigned' ELSE 'none' END)
) AS r (role, scope)
ON CONFLICT (action, role) DO NOTHING;

-- ---- audit log ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS inventory.audit_log (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at          timestamptz NOT NULL DEFAULT now(),
  actor       uuid,
  actor_email text,
  db_user     text NOT NULL DEFAULT session_user,
  action      text NOT NULL,
  table_name  text NOT NULL,
  row_id      text,
  reason      text,
  before      jsonb,
  after       jsonb
);
CREATE INDEX IF NOT EXISTS audit_log_row_idx ON inventory.audit_log (table_name, row_id);
DROP TRIGGER IF EXISTS append_only ON inventory.audit_log;
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON inventory.audit_log FOR EACH STATEMENT EXECUTE FUNCTION inventory.append_only();

-- SECURITY DEFINER so it can also be attached to public.warehouses (changed by roles that
-- have no rights on the inventory schema). It records who, when, what and why; a change
-- typed straight into SQL is recorded too (with an empty actor).
CREATE OR REPLACE FUNCTION inventory.audit_row() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_old jsonb := CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END;
  v_new jsonb := CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END;
  v_row jsonb := coalesce(v_new, v_old);
BEGIN
  IF v_old IS NOT DISTINCT FROM v_new THEN RETURN NULL; END IF;
  INSERT INTO inventory.audit_log (actor, actor_email, action, table_name, row_id, reason, before, after)
  VALUES (nullif(current_setting('inventory.actor', true), '')::uuid,
          nullif(current_setting('inventory.actor_email', true), ''),
          lower(TG_OP), TG_TABLE_NAME, coalesce(v_row ->> 'id', v_row ->> 'month'),
          nullif(current_setting('inventory.reason', true), ''), v_old, v_new);
  RETURN NULL;
END $$;

DO $aud$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['setting', 'role_assignment', 'warehouse_assignment', 'permission_rule'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS audit ON inventory.%I', t);
    EXECUTE format('CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON inventory.%I FOR EACH ROW EXECUTE FUNCTION inventory.audit_row()', t);
  END LOOP;
END
$aud$;

-- ---- who is calling, and what may they do -----------------------------------
-- The internal functions below take the actor and e-mail from the wrapper (derived from the
-- verified session). They are NOT executable by any browser-facing role.
CREATE OR REPLACE FUNCTION inventory.module_state() RETURNS text LANGUAGE sql STABLE SET search_path = '' AS
$$ SELECT s.state FROM inventory.setting s WHERE s.id = 1 $$;

CREATE OR REPLACE FUNCTION inventory.is_master(p_email text) RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS
$$ SELECT p_email IS NOT NULL AND EXISTS (SELECT 1 FROM public.owner_emails o WHERE o.email = p_email) $$;

-- master_admin | warehouse_manager | NULL. A manager role row only counts while the account
-- is an admin (admin_emails; owners are handled above) or an ACTIVE staff account (public.is_staff).
CREATE OR REPLACE FUNCTION inventory.effective_role(p_actor uuid, p_email text) RETURNS text
LANGUAGE plpgsql STABLE SET search_path = '' AS $$
BEGIN
  IF p_actor IS NULL THEN RETURN NULL; END IF;
  IF inventory.is_master(p_email) THEN RETURN 'master_admin'; END IF;
  IF EXISTS (SELECT 1 FROM inventory.role_assignment r
              WHERE r.user_id = p_actor AND r.role = 'warehouse_manager' AND r.ended_at IS NULL)
     AND (public.is_staff() OR EXISTS (SELECT 1 FROM public.admin_emails a WHERE a.email = p_email)) THEN
    RETURN 'warehouse_manager';
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION inventory.can(p_actor uuid, p_email text, p_action text, p_warehouse_id integer DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql STABLE SET search_path = '' AS $$
DECLARE v_role text := inventory.effective_role(p_actor, p_email); v_scope text;
BEGIN
  IF v_role IS NULL THEN RETURN false; END IF;
  SELECT r.scope INTO v_scope FROM inventory.permission_rule r WHERE r.action = p_action AND r.role = v_role;
  IF v_scope = 'all' THEN RETURN true; END IF;
  IF v_scope = 'assigned' AND p_warehouse_id IS NOT NULL THEN
    RETURN EXISTS (SELECT 1 FROM inventory.warehouse_assignment a
                    WHERE a.user_id = p_actor AND a.warehouse_id = p_warehouse_id AND a.ended_at IS NULL);
  END IF;
  RETURN false;
END $$;

CREATE OR REPLACE FUNCTION inventory.require(p_actor uuid, p_email text, p_action text, p_warehouse_id integer DEFAULT NULL)
RETURNS void LANGUAGE plpgsql STABLE SET search_path = '' AS $$
BEGIN
  IF p_actor IS NULL THEN PERFORM inventory.fail('not_signed_in', 'Sign in to continue.'); END IF;
  IF NOT inventory.can(p_actor, p_email, p_action, p_warehouse_id) THEN
    PERFORM inventory.fail('forbidden', 'You do not have permission to do this.', jsonb_build_object('action', p_action));
  END IF;
END $$;

-- The module gate for anything that touches stock: 'on' for changes, 'on' or 'read_only' to read.
CREATE OR REPLACE FUNCTION inventory.require_module(p_write boolean) RETURNS void LANGUAGE plpgsql STABLE SET search_path = '' AS $$
DECLARE v_state text := inventory.module_state();
BEGIN
  IF v_state = 'off' OR (p_write AND v_state <> 'on') THEN
    PERFORM inventory.fail('module_' || v_state, CASE v_state WHEN 'off' THEN 'The inventory module is switched off.'
                                                             ELSE 'The inventory module is read-only.' END);
  END IF;
END $$;

-- Remember who acts, for the audit triggers (transaction-local).
CREATE OR REPLACE FUNCTION inventory.set_actor(p_actor uuid, p_email text, p_reason text) RETURNS void
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  PERFORM set_config('inventory.actor', coalesce(p_actor::text, ''), true);
  PERFORM set_config('inventory.actor_email', coalesce(p_email, ''), true);
  PERFORM set_config('inventory.reason', coalesce(p_reason, ''), true);
END $$;

-- ---- internal API (called only by the public wrappers) -----------------------
CREATE OR REPLACE FUNCTION inventory.api_my_access(p_actor uuid, p_email text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_role text := inventory.effective_role(p_actor, p_email);
BEGIN
  IF p_actor IS NULL THEN PERFORM inventory.fail('not_signed_in', 'Sign in to continue.'); END IF;
  RETURN jsonb_build_object(
    'module_state', inventory.module_state(),
    'role', v_role,
    'warehouses', CASE WHEN v_role IS NULL THEN '[]'::jsonb ELSE coalesce((
        SELECT jsonb_agg(jsonb_build_object('id', w.id, 'name', w.name, 'kind', w.kind) ORDER BY w.name)
          FROM public.warehouses w
         WHERE v_role = 'master_admin'
            OR EXISTS (SELECT 1 FROM inventory.warehouse_assignment a
                        WHERE a.user_id = p_actor AND a.warehouse_id = w.id AND a.ended_at IS NULL)), '[]'::jsonb) END);
END $$;

CREATE OR REPLACE FUNCTION inventory.api_set_state(p_actor uuid, p_email text, p_state text, p_install_auto_gin boolean, p_reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_set inventory.setting;
BEGIN
  PERFORM inventory.require(p_actor, p_email, 'settings.manage');
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN PERFORM inventory.fail('reason_required', 'Give a reason.'); END IF;
  IF p_state NOT IN ('off', 'read_only', 'on') THEN PERFORM inventory.fail('bad_state', 'State must be off, read_only or on.'); END IF;
  PERFORM inventory.set_actor(p_actor, p_email, p_reason);
  SELECT * INTO v_set FROM inventory.setting WHERE id = 1 FOR UPDATE;
  IF coalesce(p_install_auto_gin, false) THEN
    IF p_state <> 'on' THEN PERFORM inventory.fail('auto_needs_on', 'Automatic installation GIN needs the module to be on.'); END IF;
    IF v_set.booking_hardening_verified_at IS NULL THEN
      PERFORM inventory.fail('hardening_required', 'Automatic installation GIN stays off until the booking-permission hardening is applied and verified.');
    END IF;
  END IF;
  UPDATE inventory.setting SET state = p_state, install_auto_gin = coalesce(p_install_auto_gin, false),
         updated_by = p_actor, updated_at = now() WHERE id = 1;
  RETURN jsonb_build_object('state', p_state, 'install_auto_gin', coalesce(p_install_auto_gin, false));
END $$;

CREATE OR REPLACE FUNCTION inventory.api_assign_role(p_actor uuid, p_email text, p_user uuid, p_role text, p_reason text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_id uuid;
BEGIN
  PERFORM inventory.require(p_actor, p_email, 'role.assign');
  IF p_user IS NULL THEN PERFORM inventory.fail('bad_user', 'Choose a user.'); END IF;
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN PERFORM inventory.fail('reason_required', 'Give a reason.'); END IF;
  IF p_role IS DISTINCT FROM 'warehouse_manager' THEN PERFORM inventory.fail('bad_role', 'Only the warehouse_manager role can be assigned.'); END IF;
  PERFORM inventory.set_actor(p_actor, p_email, p_reason);
  INSERT INTO inventory.role_assignment (user_id, role, reason, assigned_by) VALUES (p_user, p_role, p_reason, p_actor)
  ON CONFLICT (user_id, role) WHERE ended_at IS NULL DO NOTHING RETURNING id INTO v_id;
  IF v_id IS NULL THEN PERFORM inventory.fail('already_assigned', 'This user already holds the role.'); END IF;
  RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION inventory.api_end_role(p_actor uuid, p_email text, p_user uuid, p_role text, p_reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_n integer;
BEGIN
  PERFORM inventory.require(p_actor, p_email, 'role.assign');
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN PERFORM inventory.fail('reason_required', 'Give a reason.'); END IF;
  PERFORM inventory.set_actor(p_actor, p_email, p_reason);
  UPDATE inventory.role_assignment SET ended_by = p_actor, ended_at = now(), end_reason = p_reason
   WHERE user_id = p_user AND role = p_role AND ended_at IS NULL;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n = 0 THEN PERFORM inventory.fail('not_found', 'This user does not hold the role.'); END IF;
END $$;

CREATE OR REPLACE FUNCTION inventory.api_assign_warehouse(p_actor uuid, p_email text, p_user uuid, p_warehouse_id integer, p_reason text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_id uuid;
BEGIN
  PERFORM inventory.require(p_actor, p_email, 'warehouse.assign');
  IF p_user IS NULL THEN PERFORM inventory.fail('bad_user', 'Choose a user.'); END IF;
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN PERFORM inventory.fail('reason_required', 'Give a reason.'); END IF;
  IF NOT EXISTS (SELECT 1 FROM public.warehouses w WHERE w.id = p_warehouse_id AND w.is_active) THEN
    PERFORM inventory.fail('not_found', 'That warehouse does not exist or is not active.');
  END IF;
  PERFORM inventory.set_actor(p_actor, p_email, p_reason);
  INSERT INTO inventory.warehouse_assignment (user_id, warehouse_id, reason, assigned_by) VALUES (p_user, p_warehouse_id, p_reason, p_actor)
  ON CONFLICT (user_id, warehouse_id) WHERE ended_at IS NULL DO NOTHING RETURNING id INTO v_id;
  IF v_id IS NULL THEN PERFORM inventory.fail('already_assigned', 'This user is already assigned to that warehouse.'); END IF;
  RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION inventory.api_end_warehouse_assignment(p_actor uuid, p_email text, p_user uuid, p_warehouse_id integer, p_reason text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_n integer;
BEGIN
  PERFORM inventory.require(p_actor, p_email, 'warehouse.assign');
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN PERFORM inventory.fail('reason_required', 'Give a reason.'); END IF;
  PERFORM inventory.set_actor(p_actor, p_email, p_reason);
  UPDATE inventory.warehouse_assignment SET ended_by = p_actor, ended_at = now(), end_reason = p_reason
   WHERE user_id = p_user AND warehouse_id = p_warehouse_id AND ended_at IS NULL;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n = 0 THEN PERFORM inventory.fail('not_found', 'No active assignment to end.'); END IF;
END $$;

-- ---- warehouse guard (INVOKER rights, on purpose) -----------------------------
-- Structural columns (kind, parent, active, stock_enabled, code) may only change when the
-- statement runs as inventory_owner, i.e. inside an inventory_owner-owned function. The
-- boundary is the ROLE the statement runs as, not a session flag a caller could set.
-- Ordinary name edits and inserts of plain rows keep working for admins, as before.
-- Self-contained RAISE on purpose: the caller (e.g. an admin through the API) has no rights
-- on schema "inventory" and must still get a clear message.
CREATE OR REPLACE FUNCTION inventory.warehouse_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE v_parent record; v_cur integer; v_hops integer := 0;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.kind IS NOT NULL OR OLD.stock_enabled OR OLD.parent_id IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', HINT = 'warehouse_protected',
        MESSAGE = format('Warehouse "%s" is part of the inventory structure and cannot be deleted. Deactivate it instead.', OLD.name);
    END IF;
    RETURN OLD;
  END IF;

  IF current_user <> 'inventory_owner' THEN
    IF TG_OP = 'INSERT' AND (NEW.kind IS NOT NULL OR NEW.parent_id IS NOT NULL OR NEW.stock_enabled
                             OR NEW.is_active IS DISTINCT FROM true OR NEW.code IS NOT NULL) THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', HINT = 'warehouse_structure_protected',
        MESSAGE = 'Warehouse structure (kind, parent, active, stock, code) is set through the inventory administration only.';
    ELSIF TG_OP = 'UPDATE' AND (NEW.kind, NEW.parent_id, NEW.stock_enabled, NEW.is_active, NEW.code)
                              IS DISTINCT FROM (OLD.kind, OLD.parent_id, OLD.stock_enabled, OLD.is_active, OLD.code) THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', HINT = 'warehouse_structure_protected',
        MESSAGE = 'Warehouse structure (kind, parent, active, stock, code) is set through the inventory administration only.';
    END IF;
  END IF;

  IF NEW.parent_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.parent_id IS DISTINCT FROM OLD.parent_id) THEN
    SELECT w.kind, w.is_active INTO v_parent FROM public.warehouses w WHERE w.id = NEW.parent_id;
    IF NOT FOUND OR v_parent.kind IS NULL OR v_parent.kind NOT IN ('main', 'sub') OR NOT v_parent.is_active THEN
      RAISE EXCEPTION USING ERRCODE = 'P0001', HINT = 'bad_parent',
        MESSAGE = 'A parent must be an active, classified Main or Sub warehouse (a Van cannot contain other warehouses).';
    END IF;
    v_cur := NEW.parent_id;                       -- walk up: no loops
    WHILE v_cur IS NOT NULL AND v_hops < 50 LOOP
      IF TG_OP = 'UPDATE' AND v_cur = NEW.id THEN
        RAISE EXCEPTION USING ERRCODE = 'P0001', HINT = 'bad_parent', MESSAGE = 'This parent would create a loop.';
      END IF;
      SELECT w.parent_id INTO v_cur FROM public.warehouses w WHERE w.id = v_cur;
      v_hops := v_hops + 1;
    END LOOP;
  END IF;
  IF TG_OP = 'UPDATE' THEN NEW.updated_at := now(); END IF;
  RETURN NEW;
END $$;

-- ---- table security: RLS on, no grants for browser-facing roles --------------
DO $sec$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['setting','role_assignment','warehouse_assignment','permission_rule','audit_log'] LOOP
    EXECUTE format('ALTER TABLE inventory.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON inventory.%I FROM PUBLIC, anon, authenticated, service_role', t);
  END LOOP;
END
$sec$;

-- Only the wrapper owner may call the internal API (and the two trigger functions at CREATE TRIGGER time).
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA inventory FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION
  inventory.api_my_access(uuid, text), inventory.api_set_state(uuid, text, text, boolean, text),
  inventory.api_assign_role(uuid, text, uuid, text, text), inventory.api_end_role(uuid, text, uuid, text, text),
  inventory.api_assign_warehouse(uuid, text, uuid, integer, text), inventory.api_end_warehouse_assignment(uuid, text, uuid, integer, text),
  inventory.audit_row(), inventory.warehouse_guard()
TO postgres;

RESET ROLE;

-- =============================================================================
-- 4. Triggers on public.warehouses (created by its owner)
-- =============================================================================
DROP TRIGGER IF EXISTS inv_warehouse_guard ON public.warehouses;
CREATE TRIGGER inv_warehouse_guard BEFORE INSERT OR UPDATE OR DELETE ON public.warehouses
  FOR EACH ROW EXECUTE FUNCTION inventory.warehouse_guard();
DROP TRIGGER IF EXISTS inv_audit ON public.warehouses;
CREATE TRIGGER inv_audit AFTER INSERT OR UPDATE OR DELETE ON public.warehouses
  FOR EACH ROW EXECUTE FUNCTION inventory.audit_row();

-- =============================================================================
-- 5. Public wrappers: thin, no actor argument, actor = the verified session
-- =============================================================================
CREATE OR REPLACE FUNCTION public.inv_my_access() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN RETURN inventory.api_my_access(auth.uid(), auth.jwt() ->> 'email'); END $$;

CREATE OR REPLACE FUNCTION public.inv_set_state(p_state text, p_install_auto_gin boolean, p_reason text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN RETURN inventory.api_set_state(auth.uid(), auth.jwt() ->> 'email', p_state, p_install_auto_gin, p_reason); END $$;

CREATE OR REPLACE FUNCTION public.inv_assign_role(p_user uuid, p_role text, p_reason text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN RETURN inventory.api_assign_role(auth.uid(), auth.jwt() ->> 'email', p_user, p_role, p_reason); END $$;

CREATE OR REPLACE FUNCTION public.inv_end_role(p_user uuid, p_role text, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN PERFORM inventory.api_end_role(auth.uid(), auth.jwt() ->> 'email', p_user, p_role, p_reason); END $$;

CREATE OR REPLACE FUNCTION public.inv_assign_warehouse(p_user uuid, p_warehouse_id integer, p_reason text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN RETURN inventory.api_assign_warehouse(auth.uid(), auth.jwt() ->> 'email', p_user, p_warehouse_id, p_reason); END $$;

CREATE OR REPLACE FUNCTION public.inv_end_warehouse_assignment(p_user uuid, p_warehouse_id integer, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN PERFORM inventory.api_end_warehouse_assignment(auth.uid(), auth.jwt() ->> 'email', p_user, p_warehouse_id, p_reason); END $$;

-- Supabase-style default privileges would let anon run these; the real check is inside, but be explicit.
REVOKE ALL ON FUNCTION public.inv_my_access(), public.inv_set_state(text, boolean, text),
  public.inv_assign_role(uuid, text, text), public.inv_end_role(uuid, text, text),
  public.inv_assign_warehouse(uuid, integer, text), public.inv_end_warehouse_assignment(uuid, integer, text)
FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.inv_my_access(), public.inv_set_state(text, boolean, text),
  public.inv_assign_role(uuid, text, text), public.inv_end_role(uuid, text, text),
  public.inv_assign_warehouse(uuid, integer, text), public.inv_end_warehouse_assignment(uuid, integer, text)
TO authenticated;

NOTIFY pgrst, 'reload schema';

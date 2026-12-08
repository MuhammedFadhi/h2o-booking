# Phase 6 — Migration Sequence, Backup/Recovery & Deployment Plan

Staging rehearsal performed against the **dev-booking** Supabase project
(`ouncsmhyyxfmqhhfaceo`), reused at zero marginal cost after a read-only
inspection confirmed no active application depends on it and after taking a
full schema+data backup. **Production was not touched.**

## 1. Migration sequence (apply in this exact order)

| # | File | Destructive? | Rollback | Notes |
|---|------|--------------|----------|-------|
| 1 | `migrations/v132_customer_otp.sql` | No (CREATE TABLE IF NOT EXISTS) | Drop `customer_otps` | Idempotent |
| 2 | `migrations/v133_admin_permissions.sql` | No | `v134_admin_permissions_rollback.sql` | Idempotent; re-run-safe; now restores custom per-admin permissions from `v134`'s backup table if present (see §3) instead of grandfathering everyone back to the generic default |
| 3 | `migrations/v135_tighten_customer_rls.sql` | **Yes** — drops the permissive anon RLS policies on `bookings`/`customers`/`warranties`/`warranty_service_history` | Manual: re-create the dropped policies (not provided — this migration is a one-way security hardening step; see §4 for why no rollback file is shipped) | Requires `api/customer-self.js` to already be deployed first, or legitimate customer flows (book.html/portal.html/claim.html) break immediately |
| 4 | `migrations/v136_atomic_otp_consume.sql` | No (CREATE OR REPLACE FUNCTION) | `DROP FUNCTION public.consume_customer_otp(text,text,int);` | Idempotent; must ship together with the `api/otp.js` code change that calls it |
| 5 | `migrations/v137_staff_role.sql` | No for every non-staff account (adds a new table + RESTRICTIVE policies that are inert unless the caller is a staff login) | `migrations/rollback/v137_staff_role_rollback.sql` | Idempotent; adds the `staff` table, `is_staff()`/`has_staff_section()`/`my_staff_access()`, and a RESTRICTIVE policy pair + `staff_write_guard` trigger on every public table (and `storage.objects` where reachable) so a staff login is scoped down regardless of any older permissive policy. Must ship together with `api/admin/_staff.js`, the `requireAdminOrStaff`/`requirePerm` additions to `api/admin/_auth.js`, and the staff UI in `admin/dashboard.html`/`admin/staff.js`/`admin/login.html` |

`v134_admin_permissions_rollback.sql` is a **rollback-only** file, not a
forward migration — it is guarded so it refuses to run at all unless
`SET app.confirm_rollback = 'v134';` is explicitly set in the same session
first. It must never be run by an automated migration runner.

v137's rollback, unlike v135, IS shipped — but deliberately placed outside
`migrations/` (in `migrations/rollback/`) so no migration runner picks it
up automatically, and it is guarded the same way as `v134`
(`SET app.confirm_rollback = 'v137';` required in the same session). It
locks out every staff login (ban + forced sign-out) rather than deleting
`public.staff` or its rows, so re-applying `v137` afterward restores every
staff member's sections exactly as they were — verified end-to-end on
local Postgres in this phase (rollback → reapply cycle: `is_active`,
`sections`, and the auth ban all round-tripped correctly with zero manual
fix-up).

### Backward compatibility
- v132/v133/v136 are additive (new table/column/function) — safe to deploy
  ahead of the application code that uses them.
- v135 is **not** backward compatible with the old client code that read
  `bookings`/`customers`/`warranties` directly via anon REST — it must be
  deployed in the same release as `api/customer-self.js` and the
  `customer/book.html` / `customer/portal.html` / `warranty/claim.html` /
  `js/warranty.js` changes that route through it.

## 2. Rehearsal results (dev-booking)

All 4 migrations applied cleanly, in order, with `supabase db query
--remote=ouncsmhyyxfmqhhfaceo --file <path> --yes`. Verified live against
dev-booking's real REST API (not just local Postgres):
- Anon `GET /bookings`/`customers`/`warranties` → `200 []` (no data leak).
- Anon `POST /bookings` (insert-only) → still `201` (legitimate booking
  creation preserved).
- `POST /rpc/consume_customer_otp` → reachable and returns `"not_found"`
  for an unknown phone (correct no-op behavior).

## 3. Rollback preserves customized administrator permissions

Fixed in this phase: `v134_admin_permissions_rollback.sql` now snapshots
every admin's **current** `permissions` array into a
`_admin_permissions_rollback_backup` table immediately before dropping the
column. `v133_admin_permissions.sql`, if re-applied afterward, restores
each admin's permissions from that snapshot (then drops the backup table)
instead of grandfathering everyone back onto the generic 5-permission
default. Verified end-to-end against local Postgres: `limited.test`'s
customized `{reports}`-only permission set survived a full
rollback-then-reapply cycle with no manual fix-up required.

## 4. Why v135 ships without a rollback file

Reversing v135 means re-introducing `USING (true)` anon read/write access
to `bookings`/`customers`/`warranties`/`warranty_service_history` — i.e.
deliberately reopening the exact cross-customer data exposure this phase
exists to close. That is never something a migration runner should be able
to do unattended. If a genuine rollback is ever needed, it must be a
manual, reviewed SQL statement, not a shipped rollback file.

## 5. Backup & recovery plan

**Before running any migration against production:**
1. Full schema dump: `supabase db dump --remote=<prod-ref> --schema public -f backup_schema_<timestamp>.sql`
2. Full data dump: `supabase db dump --remote=<prod-ref> --data-only -f backup_data_<timestamp>.sql`
3. Store both outside the repo (never committed — contains real customer
   PII); this mirrors what was done for dev-booking in
   `local-backend/backups/` (gitignored).
4. Confirm the dump is restorable by test-loading it into a scratch
   Postgres instance before proceeding (do not just trust the dump
   succeeded silently).

**Recovery if a migration fails partway through production:**
- v132/v133/v136 are each wrapped so a failure mid-statement leaves no
  partial column/function (`DO $$...$$` blocks and `CREATE OR REPLACE`
  are all-or-nothing per statement).
- v135 is wrapped in `BEGIN;`/`COMMIT;` — a failure anywhere inside rolls
  back the whole file automatically; Postgres itself guarantees this, no
  manual intervention needed unless the connection drops mid-transaction
  (in which case Postgres auto-rolls-back on disconnect).
- If data-level recovery is ever needed (not expected — no migration here
  deletes rows), restore from the pre-migration dump into a scratch
  database and manually reconcile, never restore directly over the live
  database without a second confirmed backup of the then-current state.

## 6. Deployment procedure (production — NOT executed, for approval only)

1. Set the three new/changed secrets as Cloudflare Worker secrets (never
   committed): `CUSTOMER_TOKEN_SECRET`, `OTP_HASH_SECRET`,
   `CRM_WEBHOOK_SECRET`. **Production does not have these set today** —
   generate fresh values (do not reuse the staging values in this repo's
   `.dev.vars`) via `openssl rand -hex 32` or equivalent.
2. Configure the external CRM to send `X-Webhook-Signature: hex(HMAC-SHA256(rawBody, CRM_WEBHOOK_SECRET))`
   on every request to `/api/webhooks/crm` **before** deploying this code —
   the handler now fails closed (500) without a configured secret and 401s
   any unsigned/mis-signed request. Coordinate the cutover with the CRM
   side so sync does not silently break.
3. Apply migrations v132 → v133 → v135 → v136 in that exact order against
   production via `supabase db query --remote=<prod-ref> --file <path> --yes`,
   immediately after step 1's secrets are live (v135 depends on
   `api/customer-self.js` + the updated customer-facing pages already being
   deployed — deploy the Worker code first, migrate second, OR accept a
   short window where the old pages 404/fail on now-removed anon access;
   recommended order is **code deploy, then v135**, to avoid any window of
   broken customer pages).
4. Deploy the Worker (`worker/index.js` + all touched `api/*.js` files +
   all touched customer-facing HTML pages) via the existing Cloudflare
   deploy path.
5. Smoke-test immediately post-deploy: one real OTP send+verify, one real
   booking create/cancel, one CRM webhook call with a correctly-signed
   payload, one admin login per role (Master/Admin/Limited/Installer/Sales).
6. Minimum-downtime notes: none of these changes require taking the Worker
   offline — Cloudflare Workers deploy atomically and Postgres migrations
   here are all non-locking (no `ALTER TABLE` rewrites a large table; the
   only `ALTER TABLE ... ADD COLUMN` in this set has a `DEFAULT` on a small
   table, which is a fast metadata-only change on modern Postgres).
7. Rollback plan if the deploy misbehaves: revert the Worker to the
   previous deployed version via Cloudflare's own deployment history (fast,
   no SQL involved) — do **not** run `v134_admin_permissions_rollback.sql`
   as a reflex rollback step; it only reverts the RBAC permissions feature,
   is unrelated to v135/v136, and is explicitly guarded against accidental
   execution.

## 7. Outstanding local-environment blocker (not a production issue)

The local `wrangler dev`/PostgREST dev stack's schema cache needed a
process restart to pick up the new `consume_customer_otp` function; `NOTIFY
pgrst, 'reload schema'` did not trigger it in this environment for a new
function (it had previously worked for table/column DDL). This blocks only
the local `customer-otp.js` browser E2E test and the OTP-dependent tail end
of `rbac-check.js` until the `local-backend` PostgREST process is restarted
by hand — process termination required explicit user action twice before
in this session and was denied to the agent both times by the permission
system. This has no bearing on production, which runs the real hosted
Supabase project (schema cache reloads are a hosted-Supabase-managed
concern, not something this local dev shim needs to replicate correctly).

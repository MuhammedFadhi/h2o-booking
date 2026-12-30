# Isolated inventory test database (local only)

Everything here talks to **one** database: `h2o_inventory_test` on `127.0.0.1:54329`, a separate
PostgreSQL 18 cluster in `C:\Users\jithi\h2o-inventory-testdb`. It is **not** the PostgreSQL service
on port 5432, not Docker, not the WhatsApp CRM database and not Supabase.

* `guard.sql` runs first in every session and raises unless host, port, database name **and** the real
  data directory match. `common.ps1` also checks that the listener on 54329 is the postmaster of that
  data directory.
* The password is read by libpq from `pgpass.conf` inside the test-cluster folder (outside every
  repository). It is never printed, logged or committed.

| Script | What it does |
|---|---|
| `apply-baseline.ps1 [-Reset] [-Bootstrap] [-ContinueOnError]` | Rebuilds the repo-derived H2O schema: `supabase_schema.sql` + migrations v22..v144 in `migration_order.txt` (two documented ordering overrides, no migration file edited). |
| `run-foundation.ps1` | reset -> baseline -> fingerprint (PRE) -> v145 -> v146 -> fingerprint (POST) -> diff, then v148, v149, v150, v151 and v152 on top. v147 is **not** applied. |
| `run-tests.ps1 [-SkipConcurrency] [-Suite name]` | Four rolled-back suites (`foundation_tests`, `warehouse_mgmt_tests`, `documents_tests`, `pir_tests`) + the concurrency stages (below). |
| `run-ui-tests.ps1 [-WithBaseline]` | Playwright browser test of the admin Inventory screens against this database (file:// page + a stub client bridged to psql; one rolled-back transaction). `-WithBaseline` also loads the pre-inventory `dashboard.html` from git HEAD and compares script errors. |
| `run-undo-check.ps1 -Part A\|B\|C\|D\|E` | A: undo files refuse when history exists. B: v146+v145 undo/redo on a clean foundation. C: v148 only. D: v150+v149 only. **E: the whole stack** (v152, v151, v150, v149, v148, v146, v145 undone = pre-foundation fingerprint; re-applied = identical fingerprints). C, D and E use the override and **destroy inventory test data** (disposable database only). C and B pre-date v149/v150: on the full stack use E. |
| `fingerprint.sql`, `fingerprint_inventory.sql` | Columns, constraints, indexes, policies, triggers, functions, grants, RLS and key row hashes (public schema / inventory objects). |

## Test suites
| Suite | Covers |
|---|---|
| `foundation_tests` | private schema, grants, RLS, stock engine, negative-stock refusal, ledger immutability, idempotency, serial states, approvals, module OFF |
| `warehouse_mgmt_tests` | warehouse classification and hierarchy, deactivation rules, manager assignment/revocation, permission rules, forged parameters |
| `documents_tests` | GRN, GIN, Stock Request, Stock Transfer (partial dispatch/receipt, serials in transit), Delivery Note, approval separation |
| `pir_tests` | automatic installation GIN (gate, identity, idempotency, reconciliation list, retry, dismiss), system approval only inside the gate |
| concurrency stages (`10.xx`) | 8 sessions racing: stock issue vs. limited stock; same document posted; **API path**: dispatch, receipt (same key / different keys) and GRN posting |

The concurrency stages **commit** their fixtures (warehouses `ZZ-CONC-*-<tag>`, items `CONC-*-<tag>`). Each run uses its own tag,
so the stage can be repeated; the other suites tolerate the leftovers. The ledger is append-only, so rows stay until
`run-undo-check.ps1 -Part E` or `run-foundation.ps1` is run. Two temporary owner accounts (`conc-m1/2@test.local`) are removed at the end.

## What the local database is — and is not
* **Repo-derived.** It is what the repository's SQL produces, plus `bootstrap.sql`, a stand-in for the
  parts Supabase provides: roles `anon`, `authenticated`, `service_role`, `postgres` (not a
  superuser, `CREATEROLE`, `BYPASSRLS`), extensions in schema `extensions`, `auth.uid()/auth.jwt()`
  reading `request.jwt.claims`, a `storage` schema and the `supabase_realtime` publication.
* **Not verified against live Supabase.** Live policies, grants and exposed schemas can differ from this local baseline; verify them with a read-only check before relying on them.
* Tests here use `SET ROLE anon/authenticated/service_role` plus forged `request.jwt.claims`. That
  exercises the database's permission model, **not** PostgREST, JWT signature checks or the browser.

## Known assumptions (marked [ASSUME] in bootstrap.sql)
1. The migration role can `CREATE ROLE` (v145 creates the no-login `inventory_owner`).
2. On PostgreSQL 16+ `GRANT inventory_owner TO postgres WITH INHERIT FALSE` keeps the engine
   unreachable from `postgres`. On PostgreSQL 15 a role grant always inherits, so `postgres`
   (the dashboard / migration role) could execute the engine; browser roles are unaffected.
3. `postgres` may create policies on `storage.objects` (needed by older baseline migrations).

## Databases and extra scripts (2026-12-30)
Three databases live on the isolated cluster (127.0.0.1:54329); `ISO_DB` selects one: empty = h2o_inventory_test, `scratch` = h2o_inventory_scratch, `clean` = h2o_inventory_clean. `guard.sql` allows only these.
- `build-scratch.ps1 [-Target scratch|clean] [-WithV147]` builds a new DB from the baseline plus v145, v146, v148-v152 (and v147 if asked). It refuses to touch an existing DB.
- `apply-v147-scratch.ps1` re-applies v147 to the scratch DB only.
- `run-hardening-tests.ps1` runs tests/hardening_tests.sql (rolled back).
- `show-states.ps1` is a read-only summary of module, auto GIN and v147 state.
- `realapi/` holds the real PostgREST + browser test stack.
- Run exact-count SQL suites on `clean`; run committing real-API/browser suites on `scratch`.

## Dev-like database and extra checks (2026-12-30)
- `build-devlike.ps1` builds `h2o_inventory_devlike` (or `-Target rollback`): the repository baseline with the warehouse and policy set of a development project (9 warehouses).
- `run-sql-test.ps1 -Test <file>` runs one composed test (for example `pir_access_tests.sql`, the PIR access matrix for Admin, Master, installer, staff and anon, before and after v147) on scratch, clean or devlike.
- `realapi/prep-realapi.ps1` prepares the real-API stack for the database chosen by ISO_DB.
- `make-dev-bundles.ps1` writes the paste-ready SQL files (including the v147 undo) outside the repository.

#!/usr/bin/env node
// scripts/rbac-check.js — pure-JS unit tests for the admin RBAC rules.
// No network, no DB: this reads the REAL source of api/admin/user-ops.js and
// admin/dashboard.html off disk and extracts the actual logic (by locating
// the real function/line text and eval-ing it), so a change to the real
// implementation that breaks one of these rules fails this check — it can't
// pass just because a hand-copied stand-in still agrees with itself.
//
// Run: node scripts/rbac-check.js

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');

// CUSTOMER_TOKEN_SECRET/OTP_HASH_SECRET no longer have hardcoded fallbacks in
// worker/index.js or api/otp.js (a shared default would let anyone forge
// tokens/codes in any deployment that forgot to set its own). This test
// extracts and runs that real source in-process, so it needs the same real
// values wrangler dev reads from root .dev.vars, or verifyCustomerToken will
// correctly - but unhelpfully for this test - reject everything.
(function loadRootDevVars() {
  const p = path.join(ROOT, '.dev.vars');
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, 'utf8').split('\n')) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
})();
const USER_OPS_SRC = fs.readFileSync(path.join(ROOT, 'api/admin/user-ops.js'), 'utf8');
const DASHBOARD_SRC = fs.readFileSync(path.join(ROOT, 'admin/dashboard.html'), 'utf8');
const V131_SQL = fs.readFileSync(path.join(ROOT, 'migrations/v133_admin_permissions.sql'), 'utf8');
const WORKER_SRC = fs.readFileSync(path.join(ROOT, 'worker/index.js'), 'utf8');

let failures = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`PASS  ${name}`);
  } catch (e) {
    failures++;
    console.log(`FAIL  ${name}`);
    console.log(`      ${e.message}`);
  }
}
function assertEqual(actual, expected, msg) {
  const a = JSON.stringify(actual), b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${msg || 'mismatch'}: got ${a}, expected ${b}`);
}

// ── Extraction helpers ──────────────────────────────────────────────────────

// Finds `marker` in src, then returns the text from marker's start through
// the matching closing brace for the FIRST '{' found at/after marker's end
// (simple depth-counting brace matcher — good enough for this file's style,
// no braces inside string/regex literals in the blocks we extract below).
function extractBlock(src, marker) {
  const start = src.indexOf(marker);
  if (start === -1) throw new Error(`marker not found: ${marker}`);
  const braceStart = src.indexOf('{', start);
  if (braceStart === -1) throw new Error(`no '{' after marker: ${marker}`);
  let depth = 0, i = braceStart;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) { i++; break; } }
  }
  return src.slice(start, i);
}

function extractLine(src, markerStart) {
  const start = src.indexOf(markerStart);
  if (start === -1) throw new Error(`marker not found: ${markerStart}`);
  const end = src.indexOf('\n', start);
  return src.slice(start, end === -1 ? src.length : end).trim();
}

// ── 1. ALL_PERMS / DEFAULT_NEW_ADMIN_PERMS from the real user-ops.js ───────
const ALL_PERMS_LINE = extractLine(USER_OPS_SRC, 'const ALL_PERMS = ');
const DEFAULT_PERMS_LINE = extractLine(USER_OPS_SRC, 'const DEFAULT_NEW_ADMIN_PERMS = ');
// eslint-disable-next-line no-eval
const ALL_PERMS = eval(ALL_PERMS_LINE.replace(/^const\s+ALL_PERMS\s*=\s*/, '').replace(/;$/, ''));
// eslint-disable-next-line no-eval
const DEFAULT_NEW_ADMIN_PERMS = eval(DEFAULT_PERMS_LINE.replace(/^const\s+DEFAULT_NEW_ADMIN_PERMS\s*=\s*/, '').replace(/;$/, ''));

check('ALL_PERMS is exactly the six documented keys', () => {
  assertEqual([...ALL_PERMS].sort(), ['analytics', 'finance', 'integrations', 'reports', 'settings', 'team'].sort());
});

// ── 2. newAdminPermissions() — extracted verbatim from user-ops.js and run
//      against a stub req/isOwner/callerPerms, so this tests the REAL function.
const newAdminPermissionsSrc = extractBlock(USER_OPS_SRC, 'function newAdminPermissions()');
function runNewAdminPermissions(req, isOwner, callerPerms) {
  // eslint-disable-next-line no-new-func
  const factory = new Function('req', 'isOwner', 'callerPerms', 'ALL_PERMS', 'DEFAULT_NEW_ADMIN_PERMS',
    `${newAdminPermissionsSrc}\nreturn newAdminPermissions();`);
  return factory(req, isOwner, callerPerms, ALL_PERMS, DEFAULT_NEW_ADMIN_PERMS);
}

check('default new-admin permissions (Master Admin creator, no explicit list) = DEFAULT_NEW_ADMIN_PERMS', () => {
  const result = runNewAdminPermissions({ body: {} }, true, ALL_PERMS.slice());
  assertEqual([...result].sort(), [...DEFAULT_NEW_ADMIN_PERMS].sort());
});

check('default new-admin permissions are clipped to the CALLER\'s own permissions (an admin can never grant what they lack)', () => {
  // Caller (a plain admin) only holds 'team' and 'settings' — even though
  // DEFAULT_NEW_ADMIN_PERMS includes reports/finance too, those must NOT
  // appear in the new admin's default permissions.
  const result = runNewAdminPermissions({ body: {} }, false, ['team', 'settings']);
  assertEqual([...result].sort(), ['settings', 'team']);
  if (result.includes('finance') || result.includes('reports')) {
    throw new Error('caller without finance/reports must not be able to grant them by default');
  }
});

check('Master Admin MAY pass an explicit permissions[] overriding the default', () => {
  const result = runNewAdminPermissions({ body: { permissions: ['analytics', 'integrations'] } }, true, ALL_PERMS.slice());
  assertEqual([...result].sort(), ['analytics', 'integrations']);
});

check('a non-owner\'s explicit permissions[] is ignored (falls back to the clipped default, not a self-escalation)', () => {
  const result = runNewAdminPermissions({ body: { permissions: ['finance', 'integrations'] } }, false, ['team']);
  assertEqual(result, ['team']); // DEFAULT_NEW_ADMIN_PERMS ∩ ['team'] — the explicit list is NOT honoured
});

// ── 3. "can't touch someone with more access" — extracted from user-ops.js's
//      edit-admin/delete-admin gate AND from dashboard.html's renderAdminsTable.
const hasMoreLine = extractLine(USER_OPS_SRC, 'const hasMore = targetPerms.some');
function serverHasMore(targetPerms, callerPerms) {
  // eslint-disable-next-line no-new-func
  const factory = new Function('targetPerms', 'callerPerms', `return (${hasMoreLine.replace(/^const hasMore = /, '').replace(/;$/, '')});`);
  return factory(targetPerms, callerPerms);
}

check('API layer: target with a permission the caller lacks -> hasMore = true (edit/delete refused)', () => {
  assertEqual(serverHasMore(['finance'], ['team']), true);
});
check('API layer: target permissions are a subset of caller\'s -> hasMore = false (edit/delete allowed)', () => {
  assertEqual(serverHasMore(['team'], ['team', 'finance']), false);
});
check('API layer: identical permission sets -> hasMore = false', () => {
  assertEqual(serverHasMore(['team', 'settings'], ['team', 'settings']), false);
});

const canManageLine = extractLine(DASHBOARD_SRC, 'const canManage = window.ACCESS.owner');
function uiCanManage(owner, perms, myPerms) {
  const ACCESS = { owner };
  // eslint-disable-next-line no-new-func
  const factory = new Function('window', 'perms', 'myPerms', `const ${canManageLine.replace(/^const /, '')}\nreturn canManage;`);
  return factory({ ACCESS }, perms, myPerms);
}

check('dashboard UI: Edit/Remove hidden when target holds a permission the viewer lacks', () => {
  assertEqual(uiCanManage(false, ['finance'], ['team']), false);
});
check('dashboard UI: Edit/Remove shown when the viewer holds every permission the target has', () => {
  assertEqual(uiCanManage(false, ['team'], ['team', 'finance']), true);
});
check('dashboard UI: Master Admin can always manage, regardless of the target\'s permissions', () => {
  assertEqual(uiCanManage(true, ['analytics', 'reports', 'team', 'settings', 'finance', 'integrations'], []), true);
});

// ── 4. PANEL_PERM covers every panel id that exists in dashboard.html ──────
const panelPermSrc = extractBlock(DASHBOARD_SRC, 'const PANEL_PERM = ');
// eslint-disable-next-line no-new-func
const PANEL_PERM = new Function(`return (${panelPermSrc.replace(/^const PANEL_PERM = /, '').replace(/;\s*$/, '')});`)();

const panelTitlesSrc = extractBlock(DASHBOARD_SRC, 'const panelTitles = {');
// eslint-disable-next-line no-new-func
const panelTitles = new Function(`return (${panelTitlesSrc.replace(/^const panelTitles = /, '').replace(/;\s*$/, '')});`)();

check('PANEL_PERM has an entry (permission key, or explicit null for day-to-day) for every real panel id', () => {
  const panelIds = Object.keys(panelTitles);
  if (!panelIds.length) throw new Error('could not extract any panel ids from panelTitles — extraction likely broken');
  const missing = panelIds.filter((id) => !Object.prototype.hasOwnProperty.call(PANEL_PERM, id));
  if (missing.length) throw new Error(`panel id(s) with no PANEL_PERM entry at all: ${missing.join(', ')}`);
});

check('PANEL_PERM has no stray entries for panel ids that don\'t actually exist', () => {
  const panelIds = new Set(Object.keys(panelTitles));
  const stray = Object.keys(PANEL_PERM).filter((id) => !panelIds.has(id));
  if (stray.length) throw new Error(`PANEL_PERM entry for non-existent panel id(s): ${stray.join(', ')}`);
});

check('every non-null PANEL_PERM value is one of the six real permission keys, or the \'__owner_only__\' sentinel', () => {
  // '__owner_only__' (commit 1aeb7bd) is not a real admin_emails.permissions
  // key — it deliberately hides money-bearing panels from every non-owner
  // admin regardless of their permission flags. See PANEL_PERM's own comment
  // in admin/dashboard.html.
  // '__inv__' and '__inv_master__' (Inventory module, admin/inventory.js) are likewise not admin_emails.permissions keys: the
  // Inventory menu follows the server-side inventory role (public.inv_my_access), and the database enforces every action itself.
  const bad = Object.entries(PANEL_PERM).filter(([, v]) => v != null && v !== '__owner_only__' && v !== '__inv__' && v !== '__inv_master__' && !ALL_PERMS.includes(v));
  if (bad.length) throw new Error(`invalid permission key(s): ${JSON.stringify(bad)}`);
});

check('increport is owner-only (commit 1aeb7bd: incentive_earnings is money, hidden from every non-owner admin regardless of reports/finance permission)', () => {
  if (PANEL_PERM.increport !== '__owner_only__') throw new Error(`increport is '${PANEL_PERM.increport}', expected '__owner_only__'`);
});

// Extracts just the parenthesised condition of the FIRST `if (...)` found
// at/after marker (depth-counting, so nested parens inside are fine) —
// unlike extractLine/extractBlock, this pulls out a pure boolean expression
// with no `return`/`res.status(...)` statement bodies to worry about.
function extractIfCondition(src, marker) {
  const start = src.indexOf(marker);
  if (start === -1) throw new Error(`marker not found: ${marker}`);
  const openParen = src.indexOf('(', start);
  if (openParen === -1) throw new Error(`no '(' after marker: ${marker}`);
  let depth = 0, i = openParen;
  for (; i < src.length; i++) {
    if (src[i] === '(') depth++;
    else if (src[i] === ')') { depth--; if (depth === 0) { i++; break; } }
  }
  return src.slice(openParen, i);
}

// ── 5. "can't touch a Master Admin" — extracted from user-ops.js's
//      edit-admin/delete-admin gate (the ownerRows?.length check, run BEFORE
//      the hasMore permission-subset check tested above).
const ownerGuardCond = extractIfCondition(USER_OPS_SRC, 'if (ownerRows?.length) return');
function serverRefusesOwnerTarget(ownerRowsLen) {
  const ownerRows = ownerRowsLen ? Array(ownerRowsLen).fill({}) : [];
  // eslint-disable-next-line no-new-func
  const factory = new Function('ownerRows', `return !!${ownerGuardCond};`);
  return factory(ownerRows);
}

check('API layer: target email is ALSO in owner_emails -> edit/delete-admin refused even for a non-owner caller', () => {
  assertEqual(serverRefusesOwnerTarget(1), true);
});
check('API layer: target email is NOT in owner_emails -> the Master-Admin guard does not refuse', () => {
  assertEqual(serverRefusesOwnerTarget(0), false);
});

// ── 6. Installer-targeted actions refuse an id that isn't actually an
//      installer / is also admin/owner/sales — mirror the real guard in
//      user-ops.js's delete-installer / reset-installer-password branch.
const installerGuardCond = extractIfCondition(USER_OPS_SRC, 'if (adminHit?.length || ownerHit?.length || salesHit?.length)');
function installerActionRefused(adminLen, ownerLen, salesLen) {
  const mk = (n) => (n ? Array(n).fill({}) : []);
  const adminHit = mk(adminLen), ownerHit = mk(ownerLen), salesHit = mk(salesLen);
  // eslint-disable-next-line no-new-func
  const factory = new Function('adminHit', 'ownerHit', 'salesHit', `return !!${installerGuardCond};`);
  return factory(adminHit, ownerHit, salesHit);
}

check('installer-targeted action: id also belongs to an admin -> refused', () => {
  assertEqual(installerActionRefused(1, 0, 0), true);
});
check('installer-targeted action: id also belongs to a Master Admin -> refused', () => {
  assertEqual(installerActionRefused(0, 1, 0), true);
});
check('installer-targeted action: id also belongs to a sales user -> refused', () => {
  assertEqual(installerActionRefused(0, 0, 1), true);
});
check('installer-targeted action: id belongs ONLY to an installer -> allowed', () => {
  assertEqual(installerActionRefused(0, 0, 0), false);
});

// ── 7. Sales-targeted actions (edit-sales password path / set-sales-active /
//      delete-sales) refuse an id that's also an admin/owner — mirror the
//      real guard in user-ops.js's requireSalesTarget().
const salesGuardCond = extractIfCondition(USER_OPS_SRC, 'if (adminHit?.length || ownerHit?.length) {');
function salesActionRefused(adminLen, ownerLen) {
  const mk = (n) => (n ? Array(n).fill({}) : []);
  const adminHit = mk(adminLen), ownerHit = mk(ownerLen);
  // eslint-disable-next-line no-new-func
  const factory = new Function('adminHit', 'ownerHit', `return !!${salesGuardCond};`);
  return factory(adminHit, ownerHit);
}

check('sales-targeted action: id also belongs to an admin -> refused', () => {
  assertEqual(salesActionRefused(1, 0), true);
});
check('sales-targeted action: id also belongs to a Master Admin -> refused', () => {
  assertEqual(salesActionRefused(0, 1), true);
});
check('sales-targeted action: id belongs ONLY to a sales user -> allowed', () => {
  assertEqual(salesActionRefused(0, 0), false);
});

// ── 8. v131 migration's backfill DO-block guard: the grandfather UPDATE
//      (reset every admin to the default permissions) must be nested inside
//      the "column_is_new" branch, so a re-run of the migration file (where
//      the column already exists) never re-executes it. Extracted from the
//      REAL migration SQL, not a hand-copied stand-in.
const backfillMarker = 'DECLARE column_is_new boolean;';
const backfillStart = V131_SQL.indexOf(backfillMarker);
if (backfillStart === -1) throw new Error('v131 backfill DO-block marker not found — extraction broken');
const backfillEnd = V131_SQL.indexOf('END $$;', backfillStart);
const backfillBlock = V131_SQL.slice(backfillStart, backfillEnd === -1 ? V131_SQL.length : backfillEnd);

check('v131 backfill: the grandfather UPDATE only runs inside the column_is_new guard (re-run safe)', () => {
  const ifMatch = /IF\s+column_is_new\s+THEN([\s\S]*?)END IF;/.exec(backfillBlock);
  if (!ifMatch) throw new Error('could not find "IF column_is_new THEN ... END IF;" in the backfill DO block');
  const guardedBody = ifMatch[1];
  const hasUpdate = /UPDATE\s+admin_emails/i.test(guardedBody);
  if (!hasUpdate) throw new Error('the grandfather UPDATE is not inside the column_is_new guard — a re-run would reset everyone\'s customized permissions');
  // The guard is literally "does the UPDATE text execute" gated on
  // column_is_new — simulate both branches the same way Postgres would:
  // the IF body (and therefore the UPDATE) only runs when column_is_new is true.
  function backfillRuns(columnIsNew) { return columnIsNew ? hasUpdate : false; }
  assertEqual(backfillRuns(true), true, 'first run (column just added) must grandfather existing admins onto the default permissions');
  assertEqual(backfillRuns(false), false, 're-run (column already existed) must NOT touch admin_emails.permissions again');
});

// ── 9. The default permission set (everything except analytics — Analytics
//      and Master Admin management are Master-Admin-only, matching the live
//      site) must agree across the SQL migration's column DEFAULT, its
//      backfill UPDATE, and user-ops.js's DEFAULT_NEW_ADMIN_PERMS.
const EXPECTED_DEFAULT = ['reports', 'team', 'settings', 'finance', 'integrations'];

check('default permission set excludes analytics and includes the other five', () => {
  assertEqual([...DEFAULT_NEW_ADMIN_PERMS].sort(), [...EXPECTED_DEFAULT].sort());
});

check('v131 SQL column DEFAULT matches the default permission set', () => {
  const m = /ADD COLUMN permissions text\[\] NOT NULL DEFAULT '\{([^}]*)\}'/.exec(V131_SQL);
  if (!m) throw new Error('could not find the admin_emails.permissions column DEFAULT in v131 SQL');
  const sqlDefault = m[1].split(',').filter(Boolean);
  assertEqual([...sqlDefault].sort(), [...EXPECTED_DEFAULT].sort());
});

check('v131 SQL backfill UPDATE matches the default permission set', () => {
  const m = /SET permissions = ARRAY\[([^\]]*)\]/.exec(backfillBlock);
  if (!m) throw new Error('could not find the backfill UPDATE ... SET permissions = ARRAY[...] in v131 SQL');
  const sqlBackfill = m[1].split(',').map((s) => s.trim().replace(/^'|'$/g, '')).filter(Boolean);
  assertEqual([...sqlBackfill].sort(), [...EXPECTED_DEFAULT].sort());
});

// ── 10a. No page's own Supabase client setup may resolve to a *.supabase.co
//      URL when the browser's hostname is localhost/127.0.0.1. Catches the
//      exact dashboard.html/portal.html bug found in the browser: a page
//      that calls createClient() directly (instead of using the shared
//      window.db from shared/supabase.js) must have its OWN IS_LOCAL_HOST
//      branch, checked first, or a local sign-in silently talks to the real
//      dev/production Supabase project instead of local-backend/.
function findClientSetupFiles() {
  const out = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (['node_modules', 'local-backend', 'migrations', '.git', '.wrangler'].includes(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!/\.(html|js)$/.test(entry.name)) continue;
      if (full === __filename) continue; // this file's own extraction code contains the literal "createClient("
      const src = fs.readFileSync(full, 'utf8');
      // Only browser-side clients branch on window.location.hostname at all;
      // server-side clients (api/*.js) read SUPABASE_URL from process.env,
      // which is a deploy/wrangler config concern, not this check's.
      if (/createClient\(/.test(src) && /window\.location\.hostname/.test(src)) out.push(full);
    }
  }
  walk(ROOT);
  return out;
}

function resolveSupabaseUrlFor(src, hostname) {
  // Extract from the first "const IS_LOCAL_HOST"/"const IS_DEV_HOST" (whichever
  // comes first) through the "const SUPABASE_URL = ...;" ternary chain, and
  // eval it against a stubbed window.location.hostname — the real logic, not
  // a hand-copied stand-in.
  const startMarkers = ['const IS_LOCAL_HOST', 'const IS_DEV_HOST'].map((m) => src.indexOf(m)).filter((i) => i !== -1);
  if (!startMarkers.length) return null; // this file's createClient() doesn't use the host-branch pattern at all
  const start = Math.min(...startMarkers);
  const urlMarker = 'const SUPABASE_URL';
  const urlStart = src.indexOf(urlMarker, start);
  if (urlStart === -1) return null;
  const urlEnd = src.indexOf(';', urlStart);
  const block = src.slice(start, urlEnd + 1);
  // eslint-disable-next-line no-new-func
  const factory = new Function('window', `${block}\nreturn SUPABASE_URL;`);
  return factory({ location: { hostname } });
}

check('no page\'s Supabase client can resolve to *.supabase.co on localhost/127.0.0.1', () => {
  const files = findClientSetupFiles();
  if (!files.length) throw new Error('found no files with createClient( at all — extraction likely broken');
  const bad = [];
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    for (const hostname of ['localhost', '127.0.0.1']) {
      let url;
      try {
        url = resolveSupabaseUrlFor(src, hostname);
      } catch (e) {
        bad.push(`${path.relative(ROOT, file)} (${hostname}): could not evaluate client setup - ${e.message}`);
        continue;
      }
      if (url == null) {
        bad.push(`${path.relative(ROOT, file)}: has createClient() but no IS_LOCAL_HOST/IS_DEV_HOST host-branch guard at all`);
      } else if (/supabase\.co/.test(url)) {
        bad.push(`${path.relative(ROOT, file)} (${hostname}): resolves to ${url}`);
      }
    }
  }
  if (bad.length) throw new Error(bad.join('; '));
});

// ── 10. Live checks against the local Postgres backend (local-backend/),
//      if it's running — signs in as each real test account and hits the
//      actual local /auth/v1 and /rest/v1 (PostgREST) endpoints, so this
//      confirms RLS/has_admin_perm() still enforce the same matrix as the
//      pure-JS checks above, end to end, not just in extracted source text.
//      Skips (not fails) if local-backend/.env doesn't exist or isn't up —
//      this file must still pass in CI/anyone without the local stack.
(async () => {
  const envPath = path.join(ROOT, 'local-backend', '.env');
  if (!fs.existsSync(envPath)) {
    console.log('\nSKIP live /rest/v1 checks: local-backend/.env not found (local stack not set up)');
    finish();
    return;
  }
  const env = {};
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m) env[m[1]] = m[2];
  }
  const BACKEND = `http://127.0.0.1:${env.H2O_BACKEND_PORT || 9100}`;
  const REST = `http://127.0.0.1:${env.H2O_POSTGREST_PORT || 3100}`;

  async function post(url, body, headers = {}) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body)
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    } catch {
      return null;
    }
  }

  async function login(email) {
    return post(`${BACKEND}/auth/v1/token?grant_type=password`, { email, password: env.H2O_TEST_PASSWORD });
  }

  const probe = await login('h2o.master.test@example.com');
  if (!probe) {
    console.log('\nSKIP live /rest/v1 checks: local-backend not reachable (run local-backend/start.ps1 first)');
    finish();
    return;
  }

  async function checkAsync(name, fn) {
    try {
      await fn();
      console.log(`PASS  ${name}`);
    } catch (e) {
      failures++;
      console.log(`FAIL  ${name}`);
      console.log(`      ${e.message}`);
    }
  }

  await checkAsync('live: master.test signs in and my_admin_access() -> is_owner true', async () => {
    const r = await login('h2o.master.test@example.com');
    if (r.status !== 200) throw new Error(`sign-in status ${r.status}`);
    const access = await post(`${REST}/rpc/my_admin_access`, {}, { Authorization: `Bearer ${r.body.access_token}` });
    if (access.body.is_owner !== true) throw new Error(`is_owner was ${access.body.is_owner}`);
  });

  await checkAsync('live: admin.test gets the 5-permission default (no analytics)', async () => {
    const r = await login('h2o.admin.test@example.com');
    const access = await post(`${REST}/rpc/my_admin_access`, {}, { Authorization: `Bearer ${r.body.access_token}` });
    assertEqual([...access.body.permissions].sort(), ['reports', 'team', 'settings', 'finance', 'integrations'].sort());
  });

  await checkAsync('live: limited.test is restricted to just [reports]', async () => {
    const r = await login('h2o.limited.test@example.com');
    const access = await post(`${REST}/rpc/my_admin_access`, {}, { Authorization: `Bearer ${r.body.access_token}` });
    assertEqual(access.body.permissions, ['reports']);
  });

  await checkAsync('live: wrong password is rejected with invalid_credentials (no user enumeration)', async () => {
    const r = await post(`${BACKEND}/auth/v1/token?grant_type=password`,
      { email: 'h2o.master.test@example.com', password: 'definitely-wrong' });
    if (r.status !== 400 || r.body.error_code !== 'invalid_credentials') {
      throw new Error(`expected 400/invalid_credentials, got ${r.status}/${r.body && r.body.error_code}`);
    }
  });

  // ── Installer & Sales live round-trips, cross-role rejection, data
  //    isolation, and end-to-end user creation (Phase 1 extension). All of
  //    these call the REAL production auth gates (api/admin/_auth.js's
  //    requireAdmin, api/sales/_auth.js's requireSales, and the real
  //    api/admin/user-ops.js handler) against the running local backend —
  //    nothing here is a hand-copied stand-in.
  async function authUser(token) {
    const r = await fetch(`${BACKEND}/auth/v1/user`, { headers: { Authorization: `Bearer ${token}` } });
    return r.json();
  }
  async function get(url, token) {
    const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    return { status: r.status, body: await r.json().catch(() => null) };
  }

  let installerToken, installerId, salesToken, salesId;

  await checkAsync('live: installer.test signs in (installer login round-trip)', async () => {
    const r = await login('h2o.installer.test@example.com');
    if (r.status !== 200) throw new Error(`sign-in status ${r.status}`);
    installerToken = r.body.access_token;
    installerId = (await authUser(installerToken)).id;
    if (!installerId) throw new Error('no user id resolved from /auth/v1/user');
  });

  await checkAsync('live: installer.test resolves to the installers table, own row only (dashboard-redirect source of truth, mirrors installer/login.html)', async () => {
    const r = await get(`${REST}/installers?select=id`, installerToken);
    if (r.status !== 200) throw new Error(`status ${r.status}`);
    if (!Array.isArray(r.body) || r.body.length !== 1 || r.body[0].id !== installerId) {
      throw new Error(`expected exactly the caller's own installer row, got ${JSON.stringify(r.body)}`);
    }
  });

  await checkAsync('live: installer.test does not also resolve as admin/owner (roles don\'t cross-match)', async () => {
    const access = await post(`${REST}/rpc/my_admin_access`, {}, { Authorization: `Bearer ${installerToken}` });
    if (access.body.is_owner !== false || (access.body.permissions && access.body.permissions.length)) {
      throw new Error(`installer unexpectedly resolved admin access: ${JSON.stringify(access.body)}`);
    }
  });

  await checkAsync('live: sales.test signs in (sales login round-trip)', async () => {
    const r = await login('h2o.sales.test@example.com');
    if (r.status !== 200) throw new Error(`sign-in status ${r.status}`);
    salesToken = r.body.access_token;
    salesId = (await authUser(salesToken)).id;
    if (!salesId) throw new Error('no user id resolved from /auth/v1/user');
  });

  // sales_users is deliberately RLS-on/no-policies/REVOKE ALL (see
  // migrations/v51_sales_users.sql) — a sales user has NO direct REST access
  // to it, by design. The dashboard-redirect source of truth is instead
  // api/sales/_auth.js's requireSales(), which reads it with the service
  // role — that's what's actually asserted below, once requireSales is wired.

  // Route the REAL requireAdmin/requireSales/user-ops handler's fetch() calls
  // to the local backend (9100) / PostgREST (3100) the same way
  // worker/index.js's proxyLocalSupabase does for a single-origin deploy —
  // this lets us exercise the actual production gate code directly in Node,
  // with no wrangler dev server needed, and without reimplementing any of it.
  const LOCAL_DEV_PLACEHOLDER = 'http://local-dev-placeholder';
  const REAL_FETCH = global.fetch;
  global.fetch = (url, opts) => {
    if (typeof url === 'string' && url.startsWith(LOCAL_DEV_PLACEHOLDER)) {
      const path = url.slice(LOCAL_DEV_PLACEHOLDER.length);
      if (path.startsWith('/auth/v1/') || path.startsWith('/storage/v1/')) url = BACKEND + path;
      else if (path.startsWith('/rest/v1/')) url = REST + path.slice('/rest/v1'.length);
    }
    return REAL_FETCH(url, opts);
  };
  // Non-empty on purpose: api/admin/_auth.js's `if (!SUPABASE_URL)` guard
  // would otherwise mistake an empty string for "not configured".
  process.env.SUPABASE_URL = LOCAL_DEV_PLACEHOLDER;
  process.env.SUPABASE_SERVICE_ROLE_KEY = env.H2O_SERVICE_ROLE_KEY;
  delete require.cache[require.resolve('../api/admin/_auth.js')];
  delete require.cache[require.resolve('../api/sales/_auth.js')];
  delete require.cache[require.resolve('../api/admin/user-ops.js')];
  const { requireAdmin } = require('../api/admin/_auth.js');
  const { requireSales } = require('../api/sales/_auth.js');
  const userOpsHandler = require('../api/admin/user-ops.js');

  function fakeReqRes(token, body) {
    const req = { method: 'POST', headers: { authorization: `Bearer ${token}` }, body };
    const state = { statusCode: 200, body: undefined };
    const res = {
      setHeader() { return res; },
      status(c) { state.statusCode = c; return res; },
      json(o) { state.body = o; return res; },
      end() { return res; }
    };
    return { req, res, state };
  }

  await checkAsync('live: installer.test token is REJECTED (403) by the real requireAdmin() gate', async () => {
    let threw = false, status;
    try { await requireAdmin({ headers: { authorization: `Bearer ${installerToken}` } }); }
    catch (e) { threw = true; status = e.status; }
    if (!threw || status !== 403) throw new Error(`expected a 403 throw, got threw=${threw} status=${status}`);
  });

  await checkAsync('live: sales.test token is REJECTED (403) by the real requireAdmin() gate', async () => {
    let threw = false, status;
    try { await requireAdmin({ headers: { authorization: `Bearer ${salesToken}` } }); }
    catch (e) { threw = true; status = e.status; }
    if (!threw || status !== 403) throw new Error(`expected a 403 throw, got threw=${threw} status=${status}`);
  });

  await checkAsync('live: sales.test resolves correctly through the real requireSales() gate (active, own name/email) — dashboard-redirect source of truth, mirrors admin/login.html\'s homeFor()', async () => {
    const ctx = await requireSales({ headers: { authorization: `Bearer ${salesToken}` } });
    if (ctx.userId !== salesId) throw new Error(`requireSales resolved userId ${ctx.userId}, expected ${salesId}`);
  });

  await checkAsync('live: installer.test token is REJECTED (403) by the real requireSales() gate', async () => {
    let threw = false, status;
    try { await requireSales({ headers: { authorization: `Bearer ${installerToken}` } }); }
    catch (e) { threw = true; status = e.status; }
    if (!threw || status !== 403) throw new Error(`expected a 403 throw, got threw=${threw} status=${status}`);
  });

  await checkAsync('live: the real api/admin/user-ops.js handler 403s a non-admin (installer) caller over an HTTP-shaped req/res', async () => {
    const { req, res, state } = fakeReqRes(installerToken, { action: 'list-admins' });
    await userOpsHandler(req, res);
    if (state.statusCode !== 403) throw new Error(`expected 403, got ${state.statusCode}: ${JSON.stringify(state.body)}`);
  });

  await checkAsync('live: installer.test cannot see another installer\'s assigned bookings (RLS installer_id scoping)', async () => {
    const r = await get(`${REST}/bookings?select=id,installer_id,status`, installerToken);
    if (r.status !== 200) throw new Error(`status ${r.status}`);
    const foreign = (r.body || []).filter((b) => b.installer_id && b.installer_id !== installerId);
    if (foreign.length) throw new Error(`installer can see ${foreign.length} booking(s) assigned to a different installer`);
  });

  await checkAsync('live: installer.test cannot read invoices (financial data) via RLS', async () => {
    const r = await get(`${REST}/invoices?select=id`, installerToken);
    if (r.status === 200 && Array.isArray(r.body) && r.body.length > 0) {
      throw new Error(`installer can read ${r.body.length} invoice row(s)`);
    }
  });

  await checkAsync('live: sales.test cannot read invoices (financial data) via RLS', async () => {
    const r = await get(`${REST}/invoices?select=id`, salesToken);
    if (r.status === 200 && Array.isArray(r.body) && r.body.length > 0) {
      throw new Error(`sales can read ${r.body.length} invoice row(s)`);
    }
  });

  // ── Anonymous-access RLS/grant hardening (post leftover-policy cleanup).
  //    Confirms against the live DB catalogue + a real anon REST round-trip,
  //    not extracted source — these are exactly the policies/grants reviewed
  //    and fixed by hand against the running local Postgres.
  let dbPool = null;
  let dbWithRole = null;
  try {
    delete require.cache[require.resolve('../local-backend/scripts/_loadenv.js')];
    delete require.cache[require.resolve('../local-backend/db.js')];
    require('../local-backend/scripts/_loadenv.js')();
    const dbMod = require('../local-backend/db.js');
    dbPool = dbMod.pool;
    dbWithRole = dbMod.withRole;
  } catch {
    dbPool = null;
    dbWithRole = null;
  }
  // h2o_authenticator (what `dbPool` connects as) is LOGIN NOINHERIT with no
  // direct grants of its own - any query against an app table (bookings,
  // installers, etc) must go through dbWithRole('service_role', ...), the
  // same SET LOCAL ROLE pattern local-backend/server.js itself uses. Only
  // pg_catalog/information_schema reads (to_regclass, pg_policies) work
  // directly on dbPool.
  function dbQuery(sql, params) {
    return dbWithRole('service_role', (c) => c.query(sql, params));
  }

  await checkAsync('live: the 3 leftover-permissive policies are gone from pg_policies ("bookings select all" / "bookings update all" / "installers select authenticated")', async () => {
    if (!dbPool) throw new Error('local-backend/db.js not reachable — cannot inspect pg_policies');
    const r = await dbPool.query(
      "SELECT tablename, policyname FROM pg_policies WHERE tablename IN ('bookings','installers') AND policyname IN ('bookings select all','bookings update all','installers select authenticated')"
    );
    if (r.rows.length) throw new Error(`still present: ${JSON.stringify(r.rows)}`);
  });

  await checkAsync('live: migrations/v135_tighten_customer_rls.sql removed bookings_anon_read entirely — anon listing bookings now returns zero rows, not real data (RLS with no matching policy denies silently: 200 OK, empty array — not an error status)', async () => {
    const r = await fetch(`${REST}/bookings?select=id&limit=1`);
    const body = await r.json().catch(() => null);
    if (r.status !== 200 || !Array.isArray(body) || body.length !== 0) {
      throw new Error(`expected 200 with an empty array (no anon SELECT policy left at all), got ${r.status} ${JSON.stringify(body)}`);
    }
  });

  await checkAsync('live: anon cannot update ANY booking at all now (bookings_anon_update was dropped) — not just status-restricted, genuinely zero rows affected', async () => {
    const ins = await dbQuery(
      "INSERT INTO bookings (customer_name, customer_phone, slot_date, slot_hour, status) VALUES ('RBAC Anon-Update Test', '966500099998', '2099-02-03', 9, 'upcoming') RETURNING id", []
    );
    const testId = ins.rows[0].id;
    try {
      const r = await fetch(`${REST}/bookings?id=eq.${testId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
        body: JSON.stringify({ status: 'completed' })
      });
      const body = await r.json().catch(() => null);
      const applied = Array.isArray(body) && body.length > 0;
      if (applied) throw new Error(`anon was able to update a booking with no UPDATE policy at all: ${JSON.stringify(body)}`);
      const after = await dbQuery('SELECT status FROM bookings WHERE id = $1', [testId]);
      if (after.rows[0].status !== 'upcoming') throw new Error(`booking status changed to ${after.rows[0].status} despite anon having no UPDATE policy`);
    } finally {
      await dbQuery('DELETE FROM bookings WHERE id = $1', [testId]).catch(() => {});
    }
  });

  await checkAsync('live: anon reading installers with the allowed column set (id,name,is_active) succeeds', async () => {
    const r = await fetch(`${REST}/installers?select=id,name,is_active&limit=1`);
    const body = await r.json().catch(() => null);
    if (r.status !== 200 || !Array.isArray(body) || !body.length) {
      throw new Error(`expected anon to be able to read at least one installer row (narrowed columns), got status ${r.status} body ${JSON.stringify(body)}`);
    }
  });

  await checkAsync('live: anon is denied outright when requesting phone/email on installers (column-scoped grant, not just the RLS policy — PostgREST/Postgres refuse the whole query rather than silently drop ungranted columns)', async () => {
    const r = await fetch(`${REST}/installers?select=id,name,phone,email&limit=1`);
    const body = await r.json().catch(() => null);
    if (r.status === 200) throw new Error(`anon was able to select phone/email on installers: ${JSON.stringify(body)}`);
    if (body && body.code !== '42501') throw new Error(`expected a permission-denied (42501) error, got ${JSON.stringify(body)}`);
  });

  await checkAsync("live: anon can still create a booking (bookings_anon_insert) but migrations/v135_tighten_customer_rls.sql means it can no longer read ANY booking back directly — not even the one it just created (INSERT...RETURNING itself now fails, since RETURNING needs a SELECT policy anon no longer has at all); reading your own data now requires api/customer-self.js's verified token", async () => {
    // Prefer: return=minimal — anon has no SELECT policy on bookings at all
    // now, so asking for the row back (the default 'return=representation')
    // would itself fail with a false-looking RLS error on the INSERT.
    const createRes = await fetch(`${REST}/bookings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Prefer: 'return=minimal' },
      body: JSON.stringify({
        customer_name: 'RBAC Check Temp Customer',
        customer_phone: '0500000000',
        slot_date: '2099-01-01',
        slot_hour: 9,
        status: 'upcoming'
      })
    });
    if (createRes.status !== 201) {
      const body = await createRes.text().catch(() => '');
      throw new Error(`anon booking creation failed: ${createRes.status} ${body}`);
    }
    // Confirm anon genuinely cannot read it back at all (not just unscoped —
    // completely denied), using the service role to find the row for cleanup.
    const { rows } = await dbQuery("SELECT id FROM bookings WHERE customer_phone = '0500000000' AND slot_date = '2099-01-01' ORDER BY created_at DESC LIMIT 1");
    const newId = rows[0] && rows[0].id;
    try {
      const readBack = await fetch(`${REST}/bookings?id=eq.${newId}&select=id,customer_phone`);
      const readRows = await readBack.json().catch(() => null);
      if (Array.isArray(readRows) && readRows.length > 0) {
        throw new Error(`anon could still read back a booking it should have zero SELECT access to: ${JSON.stringify(readRows)}`);
      }
    } finally {
      if (newId) await dbQuery('DELETE FROM bookings WHERE id = $1', [newId]).catch(() => {});
    }
  });

  await checkAsync('live: installer.test cannot read another installer\'s full row (phone/email) now that "installers select authenticated" is gone — installers_admin_read/installers_installer_self are the only authenticated paths', async () => {
    const r = await get(`${REST}/installers?select=id,name,phone,email`, installerToken);
    if (r.status !== 200) throw new Error(`status ${r.status}`);
    const foreign = (r.body || []).filter((row) => row.id !== installerId);
    if (foreign.length) throw new Error(`installer can see ${foreign.length} other installer row(s) (expected only its own via installers_installer_self)`);
  });

  await checkAsync('live: Master Admin creates a new installer login end-to-end via the real user-ops handler, and it can sign in (then cleaned up)', async () => {
    const masterToken = (await login('h2o.master.test@example.com')).body.access_token;
    const newEmail = `h2o.phase1.${Date.now()}@example.com`;
    const { req, res, state } = fakeReqRes(masterToken, {
      action: 'create-installer', email: newEmail, password: env.H2O_TEST_PASSWORD, name: 'Phase1 Temp Installer'
    });
    await userOpsHandler(req, res);
    if (state.statusCode !== 201) throw new Error(`create-installer failed: ${state.statusCode} ${JSON.stringify(state.body)}`);
    const newId = state.body.id;
    try {
      const signIn = await login(newEmail);
      if (signIn.status !== 200) throw new Error(`newly created installer could not sign in: ${signIn.status}`);
    } finally {
      // Clean up so this script stays rerunnable — never leaves a stray account behind.
      const { req: delReq, res: delRes, state: delState } = fakeReqRes(masterToken, { action: 'delete-installer', userId: newId });
      await userOpsHandler(delReq, delRes);
      if (delState.statusCode !== 200) throw new Error(`cleanup delete-installer failed: ${delState.statusCode} ${JSON.stringify(delState.body)}`);
    }
  });

  // ── Customer cross-account booking isolation (worker/index.js's
  //    guardAnonBookingsRequest, added alongside api/otp.js actually being
  //    wired into customer/book.html for the first time). Extracted straight
  //    from worker/index.js — not reimplemented — and exercised against
  //    REAL tokens issued by the REAL api/otp.js handler (dry-run SMS, so no
  //    message is actually sent), against two REAL booking rows. This is the
  //    thing that stops one customer from reading or cancelling/rescheduling
  //    another customer's booking even when they can see/guess its id.
  let customerOtpsTableExists = false;
  if (dbPool) {
    try {
      // NOT information_schema.tables: that view is privilege-filtered, and
      // this base connection role (h2o_authenticator) has no direct grant on
      // the table until a SET ROLE happens below - it would report "missing"
      // even once the table exists. to_regclass() just resolves the OID,
      // unfiltered by privilege.
      const t = await dbPool.query("SELECT to_regclass('public.customer_otps') AS reg");
      customerOtpsTableExists = !!(t.rows[0] && t.rows[0].reg);
    } catch { customerOtpsTableExists = false; }
  }
  if (dbPool && !customerOtpsTableExists) {
    await checkAsync('live: customer_otps table exists (migrations/v132_customer_otp.sql applied)', async () => {
      throw new Error('customer_otps is missing — api/otp.js cannot issue a real token without it, so the customer cross-account isolation checks below cannot run. Apply migrations/v132_customer_otp.sql to the local DB, then re-run this script.');
    });
  }
  if (dbPool && customerOtpsTableExists) {
    const guardSrc = [
      extractLine(WORKER_SRC, 'const LOCAL_POSTGREST_URL = '),
      extractBlock(WORKER_SRC, 'function base64UrlToBytes('),
      extractBlock(WORKER_SRC, 'async function verifyCustomerToken('),
      extractLine(WORKER_SRC, 'const CUSTOMER_SCOPED_METHODS = '),
      extractBlock(WORKER_SRC, 'async function guardAnonBookingsRequest(')
    ].join('\n');
    // eslint-disable-next-line no-new-func
    const guardAnonBookingsRequest = new Function(`${guardSrc}\nreturn guardAnonBookingsRequest;`)();
    // migrations/v135_tighten_customer_rls.sql removed anon's SELECT/UPDATE
    // policies on bookings entirely, so guardAnonBookingsRequest now forwards
    // under the service role instead (see worker/index.js) — it needs an
    // `env` with that key, same as the real Worker's `env` binding would carry.
    const TEST_ENV = { SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY };

    process.env.SMS_DRY_RUN = '1';
    delete require.cache[require.resolve('../api/otp.js')];
    const otpHandler = require('../api/otp.js');

    function fakeOtpReqRes(body) {
      const req = { method: 'POST', headers: {}, body };
      const state = { statusCode: 200, body: undefined };
      const res = {
        setHeader() { return res; },
        status(c) { state.statusCode = c; return res; },
        json(o) { state.body = o; return res; },
        end() { return res; }
      };
      return { req, res, state };
    }

    async function issueCustomerToken(phone) {
      let capturedCode = null;
      const realLog = console.log;
      console.log = (...args) => {
        if (args[0] === '[DRY-RUN SMS]') {
          try { capturedCode = JSON.parse(args[1]).code; } catch { /* ignore */ }
        }
      };
      try {
        const { req, res, state } = fakeOtpReqRes({ action: 'send', phone });
        await otpHandler(req, res);
        if (state.statusCode !== 200 || !capturedCode) throw new Error(`OTP send failed: ${state.statusCode} ${JSON.stringify(state.body)}`);
      } finally {
        console.log = realLog;
      }
      const { req: vReq, res: vRes, state: vState } = fakeOtpReqRes({ action: 'verify', phone, code: capturedCode });
      await otpHandler(vReq, vRes);
      if (vState.statusCode !== 200 || !vState.body.token) throw new Error(`OTP verify failed: ${vState.statusCode} ${JSON.stringify(vState.body)}`);
      return vState.body.token;
    }

    // guardAnonBookingsRequest expects the WORKER-facing shape
    // (/rest/v1/<table>) so it can strip the /rest/v1 prefix and re-target
    // LOCAL_POSTGREST_URL itself — unlike the direct-to-PostgREST calls
    // above, this must NOT use `REST` (that's PostgREST's own base, with no
    // /rest/v1 prefix to strip). The origin itself is never dialled: the
    // guard rewrites `target` before the real fetch happens.
    const WORKER_REST_BASE = 'http://127.0.0.1:8787/rest/v1/bookings';
    const phoneA = '966500000091', phoneB = '966500000092';
    let tokenA, tokenB, bookingA, bookingB;
    try {
      tokenA = await issueCustomerToken(phoneA);
      tokenB = await issueCustomerToken(phoneB);
      const insA = await dbQuery(
        "INSERT INTO bookings (customer_name, customer_phone, slot_date, slot_hour, status) VALUES ('RBAC Guard Test A', $1, '2099-02-01', 9, 'upcoming') RETURNING id", [phoneA]
      );
      const insB = await dbQuery(
        "INSERT INTO bookings (customer_name, customer_phone, slot_date, slot_hour, status) VALUES ('RBAC Guard Test B', $1, '2099-02-01', 10, 'upcoming') RETURNING id", [phoneB]
      );
      bookingA = insA.rows[0].id;
      bookingB = insB.rows[0].id;

      await checkAsync('live: customer A with a valid token CAN read their own booking', async () => {
        const url = `${WORKER_REST_BASE}?id=eq.${bookingA}&select=id,customer_phone`;
        const req = new Request(url, { headers: { 'x-customer-token': tokenA } });
        const r = await guardAnonBookingsRequest(req, new URL(req.url), TEST_ENV);
        const body = await r.json();
        if (r.status !== 200 || !Array.isArray(body) || body.length !== 1 || body[0].customer_phone !== phoneA) {
          throw new Error(`expected own booking back, got ${r.status} ${JSON.stringify(body)}`);
        }
      });

      await checkAsync('live: customer A with a valid token CANNOT read customer B\'s booking by id, even asking for B\'s own customer_phone', async () => {
        const url = `${WORKER_REST_BASE}?id=eq.${bookingB}&customer_phone=eq.${phoneB}&select=id,customer_phone`;
        const req = new Request(url, { headers: { 'x-customer-token': tokenA } });
        const r = await guardAnonBookingsRequest(req, new URL(req.url), TEST_ENV);
        const body = await r.json();
        if (!(r.status === 200 && Array.isArray(body) && body.length === 0)) {
          throw new Error(`expected 0 rows (customer_phone forced to A, excluding B's booking), got ${r.status} ${JSON.stringify(body)}`);
        }
      });

      await checkAsync('live: customer A with a valid token CANNOT cancel customer B\'s booking', async () => {
        const url = `${WORKER_REST_BASE}?id=eq.${bookingB}`;
        const req = new Request(url, {
          method: 'PATCH',
          headers: { 'x-customer-token': tokenA, 'Content-Type': 'application/json', Prefer: 'return=representation' },
          body: JSON.stringify({ status: 'cancelled' })
        });
        await guardAnonBookingsRequest(req, new URL(req.url), TEST_ENV);
        const still = await dbQuery('SELECT status FROM bookings WHERE id = $1', [bookingB]);
        if (still.rows[0].status !== 'upcoming') {
          throw new Error(`customer B's booking status changed to ${still.rows[0].status} via customer A's token`);
        }
      });

      await checkAsync('live: customer B with a valid token CAN cancel their own booking', async () => {
        const url = `${WORKER_REST_BASE}?id=eq.${bookingB}`;
        const req = new Request(url, {
          method: 'PATCH',
          headers: { 'x-customer-token': tokenB, 'Content-Type': 'application/json', Prefer: 'return=representation' },
          body: JSON.stringify({ status: 'cancelled' })
        });
        const r = await guardAnonBookingsRequest(req, new URL(req.url), TEST_ENV);
        if (r.status >= 300) throw new Error(`own-booking cancel failed: ${r.status} ${JSON.stringify(await r.json().catch(() => null))}`);
        const after = await dbQuery('SELECT status FROM bookings WHERE id = $1', [bookingB]);
        if (after.rows[0].status !== 'cancelled') throw new Error(`own booking did not actually cancel: ${after.rows[0].status}`);
      });

      await checkAsync('live: a request with no customer-token at all is rejected 403, not silently treated as generic anon', async () => {
        const url = `${WORKER_REST_BASE}?id=eq.${bookingA}&select=id`;
        const req = new Request(url);
        const r = await guardAnonBookingsRequest(req, new URL(req.url), TEST_ENV);
        if (r.status !== 403) throw new Error(`expected 403 with no token, got ${r.status}`);
      });

      await checkAsync('live: creating a booking with a valid token forces customer_phone to the verified phone, even if the body claims a different one', async () => {
        const url = WORKER_REST_BASE;
        const req = new Request(url, {
          method: 'POST',
          headers: { 'x-customer-token': tokenA, 'Content-Type': 'application/json', Prefer: 'return=representation' },
          body: JSON.stringify({ customer_name: 'Spoof Attempt', customer_phone: phoneB, slot_date: '2099-02-02', slot_hour: 11, status: 'upcoming' })
        });
        const r = await guardAnonBookingsRequest(req, new URL(req.url), TEST_ENV);
        const created = await r.json();
        if (r.status !== 201 || !Array.isArray(created) || created[0].customer_phone !== phoneA) {
          throw new Error(`expected the forced phone (A), got ${r.status} ${JSON.stringify(created)}`);
        }
        await dbQuery('DELETE FROM bookings WHERE id = $1', [created[0].id]);
      });
    } finally {
      if (bookingA) await dbQuery('DELETE FROM bookings WHERE id = $1', [bookingA]).catch(() => {});
      if (bookingB) await dbQuery('DELETE FROM bookings WHERE id = $1', [bookingB]).catch(() => {});
    }
  }

  global.fetch = REAL_FETCH;
  if (dbPool) await dbPool.end().catch(() => {});

  finish();
})();

function finish() {
  console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : failures + ' CHECK(S) FAILED'}`);
  process.exit(failures === 0 ? 0 : 1);
}

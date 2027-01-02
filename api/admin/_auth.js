// Verifies the caller is a Supabase-authenticated user whose email is in admin_emails.
// Returns { userId, email, admin } on success; throws with .status on failure.
const { createClient } = require('@supabase/supabase-js');

// No hardcoded fallback: a dev deploy missing this env var must fail loudly,
// not silently hit production's Supabase project with the dev service key
// (or vice versa) — that mismatch is exactly what "Invalid API key... owned
// by another Supabase project" means when it comes from Supabase itself.
const SUPABASE_URL = process.env.SUPABASE_URL || '';
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';

async function sb(method, path, body, token) {
  const r = await fetch(SUPABASE_URL + path, {
    method,
    headers: {
      apikey: SERVICE_KEY,
      Authorization: 'Bearer ' + (token || SERVICE_KEY),
      'Content-Type': 'application/json'
    },
    body: body ? JSON.stringify(body) : undefined
  });
  const txt = await r.text();
  if (!r.ok) { const e = new Error(txt || r.statusText); e.status = r.status; throw e; }
  return txt ? JSON.parse(txt) : null;
}

async function requireAdmin(req) {
  if (!SUPABASE_URL) { const e = new Error('Server not configured (SUPABASE_URL missing)'); e.status = 500; throw e; }
  if (!SERVICE_KEY) { const e = new Error('Server not configured (SUPABASE_SERVICE_ROLE_KEY missing)'); e.status = 500; throw e; }
  const auth = req.headers['authorization'] || req.headers['Authorization'] || '';
  const m = /^Bearer (.+)$/i.exec(auth);
  if (!m) { const e = new Error('Missing Bearer token'); e.status = 401; throw e; }
  const token = m[1];

  // Ask Supabase Auth who this token belongs to.
  const user = await sb('GET', '/auth/v1/user', null, token);
  if (!user || !user.email) { const e = new Error('Invalid session'); e.status = 401; throw e; }

  // Check email against the admin OR owner allowlist (service-role query
  // bypasses RLS). Owner is a separate identity with the same full access,
  // plus the ability to manage other owners — callers need to know which
  // table(s) matched, not just whether either one did.
  const [adminRows, ownerRows] = await Promise.all([
    sb('GET', `/rest/v1/admin_emails?email=eq.${encodeURIComponent(user.email)}&select=email,permissions`),
    sb('GET', `/rest/v1/owner_emails?email=eq.${encodeURIComponent(user.email)}&select=email`)
  ]);
  const isOwner = !!(ownerRows && ownerRows.length);
  if (!(adminRows && adminRows.length) && !isOwner) { const e = new Error('Not an admin'); e.status = 403; throw e; }

  // Master Admins implicitly hold every permission; a plain admin's own
  // permissions array (from admin_emails.permissions, added in v131) is the
  // source of truth otherwise — never trust a client-supplied permission list.
  const ALL_PERMS = ['analytics', 'reports', 'team', 'settings', 'finance', 'integrations', 'create_product'];
  const permissions = isOwner ? ALL_PERMS.slice() : (adminRows?.[0]?.permissions || []);

  const admin = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });
  return { userId: user.id, email: user.email, token, admin, isOwner, permissions };
}

// Responds 403 and throws if the caller's permissions (from requireAdmin's
// result) don't include `key`. Call after requireAdmin() in the same handler:
//   const ctx = await requireAdmin(req); requirePerm(ctx, 'finance');
function requirePerm(ctx, key) {
  if (ctx.isOwner) return;
  if (Array.isArray(ctx.permissions) && ctx.permissions.includes(key)) return;
  const e = new Error("You don't have access to this. Ask a Master Admin.");
  e.status = 403;
  throw e;
}

// Who is this token, as far as the staff role goes? Answered by my_staff_access()
// (migration v137) under the caller's OWN token, so the active / signed-out /
// sections rules are the same ones the database enforces. Returns null for
// anybody who is not a staff login (or when v137 is not applied).
async function staffAccessFor(req) {
  const m = /^Bearer (.+)$/i.exec(req.headers['authorization'] || req.headers['Authorization'] || '');
  if (!m) return null;
  try {
    const access = await sb('POST', '/rest/v1/rpc/my_staff_access', {}, m[1]);
    if (!access || !access.is_staff_account) return null;
    return { token: m[1], active: !!access.active, name: access.name, sections: Array.isArray(access.sections) ? access.sections : [] };
  } catch (e) { return null; }
}

// For the few actions a staff member may use: an admin passes exactly as with
// requireAdmin(); a staff member passes only when active and holding one of
// `sections`. Every other admin endpoint keeps using requireAdmin(), which
// refuses staff.
async function requireAdminOrStaff(req, sections) {
  try {
    return await requireAdmin(req);
  } catch (err) {
    if (err.status !== 403) throw err;
    const staff = await staffAccessFor(req);
    if (!staff) throw err;
    if (!staff.active || !staff.sections.some((s) => sections.includes(s))) {
      const e = new Error("You don't have access to this. Ask your admin."); e.status = 403; throw e;
    }
    const user = await sb('GET', '/auth/v1/user', null, staff.token);
    const admin = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });
    return { userId: user.id, email: user.email, token: staff.token, admin, isOwner: false, permissions: [], isStaff: true, sections: staff.sections, name: staff.name };
  }
}

module.exports = { requireAdmin, requirePerm, requireAdminOrStaff, staffAccessFor, SUPABASE_URL, SERVICE_KEY };

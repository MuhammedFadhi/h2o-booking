// /api/admin/user-ops — server-side proxy for auth.admin operations
// Actions: create-installer, delete-installer, reset-installer-password,
//          create-admin, grant-admin, edit-admin, list-admins, delete-admin,
//          create-owner, grant-owner, edit-owner, list-owners, delete-owner,
//          create-sales, list-sales, edit-sales, set-sales-active, delete-sales,
//          list-staff, create-staff, update-staff, set-staff-active,
//          reset-staff-password, sign-out-staff, delete-staff, staff-activity
// Auth: caller must present a Bearer token whose email is in admin_emails
//       or owner_emails. The one exception: a staff member with All Bookings
//       may call list-admins / list-sales for the Sales Agent dropdown.
const { requireAdmin, requirePerm, requireAdminOrStaff, SUPABASE_URL, SERVICE_KEY } = require('./_auth');
const { handleStaff, STAFF_ACTIONS } = require('./_staff');

const ALL_PERMS = ['analytics', 'reports', 'team', 'settings', 'finance', 'integrations', 'create_product'];
// Default permissions handed to a brand-new admin when the caller doesn't
// explicitly pass a `permissions` array — clipped to what the caller
// themselves holds, so an admin can never grant a permission they lack.
const DEFAULT_NEW_ADMIN_PERMS = ['reports', 'team', 'settings', 'finance', 'integrations'];

async function admin(method, path, body) {
  const r = await fetch(SUPABASE_URL + path, {
    method,
    headers: { apikey: SERVICE_KEY, Authorization: 'Bearer ' + SERVICE_KEY, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  const txt = await r.text();
  if (!r.ok) { const e = new Error(txt || r.statusText); e.status = r.status; throw e; }
  return txt ? JSON.parse(txt) : null;
}

// GoTrue's admin API has no exact "get user by email" endpoint — ?email= is
// ignored, so we page through /admin/users and match client-side.
async function findAuthUserByEmail(email) {
  const target = email.toLowerCase();
  for (let page = 1; page <= 20; page++) {
    const result = await admin('GET', `/auth/v1/admin/users?page=${page}&per_page=200`, null);
    const users = result?.users || [];
    const match = users.find(u => (u.email || '').toLowerCase() === target);
    if (match) return match;
    if (users.length < 200) break;
  }
  return null;
}

// Resolves an admin/owner's auth user id from the allowlist table's row and
// sets their password. No email-lookup fallback: if there's no matching row
// in `table` for this email, this is a 404 with no changes made — a row that
// doesn't exist can't be "found another way" via the auth admin API.
async function resetAllowlistPassword(table, email, password) {
  const rows = await admin('GET', `/rest/v1/${table}?email=eq.${encodeURIComponent(email)}&select=user_id`, null);
  const userId = rows?.[0]?.user_id;
  if (!userId) { const e = new Error('No such account.'); e.status = 404; throw e; }
  await admin('PUT', `/auth/v1/admin/users/${userId}`, { password });
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const dropdownOnly = ['list-admins', 'list-sales'].includes((req.body || {}).action);
    const ctx = dropdownOnly ? await requireAdminOrStaff(req, ['bookings']) : await requireAdmin(req);
    const { email: callerEmail, isOwner, permissions: callerPerms } = ctx;
    const { action, email, password, userId, name, phone } = req.body || {};

    // Staff get names for the dropdown and nothing else.
    if (ctx.isStaff) {
      if (action === 'list-admins') {
        const rows = await admin('GET', '/rest/v1/admin_emails?select=user_id,name,email&order=name.asc', null);
        return res.status(200).json({ admins: (rows || []).map((r) => ({ id: r.user_id, name: r.name || String(r.email).split('@')[0], status: 'active' })) });
      }
      const rows = await admin('GET', '/rest/v1/sales_users?select=id,name,is_active&order=name.asc', null);
      return res.status(200).json({ sales: rows || [] });
    }

    // Owner management (seeing who's an owner, let alone creating/editing one)
    // is owner-only — a plain admin can't even list owners.
    const OWNER_ONLY_ACTIONS = new Set(['create-owner', 'grant-owner', 'edit-owner', 'list-owners', 'delete-owner', 'set-admin-permissions']);
    if (OWNER_ONLY_ACTIONS.has(action) && !isOwner) {
      return res.status(403).json({ error: 'Master Admin access required' });
    }

    // list-admins / list-sales are the exception: every admin may call these
    // regardless of permissions, because the booking-flow dropdowns (Sales
    // Agent / installer assignment) need them even for an admin with zero of
    // the six permissions. The handlers below slim the response down to
    // dropdown-only fields for a caller who lacks 'team'.
    const NO_PERM_ACTIONS = new Set(['list-admins', 'list-sales']);

    // Installer, admin, and sales account actions all require 'team' (except
    // the two listed above). Owner actions are already gated stricter above
    // (Master-Admin-only).
    if (!OWNER_ONLY_ACTIONS.has(action) && !NO_PERM_ACTIONS.has(action)) requirePerm(ctx, 'team');
    const callerHasTeam = isOwner || (Array.isArray(callerPerms) && callerPerms.includes('team'));

    // Staff accounts (migration v137) — 'team' already enforced above.
    if (STAFF_ACTIONS.has(action)) {
      const [code, payload] = await handleStaff({ ctx, body: req.body || {}, admin });
      return res.status(code).json(payload);
    }

    if (action === 'set-admin-permissions') {
      const targetEmail = String(email || '').trim();
      const requested = Array.isArray(req.body?.permissions) ? req.body.permissions : null;
      if (!targetEmail || !requested) return res.status(400).json({ error: 'email and permissions[] required' });
      const deduped = [...new Set(requested.map((p) => String(p)))];
      const invalid = deduped.filter((p) => !ALL_PERMS.includes(p));
      if (invalid.length) return res.status(400).json({ error: `Invalid permission key(s): ${invalid.join(', ')}` });
      const existing = await admin('GET', `/rest/v1/admin_emails?email=eq.${encodeURIComponent(targetEmail)}&select=email,permissions`, null);
      if (!existing?.length) return res.status(404).json({ error: 'No such admin' });
      await admin('PATCH', `/rest/v1/admin_emails?email=eq.${encodeURIComponent(targetEmail)}`, { permissions: deduped });
      await admin('POST', '/rest/v1/activity_log', {
        actor: callerEmail, action: 'admin.set_permissions',
        summary: `${callerEmail} set ${targetEmail}'s permissions to: ${deduped.join(', ') || '(none)'}`,
        entity_type: 'admin', entity_id: targetEmail
      }).catch(() => {});
      return res.status(200).json({ ok: true, email: targetEmail, permissions: deduped });
    }

    if (action === 'create-installer') {
      if (!email || !password || !name) return res.status(400).json({ error: 'email, password, name required' });
      // 1) Create auth user
      const authUser = await admin('POST', '/auth/v1/admin/users', { email, password, email_confirm: true });
      if (!authUser?.id) return res.status(500).json({ error: 'Auth user creation failed' });
      // 2) Insert installer row
      const installerRows = await admin('POST', '/rest/v1/installers', { id: authUser.id, name, email, phone: phone || null });
      return res.status(201).json({ id: authUser.id, installer: installerRows });
    }

    if (action === 'delete-installer' || action === 'reset-installer-password') {
      if (!userId) return res.status(400).json({ error: 'userId required' });
      if (action === 'reset-installer-password' && !password) return res.status(400).json({ error: 'userId and password required' });

      // The target userId must actually be an installer row.
      const installerRows = await admin('GET', `/rest/v1/installers?id=eq.${userId}&select=id,email`, null);
      if (!installerRows?.length) return res.status(404).json({ error: 'No such installer' });

      // Refuse if that same user is ALSO an admin, Master Admin, or sales
      // user — this endpoint only manages installer accounts.
      const installerEmail = installerRows[0].email;
      const [adminHit, ownerHit, salesHit] = await Promise.all([
        installerEmail ? admin('GET', `/rest/v1/admin_emails?email=eq.${encodeURIComponent(installerEmail)}&select=email`, null) : null,
        installerEmail ? admin('GET', `/rest/v1/owner_emails?email=eq.${encodeURIComponent(installerEmail)}&select=email`, null) : null,
        admin('GET', `/rest/v1/sales_users?id=eq.${userId}&select=id`, null)
      ]);
      if (adminHit?.length || ownerHit?.length || salesHit?.length) {
        return res.status(403).json({ error: "You don't have access to this. Ask a Master Admin." });
      }

      if (action === 'delete-installer') {
        // Delete auth user (cascades? no — need to delete row too)
        await admin('DELETE', `/auth/v1/admin/users/${userId}`, null);
        await admin('DELETE', `/rest/v1/installers?id=eq.${userId}`, null);
        return res.status(200).json({ ok: true });
      }
      // reset-installer-password
      await admin('PUT', `/auth/v1/admin/users/${userId}`, { password });
      return res.status(200).json({ ok: true });
    }

    // New admin's starting permissions: a Master Admin may pass an explicit
    // `permissions` array; otherwise it defaults to DEFAULT_NEW_ADMIN_PERMS
    // intersected with the CALLER's own permissions — an admin can never
    // grant a permission they don't themselves hold, even via the default.
    function newAdminPermissions() {
      const explicit = Array.isArray(req.body?.permissions) ? req.body.permissions : null;
      if (explicit && isOwner) {
        const deduped = [...new Set(explicit.map((p) => String(p)))];
        const invalid = deduped.filter((p) => !ALL_PERMS.includes(p));
        if (invalid.length) { const e = new Error(`Invalid permission key(s): ${invalid.join(', ')}`); e.status = 400; throw e; }
        return deduped;
      }
      const grantable = isOwner ? ALL_PERMS : (callerPerms || []);
      return DEFAULT_NEW_ADMIN_PERMS.filter((p) => grantable.includes(p));
    }

    if (action === 'create-admin') {
      if (!email || !password) return res.status(400).json({ error: 'email and password required' });
      const authUser = await admin('POST', '/auth/v1/admin/users', { email, password, email_confirm: true });
      if (!authUser?.id) return res.status(500).json({ error: 'Auth user creation failed' });
      await admin('POST', '/rest/v1/admin_emails', { email, name: name || null, user_id: authUser.id, permissions: newAdminPermissions() });
      return res.status(201).json({ id: authUser.id, email });
    }

    if (action === 'grant-admin') {
      if (!email) return res.status(400).json({ error: 'email required' });
      const user = await findAuthUserByEmail(email);
      if (!user) return res.status(404).json({ error: 'No existing login found for that email. Set a password to create one.' });
      await admin('POST', '/rest/v1/admin_emails', { email, name: name || null, user_id: user.id, permissions: newAdminPermissions() });
      return res.status(201).json({ email });
    }

    if (action === 'edit-admin' || action === 'delete-admin') {
      if (!email) return res.status(400).json({ error: 'email required' });

      // The target must actually exist as an admin_emails row.
      const targetRows = await admin('GET', `/rest/v1/admin_emails?email=eq.${encodeURIComponent(email)}&select=permissions`, null);
      if (!targetRows?.length) return res.status(404).json({ error: 'No such admin' });

      // If the target email is ALSO a Master Admin (owner_emails), only
      // another Master Admin may edit/delete them — a plain admin can't,
      // even if that admin happens to hold every permission.
      if (!isOwner) {
        const ownerRows = await admin('GET', `/rest/v1/owner_emails?email=eq.${encodeURIComponent(email)}&select=email`, null);
        if (ownerRows?.length) return res.status(403).json({ error: "You don't have access to this. Ask a Master Admin." });
      }

      // Can't touch an admin who holds a permission the caller lacks —
      // Master Admins are exempt (they hold everything anyway).
      if (!isOwner) {
        const targetPerms = targetRows?.[0]?.permissions || [];
        const hasMore = targetPerms.some((p) => !(callerPerms || []).includes(p));
        if (hasMore) return res.status(403).json({ error: "You don't have access to this. Ask a Master Admin." });
      }

      if (action === 'edit-admin') {
        await admin('PATCH', `/rest/v1/admin_emails?email=eq.${encodeURIComponent(email)}`, { name: name || null });
        if (password) await resetAllowlistPassword('admin_emails', email, password);
        return res.status(200).json({ ok: true });
      }

      // delete-admin
      if (email.toLowerCase() === (callerEmail || '').toLowerCase()) {
        return res.status(400).json({ error: 'You cannot remove your own admin access.' });
      }
      await admin('DELETE', `/rest/v1/admin_emails?email=eq.${encodeURIComponent(email)}`, null);
      return res.status(200).json({ ok: true });
    }

    if (action === 'list-admins') {
      // Full rows (incl. permissions) only for a caller who holds 'team' (or
      // is a Master Admin) — booking-flow dropdowns for everyone else get
      // only the fields they actually render (id/name/email/status).
      if (callerHasTeam) {
        const rows = await admin('GET', '/rest/v1/admin_emails?select=email,name,created_at,permissions&order=created_at.asc', null);
        return res.status(200).json({ admins: rows });
      }
      const rows = await admin('GET', '/rest/v1/admin_emails?select=user_id,name,email&order=name.asc', null);
      return res.status(200).json({ admins: (rows || []).map((r) => ({ id: r.user_id, name: r.name, email: r.email, status: 'active' })) });
    }

    // ── Owner (role: same full access as Admin, separate identity/label) ───
    if (action === 'create-owner') {
      if (!email || !password) return res.status(400).json({ error: 'email and password required' });
      const authUser = await admin('POST', '/auth/v1/admin/users', { email, password, email_confirm: true });
      if (!authUser?.id) return res.status(500).json({ error: 'Auth user creation failed' });
      await admin('POST', '/rest/v1/owner_emails', { email, name: name || null, user_id: authUser.id });
      return res.status(201).json({ id: authUser.id, email });
    }

    if (action === 'grant-owner') {
      if (!email) return res.status(400).json({ error: 'email required' });
      const user = await findAuthUserByEmail(email);
      if (!user) return res.status(404).json({ error: 'No existing login found for that email. Set a password to create one.' });
      await admin('POST', '/rest/v1/owner_emails', { email, name: name || null, user_id: user.id });
      return res.status(201).json({ email });
    }

    if (action === 'edit-owner') {
      if (!email) return res.status(400).json({ error: 'email required' });
      await admin('PATCH', `/rest/v1/owner_emails?email=eq.${encodeURIComponent(email)}`, { name: name || null });
      if (password) await resetAllowlistPassword('owner_emails', email, password);
      return res.status(200).json({ ok: true });
    }

    if (action === 'list-owners') {
      const rows = await admin('GET', '/rest/v1/owner_emails?select=email,name,created_at&order=created_at.asc', null);
      return res.status(200).json({ owners: rows });
    }

    if (action === 'delete-owner') {
      if (!email) return res.status(400).json({ error: 'email required' });
      if (email.toLowerCase() === (callerEmail || '').toLowerCase()) {
        return res.status(400).json({ error: 'You cannot remove your own master admin access.' });
      }
      await admin('DELETE', `/rest/v1/owner_emails?email=eq.${encodeURIComponent(email)}`, null);
      return res.status(200).json({ ok: true });
    }

    // ── Sales team (role: add bookings + see only their own) ───────────────
    // sales_users is service-role-only (see migration v51), which is why this
    // endpoint — not the browser — manages it.
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    // The target userId must actually be a sales_users row. Refuses (403) if
    // that same user is ALSO found in admin_emails or owner_emails — this
    // endpoint's sales actions only manage sales accounts. Returns the row's
    // email on success (null id -> 404, handled by caller).
    async function requireSalesTarget(id) {
      const rows = await admin('GET', `/rest/v1/sales_users?id=eq.${id}&select=id,email`, null);
      if (!rows?.length) { const e = new Error('No such sales account'); e.status = 404; throw e; }
      const salesEmail = rows[0].email;
      const [adminHit, ownerHit] = await Promise.all([
        salesEmail ? admin('GET', `/rest/v1/admin_emails?email=eq.${encodeURIComponent(salesEmail)}&select=email`, null) : null,
        salesEmail ? admin('GET', `/rest/v1/owner_emails?email=eq.${encodeURIComponent(salesEmail)}&select=email`, null) : null
      ]);
      if (adminHit?.length || ownerHit?.length) {
        const e = new Error("You don't have access to this. Ask a Master Admin.");
        e.status = 403;
        throw e;
      }
    }

    if (action === 'create-sales') {
      if (!email || !password || !name) return res.status(400).json({ error: 'name, email and password required' });
      if (String(password).length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters.' });
      const authUser = await admin('POST', '/auth/v1/admin/users', { email, password, email_confirm: true });
      if (!authUser?.id) return res.status(500).json({ error: 'Auth user creation failed' });
      try {
        await admin('POST', '/rest/v1/sales_users', { id: authUser.id, name, email, phone: phone || null });
      } catch (e) {
        // Don't leave a working login with no sales profile behind.
        await admin('DELETE', `/auth/v1/admin/users/${authUser.id}`, null).catch(() => {});
        throw e;
      }
      return res.status(201).json({ id: authUser.id });
    }

    if (action === 'list-sales') {
      // Full rows only for a caller who holds 'team' (or is a Master Admin)
      // — the Sales Agent booking-flow dropdown for everyone else gets only
      // id/name/email/status.
      if (!callerHasTeam) {
        // Keep is_active (not a renamed "status" string) — the booking-flow
        // dropdown (salesAgentNames() in dashboard.html) filters sales users
        // by s.is_active, so a renamed field would silently empty the
        // dropdown for every admin who lacks 'team'.
        const rows = await admin('GET', '/rest/v1/sales_users?select=id,name,email,is_active&order=name.asc', null);
        return res.status(200).json({ sales: (rows || []).map((r) => ({ id: r.id, name: r.name, email: r.email, is_active: r.is_active })) });
      }
      const rows = await admin('GET', '/rest/v1/sales_users?select=id,name,email,phone,is_active,created_at&order=name.asc', null);
      const owned = await admin('GET', '/rest/v1/bookings?select=created_by_user&created_by_user=not.is.null&limit=10000', null);
      const counts = {};
      (owned || []).forEach((b) => { counts[b.created_by_user] = (counts[b.created_by_user] || 0) + 1; });
      return res.status(200).json({ sales: (rows || []).map((r) => ({ ...r, bookings: counts[r.id] || 0 })) });
    }

    if (action === 'edit-sales') {
      if (!UUID_RE.test(String(userId || ''))) return res.status(400).json({ error: 'userId required' });
      if (!name) return res.status(400).json({ error: 'name required' });
      if (password && String(password).length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters.' });
      // Password-change path only: target must be a real sales_users row,
      // not also an admin/owner.
      if (password) await requireSalesTarget(userId);
      await admin('PATCH', `/rest/v1/sales_users?id=eq.${userId}`, { name, phone: phone || null });
      if (password) await admin('PUT', `/auth/v1/admin/users/${userId}`, { password });
      return res.status(200).json({ ok: true });
    }

    if (action === 'set-sales-active') {
      if (!UUID_RE.test(String(userId || ''))) return res.status(400).json({ error: 'userId required' });
      await requireSalesTarget(userId);
      await admin('PATCH', `/rest/v1/sales_users?id=eq.${userId}`, { is_active: req.body.isActive === true });
      return res.status(200).json({ ok: true });
    }

    if (action === 'delete-sales') {
      if (!UUID_RE.test(String(userId || ''))) return res.status(400).json({ error: 'userId required' });
      await requireSalesTarget(userId);
      await admin('DELETE', `/auth/v1/admin/users/${userId}`, null).catch((e) => { if (e.status !== 404) throw e; });
      await admin('DELETE', `/rest/v1/sales_users?id=eq.${userId}`, null);
      return res.status(200).json({ ok: true });
    }

    return res.status(400).json({ error: 'Unknown action' });
  } catch (e) {
    const code = e.status || 500;
    return res.status(code).json({ error: e.message || 'Server error' });
  }
};

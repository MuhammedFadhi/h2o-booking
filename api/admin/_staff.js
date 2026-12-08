// Staff account management, used by api/admin/user-ops.js. The caller has
// already been checked there: an admin holding 'team', or a Master Admin.
// Staff logins themselves never reach this file.

const SECTIONS = ['crm_overview', 'whatsapp', 'leads', 'followups', 'bookings', 'booking_link', 'customers', 'active_units', 'amc', 'inspection_reports'];
const DEFAULT_SECTIONS = ['bookings', 'leads', 'followups', 'whatsapp', 'customers'];
// Admin permission needed to open each section (mirrors PANEL_PERM in
// admin/dashboard.html). All ten are day-to-day pages, so none today; if one
// ever gets a permission there, add it here and admins lose the right to grant it.
const SECTION_NEEDS = {};

const STAFF_ACTIONS = new Set(['list-staff', 'create-staff', 'update-staff', 'set-staff-active', 'reset-staff-password', 'sign-out-staff', 'delete-staff', 'staff-activity']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const BAN_FOREVER = '876000h';

function fail(status, message) { const e = new Error(message); e.status = status; return e; }

function grantableBy(ctx) {
  return SECTIONS.filter((s) => !SECTION_NEEDS[s] || ctx.isOwner || (ctx.permissions || []).includes(SECTION_NEEDS[s]));
}

// Requested sections the caller may not give (or that are not sections at all —
// analytics, finance, settings, team …) are dropped and reported back.
function clip(ctx, requested) {
  const allowed = grantableBy(ctx);
  const wanted = [...new Set((requested || []).map(String))];
  return { sections: SECTIONS.filter((s) => wanted.includes(s) && allowed.includes(s)), dropped: wanted.filter((s) => !allowed.includes(s)) };
}

function checkPassword(password) {
  if (!password || String(password).length < 8) throw fail(400, 'Password must be at least 8 characters.');
}

async function handleStaff({ ctx, body, admin }) {
  const action = body.action;
  const log = (what, summary, target) => admin('POST', '/rest/v1/activity_log', {
    actor: ctx.email, action: what, summary, entity_type: 'staff', entity_id: target
  }).catch(() => {});

  async function target() {
    if (!UUID_RE.test(String(body.userId || ''))) throw fail(400, 'userId required');
    const rows = await admin('GET', `/rest/v1/staff?user_id=eq.${body.userId}&deleted_at=is.null&select=*`);
    if (!rows?.length) throw fail(404, 'No such staff account');
    return rows[0];
  }
  const patch = (id, fields) => admin('PATCH', `/rest/v1/staff?user_id=eq.${id}`, { ...fields, updated_at: new Date().toISOString() });
  const signOut = (id) => admin('POST', '/rest/v1/rpc/staff_revoke_sessions', { p_user: id });

  if (action === 'list-staff') {
    const rows = await admin('GET', '/rest/v1/staff?deleted_at=is.null&select=user_id,name,email,phone,is_active,sections,created_by,created_at,updated_at,sessions_revoked_at&order=name.asc');
    return [200, { staff: rows || [], grantable: grantableBy(ctx), defaults: DEFAULT_SECTIONS.filter((s) => grantableBy(ctx).includes(s)) }];
  }

  if (action === 'create-staff') {
    const name = String(body.name || '').trim();
    const email = String(body.email || '').trim().toLowerCase();
    const phone = String(body.phone || '').trim() || null;
    if (!name || !EMAIL_RE.test(email)) throw fail(400, 'Name and a valid email are required.');
    checkPassword(body.password);

    // One login, one role: refuse an email that already belongs to anybody.
    const tables = ['owner_emails', 'admin_emails', 'installers', 'sales_users', 'staff'];
    const lists = await Promise.all(tables.map((t) => admin('GET', `/rest/v1/${t}?select=email${t === 'staff' ? '&deleted_at=is.null' : ''}`)));
    if (lists.some((rows) => (rows || []).some((r) => String(r.email || '').toLowerCase() === email))) {
      throw fail(409, 'That email already belongs to another account.');
    }

    const picked = clip(ctx, Array.isArray(body.sections) ? body.sections : DEFAULT_SECTIONS);
    let user;
    try {
      user = await admin('POST', '/auth/v1/admin/users', { email, password: body.password, email_confirm: true });
    } catch (e) {
      if (e.status === 422) throw fail(409, 'That email already belongs to another account.');
      throw e;
    }
    if (!user?.id) throw fail(500, 'Auth user creation failed');
    try {
      await admin('POST', '/rest/v1/staff', { user_id: user.id, name, email, phone, sections: picked.sections, created_by: ctx.email });
    } catch (e) {
      // Don't leave a working login with no staff record behind.
      await admin('DELETE', `/auth/v1/admin/users/${user.id}`).catch(() => {});
      throw e;
    }
    await log('staff.create', `${ctx.email} added staff ${email} with: ${picked.sections.join(', ') || '(nothing)'}`, email);
    return [201, { id: user.id, sections: picked.sections, dropped: picked.dropped }];
  }

  if (action === 'staff-activity') {
    const row = await target();
    const e = encodeURIComponent(row.email);
    const [about, by] = await Promise.all([
      admin('GET', `/rest/v1/activity_log?entity_type=eq.staff&entity_id=eq.${e}&select=actor,action,summary,created_at&order=created_at.desc&limit=100`),
      admin('GET', `/rest/v1/activity_log?actor=eq.${e}&select=actor,action,summary,created_at&order=created_at.desc&limit=100`)
    ]);
    const entries = [...(about || []), ...(by || [])].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))).slice(0, 100);
    return [200, { entries }];
  }

  const row = await target();
  const id = row.user_id;

  if (action === 'update-staff') {
    const fields = {};
    const changes = [];
    if (body.name !== undefined) {
      const name = String(body.name).trim();
      if (!name) throw fail(400, 'Name is required.');
      if (name !== row.name) { fields.name = name; changes.push('name'); }
    }
    if (body.phone !== undefined) {
      const phone = String(body.phone || '').trim() || null;
      if (phone !== row.phone) { fields.phone = phone; changes.push('phone'); }
    }
    let dropped = [];
    if (Array.isArray(body.sections)) {
      const picked = clip(ctx, body.sections);
      dropped = picked.dropped;
      // Sections the caller may not grant are also not theirs to take away.
      const kept = (row.sections || []).filter((s) => !grantableBy(ctx).includes(s));
      const next = SECTIONS.filter((s) => picked.sections.includes(s) || kept.includes(s));
      if (next.join() !== (row.sections || []).join()) { fields.sections = next; changes.push(`sections: ${next.join(', ') || '(none)'}`); }
    }
    if (changes.length) {
      await patch(id, fields);
      await log('staff.update', `${ctx.email} changed ${row.email} — ${changes.join('; ')}`, row.email);
    }
    return [200, { ok: true, sections: fields.sections || row.sections, dropped }];
  }

  if (action === 'set-staff-active') {
    const active = body.isActive === true;
    if (active) {
      await admin('PUT', `/auth/v1/admin/users/${id}`, { ban_duration: 'none' });
      await patch(id, { is_active: true });
    } else {
      await patch(id, { is_active: false });   // takes effect at once in the database
      await signOut(id);
      await admin('PUT', `/auth/v1/admin/users/${id}`, { ban_duration: BAN_FOREVER });
    }
    await log(active ? 'staff.reactivate' : 'staff.deactivate', `${ctx.email} ${active ? 'reactivated' : 'deactivated'} ${row.email}`, row.email);
    return [200, { ok: true }];
  }

  if (action === 'reset-staff-password') {
    checkPassword(body.password);
    await admin('PUT', `/auth/v1/admin/users/${id}`, { password: body.password });
    await signOut(id);
    await log('staff.reset_password', `${ctx.email} reset the password of ${row.email}`, row.email);
    return [200, { ok: true }];
  }

  if (action === 'sign-out-staff') {
    await signOut(id);
    await log('staff.sign_out', `${ctx.email} signed ${row.email} out of all sessions`, row.email);
    return [200, { ok: true }];
  }

  if (action === 'delete-staff') {
    // The record stays (deleted_at): a token issued earlier must still be
    // recognised as staff, and the activity history keeps a name.
    await patch(id, { is_active: false, deleted_at: new Date().toISOString() });
    await signOut(id);
    // Free the email address before removing the login.
    await admin('PUT', `/auth/v1/admin/users/${id}`, { email: `deleted-${id}@staff.invalid`, email_confirm: true, ban_duration: BAN_FOREVER });
    await admin('DELETE', `/auth/v1/admin/users/${id}`).catch((e) => { if (e.status !== 404) throw e; });
    await log('staff.delete', `${ctx.email} deleted staff ${row.email}`, row.email);
    return [200, { ok: true }];
  }

  throw fail(400, 'Unknown action');
}

module.exports = { handleStaff, STAFF_ACTIONS, SECTIONS, DEFAULT_SECTIONS };

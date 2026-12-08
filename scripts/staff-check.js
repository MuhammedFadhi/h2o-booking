// Live checks for the Staff role (migration v137) against the LOCAL stack only:
// real sign-ins, real REST/RLS calls and real API calls on 127.0.0.1:8787.
// Needs dry-run SMS/WhatsApp. Creates its own throwaway staff and records and
// removes them afterwards.   Run: node scripts/staff-check.js
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const readEnv = (file) => Object.fromEntries(fs.readFileSync(path.join(ROOT, file), 'utf8').split(/\r?\n/)
  .filter((l) => /^[A-Z0-9_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).trim()]));
const env = readEnv('local-backend/.env');
const dev = readEnv('.dev.vars');
const BASE = 'http://127.0.0.1:8787';
if (dev.SMS_DRY_RUN !== '1' || dev.WHATSAPP_DRY_RUN !== '1') { console.error('Refusing to run: SMS/WhatsApp dry-run is not on.'); process.exit(1); }

const PASSWORD = env.H2O_TEST_PASSWORD;
const ALL = ['crm_overview', 'whatsapp', 'leads', 'followups', 'bookings', 'booking_link', 'customers', 'active_units', 'amc', 'inspection_reports'];
const DEFAULTS = ['whatsapp', 'leads', 'followups', 'bookings', 'customers'];

let passed = 0, failed = 0;
const ok = (cond, name, detail) => {
  if (cond) { passed++; console.log('  PASS  ' + name); }
  else { failed++; console.log('  FAIL  ' + name + (detail !== undefined ? '  ->  ' + JSON.stringify(detail).slice(0, 300) : '')); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function http(method, url, { token, body, headers } = {}) {
  const res = await fetch(BASE + url, {
    method,
    headers: { apikey: env.H2O_ANON_KEY, 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(headers || {}) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (e) { json = text; }
  return { status: res.status, body: json, headers: res.headers };
}
const service = (method, url, body) => http(method, url, { token: env.H2O_SERVICE_ROLE_KEY, body, headers: { apikey: env.H2O_SERVICE_ROLE_KEY, Prefer: 'return=representation' } });
const rest = (token, method, url, body) => http(method, '/rest/v1/' + url, { token, body, headers: { Prefer: 'return=representation' } });
const rpc = (token, name, args) => rest(token, 'POST', 'rpc/' + name, args || {});
const api = (token, url, body, headers) => http('POST', url, { token, body, headers });
const userOps = (token, body) => api(token, '/api/admin/user-ops', body);
const login = async (email, password = PASSWORD) => {
  const r = await http('POST', '/auth/v1/token?grant_type=password', { body: { email, password } });
  return { status: r.status, token: r.body?.access_token, refresh: r.body?.refresh_token };
};
const rowsOf = (r) => (Array.isArray(r.body) ? r.body.length : 0);

const stamp = Date.now().toString().slice(-7);
const mail = (n) => `h2o.staffcheck.${n}.${stamp}@example.com`;
const made = [];      // staff user ids to remove
const PHONE = '96655' + stamp;
const NEW_PHONE = '96656' + stamp;

(async () => {
  const master = (await login('h2o.master.test@example.com')).token;
  const adminTeam = (await login('h2o.admin.test@example.com')).token;
  const limited = (await login('h2o.limited.test@example.com')).token;
  const installer = (await login('h2o.installer.test@example.com')).token;
  const sales = (await login('h2o.sales.test@example.com')).token;
  if (!master || !adminTeam || !limited || !installer || !sales) throw new Error('test account sign-in failed');

  async function makeStaff(name, sections) {
    const email = mail(name);
    const r = await userOps(master, { action: 'create-staff', name: 'Check ' + name, email, password: PASSWORD, sections });
    if (r.status !== 201) throw new Error(`could not create staff ${name}: ${r.status} ${JSON.stringify(r.body)}`);
    made.push(r.body.id);
    return { id: r.body.id, email, token: (await login(email)).token };
  }

  // ── fixtures (service role) ──────────────────────────────────────────────
  const region = (await service('GET', '/rest/v1/service_regions?select=id&limit=1')).body[0].id;
  const day = new Date(Date.now() + 40 * 86400000).toISOString().slice(0, 10);
  const slot = (await service('POST', '/rest/v1/availability_slots', { service_region_id: region, slot_date: day, slot_hour: 23, is_available: true, is_booked: false })).body?.[0];
  const customer = (await service('POST', '/rest/v1/customers', { phone: PHONE, name: 'Staff Check Customer' })).body[0];
  const booking = (await service('POST', '/rest/v1/bookings', { customer_name: 'Staff Check Customer', customer_phone: PHONE, slot_date: day, slot_hour: 22, status: 'upcoming', booking_type: 'installation' })).body[0];
  const invoice = (await service('POST', '/rest/v1/invoices', { invoice_number: 'CHECK-' + stamp, customer_phone: PHONE })).body[0];

  try {
    console.log('\n[1] Test account and defaults');
    const base = await login('h2o.staff.test@example.com');
    ok(base.status === 200, 'h2o.staff.test@example.com signs in');
    const access = (await rpc(base.token, 'my_staff_access')).body;
    ok(access.active && [...access.sections].sort().join() === [...DEFAULTS].sort().join(), 'default sections are Bookings, Leads, Follow-ups, WhatsApp, Customers', access.sections);
    ok((await rpc(base.token, 'is_admin')).body === false, 'staff is not an admin');

    console.log('\n[2] REST/RLS: granted tables work');
    for (const t of ['bookings', 'customers', 'leads', 'lead_followups', 'whatsapp_conversations', 'whatsapp_messages', 'cities']) {
      const mine = rowsOf(await rest(base.token, 'GET', `${t}?select=*&limit=1`));
      const exists = rowsOf(await service('GET', `/rest/v1/${t}?select=*&limit=1`));
      ok(mine === exists, `staff reads ${t}`, { mine, exists });
    }

    console.log('\n[3] REST/RLS: never tables, even with all ten sections');
    const full = await makeStaff('full', ALL);
    const NEVER = ['invoices', 'invoice_counters', 'company_settings', 'zatca_device_state', 'incentive_rates', 'incentive_people', 'incentive_entries', 'incentive_earnings', 'incentive_payments', 'incentive_payouts', 'incentive_payout_lines', 'incentive_balances', 'admin_emails', 'owner_emails', 'sales_users', 'staff', 'activity_log', 'sms_throttle', 'sms_templates', 'reminder_sms_log', 'reminder_sms_campaigns', 'reminder_sms_campaign_summary', 'whatsapp_automation_configs', 'crm_messages', 'customer_otps'];
    const leaks = [];
    for (const t of NEVER) if (rowsOf(await rest(full.token, 'GET', `${t}?select=*&limit=1`)) > 0) leaks.push(t);
    ok(!leaks.length, `none of ${NEVER.length} finance/settings/user tables return a row`, leaks);
    const writes = {
      'add an admin': await rest(full.token, 'POST', 'admin_emails', { email: full.email }),
      'add a Master Admin': await rest(full.token, 'POST', 'owner_emails', { email: full.email }),
      'insert an invoice': await rest(full.token, 'POST', 'invoices', { invoice_number: 'HACK-' + stamp }),
      'insert a staff row': await rest(full.token, 'POST', 'staff', { user_id: full.id, name: 'x', email: 'x@example.com' }),
      'add a promo code': await rest(full.token, 'POST', 'promo_codes', { code: 'HACK' + stamp })
    };
    for (const [what, r] of Object.entries(writes)) ok(r.status >= 400, 'blocked: ' + what, r.status);
    const own = await rest(full.token, 'PATCH', `staff?user_id=eq.${full.id}`, { sections: ALL });
    ok(own.status >= 400 || rowsOf(own) === 0, 'blocked: edit own staff record', own.status);
    ok(rowsOf(await rest(full.token, 'PATCH', `company_settings?id=not.is.null`, { vat_number: 'x' })) === 0, 'blocked: change company settings');
    for (const [t, filter] of [['bookings', `id=eq.${booking.id}`], ['customers', `id=eq.${customer.id}`], ['invoices', `id=eq.${invoice.id}`]]) {
      await rest(full.token, 'DELETE', `${t}?${filter}`);
      ok(rowsOf(await service('GET', `/rest/v1/${t}?${filter}&select=id`)) === 1, `blocked: delete from ${t}`);
    }
    ok((await rpc(full.token, 'next_invoice_number')).status >= 400, 'blocked: mint an invoice number');
    ok((await rpc(full.token, 'create_incentive_payout', { p_people: [], p_paid_on: day, p_method: 'cash', p_note: '' })).status >= 400, 'blocked: incentive payout');
    ok((await rpc(full.token, 'staff_revoke_sessions', { p_user: full.id })).status >= 400, 'blocked: staff cannot call the session revoker');

    console.log('\n[4] REST/RLS: a section that is not granted');
    const amc = await makeStaff('amc', ['amc']);
    for (const t of ['leads', 'lead_followups', 'whatsapp_conversations', 'whatsapp_messages', 'inspection_reports', 'booking_items', 'promo_codes', 'availability_slots', 'installers']) {
      const r = await rest(amc.token, 'GET', `${t}?select=*&limit=1`);
      const allowedPublic = t === 'availability_slots';   // public slot list: anyone, signed in or not
      ok(allowedPublic || rowsOf(r) === 0, `AMC-only staff cannot read ${t}` + (allowedPublic ? ' (public data excepted)' : ''), rowsOf(r));
    }
    ok(rowsOf(await rest(amc.token, 'PATCH', `bookings?id=eq.${booking.id}`, { notes: 'x' })) === 0, 'AMC-only staff cannot edit a booking');
    ok((await rest(amc.token, 'POST', 'leads', { name: 'x' })).status >= 400, 'AMC-only staff cannot add a lead');
    const phoneTry = await rpc(amc.token, 'change_customer_phone', { p_old: PHONE, p_new: NEW_PHONE });
    ok(phoneTry.status >= 400 && rowsOf(await service('GET', `/rest/v1/customers?phone=eq.${PHONE}&select=id`)) === 1, 'unchecked database function cannot be used to bypass (change phone)', phoneTry.status);
    const bookTry = await rpc(amc.token, 'create_booking', { p_slot_id: slot.id, p_name: 'x', p_phone: PHONE, p_city_name: 'Riyadh', p_region_id: region, p_address: 'x' });
    ok(bookTry.status >= 400, 'unchecked database function cannot be used to bypass (create booking)', bookTry.status);
    const noneS = await makeStaff('none', []);
    let seen = 0;
    for (const t of ['bookings', 'customers', 'leads', 'product_models', 'warranties', 'booking_items', 'sms_settings']) seen += rowsOf(await rest(noneS.token, 'GET', `${t}?select=*&limit=1`));
    ok(seen === 0, 'staff with no sections reads nothing, including tables open to any signed-in user', seen);

    console.log('\n[5] Bookings section: day-to-day yes, finance no');
    ok(rowsOf(await rest(base.token, 'PATCH', `bookings?id=eq.${booking.id}`, { notes: 'staff note' })) === 1, 'staff edits a booking note');
    for (const [what, patch] of [['mark completed', { status: 'completed' }], ['set payment method', { payment_method: 'cash' }], ['set invoice number', { invoice_number: 'X1' }], ['mark invoice not needed', { invoice_not_needed: true }]]) {
      const r = await rest(base.token, 'PATCH', `bookings?id=eq.${booking.id}`, patch);
      ok(r.status === 403, 'blocked: ' + what, r.status);
    }
    const created = await rpc(base.token, 'create_booking', { p_slot_id: slot.id, p_name: 'Staff Check Customer', p_phone: PHONE, p_city_name: 'Riyadh', p_region_id: region, p_address: 'check' });
    ok(created.status === 200, 'staff creates a booking', created.body);
    const moved = await rpc(base.token, 'change_customer_phone', { p_old: PHONE, p_new: NEW_PHONE });
    const inv = (await service('GET', `/rest/v1/invoices?id=eq.${invoice.id}&select=customer_phone,invoice_number`)).body[0];
    ok(moved.status === 200 && moved.body.ok && inv.customer_phone === NEW_PHONE && inv.invoice_number === 'CHECK-' + stamp, 'staff corrects a customer phone; the invoice follows, nothing else on it changes', { moved: moved.body, inv });
    // as the dashboard's logActivity() does: insert without asking for the row back
    await http('POST', '/rest/v1/activity_log', { token: base.token, body: { actor: 'h2o.master.test@example.com', action: 'check.spoof', summary: 'spoof ' + stamp } });
    const logged = (await service('GET', `/rest/v1/activity_log?summary=eq.spoof%20${stamp}&select=actor`)).body;
    ok(logged.length === 1 && logged[0].actor === 'h2o.staff.test@example.com', 'activity log records the real staff email, not a claimed one', logged);

    console.log('\n[6] API: 403 on everything not granted');
    for (const [what, r] of [
      ['list staff', await userOps(full.token, { action: 'list-staff' })],
      ['add staff', await userOps(full.token, { action: 'create-staff', name: 'x', email: mail('x'), password: PASSWORD })],
      ['deactivate staff', await userOps(full.token, { action: 'set-staff-active', userId: amc.id, isActive: false })],
      ['reset a password', await userOps(full.token, { action: 'reset-staff-password', userId: amc.id, password: PASSWORD })],
      ['add an admin', await userOps(full.token, { action: 'create-admin', email: mail('adm'), password: PASSWORD })],
      ['list Master Admins', await userOps(full.token, { action: 'list-owners' })],
      ['reset installer password', await userOps(full.token, { action: 'reset-installer-password', userId: amc.id, password: PASSWORD })],
      ['analytics', await api(full.token, '/api/admin/insights', { action: 'analytics' })],
      ['ZATCA status', await http('GET', '/api/admin/zatca-status', { token: full.token })],
      ['ZATCA report', await api(full.token, '/api/admin/zatca-report', {})],
      ['installers API', await api(full.token, '/api/admin/installers', { name: 'x' })],
      ['slots settings API', await api(full.token, '/api/admin/slots', {})],
      ['bookings admin API', await http('GET', '/api/admin/bookings', { token: full.token })],
      ['sales API', await api(full.token, '/api/sales/ops', { action: 'me' })],
      ['WhatsApp bot settings', await api(full.token, '/api/admin/whatsapp', { action: 'save-automation-config', automationConfig: {} })],
      ['WhatsApp bot config read', await api(full.token, '/api/admin/whatsapp', { action: 'get-automation-config' })]
    ]) ok(r.status === 403, 'staff 403: ' + what, r.status);
    const names = await userOps(base.token, { action: 'list-admins' });
    ok(names.status === 200 && names.body.admins.every((a) => !('email' in a) && !('permissions' in a)), 'All Bookings staff get admin names only for the dropdown', names.body?.admins?.[0]);
    ok((await userOps(amc.token, { action: 'list-admins' })).status === 403, 'without All Bookings: no admin name list');
    ok((await api(base.token, '/api/admin/whatsapp', { action: 'list-conversations' })).status === 200, 'WhatsApp staff list conversations');
    for (const action of ['list-conversations', 'get-messages', 'send-message']) ok((await api(amc.token, '/api/admin/whatsapp', { action })).status === 403, 'without WhatsApp: 403 ' + action);
    const secret = { 'X-Secret-Key': 'sada-h2o-relay-2026-secure' };
    ok((await api(amc.token, '/api/send-sms', { to: '966500000000', body: 'check' }, secret)).status === 403, 'without Send Booking Link or Bookings: SMS 403');
    const sms = await api(full.token, '/api/send-sms', { to: '9665' + stamp + '1', body: 'check' }, secret);
    ok(sms.status === 200 && sms.body.dryRun === true, 'with Send Booking Link: SMS accepted (dry run, nothing sent)', sms.body);

    console.log('\n[7] Who may manage staff');
    for (const [who, t] of [['Admin without team', limited], ['Installer', installer], ['Sales', sales], ['Staff', base.token]]) {
      const a = await userOps(t, { action: 'list-staff' });
      const b = await userOps(t, { action: 'create-staff', name: 'x', email: mail('no'), password: PASSWORD });
      ok(a.status === 403 && b.status === 403, who + ' cannot manage staff', [a.status, b.status]);
    }
    ok(rowsOf(await rest(limited, 'GET', 'staff?select=*')) === 0, 'Admin without team cannot read the staff table');
    const clipped = await userOps(adminTeam, { action: 'create-staff', name: 'Check clip', email: mail('clip'), password: PASSWORD, sections: ['bookings', 'finance', 'analytics', 'team', 'settings'] });
    if (clipped.body?.id) made.push(clipped.body.id);
    ok(clipped.status === 201 && clipped.body.sections.join() === 'bookings' && clipped.body.dropped.length === 4, 'Admin with team can add staff; finance/analytics/team/settings are clipped off', clipped.body);
    ok((await userOps(adminTeam, { action: 'update-staff', userId: clipped.body.id, sections: ['leads', 'reports'] })).body.sections.join() === 'leads', 'Admin with team edits sections (clipped)');
    ok((await userOps(master, { action: 'list-staff' })).status === 200, 'Master Admin lists staff');
    ok((await userOps(master, { action: 'create-staff', name: 'x', email: 'h2o.admin.test@example.com', password: PASSWORD })).status === 409, 'an admin email cannot become a staff login');
    ok((await userOps(master, { action: 'create-staff', name: 'x', email: mail('short'), password: '123' })).status === 400, 'short password refused');

    console.log('\n[8] Sign out, reset password, deactivate, delete');
    const life = await makeStaff('life', ['customers']);
    const first = await login(life.email);
    ok(rowsOf(await rest(first.token, 'GET', 'customers?select=id&limit=1')) === 1, 'new staff can work');
    await sleep(1200);
    ok((await userOps(master, { action: 'sign-out-staff', userId: life.id })).status === 200, 'sign out sessions');
    ok(rowsOf(await rest(first.token, 'GET', 'customers?select=id&limit=1')) === 0, '  the old session reads nothing at once');
    ok((await http('POST', '/auth/v1/token?grant_type=refresh_token', { body: { refresh_token: first.refresh } })).status >= 400, '  and cannot be refreshed');
    await sleep(1200);
    const again = await login(life.email);
    ok(again.status === 200 && rowsOf(await rest(again.token, 'GET', 'customers?select=id&limit=1')) === 1, '  signing in again works');

    const newPass = PASSWORD + 'x9';
    await sleep(1200);
    ok((await userOps(master, { action: 'reset-staff-password', userId: life.id, password: newPass })).status === 200, 'reset password');
    ok((await login(life.email)).status >= 400, '  old password refused');
    await sleep(1200);
    const fresh = await login(life.email, newPass);
    ok(fresh.status === 200, '  new password works');

    ok((await userOps(master, { action: 'set-staff-active', userId: life.id, isActive: false })).status === 200, 'deactivate');
    ok((await login(life.email, newPass)).status >= 400, '  a deactivated staff member cannot sign in');
    ok(rowsOf(await rest(fresh.token, 'GET', 'customers?select=id&limit=1')) === 0, '  their open session reads nothing');
    ok((await rpc(fresh.token, 'my_staff_access')).body.active === false, '  and is reported inactive');
    ok((await userOps(master, { action: 'set-staff-active', userId: life.id, isActive: true })).status === 200, 'reactivate');
    await sleep(1200);
    const back = await login(life.email, newPass);
    ok(back.status === 200 && rowsOf(await rest(back.token, 'GET', 'customers?select=id&limit=1')) === 1, '  they can work again');

    await sleep(1200);
    ok((await userOps(master, { action: 'delete-staff', userId: life.id })).status === 200, 'delete');
    ok((await login(life.email, newPass)).status >= 400, '  deleted staff cannot sign in');
    let after = 0;
    for (const t of ['customers', 'product_models', 'warranties', 'booking_items']) after += rowsOf(await rest(back.token, 'GET', `${t}?select=*&limit=1`));
    ok(after === 0, '  a token issued before deletion still reads nothing', after);
    const readd = await userOps(master, { action: 'create-staff', name: 'Check again', email: life.email, password: PASSWORD });
    if (readd.body?.id) made.push(readd.body.id);
    ok(readd.status === 201, '  the same email can be added again', readd.body);

    const log = (await service('GET', `/rest/v1/activity_log?entity_type=eq.staff&entity_id=eq.${encodeURIComponent(life.email)}&select=action`)).body.map((e) => e.action);
    const want = ['staff.create', 'staff.sign_out', 'staff.reset_password', 'staff.deactivate', 'staff.reactivate', 'staff.delete'];
    ok(want.every((a) => log.includes(a)), 'every management action is in the activity log', log);

    console.log('\n[9] Other roles unchanged (spot checks; the full comparison is the SQL matrix)');
    ok((await userOps(master, { action: 'list-owners' })).status === 200, 'Master Admin lists Master Admins');
    ok((await userOps(adminTeam, { action: 'list-admins' })).body.admins.some((a) => 'permissions' in a), 'Admin with team still sees admin permissions');
    ok(rowsOf(await rest(limited, 'GET', 'invoices?select=id&limit=1')) === 1, 'Admin without team still reads invoices');
    ok((await userOps(limited, { action: 'list-admins' })).status === 200, 'Admin without team still gets the dropdown list');
    ok(rowsOf(await rest(installer, 'GET', 'bookings?select=id&limit=1')) === 1 && rowsOf(await rest(installer, 'GET', 'leads?select=id&limit=1')) === 0, 'Installer reads bookings, not leads');
    ok((await api(sales, '/api/sales/ops', { action: 'me' })).status === 200, 'Sales portal sign-in still works');
  } finally {
    // ── clean up everything this run created ───────────────────────────────
    for (const id of made) {
      await userOps(master, { action: 'delete-staff', userId: id }).catch(() => {});
      await service('DELETE', `/rest/v1/staff?user_id=eq.${id}`);
    }
    for (const phone of [PHONE, NEW_PHONE]) {
      await service('DELETE', `/rest/v1/bookings?customer_phone=eq.${phone}`);
      await service('DELETE', `/rest/v1/customers?phone=eq.${phone}`);
    }
    await service('DELETE', `/rest/v1/invoices?id=eq.${invoice.id}`);
    if (slot) await service('DELETE', `/rest/v1/availability_slots?id=eq.${slot.id}`);
    await service('DELETE', `/rest/v1/activity_log?or=(entity_id.like.h2o.staffcheck.*,summary.eq.spoof%20${stamp})`);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('CRASH', e); process.exit(1); });

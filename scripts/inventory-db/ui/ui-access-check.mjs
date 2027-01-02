// Focused browser test of Warehouse module access inside Manage Access (admin Permissions dialog + staff Edit dialog) against the ISOLATED test database.
// Same set-up as ui-harness.mjs (stubbed Supabase client whose inv_* RPCs go to psql with the caller's claims; everything rolled back).
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PgSession } from './pgsession.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require(path.join(process.env.PW_ROOT, 'node_modules', 'playwright'));
const REPO = process.env.REPO_ROOT;
const SHOTS = process.env.SHOT_DIR; fs.mkdirSync(SHOTS, { recursive: true });
const DASH = pathToFileURL(path.join(REPO, 'admin', 'dashboard.html')).href;
const ID = n => `00000000-0000-0000-0000-0000000000a${n}`;
const MASTER = { id: ID(1), email: 'master@test.local', owner: true, perms: [] };
const MGR = { id: ID(6), email: 'admin@test.local', owner: false, perms: [] };

const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok }); console.log(`RESULT|${ok ? 'PASS' : 'FAIL'}|${name}|${String(detail).slice(0, 300)}`); };
const pg = new PgSession({ PGHOST: process.env.PGHOST, PGPORT: process.env.PGPORT, PGUSER: process.env.PGUSER, PGDATABASE: process.env.PGDATABASE,
  PSQL: process.env.PSQL, PGPASSFILE: process.env.PGPASSFILE, GUARD_FILE: process.env.GUARD_FILE }).start();
const tdir = path.join(REPO, 'scripts', 'inventory-db', 'tests');

const initScript = (cfg) => {
  const mk = () => { const f = function () { return p; }; const p = new Proxy(f, { get: (t, k) => k === 'then' ? (res) => res({ data: [], error: null, count: 0 }) : p, apply: () => p }); return p; };
  window.__fakeClient = () => ({
    auth: { getSession: async () => ({ data: { session: { user: { id: cfg.id, email: cfg.email }, access_token: 'harness' } }, error: null }), getUser: async () => ({ data: { user: { id: cfg.id, email: cfg.email } }, error: null }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }), signOut: async () => ({ error: null }), refreshSession: async () => ({ data: { session: null }, error: null }) },
    rpc: async (fn, args) => {
      if (fn === 'is_admin') return { data: true, error: null };
      if (fn === 'my_admin_access') return { data: { is_owner: cfg.owner, permissions: cfg.perms }, error: null };
      if (fn.startsWith('inv_')) { const r = await window.__rpc(fn, args || {}); return r.error ? { data: null, error: r.error } : { data: r.data, error: null }; }
      return { data: null, error: null };
    },
    from: () => mk(), channel: () => ({ on() { return this; }, subscribe() { return this; } }), removeChannel() {}, storage: { from: () => mk() }, functions: { invoke: async () => ({ data: null, error: null }) }
  });
};
async function newPage(browser, who, { width = 1440, height = 1100 } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height } });
  await ctx.addInitScript(initScript, who);
  await ctx.route('**/*', route => { const u = route.request().url();
    if (u.startsWith('file:') || u.startsWith('data:') || u.startsWith('blob:')) return route.continue();
    if (/cdn\.jsdelivr\.net\/npm\/@supabase\/supabase-js/.test(u)) return route.fulfill({ contentType: 'application/javascript', body: 'window.supabase = { createClient: () => window.__fakeClient() };' });
    return route.abort(); });
  const page = await ctx.newPage(); const errors = [];
  page.on('pageerror', e => errors.push(String(e.message || e)));
  await page.exposeFunction('__rpc', (fn, args) => pg.rpc(fn, args, who));
  await page.goto(DASH);
  return { ctx, page, errors };
}
const idOf = r => r.data?.id ?? r.data?.warehouse_id ?? r.data?.document?.id ?? r.data;
const num = x => Number(x || 0);

const STAFF1 = { id: ID(2), email: 's1@test.local', owner: false, perms: [] };
(async () => {
  await pg.exec(fs.readFileSync(path.join(tdir, '_helpers.sql'), 'utf8') + '\n' + fs.readFileSync(path.join(tdir, '_fixtures.sql'), 'utf8'));
  let r = await pg.rpc('inv_set_state', { p_state: 'on', p_install_auto_gin: null, p_reason: 'access ui test' }, MASTER);
  check('AC.00 setup: module on', !r.error, JSON.stringify(r.error || ''));
  const R = (fn, a, who = MASTER) => pg.rpc(fn, a, who);
  const browser = await chromium.launch();
  const apiOk = (p, body) => p.evaluate((bd) => { window.__uopsBody = bd || {}; if (!window.__uopsPatched) { window.__uopsPatched = true; const of = window.fetch; window.fetch = (u, o) => /\/api\/admin\/user-ops/.test(String(u)) ? Promise.resolve(new Response(JSON.stringify(window.__uopsBody), { status: 200, headers: { 'Content-Type': 'application/json' } })) : of(u, o); } }, body);
  const sidebar = async (page) => { await page.waitForTimeout(2500); return page.evaluate(() => { const n = document.querySelector('.nav-item[aria-label="Inventory Overview"]'); return !!(n && n.offsetParent !== null); }); };

  // 1. an admin without the switch does not see the Warehouse sidebar
  let a = await newPage(browser, MGR);
  check('AC.01 an admin without warehouse access does not see the Warehouse sidebar', !(await sidebar(a.page)));
  check('AC.02 ... and the access box is not offered to a non-Master', await a.page.evaluate(() => window.Inventory.access.html() === ''));
  await a.ctx.close();

  // 2. the Master Admin opens the admin Permissions dialog: the switch is there, loaded, off
  let m = await newPage(browser, MASTER);
  await apiOk(m.page);
  check('AC.03 the Master Admin sees the Warehouse sidebar', await sidebar(m.page));
  await m.page.evaluate(() => { window.admins = [{ email: 'admin@test.local', name: 'Test Admin', permissions: ['analytics'] }]; admins = window.admins; openAdminPermissionsModal('admin@test.local'); });
  await m.page.waitForFunction(() => { const c = document.getElementById('wh-access-cb'); return c && !c.disabled; }, null, { timeout: 15000 }).catch(() => {});
  const st1 = await m.page.evaluate(() => { const c = document.getElementById('wh-access-cb'); return { there: !!c, disabled: c && c.disabled, checked: c && c.checked, text: document.getElementById('admin-perm-modal').innerText.slice(0, 600) }; });
  check('AC.04 the Permissions dialog shows "Warehouse module", loaded and off for this admin', st1.there && !st1.disabled && !st1.checked && /warehouse module/i.test(st1.text), JSON.stringify(st1));
  // grant
  await m.page.evaluate(() => { document.getElementById('wh-access-cb').click(); return saveAdminPermissions(); });
  await m.page.waitForTimeout(2000);
  let acc = await R('inv_my_access', {}, MGR);
  check('AC.05 saving with the box ticked gives the admin the warehouse_manager role in the database', acc.data?.role === 'warehouse_manager', JSON.stringify(acc));
  let a2 = await newPage(browser, MGR);
  check('AC.06 the admin now sees the Warehouse sidebar', await sidebar(a2.page));
  await a2.ctx.close();
  // reopen: shows ticked, revoke
  await m.page.evaluate(() => { admins = [{ email: 'admin@test.local', name: 'Test Admin', permissions: ['analytics'] }]; openAdminPermissionsModal('admin@test.local'); });
  await m.page.waitForFunction(() => { const c = document.getElementById('wh-access-cb'); return c && !c.disabled; }, null, { timeout: 15000 }).catch(() => {});
  check('AC.07 reopening shows the box ticked', await m.page.evaluate(() => document.getElementById('wh-access-cb')?.checked === true));
  await m.page.evaluate(() => { document.getElementById('wh-access-cb').click(); return saveAdminPermissions(); });
  await m.page.waitForTimeout(2000);
  acc = await R('inv_my_access', {}, MGR);
  check('AC.08 unticking and saving revokes it in the database', acc.data?.role == null, JSON.stringify(acc));
  const list = await R('inv_list_items', {}, MGR);
  check('AC.09 ... and the backend refuses the admin straight away', !!list.error && /permission/i.test(JSON.stringify(list.error)), JSON.stringify(list.error || list.data).slice(0, 160));
  a2 = await newPage(browser, MGR);
  check('AC.10 the Warehouse sidebar is gone for the admin on the next load', !(await sidebar(a2.page)));
  await a2.ctx.close();
  // saving permissions without touching the box changes nothing
  await m.page.evaluate(() => { admins = [{ email: 'admin@test.local', name: 'Test Admin', permissions: ['analytics'] }]; openAdminPermissionsModal('admin@test.local'); });
  await m.page.waitForFunction(() => { const c = document.getElementById('wh-access-cb'); return c && !c.disabled; }, null, { timeout: 15000 }).catch(() => {});
  await m.page.evaluate(() => saveAdminPermissions()); await m.page.waitForTimeout(1500);
  acc = await R('inv_my_access', {}, MGR);
  check('AC.11 saving the other permissions without touching the box leaves warehouse access as it was (off)', acc.data?.role == null);
  // a server refusal on the warehouse step is reported, not swallowed
  const prep = await R('inv_assign_role', { p_user: MGR.id, p_role: 'warehouse_manager', p_reason: 'prep' }); const la = await R('inv_list_assignments', {}); check('AC.11b prep: admin granted again outside the dialog', !prep.error, JSON.stringify({ e: prep.error, rows: (la.data?.roles || []).filter(x => x.user_id === MGR.id).map(x => ({ r: x.role, end: x.ended_at, a: x.assigned_at })), prep: prep.data }));
  await m.page.evaluate(() => { admins = [{ email: 'admin@test.local', name: 'Test Admin', permissions: ['analytics'] }]; openAdminPermissionsModal('admin@test.local'); });
  await m.page.waitForFunction(() => { const c = document.getElementById('wh-access-cb'); return c && !c.disabled; }, null, { timeout: 15000 }).catch(() => {});
  await m.page.waitForFunction(() => !/Checking/.test(document.getElementById('wh-access-hint')?.innerText || 'Checking'), null, { timeout: 15000 }).catch(() => {});
  const tickedNow = await m.page.evaluate(() => document.getElementById('wh-access-cb')?.checked); const dbg2 = await m.page.evaluate(async () => { const [c, a] = await Promise.all([window.Inventory.kit.rpc('inv_list_candidates'), window.Inventory.kit.rpc('inv_list_assignments')]); const cc = c.find(x => x.email === 'admin@test.local'); return { calc: a.roles.some(r => !r.ended_at && r.role === 'warehouse_manager' && String(r.user_id) === String(cc.id)), cand: c.filter(x => x.email === 'admin@test.local').map(x => x.id), roles: a.roles.filter(r => /a6$/.test(r.user_id)).map(r => r.user_id + ':' + r.role + ':' + (r.ended_at ? 'ended' : 'active')) }; }); const dbg = await m.page.evaluate(() => ({ dis: document.getElementById('wh-access-cb')?.disabled, hint: document.getElementById('wh-access-hint')?.innerText }));
  const ended = await R('inv_end_role', { p_user: MGR.id, p_role: 'warehouse_manager', p_reason: 'changed elsewhere' }); check('AC.11c the dialog showed it ticked, then it was revoked elsewhere', tickedNow === true && !ended.error, JSON.stringify({ tickedNow, dbg2 }));   // someone else already revoked it
  const toastBefore = await m.page.evaluate(() => document.querySelectorAll('.toast').length);
  await m.page.evaluate(() => { document.getElementById('wh-access-cb').click(); return saveAdminPermissions(); }); await m.page.waitForTimeout(1500);
  const toasts = await m.page.evaluate(() => [...document.querySelectorAll('.toast')].map(t => t.innerText).join(' | '));
  check('AC.12 if the warehouse step is refused, the message says so (the permissions were already saved)', /warehouse access was not changed/i.test(toasts), toasts.slice(0, 200));

  // 3. staff Edit dialog
  await m.page.evaluate(() => { document.getElementById('admin-perm-modal') && closeModal('admin-perm-modal'); });
  const staffRow = { user_id: STAFF1.id, name: 'Staff One', email: STAFF1.email, phone: '', sections: ['customers'], is_active: true, created_at: new Date().toISOString() };
  await apiOk(m.page, { staff: [staffRow], grantable: ['customers'], defaults: [] });
  await m.page.evaluate(() => { const h = document.getElementById('um-staff'); if (h) h.hidden = false; return window.StaffAdmin.load(); }); await m.page.waitForTimeout(1500);
  const hasEdit = await m.page.locator('[data-staff-act="edit"]').count();
  if (hasEdit) {
    await m.page.evaluate(() => document.querySelector('[data-staff-act="edit"]').click());
    await m.page.waitForFunction(() => { const c = document.getElementById('wh-access-cb'); return c && !c.disabled; }, null, { timeout: 15000 }).catch(() => {});
    const sc = await m.page.evaluate(() => { const c = document.getElementById('wh-access-cb'); return { there: !!c, disabled: c && c.disabled, checked: c && c.checked }; });
    check('AC.20 the staff Edit dialog shows the Warehouse module box for the Master Admin, loaded', sc.there && !sc.disabled, JSON.stringify(sc));
    const sg = await R('inv_assign_role', { p_user: STAFF1.id, p_role: 'warehouse_manager', p_reason: 'staff ui test' }); check('AC.20b prep: staff granted outside the dialog', !sg.error, JSON.stringify(sg.error || ''));
    await m.page.evaluate(() => { document.getElementById('staff-modal').remove(); });
    await m.page.evaluate(() => document.querySelector('[data-staff-act="edit"]').click());
    await m.page.waitForFunction(() => { const c = document.getElementById('wh-access-cb'); return c && !c.disabled; }, null, { timeout: 15000 }).catch(() => {});
    check('AC.21 for staff who already hold it the box is ticked', await m.page.evaluate(() => document.getElementById('wh-access-cb')?.checked === true), await m.page.evaluate(async () => { const [c, a] = await Promise.all([window.Inventory.kit.rpc('inv_list_candidates'), window.Inventory.kit.rpc('inv_list_assignments')]); return JSON.stringify({ cb: (() => { const x = document.getElementById('wh-access-cb'); return x && { checked: x.checked, disabled: x.disabled }; })(), boxes: document.querySelectorAll('#wh-access-cb').length, modals: document.querySelectorAll('#staff-modal').length, hint: document.getElementById('wh-access-hint')?.innerText, cs: c.filter(x => /s1@/.test(x.email)).map(x => x.id), rs: a.roles.filter(r => /a2$/.test(r.user_id)).map(r => r.user_id + (r.ended_at ? ' ended' : ' active')) }); }));
    await m.page.evaluate(() => { document.getElementById('wh-access-cb').click(); document.getElementById('staff-modal-ok').click(); }); await m.page.waitForTimeout(2500);
    const sacc = await R('inv_my_access', {}, STAFF1);
    check('AC.22 unticking and saving the staff dialog revokes their warehouse access', sacc.data?.role == null, JSON.stringify(sacc));
  } else check('AC.20 the staff list rendered an Edit button', false, 'no edit button');
  check('AC.30 the Master Admin keeps full access throughout', (await R('inv_my_access', {}, MASTER)).data?.role === 'master_admin');
  const mine = [...m.errors].filter(e => /inv|Inventory|Cannot read|is not defined|is not a function|SyntaxError/i.test(e));
  check('AC.40 no script errors from the inventory or access code', mine.length === 0, mine.slice(0, 3).join(' | '));
  await browser.close(); await pg.end(false);
  const f = results.filter(x => !x.ok).length;
  console.log(`ACCESS UI TOTAL ${results.length}  PASS ${results.length - f}  FAIL ${f}`);
  process.exit(f ? 1 : 0);
})().catch(async e => { console.log('RESULT|FAIL|AC.99 script error|' + (e.stack || e.message)); try { await pg.end(false); } catch {} process.exit(1); });

// Focused browser test of the v157 screens: people on warehouses (create form and People tab), read-only stock for a Warehouse Manager, the Warehouse
// section of the Installer app, and the User Management role order. Against the ISOLATED test database (v145-v157). Stubbed Supabase client whose inv_*
// RPCs go to psql; one transaction, rolled back at the end.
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
const IWJS = pathToFileURL(path.join(REPO, 'shared', 'installer-warehouse.js')).href;
const MASTER = { id: '00000000-0000-0000-0000-0000000000a1', email: 'master@test.local', owner: true, perms: [] };
const MGR = { id: '00000000-0000-0000-0000-0000000000a2', email: 's1@test.local', owner: false, perms: [] };
const INST = { id: '00000000-0000-0000-0000-0000000000c1', email: 'inst1@test.local' };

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
async function newCtx(browser, who, { width = 1440, height = 1100 } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height } });
  await ctx.addInitScript(initScript, who);
  await ctx.route('**/*', route => { const u = route.request().url();
    if (u.startsWith('file:') || u.startsWith('data:') || u.startsWith('blob:')) return route.continue();
    if (/cdn\.jsdelivr\.net\/npm\/@supabase\/supabase-js/.test(u)) return route.fulfill({ contentType: 'application/javascript', body: 'window.supabase = { createClient: () => window.__fakeClient() };' });
    return route.abort(); });
  return ctx;
}
async function dashPage(browser, who) {
  const ctx = await newCtx(browser, who); const page = await ctx.newPage(); const errors = [];
  page.on('pageerror', e => errors.push(String(e.message || e)));
  await page.exposeFunction('__rpc', (fn, args) => pg.rpc(fn, args, who));
  await page.goto(DASH);
  return { ctx, page, errors };
}

const SV = fs.readFileSync(path.join(tdir, 'stock_visibility_v157_tests.sql'), 'utf8');
const SETUP = SV.slice(0, SV.indexOf('-- S1. rules'));   // functions, installers and the S0 setup block
const dl = page => page.locator('.inv-ov[data-inv]').last();
async function waitToast(page, re) {
  for (let i = 0; i < 50; i++) { const t = await page.locator('#toast').innerText().catch(() => ''); if (re.test(t)) return t; await page.waitForTimeout(100); }
  return await page.locator('#toast').innerText().catch(() => '');
}
(async () => {
  await pg.exec(fs.readFileSync(path.join(tdir, '_helpers.sql'), 'utf8') + '\n' + fs.readFileSync(path.join(tdir, '_fixtures.sql'), 'utf8') + '\n' + SETUP);
  const browser = await chromium.launch();
  const R = (fn, a, who = MASTER) => pg.rpc(fn, a, who);

  // =============================== Master Admin ===============================
  const M = await dashPage(browser, MASTER); const page = M.page;
  await page.waitForSelector('.nav-item[aria-label="Inventory Warehouses"]', { state: 'visible', timeout: 20000 });
  await page.locator('.nav-item[aria-label="Inventory Warehouses"]').click();
  await page.waitForSelector('#panel-inv-warehouses.active'); await page.waitForTimeout(700);
  await page.locator('#inv-wh-new').click(); await page.waitForTimeout(700);
  const people = dl(page).locator('#inv-ppl [data-p]');
  check('V157UI.01 the create form has a People list with admins and installers', (await people.count()) >= 2 && /Installer One/.test(await dl(page).locator('#inv-ppl').innerText()), await dl(page).locator('#inv-ppl').innerText().then(t => t.replace(/\s+/g, ' ').slice(0, 160)));
  check('V157UI.02 the Warehouse Manager role option is offered, its reason box hidden until ticked', await dl(page).locator('#inv-ppl-role').isVisible() && !(await dl(page).locator('#inv-m-reason').isVisible()));
  await dl(page).locator('#inv-f-name').fill('UI157 Depot'); await dl(page).locator('#inv-f-stock').check();
  await dl(page).locator('#inv-ppl [data-p="00000000-0000-0000-0000-0000000000c1"]').check();
  const adminRow = dl(page).locator('#inv-ppl label', { hasText: 'Test Admin' }).locator('[data-p]');
  await adminRow.check();
  await dl(page).locator('#inv-ppl-role').check(); await page.waitForTimeout(200);
  check('V157UI.03 ticking the role option shows the reason box', await dl(page).locator('#inv-m-reason').isVisible());
  await dl(page).locator('[data-ok]').click(); await page.waitForTimeout(600);
  check('V157UI.04 without a reason, nothing is created (the role is a permission change)', !((await R('inv_list_warehouses')).data || []).some(w => w.name === 'UI157 Depot'));
  await dl(page).locator('#inv-m-reason').fill('ui157 test'); await dl(page).locator('[data-ok]').click();
  await waitToast(page, /created/i); await page.waitForTimeout(800);
  const wh = ((await R('inv_list_warehouses')).data || []).find(w => w.name === 'UI157 Depot');
  const det = wh ? (await R('inv_warehouse_detail', { p_id: wh.id })).data : null;
  const live = det ? (det.assignments || []).filter(a => !a.ended_at) : [];
  check('V157UI.05 the warehouse is created with the two people assigned in one go', !!wh && live.length === 2, JSON.stringify(live.map(a => a.user && a.user.email)));
  const asg = (await R('inv_list_assignments')).data;
  check('V157UI.06 the admin was also given the Warehouse Manager role; the installer needs none', (asg.roles || []).some(r => !r.ended_at && r.role === 'warehouse_manager' && r.user && r.user.email === 'admin@test.local') && !(asg.roles || []).some(r => r.user && r.user.email === 'inst1@test.local'));

  // People tab on an existing warehouse
  await page.evaluate(() => { const b = document.querySelector('#panel-inv-warehouses [data-wh]'); if (b) b.click(); });
  await page.locator('#panel-inv-warehouses [data-wh]', { hasText: 'UI157 Depot' }).click(); await page.waitForTimeout(700);
  await page.locator('#panel-inv-warehouses [data-tab="people"]').click(); await page.waitForTimeout(500);
  check('V157UI.10 the People tab lists both and offers Remove and Add or remove people', (await page.locator('#panel-inv-warehouses [data-rm-person]').count()) === 2 && await page.locator('#inv-wh-people').isVisible());
  await page.locator('#panel-inv-warehouses [data-rm-person="00000000-0000-0000-0000-0000000000c1"]').click();
  await waitToast(page, /Removed/i); await page.waitForTimeout(700);
  const live2 = ((await R('inv_warehouse_detail', { p_id: wh.id })).data.assignments || []).filter(a => !a.ended_at);
  check('V157UI.11 Remove ends that person\'s assignment (history is kept)', live2.length === 1 && ((await R('inv_warehouse_detail', { p_id: wh.id })).data.assignments || []).length === 2);
  await page.locator('#inv-wh-people').click(); await page.waitForTimeout(700);
  await dl(page).locator('#inv-ppl [data-p="00000000-0000-0000-0000-0000000000c1"]').check(); await dl(page).locator('[data-ok]').click();
  await waitToast(page, /added/i); await page.waitForTimeout(700);
  const live3 = ((await R('inv_warehouse_detail', { p_id: wh.id })).data.assignments || []).filter(a => !a.ended_at);
  check('V157UI.12 Add or remove people assigns the ticked person again', live3.length === 2);

  // User Management: role order
  await page.evaluate(() => showPanel('installers'));
  await page.waitForTimeout(900);
  const order = await page.evaluate(() => [...document.querySelectorAll('#um-tabs [data-um-tab]')].filter(b => !b.hidden).map(b => b.textContent.trim()));
  check('V157UI.20 User Management lists the roles in order: Master Admins, Administrators, Warehouse Managers, then the rest', order.slice(0, 3).join('|') === 'Master Admins|Administrators|Warehouse Managers', order.join('|'));
  const mShown = await page.evaluate(() => [...document.querySelectorAll('#um-tabs [data-um-tab]')].filter(b => getComputedStyle(b).display !== 'none' && b.offsetParent !== null).map(b => b.id.replace('um-tab-', '')));
  check('V157UI.23 the Master Admin SEES all six User Management tabs (really displayed, not just not-hidden)', mShown.join('|') === 'owners|admins|wm|installers|sales|staff', mShown.join('|'));
  await page.locator('#um-tab-wm').click(); await page.waitForTimeout(900);
  const wmText = await page.locator('#wm-table').innerText();
  check('V157UI.21 the Warehouse Managers tab lists the role holders and their warehouses', /Staff One|s1@test\.local/.test(wmText) && /Staff Two|s2@test\.local/.test(wmText), wmText.replace(/\s+/g, ' ').slice(0, 160));
  // Warehouse > Settings: the automatic installation GIN status is the real database setting, read only, English and Arabic
  const openSettings = async () => { await M.page.locator('.nav-item[aria-label="Inventory Settings"]').click(); await M.page.waitForSelector('#inv-se-autogin-state', { timeout: 15000 }); await M.page.waitForTimeout(600); return M.page.evaluate(() => ({ s: document.getElementById('inv-se-autogin-state').dataset.autogin, t: document.getElementById('inv-se-autogin').innerText.replace(/\s+/g, ' '), controls: document.querySelectorAll('#inv-se-autogin button, #inv-se-autogin input, #inv-se-autogin select').length })); };
  // the database refuses ON until the booking hardening is marked verified (as on DEV), so this rolled-back test session marks it the way pir_tests.sql does
  let agOn = {}; try { await pg.exec("UPDATE inventory.setting SET state = 'on', install_auto_gin = true, booking_hardening_verified_at = coalesce(booking_hardening_verified_at, now()) WHERE id = 1;"); } catch (e) { agOn = { error: { message: String(e.message).slice(0, 200) } }; }
  const sON = await openSettings();
  check('V157UI.24 with automatic GIN ON in the database, Settings shows ON, explains it, and has no control', !agOn.error && sON.s === 'on' && /ON/.test(sON.t) && /posted automatically/.test(sON.t) && /cannot be changed here/.test(sON.t) && sON.controls === 0, JSON.stringify({ e: agOn.error, sON }));
  const viewed = await R('inv_get_settings', {});
  check('V157UI.25 viewing the page did not change the database setting (still ON)', viewed.data && viewed.data.install_auto_gin === true, JSON.stringify(viewed.data && viewed.data.install_auto_gin));
  await M.page.evaluate(() => window.InvUI.setLang('ar')); await M.page.waitForTimeout(1200);
  const sAR = await openSettings();
  check('V157UI.26 Arabic: ON is shown as يعمل, read only, in Arabic, right-to-left, with no English text left in the card', sAR.s === 'on' && /يعمل/.test(sAR.t) && /للعرض فقط/.test(sAR.t) && /لا يمكن تغييره/.test(sAR.t) && !/[A-Za-z]{3,}/.test(sAR.t) && (await M.page.evaluate(() => document.getElementById('panel-inv-settings').closest('[dir]').dir)) === 'rtl', sAR.t.slice(0, 200));
  await M.page.evaluate(() => window.InvUI.setLang('en')); await M.page.waitForTimeout(800);
  const agOff = await R('inv_set_state', { p_state: 'on', p_install_auto_gin: false, p_reason: 'settings status test off' });
  const sOFF = await openSettings();
  check('V157UI.27 with automatic GIN OFF in the database, Settings shows OFF and no control', !agOff.error && sOFF.s === 'off' && /OFF/.test(sOFF.t) && /not created automatically/.test(sOFF.t) && sOFF.controls === 0, JSON.stringify({ e: agOff.error, sOFF }));
  const mErr = M.errors.filter(e => /Cannot read|is not defined|is not a function|SyntaxError/i.test(e));
  check('V157UI.22 no script errors (Master Admin)', mErr.length === 0, M.errors.slice(0, 3).join(' | '));
  await M.ctx.close();

  // =============================== Warehouse Manager ===============================
  const G = await dashPage(browser, MGR); const gp = G.page;
  await gp.waitForSelector('.nav-item[aria-label="Inventory Warehouses"]', { state: 'visible', timeout: 20000 });
  await gp.locator('.nav-item[aria-label="Inventory Warehouses"]').click();
  await gp.waitForSelector('#panel-inv-warehouses.active'); await gp.waitForTimeout(800);
  const nWh = await gp.locator('#panel-inv-warehouses [data-wh]').count();
  check('V157UI.30 a manager sees every warehouse in the list, not only their own', nWh >= 3, 'rows=' + nWh);
  check('V157UI.31 ... with no create or edit buttons', (await gp.locator('#inv-wh-new, #panel-inv-warehouses [data-act="edit"]').count()) === 0);
  await gp.locator('#panel-inv-warehouses [data-wh]').nth(1).click(); await gp.waitForTimeout(700);
  await gp.locator('#panel-inv-warehouses [data-tab="people"]').click(); await gp.waitForTimeout(500);
  check('V157UI.32 the People tab of another warehouse offers a manager no add or remove', (await gp.locator('#inv-wh-people, [data-rm-person]').count()) === 0);
  const mine = await gp.evaluate(() => { const s = window.Inventory.kit.myWarehouseIds(); return s ? [...s] : null; });
  check('V157UI.33 the document forms only offer the manager their own warehouse', Array.isArray(mine) && mine.length === 1 && mine[0] === '1', JSON.stringify(mine));
  await gp.locator('.nav-item[aria-label="Goods Receipt (GRN)"]').click(); await gp.waitForSelector('#panel-inv-grn.active'); await gp.waitForTimeout(800);
  await gp.locator('#inv-d-new').click(); await gp.waitForTimeout(900);
  const grnOpts = await gp.locator('.inv-ov[data-inv] #inv-d-to option').allInnerTexts().catch(() => []);
  check('V157UI.34 the GRN form lists only the assigned warehouse as the receiving warehouse', grnOpts.length === 1, JSON.stringify(grnOpts));
  const gErr = G.errors.filter(e => /Cannot read|is not defined|is not a function|SyntaxError/i.test(e));
  // a non-Master administrator who may open User Management (the 'team' permission, like Fadhil on DEV)
  const T = await dashPage(browser, { ...MGR, perms: ['team'] });
  await T.page.waitForFunction(() => typeof showPanel === 'function' && !!window.ACCESS, null, { timeout: 20000 });
  await T.page.evaluate(() => showPanel('installers')); await T.page.waitForTimeout(1200);
  const gShown = await T.page.evaluate(() => [...document.querySelectorAll('#um-tabs [data-um-tab]')].filter(b => getComputedStyle(b).display !== 'none' && b.offsetParent !== null).map(b => b.id.replace('um-tab-', '')));
  check('V157UI.36 a non-Master administrator does NOT see the Master Admins or Warehouse Managers tabs (really not displayed) but keeps the others', !gShown.includes('owners') && !gShown.includes('wm') && gShown.join('|') === 'admins|installers|sales|staff', gShown.join('|'));
  await T.ctx.close();
  check('V157UI.35 no script errors (manager)', gErr.length === 0, G.errors.slice(0, 3).join(' | '));
  await G.ctx.close();

  // =============================== Installer app section ===============================
  const htmlPath = path.join(SHOTS, 'iw-host.html');
  fs.writeFileSync(htmlPath, `<!doctype html><meta charset="utf-8"><div id="pane"></div>
<script>window.db = { rpc: async (fn, a) => { const r = await window.__rpc(fn, a || {}); return r.error ? { data: null, error: r.error } : { data: r.data, error: null }; } };</script>
<script src="${IWJS}"></script>`);
  const ictx = await browser.newContext({ viewport: { width: 420, height: 900 } });
  const ip = await ictx.newPage(); const iErr = [];
  ip.on('pageerror', e => iErr.push(String(e.message || e)));
  await ip.exposeFunction('__rpc', (fn, args) => pg.rpc(fn, args, INST));
  await ip.goto(pathToFileURL(htmlPath).href);
  check('V157UI.40 an active installer may open the Warehouse section', (await ip.evaluate(() => InstallerWarehouse.probe())) === true);
  await ip.evaluate(() => InstallerWarehouse.render(document.getElementById('pane'))); await ip.waitForTimeout(1200);
  const itext = await ip.locator('#pane').innerText();
  check('V157UI.41 it shows their own van as theirs and lists other warehouses as view-only', /Your warehouses/.test(itext) && (await ip.locator('#iw-wh option').count()) >= 3, itext.replace(/\s+/g, ' ').slice(0, 140));
  await ip.locator('#iw-wh').selectOption('2'); await ip.waitForTimeout(900);
  const t2 = await ip.locator('#pane').innerText();
  check('V157UI.42 they can read the stock of another warehouse, marked View only', /View only/.test(t2) && /Vis Filter/.test(t2) && /10/.test(t2), t2.replace(/\s+/g, ' ').slice(0, 160));
  await ip.locator('[data-t="request"]').click(); await ip.waitForTimeout(900);
  const toOpts = await ip.locator('#iw-r-to option').allInnerTexts(); check('V157UI.43 the request form offers only THEIR warehouses (the van and the depot they were assigned to) to receive the stock', toOpts.length === 2 && toOpts.every(n => ['Faheem Van', 'UI157 Depot'].includes(n)), JSON.stringify(toOpts));
  await ip.locator('#iw-r-from').selectOption('2'); await ip.locator('#iw-r-qty').fill('3'); await ip.waitForTimeout(200);
  await ip.locator('#iw-r-go').click(); await ip.waitForTimeout(1500);
  const rmsg = await ip.locator('#iw-r-msg').innerText();
  const sr = ((await R('inv_doc_list', { p_type: 'SR', p_status: null, p_warehouse_id: 7, p_limit: 20 })).data || {}).data || [];
  check('V157UI.44 sending the request creates and submits a stock request for their van', /Request sent/.test(rmsg) && sr.some(d => d.status === 'submitted'), rmsg + ' / ' + JSON.stringify(sr.map(d => d.status)));
  const iErrs = iErr.filter(e => /Cannot read|is not defined|is not a function|SyntaxError/i.test(e));
  check('V157UI.45 no script errors (installer section)', iErrs.length === 0, iErr.slice(0, 3).join(' | '));
  await ictx.close();

  await browser.close(); await pg.end(false);
  const f = results.filter(x => !x.ok).length;
  console.log('V157 UI TOTAL ' + results.length + '  PASS ' + (results.length - f) + '  FAIL ' + f);
  process.exit(f ? 1 : 0);
})().catch(async e => { console.log('RESULT|FAIL|V157UI.99 script error|' + (e.stack || e.message)); try { await pg.end(false); } catch {} process.exit(1); });

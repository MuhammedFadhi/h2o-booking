// Focused browser test of the v155 screens (Items auto-deduction, booking assignment stock dialog, reconciliation + waiting for processing, Stock Ledger default)
// against the ISOLATED test database (v145-v155). Stubbed Supabase client whose inv_* RPCs go to psql; one transaction, rolled back at the end.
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


const UNITS = fs.readFileSync(path.join(tdir, 'units_v155_tests.sql'), 'utf8');
const SETUP = UNITS.slice(0, UNITS.indexOf('-- V1. Historical'));
const BK = n => '00000000-0000-0000-0000-00000000bb0' + n;
const I1 = '00000000-0000-0000-0000-0000000000b1';
(async () => {
  await pg.exec(fs.readFileSync(path.join(tdir, '_helpers.sql'), 'utf8') + '\n' + fs.readFileSync(path.join(tdir, '_fixtures.sql'), 'utf8') + '\n' + SETUP);
  await pg.exec(`
    DO $x$ BEGIN
      PERFORM itest.su();
      INSERT INTO public.bookings (id, customer_name, customer_phone, slot_date, slot_hour, installer_id, status, product_model, product_qty) VALUES
        ('${BK(1)}', 'Two Mapped', '0500000001', current_date, 10, '${I1}', 'upcoming', 'V154 Model A', 1),
        ('${BK(2)}', 'Unmapped Only', '0500000002', current_date, 11, '${I1}', 'upcoming', 'V154 Model C', 1),
        ('${BK(3)}', 'Not Tracked', '0500000003', current_date, 12, '${I1}', 'upcoming', 'Some Old Product', 1),
        ('${BK(4)}', 'Waiting Mapped', '0500000004', current_date, 13, '${I1}', 'installed', 'V154 Model A', 1),
        ('${BK(5)}', 'Waiting Unmapped', '0500000005', current_date, 14, '${I1}', 'installed', 'V154 Model C', 1);
      INSERT INTO public.booking_items (booking_id, product_model, qty, is_serialized) VALUES
        ('${BK(1)}', 'V154 Model A', 1, true), ('${BK(1)}', 'V154 Model B', 1, true), ('${BK(2)}', 'V154 Model C', 1, true), ('${BK(3)}', 'Some Old Product', 1, true),
        ('${BK(4)}', 'V154 Model A', 1, true), ('${BK(4)}', 'V154 Model B', 1, true), ('${BK(5)}', 'V154 Model C', 1, true);
      PERFORM itest.mkpir('${BK(4)}'::uuid, '${I1}'::uuid, jsonb_build_array(itest.un('V154 Model A', 'A-1'), itest.un('V154 Model B', 'B-1')));
      PERFORM itest.mkpir('${BK(5)}'::uuid, '${I1}'::uuid, jsonb_build_array(itest.un('V154 Model C', 'C-1')));
    END $x$;`);
  const browser = await chromium.launch();
  const R = (fn, a, who = MASTER) => pg.rpc(fn, a, who);
  const { page, errors } = await newPage(browser, MASTER);
  await page.waitForSelector('.nav-item[aria-label="Inventory Overview"]', { state: 'visible', timeout: 20000 });
  const go = async (p) => { await page.evaluate(n => showPanel(n), p); await page.waitForTimeout(2200); };
  const dlg = () => page.locator('.inv-ov').last();
  const reasonOk = async (label) => { await dlg().locator('#inv-m-reason').fill('v155 ui test'); await dlg().locator('button:has-text("' + label + '")').last().click(); await page.waitForTimeout(2200); };
  const clearDlg = () => page.evaluate(() => document.querySelectorAll('.inv-ov').forEach(e => e.remove()));

  // ---- Items page ----
  await go('inv-products');
  const items0 = (await R('inv_list_items', {})).data || [];
  const vA = items0.find(i => i.sku === 'V-A'), vD = items0.find(i => i.sku === 'V-D');
  check('V154UI.01 the items list reports automatic deduction (A on, D off)', vA?.auto_install_deduct === true && vD?.auto_install_deduct === false, JSON.stringify([vA?.auto_install_deduct, vD?.auto_install_deduct]));
  const tx = await page.locator('#panel-inv-products').innerText();
  check('V154UI.02 the Items table has an "Auto deduction" column with On / Off', /Auto deduction/i.test(tx) && /\bOn\b/i.test(tx) && /\bOff\b/i.test(tx), tx.slice(0, 200));
  check('V154UI.03 the Master Admin gets a toggle button for serial H2O products', await page.locator('[data-auto="' + vA.id + '"]').count() === 1 && /off/i.test(await page.locator('[data-auto="' + vA.id + '"]').innerText()));
  await page.locator('[data-auto="' + vA.id + '"]').click(); await page.waitForTimeout(800);
  await reasonOk('Turn off');
  check('V154UI.04 turning it off (with a reason) is saved', ((await R('inv_list_items', {})).data || []).find(i => i.sku === 'V-A')?.auto_install_deduct === false);
  await page.locator('[data-auto="' + vA.id + '"]').click(); await page.waitForTimeout(800); await reasonOk('Turn on');
  check('V154UI.05 ... and on again', ((await R('inv_list_items', {})).data || []).find(i => i.sku === 'V-A')?.auto_install_deduct === true);
  const mg = await R('inv_set_item_auto_deduct', { p_item_id: vA.id, p_enabled: false, p_reason: 'x' }, { id: '00000000-0000-0000-0000-0000000000a3', email: 's2@test.local' });
  check('V154UI.06 a warehouse manager is refused by the server', !!mg.error, JSON.stringify(mg.error || mg.data));

  // ---- booking assignment stock dialog ----
  const assign = async (n) => { await page.evaluate(([b, i]) => assignInstaller(b, i), [BK(n), I1]); await page.waitForTimeout(2800); };
  await assign(1);
  let d = await page.locator('.inv-ov').count() ? await dlg().innerText() : '';
  check('V154UI.10 assigning an installer to a two-product booking opens the stock dialog by itself (never blocks)', /Stock for booking/i.test(d) && /Unit A/.test(d) && /Unit B/.test(d), d.slice(0, 200));
  check('V154UI.11 each product shows "Deducts automatically", needed and available', /Deducts automatically/i.test(d) && /Needed/i.test(d));
  const selv = await dlg().locator('#inv-bs-wh').inputValue().catch(() => null);
  check("V154UI.12 the installer's own van is suggested as the source warehouse", selv === '7', String(selv));
  await dlg().locator('#inv-bs-wh').selectOption('7').catch(() => {}); await reasonOk('Save source warehouse');
  const bs = await R('inv_booking_stock', { p_booking: BK(1) });
  check('V154UI.13 saving stores the source warehouse for that booking', bs.data?.selected_warehouse_id === 7, JSON.stringify(bs.data?.selected_warehouse_id ?? bs.error));
  await clearDlg();
  await assign(2);
  d = await page.locator('.inv-ov').count() ? await dlg().innerText() : '';
  check('V154UI.14 a product that is not set up in inventory is flagged with what to do', /Not set up in inventory/i.test(d) && /Items page/i.test(d), d.slice(0, 220));
  await clearDlg();
  await assign(3);
  check('V154UI.15 a product that is not an H2O catalogue product opens nothing (nothing to decide)', await page.locator('.inv-ov').count() === 0);

  // ---- reconciliation page ----
  await go('inv-recon');
  let rt = await page.locator('#panel-inv-recon').innerText();
  check('V154UI.20 "Installations waiting for processing" lists the installed bookings with a submitted report and no stock record', /Installations waiting for processing/i.test(rt) && await page.locator('[data-process]').count() === 2, rt.slice(0, 160));
  await page.locator('[data-process="' + BK(4) + '"]').click(); await page.waitForTimeout(1200);
  await dlg().locator('button:has-text("Process")').last().click(); await page.waitForTimeout(3500);
  const st = (await R('inv_stock', { p_warehouse_id: 7 })).data || [];
  const left = sku => st.filter(x => x.sku === sku && x.bucket === 'available').reduce((a, x) => a + Number(x.on_hand), 0);
  check('V154UI.21 "Process now" posts one stock issue for both products (van A: 8 -> 7, B: 8 -> 7)', left('V-A') === 7 && left('V-B') === 7, JSON.stringify({ a: left('V-A'), b: left('V-B') }));
  await go('inv-recon');
  await page.locator('[data-process="' + BK(5) + '"]').click(); await page.waitForTimeout(1200);
  await dlg().locator('button:has-text("Process")').last().click(); await page.waitForTimeout(3500);
  await go('inv-recon'); rt = await page.locator('#panel-inv-recon').innerText();
  check('V154UI.22 an unmapped product becomes a VISIBLE open record with a readable reason (not a silent skip)', /not set up as an inventory item/i.test(rt) && /V154 Model C/.test(rt), rt.slice(0, 260));
  check('V154UI.23 the processed booking left the waiting list', await page.locator('[data-process="' + BK(4) + '"]').count() === 0);
  await page.evaluate(() => window.InvUI.setLang('ar')); await page.waitForTimeout(1800);
  rt = await page.locator('#panel-inv-recon').innerText();
  check('V154UI.24 Arabic: the reason is shown in Arabic', /غير معرّف كصنف في المخزون/.test(rt), rt.slice(0, 200));
  await page.evaluate(() => window.InvUI.setLang('en')); await page.waitForTimeout(1200);

  // ---- Add product: automatic deduction defaults to ON for serial H2O products ----
  await go('inv-products');
  await page.locator('#inv-it-map').click(); await page.waitForTimeout(1500);
  const opt = await dlg().locator('#inv-i-prod option').evaluateAll(os => os.map(o => ({ v: o.value, t: o.textContent })));
  const pmC = opt.find(o => /V154 Model C/.test(o.t));
  await dlg().locator('#inv-i-prod').selectOption(pmC.v); await page.waitForTimeout(500);
  check('V154UI.30 Add product: for a serial-tracked H2O product the box is shown and ticked by default', await dlg().locator('#inv-i-auto').isVisible() && await dlg().locator('#inv-i-auto').isChecked());
  await dlg().locator('[data-ap-mode="own"]').click(); await page.waitForTimeout(300);
  check('V154UI.31 ... and hidden for an inventory-only item', !(await dlg().locator('#inv-i-auto').isVisible()));
  await dlg().locator('[data-ap-mode="h2o"]').click(); await page.waitForTimeout(300);
  await dlg().locator('#inv-i-prod').selectOption(pmC.v); await dlg().locator('#inv-i-sku').fill('V-C'); await reasonOk('Add product');
  const vC = ((await R('inv_list_items', {})).data || []).find(i => i.sku === 'V-C');
  check('V154UI.32 the new item is mapped to that H2O product with automatic deduction ON', vC && vC.auto_install_deduct === true && vC.tracking === 'serial', JSON.stringify(vC && [vC.auto_install_deduct, vC.tracking]));

  // ---- Stock Ledger default ----
  await clearDlg();
  await go('inv-ledger');
  const lw = await page.locator('#inv-lg-wh').inputValue();
  const rowsN = await page.locator('#panel-inv-ledger tbody tr').count();
  check('V154UI.40 the Stock Ledger opens on a warehouse that has movements (not an empty first warehouse)', rowsN > 0 && lw !== '', JSON.stringify({ lw, rowsN }));
  await page.locator('#inv-lg-wh').selectOption('1'); await page.waitForTimeout(1800);
  await go('inv-products'); await go('inv-ledger');
  check('V154UI.41 a warehouse the person picked is kept when they come back', (await page.locator('#inv-lg-wh').inputValue()) === '1');

  const mine = errors.filter(e => /inv|Inventory|Cannot read|is not defined|is not a function|SyntaxError/i.test(e));
  check('V154UI.60 no script errors from the inventory code', mine.length === 0, errors.slice(0, 3).join(' | '));
  await browser.close(); await pg.end(false);
  const f = results.filter(x => !x.ok).length;
  console.log('V154 UI TOTAL ' + results.length + '  PASS ' + (results.length - f) + '  FAIL ' + f);
  process.exit(f ? 1 : 0);
})().catch(async e => { console.log('RESULT|FAIL|V154UI.99 script error|' + (e.stack || e.message)); try { await pg.end(false); } catch {} process.exit(1); });

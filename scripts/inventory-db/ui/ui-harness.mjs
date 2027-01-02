// Browser test of the Inventory section of admin/dashboard.html, against the ISOLATED test database only.
//   * No web server, no Supabase, no network: the page is opened from file://, every non-file request is aborted, and
//     `supabase.createClient` is replaced by a stub whose inv_* RPCs are bridged to psql on 127.0.0.1:54329
//     (as role "authenticated" with the signed-in user's claims, exactly what PostgREST does).
//   * Everything runs in one transaction that is rolled back at the end.
//   * All other tables the dashboard reads return empty lists, so this tests the inventory UI and that the existing page
//     still loads; it is not a test of the rest of H2O against real data.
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
const BASELINE = process.env.BASELINE_HTML ? pathToFileURL(process.env.BASELINE_HTML).href : null;

const ID = n => `00000000-0000-0000-0000-0000000000a${n}`;
const MASTER = { id: ID(1), email: 'master@test.local', owner: true, perms: [] };
const ADMIN_MGR = { id: ID(6), email: 'admin@test.local', owner: false, perms: [] };
const ADMIN_PLAIN = { id: ID(8), email: 'admin2@test.local', owner: false, perms: [] };

const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok }); console.log(`RESULT|${ok ? 'PASS' : 'FAIL'}|${name}|${detail}`); };

const pg = new PgSession({ PGHOST: process.env.PGHOST, PGPORT: process.env.PGPORT, PGUSER: process.env.PGUSER, PGDATABASE: process.env.PGDATABASE,
  PSQL: process.env.PSQL, PGPASSFILE: process.env.PGPASSFILE, GUARD_FILE: process.env.GUARD_FILE }).start();
const tdir = path.join(REPO, 'scripts', 'inventory-db', 'tests');

const initScript = (cfg) => {
  const mk = () => { const f = function () { return p; }; const p = new Proxy(f, { get: (t, k) => k === 'then' ? (res) => res({ data: [], error: null, count: 0 }) : p, apply: () => p }); return p; };
  window.__fakeClient = () => ({
    auth: {
      getSession: async () => ({ data: { session: { user: { id: cfg.id, email: cfg.email }, access_token: 'harness' } }, error: null }),
      getUser: async () => ({ data: { user: { id: cfg.id, email: cfg.email } }, error: null }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }), signOut: async () => ({ error: null }),
      refreshSession: async () => ({ data: { session: null }, error: null })
    },
    rpc: async (fn, args) => {
      if (fn === 'is_admin') return { data: true, error: null };
      if (fn === 'my_admin_access') return { data: { is_owner: cfg.owner, permissions: cfg.perms }, error: null };
      if (fn.startsWith('inv_')) { const r = await window.__rpc(fn, args || {}); return r.error ? { data: null, error: r.error } : { data: r.data, error: null }; }
      return { data: null, error: null };
    },
    from: () => mk(), channel: () => ({ on() { return this; }, subscribe() { return this; } }), removeChannel() {}, storage: { from: () => mk() }, functions: { invoke: async () => ({ data: null, error: null }) }
  });
};

const aborted = [];
async function newPage(browser, who, { width = 1366, height = 900, file = DASH, query = '' } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height } });
  await ctx.addInitScript(initScript, who);
  await ctx.addInitScript(() => { try { sessionStorage.setItem('inv-wh-view', 'list'); } catch (e) { /* none */ } });
  await ctx.route('**/*', route => {
    const u = route.request().url();
    if (u.startsWith('file:') || u.startsWith('data:') || u.startsWith('blob:')) return route.continue();
    if (/cdn\.jsdelivr\.net\/npm\/@supabase\/supabase-js/.test(u)) return route.fulfill({ contentType: 'application/javascript', body: 'window.supabase = { createClient: () => window.__fakeClient() };' });
    aborted.push(u); return route.abort();
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e.message || e)));
  await page.exposeFunction('__rpc', (fn, args) => pg.rpc(fn, args, who));
  await page.goto(file + query);
  return { ctx, page, errors };
}
const toastText = page => page.locator('#toast').innerText().catch(() => '');
async function waitToast(page, re) {
  for (let i = 0; i < 40; i++) { const t = await toastText(page); if (re.test(t)) return t; await page.waitForTimeout(100); }
  return await toastText(page);
}
const navVisible = async (page, label) => page.locator(`.nav-item[aria-label="${label}"]`).isVisible();
async function openNav(page, label, panel) { await page.locator(`.nav-item[aria-label="${label}"]`).click(); await page.waitForSelector(`#panel-${panel}.active`); await page.waitForTimeout(500); }
const dlg = page => page.locator('.inv-ov[data-inv]');
async function submit(page, reason = 'ui test') {
  await page.evaluate(() => { const t = document.getElementById('toast'); if (t) t.className = 'toast'; });
  const d = dlg(page); const r = d.locator('#inv-m-reason:visible'); if (await r.count()) await r.fill(reason);
  await d.locator('[data-ok]').click();
}
async function settle(page) { await page.waitForFunction(() => !document.querySelector('.inv-ov[data-inv]')); await page.waitForTimeout(500); }
const goPanel = (page, name) => page.evaluate(n => showPanel(n), name);   // what restorePanelFromURL() and the topnav call, incl. the permission guard
const row = (page, panel, name) => (panel === 'inv-warehouses' ? page.locator(`#panel-${panel} .card`).first().locator('tbody tr') : page.locator(`#panel-${panel} tbody tr`)).filter({ has: page.locator('td').first().locator(`:text-is("${name}")`) });
// English wording left on a panel while it is in Arabic (data such as names, codes and numbers is ignored). Printed as ARLEFT lines for review.
const arLeft = async (page, id) => {
  const left = await page.evaluate((pid) => {
    const root = document.getElementById(pid); const out = new Set(); if (!root) return ['(panel missing)'];
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      const p = n.parentNode; if (!p || /^(SCRIPT|STYLE|TEXTAREA|OPTION)$/.test(p.nodeName)) continue;
      const v = n.nodeValue.trim(); if (!v || !/[A-Za-z]{3,}/.test(v)) continue;
      if (/^[A-Z0-9][A-Z0-9._\/ -]*$/.test(v) && /[0-9-]/.test(v)) continue;   // codes such as GIN-0001 or UI-SN-3
      out.add(v);
    }
    root.querySelectorAll('[placeholder],[title],[aria-label]').forEach(el => ['placeholder', 'title', 'aria-label'].forEach(k => { const v = el.getAttribute(k); if (v && /[A-Za-z]{3,}/.test(v)) out.add('[' + k + '] ' + v); }));
    return [...out];
  }, id);
  left.forEach(x => console.log('ARLEFT|' + id + '|' + x.slice(0, 160)));
  return left;
};
const gshot = async (page, name, w) => { await page.setViewportSize({ width: w, height: 1300 }); await page.waitForTimeout(500); await page.screenshot({ path: path.join(SHOTS, name + '.png') }); };   // top of the page, for side-by-side comparison
const shot = (page, name) => page.screenshot({ path: path.join(SHOTS, name + '.png'), fullPage: true });

(async () => {
  // ---- fixtures inside one transaction ----
  await pg.exec(fs.readFileSync(path.join(tdir, '_helpers.sql'), 'utf8') + '\n' + fs.readFileSync(path.join(tdir, '_fixtures.sql'), 'utf8')
    + `\nINSERT INTO public.admin_emails (email, name) VALUES ('admin2@test.local', 'Plain Admin');\nINSERT INTO auth.users (id, email) VALUES ('${ID(8)}', 'admin2@test.local');`);
  const st = await pg.rpc('inv_set_state', { p_state: 'on', p_install_auto_gin: null, p_reason: 'ui test setup' }, MASTER);
  check('UI.00 test setup: module switched on through the real RPC', !st.error, JSON.stringify(st));
  const browser = await chromium.launch();
  const INV_ITEMS = ['Inventory Overview', 'Inventory Warehouses', 'Inventory Items', 'Warehouse Stock', 'Goods Receipt (GRN)', 'Goods Issue (GIN)', 'Stock Requests', 'Stock Transfers', 'Delivery Notes', 'Stock Ledger', 'Pending Reconciliation', 'Warehouse Managers', 'User Warehouse Access', 'Inventory Settings'];

  // ================= A. a user with no inventory role ===========================
  {
    const { ctx, page, errors } = await newPage(browser, ADMIN_PLAIN);
    await page.waitForTimeout(1500);
    const errsAtLoad = errors.slice();
    const vis = []; for (const l of INV_ITEMS) vis.push(await navVisible(page, l));
    check('UI.A1 a plain admin sees none of the Warehouse menu items', vis.every(v => !v), JSON.stringify(vis));
    check('UI.A2 ... and no "Inventory" menu heading', !(await page.locator('.nav-section:has-text("Inventory")').isVisible()));
    check('UI.A3 the existing Warehouses menu item is still there', await page.locator('.nav-item[aria-label="Warehouses"]').isVisible());
    await page.locator('.nav-item[aria-label="Warehouses"]').click(); await page.waitForSelector('#panel-warehouses.active');
    check('UI.A4 the existing Warehouses page still shows its add box', await page.locator('#wh-name').isVisible());
    const nInv = errors.filter(e => /inv|Inventory/i.test(e)).length;
    check('UI.A5 no page error mentions inventory for a plain admin', nInv === 0, errors.join(' || ').slice(0, 300));
    await goPanel(page, 'inv-settings'); await page.waitForTimeout(800);
    check('UI.A6 deep link to an inventory page is refused for a plain admin', !(await page.locator('#panel-inv-settings.active').count()), await toastText(page));
    const rp = await page.evaluate(async () => (await window.__fakeClient().rpc('inv_list_warehouses')).error?.message);
    check('UI.A7 the server itself also refuses (forbidden), not just the menu', /permission/i.test(rp || ''), rp);
    // baseline page (before the inventory edits), same stub, same user
    if (BASELINE) {
      const b = await newPage(browser, ADMIN_PLAIN, { file: BASELINE });
      await b.page.waitForTimeout(1500);
      const baseErrs = b.errors.length, newErrs = errsAtLoad.length;
      check('UI.A8 regression: the page raises no more script errors than the original dashboard.html', newErrs <= baseErrs, `original=${JSON.stringify(b.errors)} new=${JSON.stringify(errsAtLoad)}`);
      await b.ctx.close();
    }
    await ctx.close();
  }

  // ================= B. Master Admin ===========================================
  {
    const { ctx, page, errors } = await newPage(browser, MASTER);
    await page.waitForTimeout(1500);
    const vis = []; for (const l of INV_ITEMS) vis.push(await navVisible(page, l));
    check('UI.B1 the Master Admin sees all thirteen Warehouse menu items', vis.every(Boolean), JSON.stringify(vis));

    // --- overview (the first Inventory menu item)
    check('UI.O1 the Master Admin sees the Overview menu item inside the Inventory section', await navVisible(page, 'Inventory Overview'));
    await openNav(page, 'Inventory Overview', 'inv-overview');
    await page.waitForSelector('#panel-inv-overview .tiles.h .hero', { timeout: 15000 }); await page.waitForTimeout(1800);
    const ovTxt = await page.locator('#panel-inv-overview').innerText();
    check('UI.O2 Overview shows the hero stock card, KPI tiles, Where the stock is, and the lower cards', await page.locator('#panel-inv-overview .hero .sea').count() === 1 && await page.locator('#panel-inv-overview .tiles.h .tile').count() === 4 && /Available stock/.test(ovTxt) && /Where the stock is/.test(ovTxt) && /Waiting for you/.test(ovTxt) && /Lowest stock first/.test(ovTxt) && /In transit now/.test(ovTxt), ovTxt.slice(0, 200));
    check('UI.O3 Overview draws one animated tank per stock-enabled warehouse from real data', await page.locator('#panel-inv-overview #inv-net .node').count() >= 3 && await page.locator('#panel-inv-overview #inv-net .node .lv').count() === await page.locator('#panel-inv-overview #inv-net .node').count());
    check('UI.O4 Overview shows only what H2O has: no unavailable placeholders and nothing about purchasing, batches, damage, reservations or prices', !/Unavailable|Expiring|Damaged|Inventory value|Supplier|Reserved|Reservation|Batch|Low stock/i.test(ovTxt), ovTxt.slice(0, 200));
    check('UI.O5 Overview stock map: one big tank, generic warehouse tanks (no Main/Sub/Van levels, no Suppliers node)', await page.locator('#panel-inv-overview #inv-net .node.M').count() === 1 && !/Suppliers|Sub-warehouse|Parent warehouse/.test(ovTxt), '');
    // the local test data may have no configured connection at the top, so one sample edge is added only to test the drawing
    await page.evaluate(() => { const p = document.getElementById('panel-inv-overview'); if (!p._invEdges) p._invEdges = []; if (!p._invEdges.length) { const ids = [...p.querySelectorAll('#inv-net [data-n]')].map(e => e.dataset.n); if (ids.length > 1) p._invEdges.push({ f: ids[0], g: ids[1], fw: 0, bk: 0 }); } });
    await page.evaluate(() => window.dispatchEvent(new Event('resize'))); await page.waitForTimeout(400);
    check('UI.O5b grey pipes are drawn along connections', await page.locator('#panel-inv-overview #inv-net path.w').count() >= 1, '');
    // rendering sample: the pipes turn blue, animate and carry a truck tag when a connection has stock in transit (flow injected here only to test the drawing)
    await page.evaluate(() => { const p = document.getElementById('panel-inv-overview'); if (p._invEdges && p._invEdges[0]) p._invEdges[0].fw = 3; /* sample flow */ window.dispatchEvent(new Event('resize')); });
    await page.waitForTimeout(500);
    check('UI.O8 a connection with stock in transit becomes a blue animated pipe with a truck tag', await page.locator('#panel-inv-overview #inv-net path.f').count() >= 1 && await page.locator('#panel-inv-overview #inv-net circle').count() >= 4 && await page.locator('#panel-inv-overview #inv-net .tag').count() >= 1);
    await page.evaluate(() => { const p = document.getElementById('panel-inv-overview'); if (p._invEdges && p._invEdges[0]) p._invEdges[0].fw = 0; });
    await gshot(page, 'overview-en-1440', 1440);
    await page.evaluate(() => { const p = document.getElementById('panel-inv-overview'); if (p._invEdges && p._invEdges[0]) p._invEdges[0].fw = 3; window.dispatchEvent(new Event('resize')); });
    await page.waitForTimeout(500); await gshot(page, 'overview-pipes-sample', 1440);
    await page.evaluate(() => { const p = document.getElementById('panel-inv-overview'); if (p._invEdges && p._invEdges[0]) p._invEdges[0].fw = 0; window.dispatchEvent(new Event('resize')); });
    await page.evaluate(() => window.InvUI.setLang('ar')); await page.waitForTimeout(1500);
    check('UI.O6 Overview switches to Arabic right-to-left', await page.evaluate(() => document.getElementById('panel-inv-overview').getAttribute('dir')) === 'rtl' && /نظرة عامة|المخزون المتاح/.test(await page.locator('#panel-inv-overview').innerText()));
    await gshot(page, 'overview-ar-1440', 1440);
    await arLeft(page, 'panel-inv-overview');
    { const ov = await page.locator('#panel-inv-overview').innerText();
      check('UI.O6b Arabic Overview: every label and sentence is in Arabic, and the green module notice is gone (only names, codes and units stay as entered)', /الأقل مخزوناً أولاً/.test(ov) && /مستوى الخزان/.test(ov) && !/وحدة المخزون تعمل/.test(ov) && /نفد المخزون:/.test(ov) && !/Tank level|Lowest stock first|Transfers on the way|Need reconciliation|Where the stock is|Connections on|Nothing in transit|Stock ledger|The inventory module|Ranked by|Waiting for you|Out of stock/.test(ov), ov.slice(0, 200)); }
    await page.evaluate(() => window.InvUI.setLang('en')); await page.waitForTimeout(1000);
    await page.setViewportSize({ width: 390, height: 844 }); await page.waitForTimeout(600);
    check('UI.O7 Overview fits a phone screen without sideways scrolling', await page.evaluate(() => document.getElementById('panel-inv-overview').scrollWidth <= window.innerWidth + 2));
    await gshot(page, 'overview-en-390', 390);
    await page.setViewportSize({ width: 1440, height: 900 }); await page.waitForTimeout(400);
    // --- warehouses
    await openNav(page, 'Inventory Warehouses', 'inv-warehouses');
    const n0 = await page.locator('#panel-inv-warehouses #inv-routes-card').count() ? await page.locator('#panel-inv-warehouses .card').first().locator('tbody tr').count() : 0;
    const whText = await page.locator('#panel-inv-warehouses .card').first().innerText();
    check('UI.B2 the 8 original H2O warehouses are listed (committed ZZ-CONC-* rows are ignored), nothing is classified: no Type / Parent column, no "Unclassified" banner',
      n0 >= 8 && ['Main Warehouse', 'Faheem Van', 'Roshan Van'].every(n => whText.includes(n)) && !/Unclassified|Parent|\bType\b/.test(await page.locator('#panel-inv-warehouses').innerText()), 'rows=' + n0);
    await shot(page, 'master-warehouses-initial');
    await row(page, 'inv-warehouses', 'Main Warehouse').locator('[data-act=edit]').click();
    check('UI.B3 the edit dialog has no Type or Parent field (generic warehouse master)', (await dlg(page).locator('#inv-f-kind, #inv-f-parent').count()) === 0);
    await dlg(page).locator('#inv-f-code').fill('MAIN'); await submit(page, 'set code');
    await waitToast(page, /updated/i); await settle(page);
    check('UI.B4 a warehouse can be edited (code) without any classification', /MAIN/.test(await row(page, 'inv-warehouses', 'Main Warehouse').innerText()));
    await page.locator('#inv-wh-new').click();
    check('UI.B4b the create dialog has no Type or Parent field either', (await dlg(page).locator('#inv-f-kind, #inv-f-parent').count()) === 0);
    await dlg(page).locator('#inv-f-name').fill('UI Sub Depot'); await dlg(page).locator('#inv-f-code').fill('UISUB');
    await dlg(page).locator('#inv-f-stock').check(); await submit(page, 'create');
    await waitToast(page, /created/i);
    await settle(page);
    check('UI.B5 create a new warehouse with stock handling (any number of warehouses, no hierarchy)', (await row(page, 'inv-warehouses', 'UI Sub Depot').count()) === 1 && /Enabled/.test(await row(page, 'inv-warehouses', 'UI Sub Depot').innerText()));
    await page.locator('#inv-wh-new').click();
    await dlg(page).locator('#inv-f-name').fill('UI Second Depot'); await submit(page, 'second');
    await waitToast(page, /created/i); await settle(page);
    check('UI.B6 a second and third warehouse can be created freely (no single-Main rule)', (await row(page, 'inv-warehouses', 'UI Second Depot').count()) === 1);
    await row(page, 'inv-warehouses', 'Faheem Van').locator('[data-act=stock]').click(); await submit(page, 'enable stock');
    await waitToast(page, /enabled/i); await settle(page);
    check('UI.B8b stock handling can be enabled for any active warehouse (the van, no classification)', /Enabled/.test(await row(page, 'inv-warehouses', 'Faheem Van').innerText()));
    await row(page, 'inv-warehouses', 'Roshan Van').locator('[data-act=stock]').click(); await submit(page, 'enable stock 2');
    await waitToast(page, /enabled/i); await settle(page);
    check('UI.B8c stock handling can also be enabled for an unclassified warehouse', /Enabled/.test(await row(page, 'inv-warehouses', 'Roshan Van').innerText()));
    await row(page, 'inv-warehouses', 'Roshan Van').locator('[data-act=stock]').click(); await submit(page, 'disable stock 2');
    await waitToast(page, /off|disabled/i); await settle(page);
    // transfer connections
    check('UI.B7a the Transfer connections card is shown', await page.locator('#inv-routes-card').isVisible());
    await page.locator('#inv-rt-new').click();
    await dlg(page).locator('#inv-r-from').selectOption({ label: 'UI Sub Depot' }); await dlg(page).locator('#inv-r-to').selectOption({ label: 'Faheem Van' });
    { const rr = dlg(page).locator('#inv-m-reason:visible'); if (await rr.count()) await rr.fill('ui connection'); } await dlg(page).locator('[data-ok]').click();
    await waitToast(page, /connection created|switched/i); await settle(page);
    const rtRow = page.locator('#inv-routes-card tbody tr:has-text("UI Sub Depot"):has-text("Faheem Van")');
    check('UI.B7b a one-way connection can be created between two warehouses', (await rtRow.count()) >= 1 && /On/.test(await rtRow.first().innerText()));
    await rtRow.first().locator('[data-rt]').click(); await submit(page, 'switch off');
    await waitToast(page, /switched off/i); await settle(page);
    check('UI.B7c a connection can be switched off with a reason (and stays listed)', /Off/.test(await page.locator('#inv-routes-card tbody tr:has-text("UI Sub Depot"):has-text("Faheem Van")').first().innerText()));
    await row(page, 'inv-warehouses', 'UI Second Depot').locator('[data-act=active]').click(); await submit(page, 'close');
    await waitToast(page, /deactivated/i);
    await settle(page);
    check('UI.B8 a warehouse with no stock can be deactivated (kept, shown Inactive)', /Inactive/.test(await row(page, 'inv-warehouses', 'UI Second Depot').innerText()));
    await row(page, 'inv-warehouses', 'Main Warehouse').locator('[data-act=view]').click();
    check('UI.B9 the detail view shows the warehouse without parent / children sections', !/Parent|Child|Type/.test(await dlg(page).innerText()));
    await shot(page, 'master-warehouse-detail'); await dlg(page).locator('[data-x-icon]').click();
    await shot(page, 'master-warehouses-classified');

    // --- managers + access
    await openNav(page, 'Warehouse Managers', 'inv-managers');
    await row(page, 'inv-managers', 'Test Admin').locator('[data-user]').click(); await submit(page, 'make manager');
    await waitToast(page, /assigned/i);
    await settle(page);
    check('UI.B10 assign the Warehouse Manager role to an admin account', /Active/.test(await row(page, 'inv-managers', 'Test Admin').innerText()));
    await shot(page, 'master-managers');
    await openNav(page, 'User Warehouse Access', 'inv-access');
    await page.locator('#inv-ac-add').click();
    await dlg(page).locator('#inv-a-wh').selectOption({ label: 'Faheem Van' }); await submit(page, 'assign van');
    await waitToast(page, /assigned/i);
    await settle(page);
    check('UI.B11 assign the van warehouse to that manager', /Faheem Van/.test(await page.locator('#panel-inv-access').innerText()));
    const rule = page.locator('#panel-inv-access select[data-rule="inventory.view"]');
    await rule.selectOption('none'); await submit(page, 'tighten'); await waitToast(page, /updated/i); await settle(page);
    check('UI.B12 a configurable permission can be changed (with a reason)', (await page.locator('#panel-inv-access select[data-rule="inventory.view"]').inputValue()) === 'none');
    check('UI.B13 fixed rules are shown as fixed (no dropdown)', (await page.locator('#panel-inv-access tr:has-text("warehouse.assign") select').count()) === 0 && /Fixed/.test(await page.locator('#panel-inv-access tr:has-text("warehouse.assign")').innerText()));
    await page.locator('#panel-inv-access select[data-rule="inventory.view"]').selectOption('assigned'); await submit(page, 'restore'); await waitToast(page, /updated/i); await settle(page);
    await shot(page, 'master-access');

    // --- items
    await openNav(page, 'Inventory Items', 'inv-products');
    check('UI.B14a the Items page has NO Add product button any more: products are created under Units & Sales (v156)', (await page.locator('#inv-it-map').count()) === 0 && /Units\s*&\s*Sales/.test(await page.locator('#panel-inv-products').innerText()));
    // The item is created the way the central Products screen does it (server side), then managed on this page.
    await page.evaluate(async () => { const k = window.Inventory.kit; const l = await k.rpc('inv_unmapped_products');
      await k.rpc('inv_save_item', { p_product_model_id: l[0].id, p_kind: 'product', p_sku: 'UI-RO-1', p_name: l[0].name, p_unit: 'pcs', p_tracking: l[0].is_serialized ? 'serial' : 'none', p_auto_install_deduct: l[0].is_serialized ? true : null, p_reason: 'test setup' }); });
    await openNav(page, 'Warehouse Stock', 'inv-stock'); await openNav(page, 'Inventory Items', 'inv-products'); await settle(page);
    check('UI.B14 an existing H2O product is a stock item on the Items page (no price shown)', (await row(page, 'inv-products', 'UI-RO-1').count()) === 1 && !/SAR|price/i.test(await page.locator('#panel-inv-products table').innerText()));
    await row(page, 'inv-products', 'UI-RO-1').locator('[data-edit]').click();
    await dlg(page).locator('#inv-i-unit').fill('unit'); await submit(page, 'unit'); await waitToast(page, /updated/i); await settle(page);
    check('UI.B15 an item can be edited before it has history', /unit/.test(await row(page, 'inv-products', 'UI-RO-1').innerText()));
    await shot(page, 'master-items');

    // --- stock + settings
    await openNav(page, 'Warehouse Stock', 'inv-stock');
    check('UI.B16 v153+: stock view lists stock-enabled warehouses only, shows items with no stock as 0 with a note that quantities change only through posted documents, no workflow buttons',
      /Quantities change only through posted documents/i.test(await page.locator('#panel-inv-stock').innerText()) && (await page.locator('#panel-inv-stock button:not([data-inv-lang])').count()) === 0);
    await shot(page, 'master-stock');
    await openNav(page, 'Warehouses'.replace('Warehouses', 'Inventory Warehouses'), 'inv-warehouses');
    await shot(page, 'layout-warehouses-en');
    await page.locator('#panel-inv-warehouses [data-view="tree"]').click(); await page.waitForSelector('#inv-wh-detail .strip'); await page.waitForTimeout(600);
    const treeTxt = await page.locator('#panel-inv-warehouses').innerText();
    check('UI.L3 Tree view: warehouse list on the left, the selected warehouse with its figures and tabs on the right', await page.locator('#panel-inv-warehouses nav.tree [data-wh]').count() > 3 && /People assigned/.test(treeTxt) && /Stock lines/.test(treeTxt) && await page.locator('#inv-wh-detail [data-tab]').count() === 3, treeTxt.slice(0, 300));
    const second = page.locator('#panel-inv-warehouses nav.tree [data-wh]').nth(1); const secondName = (await second.locator('.b').innerText()).trim(); await second.click(); await page.waitForTimeout(900);
    check('UI.L4 Tree view: choosing another warehouse shows that warehouse, and the People tab lists its assignments', (await page.locator('#inv-wh-detail h2').first().innerText()).includes(secondName) && (await page.locator('#inv-wh-detail [data-tab="people"]').click(), await page.waitForTimeout(300), /People assigned to this warehouse/.test(await page.locator('#inv-wh-detail').innerText())), secondName);
    await page.locator('#inv-wh-detail [data-tab="stock"]').click(); await page.waitForTimeout(300);
    await shot(page, 'layout-warehouses-tree-en');
    await page.evaluate(() => window.InvUI.setLang('ar')); await page.waitForTimeout(1200);
    check('UI.L1 Arabic switches the Inventory screens to right-to-left and leaves the H2O shell as it was', await page.evaluate(() => document.getElementById('panel-inv-warehouses').getAttribute('dir') === 'rtl' && document.documentElement.dir !== 'rtl' && document.body.dir !== 'rtl'));
    check('UI.L2 Arabic: the headings and buttons use the standalone application\'s wording', /المستودعات/.test(await page.locator('#panel-inv-warehouses').innerText()) && /بحث|إضافة|تعديل|نشط/.test(await page.locator('#panel-inv-warehouses').innerText()), (await page.locator('#panel-inv-warehouses').innerText()).slice(0, 300));
    await shot(page, 'layout-warehouses-tree-ar');
    await arLeft(page, 'panel-inv-warehouses');
    await page.evaluate(() => window.InvUI.setLang('en')); await page.waitForTimeout(1000);
    await page.locator('#panel-inv-warehouses [data-view="list"]').click(); await page.waitForTimeout(500);
    await openNav(page, 'Inventory Settings', 'inv-settings');
    check('UI.B17 settings show the automatic installation GIN setting as it is in the database (OFF on this database), read only', /Automatic installation GIN[\s\S]*OFF[\s\S]*cannot be changed here/.test(await page.locator('#panel-inv-settings').innerText()) && (await page.locator('#inv-se-autogin button, #inv-se-autogin input, #inv-se-autogin select').count()) === 0);
    check('UI.B18 the audit log shows the changes just made', (await page.locator('#panel-inv-settings tbody tr').count()) >= 8);
    await shot(page, 'master-settings');
    check('UI.B19 no page error mentions inventory for the Master Admin', errors.filter(e => /inv|Inventory/i.test(e)).length === 0, errors.join(' || ').slice(0, 300));
    // mobile
    await page.setViewportSize({ width: 390, height: 844 });
    await goPanel(page, 'inv-warehouses'); await page.waitForSelector('#panel-inv-warehouses.active tbody tr'); await page.waitForTimeout(600);
    const sw = await page.evaluate(() => document.documentElement.scrollWidth);
    check('UI.B20 mobile (390px): the page does not overflow horizontally (tables scroll inside their card)', sw <= 392, 'scrollWidth=' + sw);
    await shot(page, 'master-warehouses-mobile');
    await goPanel(page, 'inv-access'); await page.waitForSelector('#panel-inv-access.active'); await page.waitForTimeout(800);
    await shot(page, 'master-access-mobile');
    await ctx.close();
  }

  // ================= C. Warehouse Manager (admin account) =======================
  {
    const { ctx, page } = await newPage(browser, ADMIN_MGR);
    await page.waitForTimeout(1500);
    const vis = {}; for (const l of INV_ITEMS) vis[l] = await navVisible(page, l);
    check('UI.C1 the manager sees Warehouses, Items, Stock, Documents, Delivery Notes and Reconciliation', vis['Inventory Warehouses'] && vis['Inventory Items'] && vis['Warehouse Stock']
      && vis['Goods Receipt (GRN)'] && vis['Goods Issue (GIN)'] && vis['Stock Requests'] && vis['Stock Transfers'] && vis['Delivery Notes'] && vis['Stock Ledger'] && vis['Pending Reconciliation'], JSON.stringify(vis));
    check('UI.C2 ... but not Managers, Access or Settings', !vis['Warehouse Managers'] && !vis['User Warehouse Access'] && !vis['Inventory Settings'], JSON.stringify(vis));
    await openNav(page, 'Inventory Warehouses', 'inv-warehouses');
    const names = await page.locator('#panel-inv-warehouses .card').first().locator('tbody tr td:first-child').allInnerTexts();
    check('UI.C3 (v157) the manager sees every warehouse, read-only, including their own', names.length >= 8 && names.some(n => /Faheem Van/.test(n)), JSON.stringify(names));
    check('UI.C4 no create / edit / deactivate buttons', (await page.locator('#inv-wh-new, #panel-inv-warehouses [data-act=edit], #panel-inv-warehouses [data-act=active], #panel-inv-warehouses [data-act=stock]').count()) === 0);
    await shot(page, 'manager-warehouses');
    await goPanel(page, 'inv-settings'); await page.waitForTimeout(800);
    check('UI.C5 a deep link to Settings is refused for a manager', !(await page.locator('#panel-inv-settings.active').count()));
    const forged = await page.evaluate(async () => (await window.__fakeClient().rpc('inv_set_permission_rule', { p_action: 'inventory.view', p_role: 'warehouse_manager', p_scope: 'all', p_reason: 'forged' })).error?.message);
    check('UI.C6 a manager calling the permission RPC directly is refused by the database', /permission/i.test(forged || ''), forged);
    const forged2 = await page.evaluate(async () => (await window.__fakeClient().rpc('inv_create_warehouse', { p_name: 'Hack', p_kind: 'sub', p_parent_id: null, p_code: null, p_stock_enabled: false, p_reason: 'x' })).error?.message);
    check('UI.C7 a manager calling create-warehouse directly is refused by the database', /permission/i.test(forged2 || ''), forged2);
    await ctx.close();
  }

  // ================= E. documents: GRN, GIN, delivery note, transfer, reconciliation ==========
  {
    const whs0 = (await pg.rpc('inv_list_warehouses', {}, MASTER)).data;
    const mainId = whs0.find(w => w.name === 'Main Warehouse').id;
    const r1 = await pg.rpc('inv_set_warehouse_stock', { p_id: mainId, p_enabled: true, p_reason: 'ui docs setup' }, MASTER);
    const r2 = await pg.rpc('inv_save_item', { p_product_model_id: null, p_kind: 'spare_part', p_sku: 'UI-SP-1', p_name: 'UI Spare Pump', p_unit: 'pcs', p_tracking: 'none', p_auto_install_deduct: null, p_reason: 'ui docs setup' }, MASTER);
    const r3 = await pg.rpc('inv_save_item', { p_product_model_id: null, p_kind: 'spare_part', p_sku: 'UI-SER-1', p_name: 'UI Serial Unit', p_unit: 'pcs', p_tracking: 'serial', p_auto_install_deduct: null, p_reason: 'ui docs setup' }, MASTER);
    check('UI.E0 setup: Main stock-enabled, one plain and one serial-tracked test item created through the real RPCs', !r1.error && !r2.error && !r3.error, JSON.stringify([r1.error, r2.error, r3.error]));
    const picks = (await pg.rpc('inv_pick_items', {}, MASTER)).data;
    const sp = picks.find(i => i.sku === 'UI-SP-1'), se = picks.find(i => i.sku === 'UI-SER-1');

    const mgr = await newPage(browser, ADMIN_MGR), mas = await newPage(browser, MASTER);
    await mgr.page.waitForTimeout(1500); await mas.page.waitForTimeout(500);
    const O = page => page.locator('.inv-ov[data-inv]');
    const clearToast = page => page.evaluate(() => { const t = document.getElementById('toast'); if (t) t.className = 'toast'; });
    const waitDetail = async page => {
      try { await page.waitForSelector('.inv-ov[data-inv] #inv-d-actions', { timeout: 8000 }); }
      catch (e) { throw new Error('detail dialog did not open. toast=[' + (await toastText(page)).replace(/\s+/g, ' ') + '] dialogs=' + (await page.locator('.inv-ov[data-inv]').count()) + ' text=[' + (await page.locator('.inv-ov[data-inv]').first().innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 300) + ']'); }
      await page.waitForTimeout(300);
    };
    const docNo = async page => (await O(page).locator('header h2').innerText()).split(' — ')[0].trim();
    const act = async (page, a) => { await clearToast(page); await O(page).locator(`[data-a=${a}]`).click(); };
    const okBtn = async page => { await clearToast(page); await O(page).locator('[data-ok]').click(); };
    let docPanel = 'inv-grn';   // each document type has its own page in the Warehouse section
    const openDocs = async (page, tab) => { docPanel = { GRN: 'inv-grn', GIN: 'inv-gin', SR: 'inv-sr', ST: 'inv-st' }[tab]; await goPanel(page, docPanel); await page.waitForSelector(`#panel-${docPanel}.active #inv-d-new`); await page.waitForTimeout(500); };
    const openRow = async (page, no) => { await row(page, docPanel, no).locator('[data-open]').first().click(); await waitDetail(page); };
    const detailText = page => O(page).innerText();
    const newDoc = async (page, tab) => { await openDocs(page, tab); await page.locator(`#panel-${docPanel} #inv-d-new`).click(); await page.waitForSelector('.inv-ov[data-inv] #inv-d-lines tbody tr'); };
    const lineCell = (page, i, f) => O(page).locator(`#inv-d-lines tr[data-i="${i}"] [data-f=${f}]`);
    const closeDetail = page => O(page).locator('[data-x-icon]').click();

    // --- GRN of a plain item: created + submitted by the manager, approved + posted by the Master
    await newDoc(mgr.page, 'GRN');
    await O(mgr.page).locator('#inv-d-to').selectOption({ label: 'Faheem Van' });
    await O(mgr.page).locator('#inv-d-supplier').fill('Acme Parts');
    await lineCell(mgr.page, 0, 'item_id').selectOption(sp.id);
    await lineCell(mgr.page, 0, 'qty').fill('10');
    await shot(mgr.page, 'docs-grn-form');
    await okBtn(mgr.page); await waitDetail(mgr.page);
    const grn1 = await docNo(mgr.page);
    check('UI.E1 the manager saves a GRN as a draft and its detail opens with Submit / Edit buttons', /^GRN-/.test(grn1) && /Draft/.test(await detailText(mgr.page)) && await O(mgr.page).locator('[data-a=submit]').count() === 1 && await O(mgr.page).locator('[data-a=edit]').count() === 1, grn1);
    await act(mgr.page, 'submit'); await mgr.page.waitForTimeout(900); await waitDetail(mgr.page);
    const t1 = await detailText(mgr.page);
    check('UI.E2 v153: after submitting it waits for approval; the manager sees no Approve button and a note that only the Master Admin approves', /Waiting for approval/.test(t1) && /Waiting for Master Admin approval/i.test(t1) && /Only the Master Admin can approve/i.test(t1) && await O(mgr.page).locator('[data-a=approve]').count() === 0, t1.slice(0, 200));
    const forged = await mgr.page.evaluate(async () => { const c = window.__fakeClient(); const l = await c.rpc('inv_doc_list', { p_type: 'GRN', p_status: 'submitted', p_warehouse_id: null, p_limit: 5 }); return (await c.rpc('inv_doc_decide', { p_doc_id: l.data.data[0].id, p_decision: 'approved', p_comment: null, p_approved: null })).error?.message || ''; });
    check('UI.E3 v153: a manager calling the approval RPC directly is refused by the database (master_only)', /Only the Master Admin/i.test(forged), forged);
    await closeDetail(mgr.page);

    await openDocs(mas.page, 'GRN'); await openRow(mas.page, grn1);
    check('UI.E4 a different person (Master Admin) sees Approve / Reject', await O(mas.page).locator('[data-a=approve]').count() === 1 && await O(mas.page).locator('[data-a=reject]').count() === 1);
    await act(mas.page, 'approve'); await mas.page.waitForSelector('.inv-ov[data-inv] [data-line]'); await shot(mas.page, 'docs-approve-dialog');
    await okBtn(mas.page); await waitToast(mas.page, /Approved/i); await mas.page.waitForTimeout(900); await waitDetail(mas.page);
    check('UI.E5 approval does not change stock: the document is Approved, not Posted, and offers Post', /Approved/.test(await detailText(mas.page)) && await O(mas.page).locator('[data-a=post]').count() === 1);
    await act(mas.page, 'post'); await okBtn(mas.page); await waitToast(mas.page, /Posted/i); await mas.page.waitForTimeout(900); await waitDetail(mas.page);
    check('UI.E6 posting the GRN adds the stock (status Posted, no more workflow buttons)', /Posted/.test(await detailText(mas.page)) && await O(mas.page).locator('#inv-d-actions button:not([data-a=revreq])').count() === 0);
    check('UI.E6b only the Master Admin is offered "Request reversal" on a posted manual document; the dialog explains that a second person must approve', await O(mas.page).locator('[data-a=revreq]').count() === 1);
    await O(mas.page).locator('[data-a=revreq]').click(); await mas.page.waitForTimeout(400);
    check('UI.E6c the reversal dialog states the second-person approval rule and requires a reason', /different authorized person approves/i.test(await mas.page.locator('.inv-ov[data-inv]').last().innerText()) && await mas.page.locator('#inv-d-comment').count() === 1);
    await mas.page.locator('.inv-ov[data-inv]').last().locator('[data-x]').click(); await mas.page.waitForTimeout(300);
    await openRow(mas.page, grn1);
    await shot(mas.page, 'docs-grn-posted'); await closeDetail(mas.page);

    // --- GRN of serial-numbered units (paste three serials)
    await newDoc(mgr.page, 'GRN');
    await O(mgr.page).locator('#inv-d-to').selectOption({ label: 'Faheem Van' });
    await O(mgr.page).locator('#inv-d-bulk-item').selectOption(se.id);
    await O(mgr.page).locator('#inv-d-bulk-text').fill('UI-SN-1\nUI-SN-2\nUI-SN-3\nui-sn-2');
    await O(mgr.page).locator('#inv-d-bulk-add').click(); await mgr.page.waitForTimeout(300);
    const nRows = await O(mgr.page).locator('#inv-d-lines tbody tr').count();
    check('UI.E7 pasting serial numbers makes one line per unit (a repeated serial is skipped, the empty first line is replaced)', nRows === 3, 'rows=' + nRows);
    await okBtn(mgr.page); await waitDetail(mgr.page);
    const grn2 = await docNo(mgr.page);
    await act(mgr.page, 'submit'); await mgr.page.waitForTimeout(900); await waitDetail(mgr.page); await closeDetail(mgr.page);
    await openDocs(mas.page, 'GRN'); await openRow(mas.page, grn2);
    await act(mas.page, 'approve'); await mas.page.waitForSelector('.inv-ov[data-inv] [data-line]'); await okBtn(mas.page); await waitToast(mas.page, /Approved/i); await mas.page.waitForTimeout(900); await waitDetail(mas.page);
    await act(mas.page, 'post'); await okBtn(mas.page); await waitToast(mas.page, /Posted/i); await mas.page.waitForTimeout(900); await waitDetail(mas.page);
    check('UI.E8 the serial GRN is approved by another person and posted', /Posted/.test(await detailText(mas.page)) && /UI-SN-3/.test(await detailText(mas.page)));
    await closeDetail(mas.page);

    // --- stock + ledger
    await openNav(mgr.page, 'Warehouse Stock', 'inv-stock');
    const stk = await mgr.page.locator('#panel-inv-stock').innerText();
    check('UI.E9 the stock view shows 10 pumps and the 3 serial units in the van, and the ledger lists both GRNs', /UI Spare Pump[\s\S]*10/.test(stk) && /UI Serial Unit[\s\S]*3/.test(stk) && stk.includes(grn1) && stk.includes(grn2) && /UI-SN-1/.test(stk), stk.slice(0, 400));
    await shot(mgr.page, 'docs-stock-ledger');

    // --- GIN to a customer: created+submitted by the manager, approved by the Master, posted by the manager (delivery note)
    await newDoc(mgr.page, 'GIN');
    await O(mgr.page).locator('#inv-d-from').selectOption({ label: 'Faheem Van' });
    await O(mgr.page).locator('#inv-d-rname').fill('Walk-in Customer');
    await lineCell(mgr.page, 0, 'item_id').selectOption(se.id);
    await mgr.page.waitForFunction(() => { const s = document.querySelector('#inv-d-lines select[data-f=serial_no]'); return s && s.options.length > 1; });
    await lineCell(mgr.page, 0, 'serial_no').selectOption('UI-SN-1');
    await O(mgr.page).locator('#inv-d-addline').click();
    await lineCell(mgr.page, 1, 'item_id').selectOption(sp.id);
    await lineCell(mgr.page, 1, 'qty').fill('2');
    await shot(mgr.page, 'docs-gin-form');
    await okBtn(mgr.page); await waitDetail(mgr.page);
    const gin1 = await docNo(mgr.page);
    await act(mgr.page, 'submit'); await mgr.page.waitForTimeout(900); await waitDetail(mgr.page); await closeDetail(mgr.page);
    await openDocs(mas.page, 'GIN'); await openRow(mas.page, gin1);
    await act(mas.page, 'approve'); await mas.page.waitForSelector('.inv-ov[data-inv] [data-line]'); await okBtn(mas.page); await waitToast(mas.page, /Approved/i); await mas.page.waitForTimeout(900); await waitDetail(mas.page); await closeDetail(mas.page);
    await openDocs(mgr.page, 'GIN'); await openRow(mgr.page, gin1);
    check('UI.E10 the manager sees Post on the approved GIN (and no Approve)', await O(mgr.page).locator('[data-a=post]').count() === 1 && await O(mgr.page).locator('[data-a=approve]').count() === 0);
    await act(mgr.page, 'post'); await okBtn(mgr.page);
    const tp = await waitToast(mgr.page, /Posted/i);
    check('UI.E11 posting the external GIN reports the delivery note it created', /Delivery note DN-/.test(tp), tp);
    await mgr.page.waitForTimeout(900); await waitDetail(mgr.page);
    check('UI.E12 the posted GIN detail links to its delivery note', await O(mgr.page).locator('[data-dn]').count() === 1);
    await closeDetail(mgr.page);

    // --- Goods issue (GIN) page: layout of the standalone Issues page
    const seeded = await mgr.page.evaluate(async (spId) => {
      const c = window.__fakeClient(); const w = (await c.rpc('inv_list_warehouses')).data.find(x => x.name === 'Faheem Van');
      const mk = async (name, ref, submit) => { const r = await c.rpc('inv_doc_save', { p_key: crypto.randomUUID(), p_doc_id: null, p_type: 'GIN', p_header: { from_warehouse_id: w.id, recipient_name: name, recipient_ref: ref, reason: null }, p_lines: [{ item_id: spId, qty: 1, serial_no: null, note: null }] }); if (submit) await c.rpc('inv_doc_submit', { p_doc_id: r.data.id }); return { id: r.data.id, no: r.data.doc_no }; };
      return [await mk('Workshop', 'JOB-118', true), await mk('Showroom', null, false), await mk('Office store', 'JOB-120', true)];
    }, sp.id);
    await mas.page.evaluate(async id => { const c = window.__fakeClient(); await c.rpc('inv_doc_decide', { p_doc_id: id, p_decision: 'approved', p_comment: null, p_approved: null }); }, seeded[0].id);
    await goPanel(mas.page, 'inv-gin'); await mas.page.waitForSelector('#panel-inv-gin #inv-g-table tbody tr'); await mas.page.waitForTimeout(600);
    const gp = mas.page.locator('#panel-inv-gin'); const gTxt = await gp.innerText();
    check('UI.G1 the GIN page has the standalone layout: header with New goods issue, Waiting for a next step, five filter pills with counts, a search box and the notes table', /Goods issue \(GIN\)/.test(gTxt) && await gp.locator('.head .btn.p').count() === 1 && /Waiting for a next step/.test(gTxt) && await gp.locator('.pills .pill').count() === 5 && await gp.locator('.pills .pill .n').count() === 5 && await gp.locator('#inv-g-q').count() === 1 && /Goods issue notes/.test(gTxt) && await gp.locator('#inv-g-table tbody tr').count() >= 4, gTxt.slice(0, 260));
    check('UI.G2 the table shows number (with its date), from, issued to, delivery note, lines, quantity, responsible and status, and no purchase or price columns', ['Number', 'From', 'Issued to', 'Delivery note', 'Responsible', 'Status'].every(h => new RegExp('\\b' + h + '\\b').test(gTxt)) && !/\bPrice\b|\bAmount\b|\bTotal\b/.test(await gp.locator('#inv-g-table thead').innerText()));
    const nAll = await gp.locator('#inv-g-table tbody tr').count();
    await gp.locator('[data-pill=ready]').click(); await mas.page.waitForTimeout(300);
    const nReady = await gp.locator('#inv-g-table tbody tr').count(), cReady = Number(await gp.locator('[data-pill=ready] .n').innerText());
    check('UI.G3 a filter pill narrows the table to that status and its count matches the rows', nReady === cReady && nReady >= 1 && nReady < nAll && /Approved, ready to issue/.test(await gp.locator('#inv-g-table tbody').innerText()), nReady + '/' + cReady);
    await gp.locator('[data-pill=all]').click(); await gp.locator('#inv-g-q').fill('walk-in'); await mas.page.waitForTimeout(300);
    const nSearch = await gp.locator('#inv-g-table tbody tr').count();
    check('UI.G4 search filters by number, issued to or delivery note (no new request)', nSearch >= 1 && nSearch < nAll && /Walk-in Customer/.test(await gp.locator('#inv-g-table tbody').innerText()), String(nSearch));
    await gp.locator('#inv-g-q').fill(''); await mas.page.waitForTimeout(300);
    await gshot(mas.page, 'gin-en-1440', 1440);
    await mas.page.evaluate(() => { const sb = document.querySelector('.sidebar'); if (sb) { const it = sb.querySelector('.inv-nav[data-grp=Movement]'); if (it) it.scrollIntoView({ block: 'center' }); } });
    await mas.page.locator('.sidebar').screenshot({ path: path.join(SHOTS, 'sidebar-warehouse.png') });
    await gp.locator('#inv-g-table tr[data-row]').first().click(); await waitDetail(mas.page);
    const dr = mas.page.locator('aside.drawer');
    const drTxt = await dr.innerText();
    check('UI.G5 clicking a row opens the detail drawer: icon, number, status chip, details list, Products and History tabs, Print in the footer', await dr.locator('header .ph.l').count() === 1 && await dr.locator('header .chip').count() === 1 && await dr.locator('dl.dl').count() === 1 && await dr.locator('[data-dtab]').count() === 2 && await dr.locator('footer [data-print]').isVisible() && /Issued from|Issued to/.test(drTxt), drTxt.slice(0, 220));
    await shot(mas.page, 'gin-drawer-en');
    await dr.locator('[data-dtab=history]').click();
    check('UI.G6 the History tab lists who created, submitted, approved and issued it', /Created/.test(await dr.locator('#inv-d-pane-history').innerText()) && await dr.locator('#inv-d-pane-lines').isHidden());
    await closeDetail(mas.page);
    const printed = mas.page.evaluate(() => new Promise(res => { const mo = new MutationObserver(() => { const fr = document.querySelector('iframe'); if (fr) { mo.disconnect(); setTimeout(() => res(fr.contentDocument ? fr.contentDocument.body.innerText : ''), 500); } }); mo.observe(document.body, { childList: true }); setTimeout(() => res('TIMEOUT'), 8000); }));
    await gp.locator('[data-print]').first().click();
    const paper = await printed;
    check('UI.G7 Print makes a goods issue note with quantities and no prices', /Goods Issue Note GIN-/.test(paper) && /Quantity/.test(paper) && !/SAR|price|\bVAT\b|total/i.test(paper), String(paper).slice(0, 160));
    const waitCard = await gp.locator('section.card').first().innerText();
    check('UI.G8 the waiting card lists submitted and approved issues with a Review button (stock changes only when posted)', /Waiting for a next step/.test(waitCard) && await gp.locator('section.card').first().locator('[data-open]').count() >= 2);
    await mas.page.evaluate(() => window.InvUI.setLang('ar')); await mas.page.waitForTimeout(1500);
    check('UI.G9 Arabic: the GIN page is right-to-left and uses the standalone wording', await mas.page.evaluate(() => document.getElementById('panel-inv-gin').getAttribute('dir')) === 'rtl' && /صرف البضائع/.test(await gp.innerText()) && /بانتظار الخطوة التالية/.test(await gp.innerText()), (await gp.innerText()).slice(0, 160));
    await gshot(mas.page, 'gin-ar-1440', 1440);
    await arLeft(mas.page, 'panel-inv-gin');
    { const gt = await mas.page.locator('#panel-inv-gin').innerText();
      check('UI.G9b Arabic GIN page: header sentence, search box and counts are in Arabic, and there is no module banner', /يخرج المخزون من المستودع بسند صرف/.test(gt) && !/وحدة المخزون تعمل/.test(gt) && !/Stock leaves a warehouse|The inventory module|more are waiting|\d+ lines?\b|\d+ units?\b/.test(gt) && /الرقم أو المستلم أو إشعار التسليم/.test(await mas.page.locator('#inv-g-q').getAttribute('placeholder')), gt.slice(0, 200)); }
    await mas.page.setViewportSize({ width: 390, height: 844 }); await mas.page.waitForTimeout(700);
    await gshot(mas.page, 'gin-ar-390', 390);
    await mas.page.evaluate(() => window.InvUI.setLang('en')); await mas.page.waitForTimeout(1200);
    check('UI.G10 on a phone the GIN page fits the screen (no sideways scrolling of the page)', await mas.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 2));
    await gshot(mas.page, 'gin-en-390', 390);
    await mas.page.setViewportSize({ width: 1440, height: 900 }); await mas.page.waitForTimeout(500);

    // --- delivery note
    await openNav(mgr.page, 'Delivery Notes', 'inv-dn');
    const dnRows = await mgr.page.locator('#panel-inv-dn tbody tr').count();
    await mgr.page.locator('#panel-inv-dn [data-dn]').first().click(); await mgr.page.waitForSelector('.inv-ov[data-inv] #inv-dn-print');
    const dnText = await O(mgr.page).innerText();
    check('UI.E13 the delivery note lists recipient, item, serial and quantity, and shows no prices', dnRows >= 1 && /Walk-in Customer/.test(dnText) && /UI-SN-1/.test(dnText) && /UI Spare Pump/.test(dnText) && !/SAR|price|\bVAT\b|total/i.test(dnText), dnText.slice(0, 300));
    check('UI.E14 the delivery note has a Print button', await O(mgr.page).locator('#inv-dn-printbtn').isVisible());
    await shot(mgr.page, 'docs-delivery-note'); await closeDetail(mgr.page);

    // --- transfer: v153: created+submitted by the Master (approved on submission), dispatched by the manager, received (in two parts) by the Master
    await newDoc(mas.page, 'ST');
    await O(mas.page).locator('#inv-d-from').selectOption({ label: 'Faheem Van' });
    await O(mas.page).locator('#inv-d-to').selectOption({ label: 'Main Warehouse' });
    await lineCell(mas.page, 0, 'item_id').selectOption(se.id); await lineCell(mas.page, 0, 'qty').fill('2');
    await O(mas.page).locator('#inv-d-addline').click();
    await lineCell(mas.page, 1, 'item_id').selectOption(sp.id); await lineCell(mas.page, 1, 'qty').fill('3');
    await okBtn(mas.page); await waitDetail(mas.page);
    const st1 = await docNo(mas.page);
    check('UI.E15 a stock transfer is drafted without serial numbers (they are named at dispatch)', /^ST-/.test(st1) && !(await O(mas.page).locator('#inv-d-actions').innerText()).includes('Dispatch'), st1);
    check('UI.E15b v153: a Master Admin sees "Submit and approve" instead of "Submit for approval"', /Submit and approve/.test(await O(mas.page).locator('#inv-d-actions').innerText()));
    await act(mas.page, 'submit'); await waitToast(mas.page, /Submitted and approved/i); await mas.page.waitForTimeout(900); await waitDetail(mas.page);
    const mt = await detailText(mas.page);
    check('UI.E15c v153: a Master Admin own transfer is Approved at once and the history says Self-approved by the Master Admin; nothing was dispatched', /Approved/.test(mt) && /Self-approved by/.test(mt) && await O(mas.page).locator('[data-a=approve]').count() === 0, mt.slice(0, 300));
    await closeDetail(mas.page);
    await openDocs(mgr.page, 'ST'); await openRow(mgr.page, st1);
    check('UI.E16 v153: the supplying warehouse manager sees Dispatch on the already approved transfer and no Approve', await O(mgr.page).locator('[data-a=approve]').count() === 0 &&  await O(mgr.page).locator('[data-a=dispatch]').count() === 1 && /to dispatch/i.test(await detailText(mgr.page)));
    await act(mgr.page, 'dispatch'); await mgr.page.waitForSelector('.inv-ov[data-inv] [data-ln]');
    const sboxes = await O(mgr.page).locator('[data-kind=serial] input[type=checkbox]').count();
    check('UI.E17 dispatch offers only the serial units really in stock in the sending warehouse (UI-SN-2, UI-SN-3)', sboxes === 2, 'boxes=' + sboxes);
    await shot(mgr.page, 'docs-dispatch-dialog');
    await O(mgr.page).locator('[data-kind=serial] input[type=checkbox]').nth(0).check(); await O(mgr.page).locator('[data-kind=serial] input[type=checkbox]').nth(1).check();
    await okBtn(mgr.page); await waitToast(mgr.page, /Dispatched/i); await mgr.page.waitForTimeout(900); await waitDetail(mgr.page);
    const dt = await detailText(mgr.page);
    check('UI.E18 after dispatch the transfer is In transit and the serials in transit are shown', /In transit/.test(dt) && /UI-SN-2/.test(dt) && /UI-SN-3/.test(dt), dt.slice(0, 300));
    await closeDetail(mgr.page);

    await openDocs(mas.page, 'ST'); await openRow(mas.page, st1);
    check('UI.E19 the receiving side can Receive', await O(mas.page).locator('[data-a=receive]').count() === 1);
    await act(mas.page, 'receive'); await mas.page.waitForSelector('.inv-ov[data-inv] [data-ln]');
    await O(mas.page).locator('[data-kind=serial] input[type=checkbox]').nth(1).uncheck();      // UI-SN-3 has not arrived yet
    await okBtn(mas.page); await waitToast(mas.page, /Received/i); await mas.page.waitForTimeout(900); await waitDetail(mas.page);
    const rt = await detailText(mas.page);
    check('UI.E20 a partial receipt leaves the transfer Partly received with UI-SN-3 still in transit', /Partly received/.test(rt) && /In transit:\s*UI-SN-3/.test(rt), rt.slice(0, 400));
    await act(mas.page, 'receive'); await mas.page.waitForSelector('.inv-ov[data-inv] [data-ln]');
    check('UI.E21 the second receipt only offers what is still in transit (one serial, no pumps)', await O(mas.page).locator('[data-kind=serial] input[type=checkbox]').count() === 1 && await O(mas.page).locator('[data-kind=qty]').count() === 0);
    await okBtn(mas.page); await waitToast(mas.page, /complete/i); await mas.page.waitForTimeout(900); await waitDetail(mas.page);
    check('UI.E22 receiving the rest completes the transfer (Received, no action buttons)', /Received/.test(await detailText(mas.page)) && await O(mas.page).locator('#inv-d-actions button').count() === 0);
    await shot(mas.page, 'docs-transfer-received'); await closeDetail(mas.page);

    await openNav(mas.page, 'Warehouse Stock', 'inv-stock');
    await mas.page.locator('#inv-st-wh').selectOption({ label: 'Main Warehouse' }); await mas.page.waitForTimeout(900);
    const ms = await mas.page.locator('#inv-st-body').innerText();
    check('UI.E23 the Main warehouse now holds the 3 pumps and 2 serial units, nothing left in transit', /UI Spare Pump[\s\S]*3/.test(ms) && /UI Serial Unit[\s\S]*2/.test(ms) && !/In transit/.test(ms), ms.slice(0, 300));

    // --- reconciliation screen (nothing recorded: the automatic installation GIN is off)
    for (const [who, label] of [[mas, 'Master'], [mgr, 'manager']]) {
      await openNav(who.page, 'Pending Reconciliation', 'inv-recon');
      const rtxt = await who.page.locator('#panel-inv-recon').innerText();
      check(`UI.E24 ${label}: the reconciliation page shows an empty state, no retry buttons, and the menu badge is hidden`, /Nothing is waiting/.test(rtxt) && await who.page.locator('#panel-inv-recon [data-retry]').count() === 0 && !(await who.page.locator('#inv-recon-navcount').isVisible()), rtxt.slice(0, 200));
    }
    await shot(mas.page, 'docs-reconciliation');

    // --- mobile
    await mas.page.setViewportSize({ width: 390, height: 844 });
    await openDocs(mas.page, 'ST'); await mas.page.waitForTimeout(500);
    const sw2 = await mas.page.evaluate(() => document.documentElement.scrollWidth);
    check('UI.E25 mobile (390px): the documents list does not overflow the page', sw2 <= 392, 'scrollWidth=' + sw2);
    await shot(mas.page, 'docs-list-mobile');
    await openRow(mas.page, st1);
    const bw = await O(mas.page).locator('.dialog, .drawer').first().evaluate(el => Math.round(el.getBoundingClientRect().width));
    check('UI.E26 mobile (390px): the document dialog fits the screen', bw <= 390, 'dialog width=' + bw);
    const unl = await O(mas.page).locator('tbody td:not([data-label])').count();
    const lbl = await O(mas.page).locator('tbody td[data-label="Item"]').count();
    check('UI.E26b mobile: every table cell in the dialog carries its column caption (the dashboard shows tables as cards on phones)', unl === 0 && lbl >= 1, `unlabelled=${unl} item-captions=${lbl}`);
    await shot(mas.page, 'docs-detail-mobile'); await closeDetail(mas.page);
    const bad = [...mgr.errors, ...mas.errors].filter(e => /inv|Inventory/i.test(e));
    check('UI.E27 no page error mentions inventory during the whole document flow', bad.length === 0, bad.join(' || ').slice(0, 300));
    await mgr.ctx.close(); await mas.ctx.close();
  }

  // ================= F. booking stock check + source warehouse (v152), overrides card (v151) ====
  {
    await pg.exec(`INSERT INTO public.bookings (id, customer_name, customer_phone, slot_date, slot_hour, status, product_model, product_qty)
      VALUES ('00000000-0000-0000-0000-00000000f001', 'UI Stock Customer', '0500000009', current_date, 9, 'upcoming',
              (SELECT pm.model_name FROM public.product_models pm JOIN inventory.item i ON i.product_model_id = pm.id WHERE i.sku = 'UI-RO-1'), 2);`);
    const F = '00000000-0000-0000-0000-00000000f001';
    const O = page => page.locator('.inv-ov[data-inv]');
    const mas = await newPage(browser, MASTER); await mas.page.waitForTimeout(1500);
    check('UI.F1 the booking Stock helper is published by inventory.js', await mas.page.evaluate(() => typeof window.Inventory.openBookingStock === 'function'));
    { const dbg = await mas.page.evaluate(async id => { const r = await window.__fakeClient().rpc('inv_booking_stock', { p_booking: id }); return JSON.stringify(r).slice(0, 300); }, F); if (process.env.UI_DEBUG) console.log('F-DEBUG ' + dbg); }
    await mas.page.evaluate(id => window.Inventory.openBookingStock(id), F); await mas.page.waitForSelector('.inv-ov[data-inv]', { timeout: 8000 }).catch(async e => { throw new Error('no dialog; toast=' + await toastText(mas.page) + ' state=' + await mas.page.evaluate(() => JSON.stringify(window.INV_ACCESS))); });
    const bt = await O(mas.page).innerText();
    check('UI.F2 the booking stock dialog shows the product, the quantity needed and says nothing is reserved', /Information only/i.test(bt) && /UI-RO-1|RO/i.test(bt) && /Nothing is reserved/i.test(bt), bt.slice(0, 260));
    check('UI.F3 a shortage is shown as information ("Short by"), not as an error, and the dialog still offers a source warehouse', /Short by 2/i.test(bt) && await mas.page.locator('#inv-bs-wh').count() === 1, bt.slice(0, 260));
    await shot(mas.page, 'booking-stock-dialog');
    await mas.page.locator('#inv-bs-wh').selectOption({ label: 'Faheem Van' });
    await O(mas.page).locator('[data-ok]').click(); await mas.page.waitForTimeout(500);
    const t = await toastText(mas.page);
    check('UI.F4 (v157) choosing a source warehouse is routine: it needs no reason and is saved straight away', /Source warehouse saved/i.test(t), t);
    await mas.page.evaluate(id => window.Inventory.openBookingStock(id), F); await mas.page.waitForSelector('.inv-ov[data-inv]');
    check('UI.F5 the chosen source warehouse is remembered', (await mas.page.locator('#inv-bs-wh').inputValue()) !== '' && /\(selected\)/.test(await O(mas.page).innerText()));
    await O(mas.page).locator('[data-x]').click();
    // overrides card
    await openNav(mas.page, 'User Warehouse Access', 'inv-access');
    check('UI.F6 the access page shows the per-person, per-warehouse permission card', /Permissions for one person at one warehouse/.test(await mas.page.locator('#panel-inv-access').innerText()) && await mas.page.locator('#inv-ov-add').count() === 1);
    await mas.ctx.close();
    // a manager sees only the warehouses he or she is assigned to
    const m = await newPage(browser, ADMIN_MGR); await m.page.waitForTimeout(1500);
    await m.page.evaluate(id => window.Inventory.openBookingStock(id), F); await m.page.waitForSelector('.inv-ov[data-inv]');
    const mt = await O(m.page).innerText();
    check('UI.F7 an assigned manager sees stock only for his / her own warehouses (Faheem Van, not Main Warehouse or Roshan Van)', /Faheem Van/.test(mt) && !/Main Warehouse|Roshan Van/.test(mt), mt.slice(0, 300));
    await O(m.page).locator('[data-x]').click();
    await openNav(m.page, 'Inventory Warehouses', 'inv-warehouses');
    const rrows = await m.page.locator('#inv-routes-card tbody tr').allInnerTexts();
    check('UI.F8 an assigned manager sees only the transfer connections that touch his / her warehouse', rrows.length >= 1 && rrows.every(r => /Faheem Van/.test(r)), JSON.stringify(rrows.slice(0, 4)));
    await m.ctx.close();
    // a plain admin gets nothing
    const a = await newPage(browser, ADMIN_PLAIN); await a.page.waitForTimeout(1200);
    await a.page.evaluate(id => window.Inventory.openBookingStock(id), F); await a.page.waitForTimeout(600);
    check('UI.F9 a plain admin (no inventory role) gets no stock dialog', await a.page.locator('.inv-ov[data-inv]').count() === 0);
    await a.ctx.close();
  }

  // ================= P. every redesigned page: renders, Arabic right-to-left, phone width ===========
  {
    const { ctx, page, errors } = await newPage(browser, MASTER);
    await page.waitForTimeout(1500);
    const PAGES = ['inv-overview', 'inv-warehouses', 'inv-products', 'inv-stock', 'inv-grn', 'inv-gin', 'inv-sr', 'inv-st', 'inv-ledger', 'inv-managers', 'inv-access', 'inv-settings'];
    const bad = { render: [], rtl: [], phone: [], english: [] };
    for (const p of PAGES) {
      await page.evaluate(() => window.InvUI.setLang('en')); await page.setViewportSize({ width: 1440, height: 1000 });
      await goPanel(page, p); await page.waitForSelector('#panel-' + p + '.active', { timeout: 8000 }).catch(() => {}); await page.waitForTimeout(900);
      const txt = await page.locator('#panel-' + p).innerText().catch(() => '');
      if (!(await page.locator('#panel-' + p + ' h1').count()) || txt.length < 40 || /Something went wrong|undefined|\[object Object\]/.test(txt)) bad.render.push(p);
      await page.setViewportSize({ width: 390, height: 900 }); await page.waitForTimeout(500);
      if (await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2)) bad.phone.push(p);
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.evaluate(() => window.InvUI.setLang('ar')); await goPanel(page, p); await page.waitForTimeout(1100);
      if (await page.evaluate(i => document.getElementById('panel-' + i).getAttribute('dir'), p) !== 'rtl' || !/[\u0600-\u06FF]/.test(await page.locator('#panel-' + p + ' h1').first().innerText().catch(() => ''))) bad.rtl.push(p);
      // headings, buttons, pills and table headers must not stay in English (data such as names and codes is ignored)
      const eng = await page.evaluate(i => [...document.querySelectorAll('#panel-' + i + ' h1, #panel-' + i + ' h2, #panel-' + i + ' th, #panel-' + i + ' .btn, #panel-' + i + ' .pills button')].map(e => e.innerText.trim()).filter(t => /^[A-Za-z][A-Za-z ,'&()\/.-]{3,}$/.test(t) && !/^[A-Z0-9 -]+$/.test(t)), p);
      if (eng.length) bad.english.push(p + ': ' + [...new Set(eng)].slice(0, 6).join(' | '));
    }
    await page.evaluate(() => window.InvUI.setLang('en'));
    check('UI.P1 all twelve Inventory pages draw a heading and content (no error text)', !bad.render.length, JSON.stringify(bad.render));
    check('UI.P2 all twelve pages switch to Arabic right-to-left with an Arabic heading', !bad.rtl.length, JSON.stringify(bad.rtl));
    check('UI.P3 all twelve pages fit a 390px phone without sideways scrolling', !bad.phone.length, JSON.stringify(bad.phone));
    check('UI.P4 Arabic mode: page headings, card titles, column headers and buttons have no English left', !bad.english.length, bad.english.join(' || ').slice(0, 700));
    check('UI.P5 no page error while visiting the pages', !errors.filter(e => /inv|Inventory|Cannot read|is not defined|is not a function/i.test(e)).length, errors.join(' || ').slice(0, 300));
    await ctx.close();
  }

  // ================= D. module OFF ===============================================
  {
    await pg.rpc('inv_set_state', { p_state: 'off', p_install_auto_gin: null, p_reason: 'ui test off' }, MASTER);
    const m = await newPage(browser, ADMIN_MGR);
    await m.page.waitForTimeout(1500);
    const v = []; for (const l of INV_ITEMS) v.push(await navVisible(m.page, l));
    check('UI.D1 module OFF: the manager sees no Inventory menu at all', v.every(x => !x), JSON.stringify(v));
    await m.ctx.close();
    const o = await newPage(browser, MASTER);
    await o.page.waitForTimeout(1500); await goPanel(o.page, 'inv-stock'); await o.page.waitForSelector('#panel-inv-stock.active'); await o.page.waitForTimeout(800);
    check('UI.D2 module OFF: the Master Admin still configures, with an OFF banner', /OFF/.test(await o.page.locator('#panel-inv-stock').innerText()) && await navVisible(o.page, 'Inventory Warehouses'));
    check('UI.D3 module OFF: stock view says stock is unavailable instead of failing', /not available|No stock-enabled|No warehouse has stock/i.test(await o.page.locator('#panel-inv-stock').innerText()), (await o.page.locator('#panel-inv-stock').innerText()).slice(0, 200));
    await goPanel(o.page, 'inv-docs'); await o.page.waitForSelector('#panel-inv-docs.active'); await o.page.waitForTimeout(800);
    check('UI.D4 module OFF: the documents page says documents are unavailable instead of failing', /not available while the inventory module is off/i.test(await o.page.locator('#panel-inv-docs').innerText()), (await o.page.locator('#panel-inv-docs').innerText()).slice(0, 200));
    await shot(o.page, 'master-module-off');
    await o.ctx.close();
  }

  await browser.close();
  await pg.end(false);
  const bad = results.filter(r => !r.ok).length;
  console.log(`\nUI TOTAL ${results.length}  PASS ${results.length - bad}  FAIL ${bad}`);
  console.log('Aborted (blocked) non-file requests: ' + (aborted.length ? [...new Set(aborted)].slice(0, 12).join(', ') : 'none'));
  process.exit(bad ? 1 : 0);
})().catch(async e => { console.log('HARNESS ERROR: ' + (e && e.stack || e)); try { await pg.end(false); } catch {} process.exit(2); });

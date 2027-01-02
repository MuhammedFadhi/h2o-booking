// Focused browser test of the v156 screens: Units & Sales > Products is the ONE place to create products (with SKU, unit, serial tracking, automatic
// deduction), the Create Product permission (Master Admin vs granted admin vs everyone else), inventory-only items, and the removal of the Warehouse
// "Add product" and GRN "Add missing item" controls. Against the ISOLATED test database (v145-v156). Stubbed Supabase client whose inv_* RPCs and
// create_product_with_stock go to psql; one transaction, rolled back at the end.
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
const ADMIN_CP = { id: '00000000-0000-0000-0000-0000000000b1', email: 'adminp@test.local', owner: false, perms: ['create_product'] };
const ADMIN_NO = { id: '00000000-0000-0000-0000-0000000000b2', email: 'adminn@test.local', owner: false, perms: ['reports', 'team', 'settings', 'finance', 'integrations'] };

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
      if (fn.startsWith('inv_') || fn === 'create_product_with_stock') { const r = await window.__rpc(fn, args || {}); return r.error ? { data: null, error: r.error } : { data: r.data, error: null }; }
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

const UNITS = fs.readFileSync(path.join(tdir, 'units_v155_tests.sql'), 'utf8');
const SETUP = UNITS.slice(0, UNITS.indexOf('-- V1. Historical'));
(async () => {
  await pg.exec(fs.readFileSync(path.join(tdir, '_helpers.sql'), 'utf8') + '\n' + fs.readFileSync(path.join(tdir, '_fixtures.sql'), 'utf8') + '\n' + SETUP);
  await pg.exec(`
    DO $x$ BEGIN
      PERFORM itest.su();
      INSERT INTO public.admin_emails (email, name, permissions) VALUES
        ('adminp@test.local', 'Admin with Create Product', ARRAY['create_product']),
        ('adminn@test.local', 'Admin without it', ARRAY['reports','team','settings','finance','integrations']);
    END $x$;`);
  const browser = await chromium.launch();
  const R = (fn, a, who = MASTER) => pg.rpc(fn, a, who);
  const items = async (who = MASTER) => (await R('inv_list_items', {}, who)).data || [];
  const fillAndSave = async (page, f) => {
    await page.evaluate(() => openProductModal());
    await page.waitForTimeout(400);
    if (f.inv) await page.locator('#product-mode-inv').check();
    await page.locator('#product-name').fill(f.name);
    if (f.serial) await page.locator('#product-serialized').check();
    if (f.sku) await page.locator('#product-sku').fill(f.sku);
    if (f.kind) await page.locator('#product-kind').selectOption(f.kind);
    if (f.track) await page.locator('#product-track').selectOption(f.track);
    if (f.noStock) await page.locator('#product-manage-stock').uncheck();
    if (f.autoOff) await page.locator('#product-auto').uncheck();
    if (f.price != null) await page.locator('#product-price').fill(String(f.price));
    await page.locator('#product-save').click();
    await page.waitForTimeout(2200);
  };

  // =============================== Master Admin ===============================
  const M = await newPage(browser, MASTER); const page = M.page;
  await page.waitForSelector('.nav-item[aria-label="Inventory Overview"]', { state: 'visible', timeout: 20000 });
  await page.evaluate(() => openProductModal()); await page.waitForTimeout(500);
  const vis = (sel) => page.locator(sel).isVisible();
  check('V156UI.01 the Add Product dialog has the inventory section: SKU, unit, stock switch, automatic deduction', await vis('#product-sku') && await vis('#product-unit') && await vis('#product-manage-stock'));
  check('V156UI.02 the Master Admin also sees price and catalogue visibility', await vis('#product-price') && await vis('#product-catalogue'));
  check('V156UI.03 the customer-product / inventory-only switch is offered for a NEW product', await vis('#product-mode-group'));
  await page.locator('#product-serialized').check(); await page.waitForTimeout(200);
  check('V156UI.04 serial tracking shows the automatic-deduction box, ticked by default', await vis('#product-auto') && await page.locator('#product-auto').isChecked());
  await page.locator('#product-serialized').uncheck(); await page.waitForTimeout(200);
  check('V156UI.05 ... and hides it for a non-serial product', !(await vis('#product-auto')));
  await page.locator('#product-mode-inv').check(); await page.waitForTimeout(200);
  check('V156UI.06 inventory-only mode hides price, catalogue, description and intervals, and asks for the type and tracking',
    !(await vis('#product-price')) && !(await vis('#product-catalogue')) && !(await vis('#product-description')) && await vis('#product-kind') && await vis('#product-track'));
  await page.evaluate(() => closeModal('product-modal'));

  const before = await items();
  await fillAndSave(page, { name: 'UI156 Serial RO', serial: true, sku: 'UI156-RO', price: 1234 });
  let it = (await items()).find(i => i.sku === 'UI156-RO');
  check('V156UI.10 saving a serial product creates the stock item with it, in one step', !!it && it.tracking === 'serial' && it.kind === 'product' && it.stock_enabled === true, JSON.stringify(it));
  check('V156UI.11 automatic deduction is ON by default', it?.auto_install_deduct === true);
  check('V156UI.12 the new item starts with quantity zero and no history', it && Number(it.on_hand) === 0 && it.has_history === false, JSON.stringify([it?.on_hand, it?.has_history]));
  check('V156UI.13 no duplicate: exactly one new item', (await items()).length === before.length + 1);

  await fillAndSave(page, { name: 'UI156 Plain Unit', sku: 'UI156-PL' });
  it = (await items()).find(i => i.sku === 'UI156-PL');
  check('V156UI.14 a non-serial product: tracking none and no automatic deduction', it?.tracking === 'none' && it?.auto_install_deduct === false, JSON.stringify(it));

  await fillAndSave(page, { name: 'UI156 No Stock', noStock: true });
  check('V156UI.15 with "manage stock" off only the product is created (no item)', !(await items()).some(i => i.name === 'UI156 No Stock'));

  await fillAndSave(page, { name: 'UI156 Gasket', inv: true, sku: 'UI156-GK', kind: 'spare_part', track: 'serial' });
  it = (await items()).find(i => i.sku === 'UI156-GK');
  check('V156UI.16 an inventory-only item has no customer product, the chosen type and tracking', it && it.product_model_id === null && it.kind === 'spare_part' && it.tracking === 'serial', JSON.stringify(it));

  await page.evaluate(() => openProductModal()); await page.waitForTimeout(300);
  await page.locator('#product-name').fill('UI156 Serial RO'); await page.locator('#product-sku').fill('UI156-DUP'); await page.locator('#product-save').click(); await page.waitForTimeout(2000);
  check('V156UI.17 a duplicate product name is refused with a clear message and nothing is saved', /already exists/i.test(await page.locator('#product-error').innerText()) && !(await items()).some(i => i.sku === 'UI156-DUP'));
  await page.evaluate(() => closeModal('product-modal'));

  // Warehouse side: one creation place only
  await page.evaluate(() => showPanel('inv-products')); await page.waitForTimeout(2200);
  const pt = await page.locator('#panel-inv-products').innerText();
  check('V156UI.20 Warehouse > Items has no Add product button and points to Units & Sales > Products', (await page.locator('#inv-it-map').count()) === 0 && /Units\s*&\s*Sales/.test(pt));
  check('V156UI.21 the new stock items are listed there with quantity 0', /UI156-RO/.test(pt) && /UI156-GK/.test(pt));
  await page.evaluate(() => window.Inventory.newGrn()); await page.waitForTimeout(2500);
  const gt = await page.locator('.inv-ov').last().innerText();
  check('V156UI.22 the GRN form has no "Add missing item" control, only a pointer to Units & Sales', (await page.locator('#inv-d-additem').count()) === 0 && /Units\s*&\s*Sales/.test(gt), gt.slice(0, 120));
  await page.evaluate(() => document.querySelectorAll('.inv-ov').forEach(e => e.remove()));

  // Reasons: routine actions no longer ask for typed text; sensitive ones still do
  await page.evaluate(() => showPanel('inv-products')); await page.waitForTimeout(2200);
  const vA = (await items()).find(i => i.sku === 'V-A');
  await page.locator('[data-auto="' + vA.id + '"]').click(); await page.waitForTimeout(800);
  const dl = () => page.locator('.inv-ov').last();
  check('V156UI.50 the automatic-deduction dialog has no reason box', (await dl().locator('#inv-m-reason').count()) === 0);
  await dl().locator('[data-ok]').click(); await page.waitForTimeout(1800);
  check('V156UI.51 ... and confirming still changes the setting (recorded with a system-generated description)', (await items()).find(i => i.sku === 'V-A').auto_install_deduct === false);
  await page.evaluate(() => document.querySelectorAll('.inv-ov').forEach(e => e.remove()));
  await page.evaluate(() => showPanel('inv-access')); await page.waitForTimeout(2200);
  await page.locator('#panel-inv-access select[data-rule="inventory.view"]').selectOption('none'); await page.waitForTimeout(800);
  check('V156UI.52 a permission-rule change still requires a reason', (await page.locator('.inv-ov').last().locator('#inv-m-reason').count()) === 1);
  await page.evaluate(() => document.querySelectorAll('.inv-ov').forEach(e => e.remove()));
  await page.evaluate(() => showPanel('inv-warehouses')); await page.waitForTimeout(2200);
  await page.locator('#panel-inv-warehouses [data-act="stock"]').first().click(); await page.waitForTimeout(600);
  check('V156UI.53 a warehouse stock-handling dialog opens and has no reason box', await page.locator('.inv-ov').last().isVisible() && (await page.locator('.inv-ov').last().locator('#inv-m-reason').count()) === 0);
  await page.evaluate(() => document.querySelectorAll('.inv-ov').forEach(e => e.remove()));

  // Existing product without an item: set up stock from the same dialog (Master Admin only)
  await page.evaluate(() => { allProducts = [{ id: '00000000-0000-0000-0000-00000000c0c0', model_name: 'UI156 Legacy', price_sar: 5, in_stock: true, is_catalogue: true, is_serialized: false, sort_order: 1 }]; window.__invItemByProduct = new Map(); renderProductsTable(); openProductModal('00000000-0000-0000-0000-00000000c0c0'); });
  await page.waitForTimeout(500);
  check('V156UI.25 editing an existing product that has no item offers the stock set-up: switch visible and OFF by default, no customer/inventory-only choice', await vis('#product-manage-stock') && !(await page.locator('#product-manage-stock').isChecked()) && !(await vis('#product-mode-group')));
  await page.locator('#product-manage-stock').check(); await page.waitForTimeout(200);
  check('V156UI.25b ticking it reveals SKU and unit', await vis('#product-sku') && await vis('#product-unit'));
  await page.evaluate(() => closeModal('product-modal'));
  await page.evaluate(() => { window.__invItemByProduct = new Map([['00000000-0000-0000-0000-00000000c0c0', { sku: 'LEG-1' }]]); openProductModal('00000000-0000-0000-0000-00000000c0c0'); }); await page.waitForTimeout(300);
  check('V156UI.26 ... and hides it once the product already has an item', !(await vis('#product-inv-group')));
  await page.evaluate(() => closeModal('product-modal'));
  const mt = await page.locator('#products-table').innerText();
  check('V156UI.27 the Master Admin list shows price, warehouse item and catalogue columns', /Price/.test(mt) && /Warehouse item/.test(mt) && /Catalogue/.test(mt), mt.slice(0, 100));
  check('V156UI.28 the permission dialog lists Create Product', await page.evaluate(() => ADMIN_PERM_KEYS.some(k => k.key === 'create_product')));
  const mErr = M.errors.filter(e => /inv|Inventory|Cannot read|is not defined|is not a function|SyntaxError/i.test(e));
  check('V156UI.29 no script errors (Master Admin)', mErr.length === 0, M.errors.slice(0, 3).join(' | '));
  await M.ctx.close();

  // =============================== Admin with Create Product ===============================
  const A = await newPage(browser, ADMIN_CP); const ap = A.page;
  await ap.waitForTimeout(3000);
  const navVisible = await ap.evaluate(() => { const el = [...document.querySelectorAll('.nav-item')].find(e => /showPanel\('products'/.test(e.getAttribute('onclick') || '')); return !!el && el.style.display !== 'none'; });
  check('V156UI.30 the Products screen is in the sidebar for an admin who was granted Create Product', navVisible);
  await ap.evaluate(() => openProductModal()); await ap.waitForTimeout(500);
  check('V156UI.31 they do NOT see price or catalogue visibility', !(await ap.locator('#product-price').isVisible()) && !(await ap.locator('#product-catalogue').isVisible()));
  check('V156UI.32 the automatic-deduction box is locked on for them', await ap.locator('#product-auto').isDisabled() && await ap.locator('#product-auto').isChecked());
  await ap.evaluate(() => closeModal('product-modal'));
  await fillAndSave(ap, { name: 'UI156 By Admin', serial: true, sku: 'UI156-AD' });
  it = (await items()).find(i => i.sku === 'UI156-AD');
  check('V156UI.33 they can create a product with its stock item', !!it && it.tracking === 'serial' && it.auto_install_deduct === true && Number(it.on_hand) === 0, JSON.stringify(it));
  await ap.evaluate(() => { allProducts = [{ id: '00000000-0000-0000-0000-00000000c0c1', model_name: 'X', price_sar: 5, in_stock: true, is_catalogue: true, sort_order: 1 }]; renderProductsTable(); openProductModal('00000000-0000-0000-0000-00000000c0c1'); });
  await ap.waitForTimeout(500);
  check('V156UI.34 they cannot open an existing product for editing', !(await ap.locator('#product-modal').isVisible()));
  const at = await ap.locator('#products-table').innerText();
  check('V156UI.35 their product list has no price, catalogue or edit/delete controls', !/Price|Catalogue/.test(at) && (await ap.locator('#products-table button').count()) === 0, at.slice(0, 80));
  const aErr = A.errors.filter(e => /Cannot read|is not defined|is not a function|SyntaxError/i.test(e));
  check('V156UI.36 no script errors (admin with Create Product)', aErr.length === 0, A.errors.slice(0, 3).join(' | '));
  await A.ctx.close();

  // =============================== Admin without it ===============================
  const N = await newPage(browser, ADMIN_NO); const np = N.page;
  await np.waitForTimeout(3000);
  const navNo = await np.evaluate(() => { const el = [...document.querySelectorAll('.nav-item')].find(e => /showPanel\('products'/.test(e.getAttribute('onclick') || '')); return !!el && el.style.display !== 'none'; });
  check('V156UI.40 an admin without Create Product does not get the Products screen, even with "settings"', !navNo);
  const direct = await np.evaluate(async () => { const r = await dbAdmin.rpc('create_product_with_stock', { p_h2o_product: true, p_model_name: 'UI156 Denied', p_description: null, p_image_url: null, p_sort_order: null, p_in_stock: true, p_is_serialized: false, p_filter_days: null, p_service_days: null, p_warranty_days: null, p_price_sar: null, p_is_catalogue: false, p_manage_stock: true, p_item_kind: null, p_sku: 'UI156-DN', p_unit: 'pcs', p_tracking: null, p_auto_deduct: null }); return r.error ? r.error.message : 'ALLOWED'; });
  check('V156UI.41 and a direct call to the creation function is refused by the server', /permission to create products/i.test(direct), direct);
  check('V156UI.42 nothing was created by the refused attempt', !(await items()).some(i => i.sku === 'UI156-DN'));
  await N.ctx.close();

  await browser.close(); await pg.end(false);
  const f = results.filter(x => !x.ok).length;
  console.log('V156 UI TOTAL ' + results.length + '  PASS ' + (results.length - f) + '  FAIL ' + f);
  process.exit(f ? 1 : 0);
})().catch(async e => { console.log('RESULT|FAIL|V156UI.99 script error|' + (e.stack || e.message)); try { await pg.end(false); } catch {} process.exit(1); });

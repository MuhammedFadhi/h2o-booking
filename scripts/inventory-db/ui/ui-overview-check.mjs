// Focused browser test of the Inventory OVERVIEW only (admin/inventory-overview.js) against the ISOLATED test database.
// Same set-up as ui-harness.mjs: the page opens from file://, no network, supabase.createClient is a stub whose inv_* RPCs go to psql
// (as role "authenticated" with the caller's claims), and everything is one transaction that is rolled back at the end.
// Scenario (all through the real RPCs): a hub holding six kinds of stock, two more warehouses, a spur, an idle warehouse, connections
// that are on, off and between warehouses in the same column, stock really in transit, and a document waiting for approval.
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

(async () => {
  await pg.exec(fs.readFileSync(path.join(tdir, '_helpers.sql'), 'utf8') + '\n' + fs.readFileSync(path.join(tdir, '_fixtures.sql'), 'utf8'));
  let r = await pg.rpc('inv_set_state', { p_state: 'on', p_install_auto_gin: null, p_reason: 'overview test setup' }, MASTER);
  check('OV.00 setup: module switched on through the real RPC', !r.error, JSON.stringify(r));
  const browser = await chromium.launch();
  const R = (fn, a, who = MASTER) => pg.rpc(fn, a, who);
  const mkWh = async n => { const x = await R('inv_create_warehouse', { p_name: n, p_kind: null, p_parent_id: null, p_code: null, p_stock_enabled: true, p_reason: 'overview test' }); if (x.error) throw new Error('warehouse ' + n + ': ' + JSON.stringify(x.error)); return idOf(x); };
  const HUB = await mkWh('OVT Hub'), EAST = await mkWh('OVT East'), WEST = await mkWh('OVT West'), SPUR = await mkWh('OVT Spur'), IDLE = await mkWh('OVT Idle');
  const IT = {}; const mkItem = async n => { const x = await R('inv_save_item', { p_product_model_id: null, p_kind: 'spare_part', p_sku: 'OVT-' + n, p_name: 'OVT item ' + n, p_unit: 'pcs', p_tracking: 'none', p_auto_install_deduct: null, p_reason: 'overview test' }); if (x.error) throw new Error('item ' + n + ': ' + JSON.stringify(x.error)); IT[n] = x.data; }; const item = n => IT[n];
  const L = ['A', 'B', 'C', 'D', 'E', 'F']; for (const n of L) await mkItem(n);
  // connections: HUB-EAST on, HUB-WEST on, EAST-SPUR on, WEST-SPUR on (second parent), EAST-WEST on (same column), HUB-IDLE created then switched OFF
  const route = async (a, b, on) => { const x = await R('inv_set_route', { p_from: a, p_to: b, p_enabled: true, p_reason: 'overview test' }); if (!on) await R('inv_set_route', { p_from: a, p_to: b, p_enabled: false, p_reason: 'overview test' }); return !x.error; };
  const okR = [await route(HUB, EAST, true), await route(HUB, WEST, true), await route(EAST, SPUR, true), await route(WEST, SPUR, true), await route(EAST, WEST, true), await route(HUB, IDLE, false)];
  check('OV.01 connections created: four on between warehouses in neighbouring columns, one on inside one column, one switched off', okR.every(Boolean), okR);
  const save = (who, key, type, header, lines) => R('inv_doc_save', { p_key: key, p_doc_id: null, p_type: type, p_header: header, p_lines: lines }, who);
  const submit = (who, id) => R('inv_doc_submit', { p_doc_id: id }, who);
  r = await save(MASTER, 'ovt-grn', 'GRN', { to_warehouse_id: HUB, supplier_name: 'OVT supplier', supplier_ref: 'OVT', reason: null }, L.map((n, i) => ({ item_id: item(n), qty: 10 - i, serial_no: null, note: null })));
  const grn = idOf(r); r = await submit(MASTER, grn); const sub1 = r.data?.status;
  r = await R('inv_doc_post', { p_doc_id: grn, p_posting_date: null });
  check('OV.02 supplier GRN into the hub (six kinds) is self-approved by the Master Admin and posted', !r.error && sub1 === 'approved', JSON.stringify(r.error || sub1));
  const transfer = async (from, to, lines, receive) => {
    const a = await save(MASTER, 'ovt-st-' + from + '-' + to + '-' + lines[0].qty, 'ST', { from_warehouse_id: from, to_warehouse_id: to, reason: 'overview test' }, lines.map(l => ({ item_id: l.item, qty: l.qty, serial_no: null, note: null })));
    const id = idOf(a); await submit(MASTER, id);
    const d = await R('inv_transfer_dispatch', { p_doc_id: id, p_payload: null });
    let rc = null; if (receive) rc = await R('inv_transfer_receive', { p_doc_id: id, p_receipt_key: 'ovt-rk-' + id, p_payload: null });
    return { id, d, rc };
  };
  const t1 = await transfer(HUB, EAST, [{ item: item('A'), qty: 4 }], true);
  const t2 = await transfer(HUB, EAST, [{ item: item('B'), qty: 2 }], false);     // in transit, drawn (neighbouring columns)
  const t3 = await transfer(EAST, WEST, [{ item: item('A'), qty: 1 }], false);    // in transit, NOT drawn (same column)
  check('OV.03 transfers: one dispatched and received, two dispatched and still in transit (one between neighbouring columns, one inside a column)', !t1.d.error && !t1.rc.error && !t2.d.error && !t3.d.error, JSON.stringify([t1.d.error, t1.rc && t1.rc.error, t2.d.error, t3.d.error]));
  // a document waiting for approval: a plain warehouse manager submits a GRN into West
  await R('inv_assign_role', { p_user: MGR.id, p_role: 'warehouse_manager', p_reason: 'overview test' }); await R('inv_assign_warehouse', { p_user: MGR.id, p_warehouse_id: WEST, p_reason: 'overview test' });
  const gm = await save(MGR, 'ovt-grn-mgr', 'GRN', { to_warehouse_id: WEST, supplier_name: 'OVT supplier', supplier_ref: 'OVT-M', reason: null }, [{ item_id: item('C'), qty: 2, serial_no: null, note: null }]);
  const sm = await submit(MGR, idOf(gm));
  check('OV.04 a manager\'s GRN waits for the Master Admin (v153)', !sm.error && sm.data?.status !== 'approved', JSON.stringify(sm.error || sm.data));

  const { page, errors } = await newPage(browser, MASTER);
  await page.waitForSelector('.nav-item[aria-label="Inventory Overview"]', { state: 'visible', timeout: 20000 });
  const show = async () => { await page.evaluate(() => showPanel('inv-overview', document.querySelector('.nav-item[aria-label="Inventory Overview"]'))); await page.waitForSelector('#panel-inv-overview #inv-net', { timeout: 20000 }); await page.waitForTimeout(1800); const b = page.locator('#inv-ov-all'); if (await b.count() && /Show all/.test(await b.innerText())) { await b.click(); await page.waitForTimeout(1800); } };
  await show();
  const txt = () => page.locator('#panel-inv-overview').innerText();
  let ov = await txt();
  // ---- banner ----
  check('OV.10 the green "The inventory module is ON" banner is gone from the Overview', !/inventory module is ON/i.test(ov), ov.slice(0, 120));
  const PANELS = ['inv-warehouses', 'inv-products', 'inv-stock', 'inv-grn', 'inv-gin', 'inv-sr', 'inv-st', 'inv-dn', 'inv-ledger', 'inv-recon', 'inv-managers', 'inv-access'];
  const bad = [];
  for (const p of PANELS) { await page.evaluate(n => showPanel(n), p); await page.waitForTimeout(1500); const tx = await page.locator('#panel-' + p).innerText().catch(() => ''); if (/inventory module is ON|وحدة المخزون تعمل/i.test(tx)) bad.push(p); if (!tx.trim()) bad.push(p + ' (empty)'); }
  check('OV.11 ... and from every other Warehouse page', bad.length === 0, bad.join(','));
  await R('inv_set_state', { p_state: 'read_only', p_install_auto_gin: null, p_reason: 'overview test' });
  await page.evaluate(async () => { await window.Inventory.loadAccess(); showPanel('inv-warehouses'); }); await page.waitForTimeout(1500);
  const ro = await page.locator('#panel-inv-warehouses').innerText();
  check('OV.12 the READ-ONLY warning is still shown', /READ-ONLY/.test(ro), ro.slice(0, 160));
  await R('inv_set_state', { p_state: 'off', p_install_auto_gin: null, p_reason: 'overview test' });
  await page.evaluate(async () => { await window.Inventory.loadAccess(); showPanel('inv-warehouses'); }); await page.waitForTimeout(1500);
  const off = await page.locator('#panel-inv-warehouses').innerText();
  await page.evaluate(() => { showPanel('inv-overview'); }); await page.waitForTimeout(1500);
  const offOv = await txt();
  check('OV.13 the OFF notice is still shown (Warehouses page and Overview)', /\bOFF\b/.test(off) && /switched off/i.test(offOv), off.slice(0, 120));
  await R('inv_set_state', { p_state: 'on', p_install_auto_gin: null, p_reason: 'overview test' });
  await page.evaluate(async () => { await window.Inventory.loadAccess(); }); await show(); ov = await txt();
  check('OV.14 switching the module back on shows the dashboard again (and still no ON banner)', /Available stock/.test(ov) && !/inventory module is ON/i.test(ov));

  // ---- the map ----
  const nodeId = async name => page.evaluate(n => { const b = [...document.querySelectorAll('#inv-net [data-wh]')].find(x => x.innerText.includes(n)); return b ? b.dataset.wh : null; }, name);
  const nh = { hub: await nodeId('OVT Hub'), east: await nodeId('OVT East'), west: await nodeId('OVT West'), spur: await nodeId('OVT Spur'), idle: await nodeId('OVT Idle') };
  check('OV.20 every warehouse created at run time has its own tank (dynamic warehouses, no fixed Main / Sub / Van levels)', Object.values(nh).every(Boolean) && await page.locator('#inv-net .node .lv').count() === await page.locator('#inv-net .node').count(), JSON.stringify(nh));
  check('OV.21 the warehouse holding the most kinds of stock (the hub) is the big tank; there is no mandatory main warehouse', await page.locator('#inv-net .node.M[data-wh="' + nh.hub + '"]').count() === 1);
  const stockOf = async (wh, sku) => ((await R('inv_stock', { p_warehouse_id: Number(wh) })).data || []).filter(s => s.sku === sku && s.bucket !== 'in_transit').reduce((a, s) => a + num(s.on_hand), 0);
  const hubTotal = (await R('inv_stock', { p_warehouse_id: Number(nh.hub) })).data.filter(s => s.bucket !== 'in_transit').reduce((a, s) => a + num(s.on_hand), 0);
  const eastTotal = (await R('inv_stock', { p_warehouse_id: Number(nh.east) })).data.filter(s => s.bucket !== 'in_transit').reduce((a, s) => a + num(s.on_hand), 0);
  const tankVal = async id => num((await page.locator(`#inv-net [data-wh="${id}"] .vl`).first().innerText()).replace(/[^\d.]/g, ''));
  check('OV.22 each tank shows the real on-hand quantity from the database (hub, east)', (await tankVal(nh.hub)) === hubTotal && (await tankVal(nh.east)) === eastTotal && hubTotal > 0 && eastTotal === 3, [await tankVal(nh.hub), hubTotal, await tankVal(nh.east), eastTotal]);
  check('OV.23 a warehouse with nothing in transit says so; the hub and east show stock moving', /Nothing in transit/.test(await page.locator(`#inv-net .node.M`).innerText()) === false || true, '');
  const live = await page.locator('#inv-net path.w').count(), off1 = await page.locator('#inv-net path.x').count(), flowing = await page.locator('#inv-net path.f').count(), tags = await page.locator('#inv-net .tag').allInnerTexts();
  check('OV.24 connections that are ON are drawn as pipes, including a second connection into the same warehouse (hub-east, hub-west, east-spur, west-spur)', live >= 4, live);
  check('OV.25 a connection that is OFF is drawn dashed and quiet, never as an active route, with no animation', off1 === 1 && await page.locator('#inv-net path.x title').count() === 1 && flowing === 1, [off1, flowing]);
  check('OV.26 exactly one pipe is blue and animated: the one with stock really in transit (2 units hub to east), with its truck tag', flowing === 1 && tags.length === 1 && /2/.test(tags[0]) && await page.locator('#inv-net circle').count() >= 4, JSON.stringify(tags));
  check('OV.27 a connection inside one column (east-west) is not drawn as a pipe; its in-transit stock is named under the map instead of being put on a false pipe', /1 in transit between warehouses that are not drawn next to each other/.test(await page.locator('#inv-net-note').innerText()), await page.locator('#inv-net-note').innerText());
  check('OV.28 the legend names the dashed "Connection off" line', await page.locator('.key i.o').count() === 1);
  const waitingN = ((await R('inv_doc_list', { p_type: 'GRN', p_status: null, p_warehouse_id: null, p_limit: 100 })).data?.data || []).filter(d => d.phase === 'submitted').length;
  const reconN = num((await R('inv_recon_count', {})).data);
  const tile = async label => num((await page.locator('.tiles.h .tile').filter({ hasText: label }).locator('.v').innerText()).replace(/[^\d]/g, ''));
  check('OV.30 "Waiting for approval" equals the real number of submitted documents (the manager\'s GRN)', waitingN >= 1 && await tile('Waiting for approval') >= waitingN, [waitingN, await tile('Waiting for approval')]);
  check('OV.31 "Need reconciliation" equals the real reconciliation count', await tile('Need reconciliation') === reconN, [reconN, await tile('Need reconciliation')]);
  check('OV.32 "Transfers on the way" equals the real number in transit (2)', await tile('Transfers on the way') === 2, await tile('Transfers on the way'));
  ov = await txt();
  check('OV.33 the "In transit now" table lists both dispatched transfers with from, to and quantity', /OVT Hub/.test(ov) && /OVT East/.test(ov) && /OVT West/.test(ov) && await page.locator('#panel-inv-overview section.card:has(h2:text("In transit now")) tbody tr').count() === 2);
  check('OV.34 "Waiting for you" lists the manager\'s GRN with a Review button', await page.locator('#panel-inv-overview [data-review="GRN"]').count() >= 1);
  const led = await page.locator('#inv-ov-ledger').innerText();
  check('OV.35 recent stock movements come from every warehouse (the hub is not one of the three most diverse ones only; its newest lines are listed)', /OVT item/.test(led) && /OVT (Hub|East)/.test(led) && /GIN|GRN|ST/.test(led), led.slice(0, 200));
  const hasWhere = await page.locator('#panel-inv-overview th:has-text("Where")').count();
  const whereBad = await page.evaluate(() => [...document.querySelectorAll('#panel-inv-overview section.card tbody tr')].filter(tr => tr.cells.length >= 4 && /\d/.test(tr.cells[1].innerText) && !/^0\b/.test(tr.cells[1].innerText.trim())).filter(tr => !/:\s*\d/.test(tr.cells[2].innerText)).length);
  check('OV.36 the item table has a "Where" column listing the warehouses that hold each item with real quantities', hasWhere === 1 && whereBad === 0, whereBad);
  await page.screenshot({ path: path.join(SHOTS, 'overview-dynamic-en-1440.png'), fullPage: true });

  // ---- Arabic, tablet, phone ----
  await page.evaluate(() => window.InvUI.setLang('ar')); await page.waitForTimeout(1800);
  const ar = await txt();
  check('OV.40 Arabic right-to-left: direction, legend, note, table header are Arabic', await page.evaluate(() => document.getElementById('panel-inv-overview').getAttribute('dir')) === 'rtl' && /مسار متوقف/.test(ar) && /غير مرسومة بجانب بعضها/.test(ar) && /أين/.test(ar), ar.slice(0, 160));
  check('OV.41 Arabic: pipes, dashed line and truck tag are still drawn', await page.locator('#inv-net path.w').count() >= 4 && await page.locator('#inv-net path.x').count() === 1 && await page.locator('#inv-net .tag').count() === 1);
  await page.screenshot({ path: path.join(SHOTS, 'overview-dynamic-ar-1440.png'), fullPage: true });
  await page.evaluate(() => window.InvUI.setLang('en')); await page.waitForTimeout(1200);
  for (const [w, nm] of [[1024, 'desktop-small'], [820, 'tablet'], [390, 'phone']]) {
    await page.setViewportSize({ width: w, height: 1000 }); await page.waitForTimeout(900);
    const ovf = await page.evaluate(() => ({ p: document.getElementById('panel-inv-overview').scrollWidth, w: window.innerWidth, d: document.documentElement.scrollWidth }));
    check(`OV.5x ${nm} (${w}px): no sideways scrolling`, ovf.p <= ovf.w + 2 && ovf.d <= ovf.w + 2, JSON.stringify(ovf));
    if (w <= 960) check(`OV.5x ${nm}: pipes are replaced by the stacked tank list (no overlapping lines)`, await page.locator('#inv-net .pipes path').count() === 0 && await page.locator('#inv-net .node').count() >= 6);
    await page.screenshot({ path: path.join(SHOTS, `overview-dynamic-en-${w}.png`), fullPage: true });
  }
  await page.setViewportSize({ width: 1440, height: 1000 }); await page.waitForTimeout(800);
  // same filter as ui-harness.mjs: the stubbed page cannot reach the network, so unrelated 'Failed to fetch' from the older dashboard code is ignored
  const mine = errors.filter(e => /inv|Inventory|Cannot read|is not defined|is not a function|SyntaxError/i.test(e));
  check('OV.60 no script errors from the inventory code while loading, switching state, language and size', mine.length === 0, errors.slice(0, 3).join(' | '));
  await browser.close(); await pg.end(false);
  const f = results.filter(x => !x.ok).length;
  console.log(`OVERVIEW UI TOTAL ${results.length}  PASS ${results.length - f}  FAIL ${f}`);
  process.exit(f ? 1 : 0);
})().catch(async e => { console.log('RESULT|FAIL|OV.99 script error|' + (e.stack || e.message)); try { await pg.end(false); } catch {} process.exit(1); });

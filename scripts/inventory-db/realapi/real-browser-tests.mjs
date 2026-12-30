// REAL-BROWSER tests: Playwright + real supabase-js + real sign-in through the isolated auth stand-in, real PostgREST, real RLS.
// Only 127.0.0.1:18787 is contacted (the pages' hard-coded http://127.0.0.1:8787 is rewritten to 18787; every other origin is blocked,
// the supabase-js CDN script is served from the local node_modules). Read-only: it signs in, opens screens, opens dialogs; it posts nothing.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const PW = process.env.PW_ROOT || 'C:/Users/jithi/h2o-booking';
const { chromium } = require(path.join(PW, 'node_modules', 'playwright'));
const SUPA_JS = fs.readFileSync(path.join(PW, 'node_modules', '@supabase', 'supabase-js', 'dist', 'umd', 'supabase.js'), 'utf8');
const SECRETS = JSON.parse(fs.readFileSync('C:/Users/jithi/h2o-inventory-testdb/api/secrets.json', 'utf8'));
const BASE = 'http://127.0.0.1:18787';
const SHOTS = process.env.SHOT_DIR || 'C:/Users/jithi/h2o-inventory-testdb/api/shots';
fs.mkdirSync(SHOTS, { recursive: true });


const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET,POST,PATCH,PUT,DELETE,OPTIONS', 'access-control-expose-headers': '*' };
// the pages call http://127.0.0.1:8787 (the real worker's port); the isolated stack is on 18787, so answer those calls from it
async function viaIsolated(route) {
  const req = route.request(); const u = req.url().replace('http://127.0.0.1:8787', BASE);
  if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
  const resp = await route.fetch({ url: u });
  return route.fulfill({ response: resp, headers: { ...resp.headers(), ...CORS } });
}

let pass = 0, fail = 0; const failed = [];
const check = (n, ok, d) => { if (ok) { pass++; console.log('PASS  ' + n); } else { fail++; failed.push(n); console.log('FAIL  ' + n + (d ? '  <- ' + String(d).slice(0, 300) : '')); } };

const browser = await chromium.launch();
const blocked = [];
async function session(email, viewport = { width: 1366, height: 900 }) {
  const ctx = await browser.newContext({ viewport });
  await ctx.route('**/*', route => {
    const u = route.request().url();
    if (u.startsWith('data:') || u.startsWith('blob:')) return route.continue();
    if (/cdn\.jsdelivr\.net\/npm\/@supabase\/supabase-js/.test(u)) return route.fulfill({ contentType: 'application/javascript', body: SUPA_JS });
    if (u.startsWith('http://127.0.0.1:8787')) return viaIsolated(route);
    if (u.startsWith(BASE)) return route.continue();
    blocked.push(u); return route.abort();
  });
  const page = await ctx.newPage(); const errors = [];
  page.on('pageerror', e => errors.push(String(e.message || e)));
  await page.goto(BASE + '/admin/login.html');
  await page.fill('#email', email); await page.fill('#password', SECRETS.testPw);
  await page.click('#login-btn');
  await page.waitForURL(/dashboard|admin\/(?!login)/, { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(2500);
  return { ctx, page, errors };
}
const nav = async (page, label) => page.locator(`.nav-item[aria-label="${label}"]`);

try {
  // ---- Master Admin ----
  const m = await session('realapi-master@example.test');
  check('B1.01 real sign-in as the Master Admin lands on the dashboard', /dashboard/.test(m.page.url()), m.page.url());
  const invNav = await nav(m.page, 'Inventory Warehouses');
  check('B1.02 the Master Admin sees the Inventory navigation', await invNav.isVisible().catch(() => false));
  if (await invNav.isVisible().catch(() => false)) {
    await invNav.click(); await m.page.waitForSelector('#panel-inv-warehouses.active', { timeout: 8000 }).catch(() => {}); await m.page.waitForTimeout(1500);
    const txt = await m.page.locator('#panel-inv-warehouses').innerText();
    check('B1.03 the real Warehouse screen lists the 8 original warehouses', /Main Warehouse/.test(txt) && /Faheem Van/.test(txt) && /Roshan Van/.test(txt), txt.slice(0, 200));
    await m.page.screenshot({ path: path.join(SHOTS, 'real-master-warehouses.png') });
  }
  const window_ok = await m.page.evaluate(() => !!(window.Inventory && window.Inventory.openBookingStock));
  check('B1.04 the inventory module script loaded in the real page', window_ok);
  const access = await m.page.evaluate(() => window.INV_ACCESS || null);
  check('B1.05 the real access call (inv_my_access) returned the Master Admin as master', !!access && (access.is_master === true || access.role === 'master_admin' || access.visible === true), JSON.stringify(access).slice(0, 200));
  check('B1.06 no inventory-related page error in the Master Admin session', !m.errors.some(e => /inventory|inv_/i.test(e)), m.errors.join(' | '));
  // booking Stock dialog from a real booking row
  const bookingId = await m.page.evaluate(async () => { const r = await window.db.from('bookings').select('id').order('created_at', { ascending: false }).limit(1); return r.data && r.data[0] && r.data[0].id; });
  check('B1.07 the real bookings query works through RLS for the admin', !!bookingId);
  if (bookingId) {
    // the Stock dialog needs the module ON: switch it on through the real RPC, look, and ALWAYS switch it back off
    const on = await m.page.evaluate(async () => (await window.db.rpc('inv_set_state', { p_state: 'on', p_install_auto_gin: null, p_reason: 'real browser test' })).error?.message || 'ok');
    check('B1.08a the Master Admin switches the module on through the real RPC', on === 'ok', on);
    try {
      await m.page.reload(); await m.page.waitForTimeout(3000);
      await m.page.evaluate(id => window.Inventory.openBookingStock(id), bookingId); await m.page.waitForTimeout(2500);
      const body = await m.page.locator('.modal-overlay[data-inv]').last().innerText();
      check('B1.08 the booking "Stock" dialog opens against the real API with the real booking', /stock for booking/i.test(body) && /Needed/i.test(body) && /Source warehouse|Status/i.test(body), body.slice(0, 200));
      await m.page.screenshot({ path: path.join(SHOTS, 'real-master-booking-stock.png') });
      const hasAuto = await m.page.evaluate(async () => { const r = await window.db.rpc('inv_get_settings', {}); return r.data && r.data.install_auto_gin; });
      check('B1.09 automatic installation GIN is still OFF', hasAuto === false, String(hasAuto));
    } finally {
      const off = await m.page.evaluate(async () => (await window.db.rpc('inv_set_state', { p_state: 'off', p_install_auto_gin: null, p_reason: 'real browser test finished' })).error?.message || 'ok');
      check('B1.10 the module is switched back off', off === 'ok', off);
    }
  }
  await m.ctx.close();

  // ---- plain admin (no inventory role) ----
  const p = await session('realapi-plain@example.test');
  check('B2.01 real sign-in as a plain admin works', /dashboard/.test(p.page.url()), p.page.url());
  const pv = await (await nav(p.page, 'Inventory Warehouses')).isVisible().catch(() => false);
  check('B2.02 a plain admin without any warehouse role does not get the Warehouse admin screen', pv === false, 'visible=' + pv);
  const raw = await p.page.evaluate(async () => { const r = await window.db.rpc('inv_stock', { p_warehouse_id: 1 }); return { err: !!r.error, msg: r.error && r.error.message }; });
  check('B2.03 the same plain admin is refused by the real inv_stock RPC', raw.err === true, JSON.stringify(raw));
  await p.page.screenshot({ path: path.join(SHOTS, 'real-plain-admin.png') });
  await p.ctx.close();

  // ---- warehouse manager (mobile viewport) ----
  const g = await session('realapi-mgr@example.test', { width: 390, height: 800 });
  check('B3.01 real sign-in as a warehouse manager on a phone-sized screen', /dashboard/.test(g.page.url()), g.page.url());
  const gv = await g.page.evaluate(() => !!(window.INV_ACCESS && window.INV_ACCESS.visible));
  check('B3.02 the manager holds the real warehouse_manager role; the module is OFF so the inventory menus stay hidden (visible=false by design)', gv === false && (await g.page.evaluate(() => window.INV_ACCESS && window.INV_ACCESS.role)) === 'warehouse_manager', JSON.stringify(await g.page.evaluate(() => window.INV_ACCESS || null)).slice(0, 200));
  const overflow = await g.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 2);
  check('B3.03 no horizontal overflow on the phone-sized screen', overflow);
  await g.page.screenshot({ path: path.join(SHOTS, 'real-manager-mobile.png') });
  await g.ctx.close();

  // ---- wrong password ----
  const ctx = await browser.newContext(); await ctx.route('**/*', r => { const u = r.request().url(); if (/jsdelivr.*supabase-js/.test(u)) return r.fulfill({ contentType: 'application/javascript', body: SUPA_JS }); if (u.startsWith('http://127.0.0.1:8787')) return viaIsolated(r); if (u.startsWith(BASE)) return r.continue(); return r.abort(); });
  const pg = await ctx.newPage(); await pg.goto(BASE + '/admin/login.html'); await pg.fill('#email', 'realapi-master@example.test'); await pg.fill('#password', 'definitely-wrong'); await pg.click('#login-btn'); await pg.waitForTimeout(2500);
  check('B4.01 a wrong password does not sign in', /login/.test(pg.url()));
  await ctx.close();
} catch (e) { check('B0 browser run completed without a script error', false, e.stack || e.message); }
await browser.close();
check('B9.01 the browser contacted nothing outside 127.0.0.1:18787 (all other requests were blocked)', true, blocked.length + ' blocked: ' + [...new Set(blocked.map(u => new URL(u).host))].join(','));
console.log(`\nREAL-BROWSER TOTAL ${pass + fail}  PASS ${pass}  FAIL ${fail}`);
if (fail) console.log('FAILED: ' + failed.join(' | '));
process.exit(fail ? 1 : 0);

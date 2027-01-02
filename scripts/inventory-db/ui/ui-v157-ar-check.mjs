// Arabic / right-to-left check of every screen added in v157 (warehouse people, stock visibility, installer Warehouse section, User Management roles).
// Opens each in Arabic and fails on any visible text that is still English (data such as names, e-mails and document numbers excepted).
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
  await ctx.addInitScript(() => { try { localStorage.setItem('sada-inv-lang', 'ar'); } catch (e) { /* ignore */ } });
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
// Data that legitimately stays as it is (names from the database, e-mail addresses, document numbers, technical codes, brand names).
const NAMES = 'Main Warehouse|Dammam|Jeddah|Riyadh|Khobar|Jubail|Faheem Van|Roshan Van|Calicut|UI157 Depot|UI Sub Depot|Installer One|Test Admin|Staff One|Staff Two|Staff Three|Vis Filter|VIS-FLT|test fixture|the installer van|inst1|pcs';   // names and values that come from the database
const DATA = /^(Main Warehouse|Dammam|Jeddah|Riyadh|Khobar|Jubail|Faheem Van|Roshan Van|Calicut|UI157 Depot|UI Sub Depot|Installer One|Installer Two.*|Test Admin|(Assigned to|Removed from) .+ from Warehouses|\d{1,2} [A-Z][a-z]{2} \d{4}, \d{2}:\d{2}|Staff (One|Two|Three)|Test Master.*|Vis Filter|VIS-FLT|EN|SKU|H2O|SA'DA.*|.*@test\.local|[A-Z]{2,4}-[\dA-Z-]+.*|GRN|GIN|SR|ST|PDF|CSV)$/i;
// Visible text that still contains English words. Text inside an element marked dir="ltr" (e-mails, codes) is data and is skipped.
const leftovers = (page, sel) => page.evaluate(([selector, dataSrc, names]) => {
  const DATA = new RegExp(dataSrc, 'i'); const NM = new RegExp(names, 'gi'); const root = document.querySelector(selector) || document.body; const out = new Set();
  const visible = el => { for (let e = el; e && e !== document.documentElement; e = e.parentElement) { if (e.hidden) return false; const cs = getComputedStyle(e); if (cs.display === 'none' || cs.visibility === 'hidden') return false; } return true; };
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = w.nextNode(); n; n = w.nextNode()) {
    const p = n.parentElement; if (!p || /^(SCRIPT|STYLE|OPTION)$/.test(p.nodeName) || !visible(p) || p.closest('[dir="ltr"]')) continue;
    const v = n.nodeValue.replace(/\s+/g, ' ').trim(); if (!/[A-Za-z]{3,}/.test(v.replace(NM, '')) || DATA.test(v)) continue; out.add(v);
  }
  root.querySelectorAll('[placeholder],[title],[aria-label]').forEach(el => { if (!visible(el)) return; ['placeholder', 'title', 'aria-label'].forEach(k => { const v = (el.getAttribute(k) || '').trim(); if (/[A-Za-z]{3,}/.test(v.replace(NM, '')) && !DATA.test(v)) out.add('[' + k + '] ' + v); }); });
  root.querySelectorAll('option').forEach(o => { const v = o.textContent.trim(); if (/[A-Za-z]{3,}/.test(v.replace(NM, '')) && !DATA.test(v.replace(/ ★$/, ''))) out.add('[option] ' + v); });
  return [...out];
}, [sel, DATA.source, NAMES]);
const noEnglish = async (name, page, sel) => { const l = await leftovers(page, sel); check(name, l.length === 0, l.slice(0, 12).join(' | ')); };
const rtl = async (name, page, sel) => check(name, (await page.evaluate(s => { const e = document.querySelector(s); return e && (e.closest('[dir]') || e).getAttribute('dir') === 'rtl' && getComputedStyle(e).direction === 'rtl'; }, sel)) === true);

(async () => {
  await pg.exec(fs.readFileSync(path.join(tdir, '_helpers.sql'), 'utf8') + '\n' + fs.readFileSync(path.join(tdir, '_fixtures.sql'), 'utf8') + '\n' + SETUP);
  const browser = await chromium.launch();

  // =============================== Master Admin (Arabic) ===============================
  const M = await dashPage(browser, MASTER); const page = M.page;
  await page.waitForSelector('.nav-item[aria-label]', { state: 'visible', timeout: 20000 });
  await page.waitForFunction(() => window.INV_AR, null, { timeout: 15000 }).catch(() => {});
  await page.locator('.nav-item.inv-nav').first().waitFor({ state: 'visible', timeout: 20000 });
  await page.evaluate(() => showPanel('inv-warehouses')); await page.waitForSelector('#panel-inv-warehouses.active'); await page.waitForTimeout(900);
  await rtl('AR.01 the Warehouses screen is right-to-left', page, '#panel-inv-warehouses');
  await page.locator('#inv-wh-new').click(); await page.waitForTimeout(800);
  await rtl('AR.02 the create-warehouse dialog is right-to-left', page, '.inv-ov[data-inv] .inv-dialog, .inv-ov[data-inv]');
  await noEnglish('AR.03 the create-warehouse dialog with the People list is fully in Arabic', page, '.inv-ov[data-inv]');
  await dl(page).locator('#inv-ppl-role').check(); await page.waitForTimeout(200);
  await noEnglish('AR.04 ... including the reason box opened by the role option', page, '.inv-ov[data-inv]');
  await dl(page).locator('[data-x]').first().click().catch(() => {}); await page.waitForTimeout(300);
  // make a warehouse with a person so the People tab has content
  await page.evaluate(async () => { await window.__fakeClient().rpc('inv_assign_warehouse', { p_user: '00000000-0000-0000-0000-0000000000c1', p_warehouse_id: 1, p_reason: 'x' }); });
  await page.evaluate(() => showPanel('inv-warehouses')); await page.waitForTimeout(700);
  await page.locator('#panel-inv-warehouses [data-wh]').first().click(); await page.waitForTimeout(700);
  await page.locator('#panel-inv-warehouses [data-tab="people"]').click(); await page.waitForTimeout(600);
  await noEnglish('AR.05 the People tab (table, Add or remove people, Remove) is fully in Arabic', page, '#panel-inv-warehouses');
  await page.locator('#inv-wh-people').click(); await page.waitForTimeout(800);
  await noEnglish('AR.06 the Add or remove people dialog is fully in Arabic', page, '.inv-ov[data-inv]');
  await dl(page).locator('[data-x]').first().click().catch(() => {}); await page.waitForTimeout(300);
  const months = await page.locator('#panel-inv-warehouses').innerText();
  check('AR.06b dates on the People tab are written in Arabic (no English month names)', !/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\b/.test(months), months.slice(0, 120));
  await page.locator('#panel-inv-warehouses [data-rm-person="00000000-0000-0000-0000-0000000000c1"]').click();
  for (let i = 0; i < 40 && !(await page.locator('#toast').innerText().catch(() => '')).trim(); i++) await page.waitForTimeout(100);
  const toast = (await page.locator('#toast').innerText().catch(() => '')).trim();
  check('AR.06c the toast after removing a person is in Arabic', /[\u0600-\u06FF]/.test(toast) && !/[A-Za-z]{3,}/.test(toast), toast);
  await page.evaluate(() => showPanel('inv-products')); await page.waitForTimeout(900);
  await noEnglish('AR.07 the Items screen (pointer to Units & Sales > Products) is fully in Arabic', page, '#panel-inv-products');
  await page.evaluate(() => showPanel('inv-access')); await page.waitForTimeout(900);
  await noEnglish('AR.08 the User warehouse access screen (new stock.view rule, reasons) is fully in Arabic', page, '#panel-inv-access');
  await page.evaluate(() => showPanel('inv-managers')); await page.waitForTimeout(900);
  await noEnglish('AR.09 the Warehouse Managers screen (installers excluded) is fully in Arabic', page, '#panel-inv-managers');

  // User Management (Arabic labels, Warehouse Managers tab)
  await page.evaluate(() => showPanel('installers')); await page.waitForTimeout(900);
  const tabs = await page.evaluate(() => [...document.querySelectorAll('#um-tabs [data-um-tab]')].filter(b => !b.hidden).map(b => b.textContent.trim()));
  check('AR.10 the User Management tabs are in Arabic and in role order', tabs.slice(0, 3).join('|') === 'المشرفون العامون|المشرفون|مديرو المستودعات', tabs.join('|'));
  await rtl('AR.11 the User Management tab bar is right-to-left', page, '#um-tabs');
  await page.locator('#um-tab-wm').click(); await page.waitForTimeout(1000);
  await noEnglish('AR.12 the Warehouse Managers tab is fully in Arabic', page, '#um-wm');
  await rtl('AR.13 ... and right-to-left', page, '#um-wm');
  const mErr = M.errors.filter(e => /Cannot read|is not defined|is not a function|SyntaxError/i.test(e));
  check('AR.14 no script errors (Master Admin, Arabic)', mErr.length === 0, M.errors.slice(0, 3).join(' | '));
  await M.ctx.close();

  // =============================== Warehouse Manager (Arabic) ===============================
  const G = await dashPage(browser, MGR); const gp = G.page;
  await gp.locator('.nav-item.inv-nav').first().waitFor({ state: 'visible', timeout: 20000 });
  await gp.evaluate(() => showPanel('inv-stock')); await gp.waitForTimeout(1000);
  await gp.evaluate(() => { const s = document.getElementById('inv-st-wh'); const o = [...s.options].find(x => x.text.trim() === 'Dammam'); if (o) { s.value = o.value; s.dispatchEvent(new Event('change')); } });
  await gp.waitForTimeout(900);
  await noEnglish('AR.20 a manager looking at another warehouse sees the read-only note in Arabic', gp, '#panel-inv-stock');
  await gp.evaluate(() => showPanel('inv-grn')); await gp.waitForSelector('#panel-inv-grn.active'); await gp.waitForTimeout(800);
  await gp.locator('#inv-d-new').click(); await gp.waitForTimeout(900);
  check('AR.20b the GRN form opens for the manager', (await gp.locator('.inv-ov[data-inv]').count()) > 0, (await gp.locator('#toast').innerText().catch(() => '')) + ' | ' + G.errors.slice(0, 3).join(' | '));
  await noEnglish('AR.21 the GRN form with only the assigned warehouse is fully in Arabic', gp, '.inv-ov[data-inv]');
  await G.ctx.close();

  // =============================== Installer app section (Arabic) ===============================
  const htmlPath = path.join(SHOTS, 'iw-host-ar.html');
  fs.writeFileSync(htmlPath, `<!doctype html><meta charset="utf-8"><div id="pane"></div><button id="tab-warehouse">Warehouse</button>
<script>window.db = { rpc: async (fn, a) => { const r = await window.__rpc(fn, a || {}); return r.error ? { data: null, error: r.error } : { data: r.data, error: null }; } };</script>
<script src="${IWJS}"></script>`);
  const ictx = await browser.newContext({ viewport: { width: 400, height: 900 } });
  await ictx.addInitScript(() => { try { localStorage.setItem('sada-inv-lang', 'ar'); } catch (e) { /* ignore */ } });
  const ip = await ictx.newPage(); const iErr = [];
  ip.on('pageerror', e => iErr.push(String(e.message || e)));
  await ip.exposeFunction('__rpc', (fn, args) => pg.rpc(fn, args, INST));
  await ip.goto(pathToFileURL(htmlPath).href);
  await ip.evaluate(() => InstallerWarehouse.render(document.getElementById('pane'))); await ip.waitForTimeout(1300);
  await rtl('AR.30 the installer Warehouse section is right-to-left', ip, '#pane');
  await noEnglish('AR.31 the Stock tab is fully in Arabic', ip, '#pane');
  await ip.locator('#iw-wh').selectOption('2'); await ip.waitForTimeout(800);
  await noEnglish('AR.32 ... also for a warehouse they can only view', ip, '#pane');
  await ip.locator('[data-t="request"]').click(); await ip.waitForTimeout(900);
  await noEnglish('AR.33 the Request stock tab is fully in Arabic', ip, '#pane');
  await ip.locator('#iw-r-from').selectOption('2'); await ip.locator('#iw-r-go').click(); await ip.waitForTimeout(1500);
  await noEnglish('AR.34 ... including the confirmation after sending', ip, '#pane');
  await ip.locator('[data-t="moves"]').click(); await ip.waitForTimeout(700);
  await noEnglish('AR.35 the Receive tab is fully in Arabic', ip, '#pane');
  await ip.evaluate(() => InstallerWarehouse.probe().then(ok => { if (ok) InstallerWarehouse.syncTab(); }));   // what the portal does once the section is allowed
  check('AR.36 the tab button follows the language', (await ip.locator('#tab-warehouse').textContent()) === 'المستودع', await ip.locator('#tab-warehouse').textContent());
  await ip.locator('[data-lang="en"]').click(); await ip.waitForTimeout(400);
  check('AR.37 switching to EN in the section returns English, left-to-right, and the tab button follows', (await ip.locator('#pane').getAttribute('dir')) === 'ltr' && /Receive/.test(await ip.locator('#pane').innerText()) && (await ip.locator('#tab-warehouse').textContent()) === 'Warehouse');
  const iErrs = iErr.filter(e => /Cannot read|is not defined|is not a function|SyntaxError/i.test(e));
  check('AR.38 no script errors (installer section)', iErrs.length === 0, iErr.slice(0, 3).join(' | '));
  await ictx.close();

  await browser.close(); await pg.end(false);
  const f = results.filter(x => !x.ok).length;
  console.log('V157 AR TOTAL ' + results.length + '  PASS ' + (results.length - f) + '  FAIL ' + f);
  process.exit(f ? 1 : 0);
})().catch(async e => { console.log('RESULT|FAIL|AR.99 script error|' + (e.stack || e.message)); try { await pg.end(false); } catch {} process.exit(1); });

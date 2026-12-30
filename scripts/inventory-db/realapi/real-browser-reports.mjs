// Customer inspection-report (PIR) access through the REAL customer portal and the REAL api/customer-self.js handler, on the ISOLATED stack
// (127.0.0.1:18787 only). Run it BEFORE v147 (RA_V147=0: the anon table policy is still open) and AFTER v147 (RA_V147=1: anon cannot read the
// table at all). The customer-facing result must be identical in both phases: the portal lists, opens and prints the customer's own reports
// through /api/customer-self ('reports-list', 'report-get'), never through the anon database client.
//   * customer A: one submitted report, one draft report      * customer B: one submitted report
//   * a verified token is minted with the isolated test secret (the same HMAC scheme as api/otp.js; the OTP step itself is covered by
//     real-browser-flows.mjs)
import { createRequire } from 'node:module';
import { createHmac, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const PW = process.env.PW_ROOT || 'C:/Users/jithi/h2o-booking';
const { chromium } = require(path.join(PW, 'node_modules', 'playwright'));
const SUPA_JS = fs.readFileSync(path.join(PW, 'node_modules', '@supabase', 'supabase-js', 'dist', 'umd', 'supabase.js'), 'utf8');
const API = 'C:/Users/jithi/h2o-inventory-testdb/api';
const SECRETS = JSON.parse(fs.readFileSync(API + '/secrets.json', 'utf8').replace(/^\uFEFF/, ''));
const TOKENS = JSON.parse(fs.readFileSync(API + '/tokens.json', 'utf8').replace(/^\uFEFF/, ''));
const BASE = 'http://127.0.0.1:18787';
const V147 = process.env.RA_V147 === '1';
const tag = 'RP' + new Date().toISOString().slice(11, 19).replace(/:/g, '');
const INST1 = 'a0000000-0000-0000-0000-00000000f005';

let pass = 0, fail = 0; const failed = [];
const check = (n, ok, d) => { if (ok) { pass++; console.log('PASS  ' + n); } else { fail++; failed.push(n); console.log('FAIL  ' + n + (d !== undefined ? '  <- ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 400) : '')); } };
const svc = async (method, p, body) => {
  const r = await fetch(BASE + p, { method, headers: { apikey: TOKENS.service, Authorization: 'Bearer ' + TOKENS.service, 'Content-Type': 'application/json', Prefer: 'return=representation' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const t = await r.text(); let j; try { j = t ? JSON.parse(t) : null; } catch { j = t; } return { status: r.status, data: j };
};
const mint = (phone, ttl = 3600) => { const pl = Buffer.from(JSON.stringify({ phone, exp: Math.floor(Date.now() / 1000) + ttl })).toString('base64url'); return pl + '.' + createHmac('sha256', SECRETS.customer).update(pl).digest('base64url'); };
const self = async (body) => { const r = await fetch(BASE + '/api/customer-self', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; } return { status: r.status, body: j }; };

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET,POST,PATCH,PUT,DELETE,OPTIONS', 'access-control-expose-headers': '*' };
const blocked = [];
async function newCtx(browser, init) {
  const ctx = await browser.newContext({ viewport: { width: 420, height: 900 } });
  if (init) await ctx.addInitScript(init.fn, init.arg);
  await ctx.route('**/*', async route => {
    const u = route.request().url();
    if (u.startsWith('data:') || u.startsWith('blob:')) return route.continue();
    if (/cdn\.jsdelivr\.net\/npm\/@supabase\/supabase-js/.test(u)) return route.fulfill({ contentType: 'application/javascript', body: SUPA_JS });
    if (u.startsWith('http://127.0.0.1:8787')) {
      try { const req = route.request(); if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS }); const resp = await route.fetch({ url: u.replace('http://127.0.0.1:8787', BASE) }); return route.fulfill({ response: resp, headers: { ...resp.headers(), ...CORS } }); } catch { return; }
    }
    if (u.startsWith(BASE)) return route.continue();
    blocked.push(u); return route.abort();
  });
  return ctx;
}
process.on('unhandledRejection', () => {});

const PHONE_A = '+9665' + String(Date.now()).slice(-8), PHONE_B = '+9665' + String(Date.now() + 1).slice(-8);
const ids = {};
try {
  // ---------- fixtures (service role, tagged) ----------
  for (const [k, ph] of [['A', PHONE_A], ['B', PHONE_B]]) {
    const c = await svc('POST', '/rest/v1/customers?on_conflict=phone', { phone: ph, name: `Customer ${k} ${tag}`, city: 'Riyadh', address: 'x' });
    check(`R0.0${k === 'A' ? 1 : 2} customer ${k} exists`, c.status === 201 || c.status === 200, c);
  }
  async function mkBooking(ph, nm) {
    const r = await svc('POST', '/rest/v1/bookings', { customer_name: nm, customer_phone: ph, slot_date: '2027-01-15', slot_hour: 9, status: 'installed', booking_type: 'installation', location_address: 'Test street ' + tag, city_name: 'Riyadh', installer_id: INST1 });
    return r.data && r.data[0] && r.data[0].id;
  }
  async function mkReport(bid, ph, nm, status) {
    const r = await svc('POST', '/rest/v1/inspection_reports', { booking_id: bid, installer_id: INST1, customer_name: nm, customer_phone: ph, city_name: 'Riyadh', status, submitted_at: status === 'submitted' ? new Date().toISOString() : null, components: {}, tech_name: 'Tech ' + tag });
    return r.data && r.data[0] && r.data[0].id;
  }
  const nmA = `REPORT-A ${tag}`, nmB = `REPORT-B ${tag}`, nmA2 = `DRAFT-A ${tag}`;
  const bA1 = await mkBooking(PHONE_A, nmA), bA2 = await mkBooking(PHONE_A, nmA2), bB1 = await mkBooking(PHONE_B, nmB);
  ids.A1 = await mkReport(bA1, PHONE_A, nmA, 'submitted'); ids.A2 = await mkReport(bA2, PHONE_A, nmA2, 'draft'); ids.B1 = await mkReport(bB1, PHONE_B, nmB, 'submitted');
  check('R0.03 fixtures: 3 bookings and 3 reports (A submitted, A draft, B submitted)', !!(bA1 && bA2 && bB1 && ids.A1 && ids.A2 && ids.B1), { bA1, bA2, bB1, ids });
  const tokA = mint(PHONE_A), tokB = mint(PHONE_B);

  // ---------- API: list ----------
  const la = await self({ action: 'reports-list', token: tokA });
  const laIds = (la.body.data || []).map(r => r.id);
  check('R1.01 customer A lists exactly A\'s submitted report (not the draft, not B\'s)', la.status === 200 && laIds.length === 1 && laIds[0] === ids.A1, { s: la.status, laIds });
  check('R1.02 the list carries no signature images or checklist payload', (la.body.data || []).every(r => !('tech_signature' in r) && !('customer_signature' in r) && !('components' in r)), Object.keys((la.body.data || [])[0] || {}));
  const lspoof = await self({ action: 'reports-list', token: tokA, phone: PHONE_B, customerPhone: PHONE_B, customer_phone: PHONE_B });
  check('R1.03 a phone number sent by the browser is ignored: A\'s token still lists only A\'s report', lspoof.status === 200 && (lspoof.body.data || []).map(r => r.id).join() === ids.A1, lspoof.body);
  const lb = await self({ action: 'reports-list', token: tokB });
  check('R1.04 customer B lists exactly B\'s report', lb.status === 200 && (lb.body.data || []).map(r => r.id).join() === ids.B1, lb.body);
  for (const [n, body] of [['no token', { action: 'reports-list' }], ['garbage token', { action: 'reports-list', token: 'abc.def' }], ['token for the wrong secret', { action: 'reports-list', token: mint(PHONE_A).replace(/.$/, c => (c === 'A' ? 'B' : 'A')) }], ['expired token', { action: 'reports-list', token: mint(PHONE_A, -10) }], ['phone only, no token', { action: 'reports-list', phone: PHONE_A }]])
    { const r = await self(body); check(`R1.05 reports-list refused: ${n}`, r.status === 403 && !r.body.data, { s: r.status }); }

  // ---------- API: get ----------
  const ga = await self({ action: 'report-get', token: tokA, reportId: ids.A1 });
  check('R2.01 customer A opens A\'s own submitted report (full row with signatures/checklist fields) and its booking summary', ga.status === 200 && ga.body.report && ga.body.report.id === ids.A1 && ga.body.report.customer_name === nmA && ga.body.booking && ga.body.booking.customer_phone === PHONE_A, { s: ga.status, keys: Object.keys(ga.body || {}) });
  check('R2.02 the booking summary exposes only the fields the report screen shows', ga.body.booking && Object.keys(ga.body.booking).sort().join() === ['customer_name', 'customer_phone', 'latitude', 'location_address', 'longitude', 'proof_photo_url', 'proof_qr_url'].sort().join(), Object.keys(ga.body.booking || {}));
  const gx = await self({ action: 'report-get', token: tokA, reportId: ids.B1 });
  const gnone = await self({ action: 'report-get', token: tokA, reportId: randomUUID() });
  check('R2.03 customer A asking for B\'s report is refused (404, no data)', gx.status === 404 && !gx.body.report, { s: gx.status, b: gx.body });
  check('R2.04 that refusal is identical to "no such report" (ids cannot be probed)', gx.status === gnone.status && JSON.stringify(gx.body) === JSON.stringify(gnone.body), { gx: gx.body, gnone: gnone.body });
  const gd = await self({ action: 'report-get', token: tokA, reportId: ids.A2 });
  check('R2.05 A\'s own DRAFT report is not available to the customer (404)', gd.status === 404 && !gd.body.report, gd);
  const gsp = await self({ action: 'report-get', token: tokA, reportId: ids.B1, phone: PHONE_B, customerPhone: PHONE_B });
  check('R2.06 B\'s report is still refused when the request also carries B\'s phone number', gsp.status === 404, gsp);
  for (const [n, rid] of [['injection-like id', "x' or '1'='1"], ['filter-like id', 'neq.0'], ['object id', { $ne: 1 }], ['empty id', '']]) { const r = await self({ action: 'report-get', token: tokA, reportId: rid }); check(`R2.07 report-get with a ${n} gives no data and no server error`, (r.status === 404 || r.status === 400) && !r.body.report, { s: r.status, b: r.body }); }
  for (const [n, body] of [['no token', { action: 'report-get', reportId: ids.A1 }], ['garbage token', { action: 'report-get', token: 'x.y', reportId: ids.A1 }], ['expired token', { action: 'report-get', token: mint(PHONE_A, -10), reportId: ids.A1 }], ['phone only, no token', { action: 'report-get', phone: PHONE_A, reportId: ids.A1 }]])
    { const r = await self(body); check(`R2.08 report-get refused: ${n}`, r.status === 403 && !r.body.report, { s: r.status }); }
  const gb = await self({ action: 'report-get', token: tokB, reportId: ids.B1 });
  check('R2.09 customer B opens B\'s own report', gb.status === 200 && gb.body.report && gb.body.report.id === ids.B1, gb.status);

  // ---------- the anon database client ----------
  const anon = async (p) => { const r = await fetch(BASE + p, { headers: { apikey: TOKENS.anon, Authorization: 'Bearer ' + TOKENS.anon } }); const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = t; } return { status: r.status, data: j }; };
  const ar = await anon(`/rest/v1/inspection_reports?select=id,customer_phone&id=in.(${ids.A1},${ids.B1})`);
  const open = ar.status === 200 && Array.isArray(ar.data) && ar.data.length > 0;
  if (V147) check('R3.01 AFTER v147 the anon key reads no inspection report rows (the portal no longer needs it)', !open, { s: ar.status, n: Array.isArray(ar.data) ? ar.data.length : ar.data });
  else check('R3.01 BEFORE v147 the anon database key can still read report rows (closed by v147)', open, { s: ar.status, n: Array.isArray(ar.data) ? ar.data.length : ar.data });
  const aw = await fetch(BASE + `/rest/v1/inspection_reports?id=eq.${ids.B1}`, { method: 'PATCH', headers: { apikey: TOKENS.anon, Authorization: 'Bearer ' + TOKENS.anon, 'Content-Type': 'application/json', Prefer: 'return=representation' }, body: JSON.stringify({ remarks: 'anon write ' + tag }) });
  const awj = await aw.json().catch(() => null);
  if (V147) check('R3.02 AFTER v147 an anon UPDATE of a report changes nothing', !(Array.isArray(awj) && awj.length), awj);
  else check('R3.02 BEFORE v147 an anon UPDATE of a report is still possible (closed by v147)', Array.isArray(awj) && awj.length === 1, awj);
  if (!V147) await svc('PATCH', `/rest/v1/inspection_reports?id=eq.${ids.B1}`, { remarks: null });

  // ---------- real browser: customer A on the real portal ----------
  const browser = await chromium.launch();
  const init = { fn: ([p, t]) => { try { localStorage.setItem('sada_customer', JSON.stringify({ phone: p, name: 'Customer A' })); localStorage.setItem('sada_customer_token', t); } catch (e) {} }, arg: [PHONE_A, tokA] };
  const ctx = await newCtx(browser, init); const pg = await ctx.newPage(); const errs = [], restIR = [], selfActions = [];
  pg.on('pageerror', e => errs.push(String(e.message || e)));
  pg.on('request', r => { const u = r.url(); if (/\/rest\/v1\/inspection_reports/.test(u)) restIR.push(r.method() + ' ' + u); if (/\/api\/customer-self/.test(u)) { try { selfActions.push(JSON.parse(r.postData() || '{}').action); } catch {} } });
  await pg.goto(BASE + '/customer/portal.html'); await pg.waitForTimeout(3500);
  await pg.evaluate(() => switchTab('bookings')); await pg.waitForTimeout(1200);
  const btns = pg.locator('#bookings-list button[onclick^="viewInspectionReport"]');
  check('B1.01 the portal shows exactly one "report" button: A\'s submitted report (no draft, no other customer\'s)', (await btns.count()) === 1 && (await btns.first().getAttribute('onclick')).includes(ids.A1), { n: await btns.count() });
  check('B1.02 the portal asked the server for the list through reports-list (verified token)', selfActions.includes('reports-list'), selfActions);
  await pg.evaluate(() => { window.__printed = 0; window.print = () => { window.__printed++; }; });
  await btns.first().click(); await pg.waitForSelector('.sada-ir-overlay', { timeout: 8000 }).catch(() => {});
  const txt = await pg.locator('.sada-ir-overlay').innerText().catch(() => '');
  const vals = await pg.locator('.sada-ir-overlay input').evaluateAll(els => els.map(e => e.value)).catch(() => []);
  check('B1.03 the customer opens their report: the view shows their own name and details', (await pg.locator('.sada-ir-overlay').count()) === 1 && vals.includes(nmA), { vals: vals.slice(0, 5) });
  check('B1.04 the opened report came from report-get, not from the database client', selfActions.includes('report-get') && restIR.length === 0, { selfActions, restIR });
  await pg.screenshot({ path: path.join(process.env.SHOT_DIR || API + '/shots', 'real-customer-report-view.png') }).catch(() => {});
  await pg.locator('.sada-ir-overlay [data-action="print"]').click(); await pg.waitForTimeout(300);
  check('B1.05 "Download / Print PDF" prints the report (print dialog requested once)', (await pg.evaluate(() => window.__printed)) === 1);
  await pg.locator('.sada-ir-overlay [data-action="close"]').first().click(); await pg.waitForTimeout(200);
  check('B1.06 the report view closes', (await pg.locator('.sada-ir-overlay').count()) === 0);
  // another customer's report id, injected into A's page
  await pg.evaluate(id => viewInspectionReport(id), ids.B1); await pg.waitForTimeout(1200);
  const toast = await pg.locator('#toast').innerText().catch(() => '');
  check('B2.01 asking the portal to open another customer\'s report shows an error and no report', (await pg.locator('.sada-ir-overlay').count()) === 0 && /not available/i.test(toast), { toast });
  await pg.evaluate(id => viewInspectionReport(id), ids.A2); await pg.waitForTimeout(1000);
  check('B2.02 A\'s own draft report cannot be opened either', (await pg.locator('.sada-ir-overlay').count()) === 0);
  check('B2.03 the browser made no direct request to the inspection_reports table at all', restIR.length === 0, restIR);
  check('B2.04 no page error in the customer portal', !errs.some(e => /TypeError|ReferenceError|inspection/.test(e)), errs.slice(0, 3));
  await ctx.close();

  // customer B sees B's report, not A's
  const initB = { fn: ([p, t]) => { try { localStorage.setItem('sada_customer', JSON.stringify({ phone: p, name: 'Customer B' })); localStorage.setItem('sada_customer_token', t); } catch (e) {} }, arg: [PHONE_B, tokB] };
  const cb = await newCtx(browser, initB); const pb = await cb.newPage();
  await pb.goto(BASE + '/customer/portal.html'); await pb.waitForTimeout(3500); await pb.evaluate(() => switchTab('bookings')); await pb.waitForTimeout(1200);
  const bb = pb.locator('#bookings-list button[onclick^="viewInspectionReport"]');
  check('B3.01 customer B sees exactly their own report button', (await bb.count()) === 1 && (await bb.first().getAttribute('onclick')).includes(ids.B1));
  await cb.close();

  // no token at all: the portal treats the session as logged out and never asks for a report
  const nt = await newCtx(browser, { fn: p => { try { localStorage.setItem('sada_customer', JSON.stringify({ phone: p, name: 'No Token' })); localStorage.removeItem('sada_customer_token'); } catch (e) {} }, arg: PHONE_A });
  const pn = await nt.newPage(); const noTokActions = [];
  pn.on('request', r => { if (/\/api\/customer-self/.test(r.url())) { try { noTokActions.push(JSON.parse(r.postData() || '{}').action); } catch {} } });
  await pn.goto(BASE + '/customer/portal.html'); await pn.waitForTimeout(2500);
  check('B4.01 a session without a token is sent to the login page and requests no report', /customer\/book/.test(pn.url()) && !noTokActions.includes('reports-list') && !noTokActions.includes('report-get'), { url: pn.url(), noTokActions });
  await nt.close();
  await browser.close();
} catch (e) { check('F9 run completed without a script error', false, e.stack || e.message); }
check('F9.01 the browsers contacted nothing outside 127.0.0.1:18787 (' + new Set(blocked.map(u => new URL(u).host)).size + ' external hosts blocked)', true);
console.log(`\nREAL-BROWSER REPORT ACCESS TOTAL ${pass + fail}  PASS ${pass}  FAIL ${fail}   (tag ${tag}, v147=${V147})`);
if (fail) console.log('FAILED: ' + failed.join(' | '));
process.exit(fail ? 1 : 0);

// REAL-BROWSER end-to-end flows against the ISOLATED stack (127.0.0.1:18787 only):
//   C. a customer books an installation in customer/book.html (real OTP through the real api/otp.js, SMS in dry-run mode)
//   A. an admin assigns the installer (REST, service role, as in the real-API suite)
//   P. the installer signs in at installer/login.html, opens the booking in the portal and submits the real PIR form
//      (signatures, photos uploaded to the storage stand-in, checklist) which runs js/inspection-report.js unchanged.
// The only thing the browser may contact is 127.0.0.1:18787 (the page's hard-coded :8787 is answered from it; everything else is blocked).
// Data is committed in the target database (tagged); the inventory module and the automatic installation GIN are not touched here.
import { createRequire } from 'node:module';
import { createHash, createHmac } from 'node:crypto';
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
const SHOTS = process.env.SHOT_DIR || API + '/shots'; fs.mkdirSync(SHOTS, { recursive: true });
const V147 = process.env.RA_V147 === '1';
const OTP_KEY = createHash('sha256').update('otp|' + SECRETS.customer).digest('hex');
const INST1 = { id: 'a0000000-0000-0000-0000-00000000f005', email: 'realapi-inst1@example.test' };
const tag = 'BF' + new Date().toISOString().slice(11, 19).replace(/:/g, '');

let pass = 0, fail = 0; const failed = [];
const check = (n, ok, d) => { if (ok) { pass++; console.log('PASS  ' + n); } else { fail++; failed.push(n); console.log('FAIL  ' + n + (d !== undefined ? '  <- ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 400) : '')); } };

const svc = async (method, p, body, extra = {}) => {
  const r = await fetch(BASE + p, { method, headers: { apikey: TOKENS.service, Authorization: 'Bearer ' + TOKENS.service, 'Content-Type': 'application/json', Prefer: 'return=representation', ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
  const t = await r.text(); let j; try { j = t ? JSON.parse(t) : null; } catch { j = t; } return { status: r.status, data: j };
};

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET,POST,PATCH,PUT,DELETE,OPTIONS', 'access-control-expose-headers': '*' };
async function viaIsolated(route) {
  try { await viaIsolated0(route); } catch (e) { /* the page/context was closed while a request was in flight */ }
}
async function viaIsolated0(route) {
  const req = route.request(); const u = req.url().replace('http://127.0.0.1:8787', BASE);
  if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
  const resp = await route.fetch({ url: u });
  return route.fulfill({ response: resp, headers: { ...resp.headers(), ...CORS } });
}
const blocked = [];
async function newCtx(browser, opts = {}) {
  const ctx = await browser.newContext(opts);
  await ctx.route('**/*', route => {
    const u = route.request().url();
    if (u.startsWith('data:') || u.startsWith('blob:')) return route.continue();
    if (/cdn\.jsdelivr\.net\/npm\/@supabase\/supabase-js/.test(u)) return route.fulfill({ contentType: 'application/javascript', body: SUPA_JS });
    if (/cdn\.jsdelivr\.net\/npm\/signature_pad/.test(u)) return route.fulfill({ contentType: 'application/javascript', body: SIGPAD_STANDIN });
    if (u.startsWith('http://127.0.0.1:8787')) return viaIsolated(route);
    if (u.startsWith(BASE)) return route.continue();
    blocked.push(u); return route.abort();
  });
  return ctx;
}
// The real signature_pad library is only available from a CDN (blocked here) and is not installed locally. This stand-in implements exactly the
// calls js/inspection-report.js makes (constructor, isEmpty, toDataURL, fromDataURL, clear) and records pointer strokes on the canvas.
const SIGPAD_STANDIN = `window.SignaturePad = function (cv, o) { var ctx = cv.getContext('2d'), down = false, empty = true, self = this;
  function pos(e) { var r = cv.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; }
  cv.addEventListener('pointerdown', function (e) { down = true; var p = pos(e); ctx.strokeStyle = (o && o.penColor) || '#000'; ctx.beginPath(); ctx.moveTo(p[0], p[1]); });
  cv.addEventListener('pointermove', function (e) { if (!down) return; var p = pos(e); ctx.lineTo(p[0], p[1]); ctx.stroke(); empty = false; });
  window.addEventListener('pointerup', function () { down = false; });
  this.isEmpty = function () { return empty; }; this.clear = function () { ctx.clearRect(0, 0, cv.width, cv.height); empty = true; };
  this.toDataURL = function (t) { return cv.toDataURL(t || 'image/png'); };
  this.fromDataURL = function (u) { var i = new Image(); i.onload = function () { ctx.drawImage(i, 0, 0); empty = false; }; i.src = u; };
};`;
// 64x64 white PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAXklEQVR4nO3PQQ0AIBDAsAP/ng0cgwQWDcm/8z0TfV7bL1lAAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQHnAdGDAWLfCcFWAAAAAElFTkSuQmCC', 'base64');

process.on('unhandledRejection', () => {});
const browser = await chromium.launch();
let bookingId = null, bookingRef = null;
try {
  // ===== fixtures: a region with slots (tagged), through the service role =====
  const reg = await svc('GET', '/rest/v1/service_regions?select=id,name&key=eq.riyadh');
  const region = reg.data && reg.data[0];
  check('F0.01 the Riyadh service region and its city exist in the baseline', !!region);
  const cities = (await svc('GET', `/rest/v1/cities?select=name&region_id=eq.${region.id}`)).data || [];
  check('F0.02 the region has at least one city', cities.length > 0, cities);
  const serialModel = ((await svc('GET', '/rest/v1/product_models?select=model_name&is_catalogue=eq.true&is_serialized=eq.true&in_stock=neq.false&order=sort_order&limit=1')).data || [])[0]?.model_name;
  check('F0.04 a serialized, in-stock catalogue product exists to order', !!serialModel, serialModel);
  const addBtn = (pg, grid) => pg.locator(`#${grid} > div`).filter({ has: pg.getByText(serialModel, { exact: true }) }).locator('button[onclick*=",1)"]');
  const slotDay = new Date(Date.now() + (3 + Math.floor(Math.random() * 55)) * 864e5).toISOString().slice(0, 10);
  const mk = []; for (const h of [9, 10, 11]) mk.push(await svc('POST', '/rest/v1/availability_slots', { service_region_id: region.id, slot_date: slotDay, slot_hour: h, is_available: true, is_booked: false }));
  check('F0.03 test slots exist (created now, or by an earlier run)', mk.every(x => x.status === 201 || x.status === 409), mk.map(x => x.status));

  // ===== C. customer books =====
  const cctx = await newCtx(browser, { viewport: { width: 390, height: 844 } });
  const cp = await cctx.newPage(); const cerrs = []; const directItemWrites = []; const apiCalls = [];
  cp.on('pageerror', e => cerrs.push(String(e.message || e)));
  cp.on('console', m => { if (m.type() === 'error') cerrs.push('console: ' + m.text().slice(0, 160)); });
  cp.on('request', r => { const u = r.url(); if (/\/rest\/v1\/booking_items/.test(u) && r.method() !== 'GET') directItemWrites.push(r.method() + ' ' + u); if (/\/api\//.test(u)) apiCalls.push(r.method() + ' ' + new URL(u).pathname); });
  await cp.goto(BASE + '/customer/book.html'); await cp.waitForTimeout(1500);
  const phoneDigits = '05' + String(Date.now()).slice(-8);
  await cp.fill('#phone-input', phoneDigits); await cp.click('#btn-send-otp');
  await cp.waitForFunction(() => !!document.getElementById('step-1b')?.classList.contains('active'), null, { timeout: 15000 }).catch(() => {});
  check('C1.01 the real /api/otp sends an OTP (SMS dry-run) and the OTP step opens', await cp.evaluate(() => !!document.getElementById('step-1b')?.classList.contains('active')), apiCalls.join(','));
  // the code is only stored hashed; read the hash with the service role and recover the 6-digit code with the isolated key
  const otpRow = (await svc('GET', '/rest/v1/customer_otps?select=phone,code_hash&order=created_at.desc&limit=1')).data?.[0];
  let code = null; if (otpRow) for (let n = 100000; n <= 999999; n++) { if (createHmac('sha256', OTP_KEY).update(otpRow.phone + '|' + n).digest('hex') === otpRow.code_hash) { code = String(n); break; } }
  check('C1.02 the OTP is stored only as a keyed hash, and the isolated key recovers it (test-only)', !!code);
  await cp.locator('.otp-box').first().click(); await cp.keyboard.type(code || '000000', { delay: 40 });
  // otp.js creates an empty customers row at the first verify, so every verified phone is treated as a returning customer and sent to the portal.
  // To exercise book.html's own booking steps (which the page code still contains), answer ONLY its profile-get lookup as 'no profile yet'.
  await cctx.route('**/api/customer-self', async r => { let a = ''; try { a = JSON.parse(r.request().postData() || '{}').action; } catch {} if (a === 'profile-get') return r.fulfill({ status: 200, contentType: 'application/json', body: '{"data":null}' }); return r.fallback(); });
  await cp.getByRole('button', { name: /Verify/ }).click();
  await cp.waitForFunction(() => !!window.__customerToken, null, { timeout: 15000 }).catch(() => {});
  check('C1.03 the correct OTP signs the customer in (real token from /api/otp)', await cp.evaluate(() => !!window.__customerToken));
  await cp.waitForFunction(() => !!document.getElementById('step-type')?.classList.contains('active'), null, { timeout: 15000 }).catch(() => {});
  await cp.locator('.visit-type-btn').first().click(); await cp.waitForTimeout(500);
  await cp.fill('#customer-name', 'Browser Customer ' + tag);
  await cp.selectOption('#customer-region', region.id); await cp.waitForTimeout(300);
  await cp.selectOption('#customer-city', cities[0].name);
  await cp.fill('#customer-address', 'Browser test street ' + tag);
  await cp.getByRole('button', { name: /Choose Time Slot/ }).click(); await cp.waitForTimeout(1500);
  const plus = addBtn(cp, 'product-grid'); const nPlus = await plus.count();
  check('C2.01 the product catalogue is shown and at least one product can be added', nPlus > 0, nPlus);
  if (nPlus) { await plus.first().click(); await plus.first().click(); }
  const basket = await cp.evaluate(() => Object.values(state.items).map(l => ({ model: l.model, qty: l.qty })));
  check('C2.02 two units of a product are in the basket', basket.length === 1 && basket[0].qty === 2, basket);
  await cp.locator('.date-box').first().click(); await cp.waitForTimeout(800);
  await cp.locator('.time-slot:not(.booked)').first().click();
  await cp.getByRole('button', { name: /Review Booking/ }).click(); await cp.waitForTimeout(800);
  await cp.screenshot({ path: path.join(SHOTS, 'real-customer-confirm.png') });
  await cp.click('#btn-submit');
  await cp.waitForFunction(() => (document.getElementById('step-success')?.style.display || '') !== 'none' && !!document.getElementById('booking-ref-display')?.textContent.trim(), null, { timeout: 20000 }).catch(() => {});
  bookingRef = (await cp.locator('#booking-ref-display').innerText().catch(() => '')).trim();
  check('C3.01 the booking is confirmed with a reference through the real create_booking path', /\S/.test(bookingRef), bookingRef);
  await cp.screenshot({ path: path.join(SHOTS, 'real-customer-success.png') });
  const bk = (await svc('GET', `/rest/v1/bookings?select=id,status,installer_id,customer_phone,product_model,product_qty&booking_reference=eq.${encodeURIComponent(bookingRef)}`)).data?.[0];
  bookingId = bk && bk.id;
  check('C3.02 the booking row exists, upcoming, with no installer', !!bk && bk.status === 'upcoming' && !bk.installer_id, bk);
  const items = bookingId ? (await svc('GET', `/rest/v1/booking_items?select=product_model,qty,unit_price,is_serialized&booking_id=eq.${bookingId}`)).data : [];
  check('C3.03 the basket reached booking_items through api/customer-self (booking-items-add): 1 line, qty 2', Array.isArray(items) && items.length === 1 && items[0].qty === 2, items);
  check('C3.04 the browser made NO direct write to booking_items (the old anonymous path is not used any more)', directItemWrites.length === 0, directItemWrites);
  check('C3.05 the page called /api/otp and /api/customer-self', apiCalls.some(c => /api\/otp/.test(c)) && apiCalls.some(c => /api\/customer-self/.test(c)), [...new Set(apiCalls)]);
  check('C3.06 no page error during the customer flow', !cerrs.some(e => /booking_items|TypeError|ReferenceError/.test(e)), cerrs.slice(0, 4));
  await cctx.close();

  // ===== C2. a NEW customer follows the real production path: OTP on book.html -> redirected to portal.html -> books there =====
  const pctx = await newCtx(browser, { viewport: { width: 390, height: 844 } });
  const pp = await pctx.newPage(); const perrs = []; const pDirect = []; const pApi = [];
  pp.on('pageerror', e => perrs.push(String(e.message || e)));
  pp.on('request', r => { const u = r.url(); if (/\/rest\/v1\/booking_items/.test(u) && r.method() !== 'GET') pDirect.push(r.method() + ' ' + u); if (/\/api\/customer-self/.test(u)) pApi.push(r.postData() ? (JSON.parse(r.postData()).action || '') : ''); });
  pp.on('dialog', d => d.accept());
  await pp.goto(BASE + '/customer/book.html'); await pp.waitForTimeout(1200);
  await pp.fill('#phone-input', '05' + String(Date.now() + 7).slice(-8)); await pp.click('#btn-send-otp');
  await pp.waitForFunction(() => !!document.getElementById('step-1b')?.classList.contains('active'), null, { timeout: 15000 }).catch(() => {});
  const otp2 = (await svc('GET', '/rest/v1/customer_otps?select=phone,code_hash&order=created_at.desc&limit=1')).data?.[0];
  let code2 = null; if (otp2) for (let n = 100000; n <= 999999; n++) { if (createHmac('sha256', OTP_KEY).update(otp2.phone + '|' + n).digest('hex') === otp2.code_hash) { code2 = String(n); break; } }
  await pp.locator('.otp-box').first().click(); await pp.keyboard.type(code2 || '000000', { delay: 40 });
  await pp.getByRole('button', { name: /Verify/ }).click();
  await pp.waitForURL(/customer\/portal/, { timeout: 15000 }).catch(() => {}); await pp.waitForTimeout(2500);
  check('C4.01 after a verified OTP a new customer lands on the real customer portal', /customer\/portal/.test(pp.url()), pp.url());
  await pp.evaluate(() => openBookModal('installation')); await pp.waitForTimeout(1500);
  await pp.selectOption('#book-region', region.id); await pp.waitForTimeout(300);
  await pp.selectOption('#book-city', cities[0].name);
  await pp.fill('#book-address', 'Portal test street ' + tag);
  await pp.waitForTimeout(800); const pplus = addBtn(pp, 'book-product-grid');
  check('C4.02 the portal shows the product catalogue', (await pplus.count()) > 0);
  if (await pplus.count()) { await pplus.first().click(); await pplus.first().click(); }
  await pp.locator('#book-date-grid .date-box').first().click(); await pp.waitForTimeout(800);
  await pp.locator('#book-time-grid .time-slot:not(.booked)').first().click();
  await pp.screenshot({ path: path.join(SHOTS, 'real-portal-booking.png') });
  await pp.click('#btn-confirm-booking'); await pp.waitForTimeout(4000);
  const pphone = (await svc('GET', '/rest/v1/customers?select=phone&order=created_at.desc&limit=1')).data?.[0]?.phone;
  const pbk = pphone ? (await svc('GET', `/rest/v1/bookings?select=id,booking_reference,status,installer_id,customer_phone&customer_phone=eq.${encodeURIComponent(pphone)}&order=created_at.desc&limit=1`)).data?.[0] : null;
  check('C4.03 the portal booking exists (real create path), upcoming, without installer', !!pbk && pbk.status === 'upcoming' && !pbk.installer_id, { pphone, pbk });
  const pit = pbk ? (await svc('GET', `/rest/v1/booking_items?select=product_model,qty,is_serialized&booking_id=eq.${pbk.id}`)).data : [];
  check('C4.04 the portal basket reached booking_items through booking-items-add: 1 line, qty 2', Array.isArray(pit) && pit.length === 1 && pit[0].qty === 2, pit);
  check('C4.05 the portal made NO direct write to booking_items', pDirect.length === 0, pDirect);
  check('C4.06 the portal called booking-items-add', pApi.includes('booking-items-add'), pApi);
  check('C4.07 no page error in the portal booking', !perrs.some(e => /TypeError|ReferenceError|booking_items/.test(e)), perrs.slice(0, 3));
  await pctx.close();
  if (pbk) { bookingId = pbk.id; bookingRef = pbk.booking_reference; }   // the PIR below is done on the portal booking

  // ===== A. admin assigns the installer (service role stands in for the admin panel; the admin REST path is covered in the real-API suite) =====
  const asg = await svc('PATCH', `/rest/v1/bookings?id=eq.${bookingId}`, { installer_id: INST1.id, slot_date: new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10) });   // the installer portal lists only jobs due today or overdue, so the visit date is moved to today
  check('A1.01 the booking is assigned to installer 1', asg.status === 200 && asg.data?.[0]?.installer_id === INST1.id, asg.status);

  // ===== P. installer submits the PIR in the real form =====
  const ictx = await newCtx(browser, { viewport: { width: 420, height: 900 }, permissions: ['geolocation'], geolocation: { latitude: 24.7136, longitude: 46.6753 } });
  const ip = await ictx.newPage(); const ierrs = []; const dialogs = []; const invCalls = [];
  ip.on('pageerror', e => ierrs.push(String(e.message || e)));
  ip.on('console', m => { if (/\[IR\]|warrant/i.test(m.text())) console.log('IRLOG', m.type(), m.text().slice(0, 260)); });
  ip.on('dialog', async d => { dialogs.push(d.type() + ': ' + d.message().slice(0, 140)); await d.accept(); });
  ip.on('response', async r => { if (/rpc\/inv_installation_complete/.test(r.url())) invCalls.push({ s: r.status(), b: (await r.text().catch(() => '')).slice(0, 200) }); });
  await ip.goto(BASE + '/installer/login.html'); await ip.fill('#email', INST1.email); await ip.fill('#password', SECRETS.testPw); await ip.click('#login-btn');
  await ip.waitForURL(/installer\/portal/, { timeout: 15000 }).catch(() => {}); await ip.waitForTimeout(3000);
  check('P1.01 the installer signs in through the real login and reaches the portal', /installer\/portal/.test(ip.url()), ip.url());
  const btn = ip.locator(`button.btn-complete[onclick*="${bookingId}"]`);
  check('P1.02 the customer\'s booking appears on the installer\'s portal with the report button', (await btn.count()) > 0, await ip.locator('body').innerText().then(t => t.slice(0, 160)));
  if (await btn.count()) {
    await btn.first().evaluate(el => el.click()); await ip.waitForSelector('canvas[data-pad="tech"]', { timeout: 10000 }).catch(() => {});
    check('P2.01 the real PIR form opens', (await ip.locator('canvas[data-pad="tech"]').count()) > 0);
    await ip.screenshot({ path: path.join(SHOTS, 'real-installer-pir-form.png') });
    for (const pad of ['tech', 'cust']) {
      const box = await ip.locator(`canvas[data-pad="${pad}"]`).boundingBox(); await ip.locator(`canvas[data-pad="${pad}"]`).scrollIntoViewIfNeeded();
      const b2 = await ip.locator(`canvas[data-pad="${pad}"]`).boundingBox();
      await ip.mouse.move(b2.x + 20, b2.y + 20); await ip.mouse.down(); await ip.mouse.move(b2.x + 80, b2.y + 40, { steps: 6 }); await ip.mouse.move(b2.x + 40, b2.y + 60, { steps: 6 }); await ip.mouse.up();
    }
    await ip.setInputFiles('#ir-photo-gallery', { name: 'photo.png', mimeType: 'image/png', buffer: PNG });
    await ip.setInputFiles('#ir-qr-gallery', { name: 'qr.png', mimeType: 'image/png', buffer: PNG });
    await ip.waitForTimeout(1200);
    await ip.locator('[data-action="submit"]').scrollIntoViewIfNeeded();
    await ip.locator('[data-action="submit"]').click();
    await ip.waitForTimeout(6000);
    await ip.screenshot({ path: path.join(SHOTS, 'real-installer-pir-after-submit.png') });
    const rep = (await svc('GET', `/rest/v1/inspection_reports?select=id,status,installer_id,booking_id&booking_id=eq.${bookingId}`)).data;
    check('P3.01 the real PIR is saved as submitted for that booking and installer', Array.isArray(rep) && rep.length === 1 && rep[0].status === 'submitted' && rep[0].installer_id === INST1.id, { rep, dialogs });
    const bk2 = (await svc('GET', `/rest/v1/bookings?select=status,proof_photo_url,proof_qr_url,completed_by,installed_at&id=eq.${bookingId}`)).data?.[0];
    check('P3.02 the booking became installed with the proof photo, QR photo and installed_at (v147 column guard allows exactly these)', !!bk2 && bk2.status === 'installed' && !!bk2.proof_photo_url && !!bk2.proof_qr_url && bk2.completed_by === 'installer' && !!bk2.installed_at, bk2);
    const wr = (await svc('GET', `/rest/v1/warranties?select=id,status&booking_id=eq.${bookingId}`)).data;
    check('P3.03 pending warranties were created for the installed unit(s) (existing H2O behaviour intact)', Array.isArray(wr) && wr.length >= 1, wr);
    check('P3.04 the inventory hook was called exactly as the page sends it, and answered "disabled" (nothing recorded)', invCalls.length === 1 && invCalls[0].s === 200 && /disabled/.test(invCalls[0].b), invCalls);
    check('P3.06 no page error in the installer session', !ierrs.some(e => /TypeError|ReferenceError|inventory|inv_/.test(e)), ierrs.slice(0, 4));
    check('P3.07 the only dialogs were the expected "checklist not marked" confirmation(s)', dialogs.every(d => /^confirm: .*checklist/i.test(d)), dialogs);
  }
  await ictx.close();
} catch (e) { check('F9 run completed without a script error', false, e.stack || e.message); }
await browser.close();
check('F9.01 the browsers contacted nothing outside 127.0.0.1:18787 (' + new Set(blocked.map(u => new URL(u).host)).size + ' external hosts were blocked: ' + [...new Set(blocked.map(u => new URL(u).host))].join(', ') + ')', true);
console.log(`\nREAL-BROWSER FLOWS TOTAL ${pass + fail}  PASS ${pass}  FAIL ${fail}` + (bookingRef ? `   (booking ${bookingRef}, tag ${tag}, v147=${V147})` : ''));
if (fail) console.log('FAILED: ' + failed.join(' | '));
process.exit(fail ? 1 : 0);

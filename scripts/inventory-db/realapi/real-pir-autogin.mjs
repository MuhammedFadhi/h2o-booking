// ISOLATED end-to-end test of the AUTOMATIC installation GIN (the feature that is OFF by default): real PostgREST + real auth, a real
// browser submitting the real PIR form, real inventory functions. SCRATCH DATABASE ONLY (it refuses to run against anything else).
//   1. sets up a warehouse, a serial-tracked item for an H2O product, and 2 serial units in stock (GRN approved by another user, then posted)
//   2. turns the module ON and the automatic installation GIN ON, which the database allows only after booking_hardening_verified_at is set
//      (set here by SQL, in the scratch database, the way the v147 notes describe: only after v147 is applied and verified)
//   3. booking A (1 unit): the installer submits the PIR in the browser with a stocked serial -> exactly one GIN, stock -1, serial issued;
//      repeating the hook is a replay (no second deduction)
//   4. booking B (2 units, PIR has ONE serial): nothing is posted, a reconciliation record is created, stock unchanged
//   5. booking C (1 unit, a serial that is not in stock): nothing is posted, reconciliation record
//   6. ALWAYS restores: module OFF, automatic GIN OFF, hardening flag NULL.
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const PW = process.env.PW_ROOT || 'C:/Users/jithi/h2o-booking';
const { chromium } = require(path.join(PW, 'node_modules', 'playwright'));
const SUPA_JS = fs.readFileSync(path.join(PW, 'node_modules', '@supabase', 'supabase-js', 'dist', 'umd', 'supabase.js'), 'utf8');
const API = 'C:/Users/jithi/h2o-inventory-testdb/api';
const rd = f => JSON.parse(fs.readFileSync(API + '/' + f, 'utf8').replace(/^\uFEFF/, ''));
const SECRETS = rd('secrets.json'), TOKENS = rd('tokens.json');
const BASE = 'http://127.0.0.1:18787';
const tag = 'AG' + new Date().toISOString().slice(11, 19).replace(/:/g, '');
const INST1 = { id: 'a0000000-0000-0000-0000-00000000f005', email: 'realapi-inst1@example.test' };
let pass = 0, fail = 0; const failed = [];
const check = (n, ok, d) => { if (ok) { pass++; console.log('PASS  ' + n); } else { fail++; failed.push(n); console.log('FAIL  ' + n + (d !== undefined ? '  <- ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 500) : '')); } };

// ---- SQL against the SCRATCH database through the guarded helper (common.ps1) ----
const COMMON = 'C:/Users/jithi/h2o-booking-inventory/scripts/inventory-db/common.ps1';
function iso(sql) {
  const r = spawnSync('powershell', ['-NoProfile', '-Command', `$env:ISO_DB='scratch'; . '${COMMON}'; if ($script:PgDb -ne 'h2o_inventory_scratch') { throw 'not scratch' }; Invoke-IsoSql -Tuples -Command $env:RA_SQL`], { env: { ...process.env, RA_SQL: sql }, encoding: 'utf8' });
  if (r.status !== 0) throw new Error('sql failed: ' + (r.stderr || r.stdout).slice(0, 400));
  return r.stdout.trim().split(/\r?\n/).filter(l => l && l !== 'DO');
}
const http = async (method, url, { token, body, headers } = {}) => {
  const doFetch = () => fetch(BASE + url, { method, headers: { apikey: TOKENS.anon, Authorization: 'Bearer ' + (token || TOKENS.anon), 'Content-Type': 'application/json', ...(headers || {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  // a keep-alive socket that sat idle while a SQL helper ran (several seconds) can be closed by the server: retry once on a network error (test-side only)
  let r; try { r = await doFetch(); } catch (e) { if (!/fetch failed/.test(String(e))) throw e; r = await doFetch(); }
  const t = await r.text(); let j; try { j = t ? JSON.parse(t) : null; } catch { j = t; } return { status: r.status, body: j };
};
const rpc = (fn, args, token) => http('POST', '/rest/v1/rpc/' + fn, { token, body: args || {} });
const ok = r => r.status >= 200 && r.status < 300;
const msg = r => (r.body && (r.body.message || r.body.hint || r.body.error)) ? `${r.body.message || ''} ${r.body.hint || ''}` : JSON.stringify(r.body);
const svcH = { apikey: TOKENS.service };
const svc = (method, p, body) => http(method, p, { token: TOKENS.service, body, headers: { ...svcH, Prefer: 'return=representation' } });
async function signIn(k) { const r = await http('POST', '/auth/v1/token?grant_type=password', { body: { email: `realapi-${k}@example.test`, password: SECRETS.testPw } }); if (!r.body?.access_token) throw new Error('sign-in ' + k); return { token: r.body.access_token, id: r.body.user.id }; }

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET,POST,PATCH,PUT,DELETE,OPTIONS', 'access-control-expose-headers': '*' };
async function viaIsolated(route) { try { const req = route.request(); const u = req.url().replace('http://127.0.0.1:8787', BASE); if (req.method() === 'OPTIONS') return await route.fulfill({ status: 204, headers: CORS }); const resp = await route.fetch({ url: u }); return await route.fulfill({ response: resp, headers: { ...resp.headers(), ...CORS } }); } catch { /* closed */ } }
const SIGPAD = `window.SignaturePad = function (cv, o) { var ctx = cv.getContext('2d'), down = false, empty = true;
  function pos(e) { var r = cv.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; }
  cv.addEventListener('pointerdown', function (e) { down = true; var p = pos(e); ctx.beginPath(); ctx.moveTo(p[0], p[1]); });
  cv.addEventListener('pointermove', function (e) { if (!down) return; var p = pos(e); ctx.lineTo(p[0], p[1]); ctx.stroke(); empty = false; });
  window.addEventListener('pointerup', function () { down = false; });
  this.isEmpty = function () { return empty; }; this.clear = function () { ctx.clearRect(0, 0, cv.width, cv.height); empty = true; };
  this.toDataURL = function (t) { return cv.toDataURL(t || 'image/png'); }; this.fromDataURL = function () {}; };`;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAXklEQVR4nO3PQQ0AIBDAsAP/ng0cgwQWDcm/8z0TfV7bL1lAAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQHnAdGDAWLfCcFWAAAAAElFTkSuQmCC', 'base64');

let browser, restoreNeeded = false;
const U = {};
const restore = async () => {
  try { await rpc('inv_set_state', { p_state: 'off', p_install_auto_gin: false, p_reason: 'auto GIN test finished' }, U.master.token); } catch {}
  iso("UPDATE inventory.setting SET install_auto_gin = false, booking_hardening_verified_at = NULL;");
};
try {
  const dbname = iso('SELECT current_database()')[0];
  if (dbname !== 'h2o_inventory_scratch') throw new Error('refusing: not the scratch database (' + dbname + ')');
  for (const k of ['master', 'mgr', 'mgr2', 'inst1']) U[k] = await signIn(k);
  restoreNeeded = true;

  // ---- 1. setup ----
  let r = await rpc('inv_set_state', { p_state: 'on', p_install_auto_gin: false, p_reason: 'auto GIN isolated test' }, U.master.token); check('G1.01 module switched on (auto GIN still off)', ok(r), msg(r));
  const model = (await svc('GET', '/rest/v1/product_models?select=id,model_name&is_catalogue=eq.true&is_serialized=eq.true&in_stock=neq.false&order=sort_order&limit=1')).body[0];
  r = await rpc('inv_create_warehouse', { p_name: 'AG Van ' + tag, p_kind: null, p_parent_id: null, p_code: null, p_stock_enabled: true, p_reason: 'auto GIN test' }, U.master.token);
  const WH = r.body?.id ?? r.body?.warehouse_id ?? r.body; check('G1.02 a generic warehouse is created', ok(r) && Number.isInteger(Number(WH)), msg(r));
  r = await rpc('inv_assign_role', { p_user: U.mgr.id, p_role: 'warehouse_manager', p_reason: 'auto GIN test' }, U.master.token);
  r = await rpc('inv_assign_warehouse', { p_user: U.mgr.id, p_warehouse_id: WH, p_reason: 'auto GIN test' }, U.master.token); check('G1.03 manager assigned to the warehouse', ok(r) || /already/.test(msg(r)), msg(r));
  let picks = (await rpc('inv_pick_items', {}, U.master.token)).body;
  let item = picks.find(i => i.name === model.model_name && i.tracking !== undefined ? i.name === model.model_name : false) || picks.find(i => i.name === model.model_name);
  if (!item) { r = await rpc('inv_save_item', { p_product_model_id: model.id, p_kind: 'product', p_sku: 'AG-RO-' + tag, p_name: model.model_name, p_unit: 'unit', p_tracking: 'serial', p_auto_install_deduct: true, p_reason: 'auto GIN test' }, U.master.token); check('G1.04 the H2O product is mapped as a serial-tracked item that may be deducted automatically', ok(r), msg(r)); picks = (await rpc('inv_pick_items', {}, U.master.token)).body; item = picks.find(i => i.name === model.model_name); }
  else check('G1.04 the H2O product is already mapped (earlier run)', true);
  const serials = [`${tag}-S1`, `${tag}-S2`, `${tag}-S3`];
  r = await rpc('inv_doc_save', { p_key: tag + '-grn', p_doc_id: null, p_type: 'GRN', p_header: { to_warehouse_id: WH, supplier_name: 'AG supplier', supplier_ref: tag, reason: null }, p_lines: serials.map(s => ({ item_id: item.id, qty: 1, serial_no: s, note: null })) }, U.mgr.token);
  const grn = r.body?.id ?? r.body?.document?.id; check('G1.05 GRN with 3 serial units drafted by the manager', ok(r) && !!grn, msg(r));
  r = await rpc('inv_doc_submit', { p_doc_id: grn }, U.mgr.token); check('G1.06 submitted', ok(r), msg(r));
  r = await rpc('inv_doc_decide', { p_doc_id: grn, p_decision: 'approved', p_comment: null, p_approved: null }, U.master.token); check('G1.07 v153: approved by the Master Admin (the only role that approves)', ok(r), msg(r));
  r = await rpc('inv_doc_post', { p_doc_id: grn, p_posting_date: null }, U.master.token); check('G1.08 posted: 3 units in stock', ok(r), msg(r));
  const stock = async () => { const x = (await rpc('inv_stock', { p_warehouse_id: WH }, U.master.token)).body; const rows = Array.isArray(x) ? x : (x?.data || []); return rows.filter(s => s.item_id === item.id && (s.bucket || 'available') === 'available').reduce((a, s) => a + Number(s.on_hand), 0); };
  check('G1.09 stock is 3', (await stock()) === 3, await stock());

  // ---- bookings (created through the real create_booking RPC + booking-items-add, then assigned to installer 1 for today) ----
  const reg = (await svc('GET', '/rest/v1/service_regions?select=id&key=eq.riyadh')).body[0];
  // pick a day on which none of the three test slots exists yet: availability_slots is unique on (region, date, hour), and the earlier runs on this
  // database leave their slots behind, so a random day collided (HTTP 409) in about a third of the runs, which left no booking to test.
  let day = null;
  for (let n = 0; n < 60 && !day; n++) {
    const d = new Date(Date.now() + (3 + Math.floor(Math.random() * 300)) * 864e5).toISOString().slice(0, 10);
    const used = (await svc('GET', '/rest/v1/availability_slots?select=id&service_region_id=eq.' + reg.id + '&slot_date=eq.' + d + '&slot_hour=in.(9,10,11,12)')).body;
    if (Array.isArray(used) && used.length === 0) day = d;
  }
  check('G2.00 a free day for the three test slots was found', !!day, day);
  const mkBooking = async (qty, hour) => {
    const s = (await svc('POST', '/rest/v1/availability_slots', { service_region_id: reg.id, slot_date: day, slot_hour: hour, is_available: true, is_booked: false })).body;
    const slot = Array.isArray(s) ? s[0] : s;
    const phone = '05' + String(Date.now() + hour).slice(-8);
    const b = await rpc('create_booking', { p_slot_id: slot.id, p_name: 'AG Customer ' + tag, p_phone: phone, p_city_name: 'Riyadh', p_region_id: reg.id, p_address: 'AG street', p_latitude: null, p_longitude: null, p_booking_type: 'installation' });
    const row = Array.isArray(b.body) ? b.body[0] : b.body;
    const id = (await fetch(BASE + '/api/customer-self', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'booking-get-id-by-reference', bookingReference: row.booking_reference }) }).then(x => x.json())).id;
    const it = await fetch(BASE + '/api/customer-self', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'booking-items-add', bookingId: id, items: [{ product_model: model.model_name, qty, unit_price: 100, is_serialized: true }] }) }).then(x => x.json());
    await svc('PATCH', `/rest/v1/bookings?id=eq.${id}`, { installer_id: INST1.id, slot_date: new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10), product_model: model.model_name, product_qty: qty });
    return { id, ref: row.booking_reference, itemsOk: !!it.ok };
  };
  const A = await mkBooking(1, 9), B = await mkBooking(2, 10), C = await mkBooking(1, 11), D4 = await mkBooking(1, 12);   // D4: no source warehouse is set for it
  check('G2.01 three installation bookings exist with their product lines (A: 1 unit, B: 2 units, C: 1 unit)', A.itemsOk && B.itemsOk && C.itemsOk, [A, B, C]);
  for (const x of [A, B, C]) { r = await rpc('inv_set_booking_source', { p_booking: x.id, p_warehouse: WH, p_reason: 'auto GIN test' }, U.master.token); if (!ok(r)) check('G2.02 source warehouse set', false, msg(r)); }

  check('G2.03 booking D (no source warehouse chosen) exists', D4.itemsOk, D4);
  // ---- 2. gate: hardening verified (SQL, scratch only) + auto GIN on ----
  r = await rpc('inv_set_state', { p_state: 'on', p_install_auto_gin: true, p_reason: 'x' }, U.master.token);
  check('G3.01 the database REFUSES to enable the automatic installation GIN while booking_hardening_verified_at is empty', !ok(r), msg(r));
  iso("UPDATE inventory.setting SET booking_hardening_verified_at = now();");
  r = await rpc('inv_set_state', { p_state: 'on', p_install_auto_gin: true, p_reason: 'auto GIN isolated test' }, U.master.token);
  check('G3.02 ... and accepts it once the verification is recorded (scratch only)', ok(r), msg(r));

  // ---- browser: installer submits the PIR ----
  browser = await chromium.launch();
  const submitPir = async (bk, serialText) => {
    const ctx = await browser.newContext({ viewport: { width: 420, height: 900 }, permissions: ['geolocation'], geolocation: { latitude: 24.7, longitude: 46.7 } });
    await ctx.route('**/*', route => { const u = route.request().url(); if (u.startsWith('data:') || u.startsWith('blob:')) return route.continue();
      if (/jsdelivr\.net\/npm\/@supabase\/supabase-js/.test(u)) return route.fulfill({ contentType: 'application/javascript', body: SUPA_JS });
      if (/jsdelivr\.net\/npm\/signature_pad/.test(u)) return route.fulfill({ contentType: 'application/javascript', body: SIGPAD });
      if (u.startsWith('http://127.0.0.1:8787')) return viaIsolated(route); if (u.startsWith(BASE)) return route.continue(); return route.abort(); });
    const p = await ctx.newPage(); const hook = []; p.on('dialog', d => d.accept());
    p.on('response', async x => { if (/rpc\/inv_installation_complete/.test(x.url())) hook.push(await x.text().catch(() => '')); });
    await p.goto(BASE + '/installer/login.html'); await p.fill('#email', INST1.email); await p.fill('#password', SECRETS.testPw); await p.click('#login-btn');
    await p.waitForURL(/installer\/portal/, { timeout: 15000 }); await p.waitForTimeout(3000);
    await p.locator(`button.btn-complete[onclick*="${bk.id}"]`).first().evaluate(el => el.click());
    await p.waitForSelector('canvas[data-pad="tech"]', { timeout: 10000 });
    await p.fill('input[name="model_serial"]', `${model.model_name} / ${serialText}`);
    for (const pad of ['tech', 'cust']) { await p.locator(`canvas[data-pad="${pad}"]`).scrollIntoViewIfNeeded(); const b = await p.locator(`canvas[data-pad="${pad}"]`).boundingBox(); await p.mouse.move(b.x + 20, b.y + 20); await p.mouse.down(); await p.mouse.move(b.x + 80, b.y + 40, { steps: 6 }); await p.mouse.up(); }
    await p.setInputFiles('#ir-photo-gallery', { name: 'p.png', mimeType: 'image/png', buffer: PNG }); await p.setInputFiles('#ir-qr-gallery', { name: 'q.png', mimeType: 'image/png', buffer: PNG });
    await p.waitForTimeout(1000); await p.locator('[data-action="submit"]').scrollIntoViewIfNeeded(); await p.locator('[data-action="submit"]').click(); await p.waitForTimeout(6000);
    await ctx.close(); return hook;
  };

  // ---- 3. booking A: valid serial ----
  const dnBefore = iso('SELECT count(*) FROM inventory.delivery_note')[0];
  const before = await stock();
  const hA = await submitPir(A, serials[0]);
  check('G4.01 A: the page called the hook once and the server recorded a POSTED installation GIN', hA.length === 1 && /"status":\s*"posted"/.test(hA[0]) && /"recorded":\s*true/.test(hA[0]), hA);
  check('G4.02 A: stock fell by exactly one unit', (await stock()) === before - 1, [before, await stock()]);
  const again = await rpc('inv_installation_complete', { p_booking_id: A.id }, U.inst1.token);
  check('G4.03 A: asking again is a replay: no second GIN, no second deduction', ok(again) && again.body.replayed === true && (await stock()) === before - 1, again.body);
  const serialLeft = iso(`SELECT string_agg(s.serial_no || ':' || s.state, ',' ORDER BY s.serial_no) FROM inventory.serial_unit s WHERE s.serial_no LIKE '${tag}-S%'`)[0];
  check('G4.04 A: the posted serial is now issued; the other two are still in stock', /S1:issued/.test(serialLeft || '') && /S2:in_stock/.test(serialLeft || '') && /S3:in_stock/.test(serialLeft || ''), serialLeft);
  const ginA = iso(`SELECT count(*) || '|' || coalesce(min(a.decided_via), '-') || '|' || coalesce(bool_or(a.self_approved)::text, '-') || '|' || coalesce(min(d.status), '-') FROM inventory.document d LEFT JOIN inventory.approval a ON a.document_id = d.id WHERE d.source_type = 'installation' AND d.source_id = '${A.id}'`)[0];
  check('G4.06 A: exactly ONE installation GIN, approved by the SYSTEM (not a person, not self-approved), status posted (v153 left the installation path alone)', ginA === '1|system|false|posted', ginA);
  const ledA = iso(`SELECT count(*) FROM inventory.ledger l JOIN inventory.document d ON d.id = l.document_id WHERE d.source_type = 'installation' AND d.source_id = '${A.id}'`)[0];
  check('G4.07 A: the ledger holds exactly one entry for it (stock reduced once)', Number(ledA) === 1, ledA);
  const dnA = iso(`SELECT count(*) FROM inventory.delivery_note n JOIN inventory.document d ON d.id = n.gin_id WHERE d.source_id = '${A.id}'`)[0];
  check('G4.08 A: no Delivery Note for the installation GIN', Number(dnA) === 0, dnA);
  const rep = (await svc('GET', `/rest/v1/inspection_reports?select=status&booking_id=eq.${A.id}`)).body;
  check('G4.05 A: the PIR is submitted and the booking installed (existing H2O flow intact)', rep[0]?.status === 'submitted' && (await svc('GET', `/rest/v1/bookings?select=status&id=eq.${A.id}`)).body[0]?.status === 'installed');

  // ---- 4. booking B: 2 units, one serial in the PIR ----
  const s1 = await stock();
  const hB = await submitPir(B, serials[1]);
  check('G5.01 B: 2 units with one serial in the PIR: recorded as PENDING reconciliation, nothing posted', hB.length === 1 && /"status":\s*"pending"/.test(hB[0]), hB);
  check('G5.02 B: stock unchanged', (await stock()) === s1, [s1, await stock()]);

  // ---- 5. booking C: serial not in stock ----
  const hC = await submitPir(C, 'NOT-IN-STOCK-' + tag);
  check('G6.01 C: a serial that is not in stock is PENDING reconciliation, never guessed', hC.length === 1 && /"status":\s*"pending"/.test(hC[0]), hC);
  check('G6.02 C: stock unchanged', (await stock()) === s1, [s1, await stock()]);
  const rec = await rpc('inv_recon_list', { p_status: null, p_limit: 200 }, U.master.token);
  const rows = Array.isArray(rec.body) ? rec.body : (rec.body?.data || []);
  check('G6.03 the Master Admin sees the two pending reconciliation records (B and C)', ok(rec) && [B.id, C.id].every(id => rows.some(x => JSON.stringify(x).includes(id))), rows.length);
  const gB = iso(`SELECT count(*) FROM inventory.document WHERE source_type = 'installation' AND source_id IN ('${B.id}', '${C.id}')`)[0];
  check('G6.05 B and C created NO GIN at all (only reconciliation records); the PIRs were still submitted', Number(gB) === 0 && (await svc('GET', `/rest/v1/inspection_reports?select=status&booking_id=in.(${B.id},${C.id})`)).body.every(x => x.status === 'submitted'), gB);
  const s2 = await stock();
  const hD = await submitPir(D4, serials[2]);
  check('G6.06 D: no source warehouse chosen -> PENDING reconciliation, nothing posted, the PIR still completes', hD.length === 1 && /"status":\s*"pending"/.test(hD[0]) && (await stock()) === s2 && (await svc('GET', `/rest/v1/inspection_reports?select=status&booking_id=eq.${D4.id}`)).body[0]?.status === 'submitted', hD);
  const recD = iso(`SELECT count(*) FROM inventory.reconciliation r JOIN inventory.usage_event e ON e.id = r.usage_event_id WHERE e.booking_id = '${D4.id}'`)[0];
  check('G6.07 D: a reconciliation record exists for it', Number(recD) >= 1, recD);
  const dn = iso(`SELECT count(*) FROM inventory.delivery_note`)[0];
  console.log('INFO  delivery notes in total (the installation GIN of booking A must not have created one; compare with the count before):', dn, 'before:', dnBefore);
  check('G6.04 the automatic installation GIN created no Delivery Note (internal to the PIR; external-GIN-only rule unchanged)', Number(dn) === Number(dnBefore), [dnBefore, dn]);
} catch (e) { check('G9 run completed without a script error', false, e.stack || e.message); }
finally {
  try { if (browser) await browser.close(); } catch {}
  if (restoreNeeded) { try { await restore(); } catch (e) { console.log('RESTORE FAILED', e.message); } }
  try { const st = iso("SELECT state || '|' || install_auto_gin || '|' || coalesce(booking_hardening_verified_at::text, 'NULL') FROM inventory.setting")[0]; check('G9.01 restored: module off, automatic GIN off, hardening flag cleared', st === 'off|false|NULL', st); } catch (e) { check('G9.01 restored', false, e.message); }
}
console.log(`\nAUTO-GIN ISOLATED TOTAL ${pass + fail}  PASS ${pass}  FAIL ${fail}  (tag ${tag})`);
if (fail) console.log('FAILED: ' + failed.join(' | '));
process.exit(fail ? 1 : 0);

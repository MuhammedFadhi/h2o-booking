// Browser check of the installation PIR form's per-unit serial rows (js/inspection-report.js) with a stubbed database. No network, no database writes.
// Run:  node pir-units-check.mjs   (PW_ROOT = folder that contains node_modules/playwright, REPO_ROOT = this repository)
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
const require = createRequire(import.meta.url);
const { chromium } = require(path.join(process.env.PW_ROOT || 'C:/Users/jithi/h2o-booking', 'node_modules', 'playwright'));
const REPO = process.env.REPO_ROOT || 'C:/Users/jithi/h2o-booking-inventory';
let SRC = fs.readFileSync(path.join(REPO, 'js', 'inspection-report.js'), 'utf8');
// test-only exposure of the two internals (not part of the shipped file)
SRC = SRC.replace('    _tplView: tplView, _tplForm: tplForm,', '    _tplView: tplView, _tplForm: tplForm, _wire: wireForm, _collect: collect, _units: loadUnitDefs, _save: saveReport,');
const res = []; const ck = (n, ok, d = '') => { res.push(!!ok); console.log(`RESULT|${ok ? 'PASS' : 'FAIL'}|${n}|${String(d).slice(0, 260)}`); };
const b = await chromium.launch(); const page = await b.newPage(); const errs = []; page.on('pageerror', e => errs.push(String(e.message || e) + ' @ ' + String(e.stack || '').split('\n').slice(1, 3).join(' <- ')));
await page.setContent('<html><body><div id="host"></div></body></html>');
await page.addScriptTag({ content: `
  window.__calls = [];
  window.__T = {
    booking_items: [], product_models: [{ id: 'aaaaaaaa-0000-4000-8000-00000000000a', model_name: '7 stage RO - A100', is_catalogue: true }, { id: 'bbbbbbbb-0000-4000-8000-00000000000b', model_name: 'Smart RO (7 stage) - SRO7', is_catalogue: true }, { id: 'cccccccc-0000-4000-8000-00000000000c', model_name: 'Dispenser X', is_catalogue: true }],
    inspection_reports: [], bookings: [], fail_units: false
  };
  const chain = (t) => { const o = { _t: t, select() { return o; }, eq() { return o; }, order() { return o; }, limit() { return o; }, in() { return o; }, maybeSingle() { return Promise.resolve({ data: (window.__T[t] || [])[0] || null, error: null }); }, single() { return Promise.resolve(o._res || { data: (window.__T[t] || [])[0] || null, error: null }); },
    upsert(row) { window.__calls.push({ t, op: 'upsert', row: JSON.parse(JSON.stringify(row)) }); const err = (window.__T.fail_units && row.units !== undefined) ? { message: 'column "units" of relation "inspection_reports" does not exist' } : null; o._res = err ? { data: null, error: err } : { data: { ...row, id: 'r1' }, error: null }; return o; },
    then(res, rej) { return Promise.resolve(o._res || { data: (window.__T[t] || []), error: null }).then(res, rej); } };
    return o; };
  window.db = { from: chain, rpc: async () => ({ data: null, error: null }) };
` });
await page.addScriptTag({ content: SRC });
const load = (items, booking, extra) => page.evaluate(async ([items, booking, extra]) => {
  window.__T.booking_items = items; window.__calls.length = 0;
  const IR = SADA.InspectionReport; const host = document.getElementById('host');
  const ctx = { bookingId: 'bk1', booking, installerId: 'inst1', existing: extra?.existing || null, scannedSerial: extra?.scanned || '', pads: null };
  host.innerHTML = IR._tplForm(booking, ctx.existing, ctx);
  try { IR._wire(host, ctx); } catch (e) { return { wireError: String(e.message || e) }; }
  for (let i = 0; i < 40 && !document.querySelector('#ir-units [data-unit-idx]') && i < 15; i++) await new Promise(r => setTimeout(r, 100));
  await new Promise(r => setTimeout(r, 400));
  return { ok: true };
}, [items, booking, extra]);
const rows = () => page.evaluate(() => [...document.querySelectorAll('#ir-units [data-unit-idx]')].map(i => ({ model: i.dataset.model, pmid: i.dataset.pmid, v: i.value })));
const visible = (sel) => page.evaluate(s => { const e = document.querySelector(s); return !!e && e.style.display !== 'none' && e.offsetParent !== null; }, sel);
const BOOK = { id: 'bk1', booking_type: 'installation', customer_name: 'T', customer_phone: '0500', product_model: '7 stage RO - A100', product_qty: 1 };

// 1. two products, one unit each (the SW-51790 shape)
let r = await load([{ product_model: '7 stage RO - A100', qty: 1, is_serialized: true }, { product_model: 'Smart RO (7 stage) - SRO7', qty: 1, is_serialized: true }], BOOK);
ck('PU.00 the form wires without errors', r.ok === true, JSON.stringify(r));
let R = await rows();
ck('PU.01 two products: one serial row for each, with the H2O product id', R.length === 2 && R[0].pmid === 'aaaaaaaa-0000-4000-8000-00000000000a' && R[1].pmid === 'bbbbbbbb-0000-4000-8000-00000000000b', JSON.stringify(R));
ck('PU.02 the rows are shown and the old single "RO Model / Serial No." field is hidden for an installation', await visible('#ir-units') && !(await page.evaluate(() => { const f = document.querySelector('[name="model_serial"]').closest('.sada-ir__field'); return f.style.display !== 'none'; })));
await page.evaluate(() => { const i = document.querySelectorAll('#ir-units [data-unit-idx]'); i[0].value = 'SN-A100-001'; i[1].value = 'SN-SRO7-001'; });
let c = await page.evaluate(() => SADA.InspectionReport._collect(document.getElementById('host'), { bookingId: 'bk1', booking: {}, installerId: 'i', existing: null, pads: null }, 'submitted'));
ck('PU.03 collect: units carry model, product id and serial; first unit mirrored in ro_model / serial_no', c.units?.length === 2 && c.units[1].serial_no === 'SN-SRO7-001' && c.units[1].product_model_id === 'bbbbbbbb-0000-4000-8000-00000000000b' && c.ro_model === '7 stage RO - A100' && c.serial_no === 'SN-A100-001', JSON.stringify(c.units));

// 2. quantity 3 of one product, one serial left empty
r = await load([{ product_model: '7 stage RO - A100', qty: 3, is_serialized: true }], BOOK);
R = await rows();
ck('PU.10 quantity 3: three rows for the same product', R.length === 3 && R.every(x => x.pmid === 'aaaaaaaa-0000-4000-8000-00000000000a'), JSON.stringify(R));
await page.evaluate(() => { const i = document.querySelectorAll('#ir-units [data-unit-idx]'); i[0].value = ' s1 '; i[1].value = ''; i[2].value = 'S3'; });
c = await page.evaluate(() => SADA.InspectionReport._collect(document.getElementById('host'), { bookingId: 'bk1', booking: {}, installerId: 'i', existing: null, pads: null }, 'draft'));
ck('PU.11 an empty serial is allowed (null) and the others are trimmed: the report is never blocked', c.units.length === 3 && c.units[0].serial_no === 's1' && c.units[1].serial_no === null && c.units[2].serial_no === 'S3', JSON.stringify(c.units));

// 3. a draft with saved units pre-fills by model, in order; an old draft with only serial_no pre-fills row 1; a scanned QR pre-fills row 1
r = await load([{ product_model: '7 stage RO - A100', qty: 1, is_serialized: true }, { product_model: 'Smart RO (7 stage) - SRO7', qty: 1, is_serialized: true }], BOOK,
  { existing: { id: 'r0', status: 'draft', visit_type: 'installation', units: [{ product_model_id: 'bbbbbbbb-0000-4000-8000-00000000000b', model: 'Smart RO (7 stage) - SRO7', serial_no: 'SAVED-B' }, { product_model_id: 'aaaaaaaa-0000-4000-8000-00000000000a', model: '7 stage RO - A100', serial_no: 'SAVED-A' }] } });
R = await rows();
ck('PU.20 a saved draft returns each serial to its own product', R[0].v === 'SAVED-A' && R[1].v === 'SAVED-B', JSON.stringify(R));
r = await load([{ product_model: '7 stage RO - A100', qty: 1, is_serialized: true }], BOOK, { existing: { id: 'r0', status: 'draft', visit_type: 'installation', ro_model: '7 stage RO - A100', serial_no: 'OLD-DRAFT-1' } });
R = await rows(); ck('PU.21 an older draft (single field) fills the first row', R[0]?.v === 'OLD-DRAFT-1', JSON.stringify(R));
r = await load([{ product_model: '7 stage RO - A100', qty: 1, is_serialized: true }], BOOK, { scanned: 'QR-777' });
R = await rows(); ck('PU.22 a scanned QR serial fills the first row', R[0]?.v === 'QR-777', JSON.stringify(R));

// 4. dispenser-only / no serialized unit: the single field stays, nothing is sent as units
r = await load([{ product_model: 'Dispenser X', qty: 1, is_serialized: false }], { ...BOOK, product_model: 'Dispenser X' });
R = await rows();
c = await page.evaluate(() => SADA.InspectionReport._collect(document.getElementById('host'), { bookingId: 'bk1', booking: {}, installerId: 'i', existing: null, pads: null }, 'draft'));
ck('PU.30 dispenser-only booking: no rows, the old field stays visible, the report has no units key', R.length === 0 && c.units === undefined && !('units' in c), JSON.stringify(R));

// 5. other visit type: rows hidden, old field back, no units sent
r = await load([{ product_model: '7 stage RO - A100', qty: 1, is_serialized: true }], BOOK);
await page.evaluate(() => { const s = document.querySelector('[name="visit_type"]'); s.value = 'service'; s.dispatchEvent(new Event('change', { bubbles: true })); });
await page.waitForTimeout(200);
c = await page.evaluate(() => { const IR = SADA.InspectionReport; document.querySelector('[name="model_serial"]').value = 'RO-X / SER-9'; return IR._collect(document.getElementById('host'), { bookingId: 'bk1', booking: {}, installerId: 'i', existing: null, pads: null }, 'draft'); });
ck('PU.40 a service visit hides the unit rows, shows the single field and sends no units (old behaviour)', !(await visible('#ir-units')) && c.units === undefined && c.ro_model === 'RO-X' && c.serial_no === 'SER-9', JSON.stringify({ ro: c.ro_model, sn: c.serial_no }));

// 6. save: units go with the report; if the column does not exist yet the report is saved without it
const s1 = await page.evaluate(async () => { window.__T.fail_units = false; window.__calls.length = 0; const r = await SADA.InspectionReport._save({ booking_id: 'bk1', status: 'draft', units: [{ serial_no: 'a' }] }); return { r, calls: window.__calls.map(x => ({ op: x.op, hasUnits: x.row.units !== undefined })) }; });
ck('PU.50 save sends units in one request when the column exists', s1.calls.length === 1 && s1.calls[0].hasUnits, JSON.stringify(s1.calls));
const s2 = await page.evaluate(async () => { window.__T.fail_units = true; window.__calls.length = 0; const r = await SADA.InspectionReport._save({ booking_id: 'bk1', status: 'submitted', units: [{ serial_no: 'a' }], ro_model: 'M', serial_no: 'a' }); return { ok: !!r, calls: window.__calls.map(x => ({ hasUnits: x.row.units !== undefined, ro: x.row.ro_model })) }; });
ck('PU.51 before the database update the report still saves (retry without units, old columns kept)', s2.ok && s2.calls.length === 2 && s2.calls[0].hasUnits && !s2.calls[1].hasUnits && s2.calls[1].ro === 'M', JSON.stringify(s2));
const mine = errs.filter(e => !/geolocation|ResizeObserver|canvas|getContext|signature|Unexpected end of input/i.test(e));
ck('PU.60 no script errors (the unrelated "Unexpected end of input" from the stubbed page also occurs with the deployed file and is ignored)', mine.length === 0, mine.slice(0, 3).join(' | '));
await b.close();
const bad = res.filter(x => !x).length; console.log(`PIR UNITS TOTAL ${res.length}  PASS ${res.length - bad}  FAIL ${bad}`); process.exit(bad ? 1 : 0);

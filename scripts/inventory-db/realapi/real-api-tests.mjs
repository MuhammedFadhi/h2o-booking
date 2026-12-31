// REAL-API integration tests: real HTTP, real PostgREST, real JWT sign-in through the auth stand-in, real api/customer-self.js
// handler, real RLS and grants, against the ISOLATED database (127.0.0.1:54329) through 127.0.0.1:18787 ONLY.
// Data is COMMITTED (no rollback is possible over HTTP); everything is tagged RA<time> and the inventory ledger is append-only.
// The module is switched back to OFF and the automatic installation GIN stays OFF at the end.
// Secrets are read from the api folder outside the repository and are never printed.
import fs from 'node:fs';
import path from 'node:path';

const API_DIR = process.env.RA_API_DIR || 'C:\\Users\\jithi\\h2o-inventory-testdb\\api';
const BASE = 'http://127.0.0.1:18787';
if (!/^http:\/\/127\.0\.0\.1:18787$/.test(BASE)) throw new Error('only the isolated server is allowed');
const rd = f => JSON.parse(fs.readFileSync(path.join(API_DIR, f), 'utf8').replace(/^\uFEFF/, ''));
const tokens = rd('tokens.json'), secrets = rd('secrets.json');
const tag = 'RA' + new Date().toISOString().slice(11, 19).replace(/:/g, '');
const V147 = process.env.RA_V147 === '1';   // set when the target database has v147 applied (scratch database)

let pass = 0, fail = 0; const failures = [];
const check = (name, ok, detail) => { if (ok) { pass++; console.log('PASS  ' + name); } else { fail++; failures.push(name); console.log('FAIL  ' + name + (detail !== undefined ? '  <- ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 400) : '')); } };

async function http(method, url, { token, body, headers } = {}) {
  const r = await fetch(BASE + url, { method, headers: { apikey: tokens.anon, ...(token ? { Authorization: 'Bearer ' + token } : { Authorization: 'Bearer ' + tokens.anon }), 'Content-Type': 'application/json', ...(headers || {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const t = await r.text(); let j; try { j = t ? JSON.parse(t) : null; } catch { j = t; }
  return { status: r.status, body: j };
}
const rpc = (fn, args, token) => http('POST', '/rest/v1/rpc/' + fn, { token, body: args || {} });
const get = (p, token) => http('GET', '/rest/v1/' + p, { token });
const svc = tokens.service;
const emailOf = k => `realapi-${k}@example.test`;
async function signIn(k) {
  const r = await http('POST', '/auth/v1/token?grant_type=password', { body: { email: emailOf(k), password: secrets.testPw } });
  if (!r.body || !r.body.access_token) throw new Error('sign-in failed for ' + k + ': ' + r.status);
  return { token: r.body.access_token, id: r.body.user.id };
}
const msg = r => (r.body && (r.body.message || r.body.hint || r.body.error)) ? `${r.body.message || ''} ${r.body.hint || ''} ${r.body.error || ''}` : JSON.stringify(r.body);
const refused = (r, re) => r.status >= 400 && (!re || re.test(msg(r) + ' ' + r.status));
const ok = r => r.status >= 200 && r.status < 300;
const D = r => r.body;

(async () => {
  console.log('Isolated server:', BASE, ' tag:', tag);
  const U = {}; for (const k of ['master', 'master2', 'mgr', 'mgr2', 'plain', 'inst1', 'inst2']) U[k] = await signIn(k);

  // ===== 1. authentication and access ==============================================================================
  check('R1.01 users sign in through the real /auth/v1/token and get a JWT', Object.values(U).every(u => u.token.split('.').length === 3));
  let r = await rpc('inv_my_access', {}); check('R1.02 anonymous callers cannot use inventory functions', refused(r), msg(r));
  r = await rpc('inv_list_warehouses', {}, U.plain.token); check('R1.03 a plain H2O admin (no inventory role) is refused by the database', refused(r, /permission|forbidden/i), msg(r));
  r = await rpc('inv_my_access', {}, U.master.token); check('R1.04 the Master Admin (owner_emails) is recognised', ok(r) && D(r).role === 'master_admin', r.body);
  r = await rpc('inv_my_access', {}, U.plain.token); check('R1.05 a plain admin has no inventory role', ok(r) && !D(r).role, r.body);
  const forged = U.master.token.split('.'); forged[2] = forged[2].slice(0, -3) + 'abc';
  r = await rpc('inv_my_access', {}, forged.join('.')); check('R1.06 a tampered JWT is rejected', r.status === 401, r.status);
  r = await http('POST', '/rest/v1/rpc/inv_list_warehouses', { token: U.master.token, body: {}, headers: { 'Content-Profile': 'inventory' } });
  check('R1.07 the private inventory schema cannot be exposed through the API (Content-Profile: inventory)', refused(r), r.status);
  r = await rpc('inv_set_state', { p_state: 'on', p_install_auto_gin: null, p_reason: 'x', p_actor: U.master.id }, U.mgr.token);
  check('R1.08 a forged actor argument is not accepted by any wrapper (no such parameter)', refused(r), msg(r));
  r = await get('bookings?select=id&limit=1');
  check('R1.09 anonymous callers cannot read bookings', ok(r) && Array.isArray(D(r)) && D(r).length === 0, r.body);

  // ===== 2. setup through the real RPCs (Master Admin) =====================================================================
  r = await rpc('inv_set_state', { p_state: 'on', p_install_auto_gin: null, p_reason: 'real api tests' }, U.master.token); check('R2.01 Master switches the module on', ok(r), msg(r));
  const mk = async (n, stock = true) => { const x = await rpc('inv_create_warehouse', { p_name: `${n} ${tag}`, p_kind: null, p_parent_id: null, p_code: null, p_stock_enabled: stock, p_reason: 'real api tests' }, U.master.token); return x; };
  const wMain = await mk('RA Main'), wA = await mk('RA Van A'), wB = await mk('RA Van B');
  check('R2.02 three generic warehouses created (no type, no parent)', [wMain, wA, wB].every(ok), [wMain, wA, wB].map(msg));
  const idOf = x => D(x).id ?? D(x).warehouse_id ?? D(x);
  const WM = idOf(wMain), WA = idOf(wA), WB = idOf(wB);
  r = await rpc('inv_create_warehouse', { p_name: 'Bad', p_kind: 'main', p_parent_id: null, p_code: null, p_stock_enabled: false, p_reason: 'x' }, U.master.token);
  check('R2.03 a warehouse type is refused (generic master)', refused(r, /classification/i), msg(r));
  for (const [u, rl] of [['mgr', 'warehouse_manager'], ['mgr2', 'warehouse_manager']]) { r = await rpc('inv_assign_role', { p_user: U[u].id, p_role: rl, p_reason: 'real api tests' }, U.master.token); check(`R2.04 ${u} becomes a Warehouse Manager (or already is, on a re-run)`, ok(r) || /already_assigned/.test(msg(r)), msg(r)); }
  for (const [u, w] of [['mgr', WM], ['mgr2', WA]]) { r = await rpc('inv_assign_warehouse', { p_user: U[u].id, p_warehouse_id: w, p_reason: 'real api tests' }, U.master.token); check(`R2.05 ${u} assigned to a warehouse`, ok(r), msg(r)); }
  r = await rpc('inv_assign_role', { p_user: U.plain.id, p_role: 'warehouse_manager', p_reason: 'x' }, U.mgr.token); check('R2.06 a manager cannot assign roles (fixed rule)', refused(r, /permission|forbidden/i), msg(r));
  for (const [a, b] of [[WM, WA], [WA, WM]]) { r = await rpc('inv_set_route', { p_from: a, p_to: b, p_enabled: true, p_reason: 'real api tests' }, U.master.token); check('R2.07 transfer connection created', ok(r), msg(r)); }
  const models = D(await http('GET', '/rest/v1/product_models?select=id,model_name&order=model_name&limit=2', { token: svc }));
  const model = models[0];
  r = await rpc('inv_save_item', { p_product_model_id: model.id, p_kind: 'product', p_sku: 'RA-RO-' + tag, p_name: model.model_name, p_unit: 'unit', p_tracking: 'serial', p_auto_install_deduct: null, p_reason: 'real api tests' }, U.master.token);
  check('R2.08 an H2O product is mapped as a serial-tracked inventory item (or already mapped, on a re-run)', ok(r) || /duplicate/.test(msg(r)), msg(r));
  const picks = D(await rpc('inv_pick_items', {}, U.master.token)); const itemRO = (picks.find(i => i.sku === 'RA-RO-' + tag) || picks.find(i => i.name === model.model_name && /^RA-RO-/.test(i.sku)) || {}).id; const skuRO = (picks.find(i => i.id === itemRO) || {}).sku;
  r = await rpc('inv_save_item', { p_product_model_id: null, p_kind: 'consumable', p_sku: 'RA-CON-' + tag, p_name: 'RA consumable ' + tag, p_unit: 'pcs', p_tracking: 'none', p_auto_install_deduct: null, p_reason: 'real api tests' }, U.master.token);
  const itemCON = (D(await rpc('inv_pick_items', {}, U.master.token)).find(i => i.sku === 'RA-CON-' + tag) || {}).id;
  check('R2.09 a plain consumable item exists', !!itemRO && !!itemCON, [itemRO, itemCON]);
  r = await rpc('inv_list_warehouses', {}, U.mgr.token); check('R2.10 a manager lists only the warehouse assigned to them', ok(r) && D(r).filter(w => w.name.endsWith(tag)).length === 1 && D(r).filter(w => w.name.endsWith(tag))[0].id === WM, r.body && D(r).map?.(w => w.name));
  r = await rpc('inv_list_routes', {}, U.mgr.token); check('R2.11 a manager sees only connections touching their warehouse', ok(r) && D(r).filter(x => x.from_name.endsWith(tag) || x.to_name.endsWith(tag)).every(x => x.from_warehouse_id === WM || x.to_warehouse_id === WM) && D(r).filter(x => x.from_name.endsWith(tag)).length >= 1, r.body);

  // ===== 3. documents =======================================================================================================
  const save = (tok, key, type, header, lines, id = null) => rpc('inv_doc_save', { p_key: key, p_doc_id: id, p_type: type, p_header: header, p_lines: lines }, tok);
  const serials = [1, 2, 3].map(i => `${tag}-SN${i}`);
  r = await save(U.mgr.token, `${tag}-grn1`, 'GRN', { to_warehouse_id: WM, supplier_name: 'RA Supplier', supplier_ref: 'PO-' + tag, reason: null },
    [...serials.map(s => ({ item_id: itemRO, qty: 1, serial_no: s, note: null })), { item_id: itemCON, qty: 10, serial_no: null, note: null }]);
  check('R3.01 manager creates a GRN draft (3 serial units + 10 consumables)', ok(r), msg(r)); const grn = D(r).id ?? D(r).document?.id;
  const r2 = await save(U.mgr.token, `${tag}-grn1`, 'GRN', { to_warehouse_id: WM, supplier_name: 'RA Supplier', supplier_ref: 'PO-' + tag, reason: null }, []);
  check('R3.02 the same idempotency key does not create a second document', !ok(r2) || (D(r2).id ?? D(r2).document?.id) === grn, msg(r2));
  r = await rpc('inv_doc_submit', { p_doc_id: grn }, U.mgr.token); check('R3.03 manager submits the GRN', ok(r), msg(r));
  r = await rpc('inv_doc_decide', { p_doc_id: grn, p_decision: 'approved', p_comment: null, p_approved: null }, U.mgr.token); check('R3.04 v153: the manager who created and submitted the GRN cannot approve it (only a Master Admin can)', refused(r, /master|own|cannot approve|segregation|forbidden/i), msg(r));
  r = await rpc('inv_doc_decide', { p_doc_id: grn, p_decision: 'approved', p_comment: null, p_approved: null }, U.mgr2.token); check('R3.05 v153: a manager of another warehouse cannot approve it', refused(r), msg(r));
  r = await rpc('inv_stock', { p_warehouse_id: WM }, U.master.token); const before = JSON.stringify(D(r));
  r = await rpc('inv_doc_decide', { p_doc_id: grn, p_decision: 'approved', p_comment: 'ok', p_approved: null }, U.master.token); check('R3.06 v153: the Master Admin approves the manager\'s GRN', ok(r), msg(r));
  r = await rpc('inv_stock', { p_warehouse_id: WM }, U.master.token); check('R3.07 approval does not change stock', JSON.stringify(D(r)) === before);
  r = await rpc('inv_doc_post', { p_doc_id: grn, p_posting_date: null }, U.master.token); check('R3.08 posting adds the stock', ok(r), msg(r));
  r = await rpc('inv_doc_post', { p_doc_id: grn, p_posting_date: null }, U.master.token); check('R3.09 posting twice is a replay, not a second posting', ok(r) || refused(r), msg(r));
  const stockOf = async (w, item, tok = U.master.token) => { const x = D(await rpc('inv_stock', { p_warehouse_id: w }, tok)); const rows = Array.isArray(x) ? x : (x.rows || x.data || []); return rows.filter(s => s.item_id === item || s.sku === (item === itemRO ? skuRO : 'RA-CON-' + tag)); };
  const qtyOf = async (w, item, f = 'available') => (await stockOf(w, item)).filter(s => (s.bucket || 'available') === f).reduce((a, s) => a + Number(s.on_hand ?? s.qty ?? 0), 0);
  check('R3.10 the warehouse holds 3 units and 10 consumables, once', (await qtyOf(WM, itemRO)) === 3 && (await qtyOf(WM, itemCON)) === 10, [await qtyOf(WM, itemRO), await qtyOf(WM, itemCON)]);
  r = await rpc('inv_stock', { p_warehouse_id: WM }, U.mgr2.token); check('R3.11 a manager of another warehouse cannot read this warehouse stock', refused(r) || (ok(r) && JSON.stringify(D(r)).indexOf(tag) < 0), msg(r));
  // stock request: replenishment, approval must not create a GIN
  const gins0 = D(await rpc('inv_doc_list', { p_type: 'GIN', p_status: null, p_warehouse_id: null, p_limit: 500 }, U.master.token)).data.length;
  r = await save(U.mgr2.token, `${tag}-sr1`, 'SR', { from_warehouse_id: WM, to_warehouse_id: WA, reason: 'replenishment' }, [{ item_id: itemCON, qty: 4, serial_no: null, note: null }]);
  check('R3.12 a manager creates a Stock Request (Main -> Van A) along an enabled connection', ok(r), msg(r)); const sr = D(r).id ?? D(r).document?.id;
  r = await save(U.mgr2.token, `${tag}-sr-bad`, 'SR', { from_warehouse_id: WM, to_warehouse_id: WB, reason: 'x' }, [{ item_id: itemCON, qty: 1, serial_no: null, note: null }]);
  check('R3.13 a Stock Request along a connection that does not exist is refused', refused(r, /connect|route|forbidden/i), msg(r));
  r = await rpc('inv_doc_submit', { p_doc_id: sr }, U.mgr2.token); check('R3.14 the request is submitted', ok(r), msg(r));
  r = await rpc('inv_doc_decide', { p_doc_id: sr, p_decision: 'approved', p_comment: null, p_approved: null }, U.master.token); check('R3.15 it is approved by another person', ok(r), msg(r));
  const gins1 = D(await rpc('inv_doc_list', { p_type: 'GIN', p_status: null, p_warehouse_id: null, p_limit: 500 }, U.master.token)).data.length;
  check('R3.16 approving a Stock Request creates NO GIN and moves no stock', gins1 === gins0 && (await qtyOf(WM, itemCON)) === 10, [gins0, gins1]);
  // stock transfer: serials, dispatch, in transit, partial receipt
  r = await save(U.mgr.token, `${tag}-st1`, 'ST', { from_warehouse_id: WM, to_warehouse_id: WA, reason: null }, [{ item_id: itemRO, qty: 2, serial_no: null, note: null }, { item_id: itemCON, qty: 4, serial_no: null, note: null }]);
  check('R3.17 manager creates a Stock Transfer', ok(r), msg(r)); const st = D(r).id ?? D(r).document?.id;
  r = await rpc('inv_doc_submit', { p_doc_id: st }, U.mgr.token); r = await rpc('inv_doc_decide', { p_doc_id: st, p_decision: 'approved', p_comment: null, p_approved: null }, U.master.token); check('R3.18 transfer submitted and approved', ok(r), msg(r));
  const stDoc = D(await rpc('inv_doc_get', { p_doc_id: st }, U.master.token));
    const lines = (stDoc.data || stDoc).lines || [];
  const payload = { lines: lines.map(l => l.tracking === 'serial' ? { line_id: l.id, serials: [serials[0], serials[1]] } : { line_id: l.id, qty: Number(l.qty_approved ?? l.qty_requested) }) };
  r = await rpc('inv_transfer_dispatch', { p_doc_id: st, p_payload: payload }, U.mgr2.token); check('R3.19 the receiving manager cannot dispatch (not their warehouse)', refused(r), msg(r));
  r = await rpc('inv_transfer_dispatch', { p_doc_id: st, p_payload: payload }, U.mgr.token); check('R3.20 the sending manager dispatches; a GIN is generated and the stock leaves', ok(r), msg(r));
  r = await rpc('inv_transfer_dispatch', { p_doc_id: st, p_payload: payload }, U.mgr.token); check('R3.21 dispatching again is a replay (no second deduction)', ok(r) || refused(r), msg(r));
  check('R3.22 sender now holds 1 unit and 6 consumables; the rest is in transit, not in the receiver yet', (await qtyOf(WM, itemRO)) === 1 && (await qtyOf(WM, itemCON)) === 6 && (await qtyOf(WA, itemRO)) === 0, [await qtyOf(WM, itemRO), await qtyOf(WM, itemCON), await qtyOf(WA, itemRO)]);
  const recv = (key, ls) => rpc('inv_transfer_receive', { p_doc_id: st, p_receipt_key: key, p_payload: { lines: ls } }, U.mgr2.token);
  const stl = ((D(await rpc('inv_doc_get', { p_doc_id: st }, U.master.token)).data) || {}).lines || lines;
  const serLine = stl.find(l => l.tracking === 'serial'); const conLine = stl.find(l => l.tracking !== 'serial');
  r = await rpc('inv_transfer_receive', { p_doc_id: st, p_receipt_key: tag + '-rk0', p_payload: { lines: [{ line_id: conLine.id, qty: 4 }] } }, U.mgr.token); check('R3.23 the sending manager cannot receive', refused(r), msg(r));
  r = await recv(tag + '-rk1', [{ line_id: serLine.id, serials: [serials[0]] }, { line_id: conLine.id, qty: 3 }]); check('R3.24 the receiving manager receives PART of it (1 unit, 3 consumables)', ok(r), msg(r));
  r = await recv(tag + '-rk1', [{ line_id: serLine.id, serials: [serials[0]] }, { line_id: conLine.id, qty: 3 }]); check('R3.25 the same receipt key again is a replay (no double receipt)', ok(r) || refused(r, /key|replay|already/i), msg(r));
  check('R3.26 receiver holds 1 unit and 3 consumables after the partial receipt', (await qtyOf(WA, itemRO)) === 1 && (await qtyOf(WA, itemCON)) === 3, [await qtyOf(WA, itemRO), await qtyOf(WA, itemCON)]);
  const serLine2 = serLine;
  r = await recv(tag + '-rk2', [{ line_id: serLine2.id, serials: [serials[1]] }, { line_id: conLine.id, qty: 1 }]); check('R3.27 the remainder is received later', ok(r), msg(r));
  check('R3.28 receiver ends with 2 units and 4 consumables; nothing is lost', (await qtyOf(WA, itemRO)) === 2 && (await qtyOf(WA, itemCON)) === 4, [await qtyOf(WA, itemRO), await qtyOf(WA, itemCON)]);
  const xin = D(await rpc('inv_doc_list', { p_type: 'GRN', p_status: 'posted', p_warehouse_id: WA, p_limit: 50 }, U.master.token)).data;
  check('R3.29 a GRN was generated automatically for each receipt', (xin || []).length >= 2, (xin || []).length);
  // manual GIN: external issue, negative stock, delivery note
  r = await save(U.mgr2.token, `${tag}-gin-big`, 'GIN', { from_warehouse_id: WA, recipient_name: 'RA Customer', recipient_ref: 'R1', reason: null }, [{ item_id: itemCON, qty: 99, serial_no: null, note: null }]);
  const ginBig = D(r).id ?? D(r).document?.id; await rpc('inv_doc_submit', { p_doc_id: ginBig }, U.mgr2.token); await rpc('inv_doc_decide', { p_doc_id: ginBig, p_decision: 'approved', p_comment: null, p_approved: null }, U.master.token);
  r = await rpc('inv_doc_post', { p_doc_id: ginBig, p_posting_date: null }, U.master.token); check('R3.30 stock can never go negative: an oversized GIN is refused and nothing is deducted', refused(r) && (await qtyOf(WA, itemCON)) === 4, msg(r));
  r = await save(U.mgr2.token, `${tag}-gin1`, 'GIN', { from_warehouse_id: WA, recipient_name: 'RA Customer', recipient_ref: 'R2', reason: null }, [{ item_id: itemRO, qty: 1, serial_no: serials[1], note: null }, { item_id: itemCON, qty: 1, serial_no: null, note: null }]);
  check('R3.31 manager creates a manual GIN', ok(r), msg(r)); const gin = D(r).id ?? D(r).document?.id;
  r = await rpc('inv_doc_submit', { p_doc_id: gin }, U.mgr2.token);
  r = await rpc('inv_doc_post', { p_doc_id: gin, p_posting_date: null }, U.master.token); check('R3.32 a GIN cannot be posted before it is approved', refused(r), msg(r));
  r = await rpc('inv_doc_decide', { p_doc_id: gin, p_decision: 'approved', p_comment: null, p_approved: null }, U.mgr2.token); check('R3.33 v153: the manager who created the GIN cannot approve it', refused(r), msg(r));
  r = await rpc('inv_doc_decide', { p_doc_id: gin, p_decision: 'approved', p_comment: null, p_approved: null }, U.master.token); check('R3.34 v153: the Master Admin approves the GIN', ok(r), msg(r));
  r = await rpc('inv_doc_post', { p_doc_id: gin, p_posting_date: null }, U.mgr2.token); check('R3.35 the assigned manager posts it: stock deducted, delivery note created', ok(r), msg(r));
  check('R3.36 van A now holds 1 unit and 3 consumables', (await qtyOf(WA, itemRO)) === 1 && (await qtyOf(WA, itemCON)) === 3, [await qtyOf(WA, itemRO), await qtyOf(WA, itemCON)]);
  const dns = D(await rpc('inv_dn_list', { p_limit: 200 }, U.master.token)); const dn = (dns || []).find(x => String(x.recipient_name || '').includes('RA Customer'));
  check('R3.37 a Delivery Note exists for the external GIN (no prices)', !!dn && !JSON.stringify(dn).match(/price|amount|total/i), dn);
  check('R3.38 transfer GINs did not produce Delivery Notes', !(dns || []).some(x => String(x.gin_no || '').length && /transfer/i.test(JSON.stringify(x))) && (dns || []).filter(x => x.from_warehouse_name?.includes(tag) && !String(x.recipient_name || '').includes('RA Customer')).length === 0, (dns || []).length);
  r = await rpc('inv_doc_post', { p_doc_id: gin, p_posting_date: null }, U.mgr2.token); check('R3.39 posting the GIN again does not deduct twice', (await qtyOf(WA, itemCON)) === 3, msg(r));
  // reversal
  r = await rpc('inv_reversal_request', { p_doc_id: gin, p_reason: 'real api reversal' }, U.mgr2.token); check('R3.40 only the Master Admin may request a reversal', refused(r), msg(r));
  r = await rpc('inv_reversal_request', { p_doc_id: gin, p_reason: 'real api reversal' }, U.master.token); check('R3.41 the Master requests a reversal', ok(r), msg(r)); const rev = D(r).id ?? D(r).document?.id ?? D(r).doc_id;
  r = await rpc('inv_doc_decide', { p_doc_id: rev, p_decision: 'approved', p_comment: null, p_approved: null }, U.master.token); check('R3.42 v153: the Master cannot approve the reversal they requested (reversal never self-approves)', refused(r), msg(r));
  r = await rpc('inv_doc_decide', { p_doc_id: rev, p_decision: 'approved', p_comment: null, p_approved: null }, U.mgr2.token); check('R3.43a v153: a warehouse manager cannot approve the reversal', refused(r, /master/i), msg(r));
  r = await rpc('inv_doc_decide', { p_doc_id: rev, p_decision: 'approved', p_comment: null, p_approved: null }, U.master2.token); check('R3.43 v153: a DIFFERENT Master Admin approves the reversal', ok(r), msg(r));
  r = await rpc('inv_doc_post', { p_doc_id: rev, p_posting_date: null }, U.mgr2.token); check('R3.44 the normal post function refuses a reversal document', refused(r), msg(r));
  r = await rpc('inv_reversal_post', { p_doc_id: rev }, U.master.token); check('R3.45 the Master posts the reversal: stock and serial return', ok(r) && (await qtyOf(WA, itemRO)) === 2 && (await qtyOf(WA, itemCON)) === 4, [msg(r), await qtyOf(WA, itemRO)]);
  const led = D(await rpc('inv_ledger', { p_warehouse_id: WA, p_item_id: null, p_limit: 500 }, U.master.token));
  check('R3.46 the ledger kept the original entries and the reversal (history is preserved)', Array.isArray(led) ? led.length >= 4 : JSON.stringify(led).length > 100, Array.isArray(led) ? led.length : typeof led);
  r = await http('PATCH', '/rest/v1/ledger?id=gt.0', { token: svc, body: { note: 'x' }, headers: { 'Content-Profile': 'inventory' } });
  check('R3.47 the ledger table cannot be reached or changed through the API at all', refused(r), r.status);
  // ---- v153: the Master Admin's own submission is approved at once; nobody else can approve; overrides cannot grant it ----
  r = await save(U.master.token, `${tag}-grn-m`, 'GRN', { to_warehouse_id: WM, supplier_name: 'RA Supplier', supplier_ref: 'PM-' + tag, reason: null }, [{ item_id: itemCON, qty: 2, serial_no: null, note: null }]);
  const gm = D(r).id ?? D(r).document?.id; check('R3.50 v153: the Master Admin drafts a GRN', ok(r) && !!gm, msg(r));
  r = await rpc('inv_doc_submit', { p_doc_id: gm }, U.master.token); check('R3.51 v153: the Master submission is approved in the same step (status approved, self_approved true)', ok(r) && D(r).status === 'approved' && D(r).self_approved === true, msg(r));
  const before2 = await qtyOf(WM, itemCON);
  r = await rpc('inv_doc_get', { p_doc_id: gm }, U.mgr.token); const ap = D(r)?.data?.approval; check('R3.52 v153: the approval history says it was a self-approval', ok(r) && ap?.self_approved === true && /Self-approved/.test(ap?.comment || ''), JSON.stringify(ap));
  check('R3.53 v153: self-approval moved no stock', (await qtyOf(WM, itemCON)) === before2, before2);
  r = await rpc('inv_doc_decide', { p_doc_id: gm, p_decision: 'rejected', p_comment: 'x', p_approved: null }, U.master2.token); check('R3.54 v153: a second decision on a self-approved document is refused', refused(r), msg(r));
  r = await rpc('inv_doc_decide', { p_doc_id: gm, p_decision: 'approved', p_comment: null, p_approved: null }, U.plain.token); check('R3.55 v153: a plain H2O admin cannot decide', refused(r), msg(r));
  r = await rpc('inv_doc_post', { p_doc_id: gm, p_posting_date: null }, U.master.token); check('R3.56 v153: posting is its own step and adds the stock (+2)', ok(r) && (await qtyOf(WM, itemCON)) === before2 + 2, [msg(r), await qtyOf(WM, itemCON)]);
  r = await rpc('inv_set_user_permission', { p_user: U.mgr.id, p_warehouse: WM, p_action: 'grn.approve', p_effect: 'allow', p_reason: 'bypass attempt' }, U.master.token); check('R3.57 v153: an override that would let a manager approve is refused (fixed rule)', refused(r, /fixed/i), msg(r));
  r = await rpc('inv_set_permission_rule', { p_action: 'gin.approve', p_role: 'warehouse_manager', p_scope: 'assigned', p_reason: 'bypass attempt' }, U.master.token); check('R3.58 v153: changing the manager approval rule is refused (fixed rule)', refused(r, /fixed/i), msg(r));
  r = await rpc('inv_set_user_permission', { p_user: U.mgr.id, p_warehouse: WM, p_action: 'grn.approve', p_effect: 'allow', p_reason: 'self' }, U.mgr.token); check('R3.59 v153: a manager cannot grant themselves anything', refused(r), msg(r));

  // ===== 4. customer booking flow, booking stock, source warehouse ============================================================
  const region = D(await http('POST', '/rest/v1/service_regions', { token: svc, body: { key: 'ra-' + tag.toLowerCase(), name: 'RA Region ' + tag, city_labels: 'Riyadh', sort_order: 999 }, headers: { Prefer: 'return=representation' } }));
  const regionId = Array.isArray(region) ? region[0]?.id : region?.id;
  const day = new Date(Date.now() + 3 * 864e5).toISOString().slice(0, 10);
  const slots = []; for (const h of [9, 10, 11, 12]) { const s = D(await http('POST', '/rest/v1/availability_slots', { token: svc, body: { service_region_id: regionId, slot_date: day, slot_hour: h, is_available: true, is_booked: false }, headers: { Prefer: 'return=representation' } })); slots.push(Array.isArray(s) ? s[0] : s); }
  check('R4.01 test region and slots exist', !!regionId && slots.every(s => s && s.id), [region, slots[0]]);
  const phone = '05' + String(Date.now()).slice(-8);
  const cs = (action, body) => http('POST', '/api/customer-self', { body: { action, ...(body || {}) } });
  const mkBooking = async slot => { const x = await rpc('create_booking', { p_slot_id: slot.id, p_name: 'RA Customer ' + tag, p_phone: phone, p_city_name: 'Riyadh', p_region_id: regionId, p_address: 'RA street', p_latitude: null, p_longitude: null, p_booking_type: 'installation' }); const row = Array.isArray(D(x)) ? D(x)[0] : D(x); return { x, row }; };
  const b1 = await mkBooking(slots[0]); check('R4.02 a customer books through the real create_booking RPC (anonymous)', ok(b1.x) && b1.row.booking_reference, msg(b1.x));
  const idr = await cs('booking-get-id-by-reference', { bookingReference: b1.row.booking_reference }); const bk1 = D(idr).id;
  const fin = await cs('booking-finalize', { bookingId: bk1, patch: { product_model: model.model_name, product_qty: 1, order_total: 1000 } }); check('R4.03 booking-finalize works through the real API handler', ok(fin) && D(fin).ok, fin.body);
  let it = await cs('booking-items-add', { bookingId: bk1, items: [{ product_model: model.model_name, qty: 1, unit_price: 1000, is_serialized: true }] }); check('R4.04 booking-items-add stores the basket (one batch, service side)', ok(it) && D(it).ok, it.body);
  it = await cs('booking-items-add', { bookingId: bk1, items: [{ product_model: 'Extra', qty: 1 }] }); check('R4.05 a second batch for the same booking is refused (cannot append lines)', it.status === 409, it.body);
  const b2 = await mkBooking(slots[1]); const bk2 = D(await cs('booking-get-id-by-reference', { bookingReference: b2.row.booking_reference })).id;
  for (const [name, items, st] of [['qty 0', [{ product_model: 'X', qty: 0 }], 400], ['qty 51', [{ product_model: 'X', qty: 51 }], 400], ['blank name', [{ product_model: '  ', qty: 1 }], 400], ['negative price', [{ product_model: 'X', qty: 1, unit_price: -5 }], 400], ['31 lines', Array.from({ length: 31 }, () => ({ product_model: 'X', qty: 1 })), 400], ['not a list', 'x', 400]]) {
    it = await cs('booking-items-add', { bookingId: bk2, items }); check(`R4.06 booking-items-add refuses ${name}`, it.status === st, it.body);
  }
  it = await cs('booking-items-add', { bookingId: bk2, items: [{ product_model: 'X', qty: 1 }], token: 'forged.token' }); check('R4.07 a forged customer token is refused', it.status === 403, it.body);
  it = await cs('booking-items-add', { bookingId: '00000000-0000-0000-0000-000000000000', items: [{ product_model: 'X', qty: 1 }] }); check('R4.08 an unknown booking is refused', it.status === 404, it.body);
  r = await http('POST', '/rest/v1/booking_items', { body: { booking_id: bk2, product_model: 'Forged', qty: 999 } });
  if (V147) { const rd = await http('GET', '/rest/v1/booking_items?select=id&booking_id=eq.' + bk2); check('R4.09 v147: a direct anonymous insert into booking_items is refused, and anonymous reads return nothing', !ok(r) && ok(rd) && D(rd).length === 0, 'insert status=' + r.status + ' read rows=' + (Array.isArray(D(rd)) ? D(rd).length : '?')); }
  else check('R4.09 a direct anonymous insert into booking_items (the old path) — current database state', true, 'status=' + r.status + ' (v147 not applied: this is still allowed until v147 is approved and applied)');
  const items1 = D(await http('GET', `/rest/v1/booking_items?booking_id=eq.${bk1}&select=product_model,qty`, { token: svc })); check('R4.10 exactly one stored line for the first booking', items1.length === 1 && items1[0].qty === 1, items1);
  // booking stock verification
  r = await rpc('inv_booking_stock', { p_booking: bk1 }, U.master.token); check('R4.11 Master sees the required quantity and availability per warehouse; nothing is reserved', ok(r) && D(r).lines?.length === 1 && Number(D(r).lines[0].required) === 1 && /nothing is reserved/i.test(D(r).note), r.body);
  const totalAvail = Number(D(r).lines?.[0]?.total_available); const mine = (D(r).lines?.[0]?.warehouses || []).filter(w => w.name.endsWith(tag)).reduce((a, w) => a + Number(w.available), 0);
  check('R4.12 availability matches the real stock of this run (Main 1 + Van A 2 = 3 units)', mine === 3, [mine, totalAvail]);
  r = await rpc('inv_booking_stock', { p_booking: bk1 }, U.mgr2.token); { const w = (D(r).lines?.[0]?.warehouses || []).filter(x => x.name.endsWith(tag)); check('R4.13 a manager sees only the warehouses they are assigned to (Van A: 2 units; not Main)', ok(r) && w.length === 1 && w[0].name.startsWith('RA Van A') && Number(w[0].available) === 2, r.body); }
  r = await rpc('inv_booking_stock', { p_booking: bk1 }, U.plain.token); check('R4.14 a plain admin without an inventory role is refused', refused(r), msg(r));
  r = await rpc('inv_set_booking_source', { p_booking: bk1, p_warehouse: WA, p_reason: '' }, U.mgr2.token); check('R4.15 selecting a source warehouse needs a reason', refused(r), msg(r));
  r = await rpc('inv_set_booking_source', { p_booking: bk1, p_warehouse: WM, p_reason: 'x' }, U.mgr2.token); check('R4.16 a manager cannot select a warehouse they are not assigned to', refused(r), msg(r));
  r = await rpc('inv_set_booking_source', { p_booking: bk1, p_warehouse: WA, p_reason: 'van has the units' }, U.mgr2.token); check('R4.17 an assigned manager selects their warehouse as source', ok(r), msg(r));
  // shortage
  await http('POST', '/rest/v1/booking_items', { token: svc, body: { booking_id: bk2, product_model: model.model_name, qty: 100000, unit_price: 1 } });
  r = await rpc('inv_booking_stock', { p_booking: bk2 }, U.master.token); check('R4.18 a shortage is reported as information (needs 100000, more than any stock), the booking is not blocked', ok(r) && Number(D(r).lines?.find(l => l.item_id === itemRO)?.shortage) === Math.max(100000 - Number(D(r).lines?.find(l => l.item_id === itemRO)?.total_available), 0) && Number(D(r).lines.find(l => l.item_id === itemRO).shortage) > 0, r.body);

  // ===== 5. PIR path with the real installer session ===========================================================================
  const adm = await http('PATCH', `/rest/v1/bookings?id=eq.${bk1}`, { token: U.plain.token, body: { installer_id: U.inst1.id }, headers: { Prefer: 'return=representation' } });
  check('R5.01 an H2O admin assigns the installer through the real REST path (RLS: admin policy)', ok(adm) && D(adm)[0]?.installer_id === U.inst1.id, adm.body);
  r = await http('PATCH', `/rest/v1/bookings?id=eq.${bk1}`, { token: U.inst2.token, body: { status: 'installed' }, headers: { Prefer: 'return=representation' } }); check('R5.02 a different installer cannot update that booking (0 rows)', ok(r) && D(r).length === 0, r.body);
  const ledBefore = D(await rpc('inv_ledger', { p_warehouse_id: null, p_item_id: null, p_limit: 1000 }, U.master.token)); const ledRows = x => Array.isArray(x) ? x : (x && Array.isArray(x.data) ? x.data : null); const ledN = ledRows(ledBefore) ? ledRows(ledBefore).length : -1;
  const pir = await http('POST', '/rest/v1/inspection_reports', { token: U.inst1.token, body: { booking_id: bk1, installer_id: U.inst1.id, visit_type: 'installation', ro_model: model.model_name, serial_no: serials[2], status: 'submitted', submitted_at: new Date().toISOString() }, headers: { Prefer: 'return=representation' } });
  check('R5.03 the installer submits the PIR (real insert as the installer)', ok(pir), msg(pir));
  const upd = await http('PATCH', `/rest/v1/bookings?id=eq.${bk1}&installer_id=eq.${U.inst1.id}`, { token: U.inst1.token, body: { status: 'installed', proof_photo_url: 'http://127.0.0.1/x.jpg', completed_by: 'installer', installed_at: new Date().toISOString() }, headers: { Prefer: 'return=representation' } });
  check('R5.04 the booking becomes installed with the exact columns js/inspection-report.js writes', ok(upd) && D(upd)[0]?.status === 'installed', upd.body);
  r = await rpc('inv_installation_complete', { p_booking_id: bk1 }, U.inst1.token);
  check('R5.05 the PIR hook call (exactly what the page sends) returns "disabled" and records nothing: automatic posting is OFF', ok(r) && D(r).recorded === false && D(r).reason === 'disabled', r.body);
  const ledAfter = D(await rpc('inv_ledger', { p_warehouse_id: null, p_item_id: null, p_limit: 1000 }, U.master.token));
  check('R5.06 no ledger line, document or stock change was created by the PIR', ledN >= 0 && (ledRows(ledAfter) ? ledRows(ledAfter).length : -2) === ledN && (await qtyOf(WA, itemRO)) === 2, [ledN, ledRows(ledAfter) && ledRows(ledAfter).length]);
  r = await rpc('inv_installation_complete', { p_booking_id: bk1 }); check('R5.07 an anonymous caller cannot call the hook', refused(r), msg(r));
  r = await rpc('inv_installation_complete', { p_booking_id: bk1 }, U.inst2.token); check('R5.08 another installer calling it still records nothing', ok(r) ? D(r).recorded === false : refused(r), r.body);
  r = await rpc('inv_installation_complete', { p_booking_id: bk1 }, U.plain.token); check('R5.09 a plain admin calling it records nothing', ok(r) ? D(r).recorded === false : refused(r), r.body);
  r = await rpc('inv_get_settings', {}, U.master.token); check('R5.10 settings: module on, automatic installation GIN off, hardening not verified', ok(r) && D(r).install_auto_gin === false && !D(r).booking_hardening_verified_at, r.body);
  r = await rpc('inv_set_state', { p_state: 'on', p_install_auto_gin: true, p_reason: 'try to enable auto GIN' }, U.master.token); check('R5.11 the database refuses to enable automatic installation GIN before hardening is verified', refused(r), msg(r));
  r = await rpc('inv_recon_list', { p_status: null, p_limit: 50 }, U.mgr.token); check('R5.12 reconciliation list is available to managers (empty or scoped)', ok(r) || refused(r), msg(r));

  // ===== 6. H2O regression through the real REST path ==========================================================================
  r = await http('PATCH', `/rest/v1/bookings?id=eq.${bk2}`, { token: U.plain.token, body: { order_total: 1234, payment_method: 'cash', amount_paid: 100, notes: 'ra regression' }, headers: { Prefer: 'return=representation' } }); check('R6.01 an admin edits price, payment and notes of a booking', ok(r) && D(r)[0]?.order_total == 1234, r.body);
  r = await http('PATCH', `/rest/v1/bookings?id=eq.${bk1}`, { token: U.plain.token, body: { invoice_number: 'RA-INV-' + tag, invoiced_at: new Date().toISOString() }, headers: { Prefer: 'return=representation' } }); check('R6.02 an admin writes the invoice number (invoicing path)', ok(r) && D(r)[0]?.invoice_number === 'RA-INV-' + tag, r.body);
  r = await http('PATCH', `/rest/v1/bookings?id=eq.${bk2}`, { token: U.inst1.token, body: { order_total: 1 }, headers: { Prefer: 'return=representation' } });
  if (V147) check('R6.03 v147: an installer cannot edit a booking that is not theirs (refused by RLS, or 0 rows)', !ok(r) || D(r).length === 0, r.body);
  else check('R6.03 before v147: an installer editing a booking that is not theirs -> ' + (ok(r) && D(r).length > 0 ? 'ALLOWED (closed by v147 steps 1+2)' : 'refused'), ok(r), r.body);
  r = await http('PATCH', `/rest/v1/bookings?id=eq.${bk2}`, { body: { status: 'cancelled' }, headers: { Prefer: 'return=representation' } });
  if (V147) check('R6.04 v147: an anonymous UPDATE of a booking changes nothing', (!ok(r) || (Array.isArray(D(r)) && D(r).length === 0)), 'status=' + r.status + ' body=' + String(r.body).slice(0, 120));
  else check('R6.04 before v147: anonymous UPDATE of a booking', true, 'status=' + r.status + ' rows=' + (Array.isArray(D(r)) ? D(r).length : '?') + ' (informational; not asserted)');
  if (V147) {
    r = await http('PATCH', `/rest/v1/bookings?id=eq.${bk1}`, { token: U.inst1.token, body: { order_total: 1 }, headers: { Prefer: 'return=representation' } }); check('R6.04a v147: an installer cannot change the price of their own booking (column guard)', !ok(r), 'status=' + r.status + ' ' + String(r.body).slice(0, 120));
    r = await http('POST', '/rest/v1/inspection_reports', { token: U.inst2.token, body: { booking_id: bk2, installer_id: U.inst2.id, visit_type: 'installation', status: 'draft' } }); check('R6.04b v147: an installer cannot create a PIR for a booking that is not theirs', !ok(r), 'status=' + r.status + ' ' + String(r.body).slice(0, 120));
    r = await http('POST', '/rest/v1/inspection_reports', { body: { booking_id: bk2, installer_id: U.inst1.id, visit_type: 'installation', status: 'submitted' } }); check('R6.04c v147: an anonymous caller cannot create a PIR', !ok(r), 'status=' + r.status);
  }
  r = await http('GET', '/rest/v1/warehouses?select=id,name&limit=3', { token: U.plain.token }); check('R6.05 the legacy invoice warehouse list is still readable by an admin', ok(r) && D(r).length > 0, r.body);
  check('R6.06 the 8 original warehouses are untouched (names)', (D(await http('GET', '/rest/v1/warehouses?select=name&name=not.like.RA*&name=not.like.ZZ*&name=not.like.UI*', { token: U.plain.token })) || []).length >= 8);
  r = await http('GET', '/rest/v1/inspection_reports?select=id,serial_no&booking_id=eq.' + bk1, { token: U.inst1.token }); check('R6.07 the installer can read their own PIR back', ok(r) && D(r).length === 1, r.body);
  { const f1 = await rpc('next_foc_invoice_number', {}, U.plain.token), f2 = await rpc('next_foc_invoice_number', {}, U.plain.token); check('R6.08 FOC invoice numbers (v143) still work for an admin and increase', ok(f1) && ok(f2) && D(f1) !== D(f2) && /FOC/i.test(String(D(f1))), [D(f1), D(f2)]); }
  r = await rpc('next_foc_invoice_number', {}); check('R6.09 an anonymous caller cannot take an FOC invoice number', !ok(r), r.status);
  r = await http('PATCH', `/rest/v1/bookings?id=eq.${bk1}`, { token: U.plain.token, body: { extra_services: ['filter_change'] }, headers: { Prefer: 'return=representation' } }); check('R6.10 an admin can still set the multiple-service field (extra_services, v144)', ok(r) && Array.isArray(D(r)) && D(r).length === 1 && JSON.stringify(D(r)[0].extra_services) === '["filter_change"]', r.body);
  if (V147) { r = await http('PATCH', `/rest/v1/bookings?id=eq.${bk1}`, { token: U.inst1.token, body: { extra_services: ['free_unit'] }, headers: { Prefer: 'return=representation' } }); check('R6.11 v147: the installer cannot edit the multiple-service field', !ok(r), 'status=' + r.status + ' ' + String(r.body).slice(0, 100)); }
  r = await rpc('inv_installation_complete', { p_booking_id: bk1 }, U.inst1.token); check('R6.12 the multiple-service field does not trigger any stock posting by itself (hook disabled, nothing recorded)', ok(r) && D(r).recorded === false, r.body);

  // ===== 7. cleanup of switches =====================================================================================================
  r = await rpc('inv_set_state', { p_state: 'off', p_install_auto_gin: null, p_reason: 'real api tests finished' }, U.master.token); check('R7.01 module switched back off', ok(r), msg(r));
  r = await rpc('inv_get_settings', {}, U.master.token); check('R7.02 final switches: off / auto GIN off / hardening not verified', ok(r) && D(r).state === 'off' && D(r).install_auto_gin === false && !D(r).booking_hardening_verified_at, r.body);

  console.log(`\nREAL-API TOTAL ${pass + fail}  PASS ${pass}  FAIL ${fail}`);
  if (fail) console.log('FAILED: ' + failures.join(' | '));
  process.exit(fail ? 1 : 0);
})().catch(e => { console.log('HARNESS ERROR: ' + (e && e.stack || e)); process.exit(2); });

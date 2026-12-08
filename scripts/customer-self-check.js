#!/usr/bin/env node
// scripts/customer-self-check.js — direct smoke test of api/customer-self.js
// against the running local wrangler dev server. Exercises the actual
// endpoint over HTTP (not extracted/eval'd source), covering the full
// customer lifecycle this session moved off direct anon REST calls:
// profile get/update, booking create/list/cancel, and the no-token
// warranty-activation trust boundary.
//
// Run: node scripts/customer-self-check.js   (wrangler dev must be running)

require('../local-backend/scripts/_loadenv')();
const crypto = require('crypto');

const BASE = process.env.H2O_APP_BASE_URL || 'http://127.0.0.1:8787';
const PHONE = '966500099997';

function loadRootDevVars() {
  const fs = require('fs'), path = require('path');
  const p = path.join(__dirname, '..', '.dev.vars');
  for (const line of fs.readFileSync(p, 'utf8').split('\n')) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
}
loadRootDevVars();

function issueToken(phone, ttlSec = 3600) {
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  const payload = Buffer.from(JSON.stringify({ phone, exp })).toString('base64url');
  const sig = crypto.createHmac('sha256', process.env.CUSTOMER_TOKEN_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

const results = [];
function logResult(check, pass, detail) {
  results.push({ check, pass });
  console.log(`[${pass ? 'PASS' : 'FAIL'}] ${check}${detail ? ' - ' + detail : ''}`);
}

async function call(action, body) {
  const r = await fetch(`${BASE}/api/customer-self`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, ...(body || {}) })
  });
  const json = await r.json().catch(() => ({}));
  return { status: r.status, json };
}

(async () => {
  const { withRole } = require('../local-backend/db.js');
  await withRole('service_role', (c) => c.query('DELETE FROM bookings WHERE customer_phone = $1', [PHONE]));
  await withRole('service_role', (c) => c.query('DELETE FROM customers WHERE phone = $1', [PHONE]));

  const token = issueToken(PHONE);

  // no-token actions reject a missing/garbage token on token-gated actions
  const noToken = await call('profile-get', {});
  logResult('profile-get with no token -> 403', noToken.status === 403, JSON.stringify(noToken.json));

  const upsert = await call('customer-upsert-for-booking', { phone: PHONE, name: 'Customer-Self Test', city: 'Riyadh', address: '123 Test St' });
  logResult('customer-upsert-for-booking (no token needed) succeeds', upsert.status === 200 && upsert.json.ok, JSON.stringify(upsert.json));

  const profile = await call('profile-get', { token });
  logResult('profile-get with valid token returns the upserted row', profile.status === 200 && profile.json.data && profile.json.data.name === 'Customer-Self Test', JSON.stringify(profile.json));

  const updated = await call('profile-update', { token, name: 'Renamed Test', city: 'Jeddah', address: '456 Test Ave' });
  logResult('profile-update with valid token succeeds', updated.status === 200 && updated.json.ok, JSON.stringify(updated.json));

  const created = await call('booking-create', { token, slotDate: '2099-03-01', slotHour: 10, bookingType: 'installation', cityName: 'Jeddah' });
  logResult('booking-create with valid token succeeds and forces the verified phone', created.status === 200 && created.json.data && created.json.data.customer_phone === PHONE, JSON.stringify(created.json));
  const bookingId = created.json.data && created.json.data.id;

  const list = await call('bookings-list', { token });
  logResult('bookings-list returns the just-created booking', list.status === 200 && Array.isArray(list.json.data) && list.json.data.some((b) => b.id === bookingId), JSON.stringify(list.json.data && list.json.data.length));

  const otherToken = issueToken('966500099996');
  const crossCancel = await call('booking-cancel', { token: otherToken, bookingId });
  logResult('booking-cancel with a DIFFERENT phone\'s token is rejected (403)', crossCancel.status === 403, JSON.stringify(crossCancel.json));

  const cancel = await call('booking-cancel', { token, bookingId });
  logResult('booking-cancel with the owning phone\'s token succeeds', cancel.status === 200 && cancel.json.ok, JSON.stringify(cancel.json));

  const noSuchQr = await call('warranty-lookup-by-qr', { qrCode: 'DOES-NOT-EXIST-' + crypto.randomUUID() });
  logResult('warranty-lookup-by-qr (no token needed) handles an unknown code without throwing', noSuchQr.status === 200 && noSuchQr.json.data === null, JSON.stringify(noSuchQr.json));

  await withRole('service_role', (c) => c.query('DELETE FROM bookings WHERE customer_phone = $1', [PHONE]));
  await withRole('service_role', (c) => c.query('DELETE FROM customers WHERE phone = $1', [PHONE]));

  const fail = results.filter((r) => !r.pass);
  console.log(`\n${results.length - fail.length}/${results.length} checks passed`);
  process.exit(fail.length ? 1 : 0);
})();

// Static check of the PIR -> inventory hook in js/inspection-report.js (no database, no network).
// The behaviour behind the call is covered by scripts/inventory-db/tests/pir_tests.sql (gate closed => {reason:'disabled'}, failures => reconciliation).
// This script only guards the wiring: the hook must run after the booking is marked installed, only for installations,
// must be wrapped so it can never fail the PIR, and must pass nothing but the booking id (no serial, warehouse or actor).
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'js', 'inspection-report.js'), 'utf8');
let failed = 0;
const check = (name, fn) => { try { fn(); console.log('PASS  ' + name); } catch (e) { failed++; console.log('FAIL  ' + name + ' <- ' + e.message); } };
const ok = (c, m) => { if (!c) throw new Error(m || 'assertion failed'); };

const hookIdx = src.indexOf("rpc('inv_installation_complete'");
const updIdx = src.indexOf(".from('bookings').update(patch)");
const warrIdx = src.indexOf('createPendingWarranties(ctx.bookingId)');
const smsIdx = src.indexOf("fetch('/api/notify-report'");
check('the hook exists exactly once', () => ok(hookIdx > 0 && src.indexOf("rpc('inv_installation_complete'", hookIdx + 1) === -1));
check('it runs after the booking is updated to installed and after warranty tracking', () => ok(updIdx > 0 && hookIdx > updIdx && hookIdx > warrIdx));
check('it runs before the fire-and-forget SMS and before the activation-wait screen', () => ok(hookIdx < smsIdx && hookIdx < src.indexOf('showActivationWaitScreen(ctx.bookingId')));
const block = src.slice(src.lastIndexOf('if (isInstall)', hookIdx), hookIdx + 400);
check('it only runs for installation visits (isInstall)', () => ok(/^if \(isInstall\)/.test(block)));
check('it is wrapped in try/catch so an inventory failure can never fail the PIR', () => ok(/try \{[\s\S]*inv_installation_complete[\s\S]*\} catch \(ierr\)/.test(block)));
check('it sends only the booking id (no serial, warehouse, user or quantity from the browser)', () => {
  const m = src.slice(hookIdx).match(/rpc\('inv_installation_complete',\s*(\{[^}]*\})\)/);
  ok(m && /^\{\s*p_booking_id:\s*ctx\.bookingId\s*\}$/.test(m[1]), m && m[1]);
});
check('the original PIR submit steps are still present (status installed, proof, warranties, SMS)', () => ok(/status: 'installed'/.test(src) && /createPendingWarranties/.test(src) && /notify-report/.test(src)));
console.log(failed ? `\n${failed} CHECK(S) FAILED` : '\nALL CHECKS PASSED');
process.exit(failed ? 1 : 0);

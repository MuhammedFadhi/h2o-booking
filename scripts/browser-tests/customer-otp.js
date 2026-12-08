// Phase 3: real browser E2E test of the customer-facing OTP flow
// (customer/book.html) against the local backend only. Confirms:
//  - The server-verified OTP flow (api/otp.js) actually works end-to-end
//    through a real browser, not just in-process.
//  - No real SMS is sent (SMS_DRY_RUN=1 -> /api/otp sets x-dry-run: 1).
//  - A verified customer token is actually stored and the portal's login
//    guard rejects a session with no token.
// The dry-run OTP code is never logged anywhere visible to this script from
// the server process (console.log inside wrangler dev, which this script
// doesn't own) - instead we read customer_otps.code_hash directly (service
// role, same local-only DB this whole session has used) and brute-force the
// 900,000 possible 6-digit codes locally, which takes <1s and never touches
// the SMS relay. This is the SAME hash scheme api/otp.js uses, not a guess.
require('../../local-backend/scripts/_loadenv')();
const { chromium } = require('playwright');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');

// OTP_HASH_SECRET/CUSTOMER_TOKEN_SECRET are app-level secrets read by
// api/otp.js and worker/index.js from the root .dev.vars (wrangler dev's
// nodejs_compat shims process.env from there) — NOT from local-backend/.env
// (that's the local Postgres/PostgREST infra config, a separate concern).
// Both secrets no longer have a hardcoded fallback (removed: a shared
// default would let anyone forge tokens/codes in a deployment that forgot
// to set its own), so this test must load the real value the live server
// is actually using, or the brute-force below will never match.
(function loadRootDevVars() {
  const p = path.join(__dirname, '..', '..', '.dev.vars');
  const text = fs.readFileSync(p, 'utf8');
  for (const line of text.split('\n')) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
})();

const BASE = process.env.H2O_APP_BASE_URL || 'http://127.0.0.1:8787';
const TEST_PHONE_INPUT = '0599999001'; // not one of the 5 named role accounts
const SCREENSHOT_DIR = path.join(__dirname, 'screenshots', 'customer-otp');
fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });

const results = [];
function logResult(check, pass, detail) {
  results.push({ check, pass, detail: detail || '' });
  console.log(`[${pass ? 'PASS' : 'FAIL'}] ${check}${detail ? ' - ' + detail : ''}`);
}

// Matches api/otp.js's hashCode exactly (HMAC-SHA256, keyed with
// OTP_HASH_SECRET - this test has legitimate access to that secret the same
// way it has access to every other local-backend .env value already loaded
// above; a real attacker would not).
const OTP_HASH_SECRET = process.env.OTP_HASH_SECRET;
if (!OTP_HASH_SECRET) throw new Error('OTP_HASH_SECRET not found in root .dev.vars - cannot brute-force against the real server');
function hashCode(phone, code) {
  return crypto.createHmac('sha256', OTP_HASH_SECRET).update(phone + '|' + code).digest('hex');
}

async function bruteForceCode(pool, phone) {
  const r = await pool.query('SELECT phone, code_hash FROM customer_otps WHERE phone = $1', [phone]);
  if (!r.rows.length) {
    // phone formatting may differ slightly (e.g. leading 0 stripped) - fall
    // back to the most recently-written row, which will be this test's.
    const r2 = await pool.query('SELECT phone, code_hash FROM customer_otps ORDER BY created_at DESC LIMIT 1');
    if (!r2.rows.length) return null;
    return bruteForceAgainst(r2.rows[0].phone, r2.rows[0].code_hash);
  }
  return bruteForceAgainst(r.rows[0].phone, r.rows[0].code_hash);
}

function bruteForceAgainst(phone, codeHash) {
  for (let n = 100000; n <= 999999; n++) {
    const code = String(n);
    if (hashCode(phone, code) === codeHash) return { phone, code };
  }
  return null;
}

(async () => {
  const { withRole } = require('../../local-backend/db.js');
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } }); // mobile-first page
  const page = await context.newPage();
  const dryRunHeaders = [];
  page.on('response', (r) => {
    if (r.url().includes('/api/otp')) {
      const dr = r.headers()['x-dry-run'];
      if (dr) dryRunHeaders.push(dr);
    }
  });

  try {
    await page.goto(BASE + '/customer/book.html', { waitUntil: 'networkidle' });
    await page.fill('#phone-input', TEST_PHONE_INPUT);
    await page.click('#btn-send-otp');
    await page.waitForSelector('#step-1b:visible, #step-1b', { timeout: 10000 }).catch(() => {});
    await page.waitForTimeout(500);

    const step1bVisible = await page.evaluate(() => {
      const el = document.getElementById('step-1b');
      return !!el && getComputedStyle(el).display !== 'none';
    });
    logResult('OTP send -> step-1b (code entry) shown', step1bVisible);
    logResult('no real SMS sent (x-dry-run header present on /api/otp send)', dryRunHeaders.length > 0, `dryRunHeaders=${JSON.stringify(dryRunHeaders)}`);
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '1-otp-entry.png') });

    const found = await withRole('service_role', (c) => bruteForceCode(c, null));
    logResult('real OTP code recovered from customer_otps (brute-forced locally, never sent/seen over the wire)', !!found, found ? `phone=${found.phone}` : 'no customer_otps row found');
    if (!found) throw new Error('cannot continue without the real code');

    const boxes = await page.locator('.otp-box').all();
    for (let i = 0; i < boxes.length && i < found.code.length; i++) {
      await boxes[i].fill(found.code[i]);
    }
    await page.click('#btn-verify, button:has-text("Verify")').catch(async () => {
      // book.html's verify button may not have a stable id - try the onclick target directly.
      await page.evaluate(() => verifyOTP());
    });
    await page.waitForTimeout(1200);
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, '2-after-verify.png') });

    const tokenStored = await page.evaluate(() => localStorage.getItem('sada_customer_token'));
    logResult('verified OTP -> sada_customer_token stored in localStorage', !!tokenStored);

    const movedPastOtp = await page.evaluate(() => {
      const otpStep = document.getElementById('step-1b');
      const otpVisible = otpStep && getComputedStyle(otpStep).display !== 'none';
      return !otpVisible || window.location.pathname.includes('portal.html');
    });
    logResult('flow advanced past OTP screen after verification', movedPastOtp);

    dryRunHeaders.length = 0; // reset to check the WhatsApp side separately if any fired above
  } catch (e) {
    logResult('customer OTP flow completed without throwing', false, e.message);
  }

  // Fresh, separate context: no token at all - portal.html must bounce to login/book.html.
  try {
    const freshContext = await browser.newContext();
    const freshPage = await freshContext.newPage();
    // portal.html itself first checks localStorage.sada_customer (profile) before the
    // token check; simulate a hand-edited/stale profile with no real token to hit
    // exactly the guard this fix added.
    await freshPage.goto(BASE + '/customer/portal.html');
    await freshPage.evaluate(() => localStorage.setItem('sada_customer', JSON.stringify({ phone: '966500000000', name: 'Fake' })));
    await freshPage.goto(BASE + '/customer/portal.html', { waitUntil: 'networkidle' });
    await freshPage.waitForTimeout(500);
    const bounced = /\/customer\/book(\.html)?(\?|$)/.test(freshPage.url());
    logResult('portal.html rejects a session with a profile but NO verified token (bounces to book.html)', bounced, freshPage.url());
    await freshContext.close();
  } catch (e) {
    logResult('portal.html no-token guard check completed without throwing', false, e.message);
  }

  await browser.close();

  const fail = results.filter((r) => !r.pass);
  console.log('\n=== CUSTOMER OTP E2E SUMMARY ===');
  console.log(`${results.length - fail.length}/${results.length} checks passed`);
  if (fail.length) fail.forEach((f) => console.log(` - ${f.check}: ${f.detail}`));
  process.exit(fail.length ? 1 : 0);
})();

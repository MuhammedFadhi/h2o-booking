// Phase 3 browser acceptance test: logs in as each of the 5 local test
// roles, checks dashboard redirection, screenshots the Overview/landing
// view at 4 widths, checks for horizontal overflow and console errors, and
// exercises a couple of real interactions per role. Local backend only
// (LOCAL_DEV=1) — never touches Supabase dev/prod, never sends real
// SMS/WhatsApp (SMS_DRY_RUN/WHATSAPP_DRY_RUN=1 already set in .dev.vars).
// Password is read from env at runtime and NEVER logged.
require('../../local-backend/scripts/_loadenv')();
const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');

const BASE = process.env.H2O_APP_BASE_URL || 'http://127.0.0.1:8787';
const PASSWORD = process.env.H2O_TEST_PASSWORD;
if (!PASSWORD) { console.error('H2O_TEST_PASSWORD not set'); process.exit(1); }

const WIDTHS = [
  { name: 'desktop-1440', width: 1440, height: 900 },
  { name: 'laptop-1024', width: 1024, height: 768 },
  { name: 'tablet-768', width: 768, height: 1024 },
  { name: 'mobile-390', width: 390, height: 844 },
];

const SCREENSHOT_DIR = path.join(__dirname, 'screenshots');

const ROLES = [
  { key: 'master', email: 'h2o.master.test@example.com', loginPath: '/admin/login.html', expectUrlIncludes: '/admin/dashboard.html', hasAnalyticsPerm: true },
  { key: 'admin', email: 'h2o.admin.test@example.com', loginPath: '/admin/login.html', expectUrlIncludes: '/admin/dashboard.html', hasAnalyticsPerm: false },
  { key: 'limited-admin', email: 'h2o.limited.test@example.com', loginPath: '/admin/login.html', expectUrlIncludes: '/admin/dashboard.html', hasAnalyticsPerm: false },
  { key: 'installer', email: 'h2o.installer.test@example.com', loginPath: '/installer/login.html', expectUrlIncludes: '/installer/portal.html' },
  { key: 'sales', email: 'h2o.sales.test@example.com', loginPath: '/admin/login.html', expectUrlIncludes: '/sales/portal.html' },
];

const results = [];

function logResult(role, check, pass, detail) {
  results.push({ role, check, pass, detail: detail || '' });
  console.log(`[${pass ? 'PASS' : 'FAIL'}] ${role} - ${check}${detail ? ' - ' + detail : ''}`);
}

async function loginAs(page, role) {
  const consoleErrors = [];
  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
  page.on('pageerror', (err) => consoleErrors.push(String(err)));

  await page.goto(BASE + role.loginPath, { waitUntil: 'networkidle' });
  await page.fill('#email', role.email);
  await page.fill('#password', PASSWORD);
  await page.click('#login-btn');
  const expectBase = role.expectUrlIncludes.replace(/\.html$/, '');
  await page.waitForURL((u) => u.href.includes(expectBase), { timeout: 15000 }).catch(() => {});
  await page.waitForLoadState('networkidle').catch(() => {});

  const landedUrl = page.url();
  const redirectOk = landedUrl.includes(expectBase);
  logResult(role.key, 'login + dashboard redirect', redirectOk, landedUrl);
  return { consoleErrors };
}

async function checkOverflowAndScreenshot(page, role, widthCfg, tag) {
  await page.setViewportSize({ width: widthCfg.width, height: widthCfg.height });
  await page.waitForTimeout(350); // let CSS settle/reflow
  const overflow = await page.evaluate(() => {
    const docW = document.documentElement.scrollWidth;
    const winW = window.innerWidth;
    return { scrollWidth: docW, innerWidth: winW, overflowing: docW > winW + 2 };
  });
  logResult(role.key, `no horizontal overflow @ ${widthCfg.name}`, !overflow.overflowing,
    `scrollWidth=${overflow.scrollWidth} innerWidth=${overflow.innerWidth}`);

  const dir = path.join(SCREENSHOT_DIR, role.key);
  fs.mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, `${tag}-${widthCfg.name}.png`), fullPage: true });
}

async function testMasterOrAdmin(page, role, hasAnalyticsPerm) {
  for (const w of WIDTHS) {
    await checkOverflowAndScreenshot(page, role, w, 'overview');
  }
  // KPI/chart/quick-link interaction: open Analytics panel (desktop width)
  await page.setViewportSize({ width: 1440, height: 900 });
  const got403 = [];
  page.on('response', (r) => { if (r.status() === 403 && r.url().includes('/api/admin/insights')) got403.push(r.url()); });
  try {
    await page.evaluate(() => { if (typeof showPanel === 'function') showPanel('analytics'); });
    await page.waitForTimeout(600);
    const dir = path.join(SCREENSHOT_DIR, role.key);
    await page.screenshot({ path: path.join(dir, 'analytics-panel.png'), fullPage: true });

    if (!hasAnalyticsPerm) {
      // Commit 8beb923 deliberately changed /api/admin/insights' 'analytics'
      // action from requirePerm(ctx,'analytics') to just requireAdmin(ctx) -
      // "Admin sees all operational sections but no money, regardless of
      // their 'analytics' permission flag." Analytics is now merged into the
      // ungated 'overview' panel (PANEL_PERM.overview = null, see
      // admin/dashboard.html) for every signed-in admin; money is redacted
      // server-side for non-owners instead of being permission-gated. So a
      // direct API call is expected to succeed (200) for every admin role,
      // with money fields absent from the response for a non-owner.
      const direct = await page.evaluate(async () => {
        const { data: { session } } = await db.auth.getSession();
        const r = await fetch('/api/admin/insights', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + session.access_token },
          body: JSON.stringify({ action: 'analytics' }),
        });
        const json = await r.json().catch(() => ({}));
        return { status: r.status, hasRevenue: 'revenue' in json };
      });
      logResult(role.key, 'direct API call to insights (analytics) succeeds (200) with money fields redacted for non-owner',
        direct.status === 200 && direct.hasRevenue === false, `status=${direct.status} hasRevenue=${direct.hasRevenue}`);
      return;
    }

    logResult(role.key, 'Analytics panel opens', got403.length === 0);
    const drillCount = await page.locator('.an-drill').count();
    if (drillCount > 0) {
      await page.locator('.an-drill').first().click({ timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(500);
      const backBanner = await page.locator('[data-an-back]').count();
      logResult(role.key, 'drill-down navigates + back banner present', backBanner > 0, `drillCount=${drillCount}`);
      await page.screenshot({ path: path.join(dir, 'drilldown-result.png'), fullPage: true });
    } else {
      logResult(role.key, 'drill-down elements present', false, 'expected .an-drill elements for a role with analytics access');
    }
  } catch (e) {
    logResult(role.key, 'Analytics panel opens', false, e.message);
  }
  await page.evaluate(() => { if (typeof showPanel === 'function') showPanel('overview'); }).catch(() => {});
}

async function testInstaller(page, role) {
  for (const w of WIDTHS) {
    await checkOverflowAndScreenshot(page, role, w, 'overview');
  }
  await page.setViewportSize({ width: 390, height: 844 });
  const nextJob = await page.locator('.next-job').count().catch(() => 0);
  logResult(role.key, 'next-job widget present', nextJob > 0, `count=${nextJob}`);
  const recentStrip = await page.locator('.recent-strip').count().catch(() => 0);
  logResult(role.key, 'recent-activity strip present', recentStrip > 0, `count=${recentStrip}`);
}

async function testSales(page, role) {
  for (const w of WIDTHS) {
    await checkOverflowAndScreenshot(page, role, w, 'overview');
  }
  await page.setViewportSize({ width: 1024, height: 768 });
  const statsRow = await page.locator('#stats-row').count().catch(() => 0);
  logResult(role.key, 'stats row present', statsRow > 0);
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  for (const role of ROLES) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    try {
      const { consoleErrors } = await loginAs(page, role);
      if (role.key === 'installer') await testInstaller(page, role);
      else if (role.key === 'sales') await testSales(page, role);
      else await testMasterOrAdmin(page, role, role.hasAnalyticsPerm);
      // A 403 on /api/admin/insights is EXPECTED (and asserted separately
      // above) for a role without the analytics permission - don't double-
      // count it as an unexpected console error.
      const unexpectedErrors = consoleErrors.filter((e) => !(role.hasAnalyticsPerm === false && /403/.test(e) && /failed to load resource/i.test(e)));
      logResult(role.key, 'no unexpected console errors during session', unexpectedErrors.length === 0, unexpectedErrors.slice(0, 3).join(' | '));
    } catch (e) {
      logResult(role.key, 'session completed without throwing', false, e.message);
    } finally {
      await context.close();
    }
  }
  await browser.close();

  const fail = results.filter((r) => !r.pass);
  console.log('\n=== SUMMARY ===');
  console.log(`${results.length - fail.length}/${results.length} checks passed`);
  if (fail.length) {
    console.log('FAILURES:');
    fail.forEach((f) => console.log(` - [${f.role}] ${f.check}: ${f.detail}`));
  }
  fs.writeFileSync(path.join(__dirname, 'last-run-results.json'), JSON.stringify(results, null, 2));
  process.exit(fail.length ? 1 : 0);
})();

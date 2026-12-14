// Browser checks for the Staff role against the LOCAL stack (127.0.0.1:8787).
// Run: node scripts/browser-tests/staff.js
require('../../local-backend/scripts/_loadenv')();
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright');

const BASE = 'http://127.0.0.1:8787';
const PASSWORD = process.env.H2O_TEST_PASSWORD;
if (!PASSWORD) { console.error('H2O_TEST_PASSWORD not set'); process.exit(1); }
const SHOTS = path.join(__dirname, 'screenshots');
fs.mkdirSync(SHOTS, { recursive: true });

const PANELS = ['overview', 'crm-overview', 'analytics', 'whatsapp', 'leads', 'followups', 'bulksms', 'bookings', 'sms', 'products', 'warranties', 'reminders', 'amc', 'customers', 'reports', 'invoices', 'salesreport', 'increport', 'slots', 'promocodes', 'sms-settings', 'zatca', 'zatca-pending', 'installers', 'passwords', 'incentives', 'activity'];
const GRANTABLE = ['crm-overview', 'whatsapp', 'leads', 'followups', 'bookings', 'sms', 'customers', 'warranties', 'amc', 'reports'];
const DEFAULT_PANELS = ['whatsapp', 'leads', 'followups', 'bookings', 'customers'];

let passed = 0, failed = 0;
const ok = (cond, name, detail) => {
  if (cond) { passed++; console.log('  PASS  ' + name); }
  else { failed++; console.log('  FAIL  ' + name + (detail !== undefined ? '  ->  ' + JSON.stringify(detail).slice(0, 400) : '')); }
};

async function session(browser, email, password = PASSWORD, viewport = { width: 1440, height: 900 }) {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  const problems = [];
  page.on('pageerror', (e) => problems.push('script error: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) problems.push('console: ' + m.text().slice(0, 200)); });
  page.on('response', (r) => {
    const u = r.url();
    if (r.status() >= 400 && u.startsWith(BASE) && !/favicon|\/auth\/v1\/token/.test(u)) problems.push(`${r.status()} ${u.slice(BASE.length, BASE.length + 90)}`);
  });
  page.on('dialog', (d) => d.dismiss());
  await page.goto(BASE + '/admin/login.html');
  await page.fill('#email', email);
  await page.fill('#password', password);
  await page.click('#login-btn');
  return { context, page, problems };
}
const activePanel = (page) => page.evaluate(() => [...document.querySelectorAll('.panel.active')].map((p) => p.id.replace('panel-', '')).join(','));
const visibleNav = (page) => page.evaluate(() => [...document.querySelectorAll('.sidebar .nav-item')]
  .filter((el) => getComputedStyle(el).display !== 'none')
  .map((el) => /showPanel\('([^']+)'/.exec(el.getAttribute('onclick'))[1]));
const settle = (page) => page.waitForLoadState('networkidle').catch(() => {});
const ready = async (page) => {
  await page.waitForURL(/dashboard/, { timeout: 20000 });
  await page.waitForFunction(() => window.ACCESS && document.getElementById('admin-email').textContent.includes('@'), null, { timeout: 20000 });
  await settle(page);
  await page.waitForTimeout(800);
};

(async () => {
  const browser = await chromium.launch();
  const stamp = Date.now().toString().slice(-6);
  const uiEmail = `h2o.staffui.${stamp}@example.com`;

  console.log('\n[1] Staff signs in at /admin/login');
  let s = await session(browser, 'h2o.staff.test@example.com');
  await ready(s.page);
  ok(/\/admin\/dashboard/.test(s.page.url()), 'lands on the dashboard', s.page.url());
  const nav = await visibleNav(s.page);
  ok([...nav].sort().join() === [...DEFAULT_PANELS].sort().join(), 'sidebar shows only the five default sections', nav);
  ok(DEFAULT_PANELS.includes(await activePanel(s.page)), 'opens on a granted section, not Overview', await activePanel(s.page));
  const tabs = await s.page.evaluate(() => [...document.querySelectorAll('#topnav .topnav-tab:not([hidden])')].map((t) => t.dataset.panel || t.dataset.panels));
  ok(tabs.length > 0 && tabs.every((t) => DEFAULT_PANELS.includes(t)), 'top navigation shows only granted sections', tabs);
  ok((await s.page.textContent('#profile-role-label')).trim() === 'Staff', 'labelled Staff');
  await s.page.screenshot({ path: path.join(SHOTS, 'staff-home.png') });

  console.log('\n[2] Typing a URL does not open a section that is not granted');
  const opened = [];
  for (const panel of PANELS.filter((p) => !DEFAULT_PANELS.includes(p))) {
    await s.page.goto(`${BASE}/admin/dashboard.html?panel=${panel}`);
    await ready(s.page);
    const now = await activePanel(s.page);
    if (now === panel || !DEFAULT_PANELS.includes(now)) opened.push([panel, now]);
  }
  ok(!opened.length, `all ${PANELS.length - DEFAULT_PANELS.length} other panels are refused by URL`, opened);
  const forced = await s.page.evaluate(() => { showPanel('analytics'); showPanel('overview'); showPanel('invoices'); return [...document.querySelectorAll('.panel.active')].map((p) => p.id); });
  ok(forced.length === 1 && DEFAULT_PANELS.includes(forced[0].replace('panel-', '')), 'calling showPanel() directly is refused too', forced);

  console.log('\n[3] Each default section opens cleanly');
  for (const panel of DEFAULT_PANELS) {
    s.problems.length = 0;
    await s.page.goto(`${BASE}/admin/dashboard.html?panel=${panel}`);
    await ready(s.page);
    await s.page.waitForTimeout(1200);
    ok((await activePanel(s.page)) === panel && !s.problems.length, `${panel} loads with no errors or refused requests`, s.problems.slice(0, 5));
    await s.page.screenshot({ path: path.join(SHOTS, `staff-${panel}.png`) });
  }
  await s.page.goto(`${BASE}/admin/dashboard.html?panel=bookings`);
  await ready(s.page);
  const banned = await s.page.evaluate(() => [...document.querySelectorAll('[onclick]')]
    .filter((el) => /(adminMarkComplete|adminUndoComplete|deleteBookingPermanently|exportBookingsCSV|printInvoice)\(/.test(el.getAttribute('onclick')) && el.offsetParent !== null)
    .map((el) => el.getAttribute('onclick').slice(0, 40)));
  ok(!banned.length, 'no complete / delete / invoice / export buttons are shown', banned);
  ok(await s.page.evaluate(() => document.querySelectorAll('#bookings-table tr').length > 1), 'the bookings list has rows');
  await s.context.close();

  console.log('\n[4] Master Admin: User Management → Staff');
  const m = await session(browser, 'h2o.master.test@example.com');
  await ready(m.page);
  await m.page.goto(`${BASE}/admin/dashboard.html?panel=installers`);
  await ready(m.page);
  ok(await m.page.isVisible('#installers-table'), 'Installers tab is the default, as before');
  m.problems.length = 0;
  await m.page.click('[data-um-tab="staff"]');
  await m.page.waitForSelector('#staff-view-body table');
  ok(!(await m.page.isVisible('#installers-table')), 'Staff tab replaces the account cards');
  const row = `[data-staff-row="${uiEmail}"]`;
  const toastGone = () => m.page.waitForSelector('#staff-modal .modal', { state: 'detached', timeout: 15000 });
  await m.page.click('[data-staff-act="add"]');
  const ticked = await m.page.$$eval('#staff-modal input[name="staff-section"]:checked', (els) => els.map((e) => e.value));
  ok(ticked.sort().join() === 'bookings,customers,followups,leads,whatsapp', 'Add Staff has the five defaults ticked', ticked);
  ok((await m.page.$$('#staff-modal input[name="staff-section"]')).length === 10, 'exactly the ten day-to-day sections are offered');
  await m.page.fill('#staff-name', 'UI Check');
  await m.page.fill('#staff-email', uiEmail);
  await m.page.fill('#staff-phone', '0500000000');
  await m.page.fill('#staff-password', PASSWORD);
  await m.page.screenshot({ path: path.join(SHOTS, 'staff-admin-add.png') });
  await m.page.click('#staff-modal-ok'); await toastGone();
  await m.page.waitForSelector(row);
  ok(true, 'staff member appears in the list');
  await m.page.click(`${row} [data-staff-act="edit"]`);
  for (const key of ['bookings', 'followups', 'leads', 'whatsapp', 'customers']) await m.page.uncheck(`#staff-modal input[value="${key}"]`);
  await m.page.check('#staff-modal input[value="amc"]');
  await m.page.click('#staff-modal-ok'); await toastGone();
  await m.page.waitForFunction((sel) => /AMC Contracts/.test(document.querySelector(sel)?.textContent || '') && !/Leads/.test(document.querySelector(sel).textContent), row);
  ok(true, 'sections can be edited');
  await m.page.screenshot({ path: path.join(SHOTS, 'staff-admin-members.png') });
  await m.page.click(`${row} [data-staff-act="deactivate"]`); await m.page.click('#staff-modal-ok'); await toastGone();
  await m.page.waitForFunction((sel) => /Deactivated/.test(document.querySelector(sel)?.textContent || ''), row);
  ok(true, 'deactivate');

  const d = await session(browser, uiEmail);
  await d.page.waitForSelector('#error-msg', { state: 'visible' });
  ok(/login/.test(d.page.url()), 'a deactivated staff member stays on the sign-in page with an error', await d.page.textContent('#error-msg'));
  await d.context.close();

  await m.page.click(`${row} [data-staff-act="reactivate"]`); await m.page.click('#staff-modal-ok'); await toastGone();
  await m.page.waitForFunction((sel) => /Active/.test(document.querySelector(sel)?.textContent || ''), row);
  ok(true, 'reactivate');
  await m.page.click('[data-staff-view="access"]');
  await m.page.click(`${row} [data-staff-act="password"]`);
  await m.page.fill('#staff-password', PASSWORD + 'z1');
  await m.page.fill('#staff-password2', 'different-password');
  await m.page.click('#staff-modal-ok');
  await m.page.waitForSelector('#staff-modal-error', { state: 'visible' });
  ok(true, 'mismatched passwords are refused in the dialog');
  await m.page.fill('#staff-password2', PASSWORD + 'z1');
  await m.page.click('#staff-modal-ok'); await toastGone();
  ok(true, 'reset password');
  await m.page.screenshot({ path: path.join(SHOTS, 'staff-admin-access.png') });

  await m.page.waitForTimeout(1200);
  const one = await session(browser, uiEmail, PASSWORD + 'z1');
  await ready(one.page);
  ok((await visibleNav(one.page)).join() === 'amc' && (await activePanel(one.page)) === 'amc', 'with one section they see only that section', await visibleNav(one.page));
  await m.page.click(`${row} [data-staff-act="signout"]`); await m.page.click('#staff-modal-ok'); await toastGone();
  await one.page.reload();
  await one.page.waitForURL(/login/, { timeout: 20000 });
  ok(true, 'after "Sign out sessions" their next page load asks them to sign in');
  await one.context.close();

  await m.page.click('[data-staff-view="activity"]');
  await m.page.waitForSelector('#staff-activity-person');
  const value = await m.page.$$eval('#staff-activity-person option', (els) => els.find((e) => e.textContent === 'UI Check').value);
  await m.page.selectOption('#staff-activity-person', value);
  await m.page.waitForFunction(() => /added staff/.test(document.getElementById('staff-view-body').textContent));
  const text = await m.page.textContent('#staff-view-body');
  ok(['added staff', 'changed', 'deactivated', 'reactivated', 'reset the password', 'signed'].every((w) => text.includes(w)), 'Activity lists every action');
  await m.page.screenshot({ path: path.join(SHOTS, 'staff-admin-activity.png') });
  await m.page.click('[data-staff-view="members"]');
  await m.page.click(`${row} [data-staff-act="delete"]`); await m.page.click('#staff-modal-ok'); await toastGone();
  await m.page.waitForSelector(row, { state: 'detached' });
  ok(true, 'delete');
  ok(!m.problems.length, 'no errors while managing staff', m.problems.slice(0, 5));
  await m.context.close();

  console.log('\n[5] Admins');
  const lim = await session(browser, 'h2o.limited.test@example.com');
  await ready(lim.page);
  ok(!(await visibleNav(lim.page)).includes('installers'), 'Admin without team has no User Management');
  await lim.context.close();
  const adm = await session(browser, 'h2o.admin.test@example.com');
  await ready(adm.page);
  await adm.page.goto(`${BASE}/admin/dashboard.html?panel=installers`);
  await ready(adm.page);
  await adm.page.click('[data-um-tab="staff"]');
  await adm.page.waitForSelector('[data-staff-act="add"]');
  ok(true, 'Admin with team has the Staff tab');
  ok((await adm.page.textContent('#profile-role-label')).trim() === 'Admin' && (await visibleNav(adm.page)).includes('overview'), 'Admin dashboard is unchanged');
  await adm.context.close();

  console.log('\n[6] A staff member holding all ten sections');
  const api = await session(browser, 'h2o.master.test@example.com');
  await ready(api.page);
  const allEmail = `h2o.staffall.${stamp}@example.com`;
  const made = await api.page.evaluate(async ([email, password]) => {
    const { data: { session: x } } = await db.auth.getSession();
    const post = (body) => fetch('/api/admin/user-ops', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + x.access_token }, body: JSON.stringify(body) }).then((r) => r.json());
    return post({ action: 'create-staff', name: 'All Sections', email, password, sections: ['crm_overview', 'whatsapp', 'leads', 'followups', 'bookings', 'booking_link', 'customers', 'active_units', 'amc', 'inspection_reports'] });
  }, [allEmail, PASSWORD]);
  const all = await session(browser, allEmail);
  await ready(all.page);
  ok((await visibleNav(all.page)).sort().join() === [...GRANTABLE].sort().join(), 'sidebar shows exactly the ten', await visibleNav(all.page));
  for (const panel of GRANTABLE) {
    all.problems.length = 0;
    await all.page.goto(`${BASE}/admin/dashboard.html?panel=${panel}`);
    await ready(all.page);
    await all.page.waitForTimeout(1000);
    ok((await activePanel(all.page)) === panel && !all.problems.length, `${panel} loads cleanly`, all.problems.slice(0, 5));
  }
  await all.context.close();
  const phone = await session(browser, 'h2o.staff.test@example.com', PASSWORD, { width: 390, height: 844 });
  await ready(phone.page);
  await phone.page.screenshot({ path: path.join(SHOTS, 'staff-mobile.png') });
  const overflow = await phone.page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  ok(overflow <= 2, 'no sideways scrolling on a phone', overflow);
  await phone.context.close();

  await api.page.evaluate(async (id) => {
    const { data: { session: x } } = await db.auth.getSession();
    await fetch('/api/admin/user-ops', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + x.access_token }, body: JSON.stringify({ action: 'delete-staff', userId: id }) });
  }, made.id);
  await api.context.close();

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('CRASH', e.message); process.exit(1); });

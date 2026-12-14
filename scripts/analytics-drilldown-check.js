#!/usr/bin/env node
// scripts/analytics-drilldown-check.js — extracts the REAL Analytics
// drill-down rendering code straight out of admin/dashboard.html (brace-
// matched, not retyped) and runs loadAnalytics() against it with fixture
// data in a sandboxed vm, deliberately using row labels/names/reasons that
// contain both " and ' — exactly the class of value that silently broke 46
// of 62 drill-down links by closing an onclick="..." attribute early when a
// JSON.stringify()'d value landed inside it. Fails if:
//   1. any element in the rendered markup has an inline on* handler
//      (two static, argument-free footer buttons are an explicit exception —
//      see ALLOWED_INLINE below — everything else must go through the
//      data-an-drill registry + delegated listener)
//   2. any data-an-drill="<key>" in the markup has no matching entry in
//      window.__anDrillRegistry
//   3. the rendered HTML's tags don't balance
//
// Run: node scripts/analytics-drilldown-check.js
// No DB/network access needed — pure static extraction + sandboxed eval.

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const DASHBOARD = fs.readFileSync(path.join(__dirname, '..', 'admin', 'dashboard.html'), 'utf8');

let failures = 0, checks = 0;
async function check(name, fn) {
  checks++;
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (e) {
    failures++;
    console.log(`FAIL  ${name}`);
    console.log(`      ${e.message}`);
  }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }

// ── extraction helpers (same brace-matching technique as rbac-check.js's
//    extractBlock/extractLine — pulls the literal source, never retypes it) ──
function extractBalanced(src, marker, openChar, closeChar) {
  const start = src.indexOf(marker);
  if (start === -1) throw new Error(`marker not found: ${marker}`);
  const openIdx = src.indexOf(openChar, start);
  if (openIdx === -1) throw new Error(`no '${openChar}' after marker: ${marker}`);
  let depth = 0, i = openIdx;
  for (; i < src.length; i++) {
    if (src[i] === openChar) depth++;
    else if (src[i] === closeChar) { depth--; if (depth === 0) { i++; break; } }
  }
  return src.slice(start, i);
}
// A plain extractBalanced(src, marker, '{', '}') breaks on a signature like
// `function anSourceRows(rows, { total, ... } = {}) {` — indexOf('{', start)
// finds the destructured PARAMETER's brace, not the function body's, so the
// depth count closes early. Appending ' {' to the marker instead pins the
// search to the real body-opening brace and pre-counts any braces already
// inside the signature itself, so destructured params are handled too.
function extractFn(src, signature) {
  const marker = signature + ' {';
  const start = src.indexOf(marker);
  if (start === -1) throw new Error(`marker not found: ${marker}`);
  let depth = 0;
  for (const ch of marker) { if (ch === '{') depth++; else if (ch === '}') depth--; }
  let i = start + marker.length;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) { i++; break; } }
  }
  return src.slice(start, i);
}
function extractLine(src, markerStart) {
  const start = src.indexOf(markerStart);
  if (start === -1) throw new Error(`marker not found: ${markerStart}`);
  const end = src.indexOf('\n', start);
  return src.slice(start, end === -1 ? src.length : end).trim();
}

// ── pull every real function/const the Analytics render path depends on ──
const SRC = [
  extractLine(DASHBOARD, 'const escB = '),
  extractFn(DASHBOARD, 'function ldIcon(name, cls)'),
  extractFn(DASHBOARD, 'function ldDeltaHtml(info)'),
  extractFn(DASHBOARD, 'function ldSparkBars(values)'),
  extractFn(DASHBOARD, 'function ldInitials(name)'),
  extractLine(DASHBOARD, 'const ldNf = '),
  // E7 (UI/UX cleanup): "N booking(s)"/"N lead(s)" singular/plural helper,
  // now used throughout loadAnalytics()'s tooltips/titles.
  extractLine(DASHBOARD, 'const ldPlural = '),
  extractFn(DASHBOARD, 'function fmtSAR(n)'),
  extractFn(DASHBOARD, 'function fmtPct(n, withSign)'),
  extractFn(DASHBOARD, 'function can(key)'),
  extractFn(DASHBOARD, 'function analyticsPeriod()'),
  extractBalanced(DASHBOARD, 'const PANEL_PERM = ', '{', '}') + ';',
  extractBalanced(DASHBOARD, 'const ANALYTICS_PERIODS = ', '[', ']') + ';',
  extractFn(DASHBOARD, 'function anGoto(panel, applyFn)'),
  extractFn(DASHBOARD, 'function anBackBannerHtml()'),
  extractFn(DASHBOARD, 'function anShowBackBanner(panel)'),
  extractLine(DASHBOARD, 'window.__anDrillRegistry = {};'),
  extractLine(DASHBOARD, 'let anDrillKeyCounter = 0;'),
  extractFn(DASHBOARD, 'function anRegisterDrill(fn)'),
  extractLine(DASHBOARD, 'let anDrillDelegationWired = false;'),
  extractFn(DASHBOARD, 'function anWireDrillDelegation()'),
  extractFn(DASHBOARD, 'function anDrill(targetPanel, tooltip, fn, inner)'),
  extractFn(DASHBOARD, 'function anViewAll(targetPanel, label, fn)'),
  extractFn(DASHBOARD, 'function anGotoInvoices(method)'),
  extractFn(DASHBOARD, 'function anPeriodRange()'),
  extractFn(DASHBOARD, 'function anDeltaInfo(pct)'),
  extractFn(DASHBOARD, 'function anDeltaHtml(pct)'),
  extractFn(DASHBOARD, 'function anEmptyBox(icon, title, sub)'),
  extractFn(DASHBOARD, 'function anHero(data)'),
  extractFn(DASHBOARD, 'function anKpiTile(icon, label, value, sub, changePct, sparkValues, drill)'),
  extractBalanced(DASHBOARD, 'const AN_STATUS_META = ', '{', '}') + ';',
  extractFn(DASHBOARD, 'function anPipelineRows(statusBreakdown, total)'),
  extractFn(DASHBOARD, 'function anFunnel(f, avgDays)'),
  extractFn(DASHBOARD, 'function anSourceRows(rows, { total, pct, emptyTitle, emptySub, rowLink, stack } = {})'),
  extractFn(DASHBOARD, 'function anCountRows(obj, icon, emptyTitle, rowLink, stack)'),
  extractFn(DASHBOARD, 'function anSalesLeaderboardHtml(rows)'),
  extractFn(DASHBOARD, 'function anInstallerRows(workload)'),
  extractFn(DASHBOARD, 'function anWarrantyMiniGrid(exp)'),
  extractFn(DASHBOARD, 'function anHeatmap(cells)'),
  extractFn(DASHBOARD, 'function analyticsSkeletonHTML()'),
  // E5 (UI/UX cleanup): loadAnalytics()'s own "Download Monthly Report" button
  // now renders an inline SVG icon via this const instead of a bare emoji.
  extractLine(DASHBOARD, 'const ICON_DOWNLOAD = '),
  extractFn(DASHBOARD, 'function anDrawCharts(data)'),
  extractFn(DASHBOARD, 'function anScheduleRedraw()'),
  extractFn(DASHBOARD, 'function anObserveChartContainers()'),
  extractFn(DASHBOARD, 'async function loadAnalytics()'),
].join('\n\n');

// LD_ICONS is a large literal SVG-path lookup table, irrelevant to this
// check (we only care about markup structure, not icon artwork) — a Proxy
// that answers any key keeps ldIcon()'s real code path exercised without
// retyping that whole table here.
const LD_ICONS_STUB = 'const LD_ICONS = new Proxy({}, { get: () => "M0 0" });';
const FULL_SRC = `${LD_ICONS_STUB}\n\n${SRC}`;

// window.ACCESS.owner === true exercises every interactive (data-an-drill)
// branch; a second pass with owner:false/perms:[] exercises the plain-text
// fallback branches instead. Both must render with balanced tags and zero
// inline handlers.
const ALLOWED_INLINE = new Set([
  // Static, argument-free, no interpolated data — not drill-downs, not the
  // reported bug (that was always about a spliced VALUE inside an on*
  // attribute). Left as plain onclick deliberately.
  'onclick="downloadMonthlyReport()"',
  'onclick="normalizeCityData()"',
]);

// Adversarial fixture: every label/name/reason below carries BOTH " and '
// on purpose — this is exactly the shape of value that broke the old
// onclick="...JSON.stringify(value)..." links.
function fixtureData() {
  return {
    periodLabel: 'Last 30 days', periodFrom: '2026-01-01T00:00:00.000Z', periodTo: '2026-01-31T00:00:00.000Z',
    totalBookings: 42, installed: 30, cancelled: 2, revenue: 123456.78, vatCollected: 6543.21, avgOrder: 2938.5,
    activeWarr: 160, dueSoon: 12, invoiceCount: 38,
    completionRate: 71.4, cancellationRate: 4.8,
    kpiChange: { totalBookings: 5.2, revenue: -3.1, avgOrder: 1.0 },
    trend: [
      { label: 'Wk 1', count: 10, rev: 30000, start: '2026-01-01T00:00:00.000Z', end: '2026-01-08T00:00:00.000Z' },
      { label: 'Wk 2', count: 20, rev: 50000, start: '2026-01-08T00:00:00.000Z', end: '2026-01-15T00:00:00.000Z' }
    ],
    paymentMethods: { Cash: 10, Card: 15, 'Bank Transfer': 5 },
    referralSources: { 'Google "Ads"': 8, "O'Reilly Referral": 4 },
    citiesBreakdown: { 'Al Ahsa "East"': 12, "O'Side": 5, 'Riyadh': 9 },
    topProducts: { 'RO-100 "Pro"': 7, "D'Lux Filter": 3 },
    statusBreakdown: { completed: 10, installed: 20, in_progress: 5, upcoming: 4, cancelled: 2 },
    heatmap: [{ weekday: 1, hour: 10, count: 5 }, { weekday: 2, hour: 14, count: 3 }],
    installerWorkload: [
      { name: 'Mohd "Ace" Khan', completed: 12 },
      { name: "O'Brien", completed: 8 },
      { name: 'Unassigned', completed: 2 }
    ],
    warrantyExpiring: { overdue: 4, d30: 6, d60: 3, d90: 2 },
    leadConversion: { total: 50, converted: 20, rate: 40 },
    leadFunnel: { leads: 50, inProgress: 15, converted: 20, installed: 18 },
    conversionBySource: [
      { source: 'Google "Ads"', total: 20, converted: 8, rate: 40 },
      { source: "O'Reilly Referral", total: 10, converted: 2, rate: 20 }
    ],
    lostReasons: { 'Too "expensive"': 5, "Didn't like it": 3 },
    avgDaysToConvert: 3.4,
    salesLeaderboard: [
      { name: 'Direct (no agent)', bookings: 10, installed: 8, revenue: 40000, avgOrder: 5000, share: 30 },
      { name: 'Jane "Closer" Doe', bookings: 8, installed: 6, revenue: 30000, avgOrder: 5000, share: 20 }
    ]
  };
}

const VOID_ELEMENTS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
function checkTagBalance(html) {
  const tagRe = /<\/?([a-zA-Z][a-zA-Z0-9-]*)(?:"[^"]*"|'[^']*'|[^'">])*?(\/?)>/g;
  const stack = [];
  const errors = [];
  let m;
  while ((m = tagRe.exec(html))) {
    const [full, name, selfClose] = m;
    const lname = name.toLowerCase();
    const isClosing = full[1] === '/';
    if (isClosing) {
      if (!stack.length) { errors.push(`stray closing </${lname}> near index ${m.index}`); continue; }
      const top = stack.pop();
      if (top !== lname) errors.push(`mismatched close </${lname}> near index ${m.index}, expected </${top}>`);
    } else if (!(selfClose === '/' || VOID_ELEMENTS.has(lname))) {
      stack.push(lname);
    }
  }
  if (stack.length) errors.push(`unclosed tag(s): ${stack.join(', ')}`);
  return errors;
}

function findInlineHandlers(html) {
  const re = /<[a-zA-Z][^>]*?\s(on[a-zA-Z]+\s*=\s*"[^"]*")[^>]*>/g;
  const found = [];
  let m;
  while ((m = re.exec(html))) {
    if (!ALLOWED_INLINE.has(m[1])) found.push(m[1]);
  }
  return found;
}

function findDrillKeys(html) {
  const re = /data-an-drill="([^"]+)"/g;
  const keys = [];
  let m;
  while ((m = re.exec(html))) keys.push(m[1]);
  return keys;
}

function makeFakeEl() {
  return {
    _html: '',
    get innerHTML() { return this._html; },
    set innerHTML(v) { this._html = v; },
    insertAdjacentHTML(pos, html) { this._html = pos === 'afterbegin' ? html + this._html : this._html + html; },
    addEventListener() {},
    style: {},
  };
}

function cardSection(html, labelledBy) {
  const marker = `aria-labelledby="${labelledBy}"`;
  const start = html.indexOf(marker);
  if (start === -1) throw new Error(`card not found: ${labelledBy}`);
  const end = html.indexOf('</article>', start);
  return html.slice(start, end === -1 ? html.length : end);
}

async function renderWithAccess(owner, perms) {
  const analyticsBody = makeFakeEl();
  const sandbox = {
    console,
    window: { ACCESS: { owner, perms }, __anLastData: null },
    document: {
      getElementById: (id) => (id === 'analytics-body' ? analyticsBody : null),
      addEventListener() {},
    },
    localStorage: { getItem: () => null, setItem() {} },
    insightsCall: async () => fixtureData(),
    changeAnalyticsPeriod: () => {},
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(FULL_SRC, sandbox, { filename: 'dashboard-analytics-extract.js' });
  await vm.runInContext('loadAnalytics()', sandbox);
  return { html: analyticsBody.innerHTML, registry: sandbox.window.__anDrillRegistry || {} };
}

(async () => {
  for (const [label, owner, perms] of [['owner (every target permitted)', true, []], ['no permissions (every target restricted)', false, []]]) {
    let result;
    await check(`[${label}] loadAnalytics() renders without throwing`, async () => {
      result = await renderWithAccess(owner, perms);
    });

    if (!result) continue;
    const { html, registry } = result;

    await check(`[${label}] no inline on* handlers in the rendered markup`, () => {
      const bad = findInlineHandlers(html);
      assert(bad.length === 0, `found inline handler(s): ${bad.slice(0, 5).join(', ')}`);
    });

    await check(`[${label}] every data-an-drill key has a registry entry`, () => {
      const keys = findDrillKeys(html);
      const missing = keys.filter((k) => typeof registry[k] !== 'function');
      assert(missing.length === 0, `data-an-drill key(s) with no registry entry: ${missing.join(', ')}`);
      assert(keys.length > 10, `expected many registered keys (period selector + drill-downs), found ${keys.length}`);
    });

    // PANEL_PERM gates Invoices behind 'finance' and Sales Report behind
    // 'reports' — Bookings/Leads/Warranties have no gate (null = open to
    // every signed-in admin) — so the no-permission pass should drop
    // Invoices/Sales-Report links specifically while Bookings/Leads/
    // Warranties links stay clickable either way.
    await check(`[${label}] permission gating matches PANEL_PERM exactly`, () => {
      const heroStart = html.indexOf('aria-label="Revenue including VAT"');
      const heroSection = html.slice(heroStart, html.indexOf('</article>', heroStart));
      const salesSection = cardSection(html, 'an-sales');
      const paySection = cardSection(html, 'an-pay');
      const pipeSection = cardSection(html, 'an-pipe');
      const funnelSection = cardSection(html, 'an-funnel');
      const warrSection = cardSection(html, 'an-warr');
      if (owner) {
        assert(heroSection.includes('data-an-drill'), 'hero revenue should be a drill-down when invoices is permitted');
        assert(salesSection.includes('data-an-drill'), 'sales leaderboard should be a drill-down when reports is permitted');
        assert(paySection.includes('data-an-drill'), 'payment methods should be a drill-down when invoices is permitted');
      } else {
        assert(!heroSection.includes('data-an-drill'), 'hero revenue must NOT be a drill-down without the finance permission');
        assert(!salesSection.includes('data-an-drill'), 'sales leaderboard must NOT be a drill-down without the reports permission');
        assert(!paySection.includes('data-an-drill'), 'payment methods must NOT be a drill-down without the finance permission');
      }
      // Bookings/Leads/Warranties have no PANEL_PERM gate — always clickable.
      assert(pipeSection.includes('data-an-drill'), 'bookings-by-status should always be a drill-down (bookings has no permission gate)');
      assert(funnelSection.includes('data-an-drill'), 'lead funnel should always be a drill-down (leads has no permission gate)');
      assert(warrSection.includes('data-an-drill'), 'warranties mini-grid should always be a drill-down (warranties has no permission gate)');
    });

    await check(`[${label}] rendered HTML tags balance`, () => {
      const errors = checkTagBalance(html);
      assert(errors.length === 0, errors.slice(0, 5).join(' | '));
    });
  }

  console.log(`\n${checks - failures}/${checks} checks passed.`);
  if (failures) {
    console.log('SOME CHECKS FAILED');
    process.exit(1);
  }
  console.log('ALL CHECKS PASSED');
})();

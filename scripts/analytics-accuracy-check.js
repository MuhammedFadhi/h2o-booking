#!/usr/bin/env node
// scripts/analytics-accuracy-check.js — independently recomputes every
// Analytics KPI/chart/list straight from the local h2o_booking DB rows
// (via PostgREST with the service-role key, bypassing RLS — same access
// level api/admin/insights.js's ctx.admin uses) and compares it against
// a live call to /api/admin/insights {action:'analytics'} for each
// period. Does NOT import insights.js — this is meant to catch a bug in
// that file, not just agree with it.
//
// Run: node scripts/analytics-accuracy-check.js
// Requires local-backend running (postgrest + node server) — see
// local-backend/start.ps1 / README.

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const envPath = path.join(ROOT, 'local-backend', '.env');
if (!fs.existsSync(envPath)) {
  console.log('SKIP: local-backend/.env not found (local stack not set up)');
  process.exit(0);
}
const env = {};
for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (m) env[m[1]] = m[2];
}
const REST = `http://127.0.0.1:${env.H2O_POSTGREST_PORT || 3100}`;
// The app itself (incl. /api/admin/insights and the auth shim it proxies
// to) runs under `wrangler dev`, default port 8787 — NOT local-backend's
// own H2O_BACKEND_PORT (that's local-backend/server.js's storage/auth-only
// shim, which doesn't serve /api/* routes at all).
const BACKEND = `http://127.0.0.1:${env.H2O_WRANGLER_PORT || 8787}`;
const SERVICE_KEY = env.H2O_SERVICE_ROLE_KEY;

let failures = 0, checks = 0;
function close(a, b, eps) { return Math.abs((a || 0) - (b || 0)) <= eps; }
function check(name, fn) {
  checks++;
  try {
    fn();
    console.log(`PASS  ${name}`);
  } catch (e) {
    failures++;
    console.log(`FAIL  ${name}`);
    console.log(`      ${e.message}`);
  }
}
function assertClose(actual, expected, eps, msg) {
  if (!close(actual, expected, eps)) throw new Error(`${msg}: got ${actual}, expected ${expected} (eps ${eps})`);
}
function assertEqual(actual, expected, msg) {
  const a = JSON.stringify(actual), b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${msg}: got ${a}, expected ${b}`);
}
function sortObj(o) { return Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b))); }

async function rest(table, qs) {
  const r = await fetch(`${REST}/${table}?${qs}`, { headers: { Authorization: `Bearer ${SERVICE_KEY}` } });
  if (!r.ok) throw new Error(`REST ${table} -> ${r.status}: ${await r.text()}`);
  return r.json();
}
async function loginMaster() {
  const r = await fetch(`${BACKEND}/auth/v1/token?grant_type=password`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'h2o.master.test@example.com', password: env.H2O_TEST_PASSWORD })
  });
  if (!r.ok) throw new Error(`master login -> ${r.status}`);
  return (await r.json()).access_token;
}
async function fetchInsights(token, period) {
  const r = await fetch(`${BACKEND}/api/admin/insights`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ action: 'analytics', period })
  });
  if (!r.ok) throw new Error(`insights(${period}) -> ${r.status}: ${await r.text()}`);
  return r.json();
}

// ── Independent recompute, straight from raw rows ──────────────────────────
const RIYADH_OFFSET_MS = 3 * 3600000;
function toRiyadh(d) { return new Date(d.getTime() + RIYADH_OFFSET_MS); }
function riyadhYmdToUtc(y, m, d) { return new Date(Date.UTC(y, m, d) - RIYADH_OFFSET_MS); }
const PERIODS = { last30: 30, last90: 90, last6m: 183, ytd: null };

function periodRange(period) {
  const end = new Date();
  let start;
  if (period === 'ytd') { const r = toRiyadh(end); start = riyadhYmdToUtc(r.getUTCFullYear(), 0, 1); }
  else start = new Date(end.getTime() - PERIODS[period] * 86400000);
  const span = end.getTime() - start.getTime();
  return { start, end, prevStart: new Date(start.getTime() - span), prevEnd: start };
}
function inRange(dateStr, start, end) {
  if (!dateStr) return false;
  const t = new Date(dateStr).getTime();
  return t >= start.getTime() && t < end.getTime();
}
function roundMoney(n) { return Math.round((Number(n) || 0) * 100) / 100; }
function roundPct(n) { return n == null || !isFinite(n) ? null : Math.round(n * 10) / 10; }
function prettyMethod(m) {
  return ({ cash: 'Cash', card: 'Card', pos: 'POS', bank_transfer: 'Bank Transfer', tabby: 'Tabby', tamara: 'Tamara', foc: 'FOC' })[m] || (m || 'Unknown');
}

function buildBuckets(range, bucket) {
  const buckets = [];
  if (bucket === 'week') {
    const weeks = Math.ceil((range.end - range.start) / (7 * 86400000));
    for (let i = weeks - 1; i >= 0; i--) {
      const bStart = new Date(range.end.getTime() - (i + 1) * 7 * 86400000);
      const bEnd = new Date(range.end.getTime() - i * 7 * 86400000);
      buckets.push({ start: bStart, end: bEnd, label: bStart.toLocaleString('en-US', { month: 'short', day: 'numeric', timeZone: 'Asia/Riyadh' }), count: 0, rev: 0 });
    }
  } else {
    const rS = toRiyadh(range.start), rE = toRiyadh(range.end);
    const y = rS.getUTCFullYear(), m0 = rS.getUTCMonth();
    const months = Math.round((rE.getUTCFullYear() - y) * 12 + (rE.getUTCMonth() - m0)) + 1;
    for (let i = 0; i < months; i++) {
      const bStart = riyadhYmdToUtc(y, m0 + i, 1);
      const bEnd = riyadhYmdToUtc(y, m0 + i + 1, 1);
      buckets.push({ start: bStart, end: bEnd, label: bStart.toLocaleString('en-US', { month: 'short', timeZone: 'Asia/Riyadh' }), count: 0, rev: 0 });
    }
  }
  return buckets;
}

async function recompute(period, raw) {
  const { allBookings, allInvoices, warranties, allLeads, installerName } = raw;
  const range = periodRange(period);
  const bucket = (period === 'last30' || period === 'last90') ? 'week' : 'month';

  const bookings = allBookings.filter((b) => inRange(b.created_at, range.start, range.end));
  const prevBookings = allBookings.filter((b) => inRange(b.created_at, range.prevStart, range.prevEnd));
  const invoices = allInvoices.filter((i) => inRange(i.created_at, range.start, range.end));
  const prevInvoices = allInvoices.filter((i) => inRange(i.created_at, range.prevStart, range.prevEnd));
  const leads = allLeads.filter((l) => inRange(l.created_at, range.start, range.end));

  const totalBookings = bookings.length;
  const installed = bookings.filter((b) => b.status === 'installed' || b.status === 'completed').length;
  const cancelled = bookings.filter((b) => b.status === 'cancelled').length;
  const revenue = invoices.reduce((s, i) => s + (Number(i.total) || 0), 0);
  const vatCollected = invoices.reduce((s, i) => s + (Number(i.vat_amount) || 0), 0);
  const avgOrder = invoices.length ? revenue / invoices.length : 0;
  const completionRate = totalBookings ? (installed / totalBookings) * 100 : null;
  const cancellationRate = totalBookings ? (cancelled / totalBookings) * 100 : null;

  const prevTotalBookings = prevBookings.length;
  const prevRevenue = prevInvoices.reduce((s, i) => s + (Number(i.total) || 0), 0);
  const prevAvgOrder = prevInvoices.length ? prevRevenue / prevInvoices.length : 0;
  const pctChange = (c, p) => !p ? null : ((c - p) / p) * 100;

  const daysUntil = (d) => !d ? null : (new Date(d) - new Date()) / 86400000;
  const activeWarranties = warranties.filter((w) => w.status === 'active');
  const nearestExpiry = (w) => { const ds = [w.filter_expiry, w.service_expiry, w.warranty_expiry].map(daysUntil).filter((d) => d != null); return ds.length ? Math.min(...ds) : null; };
  const dueSoon = activeWarranties.filter((w) => { const d = nearestExpiry(w); return d != null && d <= 30; }).length;
  const expiryBuckets = { overdue: 0, d30: 0, d60: 0, d90: 0 };
  activeWarranties.forEach((w) => { const d = nearestExpiry(w); if (d == null) return; if (d < 0) expiryBuckets.overdue++; else if (d <= 30) expiryBuckets.d30++; else if (d <= 60) expiryBuckets.d60++; else if (d <= 90) expiryBuckets.d90++; });

  const buckets = buildBuckets(range, bucket);
  bookings.forEach((b) => { const d = b.installed_at || b.completed_at; if (!d) return; const t = new Date(d); const bk = buckets.find((x) => t >= x.start && t < x.end); if (bk) bk.count++; });
  invoices.forEach((i) => { if (!i.created_at) return; const t = new Date(i.created_at); const bk = buckets.find((x) => t >= x.start && t < x.end); if (bk) bk.rev += Number(i.total) || 0; });
  const trend = buckets.map((b) => ({ label: b.label, count: b.count, rev: roundMoney(b.rev) }));

  const methods = {}; invoices.forEach((i) => { const m = prettyMethod(i.payment_method); methods[m] = (methods[m] || 0) + 1; });
  // Must match computeAnalytics()'s own "missing values are their own
  // 'Unknown' bucket" rule (api/admin/insights.js, commit 1105bc4) exactly -
  // dropping null/missing rows instead of bucketing them as 'Unknown'
  // diverges from production the moment real data contains a null, even
  // though it was indistinguishable on the all-populated Dec 8 fixture.
  const refs = {}; bookings.forEach((b) => { const s = b.referral_source || 'Unknown'; refs[s] = (refs[s] || 0) + 1; });
  const cities = {}; bookings.forEach((b) => { const c = b.city_name || 'Unknown'; cities[c] = (cities[c] || 0) + 1; });
  const products = {}; bookings.forEach((b) => { const p = b.product_model || 'Unknown'; products[p] = (products[p] || 0) + 1; });
  const statusBreakdown = {}; bookings.forEach((b) => { const s = b.status || 'unknown'; statusBreakdown[s] = (statusBreakdown[s] || 0) + 1; });

  const heatCells = {};
  bookings.forEach((b) => { if (!b.slot_date || b.slot_hour == null) return; const wd = new Date(b.slot_date + 'T00:00:00').getDay(); const key = `${wd}-${b.slot_hour}`; heatCells[key] = (heatCells[key] || 0) + 1; });

  const workloadByInstaller = {};
  bookings.forEach((b) => { if (!b.installer_id || (b.status !== 'installed' && b.status !== 'completed')) return; const name = installerName[b.installer_id] || 'Unassigned'; workloadByInstaller[name] = (workloadByInstaller[name] || 0) + 1; });

  const convertedLeads = leads.filter((l) => l.status === 'converted' || l.converted_booking_id).length;
  const leadConversion = { total: leads.length, converted: convertedLeads, rate: roundPct(leads.length ? (convertedLeads / leads.length) * 100 : null) };

  const bookingStatusById = {}; allBookings.forEach((b) => { bookingStatusById[b.id] = b.status; });
  const inProgressLeads = leads.filter((l) => ['open', 'follow_up', 'unanswered'].includes(l.status)).length;
  const convertedInstalled = leads.filter((l) => {
    if (!(l.status === 'converted' || l.converted_booking_id)) return false;
    const st = bookingStatusById[l.converted_booking_id];
    return st === 'installed' || st === 'completed';
  }).length;
  const leadFunnel = { leads: leads.length, inProgress: inProgressLeads, converted: convertedLeads, installed: convertedInstalled };

  const bySource = {};
  leads.forEach((l) => { const s = l.source || 'Unknown'; bySource[s] = bySource[s] || { total: 0, converted: 0 }; bySource[s].total++; if (l.status === 'converted' || l.converted_booking_id) bySource[s].converted++; });
  const conversionBySource = Object.entries(bySource).map(([source, v]) => ({ source, total: v.total, converted: v.converted, rate: roundPct(v.total ? (v.converted / v.total) * 100 : null) })).sort((a, b) => b.total - a.total);

  const lostReasons = {};
  leads.filter((l) => l.status === 'not_interested').forEach((l) => { const r = l.lost_reason || 'Not specified'; lostReasons[r] = (lostReasons[r] || 0) + 1; });

  const convertedWithDates = leads.filter((l) => l.converted_at && l.created_at && (l.status === 'converted' || l.converted_booking_id));
  const avgDaysToConvertRaw = convertedWithDates.length ? convertedWithDates.reduce((s, l) => s + (new Date(l.converted_at) - new Date(l.created_at)) / 86400000, 0) / convertedWithDates.length : null;
  const avgDaysToConvert = avgDaysToConvertRaw == null ? null : Math.round(avgDaysToConvertRaw * 10) / 10;

  const invoiceTotalByBooking = {};
  invoices.forEach((i) => { if (i.booking_id) invoiceTotalByBooking[i.booking_id] = (invoiceTotalByBooking[i.booking_id] || 0) + (Number(i.total) || 0); });
  const bySales = {};
  bookings.forEach((b) => {
    const key = b.sales_agent || 'Direct (no agent)';
    bySales[key] = bySales[key] || { name: key, bookings: 0, installed: 0, revenue: 0 };
    const row = bySales[key];
    row.bookings++;
    if (b.status === 'installed' || b.status === 'completed') row.installed++;
    row.revenue += invoiceTotalByBooking[b.id] || 0;
  });
  const salesLeaderboard = Object.values(bySales)
    .map((v) => ({ ...v, revenue: roundMoney(v.revenue), avgOrder: roundMoney(v.installed ? v.revenue / v.installed : 0), share: roundPct(revenue ? (v.revenue / revenue) * 100 : 0) }))
    .sort((a, b) => b.revenue - a.revenue);

  return {
    totalBookings, installed, cancelled,
    revenue: roundMoney(revenue), vatCollected: roundMoney(vatCollected), avgOrder: roundMoney(avgOrder),
    activeWarr: activeWarranties.length, dueSoon,
    invoiceCount: invoices.length, completionRate: roundPct(completionRate), cancellationRate: roundPct(cancellationRate),
    kpiChange: {
      totalBookings: roundPct(pctChange(totalBookings, prevTotalBookings)),
      revenue: roundPct(pctChange(revenue, prevRevenue)),
      avgOrder: roundPct(pctChange(avgOrder, prevAvgOrder))
    },
    trend, paymentMethods: methods, referralSources: refs, citiesBreakdown: cities, topProducts: products, statusBreakdown,
    heatCells, workloadByInstaller, warrantyExpiring: expiryBuckets, leadConversion,
    leadFunnel, conversionBySource, lostReasons, avgDaysToConvert, salesLeaderboard
  };
}

async function main() {
  console.log(`REST=${REST} BACKEND=${BACKEND}\n`);

  const [allBookings, allInvoices, warranties, allLeads, installersRaw] = await Promise.all([
    rest('bookings', 'select=id,status,created_at,installed_at,completed_at,order_total,referral_source,created_by,city_name,product_model,slot_date,slot_hour,installer_id,sales_agent'),
    rest('invoices', 'select=booking_id,total,amount,vat_amount,payment_method,created_at'),
    rest('warranties', 'select=status,filter_expiry,service_expiry,warranty_expiry'),
    rest('leads', 'select=status,created_at,converted_at,converted_booking_id,source,lost_reason'),
    rest('installers', 'select=id,name')
  ]);
  const installerName = {}; installersRaw.forEach((i) => { installerName[i.id] = i.name; });
  const raw = { allBookings, allInvoices, warranties, allLeads, installerName };
  console.log(`rows: bookings=${allBookings.length} invoices=${allInvoices.length} warranties=${warranties.length} leads=${allLeads.length} installers=${installersRaw.length}\n`);

  const token = await loginMaster();

  for (const period of ['last30', 'last90', 'last6m', 'ytd']) {
    console.log(`── period: ${period} ──────────────────────────`);
    const expected = await recompute(period, raw);
    const got = await fetchInsights(token, period);

    check(`[${period}] totalBookings`, () => assertEqual(got.totalBookings, expected.totalBookings, 'totalBookings'));
    check(`[${period}] installed`, () => assertEqual(got.installed, expected.installed, 'installed'));
    check(`[${period}] cancelled`, () => assertEqual(got.cancelled, expected.cancelled, 'cancelled'));
    check(`[${period}] revenue`, () => assertClose(got.revenue, expected.revenue, 0.01, 'revenue'));
    check(`[${period}] vatCollected`, () => assertClose(got.vatCollected, expected.vatCollected, 0.01, 'vatCollected'));
    check(`[${period}] avgOrder`, () => assertClose(got.avgOrder, expected.avgOrder, 0.01, 'avgOrder'));
    check(`[${period}] activeWarr`, () => assertEqual(got.activeWarr, expected.activeWarr, 'activeWarr'));
    check(`[${period}] dueSoon`, () => assertEqual(got.dueSoon, expected.dueSoon, 'dueSoon'));
    check(`[${period}] invoiceCount`, () => assertEqual(got.invoiceCount, expected.invoiceCount, 'invoiceCount'));
    check(`[${period}] completionRate`, () => assertClose(got.completionRate, expected.completionRate, 0.1, 'completionRate'));
    check(`[${period}] cancellationRate`, () => assertClose(got.cancellationRate, expected.cancellationRate, 0.1, 'cancellationRate'));
    check(`[${period}] kpiChange.totalBookings`, () => assertClose(got.kpiChange.totalBookings, expected.kpiChange.totalBookings, 0.1, 'kpiChange.totalBookings'));
    check(`[${period}] kpiChange.revenue`, () => assertClose(got.kpiChange.revenue, expected.kpiChange.revenue, 0.1, 'kpiChange.revenue'));
    check(`[${period}] kpiChange.avgOrder`, () => assertClose(got.kpiChange.avgOrder, expected.kpiChange.avgOrder, 0.1, 'kpiChange.avgOrder'));
    check(`[${period}] trend series`, () => {
      assertEqual(got.trend.length, expected.trend.length, 'trend length');
      got.trend.forEach((t, i) => {
        if (t.label !== expected.trend[i].label) throw new Error(`trend[${i}].label: got ${t.label}, expected ${expected.trend[i].label}`);
        if (t.count !== expected.trend[i].count) throw new Error(`trend[${i}].count: got ${t.count}, expected ${expected.trend[i].count}`);
        if (!close(t.rev, expected.trend[i].rev, 0.01)) throw new Error(`trend[${i}].rev: got ${t.rev}, expected ${expected.trend[i].rev}`);
      });
    });
    check(`[${period}] paymentMethods`, () => assertEqual(sortObj(got.paymentMethods), sortObj(expected.paymentMethods), 'paymentMethods'));
    check(`[${period}] referralSources`, () => assertEqual(sortObj(got.referralSources), sortObj(expected.referralSources), 'referralSources'));
    check(`[${period}] citiesBreakdown`, () => assertEqual(sortObj(got.citiesBreakdown), sortObj(expected.citiesBreakdown), 'citiesBreakdown'));
    check(`[${period}] topProducts`, () => assertEqual(sortObj(got.topProducts), sortObj(expected.topProducts), 'topProducts'));
    check(`[${period}] statusBreakdown`, () => assertEqual(sortObj(got.statusBreakdown), sortObj(expected.statusBreakdown), 'statusBreakdown'));
    check(`[${period}] heatmap`, () => {
      const gotCells = {}; (got.heatmap || []).forEach((c) => { gotCells[`${c.weekday}-${c.hour}`] = c.count; });
      assertEqual(sortObj(gotCells), sortObj(expected.heatCells), 'heatmap');
    });
    check(`[${period}] installerWorkload`, () => {
      const gotWork = {}; (got.installerWorkload || []).forEach((w) => { gotWork[w.name] = w.completed; });
      assertEqual(sortObj(gotWork), sortObj(expected.workloadByInstaller), 'installerWorkload');
    });
    check(`[${period}] warrantyExpiring`, () => assertEqual(got.warrantyExpiring, expected.warrantyExpiring, 'warrantyExpiring'));
    check(`[${period}] leadConversion`, () => assertEqual(got.leadConversion, expected.leadConversion, 'leadConversion'));
    check(`[${period}] leadFunnel`, () => assertEqual(got.leadFunnel, expected.leadFunnel, 'leadFunnel'));
    check(`[${period}] conversionBySource`, () => {
      const norm = (arr) => sortObj(Object.fromEntries(arr.map((s) => [s.source, `${s.total}/${s.converted}/${s.rate}`])));
      assertEqual(norm(got.conversionBySource || []), norm(expected.conversionBySource), 'conversionBySource');
    });
    check(`[${period}] lostReasons`, () => assertEqual(sortObj(got.lostReasons || {}), sortObj(expected.lostReasons), 'lostReasons'));
    check(`[${period}] avgDaysToConvert`, () => assertClose(got.avgDaysToConvert, expected.avgDaysToConvert, 0.11, 'avgDaysToConvert'));
    check(`[${period}] salesLeaderboard`, () => {
      const norm = (arr) => sortObj(Object.fromEntries(arr.map((s) => [s.name, `${s.bookings}/${s.installed}/${s.revenue}/${s.avgOrder}/${s.share}`])));
      assertEqual(norm(got.salesLeaderboard || []), norm(expected.salesLeaderboard), 'salesLeaderboard');
    });
    console.log('');
  }

  console.log(`\n${checks - failures}/${checks} checks passed.`);
  if (failures) { console.log(`${failures} FAILED`); process.exit(1); }
  console.log('ALL CHECKS PASSED');
}

main().catch((e) => { console.error('FATAL:', e.message); process.exit(1); });

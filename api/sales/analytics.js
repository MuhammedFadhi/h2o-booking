// /api/sales/analytics — read-only Analytics for a sales user's OWN data only
// (leads/bookings where created_by_user = session user id, same rule as
// My Lead / My Booking). Mirrors the shape of api/admin/insights.js's
// computeAnalytics() for the non-money sections only — this endpoint never
// computes or returns revenue, VAT, avg order value, or a leaderboard; those
// fields simply don't exist in its queries, not just hidden in the response.
// Action: analytics
const { requireSales, sb } = require('./_auth');

function prettyMethod(m) {
  return ({ cash: 'Cash', card: 'Card', pos: 'POS', bank_transfer: 'Bank Transfer', tabby: 'Tabby', tamara: 'Tamara', foc: 'FOC' })[m] || (m || 'Unknown');
}
function roundPct(n) { return n == null || !isFinite(n) ? null : Math.round(n * 10) / 10; }

// Same Riyadh-wall-clock period math as api/admin/insights.js (duplicated on
// purpose rather than shared, same reasoning as api/_whatsappSend.js: this
// endpoint must never import anything from the admin-only insights module).
const RIYADH_OFFSET_MS = 3 * 3600000;
function toRiyadhFields(d) { return new Date(d.getTime() + RIYADH_OFFSET_MS); }
function riyadhYmdToUtc(y, m, d) { return new Date(Date.UTC(y, m, d) - RIYADH_OFFSET_MS); }
const PERIODS = {
  last30: { days: 30, label: 'Last 30 days', bucket: 'week' },
  last90: { days: 90, label: 'Last 90 days', bucket: 'week' },
  last6m: { days: 183, label: 'Last 6 months', bucket: 'month' },
  ytd: { days: null, label: 'This year', bucket: 'month' }
};
function periodRange(period) {
  const def = PERIODS[period] || PERIODS.last30;
  const end = new Date();
  let start;
  if (period === 'ytd') { const rNow = toRiyadhFields(end); start = riyadhYmdToUtc(rNow.getUTCFullYear(), 0, 1); }
  else start = new Date(end.getTime() - def.days * 86400000);
  const spanMs = end.getTime() - start.getTime();
  const prevStart = new Date(start.getTime() - spanMs);
  return { start, end, prevStart, prevEnd: start, bucket: def.bucket, label: def.label };
}
function inRange(dateStr, start, end) {
  if (!dateStr) return false;
  const t = new Date(dateStr).getTime();
  return t >= start.getTime() && t < end.getTime();
}
function pctChange(current, prev) { if (!prev) return null; return ((current - prev) / prev) * 100; }
function buildBuckets(range) {
  const buckets = [];
  if (range.bucket === 'week') {
    const weeks = Math.ceil((range.end - range.start) / (7 * 86400000));
    for (let i = weeks - 1; i >= 0; i--) {
      const bStart = new Date(range.end.getTime() - (i + 1) * 7 * 86400000);
      const bEnd = new Date(range.end.getTime() - i * 7 * 86400000);
      buckets.push({ start: bStart, end: bEnd, label: bStart.toLocaleString('en-US', { month: 'short', day: 'numeric', timeZone: 'Asia/Riyadh' }), count: 0 });
    }
  } else {
    const rStart = toRiyadhFields(range.start), rEnd = toRiyadhFields(range.end);
    const startY = rStart.getUTCFullYear(), startM = rStart.getUTCMonth();
    const months = Math.round((rEnd.getUTCFullYear() - startY) * 12 + (rEnd.getUTCMonth() - startM)) + 1;
    for (let i = 0; i < months; i++) {
      const bStart = riyadhYmdToUtc(startY, startM + i, 1);
      const bEnd = riyadhYmdToUtc(startY, startM + i + 1, 1);
      buckets.push({ start: bStart, end: bEnd, label: bStart.toLocaleString('en-US', { month: 'short', timeZone: 'Asia/Riyadh' }), count: 0 });
    }
  }
  return buckets;
}

// Pages through a PostgREST query past the default 1000-row cap. `pathFn(limit, offset)`
// must build the full REST path for that page.
async function pageAll(pathFn) {
  const PAGE = 1000;
  const out = [];
  let offset = 0;
  while (true) {
    const rows = await sb('GET', pathFn(PAGE, offset));
    if (!rows || !rows.length) break;
    out.push(...rows);
    if (rows.length < PAGE) break;
    offset += PAGE;
  }
  return out;
}

// Fetches rows from `table` matching `column=in.(...)` for a (possibly large)
// list of ids, chunked to keep each request URL a sane length.
async function fetchByIdsIn(table, column, select, ids) {
  if (!ids.length) return [];
  const CHUNK = 150;
  const out = [];
  for (let i = 0; i < ids.length; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK).map((id) => encodeURIComponent(id)).join(',');
    const rows = await sb('GET', `/rest/v1/${table}?${column}=in.(${chunk})&select=${select}`);
    out.push(...(rows || []));
  }
  return out;
}

async function computeSalesAnalytics(userId, period) {
  const range = periodRange(PERIODS[period] ? period : 'last30');

  const [allBookings, allLeads, installersRows] = await Promise.all([
    pageAll((limit, offset) =>
      `/rest/v1/bookings?created_by_user=eq.${encodeURIComponent(userId)}&select=id,status,created_at,installed_at,completed_at,referral_source,city_name,product_model,slot_date,slot_hour,installer_id&order=created_at.desc&limit=${limit}&offset=${offset}`),
    pageAll((limit, offset) =>
      `/rest/v1/leads?created_by_user=eq.${encodeURIComponent(userId)}&select=status,created_at,converted_at,converted_booking_id,source,lost_reason&order=created_at.desc&limit=${limit}&offset=${offset}`),
    sb('GET', '/rest/v1/installers?select=id,name')
  ]);
  const installerName = {}; (installersRows || []).forEach((i) => { installerName[i.id] = i.name; });
  const ownBookingIds = allBookings.map((b) => b.id);

  const [warrRows, invRows] = await Promise.all([
    fetchByIdsIn('warranties', 'booking_id', 'status,filter_expiry,service_expiry,warranty_expiry,booking_id', ownBookingIds),
    fetchByIdsIn('invoices', 'booking_id', 'payment_method,booking_id', ownBookingIds)
  ]);

  const bookings = allBookings.filter((b) => inRange(b.created_at, range.start, range.end));
  const prevBookings = allBookings.filter((b) => inRange(b.created_at, range.prevStart, range.prevEnd));
  const leads = allLeads.filter((l) => inRange(l.created_at, range.start, range.end));

  const totalBookings = bookings.length;
  const installed = bookings.filter((b) => b.status === 'installed' || b.status === 'completed').length;
  const cancelled = bookings.filter((b) => b.status === 'cancelled').length;
  const completionRate = totalBookings ? (installed / totalBookings) * 100 : null;
  const cancellationRate = totalBookings ? (cancelled / totalBookings) * 100 : null;
  const prevTotalBookings = prevBookings.length;

  const daysUntil = (dateStr) => !dateStr ? null : (new Date(dateStr) - new Date()) / 86400000;
  const activeWarranties = warrRows.filter((w) => w.status === 'active');
  const activeWarr = activeWarranties.length;
  const nearestExpiry = (w) => {
    const ds = [w.filter_expiry, w.service_expiry, w.warranty_expiry].map(daysUntil).filter((d) => d != null);
    return ds.length ? Math.min(...ds) : null;
  };
  const dueSoon = activeWarranties.filter((w) => { const d = nearestExpiry(w); return d != null && d <= 30; }).length;
  const expiryBuckets = { overdue: 0, d30: 0, d60: 0, d90: 0 };
  activeWarranties.forEach((w) => {
    const d = nearestExpiry(w);
    if (d == null) return;
    if (d < 0) expiryBuckets.overdue++;
    else if (d <= 30) expiryBuckets.d30++;
    else if (d <= 60) expiryBuckets.d60++;
    else if (d <= 90) expiryBuckets.d90++;
  });

  const buckets = buildBuckets(range);
  bookings.forEach((b) => {
    const d = b.installed_at || b.completed_at;
    if (!d) return;
    const t = new Date(d);
    const bucket = buckets.find((bk2) => t >= bk2.start && t < bk2.end);
    if (bucket) bucket.count++;
  });
  const trend = buckets.map((b) => ({ label: b.label, count: b.count, start: b.start.toISOString(), end: b.end.toISOString() }));

  const methods = {}; invRows.forEach((i) => { const m = prettyMethod(i.payment_method); methods[m] = (methods[m] || 0) + 1; });
  const refs = {}; bookings.forEach((b) => { const s = b.referral_source || 'Unknown'; refs[s] = (refs[s] || 0) + 1; });
  const cities = {}; bookings.forEach((b) => { const c = b.city_name || 'Unknown'; cities[c] = (cities[c] || 0) + 1; });
  const products = {}; bookings.forEach((b) => { const p = b.product_model || 'Unknown'; products[p] = (products[p] || 0) + 1; });
  const statusBreakdown = {}; bookings.forEach((b) => { const s = b.status || 'unknown'; statusBreakdown[s] = (statusBreakdown[s] || 0) + 1; });

  const heatCells = {};
  bookings.forEach((b) => {
    if (!b.slot_date || b.slot_hour == null) return;
    const wd = new Date(b.slot_date + 'T00:00:00').getDay();
    const key = `${wd}-${b.slot_hour}`;
    heatCells[key] = (heatCells[key] || 0) + 1;
  });
  const heatmap = Object.entries(heatCells).map(([k, v]) => { const [wd, hr] = k.split('-').map(Number); return { weekday: wd, hour: hr, count: v }; });

  // Installer workload: limited to installers who worked this sales user's
  // OWN bookings only — not every installer company-wide (that's the admin
  // version's meaning; a sales-scoped version means something different).
  const workloadByInstaller = {};
  bookings.forEach((b) => {
    if (!b.installer_id || (b.status !== 'installed' && b.status !== 'completed')) return;
    const name = installerName[b.installer_id] || 'Unassigned';
    workloadByInstaller[name] = (workloadByInstaller[name] || 0) + 1;
  });

  const convertedLeads = leads.filter((l) => l.status === 'converted' || l.converted_booking_id).length;
  const leadConversion = { total: leads.length, converted: convertedLeads, rate: leads.length ? (convertedLeads / leads.length) * 100 : null };

  const bookingStatusById = {}; allBookings.forEach((b) => { bookingStatusById[b.id] = b.status; });
  const inProgressLeads = leads.filter((l) => ['open', 'follow_up', 'unanswered'].includes(l.status)).length;
  const convertedInstalled = leads.filter((l) => {
    if (!(l.status === 'converted' || l.converted_booking_id)) return false;
    const st = bookingStatusById[l.converted_booking_id];
    return st === 'installed' || st === 'completed';
  }).length;
  const leadFunnel = { leads: leads.length, inProgress: inProgressLeads, converted: convertedLeads, installed: convertedInstalled };

  const bySource = {};
  leads.forEach((l) => {
    const s = l.source || 'Unknown';
    bySource[s] = bySource[s] || { total: 0, converted: 0 };
    bySource[s].total++;
    if (l.status === 'converted' || l.converted_booking_id) bySource[s].converted++;
  });
  const conversionBySource = Object.entries(bySource)
    .map(([source, v]) => ({ source, total: v.total, converted: v.converted, rate: v.total ? (v.converted / v.total) * 100 : null }))
    .sort((a, b) => b.total - a.total);

  const lostReasons = {};
  leads.filter((l) => l.status === 'not_interested').forEach((l) => {
    const r = l.lost_reason || 'Not specified';
    lostReasons[r] = (lostReasons[r] || 0) + 1;
  });

  const convertedWithDates = leads.filter((l) => l.converted_at && l.created_at && (l.status === 'converted' || l.converted_booking_id));
  const avgDaysToConvert = convertedWithDates.length
    ? convertedWithDates.reduce((s, l) => s + (new Date(l.converted_at) - new Date(l.created_at)) / 86400000, 0) / convertedWithDates.length
    : null;

  return {
    period: period || 'last30', periodLabel: range.label,
    totalBookings, installed, cancelled,
    activeWarr, dueSoon,
    completionRate: roundPct(completionRate), cancellationRate: roundPct(cancellationRate),
    kpiChange: { totalBookings: roundPct(pctChange(totalBookings, prevTotalBookings)), activeWarr: null },
    trend,
    paymentMethods: methods, referralSources: refs, citiesBreakdown: cities,
    topProducts: products, statusBreakdown, heatmap,
    installerWorkload: Object.entries(workloadByInstaller).map(([name, completed]) => ({ name, completed })).sort((a, b) => b.completed - a.completed),
    warrantyExpiring: expiryBuckets, leadConversion: { ...leadConversion, rate: roundPct(leadConversion.rate) },
    leadFunnel, conversionBySource: conversionBySource.map((s) => ({ ...s, rate: roundPct(s.rate) })),
    lostReasons, avgDaysToConvert: avgDaysToConvert == null ? null : Math.round(avgDaysToConvert * 10) / 10
  };
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const user = await requireSales(req);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    if (body.action === 'analytics') {
      const data = await computeSalesAnalytics(user.userId, body.period);
      return res.status(200).json({ ok: true, ...data });
    }
    return res.status(400).json({ error: 'Unknown action' });
  } catch (e) {
    const code = e.status && e.status >= 400 && e.status < 600 ? e.status : 500;
    if (!e.expose && code === 500) console.error('sales/analytics:', e.message);
    return res.status(code).json({ error: e.message || 'Something went wrong. Please try again.' });
  }
};

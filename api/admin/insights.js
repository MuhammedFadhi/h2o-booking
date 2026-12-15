// /api/admin/insights — server-side Analytics + Sales Report, gated by the
// 'analytics' and 'reports' permissions respectively. Computations mirror
// admin/dashboard.html's own loadAnalytics()/loadSalesReport() client code
// exactly (same tables/columns, same derived figures) so the numbers match —
// this endpoint exists so a non-'analytics'/'reports' admin's browser never
// even fetches the underlying rows (RLS alone can't hide "the query ran and
// returned zero rows" from "the feature doesn't exist for you").
const { requireAdmin, requirePerm } = require('./_auth');

function prettyMethod(m) {
  return ({ cash: 'Cash', card: 'Card', pos: 'POS', bank_transfer: 'Bank Transfer', tabby: 'Tabby', tamara: 'Tamara', foc: 'FOC' })[m] || (m || 'Unknown');
}

function roundMoney(n) { return Math.round((Number(n) || 0) * 100) / 100; }
function roundPct(n) { return n == null || !isFinite(n) ? null : Math.round(n * 10) / 10; }

// All period boundaries (YTD start, month-bucket edges) are computed in
// Asia/Riyadh (UTC+3, no DST) rather than the server process's own TZ
// (UTC on Vercel), so "this year"/"this month" match what a Riyadh-based
// admin means by them. Done by shifting a timestamp +3h and reading its
// *UTC* fields — those then equal the Riyadh wall-clock date/time — and
// converting a Riyadh wall-clock date back to a real UTC instant by
// building it with Date.UTC and subtracting the same offset.
const RIYADH_OFFSET_MS = 3 * 3600000;
function toRiyadhFields(d) { return new Date(d.getTime() + RIYADH_OFFSET_MS); }
function riyadhYmdToUtc(y, m, d) { return new Date(Date.UTC(y, m, d) - RIYADH_OFFSET_MS); }

// Period selector -> a [start, end) window plus an equal-length immediately-
// preceding window (for "vs previous period" KPI deltas) and a bucketing
// granularity for the trend chart (weekly for the two shorter windows,
// monthly for the longer ones — keeps the trend chart's point count sane).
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
  if (period === 'ytd') {
    const rNow = toRiyadhFields(end);
    start = riyadhYmdToUtc(rNow.getUTCFullYear(), 0, 1);
  } else {
    start = new Date(end.getTime() - def.days * 86400000);
  }
  const spanMs = end.getTime() - start.getTime();
  const prevEnd = start;
  const prevStart = new Date(start.getTime() - spanMs);
  return { start, end, prevStart, prevEnd, bucket: def.bucket, label: def.label };
}

function inRange(dateStr, start, end) {
  if (!dateStr) return false;
  const t = new Date(dateStr).getTime();
  return t >= start.getTime() && t < end.getTime();
}

function pctChange(current, prev) {
  if (!prev) return null; // null = "no prior data to compare" (shown as "—", not a misleading 0%/∞%)
  return ((current - prev) / prev) * 100;
}

// Builds the trend chart's buckets for the selected period (weekly or
// monthly), each labelled for display.
function buildBuckets(range) {
  const buckets = [];
  if (range.bucket === 'week') {
    const weeks = Math.ceil((range.end - range.start) / (7 * 86400000));
    for (let i = weeks - 1; i >= 0; i--) {
      const bStart = new Date(range.end.getTime() - (i + 1) * 7 * 86400000);
      const bEnd = new Date(range.end.getTime() - i * 7 * 86400000);
      buckets.push({ start: bStart, end: bEnd, label: bStart.toLocaleString('en-US', { month: 'short', day: 'numeric', timeZone: 'Asia/Riyadh' }), count: 0, rev: 0 });
    }
  } else {
    const rStart = toRiyadhFields(range.start), rEnd = toRiyadhFields(range.end);
    const startY = rStart.getUTCFullYear(), startM = rStart.getUTCMonth();
    const months = Math.round((rEnd.getUTCFullYear() - startY) * 12 + (rEnd.getUTCMonth() - startM)) + 1;
    for (let i = 0; i < months; i++) {
      const bStart = riyadhYmdToUtc(startY, startM + i, 1);
      const bEnd = riyadhYmdToUtc(startY, startM + i + 1, 1);
      buckets.push({ start: bStart, end: bEnd, label: bStart.toLocaleString('en-US', { month: 'short', timeZone: 'Asia/Riyadh' }), count: 0, rev: 0 });
    }
  }
  return buckets;
}

// ── Analytics (mirrors loadAnalytics() in admin/dashboard.html) ────────────
// `isOwner` gates the invoices fetch itself, not just the response: a
// non-owner's revenue/vatCollected/avgOrder/trend.rev/leaderboard.revenue are
// still stripped below for defense in depth, but the invoice-total query
// must never even run for them, so an invoice row never leaves the database
// on their behalf in the first place.
async function computeAnalytics(admin, period, isOwner) {
  const range = periodRange(period);
  const [bk, inv, warr, leadsRes, installersRes] = await Promise.all([
    admin.from('bookings').select('id, status, created_at, installed_at, completed_at, order_total, referral_source, created_by, city_name, product_model, slot_date, slot_hour, installer_id, sales_agent'),
    isOwner ? admin.from('invoices').select('booking_id, total, amount, vat_amount, payment_method, created_at') : Promise.resolve({ data: [] }),
    admin.from('warranties').select('status, filter_expiry, service_expiry, warranty_expiry'),
    admin.from('leads').select('status, created_at, converted_at, converted_booking_id, source, lost_reason'),
    admin.from('installers').select('id, name')
  ]);
  const allBookings = bk.data || [], allInvoices = inv.data || [], warranties = warr.data || [];
  const allLeads = leadsRes.data || [];
  const installerName = {}; (installersRes.data || []).forEach((i) => { installerName[i.id] = i.name; });

  // Everything below except the warranty-expiring widget (which is always a
  // forward-looking "next N days" window, independent of the historical
  // period picked) is scoped to the selected period, with a same-length
  // "previous period" slice for the KPI change-vs-previous figures.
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

  // warrantyFilterOf() in the dashboard buckets an expiry date into
  // past/soon/ok/none by days-until-expiry; replicated here for dueSoon only.
  const daysUntil = (dateStr) => !dateStr ? null : (new Date(dateStr) - new Date()) / 86400000;
  const activeWarranties = warranties.filter((w) => w.status === 'active');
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
  invoices.forEach((i) => {
    if (!i.created_at) return;
    const t = new Date(i.created_at);
    const bucket = buckets.find((bk2) => t >= bk2.start && t < bk2.end);
    if (bucket) bucket.rev += (Number(i.total) || 0);
  });
  const trend = buckets.map((b) => ({ label: b.label, count: b.count, rev: b.rev, start: b.start.toISOString(), end: b.end.toISOString() }));

  // Missing values are their own "Unknown" bucket, counted in both the
  // numerator and the denominator, the same way prettyMethod() already
  // treats a null payment_method — dropping them instead would understate
  // the true total and inflate every other row's % of it.
  const methods = {}; invoices.forEach((i) => { const m = prettyMethod(i.payment_method); methods[m] = (methods[m] || 0) + 1; });
  const refs = {}; bookings.forEach((b) => { const s = b.referral_source || 'Unknown'; refs[s] = (refs[s] || 0) + 1; });
  const cities = {}; bookings.forEach((b) => { const c = b.city_name || 'Unknown'; cities[c] = (cities[c] || 0) + 1; });
  const products = {}; bookings.forEach((b) => { const p = b.product_model || 'Unknown'; products[p] = (products[p] || 0) + 1; });
  const statusBreakdown = {}; bookings.forEach((b) => { const s = b.status || 'unknown'; statusBreakdown[s] = (statusBreakdown[s] || 0) + 1; });

  // Heatmap: weekday-of-slot-date x slot_hour, count of bookings. Sparse —
  // only non-zero cells are sent, the client fills in the grid.
  const heatCells = {};
  bookings.forEach((b) => {
    if (!b.slot_date || b.slot_hour == null) return;
    const wd = new Date(b.slot_date + 'T00:00:00').getDay();
    const key = `${wd}-${b.slot_hour}`;
    heatCells[key] = (heatCells[key] || 0) + 1;
  });
  const heatmap = Object.entries(heatCells).map(([k, v]) => { const [wd, hr] = k.split('-').map(Number); return { weekday: wd, hour: hr, count: v }; });

  // Installer workload: jobs completed per installer, in the period. Only
  // job counts (no pay/incentive figures), so this doesn't need the
  // 'finance'/'integrations' permission the real incentive module requires.
  const workloadByInstaller = {};
  bookings.forEach((b) => {
    if (!b.installer_id || (b.status !== 'installed' && b.status !== 'completed')) return;
    const name = installerName[b.installer_id] || 'Unassigned';
    workloadByInstaller[name] = (workloadByInstaller[name] || 0) + 1;
  });

  const convertedLeads = leads.filter((l) => l.status === 'converted' || l.converted_booking_id).length;
  const leadConversion = { total: leads.length, converted: convertedLeads, rate: leads.length ? (convertedLeads / leads.length) * 100 : null };

  // Funnel: every lead -> still in progress -> converted -> that conversion's
  // booking actually installed. Each stage is a subset of the one before it.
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

  // Sales leaderboard: job counts + revenue per bookings.sales_agent (name
  // text, not an incentive/finance figure — the same invoice totals already
  // shown in the Revenue KPI, just re-grouped by agent). Bookings with no
  // sales_agent get their own explicit "Direct (no agent)" row instead of
  // being silently dropped, and every row's share is of the period's TOTAL
  // invoiced revenue (the same figure the Revenue KPI shows), not just the
  // sum of agent-attributed revenue, so the % column means the same thing
  // as "revenue" everywhere else on the page.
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
    period: period || 'last30', periodLabel: range.label,
    periodFrom: range.start.toISOString(), periodTo: range.end.toISOString(),
    totalBookings, installed, cancelled,
    revenue: roundMoney(revenue), vatCollected: roundMoney(vatCollected), avgOrder: roundMoney(avgOrder),
    activeWarr, dueSoon,
    invoiceCount: invoices.length, completionRate: roundPct(completionRate), cancellationRate: roundPct(cancellationRate),
    kpiChange: {
      totalBookings: roundPct(pctChange(totalBookings, prevTotalBookings)),
      revenue: roundPct(pctChange(revenue, prevRevenue)),
      avgOrder: roundPct(pctChange(avgOrder, prevAvgOrder)),
      activeWarr: null // a live snapshot, not a per-period flow - no "vs previous period" figure makes sense here
    },
    trend: trend.map((t) => ({ ...t, rev: roundMoney(t.rev) })),
    paymentMethods: methods, referralSources: refs, citiesBreakdown: cities,
    topProducts: products, statusBreakdown, heatmap,
    installerWorkload: Object.entries(workloadByInstaller).map(([name, completed]) => ({ name, completed })).sort((a, b) => b.completed - a.completed),
    warrantyExpiring: expiryBuckets, leadConversion: { ...leadConversion, rate: roundPct(leadConversion.rate) },
    leadFunnel, conversionBySource: conversionBySource.map((s) => ({ ...s, rate: roundPct(s.rate) })),
    lostReasons, avgDaysToConvert: avgDaysToConvert == null ? null : Math.round(avgDaysToConvert * 10) / 10,
    salesLeaderboard
  };
}

// ── Sales Report (mirrors loadSalesReport()/filteredSalesReportRows()/salesReportKPIs() in admin/dashboard.html)
function bookingOnlyStatus(bs) {
  if (bs === 'installed' || bs === 'completed') return 'installed';
  if (bs === 'cancelled') return 'cancelled';
  return 'booked';
}
function statusKeyOf(lead, bookingStatusById) {
  if (lead.status === 'not_interested') return 'lost';
  if (lead.status === 'converted') return bookingOnlyStatus(bookingStatusById[lead.converted_booking_id]);
  return 'lead';
}
function bookingItemsList(b) {
  if (b && b.booking_items && b.booking_items.length) return b.booking_items;
  return b && b.product_model ? [{ product_model: b.product_model, qty: b.product_qty || 1 }] : [];
}
function installFields(b, statusKey) {
  if (!b) return { installedAt: null, scheduledOn: null };
  if (statusKey === 'installed') return { installedAt: b.installed_at || b.completed_at || null, scheduledOn: null };
  return { installedAt: null, scheduledOn: statusKey === 'booked' ? (b.slot_date || null) : null };
}
function localDateISOOf(d) {
  const y = d.getFullYear(), m = String(d.getMonth() + 1).padStart(2, '0'), day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

async function computeSalesReport(admin, filters) {
  const { from, to, agent, products, statuses, types } = filters;
  const [{ data: leadsData }, { data: bookingsData }, { data: regionsData }] = await Promise.all([
    admin.from('leads').select('*').order('created_at', { ascending: false }).limit(2000),
    admin.from('bookings').select('id, status, booking_type, customer_name, customer_phone, created_at, created_by_name, sales_agent, service_region_id, product_model, product_qty, slot_date, installed_at, completed_at, booking_items(product_model, qty)'),
    admin.from('service_regions').select('id, name')
  ]);
  const allLeads = leadsData || [], bks = bookingsData || [];
  const bookingStatusById = {}; bks.forEach((b) => { bookingStatusById[b.id] = b.status; });
  const bookingTypeById = {}; const bookingsById = {};
  bks.forEach((b) => { bookingTypeById[b.id] = b.booking_type; bookingsById[b.id] = b; });
  const regionName = {}; (regionsData || []).forEach((r) => { regionName[r.id] = r.name; });

  const productFields = (items) => ({
    products: items.map((it) => it.product_model),
    product: items.length ? items.map((it) => `${it.product_model}${it.qty > 1 ? ` x${it.qty}` : ''}`).join(', ') : '—'
  });

  const linkedIds = new Set(allLeads.map((l) => l.converted_booking_id).filter(Boolean));
  const leadRows = allLeads.map((l) => {
    const linkedBooking = l.converted_booking_id ? bookingsById[l.converted_booking_id] : null;
    const items = linkedBooking ? bookingItemsList(linkedBooking) : (l.product_interest ? [{ product_model: l.product_interest, qty: 1 }] : []);
    const statusKey = statusKeyOf(l, bookingStatusById);
    return {
      name: l.name, phone: l.phone, createdAt: l.created_at, agent: l.created_by_name,
      region: regionName[l.region_id] || '—', ...productFields(items),
      bookingType: bookingTypeById[l.converted_booking_id] || 'installation',
      statusKey, ...installFields(linkedBooking, statusKey)
    };
  });
  const directRows = bks.filter((b) => !linkedIds.has(b.id)).map((b) => {
    const statusKey = bookingOnlyStatus(b.status);
    return {
      name: b.customer_name, phone: b.customer_phone, createdAt: b.created_at, agent: b.sales_agent || b.created_by_name,
      region: regionName[b.service_region_id] || '—', ...productFields(bookingItemsList(b)),
      bookingType: b.booking_type || 'installation',
      statusKey, ...installFields(b, statusKey)
    };
  });
  const rows = [...leadRows, ...directRows];

  // "by install date" rule: only applies when the status filter is exactly {installed}.
  const byInstallDate = Array.isArray(statuses) && statuses.length === 1 && statuses[0] === 'installed';
  const dateOf = (r) => byInstallDate ? (r.installedAt || r.createdAt) : r.createdAt;

  const productSet = new Set(products || []);
  const statusSet = new Set(statuses || []);
  const typeSet = new Set(types || []);

  const filtered = rows.filter((r) => {
    const d = localDateISOOf(new Date(dateOf(r)));
    if (from && d < from) return false;
    if (to && d > to) return false;
    if (agent && r.agent !== agent) return false;
    if (productSet.size && !r.products.some((p) => productSet.has(p))) return false;
    if (statusSet.size && !statusSet.has(r.statusKey)) return false;
    if (typeSet.size && !typeSet.has(r.bookingType)) return false;
    return true;
  });

  const total = filtered.length;
  const lead = filtered.filter((r) => r.statusKey === 'lead').length;
  const booked = filtered.filter((r) => r.statusKey === 'booked').length;
  const installedCount = filtered.filter((r) => r.statusKey === 'installed').length;
  const lost = filtered.filter((r) => r.statusKey === 'lost').length;

  return { total, lead, booked, installed: installedCount, lost, rowCount: filtered.length };
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const ctx = await requireAdmin(req);
    const { action, period } = req.body || {};

    if (action === 'analytics') {
      // Open to any signed-in admin or owner (no longer gated on the
      // 'analytics' permission) — money fields are stripped below for
      // everyone except Master Admin (owner_emails). The browser never
      // receives them; this is not a UI-hiding trick.
      const data = await computeAnalytics(ctx.admin, PERIODS[period] ? period : 'last30', ctx.isOwner);
      if (!ctx.isOwner) {
        delete data.revenue;
        delete data.vatCollected;
        delete data.avgOrder;
        if (data.kpiChange) { delete data.kpiChange.revenue; delete data.kpiChange.avgOrder; }
        if (Array.isArray(data.trend)) data.trend.forEach((t) => { delete t.rev; });
        if (Array.isArray(data.salesLeaderboard)) {
          data.salesLeaderboard = data.salesLeaderboard.map((r) => ({ name: r.name, bookings: r.bookings, installed: r.installed }));
        }
      }
      return res.status(200).json({ ok: true, isOwner: ctx.isOwner, ...data });
    }

    if (action === 'sales-report') {
      requirePerm(ctx, 'reports');
      const { from, to, agent, products, statuses, types } = req.body || {};
      const data = await computeSalesReport(ctx.admin, {
        from: from || null, to: to || null, agent: agent || null,
        products: Array.isArray(products) ? products : [],
        statuses: Array.isArray(statuses) ? statuses : [],
        types: Array.isArray(types) ? types : []
      });
      return res.status(200).json({ ok: true, ...data });
    }

    return res.status(400).json({ error: `Unknown action "${action}"` });
  } catch (e) {
    return res.status(e.status || 500).json({ error: e.message || 'Server error' });
  }
};

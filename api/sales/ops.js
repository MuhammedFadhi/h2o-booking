// /api/sales/ops — the ONLY way a sales user reads or writes data.
// Actions: me | my-bookings | my-due-customers | check-promo | create-booking |
//          my-leads | create-lead | mark-lead-lost |
//          my-lead-followups | add-lead-followup | set-lead-followup-status |
//          delete-lead-followup | my-dashboard
// Auth: caller must present a Bearer token for an ACTIVE row in sales_users.
//
// All database access here uses the service key but is scoped to the caller:
//   - my-bookings/my-leads only return rows where created_by_user = caller.
//   - create-booking stamps created_by_user = caller, validates the slot, and
//     re-prices the basket from product_models (the browser's prices are ignored).
//   - create-lead stamps created_by_user = caller. mark-lead-lost and
//     create-booking's optional leadId conversion both re-check the lead
//     belongs to the caller and is still 'open' before touching it.
// Sales users therefore need no database permissions of their own.

const { requireSales, sb } = require('./_auth');

const ALLOWED_SOURCES = new Set([
  'Phone Call', 'WhatsApp', 'Instagram', 'Facebook', 'Snapchat', 'TikTok', 'Google Search',
  'Friend / Family', 'Existing Customer', 'Direct Sales', 'Dammam Showroom', 'Khobar Showroom',
  'Lulu Kiosk', 'Exhibition / Event', 'Flyer / Billboard', 'Other'
]);
const DISPENSER_COLORS = ['Black', 'White'];
const LEAD_PRIORITIES = new Set(['hot', 'warm', 'cold']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// leads.status (v101): open/unanswered/follow_up are all still "live" — a
// WhatsApp-sourced lead can land in any of them without ever touching this
// portal, and an admin can now also set them by hand (admin/dashboard.html's
// leadStatusSelect) — so convert/mark-not-interested must accept all three,
// not just 'open'. Only not_interested/converted are dead ends.
const LEAD_TERMINAL_STATUSES = new Set(['not_interested', 'converted']);

// expose=true marks a message written for the salesperson (safe to show as-is).
// Anything without it — raw database/upstream errors — is replaced by a generic one.
function bad(status, message) { const e = new Error(message); e.status = status; e.expose = true; return e; }
const clean = (v, max) => String(v == null ? '' : v).trim().slice(0, max);

function normalizePhone(raw) {
  let p = String(raw || '').replace(/[\s()-]/g, '');
  if (p.startsWith('00966')) p = '+' + p.slice(2);
  else if (p.startsWith('966')) p = '+' + p;
  else if (p.startsWith('05')) p = '+966' + p.slice(1);
  else if (/^5\d{8}$/.test(p)) p = '+966' + p;
  return /^\+9665\d{8}$/.test(p) ? p : null;
}

// Slots and promo validity are Saudi wall-clock concepts, so "now" is Riyadh time.
function riyadhNow() {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(new Date());
  const g = (t) => parts.find((p) => p.type === t).value;
  return { today: `${g('year')}-${g('month')}-${g('day')}`, minutes: Number(g('hour')) * 60 + Number(g('minute')) };
}

function slotHasStarted(slotDate, slotHour) {
  const { today, minutes } = riyadhNow();
  if (slotDate > today) return false;
  if (slotDate < today) return true;
  return Number(slotHour) * 60 <= minutes;
}

// ── promo codes ────────────────────────────────────────────────────────────
// Same rules as the admin/customer booking flows: active + inside its validity
// window. Looked up server-side so a browser can't invent a discount.
async function lookupPromo(rawCode) {
  const code = clean(rawCode, 40);
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(code)) throw bad(400, 'That code isn\u2019t valid.');
  // ilike treats "_" as a wildcard, so confirm the exact (case-insensitive) match ourselves.
  const rows = await sb('GET', `/rest/v1/promo_codes?code=ilike.${encodeURIComponent(code)}&select=*`);
  const promo = (rows || []).find((r) => String(r.code).toLowerCase() === code.toLowerCase());
  if (!promo) throw bad(400, 'That code isn\u2019t valid.');
  if (!promo.is_active) throw bad(400, 'This code is no longer active.');
  const { today } = riyadhNow();
  if (promo.valid_from && today < promo.valid_from) throw bad(400, 'This code isn\u2019t active yet.');
  if (promo.valid_until && today > promo.valid_until) throw bad(400, 'This code has expired.');
  return promo;
}

// SAR discount, computed PER PRODUCT LINE (not once on the order total) — a
// fixed-amount code multiplies by that line's quantity (SADA96 on qty 3 of
// one product = 288 off that line); a percent code is naturally proportional
// to quantity already, since it's a % of that line's own subtotal. Each
// line's discount is capped at that line's own value, so no line can go
// negative. A promo with an applicable_products list only discounts lines
// in that list (e.g. excluding dispensers from an RO-only code) — mirrors
// admin/dashboard.html's abPromoDiscountFor/basketPromoDiscountFor, which
// this had drifted out of sync with (every code applied to every line here,
// unrestricted).
function promoDiscount(lines, promo) {
  if (promo.discounts_products === false) return 0;
  const restrict = Array.isArray(promo.applicable_products) ? new Set(promo.applicable_products) : null;
  return lines.reduce((sum, l) => {
    if (restrict && !restrict.has(l.model)) return sum;
    const lineSubtotal = l.unit_price * l.qty;
    let d = promo.discount_type === 'percent' ? lineSubtotal * (Number(promo.discount_value) / 100) : Number(promo.discount_value) * l.qty;
    d = Math.round(d * 100) / 100;
    return sum + Math.min(Math.max(0, d), lineSubtotal);
  }, 0);
}

// ── my-bookings ────────────────────────────────────────────────────────────
async function myBookings(user) {
  const cols = [
    'id', 'booking_reference', 'status', 'booking_type', 'customer_name', 'customer_phone',
    'city_name', 'service_region_id', 'location_address', 'floor_no', 'flat_no', 'slot_date', 'slot_hour',
    'product_model', 'product_qty', 'order_total', 'promo_code', 'discount_amount', 'referral_source', 'created_at',
    'installers(name)', 'booking_items(product_model,qty,unit_price)'
  ].join(',');
  const rows = await sb('GET',
    `/rest/v1/bookings?created_by_user=eq.${user.userId}&select=${encodeURIComponent(cols)}` +
    '&order=slot_date.desc,slot_hour.desc&limit=500');
  return { bookings: rows || [] };
}

// ── create-booking ─────────────────────────────────────────────────────────
async function createBooking(user, body) {
  const name = clean(body.name, 80);
  const phone = normalizePhone(body.phone);
  const cityName = clean(body.cityName, 80);
  const address = clean(body.address, 300);
  const floorNo = clean(body.floorNo, 20) || null;
  const flatNo = clean(body.flatNo, 20) || null;
  const source = clean(body.source, 40) || null;
  const paymentMethod = ['cash', 'card', 'pos', 'bank_transfer', 'tabby', 'tamara', 'foc'].includes(body.paymentMethod) ? body.paymentMethod : null;
  const regionId = String(body.regionId || '');
  const slotId = String(body.slotId || '');
  const items = Array.isArray(body.items) ? body.items : [];
  const promoCode = clean(body.promoCode, 40);
  const leadId = clean(body.leadId, 40);
  const toCoord = (v, min, max) => { const n = Number(v); return Number.isFinite(n) && n >= min && n <= max ? n : null; };
  const latitude = toCoord(body.latitude, -90, 90);
  const longitude = toCoord(body.longitude, -180, 180);

  if (!name) throw bad(400, 'Enter the customer name.');
  if (!phone) throw bad(400, 'That mobile number doesn\'t look right. Use a 10-digit Saudi mobile, e.g. 0558233001.');
  if (!UUID_RE.test(regionId)) throw bad(400, 'Choose a region.');
  if (!cityName) throw bad(400, 'Choose a city.');
  if (!address) throw bad(400, 'Enter the address the customer gave.');
  if (!UUID_RE.test(slotId)) throw bad(400, 'Pick an available date and time slot.');
  if (source && !ALLOWED_SOURCES.has(source)) throw bad(400, 'Unknown source.');
  if (!items.length || items.length > 12) throw bad(400, 'Add at least one product.');

  // Booking from a lead ("Convert to Booking") — confirm it's really theirs and
  // still open BEFORE reserving a slot, so a stale/bogus leadId fails cleanly
  // instead of creating a booking that then silently can't be linked.
  let lead = null;
  if (leadId) {
    if (!UUID_RE.test(leadId)) throw bad(400, 'Unknown lead.');
    const rows = await sb('GET', `/rest/v1/leads?id=eq.${leadId}&select=id,created_by_user,status`);
    lead = rows && rows[0];
    if (!lead || lead.created_by_user !== user.userId) throw bad(404, 'Lead not found.');
    if (LEAD_TERMINAL_STATUSES.has(lead.status)) throw bad(400, 'This lead has already been converted or marked not interested.');
  }

  // ── price the basket from the catalogue (never trust browser prices) ──
  const catalogue = await sb('GET', '/rest/v1/product_models?select=model_name,price_sar,is_catalogue,is_serialized,in_stock');
  const byName = new Map((catalogue || []).map((p) => [p.model_name, p]));
  const lines = items.map((it) => {
    const p = byName.get(String(it.model || ''));
    if (!p || p.is_catalogue === false) throw bad(400, `Unknown product: ${clean(it.model, 60)}`);
    if (p.in_stock === false) throw bad(400, `${p.model_name} is out of stock.`);
    const qty = Math.floor(Number(it.qty));
    if (!(qty >= 1 && qty <= 20)) throw bad(400, 'Quantity must be between 1 and 20.');
    const isDisp = p.model_name.toLowerCase().includes('dispenser');
    const color = isDisp ? (DISPENSER_COLORS.includes(it.color) ? it.color : 'Black') : null;
    return {
      model: p.model_name, qty, color,
      unit_price: p.price_sar == null ? 0 : Number(p.price_sar),
      is_serialized: p.is_serialized !== false,
      label: color ? `${p.model_name} — ${color}` : p.model_name
    };
  });
  const subtotal = lines.reduce((s, l) => s + l.unit_price * l.qty, 0);
  const primary = lines.slice().sort((a, b) => (b.unit_price * b.qty) - (a.unit_price * a.qty))[0];
  // A code the salesperson entered but that isn't valid stops the booking (never silently dropped).
  const promo = promoCode ? await lookupPromo(promoCode) : null;
  const discount = promo ? promoDiscount(lines, promo) : 0;

  // ── validate the slot before reserving it ──
  const slots = await sb('GET',
    `/rest/v1/availability_slots?id=eq.${slotId}&select=id,slot_date,slot_hour,is_booked,is_available,service_region_id`);
  const slot = slots && slots[0];
  if (!slot || !slot.is_available) throw bad(409, 'That time slot is not available. Please pick another.');
  if (slot.is_booked) throw bad(409, 'That slot was just taken. Please pick another.');
  if (slot.service_region_id !== regionId) throw bad(400, 'That slot doesn\'t belong to the chosen region.');
  if (slotHasStarted(slot.slot_date, slot.slot_hour)) throw bad(409, 'That time has already started. Please pick a later slot.');

  // ── atomic reserve + insert (same RPC the customer and admin flows use) ──
  let created;
  try {
    const rpc = await sb('POST', '/rest/v1/rpc/create_booking', {
      p_slot_id: slotId, p_name: name, p_phone: phone, p_city_name: cityName,
      p_region_id: regionId, p_address: address, p_latitude: latitude, p_longitude: longitude
    });
    created = Array.isArray(rpc) ? rpc[0] : rpc;
  } catch (e) {
    const msg = String(e.message || '');
    if (/slot_already_booked|slot_not_available/.test(msg)) throw bad(409, 'That slot was just taken. Please pick another.');
    if (/slot_region_mismatch/.test(msg)) throw bad(400, 'That slot doesn\'t belong to the chosen region.');
    throw e;
  }
  if (!created) throw bad(500, 'Could not create the booking.');
  const bookingId = created.booking_id || created.id;

  // ── stamp ownership + details. If THIS fails, undo the booking so we never
  //    leave an orphan that the salesperson can't see and the slot stays locked. ──
  try {
    await sb('PATCH', `/rest/v1/bookings?id=eq.${bookingId}`, {
      booking_type: 'installation',
      created_by: 'admin',                 // office-created: installer still confirms the GPS pin
      created_by_name: user.name,
      created_by_user: user.userId,
      sales_agent: user.name,
      referral_source: source,
      payment_method: paymentMethod,
      product_model: primary.label,
      product_qty: primary.qty,
      order_total: subtotal,
      promo_code: promo ? promo.code : null,
      discount_amount: discount || null,
      floor_no: floorNo,
      flat_no: flatNo
    });
  } catch (e) {
    await sb('DELETE', `/rest/v1/bookings?id=eq.${bookingId}`).catch(() => {});
    await sb('PATCH', `/rest/v1/availability_slots?id=eq.${slotId}`, { is_booked: false }).catch(() => {});
    throw bad(500, 'Could not save the booking details. Nothing was booked — please try again.');
  }

  // ── best-effort extras: a failure here must not lose the booking ──
  const warnings = [];
  await sb('POST', '/rest/v1/booking_items', lines.map((l) => ({
    booking_id: bookingId, product_model: l.label, qty: l.qty,
    unit_price: l.unit_price, is_serialized: l.is_serialized
  }))).catch((e) => warnings.push('items: ' + e.message));
  await sb('POST', '/rest/v1/customers?on_conflict=phone', {
    phone, name, city: cityName, address, updated_at: new Date().toISOString()
  }, null, { Prefer: 'resolution=merge-duplicates,return=minimal' }).catch((e) => warnings.push('customer: ' + e.message));
  await sb('POST', '/rest/v1/activity_log', {
    actor: user.email, action: 'booking.sales_create',
    summary: `Sales (${user.name}) booked for ${name} (${phone}) — ${lines.length} product line(s), ${lines.reduce((s, l) => s + l.qty, 0)} unit(s)`,
    entity_type: 'booking', entity_id: String(bookingId)
  }).catch((e) => warnings.push('log: ' + e.message));
  if (lead) {
    await sb('PATCH', `/rest/v1/leads?id=eq.${leadId}`, {
      status: 'converted', converted_booking_id: bookingId, converted_at: new Date().toISOString(), updated_at: new Date().toISOString()
    }).catch((e) => warnings.push('lead: ' + e.message));
  }

  return {
    ok: true,
    booking: {
      id: bookingId, reference: created.booking_reference,
      slot_date: created.slot_date, slot_hour: created.slot_hour,
      customer_name: name, customer_phone: phone, city_name: cityName,
      subtotal, discount, promo_code: promo ? promo.code : null, total: Math.max(0, subtotal - discount)
    },
    warnings
  };
}

// ── my-leads ───────────────────────────────────────────────────────────────
async function myLeads(user) {
  const rows = await sb('GET',
    `/rest/v1/leads?created_by_user=eq.${user.userId}&select=*&order=created_at.desc&limit=500`);
  return { leads: rows || [] };
}

// ── create-lead ────────────────────────────────────────────────────────────
async function createLead(user, body) {
  const name = clean(body.name, 80);
  const phone = normalizePhone(body.phone);
  const regionId = clean(body.regionId, 40);
  const cityName = clean(body.cityName, 80) || null;
  const source = clean(body.source, 40) || null;
  const productInterest = clean(body.productInterest, 80) || null;
  const notes = clean(body.notes, 500) || null;
  const priority = clean(body.priority, 10).toLowerCase() || 'warm';

  if (!name) throw bad(400, 'Enter the lead\'s name.');
  if (!phone) throw bad(400, 'That mobile number doesn\'t look right. Use a 10-digit Saudi mobile, e.g. 0558233001.');
  if (regionId && !UUID_RE.test(regionId)) throw bad(400, 'Choose a valid region.');
  if (source && !ALLOWED_SOURCES.has(source)) throw bad(400, 'Unknown source.');
  if (!LEAD_PRIORITIES.has(priority)) throw bad(400, 'Unknown lead priority.');
  if (productInterest) {
    const catalogue = await sb('GET', '/rest/v1/product_models?select=model_name');
    if (!(catalogue || []).some((p) => p.model_name === productInterest)) throw bad(400, `Unknown product: ${productInterest}`);
  }

  const rows = await sb('POST', '/rest/v1/leads', {
    name, phone, region_id: regionId || null, city_name: cityName,
    source, product_interest: productInterest, notes, priority,
    status: 'open', created_by_user: user.userId, created_by_name: user.name
  }, null, { Prefer: 'return=representation' });
  const row = rows && rows[0];
  if (!row) throw bad(500, 'Could not save the lead.');

  await sb('POST', '/rest/v1/activity_log', {
    actor: user.email, action: 'lead.create',
    summary: `Sales (${user.name}) added a lead: ${name} (${phone})`,
    entity_type: 'lead', entity_id: String(row.id)
  }).catch(() => {});

  return { ok: true, lead: row };
}

// ── update-lead ─────────────────────────────────────────────────────────────
// Lets a sales user fix their own lead's name/phone/city after adding it —
// same ownership check as mark-lead-lost. Not restricted to open leads:
// even a converted/not_interested one is still worth correcting for the record.
async function updateLead(user, body) {
  const leadId = clean(body.leadId, 40);
  if (!UUID_RE.test(leadId)) throw bad(400, 'Unknown lead.');

  const rows = await sb('GET', `/rest/v1/leads?id=eq.${leadId}&select=id,created_by_user`);
  const lead = rows && rows[0];
  if (!lead || lead.created_by_user !== user.userId) throw bad(404, 'Lead not found.');

  const name = clean(body.name, 80);
  const phone = normalizePhone(body.phone);
  const regionId = clean(body.regionId, 40);
  const cityName = clean(body.cityName, 80) || null;

  if (!name) throw bad(400, 'Enter the lead\'s name.');
  if (!phone) throw bad(400, 'That mobile number doesn\'t look right. Use a 10-digit Saudi mobile, e.g. 0558233001.');
  if (regionId && !UUID_RE.test(regionId)) throw bad(400, 'Choose a valid region.');

  await sb('PATCH', `/rest/v1/leads?id=eq.${leadId}`, {
    name, phone, region_id: regionId || null, city_name: cityName, updated_at: new Date().toISOString()
  });

  await sb('POST', '/rest/v1/activity_log', {
    actor: user.email, action: 'lead.update',
    summary: `Sales (${user.name}) updated lead details: ${name} (${phone})`,
    entity_type: 'lead', entity_id: String(leadId)
  }).catch(() => {});

  return { ok: true };
}

// ── mark-lead-lost ─────────────────────────────────────────────────────────
async function markLeadLost(user, body) {
  const leadId = clean(body.leadId, 40);
  const reason = clean(body.reason, 300) || null;
  if (!UUID_RE.test(leadId)) throw bad(400, 'Unknown lead.');

  const rows = await sb('GET', `/rest/v1/leads?id=eq.${leadId}&select=id,created_by_user,status`);
  const lead = rows && rows[0];
  if (!lead || lead.created_by_user !== user.userId) throw bad(404, 'Lead not found.');
  if (LEAD_TERMINAL_STATUSES.has(lead.status)) throw bad(400, 'This lead is already closed.');

  await sb('PATCH', `/rest/v1/leads?id=eq.${leadId}`, {
    status: 'not_interested', lost_reason: reason, updated_at: new Date().toISOString()
  });
  return { ok: true };
}

// ── lead follow-ups ────────────────────────────────────────────────────────
// lead_followups has no created_by_user column of its own — ownership is via
// the lead it belongs to. leads!inner + a filter on the embedded resource
// scopes every query/write to leads this sales user actually owns, same as
// myLeads/markLeadLost do directly.
async function myLeadFollowups(user) {
  const rows = await sb('GET',
    `/rest/v1/lead_followups?select=*,leads!inner(id,created_by_user)&leads.created_by_user=eq.${user.userId}&order=followup_date.asc&limit=1000`);
  return { followups: (rows || []).map(({ leads, ...f }) => f) };
}

async function addLeadFollowup(user, body) {
  const leadId = clean(body.leadId, 40);
  const date = clean(body.followupDate, 10);
  const note = clean(body.note, 500);
  if (!UUID_RE.test(leadId)) throw bad(400, 'Unknown lead.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw bad(400, 'Pick a follow-up date.');
  if (!note) throw bad(400, 'Enter a note for this follow-up.');

  const rows = await sb('GET', `/rest/v1/leads?id=eq.${leadId}&select=id,created_by_user`);
  const lead = rows && rows[0];
  if (!lead || lead.created_by_user !== user.userId) throw bad(404, 'Lead not found.');

  const created = await sb('POST', '/rest/v1/lead_followups', {
    lead_id: leadId, followup_date: date, note,
    created_by: user.email, status: 'pending'
  }, null, { Prefer: 'return=representation' });
  const row = created && created[0];
  if (!row) throw bad(500, 'Could not save the follow-up.');

  await sb('POST', '/rest/v1/activity_log', {
    actor: user.email, action: 'lead.followup_add',
    summary: `Sales (${user.name}) added a follow-up (${date})`,
    entity_type: 'lead', entity_id: leadId
  }).catch(() => {});

  return { ok: true, followup: row };
}

async function setLeadFollowupStatus(user, body) {
  const id = clean(body.followupId, 40);
  const status = clean(body.status, 10);
  if (!UUID_RE.test(id)) throw bad(400, 'Unknown follow-up.');
  if (status !== 'pending' && status !== 'done') throw bad(400, 'Unknown status.');

  const rows = await sb('GET',
    `/rest/v1/lead_followups?id=eq.${id}&select=id,leads!inner(created_by_user)`);
  const fup = rows && rows[0];
  if (!fup || fup.leads.created_by_user !== user.userId) throw bad(404, 'Follow-up not found.');

  await sb('PATCH', `/rest/v1/lead_followups?id=eq.${id}`, { status });
  return { ok: true };
}

async function deleteLeadFollowup(user, body) {
  const id = clean(body.followupId, 40);
  if (!UUID_RE.test(id)) throw bad(400, 'Unknown follow-up.');

  const rows = await sb('GET',
    `/rest/v1/lead_followups?id=eq.${id}&select=id,leads!inner(created_by_user)`);
  const fup = rows && rows[0];
  if (!fup || fup.leads.created_by_user !== user.userId) throw bad(404, 'Follow-up not found.');

  await sb('DELETE', `/rest/v1/lead_followups?id=eq.${id}`);
  return { ok: true };
}

// ── my-dashboard (local feature) ────────────────────────────────────────────
// Counts only — no revenue/invoice/VAT/price fields anywhere here. Every
// query below is scoped by user.userId (the server-verified caller from
// requireSales(), never a request parameter), using the same
// created_by_user ownership model as myLeads/myBookings above, plus the
// same leads!inner embed scoping myLeadFollowups already uses for
// lead_followups (which has no owner column of its own).
//
// Counts stay correct past 1,000 rows via pagination (1,000-row pages,
// looping until a short page) rather than a single default-limited select —
// a real sales user won't come close to that volume, but the aggregation
// below is written to be correct regardless.
const LEAD_STATUS_VALUES = ['unassigned', 'open', 'unanswered', 'not_interested', 'follow_up', 'converted'];
const PAGE_SIZE = 1000;

async function paginate(pathBuilder) {
  const all = [];
  let offset = 0;
  for (;;) {
    const rows = await sb('GET', pathBuilder(offset, PAGE_SIZE));
    all.push(...(rows || []));
    if (!rows || rows.length < PAGE_SIZE) break;
    offset += PAGE_SIZE;
  }
  return all;
}

function riyadhDateOf(iso) {
  if (!iso) return null;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date(iso));
  const g = (t) => parts.find((p) => p.type === t).value;
  return `${g('year')}-${g('month')}-${g('day')}`;
}

function mapLeadRow(l) {
  return { id: l.id, name: l.name, phone: l.phone, status: l.status, source: l.source, createdAt: l.created_at };
}

// ── date-bucketing helpers for the KPI/acquisition sections, ported 1:1
// from admin/dashboard.html's ldAddDays/ldMonthStart/ldMonthEnd/ldWeekday/
// ldSameDayLastYear/ldSpan/ldMonths/ldWeeks (same Asia/Riyadh day keys as
// riyadhDateOf above) so the Dashboard's numbers use the exact same
// calendar math as the admin Leads Dashboard it's styled after. Copied,
// not imported — admin/dashboard.html is off-limits to edit/extract from.
function sdbAddDays(dayStr, n) {
  const [y, m, d] = dayStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d)); dt.setUTCDate(dt.getUTCDate() + n);
  return dt.toISOString().slice(0, 10);
}
function sdbMonthStart(dayStr, shift = 0) {
  const [y, m] = dayStr.split('-').map(Number);
  const idx = y * 12 + (m - 1) + shift; const yy = Math.floor(idx / 12), mm = idx % 12;
  return `${yy}-${String(mm + 1).padStart(2, '0')}-01`;
}
function sdbMonthEnd(dayStr) { return sdbAddDays(sdbMonthStart(dayStr, 1), -1); }
function sdbWeekday(dayStr) { const [y, m, d] = dayStr.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)).getUTCDay(); }
function sdbSameDayLastYear(dayStr) {
  const [y, m, d] = dayStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y - 1, m - 1, d));
  return dt.getUTCMonth() === m - 1 ? dt.toISOString().slice(0, 10) : `${y - 1}-02-28`;
}
function sdbSpan(counts, first, last) { let s = 0; counts.forEach((n, day) => { if (day >= first && day <= last) s += n; }); return s; }
function sdbMonths(todayStr, counts, count) {
  const rows = [];
  for (let offset = 0; offset < count; offset++) {
    const start = sdbMonthStart(todayStr, offset - (count - 1));
    rows.push({ start, end: sdbMonthEnd(start), count: sdbSpan(counts, start, sdbMonthEnd(start)) });
  }
  return rows;
}
function sdbWeeks(weekStart, counts, count) {
  const rows = [];
  for (let i = 0; i < count; i++) { const start = sdbAddDays(weekStart, -7 * (count - 1 - i)); rows.push({ start, end: sdbAddDays(start, 6), count: sdbSpan(counts, start, sdbAddDays(start, 6)) }); }
  return rows;
}

function sdbSourceAgg(rows) {
  const bySource = new Map();
  rows.forEach((l) => { const key = l.source || 'Unknown'; bySource.set(key, (bySource.get(key) || 0) + 1); });
  const list = [...bySource.entries()].sort((a, b) => b[1] - a[1]).map(([source, count]) => ({ source, count }));
  return { list, total: rows.length, max: Math.max(1, ...list.map((r) => r.count)) };
}

// Same ownership rule as myBookings() above (api/sales/ops.js:104-113):
// created_by_user = eq.<user.userId>. Counts/dates only — no order_total,
// discount, promo or any other money field is selected here.
const SDB_BOOKINGS_RANGES = [['30', 30], ['90', 90], ['180', 180], ['all', null]];

async function myDashboard(user) {
  const leadCols = 'id,name,phone,status,source,lost_reason,created_at,converted_at,converted_booking_id';
  const allLeads = await paginate((offset, limit) =>
    `/rest/v1/leads?created_by_user=eq.${user.userId}&select=${leadCols}&order=created_at.desc&limit=${limit}&offset=${offset}`);

  const bookingCols = 'id,customer_name,customer_phone,status,booking_type,slot_date,slot_hour,created_at';
  const allBookings = await paginate((offset, limit) =>
    `/rest/v1/bookings?created_by_user=eq.${user.userId}&select=${bookingCols}&order=created_at.desc&limit=${limit}&offset=${offset}`);

  const today = riyadhNow().today;
  const monthKey = today.slice(0, 7);

  const byStatus = {}; LEAD_STATUS_VALUES.forEach((s) => { byStatus[s] = 0; });
  const bySource = {};
  const lostReasons = {};
  const created = new Map(), convertedByDay = new Map(); // day -> count, for the hero spark + acquisition chart
  let convertedThisMonth = 0, bookingsFromLeads = 0;
  let firstLead = null;

  for (const l of allLeads) {
    byStatus[l.status] = (byStatus[l.status] || 0) + 1;
    const src = l.source || 'Unknown';
    bySource[src] = (bySource[src] || 0) + 1;
    if (l.status === 'not_interested') {
      const reason = l.lost_reason || 'No reason given';
      lostReasons[reason] = (lostReasons[reason] || 0) + 1;
    }
    if (l.status === 'converted') {
      if (l.converted_booking_id) bookingsFromLeads++;
      if (riyadhDateOf(l.converted_at) && riyadhDateOf(l.converted_at).slice(0, 7) === monthKey) convertedThisMonth++;
    }
    const day = riyadhDateOf(l.created_at);
    created.set(day, (created.get(day) || 0) + 1);
    if (l.status === 'converted') convertedByDay.set(day, (convertedByDay.get(day) || 0) + 1);
    if (!firstLead || l.created_at < firstLead) firstLead = l.created_at;
  }

  const total = allLeads.length;
  const converted = byStatus.converted || 0;
  const conversionRate = total ? Math.round((converted / total) * 1000) / 10 : 0;
  const recent = allLeads.slice(0, 10); // already ordered created_at desc

  // ---- KPI periods (today/week/month/year: count, previous, series) ----
  const weekStart = sdbAddDays(today, -sdbWeekday(today));
  const monthStart = today.slice(0, 8) + '01';
  const prevMonthStart = sdbMonthStart(today, -1);
  const prevMonthLast = (() => { const span = (new Date(today) - new Date(monthStart)) / 86400000; const candidate = sdbAddDays(prevMonthStart, span); const monthEndOfPrev = sdbMonthEnd(prevMonthStart); return candidate < monthEndOfPrev ? candidate : monthEndOfPrev; })();
  const yearStart = today.slice(0, 4) + '-01-01';
  const periods = {
    today: { count: created.get(today) || 0, previous: created.get(sdbAddDays(today, -1)) || 0, series: Array.from({ length: 7 }, (_, i) => created.get(sdbAddDays(today, -(6 - i))) || 0) },
    week: { count: sdbSpan(created, weekStart, today), previous: sdbSpan(created, sdbAddDays(weekStart, -7), sdbAddDays(today, -7)), series: sdbWeeks(weekStart, created, 8).map((r) => r.count) },
    month: { count: sdbSpan(created, monthStart, today), previous: sdbSpan(created, prevMonthStart, prevMonthLast), series: sdbMonths(today, created, 6).map((r) => r.count) },
    year: { count: sdbSpan(created, yearStart, today), previous: sdbSpan(created, sdbMonthStart(yearStart, -12), sdbSameDayLastYear(today)), series: sdbMonths(today, created, 12).map((r) => r.count) }
  };

  // ---- lead acquisition chart (weekly/monthly/yearly rows of {leads, converted}) ----
  const dayRows = (n) => Array.from({ length: n }, (_, i) => { const day = sdbAddDays(today, -(n - 1 - i)); return { date: day, leads: created.get(day) || 0, converted: convertedByDay.get(day) || 0 }; });
  const monthRowsAcq = (n) => sdbMonths(today, created, n).map((r) => ({ date: r.start, leads: r.count, converted: sdbSpan(convertedByDay, r.start, r.end) }));
  const acquisition = {
    week: { rows: dayRows(7), previous: sdbSpan(created, sdbAddDays(today, -13), sdbAddDays(today, -7)) },
    month: { rows: dayRows(30), previous: sdbSpan(created, sdbAddDays(today, -59), sdbAddDays(today, -30)) },
    year: { rows: monthRowsAcq(12), previous: sdbSpan(created, sdbMonthStart(today, -23), sdbAddDays(sdbMonthStart(today, -11), -1)) }
  };

  // ---- lead sources by range (this month / last 90 days / all time) ----
  const sourcesByRange = {
    month: sdbSourceAgg(allLeads.filter((l) => riyadhDateOf(l.created_at) >= monthStart)),
    '90': sdbSourceAgg(allLeads.filter((l) => riyadhDateOf(l.created_at) >= sdbAddDays(today, -89))),
    all: sdbSourceAgg(allLeads)
  };

  // ---- lead-to-booking rate: leads created in the last 30 days with a
  // converted_booking_id, over leads created in the last 30 days. ----
  const last30 = allLeads.filter((l) => riyadhDateOf(l.created_at) >= sdbAddDays(today, -29));
  const last30Booked = last30.filter((l) => l.converted_booking_id).length;
  const bookingRate = last30.length ? Math.round((last30Booked / last30.length) * 1000) / 10 : null;

  // ---- my bookings (today/next7/created+completed by range) ----
  const liveStatuses = ['upcoming', 'in_progress'];
  const bookToday = allBookings.filter((b) => b.slot_date === today && liveStatuses.includes(b.status)).length;
  const bookNext7 = allBookings.filter((b) => b.slot_date >= today && b.slot_date <= sdbAddDays(today, 6) && liveStatuses.includes(b.status)).length;
  const bookingsHist = {};
  SDB_BOOKINGS_RANGES.forEach(([key, days]) => {
    const since = days ? sdbAddDays(today, -(days - 1)) : null;
    const inRange = (b) => !since || riyadhDateOf(b.created_at) >= since;
    bookingsHist[key] = {
      created: allBookings.filter(inRange).length,
      completed: allBookings.filter((b) => b.status === 'completed' && inRange(b)).length
    };
  });
  const todayBookingsList = allBookings
    .filter((b) => b.slot_date === today && liveStatuses.includes(b.status))
    .sort((a, b) => (a.slot_hour || 0) - (b.slot_hour || 0))
    .map((b) => ({ id: b.id, name: b.customer_name, phone: b.customer_phone, status: b.status, bookingType: b.booking_type, slotHour: b.slot_hour }));

  // Same fallback the portal's own My Leads badge applies in spirit: a
  // pending follow-up only matters while the lead is still being worked.
  // The portal has no dedicated due/overdue follow-up view to match, so
  // follow-ups left on leads already converted or marked not_interested
  // are excluded here rather than counted as outstanding work.
  const fupCols = 'id,followup_date,note,lead_id,leads!inner(id,name,phone,created_by_user,status)';
  const pendingFollowupsRaw = await paginate((offset, limit) =>
    `/rest/v1/lead_followups?status=eq.pending&leads.created_by_user=eq.${user.userId}&select=${fupCols}&order=followup_date.asc&limit=${limit}&offset=${offset}`);
  const pendingFollowups = pendingFollowupsRaw.filter((f) => f.leads.status !== 'converted' && f.leads.status !== 'not_interested');
  let dueToday = 0, overdue = 0;
  pendingFollowups.forEach((f) => { if (f.followup_date === today) dueToday++; else if (f.followup_date < today) overdue++; });
  const dueList = pendingFollowups
    .filter((f) => f.followup_date <= today)
    .sort((a, b) => a.followup_date.localeCompare(b.followup_date)) // overdue (earlier dates) first
    .slice(0, 10)
    .map((f) => ({ id: f.lead_id, followupId: f.id, name: f.leads.name, phone: f.leads.phone, followupDate: f.followup_date, note: f.note }));

  return {
    leadsByStatus: { total, ...byStatus },
    firstLead,
    periods,
    acquisition,
    sourcesByRange,
    followups: { dueToday, overdue, list: dueList },
    conversions: { converted, bookingsFromLeads, conversionRate, convertedThisMonth },
    sources: bySource,
    bookings: { today: bookToday, next7: bookNext7, hist: bookingsHist, bookingRate, todayList: todayBookingsList },
    lostReasons,
    recent: recent.map(mapLeadRow)
  };
}

// ── my-due-customers ───────────────────────────────────────────────────────
// The salesman's own customers whose filter change is due (past due, or due
// within 7 days) — the same "Pending services" rule as the admin Active Units
// page. A unit is "his" when its install booking was made by him in this
// portal, or names him as the sales agent. Scoped to the caller only: the
// browser never sends an id or a name, both come from the verified login.
// Units with no booking (a customer scan only) are not shown to anyone here.
const DUE_SOON_DAYS = 7;
const SERVICE_BOOKING_TYPES = ['quarterly_service', 'maintenance', 'annual_service', 'general_service'];
async function myDueCustomers(user) {
  const bookingIds = new Set();
  const own = await paginate((offset, limit) =>
    `/rest/v1/bookings?created_by_user=eq.${user.userId}&select=id&order=id&limit=${limit}&offset=${offset}`);
  own.forEach((b) => bookingIds.add(b.id));
  const name = clean(user.name, 120);
  if (name) {
    // ilike with no wildcard = a case-insensitive exact match; a name that
    // itself holds a wildcard character falls back to a plain exact match.
    const op = /[%_*\\]/.test(name) ? 'eq' : 'ilike';
    const named = await paginate((offset, limit) =>
      `/rest/v1/bookings?sales_agent=${op}.${encodeURIComponent(name)}&select=id&order=id&limit=${limit}&offset=${offset}`);
    named.forEach((b) => bookingIds.add(b.id));
  }
  if (!bookingIds.size) return { customers: [] };

  const today = riyadhNow().today;
  const dueBy = sdbAddDays(today, DUE_SOON_DAYS);
  const ids = [...bookingIds];
  const units = [];
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const rows = await sb('GET',
      `/rest/v1/warranties?booking_id=in.(${chunk.join(',')})&status=in.(active,paused)` +
      `&filter_expiry=not.is.null&filter_expiry=lte.${dueBy}` +
      '&select=id,product_type,filter_expiry,customers(name,phone,city)&limit=1000');
    units.push(...(rows || []));
  }
  if (!units.length) return { customers: [] };

  // Already booked: an open service booking exists for the unit.
  const booked = new Map();
  const unitIds = units.map((u) => u.id);
  for (let i = 0; i < unitIds.length; i += 100) {
    const chunk = unitIds.slice(i, i + 100);
    const rows = await sb('GET',
      `/rest/v1/bookings?warranty_id=in.(${chunk.join(',')})&status=in.(upcoming,in_progress)` +
      `&booking_type=in.(${SERVICE_BOOKING_TYPES.join(',')})&select=warranty_id,slot_date,slot_hour&limit=1000`);
    (rows || []).forEach((b) => { if (!booked.has(b.warranty_id)) booked.set(b.warranty_id, b); });
  }

  const dayDiff = (d) => Math.round((Date.parse(d + 'T00:00:00Z') - Date.parse(today + 'T00:00:00Z')) / 86400000);
  const customers = units.map((u) => {
    const bk = booked.get(u.id);
    return {
      id: u.id,
      name: u.customers ? u.customers.name : null,
      phone: u.customers ? u.customers.phone : null,
      city: u.customers ? u.customers.city : null,
      product: u.product_type,
      filter_expiry: u.filter_expiry,
      days: dayDiff(u.filter_expiry),
      booked: !!bk,
      booked_date: bk ? bk.slot_date : null,
      booked_hour: bk ? bk.slot_hour : null
    };
  }).sort((a, b) => a.days - b.days);
  return { customers };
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
    switch (body.action) {
      case 'me': return res.status(200).json({ name: user.name, email: user.email });
      case 'check-promo': {
        const p = await lookupPromo(body.code);
        return res.status(200).json({ code: p.code, discount_type: p.discount_type, discount_value: Number(p.discount_value), applicable_products: p.applicable_products || null, discounts_products: p.discounts_products !== false, applies_to_services: !!p.applies_to_services });
      }
      case 'my-bookings': return res.status(200).json(await myBookings(user));
      case 'my-due-customers': return res.status(200).json(await myDueCustomers(user));
      case 'my-leads': return res.status(200).json(await myLeads(user));
      case 'create-lead': return res.status(201).json(await createLead(user, body));
      case 'update-lead': return res.status(200).json(await updateLead(user, body));
      case 'mark-lead-lost': return res.status(200).json(await markLeadLost(user, body));
      case 'my-lead-followups': return res.status(200).json(await myLeadFollowups(user));
      case 'add-lead-followup': return res.status(201).json(await addLeadFollowup(user, body));
      case 'set-lead-followup-status': return res.status(200).json(await setLeadFollowupStatus(user, body));
      case 'delete-lead-followup': return res.status(200).json(await deleteLeadFollowup(user, body));
      case 'create-booking': return res.status(201).json(await createBooking(user, body));
      case 'my-dashboard': return res.status(200).json(await myDashboard(user));
      default: return res.status(400).json({ error: 'Unknown action' });
    }
  } catch (e) {
    const code = e.status && e.status >= 400 && e.status < 600 ? e.status : 500;
    if (!e.expose) console.error('sales/ops:', e.message);
    return res.status(code).json({ error: e.expose ? e.message : 'Something went wrong. Please try again.' });
  }
};

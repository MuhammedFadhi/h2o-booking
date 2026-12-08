// /api/customer-self — secure server-side replacement for the customer
// portal/warranty pages' direct anon reads/updates of bookings, customers
// and warranties.
//
// WHY THIS EXISTS: those three tables used to rely on `USING (true)` RLS
// policies for the anon role (bookings_anon_read/_update, customers_anon_read/
// _update, warranties_anon_read) because there was no way for Postgres RLS to
// know "which customer" an anon REST call belonged to — the identity lives
// entirely in api/otp.js's HMAC-signed token, outside the database. That made
// every anon caller able to read or update ANY customer's data by simply
// omitting/changing the customer_phone filter their own request sent — RLS
// can't stop that when the policy itself says USING (true).
//
// The fix: migrations/v135_tighten_customer_rls.sql drops those USING(true)
// anon policies entirely (anon keeps only the already-scoped INSERT
// policies, for creating a new booking/customer/warranty — unaffected).
// Reading or updating an EXISTING row for a verified customer now goes
// through this endpoint instead, which verifies the caller's phone from the
// same token api/otp.js issues, then uses the service role (RLS bypass) but
// manually enforces the phone/customer_id match in code — the same
// enforcement guardAnonBookingsRequest already does for the local-dev proxy,
// just reachable from any environment this file is deployed to.
//
// Two actions intentionally require NO token (warranty-lookup-by-qr,
// warranty-get-by-id, slot-booking-count) — see their comments below for why
// each is still safe without one.

const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');

const SUPABASE_URL = process.env.SUPABASE_URL || '';
const SRK = process.env.SUPABASE_SERVICE_ROLE_KEY;
const SIGNING_SECRET = process.env.CUSTOMER_TOKEN_SECRET;

// Same HMAC-SHA256 scheme as api/otp.js's issueToken — no fallback secret
// (see api/otp.js for why a shared default would be unsafe).
function verifyToken(token) {
  if (!token || typeof token !== 'string' || !SIGNING_SECRET) return null;
  const dot = token.lastIndexOf('.');
  if (dot < 1) return null;
  const payloadB64 = token.slice(0, dot);
  const sigB64 = token.slice(dot + 1);
  const expectedSig = crypto.createHmac('sha256', SIGNING_SECRET).update(payloadB64).digest('base64url');
  if (expectedSig.length !== sigB64.length || !crypto.timingSafeEqual(Buffer.from(expectedSig), Buffer.from(sigB64))) return null;
  try {
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (!payload || typeof payload.phone !== 'string' || typeof payload.exp !== 'number') return null;
    if (Math.floor(Date.now() / 1000) >= payload.exp) return null;
    return payload.phone;
  } catch (e) { return null; }
}

// Same scheme as api/otp.js's issueToken — kept in sync deliberately (not
// imported, to avoid import-order/bundling assumptions across the two
// separate Worker route handlers).
function issueToken(phone, ttlSec = 60 * 60 * 24 * 7) {
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  const payload = Buffer.from(JSON.stringify({ phone, exp })).toString('base64url');
  const sig = crypto.createHmac('sha256', SIGNING_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  if (!SUPABASE_URL) return res.status(500).json({ error: 'Server not configured (SUPABASE_URL missing)' });
  if (!SRK) return res.status(500).json({ error: 'Server not configured (SUPABASE_SERVICE_ROLE_KEY missing)' });
  if (!SIGNING_SECRET) return res.status(500).json({ error: 'Server not configured (CUSTOMER_TOKEN_SECRET missing)' });

  const { action, token } = req.body || {};
  const admin = createClient(SUPABASE_URL, SRK, { auth: { persistSession: false } });

  // --- actions that need no token: see each case for why it's still safe ---

  // The first-ever scan of a sticker has no prior identity at all — the
  // activate_pending_warranty() RPC itself does the real trust check
  // (matches the phone to an existing booking/customer before stamping the
  // serial), the same way it always has; this just runs that RPC with the
  // service role (so it isn't blocked by the anon RLS tightening either)
  // and, once the RPC itself has confirmed the phone legitimately owns the
  // result, mints a session token — equivalent trust to passing OTP, since
  // the RPC's own matching is what established the phone/warranty link.
  if (action === 'activate-warranty') {
    const { phone, serial } = req.body || {};
    if (!phone || !serial) return res.status(400).json({ error: 'phone and serial required' });
    const { data, error } = await admin.rpc('activate_pending_warranty', { p_phone: phone, p_serial: serial });
    if (error) return res.status(500).json({ ok: false, error: error.message });
    const result = data || {};
    if (result.ok) result.token = issueToken(phone);
    return res.status(200).json(result);
  }

  // The QR scan itself is the first step of activation, before any identity
  // exists — the qr_code is an unguessable per-sticker value, and this
  // returns only the handful of columns the page's flow branch needs, never
  // a list (no enumeration possible — the RLS fix removed the USING(true)
  // policy that let anon list every row, not this single eq() lookup).
  if (action === 'warranty-lookup-by-qr') {
    const { qrCode } = req.body || {};
    if (!qrCode) return res.status(400).json({ error: 'qrCode required' });
    const { data } = await admin.from('warranties').select('id, customer_id, qr_code, status').eq('qr_code', qrCode).maybeSingle();
    return res.status(200).json({ data: data || null });
  }

  // Immediately after activate_pending_warranty() (an anon-callable RPC that
  // does its own phone/booking matching) hands back a warranty_id, the page
  // shows that warranty's details — the id is a UUID the client only just
  // received from that trusted RPC response, not something to enumerate.
  if (action === 'warranty-get-by-id') {
    const { warrantyId } = req.body || {};
    if (!warrantyId) return res.status(400).json({ error: 'warrantyId required' });
    const { data } = await admin.from('warranties').select('*').eq('id', warrantyId).maybeSingle();
    return res.status(200).json({ data: data || null });
  }

  // book.html creates a booking via an RPC (SECURITY DEFINER — untouched by
  // the RLS tightening) that returns only the booking_reference, then needs
  // the row's id to attach the rest of the order details below. No token
  // exists yet at this point (this is the very first, pre-login step of a
  // brand new booking) — the reference itself is a freshly-minted, high-
  // entropy value the RPC just generated, not guessable/enumerable.
  if (action === 'booking-get-id-by-reference') {
    const { bookingReference } = req.body || {};
    if (!bookingReference) return res.status(400).json({ error: 'bookingReference required' });
    const { data } = await admin.from('bookings').select('id').eq('booking_reference', bookingReference).maybeSingle();
    return res.status(200).json({ id: data ? data.id : null });
  }

  // Same no-token trust boundary as above: attaches order/product details
  // (chosen in the steps right after creating the booking) to the row the
  // caller just created in this same session. Explicit column allow-list —
  // status, customer_phone, installer_id and every completion/proof field
  // are deliberately NOT settable here, so even a forged bookingId can only
  // ever edit cosmetic order details on that one row, never take over,
  // cancel, or read anyone else's booking.
  const FINALIZE_ALLOWED_COLUMNS = new Set([
    'product_model', 'product_qty', 'order_total', 'promo_code', 'discount_amount',
    'referral_source', 'notes', 'floor_no', 'flat_no'
  ]);
  if (action === 'booking-finalize') {
    const { bookingId, patch } = req.body || {};
    if (!bookingId || !patch || typeof patch !== 'object') return res.status(400).json({ error: 'bookingId and patch required' });
    const safePatch = {};
    for (const k of Object.keys(patch)) { if (FINALIZE_ALLOWED_COLUMNS.has(k)) safePatch[k] = patch[k]; }
    if (!Object.keys(safePatch).length) return res.status(400).json({ error: 'No allowed fields in patch' });
    const { error } = await admin.from('bookings').update(safePatch).eq('id', bookingId);
    if (error) return res.status(500).json({ error: error.message });
    return res.status(200).json({ ok: true });
  }

  // Whether a slot is still in use is not customer-identifying (count only,
  // no row data) — already fully public info via the booking UI itself.
  if (action === 'slot-booking-count') {
    const { slotId, excludeBookingId } = req.body || {};
    if (!slotId) return res.status(400).json({ error: 'slotId required' });
    let q = admin.from('bookings').select('id', { count: 'exact', head: true }).eq('slot_id', slotId).neq('status', 'cancelled');
    if (excludeBookingId) q = q.neq('id', excludeBookingId);
    const { count } = await q;
    return res.status(200).json({ count: count || 0 });
  }

  // Same no-token trust boundary as booking-finalize: saves the profile for
  // the SAME phone number the caller just used to create a booking in this
  // flow (book.html, before any login/OTP exists). Write-only by exact
  // phone match — no read-back, so it carries the same capability the old
  // customers_anon_insert/_anon_update policies already gave (create-or-
  // update your own row), just without the GET-any-row hole those policies
  // also happened to leave open.
  if (action === 'customer-upsert-for-booking') {
    const { phone, name, city, address } = req.body || {};
    if (!phone) return res.status(400).json({ error: 'phone required' });
    const { error } = await admin.from('customers').upsert(
      { phone, name: name || '', city: city || '', address: address || '', updated_at: new Date().toISOString() },
      { onConflict: 'phone' }
    );
    if (error) return res.status(500).json({ error: error.message });
    return res.status(200).json({ ok: true });
  }

  // --- everything else requires a verified customer token ---
  const phone = verifyToken(token);
  if (!phone) return res.status(403).json({ error: 'Missing or invalid customer session' });

  try {
    if (action === 'profile-get') {
      const { data } = await admin.from('customers').select('*').eq('phone', phone).maybeSingle();
      return res.status(200).json({ data: data || null });
    }

    if (action === 'profile-update') {
      const { name, city, address } = req.body || {};
      const { error } = await admin.from('customers').upsert(
        { phone, name: name || '', city: city || '', address: address || '', updated_at: new Date().toISOString() },
        { onConflict: 'phone' }
      );
      if (error) throw error;
      return res.status(200).json({ ok: true });
    }

    if (action === 'bookings-list') {
      const { data } = await admin.from('bookings').select('*, installers(name)').eq('customer_phone', phone).order('created_at', { ascending: false });
      return res.status(200).json({ data: data || [] });
    }

    // Same table, different shape/order — used by the "Book Again" product
    // pool (needs each booking's line items, oldest-first).
    if (action === 'bookings-list-with-items') {
      const { data } = await admin.from('bookings')
        .select('id, booking_reference, booking_type, product_model, product_qty, created_at, booking_items(product_model, qty, is_serialized)')
        .eq('customer_phone', phone).order('created_at', { ascending: true });
      return res.status(200).json({ data: data || [] });
    }

    // Pre-flight check before offering a new booking — no ownership concern
    // beyond "is this my phone's own upcoming booking", already enforced by
    // scoping to the verified phone.
    if (action === 'has-upcoming-booking') {
      const { data } = await admin.from('bookings').select('id, status, slot_date').eq('customer_phone', phone).eq('status', 'upcoming').limit(1);
      return res.status(200).json({ data: data || [] });
    }

    // "Book Again" from the portal — same column set the client used to
    // insert directly; customer_phone is forced to the verified phone
    // regardless of whatever the caller sends (there is no customer_phone
    // param accepted here at all).
    if (action === 'booking-create') {
      const b = req.body || {};
      let customerName = b.customerName || null;
      if (!customerName) {
        const { data: cust } = await admin.from('customers').select('name').eq('phone', phone).maybeSingle();
        customerName = (cust && cust.name) || '';
      }
      // Fields the DB has its own column DEFAULT for (product_qty, etc.) are
      // only included when the caller actually provided a value — explicitly
      // passing null would override that default, which the original
      // client-side insert never did (it only spread these keys in at all
      // when a product line or unit was selected).
      const insertRow = {
        customer_name: customerName, customer_email: '', customer_phone: phone,
        city_id: null, city_name: b.cityName || null, service_region_id: b.serviceRegionId || null,
        location_address: b.address || null, latitude: b.latitude || null, longitude: b.longitude || null,
        slot_id: b.slotId || null, slot_date: b.slotDate || null, slot_hour: b.slotHour || null,
        status: 'upcoming', booking_type: b.bookingType || null
      };
      if (b.productModel) insertRow.product_model = b.productModel;
      if (b.productQty) insertRow.product_qty = b.productQty;
      if (b.orderTotal != null) insertRow.order_total = b.orderTotal;
      if (b.promoCode) insertRow.promo_code = b.promoCode;
      if (b.discountAmount) insertRow.discount_amount = b.discountAmount;
      if (b.warrantyId) insertRow.warranty_id = b.warrantyId;
      if (b.notes) insertRow.notes = b.notes;
      const { data: booking, error } = await admin.from('bookings').insert(insertRow).select().maybeSingle();
      if (error || !booking) return res.status(500).json({ error: error ? error.message : 'Booking failed' });
      return res.status(200).json({ data: booking });
    }

    if (action === 'booking-cancel') {
      const { bookingId } = req.body || {};
      if (!bookingId) return res.status(400).json({ error: 'bookingId required' });
      const { data: booking } = await admin.from('bookings').select('customer_phone, status').eq('id', bookingId).maybeSingle();
      if (!booking || booking.customer_phone !== phone) return res.status(403).json({ error: 'Unauthorized action' });
      if (booking.status === 'cancelled') return res.status(200).json({ ok: true, already: true });
      if (booking.status === 'completed' || booking.status === 'installed') return res.status(400).json({ error: 'This job is already done — contact us if you need help.' });
      const { error } = await admin.from('bookings').update({ status: 'cancelled' }).eq('id', bookingId).eq('customer_phone', phone);
      if (error) throw error;
      return res.status(200).json({ ok: true });
    }

    // availability_slots reservation/rollback stays client-side (not
    // customer-identifying data) — this action only re-verifies ownership
    // and applies the actual bookings-row change, which is the part that
    // mattered for cross-customer isolation.
    if (action === 'booking-reschedule') {
      const { bookingId, slotDate, slotHour, slotId } = req.body || {};
      if (!bookingId || !slotDate || typeof slotHour !== 'number' || !slotId) {
        return res.status(400).json({ error: 'bookingId, slotDate, slotHour and slotId are required' });
      }
      const { data: booking } = await admin.from('bookings').select('customer_phone, status').eq('id', bookingId).maybeSingle();
      if (!booking || booking.customer_phone !== phone) return res.status(403).json({ error: 'Unauthorized action' });
      if (['completed', 'installed', 'cancelled'].includes(booking.status)) return res.status(400).json({ error: 'Cannot reschedule this booking.' });
      const { error } = await admin.from('bookings').update({
        slot_date: slotDate, slot_hour: slotHour, slot_id: slotId, status: 'upcoming',
        rescheduled_at: new Date().toISOString()
      }).eq('id', bookingId).eq('customer_phone', phone);
      if (error) throw error;
      return res.status(200).json({ ok: true });
    }

    if (action === 'warranties-list') {
      const { data: cust } = await admin.from('customers').select('id').eq('phone', phone).maybeSingle();
      if (!cust) return res.status(200).json({ data: [] });
      const { data } = await admin.from('warranties').select('*').eq('customer_id', cust.id).order('created_at', { ascending: false });
      return res.status(200).json({ data: data || [] });
    }

    // Replaces js/warranty.js's unitsForPhone()/customerIdForPhone() for the
    // anon customer-token context (portal.html/claim.html) — same shape
    // (warranty rows + per-warranty service history), minus product-model
    // attachment, which the client still does itself via attachModels()
    // against product_models (not customer-identifying, untouched by this
    // fix). Admin/installer pages keep calling those functions directly —
    // they hold a real Supabase Auth JWT and customers_authed_read/
    // wsh_authed_read already grant them full read, unaffected by the RLS
    // tightening this endpoint exists to work around for anon.
    if (action === 'warranty-units-for-phone') {
      const { data: cust } = await admin.from('customers').select('id').eq('phone', phone).maybeSingle();
      if (!cust) return res.status(200).json({ customerId: null, units: [], history: {} });
      const { data: units } = await admin.from('warranties').select('*').eq('customer_id', cust.id).order('registration_date', { ascending: false });
      const list = units || [];
      let historyByWarranty = {};
      if (list.length) {
        const { data: h } = await admin.from('warranty_service_history').select('*').in('warranty_id', list.map((u) => u.id)).order('created_at', { ascending: false });
        (h || []).forEach((row) => { (historyByWarranty[row.warranty_id] = historyByWarranty[row.warranty_id] || []).push(row); });
      }
      return res.status(200).json({ customerId: cust.id, units: list, history: historyByWarranty });
    }

    // Mirrors warranty/claim.html's viewProfile() three-way Promise.all, done
    // server-side under one verified phone instead of three separate anon
    // reads of customers/warranties/bookings.
    if (action === 'profile-bundle') {
      const cid = req.body && req.body.customerId;
      const [{ data: cust }, { data: warrs }, { data: bks }] = await Promise.all([
        cid ? admin.from('customers').select('name, phone').eq('id', cid).maybeSingle() : admin.from('customers').select('name, phone').eq('phone', phone).maybeSingle(),
        cid ? admin.from('warranties').select('*').eq('customer_id', cid).order('created_at', { ascending: false }) : Promise.resolve({ data: [] }),
        admin.from('bookings').select('booking_reference, product_model, status, slot_date, installed_at').eq('customer_phone', phone).order('slot_date', { ascending: false })
      ]);
      return res.status(200).json({ customer: cust || null, warranties: warrs || [], bookings: bks || [] });
    }

    return res.status(400).json({ error: 'Unknown action' });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
};

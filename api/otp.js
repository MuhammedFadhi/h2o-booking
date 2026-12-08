// /api/otp — send + verify customer OTP server-side.
const { smsText } = require('./_sms-text.js');   // H₂O only when it costs no extra SMS
// Uses the SAME send-sms relay (rate-limited on IP for send).
// Never returns the code; stores only bcrypt-style hash.

const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');
const { isDry, logDry } = require('./_dryRun.js');

// No hardcoded fallback — see api/admin/_auth.js for why.
const SUPABASE_URL = process.env.SUPABASE_URL || '';
const SRK = process.env.SUPABASE_SERVICE_ROLE_KEY;
const RELAY_HOST = 'smsrelay.sadawater.com';
const RELAY_PATH = '/send';
const OTP_TTL_MS = 2 * 60 * 1000;
const MAX_ATTEMPTS = 4;
const SIGNING_SECRET = process.env.CUSTOMER_TOKEN_SECRET;
// Separate secret from SIGNING_SECRET (key separation: this hashes OTP
// codes, that signs session tokens — a leak of one shouldn't compromise
// the other's purpose).
const OTP_HASH_SECRET = process.env.OTP_HASH_SECRET;
// No hardcoded fallback for either secret: a shared default value would mean
// anyone who reads this source (the whole repo is public within the org)
// could forge session tokens or brute-force OTP hashes in any deployment
// that forgot to set its own secret. Fail closed instead (checked below).

// HMAC, not a bare hash: a 6-digit code only has 900,000 possibilities, so
// an unkeyed sha256(phone + code) is trivially brute-forced by anyone who
// can read customer_otps.code_hash (e.g. a DB dump, a misconfigured
// read-only replica) - under a second on commodity hardware. Keying it with
// a secret the DB itself never holds means that same reader still can't
// recover the code without also having OTP_HASH_SECRET.
function hashCode(phone, code) {
  return crypto.createHmac('sha256', OTP_HASH_SECRET).update(phone + '|' + code).digest('hex');
}
function isSaudi(p) { return /^9665\d{8}$/.test(String(p)); }
function formatSaudi(p) {
  let s = String(p || '').replace(/\D/g, '');
  if (s.startsWith('00966')) s = s.slice(2);
  else if (s.startsWith('0')) s = '966' + s.slice(1);
  else if (!s.startsWith('966')) s = '966' + s;
  return s;
}

// Simple HMAC-signed session token (no external JWT lib)
function issueToken(phone, ttlSec = 60 * 60 * 24 * 7) {
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  const payload = Buffer.from(JSON.stringify({ phone, exp })).toString('base64url');
  const sig = crypto.createHmac('sha256', SIGNING_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

async function sendSms(to, body) {
  const r = await fetch(`https://${RELAY_HOST}${RELAY_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ to, body: smsText(body) })
  });
  const text = await r.text();
  if (!r.ok) throw new Error(text);
  return text;
}

const sendBucket = new Map(); // simple IP send rate limit
function tooManySends(ip) {
  const now = Date.now();
  const e = sendBucket.get(ip) || { n: 0, reset: now + 60_000 };
  if (now > e.reset) { e.n = 0; e.reset = now + 60_000; }
  e.n++; sendBucket.set(ip, e);
  return e.n > 5;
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
  if (!OTP_HASH_SECRET) return res.status(500).json({ error: 'Server not configured (OTP_HASH_SECRET missing)' });

  const ip = (req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim() || 'unknown';
  const { action, phone: rawPhone, code } = req.body || {};
  const phone = formatSaudi(rawPhone);
  if (!isSaudi(phone)) return res.status(400).json({ error: 'Invalid Saudi mobile' });

  try {
    const admin = createClient(SUPABASE_URL, SRK, { auth: { persistSession: false } });
    if (action === 'send') {
      if (tooManySends(ip)) return res.status(429).json({ error: 'Too many attempts, wait a minute' });
      const codeGen = String(Math.floor(100000 + Math.random() * 900000));
      const hash = hashCode(phone, codeGen);
      const expires = new Date(Date.now() + OTP_TTL_MS).toISOString();
      const { error: upsertErr } = await admin.from('customer_otps')
        .upsert({ phone, code_hash: hash, expires_at: expires, attempts: 0, created_at: new Date().toISOString() });
      // Without this check, a write failure (e.g. a missing GRANT on this
      // table) still returns 200 OK here while 'verify' then always fails
      // with "No code issued" right after - this is exactly that bug.
      if (upsertErr) { console.error('customer_otps upsert failed:', upsertErr.message); return res.status(500).json({ error: 'Could not send code. Please try again.' }); }
      if (isDry('SMS')) {
        // The code itself is logged (not masked) — without it there's no way
        // to complete a test login locally.
        logDry('SMS', { to: phone, code: codeGen });
        res.setHeader('x-dry-run', '1');
      } else {
        await sendSms(phone, `SA'DA H₂O: Your login code is ${codeGen}. Expires in 2 minutes.`);
      }
      return res.status(200).json({ ok: true });
    }

    if (action === 'verify') {
      if (!code || !/^\d{6}$/.test(String(code))) return res.status(400).json({ error: 'Code must be 6 digits' });
      // Atomic: migrations/v136_atomic_otp_consume.sql does the whole
      // read-check-write cycle (lockout check, attempt increment, single-use
      // consumption) inside one SELECT ... FOR UPDATE-guarded function call,
      // so concurrent verify requests for the same phone can't race past the
      // attempt limit or double-consume the same code.
      const { data: outcome, error: rpcErr } = await admin.rpc('consume_customer_otp', {
        p_phone: phone, p_code_hash: hashCode(phone, String(code)), p_max_attempts: MAX_ATTEMPTS
      });
      if (rpcErr) throw rpcErr;
      if (outcome === 'not_found') return res.status(400).json({ error: 'No code issued — send again' });
      if (outcome === 'expired') return res.status(400).json({ error: 'Code expired — send again' });
      if (outcome === 'too_many') return res.status(429).json({ error: 'Too many attempts — send again' });
      if (outcome === 'wrong') return res.status(400).json({ error: 'Wrong code' });
      // Success: upsert customer + issue session token
      const { data: existing } = await admin.from('customers').select('*').eq('phone', phone).maybeSingle();
      let customer;
      if (existing) customer = existing;
      else {
        const { data: created, error } = await admin.from('customers').insert({ phone, name: '', updated_at: new Date().toISOString() }).select('*').single();
        if (error) throw error;
        customer = created;
      }
      const token = issueToken(phone);
      return res.status(200).json({ token, customer });
    }

    return res.status(400).json({ error: 'Unknown action' });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
};

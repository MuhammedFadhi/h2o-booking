// Cloudflare Workers entry point. Bridges Workers' fetch(request, env, ctx) model
// to the existing api/*.js handlers, which are written in Vercel's
// `async function handler(req, res)` style. The handlers themselves are
// untouched (aside from the relay calls switching from Node's https module to
// fetch — Workers cannot bypass TLS validation the way Vercel's Node runtime
// could, so the relay now needs a real certificate).
//
// The handler modules read secrets via `process.env.X` at their own top-level
// scope (once, when first required). If they were required at the top of this
// file, that would run before any request's `env` bindings are in scope, so
// every secret would be captured as undefined. Loading them lazily on first
// use inside fetch() — after env has been bridged onto process.env — avoids
// that. require() calls stay as literal strings so esbuild can still bundle
// them even though they're inside functions.
const ROUTE_LOADERS = {
  '/api/otp': () => require('../api/otp.js'),
  '/api/customer-self': () => require('../api/customer-self.js'),
  '/api/send-sms': () => require('../api/send-sms.js'),
  '/api/notify-report': () => require('../api/notify-report.js'),
  '/api/notify-installers': () => require('../api/notify-installers.js'),
  '/api/auth-sms-hook': () => require('../api/auth-sms-hook.js'),
  '/api/admin/bookings': () => require('../api/admin/bookings.js'),
  '/api/admin/slots': () => require('../api/admin/slots.js'),
  '/api/admin/installers': () => require('../api/admin/installers.js'),
  '/api/admin/user-ops': () => require('../api/admin/user-ops.js'),
  '/api/admin/zatca-report': () => require('../api/admin/zatca-report.js'),
  '/api/admin/zatca-status': () => require('../api/admin/zatca-status.js'),
  '/api/admin/zatca-onboard': () => require('../api/admin/zatca-onboard.js'),
  '/api/admin/whatsapp': () => require('../api/admin/whatsapp.js'),
  '/api/admin/insights': () => require('../api/admin/insights.js'),
  '/api/sales/ops': () => require('../api/sales/ops.js'),
  '/api/sales/whatsapp': () => require('../api/sales/whatsapp.js'),
  '/api/sales/analytics': () => require('../api/sales/analytics.js'),
  '/api/webhooks/crm': () => require('../api/webhooks/crm.js'),
  '/api/webhooks/whatsapp': () => require('../api/webhooks/whatsapp.js'),
  '/api/public/bookings': () => require('../api/public/bookings.js'),
  '/api/public/warranties': () => require('../api/public/warranties.js'),
  '/api/public/leads': () => require('../api/public/leads.js'),
  '/api/public/customers': () => require('../api/public/customers.js')
};

// auth-sms-hook and both webhooks verify an HMAC over the exact raw bytes
// the sender sent, so none of them must be JSON-parsed — matches their own
// `config.api.bodyParser = false` intent.
const RAW_BODY_ROUTES = new Set(['/api/auth-sms-hook', '/api/webhooks/crm', '/api/webhooks/whatsapp']);

// Local-only: local-backend/ (Node auth+storage on 9100, PostgREST on 3100)
// stands in for Supabase so the browser only ever talks to one origin
// (127.0.0.1:8787), matching production's single-origin shape. Only active
// when LOCAL_DEV=1 AND the request host is 127.0.0.1/localhost, so this can
// never fire against deployed traffic even if LOCAL_DEV were mistakenly set.
const LOCAL_BACKEND_URL = 'http://127.0.0.1:9100';
const LOCAL_POSTGREST_URL = 'http://127.0.0.1:3100';

function isLocalDevRequest(env, url) {
  return env.LOCAL_DEV === '1' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost');
}

// The customer portal (book.html/portal.html) has no Supabase Auth session —
// every one of its REST calls hits PostgREST as the bare `anon` role, which
// RLS can't further scope by "which customer" because the OTP identity
// lives entirely outside Postgres (api/otp.js's own HMAC-signed token, see
// there for issueToken). bookings_anon_read/_update are therefore
// necessarily `USING (true)` at the SQL level (no column to scope by without
// the token) — the matching JS-side `.eq('customer_phone', ...)` filter the
// portal pages send is just a courtesy; a direct REST call can omit or lie
// about it. This function is what actually enforces "a customer can only
// read/update their OWN booking": it verifies the token server-side (same
// secret+scheme as api/otp.js) and forces the real customer_phone onto the
// request before it ever reaches PostgREST, so the filter can't be spoofed
// or dropped. Scoped to exactly `/rest/v1/bookings` so it never touches any
// other table, and only to anon callers — an authenticated admin/installer
// JWT (role != anon) is untouched, same as before.
function decodeJwtRole(authHeader) {
  if (!authHeader) return null;
  const m = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  const token = m ? m[1] : authHeader.trim();
  const parts = token.split('.');
  if (parts.length < 2) return null;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const json = atob(b64 + '==='.slice((b64.length + 3) % 4));
    return (JSON.parse(json) || {}).role || null;
  } catch (e) { return null; }
}

function base64UrlToBytes(b64url) {
  const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '==='.slice((b64.length + 3) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// Verifies a token from api/otp.js's issueToken(phone) — same HMAC-SHA256
// scheme and same secret (CUSTOMER_TOKEN_SECRET). No fallback default: a
// shared hardcoded secret would let anyone forge a verified-customer token
// in any deployment that forgot to set its own. If the secret is missing,
// every token fails verification (fails closed, same as api/otp.js).
async function verifyCustomerToken(token) {
  if (!token || typeof token !== 'string') return null;
  if (!process.env.CUSTOMER_TOKEN_SECRET) return null;
  const dot = token.lastIndexOf('.');
  if (dot < 1) return null;
  const payloadB64 = token.slice(0, dot);
  const sigB64 = token.slice(dot + 1);
  const secret = process.env.CUSTOMER_TOKEN_SECRET;
  try {
    const key = await crypto.subtle.importKey(
      'raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']
    );
    const sigBytes = base64UrlToBytes(sigB64);
    const ok = await crypto.subtle.verify('HMAC', key, sigBytes, new TextEncoder().encode(payloadB64));
    if (!ok) return null;
    const payload = JSON.parse(new TextDecoder().decode(base64UrlToBytes(payloadB64)));
    if (!payload || typeof payload.phone !== 'string' || typeof payload.exp !== 'number') return null;
    if (Math.floor(Date.now() / 1000) >= payload.exp) return null;
    return payload.phone;
  } catch (e) { return null; }
}

// Methods that can read or mutate a specific row and so must be pinned to
// the verified phone. HEAD (used for exists/count checks across ALL
// customers, e.g. "is this slot already booked by anyone") and DELETE
// (no anon delete policy exists at all) are deliberately left alone.
const CUSTOMER_SCOPED_METHODS = new Set(['GET', 'PATCH', 'POST']);

// migrations/v135_tighten_customer_rls.sql removed every anon SELECT/UPDATE
// policy on bookings (api/customer-self.js is the production-side reason
// why) — forwarding this request under the caller's own anon role, like
// before that migration, would now just get rejected by RLS outright, even
// for the caller's own row. Forward under the service role instead (same
// bypass-RLS-but-enforce-in-code approach api/customer-self.js uses), with
// the verified phone already forced onto the request below.
async function guardAnonBookingsRequest(request, url, env) {
  const phone = await verifyCustomerToken(request.headers.get('x-customer-token'));
  if (!phone) {
    return new Response(JSON.stringify({ message: 'Missing or invalid customer session' }), {
      status: 403, headers: { 'Content-Type': 'application/json' }
    });
  }
  const serviceKey = env && env.SUPABASE_SERVICE_ROLE_KEY;
  if (!serviceKey) {
    return new Response(JSON.stringify({ message: 'Server not configured (SUPABASE_SERVICE_ROLE_KEY missing)' }), {
      status: 500, headers: { 'Content-Type': 'application/json' }
    });
  }
  const headers = new Headers(request.headers);
  headers.delete('host');
  headers.delete('x-customer-token');
  headers.set('apikey', serviceKey);
  headers.set('authorization', 'Bearer ' + serviceKey);

  if (request.method === 'POST') {
    const bodyText = await request.text();
    let bodyObj;
    try { bodyObj = JSON.parse(bodyText); } catch (e) { bodyObj = null; }
    const pin = (row) => { if (row && typeof row === 'object') row.customer_phone = phone; };
    if (Array.isArray(bodyObj)) bodyObj.forEach(pin); else pin(bodyObj);
    const target = LOCAL_POSTGREST_URL + url.pathname.slice('/rest/v1'.length) + url.search;
    return fetch(target, { method: 'POST', headers, body: JSON.stringify(bodyObj) });
  }

  // GET/PATCH: force customer_phone=eq.<verified phone>, discarding whatever
  // (if anything) the caller itself asked for — this is the actual fix, not
  // just a default: a caller asking for a DIFFERENT customer_phone, or a
  // different booking id entirely, still only ever gets back/affects rows
  // that are this phone's.
  const forcedUrl = new URL(url.toString());
  forcedUrl.searchParams.delete('customer_phone');
  forcedUrl.searchParams.append('customer_phone', 'eq.' + phone);
  const target = LOCAL_POSTGREST_URL + forcedUrl.pathname.slice('/rest/v1'.length) + forcedUrl.search;
  return fetch(target, {
    method: request.method,
    headers,
    body: request.method === 'GET' ? undefined : await request.arrayBuffer()
  });
}

async function proxyLocalSupabase(request, url, env) {
  if (url.pathname.startsWith('/auth/v1/') || url.pathname.startsWith('/storage/v1/')) {
    const target = LOCAL_BACKEND_URL + url.pathname + url.search;
    const headers = new Headers(request.headers);
    headers.delete('host');
    return fetch(target, {
      method: request.method,
      headers,
      body: ['GET', 'HEAD'].includes(request.method) ? undefined : await request.arrayBuffer()
    });
  }

  if (url.pathname === '/rest/v1/bookings') {
    const role = decodeJwtRole(request.headers.get('authorization'));
    if ((!role || role === 'anon') && CUSTOMER_SCOPED_METHODS.has(request.method)) {
      return guardAnonBookingsRequest(request, url, env);
    }
  }

  if (url.pathname.startsWith('/rest/v1/')) {
    const target = LOCAL_POSTGREST_URL + url.pathname.slice('/rest/v1'.length) + url.search;
    const headers = new Headers(request.headers);
    headers.delete('host');
    return fetch(target, {
      method: request.method,
      headers,
      body: ['GET', 'HEAD'].includes(request.method) ? undefined : await request.arrayBuffer()
    });
  }

  return null;
}

// Routes that accept a multipart/form-data upload (a media attachment) and
// need the parsed FormData itself, not text/JSON — see RAW_BODY_ROUTES
// above for why text() can't come first for these either.
const MULTIPART_ROUTES = new Set(['/api/admin/whatsapp']);

function createRes() {
  const state = { statusCode: 200, headers: {}, body: undefined };
  const res = {
    setHeader(name, value) { state.headers[name] = value; return res; },
    status(code) { state.statusCode = code; return res; },
    json(obj) {
      state.body = JSON.stringify(obj);
      if (!state.headers['Content-Type']) state.headers['Content-Type'] = 'application/json';
      return res;
    },
    end(data) { if (data !== undefined) state.body = data; return res; }
  };
  return { res, state };
}

async function runHandler(handler, request, url) {
  const headers = {};
  for (const [k, v] of request.headers) headers[k.toLowerCase()] = v;
  const query = Object.fromEntries(url.searchParams);

  let body;
  const ct = headers['content-type'] || '';
  if (RAW_BODY_ROUTES.has(url.pathname)) {
    body = await request.text();
  } else if (MULTIPART_ROUTES.has(url.pathname) && ct.includes('multipart/form-data')) {
    // request.formData() reads the body directly off the stream — must not
    // go through request.text() first (that would UTF-8-decode the raw
    // bytes and corrupt any binary file content before we ever see it).
    body = await request.formData();
  } else if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
    const text = await request.text();
    if (text && ct.includes('application/json')) {
      try { body = JSON.parse(text); } catch { body = text; }
    } else if (text) {
      body = text;
    }
  }

  // Cloudflare always sets cf-connecting-ip on requests it proxies to the Worker —
  // that's the real client IP. Node's req.socket.remoteAddress doesn't exist here
  // (no raw TCP socket in Workers), so stub it for handlers that fall back to it.
  const clientIp = headers['cf-connecting-ip'] || '';
  if (!headers['x-forwarded-for'] && clientIp) headers['x-forwarded-for'] = clientIp;
  const req = { method: request.method, headers, query, body, socket: { remoteAddress: clientIp } };
  const { res, state } = createRes();
  await handler(req, res);
  return new Response(state.body, { status: state.statusCode, headers: state.headers });
}

export default {
  async fetch(request, env, ctx) {
    // Belt-and-braces: mirror bindings onto process.env explicitly, in case
    // Cloudflare's own nodejs_compat_populate_process_env doesn't cover a
    // module that's about to be required for the first time right below.
    for (const k in env) {
      if (typeof env[k] === 'string') process.env[k] = env[k];
    }

    const url = new URL(request.url);

    // Local-only guard: LOCAL_DEV is never set in the deployed production
    // Worker, so this can't affect real traffic. It exists purely so a
    // mistaken .dev.vars pointing at the production Supabase project fails
    // loudly instead of letting `wrangler dev` quietly read/write real data.
    if (env.LOCAL_DEV && url.pathname.startsWith('/api') &&
        typeof env.SUPABASE_URL === 'string' && env.SUPABASE_URL.includes('ykgtrloptgazeqjgxney')) {
      return new Response(JSON.stringify({ error: 'Local dev is pointed at PRODUCTION — refusing' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    if (isLocalDevRequest(env, url)) {
      const proxied = await proxyLocalSupabase(request, url, env);
      if (proxied) return proxied;
    }

    const loadHandler = ROUTE_LOADERS[url.pathname];
    if (loadHandler) {
      try {
        return await runHandler(loadHandler(), request, url);
      } catch (err) {
        console.error('worker error on', url.pathname, err);
        return new Response(JSON.stringify({ error: err.message || 'Server error' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' }
        });
      }
    }
    return env.ASSETS.fetch(request);
  }
};

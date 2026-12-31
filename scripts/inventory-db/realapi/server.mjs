// Isolated H2O-compatible web + proxy server for REAL-API tests. Replaces `wrangler dev` (not used).
//   * serves the repository files (the worktree) as static pages
//   * /rest/v1/*   -> PostgREST (127.0.0.1)         (same shape as worker/index.js proxyLocalSupabase)
//   * /auth/v1/*, /storage/v1/*  -> local auth+storage stand-in (127.0.0.1)
//   * /api/customer-self (and the other api/*.js handlers that are listed) -> the real handler files, adapted from Vercel style
// Binds 127.0.0.1 ONLY. Refuses to start unless every upstream URL is a loopback address.
// The pages hard-code http://127.0.0.1:8787 (the shared local port); a test browser must rewrite that origin to this server
// (Playwright route) — nothing here listens on 8787.
// Configuration comes from the environment (set by start-realapi.ps1); no secret is stored in this file.
import http from 'node:http';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { URL } from 'node:url';

const E = process.env;
const need = k => { if (!E[k]) { console.error('missing env ' + k); process.exit(2); } return E[k]; };
const PORT = Number(need('RA_PORT'));
const ROOT = need('RA_ROOT');
const PGRST = need('RA_POSTGREST');   // e.g. http://127.0.0.1:13100
const AUTHSRV = need('RA_AUTH');      // e.g. http://127.0.0.1:19100
const ANON_TOKEN = need('RA_ANON_TOKEN'), SERVICE_TOKEN = need('RA_SERVICE_TOKEN');
const HARDCODED_ANON = need('RA_PAGE_ANON_KEY');   // the anon key the pages ship for 127.0.0.1 (signed with another secret)
const loop = u => /^http:\/\/127\.0\.0\.1:\d+$/.test(u);
if (![PGRST, AUTHSRV].every(loop) || PORT === 8787 || PORT === 5432 || PORT === 54329) { console.error('refusing: non-loopback upstream or forbidden port'); process.exit(2); }

const require = createRequire(import.meta.url);
// api handlers read their secrets from process.env at require time
process.env.SUPABASE_URL = `http://127.0.0.1:${PORT}`;           // supabase-js inside the handlers talks back to this server's /rest/v1
process.env.SUPABASE_SERVICE_ROLE_KEY = SERVICE_TOKEN;
// No SMS, WhatsApp or LLM request can leave this process: every provider call is switched to the repository's own dry-run mode.
process.env.SMS_DRY_RUN = '1'; process.env.WHATSAPP_DRY_RUN = '1'; process.env.LLM_DRY_RUN = '1';
// OTP codes are hashed with a key derived from the isolated customer-token secret; the test script derives the same key to read the code back.
process.env.OTP_HASH_SECRET = createHash('sha256').update('otp|' + (process.env.CUSTOMER_TOKEN_SECRET || '')).digest('hex');
const HANDLERS = { '/api/customer-self': 'api/customer-self.js', '/api/otp': 'api/otp.js', '/api/send-sms': 'api/send-sms.js', '/api/notify-installers': 'api/notify-installers.js', '/api/notify-report': 'api/notify-report.js' };
// admin / sales handlers used by the existing H2O regression scripts (an explicit allow-list: zatca-onboard and the webhooks are NOT served here)
for (const n of ['bookings', 'insights', 'installers', 'slots', 'user-ops', 'zatca-status', 'zatca-report', 'whatsapp']) HANDLERS['/api/admin/' + n] = 'api/admin/' + n + '.js';
HANDLERS['/api/sales/ops'] = 'api/sales/ops.js';
for (const k of Object.keys(HANDLERS)) if (!fs.existsSync(path.join(ROOT, HANDLERS[k]))) delete HANDLERS[k];
const loaded = {};
const handler = p => loaded[p] || (loaded[p] = require(path.join(ROOT, HANDLERS[p])));

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.mjs': 'application/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };
const readBody = req => new Promise((res, rej) => { const c = []; req.on('data', d => c.push(d)); req.on('end', () => res(Buffer.concat(c))); req.on('error', rej); });

async function proxy(req, res, base, pathname, search, body) {
  const headers = { ...req.headers }; for (const h of ['host', 'content-length', 'expect', 'connection', 'keep-alive', 'upgrade', 'transfer-encoding', 'te']) delete headers[h];
  // pages ship an anon key signed with the secret of the shared local stack; swap it for the isolated one
  const auth = headers.authorization || '';
  if (auth === 'Bearer ' + HARDCODED_ANON) headers.authorization = 'Bearer ' + ANON_TOKEN;
  if (headers.apikey === HARDCODED_ANON) headers.apikey = ANON_TOKEN;
  const r = await fetch(base + pathname + search, { method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : body });
  const out = {}; r.headers.forEach((v, k) => { if (!['content-encoding', 'transfer-encoding', 'content-length', 'connection'].includes(k)) out[k] = v; });
  res.writeHead(r.status, out); res.end(Buffer.from(await r.arrayBuffer()));
}

http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
    const p = url.pathname;
    if (req.method === 'OPTIONS' && (p.startsWith('/rest/') || p.startsWith('/auth/') || p.startsWith('/storage/'))) {
      res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' }); return res.end();
    }
    if (p.startsWith('/rest/v1/')) return await proxy(req, res, PGRST, p.slice('/rest/v1'.length), url.search, await readBody(req));
    if (p.startsWith('/auth/v1/') || p.startsWith('/storage/v1/')) return await proxy(req, res, AUTHSRV, p, url.search, await readBody(req));
    if (HANDLERS[p]) {
      const raw = await readBody(req); let body; const t = raw.toString('utf8');
      try { body = t ? JSON.parse(t) : undefined; } catch { body = t; }
      const headers = {}; for (const [k, v] of Object.entries(req.headers)) headers[k.toLowerCase()] = v;
      const state = { code: 200, headers: {}, body: undefined };
      const r = { method: req.method, headers, body, query: Object.fromEntries(url.searchParams), socket: { remoteAddress: '127.0.0.1' } };
      const s = { setHeader(k, v) { state.headers[k] = v; return s; }, status(c) { state.code = c; return s; },
        json(o) { state.body = JSON.stringify(o); state.headers['Content-Type'] = state.headers['Content-Type'] || 'application/json'; return s; },
        end(d) { if (d !== undefined) state.body = d; return s; } };
      await handler(p)(r, s);
      res.writeHead(state.code, state.headers); return res.end(state.body);
    }
    if (p.startsWith('/api/')) { res.writeHead(404, { 'content-type': 'application/json' }); return res.end('{"error":"not available in the isolated test server"}'); }
    // static files, confined to the worktree
    let rel = decodeURIComponent(p); if (rel.endsWith('/')) rel += 'index.html';
    const full = path.normalize(path.join(ROOT, rel));
    if (!full.startsWith(path.normalize(ROOT)) || /[\\/](\.git|node_modules|local-backend)[\\/]/.test(full)) { res.writeHead(403); return res.end('forbidden'); }
    let f = full; if (!fs.existsSync(f) && fs.existsSync(f + '.html')) f += '.html';
    if (!fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'content-type': MIME[path.extname(f).toLowerCase()] || 'application/octet-stream' }); fs.createReadStream(f).pipe(res);
  } catch (e) { console.error('server error', e && e.message); res.writeHead(500); res.end('error'); }
}).listen(PORT, '127.0.0.1', () => console.log(`isolated H2O test server on 127.0.0.1:${PORT}`));

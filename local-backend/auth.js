const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('./jwt');
const { withRole } = require('./db');

const JWT_SECRET = process.env.H2O_JWT_SECRET;
const ACCESS_TOKEN_TTL = 3600; // 1h, matches GoTrue's own default
const BCRYPT_COST = 12;

// In-memory sign-in rate limit: 5 FAILED attempts / 5 min per email+ip.
// Only a failure counts — a correct password always gets in regardless of
// how many wrong guesses came before it (clearAttempts), so this can't
// lock out the legitimate owner of an account, only someone (or some
// local test script) that keeps guessing wrong. Does not survive a
// process restart - acceptable for local dev only.
const attempts = new Map();
function rateLimited(key) {
  const now = Date.now();
  const rec = attempts.get(key);
  if (!rec) return false;
  const recent = rec.filter((t) => now - t < 5 * 60 * 1000);
  attempts.set(key, recent);
  return recent.length >= 5;
}
function recordAttempt(key) {
  const rec = attempts.get(key) || [];
  rec.push(Date.now());
  attempts.set(key, rec);
}
function clearAttempts(key) {
  attempts.delete(key);
}

function genericError(res, status, errorCode, msg) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ code: status, error_code: errorCode, msg }));
}

function hashToken(raw) {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

function toAuthUser(row) {
  return {
    id: row.id,
    aud: 'authenticated',
    role: row.role,
    email: row.email,
    email_confirmed_at: row.email_confirmed_at,
    phone: '',
    confirmed_at: row.email_confirmed_at,
    last_sign_in_at: new Date().toISOString(),
    app_metadata: {},
    user_metadata: {},
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

function issueSession(user) {
  const iat = Math.floor(Date.now() / 1000);
  const exp = iat + ACCESS_TOKEN_TTL;
  const access_token = jwt.sign(
    { sub: user.id, role: user.role, email: user.email, aud: 'authenticated', iss: 'h2o-local-pg', iat, exp },
    JWT_SECRET
  );
  return { access_token, exp };
}

async function createRefreshToken(client, userId) {
  const raw = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashToken(raw);
  const expires = new Date(Date.now() + 30 * 24 * 3600 * 1000); // 30 days
  await client.query(
    'INSERT INTO auth.refresh_tokens (token, user_id, expires_at) VALUES ($1, $2, $3)',
    [tokenHash, userId, expires]
  );
  return raw;
}

async function signInWithPassword(req, res, body) {
  const email = (body.email || '').trim().toLowerCase();
  const password = body.password || '';
  const ip = req.socket?.remoteAddress || 'unknown';
  const key = `${email}|${ip}`;

  if (rateLimited(key)) {
    return genericError(res, 429, 'over_request_rate_limit', 'Too many requests');
  }

  const fail = () => { recordAttempt(key); return genericError(res, 400, 'invalid_credentials', 'Invalid login credentials'); };

  if (!email || !password) {
    return fail();
  }

  const row = await withRole('service_role', (client) =>
    client.query('SELECT * FROM auth.users WHERE email = $1', [email]).then((r) => r.rows[0])
  );

  if (!row || !row.encrypted_password) {
    return fail();
  }
  if (row.deleted_at) {
    return fail();
  }
  if (row.banned_until && new Date(row.banned_until) > new Date()) {
    return fail();
  }
  if (!row.email_confirmed_at) {
    return fail();
  }

  const ok = await bcrypt.compare(password, row.encrypted_password);
  if (!ok) {
    return fail();
  }

  clearAttempts(key);
  const { access_token, exp } = issueSession(row);
  const refresh_token = await withRole('service_role', (client) => createRefreshToken(client, row.id));

  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    access_token,
    token_type: 'bearer',
    expires_in: ACCESS_TOKEN_TTL,
    expires_at: exp,
    refresh_token,
    user: toAuthUser(row)
  }));
}

async function refreshToken(req, res, body) {
  const raw = body.refresh_token;
  if (!raw) return genericError(res, 400, 'invalid_grant', 'Invalid Refresh Token');
  const tokenHash = hashToken(raw);

  const result = await withRole('service_role', async (client) => {
    const r = await client.query(
      `SELECT rt.*, u.* FROM auth.refresh_tokens rt
       JOIN auth.users u ON u.id = rt.user_id
       WHERE rt.token = $1`,
      [tokenHash]
    );
    const tok = r.rows[0];
    if (!tok || tok.revoked_at || new Date(tok.expires_at) < new Date()) return null;
    await client.query('UPDATE auth.refresh_tokens SET revoked_at = now() WHERE token = $1', [tokenHash]);
    const newRaw = await createRefreshToken(client, tok.user_id);
    return { user: tok, newRaw };
  });

  if (!result) return genericError(res, 400, 'invalid_grant', 'Invalid Refresh Token');

  const { access_token, exp } = issueSession(result.user);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    access_token,
    token_type: 'bearer',
    expires_in: ACCESS_TOKEN_TTL,
    expires_at: exp,
    refresh_token: result.newRaw,
    user: toAuthUser(result.user)
  }));
}

async function handleToken(req, res, url, body) {
  const grantType = url.searchParams.get('grant_type');
  if (grantType === 'password') return signInWithPassword(req, res, body);
  if (grantType === 'refresh_token') return refreshToken(req, res, body);
  return genericError(res, 400, 'unsupported_grant_type', 'Unsupported grant type');
}

async function handleLogout(req, res) {
  const authz = req.headers['authorization'] || '';
  const token = authz.replace(/^Bearer\s+/i, '');
  const payload = jwt.verify(token, JWT_SECRET);
  if (payload?.sub) {
    await withRole('service_role', (client) =>
      client.query('UPDATE auth.refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [payload.sub])
    );
  }
  res.writeHead(204);
  res.end();
}

async function handleGetUser(req, res) {
  const authz = req.headers['authorization'] || '';
  const token = authz.replace(/^Bearer\s+/i, '');
  const payload = jwt.verify(token, JWT_SECRET);
  if (!payload?.sub) return genericError(res, 401, 'not_authenticated', 'Invalid JWT');
  const row = await withRole('service_role', (client) =>
    client.query('SELECT * FROM auth.users WHERE id = $1', [payload.sub]).then((r) => r.rows[0])
  );
  if (!row) return genericError(res, 401, 'not_authenticated', 'User not found');
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(toAuthUser(row)));
}

function requireServiceRole(req) {
  const authz = req.headers['authorization'] || '';
  const token = authz.replace(/^Bearer\s+/i, '');
  const payload = jwt.verify(token, JWT_SECRET);
  return payload?.role === 'service_role';
}

async function handleAdminCreateUser(req, res, body) {
  if (!requireServiceRole(req)) return genericError(res, 401, 'not_admin', 'User not allowed');
  const email = (body.email || '').trim().toLowerCase();
  const password = body.password || '';
  if (!email || !password) return genericError(res, 400, 'validation_failed', 'Email and password required');
  const hash = await bcrypt.hash(password, BCRYPT_COST);
  try {
    const row = await withRole('service_role', (client) =>
      client.query(
        `INSERT INTO auth.users (email, encrypted_password, email_confirmed_at, role)
         VALUES ($1, $2, CASE WHEN $3 THEN now() ELSE NULL END, 'authenticated')
         RETURNING *`,
        [email, hash, body.email_confirm !== false]
      ).then((r) => r.rows[0])
    );
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(toAuthUser(row)));
  } catch (err) {
    if (err.code === '23505') return genericError(res, 422, 'email_exists', 'User already registered');
    throw err;
  }
}

async function handleAdminUpdateUser(req, res, body, userId) {
  if (!requireServiceRole(req)) return genericError(res, 401, 'not_admin', 'User not allowed');
  const sets = [];
  const vals = [];
  let i = 1;
  if (body.password) {
    sets.push(`encrypted_password = $${i++}`);
    vals.push(await bcrypt.hash(body.password, BCRYPT_COST));
  }
  if (body.email) {
    sets.push(`email = $${i++}`);
    vals.push(body.email.trim().toLowerCase());
  }
  if (body.ban_duration === 'none') {
    sets.push(`banned_until = NULL`);
  } else if (body.ban_duration) {
    sets.push(`banned_until = now() + $${i++}::interval`);
    vals.push(body.ban_duration);
  }
  if (!sets.length) return genericError(res, 400, 'validation_failed', 'No fields to update');
  sets.push('updated_at = now()');
  vals.push(userId);
  const row = await withRole('service_role', (client) =>
    client.query(`UPDATE auth.users SET ${sets.join(', ')} WHERE id = $${i} RETURNING *`, vals)
      .then((r) => r.rows[0])
  );
  if (!row) return genericError(res, 404, 'user_not_found', 'User not found');
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(toAuthUser(row)));
}

async function handleAdminDeleteUser(req, res, userId) {
  if (!requireServiceRole(req)) return genericError(res, 401, 'not_admin', 'User not allowed');
  await withRole('service_role', (client) =>
    client.query('UPDATE auth.users SET deleted_at = now() WHERE id = $1', [userId])
  );
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({}));
}

module.exports = {
  handleToken,
  handleLogout,
  handleGetUser,
  handleAdminCreateUser,
  handleAdminUpdateUser,
  handleAdminDeleteUser,
  genericError
};

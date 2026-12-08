// One-off: generates H2O_PG_APP_PASSWORD, H2O_JWT_SECRET, H2O_ANON_KEY,
// H2O_SERVICE_ROLE_KEY and writes them into local-backend/.env in place.
// Never logs any value.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const envPath = path.join(__dirname, '..', '.env');
let env = fs.readFileSync(envPath, 'utf8');

function b64url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function signJwt(payload, secret) {
  const header = { alg: 'HS256', typ: 'JWT' };
  const h = b64url(Buffer.from(JSON.stringify(header)));
  const p = b64url(Buffer.from(JSON.stringify(payload)));
  const sig = b64url(crypto.createHmac('sha256', secret).update(`${h}.${p}`).digest());
  return `${h}.${p}.${sig}`;
}

const appPassword = crypto.randomBytes(24).toString('base64').replace(/[+/=]/g, '');
const jwtSecret = crypto.randomBytes(32).toString('hex');
const iat = Math.floor(Date.now() / 1000);
const exp = iat + 10 * 365 * 24 * 3600;
const anonKey = signJwt({ role: 'anon', iss: 'h2o-local-pg', iat, exp }, jwtSecret);
const serviceKey = signJwt({ role: 'service_role', iss: 'h2o-local-pg', iat, exp }, jwtSecret);

function setVar(src, key, value) {
  const re = new RegExp(`^${key}=.*$`, 'm');
  if (re.test(src)) return src.replace(re, `${key}=${value}`);
  return src.trimEnd() + `\n${key}=${value}\n`;
}

env = setVar(env, 'H2O_PG_APP_PASSWORD', appPassword);
env = setVar(env, 'H2O_JWT_SECRET', jwtSecret);
env = setVar(env, 'H2O_ANON_KEY', anonKey);
env = setVar(env, 'H2O_SERVICE_ROLE_KEY', serviceKey);

fs.writeFileSync(envPath, env);
console.log('secrets written to .env (values not printed)');

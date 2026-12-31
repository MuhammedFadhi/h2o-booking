// Emits SQL (to stdout) that creates the real-API test accounts in the ISOLATED database. Hashes only; the password is read
// from the secrets file outside the repo and is never printed. Idempotent (ON CONFLICT DO NOTHING).
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const bcrypt = require(process.env.BCRYPT_PATH);
const sec = JSON.parse(fs.readFileSync(process.env.RA_SECRETS, 'utf8').replace(/^\uFEFF/, ''));
const hash = bcrypt.hashSync(sec.testPw, 10);
const U = { master: 'a0000000-0000-0000-0000-00000000f001', mgr: 'a0000000-0000-0000-0000-00000000f002', mgr2: 'a0000000-0000-0000-0000-00000000f003',
  plain: 'a0000000-0000-0000-0000-00000000f004', master2: 'a0000000-0000-0000-0000-00000000f007', inst1: 'a0000000-0000-0000-0000-00000000f005', inst2: 'a0000000-0000-0000-0000-00000000f006' };
const em = k => `realapi-${k}@example.test`;
let sql = '';
for (const [k, id] of Object.entries(U)) sql += `INSERT INTO auth.users (id, email, encrypted_password, role, email_confirmed_at) VALUES ('${id}', '${em(k)}', '${hash}', 'authenticated', now()) ON CONFLICT DO NOTHING;\n`;
sql += `INSERT INTO public.owner_emails (email, name, user_id) VALUES ('${em('master')}', 'RealApi Master', '${U.master}') ON CONFLICT DO NOTHING;\n`;
sql += `INSERT INTO public.owner_emails (email, name, user_id) VALUES ('${em('master2')}', 'RealApi Master Two', '${U.master2}') ON CONFLICT DO NOTHING;\n`;
for (const k of ['mgr', 'mgr2', 'plain']) sql += `INSERT INTO public.admin_emails (email, name, user_id) VALUES ('${em(k)}', 'RealApi ${k}', '${U[k]}') ON CONFLICT DO NOTHING;\n`;
for (const k of ['inst1', 'inst2']) sql += `INSERT INTO public.installers (id, name, email, is_active) VALUES ('${U[k]}', 'RealApi ${k}', '${em(k)}', true) ON CONFLICT DO NOTHING;\n`;
process.stdout.write(sql);

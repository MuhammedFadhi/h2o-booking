// One-off: creates the 6 LOCAL test accounts via the Node auth backend's
// own admin API (same path api/admin/installers.js uses), then inserts the
// matching role rows (owner_emails / admin_emails / sales_users / installers /
// staff). Local database only — it refuses any other host.
// Never logs the password.
require('../scripts/_loadenv')();
const http = require('http');
const { Pool } = require('pg');

if (!['127.0.0.1', 'localhost'].includes(process.env.H2O_PG_HOST)) {
  console.error('Test accounts are for the local database only.');
  process.exit(1);
}

const BACKEND = `http://127.0.0.1:${process.env.H2O_BACKEND_PORT}`;
const SERVICE_KEY = process.env.H2O_SERVICE_ROLE_KEY;
const PASSWORD = process.env.H2O_TEST_PASSWORD;

const pool = new Pool({
  host: process.env.H2O_PG_HOST,
  port: Number(process.env.H2O_PG_PORT),
  user: process.env.H2O_PG_APP_USER,
  password: process.env.H2O_PG_APP_PASSWORD,
  database: process.env.H2O_PG_DATABASE
});

function post(path, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(BACKEND + path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
        Authorization: `Bearer ${SERVICE_KEY}`
      }
    }, (res) => {
      let buf = '';
      res.on('data', (c) => (buf += c));
      res.on('end', () => resolve({ status: res.statusCode, body: buf ? JSON.parse(buf) : null }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

const ACCOUNTS = [
  'h2o.master.test@example.com',
  'h2o.admin.test@example.com',
  'h2o.limited.test@example.com',
  'h2o.installer.test@example.com',
  'h2o.sales.test@example.com',
  'h2o.staff.test@example.com'
];

async function main() {
  const ids = {};
  for (const email of ACCOUNTS) {
    const r = await post('/auth/v1/admin/users', { email, password: PASSWORD, email_confirm: true });
    if (r.status === 200) {
      ids[email] = r.body.id;
      console.log('created', email);
    } else if (r.status === 422) {
      console.log('already exists, looking up', email);
    } else {
      console.error('FAILED to create', email, r.status, r.body);
      process.exit(1);
    }
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE service_role');

    const missing = ACCOUNTS.filter((e) => !ids[e]);
    if (missing.length) {
      const r = await client.query('SELECT id, email FROM auth.users WHERE email = ANY($1)', [missing]);
      for (const row of r.rows) ids[row.email] = row.id;
    }

    await client.query(
      `INSERT INTO owner_emails (email, user_id) VALUES ($1, $2) ON CONFLICT (email) DO NOTHING`,
      ['h2o.master.test@example.com', ids['h2o.master.test@example.com']]
    );

    await client.query(
      `INSERT INTO admin_emails (email, user_id, permissions) VALUES ($1, $2, DEFAULT)
       ON CONFLICT (email) DO NOTHING`,
      ['h2o.admin.test@example.com', ids['h2o.admin.test@example.com']]
    );

    await client.query(
      `INSERT INTO admin_emails (email, user_id, permissions) VALUES ($1, $2, $3)
       ON CONFLICT (email) DO UPDATE SET permissions = EXCLUDED.permissions`,
      ['h2o.limited.test@example.com', ids['h2o.limited.test@example.com'], ['reports']]
    );

    await client.query(
      `INSERT INTO sales_users (id, name, email, phone) VALUES ($1, $2, $3, $4)
       ON CONFLICT (email) DO NOTHING`,
      [ids['h2o.sales.test@example.com'], 'H2O Sales Test', 'h2o.sales.test@example.com', '0500000099']
    );

    await client.query(
      `INSERT INTO installers (id, name, email, phone) VALUES ($1, $2, $3, $4)
       ON CONFLICT (email) DO NOTHING`,
      [ids['h2o.installer.test@example.com'], 'H2O Installer Test', 'h2o.installer.test@example.com', '0500000098']
    );

    // Default sections come from the table default (migration v137).
    await client.query(
      `INSERT INTO staff (user_id, name, email, phone, created_by) VALUES ($1, $2, $3, $4, 'local setup')
       ON CONFLICT (user_id) DO NOTHING`,
      [ids['h2o.staff.test@example.com'], 'H2O Staff Test', 'h2o.staff.test@example.com', '0500000097']
    );

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
    await pool.end();
  }
  console.log('all 6 test accounts + role rows created');
}

main().catch((e) => { console.error(e); process.exit(1); });

const { Pool } = require('pg');

const pool = new Pool({
  host: process.env.H2O_PG_HOST,
  port: Number(process.env.H2O_PG_PORT),
  user: process.env.H2O_PG_APP_USER,
  password: process.env.H2O_PG_APP_PASSWORD,
  database: process.env.H2O_PG_DATABASE,
  max: 10
});

// h2o_authenticator is LOGIN NOINHERIT (same pattern Supabase's own
// "authenticator" role uses) - it must SET ROLE explicitly to use the
// privileges granted to service_role/anon/authenticated.
async function withRole(role, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL ROLE ${role}`);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { pool, withRole };

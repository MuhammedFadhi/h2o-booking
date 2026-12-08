// Regenerates local-backend/postgrest.conf from .env. Never logs secret values.
const fs = require('fs');
const path = require('path');
require('./_loadenv')();

const e = process.env;
const conf = `db-uri = "postgres://${e.H2O_PG_APP_USER}:${e.H2O_PG_APP_PASSWORD}@${e.H2O_PG_HOST}:${e.H2O_PG_PORT}/${e.H2O_PG_DATABASE}"
db-schemas = "public"
db-anon-role = "anon"
db-pool = 10
jwt-secret = "${e.H2O_JWT_SECRET}"
server-host = "127.0.0.1"
server-port = ${e.H2O_POSTGREST_PORT}
log-level = "error"
`;

fs.writeFileSync(path.join(__dirname, '..', 'postgrest.conf'), conf);
console.log('postgrest.conf written (values not printed)');

// Minimal .env loader (no dependency on dotenv). Exports a function that
// populates process.env from local-backend/.env.
const fs = require('fs');
const path = require('path');

module.exports = function loadEnv() {
  const envPath = path.join(__dirname, '..', '.env');
  const text = fs.readFileSync(envPath, 'utf8');
  for (const line of text.split('\n')) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m) process.env[m[1]] = m[2];
  }
};

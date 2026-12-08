const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const envPath = path.join(__dirname, '..', '.env');
let env = fs.readFileSync(envPath, 'utf8');
const pw = crypto.randomBytes(12).toString('base64').replace(/[+/=]/g, '');
env = env.replace(/^H2O_TEST_PASSWORD=.*$/m, `H2O_TEST_PASSWORD=${pw}`);
fs.writeFileSync(envPath, env);
console.log('test password written to .env (not printed)');

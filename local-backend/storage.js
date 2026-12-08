const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const jwt = require('./jwt');
const { withRole } = require('./db');

const STORAGE_ROOT = path.join(__dirname, 'storage');
const JWT_SECRET = process.env.H2O_JWT_SECRET;

function safeJoin(bucket, objectPath) {
  const full = path.join(STORAGE_ROOT, bucket, objectPath);
  if (!full.startsWith(path.join(STORAGE_ROOT, bucket))) throw new Error('invalid path');
  return full;
}

async function handleUpload(req, res, bucket, objectPath, bodyBuffer) {
  const authz = req.headers['authorization'] || '';
  const token = authz.replace(/^Bearer\s+/i, '');
  const payload = jwt.verify(token, JWT_SECRET);
  if (!payload) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ statusCode: '401', error: 'Unauthorized', message: 'Invalid JWT' }));
  }

  const dest = safeJoin(bucket, objectPath);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const upsert = req.headers['x-upsert'] === 'true';
  if (!upsert && fs.existsSync(dest)) {
    res.writeHead(409, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ statusCode: '409', error: 'Duplicate', message: 'The resource already exists' }));
  }
  fs.writeFileSync(dest, bodyBuffer);

  await withRole('service_role', (client) =>
    client.query(
      `INSERT INTO storage.buckets (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING`,
      [bucket]
    ).then(() =>
      client.query(
        `INSERT INTO storage.objects (bucket_id, name, owner, metadata)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT DO NOTHING`,
        [bucket, objectPath, payload.sub || null, JSON.stringify({ size: bodyBuffer.length })]
      )
    )
  );

  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ Key: `${bucket}/${objectPath}`, Id: crypto.randomUUID() }));
}

function handlePublicGet(req, res, bucket, objectPath) {
  const src = safeJoin(bucket, objectPath);
  if (!fs.existsSync(src)) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ statusCode: '404', error: 'NotFound', message: 'Object not found' }));
  }
  const data = fs.readFileSync(src);
  res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
  res.end(data);
}

module.exports = { handleUpload, handlePublicGet };

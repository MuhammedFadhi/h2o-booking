require('./scripts/_loadenv')();
const http = require('http');
const { URL } = require('url');
const auth = require('./auth');
const storage = require('./storage');

const PORT = Number(process.env.H2O_BACKEND_PORT || 9100);

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function router(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;

  try {
    // /auth/v1/*
    if (p === '/auth/v1/token' && req.method === 'POST') {
      const buf = await readBody(req);
      const body = buf.length ? JSON.parse(buf.toString('utf8')) : {};
      return auth.handleToken(req, res, url, body);
    }
    if (p === '/auth/v1/logout' && req.method === 'POST') {
      await readBody(req);
      return auth.handleLogout(req, res);
    }
    if (p === '/auth/v1/user' && req.method === 'GET') {
      return auth.handleGetUser(req, res);
    }
    if (p === '/auth/v1/admin/users' && req.method === 'POST') {
      const buf = await readBody(req);
      const body = buf.length ? JSON.parse(buf.toString('utf8')) : {};
      return auth.handleAdminCreateUser(req, res, body);
    }
    const adminUserMatch = p.match(/^\/auth\/v1\/admin\/users\/([0-9a-f-]+)$/i);
    if (adminUserMatch && req.method === 'PUT') {
      const buf = await readBody(req);
      const body = buf.length ? JSON.parse(buf.toString('utf8')) : {};
      return auth.handleAdminUpdateUser(req, res, body, adminUserMatch[1]);
    }
    if (adminUserMatch && req.method === 'DELETE') {
      return auth.handleAdminDeleteUser(req, res, adminUserMatch[1]);
    }

    // /storage/v1/*
    const publicMatch = p.match(/^\/storage\/v1\/object\/public\/([^/]+)\/(.+)$/);
    if (publicMatch && req.method === 'GET') {
      return storage.handlePublicGet(req, res, publicMatch[1], publicMatch[2]);
    }
    const uploadMatch = p.match(/^\/storage\/v1\/object\/([^/]+)\/(.+)$/);
    if (uploadMatch && (req.method === 'POST' || req.method === 'PUT')) {
      const buf = await readBody(req);
      return storage.handleUpload(req, res, uploadMatch[1], uploadMatch[2], buf);
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  } catch (err) {
    console.error('local-backend error on', p, err);
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Internal error' }));
  }
}

http.createServer(router).listen(PORT, '127.0.0.1', () => {
  console.log(`h2o local-backend (auth+storage) listening on 127.0.0.1:${PORT}`);
});

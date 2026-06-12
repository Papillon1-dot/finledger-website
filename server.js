// FinLedger waitlist server — serves the landing page and collects signups.
// Zero npm dependencies (uses Node's built-in SQLite, requires Node 22.5+).
//
// Run:        node server.js
// Env vars:   PORT         (default 4173)
//             DB_PATH      (default ./waitlist.db)
//             ADMIN_TOKEN  (required to export signups; no default)
//
// Endpoints:  POST /api/waitlist           {email, source?}  → join the list
//             GET  /api/waitlist/count                       → {count}
//             GET  /api/waitlist.csv                         → CSV export (Bearer ADMIN_TOKEN)

const http = require('http');
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT) || 4173;
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'waitlist.db');
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';

// ===== Storage =====
const db = new DatabaseSync(DB_PATH);
db.exec(`
  CREATE TABLE IF NOT EXISTS waitlist (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    email      TEXT NOT NULL UNIQUE COLLATE NOCASE,
    source     TEXT,
    ip         TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )
`);
const insertSignup = db.prepare('INSERT INTO waitlist (email, source, ip) VALUES (?, ?, ?)');
const countSignups = db.prepare('SELECT COUNT(*) AS n FROM waitlist');
const allSignups = db.prepare('SELECT email, source, ip, created_at FROM waitlist ORDER BY id');

// ===== Rate limiting (per IP, sliding hour window) =====
const RATE_LIMIT = 20;
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const windowStart = now - 60 * 60 * 1000;
  const list = (hits.get(ip) || []).filter((t) => t > windowStart);
  list.push(now);
  hits.set(ip, list);
  return list.length > RATE_LIMIT;
}
setInterval(() => {
  const windowStart = Date.now() - 60 * 60 * 1000;
  for (const [ip, list] of hits) {
    const live = list.filter((t) => t > windowStart);
    if (live.length === 0) hits.delete(ip);
    else hits.set(ip, live);
  }
}, 10 * 60 * 1000).unref();

// ===== Helpers =====
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  return (fwd ? String(fwd).split(',')[0].trim() : req.socket.remoteAddress) || 'unknown';
}

function readBody(req, limit = 10 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('payload too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// ===== Static files =====
const STATIC_ROOT = __dirname;
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain',
};

function serveStatic(req, res, urlPath) {
  const safePath = path.normalize(urlPath).replace(/^(\.\.[/\\])+/, '');
  let file = path.join(STATIC_ROOT, safePath === path.sep || safePath === '/' ? 'index.html' : safePath);
  if (!file.startsWith(STATIC_ROOT)) { res.writeHead(403); return res.end(); }
  // Never serve the database or this server's source
  const base = path.basename(file);
  if (base === 'waitlist.db' || base.startsWith('waitlist.db-') || base === 'server.js' || base === 'serve.js') {
    res.writeHead(404); return res.end('Not found');
  }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' });
    res.end(data);
  });
}

// ===== Server =====
http
  .createServer(async (req, res) => {
    const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);

    // --- POST /api/waitlist ---
    if (req.method === 'POST' && urlPath === '/api/waitlist') {
      const ip = clientIp(req);
      if (rateLimited(ip)) return json(res, 429, { ok: false, error: 'Too many requests. Try again later.' });

      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch {
        return json(res, 400, { ok: false, error: 'Invalid request body.' });
      }

      const email = String(body.email || '').trim().toLowerCase();
      if (!EMAIL_RE.test(email) || email.length > 254) {
        return json(res, 400, { ok: false, error: 'Please enter a valid email address.' });
      }

      try {
        insertSignup.run(email, String(body.source || '').slice(0, 100) || null, ip);
        console.log(`[waitlist] +${email} (${ip})`);
        return json(res, 201, { ok: true });
      } catch (err) {
        if (String(err.message).includes('UNIQUE')) {
          return json(res, 200, { ok: true, duplicate: true });
        }
        console.error('[waitlist] insert failed:', err.message);
        return json(res, 500, { ok: false, error: 'Something went wrong. Please try again.' });
      }
    }

    // --- GET /api/waitlist/count ---
    if (req.method === 'GET' && urlPath === '/api/waitlist/count') {
      return json(res, 200, { count: countSignups.get().n });
    }

    // --- GET /api/waitlist.csv (admin) ---
    if (req.method === 'GET' && urlPath === '/api/waitlist.csv') {
      const auth = req.headers.authorization || '';
      const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
      if (!ADMIN_TOKEN || token !== ADMIN_TOKEN) {
        return json(res, 401, { ok: false, error: 'Unauthorized' });
      }
      const rows = allSignups.all();
      const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
      const csv = ['email,source,ip,created_at', ...rows.map((r) => [r.email, r.source, r.ip, r.created_at].map(esc).join(','))].join('\n');
      res.writeHead(200, { 'Content-Type': 'text/csv', 'Content-Disposition': 'attachment; filename="finledger-waitlist.csv"' });
      return res.end(csv);
    }

    if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, urlPath);

    res.writeHead(405);
    res.end();
  })
  .listen(PORT, () => {
    console.log(`FinLedger landing + waitlist API on http://localhost:${PORT}`);
    console.log(`Signups stored in ${DB_PATH} (${countSignups.get().n} so far)`);
    if (!ADMIN_TOKEN) console.log('Note: set ADMIN_TOKEN to enable CSV export at /api/waitlist.csv');
  });

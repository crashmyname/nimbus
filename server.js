import express from 'express';
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

process.loadEnvFile();

// ---------- Config ----------
const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = path.resolve(process.env.DATA_DIR || './data');
const MAX_FILE_SIZE = Number(process.env.MAX_FILE_SIZE || 5 * 1024 ** 3);
const API_KEYS = (process.env.API_KEYS || '').split(',').map((s) => s.trim()).filter(Boolean);
// Alamat Nimbus yang bisa dibuka browser (dipakai untuk membuat link sementara). Contoh: https://files.domain.com
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');

const FILES_DIR = path.join(DATA_DIR, 'files');
const TMP_DIR = path.join(DATA_DIR, 'tmp');
fs.mkdirSync(FILES_DIR, { recursive: true });
fs.mkdirSync(TMP_DIR, { recursive: true });
// Sisa upload yang terputus saat server mati
for (const f of fs.readdirSync(TMP_DIR)) fs.rmSync(path.join(TMP_DIR, f), { force: true });
// Kunci rahasia untuk menandatangani link sementara (dibuat otomatis, jangan dibagikan)
const SECRET_FILE = path.join(DATA_DIR, 'secret.key');
if (!fs.existsSync(SECRET_FILE)) fs.writeFileSync(SECRET_FILE, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
const SIGN_SECRET = process.env.SIGNING_SECRET || fs.readFileSync(SECRET_FILE, 'utf8').trim();

// ---------- Metadata (SQLite) ----------
const db = new DatabaseSync(path.join(DATA_DIR, 'meta.db'));
db.exec('PRAGMA journal_mode = WAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS buckets (
    name TEXT PRIMARY KEY,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS objects (
    bucket TEXT NOT NULL,
    key TEXT NOT NULL,
    id TEXT NOT NULL,
    size INTEGER NOT NULL,
    content_type TEXT NOT NULL,
    etag TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (bucket, key)
  );
`);

// Apps, admin, dan kepemilikan bucket
const hashPass = (pw) => {
  const salt = crypto.randomBytes(16);
  return salt.toString('hex') + ':' + crypto.scryptSync(pw, salt, 32).toString('hex');
};
const checkPass = (pw, stored) => {
  const [salt, hash] = stored.split(':');
  return crypto.timingSafeEqual(crypto.scryptSync(pw, Buffer.from(salt, 'hex'), 32), Buffer.from(hash, 'hex'));
};
db.exec(`
  CREATE TABLE IF NOT EXISTS apps (
    id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, key_hash TEXT UNIQUE NOT NULL, created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS admin (username TEXT PRIMARY KEY, pass_hash TEXT NOT NULL, is_default INTEGER NOT NULL);
`);
if (!db.prepare("SELECT 1 FROM pragma_table_info('buckets') WHERE name = 'owner'").get()) {
  db.exec('ALTER TABLE buckets ADD COLUMN owner TEXT');
}
if (!db.prepare("SELECT 1 FROM pragma_table_info('buckets') WHERE name = 'is_public'").get()) {
  db.exec('ALTER TABLE buckets ADD COLUMN is_public INTEGER NOT NULL DEFAULT 0');
}
if (!db.prepare('SELECT 1 FROM admin').get()) {
  const pw = process.env.ADMIN_PASSWORD || 'admin123';
  db.prepare('INSERT INTO admin VALUES (?, ?, ?)').run(process.env.ADMIN_USER || 'admin', hashPass(pw), pw === 'admin123' ? 1 : 0);
}

const q = {
  getBucket: db.prepare('SELECT * FROM buckets WHERE name = ?'),
  listBuckets: db.prepare('SELECT * FROM buckets ORDER BY name'),
  addBucket: db.prepare('INSERT INTO buckets (name, created_at, owner) VALUES (?, ?, ?)'),
  delBucket: db.prepare('DELETE FROM buckets WHERE name = ?'),
  countObjects: db.prepare('SELECT COUNT(*) AS n FROM objects WHERE bucket = ?'),
  getObject: db.prepare('SELECT * FROM objects WHERE bucket = ? AND key = ?'),
  delObject: db.prepare('DELETE FROM objects WHERE bucket = ? AND key = ?'),
  upsertObject: db.prepare(`
    INSERT INTO objects (bucket, key, id, size, content_type, etag, created_at, updated_at)
    VALUES (@bucket, @key, @id, @size, @content_type, @etag, @now, @now)
    ON CONFLICT (bucket, key) DO UPDATE SET
      id = excluded.id, size = excluded.size, content_type = excluded.content_type,
      etag = excluded.etag, updated_at = excluded.updated_at
  `),
  listObjects: db.prepare(`
    SELECT key, size, content_type, etag, updated_at FROM objects
    WHERE bucket = @bucket
      AND substr(key, 1, length(@prefix)) = @prefix
      AND key > @after
    ORDER BY key LIMIT @limit
  `),
};

// ---------- Storage layer (ganti bagian ini kalau nanti mau pindah ke S3/disk lain) ----------
class Meter extends Transform {
  constructor(max) {
    super();
    this.max = max;
    this.size = 0;
    this.hash = crypto.createHash('sha256');
  }
  _transform(chunk, _enc, cb) {
    this.size += chunk.length;
    if (this.size > this.max) {
      return cb(Object.assign(new Error('File terlalu besar'), { status: 413 }));
    }
    this.hash.update(chunk);
    cb(null, chunk);
  }
}

const storage = {
  pathFor(id) {
    return path.join(FILES_DIR, id.slice(0, 2), id);
  },
  async save(input) {
    const id = crypto.randomUUID();
    const tmp = path.join(TMP_DIR, id);
    const meter = new Meter(MAX_FILE_SIZE);
    try {
      await pipeline(input, meter, fs.createWriteStream(tmp));
      const dest = this.pathFor(id);
      await fs.promises.mkdir(path.dirname(dest), { recursive: true });
      await fs.promises.rename(tmp, dest);
      return { id, size: meter.size, etag: meter.hash.digest('hex') };
    } catch (err) {
      await fs.promises.rm(tmp, { force: true });
      throw err;
    }
  },
  async remove(id) {
    await fs.promises.rm(this.pathFor(id), { force: true });
  },
};

// ---------- Helpers ----------
const BUCKET_RE = /^[a-z0-9][a-z0-9.-]{2,62}$/;
const httpError = (status, message) => Object.assign(new Error(message), { status });

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const sessions = new Map(); // sid -> waktu kedaluwarsa
const cookie = (req, name) =>
  (req.headers.cookie || '').split(/;\s*/).map((c) => c.split('=')).find(([k]) => k === name)?.[1] || '';

// Siapa yang mengakses: admin (cookie dashboard), master (API_KEYS di .env), atau app (key per app)
function auth(req, _res, next) {
  const sid = cookie(req, 'sid');
  if (sid && sessions.get(sid) > Date.now()) {
    req.who = { type: 'admin' };
    return next();
  }
  const header = req.get('authorization') || '';
  const token = req.get('x-api-key') || (header.startsWith('Bearer ') ? header.slice(7) : '');
  if (token) {
    if (API_KEYS.some((k) => safeEqual(token, k))) {
      req.who = { type: 'master' };
      return next();
    }
    const found = db.prepare('SELECT id FROM apps WHERE key_hash = ?').get(sha(token));
    if (found) {
      req.who = { type: 'app', id: found.id };
      return next();
    }
  }
  next(httpError(401, 'API key tidak valid'));
}

// App hanya boleh menyentuh bucket miliknya. Bucket orang lain dianggap tidak ada.
function requireBucket(req, _res, next) {
  const bucket = q.getBucket.get(req.params.bucket);
  if (!bucket || (req.who.type === 'app' && bucket.owner !== req.who.id)) {
    return next(httpError(404, 'Bucket tidak ditemukan'));
  }
  req.bucket = bucket;
  next();
}

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function getKey(req) {
  const key = req.params[0];
  if (!key || key.length > 1024) throw httpError(400, 'Key tidak valid (kosong atau lebih dari 1024 karakter)');
  return key;
}

// ---------- App ----------
const app = express();
app.disable('x-powered-by');
if (process.env.TRUST_PROXY) app.set('trust proxy', Number(process.env.TRUST_PROXY)); // isi 1 jika di belakang Nginx/Caddy

app.get('/health', (_req, res) => res.json({ ok: true }));
// ----- Dashboard (file statis di ./public) dan login admin -----
const attempts = new Map();
setInterval(() => { // bersihkan sesi kedaluwarsa dan catatan percobaan login
  const now = Date.now();
  for (const [k, t] of sessions) if (t < now) sessions.delete(k);
  for (const [k, a] of attempts) if (now - a.t > 15 * 60e3) attempts.delete(k);
}, 10 * 60e3).unref();
app.use('/admin/api', express.json());
app.use(express.static(fileURLToPath(new URL('./public', import.meta.url))));

app.post('/admin/api/login', (req, res) => {
  const a = attempts.get(req.ip) || { n: 0, t: Date.now() };
  if (Date.now() - a.t > 15 * 60e3) Object.assign(a, { n: 0, t: Date.now() });
  if (a.n >= 10) throw httpError(429, 'Terlalu banyak percobaan, coba lagi 15 menit lagi');
  const { username, password } = req.body || {};
  const row = db.prepare('SELECT * FROM admin WHERE username = ?').get(String(username));
  if (!row || !checkPass(String(password), row.pass_hash)) {
    attempts.set(req.ip, { n: a.n + 1, t: a.t });
    throw httpError(401, 'Username atau password salah');
  }
  attempts.delete(req.ip);
  const sid = crypto.randomBytes(32).toString('hex');
  sessions.set(sid, Date.now() + 12 * 3600e3);
  res.cookie('sid', sid, { httpOnly: true, sameSite: 'strict', secure: req.secure, maxAge: 12 * 3600e3 });
  res.json({ ok: true });
});

// ----- Akses tanpa API key: link publik (bucket publik) dan link sementara (bertanda tangan) -----
const RISKY_TYPE = /html|svg|xml|javascript/i;
function sendObject(res, bucket, key, download, cache) {
  const obj = q.getObject.get(bucket, key);
  if (!obj) throw httpError(404, 'Object tidak ditemukan');
  res.set({ 'Content-Type': obj.content_type, ETag: `"${obj.etag}"`, 'X-Content-Type-Options': 'nosniff' });
  if (cache) res.set('Cache-Control', cache);
  // File yang bisa menjalankan skrip tidak boleh aktif di origin yang sama dengan dashboard
  if (RISKY_TYPE.test(obj.content_type)) res.set('Content-Security-Policy', 'sandbox');
  if (download) {
    res.set('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(key.split('/').pop())}`);
  }
  res.sendFile(storage.pathFor(obj.id), (err) => {
    if (err && !res.headersSent) res.status(404).json({ error: 'File fisik tidak ditemukan' });
  });
}

const sign = (bucket, key, exp) =>
  crypto.createHmac('sha256', SIGN_SECRET).update(`${bucket}\n${key}\n${exp}`).digest('hex');

app.get('/p/:bucket/*', wrap(async (req, res) => {
  const b = q.getBucket.get(req.params.bucket);
  if (!b || !b.is_public) throw httpError(404, 'Object tidak ditemukan');
  sendObject(res, b.name, getKey(req), req.query.download, 'public, max-age=3600');
}));

app.get('/s/:bucket/*', wrap(async (req, res) => {
  const key = getKey(req);
  const exp = Number(req.query.exp);
  const ok = exp > Date.now() / 1000 && safeEqual(String(req.query.sig || ''), sign(req.params.bucket, key, exp));
  if (!ok) throw httpError(403, 'Link tidak valid atau sudah kedaluwarsa');
  sendObject(res, req.params.bucket, key, req.query.download, 'private, max-age=300');
}));

app.use(auth);

// ----- API admin (hanya login dashboard) -----
const adminOnly = (req, _res, next) => (req.who.type === 'admin' ? next() : next(httpError(403, 'Khusus admin')));
app.use('/admin/api', adminOnly);
const newKey = () => 'sk_' + crypto.randomBytes(24).toString('hex');

app.post('/admin/api/logout', (req, res) => {
  sessions.delete(cookie(req, 'sid'));
  res.clearCookie('sid').json({ ok: true });
});

app.get('/admin/api/me', (_req, res) => {
  const a = db.prepare('SELECT username, is_default FROM admin').get();
  res.json({ username: a.username, defaultPassword: !!a.is_default });
});

app.post('/admin/api/password', (req, res) => {
  const { current, next: pw } = req.body || {};
  const row = db.prepare('SELECT * FROM admin').get();
  if (!checkPass(String(current), row.pass_hash)) throw httpError(400, 'Password saat ini salah');
  if (String(pw).length < 8 || pw === 'admin123') throw httpError(400, 'Password baru minimal 8 karakter dan bukan admin123');
  db.prepare('UPDATE admin SET pass_hash = ?, is_default = 0').run(hashPass(String(pw)));
  res.json({ ok: true });
});

app.post('/admin/api/buckets/:bucket/public', (req, res) => {
  if (!q.getBucket.get(req.params.bucket)) throw httpError(404, 'Bucket tidak ditemukan');
  db.prepare('UPDATE buckets SET is_public = ? WHERE name = ?').run(req.body?.public ? 1 : 0, req.params.bucket);
  res.json({ ok: true });
});

app.get('/admin/api/apps', (_req, res) => {
  res.json({
    apps: db.prepare(`
      SELECT a.id, a.name, a.created_at AS createdAt,
        (SELECT COUNT(*) FROM buckets b WHERE b.owner = a.id) AS buckets,
        (SELECT COUNT(*) FROM objects o JOIN buckets b ON b.name = o.bucket WHERE b.owner = a.id) AS files,
        (SELECT COALESCE(SUM(o.size), 0) FROM objects o JOIN buckets b ON b.name = o.bucket WHERE b.owner = a.id) AS bytes
      FROM apps a ORDER BY a.name`).all(),
  });
});

app.post('/admin/api/apps', (req, res) => {
  const name = String(req.body?.name || '').trim();
  if (!/^[a-z0-9][a-z0-9-]{1,30}$/.test(name)) throw httpError(400, 'Nama app: 2-31 karakter, huruf kecil, angka, atau strip');
  if (db.prepare('SELECT 1 FROM apps WHERE name = ?').get(name)) throw httpError(409, 'Nama app sudah dipakai');
  const key = newKey();
  const id = crypto.randomUUID();
  db.prepare('INSERT INTO apps (id, name, key_hash, created_at) VALUES (?, ?, ?, ?)').run(id, name, sha(key), new Date().toISOString());
  res.status(201).json({ id, name, key });
});

app.post('/admin/api/apps/:id/rotate', (req, res) => {
  const key = newKey();
  if (!db.prepare('UPDATE apps SET key_hash = ? WHERE id = ?').run(sha(key), req.params.id).changes) {
    throw httpError(404, 'App tidak ditemukan');
  }
  res.json({ key });
});

app.delete('/admin/api/apps/:id', (req, res) => {
  if (db.prepare('SELECT COUNT(*) AS n FROM buckets WHERE owner = ?').get(req.params.id).n) {
    throw httpError(409, 'App masih punya bucket. Hapus bucketnya dulu.');
  }
  db.prepare('DELETE FROM apps WHERE id = ?').run(req.params.id);
  res.status(204).end();
});

// Buckets
app.get('/buckets', (req, res) => {
  const rows = req.who.type === 'app'
    ? db.prepare('SELECT * FROM buckets WHERE owner = ? ORDER BY name').all(req.who.id)
    : q.listBuckets.all();
  res.json({ buckets: rows.map((b) => ({ name: b.name, owner: b.owner, public: !!b.is_public, createdAt: b.created_at })) });
});

app.put('/buckets/:bucket', (req, res) => {
  const { bucket } = req.params;
  if (!BUCKET_RE.test(bucket)) {
    throw httpError(400, 'Nama bucket: 3-63 karakter, huruf kecil, angka, titik, atau strip');
  }
  if (q.getBucket.get(bucket)) throw httpError(409, 'Bucket sudah ada');
  // App otomatis jadi pemilik. Admin/master boleh menentukan pemilik lewat ?app=<id>
  const owner = req.who.type === 'app' ? req.who.id : String(req.query.app || '') || null;
  if (owner && req.who.type !== 'app' && !db.prepare('SELECT 1 FROM apps WHERE id = ?').get(owner)) {
    throw httpError(400, 'App tidak ditemukan');
  }
  q.addBucket.run(bucket, new Date().toISOString(), owner);
  res.status(201).json({ name: bucket, owner });
});

app.delete('/buckets/:bucket', requireBucket, (req, res) => {
  if (q.countObjects.get(req.params.bucket).n > 0) throw httpError(409, 'Bucket belum kosong');
  q.delBucket.run(req.params.bucket);
  res.status(204).end();
});

// List: GET /buckets/:bucket/objects?prefix=&delimiter=/&limit=&after=
// Dengan delimiter=/ hasilnya dikelompokkan jadi "folder" (prefixes) dan file di level itu saja.
app.get('/buckets/:bucket/objects', requireBucket, (req, res) => {
  const prefix = String(req.query.prefix || '');
  const delimiter = String(req.query.delimiter || '');
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 1000);
  const fmt = (o) => ({ key: o.key, size: o.size, contentType: o.content_type, etag: o.etag, updatedAt: o.updated_at });
  if (delimiter) {
    const folders = new Set();
    const objects = [];
    for (const o of q.listObjects.all({ bucket: req.params.bucket, prefix, after: '', limit: 20000 })) {
      const i = o.key.indexOf(delimiter, prefix.length);
      if (i === -1) objects.push(fmt(o));
      else folders.add(o.key.slice(0, i + delimiter.length));
    }
    return res.json({ prefixes: [...folders], objects, truncated: false, nextAfter: null });
  }
  const rows = q.listObjects.all({ bucket: req.params.bucket, prefix, after: String(req.query.after || ''), limit: limit + 1 });
  const truncated = rows.length > limit;
  const items = rows.slice(0, limit);
  res.json({ objects: items.map(fmt), truncated, nextAfter: truncated ? items[items.length - 1].key : null });
});

// Link sementara: POST /buckets/:bucket/sign  body {key, expires (detik, default 600, maks 7 hari)}
app.post('/buckets/:bucket/sign', requireBucket, express.json(), (req, res) => {
  const key = String(req.body?.key || '');
  const ttl = Math.min(Math.max(parseInt(req.body?.expires, 10) || 600, 1), 7 * 86400);
  if (!key || !q.getObject.get(req.params.bucket, key)) throw httpError(404, 'Object tidak ditemukan');
  const exp = Math.floor(Date.now() / 1000) + ttl;
  const base = PUBLIC_URL || `${req.protocol}://${req.get('host')}`;
  const url = `${base}/s/${req.params.bucket}/${key.split('/').map(encodeURIComponent).join('/')}?exp=${exp}&sig=${sign(req.params.bucket, key, exp)}`;
  res.json({ url, expiresAt: new Date(exp * 1000).toISOString() });
});

// Upload (stream langsung, tanpa buffer di memori)
app.put('/buckets/:bucket/objects/*', requireBucket, wrap(async (req, res) => {
  const { bucket } = req.params;
  const key = getKey(req);
  const declared = Number(req.get('content-length'));
  if (declared > MAX_FILE_SIZE) throw httpError(413, 'File terlalu besar');

  const contentType = req.get('content-type') || 'application/octet-stream';
  const saved = await storage.save(req);

  const old = q.getObject.get(bucket, key);
  q.upsertObject.run({
    bucket, key, id: saved.id, size: saved.size,
    content_type: contentType, etag: saved.etag, now: new Date().toISOString(),
  });
  if (old) await storage.remove(old.id);

  res.status(old ? 200 : 201).set('ETag', `"${saved.etag}"`).json({
    bucket, key, size: saved.size, contentType, etag: saved.etag,
  });
}));

// Download / HEAD (mendukung Range). Tambah ?download=1 untuk memaksa unduh.
app.get('/buckets/:bucket/objects/*', requireBucket, wrap(async (req, res) => {
  sendObject(res, req.params.bucket, getKey(req), req.query.download, 'private, no-cache');
}));

app.delete('/buckets/:bucket/objects/*', requireBucket, wrap(async (req, res) => {
  const key = getKey(req);
  const obj = q.getObject.get(req.params.bucket, key);
  if (obj) {
    q.delObject.run(req.params.bucket, key);
    await storage.remove(obj.id);
  }
  res.status(204).end(); // idempotent, seperti S3
}));

app.use((_req, _res, next) => next(httpError(404, 'Route tidak ditemukan')));

app.use((err, _req, res, _next) => {
  const status = err.status || 500;
  if (status === 500) console.error(err);
  if (!res.headersSent) res.status(status).json({ error: status === 500 ? 'Internal server error' : err.message });
});

app.listen(PORT, () => console.log(`Storage API jalan di http://localhost:${PORT} (data: ${DATA_DIR})`));
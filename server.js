// Serveur du duel « Une pompe de plus ». Scores et vidéos sont gardés dans Postgres (Neon).
import http from 'node:http';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';

const PORT = process.env.PORT || 3000;
const DATABASE_URL = (process.env.DATABASE_URL || '').trim();
const CODE = process.env.DUEL_CODE || '';
const MB = 1024 * 1024, MAX_VIDEO = 32 * MB, MAX_TOTAL = Number(process.env.MAX_VIDEOS_MB || 500) * MB, CHUNK = 256 * 1024;
if (CODE.length < 8) { console.error('DUEL_CODE doit être défini et compter au moins 8 caractères.'); process.exit(1); }

if (!/^postgres(ql)?:\/\//.test(DATABASE_URL)) { console.error('DATABASE_URL doit contenir l’adresse de la base Neon (elle commence par postgresql://).'); process.exit(1); }

const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 4, idleTimeoutMillis: 20000, connectionTimeoutMillis: 20000 });
pool.on('error', (e) => console.error('Connexion perdue :', e.message)); // Neon s'endort : la suivante se rouvre seule
async function tx(job) {
  const c = await pool.connect(); let broken;
  try { await c.query('BEGIN'); const r = await job(c); await c.query('COMMIT'); return r; } catch (e) { await c.query('ROLLBACK').catch((x) => { broken = x; }); throw e; } finally { c.release(broken); }
}

// L'état est lu une fois au démarrage puis servi depuis la mémoire, pour laisser la base dormir.
const state = { duel: {}, clips: {} };
await pool.query(`CREATE TABLE IF NOT EXISTS docs (col text, id text, data jsonb NOT NULL, PRIMARY KEY (col, id));
  CREATE TABLE IF NOT EXISTS videos (id text PRIMARY KEY, size int NOT NULL, at timestamptz NOT NULL DEFAULT now());
  CREATE TABLE IF NOT EXISTS chunks (id text REFERENCES videos ON DELETE CASCADE, n int, data bytea NOT NULL, PRIMARY KEY (id, n));`);
await pool.query("INSERT INTO docs VALUES ('meta', 'session', $1) ON CONFLICT DO NOTHING", [{ key: crypto.randomBytes(32).toString('hex') }]);
let secret;
for (const { col, id, data } of (await pool.query('SELECT * FROM docs')).rows) { if (col === 'meta') secret = data.key; else if (Object.hasOwn(state, col)) state[col][id] = data; }

const hash = (s) => crypto.createHash('sha256').update(String(s)).digest();
// Changer DUEL_CODE déconnecte tout le monde.
const token = crypto.createHmac('sha256', secret).update(hash(CODE)).digest('hex');
const same = (a, b) => crypto.timingSafeEqual(hash(a), hash(b));

// Écritures l'une après l'autre.
let queue = Promise.resolve();
const exclusive = (job) => { const p = queue.then(job); queue = p.catch(() => {}); return p; };
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
function merge(a, b) {
  const out = { ...a };
  for (const k of Object.keys(b)) if (k !== '__proto__') out[k] = isObj(b[k]) ? merge(isObj(out[k]) ? out[k] : {}, b[k]) : b[k];
  return out;
}
class HttpError extends Error { constructor(status) { super(String(status)); this.status = status; } }

async function readJson(req) {
  const parts = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > 64 * 1024) throw new HttpError(413); parts.push(c); }
  let v; try { v = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { throw new HttpError(400); }
  if (!isObj(v)) throw new HttpError(400);
  return v;
}
const json = (res, status, body, headers = {}) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
};

const VIDEO_ID = /^[a-f0-9]{32}-(mp4|webm)$/;
const vacuum = () => pool.query('VACUUM chunks').catch((e) => console.error('VACUUM :', e.message)); // rend la place libérée

async function upload(req, res) {
  const ext = { 'video/mp4': 'mp4', 'video/webm': 'webm' }[req.headers['content-type']];
  if (!ext) throw new HttpError(415);
  if (Number(req.headers['content-length'] || 0) > MAX_VIDEO) throw new HttpError(413);
  const parts = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > MAX_VIDEO) throw new HttpError(413); parts.push(c); }
  const body = Buffer.concat(parts);
  const ok = ext === 'mp4' ? body.subarray(4, 8).toString('latin1') === 'ftyp' : body.subarray(0, 4).toString('hex') === '1a45dfa3';
  if (!ok) throw new HttpError(415);
  if (size > MAX_TOTAL) throw new HttpError(507);
  const id = crypto.randomBytes(16).toString('hex') + '-' + ext;
  await exclusive(async () => {
    // Fait de la place en supprimant les vidéos les plus anciennes. Le score n'est jamais touché.
    const gone = await tx(async (c) => {
      const list = (await c.query('SELECT id, size FROM videos ORDER BY at')).rows, old = [];
      let total = list.reduce((s, v) => s + v.size, 0);
      while (total + size > MAX_TOTAL) { const v = list.shift(); total -= v.size; old.push(v.id); }
      if (old.length) { await c.query('DELETE FROM videos WHERE id = ANY($1)', [old]); await c.query("DELETE FROM docs WHERE col = 'clips' AND data->>'asset' = ANY($1)", [old]); }
      await c.query('INSERT INTO videos (id, size) VALUES ($1, $2)', [id, size]);
      for (let n = 0; n * CHUNK < size; n++) await c.query('INSERT INTO chunks VALUES ($1, $2, $3)', [id, n, body.subarray(n * CHUNK, (n + 1) * CHUNK)]);
      return old;
    });
    if (gone.length) { state.clips = Object.fromEntries(Object.entries(state.clips).filter(([, c]) => !gone.includes(c.asset))); await vacuum(); }
  });
  json(res, 201, { id, url: '/_blob/' + id, sizeBytes: size, contentType: 'video/' + ext });
}

async function sendVideo(req, res, id) {
  if (!VIDEO_ID.test(id)) throw new HttpError(404);
  const size = (await pool.query('SELECT size FROM videos WHERE id = $1', [id])).rows[0]?.size;
  if (!size) throw new HttpError(404);
  const h = { 'Content-Type': 'video/' + id.split('-')[1], 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=604800, immutable' };
  let start = 0, end = size - 1, status = 200;
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (m && (m[1] || m[2])) {
    if (m[1]) { start = +m[1]; if (m[2]) end = Math.min(end, +m[2]); } else start = Math.max(0, size - +m[2]);
    if (start > end) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return res.end(); }
    status = 206; h['Content-Range'] = `bytes ${start}-${end}/${size}`;
  }
  res.writeHead(status, { ...h, 'Content-Length': end - start + 1 });
  if (req.method === 'HEAD') return res.end();
  for (let n = Math.floor(start / CHUNK); n * CHUNK <= end && !res.destroyed; n++) {
    const data = (await pool.query('SELECT data FROM chunks WHERE id = $1 AND n = $2', [id, n])).rows[0]?.data;
    if (!data) return res.destroy();
    if (!res.write(data.subarray(Math.max(0, start - n * CHUNK), end - n * CHUNK + 1))) await new Promise((r) => { const go = () => { res.off('drain', go); res.off('close', go); r(); }; res.on('drain', go); res.on('close', go); });
  }
  res.end();
}

const PUBLIC = path.join(import.meta.dirname, 'public');
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'], '/client.js': ['client.js', 'text/javascript; charset=utf-8'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'], '/icon.png': ['icon.png', 'image/png'],
};
let fails = [];

async function handle(req, res) {
  const { pathname: p } = new URL(req.url, 'http://x'), m = req.method;
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Robots-Tag', 'noindex');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=()');
  if (p === '/healthz') return json(res, 200, { ok: true });
  if (Object.hasOwn(STATIC, p) && (m === 'GET' || m === 'HEAD')) {
    const [f, type] = STATIC[p], body = await fsp.readFile(path.join(PUBLIC, f));
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
    return res.end(m === 'HEAD' ? undefined : body);
  }
  // En-tête propre à l'appli : un autre site ne peut pas l'envoyer à notre place.
  if (m !== 'GET' && m !== 'HEAD' && req.headers['x-duel'] !== '1') throw new HttpError(403);

  if (p === '/api/login' && m === 'POST') {
    fails = fails.filter((t) => Date.now() - t < 600000);
    if (fails.length >= 30) throw new HttpError(429);
    const { code } = await readJson(req);
    if (!same(code, CODE)) { fails.push(Date.now()); throw new HttpError(403); }
    const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    return json(res, 200, { ok: true }, { 'Set-Cookie': `duel=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=34560000${secure}` });
  }
  const cookie = /(?:^|;\s*)duel=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie || '')?.[1] || '';
  if (!same(cookie, token)) throw new HttpError(401);

  if (p === '/api/state' && m === 'GET') return json(res, 200, state);
  const d = /^\/api\/doc\/(duel|clips)\/([a-z0-9-]{1,60})$/.exec(p);
  if (d) {
    const [, col, id] = d;
    if (!['PUT', 'PATCH', 'DELETE'].includes(m)) throw new HttpError(405);
    const body = m === 'DELETE' ? null : merge({}, await readJson(req));
    await exclusive(async () => {
      const known = Object.hasOwn(state[col], id);
      if (m === 'DELETE') { await pool.query('DELETE FROM docs WHERE col = $1 AND id = $2', [col, id]); delete state[col][id]; return; }
      if (m === 'PATCH' && !known) throw new HttpError(404);
      if (!known && Object.keys(state[col]).length >= 5000) throw new HttpError(507);
      const data = m === 'PUT' ? body : merge(state[col][id], body);
      await pool.query('INSERT INTO docs VALUES ($1, $2, $3) ON CONFLICT (col, id) DO UPDATE SET data = EXCLUDED.data', [col, id, data]);
      state[col][id] = data;
    });
    return json(res, 200, state);
  }
  if (p === '/api/video' && m === 'POST') return upload(req, res);
  const v = /^\/api\/video\/([^/]+)$/.exec(p);
  if (v && m === 'DELETE') {
    if (!VIDEO_ID.test(v[1])) throw new HttpError(404);
    await exclusive(async () => { await pool.query('DELETE FROM videos WHERE id = $1', [v[1]]); await vacuum(); });
    return json(res, 200, { deleted: true });
  }
  const b = /^\/_blob\/([^/]+)$/.exec(p);
  if (b && (m === 'GET' || m === 'HEAD')) return sendVideo(req, res, b[1]);
  throw new HttpError(404);
}

const server = http.createServer((req, res) => handle(req, res).catch((e) => {
  if (!e.status) console.error(e);
  if (res.headersSent) return res.destroy();
  json(res, e.status || 500, { error: e.status || 500 }, { Connection: 'close' });
}));
server.listen(PORT, '0.0.0.0', () => console.log(`Duel prêt sur le port ${PORT}`));
process.on('SIGTERM', () => { server.close(); queue.finally(() => process.exit(0)); });

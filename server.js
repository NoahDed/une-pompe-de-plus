// Serveur du duel « Une pompe de plus ». Aucune dépendance : Node 22 suffit.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

const PORT = process.env.PORT || 3000;
const DATA = path.resolve(process.env.DATA_DIR || './data');
const CODE = process.env.DUEL_CODE || '';
const MB = 1024 * 1024, MAX_VIDEO = 32 * MB, MAX_TOTAL = Number(process.env.MAX_VIDEOS_MB || 850) * MB;
if (CODE.length < 8) { console.error('DUEL_CODE doit être défini et compter au moins 8 caractères.'); process.exit(1); }

const VIDEOS = path.join(DATA, 'videos'), DB = path.join(DATA, 'duel.json'), KEY = path.join(DATA, 'session.key');
fs.mkdirSync(VIDEOS, { recursive: true });
if (!fs.existsSync(KEY)) fs.writeFileSync(KEY, crypto.randomBytes(32), { mode: 0o600 });
const secret = fs.readFileSync(KEY);
const state = fs.existsSync(DB) ? JSON.parse(fs.readFileSync(DB, 'utf8')) : { duel: {}, clips: {} };

const hash = (s) => crypto.createHash('sha256').update(String(s)).digest();
// Changer DUEL_CODE déconnecte tout le monde.
const token = crypto.createHmac('sha256', secret).update(hash(CODE)).digest('hex');
const same = (a, b) => crypto.timingSafeEqual(hash(a), hash(b));

// Écritures l'une après l'autre, avec remplacement atomique du fichier.
let queue = Promise.resolve();
const exclusive = (job) => { const p = queue.then(job); queue = p.catch(() => {}); return p; };
async function commit(next) {
  const f = await fsp.open(DB + '.tmp', 'w');
  try { await f.writeFile(JSON.stringify(next)); await f.sync(); } finally { await f.close(); }
  await fsp.rename(DB + '.tmp', DB);
  state.duel = next.duel; state.clips = next.clips;
}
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

const file = (id) => path.join(VIDEOS, id);
const VIDEO_ID = /^[a-f0-9]{32}-(mp4|webm)$/;

// Fait de la place en supprimant les vidéos les plus anciennes. Le score n'est jamais touché.
async function makeRoom(needed) {
  const ids = (await fsp.readdir(VIDEOS)).filter((f) => VIDEO_ID.test(f));
  const list = await Promise.all(ids.map(async (id) => { const s = await fsp.stat(file(id)); return { id, size: s.size, at: s.mtimeMs }; }));
  list.sort((a, b) => a.at - b.at);
  let total = list.reduce((s, f) => s + f.size, 0);
  const gone = new Set();
  while (total + needed > MAX_TOTAL && list.length) { const f = list.shift(); total -= f.size; gone.add(f.id); }
  if (total + needed > MAX_TOTAL) throw new HttpError(507);
  if (!gone.size) return;
  await commit({ duel: state.duel, clips: Object.fromEntries(Object.entries(state.clips).filter(([, c]) => !gone.has(c.asset))) });
  for (const id of gone) await fsp.rm(file(id), { force: true });
}

async function upload(req, res) {
  const ext = { 'video/mp4': 'mp4', 'video/webm': 'webm' }[req.headers['content-type']];
  if (!ext) throw new HttpError(415);
  if (Number(req.headers['content-length'] || 0) > MAX_VIDEO) throw new HttpError(413);
  const tmp = path.join(DATA, crypto.randomUUID() + '.part');
  let size = 0, head = Buffer.alloc(0);
  try {
    await pipeline(req, async function* (src) {
      for await (const c of src) {
        size += c.length; if (size > MAX_VIDEO) throw new HttpError(413);
        if (head.length < 12) head = Buffer.concat([head, c]).subarray(0, 12);
        yield c;
      }
    }, fs.createWriteStream(tmp));
    const ok = ext === 'mp4' ? head.subarray(4, 8).toString('latin1') === 'ftyp' : head.subarray(0, 4).toString('hex') === '1a45dfa3';
    if (!ok) throw new HttpError(415);
    const id = crypto.randomBytes(16).toString('hex') + '-' + ext;
    await exclusive(async () => { await makeRoom(size); await fsp.rename(tmp, file(id)); });
    json(res, 201, { id, url: '/_blob/' + id, sizeBytes: size, contentType: 'video/' + ext });
  } finally { await fsp.rm(tmp, { force: true }); }
}

async function sendVideo(req, res, id) {
  if (!VIDEO_ID.test(id)) throw new HttpError(404);
  let st; try { st = await fsp.stat(file(id)); } catch { throw new HttpError(404); }
  const h = { 'Content-Type': 'video/' + id.split('-')[1], 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=86400' };
  let start = 0, end = st.size - 1, status = 200;
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (m && (m[1] || m[2])) {
    if (m[1]) { start = +m[1]; if (m[2]) end = Math.min(end, +m[2]); } else start = Math.max(0, st.size - +m[2]);
    if (start > end) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
    status = 206; h['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
  }
  res.writeHead(status, { ...h, 'Content-Length': end - start + 1 });
  if (req.method === 'HEAD') return res.end();
  await pipeline(fs.createReadStream(file(id), { start, end }), res).catch(() => {});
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
      const docs = { ...state[col] }, known = Object.hasOwn(docs, id);
      if (m === 'DELETE') delete docs[id];
      else {
        if (m === 'PATCH' && !known) throw new HttpError(404);
        if (!known && Object.keys(docs).length >= 5000) throw new HttpError(507);
        docs[id] = m === 'PUT' ? body : merge(docs[id], body);
      }
      await commit({ ...state, [col]: docs });
    });
    return json(res, 200, state);
  }
  if (p === '/api/video' && m === 'POST') return upload(req, res);
  const v = /^\/api\/video\/([^/]+)$/.exec(p);
  if (v && m === 'DELETE') {
    if (!VIDEO_ID.test(v[1])) throw new HttpError(404);
    await exclusive(() => fsp.rm(file(v[1]), { force: true }));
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

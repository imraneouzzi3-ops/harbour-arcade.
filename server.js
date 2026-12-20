'use strict';
/* Harbour Arcade control server. No dependencies. Needs Node 14+.
   Env: ADMIN_PASSWORD (required, 6+ chars), PORT, DATA_FILE */
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');

const PORT = +process.env.PORT || 3000;
const PASS = process.env.ADMIN_PASSWORD || '';
const DATA = process.env.DATA_FILE || path.join(__dirname, 'data.json');
if (PASS.length < 6) {
  console.error('Set the ADMIN_PASSWORD environment variable (at least 6 characters).');
  process.exit(1);
}
const PH = crypto.createHash('sha256').update(PASS).digest();

let db = { announcement: null, bans: {}, players: {} };
try {
  const x = JSON.parse(fs.readFileSync(DATA, 'utf8'));
  db.announcement = x.announcement || null;
  db.bans = x.bans || {};
  db.players = x.players || {};
} catch (e) { /* first run */ }

let dirty = false;
const rid = n => crypto.randomBytes(n).toString('hex');
const lc = s => String(s || '').trim().toLowerCase();
const clean = s => String(s || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 20);

function save() {
  if (!dirty) return;
  dirty = false;
  const tmp = DATA + '.tmp';
  try { fs.writeFileSync(tmp, JSON.stringify(db)); fs.renameSync(tmp, DATA); }
  catch (e) { console.error('save failed:', e.message); dirty = true; }
}
function prune() {
  const cut = Date.now() - 30 * 864e5;
  for (const k in db.players) if (db.players[k].seen < cut) { delete db.players[k]; dirty = true; }
}
setInterval(() => { prune(); save(); }, 5000);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { save(); process.exit(0); });

function isBanned(id, name) {
  const n = lc(name);
  for (const k in db.bans) {
    const b = db.bans[k];
    if (b.id === id || (n && b.name && lc(b.name) === n)) return true;
  }
  return false;
}

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'content-type,x-admin-key');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
}
function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function body(req) {
  return new Promise(resolve => {
    let s = '';
    req.on('data', c => { s += c; if (s.length > 10000) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(s || '{}')); } catch (e) { resolve({}); } });
    req.on('error', () => resolve({}));
  });
}
function clientIp(req) {
  return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
}

/* ---- public: what every game client polls ---- */
const MAX_PLAYERS = 5000;
let playerCount = Object.keys(db.players).length;
function poll(u, res) {
  const id = u.searchParams.get('id') || '';
  if (!/^[\w-]{6,64}$/.test(id)) return send(res, 400, { error: 'bad id' });
  const name = clean(u.searchParams.get('name'));
  let pl = db.players[id];
  if (!pl && playerCount < MAX_PLAYERS) { pl = db.players[id] = { name: name, seen: 0 }; playerCount++; }
  if (pl) { pl.name = name; pl.seen = Date.now(); dirty = true; }
  if (isBanned(id, name)) return send(res, 200, { banned: true });
  const kick = pl && pl.kickN && Date.now() - pl.kickT < 120000 ? pl.kickN : null;
  send(res, 200, { banned: false, ann: db.announcement, kick: kick });
}

/* ---- admin ---- */
const fails = {};
function auth(req) {
  const ip = clientIp(req), now = Date.now();
  let f = fails[ip];
  if (f && now - f.t > 600000) { delete fails[ip]; f = null; }
  if (f && f.n >= 10) return 429;
  const k = crypto.createHash('sha256').update(String(req.headers['x-admin-key'] || '')).digest();
  if (crypto.timingSafeEqual(k, PH)) { delete fails[ip]; return 200; }
  fails[ip] = { n: (f ? f.n : 0) + 1, t: f ? f.t : now };
  return 401;
}
function state() {
  const now = Date.now();
  const players = Object.keys(db.players).map(id => {
    const p = db.players[id];
    return { id: id, name: p.name || '', seen: p.seen, online: now - p.seen < 20000, banned: isBanned(id, p.name) };
  }).sort((a, b) => (b.online - a.online) || (b.seen - a.seen)).slice(0, 300);
  const bans = Object.keys(db.bans).map(k => Object.assign({ key: k }, db.bans[k])).sort((a, b) => b.ts - a.ts);
  return { now: now, announcement: db.announcement, players: players, bans: bans };
}
async function admin(req, res, p) {
  const a = auth(req);
  if (a !== 200) return send(res, a, { error: a === 429 ? 'too many attempts' : 'unauthorized' });
  if (req.method === 'GET' && p === '/api/admin/state') return send(res, 200, state());
  if (req.method !== 'POST') return send(res, 405, { error: 'method' });
  const b = await body(req);
  if (p === '/api/admin/announce') {
    const text = String(b.text || '').trim().slice(0, 500);
    if (!text) return send(res, 400, { error: 'empty' });
    db.announcement = { id: rid(6), text: text, ts: Date.now() };
  } else if (p === '/api/admin/announce/clear') {
    db.announcement = null;
  } else if (p === '/api/admin/kick') {
    const pl = db.players[String(b.id || '')];
    if (!pl) return send(res, 404, { error: 'no such player' });
    pl.kickN = rid(6); pl.kickT = Date.now();
  } else if (p === '/api/admin/ban') {
    let id = '', name = '';
    if (b.id) {
      const pl = db.players[String(b.id)];
      if (!pl) return send(res, 404, { error: 'no such player' });
      id = String(b.id); name = pl.name || '';
    } else name = clean(b.name);
    if (!id && !name) return send(res, 400, { error: 'nothing to ban' });
    const dup = Object.keys(db.bans).some(k => (id && db.bans[k].id === id) || (!id && lc(db.bans[k].name) === lc(name)));
    if (!dup) db.bans[rid(4)] = { id: id, name: name, ts: Date.now() };
  } else if (p === '/api/admin/unban') {
    const k = String(b.key || '');
    if (!db.bans[k]) return send(res, 404, { error: 'no such ban' });
    const t = db.bans[k];
    /* remove every ban entry that matches the same device or name, so unban really frees them */
    for (const kk in db.bans) {
      const x = db.bans[kk];
      if (kk === k || (t.id && x.id === t.id) || (t.name && x.name && lc(x.name) === lc(t.name))) delete db.bans[kk];
    }
  } else return send(res, 404, { error: 'not found' });
  dirty = true; save();
  send(res, 200, state());
}

/* ---- static files (optional: lets one deploy host the game too) ---- */
const FILES = { '/': 'index.html', '/index.html': 'index.html', '/memory': 'memory.html', '/memory.html': 'memory.html' };
function serveStatic(p, res) {
  const f = FILES[p];
  if (!f) return send(res, 404, { error: 'not found' });
  fs.readFile(path.join(__dirname, f), (err, buf) => {
    if (err) return send(res, 404, { error: 'not found' });
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
}

http.createServer((req, res) => {
  cors(res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  let u;
  try { u = new URL(req.url, 'http://x'); } catch (e) { return send(res, 400, { error: 'bad url' }); }
  const p = u.pathname;
  if (p === '/api/poll' && req.method === 'GET') return poll(u, res);
  if (p.startsWith('/api/admin/')) return admin(req, res, p).catch(() => send(res, 500, { error: 'server' }));
  if (req.method === 'GET') return serveStatic(p, res);
  send(res, 404, { error: 'not found' });
}).listen(PORT, () => console.log('Harbour Arcade server on port ' + PORT));

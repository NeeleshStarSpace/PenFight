'use strict';
/* Pen Fight server: serves the game and connects friends. No packages to install, Node 18+ only.
   Run:  node server.js        then open http://localhost:3000
   Settings (all optional environment variables):
     PORT        port to listen on (hosting sites set this for you)
     DATA_FILE   where accounts and coins are saved (default: data.json next to this file)
     ADMIN_USER  username that is always an admin (the first account made is also an admin)
*/
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const PORT = parseInt(process.env.PORT, 10) || 3000;
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const PUBLIC = process.env.PUBLIC_DIR || path.join(__dirname, 'public');
const ADMIN_USER = (process.env.ADMIN_USER || '').toLowerCase();

/* ---------- saved data (accounts, profiles, settings) ---------- */
let db = { users: {}, tokens: {}, cfg: null };
try { db = Object.assign(db, JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'))); } catch (e) { /* first start */ }
db.users = Object.assign(Object.create(null), db.users);
db.tokens = Object.assign(Object.create(null), db.tokens);
let saveTimer = null;
function persist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fs.writeFile(DATA_FILE + '.tmp', JSON.stringify(db), err => { if (!err) fs.rename(DATA_FILE + '.tmp', DATA_FILE, () => {}); });
  }, 300);
}

/* ---------- web pages ---------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json' };
const server = http.createServer((req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok'); }
  const rel = url === '/' ? 'index.html' : decodeURIComponent(url).replace(/^\/+/, '');
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC + path.sep) && file !== PUBLIC) { res.writeHead(403); return res.end('no'); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
});

/* ---------- a small WebSocket implementation (RFC 6455) ---------- */
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const clients = new Set();
server.on('upgrade', (req, socket) => {
  const origin = req.headers.origin;
  if (req.url !== '/ws' || !req.headers['sec-websocket-key'] || (origin && !origin.endsWith('//' + req.headers.host))) return socket.destroy();
  const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + GUID).digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  clients.add(new Client(socket));
});

/* ---------- rooms ---------- */
const rooms = new Map();     // code -> { code, players: [Client, Client?] }
function newCode() {
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  for (;;) { let c = ''; for (let i = 0; i < 4; i++) c += letters[crypto.randomInt(letters.length)]; if (!rooms.has(c)) return c; }
}
function roomInfo(room, client) { return { t: 'room', code: room.code, you: room.players.indexOf(client), players: room.players.map(p => p.user.name) }; }
function closeRoom(room, except) {
  if (!room || !rooms.has(room.code)) return;
  rooms.delete(room.code);
  for (const p of room.players) { p.room = null; if (p !== except) p.send({ t: 'closed' }); }
}

/* ---------- points and leaderboard ---------- */
function roundPoints() { const c = db.cfg && db.cfg.points; return c && Number.isFinite(c.roundWon) ? c.roundWon : 1; }
function leaderboard(client) {
  const rows = Object.values(db.users).filter(u => !u.pending && ((u.points || 0) + (u.mw || 0) + (u.ml || 0) + (u.rw || 0) + (u.rl || 0)) > 0)
    .map(u => ({ n: u.name, p: u.points || 0, mw: u.mw || 0, ml: u.ml || 0, rw: u.rw || 0, rl: u.rl || 0 }))
    .sort((a, b) => b.p - a.p || b.mw - a.mw || a.n.localeCompare(b.n));
  let me = null;
  if (client.user) { const i = rows.findIndex(r => r.n === client.user.name); me = { rank: i >= 0 ? i + 1 : null, points: i >= 0 ? rows[i].p : 0 }; }
  return { t: 'lb', rows: rows.slice(0, 100), me, total: rows.length };
}

/* ---------- accounts ---------- */
const NAME_RE = /^[A-Za-z0-9_]{3,16}$/;
function hashPassword(pw, salt, cb) { crypto.scrypt(pw, salt, 32, (err, key) => cb(err, key && key.toString('hex'))); }
function sanitizeProfile(p) {
  try { const s = JSON.stringify(p); if (s.length > 20000) return null; const o = JSON.parse(s); return o && typeof o === 'object' && !Array.isArray(o) ? o : null; } catch (e) { return null; }
}

class Client {
  constructor(sock) {
    this.sock = sock; this.buf = Buffer.alloc(0); this.frag = []; this.user = null; this.room = null; this.msgs = 0; this.seen = Date.now();
    sock.setNoDelay(true);
    sock.on('data', d => { this.seen = Date.now(); this.buf = Buffer.concat([this.buf, d]); if (this.buf.length > 1 << 20) return this.close(); this.parse(); });
    sock.on('close', () => this.gone()); sock.on('error', () => this.gone());
  }
  parse() {
    for (;;) {
      const b = this.buf; if (b.length < 2) return;
      const fin = !!(b[0] & 0x80), op = b[0] & 0xf, masked = !!(b[1] & 0x80);
      let len = b[1] & 0x7f, off = 2;
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (b.length < 10) return; if (b.readUInt32BE(2)) return this.close(); len = b.readUInt32BE(6); off = 10; }
      if (len > 65536 || !masked) return this.close();
      if (b.length < off + 4 + len) return;
      const mask = b.subarray(off, off + 4), payload = Buffer.from(b.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      this.buf = b.subarray(off + 4 + len);
      if (op === 8) return this.close();
      if (op === 9) { this.frame(10, payload); continue; }
      if (op === 10) continue;
      if (op === 1 || op === 0) {
        this.frag.push(payload);
        if (fin) { const text = Buffer.concat(this.frag).toString('utf8'); this.frag = []; this.message(text); }
      }
    }
  }
  frame(op, payload) {
    const len = payload.length; let h;
    if (len < 126) h = Buffer.from([0x80 | op, len]);
    else if (len < 65536) { h = Buffer.alloc(4); h[0] = 0x80 | op; h[1] = 126; h.writeUInt16BE(len, 2); }
    else { h = Buffer.alloc(10); h[0] = 0x80 | op; h[1] = 127; h.writeUInt32BE(len, 6); }
    if (this.sock.writable) this.sock.write(Buffer.concat([h, payload]));
  }
  send(o) { this.frame(1, Buffer.from(JSON.stringify(o))); }
  close() { try { this.frame(8, Buffer.alloc(0)); this.sock.end(); } catch (e) {} this.gone(); }
  gone() { if (!clients.delete(this)) return; closeRoom(this.room, this); }

  message(text) {
    if (++this.msgs > 150) return this.close();                     // more than 150 messages in one second
    let m; try { m = JSON.parse(text); } catch (e) { return; }
    if (!m || typeof m.t !== 'string') return;
    const need = () => { if (!this.user) { this.send({ t: 'err', msg: 'Please log in first.' }); return false; } return true; };
    switch (m.t) {
      case 'register': return this.register(m);
      case 'login': return this.login(m);
      case 'token': {
        const key = typeof m.token === 'string' ? db.tokens[m.token] : null, u = key && db.users[key];
        if (!u) return this.send({ t: 'auth', ok: false, error: 'Please log in again.', silent: true });
        return this.loggedIn(key, m.token);
      }
      case 'logout': if (typeof m.token === 'string') { delete db.tokens[m.token]; persist(); } return;
      case 'save': {
        if (!need()) return;
        const p = sanitizeProfile(m.profile); if (p) { this.user.profile = p; persist(); } return;
      }
      case 'cfg': {
        if (!need() || !this.user.admin) return;
        const c = sanitizeProfile(m.cfg); if (!c) return;
        db.cfg = c; persist();
        for (const o of clients) if (o !== this && o.user) o.send({ t: 'cfg', cfg: c });
        return;
      }
      case 'create': {
        if (!need()) return;
        closeRoom(this.room, this);
        const room = { code: newCode(), players: [this] }; rooms.set(room.code, room); this.room = room;
        return this.send(roomInfo(room, this));
      }
      case 'join': {
        if (!need()) return;
        const room = rooms.get(String(m.code || '').toUpperCase().trim());
        if (!room || room.players.length !== 1) return this.send({ t: 'err', msg: 'No open room with that code.' });
        if (room.players[0].user === this.user) return this.send({ t: 'err', msg: 'That is your own room. Ask a friend to join it.' });
        closeRoom(this.room, this);
        room.players.push(this); this.room = room;
        for (const p of room.players) p.send(roomInfo(room, p));
        return;
      }
      case 'leave': return closeRoom(this.room, this);
      case 'lb': return this.send(leaderboard(this));
      case 'report': { if (!need()) return; return this.report(m); }
      case 'relay': {
        const room = this.room; if (!room || room.players.length !== 2) return;
        const other = room.players[0] === this ? room.players[1] : room.players[0];
        const s = JSON.stringify(m.d); if (!s || s.length > 12000) return;
        return other.send({ t: 'peer', d: m.d });
      }
    }
  }
  /* Both phones report who won each round (and the match). Points are only given when the two reports agree. */
  report(m) {
    const room = this.room; if (!room || room.players.length !== 2) return;
    const names = room.players.map(p => p.user.name);
    const end = !!m.end, n = Number.isInteger(m.n) ? m.n : -1, mid = String(m.m || '').slice(0, 40);
    if (!names.includes(m.w) || (!end && (n < 1 || n > 20)) || !mid) return;
    room.reports = room.reports || new Map();
    const key = mid + '|' + (end ? 'end' : n);
    let r = room.reports.get(key);
    if (!r) { if (room.reports.size > 300) return; r = {}; room.reports.set(key, r); }
    const idx = room.players.indexOf(this);
    if (r.done || r['p' + idx] !== undefined) return;
    r['p' + idx] = m.w;
    if (r.p0 === undefined || r.p1 === undefined) return;
    r.done = true;
    if (r.p0 !== r.p1) return;                                         // the phones disagree: nobody gets points
    const win = room.players.find(p => p.user.name === r.p0), lose = room.players.find(p => p !== win);
    const pts = end ? 0 : roundPoints();
    if (end) { win.user.mw = (win.user.mw || 0) + 1; lose.user.ml = (lose.user.ml || 0) + 1; }
    else { win.user.rw = (win.user.rw || 0) + 1; lose.user.rl = (lose.user.rl || 0) + 1; win.user.points = (win.user.points || 0) + pts; }
    persist();
    win.send({ t: 'pts', points: win.user.points || 0, delta: pts });
    lose.send({ t: 'pts', points: lose.user.points || 0, delta: 0 });
  }
  register(m) {
    const u = String(m.u || ''), p = String(m.p || '');
    if (!NAME_RE.test(u)) return this.send({ t: 'auth', ok: false, error: 'Username: 3 to 16 letters, numbers or _' });
    if (p.length < 4 || p.length > 64) return this.send({ t: 'auth', ok: false, error: 'Password: 4 to 64 characters' });
    const key = u.toLowerCase();
    if (db.users[key]) return this.send({ t: 'auth', ok: false, error: 'That username is taken.' });
    const salt = crypto.randomBytes(16).toString('hex');
    db.users[key] = { name: u, salt, hash: '', admin: false, profile: null, pending: true };
    hashPassword(p, salt, (err, hash) => {
      if (err) { delete db.users[key]; return this.send({ t: 'auth', ok: false, error: 'Server error, try again.' }); }
      const first = Object.keys(db.users).filter(k => !db.users[k].pending).length === 0;
      Object.assign(db.users[key], { hash, admin: first || key === ADMIN_USER, profile: sanitizeProfile(m.profile) });
      delete db.users[key].pending; persist();
      this.loggedIn(key, null);
    });
  }
  login(m) {
    const key = String(m.u || '').toLowerCase(), u = NAME_RE.test(key) ? db.users[key] : null;
    const fail = () => setTimeout(() => this.send({ t: 'auth', ok: false, error: 'Wrong username or password.' }), 700);
    if (!u || u.pending) return fail();
    hashPassword(String(m.p || ''), u.salt, (err, hash) => {
      if (err || !hash || hash.length !== u.hash.length || !crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(u.hash))) return fail();
      this.loggedIn(key, null);
    });
  }
  loggedIn(key, token) {
    const u = db.users[key];
    if (ADMIN_USER && key === ADMIN_USER) u.admin = true;
    if (!token) { token = crypto.randomBytes(24).toString('hex'); db.tokens[token] = key; persist(); }
    this.user = u;
    this.send({ t: 'auth', ok: true, token, name: u.name, admin: !!u.admin, profile: u.profile, cfg: db.cfg, points: u.points || 0 });
  }
}
setInterval(() => {
  const now = Date.now();
  for (const c of clients) { c.msgs = 0; if (now - c.seen > 70000) c.close(); }
}, 1000);
setInterval(() => { for (const c of clients) c.frame(9, Buffer.alloc(0)); }, 25000);   // keeps hosting sites from dropping idle connections

server.listen(PORT, () => console.log('Pen Fight is running on port ' + PORT + '  ->  http://localhost:' + PORT));

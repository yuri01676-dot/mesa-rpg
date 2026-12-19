'use strict';
// Mesa de RPG - servidor sem dependências (só Node 18+).
// Sincroniza a mesa entre todos os aparelhos usando HTTP + Server-Sent Events.
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');

const PORT = +process.env.PORT || 3000;
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
const ENV_PIN = process.env.MASTER_PIN || '';
fs.mkdirSync(path.join(DATA, 'img'), { recursive: true });
const FILE = path.join(DATA, 'state.json');

// ---------- Banco (um arquivo JSON) ----------
let DB = { state: {}, pin: null, claims: {}, sessions: {}, rev: 0 };
try { DB = Object.assign(DB, JSON.parse(fs.readFileSync(FILE, 'utf8'))); } catch (e) {}
let saveT = null;
function persist() {
  clearTimeout(saveT);
  saveT = setTimeout(() => {
    const tmp = FILE + '.tmp';
    fs.writeFile(tmp, JSON.stringify(DB), err => { if (!err) fs.rename(tmp, FILE, () => {}); });
  }, 400);
}
const isFresh = () => !Object.keys(DB.state).length;

// ---------- Regras ----------
const SHARED = ['map','tokens','log','fichas','g','gc','go','tn','ti','bgc','mapImg','imgs','req','turn','world','here',
  'seed2','seed3','seed4','lore','rc','rx','cx','boss','loc','locp','next','enc','notes'];
const SECRET = ['notes', 'next', 'enc'];                       // o jogador nunca recebe
const PLAYER_KEYS = ['fichas', 'tokens', 'boss', 'world', 'log', 'req', 'turn'];
const OTHER_FICHA_OK = ['inv','xp','xm','l','hm','hp','mm','mp','pts','ouro','init','ok','cd'];

const hashPin = (p, salt) => crypto.scryptSync(String(p), salt, 32).toString('hex');
const hasPin = () => !!(ENV_PIN || DB.pin);
function checkPin(p) {
  p = String(p || '');
  if (ENV_PIN) { const a = Buffer.from(p), b = Buffer.from(ENV_PIN); return a.length === b.length && crypto.timingSafeEqual(a, b); }
  if (!DB.pin) return false;
  const a = Buffer.from(hashPin(p, DB.pin.s)), b = Buffer.from(DB.pin.h);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const fails = {};   // anti força-bruta por IP
function ipOf(req) { return ((req.headers['x-forwarded-for'] || '').split(',')[0] || req.socket.remoteAddress || '?').trim(); }
function blocked(ip) { const f = fails[ip]; return f && f.n >= 5 && Date.now() < f.until; }
function fail(ip) { const f = fails[ip] = fails[ip] || { n: 0, until: 0 }; f.n++; if (f.n >= 5) f.until = Date.now() + 60000; }

const diffKeys = (a, b) => { a = a || {}; b = b || {}; return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(k => JSON.stringify(a[k]) !== JSON.stringify(b[k])); };

// Retorna true se a operação é permitida para a sessão
function allowed(sess, op) {
  if (!SHARED.includes(op.k)) return false;
  if (sess.role === 'mestre') return true;
  if (!PLAYER_KEYS.includes(op.k)) return false;
  const hero = sess.hero;
  if (op.k === 'log') return Array.isArray(op.logAdd);
  if (op.k === 'turn') {            // o jogador só pode passar o turno quando for a vez do seu herói
    const cur = DB.state.turn, v = op.v, me = (DB.state.fichas || [])[hero];
    if (!cur || !v || !me || !Array.isArray(cur.o) || cur.o[cur.c] !== me.n) return false;
    if (JSON.stringify(v.o) !== JSON.stringify(cur.o)) return false;
    return (v.c === cur.c + 1 && v.r === cur.r) || (cur.c === cur.o.length - 1 && v.c === 0 && v.r === cur.r + 1);
  }
  if (op.k === 'req') return op.v == null;
  if (op.k === 'tokens') {
    if (op.i == null || !op.v) return false;
    const cur = (DB.state.tokens || [])[op.i];
    return !!cur && cur.fi === hero && op.v.fi === hero;
  }
  if (op.k === 'fichas') {
    if (op.i == null || !op.v) return false;
    if (op.i === hero) return true;
    const cur = (DB.state.fichas || [])[op.i];
    return !!cur && diffKeys(cur, op.v).every(k => OTHER_FICHA_OK.includes(k));
  }
  return true; // boss, world
}

function applyOp(op) {
  const S = DB.state;
  if (op.logAdd) { S.log = op.logAdd.map(String).concat(S.log || []).slice(0, 40); return; }
  if (op.i != null) {
    if (!Array.isArray(S[op.k])) S[op.k] = [];
    if (op.i < 0 || op.i > 2000) return;
    S[op.k][op.i] = op.v; return;
  }
  if (op.k === 'fichas' && Array.isArray(op.v) && Array.isArray(S.fichas) && op.v.length !== S.fichas.length) {
    // fichas apagadas/criadas mudam os índices: os jogadores precisam escolher de novo
    DB.claims = {};
    Object.keys(DB.sessions).forEach(t => { if (DB.sessions[t].role === 'jogador') delete DB.sessions[t]; });
    S[op.k] = op.v; kickPlayers(); return;
  }
  S[op.k] = op.v;
}

// ---------- Tempo real (SSE) ----------
const clients = new Set();
// Capítulos da crônica ainda não revelados (e o Relógio da Fome, se escondido) nunca saem do servidor para jogadores.
const pubLore = l => (l && Array.isArray(l.ch)) ? Object.assign({}, l, { fome: l.fv ? l.fome : 0, ch: l.ch.map(c => c && c.rev ? c : { t: '', x: '', rev: false }) }) : l;
const strip = o => { const c = Object.assign({}, o); SECRET.forEach(k => delete c[k]); if (c.lore) c.lore = pubLore(c.lore); return c; };
function emit(obj, skipTok) {
  const full = 'data: ' + JSON.stringify(obj) + '\n\n';
  let lite = null;
  for (const c of clients) {
    if (c.tok === skipTok) continue;
    if (obj.type === 'ops' && c.sess.role !== 'mestre') {
      lite = lite || 'data: ' + JSON.stringify(Object.assign({}, obj, { ops: obj.ops.filter(o => !SECRET.includes(o.k)).map(o => o.k === 'lore' && o.v ? Object.assign({}, o, { v: pubLore(o.v) }) : o) })) + '\n\n';
      c.res.write(lite);
    } else c.res.write(full);
  }
}
function kickPlayers() {
  for (const c of [...clients]) if (c.sess.role === 'jogador') { c.res.write('data: {"type":"kick"}\n\n'); c.res.end(); clients.delete(c); }
}
setInterval(() => { for (const c of clients) c.res.write(': ping\n\n'); }, 25000);

// ---------- HTTP ----------
const J = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
const readBody = (req, max) => new Promise((ok, no) => {
  let n = 0; const c = [];
  req.on('data', d => { n += d.length; if (n > max) { no(Object.assign(new Error('grande demais'), { code: 413 })); req.destroy(); return; } c.push(d); });
  req.on('end', () => { try { ok(JSON.parse(Buffer.concat(c).toString() || '{}')); } catch (e) { no(Object.assign(e, { code: 400 })); } });
  req.on('error', no);
});
const tokenOf = (req, url) => (req.headers.authorization || '').replace(/^Bearer /, '') || url.searchParams.get('token') || '';
const sessOf = (req, url) => DB.sessions[tokenOf(req, url)];
const newToken = () => crypto.randomBytes(24).toString('hex');
const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', svg: 'image/svg+xml', webp: 'image/webp', gif: 'image/gif' };

async function route(req, res) {
  const url = new URL(req.url, 'http://x'), p = url.pathname, ip = ipOf(req);
  res.setHeader('x-content-type-options', 'nosniff');

  if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
    return fs.readFile(path.join(__dirname, 'public', 'index.html'), (e, b) => {
      if (e) { res.writeHead(500); return res.end('index.html não encontrado'); }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' }); res.end(b);
    });
  }
  if (req.method === 'GET' && p.startsWith('/assets/')) {   // ícones e mapas da campanha (public/assets)
    const rel = p.slice(8);
    if (!/^[a-z0-9-]+(\/[a-z0-9-]+)*\.(webp|png|jpg|jpeg|svg|gif)$/.test(rel)) { res.writeHead(404); return res.end(); }
    return fs.readFile(path.join(__dirname, 'public', 'assets', rel), (e, b) => {
      if (e) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'content-type': MIME[rel.split('.').pop()], 'cache-control': 'public, max-age=86400' }); res.end(b);
    });
  }
  if (req.method === 'GET' && p === '/health') return J(res, 200, { ok: true });
  if (req.method === 'GET' && p.startsWith('/img/')) {
    const n = p.slice(5);
    if (!/^[a-f0-9]{40}\.(png|jpg|jpeg|svg|webp|gif)$/.test(n)) { res.writeHead(404); return res.end(); }
    return fs.readFile(path.join(DATA, 'img', n), (e, b) => {
      if (e) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'content-type': MIME[n.split('.')[1]], 'cache-control': 'public, max-age=31536000, immutable',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox" });
      res.end(b);
    });
  }
  if (req.method === 'GET' && p === '/api/status') {
    const dev = url.searchParams.get('device') || '';
    const f = DB.state.fichas || [];
    let mine = null; Object.keys(DB.claims).forEach(h => { if (DB.claims[h] === dev && dev) mine = +h; });
    return J(res, 200, { hasPin: hasPin(), fresh: isFresh(), mine,
      heroes: f.map((x, i) => ({ i, n: x.n, k: x.k, claimed: !!DB.claims[i] })) });
  }
  if (req.method === 'POST' && p === '/api/login') {
    if (blocked(ip)) return J(res, 429, { error: 'Muitas tentativas. Aguarde 1 minuto.' });
    const b = await readBody(req, 4096);
    if (b.role === 'mestre') {
      if (!hasPin()) {
        if (String(b.pin || '').length < 4) return J(res, 400, { error: 'O PIN precisa ter pelo menos 4 caracteres.' });
        const s = crypto.randomBytes(16).toString('hex'); DB.pin = { s, h: hashPin(b.pin, s) };
      } else if (!checkPin(b.pin)) { fail(ip); return J(res, 403, { error: 'PIN incorreto.' }); }
      const tok = newToken(); DB.sessions[tok] = { role: 'mestre', t: Date.now() }; persist();
      return J(res, 200, { token: tok, role: 'mestre' });
    }
    if (b.role === 'jogador') {
      const dev = String(b.device || ''); if (dev.length < 8) return J(res, 400, { error: 'Aparelho inválido.' });
      const f = DB.state.fichas || []; let hero = +b.hero;
      Object.keys(DB.claims).forEach(h => { if (DB.claims[h] === dev) hero = +h; });   // o aparelho já é de um herói: volta para ele
      if (!f[hero]) return J(res, 400, { error: 'Herói inexistente.' });
      if (DB.claims[hero] && DB.claims[hero] !== dev) return J(res, 409, { error: 'Este herói já está em uso por outro aparelho.' });
      DB.claims[hero] = dev;
      const tok = newToken(); DB.sessions[tok] = { role: 'jogador', hero, dev, t: Date.now() }; persist();
      return J(res, 200, { token: tok, role: 'jogador', hero });
    }
    return J(res, 400, { error: 'Papel inválido.' });
  }

  const sess = sessOf(req, url);
  if (req.method === 'GET' && p === '/events') {
    if (!sess) { res.writeHead(401); return res.end(); }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    const c = { res, sess, tok: tokenOf(req, url) }; clients.add(c);
    req.on('close', () => clients.delete(c));
    const st = sess.role === 'mestre' ? DB.state : strip(DB.state);
    return void res.write('data: ' + JSON.stringify({ type: 'snap', state: st, fresh: isFresh(), you: { role: sess.role, hero: sess.hero }, rev: DB.rev }) + '\n\n');
  }
  if (!sess) return J(res, 401, { error: 'Sessão inválida.' });

  if (req.method === 'POST' && p === '/api/ping') return J(res, 200, { ok: true });
  if (req.method === 'POST' && p === '/api/patch') {
    const b = await readBody(req, 12e6), ops = Array.isArray(b.ops) ? b.ops.slice(0, 200) : [];
    for (const o of ops) if (!o || typeof o.k !== 'string' || !allowed(sess, o)) return J(res, 403, { error: 'Ação não permitida.', k: o && o.k });
    ops.forEach(applyOp); DB.rev++; persist();
    emit({ type: 'ops', ops, rev: DB.rev }, tokenOf(req, url));
    return J(res, 200, { ok: true, rev: DB.rev });
  }
  if (req.method === 'POST' && p === '/api/msg') {
    const m = (await readBody(req, 20000)).m || {};
    const ok = m.t === 'roll' || (sess.role === 'mestre' && (m.t === 'req' || m.t === 'here')) || (m.t === 'req' && m.r == null);
    if (!ok) return J(res, 403, { error: 'Mensagem não permitida.' });
    emit({ type: 'msg', m }, tokenOf(req, url)); return J(res, 200, { ok: true });
  }
  if (req.method === 'POST' && p === '/api/img') {
    const m = /^data:(image\/(png|jpeg|svg\+xml|webp|gif))(;base64)?,([\s\S]*)$/.exec((await readBody(req, 9e6)).data || '');
    if (!m) return J(res, 400, { error: 'Imagem inválida.' });
    const buf = m[3] ? Buffer.from(m[4], 'base64') : Buffer.from(decodeURIComponent(m[4]));
    const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/svg+xml': 'svg', 'image/webp': 'webp', 'image/gif': 'gif' }[m[1]];
    const name = crypto.createHash('sha1').update(buf).digest('hex') + '.' + ext;
    fs.writeFileSync(path.join(DATA, 'img', name), buf);
    return J(res, 200, { url: '/img/' + name });
  }

  // ---- só mestre ----
  if (sess.role !== 'mestre') return J(res, 403, { error: 'Só o mestre.' });
  if (req.method === 'POST' && p === '/api/release') {
    const h = String((await readBody(req, 1000)).hero);
    delete DB.claims[h];
    Object.keys(DB.sessions).forEach(t => { if (DB.sessions[t].role === 'jogador' && String(DB.sessions[t].hero) === h) delete DB.sessions[t]; });
    for (const c of [...clients]) if (c.sess.role === 'jogador' && String(c.sess.hero) === h) { c.res.write('data: {"type":"kick"}\n\n'); c.res.end(); clients.delete(c); }
    persist(); return J(res, 200, { ok: true });
  }
  if (req.method === 'POST' && p === '/api/logout') { delete DB.sessions[tokenOf(req, url)]; persist(); return J(res, 200, { ok: true }); }
  if (req.method === 'POST' && p === '/api/pin') {
    if (ENV_PIN) return J(res, 400, { error: 'O PIN é definido pela variável MASTER_PIN do servidor.' });
    const b = await readBody(req, 1000); if (String(b.pin || '').length < 4) return J(res, 400, { error: 'Mínimo 4 caracteres.' });
    const s = crypto.randomBytes(16).toString('hex'); DB.pin = { s, h: hashPin(b.pin, s) }; persist(); return J(res, 200, { ok: true });
  }
  if (req.method === 'GET' && p === '/api/backup') {
    res.writeHead(200, { 'content-type': 'application/json', 'content-disposition': 'attachment; filename="mesa-rpg-backup.json"' });
    return void res.end(JSON.stringify({ state: DB.state }));
  }
  if (req.method === 'POST' && p === '/api/restore') {
    const b = await readBody(req, 40e6);
    if (!b.state || typeof b.state !== 'object') return J(res, 400, { error: 'Backup inválido.' });
    DB.state = {}; SHARED.forEach(k => { if (b.state[k] !== undefined) DB.state[k] = b.state[k]; });
    DB.rev++; persist();
    for (const c of clients) c.res.write('data: ' + JSON.stringify({ type: 'snap', state: c.sess.role === 'mestre' ? DB.state : strip(DB.state), fresh: false, you: { role: c.sess.role, hero: c.sess.hero }, rev: DB.rev }) + '\n\n');
    return J(res, 200, { ok: true });
  }
  J(res, 404, { error: 'Não encontrado.' });
}

http.createServer((req, res) => {
  route(req, res).catch(e => { if (!res.headersSent) J(res, e.code || 500, { error: e.message }); else res.end(); });
}).listen(PORT, () => console.log('Mesa de RPG rodando na porta ' + PORT + (ENV_PIN ? ' (PIN do mestre vindo de MASTER_PIN)' : '')));

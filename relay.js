// GRunner voice: accounts + servers with voice channels (HTTP :9989) and Opus relay (UDP :9988).
// UDP client -> server: 1 JOIN [id u32][roomLen u8][room][nameLen u8][name][tokLen u8][token]
//   room = "<serverId>/<channelId>", token = account token (checked: account is a member of the server)
//   2 AUDIO [id u32][seq u16][opus]  3 PING [id u32]  4 LEAVE [id u32]  6 CHAT [id u32][utf8 text]
// UDP server -> client: 6 CHAT [nameLen u8][name][utf8 text] (also replays the last messages of the room on JOIN)
// UDP server -> client: 2 AUDIO, 3 PONG, 5 ROSTER [n u8]{[id u32][len u8][name][secsInChannel u32]}, 7 ERROR [code u8] (1 = no access)
const dgram = require("dgram"), http = require("http"), crypto = require("crypto"), fs = require("fs");
const UDP_PORT = 9988, HTTP_PORT = 9989, TIMEOUT = 15000, DB = (process.env.DATA_DIR || "/app/data") + "/db.json";

// ---------- storage ----------
let db = { accounts: {}, servers: {} };
try { db = JSON.parse(fs.readFileSync(DB, "utf8")); } catch {}
let saveTimer = null;
const save = () => { clearTimeout(saveTimer); saveTimer = setTimeout(() => fs.writeFileSync(DB + ".tmp", JSON.stringify(db)) || fs.renameSync(DB + ".tmp", DB), 200); };
const rid = n => crypto.randomBytes(n).toString("hex");
const hash = (pass, salt) => crypto.scryptSync(pass, salt, 32).toString("hex");
const byToken = t => t && Object.values(db.accounts).find(a => a.token === t && !a.banned);
const key = nick => nick.trim().toLowerCase();

// ---------- UDP voice ----------
const sock = dgram.createSocket("udp4");
const clients = new Map(); // id -> {addr, port, room, name, seen, tokens}
const history = new Map(); // room -> [Buffer] last chat packets
const chatPacket = (name, text) => { const n = Buffer.from(name).subarray(0, 32); return Buffer.concat([Buffer.from([6, n.length]), n, Buffer.from(text).subarray(0, 600)]); };
const members = room => [...clients.entries()].filter(([, c]) => c.room === room);

function roster(room) {
  const list = members(room);
  if (!list.length) return;
  const parts = [Buffer.from([5, Math.min(list.length, 255)])];
  for (const [id, c] of list) {
    const n = Buffer.from(c.name).subarray(0, 32), h = Buffer.alloc(5), t = Buffer.alloc(4);
    h.writeUInt32BE(id, 0); h[4] = n.length; t.writeUInt32BE(Math.floor((Date.now() - c.joined) / 1000), 0); parts.push(h, n, t);
  }
  const buf = Buffer.concat(parts);
  for (const [, c] of list) sock.send(buf, c.port, c.addr);
}

sock.on("message", (m, r) => {
  if (m.length < 5) return;
  const type = m[0], id = m.readUInt32BE(1);
  const c = clients.get(id);
  if (c && (c.addr !== r.address || c.port !== r.port) && type !== 1) return;
  if (type === 1) {
    let o = 5;
    const rl = m[o++]; const room = m.subarray(o, o + rl).toString(); o += rl;
    const nl = m[o++] ?? 0; o += nl;
    const tl = m[o++] ?? 0; const token = m.subarray(o, o + tl).toString();
    const acc = byToken(token), [sid, cid] = room.split("/"), srv = db.servers[sid];
    if (!acc || !srv || !srv.members.includes(key(acc.nick)) || !srv.channels.some(ch => ch.id === cid)) {
      return sock.send(Buffer.from([7, 1]), r.port, r.address);
    }
    const old = c?.room;
    clients.set(id, { addr: r.address, port: r.port, room, name: acc.nick, seen: Date.now(), tokens: 100, joined: c && c.room === room ? c.joined : Date.now() });
    roster(room); if (old && old !== room) roster(old);
    if (old !== room) for (const pkt of history.get(room) || []) sock.send(pkt, r.port, r.address);
  } else if (!c) {
    return;
  } else if (type === 2) {
    c.seen = Date.now();
    if (m.length > 1400 || --c.tokens < 0 || (db.muted || []).includes(key(c.name))) return;
    for (const [oid, o] of clients) if (oid !== id && o.room === c.room) sock.send(m, o.port, o.addr);
  } else if (type === 3) {
    c.seen = Date.now(); sock.send(m, r.port, r.address);
  } else if (type === 6) {
    c.seen = Date.now();
    const now = Date.now();
    if (now - (c.lastChat || 0) < 400 || m.length > 1200) return;
    c.lastChat = now;
    const text = m.subarray(5).toString().trim();
    if (!text) return;
    const pkt = chatPacket(c.name, text);
    const h = history.get(c.room) || []; h.push(pkt); if (h.length > 30) h.shift(); history.set(c.room, h);
    for (const [, o] of clients) if (o.room === c.room) sock.send(pkt, o.port, o.addr);
  } else if (type === 8) {
    // DM: [8][id u32][target u32][utf8] -> target gets [8][nameLen][name][text]
    c.seen = Date.now();
    const now = Date.now();
    if (now - (c.lastChat || 0) < 400 || m.length > 1200 || m.length < 10) return;
    c.lastChat = now;
    const t = clients.get(m.readUInt32LE(5)), text = m.subarray(9).toString().trim();
    if (!t || !text) return;
    const pkt = chatPacket(c.name, text); pkt[0] = 8;
    sock.send(pkt, t.port, t.addr);
  } else if (type === 4) {
    clients.delete(id); roster(c.room);
  }
});

setInterval(() => {
  const now = Date.now(), changed = new Set();
  for (const [id, c] of clients) {
    c.tokens = Math.min(c.tokens + 60, 120);
    if (now - c.seen > TIMEOUT) { clients.delete(id); changed.add(c.room); }
  }
  changed.forEach(roster);
}, 1000);
sock.bind(UDP_PORT);

// ---------- HTTP API ----------
// TeamSpeak-style: the host IS the server. One shared server "main", every account is in it.
// Admin = ADMIN env nick, else the first registered account. Anyone creates channels; creator or admin deletes.
const SERVER_NAME = process.env.SERVER_NAME || "GRunner";
// Master token: whoever enters it in GRunner becomes admin. MASTER_TOKEN env, else generated once and kept in data/.
if (!process.env.MASTER_TOKEN && !db.master) { db.master = rid(16); save(); }
const MASTER = process.env.MASTER_TOKEN || db.master;
try { fs.writeFileSync((process.env.DATA_DIR || "/app/data") + "/master-token.txt", MASTER + "\n", { mode: 0o600 }); } catch {}
console.log("master token: see data/master-token.txt");
const isAdmin = me => key(me.nick) === key(process.env.ADMIN || "") || db.admin === key(me.nick) || (db.admins || []).includes(key(me.nick));
function main(me) {
  if (!db.servers.main) { db.servers.main = { id: "main", name: SERVER_NAME, code: "", owner: "", members: [], channels: [{ id: rid(3), name: "Общий" }, { id: rid(3), name: "Игра" }] }; save(); }
  const s = db.servers.main; s.name = SERVER_NAME;
  if (!db.admin && Object.keys(db.accounts).length) { db.admin = Object.keys(db.accounts)[0]; save(); }
  if (me && !s.members.includes(key(me.nick))) { s.members.push(key(me.nick)); save(); }
  return s;
}
const view = (s, me) => ({
  id: s.id, name: s.name, code: s.code, owner: s.id === "main" ? isAdmin(me) : s.owner === key(me.nick),
  channels: s.channels.map(ch => ({ id: ch.id, name: ch.name, mine: ch.by === key(me.nick) || isAdmin(me),
    members: members(`${s.id}/${ch.id}`).map(([, c]) => c.name) })),
});
const hits = new Map(); // ip -> [count, resetAt] — от перебора паролей

const api = {
  "POST /register": ({ nick, pass }) => {
    nick = String(nick || "").trim(); pass = String(pass || "");
    if (nick.length < 2 || nick.length > 24) return [400, "Ник: от 2 до 24 символов"];
    if (pass.length < 4) return [400, "Пароль: минимум 4 символа"];
    if (db.accounts[key(nick)]) return [409, "Такой ник уже занят"];
    const salt = rid(8), token = rid(24);
    db.accounts[key(nick)] = { nick, salt, hash: hash(pass, salt), token }; save();
    return [200, { nick, token }];
  },
  "POST /login": ({ nick, pass }) => {
    const a = db.accounts[key(String(nick || ""))];
    if (!a || hash(String(pass || ""), a.salt) !== a.hash) return [401, "Неверный ник или пароль"];
    if (a.banned) return [403, "Профиль заблокирован на этом сервере"];
    return [200, { nick: a.nick, token: a.token }];
  },
  "GET /me": (_, me) => [200, { nick: me.nick, name: SERVER_NAME, servers: [view(main(me), me)] }],
  "POST /admin/claim": ({ token }, me) => {
    const a = Buffer.from(String(token || "")), b = Buffer.from(MASTER);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return [403, "Неверный мастер-токен"];
    db.admins = db.admins || []; if (!db.admins.includes(key(me.nick))) db.admins.push(key(me.nick)); save();
    return [200, view(main(me), me)];
  },
  // ---- admin (master token holders) ----
  "GET /admin/users": (_, me) => {
    if (!isAdmin(me)) return [403, "Нужны права админа"];
    const online = new Set([...clients.values()].map(c => key(c.name)));
    return [200, Object.values(db.accounts).map(a => ({ nick: a.nick, admin: isAdmin(a), banned: !!a.banned, muted: (db.muted || []).includes(key(a.nick)), online: online.has(key(a.nick)), me: key(a.nick) === key(me.nick) }))
      .sort((x, y) => x.nick.localeCompare(y.nick))];
  },
  "POST /admin/ban": ({ nick, banned }, me) => {
    if (!isAdmin(me)) return [403, "Нужны права админа"];
    const a = db.accounts[key(String(nick || ""))]; if (!a) return [404, "Профиль не найден"];
    if (key(a.nick) === key(me.nick)) return [400, "Нельзя заблокировать себя"];
    a.banned = !!banned;
    if (a.banned) { a.token = rid(24); for (const [id, c] of clients) if (key(c.name) === key(a.nick)) { clients.delete(id); roster(c.room); } }
    save(); return [200, {}];
  },
  "POST /admin/password": ({ nick }, me) => {
    if (!isAdmin(me)) return [403, "Нужны права админа"];
    const a = db.accounts[key(String(nick || ""))]; if (!a) return [404, "Профиль не найден"];
    const pass = rid(4); a.salt = rid(8); a.hash = hash(pass, a.salt);
    if (key(a.nick) !== key(me.nick)) a.token = rid(24); // others are signed out, you stay signed in
    save(); return [200, { pass }];
  },
  "POST /admin/kick": ({ nick }, me) => {
    if (!isAdmin(me)) return [403, "Нужны права админа"];
    for (const [id, c] of clients) if (key(c.name) === key(String(nick || ""))) { sock.send(Buffer.from([7, 2]), c.port, c.addr); clients.delete(id); roster(c.room); }
    return [200, {}];
  },
  "POST /admin/mute": ({ nick, muted }, me) => {
    if (!isAdmin(me)) return [403, "Нужны права админа"];
    const k = key(String(nick || "")); db.muted = (db.muted || []).filter(x => x !== k); if (muted) db.muted.push(k);
    save(); return [200, {}];
  },
  "POST /password": ({ old, pass }, me) => {
    const a = db.accounts[key(me.nick)]; pass = String(pass || "");
    if (hash(String(old || ""), a.salt) !== a.hash) return [403, "Неверный текущий пароль"];
    if (pass.length < 4) return [400, "Пароль: минимум 4 символа"];
    a.salt = rid(8); a.hash = hash(pass, a.salt); save(); return [200, {}];
  },
  "GET /info": () => [200, { name: SERVER_NAME, accounts: Object.keys(db.accounts).length }],
  "POST /servers": ({ name }, me) => {
    name = String(name || "").trim();
    if (!name || name.length > 40) return [400, "Название: от 1 до 40 символов"];
    const id = rid(4), code = rid(3).toUpperCase();
    db.servers[id] = { id, name, code, owner: key(me.nick), members: [key(me.nick)], channels: [{ id: rid(3), name: "Общий" }, { id: rid(3), name: "Игра" }] };
    save(); return [200, view(db.servers[id], me)];
  },
  "POST /servers/join": ({ code }, me) => {
    const s = Object.values(db.servers).find(x => x.code === String(code || "").trim().toUpperCase());
    if (!s) return [404, "Сервер с таким кодом не найден"];
    if (!s.members.includes(key(me.nick))) { s.members.push(key(me.nick)); save(); }
    return [200, view(s, me)];
  },
  "POST /servers/leave": ({ id }, me) => {
    const s = db.servers[id]; if (!s) return [404, "Сервер не найден"];
    if (s.owner === key(me.nick)) delete db.servers[id];
    else s.members = s.members.filter(n => n !== key(me.nick));
    save(); return [200, {}];
  },
  "POST /channels": ({ server, name }, me) => {
    const s = db.servers[server]; name = String(name || "").trim();
    if (!s || !s.members.includes(key(me.nick))) return [403, "Нет доступа к серверу"];
    if (!name || name.length > 32) return [400, "Название: от 1 до 32 символов"];
    if (s.channels.length >= 50) return [400, "Слишком много каналов"];
    s.channels.push({ id: rid(3), name, by: key(me.nick) }); save(); return [200, view(s, me)];
  },
  "POST /channels/delete": ({ server, id }, me) => {
    const s = db.servers[server], ch = s && s.channels.find(c => c.id === id);
    if (!ch) return [404, "Канал не найден"];
    if (!(ch.by === key(me.nick) || isAdmin(me) || (s.id !== "main" && s.owner === key(me.nick)))) return [403, "Канал удаляет его создатель или админ"];
    s.channels = s.channels.filter(c => c.id !== id); save(); return [200, view(s, me)];
  },
};

http.createServer((req, res) => {
  // GRunner updates: static files from data/grunner (latest.json + zeithub.grunner.exe), no auth
  const um = /^\/grunner\/(latest\.json|zeithub\.grunner\.exe)$/.exec(req.url.split("?")[0]);
  if (req.method === "GET" && um) {
    const f = (process.env.DATA_DIR || "/app/data") + "/grunner/" + um[1];
    return fs.stat(f, (err, st) => {
      if (err) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { "content-type": um[1].endsWith(".json") ? "application/json" : "application/octet-stream", "content-length": st.size, "cache-control": "no-cache" });
      fs.createReadStream(f).pipe(res);
    });
  }
  const send = (code, body) => { res.writeHead(code, { "content-type": "application/json; charset=utf-8" }); res.end(JSON.stringify(typeof body === "string" ? { error: body } : body)); };
  const ip = req.socket.remoteAddress, now = Date.now(), h = hits.get(ip) || [0, now + 60000];
  if (now > h[1]) { h[0] = 0; h[1] = now + 60000; }
  if (++h[0] > 120) return send(429, "Слишком много запросов, подождите минуту");
  hits.set(ip, h);
  const fn = api[`${req.method} ${req.url.split("?")[0]}`];
  if (!fn) return send(404, "Not found");
  let raw = "";
  req.on("data", d => { raw += d; if (raw.length > 4096) req.destroy(); });
  req.on("end", () => {
    let body = {}; try { body = raw ? JSON.parse(raw) : {}; } catch { return send(400, "Bad JSON"); }
    const needAuth = !["/register", "/login", "/info"].includes(req.url.split("?")[0]);
    const me = byToken((req.headers.authorization || "").replace("Bearer ", ""));
    if (needAuth && !me) return send(401, "Войдите в профиль заново");
    try { const [code, out] = fn(body, me); send(code, out); } catch (e) { send(500, "Ошибка сервера"); }
  });
}).listen(HTTP_PORT, () => console.log("voice relay udp", UDP_PORT, "http", HTTP_PORT));

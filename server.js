const path = require('path');
const http = require('http');
const express = require('express');
const { WebSocketServer } = require('ws');
const S = require('./public/sim.js');
const { TILE, MW, MH, DT, TANK_R } = S;

const PORT = process.env.PORT || 3000;
const app = express();
app.use(express.static(path.join(__dirname, 'public')));
app.get('/health', (req, res) => res.send('ok'));
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

// ---------- world ----------
const map = S.genMap((Math.random() * 1e9) | 0);
const brickHp = new Uint8Array(MW * MH);
for (let i = 0; i < map.length; i++) if (map[i] === 2) brickHp[i] = 3;

const spawnCells = [];
for (let y = 1; y < MH - 1; y++) for (let x = 1; x < MW - 1; x++) {
  let ok = true;
  for (let dy = -1; dy <= 1 && ok; dy++) for (let dx = -1; dx <= 1; dx++) if (map[(y + dy) * MW + x + dx] !== 0) { ok = false; break; }
  if (ok) spawnCells.push([x * TILE + TILE / 2, y * TILE + TILE / 2]);
}

const WLIST = ['cannon', 'minigun', 'shotgun', 'rockets', 'laser', 'railgun', 'mines'];
const WEAPONS = {
  cannon:  { cd: 0.55, speed: 560, dmg: 34, n: 1, spread: 0,    life: 1.6, type: 'cannon' },
  minigun: { cd: 0.10, speed: 620, dmg: 7,  n: 1, spread: 0.08, life: 1.2, type: 'minigun' },
  shotgun: { cd: 0.85, speed: 520, dmg: 11, n: 5, spread: 0.40, life: 0.55, type: 'shotgun' },
  rockets: { cd: 1.00, speed: 380, dmg: 48, n: 1, spread: 0,    life: 5.0, type: 'rocket' },
  laser:   { cd: 0.20, speed: 800, dmg: 25, n: 1, spread: 0,    life: 1.0, type: 'laser' },
  railgun: { cd: 1.50, speed: 1000, dmg: 100, n: 1, spread: 0,   life: 2.0, type: 'railgun' },
  mines:   { cd: 2.00, speed: 0, dmg: 50, n: 1, spread: 0,    life: 10.0, type: 'mine' }
};
const MAX_HP = 100, RESPAWN = 3, INVUL = 2, MUZZLE = 34;

const players = new Map();
let bullets = [], events = [], nextId = 1, bid = 1;
const now = () => Date.now() / 1000;

function send(ws, o) { if (ws.readyState === 1) ws.send(typeof o === 'string' ? o : JSON.stringify(o)); }
function broadcast(o) { const s = JSON.stringify(o); for (const p of wss.clients) send(p, s); }
function roster() { return [...players.values()].map(p => [p.id, p.name, p.hue]); }

function spawn(p) {
  let best = null, bestD = -1;
  for (let i = 0; i < 12; i++) {
    const c = spawnCells[(Math.random() * spawnCells.length) | 0];
    let d = 1e9;
    for (const o of players.values()) if (o !== p && o.alive) d = Math.min(d, Math.hypot(o.x - c[0], o.y - c[1]));
    if (d > bestD) { bestD = d; best = c; }
  }
  p.x = best[0]; p.y = best[1];
  p.hull = Math.random() * Math.PI * 2; p.turret = p.hull;
  p.hp = MAX_HP; p.alive = true; p.invulUntil = now() + INVUL; p.fire = false;
}

// ---------- networking ----------
wss.on('connection', (ws) => {
  const id = nextId++;
  ws.pid = id;
  send(ws, { t: 'welcome', id, map: Array.from(map), roster: roster() });

  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    let p = players.get(id);

    if (m.t === 'join' && !p) {
      p = { id, name: String(m.name || 'Tank').slice(0, 14), hue: ((id - 1) * 53) % 360,
            w: Math.max(0, WLIST.indexOf(m.weapon)), kills: 0, deaths: 0, lastSeq: 0,
            nextFire: 0, respawnAt: 0, x: 0, y: 0, hull: 0, turret: 0, hp: MAX_HP, alive: false, fire: false, invulUntil: 0 };
      players.set(id, p);
      spawn(p);
      broadcast({ t: 'roster', list: roster() });
    } else if (!p) return;
    else if (m.t === 'in') {
      if (typeof m.seq !== 'number' || m.seq <= p.lastSeq) return;
      p.lastSeq = m.seq;
      if (!p.alive) { p.fire = false; return; }
      S.stepTank(map, p, { mx: +m.mx || 0, my: +m.my || 0, aim: +m.aim || 0 });
      p.fire = !!m.fire;
    } else if (m.t === 'weapon') {
      const w = WLIST.indexOf(m.w); if (w >= 0) p.w = w;
    }
  });

  ws.on('close', () => {
    if (players.delete(id)) broadcast({ t: 'roster', list: roster() });
  });
});

// ---------- game loop ----------
function shoot(p, t) {
  const w = WEAPONS[WLIST[p.w]];
  p.nextFire = t + w.cd;
  for (let i = 0; i < w.n; i++) {
    const off = w.n > 1 ? (i / (w.n - 1) - 0.5) * w.spread : (Math.random() - 0.5) * w.spread;
    const a = p.turret + off;
    const isMine = w.type === 'mine';
    bullets.push({
      id: bid++, x: isMine ? p.x : p.x + Math.cos(p.turret) * MUZZLE,
      y: isMine ? p.y : p.y + Math.sin(p.turret) * MUZZLE,
      vx: Math.cos(a) * w.speed, vy: Math.sin(a) * w.speed, speed: w.speed,
      owner: p.id, dmg: w.dmg, life: w.life, type: w.type,
      armAt: isMine ? t + 0.75 : 0
    });
  }
}

function hitTile(tx, ty, x, y) {
  const i = ty * MW + tx;
  if (tx >= 0 && ty >= 0 && tx < MW && ty < MH && (map[i] === 2 || map[i] === 3)) {
    brickHp[i]--;
    const old = map[i];
    if (brickHp[i] <= 0) map[i] = 0; else if (brickHp[i] === 1) map[i] = 3;
    if (map[i] !== old) events.push({ k: 'tile', i, v: map[i] });
  }
  events.push({ k: 'hit', x, y });
}

function tick() {
  const t = now();

  for (const p of players.values()) {
    if (!p.alive && t >= p.respawnAt) spawn(p);
    if (p.alive && p.fire && t >= p.nextFire) shoot(p, t);
  }

  for (const b of bullets) {
    if (b.type === 'mine') {
      if (b.armAt <= t) {
        for (const p of players.values()) {
          if (!p.alive || p.id === b.owner || t < p.invulUntil) continue;
          if (Math.hypot(p.x - b.x, p.y - b.y) < TANK_R + 10) {
            p.hp -= b.dmg; b.life = 0;
            events.push({ k: 'boom', x: b.x, y: b.y });
            if (p.hp <= 0) {
              p.alive = false; p.fire = false; p.deaths++; p.respawnAt = t + RESPAWN;
              const killer = players.get(b.owner); if (killer) killer.kills++;
            }
            break;
          }
        }
      }
      b.life -= DT;
      continue;
    }

    const steps = Math.ceil((b.speed * DT) / 10);
    for (let s = 0; s < steps && b.life > 0; s++) {
      b.x += (b.vx * DT) / steps; b.y += (b.vy * DT) / steps;
      const tx = Math.floor(b.x / TILE), ty = Math.floor(b.y / TILE);
      if (S.solidAt(map, tx, ty)) { hitTile(tx, ty, b.x, b.y); b.life = 0; break; }
      for (const p of players.values()) {
        if (!p.alive || p.id === b.owner || t < p.invulUntil) continue;
        if (Math.hypot(p.x - b.x, p.y - b.y) < TANK_R + 4) {
          p.hp -= b.dmg; b.life = 0; events.push({ k: 'hit', x: b.x, y: b.y });
          if (p.hp <= 0) {
            p.alive = false; p.fire = false; p.deaths++; p.respawnAt = t + RESPAWN;
            const killer = players.get(b.owner); if (killer) killer.kills++;
            events.push({ k: 'boom', x: p.x, y: p.y });
          }
          break;
        }
      }
    }
    b.life -= DT;
  }
  bullets = bullets.filter(b => b.life > 0);

  if (wss.clients.size) {
    const snap = {
      t: 's',
      p: [...players.values()].map(p => [p.id, +p.x.toFixed(2), +p.y.toFixed(2), +p.hull.toFixed(3), +p.turret.toFixed(3),
        p.hp, p.alive ? 1 : 0, p.kills, p.deaths, p.lastSeq, p.w, t < p.invulUntil ? 1 : 0]),
      b: bullets.map(b => [b.id, +b.x.toFixed(1), +b.y.toFixed(1), +b.vx.toFixed(1), +b.vy.toFixed(1), b.type]),
      e: events,
    };
    broadcast(snap);
  }
  events = [];
}
setInterval(tick, 1000 * DT);

server.listen(PORT, () => console.log('Awesome Tanks MP listening on :' + PORT));

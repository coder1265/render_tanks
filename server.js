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
const tileHp = new Uint8Array(MW * MH);
for (let i = 0; i < map.length; i++) {
  if (map[i] === 2) tileHp[i] = 2;
  else if (map[i] === 4) tileHp[i] = 4;
  else if (map[i] === 6) tileHp[i] = 3;
}

const spawnCells = [];
for (let y = 1; y < MH - 1; y++) for (let x = 1; x < MW - 1; x++) {
  let ok = true;
  for (let dy = -1; dy <= 1 && ok; dy++) for (let dx = -1; dx <= 1; dx++) if (map[(y + dy) * MW + x + dx] !== 0) { ok = false; break; }
  if (ok) spawnCells.push([x * TILE + TILE / 2, y * TILE + TILE / 2]);
}

const WLIST = ['cannon', 'minigun', 'shotgun', 'rockets', 'laser', 'railgun', 'mines', 'ricochet', 'flamethrower'];
const WEAPONS = {
  cannon:  { cd: 0.55, speed: 560, dmg: 34, n: 1, spread: 0,    life: 1.6, type: 'cannon', moveSpeed: 205 },
  minigun: { cd: 0.10, speed: 620, dmg: 7,  n: 1, spread: 0.08, life: 1.2, type: 'minigun', moveSpeed: 190 },
  shotgun: { cd: 0.85, speed: 520, dmg: 11, n: 5, spread: 0.40, life: 0.55, type: 'shotgun', moveSpeed: 180 },
  rockets: { cd: 1.00, speed: 260, dmg: 200, n: 1, spread: 0,    life: 5.0, type: 'rocket', moveSpeed: 165 },
  laser:   { cd: 0.20, speed: 800, dmg: 25, n: 1, spread: 0,    life: 1.0, type: 'laser', moveSpeed: 185 },
  railgun: { cd: 1.50, speed: 1000, dmg: 90, n: 1, spread: 0,   life: 2.0, type: 'railgun', moveSpeed: 140 },
  mines:   { cd: 2.00, speed: 0, dmg: 50, n: 1, spread: 0,    life: 10.0, type: 'mine', moveSpeed: 110 },
  ricochet: { cd: 0.65, speed: 560, dmg: 28, n: 1, spread: 0, life: 4.0, type: 'ricochet', moveSpeed: 170, bounces: 3 },
  flamethrower: { cd: 0.14, speed: 260, dmg: 6, n: 3, spread: 0.65, life: 0.4, type: 'flame', moveSpeed: 155 }
};
const MAX_HP = 100, RESPAWN = 3, INVUL = 2, MUZZLE = 34;
const PICKUP_AMOUNT = 30, FREEZE_DURATION = 3;
const AMMO_CAPACITY = {
  cannon: 80, minigun: 200, shotgun: 50, rockets: 10,
  laser: 20, railgun: 10, mines: 50, ricochet: 40, flamethrower: 100
};
const MAX_OBJECT_HP = { barrel: 50, crate: 100 };

const players = new Map();
let bullets = [], events = [], nextId = 1, bid = 1;
const now = () => Date.now() / 1000;

const objects = [];
let objectId = 1;
for (let i = 0; i < 18; i++) {
  if (!spawnCells.length) break;
  const c = spawnCells[(Math.random() * spawnCells.length) | 0];
  const tx = Math.floor(c[0] / TILE), ty = Math.floor(c[1] / TILE);
  if (spawnCells.some(([x, y]) => Math.hypot(x - c[0], y - c[1]) < 120)) {
    const type = i % 3 === 0 ? 'barrel' : 'crate';
    objects.push({ id: objectId++, x: c[0], y: c[1], tx, ty, type,
      hp: MAX_OBJECT_HP[type], maxHp: MAX_OBJECT_HP[type],
      alive: true, respawnAt: 0 });
  }
  if (objects.length >= 14) break;
}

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
  p.hp = MAX_HP; p.alive = true; p.invulUntil = now() + INVUL; p.frozenUntil = 0;
  p.guidedRocketId = null; p.guidedAim = p.turret; p.fire = false;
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
            ammo: WLIST.map(w => AMMO_CAPACITY[w]),
            nextFire: 0, respawnAt: 0, x: 0, y: 0, hull: 0, turret: 0, hp: MAX_HP, alive: false,
            fire: false, invulUntil: 0, frozenUntil: 0, guidedRocketId: null, guidedAim: 0 };
      players.set(id, p);
      spawn(p);
      broadcast({ t: 'roster', list: roster() });
    } else if (!p) return;
    else if (m.t === 'in') {
      if (typeof m.seq !== 'number' || m.seq <= p.lastSeq) return;
      p.lastSeq = m.seq;
      if (!p.alive) { p.fire = false; return; }
      if (now() < p.frozenUntil) { p.fire = false; return; }
      const aim = +m.aim || 0;
      const guidedRocket = bullets.find(b => b.id === p.guidedRocketId && b.type === 'rocket');
      if (guidedRocket) {
        p.guidedAim = aim;
        S.stepTank(map, p, { mx: 0, my: 0, aim }, WEAPONS[WLIST[p.w]].moveSpeed);
        p.fire = false;
      } else {
        S.stepTank(map, p, { mx: +m.mx || 0, my: +m.my || 0, aim }, WEAPONS[WLIST[p.w]].moveSpeed);
        for (const o of objects) {
          if (!o.alive) continue;
          const dx = p.x - o.x, dy = p.y - o.y, d = Math.hypot(dx, dy);
          const radius = TANK_R + 20;
          if (d < radius) {
            if (d > 0.001) { const k = (radius - d) / d; p.x += dx * k; p.y += dy * k; }
            else p.y -= radius;
          }
        }
        p.fire = !!m.fire;
      }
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
  if (p.ammo[p.w] < 1) return;
  p.ammo[p.w] = Math.max(0, p.ammo[p.w] - 1);
  p.nextFire = t + w.cd;
  for (let i = 0; i < w.n; i++) {
    const off = w.n > 1 ? (i / (w.n - 1) - 0.5) * w.spread : (Math.random() - 0.5) * w.spread;
    const a = p.turret + off;
    const isMine = w.type === 'mine';
    const ox = isMine ? p.x : p.x + Math.cos(p.turret) * MUZZLE;
    const oy = isMine ? p.y : p.y + Math.sin(p.turret) * MUZZLE;
    const id = bid++;
    bullets.push({
      id, x: ox, y: oy, ox, oy,
      vx: Math.cos(a) * w.speed, vy: Math.sin(a) * w.speed, speed: w.speed,
      owner: p.id, dmg: w.dmg, life: w.life, type: w.type,
      weapon: p.w,
      bounces: w.bounces || 0,
      armAt: isMine ? t + 0.75 : 0
    });
    if (w.type === 'rocket') {
      p.guidedRocketId = id;
      p.guidedAim = p.turret;
    }
  }
}

function explodeBarrel(barrel, ownerId) {
  if (!barrel.alive) return;
  barrel.alive = false;
  barrel.respawnAt = now() + 25;
  events.push({ k: 'boom', x: barrel.x, y: barrel.y });

  for (const p of players.values()) {
    if (!p.alive || now() < p.invulUntil) continue;
    const d = Math.hypot(p.x - barrel.x, p.y - barrel.y);
    if (d < 82) {
      p.hp -= Math.round(70 * (1 - d / 82));
      if (p.hp <= 0) {
        p.alive = false; p.fire = false; p.deaths++; p.respawnAt = now() + RESPAWN;
        const killer = players.get(ownerId); if (killer) killer.kills++;
        events.push({ k: 'boom', x: p.x, y: p.y });
      }
    }
  }

  for (const other of objects) {
    if (other !== barrel && other.alive && other.type === 'barrel' &&
        Math.hypot(other.x - barrel.x, other.y - barrel.y) < 75) {
      explodeBarrel(other, ownerId);
    }
  }
}

function hitObject(x, y, dmg, ownerId, weaponIndex) {
  for (const o of objects) {
    if (!o.alive || Math.hypot(o.x - x, o.y - y) > 24) continue;
    o.hp -= dmg;
    events.push({ k: 'hit', x, y });
    if (o.hp <= 0) {
      if (o.type === 'barrel') explodeBarrel(o, ownerId);
      else {
        o.alive = false;
        o.respawnAt = now() + 20;
        const owner = players.get(ownerId);
        const reward = ['health', 'ammo', 'freeze'][(Math.random() * 3) | 0];
        const event = { k: 'crate', x: o.x, y: o.y, reward };
        if (owner) {
          if (reward === 'health') {
            event.amount = Math.min(PICKUP_AMOUNT, MAX_HP - owner.hp);
            owner.hp += event.amount;
          } else if (reward === 'ammo') {
            const ammoIndex = Number.isInteger(weaponIndex) && WLIST[weaponIndex] ? weaponIndex : owner.w;
            event.amount = Math.min(PICKUP_AMOUNT, AMMO_CAPACITY[WLIST[ammoIndex]] - owner.ammo[ammoIndex]);
            owner.ammo[ammoIndex] += event.amount;
          } else {
            const freezeUntil = now() + FREEZE_DURATION;
            event.duration = FREEZE_DURATION;
            for (const opponent of players.values()) {
              if (opponent.id !== ownerId && opponent.alive) {
                opponent.frozenUntil = Math.max(opponent.frozenUntil, freezeUntil);
                opponent.fire = false;
              }
            }
          }
          events.push(event);
        }
      }
    }
    return true;
  }
  return false;
}

function hitTile(tx, ty, x, y) {
  const i = ty * MW + tx;
  if (tx >= 0 && ty >= 0 && tx < MW && ty < MH &&
      [2, 3, 4, 5, 6, 7].includes(map[i])) {
    tileHp[i]--;
    const old = map[i];
    if (tileHp[i] <= 0) map[i] = 0;
    else if (map[i] === 2) map[i] = 3;
    else if (map[i] === 4) map[i] = 5;
    else if (map[i] === 6) map[i] = 7;
    if (map[i] !== old) events.push({ k: 'tile', i, v: map[i] });
  }
  events.push({ k: 'hit', x, y });
}

function tick() {
  const t = now();

  for (const p of players.values()) {
    if (!p.alive && t >= p.respawnAt) spawn(p);
    if (p.alive && p.fire && !p.guidedRocketId && t >= p.nextFire && t >= p.frozenUntil) shoot(p, t);
  }

  for (const o of objects) {
    if (!o.alive && t >= o.respawnAt) {
      o.alive = true;
      o.hp = o.maxHp;
    }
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

    if (b.type === 'rocket') {
      const controller = players.get(b.owner);
      if (controller?.alive && controller.guidedRocketId === b.id) {
        const heading = Math.atan2(b.vy, b.vx);
        const turn = S.angDiff(heading, controller.guidedAim);
        const nextHeading = heading + Math.max(-4 * DT, Math.min(4 * DT, turn));
        b.vx = Math.cos(nextHeading) * b.speed;
        b.vy = Math.sin(nextHeading) * b.speed;
      }
    }

    const steps = Math.ceil((b.speed * DT) / 10);
    for (let s = 0; s < steps && b.life > 0; s++) {
      const oldX = b.x, oldY = b.y;
      b.x += (b.vx * DT) / steps; b.y += (b.vy * DT) / steps;
      const tx = Math.floor(b.x / TILE), ty = Math.floor(b.y / TILE);
      if (S.solidAt(map, tx, ty)) {
        if (b.type === 'ricochet') {
          const blockedX = S.solidAt(map, tx, Math.floor(oldY / TILE));
          const blockedY = S.solidAt(map, Math.floor(oldX / TILE), ty);
          hitTile(tx, ty, b.x, b.y);
          if (!S.solidAt(map, tx, ty)) continue;
          if (b.bounces > 0) {
            if (blockedX !== blockedY) {
              if (blockedX) b.vx = -b.vx;
              else b.vy = -b.vy;
            } else {
              b.vx = -b.vx;
              b.vy = -b.vy;
            }
            b.x = oldX; b.y = oldY; b.bounces--;
            continue;
          }
        } else {
          hitTile(tx, ty, b.x, b.y);
        }
        b.life = 0;
        break;
      }
      if (hitObject(b.x, b.y, b.dmg, b.owner, b.weapon)) { b.life = 0; break; }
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
  const liveBulletIds = new Set(bullets.map(b => b.id));
  for (const p of players.values()) {
    if (p.guidedRocketId !== null && (!p.alive || !liveBulletIds.has(p.guidedRocketId))) {
      p.guidedRocketId = null;
      p.guidedAim = p.turret;
    }
  }

  if (wss.clients.size) {
    const snap = {
      t: 's',
      p: [...players.values()].map(p => [p.id, +p.x.toFixed(2), +p.y.toFixed(2), +p.hull.toFixed(3), +p.turret.toFixed(3),
        p.hp, p.alive ? 1 : 0, p.kills, p.deaths, p.lastSeq, p.w, t < p.invulUntil ? 1 : 0,
        p.ammo.map(v => Math.floor(v)), WEAPONS[WLIST[p.w]].moveSpeed, t < p.frozenUntil ? 1 : 0,
        p.guidedRocketId]),
      b: bullets.map(b => [b.id, +b.x.toFixed(1), +b.y.toFixed(1), +b.vx.toFixed(1), +b.vy.toFixed(1), b.type,
        +b.ox.toFixed(1), +b.oy.toFixed(1)]),
      o: objects.filter(o => o.alive).map(o => [o.id, o.x, o.y, o.type, o.hp, o.maxHp]),
      e: events,
    };
    broadcast(snap);
  }
  events = [];
}
setInterval(tick, 1000 * DT);

server.listen(PORT, () => console.log('Awesome Tanks MP listening on :' + PORT));

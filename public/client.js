(() => {
  const S = TankSim;
  const { TILE, MW, MH, DT, angDiff } = S;
  const WEAPONS = ['cannon', 'minigun', 'shotgun', 'rockets', 'laser', 'railgun', 'mines', 'ricochet', 'flamethrower'];
  const AMMO_CAPACITY = [80, 200, 50, 10, 20, 10, 50, 40, 100];
  const TURRETS = ['cannon', 'minigun', 'shotgun', 'rockets', 'laser', 'railgun', 'cannon', 'ricochet', 'flamethrower'];
  const VISION_RANGE = TILE * 6;
  const GUIDED_ZOOM = 1.5;
  const INTERP_MS = 100;              // remote players are shown this far in the past
  const HULL_PIVOT = [20.5, 21];      // hull sprite centre (41x42)
  const TURRET_PIVOT = [20, 19.5];    // turret sprite pivot (54x39, barrel points right)

  const cv = document.getElementById('c'), ctx = cv.getContext('2d');
  const $ = (id) => document.getElementById(id);
  let dpr = 1, vw = 0, vh = 0;
  function resize() {
    dpr = window.devicePixelRatio || 1; vw = innerWidth; vh = innerHeight;
    cv.width = vw * dpr; cv.height = vh * dpr; cv.style.width = vw + 'px'; cv.style.height = vh + 'px';
  }
  addEventListener('resize', resize); resize();

  // ---------- assets ----------
  let atlas = null, frames = null;
  const spriteCache = new Map();

  function hueShift(imgData, deg) {
    const a = imgData.data;
    for (let i = 0; i < a.length; i += 4) {
      if (!a[i + 3]) continue;
      const r = a[i] / 255, g = a[i + 1] / 255, b = a[i + 2] / 255;
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
      if (d < 0.08) continue;                                  // leave greys/outlines alone
      const l = (mx + mn) / 2, s = d / (1 - Math.abs(2 * l - 1));
      let h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
      h = (((h * 60 + deg) % 360) + 360) % 360;
      const c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = l - c / 2;
      let rr, gg, bb;
      if (h < 60) [rr, gg, bb] = [c, x, 0]; else if (h < 120) [rr, gg, bb] = [x, c, 0];
      else if (h < 180) [rr, gg, bb] = [0, c, x]; else if (h < 240) [rr, gg, bb] = [0, x, c];
      else if (h < 300) [rr, gg, bb] = [x, 0, c]; else [rr, gg, bb] = [c, 0, x];
      a[i] = (rr + m) * 255; a[i + 1] = (gg + m) * 255; a[i + 2] = (bb + m) * 255;
    }
  }

  function sprite(name, hue = 0) {
    const key = name + '|' + hue;
    let c = spriteCache.get(key);
    if (c) return c;
    const f = frames[name].frame;
    c = document.createElement('canvas'); c.width = f.w; c.height = f.h;
    const g = c.getContext('2d');
    g.drawImage(atlas, f.x, f.y, f.w, f.h, 0, 0, f.w, f.h);
    if (hue) { const d = g.getImageData(0, 0, f.w, f.h); hueShift(d, hue); g.putImageData(d, 0, 0); }
    spriteCache.set(key, c);
    return c;
  }

  function drawSprite(name, x, y, rot, px, py, hue = 0, scale = 1) {
    const c = sprite(name, hue);
    ctx.save(); ctx.translate(x, y); ctx.rotate(rot); ctx.scale(scale, scale);
    ctx.drawImage(c, -(px ?? c.width / 2), -(py ?? c.height / 2));
    ctx.restore();
  }

  // ---------- state ----------
  let ws, myId = null, map = null, joined = false;
  let roster = new Map();            // id -> {name, hue}
  let snaps = [];                    // recent snapshots {t, pm}
  let latest = null;
  let me = null, prev = null, pending = [], seq = 0;
  let effects = [];
  let rewardEffects = [];
  const tracks = new Map();
  const keys = {}; const mouse = { x: 0, y: 0, down: false };
  const cam = { x: 0, y: 0 };
  let cameraZoom = 1;
  let acc = 0;

  const parseP = (a) => ({ id: a[0], x: a[1], y: a[2], hull: a[3], turret: a[4], hp: a[5], alive: a[6], kills: a[7], deaths: a[8], seq: a[9], w: a[10], inv: a[11], ammo: a[12] || [], speed: a[13], frozen: a[14], guidedRocketId: a[15] ?? null });

  // ---------- networking ----------
  function connect() {
    ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host);
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.t === 'welcome') {
        myId = m.id; map = Uint8Array.from(m.map);
        roster = new Map(m.roster.map(r => [r[0], { name: r[1], hue: r[2] }]));
        $('play').disabled = false; $('play').textContent = 'Play';
      } else if (m.t === 'roster') {
        roster = new Map(m.list.map(r => [r[0], { name: r[1], hue: r[2] }]));
      } else if (m.t === 's') onSnapshot(m);
    };
    ws.onclose = () => { $('msg').textContent = 'Disconnected — reload to rejoin'; };
  }

  function onSnapshot(m) {
    const t = performance.now();
    const pm = new Map(m.p.map(a => { const p = parseP(a); return [p.id, p]; }));
    latest = { t, pm, bullets: m.b, objects: m.o || [] };
    snaps.push(latest);
    while (snaps.length > 30) snaps.shift();

    for (const ev of m.e) {
      if (ev.k === 'tile') map[ev.i] = ev.v;
      else if (ev.k === 'boom') effects.push({ x: ev.x, y: ev.y, t, s: 1 });
      else if (ev.k === 'hit') effects.push({ x: ev.x, y: ev.y, t, s: 0.35 });
      else if (ev.k === 'crate') rewardEffects.push({ x: ev.x, y: ev.y, reward: ev.reward, t });
    }

    const mine = pm.get(myId);
    if (joined && mine) {
      if (!me) { me = { x: mine.x, y: mine.y, hull: mine.hull, turret: mine.turret }; prev = { ...me }; }
      else {
        pending = pending.filter(i => i.seq > mine.seq);
        const old = { ...me };
        me.x = mine.x; me.y = mine.y; me.hull = mine.hull; me.turret = mine.turret;
        if (mine.alive && !mine.frozen) for (const i of pending) S.stepTank(map, me, i, i.moveSpeed);   // replay unacknowledged inputs
        if (!mine.alive || Math.hypot(me.x - old.x, me.y - old.y) > 100) prev = { ...me };
        else {
          prev.x += me.x - old.x; prev.y += me.y - old.y;
          prev.hull += angDiff(old.hull, me.hull); prev.turret += angDiff(old.turret, me.turret);
        }
      }
    }
  }

  // ---------- input ----------
  addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT') return;
    keys[e.code] = true;
    if (e.code.startsWith('Arrow')) e.preventDefault();
    const n = parseInt(e.key, 10);
    if (joined && n >= 1 && n <= WEAPONS.length) ws.send(JSON.stringify({ t: 'weapon', w: WEAPONS[n - 1] }));
  });
  addEventListener('keyup', (e) => { keys[e.code] = false; });
  addEventListener('blur', () => { for (const k in keys) keys[k] = false; mouse.down = false; });
  cv.addEventListener('mousemove', (e) => { mouse.x = e.clientX; mouse.y = e.clientY; });
  cv.addEventListener('mousedown', (e) => { mouse.x = e.clientX; mouse.y = e.clientY; mouse.down = true; });
  addEventListener('mouseup', () => { mouse.down = false; });
  cv.addEventListener('contextmenu', (e) => e.preventDefault());

  function fixedStep() {
    if (!joined || !me || !latest) return;
    const mine = latest.pm.get(myId);
    if (!mine || !mine.alive || mine.frozen) return;
    const guidedRocket = getGuidedRocket(mine);
    const mx = guidedRocket ? 0 : (keys.KeyD || keys.ArrowRight ? 1 : 0) - (keys.KeyA || keys.ArrowLeft ? 1 : 0);
    const my = guidedRocket ? 0 : (keys.KeyS || keys.ArrowDown ? 1 : 0) - (keys.KeyW || keys.ArrowUp ? 1 : 0);
    const aimOrigin = guidedRocket || me;
    const worldMouseX = cam.x + mouse.x / cameraZoom;
    const worldMouseY = cam.y + mouse.y / cameraZoom;
    const aim = Math.atan2(worldMouseY - aimOrigin.y, worldMouseX - aimOrigin.x);
    const input = { seq: ++seq, mx, my, aim, fire: mouse.down };
    const moveSpeed = mine.speed;
    prev = { ...me };
    S.stepTank(map, me, input, moveSpeed);
    pending.push({ ...input, moveSpeed });
    if (pending.length > 120) pending.shift();
    if (ws.readyState === 1) ws.send(JSON.stringify({ t: 'in', ...input }));
  }

  function getGuidedRocket(player) {
    if (!latest || player.guidedRocketId == null) return null;
    const bullet = latest.bullets.find(b => b[0] === player.guidedRocketId && b[5] === 'rocket');
    if (!bullet) return null;
    const dt = Math.min((performance.now() - latest.t) / 1000, 0.1);
    return { x: bullet[1] + bullet[3] * dt, y: bullet[2] + bullet[4] * dt };
  }

  // ---------- rendering ----------
  const lerp = (a, b, k) => a + (b - a) * k;
  const lerpAng = (a, b, k) => a + angDiff(a, b) * k;

  function remoteState(id, br) {
    const a = br.a.pm.get(id), b = br.b && br.b.pm.get(id);
    if (!a) return b || null;
    if (!b) return a;
    return { ...(br.b.pm.get(id)), x: lerp(a.x, b.x, br.k), y: lerp(a.y, b.y, br.k), hull: lerpAng(a.hull, b.hull, br.k), turret: lerpAng(a.turret, b.turret, br.k) };
  }

  function bracket() {
    const rt = performance.now() - INTERP_MS;
    for (let i = snaps.length - 1; i >= 0; i--) {
      if (snaps[i].t <= rt) {
        const a = snaps[i], b = snaps[i + 1];
        return { a, b, k: b ? Math.min(1, (rt - a.t) / (b.t - a.t)) : 0 };
      }
    }
    return { a: snaps[0], b: null, k: 0 };
  }

  function drawTank(id, x, y, hull, turret, info, hue, name) {
    if (!info.alive) return;
    const tr = tracks.get(id) || { lx: x, ly: y, d: 0 };
    const dd = Math.hypot(x - tr.lx, y - tr.ly); if (dd < 30) tr.d += dd;
    tr.lx = x; tr.ly = y; tracks.set(id, tr);

    ctx.save();
    if (info.inv) ctx.globalAlpha = 0.45 + 0.35 * Math.sin(performance.now() / 70);
    ctx.fillStyle = 'rgba(0,0,0,.25)';
    ctx.beginPath(); ctx.ellipse(x + 3, y + 5, 22, 20, 0, 0, Math.PI * 2); ctx.fill();
    drawSprite('game/player/body_' + (Math.floor(tr.d / 5) & 1) + '.png', x, y, hull + Math.PI, HULL_PIVOT[0], HULL_PIVOT[1], hue);
    drawSprite('game/player/' + TURRETS[info.w] + '.png', x, y, turret, TURRET_PIVOT[0], TURRET_PIVOT[1], hue);
    if (info.frozen) {
      ctx.strokeStyle = '#7cecff'; ctx.lineWidth = 3;
      ctx.beginPath(); ctx.arc(x, y, 29, 0, Math.PI * 2); ctx.stroke();
    }
    ctx.restore();

    ctx.fillStyle = 'rgba(0,0,0,.6)'; ctx.fillRect(x - 20, y - 36, 40, 5);
    ctx.fillStyle = info.hp > 50 ? '#5fd35f' : info.hp > 25 ? '#e8c02b' : '#e04b3a';
    ctx.fillRect(x - 19, y - 35, 38 * Math.max(0, info.hp) / 100, 3);
    ctx.font = '12px system-ui, sans-serif'; ctx.textAlign = 'center';
    ctx.lineWidth = 3; ctx.strokeStyle = 'rgba(0,0,0,.7)'; ctx.strokeText(name, x, y - 41);
    ctx.fillStyle = '#fff'; ctx.fillText(name, x, y - 41);
  }

  function drawTiles(visionCenter, viewW, viewH) {
    const x0 = Math.max(0, Math.floor(cam.x / TILE)), x1 = Math.min(MW - 1, Math.floor((cam.x + viewW) / TILE));
    const y0 = Math.max(0, Math.floor(cam.y / TILE)), y1 = Math.min(MH - 1, Math.floor((cam.y + viewH) / TILE));
    const grass = sprite('game/grass.png');
    for (let ty = y0; ty <= y1; ty++) for (let tx = x0; tx <= x1; tx++) {
      const px = tx * TILE, py = ty * TILE, v = map[ty * MW + tx];
      ctx.drawImage(grass, px, py);
      if ((v === 6 || v === 7) && !inVisionRange(px + TILE / 2, py + TILE / 2, visionCenter)) continue;
      if (v === 1) ctx.drawImage(sprite('game/wall_' + (((tx * 7 + ty * 13) % 9 < 6) ? 0 : (tx + ty) % 2 + 1) + '.png'), px, py);
      else if (v >= 2 && v <= 5) {
        const brickVariant = v >= 4 ? 1 : 0;
        ctx.drawImage(sprite('game/bricks_' + brickVariant + '.png'), px + 1, py + 1);
        if (v === 3 || v === 5) {
          ctx.fillStyle = 'rgba(0,0,0,.32)'; ctx.fillRect(px + 1, py + 1, 52, 52);
          ctx.strokeStyle = 'rgba(0,0,0,.6)'; ctx.lineWidth = 2; ctx.beginPath();
          ctx.moveTo(px + 12, py + 4); ctx.lineTo(px + 24, py + 26); ctx.lineTo(px + 16, py + 48);
          ctx.moveTo(px + 24, py + 26); ctx.lineTo(px + 46, py + 34); ctx.stroke();
        }
      } else if (v === 6 || v === 7) {
        ctx.drawImage(sprite('game/gate.png'), px + 1, py + 1);
        if (v === 7) {
          ctx.fillStyle = 'rgba(0,0,0,.32)'; ctx.fillRect(px + 1, py + 1, 52, 52);
          ctx.strokeStyle = 'rgba(0,0,0,.7)'; ctx.lineWidth = 2; ctx.beginPath();
          ctx.moveTo(px + 12, py + 6); ctx.lineTo(px + 23, py + 26); ctx.lineTo(px + 17, py + 47);
          ctx.moveTo(px + 23, py + 26); ctx.lineTo(px + 44, py + 38); ctx.stroke();
        }
      }
    }
  }

  function inVisionRange(x, y, center) {
    return !center || Math.hypot(x - center.x, y - center.y) <= VISION_RANGE;
  }

  function drawObjects(visionCenter) {
    if (!latest) return;
    for (const [, x, y, type, hp, maxHp] of latest.objects) {
      if ((type === 'crate' || type === 'barrel') && !inVisionRange(x, y, visionCenter)) continue;
      drawSprite('game/' + type + '.png', x, y, 0);
      if (hp < maxHp) {
        ctx.fillStyle = 'rgba(0,0,0,.65)';
        ctx.fillRect(x - 20, y - 27, 40, 5);
        ctx.fillStyle = '#e04b3a';
        ctx.fillRect(x - 19, y - 26, 38 * hp / maxHp, 3);
      }
    }
  }

  function drawBullets() {
    if (!latest) return;
    const dt = Math.min((performance.now() - latest.t) / 1000, 0.1);
    for (const [id, x, y, vx, vy, type, ox, oy] of latest.bullets) {
      const bx = x + vx * dt, by = y + vy * dt;
      if (type === 'rocket') drawSprite('game/projectiles/rocket_' + (Math.floor(performance.now() / 60) % 3) + '.png', bx, by, Math.atan2(vy, vx));
      else if (type === 'railgun') drawBeam('game/projectiles/railgun_' + (Math.floor(performance.now() / 80) % 2) + '.png', ox, oy, Math.atan2(vy, vx), Math.hypot(x - ox, y - oy));
      else if (type === 'ricochet') drawSprite('game/projectiles/cannon.png', bx, by, Math.atan2(vy, vx), undefined, undefined, 0, 1.8);
      else if (type === 'flame') drawSprite('game/projectiles/flame_' + (Math.floor(performance.now() / 70 + id) % 2) + '.png', bx, by, Math.atan2(vy, vx), undefined, undefined, 0, 1.5);
      else if (type === 'mine') drawSprite('game/projectiles/mine.png', bx, by, 0);
      else if (type === 'laser') drawBeam('game/projectiles/laser.png', ox, oy, Math.atan2(vy, vx), Math.hypot(x - ox, y - oy), 1.8);
      else drawSprite('game/projectiles/' + type + '.png', bx, by, Math.atan2(vy, vx), undefined, undefined, 0, 1.8);
    }
  }

  function drawBeam(name, x, y, angle, length, heightScale = 1) {
    if (length <= 0) return;
    const image = sprite(name);
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(angle);
    ctx.drawImage(image, 0, 0, image.width, image.height,
      0, -image.height * heightScale / 2, length, image.height * heightScale);
    ctx.restore();
  }

  function drawEffects() {
    const t = performance.now();
    effects = effects.filter(e => (t - e.t) / 45 < 15);
    for (const e of effects) drawSprite('game/particles/explosion_' + Math.floor((t - e.t) / 45) + '.png', e.x, e.y, 0, undefined, undefined, 0, e.s);
  }

  function drawRewardEffects() {
    const t = performance.now();
    rewardEffects = rewardEffects.filter(e => t - e.t < 1100);
    for (const e of rewardEffects) {
      const label = e.reward === 'health'
        ? e.amount ? `HEALTH +${e.amount}` : 'HEALTH FULL'
        : e.reward === 'ammo' ? e.amount ? `AMMO +${e.amount}` : 'AMMO FULL'
          : e.reward === 'freeze' ? 'FREEZE 3s' : 'CRATE';
      ctx.save();
      ctx.globalAlpha = 1 - (t - e.t) / 1100;
      ctx.font = 'bold 14px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.lineWidth = 3;
      ctx.strokeStyle = 'rgba(0,0,0,.8)';
      ctx.strokeText(label, e.x, e.y - 28 - (t - e.t) * 0.02);
      ctx.fillStyle = e.reward === 'freeze' ? '#7cecff' : '#fff';
      ctx.fillText(label, e.x, e.y - 28 - (t - e.t) * 0.02);
      ctx.restore();
    }
  }

  function drawFog(visionCenter, viewW, viewH) {
    if (!visionCenter) return;
    ctx.save();
    ctx.beginPath();
    ctx.rect(cam.x, cam.y, viewW, viewH);
    ctx.moveTo(visionCenter.x + VISION_RANGE, visionCenter.y);
    ctx.arc(visionCenter.x, visionCenter.y, VISION_RANGE, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(105, 110, 120, 0.58)';
    ctx.fill('evenodd');
    ctx.restore();
  }

  function render() {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.imageSmoothingEnabled = false;
    ctx.fillStyle = '#161d16'; ctx.fillRect(0, 0, vw, vh);
    if (!map) return;

    const a = Math.min(1, acc / DT);
    const mp = me && prev && joined ? { x: lerp(prev.x, me.x, a), y: lerp(prev.y, me.y, a), hull: lerpAng(prev.hull, me.hull, a), turret: lerpAng(prev.turret, me.turret, a) } : null;
    const mine = joined && latest ? latest.pm.get(myId) : null;
    const guidedRocket = mine ? getGuidedRocket(mine) : null;
    const cameraTarget = guidedRocket || mp || mine;
    const visionCenter = joined && latest ? cameraTarget : null;
    cameraZoom = guidedRocket ? GUIDED_ZOOM : 1;
    const viewW = vw / cameraZoom, viewH = vh / cameraZoom;
    const ww = MW * TILE, wh = MH * TILE, tx = cameraTarget ? cameraTarget.x : ww / 2, ty = cameraTarget ? cameraTarget.y : wh / 2;
    cam.x = ww <= viewW ? (ww - viewW) / 2 : Math.max(0, Math.min(ww - viewW, tx - viewW / 2));
    cam.y = wh <= viewH ? (wh - viewH) / 2 : Math.max(0, Math.min(wh - viewH, ty - viewH / 2));
    ctx.scale(cameraZoom, cameraZoom);
    ctx.translate(-Math.round(cam.x), -Math.round(cam.y));

    drawTiles(visionCenter, viewW, viewH);
    drawObjects(visionCenter);

    if (latest) {
      const br = bracket();
      for (const [id, info] of latest.pm) {
        const ro = roster.get(id) || { name: '?', hue: 0 };
        if (id === myId && mp) drawTank(id, mp.x, mp.y, mp.hull, mp.turret, info, ro.hue, ro.name);
        else if (id !== myId || !joined) {
          const s = remoteState(id, br);
          if (s && inVisionRange(s.x, s.y, visionCenter)) drawTank(id, s.x, s.y, s.hull, s.turret, info, ro.hue, ro.name);
        }
      }
    }
    drawBullets();
    drawEffects();
    drawRewardEffects();
    drawFog(visionCenter, viewW, viewH);

    if (joined && latest) {
      const currentMine = latest.pm.get(myId);
      $('msg').textContent = currentMine && !currentMine.alive ? 'Destroyed — respawning…'
        : currentMine && currentMine.guidedRocketId != null ? 'Guiding rocket — movement locked' : '';
    }
  }

  // ---------- HUD ----------
  const hud = $('hud');
  hud.innerHTML = WEAPONS.map((w, i) => `<span data-w="${i}">${i + 1} ${w}</span>`).join('');
  setInterval(() => {
    if (!latest) return;
    const mine = latest.pm.get(myId);
    for (const s of hud.children) {
      const w = +s.dataset.w;
      const active = !!mine && w === mine.w;
      s.classList.toggle('on', active);
      if (mine && mine.ammo) s.textContent = `${w + 1} ${WEAPONS[w]} · ${mine.ammo[w] ?? 0}/${AMMO_CAPACITY[w]}`;
      else s.textContent = `${w + 1} ${WEAPONS[w]}`;
    }
    const rows = [...latest.pm.values()].sort((a, b) => b.kills - a.kills || a.deaths - b.deaths);
    $('board').innerHTML = rows.map(p => `<div class="${p.id === myId ? 'me' : ''}"><span>${(roster.get(p.id) || { name: '?' }).name.replace(/</g, '&lt;')}</span><span>${p.kills} / ${p.deaths}</span></div>`).join('') || '';
  }, 250);

  // ---------- start ----------
  $('play').onclick = () => {
    if (!ws || ws.readyState !== 1 || joined) return;
    ws.send(JSON.stringify({ t: 'join', name: $('name').value.trim() || 'Tank', weapon: $('weapon').value }));
    joined = true; $('overlay').style.display = 'none';
  };
  $('name').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('play').click(); });

  let last = performance.now();
  function frame(t) {
    acc += Math.min(t - last, 250) / 1000; last = t;
    while (acc >= DT) { acc -= DT; fixedStep(); }
    render();
    requestAnimationFrame(frame);
  }

  fetch('game.json').then(r => r.json()).then(j => {
    frames = j.frames;
    atlas = new Image();
    atlas.onload = () => { connect(); requestAnimationFrame(frame); };
    atlas.src = 'game.png';
  });
})();

// Shared by server (require) and browser (<script>). Keep it deterministic.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.TankSim = factory();
})(this, function () {
  const TILE = 54, MW = 40, MH = 28;
  const DT = 1 / 30;               // fixed simulation step
  const TANK_R = 18;               // hull collision radius
  const SPEED = 175;               // px/s
  const HULL_TURN = 7;             // rad/s
  const TURRET_TURN = 12;          // rad/s

  // tile ids: 0 grass, 1 indestructible wall, 2/3 weak brick, 4/5 reinforced brick, 6/7 gate
  function rng(seed) {
    return function () {
      seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function genMap(seed) {
    const r = rng(seed), m = new Uint8Array(MW * MH), hw = MW / 2, hh = MH / 2;
    const set = (x, y, v) => { if (x >= 0 && y >= 0 && x < MW && y < MH) m[y * MW + x] = v; };
    const mirror = (x, y, v) => { set(x, y, v); set(MW - 1 - x, y, v); set(x, MH - 1 - y, v); set(MW - 1 - x, MH - 1 - y, v); };

    for (let x = 0; x < MW; x++) { set(x, 0, 1); set(x, MH - 1, 1); }
    for (let y = 0; y < MH; y++) { set(0, y, 1); set(MW - 1, y, 1); }

    // random wall/brick strips in one quadrant, mirrored to all four (fair + symmetric)
    for (let i = 0; i < 30; i++) {
      const cx = 2 + Math.floor(r() * (hw - 2)), cy = 2 + Math.floor(r() * (hh - 2));
      const roll = r();
      const v = roll < 0.4 ? 1 : roll < 0.75 ? 2 : roll < 0.95 ? 4 : 6;
      const horiz = r() < 0.5, len = 1 + Math.floor(r() * 4);
      for (let k = 0; k < len; k++) {
        const x = cx + (horiz ? k : 0), y = cy + (horiz ? 0 : k);
        if (x < hw && y < hh) mirror(x, y, v);
      }
    }
    // keep corners + centre open
    for (let y = 1; y <= 4; y++) for (let x = 1; x <= 4; x++) mirror(x, y, 0);
    for (let y = hh - 2; y < hh + 2; y++) for (let x = hw - 2; x < hw + 2; x++) set(x, y, 0);
    mirror(7, 7, 6);

    // fill any enclosed pockets so everything open is reachable
    const seen = new Uint8Array(MW * MH), q = [2 * MW + 2];
    seen[q[0]] = 1;
    while (q.length) {
      const i = q.pop(), x = i % MW, y = (i / MW) | 0;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= MW || ny >= MH) continue;
        const j = ny * MW + nx;
        if (!seen[j] && m[j] === 0) { seen[j] = 1; q.push(j); }
      }
    }
    for (let i = 0; i < m.length; i++) if (m[i] === 0 && !seen[i]) m[i] = 1;
    return m;
  }

  function solidAt(m, tx, ty) {
    return tx < 0 || ty < 0 || tx >= MW || ty >= MH || m[ty * MW + tx] !== 0;
  }

  // push a circle out of any solid tiles (gives nice sliding along walls)
  function pushOut(m, p, r) {
    for (let pass = 0; pass < 2; pass++) {
      const x0 = Math.floor((p.x - r) / TILE), x1 = Math.floor((p.x + r) / TILE);
      const y0 = Math.floor((p.y - r) / TILE), y1 = Math.floor((p.y + r) / TILE);
      for (let ty = y0; ty <= y1; ty++) for (let tx = x0; tx <= x1; tx++) {
        if (!solidAt(m, tx, ty)) continue;
        const nx = Math.max(tx * TILE, Math.min(p.x, (tx + 1) * TILE));
        const ny = Math.max(ty * TILE, Math.min(p.y, (ty + 1) * TILE));
        const dx = p.x - nx, dy = p.y - ny, d2 = dx * dx + dy * dy;
        if (d2 < r * r) {
          if (d2 > 1e-6) { const d = Math.sqrt(d2), k = (r - d) / d; p.x += dx * k; p.y += dy * k; }
          else p.y = ty * TILE - r;
        }
      }
    }
  }

  function angDiff(a, b) {
    let d = (b - a) % (2 * Math.PI);
    if (d > Math.PI) d -= 2 * Math.PI;
    if (d < -Math.PI) d += 2 * Math.PI;
    return d;
  }
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  // inp = { mx, my, aim }  (mx/my in -1..1, aim = absolute world angle of the turret target)
  // t   = { x, y, hull, turret }
  function stepTank(m, t, inp, speed = SPEED) {
    let mx = inp.mx || 0, my = inp.my || 0;
    const len = Math.hypot(mx, my);
    if (len > 0) {
      mx /= len; my /= len;
      let want = Math.atan2(my, mx);
      let d = angDiff(t.hull, want);
      if (Math.abs(d) > Math.PI / 2) { want += Math.PI; d = angDiff(t.hull, want); } // drive in reverse instead of spinning 180
      const maxT = HULL_TURN * DT;
      t.hull += clamp(d, -maxT, maxT);
      const f = Math.max(0, Math.cos(angDiff(t.hull, want))); // only move once the hull lines up
      t.x += mx * speed * DT * f;
      t.y += my * speed * DT * f;
      pushOut(m, t, TANK_R);
    }
    if (typeof inp.aim === 'number') {
      const mt = TURRET_TURN * DT;
      t.turret += clamp(angDiff(t.turret, inp.aim), -mt, mt);
    }
  }

  return { TILE, MW, MH, DT, TANK_R, genMap, solidAt, stepTank, angDiff, pushOut };
});

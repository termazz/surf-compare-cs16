// opt_gates.js - the optimizer's gate, which part of the run it changes, and its limits there: as in the TAS companion
// (surf-tas companion_assets/index.html: gateFrame, optGeom, gateHit, gateDrag, gateTurn, gateTilt, optAutoRange, optRefCross).
// Pure: no page, no THREE (tests/opt_gates.test.js). editor.js draws them and turns the mouse into these calls.
//
// A gate is a rectangle that stands where it was put on the line: {frame (the one it was put on), ax, ay, az, ayaw (the line's place and
// direction there), w, h, side, fwd, up (its middle moved from there: to the line's left, forwards, up), turn (about its own
// vertical, degrees, + = left), tilt (about its own left; + = its top leans the way it is passed, 90 = flat and passed going down)}.
//
//   OptGates.put(rec, frame, size)      a new gate across the line: rec = {x, y, z, vx, vy}
//   OptGates.axes(g)                    -> {x, y, z (its middle), yaw, u (its left), n (the way it is passed), v (its own up)}
//   OptGates.geom(g)                    -> {x, y, yaw, w, zlo, zhi, tilt}: what opt_score.js and cssopt judge
//   OptGates.corners(g)                 -> 4 points, in CORNERS' order
//   OptGates.hit(screen corners, [x, y]) -> {s, t} a corner (±1, ±1), an edge (one is 0), inside (0, 0), or null
//   OptGates.drag(g0, hit, dl, dv), turn(g, notches), tilt(g, notches), resize(g, size)
//   OptGates.crossing(n, at, geom, {near, time, from})  where a line crosses the gate's plane
//   OptGates.part(segs, picked, gate)  -> what is optimized
//   OptGates.clean(list), cleanLimits(o): what the browser kept, with anything unreadable left out
(function (root) {
  'use strict';
  const RAD = Math.PI / 180, CORNERS = [[-1, -1], [1, -1], [1, 1], [-1, 1]];       // (s: its left is +, t: its up is +)
  const SIZES = { S: [32, 36], M: [100, 80], L: [200, 160] };                       // S: a ducked player
  const LEAST = 10, MOST = 20000, TURN_STEP = 5, TILT_STEP = 15, TELEPORT = 300;
  const r1 = (v) => Math.round(v * 10) / 10;
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const round = (deg) => ((deg % 360) + 540) % 360 - 180;                           // -180..180

  function put(r, frame, size = 'L') {
    const [w, h] = SIZES[size] || SIZES.L;
    return { frame, ax: r.x, ay: r.y, az: r.z, ayaw: Math.atan2(r.vy, r.vx) / RAD, w, h, side: 0, fwd: 0, up: 0, turn: 0, tilt: 0 };
  }
  function axes(g) {
    const a0 = g.ayaw * RAD, yaw = g.ayaw + g.turn, a = yaw * RAD, ct = Math.cos(g.tilt * RAD), st = g.tilt ? Math.sin(g.tilt * RAD) : 0;
    const n = [Math.cos(a), Math.sin(a)];
    return { x: g.ax - Math.sin(a0) * g.side + Math.cos(a0) * g.fwd, y: g.ay + Math.cos(a0) * g.side + Math.sin(a0) * g.fwd, z: g.az + g.up, yaw,
      u: [-n[1], n[0], 0], n: [n[0] * ct, n[1] * ct, -st], v: [n[0] * st, n[1] * st, ct] };
  }
  function geom(g) { const F = axes(g); return { x: F.x, y: F.y, yaw: F.yaw, w: g.w, zlo: F.z - g.h / 2, zhi: F.z + g.h / 2, tilt: g.tilt }; }
  function corners(g) {
    const F = axes(g), c = [F.x, F.y, F.z];
    return CORNERS.map(([s, t]) => c.map((x, i) => x + F.u[i] * s * g.w / 2 + F.v[i] * t * g.h / 2));
  }
  // a point in the gate's plane as [along its left, along its up] from its middle
  function local(g, p) {
    const F = axes(g), d = [p[0] - F.x, p[1] - F.y, p[2] - F.z];
    return [F.u, F.v].map((a) => d[0] * a[0] + d[1] * a[1] + d[2] * a[2]);
  }

  function hit(scr, m, tol = 9) {
    if (!scr || scr.some((q) => !q)) return null;
    for (let i = 0; i < 4; i++) if (Math.hypot(scr[i][0] - m[0], scr[i][1] - m[1]) <= tol) return { s: CORNERS[i][0], t: CORNERS[i][1] };
    for (let i = 0; i < 4; i++) {
      const a = scr[i], b = scr[(i + 1) % 4], dx = b[0] - a[0], dy = b[1] - a[1];
      const k = clamp(((m[0] - a[0]) * dx + (m[1] - a[1]) * dy) / (dx * dx + dy * dy || 1), 0, 1);
      if (Math.hypot(a[0] + k * dx - m[0], a[1] + k * dy - m[1]) > tol) continue;
      const c = CORNERS[i], d = CORNERS[(i + 1) % 4];
      return { s: c[0] === d[0] ? c[0] : 0, t: c[1] === d[1] ? c[1] : 0 };
    }
    let inside = false;
    for (let i = 0, j = 3; i < 4; j = i++) {
      const a = scr[i], b = scr[j];
      if ((a[1] > m[1]) !== (b[1] > m[1]) && m[0] < (b[0] - a[0]) * (m[1] - a[1]) / (b[1] - a[1]) + a[0]) inside = !inside;
    }
    return inside ? { s: 0, t: 0 } : null;
  }

  // its middle moved in its own plane, dl to its left and dv along its up
  function moved(g, dl, dv) {
    const tr = g.turn * RAD, ct = Math.cos(g.tilt * RAD), st = Math.sin(g.tilt * RAD);
    return { ...g, side: r1(g.side + dl * Math.cos(tr) + dv * st * Math.sin(tr)), fwd: r1(g.fwd - dl * Math.sin(tr) + dv * st * Math.cos(tr)), up: r1(g.up + dv * ct) };
  }
  // the gate after a drag from where it was: inside moves it; an edge or a corner resizes it, and the opposite one stays
  function drag(g0, at, dl, dv) {
    if (!at.s && !at.t) return moved(g0, dl, dv);
    const w = at.s ? r1(clamp(g0.w + at.s * dl, LEAST, MOST)) : g0.w, h = at.t ? r1(clamp(g0.h + at.t * dv, LEAST, MOST)) : g0.h;
    return { ...moved(g0, at.s * (w - g0.w) / 2, at.t * (h - g0.h) / 2), w, h };
  }
  const turn = (g, notches) => ({ ...g, turn: round(g.turn + TURN_STEP * notches) });
  const tilt = (g, notches) => ({ ...g, tilt: clamp(g.tilt + TILT_STEP * notches, -90, 90) });
  const resize = (g, size) => ({ ...g, w: SIZES[size][0], h: SIZES[size][1] });
  const sizeOf = (g) => Object.keys(SIZES).find((k) => g.w === SIZES[k][0] && g.h === SIZES[k][1]) || null;

  // where a line of n points, at(i) -> [x, y, z], crosses the gate's plane the way it is passed: {i, s (between the points i and i + 1), out (how far
  // beside the rectangle; 0: through it), p}. Of several the one least beside it, then the one nearest to `near`, by time(i, s) (default: the point's number).
  // place: rank by how far from this point instead of beside the gate (the end of a part has no rectangle). from: not before that point
  function crossing(n, at, G, o = {}) {
    const a = G.yaw * RAD, nx = Math.cos(a), ny = Math.sin(a), ct = Math.cos((G.tilt || 0) * RAD), st = G.tilt ? Math.sin(G.tilt * RAD) : 0;
    const zc = (G.zlo + G.zhi) / 2, hh = (G.zhi - G.zlo) / 2, time = o.time || ((i, s) => i + s);
    const ahead = (p) => ((p[0] - G.x) * nx + (p[1] - G.y) * ny) * ct - (st ? (p[2] - zc) * st : 0);
    let best = null, p0 = null, d0 = 0;
    for (let i = Math.max(0, o.from || 0); i < n; i++) {
      const p1 = at(i), d1 = p1 ? ahead(p1) : 0;
      if (p0 && p1 && d0 < 0 && d1 >= 0 && Math.hypot(p1[0] - p0[0], p1[1] - p0[1]) <= TELEPORT) {
        const s = -d0 / (d1 - d0), p = p0.map((x, k) => x + (p1[k] - x) * s);
        const lat = -(p[0] - G.x) * ny + (p[1] - G.y) * nx, v = ((p[0] - G.x) * nx + (p[1] - G.y) * ny) * st + (p[2] - zc) * ct;
        const out = Math.hypot(Math.max(0, Math.abs(lat) - G.w / 2), Math.max(0, Math.abs(v) - hh));
        const far = Math.round(o.place ? Math.hypot(...p.map((x, k) => x - o.place[k])) : out), late = o.near === undefined ? 0 : Math.abs(time(i - 1, s) - o.near);
        if (!best || far < best.far || (far === best.far && late < best.late)) best = { i: i - 1, s, out, p, far, late };
      }
      p0 = p1; d0 = d1;
    }
    return best && { i: best.i, s: best.s, out: best.out, p: best.p };
  }

  // The part to optimize: from the earliest picked segment to the gate after it, and all segments in between. Without a gate there: the picked ones.
  // segs: the script's segments {f0, f1, locked}; picked: one or two frames; gate: {frame: where the run crosses it} or null
  // -> {f0, f1 (the end of the last segment), to (the last frame that may change), segs, gate: null when it doesn't count}, or null
  function part(segs, picked, gate) {
    const own = picked.map((f) => segs.find((s) => s.f0 <= f && f <= s.f1)).filter(Boolean);
    if (!own.length) return null;
    const f0 = Math.min(...own.map((s) => s.f0)), used = gate && gate.frame >= f0 ? gate : null;
    let f1 = Math.max(...own.map((s) => s.f1)), to = f1;
    if (used) {
      const s = segs.find((x) => x.f0 <= used.frame && used.frame <= x.f1) || segs[segs.length - 1];
      f1 = s.f1; to = Math.min(used.frame, f1);
    }
    return { f0, f1, to, segs: segs.filter((s) => s.f0 >= f0 && s.f1 <= f1), gate: used };
  }

  const num = (v) => typeof v === 'number' && isFinite(v) && Math.abs(v) < 1e7;
  function clean(list) {
    if (!Array.isArray(list)) return [];
    return list.filter((g) => g && ['frame', 'ax', 'ay', 'az', 'ayaw', 'w', 'h', 'side', 'fwd', 'up', 'turn', 'tilt'].every((k) => num(g[k])) && g.frame >= 0)
      .map((g) => ({ frame: Math.round(g.frame), ax: g.ax, ay: g.ay, az: g.az, ayaw: g.ayaw, w: clamp(g.w, LEAST, MOST), h: clamp(g.h, LEAST, MOST), side: g.side, fwd: g.fwd, up: g.up, turn: round(g.turn), tilt: clamp(g.tilt, -90, 90) }));
  }

  // the limits at the gate: opt_score.js's keys. What a copy from another run allows on each side (as in the companion)
  const LIMITS = [['vz', 'vertical speed', 30], ['v', 'speed', 50], ['e', 'energy', 50]];
  const LIMIT_KEYS = ['vz_min', 'vz_max', 'v_min', 'v_max', 'e_min', 'e_max'];
  function cleanLimits(o) { const out = {}; for (const k of LIMIT_KEYS) if (o && num(o[k])) out[k] = o[k]; return out; }
  // a value of another run as a limit: vertical speed about the same, speed and energy at least about as much
  function copied(limits, key, value) {
    const by = LIMITS.find((x) => x[0] === key)[2], out = { ...limits };
    out[key + '_min'] = Math.round(value - by);
    if (key === 'vz') out.vz_max = Math.round(value + by); else delete out[key + '_max'];
    return out;
  }
  // is a value inside its limits?
  const inside = (limits, key, value) => !(value < limits[key + '_min'] || value > limits[key + '_max']);

  const api = { CORNERS, SIZES, TURN_STEP, TILT_STEP, LIMITS, put, axes, geom, corners, local, hit, drag, turn, tilt, resize, sizeOf, crossing, part, clean, cleanLimits, copied, inside };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.OptGates = api;
})(typeof self !== 'undefined' ? self : this);

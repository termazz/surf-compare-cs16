"use strict";
// Pure viewer logic (no DOM): tracks, gates, route matching. Loaded by index.html before app.js; tests load it in Node.
const FIELDS = ["t", "x", "y", "z", "yaw", "pitch", "speed", "vz", "flags", "nx", "ny", "nz"];   // track.py FIELDS
const NF = FIELDS.length;  // floats per frame (runs.json "fields" overrides)
// flags bits (pipeline/contact.py)
const F_GROUND = 1, F_CONTACT = 2, F_LEFT = 4, F_RIGHT = 8, F_FORWARD = 16, F_BACK = 32, F_JUMP = 64, F_DUCK = 128, F_FACE = 256,
  F_DUCKED = 512;   // the short hull at this origin (contact.py: the engine's duck rules, not just the key)
const TELE = 400;       // a jump this far between two frames is a teleport
const TELE_V = 15000;   // so is a shorter one faster than any server lets a player go (u/s; 8000 per axis)
const OFF_ROUTE = 300;  // a run this far from the reference's line is on another route there (graphs skip it)

// distance along a run's own line, frame by frame (teleports add nothing) -> T.L
function lineLength(T) {
  T.L = new Float64Array(T.n);
  for (let i = 1; i < T.n; i++) T.L[i] = T.L[i - 1] + (T.jump[i] ? 0 : Math.hypot(T.x[i] - T.x[i - 1], T.y[i] - T.y[i - 1], T.z[i] - T.z[i - 1]));
  return T.L;
}

function parseTrack(buf, fields = FIELDS) {
  const nf = fields.length, a = new Float32Array(buf), n = Math.floor(a.length / nf), f = {};
  for (const k of FIELDS) {            // fields the file lacks (older 8-field files) read as 0
    const j = fields.indexOf(k), v = new Float32Array(n);
    if (j >= 0) for (let i = 0; i < n; i++) v[i] = a[i * nf + j];
    f[k] = v;
  }
  f.n = n;
  f.jump = new Uint8Array(n);
  for (let i = 1; i < n; i++) f.jump[i] = Math.hypot(f.x[i] - f.x[i - 1], f.y[i] - f.y[i - 1], f.z[i] - f.z[i - 1]) > TELE ? 1 : 0;
  for (let i = 1; i < n; i++) {        // short teleports: their speed in the file is the jump's, so the frames around it give it
    const d = Math.hypot(f.x[i] - f.x[i - 1], f.y[i] - f.y[i - 1], f.z[i] - f.z[i - 1]), dt = f.t[i] - f.t[i - 1];
    if (f.jump[i] || d < 64 || !(dt > 0) || d / dt * 1000 < TELE_V) continue;
    f.jump[i] = 1;
    for (const k of ["speed", "vz"]) { if (i > 1) f[k][i - 1] = f[k][i - 2]; if (i + 1 < n) f[k][i] = f[k][i + 1]; }
  }
  return f;
}
function nearestRef(R, x, y, z, lo, hi, dx, dy, dz) {
  let best = 1e30, bk = lo;
  for (let k = Math.max(0, lo); k <= Math.min(R.n - 1, hi); k++) {
    let d = (R.x[k] - x) ** 2 + (R.y[k] - y) ** 2 + (R.z[k] - z) ** 2;
    if (dx !== undefined && k + 1 < R.n) {             // moving the other way here (out-and-back lanes): penalised
      const rx = R.x[k + 1] - R.x[k], ry = R.y[k + 1] - R.y[k], rz = R.z[k + 1] - R.z[k];
      if (rx * dx + ry * dy + rz * dz < 0) d += 400 * 400;
    }
    if (d <= best) { best = d; bk = k; }                // ties -> the later frame (standing still)
  }
  return [bk, best];
}
function projL(R, k, x, y, z) {           // distance along the reference at the projection of (x,y,z) near point k
  let s = R.L[k];
  for (const j of [k, k - 1]) {
    if (j < 0 || j + 1 >= R.n || R.jump[j + 1]) continue;
    const ax = R.x[j + 1] - R.x[j], ay = R.y[j + 1] - R.y[j], az = R.z[j + 1] - R.z[j], l2 = ax * ax + ay * ay + az * az;
    if (!l2) continue;
    const u = ((x - R.x[j]) * ax + (y - R.y[j]) * ay + (z - R.z[j]) * az) / l2;
    if (u >= 0 && u <= 1) return R.L[j] + u * (R.L[j + 1] - R.L[j]);
  }
  return s;
}
// every frame of a run -> distance along the reference ("route position"). The match only moves forward, at most
// ~400 u along the reference per frame (so it can't jump to a later stretch that merely passes close by), and prefers
// reference frames moving the same way; teleports search the whole reference
function matchRun(T, R) {
  T.prog = new Float64Array(T.n);
  T.off = new Float32Array(T.n);          // distance to the matched reference point: large = another route here
  let k = 0, m = 0;
  for (let i = 0; i < T.n; i++) {
    const wide = i === 0 || T.jump[i];
    const a = Math.max(0, i - 2), b = Math.min(T.n - 1, i + 2);
    const dx = T.x[b] - T.x[a], dy = T.y[b] - T.y[a], dz = T.z[b] - T.z[a];
    let bk;
    if (wide) [bk] = nearestRef(R, T.x[i], T.y[i], T.z[i], 0, R.n - 1, dx, dy, dz);
    else {
      const step = Math.hypot(T.x[i] - T.x[i - 1], T.y[i] - T.y[i - 1], T.z[i] - T.z[i - 1]), reach = R.L[k] + Math.max(400, 4 * step);
      let hi = k; while (hi < R.n - 1 && R.L[hi + 1] <= reach && !R.jump[hi + 1]) hi++;
      let best; [bk, best] = nearestRef(R, T.x[i], T.y[i], T.z[i], k, Math.max(hi, k + 1), dx, dy, dz);
      if (best > 120 * 120) {   // far from the window (the reference took a detour, e.g. hopped over something):
                                // look further ahead for a much closer point moving the same way
        let far = hi; while (far < R.n - 1 && R.L[far + 1] <= R.L[k] + 3000 && !R.jump[far + 1]) far++;
        const [k2, b2] = nearestRef(R, T.x[i], T.y[i], T.z[i], hi, far, dx, dy, dz);
        if (b2 < best * 0.25 && b2 < 100 * 100) bk = k2;
      }
    }
    k = bk;
    T.off[i] = Math.hypot(R.x[k] - T.x[i], R.y[k] - T.y[i], R.z[k] - T.z[i]);
    m = Math.max(m, projL(R, k, T.x[i], T.y[i], T.z[i]));   // monotonic: a run never goes back along the route
    T.prog[i] = m;
  }
}
// the run's state when it first reaches place s (interpolated); null if it never does
function atPlace(T, s) {
  if (!T.prog || s > T.prog[T.n - 1] || s < T.prog[0]) return null;
  let lo = 0, hi = T.n - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (T.prog[mid] >= s) hi = mid; else lo = mid; }
  const d = T.prog[hi] - T.prog[lo], w = d > 0 ? (s - T.prog[lo]) / d : 1, L = (a) => a[lo] + w * (a[hi] - a[lo]);
  return { t: L(T.t), x: L(T.x), y: L(T.y), z: L(T.z), speed: L(T.speed), i: hi, off: T.off ? Math.max(T.off[lo], T.off[hi]) : 0 };
}
// the run's state at its own clock time t
function atTime(T, t) {
  if (t <= T.t[0]) return { i: 0, x: T.x[0], y: T.y[0], z: T.z[0], speed: T.speed[0], vz: T.vz[0] };
  if (t >= T.t[T.n - 1]) { const i = T.n - 1; return { i, x: T.x[i], y: T.y[i], z: T.z[i], speed: T.speed[i], vz: T.vz[i] }; }
  let lo = 0, hi = T.n - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (T.t[mid] >= t) hi = mid; else lo = mid; }
  const w = (t - T.t[lo]) / ((T.t[hi] - T.t[lo]) || 1), jump = T.jump[hi], L = a => jump ? a[lo] : a[lo] + w * (a[hi] - a[lo]);
  return { i: hi, x: L(T.x), y: L(T.y), z: L(T.z), speed: L(T.speed), vz: L(T.vz), prog: T.prog ? L(T.prog) : 0 };
}
function makeGate(p, dir) {
  const l = Math.hypot(...dir) || 1, n = dir.map(v => v / l);
  let up = [0, 0, 1];
  if (Math.abs(n[2]) > 0.9) up = [1, 0, 0];                    // run going (almost) straight up/down
  const d = up[0] * n[0] + up[1] * n[1] + up[2] * n[2];
  let v = [up[0] - d * n[0], up[1] - d * n[1], up[2] - d * n[2]]; const lv = Math.hypot(...v); v = v.map(x => x / lv);
  const u = [n[1] * v[2] - n[2] * v[1], n[2] * v[0] - n[0] * v[2], n[0] * v[1] - n[1] * v[0]];
  return { p, n, u, v };
}
// the run's forward crossing of the gate (interpolated) nearest its centre, or null. Nearest, not first: a route can
// pass the same area twice (nfsdrag's parallel lanes), and the clicked spot is passed through the middle
function crossing(T, g, half) {
  const [hu, hv] = gateHalf(g, half);
  const sd = i => (T.x[i] - g.p[0]) * g.n[0] + (T.y[i] - g.p[1]) * g.n[1] + (T.z[i] - g.p[2]) * g.n[2];
  let d0 = sd(0), best = null, bestR = Infinity;
  for (let i = 1; i < T.n; i++) {
    const d1 = sd(i);
    if (!T.jump[i] && d0 < 0 && d1 >= 0) {
      const w = d0 / (d0 - d1), L = a => a[i - 1] + w * (a[i] - a[i - 1]);
      const x = L(T.x), y = L(T.y), z = L(T.z), rx = x - g.p[0], ry = y - g.p[1], rz = z - g.p[2];
      const lu = Math.abs(rx * g.u[0] + ry * g.u[1] + rz * g.u[2]), lv = Math.abs(rx * g.v[0] + ry * g.v[1] + rz * g.v[2]);
      if (lu <= hu && lv <= hv && Math.hypot(lu, lv) < bestR) {
        bestR = Math.hypot(lu, lv); best = { t: L(T.t), x, y, z, speed: L(T.speed), prog: T.prog ? L(T.prog) : null }; }
    }
    d0 = d1;
  }
  return best;
}
function dirAt(T, i) {
  const a = Math.max(0, i - 2), b = Math.min(T.n - 1, i + 2);
  return [T.x[b] - T.x[a], T.y[b] - T.y[a], T.z[b] - T.z[a]];
}
function gateAtFrame(T, i) { return makeGate([T.x[i], T.y[i], T.z[i]], dirAt(T, i)); }
// a gate's half width (along u) and half height (along v): its own once resized, else the default gate size
const GATE_MIN = 16;                       // half size: a gate never shrinks below 32 u
function gateHalf(g, half) { return [g.hu > 0 ? g.hu : half, g.hv > 0 ? g.hv : half]; }
// moving / resizing a gate (dragging it in the viewer) -> a new gate. kind: "move" (d = [du, dv] in its plane),
// "n" (d = [dn]: along its normal, i.e. along the route), "u+" / "u-" / "v+" / "v-" (d = [du, dv]: that edge moves by
// the drag, the opposite edge stays put)
function gateEdit(g, half, kind, d) {
  let [hu, hv] = gateHalf(g, half), c = [0, 0, 0];
  const add = (vec, k) => { c = c.map((x, i) => x + vec[i] * k); };
  if (kind === "move") { add(g.u, d[0]); add(g.v, d[1]); }
  else if (kind === "n") add(g.n, d[0]);
  else {
    const ax = kind[0], sign = kind[1] === "+" ? 1 : -1, h0 = ax === "u" ? hu : hv, dd = ax === "u" ? d[0] : d[1];
    const h1 = Math.max(GATE_MIN, h0 + sign * dd / 2);
    add(ax === "u" ? g.u : g.v, sign * (h1 - h0));               // the far edge stays where it was
    if (ax === "u") hu = h1; else hv = h1;
  }
  return { p: g.p.map((x, i) => x + c[i]), n: g.n, u: g.u, v: g.v, hu, hv };
}
// a gate from a shared link / this browser: x,y,z, normal x,y,z [, half width, half height] -> gate or null
function gateFromList(a) {
  if (!Array.isArray(a) || (a.length !== 6 && a.length !== 8) || !a.every(v => typeof v === "number" && isFinite(v))) return null;
  if (!Math.hypot(a[3], a[4], a[5])) return null;
  const g = makeGate(a.slice(0, 3), a.slice(3, 6));
  if (a.length === 8 && a[6] > 0 && a[7] > 0) { g.hu = Math.max(GATE_MIN, Math.min(a[6], 20000)); g.hv = Math.max(GATE_MIN, Math.min(a[7], 20000)); }
  return g;
}
function gateToList(g, half = 0) {        // half: the size of gates that have none of their own (0: left out)
  const a = [...g.p.map(Math.round), ...g.n.map(v => +v.toFixed(3))];
  return g.hu > 0 ? [...a, Math.round(g.hu), Math.round(g.hv)] : half > 0 ? [...a, half, half] : a;
}
// where the timer starts and stops, to draw: a button map's buttons with their +use reach
// (64 u from the player's origin to the box, which the engine pads by 1 u), a zone map's trigger boxes ->
// [{role: "start" | "stop", box: [x0,y0,z0,x1,y1,z1], reach: u or 0}]; nothing for other maps or bad data
const USE_REACH = 64;
function timerShapes(timer) {
  const ok = b => Array.isArray(b) && b.length === 6 && b.every(v => typeof v === "number" && isFinite(v)) && b[0] <= b[3] && b[1] <= b[4] && b[2] <= b[5];
  const out = [], add = (role, b, reach) => { if (ok(b)) out.push({ role, box: b.slice(), reach }); };
  if (!timer || typeof timer !== "object") return out;
  if (timer.kind === "button") {
    const pad = b => (ok(b) ? [b[0] - 1, b[1] - 1, b[2] - 1, b[3] + 1, b[4] + 1, b[5] + 1] : null);
    add("start", pad(timer.start_box), USE_REACH); add("stop", pad(timer.finish_box), USE_REACH);
  } else if (timer.kind === "zones") { add("start", timer.start, 0); add("stop", timer.end, 0); }
  else if (timer.kind === "known") {          // timers.json: a trigger / zone box, or a button with its reach
    for (const [role, s] of [["start", timer.start], ["stop", timer.stop]]) {
      if (!s || typeof s !== "object") continue;
      if (s.button) { const b = s.button; if (ok(b)) add(role, [b[0] - 1, b[1] - 1, b[2] - 1, b[3] + 1, b[4] + 1, b[5] + 1], USE_REACH); }
      else add(role, s.trigger || s.zone, 0);
    }
  }
  return out;
}
// the viewer version a page was published with (publish.py puts ?v=<hash> on app.js), or null (the local viewer)
function scriptVersion(html) { const m = /app\.js\?v=([0-9a-f]+)/.exec(String(html || "")); return m ? m[1] : null; }
// how far the replay's clock at the finish is from the official times: the median of (where the run touched the stop
// zone / pressed stop) - (official time) over the Surf Gateway runs, in ms; null when unknown. Some maps' timer machinery
// (moving buttons, refiring start zones: utopia ~ -115 ms) counts time the replay can't show
function finishOffset(runs) {
  const d = (runs || []).filter(r => !r.tas && Number.isFinite(r.stop_ms) && Number.isFinite(r.time_ms))
    .map(r => r.stop_ms - r.time_ms).sort((a, b) => a - b);
  return d.length ? d[Math.floor(d.length / 2)] : null;
}
const OFFSET_NOTE_MS = 30;        // a gap from this size on gets the note (smaller: a frame or two)

// the map picker's list: maps [{map, tas}], the search text, the recently opened map names (newest first) ->
// [{map, tas, recent}]. No search: the recent ones (up to 5) first, then all the others A-Z. A search: every word of it
// in the name (case-insensitive; "surf_" needn't be typed), names starting with it first, then A-Z
const RECENT_N = 5;
function mapOrder(maps, q, recent = []) {
  const bare = n => n.toLowerCase().replace(/^surf_/, "");
  const az = (a, b) => bare(a.map) < bare(b.map) ? -1 : bare(a.map) > bare(b.map) ? 1 : 0;
  const words = String(q || "").toLowerCase().split(/[\s_]+/).filter(Boolean);
  if (!words.length) {
    const byName = new Map(maps.map(m => [m.map, m]));
    const rec = [...new Set(recent)].filter(n => byName.has(n)).slice(0, RECENT_N);
    return [...rec.map(n => ({ ...byName.get(n), recent: true })),
            ...maps.filter(m => !rec.includes(m.map)).sort(az).map(m => ({ ...m, recent: false }))];
  }
  const hit = maps.filter(m => words.every(w => m.map.toLowerCase().includes(w)));
  const lead = words.find(w => w !== "surf") || "";            // every name starts with surf_: rank by the rest
  const starts = m => (bare(m.map).startsWith(lead) ? 0 : 1);
  return hit.sort((a, b) => starts(a) - starts(b) || az(a, b)).map(m => ({ ...m, recent: false }));
}
// teleports in a run: [[the frame before, the frame after], ...], for a dashed line showing where the player went
function teleports(T) {
  const out = [];
  for (let i = 1; i < T.n; i++) if (T.jump[i]) out.push([i - 1, i]);
  return out;
}

// touching a map face that isn't a floor: a surf ramp or a wall. The demo's ground flag decides standing (the game's
// 0.7 limit applies to its clip hull: the drawn facets of ancientmemories' curved ramps reach nz 0.70-0.75 while the
// player slides); only a clearly flat face (nz >= 0.9, a floor the ground flag missed) counts as ground
const FLOOR_NZ = 0.9;
function steepFace(T, i) { return (T.flags[i] & F_FACE) !== 0 && Math.abs(T.nz[i]) < FLOOR_NZ; }

// ------------------------------------------------------------------ run statistics over a time window
// the window ta..tb (whole run: 0 .. official time). Each frame stands for the time to the next one and counts by
// its overlap with the window; key, sync and jump counts use the frames starting inside it.
//   distance  3D path length (teleports add nothing); hdist horizontal
//   avg       mean horizontal speed (time-weighted), max top horizontal speed
//   ramp / air / ground  share of the time on a map face (surf ramp, wall), in the air, on the ground
//   sync      air strafing: of the air frames where the view turns, the share with only the matching key held
//             (turning left = yaw up with A only, right = yaw down with D only)
//   strafes   air strafes (switches between A-only and D-only in the air), jumps (+jump presses on the ground)
function runStats(T, ta, tb) {
  const st = { time: tb - ta, distance: 0, hdist: 0, avg: 0, max: 0, ramp: 0, air: 0, ground: 0, sync: null,
    strafes: 0, jumps: 0, frames: 0 };
  let tw = 0, sw = 0, turn = 0, good = 0, lastKey = 0;
  for (let i = 0; i + 1 < T.n; i++) {
    const dt = Math.min(T.t[i + 1], tb) - Math.max(T.t[i], ta);      // this frame's overlap with the window
    if (dt <= 0) continue;
    const whole = T.t[i] >= ta;                                      // key / jump counts: frames starting inside
    if (whole) st.frames++;
    if (!T.jump[i + 1]) {                // the frame straddling tb counts only its part inside the window
      const dx = T.x[i + 1] - T.x[i], dy = T.y[i + 1] - T.y[i], dz = T.z[i + 1] - T.z[i], fr = dt / (T.t[i + 1] - T.t[i]);
      st.distance += Math.hypot(dx, dy, dz) * fr; st.hdist += Math.hypot(dx, dy) * fr;
    }
    tw += dt; sw += T.speed[i] * dt; if (T.speed[i] > st.max) st.max = T.speed[i];
    const fl = T.flags[i];
    // a steep face touched = on a ramp even when the demo says "on ground" (curved ramp bottoms); else ground flag or
    // a flat face = ground
    const onRamp = steepFace(T, i), onGround = !onRamp && ((fl & F_GROUND) !== 0 || (fl & F_FACE) !== 0);
    if (onGround) st.ground += dt; else if (onRamp) st.ramp += dt; else st.air += dt;
    if (whole && fl & F_JUMP && !(T.flags[i - 1] & F_JUMP) && (onGround || (i > 0 && T.flags[i - 1] & F_GROUND))) st.jumps++;
    if (!whole || onGround || onRamp || T.jump[i + 1]) continue;
    const left = (fl & F_LEFT) && !(fl & F_RIGHT), right = (fl & F_RIGHT) && !(fl & F_LEFT);
    const key = left ? 1 : right ? -1 : 0;
    if (key && lastKey && key !== lastKey) st.strafes++;
    if (key) lastKey = key;
    let dy = T.yaw[i + 1] - T.yaw[i]; dy -= 360 * Math.round(dy / 360);
    if (Math.abs(dy) < 1e-3) continue;
    turn++; if ((dy > 0 && left) || (dy < 0 && right)) good++;
  }
  if (tw > 0) { st.avg = sw / tw; st.ramp /= tw; st.air /= tw; st.ground /= tw; }
  st.sync = turn ? good / turn : null;
  return st;
}

// ------------------------------------------------------------------ the bold ramp-contact ribbon
// triangles (xyz x 3 per triangle) of a strip `width` u wide along the stretches where the run touches a map face,
// lying in the face's plane (sideways = normal x direction of travel); frames: gets the frame each pair of triangles ends at
function ribbon(T, width = 14, frames = null) {
  const out = [], h = width / 2;
  const side = i => {
    const a = Math.max(0, i - 1), b = Math.min(T.n - 1, i + 1);
    let dx = T.x[b] - T.x[a], dy = T.y[b] - T.y[a], dz = T.z[b] - T.z[a];
    const nx = T.nx[i], ny = T.ny[i], nz = T.nz[i];
    let sx = ny * dz - nz * dy, sy = nz * dx - nx * dz, sz = nx * dy - ny * dx, l = Math.hypot(sx, sy, sz);
    if (l < 1e-6) { sx = -dy; sy = dx; sz = 0; l = Math.hypot(sx, sy) || 1; }
    return [sx / l * h, sy / l * h, sz / l * h];
  };
  for (let i = 1; i < T.n; i++) {
    if (!steepFace(T, i) || !steepFace(T, i - 1) || T.jump[i]) continue;
    const s0 = side(i - 1), s1 = side(i);
    const p0 = [T.x[i - 1], T.y[i - 1], T.z[i - 1]], p1 = [T.x[i], T.y[i], T.z[i]];
    const a = p0.map((v, k) => v - s0[k]), b = p0.map((v, k) => v + s0[k]), c = p1.map((v, k) => v + s1[k]), d = p1.map((v, k) => v - s1[k]);
    out.push(...a, ...b, ...c, ...a, ...c, ...d);
    if (frames) frames.push(i);
  }
  return out;
}

// ------------------------------------------------------------------ gates slice the runs into segments
// gates in route order: by when the reference run R crosses each (a gate it misses: when it passes nearest)
function orderGates(R, gates, half) {
  const key = g => {
    const c = crossing(R, g, half); if (c) return c.t;
    let best = Infinity, bi = 0;
    for (let i = 0; i < R.n; i++) { const d = (R.x[i] - g.p[0]) ** 2 + (R.y[i] - g.p[1]) ** 2 + (R.z[i] - g.p[2]) ** 2; if (d < best) { best = d; bi = i; } }
    return R.t[bi];
  };
  return gates.map(g => [key(g), g]).sort((a, b) => a[0] - b[0]).map(x => x[1]);
}
// the times one run passes each boundary on its clock: [0 (timer start), gate 1, ..., gate n, finish]; null = missed
function boundaries(T, gates, half, finishMs) {
  return [0, ...gates.map(g => { const c = crossing(T, g, half); return c ? c.t : null; }), finishMs];
}
// one run's segments: timer start -> gate 1 -> ... -> gate n -> finish, as [from ms, to ms] on its clock, or null where
// it misses a bounding gate or crosses them out of order
function segments(T, gates, half, finishMs) {
  const b = boundaries(T, gates, half, finishMs);
  const out = [];
  for (let k = 0; k + 1 < b.length; k++) out.push(b[k] !== null && b[k + 1] !== null && b[k + 1] > b[k] ? [b[k], b[k + 1]] : null);
  return out;
}

// the splits grid: one row per segment (mode "seg": start -> 1, 1 -> 2, ..., n -> finish, then the whole run) or per
// boundary (mode "gate": the time at gate 1, ..., gate n, finish), one cell per run. bounds = each run's boundaries(),
// ci = the run the gaps are against. A cell: {v: ms, d: ms against run ci (null if that run has no value there)},
// or null where the run missed a gate (or crossed them out of order). best = the run with the lowest value (-1: none).
// sumBest (mode "seg"): the best segments added up, null if a segment has no value for any run
function splitGrid(bounds, ci, mode) {
  const n = bounds.length ? bounds[0].length - 2 : 0, rows = [];
  const val = (b, k) => {
    if (mode === "gate") return b[k + 1];
    if (k > n) return b[n + 1];                         // the whole run
    return b[k] !== null && b[k + 1] !== null && b[k + 1] > b[k] ? b[k + 1] - b[k] : null;
  };
  const nr = mode === "gate" ? n + 1 : n + 2;
  for (let k = 0; k < nr; k++) {
    const vs = bounds.map(b => val(b, k)), cv = vs[ci] ?? null;
    let best = -1;
    vs.forEach((v, i) => { if (v !== null && (best < 0 || v < vs[best])) best = i; });
    rows.push({ cells: vs.map(v => v === null ? null : { v, d: cv === null ? null : v - cv }), best });
  }
  let sumBest = null;
  if (mode !== "gate" && bounds.length) {
    const segRows = rows.slice(0, n + 1);
    if (segRows.every(r => r.best >= 0)) sumBest = segRows.reduce((a, r) => a + r.cells[r.best].v, 0);
  }
  return { rows, sumBest };
}

// ------------------------------------------------------------------ timer marks, the free camera, frame stepping
// where a run's timer starts and stops: its track's t = 0 (the start frame) and t = its official time. exact = the start
// was found on the run's own frames (zones / button / aligned); an estimate (post-roll) is drawn dashed
function timerMarks(T, run) {
  const exact = !!run.t0_method && run.t0_method !== "post-roll";
  // the stop: the frame the timer stopped on when the build found it (stop_ms: the stop press / finish-zone touch),
  // else start + official time (posted to 10 ms: can be a frame before the press)
  const stop = Number.isFinite(run.stop_ms) ? run.stop_ms : run.time_ms;
  return [["start", 0], ["stop", stop]].map(([kind, t]) => {
    const a = atTime(T, t);
    return { kind, t, x: a.x, y: a.y, z: a.z, exact };
  });
}

// "turn in place": a drag of dx, dy px turns the view about the camera itself; -> the new
// orbit target, kept at least minR ahead (so the wheel still has room). A full view height = 180 degrees; pitch +-89
function lookTurn(cam, tgt, dx, dy, h, minR) {
  const d = [tgt[0] - cam[0], tgt[1] - cam[1], tgt[2] - cam[2]], L = Math.hypot(d[0], d[1], d[2]);
  const R = Math.max(L, minR || 0, 1e-6), k = Math.PI / Math.max(h, 1), lim = 89 * Math.PI / 180;
  const yaw = (L > 0 ? Math.atan2(d[1], d[0]) : 0) - dx * k;
  const pitch = Math.max(-lim, Math.min(lim, (L > 0 ? Math.asin(Math.max(-1, Math.min(1, d[2] / L))) : 0) - dy * k));
  return [cam[0] + R * Math.cos(pitch) * Math.cos(yaw), cam[1] + R * Math.cos(pitch) * Math.sin(yaw), cam[2] + R * Math.sin(pitch)];
}

// fly speed (u/s, before Shift's 4x): "normal" 900, "fast" 3000, "auto" = fast on a huge map (one whose
// runs span more than HUGE_MAP u: boreas, demise, liminal - about 30000 u across) and normal on the rest
const HUGE_MAP = 12000;
function flySpeed(choice, span) {
  if (choice === "fast") return 3000;
  if (choice === "normal") return 900;
  return span > HUGE_MAP ? 3000 : 900;
}

// a field the user types in: clicks elsewhere in the page must not take the keys out of it
function isTyping(el) {
  return !!el && (el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && /^(text|number|search)$/.test(el.type || "text")));
}

// free camera moving along with a run: the shift since the last position of the same run (null on the first, or after a
// switch to another run: nothing to shift by) -> {shift: [dx,dy,dz] | null, prev: the new last position}
function camCarry(prev, id, p) {
  const shift = prev && prev.id === id ? [p[0] - prev.p[0], p[1] - prev.p[1], p[2] - prev.p[2]] : null;
  return { shift, prev: { id, p: [p[0], p[1], p[2]] } };
}

// the time of the run's frame `n` frames after (n > 0) or before (n < 0) time t, clamped to the run
function stepFrame(T, t, n) {
  let lo = 0, hi = T.n - 1;                         // the first frame at or after t
  while (lo < hi) { const mid = (lo + hi) >> 1; if (T.t[mid] < t - 1e-6) lo = mid + 1; else hi = mid; }
  let i = lo;
  if (n > 0) i = (T.t[i] > t + 1e-6 ? i - 1 : i) + n;  // from the frame we're on (or just past)
  else i = i + n;
  return T.t[Math.max(0, Math.min(T.n - 1, i))];
}

// ------------------------------------------------------------------ energy
// as a speed: sqrt(3D speed^2 + 2 g (z - datum)), g = 800, so speed and height trade 1:1 in
// it (a frictionless slide keeps it). datum: the map's lowest point, so it is comparable between runs on one map
function energySpeed(speed, vz, z, datum) {
  return Math.sqrt(Math.max(0, speed * speed + vz * vz + 1600 * (z - datum)));
}

// ------------------------------------------------------------------ follow cameras
const EYE_Z = 17, EYE_Z_DUCK = 12;          // CS 1.6 view offset above the origin, standing / ducked
const angDiff = (a, b) => { let d = a - b; d -= 360 * Math.round(d / 360); return d; };   // degrees, -180..180

// the run's direction of travel (yaw, degrees) at its clock time t: the horizontal displacement over the last `win` ms,
// cut at a teleport (then the next `win` ms). Steadier than the view, which swings with every strafe. Falls back to
// the view yaw when the run stands still or moves straight up/down
function travelYaw(T, t, win = 200) {
  const a = atTime(T, t);
  let b = atTime(T, Math.max(t - win, T.t[0]));
  for (let i = a.i; i > 0 && T.t[i] > t - win; i--) if (T.jump[i]) { b = { x: T.x[i], y: T.y[i] }; break; }   // after the jump
  let dx = a.x - b.x, dy = a.y - b.y;
  if (Math.hypot(dx, dy) < 2) { const c = atTime(T, t + win); dx = c.x - a.x; dy = c.y - a.y; }
  if (Math.hypot(dx, dy) < 2) return viewAt(T, t).yaw;
  return Math.atan2(dy, dx) * 180 / Math.PI;
}
// the view angles (degrees; pitch > 0 = looking down, the engine's convention) at clock time t, interpolated across
// the 360 wrap
function viewAt(T, t) {
  const a = atTime(T, t), hi = a.i, lo = Math.max(0, hi - 1);
  const w = hi === lo || T.jump[hi] ? 0 : Math.min(1, Math.max(0, (t - T.t[lo]) / ((T.t[hi] - T.t[lo]) || 1)));
  return { yaw: T.yaw[lo] + w * angDiff(T.yaw[hi], T.yaw[lo]), pitch: T.pitch[lo] + w * (T.pitch[hi] - T.pitch[lo]),
    duck: (T.flags[hi] & F_DUCKED) !== 0 };
}
// a camera `dist` u from point p, looking at it from behind along yaw (degrees), raised by `elev` degrees
// -> { cam: [x, y, z], target: [x, y, z] }
function chasePose(p, yaw, dist = 230, elev = 17) {
  const y = yaw * Math.PI / 180, e = Math.max(-80, Math.min(85, elev)) * Math.PI / 180;
  const cam = [p[0] - dist * Math.cos(e) * Math.cos(y), p[1] - dist * Math.cos(e) * Math.sin(y), p[2] + dist * Math.sin(e)];
  return { cam, target: [p[0], p[1], p[2] + 20] };
}
// the player's own eyes: eye height above the origin, looking along the view angles
// eye: {eye, eye_duck} above the track's position for another game (CS:S: runs.json "hull")
function eyesPose(T, t, eye) {
  const a = atTime(T, t), v = viewAt(T, t), y = v.yaw * Math.PI / 180, pi = v.pitch * Math.PI / 180;
  const cam = [a.x, a.y, a.z + (eye ? (v.duck ? eye.eye_duck : eye.eye) : v.duck ? EYE_Z_DUCK : EYE_Z)];
  return { cam, target: [cam[0] + 100 * Math.cos(pi) * Math.cos(y), cam[1] + 100 * Math.cos(pi) * Math.sin(y), cam[2] - 100 * Math.sin(pi)] };
}

if (typeof module !== "undefined") module.exports = { NF, F_GROUND, F_CONTACT, F_LEFT, F_RIGHT,
  F_JUMP, F_DUCK, F_FACE, steepFace, runStats, ribbon, OFF_ROUTE, lineLength, parseTrack, matchRun, atPlace, atTime,
  makeGate, crossing, dirAt, gateAtFrame, EYE_Z, angDiff, travelYaw, viewAt, chasePose, eyesPose, energySpeed, orderGates, boundaries, segments, splitGrid, stepFrame, camCarry, isTyping, timerMarks, lookTurn, flySpeed,
  GATE_MIN, gateHalf, gateEdit, gateFromList, gateToList, teleports, timerShapes, scriptVersion, RECENT_N, mapOrder, finishOffset, OFFSET_NOTE_MS };

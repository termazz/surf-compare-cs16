// Tests for web/core.js (pure viewer logic).  node --test tests/
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const C = require("../web/core.js");

// a track from [[t, x, y, z]...] (speed from positions, like the pipeline), through the real file parser
function track(points) {
  const a = new Float32Array(points.length * C.NF);
  points.forEach((p, i) => {
    const q = points[Math.min(i + 1, points.length - 1)], o = points[Math.max(i - 1, 0)];
    const dt = (q[0] - o[0]) / 1000 || 1;
    // optional extras: p[4] yaw, p[5] flags, p[6..8] face normal, p[9] pitch
    a.set([p[0], p[1], p[2], p[3], p[4] || 0, p[9] || 0, Math.hypot(q[1] - o[1], q[2] - o[2]) / dt, (q[3] - o[3]) / dt,
      p[5] || 0, p[6] || 0, p[7] || 0, p[8] || 0], i * C.NF);
  });
  return C.parseTrack(a.buffer);
}
// a path through waypoints at constant speed (u/s), one frame per 8 ms, starting at time t0
function path(waypoints, speed, t0 = 0) {
  const pts = []; let t = t0;
  for (let w = 0; w + 1 < waypoints.length; w++) {
    const [a, b] = [waypoints[w], waypoints[w + 1]], len = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    const n = Math.max(1, Math.round(len / (speed * 0.008)));
    for (let k = 0; k < n; k++) { const f = k / n; pts.push([t, a[0] + f * (b[0] - a[0]), a[1] + f * (b[1] - a[1]), a[2] + f * (b[2] - a[2])]); t += len / n / speed * 1000; }
  }
  const e = waypoints[waypoints.length - 1]; pts.push([t, e[0], e[1], e[2]]);
  return pts;
}
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg || ""} ${a} vs ${b} (tol ${tol})`);
const ref = pts => { const R = track(pts); C.lineLength(R); return R; };

test("parseTrack reads fields and flags teleports", () => {
  const T = track([[0, 0, 0, 0], [8, 10, 0, 0], [16, 5000, 0, 0], [24, 5010, 0, 0]]);
  assert.equal(T.n, 4);
  assert.deepEqual([...T.x], [0, 10, 5000, 5010]);
  assert.deepEqual([...T.jump], [0, 0, 1, 0]);
  C.lineLength(T);
  assert.deepEqual([...T.L], [0, 10, 10, 20]);                 // the teleport adds no distance
});

test("makeGate: orthonormal basis, normal along the run, upright", () => {
  const g = C.makeGate([0, 0, 0], [3, 4, 0]);
  near(Math.hypot(...g.n), 1, 1e-9); near(Math.hypot(...g.u), 1, 1e-9); near(Math.hypot(...g.v), 1, 1e-9);
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  near(dot(g.n, g.u), 0, 1e-9); near(dot(g.n, g.v), 0, 1e-9); near(dot(g.u, g.v), 0, 1e-9);
  near(g.n[0], 0.6, 1e-9); near(g.v[2], 1, 1e-9);              // v is world-up for a level run
  const down = C.makeGate([0, 0, 0], [0, 0, -1]);              // falling straight down: still a valid basis
  near(Math.hypot(...down.v), 1, 1e-9); near(dot(down.n, down.v), 0, 1e-9);
});

test("crossing: exact interpolated time and speed", () => {
  const T = track(path([[0, 0, 0], [2000, 0, 0]], 1000));      // 1000 u/s along x
  const c = C.crossing(T, C.makeGate([1234, 0, 0], [1, 0, 0]), 400);
  near(c.t, 1234, 0.01, "t"); near(c.x, 1234, 1e-3); near(c.speed, 1000, 1);
});

test("crossing: outside the gate, backwards, or across a teleport -> null", () => {
  const T = track(path([[0, 0, 0], [2000, 0, 0]], 1000));
  assert.equal(C.crossing(T, C.makeGate([1000, 500, 0], [1, 0, 0]), 400), null);   // line passes 500 u to the side
  assert.equal(C.crossing(T, C.makeGate([1000, 0, 0], [-1, 0, 0]), 400), null);    // gate faces the other way
  const J = track([[0, 0, 0, 0], [8, 900, 0, 0], [16, 1500, 0, 0], [24, 1510, 0, 0]]);  // 900 -> 1500 is a teleport
  assert.equal(C.crossing(J, C.makeGate([1200, 0, 0], [1, 0, 0]), 400), null);
});

test("crossing: of two passes, the one nearest the gate centre counts", () => {
  // first pass 300 u to the side, then back round and through the middle
  const T = track(path([[0, 300, 0], [2000, 300, 0], [2000, 2000, 0], [0, 2000, 0], [0, 0, 0], [2000, 0, 0]], 1000));
  const c = C.crossing(T, C.makeGate([1000, 0, 0], [1, 0, 0]), 800);
  near(c.y, 0, 1e-3, "y"); assert.ok(c.t > 5000);
});

test("A->B gate times don't depend on a run's clock offset", () => {
  const pts = path([[0, 0, 0], [3000, 0, 0]], 1500);
  const A = C.makeGate([500, 0, 0], [1, 0, 0]), B = C.makeGate([2500, 0, 0], [1, 0, 0]);
  const t1 = track(pts), t2 = track(pts.map(p => [p[0] + 137, p[1], p[2], p[3]]));
  const d = T => C.crossing(T, B, 400).t - C.crossing(T, A, 400).t;
  near(d(t1), d(t2), 1e-6); near(d(t1), 2000 / 1.5, 0.01);
});

test("matchRun: the reference against itself follows its own line", () => {
  const R = ref(path([[0, 0, 0], [1000, 0, 0], [1000, 1000, 200], [0, 1000, 0]], 1200));
  C.matchRun(R, R);
  for (let i = 0; i < R.n; i++) near(R.prog[i], R.L[i], 1e-6);
});

test("matchRun: a parallel, slower line maps to the same distances", () => {
  const R = ref(path([[0, 0, 0], [3000, 0, 0]], 1500));
  const T = track(path([[0, 60, 0], [3000, 60, 0]], 900));
  C.matchRun(T, R);
  for (let i = 0; i < T.n; i++) near(T.prog[i], Math.min(T.x[i], 3000), 2);
});

test("matchRun: monotonic, and survives standing still at the start", () => {
  const R = ref([...Array(40)].map((_, i) => [i * 8, 0, 0, 0]).concat(path([[0, 0, 0], [2000, 0, 0]], 1000, 320)));
  const T = track(path([[0, 0, 0], [2000, 0, 0]], 800));
  C.matchRun(T, R);
  for (let i = 1; i < T.n; i++) assert.ok(T.prog[i] >= T.prog[i - 1]);
  near(T.prog[T.n - 1], 2000, 5);
});

test("matchRun: out-and-back lane is not matched backwards", () => {
  // out along y = 0, back along y = 150 (a U-turn lane), then on
  const W = [[0, 0, 0], [3000, 0, 0], [3000, 150, 0], [0, 150, 0], [0, 1500, 0]];
  const R = ref(path(W, 1500));
  const T = track(path(W.map(([x, y, z]) => [x, y + 20, z]), 1100));
  C.matchRun(T, R);
  const half = T.prog[T.n - 1];
  near(half, R.L[R.n - 1], 30, "end");
  // on the way back (x decreasing, y ~ 170) the match must be on the return leg, beyond the turn
  for (let i = 0; i < T.n; i++) if (T.y[i] > 160 && T.y[i] < 180 && T.x[i] < 1500) assert.ok(T.prog[i] > 3150, `frame ${i}: ${T.prog[i]}`);
});

test("matchRun: doesn't jump to a later stretch that crosses the line (ancientmemories)", () => {
  // the reference later comes back across its first leg at x = 1000
  const R = ref(path([[0, 0, 0], [2000, 0, 0], [2000, 600, 0], [1000, 600, 0], [1000, -1000, 0]], 1500));
  const T = track(path([[0, 30, 0], [2000, 30, 0], [2000, 630, 0], [1030, 630, 0], [1030, -1000, 0]], 1300));
  C.matchRun(T, R);
  const turn = T.x.findIndex(x => x >= 1999);                   // frames before it are the first leg
  assert.ok(turn > 100);
  for (let i = 0; i < turn; i++) if (T.x[i] < 1900) near(T.prog[i], T.x[i], 40, `first leg, frame ${i}`);  // corners are ambiguous
  near(T.prog[T.n - 1], R.L[R.n - 1], 60, "end");
});

test("matchRun: overshooting the reference's turn doesn't slide back (nfsdrag)", () => {
  const R = ref(path([[0, 0, 0], [3000, 0, 0], [3000, 150, 0], [0, 150, 0], [0, 1500, 0]], 1500));
  const T = track(path([[0, 10, 0], [3300, 10, 0], [3300, 160, 0], [0, 160, 0], [0, 1500, 0]], 1100));  // turns 300 u later
  C.matchRun(T, R);
  for (let i = 0; i < T.n; i++) if (T.y[i] > 155 && T.y[i] < 165 && T.x[i] < 2000) assert.ok(T.prog[i] > 3150 + (2000 - T.x[i]) * 0.5, `return leg, frame ${i}: ${T.prog[i]}`);
  near(T.prog[T.n - 1], R.L[R.n - 1], 60, "end");
});

test("matchRun: catches up after the reference hops over something", () => {
  const R = ref(path([[0, 0, 0], [800, 0, 0], [1000, 0, 300], [1200, 0, 0], [3000, 0, 0]], 1500));
  const T = track(path([[0, 0, 0], [3000, 0, 0]], 1400));       // runs straight under the hop
  C.matchRun(T, R);
  const i = T.x.findIndex(x => x > 2500);
  near(T.prog[i] - (R.L[R.n - 1] - (3000 - T.x[i])), 0, 40, "after the hop");
});

test("atPlace / atTime interpolate", () => {
  const R = ref(path([[0, 0, 0], [2000, 0, 0]], 1000));
  C.matchRun(R, R);
  const a = C.atPlace(R, 1500); near(a.t, 1500, 0.5); near(a.x, 1500, 0.5);
  assert.equal(C.atPlace(R, 5000), null);
  const b = C.atTime(R, 750); near(b.x, 750, 0.5);
  near(C.atTime(R, -100).x, 0, 1e-9); near(C.atTime(R, 1e9).x, 2000, 1e-3);
});

test("matchRun: a stretch on another route is flagged off-route, the rest isn't", () => {
  const R = ref(path([[0, 0, 0], [4000, 0, 0]], 1500));
  // same start and end, but a 1200 u detour sideways in the middle
  const T = track(path([[0, 20, 0], [1000, 20, 0], [1500, 1200, 0], [2500, 1200, 0], [3000, 20, 0], [4000, 20, 0]], 1300));
  C.matchRun(T, R);
  for (let i = 0; i < T.n; i++) {
    if (T.x[i] < 900 || T.x[i] > 3100) assert.ok(T.off[i] < 50, `on route, frame ${i}: ${T.off[i]}`);
    if (T.y[i] > 1100) assert.ok(T.off[i] > C.OFF_ROUTE, `detour, frame ${i}: ${T.off[i]}`);
  }
  assert.ok(C.atPlace(T, 500).off < 50);
});

// ------------------------------------------------------------------ stats, ribbon, file fields
test("parseTrack reads older 8-field files (missing fields = 0)", () => {
  const old = ["t", "x", "y", "z", "yaw", "pitch", "speed", "vz"];
  const a = new Float32Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 11, 12, 13, 14, 15, 16, 17]);
  const T = C.parseTrack(a.buffer, old);
  assert.equal(T.n, 2);
  assert.deepEqual([T.x[1], T.speed[1], T.flags[1], T.nz[1]], [11, 16, 0, 0]);
});

test("runStats: distance, speeds and time shares on a straight line", () => {
  // 1000 u along x in 1 s (125 frames of 8 ms): first half on the ground, then 25% on a ramp face, then air
  const pts = [];
  for (let i = 0; i <= 125; i++) {
    const fl = i < 63 ? C.F_GROUND : i < 94 ? C.F_CONTACT | C.F_FACE : 0;
    pts.push([i * 8, i * 8, 0, 0, 0, fl]);
  }
  const st = C.runStats(track(pts), 0, 1000);
  near(st.distance, 1000, 1e-3, "distance");
  near(st.hdist, 1000, 1e-3);
  near(st.avg, 1000, 1, "avg");
  near(st.max, 1000, 1);
  near(st.ground, 0.504, 0.01, "ground"); near(st.ramp, 0.248, 0.01, "ramp"); near(st.air, 0.248, 0.01, "air");
  near(st.ground + st.ramp + st.air, 1, 1e-9);
  assert.equal(st.sync, null);                                      // no turning in the air
});

test("runStats: contact without a map face (a push) counts as air, not ramp", () => {
  const pts = []; for (let i = 0; i <= 50; i++) pts.push([i * 8, i * 8, 0, 0, 0, C.F_CONTACT]);
  const st = C.runStats(track(pts), 0, 400);
  near(st.ramp, 0, 1e-9); near(st.air, 1, 1e-9);
});

test("runStats: sync and strafes", () => {
  // air strafing: 4 strafes of 10 frames, turning left with A then right with D; in the 3rd strafe 4 frames use the
  // wrong key, and 2 frames hold no key while turning
  const pts = []; let yaw = 0;
  for (let i = 0; i < 40; i++) {
    const st = Math.floor(i / 10), left = st % 2 === 0;
    let keys = left ? C.F_LEFT : C.F_RIGHT;
    if (st === 2 && i % 10 < 4) keys = C.F_RIGHT;                    // wrong key
    if (st === 3 && i % 10 < 2) keys = 0;                           // no key
    pts.push([i * 8, i * 10, 0, 0, yaw, keys]);
    yaw += left ? 1.5 : -1.5;
  }
  const s = C.runStats(track(pts), 0, 39 * 8);
  // turning frames = 39 (the last frame has no next); good = 39 - 4 wrong - 2 no key
  near(s.sync, 33 / 39, 1e-9, "sync");
  assert.equal(s.strafes, 3);                                       // L, R, (R) L, R: the wrong-key frames extend the R strafe
});

test("runStats: sync ignores ground and ramp frames, yaw wraps at 180", () => {
  const pts = [];
  for (let i = 0; i < 20; i++) pts.push([i * 8, i * 10, 0, 0, 179 + i * 0.5 - (i * 0.5 + 179 > 180 ? 360 : 0),
    i < 10 ? C.F_LEFT : C.F_RIGHT | C.F_CONTACT | C.F_FACE]);
  const s = C.runStats(track(pts), 0, 200);
  near(s.sync, 1, 1e-9);                       // the left turns across +-180 count as left; D on the ramp ignored
});

test("runStats: an A -> B window counts only its frames", () => {
  const pts = []; for (let i = 0; i <= 125; i++) pts.push([i * 8, i * 8, 0, 0]);
  const T = track(pts);
  const st = C.runStats(T, 200, 600);
  near(st.time, 400, 1e-9); near(st.distance, 400, 1e-6, "window distance");
});

test("runStats: jumps on the ground are counted once per press, teleports add no distance", () => {
  const pts = [];
  for (let i = 0; i < 30; i++) pts.push([i * 8, i < 15 ? i * 5 : 5000 + i * 5, 0, 0, 0,
    C.F_GROUND | ((i >= 3 && i < 6) || (i >= 20 && i < 22) ? C.F_JUMP : 0)]);
  const st = C.runStats(track(pts), 0, 240);
  assert.equal(st.jumps, 2);
  near(st.distance, 28 * 5, 1e-6, "teleport skipped");
});

test("ribbon: a strip in the face's plane along contact stretches only", () => {
  // sliding along +x on a 60 deg surf ramp (normal (0, -sin 60, cos 60)): the strip's sides lie in that plane
  const ny = -Math.sin(Math.PI / 3), nz = Math.cos(Math.PI / 3), pts = [];
  for (let i = 0; i < 10; i++) pts.push([i * 8, i * 10, 0, 100, 0, i < 6 ? C.F_CONTACT | C.F_FACE : 0, 0, ny, nz]);
  const tri = C.ribbon(track(pts), 14);
  assert.equal(tri.length, 5 * 18);                                // 5 segments between the 6 contact frames
  for (let j = 0; j < tri.length; j += 3) {
    const oy = tri[j + 1], oz = tri[j + 2] - 100;                   // offset from the path
    near(Math.hypot(oy, oz), 7, 1e-4, "half width");
    near(oy * ny + oz * nz, 0, 1e-4, "in the face plane");
  }
});

test("runStats: a flat face (floor without the ground flag) counts as ground; the ribbon skips it", () => {
  const pts = []; for (let i = 0; i <= 50; i++) pts.push([i * 8, i * 8, 0, 0, 0, C.F_CONTACT | C.F_FACE, 0, 0, 1]);
  const T = track(pts), st = C.runStats(T, 0, 400);
  near(st.ground, 1, 1e-9); near(st.ramp, 0, 1e-9);
  assert.equal(C.ribbon(T).length, 0);
});

test("runStats: the frame straddling the window's end counts only its part", () => {
  const pts = []; for (let i = 0; i <= 10; i++) pts.push([i * 8, i * 8, 0, 0]);
  near(C.runStats(track(pts), 0, 36).distance, 36, 1e-9);
  near(C.runStats(track(pts), 5, 36).distance, 31, 1e-9);         // and the one straddling its start
});

test("runStats: a curved ramp's facet at nz 0.72 without the ground flag is still ramp", () => {
  const pts = []; for (let i = 0; i <= 50; i++) pts.push([i * 8, i * 8, 0, 0, 0, C.F_CONTACT | C.F_FACE, -0.69, 0, 0.72]);
  const T = track(pts);
  near(C.runStats(T, 0, 400).ramp, 1, 1e-9);
  assert.ok(C.ribbon(T).length > 0);
});

test("runStats: a steep face with the demo's ground flag (curved ramp bottom) is ramp, a floor is ground", () => {
  const pts = [];
  for (let i = 0; i <= 50; i++) pts.push([i * 8, i * 8, 0, 0, 0, C.F_GROUND | C.F_CONTACT | C.F_FACE, -0.75, 0, i < 25 ? 0.66 : 1]);
  const st = C.runStats(track(pts), 0, 400);
  near(st.ramp, 0.5, 0.02); near(st.ground, 0.5, 0.02);
});

test("travelYaw: the direction of travel, not the strafing view; cut at teleports", () => {
  // moving +y at 1000 u/s while the view swings +-40 deg around it every frame
  const pts = []; for (let i = 0; i < 100; i++) pts.push([i * 8, 0, i * 8, 0, 90 + (i % 2 ? 40 : -40)]);
  near(C.travelYaw(track(pts), 400), 90, 1e-6);
  // a teleport at 400 ms to somewhere else, then moving -x: right after it the direction is -x, not the jump's
  const q = []; for (let i = 0; i < 50; i++) q.push([i * 8, i * 8, 0, 0]);
  for (let i = 0; i < 50; i++) q.push([400 + i * 8, 5000 - i * 8, 3000, 0]);
  const T = track(q); T.jump[50] = 1;
  near(Math.abs(C.travelYaw(T, 450)), 180, 1e-6);
  near(C.travelYaw(T, 200), 0, 1e-6);
});

test("travelYaw: standing still falls back to the view yaw", () => {
  const pts = []; for (let i = 0; i < 60; i++) pts.push([i * 8, 100, 100, 0, 33]);
  near(C.travelYaw(track(pts), 200), 33, 1e-4);
});

test("viewAt: yaw interpolates across the 360 wrap; pitch and duck come through", () => {
  const T = track([[0, 0, 0, 0, 179, 0, 0, 0, 0, 10], [10, 1, 0, 0, -179, C.F_DUCK, 0, 0, 0, 20]]);
  const v = C.viewAt(T, 5);
  near(C.angDiff(v.yaw, 180), 0, 1e-4); near(v.pitch, 15, 1e-4);
});

test("chasePose: behind and above the point along the yaw; eyesPose: eye height, pitch down = looking down", () => {
  const c = C.chasePose([100, 200, 300], 90, 200, 30);
  near(c.cam[0], 100, 1e-6); near(c.cam[1], 200 - 200 * Math.cos(Math.PI / 6), 1e-6); near(c.cam[2], 300 + 100, 1e-6);
  assert.deepEqual(c.target, [100, 200, 320]);
  const T = track([[0, 10, 20, 30, 0, 0, 0, 0, 0, 45], [10, 10, 20, 30, 0, 0, 0, 0, 0, 45]]);
  const e = C.eyesPose(T, 0);
  assert.deepEqual(e.cam, [10, 20, 30 + C.EYE_Z]);
  near(e.target[0] - e.cam[0], 100 * Math.SQRT1_2, 1e-4); near(e.target[2] - e.cam[2], -100 * Math.SQRT1_2, 1e-4);
});

test("energySpeed: speed and height trade 1:1 as on a frictionless slide; atTime gives vz", () => {
  near(C.energySpeed(300, 400, 0, 0), 500, 1e-9);
  // falling 100 u from rest: v^2 = 2 g h = 160000 -> 400 u/s; the same energy as at the top
  near(C.energySpeed(0, -400, 0, -0), C.energySpeed(0, 0, 100, 0), 1e-9);
  near(C.energySpeed(0, 0, -50, 0), 0, 1e-9);                     // below the datum: clamped at 0
  const T = track([[0, 0, 0, 0], [10, 0, 0, 10], [20, 0, 0, 20]]);
  near(C.atTime(T, 10).vz, 1000, 1e-3);
});

test("gates: ordered along the route, slicing a run into segments start -> gates -> finish", () => {
  const T = track(path([[0, 0, 0], [2000, 0, 0]], 1000));          // 2 s along +x at 1000 u/s
  const g = x => C.makeGate([x, 0, 0], [1, 0, 0]);
  const off = C.makeGate([1000, 5000, 0], [1, 0, 0]);               // nowhere near the line: missed
  const ord = C.orderGates(T, [g(1500), g(500), g(1000)], 400);
  assert.deepEqual(ord.map(x => x.p[0]), [500, 1000, 1500]);
  const seg = C.segments(T, ord, 400, 2000);
  assert.equal(seg.length, 4);
  near(seg[0][0], 0, 1e-9); near(seg[0][1], 500, 1); near(seg[1][1], 1000, 1); near(seg[2][1], 1500, 1); near(seg[3][1], 2000, 1e-9);
  const s2 = C.segments(T, [g(500), off, g(1500)], 400, 2000);      // a missed gate voids the two segments around it
  assert.ok(s2[0] && !s2[1] && !s2[2] && s2[3]);
  assert.deepEqual(C.segments(T, [], 400, 2000), [[0, 2000]]);
});

test("splitGrid: a row per segment (or gate), a cell per run, gaps against one run, the best per row", () => {
  // boundaries: [timer start, gate 1, gate 2, finish]; run 1 misses gate 2
  const b = [[0, 500, 1200, 2000], [0, 450, 1300, 2100], [0, 520, null, 2300]];
  const seg = C.splitGrid(b, 0, "seg");
  assert.equal(seg.rows.length, 4);                                  // start->1, 1->2, 2->finish, whole run
  assert.deepEqual(seg.rows[0].cells.map(c => c.v), [500, 450, 520]);
  assert.deepEqual(seg.rows[0].cells.map(c => c.d), [0, -50, 20]);
  assert.equal(seg.rows[0].best, 1);
  assert.equal(seg.rows[1].cells[2], null);                          // a missed gate voids the segments around it
  assert.equal(seg.rows[2].cells[2], null);
  assert.equal(seg.rows[1].best, 0);                                 // 700 vs 850
  assert.deepEqual(seg.rows[3].cells.map(c => c.v), [2000, 2100, 2300]);
  assert.equal(seg.sumBest, 450 + 700 + 800);
  const gate = C.splitGrid(b, 1, "gate");                            // the time at gate 1, gate 2, finish
  assert.equal(gate.rows.length, 3);
  assert.deepEqual(gate.rows[1].cells.map(c => c && c.d), [-100, 0, null]);
  assert.equal(gate.rows[1].best, 0);
  assert.equal(gate.sumBest, null);
  const noRef = C.splitGrid(b, 2, "seg");                           // gaps against a run that missed: no gap, still a value
  assert.equal(noRef.rows[1].cells[0].d, null);
  assert.equal(noRef.rows[1].cells[0].v, 700);
  assert.deepEqual(C.splitGrid([[0, 2000]], 0, "seg").rows.map(r => r.cells[0].v), [2000, 2000]);
});

test("stepFrame: one or more of the run's own frames forward / back from any time, clamped", () => {
  const T = track([[0, 0, 0, 0], [8, 1, 0, 0], [16, 2, 0, 0], [23, 3, 0, 0], [31, 4, 0, 0]]);
  assert.equal(C.stepFrame(T, 8, 1), 16);       // on a frame
  assert.equal(C.stepFrame(T, 8, -1), 0);
  assert.equal(C.stepFrame(T, 10, 1), 16);      // between frames: to the next one
  assert.equal(C.stepFrame(T, 10, -1), 8);      //                  back to the one before
  assert.equal(C.stepFrame(T, 0, 3), 23);
  assert.equal(C.stepFrame(T, 31, 5), 31);      // clamped at the ends
  assert.equal(C.stepFrame(T, 8, -10), 0);
});

test("camCarry: the free camera shifts by the run's movement since its last position, not across a run switch", () => {
  let c = C.camCarry(null, "1", [10, 20, 30]);
  assert.equal(c.shift, null);                  // first position: nothing to shift by
  c = C.camCarry(c.prev, "1", [15, 18, 30]);
  assert.deepEqual(c.shift, [5, -2, 0]);
  c = C.camCarry(c.prev, "2", [500, 0, 0]);     // another run: no jump to it
  assert.equal(c.shift, null);
  c = C.camCarry(c.prev, "2", [520, 0, -4]);
  assert.deepEqual(c.shift, [20, 0, -4]);
  assert.deepEqual(c.prev, { id: "2", p: [520, 0, -4] });
});

test("isTyping: text fields keep the keys after a click; buttons, checkboxes and the page don't", () => {
  // the add-map fields sit inside <label>s: a label click must not blur them (nothing could be typed)
  assert.equal(C.isTyping({ tagName: "INPUT", type: "text" }), true);
  assert.equal(C.isTyping({ tagName: "INPUT", type: "number" }), true);
  assert.equal(C.isTyping({ tagName: "INPUT" }), true);                 // no type attribute = text
  assert.equal(C.isTyping({ tagName: "TEXTAREA" }), true);
  for (const el of [{ tagName: "INPUT", type: "checkbox" }, { tagName: "INPUT", type: "range" }, { tagName: "BUTTON" },
                    { tagName: "SELECT" }, { tagName: "BODY" }, null, undefined])
    assert.equal(C.isTyping(el), false);
});

test("timerMarks: the start is where the track's time is 0, the stop at the official time; estimates flagged", () => {
  const T = { n: 4, t: [-100, 0, 500, 1000], x: [0, 10, 60, 110], y: [0, 0, 0, 0], z: [5, 5, 5, 5], speed: [0, 0, 0, 0],
              vz: [0, 0, 0, 0], jump: [false, false, false, false] };
  const [s, e] = C.timerMarks(T, { time_ms: 750, t0_method: "button-exact" });
  assert.deepEqual([s.kind, s.x, s.exact], ["start", 10, true]);     // exactly the start frame
  assert.deepEqual([e.kind, e.x, e.t], ["stop", 85, 750]);
  // the stop frame the build found (the press / finish touch) wins over start + official time
  assert.deepEqual(C.timerMarks(T, { time_ms: 750, stop_ms: 760, t0_method: "button-exact" })[1].t, 760);
  assert.equal(C.timerMarks(T, { time_ms: 750, t0_method: "post-roll" })[0].exact, false);
  assert.equal(C.timerMarks(T, { time_ms: 750 })[0].exact, false);
});

test("lookTurn: a drag turns the view about the camera, not the map's middle", () => {
  const cam = [1000, 0, 0], tgt = [6000, 0, 0];                      // looking +x, 5000 u ahead
  const half = C.lookTurn(cam, tgt, 300, 0, 600, 400);              // half the view height to the right = 90 degrees
  assert.ok(Math.abs(half[0] - 1000) < 1e-6 && Math.abs(half[1] + 5000) < 1e-6, half.join());   // now looking -y, same distance
  const near = C.lookTurn(cam, [1001, 0, 0], 0, 0, 600, 400);       // a target too close is pushed out to minR
  assert.ok(Math.abs(near[0] - 1400) < 1e-6);
  const up = C.lookTurn(cam, tgt, 0, -100000, 600, 400);            // pitch stops short of straight up
  assert.ok(up[2] < 5000 && up[2] > 4990);
});

test("flySpeed: auto is fast only on huge maps", () => {
  assert.equal(C.flySpeed("auto", 30000), 3000);
  assert.equal(C.flySpeed("auto", 6000), 900);
  assert.equal(C.flySpeed("normal", 30000), 900);
  assert.equal(C.flySpeed("fast", 6000), 3000);
  assert.equal(C.flySpeed("bogus", 6000), 900);
});

test("gates: their own size counts for crossings; a resize keeps the far edge, a move stays in the plane", () => {
  const T = track(path([[0, 0, 0], [2000, 0, 0]], 1000));
  const g = C.makeGate([1000, 300, 0], [1, 0, 0]);
  assert.equal(C.crossing(T, g, 200), null);                          // 300 u off the line, half size 200: missed
  const s = g.u[1] < 0 ? 1 : -1;                                      // which edge of u faces the line (y = 0)
  const wide = C.gateEdit(g, 200, s > 0 ? "u+" : "u-", [s * 400, 0]); // drag that edge 400 u toward the line
  assert.ok(C.crossing(T, wide, 200), "the widened gate reaches the line");
  near(C.gateHalf(wide, 200)[0], 400, 1e-9, "half width 200 + 400/2");
  near(wide.p[1], 100, 1e-9, "centre moved 200 u toward the line");
  near(wide.p[1] + 400, 500, 1e-9, "the far edge stays at y = 500");
  assert.equal(C.gateHalf(C.gateEdit(g, 200, "v+", [0, -10000]), 200)[1], C.GATE_MIN);   // never below the minimum
  const moved = C.gateEdit(g, 200, "move", [0, 50]);                   // 50 u up its v axis (+z)
  near(moved.p[2], 50, 1e-9); near(moved.p[0], 1000, 1e-9);
  near(C.gateEdit(g, 200, "n", [-400]).p[0], 600, 1e-9);               // along the route
});

test("gates: link format, old 6-number gates and new 8-number ones; junk refused", () => {
  const g = C.gateFromList([100, 0, 36, 1, 0, 0]);
  assert.equal(g.hu, undefined);
  assert.deepEqual(C.gateToList(g), [100, 0, 36, 1, 0, 0]);
  const s = C.gateFromList([100, 0, 36, 1, 0, 0, 250, 90]);
  assert.deepEqual([s.hu, s.hv], [250, 90]);
  assert.deepEqual(C.gateToList(s), [100, 0, 36, 1, 0, 0, 250, 90]);
  assert.equal(C.gateFromList([1, 2, 3, 0, 0, 0]), null);              // no direction
  assert.equal(C.gateFromList([1, 2, 3, 1, 0]), null);
  assert.equal(C.gateFromList([1, 2, 3, 1, 0, 0, NaN, 4]), null);
  assert.equal(C.gateFromList("x"), null);
  assert.equal(C.gateFromList([0, 0, 0, 1, 0, 0, 1e9, 1e9]).hu, 20000);   // a link can't make a giant
});

test("timerShapes: buttons with their reach (box padded 1 u), zone boxes, nothing else", () => {
  const b = C.timerShapes({ kind: "button", start_box: [0, 0, 0, 10, 10, 10], finish_box: [100, 0, 0, 110, 10, 10] });
  assert.deepEqual(b, [{ role: "start", box: [-1, -1, -1, 11, 11, 11], reach: 64 }, { role: "stop", box: [99, -1, -1, 111, 11, 11], reach: 64 }]);
  const z = C.timerShapes({ kind: "zones", start: [0, 0, 0, 5, 5, 5], end: [9, 9, 9, 20, 20, 20] });
  assert.deepEqual(z.map(s => [s.role, s.reach]), [["start", 0], ["stop", 0]]);
  assert.deepEqual(C.timerShapes({ kind: "planes", start: {} }), []);
  assert.deepEqual(C.timerShapes(null), []);
  assert.deepEqual(C.timerShapes({ kind: "button", start_box: [0, 0, "x", 1, 1, 1], finish_box: [5, 5, 5, 1, 1, 1] }), []);   // junk, inside-out
  assert.equal(C.timerShapes({ kind: "button", start_box: [0, 0, 0, 1, 1, 1] }).length, 1);      // no stop button
  // timers.json maps: a trigger start and a button stop (twizburglar), drawn like the others
  const k = C.timerShapes({ kind: "known", start: { trigger: [0, 0, 0, 5, 5, 5] }, stop: { button: [10, 10, 10, 12, 12, 12] } });
  assert.deepEqual(k, [{ role: "start", box: [0, 0, 0, 5, 5, 5], reach: 0 }, { role: "stop", box: [9, 9, 9, 13, 13, 13], reach: 64 }]);
  assert.deepEqual(C.timerShapes({ kind: "known", start: { zone: [0, 0, 0, 1, 1, 1] }, stop: null }).length, 1);
});

test("scriptVersion: the published page's viewer version, none on the local viewer", () => {
  assert.equal(C.scriptVersion('<script src="core.js?v=1111111111"></script><script src="app.js?v=2afaafbcd3"></script>'), "2afaafbcd3");
  assert.equal(C.scriptVersion('<script src="app.js"></script>'), null);
  assert.equal(C.scriptVersion(null), null);
});

test("finishOffset: the median gap between the replay's finish and the official time, Surf Gateway runs only", () => {
  const runs = [{ time_ms: 52670, stop_ms: 52557 }, { time_ms: 52710, stop_ms: 52595 }, { time_ms: 52750, stop_ms: 52634 },
                { tas: true, time_ms: 51993.6, stop_ms: 51993.6 }, { time_ms: 53000 }];
  assert.equal(C.finishOffset(runs), -115);
  assert.ok(Math.abs(C.finishOffset(runs)) >= C.OFFSET_NOTE_MS);              // utopia gets the note
  assert.equal(C.finishOffset([{ time_ms: 100, stop_ms: 104 }]), 4);         // a few ms: below the note
  assert.equal(C.finishOffset([{ time_ms: 100 }]), null);
  assert.equal(C.finishOffset([]), null);
});

test("mapOrder: recent first then A-Z; search by any words, names starting with it first", () => {
  const maps = ["surf_toba", "surf_boreas_b3", "surf_demise_b1", "surf_src_hades2", "surf_360_rmk", "surf_lostzone_2"]
    .map(m => ({ map: m, tas: m === "surf_toba" }));
  const names = l => l.map(m => m.map);
  assert.deepEqual(names(C.mapOrder(maps, "")), ["surf_360_rmk", "surf_boreas_b3", "surf_demise_b1", "surf_lostzone_2", "surf_src_hades2", "surf_toba"]);
  const r = C.mapOrder(maps, "", ["surf_toba", "surf_gone", "surf_demise_b1", "surf_toba"]);
  assert.deepEqual(names(r).slice(0, 3), ["surf_toba", "surf_demise_b1", "surf_360_rmk"]);   // unknown / repeated names skipped
  assert.deepEqual(r.map(m => m.recent).slice(0, 3), [true, true, false]);
  assert.equal(r.length, maps.length);                                    // every map once
  assert.equal(r[0].tas, true);
  assert.deepEqual(names(C.mapOrder(maps, "dem")), ["surf_demise_b1"]);
  assert.deepEqual(names(C.mapOrder(maps, "DEMISE b1")), ["surf_demise_b1"]);   // words, any case
  assert.deepEqual(names(C.mapOrder(maps, "s")), ["surf_src_hades2", "surf_360_rmk", "surf_boreas_b3", "surf_demise_b1", "surf_lostzone_2", "surf_toba"]);
  assert.deepEqual(names(C.mapOrder(maps, "surf_bor")), ["surf_boreas_b3"]);
  assert.deepEqual(C.mapOrder(maps, "nothing like it"), []);
  const many = Array.from({ length: 12 }, (_, i) => ({ map: "surf_m" + i }));
  assert.equal(C.mapOrder(many, "", many.map(m => m.map)).filter(m => m.recent).length, C.RECENT_N);
});

test("teleports: the frame pairs a teleport jumps between", () => {
  const T = track([[0, 0, 0, 0], [8, 10, 0, 0], [16, 5000, 0, 0], [24, 5010, 0, 0]]);
  assert.deepEqual(C.teleports(T), [[1, 2]]);
  assert.deepEqual(C.teleports(track(path([[0, 0, 0], [500, 0, 0]], 1000))), []);
});

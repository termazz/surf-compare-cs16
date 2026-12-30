// Tests for web/ramps.js (two runs, ramp by ramp).  node --test tests/
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const C = require("../web/core.js");
const R = require("../web/ramps.js");

const RAMP = C.F_CONTACT | C.F_FACE, SIDE = [0, 0.8, 0.6];       // a surf ramp's normal
// legs: [to x, y, z, speed, flags, normal] from the first point on, one frame per 8 ms -> a parsed track
function run(from, legs, t0 = 0) {
  const pts = []; let t = t0, p = from;
  for (const [x, y, z, v, fl = 0, n = SIDE] of legs) {
    const len = Math.hypot(x - p[0], y - p[1], z - p[2]), k = Math.max(1, Math.round(len / v * 125));
    for (let i = 0; i < k; i++) { const f = i / k; pts.push([t, ...p.map((a, j) => a + f * ([x, y, z][j] - a)), v, fl, n]); t += len / v * 1000 / k; }
    p = [x, y, z];
  }
  pts.push([t, ...p, pts[pts.length - 1][4], 0, SIDE]);
  const a = new Float32Array(pts.length * C.NF);
  pts.forEach(([ms, x, y, z, v, fl, n], i) => a.set([ms, x, y, z, 0, 0, v, 0, fl, ...(fl & C.F_FACE ? n : [0, 0, 0])], i * C.NF));
  return C.parseTrack(a.buffer);
}
const end = T => T.t[T.n - 1];
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg || ""} ${a} vs ${b} (tol ${tol})`);
// three ramps on a straight line: x 1000-2000, 3000-4000, 5000-6000; the finish at 7000. v: the speed on ramp 1, 2, 3
const three = (v, y = 0, z = 0) => run([0, y, z], [[1000, y, z, 1000], [2000, y, z, v[0], RAMP], [3000, y, z, 1000], [4000, y, z, v[1], RAMP],
  [5000, y, z, 1000], [6000, y, z, v[2], RAMP], [7000, y, z, 1000]]);

test("the ramps of a run: bumps joined, grazes, walls, floors and the ground left out", () => {
  const T = run([0, 0, 0], [[500, 0, 0, 1000], [1000, 0, 0, 1000, RAMP], [1100, 0, 0, 1000], [1500, 0, 0, 1000, RAMP],    // a 100 ms hop: one ramp
    [2500, 0, 0, 1000], [2530, 0, 0, 1000, RAMP], [3500, 0, 0, 1000],                                                   // 30 ms: a graze
    [4000, 0, 0, 1000, RAMP, [1, 0, 0]], [5000, 0, 0, 1000], [5500, 0, 0, 1000, RAMP | C.F_GROUND, [0, 0, 1]],              // a wall; a floor
    [6500, 0, 0, 1000], [7000, 0, 0, 1000, C.F_CONTACT | C.F_GROUND], [8000, 0, 0, 1000],                                  // the ground, no face
    [8500, 0, 0, 1000, C.F_CONTACT], [9000, 0, 0, 1000]]);                                                              // a model ramp: no face
  const r = R.rampsOf(T, 0, end(T));
  assert.equal(r.length, 2);
  near(T.x[r[0].i0], 500, 10); near(T.x[r[0].i1], 1500, 10); near(T.x[r[1].i0], 8000, 10);
  assert.equal(R.rampsOf(T, 0, 5000).length, 1);                          // only what the time window holds
});

test("time lost shows on the ramp where it is lost, and the gaps add up to the gap at the finish", () => {
  const A = three([1000, 1000, 1000]), B = three([1000, 800, 1250], 60, 40), { rows } = R.compareRamps(A, B, end(A), end(B));
  assert.deepEqual(rows.map(r => [r.first, r.last]), [[1, 1], [2, 2], [3, 3]]);
  near(rows[0].gap, 0, 1); near(rows[1].gap, 250, 1); near(rows[2].gap, -200, 1);
  near(rows.reduce((s, r) => s + r.gap, 0), end(B) - end(A), 1e-6); near(rows[2].total, 50, 1);
  near(rows[1].board.b.z - rows[1].board.a.z, 40, 0.1); near(rows[1].leave.b.speed, 800, 1); near(rows[1].path, 0, 1);
  assert.ok(rows.every(r => r.touch));
  assert.deepEqual(R.rampExtremes(rows), { lose: 1, gain: 2 });
});

test("the page's own matching of the runs is left alone", () => {
  const A = three([1000, 1000, 1000]), B = three([900, 900, 900]);
  R.compareRamps(A, B, end(A), end(B));
  for (const T of [A, B]) assert.deepEqual([T.L, T.prog, T.off], [undefined, undefined, undefined]);
});

test("a longer way round and a ramp that isn't touched", () => {
  const A = three([1000, 1000, 1000]);
  const B = run([0, 0, 0], [[1000, 0, 0, 1000], [2000, 0, 0, 1000, RAMP], [3000, 0, 0, 1000], [3500, 300, 0, 1000], [4000, 0, 0, 1000],
    [5000, 0, 0, 1000], [6000, 0, 0, 1000, RAMP], [7000, 0, 0, 1000]]);
  const { rows } = R.compareRamps(A, B, end(A), end(B));
  assert.deepEqual(rows.map(r => r.touch), [true, false, true]);
  near(rows[1].path, 2 * Math.hypot(500, 300) - 1000, 3); near(rows[1].gap, rows[1].path, 3);
});

test("another route between two ramps: their stretches become one, and it goes on after it", () => {
  const A = run([0, 0, 0], [[1000, 0, 0, 1000], [2000, 0, 0, 1000, RAMP], [3000, 0, 0, 1000], [4000, 0, 0, 1000, RAMP], [6000, 0, 0, 1000],
    [7000, 0, 0, 1000, RAMP], [9000, 0, 0, 1000], [10000, 0, 0, 1000, RAMP], [11000, 0, 0, 1000]]);
  const B = run([0, 0, 0], [[1000, 0, 0, 1000], [2000, 0, 0, 1000, RAMP], [2600, 0, 0, 1000], [3000, 3000, 0, 1000], [7000, 3000, 0, 1000, RAMP],
    [7600, 0, 0, 1000], [9000, 0, 0, 1000], [10000, 0, 0, 1000, RAMP], [11000, 0, 0, 1000]]);
  const { rows } = R.compareRamps(A, B, end(A), end(B));
  assert.deepEqual(rows.map(r => [r.first, r.last]), [[1, 1], [2, 3], [4, 4]]);
  near(rows[0].gap, 0, 2); near(rows[2].gap, 0, 2); near(rows[1].gap, end(B) - end(A), 3);
  assert.equal(rows[1].board.b, null);
});

test("lanes side by side: a pass on another lap isn't the place", () => {
  // out along y = 0, a teleport back, and the same way again 300 u to the side
  const lap = (v, w) => run([0, 0, 0], [[1000, 0, 0, 1000], [2000, 0, 0, v, RAMP], [3000, 0, 0, 1000], [4000, 0, 0, v, RAMP], [5000, 0, 0, 1000],
    [0, 300, 0, 1e9], [1000, 300, 0, 1000], [2000, 300, 0, w, RAMP], [3000, 300, 0, 1000], [4000, 300, 0, w, RAMP], [5000, 300, 0, 1000]]);
  const A = lap(1000, 1000), B = lap(1000, 500), { rows } = R.compareRamps(A, B, end(A), end(B));
  assert.equal(rows.length, 4);
  rows.forEach((r, k) => near(r.gap, k < 2 ? 0 : 1000, 12, `ramp ${k + 1}`));
});

test("no finish yet, and a run without ramps", () => {
  const A = three([1000, 1000, 1000]), B = run([0, 0, 0], [[1000, 0, 0, 1000], [2000, 0, 0, 900, RAMP], [3200, 0, 0, 1000]]);
  const { rows } = R.compareRamps(A, B, end(A), null);
  assert.deepEqual(rows.map(r => [r.first, r.last, r.gap === null]), [[1, 1, false], [2, 3, true]]);
  near(rows[0].gap, 1000 / 9, 2);
  assert.deepEqual(R.rampExtremes(rows), { lose: 0, gain: -1 });
  const F = run([0, 0, 0], [[3000, 0, 0, 1000]]), G = run([0, 0, 0], [[3000, 0, 0, 500]]);
  const f = R.compareRamps(F, G, end(F), end(G)).rows;
  assert.deepEqual([f.length, f[0].last, f[0].board], [1, 0, null]); near(f[0].gap, 3000, 1);
});

test("a frame the demo repeats doesn't show in the speeds", () => {
  const A = three([1000, 1000, 1000]), B = three([1000, 1000, 1000]), k = A.x.findIndex(x => x >= 3000);     // where ramp 2 is boarded
  for (const T of [A, B]) T.speed[k] = T.speed[k + 1] = 500;
  const { a, b } = R.compareRamps(A, B, end(A), end(B)).rows[1].board;
  near(a.speed, 1000, 1); near(b.speed, 1000, 1);
});

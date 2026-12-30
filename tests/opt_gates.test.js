// Tests for web/tas/opt_gates.js: the optimizer's gate (put, move, resize, turn, tilt), what is optimized, and the limits.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const G = require("../web/tas/opt_gates.js"), O = require("../web/tas/opt_score.js");

const near = (a, b, tol = 0.11) => { assert.equal(a.length, b.length); a.forEach((x, i) => assert.ok(Math.abs(x - b[i]) <= tol, `${a} is not ${b}`)); };
const east = (size) => G.put({ x: 100, y: 0, z: 50, vx: 900, vy: 0 }, 7, size);          // across a line along +x: its left is +y

test("a new gate stands on the line, across it", () => {
  const g = east("M");
  assert.deepEqual([g.frame, g.w, g.h, g.turn, g.tilt], [7, 100, 80, 0, 0]);
  assert.deepEqual(G.geom(g), { x: 100, y: 0, yaw: 0, w: 100, zlo: 10, zhi: 90, tilt: 0 });
  const c = G.corners(g);
  near(c[0], [100, -50, 10]); near(c[2], [100, 50, 90]);
  assert.equal(G.sizeOf(g), "M");
  assert.equal(G.sizeOf({ ...g, w: 101 }), null);
});

test("what is under the pointer: a corner, an edge, the inside, nothing", () => {
  const scr = [[0, 100], [100, 100], [100, 0], [0, 0]];                                  // CORNERS' order
  assert.deepEqual(G.hit(scr, [3, 98]), { s: -1, t: -1 });
  assert.deepEqual(G.hit(scr, [97, 50]), { s: 1, t: 0 });
  assert.deepEqual(G.hit(scr, [50, 4]), { s: 0, t: 1 });
  assert.deepEqual(G.hit(scr, [50, 50]), { s: 0, t: 0 });
  assert.equal(G.hit(scr, [150, 50]), null);
  assert.equal(G.hit([null, ...scr.slice(1)], [50, 50]), null);                          // partly behind the camera
});

test("an edge or a corner resizes and the opposite side stays, however the gate is turned and tilted", () => {
  for (const g0 of [east(), G.turn(east(), 7), G.tilt(G.turn(east(), -5), 2), G.tilt(east(), -6)]) {
    const before = G.corners(g0);
    let g = G.drag(g0, { s: 1, t: 0 }, 60, 25);
    assert.deepEqual([g.w, g.h], [260, 160]);                                            // (dv does nothing on a side edge)
    let after = G.corners(g); near(after[0], before[0], 0.2); near(after[3], before[3], 0.2);
    g = G.drag(g0, { s: -1, t: 1 }, 60, 25);
    assert.deepEqual([g.w, g.h], [140, 185]);
    after = G.corners(g); near(after[1], before[1], 0.2);
    g = G.drag(g0, { s: 1, t: 1 }, -5000, -5000);
    assert.ok(g.w === 10 && g.h === 10);
    near(G.corners(g)[0], before[0], 0.2);
  }
});

test("dragged inside it moves in its own plane", () => {
  for (const g0 of [east(), G.tilt(G.turn(east(), 9), 3)]) {
    const F = G.axes(g0), g = G.drag(g0, { s: 0, t: 0 }, 30, -20), A = G.axes(g);
    near([A.x, A.y, A.z], [0, 1, 2].map((i) => [F.x, F.y, F.z][i] + 30 * F.u[i] - 20 * F.v[i]), 0.2);
    near(G.local(g0, [A.x, A.y, A.z]), [30, -20], 0.2);
    assert.deepEqual([g.w, g.h], [g0.w, g0.h]);
  }
});

test("turn and tilt go in steps and stay in range", () => {
  let g = G.turn(east(), 1); assert.equal(g.turn, 5);
  g = G.turn({ ...g, turn: 178 }, 1); assert.equal(g.turn, -177);
  assert.equal(G.tilt(east(), 9).tilt, 90); assert.equal(G.tilt(east(), -9).tilt, -90);
});

test("a flat gate is passed going down, as the judge has it", () => {
  const g = G.tilt(east(), 6);
  near(G.axes(g).n, [0, 0, -1], 1e-9);
  const down = (i) => [100, 0, 200 - 20 * i];
  assert.equal(G.crossing(20, down, G.geom(g)).i, 7);
  assert.equal(G.crossing(20, (i) => down(19 - i), G.geom(g)), null);
  const recs = Array.from({ length: 19 }, (_, i) => { const r = new Array(26).fill(0); r[0] = i; r[1] = 10; [r[11], r[12], r[13]] = down(i); r[16] = r[23] = -2000; [r[18], r[19], r[20]] = down(i + 1); return r; });
  assert.equal(O.judge(recs, 0, [G.geom(g)])[0], 1);
});

test("where a line crosses: through the gate before beside it, then the nearest in time", () => {
  const g = G.geom(east("M")), lap = (y) => (i) => [10 * (i % 40) - 0.5, i < 40 ? y : 0, 50];     // two passes, the first at y
  let c = G.crossing(80, lap(300), g);
  assert.deepEqual([c.i, c.out], [50, 0]);
  assert.ok(Math.abs(c.s - 0.05) < 1e-9);
  assert.equal(G.crossing(80, lap(0), g, { near: 9 }).i, 10);
  assert.equal(G.crossing(80, lap(0), g, { near: 60 }).i, 50);
  assert.equal(G.crossing(80, lap(0), g, { from: 20 }).i, 50);
  c = G.crossing(40, lap(300), g); assert.equal(c.out, 250);
  assert.equal(G.crossing(5, lap(0), g), null);
});

const segs = [[0, 9, true], [10, 19], [20, 29], [30, 39], [40, 49]].map(([f0, f1, locked]) => ({ f0, f1, locked: !!locked })).filter((s) => !s.locked);
const part = (picked, frame) => { const p = G.part(segs, picked, frame === undefined ? null : { frame }); return p && [p.f0, p.to, p.f1, p.segs.length, p.gate ? 1 : 0]; };
test("optimized: from the earliest picked segment to the gate, all in between", () => {
  assert.deepEqual(part([12], 35), [10, 35, 39, 3, 1]);
  assert.deepEqual(part([33, 12], 35), [10, 35, 39, 3, 1]);                             // picked in any order
  assert.deepEqual(part([22], 15), [20, 29, 29, 1, 0]);                                   // a gate before it doesn't count: what is picked
  assert.deepEqual(part([22, 41]), [20, 49, 49, 3, 0]);
  assert.equal(part([3], 35), null);                                                    // the locked start
});

test("what the browser kept: unreadable gates and limits are left out", () => {
  const g = east();
  assert.deepEqual(G.clean([g, null, { ...g, w: "x" }, { ...g, tilt: 200 }]), [g, { ...g, tilt: 90 }]);
  assert.deepEqual(G.clean({}), []);
  assert.deepEqual(G.cleanLimits({ vz_min: -5, v_max: "3", nope: 1 }), { vz_min: -5 });
  assert.deepEqual(G.cleanLimits(null), {});
});

test("the price of energy from a viewer track (the WR's), for a run that doesn't finish", () => {
  const R = require("../web/tas/opt_rate.js"), n = 201;                                   // level at 1000 u/s, 10 ms a point, 0.5 s before the start on
  const T = { n, t: [], x: [], y: [], z: [], speed: [], vz: [], flags: [] };
  for (let i = 0; i < n; i++) { T.t.push(10 * i - 500); T.x.push(10 * i); T.y.push(0); T.z.push(0); T.speed.push(1000); T.vz.push(0); T.flags.push(0); }
  const end = R.lastBefore(T, 1000); assert.equal(end, 150);
  const w = R.weights(R.ofTrack(T), end, { t0: R.lastBefore(T, 0) });
  assert.ok(Math.abs(w[100] - 0.5) < 0.02, String(w[100]));                               // 1 u/s of 1000 more over the 0.5 s left: 0.5 ms
  assert.equal(w[160], 0);                                                                // past the finish
  T.flags.fill(1, 120, 130); T.speed.fill(300, 130);                                      // a floor that stops it: energy buys nothing past it
  assert.ok(R.weights(R.ofTrack(T), end, { t0: 50 })[100] < 0.35);
});

test("limits copied from another run, and what they do to the judge", () => {
  let L = G.copied({ v_max: 900 }, "vz", -412.3);
  assert.deepEqual(L, { v_max: 900, vz_min: -442, vz_max: -382 });
  L = G.copied(L, "v", 1000);
  assert.deepEqual(L, { vz_min: -442, vz_max: -382, v_min: 950 });
  assert.ok(G.inside(L, "vz", -400) && !G.inside(L, "vz", -300) && !G.inside(L, "v", 900) && G.inside(L, "e", 1));
  for (const k of Object.keys(G.cleanLimits({ vz_min: 1, vz_max: 1, v_min: 1, v_max: 1, e_min: 1, e_max: 1 }))) assert.ok(k in O.LIMITS, k);
});

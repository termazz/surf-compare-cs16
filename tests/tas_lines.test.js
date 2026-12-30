// Tests for web/tas/lines.js: where a run rides a ramp, and when another run passed the same place.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const L = require("../web/tas/lines.js");

// records with a vertical speed per frame (10 ms each), as hlsim writes them
function records(vz, ground = []) {
  const b = new Uint8Array(108 * vz.length), dv = new DataView(b.buffer);
  vz.forEach((v, i) => { dv.setInt32(i * 108 + 4, 10, true); dv.setFloat32(i * 108 + 92, v, true); dv.setInt32(i * 108 + 96, ground[i] ? 1 : 0, true); });
  return b;
}
const fall = (n, v0 = 0) => Array.from({ length: n }, (_, i) => v0 - 8 * i);

test("a ride is where the vertical speed isn't just gravity", () => {
  const air = fall(10), ramp = Array.from({ length: 8 }, () => air[9]), after = fall(10, air[9] - 8);
  const r = L.rideFlags(records([...air, ...ramp, ...after]));
  assert.deepEqual([...r].map((x, i) => (x ? i : -1)).filter((i) => i >= 0), [10, 11, 12, 13, 14, 15, 16, 17]);
});
test("standing isn't a ride, a tap isn't, and a short hop inside a ride is", () => {
  assert.equal(L.rideFlags(records(Array(20).fill(0), Array(20).fill(1))).some(Boolean), false);
  const tap = [...fall(10), -72, -72, ...fall(10, -80)];
  assert.equal(L.rideFlags(records(tap)).some(Boolean), false);
  const hop = [0, 0, 0, 0, 0, -8, -16, -24, -24, -24, -24, -24];      // 3 frames of air between two contacts
  assert.deepEqual([...L.rideFlags(records(hop))], [0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]);
});

// a fall at 500 u/s along x onto a floor at z = -20 that it slides along, then off its edge: whole records, 15 ms each
function slide(n = 40, on = [10, 20]) {
  const b = new Uint8Array(108 * n), dv = new DataView(b.buffer), dt = 0.015, touch = {};
  let p = [0, 0, 0], v = [500, 0, -20], floor = null;
  for (let f = 0; f < n; f++) {
    const o = f * 108, set = (at, a) => a.forEach((x, i) => dv.setFloat32(o + at + 4 * i, x, true));
    dv.setInt32(o + 4, 15, true); set(44, p);
    v[2] -= 400 * dt;
    let left = dt;
    if (f >= on[0] && f < on[1]) {
      if (floor === null) floor = p[2] + v[2] * dt * 0.4;                      // 0.4 of the way through frame on[0]
      const t = Math.max(0, (floor - p[2]) / v[2]);
      p = p.map((x, i) => x + v[i] * t); touch[f] = p; v[2] = 0; left = dt - t;
    }
    p = p.map((x, i) => x + v[i] * left);
    v[2] -= 400 * dt; set(72, p); set(84, v);
  }
  return { rec: b, touch, at: (f) => [0, 4, 8].map((q) => dv.getFloat32(f * 108 + 44 + q, true)) };
}
test("the place a frame came onto the ramp, inside the frame", () => {
  const s = slide(), q = L.touchPoint(s.rec, 10);
  q.forEach((x, i) => assert.ok(Math.abs(x - s.touch[10][i]) < 0.01, `${q} vs ${s.touch[10]}`));
  assert.equal(L.touchPoint(s.rec, 0), null);
  const dv = new DataView(s.rec.buffer); dv.setFloat32(10 * 108 + 80, 5000, true);      // moved elsewhere in the frame
  assert.equal(L.touchPoint(s.rec, 10), null);
});
test("the line is cut exactly where a touch begins and ends", () => {
  const s = slide(), ride = L.rideFlags(s.rec, 1, 1, 0), touch = (f) => L.touchPoint(s.rec, f);
  const l = L.cutLine(s.at, 0, 39, ride, touch), k = l.on.indexOf(1);
  assert.deepEqual(l.pts[k], l.pts[k - 1]); assert.deepEqual(l.pts[k], touch(10)); assert.equal(l.on[k - 1], 0);
  const e = l.on.lastIndexOf(1);
  assert.deepEqual(l.pts[e], s.at(20)); assert.deepEqual(l.pts[e + 1], s.at(20)); assert.equal(l.on[e + 1], 0);
  assert.equal(l.pts.length, 40 + 3); assert.deepEqual(l.lands.map((x) => x.f), [10]);
  // a part of it: from inside the touch, up to its end, and from its end
  assert.deepEqual(L.cutLine(s.at, 12, 15, ride, touch).on, [1, 1, 1, 1]);
  assert.deepEqual(L.cutLine(s.at, 18, 20, ride, touch).on, [1, 1, 1]);
  assert.deepEqual(L.cutLine(s.at, 20, 22, ride, touch).on, [0, 0, 0]);
  assert.deepEqual(L.cutLine(s.at, 8, 11, ride, touch, (f) => f).cols, [8, 9, 10, 10, 10, 11]);
});

function line(n, speed, y = 0) {                          // along x, a point every 10 ms
  const T = { n, t: [], x: [], y: [], z: [], jump: new Uint8Array(n) };
  for (let i = 0; i < n; i++) { T.t.push(i * 10); T.x.push(speed * i / 100); T.y.push(y); T.z.push(0); }
  return T;
}
test("when the other run passed here, between its frames", () => {
  const G = line(1000, 1000, 50);
  assert.ok(Math.abs(L.passed(G, [2005, 0, 0], 2300) - 2005) < 1e-6);
});
test("no time where it never came near, or only outside the time looked at", () => {
  const G = line(2000, 1000);
  assert.equal(L.passed(G, [2000, 5000, 0], 2000), null);
  assert.equal(L.passed(G, [15000, 0, 0], 2000), null);
});

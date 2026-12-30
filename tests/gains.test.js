// Tests for web/gains.js: the speed a run gains and loses by itself, with falling and climbing left out.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const G = require("../web/gains.js");

// a flight played frame by frame as the games do: half of gravity before the move and half after it.
// each(i, v) changes the speed v at frame i; lift(i) moves the recorded height (ducking); flags(i)
function fly({ n = 200, ms = 10, v = [2000, 0, 500], each = () => {}, lift = () => 0, flags = () => 0 }) {
  const T = { n, t: [], x: [], y: [], z: [], flags: [], jump: new Uint8Array(n) }, p = [0, 0, 5000];
  v = v.slice();
  for (let i = 0; i < n; i++) {
    T.t.push(i * ms); T.x.push(p[0]); T.y.push(p[1]); T.z.push(p[2] + lift(i)); T.flags.push(flags(i));
    each(i, v, p, T);
    v[2] -= 400 * ms / 1000;
    for (let k = 0; k < 3; k++) p[k] += v[k] * ms / 1000;
    v[2] -= 400 * ms / 1000;
  }
  return T;
}
const strafe = (share) => (i, v) => {                     // 30 u/s square to the travel: the best strafe there is
  const s = Math.hypot(v[0], v[1]), a = 30 * Math.sqrt(share), d = [-v[1] / s * a, v[0] / s * a];
  v[0] += d[0]; v[1] += d[1];
};
const near = (a, b, tol, what) => assert.ok(Math.abs(a - b) <= tol, `${what}: ${a}, not ${b}`);

test("climbing and falling gain nothing", () => {
  const g = G.gainsOf(fly({}));
  g.rate.forEach((r, i) => near(r, 0, 0.01, `frame ${i}`));
  assert.equal(g.hits.length, 0);
});
test("the best strafe is 1 at any speed and frame length, half of it is a half", () => {
  for (const [v, ms] of [[600, 10], [4000, 10], [2000, 15], [2000, 7]]) {
    near(G.gainsOf(fly({ v: [v, 0, 0], ms, each: strafe(1) })).rate[100], 1, 0.02, `${v} u/s, ${ms} ms`);
  }
  near(G.gainsOf(fly({ each: strafe(0.5) })).rate[100], 0.5, 0.02, "half");
});
test("on a ramp half of it is the most there is", () => {
  near(G.gainsOf(fly({ each: strafe(0.5), flags: () => 2 })).rate[100], 1, 0.02, "ramp");
});
test("a wall is one hit, with the speed it cost and where", () => {
  const g = G.gainsOf(fly({ v: [2000, 0, 0], each: (i, v) => { if (i === 100) v[0] = 1900; } }));
  assert.equal(g.hits.length, 1);
  assert.equal(g.hits[0].i, 100);
  near(g.hits[0].loss, 100, 10, "loss");
  assert.ok(g.rate[100] < -1);
  near(g.rate[80], 0, 0.01, "before it");
});
test("a small touch is no hit", () => {
  assert.equal(G.gainsOf(fly({ v: [2000, 0, 0], each: (i, v) => { if (i === 100) v[0] = 1995; } })).hits.length, 0);
});
test("ducking in the air moves the player's middle, not its speed", () => {
  const g = G.gainsOf(fly({ ms: 15, lift: (i) => (i >= 60 && i < 120 ? 8.5 : 0) }));
  assert.equal(g.hits.length, 0);
  g.rate.forEach((r, i) => near(r, 0, 0.05, `frame ${i}`));
});
test("a frame the demo holds twice is no hit", () => {
  const T = fly({ v: [2000, 0, 0] });                     // from frame 100 on each place is recorded a frame late
  for (const k of ["x", "y", "z"]) { T[k].splice(100, 0, T[k][99]); T[k].pop(); }
  assert.equal(G.gainsOf(T).hits.length, 0);
});
test("a teleport is neither a gain nor a hit", () => {
  const T = fly({ v: [2000, 0, 0], each: (i, v, p) => { if (i === 100) { p[0] += 5000; v[0] = 300; } } });
  T.jump[101] = 1;
  const g = G.gainsOf(T);
  assert.equal(g.hits.length, 0);
  g.rate.forEach((r, i) => near(r, 0, 0.05, `frame ${i}`));
});
test("red for losing, green for the best strafe, clamped", () => {
  const [bad, even, good] = [-5, 0, 3].map(G.gainColor);
  assert.deepEqual(bad, G.gainColor(-1)); assert.deepEqual(good, G.gainColor(1));
  assert.ok(bad[0] > 0.9 && bad[1] < 0.3); assert.ok(good[1] > 0.8 && good[0] < 0.3); assert.ok(Math.min(...even) > 0.8);
});

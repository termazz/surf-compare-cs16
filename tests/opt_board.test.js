// opt_board.js: which ramp a segment is for (the route's rides, the map's faces) and the numbers behind its strafes
'use strict';
const test = require('node:test'), assert = require('node:assert');
const B = require('../web/tas/opt_board.js');

// a route along +x at 1000 u/s, a point every 10 ms: rides at 1-2 s, 3-4 s (a gap of 0.1 s in it) and 5-6 s
function route() {
  const T = { n: 800, t: [], x: [], y: [], z: [], flags: [] };
  for (let i = 0; i < T.n; i++) {
    const s = i / 100, on = (s >= 1 && s < 2) || (s >= 3 && s < 4 && !(s > 3.4 && s < 3.5)) || (s >= 5 && s < 6);
    T.t.push(i * 10); T.x.push(10 * i); T.y.push(0); T.z.push(0); T.flags.push(on ? 2 : i === 250 ? 3 : 0);
  }
  return T;
}
// a player's record at p with speed v, in free fall
function rec(p, v = [1000, 0, 0]) {
  const r = new Array(26).fill(0);
  r[1] = 10; for (let k = 0; k < 3; k++) { r[11 + k] = p[k]; r[14 + k] = v[k]; r[18 + k] = p[k] + v[k] * 0.01; r[21 + k] = v[k]; }
  r[23] -= 8; return r;
}

test('the rides of a route: short gaps are part of one, the ground is none', () => {
  const T = route();
  assert.deepStrictEqual(B.rides(T).map(([a, b]) => [a, b]), [[100, 199], [300, 399], [500, 599]]);
});

test('the ramp: the next ride, or a later one that the segment ends much closer to, or the one it touches', () => {
  const T = route(), r = [rec([2300, 50, 0])], at = (w) => Math.round(w.p[w.a][0]);
  assert.strictEqual(at(B.wayAhead(T, r, 0, 800, null, null, [2600, 0, 0])), 3000);
  assert.strictEqual(at(B.wayAhead(T, r, 0, 800, null, null, [5200, 0, 0])), 5000);
  assert.strictEqual(at(B.wayAhead(T, r, 0, 800, { at: [5100, 0, 0], n: null }, null, [2600, 0, 0])), 5000);
  assert.strictEqual(at(B.wayAhead(T, r, 0, 800, null, { p: [5500, 0, 0], n: null }, null)), 5000);
  assert.strictEqual(B.wayAhead(T, [rec([2300, 9000, 0])], 0, 800, null, null, [0, 0, 0]), null);       // far from the route
  assert.strictEqual(B.wayAhead(null, r, 0, 800, null, null, [0, 0, 0]), null);
});

test("the map's closest ramp: steep faces only, no small ones, not the one the player comes from", () => {
  const tri = (x, slope, size) => [x, 0, 0, x + size, 0, 0, x, size, slope * size];      // faces -y and up when slope > 0
  const P = Float32Array.from([...tri(0, 0, 500), ...tri(300, 1.5, 20), ...tri(1000, 1.5, 500), ...tri(3000, 1.5, 500), ...tri(200, 1.5, 500)]);
  const near = (p, skip, use = (i) => i !== 4) => B.nearestRamp(P, 5, use, p, skip);
  assert.strictEqual(near([900, 0, 0]).p[0], 1000);
  assert.ok(Math.abs(near([900, 0, 0]).far - 100) < 1e-6);
  assert.strictEqual(near([800, 0, 0], null, () => true).p[0], 700);
  const n = near([900, 0, 0]).n;
  assert.ok(n[2] > 0.5 && n[2] < 0.6 && n[1] < 0);
  assert.strictEqual(near([900, 0, 0], { p: [1100, 0, 0], n }), null);                   // all in one plane: one ramp
});

test('a candidate: rides at the start may turn either way, strafes only their own, and none is too short', () => {
  const how = { n: 200, hold: 15, best: 1, dt: 0.01, len: 100 };
  const c = B.candidate(['L', 'r', 'l'], [-50, 100, 200, 40, 90, 30], how);
  assert.deepStrictEqual(c.parts, [{ side: 'l', offset: -1.5, n: 40, on: true }, { side: 'r', offset: 0, n: 50 }, { side: 'l', offset: 1, n: 110 }]);
  assert.strictEqual(B.candidate(['r', 'l'], [100, 100, 5, 0], how).parts.length, 1);
  assert.strictEqual(B.candidate(['=', 'l'], [0, 100, 150, 0], how).parts[0].n, 99);
});

test('a board ducks where the picked segments did, and stays ducked after them if the last one was', () => {
  const { Script } = require('../web/tas/script.js');
  const seg = (duck, n) => `s50-------|------|-${duck ? 'd' : '-'}----|0.015|- 0 0 0|-|${n}`;
  const wrote = (segs, op) => {
    const s = new Script(['version 1', 'frames', ...segs].join('\n') + '\n'); s.apply({ op: 'board', ...op });
    return s.items.filter((x) => x.fields).map((x) => [x.fields[0].slice(0, 3), Script.duck(x), x.n]);
  };
  const parts = [{ side: 'l', offset: 0, n: 30 }, { side: 'r', offset: 1, ride: true, n: 40 }];
  assert.deepStrictEqual(wrote([seg(true, 60)], { f0: 0, f1: 59, parts }), [['s50', true, 30], ['s51', true, 40]]);
  assert.deepStrictEqual(wrote([seg(false, 20), seg(true, 30), seg(false, 10)], { f0: 0, f1: 59, parts }),
    [['s50', false, 20], ['s50', true, 10], ['s51', true, 20], ['s51', false, 20]]);
  assert.deepStrictEqual(wrote([seg(false, 20), seg(true, 40)], { f0: 10, f1: 59, parts }),
    [['s50', false, 10], ['s50', false, 10], ['s50', true, 20], ['s51', true, 40]]);
});

test('the ride keeps duck before collision only when it is told to (CS:S)', () => {
  const { Script } = require('../web/tas/script.js');
  const ride = (dodge) => {
    const s = new Script('version 1\nframes\ns50-j--c--|------|------|0.015|- 0 0 0|-|60\n');
    s.apply({ op: 'board', f0: 0, f1: 59, parts: [{ side: 'l', offset: 0, n: 30 }, { side: 'r', offset: 1, ride: true, dodge, n: 30 }] });
    return s.items.filter((x) => x.fields).map((x) => x.fields[0]);
  };
  assert.deepStrictEqual(ride(true), ['s50-j--c--', 's51----c--']);
  assert.deepStrictEqual(ride(undefined), ['s50-j--c--', 's51-------']);
});

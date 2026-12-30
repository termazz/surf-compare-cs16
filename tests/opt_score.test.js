// Tests for web/tas/opt_score.js (the browser optimizer's scoring).  tests/test_opt_score_port.py checks it against
// the Python code it is ported from on random flights when that is at hand (it isn't in this repository); these are hand-made cases that always run.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const O = require("../web/tas/opt_score.js");

// a level flight along +x at 1000 u/s, 10 ms frames, from x = 0 (record i: pre at 10 i, post at 10 (i + 1))
function line(n, vz = 0) {
  const recs = [];
  for (let i = 0; i < n; i++) {
    const r = new Array(26).fill(0);
    r[0] = i; r[1] = 10;
    r[11] = 10 * i; r[14] = 1000; r[16] = vz;
    r[18] = 10 * (i + 1); r[21] = 1000; r[23] = vz;
    recs.push(r);
  }
  return recs;
}
const gate = (x, extra = {}) => ({ x, y: 0, yaw: 0, w: 100, zlo: -50, zhi: 50, ...extra });

test("a crossing: the finish time and speed interpolated in the frame", () => {
  const [passed, miss, fin] = O.judge(line(50), 1000, [gate(105)], { datum: 0, grav: 800 });
  assert.equal(passed, 1); assert.equal(miss, 0);
  assert.equal(fin.frame, 1010);               // the step 100 -> 110 is record 10's
  assert.ok(Math.abs(fin.t - 105) < 1e-9);    // 10 frames of 10 ms + half of the 11th
  assert.ok(Math.abs(fin.u - 0.5) < 1e-12);
  assert.equal(fin.v, 1000);
});

test("gates in order; a missed one ranks by its distance", () => {
  assert.equal(O.judge(line(50), 0, [gate(105), gate(305)])[0], 2);
  const [p, miss, fin] = O.judge(line(50), 0, [gate(105), gate(305, { y: 400 })]);
  assert.equal(p, 1); assert.equal(fin, null);
  assert.ok(Math.abs(miss - 350) < 1e-9);      // 400 off the middle, 50 = half its width
  const never = O.judge(line(20), 0, [gate(5000)]);
  assert.ok(never[1] > 1000);                  // never reached its plane: 1000 + the closest approach
});

test("passed the wrong way does not count", () => {
  assert.equal(O.judge(line(50), 0, [gate(105, { yaw: 180 })])[0], 0);
});

test("a death before the gate: no finish", () => {
  assert.equal(O.judge(line(50), 0, [gate(305)], { fatal: 20 })[2], null);
  const j = O.judge(line(50), 0, [gate(105)], { fatal: 40 });
  assert.notEqual(j[2], null);
  assert.equal(O.voidDead(j, true, true)[2], null);
  assert.notEqual(O.voidDead(j, true, false)[2], null);
});

test("fatal events from hlsim's lines", () => {
  const lines = ["ZONE=-1 (end zone not reached)", "EVENT 120 121 5 0 0 0 wall", "EVENT 130 130 1 5 5 5 teleport"];
  assert.equal(O.fatalOf(lines), 130);
  assert.equal(O.fatalOf(["EVENT 7 7 4 0 0 0 model touch"]), null);
  assert.equal(O.fatalOf(["EVENT 7 7 4 0 0 0 model touch"], { modelsFatal: true }), 7);
  assert.equal(O.fatalOf(lines, { from: 130 }), 130);
  assert.equal(O.fatalOf(lines, { from: 131 }), null);          // it fell before the part that is judged
});

test("costs: goals, limits, misses rank below every finish", () => {
  const j = O.judge(line(50, -100), 0, [gate(105)], { datum: -1000, grav: 800 });
  const v = j[2].v;
  assert.equal(O.cost(j, { goal: "time" }), j[2].t);
  assert.equal(O.cost(j, { goal: "speed" }), -v);
  assert.ok(Math.abs(O.cost(j, { goal: "net", w: 0.1 }) - (j[2].t - 0.1 * j[2].e)) < 1e-9);
  assert.equal(O.cost(j, { goal: "time", limits: { v_min: v + 10 } }), O.LIMIT_COST + 100);
  const miss = O.judge(line(50), 0, [gate(105, { y: 400 })]);
  assert.ok(O.cost(miss, { goal: "time" }) > O.cost(j, { goal: "time", limits: { v_min: 1e5 } }));
});

test("decode reads hlsim's 108-byte records", () => {
  const b = new ArrayBuffer(216), dv = new DataView(b);
  dv.setInt32(4, 8, true); dv.setFloat32(44, 1.5, true); dv.setInt32(96, 1, true); dv.setFloat64(100, 0.25, true);
  dv.setInt32(108 + 4, 7, true);
  const r = O.decode(new Uint8Array(b));
  assert.equal(r.length, 2);
  assert.deepEqual([r[0][1], r[0][11], r[0][24], r[0][25], r[1][1]], [8, 1.5, 1, 0.25, 7]);
});

test('fatalOf: a staged map\'s next-stage teleports are not deaths, in order; any other teleport is', () => {
  const O = require('../web/tas/opt_score.js');
  const tele = [[0, 0, 100], [5000, 0, 100]];
  const L = (f, x, z) => `EVENT ${f} ${f} 1 ${x} 0 ${z} teleport`;
  assert.strictEqual(O.fatalOf([L(10, 0, 90), L(20, 5000, 110)]), 10);                       // no stages: fatal
  assert.strictEqual(O.fatalOf([L(10, 0, 90), L(20, 5000, 110)], { stageTele: tele }), null);
  assert.strictEqual(O.fatalOf([L(20, 5000, 110), L(10, 0, 90)], { stageTele: tele }), null); // sorted by frame
  assert.strictEqual(O.fatalOf([L(10, 0, 90), L(15, 0, 90)], { stageTele: tele }), 15);      // a second arrival: a reset
  assert.strictEqual(O.fatalOf([L(10, 5000, 100)], { stageTele: tele }), 10);                // out of order
  assert.strictEqual(O.fatalOf([L(10, 5000, 100)], { stageTele: tele, stagesBefore: 1 }), null);
  assert.strictEqual(O.fatalOf(['EVENT 7 7 4 0 0 0 model'], { modelsFatal: true }), 7);
  assert.strictEqual(O.fatalOf(['EVENT 7 7 4 0 0 0 model']), null);
});

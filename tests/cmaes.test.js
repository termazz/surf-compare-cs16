// Tests for web/tas/cmaes.js (the browser optimizer's CMA-ES).
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const C = require("../web/tas/cmaes.js");

const batch = f => async X => X.map(f);
const shifted = (x) => x.reduce((s, v, i) => s + (v - (i % 3) - 0.5) ** 2, 0);
const rosen = (x) => { let s = 0; for (let i = 0; i + 1 < x.length; i++) s += 100 * (x[i + 1] - x[i] ** 2) ** 2 + (1 - x[i]) ** 2; return s; };

test("eigh: C = B diag(ev) B^T, B orthonormal", () => {
  const A = [[4, 1, 0.5], [1, 3, 0.2], [0.5, 0.2, 2]];
  const { ev, B } = C.eigh(A);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
    let s = 0, o = 0;
    for (let k = 0; k < 3; k++) { s += B[i][k] * ev[k] * B[j][k]; o += B[k][i] * B[k][j]; }
    assert.ok(Math.abs(s - A[i][j]) < 1e-12);
    assert.ok(Math.abs(o - (i === j ? 1 : 0)) < 1e-12);
  }
});

test("finds a shifted sphere's minimum (10 dims)", async () => {
  const r = await C.search({ dim: 10, evalBatch: batch(shifted), c0: shifted(new Array(10).fill(0)), evals: 6000, secs: 30, until: true });
  assert.ok(r.cost < 1e-6, String(r.cost));
});

test("Rosenbrock (6 dims) gets near 0", async () => {
  const r = await C.search({ dim: 6, evalBatch: batch(rosen), c0: rosen(new Array(6).fill(0)), evals: 20000, secs: 30, until: true });
  assert.ok(r.cost < 1e-3, String(r.cost));
});

test("the same seed, the same search; another seed, another", async () => {
  const run = seed => C.search({ dim: 5, evalBatch: batch(rosen), c0: 4, evals: 600, secs: 30, seed });
  const [a, b, c] = [await run(3), await run(3), await run(4)];
  assert.deepEqual(a, { ...b, secs: a.secs });
  assert.notDeepEqual(a.x, c.x);
});

test("never worse than the run as it is; budget and stop respected", async () => {
  const r = await C.search({ dim: 4, evalBatch: batch(() => 10), c0: 1, evals: 100, secs: 30 });
  assert.deepEqual(r.x, [0, 0, 0, 0]);
  assert.equal(r.cost, 1);
  assert.ok(r.tried <= 100 + 12);             // stops at the first generation past the budget
  let n = 0;
  const s = await C.search({ dim: 4, evalBatch: async X => { n += X.length; return X.map(shifted); }, c0: 9, evals: 1e9, secs: 30, until: true, stop: () => n >= 50 });
  assert.ok(s.tried >= 50 && s.tried < 70);
});

test("patience: an endless search stops after restarts with no gain", async () => {
  const r = await C.search({ dim: 3, evalBatch: batch(shifted), c0: 9, evals: 1e7, secs: 60, until: true, patience: 4, maxLam: 64 });
  assert.match(r.stopped, /no gain over 4 restarts/);
});

// opt_curve.js and opt_rate.js on their own. tests/test_opt_curve_port.py and tests/test_opt_rate_port.py compare them with
// the Python code they are ported from (not in this repository).
const test = require('node:test');
const assert = require('node:assert');
const K = require('../web/tas/opt_curve.js');
const N = require('../web/tas/opt_numbers.js');
const R = require('../web/tas/opt_rate.js');
const { Script } = require('../web/tas/script.js');

test('keyOf: the nearest key set, the view turned by the rest', () => {
  assert.deepStrictEqual(K.keyOf(0, 0, 12), ['', 12, 0]);
  assert.deepStrictEqual(K.keyOf(250, 0, 10), ['f', 10, 0]);
  assert.deepStrictEqual(K.keyOf(0, 250, 10), ['r', 10, 0]);
  assert.deepStrictEqual(K.keyOf(250, -250, 10), ['fl', 10, 0]);
  const [k, y, d] = K.keyOf(277, 1946, 30);          // BXT's floor touch: D with the view 8 deg turned
  assert.strictEqual(k, 'r');
  assert.ok(Math.abs(d - 8.1) < 0.1, d);
  assert.ok(Math.abs(y - 30 - d) < 1e-12);
});

test('catmull passes through its knots; unwrap removes the 360 jumps', () => {
  const v = K.catmull([0, 10, 20, 30], [0, 3, -2, 1], 31);
  assert.strictEqual(v[0], 0); assert.strictEqual(v[10], 3); assert.strictEqual(v[20], -2); assert.strictEqual(v[30], 1);
  const deg = [170, 179, -179, -170, 175].map(x => x * Math.PI / 180);
  const u = K.unwrap(deg).map(x => Math.round(x * 180 / Math.PI));
  assert.deepStrictEqual(u, [170, 179, 181, 190, 175]);      // -170 -> 175 is a 15 deg turn back, not 345
  assert.deepStrictEqual(K.jumpPresses([0, 1, 0, 1, 1, 0, 1]), [1, 6]);
});

const SCRIPT = `version 1
frames
----------|------|------|0.010000|-|-|10
${Array.from({ length: 60 }, (_, i) => `--${i < 30 ? 'r' : 'l'}-------|------|------|0.010000|${(i * 0.5).toFixed(1)}|-|1`).join('\n')}
----------|------|------|0.010000|-|-|80
`;

function recs(n) {          // the run's records: D for 30 frames, then A; the view as written; a bit of duck
  return Array.from({ length: n }, (_, i) => {
    const r = new Array(26).fill(0);
    const right = i < 30;
    r[2] = (right ? 1024 : 512) | (i >= 40 && i < 45 ? 4 : 0);
    r[4] = 0; r[5] = right ? 250 : -250; r[7] = i * 0.5;
    return r;
  });
}

test('setup: the run as it is at x = 0, switches kept inside the holds, text = the explicit op', () => {
  const P = N.window(SCRIPT, 10, 69, []);
  const S = K.setup(P, recs(130), { duck: true });
  assert.deepStrictEqual(S.holds.map(h => h[2]), ['r', 'l']);
  assert.deepStrictEqual(S.sw, [30]);
  assert.strictEqual(S.nd, 4);                       // one duck run (2) + a new duck window (2)
  const z = K.frames(S, new Array(S.dim).fill(0));
  assert.strictEqual(z.length, 60);
  assert.deepStrictEqual(z.slice(28, 32).map(f => f[0]), ['r', 'r', 'l', 'l']);
  z.forEach((f, i) => assert.ok(Math.abs(f[1] - i * 0.5) < 1e-9, `frame ${i}: ${f[1]}`));
  assert.deepStrictEqual(z.map(f => f[2]).indexOf(true), 30 + 10);
  assert.strictEqual(K.text(S, z), K.candText(S, z));
  // the switch pushed far: each side keeps min(15, its length) frames
  const x = new Array(S.dim).fill(0); x[S.nk] = 100;
  const far = K.frames(S, x);
  assert.strictEqual(far.findIndex(f => f[0] === 'l'), 45);
  x[S.nk] = -100;
  assert.strictEqual(K.frames(S, x).findIndex(f => f[0] === 'l'), 15);
  // the op writes the same text into the whole script
  const w = new Script(P.win, { base: 10 }); w.apply(K.op(S, far));
  assert.strictEqual(w.text(), K.text(S, far));
  // the keys-only start flies the same: no rebase; another flight refuses
  assert.deepStrictEqual(K.check(S, recs(130), recs(130)), { rebase: false, note: '' });
  const moved = recs(130); moved[5][18] += 1;
  assert.throws(() => K.check(S, moved, recs(130)), /does not fly as it does now \(from frame 15\)/);
});

test('setup refuses frames with other buttons', () => {
  const P = N.window(SCRIPT, 10, 69, []);
  const r = recs(130); r[3][2] |= 32;                // +use
  assert.throws(() => K.setup(P, r), /frame 13 uses more than W/);
});

test('opt_rate: energy is worth more far from the finish, nothing after a teleport that stops', () => {
  const ref = Array.from({ length: 400 }, (_, i) => {
    const r = new Array(26).fill(0);
    r[1] = 8; r[18] = i * 8; r[21] = 1000; r[20] = 100;
    if (i === 200) { r[18] += 5000; r[21] = 0; }    // a teleport that stops: a new stage at 200
    return r;
  });
  const w = R.weights(ref, 399, { t0: 10, grav: 800, datum: 0 });
  assert.ok(w[50] > w[150] && w[150] > 0);
  assert.ok(w[195] < w[150]);
  assert.ok(w[199] < 1e-9, w[199]);                  // its energy buys nothing past the teleport
  assert.ok(w[250] > 0);
  assert.strictEqual(w[5], 0);                       // before the timer
  assert.deepStrictEqual([...R.creditEnds(ref)], [200]);
});

test('soften: a jerky view gets smooth, a smooth one stays as it is', () => {
  let s = 5;
  const rnd = () => { s = (Math.imul(s, 1103515245) + 12345) >>> 0; return s / 4294967296; };
  for (const dt of [0.015, 0.0076]) {
    const lim = K.limits(6000, dt);
    for (let run = 0; run < 100; run++) {                // turns that start, stop and flip at once, and snaps of up to 4 deg
      const y = [0];
      let w = 0;
      for (let i = 1; i < 200; i++) {
        if (rnd() < 0.05) w = (rnd() - 0.5) * 600 * dt;
        y.push(y[i - 1] + w + (rnd() < 0.05 ? (rnd() - 0.5) * 8 : 0));
      }
      const z = K.soften(y, lim);
      assert.ok(K.jerks(y, lim) > 0);
      assert.strictEqual(K.jerks(z, lim), 0, `run ${run} at ${dt}`);
      assert.deepStrictEqual(z.slice(0, 2), y.slice(0, 2));
      assert.deepStrictEqual(K.soften(z, lim), z);
    }
  }
  // one snap: gone, and only the frames around it move
  const y = Array.from({ length: 200 }, (_, i) => i * 0.5 + (i >= 100 ? 3 : 0)), z = K.soften(y, K.limits(6000, 0.015));
  assert.ok(Math.abs(z[60] - y[60]) < 0.01 && Math.abs(z[140] - y[140]) < 0.01);
});

test('smooth: every candidate turns smoothly, from the run before on and across 360', () => {
  const P = N.window(SCRIPT, 10, 69, []);
  const base = recs(130).map((r, i) => { r[1] = 10; r[7] = (355 + i * 0.5 + (i % 7 === 0 ? 2 : 0)) % 360; return r; });
  const S = K.setup(P, base, {}), before = [352, 352.5, 353, 353.5, 354, 354.5];
  assert.ok(K.smooth(S, base, 6000, before) > 0);
  for (const x of [new Array(S.dim).fill(0), Array.from({ length: S.dim }, (_, i) => (i % 2 ? 2 : -2))]) {
    const ys = K.unwrapDeg(K.frames(S, x).map((f) => f[1]));
    assert.strictEqual(K.jerks(K.lead(before, ys).concat(ys), K.limits(6000, 0.01)), 0);
  }
});

// opt_curve.js - the browser optimizer's "curve" mode (the default), a port of surf-tas tools/companion_opt.py's Problem
// (mode "curve": setup_curve / frames / catmull / template / fast_text and the keys-only rewrite check). The selection
// becomes keys-only frames taken from the run's own records (each frame's move as the nearest W A S D key set, the view
// turned by what is left); free are a smooth yaw offset through knots every `knot` frames (Catmull-Rom), the frame each
// later run of one side key starts (each run kept at least min(15, its length) frames, the trend of the run that grows
// carried on), and optionally the duck runs' ends plus one new duck window, and each one-frame jump press +- 2 frames.
// A candidate = [[key, yaw, duck, jump] per selected frame]; applied as one "explicit" op (one undo).
//
//   const K = OptCurve.setup(P, base, {knot, duck, jump})   P = OptNumbers.window(..); base = the decoded records of
//     P.win played from the snapshot at P.f0 (frame f0 + i at i)   -> {dim, scale, keys0, yaw0, knots, holds, ..}
//     throws EditError when the selection can't be written as keys-only frames
//   OptCurve.frames(K, x)       -> the candidate of a parameter vector (units of K.scale); x = 0 is the run as it is
//   OptCurve.text(K, frames)    -> the window's text with the frames written in (what a candidate plays)
//   OptCurve.op(K, frames)      -> {op: 'explicit', f0, f1, frames} (what apply writes into the whole script)
//   OptCurve.smooth(K, base, limit, before) -> from here on every candidate's view turns smoothly: its turn speeds up or slows down by at
//     most `limit` degrees/s per second (before: the up to 6 yaws before f0); returns how many frames of the run as it is don't
//   OptCurve.check(K, r0, base) -> {rebase: bool, note} for r0 = the records of text(K, frames(K, 0)); throws
//     EditError when the keys-only frames fly differently (more than REWRITE_TOL u, or before the first rewritten frame)
(function (root) {
  'use strict';
  const T = typeof module !== 'undefined' && module.exports ? require('./script.js') : root.TasScript;
  const { Script, EditError, fmtYaw } = T;

  const IN_JUMP = 2, IN_DUCK = 4, IN_FORWARD = 8, IN_BACK = 16, IN_MOVELEFT = 512, IN_MOVERIGHT = 1024;
  const IN_TURN = 128 | 256;
  const KEYS_OK = IN_JUMP | IN_DUCK | IN_FORWARD | IN_BACK | IN_MOVELEFT | IN_MOVERIGHT | IN_TURN;
  const MOVES = { '': null, f: 0.0, fr: -45.0, r: -90.0, br: -135.0, b: 180.0, bl: 135.0, l: 90.0, fl: 45.0 };
  const MOVE_KEYS = Object.keys(MOVES).filter(k => k);
  const REWRITE_TOL = 0.05, JUMP_MOVE = 2;
  const DEG = 180 / Math.PI;

  const fail = (m) => { throw new EditError(m); };
  // Python's / numpy's float %: the sign of the divisor
  const pymod = (a, b) => { let m = a % b; if (m !== 0 && (b < 0) !== (m < 0)) m += b; return m; };
  // Python's round(): halves to even
  function pyRound(v) {
    const f = Math.floor(v), d = v - f;
    if (d < 0.5) return f;
    if (d > 0.5) return f + 1;
    return f % 2 === 0 ? f : f + 1;
  }

  function keyOf(fm, sm, yaw) {
    if (fm === 0 && sm === 0) return ['', yaw, 0.0];
    const a = Math.atan2(-sm, fm) * DEG;
    const off = (k) => pymod(a - MOVES[k] + 180.0, 360.0) - 180.0;
    let k = MOVE_KEYS[0];
    for (const c of MOVE_KEYS) if (Math.abs(off(c)) < Math.abs(off(k))) k = c;
    const d = off(k);
    return [k, yaw + d, d];
  }

  function jumpPresses(jump) {
    const n = jump.length, out = [];
    for (let i = 0; i < n; i++) if (jump[i] && (i === 0 || !jump[i - 1]) && (i + 1 >= n || !jump[i + 1])) out.push(i);
    return out;
  }

  // numpy's unwrap (radians, period 2 pi)
  function unwrap(p) {
    const out = p.slice();
    let cum = 0;
    for (let i = 1; i < p.length; i++) {
      const d = p[i] - p[i - 1];
      let dd = pymod(d + Math.PI, 2 * Math.PI) - Math.PI;
      if (dd === -Math.PI && d > 0) dd = Math.PI;
      let corr = dd - d;
      if (Math.abs(d) < Math.PI) corr = 0;
      cum += corr;
      out[i] = p[i] + cum;
    }
    return out;
  }

  function catmull(knots, vals, n) {
    const out = new Array(n).fill(0);
    for (let i = 0; i < knots.length - 1; i++) {
      const a = knots[i], b = knots[i + 1];
      const p0 = i > 0 ? vals[i - 1] : vals[i], p1 = vals[i], p2 = vals[i + 1];
      const p3 = i + 2 < vals.length ? vals[i + 2] : vals[i + 1];
      for (let f = a; f <= b; f++) {
        const t = b > a ? (f - a) / (b - a) : 0.0, t2 = t * t, t3 = t * t * t;
        out[f] = 0.5 * ((2 * p1) + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 + (-p0 + 3 * p1 - 3 * p2 + p3) * t3);
      }
    }
    return out;
  }

  // a smooth view, as a hand on a mouse makes it: the turn speeds up or slows down by at most lim.bend from one frame to the next (degrees
  // per frame per frame), and that changes by at most lim.snap: without the second a view could still tremble. limits: from degrees/s
  // per second and the frame time in s. The same as in sim/css/cssopt.cpp
  const SETTLE = 0.12;                                       // s: how long the turn takes to go from steady to speeding up at the limit
  const limits = (smooth, dt) => ({ bend: smooth * dt * dt, snap: smooth / SETTLE * dt * dt * dt });
  // the frames past a limit, among yaws y (unwrapped) from the third on. slack: degrees a yaw may be off by rounding
  function jerks(y, lim, slack = 0) {
    let n = 0;
    for (let i = 2; i < y.length; i++) {
      const bend = Math.abs(y[i] - 2 * y[i - 1] + y[i - 2]), snap = i < 3 ? 0 : Math.abs(y[i] - 3 * y[i - 1] + 3 * y[i - 2] - y[i - 3]);
      if (bend > lim.bend * 1.02 + 2 * slack || snap > lim.snap * 1.02 + 4 * slack) n++;
    }
    return n;
  }
  // the yaws nearest to y (least squares) that keep the limits. Where it keeps them already nothing changes; the first two stay.
  // Every place past a limit gets a weight against bending there, raised until it fits
  function soften(y0, lim) {
    const n = y0.length, P = 2.5, wb = new Float64Array(n), ws = new Float64Array(n), A = new Float64Array(4 * n), r = new Float64Array(n);
    let y = y0.slice();
    const raise = (w, over) => (w ? w * Math.min(over * 1.03, 4) ** P : 0.3 * over);
    for (let round = 0; round < 80; round++) {
      let any = false;
      for (let i = 2; i < n; i++) {                          // wb[i], ws[i]: for the yaws up to i
        const b = Math.abs(y[i] - 2 * y[i - 1] + y[i - 2]) / lim.bend, s = i < 3 ? 0 : Math.abs(y[i] - 3 * y[i - 1] + 3 * y[i - 2] - y[i - 3]) / lim.snap;
        if (b > 1.005) { wb[i] = raise(wb[i], b); any = true; }
        if (s > 1.005) { ws[i] = raise(ws[i], s); any = true; }
      }
      if (!any) break;
      A.fill(0);                                             // A[4 i + k]: row i, column i - k
      for (let i = 0; i < n; i++) { A[4 * i] = i < 2 ? 1e9 : 1; r[i] = A[4 * i] * y0[i]; }
      const add = (i, c, w) => { const f = i - c.length + 1; for (let p = 0; p < c.length; p++) for (let q = 0; q <= p; q++) A[4 * (f + p) + p - q] += w * c[p] * c[q]; };
      for (let i = 2; i < n; i++) { if (wb[i]) add(i, [1, -2, 1], wb[i]); if (ws[i]) add(i, [-1, 3, -3, 1], ws[i]); }
      for (let i = 0; i < n; i++) {                          // LDL^T, then solved
        const m = Math.min(3, i);
        for (let k = m; k >= 0; k--) {
          let v = A[4 * i + k];
          for (let q = k + 1; q <= m; q++) v -= A[4 * i + q] * A[4 * (i - k) + q - k] * A[4 * (i - q)];
          A[4 * i + k] = k ? v / A[4 * (i - k)] : v;
        }
        for (let k = 1; k <= m; k++) r[i] -= A[4 * i + k] * r[i - k];
      }
      for (let i = 0; i < n; i++) r[i] /= A[4 * i];
      for (let i = n - 1; i >= 0; i--) for (let k = 1; k <= Math.min(3, i); k++) r[i - k] -= A[4 * i + k] * r[i];
      y = Array.from(r); y[0] = y0[0]; y[1] = y0[1];
    }
    return y;
  }
  // the two yaws before the first of ys: the last one, and one that turns to it as the run did (the middle one of its last turns, as
  // the run before may be jerky itself). before: up to 6 yaws, oldest first
  function lead(before, ys) {
    if (before.length < 2) return [3 * ys[0] - 2 * ys[1], 2 * ys[0] - ys[1]];
    const v = before.slice(1).map((y, i) => pymod(y - before[i] + 180, 360) - 180).sort((a, b) => a - b), last = before[before.length - 1];
    const p = ys[0] - (pymod(ys[0] - last + 180, 360) - 180);
    return [p - v[v.length >> 1], p];
  }
  const unwrapDeg = (ys) => { const out = ys.slice(); for (let i = 1; i < ys.length; i++) out[i] = out[i - 1] + pymod(ys[i] - ys[i - 1] + 180, 360) - 180; return out; };
  // the frames with a smooth view (K.lim: null = as they are)
  function smoothed(K, fr) {
    const ys = unwrapDeg(fr.map((f) => f[1])), y = soften(lead(K.before, ys).concat(ys), K.lim);
    return fr.map((f, i) => [f[0], pymod(y[i + 2], 360.0), f[2], f[3]]);
  }
  // from here on every candidate has a smooth view. limit: degrees/s per second; before: the yaws before f0 -> how many jerks the run as it is has
  function smooth(K, base, limit, before) {
    const sel = base.slice(0, K.f1 - K.f0 + 1), dt = sel.reduce((s, r) => s + r[1], 0) / sel.length / 1000;
    K.lim = limits(limit, dt); K.before = before || [];
    const ys = unwrapDeg(sel.map((r) => r[7]));
    return jerks(lead(K.before, ys).concat(ys), K.lim, 360 / 65536);
  }

  function setup(P, base, opts = {}) {
    const { f0, f1 } = P, knot = opts.knot || 10;
    if (base.length < f1 - f0 + 2) fail('the run as it is ends inside the selection');
    const sel = base.slice(0, f1 - f0 + 1);
    const badI = sel.findIndex(r => r[2] & ~KEYS_OK);
    if (badI >= 0) fail(`frame ${f0 + badI} uses more than W / A / S / D / duck / jump (use, attack...): the curve keeps only those`);
    const K = { f0, f1, win: P.win, duckFree: !!opts.duck, jumpFree: !!opts.jump, lim: null, before: [] };
    const ks = sel.map(r => keyOf(r[4], r[5], r[7]));
    K.rewritten = [];
    ks.forEach(([, , d], i) => { if (Math.abs(d) > 1e-9) K.rewritten.push([f0 + i, d]); });
    K.fb = ks.map(([k]) => [...k].filter(c => 'fb'.includes(c)).join(''));
    const side = ks.map(([k]) => [...k].filter(c => 'lr'.includes(c)).join(''));
    K.fbAlone = K.fb.map((f, i) => !!(f && !side[i]));
    const side0 = side.slice();
    for (let i = 0; i < side.length; i++) {
      if (K.fb[i] && !side[i]) {
        let best = -1;
        for (let j = 0; j < side0.length; j++) {
          if (side0[j] && !K.fb[j] && (best < 0 || Math.abs(j - i) < Math.abs(best - i))) best = j;
        }
        side[i] = best >= 0 ? side0[best] : 'r';
      }
    }
    K.keys0 = side;
    K.yaw0 = unwrap(ks.map(([k, y], i) => (k !== side[i] ? y + MOVES[k] - MOVES[side[i]] : y) * (Math.PI / 180))).map(v => v * 180 / Math.PI);
    K.duck = sel.map(r => !!(r[2] & IN_DUCK));
    K.jump = sel.map(r => !!(r[2] & IN_JUMP));
    const n = sel.length;
    const Kn = Math.max(1, pyRound((n - 1) / knot));
    K.knots = [...new Set(Array.from({ length: Kn + 1 }, (_, i) => pyRound(i * (n - 1) / Kn)))].sort((a, b) => a - b);
    const sc = new Script(P.text);
    const nxt = sc.items.find(it => 'fields' in it && it.f === f1 + 1);
    K.endFree = !!(nxt && !nxt.explicit);
    K.nk = K.knots.length - (K.endFree ? 1 : 2);
    K.holds = [];
    K.keys0.forEach((k, i) => {
      const h = K.holds[K.holds.length - 1];
      if (h && h[2] === k) h[1] = i; else K.holds.push([i, i, k]);
    });
    K.sw = K.holds.slice(1).map(h => h[0]);
    K.minh = K.holds.map(h => Math.min(15, h[1] - h[0] + 1));
    K.druns = [];
    if (K.duckFree) {
      K.duck.forEach((d, i) => {
        if (d && (i === 0 || !K.duck[i - 1])) K.druns.push([i, i]);
        else if (d) K.druns[K.druns.length - 1][1] = i;
      });
    }
    K.nd = K.duckFree ? 2 * K.druns.length + 2 : 0;
    K.jpress = K.jumpFree ? jumpPresses(K.jump) : [];
    K.nj = K.jpress.length;
    K.dim = K.nk + K.sw.length + K.nd + K.nj;
    const len = h => h[1] - h[0] + 1;
    K.scale = [].concat(
      new Array(K.nk).fill(3.0),
      K.sw.map((_, j) => Math.max(2.0, 0.15 * Math.min(len(K.holds[j]), len(K.holds[j + 1])))),
      ...K.druns.map(([a, b]) => [Math.max(2.0, 0.15 * (b - a + 1)), Math.max(2.0, 0.15 * (b - a + 1))]),
      K.duckFree ? [Math.max(4.0, n / 4), 8.0] : [],
      new Array(K.nj).fill(1.0));
    K.slopes = K.holds.map(([a, b]) => {
      const ys = K.yaw0.slice(a, b + 1), m = Math.max(1, Math.min(3, ys.length - 1));
      return [(ys[ys.length - 1] - ys[Math.max(0, ys.length - 4)]) / m, (ys[Math.min(3, ys.length - 1)] - ys[0]) / m];
    });
    const z = frames(K, new Array(K.dim).fill(0));
    template(K, z);
    let s = 7;
    const rnd = () => { s = (Math.imul(s, 1103515245) + 12345) >>> 0; return s / 4294967296 * 4 - 2; };
    const rx = frames(K, Array.from({ length: K.dim }, rnd));
    if (text(K, z) !== candText(K, z) || text(K, rx) !== candText(K, rx)) {
      fail('internal: the fast candidate text differs from the explicit op\'s (a property line inside the selection?)');
    }
    return K;
  }

  function frames(K, x0) {
    const x = x0.map((v, i) => v * K.scale[i]);
    const n = K.keys0.length;
    const vals = [0.0].concat(x.slice(0, K.nk), K.endFree ? [] : [0.0]);
    const off = catmull(K.knots, vals, n);
    const keys = K.keys0.slice(), base = K.yaw0.slice();
    let lo = 0;
    K.sw.forEach((b0, j) => {
      let b = pyRound(b0 + x[K.nk + j]);
      const loB = j === 0 ? K.holds[j][0] + K.minh[j] : Math.max(lo, K.holds[j][0] + K.minh[j]);
      const hiB = K.holds[j + 1][1] + 1 - K.minh[j + 1];
      b = loB <= hiB ? Math.max(loB, Math.min(hiB, b)) : b0;
      if (b > b0) {
        const s = K.slopes[j][0], src = K.holds[j][1];
        for (let f = b0; f < b; f++) { keys[f] = K.holds[j][2]; base[f] = K.yaw0[src] + s * (f - src); }
      } else if (b < b0) {
        const s = K.slopes[j + 1][1], src = K.holds[j + 1][0];
        for (let f = b; f < b0; f++) { keys[f] = K.holds[j + 1][2]; base[f] = K.yaw0[src] + s * (f - src); }
      }
      lo = b + K.minh[j + 1];
    });
    const y = base.map((v, i) => v + off[i]);
    let duck = K.duck;
    if (K.nd) {
      const at = K.nk + K.sw.length, xd = x.slice(at, at + K.nd);
      duck = new Array(n).fill(false);
      K.druns.forEach(([a, b], j) => {
        const a2 = Math.max(0, pyRound(a + xd[2 * j])), b2 = Math.min(n - 1, pyRound(b + xd[2 * j + 1]));
        for (let f = a2; f <= b2; f++) duck[f] = true;
      });
      const c = n / 2 + xd[xd.length - 2], ln = xd[xd.length - 1];
      if (ln >= 1) for (let f = Math.max(0, pyRound(c - ln / 2)); f <= Math.min(n - 1, pyRound(c + ln / 2)); f++) duck[f] = true;
    }
    let jump = K.jump;
    if (K.nj) {
      const xj = x.slice(K.nk + K.sw.length + K.nd);
      jump = jump.slice();
      for (const p of K.jpress) jump[p] = false;
      K.jpress.forEach((p, j) => {
        const p2 = Math.max(0, Math.min(n - 1, p + Math.max(-JUMP_MOVE, Math.min(JUMP_MOVE, pyRound(xj[j])))));
        jump[p2] = true;
      });
    }
    const out = [];
    for (let i = 0; i < n; i++) {
      let k = keys[i], yy = y[i];
      if (K.fb[i] && k) {
        const k2 = K.fbAlone[i] ? K.fb[i] : K.fb[i] + k;
        yy = yy + MOVES[k] - MOVES[k2]; k = k2;
      }
      out.push([k, pymod(yy, 360.0), duck[i], jump[i]]);
    }
    return K.lim ? smoothed(K, out) : out;
  }

  const op = (K, fr) => ({ op: 'explicit', f0: K.f0, f1: K.f1, frames: fr });

  function candText(K, fr) {
    const w = new Script(K.win, { base: K.f0 });
    w.apply(op(K, fr));
    return w.text();
  }

  function template(K, fr) {
    const w = new Script(K.win, { base: K.f0 });
    w.apply(op(K, fr));
    const idx = [];
    w.items.forEach((it, i) => { if ('fields' in it && K.f0 <= it.f && it.f <= K.f1) idx.push(i); });
    if (idx.length !== K.f1 - K.f0 + 1 || idx[idx.length - 1] - idx[0] !== idx.length - 1) {
      fail('a property or comment line inside the selection: split the selection there');
    }
    const txt = w.text().split('\n'), h = w.head.length;
    K.pre = txt.slice(0, h + idx[0]).join('\n');
    K.post = txt.slice(h + idx[idx.length - 1] + 1).join('\n');
    K.tmpl = idx.map(i => w.items[i].fields.slice());
    K.kf = {}; K.af = {};
    for (const k of Object.keys(MOVES)) {
      const it = { fields: K.tmpl[0].slice() };
      Script.setMove(it, k);
      K.kf[k] = it.fields[1];
    }
    for (const d of [false, true]) for (const jp of [false, true]) {
      const it = { fields: K.tmpl[0].slice() };
      Script.setDuck(it, d); Script.setJump(it, jp);
      K.af[`${d},${jp}`] = it.fields[2];
    }
  }

  function text(K, fr) {
    const out = K.tmpl.map((t, i) => {
      const [k, y, d] = fr[i], f = t.slice();
      f[1] = K.kf[k]; f[2] = K.af[`${!!d},${fr[i].length > 3 && !!fr[i][3]}`]; f[4] = fmtYaw(y); f[6] = '1';
      return f.join('|');
    });
    return K.pre + '\n' + out.join('\n') + '\n' + K.post;
  }

  // the motion, not the commanded move numbers (records 3..5); +left / +right move nothing
  const motion = (r) => [r[0], r[1], r[2] & ~IN_TURN].concat(r.slice(6));
  const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i] || (Number.isNaN(v) && Number.isNaN(b[i])));

  function check(K, r0, base) {
    const m = Math.min(r0.length, base.length);
    let i = 0;
    while (i < m && same(motion(r0[i]), motion(base[i]))) i++;
    if (i === m && r0.length === base.length) return { rebase: false, note: rewriteNote(K, '') };
    let dmax = null;
    if (K.rewritten.length && r0.length === base.length) {
      dmax = 0;
      for (let q = 0; q < r0.length; q++) for (let j = 18; j < 21; j++) dmax = Math.max(dmax, Math.abs(r0[q][j] - base[q][j]));
    }
    if (dmax === null || dmax > REWRITE_TOL || K.f0 + i < K.rewritten[0][0]) {
      fail(`the selection as keys-only frames does not fly as it does now (from frame ${K.f0 + i}): BXT does something ` +
        'there the curve can\'t write (other buttons, a property line?) - try "keep the BXT types, tune numbers"');
    }
    return { rebase: true, note: rewriteNote(K, `, ${dmax.toFixed(4)} u off the flight as it was`) };
  }

  function rewriteNote(K, tail) {
    const fs = K.rewritten;
    if (!fs.length) return '';
    const sd = d => (d >= 0 ? '+' : '') + d.toFixed(1);
    return `BXT's forward + side amounts written as keys on ${fs.length} frame${fs.length > 1 ? 's' : ''} (` +
      fs.slice(0, 3).map(([f, d]) => `${f}: view ${sd(d)} deg`).join(', ') + (fs.length > 3 ? ' ...' : '') + `${tail})`;
  }

  // "4 knots · 2 switches (A ⟷ D 1622 +3)" for the panel
  function describe(K, x, last = Infinity) {      // last: the result changes nothing after this frame
    if (!x) return '';
    const parts = [];
    const sx = x.map((v, i) => v * K.scale[i]);
    const bends = sx.slice(0, K.nk);
    if (bends.length) parts.push(`yaw curve ±${Math.max(...bends.map(Math.abs)).toFixed(1)}°`);
    const sw = [];
    K.sw.forEach((b0, j) => {
      const d = pyRound(sx[K.nk + j]);
      if (d && K.f0 + b0 <= last) sw.push(`switch @${K.f0 + b0} ${d > 0 ? '+' : ''}${d}`);
    });
    return parts.concat(sw.length > 4 ? [`${sw.length} switches moved`] : sw).join(' · ');
  }

  const api = { setup, smooth, limits, soften, jerks, lead, unwrapDeg, frames, text, candText, op, check, describe, keyOf, catmull, unwrap, jumpPresses, MOVES, REWRITE_TOL };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.OptCurve = api;
})(typeof self !== 'undefined' ? self : this);

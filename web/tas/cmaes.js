// cmaes.js - the browser optimizer's search: CMA-ES (mu/mu_w, lambda) with restarts, as surf-tas's companion_opt.optimize
// runs it on the CPU (the same parameters, step-size rule, stall rule and restart plan), but a generation is evaluated as
// one batch (async: the sim workers play its candidates side by side). Seeded: the same seed gives the same search.
//
//   const r = await Cmaes.search({dim, evalBatch: async X => [cost, ...], c0, evals, secs, seed, until, patience,
//                                 stop: () => bool, progress: info => {}})
//   -> {x (the best, in units of the scale; zeros = the run as it is), cost, tried, secs, restarts, gens, stopped}
// The run as it is (x = 0, cost c0) is the start and the floor: the result is never worse than it.
// Restarts (companion_opt.plan): from the best with spread 1, then 0.35; until = keep going until evals / secs run
// out, each restart from the best (spread 1, 0.5 alternating) with twice the population (IPOP); patience = stop
// after that many restarts in a row with no new best (0 = never).
(function (root) {
  'use strict';

  function rng(seed) {                          // mulberry32 + Box-Muller: uniform and standard normal draws
    let a = (seed >>> 0) || 1, spare = null;
    const u = () => {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const normal = () => {
      if (spare !== null) { const s = spare; spare = null; return s; }
      let x, y, r;
      do { x = 2 * u() - 1; y = 2 * u() - 1; r = x * x + y * y; } while (r === 0 || r >= 1);
      const f = Math.sqrt(-2 * Math.log(r) / r);
      spare = y * f;
      return x * f;
    };
    return { u, normal };
  }

  // the eigen decomposition of a symmetric matrix (cyclic Jacobi): C = B diag(ev) B^T; B's columns = the vectors
  function eigh(C) {
    const n = C.length, A = C.map(r => r.slice()), V = [];
    for (let i = 0; i < n; i++) { V.push(new Array(n).fill(0)); V[i][i] = 1; }
    for (let sweep = 0; sweep < 60; sweep++) {
      let off = 0;
      for (let p = 0; p < n; p++) for (let q = p + 1; q < n; q++) off += A[p][q] * A[p][q];
      if (off < 1e-30) break;
      for (let p = 0; p < n; p++) {
        for (let q = p + 1; q < n; q++) {
          const apq = A[p][q];
          if (Math.abs(apq) < 1e-300) continue;
          const th = (A[q][q] - A[p][p]) / (2 * apq);
          const t = Math.sign(th || 1) / (Math.abs(th) + Math.sqrt(th * th + 1));
          const c = 1 / Math.sqrt(t * t + 1), s = t * c;
          for (let k = 0; k < n; k++) {
            const akp = A[k][p], akq = A[k][q];
            A[k][p] = c * akp - s * akq; A[k][q] = s * akp + c * akq;
          }
          for (let k = 0; k < n; k++) {
            const apk = A[p][k], aqk = A[q][k];
            A[p][k] = c * apk - s * aqk; A[q][k] = s * apk + c * aqk;
          }
          for (let k = 0; k < n; k++) {
            const vkp = V[k][p], vkq = V[k][q];
            V[k][p] = c * vkp - s * vkq; V[k][q] = s * vkp + c * vkq;
          }
        }
      }
    }
    return { ev: A.map((r, i) => r[i]), B: V };
  }

  const norm = v => Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

  function* plan(until) {
    yield 1.0;
    yield 0.35;
    if (!until) return;
    for (;;) { yield 1.0; yield 0.5; }
  }

  async function search(o) {
    const d = o.dim, R = rng(o.seed == null ? 1 : o.seed), t0 = now();
    const evals = o.evals == null ? 2500 : o.evals, secs = o.secs == null ? 8 : o.secs;
    const stop = o.stop || (() => false), patience = o.patience || 0;
    let best = { x: new Array(d).fill(0), cost: o.c0 == null ? Infinity : o.c0 };
    let tried = 0, gens = 0, restarts = 0, stopped = null;
    const out = () => ({ x: best.x.slice(), cost: best.cost, tried, secs: (now() - t0) / 1000, restarts, gens, stopped });
    if (d === 0) return out();
    const timeUp = () => tried >= evals || (now() - t0) / 1000 >= secs || stop();
    let dry = 0, seen = best.cost;
    let restart = -1;
    for (const sig0 of plan(o.until)) {
      restart++;
      if (timeUp()) break;
      if (patience && restart > 2) {
        dry = best.cost < seen - 1e-9 ? 0 : dry + 1;
        seen = Math.min(seen, best.cost);
        if (dry >= patience) { stopped = `no gain over ${patience} restarts`; break; }
      } else seen = Math.min(seen, best.cost);
      restarts = restart + 1;
      let lam = 4 + Math.floor(3 * Math.log(d)) + 4;
      if (o.until && restart >= 2) lam *= 2 ** (restart - 1);
      if (o.maxLam) lam = Math.min(lam, o.maxLam);
      const mu = Math.floor(lam / 2);
      let w = []; for (let i = 1; i <= mu; i++) w.push(Math.log(mu + 0.5) - Math.log(i));
      const ws = w.reduce((a, b) => a + b, 0); w = w.map(x => x / ws);
      const mueff = 1 / w.reduce((a, b) => a + b * b, 0);
      const cc = (4 + mueff / d) / (d + 4 + 2 * mueff / d), cs = (mueff + 2) / (d + mueff + 5);
      const c1 = 2 / ((d + 1.3) ** 2 + mueff);
      const cmu = Math.min(1 - c1, 2 * (mueff - 2 + 1 / mueff) / ((d + 2) ** 2 + mueff));
      const damps = 1 + 2 * Math.max(0, Math.sqrt((mueff - 1) / (d + 1)) - 1) + cs;
      const chin = Math.sqrt(d) * (1 - 1 / (4 * d) + 1 / (21 * d * d));
      let m = best.x.slice(), sig = sig0;
      let pc = new Array(d).fill(0), ps = new Array(d).fill(0);
      let Cm = []; for (let i = 0; i < d; i++) { Cm.push(new Array(d).fill(0)); Cm[i][i] = 1; }
      let gen = 0, stale = 0;
      while (!timeUp()) {
        const { ev, B } = eigh(Cm);
        const D = ev.map(e => Math.sqrt(Math.max(e, 1e-20)));
        const Y = [], X = [];
        for (let k = 0; k < lam; k++) {
          const z = []; for (let i = 0; i < d; i++) z.push(R.normal());
          const y = new Array(d).fill(0);
          for (let i = 0; i < d; i++) { let s = 0; for (let j = 0; j < d; j++) s += B[i][j] * D[j] * z[j]; y[i] = s; }
          Y.push(y); X.push(m.map((mi, i) => mi + sig * y[i]));
        }
        const res = await o.evalBatch(X, restart);
        tried += lam;
        let k0 = 0;
        for (let k = 1; k < lam; k++) if (res[k] < res[k0]) k0 = k;
        if (res[k0] < best.cost) { best = { x: X[k0].slice(), cost: res[k0] }; stale = -1; }
        const idx = res.map((c, k) => k).sort((a, b) => res[a] - res[b] || a - b).slice(0, mu);
        const yw = new Array(d).fill(0);
        idx.forEach((k, r) => { for (let i = 0; i < d; i++) yw[i] += w[r] * Y[k][i]; });
        m = m.map((mi, i) => mi + sig * yw[i]);
        // C^(-1/2) yw = B diag(1/D) B^T yw
        const bt = new Array(d).fill(0);
        for (let j = 0; j < d; j++) { let s = 0; for (let i = 0; i < d; i++) s += B[i][j] * yw[i]; bt[j] = s / D[j]; }
        const ci = new Array(d).fill(0);
        for (let i = 0; i < d; i++) { let s = 0; for (let j = 0; j < d; j++) s += B[i][j] * bt[j]; ci[i] = s; }
        const kps = Math.sqrt(cs * (2 - cs) * mueff);
        ps = ps.map((p, i) => (1 - cs) * p + kps * ci[i]);
        const hs = norm(ps) / Math.sqrt(1 - (1 - cs) ** (2 * (gen + 1))) / chin < 1.4 + 2 / (d + 1);
        const kpc = (hs ? 1 : 0) * Math.sqrt(cc * (2 - cc) * mueff);
        pc = pc.map((p, i) => (1 - cc) * p + kpc * yw[i]);
        const keep = 1 - c1 - cmu, back = hs ? 0 : cc * (2 - cc);
        const N = [];
        for (let i = 0; i < d; i++) {
          N.push(new Array(d));
          for (let j = 0; j < d; j++) {
            let r1 = 0;
            idx.forEach((k, r) => { r1 += w[r] * Y[k][i] * Y[k][j]; });
            N[i][j] = keep * Cm[i][j] + c1 * (pc[i] * pc[j] + back * Cm[i][j]) + cmu * r1;
          }
        }
        for (let i = 0; i < d; i++) for (let j = i + 1; j < d; j++) N[j][i] = N[i][j];   // (numpy: triu mirrored)
        Cm = N;
        sig *= Math.exp((cs / damps) * (norm(ps) / chin - 1));
        gen++; gens++; stale++;
        if (o.progress) o.progress({ tried, secs: (now() - t0) / 1000, restart, best: best.cost, sigma: sig });
        if (stale >= 10 || sig < 1e-3) break;
      }
    }
    return out();
  }

  const api = { search, eigh, rng };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.Cmaes = api;
})(typeof self !== 'undefined' ? self : this);

// opt_run.js - one optimizer run in the browser: the selection f0..f1 of a script tuned by CMA-ES (cmaes.js), each
// generation played from a snapshot at f0 by the sim workers (opt_pool.js, or anything with the same snap / evalBatch)
// and scored there (opt_eval.js: gates passed, then the miss, then the goal). Two modes, as in the companion:
//   'curve' (the default): keys-only frames, a smooth yaw curve and the A / D switches (opt_curve.js)
//   'numbers': keep the BXT types, tune their numbers and boundaries (opt_numbers.js) - for bhop / ducktap stretches
//
//   const r = await OptRun.run({pool, text, f0, f1, gates, score, mode, duck, jump, records?, datum, grav, dead,
//                               modelsFatal, stageTele (a staged map's stage destinations: pack.stage_teleports), secs,
//                               evals, seed, until, patience, locked, stop, progress,
//                               smooth (curve mode: the most the view's turn may speed up or slow down, degrees/s per second; 0 = no limit)})
//     records: the run as it is (decoded, OptScore.decode) - for the implicit finish when no gate is drawn (else the
//     window's own run is used)
//     dead (default true): a line that falls after the last gate, still in the window, doesn't count. Only when the run as it is doesn't fall there
//     itself: a run that is still being made mostly does, and it got to the gate all the same
//     keepAfter (default true): the frames after the last gate's crossing stay as they were
//     progress(info): cmaes.js's {tried, secs, restart, best, sigma}, c0 and j0 (the run as it is's cost and judgement), shown and j (the best try's,
//     also when it isn't better)
//     line(points, cost): the best try so far, [x, y, z, ...] from f0 to where it crosses the last gate; at most every 500 ms, when there is a better one
//   -> {mode, op (null = nothing better), describe, cost, c0, j, j0, tried, secs, params, dim, note,
//       top: [{op, cost, j}] (the best line, then the best of those that go another way), ops (numbers mode), frames (curve mode),
//       found: {cost, j}, the best try when nothing is better than the run as it is (line() was told of it), else null,
//       jerks0 (smooth: the frames of the run as it is that turn too sharply)}
// The result is never worse than the run as it is (its cost is the start), but for smooth: a smooth result may cost time when the run is jerky. Apply op to the whole script, then re-sim
// the whole run: what was scored is the window, the whole run is the proof.
(function (root) {
  'use strict';
  const node = typeof module !== 'undefined' && module.exports;
  const N = node ? require('./opt_numbers.js') : root.OptNumbers;
  const OC = node ? require('./opt_curve.js') : root.OptCurve;
  const C = node ? require('./cmaes.js') : root.Cmaes;
  const { EditError, Script } = node ? require('./script.js') : root.TasScript;
  const TOP = 8, APART = 16;                     // results that stay within APART units of each other all the way are the same line
  const THERE = 8e8;                             // a cost below it gets to the last gate (opt_score.js: outside the limits from 5e8 on, a missed gate above)

  async function run(o) {
    const mode = o.mode || 'curve';
    if (mode !== 'curve' && mode !== 'numbers') throw new Error('mode must be curve or numbers');
    const score = o.score || { goal: 'time' };
    const mk = (gates, end) => ({ f0: o.f0, end, gates, score, datum: o.datum || 0, grav: o.grav == null ? 800 : o.grav,
      dead: o.dead !== false, window: true, modelsFatal: !!o.modelsFatal, stageTele: o.stageTele || [],
      stagesBefore: 0 });         // (a run from the snapshot still reports the events before it: counted from the start)
    let gates = (o.gates || []).slice();
    if (!gates.length && o.records && o.records.length > o.f1) gates = [N.implicitGate(o.records[o.f1], o.f1)];
    let P = N.window(o.text, o.f0, o.f1, gates);
    await o.pool.snap(P.text, o.f0);
    if (!gates.length) {                         // the finish across the run's own line at f1, from the window's run
      const [r] = await o.pool.evalBatch([P.win], { ...mk([], P.end), records: true });
      if (r.error || !r.records || r.records.length <= o.f1 - o.f0) throw new Error('the run as it is ends inside the selection');
      gates = [N.implicitGate(r.records[o.f1 - o.f0], o.f1)];
      P = N.window(o.text, o.f0, o.f1, gates);
    }
    const job = mk(P.gates, P.end);
    let [base] = await o.pool.evalBatch([P.win], { ...job, records: mode === 'curve' });
    if (job.dead && !base.error && !base.j[2]) { // the run as it is falls in the window itself: then a fall after the gate voids no line, this one included
      const [again] = await o.pool.evalBatch([P.win], { ...job, dead: false, records: mode === 'curve' });
      if (base.fell || again.j[2]) { job.dead = false; base = again; }       // (again.j: a browser may still have the worker's scripts from before `fell`)
    }
    if (base.error) throw new Error('the run as it is did not play from the snapshot: ' + base.error);
    let c0 = base.cost, j0 = base.j, note = '', jerks0 = 0, start = null, floor = null;   // start, floor: the run as it is, smoothed
    // a candidate's text and what apply writes, per mode
    let S, K, candOf, textOf, opOf, describe;
    if (mode === 'curve') {
      K = OC.setup(P, base.records, { duck: !!o.duck, jump: !!o.jump, knot: o.knot });
      const z = OC.frames(K, new Array(K.dim).fill(0));
      const [r0] = await o.pool.evalBatch([OC.text(K, z)], { ...job, records: true });
      if (r0.error) throw new Error('the keys-only rewrite did not play: ' + r0.error);
      const chk = OC.check(K, r0.records, base.records);
      if (chk.rebase) { c0 = r0.cost; j0 = r0.j; }
      note = chk.note;
      if (o.smooth) {                            // a run that is jerky itself loses to every smooth one that gets there
        jerks0 = OC.smooth(K, base.records, o.smooth, (o.records || []).slice(Math.max(0, o.f0 - 6), o.f0).map((x) => x[7]));
        if (jerks0) {
          const [s] = await o.pool.evalBatch([OC.text(K, OC.frames(K, new Array(K.dim).fill(0)))], job);
          start = s.cost;
          if (s.cost < THERE) floor = { x: new Array(K.dim).fill(0), c: OC.frames(K, new Array(K.dim).fill(0)), cost: s.cost, raw: s.cost, j: s.j };
        }
      }
      candOf = x => OC.frames(K, x);
      textOf = fr => OC.text(K, fr);
      opOf = fr => OC.op(K, fr);
      describe = (x, ops, last) => OC.describe(K, x, last);
    } else {
      const fin = base.j[2] ? base.j[2].frame : null;
      S = N.setup(P, fin, o.locked || []);
      candOf = x => N.ops(S, P, x);
      textOf = ops => (ops.length ? N.text(S, P, ops) : P.win);
      opOf = ops => (ops.length ? { op: 'multi', label: `optimized ${o.f0}–${o.f1} (numbers)`, ops } : null);
      describe = (x, ops) => N.describe(ops);
    }
    const dim = mode === 'curve' ? K.dim : S.dim;
    if (!dim) throw new Error('nothing to tune in this selection');
    let best = floor;
    const top = [];
    const keep = (x, c, cost, j, from) => {               // the best of each restart: the others of one search are the same line but for trembles
      if (!(cost < THERE)) return;
      const k = top.findIndex(t => t.from === from);
      if (k >= 0) { if (cost >= top[k].cost) return; top.splice(k, 1); }
      top.push({ from, x, c, cost, j });
      top.sort((a, b) => a.cost - b.cost);
      top.length = Math.min(top.length, TOP);
    };
    if (floor) keep(floor.x, floor.c, floor.raw, floor.j, -1);
    const t0 = Date.now();
    let shown = best, shownAt = 0;
    const showLine = async (now) => {                       // played once more, for its records
      if (!o.line || !best || best === shown || (!now && Date.now() - shownAt < 500)) return;
      const b = shown = best, [r] = await o.pool.evalBatch([textOf(b.c)], { ...job, records: true });
      if (!r.error && r.records && r.records.length) {
        const pts = r.records[0].slice(11, 14), n = b.j && b.j[2] ? b.j[2].frame - o.f0 + 1 : o.f1 - o.f0 + 1;
        for (const x of r.records.slice(0, n)) pts.push(x[18], x[19], x[20]);
        o.line(pts, b.raw);
      }
      shownAt = Date.now();
    };
    const evalBatch = async (X, restart) => {
      const texts = [], at = [], cOf = [];
      const costs = new Array(X.length).fill(2e9);
      X.forEach((x, i) => {
        try {
          const c = candOf(x);
          cOf[i] = c;
          texts.push(textOf(c));
          at.push(i);
        } catch (e) {
          if (!(e instanceof EditError)) throw e;          // a move the editor refuses: a miss, not a crash
        }
      });
      const rs = texts.length ? await o.pool.evalBatch(texts, job) : [];
      rs.forEach((r, k) => {
        const i = at[k], x = X[i];
        const c = r.cost + 1e-6 * x.reduce((s, v) => s + v * v, 0);
        costs[i] = c;
        keep(x, cOf[i], r.cost, r.j, restart);
        if (!best || c < best.cost) best = { x, c: cOf[i], cost: c, raw: r.cost, j: r.j };
      });
      await showLine();
      return costs;
    };
    const r = await C.search({ dim, evalBatch, c0: start === null ? c0 : start, evals: o.evals == null ? 2500 : o.evals, secs: o.secs == null ? 8 : o.secs,
      seed: o.seed == null ? 1 : o.seed, until: !!o.until, patience: o.patience || 0, stop: o.stop, progress: o.progress && (p => o.progress({ ...p, c0, jerks0, j0, j: best && best.j, shown: best ? best.raw : undefined })) });
    const won = best && best.cost < (jerks0 ? THERE : c0) && (mode === 'curve' || best.c.length);
    if (!won) await showLine(true);
    if (won && top.length > 1) {                          // and of those, only lines that go another way than the better ones
      const rs = await o.pool.evalBatch(top.map(t => textOf(t.c)), { ...job, records: true }), lines = [];
      top.splice(0, top.length, ...top.filter((t, i) => {
        const a = (rs[i].records || []).slice(0, t.j[2] ? t.j[2].frame - o.f0 + 1 : undefined);
        if (i && lines.some(b => !apart(a, b))) return false;
        lines.push(a); return true;
      }));
    }
    const out = {
      found: !won && best && best.j ? { cost: best.raw, j: best.j } : null,
      mode, op: won ? opOf(best.c) : null, describe: won ? describe(best.x, best.c) : '',
      cost: won ? best.raw : c0, c0, j: won ? best.j : j0, j0,
      tried: r.tried, secs: (Date.now() - t0) / 1000, restarts: r.restarts, stopped: r.stopped, dim, note, jerks0,
      top: top.map(t => ({ op: opOf(t.c), cost: t.cost, j: t.j, describe: describe(t.x, t.c), upTo: last => describe(t.x, t.c, last) })), end: P.end, gates: P.gates,
    };
    // the frames after the last gate as they were (keepAfter, the default): each result changes f0..c only, c = the
    // frame it crosses the last gate in, checked to fly the same up to c (else it stays whole)
    out.cut = 0;
    if (o.keepAfter !== false && won) {
      const one = async (op, j) => {
        const c = j && j[2] ? j[2].frame : null;
        if (c === null || c >= o.f1) { if (o.debug) o.debug('cut: c', c, o.f1); return null; }
        let op2, t1, t2;
        try {
          op2 = cutOp(mode, op, c, P);
          const a = new Script(P.win, { base: o.f0 }); a.apply(op); t1 = a.text();
          const b = new Script(P.win, { base: o.f0 }); b.apply(op2); t2 = b.text();
        } catch (e) { if (e instanceof EditError) { if (o.debug) o.debug('cut: refused', e.message); return null; } throw e; }
        // (a death after the gate doesn't void the cut result: what follows the gate is the script as it was)
        const [ra, rb] = await o.pool.evalBatch([t1, t2], { ...job, records: true, dead: false });
        if (ra.error || rb.error || !(rb.cost < THERE)) { if (o.debug) o.debug('cut: cost', ra.cost, rb.cost, ra.error, rb.error); return null; }
        const n = c - o.f0 + 1;
        if (ra.records.length < n || rb.records.length < n) return null;
        for (let i = 0; i < n; i++) for (let k = 11; k < 25; k++) if (ra.records[i][k] !== rb.records[i][k]) { if (o.debug) o.debug('cut: differs at', o.f0 + i, k); return null; }
        return { op: op2, j: rb.j, cost: rb.cost, cut: c };
      };
      const b = await one(out.op, out.j);
      if (b) { out.op = b.op; out.j = b.j; out.cost = b.cost; out.cutAt = b.cut; out.cut++; }
      for (const t of out.top) {
        const x = await one(t.op, t.j);
        if (x) { t.op = x.op; t.j = x.j; t.cost = x.cost; t.cutAt = x.cut; t.describe = t.upTo(x.cut); out.cut++; }
      }
    }
    if (mode === 'numbers') {
      out.ops = won ? (out.op.ops || best.c) : [];
      out.params = S.params.map(p => ({ id: p.id, label: p.label, title: p.title, why: p.why, locked: p.locked }));
    } else {
      out.frames = won ? out.op.frames : null;
      out.params = [];
    }
    return out;
  }

  // do two flights (records) ever get further than APART from each other's line?
  function apart(a, b) {
    for (let i = 0; i < a.length; i += 3) {
      let near = Infinity;
      for (let k = Math.max(0, i - 40); k < Math.min(b.length, i + 40); k++) near = Math.min(near, (a[i][18] - b[k][18]) ** 2 + (a[i][19] - b[k][19]) ** 2 + (a[i][20] - b[k][20]) ** 2);
      if (near > APART * APART && near < Infinity) return true;
    }
    return false;
  }

  // a result that changes only f0..c: curve = its first frames; numbers = a split at c + 1, the ops that act up to c,
  // and the keys-only frames after c that it changed written back as they were
  function cutOp(mode, op, c, P) {
    if (mode === 'curve') return { op: 'explicit', f0: op.f0, f1: c, frames: op.frames.slice(0, c - op.f0 + 1) };
    const w0 = new Script(P.win, { base: P.f0 }), ops = [];
    if (w0.segAt(c + 1).f0 !== c + 1) ops.push({ op: 'split', f: c + 1 });
    for (const x of op.ops) {
      if ((x.op === 'num' || x.op === 'move_boundary') && x.f > c) continue;
      if (x.op === 'bend' && x.f0 > c) continue;
      ops.push(x.op === 'bend' ? { ...x, stop: Math.min(x.stop == null ? c : x.stop, c) } : x);
    }
    const w1 = w0.copy();
    for (const x of ops) w1.apply(x);
    let run = null;
    const back = [];
    for (let f = c + 1; f <= P.f1 + 1; f++) {
      const a = w0.frames.get(f), b = w1.frames.get(f);
      const changed = f <= P.f1 && a && b && a.fields.join('|') !== b.fields.join('|');
      if (changed) { if (!run) run = { f0: f, frames: [] }; run.frames.push([Script.move(a), Script.yaw(a), Script.duck(a), Script.jump(a)]); }
      else if (run) { back.push({ op: 'explicit', f0: run.f0, f1: f - 1, frames: run.frames }); run = null; }
    }
    return { op: 'multi', label: `${op.label || 'optimized'} (to ${c})`, ops: ops.concat(back) };
  }

  // "steer the rest": after a result, the keys-only frames from `from` on played with yaws relative to the travel
  // (simhost.runRel) -> the op that writes those yaws back as plain yaws (recs: that run's decoded records). Frames
  // whose yaw did not move (more than 0.01 deg, past the sim's own rounding) keep their text
  function steerOp(script, recs, from) {
    const yaws = [];
    for (let f = from; f < Math.min(script.total, recs.length); f++) {
      const it = script.frames.get(f);
      if (!it) continue;
      const y = recs[f][7], d = ((y - Script.yaw(it)) % 360 + 540) % 360 - 180;
      if (Math.abs(d) > 0.01) yaws.push([f, y]);     // (the sim rounds a yaw to 360 / 65536 deg)
    }
    return yaws.length ? { op: 'set_yaws', yaws } : null;
  }

  const api = { run, cutOp, steerOp, THERE };
  if (node) module.exports = api; else root.OptRun = api;
})(typeof self !== 'undefined' ? self : this);

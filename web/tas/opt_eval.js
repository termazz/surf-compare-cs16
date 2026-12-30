// opt_eval.js - one sim worker's share of an optimizer generation: play each candidate script from the kept snapshot
// (simhost.runFrom, only the window's lines) and score it (opt_score.js) where it ran, so only the numbers travel back.
//
//   OptEval.scoreAll(sim, scripts, job) -> [{cost, j: [passed, miss, fin|null], zone, ms, fell (it falls or dies somewhere from f0 on)}]
//   job = {f0 (the snapshot's frame), end (the window's end, 0 = the script's), gates, score: {goal, w, limits,
//          vzTarget, landMax}, datum, grav, dead (a death after the finish voids it), modelsFatal, stageTele, stagesBefore, name (the snapshot),
//          window (the scripts are the window's text already, not whole scripts), records (also return the decoded
//          records: only for a few scripts)}
(function (root) {
  'use strict';
  const O = typeof module !== 'undefined' && module.exports ? require('./opt_score.js') : root.OptScore;
  const B = typeof module !== 'undefined' && module.exports ? require('./opt_board.js') : root.OptBoard;

  function scoreOne(sim, script, job) {
    if (job.board) return B.scoreOne(sim, script, job);      // opt_board.js: a candidate of its own
    const r = sim.runFrom(script, job.end || 0, job.name || 'w', { window: !!job.window });
    if (r.rc !== 0) return { cost: 2e9, j: [0, 1e5, null], zone: null, ms: r.ms, error: r.lines.slice(-3).join(' | ') };
    const recs = O.decode(r.records);
    const fatal = O.fatalOf(r.lines, { modelsFatal: job.modelsFatal, stageTele: job.stageTele, stagesBefore: job.stagesBefore, from: job.f0 });
    const j = O.voidDead(O.judge(recs, job.f0, job.gates, { fatal, datum: job.datum || 0, grav: job.grav == null ? 800 : job.grav }),
      fatal !== null, job.dead !== false);
    const sc = job.score || { goal: 'time' };
    const cost = O.withLand(O.cost(j, sc), recs, j, job.f0, sc.landMax);
    const out = { cost, j, zone: r.zone, ms: r.ms, fell: fatal !== null };
    if (job.records) out.records = recs;         // the run as it is (curve mode's setup and its rewrite check)
    return out;
  }

  function scoreAll(sim, scripts, job) { return scripts.map(s => scoreOne(sim, s, job)); }

  const api = { scoreOne, scoreAll };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.OptEval = api;
})(typeof self !== 'undefined' ? self : this);

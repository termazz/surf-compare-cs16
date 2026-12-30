// opt_local.js - the optimizer that runs on this computer (sim/css/cssopt, started by serve.py's /api/opt) for a CS:S map: many times
// faster than the page's own, and it can search up to the finish of the whole run. Page side.
//
//   await OptLocal.probe()            -> null (no such server) or {ready, cores, state, map, starts, limits}: ready false = not built yet;
//                                     limits false = built before it knew limits at the gate;
//                                     starts false = an older server, which begins every run at the map's own start
//   await OptLocal.run(job, {progress, stop})  job: the POST body ({map, script, f0, ...}, see serve.py) -> cssopt's "done" object
//   OptLocal.end(id)                  ask a run that is still going to end (no id: whichever it is) -> whether the server heard it
//   OptLocal.result(done, script, label) -> the shape opt_run.js returns, each result one "multi" edit
(function (root) {
  'use strict';
  const HEAD = { 'X-SC-Build': '1' };

  async function call(body) {
    const r = await fetch('api/opt', body ? { method: 'POST', headers: { ...HEAD, 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : { headers: HEAD, cache: 'no-store' });
    const type = r.headers.get('Content-Type') || '';
    if (!type.includes('json')) throw new Error('no optimizer on this server');
    const m = await r.json();
    if (!r.ok) throw new Error(m.error || `HTTP ${r.status}`);
    return m;
  }
  async function probe() {
    if (!['127.0.0.1', 'localhost'].includes(location.hostname)) return null;      // the public site is plain files
    try { const m = await call(); return { ready: m.ready, cores: m.cores, state: m.state, map: m.map, starts: !!m.starts, limits: !!m.gates }; } catch (e) { return null; }
  }
  const end = (id) => call(id === undefined ? { stop: true } : { stop: true, id }).then(() => true, () => false);
  const LOST = 15;                                            // answers missing in a row before a run is given up (6 s)

  async function run(job, o = {}) {
    const { id } = await call(job);
    let asked = false, lost = 0;
    for (;;) {
      await new Promise((ok) => setTimeout(ok, 400));
      if (!asked && o.stop && o.stop()) asked = await end(id);
      let m;
      try { m = await call(); lost = 0; } catch (e) {
        if (++lost < LOST) continue;
        end(id);
        throw e;
      }
      if (m.id !== id) throw new Error('another optimizer run took its place');
      if (o.progress && m.base) o.progress({ base: m.base, ...(m.progress || { secs: 0, tried: 0, score: m.base.score }) });
      if (m.state === 'failed') throw new Error(m.error || 'the optimizer failed');
      if (m.state === 'done') return { ...m.result, first: m.base };
    }
  }

  const costOf = (s) => (s.cost === null ? 1e9 : s.cost);
  const judged = (s) => (s.cost === null ? [0, s.miss, null] : [1, 0, { t: s.t, v: s.v, e: s.e, vz: s.vz, frame: s.tick }]);

  // one result as an edit: the part up to where it gets there (some ticks shorter or longer), then the yaws after it
  function opOf(x, script, label) {
    const ops = [{ op: 'retime', f0: x.f0, f1: x.f1, frames: x.frames }];
    if (x.yaws.length) {
      const s = script.copy(); s.apply(ops[0]);
      const yaws = x.yaws.filter(([f]) => s.frames.has(f));               // (a line that strafes by itself turns by itself)
      if (yaws.length) ops.push({ op: 'set_yaws', yaws });
    }
    return { op: 'multi', label, ops };
  }
  function result(done, script, label) {
    const top = done.top.map((x) => ({ op: opOf(x, script, label), cost: costOf(x.score), j: judged(x.score), broken: x.score.broken, jerks: x.score.jerks, later: x.later || 0, sturdy: x.sturdy, describe: '' }));
    const base = done.base;
    return { c0: costOf(base), j0: judged(base), found: !top.length && done.found ? { cost: costOf(done.found), j: judged(done.found) } : null, line: done.line, broken: base.broken, jerks0: base.jerks, sturdy: done.first.sturdy, cost: top.length ? top[0].cost : costOf(base), tried: done.tried, secs: done.secs, note: '',
      op: top.length ? top[0].op : null, top, end: done.first.last + 30 };
  }

  const api = { probe, run, end, result, judged };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.OptLocal = api;
})(typeof self !== 'undefined' ? self : this);

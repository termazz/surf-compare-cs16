// worker.js - the TAS sim off the page's main thread. Messages in / out:
//   {type:'open', pack: 'data/<map>/tas/'}      -> {type:'ready', pack, base (script text), server (SimHost.serverParts), ms: {load, open, warm}}
//   {type:'run', id, script}                    -> {type:'result', id, rc, records (ArrayBuffer), lines, zone, ms}
//   {type:'runrel', id, script, was (records), rel} -> as run: yaws from rel on follow the travel (steer the rest)
//   {type:'snap', id, script, frame, name?}     -> {type:'snapped', id, rc, at, lines}   (the optimizer's window start)
//   {type:'score', id, scripts, job}            -> {type:'scored', id, results: [{cost, j, zone, ms}]}   (opt_eval.js)
//   {type:'fit', id, jobs}                    -> {type:'fitted', id, k, fit}   the first of the jobs that works, or the first's failure (opening.js)
//   any failure                                 -> {type:'error', id?, message}
// hlsim_web.js / .wasm (CS 1.6) are built by sim/build.sh web, csssim_web.js / .wasm (CS:S, a pack with game: 'css') by
// sim/css/build.sh web, both copied here; simhost.js does the calls. A CS:S result also has start: the timer's first tick.
/* global importScripts, createHlsim, createCsssim, SimHost, OptEval, Opening */
importScripts('simhost.js', 'opt_score.js', 'script.js', 'opt_board.js', 'opt_eval.js', 'opening.js');

let sim = null, pack = null;

async function get(url, kind) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(url + ': HTTP ' + r.status);
  return kind === 'json' ? r.json() : kind === 'text' ? r.text() : new Uint8Array(await r.arrayBuffer());
}

self.onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.type === 'open') {
      const t0 = performance.now();
      const base = m.pack.endsWith('/') ? m.pack : m.pack + '/';
      pack = await get(base + 'pack.json', 'json');
      const [bytes, script] = await Promise.all([get(base + 'pack.bin'), get(base + pack.base, 'text')]);
      const t1 = performance.now();
      const css = pack.game === 'css';
      const at = pack.sim || '';     // a published CS:S pack names the folder of its simulator (publish.py)
      importScripts(css ? at + 'csssim_web.js' : 'hlsim_web.js');
      sim = await SimHost.open(css ? (o) => createCsssim({ ...o, locateFile: (f) => new URL(at + f, self.location.href).href }) : createHlsim, pack, bytes);
      const t2 = performance.now();
      sim.run(script);              // warm-up: the first run builds the strafe tables (~1.5 s)
      const t3 = performance.now();
      self.postMessage({ type: 'ready', pack, base: script, server: SimHost.serverParts ? SimHost.serverParts(pack, bytes) : [],
        ms: { load: Math.round(t1 - t0), open: Math.round(t2 - t1), warm: Math.round(t3 - t2) } });
    } else if (m.type === 'run') {
      if (!sim) throw new Error('open a pack first');
      const r = sim.run(m.script);
      const buf = r.records.slice().buffer;
      self.postMessage({ type: 'result', id: m.id, rc: r.rc, records: buf, lines: r.lines, zone: r.zone, start: r.start, left: r.left, clock: r.clock, ms: r.ms }, [buf]);
    } else if (m.type === 'runrel') {
      if (!sim) throw new Error('open a pack first');
      const r = sim.runRel(m.script, new Uint8Array(m.was), m.rel);
      const buf = r.records.slice().buffer;
      self.postMessage({ type: 'result', id: m.id, rc: r.rc, records: buf, lines: r.lines, zone: r.zone, start: r.start, left: r.left, clock: r.clock, ms: r.ms }, [buf]);
    } else if (m.type === 'snap') {
      if (!sim) throw new Error('open a pack first');
      const r = sim.snap(m.script, m.frame, m.name || 'w');
      self.postMessage({ type: 'snapped', id: m.id, rc: r.rc, at: r.at, lines: r.lines });
    } else if (m.type === 'fit') {
      if (!sim) throw new Error('open a pack first');
      let k = 0, fit = null;
      for (let i = 0; i < m.jobs.length && !(fit && fit.ok); i++) { const f = Opening.fit(sim, m.jobs[i]); if (f.ok || !fit) { fit = f; k = i; } }
      self.postMessage({ type: 'fitted', id: m.id, k, fit });
    } else if (m.type === 'score') {
      if (!sim) throw new Error('open a pack first');
      self.postMessage({ type: 'scored', id: m.id, results: OptEval.scoreAll(sim, m.scripts, m.job) });
    }
  } catch (err) {
    self.postMessage({ type: 'error', id: m.id, message: String(err && err.message || err) });
  }
};

// opt_pool.js - the optimizer's sim workers (worker.js, each with its own WebAssembly sim and the map pack): one
// generation's candidates split between them and played side by side. Page side (main thread).
//
//   const pool = OptPool.create(packUrl, n?)     n = OptPool.size() by default
//   await pool.ready                              every worker has opened the pack
//   await pool.snap(script, frame)                every worker keeps the state at `frame` (rc 0, or throws)
//   await pool.evalBatch(scripts, job)            -> [{cost, j, zone, ms}] in the scripts' order (opt_eval.js's job)
//   pool.close()
(function (root) {
  'use strict';

  // workers: a core for the page, the rest for the sims, at most 8; 2 on a device with little memory (each sim holds
  // its own copy of the map and the strafe tables)
  function size() {
    const nav = typeof navigator !== 'undefined' ? navigator : {};
    const cores = nav.hardwareConcurrency || 4, mem = nav.deviceMemory || 8;
    return Math.max(1, Math.min(8, cores - 1, mem < 4 ? 2 : 8));
  }

  function create(packUrl, n, workerUrl = 'tas/worker.js') {
    n = n || size();
    const workers = [], waits = new Map();
    let ids = 0;
    const call = (w, msg) => new Promise((resolve, reject) => {
      const id = ++ids;
      waits.set(id, { resolve, reject });
      w.postMessage({ ...msg, id });
    });
    const ready = Promise.all(Array.from({ length: n }, () => new Promise((resolve, reject) => {
      const w = new Worker(workerUrl);
      workers.push(w);
      w.onmessage = (ev) => {
        const m = ev.data;
        if (m.type === 'ready') return resolve();
        const wt = waits.get(m.id);
        if (m.type === 'error') {
          if (wt) { waits.delete(m.id); wt.reject(new Error(m.message)); } else reject(new Error(m.message));
          return;
        }
        if (wt) { waits.delete(m.id); wt.resolve(m); }
      };
      w.onerror = (e) => reject(new Error(e.message || 'worker failed'));
      w.postMessage({ type: 'open', pack: packUrl });
    })));

    async function snap(script, frame, name = 'w') {
      const rs = await Promise.all(workers.map(w => call(w, { type: 'snap', script, frame, name })));
      const bad = rs.find(r => r.rc !== 0);
      if (bad) throw new Error('no snapshot at frame ' + frame + ': ' + bad.lines.slice(-2).join(' | '));
      return rs[0].at;
    }

    async function evalBatch(scripts, job) {
      const k = workers.length, parts = Array.from({ length: k }, () => []);
      scripts.forEach((s, i) => parts[i % k].push(i));          // round robin: equal shares of a generation
      const rs = await Promise.all(parts.map((p, wi) => p.length
        ? call(workers[wi], { type: 'score', scripts: p.map(i => scripts[i]), job }) : Promise.resolve({ results: [] })));
      const out = new Array(scripts.length);
      parts.forEach((p, wi) => p.forEach((i, q) => { out[i] = rs[wi].results[q]; }));
      return out;
    }

    function close() { for (const w of workers) w.terminate(); workers.length = 0; }
    return { ready, snap, evalBatch, close, get size() { return workers.length; } };
  }

  const api = { create, size };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.OptPool = api;
})(typeof self !== 'undefined' ? self : this);

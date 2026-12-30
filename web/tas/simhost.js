// simhost.js - drives the WebAssembly hlsim (hlsim_web.js, built by sim/build.sh web) for one map pack; for a CS:S pack
// (game: 'css', pipeline/css_map.py) csssim (csssim_web.js, sim/css/build.sh web), which has the same calls.
// Runs in a Web Worker (worker.js) and in node (the tests): no DOM, no fetch here - the caller passes the bytes.
//
//   const sim = await SimHost.open(createHlsim, pack, packBytes, wasmBinary?)   pack = pack.json, packBytes = pack.bin
//   sim.run(scriptText) -> {rc, records: Uint8Array (108 bytes a frame), lines: [..], zone: frame|null, ms}
//   sim.runRel(scriptText, wasRecords, rel) -> as run, explicit yaws from frame rel on relative to the travel of the run
//                         as it was (wasRecords): the optimizer's "steer the rest"
//   sim.snap(scriptText, frame, name?) -> {rc, at, lines}   keep the playback state at the top of the line that starts
//                         on `frame` (the optimizer's window start; rc 1 when no line starts there)
//   sim.runFrom(scriptText, end?, name?, {window}?) -> as run, records from the kept frame on: the script is cut there
//                         itself (tailFrom), so pass the whole candidate, or {window: true} with the window's own text;
//                         end = stop before this frame (0 = the script's end)
//   SimHost.tailFrom(text, frame, end?) -> {text, at} | null   the header + the lines from the one that starts on
//                         `frame` up to the first that starts at or after `end` (0 = all)
(function (root) {
  'use strict';
  const REC = 108;

  // the frames a script line plays (hlsim's rule: a line with '|' that is not a comment; its 7th field, '-' / '0' = 1)
  function lineFrames(l) {
    const t = l.trim();
    if (!t || t.startsWith('//') || !t.includes('|')) return 0;
    const f = t.split('|'), c = (f[6] || '').trim();
    return ['-', '0', ''].includes(c) ? 1 : parseInt(c, 10);
  }

  // the header ("frames" line included) + the script's lines from the first one hlsim meets at frame `frame` on (a
  // non-frame line right before the frame line counts: the snapshot is kept before it runs), or null when `frame`
  // falls inside a line
  function tailFrom(text, frame, end = 0) {
    const lines = text.split(/\r?\n/);
    const i0 = lines.findIndex(l => l.trim() === 'frames');
    if (i0 < 0) return null;
    let fr = 0, a = -1, b = lines.length;
    for (let i = i0 + 1; i < lines.length; i++) {
      if (a < 0) {
        if (fr > frame) return null;
        if (fr === frame) a = i;
      }
      if (a >= 0 && end > 0 && fr >= end) { b = i; break; }   // (lines past the window: not parsed, not played)
      fr += lineFrames(lines[i]);
    }
    if (a < 0 && fr === frame) a = lines.length;
    if (a < 0) return null;
    return { text: lines.slice(0, i0 + 1).concat(lines.slice(a, b)).join('\n') + '\n', at: frame };
  }

  function zoneOf(lines) {
    for (const l of lines) { const m = /^ZONE (\d+)/.exec(l) || /ZONE[= ](\d+)/.exec(l); if (m) return +m[1]; }
    return null;
  }

  function startOf(lines) {                       // CS:S: the timer's first tick, or null
    for (const l of lines) { const m = /^START=(\d+)/.exec(l); if (m) return +m[1]; }
    return null;
  }

  function leftOf(lines) {                        // CS:S: the speed the run left the start zone with, or null
    for (const l of lines) { const m = /^LEFT=([\d.]+)/.exec(l); if (m) return +m[1]; }
    return null;
  }

  function clockOf(lines) {                       // CS:S: the run's time in seconds as KSF's timer has it (between ticks), or null
    for (const l of lines) { const m = /^CLOCK=([\d.]+)/.exec(l); if (m) return +m[1]; }
    return null;
  }

  async function open(createHlsim, pack, bytes, wasmBinary) {
    const lines = [];
    const opts = {
      print: s => lines.push(s), printErr: s => lines.push(s),
      preRun: [m => {
        Object.assign(m.ENV, pack.env);
        m.FS.mkdir('/m');
        for (const f of pack.files) m.FS.writeFile('/m/' + f.name, bytes.subarray(f.offset, f.offset + f.size));
      }],
    };
    if (wasmBinary) opts.wasmBinary = wasmBinary;
    const M = await createHlsim(opts);
    const rc = M.ccall('sim_open', 'number', ['string', 'string'], [pack.game === 'css' ? '/m/map.cssmap' : '/m/map.bsp', pack.rules]);
    if (rc !== 0) throw new Error('sim_open failed (' + rc + '): ' + lines.slice(-5).join(' | '));
    lines.length = 0;

    function run(script) {
      lines.length = 0;
      M.FS.writeFile('/m/s.hltas', script);
      const t = Date.now();
      const rc = M.ccall('sim_run', 'number', ['string', 'string', 'string', 'number', 'number'],
        ['/m/s.hltas', '/m/start.bin', '/m/out.bin', pack.start, 0]);
      const ms = Date.now() - t;
      let records = new Uint8Array(0);
      try { records = M.FS.readFile('/m/out.bin'); M.FS.unlink('/m/out.bin'); } catch (e) { /* no output */ }
      return { rc, records, lines: lines.slice(), zone: zoneOf(lines), start: startOf(lines), left: leftOf(lines), clock: clockOf(lines), ms };
    }

    // the optimizer's "steer the rest": from frame `rel` on, explicit yaws follow the travel - each turned by how far the
    // sim's heading is from the run as it was (`was`: its records) at that frame. The ref is the pack's start log with
    // the run as it was after it (the start log still seeds the spawn; hlsim takes frame times from the ref too, the
    // same as the run as it was had)
    function runRel(script, was, rel) {
      lines.length = 0;
      const log = M.FS.readFile('/m/start.bin');
      const ref = new Uint8Array(Math.max(log.length, was.length));
      ref.set(was.subarray(0, ref.length));
      ref.set(log);
      M.FS.writeFile('/m/rel.bin', ref);
      M.FS.writeFile('/m/s.hltas', script);
      const t = Date.now();
      const rc = M.ccall('sim_run_rel', 'number', ['string', 'string', 'string', 'number', 'number', 'number'],
        ['/m/s.hltas', '/m/rel.bin', '/m/out.bin', pack.start, 0, rel]);
      const ms = Date.now() - t;
      let records = new Uint8Array(0);
      try { records = M.FS.readFile('/m/out.bin'); M.FS.unlink('/m/out.bin'); } catch (e) { /* no output */ }
      return { rc, records, lines: lines.slice(), zone: zoneOf(lines), start: startOf(lines), left: leftOf(lines), clock: clockOf(lines), ms };
    }

    const snaps = new Map();                    // name -> the frame it was kept at
    function snap(script, frame, name = 'w') {
      lines.length = 0;
      M.FS.writeFile('/m/s.hltas', script);
      const rc = M.ccall('sim_snap', 'number', ['string', 'string', 'string', 'number', 'number'],
        [name, '/m/s.hltas', '/m/start.bin', pack.start, frame]);
      if (rc === 0) snaps.set(name, frame); else snaps.delete(name);
      return { rc, at: rc === 0 ? frame : null, lines: lines.slice() };
    }

    function runFrom(script, end = 0, name = 'w', opts = {}) {
      if (!snaps.has(name)) throw new Error('no snapshot ' + name);
      // opts.window: the script is already the window (the header + its lines from the kept frame on)
      const cut = opts.window ? { text: script, at: snaps.get(name) } : tailFrom(script, snaps.get(name), end);
      if (!cut) throw new Error('no script line starts at frame ' + snaps.get(name));
      lines.length = 0;
      M.FS.writeFile('/m/f.hltas', cut.text);
      const t = performanceNow();
      const rc = M.ccall('sim_from', 'number', ['string', 'string', 'string', 'string', 'number'],
        [name, '/m/f.hltas', '/m/start.bin', '/m/from.bin', end]);
      const ms = performanceNow() - t;
      let records = new Uint8Array(0);
      try { records = M.FS.readFile('/m/from.bin'); M.FS.unlink('/m/from.bin'); } catch (e) { /* no output */ }
      return { rc, records, lines: lines.slice(), zone: zoneOf(lines), ms, from: cut.at };
    }
    return { run, runRel, snap, runFrom, module: M };
  }

  function performanceNow() { return typeof performance !== 'undefined' ? performance.now() : Date.now(); }

  // what a CS 1.6 map has that only Surf Gateway's server plays, as text (the simulator has it, a player's own game doesn't): from
  // the map's entities, which are the first of the pack's map file
  function serverParts(pack, bytes) {
    const f = pack.game !== 'css' && pack.files.find(x => x.name === 'map.bsp');
    if (!f) return [];
    const v = new DataView(bytes.buffer, bytes.byteOffset + f.offset, f.size), at = v.getInt32(4, true), n = v.getInt32(8, true);
    if (at < 0 || n < 0 || at + n > f.size) return [];
    const ents = new TextDecoder('latin1').decode(bytes.subarray(f.offset + at, f.offset + at + n)).split('}').map((t) => Object.fromEntries([...t.matchAll(/"([^"]*)"\s*"([^"]*)"/g)].map((m) => [m[1], m[2]])));
    const has = (fn) => ents.some(fn), out = [];
    if ((pack.env || {}).SURF_KEEPV_TELE || has((e) => e.classname === 'trigger_teleport' && e.landmark)) out.push('teleports that keep your speed');
    if (has((e) => e.targetname === 'sg_autobhopzone' && e.message)) out.push('launch pads');
    if (has((e) => e.targetname === 'bhop_alwayson')) out.push('automatic bunny hops');
    return out;
  }

  const api = { open, REC, tailFrom, lineFrames, serverParts };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.SimHost = api;
})(typeof self !== 'undefined' ? self : this);

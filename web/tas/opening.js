// opening.js - the saved start of a CS:S run: from standing still, a run-up in a curve, one ducked jump and two strafes in the air,
// so that the player leaves the start zone on the last tick before they would land, just under the timer's speed limit.
// It is written from scratch for the map it is put on: how long the run-up is and how much the strafes hold back follow from the
// map's settings, and how far from the edge it begins is found by playing it.
//
//   Opening.fit(sim, job)      in the sim's worker (or node): job {first, tick, exit: [x, y], z, yaw, side, limit, from?}
//                              exit: where to leave, about: it moves along `yaw` until it leaves as late as it can; z: the floor;
//                              yaw: the way out (degrees); side: 'l' / 'r', the side the run-up curves to; limit: u/s, 0 = none;
//                              from: an earlier fit's `shape`, to begin the search with
//                              rest: a line to go on with, straight out
//                              -> {ok, at: [x, y, z, yaw], lines, rest, n, left, exit, yaw, shape} or {ok: false, why}
//                              or a job {first, tick, at: [x, y, z, yaw]}: only onto the floor there -> {ok, at}
//   Opening.read(script)       the saved start as it stands in a script (script.js), or null when it isn't one (any more)
//                              -> {side, f1, at, shape}   f1: its last frame
//   Opening.bare(script, read, yaw) -> whether only fit's own `rest` follows it (yaw: job's)
//   Opening.job(read, exit)    what to give fit() to put it down again: read's answer, and its record at f1 {x, y, vx, vy}
//   Opening.place(zone, near)  -> {exit, yaw}: the edge of a zone's box closest to a point, and the way out over it (no zone: null)
(function (root) {
  'use strict';
  const REC = 108, DEG = Math.PI / 180;
  const WALK = 15, FIRST_AIR = 32, LAST_AIR = 60;           // ticks: forward from standing; the first strafe in the air; the last, at most
  const RUN = [20, 70], EASE = 5;                           // the run-up's shortest and longest (then it gains no more); the most the strafes hold back (degrees)
  const ON = 100;                                           // ticks of the line after it
  const AIR = 50;                                           // a ducked jump lands about here
  const UNDER = 0.05;                                       // u/s kept below the limit
  const REACH = 700, BACK = 0.25;                           // how far the start is moved to find the edge; how closely (u)
  const FEET = 31;                                          // a record has a standing player's middle: this far above the feet
  const STEP = 200, NO_FLOOR = 'there is no floor to stand on there';
  const OTHER = { l: 'r', r: 'l' }, DIR = { l: '0', r: '1' };
  const num = (v) => String(+v.toFixed(4));
  const rad = (d) => d * DEG, turn = (d) => ((d % 360) + 540) % 360 - 180;

  // the script lines, up to `n` ticks of the last strafe; then what goes on from there
  function lines(o, n) {
    const { side, run, ease, yaw, tick } = o, off = num(-ease), hold = `- ${off} ${off} 0`;
    return [`----------|f-----|------|${tick}|${num((yaw + 360) % 360)}|-|${WALK}`,
      `s0${DIR[side]}-------|------|------|${tick}|-|-|${run - WALK}`,
      `s5${DIR[side]}-j-----|------|-d----|${tick}|${hold}|-|${FIRST_AIR}`,
      `s5${DIR[OTHER[side]]}-------|------|-d----|${tick}|${hold}|-|${n}`];
  }
  // the line to go on with: straight out
  const rest = (yaw, tick) => `s03-------|------|-d----|${tick}|${+((yaw + 360) % 360).toFixed(1) % 360}|-|${ON}`;
  const scriptOf = (at, first, tick, body) => `version 1\n// start ${at.map(num).join(',')}\nframes\n----------|------|------|${tick}|-|-|${first}\n${body.join('\n')}\n`;

  // the height of the floor under a point, at most STEP above or below it, or null
  function floor(sim, first, tick, [x, y, z]) {
    for (const up of [72, 1]) {
      const r = sim.run(scriptOf([x, y, z + up, 0], first, tick, [`----------|------|------|${tick}|-|-|80`]));
      const dv = new DataView(r.records.buffer, r.records.byteOffset, r.records.byteLength), n = r.rc === 0 ? r.records.byteLength / REC : 0;
      for (let f = 1; f < n; f++) if (dv.getInt32(f * REC + 96, true)) {
        const p = [0, 0, FEET].map((d, k) => dv.getFloat32(f * REC + 72 + 4 * k, true) - d);
        if (Math.hypot(p[0] - x, p[1] - y) < 1 && Math.abs(p[2] - z) <= STEP) return p[2];
        break;
      }
    }
    return null;
  }

  function stand(sim, { first, tick, at }) {
    const z = floor(sim, first, tick, at);
    return z === null ? { ok: false, why: NO_FLOOR } : { ok: true, at: [at[0], at[1], z + 1, at[3]].map((v) => +v.toFixed(3)) };
  }

  function fit(sim, job) {
    if (job.at) return stand(sim, job);
    let r = fitAt(sim, job);
    if (!r.ok && r.why === NO_FLOOR) {                       // a step up or down
      const z = floor(sim, job.first, job.tick, [r.at[0], r.at[1], job.z]);
      if (z !== null && Math.abs(z - job.z) > 0.5) r = fitAt(sim, { ...job, z });
    }
    return r;
  }
  function fitAt(sim, job) {
    const { first, tick, side, limit } = job, way = [Math.cos(rad(job.yaw)), Math.sin(rad(job.yaw))], z = job.z + 1;
    const s = side === 'l' ? 1 : -1;
    // from: the start as seen from where it leaves: back along the way out, to its left, and its view against it
    const shape = { run: 34, ease: 0, back: 145, left: 14 * s, view: -95 * s, ...(job.from || {}) };
    if (!(limit > 0)) Object.assign(shape, { run: RUN[1], ease: 0 });
    let plays = 0, when = 0;                                 // when: the tick it leaves on, once that is known
    // plays the shape with its start `shift` further along the way out; its speed, place and heading are those of tick `when`,
    // before that is known of the end of the jump
    function play(shift) {
      const b = shape.back - shift, x = job.exit[0] - b * way[0] - shape.left * way[1], y = job.exit[1] - b * way[1] + shape.left * way[0];
      const at = [x, y, z, turn(job.yaw + shape.view)].map((v) => +v.toFixed(3));
      const o = { side, run: shape.run, ease: shape.ease, yaw: at[3], tick };
      const r = sim.run(scriptOf(at, first, tick, lines(o, LAST_AIR)));
      plays++;
      const dv = new DataView(r.records.buffer, r.records.byteOffset, r.records.byteLength), n = r.records.byteLength / REC;
      const ground = (f) => dv.getInt32(f * REC + 96, true), g = (f, k) => dv.getFloat32(f * REC + 72 + 4 * k, true);
      const jump = first + shape.run, end = first + shape.run + FIRST_AIR + LAST_AIR;
      if (r.rc !== 0 || n < end) return { why: 'the sim could not play it' };
      const gone = r.lines.map((l) => /^EVENT (\d+) .*start/.exec(l)).find(Boolean), hurt = r.lines.map((l) => /^EVENT (\d+) \d+ [12] /.exec(l)).find(Boolean);
      const exit = gone ? +gone[1] : Infinity;
      if (!ground(first - 1)) return { why: NO_FLOOR, at };
      for (let f = first; f < jump; f++) if (!ground(f)) return { why: 'the run-up goes over an edge' };
      if (hurt && +hurt[1] <= Math.min(exit, end)) return { why: 'something on the way takes the player back' };
      if (exit <= jump) return { why: 'the run-up already leaves the start zone' };
      let land = jump + 1;
      while (land < end && !ground(land)) land++;
      const f = when || Math.min(land - 1, jump + AIR, end - 1), head = Math.atan2(g(f, 4), g(f, 3)) / DEG;
      return { at, o, exit, land, jump, left: r.left, speed: Math.hypot(g(f, 3), g(f, 4)), head, p: [g(f, 0), g(f, 1)], start: [g(first - 1, 0), g(first - 1, 1)],
        out: exit < land ? [g(exit, 0), g(exit, 1), Math.atan2(g(exit, 4), g(exit, 3)) / DEG] : null };
    }
    // where the start is, seen from the end of the jump: the same anywhere on a flat floor
    function measure(shift) {
      for (let k = 0; k < 4; k++) {
        const r = play(shift);
        if (r.why) return r;
        const off = turn(r.head - job.yaw), v = [r.start[0] - r.p[0], r.start[1] - r.p[1]], c = Math.cos(rad(r.head)), si = Math.sin(rad(r.head));
        shape.back = -(v[0] * c + v[1] * si); shape.left = -v[0] * si + v[1] * c; shape.view = turn(r.at[3] - r.head);
        if (Math.abs(off) < 0.05) return r;
      }
      return { why: 'the run-up or the jump hits something' };
    }
    // the furthest back it still leaves before it lands
    function latest() {
      let good = null, lo = null, hi = null;                 // lo: too far back; hi: leaves in time
      let bad = null;
      const look = (x) => {
        const r = play(x);
        if (r.why) { bad = r; return 0; }
        if (r.out) { good = r; hi = x; return 1; }
        lo = x; return -1;
      };
      let x = 0, step = 8, at = look(0);
      if (!at) for (const y of [-24, 24, -60, 60, -120, 120]) if ((at = look(x = y))) break;
      if (!at) return bad;
      const dir = at > 0 ? -1 : 1, was = at;
      while (at === was && Math.abs(x) < REACH) { x += dir * step; step *= 1.7; at = look(x); }
      if (hi === null) return bad || { why: 'the edge of the start zone is too far from there' };
      if (lo === null) return bad || { why: 'it does not reach the end of the start platform' };
      while (Math.abs(hi - lo) > BACK) if (!look((hi + lo) / 2)) return bad;
      const r = play(hi);
      return r.out ? { ...r, shift: hi } : { ...good, shift: hi };
    }
    let r = null, best = null;
    for (let round = 0; round < 12; round++) {
      r = measure(best ? best.shift : 0);
      if (r.why && best) r = measure(0);
      if (r.why) { r = latest(); if (r.why) break; r = measure(r.shift); if (r.why) break; }
      r = latest();
      if (r.why) break;
      const same = r.exit === when && Math.abs(turn(r.out[2] - job.yaw)) < 0.1, top = limit - UNDER;
      best = r; when = r.exit;
      if (same && (!(limit > 0) || (r.left <= top && r.left > top - 0.3))) break;
      if (!same) continue;                                   // the way out is the heading there, not at the end of the jump
      if (r.left < top && shape.ease === 0) {                // a longer run-up
        if (shape.run >= RUN[1]) break;
        const more = Math.min(RUN[1], shape.run + Math.max(1, Math.round((top - r.left) / 2))) - shape.run;
        shape.run += more; when += more; continue;
      }
      // the strafes hold back just enough: the speed out of the zone falls as they do
      const keep = shape.ease;
      let a = 0, b = EASE;
      for (let k = 0; k < 12; k++) {
        shape.ease = (a + b) / 2;
        const q = play(r.shift);
        if (q.why) { b = keep; break; }
        if (q.speed > top) a = shape.ease; else b = shape.ease;
      }
      shape.ease = +b.toFixed(4);
    }
    if (!r || r.why) return { ok: false, why: r ? r.why : 'no way found', at: r && r.at, plays };
    if (limit > 0 && r.left > limit) return { ok: false, why: `it leaves at ${r.left.toFixed(1)} u/s, over the limit`, plays };
    const n = r.exit - first - shape.run - FIRST_AIR + 1;
    if (n < 1) return { ok: false, why: 'the edge is too close: it leaves right after the jump', plays };
    return { ok: true, at: r.at, lines: lines(r.o, n), rest: rest(r.out[2], tick), n: shape.run + FIRST_AIR + n, left: r.left, early: r.land - r.exit, exit: r.out.slice(0, 2), yaw: r.out[2], shape: { ...shape }, plays };
  }

  function read(script) {
    const at = script.startAt();
    if (!at) return null;
    const its = script.items.filter((it) => it.fields && it.f >= script.first), walk = its.slice(0, WALK), b = its.slice(WALK, WALK + 3);
    if (b.length < 3 || b.some((it) => it.explicit) || walk.some((it) => !it.explicit)) return null;
    const side = b[0].fields[0][2] === '0' ? 'l' : 'r', ease = -parseFloat((b[1].fields[4] || '').split(' ')[1]);
    if (!(ease >= 0)) return null;
    const o = { side, run: WALK + b[0].n, ease, yaw: at[3], tick: b[0].fields[3] }, want = lines(o, b[2].n).map((l) => l.split('|').slice(0, 6).join('|'));
    const same = (it, l) => it.fields.slice(0, 6).join('|') === l;
    if (!walk.every((it) => same(it, want[0])) || !b.every((it, k) => same(it, want[k + 1])) || b[1].n !== FIRST_AIR) return null;
    return { side, at, f1: b[2].f + b[2].n - 1, shape: { run: o.run, ease } };
  }

  // nothing follows a saved start but the line it was put there with (yaw: the way it leaves)
  function bare(script, o, yaw) {
    const next = script.bulks.get(o.f1 + 1);
    return !!next && next.f + next.n === script.total && script.lineOf(next) === rest(yaw, next.fields[3]);
  }

  function job(o, r) {
    const yaw = Math.atan2(r.vy, r.vx) / DEG, c = Math.cos(rad(yaw)), s = Math.sin(rad(yaw)), v = [o.at[0] - r.x, o.at[1] - r.y];
    return { exit: [r.x, r.y], yaw, z: o.at[2] - 1, side: o.side, from: { ...o.shape, back: -(v[0] * c + v[1] * s), left: -v[0] * s + v[1] * c, view: turn(o.at[3] - yaw) } };
  }

  function place(zone, near) {
    if (!zone) return null;
    const c = [0, 1].map((k) => Math.max(zone[k], Math.min(zone[k + 3], near[k])));
    const d = [[zone[3] - c[0], 0], [zone[4] - c[1], 90], [c[0] - zone[0], 180], [c[1] - zone[1], -90]].sort((a, b) => a[0] - b[0])[0];
    const exit = d[1] === 0 ? [zone[3], c[1]] : d[1] === 180 ? [zone[0], c[1]] : d[1] === 90 ? [c[0], zone[4]] : [c[0], zone[1]];
    return { exit, yaw: d[1] };
  }

  const api = { fit, read, bare, job, place, FEET, WALK, FIRST_AIR };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.Opening = api;
})(typeof self !== 'undefined' ? self : this);

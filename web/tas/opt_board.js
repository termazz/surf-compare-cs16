// opt_board.js - "find the best board": pick the segment that has to board, and it finds the fastest way onto the next ramp in it, then
// stays on the ramp. No gate, no goal, no preset, and the segment doesn't have to board yet. The ramp is the one
// the segment touches or ends closest to, not the one it starts on. A run to compare with (the WR) tells which slopes are ramps and
// shows the way there. One to three strafes, from the segment's start or after a part of it as it is (a segment often starts
// on the last ramp, ridden well already), then one more that rides the ramp. All are the editor's own "accel+offset" segments, so the
// result is smooth and every piece can be bent, split and dragged. It searches in rounds, each wide first and then finely from its best
// few, each from scratch, until rounds stop finding better. Any game: it only asks the simulator to play lines and looks at how the
// player moves.
//
//   const r = await OptBoard.run({pool, script, f0, f1, first: the frames before the timer, records: the run as it is (decoded),
//                                 grav, tries (at most, in all), secs (at most), seed, stop, progress: ({tried, round, aim, best}) => {},
//                                 route: a run that goes the right way (a viewer track {n, t, x, y, z, flags}), or null,
//                                 ramp: {p, n} (the ramp to board: a point on it and the way it faces; left out: the closest to the segment),
//                                 dodge: the ride keeps the segment's duck before collision (CS:S: it never ducks for the ramp itself),
//                                 nearest: (p, skip) => {p, n, far}: the map's closest ramp to a point, but not skip {p, n} (see nearestRamp)})
//   -> {op (a "board" edit, see script.js), board (its frame), was (the run as it is there, or null), tried, v, lost, e, off, gain, scraped, extra, last, at, aim}
//      or {op: null, was, tried, hit, far, rides, aim}: nothing better, or the ramp is out of reach (hit: it isn't, but every line to it crashed on
//      the way; far: the frames the segment is too short by, at a guess;
//      rides: the seconds it has left on the ramp it starts on)
//     v, lost: the speed right after the board and what the touch took; e: the energy (as a speed) after RIDE; gain: how much better than was
//     scraped: u/s lost by brushing against something on the way; at: where it touches the ramp
//     extra: frames the segment got longer by (only when it is the script's last: it may board later than the segment ended)
//     aim: a point on the ramp it went for, or null (any)
//   A candidate {parts: [{own: true, n}?, {side: 'l'|'r', offset, n}, ..], turn} (own: n frames of the segment as it is; turn: how fast the
//   ride turns into the ramp, deg/s) is played by a sim worker (scoreOne, through opt_eval.js): first the strafes alone, to see where they
//   touch the ramp, then again with the ride from there on.
(function (root) {
  'use strict';
  const node = typeof module !== 'undefined' && module.exports;
  const O = node ? require('./opt_score.js') : root.OptScore;
  const { Script, EditError, hasDbc } = node ? require('./script.js') : root.TasScript;
  const C = node ? require('./cmaes.js') : root.Cmaes;

  // seconds. AIR: in the air before a board. HOP: back on the same ramp sooner is a hop, not a board (later: only when there is no
  // other). TOUCH: what it loses this soon is the board's loss. HOLD: a strafe's least. STAY: it has to stay on the ramp this long.
  // RIDE: how long the ride is judged, past the segment's end too. MORE: a last segment's growth without a route; LONGEST: with one
  const AIR = 0.08, HOP = 0.5, TOUCH = 0.1, HOLD = 0.22, STAY = 0.5, RIDE = 1, MORE = 1.5, LONGEST = 8;
  const RATE = 400, OVER = 1.5, TURN = [-60, 200];           // a strafe's most turn, deg/s, or this many times the best strafe's (a slow player turns fast); the ride's, + = into the ramp
  const OFF = 8, LATE = 0.6, SHORT = 60, STRAFE = 5;          // u/s: a frame off the ramp within STAY and later, a strafe under HOLD, each strafe
  const GONE = 300, LEVEL = 40;                              // u/s for a death or a teleport within RIDE; units of height worth 1 u/s
  const WORTH = 1;                                           // u/s: a run that boards already changes only for this much
  // the route: contacts less than GAP s apart are one ride, shorter than BRIEF s none; the run has to be within LOST units of it; a touch this
  // close to where the route rides, or in one plane with it (FLAT, ALONG), is on that ramp; what a second is worth, u/s (see worth)
  const GAP = 0.25, BRIEF = 0.06, LOST = 3000, CLOSE = 150, WORTHS = [20, 1000];
  // of the route's rides after the one it is on, up to SKIP may be passed over for one closer to the segment's end, by EACH units a ride
  const SKIP = 3, EACH = 800;
  // no ride of the route within AFAR units of the segment's end: the map's closest ramp instead
  const AFAR = 1500, REAL = 0.15;                             // REAL: s of contact that make an off-route touch a ride
  const AGREE = 1.5, DRY = 2, FAIR = 25;                           // the search ends when DRY rounds in a row found nothing better by AGREE u/s, if the best loses less than FAIR
  const NEAR = 1000, PLACE = 300;                            // units: a run that boards already keeps its ramp; boards this close are one kind
  // units: on the chosen ramp = this close to its plane (the player's middle is up to ~45 off a face) and not further along it, or this
  // close to the point (a curved ramp is many faces)
  const FLAT = 60, ALONG = 3000, BESIDE = 400;
  // the cost of not boarding, of not staying on (off for over a quarter of STAY), of the ramp it came from
  // and of hitting something on the way: this much of the speed (and at least 50 u/s) gone in one frame. Never written in
  const HIT = 0.15, CRASH = 1.5e5;
  const BAD = 0.25, AWFUL = 9e5;                              // a touch that takes this much of the speed left: like not boarding
  const NONE = 1e6, SLIPS = 5e5, AGAIN = 2e5, GOOD = (SLIPS + AGAIN) / 2;

  const speed = (r) => Math.hypot(r[21], r[22], r[23]);
  // speed and height as one number: twice the energy, over the segment's scale (job.scale) it reads as u/s at about the board's speed
  const energy = (r, job) => (speed(r) ** 2 + 2 * job.grav * (r[20] - job.z0)) / (2 * job.scale);
  // a ramp pushes the player up without being ground (a ceiling pushes down, a wall not at all)
  const push = (r, grav) => r[23] - (r[16] - grav * r[1] * 0.001);
  const onRamp = (r, grav) => !r[24] && push(r, grav) > 0.05;
  const seconds = (r) => r[1] * 0.001;

  // which way the ramp faces (a unit vector), from what the touch did to the player beyond gravity and the keys; null: a touch too light to tell
  function facing(r, grav) {
    const a = r[7] * Math.PI / 180, c = Math.cos(a), s = Math.sin(a), wx = c * r[4] + s * r[5], wy = s * r[4] - c * r[5], l = Math.hypot(wx, wy);
    const want = l > 0 ? Math.max(0, 30 - (r[14] * wx + r[15] * wy) / l) : 0;        // the keys give up to 30 u/s along them in the air ..
    if (want > 90) return null;                                // .. unless that is more than one frame can
    const add = l > 0 ? want / l : 0;
    const p = [r[21] - r[14] - add * wx, r[22] - r[15] - add * wy, push(r, grav)], n = Math.hypot(...p);
    return n > 3 ? p.map((v) => v / n) : null;
  }
  // the last ramp in recs before index i: {i, n (its facing), at}, or null
  function rampBefore(recs, i, grav) {
    let last = -1;
    for (let k = i - 1; k >= 0; k--) {
      if (!onRamp(recs[k], grav)) { if (last >= 0 && last - k > 30) break; continue; }
      if (last < 0) last = k;
      const n = facing(recs[k], grav);
      if (n) return { i: last, n, at: recs[k].slice(18, 21) };
      if (last - k > 30) break;
    }
    return null;
  }

  // a frame that moved the player much further than its speed does: a teleport
  const jumped = (r) => Math.hypot(r[18] - r[11], r[19] - r[12], r[20] - r[13]) > 64 + 2 * seconds(r) * Math.hypot(r[14], r[15], r[16]);

  // is a touch on the chosen ramp {p, n}?
  function onChosen(r, ramp, grav) {
    const d = [0, 1, 2].map((k) => r[18 + k] - ramp.p[k]), far = Math.hypot(...d), off = Math.abs(d[0] * ramp.n[0] + d[1] * ramp.n[1] + d[2] * ramp.n[2]);
    if (!(far < BESIDE || (off < FLAT && far < ALONG))) return false;
    const f = facing(r, grav);
    return !f || f[0] * ramp.n[0] + f[1] * ramp.n[1] + f[2] * ramp.n[2] > 0.5;
  }
  // the first touch of a ramp (of one that on(record, seconds in the air) allows, if given) after AIR in the air: its index in recs, or -1 (a teleport ends the look).
  // air: seconds in the air before recs
  function boardAt(recs, grav, air = 0, on = null) {
    for (let i = 0; i < recs.length; i++) {
      if (jumped(recs[i])) return -1;
      if (onRamp(recs[i], grav)) { if (air >= AIR && (!on || on(recs[i], air))) return i; air = 0; } else if (recs[i][24]) air = 0; else air += seconds(recs[i]);
    }
    return -1;
  }
  // the closest ramp to p in a map's triangles (P: 9 numbers each, wound so that they face out; use(i): is triangle i solid?), or null.
  // skip {p, n}: not this one. Small faces aren't ramps
  function nearestRamp(P, count, use, p, skip) {
    let best = null;
    const far = (q) => Math.hypot(q[0] - p[0], q[1] - p[1], q[2] - p[2]);
    for (let i = 0; i < count; i++) {
      const o = i * 9, a = [P[o], P[o + 1], P[o + 2]];
      const u = [P[o + 3] - a[0], P[o + 4] - a[1], P[o + 5] - a[2]], w = [P[o + 6] - a[0], P[o + 7] - a[1], P[o + 8] - a[2]];
      const c = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]], l = Math.hypot(...c);
      if (l < 2 * 64 * 64 || c[2] < 0.12 * l || c[2] >= 0.7 * l || !use(i)) continue;
      if (best && far(a) - Math.max(Math.hypot(...u), Math.hypot(...w)) > best.far) continue;      // too far, whatever its shape
      const n = c.map((x) => x / l);
      if (skip && n[0] * skip.n[0] + n[1] * skip.n[1] + n[2] * skip.n[2] > 0.9 && Math.abs(n.reduce((s, x, k) => s + x * (skip.p[k] - a[k]), 0)) < FLAT && far(skip.p) < 2 * ALONG) continue;
      const q = closestOn(a, u, w, p), d = far(q);
      if (!best || d < best.far) best = { p: q, n, far: d };
    }
    return best;
  }
  // the point of the triangle a, a + u, a + w that is closest to p
  function closestOn(a, u, w, p) {
    const dot = (x, y) => x[0] * y[0] + x[1] * y[1] + x[2] * y[2], d = [p[0] - a[0], p[1] - a[1], p[2] - a[2]];
    const uu = dot(u, u), uw = dot(u, w), ww = dot(w, w), du = dot(d, u), dw = dot(d, w), D = uu * ww - uw * uw;
    const at = (s, t) => [0, 1, 2].map((k) => a[k] + s * u[k] + t * w[k]), one = (x) => Math.max(0, Math.min(1, x));
    const s = (ww * du - uw * dw) / D, t = (uu * dw - uw * du) / D;
    if (s >= 0 && t >= 0 && s + t <= 1) return at(s, t);
    const v = [w[0] - u[0], w[1] - u[1], w[2] - u[2]], k = one(dot([d[0] - u[0], d[1] - u[1], d[2] - u[2]], v) / dot(v, v));
    const list = [at(one(du / uu), 0), at(0, one(dw / ww)), at(1 - k, k)], len = (q) => Math.hypot(q[0] - p[0], q[1] - p[1], q[2] - p[2]);
    return list.sort((x, y) => len(x) - len(y))[0];
  }
  // how close recs come to a point
  function closest(recs, p) {
    let d = Infinity;
    for (const r of recs) { if (jumped(r)) break; d = Math.min(d, Math.hypot(r[18] - p[0], r[19] - p[1], r[20] - p[2])); }
    return d;
  }

  // ---------------------------------------------------------------- the route
  // the rides of a track: [[first, last index], ..]
  function rides(T) {
    const out = [];
    for (let i = 0; i < T.n; i++) {
      if ((T.flags[i] & 3) !== 2) continue;                    // (1 = on the ground, 2 = something pushes it up)
      const l = out[out.length - 1];
      if (l && T.t[i] - T.t[l[1]] < 1000 * GAP) l[1] = i; else out.push([i, i]);
    }
    return out.filter(([a, b]) => T.t[b] - T.t[a] >= 1000 * BRIEF);
  }
  // the route's index closest to where the player is, that goes the same way; null: none within LOST
  function whereOn(T, r) {
    let bk = -1, best = LOST * LOST;
    for (let k = 0; k + 1 < T.n; k++) {
      let d = (T.x[k] - r[11]) ** 2 + (T.y[k] - r[12]) ** 2 + (T.z[k] - r[13]) ** 2;
      if ((T.x[k + 1] - T.x[k]) * r[14] + (T.y[k + 1] - T.y[k]) * r[15] < 0) d += 1e6;
      if (d < best) { best = d; bk = k; }
    }
    return bk < 0 ? null : bk;
  }
  // is a point (on a face that faces f, if known) on the ramp that the route rides from a to b? pt(k): the route's point k
  function sameRamp(pt, a, b, p, f, step = 1) {
    for (let k = a; k <= b; k += step) {
      const q = pt(k), d = [q[0] - p[0], q[1] - p[1], q[2] - p[2]], far = Math.hypot(...d);
      if (far < CLOSE || (f && far < ALONG && Math.abs(d[0] * f[0] + d[1] * f[1] + d[2] * f[2]) < FLAT)) return true;
    }
    return false;
  }
  // the ride of the route on the ramp {at, n} that the player was on last, or null
  function rideAt(T, r0, last) {
    const all = rides(T), k0 = whereOn(T, r0), pt = (k) => [T.x[k], T.y[k], T.z[k]];
    if (k0 === null) return null;
    const i = all.findIndex(([, b]) => b >= k0);
    return [i, i - 1, i < 0 ? all.length - 1 : -1].map((j) => all[j]).find((x) => x && sameRamp(pt, x[0], x[1], last.at, last.n, 2)) || null;
  }
  // the way ahead for a job: the route from the segment's start to a while after the ramp it rides next, thinned out.
  // {t: s after the start, p: points, on: riding?, a, b: the next ride, left: where it leaves the ramp it is on, worth: what a second is worth in u/s there, eta: s until the ride, near: how far from
  // the segment's end that ride is}, or null. The ramp: the chosen one, else the one the segment touches, else the closest to its end
  function wayAhead(T, records, f0, grav, was, ramp, end) {
    if (!T || !(T.n > 2)) return null;
    const all = rides(T), pt = (k) => [T.x[k], T.y[k], T.z[k]], r0 = records[f0], k0 = whereOn(T, r0);
    if (k0 === null || !all.length) return null;
    const on = (i, p, f) => sameRamp(pt, all[i][0], all[i][1], p, f, 2);
    const last = rampBefore(records, f0 + 1, grav);
    let next = all.findIndex(([a]) => a > k0), best = Infinity, near = 0;
    if (ramp) next = all.findIndex((x, i) => x[1] > k0 && on(i, ramp.p, ramp.n));
    else {
      const under = last && rideAt(T, r0, last);
      if (under) next = all.findIndex((x) => x[0] === under[0]) + 1;                                                // it rides (or just left) that one
      if (next < 0) return null;
      const ahead = all.map((_, i) => i).slice(next, next + SKIP + 1);
      let i = was ? ahead.find((x) => on(x, was.at, was.n)) : undefined;                                           // the one it touches already ..
      if (i === undefined && end) {                                                                                // .. else the closest to its end
        const off = (x) => {
          let d = Infinity;
          for (let k = all[x][0]; k <= all[x][1]; k += 2) { const q = pt(k); d = Math.min(d, Math.hypot(q[0] - end[0], q[1] - end[1], q[2] - end[2])); }
          return d;
        };
        for (const x of ahead) { const d = off(x); if (d + EACH * (x - next) < best) { best = d + EACH * (x - next); near = d; i = x; } }
      }
      if (i !== undefined) next = i;
    }
    if (next < 0 || !all[next]) return null;
    const [a, b] = all[next], out = { t: [], p: [], on: [], a: 0, b: 0, left: 0, near }, t0 = T.t[k0];
    const here = (last && rideAt(T, r0, last)) || all.find((x) => x[0] <= k0 && x[1] >= k0);                         // the ride it is on now
    const left = here && here[0] !== a && here[1] > k0 && here[1] < a ? here[1] : k0;
    for (let k = k0, was_ = -1e9; k < T.n && T.t[k] < T.t[b] + 3000; k++) {
      if (k !== a && k !== b && k !== left && T.t[k] - was_ < 28) continue;
      was_ = T.t[k];
      if (k <= left) out.left = out.t.length;
      if (k <= a) out.a = out.t.length;
      if (k <= b) out.b = out.t.length;
      out.t.push((T.t[k] - t0) / 1000); out.p.push(pt(k)); out.on.push(all.some(([x, y]) => x <= k && T.t[k] <= T.t[y] - 100) ? 1 : 0);
    }
    // a second now is worth the speed that saves a second by the end: v / the time left
    const v = Math.hypot(...[0, 1, 2].map((k) => pt(Math.min(a + 1, T.n - 1))[k] - pt(a)[k])) / Math.max(1e-3, (T.t[Math.min(a + 1, T.n - 1)] - T.t[a]) / 1000);
    out.worth = Math.max(WORTHS[0], Math.min(WORTHS[1], v / Math.max(3, (T.t[T.n - 1] - T.t[a]) / 1000)));
    // a slower player takes longer to get there
    const fast = Math.hypot(T.x[k0 + 1] - T.x[k0], T.y[k0 + 1] - T.y[k0], T.z[k0 + 1] - T.z[k0]) / Math.max(1e-3, (T.t[k0 + 1] - T.t[k0]) / 1000);
    out.eta = out.t[out.a] * Math.max(1, Math.min(2, fast / Math.max(100, Math.hypot(r0[14], r0[15], r0[16]))));
    return out;
  }
  // the way's index closest to where the player is after frame r, from index k on
  function placeOn(way, r, k) {
    let best = Infinity, at = k;
    for (; k < way.p.length; k++) { const q = way.p[k], d = (q[0] - r[18]) ** 2 + (q[1] - r[19]) ** 2 + (q[2] - r[20]) ** 2; if (d < best) { best = d; at = k; } }
    return at;
  }
  // is a touch on the ramp to board: the chosen one, else the route's?
  function onTarget(r, job) {
    if (job.ramp && onChosen(r, job.ramp, job.grav)) return true;
    return !!job.route && sameRamp((k) => job.route.p[k], job.route.a, job.route.b, r.slice(18, 21), facing(r, job.grav));
  }
  const aimed = (job) => !!(job.ramp || job.route);
  // how far recs stay from the ramp to board
  function missedBy(recs, job) {
    if (!job.route) return closest(recs, job.ramp.p);
    let d = Infinity;
    for (let k = job.route.a; k <= job.route.b; k += 3) d = Math.min(d, closest(recs, job.route.p[k]));
    return d;
  }

  // how much of its speed the player loses by hitting something in the frames before index b: 0 (nothing worth the name), HIT to 1
  function crashes(recs, b) {
    let worst = 0;
    for (let i = 0; i < b; i++) {                             // (landing on the ground isn't a crash)
      const r = recs[i], v = Math.hypot(r[14], r[15], r[16]), lost = r[24] ? Math.hypot(r[14], r[15]) - Math.hypot(r[21], r[22]) : v - speed(r);
      if (lost > 50 && lost > HIT * v && !jumped(r)) worst = Math.max(worst, lost / v);
    }
    return worst;
  }
  function airBefore(records, f0, grav) {
    let air = 0;
    for (let f = f0 - 1; f >= 0 && air < AIR; f--) { if (onRamp(records[f], grav) || records[f][24]) break; air += seconds(records[f]); }
    return air;
  }
  // how a board at index b went, over `ride` frames after it. dead: recs ends early because the player died
  function judge(recs, b, job, ride, dead) {
    const grav = job.grav, way = job.route, stay = Math.min(job.stay, ride);
    let early = 0, late = 0, end = b, gone = false;
    for (let i = b + 1; i <= b + ride && !gone; i++) {
      if (i >= recs.length || jumped(recs[i])) { gone = dead || i < recs.length; break; }
      end = i;
      if (!onRamp(recs[i], grav)) { if (i <= b + stay) early++; else if (!way || way.on[placeOn(way, recs[i], way.a)]) late++; }       // (off where the route is off too: the ramp ended)
    }
    if (gone && end < b + stay) early += b + stay - end;
    const r = recs[b], drop = grav * r[1] * 0.001, before = Math.hypot(r[14], r[15], r[16] - drop);
    // the touch: the energy gone from just before it to TOUCH after it, as speed (a round ramp or a seam takes some more after the first frame)
    const t = recs[Math.min(end, b + job.touch)], left = speed(t) ** 2 + 2 * grav * (t[20] - r[20]);
    const lost = Math.max(0, before - Math.sqrt(Math.max(0, Math.min(left, speed(r) ** 2))));
    let ahead = 0, back = false;
    if (way) {                                               // how far along the route it got in its time, and does it go that way?
      const k = placeOn(way, recs[end], way.a), q = way.p, j = Math.min(k + 1, q.length - 1), i = Math.max(0, j - 2);
      ahead = way.worth * (way.t[k] - (end + 1) * seconds(r));
      back = (q[j][0] - q[i][0]) * recs[end][21] + (q[j][1] - q[i][1]) * recs[end][22] < 0;
    }
    return { e: energy(recs[end], job), ahead, back, v: speed(r), lost, off: early, late, gone, stay, drop: Math.abs(recs[end][20] - r[20]), at: [r[18], r[19], r[20]] };
  }
  const costOf = (j) => -j.e - j.ahead + (j.back ? SLIPS : 0) + OFF * j.off + LATE * j.late + j.drop / LEVEL + (j.gone ? GONE : 0) + (j.off > j.stay / 4 ? SLIPS : 0);

  // one candidate on one worker's sim. job: {board: true, f0, head, fields (the segment's first line), ducks (where the segment ducks: it goes on doing so), own (its lines), n (frames to play), grav, z0,
  // scale, air (airBefore), near (where the run as it is boards, or null), ramp (the chosen one, or null), route (wayAhead, or null), limit (it boards before this frame), prev (rampBefore the
  // segment), least (the fewest frames on the ramp), hold, stay, touch, fly (the frames of the strafes to play, 0: all), ride (HOLD, STAY, TOUCH and RIDE in frames), modelsFatal,
  // dodge (the ride ducks before collisions)}
  function scoreOne(sim, cand, job) {
    const play = (parts) => {
      const kept = parts[0].own ? ownLines(job.own, parts[0].n) : [], rest = kept.length ? parts.slice(1) : parts;
      const fields = kept.length ? lineAt(job.own, parts[0].n) : job.fields, lines = Script.boardLines(fields, rest, job.ducks, kept.length ? parts[0].n : 0);
      const r = sim.runFrom(job.head + kept.concat(lines).join('\n') + '\n', 0, job.name || 'w', { window: true });
      if (r.rc !== 0) throw new Error(r.lines.slice(-3).join(' | ') || 'the simulator refused a line');
      const recs = O.decode(r.records), dead = deathAt(r.lines, job);
      return { recs: dead === null ? recs : recs.slice(0, Math.max(0, dead - job.f0)), dead: dead !== null };
    };
    const air = play(job.fly ? cut(cand.parts, job.fly) : cand.parts).recs, b = boardAt(air, job.grav, job.air, aimed(job) ? (r) => onTarget(r, job) : null);
    if (b < 0) return { cost: aimed(job) ? NONE + Math.min(NONE, missedBy(air, job)) : NONE * 2 };
    const at = air[b].slice(18, 21), far = job.near ? Math.hypot(...at.map((v, k) => v - job.near[k])) : 0;
    if (far > NEAR) return { cost: NONE + far };
    if (b >= job.limit) return { cost: NONE + b, beyond: b };
    const f = facing(air[b], job.grav), prev = rampBefore(air, b, job.grav) || job.prev;
    let again = 0;
    if (prev && !job.near && !aimed(job)) {                                   // the ramp it just left?
      const apart = Math.abs(prev.n.reduce((s, v, k) => s + v * (at[k] - prev.at[k]), 0));
      if (apart < 100 && (!f || f.reduce((s, v, k) => s + v * prev.n[k], 0) > 0.9)) {
        if ((b - prev.i) * seconds(air[b]) < HOP) return { cost: NONE + b };
        again = AGAIN;
      }
    }
    if (job.n - b - 1 < job.least) return { cost: NONE + b };
    const flight = cut(cand.parts, b + 1), way = Math.atan2(air[b][22], air[b][21]), flat = Math.hypot(air[b][21], air[b][22]);
    const hit = crashes(air, b);
    // a touch that takes this much isn't worth riding out: ranked by what is left of it (never written in)
    const left = Math.hypot(air[b][14], air[b][15], air[b][16]) - speed(air[b]);
    if (left > BAD * speed(air[b]) && job.fly) return { cost: AWFUL - energy(air[b], job) };
    const extra = again + (hit ? CRASH * (1 + hit / 2) : 0) + STRAFE * flight.filter((p) => !p.own && !p.on).length + SHORT * flight.filter((p) => !p.own && !p.on && p.n < job.hold).length;
    const toLeft = f ? Math.sin(way) * f[0] - Math.cos(way) * f[1] : 0;       // the ramp's side
    // u/s that scraping along something took before the board
    let scraped = 0;
    for (let i = 0; i < b; i++) { const v = Math.hypot(air[i][14], air[i][15], air[i][16]); if (!onRamp(air[i], job.grav) && !air[i][24] && v - speed(air[i]) > 15) scraped += v - speed(air[i]); }
    let best = null;                                           // the key that pushes into the ramp; both when the touch doesn't tell
    for (const key of Math.abs(toLeft) < 0.2 ? ['l', 'r'] : toLeft > 0 ? ['l'] : ['r']) {
      const parts = flight.concat([{ side: key, ride: true, ...(job.dodge ? { dodge: true } : {}), offset: offsetOf(cand.turn, bestTurn(flat), seconds(air[b])), n: job.ride }]);
      const ridden = play(parts), j = judge(ridden.recs, b, job, job.ride, ridden.dead), cost = costOf(j) + extra;
      if (!best || cost < best.cost) best = { cost, ...j, hit: hit > 0, scraped, board: b, parts };
    }
    return best;
  }
  function deathAt(lines, job) {
    let at = null;
    for (const l of lines) {
      const m = /EVENT (\d+) (\d+) (\d+) /.exec(l);
      if (m && +m[1] >= job.f0 && (+m[3] <= 3 || (+m[3] === 4 && job.modelsFatal))) at = at === null ? +m[1] : Math.min(at, +m[1]);
    }
    return at;
  }
  // the first n frames of own: frame lines without their counts, [[fields, frames], ..]
  function ownLines(own, n) {
    const out = [];
    for (const [fields, k] of own) { if (n <= 0) break; out.push(`${fields}|${Math.min(k, n)}`); n -= k; }
    return out;
  }
  // the fields of own's line that frame n is in
  function lineAt(own, n) {
    let i = 0;
    while (i < own.length - 1 && n >= own[i][1]) n -= own[i++][1];
    return own[i][0].split('|').concat(['1']);
  }
  // the best strafe's turn in a frame at speed v, degrees; the offset that turns at `rate` deg/s
  const bestTurn = (v) => Math.atan(30 / Math.max(v, 100)) * 180 / Math.PI;
  const offsetOf = (rate, best, dt) => Math.round((rate * dt - best) * 1000) / 1000;
  // the strafes up to n frames in all
  function cut(parts, n) {
    const out = [];
    for (const p of parts) { if (n <= 0) break; out.push({ ...p, n: Math.min(p.n, n) }); n -= p.n; }
    return out;
  }

  // ---------------------------------------------------------------- the search
  const ORDERS = ['l', 'r', 'lr', 'rl', 'lrl', 'rlr', '=', '=l', '=r', '=lr', '=rl'].map((x) => [...x]);     // =: the segment as it is
  // L, R (first): it goes on riding the ramp it is on, by that key
  const STRAFES = 5;                                         // at most, along a route with bends
  // the route's bends from ramp to ramp, in at most `most` turns: [{v: how fast each turns, deg/s, at: the seconds where they change}, ..],
  // for 1, 2, .. turns. The turns of the best fit to the way it heads, over equal pieces of time
  function bendsOf(way, most) {
    const p = way.p, t = way.t, k0 = way.left, m = Math.min(24, way.a - 1 - k0), head = [], when = [];
    if (m < 3) return [];
    for (let i = 0, was = null; i <= m; i++) {
      const k = k0 + Math.round(i * (way.a - 1 - k0) / m), q = p[k + 1], a = Math.atan2(q[1] - p[k][1], q[0] - p[k][0]) * 180 / Math.PI;
      was = was === null ? a : was + ((a - was) % 360 + 540) % 360 - 180;
      head.push(was); when.push(t[k]);
    }
    // cost[i][j]: how far from a straight line in heading over time the way is from i to j, through both ends
    const cost = (i, j) => { let c = 0; for (let k = i + 1; k < j; k++) c += (head[i] + (head[j] - head[i]) * (when[k] - when[i]) / (when[j] - when[i]) - head[k]) ** 2; return c; };
    let row = head.map((_, j) => ({ c: j ? cost(0, j) : 0, via: [] }));
    const out = [];
    for (let k = 1; k <= most; k++) {
      const via = [0, ...row[m].via, m];
      out.push({ v: via.slice(1).map((j, i) => (head[j] - head[via[i]]) / (when[j] - when[via[i]])), at: via.slice(1, -1).map((j) => when[j]) });
      row = head.map((_, j) => { let b = row[j]; for (let i = 1; i < j; i++) { const c = row[i].c + cost(i, j); if (c < b.c - 1e-9) b = { c, via: row[i].via.concat([i]) }; } return b; });
    }
    return out;
  }

  const rode = (x) => x === 'L' || x === 'R';
  // a candidate from plain numbers: how fast each strafe turns (deg/s; a ride: + = into the ramp; else either sign is the same turn: a
  // search that crosses 0 comes back), the frames where they change, the ride's
  // turn. best: the turn of the best strafe, in degrees a frame at the segment's first speed (an offset is what's over it)
  function candidate(order, v, { n, hold, best, dt, len }) {
    const rate = Math.max(RATE, OVER * best / dt);
    const k = order.length, clamp = (x, [lo, hi]) => Math.max(lo, Math.min(hi, x)), parts = [];
    const at = v.slice(k, 2 * k - 1).map((x) => clamp(Math.round(x), [1, n - 1])).sort((a, b) => a - b).concat([n]);
    if (order[0] === '=') at[0] = Math.min(at[0], Math.max(1, len - 1));      // (one frame of it at least is written over)
    let from = 0;
    order.forEach((side, i) => {
      if (at[i] - from >= (rode(side) ? Math.ceil(hold / 3) : hold) || (i === k - 1 && at[i] > from))
        parts.push(side === '=' ? { own: true, n: at[i] } : { side: side.toLowerCase(), n: at[i] - from, ...(rode(side) && { on: true }),
          offset: offsetOf(rode(side) ? clamp(v[i], TURN) : Math.min(Math.abs(v[i]), rate), best, dt) });
      else return;                                             // too short: the next one starts there instead
      from = at[i];
    });
    return { parts, turn: clamp(v[2 * k - 1], TURN) };
  }

  async function run(o) {
    const { script, f0, f1, records, pool: sims } = o, grav = o.grav == null ? 800 : o.grav, t0 = Date.now();
    const stop = () => (o.stop && o.stop()) || Date.now() - t0 > 1000 * (o.secs || 1e9);
    if (f0 < (o.first || 0)) throw new EditError('the frames before the timer stay as they are');
    if (records.length <= f0) throw new EditError('the run ends before this segment');
    const it = script.bulks.get(f0) || script.frames.get(f0);
    if (!it) throw new EditError(`no line starts on frame ${f0}`);
    script.copy().apply({ op: 'board', f0, f1, parts: [{ side: '', n: 1 }] });            // refuses what can't be written later
    const dt = seconds(records[f0]), frames = (s) => Math.max(1, Math.round(s / dt)), last = f1 >= script.total - 1;
    const len = f1 - f0 + 1, r0 = records[f0], v0 = r0.slice(14, 17);
    const now = records.slice(f0, last ? records.length : f1 + 1), air = airBefore(records, f0, grav);
    // the way ahead, and the ramp to board on it
    const on = rampBefore(records, f0 + 1, grav), under0 = on && o.route ? rideAt(o.route, records[f0], on) : null;
    const fresh = (r, flown) => {                              // not a hop on the ramp it starts on
      if (!on || flown >= HOP) return true;
      const p = r.slice(18, 21), n = facing(r, grav);
      if (under0 && sameRamp((k) => [o.route.x[k], o.route.y[k], o.route.z[k]], under0[0], under0[1], p, n, 2)) return false;
      return !((!n || n.reduce((s, v, k) => s + v * on.n[k], 0) > 0.9) && Math.abs(on.n.reduce((s, v, k) => s + v * (p[k] - on.at[k]), 0)) < 100);
    };
    const any = boardAt(now, grav, air, fresh), touch = any < 0 ? null : { at: now[any].slice(18, 21), n: facing(now[any], grav) };
    let ramp = o.ramp || null, route = null;
    if (!ramp && touch && touch.n && now.slice(any, any + frames(2 * REAL)).filter((r) => onRamp(r, grav)).length >= frames(REAL)) ramp = { p: touch.at, n: touch.n };     // it rides that one already
    let e1 = f0; while (e1 < Math.min(f1, records.length - 1) && !jumped(records[e1 + 1])) e1++;
    const end = records[e1].slice(18, 21);
    route = wayAhead(o.route, records, f0, grav, touch, ramp, end);
    if (!ramp && o.nearest && !(route && (route.near < AFAR || touch))) {
      const x = o.nearest(end, on && { p: on.at, n: on.n });
      if (x && (!route || x.far < route.near / 2)) { ramp = { p: x.p, n: x.n }; route = wayAhead(o.route, records, f0, grav, null, ramp); }
    }
    const eta = route ? frames(route.eta) : 0;
    const n = len + (last ? (route ? Math.max(0, Math.min(frames(LONGEST), Math.round(1.4 * eta) + frames(0.5)) - len) : frames(MORE)) + frames(STAY) : 0);
    const job = { board: true, f0, head: script.head.join('\n') + '\n', fields: it.fields.slice(0, 7), ducks: Script.ducks(script.items, f0, f1), n, grav, z0: r0[13],
      own: script.items.filter((x) => x.fields && x.f >= f0 && x.f <= f1).map((x) => [x.fields.slice(0, 6).join('|'), Math.min(x.n, f1 + 1 - x.f)]),
      air, scale: Math.sqrt(v0[0] ** 2 + v0[1] ** 2 + v0[2] ** 2 + 2 * grav * 256), near: null, ramp, route, limit: route && last ? n : len, prev: null,
      least: frames(last ? STAY : 0.1), hold: frames(HOLD), stay: frames(route ? Math.min(STAY, 0.8 * (route.t[route.b] - route.t[route.a])) : STAY),
      touch: frames(TOUCH), ride: frames(RIDE), modelsFatal: !!o.modelsFatal, dodge: !!o.dodge && hasDbc(it.fields[0]) };
    const aim = ramp ? ramp.p : route ? route.p[route.a] : null;
    // the run as it is: where it boards in the segment, and how well
    const b0 = boardAt(now, grav, air, aimed(job) ? (r) => onTarget(r, job) : null);
    let was = null;
    if (b0 >= 0) {
      was = { ...judge(records.slice(f0), b0, job, Math.max(1, Math.min(job.ride, records.length - f0 - b0 - 1))), board: f0 + b0 };
      was.cost = costOf(was) + (crashes(now, b0) ? CRASH : 0); if (!aimed(job)) job.near = was.at;
    }

    const p0 = rampBefore(records, f0, grav);
    if (p0) job.prev = { ...p0, i: p0.i - f0 };

    await sims.snap(script.text(), f0);
    const R = C.rng(o.seed || 1), most = o.tries || 60000, round = Math.min(6000, most);
    let tried = 0, best = null, beyond = Infinity, rounds = 0;
    const how = { n, len, hold: job.hold, dt, best: bestTurn(Math.hypot(v0[0], v0[1])) }, usual = how.best / dt;
    let misses = [];                                         // the lines that came closest to the ramp, to go on from
    let pool = [];                                           // the best of each kind: {order, v, res}
    // two boards are of a kind when they strafe in the same order and touch within PLACE of each other
    const keep = (order, v, res) => {
      if (res.beyond) beyond = Math.min(beyond, res.beyond);
      if (!(res.cost < GOOD)) {
        if (!aimed(job) || pool.length) return;
        if (misses.length === 6 && res.cost >= misses[5].res.cost) return;
        const same = misses.findIndex((m) => m.order === order);
        if (same >= 0 && misses[same].res.cost <= res.cost) return;
        if (same >= 0) misses.splice(same, 1);
        misses.push({ order, v, res }); misses.sort((a, b) => a.res.cost - b.res.cost); misses.length = Math.min(misses.length, 6);
        return;
      }
      const x = { order, v, res }, k = pool.findIndex((y) => y.order === order && Math.hypot(...y.res.at.map((a, i) => a - res.at[i])) < PLACE);
      if (k < 0) pool.push(x); else if (res.cost < pool[k].res.cost) pool[k] = x; else return;
      pool.sort((a, b) => a.res.cost - b.res.cost); pool.length = Math.min(pool.length, 40);
    };
    const tell = () => { if (o.progress) { const b = pool[0] && (!best || pool[0].res.cost < best.res.cost) ? pool[0] : best;
      o.progress({ tried, round: rounds + 1, aim, best: b && { v: b.res.v, lost: b.res.lost, board: f0 + b.res.board } }); } };
    const score = async (list) => {
      const rs = await sims.evalBatch(list.map((x) => candidate(x.order, x.v, how)), job);
      tried += list.length; rs.forEach((res, i) => keep(list[i].order, list[i].v, res)); tell();
      return rs;
    };

    const orders = new Map(ORDERS.map((x) => [x.join(''), x]));   // (one array for an order: kinds are told apart by it)
    const orderOf = (x) => { if (!orders.has(x)) orders.set(x, [...x]); return orders.get(x); };
    // the route's own bends, flown by this player: a start for the ramps that are round a corner
    const bends = route ? bendsOf(route, STRAFES).map((x) => ({ order: orderOf(x.v.map((v) => (v > 0 ? 'l' : 'r')).join('')), v: x.v.map(Math.abs), at: x.at.map((s) => s * eta / Math.max(1e-3, route.t[route.a])) })) : [];
    // on a ramp at the start: the key that pushes into it, and how long the route stays on it
    const under = !air && p0 && p0.i >= f0 - 1 ? p0 : null, away = under ? Math.atan2(v0[1], v0[0]) : 0;
    const into = under ? (Math.sin(away) * under.n[0] - Math.cos(away) * under.n[1] > 0 ? 'L' : 'R') : '';
    const leave = route ? route.t[route.left] * eta / Math.max(1e-3, route.t[route.a]) : 0;
    let reach = eta ? Math.min(n, Math.round(1.2 * eta) + frames(0.2)) : n;
    // wide: every order with random turns and changes; later the changes come before where boards were found
    const wide = async (count) => {
      for (let q = 0; q < 4 && !stop(); q++) {
        const list = [];
        for (let i = 0; i < count / 4; i++) {
          if (bends.length && i % 4 === 3) {
            const x = bends[Math.floor(R.u() * bends.length)], far = R.u(), on = into && leave > 1;
            list.push({ order: on ? orderOf(into + x.order.join('')) : x.order, v: (on ? [45 + 25 * R.normal()] : []).concat(x.v.map((v) => v + 60 * far * R.normal()),
              on ? [leave * (1 + 0.3 * R.normal())] : [], x.at.map((f) => f + 0.15 * far * eta * R.normal()), [45 + 25 * R.normal()]) });
            continue;
          }
          const order = ORDERS[i % ORDERS.length], k = order.length, v = order.map(() => (R.u() < 0.6 ? 1.6 * usual * R.u() : 200 * R.u()));
          for (let j = 1; j < k; j++) v.push(R.u() * reach);
          v.push(45 + 25 * R.normal());
          if (into && order[0] !== '=' && R.u() < 0.6) {
            const w = [45 + 25 * R.normal()].concat(v.slice(0, k), [leave > 1 && R.u() < 0.5 ? leave * (1 + 0.3 * R.normal()) : 1 + 0.4 * reach * R.u() ** 2], v.slice(k));
            if (R.u() < 0.5) list.push({ order: orderOf(into + order.join('')), v: w });
            else list.push({ order: orderOf(into + into + order.join('')), v: [45 + 40 * R.normal()].concat(w.slice(0, k + 1), [w[k + 1] * R.u()], w.slice(k + 1)) });      // ridden in two bends
          } else list.push({ order, v });
        }
        const rs = await score(list);
        if (!route && (!pool.length || pool[0].res.cost > AGAIN / 2) && last && q === 1) job.limit = n;    // no ramp in the segment itself: the last one may go on
        const boards = rs.filter((r) => r.cost < NONE).map((r) => r.board).sort((a, b) => a - b);
        if (boards.length) { reach = Math.min(n, boards[Math.floor(boards.length * 0.9)] + 1); job.fly = Math.min(n, Math.round(1.15 * boards[boards.length - 1]) + 2); }
      }
    };
    // fine: CMA-ES from one candidate
    const fine = async (s, evals, wideness) => {
      const scale = s.order.map(() => Math.max(10, 0.3 * usual)).concat(new Array(s.order.length - 1).fill(Math.max(2, reach * 0.08)), [15]).map((x) => x * wideness);
      const at = (x) => s.v.map((v, i) => v + x[i] * scale[i]);
      await C.search({ dim: scale.length, c0: s.res.cost, evals, secs: 1e9, seed: 1 + Math.floor(R.u() * 1e6), until: true, maxLam: 24, stop,
        evalBatch: async (X) => (await score(X.map((x) => ({ order: s.order, v: at(x) })))).map((r) => r.cost) });
    };
    // the best kinds with one strafe more, the other way, just before the board: it turns the travel along the ramp
    const grow = async (many) => {
      const list = [];
      for (const { order, v, res } of pool.slice(0, many)) {
        const k = order.length, side = order[k - 1].toLowerCase() === 'l' ? 'r' : 'l', more = order.filter((x) => !rode(x)).length < 3 && order[k - 1] !== '=' ? orderOf(order.join('') + side) : null;
        if (!more) continue;
        for (let i = 0; i < 24; i++) {
          const w = v.slice(0, k).concat([1.6 * usual * R.u()], v.slice(k, 2 * k - 1), [res.board - job.hold * (1 + 2 * R.u())], [v[2 * k - 1]]);
          list.push({ order: more, v: w });
        }
      }
      if (list.length) await score(list);
    };
    // a round from scratch: wide, then finely from the best eight kinds, from the best three, and from the best
    const search = async () => {
      pool = []; misses = []; job.fly = 0;
      await wide(round * 0.35);
      if (!pool.length) for (const s of misses.slice()) { if (stop()) break; await fine(s, round * 0.3 / 6, 1.5); }
      for (const [many, share, wideness] of [[8, 0.25, 1], [3, 0.25, 0.6], [1, 0.15, 0.3]]) {
        if (many > 1 && !stop() && pool.length) await grow(many);
        const from = pool.slice(0, many);
        for (const s of from) { if (stop()) break; await fine(s, round * share / from.length, wideness); }
      }
      return pool[0] || null;
    };
    const fair = (x) => x && !x.res.hit && x.res.lost + x.res.scraped < FAIR;
    for (let dry = 0; !stop() && tried < most && (dry < DRY || !fair(best)); rounds++) {
      const x = await search(), better = x && (!best || x.res.cost < best.res.cost - AGREE);
      if (x && (!best || x.res.cost < best.res.cost)) best = x;
      dry = better ? 0 : dry + 1;
      if (!best && route && !last && eta + job.least >= len) break;      // the ramp is further than the segment goes
    }

    const none = { op: null, was, tried, aim };
    if (!best) return { ...none, rides: route ? route.t[route.left] : 0, far: route && !last ? Math.max(0, (beyond < Infinity ? beyond : eta) + job.least + 1 - len) : 0 };
    // every way onto it hits something first, or slams into the ramp itself
    if (best.res.hit || (!was && best.res.lost + best.res.scraped > BAD * best.res.v)) return { ...none, hit: !was };
    if (was && best.res.cost >= was.cost - WORTH) return none;
    // the ride goes on to the segment's end; the script's last segment ends STAY after the board when that is later
    const b = best.res.board, total = last ? Math.max(b + 1 + job.least, len) : len;
    const parts = best.res.parts.map((p) => ({ ...p })), kept = parts[0].own ? parts.shift().n : 0;
    parts[parts.length - 1].n = total - b - 1;
    const { v, lost, e, off } = best.res;
    const op = { op: 'board', f0: f0 + kept, f1, parts }, made = script.copy();
    made.apply(op);
    if (made.text() === script.text()) return none;            // it is like that already
    return { op, was, tried, rounds, scraped: best.res.scraped, board: f0 + b, v, lost, e, off, cost: best.res.cost, gain: was ? was.cost - best.res.cost : 0, at: best.res.at, extra: total - len, last: f0 + total - 1, aim };
  }

  const api = { run, rides, wayAhead, nearestRamp, facing, candidate, onChosen, ORDERS, scoreOne, boardAt, onRamp, HOLD, STAY, MORE, NONE };
  if (node) module.exports = api; else root.OptBoard = api;
})(typeof self !== 'undefined' ? self : this);

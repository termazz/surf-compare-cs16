// opt_rate.js - the optimizer's price of energy for the "net" goal (time - w x energy): a port of surf-tas
// tools/companion.py's energy_weights / credit_ends / stage_starts. Per frame of a run that finishes: the ms it gains
// later per 1 u/s more energy there, summed to the end of what energy can buy (a speed-zeroing teleport, a floor run of
// 3+ ticks the run doesn't keep its speed through, a jump the bunnyhop cap slows) or the finish zone.
//
//   OptRate.ofTrack(track), lastBefore(track, ms): the same from a viewer track, for a run that doesn't finish yet (the WR's rate then)
//   OptRate.weights(recs, zone, {t0, grav, datum, bhopCap}) -> [w per frame] (decoded records, OptScore.decode)
(function (root) {
  'use strict';
  const STOP_V = 50.0, JUMP = 500.0, FLOOR_TICKS = 3, KEEP_MIN = 400.0, KEEP_FRAC = 0.95;

  function stageStarts(ref) {
    const out = new Set();
    for (let k = 1; k < ref.length; k++) {
      const a = ref[k - 1], b = ref[k];
      if ((b[18] - a[18]) ** 2 + (b[19] - a[19]) ** 2 + (b[20] - a[20]) ** 2 > JUMP * JUMP &&
          b[21] * b[21] + b[22] * b[22] + b[23] * b[23] < STOP_V * STOP_V) out.add(k);
    }
    return out;
  }

  function creditEnds(ref, bhopCap = true) {
    const out = stageStarts(ref), n = ref.length;
    const hs = (x, y) => Math.hypot(x, y);
    const kept = (vin, vout) => vin > KEEP_MIN && vout >= KEEP_FRAC * vin;
    let k = 1;
    while (k < n) {
      if (ref[k][24] === 1) {
        let e = k;
        while (e + 1 < n && ref[e + 1][24] === 1) e++;
        if (e - k + 1 >= FLOOR_TICKS && !kept(hs(ref[k - 1][21], ref[k - 1][22]), hs(ref[e][21], ref[e][22]))) out.add(k);
        k = e + 1;
      } else k++;
    }
    if (bhopCap) {
      const cap2 = (1.2 * 250.0) ** 2;
      for (let q = 1; q < n; q++) {
        const r = ref[q];
        if ((r[2] & 2) && r[17] === 1 && r[24] === 0 && r[14] * r[14] + r[15] * r[15] + r[16] * r[16] > cap2 &&
            !kept(hs(r[14], r[15]), hs(r[21], r[22]))) out.add(q);
      }
    }
    return out;
  }

  function weights(ref, zone, o = {}) {
    const grav = o.grav == null ? 800 : o.grav, datum = o.datum || 0, t0 = o.t0 || 0;
    const veq = r => Math.sqrt(Math.max(r[21] ** 2 + r[22] ** 2 + r[23] ** 2 + 2 * grav * (r[20] - datum), 0));
    const w = new Array(ref.length).fill(0.0), ends = creditEnds(ref, o.bhopCap !== false);
    let s = 0.0;
    for (let i = Math.min(zone, ref.length - 1); i > t0; i--) {
      if (ends.has(i + 1)) s = 0.0;
      w[i] = 1000.0 * veq(ref[i]) * s;
      const v2 = ref[i][21] * ref[i][21] + ref[i][22] * ref[i][22] + ref[i][23] * ref[i][23];
      if (v2 >= STOP_V * STOP_V) s += ref[i][1] * 0.001 / v2;
    }
    return w;
  }

  // a viewer track (app.js: t in ms on the run's timer, x, y, z, speed along the ground, vz, flags & 1 = on the ground) as such records
  function ofTrack(T) {
    const out = [];
    for (let i = 0; i < T.n; i++) {
      const r = new Array(26).fill(0), p = out[i - 1];
      r[0] = i; r[1] = i ? T.t[i] - T.t[i - 1] : 0;
      r[18] = T.x[i]; r[19] = T.y[i]; r[20] = T.z[i]; r[21] = T.speed[i]; r[23] = T.vz[i]; r[24] = T.flags[i] & 1;
      if (p) { r[14] = p[21]; r[16] = p[23]; r[17] = p[24]; if (r[17] && !r[24]) r[2] = 2; }     // (leaves the ground: a jump)
      out.push(r);
    }
    return out;
  }
  // its last point at or before the time ms
  function lastBefore(T, ms) { let i = 0; while (i + 1 < T.n && T.t[i + 1] <= ms) i++; return i; }

  const api = { weights, ofTrack, lastBefore, creditEnds, stageStarts };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.OptRate = api;
})(typeof self !== 'undefined' ? self : this);

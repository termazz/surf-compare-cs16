// opt_score.js - the browser optimizer's scoring: a port of surf-tas tools/companion_opt.py's judge (gates passed, the
// miss at the first missed gate, the finish) and Problem.cost / off_limits / land_excess (one number to minimise).
// Same rules, same numbers (tests/test_opt_score_port.py runs both on the same records). Not ported yet: a gate's
// "proof" (lead_rescue's board proof) and "exitvz" (ballistic's minimum exit arc) - refused here.
//
//   OptScore.decode(bytes) -> [[26 numbers] per 108-byte record] (the record's fields in order: pf, ms, buttons,
//                         paused, fsu[3], view[3], hp, pre pos[3] (11), pre vel[3] (14), pre og (17), post pos[3] (18),
//                         post vel[3] (21), post og (24), rem (25))
//   OptScore.judge(recs, f0, gates, {fatal, datum, grav}) -> [passed, miss, fin|null]; fin = {t, v, e, frame, u, z, vz}
//   OptScore.fatalOf(lines, {modelsFatal, stageTele, stagesBefore, from}) -> the first frame of a fatal event in hlsim's
//                         result lines, or null (from: not before that frame. A run from a snapshot repeats those; a staged map's next-stage teleport is not one)
//   OptScore.stagesBefore(recs, stageTele, start) -> the stage arrivals a run passed before frame start
//   OptScore.voidDead(j, died, dead), OptScore.cost(j, score), OptScore.offLimits(fin, limits),
//   OptScore.landExcess(recs, j, f0, landMax), OptScore.withLand(c, recs, j, f0, landMax)
//   score = {goal: 'time'|'speed'|'hspeed'|'energy'|'net'|'nets'|'vz'|'vzmin'|'vznear', w, limits: {v_min: 900, ..},
//            vzTarget}
// A gate = {x, y, yaw (the direction it is passed in, deg), w, zlo, zhi, tilt?, vzmin?, contact?, stay?, board?, bx?,
// by?, br?, after?, frame?}.
(function (root) {
  'use strict';
  const REC = 108;
  const BOARD_AIR = 3, BOARD_R = 150.0, LIMIT_COST = 5e8, VZ_TIE = 1e-6;
  const LIMITS = { v_min: ['v', 1], v_max: ['v', -1], vz_min: ['vz', 1], vz_max: ['vz', -1], z_min: ['z', 1],
    z_max: ['z', -1], e_min: ['e', 1], e_max: ['e', -1], land_max: [null, -1] };
  const GOALS = ['time', 'speed', 'energy', 'net', 'vz', 'nets', 'vzmin', 'vznear', 'hspeed'];
  const RAD = Math.PI / 180.0;                       // Python's math.radians: x * (pi / 180)

  function decode(bytes) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), out = [];
    for (let o = 0; o + REC <= bytes.byteLength; o += REC) {
      const r = new Array(26);
      for (let k = 0; k < 4; k++) r[k] = dv.getInt32(o + 4 * k, true);
      for (let k = 4; k < 26; k++) {
        const isInt = k === 17 || k === 24, isRem = k === 25;
        r[k] = isRem ? dv.getFloat64(o + 100, true) : isInt ? dv.getInt32(o + 4 * k, true) : dv.getFloat32(o + 4 * k, true);
      }
      out.push(r);
    }
    return out;
  }

  function gateOf(g) {
    const a = +g.yaw * RAD;
    return [[+g.x, +g.y], [Math.cos(a), Math.sin(a)], [-Math.sin(a), Math.cos(a)], +g.w / 2, +g.zlo, +g.zhi];
  }

  function gateTilt(g) {
    const t = +(g.tilt || 0);
    if (!t) return [1.0, 0.0];
    return [Math.cos(t * RAD), Math.sin(t * RAD)];
  }

  function onRamp(r, grav) {
    return Math.abs(r[23] - (r[16] - grav * r[1] * 0.001)) > 0.05 && !r[24];
  }

  function voidDead(j, died, dead) {
    if (dead && died && j[2] !== null) return [j[0], 0.0, null];
    return j;
  }

  const hyp = (a, b) => Math.hypot(a, b);

  function judge(recs, f0, gates, opts = {}) {
    const fatal = opts.fatal == null ? null : opts.fatal, datum = opts.datum || 0.0;
    const grav = opts.grav == null ? 800.0 : opts.grav;
    const ramp = r => onRamp(r, grav);
    const last = fatal === null ? recs.length - 1 : Math.min(recs.length, fatal - f0) - 1;
    if (last < 0) return [0, 1e5, null];
    const pos = [recs[0].slice(11, 14)];
    for (let i = 0; i <= last; i++) pos.push(recs[i].slice(18, 21));
    let k = 0, passed = 0, fin = null;
    for (const g of gates) {
      if (g.proof || g.exitvz) throw new Error('gate proof / exitvz: not in the browser optimizer yet');
      const [c, n, u, hw, zlo, zhi] = gateOf(g);
      const [ct, st] = gateTilt(g);
      const zc = (zlo + zhi) / 2, hh = (zhi - zlo) / 2;
      const pd = P => { const d = (P[0] - c[0]) * n[0] + (P[1] - c[1]) * n[1]; return !st ? d : d * ct - (P[2] - zc) * st; };
      const gout = X => {
        const lat = (X[0] - c[0]) * u[0] + (X[1] - c[1]) * u[1];
        if (!st) return hyp(Math.max(0.0, Math.abs(lat) - hw), Math.max(0.0, zlo - X[2], X[2] - zhi));
        const v = ((X[0] - c[0]) * n[0] + (X[1] - c[1]) * n[1]) * st + (X[2] - zc) * ct;
        return hyp(Math.max(0.0, Math.abs(lat) - hw), Math.max(0.0, Math.abs(v) - hh));
      };
      const vzmin = g.vzmin == null ? null : g.vzmin, ncon = Math.trunc(+(g.contact || 0));
      if (g.board) {
        const bx = +g.bx, by = +g.by, br = +(g.br == null ? BOARD_R : g.br);
        const after = Math.trunc(+(g.after == null ? 3 : g.after)), stay = Math.trunc(+(g.stay || 0));
        let near = null, bi = null;
        for (let i = Math.max(k, BOARD_AIR); i <= last; i++) {
          if (!ramp(recs[i])) continue;
          let bad = false;
          for (let d = 1; d <= BOARD_AIR; d++) if (ramp(recs[i - d]) || recs[i - d][24]) { bad = true; break; }
          if (bad) continue;
          const d = hyp(recs[i][18] - bx, recs[i][19] - by);
          if (d <= br) { bi = i; break; }
          near = near === null ? d : Math.min(near, d);
        }
        if (bi === null) {
          if (near !== null) return [passed, near - br, null];
          let m = Infinity;
          for (const p of pos.slice(k)) m = Math.min(m, hyp(p[0] - bx, p[1] - by));
          return [passed, 1000.0 + m, null];
        }
        let off = 0;
        for (let t = bi + 1; t < bi + 1 + stay; t++) if (t > last || !ramp(recs[t])) off++;
        if (off) return [passed, off, null];
        const fi = bi + after;
        if (fi > last) return [passed, fi - last, null];
        passed++;
        k = fi;
        fin = [fi, 1.0, recs[fi].slice(18, 21)];
        continue;
      }
      let best = null, hit = null;
      for (let i = k; i < pos.length - 1; i++) {
        const P0 = pos[i], P1 = pos[i + 1];
        if (hyp(P1[0] - P0[0], P1[1] - P0[1]) > 300) continue;
        const d0 = pd(P0), d1 = pd(P1);
        if (d0 < 0 && 0 <= d1) {
          const s = d1 !== d0 ? -d0 / (d1 - d0) : 1.0;
          const X = [0, 1, 2].map(j => P0[j] + (P1[j] - P0[j]) * s);
          let out = gout(X);
          if (out === 0.0 && (vzmin !== null || ncon)) {
            if (vzmin !== null) {
              const v0z = i > 0 ? recs[i - 1][23] : recs[0][16];
              const vz = v0z + (recs[i][23] - v0z) * s;
              out += Math.max(0.0, +vzmin - vz) / 10.0;
            }
            if (ncon) {
              let have = 0;
              for (let t = k; t <= i; t++) if (ramp(recs[t])) have++;
              out += Math.max(0, ncon - have);
            }
          }
          if (out === 0.0 && g.stay) {
            const stay = Math.trunc(+g.stay);
            let off = 0;
            for (let t = i + 1; t < i + 1 + stay; t++) if (t > last || !ramp(recs[t])) off++;
            out += off;
          }
          if (out === 0.0) { hit = [i, s, X]; break; }
          best = best === null ? out : Math.min(best, out);
        }
      }
      if (hit === null) {
        if (best === null) {
          let m = Infinity;
          for (const p of pos.slice(k)) {
            m = Math.min(m, !st ? hyp(p[0] - c[0], p[1] - c[1]) + Math.max(0.0, zlo - p[2], p[2] - zhi) : hyp(gout(p), Math.abs(pd(p))));
          }
          best = 1000 + m;
        }
        return [passed, best, null];
      }
      passed++;
      k = hit[0];
      fin = hit;
    }
    if (fin === null) return [passed, 0.0, null];    // (no gates: companion_opt always has one, the finish)
    const [i, s, X] = fin;
    let t = 0;
    for (let q = 0; q < i; q++) t += recs[q][1];
    t += s * recs[i][1];
    const v0 = i > 0 ? recs[i - 1].slice(21, 24) : recs[0].slice(14, 17);
    const v = [0, 1, 2].map(j => v0[j] + (recs[i][21 + j] - v0[j]) * s);
    const sp = Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]);
    const e = Math.sqrt(Math.max(sp * sp + 2 * grav * (X[2] - datum), 0.0));
    return [passed, 0.0, { t, v: sp, e, frame: f0 + i, u: s, z: X[2], vz: v[2] }];
  }

  // a staged map (pack stage_teleports, companion.sim_result / stages_before): the first arrival at the NEXT stage's
  // destination, in order, is the next stage, not a death; any other teleport stays fatal. stagesBefore: the stage
  // arrivals the run passed before the sim's start (stagesBefore())
  const STAGE_TELE_R = 100.0, JUMP = 500.0;
  function fatalOf(lines, opts = {}) {
    const ev = [];
    for (const l of lines) {
      const m = /EVENT (\d+) (\d+) (\d+) (\S+) (\S+) (\S+) (.+)/.exec(l);
      if (m) ev.push({ from: +m[1], code: +m[3], pos: [+m[4], +m[5], +m[6]] });
    }
    const tele = opts.stageTele || [];
    let nxt = opts.stagesBefore || 0;
    ev.sort((a, b) => a.from - b.from);
    for (const e of ev) {
      e.fatal = e.code === 1 || e.code === 2 || e.code === 3 || (e.code === 4 && !!opts.modelsFatal);
      if (e.code === 1 && nxt < tele.length && Math.hypot(e.pos[0] - tele[nxt][0], e.pos[1] - tele[nxt][1], e.pos[2] - tele[nxt][2]) < STAGE_TELE_R) {
        e.fatal = false; nxt++;
      }
    }
    const f = ev.find(e => e.fatal && e.from >= (opts.from || 0));
    return f ? f.from : null;
  }
  function stagesBefore(recs, tele, start) {
    if (!tele || !tele.length || !start) return 0;
    let nxt = 0, n = 0;
    for (let f = 1; f < recs.length && f < start; f++) {
      const a = recs[f - 1], b = recs[f];
      if (nxt < tele.length && Math.hypot(b[18] - a[18], b[19] - a[19], b[20] - a[20]) > JUMP &&
          Math.hypot(b[18] - tele[nxt][0], b[19] - tele[nxt][1], b[20] - tele[nxt][2]) < STAGE_TELE_R) { nxt++; n++; }
    }
    return n;
  }

  const hspeed = fin => Math.sqrt(Math.max(fin.v ** 2 - fin.vz ** 2, 0.0));

  function offLimits(fin, limits) {
    let off = 0.0;
    for (const [k, lim] of Object.entries(limits || {})) {
      const [key, sgn] = LIMITS[k];
      if (key === null) continue;                    // land_max: judged on the landings (landExcess)
      off += Math.max(0.0, sgn * (lim - fin[key]));
    }
    return off;
  }

  function cost(j, score) {
    const [passed, miss, fin] = j;
    if (fin === null) return 1e9 - passed * 1e7 + miss * 10;
    const off = offLimits(fin, score.limits);
    if (off > 0) return LIMIT_COST + off * 10;
    const w = score.w || 0, tie = VZ_TIE * Math.sqrt(Math.max(fin.v ** 2 - fin.vz ** 2, 0.0));
    switch (score.goal) {
      case 'time': return fin.t;
      case 'speed': return -fin.v;
      case 'hspeed': return -hspeed(fin);
      case 'energy': return -fin.e;
      case 'vz': return -fin.vz - tie;
      case 'vzmin': return fin.vz - tie;
      case 'vznear': return Math.abs(fin.vz - score.vzTarget) - tie;
      case 'nets': return fin.t - w * fin.v;
      default: return fin.t - w * fin.e;            // net
    }
  }

  function landExcess(recs, j, f0, landMax) {
    if (landMax == null || j[2] === null) return 0.0;
    const end = j[2].frame - f0;
    let ex = 0.0;
    for (const r of recs.slice(0, end + 1)) if (r[24] && !r[17]) ex += Math.max(0.0, hyp(r[14], r[15]) - landMax);
    return ex;
  }

  function withLand(c, recs, j, f0, landMax) {
    const ex = landExcess(recs, j, f0, landMax);
    return ex <= 0 ? c : Math.max(c, LIMIT_COST) + ex * 10;
  }

  const api = { REC, GOALS, LIMITS, LIMIT_COST, decode, gateOf, gateTilt, onRamp, voidDead, judge, fatalOf, hspeed,
    offLimits, cost, landExcess, withLand, stagesBefore };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.OptScore = api;
})(typeof self !== 'undefined' ? self : this);

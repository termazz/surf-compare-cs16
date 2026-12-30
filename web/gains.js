"use strict";
/* global F_CONTACT */
// Where a run gains and loses speed, by its energy, so falling and climbing don't count (no DOM; tests/gains.test.js).
// Height and speed trade 1:1 in a fall: v² / 2 + g z only changes when the player strafes or touches something. The best
// strafe adds 30² to v² in one frame, at any speed, in both games (sv_airaccelerate 100 / 150 are far above what that
// needs), so a rate of 1 = the best possible strafe, 0 = nothing gained, below 0 = speed lost. On a ramp the face takes the
// part of the push that goes into it: sin² of its slope, so about half is the most there, and half counts as 1.
//   gainsOf(T) -> {rate: per frame, averaged over +-50 ms; hits: [{i, a, b, loss}], where at least HIT_MIN u/s went}
const GAIN_G = 800, GAIN_BEST = 450, GAIN_RAMP = 0.5;                    // u/s²; energy (v² / 2) the best strafe adds per frame; its share on a ramp
const GAIN_AVG_MS = 50, HIT_GAP_MS = 50, HIT_MIN = 10;
const DUCK_STEP = 4;                                    // u: a height step beyond the frames around it by more is a duck

function gainsOf(T) {
  if (T.gains) return T.gains;
  const n = T.n, d = new Float64Array(n), ok = new Uint8Array(n), E = new Float64Array(n), dt = new Float64Array(n);
  for (let i = 1; i < n; i++) {
    dt[i] = T.t[i] - T.t[i - 1];
    if (Math.abs(dt[i] - Math.round(dt[i])) < 0.05) dt[i] = Math.round(dt[i]);       // whole ms, stored as float32
  }
  // E[i]: the energy between frames i - 1 and i; NaN across a teleport
  const flat = (i) => Math.hypot(T.x[i] - T.x[i - 1], T.y[i] - T.y[i - 1]) / dt[i], up = (i) => (T.z[i] - T.z[i - 1]) / dt[i];
  let off = 0;                                          // how far ducking moved the player's middle, which isn't flying
  for (let i = 1; i < n; i++) {
    if (T.jump[i] || !(dt[i] > 0)) { E[i] = NaN; continue; }
    const s = dt[i] / 1000;
    let dz = T.z[i] - T.z[i - 1];
    if (i > 1 && i + 1 < n && !T.jump[i - 1] && !T.jump[i + 1] && dt[i - 1] > 0 && dt[i + 1] > 0) {
      const p = up(i - 1) * dt[i], q = up(i + 1) * dt[i], fp = flat(i - 1), fq = flat(i + 1), f = flat(i);
      const out = dz < Math.min(p, q) ? dz - Math.min(p, q) : dz > Math.max(p, q) ? dz - Math.max(p, q) : 0;
      if (Math.abs(out) > DUCK_STEP && f > 0.8 * Math.min(fp, fq)) { const m = (p + q) / 2; off += dz - m; dz = m; }
    }
    E[i] = ((T.x[i] - T.x[i - 1]) ** 2 + (T.y[i] - T.y[i - 1]) ** 2 + dz * dz) / (2 * s * s) + GAIN_G * (T.z[i] - off - dz / 2);
  }
  // a frame the demo recorded late or twice: the energy leaves for one or two frames and is back after them
  for (let i = 2; i < n - 1; i++) for (const w of [1, 2]) {
    const a = E[i - 1], b = E[i + w], d0 = Math.abs(E[i] - a);
    if (d0 > 20 * GAIN_BEST && Math.abs(b - a) < 0.1 * d0) { for (let k = 0; k < w; k++) E[i + k] = a + (b - a) * (k + 1) / (w + 1); break; }
  }
  for (let i = 1; i < n - 1; i++) {                     // d[i]: what frame i's move changed; not next to a teleport
    let tele = false;
    for (let j = Math.max(1, i - 2); j <= Math.min(n - 1, i + 3); j++) if (T.jump[j]) tele = true;
    if (tele || !isFinite(E[i]) || !isFinite(E[i + 1])) continue;
    d[i] = E[i + 1] - E[i]; ok[i] = 1;
  }
  const rate = new Float32Array(n), hits = [];
  const best = (i) => (ok[i] ? (T.flags[i] & F_CONTACT ? GAIN_RAMP : 1) : 0);
  for (let i = 0, a = 0, b = 0, sum = 0, c = 0; i < n; i++) {
    while (b < n && T.t[b] <= T.t[i] + GAIN_AVG_MS) { sum += d[b]; c += best(b); b++; }
    while (T.t[a] < T.t[i] - GAIN_AVG_MS) { sum -= d[a]; c -= best(a); a++; }
    rate[i] = c ? sum / c / GAIN_BEST : 0;
  }
  let h = null;
  for (let i = 1; i < n; i++) {
    if (!ok[i] || d[i] > -GAIN_BEST) continue;
    if (h && T.t[i] - T.t[h.b] <= HIT_GAP_MS) { h.b = i; h.e += d[i]; if (d[i] < d[h.i]) h.i = i; } else hits.push(h = { i, a: i, b: i, e: d[i] });
  }
  for (const x of hits) {                               // as speed at that height
    const s = dt[x.a] / 1000, v2 = ((T.x[x.a] - T.x[x.a - 1]) ** 2 + (T.y[x.a] - T.y[x.a - 1]) ** 2 + (T.z[x.a] - T.z[x.a - 1]) ** 2) / (s * s);
    x.loss = Math.sqrt(v2) - Math.sqrt(Math.max(0, v2 + 2 * x.e));
  }
  return (T.gains = { rate, hits: hits.filter(x => x.loss >= HIT_MIN) });
}

// the line's colour for a rate: red (losing) - light grey (even) - green (the best strafe)
const GAIN_BAD = [1, 0.18, 0.2], GAIN_EVEN = [0.86, 0.87, 0.9], GAIN_GOOD = [0.1, 0.85, 0.3];
function gainColor(rate) {
  const u = Math.max(-1, Math.min(1, rate)), to = u < 0 ? GAIN_BAD : GAIN_GOOD, w = Math.abs(u);
  return GAIN_EVEN.map((v, k) => v + (to[k] - v) * w);
}

if (typeof module !== "undefined") { globalThis.F_CONTACT = 2; module.exports = { gainsOf, gainColor }; }

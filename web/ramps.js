"use strict";
// Two runs, ramp by ramp: where one gains or loses time on the other (the stats panel's "ramps" view). The first half is
// pure (tests/ramps.test.js loads it in Node), the second half draws; it is loaded before app.js and uses its S, $, ...
// only when called.
if (typeof require !== "undefined") Object.assign(globalThis, require("./core.js"));   // Node; in the page these are globals

const RAMP_JOIN_MS = 250;       // touches closer together than this are one ramp (a bump, or a ramp in two halves)
const RAMP_MIN_MS = 50;         // less contact than this in all is a graze, not a ramp
const RAMP_WALL_NZ = 0.12;      // flatter-sided than this: a wall (the viewer's own limit for its wall colours)
const RAMP_REACH = 1000;        // a run passing further than this from the other one's line is on another route there
const RAMP_ALONG = 1500;       // ... and one matched this much elsewhere along the route is passing on another lap or lane

// is the run surfing on frame i? A steep face; or pushed by something without a face (a model, a clip brush), off the ground
function onRampAt(T, i) {
  const f = T.flags[i];
  if (!(f & F_CONTACT)) return false;
  return f & F_FACE ? steepFace(T, i) && Math.abs(T.nz[i]) >= RAMP_WALL_NZ : !(f & F_GROUND);
}
// the ramps a run surfs between its times ta and tb -> [{i0, i1}]: the first and the last frame on each
function rampsOf(T, ta, tb) {
  const out = [];
  let cur = null;
  for (let i = 0; i + 1 < T.n; i++) {
    if (T.t[i] < ta || T.t[i] > tb) continue;
    if (cur && T.jump[i]) cur.cut = true;                                  // a teleport: whatever comes next is another ramp
    if (!onRampAt(T, i)) continue;
    const dt = T.t[i + 1] - T.t[i];
    if (cur && !cur.cut && T.t[i] - T.t[cur.i1] <= RAMP_JOIN_MS) { cur.i1 = i; cur.ms += dt; }
    else out.push(cur = { i0: i, i1: i, ms: dt, cut: false });
  }
  return out.filter(r => r.ms >= RAMP_MIN_MS).map(({ i0, i1 }) => ({ i0, i1 }));
}
// a frame at or after i where the run moves without a teleport beside it, so that a gate can stand there; null = none
function gateFrame(T, i, end) {
  for (; i <= end; i++) {
    let ok = Math.hypot(...dirAt(T, i)) > 1;
    for (let k = Math.max(1, i - 1); ok && k <= Math.min(T.n - 1, i + 2); k++) if (T.jump[k]) ok = false;
    if (ok) return i;
  }
  return null;
}
// a run's speed at frame i: the middle one of five. A demo repeats a frame now and then, and the speed drops out for two
function calmSpeed(T, i) {
  const v = [];
  for (let k = Math.max(0, i - 2); k <= Math.min(T.n - 1, i + 2); k++) v.push(T.speed[k]);
  return v.sort((a, b) => a - b)[v.length >> 1];
}
// where run B passes the place of A's frame i: its state as it crosses the plane square to A's travel there, between its
// times lo and hi. Of several passes the one at the same distance along the route (B.prog: matched to A), then the nearest.
// Once B took a route of its own the matching can lose it for good (B.off: far from its match): there the nearest pass counts
function passAt(A, i, B, lo, hi) {
  const g = gateAtFrame(A, i), sd = k => (B.x[k] - g.p[0]) * g.n[0] + (B.y[k] - g.p[1]) * g.n[1] + (B.z[k] - g.p[2]) * g.n[2];
  let best = null, bs = Infinity, d0 = sd(0);
  for (let k = 1; k < B.n; k++) {
    const d1 = sd(k);
    if (d0 < 0 && d1 >= 0 && !B.jump[k]) {
      const w = d0 / (d0 - d1), L = a => a[k - 1] + w * (a[k] - a[k - 1]), t = L(B.t);
      const off = Math.hypot(L(B.x) - g.p[0], L(B.y) - g.p[1], L(B.z) - g.p[2]), along = Math.abs(L(B.prog) - A.L[i]), lost = B.off[k] > OFF_ROUTE && off <= OFF_ROUTE, score = off + (lost ? 0 : along);
      if (t > lo && t < hi && off <= RAMP_REACH && (lost || along <= RAMP_ALONG) && score < bs) { bs = score; best = { t, z: L(B.z), speed: calmSpeed(B, k), len: L(B.L) }; }
    }
    d0 = d1;
  }
  return best;
}
// run B against run A, ramp by ramp (A's ramps, numbered from 1). A stretch goes from halfway through the flight before
// its ramp to halfway through the flight after it, the first one from the timer's start and the last one to the finish;
// so the stretches' gaps add up to the gap at the finish. Where B takes another route between two ramps, their stretches
// are one. finA / finB: the official times (ms), null = no finish.
// -> {A, B: the tracks with their line lengths (L), rows: [{first, last: ramp numbers (0: a run without ramps), a, b: [from,
//     to] ms on each run's clock, gap: ms B takes longer (null without a finish), total: ms behind at its end,
//     board, leave: {a, b: {t, z, speed}} at the place where A boards / leaves (b null: B isn't near), path: u B travels
//     further, touch: does B surf at all in it}]}
function compareRamps(TA, TB, finA, finB) {
  const A = { ...TA }, B = { ...TB };                    // matched to each other here; the page's own matching stays
  lineLength(A); lineLength(B); matchRun(B, A);
  const endA = finA ?? A.t[A.n - 1], endB = finB ?? B.t[B.n - 1], ramps = rampsOf(A, 0, endA);
  const lenAt = (T, t) => { const s = atTime(T, t), k = s.i; if (!k) return T.L[0];
    const w = Math.min(1, Math.max(0, (t - T.t[k - 1]) / ((T.t[k] - T.t[k - 1]) || 1))); return T.L[k - 1] + w * (T.L[k] - T.L[k - 1]); };
  const cuts = [{ a: 0, b: 0, la: lenAt(A, 0), lb: lenAt(B, 0), ramp: 0 }];
  for (let k = 0; k + 1 < ramps.length; k++) {
    const mid = (A.t[ramps[k].i1] + A.t[ramps[k + 1].i0]) / 2;
    let i = ramps[k].i1; while (i < ramps[k + 1].i0 && A.t[i] < mid) i++;
    i = gateFrame(A, i, ramps[k + 1].i0);
    const p = i === null ? null : passAt(A, i, B, cuts[cuts.length - 1].b, endB);
    if (p) cuts.push({ a: A.t[i], b: p.t, la: A.L[i], lb: p.len, ramp: k + 1 });
  }
  cuts.push({ a: endA, b: endB, la: lenAt(A, endA), lb: lenAt(B, endB), ramp: ramps.length, open: finA === null || finB === null });
  const touches = rampsOf(B, 0, endB), rows = [];
  for (let k = 0; k + 1 < cuts.length; k++) {
    const p = cuts[k], q = cuts[k + 1], at = i => ({ a: { t: A.t[i], z: A.z[i], speed: calmSpeed(A, i) }, b: passAt(A, i, B, p.b, q.b) });
    rows.push({ first: ramps.length ? p.ramp + 1 : 0, last: q.ramp, a: [p.a, q.a], b: [p.b, q.b],
      gap: q.open ? null : (q.b - p.b) - (q.a - p.a), total: q.open ? null : q.b - q.a,
      board: ramps.length ? at(ramps[p.ramp].i0) : null, leave: ramps.length ? at(ramps[q.ramp - 1].i1) : null,
      path: q.open ? null : (q.lb - p.lb) - (q.la - p.la),
      touch: touches.some(r => B.t[r.i0] < q.b && B.t[r.i1] > p.b) });
  }
  return { A, B, rows };
}
// the rows worth a word: where B loses the most and where it gains the most (row numbers, -1 = nowhere by 5 ms)
function rampExtremes(rows) {
  let lose = -1, gain = -1;
  rows.forEach((r, k) => {
    if (r.gap === null) return;
    if (r.gap >= 5 && (lose < 0 || r.gap > rows[lose].gap)) lose = k;
    if (r.gap <= -5 && (gain < 0 || r.gap < rows[gain].gap)) gain = k;
  });
  return { lose, gain };
}

// ------------------------------------------------------------------ the view (app.js calls these)
const RV = { run: "", pick: null, key: null, cmp: null };     // the chosen second run, the picked row, the last comparison
function rampPair() {                    // [the run compared, the run it is against] or null
  const C = cmpRun(), others = selRuns().filter(r => r !== C);
  if (!C || !others.length) return null;
  return [others.find(r => String(r.demo) === RV.run) || others.find(r => r.demo === "edit")
    || others.reduce((a, b) => (a.time_ms <= b.time_ms ? a : b)), C];
}
const rampName = r => (r.last === 0 ? "whole run" : r.first === r.last ? `ramp ${r.first}` : `ramps ${r.first}–${r.last}`);
function renderRamps() {
  if (splitPrefs.view !== "ramps") return;
  const el = $("ramps"), hint = $("splitshint"), sel = $("ramprun"), pair = rampPair();
  if (!pair) {
    RV.cmp = RV.key = null; el.innerHTML = sel.innerHTML = ""; $("rampbox").classList.add("empty");
    hint.textContent = "Tick two runs in the list to compare them ramp by ramp."; return;
  }
  const [r, C] = pair, TA = S.tracks[C.demo], TB = S.tracks[r.demo];
  sel.innerHTML = selRuns().filter(x => x !== C).map(x => `<option value="${esc(x.demo)}">${esc(runLabel(x))} ${esc(x.player)}</option>`).join("");
  sel.value = String(r.demo);
  if (!RV.key || RV.key[0] !== TA || RV.key[1] !== TB || RV.key[2] !== finishMs(C) || RV.key[3] !== finishMs(r)) {
    const same = RV.key && RV.names === C.demo + "|" + r.demo;                 // the same two, one edited: the picked row stays
    RV.key = [TA, TB, finishMs(C), finishMs(r)]; RV.names = C.demo + "|" + r.demo;
    RV.cmp = compareRamps(TA, TB, finishMs(C), finishMs(r));
    const { lose, gain } = rampExtremes(RV.cmp.rows), g = k => (k < 0 ? 0 : Math.abs(RV.cmp.rows[k].gap));
    if (!same || !(RV.pick < RV.cmp.rows.length)) RV.pick = Math.max(0, g(gain) > g(lose) ? gain : lose);
  }
  const rows = RV.cmp.rows, big = Math.max(50, ...rows.map(x => Math.abs(x.gap ?? 0)));
  const n0 = v => Math.round(v).toLocaleString("en"), sg = v => (Math.round(v) > 0 ? "+" : Math.round(v) < 0 ? "−" : "±") + n0(Math.abs(v));
  const speed = p => (p && p.b ? `${n0(p.b.speed)} <span class="muted">${sg(p.b.speed - p.a.speed)}</span>` : "–");
  const you = esc(runName(r)), ref = esc(runName(C));
  let h = `<thead><tr><th>ramp</th><th colspan="2" title="time ${you} loses (+) or gains (−) on ${ref} on this ramp and in half of the flights before and after it">time gap</th>
    <th title="how far ${you} is behind (+) or ahead (−) after it">so far</th>
    <th title="${you}'s speed where ${ref} boards the ramp, and the difference (u/s)">boards at</th>
    <th title="how much higher (+) or lower (−) ${you} is where ${ref} boards the ramp">height</th>
    <th title="${you}'s speed where ${ref} leaves the ramp, and the difference (u/s)">leaves at</th>
    <th title="how much further (+) or shorter (−) ${you} travels here">path</th></tr></thead><tbody>`;
  rows.forEach((x, k) => {
    const w = x.gap === null ? 0 : Math.abs(x.gap) / big * 50;
    h += `<tr data-k="${k}" class="${k === RV.pick ? "sel" : ""}"><th><button title="show it here and in the view">${rampName(x).replace(/^ramps? /, "")}</button></th>
      <td class="bar"><i class="${x.gap > 0 ? "lose" : "gain"}" style="width:${w.toFixed(1)}%"></i></td>
      <td class="${x.gap > 0 ? "pos" : x.gap < 0 ? "neg" : "muted"}">${x.gap === null ? "no finish" : fmtD(x.gap)}</td>
      <td class="muted">${x.total === null ? "–" : fmtD(x.total)}</td>`
      + (x.last && !x.touch ? `<td colspan="3" class="muted">doesn't touch it</td>`
        : `<td>${speed(x.board)}</td><td>${x.board && x.board.b ? sg(x.board.b.z - x.board.a.z) + " u" : "–"}</td><td>${speed(x.leave)}</td>`)
      + `<td>${x.path === null ? "–" : sg(x.path) + " u"}</td></tr>`;
  });
  el.innerHTML = h + "</tbody>";
  $("rampbox").classList.remove("empty");
  const { lose, gain } = rampExtremes(rows), say = [];
  if (lose >= 0) say.push(`loses the most on <b>${rampName(rows[lose])}</b> (${fmtD(rows[lose].gap)} s)`);
  if (gain >= 0) say.push(`gains the most on <b>${rampName(rows[gain])}</b> (${fmtD(rows[gain].gap)} s)`);
  hint.innerHTML = `<b>${you}</b> ${say.join(" and ") || "is level with it everywhere"} against <b>${ref}</b>. Click a ramp to go there.`;
  for (const tr of el.querySelectorAll("tr[data-k]")) tr.onclick = () => pickRamp(Number(tr.dataset.k));
  drawRamps();
}
function pickRamp(k) {
  RV.pick = k;
  for (const tr of $("ramps").querySelectorAll("tr[data-k]")) tr.classList.toggle("sel", Number(tr.dataset.k) === k);
  const x = RV.cmp.rows[k]; seek(x.board ? x.board.a.t : x.a[0]);     // -> updateMarkers -> drawGraph -> drawRamps
}
// the picked stretch: the line from above, height and speed along it. Thick = on the ramp, a dot = the player now
function drawRamps() {
  if (splitPrefs.view !== "ramps" || !RV.cmp || S.loading) return;
  const pair = rampPair(), x = RV.cmp.rows[RV.pick]; if (!pair || !x) return;
  const { A, B } = RV.cmp, two = [[B, pair[0], x.b], [A, pair[1], x.a]].map(([T, r, [lo, hi]]) => {
    let i0 = 0; while (i0 < T.n - 1 && T.t[i0] < lo) i0++;
    let i1 = i0; while (i1 < T.n - 1 && T.t[i1 + 1] <= hi) i1++;
    return { T, color: r.color, i0, i1, now: S.t >= lo && S.t <= hi ? atTime(T, S.t) : null };
  });
  $("rampcap").textContent = rampName(x);
  // X, Y: a frame's place on the canvas; at: the same for the state atTime() gives
  const lines = (g, X, Y, at) => {
    g.lineJoin = g.lineCap = "round";
    for (const { T, color, i0, i1 } of two) for (const thick of [false, true]) {
      g.strokeStyle = color; g.lineWidth = thick ? 4 : 1.3; g.beginPath(); let pen = false;
      for (let i = i0; i <= i1; i++) {
        if (T.jump[i]) pen = false;
        if (thick && !onRampAt(T, i)) { pen = false; continue; }
        if (pen) g.lineTo(X(T, i), Y(T, i)); else g.moveTo(X(T, i), Y(T, i));
        pen = true;
      }
      g.stroke();
    }
    for (const q of two) if (q.now) { const [px, py] = at(q.now, q), color = q.color;
      g.beginPath(); g.arc(px, py, 5, 0, 7); g.fillStyle = color; g.fill(); g.strokeStyle = "#0e1116"; g.lineWidth = 1.5; g.stroke(); }
    g.lineWidth = 1; g.lineCap = "butt";
  };
  const range = get => { let lo = Infinity, hi = -Infinity; for (const { T, i0, i1 } of two) for (let i = i0; i <= i1; i++) { const v = get(T, i); if (v < lo) lo = v; if (v > hi) hi = v; } return [lo, hi]; };
  const top = canvas2d($("rTop"));
  if (top) {
    const { g, w, h } = top, [x0, x1] = range((T, i) => T.x[i]), [y0, y1] = range((T, i) => T.y[i]), P = 12;
    const k = Math.min((w - 2 * P) / Math.max(x1 - x0, 1), (h - 2 * P - 14) / Math.max(y1 - y0, 1));
    const px = v => (w - k * (x1 - x0)) / 2 + k * (v - x0), py = v => (h - 14 - k * (y1 - y0)) / 2 + k * (y1 - v);
    lines(g, (T, i) => px(T.x[i]), (T, i) => py(T.y[i]), s => [px(s.x), py(s.y)]);
    const u = [50, 100, 200, 500, 1000, 2000, 5000, 10000].find(v => v * k > 40) || 20000;       // the scale
    g.strokeStyle = "#8b949e"; g.beginPath(); g.moveTo(8, h - 7); g.lineTo(8 + u * k, h - 7); g.stroke();
    g.fillStyle = "#8b949e"; g.fillText(`${u.toLocaleString("en")} u`, 13 + u * k, h - 4);
  }
  // along the stretch: the share of its own way through it that a run has done (both start and end it at the same places)
  const [bk, ak] = two, along = (q, i) => (q.T.L[i] - q.T.L[q.i0]) / Math.max(q.T.L[q.i1] - q.T.L[q.i0], 1);
  const val = (T, key, i) => (key === "speed" ? calmSpeed(T, i) : T[key][i]);
  for (const [id, key] of [["rHeight", "z"], ["rSpeed", "speed"]]) {
    const c = canvas2d($(id)); if (!c) continue;
    const { g, w, h } = c, [lo, hi] = range((T, i) => val(T, key, i)), m = Math.max((hi - lo) * 0.08, 5), v0 = lo - m, v1 = hi + m;
    const X = s => PAD_L + s * (w - PAD_L - PAD_R), Y = v => h - 5 - (v - v0) / (v1 - v0) * (h - 10);
    for (const v of [lo, (lo + hi) / 2, hi]) { g.strokeStyle = "#2b333e"; g.beginPath(); g.moveTo(PAD_L, Y(v)); g.lineTo(w - PAD_R, Y(v)); g.stroke(); g.fillText(Math.round(v).toLocaleString("en"), 4, Y(v) + 4); }
    lines(g, (T, i) => X(along(T === ak.T ? ak : bk, i)), (T, i) => Y(val(T, key, i)), (s, q) => [X(along(q, Math.min(q.i1, Math.max(q.i0, s.i)))), Y(val(q.T, key, s.i))]);
    $(id)._inv = p => {                     // a place on the graph -> when the run compared against is there
      const u = (p - PAD_L) / (w - PAD_L - PAD_R); if (u < 0 || u > 1) return null;
      let i = ak.i0; while (i < ak.i1 && along(ak, i) < u) i++;
      return ak.T.t[i]; };
  }
}
function initRamps() {
  $("ramprun").onchange = e => { RV.run = e.target.value; renderRamps(); };
  for (const id of ["rHeight", "rSpeed"]) $(id).addEventListener("click", e => {      // as on the graphs: go to that place
    const inv = $(id)._inv, t = inv && RV.cmp ? inv(e.offsetX) : null; if (t !== null) seek(t); });
}

if (typeof module !== "undefined") module.exports = { rampsOf, compareRamps, rampExtremes };

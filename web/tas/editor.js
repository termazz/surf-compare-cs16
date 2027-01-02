"use strict";
// The TAS editor in the viewer: edit a Bunnymod XT script segment by segment, the WebAssembly sim (worker.js) plays it
// in ~0.1 s, and the result is a run on the map like the others (gates, stats, graphs, chase camera) - "TAS edit".
// Opens with "edit" in the page's link (#map=...&edit, also added to an open page's link) on a map that has a pack
// (data/<map>/tas/, built by pipeline/tas_pack.py); on the TAS editor's own site (publish.py --with-tas-editor marks
// its index.html with <html data-tas="on">) it's on without it. Uses the viewer's globals (S, refresh, seek, $, ...: app.js / core.js) and TasScript / TasTrack.
/* global S, $, lineGroup, esc, fmt, fmtD, refresh, seek, selRuns, scene, getJSON, parseTrack, atTime, isTyping, MAX_RUNS, THREE,
   TasScript, TasTrack, EditKeys, Branches, TasCloud, camera, controls, renderer, viewRay, placeGroup, writeHash, mapDir, accountMaps, OptPool, OptRun, OptScore, OptRate, OptGates, TasLines, Opening,
   energySpeed, gainsOf, gainColor, stored, keep, updateMarkers, renderKeys, setFollow, runName, behindMap */
const TasEditor = (() => {
  const B_COLOR = "#ff4fd8", OTHER_COLOR = "#ff9f1c";     // the edited run; the branch it's compared with
  const hq0 = new URLSearchParams(location.hash.slice(1));
  const E = {
    want: hq0.has("edit") || document.documentElement.dataset.tas === "on", link: null, books: {}, list: [], at: null, other: null, savedCode: "", baseName: "starter", texts: {}, map: null, pack: null, worker: null, ready: false, base: null,
    script: null, ops: [], redo: [], segs: [], sel: null, busy: false, queued: false, runId: 0, cur: null, prev: null, fps: {},
    first: 0, group: null, read: null, readGroup: null, lastFrame: -1, pool: null, opt: false, ggroup: null, gdrag: null,
    o: { size: 0, mode: null, goal: "net", secs: 60, early: true, duck: false, jump: false, w: null, run: null, res: null, ghosts: [], pc: null, gate: null, gsel: false, adding: false, limits: {}, limitsWas: null },
  };
  // the segment card's buttons: each is one of the companion's keys (edit_keys.js), and presses it
  const TYPE_KEYS = [["1", "accel + offset", "Max accel, turned a little sharper or gentler"], ["4", "max accel", "The most speed gained"],
    ["8", "smooth accel", "Max accel with a view that turns evenly, as a hand does: it looks ahead and eases into bends and changes of side"],
    ["2", "yaw speed", "One key held while the view turns at a constant rate, either way"], ["3", "alternate", "Left and right in turns: straight on"],
    ["7", "to a yaw", "Max accel towards a direction"], ["6", "max angle", "The sharpest turn"], ["5", "max decel", "Slow down"], ["0", "no strafing", "Leave the keys alone"]];
  const TOGGLE_KEYS = [["f", "duck"], ["u", "jump"], ["h", "bunny hop"], ["t", "ducktap"], ["v", "duck before collision", "Ducks by itself where that gets past an obstacle or an edge, then stands up again. In the air only"], ["k", "hold jump", "Hold +jump"]];

  // CS:S (a pack from pipeline/css_map.py): Source's autojump and duck keys, and duck before collision; the rest are CS 1.6 / Bunnymod XT tricks
  const css = () => !!E.pack && E.pack.game === "css";
  const CSS_TOGGLES = new Set(["f", "u", "v"]), CSS_NO = new Set(["h", "t", "k"]);
  const toggles = () => (css() ? TOGGLE_KEYS.filter(([k]) => CSS_TOGGLES.has(k)) : TOGGLE_KEYS);

  // ---------------------------------------------------------------- open / close with the map
  const LINK_MAX = 300000;                                // more edits than an address should hold: those are kept by Files, save
  const inLink = () => (E.opsCode || "").length < LINK_MAX;
  // a CS:S map has no runs of its own: the editor is all there is, so it opens without being asked for
  const wanted = () => E.want || S.site === "css";
  function hashPart() {
    if (!wanted()) return "";
    const L = E.link && E.link.map === S.map ? E.link : null;      // its edits aren't in yet: they stay in the address
    if (L) return "&edit" + (L.base ? "&base=" + encodeURIComponent(L.base) : "") + (L.ops ? "&ops=" + L.ops : "");
    if (E.map !== S.map) return "&edit";
    return "&edit" + (E.baseName !== "starter" ? "&base=" + encodeURIComponent(E.baseName) : "") + (E.opsCode && inLink() ? "&ops=" + E.opsCode : "");
  }
  // the address opens this map (at the start, or pasted into the open page): the edits in it wait here for the sim
  function link(map) {
    const q = new URLSearchParams(location.hash.slice(1));
    if (q.has("edit")) E.want = true;
    E.link = q.get("ops") || q.get("base") ? { map, ops: q.get("ops"), base: q.get("base") } : null;
  }
  function close() {
    typedNow();
    // another map opens: this one's branches wait for its return as they are, with what can be redone (the browser keeps the rest)
    if (E.map && E.at) { stash(); E.books[E.map] = E.list; }
    if (E.map) { note(""); $("te_state").textContent = ""; }
    if (E.worker) E.worker.terminate();
    optStop(); if (E.pool) E.pool.close(); E.pool = null; dropGhosts(); Object.assign(E.o, { res: null, gate: null, gsel: false, adding: false, limits: {}, limitsWas: null }); E.gdrag = null;
    Object.assign(E, { map: null, pack: null, worker: null, ready: false, base: null, script: null, ops: [], redo: [], segs: [],
      sel: null, selTo: null, aim: null, said: null, merge: null, savedCode: "", fps: {}, busy: false, pBusy: false, pWant: null, fBusy: null, fWant: null, queued: false, lookAt: null, cur: null, prev: null, opsCode: "", list: [], at: null, other: null, switched: false });
    rename(false); dropRuns(); dropRun("editB"); dropPreview(); dropDragGroup(); E.drag = null; E.cmp = ""; E.hudKey = ""; unread();
    if (E.group) { scene.remove(E.group); TasLines.dispose(E.group); E.group = null; }
    drawGate();
    const p = $("tased"); if (p) { p.style.display = "none"; $("app").classList.remove("editing", "tehud", "opt"); }
  }
  async function mapLoaded(name) {
    close();
    if (E.link && E.link.map !== name) E.link = null;
    if (!wanted()) return;
    let pack;
    try { pack = await getJSON(`${mapDir(name)}/tas/pack.json`); } catch (e) { return; }      // no pack: no editor here
    if (S.map !== name || S.loading) return;               // another map is on its way (S.map changes only once its list is there)
    Object.assign(E.o, { gate: OptGates.clean(stored("te_gates_" + name, [])).pop() || null, limits: OptGates.cleanLimits(stored("te_limits_" + name, {})) });
    E.map = name; E.pack = pack; E.first = pack.first !== undefined ? pack.first : pack.t0;
    EditKeys.setFrame(css() ? 0.015 : 0.007);
    $("tased").classList.toggle("css", css());
    $("te_keylist").innerHTML = EditKeys.HELP.filter(([k]) => !css() || !CSS_NO.has(k.toLowerCase())).map(([k, l]) => `<tr><td><kbd>${esc(k)}</kbd></td><td>${esc(l)}</td></tr>`).join("");
    E.scripts = (pack.scripts || [{ name: "starter", file: pack.base, label: "start script" }]).concat(files(name).map(fileScript));
    $("tased").style.display = ""; $("app").classList.add("editing"); $("app").classList.toggle("opt", E.opt);
    status(`loading the sim (${(pack.bytes / 1e6).toFixed(0)} MB of map data)…`);
    renderAll();
    startSim();
    E.o.pc = null;
    if (css()) OptLocal.probe().then((p) => { if (E.map === name) { E.o.pc = p; if (!E.o.run) renderOpt(); } });
  }

  function startSim() {
    const w = new Worker("tas/worker.js");
    E.worker = w;
    w.onmessage = (ev) => onWorker(w, ev.data);
    w.onerror = (ev) => status("the sim failed to start: " + (ev.message || "error"), true);
    w.postMessage({ type: "open", pack: new URL(`${mapDir(E.map)}/tas/`, location.href).href });
  }

  // a pack made from Surf Gateway data alone (pipeline/tas_sg.py): say what it could only guess
  function sgNote(p) {
    if (p && p.game === "css") {
      const w = p.warnings || [];
      if (!w.length) return "";
      return `the simulator leaves out ${w.length} thing${w.length > 1 ? "s" : ""} on this map: ${w.slice(0, 3).join("; ")}${w.length > 3 ? "; …" : ""}`;
    }
    const g = p && p.sg;
    if (!g) return "";
    const n = [];
    if (g.estimated && g.estimated.length) n.push(`the ${g.estimated.join(" and ")} zone${g.estimated.length > 1 ? "s are" : " is"} estimated from the runs`);
    if (g.start === "button") n.push("the timer starts at your first move (the map starts with a button)");
    if (g.teleports_unmatched) n.push(`${g.teleports_unmatched} of the WR's teleports could not be matched`);
    return n.join("; ");
  }

  async function onWorker(w, m) {
    if (w !== E.worker) return;
    if (m.type === "ready") {
      if (E.ready) { E.busy = false; status(""); resim(); return; }          // started again after it broke
      E.ready = true; E.server = m.server || [];
      E.texts = { starter: m.base }; for (const x of files(E.map)) E.texts[x.name] = x.text;
      E.baseName = "starter";
      E.base = new TasScript.Script(m.base, { first: E.first });
      E.script = E.base.copy();
      const sg = sgNote(E.pack);
      status(sg ? "Note: " + sg : "");
      $("te_state").title = `map data ${m.ms.load} ms, set-up ${m.ms.open} ms, first run ${m.ms.warm} ms`;
      E.fp = hash(E.base.text());
      await openBook(w); if (w !== E.worker) return;
      E.link = null; markBranch();
      writeHash();
      renderAll();
      renderSaves();
      resim(); syncOther();
      askRef(w);
    } else if (m.type === "result") {
      if (typeof m.id === "string" && m.id[0] === "p") onPreview(m);
      else if (typeof m.id === "string" && m.id[0] === "x") onReach(m);
      else if (typeof m.id === "string" && m.id[0] === "r") onRef(m);
      else if (typeof m.id === "string" && m.id[0] === "b") onOther(m);
      else if (typeof m.id === "string" && m.id[0] === "g") onGhost(m);
      else if (typeof m.id === "string" && m.id[0] === "s") onSteer(m);
      else onResult(m);
    } else if (m.type === "fitted") {
      onFitted(m);
    } else if (m.type === "error") {
      E.busy = false; E.pBusy = false; E.fBusy = E.fWant = null; $("te_state").textContent = "";
      if (!E.ready) { status("the sim could not load: " + m.message + ". Reload the page to try again.", true); return; }
      status("the sim broke on this script and starts again: undo the last edit if it goes on. (" + m.message + ")", true);
      const bad = E.script.text();
      w.terminate(); E.busy = true; E.broke = E.broke === bad ? null : bad;       // the same script twice: wait for another one
      if (E.broke) startSim(); else { E.busy = false; E.worker = null; }
    }
  }

  // ---------------------------------------------------------------- the sim
  function resim() {
    if (!E.ready) return;
    if (!E.worker) { E.busy = true; startSim(); return; }
    if (E.busy) { E.queued = true; return; }
    E.busy = true; E.queued = false;
    E.worker.postMessage({ type: "run", id: ++E.runId, script: E.script.text() });
    $("te_state").textContent = "simulating…";
  }
  // a played script as a line for the map, with its time
  function played(m, rec) {
    const n = rec.length / TasTrack.REC, { T0, time } = timing(rec, m.zone, m.start, m.clock);
    let total = 0; for (let i = T0; i < n; i++) total += new DataView(rec.buffer).getInt32(i * TasTrack.REC + 4, true);
    const tr = TasTrack.recordsToTrack(rec, { t0Frame: T0, timeMs: time === null ? total : time, from: E.first });
    return { rec, time, zone: m.zone, frames: n, track: parseTrack(tr.buf), cum: tr.cum, t0: tr.t0, i0: tr.i0, total, t0f: T0 };
  }
  function onResult(m) {
    E.busy = false;
    if (E.queued) { resim(); return; }                    // an older script: play the newest one first
    const rec = new Uint8Array(m.records);
    if (m.rc !== 0 || rec.length < TasTrack.REC * 10) {
      $("te_state").textContent = ""; if (E.pHold) dropPreview();
      status(E.segs.every((x) => x.locked) ? "Nothing left to play: undo (Z), or start over in the Files tab." : `the sim could not play this script (code ${m.rc}): ${m.lines.slice(-2).join(" ")}`, true);
      return;
    }
    const res = { ...played(m, rec), ms: m.ms, text: E.script.text(), nops: E.ops.length, left: m.left };
    if (E.switched) E.prev = null;                         // another branch: no edit led here from the line before
    else if (!E.cur || E.cur.text !== res.text) E.prev = E.merge && E.mergePrev !== undefined ? E.mergePrev : E.cur;
    E.switched = false;
    res.diff = E.prev ? firstDiff(E.prev.rec, rec) : null;
    if (E.cur && !S.playing) { S.t += E.cur.t0 - res.t0; if (E.read) E.read.at = S.t; }     // the timer starts at another frame now: the playhead stays where it was
    E.cur = res;
    res.fell = fellAt(m.lines, m.zone);
    if (res.fell) sayFell(res); else if ($("te_status").classList.contains("bad")) status("");
    sayBoard(res);
    const first = !$("app").classList.contains("tehud");
    installRuns();
    if (E.pHold) dropPreview();                            // (the drag's preview stayed until now)
    $("app").classList.add("tehud");
    if (first) {                                           // the view starts behind the run and stays there: only you move it
      if (!S.camGiven && (S.selDefault || !S.follow)) setFollow("chase:edit");
      setFollow("");
    }
    if (E.lookAt) { lookAtStart(E.lookAt); E.lookAt = null; }
    if (E.at && E.at.time !== res.time) { E.at.time = res.time; if (E.at.kept) writeBranches([E.at]); }
    renderTimes(); renderStart(); renderCmpPick(); renderBranches(); updateMarkers();
    if (!E.o.run) renderOpt();                             // where this run crosses the gate
    $("te_state").textContent = "";
  }

  // where the run falls: the first teleport that isn't the way on (a stage's), or the map's kill, before the finish -> {f, dies} or null
  function fellAt(lines, zone) {
    const seen = lines.map((l) => /^EVENT (\d+) \d+ ([12]) /.exec(l)).map((m, i) => m && { f: +m[1], dies: m[2] === "2", line: lines[i] }).filter((x) => x && x.f >= E.first);
    const f = OptScore.fatalOf(seen.map((x) => x.line), { stageTele: E.pack.stage_teleports || [] });
    if (f === null || (zone !== null && zone !== undefined && zone <= f)) return null;
    return { f, dies: seen.find((x) => x.f === f).dies };
  }
  function sayFell(res) {
    const { f, dies } = res.fell, t = (res.cum[Math.min(f, res.cum.length - 1)] - res.t0) / 1000;
    status(`The run ${dies ? "dies" : "falls"} at ${t.toFixed(3)} (frame ${f})${dies ? "" : ": a teleport takes it back"}. `, true);
    const b = document.createElement("button");
    b.id = "te_fell"; b.textContent = "show"; b.title = "Goes to half a second before it";
    b.onclick = () => { setFollow("chase:edit"); seek(Math.max(S.tMin, t * 1000 - 500)); setFollow(""); S.camRun = "edit"; };
    $("te_status").append(b);
  }

  // the timer's start frame (leaving the start zone) and the time to the finish zone (null: no finish)
  function timing(rec, zone, start, clock) {
    let T0 = E.pack.t0;
    if (css() && start !== null && start !== undefined) T0 = start;      // CS:S: the sim times it itself
    if (E.pack.start_zone) { const f = TasTrack.startFrame(rec, E.pack.start_zone, zone, E.pack.start_shift); if (f !== null) T0 = Math.max(E.first, f); }
    if (css() && clock !== null && clock !== undefined && !E.pack.start_zone) return { T0, time: clock * 1000 };   // as KSF's timer has it, between ticks
    return { T0, time: zone !== null && zone >= T0 ? TasTrack.runTime(rec, T0, zone) : null };
  }

  function runEntry(demo, res, label, color, note) {
    const t = res.time;
    const nm = t === null ? label + " (no finish)" : label;    // its time is then just the script's end
    return { demo, tas: true, edit: true, open: t === null, label, name: nm, player: nm, rank: 0, color, steam: "", date: "", fps: "",
      time_ms: t !== null ? t : res.total, measured_ms: t !== null ? t : res.total, stop_ms: t !== null ? t : res.total,
      t0_method: "given", note };
  }
  // CS:S maps have no server's runs here. The line to compare with is the pack's recorded run (pipeline/css_wr.py), or else
  // its whole script, played once by the sim; with a recorded run that one waits in the compare list
  async function askRecord(w) {
    const x = E.pack.record; if (!css() || !x) return;
    try {
      const r = await fetch(`${mapDir(E.map)}/tas/${x.file}`); if (!r.ok) return;
      const rec = new Uint8Array(await r.arrayBuffer()); if (w !== E.worker) return;
      addRef("editW", rec, x.t0, x.time_ms, x.player, "the record, as it was recorded in the game");
    } catch (e) { /* no line, then */ }
  }
  function addRef(demo, rec, t0Frame, time, label, about) {
    if (S.runs.some((r) => r.demo === demo)) return;
    const wr = demo === "editW", shown = wr || !E.pack.record;
    const tr = TasTrack.recordsToTrack(rec, { t0Frame, timeMs: time, from: wr ? undefined : E.first });
    S.runs.push({ ...runEntry(demo, { time }, label, shown ? TAS_COLOR : "#9fd0ff", about), edit: false, ref: true, wr });
    S.tracks[demo] = parseTrack(tr.buf); if (shown) S.sel.add(demo);
    E.hudKey = "";
    refresh(false); drawSel(); renderTimes(); renderCmpPick();
  }
  async function askRef(w) {
    await askRecord(w); if (w !== E.worker) return;
    const sc = css() && E.scripts.find((x) => x.name !== "starter"); if (!sc) return;
    try {
      if (!(sc.name in E.texts)) { const r = await fetch(`${mapDir(E.map)}/tas/${sc.file}`); if (!r.ok) return; const text = await r.text(); if (w !== E.worker) return; E.texts[sc.name] = text; }
      E.refLabel = sc.label; w.postMessage({ type: "run", id: "r", script: E.texts[sc.name] });
    } catch (e) { /* no line, then */ }
  }
  function onRef(m) {
    const rec = new Uint8Array(m.records); if (m.rc !== 0 || !rec.length) return;
    const { T0, time } = timing(rec, m.zone, m.start, m.clock);
    if (time !== null) addRef("editR", rec, T0, time, E.refLabel, "to compare with; “start from” loads it for editing");
  }
  function addLine(demo) {
    if (S.sel.size >= MAX_RUNS) {                         // room for it: the slowest selected Surf Gateway run goes
      const drop = selRuns().filter((x) => !x.edit && !x.tas).sort((x, y) => y.time_ms - x.time_ms)[0];
      if (drop) S.sel.delete(drop.demo);
    }
    S.sel.add(demo);
  }
  function dropRun(demo) {
    if (!S.runs) return;
    S.runs = S.runs.filter((r) => r.demo !== demo); delete S.tracks[demo]; S.sel.delete(demo);
  }
  function dropRuns() {
    if (!S.runs) return;
    S.runs = S.runs.filter((r) => !r.edit);
    delete S.tracks.edit; S.sel.delete("edit");
  }
  function installRuns() {
    const existed = new Set(S.runs.filter((r) => r.edit).map((r) => r.demo));
    const wasSel = new Set([...existed].filter((d) => S.sel.has(d)));
    dropRuns();
    const runs = [runEntry("edit", E.cur, "TAS edit", B_COLOR, "your edited script, played by the sim" + (E.cur.time === null ? " (no finish)" : ""))];
    S.tracks.edit = E.cur.track;
    S.runs = runs.concat(S.runs);
    if (!existed.size && S.selDefault) {                  // first lines on a map opened without runs in its link: them + WR
      const wr = wrRun();
      S.sel = new Set(wr ? [wr.demo] : []);
    }
    for (const r of runs) {                               // a new line shows; one the user switched off stays off
      if (existed.has(r.demo) && !wasSel.has(r.demo)) continue;
      addLine(r.demo);
    }
    refresh(false);
    drawSel();
  }

  // ---------------------------------------------------------------- edits, undo, redo
  // merge: a key naming the control (a number typed / stepped in one field of one segment): the next edit with the same
  // key within MERGE_MS replaces this one, so stepping a value is one undo, and "before" stays the run before the series
  const MERGE_MS = 4000;
  const FRAMES_MAX = 200000, OPS_MAX = 100000;            // what a link or a save may hold (a long evening is thousands of edits)
  function edit(op, merge) {
    typedNow();
    if (!E.script) return;
    const same = merge && E.merge && E.merge.key === merge && Date.now() - E.merge.at < MERGE_MS && E.ops.length === E.merge.n;
    let s2, desc;
    try {
      if (same) { s2 = E.base.copy(); for (const o of E.ops.slice(0, -1)) s2.apply(o); } else s2 = E.script.copy();
      desc = s2.apply(op);
      if (s2.total > FRAMES_MAX) throw new Error(`a run has at most ${FRAMES_MAX} frames`);
    } catch (e) { note("✗ " + e.message, true); return false; }
    if (s2.text() === E.script.text()) { note("no change: it is like that already"); return false; }
    if (same) E.ops[E.ops.length - 1] = op; else { E.ops.push(op); E.mergePrev = E.cur; }
    E.merge = merge ? { key: merge, at: Date.now(), n: E.ops.length } : null;
    E.script = s2; E.redo = [];
    keepAlt(op); keepEase(op);
    note(op.op === "dbc" && css() ? desc.replace(/ \(BXT.*/, " (in the air it ducks where that gets past something, not for the ramps)") : desc);
    changed(); TasCloud.edited(E.ops.length);
    return true;
  }
  // the last frames per side and turn offset set on an alternate: a new one starts with them (kept in the browser, per game)
  const altKey = () => css() ? "te_alt_css" : "te_alt";
  function lastAlt() {
    try { const a = JSON.parse(localStorage.getItem(altKey())); return { altN: Number(a.n) || 0, altOff: Number(a.off) || 0 }; } catch { return {}; }
  }
  function lastEase() {                                   // the same for how smooth a smooth accel is
    try { const v = localStorage.getItem("te_ease"); return v === null || !(Number(v) >= 0 && Number(v) <= TasScript.EASE_MAX) ? {} : { ease: Number(v) }; } catch { return {}; }
  }
  function keepEase(op) {
    if (op.op === "kind" && op.type === "smooth") try { localStorage.setItem("te_ease", String(op.ease)); } catch { /* storage is off */ }
  }
  function keepAlt(op) {
    if (!(op.op === "kind" && op.type === "alternate") && op.op !== "num") return;
    const s = E.script.editSegments().find((x) => x.f0 <= op.f && op.f <= x.f1);
    if (!s || s.type !== "alternate") return;
    try { localStorage.setItem(altKey(), JSON.stringify({ n: s.alt_n, off: s.alt_off || 0 })); } catch { /* storage is off */ }
  }
  function rebuild() {
    const s = E.base.copy();
    for (const op of E.ops) s.apply(op);
    E.script = s;
  }
  function undo() {
    typedNow();
    if (!E.ops.length) return;
    E.merge = null;
    E.redo.push(E.ops.pop()); rebuild(); note("undone"); changed();
  }
  function redo() {
    typedNow();
    if (!E.redo.length) return;
    const op = E.redo.pop();
    try { const s2 = E.script.copy(); note(s2.apply(op)); E.script = s2; E.ops.push(op); } catch (e) { note("✗ " + e.message, true); }
    changed();
  }
  // scripts opened from a file: start scripts like the map's own, kept in this browser (the last 5 per map)
  const filesKey = (map) => "te_files_" + map;
  function files(map) { try { const x = JSON.parse(localStorage.getItem(filesKey(map))); return Array.isArray(x) ? x : []; } catch { return []; } }
  const fileScript = (x) => ({ name: x.name, label: x.label, own: true });
  // a script joins the map's list and this browser's -> its name, and whether the browser had room
  function keepScript(x) {
    let kept = true;
    E.texts[x.name] = x.text;
    E.scripts = E.scripts.filter((y) => y.name !== x.name).concat(fileScript(x));
    try { localStorage.setItem(filesKey(E.map), JSON.stringify([...files(E.map).filter((y) => y.name !== x.name), x].filter((y, i, all) => i >= all.length - 5 || E.list.some((b) => b.base === y.name)))); } catch { kept = false; }
    return { name: x.name, kept };
  }
  async function openFile(file) {
    if (!E.ready || !file) return;
    const map = E.map;
    try {
      if (file.size > 5e6) throw new Error("that file is too big for a script");
      const text = TasScript.tidy(await file.text()), s = new TasScript.Script(text, { first: E.first });
      if (E.map !== map) return;
      if (s.total <= E.first) throw new Error("the script ends before the run can start");
      const odd = css() && s.items.find((it) => it.fields && Math.abs(Number(it.fields[3]) - 0.015) > 1e-6);
      if (odd) throw new Error("not a CS:S script: its frames last " + odd.fields[3] + " s, not 0.015");
      const x = { name: "file-" + hash(text), label: file.name.replace(/\.hltas$/i, ""), text }, { kept } = keepScript(x);
      renderAll(); await pickBase(x.name);
      if (E.baseName === x.name) note(`opened ${file.name}` + (kept ? "" : " (the browser has no room to keep it: don't close the page before you download it)"));
    } catch (e) { note(`✗ ${file.name}: ${e.message}`, true); }
  }
  async function pickBase(name) {
    if (name === E.baseName) return;
    typedNow();
    let kept = "";
    if (E.ops.length && E.opsCode !== E.savedCode) {        // nothing is lost: the edits go to the Files tab first
      kept = `my edits, ${new Date().toLocaleString()}`;
      if (!(await save(kept)) && !confirmSwitch("pick it again to switch")) { $("te_base").value = E.baseName; return; }
    }
    if (!(await useBase(name))) { $("te_base").value = E.baseName; return; }
    renderSaves(); changed();
    if (kept) note(`your edits are saved in the Files tab as "${kept}"`);
  }
  const edits = (n) => `${n} edit${n === 1 ? "" : "s"}`;
  function confirmSwitch(again, what = `this drops your ${edits(E.ops.length)} (save them first if you want them)`) {      // two clicks instead of a dialog: the first one warns
    if (E.armed && E.armed.again === again && Date.now() - E.armed.at < 5000) { E.armed = null; return true; }
    E.armed = { again, at: Date.now() };
    note(`${what}: ${again}`, true);
    return false;
  }
  function reset() {
    typedNow();
    if (!E.ops.length) return;
    E.redo = E.redo.concat(E.ops.reverse()); E.ops = []; rebuild(); note("back to the start script (redo brings the edits back)"); changed();
  }
  function changed() {
    if (E.o.res && E.o.res.text !== E.script.text()) { E.o.res = null; dropGhosts(); }
    else if (E.o.res && E.o.res.cands.some((c) => c.whole === undefined && !c.sc) && E.cur) playGhosts();   // it came while the script was another one
    const fit = inLink();
    E.opsCode = E.ops.length ? encodeOps(E.ops) : "";
    if (fit && !inLink()) note("too many edits for the page's address now: use save in the Files tab to keep them", true);
    if (E.at) { stash(); markBranch(); writeBranches([E.at]); }
    renderAll();
    resim();
    writeHash();
  }

  // ---------------------------------------------------------------- the link: the edits, not the script
  // ops are JSON, base64url: the start script is the map's own, so a link holds only what changed
  function encodeOps(ops) {
    const b = new TextEncoder().encode(JSON.stringify(ops));
    let s = ""; for (const c of b) s += String.fromCharCode(c);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }
  function decodeOps(code) {
    const s = atob(code.replace(/-/g, "+").replace(/_/g, "/"));
    const ops = JSON.parse(new TextDecoder().decode(Uint8Array.from(s, (c) => c.charCodeAt(0))));
    if (!Array.isArray(ops) || ops.length > OPS_MAX || ops.some((o) => !o || typeof o !== "object" || typeof o.op !== "string")) throw new Error("not a list of edits");
    return ops;
  }
  function loadOps(code) {
    let ops;
    try { ops = decodeOps(code); } catch (e) { note("✗ the link's edits could not be read: " + e.message, true); return "none could be read"; }
    return applyOps(ops);
  }
  function applyOps(ops) {                                // on the start script; -> what went wrong, or ""
    let s = E.base.copy(), k = 0, bad = "";
    try { for (; k < ops.length; k++) { s.apply(ops[k]); if (s.total > FRAMES_MAX) throw new Error("too many frames"); } }
    catch (e) {                                           // (an edit made of several may have done some of them)
      bad = `edit ${k + 1} of ${ops.length} does not apply (${e.message}): kept the first ${k}`;
      s = E.base.copy(); for (const o of ops.slice(0, k)) s.apply(o);
    }
    E.script = s; E.ops = ops.slice(0, k); E.redo = []; E.merge = null; E.opsCode = E.ops.length ? encodeOps(E.ops) : "";
    return bad;
  }

  // ---------------------------------------------------------------- the script to start from (the pack's list)
  async function baseText(name) {                         // null (and a note): it isn't there
    const sc = E.scripts.find((x) => x.name === name), texts = E.texts;
    if (!sc) { note(`✗ no start script "${name}" on this map`, true); return null; }
    if (!(name in texts)) {
      try { const r = await fetch(`${mapDir(E.map)}/tas/${sc.file}`); if (!r.ok) throw new Error("HTTP " + r.status); texts[name] = await r.text(); }
      catch (e) { note("✗ could not load it: " + e.message, true); return null; }
    }
    return texts[name];
  }
  async function useBase(name, quiet) {
    const text = await baseText(name); if (text === null) return false;
    const sc = E.scripts.find((x) => x.name === name);
    setBase(name, text);
    if (!quiet) note(`now starting from: ${sc.label}`);
    return true;
  }
  function setBase(name, text) {
    E.base = new TasScript.Script(text, { first: E.first }); E.fp = hash(E.base.text());
    E.baseName = name; E.savedCode = ""; E.merge = null; E.sel = E.selTo = null; E.script = E.base.copy(); E.ops = []; E.redo = []; E.opsCode = ""; E.prev = null; E.cur = null;
  }

  // ---------------------------------------------------------------- branches and A/B tests (branches.js)
  // E.list: this map's branches; E.at: the one being edited, whose edits live in E.ops while it is open (stash puts them back).
  // An A/B test: B is a copy of A to try a change on, and the one not being edited is on the map as a second line.
  function stash() {
    if (E.at) Object.assign(E.at, { base: E.baseName, fp: E.fp, ops: E.ops, redo: E.redo, saved: E.savedCode, from: E.base, script: E.script });
  }
  const linkId = (base, ops) => (base || ops ? hash((base || "") + "\n" + (ops || "")) : "");
  // the branch a reload opens, and the address it had
  function markBranch() { if (E.at) keep("te_at_" + E.map, { name: E.at.name, link: linkId(E.baseName !== "starter" ? E.baseName : "", inLink() ? E.opsCode : "") }); }
  async function writeBranches(put, gone) {
    for (const b of put) b.kept = true;
    const map = E.map, on = put.map((b) => [b.base, b.fp]);
    try { await Branches.write(map, put, gone); TasCloud.changed(); for (const [base, fp] of on) if (fp) TasCloud.remember(map, base, fp); }
    catch (e) { if (!E.unkept) note("✗ this browser can't keep your branches, so they are gone when you close the page: download what you need (" + (e && e.message) + ")", true); E.unkept = true; }
  }
  // a branch's start script, as it was when the branch was made on it: when the map's own is another one now, or isn't on this site,
  // the kept copy (cloud.js) joins "start from" as a script of its own
  const fpOf = (text) => (E.fps[hash(text)] = E.fps[hash(text)] || hash(new TasScript.Script(text, { first: E.first }).text()));
  async function settle(base, fp) {
    const map = E.map, there = E.scripts.some((x) => x.name === base);
    if (there) { const text = await baseText(base); if (!fp || text === null || fpOf(text) === fp) return base; }
    const c = await TasCloud.recall(map, base, fp || "").catch(() => null);
    if (!c || E.map !== map) return base;
    return keepScript({ name: "file-" + hash(c.text), label: there ? `${c.label || base} (as it was)` : c.label || base, text: c.text }).name;
  }
  async function settled(b) { const base = await settle(b.base, b.fp); if (base !== b.base) { b.base = base; b.script = null; } return baseText(base); }
  async function openBook(w) {                            // the map just opened: its branches, and the link's edits
    const map = E.map; let L = E.link, list = E.books[map], said = false;
    if (!list) { try { list = await Branches.list(map); for (const b of list) b.kept = true; } catch (e) { list = []; } }
    if (w !== E.worker) return;
    if (L) {
      const id = linkId(L.base, L.ops);
      if (L.base && !E.scripts.some((x) => x.name === L.base)) { note(`✗ the link's edits need the start script "${L.base}", which this map doesn't have: not applied`, true); L = null; said = true; }
      else try { L = { base: L.base, ops: L.ops ? decodeOps(L.ops) : null, id }; } catch (e) { note("✗ the link's edits could not be read: " + e.message, true); L = null; said = true; }
    }
    const c = Branches.choose(list, L, stored("te_at_" + map, {}));
    if (c.changed) c.at.script = null;
    E.list = c.list;
    let ok = false;
    for (const b of [c.at, ...c.list.filter((x) => x !== c.at)]) {
      const text = await settled(b); if (w !== E.worker) return;
      if (text === null) { said = true; continue; }        // its start script is gone: it stays in the list
      const cut = show(b, text); ok = true; said = said || !!cut; break;
    }
    if (!ok) { const b = Branches.make(Branches.free(E.list, "main")); E.list = E.list.concat(b); show(b, E.texts.starter); }
    if (c.changed && E.at === c.at) writeBranches([c.at]);
    if (said || !E.ops.length) return;
    const on = E.list.length > 1 ? ` (branch “${E.at.name}”)` : "";
    note(c.changed ? `${edits(E.ops.length)} from the link${on}` : `your ${edits(E.ops.length)} on this map ${E.ops.length === 1 ? "is" : "are"} still here${on}`);
  }
  // a branch becomes the edited one -> what of it couldn't be used, or "". The line on the map stays until the new one is played
  function show(b, text) {
    const { sel, selTo, cur } = E, old = E.script && cur ? E.script.text() : null;
    let cut = "";
    stash(); optStop(); dragCancel(); E.nudge = null;
    setBase(b.base, text);
    if (b.script) { E.base = b.from; E.script = b.script; E.ops = b.ops.slice(); E.opsCode = E.ops.length ? encodeOps(E.ops) : ""; }
    else cut = applyOps(b.ops);
    if (cut) {                                            // its start script changed: the whole list of edits stays in the Files tab
      const all = { map: E.map, name: `${b.name}, all its edits`, script: b.base, ops: b.ops, time: null, base: b.fp || "", saved: Date.now() };
      tx("readwrite", (st) => st.add({ ...all, cid: Branches.uid() })).then(renderSaves, () => {});
      note(`✗ branch “${b.name}”: ${cut}. All of them are saved in the Files tab`, true);
    }
    Object.assign(E, { at: b, redo: (b.redo || []).slice(), savedCode: b.saved || "", cur, sel, selTo, switched: old !== null && old !== E.script.text() });
    if (cut) { stash(); writeBranches([b]); }
    if (E.cmp === "branch:" + b.name) E.cmp = "";
    return cut;
  }
  function shown() { changed(); syncOther(); renderCmpPick(); }
  async function goTo(b) {
    if (!b || b === E.at) return false;
    typedNow();
    const map = E.map, text = await settled(b);
    if (text === null || E.map !== map || !E.list.includes(b)) { renderBranches(); return false; }
    typedNow();
    const cut = show(b, text); shown();
    if (!cut) note(`editing branch “${b.name}”`);
    return true;
  }
  // a copy of the edited branch, edited from here on
  function branchOff(name, x) {
    typedNow();
    if (!E.at) return null;
    if (E.list.length >= Branches.MAX) { note(`✗ at most ${Branches.MAX} branches on a map: delete one first`, true); return null; }
    dragCancel(); stash();
    const a = E.at, b = Branches.make(name, { ...a, id: undefined, name, made: Date.now(), vs: undefined, redo: [], ...x });
    E.list = E.list.concat(b); E.at = b; E.ops = b.ops.slice(); E.redo = []; E.merge = E.nudge = null;
    writeBranches([a, b]);
    return b;
  }
  function newBranch() {
    const from = E.at, b = branchOff(Branches.free(E.list, "branch", true));
    if (b) { shown(); note(`branch “${b.name}”: a copy of “${from.name}”, which stays as it is`); }
  }
  function startTest() {
    if (!E.at || Branches.pair(E.list, E.at)) return;
    const a = E.at, b = branchOff(Branches.free(E.list, a.name + " B"), { vs: a.name });
    if (!b) return;
    if (E.cmp.startsWith("branch:")) E.cmp = "";
    shown(); note("A/B test: make your change now. The orange line is A, the run as it was");
  }
  async function keepOne(which) {
    const map = E.map, P = Branches.pair(E.list, E.at); if (!P) return;
    typedNow();
    const { a, b } = P, text = await settled(which === "b" ? b : a);
    if (text === null || E.map !== map || !E.list.includes(b)) return;
    typedNow(); dragCancel(); stash();
    let more = null;
    if (which === "b") for (const k of ["base", "fp", "ops", "redo", "saved", "from", "script", "time"]) a[k] = b[k];
    else { more = Branches.beyond(a, b); if (more && more.length) a.redo = more.reverse(); }
    E.list = E.list.filter((x) => x !== b); E.at = null;
    show(a, text); writeBranches([a], [b.name]); shown();
    note(which === "b" ? `kept B: it is “${a.name}” now` : `kept A, the run as it was${more && more.length ? " (Y brings B's edits back)" : ""}`);
  }
  async function deleteBranch() {
    const gone = E.at; if (!gone || E.list.length < 2) return;
    typedNow();
    if (!confirmSwitch("press delete again", `this deletes the branch “${gone.name}” and its ${edits(E.ops.length)}`)) return;
    const map = E.map, P = Branches.pair(E.list, gone), k = E.list.indexOf(gone);
    for (const b of [P && P.other, ...E.list.slice(0, k).reverse(), ...E.list.slice(k + 1)]) {
      const text = b && await settled(b); if (E.map !== map || E.at !== gone) return;
      if (!b || text === null) continue;
      const freed = E.list.filter((x) => x.vs === gone.name); for (const x of freed) x.vs = undefined;
      E.list = E.list.filter((x) => x !== gone); E.at = null;
      show(b, text); writeBranches(freed, [gone.name]); shown();
      note(`deleted “${gone.name}”, now editing “${b.name}”`);
      return;
    }
  }
  // the name as a field in place of the list, while it's being typed
  function rename(on) {
    const i = $("te_brname"); if (!i) return;
    E.naming = !!on && !!E.at; i.style.display = E.naming ? "" : "none"; $("te_branch").style.display = E.naming ? "none" : "";
    if (E.naming) { i.value = E.at.name; i.focus(); i.select(); }
  }
  function renamed() {
    if (!E.naming) return;
    const b = E.at, was = b.name, name = $("te_brname").value.trim().slice(0, Branches.NAME);
    rename(false);
    if (!name || name === was) return;
    if (Branches.find(E.list, name)) { note(`✗ there is a branch “${name}” already`, true); return; }
    const tests = E.list.filter((x) => x.vs === was); for (const x of tests) x.vs = name;
    stash(); b.name = name; markBranch(); writeBranches([b, ...tests], [was]); renderBranches(); syncOther();
  }
  // another tab changed this map's branches: the ones not open here are read again
  async function branchesElsewhere(map) {
    delete E.books[map];
    if (map !== E.map || !E.at) return;
    const list = await Branches.list(map).catch(() => null);
    if (!list || E.map !== map || !E.at) return;
    for (const b of list) b.kept = true;
    const k = list.findIndex((b) => b.name === E.at.name); if (k < 0) list.push(E.at); else list[k] = E.at;
    E.list = list; renderBranches(); renderCmpPick(); syncOther();
  }

  // the branch on the map as a second line: a test's other half, or the one picked under "compare"
  function otherBranch() {
    const P = Branches.pair(E.list, E.at); if (P) return P.other;
    const b = E.cmp && E.cmp.startsWith("branch:") ? Branches.find(E.list, E.cmp.slice(7)) : null;
    return b === E.at ? null : b;
  }
  function otherLabel(b) { const P = Branches.pair(E.list, E.at); return P ? `${b === P.a ? "A" : "B"}: ${b.name}` : b.name; }
  async function syncOther() {
    const b = otherBranch(), O = E.other;
    if (!b) { if (O) { E.other = null; dropRun("editB"); E.hudKey = ""; refresh(false); drawSel(); renderBranches(); } return; }
    if (O && O.ops === b.ops && O.n === b.ops.length && O.base === b.base) {
      if (O.label !== otherLabel(b)) { O.label = otherLabel(b); O.of = b; if (O.track) installOther(); }
      return;
    }
    const N = E.other = { of: b, ops: b.ops, n: b.ops.length, base: b.base, label: otherLabel(b), id: "b" + (++E.runId) };
    renderBranches();
    try {
      if (!b.script) {
        const text = await settled(b); if (E.other !== N || text === null) return; N.base = b.base;
        const s = new TasScript.Script(text, { first: E.first }), from = s.copy(); for (const op of b.ops) s.apply(op);
        b.from = from; b.script = s;
      }
      if (E.worker) E.worker.postMessage({ type: "run", id: N.id, script: b.script.text() });
    } catch (e) { note(`✗ branch “${b.name}” can't be shown: ${e.message}`, true); }
  }
  function onOther(m) {
    const O = E.other, rec = new Uint8Array(m.records); if (!O || O.id !== m.id || m.rc !== 0 || rec.length < TasTrack.REC * 10) return;
    Object.assign(O, played(m, rec)); O.of.time = O.time;
    installOther();
  }
  function installOther() {
    const O = E.other, had = S.runs.some((r) => r.demo === "editB"), on = S.sel.has("editB");
    S.runs = S.runs.filter((r) => r.demo !== "editB");
    S.runs.push({ ...runEntry("editB", O, O.label, OTHER_COLOR, "another branch of your run"), edit: false, branch: true });
    S.tracks.editB = O.track; if (!had && !on) addLine("editB");
    E.hudKey = ""; refresh(false); drawSel(); renderBranches();
  }
  function renderBranches() {
    const on = !!E.at, P = Branches.pair(E.list, E.at), put = (el, html) => { if (el.said !== html) { el.said = html; el.innerHTML = html; } };
    const mine = current() ? E.cur.time : undefined, other = E.other && E.other.track ? E.other.time : undefined;
    put($("te_branch"), E.list.map((b) => { const t = b === E.at ? mine : b.time; return `<option value="${esc(b.name)}">${esc(b.name)}${t ? " · " + time(t) : ""}</option>`; }).join(""));
    if (on) $("te_branch").value = E.at.name;
    for (const id of ["te_branch", "te_brnew", "te_brren", "te_abgo"]) $(id).disabled = !on;
    $("te_brdel").disabled = E.list.length < 2;
    $("te_abrow").style.display = P ? "none" : ""; $("te_ab").style.display = P ? "" : "none";
    if (!P) return;
    const ts = [P.a, P.b].map((b) => (b === E.at ? mine : other));
    ["a", "b"].forEach((k, i) => {
      const me = P[k] === E.at;
      put($("te_ab" + k), `<span class="sw" style="background:${me ? B_COLOR : OTHER_COLOR}"></span> ${k.toUpperCase()}`);
      $("te_ab" + k).classList.toggle("on", me); $("te_ab" + k).title = me ? "The one you are changing" : "Change this one instead";
      put($("te_ab" + k + "t"), ts[i] === undefined ? "…" : ts[i] === null ? `<span class="muted">no finish</span>` : time(ts[i]) + (i && ts[0] ? " " + gap(ts[1] - ts[0]) : ""));
    });
    put($("te_abhint"), `You are changing ${P.a === E.at ? "A" : "B"}. ${P.a === E.at ? "B" : "A"} is the orange line, and the table at the top compares the two at the player.`);
  }


  // the first frame whose position differs between two runs' records (the change starts acting there), or null
  function firstDiff(a, b) {
    const n = Math.min(a.length, b.length) / TasTrack.REC, da = new DataView(a.buffer, a.byteOffset), db = new DataView(b.buffer, b.byteOffset);
    for (let i = 0; i < n; i++) for (let k = 18; k < 21; k++) if (da.getFloat32(i * TasTrack.REC + 4 * k, true) !== db.getFloat32(i * TasTrack.REC + 4 * k, true)) return i;
    return a.length === b.length ? null : n;
  }
  function clicked(demo, ev) {
    if (demo !== "edit" || !E.cur) return;
    unread();
    const f = frameNow();
    if (E.o.adding) { putGate(f); return; }
    if (ev && (ev.shiftKey || ev.ctrlKey || ev.metaKey)) extendTo(f); else select(f);
  }
  function step(d) {                                      // the previous / next editable segment
    const segs = E.segs.filter((s) => !s.locked);
    if (!segs.length) return;
    const i = E.sel === null ? (d > 0 ? -1 : segs.length) : segs.findIndex((s) => s.f0 <= E.sel && E.sel <= s.f1);
    const s = segs[Math.max(0, Math.min(segs.length - 1, i + d))];
    select(s.f0, true);
  }
  // the TAS companion's keys (edit_keys.js): types 1-7 / 0, sides Q E L R C, toggles F T U H V K, B split, J join with
  // the next, Del / Shift+Del, , . bend 0.1° (Shift 1°), Z / Y undo / redo; and [ ] + - here
  function key(e) {
    if (!E.script || isTyping(e.target) || e.ctrlKey || e.metaKey || e.altKey) return false;
    const s = E.sel !== null ? segOf(E.sel) : null;
    typedNow(); playhead();
    const k = e.key;
    if (k === "z" || k === "Z" || k === "y" || k === "Y") { if (!e.repeat && !e.shiftKey) (k.toLowerCase() === "z" ? undo : redo)(); return !e.shiftKey; }
    if (k === "[" || (e.shiftKey && k === "ArrowLeft")) { step(-1); return true; }
    if (e.shiftKey && k === "ArrowRight") { step(1); return true; }
    if (k === "n" || k === "N") { if (!e.repeat) splitAtBoard(); return true; }
    if (k === "]") { step(1); return true; }
    if (!s) return false;                                 // no segment selected: the keys fly the camera / follow as before
    const r = range(), many = !!r && r.k > 1;
    if (many && k !== "Delete" && k.toLowerCase() !== "j" && ("+=-_,.<>".includes(k) || EditKeys.KEYS[k.toLowerCase()])) {
      if (!e.repeat) note(`${r.k} segments are picked: J joins them, Del deletes them. The other keys work on one (Esc)`, true);
      return true;
    }
    if (k === "+" || k === "=") { edit({ op: "count", f: s.f0, n: s.n + 1 }, "n" + s.f0); return true; }
    if (k === "-" || k === "_") { edit({ op: "count", f: s.f0, n: s.n - 1 }, "n" + s.f0); return true; }
    if (k === "," || k === "<" || k === "." || k === ">") { nudge(k === "," || k === "<" ? "left" : "right", e.shiftKey); return true; }
    if (e.repeat) return !!EditKeys.KEYS[k.toLowerCase()] || k === "Delete";   // a held key: one edit
    const kk = k === "Delete" && e.shiftKey ? "after" : k;
    if (many && (kk === "j" || kk === "J" || kk === "Delete")) {
      if (kk === "Delete") { const op = rangeDeleteOp(r); if (op.refused) note(op.refused, true); else if (edit(op)) { E.selTo = null; select(r.f0); } }
      else if (edit(rangeJoinOp(r))) { E.selTo = null; select(r.f0); }
      return true;
    }
    if (!EditKeys.KEYS[kk.toLowerCase()]) return false;
    if (css() && CSS_NO.has(kk.toLowerCase())) { note("that key is a CS 1.6 trick: CS:S has only duck (F), jump (U) and duck before collision (V)", true); return true; }
    if (s.locked) { note("before the timer's start: locked", true); return true; }
    const op = EditKeys.keyOp(kk, s, { frame: E.lastFrame, heading: heading(s.f0), turn: turnOf(s), ...lastAlt(), ...lastEase() });
    if (!op) {
      if (kk.toLowerCase() === "b") note("put the playhead inside the selected segment to split it there", true);
      return true;
    }
    if (edit(op) && op.op === "split") select(op.f);
    return true;
  }
  // , / . : a bend of 0.1° (Shift 1°) on the selected segment; presses within 2 s are one edit (one undo)
  function nudge(dir, big) {
    const s = E.sel !== null ? segOf(E.sel) : null;
    if (!s || s.locked) return;
    const P = EditKeys.nudgePlan(E.nudge, s, E.ops, dir, big, Date.now());
    if (!P.op) { note(P.same ? "bend back to 0°" : (s.kind === "bulk" && s.side !== "yaw" ? "no yaw to bend: BXT picks it for this type" : "nothing to bend"), !P.same); if (P.same) undo(); E.nudge = null; return; }
    if (!P.same) E.merge = null;                          // a new series: its first press is a new edit, the rest merge into it
    const ok = edit(P.op, "nudge" + s.f0);
    if (!ok) return;
    E.nudge = { f0: s.f0, t: Date.now(), idx: E.ops.length - 1, op: P.op, base: P.base, total: P.total };
    note(`bend ${P.total > 0 ? "+" : ""}${P.total}° (${P.total > 0 ? "left" : "right"}) · , / . = 0.1°, Shift 1° · one edit while you keep going`);
  }

  // the run as it is now, frame by frame (the sim's records): position, velocity, direction of travel
  function recAt(f, rec = E.cur && E.cur.rec) {
    if (!rec || f < 0 || (f + 1) * TasTrack.REC > rec.length) return null;
    const dv = new DataView(rec.buffer, rec.byteOffset), o = f * TasTrack.REC;
    const g = (k) => dv.getFloat32(o + 4 * k, true);
    return { x: g(18), y: g(19), z: g(20), vx: g(21), vy: g(22), vz: g(23) };
  }
  function heading(f) { const r = recAt(f); return r && Math.hypot(r.vx, r.vy) > 1 ? Math.atan2(r.vy, r.vx) * 180 / Math.PI : 0; }
  function turnOf(s) {                                    // how far the run turns over the segment (deg, + = left)
    let t = 0, prev = null;
    for (let f = s.f0; f <= s.f1 + 1; f++) { const h = heading(f); if (prev !== null) t += ((h - prev + 540) % 360) - 180; prev = h; }
    return t;
  }

  // ---------------------------------------------------------------- frames <-> playback time
  const frameTime = (f) => (E.cur && f >= 0 && f < E.cur.cum.length ? E.cur.cum[f] - E.cur.t0 : null);
  function frameAt(t) {                                   // the edited run's frame at playback time t
    if (!E.cur) return -1;
    const c = E.cur.cum, want = t + E.cur.t0;
    let lo = 0, hi = Math.min(c.length - 2, E.cur.frames - 1);
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (c[mid] <= want) lo = mid; else hi = mid - 1; }
    return lo;
  }
  function frameNow() { const T = S.tracks.edit; return frameAt(T ? Math.min(S.t, T.t[T.n - 1]) : S.t); }    // past the run's end: its last
  const segOf = (f) => E.segs.find((s) => s.f0 <= f && f <= s.f1) || null;
  // a range: Shift / Ctrl + click a second segment (in the list or on the line) = every segment between the two
  function range() {
    const a = E.sel !== null ? segOf(E.sel) : null;
    if (!a) return null;
    const b = E.selTo !== null && E.selTo !== undefined ? segOf(E.selTo) : null;
    if (!b || b === a) return { f0: a.f0, f1: a.f1, k: 1, segs: [a] };
    const lo = Math.min(a.f0, b.f0), hi = Math.max(a.f1, b.f1), segs = E.segs.filter((x) => x.f0 >= lo && x.f1 <= hi);
    return { f0: lo, f1: hi, k: segs.length, segs };
  }
  function rangeJoinOp(r) { return { op: "join_range", f0: r.f0, f1: r.f1 }; }
  function rangeDeleteOp(r) {                             // deletes last to first: one edit, one undo
    const lk = r.segs.find((x) => x.locked);
    if (lk) return { refused: `not deleted: segment ${lk.f0}–${lk.f1} in the range is locked` };
    return { op: "multi", label: `deleted ${r.k} segments (frames ${r.f0}–${r.f1})`, ops: r.segs.slice().sort((a, b) => b.f0 - a.f0).map((x) => ({ op: "delete", f: x.f0 })) };
  }
  function extendTo(f) {                                  // Shift / Ctrl + click: the range's other end
    if (E.sel === null) { select(f); return; }
    typedNow();
    const end = partEnd(); E.selTo = f; E.o.gsel = false;
    if (end !== partEnd()) limitsGone("the part ends elsewhere now");
    renderAll();
    const r = range();
    note(r.k > 1 ? `range ${r.f0}–${r.f1}: ${r.k} segments · J joins them, Del deletes them, Esc or a plain click = one segment` : "");
  }

  // ---------------------------------------------------------------- the lines on the map (lines.js: the companion's look)
  // the point where frame f of the edited run begins (a segment f0..f1 runs from at(f0) to at(f1 + 1)), or null
  function at(f) { const T = E.cur.track, k = f - E.cur.i0; return k >= 0 && k < T.n ? [T.x[k], T.y[k], T.z[k]] : null; }
  // CS:S ticks are longer (15 ms): one of them on a ramp is a touch, and one in the air between two is a gap
  const ridesOf = (rec) => (css() ? TasLines.rideFlags(rec, 1, 1, 0) : TasLines.rideFlags(rec));
  const rides = (res) => res.ride || (res.ride = ridesOf(res.rec));
  const lineOf = (res, pointAt, f0, f1, color) => TasLines.cutLine(pointAt, f0, f1, rides(res), (f) => TasLines.touchPoint(res.rec, f), color);
  // coloured by the speed gained and lost (../gains.js), when switched on
  let gains = stored("te_speedcolors", false) === true;
  const gainHex = (rate) => new THREE.Color().setRGB(...gainColor(rate), THREE.SRGBColorSpace).getHex();
  function hitMarks(T, to) {                              // the speed each hit cost, where it was lost
    const g = new THREE.Group();
    const hits = gainsOf(T).hits.filter((h) => T.t[h.i] >= 0 && T.t[h.i] <= to).sort((a, b) => b.loss - a.loss);
    for (const h of hits.slice(0, 25)) TasLines.mark(g, [T.x[h.i], T.y[h.i], T.z[h.i]], 0xff5a5f, 0.014, `−${Math.round(h.loss)}`, 1);
    return g;
  }
  function fellMark(g, res) {                             // where the run falls: the last point before the teleport
    const p = at(res.fell.f);
    if (p) TasLines.mark(g, p, 0xff5a5f, 0.018, res.fell.dies ? "dies here" : "falls here", -1);
  }
  // called by the viewer for the edited run: a tube, thick and white on ramps; the viewer's thin line stays
  // as a faint one through walls (and is what a click hits)
  function drawRun(r, line, xray) {
    const mine = r.demo === "edit", res = mine ? E.cur : r.branch ? E.other : null; if (!res || !res.track) return;
    const T = res.track, rate = mine && gains ? gainsOf(T).rate : null;
    const { pts, on, cols } = lineOf(res, (f) => { const k = f - res.i0; return [T.x[k], T.y[k], T.z[k]]; }, res.i0, res.i0 + T.n - 1,
      rate && ((f) => gainHex(rate[f - res.i0])));
    // another branch: a little thinner and in one color, so it's inside yours where the two are the same
    const m = !mine ? TasLines.trailTube(pts, TasLines.RUN_R.map((x) => x * 0.75), new THREE.Color(r.color).getHex(), on, { px: TasLines.RUN_PX }) : TasLines.trailTube(pts, TasLines.RUN_R, new THREE.Color(r.color).getHex(), on,
      Object.assign({ px: TasLines.RUN_PX }, rate ? { colors: cols } : { rideColor: TasLines.RIDE }));
    if (!m) return;
    m.material.depthTest = !xray; m.renderOrder = 4; m.userData.tube = r.demo;
    line.parent.add(m);
    Object.assign(line.material, { transparent: true, opacity: 0.45, depthTest: false });
  }
  // the picked segment (or range) with its start and end, and a bead where every segment starts
  function drawSel() {
    if (E.group) { scene.remove(E.group); TasLines.dispose(E.group); E.group = null; }
    if (!E.cur || !E.script || !S.sel.has("edit")) return;
    E.group = new THREE.Group();
    E.group.add(TasLines.ticks(at, E.segs));
    if (gains) E.group.add(hitMarks(E.cur.track, E.cur.time === null ? E.cur.total : E.cur.time));
    if (E.cur.fell) fellMark(E.group, E.cur);
    E.startMark = null; if (css()) { E.startMark = new THREE.Group(); startMark(E.startMark, startRec()); E.group.add(E.startMark); }
    if (aimed()) TasLines.mark(E.group, E.aim.p, 0xffb347, 0.018, "board this ramp", 1);
    const going = E.o.run && E.o.run.mode === "board" && !aimed() && E.o.prog && E.o.prog.aim;
    if (going) TasLines.mark(E.group, going, 0xffb347, 0.018, "going for this ramp", 1);
    else if (E.landed && E.landed.p && E.landed.text === E.script.text() && !aimed()) TasLines.mark(E.group, E.landed.p, 0xffb347, 0.018, E.landed.label, 1);
    const rg = optOn() ? optPart() : range();          // with the optimizer open: what it would change
    if (rg) {
      const to = rg.to === undefined ? rg.f1 : rg.to;
      E.selGroup = TasLines.selection(lineOf(E.cur, at, rg.f0, to + 1,
        gains ? (f) => gainHex(gainsOf(E.cur.track).rate[f - E.cur.i0]) : null), rg.f0, to);
      E.group.add(E.selGroup);
    } else E.selGroup = null;
    scene.add(E.group);
    drawGate(); fade();
  }
  // while a drag's preview shows, the old line fades and the old highlight goes, so only the new one stands out
  function stale(on) {
    if (E.selGroup) E.selGroup.visible = !on;
    if (E.startMark) E.startMark.visible = !(on && E.drag && E.drag.kind === "start");
    fade(on);
  }
  function fade(old) {                                    // with the optimizer open the rest of the line steps back behind the part it would change
    const o = old ? 0.2 : optOn() && E.selGroup ? 0.3 : 1;
    lineGroup.traverse((x) => { if (x.userData.tube === "edit") Object.assign(x.material, { transparent: o < 1, opacity: o }); });
  }

  // ---------------------------------------------------------------- dragging the selected segment in 3D
  // Left-drag on the selected (white) segment = slide its end by as many frames as the pointer moves along the path the
  // segment would take if it went on (the sim plays it when the drag starts, so the run's last segment grows too; a yellow
  // ball marks the new end). Where that path runs away from the camera, a few pixels would be many frames: the pointer's
  // travel counts instead, 2 px a frame (Shift 10).
  // Right-drag = bend: two arrows show the run's left (cyan) and right (orange) as seen from here; drag towards one.
  // While dragging the sim plays the change (a yellow line, thick and white on ramps, marked where it lands on one); release = one edit, Esc = cancel.
  const DRAG_HIT_PX = 14, END_HIT_PX = 22, REACH_S = 5, FAR_PX = 0.7;
  function toScreen(x, y, z) {
    const v = new THREE.Vector3(x, y, z).project(camera);
    if (v.z > 1 || v.z < -1) return null;
    const rc = renderer.domElement.getBoundingClientRect();
    return [rc.left + (v.x + 1) / 2 * rc.width, rc.top + (1 - v.y) / 2 * rc.height];
  }
  function segScreenDist(s, px, py) {                     // the pointer's distance to the segment as drawn (px) + the nearest frame
    let best = Infinity, bf = null, prev = null;
    for (let f = s.f0; f <= s.f1 + 1; f++) {
      const r = recAt(f); if (!r) break;
      const p = toScreen(r.x, r.y, r.z);
      if (p && prev) {
        const dx = p[0] - prev[0], dy = p[1] - prev[1], L = dx * dx + dy * dy;
        const t = L ? Math.max(0, Math.min(1, ((px - prev[0]) * dx + (py - prev[1]) * dy) / L)) : 0;
        const d = Math.hypot(prev[0] + t * dx - px, prev[1] + t * dy - py);
        if (d < best) { best = d; bf = t < 0.5 ? f - 1 : f; }
      }
      prev = p;
    }
    return [best, bf];
  }
  // a click on a line: {demo, i: the track's point nearest to the pointer on the screen}, or null. The edited line is taken from
  // further away; another one only where the pointer is on it and clearly off the edited one
  const CLICK_PX = 20, OTHER_PX = 12, ON_PX = 5, CLEAR_PX = 14;
  function pick(px, py) {
    const own = nearest("edit", px, py, CLICK_PX);
    if (own && own.d <= CLEAR_PX) return own;
    const others = selRuns().filter((r) => r.demo !== "edit").map((r) => nearest(r.demo, px, py, own ? ON_PX : OTHER_PX)).filter(Boolean);
    return others.sort((a, b) => a.d - b.d)[0] || own;
  }
  function nearest(demo, px, py, within) {                // the run's point there that the map doesn't hide: {demo, i, d: px}
    const T = S.tracks[demo]; if (!T) return null;
    const near = [];
    for (let i = 0, a = null; i < T.n; i++) {
      const b = toScreen(T.x[i], T.y[i], T.z[i]), d = b ? Math.hypot(b[0] - px, b[1] - py) : Infinity;
      if (d <= within) near.push([d, i]);
      // close to the camera the points are far apart: the pointer can be on the line and near none of them
      const dx = a && b ? b[0] - a[0] : 0, dy = a && b ? b[1] - a[1] : 0, L = dx * dx + dy * dy;
      if (L >= within ** 2 && L <= 1e7) {
        const t = Math.max(0, Math.min(1, ((px - a[0]) * dx + (py - a[1]) * dy) / L)), e = Math.hypot(a[0] + t * dx - px, a[1] + t * dy - py);
        if (e <= within) near.push([e, t < 0.5 ? i - 1 : i]);
      }
      a = b;
    }
    near.sort((a, b) => a[0] - b[0]);
    const step = Math.max(1, Math.floor(near.length / 12));
    for (let k = 0; k < near.length; k += step) {
      const [d, i] = near[k], p = new THREE.Vector3(T.x[i], T.y[i], T.z[i]);
      if (!behindMap(p, camera.position.distanceTo(p))) return { demo, i, d };
    }
    return null;
  }
  function dragGroup() {
    dropDragGroup();
    E.dgroup = new THREE.Group(); scene.add(E.dgroup); return E.dgroup;
  }
  function dropDragGroup() { if (E.dgroup) { scene.remove(E.dgroup); TasLines.dispose(E.dgroup); E.dgroup = null; } }
  function camScale(r) { return Math.max(8, camera.position.distanceTo(new THREE.Vector3(r.x, r.y, r.z)) / 60); }
  // the bend's screen direction for "left": the world's left of the run at the segment's middle, as it shows from here;
  // looking along that axis (it shrinks to a dot) the drag goes up for left when left points away from the camera
  function leftOnScreen(s) {
    const fm = Math.round((s.f0 + s.f1) / 2), r = recAt(fm); if (!r) return { left: [0, -1], r: null };
    const h = Math.hypot(r.vx, r.vy) || 1, L = [-r.vy / h, r.vx / h], k = camScale(r) * 6;
    const a = toScreen(r.x, r.y, r.z), b = toScreen(r.x + L[0] * k, r.y + L[1] * k, r.z);
    let left = a && b ? [b[0] - a[0], b[1] - a[1]] : [0, 0];
    if (Math.hypot(left[0], left[1]) < 12) {
      const fw = new THREE.Vector3(); camera.getWorldDirection(fw);
      left = fw.x * L[0] + fw.y * L[1] > 0 ? [0, -1] : [0, 1];
    }
    return { left, r, L, k };
  }
  function drawBendGizmo(s, G) {
    const g = dragGroup();
    if (!G.r) return;
    const o = new THREE.Vector3(G.r.x, G.r.y, G.r.z + 4), len = G.k;
    for (const [sg, color] of [[1, 0x35d0ff], [-1, 0xff9a3c]]) {
      const a = new THREE.ArrowHelper(new THREE.Vector3(sg * G.L[0], sg * G.L[1], 0), o, len, color, len * 0.3, len * 0.18);
      a.traverse((m) => { if (m.material) { m.material.depthTest = false; m.material.transparent = true; } m.renderOrder = 7; });
      g.add(a);
    }
  }
  function dragStart(e) {
    if (E.drag) { dragCancel(); return; }                 // a second finger: that's the camera's
    if (!E.cur || !E.script || (e.button !== 0 && e.button !== 2)) return;
    if (aiming() || E.o.adding) return;                   // the click picks a ramp (aimAt), or the place of a gate (clicked)
    if (startDrag(e)) return;
    const s = E.sel !== null ? segOf(E.sel) : null;
    if (!s || s.locked || !S.sel.has("edit")) return;
    let [d, bf] = segScreenDist(s, e.clientX, e.clientY);
    const er = e.button === 0 ? recAt(s.f1) : null, ep = er && toScreen(er.x, er.y, er.z);
    if (ep && Math.hypot(ep[0] - e.clientX, ep[1] - e.clientY) <= END_HIT_PX) { d = 0; bf = s.f1; }      // the end itself: easy to take
    if (!(d <= DRAG_HIT_PX)) return;
    e.stopPropagation(); e.preventDefault();
    try { renderer.domElement.setPointerCapture(e.pointerId); } catch (err) { /* */ }
    const D = { id: e.pointerId, kind: e.button === 0 ? "extend" : "bend", seg: s, x0: e.clientX, y0: e.clientY, moved: false, op: null, frame: bf, target: s.f1, seen: [e.clientX, e.clientY] };
    if (D.kind === "bend") { D.G = leftOnScreen(s); }
    E.drag = D;
    if (D.kind === "extend") reach(D);
    note(D.kind === "extend" ? `frames ${s.f0}–${s.f1}: drag along the line to make it longer or shorter · Esc cancels`
      : "bend: drag towards the cyan arrow to turn left, the orange one to turn right (Shift fine, Ctrl finer) · Esc cancels");
  }
  // the segment's own path, REACH_S longer than it is now: every end the drag can pick lies on it
  function reach(D) {
    const n = Math.min(20000, D.target - D.seg.f0 + 1 + Math.round(REACH_S / (css() ? 0.015 : 0.007)));
    if (D.asked >= n) return;
    D.asked = n;
    try { const c = E.script.copy(); c.apply({ op: "count", f: D.seg.f0, n: Math.max(n, D.seg.n) }); D.rid = "x" + (++E.runId); E.worker.postMessage({ type: "run", id: D.rid, script: c.text() }); }
    catch (err) { /* the line as drawn, then */ }
  }
  function onReach(m) {
    const D = E.drag, rec = new Uint8Array(m.records); if (!D || m.id !== D.rid || m.rc !== 0) return;
    let last = Math.min(D.seg.f0 + D.asked, rec.length / TasTrack.REC) - 1;
    for (let f = D.seg.f1 + 1, a = recAt(f - 1, rec); f <= last; f++) {
      const b = recAt(f, rec); if (a && b && Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z) > 300) { last = f - 1; D.cut = true; } a = b;      // a teleport: up to there
    }
    D.path = rec; D.last = last;
    if (D.moved && D.at) dragTo(D, D.at);
  }
  const pathAt = (D, f) => (D.path ? (f <= D.last ? recAt(f, D.path) : null) : f <= D.seg.f1 ? recAt(f) : null);
  function endUnder(D, at) {                              // the frame the end goes to, for the pointer there
    const s = D.seg, top = D.path ? D.last : s.f1, scr = (f) => { const r = pathAt(D, f); return r && toScreen(r.x, r.y, r.z); };
    if (!D.way) {                                         // how the path shows here, once per drag
      const a = scr(Math.max(s.f0, s.f1 - 10)), b = scr(s.f1), c = scr(Math.min(top, s.f1 + 20)), from = c && b && top > s.f1 ? b : a, to = from === b ? c : b;
      const k = from === b ? Math.min(top, s.f1 + 20) - s.f1 : Math.min(10, s.n - 1), v = from && to ? [to[0] - from[0], to[1] - from[1]] : [0, 0], L = Math.hypot(v[0], v[1]);
      if (!D.path) return s.f1;                           // a moment later
      D.way = { far: !(L / Math.max(1, k) >= FAR_PX), dir: L >= 2 ? [v[0] / L, v[1] / L] : [0, -1] };
    }
    if (D.way.far) {
      const px = (at.x - D.x0) * D.way.dir[0] + (at.y - D.y0) * D.way.dir[1];
      return Math.max(s.f0, Math.min(top, s.f1 + Math.round(px * (at.fine ? 0.1 : 0.5))));
    }
    // the frame of the path nearest the pointer, no further along it than the pointer could have come since the last one
    // (a path that turns back or crosses itself on screen can't make the end jump)
    const was = D.target - (s.f1 - D.frame), room = 15 + 2 * Math.hypot(at.x - D.seen[0], at.y - D.seen[1]);
    let best = Infinity, bk = was;
    for (const d of [1, -1]) {
      let gone = 0, prev = null;
      for (let f = was; f >= s.f0 && f <= top && gone <= room; f += d) {
        const p = scr(f); if (!p) break;
        if (prev) gone += Math.hypot(p[0] - prev[0], p[1] - prev[1]);
        prev = p;
        const c = Math.hypot(p[0] - at.x, p[1] - at.y) + 0.05 * Math.abs(f - was);
        if (c < best) { best = c; bk = f; }
      }
    }
    D.seen = [at.x, at.y];
    return Math.max(s.f0, Math.min(top, bk + s.f1 - D.frame));
  }
  function dragTo(D, at) {
    const s = D.seg, bk = D.target = endUnder(D, at), n = bk - s.f0 + 1;
    D.op = EditKeys.dragOp(s, "extend", n);
    const g = dragGroup(), r = pathAt(D, bk);
    if (r) TasLines.mark(g, [r.x, r.y, r.z], TasLines.END, 0.032, `end ${bk}${n !== s.n ? ` (${n > s.n ? "+" : ""}${n - s.n})` : ""}`, 1);
    note(`frames ${s.n} → ${n} (${n - s.n >= 0 ? "+" : ""}${n - s.n})${D.cut && bk === D.last ? ", a teleport is next" : ""}: release to apply · Esc cancels`);
    if (D.path && !D.cut && D.last - bk < 100) reach(D);
    preview(D.op);
  }
  function dragMove(e) {
    const D = E.drag; if (!D || e.pointerId !== D.id) return;
    e.stopPropagation(); e.preventDefault();
    if (!D.moved && Math.hypot(e.clientX - D.x0, e.clientY - D.y0) < 4) return;
    D.moved = true;
    if (D.kind === "start") { startTo(D, e); return; }
    const s = D.seg;
    if (D.kind === "extend") {
      dragTo(D, D.at = { x: e.clientX, y: e.clientY, fine: e.shiftKey });
      return;
    } else {
      const v = EditKeys.bendDeg([e.clientX - D.x0, e.clientY - D.y0], D.G.left, e.ctrlKey || e.metaKey ? "ultra" : e.shiftKey);
      D.op = EditKeys.dragOp(s, "bend", v, s.n);
      drawBendGizmo(s, D.G);
      if (!D.op && s.kind === "bulk" && s.side !== "yaw" && !["yawspeed", "yawoffset", "smooth"].includes(s.type)) { note("no yaw to bend: BXT picks it for this type (L / R makes it max accel + offset, which bends)", true); return; }
      note(`${bent(s, D.op, v)}: release to apply · Esc cancels`);
    }
    preview(D.op);
  }
  // a constant yaw speed's turn as seen: "12°/s left" (its number goes by the key's side, below 0 = away from it)
  const turning = (side, rate) => { const v = Number(rate) || 0; return `${Math.abs(v)}°/s${v ? ((v > 0) === (side === "r") ? " right" : " left") : ""}`; };
  // what a bend does to the segment's number: "offset 0° → +0.5°, sharper"
  function bent(s, op, v) {
    const way = v > 0 ? "left" : "right", n = (x) => `${x > 0 ? "+" : x < 0 ? "−" : ""}${Math.abs(Math.round(x * 1000) / 1000)}`;
    if (!op) return v ? `no change: it is at its limit to the ${way}` : "bend 0°";
    if (op.type === "yawoffset" || op.type === "smooth") { const a = s.offset || 0; return `bend ${way}, offset ${n(a)}° → ${n(op.offset)}°, ${op.offset > a ? "sharper" : "gentler"}`; }
    if (op.type === "yawspeed") return `bend ${way}, turn ${turning(s.side, s.yaw)} → ${turning(op.side, op.yawspeed)}, ${op.side === "r" ? "D" : "A"} held`;
    if (op.op === "kind" && op.side === "yaw") return `bend ${way}, yaw ${s.yaw}° → ${op.yaw}°`;
    return `bend ${n(v)}° ${way}`;
  }
  function dragEnd(e) {
    const D = E.drag; if (!D || e.pointerId !== D.id) return;
    e.stopPropagation(); e.preventDefault();
    E.drag = null;
    try { renderer.domElement.releasePointerCapture(e.pointerId); } catch (err) { /* */ }
    dropDragGroup();
    if (D.kind === "start" && D.moved) { D.over = true; if (E.pline) E.pHold = true; if (!E.fBusy && !E.fWant) startDone(D); return; }      // (else when the last place asked for is there)
    if (D.moved && D.op && E.pline) { letGo(D.op); return; }
    dropPreview();
    if (!D.moved && D.kind === "bend") { note(""); return; }
    const on = D.moved ? null : pick(e.clientX, e.clientY);
    if (on && on.demo !== "edit") { note(""); read(on.demo, on.i); return; }
    if (!D.moved) { unread(); if (D.frame !== null) { const t = frameTime(D.frame); if (t !== null) { setFollow(""); seek(t); } } return; }   // a click: go there
    if (D.op) edit(D.op); else note("no change");
  }
  function letGo(op) {                                    // the preview stays until the new line is there
    const old = E.pline; E.pWant = null; E.pHold = !!old;
    if (old) setTimeout(() => { if (E.pline === old) dropPreview(); }, 8000);
    if (!edit(op)) dropPreview();
  }
  function dragCancel() { if (!E.drag) return false; E.drag = null; dropDragGroup(); dropPreview(); note("drag cancelled"); return true; }

  // the drag's preview: the change played by the sim while dragging (the newest wins; one run at a time)
  function preview(op) {
    E.pWant = op ? (() => { try { const c = E.script.copy(); c.apply(op); return c.text(); } catch (err) { return null; } })() : null;
    if (!E.pWant) { dropPreview(); return; }
    if (E.pBusy || E.busy) return;
    E.pBusy = true; const text = E.pWant; E.pWant = null;
    E.worker.postMessage({ type: "run", id: "p" + (++E.runId), script: text });
  }
  function onPreview(m) {
    E.pBusy = false;
    if (!E.drag) { if (!E.pHold) dropPreview(); return; }
    if (E.pWant) { const t = E.pWant; E.pWant = null; E.pBusy = true; E.worker.postMessage({ type: "run", id: "p" + (++E.runId), script: t }); }
    const rec = new Uint8Array(m.records); if (m.rc !== 0 || !rec.length) return;
    const dv = new DataView(rec.buffer), n = rec.length / TasTrack.REC, f0 = Math.max(1, E.drag.seg.f0);
    const pointAt = (f) => { const o = (f - 1) * TasTrack.REC; return [dv.getFloat32(o + 72, true), dv.getFloat32(o + 76, true), dv.getFloat32(o + 80, true)]; };
    let f1 = f0;                                          // to the end of the run, or to a teleport
    for (let a = pointAt(f0); f1 < n; f1++) { const b = pointAt(f1 + 1); if (Math.hypot(b[0] - a[0], b[1] - a[1]) > 300) break; a = b; }
    dropPreview();
    if (f1 <= f0) return;
    if (E.drag.kind === "start") sayStart(E.drag, m.left);
    // where it touches a ramp: thick and white, with a mark at each landing from the picked part to the first one after it
    const { pts, on, lands } = lineOf({ rec }, pointAt, f0, f1);
    const tube = TasLines.trailTube(pts, [3, 6], TasLines.SEL, on, { px: [1.8, 4.5], top: true, rideColor: TasLines.RIDE });
    if (!tube) return;
    tube.renderOrder = 26; const g = new THREE.Group(), end = E.drag.kind === "extend" ? E.drag.target : E.drag.seg.f1; g.add(tube);
    E.pLands = [];
    for (const { f, p } of lands) {
      TasLines.mark(g, p, TasLines.RIDE, 0.022, `lands ${f}`, -1); E.pLands.push(f);
      if (f > end) break;
    }
    E.pline = g; scene.add(g); stale(true);
  }
  function dropPreview() { E.pHold = false; if (E.pline) { scene.remove(E.pline); TasLines.dispose(E.pline); E.pline = null; stale(false); } }

  // ---------------------------------------------------------------- the start (CS:S)
  // The run starts at the map's own start until it is moved: "// start" in the script's header. The saved start (opening.js) is a
  // run-up, a jump and two strafes that leave the start zone at the last moment, just under the timer's limit. While it is as it was
  // put there it is fitted to the edge again wherever it is dragged; a start that was changed, or another one, moves as it is.
  // Left-drag on its green mark moves it, right-drag turns it.
  const START_COLOR = 0x7dff9a, START_HIT_PX = 20, TURN_PX = 0.25;                // TURN_PX: degrees a pixel
  const startCap = () => +(/(?:^| )startspeed=([\d.]+)/.exec(E.pack.rules) || [])[1] || 0;
  const fitJob = (o) => ({ first: E.first, tick: "0.015", limit: startCap(), ...o });
  const current = () => !!E.cur && !!E.script && E.cur.text === E.script.text();    // the line on the map is this script's
  const startRec = () => recAt(E.first - 1) || recAt(E.first);                      // where it stands before its first move
  function startMark(g, p) { if (p) TasLines.mark(g, [p.x, p.y, p.z], START_COLOR, 0.03, "start", 1); }
  // one question to the sim at a time, and the newest next: then(its answer, whether it was the last one asked)
  function askFit(jobs, then) { E.fWant = { jobs, then }; nextFit(); }
  function nextFit() {
    if (E.fBusy || !E.fWant || !E.worker) return;
    E.fBusy = E.fWant; E.fWant = null;
    E.worker.postMessage({ type: "fit", id: 0, jobs: E.fBusy.jobs });
  }
  function onFitted(m) {
    const w = E.fBusy; E.fBusy = null; if (!w) return;
    const last = !E.fWant; nextFit();
    w.then(m.fit, last);
  }
  // the last frame a saved start takes the place of: an earlier one's, else the last before the run leaves the start zone;
  // null: the whole script makes room, as nothing was done in it yet, or the run stays in the zone
  function openingEnd() {
    const o = Opening.read(E.script), J = o && savedJob(); if (o) return J && Opening.bare(E.script, o, J.yaw) ? null : o.f1;
    return E.cur.left === null || (E.baseName === "starter" && E.ops.every((x) => x.op === "start")) ? null : E.cur.t0f - 1;
  }
  function openingOp(fit, label) {
    const f1 = openingEnd(), drop = f1 === null;
    return { op: "opening", at: fit.at, lines: drop ? fit.lines.concat(fit.rest) : fit.lines, ...(drop ? { drop } : { f1 }), label };
  }
  // where the record leaves the start zone, and which way it turns there; without one, the edge nearest to the map's start
  function savedPlaces() {
    const T = S.tracks.editW, zone = S.timer && S.timer.start, sp = E.pack.spawn, out = [];
    let near = [sp[0] + 200 * Math.cos(sp[3] * Math.PI / 180), sp[1] + 200 * Math.sin(sp[3] * Math.PI / 180)], z = zone ? zone[2] : sp[2], side = "l", way = null;
    if (T) {
      const a = atTime(T, 0), b = atTime(T, 45), c = atTime(T, -150), dir = (p, q) => Math.atan2(q.y - p.y, q.x - p.x) * 180 / Math.PI;
      near = [a.x, a.y]; z = T.z[0] - Opening.FEET; way = dir(a, b);
      if (((way - dir(c, a) + 540) % 360) - 180 > 0) side = "r";
    }
    const e = Opening.place(zone, near), over = e ? e.yaw : sp[3];
    if (way !== null && (!e || Math.abs(((way - over + 540) % 360) - 180) < 60)) out.push(way);
    out.push(over);
    return out.flatMap((yaw) => [side, side === "l" ? "r" : "l"].map((x) => fitJob({ exit: near, z, yaw, side: x })));
  }
  function putStart(jobs, label, look) {
    typedNow();
    if (!current()) { note("one moment: the last edit is still playing", true); return; }
    const text = E.script.text();
    askFit(jobs, (fit) => {
      if (!E.script || E.script.text() !== text) return;
      if (!fit.ok) { note(`✗ the saved start doesn't fit there: ${fit.why}`, true); return; }
      if (edit(openingOp(fit, label))) { E.lookAt = look ? { x: fit.at[0], y: fit.at[1], z: fit.at[2], to: fit.exit } : null; note(`${label}: leaves at ${fit.left.toFixed(1)} u/s · drag its green mark to move it, right-drag to turn it`); }
    });
  }
  function lookAtStart(p) {                               // from behind and above it, out over the edge
    const d = Math.hypot(p.to[0] - p.x, p.to[1] - p.y) || 1, ux = (p.to[0] - p.x) / d, uy = (p.to[1] - p.y) / d;
    setFollow(""); seek(frameTime(E.first));
    camera.position.set(p.x - 300 * ux, p.y - 300 * uy, p.z + 260); controls.target.set(p.to[0], p.to[1], p.z); controls.update(); S.camRun = "edit";
  }
  function savedJob() {                                   // the saved start as it stands, for fitting it again
    const o = Opening.read(E.script), r = o && current() ? recAt(o.f1) : null;
    return r ? fitJob(Opening.job(o, r)) : null;
  }
  function renderStartRow() {
    const el = $("te_startrow").lastElementChild; if (!css() || !E.script) { el.innerHTML = ""; return; }
    const o = Opening.read(E.script);
    el.innerHTML = (o ? `<button id="te_other" title="The same start with its run-up on the other side">mirror</button>`
      : `<button id="te_saved" title="A run-up, a jump and two strafes that leave the start zone at the last moment${startCap() ? `, just under ${startCap()} u/s` : ""}. Takes the place of your run up to there">use the saved start</button>`)
      + (!o && E.script.startAt() ? `<button id="te_mapstart" title="Back to where the map starts you">map's start</button>` : "");
    if ($("te_saved")) $("te_saved").onclick = () => putStart(savedPlaces(), "the saved start", true);
    if ($("te_other")) $("te_other").onclick = () => { const j = savedJob(); putStart(j ? [{ ...j, side: o.side === "l" ? "r" : "l", from: undefined }] : [], "the start mirrored"); };
    if ($("te_mapstart")) $("te_mapstart").onclick = () => edit({ op: "start", at: null });
  }
  function onFloor(x, y, z) {                             // the point under the pointer at a height
    const rc = renderer.domElement.getBoundingClientRect(), o = camera.position;
    const v = new THREE.Vector3((x - rc.left) / rc.width * 2 - 1, 1 - (y - rc.top) / rc.height * 2, 0.5).unproject(camera).sub(o), k = (z - o.z) / v.z;
    return v.z && k > 0 && k * v.length() < 20000 ? [o.x + k * v.x, o.y + k * v.y] : null;
  }
  function startDrag(e) {
    const p = css() && S.sel.has("edit") && current() ? startRec() : null, q = p && toScreen(p.x, p.y, p.z);
    if (!q || Math.hypot(q[0] - e.clientX, q[1] - e.clientY) > START_HIT_PX) return false;
    e.stopPropagation(); e.preventDefault();
    try { renderer.domElement.setPointerCapture(e.pointerId); } catch (err) { /* */ }
    const at = E.script.startAt() || E.pack.spawn.slice(), o = Opening.read(E.script);
    E.drag = { id: e.pointerId, kind: "start", turn: e.button === 2, x0: e.clientX, y0: e.clientY, moved: false, op: null, frame: E.first, p, at, floor: p.z - Opening.FEET,
      job: savedJob(), text: E.script.text(), from: onFloor(e.clientX, e.clientY, p.z), seg: { f0: E.first, f1: o ? o.f1 : E.cur.left !== null ? E.cur.t0f : E.script.total - 1 } };
    note(e.button === 2 ? "drag left or right to turn the start (Shift fine) · Esc cancels" : "drag the start to where the run should begin (Shift fine) · Esc cancels");
    return true;
  }
  function startTo(D, e) {
    const k = e.shiftKey ? 0.1 : 1, to = D.turn ? null : onFloor(e.clientX, e.clientY, D.p.z); if (!D.turn && (!to || !D.from)) return;
    const dx = D.turn ? 0 : k * (to[0] - D.from[0]), dy = D.turn ? 0 : k * (to[1] - D.from[1]), deg = D.turn ? Math.round(-k * TURN_PX * (e.clientX - D.x0) * 100) / 100 : 0, J = D.job;
    D.deg = deg;
    const job = J ? { ...J, exit: [J.exit[0] + dx, J.exit[1] + dy], yaw: J.yaw + deg } : fitJob({ at: [D.at[0] + dx, D.at[1] + dy, D.floor, ((D.at[3] + deg + 540) % 360) - 180] });
    askFit([job], (fit, last) => {
      if (!D.over && E.drag !== D) return;                // cancelled
      D.why = fit.ok ? "" : fit.why; D.op = !fit.ok ? null : J ? openingOp(fit, deg ? "the start turned" : "the start moved") : { op: "start", at: fit.at, turn: deg, f1: D.seg.f1 };
      if (D.over) { if (last) startDone(D); return; }
      startMark(dragGroup(), fit.ok ? { x: fit.at[0], y: fit.at[1], z: fit.at[2] - 1 + Opening.FEET } : { x: D.p.x + dx, y: D.p.y + dy, z: D.p.z });
      if (!fit.ok) sayStart(D);
      preview(D.op);
    });
  }
  function sayStart(D, left) {
    if (D.why) { note(`✗ not here: ${D.why}`, true); return; }
    note(`${D.turn ? `turned ${D.deg > 0 ? "+" : D.deg < 0 ? "−" : ""}${Math.abs(D.deg)}° · ` : ""}${left ? `leaves at ${left.toFixed(1)} u/s` : "doesn't leave the start zone"}: release to apply · Esc cancels`);
  }
  function startDone(D) {
    if (!E.script || E.script.text() !== D.text) { dropPreview(); return; }
    if (D.op) letGo(D.op); else { dropPreview(); note(D.why ? `✗ the start stays where it was: ${D.why}` : "no change", !!D.why); }
  }

  // ---------------------------------------------------------------- the optimizer
  // From the earliest picked segment to the gate after it (without one: the picked segments), searched
  // by opt_run.js on a pool of sim workers (opt_pool.js): curve mode by default (keys-only frames, a smooth yaw), numbers
  // mode (keep the BXT types) for bhop / ducktap stretches. Without a gate the finish is across the run's own line at the part's last frame.
  // The best 3 are played whole by the editor's sim (the proof: the whole run's time) and drawn as dashed lines; apply
  // is one edit (one undo).
  const OPT_GOALS = [["net", "time + energy (net)"], ["time", "least time"], ["speed", "most speed"], ["energy", "most energy"],
    ["vz", "most vertical speed (up)"], ["vzmin", "least vertical speed (down)"]];
  const OPT_LONG = 250;                                   // frames: past this, a note that long stretches optimize poorly
  const LIVE = [0x6dff7a, 0xff5a5a];                      // the best try while a search runs: fine / outside the limits or past the gate
  const GHOST_COLORS = [0xffe14a, 0x4fd8ff, 0xff9a3c];
  // the optimizer on this computer (opt_local.js): CS:S maps, from serve.py. Its settings are kept in this browser
  const PC = { on: true, hold: 15, short: 2, air: true, sturdy: false, threads: 0, secs: 60, smooth: false };   // (smooth: for the page's search too)
  const SMOOTH = 6000;                                    // degrees/s per second: about where real players' turns stay 99 % of the time
  try { Object.assign(PC, JSON.parse(localStorage.getItem("te_opt_pc") || "{}")); } catch (e) { /* the defaults */ }
  const keepPc = () => { try { localStorage.setItem("te_opt_pc", JSON.stringify(PC)); } catch (e) { /* not kept */ } };
  const onPc = () => css() && !!E.o.pc && E.o.pc.ready && PC.on;
  const WHOLE = -1;                                       // E.o.size: from here to the map's end
  const whole = () => onPc() && E.o.size === WHOLE;
  const PC_SECS = [[30, "30 s"], [60, "1 min"], [120, "2 min"], [300, "5 min"], [600, "10 min"], [1800, "30 min"], [3600, "1 hour"], [86400, "until I stop it"]];
  const optOn = () => E.opt && !!E.script;                // the optimizer's panel is open
  // what a search would change: {f0, to: the last frame that may change, f1: the end of its last segment, segs, n, gate: gateNow() when it counts, or null}
  function optPart() {
    if (E.sel === null || !E.script) return null;
    const open = E.segs.filter((x) => !x.locked), picked = E.selTo === null || E.selTo === undefined ? [E.sel] : [E.sel, E.selTo];
    const st = OptGates.part(open, picked, whole() ? null : gateNow());
    if (!st) return null;
    if (whole()) { st.f1 = st.to = E.cur && E.cur.zone !== null ? E.cur.zone : E.script.total - 1; st.segs = open.filter((x) => x.f0 >= st.f0 && x.f0 <= st.f1); }
    st.n = st.to - st.f0 + 1;
    return st;
  }
  // the first frame of the part where the run really hops or ducktaps, or ducks by itself; null: nowhere. (A segment may be set to jump on
  // the ground and never touch it: many scripts are, from start to end)
  function hopIn(st) {
    const dec = decoded(); if (!dec) return null;
    for (const s of st.segs) for (let f = s.f0; f <= Math.min(s.f1, st.to, dec.length - 1); f++) {
      const r = dec[f];                                   // 2: the buttons, 17 / 24: on the ground before / after the move
      if (r[17] && ((r[2] & 2 && !r[24]) || s.ducktap)) return f;
      if (s.dbc && r[2] & 4) return f;
    }
    return null;
  }
  function optMode(st) { return E.o.mode || (hopIn(st) !== null ? "numbers" : "curve"); }
  function decoded() { if (E.cur && !E.cur.dec) E.cur.dec = OptScore.decode(E.cur.rec); return E.cur ? E.cur.dec : null; }
  const envNum = (k, d) => { const v = E.pack && E.pack.env && E.pack.env[k]; return v === undefined || v === "" ? d : Number(v); };

  // ---------------------------------------------------------------- the optimizer's gate (opt_gates.js), as in the companion
  // There is one, where the part ends. It is its own, not one of the viewer's, and kept per map in this browser (as a list: it could hold several once,
  // the last was the finish). In the 3D view, with the optimizer open: click it = pick it; then drag inside it = move it in its plane,
  // the wheel over it = turn it, Shift + wheel = tilt it, Del = remove it. An edge or a corner = resize it, picked or not.
  const GATE_COLOR = 0x66ffcc, OFF_COLOR = 0x8a8a8a, WHEEL_PX = 50;
  const pointAt = (dec, i) => (i ? dec[i - 1].slice(18, 21) : dec[0].slice(11, 14));      // where frame i begins
  const crossed = new WeakMap();                          // gate -> the frame it is crossed in, for a run
  // the gate with the frame this run crosses it in (or the one it was put on, when the run doesn't go through it), or null
  function gateNow() {
    const dec = decoded(), g = E.o.gate; if (!g) return null;
    let m = crossed.get(g);
    if (!m || m.dec !== dec) {
      const c = dec && dec.length ? OptGates.crossing(dec.length + 1, (i) => pointAt(dec, i), OptGates.geom(g), { near: g.frame + 1 }) : null;
      crossed.set(g, m = { dec, c });
    }
    const there = !!m.c && m.c.out === 0;
    return { g, there, frame: there ? m.c.i : g.frame };
  }
  // the gate a search is judged by, as opt_score.js has it; without one: across the run's own line where the part ends. null: the run ends before
  function goalGate(st) {
    if (st.gate) return { ...OptGates.geom(st.gate.g), frame: st.gate.frame };
    const dec = decoded(); if (!dec) return null;
    for (let f = Math.min(st.to, dec.length - 1), n = 0; f > st.f0 && n < 10; f--, n++) {
      const r = dec[f]; if (Math.hypot(r[21], r[22]) < 1) continue;
      return { x: r[18], y: r[19], yaw: Math.atan2(r[22], r[21]) * 180 / Math.PI, w: 1e6, zlo: -1e6, zhi: 1e6, tilt: 0, frame: f, place: r.slice(18, 21) };
    }
    return null;
  }
  function setGate(g) {                                   // changed, placed or (null) removed: kept, and everything that shows it drawn again
    Object.assign(E.o, { gate: g, gsel: !!g }); keep("te_gates_" + E.map, g ? [g] : []);
    renderOpt(); drawSel();
  }
  const gateGone = () => { limitsGone("the gate is gone"); setGate(null); };
  const pickGate = (on) => { E.o.gsel = on; renderOpt(); drawGate(); };
  const GATE_HELP = "drag inside the gate to move it, an edge or a corner to resize it · wheel turns it, Shift + wheel tilts it · Del removes it";
  let gateSizeNow = "L";                                  // of a new gate
  function addingGate(on) {
    E.o.adding = on; renderOpt(); renderer.domElement.style.cursor = on ? "crosshair" : "";
    note(on ? "click the line where the gate should stand · Esc cancels" : "");
  }
  function putGate(f) {
    const p = recAt(f); E.o.adding = false; renderer.domElement.style.cursor = "";
    if (!p) { renderOpt(); return; }
    const g = OptGates.put(p, f, gateSizeNow), was = E.o.gate; limitsGone("the gate moved");
    setGate(was ? { ...g, w: was.w, h: was.h, turn: was.turn, tilt: was.tilt } : g);       // the one there is moves here
    note(GATE_HELP);
  }
  function drawGate() {
    if (E.ggroup) { scene.remove(E.ggroup); TasLines.dispose(E.ggroup); E.ggroup = null; }
    const on = optOn();
    if (typeof placeGroup !== "undefined" && placeGroup) placeGroup.visible = !on;        // the viewer's own gates don't count here
    if (!on || !E.o.gate) return;
    const G = E.ggroup = new THREE.Group(), st = optPart(), V = (q) => new THREE.Vector3(...q);
    const x = gateNow(), g = x.g, sel = E.o.gsel, off = !!st && !st.gate, color = off ? OFF_COLOR : GATE_COLOR, bright = sel ? 0xffffff : color;
    const c = OptGates.corners(g), F = OptGates.axes(g), pts = c.concat([c[0]]).map(V), mid = c.map((a, i) => a.map((v, j) => (v + c[(i + 1) % 4][j]) / 2));
    const edge = new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color: bright, depthTest: false, transparent: true }));
    const geo = new THREE.BufferGeometry(); geo.setAttribute("position", new THREE.Float32BufferAttribute([0, 1, 2, 0, 2, 3].flatMap((i) => c[i]), 3));
    const face = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color, transparent: true, opacity: sel ? 0.28 : 0.16, side: THREE.DoubleSide, depthWrite: false }));
    const dots = new THREE.Points(new THREE.BufferGeometry().setFromPoints(c.concat(mid).map(V)), new THREE.PointsMaterial({ color: bright, size: sel ? 10 : 7, sizeAttenuation: false, depthTest: false, transparent: true }));
    face.renderOrder = 20; edge.renderOrder = 31; dots.renderOrder = 32; G.add(face, edge, dots);
    if (sel || g.tilt || g.turn) {                      // the way it is passed
      const L = Math.max(24, Math.min(g.w, g.h) * 0.6), a = new THREE.ArrowHelper(V(F.n), V([F.x, F.y, F.z]), L, bright, L * 0.3, L * 0.18);
      a.traverse((m) => { if (m.material) { m.material.depthTest = false; m.material.transparent = true; } m.renderOrder = 32; }); G.add(a);
    }
    const l = TasLines.label("gate" + (off ? " · not used" : x.there ? "" : " · missed"), bright, 0.03); l.center.set(0.5, -0.4); l.position.set(...mid[2]); l.renderOrder = 42; G.add(l);
    scene.add(G);
  }

  // is the pointer on the edited line? (there a click picks a segment, also inside a gate)
  function onLine(px, py, tol = 8) {
    const T = S.tracks.edit; if (!T) return false;
    const rc = renderer.domElement.getBoundingClientRect(), M = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse), v = new THREE.Vector3(); let a = null;
    for (let i = 0; i < T.n; i++) {
      v.set(T.x[i], T.y[i], T.z[i]).applyMatrix4(M);
      const b = v.z > 1 || v.z < -1 ? null : [rc.left + (v.x + 1) / 2 * rc.width, rc.top + (1 - v.y) / 2 * rc.height];
      if (a && b && !T.jump[i]) {
        const dx = b[0] - a[0], dy = b[1] - a[1], t = Math.max(0, Math.min(1, ((px - a[0]) * dx + (py - a[1]) * dy) / (dx * dx + dy * dy || 1)));
        if (Math.hypot(a[0] + t * dx - px, a[1] + t * dy - py) <= tol) return true;
      }
      a = b;
    }
    return false;
  }
  function gateUnder(e) {                                 // where on the gate the pointer is (OptGates.hit), or null: beside it, or on the line inside it
    if (!E.ggroup || E.o.adding || e.target !== renderer.domElement) return null;
    const at = OptGates.hit(OptGates.corners(E.o.gate).map((q) => toScreen(...q)), [e.clientX, e.clientY]);
    return at && (at.s || at.t || !onLine(e.clientX, e.clientY)) ? at : null;
  }
  // a gate that isn't picked leaves the wheel and drags inside it to the camera: the panel is open while you edit, and moving a gate clears its limits
  const inside = (at) => !at.s && !at.t;
  function clickGate(e) { if (!E.o.gsel && gateUnder(e)) { pickGate(true); note(GATE_HELP); } }
  function inGate(e, g) {                                 // the pointer in the gate's own plane: [along its left, along its up]
    const F = OptGates.axes(g), n = new THREE.Vector3(...F.n), ray = viewRay(e); if (Math.abs(n.dot(ray.direction)) < 0.02) return null;      // seen from its edge
    const p = ray.intersectPlane(new THREE.Plane().setFromNormalAndCoplanarPoint(n, new THREE.Vector3(F.x, F.y, F.z)), new THREE.Vector3());
    return p && OptGates.local(g, p.toArray());
  }
  function gateDown(e) {
    if (E.gdrag) { gateCancel(); return false; }          // a second finger: the camera's
    const at = e.button === 0 ? gateUnder(e) : null; if (!at || (!E.o.gsel && inside(at))) return false;
    const g = E.o.gate, from = inGate(e, g);
    e.stopPropagation(); e.preventDefault();
    if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();      // (Del is the gate's then)
    try { renderer.domElement.setPointerCapture(e.pointerId); } catch (err) { /* */ }
    E.gdrag = { id: e.pointerId, at, g0: g, from, moved: false }; pickGate(true);
    return true;
  }
  const CURSORS = (at) => (inside(at) ? (E.o.gsel ? "move" : "pointer") : at.s && at.t ? "nwse-resize" : at.s ? "ew-resize" : "ns-resize");
  function gateMove(e) {
    const D = E.gdrag;
    if (!D) {
      if (!E.ggroup || E.drag || E.o.adding || e.buttons) return;
      const at = gateUnder(e); if (at || E.gcursor) renderer.domElement.style.cursor = at ? CURSORS(at) : ""; E.gcursor = !!at;
      return;
    }
    if (e.pointerId !== D.id) return;
    e.stopPropagation(); e.preventDefault();
    const p = D.from && inGate(e, D.g0); if (!p) return;
    D.moved = true;
    const g = E.o.gate = OptGates.drag(D.g0, D.at, p[0] - D.from[0], p[1] - D.from[1]);
    note(D.at.s || D.at.t ? `gate ${Math.round(g.w)} × ${Math.round(g.h)} u` : "the gate moves in its own plane · Esc cancels");
    drawGate();
  }
  function gateUp(e) {
    const D = E.gdrag; if (!D || e.pointerId !== D.id) return;
    e.stopPropagation(); e.preventDefault(); E.gdrag = null;
    try { renderer.domElement.releasePointerCapture(e.pointerId); } catch (err) { /* */ }
    if (D.moved) { if (!D.at.s && !D.at.t) limitsGone("the gate moved"); setGate(E.o.gate); }
  }
  function gateCancel() { const D = E.gdrag; if (!D) return false; E.gdrag = null; E.o.gate = D.g0; drawGate(); note("the gate stays as it was"); return true; }
  let wheel = 0, wheelAt = 0;
  function gateWheel(e) {
    if (E.gdrag || !E.o.gsel || !gateUnder(e)) return;
    e.stopPropagation(); e.preventDefault();
    const now = Date.now(); if (now - wheelAt > 400) wheel = 0; wheelAt = now;
    wheel += (e.deltaY || e.deltaX) * (e.deltaMode ? 33 : 1);        // (Shift + wheel comes as deltaX in some browsers)
    if (Math.abs(wheel) < WHEEL_PX) return;               // a touchpad sends many small ones
    const by = wheel < 0 ? 1 : -1, g = (e.shiftKey ? OptGates.tilt : OptGates.turn)(E.o.gate, by); wheel = 0;
    setGate(g); note(e.shiftKey ? `gate tilted ${g.tilt}°${Math.abs(g.tilt) === 90 ? `: flat, passed going ${g.tilt > 0 ? "down" : "up"}` : ""}` : `gate turned ${g.turn}°`);
  }
  function gateKey(e) {                                   // Del, Esc
    if (!optOn() || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return false;
    if (e.key === "Delete" && E.o.gsel) { gateCancel(); gateGone(); return true; }
    if (e.key !== "Escape") return false;
    if (E.o.adding) { addingGate(false); return true; }
    if (gateCancel()) return true;
    if (E.o.gsel) { pickGate(false); return true; }
    return false;
  }
  // where the part ends: the gate with its sizes; on this computer also the map's finish
  function endHtml(st) {
    const O = E.o, all = whole(), x = gateNow(), size = x ? OptGates.sizeOf(x.g) : gateSizeNow;
    const ends = onPc() ? [[0, O.gate ? "gate" : "my pick", "Up to the gate, or without one to the end of what you picked"], [WHOLE, "finish", "Up to the map's finish. For a run that is already good"]]
      .map(([v, l, tip]) => `<button data-size="${v}" class="${O.size === v ? "on" : ""}" title="${tip}">${l}</button>`).join("") : "";
    const sizes = Object.entries(OptGates.SIZES).map(([k, [w, h]]) => `<button data-gsize="${k}" class="${k === size ? "on" : ""}" title="${w} × ${h} u${k === "S" ? ", a ducked player" : ""}">${k}</button>`).join("");
    const gate = all ? "" : `<button id="to_addgate" class="${O.adding ? "on" : ""}" title="${x ? "Then click the line where it should stand instead. It keeps its size" : "Then click the line where it should stand. The run has to go through it, and is scored there"}">${O.adding ? "click line…" : x ? "move" : "+ gate"}</button>${sizes}${x ? `<button id="to_gdel" title="Remove the gate (Del)">×</button>` : ""}`;
    const say = all ? "" : O.adding ? "Click the line where the part should end." : !x ? "" : !st.gate ? `<span class="pos">Your gate is before the segment you picked, so it doesn't count.</span>` : !x.there ? `<span class="pos">Your run misses it.</span>` : "";
    return `<div class="tefield opend"><span>${onPc() ? "to" : "gate"}</span><div class="ctl">${ends}${gate}</div></div>` + (say ? `<div class="hint">${say}</div>` : "");
  }
  function wireEnd(el) {
    const O = E.o;
    for (const b of el.querySelectorAll("[data-size]")) b.onclick = () => { if (O.adding) addingGate(false); O.size = Number(b.dataset.size); renderOpt(); drawSel(); };
    if ($("to_addgate")) $("to_addgate").onclick = () => { $("to_addgate").blur(); addingGate(!O.adding); };
    for (const b of el.querySelectorAll("[data-gsize]")) b.onclick = () => { gateSizeNow = b.dataset.gsize; if (O.gate) setGate(OptGates.resize(O.gate, gateSizeNow)); else renderOpt(); };
    if ($("to_gdel")) $("to_gdel").onclick = gateGone;
  }

  // ---------------------------------------------------------------- limits at the gate
  // Speed, vertical speed and energy of this run and of the WR where they cross it, and what a result has to keep to there. They are for that place:
  // when the part's end moves they are cleared, with a button that brings them back.
  const energyAt = (v, z) => Math.sqrt(Math.max(0, v * v + 2 * envNum("SURF_GRAVITY", 800) * (z - envNum("SURF_DATUM", 0))));
  function mineAt(G, f0) {
    const dec = decoded(), c = dec && dec.length ? OptGates.crossing(dec.length + 1, (i) => pointAt(dec, i), G, { near: G.frame + 1, place: G.place, from: f0 }) : null; if (!c) return null;
    const a = c.i ? dec[c.i - 1].slice(21, 24) : dec[0].slice(14, 17), w = a.map((x, k) => x + (dec[c.i][21 + k] - x) * c.s), v = Math.hypot(...w);
    return { out: c.out, v, vz: w[2], e: energyAt(v, c.p[2]), t: frameTime(c.i) };
  }
  function wrAt(G, t) {
    const wr = wrRun(), T = wr && S.tracks[wr.demo]; if (!T) return null;
    const time = (i, k) => T.t[i] + k * (T.t[i + 1] - T.t[i]), c = OptGates.crossing(T.n, (i) => [T.x[i], T.y[i], T.z[i]], G, { near: t === null ? undefined : t, time, place: G.place }); if (!c) return null;
    const L = (a) => a[c.i] + c.s * (a[c.i + 1] - a[c.i]), vz = L(T.vz), v = Math.hypot(L(T.speed), vz);
    return { out: G.place ? Math.hypot(...c.p.map((x, k) => x - G.place[k])) : c.out, v, vz, e: energyAt(v, c.p[2]) };
  }
  const minus = (x) => String(Math.round(x)).replace("-", "−");
  function limitsHtml(st) {
    const G = goalGate(st); if (!G) return "";
    const me = mineAt(G, st.f0), wr = wrRun(), wa = wrAt(G, me ? me.t : frameTime(G.frame)), who = wr && wr.ref && !wr.wr ? wr.name : "WR", L = E.o.limits;
    const vals = E.o.limitVals = { wr: wa, me };
    const copy = (src, k, name) => { const v = vals[src]; return v ? `<button data-copy="${src}:${k}" title="Copies it: ${k === "vz" ? "within 30 u/s of" : "at most 50 u/s below"} ${esc(name)}">${minus(v[k])}</button>` : `<span class="muted">–</span>`; };
    const box = (key, name) => `<input type="number" id="to_l_${key}" data-lim="${key}" step="10" class="${key in L ? "set" : ""}" value="${key in L ? L[key] : ""}" placeholder="any" aria-label="${name}">`;
    const row = ([k, name]) => `<tr><td title="${name}">${name.split(" ")[0]}${k + "_min" in L || k + "_max" in L ? ` <button data-limx="${k}" title="No limit on the ${name}">×</button>` : ""}</td><td>${box(k + "_min", name + ", at least")}</td><td>${box(k + "_max", name + ", at most")}</td><td>${copy("wr", k, who)}</td><td>${copy("me", k, "your run")}</td></tr>`;
    return `<table class="telimits"><tr><th title="What a line has to keep to at the gate, in u/s. One outside them never wins against one inside. Click a number under ${esc(who)} or you to copy it">limits${Object.keys(L).length ? ` <button id="to_lclear" title="No limits">clear</button>` : ""}</th><th>at least</th><th>at most</th><th>${esc(who)}</th><th>you</th></tr>${OptGates.LIMITS.map(row).join("")}</table>
      ${!Object.keys(L).length && E.o.limitsWas ? `<div class="teline"><span class="hint">Limits cleared${E.o.limitsWas.why ? `: ${E.o.limitsWas.why}` : ""}.</span><button id="to_lback">bring back</button></div>` : ""}
      ${wa && wa.out > 300 ? `<div class="hint"><span class="pos">The ${esc(who)} passes ${Math.round(wa.out)} u from here.</span></div>` : ""}`;
  }
  function limitsKept(L) { E.o.limitsWas = null; E.o.limits = OptGates.cleanLimits(L); keep("te_limits_" + E.map, E.o.limits); renderOpt(); }
  function limitsGone(why) {                              // (what called it draws the panel)
    const O = E.o; if (!Object.keys(O.limits).length) return;
    O.limitsWas = { limits: O.limits, why }; O.limits = {}; keep("te_limits_" + E.map, {});
  }
  const partEnd = () => { const st = optPart(); return st && (st.gate ? "gate" : st.to); };
  function wireLimits(el) {
    for (const b of el.querySelectorAll("[data-limx]")) b.onclick = () => { const L = { ...E.o.limits }; delete L[b.dataset.limx + "_min"]; delete L[b.dataset.limx + "_max"]; limitsKept(L); };
    if ($("to_lback")) $("to_lback").onclick = () => limitsKept(E.o.limitsWas.limits);
    for (const b of el.querySelectorAll("[data-lim]")) b.onchange = () => setTimeout(() => { const L = { ...E.o.limits }, v = Number(b.value); if (b.value === "" || !isFinite(v)) delete L[b.dataset.lim]; else L[b.dataset.lim] = v; limitsKept(L); });
    for (const b of el.querySelectorAll("[data-copy]")) b.onclick = () => { const [src, k] = b.dataset.copy.split(":"); limitsKept(OptGates.copied(E.o.limits, k, E.o.limitVals[src][k])); };
    if ($("to_lclear")) $("to_lclear").onclick = () => { limitsGone(""); renderOpt(); };
  }
  // limits nothing can meet at once
  const crossedLimits = () => OptGates.LIMITS.some(([k]) => E.o.limits[k + "_min"] > E.o.limits[k + "_max"]);
  // what 1 u/s of energy at frame f is worth, in ms: {w, from: "your run" / "the WR"}. A run that doesn't finish yet can't tell, so then it is the WR's
  // rate where the WR is nearest to that place; without a WR, what it saves up to the run's end
  function rateFrom(f) {
    if (!E.cur || !E.cur.rec) return null;
    const env = { grav: envNum("SURF_GRAVITY", 800), datum: envNum("SURF_DATUM", 0), bhopCap: envNum("SURF_BHOPCAP", 1) !== 0 }, dec = decoded(), done = E.cur.time !== null;
    const r = dec[Math.min(f, dec.length - 1)]; if (!r) return null;
    if (!done) {
      const wr = wrRun(), T = wr && S.tracks[wr.demo], W = T && wrRates(T, wr, env);
      if (W) {
        let at = -1, near = Infinity;
        for (let i = 0; i < W.length; i++) { const d = (T.x[i] - r[18]) ** 2 + (T.y[i] - r[19]) ** 2 + (T.z[i] - r[20]) ** 2; if (d < near) { near = d; at = i; } }
        if (at >= 0 && W[at] > 0) return { w: W[at], from: wr.ref && !wr.wr ? wr.name || "the best run" : "the WR" };
      }
    }
    if (!E.cur.w) E.cur.w = OptRate.weights(dec, done ? E.cur.zone : dec.length - 1, { t0: done ? E.cur.t0f : 0, ...env });
    return { w: f < E.cur.w.length ? E.cur.w[f] : 0, from: "your run" };
  }
  const wrW = new WeakMap();
  function wrRates(T, wr, env) {
    if (!wrW.has(T)) wrW.set(T, OptRate.weights(OptRate.ofTrack(T), OptRate.lastBefore(T, wr.time_ms), { t0: OptRate.lastBefore(T, 0), ...env }));
    return wrW.get(T);
  }
  const rateAt = (f) => { const r = rateFrom(f); return r && r.w; };
  // the price a search uses: the one typed in, else that rate. Never quite 0: of two equally fast lines the one with more energy is better
  const priceAt = (f) => Math.max(E.o.w !== null ? E.o.w : rateAt(f) || 0, 0.001);
  // the field for it, with the value that counts now and where it is from
  function priceField(f, unit) {
    const own = E.o.w !== null, r = rateFrom(f);
    return optField("1 energy", `<input type="number" id="to_w" step="0.01" min="0" value="${+(own ? E.o.w : r ? r.w : 0).toFixed(3)}"><span class="muted">ms${own || !r ? "" : `, from ${esc(r.from)}`}</span>${own ? `<button id="to_wauto" title="Worked out from ${r ? esc(r.from) : "your run"}: ${r ? +r.w.toFixed(3) : 0} ms">auto</button>` : ""}`,
      `Worked out for you: the time that 1 u/s more at ${unit} ${f} saves by the end of its stage. Type a number to value energy more or less.`);
  }
  const priceOf = (text) => { const v = Number(text); return text === "" || !isFinite(v) || v < 0 ? null : Math.min(v, 1000); };    // empty: the run's own rate
  const mmss = (s) => { const n = Math.round(s); return `${Math.floor(n / 60)}:${String(n % 60).padStart(2, "0")}`; };
  function gainText(goal, c0, c) {
    const off = (x) => (x >= OptScore.LIMIT_COST ? (x - OptScore.LIMIT_COST) / 10 : 0);
    if (!(c < OptRun.THERE)) return "misses the finish";
    if (off(c)) return `${Math.ceil(off(c))} u/s outside the limits`;
    const d = c - c0;
    if (!(c0 < OptRun.THERE)) return "gets there now";
    if (off(c0)) return "within the limits now";
    if (goal === "time" || goal === "net") return `${d <= 0 ? "−" : "+"}${Math.abs(d).toFixed(Math.abs(d) < 1 ? 2 : 1)} ms${goal === "net" ? " net" : ""}`;
    if (goal === "vzmin") return `${d <= 0 ? "−" : "+"}${Math.abs(d).toFixed(1)} u/s`;
    return `${d <= 0 ? "+" : "−"}${Math.abs(d).toFixed(1)} u/s`;      // speed, energy, vz: the cost is minus the value
  }
  // the lines side by side where they cross the gate: time to it, vertical speed, speed and energy; red: outside the limits. first: the run as it is
  const RES = [["t", "time"], ["vz", "vert."], ["v", "speed"], ["e", "energy"]];
  const resTable = (rows) => `<table class="teres"><tr><th></th><th>gain</th>${RES.map(([, l]) => `<th>${l}</th>`).join("")}<th></th></tr>${rows}</table>`;
  function resRow({ color, name, goal, c0, cost, j, was, limits = {}, more = [], tip = "", button = "" }) {
    const f = j && j[2], w = was && was[2], plain = cost !== undefined && cost < OptScore.LIMIT_COST && c0 < OptScore.LIMIT_COST;
    const cell = ([k]) => {
      if (!f) return `<td class="muted">–</td>`;
      const lo = limits[k + "_min"], hi = limits[k + "_max"], limit = f[k] < lo ? `limit: at least ${minus(lo)}` : f[k] > hi ? `limit: at most ${minus(hi)}` : "";
      const d = w ? (f[k] - w[k]) : 0, by = w ? `${d < 0 ? "−" : "+"}${Math.abs(d).toFixed(k === "t" ? 1 : 0)} ${k === "t" ? "ms" : "u/s"} to your run` : "";
      return `<td class="${limit ? "pos" : was ? "" : "muted"}" title="${[limit, by].filter(Boolean).join(" · ")}">${k === "t" ? (f.t / 1000).toFixed(3) : minus(f[k])}</td>`;
    };
    const say = cost === undefined || plain ? [] : [`<b>${gainText(goal, c0, cost)}</b>`];
    if (!f) say.push(j && j[1] > 0 && j[1] < 1000 ? `misses the gate by ${Math.ceil(j[1])} u` : "misses the finish");
    const under = [...new Set(say)].concat(more).filter(Boolean).join(" · ");
    return `<tr${under ? ` class="two"` : ""}><td>${color ? `<i class="sw" style="background:${color}"></i> ` : ""}${name}</td><td>${plain ? `<b class="${cost < c0 ? "neg" : cost > c0 ? "pos" : ""}">${gainText(goal, c0, cost).replace(" net", "")}</b>` : cost === undefined ? "" : "–"}</td>${RES.map(cell).join("")}<td>${button}</td></tr>` +
      (under ? `<tr class="under" title="${esc(tip)}"><td colspan="7"><div class="hint">${under}</div></td></tr>` : "");
  }
  const liveColor = (cost) => "#" + LIVE[cost < OptScore.LIMIT_COST ? 0 : 1].toString(16);
  // ---------------------------------------------------------------- the panel: beside the map, next to the editing tools. O opens and closes it
  function showOpt(on) {
    if (!E.script || on === E.opt) return;
    typedNow();
    if (E.o.adding) addingGate(false);
    if (!on) { gateCancel(); E.o.gsel = false; }
    E.opt = on; $("app").classList.toggle("opt", on); renderAll();
    if (on && E.cur && E.sel !== null && !E.o.gate && !whole() && !E.o.run && !E.o.res) addingGate(true);      // the next click says where it ends
  }
  function goOpt() {                                      // Shift + O: start the search, or stop the one that runs
    const O = E.o, open = E.opt;
    if (O.run) { if (O.run.mode === "board") note("✗ the search for the best board is still going", true); else { O.stopFlag = true; if ($("to_stop")) $("to_stop").disabled = true; } return; }
    if (!open) { showOpt(true); if (O.adding) return; }
    else if (O.adding) addingGate(false);
    const b = $("to_go");
    if (!b) note("✗ optimizer: pick the segment on the line where it should start", true);
    else if (b.disabled) note("✗ optimizer: it can't start like this, the panel says why", true);
    else b.click();
  }
  function optKey(e) {                                    // also from a number field of the panel, where letters mean nothing
    const t = e.target, num = !!t && t.type === "number" && $("te_side").contains(t);
    if (!E.script || e.ctrlKey || e.metaKey || e.altKey || e.key.toLowerCase() !== "o" || (isTyping(t) && !num)) return false;
    if (e.repeat) return true;
    if (num) t.blur();
    if (e.shiftKey) setTimeout(goOpt, num ? 20 : 0); else showOpt(!E.opt);      // (after what was typed has counted)
    return true;
  }
  function optLabel() {
    const R = E.o.run, going = R && R.mode !== "board", b = $("te_optgo"); if (!b) return;
    b.classList.toggle("on", E.opt); b.innerHTML = `${going ? `optimizing ${E.o.prog ? mmss(E.o.prog.secs) : "…"}` : "optimize"} <i>O</i>`;
  }
  function renderOpt() {                                  // drawn anew: the field being typed in stays
    const el = $("te_opt"); if (!el) return;
    optLabel();
    if (!E.opt || !E.script) { el.innerHTML = ""; return; }
    const at = document.activeElement, id = at && el.contains(at) ? at.id : "";
    drawOpt(el);
    $("to_close").onclick = () => showOpt(false);
    if (id && $(id)) $(id).focus({ preventScroll: true });
  }
  const optHead = (title, sub = "", tip = "") => `<div class="ophead"><b title="${tip}">${title}</b><span class="muted">${sub}</span><button id="to_close" title="Close (O)">×</button></div>`;
  const PAGE_SECS = [[10, "10 s"], [30, "30 s"], [60, "1 min"], [120, "2 min"], [300, "5 min"], [600, "10 min"]];
  function drawOpt(el) {
    const O = E.o;
    if (O.run) {
      const p = O.prog || { tried: 0, secs: 0 };
      const how = O.run.mode === "pc" ? `on this computer${p.base ? `, ${p.base.threads} threads` : ""}` : `${{ curve: "smooth curve", numbers: "the segments' numbers", board: "the best board" }[O.run.mode]}, ${E.pool ? E.pool.size : "…"} sim workers`;
      el.innerHTML = `${optHead(`Optimizing ${O.run.f0}–${O.run.f1}`)}<div class="hint">${how}</div>
        <div class="teline"><progress id="to_bar" max="${O.run.secs}" value="${Math.min(p.secs, O.run.secs)}"></progress></div>
        <div id="to_prog" class="muted"></div>
        <div class="teline"><button id="to_stop" class="wide" title="Keeps the best so far (Shift + O)">stop <i>Shift+O</i></button></div>
        <div id="to_now"></div>`;
      optProgress();
      $("to_stop").onclick = () => { O.stopFlag = true; $("to_stop").disabled = true; };
      return;
    }
    const pc = onPc(); if (O.size === WHOLE && !pc) O.size = 0;
    const st = optPart();
    if (!st || !E.cur) { el.innerHTML = optHead("Optimize") + `<div class="hint">Click the segment on the line where the optimizer should start.</div>` + resultsHtml(); wireResults(); return; }
    const all = whole(), unit = css() ? "tick" : "frame", gate = all ? null : goalGate(st), fin = gate ? gate.frame : st.to, done = E.cur.zone !== null, mode = pc ? "pc" : optMode(st), hop = mode === "curve" ? hopIn(st) : null;
    const old = pc && !all && !O.pc.limits && Object.keys(O.limits).length > 0, crossed = !all && crossedLimits();
    const can = all ? done && st.f0 < E.cur.zone : !!gate && !old && !crossed;
    const ms = (frameTime(st.to + 1) || 0) - (frameTime(st.f0) || 0), k = st.segs.length;
    const bad = (t) => `<div class="hint bad">${t}</div>`;
    const warn = [crossed && "A limit's “at least” is above its “at most”.",
      old && `The optimizer on this computer is older than the editor: it knows no limits. Build it again with <code>sim/css/build.sh</code> (Windows: <code>sim\\css\\build.bat</code>), then restart serve.py and reload. Or let it run in the page (settings).`,
      all && !done && "This run doesn't reach the finish yet. Pick a part first.",
      !all && !gate && !O.adding && "This part's end isn't on the run: pick another part, or put a gate on the line.",
      !pc && st.n > OPT_LONG && "That's long for one search. Parts of 100–200 frames, one after another, work better.",
      hop !== null && `The run hops, ducktaps or ducks by itself at frame ${hop}, and a smooth curve can't. <button id="to_numbers">tune its numbers instead</button>`].filter(Boolean).map(bad).join("");
    el.innerHTML = `${optHead(`Optimize ${st.f0}–${st.to}`, `${k} segment${k > 1 ? "s" : ""}${ms > 0 ? ` · ${(ms / 1000).toFixed(2)} s` : ""}`, `The ${unit}s it may change: from the earliest segment you picked to the end below`)}
      ${pcNote()}
      ${endHtml(st)}
      ${all ? "" : limitsHtml(st)}
      ${all ? "" : optField("goal", `<select id="to_goal">${OPT_GOALS.map(([v, l]) => opt(v, l, O.goal)).join("")}</select>`)}
      <details id="to_set"${O.setOpen ? " open" : ""}><summary id="to_sum">settings: ${setText(st, mode, all, fin)}</summary>${settingsHtml(st, mode, all, fin, unit)}</details>
      ${warn}
      <div class="teline opgo"><button id="to_go" class="main"${can ? "" : " disabled"} title="${!all && done ? "A changed part usually makes the next ramps miss. Work from the start on: apply, then do the part after it" : ""}">optimize${O.res ? " again" : ""} <i>Shift+O</i></button>${
        pc ? `<select id="to_pcsecs" title="How long it searches">${PC_SECS.map(([v, l]) => opt(String(v), l, String(PC.secs))).join("")}</select>` : `<select id="to_secs" title="How long it searches">${PAGE_SECS.map(([v, l]) => opt(String(v), l, String(O.secs))).join("")}</select>`}</div>` + resultsHtml();
    const on = (id, f) => { if ($(id)) $(id).onchange = (e) => { if (e.target.tagName === "SELECT") e.target.blur(); f(e.target); keepPc(); renderOpt(); }; };
    const whole0 = (lo, hi, d) => (t) => { const v = Math.round(Number(t.value)); return t.value !== "" && isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d; };
    on("to_goal", (t) => { O.goal = t.value; });
    on("to_w", (t) => { O.w = priceOf(t.value); });
    on("to_mode", (t) => { O.mode = t.value; });
    on("to_pc", (t) => { PC.on = t.value === "1"; });
    on("to_duck", (t) => { O.duck = t.checked; });
    on("to_jump", (t) => { O.jump = t.checked; });
    on("to_smooth", (t) => { PC.smooth = t.checked; });
    on("to_early", (t) => { O.early = t.checked; });
    on("to_secs", (t) => { O.secs = Number(t.value); });
    on("to_hold", (t) => { PC.hold = whole0(0, 200, 15)(t); });
    on("to_short", (t) => { PC.short = whole0(0, 50, 2)(t); });
    on("to_air", (t) => { PC.air = t.checked; });
    on("to_sturdy", (t) => { PC.sturdy = t.checked; });
    on("to_threads", (t) => { PC.threads = whole0(1, Math.min(64, O.pc.cores), 0)(t); });
    on("to_pcsecs", (t) => { PC.secs = Number(t.value); });
    if ($("to_wauto")) $("to_wauto").onclick = () => { O.w = null; renderOpt(); };
    if ($("to_numbers")) $("to_numbers").onclick = () => { O.mode = "numbers"; renderOpt(); };
    $("to_set").ontoggle = (e) => { O.setOpen = e.target.open; };
    $("to_go").onclick = () => (pc ? optimizePc(st) : optimize(st, mode));
    if ($("to_pcend")) $("to_pcend").onclick = async () => { const p = O.pc; if (await OptLocal.end()) p.state = "done"; if (O.pc === p) renderOpt(); };
    wireEnd(el); if (!all) wireLimits(el);
    wireResults();
  }
  // what the folded settings say, in one line
  function setText(st, mode, all, fin) {
    const O = E.o, w = !all && O.goal === "net" ? `1 energy = ${+priceAt(fin).toFixed(3)} ms` : "", free = [O.duck && "duck", O.jump && "jumps"].filter(Boolean).join(" and ");
    const said = mode === "pc" ? [`${pcThreads()} threads`, PC.hold ? `strafes of ${PC.hold}+ ticks` : "", PC.air ? "" : "may land and jump", PC.sturdy ? "kept safe" : ""] : [css() && O.pc && O.pc.ready ? "in the page" : "", mode === "curve" ? "smooth curve" : "tunes the numbers", O.early ? "" : "full time"];
    return esc([...said, mode === "numbers" || !free ? "" : `moves ${free}`, mode !== "numbers" && PC.smooth ? "smooth turns" : "", w].filter(Boolean).join(", "));
  }
  function settingsHtml(st, mode, all, fin, unit) {
    const O = E.o, tick = 0.015, limit = /startspeed=([\d.]+)/.exec(E.pack.rules || ""), box = (id, on, label, tip = "") => `<label class="chk"${tip ? ` title="${tip}"` : ""}><input type="checkbox" id="${id}"${on ? " checked" : ""}> ${label}</label>`;
    return [
      css() && O.pc && O.pc.ready ? optField("runs", `<select id="to_pc">${opt("1", "on this computer (fast)", PC.on ? "1" : "0")}${opt("0", "in the page", PC.on ? "1" : "0")}</select>`) : "",
      mode === "pc" ? "" : optField("method", `<select id="to_mode">${opt("curve", "smooth curve (keys only)", mode)}${opt("numbers", "tune the segments' numbers", mode)}</select>`,
        mode === "curve" ? "Each frame becomes A or D with a smooth yaw. It can't do bunny hops or ducktaps." : "Keeps each segment's type and tunes its numbers and where segments meet. For bunny hop and ducktap parts."),
      !all && O.goal === "net" ? priceField(fin, unit) : "",
      mode !== "pc" ? "" : optField("shortest strafe", `<input type="number" id="to_hold" min="0" max="200" step="1" value="${PC.hold}"><span class="muted">ticks = ${(PC.hold * tick).toFixed(3)} s</span>`, "A strafe in the air stays on its side at least this long. 0: no rule. A shorter one is free when it touches a ramp for half its length or boards one, and the finish may cut the last.") +
        (PC.hold ? optField("exceptions", `<input type="number" id="to_short" min="0" max="50" step="1" value="${PC.short}"><span class="muted">in the run</span>`, "Strafes that may be shorter: at least 1 s apart, one of two the last before a boarding.") : "") +
        optField("rules", box("to_air", PC.air, "no landing or jump", "After the start zone") + box("to_sturdy", PC.sturdy, "keep it safe", "A change is only kept when as many of 24 slightly pushed copies still get there, half of them with the other server type's rounding")) +
        (limit ? `<div class="hint">Leaving the start at up to ${limit[1]} u/s, from the map's settings.</div>` : ""),
      mode === "numbers" ? "" : optField("also move", box("to_duck", O.duck, "duck") + box("to_jump", O.jump, "jumps")) + smoothField(),
      all && E.cur.zone !== null && PC.smooth ? `<div class="hint">To the finish, a jerky run is only smoothed where it still gets there. For all of it, go gate by gate.</div>` : "",
      mode === "pc" ? optField("threads", `<input type="number" id="to_threads" min="1" max="${Math.min(64, O.pc.cores)}" step="1" value="${pcThreads()}"><span class="muted">of ${O.pc.cores}</span>`)
        : optField("time", box("to_early", O.early, "stop early", "When it finds nothing better for a while")),
    ].join("");
  }
  function pcNote() {                                     // the optimizer on this computer: not built yet, or still at an earlier search
    const pc = E.o.pc; if (!css() || !pc) return "";
    if (!pc.ready) return `<div class="hint">A much faster optimizer can run on this computer. Build it once with <code>sim/css/build.sh</code> (Windows: <code>sim\\css\\build.bat</code>), then reload.</div>`;
    return ["running", "stopping"].includes(pc.state) ? `<div class="hint bad">A search started before is still going${pc.map ? ` (${esc(pc.map)})` : ""}. <button id="to_pcend">stop it</button></div>` : "";
  }
  // a view that turns as a hand on a mouse does (opt_curve.js smooth, cssopt smooth=)
  const smoothField = () => optField("view", `<label class="chk"><input type="checkbox" id="to_smooth"${PC.smooth ? " checked" : ""}> smooth turns</label>`,
    "No trembling and no snaps: the view turns like a real player's. Usually costs a few ms. A jerky part is smoothed even when that makes it slower.");
  const pcThreads = () => Math.min(64, PC.threads || Math.max(1, Math.floor(E.o.pc.cores / 2)));   // (serve.py takes up to 64)
  // "best board" on the segment's card: the picked segment (or range) flown onto a ramp as fast as it can (opt_board.js), then along it.
  // It shares the optimizer's workers and its place in the panel; a result is written in at once (one undo)
  const BOARD_SECS = 30;
  function boardHtml(rg) {
    if (E.o.run && E.o.run.mode === "board") return `<div class="teline"><button id="te_bdstop" title="ends the search and takes the best board so far">stop</button><span id="te_bdprog" class="muted">${boardProgress()}</span></div>`;
    return `<div class="teline"><button id="te_board" class="main" title="Finds the strafes that board the ramp closest to this segment with the most speed, then rides it. Changes only ${rg.k > 1 ? "these segments" : "this segment"}"${E.o.run ? " disabled" : ""}>find the best board</button>` +
      (aiming() ? `<button id="te_aim" title="Esc">click the ramp on the map… ✕</button>`
        : aimed() ? `<button id="te_aim" title="The closest ramp again">on the marked ramp ✕</button>`
        : `<button id="te_aim" title="Then click the ramp on the map that this segment should board"${E.o.run ? " disabled" : ""}>choose the ramp</button>`) + `</div>`;
  }
  // the ramp the picked segment should board: E.aim = {on: waiting for the click, f0: the segment, p, n: the point and the way it faces}
  const aimed = () => { const rg = range(); return !!(E.aim && E.aim.p && rg && rg.f0 === E.aim.f0); };
  const aiming = () => !!(E.aim && E.aim.on);
  function aimAt(hit, ray) {                              // a click on the map while choosing (app.js)
    if (!hit || !hit.face) { note("that isn't part of the map: click the ramp, or Esc", true); return; }
    const n = hit.face.normal.clone().transformDirection(hit.object.matrixWorld);
    if (n.dot(ray) > 0) n.negate();                       // the side you see
    if (n.z >= 0.7 || n.z <= 0.03) { note(`that is a ${n.z >= 0.7 ? "floor" : "wall"}, not a ramp: click the ramp, or Esc`, true); return; }
    E.aim = { on: false, f0: E.aim.f0, p: hit.point.toArray(), n: n.toArray() };
    note("the best board will be on this ramp"); renderSeg(); drawSel();
  }
  function aimOff() { E.aim = null; note(""); renderSeg(); drawSel(); }
  function boardProgress() {
    const p = E.o.prog;
    if (!p || !p.tried) return "starting…";
    return `${Math.round(p.secs)} s · ` + (p.board ? `boards at ${p.board.board}, ${Math.round(p.board.v)} u/s, loses ${p.board.lost.toFixed(1)}${p.round > 1 ? " · looking for better" : ""}` : "no board yet");
  }
  // the map's closest ramp to a point, but not skip (opt_board.js)
  function nearestRamp(p, skip) {
    if (!S.mesh) return null;
    const n = new Int32Array(S.mesh, 0, 1)[0], kind = new Uint8Array(S.mesh, 4 + n * 36, n);
    return OptBoard.nearestRamp(new Float32Array(S.mesh, 4, n * 9), n, (i) => kind[i] < 2, p, skip);
  }
  function wireBoard(rg) {
    if ($("te_board")) $("te_board").onclick = () => findBoard(rg);
    if ($("te_aim")) $("te_aim").onclick = () => {
      if (aiming() || aimed()) { aimOff(); return; }
      E.aim = { on: true, f0: rg.f0 }; note("click the ramp to board on the map · Esc cancels"); renderSeg(); drawSel();
    };
    if ($("te_bdstop")) $("te_bdstop").onclick = () => { E.o.stopFlag = true; $("te_bdstop").disabled = true; };
  }
  async function findBoard(rg) {
    typedNow();
    const O = E.o;
    if (O.run || !E.script) return;
    if (E.busy || !E.cur || E.cur.text !== E.script.text()) { note("one moment: the last edit is still playing", true); return; }
    const ramp = aimed() ? { p: E.aim.p, n: E.aim.n } : null;
    const run = O.run = { f0: rg.f0, f1: rg.f1, mode: "board", goal: "board", secs: BOARD_SECS }, script = E.script.copy(), text = script.text(), t0 = Date.now();
    E.landed = null; O.prog = null; O.stopFlag = false; O.res = null; dropGhosts(); renderOpt(); renderSeg();
    const stopped = () => O.stopFlag || O.run !== run, line = wrRun();
    let wait = 0;
    try {
      if (!E.pool) E.pool = OptPool.create(new URL(`${mapDir(E.map)}/tas/`, location.href).href);
      renderOpt();
      await Promise.race([E.pool.ready, new Promise((ok, no) => { wait = setInterval(() => { if (stopped()) no(new Error("stopped")); }, 100); })]);
      const r = await OptBoard.run({ pool: E.pool, script, f0: rg.f0, f1: rg.f1, first: E.first, records: decoded(), grav: envNum("SURF_GRAVITY", 800),
        modelsFatal: !!E.pack.models_fatal, dodge: css(), secs: BOARD_SECS, seed: (t0 % 100000) + 1, stop: stopped, ramp,
        route: (line && S.tracks[line.demo]) || null, nearest: nearestRamp, progress: (p) => {
          if (O.run !== run) return;
          const fresh = p.aim && !(O.prog && O.prog.aim);
          O.prog = { tried: p.tried, round: p.round, aim: p.aim, board: p.best, secs: (Date.now() - t0) / 1000 };
          if (fresh) drawSel();                               // the ramp it goes for, marked on the map
          optProgress(); if ($("te_bdprog")) $("te_bdprog").textContent = boardProgress();
        } });
      if (O.run !== run) return;                              // the map closed meanwhile
      O.run = null;
      if (E.script.text() !== text) note("the script changed meanwhile, so the board was dropped: press it again", true);
      else if (!r.op && O.stopFlag) note("stopped: nothing better found so far");
      else if (!r.op && r.was) note("nothing better found: the board stays as it is");
      else if (!r.op) {
        E.landed = r.aim && !ramp ? { text, p: r.aim, label: "the ramp it tried" } : null; drawSel();
        const which = ramp || r.aim ? "the marked ramp" : "a ramp";
        note(r.hit ? `every line it found to ${which} hits something on the way or hits the ramp too hard. Nothing was changed. Fly the first part of the way yourself and use this on the segment after it, or try with the segment ducked or not (F)`
          : r.far ? `${which} is further than this segment goes. Make it about ${r.far} frames longer${rg.f1 < script.total - 1 ? ", or shift-click the segments after it to pick them too" : ""}`
          : r.rides > 1 ? `no way found to ${which}: there are still ${r.rides.toFixed(1)} s to ride before it. Ride this one to its end first, then try from a segment there`
          : `${which === "a ramp" ? "no ramp is in reach" : which + " is out of reach"}. Steer the run closer first${ramp ? "" : ", or choose another ramp"}`, true);
      }
      else if (edit(r.op)) {
        select(r.board + 1);                                  // the ride: to go on from there
        const said = `boards at frame ${r.board} with ${Math.round(r.v)} u/s, the touch takes ${r.lost.toFixed(1)}` +
          `${r.was ? ` (before: ${r.was.lost.toFixed(1)})` : ""}` +
          `${r.scraped >= HIT_BAD ? `; it brushes against something on the way and loses ${Math.round(r.scraped)}` : ""}` +
          `${r.extra ? `; the segment is ${r.extra} frames longer` : ""}`;
        note(said + " · Z undoes it");
        E.landed = { text: E.script.text(), p: r.at, label: "boards here" };
        E.said = { text: E.script.text(), said, f0: rg.f0, board: r.board, last: r.last };
        if (!E.busy && E.cur) sayBoard(E.cur);
      }
    } catch (e) {
      if (O.run !== run) return;
      O.run = null;
      if (O.stopFlag) note("stopped"); else { if (!(e instanceof TasScript.EditError)) { if (E.pool) E.pool.close(); E.pool = null; } note("✗ best board: " + e.message, true); }
    } finally { clearInterval(wait); }
    renderOpt(); renderSeg(); drawSel();
  }
  // the board's note once more when the run is played, with what else happens in the segment: a hit of HIT_BAD u/s or more, a fall
  const HIT_BAD = 50;
  function sayBoard(res) {
    const B = E.said;
    if (!B || res.text !== B.text) return;
    E.said = null;
    const T = res.track, k = B.board - res.i0, bad = [];     // (the touch itself is in the note already)
    const end = Math.min(B.last, res.fell ? res.fell.f : Infinity);
    const hit = gainsOf(T).hits.filter((h) => h.loss >= HIT_BAD && h.i + res.i0 >= B.f0 && h.i + res.i0 <= end && (h.b < k - 2 || T.t[h.a] > T.t[k] + 100)).sort((a, b) => b.loss - a.loss)[0];
    if (hit) bad.push(`the run hits something at frame ${hit.i + res.i0} and loses ${Math.round(hit.loss)} u/s`);
    if (res.fell && res.fell.f >= B.f0 && res.fell.f <= B.last) bad.push(`it ${res.fell.dies ? "dies" : "falls"} at frame ${res.fell.f}`);
    if (bad.length) note(`${B.said}. But ${bad.join(", and ")} · Z undoes it`, true);
  }
  const optField = (name, ctl, tip) => `<div class="tefield"${tip ? ` title="${esc(tip)}"` : ""}><span>${name}</span><div class="ctl">${ctl}</div></div>`;
  async function optimizePc(st) {
    typedNow();
    const O = E.o, map = E.map;
    if (O.run || !E.cur || !E.script) return;
    if (E.script.startAt() && !O.pc.starts) { note("✗ the start was moved: restart serve.py to optimize this run on this computer", true); return; }
    const script = E.script.copy(), text = script.text(), g = whole() ? null : goalGate(st), goal = g ? O.goal : "time", limits = g ? O.limits : {};
    const last = g ? g.frame : st.f1, w = priceAt(last), run = { f0: st.f0, f1: last, mode: "pc", goal, limits, secs: PC.secs };
    O.run = run; O.prog = null; O.stopFlag = false; O.res = null; dropGhosts(); renderOpt();
    try {
      const done = await OptLocal.run({ map, script: text, f0: st.f0, f1: st.f1, goal, w: goal === "net" ? w : 0, datum: envNum("SURF_DATUM", 0), secs: PC.secs, seed: Date.now() % 100000,
        threads: pcThreads(), hold: PC.hold, short: PC.short, air: PC.air ? 1 : 0, sturdy: PC.sturdy ? 1 : 0, smooth: PC.smooth ? SMOOTH : 0, duck: O.duck ? 1 : 0, jump: O.jump ? 1 : 0,
        ...limits, gate: g && [g.x, g.y, g.yaw, g.w, g.zlo, g.zhi, g.tilt || 0] },
      { stop: () => O.stopFlag || O.run !== run, progress: (p) => {
        if (O.run !== run) return;
        const cost = (s) => (s.cost === null ? 1e9 : s.cost), had = !!(O.prog && O.prog.base);
        O.prog = { ...p, c0: cost(p.base.score), best: cost(p.score), broken: p.score.broken, jerks0: p.base.score.jerks, jerks: p.score.jerks, j: OptLocal.judged(p.score), j0: OptLocal.judged(p.base.score) };
        const s = p.found || p.score;                         // (found: nothing better yet, the best of what it tried)
        if (p.found) O.prog.j = OptLocal.judged(s);
        O.prog.shown = cost(s);
        if (p.line && run.seen !== s.cost) { run.seen = s.cost; drawLive(p.line, O.prog.shown); }
        if (had) optProgress(); else renderOpt();
      } });
      if (O.run !== run) return;                              // the map closed meanwhile
      const r = OptLocal.result(done, script, `optimized ${st.f0}–${last}`);
      O.res = { r, f0: st.f0, f1: last, to: last, mode: "pc", goal, limits, text, cands: r.top.map((c, k) => ({ ...c, k, whole: undefined })) };
      O.run = null;
      note(r.op ? `optimizer: ${gainText(goal, r.c0, r.cost)} on ${st.f0}–${last} in ${r.tried} tries (${mmss(r.secs)})` : `optimizer: nothing better than the run as it is in ${r.tried} tries`);
      renderOpt(); if (E.script.text() === text) playGhosts();
      if (r.found && r.line && E.script.text() === text) drawLive(r.line, r.found.cost);
    } catch (e) {
      if (O.run !== run) return;
      O.run = null; note("✗ optimizer: " + e.message, true); renderOpt();
      const now = await OptLocal.probe();                     // still going there? then the panel can stop it
      if (now && E.map === map && !O.run) { O.pc = now; renderOpt(); }
    }
  }
  // what a result does to the rules, and how many pushed copies of it still get there
  function pcText(x) {
    if (x.sturdy === undefined) return "";
    return [x.broken ? `<span class="pos">breaks the rules ${x.broken} time${x.broken > 1 ? "s" : ""}</span>` : "", x.later ? `<span class="pos">breaks the rules ${x.later}× more after the gate</span>` : "", x.sturdy >= 0 ? `safe ${x.sturdy}/24` : ""].filter(Boolean).join(" · ");
  }
  // how jerky the run as it is was, and what is left of that in a result
  const jerkText = (n, was) => (was ? `${n ? `jerky on ${n} frame${n > 1 ? "s" : ""}` : "smooth"}` : "");
  function optProgress() {
    const O = E.o, p = O.prog, el = $("to_prog"); optLabel();
    if (!el || !O.run) return;
    const bar = $("to_bar"); if (bar && p) bar.value = Math.min(p.secs, O.run.secs);
    const better = p && (p.best < p.c0 || (p.jerks0 && p.best < OptRun.THERE));
    el.textContent = p ? [`${p.tried} tried`, `${mmss(p.secs)} of ${mmss(O.run.secs)}`, p.best !== undefined && p.c0 !== undefined && !better ? "nothing better yet" : "", p.broken ? `breaks the rules ${p.broken}×` : ""].filter(Boolean).join(" · ") : O.run.mode === "pc" ? "starting…" : "starting the sim workers…";
    const at = $("to_now"), shown = p && (p.shown !== undefined ? p.shown : p.best); if (!at) return;
    at.innerHTML = p && p.j ? resTable(resRow({ name: "now", j: p.j0, limits: O.run.limits }) +
      resRow({ color: liveColor(shown), name: better ? "best so far" : "best try", goal: O.run.goal, c0: p.c0, cost: shown, j: p.j, was: p.j0, limits: O.run.limits, more: [p.best < OptRun.THERE ? jerkText(p.jerks || 0, p.jerks0) : ""] })) : "";
  }
  async function optimize(st, mode) {
    typedNow();
    const O = E.o;
    if (O.run || !E.cur) return;
    const gate = goalGate(st), limits = O.limits;
    if (!gate) { note("✗ optimizer: this part's end isn't on the run: pick another part", true); return; }
    const fin = gate.frame;
    const score = { goal: O.goal, limits };
    if (O.goal === "net") score.w = priceAt(fin);
    const run = O.run = { f0: st.f0, f1: st.to, mode, goal: O.goal, limits, secs: O.secs };
    O.prog = null; O.stopFlag = false; O.res = null; dropGhosts();
    renderOpt();
    const text = E.script.text();
    let wait = 0;
    try {
      if (!E.pool) { E.pool = OptPool.create(new URL(`${mapDir(E.map)}/tas/`, location.href).href); renderOpt(); }
      await Promise.race([E.pool.ready, new Promise((ok, no) => { wait = setInterval(() => { if (O.stopFlag || O.run !== run) no(new Error("stopped")); }, 100); })]);
      clearInterval(wait);
      const t0 = Date.now();
      const r = await OptRun.run({ pool: E.pool, text, f0: st.f0, f1: st.f1, gates: [gate], score, mode, duck: O.duck, jump: O.jump, smooth: mode === "curve" && PC.smooth ? SMOOTH : 0, records: decoded(),
        datum: envNum("SURF_DATUM", 0), grav: envNum("SURF_GRAVITY", 800), dead: true, secs: O.secs,
        stageTele: E.pack.stage_teleports || [], modelsFatal: !!E.pack.models_fatal, evals: 1e9, seed: (t0 % 100000) + 1,
        until: true, patience: O.early ? 12 : 0, stop: () => O.stopFlag || O.run !== run,
        line: (pts, cost) => { if (O.run === run) drawLive(pts, cost); },
        progress: (p) => { if (O.run === run) { O.prog = p; optProgress(); } } });
      if (O.run !== run) return;                                   // the map closed meanwhile
      const cands = (r.op ? r.top : []).slice(0, 3).map((c, k) => ({ ...c, k, whole: undefined }));
      O.res = { r, f0: st.f0, f1: st.f1, to: st.to, mode, goal: O.goal, limits, text, cands };
      O.run = null;
      note(r.op ? `optimizer: ${gainText(O.res.goal, r.c0, r.cost)} on ${st.f0}–${st.to} in ${r.tried} tries (${mmss(r.secs)})` : `optimizer: nothing better than the run as it is in ${r.tried} tries`);
      renderOpt();
      if (E.script.text() === text) playGhosts();            // (else when it is that script again: changed())
    } catch (e) {
      clearInterval(wait);
      if (O.run !== run) return;
      O.run = null; if (E.pool) E.pool.close(); E.pool = null;   // the next search starts them afresh
      note("✗ optimizer: " + e.message, true);
      renderOpt();
    }
  }
  function optStop() { if (E.o.run) { E.o.stopFlag = true; E.o.run = null; } }
  function resultsHtml() {
    const R = E.o.res;
    if (!R) return "";
    const { r } = R, same = R.text === E.script.text(), clear = `<button id="to_clear" title="Drop these results">clear</button>`;
    const now = resRow({ name: "now", j: r.j0, limits: R.limits, more: [jerkText(r.jerks0, r.jerks0), pcText(r), r.note ? esc(r.note) : ""] });
    const line = (c) => (c.whole === undefined ? "whole run: playing…" : c.whole === null ? "whole run: no finish" :
      `whole run ${time(c.whole)}${E.cur && E.cur.time !== null ? ` <span class="${c.whole - E.cur.time > 0 ? "pos" : c.whole - E.cur.time < 0 ? "neg" : "muted"}">${timeD(c.whole - E.cur.time)}</span>` : ""}`);
    let say = "", rows = "";
    if (!same) say = `<div class="hint bad">The script changed since this run: run it again.</div>`;
    else if (R.cands.length) {
      if (R.cands[0].cost >= OptScore.LIMIT_COST) say = `<div class="hint bad">No line within the limits was found. These come closest.</div>`;
      rows = R.cands.map((c) => resRow({ color: "#" + GHOST_COLORS[c.k].toString(16).padStart(6, "0"), name: c.k + 1, goal: R.goal, c0: r.c0, cost: c.cost, j: c.j, was: r.j0, limits: R.limits,
        more: [line(c), jerkText(c.jerks || 0, r.jerks0), pcText(c), R.steer && (c.steered === undefined || c.steered === null) ? "steering the rest…" : ""],
        tip: [c.cutAt ? `changes ${R.f0}–${c.cutAt}` : "", R.steer && c.steered ? `the rest steered (${c.steered} yaws)` : "", c.describe || ""].filter(Boolean).join(" · "),
        button: `<button data-apply="${c.k}" title="Write it into the script (one undo)">apply</button>` })).join("");
    } else {
      say = r.c0 >= OptScore.LIMIT_COST && r.c0 < OptRun.THERE ? `<div class="hint bad">No line within the limits was found, nor one closer to them than the run is. Allow more, give it more time, or start from an earlier segment.</div>`
        : `<div class="hint">Nothing better than the run as it is. Try a shorter stretch, more time, or other settings.</div>`;
      if (r.found) rows = resRow({ color: liveColor(r.found.cost), name: "best", goal: R.goal, c0: r.c0, cost: r.found.cost, j: r.found.j, was: r.j0, limits: R.limits });
    }
    return `<div class="ophead opres"><span class="muted" title="${r.tried} tries in ${mmss(r.secs)}${R.mode === "pc" ? " on this computer" : ""}">Results for ${R.f0}–${R.to}</span>${clear}</div>${say}${same ? resTable(now + rows) : ""}`;
  }
  function wireResults() {
    for (const b of document.querySelectorAll("#te_opt [data-apply]")) b.onclick = () => optApply(Number(b.dataset.apply));
    if ($("to_clear")) $("to_clear").onclick = () => { E.o.res = null; dropGhosts(); renderOpt(); };
  }
  function optApply(k) {
    const R = E.o.res, c = R && R.cands[k];
    if (!c || R.text !== E.script.text()) return;
    const f0 = R.f0;
    E.o.res = null; dropGhosts();
    if (edit(c.final || c.op)) { note(`optimizer result #${k + 1} applied to ${R.f0}–${R.to} (one undo); the whole run plays again${inLink() ? "" : ". Too many edits for a link now: save them in the Files tab"}`); select(f0); }
  }
  // the best 3 played whole by the editor's sim: their whole-run times and dashed lines on the map
  function playGhosts() {
    const R = E.o.res;
    if (!R || !R.cands.length) return;                     // (the best try stays on the map)
    dropGhosts();
    R.steer = R.mode !== "pc";                               // the frames after the gate: their keys, their yaws turned with the new travel
    for (const c of R.cands) {
      c.whole = undefined; c.final = null; c.steered = null;
      let sc;
      try { sc = E.script.copy(); sc.apply(c.op); } catch (e) { c.whole = null; continue; }
      c.sc = sc; c.gid = ++E.runId;
      if (R.steer) E.worker.postMessage({ type: "runrel", id: `s${c.gid}:${c.k}`, script: sc.text(), was: E.cur.rec.slice().buffer, rel: (c.cutAt || R.f1) + 1 });
      else { c.final = c.op; E.worker.postMessage({ type: "run", id: `g${c.gid}:${c.k}`, script: sc.text() }); }
    }
  }
  // steer the rest: the candidate played with relative yaws after its gate crossing; those yaws written back (set_yaws)
  // and the result played as a plain script (what the game would play): its time is the one shown
  function onSteer(m) {
    const R = E.o.res;
    const [id, k] = m.id.slice(1).split(":").map(Number);
    const c = R && R.cands[k];
    if (!c || c.gid !== id) return;
    if (m.rc !== 0) { c.whole = null; c.steered = 0; renderOpt(); return; }
    const st = OptRun.steerOp(c.sc, OptScore.decode(new Uint8Array(m.records)), (c.cutAt || R.f1) + 1);
    c.steered = st ? st.yaws.length : 0;
    c.final = st ? { op: "multi", label: `${c.op.label || "optimizer result"}, the rest steered`, ops: (c.op.op === "multi" ? c.op.ops : [c.op]).concat([st]) } : c.op;
    let text;
    try { const sc = E.script.copy(); sc.apply(c.final); text = sc.text(); } catch (e) { c.final = c.op; text = c.sc.text(); c.steered = 0; }
    E.worker.postMessage({ type: "run", id: `g${c.gid}:${c.k}`, script: text });
    renderOpt();
  }
  function onGhost(m) {
    const R = E.o.res;
    const [id, k] = m.id.slice(1).split(":").map(Number);
    const c = R && R.cands[k];
    if (!c || c.gid !== id) return;
    const rec = new Uint8Array(m.records);
    if (m.rc !== 0 || !rec.length) { c.whole = null; renderOpt(); return; }
    c.whole = timing(rec, m.zone, m.start, m.clock).time;
    const dv = new DataView(rec.buffer), n = rec.length / TasTrack.REC, pts = [];
    const end = Math.min(n, (R.r.end || R.f1) + 1);
    let px = null;
    for (let f = Math.max(0, R.f0 - 1); f < end; f++) {
      const o = f * TasTrack.REC, x = dv.getFloat32(o + 72, true), y = dv.getFloat32(o + 76, true), z = dv.getFloat32(o + 80, true);
      if (px && Math.hypot(x - px[0], y - px[1]) > 300) break;
      pts.push(x, y, z + 3 + k); px = [x, y];
    }
    if (pts.length >= 6) {
      const g = new THREE.BufferGeometry(); g.setAttribute("position", new THREE.Float32BufferAttribute(pts, 3));
      const line = new THREE.Line(g, new THREE.LineDashedMaterial({ color: GHOST_COLORS[k], dashSize: 24, gapSize: 16, depthTest: false, transparent: true, opacity: k ? 0.7 : 1 }));
      line.computeLineDistances(); line.renderOrder = 6;
      E.o.ghosts.push(line); scene.add(line);
    }
    renderOpt();
  }
  // while a search runs: its best try so far, drawn as it gets better (pts: x, y, z after x, y, z). Red: outside the limits, or it misses the gate
  function drawLive(pts, cost) {
    dropGhosts(); if (!pts || pts.length < 6) return;
    const L = TasLines.live(pts, cost < OptScore.LIMIT_COST ? LIVE[0] : LIVE[1]);
    E.o.ghosts.push(L); scene.add(L);
  }
  function dropGhosts() { for (const l of E.o.ghosts) { scene.remove(l); l.geometry.dispose(); l.material.dispose(); } E.o.ghosts = []; }

  // ---------------------------------------------------------------- the panel
  function status(t, bad) { const el = $("te_status"); el.textContent = t; el.classList.toggle("bad", !!bad); }
  function note(t, bad) { const el = $("te_note"); el.textContent = t; el.classList.toggle("bad", !!bad); renderKeys(); }   // (the keys panel sits below it)
  const wrRun = () => S.runs.filter((r) => !r.tas && r.time_ms).reduce((a, r) => (a && a.time_ms <= r.time_ms ? a : r), null) || S.runs.find((r) => r.wr) || S.runs.find((r) => r.ref) || null;
  // CS:S times as KSF's timer has them, to 0.1 ms: ticks are 15 ms
  const time = (ms) => (css() ? (ms / 1000).toFixed(4) : fmt(ms));
  const timeD = (ms) => (css() ? (ms > 0 ? "+" : ms < 0 ? "−" : "±") + Math.abs(ms / 1000).toFixed(4) : fmtD(ms));
  const gap = (x) => `<span class="num ${x > 0 ? "pos" : x < 0 ? "neg" : "muted"}">${timeD(x)}</span>`;
  function renderTimes() {
    const el = $("te_times");
    if (!E.cur) { el.innerHTML = ""; return; }
    const wr = wrRun(), t = E.cur.time;
    // CS:S: servers such as KSF limit the speed out of the start zone; a faster start has no time
    const cap = css() ? startCap() : 0, left = E.cur.left;
    const fast = cap && left > cap;
    let h = fast ? `<span class="big none" title="The timer only starts at ${cap} u/s or less, as on KSF">start too fast</span>`
      : t === null ? `<span class="big none" title="The run doesn't reach the finish yet">no finish yet</span>`
      : `<span class="big" title="The sim's time: from leaving the start zone (frame ${E.cur.t0f}) to the finish${css() ? ", between ticks as KSF's timer has it" : ""}">${time(t)}</span>`;
    if (cap && left) h += `<span class="${fast ? "pos" : "muted"}" title="Your speed out of the start zone, and the limit"><small>start</small>${left.toFixed(0)} / ${cap} u/s</span>`;
    if (wr) h += `<span title="${esc(wr.player)}"><small>${wr.ref && !wr.wr ? "best" : "WR"} ${time(wr.time_ms)}</small>${t === null ? "" : gap(t - wr.time_ms)}</span>`;
    if (t !== null && E.prev && E.prev.time !== null) h += `<span><small>last edit</small>${gap(t - E.prev.time)}</span>`;
    el.innerHTML = h;
  }

  // ---------------------------------------------------------------- the comparison at the top of the panel
  // The edited run now, and against the WR and one more run, when one is picked:
  // each is read where IT passed the same place, so the differences say what this line gained or lost up to here. Where
  // the other run never came near, the same moment is used and there's no time gap.
  function cmpDemo() { const d = E.cmp && E.cmp.startsWith("branch:") ? "editB" : E.cmp; return S.tracks[d] ? d : null; }
  function against(demo, a, t) {
    const G = S.tracks[demo], tg = TasLines.passed(G, [a.x, a.y, a.z], t), b = atTime(G, tg === null ? t : tg);
    return { b, gap: tg === null ? null : t - tg };
  }
  // a point of another run that was clicked: the table shows that run there, and the edited one where it passes the same place,
  // until the playhead moves. The picked segment stays as it is
  function read(demo, i) { E.read = { demo, i, at: S.t }; hud(); }
  function readStep(d) { const T = S.tracks[E.read.demo]; read(E.read.demo, Math.max(0, Math.min(T.n - 1, E.read.i + d))); }
  function unread() {
    if (E.readGroup) { scene.remove(E.readGroup); TasLines.dispose(E.readGroup); E.readGroup = null; }
    if (!E.read) return false;
    E.read = null; E.hudKey = ""; return true;
  }
  const nums = (a) => [a.speed, energySpeed(a.speed, a.vz, a.z, envNum("SURF_DATUM", S.datum)), Math.hypot(a.speed, a.vz), a.z, a.vz];
  function hud() {
    if (!E.cur || !S.tracks.edit) return;
    if (E.read && (S.playing || S.t !== E.read.at || !selRuns().some((r) => r.demo === E.read.demo) || !(E.read.i < S.tracks[E.read.demo].n))) unread();
    const T = S.tracks.edit, t = Math.min(S.t, T.t[T.n - 1]), a = atTime(T, t), f = frameAt(t), s = segOf(f), wr = wrRun(), ca = cmpDemo();
    const key = [t, S.t > t, E.runId, ca, S.runs.length, s && s.f0, E.read && E.read.demo + ":" + E.read.i].join();
    if (key === E.hudKey) return;                         // the same moment of the same runs
    E.hudKey = key;
    const n0 = (x) => { const v = Math.round(x); return v === 0 ? "0" : v.toLocaleString("en").replace("-", "−"); }, sg = (x) => (Math.round(x) > 0 ? "+" : "") + n0(x);
    const mine = nums(a), row = (name, col, v, cls) => `<tr class="${cls || ""}"><td><span class="sw" style="background:${col}"></span> ${esc(name)}</td>${v.map((x) => `<td>${n0(x)}</td>`).join("")}</tr>`;
    const wrName = wr && (wr.ref && !wr.wr ? wr.name : `WR ${wr.player}`), HEAD = `<table><tr><th></th><th>speed</th><th>energy</th><th>3D</th><th>height</th><th title="vertical speed">up/dn</th></tr>`;
    const diff = (m, v) => m.map((x, i) => { const y = x - v[i], c = i > 2 || !Math.round(y) ? "" : y > 0 ? "good" : "bad"; return `<td class="${c}">${sg(y)}</td>`; }).join("");
    if (E.read) { hudRead({ n0, row, diff, HEAD, name: E.read.demo === "editB" ? E.other.label : wr && wr.demo === E.read.demo ? wrName : runName(S.runs.find((r) => r.demo === E.read.demo)) }); return; }
    let h = `<div class="ht"><b>${fmt(Math.max(0, t))}</b><span>frame ${f}${s ? ` · ${esc(segLabel(s))}` : ""}${t < 0 ? " · before the timer" : S.t > T.t[T.n - 1] ? " · the TAS ends here" : ""}</span></div>
      ${HEAD}` + row("TAS edit", B_COLOR, mine);
    const list = [];
    if (wr && S.tracks[wr.demo]) list.push([wrName, wr.color, wr.demo]);
    const cr = ca && S.runs.find((r) => String(r.demo) === String(ca));
    if (cr && (!wr || cr.demo !== wr.demo)) list.push([runName(cr), cr.color, cr.demo]);
    if (S.tracks.editB && ca !== "editB") list.push([E.other.label, OTHER_COLOR, "editB"]);      // an A/B test's other half
    let said = "";                                         // which moment of the other runs the rows under it are from
    for (const [name, col, demo] of list) {
      const { b, gap: g } = against(demo, a, t), v = nums(b), when = g === null ? "at the same time (doesn't pass your position)" : "when passing your position";
      if (when !== said) h += `<tr class="at"><td colspan="6">${said = when}</td></tr>`;
      const gt = g === null ? `<td>TAS is</td>` : `<td title="the TAS, in time at this place" class="${g > 0.5 ? "bad" : g < -0.5 ? "good" : ""}">${Math.abs(g) < 0.5 ? "level" : `${fmt(Math.abs(g))} s ${g > 0 ? "behind" : "ahead"}`}</td>`;
      h += row(name, col, v) + `<tr class="d" data-vs="${esc(demo)}">${gt}${diff(mine, v)}</tr>`;
    }
    $("te_hudt").innerHTML = h + "</table>";
  }
  function hudRead({ n0, row, diff, HEAD, name }) {
    const { demo, i } = E.read, G = S.tracks[demo], T = S.tracks.edit, col = demo === "editB" ? OTHER_COLOR : S.runs.find((r) => r.demo === demo).color;
    const b = atTime(G, G.t[i]), v = nums(b), t = TasLines.passed(T, [b.x, b.y, b.z], G.t[i]);
    let h = `<div class="ht"><b>${fmt(Math.max(0, G.t[i]))}</b><span>${esc(name)}, where you clicked</span>
        <button data-step="-1" title="One tick back (←)">‹</button><button data-step="1" title="One tick on (→)">›</button><button data-step="0" title="Back to the playhead (Esc)">×</button></div>
      ${HEAD}` + row(name, col, v);
    if (t === null) h += `<tr class="d"><td colspan="6">the TAS doesn't come past here</td></tr>`;
    else {
      const m = nums(atTime(T, t)), g = t - G.t[i];
      h += `<tr class="at"><td colspan="6">when passing that spot</td></tr>` + row("TAS edit", B_COLOR, m) + `<tr class="d" data-vs="${esc(demo)}"><td title="the TAS, in time at this place" class="${g > 0.5 ? "bad" : g < -0.5 ? "good" : ""}">${Math.abs(g) < 0.5 ? "level" : `${fmt(Math.abs(g))} s ${g > 0 ? "behind" : "ahead"}`}</td>${diff(m, v)}</tr>`;
    }
    const el = $("te_hudt"); el.innerHTML = h + "</table>";
    for (const x of el.querySelectorAll("[data-step]")) x.onclick = () => { const d = Number(x.dataset.step); if (d) readStep(d); else { unread(); hud(); } };
    if (E.readGroup) { scene.remove(E.readGroup); TasLines.dispose(E.readGroup); }
    E.readGroup = new THREE.Group(); scene.add(E.readGroup);
    TasLines.mark(E.readGroup, [b.x, b.y, b.z], TasLines.RIDE, 0.022, `speed ${n0(v[0])} · up/dn ${n0(v[4])}`, 1);
  }
  function renderCmpPick() {
    const wr = wrRun(), cur = E.cmp;
    $("te_cmp").innerHTML = `<option value="">nothing more</option>` + S.runs.filter((r) => !r.edit && !r.branch && r !== wr)
      .map((r) => `<option value="${esc(r.demo)}"${String(r.demo) === String(cur) ? " selected" : ""}>${esc(runName(r))} · ${fmt(r.time_ms)}</option>`).join("")
      + (Branches.pair(E.list, E.at) ? "" : E.list.filter((b) => b !== E.at).map((b) => opt("branch:" + b.name, "branch: " + b.name, cur)).join(""));
  }
  function pickCmp() {
    E.cmp = $("te_cmp").value; E.hudKey = ""; syncOther();
    if (E.cmp) { const r = S.runs.find((x) => String(x.demo) === E.cmp); if (r && !S.sel.has(r.demo) && S.sel.size < MAX_RUNS) { S.sel.add(r.demo); refresh(false); drawSel(); } }
    hud();
  }

  // ---------------------------------------------------------------- how to begin (until the first edit)
  function firstMove() { return E.segs.find((s) => !s.locked && s.type !== "none") || E.segs.find((s) => !s.locked) || null; }
  function renderStart() {
    const el = $("te_start"), s = E.cur && E.script && !E.ops.length && E.sel === null ? firstMove() : null;
    if (!s) { el.innerHTML = ""; return; }
    const full = E.baseName === "starter" ? (E.scripts || []).filter((x) => x.name !== "starter") : [];
    el.innerHTML = `<div class="tecard" style="margin:0 0 10px"><h3>Start your TAS</h3>
      <button class="main" id="te_go">start at frame ${s.f0}</button>
      <ol><li>The thick line is your run. It begins as one long strafe off the start.</li>
        <li><b>Left-drag</b> the yellow part to set how long it lasts, <b>right-drag</b> to bend it.</li>
        <li>Pick the next part, choose how it strafes, and carry on to the finish.</li></ol>
      ${full.map((x) => `<button data-full="${esc(x.name)}" title="A whole run to look at or to change">edit ${esc(x.label)}</button>`).join(" ")}</div>`;
    for (const b of el.querySelectorAll("[data-full]")) b.onclick = () => pickBase(b.dataset.full);
    $("te_go").onclick = () => {                          // there, from behind, with the mouse free to drag
      setFollow("chase:edit"); select(s.f0, true); setFollow(""); S.camRun = "edit";
    };
  }
  function segLabel(s) {
    if (s.kind === "keys") return `keys ${s.key ? s.key.toUpperCase() : "–"}${s.duck ? " +duck" : ""}`;
    const t = { maxaccel: "max accel", maxangle: "max angle", maxdecel: "max decel", alternate: "alternate", yawspeed: "yaw speed",
      yawoffset: "accel+offset", smooth: "smooth accel", none: "no strafe", other: "other" }[s.type] || s.type;
    let v = "";
    if (s.type === "alternate") v = ` ${s.side} /${s.alt_n}${s.alt_off ? " " + s.alt_off + "°" : ""}`;
    else if (s.type === "yawoffset" || s.type === "smooth") v = ` ${s.side} ${s.offset >= 0 ? "+" : ""}${s.offset}°`;
    else if (s.type === "yawspeed") v = ` ${s.side}, ${turning(s.side, s.yaw)}`;
    else if (s.side === "yaw") v = ` → ${s.yaw}°`;
    else if (s.side) v = " " + s.side;
    return t + v;
  }
  const extras = (s) => [s.bhop && "hop", s.autojump && "jump", s.ducktap && "ducktap", s.dbc && "dbc", s.jump && (s.kind === "bulk" || s.n > 1 ? "+jump" : "press"),
    s.kind === "bulk" && s.duck && "duck", s.cmd && "cmd"].filter(Boolean).join(" ");
  function segRow(s, on, part) {                          // part: the optimizer would change it
    return `<tr data-f="${s.f0}" class="${on ? "sel" : part ? "part" : ""}${s.f0 <= E.lastFrame && E.lastFrame <= s.f1 ? " now" : ""}"><td class="num">${s.f0}</td><td class="num muted">${s.f1}</td>
      <td><span class="sd" style="background:${TasLines.css(TasLines.sideColor(s))}"></span>${esc(segLabel(s))}</td><td class="muted">${esc(extras(s))}${s.marks.length ? " ⚑" + esc(s.marks.join(", ")) : ""}</td></tr>`;
  }
  function renderAll() {
    renderTimes(); renderStart(); renderStartRow(); renderBranches(); E.hudKey = "";
    $("te_undo").disabled = !E.ops.length; $("te_redo").disabled = !E.redo.length; $("te_reset").disabled = !E.ops.length;
    const bs = $("te_base");
    if (E.scripts) bs.innerHTML = E.scripts.map((x) => opt(x.name, x.label, E.baseName)).join("");
    $("te_baserow").style.display = E.scripts && E.scripts.length > 1 ? "" : "none";
    if (!E.script) { $("te_segs").innerHTML = ""; $("te_seg").innerHTML = ""; return; }
    E.segs = E.script.editSegments();
    if (E.sel !== null && !segOf(E.sel)) E.sel = null;
    const open = E.segs.filter((s) => !s.locked).length;
    $("te_count").textContent = `${open} segment${open === 1 ? "" : "s"} · ${E.ops.length} edit${E.ops.length === 1 ? "" : "s"}`;
    const rg0 = range(), rg = rg0 && rg0.k > 1 ? rg0 : null, part = optOn() ? optPart() : null;
    let h = "";
    for (const s of E.segs) if (!s.locked) {
      const on = rg ? s.f0 >= rg.f0 && s.f1 <= rg.f1 : E.sel !== null && s.f0 <= E.sel && E.sel <= s.f1;
      h += segRow(s, on, !!part && s.f0 >= part.f0 && s.f0 <= part.to);
    }
    $("te_segs").innerHTML = `<tr><th class="num">start</th><th class="num">end</th><th>strafe</th><th></th></tr>` + h;
    renderSeg();
    renderOpt();
    drawSel();
  }
  // a number being typed plays after a moment's pause; anything else that happens first plays it at once (typedNow)
  let live = null;
  function typedNow() { const L = live; if (!L) return; live = null; clearTimeout(L.timer); L.go(); }
  // the card drawn again without replacing its fields and buttons, so typing keeps its caret and a click its button:
  // false when it's another shape. keep: the field being typed in
  function sameCard(el, html, keep) {
    const t = document.createElement("template"); t.innerHTML = html;
    const fits = (a, b) => a.nodeName === b.nodeName && a.id === b.id && a.childNodes.length === b.childNodes.length && [...a.childNodes].every((x, i) => fits(x, b.childNodes[i]));
    const kids = [...t.content.childNodes];
    if (el.childNodes.length !== kids.length || !kids.every((x, i) => fits(el.childNodes[i], x))) return false;
    const put = (a, b) => {
      if (a.nodeType === 3) { if (a.data !== b.data) a.data = b.data; return; }
      for (const n of a.getAttributeNames()) if (!b.hasAttribute(n)) a.removeAttribute(n);
      for (const n of b.getAttributeNames()) if (a.getAttribute(n) !== b.getAttribute(n)) a.setAttribute(n, b.getAttribute(n));
      if (a.tagName === "INPUT" && a !== keep) a.value = b.value;
      a.childNodes.forEach((x, i) => put(x, b.childNodes[i]));
    };
    kids.forEach((x, i) => put(el.childNodes[i], x));
    return true;
  }
  function opt(v, label, sel) { return `<option value="${esc(v)}"${v === sel ? " selected" : ""}>${esc(label)}</option>`; }
  const press = (k, shift) => key({ key: k, shiftKey: !!shift, target: document.body });       // a button = its key
  function activeKeys(s) {                                // the buttons lit for a segment
    const on = new Set();
    if (s.side === "yaw") on.add("7");                    // (with the type it strafes by; a side button ends it)
    if (s.kind === "bulk") on.add({ yawoffset: "1", yawspeed: "2", alternate: "3", maxaccel: "4", maxdecel: "5", maxangle: "6", smooth: "8", none: "0" }[s.type]);
    const side = s.kind === "keys" ? s.key : s.side;
    if (side === "l" || side === "r") on.add(side); else if (side === "best") on.add("c");
    for (const [k, v] of [["f", s.duck], ["u", s.autojump], ["h", s.bhop], ["t", s.ducktap], ["v", s.dbc], ["k", s.jump && (s.kind === "bulk" || s.n > 1)]]) if (v) on.add(k);
    return on;
  }
  // an alternate's turn as a share of the best one, from the speed at its start: a tick gains up to 30 u/s sideways, and an
  // offset of a degrees at speed v gives up v sin(a) of it
  const speedAt = (s) => { const r = recAt(s.f0); return Math.max(30, r ? Math.hypot(r.vx, r.vy) : 30); };
  const turnPct = (s) => Math.max(0, Math.min(100, Math.round(100 * (1 - speedAt(s) * Math.sin(Math.abs(s.alt_off || 0) * Math.PI / 180) / 30))));
  const turnOff = (s, pct) => -Math.round(Math.asin(Math.min(1, (1 - pct / 100) * 30 / speedAt(s))) * 180 / Math.PI * 1e4) / 1e4 || 0;
  const EASE_TOP = 200;                                   // the smooth slider's end, in ms (a script can hold up to 300)
  const ALT_MAX = 100;                                    // the slider's end, in frames per side (a script can hold up to 500)
  function renderSeg() {
    const el = $("te_seg"), s = E.sel !== null ? segOf(E.sel) : null;
    const at = document.activeElement, typing = at && at.tagName === "INPUT" && el.contains(at) && E.cardOf === (s && s.f0) ? at : null;
    E.cardOf = s && s.f0;
    if (!s) { el.innerHTML = ""; return; }
    const rg = range();
    if (rg && rg.k > 1) {
      el.innerHTML = `<div class="tecard"><h3>${rg.k} segments · frames ${rg.f0}–${rg.f1}</h3>
        <div class="tegrid"><button id="te_rjoin">join into one <i>J</i></button><button id="te_rdel">delete them <i>Del</i></button></div>
        <div class="teline"><button id="te_rone">only ${s.f0}–${s.f1} <i>Esc</i></button></div></div>${rg.segs.some((x) => x.locked) ? "" : boardHtml(rg)}`;
      wireBoard(rg);
      $("te_rjoin").onclick = () => press("j"); $("te_rdel").onclick = () => press("Delete");
      $("te_rone").onclick = () => { E.selTo = null; renderAll(); note(""); };
      return;
    }
    if (s.locked) { el.innerHTML = `<div class="tecard hint">Frames ${s.f0}–${s.f1} are before the start, so they can't be changed.</div>`; return; }
    const on = activeKeys(s), fNow = E.lastFrame, splitF = fNow > s.f0 && fNow <= s.f1 ? fNow : s.f0 + Math.floor(s.n / 2);
    const btn = ([k, l, tip]) => `<button data-key="${k}" class="${on.has(k) ? "on" : ""}"${tip ? ` title="${esc(tip)}"` : ""}>${l} <i>${k.toUpperCase()}</i></button>`;
    const num = (id, v, attr, unit) => `<input type="number" id="${id}" ${attr} value="${esc(v)}"><span class="muted">${unit}</span>`;
    const field = (name, ctl) => `<div class="tefield"><span>${name}</span><div class="ctl">${ctl}</div></div>`;
    let val = "";
    if (s.type === "alternate") {
      val = field("order", [["lr", "left first"], ["rl", "right first"]].map(([v, l]) => `<button data-order="${v}" class="${s.side === v ? "on" : ""}">${l}</button>`).join(""))
        + field("switch", `<input type="range" id="te_v" min="1" max="${Math.max(ALT_MAX, s.alt_n)}" step="1" value="${s.alt_n}" title="how many frames each side is held"><span class="num" id="te_vv">${s.alt_n} frames</span>`) + field("turn", `<input type="range" id="te_v2" min="0" max="100" step="1" value="${turnPct(s)}" title="100 % = optimal; lower = slower, smoother, less speed"><span class="num" id="te_v2v">${turnPct(s)} %</span>`);
    } else if (s.kind === "bulk" && s.side === "yaw") val = field("yaw", num("te_v", s.yaw, 'step="0.1"', "°"));
    else if (s.type === "yawspeed") val = field("turn", num("te_v", s.yaw, 'min="-36000" max="36000" step="1"', s.side === "r" ? "°/s right (− = left)" : "°/s left (− = right)"));
    else if (s.type === "smooth") val = field("smooth", `<input type="range" id="te_v" min="0" max="${Math.max(EASE_TOP, s.ease)}" step="5" value="${s.ease}" title="left: fastest, the view jumps like max accel's · right: smoothest, bends and changes of side take longer"><span class="num" id="te_vv">${s.ease} ms</span>`);
    const sided = s.type !== "none" && s.type !== "alternate";
    const html = `<div class="tecard"><h3>Frames ${s.f0}–${s.f1} · ${esc(segLabel(s))}</h3>
      <div class="tegrid">${TYPE_KEYS.map(btn).join("")}</div>
      ${sided ? field("side", `<div class="tegrid three" style="flex:1">${btn(["l", "left"])}${btn(["r", "right"])}${btn(["c", "best"])}</div>`) : ""}${val}
      ${bends(s) ? field("bend", `<button data-key="," title="0.1° to the left (Shift + , for 1°)">◀ left</button><button data-key="." title="0.1° to the right">right ▶</button>`) : ""}
      <div class="tegrid three" style="margin-top:10px">${toggles().map(btn).join("")}</div></div>
      ${boardHtml(rg)}
      <div class="tegrid" style="margin-top:8px"><button id="te_split" data-f="${splitF}"${s.n < 2 ? " disabled" : ""}>split at ${splitF}</button><button id="te_splitb" title="splits right after the first frame on a ramp">split at board <i>N</i></button><button data-key="j">join with next <i>J</i></button>
        <button data-key="Delete">delete <i>Del</i></button><button id="te_delafter" title="Shift + Del">delete all after</button></div>`;
    // the field being typed in keeps its text while that is the number shown (it may be half-typed: "0.", "-")
    const now = typing && new DOMParser().parseFromString(html, "text/html").getElementById(typing.id);
    if (!sameCard(el, html, now && (Number(now.value) === Number(typing.value) || (live && live.id === typing.id)) ? typing : null)) {
      el.innerHTML = html; if (typing && $(typing.id)) $(typing.id).focus();
    }
    wireBoard(rg);
    for (const b of el.querySelectorAll("[data-key]")) b.onclick = () => press(b.dataset.key);
    for (const b of el.querySelectorAll("[data-order]")) b.onclick = () => edit({ op: "kind", f: s.f0, type: "alternate", side: b.dataset.order, n: s.alt_n, offset: s.alt_off || 0, duck: s.duck });
    // numbers play as they're typed or stepped (one undo for a run of changes)
    const typed = (id, fn, mk) => {
      const i = $(id); if (!i) return;
      const go = () => { if (i.value !== "" && isFinite(Number(i.value)) && Number(i.value) !== Number(i.defaultValue)) fn(Number(i.value), mk); };
      i.oninput = () => {
        if (live && live.id !== id) { const v = i.value; typedNow(); i.value = v; }        // the other field first
        if (live) clearTimeout(live.timer);
        if (i.type === "range") $(id + "v").textContent = i.value + (s.type === "smooth" ? " ms" : id === "te_v" ? " frames" : " %");
        live = { id, go, timer: setTimeout(typedNow, i.type === "range" ? 40 : 350) };
      };
      if (i.type === "range") i.onchange = () => { typedNow(); i.blur(); };            // let go: the keys are the editor's again
      i.onkeydown = (e) => { if (e.key === "Enter") { if (live) typedNow(); else go(); } };
    };
    const value = () => {
      const v = Number($("te_v").value), op = { op: "kind", f: s.f0, type: s.type, side: s.side, duck: s.duck };
      if (s.type === "alternate") Object.assign(op, { n: v, offset: Number($("te_v2").value) === turnPct(s) ? s.alt_off || 0 : turnOff(s, Number($("te_v2").value)) });
      else if (s.type === "smooth") Object.assign(op, { offset: s.offset, ease: v });
      else if (s.side === "yaw") op.yaw = v; else op.yawspeed = v;
      edit(op, "v" + s.f0);
    };
    typed("te_v", value); typed("te_v2", value);
    $("te_split").onclick = () => { playhead(); const f = Number($("te_split").dataset.f); if (edit({ op: "split", f })) select(f); };
    $("te_splitb").onclick = splitAtBoard;
    $("te_delafter").onclick = () => press("Delete", true);
  }
  // the first frame of a segment where the run comes onto a ramp, or null (its last frame has nothing after it to split off)
  function boardFrame(s) {
    if (!E.cur || !E.script || E.cur.text !== E.script.text()) return null;
    const on = E.cur.touch || (E.cur.touch = TasLines.rideFlags(E.cur.rec, 1, 1, 0));
    for (let f = s.f0; f < s.f1; f++) if (on[f] && !on[f - 1]) return f;
    return null;
  }
  function splitAtBoard() {                               // the next segment starts on the frame after the first one on the ramp
    typedNow();
    const s = E.sel !== null ? segOf(E.sel) : null; if (!s || s.locked) return;
    const f = boardFrame(s);
    if (f === null) note(E.cur && E.cur.text === E.script.text() ? `frames ${s.f0}–${s.f1} don't come onto a ramp before their last frame` : "one moment: the last edit is still playing", true);
    else if (edit({ op: "split", f: f + 1 })) select(f + 1);
  }
  const bends = (s) => s.kind === "keys" || s.side === "yaw" || ["yawspeed", "yawoffset", "smooth"].includes(s.type);
  function select(f, jump) {
    typedNow();
    const at = segOf(f), end = partEnd();
    E.sel = at ? at.f0 : f; E.selTo = null; E.o.gsel = false;               // its start: the segment stays picked when its end moves
    if (end !== partEnd()) limitsGone("the part ends elsewhere now");
    renderAll();
    if (jump) { const t = frameTime(f); if (t !== null) seek(t); }
    const row = document.querySelector(`#te_segs tr.sel`);
    if (row) {                                            // in the list only: the panel itself stays where it is
      const w = $("te_segwrap"), a = row.offsetTop, b = a + row.offsetHeight, h = row.parentNode.firstElementChild.offsetHeight;
      if (a - h < w.scrollTop) w.scrollTop = a - h; else if (b > w.scrollTop + w.clientHeight) w.scrollTop = b - w.clientHeight;
    }
  }

  // ---------------------------------------------------------------- export
  // the game must play at the sim's sv_maxvelocity: the starters of older packs made from Surf Gateway's data say 2000 on every map
  function exportText(text, pack) {
    const v = pack.sg && pack.env.SURF_MAXVEL;
    return v ? text.replace(/(sv_maxvelocity )\d+/, `$1${v}`) : text;
  }
  const scriptFile = () => `${E.map}-edit${E.cur && E.cur.time !== null ? "-" + Math.round(E.cur.time) : ""}.hltas`;
  const howTo = () => InGame.open({ map: E.map, file: scriptFile(), time: E.cur && E.cur.time !== null ? time(E.cur.time) : null, server: E.server });
  function download() {
    typedNow();
    if (!E.script) return;
    const played = E.cur && E.cur.text === E.script.text() ? new DataView(E.cur.rec.buffer, E.cur.rec.byteOffset, E.cur.rec.byteLength) : null;
    const at = (f) => { const o = f * TasTrack.REC; return played && o + TasTrack.REC <= played.byteLength ? { buttons: played.getInt32(o + 8, true), yaw: played.getFloat32(o + 28, true) } : null; };
    let text;
    try { text = css() ? E.script.text() : TasScript.Script.putBack(E.script.gameText(at)); } catch (e) { note("✗ not written: " + e.message + ", try again in a moment", true); return; }
    const blob = new Blob([exportText(text, E.pack)], { type: "text/plain" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = scriptFile();
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    if (css()) return;
    if (!stored("te_howto", null)) { keep("te_howto", { shown: true }); howTo(); }     // the first time: what to do with it
    else note(`saved ${a.download}: "show me how" in the Files tab has the steps for the game`);
  }

  // CS:S: the run's keys and view angles tick by tick, for the server plugin (sim/css/surfcompare_tas.sp); csssim's
  // inputs= writes the same file
  function inputsFile(rec, spawn) {
    const n = rec.byteLength / TasTrack.REC, r = new DataView(rec.buffer, rec.byteOffset, rec.byteLength), out = new DataView(new ArrayBuffer(28 + 20 * n));
    [0x49544353, 1, n].forEach((v, k) => out.setInt32(4 * k, v, true));
    spawn.forEach((v, k) => out.setFloat32(12 + 4 * k, v, true));
    for (let i = 0; i < n; i++) {
      // buttons, forward, side, pitch, yaw: the record's fields 2, 4, 5, 8, 7, as they are in memory
      [2, 4, 5, 8, 7].forEach((f, k) => out.setInt32(28 + 20 * i + 4 * k, r.getInt32(i * TasTrack.REC + 4 * f, true), true));
    }
    return out.buffer;
  }
  function downloadInputs() {
    if (!E.cur) { note("no run to write yet"); return; }
    const name = `${E.map}${E.cur.time !== null ? "_" + Math.round(E.cur.time) : ""}`, a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([inputsFile(E.cur.rec, new TasScript.Script(E.cur.text).startAt() || E.pack.spawn)], { type: "application/octet-stream" }));
    a.download = name + ".inputs";
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    note(`written: put ${name}.inputs in the server's surfcompare folder and type sm_tas_play ${name}`);
  }

  // a demo of the sim's run (tas/demo.js) from the map's Surf Gateway demo template; to 2 s past the finish
  const DEMO_TAIL = 260;
  async function downloadDemo() {
    if (!E.cur) { note("no run to write yet"); return; }
    const cur = E.cur;
    try {
      if (!E.demoHead || E.demoHead.map !== E.map) {
        const map = E.map, r = await fetch(`${mapDir(map)}/demohead.dem`);
        if (!r.ok) throw new Error("this map has no demo template (HTTP " + r.status + ")");
        E.demoHead = { map, bytes: new Uint8Array(await r.arrayBuffer()) };
      }
      const to = cur.zone === null ? cur.frames : Math.min(cur.frames, cur.zone + DEMO_TAIL);
      const dem = TasDemo.write(E.demoHead.bytes, cur.rec, { to });
      const name = `${E.map}_tas${cur.time !== null ? "_" + Math.round(cur.time) : ""}`;
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([dem], { type: "application/octet-stream" }));
      a.download = name + ".dem";
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      note(`demo written: put ${name}.dem in cstrike and type "playdemo ${name}" in the console`);
    } catch (e) { note("✗ no demo: " + e.message, true); }
  }

  // ---------------------------------------------------------------- saved edits (this browser: IndexedDB)
  // {id, map, name, ops, time, base (a hash of the start script: a changed one is flagged), saved}
  let dbp = null;
  function db() {
    if (!dbp) dbp = new Promise((ok, bad) => {
      const r = indexedDB.open("surfcompare-tas", 1);
      r.onupgradeneeded = () => { const st = r.result.createObjectStore("edits", { keyPath: "id", autoIncrement: true }); st.createIndex("map", "map"); };
      r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error);
    });
    return dbp;
  }
  async function tx(mode, fn) {
    const d = await db();
    return new Promise((ok, bad) => { const t = d.transaction("edits", mode), r = fn(t.objectStore("edits")); t.oncomplete = () => ok(r && r.result); t.onerror = () => bad(t.error); });
  }
  function hash(text) { let h = 0x811c9dc5; for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193); } return (h >>> 0).toString(16); }
  async function listSaves() {
    if (!E.map) return [];
    const all = await tx("readonly", (st) => st.index("map").getAll(E.map));
    return (all || []).sort((a, b) => b.saved - a.saved);
  }
  async function renderSaves() {
    const sel = $("te_saves");
    try {
      const xs = await listSaves();
      sel.innerHTML = `<option value="">saved (${xs.length})…</option>` + xs.map((x) => `<option value="${x.id}">${esc(x.name)} · ${x.time === null ? "no finish" : time(x.time)} · ${x.ops.length} edits${(x.script || "starter") !== E.baseName ? " · from " + esc(((E.scripts || []).find((s) => s.name === (x.script || "starter")) || { label: x.script }).label) : x.base !== hash(E.base ? E.base.text() : "") ? " · older start script" : ""}</option>`).join("");
    } catch (e) { sel.innerHTML = `<option value="">saving is off in this browser</option>`; }
  }
  async function save(as) {
    if (!E.script) return false;
    typedNow();
    const name = as || $("te_name").value.trim().slice(0, 60) || `edit ${new Date().toLocaleString()}`;
    try {
      const base = hash(E.base.text());
      await tx("readwrite", (st) => st.add({ map: E.map, name, script: E.baseName, ops: E.ops, time: E.cur ? E.cur.time : null, base, saved: Date.now(), cid: Branches.uid() }));
      TasCloud.changed(); TasCloud.remember(E.map, E.baseName, base);
      E.savedCode = E.opsCode || "";
      note(`saved "${name}"${TasCloud.state().user ? "" : " in this browser"}`); if (!as) { $("te_name").value = ""; TasCloud.ask(); }
      return true;
    } catch (e) { note("✗ could not save: " + e.message, true); return false; }
    finally { renderSaves(); }
  }
  async function openSave() {
    const id = Number($("te_saves").value);
    if (!id) return;
    const x = await tx("readonly", (st) => st.get(id));
    if (!x) return;
    typedNow();
    if (E.ops.length && E.opsCode !== E.savedCode && !confirmSwitch("press open again to go on")) return;
    const base = await settle(x.script || "starter", x.base);
    if (base !== E.baseName && !(await useBase(base, true))) return;
    E.redo = []; const bad = loadOps(encodeOps(x.ops)); E.savedCode = E.opsCode; changed();
    note(`${bad ? "✗ " : ""}opened "${x.name}" (${E.ops.length} edits)${bad ? ": " + bad : ""}`, !!bad);
  }
  async function delSave() {
    const id = Number($("te_saves").value);
    if (!id) return;
    const x = await tx("readonly", (st) => st.get(id));
    await tx("readwrite", (st) => st.delete(id));
    if (x && x.cid) { await Branches.tx("readwrite", (st) => st.put({ map: Branches.GONE, name: x.cid, of: x.map, was: x.name })).catch(() => {}); TasCloud.changed(); }
    note("deleted the saved edit"); renderSaves();
  }

  // ---------------------------------------------------------------- the Steam account (cloud.js)
  const SAVES = {                                         // the saved edits, as the account's half sees them
    all: async () => {
      const xs = await tx("readonly", (st) => st.getAll());
      for (const x of xs) if (!x.cid) { x.cid = Branches.uid(); await tx("readwrite", (st) => st.put(x)); }        // saved by an older version of the page
      return xs;
    },
    add: async (x) => { await tx("readwrite", (st) => st.add(x)); if (x.map === E.map) renderSaves(); },
    del: async (x) => { await tx("readwrite", (st) => st.delete(x.id)); if (x.map === E.map) renderSaves(); },
    renew: (x) => tx("readwrite", (st) => st.put({ ...x, cid: Branches.uid() })),
  };
  // a start script's text, of any map: {text, label, fp}
  async function startText(map, base) {
    if (map === E.map && E.ready) {
      const first = E.first, sc = E.scripts.find((x) => x.name === base), text = sc ? await baseText(base) : null;
      return text === null ? null : { text, label: sc.label, fp: hash(new TasScript.Script(text, { first }).text()) };
    }
    const own = files(map).find((x) => x.name === base), pack = await getJSON(`${mapDir(map)}/tas/pack.json`), first = pack.first !== undefined ? pack.first : pack.t0;
    const sc = own || (pack.scripts || []).find((x) => x.name === base) || (base === "starter" ? { file: pack.base, label: "start script" } : null);
    if (!sc) return null;
    let text = sc.text;
    if (!own) { const r = await fetch(`${mapDir(map)}/tas/${sc.file}`); if (!r.ok) return null; text = await r.text(); }
    return { text, label: sc.label, fp: hash(new TasScript.Script(text, { first }).text()) };
  }
  // the account changed branches in this browser's store: {map, moves: [{from, id, name}], taken: [ids], gone: [ids]}
  async function fromAccount(m) {
    delete E.books[m.map];
    if (m.map !== E.map || !E.at) return;
    const map = E.map, mv = m.moves.find((x) => x.from === E.at.id);
    if (mv) { E.at.id = mv.id; E.at.name = mv.name; markBranch(); if (mv.forked) note(`this run was changed on another device too: both are kept, and you are editing “${mv.name}”`, true); }
    const list = await Branches.list(map).catch(() => null);
    if (!list || E.map !== map || !E.at) return;
    for (const b of list) b.kept = true;
    const at = E.at, k = list.findIndex((b) => b.id === at.id);
    stash();
    if (k >= 0 && (list[k].base === at.base && list[k].ops.length === at.ops.length && JSON.stringify(list[k].ops) === JSON.stringify(at.ops))) { Object.assign(at, { name: list[k].name, vs: list[k].vs }); list[k] = at; E.list = list; }
    else {
      const to = k >= 0 ? list[k] : !at.kept || m.gone.includes(at.id) ? list.find((b) => b.name === at.name) || list[0] : null;
      if (!to) { at.name = Branches.free(list, at.name); E.list = list.concat(at); if (at.kept) writeBranches([at]); }
      else {
        E.list = list;
        const text = await settled(to); if (E.map !== map || E.at !== at) return;
        if (text === null) return;
        typedNow(); show(to, text); shown();
        note(k >= 0 ? `“${to.name}” is as you left it on the other device` : at.kept ? `“${at.name}” was deleted on another device: now editing “${to.name}”. The Files tab can bring it back` : `your runs on this map are here: editing “${to.name}”`);
      }
    }
    markBranch(); renderBranches(); renderCmpPick(); renderCloud(); syncOther();
  }
  const steamGo = `<button id="te_signin" class="main" title="Your runs are then kept in your Steam account's storage here as you edit, and come back in any browser you sign in with">Sign in with Steam</button>`;
  function renderCloud() {
    const C = TasCloud.state(), el = $("te_cloud"), who = $("te_account"), name = C.user ? C.user.name || C.user.id : "";
    const line = C.state === "off" ? "" : C.state === "saved" ? `<span class="good">✓</span> saved online <span class="muted">· ${esc(name)}</span>`
      : C.state === "saving" ? `<span class="muted">saving online…${C.left > 3 ? " " + C.left + " to go" : ""}</span>`
      : C.state === "waiting" ? `<span class="bad">not saved online yet: ${esc(C.why)}.</span> <span class="muted">Kept in this browser, and tried again</span> <button id="te_again">try now</button>`
      : `<span class="${C.why ? "bad" : "muted"}">${C.why ? esc(C.why) : "Kept in this browser only"}</span> <a href="tas/privacy.html" target="_blank" rel="noopener" title="What is kept about you when you sign in">privacy</a> ${steamGo}`;
    if (el.said !== line) { el.said = line; el.innerHTML = line; }
    $("te_acc").style.display = C.state === "off" ? "none" : ""; $("te_ask").classList.toggle("hidden", !C.ask || C.state !== "out"); $("te_stats").style.display = C.user && C.stats ? "" : "none";
    who.textContent = C.user ? `Signed in as ${name}. Every branch and save goes to your account as you edit.` : "Sign in at the top of this panel to keep your runs online and get older versions back.";
    for (const id of ["te_signout", "te_erase", "te_verrow"]) $(id).style.display = C.user ? "" : "none";
  }
  async function eraseAccount() {
    if (!confirmSwitch("press delete account again", "this deletes your account here, and every run and older version kept online, for good. The runs in this browser stay")) return;
    try { await TasCloud.erase(); note("your account is deleted: your runs stay in this browser"); } catch (x) { note("✗ " + x.message, true); }
  }
  const when = (ms) => new Date(ms).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  let verId = 0;
  async function renderVersions() {
    const sel = $("te_vers"), my = ++verId; if (!TasCloud.state().user || !E.at) return;
    const map = E.map, at = E.at, opt = (v, rev, id) => `<option value="${esc(JSON.stringify([id, rev, v.name, v.updated]))}">${rev === null ? esc(v.name) + " · " : ""}${esc(when(v.updated))} · ${v.time === null ? "no finish" : time(v.time)} · ${edits(v.n)}</option>`;
    sel.innerHTML = `<option value="">loading…</option>`;
    try {
      const x = await TasCloud.versions(at.id, map); if (my !== verId) return;
      sel.innerHTML = `<option value="">${x.versions.length} older, ${x.deleted.length} deleted…</option>`
        + (x.versions.length ? `<optgroup label="${esc(at.name)}">${x.versions.map((v) => opt(v, v.rev, at.id)).join("")}</optgroup>` : "")
        + (x.deleted.length ? `<optgroup label="deleted">${x.deleted.map((v) => opt(v, null, v.id)).join("")}</optgroup>` : "");
    } catch (e) { if (my === verId) sel.innerHTML = `<option value="">not reachable: ${esc(e.message)}</option>`; }
  }
  async function bringBack() {                            // as a branch of its own: what is being edited stays
    const v = $("te_vers").value; if (!v || !E.at) return;
    const [id, rev, name, at] = JSON.parse(v), map = E.map;
    if (E.list.length >= Branches.MAX) { note(`✗ at most ${Branches.MAX} branches on a map: delete one first`, true); return; }
    try {
      const x = await TasCloud.version(id, rev, map); if (E.map !== map || !E.at) return;
      const b = Branches.make(Branches.free(E.list, `${name.slice(0, 22)} ${when(at)}`.slice(0, Branches.NAME)), { base: x.base, fp: x.fp || undefined, ops: x.ops, time: x.time });
      E.list = E.list.concat(b);
      if (await goTo(b)) note(`brought back as the branch “${b.name}”`);
      else { E.list = E.list.filter((y) => y !== b); renderBranches(); }
      renderVersions();
    } catch (e) { note("✗ " + e.message, true); }
  }

  // ---------------------------------------------------------------- wiring (once)
  function init() {
    if (!$("tased")) return;
    for (const id of ["tased", "te_side"]) $(id).addEventListener("click", typedNow, true);  // before the button does its part
    const tabs = $("te_tabs").querySelectorAll("[data-tab]"), tab = (name) => {
      for (const b of tabs) b.classList.toggle("on", b.dataset.tab === name);
      for (const p of document.querySelectorAll(".tepane")) p.classList.toggle("on", p.id === "te_p_" + name);
    };
    for (const b of tabs) b.onclick = () => { tab(b.dataset.tab); if (b.dataset.tab === "file") renderVersions(); };
    const signIn = () => TasCloud.login().catch((x) => note("✗ " + x.message, true));
    $("te_askgo").onclick = signIn; $("te_askno").onclick = () => TasCloud.notNow();
    $("te_cloud").onclick = (e) => { if (e.target.id === "te_signin") signIn(); else if (e.target.id === "te_again") TasCloud.sync(true); };
    $("te_signout").onclick = () => TasCloud.logout().then(() => note("signed out: your runs stay in this browser too"), (x) => note("✗ " + x.message, true));
    $("te_erase").onclick = eraseAccount;
    $("te_verget").onclick = bringBack;
    TasCloud.init({ render: renderCloud, saves: SAVES, startText, adopt: fromAccount, maps: accountMaps });
    $("te_optgo").onclick = () => { $("te_optgo").blur(); showOpt(!E.opt); };
    for (const h of document.querySelectorAll(".fold > h2")) h.addEventListener("click", () => h.parentElement.classList.toggle("open"));
    $("te_cmp").onchange = pickCmp;
    $("te_branch").onchange = () => { $("te_branch").blur(); goTo(Branches.find(E.list, $("te_branch").value)); };
    $("te_brnew").onclick = newBranch; $("te_brdel").onclick = deleteBranch; $("te_brren").onclick = () => rename(true);
    $("te_brname").onblur = renamed;
    $("te_brname").onkeydown = (e) => { if (e.key === "Enter") renamed(); else if (e.key === "Escape") rename(false); };
    $("te_abgo").onclick = startTest; $("te_abka").onclick = () => keepOne("a"); $("te_abkb").onclick = () => keepOne("b");
    for (const k of ["a", "b"]) $("te_ab" + k).onclick = () => { const P = Branches.pair(E.list, E.at); if (P) goTo(P[k]); };
    Branches.watch(branchesElsewhere);
    $("te_gains").checked = gains;
    $("te_gains").onchange = (e) => { gains = e.target.checked; keep("te_speedcolors", gains); refresh(false); drawSel(); };
    $("te_undo").onclick = undo; $("te_redo").onclick = redo; $("te_reset").onclick = reset;
    $("te_export").onclick = () => { download(); if (E.ops.length) TasCloud.ask(); }; $("te_howto").onclick = howTo;
    $("te_demo").onclick = downloadDemo;
    $("te_inputs").onclick = downloadInputs;
    $("te_openfile").onclick = () => $("te_file").click();
    $("te_file").onchange = () => { const f = $("te_file").files[0]; $("te_file").value = ""; openFile(f); };
    // a script dropped anywhere on the page
    addEventListener("dragover", (e) => { if (E.ready && e.dataTransfer && [...e.dataTransfer.types].includes("Files")) e.preventDefault(); });
    addEventListener("drop", (e) => { const f = E.ready && e.dataTransfer && e.dataTransfer.files[0]; if (f) { e.preventDefault(); openFile(f); } });
    $("te_base").onchange = () => pickBase($("te_base").value);
    $("te_save").onclick = () => save(); $("te_open").onclick = openSave; $("te_delsave").onclick = delSave;
    $("te_name").addEventListener("keydown", (e) => { if (e.key === "Enter") save(); });
    $("te_link").onclick = async () => {
      if (!inLink()) { note("✗ too many edits for a link: use save or the script download in the Files tab", true); return; }
      try { await navigator.clipboard.writeText(location.href); note("link copied: it holds your edits (" + E.ops.length + ")"); }
      catch (e) { note("copy the address bar: it holds your edits"); }
    };
    const fold = (on) => { $("te_segwrap").classList.toggle("hidden", !on); $("te_fold").setAttribute("aria-expanded", on); $("te_fold").firstElementChild.textContent = on ? "▾ hide" : "▸ show"; };
    fold(stored("te_list", true) !== false);
    $("te_fold").onclick = () => { const on = $("te_segwrap").classList.contains("hidden"); fold(on); keep("te_list", on); };
    $("te_here").onclick = () => { if (E.cur) select(frameNow()); };
    $("te_segs").addEventListener("click", (e) => {
      const tr = e.target.closest("tr[data-f]"); if (!tr) return;
      if (e.shiftKey || e.ctrlKey || e.metaKey) extendTo(Number(tr.dataset.f)); else select(Number(tr.dataset.f), true);
    });
    addEventListener("keydown", (e) => {                 // capture: before the viewer's own keys (F follow, Q / E fly ...)
      if (document.querySelector("dialog[open]")) return;
      if (optKey(e)) { e.preventDefault(); e.stopImmediatePropagation(); return; }
      if (!E.script || isTyping(e.target)) return;
      if (e.key === "Escape" && aiming()) { aimOff(); e.preventDefault(); e.stopImmediatePropagation(); return; }
      if (e.key === "Escape" && dragCancel()) { e.preventDefault(); e.stopImmediatePropagation(); return; }
      if (gateKey(e)) { e.preventDefault(); e.stopImmediatePropagation(); return; }
      if (e.key === "Escape" && E.selTo !== null && E.selTo !== undefined) { E.selTo = null; renderAll(); note(""); e.preventDefault(); e.stopImmediatePropagation(); return; }
      const by = E.read && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey ? { ArrowLeft: -1, ArrowRight: 1, Escape: 0 }[e.key] : undefined;
      if (by !== undefined) { if (by) readStep(by); else { unread(); hud(); } e.preventDefault(); e.stopImmediatePropagation(); return; }
      if (key(e)) { e.preventDefault(); e.stopImmediatePropagation(); return; }
      const k = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && k === "z" && !e.shiftKey) { e.preventDefault(); undo(); }
      else if ((e.ctrlKey || e.metaKey) && (k === "y" || (k === "z" && e.shiftKey))) { e.preventDefault(); redo(); }
    }, true);
    // the 3D view: a drag on the selected segment (capture on its parent: before the camera's own drag)
    const wire = () => {
      if (typeof renderer === "undefined" || !renderer || !renderer.domElement.parentElement) { setTimeout(wire, 200); return; }
      const host = renderer.domElement.parentElement;
      host.addEventListener("pointerdown", (e) => { if (e.target === renderer.domElement && !gateDown(e)) dragStart(e); }, true);
      host.addEventListener("wheel", gateWheel, { capture: true, passive: false });
      addEventListener("pointermove", (e) => { gateMove(e); dragMove(e); }, true);
      addEventListener("pointerup", (e) => { gateUp(e); dragEnd(e); }, true);
      addEventListener("pointercancel", (e) => { if (E.gdrag && e.pointerId === E.gdrag.id) gateCancel(); if (E.drag && e.pointerId === E.drag.id) dragCancel(); }, true);
    };
    wire();
    setInterval(playhead, 150);
  }
  function playhead() {                                   // the playback position's frame and segment; a key or a split asks at once
    if (!E.cur) return;
    const f = frameNow();
    if (f === E.lastFrame) return;
    E.lastFrame = f;
    const s = segOf(f);
    for (const tr of document.querySelectorAll("#te_segs tr.now")) tr.classList.remove("now");
    if (s) { const tr = document.querySelector(`#te_segs tr[data-f="${s.f0}"]`); if (tr) tr.classList.add("now"); }
    const sp = $("te_split"), cur = E.sel !== null ? segOf(E.sel) : null;
    if (sp && cur && f > cur.f0 && f <= cur.f1) { sp.textContent = `split at ${f}`; sp.dataset.f = f; }
  }

  return { inputsFile, exportText, aiming, aimAt, fellAt, drawRun, drawSel, hud, pick, read, mapLoaded, link, close, hashPart, init, clicked, clickGate, edit, undo, redo, state: () => E, optimize: () => { const st = optPart(); if (st && onPc()) optimizePc(st); else if (st) optimize(st, optMode(st)); }, optPart, gateNow, decodeOps, encodeOps, listSaves, select, range,
    _drag: { toScreen, recAt, leftOnScreen, segScreenDist } };
})();
TasEditor.init();

// main.js - the playtest page: opening maps, keys and mouse, the menu and the numbers on the screen. The playing itself
// is game.js (clock, timer, savelocs) on sim.js (the movement core); world.js draws.
/* global createPlaySim, PlaySim, Bsp, Studio, World, readTga, PlayGame, PlayBugs, PlayFiles, Solid */
(function () {
  "use strict";
  const $ = id => document.getElementById(id), now = () => performance.now();
  const stored = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch (e) { return d; } };
  const store = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { toast("The browser's storage is full: not saved"); } };

  const ACTIONS = { forward: "Forward", back: "Back", left: "Left", right: "Right", jump: "Jump", duck: "Duck", save: "Save position", load: "Load position (hold: wait there)",
    prev: "Previous saveloc", next: "Next saveloc", restart: "Restart", setstart: "Restart from here", rewind: "Rewind (hold)", slow: "Slow motion", noclip: "Noclip", note: "Mark this spot", look: "Inspect surfaces", measure: "Measure (from, then to)", solid: "Show solid walls", sensdown: "Mouse slower", sensup: "Mouse faster", reload: "Reload the map" };
  const DEFAULTS = { forward: ["KeyW"], back: ["KeyS"], left: ["KeyA"], right: ["KeyD"], jump: ["Space", "Wheel"], duck: ["ShiftLeft", "ControlLeft"], save: ["KeyF"], load: ["KeyE"],
    prev: ["KeyZ"], next: ["KeyX"], restart: ["KeyR"], setstart: ["KeyB"], rewind: ["KeyQ"], slow: ["KeyG"], noclip: ["KeyV"], note: ["KeyN"], look: ["KeyI"], measure: ["KeyM"], solid: ["KeyC"], sensdown: ["BracketLeft"], sensup: ["BracketRight"], reload: ["KeyL"] };
  const binds = Object.assign({}, DEFAULTS, stored("sc_play_binds", {}));
  const set = Object.assign({ sens: 2, fov: 90, bright: 1.3, maxvel: 8000, airaccel: 100, autohop: true, bhopcap: true, raw: true, keys: true, ghost: true, bugs: true, line: false, timing: false, scale: 1, triggers: false, solid: false, flat: false }, stored("sc_play_set", {}));
  // the settings are saved whole, so one saved before "v" holds the old default (2000), not a choice
  if (!set.v) { if (set.maxvel === 2000) set.maxvel = 8000; set.v = 1; }
  const SETS = [["sens", "Mouse sensitivity", { step: 0.05, min: 0.05, max: 30 }], ["raw", "Raw mouse input"], ["fov", "Field of view", { step: 1, min: 60, max: 130 }],
    ["bright", "Brightness", { step: 0.1, min: 0.5, max: 4 }], ["autohop", "Hold jump to hop"], ["maxvel", "sv_maxvelocity", { step: 100, min: 500, max: 20000 }],
    ["airaccel", "sv_airaccelerate", { step: 10, min: 1, max: 1000 }], ["bhopcap", "Bunnyhop speed cap"], ["keys", "Show keys"], ["ghost", "Ghost of the best run"], ["bugs", "Catch rampbugs"], ["line", "Lines of the best run and the plan"], ["timing", "Show frame times"], ["scale", "Picture resolution (1 = full)", { step: 0.05, min: 0.25, max: 2 }], ["triggers", "Show triggers"], ["solid", "Show solid walls, invisible ones too"], ["flat", "Plain grey surfaces"]];

  const ONCE = { reload: () => reload(), note: () => mark(), look: () => inspect(), measure: () => measure(), solid: () => { set.solid = !set.solid; store("sc_play_set", set); drawSets(); walls(); toast(set.solid ? "Solid walls: blue. Teleports from a file of their own: red" : "Solid walls hidden", 2500); }, sensdown: () => sens(1 / 1.05), sensup: () => sens(1.05) };   // not the game's
  let sim = null, world = null, game = null, source = null, cur = null, playing = false, busy = false, toastT = 0;
  const fail = e => { $("say").textContent = e.message || String(e); $("say").className = "err"; console.warn(e); };
  function say(t) { $("say").textContent = t; $("say").className = "hint"; }
  function toast(t, ms = 1300) { $("toast").textContent = t; $("toast").style.opacity = 1; toastT = now() + ms; }
  const time = ms => { const s = ms / 1000, m = Math.floor(s / 60); return `${m}:${(s - 60 * m).toFixed(3).padStart(6, "0")}`; };

  // ------------------------------------------------------------------ opening a map
  async function use(src) {
    source = src;
    const maps = await src.maps();
    if (!maps.length) throw new Error(`No .bsp in ${src.name || "that"}. Pick the folder that holds the compiled map, or its parent.`);
    listMaps(maps);
    if (src.lists && maps.length > 1) say("Pick a map."); else await open(maps[0]);
  }
  function listMaps(maps) {
    $("maps").classList.toggle("hidden", maps.length < 2);
    $("maps").replaceChildren(...maps.slice(0, 300).map(m => {
      const b = document.createElement("button"), s = document.createElement("span");
      b.append(m.name); s.textContent = new Date(m.time).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }); b.append(s);
      b.dataset.map = m.name;
      b.onclick = () => open(m).catch(fail);
      return b;
    }));
  }
  const bytes = async p => { const f = await source.find(p); return f ? f.arrayBuffer() : null; };

  async function extras(map, name0) {                 // the files a map refers to, from the same place
    const notes = [], out = { models: [], wad: {}, sky: null, clips: [], teles: [] }, lost = [];
    for (const c of map.info.clips) { const b = await bytes(c); if (b) out.clips.push(new Uint8Array(b)); else lost.push(c.split("/").pop()); }
    for (const t of map.info.teles) { const b = await bytes(t.model); if (b) out.teles.push({ ...t, bsp: new Uint8Array(b) }); else notes.push(`Teleport volume missing, so it does nothing: ${t.model.split("/").pop()}`); }
    if (lost.length) notes.push(`Invisible walls missing, so you can fall through where they are: ${lost.join(", ")}`);
    const parts = new Map(), nomdl = new Set(), placed = Studio.placed(map.entities), files = new Map();
    await Promise.all([...new Set(placed.map(p => p.model))].map(async m => files.set(m, await bytes(m))));
    for (const p of placed) {
      const k = p.model.toLowerCase();
      if (!parts.has(k)) {
        parts.set(k, null);
        try {
          const b = files.get(p.model);
          if (b) parts.set(k, Studio.load(b, await bytes(p.model.replace(/\.mdl$/i, "T.mdl"))));
        } catch (e) { console.warn(p.model, e); }
        if (!parts.get(k)) nomdl.add(p.model.split("/").pop());
      }
      for (const q of parts.get(k) || []) out.models.push({ ...Studio.place(q, p.origin, p.angles), mode: p.mode, alpha: p.alpha, name: p.model.split("/").pop() });
    }
    if (nomdl.size) notes.push(`${nomdl.size} models not found, so they are not drawn: ${[...nomdl].slice(0, 4).join(", ")}${nomdl.size > 4 ? " ..." : ""}`);
    // the way the map was planned, where its maker leaves one beside it: <map>_route.json, [[x, y, z, ...], ...] or {line: [...]}
    for (const n of new Set([name0, name0.replace(/^surf_/i, "")])) {
      const b = out.plan ? null : await bytes(`${n}_route.json`);
      if (b) try { const j = JSON.parse(new TextDecoder().decode(b)), l = Array.isArray(j) ? j : j.line; if (l.every(p => p.slice(0, 3).every(Number.isFinite))) out.plan = l.flatMap(p => p.slice(0, 3)); } catch (e) { console.warn(n, e); }
    }
    if (map.textures.some(t => t.name && !t.rgba))
      for (const w of String(map.entities[0].wad || "").split(";").filter(Boolean)) {
        const b = await bytes(w.replace(/\\/g, "/").split("/").pop());
        if (b) try { Object.assign(out.wad, Bsp.readWad(b)); } catch (e) { console.warn(w, e); }
      }
    if (map.batches.some(b => b.kind === "sky")) {
      const sky = {};
      for (const s of ["ft", "bk", "lf", "rt", "up", "dn"]) { const b = await bytes(`gfx/env/${map.info.sky}${s}.tga`); if (b) try { sky[s] = readTga(b); } catch (e) { console.warn(s, e); } }
      if (Object.keys(sky).length === 6) out.sky = sky; else notes.push(`Sky "${map.info.sky}" not found: a plain one is drawn.`);
    }
    for (const m of map.info.missing) notes.push(`Not simulated: ${m}`);
    if (map.info.movers) notes.push(`${map.info.movers} doors, trains or rotating parts stand still here.`);
    if (!map.info.spawn.found) notes.push("The map has no player spawn: you start at its origin.");
    return { out, notes };
  }

  async function open(m, keep = false) {
    if (busy) return;
    busy = true;
    try {
      say(`Opening ${m.name} ...`);
      let file;
      try { file = await m.file(); } catch (e) { throw new Error(`${m.name} can't be read any more (it changed or moved). Open it again.`); }
      const buf = await file.arrayBuffer(), map = Bsp.parse(buf), { out, notes } = await extras(map, m.name);
      if (!sim) sim = await PlaySim.create(createPlaySim);
      const was = keep && game ? { snap: game.snap(), start: game.customStart, noclip: game.noclip } : null;
      const old = cur;
      try { sim.open(new Uint8Array(buf), set, out.clips, out.teles); }
      catch (e) { cur = game = null; sim = null; showMenu(); throw new Error(`${m.name}: ${e.message}`); }
      if (!world) world = new World($("c"));
      const drawn = world.show(map, out);
      if (drawn.missing.length) notes.push(`${drawn.missing.length} textures are not in the map and their .wad was not found: ${drawn.missing.slice(0, 4).join(", ")}`);
      cur = { m, buf, map, clips: out.clips, teles: out.teles, stamp: file.lastModified, seen: file.lastModified };
      const own = stored(`sc_play_zones:${m.name}`, null);
      game = new PlayGame.Game(sim, { spawn: map.info.spawn, zones: { ...map.info.zones, ...own } }, set);
      if (own) cur.own = own;
      try { game.locs = stored(`sc_play_locs:${m.name}`, []).map(l => ({ snap: PlayGame.unpack(l) })).filter(l => l.snap.s.length === sim.words * 4); } catch (e) { game.locs = []; }
      game.loc = game.locs.length - 1;
      if (was && old && old.m.name === m.name) { game.use(was.snap); game.customStart = was.start; game.noclip = was.noclip; game.timer.practice = true; }
      game.onevent = events;
      try { const b = stored(`sc_play_best:${m.name}`, null); if (b) { game.best = PlayGame.Ghost.from(b); cur.bestStamp = b.stamp; } } catch (e) { console.warn("best run", e); }
      cur.notes = stored(`sc_play_notes:${m.name}`, []);
      cur.plan = out.plan;
      cur.bugs = await PlayFiles.kept(`bugs:${m.name}`).catch(() => null) || [];
      flags();
      looking = false; from = null; $("look").classList.add("hidden");
      lines();
      world.zones(game.map.zones);
      applySet();
      $("notes").replaceChildren(...notes.map(n => { const p = document.createElement("p"); p.className = "hint"; p.textContent = n; return p; }));
      say("Click Play. Esc brings this menu back.");
      for (const b of document.querySelectorAll("#maps button")) b.classList.toggle("cur", b.dataset.map === m.name);
      document.title = m.name + " - playtest";
      showMenu();
      draw();
    } finally { busy = false; }
  }
  async function reload() {
    if (!cur || busy) return;
    const back = playing;
    game.stopWatch();
    source.index = null;                       // files the compile added are found too
    await open(cur.m, true).catch(fail);
    if (back) { if (document.pointerLockElement) start(); toast("Reloaded: same place, same savelocs"); }
  }
  setInterval(async () => {                    // a new compile of the open map: say so
    if (!cur || busy || document.hidden) return;
    try { const c = cur, t = (await c.m.file()).lastModified; if (c === cur && t !== c.seen) { c.seen = t; toast(`New build found: ${name("reload")} loads it`, 5000); $("reload").textContent = "Load the new build"; } } catch (e) { /* being written, or gone */ }
  }, 2000);

  function saveLocs() {
    if (!cur || !game) return;
    store(`sc_play_locs:${cur.m.name}`, game.locs.slice(-100).map(l => PlayGame.pack(l.snap)));
  }
  function events(what, d) {
    if (what === "save") { saveLocs(); toast(`Saved ${d + 1}`); }
    else if (what === "load") toast(`Position ${d + 1} of ${game.locs.length}`, 700);
    else if (what === "finish") {
      toast(`Finished in ${time(d.ms)}${d.practice ? " (practice)" : d.better ? d.was === null ? ": your first time" : `: best by ${((d.was - d.ms) / 1000).toFixed(3)} s` : `, ${((d.ms - d.was) / 1000).toFixed(3)} s behind your best`}`, 5000);
      if (d.better) { cur.bestStamp = cur.stamp; store(`sc_play_best:${cur.m.name}`, { ...game.best.text(), stamp: cur.stamp }); lines(); }
    }
    else if (what === "bug") caught(d);
    else if (what === "clip") { cur.spots = PlayBugs.spots(cur.bugs); keepBugs(); }
    else if (what === "watched") toast("Back where you were", 900);
    else if (what === "kill") toast("Killed: back to the start");
    else if (what === "restart") toast("Restart", 500);
    else if (what === "start") toast(`${name("restart")} now restarts from here`);
    else if (what === "noclip") toast(d ? "Noclip" : "Noclip off");
    else if (what === "solid") toast("Inside a wall: move out first");
    else if (what === "slow") toast(d ? "Slow motion" : "Normal speed");
  }

  // ------------------------------------------------------------------ the best run, marked spots, surfaces
  function lines() {
    const b = game && game.best;
    world.bestLine(set.line && b ? b.p.filter((v, i) => i % 5 < 3) : null);
    world.planLine(set.line ? cur.plan : null);
  }
  function walls() {
    if (!set.solid) { if (cur.wallsOn) world.showSolid(null); cur.wallsOn = false; return; }
    if (cur.wallsOn) return;
    if (!cur.walls) {
      const buf = c => c.buffer.slice(c.byteOffset, c.byteOffset + c.byteLength), out = [], add = (f, color) => out.push({ ...f, color });
      add(Solid.faces(cur.buf), 0x4d9dff);
      for (const s of cur.map.info.solids) {   // the entities the core really stops at (it leaves some out, as the game does)
        const g = Solid.faces(cur.buf, s.model, s.origin, { grown: true }), n = g.normal.length / 3;
        let hit = 0;
        for (let i = 0; i < n; i++) hit += sim.blocked(...[0, 1, 2].map(k => (g.pos[9 * i + k] + g.pos[9 * i + 3 + k] + g.pos[9 * i + 6 + k]) / 3 - 0.3 * g.normal[3 * i + k]), 1);
        if (hit > n / 2) add(Solid.faces(cur.buf, s.model, s.origin), 0x4d9dff);
      }
      for (const c of cur.clips) add(Solid.faces(buf(c)), 0x4d9dff);
      for (const t of cur.teles) add(Solid.faces(buf(t.bsp)), 0xff5a5a);
      cur.walls = out;
    }
    world.showSolid(cur.walls);
    cur.wallsOn = true;
  }
  function sens(k) {
    set.sens = Math.max(0.05, Math.round(set.sens * k * 100) / 100 + (k > 1 && set.sens < 0.2 ? 0.01 : 0));
    store("sc_play_set", set);
    game.set.sens = set.sens;
    drawSets();
    toast(`Mouse sensitivity ${set.sens}`);
  }
  const r1 = v => Math.round(v * 10) / 10, at = p => p.map(r1).join(" ");
  // the surface in the middle, and what stops a player there: the drawn and the solid ramp can differ
  function surface() {
    const v = game.view(now()), h = world.look(v);
    if (!h) return null;
    const slope = n => r1(Math.acos(Math.max(-1, Math.min(1, n[2]))) * 180 / Math.PI), kind = n => n[2] >= 0.7 ? "walkable" : n[2] > 0.01 ? "surf" : n[2] > -0.01 ? "wall" : "ceiling";
    const end = h.pos.map((x, k) => x - 40 * h.normal[k]), start = h.pos.map((x, k) => x + 48 * h.normal[k]), c = sim.trace(start, end, 1), tight = sim.blocked(...start, 1);     // straight at it, just before and behind
    return { ...h, slope: slope(h.normal), type: kind(h.normal), clip: c ? { slope: slope(c.normal), type: kind(c.normal) } : null, tight, tele: sim.inTeleport(h.pos.map((x, k) => x + 12 * h.normal[k]), 1) };
  }
  const describe = s => `${s.kind} ${s.name}, slope ${s.slope} (${s.type}), ` + (s.tight ? "no room to check what is solid" : !s.clip ? s.tele ? "teleports you" : "nothing solid there" : Math.abs(s.clip.slope - s.slope) < 0.5 ? "solid the same" : `solid at ${s.clip.slope} (${s.clip.type})`);
  let looking = false, from = null, to = null;
  function inspect() { looking = !looking; $("look").classList.toggle("hidden", !looking); if (!looking) { from = to = null; world.measure(null); } }
  function measure() {
    if (!looking) inspect();
    const s = surface();
    if (!s) { toast("Nothing there to measure to"); return; }
    if (!from || to) { from = s.pos; to = null; } else to = s.pos;
    world.measure(from, to);
  }
  function lookText() {
    const s = surface(), out = [s ? `${s.name || s.kind}  ${Math.round(s.dist)} u away\nslope ${s.slope}° ${s.type}${s.tight ? "" : s.clip ? Math.abs(s.clip.slope - s.slope) < 0.5 ? "" : `, but solid at ${s.clip.slope}° ${s.clip.type}` : s.tele ? ", teleports you" : ", nothing solid there"}\nat ${at(s.pos)}` : "nothing there"];
    const e = to || (from && s && s.pos);
    if (e) { const d = e.map((x, k) => x - from[k]); out.push(`${to ? "measured" : "from there"}: ${r1(Math.hypot(...d))} u, flat ${r1(Math.hypot(d[0], d[1]))}, up ${r1(d[2])}\nx ${r1(d[0])}  y ${r1(d[1])}`); }
    else out.push(`${name("measure")} measures from here`);
    return out.join("\n");
  }
  function mark() {
    const v = game.view(now()), s = surface(), clip = game.clip();
    cur.notes.push({ text: "", pos: v.pos.map(r1), yaw: r1(v.yaw), pitch: r1(v.pitch), speed: Math.round(game.speed), ...(game.timer.on && game.timer.n ? { time: game.timer.ms } : {}),
      ...(s ? { surface: describe(s), at: s.pos.map(r1) } : {}), ...(clip ? { clip } : {}), snap: PlayGame.pack(game.snap()), build: new Date(cur.stamp).toISOString() });
    keepNotes();
    toast(`Marked spot ${cur.notes.length}: write what is wrong in the menu`);
  }
  function keepNotes() { store(`sc_play_notes:${cur.m.name}`, cur.notes); flags(); }

  // rampbugs caught while playing (bugs.js), each with the 3 s before it as a clip
  const KEPT = 300;                            // a map; the oldest go first
  function flags() { cur.spots = PlayBugs.spots(cur.bugs); world.notes(cur.notes, cur.spots.slice(0, 100)); }
  function keepBugs() { PlayFiles.keep(`bugs:${cur.m.name}`, cur.bugs).catch(e => { console.warn(e); toast("The browser did not save the rampbugs"); }); }
  function caught(b) {
    const h = game.hist[Math.max(0, game.hist.length - 40)], eye = new Float32Array(h.s.buffer.slice(h.s.byteOffset, h.s.byteOffset + 12)), d = b.at.map((x, k) => x - eye[k] - (k === 2 ? 17 : 0));
    // a view of the place from 0.3 s before it
    b.view = [[eye[0], eye[1], eye[2] + 17].map(r1), r1(Math.atan2(d[1], d[0]) * 180 / Math.PI), r1(-Math.atan2(d[2], Math.hypot(d[0], d[1])) * 180 / Math.PI)];
    Object.assign(b, { build: new Date(cur.stamp).toISOString(), when: new Date().toISOString(), set: { maxvel: set.maxvel, airaccel: set.airaccel, bhopcap: set.bhopcap } });
    cur.bugs.push(b);
    cur.bugs.splice(0, cur.bugs.length - KEPT);
    flags();
    keepBugs();
    const s = cur.spots.find(s => s.list.includes(cur.bugs.length - 1));
    toast(`Rampbug: ${b.from} to ${b.to} u/s${s.times > 1 ? `, ${s.times} times here` : ""}`, 2500);
  }
  const KINDS = { stop: () => "Dead stop on a smooth ramp", edge: b => `Edge, sticks out about ${b.height} u`, stuck: () => "Stuck in the ramp" };
  const bugLine = b => `${KINDS[b.kind](b)}: ${b.from} to ${b.to} u/s${b.times > 1 ? `, ${b.times} times` : ""}${b.build !== new Date(cur.stamp).toISOString() ? " (another build)" : ""}`;
  function bugSurface(b) {                     // what is drawn where it was touched
    const d = b.at.map((x, k) => x - b.pos[k]), h = world.look({ pos: b.pos, yaw: Math.atan2(d[1], d[0]) * 180 / Math.PI, pitch: -Math.atan2(d[2], Math.hypot(d[0], d[1])) * 180 / Math.PI });
    return h && h.dist < 80 ? `${h.kind} ${h.name}` : null;
  }
  function bugText() {
    const n3 = n => n.map(x => Math.round(x * 1000) / 1000).join(" ");
    return [`${cur.m.name}, ${cur.spots.length} places with rampbugs, caught ${cur.bugs.length} times (speeds in u/s; positions are where the player's box touched)`,
      ...cur.spots.map((b, i) => { const s = bugSurface(b); return `${i + 1}. ${bugLine(b)}\n   at ${at(b.at)}${s ? `, ${s}` : ""}, ramp normal ${n3(b.ramp)}${b.kind === "edge" ? `, hit a surface with normal ${n3(b.normal)}` : ""}`; })].join("\n");
  }
  function drawBugs() {
    $("bugbox").classList.toggle("hidden", !cur.bugs.length);
    if (!cur.bugs.length) return;
    $("bugsay").textContent = `Caught ${cur.bugs.length} times in ${cur.spots.length} places. Red flags in the map. An edge is in the map: a seam or a lip you can fix. A dead stop is the game's own collision bug, on a ramp with nothing wrong.`;
    $("buglist").replaceChildren(...cur.spots.map((s, i) => {
      const d = document.createElement("div"), b = document.createElement("b"), t = document.createElement("span"), x = document.createElement("button");
      d.className = "note"; b.textContent = i + 1; t.textContent = bugLine(s); x.textContent = "Remove";
      x.onclick = () => { cur.bugs = cur.bugs.filter((_, k) => !s.list.includes(k)); keepBugs(); flags(); drawBugs(); draw(); };
      d.append(b, t, ...clipButtons(s.clip), x);
      return d;
    }));
  }
  function clipButtons(clip) {
    const w = document.createElement("button"), g = document.createElement("button");
    w.textContent = "Watch"; g.textContent = "Try it"; g.title = "Start 3 seconds before it";
    const go = f => () => { try { f(); } catch (e) { toast("That was recorded by another version of the page"); return; } draw(); lock(false); };
    w.onclick = go(() => { game.watch(clip); toast(`${name("slow")} slows it down, any other key goes back`, 4000); });
    g.onclick = go(() => { game.goto(clip); game.timer.practice = true; });
    return [w, g];
  }
  function download(what, data) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 1)], { type: "application/json" }));
    a.download = `${cur.m.name}_${what}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  function noteText() {
    return [`${cur.m.name}, ${cur.notes.length} marked spots (positions are the eye's; angles are yaw, pitch with down positive)`,
      ...cur.notes.map((n, i) => `${i + 1}. ${n.text || "(no text)"}\n   eye ${at(n.pos)}, looking ${n.yaw} ${n.pitch}, speed ${n.speed}${n.time ? `, ${time(n.time)} into the run` : ""}${n.surface ? `\n   at ${at(n.at)}: ${n.surface}` : ""}`)].join("\n");
  }
  function drawNotes() {
    $("notebox").classList.toggle("hidden", !cur.notes.length);
    $("notelist").replaceChildren(...cur.notes.map((n, i) => {
      const d = document.createElement("div"), b = document.createElement("b"), t = document.createElement("input"), go = document.createElement("button"), x = document.createElement("button");
      d.className = "note"; b.textContent = i + 1; t.type = "text"; t.value = n.text; t.placeholder = n.surface || "what is wrong here"; go.textContent = "Go there"; x.textContent = "Remove";
      t.setAttribute("aria-label", `Spot ${i + 1}`);
      t.onchange = () => { n.text = t.value; keepNotes(); };
      go.onclick = () => { try { game.use(PlayGame.unpack(n.snap)); game.timer.practice = true; } catch (e) { toast("That spot was marked by another version of the page"); } draw(); };
      x.onclick = () => { cur.notes.splice(i, 1); keepNotes(); drawNotes(); draw(); };
      d.append(b, t, ...(n.clip ? clipButtons(n.clip).slice(0, 1) : []), go, x);
      return d;
    }));
  }

  // ------------------------------------------------------------------ keys and mouse
  const NAMES = { Space: "Space", ShiftLeft: "Shift", ControlLeft: "Ctrl", AltLeft: "Alt", Wheel: "wheel", BracketLeft: "[", BracketRight: "]", Mouse0: "left click", Mouse1: "middle click", Mouse2: "right click", Mouse3: "mouse 4", Mouse4: "mouse 5" };
  const label = c => NAMES[c] || c.replace(/^Key|^Digit/, "").replace(/^Arrow/, "");
  const name = a => binds[a].map(label).join(" / ") || "(no key)";
  let byCode = {}, waiting = null;
  const index = () => { byCode = {}; for (const a in binds) for (const c of binds[a]) (byCode[c] = byCode[c] || []).push(a); };
  function code(c, down, t, tap) {
    for (const a of byCode[c] || []) {
      if (ONCE[a]) { if (down) ONCE[a](); }
      else game.input(tap ? { t, tap: a } : { t, action: a, down });
    }
  }
  addEventListener("keydown", e => {
    if (waiting) { e.preventDefault(); bind(e.code === "Escape" ? null : e.code); return; }
    if (!playing) return;
    if (e.code === "Escape") { document.exitPointerLock(); return; }
    if (e.code.startsWith("F") && e.code.length > 1 && /^F\d/.test(e.code)) return;       // F11, F12 stay the browser's
    e.preventDefault();
    if (!e.repeat) code(e.code, true, e.timeStamp);
  });
  addEventListener("keyup", e => { if (playing) { e.preventDefault(); code(e.code, false, e.timeStamp); } });
  addEventListener("mousedown", e => { if (waiting) { e.preventDefault(); bind("Mouse" + e.button); return; } if (playing) { e.preventDefault(); code("Mouse" + e.button, true, e.timeStamp); } });
  addEventListener("mouseup", e => { if (playing) { e.preventDefault(); code("Mouse" + e.button, false, e.timeStamp); } });
  addEventListener("contextmenu", e => { if (playing || waiting) e.preventDefault(); });
  addEventListener("wheel", e => { if (waiting) { bind("Wheel"); return; } if (playing) { e.preventDefault(); code("Wheel", true, e.timeStamp, true); } }, { passive: false });
  addEventListener("blur", () => { if (game) game.releaseAll(); });
  addEventListener("beforeunload", e => { if (playing) { e.preventDefault(); e.returnValue = ""; } });   // Ctrl+W with Ctrl on duck

  // every move the mouse reported since the last picture, each at its own time
  addEventListener("pointermove", e => {
    if (!playing) return;
    const l = (e.getCoalescedEvents ? e.getCoalescedEvents() : []).filter(c => c.movementX || c.movementY);
    let x = 0, y = 0;
    for (const c of l) { x += c.movementX; y += c.movementY; }
    if (l.length > 1 && x === e.movementX && y === e.movementY) for (const c of l) game.input({ t: c.timeStamp, dx: c.movementX, dy: c.movementY });
    else if (e.movementX || e.movementY) game.input({ t: e.timeStamp, dx: e.movementX, dy: e.movementY });
  });

  async function lock(full) {
    if (!game || busy) return;
    try {
      if (full && !document.fullscreenElement) {
        await document.documentElement.requestFullscreen();
        if (navigator.keyboard && navigator.keyboard.lock) await navigator.keyboard.lock().catch(() => {});   // Ctrl+W, Esc reach the page
      }
      try { await $("c").requestPointerLock(set.raw ? { unadjustedMovement: true } : undefined); }
      catch (e) { if (e.name !== "NotSupportedError") throw e; await $("c").requestPointerLock(); toast("Raw mouse input is not available here"); }
    } catch (e) { say(e.name === "SecurityError" || e.name === "NotAllowedError" || e.name === "InvalidStateError" ? "The browser needs a moment after Esc: click Play again." : e.message); }
  }
  document.addEventListener("pointerlockchange", () => { if (document.pointerLockElement) start(); else stop(); });
  function start() {
    playing = true;
    game.pause();
    if (document.activeElement) document.activeElement.blur();
    $("menu").classList.add("hidden"); $("menu").classList.remove("first"); $("hud").classList.remove("hidden");
  }
  function stop() { if (!playing) return; playing = false; game.pause(); showMenu(); }

  // ------------------------------------------------------------------ the menu
  function showMenu() {
    $("menu").classList.remove("hidden");
    const on = !!cur;
    for (const id of ["play", "full", "reload", "zonebox"]) $(id).classList.toggle("hidden", !on);
    if (!on) { $("hud").classList.add("hidden"); return; }
    $("title").textContent = cur.m.name;
    $("reload").textContent = cur.seen !== cur.stamp ? "Load the new build" : "Reload the map";
    $("locbox").classList.toggle("hidden", !game.locs.length);
    const clear = document.createElement("button");
    clear.textContent = "Remove all";
    clear.onclick = () => { game.locs = []; game.loc = -1; saveLocs(); showMenu(); };
    $("locs").replaceChildren(...game.locs.map((l, i) => {
      const b = document.createElement("button");
      b.textContent = `${i + 1}${i === game.loc ? " (last)" : ""}`;
      b.title = "Load this one";
      b.onclick = () => { game.load(i); draw(); showMenu(); };
      return b;
    }), clear);
    drawBugs();
    drawNotes();
    $("bestbox").classList.toggle("hidden", !game.best);
    if (game.best) $("bestsay").textContent = `Best time ${time(game.best.ms)}${cur.bestStamp && cur.bestStamp !== cur.stamp ? ", on another build of the map" : ""}`;
    const z = game.map.zones || {}, both = z.start && z.end;
    $("zonesay").textContent = both ? (cur.own ? "Timed between zones set here. Green is the start, red the finish." : "Timed between the map's own start and finish zones.")
      : `The map has no ${z.start ? "finish" : z.end ? "start" : "timer"} zone this page knows. Set one where you stand.`;
    $("unstart").classList.toggle("hidden", !game.customStart);
  }
  function bind(c) {
    const a = waiting;
    waiting = null;
    if (c) {
      for (const k in binds) if (k !== a) binds[k] = binds[k].filter(x => x !== c);
      binds[a] = [c];
      store("sc_play_binds", binds);
    }
    index(); drawBinds();
  }
  function drawBinds() {
    $("binds").replaceChildren(...Object.keys(ACTIONS).map(a => {
      const d = document.createElement("div"), s = document.createElement("span"), b = document.createElement("button");
      d.className = "set"; s.textContent = ACTIONS[a]; b.textContent = waiting === a ? "press a key" : name(a);
      b.classList.toggle("wait", waiting === a);
      b.dataset.bind = a;
      b.onclick = e => { e.stopPropagation(); setTimeout(() => { waiting = a; drawBinds(); }); };
      d.append(s, b);
      return d;
    }));
  }
  function drawSets() {
    $("sets").replaceChildren(...SETS.map(([k, text, num]) => {
      const d = document.createElement("label"), s = document.createElement("span"), i = document.createElement("input");
      d.className = "set"; s.textContent = text; i.dataset.set = k;
      if (num) { i.type = "number"; Object.assign(i, num); i.value = set[k]; } else { i.type = "checkbox"; i.checked = set[k]; }
      i.onchange = () => {
        if (num) { const v = parseFloat(i.value); if (!Number.isFinite(v)) { i.value = set[k]; return; } set[k] = Math.min(num.max, Math.max(num.min, v)); i.value = set[k]; } else set[k] = i.checked;
        store("sc_play_set", set);
        applySet(k);
      };
      d.append(s, i);
      return d;
    }));
  }
  function applySet(k) {
    $("keys").classList.toggle("hidden", !set.keys);
    if (!game) return;
    Object.assign(game.set, { sens: set.sens, autohop: set.autohop });
    world.bright.value = set.bright; world.flat.value = set.flat ? 1 : 0; world.setTriggers(set.triggers); world.scale = set.scale; world.resize(); world.setFov(set.fov); lines(); walls();
    if (!set.ghost) world.ghost(null);
    if (!set.bugs !== !game.catcher) game.catcher = set.bugs ? new PlayBugs.Catcher(sim) : null;
    if (k === "maxvel" || k === "airaccel" || k === "bhopcap") {        // the core takes these when it opens the map
      const s = sim.save();
      sim.open(new Uint8Array(cur.buf), set, cur.clips, cur.teles);
      sim.load(s);
    }
    draw();
  }

  // ------------------------------------------------------------------ the picture
  let hud = 0, frames = 0, fps = 0, fpsT = 0, lookT = 0, last = 0, stats = [], timing = "";
  function draw() { if (world && game) world.draw(game.view(now())); }
  function loop() {
    requestAnimationFrame(loop);
    if (!playing || busy) return;
    const t = now(), first = game.queue.length ? game.queue[0].t : null;
    game.advance(t);
    if (set.ghost) world.ghost(game.ghost);
    world.draw(game.view(t));
    if (set.timing) stats.push([t - last, now() - t, first === null ? null : now() - first]);
    last = t;
    frames++;
    if (t - fpsT > 500) { fps = Math.round(frames * 1000 / (t - fpsT)); frames = 0; fpsT = t; if (stats.length) timings(); }
    if (looking && t - lookT > 100) { lookT = t; $("look").textContent = lookText(); }
    if (t - hud > 30) { hud = t; numbers(t); }
  }
  // over the last half second: the time between pictures, the page's own work on one, and how old the oldest input in it was
  function timings() {
    const col = i => stats.slice(1).map(s => s[i]).filter(v => v !== null).sort((a, b) => a - b), mid = a => a.length ? a[a.length >> 1].toFixed(1) : "-", top = a => a.length ? a[a.length - 1].toFixed(1) : "-";
    const [f, w, i] = [0, 1, 2].map(col);
    timing = `picture every ${mid(f)} ms, longest ${top(f)}\nwork ${mid(w)} ms, longest ${top(w)}\ninput drawn after ${mid(i)} ms, longest ${top(i)}\n`;
    stats = [];
  }
  function numbers(t) {
    const T = game.timer, v = sim.vel, p = sim.pos;
    $("speed").textContent = Math.round(game.speed);
    $("time").textContent = T.on || T.done ? time(T.ms) : "";
    $("time").classList.toggle("done", T.done);
    if (T.practice && (T.on || T.done)) { const s = document.createElement("small"); s.textContent = " practice"; $("time").append(s); }
    const late = game.behind;
    $("diff").textContent = late === null ? "" : `${late < 0 ? "-" : "+"}${(Math.abs(late) / 1000).toFixed(2)}`;
    $("diff").className = late < 0 ? "ahead" : "late";
    $("info").textContent = `${set.timing ? timing : ""}${fps} fps, physics 131.5${game.slow ? " (slow motion)" : ""}${game.noclip ? "\nnoclip" : ""}\nup ${Math.round(v[2])}\npos ${p.map(Math.round).join(" ")}` +
      `\n${game.locs.length ? `saveloc ${game.loc + 1} / ${game.locs.length}` : `${name("save")} saves, ${name("load")} loads`}${cur.bugs.length ? `\nrampbugs ${cur.bugs.length}, places ${cur.spots.length}` : ""}` +
      (game.show ? `\n${game.show.i < game.show.ticks.length ? "watching" : "the end: any key goes back"}` : "");
    if (set.keys) for (const k of document.querySelectorAll("#keys [data-a]")) k.classList.toggle("on", !!game.held[k.dataset.a]);
    if (t > toastT) $("toast").style.opacity = 0;
  }
  addEventListener("resize", () => { if (world) { world.resize(); draw(); } });

  // ------------------------------------------------------------------ buttons
  $("play").onclick = () => lock(false);
  $("full").onclick = () => lock(true);
  $("reload").onclick = reload;
  $("pick").onclick = () => $("file").click();
  for (const i of [$("file"), $("dirinput")]) i.onchange = () => { const files = [...i.files]; i.value = ""; if (files.length) PlayFiles.loose(files, "").then(use).catch(fail); };
  $("folder").onclick = async () => {
    if (!window.showDirectoryPicker) { $("dirinput").click(); return; }
    try { const h = await window.showDirectoryPicker({ id: "maps" }); PlayFiles.remember(h); await use(new PlayFiles.Folder(h)); } catch (e) { if (e.name !== "AbortError") fail(e); }
  };
  PlayFiles.last().then(h => {
    if (!h || !h.requestPermission) return;
    $("reopen").textContent = `Open ${h.name} again`;
    $("reopen").classList.remove("hidden");
    $("reopen").onclick = async () => { try { if (await h.requestPermission({ mode: "read" }) === "granted") await use(new PlayFiles.Folder(h)); } catch (e) { fail(e); } };
  });
  addEventListener("dragover", e => { e.preventDefault(); $("drop").classList.remove("hidden"); });
  addEventListener("dragleave", e => { if (!e.relatedTarget) $("drop").classList.add("hidden"); });
  addEventListener("drop", async e => {
    e.preventDefault(); $("drop").classList.add("hidden");
    try { const s = await PlayFiles.dropped(e.dataTransfer); if (s.h) PlayFiles.remember(s.h); await use(s); } catch (err) { fail(err); }
  });
  for (const b of document.querySelectorAll("[data-zone]")) b.onclick = () => {
    game.setZone(b.dataset.zone);
    localStorage.removeItem(`sc_play_best:${cur.m.name}`); lines();
    cur.own = { ...cur.own, [b.dataset.zone]: game.map.zones[b.dataset.zone] };
    store(`sc_play_zones:${cur.m.name}`, cur.own);
    world.zones(game.map.zones); showMenu(); draw();
  };
  $("bestdrop").onclick = () => { game.best = null; localStorage.removeItem(`sc_play_best:${cur.m.name}`); lines(); world.ghost(null); showMenu(); draw(); };
  $("notecopy").onclick = async () => { try { await navigator.clipboard.writeText(noteText()); say("Copied."); } catch (e) { fail(e); } };
  $("notesave").onclick = () => {              // views: name, eye, yaw, pitch - a list to take pictures from
    const notes = cur.notes.map(({ snap, ...n }) => n);
    download("spots", { map: cur.m.name, notes, views: notes.map((n, i) => [`spot_${i + 1}`, n.pos, n.yaw, n.pitch]) });
  };
  $("bugcopy").onclick = async () => { try { await navigator.clipboard.writeText(bugText()); say("Copied."); } catch (e) { fail(e); } };
  $("bugsave").onclick = () => download("rampbugs", { map: cur.m.name, rampbugs: cur.spots.map(({ list, ...b }) => ({ ...b, surface: bugSurface(b) })), views: cur.spots.map((b, i) => [`rampbug_${i + 1}`, ...b.view]) });
  $("bugclear").onclick = () => { cur.bugs = []; keepBugs(); flags(); drawBugs(); draw(); };
  $("noteclear").onclick = () => { cur.notes = []; keepNotes(); drawNotes(); draw(); };
  $("unstart").onclick = () => { game.clearStart(); showMenu(); };
  $("defbinds").onclick = () => { for (const a in DEFAULTS) binds[a] = [...DEFAULTS[a]]; store("sc_play_binds", binds); index(); drawBinds(); };

  index(); drawBinds(); drawSets(); applySet();
  requestAnimationFrame(loop);
  const link = /^#maps=(m\/[0-9a-f]{32}\/)$/.exec(location.hash);              // the maps this site holds behind a link
  if (link) use(new PlayFiles.Linked(link[1])).catch(fail);
  window.__play = { get game() { return game; }, get sim() { return sim; }, get world() { return world; }, get playing() { return playing; } };   // for the tests
})();

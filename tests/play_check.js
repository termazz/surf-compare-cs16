// What tests/test_play.py asks the playtest page's code (web/play/) in node: node play_check.js <dir> -> JSON.
// <dir>: room.bsp (test_play.py's room), model.mdl
const fs = require("fs"), path = require("path");
const PLAY = path.join(__dirname, "..", "web", "play"), dir = process.argv[2];
const Bsp = require(path.join(PLAY, "bsp.js")), Studio = require(path.join(PLAY, "studio.js"));
const PlaySim = require(path.join(PLAY, "sim.js")), { Game, Ghost, FRAMETIME, pack, unpack } = require(path.join(PLAY, "game.js"));
const { Catcher, spots } = require(path.join(PLAY, "bugs.js"));
const read = f => { const b = fs.readFileSync(path.join(dir, f)); return b.buffer.slice(b.byteOffset, b.byteOffset + b.length); };
const hex = b => Buffer.from(b).toString("hex");

(async () => {
  const out = {}, buf = read("room.bsp"), map = Bsp.parse(buf);
  out.batches = map.batches.map(b => ({ kind: b.kind, tex: map.textures[b.tex].name, pos: [...b.pos], uv: [...b.uv], luv: [...b.luv] }));
  out.light = { w: map.light.w, h: map.light.h };
  // the light under the middle of a face's first corner, as a drawn pixel gets it
  out.lit = map.batches.filter(b => b.kind === "solid").map(b => { const x = Math.floor(b.luv[0] * map.light.w), y = Math.floor(b.luv[1] * map.light.h);
    return [map.textures[b.tex].name, ...map.light.data.slice(4 * (y * map.light.w + x), 4 * (y * map.light.w + x) + 3)]; });
  out.lut = [...Bsp.LIGHT_LUT];
  out.info = map.info;
  out.textures = map.textures.map(t => [t.name, t.rgba ? [...t.rgba.slice(0, 4)] : null]);
  const refuse = f => { try { f(); return null; } catch (e) { return e.message; } };
  out.refused = [refuse(() => Bsp.parse(new ArrayBuffer(4))), refuse(() => Bsp.parse(buf.slice(0, 400)))];
  const mdl = read("model.mdl");
  out.model = Studio.placed(map.entities).map(p => Studio.load(mdl).map(q => [...Studio.place(q, p.origin, p.angles).pos])).flat(2);
  out.badModel = refuse(() => Studio.load(mdl.slice(0, 300)));

  const sim = await PlaySim.create(require(path.join(PLAY, "play_sim.js")));
  sim.open(new Uint8Array(buf));
  const fresh = (set) => new Game(sim, { spawn: map.info.spawn, zones: { ...map.info.zones } }, set);
  const run = (g, from, to, step = 1000 / 60) => { for (let t = from; t < to; t += step) { g.advance(t); g.view(t); } g.advance(to); };
  const key = (g, t, action, down = true) => g.input({ t, action, down });

  // the clock: 131.5 ticks a second of 7 or 8 whole ms, whatever the picture rate
  { const g = fresh(), ms = []; const st = sim.step; sim.step = (...a) => { ms.push(a[5]); return st(...a); };
    g.advance(0); run(g, 0, 10000); sim.step = st;
    out.clock = { ticks: g.ticks, kinds: [...new Set(ms)].sort(), sum: ms.reduce((a, b) => a + b, 0) }; }

  // the same inputs drawn at different rates end in the same state, byte for byte
  out.rates = [];
  for (const hz of [30, 60, 144, 360, 0]) {
    const g = fresh(), ev = [{ t: 5.3, action: "forward", down: true }, { t: 6, action: "jump", down: true }];
    for (let i = 0; i < 3500; i++) {
      ev.push({ t: 10 + i, dx: Math.round(6 * Math.sin(i / 90)), dy: 0 });
      if (i % 283 === 0) ev.push({ t: 10.4 + i, action: i % 566 ? "left" : "right", down: true }, { t: 10.5 + i, action: i % 566 ? "right" : "left", down: false });
    }
    let t = 0, k = 0, rnd = 1;
    g.advance(0);
    while (t < 4000) {
      rnd = rnd * 16807 % 2147483647;
      t += hz ? 1000 / hz : 3 + rnd % 40;
      while (k < ev.length && ev[k].t <= t) g.input(ev[k++]);
      g.advance(t); g.view(t);
    }
    const h = g.hist[500];
    out.rates.push([hex(h.s), h.yaw, h.rem]);
  }

  // drawing (view) and the tick it peeks at change nothing
  { const g = fresh(); key(g, 0, "forward"); g.advance(0); g.advance(500); const a = hex(sim.save()); g.view(504); out.viewKeeps = a === hex(sim.save()); }

  // the run: out of the start zone, into the finish
  { const g = fresh(), said = []; g.onevent = (w, d) => said.push([w, d]);
    let out0 = null, ms = 0; const st = sim.step;
    sim.step = (...a) => { const r = st(...a), p = sim.pos; if (p[0] - 16 > 64) { if (out0 === null) out0 = ms; ms += a[5]; } return r; };
    key(g, 0, "forward"); g.advance(0); run(g, 0, 7000); sim.step = st;
    out.finish = { said, x: sim.pos[0], z: sim.pos[2] };
    // the same with a saveloc loaded on the way: practice
    const h = fresh(), said2 = []; h.onevent = (w, d) => said2.push([w, d]);
    key(h, 0, "forward"); h.advance(0); run(h, 0, 3000); key(h, 3001, "save"); key(h, 3002, "save", false); run(h, 3000, 3500);
    key(h, 3501, "load"); key(h, 3600, "load", false); run(h, 3500, 8000);
    out.practice = said2;
    // the best run: kept as text, its ghost where the player was, ahead / behind at the same place
    const b = Ghost.from(JSON.parse(JSON.stringify(g.best.text())));
    const j = fresh(); j.best = b; key(j, 0, "forward"); j.advance(0); let worst = 0, diff = 0, seen = 0;
    for (let t = 5; t < 7000; t += 5) { j.advance(t); const q = j.ghost; if (!q) continue; seen++; worst = Math.max(worst, Math.hypot(...q.pos.map((x, k) => x - sim.pos[k]))); diff = Math.max(diff, Math.abs(j.behind)); }
    out.ghost = { seen, worst, diff, best: g.best.ms, practiceBest: h.best, same: j.best === b, bytes: JSON.stringify(b.text()).length };
    // stopping for a second on the way: a second behind from there on, and no new best
    const l = fresh(); l.best = b; key(l, 0, "forward"); l.advance(0); run(l, 0, 3000); const at0 = l.behind; key(l, 3001, "forward", false); run(l, 3000, 4000); key(l, 4001, "forward"); run(l, 4000, 5000);
    out.late = [at0, l.behind]; run(l, 5000, 8000); out.late.push(l.timer.done, l.best === b);
    // a saveloc of the same run goes on being recorded up to there; another run's is not
    const k = fresh(); key(k, 0, "forward"); k.advance(0); run(k, 0, 2500); k.save(); run(k, 2500, 3000); k.load(0); const n0 = k.rec.p.length, want = 5 * Math.ceil(k.timer.n / 4); k.restart(); run(k, 3000, 5000); k.load(0);
    out.recorded = [n0 === want && n0 > 0, k.rec.p.length]; }

  // a saveloc continues exactly as the first time, also through the browser's storage
  { const g = fresh(); key(g, 0, "forward"); key(g, 0, "jump"); g.advance(0); run(g, 0, 1500);
    g.save(); const at = g.locs[0].snap, ends = [];
    const on = () => { for (let i = 0; i < 200; i++) { g.look(3, 0); g.tick(); } return [hex(sim.save()), g.yaw, g.rem, g.timer.ms]; };
    ends.push(on()); g.load(0); ends.push(on());
    g.locs[0].snap = unpack(JSON.parse(JSON.stringify(pack(at)))); g.load(0); ends.push(on());
    out.saveloc = ends; }

  // rewind goes back along the way it came
  { const g = fresh(); key(g, 0, "forward"); g.advance(0); run(g, 0, 2000); const h = g.hist[g.hist.length - 200], n = g.hist.length;
    g.input({ t: 2000, action: "rewind", down: true }); while (g.hist.length > n - 200) g.tick0 = g.advance(g.simT + FRAMETIME + 0.001);
    out.rewind = [hex(h.s) === hex(sim.save()), g.timer.practice]; }

  // hold to hop: speed is kept, off the ground again in the tick after the landing; without it one jump a press
  const hops = auto => { const g = fresh({ autohop: auto }); key(g, 0, "forward"); g.advance(0); run(g, 0, 400); key(g, 401, "jump"); let n = 0, was = true, ground = 0;
    for (let i = 0; i < 500; i++) { g.advance(g.simT + FRAMETIME + 0.001); if (was && !sim.onground) n++; if (sim.onground && n) ground++; was = sim.onground; } return [n, ground]; };
  out.hops = { hold: hops(true), press: hops(false) };

  // surfing: on the steep ramp the player slides and is never on the ground
  { const g = fresh(); sim.place([600, 1560, 760], [0, 0, 0]); g.advance(0); let ground = 0, touched = 0;
    for (let i = 0; i < 60; i++) { g.advance(g.simT + FRAMETIME + 0.001); ground += sim.onground; if (Math.abs(sim.vel[1]) > 50) touched++; }
    out.surf = { ground, touched, vel: sim.vel }; }

  // what a player would hit: the ramp's own slope, the floor, nothing in the open
  { const deg = h => h && Math.round(Math.acos(h.normal[2]) * 1800 / Math.PI) / 10;
    out.trace = [deg(sim.trace([600, 1560, 800], [600, 1560, 600], 1)), deg(sim.trace([600, 0, 100], [600, 0, -20], 0)), sim.trace([600, 0, 100], [600, 0, 60], 0), sim.trace([600, 0, 100], [600, 0, -20], 0).pos[2]]; }

  // the faces of what is solid: open in front, solid behind for the core itself; put back onto the brushes' own planes
  { const Solid = require(path.join(PLAY, "solid.js")), g = Solid.faces(buf, 0, [0, 0, 0], { grown: true }), f = Solid.faces(buf), n = f.normal.length / 3; let ok = 0; const planes = new Set();
    const mid = (p, i) => [0, 1, 2].map(k => (p[9 * i + k] + p[9 * i + 3 + k] + p[9 * i + 6 + k]) / 3);
    for (let i = 0; i < n; i++) {
      const q = [...f.normal.subarray(3 * i, 3 * i + 3)], c = mid(g.pos, i), at = s => c.map((x, k) => x + s * q[k]), m = mid(f.pos, i);
      ok += sim.blocked(...at(-0.2), 1) && !sim.blocked(...at(0.2), 1);
      planes.add(q.map(x => Math.round(x * 100) / 100 + 0).join(" ") + " " + Math.round(q.reduce((a, x, k) => a + x * m[k], 0)));
    }
    out.solid = { n, ok, planes: [...planes], wall: Solid.faces(buf, 4).normal.length / 3, list: map.info.solids }; }

  // a teleport whose volume is its own .bsp
  { const box = new Uint8Array(read("tele.bsp")); out.teles = Bsp.parse(read("tele_map.bsp")).info.teles;
    sim.open(new Uint8Array(buf), {}, [], [{ bsp: box, dest: [0, 300, 40], yaw: 90 }]);
    sim.place([400, 0, 37]); const a = sim.step(0, 0, 0, 0, 0, 8); sim.place([500, 0, 37]); const p = sim.peek(0, 0, 0, 0, 0, 8).flags & 1, f = sim.step(0, 0, 0, 0, 0, 8) & 1;
    out.ownTele = [a & 1, p, f, sim.pos, sim.yaw]; out.inTele = [sim.inTeleport([500, 0, 37], 0), sim.inTeleport([400, 0, 37], 0)]; sim.open(new Uint8Array(buf)); }

  // rampbugs: a lip between two pieces of a ramp, a wall across it, and the game's own dead stop on the flat of it
  { sim.open(new Uint8Array(read("lip.bsp")));
    const s = Math.sqrt(3) / 2, ride = (x, up, speed, n, off = 0.5) => {        // along the ramp, holding D into it
      const g = new Game(sim, { spawn: { pos: [0, 0, 0], yaw: 0 }, zones: {} }), got = [];
      const d = off + 16 * s + 36 / 2, y = 1400 + up / 2 - s * d;
      sim.place([x, y, 400 + up * s + d / 2], [speed, 0, 0]); g.catcher = new Catcher(sim); g.onevent = (w, b) => { if (w === "bug") got.push(b); };
      key(g, 0, "left"); g.advance(0);
      for (let i = 0; i < n && !got.length; i++) g.advance(g.simT + FRAMETIME + 0.001);
      return [g, got]; };
    const [g, edge] = ride(700, 1500, 1500, 60), [, again] = ride(600, 1300, 1400, 60), [, wall] = ride(2600, 1500, 1500, 60);
    const e = edge[0];
    let stop = null;
    for (let k = 0; k < 20000 && !stop; k += 7) stop = ride(-5900 + 0.3 * k, 2500 + 0.17 * k, 1200, 3, k * 1e-8)[1].find(b => b.kind === "stop") || null;    // next to no room to the ramp: what it takes
    out.bugs = { edge: e && [e.kind, e.from, e.to, e.height, e.normal.map(x => x + 0)], wall, stop, places: spots([e, again[0], stop].filter(Boolean)).map(b => [b.times, b.kind]) };
    // its clip: the second after it is added, it plays back to the same place, stands there, and a key goes back
    ride(0, 0, 0, 0);
    const [h, got] = ride(700, 1500, 1500, 60), b = got[0]; h.onevent = () => {};
    let at = null; for (let i = 0; i < 200; i++) { h.tick(); if (i === 130) at = hex(sim.save()); }
    const now = hex(sim.save()), c = b.clip; h.watch(c); for (let i = 0; i < c.n; i++) h.tick();
    const same = hex(sim.save()) === at; h.tick(); h.view(1); const stands = hex(sim.save()) === at;
    h.apply({ t: 0, action: "forward", down: true }); const back = hex(sim.save()) === now && !h.show && !h.on("forward");
    h.save(); h.tick(); h.load(0); h.tick(); h.tick();
    out.clip = { same, stands, back, n: c.n, lead: b.lead, short: h.clip().n === 2 };
    sim.open(new Uint8Array(buf)); }

  // noclip through the floor, and no leaving it inside a wall
  { const g = fresh(), said = []; g.onevent = w => said.push(w); g.advance(0); g.toggleNoclip(); key(g, 0, "duck"); g.advance(62);
    const under = sim.pos[2]; g.releaseAll(); g.toggleNoclip(); out.noclip = [under < 0, said, g.noclip]; }

  // the teleport: placed at the destination, facing its way
  { const g = fresh(), said = []; g.onevent = w => said.push(w); sim.place([-900, 0, 37]); g.advance(0); g.advance(50); out.tele = [said, sim.pos.map(Math.round), g.yaw]; }

  // slow motion: a quarter of the ticks; a hang plays only its last quarter second
  { const g = fresh(); g.advance(0); g.slow = true; for (let t = 0; t <= 1000; t += 10) g.advance(t); out.slow = g.ticks;
    const h = fresh(); h.advance(0); h.advance(60000); out.hang = h.ticks; }

  // a file the core refuses is an error with its reason, not a crash
  { let e = null; try { sim.open(new Uint8Array(200)); } catch (x) { e = x.message; } out.coreRefuses = e; }
  process.stdout.write(JSON.stringify(out));
})().catch(e => { console.error(e); process.exit(1); });

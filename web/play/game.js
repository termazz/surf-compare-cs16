// game.js - playing: the game's clock, inputs on it, the timer, savelocs, rewind, the best run and its ghost. No DOM and no drawing (tested in node).
//
// The physics always runs at Surf Gateway's 131.5 fps: a tick is 0.007605 s, sent as 7 or 8 whole ms like the game does,
// whatever the screen's rate. Every input keeps the time it happened at and is played in the tick it belongs to, so a
// 60 Hz screen (two or three ticks a picture) turns and strafes the same as a 240 Hz one.
//
//   const g = new Game(sim, {spawn: {pos, yaw}, zones: {start, end}})
//   g.input({t, dx, dy}) / g.input({t, action, down}) / g.input({t, tap: "jump"})     t = ms, performance.now()'s clock
//   g.advance(now)       play every tick up to now
//   g.catcher = new Catcher(sim): rampbugs are caught ("bug" events); g.watch(bug.clip) plays one again, g.goto(bug.clip) starts there
//   g.view(now) -> {pos (the eye), yaw, pitch}    what to draw: the last tick + the started one, no added delay
(function (root) {
  "use strict";
  const FRAMETIME = 7.605;                      // ms: the game's 131.5 fps
  const MAX_BEHIND = 250;                       // ms: after a hang, play only the last of it
  const JUMP = 2, DUCK = 4, MOVE = 400;
  const HULL = 16, HULL_Z = 36, HULL_Z_DUCK = 18;
  const REWIND_TICKS = Math.round(5 * 60000 / FRAMETIME);
  const NOCLIP_SPEED = 1200;
  const BEFORE = Math.round(3000 / FRAMETIME), AFTER = Math.round(1000 / FRAMETIME);      // a clip: 3 s up to a rampbug and 1 s on
  const REC_EVERY = 4;                          // a run is kept as a point every 4th tick (30 ms), drawn in between

  const touching = (p, ducked, b) => { const h = ducked ? HULL_Z_DUCK : HULL_Z;
    return p[0] >= b[0] - HULL && p[0] <= b[3] + HULL && p[1] >= b[1] - HULL && p[1] <= b[4] + HULL && p[2] >= b[2] - h && p[2] <= b[5] + h; };

  const b64 = b => { let s = ""; for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192)); return btoa(s); };
  const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
  const turn = a => a - 360 * Math.floor((a + 180) / 360);

  // a finished run: where it was when. As text (the browser's storage): 16-bit numbers, 0.5 u and 0.006 degrees fine
  class Ghost {
    constructor(ms, points) { this.ms = ms; this.p = points; this.n = points.length / 5; this.hint = -1; }     // x, y, z, yaw, pitch each
    text() {
      const q = new Int16Array(this.p.length);
      for (let i = 0; i < q.length; i++) q[i] = Math.max(-32768, Math.min(32767, Math.round(this.p[i] * (i % 5 < 3 ? 2 : 32767 / 180))));
      return { ms: this.ms, d: b64(new Uint8Array(q.buffer)) };
    }
    static from(t) {
      const q = new Int16Array(unb64(t.d).buffer);
      return new Ghost(t.ms, Float32Array.from(q, (v, i) => v / (i % 5 < 3 ? 2 : 32767 / 180)));
    }
    at(ms) {                                    // where it was that long after its start; at the finish afterwards
      const t = Math.max(0, Math.min(this.n - 1, (ms / FRAMETIME - 1) / REC_EVERY)), i = Math.min(this.n - 2, Math.floor(t)), k = t - i, a = 5 * i, b = a + 5, p = this.p;
      if (this.n < 2) return null;
      const far = Math.hypot(p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]) > 400;             // a teleport: no slide
      const at = j => far ? p[(k < 0.5 ? a : b) + j] : p[a + j] + (p[b + j] - p[a + j]) * k;
      return { pos: [at(0), at(1), at(2)], yaw: turn(p[a + 3] + turn(p[b + 3] - p[a + 3]) * (far ? 0 : k)), pitch: at(4) };
    }
    passed(pos) {                               // when it was nearest to this place, looking on from the last answer; null = never near
      const p = this.p, d2 = i => (p[5 * i] - pos[0]) ** 2 + (p[5 * i + 1] - pos[1]) ** 2 + (p[5 * i + 2] - pos[2]) ** 2;
      const look = (a, b) => { let m = -1, best = 600 * 600; for (let i = Math.max(0, a); i < Math.min(this.n, b); i++) { const d = d2(i); if (d < best) { best = d; m = i; } } return m; };
      let i = this.hint < 0 ? -1 : look(this.hint - 10, this.hint + 70);
      if (i < 0) i = look(0, this.n);
      this.hint = i;
      if (i < 0) return null;
      let t = i;                                // between two points: along the line
      const j = i + 1 < this.n && (i === 0 || d2(i + 1) < d2(i - 1)) ? i : i - 1;
      if (j >= 0 && j + 1 < this.n) {
        let dot = 0, len = 0;
        for (let k = 0; k < 3; k++) { const s = p[5 * j + 5 + k] - p[5 * j + k]; dot += (pos[k] - p[5 * j + k]) * s; len += s * s; }
        t = j + (len ? Math.max(0, Math.min(1, dot / len)) : 0);
      }
      return Math.min(this.ms, (t * REC_EVERY + 1) * FRAMETIME);
    }
  }

  // a stretch of play as its inputs: {s: the state it starts from, n, d: a tick is yaw, pitch and [forward, side, buttons, ms]}.
  // The core gives the same ticks again, so it plays back exactly (on another build of the map: the same keys there)
  const TICK = 12;
  function clipOf(s, ticks) {
    const b = new Uint8Array(TICK * ticks.length), v = new DataView(b.buffer);
    ticks.forEach((q, i) => { v.setFloat32(TICK * i, q[0], true); v.setFloat32(TICK * i + 4, q[1], true); b.set([q[2] / MOVE + 1, q[3] / MOVE + 1, q[4], q[5]], TICK * i + 8); });
    return { s: b64(s), n: ticks.length, d: b64(b) };
  }
  function clipTicks(c) {
    const b = unb64(c.d), v = new DataView(b.buffer);
    return Array.from({ length: c.n }, (_, i) => [v.getFloat32(TICK * i, true), v.getFloat32(TICK * i + 4, true), (b[TICK * i + 8] - 1) * MOVE, (b[TICK * i + 9] - 1) * MOVE, b[TICK * i + 10], b[TICK * i + 11]]);
  }

  const NOTIME = () => ({ ms: 0, on: false, done: false, practice: false, n: 0, run: 0 });

  class Game {
    constructor(sim, map, settings = {}) {
      this.sim = sim;
      this.map = map;                           // spawn {pos, yaw}, zones {start, end}
      this.set = Object.assign({ sens: 2, mYaw: 0.022, mPitch: 0.022, autohop: true, slow: 0.25 }, settings);
      this.queue = [];
      this.held = {};                           // action -> down now
      this.tapped = {};                         // went down since the last tick: counts for one tick even if up again
      this.locs = [];                           // savelocs: {snap}
      this.loc = -1;
      this.hist = [];                           // one snapshot per tick, the last 5 minutes
      this.noclip = this.slow = false;
      this.yaw = this.pitch = 0;
      this.rem = 0;
      this.ticks = 0;
      this.best = null;                         // the Ghost of the fastest run without loads
      this.rec = { run: 0, p: [] };             // the run being recorded; a load of another run's position stops it
      this.runs = 0;
      this.catcher = null;                      // bugs.js's Catcher: "bug" events, each with its clip
      this.take = 0;                            // counts up when play doesn't go on from the last tick: a clip is within one
      this.after = null;                        // {bug, s, ticks, take}: the second after a bug is still being added to its clip
      this.show = null;                         // {ticks, i, back}: a clip being watched
      this.onevent = () => {};                  // (name, data): "finish", "kill", "tele", "save", "load", "bug", "clip" (its last second is there), "watched"
      this.simT = null;
      this.restart();
    }

    // ---- positions
    snap() {
      return { s: this.sim.save(), yaw: this.yaw, pitch: this.pitch, rem: this.rem, timer: { ...this.timer } };
    }
    use(q) {
      this.sim.load(q.s);
      this.cut();
      this.yaw = q.yaw; this.pitch = q.pitch; this.rem = q.rem;
      this.timer = { ...q.timer };
      this.noclip = false;
      if (this.timer.run === this.rec.run) this.rec.p.length = Math.min(this.rec.p.length, 5 * Math.ceil(this.timer.n / REC_EVERY));
      else this.rec = { run: -1, p: [] };
      if (this.best) this.best.hint = -1;
    }
    restart() {
      const at = this.customStart;
      this.timer = NOTIME();
      this.noclip = false;
      this.cut();
      if (at) { this.use(at); this.timer = NOTIME(); }
      else {
        this.sim.place(this.map.spawn.pos);
        this.yaw = this.map.spawn.yaw; this.pitch = 0; this.rem = 0;
      }
    }
    cut() { this.take++; this.show = null; if (this.catcher) this.catcher.reset(); }

    // ---- clips
    recent() {                                  // the last 3 s of play without a load in them: [state, ticks], null = none
      const h = this.hist;
      let i = h.length;
      while (i > 0 && h.length - i < BEFORE && h[i - 1].in && h[i - 1].take === this.take) i--;
      return i < h.length ? [h[i].s, h.slice(i).map(q => [q.yaw, q.pitch, ...q.in])] : null;
    }
    clip() { const r = this.recent(); return r && clipOf(...r); }
    caught(bug) {
      const [s, ticks] = this.recent();
      bug.lead = ticks.length;                  // the tick of the clip it happens in, counted from 1
      bug.clip = clipOf(s, ticks);
      this.after = { bug, s, ticks, take: this.take };
      this.onevent("bug", bug);
    }
    more(tick) {                                // the second after it, or up to a load
      const a = this.after;
      if (a.take === this.take) a.ticks.push(tick);
      if (a.take !== this.take || a.ticks.length >= a.bug.lead + AFTER) { a.bug.clip = clipOf(a.s, a.ticks); this.after = null; this.onevent("clip", a.bug); }
    }
    watch(clip) {                               // play it; it stands still at its end; stopWatch() goes back to before it
      const back = this.show ? this.show.back : this.snap(), ticks = clipTicks(clip);
      this.goto(clip);
      this.show = { ticks, i: 0, back };
    }
    stopWatch() { if (this.show) { this.use(this.show.back); this.timer.practice = true; } }
    goto(clip) {                                // where the clip starts, to play on from there
      const q = clipTicks(clip)[0];
      this.use({ s: unb64(clip.s), yaw: q[0], pitch: q[1], rem: 0, timer: NOTIME() });
    }
    setStart() { this.customStart = this.snap(); this.onevent("start"); }
    clearStart() { this.customStart = null; }
    save() {
      this.locs.push({ snap: this.snap() });
      this.loc = this.locs.length - 1;
      this.onevent("save", this.loc);
    }
    load(i = this.loc) {
      if (!this.locs.length) return false;
      this.loc = Math.min(this.locs.length - 1, Math.max(0, i));
      this.use(this.locs[this.loc].snap);
      this.timer.practice = true;               // a time with a load in it is practice
      this.onevent("load", this.loc);
      return true;
    }
    setZone(which) {                            // a start / finish where the player stands (maps without a timer)
      const p = this.sim.pos;
      const z = [p[0] - 128, p[1] - 128, p[2] - 36, p[0] + 128, p[1] + 128, p[2] + 92];
      this.map.zones = { ...this.map.zones, [which]: z };
      this.timer = NOTIME();
      this.best = null;                         // timed between other places now
    }

    // ---- inputs
    input(e) { this.queue.push(e); }
    releaseAll() { this.held = {}; this.tapped = {}; this.queue.length = 0; }
    look(dx, dy) {
      this.yaw -= dx * this.set.sens * this.set.mYaw;
      this.yaw -= 360 * Math.floor((this.yaw + 180) / 360);
      this.pitch = Math.min(89, Math.max(-89, this.pitch + dy * this.set.sens * this.set.mPitch));
    }
    apply(e) {
      if (e.dx !== undefined) { if (!this.show) this.look(e.dx, e.dy); }
      else if (e.tap) { if (!this.show) this.tapped[e.tap] = true; }
      else {
        const ended = this.show && e.action !== "slow";      // the key that ends a clip does nothing else
        if (e.down && !this.held[e.action]) { this.tapped[e.action] = true; this.press(e.action); }
        this.held[e.action] = e.down && !ended;
        if (ended) this.tapped = {};
      }
    }
    press(a) {                                  // the keys that act once, at the tick they were pressed in
      if (this.show && a !== "slow") { this.stopWatch(); this.held = {}; this.tapped = {}; this.onevent("watched"); }
      else if (a === "save") this.save();
      else if (a === "load") this.load();
      else if (a === "prev") this.load(this.loc - 1);
      else if (a === "next") this.load(this.loc + 1);
      else if (a === "restart") { this.restart(); this.onevent("restart"); }
      else if (a === "setstart") this.setStart();
      else if (a === "slow") { this.slow = !this.slow; this.onevent("slow", this.slow); }
      else if (a === "noclip") this.toggleNoclip();
    }
    toggleNoclip() {
      if (this.noclip) {
        const p = this.sim.pos;
        if (this.sim.blocked(p[0], p[1], p[2], this.sim.ducked)) { this.onevent("solid"); return; }
      }
      this.noclip = !this.noclip;
      this.cut();
      this.timer.practice = true;
      this.onevent("noclip", this.noclip);
    }
    on(a) { return !!(this.held[a] || this.tapped[a]); }
    cmd() {                                     // this moment's keys as the game's move: [forward, side, buttons]
      if (this.show) { const q = this.show.ticks[this.show.i]; return q ? q.slice(2, 5) : [0, 0, 0]; }
      let b = this.on("duck") ? DUCK : 0;
      // hold to hop: +jump goes up in the air and down on the tick after landing, a perfect scroll (still CS's own jump)
      if (this.on("jump") && !(this.set.autohop && !this.sim.onground)) b |= JUMP;
      return [MOVE * (this.on("forward") - this.on("back")), MOVE * (this.on("right") - this.on("left")), b];
    }

    // ---- the clock
    get dt() { return this.slow ? FRAMETIME / this.set.slow : FRAMETIME; }
    pause() { this.simT = null; this.releaseAll(); }
    advance(now) {
      if (this.simT === null) this.simT = now;
      if (now - this.simT > MAX_BEHIND) this.simT = now - MAX_BEHIND;
      let n = 0;
      while (this.simT + this.dt <= now) {
        const end = this.simT + this.dt;
        while (this.queue.length && this.queue[0].t <= end) this.apply(this.queue.shift());
        this.tick();
        this.simT = end;
        n++;
      }
      return n;
    }
    tick() {
      if (this.show) {
        const S = this.show, q = S.ticks[S.i];
        if (!q) return;
        [this.yaw, this.pitch] = q;
        if (this.sim.step(...q) & 1) this.onevent("tele");
        S.i++;
        return;
      }
      if (this.on("rewind")) { this.back(2); this.tapped = {}; return; }
      if (this.held.load && this.locs.length) {        // the load key held: stand still there, go on release
        this.tapped = {};
        return;
      }
      const h = this.snap();
      h.take = this.take;
      this.hist.push(h);
      if (this.hist.length > REWIND_TICKS + 1000) this.hist.splice(0, 1000);
      this.rem += FRAMETIME;
      const ms = Math.floor(this.rem);
      this.rem -= ms;
      this.ticks++;
      if (this.noclip) this.fly(ms / 1000);
      else {
        const [f, s, b] = this.cmd();
        const was = this.catcher && { pos: this.sim.pos, onground: this.sim.onground, ducked: this.sim.ducked };
        h.in = [f, s, b, ms];
        const fl = this.sim.step(this.yaw, this.pitch, f, s, b, ms), bug = was && this.catcher.tick(fl, was);
        if (this.after) this.more([h.yaw, h.pitch, ...h.in]);
        if (bug) this.caught(bug);
        if (fl & 1) { this.yaw = this.sim.yaw; this.pitch = 0; this.onevent("tele"); }
        if (fl & 2) { this.onevent("kill"); this.tapped = {}; this.restart(); return; }
        this.clock(ms);
      }
      this.tapped = {};
    }
    back(n) {
      let q = null;
      while (n-- > 0 && this.hist.length) q = this.hist.pop();
      if (!q) return;
      this.use(q);
      this.timer.practice = true;
    }
    fly(dt) {
      const y = this.yaw * Math.PI / 180, p = this.pitch * Math.PI / 180;
      const f = this.on("forward") - this.on("back"), s = this.on("right") - this.on("left"), u = this.on("jump") - this.on("duck");
      const v = NOCLIP_SPEED * dt, o = this.sim.pos;
      this.sim.move([o[0] + v * (f * Math.cos(p) * Math.cos(y) + s * Math.sin(y)), o[1] + v * (f * Math.cos(p) * Math.sin(y) - s * Math.cos(y)),
        o[2] + v * (u - f * Math.sin(p))]);
    }
    // from leaving the start zone to touching the finish, on the game's whole ms (as the viewer times runs)
    clock(ms) {
      const z = this.map.zones || {}, T = this.timer, p = this.sim.pos, d = this.sim.ducked;
      if (z.start && touching(p, d, z.start)) { this.timer = { ...NOTIME(), on: true }; return; }
      if (!T.on) return;
      if (!T.n) { T.run = ++this.runs; this.rec = { run: T.run, p: [] }; if (this.best) this.best.hint = 0; }
      T.ms += ms;
      if (T.n++ % REC_EVERY === 0 && this.rec.run === T.run) this.rec.p.push(...p, this.yaw, this.pitch);
      if (z.end && touching(p, d, z.end)) {
        T.on = false; T.done = true;
        const was = this.best && this.best.ms, better = !T.practice && this.rec.run === T.run && (was === null || T.ms < was);
        if (better) this.best = new Ghost(T.ms, Float32Array.from(this.rec.p));
        this.onevent("finish", { ms: T.ms, practice: T.practice, was, better });
      }
    }
    // against the best run at this place on the way: ms behind (+) or ahead (-); null = not timed or nowhere near it
    get behind() {
      if (!this.best || !this.timer.on || !this.timer.n) return null;
      const t = this.best.passed(this.sim.pos);
      return t === null ? null : this.timer.ms - t;
    }
    get ghost() { return this.best && this.timer.on && this.timer.n ? this.best.at(this.timer.ms) : null; }

    // ---- what to draw now
    view(now) {
      const eye = this.sim.eye, a = this.sim.pos;
      let yaw = this.yaw, pitch = this.pitch;
      if (this.simT !== null) {                  // mouse moves that wait for the next tick already turn the view
        const s = [this.yaw, this.pitch];
        for (const e of this.queue) if (e.dx !== undefined && e.t <= now) this.look(e.dx, e.dy);
        yaw = this.yaw; pitch = this.pitch; [this.yaw, this.pitch] = s;
      }
      let pos = a;
      const k = this.simT === null ? 0 : Math.min(1, Math.max(0, (now - this.simT) / this.dt));
      const next = this.show && this.show.ticks[this.show.i];
      if (this.show && !next) return { pos: [a[0], a[1], a[2] + eye], yaw, pitch };
      if (next) { yaw = turn(yaw + turn(next[0] - yaw) * k); pitch += (next[1] - pitch) * k; }
      if (k > 0 && !this.noclip && !this.held.rewind && !(this.held.load && this.locs.length)) {
        const [f, s, b] = this.cmd(), q = this.sim.peek(...(next ? next.slice(0, 2) : [yaw, pitch]), f, s, b, next ? next[5] : Math.floor(this.rem + FRAMETIME));
        if (!(q.flags & 3)) pos = [a[0] + (q.x - a[0]) * k, a[1] + (q.y - a[1]) * k, a[2] + (q.z - a[2]) * k];
      }
      return { pos: [pos[0], pos[1], pos[2] + eye], yaw, pitch };
    }
    get speed() { const v = this.sim.vel; return Math.hypot(v[0], v[1]); }
  }

  // ---- savelocs as text (the browser's storage)
  const pack = q => ({ ...q, s: b64(q.s) }), unpack = q => ({ ...q, s: unb64(q.s) });

  const api = { Game, Ghost, FRAMETIME, touching, pack, unpack, clipTicks };
  if (typeof module !== "undefined" && module.exports) module.exports = api; else root.PlayGame = api;
})(typeof self !== "undefined" ? self : this);

// sim.js - the movement core (play_sim.js, built by sim/build.sh play) as a small object. Runs in the page and in node.
//
//   const sim = await PlaySim.create(createPlaySim, wasmBinary?)
//   sim.open(bspBytes, {maxvel, airaccel, gravity, bhopcap}, [clip .bsp bytes...], [{bsp: bytes, dest: [x, y, z], yaw}...])
//                    the last: teleports whose volume is a .bsp of its own. Throws with the core's reason
//   sim.step(yaw, pitch, forward, side, buttons, ms) -> flags (TELE, KILL, SWIM, STUCK), on the player's state
//   sim.peek(...same...) -> {flags, x, y, z}   the same tick on a copy
//   sim.contact() -> what the last step's (or peek's) air move ran into: {in, out: the velocity going in and coming out, hits:
//                    [{normal, fraction}...], stop: why it was set to zero, 0 = it wasn't} | null = no air move
//   sim.trace(from, to, hull) -> {pos, normal} | null   the first solid on the way for a standing (0) / ducked (1) player
//   sim.save() -> Uint8Array, sim.load(bytes)   everything the next tick depends on: a load continues exactly
(function (root) {
  "use strict";
  const TELE = 1, KILL = 2, SWIM = 4, STUCK = 8;
  // SurfState (sim/upstream/surfcore.h) in 32-bit words
  const W = { pos: 0, vel: 3, basevel: 6, yaw: 9, onground: 13, oldbuttons: 14, ducked: 15, induck: 21, ducktime: 22 };

  async function create(factory, wasmBinary) {
    const said = [];
    const opts = { print: s => said.push(s), printErr: s => said.push(s) };
    if (wasmBinary) opts.wasmBinary = wasmBinary;
    const M = await factory(opts);
    const words = M._play_words(), at = M._play_state() >> 2, pk = M._play_peeked() >> 2, ht = M._play_hit() >> 2, lg = M._play_log() >> 2;
    const F = new Float32Array(1), I = new Int32Array(F.buffer);
    const f32 = (base, i) => { I[0] = M.HEAP32[base + i]; return F[0]; };
    const put = (i, v) => { F[0] = v; M.HEAP32[at + i] = I[0]; };
    let clipFiles = [];

    function open(bsp, cfg = {}, clips = [], teles = []) {
      said.length = 0;
      for (const f of clipFiles) M.FS.unlink(f);
      clipFiles = clips.map((b, i) => { const f = `/clip${i}.bsp`; M.FS.writeFile(f, b); return f; });
      M.FS.writeFile("/map.bsp", bsp);
      let rc;
      try {
        rc = M.ccall("play_open", "number", ["string", "string", "number", "number", "number", "number"],
          ["/map.bsp", clipFiles.join(";"), cfg.maxvel || 8000, cfg.airaccel || 100, cfg.gravity ?? 800, cfg.bhopcap === false ? 0 : 1]);
      } catch (e) { throw new Error(said.join(" ") || e.message); }      // the core's exit(): a file it refuses
      M.FS.unlink("/map.bsp");
      if (rc) throw new Error(said.join(" ") || "the map did not load");
      for (const t of teles) {
        M.FS.writeFile("/tele.bsp", t.bsp);
        rc = M.ccall("play_teleport", "number", ["string", "number", "number", "number", "number"], ["/tele.bsp", ...t.dest, t.yaw]);
        M.FS.unlink("/tele.bsp");
        if (rc) throw new Error(said.join(" ") || "a teleport's model did not load");
      }
    }
    return {
      open, words,
      step: (yaw, pitch, f, s, b, ms) => M._play_step(yaw, pitch, f, s, b, ms),
      peek(yaw, pitch, f, s, b, ms) {
        const flags = M._play_peek(yaw, pitch, f, s, b, ms);
        return { flags, x: f32(pk, 0), y: f32(pk, 1), z: f32(pk, 2) };
      },
      contact() {                               // PmLog (sim/src/web/play_log.h)
        const v = i => [f32(lg, i), f32(lg, i + 1), f32(lg, i + 2)];
        if (!M.HEAP32[lg]) return null;
        return { stop: M.HEAP32[lg + 2], in: v(3), out: v(6), hits: Array.from({ length: M.HEAP32[lg + 1] }, (_, i) => ({ normal: v(9 + 4 * i), fraction: f32(lg, 12 + 4 * i) })) };
      },
      blocked: (x, y, z, ducked) => !!M._play_blocked(x, y, z, ducked ? 1 : 0),
      trace(a, b, hull = 0) {
        if (!M._play_trace(...a, ...b, hull)) return null;
        return { pos: [f32(ht, 0), f32(ht, 1), f32(ht, 2)], normal: [f32(ht, 3), f32(ht, 4), f32(ht, 5)] };
      },
      inTeleport: (p, ducked) => !!M._play_in_teleport(...p, ducked ? 1 : 0),      // one whose volume is its own .bsp
      save: () => new Uint8Array(M.HEAP32.buffer, at * 4, words * 4).slice(),
      load(b) {
        if (b.length !== words * 4) throw new Error("a position saved by another version");
        new Uint8Array(M.HEAP32.buffer, at * 4, words * 4).set(b);
      },
      place(pos, vel = [0, 0, 0]) {             // a fresh standing player there
        M.HEAP32.fill(0, at, at + words);
        for (let i = 0; i < 3; i++) { put(W.pos + i, pos[i]); put(W.vel + i, vel[i]); }
        M.HEAP32[at + W.onground] = -1;
      },
      move(pos) { for (let i = 0; i < 3; i++) { put(W.pos + i, pos[i]); put(W.vel + i, 0); } M.HEAP32[at + W.onground] = -1; },
      get pos() { return [f32(at, 0), f32(at, 1), f32(at, 2)]; },
      get vel() { return [f32(at, 3), f32(at, 4), f32(at, 5)]; },
      get yaw() { return f32(at, W.yaw); },
      get onground() { return M.HEAP32[at + W.onground] !== -1; },
      get ducked() { return M.HEAP32[at + W.ducked] !== 0; },
      // the eyes above the origin: 17 standing, 12 ducked; going down on the ground slides over 0.4 s (PM_Duck)
      get eye() {
        if (this.ducked) return 12;
        if (!M.HEAP32[at + W.induck]) return 17;
        const t = Math.min(1, Math.max(0, (1 - f32(at, W.ducktime) / 1000) / 0.4)), k = 3 * t * t - 2 * t * t * t;
        return (12 - 18) * k + 17 * (1 - k);
      },
    };
  }
  const api = { create, TELE, KILL, SWIM, STUCK };
  if (typeof module !== "undefined" && module.exports) module.exports = api; else root.PlaySim = api;
})(typeof self !== "undefined" ? self : this);

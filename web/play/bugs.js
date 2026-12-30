// bugs.js - catches rampbugs: speed lost while surfing that the ramp itself doesn't take. No DOM (tested in node).
//
//   const c = new Catcher(sim); after every sim.step: c.tick(flags, before = {pos, onground, ducked}) -> bug | null
//   bug: {kind, from, to: speed before and after, pos: the player's middle, at: the corner of the box that touched,
//         normal: of what was hit, ramp: of the ramp surfed, height (an "edge" only): how far it sticks out of the ramp, u}
//   kinds: "stop"  the ramp surfed (or its next, nearly level piece) stopped the player: the game's collision code gives up,
//                  on a ramp with nothing wrong to see
//          "edge"  something that sticks out of the ramp by at most 16 u: a seam between two brushes, a lip, a clip corner
//          "stuck" inside the ramp, held there
//   Not caught, as it is no bug: a wall, a ceiling, a bend of the ramp, a bad boarding.
(function (root) {
  "use strict";
  const STUCK = 8, SOLID = 1;                       // sim.js's flag; play_log.h's reason
  const RIDE = 3, GAP = 8;                          // touched the ramp in 3 ticks, the last at most 8 ticks (60 ms) ago = surfing it
  const LEVEL = 0.97;                               // two surfaces within 14 degrees: a ramp goes on. Turning by that takes 3 % of the speed
  const LOSS = 0.03, LEAST = 25, SLOW = 100;        // less isn't noticed; under 100 u/s nobody surfs
  const LIFTS = [0.5, 1, 2, 4, 8, 16], AHEAD = 64;  // 64 u on, a 14 degree bend has risen 16 u
  const AGAIN = 66;                                 // ticks (0.5 s): what follows a bug belongs to it

  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2], len = a => Math.hypot(a[0], a[1], a[2]);
  const steep = n => n[2] > 0.2 && n[2] < 0.7, add = (a, b, k) => a.map((x, i) => x + k * b[i]);
  const along = (v, n) => { const d = dot(v, n); return d < 0 ? add(v, n, -d) : v; };           // what a clean touch leaves

  class Catcher {
    constructor(sim) { this.sim = sim; this.reset(); }
    reset() { this.ramp = null; this.n = 0; this.gap = 0; this.rest = 0; }

    // how far must the player be off the ramp to pass it? null = more than 16 u: a wall, not an edge
    height(pos, ramp, way, hull) {
      const l = len(way), dir = way.map(x => x / l);
      for (const h of LIFTS) {
        const up = add(pos, ramp, h);
        if (this.sim.blocked(...up, hull) || this.sim.trace(pos, up, hull)) continue;
        if (!this.sim.trace(up, add(up, dir, AHEAD), hull)) return h;
      }
      return null;
    }

    tick(flags, before) {
      if (this.rest) this.rest--;
      if (flags & 3) { this.reset(); return null; }            // teleported, killed
      const c = this.sim.contact(), riding = this.n >= RIDE && this.gap <= GAP;
      if (flags & STUCK && !c) {
        if (!riding || this.rest) return null;
        this.rest = AGAIN;
        const v = this.speed || 0;
        return this.bug("stuck", v, 0, before, this.ramp, this.ramp);
      }
      if (!c || before.onground) { this.reset(); return null; }
      const first = c.hits.find(h => steep(h.normal)), ramp = riding ? this.ramp : first && first.normal;
      let found = null;
      if (ramp && !this.rest && (c.hits.length || c.stop)) {
        const way = along(c.in, ramp), v = len(way), w = len(c.out), odd = c.hits.filter(h => dot(h.normal, ramp) < LEVEL);
        if (v >= SLOW && v - w > Math.max(LEAST, LOSS * v)) {
          const last = odd.length ? odd[odd.length - 1].normal : ramp;
          if (c.stop === SOLID && !riding) found = null;
          else if (!odd.length) found = this.bug("stop", v, w, before, ramp, ramp);
          else if (riding) {
            const h = this.height(before.pos, ramp, way, before.ducked ? 1 : 0);
            if (h !== null) found = { ...this.bug("edge", v, w, before, last, ramp), height: h };
          }
        }
      }
      if (found) this.rest = AGAIN;
      this.speed = len(c.out);
      if (first) { this.ramp = first.normal; this.n++; this.gap = 0; }
      else if (++this.gap > GAP) this.n = 0;
      return found;
    }
    bug(kind, from, to, before, normal, ramp) {
      const pos = kind === "stuck" ? before.pos : this.sim.pos, box = [16, 16, before.ducked ? 18 : 36];
      return { kind, from: Math.round(from), to: Math.round(to), pos, at: pos.map((x, k) => x - Math.sign(Math.round(normal[k] * 1e4)) * box[k]), normal, ramp };
    }
  }

  // one entry a place: an edge is one all along its seam (the same surface hit from the same ramp), the others within 48 u.
  // [{...the one that cost most, times, list: indices}], the most frequent first; other builds of the map are kept apart
  function spots(bugs) {
    const out = [], away = (a, b) => len(add(a, b, -1));
    const same = (a, b) => a.kind === b.kind && a.build === b.build && (a.kind !== "edge" ? away(a.at, b.at) < 48
      : dot(a.normal, b.normal) > 0.999 && dot(a.ramp, b.ramp) > 0.999 && Math.abs(dot(a.normal, add(a.at, b.at, -1))) < 4 && away(a.at, b.at) < 1024);
    bugs.forEach((b, i) => {
      const s = out.find(s => same(s, b));
      if (!s) out.push({ ...b, times: 1, list: [i] });
      else { s.times++; s.list.push(i); if (b.from - b.to > s.from - s.to) Object.assign(s, b); }
    });
    return out.sort((a, b) => b.times - a.times || (b.from - b.to) - (a.from - a.to));
  }

  const api = { Catcher, spots };
  if (typeof module !== "undefined" && module.exports) module.exports = api; else root.PlayBugs = api;
})(typeof self !== "undefined" ? self : this);

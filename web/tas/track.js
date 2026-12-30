// track.js - sim records (hlsim frames.bin layout, 108 bytes a frame) -> a viewer track (core.js parseTrack's 12 float32
// fields), as pipeline/tas.py read() + track.py build() + contact.py flags() make one for a TAS run on the server: the
// position BEFORE each frame's move, speeds from the positions, ground / contact / ducked / key flags. No face normals
// (those need the map's triangles: the ramp strip is not drawn for an edited run).
//   recordsToTrack(bytes, {t0Frame, timeMs}) -> {buf: ArrayBuffer, n, t0: ms of the timer start on the run's clock,
//                                               cum: Int32Array of each frame's start (ms), i0: first frame kept}
(function (root) {
  'use strict';
  const REC = 108, NF = 12, TELEPORT_U = 400, GRAVITY = 800, CONTACT_RESID = 50, TIME_TO_DUCK_MS = 400;
  const KEEP_BEFORE_MS = 300, KEEP_AFTER_MS = 300;
  const GROUND = 1, CONTACT = 2, DUCKED = 512;
  const IN_JUMP = 2, IN_DUCK = 4, IN_FORWARD = 8, IN_BACK = 16, IN_MOVELEFT = 512, IN_MOVERIGHT = 1024;
  const KEYS = [[IN_MOVELEFT, 4], [IN_MOVERIGHT, 8], [IN_FORWARD, 16], [IN_BACK, 32], [IN_JUMP, 64], [IN_DUCK, 128]];

  function readFrames(bytes) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), n = Math.floor(bytes.byteLength / REC), fr = [];
    for (let i = 0; i < n; i++) {
      const o = i * REC, f = (k) => dv.getFloat32(o + 4 * k, true);
      fr.push({ msec: dv.getInt32(o + 4, true), buttons: dv.getInt32(o + 8, true), yaw: f(7), pitch: f(8),
        pos: [f(11), f(12), f(13)], onground: dv.getInt32(o + 17 * 4, true) });
    }
    return fr;
  }
  const dist = (a, b) => Math.sqrt((a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2);

  function flags(fr, pos) {
    const n = fr.length, res = new Float64Array(n), out = new Array(n);
    for (let i = 1; i < n - 1; i++) {
      const a = fr[i - 1].msec / 1000, b = fr[i].msec / 1000, p0 = pos[i - 1], p1 = pos[i], p2 = pos[i + 1];
      if (a <= 0 || b <= 0 || dist(p0, p1) > TELEPORT_U || dist(p1, p2) > TELEPORT_U) continue;
      res[i] = ((p2[2] - p1[2]) / b - (p1[2] - p0[2]) / a) / ((a + b) / 2) + GRAVITY;
    }
    let isDucked = false, inDuck = false, held = 0;
    for (let i = 0; i < n; i++) {
      const f = fr[i];
      let v = (f.onground ? GROUND : 0) | (res[i] > CONTACT_RESID ? CONTACT : 0) | (isDucked ? DUCKED : 0);
      for (const [b, bit] of KEYS) if (f.buttons & b) v |= bit;
      out[i] = v;
      if (f.buttons & IN_DUCK) {
        if (!isDucked && !inDuck) { inDuck = true; held = 0; }
        if (inDuck) { held += f.msec; if (held >= TIME_TO_DUCK_MS || !f.onground) { isDucked = true; inDuck = false; } }
      } else isDucked = inDuck = false;
    }
    return out;
  }

  function recordsToTrack(bytes, { t0Frame, timeMs, from = Infinity }) {      // from: a frame to keep the run from, however long before the timer
    const fr = readFrames(bytes), n = fr.length;
    if (n < 10) throw new Error('too few frames');
    const pos = fr.map((f) => f.pos.slice()), cum = new Int32Array(n + 1);
    for (let i = 0; i < n; i++) cum[i + 1] = cum[i] + fr[i].msec;
    for (let i = 2; i < n - 1; i++) {                  // track.py's repair of a frozen frame (the same rule)
      if (pos[i][0] === pos[i - 1][0] && pos[i][1] === pos[i - 1][1] && pos[i][2] === pos[i - 1][2] && dist(pos[i - 1], pos[i - 2]) > 0.5 &&
          dist(pos[i + 1], pos[i - 1]) > 1 && dist(pos[i + 1], pos[i - 1]) < TELEPORT_U) {
        const w = (cum[i] - cum[i - 1]) / Math.max(cum[i + 1] - cum[i - 1], 1);
        pos[i] = [0, 1, 2].map((k) => pos[i - 1][k] + w * (pos[i + 1][k] - pos[i - 1][k]));
      }
    }
    const jump = new Uint8Array(n);
    for (let i = 1; i < n; i++) jump[i] = dist(pos[i], pos[i - 1]) > TELEPORT_U ? 1 : 0;
    const vel = (i) => {
      let a = i - 1, b = i + 1;
      if (a < 0 || jump[i]) a = i;
      if (b >= n || jump[b]) b = i;
      if (a === b) return [0, 0];
      const dt = (cum[b] - cum[a]) / 1000;
      if (dt <= 0) return [0, 0];
      return [Math.hypot(pos[b][0] - pos[a][0], pos[b][1] - pos[a][1]) / dt, (pos[b][2] - pos[a][2]) / dt];
    };
    const t0 = cum[Math.min(t0Frame, n)];
    let i0 = 0;
    for (let i = 0; i < n; i++) if (cum[i] >= t0 - KEEP_BEFORE_MS) { i0 = Math.min(i, from); break; }
    let i1 = n - 1;
    for (let i = n - 1; i >= 0; i--) if (cum[i] <= t0 + timeMs + KEEP_AFTER_MS) { i1 = i; break; }
    const fl = flags(fr, pos), a = new Float32Array((i1 - i0 + 1) * NF);
    for (let i = i0, k = 0; i <= i1; i++, k += NF) {
      const [sp, vz] = vel(i);
      a[k] = cum[i] - t0; a[k + 1] = pos[i][0]; a[k + 2] = pos[i][1]; a[k + 3] = pos[i][2];
      a[k + 4] = fr[i].yaw; a[k + 5] = fr[i].pitch; a[k + 6] = sp; a[k + 7] = vz; a[k + 8] = fl[i];
    }
    return { buf: a.buffer, n: i1 - i0 + 1, t0, cum, i0 };
  }

  // the editor's timer: hlsim's ZONE frame z (the frame whose move enters the finish trigger) -> ms from the start
  // frame t0Frame (the game's clock: whole-ms frames up to and including frame z)
  function runTime(bytes, t0Frame, zone) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let ms = 0;
    for (let i = t0Frame; i <= zone; i++) ms += dv.getInt32(i * REC + 4, true);
    return ms;
  }

  // the timer start frame by the map's start zone: the frame after the last one touching it (the player box of
  // pipeline/align.py, pre-move origin, short when ducking) before the finish frame `zone`, + `shift` (tas_pack's
  // timer_shift: the banked best keeps surf-tas's start frame); null when the run never touches it
  function startFrame(bytes, box, zone, shift) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), n = Math.floor(bytes.byteLength / REC);
    let last = null;
    for (let i = 0; i < Math.min(n, zone === null ? n : zone + 1); i++) {
      const o = i * REC, x = dv.getFloat32(o + 44, true), y = dv.getFloat32(o + 48, true), z = dv.getFloat32(o + 52, true);
      const hz = dv.getInt32(o + 8, true) & IN_DUCK ? 18 : 36;
      if (box[0] - 16 <= x && x <= box[3] + 16 && box[1] - 16 <= y && y <= box[4] + 16 && box[2] - hz <= z && z <= box[5] + hz) last = i;
    }
    return last === null ? null : last + 1 + (shift || 0);
  }

  const api = { recordsToTrack, runTime, startFrame, readFrames, REC };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.TasTrack = api;
})(typeof self !== 'undefined' ? self : this);

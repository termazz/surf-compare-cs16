// A GoldSrc .dem of a simulated run, to watch in plain Counter-Strike 1.6 with `playdemo` (no Bunnymod XT).
//
// Surf Gateway's demos are written by the server, not recorded by a client: the playback segment is one group of
// frames per game frame (9 = a constant client buffer, 4 = ClientData: origin, view angles, weapon bits, fov,
// 1 = network message: DemoInfo + svc_time + a constant packet-entities message), and the view comes from the
// DemoInfo and ClientData alone. So a demo of the same map is a template: its LOADING segment (the server info,
// precache lists, the map) is kept as it is, and the playback segment is rebuilt with one group per sim record,
// its position, angles, velocity, buttons and frame time from the record. data/<map>/demohead.dem is such a
// template cut to one frame group (pipeline/demo_head.py).
//
// Layout (demo protocol 5): 544-byte header (directory offset at 540) -> segments -> directory (i32 count, then
// 92-byte entries: i32 number, char[64] title, i32 flags, i32 cdtrack, f32 time, i32 frames, i32 offset, i32 length).
// A frame: u8 type, f32 time, i32 frame, then its body. Type 1's body: DemoInfo (f32 timestamp, ref_params 232,
// usercmd 52, movevars 132, view origin 12, i32 viewmodel), 28 bytes of sequence numbers, i32 length + message.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.TasDemo = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";
  const REC = 108;
  const HEAD = 544, DIRENT = 92;
  const DI = 436, SEQ = 28;
  // ref_params offsets (in the DemoInfo, after its 4-byte timestamp)
  const RP = { vieworg: 0, viewangles: 12, forward: 24, right: 36, up: 48, frametime: 60, time: 64, onground: 80,
    simvel: 88, simorg: 100, viewheight: 112, clviewangles: 128 };
  const UC = 4 + 232;                                     // usercmd: i16 lerp, u8 msec, pad, f32[3] angles, f32 fwd/side/up, u8 light, pad, u16 buttons
  const VIEW = 4 + 232 + 52 + 132;                        // the view origin
  const VIEWZ = 17, DUCKZ = 12, IN_DUCK = 4;

  class DemoError extends Error {}

  function frameLen(dv, p) {                              // a frame's whole length (header + body), or -1 at the end
    const t = dv.getUint8(p);
    let q = p + 9;
    switch (t) {
      case 0: case 1: q += DI + SEQ; q += 4 + dv.getInt32(q, true); break;
      case 2: break;
      case 3: q += 64; break;
      case 4: q += 32; break;
      case 5: return -1;
      case 6: q += 84; break;
      case 7: q += 8; break;
      case 8: q += 8 + dv.getInt32(q + 4, true) + 16; break;
      case 9: q += 4 + dv.getInt32(q, true); break;
      default: throw new DemoError(`unknown demo frame type ${t} at ${p}`);
    }
    if (q > dv.byteLength || q <= p) throw new DemoError("truncated demo");
    return q - p;
  }

  // -> {head (the 544-byte header), loading (the LOADING segment's bytes), group {9, 4, 1: a frame's bytes},
  //     start (the frames before the first group, e.g. type 2), end (the closing type-5 frame), dir (raw entries)}
  function parse(bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    if (u8.length < HEAD + 4 || String.fromCharCode(...u8.subarray(0, 6)) !== "HLDEMO") throw new DemoError("not an HLDEMO file");
    const diroff = dv.getInt32(540, true);
    if (diroff < HEAD || diroff + 4 > u8.length) throw new DemoError("bad directory offset");
    const n = dv.getInt32(diroff, true);
    if (n !== 2 || diroff + 4 + n * DIRENT > u8.length) throw new DemoError(`expected 2 segments (LOADING, Playback), found ${n}`);
    const ent = (i) => { const o = diroff + 4 + i * DIRENT; return { o, offset: dv.getInt32(o + 84, true), length: dv.getInt32(o + 88, true) }; };
    const L = ent(0), P = ent(1);
    if (L.offset < HEAD || L.offset + L.length > u8.length || P.offset < HEAD || P.offset + P.length > u8.length) throw new DemoError("bad segment");
    const group = {}, start = [];
    let p = P.offset, end = null;
    while (p < P.offset + P.length) {
      const len = frameLen(dv, p), t = u8[p];
      if (len < 0) { end = u8.slice(p, p + 9); break; }
      const f = u8.slice(p, p + len);
      if (t === 9 || t === 4 || t === 1) { if (!group[t]) group[t] = f; if (t === 1) break; }
      else if (!group[9] && !group[4]) start.push(f);
      else throw new DemoError(`frame type ${t} inside a frame group: not a server-written (Surf Gateway) demo`);
      p += len;
    }
    if (!group[1] || !group[4]) throw new DemoError("no ClientData + network frame group: not a server-written (Surf Gateway) demo");
    if (!end) { end = new Uint8Array(9); end[0] = 5; }
    const mapname = new TextDecoder("latin1").decode(u8.subarray(16, 276)).split("\0")[0];
    return { mapname, head: u8.slice(0, HEAD), loading: u8.slice(L.offset, L.offset + L.length), loadingDir: u8.slice(L.o, L.o + DIRENT),
      playDir: u8.slice(P.o, P.o + DIRENT), group, start, end };
  }

  function vectors(pitch, yaw, roll) {                    // GoldSrc AngleVectors
    const r = Math.PI / 180, sp = Math.sin(pitch * r), cp = Math.cos(pitch * r), sy = Math.sin(yaw * r), cy = Math.cos(yaw * r),
      sr = Math.sin(roll * r), cr = Math.cos(roll * r);
    return [[cp * cy, cp * sy, -sp], [-sr * sp * cy + cr * sy, -sr * sp * sy - cr * cy, -sr * cp], [cr * sp * cy + sr * sy, cr * sp * sy - sr * cy, cr * cp]];
  }

  // template: a server-written demo of the map (bytes); records: the sim's 108-byte records; o.from/o.to: the records
  // to write (default all). -> Uint8Array, a .dem file.
  function write(template, records, o = {}) {
    const T = parse(template);
    const rv = new DataView(records.buffer, records.byteOffset, records.byteLength);
    const n = Math.floor(records.byteLength / REC), from = o.from || 0, to = Math.min(o.to === undefined ? n : o.to, n);
    if (to - from < 1) throw new DemoError("no records to write");
    const g9 = T.group[9], g4 = T.group[4], g1 = T.group[1];
    const per = (g9 ? g9.length : 0) + g4.length + g1.length;
    const startLen = T.start.reduce((s, f) => s + f.length, 0);
    const playLen = startLen + (to - from) * per + 9;
    const out = new Uint8Array(HEAD + T.loading.length + playLen + 4 + 2 * DIRENT);
    const dv = new DataView(out.buffer);
    out.set(T.head, 0);
    out.set(T.loading, HEAD);
    let p = HEAD + T.loading.length;
    const playOff = p;
    const g1v = new DataView(g1.buffer, g1.byteOffset, g1.byteLength);
    const seq0 = g1v.getInt32(9 + DI, true);
    const msgAt = 9 + DI + SEQ + 4, hasTime = g1.length > msgAt + 5 && g1[msgAt] === 7;   // svc_time first
    let time = 0, frame = 0, frames = 0;
    for (const f of T.start) { out.set(f, p); dv.setFloat32(p + 1, 0, true); p += f.length; frames++; }
    for (let i = from; i < to; i++) {
      const b = i * REC, ms = rv.getInt32(b + 4, true), buttons = rv.getInt32(b + 8, true);
      const ang = [rv.getFloat32(b + 32, true), rv.getFloat32(b + 28, true), rv.getFloat32(b + 36, true)];   // records: yaw, pitch, roll
      const pos = [rv.getFloat32(b + 72, true), rv.getFloat32(b + 76, true), rv.getFloat32(b + 80, true)];
      const vel = [rv.getFloat32(b + 84, true), rv.getFloat32(b + 88, true), rv.getFloat32(b + 92, true)];
      const og = rv.getInt32(b + 96, true);
      const fsu = [rv.getFloat32(b + 16, true), rv.getFloat32(b + 20, true), rv.getFloat32(b + 24, true)];
      time += ms / 1000;
      const vz = buttons & IN_DUCK ? DUCKZ : VIEWZ, eye = [pos[0], pos[1], pos[2] + vz];
      const hdr = (at) => { dv.setFloat32(at + 1, time, true); dv.setInt32(at + 5, frame, true); };
      if (g9) { out.set(g9, p); hdr(p); p += g9.length; frames++; }
      out.set(g4, p); hdr(p);
      for (let k = 0; k < 3; k++) { dv.setFloat32(p + 9 + 4 * k, pos[k], true); dv.setFloat32(p + 21 + 4 * k, ang[k], true); }
      p += g4.length; frames++;
      out.set(g1, p); hdr(p);
      const d = p + 9, rp = d + 4;
      dv.setFloat32(d, time, true);
      const [fw, rt, up] = vectors(ang[0], ang[1], ang[2]);
      for (let k = 0; k < 3; k++) {
        dv.setFloat32(rp + RP.vieworg + 4 * k, eye[k], true);
        dv.setFloat32(rp + RP.viewangles + 4 * k, ang[k], true);
        dv.setFloat32(rp + RP.forward + 4 * k, fw[k], true);
        dv.setFloat32(rp + RP.right + 4 * k, rt[k], true);
        dv.setFloat32(rp + RP.up + 4 * k, up[k], true);
        dv.setFloat32(rp + RP.simvel + 4 * k, vel[k], true);
        dv.setFloat32(rp + RP.simorg + 4 * k, pos[k], true);
        dv.setFloat32(rp + RP.viewheight + 4 * k, k === 2 ? vz : 0, true);
        dv.setFloat32(rp + RP.clviewangles + 4 * k, ang[k], true);
        dv.setFloat32(d + UC + 4 + 4 * k, ang[k], true);
        dv.setFloat32(d + UC + 16 + 4 * k, fsu[k], true);
        dv.setFloat32(d + VIEW + 4 * k, eye[k], true);
      }
      dv.setFloat32(rp + RP.frametime, ms / 1000, true);
      dv.setFloat32(rp + RP.time, time, true);
      dv.setInt32(rp + RP.onground, og ? 1 : 0, true);
      dv.setUint8(d + UC + 2, ms);
      dv.setUint16(d + UC + 30, buttons & 0xffff, true);
      for (let k = 0; k < 7; k++) if (g1v.getInt32(9 + DI + 4 * k, true) === seq0) dv.setInt32(d + DI + 4 * k, seq0 + frame, true);
      if (hasTime) dv.setFloat32(p + msgAt + 1, time, true);
      p += g1.length; frames++;
      frame++;
    }
    out.set(T.end, p); dv.setFloat32(p + 1, time, true); dv.setInt32(p + 5, frame, true); p += 9; frames++;
    const diroff = p;
    dv.setInt32(540, diroff, true);
    dv.setInt32(p, 2, true); p += 4;
    out.set(T.loadingDir, p); p += DIRENT;
    out.set(T.playDir, p);
    dv.setFloat32(p + 76, time, true); dv.setInt32(p + 80, frames, true); dv.setInt32(p + 84, playOff, true); dv.setInt32(p + 88, playLen, true);
    dv.setInt32(p - DIRENT + 84, HEAD, true);
    return out;
  }

  return { write, parse, DemoError };
});

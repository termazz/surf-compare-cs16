// studio.js - the studio models (.mdl) a map places, as triangles with their textures: ramps and rock on many maps
// (alpine, boreas). A port of pipeline/studio.py (same bounds checks: a broken model is an error, never a hang).
//
//   Studio.placed(entities) -> [{model, origin, angles, mode, alpha}]
//   Studio.load(ArrayBuffer, companion?) -> [{tex: {w, h, rgba, masked, additive}, pos, uv}]   model space
//   Studio.place(part, origin, angles) -> the part's triangles in the map, with their shade
(function (root) {
  "use strict";
  const Bsp = typeof module !== "undefined" && module.exports ? require("./bsp.js") : root.Bsp;
  const MAX_TRIS = 400000;

  function placed(ents) {
    const out = [];
    for (const e of ents) {
      const m = (e.model || "").replace(/\\/g, "/");
      if (!/^models\/[\w\-./]+\.mdl$/i.test(m) || m.includes("..") || /^(monster|info_player|weapon|armoury|hostage)/.test(e.classname || "")) continue;
      const mode = parseInt(e.rendermode || "0", 10) || 0, amt = parseFloat(e.renderamt || "0") || 0;
      const alpha = mode === 0 || mode === 4 ? 1 : Math.min(255, amt) / 255;
      if (alpha > 0) out.push({ model: m, origin: Bsp.vec(e.origin), angles: Bsp.vec(e.angles), mode, alpha });
    }
    return out;
  }

  const mul = (a, b) => a.map(r => [0, 1, 2, 3].map(j => r[0] * b[0][j] + r[1] * b[1][j] + r[2] * b[2][j] + (j === 3 ? r[3] : 0)));
  const app = (m, x, y, z) => m.map(r => r[0] * x + r[1] * y + r[2] * z + r[3]);
  function bone(v) {                                   // position + angles (radians) -> 3x4
    const [sr, cr, sp, cp, sy, cy] = [v[3], v[4], v[5]].flatMap(a => [Math.sin(a / 2), Math.cos(a / 2)]);
    const x = sr * cp * cy - cr * sp * sy, y = cr * sp * cy + sr * cp * sy, z = cr * cp * sy - sr * sp * cy, w = cr * cp * cy + sr * sp * sy;
    return [[1 - 2 * y * y - 2 * z * z, 2 * x * y - 2 * w * z, 2 * x * z + 2 * w * y, v[0]],
      [2 * x * y + 2 * w * z, 1 - 2 * x * x - 2 * z * z, 2 * y * z - 2 * w * x, v[1]],
      [2 * x * z - 2 * w * y, 2 * y * z + 2 * w * x, 1 - 2 * x * x - 2 * y * y, v[2]]];
  }

  function skins(buf) {
    const dv = new DataView(buf), u8 = new Uint8Array(buf), i32 = o => dv.getInt32(o, true);
    const n = i32(180), at = i32(184), nref = i32(192), nfam = i32(196), si = i32(200), texs = [];
    if (n <= 0 || n > 256 || nref < 0 || nref > 256) return null;            // they are in <name>T.mdl
    for (let i = 0; i < n; i++) {
      const o = at + 80 * i, flags = i32(o + 64), w = i32(o + 68), h = i32(o + 72), p = i32(o + 76), k = w * h;
      if (w <= 0 || h <= 0 || w > 4096 || h > 4096 || p < 0 || p + k + 768 > u8.length) throw new Error("a broken model texture");
      const masked = !!(flags & 0x40), rgba = new Uint8Array(4 * k);
      for (let j = 0; j < k; j++) {
        const c = u8[p + j], q = p + k + 3 * c;
        if (masked && c === 255) continue;
        for (let b = 0; b < 3; b++) rgba[4 * j + b] = Bsp.TEX_LUT[u8[q + b]];
        rgba[4 * j + 3] = 255;
      }
      texs.push({ w, h, rgba, masked, additive: !!(flags & 0x20) });
    }
    return r => texs[nfam > 0 && r < nref ? dv.getInt16(si + 2 * r, true) : r];
  }

  function load(buf, companion) {
    const dv = new DataView(buf), i32 = o => dv.getInt32(o, true), f32 = o => dv.getFloat32(o, true), i16 = o => dv.getInt16(o, true);
    if (buf.byteLength < 244 || i32(0) !== 0x54534449 || i32(4) !== 10) throw new Error("not a studio model");
    const nb = i32(140), bi = i32(144), nseq = i32(164), sqi = i32(168), nbp = i32(204), bpi = i32(208);
    if (nb <= 0 || nb > 128 || nbp < 0 || nbp > 32) throw new Error("a broken model");
    const skin = skins(buf) || (companion && skins(companion)) || (() => undefined);
    const vals = [], mats = [];
    const anim = nseq > 0 && i32(sqi + 156) === 0 ? i32(sqi + 124) : 0;
    for (let b = 0; b < nb; b++) {
      const o = bi + 112 * b, v = [0, 1, 2, 3, 4, 5].map(j => f32(o + 64 + 4 * j)), parent = i32(o + 32);
      if (parent >= b) throw new Error("a broken model (bones)");
      if (anim) for (let j = 0; j < 6; j++) { const a = dv.getUint16(anim + 12 * b + 2 * j, true); if (a) v[j] += i16(anim + 12 * b + a + 2) * f32(o + 88 + 4 * j); }
      vals.push(v);
      mats.push(parent >= 0 ? mul(mats[parent], bone(v)) : bone(v));
    }
    const parts = new Map();
    let tris = 0;
    for (let bp = 0; bp < nbp; bp++) {
      const o = bpi + 76 * bp;
      if (i32(o + 64) < 1) continue;
      const mi = i32(o + 72), nmesh = i32(mi + 72), me = i32(mi + 76), nv = i32(mi + 80), vb = i32(mi + 84), vi = i32(mi + 88);
      if (nv < 0 || nv > 65536 || nmesh < 0 || nmesh > 4096) throw new Error("a broken model (sizes)");
      const verts = [];
      for (let i = 0; i < nv; i++) {
        const M = mats[dv.getUint8(vb + i)];
        if (!M) throw new Error("a broken model (vertex)");
        verts.push(app(M, f32(vi + 12 * i), f32(vi + 12 * i + 4), f32(vi + 12 * i + 8)));
      }
      for (let m = 0; m < nmesh; m++) {
        const ref = i32(me + 20 * m + 8), tex = skin(ref);
        if (!parts.has(tex)) parts.set(tex, { tex, pos: [], uv: [] });
        const P = parts.get(tex), w = tex ? tex.w : 1, h = tex ? tex.h : 1;
        let p = i32(me + 20 * m + 4);
        for (;;) {
          let n = i16(p); p += 2;
          if (!n) break;
          const fan = n < 0; n = Math.abs(n);
          const at = k => p + 8 * k;
          for (let k = 2; k < n; k++) {
            // GoldSrc's strips run clockwise seen from the front: turned round for the page
            const t = fan ? [0, k, k - 1] : k % 2 ? [k - 1, k, k - 2] : [k - 2, k, k - 1];
            for (const i of t) {
              const v = verts[i16(at(i))];
              if (!v) throw new Error("a broken model (triangle)");
              P.pos.push(...v); P.uv.push(i16(at(i) + 4) / w, i16(at(i) + 6) / h);
            }
            if (++tris > MAX_TRIS) throw new Error("a model with too many triangles");
          }
          p += 8 * n;
        }
      }
    }
    return [...parts.values()].filter(p => p.pos.length).map(p => ({ tex: p.tex, pos: new Float32Array(p.pos), uv: new Float32Array(p.uv) }));
  }

  function place(part, origin, ang) {                  // R_StudioSetUpTransform: the pitch is negated
    const [p, y, r] = [-ang[0], ang[1], ang[2]].map(a => a * Math.PI / 180);
    const sp = Math.sin(p), cp = Math.cos(p), sy = Math.sin(y), cy = Math.cos(y), sr = Math.sin(r), cr = Math.cos(r);
    const M = [[cp * cy, sr * sp * cy - cr * sy, cr * sp * cy + sr * sy, origin[0]],
      [cp * sy, sr * sp * sy + cr * cy, cr * sp * sy - sr * cy, origin[1]], [-sp, sr * cp, cr * cp, origin[2]]];
    const n = part.pos.length, pos = new Float32Array(n), shade = new Float32Array(n / 3);
    for (let i = 0; i < n; i += 3) pos.set(app(M, part.pos[i], part.pos[i + 1], part.pos[i + 2]), i);
    for (let i = 0; i < n; i += 9) {                   // no lightmap on a model: a soft light from above
      const a = pos.subarray(i, i + 9), u = [a[3] - a[0], a[4] - a[1], a[5] - a[2]], v = [a[6] - a[0], a[7] - a[1], a[8] - a[2]];
      const N = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]], l = Math.hypot(...N) || 1;
      shade.fill(0.78 + 0.16 * N[2] / l + 0.06 * N[0] / l, i / 3, i / 3 + 3);
    }
    return { tex: part.tex, pos, uv: part.uv, shade };
  }

  const api = { placed, load, place };
  if (typeof module !== "undefined" && module.exports) module.exports = api; else root.Studio = api;
})(typeof self !== "undefined" ? self : this);

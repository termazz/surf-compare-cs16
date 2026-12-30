// bsp.js - a GoldSrc map file (BSP v30) read in the browser: what is drawn, how it is lit, and what the page needs from
// its entities (spawn, timer zones, sky, the files it refers to). No DOM, no three.js (tested in node).
//
//   Bsp.parse(ArrayBuffer) -> {entities, textures, batches, light: {w, h, data}, info}
//     textures  [{name, w, h, rgba | null (not in the file: in a .wad), masked}]
//     batches   [{tex, mode, alpha, kind, pos: Float32Array, uv: Float32Array, luv: Float32Array}] - triangles, counter-
//               clockwise from the front; kind "solid" | "sky" | "water" | "trigger"
//     light     one RGBA picture holding every face's lightmap (luv points into it)
//   Bsp.readWad(ArrayBuffer) -> {name: texture}
(function (root) {
  "use strict";
  const L = { ENT: 0, PLANES: 1, TEX: 2, VERTS: 3, TEXINFO: 6, FACES: 7, LIGHT: 8, EDGES: 12, SURFEDGES: 13, MODELS: 14 };
  const HIDDEN = /^(aaatrigger|clip|clipbevel|clipbevelbrush|cliphull\d|null|origin|bevel|bevelbrush|bevelhint|hint|skip|noclip|solidhint|nodraw|boundingbox|splitface)$/;
  // brush entities the game never draws
  const UNSEEN = /^(trigger_|func_buyzone$|func_bomb_target$|func_hostage_rescue$|func_escapezone$|func_vip_safetyzone$|func_ladder$|func_friction$|func_monsterclip$|func_traincontrols$|func_mortar_field$)/;
  const ATLAS_W = 1024, ATLAS_MAX = 8192;

  // the engine's light and texture tables (GoldSrc BuildGammaTable at gamma 2.5, lightgamma 2.5, texgamma 2, brightness 1)
  const LIGHT_LUT = new Uint8Array(256), TEX_LUT = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    const g3 = 0.05, f = Math.pow(Math.min(1, i * 264 / 256 / 255), 2.5);
    const l = f <= g3 ? f / g3 * 0.125 : 0.125 + (f - g3) / (1 - g3) * 0.875;
    LIGHT_LUT[i] = Math.round(255 * Math.min(1, Math.pow(l, 1 / 2.5)));
    TEX_LUT[i] = Math.round(255 * Math.pow(i / 255, 2 / 2.5));
  }

  const cstr = (u8, o, n) => { let s = ""; for (let i = 0; i < n && u8[o + i]; i++) s += String.fromCharCode(u8[o + i]); return s; };

  function entities(text) {
    const out = [];
    for (const m of text.matchAll(/\{([^}]*)\}/g)) {
      const e = {};
      for (const kv of m[1].matchAll(/"([^"]*)"\s+"([^"]*)"/g)) if (!(kv[1] in e)) e[kv[1]] = kv[2];
      out.push(e);
    }
    return out;
  }
  const vec = (s, d = [0, 0, 0]) => { const v = String(s || "").trim().split(/\s+/).map(Number); return v.length >= 3 && v.slice(0, 3).every(Number.isFinite) ? v.slice(0, 3) : d; };

  // a miptex at o: its largest picture with the palette after the four sizes -> {name, w, h, rgba | null}
  function miptex(buf, o) {
    const dv = new DataView(buf), u8 = new Uint8Array(buf);
    const name = cstr(u8, o, 16), w = dv.getUint32(o + 16, true), h = dv.getUint32(o + 20, true), at = dv.getUint32(o + 24, true);
    const masked = name[0] === "{", t = { name, w, h, masked, rgba: null };
    if (!at || !w || !h || w > 4096 || h > 4096) return t;
    const px = o + at, n = w * h, pal = o + dv.getUint32(o + 36, true) + (w >> 3) * (h >> 3) + 2;
    if (pal + 768 > u8.length || px + n > u8.length) return t;
    const rgba = new Uint8Array(n * 4);
    for (let i = 0; i < n; i++) {
      const c = u8[px + i], q = pal + 3 * c;
      if (masked && c === 255) continue;               // see-through (left black, alpha 0)
      rgba[4 * i] = TEX_LUT[u8[q]]; rgba[4 * i + 1] = TEX_LUT[u8[q + 1]]; rgba[4 * i + 2] = TEX_LUT[u8[q + 2]]; rgba[4 * i + 3] = 255;
    }
    t.rgba = rgba;
    return t;
  }

  function readWad(buf) {
    const dv = new DataView(buf), u8 = new Uint8Array(buf), out = {};
    if (cstr(u8, 0, 4) !== "WAD3") throw new Error("not a WAD3 file");
    const n = dv.getInt32(4, true), dir = dv.getInt32(8, true);
    for (let i = 0; i < n && dir + 32 * i + 32 <= u8.length; i++) {
      const o = dir + 32 * i;
      if (u8[o + 12] !== 0x43 || u8[o + 13]) continue;             // a miptex, not compressed
      const t = miptex(buf, dv.getInt32(o, true));
      if (t.rgba) out[t.name.toLowerCase()] = t;
    }
    return out;
  }

  // shelves: faces by height, left to right -> each gets x, y; returns the picture's height
  function shelve(rects) {
    let x = 0, y = 0, row = 0;
    for (const r of [...rects].sort((a, b) => b.h - a.h || b.w - a.w)) {
      if (x + r.w > ATLAS_W) { x = 0; y += row; row = 0; }
      r.x = x; r.y = y; x += r.w; row = Math.max(row, r.h);
    }
    return y + row;
  }

  function brushModels(ents, nmodels) {               // brush model -> how its entity draws it
    const out = new Map([[0, { mode: 0, alpha: 1, kind: "solid", org: [0, 0, 0], cls: "worldspawn" }]]);
    for (const e of ents) {
      const m = /^\*(\d+)$/.exec(e.model || "");
      if (!m || +m[1] >= nmodels || out.has(+m[1])) continue;
      const mode = parseInt(e.rendermode || "0", 10) || 0, amt = parseFloat(e.renderamt || "0") || 0, cls = e.classname || "";
      const off = UNSEEN.test(cls) || (cls === "func_wall_toggle" && (parseInt(e.spawnflags || "0", 10) & 1));
      const alpha = mode === 0 || mode === 4 ? 1 : Math.min(255, amt) / 255;
      const kind = off ? "trigger" : alpha === 0 ? "none" : "solid";
      out.set(+m[1], { mode, alpha, kind, org: vec(e.origin), cls });
    }
    return out;
  }

  function parse(buf) {
    const dv = new DataView(buf), u8 = new Uint8Array(buf);
    if (buf.byteLength < 124 || dv.getInt32(0, true) !== 30) throw new Error("not a GoldSrc map (BSP version 30)");
    const lump = i => { const o = dv.getInt32(4 + 8 * i, true), n = dv.getInt32(8 + 8 * i, true);
      if (o < 0 || n < 0 || o + n > buf.byteLength) throw new Error("the map file is cut short"); return [o, n]; };
    const [eo, en] = lump(L.ENT);
    const ents = entities(new TextDecoder("latin1").decode(u8.subarray(eo, eo + en)));

    const [to, tn] = lump(L.TEX), textures = [];
    for (let i = 0, n = tn ? dv.getInt32(to, true) : 0; i < n; i++) {
      const o = dv.getInt32(to + 4 + 4 * i, true);
      textures.push(o < 0 || o + 40 > tn ? { name: "", w: 64, h: 64, masked: false, rgba: null } : miptex(buf, to + o));
    }
    const [vo] = lump(L.VERTS), [edo] = lump(L.EDGES), [so] = lump(L.SURFEDGES), [po] = lump(L.PLANES), [io] = lump(L.TEXINFO);
    const [fo, fn] = lump(L.FACES), [lo, ln] = lump(L.LIGHT), [mo, mn] = lump(L.MODELS);
    const nmodels = Math.floor(mn / 64), nfaces = Math.floor(fn / 20), f32 = Math.fround;
    const draw = brushModels(ents, nmodels), faces = [], models = [];

    for (let m = 0; m < nmodels; m++) {
      const q = mo + 64 * m, g = i => dv.getFloat32(q + 4 * i, true);
      const how = draw.get(m) || { mode: 0, alpha: 1, kind: "none", org: [0, 0, 0], cls: "" };
      models.push({ box: [g(0), g(1), g(2), g(3), g(4), g(5)], cls: how.cls });
      if (how.kind === "none") continue;
      const first = dv.getInt32(q + 56, true), count = dv.getInt32(q + 60, true);
      for (let f = first; f < Math.min(first + count, nfaces); f++) {
        const o = fo + 20 * f, ti = io + 40 * dv.getUint16(o + 10, true), ne = dv.getUint16(o + 8, true), fe = dv.getInt32(o + 4, true);
        const tex = dv.getInt32(ti + 32, true), T = textures[tex] || textures[0], name = (T ? T.name : "").toLowerCase();
        const sky = name.startsWith("sky");
        if (how.kind !== "trigger" && HIDDEN.test(name)) continue;
        if (how.kind === "trigger" && sky) continue;
        const poly = [], st = [];
        const S = i => dv.getFloat32(ti + 4 * i, true);
        let s0 = Infinity, s1 = -Infinity, t0 = Infinity, t1 = -Infinity;
        for (let k = 0; k < ne; k++) {
          const e = dv.getInt32(so + 4 * (fe + k), true), v = dv.getUint16(edo + 4 * Math.abs(e) + (e >= 0 ? 0 : 2), true);
          const p = [0, 1, 2].map(i => dv.getFloat32(vo + 12 * v + 4 * i, true));
          const s = f32(p[0] * S(0) + p[1] * S(1) + p[2] * S(2) + S(3)), t = f32(p[0] * S(4) + p[1] * S(5) + p[2] * S(6) + S(7));
          poly.push(p); st.push([s, t]);
          s0 = Math.min(s0, s); s1 = Math.max(s1, s); t0 = Math.min(t0, t); t1 = Math.max(t1, t);
        }
        const pl = po + 20 * dv.getUint16(o, true), side = dv.getUint16(o + 2, true) ? -1 : 1;
        const n = [0, 1, 2].map(i => side * dv.getFloat32(pl + 4 * i, true));
        const ls = Math.floor(s0 / 16), lt = Math.floor(t0 / 16);
        const w = Math.ceil(s1 / 16) - ls + 1, h = Math.ceil(t1 / 16) - lt + 1;
        let styles = 0;
        while (styles < 4 && u8[o + 12 + styles] !== 255) styles++;
        const ofs = dv.getInt32(o + 16, true), special = dv.getInt32(ti + 36, true) & 1;
        const kind = how.kind === "trigger" ? "trigger" : sky ? "sky" : name[0] === "!" || name.startsWith("water") ? "water" : "solid";
        const lit = !special && ofs >= 0 && styles > 0 && ofs + 3 * w * h * styles <= ln && w * h > 0 && w <= 256 && h <= 256;
        faces.push({ poly, st, n, tex, how, kind, ls, lt, w, h, ofs, styles, lit: lit && kind !== "trigger" && kind !== "sky" });
      }
    }

    // ---- lightmaps: one picture; its first texels are plain white (faces without light data: water)
    const white = { w: 2, h: 2 }, lit = faces.filter(f => f.lit);
    let H = 4;
    const need = shelve([white, ...lit]);
    while (H < need) H *= 2;
    if (H > ATLAS_MAX) throw new Error("too many lightmaps for one picture");
    const light = new Uint8Array(ATLAS_W * H * 4);
    const px = (x, y, r, g, b) => { const i = 4 * (y * ATLAS_W + x); light[i] = r; light[i + 1] = g; light[i + 2] = b; light[i + 3] = 255; };
    for (let y = 0; y < 2; y++) for (let x = 0; x < 2; x++) px(white.x + x, white.y + y, 255, 255, 255);
    for (const f of lit)
      for (let y = 0; y < f.h; y++) for (let x = 0; x < f.w; x++) {
        const c = [0, 0, 0];
        for (let s = 0; s < f.styles; s++) { const q = lo + f.ofs + 3 * (s * f.w * f.h + y * f.w + x); for (let i = 0; i < 3; i++) c[i] += u8[q + i]; }
        px(f.x + x, f.y + y, ...c.map(v => LIGHT_LUT[Math.min(255, v)]));
      }

    // ---- triangles, one batch per texture and way of drawing
    const by = new Map();
    for (const f of faces) {
      const key = f.kind === "sky" || f.kind === "trigger" ? f.kind : `${f.tex}/${f.kind}/${f.how.mode}/${f.how.alpha}`;
      if (!by.has(key)) by.set(key, { tex: f.tex, mode: f.how.mode, alpha: f.how.alpha, kind: f.kind, p: [], u: [], l: [] });
      const B = by.get(key), T = textures[f.tex] || { w: 64, h: 64 }, org = f.how.org;
      const lu = i => f.lit ? [(f.x + f.st[i][0] / 16 - f.ls + 0.5) / ATLAS_W, (f.y + f.st[i][1] / 16 - f.lt + 0.5) / H]
        : [(white.x + 1) / ATLAS_W, (white.y + 1) / H];
      for (let k = 1; k + 1 < f.poly.length; k++) {
        let tri = [0, k, k + 1];
        const [a, b, c] = tri.map(i => f.poly[i]);
        const x = (b[1] - a[1]) * (c[2] - a[2]) - (b[2] - a[2]) * (c[1] - a[1]), y = (b[2] - a[2]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[2] - a[2]),
          z = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
        if (x * f.n[0] + y * f.n[1] + z * f.n[2] < 0) tri = [0, k + 1, k];
        for (const i of tri) {
          B.p.push(f.poly[i][0] + org[0], f.poly[i][1] + org[1], f.poly[i][2] + org[2]);
          B.u.push(f.st[i][0] / (T.w || 64), f.st[i][1] / (T.h || 64));
          B.l.push(...lu(i));
        }
      }
    }
    const batches = [...by.values()].map(b => ({ tex: b.tex, mode: b.mode, alpha: b.alpha, kind: b.kind,
      pos: new Float32Array(b.p), uv: new Float32Array(b.u), luv: new Float32Array(b.l) }));
    return { entities: ents, textures, batches, light: { w: ATLAS_W, h: H, data: light }, info: info(ents, models) };
  }

  // ---- what the page needs from the entities
  const START = /counter_start|timer_?start|start_?timer/i, STOP = /counter_(off|stop)|timer_?(stop|end)|stop_?timer/i;
  function info(ents, models) {
    const box = e => { const m = /^\*(\d+)$/.exec(e.model || ""), b = m && models[+m[1]]; if (!b) return null;
      const o = vec(e.origin); return b.box.map((v, i) => v + o[i % 3]); };
    const zones = {};
    for (const e of ents) if (e.classname === "trigger_multiple" && /^zone_(start|end)$/.test(e.targetname || "") && box(e))
      zones[e.targetname.slice(5)] = box(e);
    if (!zones.start || !zones.end) {                 // the classic timer: a trigger whose targets fire counter_start / _off
      const named = {};
      for (const e of ents) if (e.targetname) (named[e.targetname] = named[e.targetname] || []).push(e);
      const fires = (e, rx, d = 0) => [e.target, ...(e.classname === "multi_manager" ? Object.keys(e) : [])].filter(Boolean)
        .some(t => rx.test(t) || (d < 3 && (named[t] || []).some(x => x !== e && fires(x, rx, d + 1))));
      const trig = ents.filter(e => e.classname === "trigger_multiple" && box(e));
      const a = trig.filter(e => fires(e, START)), b = trig.filter(e => fires(e, STOP));
      if (a.length === 1 && b.length === 1 && a[0] !== b[0]) { zones.start = box(a[0]); zones.end = box(b[0]); }
    }
    const sp = ents.find(e => e.classname === "info_player_start") || ents.find(e => e.classname === "info_player_deathmatch");
    const o = sp ? vec(sp.origin) : [0, 0, 0], a = sp && sp.angles ? vec(sp.angles) : [0, parseFloat(sp && sp.angle) || 0, 0];
    const solid = /^func_(wall|breakable|pushable|button|train|conveyor|wall_toggle|rotating|door_rotating|door)$/;
    const ext = ents.filter(e => /\.bsp$/i.test(e.model || ""));
    const uniq = l => [...new Set(l.map(e => e.model.replace(/\\/g, "/")))];
    // teleports whose volume is a .bsp of its own, with where they lead
    const teles = ext.filter(e => e.classname === "trigger_teleport" && e.target && vec(e.origin).every(v => v === 0)).map(e => {
      const d = ents.find(x => x.targetname === e.target);
      return d && { model: e.model.replace(/\\/g, "/"), dest: vec(d.origin), yaw: d.angles ? vec(d.angles)[1] : parseFloat(d.angle) || 0 };
    }).filter(Boolean);
    const known = new Set(teles.map(t => t.model));
    return {
      spawn: { pos: [o[0], o[1], o[2] + 1], yaw: a[1], found: !!sp }, zones, sky: (ents[0] && ents[0].skyname) || "desert",
      clips: uniq(ext.filter(e => solid.test(e.classname) && vec(e.origin).every(v => v === 0))),
      teles,
      solids: ents.filter(e => solid.test(e.classname) && /^\*\d+$/.test(e.model || "")).map(e => ({ model: +e.model.slice(1), origin: vec(e.origin) })),
      // what the movement core leaves out, said on the page
      missing: [...uniq(ext.filter(e => /^trigger_/.test(e.classname))).filter(m => !known.has(m)).map(m => `the triggers in ${m}`),
        ...uniq(ext.filter(e => solid.test(e.classname) && vec(e.origin).some(v => v !== 0))).map(m => `${m} (moved from the map's origin)`)],
      movers: ents.filter(e => /^func_(door|train|plat|rotating|tracktrain|door_rotating)$/.test(e.classname)).length,
    };
  }

  const api = { parse, readWad, vec, LIGHT_LUT, TEX_LUT };
  if (typeof module !== "undefined" && module.exports) module.exports = api; else root.Bsp = api;
})(typeof self !== "undefined" ? self : this);

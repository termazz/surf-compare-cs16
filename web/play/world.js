// world.js - the map on the screen (three.js): its textures x its baked lightmaps, sky, models, and the zone boxes.
//
//   const w = new World(canvas); w.show(parsed bsp, {models: [placed parts], wad: {...}, sky: {ft, bk, ...} | null})
//   w.draw({pos, yaw, pitch}), w.look({pos, yaw, pitch}) -> the surface in the middle of the picture | null
/* global THREE */
(function (root) {
  "use strict";
  const VERT = `attribute vec2 luv; attribute float shade; varying vec2 vUv, vL; varying float vS;
    void main() { vUv = uv; vL = luv; vS = shade; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;
  const FRAG = `uniform sampler2D map, light; uniform float bright, alpha, cut, flat_; varying vec2 vUv, vL; varying float vS;
    void main() { vec4 t = texture2D(map, vUv); if (t.a < cut) discard;
      vec3 c = mix(t.rgb, vec3(0.55), flat_);
      gl_FragColor = vec4(c * texture2D(light, vL).rgb * vS * bright, alpha); }`;
  // the sky, painted first over the whole picture, each corner knowing which way it looks. The map's own sky faces
  // then only fill the depth, so that what lies behind them stays hidden and the sky shows there.
  const DOME_VERT = `varying vec3 d; void main() { vec2 q = position.xy; gl_Position = vec4(q, 1.0, 1.0);
    d = vec3(q.x / projectionMatrix[0][0], q.y / projectionMatrix[1][1], -1.0) * mat3(viewMatrix); }`;
  const SKY_FRAG = `uniform sampler2D ft, bk, lf, rt, up, dn; uniform float has; varying vec3 d;
    vec2 e(float a, float b) { return clamp(vec2(a, b) * 0.5 + 0.5, 0.002, 0.998); }
    void main() { vec3 a = abs(d); vec4 c;
      if (has < 0.5) { float z = normalize(d).z; c = vec4(mix(vec3(0.42, 0.53, 0.66), z > 0.0 ? vec3(0.12, 0.24, 0.44) : vec3(0.16, 0.18, 0.21), sqrt(abs(z))), 1.0); }
      else if (a.x >= a.y && a.x >= a.z) c = d.x > 0.0 ? texture2D(rt, e(-d.y / a.x, d.z / a.x)) : texture2D(lf, e(d.y / a.x, d.z / a.x));
      else if (a.y >= a.z) c = d.y > 0.0 ? texture2D(bk, e(d.x / a.y, d.z / a.y)) : texture2D(ft, e(-d.x / a.y, d.z / a.y));
      else c = d.z > 0.0 ? texture2D(up, e(-d.y / a.z, -d.x / a.z)) : texture2D(dn, e(-d.y / a.z, d.x / a.z));
      gl_FragColor = vec4(c.rgb, 1.0); }`;

  class World {
    constructor(canvas) {
      this.r = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: "high-performance", desynchronized: true });
      this.cam = new THREE.PerspectiveCamera(74, 1, 4, 65536);
      this.cam.up.set(0, 0, 1);
      this.scene = new THREE.Scene();
      this.fov = 90;
      this.bright = { value: 1.3 };
      this.flat = { value: 0 };
      this.flags = new Map();                   // the numbered flags' pictures
      this.trash = [];
      const one = (c, a = 255) => this.tex({ w: 1, h: 1, rgba: new Uint8Array([c, c, c, a]) });
      this.white = one(255);
      this.trash = [];
      this.resize();
    }
    tex(t, filter = true) {
      const x = new THREE.DataTexture(t.rgba, t.w, t.h, THREE.RGBAFormat);
      x.wrapS = x.wrapT = THREE.RepeatWrapping;
      x.magFilter = THREE.LinearFilter;
      x.minFilter = filter ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
      x.generateMipmaps = filter;
      if (filter) x.anisotropy = Math.min(8, this.r.capabilities.getMaxAnisotropy());
      x.needsUpdate = true;
      this.trash.push(x);
      return x;
    }
    material(map, light, o) {
      const add = o.mode === 5 || o.mode === 3, clear = !add && o.alpha < 1;
      const m = new THREE.ShaderMaterial({ vertexShader: VERT, fragmentShader: FRAG, side: o.both ? THREE.DoubleSide : THREE.FrontSide,
        uniforms: { map: { value: map }, light: { value: light }, bright: this.bright, flat_: this.flat, alpha: { value: o.alpha }, cut: { value: o.masked ? 0.5 : 0 } },
        transparent: add || clear, depthWrite: !(add || clear), blending: add ? THREE.CustomBlending : THREE.NormalBlending });
      if (add) { m.blendSrc = THREE.SrcAlphaFactor; m.blendDst = THREE.OneFactor; }
      this.trash.push(m);
      return m;
    }
    mesh(b, mat) {
      const g = new THREE.BufferGeometry(), n = b.pos.length / 3;
      g.setAttribute("position", new THREE.BufferAttribute(b.pos, 3));
      g.setAttribute("uv", new THREE.BufferAttribute(b.uv, 2));
      g.setAttribute("luv", new THREE.BufferAttribute(b.luv || new Float32Array(2 * n), 2));
      g.setAttribute("shade", new THREE.BufferAttribute(b.shade || new Float32Array(n).fill(1), 1));
      this.trash.push(g);
      const m = new THREE.Mesh(g, mat);
      this.scene.add(m);
      return m;
    }
    show(map, extra = {}) {
      for (const t of this.trash) t.dispose();
      this.trash = [];
      this.scene.clear();
      this.triggers = null; this.boxes = null;
      const wad = extra.wad || {}, light = this.tex({ w: map.light.w, h: map.light.h, rgba: map.light.data }, false);
      this.solid = [];
      const seen = (m, name, kind) => { m.userData = { name, kind }; this.solid.push(m); };
      const made = map.textures.map(() => null), missing = new Set();
      const S = extra.sky, blank = this.tex({ w: 1, h: 1, rgba: new Uint8Array([90, 110, 140, 255]) }), side = k => ({ value: S && S[k] ? this.tex({ ...S[k] }, false) : blank });
      const back = new THREE.ShaderMaterial({ vertexShader: DOME_VERT, fragmentShader: SKY_FRAG, side: THREE.DoubleSide, depthWrite: false, depthTest: false,
        uniforms: { ft: side("ft"), bk: side("bk"), lf: side("lf"), rt: side("rt"), up: side("up"), dn: side("dn"), has: { value: S ? 1 : 0 } } });
      this.dome = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), back);
      this.dome.frustumCulled = false;
      this.dome.renderOrder = -2;
      this.scene.add(this.dome);
      const hole = new THREE.MeshBasicMaterial({ colorWrite: false, side: THREE.DoubleSide });
      this.trash.push(this.dome.geometry, back, hole);
      for (const b of map.batches) {
        if (b.kind === "sky") { this.mesh(b, hole).renderOrder = -1; continue; }
        if (b.kind === "trigger") {
          const m = new THREE.MeshBasicMaterial({ color: 0xff9a3c, transparent: true, opacity: 0.22, depthWrite: false, side: THREE.DoubleSide });
          this.trash.push(m);
          this.triggers = this.mesh(b, m);
          this.triggers.visible = !!this.showTriggers;
          continue;
        }
        const t = map.textures[b.tex];
        if (!made[b.tex]) {
          const src = t && (t.rgba ? t : wad[t.name.toLowerCase()]);
          if (!src && t) missing.add(t.name);
          made[b.tex] = this.tex(src || { w: 2, h: 2, rgba: new Uint8Array([120, 120, 130, 255, 150, 150, 160, 255, 150, 150, 160, 255, 120, 120, 130, 255]) });
        }
        seen(this.mesh(b, this.material(made[b.tex], light, { ...b, masked: t && t.masked, both: b.kind === "water" })), t ? t.name : "", b.kind === "water" ? "water" : "texture");
      }
      const mt = new Map();
      for (const p of extra.models || []) {
        if (p.tex && !mt.has(p.tex)) mt.set(p.tex, this.tex(p.tex));
        seen(this.mesh(p, this.material(p.tex ? mt.get(p.tex) : this.white, this.white, { mode: p.tex && p.tex.additive ? 5 : p.mode, alpha: p.alpha, masked: p.tex && p.tex.masked, both: true })), p.name || "", "model");
      }
      this.marks = this.path = this.plan = this.ends = this.shade = this.walls = null;
      this.warm();
      return { missing: [...missing] };
    }
    // every texture and shape to the graphics card now: left to the first look at them, they stutter while playing
    warm() {
      const seen = [];
      this.scene.traverse(o => { if (o.isMesh && o.frustumCulled) { o.frustumCulled = false; seen.push(o); } });
      const w = this.r.domElement.width, h = this.r.domElement.height, k = this.r.getPixelRatio();
      this.r.setScissorTest(true);
      this.r.setScissor(0, 0, 1, 1);
      this.r.render(this.scene, this.cam);
      this.r.setScissorTest(false);
      this.r.setScissor(0, 0, w / k, h / k);
      for (const o of seen) o.frustumCulled = true;
    }
    zones(z) {
      if (this.boxes) this.scene.remove(this.boxes);
      this.boxes = new THREE.Group();
      for (const [k, c] of [["start", 0x3ddc84], ["end", 0xff5a5a]]) if (z && z[k]) {
        const b = z[k], h = new THREE.Box3Helper(new THREE.Box3(new THREE.Vector3(b[0], b[1], b[2]), new THREE.Vector3(b[3], b[4], b[5])), c);
        this.boxes.add(h); this.trash.push(h.geometry, h.material);
      }
      this.scene.add(this.boxes);
    }
    // lines and marks over the map
    line(points, color, opacity = 0.8) {
      const g = new THREE.BufferGeometry(), m = new THREE.LineBasicMaterial({ color, transparent: true, opacity, depthWrite: false });
      g.setAttribute("position", new THREE.BufferAttribute(points instanceof Float32Array ? points : new Float32Array(points), 3));
      return this.put(new THREE.Line(g, m));
    }
    put(o) { this.scene.add(o); return o; }
    drop(o) {
      if (!o) return;
      this.scene.remove(o);
      o.traverse(x => { if (x.geometry && !x.isSprite) x.geometry.dispose(); if (x.material) { if (x.material.map && !x.isSprite) x.material.map.dispose(); x.material.dispose(); } });
    }
    bestLine(p) { this.drop(this.path); this.path = p && p.length > 3 ? this.line(p, 0x4dd2ff, 0.55) : null; }
    planLine(p) { this.drop(this.plan); this.plan = p && p.length > 3 ? this.line(p, 0xffd23f, 0.7) : null; }
    ghost(at) {                                 // the best run's player: a box of the player's size
      if (!this.shade || this.shade.parent !== this.scene) {
        if (!at) return;
        const g = new THREE.BoxGeometry(32, 32, 72);
        this.shade = new THREE.Group();
        this.shade.add(new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color: 0x4dd2ff, transparent: true, opacity: 0.25, depthWrite: false })),
          new THREE.LineSegments(new THREE.EdgesGeometry(g), new THREE.LineBasicMaterial({ color: 0x4dd2ff })));
        this.put(this.shade);
      }
      this.shade.visible = !!at;
      if (at) this.shade.position.set(...at.pos);
    }
    notes(list, bugs = []) {                    // a numbered flag at each: [{pos}], yellow; rampbugs [{at}] red
      this.drop(this.marks);
      this.marks = null;
      if (!list.length && !bugs.length) return;
      this.marks = new THREE.Group();
      const flag = (pos, color, i) => {         // its picture is kept: a rampbug caught while playing costs no time
        const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: this.flags.get(color + i) || face(color, i), depthTest: false, sizeAttenuation: false }));
        s.scale.set(0.05, 0.05, 1);
        s.position.set(...pos);
        this.marks.add(s);
      };
      const face = (color, i) => {
        const c = document.createElement("canvas"), x = c.getContext("2d"), t = new THREE.CanvasTexture(c);
        c.width = c.height = 64;
        x.fillStyle = color; x.beginPath(); x.arc(32, 32, 30, 0, 7); x.fill();
        x.fillStyle = "#14181f"; x.font = "bold 34px system-ui, sans-serif"; x.textAlign = "center"; x.textBaseline = "middle"; x.fillText(String(i + 1), 32, 34);
        this.flags.set(color + i, t);
        return t;
      };
      list.forEach((n, i) => flag(n.pos, "#ffd23f", i));
      bugs.forEach((b, i) => flag(b.at, "#ff6b6b", i));
      this.put(this.marks);
    }
    measure(a, b) {                             // a line between two points, seen through walls
      this.drop(this.ends);
      this.ends = a ? this.line([...a, ...(b || a)], 0xff5a5a, 1) : null;
      if (this.ends) { this.ends.material.depthTest = false; this.ends.renderOrder = 5; }
    }
    // what is drawn at the middle of the picture: {pos, normal, dist, name, kind}
    look(v) {
      const y = v.yaw * Math.PI / 180, p = v.pitch * Math.PI / 180, d = [Math.cos(p) * Math.cos(y), Math.cos(p) * Math.sin(y), -Math.sin(p)], o = v.pos;
      let best = Infinity, hit = null;
      for (const m of this.solid) {
        const b = m.geometry.boundingSphere || (m.geometry.computeBoundingSphere(), m.geometry.boundingSphere), c = b.center;
        const e = [c.x - o[0], c.y - o[1], c.z - o[2]], along = e[0] * d[0] + e[1] * d[1] + e[2] * d[2];
        if (along < -b.radius || along - b.radius > best || e[0] ** 2 + e[1] ** 2 + e[2] ** 2 - along * along > b.radius ** 2) continue;
        const q = m.geometry.attributes.position.array, both = m.material.side === THREE.DoubleSide;
        for (let i = 0; i < q.length; i += 9) {    // Moeller-Trumbore
          const ax = q[i], ay = q[i + 1], az = q[i + 2], ux = q[i + 3] - ax, uy = q[i + 4] - ay, uz = q[i + 5] - az, wx = q[i + 6] - ax, wy = q[i + 7] - ay, wz = q[i + 8] - az;
          const px = d[1] * wz - d[2] * wy, py = d[2] * wx - d[0] * wz, pz = d[0] * wy - d[1] * wx, det = ux * px + uy * py + uz * pz;
          if (both ? Math.abs(det) < 1e-9 : det < 1e-9) continue;
          const tx = o[0] - ax, ty = o[1] - ay, tz = o[2] - az, s = (tx * px + ty * py + tz * pz) / det;
          if (s < 0 || s > 1) continue;
          const kx = ty * uz - tz * uy, ky = tz * ux - tx * uz, kz = tx * uy - ty * ux, r = (d[0] * kx + d[1] * ky + d[2] * kz) / det;
          if (r < 0 || s + r > 1) continue;
          const t = (wx * kx + wy * ky + wz * kz) / det;
          if (t > 0.01 && t < best) { best = t; hit = [m, uy * wz - uz * wy, uz * wx - ux * wz, ux * wy - uy * wx]; }
        }
      }
      if (!hit) return null;
      const l = Math.hypot(hit[1], hit[2], hit[3]) * (hit[1] * d[0] + hit[2] * d[1] + hit[3] * d[2] > 0 ? -1 : 1);
      return { pos: o.map((a, k) => a + best * d[k]), normal: [hit[1] / l, hit[2] / l, hit[3] / l], dist: best, ...hit[0].userData };
    }
    // what is solid (one batch) and what teleports (the other), over the picture: a wall that is also drawn hides its own
    showSolid(list) {                           // [{pos, normal, color}] | null
      this.drop(this.walls);
      this.walls = null;
      if (!list) return;
      this.walls = new THREE.Group();
      for (const f of list) {
        const g = new THREE.BufferGeometry(), c = new Float32Array(f.pos.length), base = new THREE.Color(f.color);
        for (let t = 0; t < f.normal.length; t += 3) {
          const l = 0.7 + 0.2 * f.normal[t + 2] + 0.1 * f.normal[t];
          for (let k = 0; k < 3; k++) c.set([base.r * l, base.g * l, base.b * l], 3 * t + 3 * k);
        }
        g.setAttribute("position", new THREE.BufferAttribute(f.pos, 3));
        g.setAttribute("color", new THREE.BufferAttribute(c, 3));
        this.walls.add(new THREE.Mesh(g, new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.4, depthWrite: false, polygonOffset: true, polygonOffsetFactor: 2, polygonOffsetUnits: 8 })));
      }
      this.put(this.walls);
    }
    setTriggers(on) { this.showTriggers = on; if (this.triggers) this.triggers.visible = on; }
    resize() {
      const w = innerWidth, h = innerHeight;
      this.r.setPixelRatio(Math.min(devicePixelRatio || 1, 2) * (this.scale || 1));
      this.r.setSize(w, h, false);
      this.cam.aspect = w / h;
      this.setFov();
    }
    setFov(f) {
      if (f) this.fov = f;
      // the game's: `fov` degrees across the width (90 = CS), whatever the screen's shape
      this.cam.fov = 2 * Math.atan(Math.tan(this.fov * Math.PI / 360) / this.cam.aspect) * 180 / Math.PI;
      this.cam.updateProjectionMatrix();
    }
    draw(v) {
      const y = v.yaw * Math.PI / 180, p = v.pitch * Math.PI / 180, c = this.cam;
      c.position.set(...v.pos);
      c.lookAt(v.pos[0] + Math.cos(p) * Math.cos(y), v.pos[1] + Math.cos(p) * Math.sin(y), v.pos[2] - Math.sin(p));
      this.r.render(this.scene, c);
    }
  }

  // an uncompressed (or RLE) 24 / 32 bit .tga -> {w, h, rgba}, first row at the bottom (as WebGL reads it)
  function tga(buf) {
    const u = new Uint8Array(buf), kind = u[2], w = u[12] | u[13] << 8, h = u[14] | u[15] << 8, n = u[16] >> 3, top = !!(u[17] & 0x20);
    if ((kind !== 2 && kind !== 10) || (n !== 3 && n !== 4) || !w || !h) throw new Error("a .tga this page can't read");
    const out = new Uint8Array(4 * w * h);
    let p = 18 + u[0], i = 0;
    const put = q => { const y = Math.floor(i / w), o = 4 * ((top ? h - 1 - y : y) * w + i % w); out[o] = u[q + 2]; out[o + 1] = u[q + 1]; out[o + 2] = u[q]; out[o + 3] = 255; i++; };
    while (i < w * h && p < u.length) {
      if (kind === 2) { put(p); p += n; continue; }
      const c = u[p++], k = (c & 127) + 1;
      for (let j = 0; j < k && i < w * h; j++) { put(p); if (c < 128) p += n; }
      if (c >= 128) p += n;
    }
    return { w, h, rgba: out };
  }

  root.World = World;
  root.readTga = tga;
})(self);

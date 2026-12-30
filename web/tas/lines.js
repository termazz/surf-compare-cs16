// lines.js - how the edited run is drawn and compared, ported from the TAS companion (surf-tas companion_assets/
// index.html: trailTube, edMarks, ovAheadFrames; companion.py: ride_flags), so the line looks and reads the same here:
// a tube that is thick and white exactly where the run touches a ramp, the picked segment with its start and end marked,
// and "how far ahead" measured where the other run passed the same place.
// The first part is pure (tests/tas_lines.test.js); the drawing part needs THREE.
(function (root) {
  'use strict';
  const REC = 108, GRAV = 800;

  // per record, 1 while riding a ramp (companion.ride_flags): the vertical speed changed by more than gravity alone over
  // the frame, not standing; contacts under minRun frames dropped, gaps up to `gap` frames inside a ride filled
  // (a jump off the ground isn't a touch)
  function rideFlags(rec, tol = 1, minRun = 3, gap = 6) {
    const dv = new DataView(rec.buffer, rec.byteOffset, rec.byteLength), n = Math.floor(rec.byteLength / REC);
    const c = new Uint8Array(n), out = new Uint8Array(n), spans = [];
    const vz = (f) => dv.getFloat32(f * REC + 92, true);
    for (let f = 1; f < n; f++) {
      const ms = dv.getInt32(f * REC + 4, true), ground = dv.getInt32(f * REC + 96, true) || dv.getInt32((f - 1) * REC + 96, true);
      c[f] = Math.abs(vz(f) - vz(f - 1) + GRAV * ms * 0.001) > tol && !ground ? 1 : 0;
    }
    for (let f = 0; f < n;) {
      if (!c[f]) { f++; continue; }
      let g = f; while (g < n && c[g]) g++;
      if (g - f >= minRun) spans.push([f, g]);
      f = g;
    }
    spans.forEach(([a, b], i) => {
      if (i + 1 < spans.length && spans[i + 1][0] - b <= gap) { spans[i + 1][0] = a; return; }
      out.fill(1, a, b);
    });
    return out;
  }

  // where in frame f the run came onto the ramp, from the frame's own numbers: a move is a straight piece at the speed it came
  // with and one at the speed it left with, and the vertical speed of both is known (half of gravity goes on before the move
  // and half after it, and nothing else pulls down in the air). null: they don't fit a touch (a teleport, a duck)
  function touchPoint(rec, f) {
    if (f < 1) return null;
    const dv = new DataView(rec.buffer, rec.byteOffset, rec.byteLength), v3 = (k, o) => [0, 4, 8].map((q) => dv.getFloat32(k * REC + o + q, true));
    const dt = dv.getInt32(f * REC + 4, true) / 1000, a = v3(f, 44), b = v3(f, 72), out = v3(f, 84), half = GRAV * dt / 2;
    const vin = v3(f - 1, 84)[2] - half; out[2] += half;
    const t = (b[2] - a[2] - out[2] * dt) / (vin - out[2]);
    if (!(t > -0.1 * dt && t < 1.1 * dt)) return null;
    const left = dt - Math.max(0, Math.min(dt, t));
    return b.map((x, i) => x - out[i] * left);
  }

  // the line through the points where frames f0..f1 begin, cut where a touch begins and ends: there it has the same point twice,
  // off the ramp and on it, so the color and the width change at that place and not over the frame around it.
  // at(f) -> point or null; ride: per frame; touch(f) -> the point where frame f came onto the ramp, or null
  function cutLine(at, f0, f1, ride, touch, color) {
    const L = { pts: [], on: [], cols: [], lands: [] };
    const add = (p, on, f) => { L.pts.push(p); L.on.push(on); if (color) L.cols.push(color(f)); };
    for (let f = f0; f <= f1; f++) {
      const p = at(f); if (!p) continue;
      const was = f > 0 && ride[f - 1] ? 1 : 0, is = f < f1 ? (ride[f] ? 1 : 0) : was;
      add(p, f === f0 && !is ? 0 : was, f);
      if (was && !is && f > f0) add(p, 0, f);
      if (!was && is) { const q = touch(f) || at(f + 1); if (q) { add(q, 0, f); add(q, 1, f); L.lands.push({ f, p: q }); } }
    }
    return L;
  }

  // when track G passed the point p (ms on G's own timer), looked for within `win` ms of t; null: G was never within
  // `far` units of it then, or was nearest at the window's edge (it passed earlier or later than we looked)
  function passed(G, p, t, win = 4000, far = 600) {
    const d2 = (j) => (G.x[j] - p[0]) ** 2 + (G.y[j] - p[1]) ** 2 + (G.z[j] - p[2]) ** 2;
    let lo = 0, hi = G.n - 1;
    while (lo < hi) { const m = (lo + hi) >> 1; if (G.t[m] < t - win) lo = m + 1; else hi = m; }
    let bj = -1, bd = Infinity, j = lo;
    for (; j < G.n && G.t[j] <= t + win; j++) { const d = d2(j); if (d < bd) { bd = d; bj = j; } }
    if (bj < 0 || bd > far * far) return null;
    if ((bj === lo && lo > 0) || (bj === j - 1 && j < G.n)) return null;
    let best = null, be = Infinity;                       // the nearest point of the two pieces of line next to it
    for (const a of [bj - 1, bj]) {
      const b = a + 1;
      if (a < 0 || b >= G.n || (G.jump && G.jump[b])) continue;
      const v = [G.x[b] - G.x[a], G.y[b] - G.y[a], G.z[b] - G.z[a]], vv = v[0] ** 2 + v[1] ** 2 + v[2] ** 2;
      let u = vv > 0 ? ((p[0] - G.x[a]) * v[0] + (p[1] - G.y[a]) * v[1] + (p[2] - G.z[a]) * v[2]) / vv : 0;
      u = Math.max(0, Math.min(1, u));
      const e = (G.x[a] + u * v[0] - p[0]) ** 2 + (G.y[a] + u * v[1] - p[1]) ** 2 + (G.z[a] + u * v[2] - p[2]) ** 2;
      if (e < be) { be = e; best = G.t[a] + u * (G.t[b] - G.t[a]); }
    }
    return best === null ? G.t[bj] : best;
  }

  // ---------------------------------------------------------------- drawing
  const css = (c) => '#' + c.toString(16).padStart(6, '0');
  const SEL = 0xffe066, RIDE = 0xffffff, END = 0x33e1ff;            // picked; on a ramp, on every line; the picked part's end
  const LEFT = 0x7fb8ff, RIGHT = 0xffb36b, OTHER = 0xe6e6e6;       // a segment's side, on the line and in the list
  const RUN_R = [2.7, 5.7], RUN_PX = [1.3, 9];                     // u: in the air / on a ramp; px: the air radius' limits
  const SEL_R = [3.5, 6.5], SEL_PX = [2, 4.5];

  // one ring of 6 vertices per frame, joined frame to frame: no spline, so point k is frame k exactly. A jump of more
  // than 300 u (a teleport) isn't joined. radius [air, ramp]; ride: 0 / 1 per point
  // (where it changes the line has the point twice, see cutLine, and the two aren't joined: a hard edge).
  // opt: {px: [min, max] radius on screen, top: over everything, rideColor: the colour on a ramp, colors: one per point}
  function trailTube(pts, radius, color, ride, opt = {}) {
    const n = pts.length, R = 6, [ra, rr] = radius;
    if (n < 2) return null;
    const pos = new Float32Array(n * R * 3), ctr = new Float32Array(n * R * 3), idx = [];
    const rc = opt.rideColor !== undefined ? [new THREE.Color(color), new THREE.Color(opt.rideColor)] : null;
    const col = rc || opt.colors ? new Float32Array(n * R * 3) : null;
    const jump = (k) => Math.hypot(pts[k + 1][0] - pts[k][0], pts[k + 1][1] - pts[k][1], pts[k + 1][2] - pts[k][2]) > 300;
    const same = (i, k) => Math.hypot(pts[i][0] - pts[k][0], pts[i][1] - pts[k][1], pts[i][2] - pts[k][2]) < 1e-3;
    const cut = (k) => !!ride && !ride[k] !== !ride[k + 1];
    for (let k = 0; k < n; k++) {
      const rad = ride && ride[k] ? rr : ra;
      const cc = opt.colors ? new THREE.Color(opt.colors[k]) : rc ? rc[ride && ride[k] ? 1 : 0] : null;
      const p = pts[k]; let i = k - 1, j = k + 1;           // past the same place cut twice (at most 4 points)
      while (i > 0 && i > k - 4 && same(i, k)) i--;
      while (j < n - 1 && j < k + 4 && same(j, k)) j++;
      const a = pts[Math.max(0, i)], b = pts[Math.min(n - 1, j)];
      let tx = b[0] - a[0], ty = b[1] - a[1], tz = b[2] - a[2], tl = Math.hypot(tx, ty, tz);
      if (tl < 1e-3 || tl > 600) { tx = 1; ty = 0; tz = 0; tl = 1; }
      tx /= tl; ty /= tl; tz /= tl;
      let nx = ty, ny = -tx, nl = Math.hypot(nx, ny);
      if (nl < 1e-3) { nx = 1; ny = 0; nl = 1; }
      nx /= nl; ny /= nl;
      const bx = -tz * ny, by = tz * nx, bz = tx * ny - ty * nx;
      for (let j = 0; j < R; j++) {
        const an = j / R * Math.PI * 2, u = Math.cos(an) * rad, v = Math.sin(an) * rad, o = (k * R + j) * 3;
        pos[o] = p[0] + u * nx + v * bx; pos[o + 1] = p[1] + u * ny + v * by; pos[o + 2] = p[2] + v * bz;
        ctr[o] = p[0]; ctr[o + 1] = p[1]; ctr[o + 2] = p[2];
        if (cc) { col[o] = cc.r; col[o + 1] = cc.g; col[o + 2] = cc.b; }
      }
      if (k < n - 1 && !jump(k) && !cut(k)) for (let j = 0; j < R; j++) { const q = k * R + j, w = k * R + (j + 1) % R; idx.push(q, q + R, w, w, q + R, w + R); }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3)); g.setAttribute('ctr', new THREE.BufferAttribute(ctr, 3));
    if (col) g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    g.setIndex(new THREE.BufferAttribute(new Uint32Array(idx), 1));
    const top = !!opt.top, px = opt.px || RUN_PX;
    const mat = new THREE.MeshBasicMaterial({ color: col ? 0xffffff : color, vertexColors: !!col, side: THREE.DoubleSide, depthTest: !top, transparent: top, opacity: top ? 0.9 : 1 });
    // the radius on screen stays within px: no wedge filling a corner next to the camera, no vanishing far away
    const U = { uH: { value: 720 }, uRa: { value: ra }, uMinPx: { value: px[0] }, uMaxPx: { value: px[1] } };
    mat.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, U);
      sh.vertexShader = 'attribute vec3 ctr;\nuniform float uH, uRa, uMinPx, uMaxPx;\n' + sh.vertexShader.replace('#include <begin_vertex>',
        '#include <begin_vertex>\n  vec4 mvC = modelViewMatrix * vec4(ctr, 1.0);\n  vec3 off = transformed - ctr; float rw = length(off);\n' +
        '  float rpx = rw * projectionMatrix[1][1] * uH / (2.0 * max(-mvC.z, 1.0)), q = rw / uRa;\n' +
        '  if (rpx > 0.0) transformed = ctr + off * (clamp(rpx, uMinPx * q, uMaxPx * q) / rpx);');
    };
    const m = new THREE.Mesh(g, mat);
    m.frustumCulled = false;                              // drawn wider than its geometry when far away
    m.onBeforeRender = (r) => { U.uH.value = r.domElement.clientHeight || 720; };   // px = the page's, on any screen
    return m;
  }

  const discs = {};
  function disc(color) {                                  // a filled round mark with a dark edge (one texture per colour)
    if (discs[color]) return discs[color];
    const c = document.createElement('canvas'); c.width = c.height = 64; const g = c.getContext('2d');
    g.beginPath(); g.arc(32, 32, 26, 0, 7); g.fillStyle = color; g.fill(); g.lineWidth = 7; g.strokeStyle = '#000'; g.stroke();
    return (discs[color] = new THREE.CanvasTexture(c));
  }
  function dot(color, size) {
    const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: disc(css(color)), sizeAttenuation: false, depthTest: false, transparent: true }));
    s.scale.set(size, size, 1); return s;
  }
  function label(text, color, size) {
    const c = document.createElement('canvas'), g = c.getContext('2d'), font = 'bold 34px system-ui, sans-serif';
    g.font = font; const w = Math.ceil(g.measureText(text).width) + 16; c.width = w; c.height = 46;
    g.font = font; g.fillStyle = 'rgba(0,0,0,0.72)'; g.fillRect(0, 0, w, 46); g.fillStyle = css(color); g.textBaseline = 'middle'; g.fillText(text, 8, 24);
    const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(c), sizeAttenuation: false, depthTest: false, transparent: true }));
    s.userData.own = true; s.scale.set(size * w / 46, size, 1); return s;
  }
  // a mark on the line: a bead, and its text above (up > 0) or below it, at the same distance on the screen from anywhere
  function mark(g, p, color, size, text, up) {
    const d = dot(color, size); d.position.set(p[0], p[1], p[2]); d.renderOrder = 40; g.add(d);
    if (!text) return;
    const l = label(text, color, 0.032); l.center.set(0.5, up > 0 ? -0.8 : 1.8); l.position.set(p[0], p[1], p[2]); l.renderOrder = 41; g.add(l);
  }

  // the picked frames f0..f1 (line: cutLine's, from the start of f0 to the end of f1): yellow (white on a ramp), "start" below its first point, "end" above its last.
  // with colours of its own (line.cols) they are drawn inside a wider yellow line instead
  function selection(line, f0, f1) {
    const grp = new THREE.Group(), { pts, on, cols } = line, color = cols.length > 0;
    const t = trailTube(pts, color ? SEL_R.map((x) => x * 1.7) : SEL_R, SEL, on, { px: color ? SEL_PX.map((x) => x * 1.7) : SEL_PX, top: true, rideColor: color ? SEL : RIDE });
    if (!t) return grp;
    t.renderOrder = 25; grp.add(t);
    if (color) { const c = trailTube(pts, SEL_R, SEL, on, { px: SEL_PX, top: true, colors: cols }); c.material.opacity = 1; c.renderOrder = 26; grp.add(c); }
    mark(grp, pts[0], SEL, 0.024, `start ${f0}`, -1);
    mark(grp, pts[pts.length - 1], END, 0.032, `end ${f1}`, 1);
    return grp;
  }

  // the best try of a search that is still going: a line of one colour over everything. pts: x, y, z after x, y, z
  function live(pts, color) {
    const at = []; for (let i = 0; i + 2 < pts.length; i += 3) at.push([pts[i], pts[i + 1], pts[i + 2]]);
    const t = trailTube(at, SEL_R, color, null, { px: SEL_PX, top: true }); t.renderOrder = 28; return t;
  }

  const sideColor = (s) => { const k = s.kind === 'keys' ? s.key : s.side; return k === 'l' ? LEFT : k === 'r' ? RIGHT : OTHER; };
  // a small bead where each segment starts
  function ticks(at, segs) {
    const pos = [];
    for (const s of segs) { const p = s.locked ? null : at(s.f0); if (p) pos.push(...p); }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    const m = new THREE.Points(g, new THREE.PointsMaterial({ size: 9, sizeAttenuation: false, map: disc('#ffffff'), transparent: true, alphaTest: 0.1, depthTest: false }));
    m.renderOrder = 15; return m;
  }
  function dispose(o) {
    o.traverse((c) => { if (c.geometry && !c.isSprite) c.geometry.dispose(); if (c.material) { if (c.userData.own) c.material.map.dispose(); c.material.dispose(); } });
  }

  const api = { rideFlags, touchPoint, cutLine, passed, trailTube, selection, live, ticks, mark, label, dispose, sideColor, css, RUN_R, RUN_PX, SEL, RIDE, END };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.TasLines = api;
})(typeof self !== 'undefined' ? self : this);

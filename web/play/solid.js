// solid.js - what stops a player, as triangles: the faces of a map file's clip hull, invisible walls included.
//
//   Solid.faces(ArrayBuffer, model = 0, origin = [0, 0, 0]) -> {pos: Float32Array (triangles, counter-clockwise from the
//     open side), normal: Float32Array (one a triangle)}
//   A clip hull holds each brush grown by the player's box. The ducked player's hull is taken, the smallest, and each
//   face is moved back by the box's reach that way: onto the brush's own face. Its edges stay up to 16 u too far out.
//   {grown: true} leaves the faces where the player's middle stops.
(function (root) {
  "use strict";
  const HULL = 3, BOX = [16, 16, 18], FAR = 20000, EPS = 0.02, EMPTY = -1, SOLID = -2;

  // the part of a polygon (flat [x, y, z, ...]) on one side of a plane: side 1 = front, -1 = back
  function cut(w, n, d, side) {
    const out = [], m = w.length;
    let ax = w[m - 3], ay = w[m - 2], az = w[m - 1], da = side * (ax * n[0] + ay * n[1] + az * n[2] - d);
    for (let i = 0; i < m; i += 3) {
      const bx = w[i], by = w[i + 1], bz = w[i + 2], db = side * (bx * n[0] + by * n[1] + bz * n[2] - d);
      if ((da > EPS && db < -EPS) || (da < -EPS && db > EPS)) { const t = da / (da - db); out.push(ax + (bx - ax) * t, ay + (by - ay) * t, az + (bz - az) * t); }
      if (db >= -EPS) out.push(bx, by, bz);
      ax = bx; ay = by; az = bz; da = db;
    }
    return out.length >= 9 ? out : null;
  }
  function reach(w, n, d) {                         // [lowest, highest] distance of the polygon from a plane
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < w.length; i += 3) { const x = w[i] * n[0] + w[i + 1] * n[1] + w[i + 2] * n[2] - d; if (x < lo) lo = x; if (x > hi) hi = x; }
    return [lo, hi];
  }
  function sheet(n, d) {                            // a huge square on a plane, counter-clockwise from its front
    const k = Math.abs(n[2]) > 0.7 ? [1, 0, 0] : [0, 0, 1], cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const u = cross(k, n), l = Math.hypot(...u), a = u.map(x => x / l * FAR), v = cross(n, u), b = v.map(x => x / Math.hypot(...v) * FAR), c = n.map(x => x * d);
    return [[-1, -1], [1, -1], [1, 1], [-1, 1]].flatMap(([s, t]) => c.map((x, i) => x + s * a[i] + t * b[i]));
  }

  function faces(buf, model = 0, origin = [0, 0, 0], opt = {}) {
    const dv = new DataView(buf), lump = i => [dv.getInt32(4 + 8 * i, true), dv.getInt32(8 + 8 * i, true)];
    if (buf.byteLength < 124 || dv.getInt32(0, true) !== 30) throw new Error("not a GoldSrc map (BSP version 30)");
    const [po, pn] = lump(1), [co, cn] = lump(9), [mo, mn] = lump(14), count = Math.floor(cn / 8), pos = [], normal = [];
    const head = 64 * model < mn ? dv.getInt32(mo + 64 * model + 36 + 4 * HULL, true) : -1;
    const planes = [];
    for (let i = 0; i < Math.floor(pn / 20); i++) planes.push([[0, 1, 2].map(k => dv.getFloat32(po + 20 * i + 4 * k, true)), dv.getFloat32(po + 20 * i + 12, true)]);
    const node = i => [planes[dv.getInt32(co + 8 * i, true)], dv.getInt16(co + 8 * i + 4, true), dv.getInt16(co + 8 * i + 6, true)];
    const nodes = [];
    for (let i = 0; i < count; i++) nodes.push(node(i));

    // hand the parts of polygon w that end in a leaf of that kind to f; w lies on a face looking towards `to`, so on a
    // plane it lies in it goes to the side `to` points to
    function sift(i, w, to, kind, f) {
      while (i >= 0) {
        const [[n, d], a, b] = nodes[i], [lo, hi] = reach(w, n, d);
        if (lo > -EPS && hi < EPS) i = n[0] * to[0] + n[1] * to[1] + n[2] * to[2] > 0 ? a : b;
        else if (lo > -EPS) i = a;
        else if (hi < EPS) i = b;
        else { const p = cut(w, n, d, 1), q = cut(w, n, d, -1); if (p) sift(a, p, to, kind, f); if (!q) return; w = q; i = b; }
      }
      if (i === kind) f(w);
    }
    function add(w, n) {
      const s = opt.grown ? 0 : Math.abs(n[0]) * BOX[0] + Math.abs(n[1]) * BOX[1] + Math.abs(n[2]) * BOX[2];
      const p = i => { for (let k = 0; k < 3; k++) pos.push(w[3 * i + k] + origin[k] - s * n[k]); };
      for (let k = 1; k + 1 < w.length / 3; k++) { p(0); p(k); p(k + 1); normal.push(...n); }
    }
    const turned = w => { const o = []; for (let i = w.length - 3; i >= 0; i -= 3) o.push(w[i], w[i + 1], w[i + 2]); return o; };
    // the piece of each node's plane inside its part of the hull, then where it has solid on one side and open on the other
    const stack = head >= 0 && head < count ? [[head, null]] : [];
    while (stack.length) {
      const [i, up] = stack.pop(), [[n, d], a, b] = nodes[i], back = n.map(x => -x);
      let w = sheet(n, d);
      for (let u = up; u && w; u = u[3]) w = cut(w, u[0], u[1], u[2]);
      if (w) {
        sift(b, w, back, SOLID, q => sift(a, q, n, EMPTY, r => add(r, n)));
        sift(a, w, n, SOLID, q => sift(b, q, back, EMPTY, r => add(turned(r), back)));
      }
      if (a >= 0) stack.push([a, [n, d, 1, up]]);
      if (b >= 0) stack.push([b, [n, d, -1, up]]);
    }
    return { pos: new Float32Array(pos), normal: new Float32Array(normal) };
  }

  const api = { faces };
  if (typeof module !== "undefined" && module.exports) module.exports = api; else root.Solid = api;
})(typeof self !== "undefined" ? self : this);

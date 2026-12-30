"use strict";
// Surf Compare viewer. Data (static files, built by pipeline/build_map.py):
//   data/index.json, data/<map>/runs.json, mesh.bin, edges.bin, runs/<demo>.bin (float32 values per frame, core.js FIELDS)
// "Place" = distance along the reference run's path (the fastest selected run); every run's frames are matched to it,
// so runs can be compared where they are, not when.

const TAS_COLOR = "#ffffff";   // the TAS run (tas.json), drawn white
const runLabel = r => r.label || (r.tas ? "TAS" : "#" + r.rank);   // label / name: the TAS editor's runs (tas/editor.js)
const runName = r => r.name || (r.tas ? "TAS" : r.player);
const COLORS = ["#ff5a5f", "#4dd2ff", "#ffd23f", "#3fdc7a", "#c77dff", "#ff9f1c", "#f15bb5", "#9ef01a", "#00bbf9", "#e0e0e0",
                "#06d6a0", "#d4a373", "#118ab2", "#bdb2ff", "#ff6b35"];   // 15: the top 15 each its own colour
const MAX_RUNS = 16;                // the top 15 + the TAS at once
const $ = id => document.getElementById(id);
const stored = (key, dflt) => {         // a setting kept in this browser; anything unreadable = the default
  try { const v = JSON.parse(localStorage.getItem(key) || "null"); return v && typeof v === "object" ? v : dflt; }
  catch (e) { return dflt; }
};
const keep = (key, v) => {              // ... and its other half; a browser that keeps nothing (blocked, full) still shows the page
  try { localStorage.setItem(key, JSON.stringify(v)); } catch (e) { /* not kept */ }
};
const MAX_GATES = 50;                    // a shared link can't make the page draw thousands

const S = { map: null, runs: [], sel: new Set(), tracks: {}, camGiven: false, ref: null, cmp: "", gates: [], t: 0, playing: false,
  tMin: 0, tMax: 1, bounds: null, follow: "", fYaw: null, fYawOff: 0, fElev: 17, fDist: 230 };
let scene, camera, renderer, controls, raycaster, mapGroup, lineGroup, markGroup, placeGroup, zoneGroup;

// ------------------------------------------------------------------ 3D
function init3d() {
  const view = $("view");
  renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  view.appendChild(renderer.domElement);
  scene = new THREE.Scene(); scene.background = new THREE.Color(0x0e1116);
  camera = new THREE.PerspectiveCamera(60, 1, 4, 200000); camera.up.set(0, 0, 1);
  controls = new THREE.OrbitControls(camera, renderer.domElement); controls.enableDamping = true; controls.screenSpacePanning = true;
  scene.add(new THREE.HemisphereLight(0xdfe8ff, 0x30302a, 0.85));
  const sun = new THREE.DirectionalLight(0xffffff, 0.55); sun.position.set(0.4, 0.25, 1); scene.add(sun);
  mapGroup = new THREE.Group(); lineGroup = new THREE.Group(); markGroup = new THREE.Group(); placeGroup = new THREE.Group();
  zoneGroup = new THREE.Group();
  scene.add(mapGroup, lineGroup, markGroup, placeGroup, zoneGroup);
  raycaster = new THREE.Raycaster();
  new ResizeObserver(resize).observe(view); resize();
  let down = null, drag = null, look = null, hold = 0;
  // fingers on the view: two of them pinch, so the one-finger look, the click and the hold end; a hold is a right click (a gate)
  const fingers = new Map(), letGo = () => { down = drag = look = null; clearTimeout(hold); };
  const pinch = () => { const [a, b] = [...fingers.values()]; return Math.hypot(a[0] - b[0], a[1] - b[1]); };
  renderer.domElement.addEventListener("pointerdown", e => { down = [e.clientX, e.clientY, e.button];
    if (e.pointerType !== "touch") return;
    fingers.set(e.pointerId, [e.clientX, e.clientY]); clearTimeout(hold);
    hold = setTimeout(() => { if (down && fingers.size === 1) { letGo(); clickView(e, true); } }, HOLD_MS); });
  addEventListener("pointermove", e => {
    if (down && Math.hypot(e.clientX - down[0], e.clientY - down[1]) >= 8) clearTimeout(hold);
    if (!fingers.has(e.pointerId)) return;
    const was = fingers.size === 2 ? pinch() : 0;
    fingers.set(e.pointerId, [e.clientX, e.clientY]);
    if (was && S.follow) S.fDist = Math.max(40, Math.min(4000, S.fDist * was / Math.max(1, pinch()))); });
  for (const t of ["pointerup", "pointercancel"]) addEventListener(t, e => { fingers.delete(e.pointerId); clearTimeout(hold); if (t === "pointercancel") letGo(); });
  renderer.domElement.addEventListener("pointerup", e => {   // a click, not a drag: left = jump there, right = gate
    if (down && e.button === down[2] && Math.hypot(e.clientX - down[0], e.clientY - down[1]) < 5) clickView(e, e.button === 2);
    down = null; });
  renderer.domElement.addEventListener("contextmenu", e => e.preventDefault());
  // follow cameras: drag looks around the run (chase), wheel = distance, double-click = back behind it
  renderer.domElement.addEventListener("pointerdown", e => { if (S.follow && !(e.button === 2 && editing())) drag = [e.clientX, e.clientY]; });
  addEventListener("pointermove", e => { if (!drag || !S.follow) return;
    S.fYawOff -= (e.clientX - drag[0]) * 0.3; S.fElev = Math.max(-60, Math.min(85, S.fElev + (e.clientY - drag[1]) * 0.3)); drag = [e.clientX, e.clientY]; });
  addEventListener("pointerup", () => { drag = null; });
  renderer.domElement.addEventListener("wheel", e => { if (!S.follow) return; e.preventDefault();
    S.fDist = Math.max(40, Math.min(4000, S.fDist * (e.deltaY > 0 ? 1.12 : 1 / 1.12))); }, { passive: false });
  renderer.domElement.addEventListener("dblclick", () => { if (S.follow) { S.fYawOff = 0; S.fElev = 17; S.fDist = 230; } });
  // the right button pans the free camera, but not in the TAS editor, where it bends the line
  const pan = controls.mouseButtons.RIGHT;
  $("view").addEventListener("pointerdown", () => { controls.mouseButtons.RIGHT = editing() ? null : pan; }, true);
  // free camera, left drag: turn in place - not orbit the map's middle, which on a 30000 u map
  // swings the view across all of it. Ctrl / Shift + left drag pans; Settings can go back to orbiting
  renderer.domElement.addEventListener("pointerdown", e => {
    if (e.button !== 0 || S.follow || !settings.camLook || e.ctrlKey || e.metaKey || e.shiftKey) return;
    look = [e.clientX, e.clientY]; });
  addEventListener("pointermove", e => { if (!look) return;
    if (!(e.buttons & 1)) { look = null; return; }
    const dx = e.clientX - look[0], dy = e.clientY - look[1]; look = [e.clientX, e.clientY];
    if (!dx && !dy) return;
    controls.target.fromArray(lookTurn(camera.position.toArray(), controls.target.toArray(), dx, dy,
                                       renderer.domElement.clientHeight, LOOK_MIN_R)); });
  addEventListener("pointerup", () => { look = null; });
  renderer.domElement.addEventListener("pointerdown", () => { if (fingers.size > 1) letGo(); });
  initGateDrag(); initSplits();
  let last = performance.now();
  (function loop() { requestAnimationFrame(loop); const now = performance.now(), dt = now - last; last = now;
    tick(); fly(dt); if (S.follow) followCam(dt); else controls.update(); renderer.render(scene, camera); })();
}
const HOLD_MS = 500;                  // a finger held still this long: a gate there
function resize() {
  const v = $("view"), w = v.clientWidth, h = v.clientHeight;
  renderer.setSize(w, h, false); camera.aspect = w / Math.max(h, 1); camera.updateProjectionMatrix(); drawGraph(); layoutView();
}
function clear(g) { while (g.children.length) { const c = g.children.pop(); c.traverse(o => o.geometry && o.geometry.dispose()); } }

const RIBBON_W = 4;                   // ramp contact strip width (u)

// the player: the game's hull, 32 x 32 x 72 u standing / 36 u ducked (F_DUCKED), centred on the origin and axis-aligned (the
// engine never turns it). Its outline shows through walls; a small dot of fixed screen size marks it from far away
let HULL_W = 32, HULL_H = 72, HULL_H_DUCK = 36;         // a CS:S map's runs.json gives its own ("hull"; its tracks hold the box's middle too)
let dotTex = null;
function makePlayer(color) {
  const g = new THREE.Group(), geo = new THREE.BoxGeometry(HULL_W, HULL_W, HULL_H);
  const fill = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.35, depthWrite: false }));
  const edges = new THREE.LineSegments(new THREE.EdgesGeometry(geo), new THREE.LineBasicMaterial({ color, depthTest: false }));
  if (!dotTex) { const c = document.createElement("canvas"); c.width = c.height = 32; const x = c.getContext("2d");
    x.fillStyle = "#fff"; x.beginPath(); x.arc(16, 16, 14, 0, 7); x.fill(); dotTex = new THREE.CanvasTexture(c); }
  const dg = new THREE.BufferGeometry(); dg.setAttribute("position", new THREE.Float32BufferAttribute([0, 0, 0], 3));
  const dot = new THREE.Points(dg, new THREE.PointsMaterial({ color, size: 7, sizeAttenuation: false, map: dotTex,
    transparent: true, alphaTest: 0.5, depthTest: false }));
  fill.renderOrder = 4; edges.renderOrder = 5; dot.renderOrder = 5;
  g.add(fill, edges, dot); g.userData.body = [fill, edges];
  return g;
}

// map faces by facing: floor (faces up, standable: normal z >= 0.7), roof (faces down, z <= -0.7), wall (|z| < 0.12),
// surf ramp (the rest, its underside included). Walls, floors and roofs can each be solid / see-through / hidden
// (remembered in this browser); ramps stay solid
const VIS_MODES = [["solid", 1], ["see-through", 0.35], ["hidden", 0]];
const VIS_KINDS = ["walls", "floors", "roofs"];
const vis = Object.assign({ walls: "solid", floors: "solid", roofs: "solid" }, stored("sc_vis", {}));
const visMesh = {};
function visApply() {
  for (const k of VIS_KINDS) {
    if (!VIS_MODES.some(m => m[0] === vis[k])) vis[k] = "solid";
    const [mode, op] = VIS_MODES.find(m => m[0] === vis[k]), b = $("vis_" + k);
    if (b) { b.textContent = `${k}: ${mode}`; b.classList.toggle("on", mode !== "solid"); }
    const m = visMesh[k]; if (!m) continue;
    m.visible = mode !== "hidden"; m.userData.pick = mode === "solid";      // clicks go through what isn't solid
    for (const mt of [].concat(m.material)) {
      mt.transparent = mode !== "solid"; mt.opacity = op; mt.depthWrite = mode === "solid"; mt.needsUpdate = true;
    }
    m.renderOrder = mode === "solid" ? 0 : 1;
  }
  if (S.edgeLines) S.edgeLines.material.opacity = VIS_KINDS.every(k => vis[k] === "solid") ? 0.7 : 0.35;
}
function buildMesh(buf, ebuf) {
  clear(mapGroup); for (const k of VIS_KINDS) delete visMesh[k]; S.edgeLines = null;
  const n = new Int32Array(buf, 0, 1)[0], P = new Float32Array(buf, 4, n * 9), K = new Uint8Array(buf, 4 + n * 36, n);
  let z0 = 1e9, z1 = -1e9;
  for (let i = 0; i < n; i++) for (let k = 2; k < 9; k += 3) { const z = P[i * 9 + k]; if (z < z0) z0 = z; if (z > z1) z1 = z; }
  S.datum = z0;                                      // energy's zero height
  const groups = { water: [], ghost: [], push: [] }, cls = { ramps: [[], [], [], []], walls: [[], [], [], []], floors: [[], [], [], []], roofs: [[], [], [], []] };
  // the map's own textures (settings): tex.bin = per triangle the texture number + uv, aligned with mesh.bin
  const T = settings.textures && S.tex && S.tex.n === n ? S.tex : null;
  for (let i = 0; i < n; i++) {
    const o = i * 9, tri = P.subarray(o, o + 9);
    if (K[i] === 2) { groups.water.push(...tri); continue; }
    if (K[i] === 4) { groups.push.push(...tri); continue; }
    if (K[i] === 3) { groups.ghost.push(...tri); continue; }
    const ux = P[o + 3] - P[o], uy = P[o + 4] - P[o + 1], uz = P[o + 5] - P[o + 2], vx = P[o + 6] - P[o], vy = P[o + 7] - P[o + 1], vz = P[o + 8] - P[o + 2];
    const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx, nz = cz / (Math.hypot(cx, cy, cz) || 1);
    const c = nz >= 0.7 ? "floors" : nz <= -0.7 ? "roofs" : Math.abs(nz) < 0.12 ? "walls" : "ramps";
    // floor / surf ramp / wall / roof colours, darker low, brighter high
    const base = { floors: [0.50, 0.60, 0.47], ramps: [0.30, 0.52, 0.92], walls: [0.55, 0.44, 0.35], roofs: [0.46, 0.46, 0.52] }[c];
    const t = 0.55 + 0.6 * ((P[o + 2] + P[o + 5] + P[o + 8]) / 3 - z0) / Math.max(z1 - z0, 1);
    const tid = T ? T.id[i] : 0xFFFF, mat = tid !== 0xFFFF && T.mats[tid] ? tid : -1;
    cls[c][0].push(...tri); cls[c][3].push(mat);
    if (mat >= 0) { const s = Math.min(1, 0.55 + 0.5 * (t - 0.55) / 0.6 + 0.2); for (let k = 0; k < 3; k++) cls[c][1].push(s, s, s);
      cls[c][2].push(...T.uv.subarray(i * 6, i * 6 + 6)); }
    else { for (let k = 0; k < 3; k++) cls[c][1].push(base[0] * t, base[1] * t, base[2] * t); cls[c][2].push(0, 0, 0, 0, 0, 0); }
  }
  const geo = (arr, col) => { const g = new THREE.BufferGeometry(); g.setAttribute("position", new THREE.Float32BufferAttribute(arr, 3));
    if (col) g.setAttribute("color", new THREE.Float32BufferAttribute(col, 3)); g.computeVertexNormals(); return g; };
  // front faces only (the mesh is wound by the BSP's plane normals): seen from outside, a room's near walls and
  // ceiling are back faces and vanish, so closed lanes stay readable; the "solid walls" box draws both sides
  const side = $("solid").checked ? THREE.DoubleSide : THREE.FrontSide;
  const plain = () => new THREE.MeshLambertMaterial({ vertexColors: true, side, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
  for (const c of ["ramps", ...VIS_KINDS]) {
    if (!cls[c][0].length) continue;
    let m;
    if (T && cls[c][3].some(x => x >= 0)) {
      // sorted by texture, one draw group per texture; group 0 = the faces without one (plain colours)
      const [P0, C0, U0, M0] = cls[c], ord = M0.map((x, i) => i).sort((a, b) => M0[a] - M0[b]);
      const p = new Float32Array(ord.length * 9), col = new Float32Array(ord.length * 9), uv = new Float32Array(ord.length * 6);
      ord.forEach((s, d) => { p.set(P0.slice(s * 9, s * 9 + 9), d * 9); col.set(C0.slice(s * 9, s * 9 + 9), d * 9); uv.set(U0.slice(s * 6, s * 6 + 6), d * 6); });
      const g = geo(p, col); g.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
      const mats = [plain()], slot = new Map();
      let start = 0;
      for (let d = 1; d <= ord.length; d++) {
        if (d < ord.length && M0[ord[d]] === M0[ord[start]]) continue;
        const tid = M0[ord[start]];
        if (tid >= 0 && !slot.has(tid)) { slot.set(tid, mats.length);
          mats.push(new THREE.MeshLambertMaterial({ map: T.mats[tid].map, vertexColors: true, side, alphaTest: T.mats[tid].alpha ? 0.5 : 0,
            polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 })); }
        g.addGroup(start * 3, (d - start) * 3, tid >= 0 ? slot.get(tid) : 0);
        start = d;
      }
      m = new THREE.Mesh(g, mats);
    } else m = new THREE.Mesh(geo(cls[c][0], cls[c][1]), plain());
    m.userData.pick = true; mapGroup.add(m);
    if (c !== "ramps") visMesh[c] = m;
  }
  const glass = (arr, color, op) => { if (!arr.length) return; const m = new THREE.Mesh(geo(arr), new THREE.MeshLambertMaterial({ color, transparent: true,
    opacity: op, side: THREE.DoubleSide, depthWrite: false })); m.renderOrder = 2; mapGroup.add(m); };
  glass(groups.water, 0x2a6fd6, 0.35); glass(groups.ghost, 0x9aa7b8, 0.10); glass(groups.push, 0xffb02e, 0.18);
  if (ebuf) try {
    const ne = new Int32Array(ebuf, 0, 1)[0], eg = new THREE.BufferGeometry();
    eg.setAttribute("position", new THREE.BufferAttribute(new Float32Array(ebuf, 4, ne * 6), 3));
    S.edgeLines = new THREE.LineSegments(eg, new THREE.LineBasicMaterial({ color: 0x07080b, transparent: true, opacity: 0.7 }));
    mapGroup.add(S.edgeLines);
    const o = 4 + ne * 24;
    if (ebuf.byteLength >= o + 4) { const ns = new Int32Array(ebuf.slice(o, o + 4))[0];
      if (ns > 0) { const sg = new THREE.BufferGeometry(); sg.setAttribute("position", new THREE.BufferAttribute(new Float32Array(ebuf.slice(o + 4, o + 4 + ns * 24)), 3));
        mapGroup.add(new THREE.LineSegments(sg, new THREE.LineBasicMaterial({ color: 0xf2f6ff, transparent: true, opacity: 0.3, depthWrite: false }))); } }
  } catch (e) { console.warn("no edge lines: " + e.message); }
}

// the map's own textures (experimental, off by default): tex.json lists them, tex.bin says which triangle wears which
async function loadTextures(name) {
  try {
    const [list, buf] = await Promise.all([getJSON(`${mapDir(name)}/tex.json${S.texVq || ""}`), getPacked(`${mapDir(name)}/tex.bin${S.texVq || ""}`)]);
    const n = new Int32Array(buf, 0, 1)[0], dv = new DataView(buf, 4), id = new Uint16Array(n), uv = new Float32Array(n * 6);
    for (let i = 0; i < n; i++) { id[i] = dv.getUint16(i * 26, true); for (let k = 0; k < 6; k++) uv[i * 6 + k] = dv.getFloat32(i * 26 + 2 + 4 * k, true); }
    const loader = new THREE.TextureLoader(), aniso = renderer.capabilities.getMaxAnisotropy();
    const mats = list.map(t => { if (!t.file) return null;
      const map = loader.load(`${mapDir(name)}/${t.file}${S.texVq || ""}`);
      map.wrapS = map.wrapT = THREE.RepeatWrapping; map.flipY = false; map.colorSpace = THREE.SRGBColorSpace; map.anisotropy = aniso;
      return { map, alpha: t.alpha }; });
    if (S.map === name || !S.map) S.tex = { n, id, uv, mats };
    return true;
  } catch (e) { console.warn("no textures for " + name, e.message); return false; }
}

// where the timer starts and stops: a button's +use reach as a see-through rounded shell
// around its box (start blue, stop green with the button's box in orange), a zone map's trigger boxes
function drawTimerShapes() {
  clear(zoneGroup);
  zoneGroup.visible = settings.timerZones;
  const edges = (b, color) => { const g = new THREE.BoxGeometry(b[3] - b[0], b[4] - b[1], b[5] - b[2]);
    const m = new THREE.LineSegments(new THREE.EdgesGeometry(g), new THREE.LineBasicMaterial({ color }));
    m.position.set((b[0] + b[3]) / 2, (b[1] + b[4]) / 2, (b[2] + b[5]) / 2); g.dispose(); return m; };
  const glass = (geo, color, op) => new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color, transparent: true, opacity: op,
    depthWrite: false, side: THREE.DoubleSide }));
  for (const s of timerShapes(S.timer)) {
    const col = s.role === "start" ? 0x4fb8ff : 0x3fdc7a, b = s.box;
    if (s.reach) {                      // the box grown by the reach, rounded at the edges and corners
      const g = new THREE.SphereGeometry(1, 48, 24), p = g.attributes.position, r = s.reach;
      for (let i = 0; i < p.count; i++) { const nx = p.getX(i), ny = p.getY(i), nz = p.getZ(i);
        p.setXYZ(i, (nx < 0 ? b[0] : b[3]) + r * nx, (ny < 0 ? b[1] : b[4]) + r * ny, (nz < 0 ? b[2] : b[5]) + r * nz); }
      g.computeVertexNormals();
      zoneGroup.add(glass(g, col, 0.13), edges(b, s.role === "start" ? col : 0xffb347));
    } else {
      const m = glass(new THREE.BoxGeometry(b[3] - b[0], b[4] - b[1], b[5] - b[2]), col, 0.08);
      m.position.set((b[0] + b[3]) / 2, (b[1] + b[4]) / 2, (b[2] + b[5]) / 2);
      zoneGroup.add(m, edges(b, col));
    }
  }
  for (const o of zoneGroup.children) o.renderOrder = 2;
}

// ------------------------------------------------------------------ data
// the map lists always ask the server (a restored tab or Back may otherwise show a stored copy: no new maps)
async function getJSON(u) { const r = await fetch(u, { cache: "no-cache" }); if (!r.ok) throw new Error(u + ": " + r.status); return r.json(); }
// a published CS:S map's mesh and textures are gzipped (runs.json "packed", publish.py)
const getPacked = async u => { const packed = S.packed, b = await getBuf(u); return packed ? new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer() : b; };
async function getBuf(u) { const r = await fetch(u); if (!r.ok) throw new Error(u + ": " + r.status); return r.arrayBuffer(); }

// opening a map: S.loading is its name until it is ready (nothing is played, followed or written to the link meanwhile);
// a failed one leaves an empty view, and picking any map tries again
function openMap(name) {
  const p = loadMap(name), tok = loadTok;
  return p.catch(e => { if (tok !== loadTok) return;            // another map was picked since
    S.loading = S.map = null; console.warn(e); setStatus(`couldn't open ${name} (${e.message}). Pick it again to retry.`); });
}
let loadTok = 0;
async function loadMap(name) {
  const tok = ++loadTok, stale = () => tok !== loadTok;     // a newer map choice wins over this one
  setStatus("loading " + name + "…"); $("app").classList.remove("tehud");
  if (typeof TasEditor !== "undefined") TasEditor.close();
  S.loading = name; S.runs = []; S.tracks = {}; S.sel = new Set(); S.mesh = S.edges = null; clear(mapGroup); clear(zoneGroup);
  const q = new URLSearchParams(location.hash.slice(1)), said = S.linkNote ? [S.linkNote] : []; S.linkNote = "";
  S.playing = false; S.gates = []; S.selGate = null; S.t = 0; $("scrub").value = 0; $("play").textContent = "▶"; clear(lineGroup); clear(markGroup); clear(placeGroup);
  S.follow = S.followNext = ""; S.fYaw = null; controls.enabled = true; S.camRun = null; S.camPrev = null; refresh(false);
  $("mapname").textContent = name; showGame(name);
  const info = await getJSON(`${mapDir(name)}/runs.json`);
  if (stale()) return;
  S.map = name; S.runs = info.runs; S.tracks = {}; S.site = info.site || "sg"; S.packed = !!info.packed;
  const hl = info.hull;
  HULL_W = hl ? hl.w : 32; HULL_H = hl ? hl.h : 72; HULL_H_DUCK = hl ? hl.h_duck : 36;
  S.eye = hl ? { eye: hl.eye, eye_duck: hl.eye_duck } : null;
  $("mapbtn").title = `${name} - pick another map (keys: / or M)`; noteRecent(name);
  const cr = $("credit");
  if (cr) cr.innerHTML = S.site === "css" ? "A Counter-Strike: Source map: no runs from a server here." : `Runs, demos and the map from <a href="https://speedrun.eu/maps/${encodeURIComponent(name)}/records" target="_blank" rel="noopener noreferrer">Surf Gateway</a> (speedrun.eu).`;
  const want = (q.get("runs") || "").split(",").filter(Boolean);           // demo ids, and "tas" for the TAS
  const theirs = want.filter(d => !["edit", "editA", "editB", "editR", "editW"].includes(d)), there = S.runs.filter(r => theirs.includes(String(r.demo)));
  const all = !q.has("runs") || (theirs.length && !there.length);          // ("runs=": every run was switched off)
  if (there.length < theirs.length) said.push(there.length ? `${theirs.length - there.length} of the link's runs left the leaderboard` : "the link's runs left the leaderboard: showing all");
  S.sel = new Set((all ? S.runs : there).slice(0, MAX_RUNS).map(r => r.demo));
  S.selDefault = !want.length;                                // no runs in the link: the TAS editor shows just the WR
  let ci = 0;
  S.runs.forEach(r => r.color = r.tas ? TAS_COLOR : COLORS[ci++ % COLORS.length]);
  const vq = info.v ? "?v=" + encodeURIComponent(info.v) : "";   // this build's files, never a cached older build's
  const [mesh, edges] = await Promise.all([getPacked(`${mapDir(name)}/mesh.bin${vq}`), getBuf(`${mapDir(name)}/edges.bin${vq}`).catch(() => null)]);
  if (stale()) return;
  S.mesh = mesh; S.edges = edges; S.tex = null; S.texVq = vq;
  if (settings.textures) { await loadTextures(name); if (stale()) return; }
  buildMesh(mesh, edges); visApply();
  S.timer = (info.align || {}).timer || null; drawTimerShapes();
  // a run whose track can't be loaded is left out, not the whole map
  await Promise.all(S.runs.map(async r => { try { const T = parseTrack(await getBuf(`${mapDir(name)}/runs/${r.demo}.bin${vq}`), info.fields || undefined);
    if (stale()) return; if (T.n < 2) throw new Error(`run ${r.demo}: empty`); S.tracks[r.demo] = T; } catch (e) { console.warn(e.message); } }));
  if (stale()) return;
  S.runs = S.runs.filter(r => S.tracks[r.demo]);
  S.sel = new Set([...S.sel].filter(d => S.tracks[d]));
  refresh(true);
  const gq = (q.get("gates") || "").split(";").slice(0, MAX_GATES).map(x => gateFromList(x.split(",").map(Number))).filter(Boolean);
  // gates: from the link, else the ones this browser kept for the map
  let gl = gq;
  if (!q.has("gates")) try { gl = (JSON.parse(localStorage.getItem("sc_gates_" + name) || "[]")).map(gateFromList).filter(Boolean).slice(0, MAX_GATES); } catch (e) { gl = []; }
  S.gates = gl; S.selGate = null; S.t = 0; S.playing = false; S.loading = null;
  if (S.ref && S.gates.length) S.gates = orderGates(S.tracks[S.ref.demo], S.gates, gateSize() / 2);
  showGates();
  const cq = (q.get("cam") || "").split(",").map(Number);       // cam=x,y,z,targetx,targety,targetz (a shared view)
  const camGiven = q.has("cam") && cq.length === 6 && cq.every(isFinite);
  S.camGiven = camGiven;
  if (camGiven) { camera.position.set(cq[0], cq[1], cq[2]); controls.target.set(cq[3], cq[4], cq[5]); controls.update(); }
  // the camera opens chasing the fastest run; a link may name another run's chase / eyes (a run not on this map, or
  // "free", still opens on the fastest) or hold a view (cam=), which stays
  setFollow(q.get("follow") || "");
  if (!followed() && S.ref && !camGiven) setFollow("chase:" + S.ref.demo);
  if (!S.runs.length && !camGiven) overview(mesh);
  const tq = Number(q.get("t"));
  if (tq && isFinite(tq)) { S.t = Math.max(S.tMin, Math.min(S.tMax + 300, tq)); showScrub(); updateMarkers(); }
  const al = info.align || {};
  S.aligned = al.method === "aligned" || al.method === "button" || al.method === "zones" || al.method === "known";
  const nSG = S.runs.filter(r => !r.tas).length, hasTas = S.runs.some(r => r.tas);
  setStatus(`${name} · ${nSG} runs from Surf Gateway${hasTas ? " + TAS" : ""} · timer starts ${al.method === "known" ? `on the map's start and stop zones (${al.known} of ${al.runs} runs)` : al.method === "zones" ? `from the map's finish zone (${al.zones} of ${al.runs} runs, ±0.01 s)` : al.exact ? `on the exact start-button frames (${al.exact} of ${al.runs} runs)` : S.aligned ? "aligned across the runs (±0.02 s)"
    : "estimated (±0.15 s)"}`);
  if (S.site === "css") setStatus(`${name} · Counter-Strike: Source`);
  // the replay's clock vs the official times at the finish: a plain note where the gap shows (utopia ~0.12 s)
  const off = finishOffset(S.runs), why = off !== null && Math.abs(off) >= OFFSET_NOTE_MS
    ? `On this map the replays reach the finish about ${(Math.abs(off) / 1000).toFixed(2)} s ${off < 0 ? "before" : "after"} their official times. `
      + `That's not a mistake in the runs: the map's own timer (its start and stop buttons and zones) runs a little ${off < 0 ? "longer" : "shorter"} `
      + `than the movement the replay shows, and the server counts it. The official times in the tables are the server's.`
    : "";
  if (why) $("status").textContent += ` · replay clock ~${(Math.abs(off) / 1000).toFixed(2)} s ${off < 0 ? "short of" : "over"} official times (hover for why)`;
  if (said.length) $("status").textContent += " · " + said.join(" · ");
  $("status").title = why;
  renderKeys();
  if (S.site === "css") $("timing").textContent = "The simulator times your run itself, between ticks as KSF's timer does."; else $("timing").textContent = (why ? why + " " : "") + (S.aligned
    ? (al.method === "known"
      ? `This map's timer start and stop are known (the server's zones / buttons). Each run starts on the frame it leaves the start zone (or presses the start button) and finishes where it touches the stop zone (or presses the stop button), picked so the time between them matches its official time (${al.known} of ${al.runs} runs).`
      : al.method === "zones"
      ? `This map has its timer zones built in. Each run's finish is the frame it touches the finish zone, and its timer start is that moment minus its official time, checked against its touches of the start zone (${al.zones} of ${al.runs} runs; good to about ±0.01 s).`
      : al.method === "button"
      ? (al.exact
        ? `Each run starts on its press of the start button. For ${al.exact} of ${al.runs} runs the start and stop presses are found on the exact frames (their time between them = the official time); the others are good to about ±0.02 s.`
        : `Each run starts on its press of the start button (checked against the official times: fit ${al.rms_ms} ms), so times at one gate are good to about ±0.02 s.`)
      : `All runs were lined up on the shared start and finish (fit ${al.rms_ms} ms), so times at one gate are good to about ±0.02 s.`)
    : `The timer starts are estimated from where each demo ends (about ±0.15 s)${al.why ? ": " + al.why : ""}.`);
  if (typeof TasEditor !== "undefined") TasEditor.mapLoaded(name);
}

function overview(mesh) {                // a map without runs: the whole of it, from above one corner
  const n = new Int32Array(mesh, 0, 1)[0], v = new Float32Array(mesh, 4, n * 9), lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < v.length; i++) { const k = i % 3; if (v[i] < lo[k]) lo[k] = v[i]; if (v[i] > hi[k]) hi[k] = v[i]; }
  if (!n) return;
  const mid = lo.map((x, k) => (x + hi[k]) / 2), size = Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]);
  camera.position.set(mid[0] - size * 0.45, mid[1] - size * 0.45, mid[2] + size * 0.45); controls.target.set(...mid); controls.update();
}

// ------------------------------------------------------------------ places: match every run to the reference path
const finishMs = r => (r.open ? null : r.time_ms);
function selRuns() { return S.runs.filter(r => S.sel.has(r.demo) && S.tracks[r.demo]); }     // (while a map loads, its runs come before their tracks)

const editRun = () => selRuns().find(r => r.demo === "edit");      // the TAS editor's run, while it's open

function computeRef() {
  const runs = selRuns(), done = runs.filter(r => !r.open), from = done.length ? done : runs;   // open: a TAS edit with no finish yet
  S.ref = from.length ? from.reduce((a, b) => (a.time_ms <= b.time_ms ? a : b)) : null;
  if (!S.ref) return;
  const R = S.tracks[S.ref.demo];
  lineLength(R);                                  // distance along the reference path
  S.Lmax = R.L[R.n - 1];
  for (const r of runs) matchRun(S.tracks[r.demo], R);
}

// ------------------------------------------------------------------ drawing the runs
// the colours of a line drawn in pieces (per vertices each) that end at the given frames, by the speed gained there (gains.js)
function gainColors(T, frames, per) {
  const { rate } = gainsOf(T), out = new Float32Array(frames.length * per * 3), c = new THREE.Color();
  frames.forEach((f, k) => { c.setRGB(...gainColor(rate[f]), THREE.SRGBColorSpace); for (let j = 0; j < per; j++) c.toArray(out, (k * per + j) * 3); });
  return new THREE.BufferAttribute(out, 3);
}
function refresh(fit) {
  computeRef();
  clear(lineGroup); clear(markGroup);
  const xray = $("xray").checked;
  let b = null;
  for (const r of selRuns()) {
    const T = S.tracks[r.demo], pts = [], at = [], gain = settings.gainLines && !r.edit && !r.branch;    // (the TAS editor colours its own)
    for (let i = 1; i < T.n; i++) if (!T.jump[i]) { pts.push(T.x[i - 1], T.y[i - 1], T.z[i - 1], T.x[i], T.y[i], T.z[i]); at.push(i); }
    const g = new THREE.BufferGeometry(); g.setAttribute("position", new THREE.Float32BufferAttribute(pts, 3));
    if (gain) g.setAttribute("color", gainColors(T, at, 2));
    const line = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: gain ? 0xffffff : r.color, vertexColors: !!gain, depthTest: !xray, transparent: xray }));
    line.renderOrder = 3; line.userData.demo = r.demo; lineGroup.add(line);
    if (r.edit || r.branch) TasEditor.drawRun(r, line, xray);  // the TAS editor's runs: a tube, thicker on ramps
    {                                              // ramp contact: a strip lying on the touched face
      const on = [], tri = ribbon(T, RIBBON_W, on);
      if (tri.length) { const rg = new THREE.BufferGeometry(); rg.setAttribute("position", new THREE.Float32BufferAttribute(tri, 3));
        if (gain) rg.setAttribute("color", gainColors(T, on, 6));
        const rm = new THREE.Mesh(rg, new THREE.MeshBasicMaterial({ color: gain ? 0xffffff : r.color, vertexColors: !!gain, side: THREE.DoubleSide, depthTest: !xray,
          transparent: true, opacity: 0.9, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 }));
        rm.renderOrder = 3; rm.userData.demo = r.demo; lineGroup.add(rm); }
    }
    const tl = teleLines(T, r, xray); if (tl) lineGroup.add(tl);
    if (settings.timerMarks) for (const m of timerMarks(T, r)) lineGroup.add(timerTick(m, r));
    const mk = makePlayer(r.color); mk.userData.demo = r.demo; markGroup.add(mk);
    g.computeBoundingBox(); b = b ? b.union(g.boundingBox) : g.boundingBox.clone();
  }
  const timed = selRuns();
  S.tMax = Math.max(1, ...(timed.length ? timed : S.runs).map(r => r.time_ms));      // (none ticked: the playback stays where it is)
  S.tMin = editRun() ? Math.min(0, S.tracks.edit.t[0]) : 0;       // a TAS can be edited before its timer starts
  S.t = Math.max(S.tMin, Math.min(S.tMax + 300, S.t));
  showScrub();
  S.bounds = b;
  if (fit) fitCamera();
  renderCmp(); renderFollow(); renderRuns(); renderPlace(); renderStats(); drawGraph(); placeMarkers(); updateMarkers();
  writeHash();
}
// timer marks: a fixed mark on the line in the run's colour, a ring where the timer starts and a square where it stops
// (the player is a filled dot that moves); faint = the start is estimated
const markTex = {};
function markTexture(kind) {
  if (markTex[kind]) return markTex[kind];
  const c = document.createElement("canvas"); c.width = c.height = 32; const x = c.getContext("2d");
  x.fillStyle = "#000"; x.strokeStyle = "#fff"; x.lineWidth = 7;
  if (kind === "start") { x.beginPath(); x.arc(16, 16, 11, 0, 7); x.fill(); x.stroke(); }
  else { x.fillRect(5, 5, 22, 22); x.strokeRect(5, 5, 22, 22); }
  return (markTex[kind] = new THREE.CanvasTexture(c));
}
function timerTick(m, r) {
  const g = new THREE.BufferGeometry(); g.setAttribute("position", new THREE.Float32BufferAttribute([m.x, m.y, m.z], 3));
  const pt = new THREE.Points(g, new THREE.PointsMaterial({ color: r.color, size: 13, sizeAttenuation: false, map: markTexture(m.kind),
    transparent: true, opacity: m.exact ? 1 : 0.5, alphaTest: 0.1, depthTest: false }));
  pt.renderOrder = 5; pt.userData = { timerMark: m.kind, demo: r.demo, exact: m.exact };
  return pt;
}
// teleports: a dashed line from where the player was to where it was put, so the eye knows where the run goes on
function teleLines(T, r, xray) {
  const pairs = teleports(T); if (!pairs.length) return null;
  const pts = [];
  for (const [a, b] of pairs) pts.push(T.x[a], T.y[a], T.z[a], T.x[b], T.y[b], T.z[b]);
  const g = new THREE.BufferGeometry(); g.setAttribute("position", new THREE.Float32BufferAttribute(pts, 3));
  const ln = new THREE.LineSegments(g, new THREE.LineDashedMaterial({ color: r.color, dashSize: 60, gapSize: 45, transparent: true,
    opacity: 0.6, depthTest: !xray }));
  ln.computeLineDistances(); ln.renderOrder = 3; ln.userData = { tele: true, demo: r.demo };
  return ln;
}
function writeHash() {
  if (S.loading || !S.map) return;                    // the link belongs to the map that is on its way
  const ids = selRuns().map(r => r.demo).join(",");
  let h = `#map=${S.map}&runs=${ids}`;
  const gs = S.gates.map(g => gateToList(g, gateSize() === GATE_DFLT ? 0 : gateSize() / 2));
  if (gs.length) h += "&gates=" + gs.map(a => a.join(",")).join(";");
  keep("sc_gates_" + S.map, gs);
  h += "&follow=" + (S.follow || "free");
  if (typeof TasEditor !== "undefined") h += TasEditor.hashPart();     // the TAS editor's switch and edits
  history.replaceState(null, "", h);
}
function fitCamera() {
  if (!S.bounds) return;
  const c = S.bounds.getCenter(new THREE.Vector3()), sz = S.bounds.getSize(new THREE.Vector3()), r = Math.max(sz.x, sz.y, sz.z, 500);
  controls.target.copy(c); camera.position.set(c.x - r * 0.5, c.y - r * 0.9, c.z + r * 0.7); camera.far = r * 20; camera.updateProjectionMatrix();
}

const fmt = ms => (ms / 1000).toFixed(3);
const fmtD = ms => (ms > 0 ? "+" : ms < 0 ? "−" : "±") + Math.abs(ms / 1000).toFixed(3);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function runTitle(r) {
  const start = r.t0_method === "post-roll" ? "estimated" : r.t0_method === "button" ? "start-button press"
    : r.t0_method === "button-exact" ? "start-button press (exact frame)"
    : r.t0_method === "zones" ? "from the finish zone" : r.t0_method === "known" ? "on the start zone" : "aligned";
  if (r.edit) return `${r.name} · ${r.note}`;
  if (r.tas) return `TAS${r.note ? " · " + r.note : ""} · measured on this map's timer ${fmt(r.measured_ms)}`
    + (r.mismatch ? " (does NOT match its own time: check tas.json)" : "") + ` · timer start ${start}`;
  return `${r.player} · ${r.date} · ${r.fps} fps · timer start ${start}`;
}

// all runs on or off at once. The TAS editor's own lines keep their ticks; more runs than fit: the first ones, as when a map opens
const listed = () => S.runs.filter(r => !r.edit);
function tickAll(on) {
  if (on) for (const r of listed()) { if (S.sel.size >= MAX_RUNS) break; S.sel.add(r.demo); }
  else for (const r of listed()) S.sel.delete(r.demo);
  runsTicked();
}
function runsTicked() {
  // the followed run went with all the others: the camera follows the next one ticked
  if (S.follow && !S.sel.size) S.followNext = S.follow.split(":")[0];
  else if (S.followNext && S.sel.size) { if (!S.follow && !editing()) S.follow = `${S.followNext}:${selRuns()[0].demo}`; S.followNext = ""; }
  refresh(false); if (typeof TasEditor !== "undefined") TasEditor.drawSel();
}
function renderRuns() {
  const tb = $("runs"); tb.innerHTML = "";
  $("runcount").textContent = `${S.sel.size}/${S.runs.length}`;
  const n = listed().length, ticked = listed().filter(r => S.sel.has(r.demo)).length, full = n > 0 && (ticked === n || S.sel.size >= MAX_RUNS);
  $("allruns").checked = full; $("allruns").indeterminate = ticked > 0 && !full; $("allruns").parentNode.classList.toggle("hidden", !n);
  for (const r of S.runs) {
    const on = S.sel.has(r.demo), tr = document.createElement("tr");
    if (!on) tr.className = "off";
    tr.innerHTML = `<td><input type="checkbox" ${on ? "checked" : ""}></td><td><span class="sw" style="background:${r.color}"></span></td>
      <td class="muted">${runLabel(r)}</td><td class="name" title="${esc(runTitle(r))}">${esc(r.player)}</td>
      <td class="num">${fmt(r.time_ms)}</td><td class="num muted spd" data-d="${r.demo}"></td>`;
    tr.querySelector("input").onchange = e => {
      if (e.target.checked) { if (S.sel.size >= MAX_RUNS) { e.target.checked = false; return; } S.sel.add(r.demo); } else S.sel.delete(r.demo);
      runsTicked(); };
    tb.appendChild(tr);
  }
}

// ------------------------------------------------------------------ gates
// A click puts a gate (a rectangle) at that point, perpendicular to the run's direction there. Every run that passes
// through it gets its crossing time and speed; two gates give the exact time between them, offset-free.
function gateSize() { return Number($("gatesize").value); }
const GATE_DFLT = Number(([...$("gatesize").options].find(o => o.defaultSelected) || $("gatesize").options[0]).value);   // links leave this size out

function nearestFrame(p) {           // the nearest frame of any selected run to a 3D point
  let best = 1e30, bt = null, bi = 0;
  for (const r of selRuns()) { const T = S.tracks[r.demo];
    for (let i = 0; i < T.n; i++) { const d = (T.x[i] - p.x) ** 2 + (T.y[i] - p.y) ** 2 + (T.z[i] - p.z) ** 2; if (d < best) { best = d; bt = T; bi = i; } } }
  return best < 600 ** 2 ? [bt, bi] : null;
}
function nearestOf(T, p) {            // the nearest frame of one run to a 3D point
  let best = 1e30, bi = 0;
  for (let i = 0; i < T.n; i++) { const d = (T.x[i] - p.x) ** 2 + (T.y[i] - p.y) ** 2 + (T.z[i] - p.z) ** 2; if (d < best) { best = d; bi = i; } }
  return bi;
}
// is a point of a line, d from the camera, hidden behind the map?
function behindMap(p, d) {
  raycaster.set(camera.position, p.clone().sub(camera.position).normalize());
  const hit = raycaster.intersectObjects(mapGroup.children.filter(o => o.isMesh && o.userData.pick && o.visible && !(o.material.transparent && o.material.opacity < 0.9)), false)[0];
  return !!hit && hit.distance < d - 40;
}
// left click: the clicked run's player jumps to that spot (playback time = when it was there; the other runs move to
// where they were at that same moment of the timer). Right click: a gate there
function clickView(e, right) {
  const rc = renderer.domElement.getBoundingClientRect();
  raycaster.setFromCamera({ x: ((e.clientX - rc.left) / rc.width) * 2 - 1, y: -((e.clientY - rc.top) / rc.height) * 2 + 1 }, camera);
  const camD = S.follow ? 300 : camera.position.distanceTo(controls.target);
  raycaster.params.Line.threshold = Math.max(4, camD / 120);
  if (right) {                          // right-click a gate's number: remove that gate
    const lh = raycaster.intersectObjects(placeGroup.visible ? placeGroup.children.filter(o => o.isSprite) : [], false);
    if (lh.length) { removeGate(lh[0].object.userData.gate); return; }
    if (editing()) return;              // there the right button bends the line
  } else {                              // left-click a gate's number: select it (then drag to move / resize)
    const lh = raycaster.intersectObjects(placeGroup.visible ? placeGroup.children.filter(o => o.isSprite) : [], false);
    if (lh.length) { selectGate(S.gates[lh[0].object.userData.gate]); return; }
    if (S.selGate) selectGate(null);
  }
  if (!right && typeof TasEditor !== "undefined" && TasEditor.aiming()) {      // the editor asked for a ramp: only the map counts
    const hit = raycaster.intersectObjects(mapGroup.children.filter(o => o.isMesh && o.userData.pick && o.visible), false)[0];
    TasEditor.aimAt(hit || null, raycaster.ray.direction);
    return;
  }
  if (editing()) {                      // the edited run's segment there; or, clear of it, another run's numbers there
    const hit = TasEditor.pick(e.clientX, e.clientY), i = hit && hit.i;
    if (!hit) { TasEditor.clickGate(e); return; }
    if (hit.demo !== "edit") { TasEditor.read(hit.demo, i); return; }
    S.camRun = "edit"; S.camPrev = null; setFollow(""); seek(S.tracks.edit.t[i]); TasEditor.clicked("edit", e);
    return;
  }
  const lines = lineGroup.children.filter(o => o.isLineSegments && !o.userData.tele);
  const hits = raycaster.intersectObjects([...lines, ...mapGroup.children.filter(o => o.isMesh && o.userData.pick && o.visible)], false);
  if (!hits.length) return;
  const h = hits[0], run = h.object.userData.demo !== undefined ? S.tracks[h.object.userData.demo] : null;
  const f = run ? [run, nearestOf(run, h.point)] : nearestFrame(h.point);
  if (!f) return;
  if (right) addGate(gateAtFrame(f[0], f[1]));
  else {                                // the free camera moves along with the clicked run from here (no jump now)
    S.camRun = Object.keys(S.tracks).find(k => S.tracks[k] === f[0]) || null; S.camPrev = null;
    seek(f[0].t[f[1]]);
  }
}
const showScrub = () => { $("scrub").value = Math.round((S.t - S.tMin) / (S.tMax + 300 - S.tMin) * 1000); };
function seek(t) {
  S.t = Math.max(S.tMin, Math.min(S.tMax + 300, t)); S.fYaw = null;
  showScrub(); updateMarkers();
}
function gateAtProg(s) {             // from the graphs: the reference's frame at distance s along the route
  const R = S.tracks[S.ref.demo]; let i = 0;
  while (i < R.n - 1 && R.L[i] < s) i++;
  return gateAtFrame(R, i);
}
function addGate(g) {                 // as many as wanted (up to MAX_GATES); kept in route order (the fastest run's)
  if (S.gates.length >= MAX_GATES) { setStatus(`at most ${MAX_GATES} gates`); return; }
  S.gates = S.ref ? orderGates(S.tracks[S.ref.demo], [...S.gates, g], gateSize() / 2) : [...S.gates, g];
  showGates();
}
function removeGate(k) { if (S.gates[k] === S.selGate) S.selGate = null; S.gates.splice(k, 1); showGates(); }
function selectGate(g) { S.selGate = g || null; placeMarkers(); renderPlace(); renderSplits(); }
function setGate(old, g) {             // replace a gate (dragged / resized), keeping it selected
  const k = S.gates.indexOf(old); if (k < 0) return;
  S.gates[k] = g; if (S.selGate === old) S.selGate = g;
}
function gatesChanged() {              // after an edit: route order, stats, graphs, link
  if (S.ref) S.gates = orderGates(S.tracks[S.ref.demo], S.gates, gateSize() / 2);
  showGates();
}
// dragging the selected gate: inside = move it in its plane, an edge dot = that edge (resize), Shift = along the route
let gdrag = null;
function viewRay(e) {
  const rc = renderer.domElement.getBoundingClientRect();
  raycaster.setFromCamera({ x: ((e.clientX - rc.left) / rc.width) * 2 - 1, y: -((e.clientY - rc.top) / rc.height) * 2 + 1 }, camera);
  return raycaster.ray.clone();
}
function gateHandles(g) {              // [kind, point] for the edge dots
  const [hu, hv] = gateHalf(g, gateSize() / 2), at = (d, k) => g.p.map((x, i) => x + d[i] * k);
  return [["u+", at(g.u, hu)], ["u-", at(g.u, -hu)], ["v+", at(g.v, hv)], ["v-", at(g.v, -hv)]];
}
const gatePlane = g => new THREE.Plane().setFromNormalAndCoplanarPoint(new THREE.Vector3(...g.n), new THREE.Vector3(...g.p));
function inPlane(g, hit) {             // a point -> [du, dv] in the gate's own axes from its centre
  const r = [hit.x - g.p[0], hit.y - g.p[1], hit.z - g.p[2]];
  return [r[0] * g.u[0] + r[1] * g.u[1] + r[2] * g.u[2], r[0] * g.v[0] + r[1] * g.v[1] + r[2] * g.v[2]];
}
function gatePick(e) {                 // what of the selected gate is under the mouse: an edge, "move", or null
  const g = S.selGate; if (!g || !placeGroup.visible) return null;     // (the TAS editor hides them where it has its own)
  const rc = renderer.domElement.getBoundingClientRect();
  for (const [kind, p] of gateHandles(g)) {
    const v = new THREE.Vector3(...p).project(camera);
    if (v.z < 1 && Math.hypot((v.x + 1) / 2 * rc.width + rc.left - e.clientX, (1 - v.y) / 2 * rc.height + rc.top - e.clientY) < 11) return kind;
  }
  const hit = viewRay(e).intersectPlane(gatePlane(g), new THREE.Vector3());
  if (!hit) return null;
  const [du, dv] = inPlane(g, hit), [hu, hv] = gateHalf(g, gateSize() / 2);
  return Math.abs(du) <= hu && Math.abs(dv) <= hv ? "move" : null;
}
function gateDragAt(e) {               // the drag so far, in the gate's own terms: [du, dv] in its plane, or [dn]
  const g = gdrag.g0, ray = viewRay(e);
  if (gdrag.kind === "n") {            // the point on the gate's normal line nearest the mouse ray
    const N = new THREE.Vector3(...g.n), w = new THREE.Vector3(...g.p).sub(ray.origin), b = N.dot(ray.direction);
    if (1 - b * b < 1e-4) return null;
    return [(b * ray.direction.dot(w) - N.dot(w)) / (1 - b * b)];
  }
  const hit = ray.intersectPlane(gatePlane(g), new THREE.Vector3());
  return hit ? inPlane(g, hit) : null;
}
function initGateDrag() {
  const cv = renderer.domElement;
  // capture on the view, before the camera's own drag handlers see the press
  $("view").addEventListener("pointerdown", e => {
    if (e.button !== 0 || e.target !== cv) return;
    let kind = gatePick(e); if (!kind) return;
    if (kind === "move" && e.shiftKey) kind = "n";
    gdrag = { kind, g0: S.selGate, cur: S.selGate };
    const a = gateDragAt(e); if (!a) { gdrag = null; return; }
    gdrag.a0 = a;
    e.stopPropagation(); e.preventDefault();
  }, true);
  addEventListener("pointermove", e => {
    if (!gdrag) {                      // hovering the selected gate: show what a drag would do
      if (S.selGate && e.target === cv) { const k = gatePick(e);
        cv.style.cursor = !k ? "" : k === "move" ? (e.shiftKey ? "ns-resize" : "move") : "crosshair"; }
      return;
    }
    const a = gateDragAt(e); if (!a) return;
    const g = gateEdit(gdrag.g0, gateSize() / 2, gdrag.kind, a.map((v, i) => v - gdrag.a0[i]));
    setGate(gdrag.cur, g); gdrag.cur = g; placeMarkers();
  });
  addEventListener("pointerup", () => { if (!gdrag) return; gdrag = null; gatesChanged(); });
  addEventListener("pointercancel", () => { if (!gdrag) return; setGate(gdrag.cur, gdrag.g0); gdrag = null; gatesChanged(); });
}
function gateLabel(k, sel) {                // a number floating above the gate, always readable
  const c = document.createElement("canvas"); c.width = c.height = 64; const x = c.getContext("2d");
  x.fillStyle = "rgba(14,17,22,.85)"; x.beginPath(); x.arc(32, 32, 28, 0, 7); x.fill();
  x.strokeStyle = sel ? "#4dd2ff" : "#ffd23f"; x.lineWidth = 4; x.stroke();
  x.fillStyle = "#fff"; x.font = "bold 34px system-ui, sans-serif"; x.textAlign = "center"; x.textBaseline = "middle"; x.fillText(String(k + 1), 32, 34);
  const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(c), depthTest: false, sizeAttenuation: false }));
  sp.scale.set(0.045, 0.045, 1); sp.renderOrder = 6; return sp;
}
function showGates() { renderPlace(); renderStats(); placeMarkers(); drawGraph(); writeHash(); }
function placeMarkers() {
  clear(placeGroup);
  const half = gateSize() / 2;
  S.gates.forEach((g, k) => {
    const sel = g === S.selGate, col = sel ? 0x4dd2ff : 0xffd23f, [hu, hv] = gateHalf(g, half);
    const m = new THREE.Matrix4().makeBasis(new THREE.Vector3(...g.u), new THREE.Vector3(...g.v), new THREE.Vector3(...g.n)).setPosition(...g.p);
    const pg = new THREE.PlaneGeometry(2 * hu, 2 * hv);
    const plane = new THREE.Mesh(pg, new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: sel ? 0.2 : 0.13, side: THREE.DoubleSide, depthWrite: false }));
    const frame = new THREE.LineSegments(new THREE.EdgesGeometry(pg), new THREE.LineBasicMaterial({ color: col, depthTest: !sel }));
    for (const o of [plane, frame]) { o.applyMatrix4(m); o.renderOrder = 4; placeGroup.add(o); }
    const lab = gateLabel(k, sel); lab.position.set(g.p[0] + g.v[0] * hv, g.p[1] + g.v[1] * hv, g.p[2] + g.v[2] * hv);
    lab.userData.gate = k; placeGroup.add(lab);
    if (sel) {                         // the edge dots to drag
      const hg = new THREE.BufferGeometry(); hg.setAttribute("position", new THREE.Float32BufferAttribute(gateHandles(g).flatMap(h => h[1]), 3));
      const dots = new THREE.Points(hg, new THREE.PointsMaterial({ color: 0x4dd2ff, size: 12, sizeAttenuation: false, map: dotTex,
        transparent: true, alphaTest: 0.5, depthTest: false }));
      dots.renderOrder = 6; placeGroup.add(dots);
    }
    for (const r of selRuns()) { const c = crossing(S.tracks[r.demo], g, gateSize() / 2); if (!c) continue;
      const mk = new THREE.Mesh(new THREE.OctahedronGeometry(9), new THREE.MeshBasicMaterial({ color: r.color, depthTest: false }));
      mk.position.set(c.x, c.y, c.z); mk.renderOrder = 5; placeGroup.add(mk); }
  });
}
function renderPlace() {
  $("gatefold").classList.toggle("viewonly", !S.gates.length);     // the TAS editor shows them only when there are any
  const el = $("place");
  const help = (matchMedia("(any-pointer: coarse)").matches ? "<b>Touch:</b> hold a finger on a line for a gate, tap to jump there.<br>" : "") + `<b>Right-click</b> a line or the map to add a gate across the run, as many as you like; they slice every run
    into segments (start → 1 → 2 → … → finish), with stats for each below. Right-click a gate's number (or ×) to remove it.
    <b>Left-click</b> a line to jump that run's player there (the others to the same moment); left-click a gate's number to
    move or resize that gate. The graphs work the same way.
    WASD flies the camera.`;
  if (S.gates.length && !S.ref) {
    el.innerHTML = `<div class="hint">${S.gates.length} gate${S.gates.length > 1 ? "s" : ""} on this map. Tick a run to see its times. <button id="gclear" style="padding:0 6px">clear</button></div>`;
    $("gclear").onclick = () => { S.gates = []; S.selGate = null; showGates(); };
    return;
  }
  if (!S.gates.length || !S.ref) { el.innerHTML = `<div class="hint">${help}</div>`; return; }
  if (S.selGate && !S.gates.includes(S.selGate)) S.selGate = null;
  const C = cmpRun(), runs = selRuns(), half = gateSize() / 2, CT = S.tracks[C.demo];
  let h = `<table><tr><th>gate</th><th title="${esc(runName(C))}'s time there (the time-gap-to run)">${esc(runName(C))}</th><th title="runs through it">runs</th>
    <th><button id="gclear" title="remove all gates" style="padding:0 6px">clear</button></th></tr>`;
  S.gates.forEach((g, k) => {
    const c = crossing(CT, g, half), n = runs.filter(r => crossing(S.tracks[r.demo], g, half)).length;
    h += `<tr><td><span class="gnum${g === S.selGate ? " sel" : ""}" data-k="${k}" style="cursor:pointer" title="select gate ${k + 1} (move / resize it)">${k + 1}</span></td><td class="num ${c ? "" : "muted"}">${c ? fmt(c.t) : "missed"}</td>
      <td class="num ${n < runs.length ? "pos" : ""}">${n}/${runs.length}</td>
      <td style="text-align:right"><button class="gx" data-k="${k}" title="remove gate ${k + 1}" style="padding:0 6px">×</button></td></tr>`;
  });
  h += `</table>`;
  const sk = S.gates.indexOf(S.selGate);
  if (sk >= 0) { const [hu, hv] = gateHalf(S.selGate, half);
    h += `<div id="gedit"><b>gate ${sk + 1}</b> width <input type="number" id="gw" min="32" max="40000" step="10" value="${Math.round(2 * hu)}">
      height <input type="number" id="gh" min="32" max="40000" step="10" value="${Math.round(2 * hv)}"> u
      <button id="gdone" style="padding:0 6px">done</button>
      <div class="hint">Drag inside the gate to move it, an edge dot to resize, <kbd>Shift</kbd>+drag to slide it along the route.</div></div>`; }
  h += `<div class="hint" style="margin-top:6px">Segment times are in the stats panel below. "missed" = the run doesn't
    pass through that gate (another line, or the gate is too small).</div><div class="hint" style="margin-top:6px">${help}</div>`;
  el.innerHTML = h;
  el.querySelectorAll(".gx").forEach(b => b.onclick = () => removeGate(Number(b.dataset.k)));
  $("gclear").onclick = () => { S.gates = []; S.selGate = null; showGates(); };
  el.querySelectorAll(".gnum[data-k]").forEach(b => b.onclick = () => { const g = S.gates[Number(b.dataset.k)]; selectGate(g === S.selGate ? null : g); });
  if (sk >= 0) {
    // applied after the click or Tab that left the box: the list is drawn again, and what they went to must still be there
    const size = (id, i) => $(id).onchange = e => { const v = Number(e.target.value), g0 = S.selGate; if (v > 0) afterPress(() => resize1(i, v, g0)); };
    const resize1 = (i, v, g) => { if (!S.gates.includes(g)) return;
      const [hu, hv] = gateHalf(g, half), n = Object.assign({}, g, { hu, hv });
      if (i === 0) n.hu = Math.max(GATE_MIN, Math.min(v / 2, 20000)); else n.hv = Math.max(GATE_MIN, Math.min(v / 2, 20000));
      setGate(g, n);
      const at = document.activeElement && document.activeElement.id; gatesChanged();
      if (at === "gw" || at === "gh") { $(at) && $(at).focus(); } };
    size("gw", 0); size("gh", 1);
    $("gdone").onclick = () => selectGate(null);
  }
}

let pressed = false;                      // a mouse button or finger is down
for (const [t, on] of [["pointerdown", true], ["pointerup", false], ["pointercancel", false]]) addEventListener(t, () => { pressed = on; }, true);
function afterPress(fn) { if (pressed) addEventListener("pointerup", () => setTimeout(fn, 0), { once: true }); else setTimeout(fn, 0); }

// ------------------------------------------------------------------ playback
let lastFrame = performance.now();
function tick() {
  const now = performance.now(), dt = now - lastFrame; lastFrame = now;
  if (S.playing) { S.t += dt * Number($("rate").value); if (S.t >= S.tMax + 300) { S.t = S.tMax + 300; S.playing = false; $("play").textContent = "▶"; }
    showScrub(); updateMarkers(); }
}
function moveState(fl) {
  return (fl & F_DUCKED ? "ducked · " : "") + (fl & F_CONTACT ? "on a ramp" : fl & F_GROUND ? "on the ground" : "in the air");
}
function renderKeys() {                // the input panel: the followed run's keys, else the fastest selected run's
  const el = $("keys"); if (!el) return;
  const f = followed(), r = f ? f[1] : editRun() || S.ref, T = r && S.tracks[r.demo];
  if (el.classList.contains("hidden") || !T) { el.innerHTML = ""; return; }
  const a = atTime(T, S.t), fl = T.flags[a.i];
  const k = (label, bit, wide) => `<span class="k${wide ? " wide" : ""}${fl & bit ? " on" : ""}">${label}</span>`;
  el.innerHTML = `<button class="boxx" data-hide="keys" title="Hide (the keys button under the view brings it back)">×</button><div class="kname"><span class="sw" style="background:${r.color}"></span> ${esc(runName(r))}</div>`
    + `<div class="krow">${k("W", F_FORWARD)}</div><div class="krow">${k("A", F_LEFT)}${k("S", F_BACK)}${k("D", F_RIGHT)}</div>`
    + `<div class="krow">${k("JUMP", F_JUMP, 1)}${k("DUCK", F_DUCK, 1)}</div><div class="kstate">${moveState(fl)}</div>`;
  layoutView();
}
// what lies over the view: the status under the buttons where both don't fit side by side, the keys under the status, and
// the "now" table beside the keys when it would reach them, as many rows as there is room for
function layoutView() {
  const view = $("view"), tl = $("topleft"), keys = $("keys"), live = $("live"), btns = $("viewbtns"); if (!tl) return;
  const w = view.clientWidth, h = view.clientHeight, app = $("app"), hud = app.classList.contains("tehud");
  app.classList.toggle("narrow", w < 860);
  const under = w < 1000 && !hud, bh = btns.offsetTop + btns.offsetHeight;
  tl.style.top = under ? bh + 6 + "px" : ""; tl.style.maxWidth = under ? "calc(100% - 20px)" : "";
  keys.style.top = tl.offsetTop + tl.offsetHeight + 6 + "px";
  if (live.classList.contains("hidden")) return;
  const kb = keys.offsetHeight ? keys.offsetTop + keys.offsetHeight : 0;
  live.style.left = ""; live.style.maxHeight = "";
  const beside = kb && kb + 6 > live.offsetTop;
  live.style.left = beside ? keys.offsetLeft + keys.offsetWidth + 6 + "px" : "";
  live.style.maxHeight = Math.max(40, h - 16 - Math.max(bh, tl.offsetTop + tl.offsetHeight)) + "px";
}
function renderLive() {                // every run's state at the playback time
  const el = $("live"); if (!el || el.classList.contains("hidden")) return;
  const f0 = v => Math.round(v).toLocaleString("en");
  let h = `<table><tr><th>${fmt(Math.max(0, S.t))} s</th><th>speed</th><th>3D</th><th>z</th><th>vz</th>
    <th title="as a speed: sqrt(3D speed² + 1600 (z − the map's lowest point)); speed and height trade 1:1 in it">energy</th></tr>`;
  for (const r of selRuns()) {
    const a = atTime(S.tracks[r.demo], S.t), s3 = Math.hypot(a.speed, a.vz);
    h += `<tr><td><span class="sw" style="background:${r.color}"></span> ${esc(runName(r))}</td><td>${f0(a.speed)}</td><td>${f0(s3)}</td>
      <td>${f0(a.z)}</td><td>${f0(a.vz)}</td><td>${f0(energySpeed(a.speed, a.vz, a.z, S.datum))}</td></tr>`;
  }
  el.innerHTML = h + "</table>";
}
// free camera moving along with the players (settings: camera): camera and pivot shift by the run's movement, so
// the view keeps its distance and angle; the run last left-clicked, else the fastest
const settings = Object.assign({ camFollow: true, timerMarks: true, timerZones: true, camLook: true, flySpeed: "auto", textures: false }, stored("sc_settings", {}));
const editing = () => $("app").classList.contains("editing");     // the TAS editor is open: its camera stays where you put it
function carryCam() {
  if (S.follow || !settings.camFollow || editing()) { S.camPrev = null; return; }
  const id = S.camRun && S.tracks[S.camRun] && selRuns().some(r => String(r.demo) === String(S.camRun)) ? S.camRun
    : S.ref ? String(S.ref.demo) : null;
  if (!id) return;
  const a = atTime(S.tracks[id], S.t), c = camCarry(S.camPrev, id, [a.x, a.y, a.z]);
  S.camPrev = c.prev;
  if (c.shift) { const v = new THREE.Vector3(...c.shift); camera.position.add(v); controls.target.add(v); }
}
function updateMarkers() {
  $("clock").textContent = fmt(Math.max(0, S.t));
  carryCam();
  renderLive();
  if (typeof TasEditor !== "undefined") TasEditor.hud();
  renderKeys();
  if (S.follow && followed()) followCam(0);       // the HUD and the chase view at once, not only on the next frame
  for (const m of markGroup.children) { const T = S.tracks[m.userData.demo]; const a = atTime(T, S.t); m.position.set(a.x, a.y, a.z);
    const duck = (T.flags[a.i] & F_DUCKED) !== 0;                   // the short hull (the engine's duck rules)
    for (const b of m.userData.body) b.scale.z = duck ? HULL_H_DUCK / HULL_H : 1;
    const c = document.querySelector(`.spd[data-d="${m.userData.demo}"]`); if (c) c.textContent = Math.round(a.speed); }
  drawGraph();
}

// ------------------------------------------------------------------ WASD: fly the free camera (noclip)
// W/S along the view, A/D sideways, E/Q up/down, Shift = 4x faster. Moving leaves a follow camera where it is
const held = new Set();
const FLY_KEYS = ["KeyW", "KeyA", "KeyS", "KeyD", "KeyQ", "KeyE"];
const LOOK_MIN_R = 400;                 // turn in place: the orbit target stays at least this far ahead
function fly(dt) {
  if (!FLY_KEYS.some(k => held.has(k))) return;
  if (S.follow) setFollow("");
  const f = new THREE.Vector3(); camera.getWorldDirection(f);
  const r = new THREE.Vector3().crossVectors(f, camera.up).normalize(), v = new THREE.Vector3();
  if (held.has("KeyW")) v.add(f); if (held.has("KeyS")) v.sub(f);
  if (held.has("KeyD")) v.add(r); if (held.has("KeyA")) v.sub(r);
  if (held.has("KeyE")) v.z += 1; if (held.has("KeyQ")) v.z -= 1;
  if (!v.lengthSq()) return;
  const span = S.bounds ? Math.max(S.bounds.max.x - S.bounds.min.x, S.bounds.max.y - S.bounds.min.y) : 0;
  v.normalize().multiplyScalar(flySpeed(settings.flySpeed, span) * (held.has("ShiftLeft") || held.has("ShiftRight") ? 4 : 1) * Math.min(dt, 100) / 1000);
  camera.position.add(v); controls.target.add(v);
}

// ------------------------------------------------------------------ follow cameras
function followed() {                  // [mode, run] or null
  if (!S.follow) return null;
  const [mode, id] = S.follow.split(":"), r = selRuns().find(x => String(x.demo) === id);
  return r && (mode === "chase" || mode === "eyes") ? [mode, r] : null;
}
function setFollow(v) {
  const was = S.follow;
  S.follow = v; S.fYaw = null; S.camPrev = null;
  const f = followed();
  if (!f) {
    S.follow = ""; controls.enabled = true; camera.fov = 60; camera.updateProjectionMatrix();
    if (was) {                                        // the free camera goes on looking the same way, to where the run was
      const d = new THREE.Vector3(); camera.getWorldDirection(d);
      controls.target.copy(camera.position).addScaledVector(d, was.startsWith("eyes") ? LOOK_MIN_R : Math.max(S.fDist, 100));
    }
  } else { controls.enabled = false; if (S.tracks[f[1].demo]) followCam(0); }
  for (const m of markGroup.children) m.visible = !(f && f[0] === "eyes" && m.userData.demo === f[1].demo);
  $("fmode").value = f ? f[0] : ""; if (f) $("frun").value = String(f[1].demo);
  $("frun").classList.toggle("hidden", !f);
  const eyes = !!f && f[0] === "eyes"; $("eyesbtn").classList.toggle("on", eyes); $("eyesbtn").setAttribute("aria-pressed", eyes);
  if (!eyes) S.eyesBack = null;
  writeHash();
}
// the eyes button: the followed run's eyes (else the edited run's, else the fastest's), and back to the camera as it was
function toggleEyes() {
  const f = followed(), r = f ? f[1] : editRun() || S.ref;
  if (f && f[0] === "eyes") {
    const b = S.eyesBack;
    setFollow(b ? b.follow : "");
    if (b && !followed()) { camera.position.copy(b.pos); controls.target.copy(b.target); controls.update(); writeHash(); }
  } else if (r && S.tracks[r.demo]) {
    const b = { follow: S.follow || "", pos: camera.position.clone(), target: controls.target.clone() };
    setFollow(`eyes:${r.demo}`); S.eyesBack = b;
  }
}
function renderFollow() {
  // the camera: a mode (free / chase / eyes) and, for chase and eyes, whose run
  $("frun").innerHTML = selRuns().map(r => `<option value="${r.demo}">${esc(runName(r))}</option>`).join("");
  if (S.follow && !followed()) setFollow(""); else setFollow(S.follow);
}
function followCam(dt) {
  const f = followed();
  if (!f) { setFollow(""); return; }
  const [mode, r] = f, T = S.tracks[r.demo], a = atTime(T, S.t);
  let pose;
  if (mode === "eyes") {
    pose = eyesPose(T, S.t, S.eye);
    const vf = 2 * Math.atan(Math.tan(Math.PI / 4) / camera.aspect) * 180 / Math.PI;   // the game's 90 deg horizontal
    if (Math.abs(camera.fov - vf) > 0.01) { camera.fov = vf; camera.updateProjectionMatrix(); }
  } else {
    const want = travelYaw(T, S.t);
    // smooth the turn on the run's clock (paused / scrubbing: snap), so strafe wobble doesn't shake the view
    if (S.fYaw === null || !S.playing) S.fYaw = want;
    else S.fYaw += angDiff(want, S.fYaw) * (1 - Math.exp(-dt * Number($("rate").value) / 180));
    pose = chasePose([a.x, a.y, a.z], S.fYaw + S.fYawOff, S.fDist, S.fElev);
    if (camera.fov !== 60) { camera.fov = 60; camera.updateProjectionMatrix(); }
  }
  camera.position.set(...pose.cam); camera.lookAt(...pose.target);
}

// ------------------------------------------------------------------ comparison run (gap graph + gate table)
function cmpRun() {                    // the chosen run, else the fastest selected
  const runs = selRuns();
  return runs.find(r => String(r.demo) === S.cmp) || S.ref;
}
function renderCmp() {
  const el = $("cmp"), runs = selRuns();
  el.innerHTML = `<option value="">fastest (${S.ref ? esc(S.ref.player) : "–"})</option>` +
    runs.map(r => `<option value="${esc(r.demo)}">${esc(runLabel(r))} ${esc(r.player)}</option>`).join("");
  if (!runs.some(r => String(r.demo) === S.cmp)) S.cmp = "";
  el.value = S.cmp || "";
  $("cmp2").innerHTML = el.innerHTML; $("cmp2").value = el.value;     // the same choice, in the stats panel
}

// ------------------------------------------------------------------ stats per run (whole run, or gate A -> B)
function renderStats() {
  const el = $("stats"); if (!el) return;
  const pct = v => (v === null || v === undefined ? "–" : Math.round(v * 100) + "%");
  const sw = r => `<td><span class="sw" style="background:${r.color}"></span> ${esc(runName(r))}</td>`;
  const C = cmpRun(), half = gateSize() / 2, runs = selRuns();
  let h = `<tr><th>run</th><th>time</th><th title="time against ${esc(C ? runName(C) : "")} (the time-gap-to run)">vs ${C ? esc(runName(C)) : ""}</th>
    <th title="3D path length; 1 u = 1 inch">distance</th><th>avg speed</th><th>top speed</th>
    <th title="air strafing: of the air frames where the view turns, the share with only the matching key (A turning left, D turning right)">sync</th></tr>`;
  const segs = new Map(runs.map(r => [r, segments(S.tracks[r.demo], S.gates, half, finishMs(r))]));
  const n = S.gates.length;
  const name = k => n === 0 ? "whole run (timer start to finish)" : `${k === 0 ? "start" : "gate " + k} → ${k === n ? "finish" : "gate " + (k + 1)}`;
  const section = (title, win) => {
    h += `<tr class="sec"><td colspan="7">${title}</td></tr>`;
    const cw = C ? win(C) : null;
    for (const r of runs) {
      const w = win(r);
      if (!w) { h += `<tr>${sw(r)}<td class="muted" colspan="6">${r.open ? "no finish yet, or missed a gate" : "missed a gate"}</td></tr>`; continue; }
      const st = runStats(S.tracks[r.demo], w[0], w[1]);
      const d = r === C ? "ref" : cw ? fmtD((w[1] - w[0]) - (cw[1] - cw[0])) : "";
      const cls = d.startsWith("+") ? "pos" : d.startsWith("−") ? "neg" : "muted";
      h += `<tr>${sw(r)}<td class="num">${fmt(st.time)}</td><td class="num ${cls}">${d}</td>
        <td class="num" title="${(st.distance * 0.0254).toFixed(0)} m">${Math.round(st.distance).toLocaleString("en")} u</td>
        <td class="num">${Math.round(st.avg)}</td><td class="num">${Math.round(st.max)}</td><td class="num">${pct(st.sync)}</td></tr>`;
    }
  };
  if (n) section("whole run (timer start to finish)", r => (r.open ? null : [0, r.time_ms]));
  for (let k = 0; k <= n; k++) section(name(k), r => segs.get(r)[k]);
  el.innerHTML = h;
  renderSplits(); renderRamps();
}

// ------------------------------------------------------------------ splits: segments down, runs across
// The details table has a block of rows per segment, which is hard to compare with many gates. This grid has one row per
// segment and one column per run, each cell tinted by its gap (green = faster than the time-gap-to run, red = slower), the
// fastest run in each row underlined in gold, and a "best" column at the end.
const splitPrefs = Object.assign({ view: "splits", mode: "seg-d" }, stored("sc_splits", {}));
function renderSplits() {
  const el = $("splits"); if (!el) return;
  const [mode, show] = splitPrefs.mode.split("-");
  const C = cmpRun(), half = gateSize() / 2, runs = selRuns(), n = S.gates.length;
  if (!runs.length || !C) { el.innerHTML = ""; $("splitshint").textContent = ""; return; }
  const ci = runs.indexOf(C);
  const grid = splitGrid(runs.map(r => boundaries(S.tracks[r.demo], S.gates, half, finishMs(r))), ci, mode);
  const sk = S.gates.indexOf(S.selGate);
  const gn = k => `<span class="gnum${k === sk ? " sel" : ""}" data-k="${k}" title="select gate ${k + 1} (move / resize it)">${k + 1}</span>`;
  const label = k => mode === "gate" ? (k < n ? gn(k) : "finish")
    : k > n ? "whole run" : `${k === 0 ? "start" : gn(k - 1)} → ${k === n ? "finish" : gn(k)}`;
  const touches = k => sk >= 0 && (mode === "gate" ? k === sk : k === sk || k === sk + 1);
  const heat = d => {                    // tint by the gap: faint under 0.05 s, full from about 0.5 s
    if (!d) return "";
    const a = (0.1 + 0.35 * Math.min(1, Math.sqrt(Math.abs(d) / 500))).toFixed(2);
    return d < 0 ? `background:rgba(63,220,122,${a})` : `background:rgba(255,107,107,${a})`;
  };
  let h = `<thead><tr><th>${mode === "gate" ? "at gate" : "segment"}</th>` + runs.map((r, i) =>
    `<th class="${i === ci ? "ref" : ""}" title="${esc(runLabel(r))} ${esc(runName(r))} · ${fmt(r.time_ms)}${i === ci ? " · the time-gap-to run" : ""}"><span class="sw" style="background:${r.color}"></span> ${esc(runName(r))}</th>`).join("")
    + `<th title="the fastest run in each row">best</th></tr></thead><tbody>`;
  grid.rows.forEach((row, k) => {
    const tot = mode !== "gate" && k > n;
    h += `<tr class="${tot ? "tot" : ""}"><th class="${touches(k) ? "sel" : ""}">${label(k)}</th>`;
    row.cells.forEach((c, i) => {
      const r = runs[i];
      if (!c && r.open && (mode === "gate" ? k === n : k >= n)) { h += `<td class="miss" title="${esc(runName(r))} doesn't reach the finish">no finish</td>`; return; }
      if (!c) { h += `<td class="miss" title="${esc(runName(r))} missed a gate here (another line, or the gate is too small)">missed</td>`; return; }
      const isRef = i === ci, txt = show === "v" || isRef ? fmt(c.v) : c.d === null ? "–" : fmtD(c.d);
      const tip = `${esc(runName(r))}: ${fmt(c.v)} s${isRef ? " (the time-gap-to run)" : c.d === null ? "" : `, ${fmtD(c.d)} against ${esc(runName(C))}`}`;
      const cls = [isRef ? "ref" : "", row.best === i && runs.length > 1 ? "best" : ""].join(" ").trim();
      h += `<td class="${cls}" style="${isRef ? "" : heat(c.d)}" title="${tip}">${txt}</td>`;
    });
    const b = row.best >= 0 ? runs[row.best] : null;
    h += `<td class="bcol" title="${b ? esc(runName(b)) : ""}">${b ? `<span class="sw" style="background:${b.color}"></span> ${fmt(row.cells[row.best].v)}` : "–"}</td></tr>`;
  });
  if (mode !== "gate" && n && grid.sumBest !== null)
    h += `<tr><th title="every segment's best time added up: the run you'd get from the best of each">sum of best</th>${runs.map(() => "<td></td>").join("")}<td class="bcol">${fmt(grid.sumBest)}</td></tr>`;
  el.innerHTML = h + "</tbody>";
  el.querySelectorAll(".gnum[data-k]").forEach(b => b.onclick = () => { const g = S.gates[Number(b.dataset.k)]; selectGate(g === S.selGate ? null : g); });
  $("splitshint").innerHTML = n ? `${show === "v" ? "Times" : "Gaps"} against <b>${esc(runName(C))}</b>; green = faster, red = slower, <span style="box-shadow:inset 0 -2px 0 #ffd23f">gold underline</span> = fastest in that row.${mode === "gate" ? " At a gate: on each run's own timer." : ""}`
    : editing() ? "" : "Right-click a line or the map to add gates: each segment between them gets its own row here.";
}
function initSplits() {
  const box = $("statsbox"), apply = () => {
    box.className = "v" + splitPrefs.view;
    for (const b of document.querySelectorAll("#statshead [data-sv]")) b.classList.toggle("on", b.dataset.sv === splitPrefs.view);
    $("splitmode").style.display = splitPrefs.view === "splits" ? "" : "none"; $("ramprun").style.display = splitPrefs.view === "ramps" ? "" : "none";
    $("splitmode").value = splitPrefs.mode;
    keep("sc_splits", splitPrefs);
  };
  if (!["seg-d", "seg-v", "gate-d", "gate-v"].includes(splitPrefs.mode)) splitPrefs.mode = "seg-d";
  if (!["splits", "details", "ramps"].includes(splitPrefs.view)) splitPrefs.view = "splits";
  for (const b of document.querySelectorAll("#statshead [data-sv]")) b.onclick = () => { splitPrefs.view = b.dataset.sv; apply(); renderStats(); };
  $("splitmode").onchange = e => { splitPrefs.mode = e.target.value; apply(); renderSplits(); };
  apply(); initRamps();
}

// ------------------------------------------------------------------ graphs: speed by place, gap by place
function canvas2d(cv) {
  const w = cv.clientWidth, h = cv.clientHeight, dpr = Math.min(devicePixelRatio, 2);
  if (!w || !h) return null;
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
  const g = cv.getContext("2d"); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h);
  g.font = "11px system-ui, sans-serif"; g.fillStyle = "#8b949e"; g.strokeStyle = "#2b333e"; g.lineWidth = 1;
  return { g, w, h };
}
const PAD_L = 46, PAD_R = 10;
function marks(c, top, bottom, X) {      // gate lines + the playback cursor
  const { g } = c, refT = S.tracks[S.ref.demo];
  const vline = (s, col, dash) => { if (s === null || s === undefined) return; g.strokeStyle = col; g.setLineDash(dash);
    g.beginPath(); g.moveTo(X(s), top); g.lineTo(X(s), bottom); g.stroke(); g.setLineDash([]); };
  S.gates.forEach((gt, k) => { const cr = crossing(refT, gt, gateSize() / 2); if (!cr) return; vline(cr.prog, "#ffd23f", [4, 3]);
    g.fillStyle = "#ffd23f"; g.font = "10px system-ui"; g.fillText(String(k + 1), X(cr.prog) + 3, top + 10); });
  vline(atTime(refT, S.t).prog, "#4dd2ff", []);
}
function drawGraph() { drawSpeed(); drawGap(); drawRamps(); }
function drawSpeed() {
  const cv = $("gSpeed"); if (!cv || $("pSpeed").classList.contains("hidden")) return;
  const c = canvas2d(cv); if (!c || !S.ref) return;
  const { g, w, h } = c, runs = selRuns(), L = S.Lmax || 1, gw = w - PAD_L - PAD_R, top = 6, hh = h - top - 6;
  const X = s => PAD_L + s / L * gw;
  let vmax = 0; for (const r of runs) { const T = S.tracks[r.demo]; for (let i = 0; i < T.n; i++) vmax = Math.max(vmax, T.speed[i]); }
  vmax = Math.ceil(Math.min(vmax, 10000) / 500) * 500 || 500;
  for (const f of [0, 0.5, 1]) { const y = top + hh * (1 - f); g.beginPath(); g.moveTo(PAD_L, y); g.lineTo(w - PAD_R, y); g.stroke(); g.fillText(Math.round(vmax * f), 4, y + 4); }
  for (const r of runs) {
    const T = S.tracks[r.demo]; g.strokeStyle = r.color; g.lineWidth = r === cmpRun() ? 1.6 : 1.2;
    g.beginPath(); let pen = false, lastS = -1;
    for (let i = 0; i < T.n; i++) { if (T.off[i] > OFF_ROUTE) { pen = false; continue; }    // another route here
      const s = T.prog[i]; if (s <= lastS && pen) continue; lastS = s;
      const x = X(s), y = top + hh * (1 - Math.min(T.speed[i], vmax) / vmax); if (!pen) { g.moveTo(x, y); pen = true; } else g.lineTo(x, y); }
    g.stroke();
  }
  g.lineWidth = 1; marks(c, top, h - 4, X);
  cv._inv = x => (x - PAD_L) / gw * L;
}
function drawGap() {
  const cv = $("gGap"); if (!cv || $("pGap").classList.contains("hidden")) return;
  const c = canvas2d(cv); if (!c || !S.ref) return;
  const { g, w, h } = c, runs = selRuns(), L = S.Lmax || 1, gw = w - PAD_L - PAD_R, top = 6, hh = h - top - 6;
  const X = s => PAD_L + s / L * gw, C = cmpRun(), cT = S.tracks[C.demo];
  // gap: run time - comparison run time at the same place, sampled along the route
  const N = Math.min(600, Math.max(100, Math.round(gw / 2)));
  const gaps = runs.map(r => { const T = S.tracks[r.demo], out = new Float32Array(N).fill(NaN);
    for (let k = 0; k < N; k++) { const s = k / (N - 1) * L, a = atPlace(T, s), b = atPlace(cT, s);
      if (a && b && a.off <= OFF_ROUTE && b.off <= OFF_ROUTE) out[k] = a.t - b.t; } return out; });
  let gmax = 100; for (const gp of gaps) for (const v of gp) if (Math.abs(v) > gmax && isFinite(v)) gmax = Math.abs(v);
  gmax = Math.ceil(gmax / 100) * 100;
  const Y = v => top + hh / 2 - v / gmax * (hh / 2);
  for (const v of [-gmax, 0, gmax]) { const y = Y(v); g.beginPath(); g.moveTo(PAD_L, y); g.lineTo(w - PAD_R, y); g.stroke();
    g.fillText((v > 0 ? "+" : "") + (v / 1000).toFixed(2), 4, y + 4); }
  runs.forEach((r, ri) => {
    g.strokeStyle = r.color; g.lineWidth = r === C ? 1.6 : 1.2; g.beginPath(); let pen = false;
    for (let k = 0; k < N; k++) { const v = gaps[ri][k]; if (!isFinite(v)) { pen = false; continue; }
      const x = X(k / (N - 1) * L), y = Y(v); if (!pen) { g.moveTo(x, y); pen = true; } else g.lineTo(x, y); }
    g.stroke();
  });
  g.lineWidth = 1; marks(c, top, h - 4, X);
  cv._inv = x => (x - PAD_L) / gw * L;
}

// ------------------------------------------------------------------ wiring
function setStatus(t) { $("status").textContent = t; }
async function main() {
  init3d();
  $("play").onclick = () => { if (S.loading) return; if (!S.playing && S.t >= S.tMax + 300) S.t = 0; S.playing = !S.playing; $("play").textContent = S.playing ? "❚❚" : "▶"; lastFrame = performance.now(); };
  $("scrub").addEventListener("keydown", e => { if (e.code.startsWith("Arrow")) e.preventDefault(); });
  $("scrub").oninput = e => { S.t = S.tMin + e.target.value / 1000 * (S.tMax + 300 - S.tMin); updateMarkers(); };
  $("xray").onchange = () => refresh(false);
  $("solid").onchange = () => { if (S.mesh) { buildMesh(S.mesh, S.edges); visApply(); } };
  for (const k of VIS_KINDS) $("vis_" + k).onclick = () => {
    const i = VIS_MODES.findIndex(m => m[0] === vis[k]); vis[k] = VIS_MODES[(i + 1) % VIS_MODES.length][0];
    keep("sc_vis", vis); visApply(); };
  visApply();
  for (const id of ["gSpeed", "gGap"]) {        // graphs: left = jump to that place (the fastest run there), right = gate
    const at = e => { const cv = $(id); if (!cv._inv || !S.ref) return null; const s = cv._inv(e.offsetX); return s >= 0 && s <= S.Lmax ? s : null; };
    $(id).addEventListener("click", e => { const s = at(e); if (s === null) return;
      const R = S.tracks[S.ref.demo], p = atPlace(R, s); if (p) seek(p.t); });
    $(id).addEventListener("contextmenu", e => { e.preventDefault(); const s = at(e); if (s !== null && !editing()) addGate(gateAtProg(s)); });
  }
  // panels: buttons in the playback bar; the graphs start off (they take a lot of room), stats on, and on a big enough screen the
  // keys and "now"
  const room = !matchMedia("(max-width: 800px), (max-height: 500px)").matches;
  const saved = Object.assign({ pSpeed: false, pGap: false, pStats: true, live: room, keys: room }, stored("sc_panels2", {}));
  for (const b of document.querySelectorAll("#toggles button")) {
    const id = b.dataset.panel, show = on => { $(id).classList.toggle("hidden", !on); b.classList.toggle("on", on); };
    show(!!saved[id]);
    b.onclick = () => { saved[id] = !saved[id]; show(saved[id]); keep("sc_panels2", saved); drawGraph(); renderLive(); renderKeys(); };
  }
  // the × on a box over the view: the same as its button. On the press, as the boxes are drawn anew while a run plays
  $("view").addEventListener("pointerdown", e => { const x = e.target.closest(".boxx"); if (x) document.querySelector(`#toggles [data-panel=${x.dataset.hide}]`).click(); });
  // the left panel folds away (remembered)
  const side = on => { $("app").classList.toggle("noside", !on); settings.sidePanel = on; keep("sc_settings", settings); };
  $("app").classList.toggle("noside", settings.sidePanel === false);
  $("sidehide").onclick = () => side(false);
  $("sideshow").onclick = () => side(true);
  $("cmp").onchange = $("cmp2").onchange = e => { S.cmp = e.target.value; $("cmp").value = $("cmp2").value = S.cmp;
    renderPlace(); renderStats(); drawGraph(); };
  $("gatesize").onchange = () => { if (S.gates.length) showGates(); };
  $("fmode").onchange = e => { const m = e.target.value, f = followed();
    const id = f ? f[1].demo : ($("frun").value || (S.ref && S.ref.demo));
    setFollow(m && id !== undefined && id !== "" ? `${m}:${id}` : ""); e.target.blur(); };
  $("eyesbtn").onclick = e => { toggleEyes(); e.currentTarget.blur(); };
  $("frun").onchange = e => { setFollow(`${$("fmode").value || "chase"}:${e.target.value}`); e.target.blur(); };
  // settings dialog: every switch, the controls and the notes on the times
  const dlg = $("settings"), openSet = on => dlg.classList.toggle("hidden", !on);
  $("setbtn").onclick = () => openSet(dlg.classList.contains("hidden"));
  $("setclose").onclick = () => openSet(false);
  dlg.addEventListener("click", e => { if (e.target === dlg) openSet(false); });
  $("camfollow").checked = settings.camFollow;
  $("camfollow").onchange = e => { settings.camFollow = e.target.checked; S.camPrev = null;
    keep("sc_settings", settings); };
  controls.enableRotate = !settings.camLook;
  $("camlook").checked = settings.camLook;
  $("camlook").onchange = e => { settings.camLook = e.target.checked; controls.enableRotate = !settings.camLook;
    keep("sc_settings", settings); };
  $("flyspeed").value = ["auto", "normal", "fast"].includes(settings.flySpeed) ? settings.flySpeed : "auto";
  $("flyspeed").onchange = e => { settings.flySpeed = e.target.value; keep("sc_settings", settings); };
  const texBtn = () => { $("textures").textContent = `textures: ${settings.textures ? "on" : "off"}`; $("textures").classList.toggle("on", settings.textures); };
  texBtn();
  $("textures").onclick = async () => { settings.textures = !settings.textures; texBtn(); keep("sc_settings", settings);
    if (settings.textures && S.map && !S.tex) await loadTextures(S.map);
    if (S.mesh) { buildMesh(S.mesh, S.edges); visApply(); } };
  $("timerzones").checked = settings.timerZones;
  $("timerzones").onchange = e => { settings.timerZones = e.target.checked; zoneGroup.visible = settings.timerZones;
    keep("sc_settings", settings); };
  $("gainlines").checked = !!settings.gainLines;
  $("gainlines").onchange = e => { settings.gainLines = e.target.checked;
    keep("sc_settings", settings); refresh(false); if (typeof TasEditor !== "undefined") TasEditor.drawSel(); };
  $("allruns").onchange = e => tickAll(e.target.checked);
  $("timermarks").checked = settings.timerMarks;
  $("timermarks").onchange = e => { settings.timerMarks = e.target.checked;
    keep("sc_settings", settings); refresh(false); };
  addEventListener("change", e => { if (/^(INPUT|SELECT)$/.test(e.target.tagName) && !["text", "number"].includes(e.target.type)) e.target.blur(); });
  addEventListener("keydown", e => { if (e.key === "Enter" && e.target.type === "number") e.target.blur(); });   // (its arrows step on)
  // after a button / checkbox click the keys go back to flying - but never out of a field being typed in
  addEventListener("click", e => {
    const b = e.target.closest && e.target.closest("button, label");
    if (b && !isTyping(e.target)) setTimeout(() => { const a = document.activeElement; if (a && !isTyping(a)) a.blur(); }, 0);
  });
  renderer.domElement.addEventListener("pointerdown", () => { if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur(); });
  addEventListener("keyup", e => held.delete(e.code));
  addEventListener("blur", () => held.clear());
  addEventListener("keydown", e => {
    if (isTyping(e.target)) return;   // typing, not playing
    if (document.querySelector("dialog[open]")) return;       // a dialog's own (tas/ingame.js)
    if (e.code === "Escape") for (const id of ["settings", "addmap"]) if (!$(id).classList.contains("hidden")) { $(id).classList.add("hidden"); return; }
    if (e.ctrlKey || e.metaKey || e.altKey) return;           // the browser's own (Ctrl+F, Alt+Left ...)
    if (["settings", "addmap"].some(id => !$(id).classList.contains("hidden"))) return;
    if (e.code === "Escape" && S.selGate) { selectGate(null); return; }
    if (e.target.tagName === "SELECT" && FLY_KEYS.concat(["KeyF", "KeyV", "Space", "ArrowLeft", "ArrowRight"]).includes(e.code)) e.preventDefault();
    if (FLY_KEYS.includes(e.code) || e.code.startsWith("Shift")) { held.add(e.code); if (!e.code.startsWith("Shift")) e.preventDefault(); return; }
    if (e.key === "/" || e.code === "KeyM") { e.preventDefault(); openPicker(true); return; }
    if (e.code === "Space") { e.preventDefault(); $("play").click(); }
    if ((e.code === "ArrowLeft" || e.code === "ArrowRight") && S.ref) {   // step frames (of the followed run, else the fastest)
      e.preventDefault();
      const fr = followed(), T = S.tracks[(fr ? fr[1] : editRun() || S.ref).demo];
      if (S.playing) { S.playing = false; $("play").textContent = "▶"; }
      seek(stepFrame(T, S.t, (e.code === "ArrowRight" ? 1 : -1) * (e.shiftKey ? 10 : 1)));
    }
    const runs = selRuns(), f = followed();
    if (e.code === "KeyF" && runs.length) {            // follow (chase) the first run, then the next one
      const i = f ? runs.indexOf(f[1]) : -1, r = runs[(i + 1) % runs.length];
      setFollow(`${f ? f[0] : "chase"}:${r.demo}`);
    }
    if (e.code === "KeyV" && f) setFollow(`${f[0] === "chase" ? "eyes" : "chase"}:${f[1].demo}`);
    if (e.code === "Escape" && f) setFollow("");
  });
  initAddMap();
  $("updreload").onclick = () => location.reload();
  $("updclose").onclick = () => $("updbar").classList.add("hidden");
  document.addEventListener("visibilitychange", () => { if (!document.hidden) checkUpdates(); });
  addEventListener("focus", checkUpdates);
  setInterval(() => { if (!document.hidden) checkUpdates(); }, 5 * 60000);
  initPicker();
  const want = new URLSearchParams(location.hash.slice(1)).get("map");
  if (!(await (S.first = fillMaps(want)))) return;
  if (want && want !== S.pick) { S.missed = location.hash; S.linkNote = `no map “${want}” here`; history.replaceState(null, "", "#map=" + S.pick); }
  if (typeof TasEditor !== "undefined") TasEditor.link(S.pick);
  openMap(S.pick);
  addEventListener("hashchange", () => {                // another link pasted into the open page, or Back
    const m = new URLSearchParams(location.hash.slice(1)).get("map");
    if (!m || !mapIdx.some(x => x.map === m)) { if (m) { S.missed = location.hash; setStatus(`no map “${m}” here`); } writeHash(); return; }
    if (typeof TasEditor !== "undefined") TasEditor.link(m);
    openMap(m); });
}
// updates while the page stays open: when the tab comes back (and every few minutes while it's shown), new maps join
// the menu, and a new viewer version offers a reload. Nothing changes under the map being watched
let lastCheck = 0;
async function checkUpdates() {
  if (Date.now() - lastCheck < 60000) return;
  lastCheck = Date.now();
  try {
    const idx = { maps: await mapList() };
    if (S.idx && JSON.stringify(idx.maps) !== S.idx) {
      const before = new Set(JSON.parse(S.idx).map(m => m.map)), added = idx.maps.map(m => m.map).filter(m => !before.has(m));
      await fillMaps(S.map);
      if (added.length) showUpdate(`new map${added.length > 1 ? "s" : ""}: ${added.join(", ")} (in the map menu)`, false);
    }
    const mine = scriptVersion(document.documentElement.innerHTML);
    if (mine) {
      const r = await fetch("./", { cache: "no-cache" });
      const now = r.ok ? scriptVersion(await r.text()) : null;
      if (now && now !== mine) showUpdate("Surf Compare was updated", true);
    }
  } catch (e) { /* offline or the server busy: try again next time */ }
}
function showUpdate(text, reload) {
  $("updtext").textContent = text; $("updreload").style.display = reload ? "" : "none";
  $("updbar").classList.remove("hidden");
}

// every map this visitor may see: data/index.json's, and on the TAS editor's site, for an account that has them, the CS:S maps. Their files
// are under names with a key in them that only the account's server tells (cloud.js, publish.py)
const keyed = {};                         // map -> its folder, for those
const mapDir = name => "data/" + (keyed[name] || name);
let listKey = "";                         // the key the list on show was made with
async function mapList() {
  const pub = (await getJSON("data/index.json")).maps;
  if (document.readyState === "loading") await new Promise(r => document.addEventListener("DOMContentLoaded", r, { once: true }));     // cloud.js loads after this script
  const key = listKey = typeof TasCloud === "undefined" ? "" : await TasCloud.cssKey();
  if (!key) return pub;
  const own = (await getJSON(`data/index.${key}.json`).catch(() => ({ maps: [] }))).maps;
  for (const m of own) keyed[m.map] = `${m.map}.${key}`;
  return pub.concat(own);
}
async function accountMaps() {            // someone signed in or out (cloud.js): the menu follows, the open map stays
  await S.first;
  if (TasCloud.state().css === listKey) return;
  await fillMaps(S.loading || S.map);
  const q = S.missed && new URLSearchParams(S.missed.slice(1)).get("map");
  if (q && mapIdx.some(m => m.map === q)) { const h = S.missed; S.missed = ""; location.hash = h; }       // the link that needed the account
}
async function fillMaps(want) {           // the map menu -> false if there are no maps yet
  const idx = {};
  try { idx.maps = await mapList(); } catch (e) { idx.maps = []; }
  if (!idx.maps.length) { setStatus(/^(127\.0\.0\.1|localhost)$/.test(location.hostname) ? "no maps built yet: add one with “+ add map”" : "the map list didn't load: reload the page to try again"); return false; }
  S.idx = JSON.stringify(idx.maps);
  mapIdx = idx.maps.map(m => ({ map: m.map, tas: !!m.tas, game: m.game === "css" ? "css" : "cs16" }));
  // which map opens: the link's, else the one opened last in this browser, else the first A-Z
  const ok = n => n && mapIdx.some(m => m.map === n);
  S.pick = ok(want) ? want : ok(recentMaps()[0]) ? recentMaps()[0] : (mapOrder(mapIdx, "")[0] || {}).map;
  showGame(S.map && ok(S.map) ? S.map : S.pick);
  if (!$("mappanel").classList.contains("hidden")) renderPicker();
  return mapIdx.length > 0;
}

// ------------------------------------------------------------------ the map picker: search + recent, for many maps
let mapIdx = [], pickList = [], pickAct = 0;
function recentMaps() {
  try { const r = JSON.parse(localStorage.getItem("sc_recent") || "[]"); return Array.isArray(r) ? r.filter(x => typeof x === "string") : []; }
  catch (e) { return []; }
}
function noteRecent(name) { keep("sc_recent", [name, ...recentMaps().filter(x => x !== name)].slice(0, 20)); }
// a map is of one game, each with its own physics: the menu lists only the maps of the game on show, and the switch above it
// (there when the site has maps of both) goes to the other game's map opened last, else its first
const GAMES = { cs16: "CS 1.6", css: "CS:S" };
let game = "cs16";
const mapsOf = g => mapIdx.filter(m => m.game === g);
function showGame(name) {
  const m = mapIdx.find(x => x.map === name); if (m) game = m.game;
  $("games").classList.toggle("hidden", !Object.keys(GAMES).every(g => mapsOf(g).length));
  for (const b of $("games").children) { const on = b.dataset.game === game; b.classList.toggle("on", on); b.setAttribute("aria-pressed", on); }
}
function pickGame(g) {
  if (g === game) return;
  const l = mapsOf(g), last = recentMaps().find(n => l.some(m => m.map === n));
  pickMap(last || (mapOrder(l, "")[0] || {}).map);
}
function openPicker(on) {
  if (on && $("app").classList.contains("noside")) $("sideshow").click();     // the picker lives in the side panel
  $("mappanel").classList.toggle("hidden", !on);
  if (on) { $("mapq").value = ""; pickAct = 0; renderPicker(); $("mapq").focus(); }
}
function renderPicker() {
  const q = $("mapq").value.trim();
  const mine = mapsOf(game), other = game === "css" ? "cs16" : "css", there = q ? mapOrder(mapsOf(other), q).length : 0;
  pickList = mapOrder(mine, q, recentMaps());
  pickAct = Math.max(0, Math.min(pickAct, pickList.length - 1));
  let h = "", sec = null;
  pickList.forEach((m, i) => {
    const s = q ? null : m.recent ? "recent" : "all maps";
    if (s && s !== sec) { h += `<div class="msec">${s}</div>`; sec = s; }
    h += `<div class="mrow${i === pickAct ? " act" : ""}${m.map === S.map ? " cur" : ""}" data-i="${i}" role="option"><span>${esc(m.map)}</span>`
      + (m.tas ? `<span class="tag" title="this map has a TAS run">TAS</span>` : "") + `</div>`;
  });
  $("maplist").innerHTML = h || `<div class="hint" style="padding:6px 8px">no map matches “${esc(q)}”</div>`;
  const n = `${mine.length} map${mine.length === 1 ? "" : "s"}`;
  $("mapcount").textContent = (q ? `${pickList.length} of ${n}` : n) + (there ? ` · ${there} more in ${GAMES[other]}` : "");
  const a = $("maplist").querySelector(".act"); if (a) a.scrollIntoView({ block: "nearest" });
}
function pickMap(name) {
  openPicker(false);
  if (!name || name === (S.loading || S.map)) return;
  history.replaceState(null, "", "#map=" + name);
  openMap(name);
}
function initPicker() {
  for (const b of $("games").children) b.onclick = () => pickGame(b.dataset.game);
  $("mapbtn").onclick = () => openPicker($("mappanel").classList.contains("hidden"));
  $("mapq").addEventListener("input", () => { pickAct = 0; renderPicker(); });
  $("mapq").addEventListener("keydown", e => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); pickAct += e.key === "ArrowDown" ? 1 : -1; renderPicker(); }
    else if (e.key === "Enter") { e.preventDefault(); if (pickList[pickAct]) pickMap(pickList[pickAct].map); }
    else if (e.key === "Escape") { e.preventDefault(); openPicker(false); $("mapq").blur(); }
  });
  $("maplist").addEventListener("click", e => { const r = e.target.closest(".mrow"); if (r) pickMap(pickList[Number(r.dataset.i)].map); });
  $("maplist").addEventListener("mousemove", e => { const r = e.target.closest(".mrow");
    if (r && Number(r.dataset.i) !== pickAct) { pickAct = Number(r.dataset.i); for (const x of $("maplist").children) x.classList.toggle("act", x === r); } });
  addEventListener("pointerdown", e => { if (!$("mappick").contains(e.target)) $("mappanel").classList.add("hidden"); });
}

// ------------------------------------------------------------------ add / update a map (serve.py's build API)
const BUILD_H = { "X-SC-Build": "1" };
async function buildState() {             // null when the server can't build (static hosting, --no-build)
  if (!/^(127\.0\.0\.1|localhost)$/.test(location.hostname)) return null;   // the public site: no build API
  try { const r = await fetch("api/build", { headers: BUILD_H, cache: "no-store" }); return r.ok ? await r.json() : null; }
  catch (e) { return null; }
}
let buildPoll = null;
function showBuild(st) {
  const log = $("am_log"), state = $("am_state");
  log.style.display = st.log && st.log.length ? "block" : "none";
  log.textContent = (st.log || []).join("\n"); log.scrollTop = log.scrollHeight;
  state.className = "hint" + (st.state === "failed" ? " bad" : st.state === "done" ? " good" : "");
  state.textContent = st.state === "running" ? `building ${st.map}…` : st.state === "done" ? `${st.map} is ready` :
    st.state === "failed" ? `${st.map}: the build failed (see below)` : "";
  $("am_go").disabled = st.state === "running";
}
function pollBuild() {
  clearInterval(buildPoll);
  buildPoll = setInterval(async () => {
    const st = await buildState(); if (!st) return;
    showBuild(st);
    if (st.state !== "running") {
      clearInterval(buildPoll);
      if (st.state === "done" && await fillMaps(st.map)) { history.replaceState(null, "", "#map=" + st.map); openMap(st.map); }
    }
  }, 1000);
}
async function initAddMap() {
  const st = await buildState();
  if (!st) return;                         // no build API: no button
  $("addbtn").style.display = "";
  const dlg = $("addmap");
  $("addbtn").onclick = () => { dlg.classList.remove("hidden"); if (!$("am_map").value && S.map) $("am_map").placeholder = S.map; $("am_map").focus(); };
  $("addclose").onclick = () => dlg.classList.add("hidden");
  dlg.addEventListener("click", e => { if (e.target === dlg) dlg.classList.add("hidden"); });
  $("am_map").addEventListener("keydown", e => { if (e.key === "Enter") $("am_go").click(); });
  $("am_go").onclick = async () => {
    const body = { map: $("am_map").value.trim(), top: Number($("am_top").value) };
    if ($("am_tasfile").value.trim() || $("am_tasms").value.trim()) { body.tas_file = $("am_tasfile").value.trim(); body.tas_ms = $("am_tasms").value.trim(); }
    let r, j;
    try { r = await fetch("api/build", { method: "POST", headers: { ...BUILD_H, "Content-Type": "application/json" }, body: JSON.stringify(body) }); j = await r.json(); }
    catch (e) { showBuild({ state: "failed", map: body.map, log: ["the server didn't answer: " + e.message] }); return; }
    if (!r.ok) { $("am_state").className = "hint bad"; $("am_state").textContent = j.error || "refused"; return; }
    showBuild({ state: "running", map: body.map, log: [] }); pollBuild();
  };
  if (st.state === "running") { dlg.classList.remove("hidden"); showBuild(st); pollBuild(); }
}
main();

"""BSP -> the viewer's map mesh + crease-edge files.

mesh.bin:  int32 ntris, float32 xyz[ntris*9] (counter-clockwise seen from the front), uint8 kind[ntris]
           kind 0 = studio model, 1 = brush face, 2 = water, 3 = see-through brush entity, 4 = trigger_push volume
edges.bin: int32 n, float32 xyz[n*6] (crease edges > 28 deg), int32 m, float32 xyz[m*6] (soft bends 8-28 deg)

Studio models (.mdl ramps/rocks some maps use) are not in the BSP: studio.py reads them and build() takes them as `extra`.
"""
import math
import re
import struct
import sys


def read_bytes(p):
    with open(p, "rb") as fh:
        return fh.read()


def drawn_solid(kv):
    """does the game draw this brush entity solid enough to hide what is behind it? rendermode 0 (normal) and 4 (solid,
    alpha-tested) yes; 2 (texture) when renderamt >= 100 - boreas' ice ramps (func_wall, 2 / 120) read as solid
    ice, and a line behind one must be hidden; 1 (color), 3 (glow), 5 (additive) and invisible ones (renderamt 0: doors) no"""
    mode = kv.get("rendermode", "0")
    if mode in ("0", "4"):
        return True
    if mode == "2":
        try:
            return float(kv.get("renderamt", "0")) >= 100
        except ValueError:
            return False
    return False


def visible_faces(d, lumps, points):
    """world faces the map's PVS lets you see from the leaves the given points lie in (None = no vis data / no points)"""
    if not points or lumps[4][1] == 0:
        return None

    def lump(i):
        o, l = lumps[i]
        return d[o:o + l]
    planes = [struct.unpack_from("<3ff", lump(1), 20 * i) for i in range(lumps[1][1] // 20)]
    nodes = [struct.unpack_from("<i2h", lump(5), 24 * i) for i in range(lumps[5][1] // 24)]
    nleaf = lumps[10][1] // 28
    leaves = [struct.unpack_from("<2i6h2H", lump(10), 28 * i) for i in range(nleaf)]
    marks = struct.unpack_from(f"<{lumps[11][1] // 2}H", lump(11), 0)
    m0 = struct.unpack_from("<9f7i", lump(14), 0)
    head, visleafs = m0[9], min(m0[13], nleaf)            # the file's count can't exceed its leaves (memory)
    vis = lump(4)

    def leaf_of(x, y, z):
        n = head
        for _ in range(len(nodes) + 1):                      # a hostile BSP's node loop must end
            if n < 0:
                return -n - 1
            if n >= len(nodes) or not 0 <= nodes[n][0] < len(planes):
                return 0                                     # broken tree: the solid leaf (skipped)
            pl, c0, c1 = nodes[n]
            nx, ny, nz, dist = planes[pl]
            n = c0 if nx * x + ny * y + nz * z - dist >= 0 else c1
        return 0

    def pvs(leaf):
        ofs = leaves[leaf][1]
        out = set()
        if ofs < 0:
            return set(range(1, visleafs + 1))           # no vis for this leaf: everything
        i, bit = ofs, 0
        while bit < visleafs and i < len(vis):
            b = vis[i]
            if b == 0:
                bit += 8 * vis[i + 1]
                i += 2
                continue
            for k in range(8):
                if b & (1 << k) and bit + k < visleafs:
                    out.add(bit + k + 1)
            bit += 8
            i += 1
        return out
    start = set()
    for x, y, z in points:
        lf = leaf_of(x, y, z)
        if 0 < lf < nleaf and leaves[lf][0] != -2:          # not the solid leaf
            start.add(lf)
    if not start:
        return None
    seen = set(start)
    for lf in start:
        seen |= pvs(lf)
    faces = set()
    for lf in seen:
        if lf < nleaf:
            fm, nm = leaves[lf][8], leaves[lf][9]
            faces.update(marks[fm:fm + nm])
    return faces


def entity_text(path):
    """the BSP's entity lump as text"""
    d = read_bytes(path)
    o, n = struct.unpack_from("<ii", d, 4)
    return d[o:o + n].decode("latin1")


def buttons(path):
    """the map's func_buttons as reach boxes: [{"model": "*28", "name": targetname, "box": [x0,y0,z0,x1,y1,z1]}] from the
    brush model's bounds (plus the entity's origin key, if any). [] on a BSP without them."""
    d = read_bytes(path)
    lumps = [struct.unpack_from("<ii", d, 4 + 8 * i) for i in range(15)]
    o, n = lumps[14]
    models = [struct.unpack_from("<6f", d, o + 64 * i) for i in range(n // 64)]
    eo, en = lumps[0]
    out = []
    for e in re.findall(r"\{([^}]*)\}", d[eo:eo + en].decode("latin1")):
        kv = dict(re.findall(r'"([^"]*)"\s+"([^"]*)"', e))
        m = kv.get("model", "")
        if kv.get("classname") != "func_button" or not m.startswith("*") or not m[1:].isdigit():
            continue
        k = int(m[1:])
        if k >= len(models):
            continue
        try:
            org = [float(x) for x in kv.get("origin", "0 0 0").split()][:3]
        except ValueError:
            org = [0.0, 0.0, 0.0]
        if len(org) != 3:
            org = [0.0, 0.0, 0.0]
        mn, mx = models[k][:3], models[k][3:]
        out.append({"model": m, "name": kv.get("targetname", ""),
                    "box": [mn[i] + org[i] for i in range(3)] + [mx[i] + org[i] for i in range(3)]})
    return out


def zones(path):
    """Surf Gateway's timer zones built into the map: the trigger_multiple brushes named zone_start / zone_end (they fire
    counter_start_button / counter_stop_button) -> {"start": box, "end": box} with box = [x0,y0,z0,x1,y1,z1]; only the
    ones present ({} on maps that time another way)"""
    d = read_bytes(path)
    lumps = [struct.unpack_from("<ii", d, 4 + 8 * i) for i in range(15)]
    o, n = lumps[14]
    models = [struct.unpack_from("<6f", d, o + 64 * i) for i in range(n // 64)]
    eo, en = lumps[0]
    out = {}
    for e in re.findall(r"\{([^}]*)\}", d[eo:eo + en].decode("latin1")):
        kv = dict(re.findall(r'"([^"]*)"\s+"([^"]*)"', e))
        name, m = kv.get("targetname", ""), kv.get("model", "")
        if (kv.get("classname") == "trigger_multiple" and name in ("zone_start", "zone_end") and m.startswith("*")
                and m[1:].isdigit() and int(m[1:]) < len(models)):
            out[name[5:]] = list(models[int(m[1:])])
    return out


COUNTER_START_RE = re.compile(r"counter_start|timer_?start|start_?timer", re.I)
COUNTER_STOP_RE = re.compile(r"counter_(off|stop)|timer_?(stop|end)|stop_?timer", re.I)


def counter_timer(path):
    """the classic Half-Life map timer: a trigger_multiple whose target chain (trigger -> func_button / multi_manager
    -> ...) fires counter_start, and one that fires counter_off (surf_newb: starttrigger -> startbutton ->
    counter_start, endtrigger -> endbutton -> counter_off). -> a timers.json-style entry {"start": {"trigger": box},
    "stop": {"zone": box}} (the trigger_multiple refires while the player is inside it, so the start that counts is
    leaving it, as align.known_start reads a start trigger), or None unless exactly one start and one stop trigger"""
    d = read_bytes(path)
    lumps = [struct.unpack_from("<ii", d, 4 + 8 * i) for i in range(15)]
    o, n = lumps[14]
    models = [struct.unpack_from("<9f", d, o + 64 * i) for i in range(n // 64)]
    eo, en = lumps[0]
    ents = [dict(re.findall(r'"([^"]*)"\s+"([^"]*)"', e)) for e in re.findall(r"\{([^}]*)\}", d[eo:eo + en].decode("latin1"))]
    by_name = {}
    for e in ents:
        if e.get("targetname"):
            by_name.setdefault(e["targetname"], []).append(e)

    def fires(e, rx, depth=0):
        """does entity e (through its targets, a few steps deep) fire something matching rx"""
        names = [e.get("target", "")] + [k for k in e if k not in ("classname", "targetname", "origin", "model",
                                                                     "angles", "target") and e.get("classname") == "multi_manager"]
        for t in filter(None, names):
            if rx.search(t):
                return True
            if depth < 3 and any(fires(x, rx, depth + 1) for x in by_name.get(t, []) if x is not e):
                return True
        return False

    def box(e):
        m = e.get("model", "")
        if not (m.startswith("*") and m[1:].isdigit() and 0 < int(m[1:]) < len(models)):
            return None
        b = models[int(m[1:])]
        return [b[0] + b[6], b[1] + b[7], b[2] + b[8], b[3] + b[6], b[4] + b[7], b[5] + b[8]]
    trig = [(e, box(e)) for e in ents if e.get("classname") == "trigger_multiple"]
    starts = [b for e, b in trig if b and fires(e, COUNTER_START_RE)]
    stops = [b for e, b in trig if b and fires(e, COUNTER_STOP_RE)]
    if len(starts) != 1 or len(stops) != 1 or starts[0] == stops[0]:
        return None
    return {"start": {"trigger": starts[0]}, "stop": {"zone": stops[0]}, "source": "the map's counter_start / counter_off triggers"}


def _bsp_tris(path, points=None):
    """visible brush faces of all BSP models (world + brush entities), fan-triangulated;
    kind 1 = solid, 2 = water, 3 = a brush entity the game does not draw opaque (trigger_*, rendermode != 0: invisible
    doors, translucent walls); 4 = a trigger_push volume (its aaatrigger faces too, or a boost lane can't be seen: nfsdrag's
    is a 190 u strip of a wider lane): drawn see-through like water, never a wall, no edges"""
    d = read_bytes(path)
    if d[:4] == b"VBSP":                         # another engine's
        raise ValueError("a Source map, not a CS 1.6 one")
    lumps = [struct.unpack_from("<ii", d, 4 + 8 * i) for i in range(15)]

    def lump(i):
        o, l = lumps[i]
        return d[o:o + l]
    verts = [struct.unpack_from("<3f", lump(3), 12 * i) for i in range(lumps[3][1] // 12)]
    edges = [struct.unpack_from("<2H", lump(12), 4 * i) for i in range(lumps[12][1] // 4)]
    surfedges = struct.unpack_from(f"<{lumps[13][1] // 4}i", lump(13), 0)
    tex = lump(2)
    ntex = struct.unpack_from("<i", tex, 0)[0]
    offs = struct.unpack_from(f"<{ntex}i", tex, 4)
    names = [tex[o:o + 16].split(b"\0")[0].decode("latin1").lower() if o >= 0 else "" for o in offs]
    texinfo = [struct.unpack_from("<8f2i", lump(6), 40 * i) for i in range(lumps[6][1] // 40)]
    planes = [struct.unpack_from("<3f", lump(1), 20 * i) for i in range(lumps[1][1] // 20)]
    see_through = set()                           # brush model numbers of entities the game does not draw opaque
    push = set()                                  # trigger_push volumes (kind 4)
    for e in re.findall(r"\{([^}]*)\}", lump(0).decode("latin1")):
        kv = dict(re.findall(r'"([^"]*)"\s+"([^"]*)"', e))
        if kv.get("model", "").startswith("*") and (kv.get("classname", "").startswith("trigger_")
                                                    or not drawn_solid(kv)):
            see_through.add(int(kv["model"][1:]))
        if kv.get("model", "").startswith("*") and kv.get("classname", "") == "trigger_push":
            push.add(int(kv["model"][1:]))
    keep = visible_faces(d, lumps, points)              # world faces seen from the route (None = all)
    out = []
    for m in range(lumps[14][1] // 64):
        mo = struct.unpack_from("<9f7i", lump(14), 64 * m)
        org = mo[6:9]
        for fi in range(mo[14], mo[14] + mo[15]):
            if m == 0 and keep is not None and fi not in keep:
                continue
            pl, side, fe, ne, ti = struct.unpack_from("<HHiHH", lump(7), 20 * fi)[:5]
            name = names[texinfo[ti][8]] if texinfo[ti][8] < len(names) else ""
            if m in push:
                kind = 4
            elif name.startswith("sky") or name in ("aaatrigger", "clip", "null", "origin", "bevel"):
                continue
            else:
                kind = 2 if name.startswith("!") or name.startswith("water") else 3 if m in see_through else 1
            poly = []
            for k in range(fe, fe + ne):
                se = surfedges[k]
                v = verts[edges[se][0]] if se >= 0 else verts[edges[-se][1]]
                poly.append((v[0] + org[0], v[1] + org[1], v[2] + org[2]))
            if max(abs(c) for v in poly for c in v) > 17000:
                continue
            # wind every triangle counter-clockwise seen from the face's front (the plane normal, flipped by side), so
            # the viewer can draw front faces only: a room's near walls / ceiling vanish when seen from outside
            pn = planes[pl] if pl < len(planes) else (0.0, 0.0, 1.0)
            if side:
                pn = (-pn[0], -pn[1], -pn[2])
            for k in range(1, len(poly) - 1):
                a, b, c = poly[0], poly[k], poly[k + 1]
                ux, uy, uz = b[0] - a[0], b[1] - a[1], b[2] - a[2]
                vx, vy, vz = c[0] - a[0], c[1] - a[1], c[2] - a[2]
                if (uy * vz - uz * vy) * pn[0] + (uz * vx - ux * vz) * pn[1] + (ux * vy - uy * vx) * pn[2] < 0:
                    b, c = c, b
                out.append((a + b + c, kind))
    return out



def _write_edges(tris, out, angle=28.0, soft=8.0):
    """crease edges of the (non-water) mesh, as three.js EdgesGeometry(geometry, angle) draws them: an edge
    is kept when its two faces meet at more than `angle` degrees, or when it has only one face. Done here
    because it takes a page ~4-13 s. File: int32 n, float32 xyz[n*6], then the soft bends: int32 m, float32 xyz[m*6] -
    faces meeting at `soft`..`angle` degrees, or a curved ramp's bends would hardly show."""
    cos_t = math.cos(math.radians(angle))
    cos_s = math.cos(math.radians(soft))
    soft_seg = []
    seen = {}                                 # (vertex key a, vertex key b) -> (normal, a, b, used)
    out_seg = []

    def key(x, y, z):
        return (round(x * 1e4), round(y * 1e4), round(z * 1e4))   # three.js merges vertices at 1e-4
    for t in tris:
        p = (t[0:3], t[3:6], t[6:9])
        ux, uy, uz = p[1][0] - p[0][0], p[1][1] - p[0][1], p[1][2] - p[0][2]
        vx, vy, vz = p[2][0] - p[0][0], p[2][1] - p[0][1], p[2][2] - p[0][2]
        nx, ny, nz = uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx
        ln = math.sqrt(nx * nx + ny * ny + nz * nz)
        if ln == 0:
            continue                              # degenerate: three.js skips it too
        n = (nx / ln, ny / ln, nz / ln)
        k = [key(*q) for q in p]
        for j in range(3):
            a, b = j, (j + 1) % 3
            ka, kb = k[a], k[b]
            if ka == kb:
                continue
            rev = (kb, ka)
            if rev in seen:                       # the second face of this edge: a crease or not
                m = seen.pop(rev)[0]
                dot = n[0] * m[0] + n[1] * m[1] + n[2] * m[2]
                if dot <= cos_t:
                    out_seg.append(p[a] + p[b])
                elif dot <= cos_s:
                    soft_seg.append(p[a] + p[b])
            elif (ka, kb) not in seen:
                seen[(ka, kb)] = (n, p[a], p[b])
    out_seg += [v[1] + v[2] for v in seen.values()]   # edges with one face only (outlines)
    with open(out, "wb") as fh:
        fh.write(struct.pack("<i", len(out_seg)))
        fh.write(b"".join(struct.pack("<6f", *s) for s in out_seg))
        fh.write(struct.pack("<i", len(soft_seg)))
        fh.write(b"".join(struct.pack("<6f", *s) for s in soft_seg))


def facing_route(tris, points, reach=2000.0):
    """keep the triangles whose front side faces at least one route point within `reach` u. The outer walls / roof of a
    closed lane face away from the runs inside it and drop out; floors, ramps and the walls seen from the route stay.
    Water / push volumes are always kept."""
    try:
        import numpy as np
    except ImportError:
        return tris
    P = np.asarray(points, dtype=np.float32)
    keep = []
    for i0 in range(0, len(tris), 400):
        chunk = tris[i0:i0 + 400]
        T = np.asarray([t for t, _ in chunk], dtype=np.float32).reshape(-1, 3, 3)
        N = np.cross(T[:, 1] - T[:, 0], T[:, 2] - T[:, 0])
        N /= np.maximum(np.linalg.norm(N, axis=1, keepdims=True), 1e-9)
        # near: to the triangle's box, not its centre - a boreas ramp face is thousands of units long, its centre far
        # from the line that surfs it
        lo, hi = T.min(axis=1), T.max(axis=1)
        Q = np.clip(P[None, :, :], lo[:, None, :], hi[:, None, :])
        near = ((P[None, :, :] - Q) ** 2).sum(axis=2) < reach * reach
        front = ((P[None, :, :] - T[:, None, 0, :]) * N[:, None, :]).sum(axis=2) > 1.0
        ok = (near & front).any(axis=1)
        keep += [c for c, k in zip(chunk, ok) if k or c[1] in (2, 4)]
    return keep


def build(bsp_path, mesh_out, edges_out, points=None, extra=None):
    """write mesh_out + edges_out for a BSP file; -> number of triangles. points: positions along the runs - only the
    world faces visible from them (the map's PVS) are kept: hidden geometry, and the outsides of closed lanes that
    stand inside a bigger room (nfsdrag), drop out"""
    tris = _bsp_tris(bsp_path, points)
    for t in extra or ():
        # studio model triangles (solid): both windings - the facing filter keeps the side the runs see
        tris.append((tuple(t), 1))
        if points:
            tris.append((tuple(t[0:3]) + tuple(t[6:9]) + tuple(t[3:6]), 1))
    if points:
        tris = facing_route(tris, points)
    with open(mesh_out, "wb") as fh:
        fh.write(struct.pack("<i", len(tris)))
        fh.write(b"".join(struct.pack("<9f", *t) for t, _ in tris))
        fh.write(bytes(k for _, k in tris))
    scen = sys.modules["vbsp"].SCENERY if "vbsp" in sys.modules else ()
    _write_edges([t for t, k in tris if k not in (2, 4) and t not in scen], edges_out)
    return len(tris)

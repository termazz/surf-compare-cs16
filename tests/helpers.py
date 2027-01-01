"""Builders for synthetic test inputs: GoldSrc demos, BSPs, Surf Gateway records pages, map zips.

They write exactly the layouts pipeline/demo.py, bspmesh.py and sg.py read, so tests need no downloaded files.
"""
import io
import os
import re
import struct
import sys
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "pipeline"))
REAL = os.environ.get("SC_REAL", ROOT)             # where the real cache/ and data/ live (tests on real files skip without)

REF_PARAMS = "<3f3f3f3f3fff5i3f3f3ff3fi"          # the part of ref_params demo.py reads (padded to 232 bytes)


def slurp(p):
    with open(p, "rb") as fh:
        return fh.read()


def spit(p, data):
    with open(p, "wb") as fh:
        fh.write(data)


# ------------------------------------------------------------------ demos
def demo_frame(origin, msec=8, angles=(0.0, 0.0, 0.0), buttons=0, frametime=None, onground=0, ftype=1, t=0.0, fnum=0,
               msg=b""):
    """one network-message frame (type 0/1): u8 type, f32 time, i32 frame, DemoInfo 436, 28 sequence bytes, message"""
    ft = msec / 1000.0 if frametime is None else frametime
    vals = [0.0] * 15 + [ft, t] + [0, 0, 0, onground, 0] + [0.0, 0.0, 0.0] + list(origin) + [0.0, 0.0, 0.0] + [0.0] + \
        [0.0, 0.0, 0.0] + [100]
    rp = struct.pack(REF_PARAMS, *vals)
    rp += b"\0" * (232 - len(rp))
    uc = struct.pack("<hBx3f", 0, msec, *angles) + b"\0" * 14                # lerp, msec, pad, viewangles
    uc += struct.pack("<H", buttons)
    uc += b"\0" * (52 - len(uc))
    info = struct.pack("<f", t) + rp + uc + b"\0" * (436 - 4 - 232 - 52)
    return struct.pack("<Bfi", ftype, t, fnum) + info + b"\0" * 28 + struct.pack("<i", len(msg)) + msg


def other_frame(ftype, t=0.0):
    """the non-message frame types demo.py must skip (2 next section is handled as end-of-segment marker 5)"""
    head = struct.pack("<Bfi", ftype, t, 0)
    body = {2: b"", 3: b"c" * 64, 4: b"\0" * 32, 6: b"\0" * 84, 7: b"\0" * 8,
            8: struct.pack("<ii", 0, 3) + b"abc" + b"\0" * 16, 9: struct.pack("<i", 5) + b"12345"}[ftype]
    return head + body


def make_demo(frames, mapname="surf_test", extra_entries=0):
    """HLDEMO bytes: 544-byte header, one entry holding `frames` (bytes from demo_frame/other_frame) + an end marker"""
    body = b"".join(frames) + struct.pack("<Bfi", 5, 0.0, 0)
    header = bytearray(544)
    header[0:8] = b"HLDEMO\0\0"
    struct.pack_into("<ii", header, 8, 5, 48)
    name = mapname.encode()
    header[16:16 + len(name)] = name
    off = 544
    entries = [(1, off, len(body))]
    data = bytes(header) + body
    diroff = len(data)
    d = struct.pack("<i", len(entries) + extra_entries)
    for etype, eoff, ln in entries:
        d += struct.pack("<i", etype) + b"Playback".ljust(64, b"\0") + struct.pack("<iifiii", 0, 0, 0.0, len(frames), eoff, ln)
    data += d
    data = bytearray(data)
    struct.pack_into("<i", data, 540, diroff)
    return bytes(data)


def make_sg_demo(groups, mapname="surf_test", loading=3):
    """a server-written (Surf Gateway style) demo: a LOADING segment (`loading` zero-frametime message frames + an end
    marker) and a Playback segment: a type-2 frame, then per game frame a client buffer (9), ClientData (4) and a
    network message (1: svc_time + a constant entities message), then an end marker. groups: (origin, angles, msec)."""
    def seg(frames):
        return b"".join(frames) + struct.pack("<Bfi", 5, 0.0, 0)
    load = seg([demo_frame((0.0, 0.0, 0.0), frametime=0.0, msg=b"\x0b" + mapname.encode() + b"\0") for _ in range(loading)])
    play, t = [struct.pack("<Bfi", 2, 0.0, 0)], 0.0
    for i, (origin, angles, msec) in enumerate(groups):
        t += msec / 1000.0
        play.append(struct.pack("<Bfi", 9, t, i) + struct.pack("<i", 8) + b"\1\0\0\0\0\0\xb4B")
        play.append(struct.pack("<Bfi", 4, t, i) + struct.pack("<3f3fif", *origin, *angles, 0, 90.0))
        fr = bytearray(demo_frame(origin, msec=msec, angles=angles, t=t, fnum=i, msg=struct.pack("<Bf", 7, t) + b"\x28\x01\x02"))
        struct.pack_into("<7i", fr, 9 + 436, 18 + i, 18 + i, 0, 0, 18 + i, 0, 0)
        play.append(bytes(fr))
    play = seg(play)
    header = bytearray(544)
    header[0:8] = b"HLDEMO\0\0"
    struct.pack_into("<ii", header, 8, 5, 48)
    header[16:16 + len(mapname)] = mapname.encode()
    data = bytearray(header) + load + play
    diroff = len(data)
    data += struct.pack("<i", 2)
    data += struct.pack("<i", 0) + b"LOADING".ljust(64, b"\0") + struct.pack("<iifiii", 0, -1, 0.0, loading + 1, 544, len(load))
    data += struct.pack("<i", 1) + b"Playback".ljust(64, b"\0") + struct.pack("<iifiii", 0, -1, t, 3 * len(groups) + 2,
                                                                            544 + len(load), len(play))
    struct.pack_into("<i", data, 540, diroff)
    return bytes(data)


def line_frames(n, start=(0.0, 0.0, 0.0), vel=(1000.0, 0.0, 0.0), msec_cycle=(8, 8, 7)):
    """(origin, msec) along a straight line at constant velocity (u/s), 131-fps-like msec pattern"""
    out, pos = [], list(start)
    for i in range(n):
        ms = msec_cycle[i % len(msec_cycle)]
        out.append((tuple(pos), ms))
        pos = [pos[k] + vel[k] * ms / 1000.0 for k in range(3)]
    return out


# ------------------------------------------------------------------ BSP (version 30)
class Face:
    def __init__(self, poly, normal, side=0, tex="wall", model=0, leaf=1, light=None):
        self.light = light                       # light(i, j) -> (r, g, b) of the luxel i across s, j down t; None = unlit
        self.poly, self.normal, self.side, self.tex, self.model, self.leaf = poly, normal, side, tex, model, leaf


HULLS = ((16, 16, 36), (32, 32, 32), (16, 16, 18))        # half sizes of the clip hulls 1..3


def box_brush(x0, y0, z0, x1, y1, z1):
    """a box as a brush for make_bsp(brushes=...): [(outward normal, distance), ...]"""
    return [((1, 0, 0), x1), ((-1, 0, 0), -x0), ((0, 1, 0), y1), ((0, -1, 0), -y0), ((0, 0, 1), z1), ((0, 0, -1), -z0)]


def clip_hulls(brushes, planes, nodes):
    """append the clip hulls 1..3 of a model made of convex brushes (each grown by the hull's box); -> the 3 head nodes"""
    heads = []
    for half in HULLS:
        first = len(nodes)
        starts, n = [], first
        for b in brushes:
            starts.append(n)
            n += len(b)
        starts.append(-1)                                  # outside every brush: empty
        for k, b in enumerate(brushes):
            for i, (nrm, dist) in enumerate(b):
                kind = nrm.index(1) if sorted(nrm) == [0, 0, 1] else 3
                planes.append(struct.pack("<3ffi", *nrm, dist + sum(abs(c) * h for c, h in zip(nrm, half)), kind))
                nodes.append((len(planes) - 1, starts[k + 1], -2 if i == len(b) - 1 else len(nodes) + 1))
        heads.append(first if brushes else -1)
    return heads


def make_bsp(faces, entities="", vis=None, brushes=None, pixels=None):
    """A BSP with one world node splitting x >= 0 (leaf 1) from x < 0 (leaf 2); leaf 0 = solid.
    faces: [Face]; model 0 = world, 1.. = brush entities (entities text should reference them as *1 ...).
    vis: {leaf: set of visible leaves} (None = no vis lump). Plane per face = its normal (dist irrelevant here).
    brushes: {model: [brush]} what players collide with (box_brush; None = nothing is solid).
    pixels: {texture: (r, g, b)} 16x16 textures of one colour kept in the file (the others are only named)."""
    planes, verts, edges, surfedges, texinfo, flist = [], [], [(0, 0)], [], [], []
    texnames = []
    models, light = {}, b""
    for f in faces:
        if f.tex not in texnames:
            texnames.append(f.tex)
        pl = len(planes)
        n = f.normal if not f.side else tuple(-c for c in f.normal)    # stored plane normal; side flips it back
        planes.append(struct.pack("<3ffi", *n, 0.0, 0))
        ti = len(texinfo)
        texinfo.append(struct.pack("<8f2i", 1, 0, 0, 0, 0, 1, 0, 0, texnames.index(f.tex), 0))
        first = len(surfedges)
        base = len(verts)
        verts += [struct.pack("<3f", *v) for v in f.poly]
        for k in range(len(f.poly)):
            edges.append((base + k, base + (k + 1) % len(f.poly)))
            surfedges.append(len(edges) - 1)
        models.setdefault(f.model, []).append(len(flist))
        styles, ofs = b"\0" * 4, -1
        if f.light:                              # s = x, t = y here (the texinfo above), a luxel each 16 u
            (s0, s1), (t0, t1) = [(min(v[k] for v in f.poly) // 16, -(-max(v[k] for v in f.poly) // 16)) for k in (0, 1)]
            styles, ofs = b"\0\xff\xff\xff", len(light)
            light += b"".join(bytes(f.light(i, j)) for j in range(int(t1 - t0) + 1) for i in range(int(s1 - s0) + 1))
        flist.append(struct.pack("<HHiHH4si", pl, f.side, first, len(f.poly), ti, styles, ofs))
    # faces must be contiguous per model: they are, as long as callers list them model by model
    tex = struct.pack("<i", len(texnames))
    offs, blobs = [], b""
    base = 4 + 4 * len(texnames)
    for name in texnames:
        offs.append(base + len(blobs))
        head = name.encode()[:15].ljust(16, b"\0")
        if pixels and name in pixels:            # four sizes of colour 0, then the palette
            blobs += head + struct.pack("<6I", 16, 16, 40, 296, 360, 376) + bytes(340) + struct.pack("<H", 256)
            blobs += bytes(pixels[name]) * 256 + bytes(2)
        else:
            blobs += head + struct.pack("<6I", 16, 16, 0, 0, 0, 0)
    tex += struct.pack(f"<{len(texnames)}i", *offs) + blobs
    split_plane = len(planes)
    planes.append(struct.pack("<3ffi", 1.0, 0.0, 0.0, 0.0, 0))
    nodes = struct.pack("<i2h6h2H", split_plane, -2, -3, 0, 0, 0, 0, 0, 0, 0, 0)    # child -2 = leaf 1, -3 = leaf 2
    visdata, visofs = b"", {}
    if vis is not None:
        for lf in (1, 2):
            visofs[lf] = len(visdata)
            bits = 0
            for v in vis.get(lf, ()):
                bits |= 1 << (v - 1)
            visdata += bytes([bits]) if bits else b"\0\x01"
    marks, leaves = [], [struct.pack("<2i6h2H4s", -2, -1, 0, 0, 0, 0, 0, 0, 0, 0, b"\0" * 4)]
    for lf in (1, 2):
        fm = len(marks)
        marks += [i for i in models.get(0, []) if faces[i].leaf == lf]
        leaves.append(struct.pack("<2i6h2H4s", -1, visofs.get(lf, -1), 0, 0, 0, 0, 0, 0, fm, len(marks) - fm, b"\0" * 4))
    mlist, clipnodes = [], []
    for m in range(max(models) + 1 if models else 1):
        heads = clip_hulls(brushes.get(m, []), planes, clipnodes) if brushes else [0, 0, 0]
        fl = models.get(m, [])
        pts = [v for i in fl for v in faces[i].poly]          # bounds from the model's faces, as a compiler writes
        mn = [min(v[k] for v in pts) for k in range(3)] if pts else [0.0] * 3
        mx = [max(v[k] for v in pts) for k in range(3)] if pts else [0.0] * 3
        mlist.append(struct.pack("<9f7i", *mn, *mx, 0.0, 0.0, 0.0, 0, *heads, 2, fl[0] if fl else 0, len(fl)))
    lumps = [entities.encode(), b"".join(planes), tex, b"".join(verts), visdata, nodes, b"".join(texinfo),
             b"".join(flist), light, b"".join(struct.pack("<i2h", *n) for n in clipnodes), b"".join(leaves), struct.pack(f"<{len(marks)}H", *marks),
             b"".join(struct.pack("<2H", *e) for e in edges), struct.pack(f"<{len(surfedges)}i", *surfedges),
             b"".join(mlist)]
    out = bytearray(struct.pack("<i", 30) + b"\0" * (15 * 8))
    for i, l in enumerate(lumps):
        struct.pack_into("<ii", out, 4 + 8 * i, len(out), len(l))
        out += l
        out += b"\0" * (-len(out) % 4)
    return bytes(out)


def quad(x0, y0, x1, y1, z):
    """a horizontal square at height z (counter-clockwise seen from above)"""
    return [(x0, y0, z), (x1, y0, z), (x1, y1, z), (x0, y1, z)]


# ------------------------------------------------------------------ Surf Gateway pages
ROW = '''<tr class="border-b"> <td class="px-2 font-data"> {rank} </td> <td class="px-2"> <span class="mr-1"><img alt="x"></span>
<a href="/players/{steam}" data-phx-link="redirect" class="text-accent-3"> {name} </a> </td>
<td class="font-data font-semibold"> <span class="glow-accent-2"> {time} </span> </td>
<td class="text-xs hidden sm:table-cell"> {date} </td> <td class="text-xs"> {ver} </td> <td class="text-xs"> {fps} </td>
<td class="text-center"> {demo} </td> </tr>'''
DEMO = '''<div id="map-demo-1-0"> <a href="https://tv.surfcs.net/demos/{id}" title="Watch demo in SGTV"><span>Watch</span></a>
<a href="/demos/{id}" data-phx-link="redirect" id="map-demo-1-0-download" title="Download demo"><span>Download</span></a> </div>'''


def records_html(rows):
    """rows: dicts with name, steam, time ('00:27.02'), date, ver, fps, demo (id or None), rank (text)"""
    body = "".join(ROW.format(rank=r.get("rank", ""), steam=r.get("steam", "STEAM_0%3A1%3A1"), name=r["name"],
                              time=r["time"], date=r.get("date", "2026-01-01"), ver=r.get("ver", "10210"),
                              fps=r.get("fps", "131"), demo=DEMO.format(id=r["demo"]) if r.get("demo") else "")
                   for r in rows)
    return f'''<html><body><h1>Map Records</h1><table><thead><tr><th>#</th><th>Player</th><th>Time</th><th>Date</th>
<th>Version</th><th>FPS</th><th>Demo</th></tr></thead><tbody>{body}</tbody></table></body></html>'''


def make_zip(files):
    """files: {name: bytes} -> zip bytes"""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        for name, data in files.items():
            zf.writestr(name, data)
    return buf.getvalue()


# ------------------------------------------------------------------ TAS run logs (pipeline/tas.py)
TAS_REC = struct.Struct("<4i3f3ff3f3fi3f3fid")


def make_tas_log(frames):
    """[demo.Frame] (origin = before the frame's move, as a demo) -> run log bytes (108 B per frame: pre =
    this frame's origin, post = the next one's)"""
    out = bytearray()
    for i, f in enumerate(frames):
        nxt = frames[i + 1].origin if i + 1 < len(frames) else f.origin
        pitch, yaw, roll = f.angles
        out += TAS_REC.pack(i, f.msec, f.buttons, 0, 0.0, 0.0, 0.0, yaw, pitch, roll, 100.0,
                            *f.origin, 0.0, 0.0, 0.0, f.onground, *nxt, 0.0, 0.0, 0.0, f.onground, 0.0)
    return bytes(out)


# ------------------------------------------------------------------ studio models (GoldSrc v10)
def make_mdl(verts, strips, bone_pos=(0.0, 0.0, 0.0), parent=-1, numbones=1):
    """a minimal studio model: numbones bones (the first at bone_pos, the rest at 0 under bone 0 unless parent says
    otherwise), one bodypart / model / mesh; verts on bone 0; strips: lists of vertex indexes (negative count = fan
    when given as ("fan", [...]))"""
    head = 244
    bone_off = head
    bp_off = bone_off + 112 * numbones
    model_off = bp_off + 76
    mesh_off = model_off + 112
    vinfo_off = mesh_off + 20
    vert_off = vinfo_off + len(verts)
    tri_off = vert_off + 12 * len(verts)
    cmds = b""
    for s in strips:
        fan = isinstance(s, tuple) and s[0] == "fan"
        idx = s[1] if fan else s
        cmds += struct.pack("<h", -len(idx) if fan else len(idx)) + b"".join(struct.pack("<4h", i, 0, 0, 0) for i in idx)
    cmds += struct.pack("<h", 0)
    d = bytearray(tri_off + len(cmds))
    d[0:4] = b"IDST"
    struct.pack_into("<i", d, 4, 10)
    struct.pack_into("<ii", d, 140, numbones, bone_off)
    struct.pack_into("<ii", d, 164, 0, 0)
    struct.pack_into("<ii", d, 204, 1, bp_off)
    for b in range(numbones):
        o = bone_off + 112 * b
        struct.pack_into("<i", d, o + 32, parent if b == 0 else 0)
        struct.pack_into("<6f", d, o + 64, *(bone_pos if b == 0 else (0.0, 0.0, 0.0)), 0.0, 0.0, 0.0)
        struct.pack_into("<6f", d, o + 88, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0)
    struct.pack_into("<iii", d, bp_off + 64, 1, 1, model_off)
    struct.pack_into("<iiiii", d, model_off + 72, 1, mesh_off, len(verts), vinfo_off, vert_off)
    struct.pack_into("<ii", d, mesh_off, len(strips), tri_off)
    for i, v in enumerate(verts):
        d[vinfo_off + i] = 0
        struct.pack_into("<3f", d, vert_off + 12 * i, *v)
    d[tri_off:] = cmds
    return bytes(d)


def check_credits(t, site):
    """a published folder's first page links to credits.html, and every file that one links to is there"""
    page = lambda f: slurp(os.path.join(site, f)).decode()  # noqa: E731
    t.assertIn('href="credits.html"', page("index.html"))
    here = [x for x in re.findall(r'href="([^"]+)"', page("credits.html")) if "://" not in x]
    t.assertIn("LICENSE.txt", here)
    for f in here:
        t.assertTrue(os.path.isfile(os.path.join(site, *f.split("/"))), f)
    for name in ("RL_CS1.6_Surf", "ReGameDLL_CS", "ReHLDS", "hlstrafe", "hltas", "three.js", "musl", "Emscripten", "LLVM", "github.com/termazz/surf-compare-cs16"):
        t.assertIn(name, page("credits.html"))

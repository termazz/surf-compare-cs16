"""The map's own textures for the viewer (experimental): which texture each mesh triangle has and where.

GoldSrc maps store per face a texinfo (two texture axes s, t + offsets, the texture's number); the pictures are either
inside the .bsp (most surf maps) or in external .wad packs (halflife.wad, cs_*.wad, custom packs): those come from
the Half-Life install (SC_HL_DIR; cstrike/, cstrike_downloads/, valve/), the map's own "wad" list first. A texture
found nowhere keeps the plain colours.

Reads a built map (data/<map>/mesh.bin) and its .bsp; writes next to the mesh:
  tex.bin   int32 n (= mesh.bin's triangles), then per triangle: uint16 texture (0xFFFF = none), float32 uv[6]
  tex.json  [{"name", "w", "h", "file", "alpha"}] in texture-number order (file null = not in the map file)
  tex/<i>.png  the embedded textures the mesh uses (palette PNG; '{' textures: index 255 transparent)

    python pipeline/textures.py surf_demise_b1 --data <data> --cache <cache>
"""
import argparse
import json
import math
import os
import re
import struct
import sys
import zlib

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import bspmesh  # noqa: E402

NONE = 0xFFFF
# the game's texture packs (Half-Life install): valve/, cstrike/, and the downloads folder (custom map packs)
HL_DIR = os.environ.get("SC_HL_DIR", r"C:\Program Files (x86)\Steam\steamapps\common\Half-Life")
WAD_DIRS = ("cstrike", "cstrike_downloads", "valve")


def _wad_files():
    """{lower-case file name: path} of every .wad in the game folders (the first folder wins on a clash)"""
    out = {}
    for sub in WAD_DIRS:
        d = os.path.join(HL_DIR, sub)
        if os.path.isdir(d):
            for f in sorted(os.listdir(d)):
                if f.lower().endswith(".wad"):
                    out.setdefault(f.lower(), os.path.join(d, f))
    return out


def _wad_textures(path):
    """{lower-case name: miptex bytes} of a WAD3 file"""
    with open(path, "rb") as fh:
        b = fh.read()
    if b[:4] not in (b"WAD3", b"WAD2"):
        return {}
    n, diro = struct.unpack_from("<2i", b, 4)
    out = {}
    for i in range(n):
        pos, disk, size, typ, comp = struct.unpack_from("<3i2B", b, diro + 32 * i)
        name = b[diro + 32 * i + 16:diro + 32 * i + 32].split(b"\0")[0].decode("latin1").lower()
        if typ == 0x43 and not comp:
            out.setdefault(name, b[pos:pos + disk])
    return out


def _miptex(blob, o=0):
    """(w, h, pixels, palette) of a miptex at blob[o:] that holds its pictures, else None"""
    nm, w, h, m0, m1, m2, m3 = struct.unpack_from("<16s6I", blob, o)
    if not m0:
        return None
    pal_at = o + m3 + (w // 8) * (h // 8) + 2
    return w, h, blob[o + m0:o + m0 + w * h], blob[pal_at:pal_at + 768]


def fill_from_wads(texs, wad_key):
    """the textures the map file doesn't hold, from the game's packs: the map's own "wad" list first (in order),
    then every other installed pack -> names still missing"""
    files = _wad_files()
    named = [os.path.basename(w.replace("\\", "/")).lower() for w in wad_key.split(";") if w.strip()]
    order = [files[w] for w in named if w in files] + [p for w, p in files.items() if w not in named]
    missing = {t["name"] for t in texs if t["pix"] is None and t["name"]}
    for p in order:
        if not missing:
            break
        try:
            got = _wad_textures(p)
        except OSError:
            continue
        for t in texs:
            if t["pix"] is None and t["name"] in missing and t["name"] in got:
                m = _miptex(got[t["name"]])
                if m:
                    t["w"], t["h"], t["pix"], t["pal"] = m
                    t["wad"] = os.path.basename(p)
        missing = {t["name"] for t in texs if t["pix"] is None and t["name"]}
    return sorted(missing)


KEY_Q = 0.5                       # triangles are matched on a 0.5 u grid ...
KEY_EPS = 0.02                    # ... a coordinate this close to a cell border is tried on both sides (float32 vs
                                  # double: model vertices often sit exactly on .25)


def _key(tri):
    return tuple(math.floor(c / KEY_Q + 0.5) for c in tri)


def _lookup(d, tri):
    """d[_key(tri)], also trying the neighbour cell of every coordinate that sits on a cell border"""
    base = [c / KEY_Q + 0.5 for c in tri]
    opts = []
    for x in base:
        f = math.floor(x)
        r = x - f
        opts.append((f, f - 1) if r < KEY_EPS / KEY_Q else (f, f + 1) if r > 1 - KEY_EPS / KEY_Q else (f,))
    keys = [()]
    for o in opts:
        keys = [k + (v,) for k in keys for v in o]
        if len(keys) > 64:
            keys = keys[:64]
    for k in keys:
        if k in d:
            return d[k]
    return None


def face_uvs(path):
    """{rounded triangle: (texture number, u0, v0, u1, v1, u2, v2)} for every brush face, triangulated and wound as
    bspmesh._bsp_tris does (same fan, same front-side swap), so mesh.bin's triangles find theirs; + the texture list"""
    d = bspmesh.read_bytes(path)
    lumps = [struct.unpack_from("<ii", d, 4 + 8 * i) for i in range(15)]

    def lump(i):
        o, n = lumps[i]
        return d[o:o + n]
    verts = [struct.unpack_from("<3f", lump(3), 12 * i) for i in range(lumps[3][1] // 12)]
    edges = [struct.unpack_from("<2H", lump(12), 4 * i) for i in range(lumps[12][1] // 4)]
    surfedges = struct.unpack_from(f"<{lumps[13][1] // 4}i", lump(13), 0)
    planes = [struct.unpack_from("<3f", lump(1), 20 * i) for i in range(lumps[1][1] // 20)]
    texinfo = [struct.unpack_from("<8f2i", lump(6), 40 * i) for i in range(lumps[6][1] // 40)]
    texl = lump(2)
    ntex = struct.unpack_from("<i", texl, 0)[0]
    offs = struct.unpack_from(f"<{ntex}i", texl, 4)
    texs = []
    for o in offs:
        if o < 0:
            texs.append({"name": "", "w": 16, "h": 16, "pix": None})
            continue
        nm, w, h, m0, m1, m2, m3 = struct.unpack_from("<16s6I", texl, o)
        t = {"name": nm.split(b"\0")[0].decode("latin1").lower(), "w": w, "h": h, "pix": None}
        if m0:                                           # embedded: mip 0 + the palette after mip 3
            pal_at = o + m3 + (w // 8) * (h // 8) + 2
            t["pix"] = texl[o + m0:o + m0 + w * h]
            t["pal"] = texl[pal_at:pal_at + 768]
        texs.append(t)
    wk = re.search(r'"wad"\s+"([^"]*)"', lump(0).decode("latin1", "replace"))
    missing = fill_from_wads(texs, wk.group(1) if wk else "") if any(t["pix"] is None and t["name"] for t in texs) else []
    out = {}
    for m in range(lumps[14][1] // 64):
        mo = struct.unpack_from("<9f7i", lump(14), 64 * m)
        org = mo[6:9]
        for fi in range(mo[14], mo[14] + mo[15]):
            pl, side, fe, ne, ti = struct.unpack_from("<HHiHH", lump(7), 20 * fi)[:5]
            sx, sy, sz, so, tx, ty, tz, to, mip, _ = texinfo[ti]
            tw, th = (texs[mip]["w"], texs[mip]["h"]) if mip < len(texs) else (16, 16)
            raw = []
            for k in range(fe, fe + ne):
                se = surfedges[k]
                raw.append(verts[edges[se][0]] if se >= 0 else verts[edges[-se][1]])
            uv = [((v[0] * sx + v[1] * sy + v[2] * sz + so) / tw, (v[0] * tx + v[1] * ty + v[2] * tz + to) / th) for v in raw]
            poly = [(v[0] + org[0], v[1] + org[1], v[2] + org[2]) for v in raw]
            pn = planes[pl] if pl < len(planes) else (0.0, 0.0, 1.0)
            if side:
                pn = (-pn[0], -pn[1], -pn[2])
            for k in range(1, len(poly) - 1):
                (a, ua), (b, ub), (c, uc) = (poly[0], uv[0]), (poly[k], uv[k]), (poly[k + 1], uv[k + 1])
                ux, uy, uz = b[0] - a[0], b[1] - a[1], b[2] - a[2]
                vx, vy, vz = c[0] - a[0], c[1] - a[1], c[2] - a[2]
                if (uy * vz - uz * vy) * pn[0] + (uz * vx - ux * vz) * pn[1] + (ux * vy - uy * vx) * pn[2] < 0:
                    b, c, ub, uc = c, b, uc, ub
                out[_key(a + b + c)] = (mip,) + ua + ub + uc
    return out, texs, missing


def model_uvs(ents, get_model, texs, log=print):
    """the placed studio models' triangles (world space, both windings as bspmesh.build adds them) ->
    {rounded triangle: (texture number, uv...)}; their skins are appended to texs"""
    import studio
    out, cache, slot = {}, {}, {}
    for mdl, org, ang in studio.placed(ents):
        key = mdl.lower()
        if key not in cache:
            cache[key] = None
            try:
                data = get_model(mdl)
                if data:
                    tris, meta = studio.load(data, uv=True)
                    sk = studio.skins(data)
                    if not sk:                                   # textures in a file of their own: models/x/yT.mdl
                        td = get_model(mdl[:-4] + "T.mdl")
                        sk = studio.skins(td) if td else {}
                    cache[key] = (tris, meta, sk)
            except Exception as e:                               # a broken / missing model: plain colours
                log(f"  {mdl}: no textures ({e})")
        got = cache[key]
        if not got:
            continue
        tris, meta, sk = got
        M = studio._angle_matrix([-ang[0], ang[1], ang[2]], org)
        for t, mt in zip(tris, meta):
            ref = mt[0]
            if ref not in sk:
                continue
            if (key, ref) not in slot:
                name, w, h, pix, pal, masked = sk[ref]
                slot[(key, ref)] = len(texs)
                texs.append({"name": f"{mdl}:{name}".lower(), "w": w, "h": h, "pix": pix, "pal": pal,
                             "alpha": masked, "wad": "model"})
            ti = slot[(key, ref)]
            w, h = texs[ti]["w"], texs[ti]["h"]
            a, b, c = (studio._apply(M, v) for v in t)
            ua, ub, uc = (mt[1] / w, mt[2] / h), (mt[3] / w, mt[4] / h), (mt[5] / w, mt[6] / h)
            out.setdefault(_key(a + b + c), (ti,) + ua + ub + uc)
            out.setdefault(_key(a + c + b), (ti,) + ua + uc + ub)
    return out


BUDGET_PX = 12_000_000            # all of a map's pictures together (~ 6-8 MB of PNG)


def _shrunk(w, h, cap):
    f = 1
    while max(w, h) // f > cap and min(w, h) // f >= 16:
        f *= 2
    return w // f, h // f, (w // f) * (h // f), f


def shrink(w, h, pix, cap):
    """a palette picture halved until its longer side <= cap (every 2nd pixel: palette pictures can't average)"""
    w2, h2, _, f = _shrunk(w, h, cap)
    if f == 1:
        return w, h, pix
    return w2, h2, b"".join(pix[y * f * w:y * f * w + w:f] for y in range(h2))


def png(w, h, pix, pal, alpha):
    """a palette PNG (colour type 3) from 8-bit indices"""
    def chunk(t, data):
        return struct.pack(">I", len(data)) + t + data + struct.pack(">I", zlib.crc32(t + data) & 0xFFFFFFFF)
    rows = b"".join(b"\0" + pix[y * w:(y + 1) * w] for y in range(h))
    body = chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 3, 0, 0, 0)) + chunk(b"PLTE", pal)
    if alpha:
        body += chunk(b"tRNS", b"\xff" * 255 + b"\0")
    return b"\x89PNG\r\n\x1a\n" + body + chunk(b"IDAT", zlib.compress(rows, 9)) + chunk(b"IEND", b"")


def write(bsp, mdir, get_model=None, log=print):
    """tex.bin / tex.json / tex/*.png for the built map in mdir -> (triangles textured, all triangles, files bytes,
    texture names found nowhere). get_model(path) -> bytes: the studio models' own skins too"""
    with open(os.path.join(mdir, "mesh.bin"), "rb") as fh:
        buf = fh.read()
    n = struct.unpack_from("<i", buf, 0)[0]
    tris = struct.unpack_from(f"<{n * 9}f", buf, 4)
    uvs, texs, missing = face_uvs(bsp)
    if get_model:
        for k, v in model_uvs(bspmesh.entity_text(bsp), get_model, texs, log).items():
            uvs.setdefault(k, v)
    rec, used = [], set()
    for i in range(n):
        hit = _lookup(uvs, tris[i * 9:i * 9 + 9])
        if hit and texs[hit[0]]["pix"] is not None:
            rec.append(struct.pack("<H6f", *hit))
            used.add(hit[0])
        else:
            rec.append(struct.pack("<H6f", NONE, 0, 0, 0, 0, 0, 0))
    tdir = os.path.join(mdir, "tex")
    os.makedirs(tdir, exist_ok=True)
    for f in os.listdir(tdir):
        os.remove(os.path.join(tdir, f))
    # a page budget: model ramps (boreas, demise) carry hundreds of 512 px pictures, ~80 MB. Their uv is relative, so
    # every picture's side is capped (largest cap that fits the budget; brush textures are small and rarely hit it)

    cap = next((c for c in (1024, 512, 256, 128, 64) if sum(_shrunk(texs[i]["w"], texs[i]["h"], c)[2] for i in used)
                <= BUDGET_PX), 64)
    size = 0
    listing = []
    for i, t in enumerate(texs):
        alpha = t["name"].startswith("{") or bool(t.get("alpha"))
        e = {"name": t["name"], "w": t["w"], "h": t["h"], "file": None, "alpha": alpha, "wad": t.get("wad")}
        if i in used:
            w, h, pix = shrink(t["w"], t["h"], t["pix"], cap)
            data = png(w, h, pix, t["pal"], alpha)
            e["file"] = f"tex/{i}.png"
            with open(os.path.join(mdir, e["file"]), "wb") as fh:
                fh.write(data)
            size += len(data)
        listing.append(e)
    with open(os.path.join(mdir, "tex.bin"), "wb") as fh:
        fh.write(struct.pack("<i", n) + b"".join(rec))
    with open(os.path.join(mdir, "tex.json"), "w", encoding="utf-8") as fh:
        json.dump(listing, fh)
    return sum(1 for r in rec if r[:2] != b"\xff\xff"), n, size, missing


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("maps", nargs="+")
    ap.add_argument("--data", required=True)
    ap.add_argument("--cache", required=True)
    a = ap.parse_args()
    import sg
    if a.maps == ["all"]:
        a.maps = sorted(f for f in os.listdir(a.data) if os.path.exists(os.path.join(a.data, f, "mesh.bin")))
    for m in a.maps:
        got, n, size, missing = write(os.path.join(a.cache, m, m + ".bsp"), os.path.join(a.data, m),
                                      lambda p, m=m: sg.model(m, p, a.cache))
        print(f"{m}: {got} of {n} triangles textured, {size / 1e6:.1f} MB of pictures"
              + (f"; not found: {', '.join(missing)}" if missing else ""))


if __name__ == "__main__":
    main()

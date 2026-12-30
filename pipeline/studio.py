"""Studio models (.mdl) a map places -> world-space triangles for the map mesh.

Some maps draw their ramps and rock as studio models placed by entities (surf_boreas_b3, surf_demise_b1): the BSP
holds only a skybox and invisible collision there, so without the models the viewer shows no ramps at all.
GoldSrc studio v10: bones at sequence 0 frame 0, bodyparts -> submodel 0 ->
meshes -> triangle strips / fans, vertices bound to bones; the entity transform like R_StudioSetUpTransform (origin,
angles with pitch negated). Model files are untrusted downloads: every read is bounds-checked and a broken model is
skipped (ValueError), never a hang (strip loops are bounded by the file size, triangles capped).
Skipped: sprites, additive models (rendermode 5: snow, glow - see-through effects), and models with "snow", "cloud"
or "fx" in their file name (bor_snow, bor3d_cloud, bor_endfx on boreas).
"""
import math
import re
import struct

MAX_TRIS = 400000                 # per model; a hostile file can't make the build allocate without end
EFFECT_RE = re.compile(r"snow|cloud|fx|glow|light_beam", re.I)
MODEL_RE = re.compile(r"^models/[A-Za-z0-9_\-]+(/[A-Za-z0-9_\-]+)*\.mdl$", re.I)


def placed(entity_text):
    """the map's studio model entities -> [(model path, origin, angles)] for the ones drawn solid"""
    out = []
    for e in re.findall(r"\{([^}]*)\}", entity_text):
        kv = dict(re.findall(r'"([^"]*)"\s+"([^"]*)"', e))
        mdl = kv.get("model", "").replace("\\", "/")
        if not MODEL_RE.match(mdl) or kv.get("rendermode") == "5" or EFFECT_RE.search(mdl.rsplit("/", 1)[-1]):
            continue
        try:
            org = [float(v) for v in kv.get("origin", "0 0 0").split()][:3]
            ang = [float(v) for v in kv.get("angles", "0 0 0").split()][:3]
        except ValueError:
            continue
        if len(org) == 3 and len(ang) == 3 and all(map(math.isfinite, org + ang)):
            out.append((mdl, org, ang))
    return out


def _angle_quat(a):
    sy, cy = math.sin(a[2] * .5), math.cos(a[2] * .5)
    sp, cp = math.sin(a[1] * .5), math.cos(a[1] * .5)
    sr, cr = math.sin(a[0] * .5), math.cos(a[0] * .5)
    return (sr * cp * cy - cr * sp * sy, cr * sp * cy + sr * cp * sy,
            cr * cp * sy - sr * sp * cy, cr * cp * cy + sr * sp * sy)


def _quat_mat(q, t):
    x, y, z, w = q
    return [[1 - 2 * y * y - 2 * z * z, 2 * x * y - 2 * w * z, 2 * x * z + 2 * w * y, t[0]],
            [2 * x * y + 2 * w * z, 1 - 2 * x * x - 2 * z * z, 2 * y * z - 2 * w * x, t[1]],
            [2 * x * z - 2 * w * y, 2 * y * z + 2 * w * x, 1 - 2 * x * x - 2 * y * y, t[2]]]


def _mat_mul(a, b):
    return [[sum(a[i][k] * b[k][j] for k in range(3)) + (a[i][3] if j == 3 else 0) for j in range(4)] for i in range(3)]


def _apply(m, v):
    return (m[0][0] * v[0] + m[0][1] * v[1] + m[0][2] * v[2] + m[0][3],
            m[1][0] * v[0] + m[1][1] * v[1] + m[1][2] * v[2] + m[1][3],
            m[2][0] * v[0] + m[2][1] * v[1] + m[2][2] * v[2] + m[2][3])


def _angle_matrix(ang_deg, origin):
    p, y, r = (math.radians(a) for a in ang_deg)
    sp, cp, sy, cy, sr, cr = math.sin(p), math.cos(p), math.sin(y), math.cos(y), math.sin(r), math.cos(r)
    return [[cp * cy, sr * sp * cy - cr * sy, cr * sp * cy + sr * sy, origin[0]],
            [cp * sy, sr * sp * sy + cr * cy, cr * sp * sy - sr * cy, origin[1]],
            [-sp, sr * cp, cr * cp, origin[2]]]


def load(d, uv=False):
    """a .mdl file's bytes -> triangles in model space [((x,y,z),(x,y,z),(x,y,z)), ...]; ValueError if malformed.
    uv=True -> (triangles, [(skin ref, s0, t0, s1, t1, s2, t2) per triangle]) - s, t in texels of that skin's texture"""
    def u(fmt, off):
        if off < 0 or off + struct.calcsize(fmt) > len(d):
            raise ValueError("studio model: read outside the file")
        return struct.unpack_from(fmt, d, off)

    if d[:4] != b"IDST" or u("<i", 4)[0] != 10:
        raise ValueError("not a v10 studio model")
    numbones, boneindex = u("<ii", 140)
    numseq, seqindex = u("<ii", 164)
    numbodyparts, bodypartindex = u("<ii", 204)
    if not (0 < numbones <= 128 and 0 <= numbodyparts <= 32):
        raise ValueError("studio model: implausible bone / bodypart count")
    bones = []
    for b in range(numbones):
        o = boneindex + b * 112
        parent = u("<i", o + 32)[0]
        if parent >= b:
            raise ValueError("studio model: a bone's parent comes after it")
        bones.append((parent, list(u("<6f", o + 64)), u("<6f", o + 88)))
    vals = [list(b[1]) for b in bones]
    if numseq > 0 and u("<i", seqindex + 156)[0] == 0:          # sequence 0, frame 0 (only from the main file)
        animindex = u("<i", seqindex + 124)[0]
        for b in range(numbones):
            ao = animindex + b * 12
            offs = u("<6H", ao)
            for j in range(6):
                if offs[j]:
                    vals[b][j] = bones[b][1][j] + u("<h", ao + offs[j] + 2)[0] * bones[b][2][j]
    mats = []
    for b in range(numbones):
        m = _quat_mat(_angle_quat(vals[b][3:6]), vals[b][0:3])
        mats.append(_mat_mul(mats[bones[b][0]], m) if bones[b][0] >= 0 else m)
    tris, meta = [], []
    for bp in range(numbodyparts):
        nummodels, _base, modelindex = u("<iii", bodypartindex + bp * 76 + 64)
        if nummodels < 1:
            continue
        nummesh, meshindex, numverts, vertinfoindex, vertindex = u("<iiiii", modelindex + 72)
        if not (0 <= numverts <= 65536 and 0 <= nummesh <= 4096):
            raise ValueError("studio model: implausible vertex / mesh count")
        vbone = u(f"<{numverts}B", vertinfoindex) if numverts else ()
        if any(b >= numbones for b in vbone):
            raise ValueError("studio model: a vertex on a missing bone")
        raw = u(f"<{numverts * 3}f", vertindex) if numverts else ()
        verts = [_apply(mats[vbone[i]], raw[3 * i:3 * i + 3]) for i in range(numverts)]
        for m in range(nummesh):
            p, skinref = u("<iii", meshindex + 20 * m)[1:3]
            while True:                                # each step moves p forward: ends within the file
                n = u("<h", p)[0]
                p += 2
                if n == 0:
                    break
                fan, n = n < 0, abs(n)
                cmd = [u("<h2xhh", p + 8 * k) for k in range(n)]           # vertex, (normal), s, t
                idx = [c[0] for c in cmd]
                p += 8 * n
                if any(not 0 <= i < numverts for i in idx):
                    raise ValueError("studio model: a triangle on a missing vertex")
                for k in range(2, n):
                    if fan:
                        t = (idx[0], idx[k - 1], idx[k])
                    else:
                        t = (idx[k - 2], idx[k - 1], idx[k]) if k % 2 == 0 else (idx[k - 1], idx[k - 2], idx[k])
                    tris.append((verts[t[0]], verts[t[1]], verts[t[2]]))
                    if uv:
                        j = (0, k - 1, k) if fan else (k - 2, k - 1, k) if k % 2 == 0 else (k - 1, k - 2, k)
                        meta.append((skinref,) + tuple(c for q in j for c in cmd[q][1:3]))
                if len(tris) > MAX_TRIS:
                    raise ValueError("studio model: too many triangles")
    return (tris, meta) if uv else tris


def skins(d):
    """a .mdl's textures as used by skin family 0 -> {skin ref: (name, w, h, pixels, palette, masked)}; {} when the
    file holds none (they're then in <name>T.mdl beside it: call this on that file's bytes)"""
    def u(fmt, off):
        if off < 0 or off + struct.calcsize(fmt) > len(d):
            raise ValueError("studio model: read outside the file")
        return struct.unpack_from(fmt, d, off)
    numtex, texindex, _dataindex, numskinref, numfam, skinindex = u("<6i", 180)
    if not (0 < numtex <= 256 and 0 <= numskinref <= 256):
        return {}
    texs = []
    for i in range(numtex):
        o = texindex + 80 * i
        name = d[o:o + 64].split(b"\0")[0].decode("latin1")
        flags, w, h, at = u("<4i", o + 64)
        if not (0 < w <= 4096 and 0 < h <= 4096):
            raise ValueError("studio model: implausible texture size")
        u("<B", at + w * h + 767)                                   # pixels + palette inside the file
        texs.append((name, w, h, d[at:at + w * h], d[at + w * h:at + w * h + 768], bool(flags & 0x40)))
    ref = u(f"<{numskinref}h", skinindex) if numfam > 0 and numskinref else tuple(range(numtex))
    return {r: texs[t] for r, t in enumerate(ref) if 0 <= t < numtex}


def world_tris(entity_text, get_model, log=print):
    """the map's placed studio models in world space -> [(9 floats), ...]. get_model(path) -> bytes or None (missing).
    A model that is missing or broken is skipped and reported once."""
    cache, out, bad = {}, [], []
    for mdl, org, ang in placed(entity_text):
        key = mdl.lower()
        if key not in cache:
            data = get_model(mdl)
            try:
                cache[key] = load(data) if data else None
            except ValueError as e:
                cache[key] = None
                bad.append(f"{mdl} ({e})")
            if data is None:
                bad.append(f"{mdl} (not found)")
        local = cache[key]
        if not local:
            continue
        M = _angle_matrix([-ang[0], ang[1], ang[2]], org)      # R_StudioSetUpTransform negates pitch
        for t in local:
            a, b, c = _apply(M, t[0]), _apply(M, t[1]), _apply(M, t[2])
            out.append((*a, *b, *c))
    if bad:
        log(f"  studio models skipped: {len(bad)} - " + ", ".join(bad[:5]) + (" ..." if len(bad) > 5 else ""))
    return out

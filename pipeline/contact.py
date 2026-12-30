"""Per-frame movement state from positions: on the ground, touching a surface (surf ramp / wall), keys held, and the
touched face's normal from the map.

Surface contact: in the air a player falls with exactly gravity (800 u/s^2); a ramp pushes back, so the vertical
acceleration from the positions (second difference) departs from -800. Checked against a TAS log's exact game
velocities (surf_ancientmemories best, 3668 frames): 752 of 755 contact frames found, 6 false (residual > 50 u/s^2;
free-air noise is ~3 u/s^2, contact is ~300-4000). Surf Gateway demos show the same clean split.
Trigger pushes and sv_maxvelocity clamps can also bend a fall, so "contact" means "something other than gravity".

The touched face: the map's solid faces (bspmesh triangles) the player's hull box (32 x 32 x 72, 36 when ducking) rests
on: the nearest face the box reaches (the clip hull lets it overlap the drawn face by up to ~16 u on slopes) whose
projection covers the player. Needs numpy (without
it: no normals, contact still flagged). Studio-model and clip-brush ramps have no face here.
"""
import math

GRAVITY = 800.0
CONTACT_RESID = 50.0        # u/s^2 above -gravity: something pushes back
OVERLAP_U = 20.0            # how far the plain hull box may reach into a drawn face (clip-hull expansion)
TELEPORT_U = 400.0

GROUND, CONTACT, LEFT, RIGHT, FORWARD, BACK, JUMP, DUCK, FACE, DUCKED = 1, 2, 4, 8, 16, 32, 64, 128, 256, 512
TIME_TO_DUCK_MS = 400       # pm_shared: holding duck on the ground this long before the hull shrinks
IN_JUMP, IN_DUCK, IN_FORWARD, IN_BACK, IN_MOVELEFT, IN_MOVERIGHT = 2, 4, 8, 16, 512, 1024
KEYS = ((IN_MOVELEFT, LEFT), (IN_MOVERIGHT, RIGHT), (IN_FORWARD, FORWARD), (IN_BACK, BACK), (IN_JUMP, JUMP),
        (IN_DUCK, DUCK))


def _dist(a, b):
    return math.sqrt((a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2)


def vertical_residual(frames):
    """per frame: vertical acceleration + gravity (u/s^2) from the positions; 0 at the ends and around teleports.
    Frame i's origin is at the time before its own move (cum msec), as in track.py."""
    n = len(frames)
    out = [0.0] * n
    for i in range(1, n - 1):
        a, b = frames[i - 1].msec / 1000.0, frames[i].msec / 1000.0
        p0, p1, p2 = frames[i - 1].origin, frames[i].origin, frames[i + 1].origin
        if a <= 0 or b <= 0 or _dist(p0, p1) > TELEPORT_U or _dist(p1, p2) > TELEPORT_U:
            continue
        out[i] = ((p2[2] - p1[2]) / b - (p1[2] - p0[2]) / a) / ((a + b) / 2) + GRAVITY
    return out


def ducked(frames):
    """per frame: is the player's hull the short (ducked) one at this frame's origin. The engine's PM_Duck rules:
    a duck press in the air shrinks the hull at once; on the ground only after the key is held TIME_TO_DUCK_MS
    (the origin drops 18 u then), or at once if the player leaves the ground meanwhile; releasing stands up (a tap
    on the ground that never finished = the duck-tap: the origin rises 18 u). The demo's own viewheight just copies
    the key, so it can't tell. Not modelled: a ceiling that blocks standing up (the hull stays short)."""
    out, is_ducked, in_duck, held = [], False, False, 0
    for f in frames:
        out.append(is_ducked)                     # origin i = before move i: the state the previous moves left
        if f.buttons & IN_DUCK:
            if not is_ducked and not in_duck:
                in_duck, held = True, 0
            if in_duck:
                held += f.msec
                if held >= TIME_TO_DUCK_MS or not f.onground:
                    is_ducked, in_duck = True, False
        else:
            is_ducked = in_duck = False
    return out


def flags(frames):
    """per frame: GROUND / CONTACT / key bits / DUCKED (see the constants)"""
    res = vertical_residual(frames)
    out = []
    for f, r, d in zip(frames, res, ducked(frames)):
        # contact even with the ground flag: at a curved ramp's bottom demos flag "on ground" while the player keeps
        # surfing (one run on ancientmemories: 1456 u/s steady, where real ground friction takes ~40 u/s a frame); the
        # face touched (steep = ramp, flat = floor) decides
        v = (GROUND if f.onground else 0) | (CONTACT if r > CONTACT_RESID else 0) | (DUCKED if d else 0)
        for b, bit in KEYS:
            if f.buttons & b:
                v |= bit
        out.append(v)
    return out


class Surfaces:
    """the map's solid triangles, bucketed on a 256 u grid, for "which face is the hull resting on" lookups"""
    CELL = 256.0
    REACH = 80.0                # hull half-diagonal + margin

    def __init__(self, tris):
        try:
            import numpy as np
        except ImportError:      # no numpy: no normals
            self.np = None
            return
        self.np = np
        T = np.asarray([t for t, k in tris if k in (1, 3)], dtype=np.float64).reshape(-1, 3, 3)
        if not len(T):
            self.np = None
            return
        a, b, c = T[:, 0], T[:, 1], T[:, 2]
        n = np.cross(b - a, c - a)
        ln = np.linalg.norm(n, axis=1)
        ok = ln > 1e-6
        self.a, self.b, self.c, self.n = a[ok], b[ok], c[ok], n[ok] / ln[ok][:, None]
        self.d = np.einsum("ij,ij->i", self.n, self.a)
        lo = np.minimum(np.minimum(self.a, self.b), self.c)
        hi = np.maximum(np.maximum(self.a, self.b), self.c)
        self.grid = {}
        for i in range(len(self.a)):
            for gx in range(int(lo[i, 0] // self.CELL), int(hi[i, 0] // self.CELL) + 1):
                for gy in range(int(lo[i, 1] // self.CELL), int(hi[i, 1] // self.CELL) + 1):
                    self.grid.setdefault((gx, gy), []).append(i)

    def normal_at(self, origin, ducked=False):
        """unit normal of the face the hull at `origin` rests on (facing the player), or None"""
        np = self.np
        if np is None:
            return None
        x, y, z = origin
        cand = set()
        for gx in range(int((x - self.REACH) // self.CELL), int((x + self.REACH) // self.CELL) + 1):
            for gy in range(int((y - self.REACH) // self.CELL), int((y + self.REACH) // self.CELL) + 1):
                cand.update(self.grid.get((gx, gy), ()))
        if not cand:
            return None
        idx = np.fromiter(cand, dtype=np.int64)
        n, d = self.n[idx], self.d[idx]
        o = np.asarray(origin, dtype=np.float64)
        hz = 18.0 if ducked else 36.0
        dist = n @ o - d
        side = np.where(dist < 0, -1.0, 1.0)            # the player may be on either side of a two-sided brush face
        nn = n * side[:, None]
        support = 16 * np.abs(nn[:, 0]) + 16 * np.abs(nn[:, 1]) + hz * np.abs(nn[:, 2])
        gap = np.abs(dist) - support
        # the game collides with the compiler's expanded clip hull, not the drawn face: on surf_lowestbidder's and
        # ancientmemories' sloped ramps the hull centre sits ~23.5 u from the face, 11-16 u inside the plain box
        # support. So: faces the box reaches (overlap up to OVERLAP_U) whose projection covers the player; nearest wins
        near = (gap > -OVERLAP_U) & (gap < 2.0)
        if not near.any():
            return None
        p = o[None, :] - nn * np.abs(dist)[:, None]
        a, b, c = self.a[idx], self.b[idx], self.c[idx]
        inside = _in_tri(np, p, a, b, c, n, margin=24.0)
        good = near & inside
        if not good.any():
            return None
        k = np.argmin(np.where(good, np.abs(dist), 1e9))
        return tuple(float(v) for v in nn[k])


def _in_tri(np, p, a, b, c, n, margin):
    """is p (projected on the triangle's plane) inside triangle abc, allowing `margin` u past its edges"""
    out = np.ones(len(p), dtype=bool)
    for u, v in ((a, b), (b, c), (c, a)):
        e = v - u
        en = np.cross(e, n)                       # points out of the triangle (CCW winding seen from the front)
        en /= np.maximum(np.linalg.norm(en, axis=1), 1e-9)[:, None]
        # the inward side is where the third vertex is
        w = np.where(np.einsum("ij,ij->i", en, (a + b + c) / 3 - u)[:, None] > 0, -en, en)
        out &= np.einsum("ij,ij->i", w, p - u) <= margin
    return out

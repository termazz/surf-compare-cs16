"""Demo frames -> a compact run track for the viewer.

Track file: float32 records of FIELDS (12 floats = 48 bytes per frame, ~6 KB per second of run):
  t      ms on the run's own clock: 0 = the timer start (align.py, else the tail estimate), summed from the frames' msec
  x y z  origin
  yaw pitch
  speed  horizontal speed (u/s) from the positions, NOT the demo's stored velocity
  vz     vertical speed (u/s) from the positions
  flags  contact.py bits: 1 on the ground, 2 surface contact (a fall that isn't gravity), 256 a map face found there
         (a ramp / wall: nx ny nz), 512 the short (ducked) hull at this origin; keys 4 left 8 right 16 forward 32 back
         64 jump 128 duck
  nx ny nz  the touched face's normal (facing the player), 0 0 0 when none

Timer start: given by align.py (start zone aligned across the runs, ~+-20 ms, 13 ms on the checked maps; or the
start-button press), else the tail estimate: the demos keep recording ~2 s after the finish (1887-2084 ms seen), so
start = demo end - official time - POST_ROLL_MS (up to ~0.15 s off). Gate A -> B times in the viewer don't depend on it.
"""
import itertools
import math
import struct

import contact
import demo

FIELDS = ("t", "x", "y", "z", "yaw", "pitch", "speed", "vz", "flags", "nx", "ny", "nz")
POST_ROLL_MS = 2040
TELEPORT_U = 400.0          # a jump this far in one frame is a teleport (map's stage teleports / resets)
KEEP_BEFORE_MS = 300        # keep this much of the lead-in before the timer start
KEEP_AFTER_MS = 300         # and of the tail after the finish


def _dist(a, b):
    return math.sqrt((a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2)


def build(frames, official_ms, t0_ms=None, surfaces=None, before=KEEP_BEFORE_MS, clock=None):
    """-> (packed bytes, info dict). frames: demo.read()'s list; official_ms: the records page's time; t0_ms: the timer
    start in demo ms (align.py); None = the tail estimate. surfaces: contact.Surfaces of the map (ramp face normals);
    None = flags only. before: how many ms of the lead-in to keep. clock: how long each frame really was, in ms, when that
    isn't its msec (CS 1.6 at 131.5 fps moves the player by 7 or 8 ms in frames of 7.605): t counts in it, and t0_ms does,
    but a speed is how far a frame moved the player over its msec, or it jumps by a tenth from frame to frame."""
    n = len(frames)
    if n < 10:
        raise ValueError("demo too short")
    pos = [list(f.origin) for f in frames]
    moved = [0, *itertools.accumulate(f.msec for f in frames)]
    cum = moved if clock is None else [0, *itertools.accumulate(clock)]
    total = cum.pop()
    # repair: a single frame frozen in place while the run moves on both sides (built-demo artifact) -> interpolate.
    # Not the first frame after standing still (the previous frame must already be moving)
    repaired = 0
    for i in range(2, n - 1):
        if (pos[i] == pos[i - 1] and _dist(pos[i - 1], pos[i - 2]) > 0.5
                and 1.0 < _dist(pos[i + 1], pos[i - 1]) < TELEPORT_U):
            w = (moved[i] - moved[i - 1]) / max(moved[i + 1] - moved[i - 1], 1)
            pos[i] = [pos[i - 1][k] + w * (pos[i + 1][k] - pos[i - 1][k]) for k in range(3)]
            repaired += 1
    jump = [False] * n                   # jump[i]: a teleport between frame i-1 and i
    for i in range(1, n):
        jump[i] = _dist(pos[i], pos[i - 1]) > TELEPORT_U

    def vel(i):
        a, b = i - 1, i + 1                                  # central difference, one-sided across a teleport
        if a < 0 or jump[i]:
            a = i
        if b >= n or jump[b]:
            b = i
        if a == b:
            return 0.0, 0.0
        dt = (moved[b] - moved[a]) / 1000.0
        if dt <= 0:
            return 0.0, 0.0
        return (math.hypot(pos[b][0] - pos[a][0], pos[b][1] - pos[a][1]) / dt, (pos[b][2] - pos[a][2]) / dt)

    if t0_ms is None:
        t0 = total - official_ms - POST_ROLL_MS
        if t0 < 0:
            t0 = 0                                           # demo shorter than expected: start at its first frame
    else:
        t0 = t0_ms
    i0 = next((i for i in range(n) if cum[i] >= t0 - before), 0)
    i1 = max((i for i in range(n) if cum[i] <= t0 + official_ms + KEEP_AFTER_MS), default=n - 1)
    fixed = [demo.Frame(f.msec, tuple(pos[i]), f.angles, f.onground, f.buttons, f.viewz) for i, f in enumerate(frames)]
    fl = contact.flags(fixed)
    normal = [None] * n
    if surfaces is not None:
        for i in range(i0, i1 + 1):
            if fl[i] & contact.CONTACT:
                normal[i] = surfaces.normal_at(pos[i], bool(fl[i] & contact.DUCKED))
                if normal[i]:
                    fl[i] |= contact.FACE
    out = bytearray()
    breaks = []
    for i in range(i0, i1 + 1):
        sp, vz = vel(i)
        f = frames[i]
        nx, ny, nz = normal[i] or (0.0, 0.0, 0.0)
        out += struct.pack("<12f", cum[i] - t0, pos[i][0], pos[i][1], pos[i][2], f.angles[1], f.angles[0], sp, vz,
                           fl[i], nx, ny, nz)
        if jump[i] and i > i0:
            breaks.append(i - i0)
    info = {"frames": i1 - i0 + 1, "demo_ms": total, "t0_demo_ms": t0, "repaired": repaired, "breaks": breaks,
            "post_roll_ms": POST_ROLL_MS}
    return bytes(out), info

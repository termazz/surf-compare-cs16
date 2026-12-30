"""Check the estimated timer zones of tas_sg.py's packs against the real runs, without the sim.

  python -I pipeline/zone_check.py [maps ...] [--data data] [--out report.json]

For each pack whose start or end zone was estimated (pack.json "sg" estimated), take the map's best runs (their
tracks in data/<map>/runs/<demo>.bin, the same runs the zones were found from) and time them through the pack's zones
the way the sim does: the player's hull touching the end box (SURF_ZONE) stops the timer, leaving the start box
(start_zone) starts it. A run's end error is that touch time minus its official time; its start error is when it
leaves the start box (its track's clock is 0 at the viewer's timer start). Times are interpolated between the track's
frames.

A map is "ok" when every run checked is within TOL_MS on both ends; "bias" when they all agree with each other
(spread within TOL_MS) but are off together (a fixed shift: the zone is right, its edge is not); else "bad", with
why. Maps without an estimated zone, or without runs to check, are left out.
"""
import argparse
import json
import os
import statistics
import struct
import sys

TOL_MS = 15.0                 # two of a 1000 fps player's demo frames at the server's ~7.6 ms
RUNS = 5
HULL_XY, HULL_Z, HULL_Z_DUCK = 16.0, 36.0, 18.0
DUCKED = 512                  # track flags: the short hull at this origin
REC = struct.Struct("<12f")


def read_track(path):
    """-> [(t ms, x, y, z, ducked)]"""
    with open(path, "rb") as fh:
        b = fh.read()
    out = []
    for i in range(len(b) // REC.size):
        r = REC.unpack_from(b, i * REC.size)
        out.append((r[0], r[1], r[2], r[3], bool(int(r[8]) & DUCKED)))
    return out


def touching(rec, box):
    hz = HULL_Z_DUCK if rec[4] else HULL_Z
    return (box[0] - HULL_XY <= rec[1] <= box[3] + HULL_XY and box[1] - HULL_XY <= rec[2] <= box[4] + HULL_XY
            and box[2] - hz <= rec[3] <= box[5] + hz)


def _cross(a, b, box, inside):
    """the time between frames a and b where the hull goes into (inside=True) or out of the box, by bisection on the
    straight line between them"""
    lo, hi = 0.0, 1.0
    for _ in range(20):
        m = (lo + hi) / 2
        p = tuple(a[k] + (b[k] - a[k]) * m for k in range(4)) + (a[4],)
        if touching(p, box) == inside:
            hi = m
        else:
            lo = m
    return a[0] + (b[0] - a[0]) * hi


def first_touch(track, box, after=None):
    """the first time (ms) the hull touches box, from time `after` on; None when it never does"""
    prev = None
    for r in track:
        if after is not None and r[0] < after:
            prev = None
            continue
        if touching(r, box):
            return r[0] if prev is None else _cross(prev, r, box, True)
        prev = r
    return None


def last_leave(track, box, before):
    """the last time (ms) up to `before` the hull leaves box (the timer start: leaving the start zone); None when it
    isn't in it before then"""
    out, prev = None, None
    for r in track:
        if r[0] > before:
            break
        if prev is not None and touching(prev, box) and not touching(r, box):
            out = _cross(prev, r, box, False)
        prev = r
    return out


def check_run(track, time_ms, end_box, start_box):
    """-> {"end": ms off or None (never touched), "start": ms off or None} (only the zones given)"""
    out = {}
    if start_box is not None:
        out["start"] = last_leave(track, start_box, time_ms)
    if end_box is not None:
        lo = out.get("start")
        t = first_touch(track, end_box, after=lo if lo is not None else 0.0)
        out["end"] = None if t is None else t - time_ms
    return out


def verdict(errors):
    """[ms off, None = missed] of one zone over the runs -> ("ok" | "bias" | "bad", why)"""
    if not errors:
        return "ok", "no runs"
    if any(e is None for e in errors):
        return "bad", f"{sum(e is None for e in errors)} of {len(errors)} runs never cross it"
    if all(abs(e) <= TOL_MS for e in errors):
        return "ok", ""
    if max(errors) - min(errors) <= TOL_MS:
        return "bias", f"all runs off by about {statistics.median(errors):+.0f} ms"
    return "bad", f"runs disagree: {min(errors):+.0f} to {max(errors):+.0f} ms"


def _box(s):
    v = [float(x) for x in str(s or "").split(",") if x.strip()]
    return v[:6] if len(v) >= 6 else None


def check_map(data, m, runs=RUNS):
    """-> the map's report, or None when nothing of it is estimated / it has no pack"""
    d = os.path.join(data, m)
    try:
        with open(os.path.join(d, "tas", "pack.json"), encoding="utf-8") as fh:
            meta = json.load(fh)
        with open(os.path.join(d, "runs.json"), encoding="utf-8") as fh:
            info = json.load(fh)
    except (OSError, ValueError):
        return None
    est = (meta.get("sg") or {}).get("estimated") or []
    if not est:
        return None
    end_box = _box(meta.get("env", {}).get("SURF_ZONE")) if "end" in est else None
    start_box = meta.get("start_zone") if "start" in est else None
    rows = []
    for r in info.get("runs", []):
        if len(rows) >= runs:
            break
        if r.get("tas") or not r.get("time_ms"):
            continue
        p = os.path.join(d, "runs", f"{r['demo']}.bin")
        if not os.path.exists(p):
            continue
        tr = read_track(p)
        if not tr:
            continue
        e = check_run(tr, r["time_ms"], end_box, start_box)
        rows.append({"demo": r["demo"], "time_ms": r["time_ms"],
                     **{k: (None if v is None else round(v, 1)) for k, v in e.items()}})
    if not rows:
        return None
    rep = {"map": m, "estimated": est, "runs": rows}
    worst = "ok"
    for z in ("start", "end"):
        if z in est and (z == "end" or start_box is not None):
            v, why = verdict([x.get(z) for x in rows])
            rep[z] = {"verdict": v, "why": why}
            worst = max(worst, v, key=("ok", "bias", "bad").index)
    rep["verdict"] = worst
    return rep


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("maps", nargs="*", help="maps (default: every map in --data)")
    ap.add_argument("--data", default="data")
    ap.add_argument("--out", help="the report (JSON); default <data>/zone_check.json")
    a = ap.parse_args(argv)
    maps = a.maps or sorted(x for x in os.listdir(a.data) if os.path.isdir(os.path.join(a.data, x)))
    reps = [r for r in (check_map(a.data, m) for m in maps) if r]
    count = {v: sum(r["verdict"] == v for r in reps) for v in ("ok", "bias", "bad")}
    for r in reps:
        if r["verdict"] != "ok":
            print(f"{r['map']}: {r['verdict']} - " + "; ".join(f"{z} {r[z]['why']}" for z in ("start", "end")
                                                               if z in r and r[z]["verdict"] != "ok"))
    out = a.out or os.path.join(a.data, "zone_check.json")
    with open(out, "w", encoding="utf-8") as fh:
        json.dump({"tol_ms": TOL_MS, "count": count, "maps": reps}, fh, indent=1)
    print(f"zone_check: {len(reps)} maps with estimated zones - {count['ok']} ok, {count['bias']} off by a fixed "
          f"shift, {count['bad']} bad; report in {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

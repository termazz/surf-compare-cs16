"""Map pack for the in-browser TAS editor: everything the WebAssembly sim (sim/, web/tas/) needs for one map.

  python pipeline/tas_pack.py ENV.json [--base SCRIPT.hltas] [--out data/<map>/tas]

ENV.json holds one map's settings for the sim (hlsim): {map, bsp, env{SURF_*}, rules[...], ref (a game log),
ref_script (the script it was played from), sim_start}; tas_sg.py makes one from public data, sim/tools/make_env.py from
the settings of the author's own TAS tools. The pack is

  pack.json   {map, env, rules, start, t0, files: [{name, offset, size}], base, stage_teleports?, models_fatal?}
              (stage_teleports: a staged map's stage destinations - arriving there in order is the next stage, not a
              death; models_fatal: touching the models is a death)
  pack.bin    the files back to back (one fetch): map.bsp, models.tris, keepout.txt, clipNNN.bsp, start.bin
  base.hltas  the starter script visitors begin from (--base, else made: the best's wait lines + one max accel bulk)
  best.hltas  the banked best (ENV's ref_script), offered to load ("--best-label" names it)

Paths in env / rules point into the sim's file system (/m/<name>). Left out on purpose:
  white=   a whitelist made from a logged run (the run log itself); it must not ship. pack() checks with the sim that
           the run plays the same without it, see tests/test_tas_pack.py.
  the run log: only its first START + 1 frames go in (start.bin) - the player dropping onto the spawn and standing, before
           the script takes over at frame START, which is all hlsim reads from a ref before `start`.
Env vars that only name local folders (SURF_DATA, SURF_HL, SURF_MAP) are dropped.
"""
import argparse
import json
import math
import os
import struct

REC = 108
DROP_ENV = {"SURF_DATA", "SURF_HL", "SURF_MAP"}
START = 92          # frames 0..92 of a boreas log drop onto the spawn and stand; the script's own movement starts after


def standing_frames(log, limit=400):
    """how many leading frames of a run log have no input: the player drops onto the spawn and stands there (no
    buttons, no horizontal move) - nothing in them comes from the run itself"""
    n = min(len(log) // REC, limit)
    p0 = struct.unpack_from("<2f", log, 18 * 4)
    i = 0
    while i < n:
        r = struct.unpack_from("<4i3f3ff3f3fi3f3fid", log, i * REC)
        if r[2] or any(abs(a - b) > 1e-3 for a, b in zip(r[18:20], p0)) or any(abs(v) > 1e-3 for v in r[21:23]):
            break
        i += 1
    return i


def pack(env_path, out, base=None, start=None, best_label="best TAS", runs=None, first=None, local=False, timer=None,
         extra=None, own_log=False):
    """timer: {"start": box} - the start zone given (tas_sg.py; default: from the built runs.json's zones, see
    map_timer). A cfg without ref_script (tas_sg.py: no banked best) needs base and first. own_log: the start log is
    the sim's own (tas_sg.py), not a game log: no standing-still check (a spawn on a slope slides)."""
    with open(env_path, encoding="utf-8") as fh:
        cfg = json.load(fh)
    files = []          # (name, path or bytes)
    env = {k: v for k, v in cfg["env"].items() if k not in DROP_ENV}
    if env.get("SURF_CLIPS"):
        names = []
        for i, p in enumerate(env["SURF_CLIPS"].split(";")):
            names.append(f"clip{i:03d}.bsp")
            files.append((names[-1], p))
        env["SURF_CLIPS"] = ";".join("/m/" + n for n in names)
    files.insert(0, ("map.bsp", cfg["bsp"]))
    rules = []
    for r in cfg["rules"]:
        k, v = r.split("=", 1)
        if k == "white":
            continue
        name = {"models": "models.tris", "keepout": "keepout.txt"}.get(k, k + ".dat")
        files.append((name, v))
        rules.append(f"{k}=/m/{name}")
    with open(cfg["ref"], "rb") as fh:
        log = fh.read()
    still = standing_frames(log)
    if start is None:
        start = START if still > START else (still - 1 if still > 10 else None)
    if start is None and local:          # a local test pack (never shipped): the log up to the sim's own start
        start = int(cfg["sim_start"])
    if start is None or (still <= start and not local and not own_log):
        raise ValueError(f"the run log stands still for {still} frames only, need > {start or START} (--local: a pack "
                         "for this machine only, with the log up to the sim's start)")
    files.append(("start.bin", log[:(start + 1) * REC]))

    os.makedirs(out, exist_ok=True)
    index, off = [], 0
    with open(os.path.join(out, "pack.bin"), "wb") as fo:
        for name, src in files:
            if isinstance(src, bytes):
                data = src
            else:
                with open(src, "rb") as fh:
                    data = fh.read()
            fo.write(data)
            index.append({"name": name, "offset": off, "size": len(data)})
            off += len(data)
    best = None
    if cfg.get("ref_script"):
        with open(cfg["ref_script"], encoding="utf-8", errors="replace") as fh:
            best = fh.read()
    elif base is None or first is None:
        raise ValueError("no banked best (ref_script): give the starter (base) and its first frame")
    first = leading_wait(best) if first is None else first
    scripts = [{"name": "starter", "file": "base.hltas", "label": "starter"}]
    if best is not None:
        with open(os.path.join(out, "best.hltas"), "w", encoding="utf-8", newline="\n") as fh:
            fh.write(best)
        scripts.append({"name": "best", "file": "best.hltas", "label": best_label})
    if base:
        with open(base, encoding="utf-8", errors="replace") as fh:
            starter = fh.read()
    else:
        starter = starter_script(best, first, heading(log, int(env.get("SURF_T0") or first)))
    with open(os.path.join(out, "base.hltas"), "w", encoding="utf-8", newline="\n") as fh:
        fh.write(starter)
    meta = {"map": cfg["map"], "env": env, "rules": " ".join(rules), "start": start,
            **({"stage_teleports": cfg["stage_teleports"]} if cfg.get("stage_teleports") else {}),
            **({"models_fatal": True} if cfg.get("models_fatal") else {}), **({"local": True} if still <= start and not own_log else {}),
            "t0": int(env.get("SURF_T0") or 0), "first": first, "files": index, "base": "base.hltas",
            "scripts": scripts, "bytes": off}
    if timer is not None:         # given (tas_sg.py): no banked best to shift the start to
        meta["start_zone"] = timer["start"]
        meta["start_shift"] = 0
    else:
        timer = map_timer(out, runs)
        if timer:                 # the timer start of any script: when it leaves the start zone (see timer_shift)
            meta["start_zone"] = timer["start"]
            meta["start_shift"] = timer_shift(log, timer, meta["t0"])
    meta.update(extra or {})
    with open(os.path.join(out, "pack.json"), "w", encoding="utf-8") as fh:
        json.dump(meta, fh, indent=1)
    return meta


HULL_XY, HULL_Z, HULL_Z_DUCK = 16.0, 36.0, 18.0          # align.touching's player box
F = "<4i3f3ff3f3fi3f3fid"


def touching(r, box):
    o, hz = r[11:14], (HULL_Z_DUCK if r[2] & 4 else HULL_Z)
    return (box[0] - HULL_XY <= o[0] <= box[3] + HULL_XY and box[1] - HULL_XY <= o[1] <= box[4] + HULL_XY
            and box[2] - hz <= o[2] <= box[5] + hz)


def last_start_touch(recs, timer):
    """the last frame touching the start zone before the first touching the end zone (align.time_run's rule), or None"""
    last = None
    for i, r in enumerate(recs):
        if touching(r, timer["end"]):
            return last
        if touching(r, timer["start"]):
            last = i
    return None


def timer_shift(log, timer, t0):
    """frames from leaving the start zone (last touch + 1) to the map's known timer start frame (SURF_T0) on the
    banked best: the editor times every script from its own zone exit + this, so the best keeps its known time"""
    recs = [struct.unpack_from(F, log, i * REC) for i in range(len(log) // REC)]
    last = last_start_touch(recs, timer)
    return 0 if last is None or not t0 else t0 - (last + 1)


def map_timer(out, runs=None):
    """the map's start / end zones from its built runs.json (zone maps only), or None"""
    p = runs or os.path.join(os.path.dirname(os.path.abspath(out)), "runs.json")
    try:
        with open(p, encoding="utf-8") as fh:
            t = (json.load(fh).get("align") or {}).get("timer") or {}
    except (OSError, ValueError):
        return None
    return t if t.get("kind") == "zones" and t.get("start") and t.get("end") else None


def frame_lines(text):
    lines = text.splitlines()
    i0 = next(i for i, l in enumerate(lines) if l.strip() == "frames") + 1
    return lines[:i0], lines[i0:]


def leading_wait(text):
    """frames of the script's leading no-input lines (the wait for the map to load and the spawn): never edited"""
    _, body = frame_lines(text)
    n = 0
    for l in body:
        t = l.strip()
        if not t or t.startswith("//") or "|" not in t:
            continue
        f = t.split("|")
        if f[0].strip("-") or f[1].strip("-") or f[2].strip("-"):
            break
        n += 1 if f[6].strip() in ("-", "0", "") else int(f[6])
    return n


def heading(log, frame):
    """the run's direction of travel at a frame (deg, whole): the starter strafes that way"""
    r = struct.unpack_from(F, log, min(frame, len(log) // REC - 1) * REC)
    return round(math.degrees(math.atan2(r[15], r[14]))) % 360


def starter_script(best, first, yaw, n=600):
    """a script to start from: the best's header and its wait lines (frames 0..first-1, no input), then one bulk of
    BXT's max accel towards `yaw` (s03) - nothing of the best's own movement"""
    head, body = frame_lines(best)
    out, fr, ft = list(head), 0, "0.007605"
    for l in body:
        t = l.strip()
        if fr >= first:
            break
        if t.startswith("//") and fr > 0 and "|" not in t:
            continue
        out.append(l)
        if t and not t.startswith("//") and "|" in t:
            f = t.split("|")
            ft = f[3]
            fr += 1 if f[6].strip() in ("-", "0", "") else int(f[6])
    out += ["// the start of your run: max accel towards a yaw (edit it from here)", f"s03-------|------|------|{ft}|{yaw}|-|{n}"]
    return "\n".join(out) + "\n"


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("env")
    ap.add_argument("--base")
    ap.add_argument("--out")
    ap.add_argument("--start", type=int)
    ap.add_argument("--local", action="store_true", help="a pack for this machine only: when the log does not stand "
                    "still long enough, take it up to the env's sim_start (frames of the run itself: never publish it)")
    ap.add_argument("--best-label", default="best TAS", help="the name the editor offers the banked best under")
    ap.add_argument("--runs", help="the map's built runs.json (its timer zones; default: next to --out)")
    a = ap.parse_args()
    with open(a.env, encoding="utf-8") as fh:
        m = json.load(fh)["map"]
    out = a.out or os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "data", m, "tas")
    meta = pack(a.env, out, a.base, a.start, a.best_label, a.runs, local=a.local)
    print(f"{out}: {len(meta['files'])} files, {meta['bytes'] / 1e6:.1f} MB, start {meta['start']}")


if __name__ == "__main__":
    main()

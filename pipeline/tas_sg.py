"""TAS editor pack for a map from Surf Gateway data alone: no hand-made settings (tas_pack.py), no game log.

  python -I pipeline/tas_sg.py surf_newb [surf_b ...] [--data data] [--cache cache] [--bsp PATH]
  python -I pipeline/tas_sg.py --all       every built map without a pack of tas_pack.py's own (those are left as they are)

Needs the map built by build_map.py first (data/<map>/runs.json: its timer, the runs' tracks; cache/<map>: the BSP
and its studio models). What each part of tas_pack's ENV comes from:

  spawn       the BSP's first info_player_start (else info_player_deathmatch), 1 u up, at its angles: where the game
              puts a lone player. The start log is the sim's own frames 0..2 from
              there (the game's msec remainder at load); scripts play from frame 2 (checked on boreas: the logged
              run's frames exactly, through the drop and up to where its own settings differ).
  end         the timer's stop (build_map's align report): a zone box (touching it), a button (+use reach 64 u of its
              box), or an estimated finish plane (a slab past it, 512 u around the runs' crossing: "estimated").
              No timer from the viewer: a slab the hull touches where the best runs were at their official time,
              across their direction of travel ("estimated"). zone_check.py times the runs through such zones.
  start       the timer's start: a zone or trigger box, or an estimated start plane (as a box before it). A start
              button has none: the editor then times from the starter's first move ("button start").
  models      the map's placed studio models (studio.world_tris), as the sim's models.tris.
  physics     Surf Gateway's: sv_gravity 800, sv_airaccelerate 100, the bunnyhop cap; sv_maxvelocity 2000, or 3500 /
              8000 when the WR goes faster than 2000 in x or y (its track).
  teleports   the WR's teleports while its timer ran, matched to the BSP's info_teleport_destinations: one that zeroes
              the speed is a stage (pack.json stage_teleports: arriving there is the next stage, not a death); one
              that keeps it is a keep-speed teleport (SURF_KEEPV_TELE: the trigger_teleports into it).
  spawn       (above) unless the WR's recording starts over 128 u away (Surf Gateway puts players at the start zone):
              then where the sim has the player standing after the wait from there, set with bxt_ch_set_pos at the
              end of the starter's wait (the map's spawn when nobody stands near it).
  starter     wait for the load (112 frames), then autojump and BXT's max
              accel along the WR's direction of travel, one segment per 0.25 s.

Not known from this data, so left at the game's defaults (a map that needs them wants hand-made settings instead):
Surf Gateway's server clips, landmark teleports, launch pads, conveyors, skate gravity.
"""
import argparse
import json
import math
import os
import re
import statistics
import struct
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import bspmesh  # noqa: E402
import tas_pack  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
F = "<4i3f3ff3f3fi3f3fid"
REM0 = 0.8149998001754284      # the game's msec remainder at frame 0 after a map load (every game log seen has it)
REACH = 64.0                   # +use reach of a button
PLANE_HALF, PLANE_DEPTH = 512.0, 256.0
WAIT = (92, 20)                # frames for the game to load, then with the weapon / health line
FRAMETIME = "0.007605"
SG_PHYSICS = {"SURF_MAXVEL": "2000", "SURF_SERVER_MAXVEL": "2000", "SURF_GRAVITY": "800", "SURF_BHOPCAP": "1"}


def entities(bsp):
    return [dict(re.findall(r'"([^"]*)"\s+"([^"]*)"', e)) for e in re.findall(r"\{([^}]*)\}", bspmesh.entity_text(bsp))]


def _vec(s, n=3):
    try:
        v = [float(x) for x in (s or "").split()][:n]
    except ValueError:
        return None
    return v if len(v) == n else None


def spawn_of(bsp):
    """-> (origin 1 u above the spawn entity, (pitch, yaw, roll)) of the BSP's first info_player_start (CS puts a lone
    player on the first free one), else its first info_player_deathmatch. ValueError when it has neither."""
    ents = entities(bsp)
    for cls in ("info_player_start", "info_player_deathmatch"):
        for e in ents:
            if e.get("classname") == cls:
                o = _vec(e.get("origin"))
                if o:
                    a = _vec(e.get("angles")) or [0.0, float(e.get("angle", 0) or 0), 0.0]
                    return (o[0], o[1], o[2] + 1.0), tuple(a)
    raise ValueError("no info_player_start / info_player_deathmatch")


def spawn_log(origin, angles):
    """the one-frame start log: standing at the spawn (the sim plays the drop), the view at the spawn's angles"""
    return struct.pack(F, 0, 7, 0, 0, 0.0, 0.0, 0.0, angles[1], angles[0], 0.0, 100.0, *origin, 0.0, 0.0, 0.0, 1,
                       *origin, 0.0, 0.0, 0.0, 1, REM0)


def _pad(box, d):
    return [box[0] - d, box[1] - d, box[2] - d, box[3] + d, box[4] + d, box[5] + d]


def plane_box(p, before):
    """an align plane {axis, sign, c, point} as a box: the slab just past it (before=False: an end) or before it (a
    start), PLANE_HALF around the runs' crossing point in the other two axes"""
    ax, s, c, pt = int(p["axis"]), int(p["sign"]), float(p["c"]), p["point"]
    lo = [pt[k] - PLANE_HALF for k in range(3)]
    hi = [pt[k] + PLANE_HALF for k in range(3)]
    # the plane is where the player's origin crosses; the sim touches with the hull, so the slab's face sits a hull
    # half-size past the plane on the far side (an end is touched, a start left, as the origin crosses it)
    h = tas_pack.HULL_Z if ax == 2 else tas_pack.HULL_XY
    if (s > 0) != before:
        c += h                    # the slab on the plane's + side: its - face a hull past it
        lo[ax], hi[ax] = c, c + PLANE_DEPTH
    else:
        c -= h
        lo[ax], hi[ax] = c - PLANE_DEPTH, c
    return lo + hi


def timer_of(align):
    """build_map's align report -> {"start": ("zone", box) | ("button", box) | None, "end": ("zone" | "button", box),
    "estimated": [what was estimated]}. ValueError when the end is not known at all."""
    t = (align or {}).get("timer") or {}
    k, est = t.get("kind"), []
    start = end = None
    if k == "zones":
        start, end = ("zone", t["start"]), ("zone", t["end"])
    elif k == "known":
        s, e = t.get("start") or {}, t.get("stop") or {}
        start = ("zone", s["trigger"]) if s.get("trigger") else ("button", s["button"]) if s.get("button") else None
        end = ("zone", e["zone"]) if e.get("zone") else ("button", e["button"]) if e.get("button") else None
    elif k == "button":
        start = ("button", t["start_box"]) if t.get("start_box") else None
        end = ("button", t["finish_box"]) if t.get("finish_box") else None
    elif k == "planes":
        start = ("zone", plane_box(t["start"], True))
        end = ("zone", plane_box(t["finish"], False))
        est += ["start", "end"]
    if end is None:
        raise ValueError(f"the timer's end is not known (align: {align.get('method') if align else None}, "
                         f"{(align or {}).get('why') or (align or {}).get('known_failed') or 'no timer'})")
    return {"start": start, "end": end, "estimated": est}


END_PAD = 64.0                 # around the runs' finish points, across their direction of travel (end_from_runs)
END_RUNS = 5
END_DIR_MS = 50.0              # the direction of travel at the finish: from where the run was this long before
END_SLACK = 1.0                # the near face this much towards the runs: a run stopped against a wall at its finish
                               # (pressing a button there) still touches it; ~0.5 ms at surf speeds


def _at(recs, t):
    """a track's (x, y, z) at time t (ms), between its frames; None past its end"""
    for i, r in enumerate(recs):
        if r[0] >= t:
            if i == 0 or r[0] == recs[i - 1][0]:
                return r[1:4]
            q, f = recs[i - 1], (t - recs[i - 1][0]) / (r[0] - recs[i - 1][0])
            return tuple(q[k] + (r[k] - q[k]) * f for k in (1, 2, 3))
    return None


def end_from_runs(runs_json):
    """no timer from the viewer: the end as a slab whose near face the hull touches where the best runs were at their
    official time (their timer starts estimated from where each demo ends, about 0.15 s): across their mean direction
    of travel there (its main axis), at the runs' median finish, PLANE_DEPTH deep; END_PAD round their finish points
    in the other two axes. No start (the editor times from the first move). -> timer_of's dict, or None without runs"""
    with open(runs_json, encoding="utf-8") as fh:
        info = json.load(fh)
    d, pts, way = os.path.dirname(os.path.abspath(runs_json)), [], [0.0, 0.0, 0.0]
    for r in info.get("runs", []):
        if r.get("tas") or not r.get("time_ms") or len(pts) >= END_RUNS:
            continue
        try:
            with open(os.path.join(d, "runs", f"{r['demo']}.bin"), "rb") as fh:
                b = fh.read()
        except OSError:
            continue
        recs = [struct.unpack_from("<4f", b, i * 48) for i in range(len(b) // 48)]
        at, before = _at(recs, r["time_ms"]), _at(recs, r["time_ms"] - END_DIR_MS)
        if at:
            pts.append(at)
            if before:
                n = math.dist(at, before) or 1.0
                way = [way[k] + (at[k] - before[k]) / n for k in range(3)]
    if not pts:
        return None
    box = _pad([min(p[k] for p in pts) for k in range(3)] + [max(p[k] for p in pts) for k in range(3)], END_PAD)
    ax = max(range(3), key=lambda k: abs(way[k]))
    if way[ax]:
        s = 1.0 if way[ax] > 0 else -1.0
        face = statistics.median(p[ax] for p in pts) + s * ((tas_pack.HULL_Z if ax == 2 else tas_pack.HULL_XY) - END_SLACK)
        box[ax], box[ax + 3] = sorted((face, face + s * PLANE_DEPTH))
    return {"start": None, "end": ("zone", [round(v, 1) for v in box]), "estimated": ["end"]}


def zone_env(end):
    kind, box = end
    if kind == "button":
        return {"SURF_ZONE": ",".join(f"{v:g}" for v in _pad(box, REACH)),
                "SURF_ZONE_REACH": ",".join(f"{v:g}" for v in box) + f",{REACH:g}"}
    return {"SURF_ZONE": ",".join(f"{v:g}" for v in box), "SURF_ZONE_REACH": ""}


def wr_heading(runs_json, data_dir):
    """the best (non-TAS) run's direction of travel just after its timer start (deg, whole), or None"""
    with open(runs_json, encoding="utf-8") as fh:
        info = json.load(fh)
    for r in info.get("runs", []):
        if r.get("tas"):
            continue
        p = os.path.join(data_dir, "runs", f"{r['demo']}.bin")
        try:
            with open(p, "rb") as fh:
                b = fh.read()
        except OSError:
            continue
        n = len(b) // 48
        recs = [struct.unpack_from("<4f", b, i * 48) for i in range(n)]
        i0 = next((i for i, x in enumerate(recs) if x[0] >= 0), None)
        if i0 is None:
            continue
        i1 = next((i for i in range(i0, n) if recs[i][0] >= recs[i0][0] + 150), n - 1)
        dx, dy = recs[i1][1] - recs[i0][1], recs[i1][2] - recs[i0][2]
        if math.hypot(dx, dy) > 1:
            return round(math.degrees(math.atan2(dy, dx))) % 360
    return None


def _wr(runs_json):
    """-> (run entry, its track records [(12 floats)]) of the best non-TAS run with a track, or (None, [])"""
    with open(runs_json, encoding="utf-8") as fh:
        info = json.load(fh)
    d = os.path.dirname(os.path.abspath(runs_json))
    for r in info.get("runs", []):
        if r.get("tas"):
            continue
        try:
            with open(os.path.join(d, "runs", f"{r['demo']}.bin"), "rb") as fh:
                b = fh.read()
        except OSError:
            continue
        return r, [struct.unpack_from("<12f", b, i * 48) for i in range(len(b) // 48)]
    return None, []


MAXVELS = (2000, 3500, 8000)   # Surf Gateway's sv_maxvelocity: 2000 on most maps; 3500 (hades2), 8000 (boreas)
MAXVEL_SLACK = 100             # a track's speed from its positions overshoots a little at ramp contacts


def maxvel_of(recs, breaks=()):
    """the server's sv_maxvelocity from the WR's track: the smallest of MAXVELS its fastest x or y speed fits under"""
    top, skip = 0.0, set(breaks)
    for i in range(1, len(recs)):
        dt = (recs[i][0] - recs[i - 1][0]) / 1000
        if dt > 0 and i not in skip:
            top = max(top, abs(recs[i][1] - recs[i - 1][1]) / dt, abs(recs[i][2] - recs[i - 1][2]) / dt)
    return next((v for v in MAXVELS if top <= v + MAXVEL_SLACK), MAXVELS[-1]), round(top)


KEEP_SPEED = 0.5               # a teleport that keeps over half the speed is a keep-speed one (surf_twizburglar's)
STOPPED = 100.0                # ... unless it lands slower than this (a stage teleport lands at ~30 u/s: the track's
                               # speed from positions, the player dropping 1 u onto the destination)
DEST_NEAR = 64.0               # the track lands this close to the destination entity (37 u up: its origin + 36 + 1)


def teleports_of(bsp, run, recs):
    """the WR's teleports while its timer ran, matched to the BSP's info_teleport_destinations: {"stage": [their
    origins, in the order passed] (velocity zeroed: the next stage, not a death), "keepv": [targetnames of the
    trigger_teleports into the keep-speed ones], "unmatched": n}"""
    ents = entities(bsp)
    dests = [(e.get("targetname", ""), _vec(e.get("origin"))) for e in ents if e.get("classname") == "info_teleport_destination"]
    dests = [(n, o) for n, o in dests if o]
    into = {}
    for e in ents:
        if e.get("classname") == "trigger_teleport" and e.get("target"):
            into.setdefault(e["target"], []).append(e.get("targetname", ""))
    stage, keepv, unmatched = [], [], 0
    official = (run or {}).get("time_ms") or 1e12
    for i in (run or {}).get("breaks") or []:
        if not 0 < i < len(recs) - 1 or not 0 < recs[i][0] < official:
            continue
        p = recs[i][1:4]
        near = min(dests, key=lambda d: math.dist(d[1], p), default=None)
        if near is None or math.dist(near[1], p) > DEST_NEAR:
            unmatched += 1
            continue
        if recs[i][6] > STOPPED and recs[i][6] > KEEP_SPEED * recs[i - 1][6]:
            keepv += [n for n in into.get(near[0], []) if n and n not in keepv]
            if not any(into.get(near[0], [])):
                unmatched += 1
        elif near[1] not in stage:
            stage.append(near[1])
    return {"stage": stage, "keepv": keepv, "unmatched": unmatched}


WR_START_FAR = 128.0           # the WR's recording starts this far from the BSP's spawn: start there (bxt_ch_set_pos)
STEP_MS = 250.0                # the starter follows the WR's direction of travel, one segment per this long
STARTER_FRAMES = 600
LAND_DRIFT = 64.0              # standing this near the WR's start after the wait (else the map's spawn)
TELE_JUMP = 512.0              # a step this long between two track frames is a teleport (~65000 u/s at 7.6 ms)


def wr_start(recs):
    """the WR's track -> (origin, (pitch, yaw, roll)) where its recording starts (Surf Gateway puts players at the start
    zone, not at the BSP's spawn), or None without a track"""
    if not recs:
        return None
    r = recs[0]
    return (r[1], r[2], r[3] + 1.0), (r[5], r[4], 0.0)


def wr_steps(recs, step_ms=STEP_MS, frames=STARTER_FRAMES, frametime=float(FRAMETIME)):
    """the WR's direction of travel (deg) every step_ms from its first move, enough segments for `frames` frames. A
    segment ends at a teleport (a jump of TELE_JUMP between two track frames); the next one starts where it lands"""
    i0 = next((i for i in range(1, len(recs)) if math.dist(recs[i][1:3], recs[0][1:3]) > 8), None)
    if i0 is None:
        return []
    per = max(1, int(step_ms / 1000 / frametime))
    out, j = [], i0 - 1
    while len(out) * per < frames and j < len(recs) - 1:
        k, t_end = j, recs[j][0] + step_ms
        while k < len(recs) - 1 and recs[k][0] < t_end and math.dist(recs[k + 1][1:4], recs[k][1:4]) <= TELE_JUMP:
            k += 1
        if k == j:                                                     # a teleport right here: start past it
            j += 1
            continue
        if math.dist(recs[k][1:3], recs[j][1:3]) < 1:
            break
        out.append(round(math.degrees(math.atan2(recs[k][2] - recs[j][2], recs[k][1] - recs[j][1])), 1))
        j = k + 1 if k < len(recs) - 1 and math.dist(recs[k + 1][1:4], recs[k][1:4]) > TELE_JUMP else k
    return out


def starter(mapname, yaw, n=STARTER_FRAMES, pos=None, steps=None, maxvel=MAXVELS[0]):
    """the start script: load, wait for the game (WAIT), then autojump and max accel - towards
    `yaw` for n frames, or along `steps` (one direction per STEP_MS, the last one filling up to n frames). pos: put the
    player there at the end of the wait (bxt_ch_set_pos: where the WR's recording starts). maxvel: the map's
    sv_maxvelocity, as the sim plays it, so the downloaded script flies the same in the game"""
    give = "bxt_give weapon_usp;bxt_ch_set_health 100000" + (
        ";bxt_ch_set_pos " + " ".join(f"{v:.3f}" for v in pos) if pos else "")
    head = ["version 1", "hlstrafe_version 5",
            f"load_command sv_cheats 1; map {mapname};bxt_timer_reset; sv_airaccelerate 100; bxt_speed_scaling 0; "
            f"bxt_anglespeed_cap 0; sv_maxvelocity {maxvel};bxt_timer_reset",
            "frames",
            "// The load_command above will load the map and reset the timer.",
            "strafing vectorial", "target_yaw velocity_lock",
            "// Wait for the game to fully load.",
            f"----------|------|------|{FRAMETIME}|-|-|{WAIT[0]}",
            f"----------|------|------|{FRAMETIME}|-|-|{WAIT[1]}|{give}"]
    if steps:
        head.append("// the start of your run: autojump and max accel along the WR's line (edit it from here)")
        per = max(1, int(STEP_MS / 1000 / float(FRAMETIME)))
        left = n
        for i, h in enumerate(steps):
            k = left if i == len(steps) - 1 else min(per, left)
            if k <= 0:
                break
            head.append(f"s03-j-----|------|------|{FRAMETIME}|{h}|-|{k}")
            left -= k
    else:
        head += ["// the start of your run: autojump and max accel towards a yaw (edit it from here)",
                 f"s03-j-----|------|------|{FRAMETIME}|{yaw}|-|{n}"]
    return "\n".join(head) + "\n"


def datum_of(bsp):
    """below every point of the map: the world model's lowest z - 64"""
    d = bspmesh.read_bytes(bsp)
    o, _ = struct.unpack_from("<ii", d, 4 + 8 * 14)
    return math.floor(struct.unpack_from("<f", d, o + 8)[0] - 64)


def build(mapname, bsp, runs_json, out, work, models=None, yaw=None):
    """write the pack to out (tas_pack's layout, no banked best). models: [(9 floats)] or None. -> the pack's meta,
    with "sg": {how each part was found}"""
    with open(runs_json, encoding="utf-8") as fh:
        align = json.load(fh).get("align")
    try:
        timer = timer_of(align)
    except ValueError as e:                               # the viewer found no timer: where the runs finished
        timer = end_from_runs(runs_json)
        if timer is None:
            raise e
    origin, angles = spawn_of(bsp)
    run, recs = _wr(runs_json)
    ws, pos = wr_start(recs), None
    if ws and math.dist(ws[0], origin) > WR_START_FAR:        # the server's start, not the map's spawn
        origin, angles = ws
        pos = origin
    if yaw is None:
        yaw = wr_heading(runs_json, os.path.dirname(os.path.abspath(runs_json)))
    steps = wr_steps(recs)
    maxvel, top = maxvel_of(recs, (run or {}).get("breaks") or ())
    os.makedirs(work, exist_ok=True)
    log = os.path.join(work, "spawn.bin")
    with open(log, "wb") as fh:
        fh.write(spawn_log(origin, angles))
    first = WAIT[0] + WAIT[1]
    start = 2
    script = os.path.join(work, "starter.hltas")
    with open(script, "w", encoding="utf-8", newline="\n") as fh:
        fh.write(starter(mapname, angles[1] if yaw is None else yaw, pos=pos, steps=steps, maxvel=maxvel))
    rules = []
    if models:
        mp = os.path.join(work, "models.tris")
        with open(mp, "wb") as fh:
            fh.write(struct.pack("<I", len(models)))
            for t in models:
                fh.write(struct.pack("<9f", *t))
        rules.append(f"models={mp}")
    tele = teleports_of(bsp, run, recs)
    env = {"SURF_MAP": mapname, **zone_env(timer["end"]), "SURF_ZONE_HULL": "", "SURF_DATUM": str(datum_of(bsp)),
           **SG_PHYSICS, "SURF_MAXVEL": str(maxvel), "SURF_SERVER_MAXVEL": str(maxvel), "SURF_T0": str(first),
           "SURF_KEEPV_TELE": ",".join(tele["keepv"]), "SURF_CLIPS": "", "SURF_GAME_MAP": ""}
    cfg = {"map": mapname, "bsp": bsp, "env": env, "rules": rules, "ref": log, "ref_script": None, "sim_start": 0,
           "stage_teleports": tele["stage"]}
    envp = os.path.join(work, "env.json")
    with open(envp, "w", encoding="utf-8") as fh:
        json.dump(cfg, fh, indent=1)
    # pass 1 plays frame 0 from the spawn (the sim's own drop; frame 0's state after it is the game's), then the
    # start log is frames 0..2 with the view at the spawn's angles: the sim's warm frame 1 takes frame 0's view, and
    # every frame of a script from 2 on is played (the game turns the view 2-9 frames in)
    tas_pack.pack(envp, out, base=script, start=0, first=first, own_log=True)
    if pos:
        # the WR's start can be in the air (or above a teleport): the game only moves the player there 20 frames
        # before the run, so put them where the sim has them standing after the whole wait from there; if they
        # don't stand near it by then, the map's own spawn after all
        idle = os.path.join(work, "idle.hltas")
        with open(idle, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(starter(mapname, 0, n=1, maxvel=maxvel))
        w = play(out, idle, first)
        end = w[-1] if w else None
        if end and end[24] and math.dist(end[18:20], pos[:2]) <= LAND_DRIFT:
            origin = pos = (round(end[18], 3), round(end[19], 3), round(end[20] + 1.0, 3))   # 0.1 can be in a wall
        else:
            origin, angles = spawn_of(bsp)
            pos = None
        with open(log, "wb") as fh:
            fh.write(spawn_log(origin, angles))
        with open(script, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(starter(mapname, angles[1] if yaw is None else yaw, pos=pos, steps=steps, maxvel=maxvel))
        tas_pack.pack(envp, out, base=script, start=0, first=first, own_log=True)
    recs = play(out, script, start + 1)
    with open(log, "wb") as fh:
        for i, r in enumerate(recs):
            r = list(r)
            r[7], r[8] = angles[1], angles[0]
            fh.write(struct.pack(F, *r))
    st = timer["start"]
    how = {"spawn": [round(v, 2) for v in origin], "spawn_from": "the WR's start" if pos else "the map's spawn",
           "steps": len(steps), "end": timer["end"][0],
           "start": st[0] if st else None, "estimated": timer["estimated"], "models": len(models or []),
           "yaw": "the WR's heading" if yaw is not None else "the spawn's angle",
           "maxvel": maxvel, "wr_top_speed": top, "stages": len(tele["stage"]), "keep_speed": tele["keepv"],
           "teleports_unmatched": tele["unmatched"], "wr": (run or {}).get("demo")}
    meta = tas_pack.pack(envp, out, base=script, start=start, first=first, own_log=True,
                         timer={"start": st[1]} if st and st[0] == "zone" else None, extra={"sg": how})
    return meta

NODE_PLAY = r"""
const fs = require('fs'), S = require(process.argv[1]), C = require(process.argv[2]), [d, sc, n, out] = process.argv.slice(3);
(async () => {
  const p = JSON.parse(fs.readFileSync(d + '/pack.json'));
  const sim = await S.open(C, p, new Uint8Array(fs.readFileSync(d + '/pack.bin')));
  const r = sim.run(fs.readFileSync(sc, 'utf8'));
  if (r.records.length < n * 108) throw new Error('the sim played ' + r.records.length / 108 + ' frames: ' + r.lines.slice(-3).join(' | '));
  fs.writeFileSync(out, r.records.subarray(0, n * 108));
})().catch(e => { console.error(e.message); process.exit(1); });
"""


def play(pack_dir, script, n):
    """the first n records of a script played by the WebAssembly sim (node) on a pack"""
    import subprocess
    import tempfile
    with tempfile.TemporaryDirectory() as t:
        out = os.path.join(t, "recs.bin")
        r = subprocess.run(["node", "-e", NODE_PLAY, os.path.join(ROOT, "web", "tas", "simhost.js"),
                            os.path.join(ROOT, "web", "tas", "hlsim_web.js"), pack_dir, script, str(n), out],
                           capture_output=True, text=True, timeout=600)
        if r.returncode:
            raise RuntimeError(f"the sim could not play the spawn: {r.stderr.strip()[-500:]}")
        with open(out, "rb") as fh:
            b = fh.read()
    return [struct.unpack_from(F, b, i * 108) for i in range(len(b) // 108)]


def has_own_pack(data, m):
    """a pack made from hand-made settings (tas_pack.py) is there: never replaced by one from Surf Gateway data"""
    try:
        with open(os.path.join(data, m, "tas", "pack.json"), encoding="utf-8") as fh:
            return "sg" not in json.load(fh)
    except (OSError, ValueError):
        return False


def build_map(m, data, cache, bsp=None, models=True, log=print):
    """one built map (data/<m>/runs.json) -> its pack in data/<m>/tas; -> the meta's "sg" summary"""
    bsp = bsp or os.path.join(cache, m, f"{m}.bsp")
    tris = None
    if models:
        import sg
        import studio
        tris = studio.world_tris(bspmesh.entity_text(bsp), lambda p: sg.model(m, p, cache), log=log)
    meta = build(m, bsp, os.path.join(data, m, "runs.json"), os.path.join(data, m, "tas"),
                 os.path.join(cache, m, "tas_sg"), tris)
    return meta["sg"]


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("maps", nargs="*")
    ap.add_argument("--all", action="store_true", help="every built map (data/<map>/runs.json) without its own pack")
    ap.add_argument("--data", default=os.path.join(ROOT, "data"))
    ap.add_argument("--cache", default=os.path.join(ROOT, "cache"))
    ap.add_argument("--bsp", help="one map: its BSP (default: the cache's <map>.bsp)")
    ap.add_argument("--no-models", action="store_true")
    ap.add_argument("--report", help="where the summary goes (default: <cache>/tas_sg_report.json)")
    a = ap.parse_args()
    maps = list(a.maps)
    if a.all:
        maps += sorted(m for m in os.listdir(a.data) if os.path.exists(os.path.join(a.data, m, "runs.json")))
    if not maps:
        ap.error("name maps or give --all")
    rp = a.report or os.path.join(a.cache, "tas_sg_report.json")
    try:
        with open(rp, encoding="utf-8") as fh:
            report = json.load(fh)
    except (OSError, ValueError):
        report = {}
    for k, m in enumerate(maps, 1):
        if has_own_pack(a.data, m):
            print(f"[{k}/{len(maps)}] {m}: has its own pack, left as it is")
            continue
        try:
            how = build_map(m, a.data, a.cache, a.bsp if len(maps) == 1 else None, not a.no_models)
            report[m] = {"status": "done", **how}
            note = (f" estimated: {', '.join(how['estimated'])}" if how["estimated"] else "") + \
                   (" start button: timed from the first move" if how["start"] == "button" else "")
            print(f"[{k}/{len(maps)}] {m}: pack, end {how['end']}, {how['stages']} stages, maxvel {how['maxvel']}{note}")
        except Exception as e:                            # one map must not stop the rest
            report[m] = {"status": "failed", "why": f"{type(e).__name__}: {e}"}
            print(f"[{k}/{len(maps)}] {m}: failed - {type(e).__name__}: {e}")
        report[m]["at"] = time.strftime("%Y-%m-%d %H:%M")
        with open(rp, "w", encoding="utf-8") as fh:
            json.dump(report, fh, indent=1)
    done = sum(1 for m in maps if report.get(m, {}).get("status") == "done")
    print(f"tas_sg: {done} of {len(maps)} packed; summary in {rp}")


if __name__ == "__main__":
    main()

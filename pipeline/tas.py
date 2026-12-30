"""TAS runs as extra runs on a map.

Which TAS goes on which map is a local choice, listed in tas.json at the repo root (git-ignored; tas.example.json shows
the format):

  {"surf_ancientmemories": {"file": "/path/to/run.bin", "time_ms": 22207,
                            "label": "TAS", "note": "server timer, valid at sv_maxvelocity 2000"}}

The file is a run log of the game: 108 bytes per frame (REC below), with the game's own positions before and after each
frame's move. Its timer start is found with the same start / finish the map's Surf Gateway runs were aligned on
(align.time_run), so all lines on the map are timed alike; build_map checks the measured time against time_ms.
"""
import json
import os
import struct

import demo

REC = struct.Struct("<4i3f3ff3f3fi3f3fid")      # frame, msec, buttons, _, fsu[3], view[yaw, pitch, roll], hp,
                                                # pre origin/vel/onground, post origin[18:21]/vel/onground[24], rem


def read(data):
    """run log bytes -> [demo.Frame] (pre-move origin, angles as (pitch, yaw, roll), like a demo)"""
    if len(data) == 0 or len(data) % REC.size:
        raise ValueError(f"not a TAS run log ({len(data)} bytes, records are {REC.size})")
    out = []
    for o in range(0, len(data), REC.size):
        r = REC.unpack_from(data, o)
        if not 0 <= r[1] <= 255:
            raise ValueError(f"bad frame length {r[1]} ms at record {o // REC.size}")
        # the position BEFORE this frame's move (pre = the previous frame's post), like a demo frame's origin: the
        # tracks put frame i at the time before its own msec (with post the speed saws by 7/8 ms every frame)
        out.append(demo.Frame(r[1], (r[11], r[12], r[13]), (r[8], r[7], r[9]), r[17], r[2]))
    return out


def config(path):
    """tas.json -> {map: entry}; {} if there is none"""
    if not os.path.exists(path):
        return {}
    with open(path, encoding="utf-8") as fh:
        cfg = json.load(fh)
    if not isinstance(cfg, dict):
        raise ValueError(f"{path}: expected an object of map -> TAS entry")
    for m, e in cfg.items():
        if not isinstance(e, dict) or "file" not in e or not isinstance(e.get("time_ms"), (int, float)):
            raise ValueError(f"{path}: {m} needs \"file\" and a numeric \"time_ms\"")
        if "t0_ms" in e and not (isinstance(e["t0_ms"], (int, float)) and 0 <= e["t0_ms"] < 3600000):
            raise ValueError(f"{path}: {m}: \"t0_ms\" (the timer start on the run's own clock) must be a number of ms")
    return cfg

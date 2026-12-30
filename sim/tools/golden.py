"""Game parity of a build: each map's script (ref_script) played in hlsim against the game's own log of it (ref): no
frame's position more than 0.05 u from the log between the sim start and the sim's zone entry. The frames +-1 round a
teleport (a jump > 300 u in either; the game logs it a frame later) are not compared.

  python -I sim/tools/golden.py ENV.json [ENV.json ...] [--hlsim build/native/hlsim | --hlsim "node build/wasm/hlsim.js"]

ENV.json: a map's settings, see make_env.py. The scripts and game logs aren't in the repository. Exit code 1 if a map
fails."""
import argparse
import json
import math
import os
import re
import shlex
import struct
import subprocess
import sys
import tempfile

REC = struct.Struct("<4i3f3ff3f3fi3f3fid")
TELE_JUMP = 300.0
TOL = 0.05


def positions(path):
    b = open(path, "rb").read()
    return [REC.unpack_from(b, i)[18:21] for i in range(0, len(b) // REC.size * REC.size, REC.size)]


def check(cfg, hlsim):
    with tempfile.TemporaryDirectory() as d:
        out = os.path.join(d, "sim.bin")
        p = subprocess.run(shlex.split(hlsim) + [cfg["bsp"], cfg["ref_script"], cfg["ref"], out,
                                                 f"start={cfg['sim_start']}"] + cfg["rules"],
                           capture_output=True, text=True, env=dict(os.environ, **cfg["env"]))
        z = re.search(r"ZONE=(\d+) timer ([\d.]+)", p.stdout)
        if not os.path.isfile(out):
            return False, "no output: " + (p.stdout + p.stderr)[-300:]
        a, b = positions(out), positions(cfg["ref"])
    end = min(len(a), len(b), int(z.group(1)) + 1 if z else len(b))
    skip = {t + k for r in (a, b) for t in range(1, len(r)) if math.dist(r[t - 1], r[t]) > TELE_JUMP for k in (-1, 0, 1)}
    worst = max(((math.dist(a[i], b[i]), i) for i in range(cfg["sim_start"], end) if i not in skip), default=(0.0, -1))
    ok = worst[0] <= TOL and z is not None
    return ok, (f"zone frame {z.group(1)} timer {z.group(2)}" if z else "no zone entry") + \
        f"; worst gap {worst[0]:.4f} u at frame {worst[1]} (frames {cfg['sim_start']}..{end - 1}, {len(skip)} teleport frames skipped)"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("envs", nargs="+")
    ap.add_argument("--hlsim", default=os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "build", "native", "hlsim"))
    a = ap.parse_args()
    bad = 0
    for e in a.envs:
        cfg = json.load(open(e, encoding="utf-8"))
        if not cfg.get("ref_script"):
            print(f"{cfg['map']}: no banked best script - skipped")
            continue
        ok, msg = check(cfg, a.hlsim)
        bad += not ok
        print(f"{cfg['map']}: {msg} -> {'OK' if ok else 'FAIL'}", flush=True)
    print("golden:", "all OK" if not bad else f"{bad} map(s) FAILED")
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()

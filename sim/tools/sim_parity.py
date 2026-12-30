"""Parity of the sim's builds: the same scripts through two hlsim builds (native and WebAssembly, or any two), and a
script against its own game log.

  python -I sim/tools/sim_parity.py --map-env ENV.json [--script S.hltas --ref R.bin --start N] [--fuzz 200 --seed 1]
      [--a build/native/hlsim] [--b "node build/wasm/hlsim.js"]

ENV.json: a map's settings, see make_env.py; its script, game log and sim start are the default job. Both builds run in
--serve mode (the map loads once); each job is the script sent inline, its records returned as hex, so the comparison is of every byte of every frame.

--fuzz N: N more scripts, each the given one with random edits from a random frame on (strafe types and sides,
counts, yaws, duck / jump / ducktap / autojump flags), the edits the browser editor makes. Every one must give
byte-identical records in both builds. Exit code 1 on any difference; the first ones are printed with the frame and
field where they part."""
import argparse
import json
import os
import random
import shlex
import struct
import subprocess
import sys

REC = struct.Struct("<4i3f3ff3f3fi3f3fid")
FIELDS = ["pf", "ms", "buttons", "paused", "fmove", "smove", "umove", "yaw", "pitch", "roll", "hp",
          "pre.x", "pre.y", "pre.z", "pre.vx", "pre.vy", "pre.vz", "pre.og",
          "post.x", "post.y", "post.z", "post.vx", "post.vy", "post.vz", "post.og", "remainder"]


class Serve:
    """one `hlsim <map> --serve` process"""

    def __init__(self, cmd, bsp, rules, env):
        self.p = subprocess.Popen(shlex.split(cmd) + [bsp, "--serve"] + rules, stdin=subprocess.PIPE,
                                  stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1,
                                  env=dict(os.environ, **env))
        for line in self.p.stdout:
            if line.startswith("READY"):
                return
        raise RuntimeError(f"{cmd}: no READY")

    def run(self, text, ref, start):
        """(records bytes, the result lines) of one inline job"""
        self.p.stdin.write(f"-\t{ref}\t-\t{start}\t0\n" + text.rstrip("\n") + "\nENDSCRIPT\n")
        self.p.stdin.flush()
        recs, lines = b"", []
        for line in self.p.stdout:
            line = line.rstrip("\n")
            if line == "DONE":
                return recs, lines
            if line.startswith("BIN "):
                recs = bytes.fromhex(line[4:])
            else:
                lines.append(line)
        raise RuntimeError("hlsim exited")

    def close(self):
        self.p.kill()


def first_difference(a, b):
    """(frame, field, value a, value b) where two record streams first differ, or None"""
    n = min(len(a), len(b)) // REC.size
    for i in range(n):
        ra, rb = REC.unpack_from(a, i * REC.size), REC.unpack_from(b, i * REC.size)
        for k, (x, y) in enumerate(zip(ra, rb)):
            if x != y and not (x != x and y != y):
                return i, FIELDS[k], x, y
    if len(a) != len(b):
        return n, "length", len(a) // REC.size, len(b) // REC.size
    return None


def frame_lines(lines):
    """indices of the frame bulk lines (after 'frames', with the 7 '|' fields)"""
    out, on = [], False
    for i, l in enumerate(lines):
        t = l.strip()
        if t == "frames":
            on = True
        elif on and t and not t.startswith("//") and t.count("|") >= 6:
            out.append(i)
    return out


def mutate(lines, rng, first_line):
    """a copy of the script's lines with 1-6 random edits on frame lines from first_line on"""
    lines = list(lines)
    cand = [i for i in frame_lines(lines) if i >= first_line]
    if not cand:
        return lines
    for _ in range(rng.randint(1, 6)):
        i = rng.choice(cand)
        f = lines[i].split("|")
        kind = rng.randrange(6)
        flags = list(f[0].ljust(10, "-"))
        if kind == 0:                                  # strafe on, type and side
            flags[0], flags[1], flags[2] = "s", rng.choice("01246"), rng.choice("0123")
            if flags[1] in "46":
                flags[2] = rng.choice("01")
            if flags[1] == "6":                        # smooth accel: an offset, and how smooth in ms
                f[4] = f"- {rng.uniform(-2, 2):.3f} {rng.randint(0, 200)}"
        elif kind == 1:                                # count
            try:
                f[6] = str(max(1, int(f[6]) + rng.randint(-3, 3)))
            except ValueError:
                pass
        elif kind == 2:                                # yaw
            try:
                f[5] = repr(round(float(f[5]) + rng.uniform(-3, 3), 4))
            except ValueError:
                f[5] = repr(round(rng.uniform(-180, 180), 3))
        elif kind == 3:                                # autojump / ducktap / duck before collision / lgagst
            pos, ch = rng.choice([(3, "l"), (4, "j"), (5, "d"), (7, "c")])
            flags[pos] = "-" if flags[pos] == ch else ch
        elif kind == 4:                                # held duck / jump in the action field
            act = list(f[2].ljust(6, "-"))
            pos, ch = rng.choice([(0, "j"), (1, "d")])
            act[pos] = "-" if act[pos] == ch else ch
            f[2] = "".join(act)
        else:                                          # movement keys
            keys = list(f[1].ljust(6, "-"))
            pos, ch = rng.choice([(0, "f"), (1, "l"), (2, "r"), (3, "b")])
            keys[pos] = "-" if keys[pos] == ch else ch
            f[1] = "".join(keys)
        f[0] = "".join(flags)
        lines[i] = "|".join(f)
    return lines


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--map-env", required=True)
    ap.add_argument("--script", help="default: the map's banked best (ref_script)")
    ap.add_argument("--ref", help="default: its game log (ref)")
    ap.add_argument("--start", type=int, help="default: the map's sim_start")
    ap.add_argument("--a", default=os.path.join(os.path.dirname(__file__), "..", "build", "native", "hlsim"))
    ap.add_argument("--b", default="node " + os.path.join(os.path.dirname(__file__), "..", "build", "wasm", "hlsim.js"))
    ap.add_argument("--fuzz", type=int, default=0)
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--from-frame", type=int, default=0, help="edits only on script lines that play from this frame on")
    args = ap.parse_args()
    cfg = json.load(open(args.map_env, encoding="utf-8"))
    args.script = args.script or cfg.get("ref_script")
    args.ref = args.ref or cfg.get("ref")
    args.start = cfg.get("sim_start", 0) if args.start is None else args.start
    a = Serve(args.a, cfg["bsp"], cfg["rules"], cfg["env"])
    b = Serve(args.b, cfg["bsp"], cfg["rules"], cfg["env"])
    text = open(args.script, encoding="utf-8").read()
    lines = text.splitlines()
    # the script line playing frame --from-frame (count fields summed over frame lines)
    first_line, fr = 0, 0
    for i in frame_lines(lines):
        try:
            n = int(lines[i].split("|")[6])
        except ValueError:
            n = 1
        if fr + n > max(args.from_frame, args.start):
            first_line = i
            break
        fr += n
    bad = 0
    ra, la = a.run(text, args.ref, args.start)
    rb, lb = b.run(text, args.ref, args.start)
    vs = [l for l in la if l.startswith("vs ref") or l.startswith("ZONE")]
    print("script:", " | ".join(vs))
    d = first_difference(ra, rb)
    if d or la != lb:
        bad += 1
        print("  builds differ:", d, "" if la == lb else "(result lines too)")
    rng = random.Random(args.seed)
    for k in range(args.fuzz):
        t = "\n".join(mutate(lines, rng, first_line)) + "\n"
        ra, la = a.run(t, args.ref, args.start)
        rb, lb = b.run(t, args.ref, args.start)
        d = first_difference(ra, rb)
        if d or la != lb:
            bad += 1
            if bad <= 5:
                print(f"  fuzz {k}: builds differ at {d}" + ("" if la == lb else f"; lines {la[-2:]} vs {lb[-2:]}"))
    a.close()
    b.close()
    print(f"{1 + args.fuzz} scripts, {bad} with a difference between the builds")
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()

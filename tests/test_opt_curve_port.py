"""web/tas/opt_curve.js against the Python original it ports, companion_opt.py (from the author's own TAS tools, not public), mode "curve":
for random selections of a script and synthetic records of the run there (W A S D frames, BXT-like move amounts, duck
and jump), the same keys-only start (keys, unwrapped yaws, knots, holds, switches, scales, slopes), and for random
parameter vectors the same candidate frames and the same window text. Needs node, SC_COMPANION_OPT=<companion_opt.py>
and SC_COMPANION_EDIT=<companion_edit.py>, else it skips. They are only read: companion_opt's setup_curve / frames /
template / fast_text / cand_text / op, catmull, key_of and jump_presses are taken from its source with ast and run on
companion_edit's Script. The sim side (the rewrite check on real flights) is in test_opt_run.py."""
import ast
import hashlib
import json
import math
import os
import random
import shutil
import subprocess
import sys
import tempfile
import types
import unittest

import numpy as np

import helpers
import test_script_port

OPT = os.environ.get("SC_COMPANION_OPT")
EDIT = os.environ.get("SC_COMPANION_EDIT")
NODE = shutil.which("node")
FIXTURE = os.path.join(helpers.ROOT, "tests", "fixtures", "edit_sample.hltas")
METHODS = ("setup_curve", "frames", "template", "fast_text", "cand_text", "op")


def load_curve(path, edit):
    with open(path, encoding="utf-8") as fh:
        tree = ast.parse(fh.read())
    want_f = {"catmull", "key_of", "jump_presses"}
    want_c = {"IN_JUMP", "IN_TURN", "MOVES", "FLIP", "REWRITE_TOL", "JUMP_MOVE"}
    body = []
    for node in tree.body:
        if isinstance(node, ast.Assign) and any(
                (isinstance(t, ast.Name) and t.id in want_c) or
                (isinstance(t, ast.Tuple) and any(isinstance(e, ast.Name) and e.id in want_c for e in t.elts))
                for t in node.targets):
            body.append(node)
        elif isinstance(node, ast.FunctionDef) and node.name in want_f:
            body.append(node)
        elif isinstance(node, ast.ClassDef) and node.name == "Problem":
            body += [m for m in node.body if isinstance(m, ast.FunctionDef) and m.name in METHODS]

    class Refused(ValueError):
        pass
    ns = {"math": math, "np": np, "Script": edit.Script, "Refused": Refused}
    exec(compile(ast.Module(body=body, type_ignores=[]), path, "exec"), ns)
    return ns


IN_DUCK, IN_JUMP, IN_F, IN_B, IN_L, IN_R = 4, 2, 8, 16, 512, 1024


def records(r, n):
    """n synthetic records: runs of one key set (some BXT-like amounts no key set makes), a drifting yaw, duck runs,
    one-frame jump presses and a held jump"""
    out, yaw = [], r.uniform(-180, 180)
    key, left = "r", 0
    duck = jump = 0
    for i in range(n):
        if left <= 0:
            key = r.choice(["r", "l", "fr", "fl", "f", "", "r", "l", "br", "b"])
            left = r.randint(3, 40)
        left -= 1
        fm = (250.0 if "f" in key else 0.0) - (250.0 if "b" in key else 0.0)
        sm = (250.0 if "r" in key else 0.0) - (250.0 if "l" in key else 0.0)
        if key and r.random() < 0.05:                  # BXT's own amounts: the nearest key set + a turned view
            fm, sm = r.choice([(277.0, 1946.0), (320.0, -2047.0), (-150.0, 900.0)])
        btn = (IN_F if fm > 0 else 0) | (IN_B if fm < 0 else 0) | (IN_R if sm > 0 else 0) | (IN_L if sm < 0 else 0)
        if r.random() < 0.3:
            btn |= r.choice([128, 256])                 # +left / +right: BXT turning the view
        if duck <= 0 and r.random() < 0.02:
            duck = r.randint(2, 20)
        if duck > 0:
            btn |= IN_DUCK
            duck -= 1
        if jump > 0:
            btn |= IN_JUMP
            jump -= 1
        elif r.random() < 0.03:
            btn |= IN_JUMP
            if r.random() < 0.2:
                jump = r.randint(1, 5)
        yaw += r.gauss(0, 2.0)
        if yaw > 180:
            yaw -= 360
        if yaw < -180:
            yaw += 360
        rec = [i, 10, btn, 0, fm, sm, 0.0, 0.0 + yaw, r.uniform(-5, 5), 0.0, 100.0] + [r.uniform(-1000, 1000)
                                                                                     for _ in range(14)] + [0.0]
        rec[17] = rec[24] = 0
        out.append(rec)
    return out


def problem(ns, edit, text, f0, f1, recs, duck, jump):
    sc = edit.Script(text)
    pad = max(0, f1 + 60 - (sc.total - 1))
    if pad:
        text = text.rstrip("\n") + "\n" + "|".join(["----------", "------", "------", sc.ft_at(sc.total - 1), "-", "-",
                                                    str(pad)]) + "\n"
        sc = edit.Script(text)
    end = min(sc.total - 1, f1 + 60)
    recs = [tuple(r) for r in recs]
    me = types.SimpleNamespace(f0=f0, f1=f1, text=text, end=end, win=sc.tail_text(f0, end), base=recs, loose=False,
                               mode="curve", duck_free=duck, jump_free=jump)
    for m in METHODS:
        setattr(me, m, types.MethodType(ns[m], me))
    me.play = lambda t: (recs, [])                    # the keys-only start flies as it is (the sim side: elsewhere)
    me.setup_curve(sc, 10)
    return me


JS = r"""
const fs = require('fs'), K = require(process.argv[1]), N = require(process.argv[2]), crypto = require('crypto');
const cases = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
const out = cases.map(c => {
  const P = N.window(c.text, c.f0, c.f1, []);
  let S;
  try { S = K.setup(P, c.recs, {duck: c.duck, jump: c.jump}); } catch (e) {
    return {error: e.constructor.name === 'EditError' ? String(e.message) : 'JS ' + e.stack};
  }
  const head = {keys0: S.keys0, yaw0: S.yaw0, knots: S.knots, endFree: S.endFree, nk: S.nk, sw: S.sw, minh: S.minh,
    scale: S.scale, slopes: S.slopes, dim: S.dim, fb: S.fb, rewritten: S.rewritten.length};
  const runs = c.xs.map(x => {
    const fr = K.frames(S, x);
    return {frames: fr, md5: crypto.createHash('md5').update(K.text(S, fr), 'utf8').digest('hex')};
  });
  return {win: P.win === c.win, head, runs};
});
fs.writeFileSync(process.argv[4], JSON.stringify(out));
"""


def close(a, b, tol=1e-9):
    if isinstance(a, (list, tuple)):
        return isinstance(b, (list, tuple)) and len(a) == len(b) and all(close(x, y, tol) for x, y in zip(a, b))
    if isinstance(a, float) or isinstance(b, float):
        return abs(a - b) <= tol * max(1.0, abs(a))
    return a == b


@unittest.skipUnless(OPT and EDIT and NODE and os.path.exists(OPT) and os.path.exists(EDIT),
                     "SC_COMPANION_OPT, SC_COMPANION_EDIT and node")
class CurvePort(unittest.TestCase):
    def test_same_start_frames_and_text(self):
        test_script_port.ORIG = EDIT
        edit = test_script_port.load_original(0)
        ns = load_curve(OPT, edit)
        sys.modules["companion_edit"] = edit           # fast_text imports fmt_yaw from it
        with open(FIXTURE, encoding="utf-8") as fh:
            base = fh.read()
        rng = random.Random(11)
        texts = [base]
        for seed in range(4):
            s = edit.Script(base)
            r = random.Random(seed)
            for _ in range(12):
                try:
                    s.apply(test_script_port.random_op(r, s, 100))
                except ValueError:
                    pass
            texts.append(s.text())
        cases, want = [], []
        for text in texts:
            sc = edit.Script(text)
            starts = [it["f"] for it in sc.items if "fields" in it and it["f"] > 100]
            ends = [it["f"] + it["n"] - 1 for it in sc.items if "fields" in it]
            if len(starts) < 2:
                continue
            for _ in range(40):
                f0 = rng.choice(starts[:-1])
                cand = [e for e in ends if f0 < e <= f0 + 300]
                if not cand:
                    continue
                f1 = rng.choice(cand)
                recs = records(rng, f1 - f0 + 62)
                duck, jump = rng.random() < 0.4, rng.random() < 0.4
                case = {"text": text, "f0": f0, "f1": f1, "recs": recs, "duck": duck, "jump": jump, "xs": [], "win": ""}
                try:
                    me = problem(ns, edit, text, f0, f1, recs, duck, jump)
                except ValueError as e:
                    cases.append(case)
                    want.append({"error": str(e)})
                    continue
                xs = [[0.0] * me.dim] + [[rng.gauss(0, rng.choice([0.5, 1, 3])) for _ in range(me.dim)] for _ in range(8)]
                runs = []
                for x in xs:
                    fr = me.frames(x)
                    runs.append({"frames": [[k, float(y), bool(d), bool(j)] for k, y, d, j in fr],
                                 "md5": hashlib.md5(me.fast_text(fr).encode()).hexdigest()})
                    if x is xs[1]:
                        self.assertEqual(me.fast_text(fr), me.cand_text(fr))
                head = {"keys0": me.keys0, "yaw0": [float(v) for v in me.yaw0], "knots": me.knots, "endFree": me.end_free,
                        "nk": me.nk, "sw": me.sw, "minh": me.minh, "scale": [float(v) for v in me.scale],
                        "slopes": [list(map(float, me.slopes[j])) for j in range(len(me.holds))], "dim": me.dim,
                        "fb": me.fb, "rewritten": len(me.rewritten)}
                case["xs"], case["win"] = xs, me.win
                cases.append(case)
                want.append({"win": True, "head": head, "runs": runs})
        self.assertGreater(sum(1 for w in want if "error" not in w), 100)
        with tempfile.TemporaryDirectory() as d:
            cp, op = os.path.join(d, "c.json"), os.path.join(d, "o.json")
            helpers.spit(cp, json.dumps(cases).encode())
            r = subprocess.run([NODE, "-e", JS, os.path.join(helpers.ROOT, "web", "tas", "opt_curve.js"),
                                os.path.join(helpers.ROOT, "web", "tas", "opt_numbers.js"), cp, op],
                               capture_output=True, text=True, timeout=600)
            self.assertEqual(r.returncode, 0, r.stderr[-2000:])
            with open(op, encoding="utf-8") as fh:
                got = json.load(fh)
        bad, nsw, nrw, nframes = [], 0, 0, 0
        for c, w, g in zip(cases, want, got):
            if "error" in w:
                if "error" not in g or g["error"].startswith("JS "):
                    bad.append(("error", c["f0"], c["f1"], w["error"], g.get("error")))
                continue
            if g.get("error") or not g["win"]:
                bad.append(("setup", c["f0"], c["f1"], g.get("error")))
                continue
            for k in w["head"]:
                if not close(w["head"][k], g["head"][k]):
                    bad.append(("head", c["f0"], c["f1"], k, w["head"][k], g["head"][k]))
                    break
            nsw += len(w["head"]["sw"])
            nrw += w["head"]["rewritten"]
            for k, (a, b) in enumerate(zip(w["runs"], g["runs"])):
                if not close(a["frames"], b["frames"]) or a["md5"] != b["md5"]:
                    bad.append(("run", c["f0"], c["f1"], k))
                    break
                nframes += len(a["frames"])
        self.assertEqual(bad[:3], [])
        self.assertGreater(nsw, 100)
        self.assertGreater(nrw, 20)
        self.assertGreater(nframes, 20000)


if __name__ == "__main__":
    unittest.main()

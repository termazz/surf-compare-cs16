"""web/tas/opt_numbers.js against the Python original it ports, companion_opt.py (from the author's own TAS tools, not public), mode
"numbers": for random selections of a script the same free parameters (ids, kinds, start values, scales, bounds, which
are locked), and for random parameter vectors the same ops and the same window text. Needs node,
SC_COMPANION_OPT=<companion_opt.py> and SC_COMPANION_EDIT=<companion_edit.py>, else it skips. They are only read:
companion_opt's setup_numbers / ops_for / num_ops / num_text are taken from its source with ast and run on
companion_edit's Script."""
import ast
import hashlib
import json
import math
import os
import random
import shutil
import subprocess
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


def load_numbers(path, edit):
    with open(path, encoding="utf-8") as fh:
        tree = ast.parse(fh.read())
    want_m = {"setup_numbers", "ops_for", "num_ops", "num_text"}
    want_c = {"OFFSET_SPAN", "BEND_RATE"}
    body = []
    for node in tree.body:
        if isinstance(node, ast.Assign) and any(isinstance(t, ast.Name) and t.id in want_c for t in node.targets):
            body.append(node)
        elif isinstance(node, ast.ClassDef) and node.name == "Problem":
            body += [m for m in node.body if isinstance(m, ast.FunctionDef) and m.name in want_m]

    class Refused(ValueError):
        pass
    ns = {"math": math, "np": np, "Script": edit.Script, "OFFSET_MAX": edit.OFFSET_MAX, "SPLIT": edit.SPLIT,
          "Refused": Refused}
    exec(compile(ast.Module(body=body, type_ignores=[]), path, "exec"), ns)
    return ns


def problem(ns, edit, text, f0, f1, fin):
    sc = edit.Script(text)
    pad = max(0, f1 + 60 - (sc.total - 1))         # Problem.__init__: fly on without input past the script's end
    if pad:
        text = text.rstrip("\n") + "\n" + "|".join(["----------", "------", "------", sc.ft_at(sc.total - 1), "-", "-",
                                                    str(pad)]) + "\n"
        sc = edit.Script(text)
    end = min(sc.total - 1, f1 + 60)
    me = types.SimpleNamespace(f0=f0, f1=f1, text=text, end=end, win=sc.tail_text(f0, end),
                               j0=(0, 0.0, None if fin is None else {"frame": fin}))
    for m in ("setup_numbers", "ops_for", "num_ops", "num_text"):
        setattr(me, m, types.MethodType(ns[m], me))
    me.setup_numbers(sc, set())
    return me


JS = r"""
const fs = require('fs'), N = require(process.argv[1]);
const cases = JSON.parse(fs.readFileSync(process.argv[2], 'utf8')), crypto = require('crypto');
const out = cases.map(c => {
  const P = N.window(c.text, c.f0, c.f1, []);
  let S;
  try { S = N.setup(P, c.fin); } catch (e) { return {error: String(e.message)}; }
  const params = S.params.map(p => [p.id, p.kind, p.f, p.x0, p.scale, p.lo, p.hi, p.locked]);
  const runs = c.xs.map(x => {
    try {
      const ops = N.ops(S, P, x);
      return {ops, md5: crypto.createHash('md5').update(N.text(S, P, ops), 'utf8').digest('hex')};
    } catch (e) { return {err: e.constructor.name === 'EditError' ? 'refused' : 'JS ' + e.stack}; }
  });
  return {win: P.win === c.win, params, runs};
});
fs.writeFileSync(process.argv[3], JSON.stringify(out));
"""


@unittest.skipUnless(OPT and EDIT and NODE and os.path.exists(OPT) and os.path.exists(EDIT),
                     "SC_COMPANION_OPT, SC_COMPANION_EDIT and node")
class NumbersPort(unittest.TestCase):
    def test_same_params_ops_and_text(self):
        test_script_port.ORIG = EDIT
        edit = test_script_port.load_original(0)
        ns = load_numbers(OPT, edit)
        with open(FIXTURE, encoding="utf-8") as fh:
            base = fh.read()
        rng = random.Random(5)
        cases, want = [], []
        texts = [base]
        # more shapes: the sample after random edit sessions (bulks split, types changed, keys-only frames)
        for seed in range(6):
            s = edit.Script(base)
            r = random.Random(seed)
            for _ in range(12):
                try:
                    s.apply(test_script_port.random_op(r, s, 100))
                except ValueError:
                    pass
            texts.append(s.text())
        for text in texts:
            sc = edit.Script(text)
            starts = [it["f"] for it in sc.items if "fields" in it and it["f"] > 100]
            ends = [it["f"] + it["n"] - 1 for it in sc.items if "fields" in it]
            if len(starts) < 2:
                continue
            for _ in range(40):
                f0 = rng.choice(starts[:-1])
                cand = [e for e in ends if f0 < e <= f0 + 400]
                if not cand:
                    continue
                f1 = rng.choice(cand)
                fin = rng.choice([None, f1, f1 + 30, f0 + (f1 - f0) // 2])
                try:
                    me = problem(ns, edit, text, f0, f1, fin)
                except ValueError as e:
                    cases.append({"text": text, "f0": f0, "f1": f1, "fin": fin, "xs": [], "win": ""})
                    want.append({"error": str(e)})
                    continue
                xs = [[rng.gauss(0, rng.choice([0.5, 1, 3])) for _ in range(me.dim)] for _ in range(12)]
                runs = []
                for x in xs:
                    try:
                        ops = me.num_ops(x)
                        runs.append({"ops": ops, "md5": hashlib.md5(me.num_text(ops).encode()).hexdigest()})
                    except ValueError:
                        runs.append({"err": "refused"})
                params = [[p["id"], p["kind"], p["f"], p["x0"], p["scale"], p["lo"], p["hi"], p["locked"]] for p in me.params]
                cases.append({"text": text, "f0": f0, "f1": f1, "fin": fin, "xs": xs, "win": me.win})
                want.append({"win": True, "params": params, "runs": runs})
        self.assertGreater(len(cases), 150)
        with tempfile.TemporaryDirectory() as d:
            cp, op = os.path.join(d, "c.json"), os.path.join(d, "o.json")
            helpers.spit(cp, json.dumps(cases).encode())
            r = subprocess.run([NODE, "-e", JS, os.path.join(helpers.ROOT, "web", "tas", "opt_numbers.js"), cp, op],
                               capture_output=True, text=True, timeout=600)
            self.assertEqual(r.returncode, 0, r.stderr[-2000:])
            with open(op, encoding="utf-8") as fh:
                got = json.load(fh)
        bad = []
        nops = nfree = 0
        for c, w, g in zip(cases, want, got):
            for p in w.get("params", []):                            # the page's yaw speeds may go below 0 (the view turning away from the key)
                if p[1] == "rate":
                    p[5] = -36000.0
            if "error" in w:
                if "error" not in g:
                    bad.append(("error", c["f0"], c["f1"], w["error"]))
                continue
            if g.get("error") or not g["win"] or g["params"] != w["params"]:
                bad.append(("params", c["f0"], c["f1"], c["fin"], w.get("params"), g.get("params"), g.get("error")))
                continue
            nfree += sum(1 for p in w["params"] if not p[7])
            for k, (a, b) in enumerate(zip(w["runs"], g["runs"])):
                away = any(o["op"] == "num" and o["v"] < 0 and any(p[1] == "rate" and p[2] == o["f"] for p in w["params"]) for o in b.get("ops", []))
                if a != b and not away:
                    bad.append(("run", c["f0"], c["f1"], k, a, b))
                    break
                nops += len(a.get("ops", []))
        self.assertEqual(bad[:3], [])
        self.assertGreater(nfree, 200)
        self.assertGreater(nops, 1000)


if __name__ == "__main__":
    unittest.main()

"""web/tas/script.js against the Python original it ports, companion_edit.py (from the author's own TAS tools, not public), op by op.

Random edit sessions (ops picked from the script's own segments, as the editor offers them) run on both; after every op
the script text and whether the op was refused must be the same. Needs node and SC_COMPANION_EDIT=<path of
companion_edit.py> (else it skips); SC_EDIT_SCRIPTS=<.hltas;...> adds scripts to tests/fixtures/edit_sample.hltas
(first frame editable: SC_EDIT_FIRST, default 290 for them). SC_EDIT_SESSIONS: sessions per script (default 60)."""
import hashlib
import importlib.util
import json
import os
import random
import shutil
import subprocess
import sys
import tempfile
import types
import unittest

import helpers

ROOT = helpers.ROOT
ORIG = os.environ.get("SC_COMPANION_EDIT")
FIXTURE = os.path.join(ROOT, "tests", "fixtures", "edit_sample.hltas")

NODE = r"""
const fs = require('fs'), crypto = require('crypto'), {Script} = require(process.argv[1]);
const jobs = JSON.parse(fs.readFileSync(process.argv[2], 'utf8')), bad = [];
for (const j of jobs) {
  const s = new Script(j.text, {first: j.first});
  for (let k = 0; k < j.steps.length; k++) {
    const st = j.steps[k];
    let ok = true, err = '';
    try { s.apply(st.op); } catch (e) { ok = false; err = String(e.message); if (e.constructor.name !== 'EditError') err = 'JS ' + e.stack; }
    const md5 = crypto.createHash('md5').update(s.text(), 'utf8').digest('hex');
    if (ok !== st.ok || md5 !== st.md5) {
      bad.push({job: j.name, step: k, op: st.op, ok, want_ok: st.ok, err, want_err: st.err, text_differs: md5 !== st.md5});
      break;
    }
  }
}
console.log(JSON.stringify(bad));
"""


def load_original(first):
    stub_rs = types.ModuleType("run_start")
    stub_rs.edit_from = lambda: first
    sys.modules["run_start"] = stub_rs
    sys.modules.setdefault("mapcfg", types.ModuleType("mapcfg"))
    spec = importlib.util.spec_from_file_location(f"companion_edit_{first}", ORIG)
    m = importlib.util.module_from_spec(spec)
    sys.dont_write_bytecode = True
    spec.loader.exec_module(m)
    return m


def random_op(r, sc, first):
    segs = [s for s in sc.edit_segments() if not s["locked"]]
    if not segs:
        return {"op": "split", "f": first}
    s = r.choice(segs)
    f = r.randint(s["f0"], s["f1"])
    side = r.choice(["l", "r", "best", "yaw"])
    pick = r.random()
    kinds = [
        lambda: {"op": "split", "f": f},
        lambda: {"op": "join", "f": s["f0"]},
        lambda: {"op": "join_range", "f0": s["f0"], "f1": s["f1"] + r.randint(1, 200)},
        lambda: {"op": "delete", "f": f},
        lambda: {"op": "delete_after", "f": f},
        lambda: {"op": "mark", "f": f, "name": r.choice(["a", "b", "ramp 2", "exit"])},
        lambda: {"op": "unmark", "f": f},
        lambda: {"op": "kind", "f": f, "type": r.choice(["maxaccel", "maxangle", "maxdecel"]), "side": side,
                 "yaw": round(r.uniform(-400, 400), r.randint(0, 6))},
        lambda: {"op": "kind", "f": f, "type": "alternate", "side": r.choice(["lr", "rl"]), "n": r.randint(1, 40),
                 "offset": r.choice([0, -0.5, -1.25, round(r.uniform(-3, 0), 5)])},
        lambda: {"op": "kind", "f": f, "type": "yawspeed", "side": r.choice(["l", "r"]),
                 "yawspeed": round(r.uniform(0, 2000), r.randint(0, 5))},
        lambda: {"op": "kind", "f": f, "type": "yawoffset", "side": r.choice(["l", "r"]),
                 "offset": round(r.uniform(-5, 5), r.randint(0, 5))},
        lambda: {"op": "kind", "f": f, "type": "none", "duck": r.choice([None, True, False])},
        lambda: {"op": "count", "f": s["f0"], "n": max(1, s["n"] + r.randint(-20, 20))},
        lambda: {"op": "num", "f": s["f0"], "v": round(r.uniform(-30, 400), r.randint(0, 6))},
        lambda: {"op": "move_boundary", "f": s["f0"], "n": r.choice([-1, 1]) * r.randint(1, 30)},
        lambda: {"op": r.choice(["dbc", "ducktap", "autojump", "hold_jump", "bhop"]), "f": f, "on": r.random() < 0.6},
        lambda: {"op": "fix_hop", "f": f},
        lambda: {"op": "yaw", "f0": f, "f1": f + r.randint(0, 40), "d0": round(r.uniform(-5, 5), 3),
                 "d1": round(r.uniform(-5, 5), 3)},
        lambda: {"op": "bend", "f0": f, "f1": f + r.randint(0, 40), "d": round(r.uniform(-8, 8), 4),
                 "carry": r.random() < 0.7, "stop": r.choice([None, f + r.randint(41, 120)])},
        lambda: {"op": "switch", "f": s["f0"], "n": r.choice([-1, 1]) * r.randint(1, 20)},
        lambda: {"op": "key", "f0": f, "f1": f + r.randint(0, 30), "key": r.choice(["l", "r", ""])},
        lambda: {"op": "duck", "f0": f, "f1": f + r.randint(0, 30), "on": r.random() < 0.5},
        lambda: {"op": "fill", "f0": f, "f1": f + r.randint(0, 60), "kind": r.choice(["maxaccel", "alternate", "yaw"]),
                 "dir": r.choice(["l", "r"]), "n": r.randint(1, 40), "yaw": round(r.uniform(0, 360), 2)},
        lambda: {"op": "explicit", "f0": f, "f1": f + 2,
                 "frames": [[r.choice(["", "l", "r", "fl", "br"]), round(r.uniform(-400, 400), 4), r.random() < 0.3]
                            + ([True] if r.random() < 0.2 else []) for _ in range(3)]},
        lambda: {"op": "tail", "f": f, "drop": r.randint(1, 30)},
        lambda: {"op": "multi", "label": "two", "ops": [{"op": "split", "f": f}, {"op": "count", "f": f, "n": r.randint(1, 30)}]},
    ]
    return kinds[int(pick * len(kinds))]()


def session(mod, text, first, seed, steps=25):
    r = random.Random(seed)
    sc = mod.Script(text)
    out = []
    for _ in range(steps):
        op = random_op(r, sc, first)
        ok, err = True, ""
        try:
            sc.apply(op)
        except (ValueError, KeyError, IndexError, TypeError, StopIteration, AssertionError) as e:
            ok, err = False, f"{type(e).__name__}: {e}"
        out.append({"op": op, "ok": ok, "err": err, "md5": hashlib.md5(sc.text().encode()).hexdigest()})
    return out


@unittest.skipUnless(ORIG and os.path.exists(ORIG or "") and shutil.which("node"), "SC_COMPANION_EDIT and node")
class Port(unittest.TestCase):
    def test_sessions_match_the_original(self):
        scripts = [(FIXTURE, 100)]
        for p in filter(None, os.environ.get("SC_EDIT_SCRIPTS", "").split(";")):
            scripts.append((p, int(os.environ.get("SC_EDIT_FIRST", "290"))))
        n = int(os.environ.get("SC_EDIT_SESSIONS", "60"))
        jobs = []
        for path, first in scripts:
            mod = load_original(first)
            with open(path, encoding="utf-8") as fh:
                text = fh.read()
            for seed in range(n):
                jobs.append({"name": f"{os.path.basename(path)}#{seed}", "text": text, "first": first,
                             "steps": session(mod, text, first, seed)})
        refused = sum(not st["ok"] for j in jobs for st in j["steps"])
        total = sum(len(j["steps"]) for j in jobs)
        self.assertLess(refused, total * 0.8, "the generator mostly makes ops that apply")
        with tempfile.TemporaryDirectory() as d:
            jf = os.path.join(d, "jobs.json")
            with open(jf, "w", encoding="utf-8") as fh:
                json.dump(jobs, fh)
            r = subprocess.run(["node", "-e", NODE, os.path.join(ROOT, "web", "tas", "script.js"), jf],
                               capture_output=True, text=True, timeout=600)
        self.assertEqual(r.returncode, 0, r.stderr[-3000:])
        bad = json.loads(r.stdout)
        self.assertEqual(bad, [], json.dumps(bad[:3], indent=1, ensure_ascii=False)[:6000])
        print(f"\n{len(jobs)} sessions, {total} ops ({refused} refused by both): the same text after every op")


if __name__ == "__main__":
    unittest.main()

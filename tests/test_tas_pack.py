"""The TAS editor's map pack (pipeline/tas_pack.py) and the browser sim that plays it (web/tas/simhost.js).

- Unit: a synthetic pack - files back to back with the right index, white= (a run log) never packed, only the
  no-input start of the run log packed, local-folder env vars dropped, paths rewritten into the sim's /m/.
- web/tas/hlsim_web.* is what sim/build.sh web builds (when a build is there to compare).
- Real data (SC_SIM_ENVS=<dir of make_env.py files> with surf_boreas_b3.json; needs node): the pack, played by
  simhost.js in node with the committed hlsim_web.js, gives the game log's positions exactly up to the finish."""
import json
import re
import os
import struct
import subprocess
import shutil
import tempfile
import unittest

import helpers
import tas_pack

ROOT = helpers.ROOT
ENVS = os.environ.get("SC_SIM_ENVS")
F = "<4i3f3ff3f3fi3f3fid"


def rec(i, pos, vel=(0, 0, 0), buttons=0):
    return struct.pack(F, i, 8, buttons, 0, 0, 0, 0, 0, 0, 0, 100, *pos, *vel, 0, *pos, *vel, 1, 0.0)


class Pack(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp)
        p = lambda n, data: (helpers.spit(os.path.join(self.tmp, n), data), os.path.join(self.tmp, n))[1]
        self.body = (b"// wait\n----------|------|------|0.01|-|-|20\n----------|------|------|0.01|-|-|10|cmd\n"
                     b"// mine\ns41-------|------|------|0.01|5|-|40\n")
        log = b"".join(rec(i, (10, 20, 30 - min(i, 5))) for i in range(8))
        log += b"".join(rec(i, (10 + 3 * (i - 8), 20, 25), (100, 0, 0), 8) for i in range(8, 12))
        self.env = {"map": "surf_x", "bsp": p("x.bsp", b"BSP!"), "ref": p("log.bin", log), "ref_script": p("s.hltas", b"version 1\nframes\n" + self.body),
                    "rules": [f"models={p('m.tris', b'TRIS')}", f"white={p('log2.bin', b'SECRET')}", f"keepout={p('k.txt', b'# k')}"],
                    "env": {"SURF_CLIPS": f"{p('c0.bsp', b'C0')};{p('c1.bsp', b'C11')}", "SURF_T0": "5", "SURF_DATA": "/x",
                            "SURF_HL": "/y", "SURF_MAP": "surf_x", "SURF_ZONE": "1,2,3,4,5,6"}, "sim_start": 9}
        self.envf = p("env.json", json.dumps(self.env).encode())

    def test_layout(self):
        out = os.path.join(self.tmp, "out")
        meta = tas_pack.pack(self.envf, out, start=6)
        blob = helpers.slurp(os.path.join(out, "pack.bin"))
        got = {f["name"]: blob[f["offset"]:f["offset"] + f["size"]] for f in meta["files"]}
        self.assertEqual(got["map.bsp"], b"BSP!")
        self.assertEqual(got["clip000.bsp"] + got["clip001.bsp"], b"C0C11")
        self.assertEqual(got["models.tris"], b"TRIS")
        self.assertEqual(len(got["start.bin"]), 7 * 108)
        self.assertNotIn(b"SECRET", blob)
        self.assertEqual(meta["rules"], "models=/m/models.tris keepout=/m/keepout.txt")
        self.assertEqual(meta["env"], {"SURF_CLIPS": "/m/clip000.bsp;/m/clip001.bsp", "SURF_T0": "5", "SURF_ZONE": "1,2,3,4,5,6"})
        self.assertEqual((meta["start"], meta["t0"], meta["bytes"]), (6, 5, len(blob)))
        self.assertEqual(helpers.slurp(os.path.join(out, "best.hltas")), b"version 1\nframes\n" + self.body)
        self.assertEqual(meta["first"], 30)                  # the leading no-input lines (20 + 10 frames)
        self.assertEqual([x["name"] for x in meta["scripts"]], ["starter", "best"])
        starter = helpers.slurp(os.path.join(out, "base.hltas")).decode()
        self.assertTrue(starter.startswith("version 1\nframes\n// wait\n----------|------|------|0.01|-|-|20\n"
                                           "----------|------|------|0.01|-|-|10|cmd\n"))
        self.assertTrue(starter.endswith("\ns03-------|------|------|0.01|0|-|600\n"))   # heading of the log at t0: +x
        self.assertNotIn("s41", starter)                     # nothing of the best's own movement
        self.assertNotIn("start_zone", meta)                 # no built map next to it: no zones
        self.assertEqual(json.loads(helpers.slurp(os.path.join(out, "pack.json"))), meta)

    def test_start_zone_and_shift(self):
        out = os.path.join(self.tmp, "m", "tas")
        os.makedirs(os.path.dirname(out))
        # the log moves along +x (3 u a frame) from frame 8; the end box is touched at frame 10
        helpers.spit(os.path.join(self.tmp, "m", "runs.json"), json.dumps({"align": {"timer": {"kind": "zones",
                     "start": [-100, -100, 0, -4, 100, 100], "end": [30, -100, 0, 600, 100, 100]}}}).encode())
        meta = tas_pack.pack(self.envf, out, start=6)
        self.assertEqual(meta["start_zone"], [-100, -100, 0, -4, 100, 100])
        self.assertEqual(meta["start_shift"], 5 - 9)        # SURF_T0 5; frame 8 the last in it (x 10 + 16 >= 12)

    def test_start_must_be_before_any_input(self):
        self.assertEqual(tas_pack.standing_frames(helpers.slurp(self.env["ref"])), 8)
        with self.assertRaises(ValueError):          # frame 8 already has input: it is the run's own
            tas_pack.pack(self.envf, os.path.join(self.tmp, "o2"), start=8)
        with self.assertRaises(ValueError):          # no start given and too few still frames: refused too
            tas_pack.pack(self.envf, os.path.join(self.tmp, "o3"))

    def test_local_pack_takes_the_log_to_the_sim_start(self):
        # --local (a pack for this machine only): the log up to the env's sim_start, frames of the run itself, marked
        meta = tas_pack.pack(self.envf, os.path.join(self.tmp, "o4"), local=True)
        self.assertEqual((meta["start"], meta.get("local")), (9, True))
        blob = helpers.slurp(os.path.join(self.tmp, "o4", "pack.bin"))
        f = next(x for x in meta["files"] if x["name"] == "start.bin")
        self.assertEqual(f["size"], 10 * 108)
        self.assertEqual(blob[f["offset"]:f["offset"] + f["size"]], helpers.slurp(self.env["ref"])[:10 * 108])
        meta = tas_pack.pack(self.envf, os.path.join(self.tmp, "o5"), start=6, local=True)
        self.assertNotIn("local", meta)              # inside the still frames: an ordinary pack


class Built(unittest.TestCase):
    def test_committed_module_is_the_build(self):
        b = os.path.join(ROOT, "sim", "build", "web")
        if not os.path.exists(os.path.join(b, "hlsim_web.wasm")):
            self.skipTest("no sim/build/web (sim/build.sh web)")
        for n in ("hlsim_web.js", "hlsim_web.wasm"):
            self.assertEqual(helpers.slurp(os.path.join(b, n)), helpers.slurp(os.path.join(ROOT, "web", "tas", n)), n)


TRACK_RUN = r"""
const fs = require('fs'), T = require(process.argv[1]);
const r = T.recordsToTrack(new Uint8Array(fs.readFileSync(process.argv[2])), {t0Frame: +process.argv[3], timeMs: +process.argv[4]});
process.stdout.write(JSON.stringify({t0: r.t0, n: r.n, i0: r.i0, time: T.runTime(new Uint8Array(fs.readFileSync(process.argv[2])), +process.argv[3], +process.argv[5])}));
fs.writeFileSync(process.argv[2] + '.trk', Buffer.from(r.buf));
"""


@unittest.skipUnless(shutil.which("node"), "node")
class Track(unittest.TestCase):
    def test_same_track_as_the_pipeline(self):
        import math
        import tas
        import track
        recs = []
        x, z, vz = 0.0, 100.0, 0.0
        for i in range(400):                         # spawn, a fall onto the floor, runs, jumps, a duck, a teleport
            ms = 7 if i % 3 == 2 else 8
            og = z <= 36.0
            btn = (512 if i % 50 < 25 else 1024) | (2 if i % 97 == 0 else 0) | (4 if 200 < i < 260 else 0)
            pos = (x, 10 * math.sin(i / 9), z)
            recs.append(struct.pack(F, i, ms, btn if i > 20 else 0, 0, 0, 0, 0, i * 0.7, 3.0, 0, 100, *pos, 300.0, 0, vz,
                                    int(og), *pos, 300.0, 0, vz, int(og), 0.5))
            x += 300 * ms / 1000 if i > 20 else 0
            vz = 0.0 if og and i % 97 else (268.0 if i % 97 == 0 and i else vz - 800 * ms / 1000)
            z = max(36.0, z + vz * ms / 1000)
            if i == 300:
                x += 5000                                # a teleport
        data = b"".join(recs)
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "r.bin")
            helpers.spit(p, data)
            r = subprocess.run(["node", "-e", TRACK_RUN, os.path.join(ROOT, "web", "tas", "track.js"), p, "30", "2000", "120"],
                               capture_output=True, text=True, timeout=60)
            self.assertEqual(r.returncode, 0, r.stderr)
            js = json.loads(r.stdout)
            got = helpers.slurp(p + ".trk")
        frames = tas.read(data)
        t0 = sum(f.msec for f in frames[:30])
        want, _ = track.build(frames, 2000, t0, None)
        self.assertEqual(js["t0"], t0)
        self.assertEqual(len(got), len(want))
        self.assertEqual(got, want)
        self.assertEqual(js["time"], sum(f.msec for f in frames[30:121]))


NODE_RUN = r"""
const fs = require('fs'), S = require(process.argv[1]), C = require(process.argv[2]), d = process.argv[3];
(async () => {
  const p = JSON.parse(fs.readFileSync(d + '/pack.json'));
  const sim = await S.open(C, p, new Uint8Array(fs.readFileSync(d + '/pack.bin')));
  const r = sim.run(fs.readFileSync(d + '/best.hltas', 'utf8'));
  fs.writeFileSync(d + '/out.bin', r.records);
  // the optimizer's snapshot: from a line start near frame 1800, the rest of the run is the same records
  const text = fs.readFileSync(d + '/best.hltas', 'utf8'), ls = text.split(/\r?\n/);
  let fr = 0, at = -1;
  const near = Math.min(1800, Math.floor(r.records.length / 108 / 2));
  for (let i = ls.findIndex(l => l.trim() === 'frames') + 1; i < ls.length && at < 0; i++) {
    if (fr >= near && S.lineFrames(ls[i])) at = fr; else fr += S.lineFrames(ls[i]);
  }
  const k = sim.snap(text, at), f = sim.runFrom(text), w = sim.runFrom(text, at + 200);
  const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
  const snap = [k.rc, same(f.records, r.records.subarray(at * 108)), f.zone === r.zone, same(w.records, r.records.subarray(at * 108, (at + 200) * 108))];
  let ms = 0; if (r.zone !== null) for (let i = p.t0; i < r.zone; i++) ms += new DataView(r.records.buffer, r.records.byteOffset).getInt32(i * 108 + 4, true);
  console.log(JSON.stringify({rc: r.rc, zone: r.zone, ms, lines: r.lines.filter(l => /ZONE/.test(l)), snap}));
})().catch(e => { console.error(e); process.exit(1); });
"""


@unittest.skipUnless(ENVS and os.path.exists(os.path.join(ENVS or "", "surf_boreas_b3.json")) and shutil.which("node"),
                     "SC_SIM_ENVS with surf_boreas_b3.json and node")
class RealPack(unittest.TestCase):
    def test_boreas_pack_plays_the_game_log(self):
        envf = os.path.join(ENVS, "surf_boreas_b3.json")
        with tempfile.TemporaryDirectory() as out:
            tas_pack.pack(envf, out)
            r = subprocess.run(["node", "-e", NODE_RUN, os.path.join(ROOT, "web", "tas", "simhost.js"),
                                os.path.join(ROOT, "web", "tas", "hlsim_web.js"), out], capture_output=True, text=True, timeout=300)
            self.assertEqual(r.returncode, 0, r.stderr[-2000:])
            res = json.loads(r.stdout.strip().splitlines()[-1])
            self.assertEqual(res["rc"], 0)
            got = helpers.slurp(os.path.join(out, "out.bin"))
        with open(envf, encoding="utf-8") as fh:
            log = helpers.slurp(json.load(fh)["ref"])
        zone = res["zone"]
        self.assertIsNotNone(zone, res["lines"])
        self.assertEqual(res["snap"], [0, True, True, True])
        for i in range(zone + 1):
            a, b = struct.unpack_from(F, got, i * 108), struct.unpack_from(F, log, i * 108)
            self.assertEqual(a[0], b[0])
            self.assertEqual(a[18:24], b[18:24], f"frame {i}")


@unittest.skipUnless(ENVS and os.path.isdir(ENVS or "") and shutil.which("node"), "SC_SIM_ENVS and node")
class EveryMap(unittest.TestCase):
    """every map in SC_SIM_ENVS with a banked TAS: a local pack plays the TAS to the finish, its time
    the one in the script's name (they are named after their time, e.g. ...-server22207.hltas = 22.207 s;
    within 10 ms: the game logs' sub-frame ends), and the snapshot replays the rest the same"""

    def test_every_map_finishes(self):
        envs = sorted(f for f in os.listdir(ENVS) if f.endswith(".json"))
        self.assertGreater(len(envs), 0)
        bad = []
        for f in envs:
            with self.subTest(map=f):
                envf = os.path.join(ENVS, f)
                with open(envf, encoding="utf-8") as fh:
                    cfg = json.load(fh)
                with tempfile.TemporaryDirectory() as out:
                    tas_pack.pack(envf, out, start=int(cfg["sim_start"]), local=True)
                    r = subprocess.run(["node", "-e", NODE_RUN, os.path.join(ROOT, "web", "tas", "simhost.js"),
                                        os.path.join(ROOT, "web", "tas", "hlsim_web.js"), out],
                                       capture_output=True, text=True, timeout=300)
                    self.assertEqual(r.returncode, 0, r.stderr[-2000:])
                    res = json.loads(r.stdout.strip().splitlines()[-1])
                self.assertIsNotNone(res["zone"], f)
                self.assertEqual(res["snap"], [0, True, True, True], f)
                m = re.search(r"(\d{5,6})(?:\.\d)?\.hltas$", cfg["ref_script"])
                if m:
                    if abs(res["ms"] - int(m.group(1))) > 10:
                        bad.append((f, res["ms"], int(m.group(1))))
        self.assertEqual(bad, [])


if __name__ == "__main__":
    unittest.main()

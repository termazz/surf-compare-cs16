"""The playtest page (web/play/): a map read in the browser and played with the TAS sim's movement core.

- Unit (node, tests/play_check.js) on a synthetic room with real clip hulls: bsp.js gives the triangles bspmesh.py does,
  with the lightmap under them; studio.js places a model where studio.py does; the clock is 131.5 fps physics at any
  picture rate; timer, savelocs, rewind, hop, noclip, teleport.
- web/play/play_sim.* is what sim/build.sh play builds (when a build is there to compare).
- Page (Playwright): a .bsp opened by hand is drawn and played with keys and mouse, savelocs outlive a page reload, and
  a folder's new compile is noticed. The pointer lock is stood in for: headless Chromium's own floods the page."""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.request

import helpers
from helpers import Face, box_brush, make_bsp, quad
import bspmesh
import studio
from test_page import free_port
from test_tas_page import have_playwright

NODE = shutil.which("node")
PLAY = os.path.join(helpers.ROOT, "web", "play")
TRI = [(0.0, 0.0, 0.0), (100.0, 0.0, 0.0), (0.0, 100.0, 0.0)]
ENTS = """{ "classname" "worldspawn" "skyname" "none" }
{ "classname" "info_player_start" "origin" "-200 0 40" "angles" "0 0 0" }
{ "classname" "trigger_multiple" "targetname" "zone_start" "model" "*1" }
{ "classname" "trigger_multiple" "targetname" "zone_end" "model" "*2" }
{ "classname" "trigger_teleport" "target" "back" "model" "*3" }
{ "classname" "info_teleport_destination" "targetname" "back" "origin" "0 300 40" "angles" "0 90 0" }
{ "classname" "func_wall" "model" "*4" "rendermode" "2" "renderamt" "128" }
{ "classname" "env_sprite" "model" "models/t/ramp.mdl" "origin" "300 -200 64" "angles" "10 90 0" }"""


def light(i, j):
    return (min(255, 40 + 3 * i), 90, min(255, 60 + 5 * j))


def room():
    """a floor (z 0) with walls round it, a 60 degree ramp along x beside it, zones at x -300..64 and 1000..1100"""
    s, c = 3 ** 0.5 / 2, 0.5
    ramp = [((0, -s, c), -s * 1400 + c * 400), ((0, 0, -1), -400), ((0, 1, 0), 1900), ((1, 0, 0), 2000), ((-1, 0, 0), 500)]
    box = lambda b: (b[0], b[1], b[3], b[4])
    zones = {1: (-300, -400, 0, 64, 400, 200), 2: (1000, -400, 0, 1100, 400, 200), 3: (-1000, -400, 0, -800, 400, 200),
             4: (-400, 380, 0, 900, 400, 64)}
    faces = [Face(quad(0, -400, 1900, 400, 0), (0, 0, 1), tex="floor", light=light),
             Face(quad(-1000, -400, 0, 400, 0), (0, 0, 1), tex="floor2", leaf=2),
             Face(quad(-1000, -400, 1900, 400, 2000), (0, 0, 1), side=1, tex="sky"),
             Face([(-500, 1400, 400), (2000, 1400, 400), (2000, 1900, 400 + 500 * s / c), (-500, 1900, 400 + 500 * s / c)],
                  (0, -s, c), tex="ramp")]
    faces += [Face(quad(*box(b), b[5]), (0, 0, 1), tex="aaatrigger" if m < 4 else "glass", model=m) for m, b in zones.items()]
    faces += [Face(quad(*box(b), b[2]), (0, 0, 1), side=1, tex="aaatrigger" if m < 4 else "glass", model=m) for m, b in zones.items()]
    faces.sort(key=lambda f: f.model)
    brushes = {m: [box_brush(*b)] for m, b in zones.items()}
    brushes[0] = [box_brush(-1100, -500, -64, 2000, 500, 0), box_brush(1900, -500, 0, 2000, 500, 500), ramp]
    return make_bsp(faces, ENTS, brushes=brushes, pixels={"floor": (200, 120, 40)})


def lip():
    """a long 60 degree ramp in two pieces, the second sticking out of the first by 3; past it (x 3000) a wall across"""
    s, c = 3 ** 0.5 / 2, 0.5
    piece = lambda x0, x1, out: [((0, -s, c), -s * 1400 + c * 400 + out), ((0, 0, -1), 4000), ((0, 1, 0), 6000), ((1, 0, 0), x1), ((-1, 0, 0), -x0)]
    return make_bsp([Face(quad(0, 0, 100, 100, 0), (0, 0, 1))], ENTS.split("\n")[0] + "\n" + ENTS.split("\n")[1],
                    brushes={0: [piece(-6000, 1000, 0), piece(1000, 3000, 3), box_brush(3000, -6000, -4000, 3100, 6000, 6000)]})


def tris(flat):
    """triangles as a sorted list: each from its smallest corner on, so only the order round it counts"""
    out = []
    for i in range(0, len(flat), 9):
        t = [tuple(round(x, 1) + 0.0 for x in flat[i + 3 * k:i + 3 * k + 3]) for k in range(3)]
        k = t.index(min(t))
        out.append(tuple(t[k:] + t[:k]))
    return sorted(out)


@unittest.skipUnless(NODE, "needs node")
class Code(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp()
        cls.addClassCleanup(shutil.rmtree, cls.tmp)
        cls.bsp, cls.mdl = os.path.join(cls.tmp, "room.bsp"), helpers.make_mdl(TRI, [[0, 1, 2]], bone_pos=(5.0, 0.0, 9.0))
        helpers.spit(cls.bsp, room())
        helpers.spit(os.path.join(cls.tmp, "model.mdl"), cls.mdl)
        helpers.spit(os.path.join(cls.tmp, "lip.bsp"), lip())
        helpers.spit(os.path.join(cls.tmp, "tele.bsp"), make_bsp([Face(quad(450, -100, 700, 100, 0), (0, 0, 1))],
                     brushes={0: [box_brush(450, -100, 0, 700, 100, 50)]}))
        helpers.spit(os.path.join(cls.tmp, "tele_map.bsp"), make_bsp([Face(quad(0, 0, 9, 9, 0), (0, 0, 1))], ENTS +
                     '{ "classname" "trigger_teleport" "target" "back" "model" "models/t/fall.bsp" "origin" "0 0 0" }'))
        r = subprocess.run([NODE, os.path.join(helpers.ROOT, "tests", "play_check.js"), cls.tmp], capture_output=True,
                           text=True, timeout=120)
        if r.returncode:
            raise AssertionError(r.stderr[-3000:])
        cls.r = json.loads(r.stdout)

    def test_same_triangles_as_the_pipeline(self):
        got = tris([x for b in self.r["batches"] if b["kind"] == "solid" for x in b["pos"]])
        want = tris([x for t, _ in bspmesh._bsp_tris(self.bsp) for x in t])
        self.assertEqual(len(got), 10)
        self.assertEqual(got, want)
        self.assertEqual({b["kind"] for b in self.r["batches"]}, {"solid", "sky", "trigger"})

    def test_light_and_textures(self):
        lut, lit = self.r["lut"], {x[0]: x[1:] for x in self.r["lit"]}
        self.assertEqual(lit["floor"], [lut[v] for v in light(0, 0)])       # the first corner's own luxel
        self.assertEqual(lit["floor2"], [255, 255, 255])                    # no light data: as it is
        self.assertEqual(sorted(lut), lut)
        floor = next(b for b in self.r["batches"] if b["tex"] == "floor")
        W, H = self.r["light"]["w"], self.r["light"]["h"]
        du = (max(floor["luv"][::2]) - min(floor["luv"][::2])) * W
        dv = (max(floor["luv"][1::2]) - min(floor["luv"][1::2])) * H
        self.assertAlmostEqual(du, 1900 / 16, places=2)                     # a luxel each 16 u
        self.assertAlmostEqual(dv, 800 / 16, places=2)
        self.assertAlmostEqual(max(floor["uv"][::2]) - min(floor["uv"][::2]), 1900 / 16, places=3)   # a 16 px texture
        tex = dict(self.r["textures"])
        self.assertIsNone(tex["ramp"])                                      # only named: a .wad's
        self.assertEqual(tex["floor"][3], 255)
        self.assertTrue(tex["floor"][0] > tex["floor"][1] > tex["floor"][2] > 0)

    def test_entities(self):
        i = self.r["info"]
        self.assertEqual((i["spawn"]["pos"], i["spawn"]["yaw"], i["spawn"]["found"]), ([-200, 0, 41], 0, True))
        # (a model's bounds are its faces': bottom and top)
        self.assertEqual(i["zones"], {"start": [-300, -400, 0, 64, 400, 200], "end": [1000, -400, 0, 1100, 400, 200]})
        self.assertEqual(i["zones"], {k: v for k, v in bspmesh.zones(self.bsp).items() if k in ("start", "end")})

    def test_model_is_placed_like_the_pipeline(self):
        want = [x for t in studio.world_tris(ENTS, lambda p: self.mdl, log=lambda s: None) for x in t]
        self.assertEqual(tris(self.r["model"])[0][0], tris(want)[0][0])
        self.assertEqual(sorted(tris(self.r["model"])[0]), sorted(tris(want)[0]))    # (turned to face the front here)

    def test_broken_files_are_refused(self):
        self.assertTrue(all(self.r["refused"]), self.r["refused"])
        self.assertTrue(self.r["badModel"])
        self.assertTrue(self.r["coreRefuses"])

    def test_physics_is_131_5_fps(self):
        c = self.r["clock"]
        self.assertEqual((c["ticks"], c["kinds"]), (1314, [7, 8]))
        self.assertAlmostEqual(c["sum"], 1314 * 7.605, delta=1)

    def test_picture_rate_changes_nothing(self):
        self.assertEqual(len(self.r["rates"]), 5)
        for x in self.r["rates"]:
            self.assertEqual(x, self.r["rates"][0])
        self.assertTrue(self.r["viewKeeps"])

    def test_timer(self):
        said = self.r["finish"]["said"]
        self.assertEqual([s[0] for s in said], ["finish"])
        # 936 - 16 u of ground between the zones' reach, at 250 u/s
        self.assertAlmostEqual(said[0][1]["ms"], 1000 * (1000 - 16 - (64 + 16)) / 250, delta=20)
        self.assertFalse(said[0][1]["practice"])
        self.assertAlmostEqual(self.r["finish"]["z"], 36, delta=0.1)
        p = self.r["practice"]
        self.assertEqual([s[0] for s in p], ["save", "load", "finish"])
        self.assertTrue(p[-1][1]["practice"])
        self.assertAlmostEqual(p[-1][1]["ms"], said[0][1]["ms"], delta=9)    # the clock went back with the position

    def test_best_run_and_its_ghost(self):
        g = self.r["ghost"]
        self.assertEqual(g["best"], self.r["finish"]["said"][0][1]["ms"])
        self.assertTrue(self.r["finish"]["said"][0][1]["better"])
        self.assertIsNone(g["practiceBest"])
        self.assertFalse(self.r["practice"][-1][1]["better"])
        self.assertGreater(g["seen"], 500)
        self.assertLess(g["worst"], 6)                       # the same run again: on the player, to the 4th tick at the very end
        self.assertLess(g["diff"], 30)
        self.assertTrue(g["same"])                           # an equal time is not better
        self.assertLess(g["bytes"], 3000)
        before, after, done, kept = self.r["late"]
        self.assertAlmostEqual(before, 0, delta=10)
        self.assertAlmostEqual(after, 1000, delta=150)       # (it slides on a little, and gets going again)
        self.assertEqual((done, kept), (True, True))
        self.assertEqual(self.r["recorded"], [True, 0])

    def test_trace_and_own_teleport(self):
        ramp, floor, nothing, z = self.r["trace"]
        self.assertEqual((ramp, floor, nothing), (60, 0, None))
        self.assertAlmostEqual(z, 36, delta=0.1)
        self.assertEqual(self.r["teles"], [{"model": "models/t/fall.bsp", "dest": [0, 300, 40], "yaw": 90}])
        self.assertEqual(self.r["inTele"], [True, False])
        a, peek, step, pos, yaw = self.r["ownTele"]
        self.assertEqual((a, peek, step, pos, yaw), (0, 1, 1, [0, 300, 77], 90))

    def test_solid_faces(self):
        s = self.r["solid"]
        self.assertGreaterEqual(s["n"], 20)
        self.assertGreaterEqual(s["ok"], s["n"] * 0.8)       # (the wall entity stands in front of some of the floor)
        self.assertIn("0 0 1 0", s["planes"])                # the floor's top
        self.assertIn("0 -0.87 0.5 -1012", s["planes"])      # the ramp's face: -sin 60 * 1400 + cos 60 * 400
        self.assertIn("-1 0 0 -1900", s["planes"])           # the end wall
        self.assertGreaterEqual(s["wall"], 10)
        self.assertEqual(s["list"], [{"model": 4, "origin": [0, 0, 0]}])

    def test_saveloc_continues_exactly(self):
        a, b, c = self.r["saveloc"]
        self.assertEqual(a, b)
        self.assertEqual(a, c)

    def test_rewind(self):
        self.assertEqual(self.r["rewind"], [True, True])

    def test_hold_to_hop(self):
        n, ground = self.r["hops"]["hold"]
        self.assertGreaterEqual(n, 4)
        self.assertLessEqual(ground, n)                      # one tick on the ground a hop
        self.assertEqual(self.r["hops"]["press"][0], 1)

    def test_surfs_the_ramp(self):
        s = self.r["surf"]
        self.assertEqual(s["ground"], 0)
        self.assertGreater(s["touched"], 20)
        self.assertLess(s["vel"][1], -50)                    # down the slope, away from it
        self.assertLess(s["vel"][2], -50)

    def test_noclip_teleport_and_time(self):
        self.assertEqual(self.r["noclip"], [True, ["noclip", "solid"], True])
        said, pos, yaw = self.r["tele"]
        self.assertEqual((said, pos[:2], yaw), (["tele"], [0, 300], 90))
        self.assertAlmostEqual(self.r["slow"], 131.5 / 4, delta=1)
        self.assertEqual(self.r["hang"], 32)                 # 250 ms

    def test_rampbugs_are_caught(self):
        r = self.r["bugs"]
        kind, start, end, height, normal = r["edge"]         # the 3 u lip between two pieces of a ramp
        self.assertEqual((kind, height, normal), ("edge", 4, [-1, 0, 0]))
        self.assertGreater(start - end, 500)
        self.assertEqual(r["wall"], [])                      # running into a wall is none
        self.assertEqual((r["stop"]["kind"], r["stop"]["to"]), ("stop", 0))     # the game's own, on a flat ramp
        self.assertEqual(r["places"], [[2, "edge"], [1, "stop"]])

    def test_a_clip_plays_back_exactly(self):
        c = self.r["clip"]
        self.assertTrue(c["same"], c)
        self.assertEqual(c["n"], c["lead"] + 131)            # up to it, and 1 s on
        self.assertTrue(c["stands"] and c["back"] and c["short"])


class Built(unittest.TestCase):
    def test_committed_module_is_the_build(self):
        b = os.path.join(helpers.ROOT, "sim", "build", "play")
        if not os.path.exists(os.path.join(b, "play_sim.wasm")):
            self.skipTest("no sim/build/play (sim/build.sh play)")
        for n in ("play_sim.js", "play_sim.wasm"):
            self.assertEqual(helpers.slurp(os.path.join(b, n)), helpers.slurp(os.path.join(PLAY, n)), n)


DRIVER = r"""
const { chromium } = require('playwright'), fs = require('fs');
const [url, bsp, lip] = process.argv.slice(1);
(async () => {
  const out = { errors: [] };
  const b = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader'] });
  try {
    const p = await b.newPage({ viewport: { width: 640, height: 360 } });
    p.on('pageerror', e => out.errors.push(e.message));
    p.on('dialog', d => d.accept());
    await p.addInitScript(() => {
      let el = null;
      const ch = () => document.dispatchEvent(new Event('pointerlockchange'));
      Object.defineProperty(document, 'pointerLockElement', { get: () => el });
      Element.prototype.requestPointerLock = async function () { el = this; ch(); };
      document.exitPointerLock = () => { el = null; ch(); };
    });
    const opened = () => p.waitForFunction(() => document.title.startsWith('room') && !document.getElementById('play').classList.contains('hidden'));
    const st = () => p.evaluate(() => { const g = __play.game; return { playing: __play.playing, pos: __play.sim.pos, yaw: g.yaw, pitch: g.pitch, locs: g.locs.length, ticks: g.ticks }; });
    const until = f => p.waitForFunction(f, null, { timeout: 20000 });
    await p.goto(url);
    await p.setInputFiles('#file', bsp);
    await opened();
    // the picture: the lit floor below, the sky above
    out.colors = await p.evaluate(() => {
      const w = __play.world, c = document.createElement('canvas'); c.width = 640; c.height = 360;
      const at = (pitch) => { w.draw({ pos: [500, 0, 100], yaw: 0, pitch }); const x = c.getContext('2d'); x.drawImage(w.r.domElement, 0, 0, 640, 360); return [...x.getImageData(320, 180, 1, 1).data]; };
      return { floor: at(60), sky: at(-60) };
    });
    await p.evaluate(() => { __play.world.draw = () => {}; });       // software drawing is too slow to play on
    await p.click('#play');
    await until(() => __play.playing && __play.game.ticks > 5);
    out.start = await st();
    await p.evaluate(() => { const c = [...Array(10)].map(() => new PointerEvent('pointermove', { movementX: 10, movementY: 3 }));
      dispatchEvent(new PointerEvent('pointermove', { movementX: 100, movementY: 30, coalescedEvents: c })); });
    await until(() => __play.game.yaw !== 0);
    await p.waitForTimeout(60);
    out.turned = await st();
    await p.keyboard.down('KeyW');
    await until(() => __play.game.speed > 240);
    await p.keyboard.press('KeyF');
    await until(() => __play.game.locs.length === 1);
    await until(() => __play.sim.pos[0] > 300);
    await p.keyboard.up('KeyW');
    await p.keyboard.press('KeyE');
    await until(() => __play.sim.pos[0] < 300);
    out.loaded = await st();
    // the spot marked, the surface looked at, the mouse a little faster
    await p.evaluate(() => { __play.game.pitch = 30; });
    await p.keyboard.press('KeyI'); await p.keyboard.press('KeyM');
    await until(() => /slope/.test(document.getElementById('look').textContent));
    await p.waitForTimeout(150);
    out.look = await p.textContent('#look');
    await p.keyboard.press('KeyN'); await p.keyboard.press('BracketRight');
    await p.keyboard.press('KeyC');
    out.walls = await p.evaluate(() => __play.world.walls && __play.world.walls.children.length);
    out.sens = await p.evaluate(() => __play.game.set.sens);
    await p.keyboard.press('Escape');
    await until(() => !__play.playing);
    out.menu = await p.isVisible('#menu');
    await p.fill('.note input', 'gap here');
    await p.evaluate(() => { navigator.clipboard.writeText = async t => { window.copied = t; }; });
    await p.click('#notecopy');
    out.copied = await p.evaluate(() => window.copied);
    const [dl] = await Promise.all([p.waitForEvent('download'), p.click('#notesave')]);
    out.saved = JSON.parse(fs.readFileSync(await dl.path(), 'utf8'));
    await p.click('[data-bind=save]');
    await p.waitForTimeout(50);
    await p.keyboard.press('KeyT');
    // the page again: keys and savelocs are still there
    await p.reload();
    out.bind = await p.textContent('[data-bind=save]');
    await p.setInputFiles('#file', bsp);
    await opened();
    out.again = await st();
    out.notes = await p.$$eval('.note input', l => l.map(x => x.value));
    // a folder (the browser's private one stands in for the picked one): a new compile shows
    const put = s => p.evaluate(async s => { const d = await navigator.storage.getDirectory(), h = await d.getFileHandle('room.bsp', { create: true }), w = await h.createWritable();
      await w.write(Uint8Array.from(atob(s), c => c.charCodeAt(0))); await w.close(); }, s);
    const b64 = fs.readFileSync(bsp).toString('base64');
    await put(b64);
    await p.evaluate(async () => { const d = await navigator.storage.getDirectory(); window.showDirectoryPicker = async () => d; document.title = ''; });
    await p.click('#folder');
    await opened();
    out.reload0 = await p.textContent('#reload');
    await put(b64);
    await until(() => document.getElementById('reload').textContent === 'Load the new build');
    await p.click('#reload');
    await until(() => document.getElementById('reload').textContent === 'Reload the map');
    out.kept = await st();
    // a rampbug: caught while playing, in the menu, watched, saved as a file, still there after a page reload
    await p.setInputFiles('#file', lip);
    await p.waitForFunction(() => document.title.startsWith('lip') && !document.getElementById('play').classList.contains('hidden'), null, { timeout: 30000 });
    await p.click('#play');
    await until(() => __play.playing);
    await p.evaluate(() => { const s = Math.sqrt(3) / 2, d = 0.5 + 16 * s + 18, g = __play.game; __play.sim.place([700, 1400 + 750 - s * d, 400 + 1500 * s + d / 2], [1500, 0, 0]); g.hist.length = 0; });
    await p.keyboard.down('KeyA');
    await until(() => /Rampbug: \d+ to \d+/.test(document.getElementById('toast').textContent));
    await p.keyboard.up('KeyA');
    await until(() => !__play.game.after);
    await p.keyboard.press('Escape');
    await until(() => !__play.playing);
    out.bugs = await p.textContent('#buglist');
    await p.evaluate(() => { navigator.clipboard.writeText = async t => { window.copied = t; }; });
    await p.click('#bugcopy');
    out.bugcopy = await p.evaluate(() => window.copied || '');
    const [bl] = await Promise.all([p.waitForEvent('download'), p.click('#bugsave')]);
    out.bugfile = JSON.parse(fs.readFileSync(await bl.path(), 'utf8'));
    await p.click('#buglist button');
    await until(() => __play.playing && __play.game.show && __play.game.show.i === __play.game.show.ticks.length);
    out.watched = await p.evaluate(() => __play.sim.vel[0]);
    await p.keyboard.press('Space');
    await until(() => !__play.game.show);
    await p.reload();
    await p.setInputFiles('#file', lip);
    await p.waitForFunction(() => document.title.startsWith('lip') && !document.getElementById('play').classList.contains('hidden'), null, { timeout: 30000 });
    out.bugskept = await p.$$eval('#buglist .note', l => l.length);
  } catch (e) { out.failed = e.message; }
  await b.close();
  process.stdout.write(JSON.stringify(out));
})();
"""


@unittest.skipUnless(have_playwright(), "needs node and Playwright")
class Page(unittest.TestCase):
    def test_play_in_the_page(self):
        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp)
        bsp, port = os.path.join(tmp, "room.bsp"), free_port()
        helpers.spit(bsp, room())
        helpers.spit(os.path.join(tmp, "lip.bsp"), lip())
        srv = subprocess.Popen([sys.executable, "-I", os.path.join(helpers.ROOT, "serve.py"), "--port", str(port), "--data", tmp],
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.addCleanup(srv.wait)
        self.addCleanup(srv.terminate)
        url = f"http://127.0.0.1:{port}/play/"
        for _ in range(50):
            try:
                urllib.request.urlopen(url, timeout=2).close()
                break
            except OSError:
                time.sleep(0.1)
        r = subprocess.run([NODE, "-e", DRIVER, url, bsp, os.path.join(tmp, "lip.bsp")], capture_output=True, text=True, timeout=180)
        self.assertEqual(r.returncode, 0, r.stderr[-2000:])
        o = json.loads(r.stdout)
        self.assertNotIn("failed", o, o)
        self.assertEqual(o["errors"], [])
        red, green, blue = o["colors"]["floor"][:3]
        self.assertGreater(red, green)                       # the floor's own colour in its light
        self.assertGreater(green, blue)
        self.assertGreater(o["colors"]["sky"][2], o["colors"]["sky"][0])
        self.assertTrue(o["start"]["playing"])
        self.assertAlmostEqual(o["turned"]["yaw"], -100 * 2 * 0.022, places=3)
        self.assertAlmostEqual(o["turned"]["pitch"], 30 * 2 * 0.022, places=3)
        self.assertEqual((o["loaded"]["locs"], o["menu"], o["bind"], o["again"]["locs"], o["kept"]["locs"]), (1, True, "T", 1, 1))
        self.assertEqual(o["reload0"], "Reload the map")
        self.assertRegex(o["look"], r"slope \d")
        self.assertIn("from there", o["look"])
        self.assertEqual(o["walls"], 2)                      # the map and its func_wall
        self.assertEqual(o["sens"], 2.1)
        self.assertIn("1. gap here\n   eye ", o["copied"])
        self.assertEqual((o["saved"]["map"], o["saved"]["notes"][0]["text"], o["notes"]), ("room", "gap here", ["gap here"]))
        self.assertEqual(o["saved"]["views"][0][0], "spot_1")
        self.assertNotIn("snap", o["saved"]["notes"][0])
        self.assertRegex(o["bugs"], r"^1Edge, sticks out about 4 u: \d+ to \d+ u/sWatchTry itRemove$")
        self.assertIn("hit a surface with normal -1 0 0", o["bugcopy"])
        self.assertEqual((o["bugfile"]["map"], o["bugfile"]["rampbugs"][0]["kind"], o["bugfile"]["views"][0][0]), ("lip", "edge", "rampbug_1"))
        self.assertGreater(o["bugfile"]["rampbugs"][0]["clip"]["n"], 100)
        self.assertLess(o["watched"], 1000)                  # it ended behind the lip, slowed down
        self.assertEqual(o["bugskept"], 1)


if __name__ == "__main__":
    unittest.main()

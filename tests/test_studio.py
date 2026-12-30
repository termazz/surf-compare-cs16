import os
import struct
import tempfile
import unittest
import urllib.error
from unittest import mock

import helpers
import bspmesh
import sg
import studio

TRI = [(0.0, 0.0, 0.0), (100.0, 0.0, 0.0), (0.0, 100.0, 0.0)]


def close(a, b, eps=1e-3):
    return all(abs(x - y) < eps for x, y in zip(a, b))


class Load(unittest.TestCase):
    def test_strip_on_a_moved_bone(self):
        tris = studio.load(helpers.make_mdl(TRI, [[0, 1, 2]], bone_pos=(10.0, 20.0, 30.0)))
        self.assertEqual(len(tris), 1)
        for got, want in zip(tris[0], [(10, 20, 30), (110, 20, 30), (10, 120, 30)]):
            self.assertTrue(close(got, want), (got, want))

    def test_strips_alternate_and_fans_share_the_first(self):
        quad = TRI + [(100.0, 100.0, 0.0)]
        self.assertEqual(len(studio.load(helpers.make_mdl(quad, [[0, 1, 2, 3]]))), 2)
        fan = studio.load(helpers.make_mdl(quad, [("fan", [0, 1, 3, 2])]))
        self.assertEqual(len(fan), 2)
        self.assertTrue(all(close(t[0], (0, 0, 0)) for t in fan))

    def test_hostile_files_are_refused_not_looped_on(self):
        good = helpers.make_mdl(TRI, [[0, 1, 2]])
        for bad in (good[:300],                                    # cut off
                    helpers.make_mdl(TRI, [[0, 1, 7]]),             # a triangle on a missing vertex
                    helpers.make_mdl(TRI, [[0, 1, 2]], parent=0),   # bone 0 its own parent
                    b"IDSP" + good[4:],                             # not a studio model
                    good[:-2]):                                     # strip list without its end marker
            with self.assertRaises(ValueError):
                studio.load(bad)
        many = bytearray(good)
        struct.pack_into("<i", many, 140, 100000)                  # an absurd bone count
        with self.assertRaises(ValueError):
            studio.load(bytes(many))


class Placement(unittest.TestCase):
    ENTS = '''{ "classname" "env_sprite" "model" "models/m/ramp.mdl" "origin" "1000 0 64" "angles" "0 90 0" }
{ "classname" "env_sprite" "model" "models/m/bor_snow.mdl" "origin" "0 0 0" }
{ "classname" "env_sprite" "model" "models/m/glowy.mdl" "rendermode" "5" }
{ "classname" "env_sprite" "model" "sprites/x.spr" }
{ "classname" "env_sprite" "model" "models/../../etc/x.mdl" }
{ "classname" "env_sprite" "model" "models/m/ramp.mdl" "origin" "nan 0 0" }'''

    def test_only_solid_models_on_safe_paths(self):
        self.assertEqual([p[0] for p in studio.placed(self.ENTS)], ["models/m/ramp.mdl"])

    def test_world_transform_and_missing_models(self):
        mdl = helpers.make_mdl(TRI, [[0, 1, 2]])
        got = studio.world_tris(self.ENTS, lambda p: mdl, log=lambda s: None)
        self.assertEqual(len(got), 1)
        t = got[0]                                                  # yaw 90: +x becomes +y, then the origin
        self.assertTrue(close(t[0:3], (1000, 0, 64)) and close(t[3:6], (1000, 100, 64)) and close(t[6:9], (900, 0, 64)), t)
        logged = []
        self.assertEqual(studio.world_tris(self.ENTS, lambda p: None, log=logged.append), [])
        self.assertIn("not found", logged[0])
        self.assertEqual(studio.world_tris(self.ENTS, lambda p: b"junk", log=logged.append), [])
        self.assertIn("skipped", logged[1])


class Mesh(unittest.TestCase):
    def test_model_triangles_join_the_mesh_facing_the_route(self):
        tmp = tempfile.mkdtemp()
        bsp = os.path.join(tmp, "m.bsp")
        helpers.spit(bsp, helpers.make_bsp([helpers.Face(helpers.quad(0, 0, 64, 64, 0), (0, 0, 1))]))
        ramp = (0.0, 0.0, 100.0, 0.0, 500.0, 100.0, 500.0, 0.0, 100.0)    # seen from below or above: one copy kept
        n = bspmesh.build(bsp, os.path.join(tmp, "mesh.bin"), os.path.join(tmp, "e.bin"), [(100.0, 100.0, 300.0)], [ramp])
        self.assertEqual(n, 2 + 1)                        # the world quad (2 triangles) + the ramp's side facing up
        d = helpers.slurp(os.path.join(tmp, "mesh.bin"))
        last = struct.unpack_from("<9f", d, 4 + 36 * 2)
        a, b, c = last[0:3], last[3:6], last[6:9]
        nz = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
        self.assertGreater(nz, 0)                          # wound to face the point above


class Fetch(unittest.TestCase):
    def setUp(self):
        self.cache = tempfile.mkdtemp()
        sg._last[0] = sg._last_dl[0] = 0.0
        sg.GAP_FILE[0] = None

    def tearDown(self):
        sg.GAP_FILE[0] = None

    def test_zip_first_then_the_download_host(self):
        os.makedirs(os.path.join(self.cache, "surf_m"))
        helpers.spit(os.path.join(self.cache, "surf_m", "map.zip"),
                     helpers.make_zip({"maps/surf_m.bsp": b"x", "models/m/ramp.mdl": b"from zip"}))
        with mock.patch("urllib.request.urlopen", side_effect=AssertionError("no request for a zipped model")):
            self.assertEqual(sg.model("surf_m", "models/m/RAMP.mdl", self.cache), b"from zip")
        seen = []

        def fake(req, timeout=0):
            seen.append(req.full_url)
            from test_sg import FakeResp
            return FakeResp(b"from fastdl")
        with mock.patch("urllib.request.urlopen", side_effect=fake), mock.patch("time.sleep"):
            self.assertEqual(sg.model("surf_m", "models/m/rock.mdl", self.cache), b"from fastdl")
            self.assertEqual(sg.model("surf_m", "models/m/rock.mdl", self.cache), b"from fastdl")    # cached
        self.assertEqual(seen, ["http://dl.surfcs.net/models/m/rock.mdl"])

    def test_model_downloads_keep_their_own_gap(self):
        # FastDL requests every second must not keep Surf Gateway's 10 s gap from ever running out (a viewer
        # build would wait behind a model download run)
        sg._use_cache(self.cache)
        helpers.spit(sg._stamp("sg"), b"1000.0")
        helpers.spit(sg._stamp("dl"), b"1009.5")
        self.assertEqual(sg._last_request("sg"), 1000.0)
        self.assertEqual(sg._last_request("dl"), 1009.5)
        from test_sg import FakeResp
        with mock.patch("urllib.request.urlopen", return_value=FakeResp(b"x")), \
                mock.patch("time.time", return_value=1010.0), mock.patch("time.sleep") as sl:
            sg.fetch("https://speedrun.eu/x", os.path.join(self.cache, "a"))
        self.assertEqual(sl.call_count, 0)                   # 10 s since Surf Gateway's last: no wait
        self.assertEqual(float(helpers.slurp(sg._stamp("dl"))), 1009.5)    # and FastDL's stamp untouched

    def test_missing_model_is_remembered_and_paths_are_checked(self):
        err = urllib.error.HTTPError("u", 404, "nf", {}, None)
        with mock.patch("urllib.request.urlopen", side_effect=err) as op, mock.patch("time.sleep"):
            self.assertIsNone(sg.model("surf_m", "models/m/gone.mdl", self.cache))
            self.assertIsNone(sg.model("surf_m", "models/m/gone.mdl", self.cache))
        self.assertEqual(op.call_count, 1)
        for bad in ("models/../x.mdl", "maps/surf_m.bsp", "models/m/x.mdl?a=1", "/models/x.mdl"):
            with self.assertRaises(ValueError):
                sg.model("surf_m", bad, self.cache)


if __name__ == "__main__":
    unittest.main()

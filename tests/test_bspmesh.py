import os
import struct
import tempfile
import unittest

import helpers
from helpers import Face, make_bsp, quad
import bspmesh


def normal(t):
    ux, uy, uz = t[3] - t[0], t[4] - t[1], t[5] - t[2]
    vx, vy, vz = t[6] - t[0], t[7] - t[1], t[8] - t[2]
    c = (uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx)
    ln = sum(x * x for x in c) ** 0.5
    return tuple(x / ln for x in c)


def read_mesh(p):
    d = helpers.slurp(p)
    n = struct.unpack_from("<i", d)[0]
    tris = [struct.unpack_from("<9f", d, 4 + 36 * i) for i in range(n)]
    return tris, list(d[4 + 36 * n:4 + 36 * n + n])


def tris_of(bsp_bytes, points=None):
    tmp = tempfile.mkdtemp()
    p = os.path.join(tmp, "m.bsp")
    helpers.spit(p, bsp_bytes)
    return bspmesh._bsp_tris(p, points)


class Winding(unittest.TestCase):
    def test_counter_clockwise_from_the_front(self):
        # a floor (front up) given clockwise, and a ceiling (front down) given counter-clockwise from above
        floor = Face(list(reversed(quad(0, 0, 100, 100, 0))), (0, 0, 1))
        ceil = Face(quad(0, 0, 100, 100, 200), (0, 0, -1))
        out = tris_of(make_bsp([floor, ceil]))
        self.assertEqual(len(out), 4)                           # two quads, fan-triangulated
        nz = sorted(round(normal(t)[2], 3) for t, _ in out)
        self.assertEqual(nz, [-1.0, -1.0, 1.0, 1.0])
        for t, _ in out:
            z = t[2]
            self.assertEqual(round(normal(t)[2]), 1 if z == 0 else -1)

    def test_side_flag_flips_the_plane(self):
        f = Face(quad(0, 0, 100, 100, 0), (0, 0, 1), side=1)     # plane stored downwards, side 1 = front up
        out = tris_of(make_bsp([f]))
        self.assertTrue(all(round(normal(t)[2]) == 1 for t, _ in out))

    def test_polygon_fan(self):
        hexa = [(100, 0, 0), (50, 87, 0), (-50, 87, 0), (-100, 0, 0), (-50, -87, 0), (50, -87, 0)]
        out = tris_of(make_bsp([Face(hexa, (0, 0, 1))]))
        self.assertEqual(len(out), 4)


class Kinds(unittest.TestCase):
    def test_textures_and_entities(self):
        faces = [Face(quad(0, 0, 10, 10, 0), (0, 0, 1), tex="floor"),
                 Face(quad(0, 0, 10, 10, 1), (0, 0, 1), tex="sky"),
                 Face(quad(0, 0, 10, 10, 2), (0, 0, 1), tex="CLIP"),
                 Face(quad(0, 0, 10, 10, 3), (0, 0, 1), tex="AAATRIGGER"),
                 Face(quad(0, 0, 10, 10, 4), (0, 0, 1), tex="!water"),
                 Face(quad(20, 0, 30, 10, 0), (0, 0, 1), tex="glass", model=1),
                 Face(quad(40, 0, 50, 10, 0), (0, 0, 1), tex="aaatrigger", model=2),
                 Face(quad(60, 0, 70, 10, 0), (0, 0, 1), tex="wall", model=3)]
        ents = ('{ "classname" "worldspawn" }\n'
                '{ "classname" "func_wall" "model" "*1" "rendermode" "5" }\n'
                '{ "classname" "trigger_push" "model" "*2" }\n'
                '{ "classname" "func_wall" "model" "*3" }\n')
        out = tris_of(make_bsp(faces, ents))
        by_z = {}
        for t, k in out:
            by_z.setdefault((round(t[0]), round(t[2])), set()).add(k)
        kinds = sorted(k for t, k in out)
        self.assertNotIn(1.0, [t[2] for t, _ in out])                 # sky skipped
        self.assertNotIn(2.0, [t[2] for t, _ in out])                 # clip skipped
        self.assertNotIn(3.0, [t[2] for t, _ in out])                 # world trigger texture skipped
        k_at = lambda x, z: {k for t, k in out if min(t[0::3]) == x and t[2] == z}
        self.assertEqual(k_at(0, 0), {1})                             # solid world
        self.assertEqual(k_at(0, 4), {2})                             # water
        self.assertEqual(k_at(20, 0), {3})                            # additive func_wall: see-through
        self.assertEqual(k_at(40, 0), {4})                            # trigger_push volume, even with trigger texture
        self.assertEqual(k_at(60, 0), {1})                            # normal func_wall: solid
        self.assertTrue(kinds)


class Visibility(unittest.TestCase):
    def setUp(self):
        self.faces = [Face(quad(10, 0, 50, 40, 0), (0, 0, 1), leaf=1),       # x >= 0 side
                      Face(quad(-50, 0, -10, 40, 0), (0, 0, 1), leaf=2)]     # x < 0 side

    def test_pvs_keeps_only_faces_seen_from_the_route(self):
        bsp = make_bsp(self.faces, vis={1: {1}, 2: {2}})
        out = tris_of(bsp, points=[(20.0, 20.0, 50.0)])
        self.assertTrue(out)
        self.assertTrue(all(min(t[0::3]) >= 10 for t, _ in out))

    def test_pvs_both_when_visible(self):
        bsp = make_bsp(self.faces, vis={1: {1, 2}, 2: {1, 2}})
        self.assertEqual(len(tris_of(bsp, points=[(20.0, 20.0, 50.0)])), 4)

    def test_no_vis_or_no_points_keeps_all(self):
        self.assertEqual(len(tris_of(make_bsp(self.faces), points=[(20.0, 20.0, 50.0)])), 4)
        self.assertEqual(len(tris_of(make_bsp(self.faces, vis={1: {1}, 2: {2}}))), 4)

    def test_hostile_tree_or_leaf_count_does_not_hang(self):
        # a node that points back to itself, a visleafs count near 2^31
        bsp = bytearray(make_bsp(self.faces, vis={1: {1}, 2: {2}}))
        lumps = [struct.unpack_from("<ii", bsp, 4 + 8 * i) for i in range(15)]
        loop = bytearray(bsp)
        struct.pack_into("<2h", loop, lumps[5][0] + 4, 0, 0)          # node 0's children: node 0
        self.assertEqual(len(tris_of(bytes(loop), points=[(20.0, 20.0, 50.0)])), 4)   # no start leaf: all kept
        huge = bytearray(bsp)
        struct.pack_into("<i", huge, lumps[14][0] + 52, 2 ** 31 - 1)   # model 0's visleafs
        self.assertTrue(tris_of(bytes(huge), points=[(20.0, 20.0, 50.0)]))

    def test_brush_entities_are_not_pvs_filtered(self):
        faces = self.faces + [Face(quad(-50, 50, -10, 90, 0), (0, 0, 1), model=1)]
        bsp = make_bsp(faces, '{ "classname" "func_wall" "model" "*1" }', vis={1: {1}, 2: {2}})
        out = tris_of(bsp, points=[(20.0, 20.0, 50.0)])
        self.assertEqual(len(out), 4)                                 # world face in leaf 1 + the entity


class FacingRoute(unittest.TestCase):
    def test_faces_turned_away_from_the_route_drop(self):
        up = (tuple(quad(0, 0, 100, 100, 0)[0] + quad(0, 0, 100, 100, 0)[1] + quad(0, 0, 100, 100, 0)[2]), 1)
        flat = [c for v in quad(0, 0, 100, 100, 0)[:3] for c in v]
        floor_up = (tuple(flat), 1)                                   # ccw from above: faces up
        floor_down = (tuple(flat[0:3] + flat[6:9] + flat[3:6]), 1)    # faces down
        water_down = (floor_down[0], 2)
        far_up = (tuple(c + (5000 if i % 3 == 0 else 0) for i, c in enumerate(flat)), 1)
        keep = bspmesh.facing_route([floor_up, floor_down, water_down, far_up], [(50.0, 50.0, 100.0)])
        self.assertIn(floor_up, keep)
        self.assertNotIn(floor_down, keep)                            # the route is above it, it faces down
        self.assertIn(water_down, keep)                               # water / push always kept
        self.assertNotIn(far_up, keep)                                # out of reach
        self.assertTrue(up)

    def test_long_ramp_kept_when_the_route_is_near_its_end(self):
        # a 10000 u face: its centre is 5000 u from the route, its near end 100 u (boreas' long ramps)
        long_up = ((0.0, 0.0, 0.0, 10000.0, 0.0, 0.0, 10000.0, 100.0, 0.0), 1)
        self.assertIn(long_up, bspmesh.facing_route([long_up], [(-100.0, 50.0, 50.0)]))


class Build(unittest.TestCase):
    def test_files(self):
        tmp = tempfile.mkdtemp()
        bsp = os.path.join(tmp, "m.bsp")
        # an open box: floor + 4 walls facing inwards
        faces = [Face(quad(0, 0, 100, 100, 0), (0, 0, 1)),
                 Face([(0, 0, 0), (0, 0, 100), (0, 100, 100), (0, 100, 0)], (1, 0, 0)),
                 Face([(100, 0, 0), (100, 100, 0), (100, 100, 100), (100, 0, 100)], (-1, 0, 0))]
        helpers.spit(bsp, make_bsp(faces))
        mesh, edges = os.path.join(tmp, "mesh.bin"), os.path.join(tmp, "edges.bin")
        n = bspmesh.build(bsp, mesh, edges, points=[(50.0, 50.0, 50.0)])
        tris, kinds = read_mesh(mesh)
        self.assertEqual(n, len(tris))
        self.assertEqual(len(kinds), n)
        e = helpers.slurp(edges)
        ne = struct.unpack_from("<i", e)[0]
        ns = struct.unpack_from("<i", e, 4 + 24 * ne)[0]
        self.assertEqual(len(e), 4 + 24 * ne + 4 + 24 * ns)
        self.assertGreater(ne, 0)

    def test_real_map_if_cached(self):
        p = os.path.join(helpers.REAL, "cache", "surf_ancientmemories", "surf_ancientmemories.bsp")
        if not os.path.exists(p):
            self.skipTest("no cached ancientmemories BSP")
        out = bspmesh._bsp_tris(p)
        self.assertGreater(len(out), 10000)
        self.assertTrue(all(k in (1, 2, 3, 4) for _, k in out))



class Buttons(unittest.TestCase):
    def test_func_buttons_with_bounds_and_origin(self):
        faces = [helpers.Face(helpers.quad(-100, -100, 100, 100, 0), (0, 0, 1), 0, "floor", 0, 1),
                 helpers.Face(helpers.quad(10, 20, 42, 52, 30), (0, 0, 1), 0, "btn", 1, 1),
                 helpers.Face(helpers.quad(-60, -60, -40, -40, 5), (0, 0, 1), 0, "btn", 2, 1),
                 helpers.Face(helpers.quad(0, 0, 8, 8, 1), (0, 0, 1), 0, "wall", 3, 1)]
        ents = ('{ "classname" "worldspawn" }\n'
                '{ "classname" "func_button" "model" "*1" "targetname" "counter_start_button" }\n'
                '{ "classname" "func_button" "model" "*2" "origin" "100 0 -5" }\n'
                '{ "classname" "func_wall" "model" "*3" }\n'
                '{ "classname" "func_button" "model" "*9" }\n')        # a model the BSP doesn't have: skipped
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "m.bsp")
            helpers.spit(p, helpers.make_bsp(faces, ents))
            b = bspmesh.buttons(p)
        self.assertEqual([x["model"] for x in b], ["*1", "*2"])
        self.assertEqual(b[0]["name"], "counter_start_button")
        self.assertEqual(b[0]["box"], [10, 20, 30, 42, 52, 30])
        self.assertEqual(b[1]["box"], [40, -60, 0, 60, -40, 0])      # bounds + the origin key

    def test_timer_zones(self):
        faces = [helpers.Face(helpers.quad(-100, -100, 100, 100, 0), (0, 0, 1), 0, "floor", 0, 1),
                 helpers.Face(helpers.quad(10, 20, 42, 52, 30), (0, 0, 1), 0, "aaatrigger", 1, 1),
                 helpers.Face(helpers.quad(500, 0, 600, 90, 8), (0, 0, 1), 0, "aaatrigger", 2, 1),
                 helpers.Face(helpers.quad(0, 0, 8, 8, 1), (0, 0, 1), 0, "aaatrigger", 3, 1)]
        ents = ('{ "classname" "worldspawn" }\n'
                '{ "classname" "trigger_multiple" "model" "*1" "targetname" "zone_start" "target" "counter_start_button" }\n'
                '{ "classname" "trigger_multiple" "model" "*2" "targetname" "zone_end" "target" "counter_stop_button" }\n'
                '{ "classname" "trigger_teleport" "model" "*3" "targetname" "zone_cp1" }\n')
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "m.bsp")
            helpers.spit(p, helpers.make_bsp(faces, ents))
            z = bspmesh.zones(p)
            helpers.spit(p, helpers.make_bsp(faces[:1], '{ "classname" "worldspawn" }\n'))
            none = bspmesh.zones(p)
        self.assertEqual(z, {"start": [10, 20, 30, 42, 52, 30], "end": [500, 0, 8, 600, 90, 8]})
        self.assertEqual(none, {})

    def test_counter_timer_through_buttons(self):
        # surf_newb's pattern: starttrigger -> startbutton -> counter_start, endtrigger -> endbutton -> counter_off
        faces = [helpers.Face(helpers.quad(-100, -100, 100, 100, 0), (0, 0, 1), 0, "floor", 0, 1),
                 helpers.Face(helpers.quad(10, 20, 42, 52, 30), (0, 0, 1), 0, "aaatrigger", 1, 1),
                 helpers.Face(helpers.quad(500, 0, 600, 90, 8), (0, 0, 1), 0, "aaatrigger", 2, 1),
                 helpers.Face(helpers.quad(0, 0, 8, 8, 1), (0, 0, 1), 0, "button", 3, 1),
                 helpers.Face(helpers.quad(0, 0, 8, 8, 2), (0, 0, 1), 0, "button", 4, 1)]
        ents = ('{ "classname" "worldspawn" }\n'
                '{ "classname" "trigger_multiple" "model" "*1" "targetname" "starttrigger" "target" "startbutton" }\n'
                '{ "classname" "trigger_multiple" "model" "*2" "targetname" "endtrigger" "target" "endbutton" }\n'
                '{ "classname" "func_button" "model" "*3" "targetname" "startbutton" "target" "counter_start" }\n'
                '{ "classname" "func_button" "model" "*4" "targetname" "endbutton" "target" "counter_off" }\n')
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "m.bsp")
            helpers.spit(p, helpers.make_bsp(faces, ents))
            t = bspmesh.counter_timer(p)
            # two start triggers: ambiguous -> nothing (the other timing methods take over)
            helpers.spit(p, helpers.make_bsp(faces, ents + '{ "classname" "trigger_multiple" "model" "*3" "target" "startbutton" }\n'))
            two = bspmesh.counter_timer(p)
        self.assertEqual(t["start"], {"trigger": [10, 20, 30, 42, 52, 30]})
        self.assertEqual(t["stop"], {"zone": [500, 0, 8, 600, 90, 8]})
        self.assertIsNone(two)

    @unittest.skipUnless(os.environ.get("SC_REAL"), "needs SC_REAL")
    def test_counter_timer_real_maps(self):
        # demise's triggers are exactly the start / stop boxes timers.json has
        import json
        real = os.environ["SC_REAL"]
        p = os.path.join(real, "cache", "surf_demise_b1", "surf_demise_b1.bsp")
        if not os.path.exists(p):
            self.skipTest("demise not cached")
        tj = json.load(open(os.path.join(helpers.ROOT, "pipeline", "timers.json"), encoding="utf-8"))["surf_demise_b1"]
        t = bspmesh.counter_timer(p)
        self.assertEqual(t["start"], tj["start"])
        self.assertEqual(t["stop"], tj["stop"])

if __name__ == "__main__":
    unittest.main()

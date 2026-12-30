import math
import struct
import unittest

import helpers  # noqa: F401
import demo
import track


def frames_from(points):
    """[(origin, msec)] -> demo.Frame list"""
    return [demo.Frame(ms, tuple(o), (0.0, 0.0, 0.0), 0, 0) for o, ms in points]


def unpack(data):
    n = len(data) // 48
    return [dict(zip(track.FIELDS, struct.unpack_from("<12f", data, 48 * i))) for i in range(n)]


class Build(unittest.TestCase):
    def test_record_size_and_fields(self):
        fr = frames_from(helpers.line_frames(400))
        data, info = track.build(fr, official_ms=1000)
        self.assertEqual(len(data) % 48, 0)
        self.assertEqual(len(data) // 48, info["frames"])
        self.assertEqual(track.FIELDS, ("t", "x", "y", "z", "yaw", "pitch", "speed", "vz", "flags", "nx", "ny", "nz"))

    def test_speed_from_positions(self):
        fr = frames_from(helpers.line_frames(400, vel=(300.0, 400.0, -100.0)))
        data, _ = track.build(fr, official_ms=1000)
        for r in unpack(data)[2:-2]:
            self.assertAlmostEqual(r["speed"], 500.0, delta=0.5)      # horizontal only
            self.assertAlmostEqual(r["vz"], -100.0, delta=0.5)

    def test_timer_start_from_post_roll(self):
        pts = helpers.line_frames(600)
        total = sum(ms for _, ms in pts)
        official = 2000
        data, info = track.build(frames_from(pts), official_ms=official)
        self.assertEqual(info["t0_demo_ms"], total - official - track.POST_ROLL_MS)
        rows = unpack(data)
        # kept window: KEEP_BEFORE before the start .. KEEP_AFTER after the finish, on the run's clock
        self.assertAlmostEqual(rows[0]["t"], -track.KEEP_BEFORE_MS, delta=8)
        self.assertAlmostEqual(rows[-1]["t"], official + track.KEEP_AFTER_MS, delta=8)
        self.assertLessEqual(rows[-1]["t"], official + track.KEEP_AFTER_MS)
        ts = [r["t"] for r in rows]
        self.assertEqual(ts, sorted(ts))

    def test_demo_shorter_than_official(self):
        data, info = track.build(frames_from(helpers.line_frames(100)), official_ms=60000)
        self.assertEqual(info["t0_demo_ms"], 0)
        self.assertGreater(len(data), 0)

    def test_frozen_frame_repaired(self):
        pts = helpers.line_frames(400)
        pts[200] = (pts[199][0], pts[200][1])                       # one frame stuck at the previous position
        data, info = track.build(frames_from(pts), official_ms=1000)
        self.assertEqual(info["repaired"], 1)
        speeds = [r["speed"] for r in unpack(data)][2:-2]
        self.assertLess(max(speeds) - min(speeds), 1.0)

    def test_standing_still_is_not_repaired(self):
        pts = [((0.0, 0.0, 0.0), 8)] * 50 + helpers.line_frames(350)
        _, info = track.build(frames_from(pts), official_ms=1000)
        self.assertEqual(info["repaired"], 0)

    def test_teleport(self):
        a = helpers.line_frames(300)
        b = helpers.line_frames(300, start=(5000.0, 5000.0, 0.0))
        data, info = track.build(frames_from(a + b), official_ms=3000)
        self.assertEqual(len(info["breaks"]), 1)
        self.assertLess(max(r["speed"] for r in unpack(data)), 1100.0)   # no 5000 u-in-one-frame spike

    def test_too_short(self):
        with self.assertRaises(ValueError):
            track.build(frames_from(helpers.line_frames(5)), official_ms=10)

    def test_clock_is_msec_sum(self):
        data, _ = track.build(frames_from(helpers.line_frames(300, msec_cycle=(10,))), official_ms=500)
        rows = unpack(data)
        self.assertTrue(all(math.isclose(rows[i + 1]["t"] - rows[i]["t"], 10.0) for i in range(len(rows) - 1)))


if __name__ == "__main__":
    unittest.main()

"""The TAS simulator (sim/): its portability pieces, the native build = the WebAssembly build, and (with real data)
the game parity.

- Unit tier (needs a C++ compiler; the WebAssembly half needs emcc and node, else it skips): correctly rounded maths,
  x86 float -> integer conversions, MSVC's sort order of ties; the native and WebAssembly builds print the same.
- Real-data tier: SC_SIM_ENVS=<dir of make_env.py files> (the game logs stay where they are): every map's banked best
  replays against its game log (golden.py), and the builds give byte-identical records on it and on edited copies
  (sim_parity.py --fuzz)."""
import glob
import os
import random
import shutil
import struct
import subprocess
import sys
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SIM = os.path.join(ROOT, "sim")
NATIVE = os.path.join(SIM, "build", "native")
WASM = os.path.join(SIM, "build", "wasm")
HAVE_CXX = shutil.which("g++") or shutil.which("clang++")
HAVE_EMCC = shutil.which("emcc") and shutil.which("node")
ENVS = os.environ.get("SC_SIM_ENVS")


def build(target):
    """build/<target> once per test run (build.sh is quick to call again: it rebuilds everything, ~30 s)"""
    exe = os.path.join(SIM, "build", target, "unit" + (".js" if target == "wasm" else ""))
    if not getattr(build, target, False):
        subprocess.run(["bash", os.path.join(SIM, "build.sh"), target], check=True, capture_output=True)
        setattr(build, target, True)
    return exe


def run(target, *args):
    exe = build(target)
    cmd = (["node", exe] if target == "wasm" else [exe]) + [str(a) for a in args]
    return subprocess.run(cmd, check=True, capture_output=True, text=True).stdout.splitlines()


def cr(f, *x):
    """the correctly rounded value, from mpmath at 200 bits (None without mpmath)"""
    try:
        import mpmath
    except ImportError:
        return None
    mpmath.mp.prec = 200
    v = {"sin": mpmath.sin, "cos": mpmath.cos, "atan": mpmath.atan, "acos": mpmath.acos,
         "atan2": mpmath.atan2, "hypot": mpmath.hypot}[f](*[mpmath.mpf(a) for a in x])
    return float(v)


def args_for(f, rng, n):
    out = []
    for _ in range(n):
        if f in ("sin", "cos"):
            # the sim's arguments: a float angle in degrees times 2 pi / 360 (pm_x87.c angle_vectors), and doubles
            a = struct.unpack("<f", struct.pack("<f", rng.uniform(-360, 360)))[0] * (3.141592653589793 * 2 / 360)
            out.append([a if rng.random() < 0.7 else rng.uniform(-7, 7)])
        elif f == "acos":
            out.append([rng.uniform(-1, 1)])
        elif f == "atan":
            out.append([rng.uniform(-3000, 3000) / rng.uniform(-3000, 3000)])
        else:
            out.append([rng.uniform(-3000, 3000), rng.uniform(-3000, 3000)])
    return out


@unittest.skipUnless(HAVE_CXX, "needs a C++ compiler")
class TestPortability(unittest.TestCase):
    def test_maths_correctly_rounded(self):
        """sm_* = the correctly rounded value on 600 arguments per function (glibc misses ~0.1% of them)"""
        rng = random.Random(5)
        for f in ("sin", "cos", "atan", "acos", "atan2", "hypot"):
            xs = args_for(f, rng, 600)
            got = run("native", "smath", f, *[a.hex() for x in xs for a in x])
            want = [cr(f, *x) for x in xs]
            if want[0] is None:
                self.skipTest("needs mpmath")
            bad = [(x, g, w.hex()) for x, g, w in zip(xs, got, want) if float.fromhex(g) != w]
            self.assertEqual(bad, [], f"{f}: {len(bad)} not correctly rounded")

    def test_x86_conversions(self):
        """negative -> wraps, out of range / NaN -> 0x80000000 (what cvttsd2si gives), in range -> truncation"""
        lines = run("native", "cvt")
        want = ["-1 65535", "0 0", "-65536 0", "-65537 65535", "65535 65535", "65536 0", "70000 4464",
                "2147483647 65535", "-2147483648 0", "-2147483648 0", "-2147483648 0", "-2147483648 0",
                "-2147483648 0", "-2147483648 0", "359 359", "65535 4464"]
        self.assertEqual(lines, want)

    def test_msvc_sort_sorts_and_is_deterministic(self):
        for n, seed in ((10, 1), (33, 2), (1000, 3), (100000, 7)):
            a = run("native", "sort", n, seed)[0]
            self.assertTrue(a.startswith("sorted "), a)
            self.assertEqual(a, run("native", "sort", n, seed)[0])

    @unittest.skipUnless(HAVE_EMCC, "needs emcc and node")
    def test_wasm_prints_the_same(self):
        rng = random.Random(9)
        for f in ("sin", "cos", "atan", "acos", "atan2", "hypot"):
            xs = [a.hex() for x in args_for(f, rng, 300) for a in x]
            self.assertEqual(run("native", "smath", f, *xs), run("wasm", "smath", f, *xs), f)
        self.assertEqual(run("native", "cvt"), run("wasm", "cvt"))
        for n, seed in ((33, 2), (5000, 4), (100000, 7)):
            self.assertEqual(run("native", "sort", n, seed), run("wasm", "sort", n, seed))


@unittest.skipUnless(ENVS and HAVE_CXX, "needs SC_SIM_ENVS (make_env.py files of maps with their game logs)")
class TestRealData(unittest.TestCase):
    def envs(self):
        e = sorted(glob.glob(os.path.join(ENVS, "*.json")))
        self.assertTrue(e, f"no .json in {ENVS}")
        return e

    def test_golden_native(self):
        build("native")
        p = subprocess.run([sys.executable, "-I", os.path.join(SIM, "tools", "golden.py")] + self.envs(),
                           capture_output=True, text=True)
        self.assertEqual(p.returncode, 0, p.stdout[-3000:] + p.stderr[-2000:])

    @unittest.skipUnless(HAVE_EMCC, "needs emcc and node")
    def test_builds_identical_with_edits(self):
        build("native")
        build("wasm")
        for e in self.envs():
            p = subprocess.run([sys.executable, "-I", os.path.join(SIM, "tools", "sim_parity.py"), "--map-env", e,
                                "--fuzz", os.environ.get("SC_SIM_FUZZ", "40"), "--seed", "3"],
                               capture_output=True, text=True)
            self.assertEqual(p.returncode, 0, e + "\n" + p.stdout[-3000:] + p.stderr[-2000:])


if __name__ == "__main__":
    unittest.main()

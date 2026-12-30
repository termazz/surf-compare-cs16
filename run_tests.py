"""Run every test: Python (unittest, tests/test_*.py) and the viewer logic (node --test tests/*.test.js).

  python -I run_tests.py            all tests
  SC_REAL=<dir> python -I run_tests.py   also the checks against real cached files in <dir>/cache (else they skip)
No dependencies beyond Python 3.11, numpy and Node 18. Tests that need more (Chrome/Edge, Playwright, g++, real files)
skip without it; the end lists them.
"""
import collections
import os
import subprocess
import sys
import unittest

ROOT = os.path.dirname(os.path.abspath(__file__))


def main():
    suite = unittest.defaultTestLoader.discover(os.path.join(ROOT, "tests"), top_level_dir=os.path.join(ROOT, "tests"))
    py = unittest.TextTestRunner(verbosity=1).run(suite)
    tests = sorted(os.path.join(ROOT, "tests", f) for f in os.listdir(os.path.join(ROOT, "tests")) if f.endswith(".test.js"))
    js = subprocess.run(["node", "--test", *tests], capture_output=True, text=True)
    fails = [l.strip() for l in js.stdout.splitlines() if l.strip().startswith("not ok") and "tests/" not in l]
    passed = next((int(l.split()[2]) for l in js.stdout.splitlines() if l.startswith("# pass ")), 0)
    print(f"\nJS: {passed} passed, {len(fails)} failed")
    for f in fails:
        print("  " + f)
    if js.returncode and not fails:
        print(js.stdout[-3000:], js.stderr[-3000:])
    for why, n in collections.Counter(why for _t, why in py.skipped).most_common():
        print(f"  skipped {n}: {why}")
    ok = py.wasSuccessful() and js.returncode == 0
    print("ALL OK" if ok else "FAILURES")
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()

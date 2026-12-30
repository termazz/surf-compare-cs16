"""Branches and A/B tests in the TAS editor's page (headless Chromium through Playwright), on test_tas_page's synthetic map:
a test starts a copy and shows the other run as a line, either one can be kept, everything is there after a reload, and a
link's edits come in as a branch of their own. Skips without node + Playwright."""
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
import test_tas_page as page

DRIVER = r"""
const { chromium } = require('playwright');
const url = process.argv[1] + '#map=surf_t&edit';
(async () => {
  const out = { errors: [] };
  const b = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader'] });
  try {
    const c = await b.newContext({ viewport: { width: 1400, height: 900 } });
    const open = async (u, ctx = c, first) => { const p = await ctx.newPage(); p.on('pageerror', e => out.errors.push(e.message)); if (first) await p.addInitScript(first); await p.goto(u); await idle(p); return p; };
    const idle = (p) => p.waitForFunction(() => { const E = TasEditor.state(); return E.at && E.cur && !E.busy && E.cur.text === E.script.text() && (!E.other || E.other.track); }, null, { timeout: 60000 });
    const state = (p) => p.evaluate(() => { const E = TasEditor.state(), vis = (id) => $(id).getClientRects().length > 0; return {
      list: E.list.map(b => [b.name, (b === E.at ? E.ops : b.ops).length, b.vs || null]), at: E.at.name, n: E.script.editSegments().find(s => !s.locked).n, redo: E.redo.length, time: E.cur.time,
      other: S.tracks.editB ? [E.other.label, E.other.time, S.sel.has('editB'), !!lineGroup.children.find(o => o.userData.tube === 'editB')] : null,
      card: vis('te_ab'), go: vis('te_abgo'), times: [$('te_abat').textContent, $('te_abbt').textContent], vs: !!document.querySelector('#te_hudt tr[data-vs=editB]'), note: $('te_note').textContent }; });
    const wait = async (p, n) => { await p.evaluate((n) => TasEditor.edit({ op: 'count', f: 2, n }), n); await idle(p); };
    const press = async (p, id) => { await p.click('#' + id); await idle(p); };
    const p = await open(url);
    out.start = await state(p);
    await wait(p, 40); await press(p, 'te_abgo'); out.test = await state(p);
    await wait(p, 10); out.changed = await state(p);
    await press(p, 'te_aba'); out.swapped = await state(p);
    await press(p, 'te_abb'); await p.reload(); await idle(p); out.reloaded = await state(p);
    await press(p, 'te_abka'); out.keptA = await state(p);
    await p.keyboard.press('y'); await idle(p); out.redone = await state(p);
    await p.keyboard.press('z'); await idle(p);
    await press(p, 'te_abgo'); await wait(p, 5); await press(p, 'te_abkb'); out.keptB = await state(p);
    await p.keyboard.press('z'); await idle(p); out.undone = await state(p); await p.keyboard.press('y'); await idle(p);
    // a branch, renamed, and the first one to compare with
    await press(p, 'te_brnew'); await p.click('#te_brren'); await p.keyboard.type('late <b>"x"'); await p.keyboard.press('Enter');
    await wait(p, 60); await p.selectOption('#te_cmp', 'branch:main'); await idle(p); out.compared = await state(p);
    await p.click('#te_brren'); await p.keyboard.type('main'); await p.keyboard.press('Enter'); out.taken = await state(p);
    await p.selectOption('#te_branch', 'main'); await idle(p); out.main = await state(p);
    // another tab with a link: a branch of its own, seen here too; deleted with two presses
    const ops = Buffer.from(JSON.stringify([{ op: 'count', f: 2, n: 33 }])).toString('base64url');
    const q = await open(url + '&ops=' + ops); out.linked = await state(q);
    await p.waitForFunction(() => TasEditor.state().list.length === 3, null, { timeout: 10000 }); out.seen = await state(p);
    await q.click('#te_brdel'); out.warned = await state(q); await press(q, 'te_brdel'); out.deleted = await state(q);
    // a browser that keeps nothing: said once, and the page works on
    const r = await open(url, await b.newContext(), () => { Object.defineProperty(window, 'indexedDB', { value: { open() { throw new Error('off'); } } }); });
    await wait(r, 40); await r.waitForTimeout(100); out.off = [await state(r)];
    await press(r, 'te_abgo'); await wait(r, 10); await press(r, 'te_abkb'); out.off.push(await state(r));
  } finally { await b.close(); }
  console.log(JSON.stringify(out));
})().catch(e => { console.error(e); process.exit(1); });
"""


@unittest.skipUnless(page.have_playwright(), "node with Playwright")
class BranchesPage(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp()
        cls.addClassCleanup(shutil.rmtree, cls.tmp, ignore_errors=True)
        data, port = page.build_fixture(cls.tmp), page.free_port()
        srv = subprocess.Popen([sys.executable, "-I", os.path.join(helpers.ROOT, "serve.py"), "--port", str(port), "--data", data, "--no-build"],
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        cls.addClassCleanup(srv.wait, 5)
        cls.addClassCleanup(srv.terminate)
        for _ in range(50):
            try:
                urllib.request.urlopen(f"http://127.0.0.1:{port}/", timeout=1).read()
                break
            except OSError:
                time.sleep(0.1)
        r = subprocess.run([page.NODE, "-e", DRIVER, f"http://127.0.0.1:{port}/"], capture_output=True, text=True, timeout=300)
        if r.returncode:
            raise RuntimeError(r.stderr[-3000:])
        cls.out = json.loads(r.stdout.strip().splitlines()[-1])

    def test_no_errors(self):
        self.assertEqual(self.out["errors"], [])

    def test_opens_with_one_branch(self):
        s = self.out["start"]
        self.assertEqual((s["list"], s["at"], s["card"], s["go"], s["other"]), ([["main", 0, None]], "main", False, True, None))

    def test_a_test_starts_a_branch_and_shows_the_run_as_it_was(self):
        a, b = self.out["test"], self.out["changed"]
        self.assertEqual(a["list"], [["main", 1, None], ["main B", 1, "main"]])
        self.assertEqual((a["at"], a["card"], a["go"]), ("main B", True, False))
        self.assertEqual(b["other"], ["A: main", a["time"], True, True])          # a line, still the old run
        self.assertNotEqual(b["time"], a["time"])
        self.assertTrue(b["vs"])                                                  # and in the table at the top
        self.assertIn("−", b["times"][1])                                         # B is faster: its time and the difference

    def test_either_half_can_be_changed(self):
        s = self.out["swapped"]
        self.assertEqual((s["at"], s["n"], s["other"][0], s["other"][1]), ("main", 40, "B: main B", self.out["changed"]["time"]))

    def test_a_reload_brings_the_test_back(self):
        a, b = self.out["changed"], self.out["reloaded"]
        self.assertEqual([b[k] for k in ("list", "at", "time", "other", "card")], [a[k] for k in ("list", "at", "time", "other", "card")])

    def test_keep_a(self):
        s, r = self.out["keptA"], self.out["redone"]
        self.assertEqual((s["list"], s["at"], s["n"], s["time"], s["other"], s["card"]), ([["main", 1, None]], "main", 40, self.out["test"]["time"], None, False))
        self.assertEqual((r["n"], r["time"]), (10, self.out["changed"]["time"]))  # redo brings B's edit back

    def test_keep_b(self):
        s, u = self.out["keptB"], self.out["undone"]
        self.assertEqual((s["list"], s["at"], s["n"], s["other"], s["card"]), ([["main", 2, None]], "main", 5, None, False))
        self.assertEqual(u["n"], 40)

    def test_branches(self):
        s, m = self.out["compared"], self.out["main"]
        self.assertEqual((s["at"], s["list"]), ('late <b>"x"', [["main", 2, None], ['late <b>"x"', 3, None]]))
        self.assertEqual(s["other"], ["main", self.out["keptB"]["time"], True, True])
        self.assertIn("already", self.out["taken"]["note"])
        self.assertEqual((m["at"], m["n"], m["time"], m["other"]), ("main", 5, self.out["keptB"]["time"], None))

    def test_a_links_edits_are_a_branch_of_their_own(self):
        s = self.out["linked"]
        self.assertEqual((s["at"], s["n"], [b[0] for b in s["list"]]), ("from link", 33, ["main", 'late <b>"x"', "from link"]))
        self.assertEqual((self.out["seen"]["at"], self.out["seen"]["n"]), ("main", 5))
        self.assertEqual((len(self.out["warned"]["list"]), len(self.out["deleted"]["list"])), (3, 2))
        self.assertIn("press delete again", self.out["warned"]["note"])

    def test_a_browser_that_keeps_nothing(self):
        a, b = self.out["off"]
        self.assertIn("can't keep your branches", a["note"])
        self.assertEqual((b["list"], b["n"]), ([["main", 2, None]], 10))


if __name__ == "__main__":
    unittest.main()

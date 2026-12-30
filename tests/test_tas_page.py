"""The TAS editor in the real page (headless Chromium through Playwright) on a synthetic map: the editor opens only with
"edit" in the link and a map pack, the WebAssembly sim plays the start script, an edit re-simulates it (the "TAS edit"
and "before" runs), undo / redo, the link carries the edits, the .hltas download is the edited script.
Skips without node + Playwright. The synthetic map has a floor quad only, so the run falls: the finish zone is a box the
strafing reaches (x >= 150): a longer wait before it finishes later, strafing in the wait sooner."""
import contextlib
import io
import json
import os
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.request

import helpers
from helpers import Face, make_bsp, quad
import build_map
import demo
import tas_pack

NODE = shutil.which("node")


def have_playwright():
    if not NODE:
        return False
    r = subprocess.run([NODE, "-e", "require('playwright')"], capture_output=True)
    return r.returncode == 0


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


SCRIPT = """version 1
hlstrafe_version 5
load_command map surf_t
frames
----------|------|------|0.010000|-|-|2
----------|------|------|0.010000|-|-|20
s03-------|------|------|0.010000|0|-|300
"""

DRIVER = r"""
const { chromium } = require('playwright');
const [url, dl] = process.argv.slice(1);
(async () => {
  const out = { errors: [] };
  const b = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader'] });
  try {
    const p = await b.newPage({ viewport: { width: 1400, height: 900 }, acceptDownloads: true });
    p.on('pageerror', e => out.errors.push(e.message));
    const settle = (n) => p.waitForFunction((n) => { const E = TasEditor.state(); return E.cur && E.cur.nops === n && !E.busy; }, n, { timeout: 60000 });
    const times = () => p.evaluate(() => { const E = TasEditor.state(); return [E.cur && E.cur.time, E.prev && E.prev.time]; });
    // without "edit": no editor
    await p.goto(url + '#map=surf_t');
    await p.waitForFunction(() => S.map === 'surf_t' && S.runs.length > 0, null, { timeout: 30000 });
    await p.waitForTimeout(500);
    out.hidden = await p.$eval('#tased', e => e.style.display === 'none');
    // the viewer's setting: every line coloured by the speed gained and lost, off at first
    out.lines = await p.evaluate(() => { const c = () => lineGroup.children.filter(o => o.isLineSegments && !o.userData.tele).map(o => !!o.geometry.attributes.color && o.material.vertexColors);
      const r = [c()]; $('gainlines').click(); r.push(c()); $('gainlines').click(); r.push(c()); return r; });
    // "&edit" added to the open page's link: the editor opens, with just its line and the WR selected
    await p.evaluate(() => { location.hash = '#map=surf_t&edit'; });
    await settle(0);
    out.byHash = await p.$eval('#tased', e => e.style.display !== 'none');
    out.selByHash = await p.evaluate(() => {
      const wr = S.runs.filter(r => !r.edit && !r.tas).sort((a, b) => a.time_ms - b.time_ms)[0];
      return { sel: [...S.sel].map(String).sort(), wr: String(wr.demo), others: S.runs.filter(r => !r.edit).length };
    });
    // with it
    await p.goto(url + '#map=surf_t&edit');
    await p.reload();
    await settle(0);
    out.t0 = await times();
    out.runs0 = await p.evaluate(() => S.runs.filter(r => r.edit).map(r => r.demo));
    out.segs = await p.$$eval('#te_segs tr[data-f]', r => r.map(x => +x.dataset.f));
    out.bases = await p.$eval('#te_base', e => [...e.options].map(o => o.value + ':' + o.textContent));
    out.start = await p.$eval('#te_start', e => e.textContent);
    out.quiet = await p.evaluate(() => ['status', 'live'].map(id => getComputedStyle(document.getElementById(id)).display));
    // the table at the top of the panel: the edited run against the WR, as differences at the same place
    await p.evaluate(() => { TasEditor.state().cmp = String(S.runs.filter(r => !r.edit).sort((a, b) => b.time_ms - a.time_ms)[0].demo); seek(300); });
    out.hud = await p.evaluate(() => { const E = TasEditor.state(), wr = S.runs.filter(r => !r.edit).sort((a, b) => a.time_ms - b.time_ms)[0];
      const row = (d) => { const t = document.querySelector(`#te_hudt tr[data-vs="${d}"]`); return t && [...t.children].map(c => c.textContent); };
      const a = atTime(S.tracks.edit, S.t), tg = TasLines.passed(S.tracks[wr.demo], [a.x, a.y, a.z], S.t), b = atTime(S.tracks[wr.demo], tg === null ? S.t : tg);
      return { wr: row(wr.demo), other: row(E.cmp), speed: Math.round(a.speed - b.speed), rows: document.querySelectorAll('#te_hudt tr:not(.at)').length,
        when: [document.querySelector(`#te_hudt tr[data-vs="${wr.demo}"]`).previousElementSibling.previousElementSibling.textContent, tg === null] }; });
    await p.evaluate(() => { TasEditor.state().cmp = ''; });
    await p.click('#te_go');
    out.started = await p.evaluate(() => { const E = TasEditor.state(), g = E.group; let beads = 0, labels = 0;
      g.traverse(o => { if (o.isPoints) beads += o.geometry.attributes.position.count; if (o.isSprite && o.userData.own) labels++; });
      return { sel: E.sel, f: E.lastFrame, at: S.t, beads, labels, follow: S.follow, tube: lineGroup.children.filter(o => o.userData.tube).map(o => o.userData.tube) }; });
    // the line's colours by the speed gained and lost: off at first = one colour (white on ramps)
    const shades = () => p.evaluate(() => { const c = lineGroup.children.find(o => o.userData.tube === 'edit').geometry.attributes.color.array, s = new Set();
      for (let i = 0; i < c.length; i += 3) s.add([c[i], c[i + 1], c[i + 2]].map(v => v.toFixed(2)).join()); return s.size; });
    out.gains = [await p.isChecked('#te_gains'), await shades()];
    await p.click('#te_gains'); out.gains.push(await shades());
    await p.click('#te_gains'); out.gains.push(await shades());
    // the wait (no strafing) longer, then max accel left in it
    await p.click('#te_segs tr[data-f="2"]');
    await p.evaluate(() => TasEditor.edit({ op: 'count', f: 2, n: 40 })); await settle(1);
    out.t1 = await times();
    out.runs1 = await p.evaluate(() => S.runs.filter(r => r.edit).map(r => r.demo + ':' + S.sel.has(r.demo)));
    await p.click('#te_segs tr[data-f="2"]');
    await p.click('#te_seg [data-key="4"]'); await settle(2);           // the card's buttons press the same keys
    out.lit = await p.$$eval('#te_seg button.on', bs => bs.map(b => b.dataset.key));
    out.t2 = await times();
    out.note2 = await p.$eval('#te_note', e => e.textContent);
    await p.click('#te_undo'); await settle(1);
    out.undo = await times();
    await p.keyboard.press('Control+y'); await settle(2);
    out.redo = await times();
    // a refused edit: nothing changes, the reason shows
    await p.click('#te_segs tr[data-f="2"]');
    await p.evaluate(() => TasEditor.edit({ op: 'count', f: 2, n: 0 }));
    out.refused = await p.$eval('#te_note', e => e.textContent);
    out.nops = await p.evaluate(() => TasEditor.state().ops.length);
    // keep it in this browser, then open it again over other edits
    await p.click('#te_tabs [data-tab=file]');
    out.tabs = await p.$$eval('.tepane', ps => ps.filter(x => getComputedStyle(x).display !== 'none').map(x => x.id));
    await p.fill('#te_name', 'first try'); await p.click('#te_save');
    await p.waitForFunction(() => document.querySelectorAll('#te_saves option').length === 2, null, { timeout: 10000 });
    out.saved = await p.$eval('#te_saves', e => e.options[1].textContent);
    await p.click('#te_undo'); await settle(1);
    await p.selectOption('#te_saves', { index: 1 }); await p.click('#te_open');
    await p.waitForFunction(() => document.getElementById('te_note').textContent.includes('drops your 1 edit '), null, { timeout: 10000 });
    await p.click('#te_open'); await settle(2);                          // unsaved edits: the first press only warns
    out.reopened = await times();
    // download
    const [d] = await Promise.all([p.waitForEvent('download'), p.click('#te_export')]);
    await d.saveAs(dl);
    out.dlname = d.suggestedFilename();
    // the first time the guide to playing it in the game opens; the editor's keys don't reach the script behind it
    const guide = () => p.evaluate(() => { const g = document.getElementById('te_ingame'); return { open: !!g && g.open, code: g && g.querySelector('code').textContent }; });
    await p.evaluate(() => { navigator.clipboard.writeText = async t => { window.copied = t; }; });
    out.guide = [await guide()];
    await p.click('#te_ingame h2'); await p.keyboard.press('z'); await p.click('#te_ingame [data-copy]'); await p.keyboard.press('z');
    out.copied = await p.evaluate(() => [window.copied, TasEditor.state().ops.length]);
    await p.keyboard.press('Escape'); out.guide.push(await guide());
    await Promise.all([p.waitForEvent('download'), p.click('#te_export')]); out.guide.push(await guide());
    out.saidhow = await p.$eval('#te_note', e => e.textContent);
    await p.click('#te_howto'); out.guide.push(await guide());
    await p.click('#te_ingame [data-close]'); out.guide.push(await guide());
    // a demo of the run (from the map's demo template), to 2 s past the finish
    const [dd] = await Promise.all([p.waitForEvent('download'), p.click('#te_demo')]);
    await dd.saveAs(dl + '.dem');
    out.demo = await p.evaluate(() => { const E = TasEditor.state(), c = E.cur, to = c.zone === null ? c.frames : Math.min(c.frames, c.zone + 260);
      const dv = new DataView(c.rec.buffer, c.rec.byteOffset), o = (to - 1) * 108;
      return { to, last: [dv.getFloat32(o + 72, true), dv.getFloat32(o + 76, true), dv.getFloat32(o + 80, true)], note: document.getElementById('te_note').textContent }; });
    out.demoname = dd.suggestedFilename();
    // the link brings the edits back
    const link = p.url();
    out.link = link.includes('&edit') && link.includes('&ops=');
    const p2 = await b.newPage();
    p2.on('pageerror', e => out.errors.push('2: ' + e.message));
    await p2.goto(link);
    await p2.waitForFunction(() => { const E = TasEditor.state(); return E.cur && !E.busy; }, null, { timeout: 60000 });
    out.linked = await p2.evaluate(() => [TasEditor.state().ops.length, TasEditor.state().cur.time]);
    out.opens = await p2.evaluate(() => S.follow);
    // the optimizer's sim workers: two workers, a snapshot at frame 22, a batch split between them
    out.pool = await p2.evaluate(async () => {
      const pool = OptPool.create(new URL('data/surf_t/tas/', location.href).href, 2);
      await pool.ready;
      const S = TasEditor.state().script.text(), ls = S.split('\n');
      let fr = 0, L = -1, fL = 0;
      for (let i = ls.findIndex(l => l.trim() === 'frames') + 1; i < ls.length; i++) {
        if (!ls[i].includes('|')) continue;
        const n = ls[i].split('|')[6]; L = i; fL = fr; fr += ['-', '0', ''].includes(n.trim()) ? 1 : +n;
      }
      const at = await pool.snap(S, fL);
      const f = ls[L].split('|'); f[4] = '25'; f[0] = 's03-------'; const altL = ls.slice(); altL[L] = f.join('|');
      const alt = altL.join('\n');
      const job = { f0: fL, end: 0, gates: [{ x: 150, y: 0, yaw: 0, w: 4000, zlo: -1e5, zhi: 1e5 }], score: { goal: 'time' }, datum: 0, grav: 800 };
      const r = await pool.evalBatch([S, alt, S, alt, S], job);
      let bad = null;
      try { await pool.snap(S, fL + 1); } catch (e) { bad = e.message; }
      pool.close();
      return { size: 2, at, fL, costs: r.map(x => x.cost), passed: r.map(x => x.j[0]), bad };
    });
    // keys and drags: on the linked page (2 edits: a 40-frame max accel left 2-41, then s03 towards 0°)
    const nops = () => p2.evaluate(() => TasEditor.state().ops.length);
    const lastOp = () => p2.evaluate(() => { const o = TasEditor.state().ops; return o[o.length - 1]; });
    const idle = (n) => p2.waitForFunction((n) => { const E = TasEditor.state(); return E.cur && E.cur.nops === n && !E.busy; }, n, { timeout: 20000 })
      .catch(async (e) => { throw new Error('waiting for ' + n + ' edits: ' + JSON.stringify(await p2.evaluate(() => { const E = TasEditor.state(); return [E.ops, E.sel, E.cur && E.cur.nops, E.busy, document.getElementById('te_note').textContent, document.activeElement && document.activeElement.tagName]; }))); });
    await p2.evaluate(() => TasEditor.select(42));
    const k0 = await nops();
    await p2.keyboard.press('6'); await idle(k0 + 1);
    out.key6 = await lastOp();
    await p2.keyboard.press('z'); await idle(k0);
    out.keyZ = await nops();
    await p2.keyboard.press('y'); await idle(k0 + 1);
    await p2.keyboard.press('z'); await idle(k0);
    // smooth accel, with its slider; Bunnymod XT has no such strafe, so the download has frames in its place
    await p2.keyboard.press('8'); await idle(k0 + 1);
    out.smooth = [await lastOp(), await p2.$eval('#te_vv', e => e.textContent)];
    out.smoothDl = await p2.evaluate(() => { const E = TasEditor.state(), v = new DataView(E.cur.rec.buffer, E.cur.rec.byteOffset);
      const text = E.script.gameText(f => ({ buttons: v.getInt32(f * 108 + 8, true), yaw: v.getFloat32(f * 108 + 28, true) })); return [/^s6/m.test(E.script.text()), /^s6/m.test(text), text.split('\n').length > E.script.text().split('\n').length + 30]; });
    await p2.keyboard.press('z'); await idle(k0);
    for (let i = 0; i < 3; i++) await p2.keyboard.press(',');
    await idle(k0 + 1);
    out.nudge = [await nops() - k0, await lastOp()];
    await p2.keyboard.press('z'); await idle(k0);
    // the camera straight above the line, then from the other side, low: the drags must mean the same
    const look = (dz, side) => p2.evaluate(([dz, side]) => {
      setFollow(''); if (S.playing) document.getElementById('play').click();
      const D = TasEditor._drag, a = D.recAt(10), b = D.recAt(70);
      const m = new THREE.Vector3((a.x + b.x) / 2, (a.y + b.y) / 2, (a.z + b.z) / 2);
      controls.target.copy(m); camera.position.set(m.x + side * 30, m.y - side * 900, m.z + dz); camera.lookAt(m); controls.update(); camera.updateMatrixWorld();
      return true; }, [dz, side]);
    const at = (f) => p2.evaluate((f) => { const D = TasEditor._drag, r = D.recAt(f), q = D.toScreen(r.x, r.y, r.z);
      if (!q) throw new Error('frame ' + f + ' off screen: ' + JSON.stringify([r, camera.position, S.follow])); return q; }, f);
    await look(1400, 1); await p2.waitForTimeout(100);
    await p2.evaluate(() => TasEditor.select(2));
    const s0 = await at(30), s1 = await at(60);
    await p2.mouse.move(s0[0], s0[1]); await p2.mouse.down();
    for (let i = 1; i <= 8; i++) await p2.mouse.move(s0[0] + (s1[0] - s0[0]) * i / 8, s0[1] + (s1[1] - s0[1]) * i / 8);
    await p2.waitForTimeout(400);
    out.dragging = await p2.evaluate(() => [!!TasEditor.state().drag, !!TasEditor.state().pline]);
    await p2.mouse.up(); await idle(k0 + 1);
    out.extend = await lastOp();
    await p2.keyboard.press('z'); await idle(k0);
    // the same drag from close by: the end goes on with the pointer, by the frames it passes on the segment's own path
    const pull = (a, z) => p2.evaluate(([a, z]) => { const D = TasEditor._drag, r = D.recAt(a), n = D.recAt(a - 1);
      setFollow(''); controls.target.set(r.x, r.y, r.z); camera.position.set(r.x + 1, r.y - 1, r.z + z); camera.lookAt(r.x, r.y, r.z); controls.update(); camera.updateMatrixWorld();
      const A = D.toScreen(r.x, r.y, r.z), B = D.toScreen(n.x, n.y, n.z), L = Math.hypot(A[0] - B[0], A[1] - B[1]);
      return { A, d: [(A[0] - B[0]) / L, (A[1] - B[1]) / L], px: L }; }, [a, z]);
    const drag = async (v, px) => { await p2.waitForTimeout(100); await p2.mouse.move(...v.A); await p2.mouse.down();
      for (let i = 1; i <= 8; i++) { await p2.mouse.move(v.A[0] + v.d[0] * px * i / 8, v.A[1] + v.d[1] * px * i / 8); await p2.waitForTimeout(40); }
      await p2.waitForTimeout(400); await p2.mouse.up(); };
    const near = await pull(41, 150);
    await drag(near, 60); await idle(k0 + 1);
    out.near = { px: near.px, op: await lastOp() };
    await p2.keyboard.press('z'); await idle(k0);
    // the run's last segment, split first as one does, then its end pulled on past the end of the line
    const last = await p2.evaluate(() => { const s = TasEditor.state().segs.at(-1); return { f0: s.f0, f1: s.f1, n: s.n }; });
    await p2.evaluate((l) => { const f = l.f1 - 49; TasEditor.edit({ op: 'split', f }); TasEditor.select(f); }, last); await idle(k0 + 1);
    await drag(await pull(last.f1, 700), 60); await idle(k0 + 2);
    out.last = { was: last, op: await lastOp(), frames: await p2.evaluate(() => TasEditor.state().cur.frames) };
    await p2.keyboard.press('z'); await idle(k0 + 1); await p2.keyboard.press('z'); await idle(k0);
    await p2.evaluate(() => TasEditor.select(42));
    // B right after stepping the playhead splits where it is now, not where it was a moment ago
    await p2.evaluate(() => { document.activeElement.blur(); seek(S.tracks.edit.t[42 - TasEditor.state().cur.i0]); }); await p2.waitForTimeout(400);
    out.quick = await p2.evaluate(() => { const at = TasEditor.state().lastFrame, press = (key, code) => document.body.dispatchEvent(new KeyboardEvent('keydown', { key, code, bubbles: true }));
      for (let i = 0; i < 3; i++) press('ArrowRight', 'ArrowRight'); press('b', 'KeyB'); return [at, TasEditor.state().ops.at(-1)]; });
    await idle(k0 + 1); await p2.keyboard.press('z'); await idle(k0); await p2.evaluate(() => TasEditor.select(42));
    out.maxvel = await p2.evaluate(() => { const x = 'load_command map a; sv_maxvelocity 2000;b'; return [{ env: { SURF_MAXVEL: '8000' }, sg: {} }, { env: { SURF_MAXVEL: '8000' } }].map((k) => TasEditor.exportText(x, k)); });
    // a teleport back is said and marked; a stage's own teleport and one after the finish are not falls
    out.fell = await p2.evaluate(() => { const E = TasEditor.state(), was = E.pack.stage_teleports, ev = (f, c) => `EVENT ${f} ${f} ${c} 100 200 300 x`;
      const r = [TasEditor.fellAt([ev(60, 1)], null), TasEditor.fellAt([ev(60, 2)], null), TasEditor.fellAt([ev(60, 1)], 50), TasEditor.fellAt([ev(1, 1), 'ZONE=-1'], null)];
      E.pack.stage_teleports = [[100, 200, 300]]; r.push(TasEditor.fellAt([ev(60, 1)], null), TasEditor.fellAt([ev(60, 1), ev(80, 1)], null)); E.pack.stage_teleports = was; return r; });
    // a long evening's edits: a save or a link of thousands must open again
    out.many = await p2.evaluate(() => TasEditor.decodeOps(TasEditor.encodeOps(Array.from({ length: 20000 }, (_, f) => ({ op: 'count', f, n: 9 })))).length);
    // the camera is yours: a click on the line, playing and stepping leave it; the keys box hides, and that is kept
    await look(1400, 1); await p2.waitForTimeout(100);
    const cam = () => p2.evaluate(() => [S.follow, S.t, camera.position.toArray().map(v => Math.round(v * 100))]);
    out.cam = [await cam()];
    await p2.mouse.click(...await at(60)); await p2.waitForTimeout(150); out.cam.push(await cam());
    await p2.evaluate(() => { setFollow('chase:edit'); }); await p2.waitForTimeout(100); const c1 = await at(20), before = await cam();
    await p2.mouse.click(...c1); await p2.waitForTimeout(150); out.chased = [before, await cam()];
    const boxes = () => p2.evaluate(() => ['te_note', 'te_hudt', 'keys'].map(i => getComputedStyle($(i)).display !== 'none'));
    await p2.evaluate(() => { $('te_note').textContent = ''; });
    out.boxes = [await boxes()];
    await p2.click('#keys .boxx'); await p2.evaluate(() => { $('te_note').textContent = 'dragging'; }); out.boxes.push(await boxes());
    // the numbers stay at the top of the panel while it scrolls
    out.sticky = await p2.evaluate(() => { const s = $('side'), d = document.createElement('div'); d.style.height = '3000px'; $('tased').append(d); s.scrollTop = 900;
      const r = $('te_hudt').getBoundingClientRect(), t = [s.scrollTop, r.top >= 0 && r.bottom < innerHeight / 2, $('te_hudt').querySelector('table').scrollWidth <= s.clientWidth - 24]; d.remove(); s.scrollTop = 0; return t; });
    // the segment list: under the card, and it folds
    out.list = await p2.evaluate(() => { const on = () => $('te_segwrap').getClientRects().length > 0, r = [$('te_segwrap').offsetTop > $('te_seg').offsetTop, on()];
      $('te_fold').click(); r.push(on(), JSON.parse(localStorage.getItem('te_list'))); $('te_fold').click(); r.push(on()); return r; });
    out.kept = await p2.evaluate(() => JSON.parse(localStorage.getItem('sc_panels2')).keys);
    await p2.click('#toggles [data-panel=keys]'); out.boxes.push(await boxes()); await p2.evaluate(() => document.activeElement.blur());
    // off the line, the right button does nothing: the camera stays, no gate
    out.right = await p2.evaluate(() => { setFollow(''); return camera.position.toArray().map(Math.round); });
    for (const d of [0, 120]) { await p2.mouse.move(1150, 500); await p2.mouse.down({ button: 'right' }); await p2.mouse.move(1150 - d / 2, 500 + d / 2); await p2.mouse.move(1150 - d, 500 + d); await p2.mouse.up({ button: 'right' }); await p2.waitForTimeout(100); }
    out.right = [out.right, await p2.evaluate(() => camera.position.toArray().map(Math.round)), await p2.evaluate(() => S.gates.length)];
    // bend the towards-0° segment: drag 40 px towards the screen's left of the run, from two cameras
    const bend = async (dz, side) => {
      await look(dz, side); await p2.waitForTimeout(100);
      await p2.evaluate(() => TasEditor.select(42));
      const g = await p2.evaluate(() => { const D = TasEditor._drag, E = TasEditor.state(); const s = E.segs.find(x => x.f0 === 42); return D.leftOnScreen({ ...s, f1: Math.min(s.f1, 90) }).left; });
      const q = await at(60), L = Math.hypot(g[0], g[1]);
      await p2.mouse.move(q[0], q[1]); await p2.mouse.down({ button: 'right' });
      for (let i = 1; i <= 6; i++) await p2.mouse.move(q[0] + g[0] / L * 40 * i / 6, q[1] + g[1] / L * 40 * i / 6);
      await p2.mouse.up({ button: 'right' }); await idle(k0 + 1);
      const op = await lastOp();
      await p2.keyboard.press('z'); await idle(k0);
      return op;
    };
    out.bendTop = await bend(1400, 1);
    out.bendBack = await bend(150, -1);
    // ranges: click a segment, Shift+click another in the list; J joins them, Del deletes them (one edit each)
    await p2.click('#te_segs tr[data-f="2"]');
    await p2.click('#te_segs tr[data-f="42"]', { modifiers: ['Shift'] });
    out.range = await p2.evaluate(() => { const r = TasEditor.range(); return [r.f0, r.f1, r.k, document.querySelectorAll('#te_segs tr.sel').length, !!document.getElementById('te_rjoin')]; });
    await p2.keyboard.press('j'); await idle(k0 + 1);
    out.rjoin = await lastOp();
    await p2.keyboard.press('z'); await idle(k0);
    await p2.click('#te_segs tr[data-f="2"]');
    await p2.click('#te_segs tr[data-f="42"]', { modifiers: ['Shift'] });
    await p2.keyboard.press('Delete');                // (everything after the spawn wait: the sim has nothing to play)
    await p2.waitForFunction((n) => TasEditor.state().ops.length === n && !TasEditor.state().busy, k0 + 1, { timeout: 20000 });
    out.rdel = await lastOp();
    await p2.keyboard.press('z'); await idle(k0);
    await p2.click('#te_segs tr[data-f="2"]');
    await p2.click('#te_segs tr[data-f="42"]', { modifiers: ['Shift'] });
    await p2.keyboard.press('Escape');
    out.rEsc = await p2.evaluate(() => TasEditor.range().k);
    await p2.keyboard.press('Escape');
    // the optimizer panel: split the towards-0° segment at 142, pick 42-141, curve mode (the default), goal time, 10 s
    await p2.evaluate(() => TasEditor.edit({ op: 'split', f: 142 })); await idle(k0 + 1);
    await p2.click('#te_segs tr[data-f="42"]');
    const panel = () => p2.evaluate(() => [TasEditor.state().opt, document.getElementById('te_side').offsetWidth > 0, document.getElementById('view').clientWidth, TasEditor.state().o.adding]);
    out.panel = [await panel()];
    await p2.keyboard.press('o'); out.panel.push(await panel());                     // open, and the next click places the gate
    await p2.keyboard.press('o'); out.panel.push(await panel());
    await p2.click('#te_optgo'); out.panel.push(await panel());
    out.optForm = await p2.evaluate(() => [document.getElementById('to_mode').value, document.getElementById('to_goal').value,
      [...document.getElementById('to_goal').options].map(o => o.value), !!document.getElementById('to_w'), document.getElementById('to_go').disabled]);
    const part = () => p2.evaluate(() => { const r = TasEditor.optPart(); return [r.f0, r.to, r.f1, r.segs.length, r.gate ? 1 : 0, [...document.querySelectorAll('#te_segs tr.sel, #te_segs tr.part')].map(e => +e.dataset.f)]; });
    const gates = () => p2.evaluate(() => [TasEditor.gateNow()].filter(Boolean).map(({ g, frame, there }) => ({ ...g, at: frame, there })));
    out.optParts = [await part()];
    // a gate put on the line by a click at frame 120, from a camera beside and above it
    await p2.evaluate(() => { setFollow(''); if (S.playing) document.getElementById('play').click();
      const a = TasEditor._drag.recAt(120); controls.target.set(a.x, a.y, a.z); camera.position.set(a.x - 420, a.y - 160, a.z + 180); camera.lookAt(a.x, a.y, a.z); controls.update(); camera.updateMatrixWorld(); });
    const pt = await p2.evaluate(() => { const D = TasEditor._drag, r = D.recAt(120); return D.toScreen(r.x, r.y, r.z); });
    await p2.mouse.move(...pt); await p2.mouse.click(...pt);
    await p2.waitForFunction(() => TasEditor.state().o.gate);
    out.gates = { put: await gates(), hidden: await p2.evaluate(() => !placeGroup.visible) };
    const corners = () => p2.evaluate(() => OptGates.corners(TasEditor.state().o.gate).map(c => TasEditor._drag.toScreen(...c)));
    const mix = (a, b, k) => [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k];
    const gdrag = async (a, b, up = true) => { await p2.mouse.move(...a); await p2.mouse.down(); await p2.mouse.move(...mix(a, b, .5)); await p2.mouse.move(...b); if (up) await p2.mouse.up(); };
    const eye = () => p2.evaluate(() => camera.position.toArray().map(Math.round).join());
    out.gates.eye = [await eye()];
    let c = await corners();
    await gdrag(c[2], mix(c[2], c[0], -.2)); out.gates.corner = (await gates())[0];         // the upper left corner outwards
    c = await corners();
    await gdrag(mix(c[0], c[3], .4), mix(mix(c[0], c[3], .4), mix(c[1], c[2], .4), .2)); out.gates.edge = (await gates())[0];    // the right edge inwards
    c = await corners();
    await gdrag(mix(c[0], c[2], .85), mix(c[0], c[2], .8)); out.gates.move = (await gates())[0];
    c = await corners();
    await gdrag(mix(c[0], c[2], .85), mix(c[0], c[2], .7), false); await p2.keyboard.press('Escape'); await p2.mouse.up(); out.gates.esc = (await gates())[0];
    await p2.mouse.move(...mix(c[0], c[2], .85));
    await p2.mouse.wheel(0, -100); await p2.waitForFunction(() => TasEditor.state().o.gate.turn === 5);
    await p2.keyboard.down('Shift'); await p2.mouse.wheel(0, -100); await p2.keyboard.up('Shift');
    await p2.waitForFunction(() => TasEditor.state().o.gate.tilt === 15);
    out.gates.eye.push(await eye());
    // and back
    await p2.mouse.wheel(0, 100); await p2.waitForFunction(() => TasEditor.state().o.gate.turn === 0);
    await p2.keyboard.down('Shift'); await p2.mouse.wheel(0, 100); await p2.keyboard.up('Shift'); await p2.waitForFunction(() => TasEditor.state().o.gate.tilt === 0);
    out.gates.back = (await gates())[0];
    // one that isn't picked leaves the wheel and a drag inside it to the camera; a click picks it
    await p2.evaluate(() => { TasEditor.select(42); window.eye0 = [camera.position.toArray(), controls.target.toArray()]; });
    c = await corners(); await gdrag(mix(c[0], c[2], .85), mix(c[0], c[2], .8)); await p2.mouse.wheel(0, -100); await p2.waitForTimeout(100);
    out.gates.loose = [(await gates())[0], await p2.evaluate(() => TasEditor.state().o.gsel)];
    await p2.evaluate(() => { camera.position.set(...eye0[0]); controls.target.set(...eye0[1]); controls.update(); camera.updateMatrixWorld(); });
    c = await corners(); await p2.mouse.click(...mix(c[0], c[2], .85)); out.gates.loose.push(await p2.evaluate(() => TasEditor.state().o.gsel));
    out.optParts.push(await part());
    // the earliest picked segment counts, whatever is picked after the gate; kept in the browser
    await p2.evaluate(() => { TasEditor.select(142); }); out.optParts.push(await part());
    await p2.click('#te_segs tr[data-f="2"]'); out.optParts.push(await part());
    await p2.click('#te_segs tr[data-f="42"]'); out.optParts.push(await part());
    // placed again: the same gate elsewhere, no second one
    await p2.evaluate(() => { const D = TasEditor._drag; window.wasGate = TasEditor.state().o.gate; });
    const pt2 = await p2.evaluate(() => { const D = TasEditor._drag, r = D.recAt(105); return D.toScreen(r.x, r.y, r.z); });
    await p2.click('#to_addgate'); await p2.mouse.move(...pt2); await p2.mouse.click(...pt2);
    await p2.waitForFunction(() => TasEditor.state().o.gate !== wasGate);
    out.gates.again = (await gates())[0];
    // an older list of several: the last one, its finish, is what is left
    out.gates.old = await p2.evaluate(() => { const g = TasEditor.state().o.gate; return OptGates.clean([{ ...g, frame: 60 }, g]).pop().frame === g.frame; });
    await p2.evaluate(() => { TasEditor.state().o.gate = wasGate; TasEditor.select(42); });
    out.gates.kept = await p2.evaluate(() => JSON.parse(localStorage.getItem('te_gates_surf_t')).length);
    // limits: the WR's numbers at the gate copied (moved, so that it goes through it), then taken back
    await p2.evaluate(() => { const T = S.tracks[1], x = T.x.slice(); window.wrBack = () => T.x.set(x); for (let i = 0; i < T.n; i++) T.x[i] -= 250; TasEditor.select(42); });
    await p2.click('[data-copy="wr:vz"]'); await p2.click('[data-copy="wr:v"]');
    out.limits = [await p2.evaluate(() => TasEditor.state().o.limits), await p2.$eval('#to_l_vz_max', e => e.value), await p2.$$eval('.telimits [data-copy]', b => b.map(x => x.textContent))];
    // one row off, all off and back, and all gone when the gate moves (not when it is resized or turned)
    const lims = () => p2.evaluate(() => Object.keys(TasEditor.state().o.limits).join());
    out.limitsOff = [];
    await p2.click('[data-limx="v"]'); out.limitsOff.push(await lims());
    await p2.click('#to_lclear'); out.limitsOff.push(await lims());
    await p2.click('#to_lback'); out.limitsOff.push(await lims());
    await p2.click('[data-gsize="M"]'); out.limitsOff.push(await lims());
    c = await corners(); await gdrag(mix(c[0], c[2], .85), mix(c[0], c[2], .8)); out.limitsOff.push(await lims());
    out.limitsOff.push(await p2.$eval('#te_opt', e => e.innerText.includes('Limits cleared: the gate moved')), await p2.evaluate(() => localStorage.getItem('te_limits_surf_t')));
    await p2.evaluate(() => { TasEditor.state().o.gate = wasGate; TasEditor.select(42); });
    await p2.evaluate(() => { wrBack(); TasEditor.select(42); });
    out.falseHop = await p2.$$eval('#te_opt .hint.bad', e => e.map(x => x.textContent));
    // the price of energy: from this run, and from the WR while the run doesn't finish; never 0 without being asked
    const price = () => p2.evaluate(() => [+document.getElementById('to_w').value, document.getElementById('to_w').parentElement.textContent]);
    out.price = [await price()];
    await p2.evaluate(() => { const c = TasEditor.state().cur; window.wasTime = c.time; c.time = null; const T = S.tracks[1]; for (let i = 0; i < T.n; i++) T.x[i] -= 600; TasEditor.select(42); });
    out.price.push(await price());
    await p2.evaluate(() => { wrBack(); TasEditor.state().cur.time = wasTime; TasEditor.select(42); });
    // no slower than now at the gate, whatever the goal
    await p2.click('[data-copy="me:v"]');
    out.floor = await p2.evaluate(() => TasEditor.state().o.limits.v_min);
    await p2.selectOption('#to_goal', 'time');
    await p2.selectOption('#to_secs', '10');
    await p2.keyboard.press('Shift+O');
    await p2.waitForFunction(() => TasEditor.state().o.run && TasEditor.state().o.prog, null, { timeout: 60000 });
    await p2.waitForFunction(() => TasEditor.state().o.ghosts.length === 1 && TasEditor.state().o.run, null, { timeout: 20000 });
    out.live = await p2.evaluate(() => { const g = TasEditor.state().o.ghosts[0].geometry.getAttribute('ctr'), a = TasEditor._drag.recAt(42);
      return { text: document.getElementById('to_now').textContent, from: [g.getX(0) - a.x, g.getY(0) - a.y, g.getZ(0) - a.z], n: g.count / 6 }; });
    out.optRunning = await p2.evaluate(() => [!!document.getElementById('to_stop'), document.getElementById('to_prog').textContent]);
    await p2.waitForFunction(() => { const R = TasEditor.state().o.res; return R && R.cands.every(c => c.whole !== undefined); }, null, { timeout: 120000 });
    out.optRes = await p2.evaluate(() => { const E = TasEditor.state(), R = E.o.res;
      return { mode: R.mode, c0: R.r.c0, cost: R.r.cost, n: R.cands.length, whole: R.cands.map(c => c.whole), ghosts: E.o.ghosts.length,
        op: R.r.op && R.r.op.op, cutAt: R.r.cutAt, fin: R.r.j[2] && R.r.j[2].frame, v: R.cands[0].j[2].v, apply: document.querySelectorAll('#te_opt [data-apply]').length, cur: E.cur.time, note: document.getElementById('te_note').textContent }; });
    // the rest steered (always): relative yaws after the gate (here BXT lines follow: nothing to steer)
    out.noSteerBox = await p2.evaluate(() => !document.getElementById('to_steer'));
    await p2.waitForFunction(() => { const R = TasEditor.state().o.res; return R && R.steer && R.cands.every(c => c.whole !== undefined && c.steered !== null); }, null, { timeout: 60000 });
    out.optSteer = await p2.evaluate(() => { const R = TasEditor.state().o.res; return { steered: R.cands.map(c => c.steered), whole: R.cands.map(c => c.whole), final: R.cands[0].final && R.cands[0].final.op }; });
    await p2.click('#te_opt [data-apply="0"]'); await idle(k0 + 2);
    out.optApplied = await p2.evaluate(() => { const E = TasEditor.state(), o = E.ops[E.ops.length - 1];
      return { op: o.op, f0: o.f0, f1: o.f1, time: E.cur.time, ghosts: E.o.ghosts.length, res: !!E.o.res }; });
    await p2.keyboard.press('z'); await idle(k0 + 1);
  } finally { await b.close(); }
  console.log(JSON.stringify(out));
})().catch(e => { console.error(e); process.exit(1); });
"""


def build_fixture(tmp):
    """the synthetic map built into tmp/data, with its editor pack (the start script also as its banked best) -> data"""
    cache, data = os.path.join(tmp, "cache"), os.path.join(tmp, "data")
    m = os.path.join(cache, "surf_t")
    os.makedirs(os.path.join(m, "demos"))
    rows = [{"name": "alpha", "time": "00:02.00", "demo": 1}, {"name": "beta", "time": "00:02.20", "demo": 2}]
    helpers.spit(os.path.join(m, "records.html"), helpers.records_html(rows).encode())
    bsp = make_bsp([Face(quad(-200, -300, 5000, 300, 0), (0, 0, 1))])
    helpers.spit(os.path.join(m, "map.zip"), helpers.make_zip({"maps/surf_t.bsp": bsp}))
    fr = [(o, (0.0, 0.0, 0.0), ms) for o, ms in helpers.line_frames(600, start=(0.0, 0.0, 36.0), vel=(1000.0, 0, 0))]
    helpers.spit(os.path.join(m, "demos", "1.dem"), helpers.make_sg_demo(fr, "surf_t"))   # server-written: a demo template
    fr2 = [(o, (0.0, 0.0, 0.0), ms) for o, ms in helpers.line_frames(600, start=(0.0, 40.0, 36.0), vel=(910.0, 0, 0))]
    helpers.spit(os.path.join(m, "demos", "2.dem"), helpers.make_sg_demo(fr2, "surf_t"))  # a slower #2: not the WR
    with contextlib.redirect_stdout(io.StringIO()):
        build_map.build("surf_t", 5, cache, data)
    # the editor's pack: the map, a spawn log (4 frames standing at (0, 0, 100)), the start script
    src = os.path.join(tmp, "src")
    os.makedirs(src)
    helpers.spit(os.path.join(src, "t.bsp"), bsp)
    F = "<4i3f3ff3f3fi3f3fid"
    log = b"".join(struct.pack(F, i, 10, 0, 0, 0, 0, 0, 0, 0, 0, 100, 0, 0, 100, 0, 0, 0, 0, 0, 0, 100, 0, 0, 0, 0, 0.0)
                   for i in range(4))
    helpers.spit(os.path.join(src, "log.bin"), log)
    helpers.spit(os.path.join(src, "s.hltas"), SCRIPT.encode())
    env = {"map": "surf_t", "bsp": os.path.join(src, "t.bsp"), "rules": [], "ref": os.path.join(src, "log.bin"),
           "ref_script": os.path.join(src, "s.hltas"), "sim_start": 1,
           "env": {"SURF_ZONE": "150,-5000,-50000,9000,5000,50000", "SURF_T0": "2", "SURF_MAXVEL": "3500"}}
    helpers.spit(os.path.join(src, "env.json"), json.dumps(env).encode())
    tas_pack.pack(os.path.join(src, "env.json"), os.path.join(data, "surf_t", "tas"), start=1,
                  base=os.path.join(src, "s.hltas"), first=2)
    return data


@unittest.skipUnless(have_playwright(), "node with Playwright")
class EditorPage(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp()
        cls.data = build_fixture(cls.tmp)
        cls.port = free_port()
        cls.srv = subprocess.Popen([sys.executable, "-I", os.path.join(helpers.ROOT, "serve.py"), "--port", str(cls.port),
                                    "--data", cls.data, "--no-build"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(50):
            try:
                urllib.request.urlopen(f"http://127.0.0.1:{cls.port}/", timeout=1).read()
                break
            except OSError:
                time.sleep(0.1)
        dl = os.path.join(cls.tmp, "dl.hltas")
        r = subprocess.run([NODE, "-e", DRIVER, f"http://127.0.0.1:{cls.port}/", dl], capture_output=True, text=True,
                           timeout=300)
        if r.returncode:
            raise RuntimeError(r.stderr[-3000:])
        cls.out = json.loads(r.stdout.strip().splitlines()[-1])
        cls.download = helpers.slurp(dl).decode()

    @classmethod
    def tearDownClass(cls):
        cls.srv.terminate()
        cls.srv.wait(5)
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def test_no_errors_and_hidden_without_edit(self):
        self.assertEqual(self.out["errors"], [])
        self.assertTrue(self.out["hidden"])

    def test_edit_added_to_the_link_opens_the_editor_with_just_the_wr(self):
        self.assertTrue(self.out["byHash"])
        s = self.out["selByHash"]
        self.assertGreater(s["others"], 1)
        self.assertEqual(s["sel"], sorted(["edit", s["wr"]]))

    def test_start_script_plays_and_shows(self):
        t, before = self.out["t0"]
        self.assertIsNotNone(t)
        self.assertIsNone(before)
        self.assertEqual(self.out["runs0"], ["edit"])
        self.assertEqual(self.out["segs"], [2, 22])
        self.assertEqual(self.out["bases"], ["starter:starter", "best:best TAS"])     # the banked best is offered

    def test_the_panel_says_how_to_start(self):
        o = self.out
        self.assertIn("start at frame 22", o["start"])            # the first strafing segment, after the wait
        s = o["started"]
        self.assertEqual((s["sel"], s["follow"]), (22, ""))       # picked, and the mouse free to drag it
        self.assertEqual((s["beads"], s["labels"]), (2, 2))       # a bead per segment; the picked one's start and end
        self.assertEqual(s["tube"], ["edit"])
        on, one, many, again = o["gains"]
        self.assertFalse(on)
        self.assertLessEqual(one, 2)                         # pink, white on ramps
        self.assertGreater(many, 3)                          # shades of speed gained and lost
        self.assertEqual(again, one)
        off, lit, back = o["lines"]
        self.assertTrue(off and lit and all(lit))
        self.assertFalse(any(off) or any(back))
        self.assertEqual(o["tabs"], ["te_p_file"])                # one tab at a time
        self.assertEqual(o["lit"], ["4", "l"])

    def test_comparison_with_the_wr_and_another_run(self):
        h = self.out["hud"]
        self.assertEqual(self.out["quiet"], ["none", "none"])     # it takes the place of the status line and "now"
        self.assertIn("at the same time" if h["when"][1] else "when passing your position", h["when"][0])      # it says where the numbers are from
        self.assertEqual(h["rows"], 6)                            # the head, the TAS, and two runs with their differences
        self.assertEqual(len(h["wr"]), 6)
        self.assertEqual(int(h["wr"][1].replace(",", "").replace("\u2212", "-")), h["speed"])
        self.assertIsNotNone(h["other"])

    def test_edits_resimulate_with_before_line(self):
        t0, t1, t2 = self.out["t0"][0], self.out["t1"], self.out["t2"]
        self.assertEqual(t1[1], t0)                       # "before" = the run before the change
        self.assertEqual(t2[1], t1[0])
        self.assertGreater(t1[0], t0)                     # waiting longer: later
        self.assertLess(t2[0], t1[0])                     # strafing in the wait: sooner
        self.assertEqual(self.out["runs1"], ["edit:true"])
        self.assertIn("-> maxaccel l", self.out["note2"])

    def test_undo_redo(self):
        self.assertEqual(self.out["undo"][0], self.out["t1"][0])
        self.assertEqual(self.out["redo"][0], self.out["t2"][0])

    def test_refused_edit_changes_nothing(self):
        self.assertIn("1..20000", self.out["refused"])
        self.assertEqual(self.out["nops"], 2)

    def test_download_is_the_edited_script(self):
        self.assertTrue(self.out["dlname"].startswith("surf_t-edit") and self.out["dlname"].endswith(".hltas"))
        self.assertIn("\ns00-------|------|------|0.010000|-|-|40\ns03-------|", self.download)
        self.assertTrue(self.download.startswith("version 1\nhlstrafe_version 5\nload_command map surf_t\nframes\n"))
        self.assertTrue(self.download.endswith("|-|-|1|cl_forwardspeed 400;cl_backspeed 400;cl_sidespeed 400\n"))

    def test_guide_to_playing_it_in_the_game(self):
        self.assertEqual([g["open"] for g in self.out["guide"]], [True, False, False, True, False])
        command = "bxt_tas_loadscript " + self.out["dlname"]
        self.assertEqual({g["code"] for g in self.out["guide"]}, {command})
        self.assertEqual(self.out["copied"], [command, 2])
        self.assertIn(self.out["dlname"], self.out["saidhow"])

    def test_demo_download_is_the_run(self):
        self.assertTrue(self.out["demoname"].startswith("surf_t_tas") and self.out["demoname"].endswith(".dem"))
        self.assertIn("playdemo surf_t_tas", self.out["demo"]["note"])
        name, frames = demo.read(helpers.slurp(os.path.join(self.tmp, "dl.hltas.dem")))
        self.assertEqual(name, "surf_t")
        self.assertEqual(len(frames), self.out["demo"]["to"])
        self.assertEqual(list(frames[-1].origin), self.out["demo"]["last"])

    def test_saved_in_the_browser(self):
        self.assertTrue(self.out["saved"].startswith("first try · ") and self.out["saved"].endswith("2 edits"))
        self.assertEqual(self.out["reopened"][0], self.out["t2"][0])

    def test_optimizer_pool(self):
        o = self.out["pool"]
        self.assertEqual(o["at"], o["fL"])
        self.assertEqual(o["passed"], [1] * 5)
        c = o["costs"]
        self.assertEqual([c[0], c[1]], [c[2], c[3]])               # the same script: the same score, whichever worker
        self.assertEqual(c[0], c[4])
        self.assertNotEqual(c[0], c[1])
        self.assertIn(f"no snapshot at frame {o['fL'] + 1}", o["bad"])

    def test_keys(self):
        self.assertEqual(self.out["key6"]["op"], "kind")
        self.assertEqual(self.out["key6"]["type"], "maxangle")
        op, ms = self.out["smooth"]
        self.assertEqual((op["type"], op["ease"], ms), ("smooth", 60, "60 ms"))
        self.assertEqual(self.out["smoothDl"], [True, False, True])
        n, op = self.out["nudge"]
        self.assertEqual(n, 1)                                      # three presses = one edit
        self.assertEqual(op["side"], "yaw")
        self.assertAlmostEqual(op["yaw"], 0.3)                      # 3 x 0.1° left

    def test_drag_extends_along_the_line(self):
        self.assertEqual(self.out["dragging"], [True, True])        # the preview line while dragging
        e = self.out["extend"]
        self.assertEqual((e["op"], e["f"]), ("count", 2))
        self.assertTrue(44 <= e["n"] <= 60, e)                      # far off and slow, under 0.7 px a frame: 2 px a frame instead
        n = self.out["near"]                                        # from close by: the frames that lie under the pointer's way
        self.assertGreater(n["px"], 0.7)
        self.assertEqual(n["op"]["f"], 2)
        self.assertTrue(42 <= n["op"]["n"] <= 40 + 60 / n["px"] + 1, n)

    def test_the_last_segment_grows_after_a_split(self):
        o = self.out["last"]
        self.assertEqual((o["op"]["op"], o["op"]["f"]), ("count", o["was"]["f1"] - 49))
        self.assertGreater(o["op"]["n"], 55, o)
        self.assertEqual(o["frames"], o["was"]["f1"] + 1 + o["op"]["n"] - 50)

    def test_split_right_after_a_step(self):
        self.assertEqual(self.out["quick"], [42, {"op": "split", "f": 45}])

    def test_download_plays_at_the_maps_speed_limit(self):
        self.assertEqual(self.out["maxvel"], ["load_command map a; sv_maxvelocity 8000;b", "load_command map a; sv_maxvelocity 2000;b"])

    def test_falls(self):
        fall = {"f": 60, "dies": False}
        self.assertEqual(self.out["fell"], [fall, {"f": 60, "dies": True}, None, None, None, {"f": 80, "dies": False}])

    def test_thousands_of_edits_open_again(self):
        self.assertEqual(self.out["many"], 20000)

    def test_the_camera_stays_and_the_boxes_hide(self):
        a, b = self.out["cam"]
        self.assertEqual((a[0], b[0], a[2]), ("", "", b[2]))
        self.assertNotEqual(a[1], b[1])                             # the player went there
        a, b = self.out["chased"]
        self.assertEqual((a[0], b[0], a[2]), ("chase:edit", "", b[2]))
        self.assertNotEqual(a[1], b[1])
        self.assertEqual(self.out["opens"], "")
        self.assertEqual(self.out["boxes"], [[False, True, True], [True, True, False], [True, True, True]])
        self.assertIs(self.out["kept"], False)
        a, b, gates = self.out["right"]
        self.assertEqual((a, gates), (b, 0))
        self.assertEqual(self.out["list"], [True, True, False, False, True])
        self.assertEqual(self.out["sticky"], [900, True, True])

    def test_bend_follows_the_screens_left_from_any_camera(self):
        for k in ("bendTop", "bendBack"):
            op = self.out[k]
            self.assertEqual((op["op"], op["side"]), ("kind", "yaw"), op)
            self.assertGreater(op["yaw"], 0, (k, op))               # towards the run's left = a left turn

    def test_ranges(self):
        f0, f1, k, rows, panel = self.out["range"]
        self.assertEqual((f0, k, rows, panel), (2, 2, 2, True))
        self.assertEqual(self.out["rjoin"], {"op": "join_range", "f0": 2, "f1": f1})
        d = self.out["rdel"]
        self.assertEqual(d["op"], "multi")
        self.assertEqual(d["ops"], [{"op": "delete", "f": 42}, {"op": "delete", "f": 2}])
        self.assertEqual(self.out["rEsc"], 1)

    def test_optimizer_panel(self):
        o = self.out
        self.assertEqual(o["optForm"][:3], ["curve", "net", ["net", "time", "speed", "energy", "vz", "vzmin"]])
        self.assertTrue(o["optForm"][3])                         # net: the price of energy, editable
        self.assertFalse(o["optForm"][4])
        shut, opened, again, button = o["panel"]
        self.assertEqual((shut[:2], shut[3]), ([False, False], False))
        self.assertEqual((opened[:2], opened[3]), ([True, True], True))
        self.assertLess(opened[2], shut[2] - 300)                # beside the map, not over it
        self.assertEqual((again, button), (shut, opened))
        self.assertTrue(o["optRunning"][0], o["optRunning"])
        live = o["live"]                                          # the best so far, drawn while it runs: from the start of the part to the gate
        self.assertIn("best so far", live["text"])
        self.assertLess(max(map(abs, live["from"])), 12, live)
        self.assertGreater(live["n"], 40)
        r = o["optRes"]
        self.assertEqual(r["mode"], "curve")
        self.assertEqual(r["op"], "explicit", r)
        self.assertLess(r["cost"], r["c0"], r)
        self.assertGreaterEqual(r["n"], 1)
        self.assertGreaterEqual(r["v"], o["floor"])               # inside the limit at the gate
        self.assertEqual(r["apply"], r["n"])
        self.assertEqual(r["ghosts"], sum(1 for w in r["whole"] if w is not None) or r["ghosts"])
        a = o["optApplied"]
        self.assertEqual(r["cutAt"], r["fin"], r)                # changes stop at the gate crossing
        self.assertEqual([a["op"], a["f0"], a["f1"]], ["explicit", 42, r["cutAt"]])
        self.assertEqual(a["time"], r["whole"][0])                # the whole run shown before apply is what plays
        self.assertFalse(a["res"])
        st = o["optSteer"]
        self.assertEqual(st["steered"], [0] * len(st["steered"]), st)
        self.assertEqual(st["whole"], r["whole"])
        self.assertTrue(o["noSteerBox"])
        self.assertEqual(st["final"], "explicit")
        self.assertEqual(a["ghosts"], 0)

    def test_optimizer_gates(self):
        g = self.out["gates"]
        self.assertEqual(len(g["put"]), 1)
        p = g["put"][0]
        self.assertTrue(p["there"], p)
        self.assertLessEqual(abs(p["at"] - 120), 2, p)            # crossed where it was put
        self.assertEqual((p["w"], p["h"], p["turn"], p["tilt"]), (200, 160, 0, 0))
        self.assertTrue(g["hidden"])                              # the viewer's own gates are out of the way
        c = g["corner"]
        self.assertGreater(c["w"], 215)
        self.assertGreater(c["h"], 172)
        self.assertGreater(c["side"], 7)                          # the opposite corner stayed
        self.assertAlmostEqual(c["up"], (c["h"] - 160) / 2, 0)
        e = g["edge"]
        self.assertLess(e["w"], c["w"] - 20)
        self.assertEqual((e["h"], e["up"]), (c["h"], c["up"]))
        m = g["move"]
        self.assertEqual((m["w"], m["h"]), (e["w"], e["h"]))
        self.assertNotEqual((m["side"], m["up"]), (e["side"], e["up"]))
        self.assertEqual(g["esc"], m)
        self.assertEqual(g["eye"][0], g["eye"][1])                # neither the drags nor the wheel moved the camera
        self.assertEqual((g["back"]["turn"], g["back"]["tilt"]), (0, 0))
        self.assertEqual(g["loose"], [g["back"], False, True])
        self.assertEqual(g["kept"], 1)
        a, t = g["again"], g["back"]
        self.assertLessEqual(abs(a["at"] - 105), 2, a)
        self.assertEqual((a["w"], a["h"], a["side"], a["up"]), (t["w"], t["h"], 0, 0))
        self.assertTrue(g["old"])

    def test_optimized_part(self):
        alone, gated, after, first, back = self.out["optParts"]
        self.assertEqual(alone, [42, 141, 141, 1, 0, [42]])       # no gate: what is picked
        to = gated[1]
        self.assertLessEqual(abs(to - 120), 3)
        self.assertEqual(gated, [42, to, 141, 1, 1, [42]])
        self.assertEqual((after[0], after[4]), (142, 0))          # a gate before the picked segment doesn't count
        self.assertEqual((first[:2], first[2:5]), ([2, to], [141, len(first[5]), 1]))   # from the first segment, all in between
        self.assertEqual(first[5], [2, 22, 42] if len(first[5]) == 3 else [2, 42])
        self.assertEqual(back, gated)

    def test_optimizer_limits(self):
        limits, field, values = self.out["limits"]
        self.assertEqual(limits, {"vz_min": -30, "vz_max": 30, "v_min": 950})     # the WR: level, 1000 u/s
        self.assertEqual(field, "30")
        self.assertEqual(len(values), 6)
        self.assertEqual(self.out["limitsOff"], ["vz_min,vz_max", "", "vz_min,vz_max", "vz_min,vz_max", "", True, "{}"])
        self.assertEqual(self.out["falseHop"], [])
        own, wr = self.out["price"]
        self.assertIn("from your run", own[1])                    # (0 here: this gate is past the finish)
        self.assertGreater(wr[0], 0)
        self.assertIn("from the WR", wr[1])

    def test_link_carries_the_edits(self):
        self.assertTrue(self.out["link"])
        self.assertEqual(self.out["linked"], [2, self.out["t2"][0]])


if __name__ == "__main__":
    unittest.main()

// Tests for web/tas/script.js (the TAS editor's script model).  node --test tests/
// tests/test_script_port.py checks it against the Python script it is ported from, op by op, when that is at hand (it isn't in this repository).
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const T = require("../web/tas/script.js");
const { Script, EditError } = T;

const SAMPLE = fs.readFileSync(path.join(__dirname, "fixtures", "edit_sample.hltas"), "utf8");
const open = () => new Script(SAMPLE, { first: 100 });

test("numbers print as C / Python print them", () => {
  assert.equal(T.fmtG(-1448.40625, 8), "-1448.4062");          // an exact tie: to even
  assert.equal(T.fmtG(0.0001), "0.0001");
  assert.equal(T.fmtG(0.00001234), "1.234e-05");
  assert.equal(T.fmtG(123456789), "1.23457e+08");
  assert.equal(T.fmtF(2.5, 0), "2");
  assert.equal(T.pyRound(0.125, 2), 0.12);
  assert.equal(T.pyRound(2.675, 2), 2.67);                        // 2.675 is 2.67499999... as a double
  assert.equal(T.fmtYaw(4.295654296875), "4.2956543");            // reads back as the same float32
  assert.equal(T.fmtYaw(90), "90");
  assert.equal(T.pySum([1e16, 1, -1e16]), 1);                     // CPython 3.12's compensated sum
});

test("parsing: short count lines become one item per frame, the rest stays", () => {
  const s = open();
  assert.equal(s.total, 558);
  assert.ok(s.frames.has(300) && s.bulks.has(0));
  const again = new Script(s.text(), { first: 100 });
  assert.equal(again.text(), s.text());
  assert.equal(again.total, s.total);
  assert.throws(() => new Script("version 1\n"), EditError);
});

test("segments: bulks, keys-only runs, splits and marks", () => {
  const segs = open().editSegments();
  const types = new Set(segs.map((x) => x.type));
  for (const t of ["none", "yawspeed", "maxaccel", "alternate", "yawoffset", "keys", "maxangle", "maxdecel"]) assert.ok(types.has(t), t);
  assert.ok(segs.some((x) => x.marks.includes("first ramp")));
  assert.ok(segs.some((x) => x.bhop));
  const alt = segs.find((x) => x.type === "alternate" && x.alt_off);
  assert.deepEqual([alt.alt_n, alt.alt_off], [20, -0.75]);
  assert.ok(segs.filter((x) => x.f0 < 100).every((x) => x.locked));
});

test("split and join give the script back", () => {
  const s = open(), before = s.text();
  const seg = s.editSegments().find((x) => x.kind === "keys" && x.n > 4 && !x.locked);
  s.apply({ op: "split", f: seg.f0 + 2 });
  assert.equal(s.editSegments().length, open().editSegments().length + 1);
  s.apply({ op: "join", f: seg.f0 + 2 });
  assert.equal(s.text(), before);
  const b = s.editSegments().find((x) => x.kind === "bulk" && x.n > 4 && !x.locked && !x.cmd);
  s.apply({ op: "split", f: b.f0 + 1 });
  s.apply({ op: "join", f: b.f0 + 1 });
  assert.equal(s.text(), before);
});

test("kind: a keys-only segment becomes a BXT bulk, frame count kept", () => {
  const s = open(), seg = s.editSegments().find((x) => x.kind === "keys" && x.n > 3 && !x.locked);
  const msg = s.apply({ op: "kind", f: seg.f0, type: "maxaccel", side: "l" });
  assert.match(msg, /-> maxaccel l/);
  const b = s.bulks.get(seg.f0);
  assert.equal(b.n, seg.n);
  assert.equal(b.fields[0].slice(0, 3), "s00");
  assert.equal(s.total, 558);
  s.apply({ op: "kind", f: seg.f0, type: "yawoffset", side: "r", offset: 1.5 });
  assert.equal(s.bulks.get(seg.f0).fields[4], "- 1.5 1.5 0");
  s.apply({ op: "num", f: seg.f0, v: -2.25 });
  assert.equal(s.bulks.get(seg.f0).fields[4], "- -2.25 -2.25 0");
});

test("a constant yaw speed below 0: the view turns away from the key's side", () => {
  const s = open(), seg = s.editSegments().find((x) => x.kind === "bulk" && x.type === "maxaccel" && x.n > 3 && !x.locked && !x.cmd);
  s.apply({ op: "kind", f: seg.f0, type: "yawspeed", side: "r", yawspeed: -12.5 });
  assert.deepEqual([s.bulks.get(seg.f0).fields[0].slice(0, 3), s.bulks.get(seg.f0).fields[4]], ["s41", "-12.5"]);
  assert.throws(() => s.copy().apply({ op: "num", f: seg.f0, v: -36001 }), EditError);
  // BXT refuses it, so for the game it is frames: the keys and the view of the run, the rest as it is
  const lines = s.text().split("\n"), i = lines.findIndex((l) => l.startsWith("s41") && l.includes("|-12.5|"));
  const game = s.gameText((f) => ({ buttons: 1024, yaw: f / 4 })).split("\n").slice(i, i + seg.n);
  assert.equal(game.length, seg.n);
  assert.ok(game.every((l) => l.startsWith("---") && l.split("|")[6] === "1"));
  assert.deepEqual(game[1].split("|").slice(1, 5).filter((_, k) => k !== 1 && k !== 2), ["--r---", String((seg.f0 + 1) / 4)]);
  assert.throws(() => s.gameText(() => null), EditError);
  s.apply({ op: "num", f: seg.f0, v: 0 });
  assert.equal(s.gameText(() => null), s.text());
});

test("a script for the game ends by putting the movement speeds back, once", () => {
  const s = open(), game = Script.putBack(s.text()), lines = game.trimEnd().split("\n"), last = lines.pop().split("|");
  assert.equal(lines.join("\n") + "\n", s.text());
  assert.deepEqual([last[0], last[3], last[6], last[7]], ["----------", lines.filter((l) => l.includes("|")).pop().split("|")[3], "1", "cl_forwardspeed 400;cl_backspeed 400;cl_sidespeed 400"]);
  assert.equal(new Script(game, { first: 100 }).total, s.total + 1);
  assert.equal(Script.putBack(game), game);
});

test("smooth accel: a line of our own, with an offset and how smooth in ms", () => {
  const s = open(), seg = s.editSegments().find((x) => x.kind === "bulk" && x.type === "maxaccel" && x.n > 3 && !x.locked && !x.cmd);
  const line = () => { const it = s.bulks.get(seg.f0); return [it.fields[0].slice(0, 3), it.fields[4]]; };
  s.apply({ op: "kind", f: seg.f0, type: "smooth", side: "r" });
  assert.deepEqual(line(), ["s61", "- 0 60"]);
  s.apply({ op: "kind", f: seg.f0, type: "smooth", side: "l", offset: -1.25, ease: 120 });
  s.apply({ op: "num", f: seg.f0, v: 0.5 });                                                              // the optimizer's numbers: how smooth stays
  assert.deepEqual(line(), ["s60", "- 0.5 120"]);
  const again = new Script(s.text(), { first: 100 }).editSegments().find((x) => x.f0 === seg.f0);
  assert.deepEqual([again.type, again.side, again.offset, again.ease], ["smooth", "l", 0.5, 120]);
  for (const bad of [{ side: "best" }, { side: "l", ease: 301 }, { side: "l", ease: -1 }, { side: "l", offset: 91 }]) assert.throws(() => s.copy().apply({ op: "kind", f: seg.f0, type: "smooth", ...bad }), EditError);
  // Bunnymod XT has no such strafe, so for the game it is frames, as above; the line's command stays on the first. 0 ms is max accel + offset
  s.bulks.get(seg.f0).fields[7] = "say hi";
  const i = s.text().split("\n").findIndex((l) => l.startsWith("s60")), game = s.gameText((f) => ({ buttons: 512, yaw: f / 4 })).split("\n").slice(i, i + seg.n);
  assert.ok(game.every((l) => l.startsWith("---") && l.includes("|-l----|") && l.split("|")[6] === "1"));
  assert.deepEqual(game.map((l) => l.split("|")[7]), ["say hi", ...Array(seg.n - 1).fill(undefined)]);
  assert.throws(() => s.gameText(() => null), EditError);
  s.apply({ op: "kind", f: seg.f0, type: "smooth", side: "l", offset: -1.25, ease: 0 });
  assert.match(s.gameText(() => null).split("\n")[i], new RegExp(`^s50.*\\|- -1\\.25 -1\\.25 0\\|-\\|${seg.n}\\|say hi$`));
});

test("count, delete and move_boundary shift what follows", () => {
  const s = open(), b = s.editSegments().find((x) => x.kind === "bulk" && !x.locked && x.type === "maxaccel");
  s.apply({ op: "count", f: b.f0, n: b.n + 7 });
  assert.equal(s.total, 565);
  s.apply({ op: "delete", f: b.f0 });
  assert.equal(s.total, 565 - b.n - 7);
  const t = open(), [A] = t.editSegments().filter((x) => !x.locked && x.kind === "bulk" && !x.cmd);
  const next = t.editSegments().find((x) => x.f0 === A.f1 + 1);
  if (next && !next.cmd && next.n > 3) {
    t.apply({ op: "move_boundary", f: next.f0, n: 2 });
    assert.equal(t.bulks.get(A.f0).n, A.n + 2);
    assert.equal(t.total, 558);
  }
});

test("BXT auto functions toggle on the segment's line or frames", () => {
  const s = open(), b = s.editSegments().find((x) => x.kind === "bulk" && x.type === "maxaccel" && !x.locked);
  s.apply({ op: "bhop", f: b.f0, on: true });
  assert.ok(T.hasBhop(s.bulks.get(b.f0).fields[0]));
  s.apply({ op: "ducktap", f: b.f0, on: true });                 // one leave-ground action: replaces the hop
  assert.ok(T.hasDucktap(s.bulks.get(b.f0).fields[0]) && !T.hasBhop(s.bulks.get(b.f0).fields[0]));
  s.apply({ op: "dbc", f: b.f0, on: true });
  assert.ok(T.hasDbc(s.bulks.get(b.f0).fields[0]));
  const k = s.editSegments().find((x) => x.kind === "keys" && !x.locked);
  assert.throws(() => s.apply({ op: "bhop", f: k.f0, on: true }), /max accel/);
});

test("refused edits", () => {
  const s = open();
  assert.throws(() => s.apply({ op: "split", f: 10 }), /before the timer/);
  assert.throws(() => s.apply({ op: "nope" }), /unknown op/);
  assert.throws(() => s.apply({ op: "kind", f: 300, type: "alternate", side: "l" }), /lr or rl/);
  assert.throws(() => s.apply({ op: "multi", ops: [] }), /multi/);
  const c = s.copy();
  assert.equal(c.text(), s.text());
  c.apply({ op: "delete_after", f: 300 });
  assert.notEqual(c.total, s.total);                              // a copy is independent
});

test("multi is one edit of several ops", () => {
  const s = open();
  const seg = s.editSegments().find((x) => x.kind === "keys" && x.n > 6 && !x.locked);
  const d = s.apply({ op: "multi", label: "two", ops: [{ op: "split", f: seg.f0 + 3 }, { op: "count", f: seg.f0 + 3, n: 10 }] });
  assert.match(d, /^two \(split at/);
  assert.equal(s.total, 558 - (seg.n - 3) + 10);
});

test("retime: a part some frames shorter or longer moves what follows", () => {
  const frame = (y) => ["l", y, false, false];
  for (const n of [4, 10, 15]) {
    const s = open(), total = s.total, seg = s.editSegments().find((x) => x.kind === "keys" && x.n > 14 && !x.locked), f0 = seg.f0, f1 = f0 + 9;
    const after = s.lineOf(s.frames.get(f1 + 1));
    s.apply({ op: "retime", f0, f1, frames: Array.from({ length: n }, (_, i) => frame(i)) });
    assert.equal(s.total, total + n - 10);
    assert.equal(T.Script.yaw(s.frames.get(f0 + n - 1)), n - 1);
    assert.equal(s.lineOf(s.frames.get(f0 + n)), after);
  }
  assert.throws(() => open().apply({ op: "retime", f0: 300, f1: 310, frames: [] }), /retime/);
});

test("board: strafes then a still view, in place of a segment", () => {
  const s = open(), total = s.total, seg = s.editSegments().find((x) => x.kind === "keys" && x.n > 14 && !x.locked), f0 = seg.f0, f1 = f0 + 9;
  const before = s.lineOf(s.frames.get(f1 + 1));
  const parts = [{ side: "l", offset: -1.25, n: 4 }, { side: "r", offset: 0, n: 3 }, { key: "l", yaw: -90, n: 5 }];
  assert.match(s.apply({ op: "board", f0, f1, parts }), /in 2 strafes/);
  assert.equal(s.total, total + 2);
  const seen = s.editSegments().filter((x) => x.f0 >= f0 && x.f1 <= f0 + 11).map((x) => [x.f0 - f0, x.n, x.type, x.offset]);
  assert.deepEqual(seen.slice(0, 2), [[0, 4, "yawoffset", -1.25], [4, 3, "yawoffset", 0]]);
  assert.equal(T.Script.yaw(s.bulks.get(f0 + 7) || s.frames.get(f0 + 7)), 270);
  assert.equal(s.lineOf(s.frames.get(f0 + 12)), before);                     // what follows is the same, two frames later
  const bad = (p) => assert.throws(() => open().apply({ op: "board", f0, f1, parts: p }), EditError);
  for (const p of [null, [], [{ side: "x", offset: 0, n: 3 }], [{ side: "l", offset: 1e9, n: 3 }], [{ side: "l", offset: 0, n: 0 }], [{ key: "f", yaw: 0, n: 3 }], [{ key: "l", n: 3 }]]) bad(p);
});

test("a held key goes when a segment gets a strafe type: with it held, the other side wouldn't turn", () => {
  const line = (f0, keys, yaw, n) => `${f0}|${keys}|-d----|0.015|${yaw}|-|${n}`;
  const s = new T.Script(["version 1", "frames", line("----------", "------", "-", 20), line("----------", "-l----", "90", 60)].join("\n") + "\n", { first: 20 });
  s.apply({ op: "split", f: 50 });
  s.apply({ op: "kind", f: 50, type: "yawoffset", side: "r", offset: 0 });
  assert.equal(s.text().trim().split("\n").pop(), line("s51-------", "------", "- 0 0 0", 30));
  s.apply({ op: "kind", f: 20, type: "maxaccel", side: "best" });
  assert.equal(s.bulks.get(20).fields[1], "------");
});

test("start: a line in the header, and the yaws written up to a frame turn with it", () => {
  const at = [1.5, -2.25, 64, 350], text = ["version 1", "frames", "----------|------|------|0.015|-|-|20", "----------|f-----|------|0.015|350|-|2",
    "s03-------|------|------|0.015|-20|-|10", "s50-------|------|------|0.015|- 1 1 0|-|10", "s03-------|------|------|0.015|40|-|10"].join("\n") + "\n";
  const s = new T.Script(text, { first: 20 });
  assert.equal(s.startAt(), null);
  s.apply({ op: "start", at, turn: 30, f1: 40 });
  assert.deepEqual(s.startAt(), at);
  assert.deepEqual(s.text().split("\n").slice(0, 3), ["version 1", "// start 1.5,-2.25,64,350", "frames"]);
  assert.deepEqual(s.items.slice(1).map((it) => it.fields[4]), ["20", "20", "10", "- 1 1 0", "40"]);
  assert.deepEqual(new T.Script(s.text(), { first: 20 }).startAt(), at);
  s.apply({ op: "start", at: null, turn: -30, f1: 40 });
  assert.equal(s.startAt(), null);
  assert.ok(!s.text().includes("// start"));
  for (const bad of [[1, 2, 3], [1, 2, 3, "4"], [1, 2, 3, NaN], [1, 2, 3, 1e9]]) assert.throws(() => s.copy().apply({ op: "start", at: bad }), EditError);
});

test("opening: the start and its lines, in place of what was there up to a frame, or of all", () => {
  const at = [0, 0, 1, 90], lines = ["----------|f-----|------|0.015|90|-|15", "s00-------|------|------|0.015|-|-|19"];
  const make = () => new T.Script(["version 1", "frames", "----------|------|------|0.015|-|-|20", "// begin here", "s03-j-----|------|------|0.015|0|-|60", "s03-------|------|------|0.015|0|-|200"].join("\n") + "\n", { first: 20 });
  const s = make();
  s.apply({ op: "opening", at, lines, f1: 99 });
  assert.equal(s.total, 20 + 34 + 180);
  assert.deepEqual(s.editSegments().map((x) => [x.f0, x.n]), [[0, 20], [20, 15], [35, 19], [54, 180]]);
  const d = make();
  d.apply({ op: "opening", at, lines, drop: true });
  assert.equal(d.total, 54);
  assert.ok(!d.text().includes("begin here"));
  assert.deepEqual(d.startAt(), at);
  for (const bad of [{ lines: [] }, { lines: null }, { lines: ["x"] }, { lines: [5] }]) assert.throws(() => make().apply({ op: "opening", at, f1: 99, ...bad }), EditError);
});

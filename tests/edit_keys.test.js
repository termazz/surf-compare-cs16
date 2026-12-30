// Tests for web/tas/edit_keys.js (the editor's keys and drags): every key gives the op it should, and one the
// script model accepts.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const K = require("../web/tas/edit_keys.js");
const { Script } = require("../web/tas/script.js");

const SAMPLE = fs.readFileSync(path.join(__dirname, "fixtures", "edit_sample.hltas"), "utf8");
const open = () => new Script(SAMPLE, { first: 100 });
const segs = (s) => s.editSegments().filter((x) => !x.locked);

test("type keys on a bulk", () => {
  const s = open(), b = segs(s).find((x) => x.kind === "bulk" && ["l", "r"].includes(x.side) && !["yawspeed", "yawoffset", "alternate"].includes(x.type));
  assert.ok(b, "the sample has a left / right bulk");
  assert.deepEqual(K.keyOp("4", b, {}), { op: "kind", f: b.f0, type: "maxaccel", side: b.side });
  assert.deepEqual(K.keyOp("6", b, {}), { op: "kind", f: b.f0, type: "maxangle", side: b.side });
  assert.deepEqual(K.keyOp("7", b, { heading: 123.456 }), { op: "kind", f: b.f0, type: b.type === "maxangle" || b.type === "maxdecel" ? b.type : "maxaccel", side: "yaw", yaw: 123.5 });
  assert.deepEqual(K.keyOp("3", b, { altN: 12 }), { op: "kind", f: b.f0, type: "alternate", side: "lr", n: 12 });
  assert.deepEqual(K.keyOp("3", b, { altN: 12, altOff: -0.4 }), { op: "kind", f: b.f0, type: "alternate", side: "lr", n: 12, offset: -0.4 });
  assert.deepEqual(K.keyOp("0", b, {}), { op: "kind", f: b.f0, type: "none" });
  // 2: constant yaw speed from the run's own turn, at most 100°/s, the side kept
  const y = K.keyOp("2", { ...b, n: 100 }, { turn: 0.35 });
  assert.equal(y.type, "yawspeed"); assert.equal(y.side, b.side); assert.equal(y.yawspeed, 0.5);
  assert.equal(K.keyOp("2", { ...b, n: 10 }, { turn: 50 }).yawspeed, 100);
  assert.deepEqual(K.keyOp("1", b, {}), { op: "kind", f: b.f0, type: "yawoffset", side: b.side, offset: 0 });
});

test("a constant yaw speed keeps its key, whichever way it is bent", () => {
  K.setFrame(0.015);
  const seg = { kind: "bulk", type: "yawspeed", side: "r", yaw: "3", f0: 50, n: 100 };                    // D, the view turning right at 3°/s over 1.5 s
  const op = (side, yawspeed) => ({ op: "kind", f: 50, type: "yawspeed", side, yawspeed });
  assert.deepEqual(K.dragOp(seg, "bend", -1.5), op("r", 4));
  assert.deepEqual(K.dragOp(seg, "bend", 4.5), op("r", 0));
  assert.deepEqual(K.dragOp(seg, "bend", 15), op("r", -7));                                               // left, D still held
  assert.deepEqual(K.dragOp({ ...seg, side: "l" }, "bend", -15), op("l", -7));
  assert.deepEqual(K.keyOp("q", { ...seg, yaw: "-7" }, {}), op("l", -7));                                 // only L / R change the key
  assert.deepEqual(K.keyOp("f", { ...seg, yaw: "-7" }, {}), { ...op("r", -7), duck: true });
  // from a strafe that holds D while the run turns left (a ramp curving left): the same key and turn
  assert.deepEqual(K.keyOp("2", { ...seg, type: "maxaccel" }, { turn: 18 }), op("r", -12));
  assert.deepEqual(K.keyOp("2", { ...seg, type: "maxaccel", side: "best" }, { turn: -18 }), op("r", 12));
  K.setFrame(0.007);
});

test("smooth accel: the bend and how smooth it is stay with it", () => {
  const seg = { kind: "bulk", type: "smooth", side: "r", offset: 0.5, ease: 90, f0: 50, n: 100 };
  const op = (side, offset, ease = 90) => ({ op: "kind", f: 50, type: "smooth", side, offset, ease });
  assert.deepEqual(K.dragOp(seg, "bend", -10), op("r", 1));
  assert.deepEqual(K.dragOp(seg, "bend", 10), op("r", 0));
  assert.deepEqual(K.keyOp("q", seg, {}), op("l", 0.5));
  assert.deepEqual(K.keyOp("f", seg, {}), { ...op("r", 0.5), duck: true });
  assert.equal(K.keyOp("8", seg, {}), null);
  assert.deepEqual(K.keyOp("1", seg, {}), { op: "kind", f: 50, type: "yawoffset", side: "r", offset: 0.5 });
  assert.deepEqual(K.keyOp("8", { ...seg, type: "yawoffset", ease: undefined }, {}), op("r", 0.5, 60));
  assert.deepEqual(K.keyOp("8", { ...seg, type: "maxaccel", offset: undefined, ease: undefined }, { ease: 120 }), op("r", 0, 120));
  assert.deepEqual(K.keyOp("8", { ...seg, kind: "keys", key: "l", type: "keys" }, { ease: 0 }), op("l", 0, 0));
});

test("side keys, toggles, segment keys", () => {
  const s = open(), b = segs(s).find((x) => x.kind === "bulk" && x.type === "maxaccel");
  assert.deepEqual(K.keyOp("c", b, {}), { op: "kind", f: b.f0, type: "maxaccel", side: "best" });
  assert.deepEqual(K.keyOp("e", b, {}), { op: "kind", f: b.f0, type: "yawoffset", side: "r", offset: 0 });
  assert.deepEqual(K.keyOp("v", b, {}), { op: "dbc", f: b.f0, on: !b.dbc });
  assert.deepEqual(K.keyOp("u", b, {}), { op: "autojump", f: b.f0, on: !b.autojump });
  assert.deepEqual(K.keyOp("j", b, {}), { op: "join", f: b.f1 + 1 });
  assert.deepEqual(K.keyOp("Delete", b, {}), { op: "delete", f: b.f0 });
  assert.deepEqual(K.keyOp("after", b, {}), { op: "delete_after", f: b.f0 });
  assert.deepEqual(K.keyOp("b", b, { frame: b.f0 + 1 }), { op: "split", f: b.f0 + 1 });
  assert.equal(K.keyOp("b", b, { frame: b.f0 }), null);           // the playhead must be inside
  assert.equal(K.keyOp("x", b, {}), null);
  assert.equal(K.keyOp("4", { ...b, locked: true }, {}), null);
});

test("alternate: Q / E = frames per side", () => {
  const seg = { kind: "bulk", type: "alternate", side: "lr", f0: 200, f1: 260, n: 61, alt_n: 20 };
  assert.deepEqual(K.keyOp("q", seg, {}), { op: "num", f: 200, v: 19 });
  assert.deepEqual(K.keyOp("E", seg, {}), { op: "num", f: 200, v: 25 });
  assert.equal(K.keyOp("q", { ...seg, alt_n: 1 }, {}), null);
});

test("every key applies to the sample's segments (or is refused cleanly)", () => {
  let applied = 0;
  for (const key of Object.keys(K.KEYS)) {
    for (const seg of segs(open()).slice(0, 25)) {
      const op = K.keyOp(key, seg, { frame: seg.f0 + 1, heading: 90, turn: 10, altN: 20 });
      if (!op) continue;
      const s = open();
      try { s.apply(op); applied++; } catch (e) { assert.equal(e.constructor.name, "EditError", `${key} on ${seg.f0}: ${e.stack}`); }
    }
  }
  assert.ok(applied > 150, String(applied));
});

test("drags: extend = count, bend by type", () => {
  const keys = { kind: "keys", f0: 300, f1: 340, n: 41 }, toward = { kind: "bulk", type: "maxaccel", side: "yaw", yaw: "90", f0: 10, n: 5 };
  assert.deepEqual(K.dragOp(keys, "extend", 50), { op: "count", f: 300, n: 50 });
  assert.equal(K.dragOp(keys, "extend", 41), null);
  assert.deepEqual(K.dragOp(keys, "bend", 2.5), { op: "bend", f0: 300, f1: 340, d: 2.5 });
  assert.deepEqual(K.dragOp(toward, "bend", -3), { op: "kind", f: 10, type: "maxaccel", side: "yaw", yaw: 87 });
  assert.equal(K.dragOp({ kind: "bulk", type: "maxaccel", side: "l", f0: 1, n: 3 }, "bend", 5), null);
  const off = K.dragOp({ kind: "bulk", type: "yawoffset", side: "r", offset: 1, f0: 7, n: 9 }, "bend", 10);
  assert.deepEqual(off, { op: "kind", f: 7, type: "yawoffset", side: "r", offset: 0.5 });   // left on a right turn = gentler
});

test("bend degrees follow the screen's left, from any camera", () => {
  assert.equal(K.bendDeg([-20, 0], [-1, 0], false), 10);          // left on screen is -x: 20 px that way = +10° (left)
  assert.equal(K.bendDeg([20, 0], [-1, 0], false), -10);
  assert.equal(K.bendDeg([0, -20], [0, -50], true), 2);           // up = left here, Shift: 0.1°/px
  assert.equal(K.bendDeg([0, -20], [0, -50], "ultra"), 0.4);
});

test(", / . presses within 2 s are one edit with the running total", () => {
  const seg = { kind: "keys", f0: 300, f1: 340, n: 41 };
  const p1 = K.nudgePlan(null, seg, [], "left", false, 1000);
  assert.equal(p1.same, false); assert.equal(p1.total, 0.1);
  const ops = [p1.op], last = { f0: 300, t: 1000, idx: 0, op: p1.op, base: p1.base, total: p1.total };
  const p2 = K.nudgePlan(last, seg, ops, "left", true, 1500);
  assert.equal(p2.same, true); assert.equal(p2.total, 1.1); assert.deepEqual(p2.op, { op: "bend", f0: 300, f1: 340, d: 1.1 });
  assert.equal(K.nudgePlan(last, seg, ops, "right", false, 4000).same, false);   // too late: a new edit
});

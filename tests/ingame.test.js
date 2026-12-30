const test = require("node:test"), assert = require("node:assert/strict");
const InGame = require("../web/tas/ingame.js"), SimHost = require("../web/tas/simhost.js");

test("the console command has the run's file, in quotes when the name needs them", () => {
  assert.equal(InGame.command("surf_run-fun-edit-39028.hltas"), "bxt_tas_loadscript surf_run-fun-edit-39028.hltas");
  assert.equal(InGame.command("surf_a-edit (1).hltas"), 'bxt_tas_loadscript "surf_a-edit (1).hltas"');
});

test("the guide names the map, the file and the time, and says when a run doesn't finish or needs the server", () => {
  const done = InGame.html({ map: "surf_a", file: "surf_a-edit-39028.hltas", time: "39.028", server: [] });
  for (const s of ["speedrun.eu/maps/surf_a/download", "surf_a.bsp", "<code>bxt_tas_loadscript surf_a-edit-39028.hltas</code>", "<b>39.028</b>", "VAC ban"]) assert.ok(done.includes(s), s);
  assert.ok(!done.includes("doesn't finish") && !done.includes("Surf Gateway's server. If"));
  const open = InGame.html({ map: "surf_a", file: "surf_a-edit.hltas", time: null, server: ["launch pads", "automatic bunny hops"] });
  assert.ok(open.includes("doesn't finish") && open.includes("launch pads and automatic bunny hops"));
  assert.ok(!InGame.html({ map: "<img>", file: "<img>.hltas", time: null }).includes("<img>"));
});

test("what only the server plays is read from the map's entities", () => {
  const pack = (text, env = {}) => {
    const ents = Buffer.from(text, "latin1"), bsp = Buffer.alloc(124 + ents.length), before = Buffer.alloc(7);
    bsp.writeInt32LE(30, 0); bsp.writeInt32LE(124, 4); bsp.writeInt32LE(ents.length, 8); ents.copy(bsp, 124);
    return [{ env, files: [{ name: "map.bsp", offset: 7, size: bsp.length }] }, new Uint8Array(Buffer.concat([before, bsp]))];
  };
  const parts = (...a) => SimHost.serverParts(...pack(...a));
  assert.deepEqual(parts('{\n"classname" "worldspawn"\n}\n{\n"classname" "trigger_teleport"\n"target" "a"\n}\n'), []);
  assert.deepEqual(parts('{\n"classname" "trigger_teleport"\n"landmark" "lm"\n}\n'), ["teleports that keep your speed"]);
  assert.deepEqual(parts("{}", { SURF_KEEPV_TELE: "x" }), ["teleports that keep your speed"]);
  assert.deepEqual(parts('{\n"classname" "trigger_multiple"\n"targetname" "sg_autobhopzone"\n"message" "900"\n}\n{\n"targetname" "bhop_alwayson"\n}'), ["launch pads", "automatic bunny hops"]);
  assert.deepEqual(parts('{\n"classname" "trigger_multiple"\n"targetname" "sg_autobhopzone"\n}'), []);       // no launch speed: a plain zone
  assert.deepEqual(SimHost.serverParts({ game: "css", files: [] }, new Uint8Array(0)), []);
});

# web/play/: playtest a map in the browser

Open a compiled `.bsp` and surf it with the game's movement, without starting the game. Everything runs in the page:
the map is read from your disk by the browser and nothing is uploaded. It is online at [mapping.surfcompare.app](https://mapping.surfcompare.app). On your own computer: run `python -I serve.py`, then open `http://127.0.0.1:8790/play/`.

## Using it

- **Open a folder** (Chrome, Edge) with your build output, or one laid out like `cstrike`. The newest map opens; the page
  sees a new compile within 2 s and `L` loads it, keeping your place and your savelocs. Models, sky, `.wad` textures and
  external clip `.bsp` files come from the same folder, by path or else by name; what is missing is listed.
- **Open a .bsp or .zip**, or drop files or a folder on the page. A `.zip` holds a map with its models, sky and clip files. Chrome refuses to pick folders under `Program Files`.
- `Play full screen` also hands the page Ctrl+W, so duck on Ctrl can't close the tab.


| Key | |
|---|---|
| W A S D, mouse, Space / wheel, Shift / Ctrl | move, look, jump, duck |
| F / E | save the position / load it (hold E: wait there until you let go) |
| Z / X | the saveloc before / after |
| R / B | restart / make this place the restart |
| Q (hold) | rewind, up to 5 minutes |
| G, V, L | slow motion, noclip, reload the map |
| N | mark this spot as a problem; the menu lists them to write what is wrong, and plays the 3 s before it |
| I, M | inspect the surface in the middle of the picture; measure from one to another |
| C | show what is solid, invisible walls too (blue), and teleports from a file of their own (red) |
| [ and ] | mouse slower / faster |

All can be changed in the menu (Esc). Savelocs, keys, settings and zones you set are kept in the browser, savelocs per map.
A time is from leaving the start zone to touching the finish (`zone_start` / `zone_end`, or a `counter_start` /
`counter_off` timer; else set both where you stand). Loading, rewinding or noclip makes it a practice time.

- **Best run**: the fastest run without loads is kept per map, with a ghost, its line (a setting) and the live
  difference at the same place on the way. It stays after a new compile, so a change to the map can be compared.
- **Rampbugs** are caught as they happen, flagged red in the map and listed in the menu, the same place once. "Watch" plays the
  3 s before one and the second after it, exactly as they were; "Try it" starts you there; "Copy as text" and "Save as a file"
  (`<map>_rampbugs.json`, with `views` as below and each clip's inputs) hand them on. Up to 300 a map are kept in the browser. Three kinds:
  - *Edge*: something sticks out of the ramp surfed, by up to 16 units: a seam between two brushes, a lip, a corner of a clip hull. Fix it in the map.
  - *Dead stop on a smooth ramp*: the game's own. A player within about 0.0001 units of the ramp can be taken to hit it twice in a tick,
    and the game then sets the speed to 0. It can happen on any ramp, more often far from the map's origin, where positions are coarser.
  - *Stuck in the ramp*.

  Walls, bends and bad boardings are no rampbugs and are left out. What it missed, mark with N: the clip is kept there too.
- **Marked spots** keep the position, view, speed, run time and the surface looked at. "Copy as text" and "Save as a file"
  (`<map>_spots.json`; `views` in it is a list of `[name, eye, yaw, pitch]`) hand them on. "Go there" loads the position.
- **Inspect** gives the texture or model, its slope and whether that is a surf or a walkable one, and what is solid there:
  a drawn ramp and its invisible clip can differ, or there may be none.
- **A planned line**: `<map>_route.json` (with or without `surf_`) beside the map, `[[x, y, z, ...], ...]` or
  `{"line": [...]}`, is drawn in yellow with the "Lines" setting.
- **Show frame times** (a setting): the time between pictures, the page's own work on one, and how long an input waited
  until the picture with it was handed to the browser. The screen's own delay comes on top and can't be measured here.

## How it works

| File | |
|---|---|
| `play_sim.js`, `play_sim.wasm` | the movement core (`sim/src/web/play_web.c`), built by `sim/build.sh play` and copied here |
| `sim.js` | that module as an object: step, peek, save, load |
| `game.js` | the clock, inputs, timer, savelocs, rewind |
| `bsp.js`, `studio.js` | the map (triangles, textures, lightmaps, entities) and its models |
| `bugs.js` | what counts as a rampbug, from what the core says the last move ran into (`sim/src/web/play_log.h`) |
| `solid.js` | the faces of the clip hulls: what is solid |
| `world.js` | drawing (three.js) |
| `files.js`, `main.js`, `index.html` | reading folders, files and `.zip`s; keys, menu, numbers on the screen |

**The physics is always 131.5 fps**, whatever the screen draws: ticks of 7.605 ms, sent as 7 or 8 whole ms like the game
does. Each key and mouse move keeps the time it happened at and is played in the tick it belongs to, so the same inputs
give the same run byte for byte at 30, 144 or 360 Hz. A picture shows the last tick plus the started one, worked
out on a copy, so drawing adds no tick of delay.

It is the TAS simulator's core with the same settings; it has no hlstrafe, so it is small and opens at once.
`sv_maxvelocity` starts at 8000, not the 2000 of most maps on the servers; the menu changes it.

## Not like the game

- Doors, trains and rotating parts stand still. A trigger whose volume is an external `.bsp` works when it is a
  `trigger_teleport`; other kinds do nothing. The page says so for
  a map that has them.
- "Hold jump to hop" jumps on the tick after each landing. It can be turned off.
- Lightmaps are drawn as compiled: no animated light styles, no dynamic lights, no water waves or fog.

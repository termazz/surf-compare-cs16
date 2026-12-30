# How it works

```
speedrun.eu        pipeline/ (Python)                                      web/ (browser)

records page  ->   sg.py    -> list of runs
demos         ->   demo.py  -> align.py (timer) -> track.py  -> runs/*.bin  -> lines, gates, stats
map zip       ->   bspmesh.py (+ studio.py, textures.py)     -> mesh.bin    -> the map
```

`pipeline/build_map.py` runs all of it for one map. The result is static files, so a site only has to serve `web/` and `data/`.

## Where the data comes from

Surf Gateway has no API, so the pipeline reads the pages and files a visitor's browser would.

| What | URL | What is used | Kept as |
|---|---|---|---|
| Leaderboard | `speedrun.eu/maps/<map>/records` | page 1, main course: rank, player, time, date, demo id | `cache/<map>/records.html` |
| Demo | `speedrun.eu/demos/<id>/download` | position, view angles, buttons and length of each frame | `cache/<map>/demos/<id>.dem` |
| Map | `speedrun.eu/maps/<map>/download` | the `.bsp`, and the models the map uses | `cache/<map>/map.zip`, `<map>.bsp` |

Studio models that aren't in the zip come from the game server's own download host. Each file is downloaded once and kept. When
Surf Gateway answers "slow down" (429 or 503), the build stops, and the batch tools wait and then space their requests; `--gap S` spaces
them from the start. Ask Surf Gateway's admins before crawling many maps.

The demos are recorded by the server at the run's own tick rate (about 131 fps). Positions match a replay of the run to about 0.02 units.
The velocity stored in them is unreliable, so speed is always computed from the positions.

## The steps

### 1. Leaderboard and downloads (`pipeline/sg.py`)
Parses the records table into runs (a run with no demo link is skipped). It fetches demos and the map through the
cached `fetch()`.

### 2. Reading demos (`pipeline/demo.py`)
A reader for GoldSrc HLDEMO (protocol 5). It takes the map name and, per frame, the origin, view angles, on-ground
flag, buttons and the frame's length in ms. Other frame types are skipped. Malformed or truncated files raise a clean
error, and one bad demo never stops a map build.

### 3. Finding each run's timer start (`pipeline/align.py`)
The official time says how long a run took, but not where in the demo the timer started. The demo starts a varying
time before the run and keeps recording about 2 s after it (1.9–2.1 s seen). Times at a single gate are only as good
as this start. Times between two gates never depend on it. Four methods; the first that fits a run wins:

1. **Timer zones in the map file (Surf Gateway's newer maps, e.g. surf_boreas_b3).** The map holds
   `trigger_multiple` brushes named `zone_start` and `zone_end`. The finish is the first frame the player's box
   (32 × 32 × 72 units, 36 ducked) touches `zone_end`; at surf speed that is exact to a frame. The start is that
   frame minus the official time. The start zone can't give it directly: players strafe inside it, and on boreas
   neither its first touch (2–114 ms late) nor its last (23–117 ms early) is the start. It is the check instead: a
   run only counts if its start falls within 0.15 s of a touch of `zone_start`. Works for each run alone.

2. **Start zone (most maps): aligned across the runs.** Every run crosses the same start and finish trigger faces,
   which are axis-aligned boxes. The tool finds the two planes that make every run's start → finish crossing take
   exactly its official time. Each run's start crossing is then its timer start. It needs at least 3 runs and a
   tight fit. Checked against the real trigger touches: every run within **13 ms**.
3. **Start button (e.g. surf_nfsdrag).** The timer starts when the player presses use on the start button. The
   buttons (`func_button`) come from the map file. A press counts when the player is within 64 units of the button's
   box (padded 1 unit, as the engine does) and looking at it, the same check the game uses. Some buttons restart the
   timer on every press and some ignore later presses, so for each map the tool picks the first or the last press,
   whichever makes start press → stop press match the official times. The check: distance
   from the player's origin to the padded box ≤ 64, and the game's view test (`CBasePlayer::PlayerUse`): the line from
   the eye (17 units up, 12 ducked) to the button box, shortened to the box's nearest side, within acos 0.7 of the
   view. The timer is the plain sum of frame times from the start press to the stop press.
   The demo's origin is the client's and can be a few tenths of a unit off the server's, so a press right at the edge
   (within 1 unit of the reach or 0.02 of the view limit) may or may not have counted. For each run the tool takes
   the start and stop presses, counting or skipping those edge presses, whose time between them is the official time
   (posted to 0.01 s). Then start and stop sit on the exact frames ("start-button press (exact frame)"). On nfsdrag
   this finds 10 of 11 runs.
4. **Fallback: from the demo's end.** Start = demo end − official time − 2.04 s, good to about ±0.15 s.

`runs.json` records which method each map and run used, and the viewer says so ("aligned" or "estimated").

**The TAS is timed the same way** (`align.time_run`). Once the Surf Gateway runs have fixed the map's start and finish
(the two planes, or the start button and its first/last press rule), the TAS gets its timer start from them: the
last start crossing before its first finish crossing. Crossings far from where the human runs crossed don't count,
because a plane is infinite. The measured time is checked against `time_ms`; a gap over 50 ms is flagged in the build
log and in the viewer. On two known runs it measured 22.214 s for 22.207 and 25.796 s for
25.795. If the map's runs give no timer, the TAS is skipped, not guessed.

### 4. Movement state: ramps, keys (`pipeline/contact.py`)
- **Touching a surface.** In the air a player falls with exactly gravity, 800 u/s². A ramp pushes back, so the
  vertical acceleration from the positions departs from −800. This was checked against a TAS log's exact game
  velocities: 752 of 755 contact frames found, 6 false. Free-air noise is about 3 u/s², while contact is 300–4000.
  Surf Gateway demos split just as cleanly.
- **Which face.** The nearest map face the player's box reaches, whose projection covers the player. The game
  collides with the compiler's expanded clip hull, so on slopes the player's centre sits about 23.5 u from the drawn
  face, inside the plain 32×32×72 box. That face's normal orients the ramp strip. A face steeper than a floor
  (normal z < 0.9) counts as a ramp or wall, even where the demo says "on ground": demos set that flag at curved ramp
  bottoms while the player keeps surfing at full speed. Ramps that are studio models or clip brushes have no face;
  there, and in boost pads, contact is flagged without a face and counts as air.
- **Keys** come from the demo's buttons: left, right, forward, back, jump, duck.
- **Crouching.** The player is drawn as the game's hull: 32×32×72 u, or 36 u tall crouched. Which one is worked out
  from the engine's duck rules: a duck press in the air shrinks the hull at once; on the ground only after the key is
  held 0.4 s (a shorter tap lifts the player 18 u instead, the duck-tap); releasing stands up. The demo's own view
  height only copies the duck key, so it can't tell. Surfers crouch almost only in the air, so this differs from
  "key held" on just 0.1% of frames. Not modelled: a ceiling stopping the player from standing up.

### 5. Run tracks (`pipeline/track.py`)
Turns each run into a small binary file: 12 float32 values per frame (`t, x, y, z, yaw, pitch, speed, vz, flags,
nx, ny, nz`, 48 bytes, about 6 KB per second). `flags` holds the contact and key bits above; `nx ny nz` is the
touched face's normal. `t` is ms on the run's own timer (0 = timer start). Speeds are computed from positions,
across teleports too. It also fixes the odd frozen frame and marks teleports (jumps over 400 units). It keeps 0.3 s
before the start and after the finish.

### 6. The map mesh (`pipeline/bspmesh.py`)
Reads the BSP's faces and triangulates them, facing the way the map's own planes say. To keep the view readable, it
keeps only what the route can see:
- the map's own visibility data (PVS) from the areas the runs pass through;
- only faces that face a point of the route within 2000 units.

The viewer draws faces from the front only, so from outside a room its near walls disappear and the lines inside
stay visible. Faces are tagged solid, water, see-through entity (triggers, invisible or translucent walls) or boost
(`trigger_push`), each drawn differently. Crease edges are drawn as lines.

### 7. The viewer (`web/`)
Static files only; it reads `data/`. `web/core.js` holds the logic and is tested in Node without a browser. `web/app.js`
handles the 3D scene (three.js, vendored, MIT) and the interface.
- **Gates**: a square across the run's direction at the clicked spot. A run counts when it passes through the square
  (if it passes several times, the pass nearest the centre counts). The time is interpolated between frames.
- **Graphs**: every run is matched to the fastest selected run by distance along that run's line. Matching only
  moves forward, has a direction check, and searches further ahead when a run cuts a corner. Stretches where a run
  is more than 300 units off that line (another route) are left out.
- **Stats** (`runStats` in `core.js`) cover any time window: the whole run (timer start to finish) and every segment between gates,
  counting frames by their overlap with the window.
  - distance: the 3D path, teleports excluded; 1 u ≈ 2.54 cm.
  - average speed: horizontal, weighted by time.
  - sync: of the air frames where the view turns, the share holding only the matching key (A while turning left,
    D while turning right). Ramp and ground frames don't count.
- **Ramp by ramp** (`web/ramps.js`): the ramps of the "against" run, found from its contact with steep faces (touches under
  0.25 s apart are one ramp, under 0.05 s in all none). A stretch goes from halfway through the flight before a ramp to halfway
  through the flight after it. The other run is timed where it crosses the plane square to the first one's travel there, so the
  gaps add up to the gap at the finish. Where it takes another route (over 1000 u away), the ramps in between are one row.
- **Energy** (the "now" table, the follow bar) is shown as a speed: √(3D speed² + 1600 · (z −
  the map's lowest point)). Speed and height trade 1:1 in it, so a frictionless slide keeps it constant and a drop shows
  what a run lost or gained. Speed is horizontal; 3D adds vz.

## Showing a TAS

A tool-assisted run can be drawn as an extra white line. List it in `tas.json` (git-ignored; see `tas.example.json`) or give its file in "+ add map":

```json
{"surf_ancientmemories": {"file": "/path/to/run.bin", "time_ms": 22207, "label": "TAS"}}
```

The file is a log of the run with 108 bytes per frame (`REC` in `pipeline/tas.py`). Its timer start is found from the map's other runs, or given as
`t0_ms`: the length of the frames before the start. Without either, the run is left out.

## Files

```
cache/<map>/                       downloads: records.html, map.zip, <map>.bsp, demos/<id>.dem
data/index.json                    the built maps
data/<map>/runs.json               the runs: leaderboard info, and how each timer start was found
data/<map>/runs/<demo id>.bin      one track per run (tas.bin = the TAS)
data/<map>/mesh.bin, edges.bin     the map: triangles and crease lines
data/<map>/tex.json, tex.bin, tex/ the map's textures
```

`cache/` and `data/` are git-ignored: they hold other people's maps and runs.

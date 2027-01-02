# TAS editor

Edit a tool-assisted run (a Bunnymod XT `.hltas` script) segment by segment in the browser. A WebAssembly copy of the game's movement
(`sim/`) replays it in about 0.1 s, and the result shows on the map as a run like the others: gates, stats, graphs, chase camera.

It is a work in progress.
Much of it is ported from the author's own desktop TAS tools, "surf-tas", and their run editor, "the companion". Those aren't public; the
code names them where it follows them.

## Try it

```
python -I pipeline/build_map.py surf_boreas_b3 --top 5
python -I pipeline/tas_sg.py surf_boreas_b3
python -I serve.py
```

Then open `http://127.0.0.1:8790/#map=surf_boreas_b3&edit`. The first run takes a second or two, because it builds the strafe tables; after that an
edit re-simulates in under 0.1 s.

## Map packs

The editor needs a pack for each map. `pipeline/tas_sg.py` makes one from what the viewer already has: the map's spawn
point, the timer zones the viewer found (`runs.json` align), the WR's top speed (sv_maxvelocity 2000, 3500 or 8000),
its teleports matched to the map's teleport destinations (stages, keep-speed ones), the studio models, and a starter.

    python -I pipeline/tas_sg.py --all                      every built map without its own pack
    python -I pipeline/batch.py --from-game --slim --tas-sg  build the viewer data and the packs for every map in
                                                             your game folders that Surf Gateway lists

A pack made from hand-written settings (`pipeline/tas_pack.py`) is never replaced. Compared with those on 9 maps, the spawn, speed cap and
teleports match on all, the end zone and timer on 7. Not known from this data: server clips, landmark teleports,
launch pads, conveyors, skate gravity. On a map that starts with a button the editor times from the first move;
on a map where the viewer found no timer, the end is a slab the hull touches where the best runs were at their
official time, across their direction of travel (estimated), and the editor times from the first move.

Estimated zones are checked against the real runs without the sim (`pipeline/zone_check.py`): each of the best
runs' tracks is timed through the pack's zones the way the sim times a script, and compared with its official time.
A map is ok when every run is within 15 ms, "bias" when they agree but are all off by the same amount, else bad.

    python -I pipeline/zone_check.py --data data             report in data/zone_check.json

## What it does

- The panel has four tabs: Edit (the picked segment's card, and under it the segment list, which folds away under its title, remembered), Optimize, Files (save, open, link,
  downloads, how to play them) and Keys. Until the first edit, Edit opens with where to start.
- The table at the top of the panel, in sight while it scrolls: the edited run's speed, energy, 3D speed, height and vertical speed now, and the
  differences to the WR and to one more run (when one is picked under "compare"). Each is
  read where that run passed the same place, with how far ahead or behind the TAS is there; where it never came within
  600 u, the same moment is compared and no time is given.
- The lines (`lines.js`): your run is pink, the picked segment yellow with "start" and "end" labels, and both are thick and
  white wherever the run touches a ramp. A small white bead marks where each segment starts. The thin line is the run to compare with.
- "line color: speed" (Edit tab, off by default) colors the edited run by the speed it gains and loses (`../gains.js`):
  green = strafing as well as possible, grey = nothing gained, red = speed lost. It goes by energy, so falling and climbing
  don't count. A red number is the speed (u/s) one hit cost: a bad board, a wall, a scraped ramp (10 or more, the 25 worst).
  The picked segment keeps these colors inside a yellow edge; ramps are then only the thicker parts.
- Segments: one BXT bulk, or a run of frame-by-frame keys. Click a segment
  to jump there. "pick current" picks the segment at the playback position.
- Constant yaw speed holds one key (its side) while the view turns at a steady rate, to the left or to the right: a curved ramp
  is ridden with the key that pushes into it held and the view turning along with the ramp, often away from that key. Bending
  changes only the turn, through 0 too; L / R change the key. In the script a turn away from the key is a rate below 0
  (`s41 ... -12`). Bunnymod XT doesn't take those, so on CS 1.6 maps the downloaded .hltas has such a segment as frames with
  keys and yaws; the edit itself (link, saves) keeps it as it is.
- Smooth accel (key 8) is max accel with a view that turns evenly. Max accel's view jumps at every change of side and every
  corner of a curved ramp; this one looks ahead and goes evenly through the middle (`s6x`, `sim/src/ease.h`). It bends like max accel + offset. The slider goes from 0 ms
  (fastest, the same as max accel) to 200 ms (smoothest); 60 to start with, then the last one set. On a change of sides the key changes about that much later.
  On CS 1.6 (surf_demise, pieces of 3.7 s steered along one run) 60 ms took the jerky frames from about 20 - 45 to 0 - 3 and cost
  mostly 10 - 50 ms. Bunnymod XT has no such strafe, so on CS 1.6 maps the downloaded .hltas has it as frames with keys and yaws, as above.
- For a segment: type (max accel, smooth accel, max angle, max decel, alternate, constant yaw speed, max accel + offset, none) with
  its side (and the number of a yaw or a yaw speed; two sliders for an alternate: frames per side, and the turn as a share of
  the best one); split at the playhead, or at the board: right after its first frame on a ramp; join with the next segment;
  delete; delete after; toggles for bunny hop, jump, ducktap, duck before collision and hold +jump.
- Duck before collision (key V): the segment ducks by itself, in the air, only where that gets past something, and stands up after it. On CS 1.6 maps
  it is Bunnymod XT's.
- "find the best board" on a segment's card (or a range's): finds the strafes that take the most speed and height onto a ramp,
  then rides it (`opt_board.js`). Nothing to set up: no gate, no goal, and the segment doesn't have to board yet. Which ramp:
  the one the segment touches already, else the one closest to its end, not the one it starts on. The WR tells which slopes are ramps and shows the search a way around corners; far from its line, the map's own steep
  faces decide. The ramp is marked on the map. "choose the ramp" next to it: click another one, for the picked segment, until
  you take the mark off. It keeps as much of the start of the segment as is good, rides on to the end of the ramp it is on, then
  flies one to three strafes (up to five where the way bends). Every piece it writes, the ride too, is a max accel + offset
  segment, so you can bend, split and drag it. It is one edit. It ducks where the picked segments duck: ducking is your choice,
  so duck a segment (F) first where the way needs it. The search goes on until two rounds from scratch find nothing better, at
  most 30 s; "stop" takes the best so far. The script's last segment gets longer when the ramp is further. A segment in the
  middle keeps its length (the note says when that is too short), and what follows it is flown as it was written, from the new
  place. For a certain time or line at a gate, use the optimizer. A line that hits something on its way, or loses over a
  quarter of its speed on the ramp, isn't written in. If the run hits something or falls later in the segment, the note says at
  which frame.
- A run that falls and is teleported back (or dies) says so in red under the time, with the moment, a "show" button and a mark on
  the map. A stage's own teleport isn't a fall.
- On the map: left-drag the picked segment to make it longer or shorter. Its end slides along
  the path the segment would take if it went on, also past the end of the run; where that path runs away from the camera,
  2 px of travel are one frame (Shift: 10 px). Right-drag to bend it, towards the cyan (left) or
  orange (right) arrow drawn at the segment. The sim plays the change while you drag: a yellow line, thick
  and white where it touches a ramp, with "lands" and the frame at each landing up to the first one after the segment.
  The right button does nothing else here: it adds no gates and doesn't move the camera.
- Keys (`edit_keys.js`): 1-8 / 0 types, Q E L R C sides (Q / E = frames per side on an alternate; a new one starts with the frames per side and turn last set on one),
  F T U H V K toggles, B split, N split at board, J join with the next, Del / Shift+Del, , . bend 0.1° (Shift 1°), Z / Y undo / redo.
  With no segment picked, the keys fly the camera as before.
- The camera never follows the run here: it starts behind the run, and then only you move it. A click on the line moves the
  player there, not the camera (it also ends a chase picked in the camera menu). Only the edited line can be clicked, within
  20 px, not the runs it's compared with.
- Over the view there is only what the last edit, drag or key did, and the pressed keys (hidden with their × or the keys
  button under the view, remembered).
- The line is drawn from the script's first editable frame, however long before the timer it is, and the playback bar reaches
  back to there. When an edit moves the timer's start, the player stays at its frame.
- Ranges: Shift / Ctrl + click a second segment (in the list or on the line) selects every segment between; J joins
  them into one, Del deletes them (one edit each), Esc goes back to one segment.
- Your Steam account (`cloud.js`, on the public site): "Sign in with Steam" at the top of the panel, and every branch and every save goes to your
  account about a second after each edit, with the start script it was made on. Runs that were in the browser before go up at the first sign-in. Sign in with another browser, or
  with the editor on your own computer, and they are there. This browser keeps everything too: without a connection the line at the top says so, and what waited is sent later. A
  branch changed on two devices becomes two: yours gets "(this browser)" behind its name. Files tab, "bring back": how the branch was earlier (every 5 minutes of
  work for a day, then one a day for 90 days, and always from before many edits went at once), and what you deleted, each as a new branch. Signing out leaves the runs in the browser.
- On the public site, who isn't signed in is asked once to do so, over the view, when there is something worth keeping: a run with ten edits, a save, or a download. "not now" is
  for 30 days. The site also counts the browsers that open the editor and that make an edit, as sums per day (`cloud.js` `count`); `privacy.html` says what is kept.
- Branches (`branches.js`): named versions of your run on a map, at the top of the Edit tab. "new" copies the one you are editing and
  goes on in the copy; the list switches between them. The browser keeps every branch as you edit, also when the page is closed (up
  to 30 a map; what was undone isn't kept). Pick one under "compare" to see it as an orange line and in the table. A link still holds the edits
  of one branch: opened by someone else, or later on, its edits come in as a branch of their own ("from link") and replace nothing.
- An A/B test ("try a change"), for a small change: B is a copy of the run to change, and A, the run as it was, stays on the map as the orange line. The card has both times,
  and the table at the top compares them at the player. Click A or B to change that one. "keep B" puts it in A's place; "keep A"
  drops B, and redo (Y) brings its edits back. The test is still there after a reload.
- Undo and redo (Z / Y, or Ctrl+Z / Ctrl+Y), and start over.
- Files tab, "open an .hltas file" (or drop it on the page): goes on from that script. It joins "start from", and this browser
  keeps the last 5 per map. A link to edits on it works only in this browser.
- Start from: the starter (default) or the banked best. It is at the top of the Edit tab; switching saves
  unsaved edits first (Files tab).
  Frames before the spawn wait ends (112 on boreas) are never edited.
- Runs: "TAS edit" (pink) is the current script. The time
  next to it as "last edit" is the difference to the run before the last change.
  The time runs from leaving the start zone (the frame after the last touching it, moved by the pack's `start_shift`) to the frame that enters the finish trigger, on the game's
  whole-ms frames.
- The link holds the edits (`&ops=`, base64 JSON of the edit list), not the script, so a link only works with the
  same start script. Save keeps named edit lists in this browser (IndexedDB), and in your account when you are signed in. ⇩ .hltas downloads the edited script.

## Optimizer

The optimizer is a panel beside the map, next to the editing tools, which keep working with it open. O (or "optimize" beside the tabs) opens and
closes it; without a gate, the next click on the line then places one. Shift+O starts the search, or stops it. In a window of 1150 px or less it
covers the side panel instead, on a phone it is under the map. Closed, a search goes on, and the button shows its time.

It searches from the earliest segment you picked to the gate, everything in between included (without a
gate: the picked segments). That part is lit in the Edit tab's list, and on the map the rest of the line steps back. What is seldom changed (the
method, the price of energy, threads, rules) is folded into one line that says how it is set. It runs CMA-ES
on a pool of sim workers (`opt_pool.js`: one per core but one, at most 8), each candidate played from a snapshot at the
stretch's first frame. About 300 candidates a second on boreas with one worker in node.

- Modes: **curve** (the default) writes the stretch as keys-only frames from the run's own records and searches a
  smooth yaw curve (a knot every 10 frames) and where each A / D run starts; "move duck" and "move jump presses" free
  those too. **numbers** keeps each segment's BXT type and tunes its numbers and boundaries: the mode for bunny hop and
  ducktap stretches, picked by itself when the run really hops, ducktaps or ducks to land there.
- Goals: time + energy (net, the default), time, speed, energy, the most vertical speed and the least.
  Net prices 1 u/s of energy at this run's own rate (`opt_rate.js`), or at the WR's rate at that place while the run doesn't
  finish yet; the settings show the value and where it is from, and you can type another. Of two equally fast lines the one with more energy wins.
- The gate (`opt_gates.js`), as in the TAS companion: "+ gate", then click the line where it should stand; sizes S (a ducked player), M and L.
  There is one; "move" and a click on the line puts it elsewhere, with its size and turn.
  On the map, drag an edge or a corner to resize it (the opposite side stays). Click it to pick it (white; a new one is); then drag inside it to
  move it in its own plane; the wheel over it turns it by 5°, Shift + wheel tilts it by 15° (at 90° it lies flat), Del removes it, Esc cancels
  a drag. One that isn't picked leaves the wheel and drags inside it to the camera. A gate before the picked segment is grey and doesn't count. It is kept per map in this browser, apart from the viewer's own gates,
  which are hidden while the panel is open.
- Limits at the gate: vertical speed, speed and energy, at least and at most. Next to them stand the WR's values and yours where
  each crosses the gate; a click copies one (vertical speed within 30 u/s, speed and energy at most 50 below). A line outside them never beats
  one inside. "clear" removes them all, the × in a row those of that row. They belong to the place where the part ends: when you move or
  remove the gate they are cleared ("bring back" undoes that); resizing, turning or tilting it keeps them. When none inside is found, the closest are shown and say so.
- While it searches, the best try so far is on the map in green (red while it is outside the limits or misses the gate), with its time and
  speeds at the gate in the panel, under those of the run as it is. "stop" keeps the best so far, and nothing is written into the script until "apply".
- A line that falls after the gate (within 60 frames of the part's end) doesn't count, unless your run falls there too, as one that is still being
  made mostly does. Then what comes after the gate is left out for both.
- Each result changes only the frames up to the one it crosses
  the gate in; the frames after that stay as they were (checked: the cut result flies the same up to the gate).
- The rest is steered (always): the frames after the gate keep their keys, but their yaws turn with the new
  travel (hlsim's rel mode: `sim_run_rel`), then are written back as plain yaws
  (one `set_yaws` op in the same edit) and the whole run is played plain.
- **Smooth turns** ("view", curve mode; off by default): the view turns as a hand on a mouse does. Its turn speeds up or
  slows down by at most 6000 °/s² (five recorded player runs stay under 3800 to 7700 °/s² for 99 % of the time), and that changes over at least 0.12 s,
  so there are no snaps at side changes and no trembling on ramps. Every candidate is moved to the nearest view that keeps this
  (`opt_curve.js` `soften`), then flown, so a result is smooth up to the gate; right after the gate the view may jump until the next part is
  done too. A smooth result beats a jerky run even when it is slower.
- The time is 10 s to 10 min (default 1 min), and it stops early after 12 restarts with no gain unless that is unticked.
- Stretches over 250 frames get a note: they optimize poorly (many knobs for the same time).
- Up to 3 results: the best line, and the best of those that go another way (more than 16 u away somewhere). One table has the run as it is on top and under it
  each result's gain, time, vertical speed, speed and energy at the gate (the difference to your run when you point at a number; red: outside the limits). When nothing is better, the best try is shown the same way, also on the map.
- They are played whole by the editor's sim and drawn as dashed lines with their whole-run times; apply writes
  one (one edit, one undo). A keys-only script does not steer: a change upstream can send the frames after the stretch
  off the ramp, and the whole-run time then says "no finish".

| file | what |
|---|---|
| `hlsim_web.js/.wasm` | built by `sim/build.sh web` (test_tas_pack checks they match a fresh build) |
| `simhost.js` | loads a pack into the module, runs a script |
| `worker.js` | runs the sim off the page's thread |
| `script.js` | the .hltas model and every edit: checked op by op against the desktop editor's |
| `track.js` | sim frames to a viewer track, the same bytes as `pipeline/track.py` |
| `lines.js` | the lines on the map and the "same place" comparison |
| `branches.js` | the branches: what a page opens with, A/B pairs, and where the browser keeps them |
| `cloud.js`, `signed_in.html` | the runs in a Steam account; the end of its sign-in on your own computer |
| `edit_keys.js` | keys and drags as edits |
| `opt_score.js`, `opt_eval.js` | the optimizer's judge and cost, run where the candidate played |
| `opt_pool.js`, `cmaes.js` | the sim workers; CMA-ES with restarts |
| `opt_curve.js`, `opt_numbers.js` | the two modes |
| `opt_rate.js` | the price of energy for the net goal |
| `opt_gates.js` | the optimizer's gate, the part it ends, the limits copied from another run |
| `opt_run.js` | one optimizer run |
| `opt_board.js` | "find the best board": its search, and how a candidate is flown and judged |
| `../../pipeline/tas_sg.py` | a pack from Surf Gateway's data alone |
| `../../pipeline/zone_check.py` | estimated timer zones timed against the real runs |
| `ingame.js` | the guide to playing a run in the game |
| `demo.js` | a .dem of the sim's run from the map's demo template (`data/<map>/demohead.dem`) |
| `editor.js` | the panel and its wiring into `app.js` |

## Playing a run in the game

The guide for players is in the editor: "show me how, step by step" in the Files tab, which also opens by itself after a browser's first .hltas
download. `ingame.js` writes it with the run's own map, file name and console command. It names what the map has that only Surf Gateway's
server plays (`SimHost.serverParts`: teleports that keep the speed, launch pads, automatic bunny hops), because a run that uses those goes
another way in the player's own game.

What the guide leans on: Bunnymod XT opens the script from the folder of hl.exe, runs its `load_command` (cheats on, the map, the server's settings), sets
cl_forwardspeed, cl_backspeed and cl_sidespeed itself while it plays, and gives the mouse back at the end. The game saves those speeds when it closes, so
the download ends with one more frame that puts them back to 400 (`Script.putBack`); a game closed in the middle of a run still saves wrong ones.

Checked in the game (30 December 2026, Steam's `steam_legacy` version, engine build 8684, Bunnymod XT of 6 April 2024 and not the newest, no settings of our own): the
game started first and Injector.exe after it, and a surf_demise_b1 run made in the editor flew as in the simulator on all 5319 frames, with no difference in
position. Not tried: Steam's current version, and typing the command by hand (a config ran it).

## Watching a run in plain CS (experimental)

**⇩ .dem** writes a demo of the sim's run (to 2 s past the finish) that plays in Counter-Strike 1.6 with
`playdemo`, no Bunnymod XT. Surf Gateway's demos are written by the server, not recorded by a client: after the
LOADING segment, each game frame is a client buffer, a ClientData frame (origin, view angles) and a network message
whose entity data never changes, so the view comes from those frames alone. `pipeline/demo_head.py` cuts the best
run's demo to its LOADING segment and one frame group (~30 KB, `build_map.py` writes it); `demo.js` repeats the group
once per sim record with the record's position, angles, velocity, buttons and frame time. It is the sim's path and
view, not a replay of the game: nothing collides, the HUD's speed and timer are whatever the template carries, and
the scoreboard still has the template's player. Checked here by reading the file back (`pipeline/demo.py`); not yet
seen in the game.

## Known limits

- The site's Content-Security-Policy needs `'wasm-unsafe-eval'` in script-src.
- The simulator reserves 384 MB, which may fail on phones.
- The starter script doesn't finish the map: it only gets a run going.

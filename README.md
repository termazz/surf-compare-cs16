# Surf Compare

Tools for Counter-Strike 1.6 surf runs:

- **[Compare runs](#compare-runs)** side by side in the browser, live at **[surfcompare.app](https://surfcompare.app)**
- **[Make a TAS](#make-a-tas)**, a tool-assisted run, in a browser editor with an optimizer
- **[Simulate the game's movement](#simulator)** outside the game, natively and in WebAssembly
- **[Playtest a map](#playtest-a-map)** in the browser, without starting the game

The comparison is the finished part. The rest works but is still changing.

## Compare runs

![Fourteen runs of surf_lowestbidder drawn through the map, with two gates and the splits between them](docs/images/viewer.jpg)

Pick a map and the top runs from its [Surf Gateway](https://speedrun.eu) leaderboard are drawn as lines through the map in 3D.

- **Gates.** Right-click a line to put a gate there. Every run gets its time and speed at that spot, and the splits between gates.
- **Ramp by ramp.** Take two runs and see on which ramps one gains or loses time, with speed, height and line.
- **Synced playback.** Play all runs together, or ride along behind one of them or through the player's eyes.
- **Speed gained and lost.** Color the lines by how well each run strafes and what every bad board costs.
- **Links.** The address holds the map, the runs and the gates, so a comparison can be shared.

Docs: [controls](docs/viewer.md), [how it works](docs/how-it-works.md).

## Make a TAS

![The TAS editor on surf_demise_b1: the strafe settings of one segment, and the ramp it should board](docs/images/tas-editor.jpg)

Build a run segment by segment on the map and see the result at once, next to the record. The editor plays each edit in the simulator.

- **Edit** strafes, jumps and ducks with keys, or by dragging the line.
- **Optimize** a stretch up to a gate.
- **Find the best board** onto the ramp a segment ends closest to: it writes the strafes and the ride as segments you can go on bending.
  It ducks where your segments duck. Through a tight opening it can find nothing, or a poor line: fly the first part
  yourself there and use it from midway. The note says what a line loses.
- **Take it into the game.** Runs are saved as `.hltas` scripts for [Bunnymod XT](https://github.com/YaLTeR/BunnymodXT). The editor has a step-by-step
  guide to playing one in the game (Files tab).

Docs: [TAS editor](web/tas/README.md).

## Simulator

`sim/` plays `.hltas` scripts frame for frame like the game: within 0.0015 units over whole runs on nine maps. Docs: [simulator](sim/README.md).

## Playtest a map

For map makers, at **[mapping.surfcompare.app](https://mapping.surfcompare.app)**: open a compiled `.bsp` in the browser and surf it, with savelocs, rewind, slow motion, a timer and a reload that keeps your place after a
new compile. Docs: [playtest page](web/play/README.md).

## Run it yourself

You need Python 3.10 or newer. numpy is optional: with it, maps show fewer walls that hide the route, and lines lie flat on the ramps.

```
git clone https://github.com/termazz/surf-compare-cs16.git
cd surf-compare-cs16
python -I pipeline/build_map.py surf_ancientmemories --top 5
python -I serve.py
```

Then open http://127.0.0.1:8790/. The first command downloads the leaderboard, the map and five demos from Surf Gateway and builds
the map into `data/`; the downloads are kept in `cache/`. After that, add maps with "+ add map" in the viewer. Use the
name from the map's Surf Gateway address, such as `surf_boreas_b3`.

`serve.py` is for your own computer only. A public site is `web/` and `data/` behind a normal web server.

The other tools start from the same server:

- **Playtest page:** http://127.0.0.1:8790/play/
- **TAS editor:** make the map's editor pack with `python -I pipeline/tas_sg.py surf_ancientmemories`, then open
  http://127.0.0.1:8790/#map=surf_ancientmemories&edit. Your runs are kept in the browser.

The simulator is in the repository already built for the browser (`web/tas/hlsim_web.*`, `web/play/play_sim.*`). To build it from the
source, run `sim/build.sh web` and `sim/build.sh play` with emscripten 7.0.5 ([details](sim/README.md)).

## Folders

| Folder | What |
|---|---|
| `web/` | the viewer, with the TAS editor in `web/tas/` and the playtest page in `web/play/`: plain JavaScript and three.js, no build step |
| `pipeline/` | turns leaderboards, demos and map files into the data the pages read |
| `sim/` | the simulator |
| `tests/` | all tests: `python -I run_tests.py` |

## Limits

- Only the first page of a leaderboard (top 15) and the main course: no stages or bonuses.
- Where a map gives no usable timer start, it is estimated to about ±0.15 s, and the viewer says so. Times between two gates don't depend on it.
- The graphs are approximate where runs take very different routes. Gates are exact.

## Contributing

Bug reports and pull requests are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md). Report security problems as described in [SECURITY.md](SECURITY.md).

## Credits and license

The runs, demos and maps come from [Surf Gateway](https://speedrun.eu) and belong to the players, mappers and servers that made them.
None of them are in this repository.

The movement code is [RL_CS1.6_Surf](https://github.com/Sorrow321/RL_CS1.6_Surf) by Ilya Fedorov (GPLv3), transcribed from
[ReGameDLL_CS](https://github.com/rehlds/ReGameDLL_CS) and [ReHLDS](https://github.com/rehlds/ReHLDS) and changed here. Strafing and the script format are
[hlstrafe and hltas](https://github.com/HLTAS) by Ivan Molodetskikh and Chong Jiang Wei, as in [Bunnymod XT](https://github.com/YaLTeR/BunnymodXT). The
exact maths is from [LLVM](https://llvm.org), the sorting from [Microsoft's STL](https://github.com/microsoft/STL), and the builds for the browser hold parts of
[Emscripten](https://emscripten.org) and [musl](https://musl.libc.org). The 3D view uses [three.js](https://threejs.org).

[GPL v3](LICENSE), as RL_CS1.6_Surf asks of what builds on it. The other parts keep their own licenses: [sim/NOTICE.md](sim/NOTICE.md) lists every one.

A fan project, not affiliated with Valve or Surf Gateway.

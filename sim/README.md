# sim/: hlsim for the browser TAS editor

`hlsim` plays a Bunnymod XT `.hltas` script in a simulation of CS 1.6 movement that matches the game frame for
frame. `NOTICE.md` says where every file comes from and under which licence (GPLv3 overall).
It builds natively (Linux, macOS) and as WebAssembly from the same sources, and the two give byte-identical
results.

```
sim/build.sh            # native: sim/build/native/hlsim (+ unit)
sim/build.sh wasm       # WebAssembly, needs emcc (emsdk): sim/build/wasm/hlsim.js (+ unit.js), run with node
sim/build.sh play       # WebAssembly for the playtest page: sim/build/play/play_sim.* (copy both to web/play/)
```

Usage: `hlsim <map.bsp> <script.hltas> <ref.bin> <out.bin> start=N [models= white= keepout=]`, or
`hlsim <map.bsp> --serve` for many jobs; the map's settings come from `SURF_*` environment variables
(`src/mapcfg.h`; `../pipeline/tas_sg.py` works them out from a map's public data).

`SURF_DOORS=1` lets doors without a name open when the player touches them, as in the game (surf_candle's bhop blocks sink at 150 u/s with the player on
them; checked against a game log). Without it every door stays where the map has it, as in the browser.

The strafe type `s6x` (`s61-------|------|------|0.007605|- 0.5 60|-|40`: an offset, and how smooth in ms) is ours, not Bunnymod XT's: smooth
accel, max accel with a view that turns evenly (`src/ease.h`). It
presses plain A or D, and the editor's .hltas download has it as frames with keys and yaws, which Bunnymod XT plays the same.

## Checks

- `python -I run_tests.py` runs `tests/test_sim.py`: the portability pieces (correctly rounded maths, x86 float to
  integer conversions, MSVC's sort) and native = WebAssembly.
- With game logs, which aren't in the repository: write each map's settings with `tools/make_env.py` (it reads the author's own TAS tools), then
  `SC_SIM_ENVS=<that folder> python -I run_tests.py` also replays each map's script against its game log
  (`tools/golden.py`) and compares the builds on it and on randomly edited copies (`tools/sim_parity.py --fuzz`).
  The game logs are read where they are and never copied.

## Results (Linux x86-64 + emscripten 7.0.5)

| | |
|---|---|
| Game parity, TAS runs of 9 maps (ancientmemories, boreas_b3, lostzone_2, malevolent, nubophobia, princessburglar_b26, quickfizz, src_hades2, twizburglar) | all OK: worst gap 0.0015 u, 0 input mismatches |
| Native vs WebAssembly, the 9 runs + 3,250 randomly edited scripts | byte-identical, every frame |
| Speed (boreas, 5,035 frames from frame 776) | native 1.9 s, WebAssembly (node) 2.8 s, both including the map load |

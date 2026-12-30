# sim/: the TAS simulator (GPLv3)

The browser TAS editor's simulator: `hlsim` plays a Bunnymod XT `.hltas` script frame by frame exactly as the game
does (frame N of the script = frame N of a game log of it), natively and as WebAssembly, from the same sources.

## Where the code comes from

| Path | From | License |
|---|---|---|
| `upstream/` (`bsp.c`, `env.c`, `sim.h`, `surfcore.h`) | RL_CS1.6_Surf, unmodified | GPLv3 |
| `src/core/pm_x87.c`, `src/core/trace_x87.c` | RL_CS1.6_Surf's `pm.c` / `trace.c` (transcribed from [ReGameDLL_CS](https://github.com/rehlds/ReGameDLL_CS) and [ReHLDS](https://github.com/rehlds/ReHLDS)), changed to compute where the game's x87 code does | GPLv3 |
| `src/` (the rest: `hlsim/`, `surf_ext.c`, `keepout.h`, `mapcfg.h`, `core/pstate.h`, `core/ext_models.h`) | the author's own TAS tools (surf-tas, not public) | GPLv3 (this repository) |
| `src/web/play_web.c`, `src/port.h`, `src/ease.h`, `src/smath.cpp`, `src/wasm_env.js`, `src/hlsim/vct_port.cpp`, `build.sh`, `tools/` | written here | GPLv3 (this repository) |
| `../web/tas/hlsim_web.*`, `../web/play/play_sim.*` | built from the sources here by `build.sh web` and `build.sh play`; they hold parts of Emscripten's runtime and of musl and LLVM's C++ library | GPLv3 (this repository); Emscripten MIT or NCSA (`third_party/emscripten/LICENSE`), musl MIT (`third_party/musl/COPYRIGHT`), LLVM Apache-2.0 WITH LLVM-exception (`third_party/llvm-libc/LICENSE.TXT`) |
| `../web/vendor/three.min.js`, `../web/vendor/OrbitControls.js` | [three.js](https://threejs.org) | MIT (`../web/vendor/LICENSE-three.txt`) |
| `third_party/hlstrafe/` | github.com/HLTAS/hlstrafe (Ivan Molodetskikh, Chong Jiang Wei) - see "Changes" | MIT |
| `third_party/hltas/` | github.com/HLTAS/hltas, C++ wrapper | MIT |
| `third_party/llvm-libc/` | LLVM libc's header-only math (llvm-project 5fe0cb26c77f), only the headers sin / cos / atan / atan2 / acos / hypot need | Apache-2.0 WITH LLVM-exception |
| `third_party/msvc-stl/msvc_sort.hpp` | transcribed from microsoft/STL 7581ffdf333e (`std::sort`) | Apache-2.0 WITH LLVM-exception |

GPLv3 covers the whole: the MIT and Apache-2.0-with-LLVM-exception parts are compatible with it and keep their own
notices. ReGameDLL_CS and ReHLDS are reverse-engineered from Valve's game and engine; Counter-Strike and Half-Life
are Valve's trademarks. This project is not affiliated with Valve.

## Changes to the vendored code

- `third_party/hlstrafe/src/{hlstrafe.cpp,vct.cpp,util.hpp}`: every `static_cast<uint16_t>(...)` and
  `static_cast<int>(...)` became `x86cvt::u16(...)` / `x86cvt::s32(...)` (new file `x86_cvt.hpp`), which give an
  x86 build's results for every value, also where C++ leaves the conversion undefined (a negative angle to an
  unsigned 16-bit one). WebAssembly saturates such conversions instead of wrapping; hlstrafe then picked another
  direction than the game. On x86 the results are unchanged (the native build gives the same bytes as before).
- Nothing else: `src/hlsim/vct_port.cpp` swaps `std::sort` for MSVC's and `src/port.h` swaps the libm functions
  without editing the files.

## Why the builds agree with each other and with the game

1. **Maths:** `sin`, `cos`, `atan`, `atan2`, `acos`, `hypot` are LLVM libc's correctly rounded ones in every build
   (`src/smath.cpp`). glibc, musl and MSVC each round some arguments differently (glibc vs correctly rounded: about
   0.1% of arguments).
2. **Sorting:** hlstrafe's direction table ties exactly between some entries; MSVC's `std::sort` decides which one
   BXT picks, so every build uses MSVC's algorithm (`third_party/msvc-stl/msvc_sort.hpp`).
3. **Float to integer:** x86 semantics everywhere (above).
4. **No FMA, no fast-math** (`-ffp-contract=off -fno-fast-math`); the C core already evaluates in double where the
   game's x87 code does.

`tools/sim_parity.py` checks it: the same scripts through two builds must give byte-identical records, and a script
replayed against its own game log must show no input mismatch and no position gap.

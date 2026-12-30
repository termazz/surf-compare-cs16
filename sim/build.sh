#!/usr/bin/env bash
# build.sh - build hlsim natively (Linux / macOS, gcc or clang) and as WebAssembly (emscripten), from the same sources.
#   ./build.sh            native: build/native/hlsim
#   ./build.sh wasm       WebAssembly (needs emcc on PATH): build/wasm/hlsim.js + .wasm (a Node command-line tool)
#   ./build.sh web        WebAssembly library for the page (src/web/hlsim_web.cpp): build/web/hlsim_web.js + .wasm,
#                         a module factory createHlsim() for a Web Worker (and node, for the tests)
#   ./build.sh play       WebAssembly for playing with keyboard and mouse (src/web/play_web.c, no hlstrafe):
#                         build/play/play_sim.js + .wasm, a module factory createPlaySim() for web/play/
# The native and wasm targets also build the unit-test program (tests/unit.cpp): build/<target>/unit
# Float rules (all): no FMA contraction, no fast-math; the C core computes in double where the game's x87 code does
# (src/core/pm_x87.c), port.h sends the libm calls to the correctly rounded smath.cpp.
set -euo pipefail
cd "$(dirname "$0")"
target="${1:-native}"
INC="-Iupstream -Isrc -Ithird_party/hlstrafe/src -Ithird_party/hltas/cpp/src -Ithird_party/llvm-libc"
FP="-O2 -ffp-contract=off -fno-fast-math -fno-builtin"
CF="$FP -include src/port.h $INC -w"
CXF="$CF -std=c++17"
C_SRC="upstream/bsp.c src/core/trace_x87.c src/core/pm_x87.c src/surf_ext.c"
CXX_SRC="src/hlsim/hlsim.cpp third_party/hlstrafe/src/hlstrafe.cpp src/hlsim/vct_port.cpp third_party/hlstrafe/src/vct_exact_angle.cpp third_party/hltas/cpp/src/hltas.cpp"
if [[ "$target" == wasm || "$target" == web || "$target" == play ]]; then CC=emcc; CXX=em++; else CC="${CC:-gcc}"; CXX="${CXX:-g++}"; fi
out="build/${OUT:-$target}"; mkdir -p "$out/obj"
objs=()
[[ "$target" == play ]] && { C_SRC="$C_SRC src/web/play_web.c"; CXX_SRC=""; CF="$CF -DPM_LOG"; }
for f in $C_SRC; do o="$out/obj/$(basename "${f%.*}").o"; $CC $CF -c "$f" -o "$o"; objs+=("$o"); done
[[ "$target" == web ]] && CXX_SRC="${CXX_SRC/src\/hlsim\/hlsim.cpp/src/web/hlsim_web.cpp}"
for f in $CXX_SRC; do o="$out/obj/$(basename "${f%.*}").o"; $CXX $CXF -c "$f" -o "$o"; objs+=("$o"); done
o="$out/obj/smath.o"; $CXX $FP -std=c++17 -Ithird_party/llvm-libc -c src/smath.cpp -o "$o"; objs+=("$o")
if [[ "$target" == play ]]; then
  $CXX "${objs[@]}" -O2 -o "$out/play_sim.js" -sMODULARIZE=1 -sEXPORT_NAME=createPlaySim -sENVIRONMENT=web,node \
    -sALLOW_MEMORY_GROWTH=1 -sSTACK_SIZE=4MB -sFORCE_FILESYSTEM=1 -sEXPORTED_RUNTIME_METHODS=FS,ccall,HEAP32
  echo "build OK: $out"; exit 0
fi
if [[ "$target" == web ]]; then
  $CXX "${objs[@]}" -o "$out/hlsim_web.js" -sMODULARIZE=1 -sEXPORT_NAME=createHlsim -sENVIRONMENT=web,worker,node \
    -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=384MB -sSTACK_SIZE=8MB -sFORCE_FILESYSTEM=1 \
    -sEXPORTED_FUNCTIONS=_sim_open,_sim_run,_sim_run_rel,_sim_snap,_sim_from -sEXPORTED_RUNTIME_METHODS=FS,ENV,ccall,cwrap
  echo "build OK: $out"; exit 0
fi
utest="$out/unit"; [[ "$target" == wasm ]] && utest="$out/unit.js"
$CXX $FP -std=c++17 -Ithird_party/hlstrafe/src tests/unit.cpp "$out/obj/smath.o" -o "$utest" \
  $([[ "$target" == wasm ]] && echo "-sNODERAWFS=1 -sEXIT_RUNTIME=1")
if [[ "$target" == wasm ]]; then
  $CXX "${objs[@]}" -o "$out/hlsim.js" -sNODERAWFS=1 -sALLOW_MEMORY_GROWTH=1 -sEXIT_RUNTIME=1 -sSTACK_SIZE=8MB \
    --pre-js src/wasm_env.js
else
  $CXX "${objs[@]}" -o "$out/hlsim" -lm
fi
echo "build OK: $out"

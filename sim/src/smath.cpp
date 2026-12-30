// smath.cpp - correctly rounded sin, cos, atan, atan2, acos, hypot for every build of the sim (Linux, macOS,
// WebAssembly), from LLVM libc's header-only math (third_party/llvm-libc, Apache-2.0 WITH LLVM-exception).
//
// Why: the game is a 32-bit x87 build; MSVC's 64-bit CRT, glibc and musl (WebAssembly) each round these functions
// differently in the last bit now and then (0.1% of arguments, glibc vs correctly rounded), and hlstrafe's choices
// can hang on that bit (src/hlsim/vct_bxt.cpp shows a case with atan). One correctly rounded implementation
// compiled into every build makes them all give the same bits, and x87 fsin / fcos / fpatan are correctly rounded
// at double precision except in rare cases, so it is also the nearest match to the game.
// port.h sends the sources' sin, cos, ... (C and C++, double only) here.
#include "shared/math/acos.h"
#include "shared/math/atan.h"
#include "shared/math/atan2.h"
#include "shared/math/cos.h"
#include "shared/math/hypot.h"
#include "shared/math/sin.h"

extern "C" {
double sm_sin(double x) { return LIBC_NAMESPACE::shared::sin(x); }
double sm_cos(double x) { return LIBC_NAMESPACE::shared::cos(x); }
double sm_atan(double x) { return LIBC_NAMESPACE::shared::atan(x); }
double sm_atan2(double y, double x) { return LIBC_NAMESPACE::shared::atan2(y, x); }
double sm_acos(double x) { return LIBC_NAMESPACE::shared::acos(x); }
double sm_hypot(double x, double y) { return LIBC_NAMESPACE::shared::hypot(x, y); }
}

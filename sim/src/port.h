/* port.h - force-included (-include) in every non-MSVC build of the sim (Linux, WebAssembly), so the simulator's
 * sources need no changes for them:
 *  - the few Windows CRT names they use, mapped to POSIX;
 *  - sin, cos, atan, atan2, acos, hypot (double) sent to the correctly rounded ones in smath.cpp, so every build
 *    computes the same bits (smath.cpp says why). A float argument is a compile error (deleted overloads): every call
 *    site is a double one, and a float one would need a float function. */
#ifndef SURF_PORT_H
#define SURF_PORT_H
#if !defined(_WIN32)
#include <sys/stat.h>
#define _stat64 stat
#endif

#ifdef __cplusplus
#include <cmath>
#include <cstdlib>                      /* std::abort: MSVC's headers pull it in, libc++'s don't (vct_exact_angle.cpp) */
extern "C" {
#else
#include <math.h>
#endif
double sm_sin(double), sm_cos(double), sm_atan(double), sm_atan2(double, double), sm_acos(double),
    sm_hypot(double, double);
#ifdef __cplusplus
}
float sm_sin(float) = delete;
float sm_cos(float) = delete;
float sm_atan(float) = delete;
float sm_acos(float) = delete;
/* hlsim.cpp's rel= mode (an optimizer's sweep, not the editor) calls atan2 / hypot on floats: in double, rounded once */
inline float sm_atan2(float y, float x) { return (float)sm_atan2((double)y, (double)x); }
inline float sm_hypot(float x, float y) { return (float)sm_hypot((double)x, (double)y); }
namespace std { using ::sm_sin; using ::sm_cos; using ::sm_atan; using ::sm_atan2; using ::sm_acos; using ::sm_hypot; }
#endif
#ifndef SURF_NO_SMATH
#define sin sm_sin
#define cos sm_cos
#define atan sm_atan
#define atan2 sm_atan2
#define acos sm_acos
#define hypot sm_hypot
#endif
#endif

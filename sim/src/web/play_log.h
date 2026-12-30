/* play_log.h - what the last air move ran into, for the playtest page's ramp-bug catcher (web/play/bugs.js). Only the
 * play build defines PM_LOG; everywhere else pm_x87.c's PMLOG_* are nothing. It only reads: the move is the same. */
#ifndef PLAY_LOG_H
#define PLAY_LOG_H
#include <stdint.h>

/* why the move set the velocity to zero */
enum { PMLOG_SOLID = 1,       /* it started inside something solid */
       PMLOG_CORNER = 2,      /* three or more surfaces at once, no way along them */
       PMLOG_BACK = 3,        /* the way left over points back: the same surface hit again, or a corner */
       PMLOG_NOWHERE = 4 };   /* no part of the move was possible */

#define PMLOG_HITS 4
typedef struct {
    int32_t moves, n, stop;            /* air moves in the tick (0 = on the ground, swimming, ...), surfaces hit, the reason above or 0 */
    float in[3], out[3];               /* the velocity going into the move and coming out of it */
    struct { float normal[3], fraction; } hit[PMLOG_HITS];      /* fraction: how much of the rest of the move was done before it */
} PmLog;
extern PmLog g_pm_log;

#define PMLOG_START(v) do { g_pm_log.moves++; g_pm_log.n = g_pm_log.stop = 0; \
    for (int k_ = 0; k_ < 3; k_++) g_pm_log.in[k_] = (v)[k_]; } while (0)
#define PMLOG_HIT(t) do { if (g_pm_log.n < PMLOG_HITS) { \
    for (int k_ = 0; k_ < 3; k_++) g_pm_log.hit[g_pm_log.n].normal[k_] = (t).plane_normal[k_]; \
    g_pm_log.hit[g_pm_log.n++].fraction = (t).fraction; } } while (0)
#define PMLOG_STOP(why) (g_pm_log.stop = (why))
#define PMLOG_END(v) do { for (int k_ = 0; k_ < 3; k_++) g_pm_log.out[k_] = (v)[k_]; } while (0)
#endif

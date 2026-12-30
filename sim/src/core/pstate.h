/* pstate.h - the player's own gravity and friction (surf_balding uses both).
 *
 * CS keeps both on the player's edict (pev->gravity, pev->friction); SV_RunCmd hands them to PM as pmove->gravity /
 * pmove->friction. A touch of a trigger_gravity (GravityTouch: pev->gravity = its "gravity" key) or a func_friction
 * (ChangeFriction: pev->friction = "modifier" / 100) in SV_LinkEdict after the move sets the value the NEXT tick's PM
 * reads, and it stays until another volume changes it. PM_AddCorrectGravity / PM_FixupGravityVelocity read gravity
 * 0 as 1; friction scales ground friction, ground / air acceleration and, below 1, makes PM_FlyMove reflect off a single
 * plane with 1 + sv_bounce * (1 - friction). Spawn: both 1. BXT's strafing reads the same two (HwDLL.cpp: vars.EntFriction
 * = pl->v.friction, vars.EntGravity = pl->v.gravity), so hlsim passes them to hlstrafe.
 *
 * Upstream's SurfState (RL_CS1.6_Surf, kept unedited) has no field for them; they ride in its spline fields, which only
 * upstream's waypoint mode uses (surf_set_waypoints: never called here) - so every copy of a state (hlsim's SNAP)
 * carries them, and a zeroed state is the spawn state:
 *   progress = pev->gravity, stored as is (0 = 1, as PM reads it)
 *   seg_hint = pev->friction's bits XOR 1.0f's bits (0 = friction 1.0; exact for every float) */
#ifndef PSTATE_H
#define PSTATE_H

#include "surfcore.h"

typedef union { float f; int32_t i; } PstateBits;

static __inline float st_pgravity(const SurfState* st) { return st->progress; }
static __inline void st_set_pgravity(SurfState* st, float g) { st->progress = g; }
static __inline float st_pfriction(const SurfState* st) { PstateBits u; u.i = st->seg_hint ^ 0x3F800000; return u.f; }
static __inline void st_set_pfriction(SurfState* st, float f) { PstateBits u; u.f = f; st->seg_hint = u.i ^ 0x3F800000; }
/* back to the spawn values (gravity 0 = 1, friction 1). The warm-up (hlsim run_job) runs
 * frame 0's tick from the zeroed state at (0, 0, 0) - the log seeds the state from frame 1 on - so its touches are not
 * the game's: on surf_balding (0, 0, 0) lies inside trigger_gravity *120 (1e-7) and every playback would fly at 1e-7 until
 * the next gravity volume. It calls this after that tick. */
static __inline void st_pstate_spawn(SurfState* st) { st->progress = 0.0f; st->seg_hint = 0; }

/* vz after a tick that touched nothing in the air (PM_AddCorrectGravity + PM_FixupGravityVelocity, no basevelocity),
 * with the gravity the tick runs at (the state's before the tick): the "touched nothing" test of the rules and the
 * search (vz == this). Gravity 1: one plain expression; else pm_x87.c's two halves in the game's order. */
static __inline float st_free_vz(const SurfState* st, float vz, float ft) {
    float g = st->progress;
    if (g == 0.0f || g == 1.0f) {
        float a = (float)(vz - 1.0 * 800.0f * 0.5f * ft);
        return (float)(a - (double)(800.0f * ft) * 1.0 * 0.5);
    }
    double eg = g;
    float a = (float)(vz - eg * 800.0f * 0.5f * ft);
    return (float)(a - eg * 800.0 * (double)ft * 0.5);
}

#endif

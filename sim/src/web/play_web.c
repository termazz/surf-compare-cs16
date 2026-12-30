/* play_web.c - the movement core for a person at the keyboard (web/play/): one live tick at a time, no scripts.
 *
 * The same core as hlsim (surf_ext.c's surf_play_step: the game's player move, then the map's triggers), without
 * hlstrafe and its strafe tables, so the module is small and opens at once. All times are the caller's: web/play/game.js
 * runs it at the game's 131.5 fps whatever the screen's rate.
 *
 *   play_open(bsp, clips, maxvel, airaccel, gravity, bhopcap)   load a map (paths in the module's file system; clips =
 *                    the map's external clip .bsp files, ';'-separated); 0 = ok
 *   play_teleport(bsp, x, y, z, yaw)   a trigger_teleport whose model is a .bsp of its own (its hulls are the volume), with
 *                    its destination; after play_open, 0 = ok
 *   play_state()     the player: a PlayState (WORDS 32-bit words); copy it out = a saveloc, copy it back = load it
 *   play_step(...)   one tick on it; flags: 1 teleported, 2 killed, 4 swimming, 8 stuck
 *   play_peek(...)   the same tick on a copy (play_peeked()), nothing kept: the frame drawn between two ticks
 *   play_log()       what the last tick's air move ran into (play_log.h) */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <emscripten/emscripten.h>
#include "surfcore.h"
#include "surf_ext.h"
#include "sim.h"
#include "web/play_log.h"

typedef struct { SurfState st; int32_t pp[2]; uint32_t once[4]; } PlayState;   /* + the stuck / push-once bookkeeping */

static SurfSim* g_sim;
static PlayState g_now, g_peek;
PmLog g_pm_log;                                      /* the last tick's, peeked ones too: read it right after play_step */

#define MAX_TELES 16
static struct { BspMap map; Trigger t; } g_tele[MAX_TELES];
static int g_ntele;

EMSCRIPTEN_KEEPALIVE int play_open(const char* bsp, const char* clips, float maxvel, float airaccel, float gravity,
                                   int bhopcap) {
    if (g_sim) { surf_destroy(g_sim); g_sim = NULL; }
    while (g_ntele) bsp_free(&g_tele[--g_ntele].map);
    memset(&g_now, 0, sizeof g_now);
    setenv("SURF_CLIPS", clips ? clips : "", 1);
    SurfEnvConfig cfg;                               /* hlsim's settings (hlsim_web.cpp) */
    memset(&cfg, 0, sizeof cfg);
    cfg.num_envs = 1; cfg.max_episode_ticks = 1 << 30; cfg.kill_z = -1e31f; cfg.water_fail = 0;
    cfg.phys.sv_gravity = gravity; cfg.phys.sv_airaccelerate = airaccel; cfg.phys.sv_accelerate = 5;
    cfg.phys.sv_friction = 4; cfg.phys.edgefriction = 2; cfg.phys.sv_stopspeed = 75;
    cfg.phys.sv_maxspeed = 320; cfg.phys.player_maxspeed = 250; cfg.phys.sv_maxvelocity = maxvel;
    cfg.phys.sv_stepsize = 18; cfg.phys.sv_bounce = 1; cfg.phys.msec = 10;
    cfg.phys.enable_stamina = 1; cfg.phys.enable_bhop_cap = bhopcap; cfg.phys.enable_duck = 1;
    char err[256] = "";
    g_sim = surf_create(bsp, &cfg, err, sizeof err);
    if (!g_sim) { printf("%s\n", err); fflush(stdout); return 1; }
    surf_ext_fix_solids(g_sim);
    fflush(stdout);
    return 0;
}

EMSCRIPTEN_KEEPALIVE int play_teleport(const char* bsp, float x, float y, float z, float yaw) {
    char err[256] = "";
    if (g_ntele >= MAX_TELES) return 1;
    memset(&g_tele[g_ntele], 0, sizeof g_tele[0]);
    if (bsp_load(&g_tele[g_ntele].map, bsp, err, sizeof err)) { printf("%s\n", err); fflush(stdout); return 1; }
    Trigger* t = &g_tele[g_ntele++].t;
    t->kind = TRIG_TELEPORT; t->model = 0; t->has_dest = 1;
    t->dest[0] = x; t->dest[1] = y; t->dest[2] = z; t->dest_yaw = yaw;
    return 0;
}

/* TeleportTouch, as env.c's apply_triggers does it for a brush model */
static int touch_teles(SurfState* st) {
    int uh = st->ducked ? 1 : 0;
    for (int i = 0; i < g_ntele; i++) {
        const Trigger* t = &g_tele[i].t;
        if (!trigger_contains(&g_tele[i].map, t, uh, st->origin)) continue;
        st->origin[0] = t->dest[0];
        st->origin[1] = t->dest[1];
        st->origin[2] = t->dest[2] - g_player_mins[uh][2] + 1.0f;
        st->yaw = t->dest_yaw;
        memset(st->velocity, 0, sizeof st->velocity);
        memset(st->basevelocity, 0, sizeof st->basevelocity);
        st->base_vel_flag = 0;
        st->onground = -1;
        return 1;
    }
    return 0;
}

EMSCRIPTEN_KEEPALIVE PlayState* play_state(void) { return &g_now; }
EMSCRIPTEN_KEEPALIVE PlayState* play_peeked(void) { return &g_peek; }
EMSCRIPTEN_KEEPALIVE PmLog* play_log(void) { return &g_pm_log; }
EMSCRIPTEN_KEEPALIVE int play_words(void) { return (int)(sizeof(PlayState) / 4); }

static int step(PlayState* p, float yaw, float pitch, float fmove, float smove, int buttons, int msec) {
    uint64_t once[2];
    memcpy(once, p->once, sizeof once);
    surf_ext_set_single(g_sim, p->pp, once);
    memset(&g_pm_log, 0, sizeof g_pm_log);
    int f = surf_play_step(g_sim, &p->st, yaw, pitch, fmove, smove, buttons, msec);
    surf_ext_get_single(g_sim, p->pp, once);
    memcpy(p->once, once, sizeof once);
    if (g_ntele && !(f & 3)) f |= touch_teles(&p->st);
    return f;
}

EMSCRIPTEN_KEEPALIVE int play_step(float yaw, float pitch, float fmove, float smove, int buttons, int msec) {
    return g_sim ? step(&g_now, yaw, pitch, fmove, smove, buttons, msec) : 0;
}

EMSCRIPTEN_KEEPALIVE int play_peek(float yaw, float pitch, float fmove, float smove, int buttons, int msec) {
    if (!g_sim) return 0;
    g_peek = g_now;
    return step(&g_peek, yaw, pitch, fmove, smove, buttons, msec);
}

/* is a player there inside a play_teleport() volume? */
EMSCRIPTEN_KEEPALIVE int play_in_teleport(float x, float y, float z, int ducked) {
    float p[3] = {x, y, z};
    for (int i = 0; i < g_ntele; i++)
        if (trigger_contains(&g_tele[i].map, &g_tele[i].t, ducked ? 1 : 0, p)) return 1;
    return 0;
}

/* a line through what is solid, for hull 0 = the standing player, 1 = ducked, 2 = a point (external clip files have none);
 * 1 = hit, with play_hit() = the end point and the surface's normal */
static float g_hit[6];
EMSCRIPTEN_KEEPALIVE float* play_hit(void) { return g_hit; }
EMSCRIPTEN_KEEPALIVE int play_trace(float ax, float ay, float az, float bx, float by, float bz, int hull) {
    if (!g_sim) return 0;
    float a[3] = {ax, ay, az}, b[3] = {bx, by, bz};
    SurfTrace t;
    surf_trace(g_sim, a, b, hull, &t);
    for (int k = 0; k < 3; k++) { g_hit[k] = t.endpos[k]; g_hit[3 + k] = t.normal[k]; }
    return t.fraction < 1.0f && !t.startsolid;
}

/* does the player's box (standing / ducked) at (x, y, z) stand inside something solid? (leaving noclip) */
EMSCRIPTEN_KEEPALIVE int play_blocked(float x, float y, float z, int ducked) {
    if (!g_sim) return 0;
    float p[3] = {x, y, z};
    SurfTrace t;
    surf_trace(g_sim, p, p, ducked ? 1 : 0, &t);
    return t.startsolid || t.allsolid;
}

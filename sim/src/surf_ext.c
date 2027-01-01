/* surf_ext.c - additions to the upstream C core without editing it.
 *
 * Built INSTEAD of upstream env.c: this translation unit includes env.c verbatim, so the
 * private SurfSim struct is visible here. Upstream stays untouched (pull updates freely);
 * if a field used below is renamed upstream, this file fails to compile instead of
 * silently misbehaving. */
#define surf_play_step surf_play_step_upstream   /* env.c's single step, wrapped below (keep-speed teleports) */
#define surf_pm_step_usercmd surf_pm_step_usercmd_upstream   /* and its no-trigger step (conveyors, below) */
#define pm_tick pm_tick_ext                          /* env.c's ticks touch the gravity / friction volumes (below) */
#include "env.c"
#undef surf_play_step
#undef surf_pm_step_usercmd
#undef pm_tick
#include "surf_ext.h"
#include "core/ext_models.h"
#include "core/pstate.h"
#include <time.h>

/* Every tick env.c runs (play step, no-trigger step, batch step) is the auto-bhop plugin's PlayerPreThink
 * (core/ext_models.h EXT_VOL_NOBHOP) + pm_tick + SV_TouchLinks' part for the player's gravity / friction volumes
 * (core/pstate.h) - after the move, before upstream's triggers (a teleport touched the same tick moves the player
 * after the volumes set their values) */
void pm_tick(const BspMap* m, const SurfPhys* ph, SurfState* st, PmPersist* pp,
             float yaw, float pitch, float fmove, float smove, int buttons, int msec,
             int* out_waterlevel, int* out_blocked_solid);
void pm_tick_ext(const BspMap* m, const SurfPhys* ph, SurfState* st, PmPersist* pp,
                 float yaw, float pitch, float fmove, float smove, int buttons, int msec,
                 int* out_waterlevel, int* out_blocked_solid) {
    if (g_ext.autobhop) ext_prethink(m, st, buttons, (ph->enable_duck && st->ducked) ? 1 : 0);   /* before the move */
    pm_tick(m, ph, st, pp, yaw, pitch, fmove, smove, buttons, msec, out_waterlevel, out_blocked_solid);
    if (g_ext.nvol) ext_touch_vols(m, st, (ph->enable_duck && st->ducked) ? 1 : 0);
}

/* Keep-speed teleports (SURF_KEEPV_TELE = their targetnames, ','-separated): surf_twizburglar's
 * route runs through three trigger_teleports named savespeed*; the server (a plugin: the local game zeroes the
 * velocity like HL's TeleportTouch) moves the player to the destination and keeps the velocity
 * and the view (both top demos: vx, vy identical, vz on with the teleport tick's gravity). surf_ext_fix_solids gives
 * them this kind; upstream's apply_triggers has no branch for it (ignores it) and surf_play_step below does the move
 * after upstream's step - not a teleport flag, so not a death. Unset = no change. */
#define TRIG_KEEPV 3

static int keepv_listed(const char* name) {
    const char* e = getenv("SURF_KEEPV_TELE");
    size_t n = strlen(name);
    while (e && *e && n) {
        if (!strncmp(e, name, n) && (e[n] == ',' || e[n] == 0)) return 1;
        e = strchr(e, ',');
        if (e) e++;
    }
    return 0;
}

/* Landmark teleports (surf_liminal_b1: a Source map's seamless portals on Surf Gateway's server): a trigger_teleport
 * with a "landmark" key (an info_landmark's targetname) moves the player to (origin - landmark) + destination, keeps
 * the velocity, the view and the hull (no feet adjustment, no +1: the WR's 13 crossings and #2's fit it to the demo's
 * own half-gravity lag, 0.02 u - Source's CTriggerTeleport with a landmark; the local game's HL TeleportTouch ignores
 * the key). surf_ext_fix_solids gives them this kind with the landmark's origin in pushvel; done with the keep-speed
 * ones after upstream's step (the first touched of either kind) - not a teleport flag, not a death.
 * SURF_LANDMARK=0: stock teleports (a death in the sim). */
#define TRIG_LANDMARK 5

static void keepv_triggers(SurfSim* s, SurfState* st) {
    const BspMap* m = &s->map;
    int uh = (s->cfg.phys.enable_duck && st->ducked) ? 1 : 0;
    for (int i = 0; i < m->numtriggers; i++) {
        const Trigger* t = &m->triggers[i];
        if ((t->kind != TRIG_KEEPV && t->kind != TRIG_LANDMARK) || !t->has_dest) continue;
        if (st->origin[0] + g_player_maxs[uh][0] < t->absmin[0] || st->origin[0] + g_player_mins[uh][0] > t->absmax[0] ||
            st->origin[1] + g_player_maxs[uh][1] < t->absmin[1] || st->origin[1] + g_player_mins[uh][1] > t->absmax[1] ||
            st->origin[2] + g_player_maxs[uh][2] < t->absmin[2] || st->origin[2] + g_player_mins[uh][2] > t->absmax[2])
            continue;
        if (!trigger_contains(m, t, uh, st->origin)) continue;
        if (t->kind == TRIG_LANDMARK) {              /* (origin - landmark) + destination, float per step */
            for (int k = 0; k < 3; k++) {
                float off = st->origin[k] - t->pushvel[k];
                st->origin[k] = off + t->dest[k];
            }
            return;
        }
        st->origin[0] = t->dest[0];
        st->origin[1] = t->dest[1];
        st->origin[2] = t->dest[2] - g_player_mins[uh][2];
        st->origin[2] += 1.0f;                       /* as TeleportTouch; velocity and yaw kept */
        st->onground = -1;
        return;
    }
}

/* Conveyors: the engine's SV_CheckMovingGround, before PM_Move - a player on the ground (FL_ONGROUND) whose ground
 * entity is a solid func_conveyor (FL_CONVEYOR: spawnflags without 1 "visual only") gets basevelocity = movedir * speed (+= when
 * FL_BASEVELOCITY is set already, a trigger_push), FL_BASEVELOCITY set - so upstream's fold right after skips. PM adds
 * basevelocity to the move (x, y) and bvz * frametime to vz (PM_AddCorrectGravity); on the ground vz is zeroed after,
 * so an up conveyor shows only on a frame that leaves it (the ducktap's pop: +250 * 0.008 = +2.0). Upstream's bsp.c
 * leaves them unmodeled; surf_ext_fix_solids adds each as a trigger of kind TRIG_CONVEYOR (model = the *N, pushvel =
 * movedir * speed, an empty box: every trigger loop skips it). SURF_CONVEYOR=0 = off. */
#define TRIG_CONVEYOR 4

/* CBasePlayer::Jump's conveyor momentum (below) on / off: off for a tick that starts from a logged state
 * (a log's pre state is after PlayerPreThink and holds the push already) */
static int g_conveyor_jump = 1;
void surf_ext_conveyor_jump(int on) { g_conveyor_jump = on; }

static void conveyor_ground(SurfSim* s, SurfState* st, int32_t buttons) {
    const BspMap* m = &s->map;
    if (st->onground == -1 || !m->numtriggers) return;
    const Trigger* t = NULL;
    for (int i = 0; i < m->numtriggers && !t; i++)
        if (m->triggers[i].kind == TRIG_CONVEYOR) t = &m->triggers[i];
    if (!t) return;                                  /* a map without conveyors: nothing to look up */
    int ent = st->onground;
    if (ent == 0) {                                  /* the world, or a state seeded from a log (og 1 -> 0): the entity
                                                        under the feet as PM_CatagorizePosition finds it */
        PmTrace tr;
        float point[3] = { st->origin[0], st->origin[1], st->origin[2] - 2.0f };
        trace_player(m, (s->cfg.phys.enable_duck && st->ducked) ? 1 : 0, st->origin, point, &tr);
        if (tr.plane_normal[2] >= 0.7f) ent = tr.ent;
    }
    if (ent < 1 || ent > m->numsolids + g_ext.nsol) return;       /* the clip models carry no conveyor */
    int mi = ent <= m->numsolids ? m->solids[ent - 1].model : g_ext.sol[ent - 1 - m->numsolids].model;
    for (int i = 0; i < m->numtriggers; i++) {
        t = &m->triggers[i];
        if (t->kind != TRIG_CONVEYOR || t->model != mi) continue;
        for (int k = 0; k < 3; k++)
            st->basevelocity[k] = st->base_vel_flag ? st->basevelocity[k] + t->pushvel[k] : t->pushvel[k];
        st->base_vel_flag = 1;
        /* the game's CBasePlayer::Jump (PlayerPreThink, after SV_CheckMovingGround, before PM_Move): jump newly pressed
         * on the ground on a conveyor -> velocity += basevelocity ("for momentum"). An up conveyor: vz 250 > 180, so
         * PM_CatagorizePosition says airborne and PM's own jump does not fire (surf_princessburglar's *242: the game's
         * 246.15 = 250 - 2.8 + 250 * 0.007 - 2.8; a plain jump gives 262.7). oldbuttons' IN_JUMP = the last tick's */
        if (g_conveyor_jump && (buttons & SURF_IN_JUMP) && !(st->oldbuttons & SURF_IN_JUMP))
            for (int k = 0; k < 3; k++) st->velocity[k] += st->basevelocity[k];
        return;
    }
}

/* Doors (surf_ext.h): func_door without a name, a master or the flags "starts open", "toggle" and "use only": DoorTouch opens
 * it, it goes its way at its speed (LinearMove), waits, goes back, and can be touched again once it is shut (DoorHitBottom).
 * Before: where it is, tick by tick, and how far it moved in that tick, as SV_Physics_Pusher adds them up in floats */
#define MAX_DOORS 60
#define DOOR_TICKS 1023
typedef struct { int32_t solid, n, stays; float at[DOOR_TICKS + 1][3], move[DOOR_TICKS + 1][3]; } Door;   /* n: the tick it is shut again; stays: it doesn't shut */
static Door* g_doors = NULL;
static _Thread_local SurfDoors g_open;               /* the doors as this thread's simulator has them now */
static int ext_kv(const char** pp, const char* end, char* k, char* v);
#define DOOR_TICK(x) (((x) & 1023) == 1023 ? 0 : (x) & 1023)   /* 1023: touched, not moved yet */

static void doors_put(SurfSim* s, int shut) {
    for (int i = 0; i < SURF_DOORS_MAX; i++)
        if (g_open.d[i]) { const Door* d = &g_doors[g_open.d[i] >> 10]; v3copy(s->map.solids[d->solid].origin, d->at[shut ? 0 : DOOR_TICK(g_open.d[i])]); }
}
void surf_ext_get_doors(SurfDoors* d) { *d = g_open; }
void surf_ext_set_doors(SurfSim* s, const SurfDoors* d) {
    if (!g_ext.ndoor) return;
    doors_put(s, 1);
    if (d) g_open = *d; else memset(&g_open, 0, sizeof g_open);
    doors_put(s, 0);
}

/* the doors the last tick touched begin to open */
static void doors_touched(SurfSim* s) {
    for (int k = 0; g_door_hits; k++, g_door_hits >>= 1) {
        int to = -1, old = 0;
        if (!(g_door_hits & 1)) continue;
        for (int i = 0; i < SURF_DOORS_MAX; i++) {
            if (g_open.d[i] && g_open.d[i] >> 10 == k) { to = -2; break; }   /* under way: it has no touch function until it is shut */
            if (!g_open.d[i]) to = to < 0 ? i : to;
            else if (DOOR_TICK(g_open.d[i]) > DOOR_TICK(g_open.d[old])) old = i;
        }
        if (to == -2) continue;
        if (to < 0) { to = old; const Door* d = &g_doors[g_open.d[to] >> 10]; v3copy(s->map.solids[d->solid].origin, d->at[0]); }   /* too many: the first one is shut */
        g_open.d[to] = (uint16_t)(k << 10 | 1023);
    }
}

void surf_ext_doors_move(SurfSim* s, SurfState* st) {
    if (!g_ext.ndoor) return;
    for (int i = 0; i < SURF_DOORS_MAX; i++) {
        if (!g_open.d[i]) continue;
        const int k = g_open.d[i] >> 10; const Door* d = &g_doors[k];
        const int n = DOOR_TICK(g_open.d[i]) + 1;
        if (n > d->n && d->stays) continue;
        SolidEnt* e = &s->map.solids[d->solid];
        if (n <= d->n) {
            v3copy(e->origin, d->at[n]);
            const float* by = d->move[n];
            if (st->onground == d->solid + 1 && (by[0] || by[1] || by[2])) {   /* SV_PushMove takes along who stands on it, itself not solid */
                const float box = e->absmin[0], to[3] = { st->origin[0] + by[0], st->origin[1] + by[1], st->origin[2] + by[2] };
                PmTrace tr;
                e->absmin[0] = 1e30f;
                trace_player(&s->map, (s->cfg.phys.enable_duck && st->ducked) ? 1 : 0, st->origin, to, &tr);
                e->absmin[0] = box;
                if (!tr.allsolid) v3copy(st->origin, tr.endpos);
            }
        }
        g_open.d[i] = n >= d->n && !d->stays ? 0 : (uint16_t)(k << 10 | n);
        if (!g_open.d[i]) v3copy(e->origin, d->at[0]);
    }
}

/* how a door goes: there, the wait, and back */
static int door_path(Door* d, const float* from, const float* dir, double dist, double speed, double wait) {
    const float ft = 0.007605f;                      /* the scripts' frame time */
    float o[3]; int n = 0;
    v3copy(o, from); v3copy(d->at[0], o); v3zero(d->move[0]);
    for (int leg = 0; leg < 3; leg++) {
        double left = leg == 1 ? wait : dist / speed;
        if (leg == 1 && wait < 0) { d->stays = 1; break; }
        while (left > 0) {
            const float t = (float)(left < ft ? left : ft);
            if (++n >= DOOR_TICKS) return 0;
            left -= ft;
            for (int k = 0; k < 3; k++) { d->move[n][k] = leg == 1 ? 0 : (float)(dir[k] * speed * (leg ? -1 : 1)) * t; o[k] += d->move[n][k]; }
            if (left <= 0 && leg == 0) for (int k = 0; k < 3; k++) o[k] = (float)(from[k] + dir[k] * dist);   /* LinearMoveDone */
            v3copy(d->at[n], o);
        }
    }
    d->n = n;
    return n > 0;
}

/* finds the map's doors; after the solids are as the game has them */
static void doors_find(SurfSim* s) {
    BspMap* m = &s->map;
    const char *on = getenv("SURF_DOORS"), *p = m->entstring, *end = m->entstring + m->entlen;
    g_ext.ndoor = 0; memset(g_ext.door_of, 0, sizeof g_ext.door_of); memset(&g_open, 0, sizeof g_open);
    if (!on || !atoi(on)) return;
    if (!g_doors) g_doors = (Door*)malloc(sizeof(Door) * MAX_DOORS);
    while (p && p < end && g_ext.ndoor < MAX_DOORS) {
        while (p < end && *p != '{') p++;
        if (p >= end) break;
        p++;
        char k[256], v[256], cls[256] = "", model[256] = "";
        float ang[3] = { 0, 0, 0 }; double speed = 0, lip = 0, wait = 0; int no = 0;
        while (ext_kv(&p, end, k, v)) {
            if (!strcmp(k, "classname")) strcpy(cls, v);
            else if (!strcmp(k, "model")) strcpy(model, v);
            else if (!strcmp(k, "angles")) sscanf(v, "%f %f %f", ang, ang + 1, ang + 2);
            else if (!strcmp(k, "angle")) ang[1] = (float)atof(v);
            else if (!strcmp(k, "speed")) speed = atof(v);
            else if (!strcmp(k, "lip")) lip = atof(v);
            else if (!strcmp(k, "wait")) wait = atof(v);
            else if (!strcmp(k, "spawnflags")) no |= (atoi(v) & (1 | 8 | 32 | 256)) != 0;
            else if (!strcmp(k, "targetname") || !strcmp(k, "master")) no |= v[0] != 0;
        }
        while (p < end && *p != '}') p++;
        if (strcmp(cls, "func_door") || no || model[0] != '*') continue;
        const int mi = atoi(model + 1);
        int i = 0;
        while (i < m->numsolids && m->solids[i].model != mi) i++;
        if (i == m->numsolids) continue;             /* (one past upstream's table stays as it is) */
        float dir[3] = { 0, 0, 0 };                  /* SetMovedir */
        if (ang[1] == -1 && !ang[0] && !ang[2]) dir[2] = 1;
        else if (ang[1] == -2 && !ang[0] && !ang[2]) dir[2] = -1;
        else {
            const double a = ang[0] * (M_PI / 180), b = ang[1] * (M_PI / 180);
            dir[0] = (float)(cos(a) * cos(b)); dir[1] = (float)(cos(a) * sin(b)); dir[2] = (float)-sin(a);
            for (int j = 0; j < 3; j++) if (fabsf(dir[j]) < 1e-6f) dir[j] = 0;
        }
        const BModel* mod = &m->models[mi]; SolidEnt* e = &m->solids[i]; Door* d = &g_doors[g_ext.ndoor];
        double dist = -lip;
        for (int j = 0; j < 3; j++) dist += fabs(dir[j] * (mod->maxs[j] - mod->mins[j]));
        memset(d, 0, sizeof *d); d->solid = i;
        if (dist <= 0 || !door_path(d, e->origin, dir, dist, speed ? speed : 100, wait)) continue;
        for (int j = 0; j < 3; j++) { const float by = (float)(dir[j] * dist); if (by < 0) e->absmin[j] += by; else e->absmax[j] += by; }   /* for the quick tests: all the way */
        g_ext.door_of[i] = (int8_t)++g_ext.ndoor;
    }
}

SURF_API int32_t surf_play_step(SurfSim* s, SurfState* st, float yaw, float pitch,
                                float fmove, float smove, int32_t buttons, int32_t msec) {
    if (msec > 50) {                                 /* SV_RunCmd chop, as upstream */
        int32_t half = (int32_t)(uint8_t)(msec / 2.0);
        int32_t f = surf_play_step(s, st, yaw, pitch, fmove, smove, buttons, half);
        return f | surf_play_step(s, st, yaw, pitch, fmove, smove, buttons, half);
    }
    conveyor_ground(s, st, buttons);                 /* SV_CheckMovingGround's conveyor part, before upstream's fold */
    int32_t f = surf_play_step_upstream(s, st, yaw, pitch, fmove, smove, buttons, msec);
    if (!(f & 3)) keepv_triggers(s, st);             /* upstream's teleport / kill of this tick comes first */
    if (g_door_hits) doors_touched(s);
    return f;
}

SURF_API void surf_pm_step_usercmd(SurfSim* s, SurfState* st, float yaw, float pitch,
                                   float fmove, float smove, int32_t buttons, int32_t msec) {
    if (msec > 50) {                                 /* SV_RunCmd chop, as upstream */
        int32_t half = (int32_t)(uint8_t)(msec / 2.0);
        surf_pm_step_usercmd(s, st, yaw, pitch, fmove, smove, buttons, half);
        surf_pm_step_usercmd(s, st, yaw, pitch, fmove, smove, buttons, half);
        return;
    }
    conveyor_ground(s, st, buttons);
    surf_pm_step_usercmd_upstream(s, st, yaw, pitch, fmove, smove, buttons, msec);
}

/* The single-step API (surf_play_step / surf_pm_step_usercmd) keeps per-SurfSim state
 * between calls: env slot 0's consumed push-once triggers and the stuck-retry
 * bookkeeping (single_pp). An optimizer that runs many independent rollouts on one
 * SurfSim must clear both before each rollout, or a booster consumed by one rollout
 * is missing from the next. */
void surf_ext_reset_single(SurfSim* s) {
    memset(&s->single_pp, 0, sizeof(s->single_pp));
    s->once_used[0][0] = s->once_used[0][1] = 0;
    surf_ext_set_doors(s, NULL);
}

void surf_ext_get_single(const SurfSim* s, int32_t pp[2], uint64_t once[2]) {
    pp[0] = s->single_pp.stuck_idx;
    pp[1] = s->single_pp.stuck_last_tick;
    once[0] = s->once_used[0][0];
    once[1] = s->once_used[0][1];
}

void surf_ext_set_single(SurfSim* s, const int32_t pp[2], const uint64_t once[2]) {
    s->single_pp.stuck_idx = pp[0];
    s->single_pp.stuck_last_tick = pp[1];
    s->once_used[0][0] = once[0];
    s->once_used[0][1] = once[1];
}

/* one "key" "value" pair from p (inside an entity block); 0 at the block's end */
static int ext_kv(const char** pp, const char* end, char* k, char* v) {
    const char* p = *pp;
    char* outs[2] = {k, v};
    for (int i = 0; i < 2; i++) {
        while (p < end && *p != '"' && *p != '}') p++;
        if (p >= end || *p == '}') { *pp = p; return 0; }
        p++;
        int n = 0;
        while (p < end && *p != '"') { if (n < 255) outs[i][n++] = *p; p++; }
        outs[i][n] = 0;
        p++;
    }
    *pp = p;
    return 1;
}

/* External brush models (core/ext_models.h): SURF_CLIPS = the server's clip .bsp files, ';'-separated (empty on
 * maps without them). Each file: version 30, its planes, clipnodes and model 0
 * (origin 0). Loaded once per process (every SurfSim shares the table); a file that cannot be read stops the tool:
 * a run without one of the server's walls would be wrong. Returns the number of models. */
static void ext_bad(const char* path, const char* what) {
    fprintf(stderr, "SURF_CLIPS: %s: %s\n", path, what);
    exit(2);
}

/* ---- the empty-cell grid of the clip models (core/ext_models.h ExtGrid) ---------------------------------------- */

/* does the box lo..hi reach only EMPTY leaves of the model's hull? Every node whose (inclusive) side the box touches is
 * followed, so each point a walk inside the box can evaluate (within DIST_EPSILON of the half-spaces it descends; the
 * caller grows the box by EXT_GRID_MARGIN) ends in a leaf seen here. Mirrors the hull's "firstclipnode >=
 * lastclipnode = empty" rule. 0 on anything else (a solid / water leaf, a too-deep stack). */
static int egrid_box_empty(const ExtModel* e, int bsphull, const double* lo, const double* hi, int* stack, int cap) {
    if (e->headnode[bsphull] >= e->numclipnodes - 1) return 1;
    double c[3], h[3];
    for (int k = 0; k < 3; k++) { c[k] = 0.5 * (lo[k] + hi[k]); h[k] = 0.5 * (hi[k] - lo[k]); }
    int sp = 0;
    stack[sp++] = e->headnode[bsphull];
    while (sp) {
        int num = stack[--sp];
        if (num < 0) {
            if (num != CONTENTS_EMPTY) return 0;
            continue;
        }
        const BClipNode* node = &e->clipnodes[num];
        const BPlane* p = &e->planes[node->planenum];
        double dc, r;
        if (p->type < 3) { dc = c[p->type] - (double)p->dist; r = h[p->type]; }
        else {
            dc = c[0] * p->normal[0] + c[1] * p->normal[1] + c[2] * p->normal[2] - (double)p->dist;
            r = h[0] * fabs((double)p->normal[0]) + h[1] * fabs((double)p->normal[1]) + h[2] * fabs((double)p->normal[2]);
        }
        if (sp + 2 > cap) return 0;
        if (dc + r >= 0.0) stack[sp++] = node->children[0];
        if (dc - r <= 0.0) stack[sp++] = node->children[1];
    }
    return 1;
}

typedef struct { const ExtGrid* g; uint32_t* b; int bx, by, bz, bh; int* stack; int cap; double mg, tp; } EgridJob;

/* a cube of 2^lev cells at cell (x, y, z) of the job's block: set the bits of cells not proven empty for hull bh;
 * models = the ones whose box + tp the cube (+ margin) touches */
static void egrid_fill(const EgridJob* j, int x, int y, int z, int lev, const int* models, int nm) {
    int n = 1 << lev;
    double lo[3], hi[3];
    int at[3] = {j->bx * 8 + x, j->by * 8 + y, j->bz * 8 + z};
    for (int k = 0; k < 3; k++) {
        lo[k] = j->g->org[k] + (double)at[k] * j->g->cell - j->mg;
        hi[k] = j->g->org[k] + (double)(at[k] + n) * j->g->cell + j->mg;
    }
    int sub[MAX_EXT_MODELS], ns = 0, full = 1;
    for (int i = 0; i < nm; i++) {
        const ExtModel* e = &g_ext.m[models[i]];
        int touch = 1;
        for (int k = 0; k < 3; k++)
            if (lo[k] > e->absmax[k] + j->tp || hi[k] < e->absmin[k] - j->tp) touch = 0;
        if (!touch) continue;
        sub[ns++] = models[i];
        if (full && !egrid_box_empty(e, j->bh, lo, hi, j->stack, j->cap)) full = 0;
    }
    if (full) return;                                   /* every cell of the cube: empty */
    if (!lev) {
        int bit = (z * 8 + y) * 8 + x;
        j->b[bit >> 5] |= 1u << (bit & 31);
        return;
    }
    int hn = n >> 1;
    for (int dz = 0; dz < 2; dz++)
        for (int dy = 0; dy < 2; dy++)
            for (int dx = 0; dx < 2; dx++)
                egrid_fill(j, x + dx * hn, y + dy * hn, z + dz * hn, lev - 1, sub, ns);
}

/* Build g_ext.grid for the loaded clip models (optional: without it every trace runs the loop over them).
 * Slabs of blocks in parallel, joined in slab order: the same pool every time. SURF_EXT_GRID = cell size (default
 * 32), 0 = off; SURF_EXT_GRID_V=1 prints its size and build time.
 * Which models a cell is walked for: a trace spans at most 4 cells (ext_grid_empty) and a model's box test passes when
 * the trace's box comes within 40 u of the model's box, so every cell such a trace touches lies within 40 + 3 cells of
 * that box: walked for it (tp; a hull can have solid well outside its model's box: boreas' bclip021 has some 43-190 u
 * below). Cells outside the domain (boxes + tp + a cell + 64) touch no model's box test. */
double surf_ext_grid_margin = EXT_GRID_MARGIN;          /* for tests only (a shrunk grid must fail) */
double surf_ext_grid_pad = -1.0;                       /* for tests only: < 0 = 40 + 3 cells + 1 */
void surf_ext_clip_grid(void) {
    static int32_t* top = NULL;
    static uint32_t* bits = NULL;
    ExtGrid* g = &g_ext.grid;
    memset(g, 0, sizeof *g);
    free(top); free(bits); top = NULL; bits = NULL;
    double mg = surf_ext_grid_margin;
    const char* env = getenv("SURF_EXT_GRID");
    double cell = env && *env ? atof(env) : 32.0;
    if (!g_ext.n || !(cell >= 4.0)) return;             /* SURF_EXT_GRID=0: off */
    clock_t t0 = clock();
    double tp = surf_ext_grid_pad >= 0 ? surf_ext_grid_pad : 40.0 + 3.0 * cell + 1.0, dpad = tp + cell + 64.0;
    double dlo[3] = {1e30, 1e30, 1e30}, dhi[3] = {-1e30, -1e30, -1e30};
    int maxnodes = 0;
    for (int i = 0; i < g_ext.n; i++) {
        if (g_ext.m[i].numclipnodes > maxnodes) maxnodes = g_ext.m[i].numclipnodes;
        for (int k = 0; k < 3; k++) {
            if (g_ext.m[i].absmin[k] - dpad < dlo[k]) dlo[k] = g_ext.m[i].absmin[k] - dpad;
            if (g_ext.m[i].absmax[k] + dpad > dhi[k]) dhi[k] = g_ext.m[i].absmax[k] + dpad;
        }
    }
    long ntop = 1;
    for (int k = 0; k < 3; k++) {
        g->org[k] = (float)floor(dlo[k]);
        g->nb[k] = (int)ceil((dhi[k] - g->org[k]) / (cell * 8.0));
        ntop *= g->nb[k];
    }
    if (ntop > (1L << 24)) { memset(g, 0, sizeof *g); return; }   /* a domain too large: no grid */
    g->cell = (float)cell;
    g->inv = (float)(1.0 / cell);
    top = (int32_t*)malloc(sizeof(int32_t) * (size_t)ntop);
    int nz = g->nb[2], slab = g->nb[0] * g->nb[1];
    uint32_t** sbits = (uint32_t**)calloc((size_t)nz, sizeof(uint32_t*));   /* per slab: its mixed blocks' bits */
    int* scount = (int*)calloc((size_t)nz, sizeof(int));
    if (!top || !sbits || !scount) { free(top); top = NULL; free(sbits); free(scount); memset(g, 0, sizeof *g); return; }
    int all[MAX_EXT_MODELS];
    for (int i = 0; i < g_ext.n; i++) all[i] = i;
    int fail = 0, bz;
#pragma omp parallel for schedule(dynamic, 1)
    for (bz = 0; bz < nz; bz++) {
        int cap = 2 * maxnodes + 64, n = 0, scap = 0;
        int* stack = (int*)malloc(sizeof(int) * (size_t)cap);
        uint32_t* mine = NULL;
        if (!stack) { fail = 1; continue; }
        for (int by = 0; by < g->nb[1]; by++)
            for (int bx = 0; bx < g->nb[0]; bx++) {
                uint32_t b[32];
                memset(b, 0, sizeof b);
                EgridJob j0 = {g, b, bx, by, bz, 1, stack, cap, mg, tp}, j1 = {g, b + 16, bx, by, bz, 3, stack, cap, mg, tp};
                egrid_fill(&j0, 0, 0, 0, 3, all, g_ext.n);   /* usehull 0 = hull 1 */
                egrid_fill(&j1, 0, 0, 0, 3, all, g_ext.n);   /* usehull 1 = hull 3 */
                int any = 0;
                for (int w = 0; w < 32; w++) any |= b[w] != 0;
                long ti = (long)bz * slab + (long)by * g->nb[0] + bx;
                if (!any) { top[ti] = -1; continue; }
                if (n == scap) {
                    scap = scap ? scap * 2 : 64;
                    uint32_t* nm = (uint32_t*)realloc(mine, sizeof(uint32_t) * 32 * (size_t)scap);
                    if (!nm) { fail = 1; top[ti] = -1; continue; }
                    mine = nm;
                }
                memcpy(mine + 32 * (size_t)n, b, sizeof b);
                top[ti] = n++;                          /* slab-local; made global below */
            }
        free(stack);
        sbits[bz] = mine;
        scount[bz] = n;
    }
    long npool = 0;
    for (int bz = 0; bz < nz; bz++) npool += scount[bz];
    bits = fail ? NULL : (uint32_t*)malloc(sizeof(uint32_t) * 32 * (size_t)(npool ? npool : 1));
    if (bits) {
        long at = 0;
        for (int bz = 0; bz < nz; bz++) {
            for (long t = (long)bz * slab; t < (long)(bz + 1) * slab; t++)
                if (top[t] >= 0) top[t] += (int32_t)at;
            if (scount[bz]) memcpy(bits + 32 * (size_t)at, sbits[bz], sizeof(uint32_t) * 32 * (size_t)scount[bz]);
            at += scount[bz];
        }
    }
    for (int bz = 0; bz < nz; bz++) free(sbits[bz]);
    free(sbits); free(scount);
    if (!bits) { free(top); top = NULL; memset(g, 0, sizeof *g); return; }
    g->top = top;
    g->bits = bits;
    g->ntop = (int32_t)ntop;
    g->npool = (int32_t)npool;
    g->on = 1;
    if (getenv("SURF_EXT_GRID_V")) {
        long set = 0;
        for (long w = 0; w < 32L * npool; w++)
            for (uint32_t v = bits[w]; v; v &= v - 1) set++;
        fprintf(stderr, "clip grid: cell %g, %d x %d x %d blocks, %ld mixed, %ld of %.0f cells not empty, %.2f s\n",
                cell, g->nb[0], g->nb[1], g->nb[2], npool, set, (double)ntop * 1024.0, (double)(clock() - t0) / CLOCKS_PER_SEC);
    }
}

static int ext_load_clips(void) {
    static char loaded[32768] = "";
    static int warned = 0;
    const char* e = getenv("SURF_CLIPS");
    if (!e) {                                        /* callers set it, empty for none: unset = forgotten */
        if (!warned++) fprintf(stderr, "note: SURF_CLIPS not set (not started through mapcfg) - no server clip models\n");
        e = "";
    }
    if (g_ext.n && !strcmp(loaded, e)) return g_ext.n;
    g_ext.n = 0;
    snprintf(loaded, sizeof loaded, "%s", e);
    while (*e) {
        const char* sep = strchr(e, ';');
        size_t n = sep ? (size_t)(sep - e) : strlen(e);
        char path[1024];
        if (n >= sizeof path) n = sizeof path - 1;
        memcpy(path, e, n);
        path[n] = 0;
        e = sep ? sep + 1 : e + n;
        if (!path[0]) continue;
        if (g_ext.n >= MAX_EXT_MODELS) { fprintf(stderr, "SURF_CLIPS: more than %d files\n", MAX_EXT_MODELS); exit(2); }
        FILE* f = fopen(path, "rb");
        if (!f) { fprintf(stderr, "SURF_CLIPS: cannot open %s\n", path); exit(2); }
        fseek(f, 0, SEEK_END);
        long len = ftell(f);
        fseek(f, 0, SEEK_SET);
        uint8_t* d = (uint8_t*)malloc((size_t)len);
        if (!d || fread(d, 1, (size_t)len, f) != (size_t)len) { fprintf(stderr, "SURF_CLIPS: cannot read %s\n", path); exit(2); }
        fclose(f);
        /* downloaded files: every index the trace follows is checked here, once */
        const BHeader* h = (const BHeader*)d;
        if (len < (long)sizeof(BHeader) || h->version != 30) ext_bad(path, "not a v30 BSP");
        static const int lumps[] = { LUMP_PLANES, LUMP_CLIPNODES, LUMP_MODELS };
        for (int k = 0; k < 3; k++) {
            const BLump* l = &h->lumps[lumps[k]];
            if (l->fileofs < (int32_t)sizeof(BHeader) || l->filelen < 0 || (long)l->fileofs + l->filelen > len)
                ext_bad(path, "a lump outside the file");
        }
        if (h->lumps[LUMP_MODELS].filelen < (int32_t)sizeof(BModel)) ext_bad(path, "no model");
        const BModel* mod = (const BModel*)(d + h->lumps[LUMP_MODELS].fileofs);
        ExtModel* x = &g_ext.m[g_ext.n++];
        x->planes = (const BPlane*)(d + h->lumps[LUMP_PLANES].fileofs);
        x->numplanes = h->lumps[LUMP_PLANES].filelen / (int32_t)sizeof(BPlane);
        x->clipnodes = (const BClipNode*)(d + h->lumps[LUMP_CLIPNODES].fileofs);
        x->numclipnodes = h->lumps[LUMP_CLIPNODES].filelen / (int32_t)sizeof(BClipNode);
        for (int j = 0; j < x->numclipnodes; j++) {
            const BClipNode* c = &x->clipnodes[j];
            if (c->planenum < 0 || c->planenum >= x->numplanes) ext_bad(path, "a clipnode's plane out of range");
            for (int s = 0; s < 2; s++)
                if (c->children[s] >= x->numclipnodes || c->children[s] < -15)   /* CONTENTS_* go down to -15 */
                    ext_bad(path, "a clipnode's child out of range");
        }
        for (int k = 0; k < 4; k++) x->headnode[k] = mod->headnode[k];
        for (int k = 1; k < 4; k++)                  /* a head < 0 is a contents value: a hull the compiler left empty
                                                        (liminal's lclip000.bsp has hull 2 = -1) */
            if (x->headnode[k] < -15 || x->headnode[k] >= x->numclipnodes) ext_bad(path, "a hull's head node out of range");
        for (int k = 0; k < 3; k++) {
            x->absmin[k] = mod->mins[k] - 1.0f;      /* origin 0; SV_LinkEdict's 1 u pad */
            x->absmax[k] = mod->maxs[k] + 1.0f;
        }
    }
    memset(&g_ext.grid, 0, sizeof g_ext.grid);       /* new models: no grid until surf_ext_clip_grid */
    return g_ext.n;
}

/* The lists of ext_models.h ExtNear for the loaded map's solids; after fix_solids. */
void surf_ext_solid_grid(const SurfSim* s) {
    static int32_t *first = NULL, *list = NULL;
    const BspMap* m = &s->map;
    ExtNear* g = &g_ext.near_solids;
    const int n = m->numsolids + g_ext.nsol;
    const float pad = 41.0f;                         /* trace_player's 40, and one for the rounding */
    float lo[3] = {1e30f, 1e30f, 1e30f}, hi[3] = {-1e30f, -1e30f, -1e30f}, cell = 128.0f;
    memset(g, 0, sizeof *g);
    free(first); free(list); first = list = NULL;
    if (!n) return;
#define EXT_SOLID(i) ((i) < m->numsolids ? &m->solids[i] : &g_ext.sol[(i) - m->numsolids])
    for (int i = 0; i < n; i++)
        for (int k = 0; k < 3; k++) {
            lo[k] = fminf(lo[k], EXT_SOLID(i)->absmin[k] - pad - EXT_NEAR_TRACE);
            hi[k] = fmaxf(hi[k], EXT_SOLID(i)->absmax[k] + pad);
        }
    while ((double)((hi[0] - lo[0]) / cell + 1) * ((hi[1] - lo[1]) / cell + 1) * ((hi[2] - lo[2]) / cell + 1) > 1e6) cell *= 2;
    size_t cells = 1, total = 0;
    for (int k = 0; k < 3; k++) { g->org[k] = lo[k]; g->n[k] = (int32_t)((hi[k] - lo[k]) / cell) + 1; cells *= (size_t)g->n[k]; }
    g->inv = 1.0f / cell;
    first = (int32_t*)calloc(cells + 1, sizeof(int32_t));
    for (int pass = 0; pass < 2; pass++) {           /* count, then fill: a cell's solids stay in their order */
        if (pass) {
            for (size_t c = cells; c > 0; c--) first[c] = first[c - 1];
            first[0] = 0;
            for (size_t c = 0; c < cells; c++) first[c + 1] += first[c];
            total = (size_t)first[cells];
            list = (int32_t*)malloc(sizeof(int32_t) * (total + 1));
        }
        for (int i = 0; i < n; i++) {
            int a[3], b[3];
            for (int k = 0; k < 3; k++) {
                a[k] = (int)((EXT_SOLID(i)->absmin[k] - pad - EXT_NEAR_TRACE - lo[k]) * g->inv);
                b[k] = (int)((EXT_SOLID(i)->absmax[k] + pad - lo[k]) * g->inv);
                if (b[k] >= g->n[k]) b[k] = g->n[k] - 1;
            }
            for (int z = a[2]; z <= b[2]; z++)
                for (int y = a[1]; y <= b[1]; y++)
                    for (int x = a[0]; x <= b[0]; x++) {
                        const size_t c = ((size_t)z * g->n[1] + y) * g->n[0] + x;
                        if (pass) list[first[c]] = i;
                        first[c]++;
                    }
        }
    }
    for (size_t c = cells; c > 0; c--) first[c] = first[c - 1];
    first[0] = 0;
#undef EXT_SOLID
    g->first = first; g->list = list; g->on = 1;
}

/* SURF_DROP_MODELS=157,158: brush models to drop as well (a parity test: does the game collide with them?) */
static int ext_drop_listed(int mi) {
    const char* e = getenv("SURF_DROP_MODELS");
    while (e && *e) {
        if (atoi(e) == mi) return 1;
        e = strchr(e, ',');
        if (e) e++;
    }
    return 0;
}

/* (core/ext_models.h MAX_EXT_SOLIDS) The solid brush entities upstream's parse_entities left out at its
 * MAX_SOLIDS cap -> g_ext.sol, in load order. Upstream's own rule, entity by entity (bsp.c): a class, model "*N" below
 * nummodels; func_water / func_ladder / func_illusionary skin < -1 / func_door skin < -1 are contents volumes; else
 * solid when a solid class or func_door, minus func_conveyor with spawnflags 2; the k-th such entity was kept iff
 * k < MAX_SOLIDS. Box as ent_bounds (+-1). First value of a repeated key, as kv_get. Refilled on every call (g_ext is
 * one per process; tools call this once per sim). SURF_SOLID_OVERFLOW=0: none.
 * Every button_target goes here too, whatever upstream's count (core/ext_models.h; SURF_BUTTON_TARGET=0: none). */
static void ext_fill_overflow(const BspMap* m) {
    static const char* solid_classes[] = { "func_wall", "func_breakable", "func_pushable", "func_button", "func_train",
                                           "func_conveyor", "func_wall_toggle", "func_rotating", "func_door_rotating",
                                           "func_door", NULL };
    g_ext.nsol = 0;
    g_ext.nbt = 0;
    const char* bts = getenv("SURF_BUTTON_TARGET");
    const int bt_on = !(bts && !strcmp(bts, "0"));
    const char* off = getenv("SURF_SOLID_OVERFLOW");
    if (off && !strcmp(off, "0") && !bt_on) return;
    const int over_on = !(off && !strcmp(off, "0"));
    const char *p = m->entstring, *end = m->entstring + m->entlen;
    int k = 0, past = 0;
    while (p && p < end) {
        while (p < end && *p != '{') p++;
        if (p >= end) break;
        p++;
        char kk[256], v[256], cls[256] = "", model[256] = "", org[256] = "", skin[256] = "", sf[256] = "";
        while (ext_kv(&p, end, kk, v)) {
            char* dst = !strcmp(kk, "classname") ? cls : !strcmp(kk, "model") ? model : !strcmp(kk, "origin") ? org
                      : !strcmp(kk, "skin") ? skin : !strcmp(kk, "spawnflags") ? sf : NULL;
            if (dst && !dst[0]) strcpy(dst, v);
        }
        while (p < end && *p != '}') p++;
        if (!cls[0] || model[0] != '*') continue;
        int mi = atoi(model + 1);
        if (mi >= m->nummodels || mi < 0) continue;
        float skinv = skin[0] ? (float)atof(skin) : 0.0f, illskin = skin[0] ? (float)atof(skin) : -1.0f;
        if (!strcmp(cls, "func_water") || !strcmp(cls, "func_ladder") ||
            (!strcmp(cls, "func_illusionary") && illskin < -1.0f) || (!strcmp(cls, "func_door") && skinv < -1.0f))
            continue;                                /* a contents volume */
        int solid = 0, btarget = !strcmp(cls, "button_target");
        if (btarget && !bt_on) continue;
        for (int i = 0; solid_classes[i]; i++) solid |= !strcmp(cls, solid_classes[i]);
        if (solid && !strcmp(cls, "func_conveyor") && ((int)(sf[0] ? (float)atof(sf) : 0.0f) & 2)) solid = 0;
        if (!solid && !btarget) continue;
        if (btarget) {
            g_ext.nbt++;                             /* not in upstream's list - never counted against its cap */
        } else if (k < MAX_SOLIDS) {                 /* upstream kept it: the walk must agree with its parser
                                                        (next_entity keeps <= 40 keys, cuts at 39 chars - a
                                                        difference would shift every entity past the cap silently) */
            if (k >= m->numsolids || m->solids[k].model != mi) {
                fprintf(stderr, "surf_ext: solid entity %d (*%d %s) is not upstream's (%s) - the overflow walk would "
                        "be wrong\n", k, mi, cls, k < m->numsolids ? "another model" : "past its count");
                exit(2);
            }
            k++;
            continue;
        } else {
            k++;
            past++;
            if (!over_on) continue;
        }
        if (g_ext.nsol >= MAX_EXT_SOLIDS) {          /* never silently: the table must grow */
            fprintf(stderr, "surf_ext: more than %d solid brush entities past upstream's %d (MAX_EXT_SOLIDS)\n",
                    MAX_EXT_SOLIDS, MAX_SOLIDS);
            exit(2);
        }
        SolidEnt* s = &g_ext.sol[g_ext.nsol++];
        s->model = mi;
        s->origin[0] = s->origin[1] = s->origin[2] = 0.0f;
        if (org[0]) sscanf(org, "%f %f %f", &s->origin[0], &s->origin[1], &s->origin[2]);
        const BModel* mod = &m->models[mi];
        for (int i = 0; i < 3; i++) {
            s->absmin[i] = mod->mins[i] + s->origin[i] - 1.0f;
            s->absmax[i] = mod->maxs[i] + s->origin[i] + 1.0f;
        }
    }
    if (k < m->numsolids) {                          /* upstream counted more than the walk did */
        fprintf(stderr, "surf_ext: the overflow walk found %d solid entities, upstream %d\n", k, m->numsolids);
        exit(2);
    }
    (void)past;
}

/* (core/pstate.h, core/ext_models.h ExtVol) The volumes that set the player's own gravity / friction, in the order
 * SV_TouchLinks touches them. The engine links each trigger at spawn (SET_MODEL -> SV_LinkEdict) into the first node of
 * its area tree (SV_CreateAreaNode: depth 4, 31 nodes made in pre-order from the world model's box, each split across
 * its longer x / y side at the middle; children[0] = the upper half) the trigger's box does not lie wholly on one side of,
 * at the END of that node's list; SV_TouchLinks walks a node's list, then children[0], then children[1]. So the touch
 * order of the volumes a player overlaps is (node in pre-order, entity order): surf_balding's *229 (friction 0) lies
 * inside *230 (100) - which of the two a player in both keeps is this order's. SURF_PVOLS=0: none (gravity 1, friction 1
 * everywhere). */
static int ext_area_node(const float* wmin, const float* wmax, const float* amin, const float* amax) {
    float lo[3] = { wmin[0], wmin[1], wmin[2] }, hi[3] = { wmax[0], wmax[1], wmax[2] };
    int node = 0;                                    /* pre-order index of the current node */
    for (int depth = 0; depth < 4; depth++) {
        int axis = (hi[0] - lo[0]) > (hi[1] - lo[1]) ? 0 : 1;
        float dist = (float)(0.5 * (hi[axis] + lo[axis]));
        int sub = (1 << (4 - depth)) - 1;            /* nodes in a child's subtree (depth + 1 .. 4) */
        if (amin[axis] > dist) { node += 1; lo[axis] = dist; }               /* children[0]: the upper half */
        else if (amax[axis] < dist) { node += 1 + sub; hi[axis] = dist; }    /* children[1] */
        else break;                                  /* crosses the split: linked here */
    }
    return node;
}

/* the origin of the first entity whose targetname is name (a landmark teleport's info_landmark) */
static int ext_find_origin(const BspMap* m, const char* name, float* out) {
    const char *p = m->entstring, *end = m->entstring + m->entlen;
    while (p && p < end) {
        while (p < end && *p != '{') p++;
        if (p >= end) break;
        p++;
        char k[256], v[256], tn[256] = "", org[256] = "";
        while (ext_kv(&p, end, k, v)) {
            if (!strcmp(k, "targetname") && !tn[0]) strcpy(tn, v);
            else if (!strcmp(k, "origin") && !org[0]) strcpy(org, v);
        }
        while (p < end && *p != '}') p++;
        if (!strcmp(tn, name) && org[0]) {
            out[0] = out[1] = out[2] = 0.0f;
            sscanf(org, "%f %f %f", &out[0], &out[1], &out[2]);
            return 1;
        }
    }
    return 0;
}

static void ext_fill_vols(const BspMap* m) {
    g_ext.nvol = 0;
    g_ext.autobhop = 0;
    const char* off = getenv("SURF_PVOLS");
    const char* poff = getenv("SURF_SG_PADS");       /* Surf Gateway's launch pads (EXT_VOL_PAD) */
    const char* aboff = getenv("SURF_AUTOBHOP");     /* the auto-bhop plugin: unset = the BSP's bhop_alwayson */
    int pv_on = !(off && !strcmp(off, "0")), pad_on = !(poff && !strcmp(poff, "0"));
    int ab_set = aboff && aboff[0], ab_on = ab_set && strcmp(aboff, "0") != 0, ab_seen = 0;
    if (!pv_on && !pad_on && !(ab_set ? ab_on : 1)) return;
    if (m->nummodels < 1) return;
    float wmin[3], wmax[3];                          /* the world model's box, spread by 1 (Mod_LoadSubmodels) */
    for (int i = 0; i < 3; i++) { wmin[i] = m->models[0].mins[i] - 1.0f; wmax[i] = m->models[0].maxs[i] + 1.0f; }
    int node[MAX_EXT_VOLS];
    const char *p = m->entstring, *end = m->entstring + m->entlen;
    while (p && p < end) {
        while (p < end && *p != '{') p++;
        if (p >= end) break;
        p++;
        char k[256], v[256], cls[256] = "", model[256] = "", org[256] = "", grav[256] = "", mod[256] = "", tn[256] = "",
             msg[256] = "";
        while (ext_kv(&p, end, k, v)) {
            char* dst = !strcmp(k, "classname") ? cls : !strcmp(k, "model") ? model : !strcmp(k, "origin") ? org
                      : !strcmp(k, "gravity") ? grav : !strcmp(k, "modifier") ? mod : !strcmp(k, "targetname") ? tn
                      : !strcmp(k, "message") ? msg : NULL;
            if (dst && !dst[0]) strcpy(dst, v);
        }
        while (p < end && *p != '}') p++;
        if (!strcmp(tn, "bhop_alwayson")) ab_seen = 1;     /* the plugin's switch (an info_target) */
        int kind = !strcmp(cls, "trigger_gravity") ? EXT_VOL_GRAVITY : !strcmp(cls, "func_friction") ? EXT_VOL_FRICTION
                 : !strcmp(cls, "trigger_multiple") && !strcmp(tn, "sg_autobhopzone") ? EXT_VOL_PAD
                 : !strcmp(cls, "trigger_multiple") && !strcmp(tn, "sg_nobhopzone") ? EXT_VOL_NOBHOP : 0;
        if (kind == EXT_VOL_NOBHOP ? (ab_set && !ab_on) : kind == EXT_VOL_PAD ? !pad_on : !pv_on) continue;
        if (kind == EXT_VOL_PAD && !msg[0]) continue;     /* no launch speed: a plain auto-bhop zone (balding's *300) */
        if (!kind || model[0] != '*') continue;
        int mi = atoi(model + 1);
        if (mi < 1 || mi >= m->nummodels) continue;
        if (g_ext.nvol >= MAX_EXT_VOLS) {
            fprintf(stderr, "surf_ext: more than %d trigger_gravity / func_friction volumes (MAX_EXT_VOLS)\n", MAX_EXT_VOLS);
            exit(2);
        }
        ExtVol* x = &g_ext.vol[g_ext.nvol];
        memset(x, 0, sizeof(*x));
        x->kind = kind;
        x->model = mi;
        if (org[0]) sscanf(org, "%f %f %f", &x->origin[0], &x->origin[1], &x->origin[2]);
        /* the entvars "gravity" key (EntvarsKeyvalue: (float)atof; absent = 0 = normal); CFrictionModifier::KeyValue:
         * m_frictionFraction = atof(modifier) / 100.0 (absent = 0) */
        x->value = kind == EXT_VOL_GRAVITY ? (float)atof(grav) : kind == EXT_VOL_PAD ? (float)atof(msg)
                 : kind == EXT_VOL_FRICTION ? (float)(atof(mod) / 100.0) : 0.0f;
        const BModel* bm = &m->models[mi];
        for (int i = 0; i < 3; i++) {                /* SET_MODEL's mins / maxs (spread by 1), + origin, SV_LinkEdict's pad */
            float mn = bm->mins[i] - 1.0f, mx = bm->maxs[i] + 1.0f;
            x->absmin[i] = x->origin[i] + mn;
            x->absmax[i] = x->origin[i] + mx;
            x->absmin[i] -= 1.0f;
            x->absmax[i] += 1.0f;
        }
        node[g_ext.nvol] = ext_area_node(wmin, wmax, x->absmin, x->absmax);
        g_ext.nvol++;
    }
    g_ext.autobhop = ab_set ? ab_on : ab_seen;
    if (!g_ext.autobhop) {                           /* its zones only with the plugin on */
        int k = 0;
        for (int i = 0; i < g_ext.nvol; i++)
            if (g_ext.vol[i].kind != EXT_VOL_NOBHOP) { g_ext.vol[k] = g_ext.vol[i]; node[k] = node[i]; k++; }
        g_ext.nvol = k;
    }
    for (int i = 1; i < g_ext.nvol; i++)             /* stable: entity order within a node */
        for (int j = i; j > 0 && node[j - 1] > node[j]; j--) {
            ExtVol t = g_ext.vol[j]; g_ext.vol[j] = g_ext.vol[j - 1]; g_ext.vol[j - 1] = t;
            int tn = node[j]; node[j] = node[j - 1]; node[j - 1] = tn;
        }
    if (getenv("SURF_PVOLS_V")) fprintf(stderr, "autobhop %d\n", g_ext.autobhop);
    if (getenv("SURF_PVOLS_V"))                      /* the table in touch order */
        for (int i = 0; i < g_ext.nvol; i++)
            fprintf(stderr, "pvol %d: %s *%d %g node %d box %g %g %g .. %g %g %g\n", i,
                    g_ext.vol[i].kind == EXT_VOL_GRAVITY ? "gravity" : g_ext.vol[i].kind == EXT_VOL_PAD ? "pad"
                    : g_ext.vol[i].kind == EXT_VOL_NOBHOP ? "nobhop" : "friction",
                    g_ext.vol[i].model, g_ext.vol[i].value,
                    node[i], g_ext.vol[i].absmin[0], g_ext.vol[i].absmin[1], g_ext.vol[i].absmin[2],
                    g_ext.vol[i].absmax[0], g_ext.vol[i].absmax[1], g_ext.vol[i].absmax[2]);
}

/* Brush entities the game spawns SOLID_NOT that upstream lists as solid (HL SDK): func_rotating with
 * SF_ROTATING_NOT_SOLID (64), func_door / func_door_rotating with SF_DOOR_PASSABLE (8), func_wall_toggle
 * starting off (1). surf_demise_b1's spawn room has a 1 u thick not-solid func_rotating disc on the floor:
 * as a solid the player spawned inside it and could not move. Call right after
 * surf_create; returns the number of entities dropped. */
int surf_ext_fix_solids(SurfSim* s) {
    BspMap* m = &s->map;
    ext_fill_overflow(m);                            /* the solids past upstream's 128 */
    const char *p = m->entstring, *end = m->entstring + m->entlen;
    int dropped = 0;
    while (p && p < end) {
        while (p < end && *p != '{') p++;
        if (p >= end) break;
        p++;
        char k[256], v[256], cls[256] = "", model[256] = "";
        int flags = 0;
        while (ext_kv(&p, end, k, v)) {
            if (!strcmp(k, "classname")) strcpy(cls, v);
            else if (!strcmp(k, "model")) strcpy(model, v);
            else if (!strcmp(k, "spawnflags")) flags = atoi(v);
        }
        while (p < end && *p != '}') p++;
        if (model[0] != '*') continue;
        int mi = atoi(model + 1);
        int notsolid = (!strcmp(cls, "func_rotating") && (flags & 64)) ||
                       ((!strcmp(cls, "func_door") || !strcmp(cls, "func_door_rotating")) && (flags & 8)) ||
                       (!strcmp(cls, "func_wall_toggle") && (flags & 1)) || ext_drop_listed(mi);
        if (!notsolid) continue;
        for (int i = 0; i < m->numsolids; i++)
            if (m->solids[i].model == mi) {
                memmove(&m->solids[i], &m->solids[i + 1], sizeof(SolidEnt) * (size_t)(m->numsolids - i - 1));
                m->numsolids--;
                dropped++;
                break;
            }
        for (int i = 0; i < g_ext.nsol; i++)         /* the same rule past the cap (toba's not-solid func_rotating) */
            if (g_ext.sol[i].model == mi) {
                memmove(&g_ext.sol[i], &g_ext.sol[i + 1], sizeof(SolidEnt) * (size_t)(g_ext.nsol - i - 1));
                g_ext.nsol--;
                dropped++;
                break;
            }
    }
    static int told = 0;                             /* once per process (tools build one sim per thread) */
    if (g_ext.nsol && !told++) {
        if (g_ext.nsol > g_ext.nbt)
            fprintf(stderr, "surf_ext: %d solid brush entities past upstream's %d traced from the overflow list\n",
                    g_ext.nsol - g_ext.nbt, MAX_SOLIDS);
        if (g_ext.nbt)
            fprintf(stderr, "surf_ext: %d button_targets traced as solid\n", g_ext.nbt);
    }
    /* keep-speed teleports (SURF_KEEPV_TELE, see keepv_triggers above) */
    p = m->entstring;
    const char* kvs = getenv("SURF_KEEPV_TELE");
    while (kvs && *kvs && p && p < end) {
        while (p < end && *p != '{') p++;
        if (p >= end) break;
        p++;
        char k[256], v[256], cls[256] = "", model[256] = "", name[256] = "";
        while (ext_kv(&p, end, k, v)) {
            if (!strcmp(k, "classname")) strcpy(cls, v);
            else if (!strcmp(k, "model")) strcpy(model, v);
            else if (!strcmp(k, "targetname")) strcpy(name, v);
        }
        while (p < end && *p != '}') p++;
        if (strcmp(cls, "trigger_teleport") || model[0] != '*' || !keepv_listed(name)) continue;
        for (int i = 0; i < m->numtriggers; i++)
            if (m->triggers[i].model == atoi(model + 1) && m->triggers[i].kind == TRIG_TELEPORT)
                m->triggers[i].kind = TRIG_KEEPV;
    }
    /* landmark teleports (see keepv_triggers): a trigger_teleport with a "landmark" key naming an entity with an origin */
    const char* lmo = getenv("SURF_LANDMARK");
    p = m->entstring;
    while (!(lmo && !strcmp(lmo, "0")) && p && p < end) {
        while (p < end && *p != '{') p++;
        if (p >= end) break;
        p++;
        char k[256], v[256], cls[256] = "", model[256] = "", lm[256] = "";
        while (ext_kv(&p, end, k, v)) {
            if (!strcmp(k, "classname") && !cls[0]) strcpy(cls, v);
            else if (!strcmp(k, "model") && !model[0]) strcpy(model, v);
            else if (!strcmp(k, "landmark") && !lm[0]) strcpy(lm, v);
        }
        while (p < end && *p != '}') p++;
        if (strcmp(cls, "trigger_teleport") || model[0] != '*' || !lm[0]) continue;
        float lo[3];
        if (!ext_find_origin(m, lm, lo)) {
            fprintf(stderr, "surf_ext: trigger_teleport %s: landmark %s not found - left a stock teleport\n", model, lm);
            continue;
        }
        for (int i = 0; i < m->numtriggers; i++)
            if (m->triggers[i].model == atoi(model + 1) && m->triggers[i].kind == TRIG_TELEPORT && m->triggers[i].has_dest) {
                m->triggers[i].kind = TRIG_LANDMARK;
                for (int c = 0; c < 3; c++) m->triggers[i].pushvel[c] = lo[c];
            }
    }
    /* conveyors (see conveyor_ground): every func_conveyor that is solid (still in the solids: not spawnflags 2) and
     * pushes (not spawnflags 1, "visual only") -> a TRIG_CONVEYOR trigger; CFuncConveyor::Spawn: speed 0 -> 100,
     * SetMovedir(angles) (the engine's "angle" key: -1 up, -2 down, else the yaw), float math as UTIL_MakeVectors */
    const char* cvo = getenv("SURF_CONVEYOR");
    p = m->entstring;
    while (!(cvo && !strcmp(cvo, "0")) && p && p < end) {
        while (p < end && *p != '{') p++;
        if (p >= end) break;
        p++;
        char k[256], v[256], cls[256] = "", model[256] = "";
        float ang[3] = { 0, 0, 0 }, speed = 0;
        int flags = 0, have_angles = 0;
        while (ext_kv(&p, end, k, v)) {
            if (!strcmp(k, "classname")) strcpy(cls, v);
            else if (!strcmp(k, "model")) strcpy(model, v);
            else if (!strcmp(k, "spawnflags")) flags = atoi(v);
            else if (!strcmp(k, "speed")) speed = (float)atof(v);
            else if (!strcmp(k, "angles")) { sscanf(v, "%f %f %f", &ang[0], &ang[1], &ang[2]); have_angles = 1; }
            else if (!strcmp(k, "angle") && !have_angles) {
                float a = (float)atof(v);
                ang[0] = a == -1 ? -90.0f : a == -2 ? 90.0f : 0.0f;
                ang[1] = a == -1 || a == -2 ? 0.0f : a;
                ang[2] = 0;
            }
        }
        while (p < end && *p != '}') p++;
        if (strcmp(cls, "func_conveyor") || model[0] != '*' || (flags & 1)) continue;
        int mi = atoi(model + 1), solid = 0;
        for (int i = 0; i < m->numsolids; i++) solid |= m->solids[i].model == mi;
        for (int i = 0; i < g_ext.nsol; i++) solid |= g_ext.sol[i].model == mi;   /* past the cap */
        if (!solid) continue;
        if (m->numtriggers >= MAX_TRIGGERS) {
            fprintf(stderr, "surf_ext: no room for conveyor *%d (MAX_TRIGGERS)\n", mi);
            exit(2);
        }
        if (speed == 0) speed = 100;
        float dir[3];
        if (ang[0] == 0 && ang[1] == -1 && ang[2] == 0) { dir[0] = 0; dir[1] = 0; dir[2] = 1; }
        else if (ang[0] == 0 && ang[1] == -2 && ang[2] == 0) { dir[0] = 0; dir[1] = 0; dir[2] = -1; }
        else {                                       /* AngleVectors: float angles, x87 sin / cos stored to float */
            float pr = (float)(ang[0] * (M_PI * 2 / 360)), yr = (float)(ang[1] * (M_PI * 2 / 360));
            float sp = (float)sin(pr), cp = (float)cos(pr), sy = (float)sin(yr), cy = (float)cos(yr);
            dir[0] = cp * cy; dir[1] = cp * sy; dir[2] = -sp;
        }
        Trigger* t = &m->triggers[m->numtriggers++];
        memset(t, 0, sizeof(*t));
        t->kind = TRIG_CONVEYOR;
        t->model = mi;
        for (int i = 0; i < 3; i++) {
            t->absmin[i] = 1e30f;                    /* empty: every trigger loop's box test skips it */
            t->absmax[i] = -1e30f;
            t->pushvel[i] = dir[i] * speed;
        }
    }
    ext_fill_vols(m);                                /* trigger_gravity / func_friction (core/pstate.h) */
    ext_load_clips();                                /* the server's clip models (SURF_CLIPS) */
    doors_find(s);                                   /* the doors that open at a touch (SURF_DOORS) */
    return dropped;
}

const void* surf_ext_map(const SurfSim* s) { return &s->map; }
const SurfPhys* surf_ext_phys(const SurfSim* s) { return &s->cfg.phys; }

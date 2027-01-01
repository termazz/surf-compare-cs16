/* trace_x87.c - upstream trace.c with the hull-check math in double (HP=1): the game's engine
 * evaluates it at x87 precision. Matches the game's ramp-bug stops that the float version misses
 * and raises bit-exact one-tick parity on every log. */
/* trace.c — GoldSrc hull collision, transcribed from ReHLDS engine_pmovetst.cpp
 * (PM_RecursiveHullCheck / PM_HullPointContents / _PM_PlayerTrace / PM_PointContents).
 * Simplifications valid for this env: brush models only (no studio/box hulls),
 * no rotated solids, no ignore lists. Float arithmetic mirrors the source. */
#include "sim.h"
#include "core/ext_models.h"
#include "core/pstate.h"
/* precision variant for parity experiments: HP=1 hull-check math in double (x87-like
 * extended intermediates, stored to float where the engine stores to memory) */
#ifndef HP
#define HP 1
#endif
#if HP
typedef double R;
#else
typedef float R;
#endif
/* measurement for a GPU build (GS_PROF=3 only): counts traces, box tests, hull clips, nodes walked; nothing elsewhere */
#ifndef TPROF
#define TPROF(k) ((void)0)
#define TPROF_GET(k) 0u
#define TPROF_ADD(k, v) ((void)0)
#endif
#ifndef TSEC_BEGIN                            /* GS_PROF=4: clock cycles per section of trace_player */
#define TSEC_BEGIN(v) ((void)0)
#define TSEC_END(k, v) ((void)0)
#endif
static R dotr(const float* a, const float* b) {
    return (R)a[0] * b[0] + (R)a[1] * b[1] + (R)a[2] * b[2];
}

/* _DotProduct: float products/sums (docs/01 §7 — widen only at return; here callers are float) */
static float dotf(const float* a, const float* b) {
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

int hull_point_contents(const Hull* hull, int num, const float* p) {
    if (hull->firstclipnode >= hull->lastclipnode)
        return CONTENTS_EMPTY;                                   /* -1 */
    while (num >= 0) {
        TPROF(6);
        const BClipNode* node = &hull->clipnodes[num];
        const BPlane* plane = &hull->planes[node->planenum];
#if HP == 2
        float d = (plane->type >= 3) ? dotf(p, plane->normal) - plane->dist
                                     : p[plane->type] - plane->dist;
#else
        R d = (plane->type >= 3) ? dotr(p, plane->normal) - (R)plane->dist
                                 : (R)p[plane->type] - (R)plane->dist;
#endif
        num = (d >= 0.0f) ? node->children[0] : node->children[1];
    }
    return num;                                                  /* CONTENTS_* */
}

/* PM_RecursiveHullCheck, vanilla pmove variant (engine_pmovetst.cpp:614). Its tail calls (one side only, and the far
 * side after a split) are a loop here: the same operations, but the stack grows only with the splits the segment
 * crosses, not with the tree's depth - the server's clip models are trees up to 749 deep (boreas' bclip000; the
 * maps' ~40), too deep for a GPU's 16 KB stack per thread. */
static int recursive_hull_check(const Hull* hull, int num, float p1f, float p2f,
                                const float* p1, const float* p2, PmTrace* trace) {
    float mid[3], p1buf[3];
    R pdif, frac, t1, t2, midf;

  tail:
    TPROF(5);
    if (num < 0) {
        if (num == CONTENTS_SOLID) {
            trace->startsolid = 1;
        } else {
            trace->allsolid = 0;
            if (num == CONTENTS_EMPTY) trace->inopen = 1;
            else trace->inwater = 1;
        }
        return 1;
    }
    if (hull->firstclipnode >= hull->lastclipnode) {
        trace->allsolid = 0;
        trace->inopen = 1;
        return 1;
    }

    const BClipNode* node = &hull->clipnodes[num];
    const BPlane* plane = &hull->planes[node->planenum];
    if (plane->type >= 3) {
        t1 = dotr(p1, plane->normal) - (R)plane->dist;
        t2 = dotr(p2, plane->normal) - (R)plane->dist;
    } else {
        t1 = (R)p1[plane->type] - (R)plane->dist;
        t2 = (R)p2[plane->type] - (R)plane->dist;
    }
#if HP == 1
    /* the engine's t1 / t2 are float locals the compiler stores: the expression in double (the dot product unrounded),
     * then rounded to float (checked against every game log one tick at a time. Rounding the dot product itself before
     * - dist makes every log far worse: the game keeps that in a register) */
    t1 = (float)t1;
    t2 = (float)t2;
#endif
    if (t1 >= 0.0f && t2 >= 0.0f) {
        num = node->children[0];
        goto tail;
    }

    if (t1 >= 0.0f) {
        midf = t1 - DIST_EPSILON;
    } else {
        if (t2 < 0.0f) {
            num = node->children[1];
            goto tail;
        }
        midf = t1 + DIST_EPSILON;
    }
    midf = midf / (t1 - t2);
    if (midf >= 0.0f) { if (midf > 1.0f) midf = 1.0f; }
    else midf = 0.0f;

    pdif = (R)p2f - p1f;
    frac = pdif * midf + p1f;
    mid[0] = (float)(((R)p2[0] - p1[0]) * midf + p1[0]);
    mid[1] = (float)(((R)p2[1] - p1[1]) * midf + p1[1]);
    mid[2] = (float)(((R)p2[2] - p1[2]) * midf + p1[2]);

    int side = (t1 >= 0.0f) ? 0 : 1;

    if (!recursive_hull_check(hull, node->children[side], p1f, (float)frac, p1, mid, trace))
        return 0;

    if (hull_point_contents(hull, node->children[side ^ 1], mid) != CONTENTS_SOLID) {
        /* the far side from mid: mid gets its own buffer (the next pass rewrites mid from p1) */
        v3copy(p1buf, mid);
        num = node->children[side ^ 1];
        p1f = (float)frac;
        p1 = p1buf;
        goto tail;
    }

    if (trace->allsolid)
        return 0;

    if (side) {
        trace->plane_normal[0] = -plane->normal[0];
        trace->plane_normal[1] = -plane->normal[1];
        trace->plane_normal[2] = -plane->normal[2];
        trace->plane_dist = -plane->dist;
    } else {
        v3copy(trace->plane_normal, plane->normal);
        trace->plane_dist = plane->dist;
    }

    if (hull_point_contents(hull, hull->firstclipnode, mid) != CONTENTS_SOLID) {
        trace->fraction = (float)frac;
        v3copy(trace->endpos, mid);
        return 0;
    }

    /* numeric backup: mid landed in solid — step back along the segment */
    for (;;) {
        midf = (R)(midf - 0.05);
        if (midf < 0.0f) break;
        frac = pdif * midf + p1f;
        mid[0] = (float)(((R)p2[0] - p1[0]) * midf + p1[0]);
        mid[1] = (float)(((R)p2[1] - p1[1]) * midf + p1[1]);
        mid[2] = (float)(((R)p2[2] - p1[2]) * midf + p1[2]);
        if (hull_point_contents(hull, hull->firstclipnode, mid) != CONTENTS_SOLID) {
            trace->fraction = (float)frac;
            v3copy(trace->endpos, mid);
            return 0;
        }
    }
    trace->fraction = (float)frac;      /* backed up past 0 */
    v3copy(trace->endpos, mid);
    return 0;
}

/* pmove usehull -> BSP hull index (PM_HullForBsp switch) */
static int bsphull_for_usehull(int usehull) {
    switch (usehull) {
        case 1: return 3;    /* ducked  -> crouch hull */
        case 2: return 0;    /* point   -> point hull */
        case 3: return 2;    /* large */
        default: return 1;   /* standing -> human hull */
    }
}

/* External brush models (ext_models.h): filled by surf_ext.c from SURF_CLIPS. */
ExtModels g_ext;
_Thread_local uint64_t g_door_hits;

static const float k_ext_hull_mins[4][3] = { { 0, 0, 0 }, { -16, -16, -36 }, { -32, -32, -32 }, { -16, -16, -18 } };
static const float k_ext_hull_maxs[4][3] = { { 0, 0, 0 }, { 16, 16, 36 }, { 32, 32, 32 }, { 16, 16, 18 } };

/* an external model's hull: its own clipnodes / planes, lastclipnode = its own count - 1 (as the engine loads a
 * .bsp model: the hull's arrays are that file's) */
static void ext_model_hull(const ExtModel* e, int bsphull, Hull* out) {
    out->clipnodes = e->clipnodes;
    out->planes = e->planes;
    out->firstclipnode = e->headnode[bsphull];
    out->lastclipnode = e->numclipnodes - 1;
    v3copy(out->clip_mins, k_ext_hull_mins[bsphull]);
    v3copy(out->clip_maxs, k_ext_hull_maxs[bsphull]);
}

/* Clip a segment against one hull of a brush model at ent_origin; mirrors the per-entity
 * body of _PM_PlayerTrace. */
static void clip_to_hull(const Hull* h, const float* ent_origin,
                         int usehull, const float* start, const float* end, PmTrace* total) {
    Hull hull = *h;
    float offset[3], start_l[3], end_l[3];
    for (int i = 0; i < 3; i++) {
        offset[i] = hull.clip_mins[i] - g_player_mins[usehull][i] + ent_origin[i];
        start_l[i] = start[i] - offset[i];
        end_l[i] = end[i] - offset[i];
    }
    memset(total, 0, sizeof(*total));
    v3copy(total->endpos, end);
    total->fraction = 1.0f;
    total->allsolid = 1;
    total->ent = -1;

    recursive_hull_check(&hull, hull.firstclipnode, 0.0f, 1.0f, start_l, end_l, total);

    if (total->allsolid) total->startsolid = 1;
    if (total->startsolid) total->fraction = 0.0f;
    if (total->fraction != 1.0f) {
        /* one expression in the engine: its x87 code evaluates it in double and rounds once at the store; float steps
         * (SSE) put the end point 1 ULP off now and then, which can decide a ramp stop thousands of frames later */
        total->endpos[0] = (float)(((R)end[0] - start[0]) * total->fraction + start[0]);
        total->endpos[1] = (float)(((R)end[1] - start[1]) * total->fraction + start[1]);
        total->endpos[2] = (float)(((R)end[2] - start[2]) * total->fraction + start[2]);
    }
}

/* the same for one brush model of the map (world or entity) */
static void clip_to_model(const BspMap* m, const BModel* mod, const float* ent_origin,
                          int usehull, const float* start, const float* end, PmTrace* total) {
    Hull hull;
    bsp_model_hull(m, mod, bsphull_for_usehull(usehull), &hull);
    clip_to_hull(&hull, ent_origin, usehull, start, end, total);
}

void trace_one_model(const BspMap* m, int model, const float* ent_origin, int usehull,
                     const float* start, const float* end, PmTrace* tr) {
    clip_to_model(m, &m->models[model], ent_origin, usehull, start, end, tr);
    tr->ent = 0;
}

/* is the box of start..end inside cells proven empty for every clip model (ext_models.h ExtGrid)? 0 = run the
 * loop. Cells outside the domain (the models' boxes + 40 + 64) are touched by no model's box test. */
int ext_grid_empty(const float* start, const float* end, int usehull) {
    const ExtGrid* g = &g_ext.grid;
    if (!g->on || usehull > 1) return 0;
    int c0[3], c1[3], nc[3];
    for (int k = 0; k < 3; k++) {
        if (start[k] != start[k] || end[k] != end[k]) return 0;          /* NaN (the min / max below would hide one) */
        float lo = start[k] < end[k] ? start[k] : end[k];
        float hi = start[k] > end[k] ? start[k] : end[k];
        float a = (lo - g->org[k]) * g->inv, b = (hi - g->org[k]) * g->inv;
        if (!(a >= -1.0e6f && b <= 1.0e6f && b - a < 3.0f)) return 0;   /* far off, or longer than 4 cells */
        c0[k] = (int)floorf(a);
        c1[k] = (int)floorf(b);
        nc[k] = g->nb[k] * 8;
    }
    for (int z = c0[2]; z <= c1[2]; z++)
        for (int y = c0[1]; y <= c1[1]; y++)
            for (int x = c0[0]; x <= c1[0]; x++) {
                if (x < 0 || y < 0 || z < 0 || x >= nc[0] || y >= nc[1] || z >= nc[2]) continue;
                int t = g->top[((z >> 3) * g->nb[1] + (y >> 3)) * g->nb[0] + (x >> 3)];
                if (t < 0) continue;
                int bit = (((z & 7) * 8 + (y & 7)) * 8) + (x & 7);
                if ((g->bits[(t * 2 + usehull) * 16 + (bit >> 5)] >> (bit & 31)) & 1u) return 0;
            }
    return 1;
}

/* the solids the trace can meet, and how many (ext_models.h ExtNear); NULL: any of them */
static const int32_t* ext_near_solids(const float* start, const float* end, int* n) {
    const ExtNear* g = &g_ext.near_solids;
    int c[3];
    if (!g->on) return 0;
    for (int k = 0; k < 3; k++) {
        float lo = start[k] < end[k] ? start[k] : end[k], hi = start[k] > end[k] ? start[k] : end[k];
        if (!(hi - lo <= EXT_NEAR_TRACE && lo > -1.0e6f && hi < 1.0e6f)) return 0;    /* long, or not a number */
        c[k] = (int)floorf((lo - g->org[k]) * g->inv);
    }
    *n = 0;
    if (c[0] < 0 || c[1] < 0 || c[2] < 0 || c[0] >= g->n[0] || c[1] >= g->n[1] || c[2] >= g->n[2]) return g->list;
    const int32_t* f = g->first + ((size_t)c[2] * g->n[1] + c[1]) * g->n[0] + c[0];
    *n = f[1] - f[0];
    return g->list + f[0];
}

void trace_player(const BspMap* m, int usehull, const float* start, const float* end, PmTrace* tr) {
    PmTrace total;

    TPROF(0);
    TSEC_BEGIN(tw_);
    /* physent 0: world */
    clip_to_model(m, &m->models[0], m->models[0].origin, usehull, start, end, &total);
    *tr = total;
    tr->ent = 0;
    if (total.fraction == 1.0f && !total.startsolid) tr->ent = -1;
    TSEC_END(0, tw_);

    /* solid brush entities; AABB reject padded by hull extents */
    float pad = 40.0f;
    TSEC_BEGIN(ts_);
    /* the map's solids, then the ones past upstream's 128 (g_ext.sol: the game traces them all), in load
       order; ent = i + 1 over both */
    int nsolid = m->numsolids + g_ext.nsol;
    const int32_t* near_solids = ext_near_solids(start, end, &nsolid);
    for (int j = 0; j < nsolid; j++) {
        const int i = near_solids ? near_solids[j] : j;
        const SolidEnt* s = i < m->numsolids ? &m->solids[i] : &g_ext.sol[i - m->numsolids];
        TPROF(1);
        float lo[3], hi[3];
        for (int k = 0; k < 3; k++) {
            lo[k] = (start[k] < end[k] ? start[k] : end[k]) - pad;
            hi[k] = (start[k] > end[k] ? start[k] : end[k]) + pad;
        }
        if (lo[0] > s->absmax[0] || hi[0] < s->absmin[0] ||
            lo[1] > s->absmax[1] || hi[1] < s->absmin[1] ||
            lo[2] > s->absmax[2] || hi[2] < s->absmin[2]) continue;

        TPROF(2);
        TSEC_BEGIN(tsc_);
        clip_to_model(m, &m->models[s->model], s->origin, usehull, start, end, &total);
        if (total.fraction < tr->fraction) {          /* strictly smaller: copy wholesale */
            int ent = i + 1;
            *tr = total;
            tr->ent = ent;
        }
        TSEC_END(2, tsc_);
    }
    TSEC_END(1, ts_);

    /* external models (a server's clip func_walls, origin 0), after the map's solids; not for the point hull
     * (their hull 0 is empty; usehull 2 = the water-jump probe). On the server they link high in the area-node
     * tree and come before the map's func_walls: the order only matters on an exact fraction tie. */
    if (usehull == 2) return;
    if (ext_grid_empty(start, end, usehull)) return;    /* every walk would touch nothing (ExtGrid) */
    const float zero[3] = { 0, 0, 0 };
    TSEC_BEGIN(te_);
    for (int j = 0; j < g_ext.n; j++) {
        const ExtModel* e = &g_ext.m[j];
        TPROF(3);
        float lo[3], hi[3];
        for (int k = 0; k < 3; k++) {
            lo[k] = (start[k] < end[k] ? start[k] : end[k]) - pad;
            hi[k] = (start[k] > end[k] ? start[k] : end[k]) + pad;
        }
        if (lo[0] > e->absmax[0] || hi[0] < e->absmin[0] ||
            lo[1] > e->absmax[1] || hi[1] < e->absmin[1] ||
            lo[2] > e->absmax[2] || hi[2] < e->absmin[2]) continue;

        Hull h;
        TPROF(4);
        TSEC_BEGIN(tec_);
        unsigned tn_ = TPROF_GET(5);
        ext_model_hull(e, bsphull_for_usehull(usehull), &h);
        clip_to_hull(&h, zero, usehull, start, end, &total);
        TPROF_ADD(8, TPROF_GET(5) - tn_);                  /* nodes walked in clip models */
        if (total.fraction == 1.0f && !total.startsolid) TPROF(7);   /* a walk that touched nothing */
        if (total.fraction < tr->fraction) {
            *tr = total;
            tr->ent = m->numsolids + g_ext.nsol + 1 + j;
        }
        TSEC_END(4, tec_);
    }
    TSEC_END(3, te_);
}

/* PM_PointContents: world hull0, currents -> WATER, then contents entities (skin). */
int point_contents(const BspMap* m, const float* p) {
    Hull h0;
    bsp_model_hull(m, &m->models[0], 0, &h0);
    int cont = hull_point_contents(&h0, h0.firstclipnode, p);
    if (cont <= CONTENTS_CURRENT_0 && cont >= CONTENTS_CURRENT_DOWN)
        cont = CONTENTS_WATER;
    else if (cont == CONTENTS_SOLID)
        return CONTENTS_SOLID;

    for (int i = 0; i < m->numcontents; i++) {
        const ContentsEnt* c = &m->contents[i];
        if (c->skin == CONTENTS_EMPTY) continue;     /* skin -1 = render-only, never a volume */
        if (p[0] < c->absmin[0] || p[0] > c->absmax[0] ||
            p[1] < c->absmin[1] || p[1] > c->absmax[1] ||
            p[2] < c->absmin[2] || p[2] > c->absmax[2]) continue;
        float local[3] = { p[0] - c->origin[0], p[1] - c->origin[1], p[2] - c->origin[2] };
        Hull eh;
        bsp_model_hull(m, &m->models[c->model], 0, &eh);
        if (hull_point_contents(&eh, eh.firstclipnode, local) != CONTENTS_EMPTY)
            return c->skin;
    }
    return cont;
}

/* SV_TouchLinks containment: trigger model's hull selected by the PLAYER's box size,
 * queried at player origin in trigger-local space. Interior of a trigger brush reads SOLID. */
int trigger_contains(const BspMap* m, const Trigger* t, int usehull, const float* origin) {
    /* No AABB precheck here: the trigger's clipnode hull is pre-expanded by the
     * player hull, so containment legitimately extends up to 36u beyond the brush
     * AABB. Callers precheck player-box vs trigger-box (engine BoundsIntersect). */
    Hull h;
    bsp_model_hull(m, &m->models[t->model], bsphull_for_usehull(usehull), &h);
    float local[3];
    for (int i = 0; i < 3; i++) {
        float off = h.clip_mins[i] - g_player_mins[usehull][i] + t->origin[i];
        local[i] = origin[i] - off;
    }
    return hull_point_contents(&h, h.firstclipnode, local) == CONTENTS_SOLID;
}

/* (core/pstate.h, core/ext_models.h ExtVol) SV_TouchLinks for the gravity / friction volumes - the player's
 * absmin / absmax (origin + hull box, padded by 1 as SV_LinkEdict) against the volume's, then the exact test (the
 * volume's clip hull for the player's size at the origin, as trigger_contains); GravityTouch / ChangeFriction set the
 * value. g_ext.vol is in the engine's touch order: the last touched wins. */
/* SV_TouchLinks' box test: the player's absmin / absmax at origin (hull usehull), padded by 1, against the volume's */
static int ext_vol_box(const ExtVol* v, const float* origin, int usehull) {
    for (int k = 0; k < 3; k++) {
        float lo = origin[k] + g_player_mins[usehull][k];
        float hi = origin[k] + g_player_maxs[usehull][k];
        lo -= 1.0f;
        hi += 1.0f;
        if (lo > v->absmax[k] || hi < v->absmin[k]) return 0;
    }
    return 1;
}

/* the player box at origin touches volume v: the box test and then the hull test (trigger_contains) */
static int ext_vol_touching(const BspMap* m, const ExtVol* v, const float* origin, int usehull) {
    if (!ext_vol_box(v, origin, usehull)) return 0;
    Trigger t;
    t.model = v->model;
    t.origin[0] = v->origin[0]; t.origin[1] = v->origin[1]; t.origin[2] = v->origin[2];
    return trigger_contains(m, &t, usehull, origin);
}

int ext_touch_vols(const BspMap* m, SurfState* st, int usehull) {
    int n = 0;
    for (int i = 0; i < g_ext.nvol; i++) {
        const ExtVol* v = &g_ext.vol[i];
        if (v->kind == EXT_VOL_NOBHOP) continue;     /* read by ext_prethink, sets nothing */
        if (!ext_vol_touching(m, v, st->origin, usehull)) continue;
        if (v->kind == EXT_VOL_GRAVITY) st_set_pgravity(st, v->value);
        else if (v->kind == EXT_VOL_PAD) {           /* a launch pad fires on the ground only */
            if (st->onground == -1) continue;
            st->velocity[2] = v->value;
        } else if (v->kind == EXT_VOL_FRICTION) st_set_pfriction(st, v->value);
        n++;
    }
    return n;
}

/* Surf Gateway's auto-bhop plugin (core/ext_models.h EXT_VOL_NOBHOP): its PlayerPreThink, before the tick */
int ext_prethink(const BspMap* m, SurfState* st, int buttons, int usehull) {
    if (!g_ext.autobhop) return 0;
    /* in an sg_nobhopzone: the plugin is off, CS's rules. Box only: liminal's zones are zhlt_noclip (hulls 1-3 empty), the
     * engine never touches them with a player (SV_TouchLinks wants SOLID in the player's hull), so the plugin tests the
     * box (liminal's are 64 u slabs standing on floors - at the valley bottoms of its curved ramps, where a held jump
     * would launch the player) */
    for (int i = 0; i < g_ext.nvol; i++)
        if (g_ext.vol[i].kind == EXT_VOL_NOBHOP && ext_vol_box(&g_ext.vol[i], st->origin, usehull)) return 0;
    st->fuser2 = 0.0f;                               /* no stamina */
    if (st->onground == -1 || !(buttons & SURF_IN_JUMP) || st->waterjumptime != 0.0f) return 0;
    /* a fresh press only, as CS's jump (oldbuttons = jump held on the last tick, PM_Jump sets it): the WR skims valley
     * bottoms and lands on the start ledge with jump held for 3-7 ground ticks and never launches */
    if (st->oldbuttons & SURF_IN_JUMP) return 0;
    /* on a launch pad (an sg_autobhopzone with a message, EXT_VOL_PAD) its own speed, not 250: the demos' 9 launches all
     * held jump and left at the message alone (ext_touch_vols set it at the landing tick's end) - the pad is the plugin's
     * zone with its own jump speed */
    for (int i = 0; i < g_ext.nvol; i++)
        if (g_ext.vol[i].kind == EXT_VOL_PAD && ext_vol_touching(m, &g_ext.vol[i], st->origin, usehull)) return 0;
    float p[3];                                      /* pev->waterlevel >= 2 (PM_CheckWater's two lower points) */
    p[0] = st->origin[0] + (g_player_mins[usehull][0] + g_player_maxs[usehull][0]) * 0.5f;
    p[1] = st->origin[1] + (g_player_mins[usehull][1] + g_player_maxs[usehull][1]) * 0.5f;
    p[2] = st->origin[2] + g_player_mins[usehull][2] + 1;
    int c = point_contents(m, p);
    if (c <= CONTENTS_WATER && c > CONTENTS_TRANSLUCENT) {
        p[2] = st->origin[2] + (g_player_mins[usehull][2] + g_player_maxs[usehull][2]) * 0.5f;
        c = point_contents(m, p);
        if (c <= CONTENTS_WATER && c > CONTENTS_TRANSLUCENT) return 0;
    }
    st->velocity[2] = (float)(st->velocity[2] + 250.0f);
    return 1;
}

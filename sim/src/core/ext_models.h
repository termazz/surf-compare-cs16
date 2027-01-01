/* ext_models.h - brush models loaded from their own .bsp files, outside the map.
 *
 * Surf Gateway's servers spawn collision-only "clip models" (models/<x>clips/*.bsp) as func_walls at origin 0 over
 * the map's studio-model rock. Each file has its own planes and clipnodes (int16 children: they cannot join the
 * map's arrays), so each keeps them: a hull points at the file's own slices, as the engine loads an external brush
 * model. trace_player traces them after the map's solids; nothing else in the tick sees them (not contents, not
 * triggers). surf_ext.c fills the table from SURF_CLIPS. */
#ifndef EXT_MODELS_H
#define EXT_MODELS_H

#include "sim.h"

#define MAX_EXT_MODELS 128

typedef struct {
    const BClipNode* clipnodes;     /* this file's clipnodes / planes: children and plane numbers are file-relative */
    const BPlane* planes;
    int32_t numplanes, numclipnodes;
    int32_t headnode[4];
    float absmin[3], absmax[3];     /* the model's box at origin 0, padded by 1 as SV_LinkEdict */
} ExtModel;

/* Cells proven empty in every clip model's player hulls. A walk that reaches only EMPTY leaves
 * leaves fraction 1 and changes nothing in trace_player, so a trace whose box lies in such cells skips the clip-model
 * loop. A cell is empty for a hull when the cell grown by EXT_GRID_MARGIN reaches only EMPTY leaves in every model
 * whose box (+ 40, the loop's pad) it touches (the walk's points stay within DIST_EPSILON of the half-spaces it
 * descends: the margin covers them). Two levels: blocks of 8^3 cells; built by surf_ext.c (SURF_EXT_GRID = cell size,
 * default 32; 0 = off). */
#define EXT_GRID_MARGIN 2.0
typedef struct {
    int32_t on;                     /* 0 = no grid: every trace runs the loop */
    float org[3], cell, inv;        /* the domain's low corner, cell size, 1 / cell */
    int32_t nb[3], ntop, npool;     /* blocks per axis; top entries; pool blocks */
    const int32_t* top;             /* per block: -1 = every cell empty, else its pool block */
    const uint32_t* bits;           /* per pool block, per usehull 0 / 1: 16 words, a bit = not proven empty */
} ExtGrid;

/* Which of the map's solid brush entities a short trace can meet, by the cell its low corner is in, in the order trace_player goes through them;
 * every other one fails the loop's box test. surf_ext_solid_grid builds it, for programs that fly many players;
 * without it (on = 0) and for longer traces the loop goes through all. */
#define EXT_NEAR_TRACE 64.0f        /* the longest trace the lists hold for, along each axis */
typedef struct {
    int32_t on, n[3];
    float org[3], inv;              /* the grid's low corner, 1 / cell */
    const int32_t* first;           /* per cell: where its list begins; one more at the end */
    const int32_t* list;            /* solids, as trace_player counts them */
} ExtNear;

/* The map's own solid brush entities past upstream's MAX_SOLIDS (128: bsp.c
 * parse_entities stops adding there, silently - surf_toba has 236, its #12 func_wall *157 among the dropped, the game
 * collides with it). surf_ext_fix_solids puts them here in load order; trace_player traces them right after the
 * map's solids (ent = numsolids + 1 + k), before the clip models. Plain SolidEnts (model index into the map's own
 * models, origin, box). SURF_SOLID_OVERFLOW=0 = none.
 * button_target (HL SDK CButtonTarget::Spawn: SOLID_BSP, MOVETYPE_PUSH - a shootable plate, always solid) is not
 * in upstream's solid classes: every one goes into this table too, in load order with the overflow (surf_nfsdrag's 7:
 * in the game a player stops dead on *88's end face). SURF_BUTTON_TARGET=0 = none. */
#define MAX_EXT_SOLIDS 384

/* (core/pstate.h) The volumes that set the player's own gravity / friction - trigger_gravity (value = its
 * "gravity" key, (float)atof) and func_friction (value = (float)(atof(modifier) / 100.0)), both SOLID_TRIGGER brush
 * models. In SV_TouchLinks order (surf_ext.c sorts them by the engine's area node, then entity order), so a player in
 * two overlapping volumes ends with the one the engine touches last. Box = SV_LinkEdict's absmin / absmax: the model's
 * bounds spread by 1 (Mod_LoadSubmodels) + origin, padded by 1. surf_ext_fix_solids fills it (SURF_PVOLS=0: none).
 * Upstream's trigger table (MAX_TRIGGERS 128) has no room: surf_balding
 * has 124 triggers and 48 of these. */
#define MAX_EXT_VOLS 256
#define EXT_VOL_GRAVITY 1
#define EXT_VOL_FRICTION 2
/* Surf Gateway's launch pads (surf_liminal_b1) - a trigger_multiple named sg_autobhopzone: a player ON THE GROUND
 * at the end of a tick touching it gets vz = its "message" ((float)atof) for the next tick (the WR's and #2's 9
 * launches: landed, then the move at message - half gravity; in the pad's box in the air: nothing). One without a
 * message (balding's *300, a big zone) is a plain auto-bhop zone: left out. Whether the server also wants jump held is
 * not known (every launch in the demos held it). SURF_SG_PADS=0 = none */
#define EXT_VOL_PAD 3
/* Surf Gateway's auto-bhop plugin (surf_liminal_b1: an info_target named bhop_alwayson). Both liminal demos' 6
 * ground jumps leave at vz 250 (CS's jump: 268.33; a free run through each arc with CS's jump misses the demo's height
 * by 5.4..5.8 u, balding's CS jumps by 0.26) and no stamina drag after: the classic AMXX plugin's PlayerPreThink -
 * before the move, fuser2 = 0, and on the ground (FL_ONGROUND = the last tick's onground) with jump freshly pressed
 * (oldbuttons clear, as CS's jump: the WR holds jump through many ground touches and never launches there), not in
 * water (waterlevel < 2), not leaping out of it: velocity[2] += 250. PM then finds vz > 180 = in the air: no CS jump,
 * no bunnyhop cap, no stamina. A trigger_multiple named sg_nobhopzone (liminal's six floor slabs) =
 * the plugin is off for a player whose box overlaps its box at the tick's start: CS's own jump there (box only: the
 * zones are zhlt_noclip, hulls 1-3 empty - the engine never touches them with a player, the plugin must test boxes). g_ext.autobhop: the BSP's
 * bhop_alwayson (SURF_AUTOBHOP=0 off, =1 on for any map); its zones go in the volume table only when it is on. On a
 * launch pad (EXT_VOL_PAD) the pad's own speed, no 250 on top (the demos' 9 pad launches all held jump).
 * Not seen in the demos: a jump in a zone, a jump over 300 u/s (the cap: assumed off - the speed before PM).
 * The local game does CS's jump (no plugin). */
#define EXT_VOL_NOBHOP 4
typedef struct {
    int32_t kind, model;
    float origin[3];
    float absmin[3], absmax[3];
    float value;
} ExtVol;

typedef struct {
    int32_t n;
    ExtModel m[MAX_EXT_MODELS];
    ExtGrid grid;
    ExtNear near_solids;
    int32_t nsol;                   /* the map's solid entities past upstream's cap + the button_targets */
    SolidEnt sol[MAX_EXT_SOLIDS];
    int32_t nvol;                   /* gravity / friction volumes, SV_TouchLinks order */
    ExtVol vol[MAX_EXT_VOLS];
    int32_t autobhop;               /* Surf Gateway's auto-bhop plugin on (EXT_VOL_NOBHOP above) */
    int32_t nbt;                    /* how many of sol are button_targets (MAX_EXT_SOLIDS above) */
    int32_t ndoor;                  /* doors that open when the player touches them (surf_ext.c, SURF_DOORS=1) */
    int8_t door_of[MAX_SOLIDS];     /* each solid's door, counted from 1 (0: none) */
} ExtModels;

extern ExtModels g_ext;             /* trace_x87.c; empty = the map alone */
/* PM_AddToTouched, for the doors only: the move ran into a solid, or stands on it (ent as in PmTrace) */
extern _Thread_local uint64_t g_door_hits;   /* a bit for each door this thread's ticks have touched */
static __inline void ext_touched(int32_t ent) {
    if (g_ext.ndoor && ent > 0 && ent <= MAX_SOLIDS && g_ext.door_of[ent - 1]) g_door_hits |= 1ull << (g_ext.door_of[ent - 1] - 1);
}
int ext_grid_empty(const float* start, const float* end, int usehull);   /* trace_x87.c: 1 = the loop is skipped */
/* SV_TouchLinks' part for the gravity / friction volumes at the state's (post-move) origin and hull: every
 * volume touched sets the state's value, in order (the last wins); returns how many were touched (trace_x87.c) */
int ext_touch_vols(const BspMap* m, SurfState* st, int usehull);
/* the auto-bhop plugin's PlayerPreThink (EXT_VOL_NOBHOP above) on the state before a tick; buttons = the cmd's;
 * returns 1 when it launched (trace_x87.c). A no-op unless g_ext.autobhop */
int ext_prethink(const BspMap* m, SurfState* st, int buttons, int usehull);

#endif

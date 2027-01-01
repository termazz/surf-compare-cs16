/* surf_ext.h - additions to the upstream C core (see surf_ext.c). */
#ifndef SURF_EXT_H
#define SURF_EXT_H

#include "surfcore.h"

/* Clear the single-step API's per-SurfSim bookkeeping (push-once triggers of env slot 0,
 * stuck-retry state) so the next rollout starts independent of earlier ones. */
void surf_ext_reset_single(SurfSim* s);

/* The same bookkeeping as plain data, to save and restore a rollout's start:
 * pp = PmPersist {stuck_idx, stuck_last_tick}, once = env slot 0's used push-once triggers. */
void surf_ext_get_single(const SurfSim* s, int32_t pp[2], uint64_t once[2]);
void surf_ext_set_single(SurfSim* s, const int32_t pp[2], const uint64_t once[2]);

/* Doors that open when a player touches them (SURF_DOORS=1; else every door stays as the map has it): bhop blocks that sink
 * under the player. The engine moves them after the player's move, and the player who stands on one with them, so a log's
 * position before a frame is not the one after the frame before. surf_ext_doors_move does that: call it between two ticks.
 * A player's doors are plain data like the above; surf_ext_set_doors(s, d) puts them where d has them, 0 all back. */
#define SURF_DOORS_MAX 6
typedef struct { uint16_t d[SURF_DOORS_MAX]; } SurfDoors;   /* for each door that isn't shut: its number << 10 | for how many ticks */
void surf_ext_doors_move(SurfSim* s, SurfState* st);
void surf_ext_get_doors(SurfDoors* d);
void surf_ext_set_doors(SurfSim* s, const SurfDoors* d);

/* Drop the brush entities the game spawns not solid (see surf_ext.c); call right after surf_create. */
int surf_ext_fix_solids(SurfSim* s);

/* The clip models' empty-cell grid (core/ext_models.h ExtGrid) for the loaded SURF_CLIPS; after fix_solids. */
void surf_ext_clip_grid(void);
extern double surf_ext_grid_margin, surf_ext_grid_pad;   /* for tests only */

/* Lists of the solids near each place, so that a tick needn't go through all of them (core/ext_models.h ExtNear); after
 * fix_solids. The results are the same with and without. */
void surf_ext_solid_grid(const SurfSim* s);

/* Conveyors: CBasePlayer::Jump's momentum (velocity += basevelocity on a jump press on a conveyor, in PlayerPreThink)
 * on (default) / off. Off when a tick starts from a game log's pre state, which is after PreThink and holds it. */
void surf_ext_conveyor_jump(int on);

/* The loaded map (a const BspMap*, see upstream sim.h) and the physics settings. */
const void* surf_ext_map(const SurfSim* s);
const SurfPhys* surf_ext_phys(const SurfSim* s);

#endif

/* Per-map values, from the environment (the page sets them in the module's ENV); unset = surf_boreas_b3's.
 *   SURF_ZONE   x0,y0,z0,x1,y1,z1  the end-zone trigger box (the standing hull, 16 / 36 u, touching it = entry)
 *   SURF_ZONE_HULL  the trigger brush's own hull (mapcfg_zone_hull below; set = also required for an entry)
 *   SURF_DATUM  z                  energy datum: energy = sqrt(v^2 + 2g (z - datum)), below every point of a run
 *   SURF_MAXVEL v                  sv_maxvelocity (per component)
 *   SURF_T0     frame              timer start: the clock sums msec from this frame on
 *   SURF_GRAVITY g                 sv_gravity (default 800; skate maps: 0 = the server's zero player gravity)
 */
#ifndef SURF_MAPCFG_H
#define SURF_MAPCFG_H
#include <stdio.h>
#include <stdlib.h>

static void mapcfg_zone(float box[6]) {
    static const float def[6] = {6816, 8192, 224, 11720, 12816, 2880};
    const char* e = getenv("SURF_ZONE");
    for (int i = 0; i < 6; i++) box[i] = def[i];
    if (e && *e) {
        float b[6];
        if (sscanf(e, "%f,%f,%f,%f,%f,%f", &b[0], &b[1], &b[2], &b[3], &b[4], &b[5]) == 6)
            for (int i = 0; i < 6; i++) box[i] = b[i];
        else fprintf(stderr, "SURF_ZONE: want x0,y0,z0,x1,y1,z1, got %s (using surf_boreas_b3's)\n", e);
    }
}

static double mapcfg_num(const char* name, double def) {
    const char* e = getenv(name);
    return e && *e ? atof(e) : def;
}

static double mapcfg_datum(void) { return mapcfg_num("SURF_DATUM", 224); }
static float mapcfg_maxvel(void) { return (float)mapcfg_num("SURF_MAXVEL", 8000); }
/* Surf Gateway's skate maps run with the player's gravity ~0 (a server plugin: skate_maya_beta's demo has 800 in its
 * movevars, yet the WR's z stays put for 30 s and its vz holds 421 for 80 frames); PM multiplies the two, so
 * sv_gravity 0 is the same move */
static float mapcfg_gravity(void) { return (float)mapcfg_num("SURF_GRAVITY", 800); }
static int mapcfg_t0(void) { return (int)mapcfg_num("SURF_T0", 290); }
/* CS's bunnyhop cap; SURF_BHOPCAP=0 = none, on servers without it */
static int mapcfg_bhop_cap(void) { const char* e = getenv("SURF_BHOPCAP"); return !(e && e[0] == '0'); }

/* SURF_ZONE_HULL: the stop trigger brush's own clip hull. The engine fires a
 * brush trigger only with the origin inside it (SV_TouchLinks: hull point contents), and a trigger need not fill its
 * box (surf_toba's is a ring round the tower top). "<root hull 1>,<root hull 3>;<type>,<nx>,<ny>,<nz>,<dist>,<c0>,<c1>;..."
 * children >= 0 index the list, < 0 are contents (-2 = solid = inside). Unset / empty = the box alone. */
#define MAPCFG_ZH_MAX 1024
typedef struct { int type, c0, c1; float n[3], dist; } MapcfgZn;
static MapcfgZn g_zh[MAPCFG_ZH_MAX];
static int g_zh_n = -1, g_zh_root[2];

static int mapcfg_zone_hull(void) {
    if (g_zh_n >= 0) return g_zh_n;
    g_zh_n = 0;
    const char* e = getenv("SURF_ZONE_HULL");
    if (!e || !*e) return 0;
    int used = 0;
    if (sscanf(e, "%d,%d;%n", &g_zh_root[0], &g_zh_root[1], &used) != 2) { fprintf(stderr, "SURF_ZONE_HULL: bad header\n"); exit(2); }
    for (const char* p = e + used; *p && g_zh_n < MAPCFG_ZH_MAX;) {
        MapcfgZn* z = &g_zh[g_zh_n];
        int k = 0;
        if (sscanf(p, "%d,%f,%f,%f,%f,%d,%d%n", &z->type, &z->n[0], &z->n[1], &z->n[2], &z->dist, &z->c0, &z->c1, &k) != 7) {
            fprintf(stderr, "SURF_ZONE_HULL: bad node %d\n", g_zh_n);
            exit(2);
        }
        g_zh_n++;
        p += k;
        if (*p == ';') p++;
    }
    return g_zh_n;
}

/* hull point contents of the trigger (hull 1 = standing), as the engine's SV_HullPointContents */
static int mapcfg_zone_contents(const float* q) {
    int n = g_zh_root[0];
    while (n >= 0) {
        const MapcfgZn* z = &g_zh[n];
        float d = (z->type < 3 ? q[z->type] : z->n[0] * q[0] + z->n[1] * q[1] + z->n[2] * q[2]) - z->dist;
        n = d < 0 ? z->c1 : z->c0;
    }
    return n;
}

/* SURF_ZONE_REACH x0,y0,z0,x1,y1,z1,r: a button map's end = the origin within
 * r of the stop button's box (its +use reach) instead of the zone box; "" = off */
static int mapcfg_zone_reach(float r[7]) {
    const char* e = getenv("SURF_ZONE_REACH");
    if (!e || !*e) return 0;
    if (sscanf(e, "%f,%f,%f,%f,%f,%f,%f", &r[0], &r[1], &r[2], &r[3], &r[4], &r[5], &r[6]) != 7) {
        fprintf(stderr, "SURF_ZONE_REACH: want x0,y0,z0,x1,y1,z1,r, got %s\n", e);    /* never off silently */
        exit(2);
    }
    return 1;
}

static int mapcfg_reach_in(const float r[7], const float* q) {
    double d2 = 0;
    for (int k = 0; k < 3; k++) {
        double d = q[k] < r[k] ? (double)r[k] - q[k] : q[k] > r[k + 3] ? (double)q[k] - r[k + 3] : 0.0;
        d2 += d * d;
    }
    return d2 <= (double)r[6] * r[6];
}

/* the standing hull touches the box, and (SURF_ZONE_HULL) the origin is inside the trigger's own hull; with
 * SURF_ZONE_REACH the button's reach instead */
static int mapcfg_in_zone(const float box[6], const float* q) {
    static int reach_on = -1;
    static float reach[7];
    if (reach_on < 0) reach_on = mapcfg_zone_reach(reach);
    if (reach_on) return mapcfg_reach_in(reach, q);
    if (!(q[0] + 16 >= box[0] && q[0] - 16 <= box[3] && q[1] + 16 >= box[1] && q[1] - 16 <= box[4] &&
          q[2] + 36 >= box[2] && q[2] - 36 <= box[5]))
        return 0;
    return mapcfg_zone_hull() == 0 || mapcfg_zone_contents(q) == -2;
}
/* is the server's come-in rule on (not SURF_ZONE_GRAZE=1, not a button map), and does the origin's step a -> b cross the
 * trigger's own bounds (box = SURF_ZONE) */
static int mapcfg_comein_on(void) {
    float r[7];
    const char* e = getenv("SURF_ZONE_GRAZE");
    return !(e && atoi(e) > 0) && !mapcfg_zone_reach(r);
}
static int mapcfg_came_in(const float box[6], const float* a, const float* b) {
    double t0 = 0, t1 = 1;
    for (int k = 0; k < 3; k++) {
        double d = (double)b[k] - a[k];
        if (fabs(d) < 1e-9) {
            if (a[k] < box[k] || a[k] > box[3 + k]) return 0;
            continue;
        }
        double u = (box[k] - a[k]) / d, v = (box[3 + k] - a[k]) / d;
        t0 = fmax(t0, fmin(u, v));
        t1 = fmin(t1, fmax(u, v));
        if (t0 > t1) return 0;
    }
    return 1;
}
#endif

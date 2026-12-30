/* keepout.h - forbidden regions for the player origin that the BSP does not know about (e.g. a
 * wall that collides on the server but not in a local session). File format, one region per
 * line: zmin zmax x1 y1 x2 y2 x3 y3 ...  (a vertical prism over a simple polygon; '#' comments).
 * A plan whose origin enters a region is treated like a teleport (fatal). */
#ifndef KEEPOUT_H
#define KEEPOUT_H
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define KO_MAXR 16
#define KO_MAXV 256
typedef struct { int n; double zmin, zmax, x[KO_MAXV], y[KO_MAXV], bx0, by0, bx1, by1; } KoRegion;
static KoRegion ko_reg[KO_MAXR];
static int ko_n;

/* Under NVRTC (a GPU build, not in this repository) only the run-time checks below are compiled, not the loaders */
#ifndef __CUDACC_RTC__
static int ko_load(const char* path) {
    FILE* f = fopen(path, "r");
    if (!f) { fprintf(stderr, "cannot open keepout %s\n", path); return -1; }
    static char line[65536];
    while (fgets(line, sizeof line, f) && ko_n < KO_MAXR) {
        if (line[0] == '#' || strlen(line) < 5) continue;
        KoRegion* r = &ko_reg[ko_n];
        char* p = line;
        r->zmin = strtod(p, &p); r->zmax = strtod(p, &p);
        r->n = 0;
        for (;;) {
            char* q;
            double x = strtod(p, &q);
            if (q == p) break;
            p = q;
            double y = strtod(p, &q);
            if (q == p) break;
            p = q;
            if (r->n < KO_MAXV) { r->x[r->n] = x; r->y[r->n] = y; r->n++; }
        }
        if (r->n < 3) continue;
        r->bx0 = r->bx1 = r->x[0]; r->by0 = r->by1 = r->y[0];
        for (int i = 1; i < r->n; i++) {
            if (r->x[i] < r->bx0) r->bx0 = r->x[i];
            if (r->x[i] > r->bx1) r->bx1 = r->x[i];
            if (r->y[i] < r->by0) r->by0 = r->y[i];
            if (r->y[i] > r->by1) r->by1 = r->y[i];
        }
        ko_n++;
    }
    fclose(f);
    return ko_n;
}
#endif

/* ---- visible model triangles (models=: int32 count, then 9 floats each): the player box (shrunk by ko_shrink so that
 * riding a ramp whose model sits on its clip brush is not a hit) must not touch a triangle, and
 * the origin's path between ticks must not cross one ---- */
#include <math.h>
#include <stdint.h>
#include "core/pstate.h"        /* the free-fall vz at the player's own gravity */
#define KO_CELL 128.0
static float* ko_tri;                   /* 9 floats per triangle */
static int ko_ntri;
static double ko_shrink = 4.0;
static uint64_t* ko_hkey; static int* ko_hstart; static int* ko_hcount; static int* ko_list;
static uint64_t ko_hcap;
static int ko_mesh_on;

static uint64_t ko_key(int ix, int iy, int iz) {
    return ((uint64_t)(uint32_t)(ix + 1048576) << 42) ^ ((uint64_t)(uint32_t)(iy + 1048576) << 21) ^ (uint64_t)(uint32_t)(iz + 1048576);
}
static uint64_t ko_hash(uint64_t k) { k ^= k >> 33; k *= 0xff51afd7ed558ccdULL; k ^= k >> 33; return k; }
static int64_t ko_slot(uint64_t k, int insert) {
    uint64_t h = ko_hash(k) & (ko_hcap - 1);
    while (ko_hkey[h] != ~0ULL) {
        if (ko_hkey[h] == k) return (int64_t)h;
        h = (h + 1) & (ko_hcap - 1);
    }
    if (!insert) return -1;
    ko_hkey[h] = k;
    return (int64_t)h;
}
static void ko_tri_cells(const float* t, int* lo, int* hi) {
    for (int a = 0; a < 3; a++) {
        float mn = fminf(fminf(t[a], t[3 + a]), t[6 + a]), mx = fmaxf(fmaxf(t[a], t[3 + a]), t[6 + a]);
        lo[a] = (int)floor(mn / KO_CELL); hi[a] = (int)floor(mx / KO_CELL);
    }
}
#ifndef __CUDACC_RTC__
static int ko_load_tris(const char* path) {
    FILE* f = fopen(path, "rb");
    if (!f) { fprintf(stderr, "cannot open %s\n", path); return -1; }
    int n;
    if (fread(&n, 4, 1, f) != 1) { fclose(f); return -1; }
    ko_tri = (float*)malloc((size_t)n * 36);
    if (fread(ko_tri, 36, (size_t)n, f) != (size_t)n) { fclose(f); return -1; }
    fclose(f);
    /* keep triangles inside the playable world (the skybox's 3D models lie far outside) */
    int m = 0;
    for (int i = 0; i < n; i++) {
        const float* t = ko_tri + 9 * i;
        int out = 0;
        for (int k = 0; k < 9; k++) if (fabsf(t[k]) > 17000) out = 1;
        if (!out) { if (m != i) memcpy(ko_tri + 9 * m, t, 36); m++; }
    }
    ko_ntri = m;
    /* count cell entries */
    size_t entries = 0;
    for (int i = 0; i < m; i++) {
        int lo[3], hi[3];
        ko_tri_cells(ko_tri + 9 * i, lo, hi);
        entries += (size_t)(hi[0] - lo[0] + 1) * (hi[1] - lo[1] + 1) * (hi[2] - lo[2] + 1);
    }
    ko_hcap = 1;
    while (ko_hcap < entries * 2 + 1024) ko_hcap <<= 1;
    ko_hkey = (uint64_t*)malloc(ko_hcap * 8); memset(ko_hkey, 0xff, ko_hcap * 8);
    ko_hcount = (int*)calloc(ko_hcap, sizeof(int)); ko_hstart = (int*)calloc(ko_hcap, sizeof(int));
    ko_list = (int*)malloc(entries * sizeof(int));
    for (int pass = 0; pass < 2; pass++) {
        if (pass == 1) {                       /* prefix sums, then fill */
            int s = 0;
            for (uint64_t h = 0; h < ko_hcap; h++) { ko_hstart[h] = s; s += ko_hcount[h]; ko_hcount[h] = 0; }
        }
        for (int i = 0; i < m; i++) {
            int lo[3], hi[3];
            ko_tri_cells(ko_tri + 9 * i, lo, hi);
            for (int x = lo[0]; x <= hi[0]; x++) for (int y = lo[1]; y <= hi[1]; y++) for (int z = lo[2]; z <= hi[2]; z++) {
                int64_t h = ko_slot(ko_key(x, y, z), 1);
                if (pass == 1) ko_list[ko_hstart[h] + ko_hcount[h]] = i;
                ko_hcount[h]++;
            }
        }
    }
    ko_mesh_on = 1;
    return m;
}
#endif

/* triangle vs axis-aligned box (Akenine-Moller separating axis test) */
static int ko_axis(const double* a, const double* v0, const double* v1, const double* v2, const double* h) {
    double p0 = a[0] * v0[0] + a[1] * v0[1] + a[2] * v0[2], p1 = a[0] * v1[0] + a[1] * v1[1] + a[2] * v1[2],
           p2 = a[0] * v2[0] + a[1] * v2[1] + a[2] * v2[2];
    double r = h[0] * fabs(a[0]) + h[1] * fabs(a[1]) + h[2] * fabs(a[2]);
    double mn = fmin(p0, fmin(p1, p2)), mx = fmax(p0, fmax(p1, p2));
    return mn > r || mx < -r;                  /* 1 = separated */
}
static int ko_tri_box(const float* t, const double* c, const double* h) {
    double v[3][3], e[3][3];
    for (int k = 0; k < 3; k++) for (int a = 0; a < 3; a++) v[k][a] = t[3 * k + a] - c[a];
    for (int a = 0; a < 3; a++) {
        double mn = fmin(v[0][a], fmin(v[1][a], v[2][a])), mx = fmax(v[0][a], fmax(v[1][a], v[2][a]));
        if (mn > h[a] || mx < -h[a]) return 0;
    }
    for (int a = 0; a < 3; a++) { e[0][a] = v[1][a] - v[0][a]; e[1][a] = v[2][a] - v[1][a]; e[2][a] = v[0][a] - v[2][a]; }
    double n[3] = {e[0][1] * e[1][2] - e[0][2] * e[1][1], e[0][2] * e[1][0] - e[0][0] * e[1][2], e[0][0] * e[1][1] - e[0][1] * e[1][0]};
    if (ko_axis(n, v[0], v[1], v[2], h)) return 0;
    for (int i = 0; i < 3; i++) for (int j = 0; j < 3; j++) {
        double u[3] = {0, 0, 0}, a[3];
        u[j] = 1;
        a[0] = u[1] * e[i][2] - u[2] * e[i][1]; a[1] = u[2] * e[i][0] - u[0] * e[i][2]; a[2] = u[0] * e[i][1] - u[1] * e[i][0];
        if (ko_axis(a, v[0], v[1], v[2], h)) return 0;
    }
    return 1;
}
/* segment p->q vs triangle (Moller-Trumbore) */
static int ko_seg_tri(const float* t, const float* p, const float* q) {
    double e1[3], e2[3], d[3], s[3], hh[3], qq[3];
    for (int a = 0; a < 3; a++) { e1[a] = t[3 + a] - t[a]; e2[a] = t[6 + a] - t[a]; d[a] = q[a] - p[a]; s[a] = p[a] - t[a]; }
    hh[0] = d[1] * e2[2] - d[2] * e2[1]; hh[1] = d[2] * e2[0] - d[0] * e2[2]; hh[2] = d[0] * e2[1] - d[1] * e2[0];
    double det = e1[0] * hh[0] + e1[1] * hh[1] + e1[2] * hh[2];
    if (fabs(det) < 1e-12) return 0;
    double u = (s[0] * hh[0] + s[1] * hh[1] + s[2] * hh[2]) / det;
    if (u < 0 || u > 1) return 0;
    qq[0] = s[1] * e1[2] - s[2] * e1[1]; qq[1] = s[2] * e1[0] - s[0] * e1[2]; qq[2] = s[0] * e1[1] - s[1] * e1[0];
    double w = (d[0] * qq[0] + d[1] * qq[1] + d[2] * qq[2]) / det;
    if (w < 0 || u + w > 1) return 0;
    double tt = (e2[0] * qq[0] + e2[1] * qq[1] + e2[2] * qq[2]) / det;
    return tt >= 0 && tt <= 1;
}
/* triangles the white= run touches in free flight are allowed (ko_white, see ko_mesh_whitelist) */
static unsigned char* ko_white;

/* 1 if the player (standing hull, shrunk) at q touches model geometry or its path from p crossed it;
 * *which = triangle index. mark=1: instead whitelist every triangle hit, return the count */
static int ko_mesh_scan(const float* p, const float* q, int* which, int mark) {
    if (!ko_mesh_on) return 0;
    int marked = 0;
    double h[3] = {16 - ko_shrink, 16 - ko_shrink, 36 - ko_shrink}, c[3] = {q[0], q[1], q[2]};
    int lo[3], hi[3];
    for (int a = 0; a < 3; a++) {
        double mn = fmin(p[a], q[a]) - h[a], mx = fmax(p[a], q[a]) + h[a];
        lo[a] = (int)floor(mn / KO_CELL); hi[a] = (int)floor(mx / KO_CELL);
    }
    for (int x = lo[0]; x <= hi[0]; x++) for (int y = lo[1]; y <= hi[1]; y++) for (int z = lo[2]; z <= hi[2]; z++) {
        int64_t s = ko_slot(ko_key(x, y, z), 0);
        if (s < 0) continue;
        for (int k = 0; k < ko_hcount[s]; k++) {
            int i = ko_list[ko_hstart[s] + k];
            if (ko_white && ko_white[i] && !mark) continue;
            const float* t = ko_tri + 9 * i;
            if (ko_tri_box(t, c, h) || ko_seg_tri(t, p, q)) {
                if (!mark) { if (which) *which = i; return 1; }
                if (!ko_white[i]) { ko_white[i] = 1; marked++; }
            }
        }
    }
    return marked;
}
static int ko_mesh_hit(const float* p, const float* q, int* which) { return ko_mesh_scan(p, q, which, 0); }
/* the start point p of a tick's swept checks (models, wall clearance): a landmark portal or a keep-speed
 * teleport (surf_ext.c keepv_triggers) moves the origin inside surf_play_step with no teleport flag, so p -> q spans
 * the jump (37 000 u at one of surf_liminal_b1's portals): ko_mesh_scan would probe millions of cells in one tick and
 * ko_seg_tri would test a segment across the map (a false "visible model touched").
 * A move longer than the tick's speed allows (sp = the larger of the speeds before / after)
 * = a jump: the checks look at the landing point only (p := q) */
static void ko_jump_start(float* p, const float* q, double sp, double ft) {
    double d0 = (double)q[0] - p[0], d1 = (double)q[1] - p[1], d2 = (double)q[2] - p[2];
    double lim = sp * ft * 1.5 + 64.0;
    if (d0 * d0 + d1 * d1 + d2 * d2 > lim * lim) { p[0] = q[0]; p[1] = q[1]; p[2] = q[2]; }
}
static double ko_speed(const float* v) { return sqrt((double)v[0] * v[0] + (double)v[1] * v[1] + (double)v[2] * v[2]); }
#ifndef __CUDACC_RTC__
static int ko_mesh_whitelist(const float* p, const float* q) {
    if (!ko_white) ko_white = (unsigned char*)calloc((size_t)ko_ntri, 1);
    return ko_mesh_scan(p, q, NULL, 1);
}

/* model triangles with player collision within ~20 u of the drawn surface are allowed (the BSP
 * collides there anyway). Probed with the standing hull (clip brushes exist only in the player
 * hulls), up to 56 u along the normal: a surface's hull-space offset is up to ~36 u. Needs
 * surfcore.h included before this header. Returns the number of triangles that stay forbidden */
static int ko_mark_backed(SurfSim* s) {
    if (!ko_white) ko_white = (unsigned char*)calloc((size_t)ko_ntri, 1);
    int open = 0;
    for (int i = 0; i < ko_ntri; i++) {
        const float* t = ko_tri + 9 * i;
        double e1[3], e2[3], n[3], c[3];
        for (int a = 0; a < 3; a++) { e1[a] = t[3 + a] - t[a]; e2[a] = t[6 + a] - t[a]; c[a] = (t[a] + t[3 + a] + t[6 + a]) / 3; }
        n[0] = e1[1] * e2[2] - e1[2] * e2[1]; n[1] = e1[2] * e2[0] - e1[0] * e2[2]; n[2] = e1[0] * e2[1] - e1[1] * e2[0];
        double L = sqrt(n[0] * n[0] + n[1] * n[1] + n[2] * n[2]);
        if (L < 1e-9) { ko_white[i] = 1; continue; }
        for (int k = 0; k <= 7 && !ko_white[i]; k++)
            for (int sg = -1; sg <= 1 && !ko_white[i]; sg += 2) {
                float p[3];
                SurfTrace tr;
                for (int a = 0; a < 3; a++) p[a] = (float)(c[a] + sg * 8.0 * k * n[a] / L);
                surf_trace(s, p, p, 0, &tr);
                if (tr.startsolid) ko_white[i] = 1;
            }
        open += !ko_white[i];
    }
    return open;
}

/* a frames.bin record (108 bytes, pipeline/tas.py REC) touched a surface: on ground, or vz is not
 * exactly the free-fall update */
static int ko_rec_contact(const unsigned char* rec) {
    int ms, og; float pvz, vz;
    memcpy(&ms, rec + 4, 4); memcpy(&pvz, rec + 64, 4); memcpy(&vz, rec + 92, 4); memcpy(&og, rec + 96, 4);
    float ft = (float)(ms * 0.001);
    float f = (float)(pvz - 1.0 * 800.0f * 0.5f * ft);
    f = (float)(f - (double)(800.0f * ft) * 1.0 * 0.5);
    return og || vz != f;
}
/* whitelist the triangles a logged run touches in free flight, frames from..to */
static int ko_whitelist_bin(const char* path, int from, int to) {
    FILE* f = fopen(path, "rb");
    if (!f) { fprintf(stderr, "cannot open %s\n", path); return -1; }
    fseek(f, 0, SEEK_END);
    long n = ftell(f) / 108;
    fseek(f, 0, SEEK_SET);
    unsigned char* d = (unsigned char*)malloc((size_t)n * 108);
    size_t got = fread(d, 108, (size_t)n, f);
    fclose(f);
    int marked = 0;
    for (long i = from + 1; i < (long)got && i <= to; i++) {
        if (ko_rec_contact(d + 108 * i)) continue;
        float p[3], q[3];
        memcpy(p, d + 108 * (i - 1) + 72, 12); memcpy(q, d + 108 * i + 72, 12);
        float v0[3], v1[3]; int32_t ms;
        memcpy(v0, d + 108 * (i - 1) + 84, 12); memcpy(v1, d + 108 * i + 84, 12); memcpy(&ms, d + 108 * i + 4, 4);
        ko_jump_start(p, q, fmax(ko_speed(v0), ko_speed(v1)), ms * 0.001);   /* a teleport: the landing point only */
        marked += ko_mesh_whitelist(p, q);
    }
    free(d);
    return marked;
}
#endif

/* 1 if the origin is inside any region (even-odd rule) */
static int ko_inside(const float* o) {
    for (int k = 0; k < ko_n; k++) {
        const KoRegion* r = &ko_reg[k];
        if (o[2] < r->zmin || o[2] > r->zmax || o[0] < r->bx0 || o[0] > r->bx1 || o[1] < r->by0 || o[1] > r->by1) continue;
        int in = 0;
        for (int i = 0, j = r->n - 1; i < r->n; j = i++)
            if ((r->y[i] > o[1]) != (r->y[j] > o[1]) &&
                o[0] < (r->x[j] - r->x[i]) * (o[1] - r->y[i]) / (r->y[j] - r->y[i]) + r->x[i])
                in = !in;
        if (in) return 1;
    }
    return 0;
}

/* one simulation step with the keep-out checks: entering a region, or touching forbidden model
 * geometry in free flight (riding a ramp touches its model by design), counts as a kill (flag 2) */
/* no landing is fatal in surf, whatever the speed: the option fall= takes 0 only (ko_option) */

/* wall clearance (wall=m, 0 = off): a tick whose movement, extended m units, or whose end point
 * moved m units to either side (horizontally, across the movement) reaches a steep surface
 * (|normal z| < 0.5: walls, ceilings, ramp side faces - not ramps, not floors) counts as a kill.
 * Wall and seam contacts are where the game and the simulator round differently */
static double ko_wall = 0.0;
static int ko_steep(const SurfTrace* t) { return t->fraction < 1.0f && fabsf(t->normal[2]) < 0.5f; }
static int ko_wall_hit(SurfSim* s, const float* p, const float* q, int hull) {
    double d[3] = {q[0] - p[0], q[1] - p[1], q[2] - p[2]};
    double len = sqrt(d[0] * d[0] + d[1] * d[1] + d[2] * d[2]), lh = sqrt(d[0] * d[0] + d[1] * d[1]);
    if (len < 1e-3) return 0;
    SurfTrace tr;
    float e[3];
    for (int c = 0; c < 3; c++) e[c] = (float)(q[c] + d[c] / len * ko_wall);
    surf_trace(s, p, e, hull, &tr);
    if (ko_steep(&tr)) return 1;
    if (lh < 1e-3) return 0;
    for (int sg = -1; sg <= 1; sg += 2) {
        e[0] = (float)(q[0] - sg * d[1] / lh * ko_wall); e[1] = (float)(q[1] + sg * d[0] / lh * ko_wall); e[2] = q[2];
        surf_trace(s, q, e, hull, &tr);
        if (ko_steep(&tr)) return 1;
    }
    return 0;
}

static int ko_step(SurfSim* s, SurfState* st, float yaw, float pitch, float fm, float sm, int btns, int ms) {
    float p[3] = {st->origin[0], st->origin[1], st->origin[2]};
    float ft = (float)(ms * 0.001);
    float vz_free = st_free_vz(st, st->velocity[2], ft);   /* at the state's gravity (core/pstate.h) */
    double sp0 = ko_speed(st->velocity);
    int f = surf_play_step(s, st, yaw, pitch, fm, sm, btns, ms);
    ko_jump_start(p, st->origin, fmax(sp0, ko_speed(st->velocity)), ft);   /* a portal / keep-speed teleport */
    if (ko_n && ko_inside(st->origin)) f |= 2;
    if (ko_mesh_on && !(f & 3) && st->onground == -1 && st->velocity[2] == vz_free && ko_mesh_hit(p, st->origin, NULL))
        f |= 2;
    if (ko_wall > 0 && !(f & 3) && ko_wall_hit(s, p, st->origin, st->ducked ? 1 : 0)) f |= 2;
    return f;
}
/* route every later surf_play_step call in the including file through the checks */
#define surf_play_step ko_step

/* command-line options shared by the tools: keepout=, models=, shrink=, white= (the frames.bin
 * whose free-flight model touches are allowed). Returns 1 if the key was one of them, -1 on error */
#ifndef __CUDACC_RTC__
static const char* ko_white_path;
static int ko_option(const char* key, const char* val) {
    if (!strcmp(key, "keepout")) { if (ko_load(val) < 0) return -1; printf("keep-out regions: %d\n", ko_n); return 1; }
    if (!strcmp(key, "models")) { if (ko_load_tris(val) < 0) return -1; printf("model triangles: %d\n", ko_ntri); return 1; }
    if (!strcmp(key, "shrink")) { ko_shrink = atof(val); return 1; }
    if (!strcmp(key, "white")) { ko_white_path = val; return 1; }
    if (!strcmp(key, "fall")) {                                    /* no landing is fatal: 0 only */
        if (atof(val) == 0) return 1;
        printf("fall=%s: no landing is fatal in surf - the fatal-landing rule is gone (fall=0 only)\n", val); return -1;
    }
    if (!strcmp(key, "wall")) { ko_wall = atof(val); return 1; }   /* wall clearance, 0 = off */
    return 0;
}
/* after the simulator exists: allow model triangles on real collision and those of the white run */
static int ko_finish_setup(SurfSim* s, int stop) {
    if (!ko_mesh_on) return 0;
    int open = ko_mark_backed(s);
    printf("model triangles without collision behind them (forbidden in the air): %d of %d\n", open, ko_ntri);
    if (ko_white_path) {
        int m = ko_whitelist_bin(ko_white_path, 290, stop);
        if (m < 0) return -1;
        printf("allowed %d more that %s touches in the air\n", m, ko_white_path);
    }
    return 0;
}
#endif
#endif

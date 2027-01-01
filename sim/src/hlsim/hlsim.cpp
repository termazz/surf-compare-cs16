// hlsim - play an .hltas in the simulator: BXT's playback loop around the real hlstrafe library
// (HLTAS/hlstrafe, MIT, compiled unmodified), our x87-accurate movement and hull traces.
//
// Per movement frame, like BunnymodXT's HwDLL playback: player data (origin, velocity, duck state,
// stamina, view angles) -> HLStrafe::MainFunc(frame bulk, strafe state) -> keys + speeds + view
// yaw -> usercmd (fmove/smove from the keys and cl_*speed, buttons) -> one physics tick.
// Property lines (strafing, target_yaw, change, lgagstminspeed, buttons, overrides) update the
// strafe state at once, like BXT. Frame N of the script = frame N of a game log of it.
//
// Warm-up (frames before start=): hlstrafe runs on the game log's states (teacher forcing), so its
// memory (velocity-lock yaw, s5x offset, change timers, ...) matches the real playback; the sim
// state is overwritten with the log's after each tick. From start= on the sim runs free.
//
// Usage: hlsim <map.bsp> <script.hltas> <ref.bin> <out.bin> [start=291] [end=0 (script end)]
//          [quant=round|trunc|none] [verbose=0] [models= white= keepout= wall=] (keepout.h)
// out.bin: frames.bin records (same layout as the game logs), ref frames before start copied.
// stdout: zone entry (end-zone box), teleports/kills, and if ref is a log of the same script,
// input/position agreement over the simulated frames.

#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <map>
#include <sstream>
#include <string>
#include <vector>
#include <sys/stat.h>

#include "hlstrafe.hpp"

extern "C" {
#include "surfcore.h"
#include "surf_ext.h"
#include "sim.h"       // the map's teleports (tele_view; upstream's BspMap via surf_ext_map)
}
#include "mapcfg.h"    // the map's zone box, maxvelocity, timer start
#include "../ease.h"   // smooth accel (s6x)
#include "keepout.h"   // the rule checks (models / keep-out / wall)
#undef surf_play_step  // step raw and evaluate keepout.h's rules one by one, to name the reason

// one tick + the keepout.h rules (same conditions as ko_step); reason: 0 ok, 1 teleport, 2 map kill,
// 3 U-turn keep-out, 4 visible model touched in the air, 6 wall clearance (5 is not used)
static int step_rules(SurfSim* s, SurfState* st, float yaw, float pitch, float fm, float sm, int btns, int ms) {
    float p[3] = {st->origin[0], st->origin[1], st->origin[2]};
    float ft = (float)(ms * 0.001);
    float vz_free = st_free_vz(st, st->velocity[2], ft);   // at the state's gravity (core/pstate.h)
    double sp0 = ko_speed(st->velocity);
    int f = surf_play_step(s, st, yaw, pitch, fm, sm, btns, ms);
    ko_jump_start(p, st->origin, fmax(sp0, ko_speed(st->velocity)), ft);   // a portal / keep-speed teleport: the landing point only (keepout.h)
    if (f & 1) return 1;
    if (f & 2) return 2;
    if (ko_n && ko_inside(st->origin)) return 3;
    if (ko_mesh_on && st->onground == -1 && st->velocity[2] == vz_free && ko_mesh_hit(p, st->origin, NULL)) return 4;
    if (ko_wall > 0 && ko_wall_hit(s, p, st->origin, st->ducked ? 1 : 0)) return 6;
    return 0;
}
static const char* REASON[] = {"ok", "teleport", "map kill (trigger_hurt)", "U-turn keep-out (server-only wall)",
                               "visible model touched in the air", "fatal landing", "too close to a wall"};

// hltas.cpp's file I/O goes through the Rust parser; we parse ourselves, so stub those out.
extern "C" HLTAS::ErrorDescription hltas_rs_read(void*, const char*) { return {HLTAS::ErrorCode::FAILOPEN, 0}; }
extern "C" HLTAS::ErrorDescription hltas_rs_write(const void*, const char*) { return {HLTAS::ErrorCode::FAILWRITE, 0}; }
extern "C" HLTAS::ErrorDescription hltas_rs_from_string(void*, const char*) { return {HLTAS::ErrorCode::FAILOPEN, 0}; }
extern "C" HLTAS::ErrorDescription hltas_rs_to_string(const void*, char*, unsigned long) { return {HLTAS::ErrorCode::FAILWRITE, 0}; }

#pragma pack(push, 1)
struct LogFrame {
    int32_t pf, ms, btns, paused;
    float fsu[3], view[3], hp;
    float pre_pos[3], pre_vel[3]; int32_t pre_og;
    float post_pos[3], post_vel[3]; int32_t post_og;
    double rem;
};
#pragma pack(pop)

enum { IN_ATTACK = 1, IN_JUMP = 2, IN_DUCK = 4, IN_FORWARD = 8, IN_BACK = 16, IN_USE = 32, IN_LEFT = 128,
       IN_RIGHT = 256, IN_MOVELEFT = 512, IN_MOVERIGHT = 1024, IN_ATTACK2 = 2048, IN_RELOAD = 8192 };

static const double ANGLE_UNIT = 360.0 / 65536.0;

// ---------------------------------------------------------------- .hltas parsing (hltas v1)
struct Script {
    unsigned hlstrafe_version = 5;
    std::vector<HLTAS::Frame> frames;
    std::vector<int> line_of;                     // script line of each frame, for messages
    std::vector<double> ease;                     // smooth accel (s6x, ../ease.h): how smooth, in ms; 0 on every other line
    std::vector<std::string> warnings;
};

static unsigned parse_times(const char*& p) {      // optional non-zero count; 0 = unlimited in bulk
    unsigned t = 0;
    while (*p >= '0' && *p <= '9') t = t * 10 + unsigned(*p++ - '0');
    return t;
}

static std::vector<std::string> split(const std::string& s, char c) {
    std::vector<std::string> out;
    std::string cur;
    for (char ch : s) {
        if (ch == c) { out.push_back(cur); cur.clear(); } else cur += ch;
    }
    out.push_back(cur);
    return out;
}

static std::string trim(const std::string& s) {
    size_t a = s.find_first_not_of(" \t\r\n"), b = s.find_last_not_of(" \t\r\n");
    return a == std::string::npos ? "" : s.substr(a, b - a + 1);
}

// One frame bulk line -> hltas_frame (mirrors hltas-cpp-bridge's hltas_frame_from_non_comment_line).
// ease: a smooth strafe's (s6x, ours: "- offset ms"), else 0; it reads as max accel + offset, and with 0 ms it is that
static bool parse_bulk(const std::string& line, hltas_frame& f, std::vector<std::string>& keep, double& ease, std::string& err) {
    std::memset(&f, 0, sizeof f);
    auto fields = split(line, '|');
    if (fields.size() < 7) { err = "need 7 '|' fields"; return false; }
    const char* p = fields[0].c_str();
    bool strafe = false, cyaw = false, yoff = false, smooth = false;
    if (p[0] == 's') {
        strafe = true;
        int type = p[1] - '0', dir = p[2] - '0';
        smooth = type == 6;
        if (smooth) type = 5;
        if (type < 0 || type > 5 || dir < 0 || dir > 7) { err = "bad strafe type/dir"; return false; }
        if (smooth && dir > 1) { err = "a smooth strafe goes left or right"; return false; }
        f.Strafe = true;
        f.Type = HLTAS::StrafeType(type);
        f.Dir = HLTAS::StrafeDir(dir);
        cyaw = type == 4;
        yoff = type == 5;
        p += 3;
    } else if (!std::strncmp(p, "---", 3)) {
        p += 3;
    } else { err = "bad strafe field"; return false; }
    // leave-ground action: lgagst (l/L + times + "j-" | "-d" | "-D"), plain ("-j[times]-", "--d[times]",
    // "--D[times]") or "---"
    if (*p == 'l' || *p == 'L') {
        f.Lgagst = true;
        f.LgagstFullMaxspeed = *p == 'L';
        p++;
        f.LgagstTimes = parse_times(p);
        if (!std::strncmp(p, "j-", 2)) { f.Autojump = true; p += 2; }
        else if (!std::strncmp(p, "-d", 2)) { f.Ducktap = true; p += 2; }
        else if (!std::strncmp(p, "-D", 2)) { f.Ducktap = true; f.Ducktap0ms = true; p += 2; }
        else { err = "lgagst needs j- or -d"; return false; }
    } else if (!std::strncmp(p, "---", 3)) {
        p += 3;
    } else if (p[0] == '-' && p[1] == 'j') {
        p += 2;
        f.Autojump = true;
        f.AutojumpTimes = parse_times(p);
        if (*p == '-') p++; else { err = "bad autojump"; return false; }
    } else if (p[0] == '-' && p[1] == '-' && (p[2] == 'd' || p[2] == 'D')) {
        f.Ducktap = true;
        f.Ducktap0ms = p[2] == 'D';
        p += 3;
        f.DucktapTimes = parse_times(p);
    } else { err = "bad leave-ground action"; return false; }
    if (*p == 'b') { p++; f.Jumpbug = true; f.JumpbugTimes = parse_times(p); } else if (*p == '-') p++;
    else { err = "bad jumpbug"; return false; }
    if (*p == 'c' || *p == 'C') { f.Dbc = true; f.DbcCeilings = *p == 'C'; p++; f.DbcTimes = parse_times(p); }
    else if (*p == '-') p++; else { err = "bad dbc"; return false; }
    if (*p == 'g') { p++; f.Dbg = true; f.DbgTimes = parse_times(p); } else if (*p == '-') p++;
    else { err = "bad dbg"; return false; }
    if (*p == 'w') { p++; f.Dwj = true; f.DwjTimes = parse_times(p); } else if (*p == '-') p++;
    else { err = "bad dwj"; return false; }

    const std::string& mk = fields[1];
    const std::string& ak = fields[2];
    if (mk.size() < 6 || ak.size() < 6) { err = "short key fields"; return false; }
    f.Forward = mk[0] == 'f'; f.Left = mk[1] == 'l'; f.Right = mk[2] == 'r';
    f.Back = mk[3] == 'b'; f.Up = mk[4] == 'u'; f.Down = mk[5] == 'd';
    f.Jump = ak[0] == 'j'; f.Duck = ak[1] == 'd'; f.Use = ak[2] == 'u';
    f.Attack1 = ak[3] == '1'; f.Attack2 = ak[4] == '2'; f.Reload = ak[5] == 'r';
    keep.push_back(trim(fields[3]));
    f.Frametime = keep.back().c_str();          // re-pointed by the caller (vector may move)

    // yaw field (floats are f32 in hltas)
    std::istringstream ys(fields[4]);
    std::string y0 = trim(fields[4]);
    auto rd = [&](double& v) { float x; if (!(ys >> x)) return false; v = x; return true; };
    if (!strafe) {
        if (y0 != "-") { f.YawPresent = true; if (!rd(f.Yaw)) { err = "bad yaw"; return false; } }
    } else {
        int dir = int(f.Dir);
        if (dir == 3 || dir == 5) { f.YawPresent = true; if (!rd(f.Yaw)) { err = "yaw needed"; return false; } }
        else if (dir == 4) { f.YawPresent = true; if (!rd(f.X) || !rd(f.Y)) { err = "point needs x y"; return false; } }
        else if (dir == 6 || dir == 7) {
            unsigned c; if (!(ys >> c)) { err = "count needed"; return false; }
            f.YawPresent = true; f.Count = c;
        } else if (!cyaw) {                         // Left/Right/Best: a '-' for the dir value
            std::string dash; ys >> dash;
            if (dash != "-") { err = "expected '-' in the yaw field"; return false; }
        }
        if (cyaw) { f.YawPresent = true; if (!rd(f.Yawspeed)) { err = "yawspeed needed"; return false; } }
        if (smooth) {
            f.YawPresent = true;
            std::string rest;
            if (!rd(f.StartYawOffset) || !rd(ease) || ease < 0 || ease > EASE_MAX || ys >> rest) { err = "s6x needs offset ms"; return false; }
            f.TargetYawOffset = f.StartYawOffset;
        } else if (yoff) {
            f.YawPresent = true;
            if (!rd(f.StartYawOffset) || !rd(f.TargetYawOffset) || !rd(f.Acceleration)) {
                err = "s5x needs start target accel"; return false;
            }
        }
    }
    std::string pf = trim(fields[5]);
    if (pf != "-") { f.PitchPresent = true; f.Pitch = float(std::atof(pf.c_str())); }
    std::string cnt = trim(fields[6]);
    f.Repeats = (cnt == "-" || cnt == "0") ? 1 : unsigned(std::strtoul(cnt.c_str(), nullptr, 10));
    if (fields.size() > 7) {                       // everything after the 7th '|' is the command
        size_t pos = 0;
        for (int k = 0; k < 7; k++) pos = line.find('|', pos) + 1;
        keep.push_back(line.substr(pos));
        f.Commands = keep.back().c_str();
    }
    return true;
}

static bool load_script_from(std::istream& in, Script& sc);

static std::string g_inline;                       // --serve: a script sent on stdin (script field "-")

static bool load_script(const char* path, Script& sc) {
    if (!std::strcmp(path, "-")) {
        std::istringstream in(g_inline);
        return load_script_from(in, sc);
    }
    std::ifstream in(path, std::ios::binary);
    if (!in) { std::printf("cannot open %s\n", path); return false; }
    return load_script_from(in, sc);
}

static bool load_script_from(std::istream& in, Script& sc) {
    std::string line;
    bool in_frames = false;
    int ln = 0;
    while (std::getline(in, line)) {
        ln++;
        if (ln == 1 && line.size() >= 3 && (unsigned char)line[0] == 0xEF) line = line.substr(3);  // BOM
        std::string t = trim(line);
        if (!in_frames) {
            if (t == "frames") in_frames = true;
            else if (!t.compare(0, 16, "hlstrafe_version")) sc.hlstrafe_version = unsigned(std::atoi(t.c_str() + 16));
            continue;
        }
        if (t.empty() || !t.compare(0, 2, "//")) continue;
        hltas_frame cf;
        std::memset(&cf, 0, sizeof cf);
        double ease = 0;
        std::vector<std::string> keep;
        std::istringstream ws(t);
        std::string w;
        ws >> w;
        if (w == "strafing") {
            std::string a; ws >> a;
            cf.StrafingAlgorithmPresent = true;
            cf.Algorithm = a == "vectorial" ? HLTAS::StrafingAlgorithm::VECTORIAL : HLTAS::StrafingAlgorithm::YAW;
        } else if (w == "target_yaw") {
            std::string a; ws >> a;
            cf.AlgorithmParametersPresent = true;
            HLTAS::AlgorithmParameters prm;
            auto tol = [&]() { std::string pm; double v = 0; if (ws >> pm && pm.size() > 2 && !pm.compare(0, 2, "+-")) v = std::atof(pm.c_str() + 2); return v; };
            if (a == "velocity_lock") { prm.Type = HLTAS::ConstraintsType::VELOCITY_LOCK; prm.Parameters.VelocityLock.Constraints = tol(); }
            else if (a == "velocity") { prm.Type = HLTAS::ConstraintsType::VELOCITY; prm.Parameters.Velocity.Constraints = tol(); }
            else if (a == "velocity_avg") { prm.Type = HLTAS::ConstraintsType::VELOCITY_AVG; prm.Parameters.VelocityAvg.Constraints = tol(); }
            else if (a == "from") {
                std::string to; double lo = std::atof([&] { std::string s; ws >> s; return s; }().c_str()), hi;
                ws >> to >> hi;
                prm.Type = HLTAS::ConstraintsType::YAW_RANGE; prm.Parameters.YawRange.LowestYaw = lo; prm.Parameters.YawRange.HighestYaw = hi;
            } else if (a == "look_at") {
                sc.warnings.push_back("line " + std::to_string(ln) + ": target_yaw look_at not supported (ignored)");
                continue;
            } else {
                prm.Type = HLTAS::ConstraintsType::YAW; prm.Parameters.Yaw.Yaw = float(std::atof(a.c_str()));
                prm.Parameters.Yaw.Constraints = tol();
            }
            cf.Parameters = prm;
        } else if (w == "lgagstminspeed") {
            float v; ws >> v; cf.LgagstMinSpeedPresent = true; cf.LgagstMinSpeed = v;
        } else if (w == "buttons") {
            std::vector<int> b; int x; while (ws >> x) b.push_back(x);
            if (b.size() == 4) {
                cf.BtnState = HLTAS::ButtonState::SET;
                cf.Buttons.AirLeft = HLTAS::Button(b[0]); cf.Buttons.AirRight = HLTAS::Button(b[1]);
                cf.Buttons.GroundLeft = HLTAS::Button(b[2]); cf.Buttons.GroundRight = HLTAS::Button(b[3]);
            } else cf.BtnState = HLTAS::ButtonState::CLEAR;
        } else if (w == "change") {
            std::string tgt, to, over, s; float v, o; ws >> tgt >> to >> v >> over >> o >> s;
            cf.ChangePresent = true; cf.ChangeFinalValue = v; cf.ChangeOver = o;
            cf.Target = tgt == "pitch" ? HLTAS::ChangeTarget::PITCH : tgt == "target_yaw" ? HLTAS::ChangeTarget::TARGET_YAW
                      : tgt == "target_yaw_offset" ? HLTAS::ChangeTarget::TARGET_YAW_OFFSET : HLTAS::ChangeTarget::YAW;
        } else if (w == "target_yaw_override" || w == "pitch_override" || w == "render_yaw_override" || w == "render_pitch_override") {
            std::vector<float> v; float x; while (ws >> x) v.push_back(x);
            HLTAS::Frame fr;
            if (w == "target_yaw_override") fr.TargetYawOverride = v;
            else if (w == "pitch_override") fr.PitchOverride = v;
            else if (w == "render_yaw_override") fr.RenderYawOverride = v;
            else fr.RenderPitchOverride = v;
            sc.frames.push_back(fr); sc.line_of.push_back(ln); sc.ease.push_back(0);
            continue;
        } else if (w == "seed" || w == "save" || w == "reset" || w == "frametime0ms") {
            sc.warnings.push_back("line " + std::to_string(ln) + ": '" + w + "' ignored");
            continue;
        } else {
            std::string err;
            if (!parse_bulk(t, cf, keep, ease, err)) { std::printf("line %d: %s: %s\n", ln, err.c_str(), t.c_str()); return false; }
            cf.Frametime = keep[0].c_str();
            if (cf.Commands) cf.Commands = keep.back().c_str();
        }
        sc.frames.emplace_back(cf);                   // Frame copies the strings
        sc.line_of.push_back(ln);
        sc.ease.push_back(ease);
    }
    return true;
}

// ---------------------------------------------------------------- simulation
static SurfSim* g_sim;

static HLStrafe::TraceResult trace_fn(const float a[3], const float b[3], HLStrafe::HullType h) {
    SurfTrace t;
    surf_trace(g_sim, a, b, int32_t(h), &t);
    HLStrafe::TraceResult r;
    r.AllSolid = t.allsolid != 0; r.StartSolid = t.startsolid != 0; r.Fraction = t.fraction;
    std::memcpy(r.EndPos, t.endpos, 12); std::memcpy(r.PlaneNormal, t.normal, 12);
    r.Entity = t.ent;
    return r;
}

static int contents_fn(const float p[3]) { return surf_point_contents(g_sim, p); }

// svc_setangle's angle (MSG_WriteHiresAngle: (int)(a * 65536/360) & 0xFFFF; read back as a signed short * 360/65536)
static float hires_angle(float a) {
    return float(int16_t(uint16_t(int(double(a) * (65536.0 / 360.0)) & 0xFFFF)) * (360.0 / 65536.0));
}
// HLSIM_TELE_VIEW=0: no view snap on a stock teleport
static const bool no_tele_view = [] { const char* e = std::getenv("HLSIM_TELE_VIEW"); return e && !std::strcmp(e, "0"); }();

// The view a stock trigger_teleport gives (HL TeleportTouch: pev->angles = v_angle = the destination's angles,
// fixangle -> svc_setangle): after a tick that teleported (flag 1), the destination the player stands on (origin x, y =
// its dest) - yaw = upstream's dest_yaw, pitch = the destination entity's "angles" pitch (upstream keeps the yaw only).
// false = no stock destination there (keep-speed teleports are TRIG_KEEPV in surf_ext.c and keep the view). Here, not in
// surf_ext.c: only hlsim's loop has a view to set (every exe is built from surf_ext.c)
static bool tele_view(const SurfSim* s, const float origin[3], float view[2]) {
    const BspMap* m = static_cast<const BspMap*>(surf_ext_map(s));
    for (int i = 0; i < m->numtriggers; i++) {
        const Trigger* t = &m->triggers[i];
        if (t->kind != TRIG_TELEPORT || !t->has_dest || t->dest[0] != origin[0] || t->dest[1] != origin[1]) continue;
        view[0] = t->dest_yaw;
        view[1] = 0.0f;
        // the destination's pitch: the point entity at dest with an "angles" key ({ "key" "value" ... } blocks)
        const char* p = m->entstring;
        const char* end = m->entstring + m->entlen;
        auto quoted = [&](std::string& out) {
            while (p < end && *p != '"' && *p != '}') p++;
            if (p >= end || *p == '}') return false;
            const char* q = ++p;
            while (p < end && *p != '"') p++;
            out.assign(q, p);
            if (p < end) p++;
            return true;
        };
        while (p < end) {
            while (p < end && *p != '{') p++;
            if (p >= end) break;
            p++;
            std::string k, v;
            float o[3] = {0, 0, 0}, a[3] = {0, 0, 0};
            bool have_o = false, have_a = false;
            while (quoted(k) && quoted(v)) {
                if (k == "origin") have_o = std::sscanf(v.c_str(), "%f %f %f", &o[0], &o[1], &o[2]) == 3;
                else if (k == "angles") have_a = std::sscanf(v.c_str(), "%f %f %f", &a[0], &a[1], &a[2]) >= 2;
            }
            while (p < end && *p != '}') p++;
            if (have_o && have_a && o[0] == t->dest[0] && o[1] == t->dest[1] && o[2] == t->dest[2]) {
                view[1] = a[0];
                break;
            }
        }
        return true;
    }
    return false;
}

static float quantize(double yaw, int mode) {     // client anglemod: (int)(a * 65536/360) & 65535
    if (mode == 2) return float(yaw);
    double u = yaw * (65536.0 / 360.0);
    long iu = mode == 0 ? long(std::floor(u + 0.5)) : long(u);   // round / trunc toward zero
    iu &= 65535;
    return float(ANGLE_UNIT * iu);                // [0, 360)
}

static std::vector<LogFrame> load_log(const char* path) {
    std::vector<LogFrame> v;
    FILE* f = std::fopen(path, "rb");
    if (!f) return v;
    LogFrame r;
    while (std::fread(&r, sizeof r, 1, f) == 1) v.push_back(r);
    std::fclose(f);
    return v;
}

// --serve reuses the last reference log while its path, size and write time stay the same (sweeps send thousands
// of jobs with one ref; a log can be rewritten under the same name, so the stamp is checked every job)
static const std::vector<LogFrame>& cached_log(const char* path) {
    static std::string p;
    static long long size = -1, mtime = -1;
    static std::vector<LogFrame> v;
    struct _stat64 s;
    long long sz = -2, mt = -2;
    if (!_stat64(path, &s)) { sz = s.st_size; mt = s.st_mtime; }
    if (p != path || sz != size || mt != mtime || v.empty()) { v = load_log(path); p = path; size = sz; mtime = mt; }
    return v;
}

// The whole state of a playback at the top of the first script line that starts on frame S
// (SNAP), so a candidate that only changes lines from S on is played from there (FROM: the header + those lines) -
// the same loop resumed, not a second copy of it. Everything run_job keeps from frame to frame is in here (the
// rest is stateless: keep-outs, keep-speed teleports, clips, hlstrafe), the job's start too:
// the warm frames and the reseed at start depend on it.
struct Snap {
    HLStrafe::CurrentState cs;
    HLTAS::StrafeButtons buttons;
    bool buttons_present;
    std::vector<float> tyo, pito;
    size_t tyo_i, pito_i;
    SurfState st;
    int32_t pp[2];
    uint64_t once[2];
    SurfDoors doors;
    float view[2];
    bool prev_jump, prev_duck;
    Ease ease;
    std::vector<LogFrame> out;
    std::vector<unsigned char> dk;               // the ducked hull after each record's tick
    int frame, last, start, zone, ymis, smis, nfree, first_div;
    double gen_rem, max_dpos;
    std::vector<int> events;
    bool was_in;
};
static std::map<std::string, Snap> g_snaps;
static int g_snap_mutate = 0;                     // test only (SURF_SNAP_MUTATE=1): leave the duck state out

// what hlstrafe sees of the player
static HLStrafe::PlayerData player_of(const SurfState& st, const float view[2]) {
    HLStrafe::PlayerData pd{};
    std::memcpy(pd.Origin, st.origin, 12);
    std::memcpy(pd.Velocity, st.velocity, 12);
    std::memcpy(pd.Basevelocity, st.basevelocity, 12);
    pd.Viewangles[0] = view[1]; pd.Viewangles[1] = view[0]; pd.Viewangles[2] = 0;
    pd.Ducking = st.ducked != 0; pd.InDuckAnimation = st.induck != 0; pd.DuckTime = st.duck_time;
    pd.StaminaTime = st.fuser2; pd.Walking = true; pd.HasLJModule = false;
    return pd;
}

// what a frame of hlstrafe presses: the move speeds and the buttons
static int keys_of(const HLStrafe::ProcessedFrame& p, float& fmove, float& smove) {
    fmove = (p.Forward ? p.Forwardspeed : 0.f) - (p.Back ? p.Backspeed : 0.f);
    smove = (p.Right ? p.Sidespeed : 0.f) - (p.Left ? p.Sidespeed : 0.f);
    return (p.Jump ? IN_JUMP : 0) | (p.Duck ? IN_DUCK : 0) | (p.Use ? IN_USE : 0) |
           (p.Attack1 ? IN_ATTACK : 0) | (p.Attack2 ? IN_ATTACK2 : 0) | (p.Reload ? IN_RELOAD : 0) |
           (p.Forward ? IN_FORWARD : 0) | (p.Back ? IN_BACK : 0) | (p.Left ? IN_MOVELEFT : 0) |
           (p.Right ? IN_MOVERIGHT : 0);
}

// smooth accel's look ahead (../ease.h): where max accel (plus the line's offset) turns the view in the next n ticks, flown ahead with
// plain A or D (hlstrafe's "yaw" strafing), up to a teleport; the other side's key for the first `hold`. The first tick is ms
// long, rem is what the generator has left after it. Nothing of it stays: the state is a copy, and the map's bookkeeping is put back
static std::vector<double> look_ahead(SurfState st, HLStrafe::CurrentState cs, HLStrafe::MovementVars vars, HLTAS::Frame f, unsigned version,
                                      float yaw, float pitch, bool jump, bool duck, int ms, double rem, double ms_step, int n, int hold) {
    std::vector<double> out;
    double at = yaw;
    float view[2] = {yaw, pitch};
    int32_t pp[2]; uint64_t once[2]; SurfDoors doors;
    surf_ext_get_single(g_sim, pp, once); surf_ext_get_doors(&doors);
    cs.Algorithm = HLTAS::StrafingAlgorithm::YAW;
    const HLTAS::StrafeDir now = f.GetDir(), other = now == HLTAS::StrafeDir::LEFT ? HLTAS::StrafeDir::RIGHT : HLTAS::StrafeDir::LEFT;
    HLTAS::StrafeButtons side;
    side.AirLeft = side.GroundLeft = HLTAS::Button::LEFT;
    side.AirRight = side.GroundRight = HLTAS::Button::RIGHT;
    for (int i = 0; i < n; i++) {
        if (i) { rem += ms_step; ms = int(std::floor(rem)); rem -= ms; surf_ext_doors_move(g_sim, &st); }
        vars.EntFriction = st_pfriction(&st); vars.EntGravity = st_pgravity(&st);
        cs.Jump = jump; cs.Duck = duck;
        f.SetDir(i < hold ? other : now);
        const auto p = HLStrafe::MainFunc(player_of(st, view), vars, f, cs, side, true, trace_fn, contents_fn, version);
        f.ResetAutofuncs();
        jump = p.Jump; duck = p.Duck;
        out.push_back(at += std::remainder(p.Yaw - at, 360.0));
        view[0] = quantize(p.Yaw, 0); view[1] = p.Pitch;
        float fmove, smove; const int btns = keys_of(p, fmove, smove);
        if (surf_play_step(g_sim, &st, view[0], view[1], fmove, smove, btns, ms) & 3) break;
    }
    surf_ext_set_single(g_sim, pp, once); surf_ext_set_doors(g_sim, &doors);
    return out;
}

// one playback of a script (the map and the rules are loaded once, in main); prints the result lines
// rel: from that frame on (0 = off), explicit yaws are replayed relative to the direction of travel:
// yaw + (sim heading - the ref log's heading at that frame). Air strafing depends on the view's angle to
// the velocity, not on the absolute yaw, so a script still strafes as meant after a change upstream.
// snap_name + snap_at: keep the state at the top of the first line starting on frame snap_at, then stop (SNAP);
// resume: play the script's lines (the header + the lines from that frame on) from a kept state (FROM); its records
// come back from that frame on.
static int run_job(const char* script_path, const char* ref_path, const char* out_path, int start, int end_,
                   int qmode, int verbose, int rel = 0, const char* snap_name = nullptr, int snap_at = -1,
                   const char* resume = nullptr, int relshift = 0) {
    Script sc;
    if (!load_script(script_path, sc)) return 1;
    for (auto& w : sc.warnings) std::printf("warning: %s\n", w.c_str());
    const Snap* rs = nullptr;
    if (resume) {
        auto it = g_snaps.find(resume);
        if (it == g_snaps.end()) { std::printf("SNAP unknown %s\n", resume); return 1; }
        rs = &it->second;
        start = rs->start;
    }
    const std::vector<LogFrame>& ref = cached_log(ref_path);
    if (ref.size() < size_t(start) + 1) { std::printf("ref log too short (%zu frames)\n", ref.size()); return 1; }
    surf_ext_reset_single(g_sim);

    HLStrafe::MovementVars vars{};
    vars.Maxvelocity = mapcfg_maxvel(); vars.Maxspeed = 250; vars.Stopspeed = 75; vars.Friction = 4;
    vars.Edgefriction = 2; vars.EntFriction = 1; vars.Accelerate = 5; vars.Airaccelerate = 100;
    vars.Gravity = mapcfg_gravity(); vars.EntGravity = 1; vars.Stepsize = 18; vars.Bounce = 1; vars.Bhopcap = mapcfg_bhop_cap() != 0;
    vars.BhopcapMultiplier = 0.8f; vars.BhopcapMaxspeedScale = 1.2f; vars.UseSlow = false;
    vars.HasStamina = true; vars.DuckTapSlow = true;

    HLStrafe::CurrentState cs;
    HLTAS::StrafeButtons buttons;
    bool buttons_present = false;
    std::vector<float> tyo, pito;                 // target yaw / pitch override queues
    size_t tyo_i = 0, pito_i = 0;

    SurfState st;
    std::memset(&st, 0, sizeof st);
    st.onground = -1;
    float view[2] = {0, 0};                       // client view angles (yaw, pitch)
    bool prev_jump = false, prev_duck = false;
    Ease ease;                                    // smooth accel's memory
    std::vector<LogFrame> out;
    // the hull each record's tick ends with ('1' ducked, '0' standing) - a released
    // duck stays ducked while the standing hull has no room (PM_UnDuck: on a ramp its bottom is in the ramp), which the
    // record's buttons don't say; written beside the records as <out>.duck (file output only)
    std::vector<unsigned char> dk;
    int frame = 0, last = 0;
    // msec past the end of the reference log: the engine's generator from its last remainder
    // (rem += 1000 * float32(frametime), msec = floor(rem), rem -= msec), not a fixed 7/8 alternation
    const double ms_step = 1000.0 * double(0.007605f);
    double gen_rem = 0;
    int zone = -1;
    std::vector<int> events;
    double max_dpos = 0; int ymis = 0, smis = 0, nfree = 0, first_div = -1;
    float box[6];
    mapcfg_zone(box);
    bool was_in = true;                           // set from the start state below
    int from = 0;                                 // FROM: the first frame of the records sent back
    if (rs) {
        cs = rs->cs; buttons = rs->buttons; buttons_present = rs->buttons_present;
        tyo = rs->tyo; pito = rs->pito; tyo_i = rs->tyo_i; pito_i = rs->pito_i;
        st = rs->st; surf_ext_set_single(g_sim, rs->pp, rs->once); surf_ext_set_doors(g_sim, &rs->doors);
        view[0] = rs->view[0]; view[1] = rs->view[1]; prev_jump = rs->prev_jump; prev_duck = rs->prev_duck; ease = rs->ease;
        out = rs->out; dk = rs->dk; frame = from = rs->frame; last = rs->last; zone = rs->zone;
        ymis = rs->ymis; smis = rs->smis; nfree = rs->nfree; first_div = rs->first_div;
        gen_rem = rs->gen_rem; max_dpos = rs->max_dpos; events = rs->events; was_in = rs->was_in;
    }
    bool snapped = false;

    for (size_t fi = 0; fi < sc.frames.size(); fi++) {
        if (snap_name && !snapped && frame >= snap_at) {
            if (frame != snap_at) { std::printf("SNAP frame %d is inside a line (it starts at %d)\n", snap_at, frame); return 1; }
            Snap& k = g_snaps[snap_name];
            k.cs = cs; k.buttons = buttons; k.buttons_present = buttons_present;
            k.tyo = tyo; k.pito = pito; k.tyo_i = tyo_i; k.pito_i = pito_i;
            k.st = st; surf_ext_get_single(g_sim, k.pp, k.once); surf_ext_get_doors(&k.doors);
            if (g_snap_mutate) { k.st.ducked = 0; k.st.induck = 0; k.st.duck_time = 0; }
            k.view[0] = view[0]; k.view[1] = view[1]; k.prev_jump = prev_jump; k.prev_duck = prev_duck; k.ease = ease;
            k.out = out; k.dk = dk; k.frame = frame; k.last = last; k.start = start; k.zone = zone;
            k.ymis = ymis; k.smis = smis; k.nfree = nfree; k.first_div = first_div;
            k.gen_rem = gen_rem; k.max_dpos = max_dpos; k.events = events; k.was_in = was_in;
            snapped = true;
            std::printf("SNAP=%d %s (%zu kept)\n", frame, snap_name, g_snaps.size());
            return 0;
        }
        HLTAS::Frame& f = sc.frames[fi];
        if (!f.IsMovement()) {
            if (f.BtnState != HLTAS::ButtonState::NOTHING) {
                buttons_present = f.BtnState == HLTAS::ButtonState::SET;
                if (buttons_present) buttons = f.GetButtons();
            } else if (f.LgagstMinSpeedPresent) cs.LgagstMinSpeed = f.GetLgagstMinSpeed();
            else if (f.StrafingAlgorithmPresent) cs.Algorithm = f.GetAlgorithm();
            else if (f.AlgorithmParametersPresent) cs.Parameters = f.GetAlgorithmParameters();
            else if (f.ChangePresent) {
                switch (f.GetChangeTarget()) {
                case HLTAS::ChangeTarget::YAW: cs.ChangeYawFinalValue = f.GetChangeFinalValue(); cs.ChangeYawOver = f.GetChangeOver(); break;
                case HLTAS::ChangeTarget::PITCH: cs.ChangePitchFinalValue = f.GetChangeFinalValue(); cs.ChangePitchOver = f.GetChangeOver(); break;
                case HLTAS::ChangeTarget::TARGET_YAW: cs.ChangeTargetYawFinalValue = f.GetChangeFinalValue(); cs.ChangeTargetYawOver = f.GetChangeOver(); break;
                case HLTAS::ChangeTarget::TARGET_YAW_OFFSET: cs.ChangeTargetYawOffsetValue = f.GetChangeFinalValue(); cs.ChangeTargetYawOffsetOver = f.GetChangeOver(); break;
                }
            } else if (!f.TargetYawOverride.empty()) {
                tyo = f.TargetYawOverride; cs.TargetYawOverrideActive = true; cs.TargetYawOverride = tyo[0]; tyo_i = 1;
            } else if (!f.PitchOverride.empty()) {
                pito = f.PitchOverride; cs.PitchOverrideActive = true; cs.PitchOverride = pito[0]; pito_i = 1;
            }
            continue;
        }
        for (unsigned rep = 0; rep < f.GetRepeats(); rep++, frame++) {
            if (end_ && frame >= end_) goto done;
            bool warm = frame < start;
            const LogFrame* lf = size_t(frame) < ref.size() ? &ref[frame] : nullptr;
            int ms;
            if (lf) { ms = lf->ms; gen_rem = lf->rem; }
            else { gen_rem += ms_step; ms = int(std::floor(gen_rem)); gen_rem -= ms; }
            surf_ext_doors_move(g_sim, &st);        // what the engine moves between the last frame and this one
            if (warm && frame > 0 && lf) {          // teacher forcing: the game's state and view
                std::memcpy(st.origin, lf->pre_pos, 12);
                std::memcpy(st.velocity, lf->pre_vel, 12);
                st.onground = lf->pre_og ? 0 : -1;
                view[0] = ref[frame - 1].view[0]; view[1] = ref[frame - 1].view[1];
            }
            if (frame == start && lf) {              // free run from the game's state here
                std::memcpy(st.origin, lf->pre_pos, 12);
                std::memcpy(st.velocity, lf->pre_vel, 12);
                st.onground = lf->pre_og ? 0 : -1;
            }
            if (frame == start) was_in = mapcfg_in_zone(box, st.origin) != 0;
            // BXT: GetFrameTime() = floor(host_frametime * 1000) * 0.001 of the bulk's frametime
            // (0.007605 -> 0.007 on every frame; checked against s4x yaw steps), while the
            // engine's own msec alternates 7/8
            vars.Frametime = float(float(std::floor(std::atof(f.Frametime.c_str()) * 1000)) * 0.001);
            // BXT reads the player's own friction / gravity (HwDLL.cpp: pl->v.friction / pl->v.gravity) - the
            // values the last tick's func_friction / trigger_gravity touch left (core/pstate.h); 1 / 0 (= 1) elsewhere
            vars.EntFriction = st_pfriction(&st);
            vars.EntGravity = st_pgravity(&st);
            cs.Jump = prev_jump; cs.Duck = prev_duck;
            // smooth accel: the frame it comes to, a key and a yaw, is what the game gets (script.js gameText writes it so)
            HLTAS::Frame eased;
            const bool smooth = sc.ease[fi] > 0;
            if (smooth) {
                eased = f;
                const bool right = f.GetDir() == HLTAS::StrafeDir::RIGHT;
                const int keys = out.empty() ? 0 : out.back().btns & (IN_MOVELEFT | IN_MOVERIGHT);
                const double yaw = ease_view(ease, f.GetMaxAccelYawOffsetStart(), sc.ease[fi], std::atof(f.Frametime.c_str()), right,
                                             keys == (right ? IN_MOVELEFT : IN_MOVERIGHT), view[0], [&](int n, int hold) {
                    return look_ahead(st, cs, vars, f, sc.hlstrafe_version, view[0], view[1], prev_jump, prev_duck, ms, gen_rem, ms_step, n, hold);
                });
                eased.SetType(HLTAS::StrafeType::MAXACCEL); eased.SetDir(HLTAS::StrafeDir::LEFT);
                eased.Strafe = eased.Forward = eased.Back = false;
                eased.Right = right != (ease.hold > 0); eased.Left = !eased.Right;
                eased.SetYawPresent(true); eased.SetYaw(quantize(yaw, qmode));
            } else ease.stop();
            auto p = HLStrafe::MainFunc(player_of(st, view), vars, smooth ? eased : f, cs, buttons, buttons_present, trace_fn, contents_fn, sc.hlstrafe_version);
            if (tyo_i == tyo.size()) { tyo.clear(); tyo_i = 0; }
            if (tyo.empty()) cs.TargetYawOverrideActive = false; else { cs.TargetYawOverride = tyo[tyo_i++]; cs.TargetYawOverrideActive = true; }
            if (pito_i == pito.size()) { pito.clear(); pito_i = 0; }
            if (pito.empty()) cs.PitchOverrideActive = false; else { cs.PitchOverride = pito[pito_i++]; cs.PitchOverrideActive = true; }
            f.ResetAutofuncs();
            prev_jump = p.Jump; prev_duck = p.Duck;

            float fmove, smove;
            const int btns = keys_of(p, fmove, smove);
            // relshift: the ref's heading from frame + relshift - a time-shifted copy of a run's frames
            // follows that run's own travel (the frame time stays the ref's at this frame)
            const LogFrame* lh = !relshift ? lf : (frame + relshift >= 0 && size_t(frame + relshift) < ref.size()
                                                   ? &ref[frame + relshift] : nullptr);
            if (rel && frame >= rel && !warm && lh && !f.Strafe && f.GetYawPresent() &&
                std::hypot(st.velocity[0], st.velocity[1]) > 50 && std::hypot(lh->pre_vel[0], lh->pre_vel[1]) > 50) {
                double d = (std::atan2(st.velocity[1], st.velocity[0]) - std::atan2(lh->pre_vel[1], lh->pre_vel[0])) * 57.29577951308232;
                d = std::remainder(d, 360.0);
                p.Yaw += d;
            }
            // the client keeps its view angles through anglemod (truncated to 360/65536 each
            // frame); that value is both what the usercmd carries and the next frame's view
            float qyaw = quantize(p.Yaw, qmode), qpitch = p.Pitch;
            ease.turn(view[0], qyaw);
            view[0] = qyaw; view[1] = qpitch;

            LogFrame r{};
            r.pf = frame; r.ms = ms; r.btns = btns;
            r.fsu[0] = fmove; r.fsu[1] = smove; r.view[0] = qyaw; r.view[1] = qpitch; r.hp = 100;
            std::memcpy(r.pre_pos, st.origin, 12); std::memcpy(r.pre_vel, st.velocity, 12);
            r.pre_og = st.onground != -1;
            int fl = step_rules(g_sim, &st, qyaw, qpitch, fmove, smove, btns, ms);
            // frame 0's tick ran from the zeroed state at (0, 0, 0) unless it is the start (the log seeds from frame 1 on):
            // its gravity / friction touches are not the game's (core/pstate.h st_pstate_spawn; balding's *120)
            if (frame == 0 && !(start == 0 && lf)) st_pstate_spawn(&st);
            // a stock trigger_teleport sets the view to its destination's angles (TeleportTouch + fixangle: svc_setangle,
            // 16-bit angles): the next frame turns from there. Keep-speed teleports keep the view
            // (tele_view finds no stock destination)
            float tv[2];
            if (fl == 1 && !warm && !no_tele_view && tele_view(g_sim, st.origin, tv)) {
                view[0] = hires_angle(tv[0]);
                view[1] = hires_angle(tv[1]);
                ease = {};
            }
            std::memcpy(r.post_pos, st.origin, 12); std::memcpy(r.post_vel, st.velocity, 12);
            r.post_og = st.onground != -1;
            r.rem = lf ? lf->rem : gen_rem;
            if (warm && lf) r = *lf;
            if (!warm) {
                nfree++;
                if (fl) events.push_back(frame * 8 + fl);
                // zone = first entry from outside: the map's own test (src/mapcfg.h: the trigger's hull (SURF_ZONE_HULL) -
                // toba's ring -, or the button's reach, SURF_ZONE_REACH)
                bool in = mapcfg_in_zone(box, st.origin) != 0;
                if (zone < 0 && in && !was_in) zone = frame;
                was_in = in;
                if (lf) {                               // agreement with the log (same script?)
                    if (std::fabs(lf->view[0] - qyaw) > 1e-4 && std::fabs(std::fabs(lf->view[0] - qyaw) - 360) > 1e-4) ymis++;
                    if (std::fabs(lf->fsu[1] - smove) > 0.5f || std::fabs(lf->fsu[0] - fmove) > 0.5f) smis++;
                    double d = std::sqrt(double(lf->post_pos[0] - r.post_pos[0]) * (lf->post_pos[0] - r.post_pos[0]) +
                                         double(lf->post_pos[1] - r.post_pos[1]) * (lf->post_pos[1] - r.post_pos[1]) +
                                         double(lf->post_pos[2] - r.post_pos[2]) * (lf->post_pos[2] - r.post_pos[2]));
                    if (d > max_dpos) max_dpos = d;
                    if (first_div < 0 && d > 0.01) first_div = frame;
                    if (verbose && (verbose > 1 || std::fabs(lf->view[0] - qyaw) > 1e-4) && frame < start + verbose * 50)
                        std::printf("  %d: yaw sim %.6f log %.6f (p %.6f) side %.0f/%.0f fwd %.0f/%.0f dpos %.4f\n", frame,
                                    qyaw, lf->view[0], p.Yaw, smove, lf->fsu[1], fmove, lf->fsu[0], d);
                }
            }
            out.push_back(r);
            dk.push_back(st.ducked ? '1' : '0');
            last = frame;
        }
    }
done:
    if (snap_name && !snapped) { std::printf("SNAP frame %d not reached (the script ends at %d)\n", snap_at, frame); return 1; }
    if (!std::strcmp(out_path, "-")) {              // --serve: the records as one hex line (no file to write / scan)
        static const char* hx = "0123456789abcdef";
        std::string s = "BIN ";
        size_t k0 = size_t(from) < out.size() ? size_t(from) : out.size();     // FROM: from the kept frame on
        const unsigned char* b = reinterpret_cast<const unsigned char*>(out.data() + k0);
        size_t n = (out.size() - k0) * sizeof(LogFrame);
        s.reserve(4 + 2 * n + 1);
        for (size_t i = 0; i < n; i++) { s += hx[b[i] >> 4]; s += hx[b[i] & 15]; }
        s += '\n';
        std::fwrite(s.data(), 1, s.size(), stdout);
    } else {
        FILE* fo = std::fopen(out_path, "wb");
        if (!fo) { std::printf("cannot write %s\n", out_path); return 1; }
        // for the browser's optimizer (sim_from): a FROM job writes its records from the kept frame on, as the
        // hex line does, in one write (the page plays thousands of short windows; a whole run's records each time and a
        // write per record cost more than the window's physics)
        size_t k0 = size_t(from) < out.size() ? size_t(from) : out.size();
        if (out.size() > k0) std::fwrite(out.data() + k0, sizeof(LogFrame), out.size() - k0, fo);
        std::fclose(fo);
        std::string dp = std::string(out_path) + ".duck";    // one byte per record, the ducked hull after it
        if (FILE* fd = std::fopen(dp.c_str(), "wb")) {
            size_t d0 = k0 < dk.size() ? k0 : dk.size();
            if (dk.size() > d0) std::fwrite(dk.data() + d0, 1, dk.size() - d0, fd);
            std::fclose(fd);
        }
    }
    double t = 0;
    const int t0 = mapcfg_t0();
    for (int i = t0; i <= zone && i < int(out.size()); i++) t += out[i].ms * 0.001;   // = BXT timer
    std::printf("simulated %d..%d (%d frames free), hlstrafe v%u\n", start, last, nfree, sc.hlstrafe_version);
    if (zone >= 0) std::printf("ZONE=%d timer %.3f (zone entry at frame %d, clock from %d)\n", zone, t, zone, t0);
    else std::printf("ZONE=-1 (end zone not reached)\n");
    for (size_t i = 0; i < events.size(); i++) {         // runs of the same reason on consecutive frames
        int f0 = events[i] / 8, r = events[i] % 8, f1 = f0;
        while (i + 1 < events.size() && events[i + 1] % 8 == r && events[i + 1] / 8 == f1 + 1) f1 = events[++i] / 8;
        const LogFrame& o = out[size_t(f0) < out.size() ? f0 : out.size() - 1];
        std::printf("EVENT %d %d %d %.0f %.0f %.0f %s\n", f0, f1, r, o.post_pos[0], o.post_pos[1], o.post_pos[2], REASON[r]);
    }
    if (nfree) std::printf("vs ref: yaw mismatches %d, move mismatches %d, max |dpos| %.4f, first > 0.01 u at %d\n",
                           ymis, smis, max_dpos, first_div);
    return 0;
}

// one whole line of stdin, however long (no '\n' / '\r' at its end); false at EOF. fgets alone cuts a line at its
// buffer's size, and bxt-rs scripts can have lines of 23 kB (render_yaw_override)
static bool read_line(std::string& out) {
    out.clear();
    char buf[8192];
    bool any = false;
    while (std::fgets(buf, sizeof buf, stdin)) {
        any = true;
        out += buf;
        if (!out.empty() && out.back() == '\n') break;
    }
    while (!out.empty() && (out.back() == '\n' || out.back() == '\r')) out.pop_back();
    return any;
}

int main(int argc, char** argv) {
    // --serve: load the map and the rules once (~10 s), then run jobs from stdin, one per line:
    // script<TAB>ref<TAB>out<TAB>start<TAB>end -> the usual result lines, then "DONE"
    // script "-": the script's lines follow on stdin, ended by "ENDSCRIPT"; out "-": the records come back as one
    // "BIN <hex>" line before the result lines (no files: a virus scan of each new file costs ~6 ms)
    bool serve = argc >= 3 && !std::strcmp(argv[2], "--serve");
    if (argc < (serve ? 3 : 5)) {
        std::printf("usage: hlsim <map.bsp> <script.hltas> <ref.bin> <out.bin> [start=291] [end=0] "
                    "[quant=round|trunc|none] [verbose=0] [models= white= keepout= wall=]\n"
                    "       hlsim <map.bsp> --serve [quant= verbose= models= white= keepout= wall=]\n");
        return 2;
    }
    // quant: BXT turns the view by the angle difference + half a unit (hlstrafe
    // GetAngleSpeedString), the client's anglemod truncates -> nearest unit = round
    int start = 291, end_ = 0, qmode = 0, verbose = 0, rel = 0;
    for (int i = serve ? 3 : 5; i < argc; i++) {
        const char* a = argv[i];
        if (!std::strncmp(a, "start=", 6)) start = std::atoi(a + 6);
        else if (!std::strncmp(a, "rel=", 4)) rel = std::atoi(a + 4);
        else if (!std::strncmp(a, "end=", 4)) end_ = std::atoi(a + 4);
        else if (!std::strncmp(a, "quant=", 6)) qmode = !std::strcmp(a + 6, "trunc") ? 1 : !std::strcmp(a + 6, "none") ? 2 : 0;
        else if (!std::strncmp(a, "verbose=", 8)) verbose = std::atoi(a + 8);
        else {
            const char* eq = std::strchr(a, '=');
            if (!eq) { std::printf("bad arg %s\n", a); return 2; }
            std::string key(a, eq - a);
            if (ko_option(key.c_str(), eq + 1) != 1) { std::printf("unknown option %s\n", a); return 2; }
        }
    }
    SurfEnvConfig cfg;
    std::memset(&cfg, 0, sizeof cfg);
    cfg.num_envs = 1; cfg.max_episode_ticks = 1 << 30; cfg.kill_z = -1e31f; cfg.water_fail = 0;
    cfg.phys.sv_gravity = mapcfg_gravity(); cfg.phys.sv_airaccelerate = 100; cfg.phys.sv_accelerate = 5;
    cfg.phys.sv_friction = 4; cfg.phys.edgefriction = 2; cfg.phys.sv_stopspeed = 75;
    cfg.phys.sv_maxspeed = 320; cfg.phys.player_maxspeed = 250; cfg.phys.sv_maxvelocity = mapcfg_maxvel();
    cfg.phys.sv_stepsize = 18; cfg.phys.sv_bounce = 1; cfg.phys.msec = 10;
    cfg.phys.enable_stamina = 1; cfg.phys.enable_bhop_cap = mapcfg_bhop_cap();   /* SURF_BHOPCAP=0 = none */ cfg.phys.enable_duck = 1;
    char err[256];
    g_sim = surf_create(argv[1], &cfg, err, sizeof err);
    if (!g_sim) { std::printf("surf_create: %s\n", err); return 1; }
    surf_ext_fix_solids(g_sim);      /* not-solid brush entities (surf_ext.c) */
    if (ko_finish_setup(g_sim, 5261) < 0) return 2;
    if (!serve) {
        int rc = run_job(argv[2], argv[3], argv[4], start, end_, qmode, verbose, rel);
        surf_destroy(g_sim);
        return rc;
    }
    const char* mu = std::getenv("SURF_SNAP_MUTATE");
    g_snap_mutate = mu && std::atoi(mu);
    std::printf("READY\n");
    std::fflush(stdout);
    std::string line, l;
    while (read_line(line)) {
        if (line.empty()) continue;
        std::vector<std::string> a = split(line, '\t');      // script ref out start end [rel]
        // SNAP<TAB>name<TAB>script<TAB>ref<TAB>start<TAB>frame = keep the state at frame; FROM<TAB>name<TAB>script<TAB>
        // ref<TAB>end = the script (the header + its lines from the kept frame on) from there, records back from it
        bool snapj = !a.empty() && a[0] == "SNAP", fromj = !a.empty() && a[0] == "FROM";
        if ((snapj || fromj) && a.size() >= 3 && a[2] == "-") {
            g_inline.clear();
            while (read_line(l)) {
                if (l == "ENDSCRIPT") break;
                g_inline += l; g_inline += '\n';
            }
        }
        if (snapj || fromj) {
            if (snapj && a.size() == 6)
                run_job(a[2].c_str(), a[3].c_str(), "-", std::atoi(a[4].c_str()), 0, qmode, verbose, 0, a[1].c_str(),
                        std::atoi(a[5].c_str()));
            else if (fromj && a.size() == 5)
                run_job(a[2].c_str(), a[3].c_str(), "-", 0, std::atoi(a[4].c_str()), qmode, verbose, 0, nullptr, -1, a[1].c_str());
            else std::printf("bad job (SNAP name script ref start frame / FROM name script ref end)\n");
            std::printf("DONE\n");
            std::fflush(stdout);
            continue;
        }
        if (!a.empty() && a[0] == "-") {                       // the script's lines follow, up to "ENDSCRIPT"
            g_inline.clear();
            while (read_line(l)) {
                if (l == "ENDSCRIPT") break;
                g_inline += l; g_inline += '\n';
            }
        }
        if (a.size() < 5 || a.size() > 7) std::printf("bad job (script ref out start end [rel [relshift]], tab-separated)\n");
        else run_job(a[0].c_str(), a[1].c_str(), a[2].c_str(), std::atoi(a[3].c_str()), std::atoi(a[4].c_str()), qmode, verbose,
                     a.size() >= 6 ? std::atoi(a[5].c_str()) : 0, nullptr, -1, nullptr,
                     a.size() == 7 ? std::atoi(a[6].c_str()) : 0);
        std::printf("DONE\n");
        std::fflush(stdout);
    }
    surf_destroy(g_sim);
    return 0;
}

// hlsim_web.cpp - hlsim as a library for the browser (WebAssembly): the same run_job as the command-line tool, called
// from JavaScript instead of from main's argument / stdin loop. hlsim.cpp is compiled here unchanged (its main renamed).
//
//   sim_open(bsp, rules)  load the map and the rule files once (paths in the module's file system; rules: the
//                         command-line's "models=... white=... keepout=..." words, space-separated); 0 = ok
//   sim_run(script, ref, out, start, end)   one playback: records to `out` (a file), result lines to stdout
//                         (ZONE=..., EVENT ..., vs ref ...); returns run_job's code (0 = ok)
//   sim_snap(name, script, ref, start, frame)   play the script up to the top of the line that starts on `frame`
//                         and keep the whole playback state there under `name` (the command line's SNAP job); 0 = ok
//   sim_from(name, script, ref, out, end)   play `script` (the header + its lines from the kept frame on) from the
//                         kept state (FROM): records from that frame on to `out`; the optimizer's candidates
// The map's settings (SURF_ZONE, SURF_MAXVEL, SURF_CLIPS, ...) are environment variables: set them in the module's ENV
// before the runtime starts (preRun) - getenv reads a copy made at the first call.
#define main hlsim_cli_main
#include "../hlsim/hlsim.cpp"
#undef main

#include <emscripten/emscripten.h>

extern "C" {

EMSCRIPTEN_KEEPALIVE int sim_open(const char* bsp, const char* rules) {
    if (g_sim) { surf_destroy(g_sim); g_sim = nullptr; }
    // the words must outlive this call, like argv: keepout.h keeps pointers into them (white=)
    static std::vector<std::string> words;
    words.clear();
    words.reserve(64);
    std::istringstream in(rules ? rules : "");
    std::string w0;
    while (in >> w0) words.push_back(w0);
    for (const std::string& w : words) {
        const char* eq = std::strchr(w.c_str(), '=');
        if (!eq) { std::printf("bad rule %s\n", w.c_str()); return 2; }
        std::string key(w.c_str(), eq - w.c_str());
        if (ko_option(key.c_str(), eq + 1) != 1) { std::printf("unknown option %s\n", w.c_str()); return 2; }
    }
    // the same settings as hlsim.cpp main
    SurfEnvConfig cfg;
    std::memset(&cfg, 0, sizeof cfg);
    cfg.num_envs = 1; cfg.max_episode_ticks = 1 << 30; cfg.kill_z = -1e31f; cfg.water_fail = 0;
    cfg.phys.sv_gravity = mapcfg_gravity(); cfg.phys.sv_airaccelerate = 100; cfg.phys.sv_accelerate = 5;
    cfg.phys.sv_friction = 4; cfg.phys.edgefriction = 2; cfg.phys.sv_stopspeed = 75;
    cfg.phys.sv_maxspeed = 320; cfg.phys.player_maxspeed = 250; cfg.phys.sv_maxvelocity = mapcfg_maxvel();
    cfg.phys.sv_stepsize = 18; cfg.phys.sv_bounce = 1; cfg.phys.msec = 10;
    cfg.phys.enable_stamina = 1; cfg.phys.enable_bhop_cap = mapcfg_bhop_cap(); cfg.phys.enable_duck = 1;
    char err[256];
    g_sim = surf_create(bsp, &cfg, err, sizeof err);
    if (!g_sim) { std::printf("surf_create: %s\n", err); return 1; }
    surf_ext_fix_solids(g_sim);
    if (ko_finish_setup(g_sim, 5261) < 0) return 2;
    std::fflush(stdout);
    return 0;
}

EMSCRIPTEN_KEEPALIVE int sim_run(const char* script, const char* ref, const char* out, int start, int end) {
    if (!g_sim) { std::printf("sim_open first\n"); return 1; }
    int rc = run_job(script, ref, out, start, end, 0, 0);
    std::fflush(stdout);
    return rc;
}

// rel: from that frame on, explicit yaws follow the travel: yaw + (the sim's heading - the ref's heading at that frame)
// (the optimizer's "steer the rest": the ref is then the run as it was)
EMSCRIPTEN_KEEPALIVE int sim_run_rel(const char* script, const char* ref, const char* out, int start, int end, int rel) {
    if (!g_sim) { std::printf("sim_open first\n"); return 1; }
    int rc = run_job(script, ref, out, start, end, 0, 0, rel);
    std::fflush(stdout);
    return rc;
}

EMSCRIPTEN_KEEPALIVE int sim_snap(const char* name, const char* script, const char* ref, int start, int frame) {
    if (!g_sim) { std::printf("sim_open first\n"); return 1; }
    int rc = run_job(script, ref, "/tmp/snap_unused.bin", start, 0, 0, 0, 0, name, frame);
    std::fflush(stdout);
    return rc;
}

EMSCRIPTEN_KEEPALIVE int sim_from(const char* name, const char* script, const char* ref, const char* out, int end) {
    if (!g_sim) { std::printf("sim_open first\n"); return 1; }
    int rc = run_job(script, ref, out, 0, end, 0, 0, 0, nullptr, -1, name);
    std::fflush(stdout);
    return rc;
}

}  // extern "C"

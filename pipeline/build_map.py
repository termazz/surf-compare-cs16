"""Build one map's viewer data from Surf Gateway: records page -> top N runs with demos -> tracks, BSP -> mesh.

  python -I pipeline/build_map.py surf_nfsdrag [--top 15] [--refresh] [--gap SECONDS]

Output (served to the browser as static files):
  data/<map>/mesh.bin, edges.bin    the map
  data/<map>/runs/<demo id>.bin     one track per run (pipeline/track.py)
  data/<map>/runs.json              the runs' records-page info + track info
  data/<map>/demohead.dem           the best server-written demo cut to a template, for the TAS editor's .dem export
  data/index.json                   the built maps
Raw downloads are cached in cache/<map>/ (records.html, map.zip, <map>.bsp, demos/<id>.dem).
"""
import argparse
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import align  # noqa: E402
import bspmesh  # noqa: E402
import contact  # noqa: E402
import demo  # noqa: E402
import demo_head  # noqa: E402
import sg  # noqa: E402
import textures  # noqa: E402
import tas as tasmod  # noqa: E402
import studio  # noqa: E402
import track  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


SHORT_DEMO_MS = 500         # a demo this much shorter than the run's official time doesn't hold the whole run
TAS_MISMATCH_MS = 50        # a TAS whose measured time is further than this from tas.json's time_ms is flagged


def build(mapname, top, cache, out, refresh=False, tas_config=None):
    mdir = os.path.join(out, mapname)
    runs = sg.records(mapname, cache, refresh)
    if not runs:
        raise SystemExit(f"{mapname}: no records")
    os.makedirs(os.path.join(mdir, "runs"), exist_ok=True)
    with_demo = [r for r in runs if r["demo"]][:top]
    print(f"{mapname}: {len(runs)} runs on page 1, building {len(with_demo)} with demos")
    bsp = sg.bsp(mapname, cache)
    loaded, head_done = [], False
    for r in with_demo:
        try:
            p = sg.demo(mapname, r["demo"], cache)
            with open(p, "rb") as fh:
                dmap, frames = demo.read(fh.read())
            if dmap.lower() != mapname.lower():
                print(f"  #{r['rank']} {r['player']}: demo is of {dmap}, skipped")
                continue
            if len(frames) < 10:
                raise ValueError("demo too short")
            # Surf Gateway keeps only the last 131072 frames (~16:48 at 131 fps): a longer run's demo starts mid-run
            length = sum(f.msec for f in frames)
            if length < r["time_ms"] - SHORT_DEMO_MS:
                print(f"  #{r['rank']} {r['player']}: demo {r['demo']} holds {length / 1000:.2f} of"
                      f" {r['time_ms'] / 1000:.2f} s, skipped")
                continue
            if not head_done:                             # the TAS editor's demo export template (the best run's)
                try:
                    with open(p, "rb") as fh:
                        h = demo_head.head(fh.read())
                    with open(os.path.join(mdir, "demohead.dem"), "wb") as fh:
                        fh.write(h)
                    head_done = True
                except ValueError as e:
                    print(f"  #{r['rank']} {r['player']}: no demo template ({e})")
        except sg.SlowDown:                               # Surf Gateway asked us to stop: no more requests
            raise
        except Exception as e:                            # one bad demo must not stop the map
            print(f"  #{r['rank']} {r['player']}: demo {r['demo']} failed: {e}")
            continue
        loaded.append((r, frames))
    try:
        btns = bspmesh.buttons(bsp)
    except Exception as e:                                # a BSP we can't read buttons from: planes / tail only
        print(f"  buttons: {e}")
        btns = []
    try:
        zones = bspmesh.zones(bsp)
    except Exception as e:                                # a BSP we can't read entities from: no zones
        print(f"  zones: {e}")
        zones = {}
    known = known_timers().get(mapname)
    if not known and not zones:                       # the classic map timer (counter_start / counter_off triggers)
        try:
            known = bspmesh.counter_timer(bsp)
        except Exception as e:
            print(f"  counter triggers: {e}")
    starts, report = align.align([(f, r["time_ms"]) for r, f in loaded], btns, zones, known)
    try:
        surfaces = contact.Surfaces(bspmesh._bsp_tris(bsp))       # ramp faces for the contact normals
    except Exception as e:
        print(f"  surfaces: {e}")
        surfaces = None
    if report.get("known_failed"):
        print(f"  timers.json: {report['known_failed']} - kept the method below")
    print(f"  timer starts: {report.get('method', 'post-roll')}"
          + (f" ({report['known']} of {report['runs']} runs: {report.get('source', 'timers.json')}, the stop, checked on the start)"
             if report.get("method") == "known" else "")
          + (f" (fit rms {report['rms_ms']} ms over {report['fitted']} runs"
             + (f", {report['press']} press on {report['start_button']}, checked by {report['finish_check']},"
                f" {report.get('exact', 0)} runs on exact press frames"
                if report.get("method") == "button" else "") + ")" if "rms_ms" in report and report.get("method") != "zones"
             else f" ({report['zones']} of {report['runs']} runs from the map's zone_end, checked on zone_start)"
             if report.get("method") == "zones" else "" if report.get("method") == "known" else f" ({report.get('why', '')})"))
    built, points = [], []
    for (r, frames), (t0, how) in zip(loaded, starts):
        try:
            data, info = track.build(frames, r["time_ms"], t0, surfaces)
        except Exception as e:
            print(f"  #{r['rank']} {r['player']}: demo {r['demo']} failed: {e}")
            continue
        with open(os.path.join(mdir, "runs", f"{r['demo']}.bin"), "wb") as fh:
            fh.write(data)
        entry = {**r, **info, "t0_method": how}
        if how != "post-roll":                        # where the timer stopped (the viewer's stop mark), if found
            stop = align.stop_event(frames, report.get("timer"), t0, r["time_ms"])
            if stop is not None:
                entry["stop_ms"] = stop - info["t0_demo_ms"]
        built.append(entry)
        points += [f.origin for f in frames[::8]]
        print(f"  #{r['rank']} {r['player']} {r['time_ms'] / 1000:.2f} s: demo {r['demo']}, {info['frames']} frames,"
              f" timer start at demo {info['t0_demo_ms']} ms ({how}), {info['repaired']} repaired,"
              f" {len(info['breaks'])} teleports")
    tas_entry = tasmod.config(tas_config).get(mapname) if tas_config else None
    if tas_entry:
        got = add_tas(mdir, tas_entry, report, surfaces)
        if got:
            entry, frames = got
            built.insert(0, entry)
            points += [f.origin for f in frames[::8]]
    mesh, edges = os.path.join(mdir, "mesh.bin"), os.path.join(mdir, "edges.bin")
    t = time.time()
    try:                                              # ramps / rock some maps draw as studio models (boreas, demise)
        extra = studio.world_tris(bspmesh.entity_text(bsp), lambda p: sg.model(mapname, p, cache))
        if extra:
            print(f"  studio models: {len(extra)} triangles")
    except sg.SlowDown:
        raise
    except Exception as e:
        print(f"  studio models: {e}")
        extra = []
    n = bspmesh.build(bsp, mesh, edges, points, extra)  # rebuilt with the runs: only what the route can see
    print(f"  mesh: {n} triangles seen from the runs ({time.time() - t:.1f} s)")
    try:                                              # the map's own textures (the viewer's switch); never fatal
        got, nt, size, missing = textures.write(bsp, mdir, lambda p: sg.model(mapname, p, cache), log=print)
        print(f"  textures: {got} of {nt} triangles, {size / 1e6:.1f} MB"
              + (f", not found: {', '.join(missing[:8])}" if missing else ""))
    except sg.SlowDown:
        raise
    except Exception as e:
        print(f"  textures: skipped ({e})")
    with open(os.path.join(mdir, "runs.json"), "w", encoding="utf-8") as fh:
        json.dump({"map": mapname, "fields": track.FIELDS, "runs": built, "records_on_page": len(runs), "align": report,
                   "built": time.strftime("%Y-%m-%d %H:%M")}, fh, ensure_ascii=False, indent=1)
    # tracks no longer listed (a TAS taken out of tas.json, runs that left the top N) must not linger
    listed = {f"{b['demo']}.bin" for b in built}
    for f in os.listdir(os.path.join(mdir, "runs")):
        if f.endswith(".bin") and f not in listed:
            os.remove(os.path.join(mdir, "runs", f))
    idx_p = os.path.join(out, "index.json")
    idx = {}
    if os.path.exists(idx_p):
        with open(idx_p, encoding="utf-8") as fh:
            idx = {m["map"]: m for m in json.load(fh)["maps"]}
    idx[mapname] = {"map": mapname, "runs": sum(1 for r in built if not r.get("tas")), "tas": any(r.get("tas") for r in built),
                    "wr_ms": runs[0]["time_ms"], "wr_player": runs[0]["player"]}
    with open(idx_p, "w", encoding="utf-8") as fh:
        json.dump({"maps": sorted(idx.values(), key=lambda m: m["map"])}, fh, ensure_ascii=False, indent=1)
    return built


def add_tas(mdir, e, report, surfaces=None):
    """the TAS (tas.json entry) -> (runs.json entry, frames) timed on the map's aligned timer, or None (printed why)"""
    try:
        with open(e["file"], "rb") as fh:
            frames = tasmod.read(fh.read())
    except (OSError, ValueError) as err:
        print(f"  TAS: {e['file']}: {err}")
        return None
    got = align.time_run(frames, report, e["time_ms"])
    if isinstance(e.get("t0_ms"), (int, float)):
        # given: that beats any fit; the map's timer is only a cross-check
        if got:
            print(f"  TAS: the map's timer would start it at {got[0]} ms ({got[2]}); tas.json says {e['t0_ms']:g} ms")
        got = (e["t0_ms"], e["time_ms"], "given")
    if not got:
        print("  TAS: skipped - the map's runs gave no timer to time it on"
              f" ({report.get('why') or report.get('method')})")
        return None
    t0, measured, how = got
    official = e["time_ms"]
    data, info = track.build(frames, official, t0, surfaces)
    with open(os.path.join(mdir, "runs", "tas.bin"), "wb") as fh:
        fh.write(data)
    off = measured - official
    flag = abs(off) > TAS_MISMATCH_MS
    print(f"  TAS {official / 1000:.3f} s: {len(frames)} frames, timer start at {t0} ms ({how}), measured"
          f" {measured / 1000:.3f} s ({off:+.0f} ms){'  <-- MISMATCH, check the file' if flag else ''}")
    entry = {"rank": 0, "player": e.get("label", "TAS"), "steam": "", "time_ms": official, "date": e.get("date", ""),
             "version": "", "fps": "", "demo": "tas", "tas": True, "note": e.get("note", ""),
             "measured_ms": measured, "stop_ms": measured, "mismatch": flag, **info, "t0_method": how}
    return entry, frames


def known_timers():
    """pipeline/timers.json: the maps whose timer start / stop is known but not in the map file"""
    try:
        with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "timers.json"), encoding="utf-8") as fh:
            return {k: v for k, v in json.load(fh).items() if not k.startswith("_")}
    except (OSError, ValueError):
        return {}


def main():
    # player names the console's code page can't show (Windows cp1250 and the like) must not stop a build
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(errors="replace")
    ap = argparse.ArgumentParser()
    ap.add_argument("map")
    ap.add_argument("--top", type=int, default=15)
    ap.add_argument("--refresh", action="store_true", help="re-read the records page")
    ap.add_argument("--gap", type=float, default=sg.MIN_GAP_S, help="seconds between live requests")
    ap.add_argument("--cache", default=os.path.join(ROOT, "cache"))
    ap.add_argument("--out", default=os.path.join(ROOT, "data"))
    ap.add_argument("--tas", default=os.path.join(ROOT, "tas.json"),
                    help="which TAS run to add per map (see tas.example.json); missing file = none")
    a = ap.parse_args()
    sg.MIN_GAP_S = max(a.gap, sg.FLOOR_GAP_S)                     # never faster than the floor
    sg.check_map(a.map)
    build(a.map, a.top, a.cache, a.out, a.refresh, a.tas)


if __name__ == "__main__":
    main()

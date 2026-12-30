"""Build many maps unattended: one after another at Surf Gateway's polite pace, resuming where it stopped.

    python -I pipeline/batch.py surf_a surf_b ...           maps named on the command line
    python -I pipeline/batch.py --list maps.txt              one map per line ('#' comments, blank lines ignored)
    options: --top 15  --rebuild (maps already built too)  --slim (free disk after each map, see below)
             --retry-failed  --cache / --out / --tas like build_map.py
             --tas-sg (also a TAS editor pack from Surf Gateway data, tas_sg.py, where the map has none of its own)

- Progress lives in <cache>/batch_state.json: a map built (or failed) is skipped on the next run, so a stopped batch
  (closed window, reboot, Ctrl+C) just continues. --retry-failed tries the failed ones again; --rebuild redoes all.
- A map that fails (no records, no demos, a broken file) is noted with the reason and the batch goes on.
- Surf Gateway saying "slow down" (429 / 503): the batch waits (2 min, then 10, 30), keeps sg.BACKOFF_GAP_S between
  requests from then on and tries the same map again; a fourth time it stops (run it again later - it resumes).
- --slim: after a map is built, its map zip and demos are deleted from the cache (the .bsp, the records page and the
  studio models the build used stay, so textures / meshes can be redone offline; a later rebuild downloads the demos
  again). Models inside the zip are copied out first.
"""
import argparse
import json
import os
import shutil
import sys
import time
import traceback
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
import build_map  # noqa: E402
import sg  # noqa: E402
import tas_sg  # noqa: E402

WAITS_S = (120, 600, 1800)        # after a slow-down answer: wait, then retry the same map (spaced from then on)


def read_list(path):
    out = []
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            line = line.split("#", 1)[0].strip()
            if line:
                out.append(line)
    return out


def load_state(path):
    try:
        with open(path, encoding="utf-8") as fh:
            st = json.load(fh)
        return st if isinstance(st, dict) and isinstance(st.get("maps"), dict) else {"maps": {}}
    except (OSError, ValueError):
        return {"maps": {}}


def save_state(path, st):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(st, fh, indent=1, ensure_ascii=False)
    os.replace(tmp, path)


def todo(maps, st, out, rebuild=False, retry_failed=False):
    """the maps this run builds, in the given order (each once): not yet built, or asked for again"""
    seen, out_list = set(), []
    for m in maps:
        if m in seen:
            continue
        seen.add(m)
        s = st["maps"].get(m, {}).get("status")
        built = os.path.exists(os.path.join(out, m, "runs.json"))
        if rebuild or s is None or (s == "failed" and retry_failed) or (s == "done" and not built):
            out_list.append(m)
    return out_list


def slim(cache, m):
    """free the cache after a build: copy the zip's studio models to where sg.model finds them, drop zip + demos"""
    d = os.path.join(cache, m)
    zp = os.path.join(d, "map.zip")
    freed = 0
    if os.path.exists(zp):
        try:
            with zipfile.ZipFile(zp) as zf:
                for i in zf.infolist():
                    rel = i.filename.replace("\\", "/")
                    if sg.MODEL_RE.match(rel) and i.file_size <= sg.MAX_BYTES:
                        dst = os.path.join(d, *rel.split("/"))
                        if not os.path.exists(dst):
                            os.makedirs(os.path.dirname(dst), exist_ok=True)
                            with open(dst, "wb") as fh:
                                fh.write(zf.read(i))
        except zipfile.BadZipFile:
            pass
        freed += os.path.getsize(zp)
        os.remove(zp)
    dd = os.path.join(d, "demos")
    if os.path.isdir(dd):
        for root, _, files in os.walk(dd):
            freed += sum(os.path.getsize(os.path.join(root, f)) for f in files)
        shutil.rmtree(dd, ignore_errors=True)
    return freed


def run(maps, a, log=print, sleep=time.sleep, build=None):
    """build the maps; -> state. build(m) defaults to build_map.build with the options"""
    build = build or (lambda m: build_map.build(m, a.top, a.cache, a.out, False, a.tas))
    state_p = os.path.join(a.cache, "batch_state.json")
    st = load_state(state_p)
    work = todo(maps, st, a.out, a.rebuild, a.retry_failed)
    log(f"batch: {len(work)} to build ({len(maps) - len(work)} already done or failed - see {state_p})")
    for k, m in enumerate(work, 1):
        try:
            sg.check_map(m)
        except ValueError as e:
            st["maps"][m] = {"status": "failed", "why": str(e), "at": time.strftime("%Y-%m-%d %H:%M")}
            save_state(state_p, st)
            continue
        waits = list(WAITS_S)
        while True:
            t = time.time()
            log(f"[{k}/{len(work)}] {m}")
            try:
                if sg.seed_bsp(m, a.cache) and not os.path.exists(os.path.join(a.out, m)):
                    log("  map file from the game folders (no map download)")
                build(m)
                entry = {"status": "done", "s": round(time.time() - t)}
                if getattr(a, "tas_sg", False) and not tas_sg.has_own_pack(a.out, m):
                    try:
                        how = tas_sg.build_map(m, a.out, a.cache, log=log)
                        entry["tas_sg"] = {k: how[k] for k in ("end", "start", "estimated", "stages", "maxvel")}
                    except sg.SlowDown:
                        raise
                    except Exception as e:                # the viewer's map is built: the pack is extra
                        entry["tas_sg"] = {"failed": f"{type(e).__name__}: {e}"}
                    log(f"  TAS pack: {entry['tas_sg']}")
                if a.slim:
                    entry["freed_mb"] = round(slim(a.cache, m) / 1e6, 1)
                break
            except sg.SlowDown as e:
                if not waits:
                    log(f"  Surf Gateway keeps asking to slow down ({e}); stopping - run the batch again later")
                    save_state(state_p, st)
                    return st
                w = waits.pop(0)
                log(f"  Surf Gateway asked to slow down ({e}): waiting {w // 60} min, then {m} again")
                sleep(w)
                sg.MIN_GAP_S = max(sg.MIN_GAP_S, sg.BACKOFF_GAP_S)     # spaced from now on
            except KeyboardInterrupt:
                log("  stopped; the next run continues from here")
                save_state(state_p, st)
                raise
            except SystemExit as e:                       # build_map's "no records" and the like
                entry = {"status": "failed", "why": str(e.code if e.code is not None else e)}
                break
            except Exception as e:                        # one broken map must not stop the batch
                entry = {"status": "failed", "why": f"{type(e).__name__}: {e}",
                         "where": traceback.format_exc().strip().splitlines()[-3:-1]}
                break
        entry["at"] = time.strftime("%Y-%m-%d %H:%M")
        st["maps"][m] = entry
        save_state(state_p, st)
        log(f"  {m}: {entry['status']}" + (f" - {entry['why']}" if entry.get("why") else f" ({entry['s']} s)"))
    done = [m for m in maps if st["maps"].get(m, {}).get("status") == "done"]
    failed = [m for m in maps if st["maps"].get(m, {}).get("status") == "failed"]
    log(f"batch finished: {len(done)} built, {len(failed)} failed" + (f" ({', '.join(failed[:12])}"
                                                                        + (" ..." if len(failed) > 12 else "") + ")" if failed else ""))
    return st


def main():
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(errors="replace")
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("maps", nargs="*")
    ap.add_argument("--list", help="a file with one map name per line")
    ap.add_argument("--top", type=int, default=15)
    ap.add_argument("--rebuild", action="store_true", help="build maps already built too")
    ap.add_argument("--retry-failed", action="store_true", help="try the maps that failed before again")
    ap.add_argument("--slim", action="store_true", help="delete each map's zip and demos after its build")
    ap.add_argument("--gap", type=float, default=sg.MIN_GAP_S, help="seconds between live requests")
    ap.add_argument("--cache", default=os.path.join(ROOT, "cache"))
    ap.add_argument("--out", default=os.path.join(ROOT, "data"))
    ap.add_argument("--tas", default=os.path.join(ROOT, "tas.json"))
    ap.add_argument("--tas-sg", action="store_true", help="also a TAS editor pack from Surf Gateway data (tas_sg.py)")
    ap.add_argument("--from-game", action="store_true",
                    help="every map in the Half-Life install's map folders that Surf Gateway lists with a completion")
    a = ap.parse_args()
    sg.MIN_GAP_S = max(a.gap, sg.FLOOR_GAP_S)
    maps = list(a.maps) + (read_list(a.list) if a.list else [])
    if a.from_game:
        maps += from_game(a.cache)
    if not maps:
        ap.error("name maps, give --list or --from-game")
    run(maps, a)


def from_game(cache, log=print):
    """the maps the game already has that Surf Gateway lists (and someone finished), most-finished first"""
    local = {m.lower() for m in sg.local_maps()}
    sgl = sg.map_list(cache)
    pick = sorted((r for r in sgl if r["map"].lower() in local and r["completions"] > 0), key=lambda r: -r["completions"])
    log(f"from the game: {len(local)} maps there, Surf Gateway lists {len(sgl)}; {len(pick)} in both (with completions)")
    return [r["map"] for r in pick]


if __name__ == "__main__":
    main()

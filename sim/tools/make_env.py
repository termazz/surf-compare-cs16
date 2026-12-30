"""One map's settings for hlsim in a JSON file, for sim_parity.py, golden.py and pipeline/tas_pack.py:
{"map", "bsp", "env": {SURF_*}, "rules": [...], "ref" (a game log), "ref_script" (the script it was played from),
"sim_start", "stage_teleports": [[x, y, z], ...] (a staged map's stage destinations), "models_fatal"}.

  python -I -B sim/tools/make_env.py --surf-tas <checkout> --map surf_boreas_b3 --out boreas.json [--data DIR] [--hl DIR]

The settings are read from surf-tas, the author's own TAS tools, which aren't public (its map.json and mapcfg.py);
without them, write the file by hand (or, for an editor pack, use pipeline/tas_sg.py). Nothing is written to that checkout: no bytecode (-B and
sys.dont_write_bytecode), and the output goes where --out says. --data / --hl: its SURF_DATA / SURF_HL."""
import argparse
import json
import os
import sys

sys.dont_write_bytecode = True


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--surf-tas", required=True, help="the surf-tas checkout (its tools/ and maps/)")
    ap.add_argument("--map", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--data")
    ap.add_argument("--hl")
    a = ap.parse_args()
    os.environ["SURF_MAP"] = a.map
    if a.data:
        os.environ["SURF_DATA"] = a.data
    if a.hl:
        os.environ["SURF_HL"] = a.hl
    for k in list(os.environ):                       # nothing inherited from another map
        if k.startswith("SURF_") and k not in ("SURF_MAP", "SURF_DATA", "SURF_HL"):
            del os.environ[k]
    sys.path.insert(0, os.path.join(a.surf_tas, "tools"))
    import mapcfg  # noqa: E402  (in surf-tas's tools/)
    env = {k: v for k, v in os.environ.items() if k.startswith("SURF_") and k not in ("SURF_DATA", "SURF_HL")}
    out = {"map": a.map, "bsp": mapcfg.BSP, "env": env, "rules": list(mapcfg.RULES), "ref": mapcfg.REF,
           "ref_script": mapcfg.REF_SCRIPT, "sim_start": mapcfg.SIM_START,
           "stage_teleports": [list(map(float, p)) for p in (mapcfg.CFG.get("stage_teleports") or [])],
           "models_fatal": bool(mapcfg.CFG.get("models_fatal"))}
    with open(a.out, "w", encoding="utf-8") as f:
        json.dump(out, f, indent=1)
    print(f"{a.out}: {a.map}, sim_start {mapcfg.SIM_START}, rules {len(mapcfg.RULES)}")


if __name__ == "__main__":
    main()

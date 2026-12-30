"""Local test server: web/ at /, the built data/ at /data/.  python -I serve.py [--port 8790] [--data DIR] [--cache DIR]
(Listens on 127.0.0.1 only.)

Map builds from the viewer ("+ add map"): POST /api/build {"map", "top", "tas_file"?, "tas_ms"?} runs
pipeline/build_map.py for that map (one build at a time; the leaderboard is re-read when the map is already built or
its cached page had no records), GET /api/build -> its state and log.
Requests must carry the header X-SC-Build: 1 - a page on another site can't send it to this server without a CORS
preflight, which is never granted - and every request must name this server as 127.0.0.1 / localhost in its Host header
(a DNS-rebinding page arrives under its own name). --no-build turns the API off (404).
Only for your own computer: never expose serve.py. A public site is static files behind a normal web server."""
import argparse
import functools
import http.server
import json
import os
import re
import subprocess
import sys
import threading

ROOT = os.path.dirname(os.path.abspath(__file__))
DATA = [os.path.join(ROOT, "data")]
CACHE = [None]
TAS_JSON = [os.path.join(ROOT, "tas.json")]
BUILD_ON = [True]
MAP_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.\-]{0,63}$")   # Surf Gateway map names: surf_boreas_b3, ...
MAX_TOP = 15                 # the leaderboard's first page
LOG_LINES = 400
BUILD_TIMEOUT_S = 20 * 60    # a build stuck longer than this is killed
PORT = [8790]

job = {"state": "idle", "map": None, "log": [], "code": None}
job_lock = threading.Lock()


def check_request(body):
    """-> (args dict, None) or (None, error text) for a build request body"""
    m = str(body.get("map", "")).strip()
    if not MAP_RE.match(m):
        return None, "map name: letters, digits, _ . - only (as in speedrun.eu/maps/<name>/records)"
    try:
        top = int(body.get("top", 15))
    except (TypeError, ValueError, OverflowError):
        return None, "runs: a number"
    if not 1 <= top <= MAX_TOP:
        return None, f"runs: 1 to {MAX_TOP}"
    out = {"map": m, "top": top}
    tf, tms = str(body.get("tas_file") or "").strip(), body.get("tas_ms")
    if tf or tms not in (None, ""):
        if not tf or not os.path.isfile(tf):
            return None, f"TAS file not found: {tf}"
        try:
            tms = float(tms)
        except (TypeError, ValueError, OverflowError):
            return None, "TAS time: a number of ms (e.g. 36883.1)"
        if not 1000 <= tms <= 3_600_000:
            return None, "TAS time: in ms (e.g. 36883.1)"
        out.update(tas_file=os.path.abspath(tf), tas_ms=tms)
    return out, None


def save_tas(mapname, path, ms):
    """add / replace the map's TAS in tas.json (the build reads it)"""
    try:
        with open(TAS_JSON[0], encoding="utf-8") as fh:
            cfg = json.load(fh)
    except (OSError, ValueError):
        cfg = {}
    cfg[mapname] = {"file": path.replace("\\", "/"), "time_ms": ms, "label": "TAS",
                    "note": f"{ms:g} ms (added in the viewer)"}
    with open(TAS_JSON[0], "w", encoding="utf-8") as fh:
        json.dump(cfg, fh, indent=1)


def needs_refresh(mapname):
    """re-read the leaderboard: updating a built map, or the cached page was empty (a name tried before it had runs)"""
    if os.path.exists(os.path.join(DATA[0], mapname, "runs.json")):
        return True
    try:
        with open(os.path.join(CACHE[0], mapname, "records.html"), encoding="utf-8", errors="replace") as fh:
            return "No records found" in fh.read()
    except OSError:
        return False                       # never fetched: the build downloads it anyway


def run_build(args):
    # -u: unbuffered, so the build's progress lines reach the page as they're printed (a pipe is block-buffered)
    cmd = [sys.executable, "-I", "-u", os.path.join(ROOT, "pipeline", "build_map.py"), args["map"], "--top", str(args["top"]),
           "--out", DATA[0], "--cache", CACHE[0], "--tas", TAS_JSON[0]] + (["--refresh"] if needs_refresh(args["map"]) else [])
    try:
        p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, cwd=ROOT,
                             text=True, encoding="utf-8", errors="replace")
        killer = threading.Timer(BUILD_TIMEOUT_S, p.kill)
        killer.start()
        for line in p.stdout:
            with job_lock:
                job["log"] = (job["log"] + [line.rstrip()])[-LOG_LINES:]
        code = p.wait()
        if not killer.is_alive():
            with job_lock:
                job["log"].append(f"stopped: the build took longer than {BUILD_TIMEOUT_S // 60} min")
        killer.cancel()
    except OSError as e:
        code = -1
        with job_lock:
            job["log"].append(f"could not start the build: {e}")
    with job_lock:
        job["code"] = code
        job["state"] = "done" if code == 0 else "failed"
        if code != 0 and any("no records" in x for x in job["log"]):
            job["log"].append(f"Surf Gateway has no records under '{args['map']}'. Use the exact name from the map's "
                              "speedrun.eu address (speedrun.eu/maps/<name>/records), e.g. surf_boreas_b3, not surf_boreas.")


class Handler(http.server.SimpleHTTPRequestHandler):
    def translate_path(self, path):
        p = path.split("?", 1)[0].split("#", 1)[0]
        if p.startswith("/data/"):
            base, rest = DATA[0], p[len("/data/"):]
        else:
            base, rest = os.path.join(ROOT, "web"), p.lstrip("/")
        parts = [x for x in rest.replace("\\", "/").split("/") if x not in ("", ".", "..")]
        full = os.path.normpath(os.path.join(base, *parts))
        try:
            inside = os.path.commonpath([full, base]) == base     # not just a prefix: data_old is not data
        except ValueError:                                        # another drive
            inside = False
        return full if inside else base

    def end_headers(self):
        self.send_header("Cache-Control", "no-cache")          # local testing: always the files on disk
        super().end_headers()

    def log_message(self, *a):
        pass

    def send_json(self, code, obj):
        b = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def local_host(self):
        """the Host header names this server on the loopback (not a rebinding attacker's domain)"""
        return self.headers.get("Host", "") in (f"127.0.0.1:{PORT[0]}", f"localhost:{PORT[0]}")

    def api_ok(self):
        if not BUILD_ON[0]:
            self.send_json(404, {"error": "map builds are off on this server"})
            return False
        if self.headers.get("X-SC-Build") != "1" or not self.local_host():
            self.send_json(403, {"error": "builds only from this computer's own viewer"})
            return False
        return True

    def do_GET(self):
        if self.path.split("?", 1)[0] == "/api/build":
            if self.api_ok():
                with job_lock:
                    self.send_json(200, dict(job))
            return
        super().do_GET()

    def do_POST(self):
        what = self.path.split("?", 1)[0]
        if what != "/api/build":
            self.send_json(404, {"error": "not found"})
            return
        if not self.api_ok():
            return
        try:
            n = int(self.headers.get("Content-Length") or 0)
            if n < 0:
                raise ValueError
            if n > 10000:
                self.send_json(413, {"error": "the request is too big"})
                return
            body = json.loads(self.rfile.read(n) or b"{}")
            if not isinstance(body, dict):
                raise ValueError
        except (ValueError, RecursionError):
            self.send_json(400, {"error": "bad request"})
            return
        args, err = check_request(body)
        if err:
            self.send_json(400, {"error": err})
            return
        with job_lock:
            if job["state"] == "running":
                self.send_json(409, {"error": f"a build of {job['map']} is running"})
                return
            job.update(state="running", map=args["map"], log=[f"building {args['map']} ({args['top']} runs)..."],
                       code=None)
        if "tas_file" in args:
            save_tas(args["map"], args["tas_file"], args["tas_ms"])
            with job_lock:
                job["log"].append(f"TAS added to tas.json: {args['tas_file']} ({args['tas_ms']:g} ms)")
        threading.Thread(target=run_build, args=(args,), daemon=True).start()
        self.send_json(202, {"ok": True, "map": args["map"]})


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8790)
    ap.add_argument("--data", default=DATA[0], help="the built data folder (default: ./data)")
    ap.add_argument("--cache", default=None, help="downloads (default: 'cache' next to the data folder)")
    ap.add_argument("--tas", default=TAS_JSON[0], help="the TAS list builds read (default: ./tas.json)")
    ap.add_argument("--no-build", action="store_true", help="no map builds from the viewer (public hosting)")
    a = ap.parse_args()
    DATA[0] = os.path.abspath(a.data)
    CACHE[0] = os.path.abspath(a.cache or os.path.join(os.path.dirname(DATA[0]), "cache"))
    TAS_JSON[0] = os.path.abspath(a.tas)
    BUILD_ON[0] = not a.no_build
    PORT[0] = a.port
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", a.port), functools.partial(Handler))
    print(f"http://127.0.0.1:{a.port}/  (data {DATA[0]}, cache {CACHE[0]}, map builds {'on' if BUILD_ON[0] else 'off'})", flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()

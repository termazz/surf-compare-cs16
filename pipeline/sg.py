"""Surf Gateway (speedrun.eu) access: records pages, map zips, demos.

Everything is cached on disk (a demo id never changes; a map zip is kept until deleted) and live requests are spaced
by at least MIN_GAP_S, so Surf Gateway sees each file once. No JSON API exists: the records page's HTML is parsed.
Downloads are untrusted data: they are only read, never executed; zips are read member by member, never extracted.
The gap holds across processes (a command-line build and a viewer build at once): the time of the last request and a
lock live in the cache folder (GAP_FILE). A 429 / 503 answer stops the whole build (SlowDown), no retries.
"""
import html
import os
import re
import shutil
import time
import urllib.error
import urllib.request
import zipfile

BASE = "https://speedrun.eu"
FASTDL = "http://dl.surfcs.net"     # the game server's download host (HTTP only): studio models not in the map zip
FASTDL_GAP_S = 0.0                  # a static file host made for game clients fetching a map's files at once
MODEL_RE = re.compile(r"^models/[A-Za-z0-9_\-]+(/[A-Za-z0-9_\-]+)*\.mdl$", re.I)
UA = "surf-compare/0.1 (community run comparison viewer)"
MIN_GAP_S = 0.0              # no spacing at first: after a "slow down" answer (SlowDown) the callers (batch.py)
                             # wait and then keep BACKOFF_GAP_S between requests
FLOOR_GAP_S = 0.0            # --gap can't go below this
BACKOFF_GAP_S = 3.0          # the spacing once Surf Gateway asked us to slow down
MAX_BYTES = 200 * 1024 * 1024
# the local Half-Life install, if any: maps / models the game already downloaded from Surf Gateway's servers
HL_DIR = os.environ.get("SC_HL_DIR", r"C:\Program Files (x86)\Steam\steamapps\common\Half-Life")
LOCAL_DIRS = ("cstrike_downloads", "cstrike", "valve")
MAP_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.\-]{0,63}$")
LOCK_STALE_S = 300           # a lock older than this was left by a killed build
_last = [0.0]                # Surf Gateway's last request (this process)
_last_dl = [0.0]             # the download host's (FastDL): its own gap, so model downloads can't starve the demos
GAP_FILE = [None]            # <cache>/.sg_last_request once a cache folder is known (records / demo / bsp)


class SlowDown(RuntimeError):
    """Surf Gateway asked us to stop (429 / 503): end the build, don't try the next file"""


def check_map(name):
    if not MAP_RE.match(str(name)):
        raise ValueError(f"not a map name: {name!r}")
    return name


def _use_cache(cache):
    os.makedirs(cache, exist_ok=True)
    GAP_FILE[0] = os.path.join(cache, ".sg_last_request")


def _stamp(host):
    """the shared file holding a host's last request time (None without a cache folder)"""
    return GAP_FILE[0] and (GAP_FILE[0] if host == "sg" else GAP_FILE[0] + "." + host)


def _last_request(host="sg"):
    t = (_last if host == "sg" else _last_dl)[0]
    if _stamp(host):
        try:
            with open(_stamp(host)) as fh:
                t = max(t, float(fh.read().strip() or 0))
        except (OSError, ValueError):
            pass
    return t


def _lock():
    """one live request at a time across processes -> the lock path (or None without a cache folder)"""
    if not GAP_FILE[0]:
        return None
    lk = GAP_FILE[0] + ".lock"
    while True:
        try:
            os.close(os.open(lk, os.O_CREAT | os.O_EXCL | os.O_WRONLY))
            return lk
        except FileExistsError:
            try:
                if time.time() - os.path.getmtime(lk) > LOCK_STALE_S:
                    os.remove(lk)
                    continue
            except OSError:
                continue
            time.sleep(1.0)


def fetch(url, dest, refresh=False, gap=None, host="sg"):
    """download url to dest (cached unless refresh); -> dest. gap: seconds since the last request (default MIN_GAP_S)"""
    if os.path.exists(dest) and not refresh:
        return dest
    lk = _lock()
    try:
        wait = _last_request(host) + (MIN_GAP_S if gap is None else gap) - time.time()
        if wait > 0:
            time.sleep(wait)
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        req = urllib.request.Request(url, headers={"User-Agent": UA})
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                data = r.read(MAX_BYTES + 1)
        except urllib.error.HTTPError as e:
            if e.code in (429, 503):
                raise SlowDown(f"{url}: the server answered {e.code}; stopping. Try again later.") from e
            raise
        finally:
            last = _last if host == "sg" else _last_dl
            last[0] = time.time()
            if _stamp(host):
                try:
                    with open(_stamp(host), "w") as fh:
                        fh.write(repr(last[0]))
                except OSError:
                    pass
    finally:
        if lk:
            try:
                os.remove(lk)
            except OSError:
                pass
    if len(data) > MAX_BYTES:
        raise ValueError(f"{url}: larger than {MAX_BYTES} bytes")
    tmp = dest + ".part"
    with open(tmp, "wb") as fh:
        fh.write(data)
    os.replace(tmp, dest)
    return dest


def _text(s):
    return html.unescape(re.sub(r"<[^>]+>", " ", s)).strip()


def _ms(t):
    """'00:27.02' / '1:02:03.45' -> ms"""
    parts = t.strip().split(":")
    sec = float(parts[-1])
    mins = int(parts[-2]) if len(parts) > 1 else 0
    hrs = int(parts[-3]) if len(parts) > 2 else 0
    return round(((hrs * 60 + mins) * 60 + sec) * 1000)


def parse_records(page, page_no=1):
    """-> list of runs (dict) from a records page's HTML, rank order. A run without a demo has demo None."""
    body = page.split("<tbody", 1)[-1].split("</tbody>", 1)[0]
    runs = []
    for i, tr in enumerate(re.findall(r"<tr\b.*?</tr>", body, re.S)):
        tds = re.findall(r"<td\b.*?</td>", tr, re.S)
        if len(tds) < 7:
            continue
        player = re.search(r'href="/players/([^"]+)"[^>]*>(.*?)</a>', tds[1], re.S)
        demo = re.search(r'href="/demos/(\d+)"', tds[6])
        try:
            ms = _ms(_text(tds[2]))
        except ValueError:
            continue
        runs.append({
            "rank": (page_no - 1) * 15 + i + 1,
            "player": _text(player.group(2)) if player else _text(tds[1]),
            "steam": html.unescape(player.group(1)).replace("%3A", ":") if player else "",
            "time_ms": ms,
            "date": _text(tds[3]),
            "version": _text(tds[4]),
            "fps": _text(tds[5]),
            "demo": int(demo.group(1)) if demo else None,
        })
    return runs


def records(mapname, cache, refresh=False):
    check_map(mapname)
    _use_cache(cache)
    p = fetch(f"{BASE}/maps/{mapname}/records", os.path.join(cache, mapname, "records.html"), refresh)
    with open(p, encoding="utf-8", errors="replace") as fh:
        return parse_records(fh.read())


def demo(mapname, demo_id, cache):
    check_map(mapname)
    demo_id = int(demo_id)                       # from the records page: digits only
    _use_cache(cache)
    return fetch(f"{BASE}/demos/{demo_id}/download", os.path.join(cache, mapname, "demos", f"{demo_id}.dem"))


def local_file(rel):
    """a game file ('maps/x.bsp', 'models/a/b.mdl') in the local Half-Life install -> its path, or None. The game
    downloads maps / models from Surf Gateway's servers into cstrike_downloads: same files as the site's (checked on
    18 maps)"""
    if not (MODEL_RE.match(rel) or re.fullmatch(r"maps/[A-Za-z0-9][A-Za-z0-9_.\-]{0,63}\.bsp", rel)):
        return None
    for sub in LOCAL_DIRS:
        p = os.path.join(HL_DIR, sub, *rel.split("/"))
        if os.path.isfile(p):
            return p
    return None


def local_maps():
    """the map names (lower-case .bsp names) in the local game folders"""
    out = set()
    for sub in LOCAL_DIRS:
        d = os.path.join(HL_DIR, sub, "maps")
        if os.path.isdir(d):
            out |= {f[:-4] for f in os.listdir(d) if f.lower().endswith(".bsp") and MAP_RE.match(f[:-4])}
    return out


def seed_bsp(mapname, cache):
    """copy the map's .bsp from the game folders into the cache (no map zip download) -> True if it's there now"""
    check_map(mapname)
    out = os.path.join(cache, mapname, f"{mapname}.bsp")
    if os.path.exists(out):
        return True
    src = local_file(f"maps/{mapname}.bsp")
    if not src or os.path.getsize(src) > MAX_BYTES:
        return False
    os.makedirs(os.path.dirname(out), exist_ok=True)
    shutil.copyfile(src, out + ".part")
    os.replace(out + ".part", out)
    return True


def parse_map_list(page):
    """a /maps page -> ([{"map", "completions"}], number of pages)"""
    out = []
    for tr in re.findall(r"<tr\b.*?</tr>", page, re.S):
        m = re.search(r'href="/maps/([^"/?#]+)(?:/records)?"', tr)
        tds = re.findall(r"<td\b.*?</td>", tr, re.S)
        if not m or len(tds) < 5:
            continue
        name = html.unescape(m.group(1))
        n = re.search(r"\d+", _text(tds[-1]))
        if MAP_RE.match(name):
            out.append({"map": name, "completions": int(n.group(0)) if n else 0})
    pages = re.search(r"Page\s+\d+\s+of\s+(\d+)", _text(page))
    return out, int(pages.group(1)) if pages else 1


MEDALS = {"\U0001f947": 1, "\U0001f948": 2, "\U0001f949": 3}


def parse_latest(page):
    """a /records?mode=top15 page -> [{"map", "player", "time_ms", "place", "date", "demo"}], newest first"""
    out = []
    for tr in re.findall(r"<tr\b.*?</tr>", page, re.S):
        tds = re.findall(r"<td\b.*?</td>", tr, re.S)
        m = re.search(r'href="/maps/([^"/?#]+)', tr)
        if len(tds) < 6 or not m:
            continue
        name = html.unescape(m.group(1))
        if not MAP_RE.match(name):
            continue
        place_txt = _text(tds[3])
        place = MEDALS.get(place_txt.strip()) or (int(re.search(r"\d+", place_txt).group(0)) if re.search(r"\d+", place_txt) else None)
        t = re.search(r"\d+:\d+(?::\d+)?\.\d+", _text(tds[2]))
        demo = re.search(r'href="/demos/(\d+)"', tds[5])
        out.append({"map": name, "player": _text(tds[1]), "time_ms": _ms(t.group(0)) if t else None, "place": place,
                    "date": _text(tds[4])[:10], "demo": int(demo.group(1)) if demo else None})
    return out


def latest_top15(cache, page=1):
    """one page (25) of Surf Gateway's newest top-15 runs on any map, newest first (always read fresh)"""
    _use_cache(cache)
    p = fetch(f"{BASE}/records?mode=top15" + (f"&page={page}" if page > 1 else ""),
              os.path.join(cache, "_latest", f"top15_p{page}.html"), refresh=True)
    with open(p, encoding="utf-8", errors="replace") as fh:
        return parse_latest(fh.read())


def map_list(cache, refresh=False):
    """every map Surf Gateway lists -> [{"map", "completions"}] (pages cached in <cache>/_maps/)"""
    _use_cache(cache)
    out, n, k = [], 1, 1
    while k <= n and k <= 100:
        p = fetch(f"{BASE}/maps?page={k}", os.path.join(cache, "_maps", f"page{k}.html"), refresh)
        with open(p, encoding="utf-8", errors="replace") as fh:
            rows, n = parse_map_list(fh.read())
        out += rows
        k += 1
    seen = set()
    return [r for r in out if not (r["map"] in seen or seen.add(r["map"]))]


def bsp(mapname, cache):
    """-> path of the map's BSP, read out of its zip (only that member)"""
    check_map(mapname)
    _use_cache(cache)
    out = os.path.join(cache, mapname, f"{mapname}.bsp")
    if os.path.exists(out):
        return out
    z = fetch(f"{BASE}/maps/{mapname}/download", os.path.join(cache, mapname, "map.zip"))
    with zipfile.ZipFile(z) as zf:
        cands = [m for m in zf.infolist() if m.filename.lower().endswith(".bsp")]
        want = [m for m in cands if os.path.basename(m.filename).lower() == f"{mapname.lower()}.bsp"] or cands
        if not want:
            raise ValueError(f"{mapname}: no .bsp in the zip")
        m = want[0]
        if m.file_size > MAX_BYTES:
            raise ValueError(f"{mapname}: bsp too large")
        data = zf.read(m)
    with open(out + ".part", "wb") as fh:
        fh.write(data)
    os.replace(out + ".part", out)
    return out


def model(mapname, rel, cache):
    """a studio model the map places ('models/x/y.mdl') -> its bytes, or None if neither the map zip nor the game
    server's download host has it (a 404 is remembered). Read only, like every download."""
    check_map(mapname)
    if not MODEL_RE.match(rel):
        raise ValueError(f"not a model path: {rel!r}")
    _use_cache(cache)
    zp = os.path.join(cache, mapname, "map.zip")
    if os.path.exists(zp):
        with zipfile.ZipFile(zp) as zf:
            for m in zf.infolist():
                if m.filename.replace("\\", "/").lower() == rel.lower():
                    return zf.read(m) if m.file_size <= MAX_BYTES else None
    dest = os.path.join(cache, mapname, *rel.split("/"))
    local = local_file(rel)                   # the local game folders (the game downloaded it from the server)
    if local and not os.path.exists(dest) and os.path.getsize(local) <= MAX_BYTES:
        with open(local, "rb") as fh:
            return fh.read()
    if os.path.exists(dest + ".missing"):
        return None
    try:
        fetch(f"{FASTDL}/{rel}", dest, gap=FASTDL_GAP_S, host="dl")
    except urllib.error.HTTPError as e:
        if e.code != 404:
            raise
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        open(dest + ".missing", "w").close()
        return None
    with open(dest, "rb") as fh:
        return fh.read()

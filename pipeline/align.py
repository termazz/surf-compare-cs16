"""Timer-start alignment across a map's runs, from the demos alone.

Surf Gateway's timer runs from the first touch of the start trigger to the first touch of the finish zone (checked on
surf_ancientmemories / surf_lowestbidder: that span = the official time within +-5 ms for all 10 runs). The demos keep
recording ~2 s after the finish, but that tail varies (1887-2084 ms), so "demo end - official - 2.04 s" is off by up to
~0.15 s per run.

Self-alignment: all runs cross the same start and finish trigger faces, which are axis-aligned (GoldSrc triggers and
server zones are boxes). Starting from the tail estimate, find the axis plane each run crosses near its estimated
start (and finish), and the two plane positions that make every run's start -> finish crossing span equal its official
time. Crossings are frame-quantized like the game's touch test (the first frame past the plane). A run's timer start
is then its start crossing (averaged with finish crossing - official time). Checked against the exact trigger touches:
every run within 13 ms (the tail estimate: up to 154 ms). Limit: when all runs cross both planes at similar
speeds, the two planes can shift together with the same fit (synthetic worst ~20 ms).
Button starts (method "button"; nfsdrag): the timer starts on a +use press in reach of the start func_button
(use_test: 64 u from the frame's origin to the button's box padded 1 u, and CBasePlayer::PlayerUse's view test against
the box clamped toward the eye).
Some buttons restart the timer on every press (nfsdrag: the last press counts), others ignore later ones, so first /
last is chosen per map by the fit: start press -> stop press in reach of a stop button (or the finish plane) = the
official time. The time is the plain sum of msec after the start press up to and including the stop press.
Hairline presses: the demo's origin is the client's, a few tenths of a unit off the server's, so a press within
HAIR_U of the reach (or HAIR_DOT of the view limit) may have counted or not (nfsdrag: 64.1 u counted, 64.3 u
not). With a stop button, each run's pair is taken as the one the rule allows, counting or skipping hairline presses,
whose span equals the run's official time (posted to 10 ms: within MATCH_MS) - start and stop on exact frames
(method "button-exact"). nfsdrag: 10 of 11 runs; the 11th (#9) is 30 ms off with every choice and keeps the plain test.
Zone maps with the zones in the map file (method "zones"; Surf Gateway's newer maps, e.g. surf_boreas_b3): the BSP
holds trigger_multiple zone_start / zone_end. The finish is the first frame the player's hull (32 x 32 x 72, 36
ducked) touches zone_end - at surf speed within a frame - and the timer start = that frame - the official time. The
start zone can't give it directly: players strafe inside it, and neither its first touch (2..114 ms late on boreas'
10 runs) nor its last (23..117 ms early) is the start (the trigger and its button re-fire only after their waits). It
is the check: a run counts when its start falls within ZONE_CHECK_MS of a touch of zone_start. One run is enough.
Falls back to the tail estimate (method "post-roll") when there are fewer than MIN_RUNS usable runs, no start plane
(players standing at a start button: nfsdrag) or the fit is poor. A finish plane alone is not enough: at a stop
button players walk in from different sides, so it means nothing there (nfsdrag WR: +158 ms).
"""
import math

POST_ROLL_MS = 2040          # the tail's typical length (initial estimate)
WINDOW_MS = 600              # look for crossings this far around an estimate
SEARCH_U = 96                # plane positions searched around the runs' median coordinate
MIN_RUNS = 3
MIN_SPEED = 100.0            # u/s: slower than this at a plane, a run can't pin it (standing at a start button)
AXIS_COS = math.cos(math.radians(35))   # runs' mean direction must be this close to an axis
MAX_RMS_MS = 15.0            # fit quality needed to trust the planes
MAX_SHIFT_MS = 500           # an aligned start further than this from the estimate is rejected


IN_USE = 1 << 5
REACH_U = 64.0
REACH_DOT = 0.7
EYE_Z, EYE_Z_DUCK = 17.0, 12.0
IN_DUCK = 1 << 2
HAIR_U = 1.0                 # presses this close to the reach may or may not have counted (client vs server origin)
HAIR_DOT = 0.02              # and this close to the view limit
LOOSE_DOT = 0.5              # Run.loose_pair: the view limit when only the official time can confirm a press
LOOSE_U = 4.0                # and this much past the reach (quenos: a counted press at 66.2 u)
MATCH_MS = 6                 # a pair's span within this of the official time (posted to 10 ms) fits
NEAR_U = 600                 # a fitted plane counts within this of where the map's runs crossed it
PRESS_BEFORE_MS = 4000       # a start press may come this long before the tail estimate (players tap while standing)


def use_test(origin, angles, box, ducked=False):
    """-> (distance, dot) of a +use press at `origin` (after the frame's move) with view `angles` to a brush button's
    box [x0,y0,z0,x1,y1,z1]; it counts when distance <= REACH_U and dot > REACH_DOT"""
    # reach: the engine pads every entity's bounds by 1 u (SV_LinkEdict absmin/absmax) and the sphere search measures
    # to that box. View (CBasePlayer::PlayerUse + UTIL_ClampVectorToBox): the vector from the eye to the padded box's
    # centre, shortened by the half-size per axis (0 inside), against the view direction
    d = math.dist(origin, [min(max(origin[k], box[k] - 1), box[k + 3] + 1) for k in range(3)])
    eye = (origin[0], origin[1], origin[2] + (EYE_Z_DUCK if ducked else EYE_Z))
    h = [(box[k + 3] - box[k]) / 2 for k in range(3)]
    v = [box[k] - 1 + h[k] - eye[k] for k in range(3)]
    v = [v[k] - h[k] if v[k] > h[k] else v[k] + h[k] if v[k] < -h[k] else 0.0 for k in range(3)]
    ln = math.sqrt(sum(x * x for x in v)) or 1.0
    pt, yw = math.radians(angles[0]), math.radians(angles[1])
    fwd = (math.cos(pt) * math.cos(yw), math.cos(pt) * math.sin(yw), -math.sin(pt))
    return d, sum(v[k] / ln * fwd[k] for k in range(3))


def in_reach(origin, angles, box, ducked=False):
    """+use reaches a brush button (use_test passes)"""
    d, dot = use_test(origin, angles, box, ducked)
    return d <= REACH_U and dot > REACH_DOT


def _hairline(d, dot):
    """a press that may have counted or not: near the reach or the view limit, and within both widened limits"""
    return d <= REACH_U + HAIR_U and dot > REACH_DOT - HAIR_DOT and (d > REACH_U - HAIR_U or dot <= REACH_DOT + HAIR_DOT)


class Run:
    def __init__(self, frames, official_ms):
        self.T = official_ms
        self.frames = frames
        self.pos = [f.origin for f in frames]
        self.cum, c = [], 0           # ms before each frame's move
        for f in frames:
            self.cum.append(c)
            c += f.msec
        self.total = c
        self.at = {t: j for j, t in enumerate(self.cum)}
        self.est = max(0, c - official_ms - POST_ROLL_MS)

    def index_at(self, t):
        lo, hi = 0, len(self.cum) - 1
        while hi - lo > 1:
            mid = (lo + hi) // 2
            if self.cum[mid] <= t:
                lo = mid
            else:
                hi = mid
        return lo

    def velocity(self, t):
        i = self.index_at(t)
        a, b = max(0, i - 2), min(len(self.pos) - 1, i + 2)
        dt = (self.cum[b] - self.cum[a]) / 1000.0
        if dt <= 0:
            return (0.0, 0.0, 0.0)
        return tuple((self.pos[b][k] - self.pos[a][k]) / dt for k in range(3))

    def presses(self, box, t_lo, t_hi, hairline=False):
        """times (ms, the press frame's cum) of +use presses (on, off the frame before) in reach of the button box
        between t_lo and t_hi; hairline=True -> [(t, sure)] including the presses that may or may not have counted"""
        out = []
        for j in range(max(1, self.index_at(t_lo)), len(self.frames)):
            if self.cum[j] > t_hi:
                break
            f = self.frames[j]
            if self.cum[j] < t_lo or not f.buttons & IN_USE or self.frames[j - 1].buttons & IN_USE:
                continue
            d, dot = use_test(f.origin, f.angles, box, bool(f.buttons & IN_DUCK))
            sure = d <= REACH_U and dot > REACH_DOT
            if hairline:
                hl = _hairline(d, dot)
                if sure or hl:
                    out.append((self.cum[j], sure and not hl))
            elif sure:
                out.append(self.cum[j])
        return out

    def span(self, t_start, t_stop):
        """the timer: msec after the start press frame up to and including the stop press frame"""
        a, b = self.at[t_start], self.at[t_stop]
        return self.cum[b] + self.frames[b].msec - self.cum[a] - self.frames[a].msec

    def exact_pair(self, sbox, fbox, rule):
        """the start / stop press pair the rule allows (hairline presses counted or skipped) whose span is the
        official time -> (t_start, t_stop) or None. rule "last": the last counted start press before the stop."""
        starts = self.presses(sbox, self.est - PRESS_BEFORE_MS, self.est + WINDOW_MS, hairline=True)
        if not starts:
            return None
        stops = self.presses(fbox, starts[0][0], self.est + self.T + WINDOW_MS, hairline=True)
        best = None
        for e, e_sure in stops:
            for i, (s, s_sure) in enumerate(starts):
                if s >= e:
                    break
                skipped = starts[i + 1:] if rule == "last" else starts[:i]
                if any(sure and x < e for x, sure in skipped):
                    continue              # a press that surely counted would have moved the start
                err = abs(self.span(s, e) - self.T)
                if err <= MATCH_MS and (best is None or err < best[0]):
                    best = (err, s, e)
            if e_sure:
                break                     # the stop can't be after the first press that surely counted
        return best[1:] if best else None

    def loose_pair(self, sbox, fbox, rule="last"):
        """when no press passes the strict +use test (surf_quenos: three runs pressed at view dots 0.61-0.68
        and the server still started their timers - the demo's view angles aren't quite the server's):
        presses within reach at a looser view limit, kept only as a start / stop pair whose span is the official time
        (MATCH_MS) -> (t_start, t_stop) or None"""
        def loose(box, lo, hi):
            out = []
            for j in range(max(1, self.index_at(lo)), len(self.frames)):
                if self.cum[j] > hi:
                    break
                f = self.frames[j]
                if self.cum[j] >= lo and f.buttons & IN_USE and not self.frames[j - 1].buttons & IN_USE:
                    d, dot = use_test(f.origin, f.angles, box, bool(f.buttons & IN_DUCK))
                    if d <= REACH_U + LOOSE_U and dot > LOOSE_DOT:
                        out.append(self.cum[j])
            return out
        starts = loose(sbox, self.est - PRESS_BEFORE_MS, self.est + WINDOW_MS)
        if not starts:
            return None
        stops = loose(fbox, starts[0], self.est + self.T + WINDOW_MS)
        sure = self.presses(sbox, self.est - PRESS_BEFORE_MS, self.est + self.T + WINDOW_MS)   # surely counted
        best = None
        for e in stops[:6]:
            for s in starts:
                # a press that surely counted would have moved the start (rule "last": a later one; "first": earlier)
                if any((s < x < e) if rule == "last" else (x < s) for x in sure):
                    continue
                if s < e:
                    err = abs(self.span(s, e) - self.T)
                    if err <= MATCH_MS and (best is None or err < best[0]):
                        best = (err, s, e)
        return best[1:] if best else None

    def crossing(self, axis, sign, c, t_est):
        """time (ms) the run crosses coordinate c on `axis` moving in `sign` direction, nearest t_est within WINDOW"""
        i0, i1 = self.index_at(t_est - WINDOW_MS), self.index_at(t_est + WINDOW_MS)
        best = None
        for j in range(max(1, i0), min(len(self.pos) - 1, i1) + 1):
            a, b = (self.pos[j - 1][axis] - c) * sign, (self.pos[j][axis] - c) * sign
            if a < 0 <= b and abs(self.pos[j][axis] - self.pos[j - 1][axis]) < 400:
                t = self.cum[j]                    # the game sees the touch on the first frame past the plane
                if best is None or abs(t - t_est) < abs(best - t_est):
                    best = t
        return best


def crossings_near(run, plane, near_u=NEAR_U):
    """all times (ms) a run crosses a fitted plane {"axis","sign","c","point"} in its direction, within near_u of the
    point where the map's runs crossed it (an axis plane is infinite: elsewhere on the route it means nothing)"""
    ax, sg, c, pt = plane["axis"], plane["sign"], plane["c"], plane["point"]
    out = []
    for j in range(1, len(run.pos)):
        a0, b0 = (run.pos[j - 1][ax] - c) * sg, (run.pos[j][ax] - c) * sg
        if a0 < 0 <= b0 and abs(run.pos[j][ax] - run.pos[j - 1][ax]) < 400:
            if all(abs(run.pos[j][k] - pt[k]) <= near_u for k in range(3) if k != ax):
                out.append(run.cum[j])
    return out


def _median_point(runs, times):
    pts = [r.pos[r.index_at(t)] for r, t in zip(runs, times) if t is not None]
    return [sorted(p[k] for p in pts)[len(pts) // 2] for k in range(3)] if pts else None


HULL_XY, HULL_Z, HULL_Z_DUCK = 16.0, 36.0, 18.0
ZONE_SEARCH_MS = 1500        # the finish-zone touch is looked for this far around the estimated finish
ZONE_CHECK_MS = 150          # the start found must be this close to a touch of the start zone
KNOWN_TOL_MS = 150           # timers.json maps: the start / stop pair this close to the official time. The server times on
                             # its own clock, the demo sums the player's frame lengths: over a run they drift apart by
                             # tens of ms (demise: 14..112 ms), so the start is the frame the run leaves the start trigger /
                             # presses the start button (all runs on the start line), the official time only picks the pair


def touching(f, box):
    """the player's hull at the frame's origin overlaps a trigger box"""
    o, hz = f.origin, (HULL_Z_DUCK if f.buttons & IN_DUCK else HULL_Z)
    return (box[0] - HULL_XY <= o[0] <= box[3] + HULL_XY and box[1] - HULL_XY <= o[1] <= box[4] + HULL_XY
            and box[2] - hz <= o[2] <= box[5] + hz)


def zone_start(run, zones, official_ms, t_lo=None, t_hi=None):
    """the timer start (ms) of a run on a map with zone_start / zone_end: first zone_end touch in [t_lo, t_hi] - the
    official time, if a touch of zone_start is within ZONE_CHECK_MS of it; else None"""
    t_lo = run.est + official_ms - ZONE_SEARCH_MS if t_lo is None else t_lo
    t_hi = run.est + official_ms + ZONE_SEARCH_MS if t_hi is None else t_hi
    e = next((j for j in range(max(0, run.index_at(t_lo)), len(run.frames))
              if run.cum[j] >= t_lo and touching(run.frames[j], zones["end"])), None)
    if e is None or run.cum[e] > t_hi:
        return None
    t0 = run.cum[e] - official_ms
    lo, hi = run.index_at(t0 - ZONE_CHECK_MS), run.index_at(t0 + ZONE_CHECK_MS)
    if not any(abs(run.cum[j] - t0) <= ZONE_CHECK_MS and touching(run.frames[j], zones["start"])
               for j in range(lo, hi + 1)):
        return None
    return round(t0)


def known_start(run, known, official_ms, t_lo=None, t_hi=None):
    """the timer start (ms) on a map whose start and stop are known (timers.json: the server's zones / buttons, the
    map file doesn't hold them): the finish = the first touch of the stop zone or the first +use press in reach of
    the stop button around the estimated finish; the start = that - the official time, counted only if the run
    touches the start trigger / presses in reach of the start button within ZONE_CHECK_MS of it; else None"""
    t_lo = run.est + official_ms - ZONE_SEARCH_MS if t_lo is None else t_lo
    t_hi = run.est + official_ms + ZONE_SEARCH_MS if t_hi is None else t_hi
    stop, start = known["stop"], known["start"]
    fr = run.frames
    if "zone" in stop:                 # the timer stops on the first touch
        e = next((j for j in range(max(0, run.index_at(t_lo)), len(fr))
                  if run.cum[j] >= t_lo and touching(fr[j], stop["zone"])), None)
        fins = [run.cum[e]] if e is not None and run.cum[e] <= t_hi else []
    else:                              # players spam +use: any press in reach may be the one the server counted
        fins = [t for t, _ in run.presses(stop["button"], t_lo, t_hi, hairline=True)]
    if not fins:
        return None
    if "trigger" in start:             # the trigger restarts the timer while the player touches it: the start that
        # counts is the LAST frame inside, before leaving (the TAS runs verified in game: utopia 2654, demise 4707,
        # toba 3939, malevolent 1475 ms - each one frame before the first frame outside)
        starts = [run.cum[j] for j in range(len(fr) - 1)
                  if run.cum[j] < fins[-1] and touching(fr[j], start["trigger"]) and not touching(fr[j + 1], start["trigger"])]
    else:
        starts = [t for t, _ in run.presses(start["button"], 0, fins[-1], hairline=True)]
    # re-entering the start zone / pressing the start button again restarts the timer: the start that counts is the
    # LAST one before the stop. The official time picks the stop (and checks the pair); the start = that frame
    cands = []
    for f in fins:
        before = [s for s in starts if s < f]
        if before:
            cands.append((abs(f - before[-1] - official_ms), before[-1]))
    best = min(cands, default=None)
    return round(best[1]) if best and best[0] <= KNOWN_TOL_MS else None


def known_timer(known):
    """timers.json entry -> the report's timer (what the viewer draws, what times the TAS)"""
    return {"kind": "known", "start": dict(known["start"]), "stop": dict(known["stop"])}


STOP_SNAP_MS = 300           # the stop event is looked for this close to start + official time (utopia: the map's
                             # trigger refires + moving buttons put the touch ~125 ms before start + official)


def stop_event(frames, timer, t0, official_ms):
    """the frame the run's timer stopped on (demo ms): its stop press / first touch of the stop zone nearest start +
    official time. The official time is posted to 10 ms and frames are ~8 ms, so start + official can land a frame
    before the press (quenos: half the runs, ~10 u). -> None when the map's timer has no stop event to find"""
    if not timer or t0 is None:
        return None
    run = Run(frames, official_ms)
    target = t0 + official_ms
    lo, hi = target - STOP_SNAP_MS, target + STOP_SNAP_MS
    kind, box, press = timer.get("kind"), None, False
    if kind == "button" and timer.get("finish_box"):
        box, press = timer["finish_box"], True
    elif kind == "known":
        stop = timer.get("stop") or {}
        box, press = (stop["button"], True) if "button" in stop else (stop.get("zone"), False)
    elif kind == "zones":
        box = timer.get("end")
    if not box:
        return None
    cands = []
    for j in range(max(1, run.index_at(lo)), len(frames)):
        if run.cum[j] > hi:
            break
        if run.cum[j] < lo:
            continue
        f = frames[j]
        if press:
            if f.buttons & IN_USE and not frames[j - 1].buttons & IN_USE:
                d, dot = use_test(f.origin, f.angles, box, bool(f.buttons & IN_DUCK))
                if d <= REACH_U + LOOSE_U and dot > LOOSE_DOT:
                    cands.append(run.cum[j])
        elif touching(f, box) and not touching(frames[j - 1], box):
            cands.append(run.cum[j])
    return round(min(cands, key=lambda t: abs(t - target))) if cands else None


def time_run(frames, report, official_ms=None):
    """time another run of the map (a TAS) with the timer the map's runs were aligned on -> (t0 ms, measured ms,
    method) or None. Zone maps: the last start-plane crossing before the first finish-plane crossing; button maps: the
    start press the map uses (first / last in reach) before the first stop press (or finish crossing)."""
    t = report.get("timer")
    if not t:
        return None
    run = Run(frames, 0)
    fin_plane = t.get("finish")
    if t["kind"] == "zones":
        # the TAS: its own time from its finish-zone touch, checked against its start-zone touches like the runs
        if official_ms is None:
            return None
        zs = {"start": t["start"], "end": t["end"]}
        first = next((run.cum[j] for j, f in enumerate(frames) if touching(f, zs["start"])), None)
        if first is None:
            return None
        t0 = zone_start(run, zs, official_ms, first, run.total)
        if t0 is not None:
            return t0, official_ms, "zones"
        e = next((j for j in range(run.index_at(first), len(frames)) if touching(frames[j], zs["end"])), None)
        last = max((run.cum[j] for j in range(run.index_at(first), e or 0) if touching(frames[j], zs["start"])),
                   default=None)
        return (last, run.cum[e] - last, "zones") if e is not None and last is not None else None
    if t["kind"] == "known":
        if official_ms is None:
            return None
        t0 = known_start(run, t, official_ms, 0, run.total)
        return (t0, official_ms, "known") if t0 is not None else None
    if t["kind"] == "planes":
        fins = crossings_near(run, fin_plane)
        starts = crossings_near(run, t["start"])
        for f in fins:
            before = [x for x in starts if x < f]
            if before:
                return before[-1], f - before[-1], "aligned"
        return None
    # button
    presses = run.presses(t["start_box"], 0, run.total)
    if not presses:
        return None
    if t.get("finish_box"):
        fins = [x for x in run.presses(t["finish_box"], presses[0], run.total)]
    elif fin_plane:
        fins = crossings_near(run, fin_plane)
    else:
        fins = []
    for f in fins:
        before = [x for x in presses if x < f]
        if before:
            s0 = before[-1] if t["press"] == "last" else before[0]
            return s0, f - s0, "button"
    return None


def _plane(runs, when):
    """the axis plane the runs cross at their estimated times `when(run)`: (axis, sign, median coordinate, runs used)"""
    dirs, used = [], []
    for r in runs:
        v = r.velocity(when(r))
        s = math.sqrt(sum(x * x for x in v))
        if s >= MIN_SPEED:
            dirs.append(tuple(x / s for x in v))
            used.append(r)
    if len(used) < MIN_RUNS:
        return None
    mean = [sum(d[k] for d in dirs) / len(dirs) for k in range(3)]
    ln = math.sqrt(sum(x * x for x in mean)) or 1.0
    axis = max(range(3), key=lambda k: abs(mean[k]))
    if abs(mean[axis]) / ln < AXIS_COS:
        return None
    sign = 1 if mean[axis] > 0 else -1
    coords = sorted(r.pos[r.index_at(when(r))][axis] for r in used)
    return axis, sign, coords[len(coords) // 2], used


def _button_starts(runs, buttons, fp):
    """button-start alignment: -> (list of (t0, method) or None per run, report) or None if no start button fits.
    A start button + rule + stop button that gives most runs an exact pair (Run.exact_pair; at least MIN_RUNS and half
    the runs) wins; else the plain presses' fit to a stop button or the finish plane within MAX_RMS_MS; else the one
    whose exact or loose pairs (Run.loose_pair) cover that many runs."""
    best = None                      # (key, sb, rule, fname, fbox, s, n, f, rms, pairs); smaller key wins
    for sb in buttons:
        starts = [r.presses(sb["box"], r.est - PRESS_BEFORE_MS, r.est + WINDOW_MS) for r in runs]
        if sum(1 for p in starts if p) < MIN_RUNS:
            continue
        # finish candidates: the first press in reach of another button near the estimated finish, else the plane
        finishes = []
        for fb in buttons:
            if fb is sb:
                continue
            f = []
            for r in runs:
                p = r.presses(fb["box"], r.est + r.T - WINDOW_MS - 1000, r.est + r.T + WINDOW_MS)
                f.append(p[0] if p else None)
            if sum(1 for x in f if x is not None) >= MIN_RUNS:
                finishes.append((f"button {fb['model']} {fb['name']}".strip(), fb["box"], f))
        if fp:
            finishes.append(("finish plane", None, [r.crossing(fp[0], fp[1], fp[2], r.est + r.T) for r in runs]))
        for rule in ("last", "first"):
            s = [(p[-1] if rule == "last" else p[0]) if p else None for p in starts]
            for fname, fbox, f in finishes:
                res = [f[i] - s[i] - runs[i].T for i in range(len(runs)) if s[i] is not None and f[i] is not None]
                if len(res) < MIN_RUNS:
                    continue
                rms = math.sqrt(sum(x * x for x in res) / len(res))
                pairs = [r.exact_pair(sb["box"], fbox, rule) for r in runs] if fbox else [None] * len(runs)
                n_exact = sum(1 for x in pairs if x)
                need = max(MIN_RUNS, (len(runs) + 1) // 2)
                if n_exact >= need:
                    key = (0, -n_exact, rms)
                elif rms <= MAX_RMS_MS:
                    key = (1, 0, rms)
                elif fbox:
                    # last resort before the tail estimate: pairs the official time confirms under the looser view
                    # test (Run.loose_pair). surf_sahara: players spam +use at both buttons at view dots 0.55-0.7 and
                    # up to ~67 u, so the strict pairs fit 5 of 11 runs and the plain presses' rms is 42 ms - yet the
                    # loose pairs fit 10 of 11 with rule "last" (3 with "first")
                    pairs = [p or r.loose_pair(sb["box"], fbox, rule) for p, r in zip(pairs, runs)]
                    n_conf = sum(1 for x in pairs if x)
                    if n_conf < need:
                        continue
                    key = (2, -n_conf, rms)
                else:
                    continue
                if best is None or key < best[0]:
                    best = (key, sb, rule, fname, fbox, s, len(res), f, rms, pairs)
    if not best:
        return None
    _, sb, rule, fname, fbox, s, n, f, rms, pairs = best
    timer = {"kind": "button", "start_box": sb["box"], "press": rule, "finish_box": fbox}
    if fbox is None and fp:
        timer["finish"] = {"axis": fp[0], "sign": fp[1], "c": fp[2], "point": _median_point(runs, f)}
    out = []
    for i, (t, r, pair) in enumerate(zip(s, runs, pairs)):
        if not pair and fbox:
            pair = pairs[i] = r.loose_pair(sb["box"], fbox, rule)
        if pair:
            out.append((pair[0], "button-exact"))
        elif t is not None and abs(t - r.est) <= MAX_SHIFT_MS + PRESS_BEFORE_MS:
            out.append((round(t), "button"))
        else:
            out.append(None)
    return out, {"method": "button", "rms_ms": round(rms, 1), "fitted": n, "exact": sum(1 for x in pairs if x),
                 "start_button": f"{sb['model']} {sb['name']}".strip(), "press": rule, "finish_check": fname,
                 "timer": timer}


def align(runs_in, buttons=None, zones=None, known=None):
    """known: the map's timers.json entry (start trigger / button, stop zone / button) - used first when given"""
    res, report = _align(runs_in, buttons, zones)
    if known:
        got = [known_start(Run(f, t), known, t) for f, t in runs_in]
        n = sum(1 for g in got if g is not None)
        if n:
            res = [(g, "known") if g is not None else x for g, x in zip(got, res)]
            for k in ("why", "rms_ms", "fitted", "exact", "zones"):
                report.pop(k, None)
            report.update(method="known", known=n, timer=known_timer(known), source=known.get("source", ""))
        else:
            report["known_failed"] = "no run's finish and start matched the known start / stop"
    return res, report


def _align(runs_in, buttons=None, zones=None):
    """runs_in: [(frames, official_ms)] for one map; buttons: bspmesh.buttons() of the map (button starts); zones:
    bspmesh.zones() -> list of (t0_ms, method) in the same order, plus a report dict. method: "zones" (the map's
    finish zone - the official time, checked on its start zone), "aligned" (start and finish planes), "button-exact"
    (the start-button press, its pair to the stop press = the official time), "button" (the start-button press by the
    plain test) or "post-roll" (the tail estimate)."""
    res, report = _align_by_runs(runs_in, buttons)
    if zones and zones.get("start") and zones.get("end"):
        got = [zone_start(Run(f, t), zones, t) for f, t in runs_in]
        n = sum(1 for g in got if g is not None)
        if n:
            res = [(g, "zones") if g is not None else x for g, x in zip(got, res)]
            report.pop("why", None)
            report.update(method="zones", zones=n,
                          timer={"kind": "zones", "start": list(zones["start"]), "end": list(zones["end"])})
    return res, report


def _align_by_runs(runs_in, buttons=None):
    runs = [Run(f, t) for f, t in runs_in]
    fallback = [(r.est, "post-roll") for r in runs]
    report = {"runs": len(runs)}
    if len(runs) < MIN_RUNS:
        report["why"] = f"fewer than {MIN_RUNS} runs"
        return fallback, report
    sp = _plane(runs, lambda r: r.est)
    fp = _plane(runs, lambda r: r.est + r.T)
    report["start_plane"] = sp[:3] if sp else None
    report["finish_plane"] = fp[:3] if fp else None
    def by_button(why):
        got = _button_starts(runs, buttons, fp) if buttons else None
        if not got:
            report["why"] = why
            return fallback, report
        res, rep = got
        report.update(rep)
        return [x if x is not None else fb for x, fb in zip(res, fallback)], report
    if not fp or not sp:
        return by_button("no finish plane" if not fp else "no start plane (standing start, e.g. a start button)")
    offsets = range(-SEARCH_U, SEARCH_U + 1)
    F = {o: [r.crossing(fp[0], fp[1], fp[2] + o, r.est + r.T) for r in runs] for o in offsets}
    S = {o: [r.crossing(sp[0], sp[1], sp[2] + o, r.est) for r in runs] for o in offsets}
    best = None
    for so in offsets:
        for fo in offsets:
            res = [F[fo][i] - S[so][i] - runs[i].T for i in range(len(runs))
                   if F[fo][i] is not None and S[so][i] is not None]
            if len(res) < MIN_RUNS:
                continue
            rms = math.sqrt(sum(x * x for x in res) / len(res))
            score = rms + 0.002 * (so * so + fo * fo) ** 0.5       # tiny pull to the median planes (tie-break)
            if best is None or score < best[0]:
                best = (score, rms, so, fo, len(res))
    if best and best[1] <= MAX_RMS_MS:
        _, rms, so, fo, n = best
        out = []
        for i, r in enumerate(runs):
            s, f = S[so][i], F[fo][i]
            if s is not None and f is not None:
                t0 = (s + f - r.T) / 2
            elif s is not None:
                t0 = s
            elif f is not None:
                t0 = f - r.T
            else:
                out.append(fallback[i])
                continue
            out.append((round(t0), "aligned") if abs(t0 - r.est) <= MAX_SHIFT_MS else fallback[i])
        report.update(method="aligned", rms_ms=round(rms, 1), fitted=n, start_offset_u=so, finish_offset_u=fo,
                      timer={"kind": "planes",
                             "start": {"axis": sp[0], "sign": sp[1], "c": sp[2] + so,
                                       "point": _median_point(runs, S[so])},
                             "finish": {"axis": fp[0], "sign": fp[1], "c": fp[2] + fo,
                                        "point": _median_point(runs, F[fo])}})
        return out, report
    return by_button(f"start/finish fit too loose (rms {best[1]:.0f} ms)" if best else "too few runs cross both planes")

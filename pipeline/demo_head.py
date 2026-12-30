"""A map's demo template for the TAS editor's demo export (web/tas/demo.js): a Surf Gateway demo cut to its LOADING
segment (server info, precache lists, the map) and the first frame group of its playback segment, with the
directory rewritten. ~30 KB, itself a valid one-frame demo. Written to data/<map>/demohead.dem by build_map.py.

Surf Gateway's demos are written by the server: after a type-2 frame, the playback segment is one group per game
frame (9 = client buffer, 4 = ClientData, 1 = network message) and a closing type 5. Any other layout is refused,
because the editor's writer relies on the view coming from those frames alone.
"""
import struct

HEAD, DIRENT, DI, SEQ = 544, 92, 436, 28


def _frame_len(d, p):
    t = d[p]
    q = p + 9
    if t in (0, 1):
        q += DI + SEQ
        q += 4 + struct.unpack_from("<i", d, q)[0]
    elif t == 2:
        pass
    elif t == 3:
        q += 64
    elif t == 4:
        q += 32
    elif t == 5:
        return -1
    elif t == 6:
        q += 84
    elif t == 7:
        q += 8
    elif t == 8:
        q += 8 + struct.unpack_from("<i", d, q + 4)[0] + 16
    elif t == 9:
        q += 4 + struct.unpack_from("<i", d, q)[0]
    else:
        raise ValueError(f"unknown frame type {t} at {p}")
    if q > len(d) or q <= p:
        raise ValueError("truncated demo")
    return q - p


def head(data):
    """demo bytes -> the template's bytes. ValueError when it is not a server-written two-segment demo."""
    try:
        return _head(data)
    except struct.error as e:
        raise ValueError(f"truncated or malformed demo: {e}") from None


def _head(d):
    if len(d) < HEAD + 4 or not d[:6] == b"HLDEMO":
        raise ValueError("not an HLDEMO file")
    diroff = struct.unpack_from("<i", d, 540)[0]
    if not HEAD <= diroff <= len(d) - 4:
        raise ValueError(f"bad directory offset {diroff}")
    n = struct.unpack_from("<i", d, diroff)[0]
    if n != 2 or diroff + 4 + 2 * DIRENT > len(d):
        raise ValueError(f"expected 2 segments, found {n}")
    ents = [bytearray(d[diroff + 4 + i * DIRENT: diroff + 4 + (i + 1) * DIRENT]) for i in range(2)]
    (loff, llen), (poff, plen) = (struct.unpack_from("<ii", e, 84) for e in ents)
    for off, ln in ((loff, llen), (poff, plen)):
        if off < HEAD or ln < 0 or off + ln > len(d):
            raise ValueError("bad segment")
    p, frames, seen = poff, [], set()
    while p < poff + plen:
        ln = _frame_len(d, p)
        t = d[p]
        if ln < 0:
            break
        if t in (9, 4, 1):
            if t in seen:
                raise ValueError(f"frame type {t} twice in a group: not a server-written demo")
            seen.add(t)
        elif seen:
            raise ValueError(f"frame type {t} inside a frame group: not a server-written demo")
        frames.append(d[p:p + ln])
        p += ln
        if t == 1:
            break
    if 1 not in seen or 4 not in seen:
        raise ValueError("no ClientData + network frame group: not a server-written demo")
    end = bytearray(9)
    end[0] = 5
    play = b"".join(frames) + bytes(end)
    out = bytearray(d[:HEAD]) + d[loff:loff + llen]
    new_poff = len(out)
    out += play
    struct.pack_into("<i", out, 540, len(out))
    struct.pack_into("<ii", ents[0], 84, HEAD, llen)
    time = struct.unpack_from("<f", frames[-1], 1)[0]
    struct.pack_into("<fiii", ents[1], 76, time, len(frames) + 1, new_poff, len(play))
    out += struct.pack("<i", 2) + ents[0] + ents[1]
    return bytes(out)


if __name__ == "__main__":
    import sys
    if len(sys.argv) != 3:
        raise SystemExit("usage: demo_head.py <demo.dem> <demohead.dem>")
    with open(sys.argv[1], "rb") as fh:
        h = head(fh.read())
    with open(sys.argv[2], "wb") as fh:
        fh.write(h)
    print(f"{sys.argv[2]}: {len(h)} bytes")

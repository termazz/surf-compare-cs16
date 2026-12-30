"""GoldSrc .dem reader (no dependencies): one record per network-message frame.

Demo layout (HLDEMO, demo protocol 5): 544-byte header -> directory (entries with offset/length); each entry is a
stream of frames: u8 type, f32 time, i32 frame, then a type-specific body. Types 0/1 = network message: DemoInfo
(436 bytes: timestamp, ref_params 232, usercmd 52, movevars 132, view 12, viewmodel 4), 28 bytes of sequence numbers,
i32 length + message.

Surf Gateway's demos are built by the server at the run's own tick (131 fps, msec 7/8): one frame per game frame.
The positions (ref_params simorg) match a replay to ~0.02 u; the stored velocity (simvel) lags a frame and overshoots
at ramp contacts, so speed is computed from the positions instead (track.py).
"""
import struct
from dataclasses import dataclass


@dataclass
class Frame:
    msec: int              # this frame's length in ms (the usercmd's msec)
    origin: tuple          # (x, y, z), the client's simulated origin
    angles: tuple          # (pitch, yaw, roll), the usercmd's view angles
    onground: int
    buttons: int
    viewz: float = None    # ref_params viewheight z: 17 standing, 12 ducked (in between while ducking on the ground)


def read(data):
    """-> (map name, [Frame]) for the playback frames (frametime > 0) of a demo file's bytes. ValueError for anything
    malformed or truncated."""
    try:
        return _read(data)
    except struct.error as e:
        raise ValueError(f"truncated or malformed demo: {e}") from None


def _read(data):
    if len(data) < 544 or not data[:8].startswith(b"HLDEMO"):
        raise ValueError("not an HLDEMO file")
    mapname = data[16:276].split(b"\0")[0].decode("latin1")
    diroff = struct.unpack_from("<i", data, 540)[0]
    if not 544 <= diroff <= len(data) - 4:                   # downloads are untrusted: every offset is checked
        raise ValueError(f"bad directory offset {diroff}")
    n = struct.unpack_from("<i", data, diroff)[0]
    if not 0 < n < 64:
        raise ValueError(f"bad directory ({n} entries)")
    out = []
    if diroff + 4 + n * 92 > len(data):
        raise ValueError("directory past the end of the file")
    for i in range(n):
        o = diroff + 4 + i * 92
        off = struct.unpack_from("<i", data, o + 84)[0]
        if not 544 <= off < len(data):
            raise ValueError(f"bad segment offset {off}")
        p = off
        while p + 9 <= len(data):
            ftype = data[p]
            p += 9
            if ftype in (0, 1):
                q = p + 4                                    # skip the DemoInfo timestamp
                rp = struct.unpack_from("<3f3f3f3f3fff5i3f3f3ff3fi", data, q)
                frametime, onground = rp[15], rp[20]
                simorg, viewz = rp[25:28], rp[30]
                uc = q + 232
                msec = struct.unpack_from("<B", data, uc + 2)[0]
                cva = struct.unpack_from("<3f", data, uc + 4)
                buttons = struct.unpack_from("<H", data, uc + 30)[0]
                p += 436 + 28
                mlen = struct.unpack_from("<i", data, p)[0]
                if mlen < 0:
                    raise ValueError(f"bad message length at {p}")
                p += 4 + mlen
                if frametime > 0:
                    out.append(Frame(msec, simorg, cva, onground, buttons, viewz))
            elif ftype == 2:
                pass
            elif ftype == 3:
                p += 64
            elif ftype == 4:
                p += 32
            elif ftype == 5:
                break
            elif ftype == 6:
                p += 84
            elif ftype == 7:
                p += 8
            elif ftype == 8:
                slen = struct.unpack_from("<i", data, p + 4)[0]
                if slen < 0:                                 # a negative length would loop on the same frame
                    raise ValueError(f"bad sound length at {p}")
                p += 8 + slen + 16
            elif ftype == 9:
                blen = struct.unpack_from("<i", data, p)[0]
                if blen < 0:
                    raise ValueError(f"bad buffer length at {p}")
                p += 4 + blen
            else:
                raise ValueError(f"unknown frame type {ftype} at {p - 9}")
    return mapname, out

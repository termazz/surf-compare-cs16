// script.js - a Bunnymod XT .hltas script as per-frame items, and the TAS editor's edit operations on it.
// A port of surf-tas tools/companion_edit.py (class Script, the run editor's ops; same names, same text out): the
// explicit plan lines (keys only, a numeric yaw, count <= 50) are expanded to one item per frame, so every frame can be
// edited; everything else (BXT auto-strafe bulks, property and comment lines) stays one item. Frame N of the script =
// frame N of its playback. tests/script.test.js holds the behaviour; tests/test_script_port.py checks it against the
// Python original op by op when that is at hand.
//
//   const s = new Script(text, {first})   first: frames before it (before the timer) are left alone
//   s.apply(op) -> description (throws EditError when the op does not apply); s.text(); s.editSegments(); s.copy()
// Ops (each one uses the frame numbers of the script as it is after the ones before it):
//   split {f} | join {f} | join_range {f0,f1} | delete {f} | delete_after {f} | mark {f,name} | unmark {f}
//   kind {f, type: maxaccel|maxangle|maxdecel|alternate|yawspeed|yawoffset|smooth|none, side, n|yaw|yawspeed|offset, ease, duck}
//     (yawspeed: degrees a second towards the side's key; below 0 the view turns away from it. smooth: browser only: max accel with
//     an offset and a view that turns evenly, ease = how evenly, in ms; the line type s6x is our own, not Bunnymod XT's)
//   count {f,n} | num {f,v} | move_boundary {f,n} | dbc|ducktap|autojump|hold_jump|bhop {f,on} | fix_hop {f}
//   yaw {f0,f1,d0,d1} | bend {f0,f1,d,carry,stop} | switch {f,n} | key {f0,f1,key} | duck {f0,f1,on}
//   fill {f0,f1,kind,dir,n|yaw} | explicit {f0,f1,frames:[[key,yaw,duck(,jump)],...]} | tail {f, drop|lines}
//   multi {label, ops:[...]} | set_yaws {yaws: [[frame, yaw], ...]} (browser only: the optimizer's steer the rest)
//   board {f0,f1,parts:[{side,offset,n,ride?,dodge?}|{key,yaw,n},...]} (browser only: opt_board.js) strafes, then the ride on the ramp (a still view in older links)
//   start {at: [x,y,z,yaw]|null, turn, f1} (browser only, CS:S) where the run starts, a "// start" line in the header (null: the map's own); the
//     yaws written on the frames up to f1 turn with it
//   opening {at, lines, f1, drop} (browser only, CS:S) the start there, and these lines in place of the frames up to f1 (drop: of all) (opening.js)
//   retime {f0,f1,frames} (browser only) as explicit, but any number of frames: what follows comes that much earlier or later
(function (root) {
  'use strict';

  class EditError extends Error {}
  const fail = (m) => { throw new EditError(m); };

  const KEYS = 'flrbud', ACTIONS = 'jdu12r';
  const NUM = /^-?\d+(\.\d*)?([eE]-?\d+)?$/;
  const SPLIT = '// split';
  const MARK = '// mark ';
  const SPEEDS = 'cl_forwardspeed 400;cl_backspeed 400;cl_sidespeed 400';
  const START = /^\/\/ start (-?\d[^,]*),([^,]+),([^,]+),([^,]+)$/;       // csssim.cpp load_script's
  const TYPES = { maxaccel: '0', maxangle: '1', maxdecel: '2', alternate: '0' };
  const DIRS = { l: '0', r: '1', best: '2', yaw: '3', lr: '6', rl: '7' };
  const NAMES = {}; for (const k in DIRS) NAMES[DIRS[k]] = k;
  const OFFSET_MAX = 90.0, ALT_OFF_MAX = 90.0, FIX_HOP_AFTER = 4, RATE_MAX = 36000, EASE = 60, EASE_MAX = 300;
  const AUTOFUNCS = { dbc: [7, 'c'], ducktap: [5, 'd'], autojump: [4, 'j'] };
  const LEAVE = { ducktap: '--d', autojump: '-j-' };
  const B15 = new Set(['split', 'join', 'kind', 'explicit', 'bend', 'delete', 'delete_after', 'dbc', 'ducktap', 'autojump',
    'bhop', 'fix_hop', 'mark', 'unmark', 'join_range', 'hold_jump']);

  // ---------------------------------------------------------------- Python number semantics
  const f32 = Math.fround;
  function pyFloat(v) {
    if (typeof v === 'number') return v;
    if (typeof v === 'boolean') return v ? 1 : 0;
    if (typeof v !== 'string') fail('a number is missing');
    const t = v.trim().toLowerCase().replace(/_/g, '');
    if (/^[+-]?(inf|infinity)$/.test(t)) return t[0] === '-' ? -Infinity : Infinity;
    if (/^[+-]?nan$/.test(t)) return NaN;
    if (!/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/.test(t)) fail(`could not convert string to float: '${v}'`);
    return Number(t);
  }
  function pyInt(v) {
    if (typeof v === 'number') { if (!isFinite(v)) fail('cannot convert to integer'); return Math.trunc(v); }
    if (typeof v === 'boolean') return v ? 1 : 0;
    if (typeof v !== 'string' || !/^\s*[+-]?\d+\s*$/.test(v)) fail(`invalid literal for int(): '${v}'`);
    return parseInt(v.trim(), 10);
  }
  const pyBool = (v) => !(v === undefined || v === null || v === false || v === 0 || v === '' ||
    (Array.isArray(v) && v.length === 0) || (typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0));
  const mod = (x, y) => { let m = x % y; if (m !== 0 && (m < 0) !== (y < 0)) m += y; return m === 0 ? (y < 0 ? -0 : 0) : m; };
  // exact decimal digits of a finite double |x| > 0: value = digits * 10^-k (BigInt maths: no rounding anywhere)
  const DV = new DataView(new ArrayBuffer(8));
  function exactDec(x) {
    DV.setFloat64(0, Math.abs(x));
    const hi = DV.getUint32(0), lo = DV.getUint32(4), be = (hi >>> 20) & 0x7ff;
    let m = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo), e;
    if (be) { m |= 1n << 52n; e = be - 1075; } else e = -1074;
    if (e >= 0) return { s: (m << BigInt(e)).toString(), k: 0 };
    return { s: (m * 5n ** BigInt(-e)).toString(), k: -e };
  }
  // digits string s rounded to keep `n` leading digits, an exact tie to even (C printf / Python): [digits, carried]
  // (carried: the rounding made one digit more, 99.9 -> 100: the result is n + 1 long)
  function roundDigits(s, n) {
    if (n >= s.length) return [s + '0'.repeat(n - s.length), false];
    if (n < 0) return ['', false];
    let head = s.slice(0, n);
    const rest = s.slice(n), up = rest[0] > '5' || (rest[0] === '5' && (/[1-9]/.test(rest.slice(1)) || (n > 0 && +head[n - 1] % 2 === 1)));
    if (!up) return [head, false];
    if (n === 0) return ['1', true];
    const r = (BigInt(head) + 1n).toString().padStart(n, '0');
    return [r, r.length > n];
  }
  // "%.{d}f" of x, exactly as C / Python print it
  function fmtF(x, d) {
    if (x === 0) return (Object.is(x, -0) ? '-' : '') + (d ? '0.' + '0'.repeat(d) : '0');
    const { s, k } = exactDec(x), intLen = s.length - k;          // digits before the point (may be <= 0)
    let digs;
    if (intLen + d < 0) digs = '';
    else digs = roundDigits(s, intLen + d)[0];
    digs = digs.padStart(d + 1, '0');
    const out = digs.slice(0, digs.length - d) + (d ? '.' + digs.slice(digs.length - d) : '');
    return (x < 0 && /[1-9]/.test(out) ? '-' : x < 0 ? '-' : '') + out;
  }
  // Python's round(x, n) (n >= 0): the double nearest the decimal rounded to n places, an exact tie to even
  function pyRound(x, n) {
    if (!isFinite(x) || x === 0) return x;
    const r = Number(fmtF(x, n));
    return r === 0 ? (x < 0 ? -0 : 0) : r;
  }
  // C / Python "%.{p}g"
  function fmtG(v, p = 6) {
    if (Number.isNaN(v)) return 'nan';
    if (!isFinite(v)) return v < 0 ? '-inf' : 'inf';
    if (v === 0) return Object.is(v, -0) ? '-0' : '0';
    const { s, k } = exactDec(v);
    let [d, carry] = roundDigits(s, p);
    let x = s.length - k - 1 + (carry ? 1 : 0);
    if (carry) d = d.slice(0, p);
    const sign = v < 0 ? '-' : '';
    if (x < -4 || x >= p) {
      let m = d[0] + (p > 1 ? '.' + d.slice(1) : '');
      if (m.includes('.')) m = m.replace(/0+$/, '').replace(/\.$/, '');
      return sign + m + 'e' + (x < 0 ? '-' : '+') + String(Math.abs(x)).padStart(2, '0');
    }
    let out = x >= 0 ? d.slice(0, x + 1) + '.' + d.slice(x + 1) : '0.' + '0'.repeat(-x - 1) + d;
    if (out.includes('.')) out = out.replace(/0+$/, '').replace(/\.$/, '');
    return sign + out;
  }
  const sg = (v) => (v >= 0 && !Object.is(v, -0) ? '+' : '') + fmtG(v);       // "%+g"
  const sd = (n) => (n >= 0 ? '+' : '') + n;                                   // "%+d"
  // CPython 3.12+ sum() of floats (Neumaier's compensated sum)
  function pySum(a) {
    if (!a.length) return 0;
    let f = a[0], c = 0;
    for (let i = 1; i < a.length; i++) {
      const x = a[i], t = f + x;
      c += Math.abs(f) >= Math.abs(x) ? (f - t) + x : (x - t) + f;
      f = t;
    }
    return c && isFinite(c) ? f + c : f;
  }
  const splitlines = (t) => { if (t === '') return []; const a = t.split(/\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/); if (a[a.length - 1] === '') a.pop(); return a; };
  const strip = (s) => s.trim();
  const sstrip = (s, ch) => { let a = 0, b = s.length; while (a < b && ch.includes(s[a])) a++; while (b > a && ch.includes(s[b - 1])) b--; return s.slice(a, b); };

  // ---------------------------------------------------------------- field helpers (companion_edit.py's)
  function plainF0(f0) {
    if (f0.length !== 10) return sstrip(f0, '-') === '';
    return f0.slice(0, 3) === '---' && ['---', '--d', '--D', '-j-'].includes(f0.slice(3, 6)) && f0[6] === '-' &&
      '-cC'.includes(f0[7]) && f0.slice(8) === '--';
  }
  const hasDbc = (f0) => ['c', 'C'].includes(f0.slice(7, 8));
  const hasDucktap = (f0) => '-lL'.includes(f0.slice(3, 4)) && f0.slice(4, 5) === '-' && ['d', 'D'].includes(f0.slice(5, 6));
  const hasAutojump = (f0) => '-lL'.includes(f0.slice(3, 4)) && f0.slice(4, 6) === 'j-';
  const hasBhop = (f0) => f0.slice(3, 4) !== '' && 'lL'.includes(f0.slice(3, 4)) && f0.slice(4, 6) === 'j-';

  function fmtYaw(y) {
    const v = f32(y);
    let s;
    for (let p = 6; p < 10; p++) { s = fmtG(v, p); if (f32(Number(s)) === v) break; }
    if (s.includes('e') || s.includes('E')) s = fmtF(v, 12).replace(/0+$/, '').replace(/\.$/, '');
    return s;
  }
  function yawOffset(yaw) {
    const p = (yaw || '').split(/\s+/).filter(Boolean);
    if (p.length !== 4 || p[0] !== '-') return null;
    let s, t, a;
    try { [s, t, a] = p.slice(1).map(pyFloat); } catch (e) { return null; }
    if (a !== 0 || !(isFinite(s) && isFinite(t)) || t < s) return null;
    return s;
  }
  const fmtOffset = (o) => { const v = fmtYaw(o); return `- ${v} ${v} 0`; };
  function easeField(yaw) {                      // a smooth strafe's "- offset ease" -> [offset, ease], or null
    const p = (yaw || '').split(/\s+/).filter(Boolean);
    if (p.length !== 3 || p[0] !== '-') return null;
    const v = p.slice(1).map(Number);
    return v.every(isFinite) && v[1] >= 0 && v[1] <= EASE_MAX ? v : null;
  }
  const fmtEase = (o, ms) => `- ${fmtYaw(o)} ${fmtYaw(ms)}`;
  function altField(yaw) {
    const p = (yaw || '').split(/\s+/).filter(Boolean);
    if (!p.length || !/^\d+$/.test(p[0])) return null;
    const n = parseInt(p[0], 10);
    if (p.length === 1) return [n, 0.0];
    const o = yawOffset(['-'].concat(p.slice(1)).join(' '));
    if (o === null || p.length !== 4 || pyFloat(p[2]) !== o) return null;
    return [n, o];
  }
  const fmtAlt = (n, off = 0) => { if (!off) return String(Math.trunc(n)); const v = fmtYaw(off); return `${Math.trunc(n)} ${v} ${v} 0`; };
  function bulkType(f0, yaw) {
    if (plainF0(f0)) return ['none', ''];
    if (f0.length >= 3 && f0[0] === 's' && f0[1] === '4' && '01'.includes(f0[2])) return ['yawspeed', NAMES[f0[2]]];
    if (f0.length >= 3 && f0[0] === 's' && f0[1] === '5' && '01'.includes(f0[2]) && yawOffset(yaw) !== null) return ['yawoffset', NAMES[f0[2]]];
    if (f0.length >= 3 && f0[0] === 's' && f0[1] === '6' && '01'.includes(f0[2]) && easeField(yaw) !== null) return ['smooth', NAMES[f0[2]]];
    if (f0.length >= 3 && f0[0] === 's' && f0[1] === '5' && '67'.includes(f0[2]) && altField(yaw) !== null) return ['alternate', NAMES[f0[2]]];
    if (f0.length >= 3 && f0[0] === 's' && '012'.includes(f0[1]) && '0123467'.includes(f0[2])) {
      if (f0[1] === '0' && '67'.includes(f0[2])) return ['alternate', NAMES[f0[2]]];
      return [{ 0: 'maxaccel', 1: 'maxangle', 2: 'maxdecel' }[f0[1]], NAMES[f0[2]]];
    }
    return ['other', ''];
  }
  const isFrame = (it) => 'fields' in it;
  const raw = (it) => (it.raw === undefined ? '' : it.raw);
  const cmdOf = (it) => it.fields.slice(7).join('|');
  const hasCmd = (it) => it.fields.length > 7;
  const frameItem = (fields, n, explicit) => ({ fields, n, explicit });

  class Script {
    constructor(text, opts = {}) {
      if (text === undefined) return;                       // (copy)
      this.base = opts.base || 0;
      this.first = opts.first || 0;
      const lines = splitlines(text);
      const i0 = lines.findIndex((l) => strip(l) === 'frames');
      if (i0 < 0) fail('no "frames" line: not a .hltas script');
      this.head = lines.slice(0, i0 + 1);
      this.items = [];
      for (const l of lines.slice(i0 + 1)) {
        const t = strip(l);
        if (!t || t.startsWith('//') || !t.includes('|')) this.items.push({ raw: l }); else this.items.push(...Script.lineItems(t));
      }
      this.renumber();
    }
    static lineItems(t) {                                  // a frame line's items
      const f = t.split('|');
      if (f.length < 7) fail(`a frame line with ${f.length} fields: ${t.slice(0, 60)}`);
      const n = ['-', '0', ''].includes(strip(f[6])) ? 1 : pyInt(f[6]);
      if (!(1 <= n && n <= 200000)) fail(`a line plays 1..200000 frames, not ${strip(f[6])}`);
      if (!(plainF0(f[0]) && NUM.test(strip(f[4])) && n <= 50)) return [frameItem(f, n, false)];
      return Array.from({ length: n }, (_, k) => frameItem(f.slice(0, 6).concat(['1'], k === 0 ? f.slice(7) : []), 1, true));
    }

    copy() {
      const c = new Script();
      c.base = this.base; c.first = this.first; c.head = this.head.slice();
      c.items = this.items.map((it) => (isFrame(it) ? { ...it, fields: it.fields.slice() } : { ...it }));
      c.renumber();
      return c;
    }

    renumber() {
      let fr = this.base || 0;
      this.frames = new Map();
      this.bulks = new Map();
      for (const it of this.items) {
        if (!isFrame(it)) continue;
        it.f = fr;
        (it.explicit ? this.frames : this.bulks).set(fr, it);
        fr += it.n;
      }
      this.total = fr;
    }

    // (browser only) where the script starts its run, [x, y, z, yaw], or null: at the map's own start
    startAt() {
      const m = this.head.map((l) => START.exec(strip(l))).find(Boolean);
      return m ? m.slice(1).map(Number) : null;
    }
    setStart(at) {
      if (at && !(Array.isArray(at) && at.length === 4 && at.every((v) => typeof v === 'number' && Math.abs(v) < 1e6))) fail('a start is x, y, z and yaw');
      this.head = this.head.filter((l) => !START.test(strip(l)));
      if (at) this.head.splice(-1, 0, `// start ${at.map((v) => String(+v.toFixed(3))).join(',')}`);
    }

    // B17: the items from the line starting on frame f0 (with the property / comment lines just before it: hlsim's
    // SNAP keeps the state at the top of the first line reached on f0) up to the line holding frame f1 (null = the end)
    tailItems(f0, f1 = null) {
      let i0 = null;
      for (let i = 0; i < this.items.length; i++) {
        const it = this.items[i];
        if (!isFrame(it)) continue;
        if (it.f === f0) { i0 = i; break; }
        if (it.f < f0 && f0 < it.f + it.n) fail(`frame ${f0} is inside the line ${it.f}–${it.f + it.n - 1}`);
      }
      if (i0 === null) fail(`no line starts on frame ${f0} (the script has frames 0–${this.total - 1})`);
      while (i0 > 0 && !isFrame(this.items[i0 - 1])) i0--;
      let i1 = this.items.length;
      if (f1 !== null) {
        const k = this.items.findIndex((it) => isFrame(it) && it.f + it.n - 1 >= f1);
        if (k >= 0) i1 = k + 1;
      }
      return this.items.slice(i0, i1);
    }
    tailText(f0, f1 = null) {
      const out = this.head.slice();
      for (const it of this.tailItems(f0, f1)) out.push(isFrame(it) ? this.lineOf(it) : it.raw);
      return out.join('\n') + '\n';
    }

    lineOf(it) { const f = it.fields.slice(); f[6] = String(it.n); return f.join('|'); }
    text() {
      const out = this.head.slice();
      for (const it of this.items) out.push(isFrame(it) ? this.lineOf(it) : it.raw);
      return out.join('\n') + '\n';
    }

    // (browser only) for the game: Bunnymod XT refuses a constant yaw speed below 0 and has no smooth accel, so those segments become
    // frames with the keys and the view the sim played, at(frame) -> {buttons, yaw}. The other lines stay as they are
    gameText(at) {
      const out = this.head.slice();
      for (const it of this.items) {
        const type = isFrame(it) ? bulkType(it.fields[0], it.fields[4])[0] : '';
        if (type !== 'smooth' && !(type === 'yawspeed' && pyFloat(it.fields[4]) < 0)) { out.push(isFrame(it) ? this.lineOf(it) : it.raw); continue; }
        const e = type === 'smooth' && easeField(it.fields[4]);
        if (e && !e[1]) { const f = it.fields.slice(); f[0] = 's5' + f[0].slice(2); f[4] = fmtOffset(e[0]); out.push(this.lineOf({ fields: f, n: it.n })); continue; }   // (0 ms is max accel + offset)
        for (let k = 0; k < it.n; k++) {
          const r = at(it.f + k), one = { fields: it.fields.slice(), n: 1 };
          if (!r) fail(`frame ${it.f + k} hasn't been played`);
          Script.setMove(one, [['f', 8], ['b', 16], ['l', 512], ['r', 1024]].filter(([, bit]) => r.buttons & bit).map(([c]) => c).join(''));
          one.fields[0] = '---' + one.fields[0].slice(3); one.fields[4] = fmtYaw(r.yaw);
          if (k) one.fields.length = Math.min(one.fields.length, 7);   // (the line's command runs once)
          out.push(this.lineOf(one));
        }
      }
      return out.join('\n') + '\n';
    }

    // (browser only) a game script with one more frame, which puts the movement speeds back that Bunnymod XT sets while it plays: the game
    // saves them when it closes, and the player would move wrong the next time. 400 is the game's own value
    static putBack(text) {
      const last = text.trimEnd().split('\n').filter((l) => l.split('|').length >= 7).pop(), f = last && last.split('|');
      return !f || strip(f.slice(7).join('|')) === SPEEDS ? text : `${text.trimEnd()}\n----------|------|------|${f[3]}|-|-|1|${SPEEDS}\n`;
    }

    // ---------------------------------------------------------------- per-frame accessors
    static key(it) { const k = it.fields[1]; return k.includes('l') ? 'l' : k.includes('r') ? 'r' : ''; }
    static setKey(it, key) {
      const k = new Set([...it.fields[1]].filter((c) => !'lr-'.includes(c)));
      if (key) k.add(key);
      it.fields[1] = [...KEYS].map((c) => (k.has(c) ? c : '-')).join('');
    }
    static move(it) { const k = it.fields[1]; return [...'fb'].filter((c) => k.includes(c)).join('') + [...'lr'].filter((c) => k.includes(c)).join(''); }
    static setMove(it, key) {
      if ([...key].some((c) => !'flrb'.includes(c)) || (key.includes('l') && key.includes('r')) || (key.includes('f') && key.includes('b')))
        fail(`movement keys '${key}': f l r b, not l with r or f with b`);
      const k = new Set([...it.fields[1]].filter((c) => !'flrb-'.includes(c)).concat([...key]));
      it.fields[1] = [...KEYS].map((c) => (k.has(c) ? c : '-')).join('');
    }
    static duck(it) { return it.fields[2].includes('d'); }
    static setAction(it, ch, on) {
      const a = new Set([...it.fields[2]].filter((c) => c !== ch && c !== '-'));
      if (on) a.add(ch);
      it.fields[2] = [...ACTIONS].map((c) => (a.has(c) ? c : '-')).join('');
    }
    static setDuck(it, on) { Script.setAction(it, 'd', on); }
    static jump(it) { return it.fields[2].includes('j'); }
    static setJump(it, on) { Script.setAction(it, 'j', on); }
    static held(s) { return !!s.jump && (s.kind === 'bulk' || s.n > 1); }
    static yaw(it) { return pyFloat(it.fields[4]); }
    static setYaw(it, y) { it.fields[4] = fmtYaw(y); }
    // (browser only) the lines of a "board" edit: strafes {side, offset, n} (side '': no keys; ride: the one on the ramp) and still views {key, yaw, n} (older links), with the rest (jump, duck, ..)
    // as in `fields`, a frame line's; jumps aren't carried onto the ramp, duck before collision only with dodge (CS:S). ducks (Script.ducks), from its frame `at` on: the player ducks where
    // that says, and as at its end after it; a part that a change falls into becomes two lines
    static boardLines(fields, parts, ducks, at = 0) {
      if (ducks) parts = Script.cutAtDucks(parts, ducks, at);
      return parts.map((p) => {
        const it = { fields: fields.slice(0, 7) };
        Script.setMove(it, p.key || '');
        const rest = [...it.fields[0].padEnd(10, '-')].slice(3).join('');
        if (p.key) { it.fields[0] = '----------'; Script.setJump(it, false); it.fields[4] = fmtYaw(mod(p.yaw, 360)); }
        else if (p.side) { it.fields[0] = 's5' + DIRS[p.side] + (p.ride ? p.dodge ? '----c--' : '-------' : rest); it.fields[4] = fmtOffset(p.offset); if (p.ride) Script.setJump(it, false); }
        else { it.fields[0] = '---' + rest; it.fields[4] = '-'; }
        if (p.duck !== undefined) Script.setDuck(it, p.duck);
        it.fields[6] = String(p.n);
        return it.fields.join('|');
      });
    }
    // where frame lines duck, over frames f0..f1: [[ducked, frames], ..]
    static ducks(items, f0, f1) {
      const out = [];
      for (const it of items) {
        const n = isFrame(it) ? Math.min(it.f + it.n - 1, f1) - Math.max(it.f, f0) + 1 : 0, d = n > 0 && Script.duck(it);
        if (n <= 0) continue;
        if (out.length && out[out.length - 1][0] === d) out[out.length - 1][1] += n; else out.push([d, n]);
      }
      return out;
    }
    static cutAtDucks(parts, ducks, at) {
      const out = [];
      let i = 0, left = ducks[0][1] - at;                       // frames until the next change
      for (const p of parts) {
        for (let n = p.n; n > 0;) {
          while (left <= 0 && i < ducks.length - 1) left += ducks[++i][1];
          const k = i < ducks.length - 1 ? Math.min(n, left) : n;
          out.push({ ...p, n: k, duck: ducks[i][0] }); n -= k; left -= k;
        }
      }
      return out;
    }

    trend(f, direction) {
      const k = Script.key(this.frames.get(f)), ys = [];
      let g = f;
      while (this.frames.has(g) && Script.key(this.frames.get(g)) === k && ys.length < 4) { ys.push(Script.yaw(this.frames.get(g))); g += direction; }
      if (ys.length < 2) return 0.0;
      const d = [];
      for (let i = 0; i < ys.length - 1; i++) d.push(mod(ys[i + 1] - ys[i] + 180, 360) - 180);
      return pySum(d) / d.length * direction;
    }

    // ---------------------------------------------------------------- operations
    replace(f0, f1, nw) {
      const out = [], cmds = [];
      let done = false;
      for (const it of this.items) {
        if (!isFrame(it)) { out.push(it); continue; }
        const a = it.f, b = it.f + it.n - 1;
        if (b < f0 || a > f1) { out.push(it); continue; }
        let cmd = cmdOf(it);
        if (a < f0) { out.push(frameItem(it.fields.slice(), f0 - a, it.explicit)); cmd = ''; }
        if (cmd) cmds.push([a, cmd]);
        if (!done) { out.push(...nw); done = true; }
        if (b > f1) out.push(frameItem(it.fields.slice(0, 7), b - f1, it.explicit));
      }
      if (cmds.length && nw.length) {
        if (nw.length === 1 && nw[0].n > 1) {
          const at = [...new Set(cmds.map((c) => c[0]).concat([f0]))].sort((x, y) => x - y);
          const parts = at.map((a, i) => frameItem(nw[0].fields.slice(0, 7), (i + 1 < at.length ? at[i + 1] : f1 + 1) - a, nw[0].explicit));
          parts.forEach((part, i) => {
            const c = cmds.filter((x) => x[0] === at[i]).map((x) => x[1]);
            if (c.length) part.fields = part.fields.concat([c.join(';')]);
          });
          const i = out.indexOf(nw[0]);
          out.splice(i, 1, ...parts);
        } else {
          for (const [a, cmd] of cmds) { const it = nw[a - f0]; it.fields = it.fields.slice(0, 7).concat([cmd]); }
        }
      }
      this.items = out;
      this.renumber();
    }

    span(op) {
      const f0 = pyInt(op.f0), f1 = pyInt(op.f1);
      if (f0 > f1 || f0 >= this.total) fail(`frames ${f0}–${f1}: the script has frames 0–${this.total - 1}`);
      if (f0 < this.first) fail(`frames before ${this.first} (before the timer) are left alone`);
      return [f0, Math.min(f1, this.total - 1)];
    }

    apply(op) {
      const o = op.op, FIRST = this.first;
      if (o === 'yaw') {
        const [f0, f1] = this.span(op);
        const d0 = pyFloat(op.d0), d1 = pyFloat(op.d1);
        if (!(Math.abs(d0) <= 360 && Math.abs(d1) <= 360)) fail('yaw change must be within +-360 degrees');
        let n = 0;
        for (let f = f0; f <= f1; f++) {
          if (!this.frames.has(f)) continue;
          const t = f1 > f0 ? (f - f0) / (f1 - f0) : 1.0, it = this.frames.get(f), dy = d0 + (d1 - d0) * t;
          if (dy) Script.setYaw(it, Script.yaw(it) + dy);
          n++;
        }
        return `yaw ${sg(d0)}` + (d1 !== d0 ? `→${sg(d1)}` : '') + `° on ${n} frames ${f0}–${f1}`;
      }
      if (o === 'start') {
        const at = op.at || null, d = op.turn ? pyFloat(op.turn) : 0;
        if (!(Math.abs(d) <= 360)) fail('a start turns by at most 360 degrees');
        this.setStart(at);
        for (const it of this.items) {
          if (!d || !isFrame(it) || it.f < FIRST || it.f > op.f1) continue;
          if ((plainF0(it.fields[0]) || it.fields[0][2] === DIRS.yaw) && NUM.test(strip(it.fields[4]))) Script.setYaw(it, mod(Script.yaw(it) + d, 360));
        }
        return at ? 'the start moved' : "back at the map's start";
      }
      if (o === 'opening') {
        const f1 = op.drop ? this.total - 1 : Math.min(pyInt(op.f1), this.total - 1);
        if (f1 < FIRST) fail('the script ends before the run can start');
        if (!Array.isArray(op.lines) || !op.lines.length || op.lines.length > 100 || op.lines.some((l) => typeof l !== 'string')) fail('the lines of the start are missing');
        const nw = [].concat(...op.lines.map((l) => Script.lineItems(strip(l))));
        this.setStart(op.at);
        const past = op.drop ? this.items.findIndex((it) => isFrame(it) && it.f + it.n > FIRST) : -1;
        if (op.drop) this.items = this.items.filter((it, i) => isFrame(it) || (i < past && !strip(it.raw).startsWith('//')));
        for (const it of this.items) if (isFrame(it) && it.f + it.n > FIRST && it.f <= f1) it.fields = it.fields.slice(0, 7);
        this.replace(FIRST, f1, nw);
        return op.label ? String(op.label) : 'the saved start';
      }
      if (o === 'switch') {
        const b = pyInt(op.f), n = pyInt(op.n);
        if (!(0 < Math.abs(n) && Math.abs(n) <= 300)) fail('a switch moves by 1..300 frames');
        if (!this.frames.has(b - 1) || !this.frames.has(b)) fail(`frame ${b} is not a switch between explicit frames`);
        const side = (it) => Script.key(it) + '|' + Script.duck(it);
        if (side(this.frames.get(b - 1)) === side(this.frames.get(b))) fail(`no key or duck switch at frame ${b}`);
        let src, s, rng;
        if (n > 0) { src = b - 1; s = this.trend(b - 1, -1); rng = range(b, b + n); } else { src = b; s = this.trend(b, +1); rng = range(b + n, b); }
        if (rng[0] < FIRST) fail(`frames before ${FIRST} (before the timer) are left alone`);
        const other = side(this.frames.get(n > 0 ? b : b - 1));
        for (const f of rng) if (!this.frames.has(f) || side(this.frames.get(f)) !== other) fail(`the switch can move ${Math.abs(n)} frames only within the neighbouring segment`);
        const it0 = this.frames.get(src), k = Script.key(it0), dk = Script.duck(it0), y0 = Script.yaw(it0);
        for (const f of rng) { const it = this.frames.get(f); Script.setKey(it, k); Script.setDuck(it, dk); Script.setYaw(it, y0 + s * (f - src)); }
        return `switch at ${b} moved ${sd(n)} frame${Math.abs(n) > 1 ? 's' : ''}`;
      }
      if (o === 'key' || o === 'duck') {
        const [f0, f1] = this.span(op);
        if (o === 'key' && !['l', 'r', ''].includes(op.key)) fail('key must be l, r or none');
        let m = 0;
        for (let f = f0; f <= f1; f++) {
          if (!this.frames.has(f)) continue;
          if (o === 'key') Script.setKey(this.frames.get(f), op.key); else Script.setDuck(this.frames.get(f), pyBool(req(op, 'on')));
          m++;
        }
        const what = o === 'key' ? `key ${op.key || 'none'}` : (pyBool(op.on) ? 'duck on' : 'duck off');
        return `${what} on ${m} frames ${f0}–${f1}`;
      }
      if (o === 'fill') {
        const [f0, f1] = this.span(op);
        if (f0 < FIRST + 1) fail(`fill needs frames from ${FIRST + 1} on`);
        const side = op.dir === undefined ? 'l' : op.dir, kind = op.kind === undefined ? 'maxaccel' : op.kind;
        if (!['l', 'r'].includes(side)) fail('dir must be l or r');
        let flags, yaw, what;
        if (kind === 'maxaccel') { flags = 's0' + (side === 'l' ? '0' : '1'); yaw = '-'; what = `max accel ${side.toUpperCase()}`; }
        else if (kind === 'alternate') {
          const n = pyInt(op.n === undefined ? 20 : op.n);
          if (!(1 <= n && n <= 500)) fail('alternate every 1..500 frames');
          flags = 's0' + (side === 'l' ? '6' : '7'); yaw = String(n); what = `alternate ${side.toUpperCase()} first, every ${n}`;
        } else if (kind === 'yaw') {
          const y = pyFloat(op.yaw);
          if (!(-720 <= y && y <= 720)) fail('yaw out of range');
          flags = 's03'; yaw = fmtYaw(y); what = `max accel towards yaw ${fmtG(y)}`;
        } else fail('kind must be maxaccel, alternate or yaw');
        if (kind === 'alternate') {
          const c = this.items.find((it) => isFrame(it) && f0 < it.f && it.f <= f1 && hasCmd(it));
          if (c) fail(`frame ${c.f} carries a command (${cmdOf(c)}): end the range before it`);
        }
        this.replace(f0, f1, [frameItem([flags + '-------', '------', '------', this.ftAt(f0), yaw, '-', '1'], f1 - f0 + 1, false)]);
        return `frames ${f0}–${f1} -> autostrafe (${what})`;
      }
      if (B15.has(o)) return this.applyB15(op);
      if (o === 'tail') return this.tail(op);
      if (o === 'retime') {                         // (browser only) the native optimizer: the part up to its gate, some ticks shorter or longer
        const [f0, f1] = this.span(op), fr = op.frames, n = f1 - f0 + 1;
        if (!Array.isArray(fr) || !fr.length || fr.length > 50000) fail('retime: 1..50000 frames');
        const c = this.items.find((it) => isFrame(it) && f0 <= it.f && it.f <= f1 && hasCmd(it));
        if (c) fail(`frame ${c.f} carries a command (${cmdOf(c)}): it can't move`);
        const same = Math.min(n, fr.length);
        if (fr.length > n) {                        // the last frame many times, to be written over
          const it = frameItem(['----------', '------', '------', this.ftAt(f1), '0', '-', '1'], 1, true);
          this.replace(f1, f1, Array.from({ length: fr.length - n + 1 }, () => ({ ...it, fields: it.fields.slice() })));
        } else if (fr.length < n) this.replace(f0 + same, f1, []);
        this.applyB15({ op: 'explicit', f0, f1: f0 + fr.length - 1, frames: fr });
        const d = fr.length - n;
        return `frames ${f0}–${f1} -> ${fr.length} keys-only frames` + (d ? `, what follows ${Math.abs(d)} ${d < 0 ? 'earlier' : 'later'}` : '');
      }
      if (o === 'board') {                          // (browser only) opt_board.js: strafes onto a ramp, then one that rides it; may make the run longer
        const [f0, f1] = this.span(op), ps = op.parts;
        if (!Array.isArray(ps) || !ps.length || ps.length > 20) fail('board: 1..20 parts');
        const parts = ps.map((p) => {
          if (!p || typeof p !== 'object') fail('board: parts are objects');
          const n = pyInt(p.n);
          if (!(1 <= n && n <= 20000)) fail('board: a part has 1..20000 frames');
          if (p.key !== undefined) {
            if (!['l', 'r'].includes(p.key) || !isFinite(pyFloat(p.yaw))) fail('board: a still view needs the key l or r and a yaw');
            return { key: p.key, yaw: pyFloat(p.yaw), n };
          }
          if (!['l', 'r', ''].includes(p.side)) fail("board: a strafe's side is l, r or none");
          const offset = p.side ? pyFloat(p.offset) : 0;
          if (!(Math.abs(offset) <= OFFSET_MAX)) fail(`board: an offset is at most ${OFFSET_MAX}`);
          return { side: p.side, offset, n, ride: !!p.ride, dodge: !!p.dodge };
        });
        const c = this.items.find((it) => isFrame(it) && f0 <= it.f && it.f <= f1 && hasCmd(it));
        if (c) fail(`frame ${c.f} carries a command (${cmdOf(c)}): split the segment there first`);
        const at = this.items.find((it) => isFrame(it) && it.f <= f0 && f0 < it.f + it.n);
        this.replace(f0, f1, new Script('frames\n' + Script.boardLines(at.fields, parts, Script.ducks(this.items, f0, f1)).join('\n') + '\n').items);
        return `frames ${f0}–${f1}: a board in ${parts.filter((p) => p.key === undefined && !p.ride).length} strafes, then along the ramp`;
      }
      if (o === 'set_yaws') {                       // (browser only) the optimizer's "steer the rest": [[frame, yaw], ...]
        const ys = op.yaws;
        if (!Array.isArray(ys) || !ys.length || ys.length > 50000) fail('set_yaws: 1..50000 [frame, yaw] pairs');
        for (const p of ys) {
          if (!Array.isArray(p) || p.length !== 2) fail('set_yaws: [frame, yaw] pairs');
          const f = pyInt(p[0]), it = this.frames.get(f);
          if (!it) fail(`frame ${f} is not a keys-only frame`);
          Script.setYaw(it, mod(pyFloat(p[1]), 360.0));
        }
        return `${ys.length} yaws after ${pyInt(ys[0][0]) - 1} turned with the new travel`;
      }
      if (o === 'num') return this.setNum(pyInt(op.f), pyFloat(op.v));
      if (o === 'move_boundary') return this.moveBoundary(pyInt(op.f), pyInt(op.n));
      if (o === 'multi') {
        const ops = op.ops;
        if (!Array.isArray(ops) || !(1 <= ops.length && ops.length <= 200) || ops.some((x) => !x || typeof x !== 'object' || Array.isArray(x) || x.op === 'multi'))
          fail('multi: 1..200 ops, none of them a multi');
        const descs = ops.map((x) => this.apply(x));
        return String(op.label || `${ops.length} changes`) + (descs.length ? ` (${descs.slice(0, 3).join('; ')}${descs.length > 3 ? ' ...' : ''})` : '');
      }
      if (o === 'count' && !this.bulks.has(pyInt(op.f)) && this.frames.has(pyInt(op.f))) return this.countKeys(pyInt(op.f), pyInt(op.n));
      if (o === 'count') {
        const f = pyInt(op.f), n = pyInt(op.n);
        if (!this.bulks.has(f)) fail(`no bulk starts at frame ${f}`);
        if (!(1 <= n && n <= 20000)) fail('a bulk has 1..20000 frames');
        if (f < FIRST) fail(`frames before ${FIRST} (before the timer) are left alone`);
        const old = this.bulks.get(f).n;
        this.bulks.get(f).n = n;
        this.renumber();
        return `bulk at ${f}: ${old} → ${n} frames`;
      }
      fail('unknown op ' + o);
    }

    // ---------------------------------------------------------------- the run editor's segments
    editSegments(lo = 0, hi) {
      const segs = [];
      let cut = false, marks = [];
      for (const it of this.items.slice(lo, hi)) {
        if (!isFrame(it)) {
          cut = cut || strip(it.raw) === SPLIT;
          if (strip(it.raw).startsWith(strip(MARK) + ' ')) marks.push(strip(strip(it.raw).slice(MARK.length)));
          continue;
        }
        const f = it.f;
        if (it.explicit) {
          const k = Script.key(it), d = Script.duck(it), y = Script.yaw(it), jp = Script.jump(it);
          const c = hasDbc(it.fields[0]), t = hasDucktap(it.fields[0]), aj = hasAutojump(it.fields[0]);
          const s = segs.length ? segs[segs.length - 1] : null;
          if (!cut && s && s.kind === 'keys' && s.f1 === f - 1 && s.key === k && s.duck === d && s.dbc === c && s.ducktap === t &&
              s.autojump === aj && s.jump === jp) {
            s.f1 = f; s.y1 = y;
          } else {
            segs.push({ kind: 'keys', type: 'keys', f0: f, f1: f, key: k, duck: d, dbc: c, ducktap: t, autojump: aj, bhop: false,
              jump: jp, y0: y, y1: y });
          }
        } else {
          const fl = it.fields, [t, side] = bulkType(fl[0], fl[4]);
          const s = { kind: 'bulk', type: t, side, f0: f, f1: f + it.n - 1, key: Script.key(it), duck: Script.duck(it),
            dbc: hasDbc(fl[0]), ducktap: hasDucktap(fl[0]), autojump: hasAutojump(fl[0]) && !hasBhop(fl[0]), bhop: hasBhop(fl[0]),
            jump: Script.jump(it), yaw: fl[4], text: fl.slice(0, 6).join('|'), cmd: fl.slice(7).join('|') };
          if (t === 'yawoffset') s.offset = yawOffset(fl[4]);
          else if (t === 'smooth') [s.offset, s.ease] = easeField(fl[4]);
          else if (t === 'alternate') { const a = altField(fl[4]) || [20, 0.0]; s.alt_n = a[0]; s.alt_off = a[1]; }
          segs.push(s);
        }
        if (marks.length) { const s = segs[segs.length - 1]; s.marks = (s.marks || []).concat(marks); marks = []; }
        cut = false;
      }
      segs.forEach((s, i) => { s.id = i; s.n = s.f1 - s.f0 + 1; s.locked = s.f0 < this.first; if (!s.marks) s.marks = []; });
      return segs;
    }

    kattrs(it) { const f0 = it.fields[0]; return [Script.key(it), Script.duck(it), hasDbc(f0), hasDucktap(f0), hasAutojump(f0), Script.jump(it)].join('|'); }
    merges(p, q, between) {
      return p.explicit && q.explicit && q.f === p.f + p.n && !between.some((it) => !isFrame(it) && strip(it.raw) === SPLIT) &&
        this.kattrs(p) === this.kattrs(q);
    }
    segLocal(f) {
      const items = this.items, n = items.length;
      const i = items.findIndex((it) => isFrame(it) && it.f <= f && f < it.f + it.n);
      if (i < 0) return null;
      const before = (k) => { k--; while (k >= 0 && !isFrame(items[k])) k--; return k; };
      let a = i, b = i;
      for (;;) { const p = before(a); if (p < 0 || !this.merges(items[p], items[a], items.slice(p + 1, a))) break; a = p; }
      for (;;) {
        let q = b + 1;
        while (q < n && !isFrame(items[q])) q++;
        if (q >= n || !this.merges(items[b], items[q], items.slice(b + 1, q))) break;
        b = q;
      }
      const segs = this.editSegments(before(a) + 1, b + 1);
      if (segs.length !== 1) throw new Error('segLocal: ' + segs.length + ' segments');
      segs[0].id = null;
      return segs[0];
    }
    boundary(f) {
      const b = this.segLocal(f);
      const a = b !== null && b.f0 === f ? this.segLocal(f - 1) : null;
      if (a === null) fail(`no segment boundary at frame ${f}`);
      return [a, b];
    }
    segAt(f) {
      const s = this.segLocal(f);
      if (s === null) fail(`frame ${f}: the script has frames 0–${this.total - 1}`);
      if (s.f0 < this.first) fail(`frames before ${this.first} (before the timer) are left alone`);
      return s;
    }
    ftAt(f) { const it = this.items.find((x) => isFrame(x) && x.f <= f && f < x.f + x.n); return it ? it.fields[3] : '0.007605'; }

    isolateCmds(f0, f1) {
      const out = [];
      for (const it of this.items) {
        if (isFrame(it) && !it.explicit && it.n > 1 && hasCmd(it) && f0 <= it.f && it.f <= f1) {
          out.push(frameItem(it.fields.slice(), 1, false));
          out.push(frameItem(it.fields.slice(0, 7), it.n - 1, false));
        } else out.push(it);
      }
      this.items = out;
      this.renumber();
    }
    unsplit(fa, fb) {
      const ia = this.items.findIndex((it) => isFrame(it) && it.f <= fa && fa < it.f + it.n);
      const ib = this.items.findIndex((it) => isFrame(it) && it.f === fb);
      const keep = this.items.slice(ia + 1, ib).filter((it) => strip(raw(it)) !== SPLIT);
      this.items.splice(ia + 1, ib - ia - 1, ...keep);
      this.renumber();
    }
    tail(op) {
      const f = pyInt(op.f), FIRST = this.first;
      if (!(FIRST < f && f < this.total)) fail(`tail: frame ${f} is not inside the script after the timer's start (${FIRST}–${this.total - 1})`);
      if ('drop' in op) {
        const k = pyInt(op.drop);
        if (!(0 < k && k <= 2000) || f + k > this.total) fail(`tail: drop 1..2000 frames inside the script (frames ${f}–${f + k - 1} asked)`);
        const gone = this.drop(f, f + k - 1);
        return `re-sync: frames ${f}–${f + k - 1} dropped` + (gone.length ? ` (${gone.length} commands with them)` : '');
      }
      const lines = op.lines;
      if (!Array.isArray(lines) || !(1 <= lines.length && lines.length <= 50000) || !lines.every((x) => typeof x === 'string'))
        fail('tail: lines = 1..50000 script lines');
      const nw = new Script('frames\n' + lines.join('\n') + '\n');
      if (!nw.items.some(isFrame)) fail('tail: the lines hold no frames');
      const out = [];
      for (const it of this.items) {
        if (!isFrame(it)) { out.push(it); continue; }
        const a = it.f;
        if (a >= f) break;
        if (a + it.n - 1 < f) out.push(it);
        else { out.push(frameItem(it.fields.slice(), f - a, it.explicit)); break; }
      }
      while (out.length && !isFrame(out[out.length - 1])) out.pop();
      this.items = out.concat(nw.items);
      this.renumber();
      return `re-sync: frames from ${f} on = ${nw.total} frames of the target`;
    }
    cmdsIn(f0, f1) { return this.items.filter((it) => isFrame(it) && f0 <= it.f && it.f <= f1 && hasCmd(it)).map((it) => [it.f, cmdOf(it)]); }
    drop(f0, f1) {
      const out = [], gone = [];
      let inside = false;
      for (const it of this.items) {
        if (!isFrame(it)) { if (!(inside && strip(it.raw) === SPLIT)) out.push(it); continue; }
        const a = it.f, b = it.f + it.n - 1;
        if (b < f0 || a > f1) { out.push(it); inside = inside && a <= f1; continue; }
        inside = true;
        if (a < f0) out.push(frameItem(it.fields.slice(), f0 - a, it.explicit));
        else if (hasCmd(it)) gone.push([a, cmdOf(it)]);
        if (b > f1) { out.push(frameItem(it.fields.slice(0, 7), b - f1, it.explicit)); inside = false; }
      }
      if (!out.some(isFrame)) fail('that would leave the script without frames');
      this.items = out;
      this.renumber();
      return gone;
    }

    applyB15(op) {
      const o = op.op, FIRST = this.first;
      if (o === 'join_range') {
        const f0 = pyInt(op.f0), f1 = pyInt(op.f1);
        let s = this.segAt(f0), n = 1;
        if (s.f0 !== f0) fail(`no segment starts at frame ${f0}`);
        while (s.f1 < f1) {
          const end = s.f1;
          this.applyB15({ op: 'join', f: end + 1 });
          s = this.segAt(f0);
          if (s.f1 <= end || n > 2000) fail(`join stuck at frame ${end + 1}`);
          n++;
        }
        return `joined ${n} segments into ${s.f0}–${s.f1} (${s.f1 - s.f0 + 1} frames)`;
      }
      if (o === 'mark' || o === 'unmark') {
        const s = this.segAt(pyInt(op.f));
        if (o === 'mark') {
          const name = String(op.name === undefined ? '' : op.name).split(/\s+/).filter(Boolean).join(' ');
          if (!(1 <= name.length && name.length <= 40) || name.includes('|')) fail("a mark's name: 1-40 characters, no '|'");
          if (this.editSegments().some((x) => x.marks.includes(name))) fail(`there is a mark named '${name}' already`);
          const it = this.bulks.get(s.f0) || this.frames.get(s.f0);
          this.items.splice(this.items.indexOf(it), 0, { raw: MARK + name });
          return `segment ${s.f0}–${s.f1} marked '${name}'`;
        }
        if (!s.marks.length) fail(`segment ${s.f0}–${s.f1} has no mark`);
        const idx = []; this.items.forEach((it, i) => { if (isFrame(it) && s.f0 <= it.f && it.f <= s.f1) idx.push(i); });
        const lo = idx[0], hi = idx[idx.length - 1];
        let back = lo;
        while (back > 0 && !isFrame(this.items[back - 1])) back--;
        const keep = this.items.slice(back, hi + 1).filter((it) => !(!isFrame(it) && strip(it.raw).startsWith(strip(MARK) + ' ')));
        this.items.splice(back, hi + 1 - back, ...keep);
        this.renumber();
        return `segment ${s.f0}–${s.f1}: marks ${s.marks.map((m) => `'${m}'`).join(', ')} removed`;
      }
      if (o === 'split') {
        const f = pyInt(op.f), s = this.segAt(f);
        if (f === s.f0) fail(`frame ${f} already starts a segment`);
        if (s.kind === 'bulk') {
          const it = this.bulks.get(s.f0), i = this.items.indexOf(it);
          this.items.splice(i, 1, frameItem(it.fields.slice(), f - s.f0, false), frameItem(it.fields.slice(), s.f1 - f + 1, false));
        } else this.items.splice(this.items.indexOf(this.frames.get(f)), 0, { raw: SPLIT });
        this.renumber();
        return `split at ${f}`;
      }
      if (o === 'join') {
        const f = pyInt(op.f), [a, b] = this.boundary(f);
        if (a.f0 < FIRST) fail(`frames before ${FIRST} (before the timer) are left alone`);
        if (a.kind === 'bulk' && b.kind === 'bulk') {
          const ia = this.bulks.get(a.f0), ib = this.bulks.get(b.f0);
          if (ia.fields.slice(0, 6).join('|') === ib.fields.slice(0, 6).join('|') && eqArr(ia.fields.slice(7), ib.fields.slice(7))) {
            ia.n += ib.n;
            this.items.splice(this.items.indexOf(ib), 1);
            this.renumber();
            return `joined at ${f}`;
          }
        }
        this.unsplit(a.f1, b.f0);
        if (a.kind === 'keys' && b.kind === 'keys' && a.key === b.key && a.duck === b.duck) { this.renumber(); return `joined at ${f}`; }
        const cmds = this.cmdsIn(b.f0, b.f1);
        let what;
        if (a.kind === 'bulk') {
          const ia = this.bulks.get(a.f0);
          if (hasCmd(ia)) this.replace(b.f0, b.f1, [frameItem(ia.fields.slice(0, 7), b.n, false)]);
          else this.replace(a.f0, b.f1, [frameItem(ia.fields.slice(0, 7), a.n + b.n, false)]);
          what = 'the bulk';
        } else {
          const last = this.frames.get(a.f1), tr = this.trend(a.f1, -1), nw = [];
          for (let k = 1; k <= b.n; k++) {
            const it = frameItem(last.fields.slice(0, 7), 1, true);
            Script.setYaw(it, Script.yaw(last) + tr * k);
            Script.setJump(it, Script.held(a));
            nw.push(it);
          }
          this.replace(b.f0, b.f1, nw);
          what = `key ${a.key.toUpperCase() || 'none'}${a.duck ? ' + duck' : ''}, the yaw trend continued`;
        }
        const keep = cmds.length ? `; commands kept on their frames (${cmds.slice(0, 3).map((c) => String(c[0])).join(', ')}${cmds.length > 3 ? ', ...' : ''}: a bulk breaks there)` : '';
        return `joined at ${f}: frames ${b.f0}–${b.f1} take segment ${a.f0}–${a.f1}'s type (${what})${keep}`;
      }
      if (o in AUTOFUNCS) {
        const s = this.segAt(pyInt(op.f)), on = op.on === undefined ? true : pyBool(op.on);
        const its = s.kind === 'bulk' ? [this.bulks.get(s.f0)] : range(s.f0, s.f1 + 1).map((f) => this.frames.get(f));
        const [i, ch] = AUTOFUNCS[o];
        for (const it of its) {
          const f0 = [...it.fields[0].padEnd(10, '-')];
          if (o in LEAVE) {
            if (on) f0.splice(3, 3, ...LEAVE[o]);
            else if (f0.slice(4, 6).join('') === LEAVE[o].slice(1)) f0.splice(3, 3, '-', '-', '-');
          } else f0[i] = on ? ch : '-';
          it.fields[0] = f0.join('');
        }
        this.renumber();
        if (o === 'ducktap') return `segment ${s.f0}–${s.f1}: ducktap ${on ? 'on' : 'off'}` + (on ? ' (BXT taps duck on the ground to leave it without a jump)' : '');
        if (o === 'autojump') return `segment ${s.f0}–${s.f1}: jump ${on ? 'on' : 'off'}` + (on ? " (BXT's autojump: a jump on every frame of it on the ground)" : '');
        return `segment ${s.f0}–${s.f1}: duck before collision ${on ? 'on' : 'off'}` + (on ? ' (BXT ducks a frame when ducked flies further before a wall / edge; not on the ground)' : '');
      }
      if (o === 'hold_jump') {
        const s = this.segAt(pyInt(op.f)), on = op.on === undefined ? true : pyBool(op.on);
        if (s.f0 < FIRST) fail(`frames before ${FIRST} (before the timer) are left alone`);
        const its = s.kind === 'bulk' ? [this.bulks.get(s.f0)] : range(s.f0, s.f1 + 1).map((f) => this.frames.get(f));
        for (const it of its) Script.setJump(it, on);
        this.renumber();
        return `segment ${s.f0}–${s.f1}: hold jump ${on ? 'on' : 'off'}` + (on ? ' (+jump on every frame: in water it swims up; on the ground one jump - a held key does not re-jump)' : '');
      }
      if (o === 'fix_hop') {
        const L = pyInt(op.f), f0 = L - 1, f1 = Math.min(L + FIX_HOP_AFTER, this.total - 1);
        if (f0 <= FIRST) fail(`fix hop needs a landing after frame ${FIRST + 1}`);
        for (const f of [f0, f1 + 1]) if (f < this.total && this.segAt(f).f0 !== f) this.applyB15({ op: 'split', f });
        this.applyB15({ op: 'kind', f: f0, type: 'maxaccel', side: 'best' });
        this.applyB15({ op: 'bhop', f: f0, on: true });
        return `hop at ${L}: frames ${f0}–${f1} max accel + bunny hop (BXT's lgagst waits on the ground while a jump would be cut by the bunnyhop cap)`;
      }
      if (o === 'bhop') {
        const s = this.segAt(pyInt(op.f)), on = op.on === undefined ? true : pyBool(op.on);
        const it = s.kind === 'bulk' ? this.bulks.get(s.f0) : null;
        if (on && (!it || it.fields[0].slice(0, 2) !== 's0'))
          fail(`segment ${s.f0}–${s.f1}: bunny hop is BXT's lgagst - it works only while max accel strafing (key 1, or alternate at the optimal turn): set that type first`);
        if (!it) fail(`segment ${s.f0}–${s.f1} has no bunny hop`);
        const f0 = [...it.fields[0].padEnd(10, '-')];
        if (on) f0.splice(3, 3, 'l', 'j', '-');
        else if (hasBhop(it.fields[0])) f0.splice(3, 3, '-', '-', '-');
        it.fields[0] = f0.join('');
        this.renumber();
        return `segment ${s.f0}–${s.f1}: bunny hop ${on ? 'on' : 'off'}` + (on ? " (BXT's lgagst: a jump on the ground only when it is faster than the ground strafe)" : '');
      }
      if (o === 'delete' || o === 'delete_after') {
        const s = this.segAt(pyInt(op.f));
        let f0, f1;
        if (o === 'delete') { f0 = s.f0; f1 = s.f1; } else { f0 = s.f1 + 1; f1 = this.total - 1; if (f0 > f1) fail('nothing after this segment'); }
        const gone = this.drop(f0, f1);
        const warn = gone.length ? ` ⚠ commands removed: ${gone.slice(0, 3).map((g) => `${g[0]} ${g[1]}`).join(', ')}${gone.length > 3 ? ' ...' : ''}` : '';
        if (o === 'delete') return `deleted segment ${f0}–${f1} (${f1 - f0 + 1} frames; what followed is that much earlier)${warn}`;
        return `deleted the ${f1 - f0 + 1} frames after ${f0 - 1} (the script ends there)${warn}`;
      }
      if (o === 'explicit') {
        const [f0, f1] = this.span(op), fr = op.frames;
        if (!Array.isArray(fr) || fr.length !== f1 - f0 + 1) fail(`${fr && fr.length} frames given for ${f1 - f0 + 1}`);
        const nw = [], ft = this.ftAt(f0);
        for (const x of fr) {
          if (!Array.isArray(x) || ![3, 4].includes(x.length)) fail('a frame is [key, yaw, duck] or [key, yaw, duck, jump]');
          const [key, y, dk] = x;
          const it = frameItem(['----------', '------', '------', ft, fmtYaw(mod(pyFloat(y), 360.0)), '-', '1'], 1, true);
          Script.setMove(it, key || '');
          Script.setDuck(it, pyBool(dk));
          Script.setJump(it, x.length > 3 && pyBool(x[3]));
          nw.push(it);
        }
        this.replace(f0, f1, nw);
        return `frames ${f0}–${f1} -> keys only`;
      }
      if (o === 'bend') {
        const [f0, f1] = this.span(op), d = pyFloat(op.d);
        if (!(Math.abs(d) <= 360)) fail('a bend is within +-360 degrees');
        let n = 0;
        for (let f = f0; f <= f1; f++) {
          if (!this.frames.has(f)) continue;
          const t = f1 > f0 ? (f - f0) / (f1 - f0) : 1.0;
          if (d * t) Script.setYaw(this.frames.get(f), Script.yaw(this.frames.get(f)) + d * t);
          n++;
        }
        let carried = 0;
        const stop = op.stop !== undefined && op.stop !== null ? pyInt(op.stop) : null;
        if (op.carry === undefined ? true : pyBool(op.carry)) {
          let f = f1 + 1;
          while (this.frames.has(f) && (stop === null || f <= stop)) { Script.setYaw(this.frames.get(f), Script.yaw(this.frames.get(f)) + d); carried++; f++; }
        }
        return `bend ${sg(d)}° over ${n} frames ${f0}–${f1}` + (carried ? `, +${fmtG(d)}° carried on ${carried} after` : '');
      }
      // kind
      const s = this.segAt(pyInt(op.f));
      const t = op.type, side = op.side === undefined ? 'l' : op.side, dk = op.duck === undefined ? null : op.duck;
      let warn = '', flags, yaw;
      if (t === 'none') { flags = '----------'; yaw = '-'; }
      else if (t === 'yawspeed') {
        if (!['l', 'r'].includes(side)) fail('constant yaw speed: side l or r');
        const rate = pyFloat(op.yawspeed);
        if (!(Math.abs(rate) <= RATE_MAX)) fail(`constant yaw speed: -${RATE_MAX}..${RATE_MAX} deg/s (below 0: the view turns away from the key's side)`);
        flags = 's4' + DIRS[side] + '-------'; yaw = fmtYaw(pyRound(rate, 3) || 0);
        const per = Math.abs(rate) * Math.floor(pyFloat(this.ftAt(s.f0)) * 1000) * 0.001;
        if (per > 10) warn = ` ⚠ ${fmtF(per, 1)}° per frame (a flick?)`;
      } else if (t === 'yawoffset') {
        if (!['l', 'r'].includes(side)) fail('max accel + offset: side l or r');
        const off = pyFloat(op.offset === undefined ? 0 : op.offset);
        if (!(-OFFSET_MAX <= off && off <= OFFSET_MAX)) fail(`max accel + offset: -${OFFSET_MAX}..${OFFSET_MAX} degrees`);
        flags = 's5' + DIRS[side] + '-------'; yaw = fmtOffset(off);
      } else if (t === 'smooth') {
        if (!['l', 'r'].includes(side)) fail('smooth accel: side l or r');
        const off = pyFloat(op.offset === undefined ? 0 : op.offset), ms = pyFloat(op.ease === undefined ? EASE : op.ease);
        if (!(-OFFSET_MAX <= off && off <= OFFSET_MAX)) fail(`smooth accel: an offset of -${OFFSET_MAX}..${OFFSET_MAX} degrees`);
        if (!(ms >= 0 && ms <= EASE_MAX)) fail(`smooth accel: smoothed over 0..${EASE_MAX} ms`);
        flags = 's6' + DIRS[side] + '-------'; yaw = fmtEase(off, ms);
      } else if (t in TYPES) {
        if (t === 'alternate') {
          if (!['lr', 'rl'].includes(side)) fail('alternate: side lr or rl');
          const n = pyInt(op.n === undefined ? 20 : op.n);
          if (!(1 <= n && n <= 500)) fail('alternate every 1..500 frames');
          const off = pyRound(pyFloat(op.offset === undefined || !pyBool(op.offset) ? 0 : op.offset), 4);
          if (!(-ALT_OFF_MAX <= off && off <= 0)) fail(`alternate's turn offset: -${ALT_OFF_MAX}..0 degrees (0 = optimal)`);
          flags = 's' + (off ? '5' : '0') + DIRS[side] + '-------'; yaw = fmtAlt(n, off);
          if (n < 15) warn = ` ⚠ alternating every ${n} < 15 frames (the held-strafe rule)`;
        } else {
          if (!['l', 'r', 'best', 'yaw'].includes(side)) fail('side must be l, r, best or yaw');
          flags = 's' + TYPES[t] + DIRS[side] + '-------';
          if (side === 'yaw' && !(Math.abs(pyFloat(op.yaw)) <= 720)) fail('yaw out of range');
          yaw = side === 'yaw' ? fmtYaw(pyFloat(op.yaw)) : '-';
          if (side === 'best') warn = ' ⚠ best side flips sides at will (the held-strafe rule: >= 15 frames)';
        }
      } else fail('type must be maxaccel, maxangle, maxdecel, alternate, yawspeed, yawoffset, smooth or none');
      if (s.kind === 'bulk') {
        const it = this.bulks.get(s.f0);
        if (['c', 'C'].includes(it.fields[0].slice(7, 8))) flags = flags.slice(0, 7) + it.fields[0][7] + flags.slice(8);
        if (hasDucktap(it.fields[0]) || hasAutojump(it.fields[0])) {
          let lead = it.fields[0].slice(3, 6);
          if ('lL'.includes(lead[0]) && flags.slice(0, 2) !== 's0') {
            lead = '-' + lead.slice(1);
            if (t === 'alternate') warn += " ⚠ bunny hop -> a plain jump (BXT's lgagst needs the optimal turn)";
          }
          flags = flags.slice(0, 3) + lead + flags.slice(6);
        }
        it.fields[0] = flags; it.fields[4] = yaw;
        Script.setMove(it, '');                      // a key held on this line would work against the new strafing
        if (dk !== null) Script.setDuck(it, pyBool(dk));
        this.renumber();
      } else {
        if (s.dbc) flags = flags.slice(0, 7) + 'c' + flags.slice(8);
        if (s.ducktap) flags = flags.slice(0, 3) + '--d' + flags.slice(6);
        else if (s.autojump) flags = flags.slice(0, 3) + '-j-' + flags.slice(6);
        const nw = frameItem([flags, '------', '------', this.ftAt(s.f0), yaw, '-', '1'], s.n, false);
        if (dk !== null ? pyBool(dk) : s.duck) Script.setDuck(nw, true);
        if (Script.held(s)) Script.setJump(nw, true);
        this.replace(s.f0, s.f1, [nw]);
        this.isolateCmds(s.f0, s.f1);
      }
      let what;
      if (t === 'alternate') { const [n_, o_] = altField(yaw); what = ` ${side} every ${n_}` + (o_ ? `, turn offset ${sg(o_)}° (slower)` : ' (optimal turn)'); }
      else what = t === 'yawspeed' ? ` ${side} ${yaw} deg/s` : t === 'yawoffset' ? ` ${side} offset ${sg(yawOffset(yaw))}°` : t === 'smooth' ? ` ${side} offset ${sg(easeField(yaw)[0])}°, over ${easeField(yaw)[1]} ms` : t !== 'none' ? ` ${side}` : '';
      return `segment ${s.f0}–${s.f1} -> ${t}${what}` + warn;
    }

    countKeys(f, n) {
      const s = this.segAt(f);
      if (s.kind !== 'keys' || s.f0 !== f) fail(`no segment starts at frame ${f}`);
      if (!(1 <= n && n <= 20000)) fail('a segment has 1..20000 frames');
      const old = s.n;
      if (n < old) {
        const gone = range(f + n, s.f1 + 1).map((g) => this.frames.get(g));
        const c = gone.find(hasCmd);
        if (c) fail(`frame ${c.f} carries a command (${cmdOf(c)}): not dropped`);
        const g = new Set(gone);
        this.items = this.items.filter((it) => !g.has(it));
      } else if (n > old) {
        const last = this.frames.get(s.f1), tr = this.trend(s.f1, -1), i = this.items.indexOf(last), add = [];
        for (let k = 1; k <= n - old; k++) {
          const it = frameItem(last.fields.slice(0, 7), 1, true);
          Script.setYaw(it, Script.yaw(last) + tr * k);
          Script.setJump(it, Script.held(s));
          add.push(it);
        }
        this.items.splice(i + 1, 0, ...add);
      }
      this.renumber();
      return `segment at ${f}: ${old} → ${n} frames`;
    }

    static numKind(f0, yaw) {
      const [t, side] = bulkType(f0, yaw);
      if (['maxaccel', 'maxangle', 'maxdecel'].includes(t) && side === 'yaw') return 'yaw';
      return { yawspeed: 'rate', alternate: 'period', yawoffset: 'offset', smooth: 'offset' }[t] || null;
    }
    setNum(f, v) {
      const s = this.segAt(f);
      if (s.kind !== 'bulk' || s.f0 !== f) fail(`no bulk starts at frame ${f}`);
      const it = this.bulks.get(f), k = Script.numKind(it.fields[0], it.fields[4]);
      let what;
      if (k === 'offset') {
        if (!(-OFFSET_MAX <= v && v <= OFFSET_MAX)) fail(`max accel + offset: -${OFFSET_MAX}..${OFFSET_MAX} degrees`);
        const e = easeField(it.fields[4]);        // (a smooth strafe keeps its ease)
        it.fields[4] = e ? fmtEase(pyRound(v, 4), e[1]) : fmtOffset(pyRound(v, 4)); what = `offset ${sg(e ? easeField(it.fields[4])[0] : yawOffset(it.fields[4]))}°`;
      } else if (k === 'yaw') {
        if (!(-720 <= v && v <= 720)) fail('yaw out of range');
        it.fields[4] = fmtYaw(v); what = `towards yaw ${it.fields[4]}`;
      } else if (k === 'rate') {
        if (!(Math.abs(v) <= RATE_MAX)) fail(`constant yaw speed: -${RATE_MAX}..${RATE_MAX} deg/s`);
        it.fields[4] = fmtYaw(pyRound(v, 3) || 0); what = `${it.fields[4]} deg/s`;
      } else if (k === 'period') {
        const n = pyRound(v, 0);
        if (!(1 <= n && n <= 500)) fail('alternate every 1..500 frames');
        it.fields[4] = fmtAlt(n, (altField(it.fields[4]) || [n, 0.0])[1]); what = `alternate every ${n}`;
      } else fail(`segment ${f}–${s.f1} (${bulkType(it.fields[0], it.fields[4])[0]}) has no number to set`);
      return `segment ${f}–${s.f1}: ${what}`;
    }

    moveBoundary(b, n) {
      if (!(0 < Math.abs(n) && Math.abs(n) <= 2000)) fail('a boundary moves by 1..2000 frames');
      const [A, B] = this.boundary(b);
      if (A.f0 < this.first) fail(`frames before ${this.first} (before the timer) are left alone`);
      if (A.kind === 'keys' && B.kind === 'keys') return this.apply({ op: 'switch', f: b, n });
      if ((n > 0 && B.n - n < 1) || (n < 0 && A.n + n < 1)) fail(`the boundary at ${b} can move only inside its two segments (${A.f0}–${B.f1})`);
      for (const S of [A, B]) if (S.kind === 'bulk' && S.cmd) fail(`segment ${S.f0}–${S.f1} carries a command (${S.cmd}): BXT runs it on each of its frames`);
      const lastA = A.kind === 'bulk' ? this.bulks.get(A.f0) : this.frames.get(A.f1);
      const firstB = B.kind === 'bulk' ? this.bulks.get(b) : this.frames.get(b);
      const ia = this.items.indexOf(lastA), ib = this.items.indexOf(firstB);
      const prop = (items) => items.find((it) => strip(raw(it)) && !strip(raw(it)).startsWith('//')) || null;
      const mid = prop(this.items.slice(ia + 1, ib));
      if (mid) fail(`a property line between the segments (${strip(mid.raw).slice(0, 40)}): the boundary stays`);
      const gone = (frames) => {
        const c = frames.map((g) => this.frames.get(g)).find(hasCmd);
        if (c) fail(`frame ${c.f} carries a command (${cmdOf(c)}): not moved`);
        const i0 = this.items.indexOf(this.frames.get(frames[0])), i1 = this.items.indexOf(this.frames.get(frames[frames.length - 1]));
        const pl = prop(this.items.slice(i0, i1 + 1));
        if (pl) fail(`a property line among the frames given up (${strip(pl.raw).slice(0, 40)}): not moved`);
        const ids = new Set(frames.map((g) => this.frames.get(g)));
        this.items = this.items.filter((it) => !ids.has(it));
      };
      const made = (src, slope, ks, hold) => ks.map((k) => {
        const it = frameItem(src.fields.slice(0, 7), 1, true);
        Script.setYaw(it, Script.yaw(src) + slope * k);
        Script.setJump(it, hold);
        return it;
      });
      if (n > 0) {
        const add = A.kind === 'keys' ? made(lastA, this.trend(A.f1, -1), range(1, n + 1), Script.held(A)) : null;
        if (B.kind === 'bulk') firstB.n -= n; else gone(range(b, b + n));
        if (A.kind === 'bulk') lastA.n += n; else this.items.splice(this.items.indexOf(lastA) + 1, 0, ...add);
      } else {
        const m = -n;
        const add = B.kind === 'keys' ? made(firstB, this.trend(b, +1), range(-m, 0), Script.held(B)) : null;
        if (A.kind === 'bulk') lastA.n -= m; else gone(range(b - m, b));
        if (B.kind === 'bulk') firstB.n += m; else this.items.splice(this.items.indexOf(firstB), 0, ...add);
      }
      this.renumber();
      return `boundary at ${b} moved ${sd(n)} frame${Math.abs(n) > 1 ? 's' : ''}`;
    }
  }

  function range(a, b) { const r = []; for (let i = a; i < b; i++) r.push(i); return r; }
  function eqArr(a, b) { return a.length === b.length && a.every((x, i) => x === b[i]); }
  function req(op, k) { if (!(k in op)) fail(`'${k}' is missing`); return op[k]; }

  // a script's text without the movement keys held on its strafing lines: the strafing presses its own, and one held
  // against it (an older editor could leave one) stops the turn
  const tidy = (text) => text.split('\n').map((l) => {
    const f = l.split('|');
    if (f.length < 7 || !/^\s*s\d/.test(f[0]) || !/[flrb]/.test(f[1])) return l;
    f[1] = f[1].replace(/[flrb]/g, '-');
    return f.join('|');
  }).join('\n');

  const api = { tidy, Script, EditError, fmtYaw, fmtG, fmtF, pyRound, pySum, bulkType, plainF0, yawOffset, easeField, EASE, EASE_MAX, altField, hasBhop, hasDbc,
    hasDucktap, hasAutojump, SPLIT, MARK, OFFSET_MAX, pyFloat, pyInt };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.TasScript = api;
})(typeof self !== 'undefined' ? self : this);

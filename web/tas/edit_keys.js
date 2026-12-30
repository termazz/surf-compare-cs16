// edit_keys.js - the editor's keys and mouse drags as ops: a port of the TAS companion's (surf-tas companion_assets
// index.html: edKeyOp, edDragOp, edNudgePlan, ...), so the same keys do the same things. Pure: no page state.
//
//   EditKeys.keyOp(key, seg, {frame, heading, turn, altN, altOff}) -> an op for the script (script.js), or null
//     key: the KeyboardEvent's key ("Delete" with Shift = "after"); seg: a script.js editSegments() entry;
//     frame: the playhead's frame; heading: the run's direction of travel at the segment's start (deg);
//     turn: how far the run turns over the segment (deg, + = left); altN, altOff: frames per side and turn offset for a new alternate;
//     ease: a new smooth accel's, in ms
//   EditKeys.dragOp(seg, 'extend'|'bend', value, nRate) -> op | null   (extend: the new frame count; bend: degrees, + = left)
//   EditKeys.nudgePlan(last, seg, ops, dir, big, now) -> {same, base, total, op}   (, / . = a bend of 0.1°, Shift 1°;
//     presses within 2 s on one segment are one edit)
//   EditKeys.KEYS: the key -> what list (for the help)
(function (root) {
  'use strict';
  let FT = 0.007;                                // a frame (s): setFrame
  const YS_MAX = 100, ALT = 20, OFF_PER_DEG = 0.05, OFF_MAX = 90, NUDGE = 0.1, NUDGE_MS = 2000;
  const EASE = 60;                               // ms: a new smooth accel's (script.js has the same)
  const KEYS = { '1': ['type', 'yawoffset'], '2': ['type', 'yawspeed'], '3': ['type', 'alternate'], '4': ['type', 'maxaccel'],
    '5': ['type', 'maxdecel'], '6': ['type', 'maxangle'], '7': ['type', 'yaw'], '8': ['type', 'smooth'], '0': ['type', 'none'], q: ['side', 'l'], e: ['side', 'r'],
    l: ['side', 'l'], r: ['side', 'r'], c: ['side', 'best'],
    f: ['duck'], b: ['split'], j: ['join'], delete: ['delete'], after: ['delete_after'], v: ['dbc'], t: ['ducktap'], u: ['autojump'],
    h: ['bhop'], k: ['hold_jump'] };
  const HELP = [['1', 'max accel + offset'], ['2', 'constant yaw speed (the key stays held, whichever way it turns)'], ['3', 'alternate'], ['4', 'max accel'], ['5', 'max decel'],
    ['6', 'max angle'], ['7', 'towards a yaw (the way the run goes)'], ['8', 'smooth accel: max accel with a view that turns evenly'], ['0', 'no strafing'], ['Q / E (L / R)', 'left / right (alternate: frames per side −1 / +1, Shift 5)'],
    ['C', 'best side'], ['F', 'duck'], ['T', 'ducktap'], ['U', 'jump'], ['H', 'bunny hop'], ['V', 'duck before collision'], ['K', 'hold +jump'],
    ['B', 'split at the playhead'], ['N', 'split at board: right after the first frame on a ramp'], ['J', 'join with the next'], ['Del', 'delete'], ['Shift+Del', 'delete everything after'],
    [', / .', 'bend 0.1° left / right (Shift 1°)'], ['Z / Y', 'undo / redo'], ['[ / ]', 'previous / next segment (or Shift + ← / →)'], ['+ / −', 'one frame more / less']];

  // a constant yaw speed is a held key (side) and a turn of the view: rate > 0 towards the key's side, < 0 away from it. A bend changes
  // only the turn: on a ramp, letting go of the key that pushes into it is a jump in height, so 0 is a rate like any other
  const rateOf = s => parseFloat(s.yaw) || 0;
  const off = s => +(s.offset || 0);
  function yawspeedOp(seg, rate, side) {
    const r = Math.round(rate * 10) / 10 || 0;
    return { op: 'kind', f: seg.f0, type: 'yawspeed', side: side || (seg.side === 'r' ? 'r' : 'l'), yawspeed: Math.max(-36000, Math.min(r, 36000)) };
  }
  function offsetOp(seg, o, side) {
    const v = Math.max(-OFF_MAX, Math.min(OFF_MAX, Math.round(o * 1000) / 1000));
    return { op: 'kind', f: seg.f0, type: 'yawoffset', side: side || (seg.side === 'r' ? 'r' : 'l'), offset: v || 0 };
  }
  const smoothOp = (seg, o, side, ease) => ({ ...offsetOp(seg, o, side), type: 'smooth', ease: ease === undefined ? seg.ease : ease });
  const altN = s => s.alt_n || ALT;

  function keyOp(key, seg, ctx = {}) {
    if (!seg || seg.locked) return null;
    const frame = ctx.frame, heading = ctx.heading || 0, turn = ctx.turn || 0;
    const lk = key.toLowerCase();
    if ((lk === 'q' || lk === 'e') && seg.kind === 'bulk' && seg.type === 'alternate') {   // frames per side
      const n = Math.max(1, altN(seg) + (key === 'Q' || key === 'E' ? 5 : 1) * (lk === 'q' ? -1 : 1));
      return n === altN(seg) ? null : { op: 'num', f: seg.f0, v: n };
    }
    const k = KEYS[lk];
    if (!k) return null;
    const cur = { type: seg.kind === 'keys' ? 'maxaccel' : seg.type, side: seg.side || 'l' };
    if (k[0] === 'split') return frame > seg.f0 && frame <= seg.f1 ? { op: 'split', f: frame } : null;
    if (k[0] === 'join') return { op: 'join', f: seg.f1 + 1 };
    if (k[0] === 'delete' || k[0] === 'delete_after') return { op: k[0], f: seg.f0 };
    if (k[0] === 'hold_jump') return { op: 'hold_jump', f: seg.f0, on: !seg.jump };
    if (['dbc', 'ducktap', 'autojump', 'bhop'].includes(k[0])) return { op: k[0], f: seg.f0, on: !seg[k[0]] };
    if (k[0] === 'duck') {
      if (seg.kind === 'keys') return { op: 'duck', f0: seg.f0, f1: seg.f1, on: !seg.duck };
      if (cur.type === 'yawspeed') return { ...yawspeedOp(seg, rateOf(seg)), duck: !seg.duck };
      if (cur.type === 'yawoffset') return { ...offsetOp(seg, off(seg)), duck: !seg.duck };
      if (cur.type === 'smooth') return { ...smoothOp(seg, off(seg)), duck: !seg.duck };
      return { op: 'kind', f: seg.f0, type: cur.type === 'other' ? 'maxaccel' : cur.type,
        side: cur.type === 'alternate' ? cur.side : cur.side || 'l', duck: !seg.duck,
        ...(cur.side === 'yaw' ? { yaw: parseFloat(seg.yaw) || 0 } : {}),
        ...(cur.type === 'alternate' ? { n: altN(seg), offset: +(seg.alt_off || 0) } : {}) };
    }
    if (k[0] === 'type') {
      if (k[1] === 'none') return { op: 'kind', f: seg.f0, type: 'none' };
      if (k[1] === 'yawspeed') {
        if (cur.type === 'yawspeed') return null;
        const own = seg.kind === 'keys' ? seg.key : seg.side, raw = turn / (seg.n * FT);
        const rate = Math.sign(raw) * Math.min(Math.abs(raw), YS_MAX);
        if (own === 'l' || own === 'r') return yawspeedOp(seg, own === 'r' ? -rate : rate, own);   // the key kept, the turn as the run's
        return yawspeedOp(seg, Math.abs(rate), rate < 0 ? 'r' : 'l');
      }
      if (k[1] === 'yawoffset' || k[1] === 'smooth') {
        if (cur.type === k[1]) return null;
        const own = seg.kind === 'keys' ? seg.key : seg.side, side = own === 'l' || own === 'r' ? own : turn < 0 ? 'r' : 'l';
        const o = ['yawoffset', 'smooth'].includes(cur.type) ? off(seg) : 0;   // (from one to the other the bend stays)
        return k[1] === 'smooth' ? smoothOp(seg, o, side, ctx.ease === undefined ? EASE : ctx.ease) : offsetOp(seg, o, side);
      }
      if (k[1] === 'yaw') return { op: 'kind', f: seg.f0, type: ['maxaccel', 'maxangle', 'maxdecel'].includes(cur.type) ? cur.type : 'maxaccel',
        side: 'yaw', yaw: Math.round(heading * 10) / 10 };
      if (k[1] === 'alternate') return cur.type === 'alternate' ? null : { op: 'kind', f: seg.f0, type: 'alternate', side: 'lr', n: ctx.altN || ALT, ...(ctx.altOff ? { offset: ctx.altOff } : {}) };
      if (cur.side === 'yaw') return { op: 'kind', f: seg.f0, type: k[1], side: 'yaw', yaw: parseFloat(seg.yaw) || 0 };
      return { op: 'kind', f: seg.f0, type: k[1], side: ['l', 'r', 'best'].includes(cur.side) ? cur.side : 'l' };
    }
    if (k[0] === 'side') {
      if (cur.type === 'yawspeed' && k[1] !== 'best') return yawspeedOp(seg, rateOf(seg), k[1]);   // the same strafe to the other side
      if (cur.type === 'yawoffset' && k[1] !== 'best') return offsetOp(seg, off(seg), k[1]);
      if (cur.type === 'smooth' && k[1] !== 'best') return smoothOp(seg, off(seg), k[1]);
      if (k[1] === 'best' || ['maxangle', 'maxdecel'].includes(cur.type)) {
        return { op: 'kind', f: seg.f0, type: ['maxaccel', 'maxangle', 'maxdecel'].includes(cur.type) ? cur.type : 'maxaccel', side: k[1] };
      }
      return offsetOp(seg, 0, k[1]);               // L / R: max accel + offset 0 (= max accel; the offset then at hand)
    }
    return null;
  }

  function dragOp(seg, kind, value, nRate) {
    if (kind === 'extend') return value === seg.n ? null : { op: 'count', f: seg.f0, n: value };
    if (kind !== 'bend' || !value) return null;
    if (seg.kind === 'keys') return { op: 'bend', f0: seg.f0, f1: seg.f1, d: value };
    if (seg.side === 'yaw') return { op: 'kind', f: seg.f0, type: seg.type, side: 'yaw', yaw: Math.round(((parseFloat(seg.yaw) || 0) + value) * 100) / 100 };
    if (seg.type === 'yawspeed') return yawspeedOp(seg, rateOf(seg) + (seg.side === 'r' ? -1 : 1) * value / ((nRate || seg.n) * FT));
    if (seg.type === 'yawoffset' || seg.type === 'smooth') {
      const op = (seg.type === 'smooth' ? smoothOp : offsetOp)(seg, off(seg) + (seg.side === 'r' ? -1 : 1) * value * OFF_PER_DEG);
      return op.offset === off(seg) ? null : op;
    }
    return null;                                   // max accel / angle / decel left / right / best: BXT picks the yaw
  }

  function nudgePlan(last, seg, ops, dir, big, now) {
    const step = (dir === 'left' ? 1 : -1) * NUDGE * (big ? 10 : 1);
    const same = !!last && last.f0 === seg.f0 && now - last.t < NUDGE_MS && last.idx === ops.length - 1 &&
      JSON.stringify(ops[last.idx]) === JSON.stringify(last.op);
    const base = same ? last.base : JSON.parse(JSON.stringify(seg));
    const total = Math.round(((same ? last.total : 0) + step) * 1000) / 1000;
    return { same, base, total, op: dragOp(base, 'bend', total, base.n) };
  }

  // a bend drag: the pointer's travel towards the world's left of the run, as it shows on screen, in degrees
  // (0.5° a pixel; Shift 0.1°; Ctrl 0.02°); + = turn left
  function bendDeg(delta, leftDir, fine) {
    const l = Math.hypot(leftDir[0], leftDir[1]) || 1;
    const d = (delta[0] * leftDir[0] + delta[1] * leftDir[1]) / l * (fine === 'ultra' ? 0.02 : fine ? 0.1 : 0.5);
    return Math.max(-360, Math.min(360, Math.round(d * 100) / 100));
  }

  const setFrame = s => { FT = s; };
  const api = { setFrame, keyOp, dragOp, nudgePlan, bendDeg, KEYS, HELP, yawspeedOp, offsetOp, smoothOp };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.EditKeys = api;
})(typeof self !== 'undefined' ? self : this);

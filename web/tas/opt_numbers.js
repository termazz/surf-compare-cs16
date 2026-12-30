// opt_numbers.js - the browser optimizer's "numbers" mode, a port of surf-tas tools/companion_opt.py's Problem (mode 2,
// setup_numbers / ops_for / num_ops / num_text): the selected segments keep their BXT types (and side, duck, dbc,
// ducktap); free are the boundaries between them, a bulk's yaw (towards a yaw) / rate (constant yaw speed) / period
// (alternate) / offset (max accel + offset), and each keys-only segment's bend. A candidate = the editor's ops (one
// "multi" op when applied: one undo); what is scored is the text those ops write.
//
//   const P = OptNumbers.window(text, f0, f1, gates, {ahead})   -> {text, f0, f1, end, pad, win, gates}
//     win = the header + the lines f0..end (played from a snapshot at f0); end = the last gate's frame + ahead
//   OptNumbers.implicitGate(rec, f1)      the finish when no gate is drawn: across the run's own line at f1
//   const N = OptNumbers.setup(P, fin, locked?)   fin = the run as it is's finish frame (or null): the parameters
//     -> {params: [{id, kind, f, x0, label, title, scale, lo, hi, why, locked}], free, dim, scale}
//   OptNumbers.ops(N, P, x)   -> [op] of a parameter vector (units of the scale); throws EditError when a move refuses
//   OptNumbers.text(N, P, ops) -> the window's text with the ops applied (what a candidate plays)
//   OptNumbers.describe(ops)  -> "⟷ 872 +3 · bend @940 +2.3° · @905 → 214.1"
(function (root) {
  'use strict';
  const T = typeof module !== 'undefined' && module.exports ? require('./script.js') : root.TasScript;
  const { Script, EditError, pyRound, pyFloat, OFFSET_MAX, SPLIT } = T;
  const OFFSET_SPAN = 10.0, BEND_RATE = 1.0, MARGIN = 60;

  function window_(text, f0, f1, gates = [], opts = {}) {
    const ahead = opts.ahead == null ? MARGIN : opts.ahead;
    let sc = new Script(text);
    if (!(f0 < f1)) throw new EditError('the selection must hold at least 2 frames');
    if (f1 > sc.total - 1) throw new EditError(`the selection ends after the script's last frame (${sc.total - 1})`);
    const gf = g => (g.frame == null ? f1 : Math.trunc(+g.frame));
    const need = Math.max(f1, ...gates.map(gf)) + ahead;
    const pad = Math.max(0, need - (sc.total - 1));
    if (pad) {
      text = text.replace(/\n+$/, '') + '\n' + ['----------', '------', '------', sc.ftAt(sc.total - 1), '-', '-', String(pad)].join('|') + '\n';
      sc = new Script(text);
    }
    sc.tailItems(f0);
    if (!sc.items.some(it => 'fields' in it && it.f + it.n - 1 === f1)) throw new EditError(`frame ${f1} is inside a line: the selection must end where a segment ends`);
    const gs = gates.slice().sort((a, b) => gf(a) - gf(b));
    const end = Math.min(sc.total - 1, Math.max(f1, ...gs.map(gf)) + ahead);
    return { text, f0, f1, end, pad, win: sc.tailText(f0, end), gates: gs };
  }

  function implicitGate(r, f1) {
    return { x: r[18], y: r[19], yaw: Math.atan2(r[22], r[21]) * 180 / Math.PI, w: 1e9, zlo: -1e9, zhi: 1e9, frame: f1, implicit: true };
  }

  const r2 = v => pyRound(v, 2);
  const ROUND = { yaw: v => pyRound(v, 2), rate: v => pyRound(v, 1), period: v => pyRound(v, 0), offset: v => pyRound(v, 3) };
  const g = v => String(+v.toPrecision(6));

  function opsFor(N, P, p, dv) {
    if (p.kind === 'boundary') return [{ op: 'move_boundary', f: p.f, n: Math.trunc(dv) }];
    if (p.kind === 'bend') { const s = N.segs.find(s => s.f0 === p.f); return [{ op: 'bend', f0: s.f0, f1: s.f1, d: dv, stop: P.f1 }]; }
    return [{ op: 'num', f: p.f, v: p.x0 + dv }];
  }

  function setup(P, fin, locked = []) {
    const { f0, f1 } = P;
    const w = new Script(P.win, { base: f0 });
    const segs = w.editSegments().filter(s => s.f0 <= f1).map(s => ({ ...s }));
    const lastS = segs[segs.length - 1];
    if (lastS.f1 > f1) { lastS.f1 = f1; lastS.n = f1 - lastS.f0 + 1; }
    const sc = new Script(P.text);
    const follows = sc.frames.has(f1 + 1);
    const params = [];
    const add = (p, why = null) => { if (p.why === undefined) p.why = why; params.push(p); };
    const tail = [];
    if (follows) {
      for (let i = segs.length - 1; i >= 0; i--) { if (segs[i].kind !== 'keys') break; tail.unshift(segs[i].f0); }
    }
    const N = { segs };
    for (const s of segs) {
      const late = fin != null && s.f0 > fin;
      if (s.kind === 'bulk') {
        const fl = w.bulks.get(s.f0).fields, k = Script.numKind(fl[0], fl[4]);
        if (k === null) continue;
        const v0 = pyFloat(k === 'offset' ? s.offset : k === 'period' ? s.alt_n : s.yaw);
        const label = { yaw: `yaw @${s.f0}`, rate: `rate @${s.f0}`, period: `every @${s.f0}`, offset: `offset @${s.f0}` }[k];
        const ttl = { yaw: `the yaw it turns towards (${s.yaw}°)`, rate: `its turn rate (${s.yaw} deg/s)`,
          period: `its alternation period (${Math.trunc(v0)} frames; at least ${Math.min(15, Math.trunc(v0))})`,
          offset: `max accel's offset (${v0 >= 0 ? '+' : ''}${g(v0)}°: + sharper, - gentler)` }[k];
        add({ id: `n@${s.f0}`, kind: k, f: s.f0, x0: v0, label, title: `segment ${s.f0}–${s.f1}: ${ttl}`,
          scale: { yaw: 3.0, rate: Math.max(5.0, 0.15 * Math.abs(v0)), period: Math.max(1.0, 0.15 * v0), offset: 0.5 }[k],
          lo: { yaw: v0 - 90, rate: -36000.0, period: Math.min(15, Math.trunc(v0)), offset: Math.max(-OFFSET_MAX, v0 - OFFSET_SPAN) }[k],
          hi: { yaw: v0 + 90, rate: 36000.0, period: 500.0, offset: Math.min(OFFSET_MAX, v0 + OFFSET_SPAN) }[k] },
        late ? 'it acts only after the finish' : null);
      } else {
        const cap = Math.min(60.0, BEND_RATE * Math.max(1, s.n - 1));
        const p = { id: `d@${s.f0}`, kind: 'bend', f: s.f0, x0: 0.0, label: `bend @${s.f0}`,
          title: `keys-only ${s.f0}–${s.f1}: bent 0 → d over it (|d| <= ${g(cap)}°), +d carried to ${f1}`,
          scale: Math.min(4.0, cap), lo: -cap, hi: cap, cap };
        let why = late ? 'it acts only after the finish' : null;
        if (tail.length && s.f0 === tail[tail.length - 1]) {
          why = tail.length > 1 ? `keys-only frames follow ${f1}: this bend brings the others back to 0 at ${f1} (no snap)`
            : `keys-only frames follow ${f1}: no bend without a snap there`;
          p.closes = tail.slice(0, -1);
        }
        add(p, why);
      }
    }
    const same = (a, b, ks) => ks.every(k => a[k] === b[k]);
    for (let i = 0; i + 1 < segs.length; i++) {
      const a = segs[i], b = segs[i + 1], bf = b.f0;
      const p = { id: `b@${bf}`, kind: 'boundary', f: bf, x0: 0.0, label: `⟷ ${bf}`,
        title: `the boundary at ${bf} (${a.f0}–${a.f1} | ${b.f0}–${b.f1})`,
        scale: Math.max(2.0, 0.15 * Math.min(a.n, b.n)), lo: -1e9, hi: 1e9, mina: Math.min(15, a.n), minb: Math.min(15, b.n) };
      let why = null;
      const ib = w.frames.has(bf) ? w.items.indexOf(w.frames.get(bf)) : null;
      if (fin != null && bf > fin) why = 'it acts only after the finish';
      else if (a.kind === 'keys' && b.kind === 'keys' && same(a, b, ['key', 'duck', 'dbc', 'ducktap', 'autojump']))
        why = 'the same keys and duck on both sides: moving it changes nothing';
      else if (a.kind === 'keys' && b.kind === 'keys' && (!same(a, b, ['dbc', 'ducktap', 'autojump'])
        || (ib && (w.items[ib - 1].raw || '').trim() === SPLIT)))
        why = 'duck before collision / ducktap / jump / your split differ at it: the switch would not move them';
      else if (a.kind === 'bulk' && b.kind === 'bulk' && w.bulks.get(a.f0).fields.slice(0, 6).join('|') === w.bulks.get(b.f0).fields.slice(0, 6).join('|'))
        why = 'the same BXT line on both sides: moving it changes nothing';
      else if (i === 0 && a.kind === 'keys' && a.n < 4)
        why = `segment ${a.f0}–${a.f1} is too short to continue its yaw trend from inside the selection`;
      add(p, why);
    }
    for (const p of params) {
      if (p.why) continue;
      const errs = [];
      let ok = false;
      for (const d of [+1, -1]) {
        try {
          const t = new Script(P.win, { base: f0 });
          for (const o of opsFor(N, P, p, d * (p.kind === 'boundary' || p.kind === 'period' ? 1 : p.scale))) t.apply(o);
          ok = true;
          break;
        } catch (e) {
          if (!(e instanceof EditError)) throw e;
          errs.push(e.message);
        }
      }
      if (!ok) p.why = errs[0];
    }
    for (const p of params) p.locked = !!p.why || locked.includes(p.id);
    N.params = params;
    N.free = params.filter(p => !p.locked);
    N.dim = N.free.length;
    N.scale = N.free.map(p => p.scale);
    return N;
  }

  function ops(N, P, x) {
    const val = {};
    for (const p of N.params) val[p.id] = p.x0;
    N.free.forEach((p, i) => { val[p.id] = Math.min(p.hi, Math.max(p.lo, p.x0 + x[i] * N.scale[i])); });
    const out = [], bend = {};
    for (const p of N.params) if (p.kind === 'bend' && !('closes' in p)) bend[p.id] = r2(val[p.id]);
    for (const p of N.params) {
      if (p.kind === 'bend') {
        let d;
        if (!('closes' in p)) d = bend[p.id];
        else { let s = 0; for (const f of p.closes) s += bend[`d@${f}`]; d = r2(-s); }
        if (Math.abs(d) > p.cap + 1e-9) throw new EditError(`the closing bend at ${p.f} would be ${d >= 0 ? '+' : ''}${d.toFixed(1)}° (over ${g(p.cap)}°)`);
        if (d) { const s = N.segs.find(s => s.f0 === p.f); out.push({ op: 'bend', f0: s.f0, f1: s.f1, d, stop: P.f1 }); }
      } else if (p.kind in ROUND) {
        const r = ROUND[p.kind], v = r(val[p.id]);
        if (v !== r(p.x0)) out.push({ op: 'num', f: p.f, v });
      }
    }
    let prev = P.f0;
    const bs = N.params.filter(p => p.kind === 'boundary');
    bs.forEach((p, k) => {
      const nxt = k + 1 < bs.length ? bs[k + 1].f : P.f1 + 1;
      const lo = prev + p.mina, hi = nxt - p.minb;
      let b = p.locked ? p.f : pyRound(p.f + val[p.id], 0);
      if (!p.locked) b = lo <= hi ? Math.max(lo, Math.min(hi, b)) : p.f;
      if (b !== p.f) out.push({ op: 'move_boundary', f: p.f, n: b - p.f });
      prev = b;
    });
    return out;
  }

  function text(N, P, opList) {
    if (!N.wscript) N.wscript = new Script(P.win, { base: P.f0 });
    const w = N.wscript.copy();
    for (const o of opList) w.apply(o);
    return w.text();
  }

  function describe(opList) {
    return opList.map(o => o.op === 'move_boundary' ? `⟷ ${o.f} ${o.n >= 0 ? '+' : ''}${o.n}`
      : o.op === 'bend' ? `bend @${o.f0} ${o.d >= 0 ? '+' : ''}${g(o.d)}°` : o.op === 'num' ? `@${o.f} → ${g(o.v)}` : o.op).join(' · ');
  }

  const api = { window: window_, implicitGate, setup, ops, text, describe, opsFor, MARGIN };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.OptNumbers = api;
})(typeof self !== 'undefined' ? self : this);

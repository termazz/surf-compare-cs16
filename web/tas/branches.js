// branches.js - the editor's branches: named versions of a map's run, each a start script and a list of edits, kept in this
// browser (IndexedDB) as they change, and in the Steam account when signed in (cloud.js). An A/B test is two of them: B, a copy to
// try a change on, names its A in "vs". A branch's id stays the same when it's renamed.
// As in the companion (surf-tas), without its baked and shared ones.
(function (root) {
  'use strict';
  const MAX = 30, NAME = 40, MAIN = 'main', START = 'starter';
  const uid = () => (crypto.randomUUID ? crypto.randomUUID() : '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, (c) => (c ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (c / 4)))).toString(16)));
  const make = (name, x) => ({ name, base: START, ops: [], made: Date.now(), ...x, id: (x && x.id) || uid() });
  const find = (list, name) => list.find((b) => b.name === name) || null;
  // a name nobody has: the stem, or the stem with the next number (numbered: always with one, from 2)
  function free(list, stem, numbered) {
    if (!numbered && !find(list, stem)) return stem;
    let n = 2; while (find(list, `${stem} ${n}`)) n++;
    return `${stem} ${n}`;
  }
  const same = (a, b) => a === b || (a.length === b.length && JSON.stringify(a) === JSON.stringify(b));

  // the branch a page opens with. link: the address' {base, ops, id}, or null; mark: {name, link}, the branch last worked on
  // here and the id of the address it had. The link's edits never replace a branch's: they open the branch that has them, or a new one
  function choose(list, link, mark) {
    if (!list.length) list = [make(MAIN)];
    const last = find(list, mark.name), base = (link && link.base) || START, ops = (link && link.ops) || [];
    if (!link) return { list, at: last || list[0] };
    if (last && mark.link === link.id) {                  // the page as it was: its last edit may be in the address only
      const late = !!link.ops && !(last.base === base && same(last.ops, ops));
      if (late) Object.assign(last, { base, ops });
      return { list, at: last, changed: late };
    }
    const has = list.find((b) => b.base === base && same(b.ops, ops));
    if (has) return { list, at: has };
    const only = list.length === 1 && !list[0].ops.length && list[0].base === START ? list[0] : null;      // nothing done here yet
    if (only) return { list, at: Object.assign(only, { base, ops }), changed: true };
    const at = make(free(list, 'from link'), { base, ops });
    return { list: list.concat(at), at, changed: true, added: true };
  }

  // the A/B test a branch is part of: {a, b, other}, or null
  function pair(list, at) {
    if (!at) return null;
    const b = at.vs ? at : list.find((x) => x.vs === at.name), a = b && find(list, b.vs);
    return a && a !== b ? { a, b, other: a === at ? b : a } : null;
  }
  // the edits b has on top of a's, or null when it doesn't go on from them
  const beyond = (a, b) => (a.base === b.base && b.ops.length >= a.ops.length && same(a.ops, b.ops.slice(0, a.ops.length)) ? b.ops.slice(a.ops.length) : null);

  // ---------------------------------------------------------------- the browser's store: one record a branch
  let dbp = null, chan = null;
  function db() {
    if (!dbp) {
      dbp = new Promise((ok, bad) => {
        const r = indexedDB.open('surfcompare-branches', 1);
        r.onupgradeneeded = () => r.result.createObjectStore('branches', { keyPath: ['map', 'name'] });
        r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error);
      });
    }
    return dbp;
  }
  async function tx(mode, fn) {
    const d = await db();
    return new Promise((ok, bad) => {
      const t = d.transaction('branches', mode), r = fn(t.objectStore('branches'));
      t.oncomplete = () => ok(r && r.result); t.onerror = t.onabort = () => bad(t.error);
    });
  }
  const range = (map) => IDBKeyRange.bound([map], [map, []]);
  // (one kept by an older version of the page has no id yet)
  const list = async (map) => (await tx('readwrite', (st) => {
    const r = st.getAll(range(map)), out = {};
    r.onsuccess = () => { out.result = r.result; for (const b of r.result) if (!b.id) { b.id = uid(); st.put(b); } };
    return out;
  })).sort((a, b) => a.made - b.made);
  // everything in one go: the names gone, then the branches as they are now. A branch deleted here leaves its id under GONE, for the
  // account; and one that another tab or the account put under the same name in the meantime isn't lost: it gets another name
  const GONE = '\0gone';
  async function write(map, put, gone = []) {
    const recs = put.map(({ name, base, fp, ops, time, vs, made, id }) => ({ map, name, base, fp, ops: ops.slice(), time, vs, made, id: id || uid() }));
    await tx('readwrite', (st) => {
      const r = st.getAll(range(map));                     // what was there, read before the lines below
      // asked for at once, not after an answer: a page closed or reloaded right after an edit has written it
      for (const n of gone) st.delete([map, n]);
      for (const x of recs) st.put(x);
      r.onsuccess = () => {
        const ids = new Set(recs.map((x) => x.id)), names = new Set(recs.map((x) => x.name)), all = recs.concat(r.result.filter((b) => !gone.includes(b.name)));
        for (const b of r.result) {
          if (!b.id) continue;
          if (ids.has(b.id)) { if (!names.has(b.name)) st.delete([map, b.name]); }            // an id is in one place: another tab renamed it
          else if (gone.includes(b.name)) st.put({ map: GONE, name: b.id, of: map, was: b.name });
          else if (names.has(b.name)) { b.name = free(all, b.name, true); all.push({ name: b.name }); st.put(b); }
        }
      };
    });
    if (chan) chan.postMessage(map);
  }
  // another tab changed a map's branches
  function watch(fn) { if (typeof BroadcastChannel === 'undefined') return; chan = new BroadcastChannel('surfcompare-branches'); chan.onmessage = (e) => fn(e.data); }

  const api = { make, find, free, choose, pair, beyond, list, write, watch, tx, range, uid, MAX, NAME, GONE };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.Branches = api;
})(typeof self !== 'undefined' ? self : this);

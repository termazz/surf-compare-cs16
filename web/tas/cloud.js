"use strict";
// cloud.js - the runs in a Steam account: every branch and every saved edit goes there as it changes, and comes back on any browser
// that signs in. The other side is server/runs.mjs. This browser's store (branches.js) stays the first place a run is written to: without
// an account, or offline, nothing else changes, and what waited is sent later. Never replaces edits that aren't in the account yet:
// a run changed here and on another device becomes two.
// The site uses its cookie. The editor on your own computer (127.0.0.1) signs in through the site and keeps a token.
/* global Branches */
const TasCloud = (() => {
  const LOCAL = ["127.0.0.1", "localhost"].includes(location.hostname), AT = LOCAL ? "https://tas.surfcompare.app" : "";
  const SENT = "\0sync", TEXT = "\0text", TOKEN = "te_cloud_token";
  const WAIT = 1500, AGAIN = 20e3;
  // state: off (no server here, or none reached), out (signed out), saved, saving, waiting (it couldn't be sent: why)
  const C = { state: "off", user: null, why: "", hooks: null, timer: 0, tries: 0, last: 0, verifier: null, left: 0, css: "", stats: false, edits: 0, ask: false };
  const chan = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("surfcompare-cloud");
  const get = (k) => { try { return localStorage.getItem(k) || ""; } catch { return ""; } };
  const set = (k, v) => { try { if (v) localStorage.setItem(k, v); else localStorage.removeItem(k); } catch { /* storage is off */ } };
  let memory = "";                                       // the token, when the browser keeps nothing
  const token = () => get(TOKEN) || memory;
  function be(state, why = "") { C.state = state; C.why = why; if (C.hooks) C.hooks.render(); }

  // ---------------------------------------------------------------- the server
  class Refused extends Error { constructor(status, x) { super((x && x.error) || "HTTP " + status); this.status = status; this.x = x || {}; } }
  async function call(method, path, body) {
    const headers = { "X-SC": "1" };
    if (LOCAL && token()) headers.Authorization = "Bearer " + token();
    if (body) headers["Content-Type"] = "application/json";
    const r = await fetch(AT + "/api/" + path, { method, headers, body: body && JSON.stringify(body), credentials: LOCAL ? "omit" : "same-origin", cache: "no-store", signal: AbortSignal.timeout(30e3) });
    const x = await r.json().catch(() => null);
    if (r.status === 401 && x) { C.user = null; C.css = ""; set(TOKEN, ""); memory = ""; be("out", "you were signed out: sign in again to go on saving online"); }
    if (!r.ok || !x) throw new Refused(r.status, x);
    return x;
  }
  // the CS:S maps are only for some accounts: the server gives those the key their files are under (app.js mapList). The map list waits
  // for the first answer, but not for long. On your own computer every map is in the list anyway
  const learn = (x) => { C.css = !LOCAL && x && x.user && /^[0-9a-f]{32}$/.test(x.css) ? x.css : ""; return x; };
  const first = LOCAL ? null : call("GET", "me").then(learn); let asked = first;
  if (first) first.catch(() => {});
  const cssKey = async () => { if (first) await Promise.race([first.catch(() => {}), new Promise((r) => setTimeout(r, 4000))]); return C.css; };
  const device = () => { let d = get("te_device"); if (!/^[0-9a-f-]{36}$/.test(d)) { d = C.device || (C.device = Branches.uid()); set("te_device", d); } return d; };

  // text <-> gzip, base64
  async function pack(text) {
    const b = new Uint8Array(await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
    let s = ""; for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192));
    return btoa(s);
  }
  const unpack = (code) => new Response(new Blob([Uint8Array.from(atob(code), (c) => c.charCodeAt(0))]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
  const url64 = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const digest = (text) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  const sha = async (text) => [...new Uint8Array(await digest(text))].map((b) => b.toString(16).padStart(2, "0")).join("");

  // ---------------------------------------------------------------- what this browser has
  const special = (map) => Branches.tx("readonly", (st) => st.getAll(Branches.range(map)));
  const put = (rec) => Branches.tx("readwrite", (st) => st.put(rec));
  const drop = (map, name) => Branches.tx("readwrite", (st) => st.delete([map, name]));
  // a run in the form both sides know -> {id, kind, map, rec, run}
  const ofBranch = (b) => ({ id: b.id, kind: "branch", map: b.map, rec: b, run: { name: b.name, base: b.base, fp: b.fp || "", ops: b.ops, time: b.time === undefined ? null : b.time, vs: b.vs || "", made: b.made || 0 } });
  const ofSave = (x) => ({ id: x.cid, kind: "save", map: x.map, rec: x, run: { name: x.name, base: x.script || "starter", fp: x.base || "", ops: x.ops, time: x.time === undefined ? null : x.time, vs: "", made: x.saved || 0 } });
  async function local() {
    const all = await Branches.tx("readonly", (st) => st.getAll());
    for (const map of new Set(all.filter((b) => b.map[0] !== "\0" && !b.id).map((b) => b.map))) await Branches.list(map);      // gives them ids
    const branches = (await Branches.tx("readonly", (st) => st.getAll())).filter((b) => b.map[0] !== "\0" && b.id).map(ofBranch);
    return branches.concat((await C.hooks.saves.all().catch(() => [])).map(ofSave));
  }
  const text = (it) => JSON.stringify([it.kind, it.map, it.run]);
  const same = (a, b) => a.base === b.base && a.vs === b.vs && a.ops.length === b.ops.length && JSON.stringify(a.ops) === JSON.stringify(b.ops);

  // the start scripts, as they were when a run was made on them: a run stays whole when the site's own changes, or isn't on this one
  const seen = new Set(), textKey = (map, base, fp) => `${map}/${base}/${fp}`;
  async function recall(map, base, fp) { return (await Branches.tx("readonly", (st) => st.get([TEXT, textKey(map, base, fp)]))) || null; }
  async function remember(map, base, fp) {
    const key = textKey(map, base, fp);
    if (seen.has(key)) return;
    seen.add(key);
    try { if (!(await recall(map, base, fp))) await startOf(map, base, fp); } catch { seen.delete(key); }
  }
  async function startOf(map, base, fp) {
    const had = await recall(map, base, fp); if (had) return had;
    const s = await C.hooks.startText(map, base).catch(() => null);
    if (!s || (fp && s.fp !== fp)) return null;            // it's another one now
    const rec = { map: TEXT, name: textKey(map, base, fp), sha: await sha(s.text), text: s.text, label: s.label || "" };
    await put(rec);
    return rec;
  }

  // ---------------------------------------------------------------- one round: what is new in the account, then what is new here
  const stateKey = (id) => `${C.user.id}/${id}`;
  const settled = (it, rev, h) => put({ map: SENT, name: stateKey(it.id), rev, sent: h });
  async function round(full) {
    const me = C.user.id, states = new Map((await special(SENT)).filter((s) => s.name.startsWith(me + "/")).map((s) => [s.name.slice(me.length + 1), s]));
    const unread = full ? await pull(states) : new Map();   // a run that can't be read holds up nothing else
    let stale = false;
    const here = await local(), ids = new Set(here.map((it) => it.id));
    for (const g of await special(Branches.GONE)) {
      const s = states.get(g.name);
      if (s && !ids.has(g.name)) {
        try { await call("DELETE", `runs/${g.name}?rev=${s.rev}`); await drop(SENT, stateKey(g.name)); }
        catch (e) { if (e.status === 409) stale = true; else if (e.status !== 404) throw e; await drop(SENT, stateKey(g.name)); }     // changed elsewhere since: it comes back
      }
      await drop(Branches.GONE, g.name);
    }
    const todo = [];
    for (const it of here) { if (unread.has(it.id)) continue; const h = await sha(text(it)), s = states.get(it.id); if (!s || s.sent !== h) todo.push([it, h, s ? s.rev : 0]); }
    C.left = todo.length;
    let refused = [...unread.values()][0] || "";
    for (const [it, h, rev] of todo) {
      try { await settled(it, (await send(it, rev)).rev, h); C.left--; }
      catch (e) {
        if (e.status === 409) stale = true;
        else if ([400, 413, 507].includes(e.status)) refused = `“${it.run.name}” (${it.map}): ${e.message}`;      // the others go on
        else throw e;
      }
      if (C.hooks) C.hooks.render();
    }
    if (refused) throw new Refused(507, { error: refused });
    return stale;
  }
  async function send(it, rev) {
    const start = await startOf(it.map, it.run.base, it.run.fp);
    const x = { rev, kind: it.kind, map: it.map, name: it.run.name, time: it.run.time, n: it.run.ops.length, text: start && start.sha, device: device(), body: await pack(JSON.stringify({ v: 1, ...it.run, label: start ? start.label : "" })) };
    try { return await call("PUT", "runs/" + it.id, x); }
    catch (e) {
      if (e.status !== 428 || !start) throw e;
      await call("PUT", "texts/" + start.sha, { body: await pack(start.text) });
      return call("PUT", "runs/" + it.id, x);
    }
  }
  // a run's body -> the run, checked: it goes into this browser's store
  async function open(x, map) {
    const r = JSON.parse(await unpack(x.body)), str = (v, n) => typeof v === "string" && v.length <= n;
    if (r.v !== 1) throw new Error("this run was saved by a newer version of the editor: reload the page");
    if (!str(r.name, 200) || !r.name || !str(r.base, 200) || !str(r.fp, 40) || !str(r.vs, 200) || !Array.isArray(r.ops) || r.ops.some((o) => !o || typeof o !== "object" || typeof o.op !== "string")
      || !(r.time === null || typeof r.time === "number") || typeof r.made !== "number") throw new Error("a run in the account can't be read");
    if (x.text && !(await recall(map, r.base, r.fp))) {
      const t = await unpack((await call("GET", "texts/" + x.text)).body);
      if (await sha(t) !== x.text) throw new Error("a start script in the account can't be read");
      await put({ map: TEXT, name: textKey(map, r.base, r.fp), sha: x.text, text: t, label: str(r.label, 200) ? r.label : "" });
    }
    return { name: r.name, base: r.base, fp: r.fp, ops: r.ops, time: r.time, vs: r.vs, made: r.made };
  }

  async function pull(states) {
    const heads = (await call("GET", "runs")).runs, here = new Map((await local()).map((it) => [it.id, it])), gone = new Map((await special(Branches.GONE)).map((g) => [g.name, g]));
    const known = new Set(heads.map((r) => r.id)), news = new Map(), tell = (map) => news.get(map) || news.set(map, { map, moves: [], taken: [], gone: [] }).get(map);
    for (const [id] of states) if (!known.has(id)) { await drop(SENT, stateKey(id)); states.delete(id); }          // no longer there at all: sent again
    const take = [], unread = new Map();
    for (const r of heads) {
      const it = here.get(r.id), s = states.get(r.id), clean = it && s && s.sent === await sha(text(it));
      if (r.deleted) {
        if (!it) continue;
        if (it.kind === "save") { if (clean) await C.hooks.saves.del(it.rec); else await C.hooks.saves.renew(it.rec); }
        else await gonebranch(it, clean, tell(it.map));
        await drop(SENT, stateKey(r.id)); states.delete(r.id);
      } else if (gone.has(r.id) && s && s.rev === r.rev) continue;                        // deleted here: that is sent next
      else if (it && s && s.rev === r.rev) continue;
      else {
        const x = await call("GET", "runs/" + r.id);
        try { take.push({ r, it, clean, run: await open(x, r.map) }); }
        catch (e) { if (e.status && e.status !== 404) throw e; unread.set(r.id, `“${r.name}” (${r.map}): ${e.message}`); }
      }
    }
    const renamed = new Map();                             // an A/B test goes by names (vs)
    take.sort((a, b) => !!a.run.vs - !!b.run.vs);
    for (const x of take) {
      const { r, it, run } = x, inAccount = text({ kind: r.kind, map: r.map, run });      // (a name taken here is changed below, and sent back)
      if (gone.has(r.id)) await drop(Branches.GONE, r.id);
      if (run.vs) run.vs = renamed.get(`${r.map}/${run.vs}`) || run.vs;
      if (r.kind === "save") { if (!it) await C.hooks.saves.add({ map: r.map, name: run.name, script: run.base, ops: run.ops, time: run.time, base: run.fp, saved: run.made, cid: r.id }); }
      else {
        const was = run.name; await store(x, tell(r.map));
        if (run.name !== was) renamed.set(`${r.map}/${was}`, run.name);
      }
      const s = { map: SENT, name: stateKey(r.id), rev: r.rev, sent: await sha(inAccount) }; await put(s); states.set(r.id, s);
    }
    for (const m of news.values()) if (m.moves.length || m.taken.length || m.gone.length) { if (chan) chan.postMessage(m); await C.hooks.adopt(m); }
    return unread;
  }
  // deleted on another device: it goes here too, unless it has edits the account hasn't seen
  async function gonebranch(it, clean, news) {
    await Branches.tx("readwrite", (st) => {
      const r = st.getAll(Branches.range(it.map));
      r.onsuccess = () => {
        const b = r.result.find((x) => x.id === it.id); if (!b) return;
        if (clean && text(ofBranch(b)) === text(it)) { st.delete([b.map, b.name]); news.gone.push(it.id); }
        else { b.id = Branches.uid(); st.put(b); news.moves.push({ from: it.id, id: b.id, name: b.name }); }
      };
    });
  }
  // a branch from the account into this browser. In one transaction: an edit made here meanwhile is seen
  async function store(x, news) {
    const { r, it, run } = x;
    await Branches.tx("readwrite", (st) => {
      const q = st.getAll(Branches.range(r.map));
      q.onsuccess = () => {
        let all = q.result; const mine = all.find((b) => b.id === r.id);
        const remove = (b) => { st.delete([b.map, b.name]); all = all.filter((y) => y !== b); };
        if (mine && !(x.clean && it && text(ofBranch(mine)) === text(it))) {
          if (same(ofBranch(mine).run, run)) { run.name = mine.name; return; }                    // both have the same
          remove(mine);                                    // changed on both sides: two runs from here on
          const fork = { ...mine, id: Branches.uid() };
          fork.name = Branches.free(all.concat({ name: run.name }), `${mine.name.slice(0, Branches.NAME - 20)} (this browser)`); all = all.concat(fork); st.put(fork);
          news.moves.push({ from: r.id, id: fork.id, name: fork.name, forked: true });
        } else if (mine) remove(mine);
        const there = all.find((b) => b.name === run.name);
        if (there && same(ofBranch(there).run, run)) { remove(there); news.moves.push({ from: there.id, id: r.id, name: run.name }); }      // the same run, from before the account
        else if (there) run.name = Branches.free(all, run.name, true);
        st.put({ map: r.map, name: run.name, base: run.base, fp: run.fp || undefined, ops: run.ops, time: run.time, vs: run.vs || undefined, made: run.made, id: r.id });
        news.taken.push(r.id);
      };
    });
  }

  // ---------------------------------------------------------------- when
  let running = null, want = 0;                            // want: 1 = send, 2 = also look what is new in the account
  function sync(full) {
    want = Math.max(want, full ? 2 : 1);
    if (!running) running = go().finally(() => { running = null; });
    return running;
  }
  const alone = (fn) => (navigator.locks ? navigator.locks.request("surfcompare-cloud", fn) : fn());        // one tab at a time
  async function go() {
    clearTimeout(C.timer); C.timer = 0;
    while (want && C.user) {
      let full = want === 2; want = 0;
      be("saving");
      try {
        for (let k = 0; ; k++) {
          const stale = await alone(() => (C.user ? round(full) : false));
          if (full) C.last = Date.now();
          if (!stale) break;
          if (k === 3) throw new Error("the account keeps changing");
          full = true;
        }
        C.tries = 0;
        if (C.user && !want) be("saved");
      } catch (e) {
        if (!C.user) return;                               // signed out meanwhile: said already
        be("waiting", e instanceof TypeError || e.name === "TimeoutError" ? "no connection to the account" : e.message);
        if (!C.timer) C.timer = setTimeout(() => sync(true), Math.min(300e3, 10e3 * 2 ** C.tries++));
        if (!want) return;
      }
    }
  }
  function changed() {                                     // something was written in this browser
    if (!C.user) return;
    if (C.state === "saved") be("saving");
    clearTimeout(C.timer); C.timer = setTimeout(() => sync(), WAIT);
  }
  async function look() {                                  // who is signed in here?
    if (LOCAL && !token()) { C.user = null; be("out"); return; }
    try {
      const ask = asked || call("GET", "me").then(learn); asked = null;
      const x = await ask, was = C.user;
      if (!("user" in x)) throw new Refused(404);
      C.user = x.user; C.stats = !!x.stats; if (x.user) C.ask = false; await C.hooks.maps();
      if (!x.user) { if (LOCAL) { set(TOKEN, ""); memory = ""; } be("out"); return; }
      if (!was && navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});      // the browser shouldn't clear it to make room
      await sync(true);
    } catch (e) {
      if (e.status === 401) return;                        // signed out: said already
      if (e.status === 404 || e.status === 405) { be("off"); return; }                       // no such server here
      be("waiting", "no connection to the account"); clearTimeout(C.timer); C.timer = setTimeout(look, 30e3);
    }
  }

  // ---------------------------------------------------------------- sign in and out
  // in a window of its own: the run stays open. On 127.0.0.1 the window comes back with a code (signed_in.html) that only this
  // page can use, since only it knows the verifier
  async function login() {
    let q = "";
    if (LOCAL) { C.verifier = url64(crypto.getRandomValues(new Uint8Array(32))); q = `?pc=${encodeURIComponent(location.origin)}&challenge=${url64(await digest(C.verifier))}`; }
    const w = window.open(AT + "/api/login" + q, "surfcompare_login", "popup,width=980,height=760");
    if (!w) throw new Error("the browser blocked the sign-in window: allow windows for this page and try again");
  }
  async function logout() { try { await call("POST", "logout"); } finally { left(); } }
  // the account and everything in it, for good. What is in this browser stays. Not while a round is sending (alone)
  async function erase() { clearTimeout(C.timer); C.timer = 0; await alone(() => call("DELETE", "me")); left(); }
  function left() { C.user = null; C.css = ""; set(TOKEN, ""); memory = ""; clearTimeout(C.timer); be("out"); C.hooks.maps(); if (chan) chan.postMessage({ login: false }); }
  async function heard(m) {
    if (!m || typeof m !== "object") return;
    if (m.code && C.verifier) {
      const verifier = C.verifier; C.verifier = null;
      try { const x = await call("POST", "token", { code: String(m.code), verifier }); memory = x.token; set(TOKEN, x.token); if (chan) chan.postMessage({ login: true }); await look(); }
      catch (e) { be("out", e.message); }
    } else if (m.login) { await look(); } else if (m.login === false) { C.user = null; C.css = ""; memory = ""; be("out"); C.hooks.maps(); } else if (m.map) await C.hooks.adopt(m);
  }

  // ---------------------------------------------------------------- how many use it, and the word to who isn't signed in
  // only on the site. Once a day this browser says that it opened the editor, and that it made an edit, and whether it's the first time. It remembers
  // the day itself, so nothing that tells browsers apart is sent (privacy.html). Not when the browser asks not to be tracked, nor for a script's browser
  const quiet = LOCAL || navigator.webdriver || navigator.globalPrivacyControl || navigator.doNotTrack === "1", counting = {};
  function count(what) {
    const key = "te_day_" + what, day = new Date().toISOString().slice(0, 10), was = get(key);
    if (quiet || was === day) return null;
    return counting[what] = counting[what] || (async () => {
      try {
        await first; set(key, was || "0"); if (!get(key)) return;                          // a browser that keeps nothing would count each time
        await call("POST", "visit", { what, first: !/^\d{4}-/.test(was) }); set(key, day);
      } catch { /* the next edit or visit tries again */ } finally { counting[what] = null; }
    })();
  }
  // an edit was made, and the run has n now. From ten on it's worth keeping
  function edited(n) { count("open"); count("edit"); if (++C.edits >= 3 && n >= 10) ask(); }
  const ASK = "te_ask_no", LATER = 30 * 86400e3;
  function ask() { if (!LOCAL && !C.ask && C.state === "out" && !(Date.now() - Number(get(ASK)) < LATER)) { C.ask = true; C.hooks.render(); } }
  function notNow() { C.ask = false; set(ASK, String(Date.now())); C.hooks.render(); }

  // ---------------------------------------------------------------- older versions
  async function versions(id, map) {
    const [mine, all] = await Promise.all([id ? call("GET", `runs/${id}/versions`).catch((e) => { if (e.status === 404) return { versions: [] }; throw e; }) : { versions: [] }, call("GET", "runs")]);
    return { versions: mine.versions, deleted: all.runs.filter((r) => r.deleted && r.size !== 0 && r.map === map) };
  }
  const version = async (id, rev, map) => open(await call("GET", rev === null ? "runs/" + id : `runs/${id}/versions/${rev}`), map);

  function init(hooks) {
    C.hooks = hooks;
    if (chan) chan.onmessage = (e) => heard(e.data);
    addEventListener("online", () => { if (C.user) sync(true); else if (C.state === "waiting") look(); });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") { if (C.user && C.timer) sync(); }
      else if (C.user && Date.now() - C.last > AGAIN) sync(true);
      else if (!C.user && C.state === "out" && !LOCAL) look();                             // signed in in another window
    });
    look(); count("open");
  }
  return { init, edited, ask, notNow, changed, remember, recall, login, logout, erase, versions, version, state: () => C, sync, cssKey };
})();

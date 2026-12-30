// files.js - where the page reads a map and what goes with it (models, sky, wads): a folder, or loose files. Everything
// stays in the browser: nothing is uploaded.
//
//   a source: {name, maps() -> [{name, time, file()}], find(path) -> File | null}
//   a .zip counts as the files in it: a map with its models and sky (deploy/publish.py packs them)
(function (root) {
  "use strict";
  const PRE = ["", "cstrike/", "cstrike_downloads/", "valve/"], base = p => p.split("/").pop().toLowerCase();

  // a folder the browser keeps open (Chrome, Edge): read again on every use, so a new compile is just there
  class Folder {
    constructor(handle) { this.h = handle; this.name = handle.name; this.index = null; }
    async dir(path) { let d = this.h; for (const p of path.split("/").filter(Boolean)) d = await d.getDirectoryHandle(p); return d; }
    async maps() {
      const out = [];
      for (const p of PRE.flatMap(x => [x, x + "maps/"])) {
        try {
          for await (const e of (await this.dir(p)).values()) if (e.kind === "file" && /\.bsp$/i.test(e.name))
            out.push({ name: e.name.slice(0, -4), time: (await e.getFile()).lastModified, file: () => e.getFile() });
        } catch (e) { if (e.name !== "NotFoundError") throw e; }
      }
      return out.sort((a, b) => b.time - a.time);
    }
    async find(path) {
      const cut = path.lastIndexOf("/");
      for (const p of PRE) try { return await (await (await this.dir(p + path.slice(0, Math.max(0, cut)))).getFileHandle(path.slice(cut + 1))).getFile(); } catch (e) { /* next */ }
      if (!this.index) {                       // by name anywhere near (a build folder keeps models in its own place)
        this.index = new Map();
        const walk = async (d, depth) => { for await (const e of d.values()) {
          if (e.kind === "file") { const k = e.name.toLowerCase(); if (/\.(mdl|bsp|tga|wad)$/.test(k) && !this.index.has(k)) this.index.set(k, e); }
          else if (depth < 3 && !/^(\.|backup|stale|node_modules)/.test(e.name)) sub.push([e, depth + 1]);
        } };
        const sub = [];
        await walk(this.h, 0);
        while (sub.length) await walk(...sub.shift());
      }
      const h = this.index.get(base(path));
      return h ? h.getFile() : null;
    }
  }

  // files picked or dropped (File objects, or handles where the browser gives them)
  class Loose {
    constructor(list, name) { this.list = list; this.name = name; }      // [{path, time, file()}]
    static from(files, name) { return new Loose([...files].map(f => ({ path: f.webkitRelativePath || f.name, time: f.lastModified, file: async () => f })), name); }
    async maps() {
      const all = this.list.filter(f => /\.bsp$/i.test(f.path));       // not the clip files a map refers to, nor old copies
      const own = all.filter(f => !/(^|\/)(models|clip|backup|stale)[^/]*\/|(^|\/)[a-z]?clip[^/]*$/i.test(f.path));
      return (own.length ? own : all)
        .map(f => ({ name: f.path.split("/").pop().slice(0, -4), time: f.time, file: f.file })).sort((a, b) => b.time - a.time);
    }
    async find(path) {
      const p = path.toLowerCase(), all = this.list.filter(f => base(f.path) === base(p));
      const f = all.find(x => x.path.toLowerCase().endsWith("/" + p)) || all[0];
      return f ? f.file() : null;
    }
  }

  // the files in a .zip, each unpacked when it is first asked for
  async function unzip(zip) {
    const buf = await zip.arrayBuffer(), v = new DataView(buf), u = new Uint8Array(buf), bad = () => new Error(`${zip.name} is not a .zip this page can read`);
    let e = buf.byteLength - 22;
    while (e >= 0 && v.getUint32(e, true) !== 0x06054b50) e--;
    if (e < 0) throw bad();
    const out = [];
    for (let n = v.getUint16(e + 10, true), p = v.getUint32(e + 16, true); n > 0; n--) {
      if (p + 46 > buf.byteLength || v.getUint32(p, true) !== 0x02014b50) throw bad();
      const how = v.getUint16(p + 10, true), size = v.getUint32(p + 20, true), len = v.getUint16(p + 28, true), at = v.getUint32(p + 42, true);
      const path = new TextDecoder().decode(u.subarray(p + 46, p + 46 + len));
      p += 46 + len + v.getUint16(p + 30, true) + v.getUint16(p + 32, true);
      if (path.endsWith("/")) continue;
      if ((how !== 0 && how !== 8) || at + 30 > buf.byteLength) throw bad();
      const from = at + 30 + v.getUint16(at + 26, true) + v.getUint16(at + 28, true), raw = new Blob([u.subarray(from, from + size)]);
      let got = null;
      out.push({ path, time: zip.lastModified, file: () => got = got || (async () =>
        new File([how ? await new Response(raw.stream().pipeThrough(new DecompressionStream("deflate-raw"))).blob() : raw], path.split("/").pop(), { lastModified: zip.lastModified }))() });
    }
    return out;
  }
  async function loose(files, name) {
    const all = [];
    for (const f of files) if (/\.zip$/i.test(f.name)) all.push(...await unzip(f)); else all.push(...Loose.from([f], "").list);
    return new Loose(all, name);
  }

  // maps this site holds behind a link: <folder>maps.json = [{name, time, files}], the files .zips
  class Linked {
    constructor(folder) { this.at = folder; this.name = "the link"; this.lists = true; this.got = new Map(); this.cur = null; }
    async get(f) {
      const r = await fetch(this.at + f).catch(() => null);
      if (!r || !r.ok) throw new Error(r && r.status === 404 ? "There are no maps at this link." : "The map could not be downloaded. Check the connection and try again.");
      return r;
    }
    async maps() {
      return (await (await this.get("maps.json")).json()).map(m => ({ name: m.name, time: m.time, file: async () => {
        if (!this.got.has(m.name)) this.got = new Map([[m.name, this.load(m)]]);        // one at a time: a big map takes memory
        try { this.cur = await this.got.get(m.name); } catch (e) { this.got.clear(); throw e; }
        return (await this.cur.maps())[0].file();
      } }));
    }
    async load(m) {
      return loose(await Promise.all(m.files.map(async f => new File([await (await this.get(f)).blob()], f.split("?")[0], { lastModified: m.time }))), "");
    }
    async find(path) { return this.cur ? this.cur.find(path) : null; }
  }

  async function dropped(dt) {                 // a drop -> a source: one folder, or files
    const items = [...dt.items].filter(i => i.kind === "file"), files = [...dt.files];
    if (items.length && items[0].getAsFileSystemHandle) {
      const hs = (await Promise.all(items.map(i => i.getAsFileSystemHandle()))).filter(Boolean);
      const dir = hs.find(h => h.kind === "directory");
      if (dir) return new Folder(dir);
      if (hs.some(h => /\.zip$/i.test(h.name))) return loose(await Promise.all(hs.map(h => h.getFile())), "");
      if (hs.length) return new Loose(await Promise.all(hs.map(async h => ({ path: h.name, time: (await h.getFile()).lastModified, file: () => h.getFile() }))), "");
    }
    return loose(files, "");
  }

  // the last folder, kept in the browser's own storage (a handle: the browser asks again before it opens)
  const db = () => new Promise((ok, no) => { const r = indexedDB.open("sc_play", 1); r.onupgradeneeded = () => r.result.createObjectStore("kv"); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
  const kv = async (mode, f) => { const d = await db(); try { return await new Promise((ok, no) => { const r = f(d.transaction("kv", mode).objectStore("kv")); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); }); } finally { d.close(); } };
  const remember = h => kv("readwrite", s => s.put(h, "folder")).catch(() => {});
  const last = () => kv("readonly", s => s.get("folder")).catch(() => null);

  const keep = (k, v) => kv("readwrite", s => s.put(v, k)), kept = k => kv("readonly", s => s.get(k));      // what is too big for localStorage

  root.PlayFiles = { Folder, Loose, Linked, loose, dropped, remember, last, keep, kept };
})(self);

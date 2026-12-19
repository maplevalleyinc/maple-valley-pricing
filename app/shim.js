// Stands in for the Claude page runtime: the same db / user / downloads / mcp calls the price list
// already makes, answered from the price book file in Dropbox (through window.mvp, set up by preload.js).
(function () {
  const api = window.mvp;
  const clone = o => o === undefined ? undefined : JSON.parse(JSON.stringify(o));
  const store = new Map();          // path -> data, for everything except backups (those are read on demand)
  const docSubs = new Map();        // path -> Set(listener)
  const colSubs = new Map();        // collection path -> Set(listener)
  let boot = null;

  const parentOf = path => { const i = path.lastIndexOf("/"); return i < 0 ? "" : path.slice(0, i); };
  const idOf = path => path.slice(path.lastIndexOf("/") + 1);
  const isBackup = path => path === "backups" || path.startsWith("backups/");
  const META = { fromCache: false, hasPendingWrites: false };

  function docSnap(path, data) {
    return { id: idOf(path), ref: { path }, exists: data !== undefined && data !== null, metadata: META, data: () => clone(data) };
  }
  function colDocs(col) {
    const out = [];
    for (const [p, d] of store) if (parentOf(p) === col && d !== null && d !== undefined) out.push(docSnap(p, d));
    return out;
  }
  function colSnap(col, changes) {
    const docs = colDocs(col);
    return { docs, empty: !docs.length, size: docs.length, metadata: META, docChanges: () => changes, forEach: f => docs.forEach(f) };
  }
  // tell every listener about changed paths: { path, before, after }
  function notify(list) {
    const byCol = new Map();
    for (const c of list) {
      const subs = docSubs.get(c.path);
      if (subs) for (const fn of [...subs]) { try { fn(docSnap(c.path, c.after)); } catch (e) { console.error(e); } }
      const col = parentOf(c.path);
      if (colSubs.has(col)) {
        const type = c.after == null ? "removed" : c.before == null ? "added" : "modified";
        if (!byCol.has(col)) byCol.set(col, []);
        byCol.get(col).push({ type, doc: docSnap(c.path, c.after == null ? c.before : c.after) });
      }
    }
    for (const [col, changes] of byCol) for (const fn of [...colSubs.get(col)]) { try { fn(colSnap(col, changes)); } catch (e) { console.error(e); } }
  }
  function applyLocal(path, data) {
    const before = store.get(path);
    if (data === null) store.delete(path); else store.set(path, clone(data));
    notify([{ path, before, after: data === null ? undefined : data }]);
  }

  async function ready() {
    if (!boot) boot = api.load().then(r => { for (const [p, d] of Object.entries(r.docs)) store.set(p, d); return r; });
    return boot;
  }

  const db = {
    doc(path) {
      return {
        path, id: idOf(path),
        async get() {
          await ready();
          if (isBackup(path)) return docSnap(path, await api.getBackupDoc(path));
          return docSnap(path, store.get(path));
        },
        async set(data) {
          await ready();
          data = clone(data);
          if (isBackup(path)) { await api.setBackupDoc(path, data); return; }
          applyLocal(path, data);
          await api.setDoc(path, data);
        },
        async delete() {
          await ready();
          if (isBackup(path)) { await api.setBackupDoc(path, null); return; }
          if (!store.has(path)) return;
          applyLocal(path, null);
          await api.setDoc(path, null);
        },
        onSnapshot(fn, err) {
          if (!docSubs.has(path)) docSubs.set(path, new Set());
          docSubs.get(path).add(fn);
          ready().then(() => fn(docSnap(path, store.get(path)))).catch(e => err && err(e));
          return () => { const s = docSubs.get(path); if (s) s.delete(fn); };
        },
      };
    },
    collection(col) {
      return {
        path: col,
        async get() { await ready(); return colSnap(col, colDocs(col).map(d => ({ type: "added", doc: d }))); },
        onSnapshot(fn, err) {
          if (!colSubs.has(col)) colSubs.set(col, new Set());
          colSubs.get(col).add(fn);
          ready().then(() => fn(colSnap(col, colDocs(col).map(d => ({ type: "added", doc: d }))))).catch(e => err && err(e));
          return () => { const s = colSubs.get(col); if (s) s.delete(fn); };
        },
      };
    },
  };

  // changes saved by the other computer (or brought in from a Dropbox conflicted copy)
  api.onExternal(msg => {
    const list = [];
    for (const c of msg.changes) {
      const before = store.get(c.path);
      if (JSON.stringify(before) === JSON.stringify(c.data)) continue;
      if (c.data === null) store.delete(c.path); else store.set(c.path, c.data);
      list.push({ path: c.path, before, after: c.data === null ? undefined : c.data });
    }
    if (list.length) {
      notify(list);
      if (list.every(c => c.path.startsWith("editing/"))) return;   // "who is editing" notes aren't price changes
      window.dispatchEvent(new CustomEvent("mvp-external", { detail: { who: msg.who, count: list.length, note: msg.note } }));
    }
  });
  api.onStatus(s => window.dispatchEvent(new CustomEvent("mvp-status", { detail: s })));

  const user = {
    async id() { return (await ready()).me.id; },
    async can() { return !(await ready()).readOnly; },     // the hidden copy Claude reads through can never change anything
    async me() { return { name: (await ready()).me.name }; },
    async profiles(ids) {
      const people = store.get("app/people") || {};
      const out = {};
      for (const id of ids) if (people[id]) out[id] = { name: people[id].name };
      return out;
    },
  };

  const downloads = {
    async save({ filename, data }) {
      const buf = new Uint8Array(await data.arrayBuffer());
      const r = await api.saveFile(filename, buf);
      if (!r || !r.ok) { const e = new Error("Not saved"); e.code = r && r.canceled ? "declined" : "error"; throw e; }
      return r;
    },
  };

  // the price list sends its Dropbox backup copies through the Dropbox connector; here they go straight
  // into the Dropbox folder on this computer
  const mcp = {
    async callTool(server, tool, args) {
      if (server !== "Dropbox") { const e = new Error("Not available"); e.code = "server_not_connected"; throw e; }
      try { return { payload: await api.dropbox(tool, args) }; }
      catch (err) { const e = new Error(err.message || "Dropbox folder error"); e.code = "tool_error"; throw e; }
    },
  };

  window.claude = {
    async use(name) {
      if (name === "db") { await ready(); return db; }
      if (name === "user") { await ready(); return user; }
      if (name === "downloads") return downloads;
      if (name === "mcp") return mcp;
      return null;
    },
  };
})();

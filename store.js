// The price book file in Dropbox: one JSON file that both computers read and write.
// Each document keeps the time it was last changed, so when the other computer has saved in the meantime
// the two sets of changes are merged document by document instead of one computer overwriting the other.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const APP = "Maple Valley Pricing App";
const DATA_DIR_NAME = "Pricing App Data - do not edit";
const FILE = "pricebook.json";
const BACKUP_DIR = "Backup copies";
const BROKEN_DIR = "Broken copies";
const CONFLICT_DIR = "Old conflicted copies";
const TOMBSTONE_DAYS = 60;

const sha = s => crypto.createHash("sha1").update(s).digest("hex");
const stamp = d => { const p = n => String(n).padStart(2, "0"); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`; };
let lastT = "";
function nowT() {            // never the same time twice from this computer
  let t = new Date().toISOString();
  if (t <= lastT) t = new Date(Date.parse(lastT) + 1).toISOString();
  lastT = t; return t;
}

function validBook(o) {
  if (!o || o.app !== APP || !o.docs || typeof o.docs !== "object" || Array.isArray(o.docs)) return false;
  for (const v of Object.values(o.docs)) if (!v || typeof v !== "object" || typeof v.t !== "string" || !("d" in v)) return false;
  const st = o.docs["pricing/settings"];
  if (!st || !st.d || typeof st.d !== "object") return false;
  return Object.entries(o.docs).some(([p, v]) => p.startsWith("woods/") && v.d);
}

// a backup made by the price list ("Back up" / Done editing) turned into price book documents
function bookFromBackup(b, who, whoId) {
  if (!b || !b.data || !b.data.settings || !b.data.woods || !b.data.customers) throw new Error("That file isn't a price book backup.");
  const t = nowT(), docs = {};
  const put = (p, d) => { docs[p] = { d, t, by: who }; };
  const eds = b.editions && b.editions.byId && b.editions.index ? b.editions : { index: null, byId: { base: b.data } };
  for (const [eid, d] of Object.entries(eds.byId)) {
    const P = p => eid === "base" ? p : `ed/${eid}/${p}`;
    if (d.settings) put(P("pricing/settings"), d.settings);
    put(P("pricing/posts"), d.posts || { woods: [], solid: [], hollow: [] });
    for (const [k, v] of Object.entries(d.woods || {})) put(P("woods/" + k), v);
    for (const [k, v] of Object.entries(d.customers || {})) put(P("customers/" + k), v);
  }
  if (eds.index) put("pricing/editions", eds.index);
  put("pricing/log", { entries: [{ at: new Date().toISOString(), who: whoId || null, text: `Price book started in the Windows app from the backup of ${new Date(b.at).toLocaleString("en-CA", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" })}` }] });
  const book = { app: APP, format: 1, savedAt: t, savedBy: who, docs };
  if (!validBook(book)) throw new Error("That backup doesn't have the costs and woods the price list needs.");
  return book;
}

function readJson(file) { return JSON.parse(fs.readFileSync(file, "utf8")); }
function writeAtomic(file, text) {
  const tmp = path.join(path.dirname(file), "." + path.basename(file) + ".saving");
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

class Store {
  constructor({ dataDir, me, lastGoodPath, onExternal, onStatus }) {
    Object.assign(this, { dataDir, me, lastGoodPath, onExternal, onStatus });
    this.file = path.join(dataDir, FILE);
    this.docs = {};            // path -> { d, t, by }
    this.dirty = new Set();
    this.lastHash = null; this.lastStat = null; this.timer = null; this.poller = null;
  }

  // ----- opening -----
  open() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    let book = null, warn = null;
    if (fs.existsSync(this.file)) {
      try { book = readJson(this.file); if (!validBook(book)) book = null; } catch (e) { book = null; }
      if (!book) {
        const kept = this.keepBroken();
        warn = `The price file in Dropbox had been changed outside the app and couldn't be read, so the app put back its last good copy. The changed file was kept in ${DATA_DIR_NAME} › ${BROKEN_DIR}${kept ? "" : " (if it could be moved)"}.`;
      }
    } else warn = "missing";
    if (!book) {
      let good = null;
      try { good = readJson(this.lastGoodPath); if (!validBook(good)) good = null; } catch (e) {}
      if (!good) throw new Error(warn === "missing" ? "NO_BOOK" : "BROKEN_NO_COPY");
      if (warn === "missing") warn = "The price file was missing from Dropbox, so the app put back its last copy from this computer.";
      book = good;
      this.docs = book.docs;
      this.write(true);
    } else {
      this.docs = book.docs;
      this.lastHash = sha(fs.readFileSync(this.file, "utf8"));
      this.noteDisk();
      this.keepLastGood();
    }
    this.ensurePerson();
    this.poller = setInterval(() => this.poll(), 1500);
    return warn;
  }
  close() { clearInterval(this.poller); this.flush(); }

  ensurePerson() {
    const cur = (this.docs["app/people"] || {}).d || {};
    if (!cur[this.me.id] || cur[this.me.id].name !== this.me.name) this.set("app/people", Object.assign({}, cur, { [this.me.id]: { name: this.me.name } }));
  }
  all() { const out = {}; for (const [p, v] of Object.entries(this.docs)) if (v.d !== null) out[p] = v.d; return out; }

  // ----- saving -----
  set(p, data) {
    this.docs[p] = { d: data === undefined ? null : data, t: nowT(), by: this.me.name };
    this.dirty.add(p);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), 300);
  }
  flush() {
    clearTimeout(this.timer); this.timer = null;
    if (!this.dirty.size) return;
    try { this.mergeDisk(); this.write(); }
    catch (e) {
      if (!this.errShown) this.onStatus({ kind: "error", message: "Couldn't save to the price file in Dropbox: " + (e.message || e) + ". The app keeps trying while it's open." });
      this.errShown = true; this.timer = setTimeout(() => this.flush(), 5000);
    }
  }
  write(force) {
    const cutoff = new Date(Date.now() - TOMBSTONE_DAYS * 864e5).toISOString();
    for (const [p, v] of Object.entries(this.docs)) if (v.d === null && v.t < cutoff) delete this.docs[p];
    const book = { app: APP, format: 1, savedAt: new Date().toISOString(), savedBy: this.me.name, docs: this.docs };
    const text = JSON.stringify(book);
    if (!force && !validBook(book)) throw new Error("the price book is missing its costs");
    writeAtomic(this.file, text);
    this.lastHash = sha(text); this.noteDisk();
    this.dirty.clear();
    if (this.errShown) { this.errShown = false; this.onStatus({ kind: "warn", message: "Saved to Dropbox again. All changes are in the price file." }); }
    this.keepLastGood(text);
    this.onStatus({ kind: "saved" });
  }
  keepLastGood(text) {
    try { writeAtomic(this.lastGoodPath, text || JSON.stringify({ app: APP, format: 1, docs: this.docs })); } catch (e) {}
  }
  noteDisk() { try { const s = fs.statSync(this.file); this.lastStat = s.mtimeMs + ":" + s.size; } catch (e) { this.lastStat = null; } }

  // take in what the other computer saved, except documents changed here and not yet saved
  mergeDisk(book) {
    if (!book) {
      if (!fs.existsSync(this.file)) return [];
      const text = fs.readFileSync(this.file, "utf8");
      if (sha(text) === this.lastHash) return [];
      try { book = JSON.parse(text); } catch (e) { return []; }
      if (!validBook(book)) return [];
    }
    const changes = [];
    for (const [p, v] of Object.entries(book.docs)) {
      if (this.dirty.has(p)) continue;
      const mine = this.docs[p];
      if (!mine || mine.t !== v.t) { this.docs[p] = v; changes.push({ path: p, data: v.d }); }
    }
    if (changes.length) this.onExternal({ changes, who: book.savedBy && book.savedBy !== this.me.name ? book.savedBy : null });
    return changes;
  }

  // ----- watching the file for the other computer's saves -----
  poll() {
    try { this.pollConflicts(); } catch (e) {}
    let st; try { const s = fs.statSync(this.file); st = s.mtimeMs + ":" + s.size; } catch (e) { st = null; }
    if (st === this.lastStat) return;
    if (st === null) {                       // the file was deleted or moved away: put it back
      this.lastStat = null;
      try { this.write(); this.onStatus({ kind: "warn", message: "The price file had been removed from Dropbox, so the app put it back." }); } catch (e) {}
      return;
    }
    let text; try { text = fs.readFileSync(this.file, "utf8"); } catch (e) { return; }
    if (sha(text) === this.lastHash) { this.lastStat = st; return; }
    let book = null; try { book = JSON.parse(text); } catch (e) {}
    if (!book || !validBook(book)) {
      // give Dropbox a moment in case it is still putting the file in place, then treat it as broken
      if (!this.badSince) { this.badSince = Date.now(); return; }
      if (Date.now() - this.badSince < 4000) return;
      this.badSince = null;
      this.keepBroken();
      try { this.write(); } catch (e) {}
      this.onStatus({ kind: "warn", message: `The price file in Dropbox was changed outside the app and couldn't be read. The app put back the last good copy and kept the changed file in ${DATA_DIR_NAME} › ${BROKEN_DIR}.` });
      return;
    }
    this.badSince = null;
    this.lastStat = st; this.lastHash = sha(text);
    this.mergeDisk(book);
    this.keepLastGood();
  }
  keepBroken() {
    try {
      const dir = path.join(this.dataDir, BROKEN_DIR); fs.mkdirSync(dir, { recursive: true });
      fs.renameSync(this.file, path.join(dir, `pricebook broken ${stamp(new Date())}.json`));
      return true;
    } catch (e) { return false; }
  }
  // Dropbox makes "pricebook (Sam's conflicted copy ...).json" when both computers save at the same moment:
  // take any newer documents from it, then move it out of the way
  pollConflicts() {
    for (const name of fs.readdirSync(this.dataDir)) {
      if (!/^pricebook.*conflict.*\.json$/i.test(name)) continue;
      const full = path.join(this.dataDir, name);
      let book = null; try { book = readJson(full); } catch (e) {}
      let changed = [];
      if (book && validBook(book)) {
        for (const [p, v] of Object.entries(book.docs)) {
          const mine = this.docs[p];
          if (!this.dirty.has(p) && (!mine || v.t > mine.t)) { this.docs[p] = v; changed.push({ path: p, data: v.d }); }
        }
      }
      const dir = path.join(this.dataDir, CONFLICT_DIR); fs.mkdirSync(dir, { recursive: true });
      try { fs.renameSync(full, path.join(dir, name)); } catch (e) {}
      if (changed.length) {
        this.onExternal({ changes: changed, note: "Both computers saved at the same moment. The app combined the two, keeping the newest change to each list." });
        for (const c of changed) this.dirty.add(c.path);
        this.flush();
      }
    }
  }

  // ----- backups: each one in its own file, so the price book file stays small -----
  backupFile(p) { const id = p.split("/")[1]; return path.join(this.dataDir, BACKUP_DIR, id.replace(/[^A-Za-z0-9_-]/g, "_") + ".json"); }
  getBackup(p) { try { return readJson(this.backupFile(p)).docs[p] ?? null; } catch (e) { return null; } }
  setBackup(p, data) {
    const f = this.backupFile(p);
    let b = { app: APP + " backup", docs: {} };
    try { b = readJson(f); } catch (e) {}
    if (data === null) delete b.docs[p]; else b.docs[p] = data;
    if (!Object.keys(b.docs).length) { try { fs.unlinkSync(f); } catch (e) {} return; }
    fs.mkdirSync(path.dirname(f), { recursive: true });
    writeAtomic(f, JSON.stringify(b));
  }
}

module.exports = { Store, bookFromBackup, validBook, APP, DATA_DIR_NAME, FILE, stamp };

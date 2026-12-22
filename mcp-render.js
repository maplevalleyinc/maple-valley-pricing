// A hidden, read-only copy of Maple Valley Pricing that Claude's price reader (mcp.js) starts.
// It reads the price file in Dropbox, lets the program work out every list exactly as it shows them,
// writes the lists to a file for the reader, and quits. Nothing is ever saved back to the price file.
//   Maple Valley Pricing.exe --mcp-render <request.json> <result.json>
const { app, BrowserWindow, ipcMain } = require("electron");
const fs = require("fs");
const path = require("path");
const { DATA_DIR_NAME, FILE, validBook } = require("./store");

module.exports = function render() {
  const i = process.argv.indexOf("--mcp-render");
  const reqFile = process.argv[i + 1], outFile = process.argv[i + 2];
  const finish = obj => { try { fs.writeFileSync(outFile, JSON.stringify(obj)); } catch (e) {} app.exit(0); };
  let req = {};
  try { req = JSON.parse(fs.readFileSync(reqFile, "utf8")); } catch (e) {}

  const realData = process.env.MVP_USERDATA || path.join(app.getPath("appData"), "Maple Valley Pricing");
  app.setPath("userData", path.join(app.getPath("temp"), "Maple Valley Pricing - Claude reader"));
  app.disableHardwareAcceleration();
  setTimeout(() => finish({ error: "The price list took too long to open." }), 60000);

  // the price book, read only
  let cfg = null, book = null, source = null;
  try { cfg = JSON.parse(fs.readFileSync(path.join(realData, "config.json"), "utf8")); } catch (e) {}
  if (!cfg || !cfg.folder) return finish({ error: "Maple Valley Pricing isn't set up on this computer yet. Open the program once and pick the 2Pricelists folder." });
  const file = path.join(cfg.folder, DATA_DIR_NAME, FILE);
  try { book = JSON.parse(fs.readFileSync(file, "utf8")); if (!validBook(book)) book = null; else source = file; } catch (e) { book = null; }
  if (!book) {
    try { const b = JSON.parse(fs.readFileSync(path.join(realData, "last-good-pricebook.json"), "utf8")); if (validBook(b)) { book = b; source = "last good copy on this computer"; } } catch (e) {}
  }
  if (!book) return finish({ error: "Can't read the price file in Dropbox (" + file + ")." });
  const docs = {};
  for (const [p, v] of Object.entries(book.docs || {})) if (v && v.d !== null && v.d !== undefined) docs[p] = v.d;

  // everything the page asks for: reads answered, writes ignored
  ipcMain.handle("store:load", () => ({ docs, me: { id: "claude-reader", name: "Claude" }, readOnly: true }));
  for (const ch of ["store:set", "backup:set"]) ipcMain.handle(ch, () => true);
  for (const ch of ["backup:get", "file:save", "dropbox:tool", "update:install"]) ipcMain.handle(ch, () => null);

  app.whenReady().then(async () => {
    const win = new BrowserWindow({ show: false, width: 1400, height: 1000,
      webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, sandbox: true, backgroundThrottling: false } });
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", e => e.preventDefault());
    try {
      await win.loadFile(path.join(__dirname, "app", "index.html"));
      const out = JSON.parse(await win.webContents.executeJavaScript(`(${pageReader})(${JSON.stringify(String(req.edition || "current"))})`, true));
      out.savedAt = book.savedAt || null; out.savedBy = book.savedBy || null; out.source = source;
      finish(out);
    } catch (e) { finish({ error: "Couldn't work out the price lists: " + ((e && e.message) || e) }); }
  });
};

// runs inside the hidden page: turn every list of one edition into plain text tables
function pageReader(want) {
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const loaded = async () => { for (let i = 0; i < 300 && !(S.edStarted && ready()); i++) await wait(100); if (!ready()) throw new Error("the price book didn't load"); };
  const cell = c => c.lines.join(" ").replace(/\|/g, "/").trim();
  const toText = blocks => blocks.map(b => {
    if (b.t === "h1") return "# " + b.text;
    if (b.t === "h2") return "## " + b.text;
    if (b.t === "p") return b.lines.join("\n");
    if (b.t === "table") {
      const n = Math.max(1, ...b.head.concat(b.body).filter(Array.isArray).map(r => r.length));
      const row = r => Array.isArray(r) ? "| " + r.map(cell).join(" | ") + " |"
        : "| **" + String(r.band || r.text || "").replace(/\|/g, "/") + "** |" + " |".repeat(n - 1);   // a band across the table, e.g. Hollow Posts
      const rows = b.head.concat(b.body).map(row);
      if (!rows.length) return "";
      rows.splice(b.head.length ? 1 : 0, 0, "|" + " --- |".repeat(n));
      return rows.join("\n");
    }
    return "";
  }).filter(Boolean).join("\n\n");
  return (async () => {
    await loaded();
    const w = String(want || "current").trim().toLowerCase();
    const list = edIndex().list;
    const target = w === "current" ? curId() : w === "draft" ? draftId()
      : (list.find(e => e.id.toLowerCase() === w || String(e.label || "").toLowerCase() === w) || {}).id;
    const editions = edOrder().map(e => ({ label: e.label || edLabel(e.id), status: e.status }));
    if (!target) return JSON.stringify({ editions, error: w === "draft" ? "There is no draft right now." : `There's no edition called "${want}".` });
    if (target !== S.ed) { S.ed = target; subscribeEd(); await wait(50); await loaded(); }
    await wait(300);
    const lists = [["costs", "Costs"], ["panels", "Panels"], ["posts", "Posts"]].concat(custSorted().map(c => [c.key, c.name, true]));
    const out = [];
    for (const [key, name, customer] of lists) {
      S.tab = key; render(); await wait(60);
      document.querySelectorAll("#main section.card").forEach(n => {     // leave out the program's housekeeping cards
        const h = n.querySelector("h2"); if (h && /^(recent changes|editions|backups|quick quote|email list)\b/i.test(h.textContent.trim())) n.setAttribute("hidden", "");
      });
      out.push({ key, name, customer: !!customer, text: toText(key === "posts" ? postsBlocks() : pdfBlocks(false)) });
    }
    const e = edInfo(target) || {};
    return JSON.stringify({ editions, edition: { label: edLabel(target), status: e.status || "current" }, lists: out });
  })();
}

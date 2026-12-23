const { app, BrowserWindow, ipcMain, dialog, shell, Menu } = require("electron");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { Store, bookFromBackup, validBook, DATA_DIR_NAME, FILE } = require("./store");
const { createUpdater } = require("./updater");
const claude = require("./claude-connect");

// Claude's read-only price reader starts a hidden copy of the program with --mcp-render: it only reads the price file
if (process.argv.includes("--mcp-render")) { require("./mcp-render.js")(); return; }

app.setAppUserModelId("ca.maplevalleyinc.pricing");
if (!app.requestSingleInstanceLock()) { app.quit(); }

const CONFIG = () => path.join(app.getPath("userData"), "config.json");
const LAST_GOOD = () => path.join(app.getPath("userData"), "last-good-pricebook.json");
let cfg = null, store = null, mainWin = null, setupWin = null, setupNote = "";
const updater = createUpdater({ repo: "maplevalleyinc/maple-valley-pricing", program: "price-lists", title: "Price Lists", onStatus: s => { if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send("update:status", s); } });

const isDir = p => { try { return fs.statSync(p).isDirectory(); } catch (e) { return false; } };
const inside = (p, root) => { const r = path.relative(path.resolve(root), path.resolve(p)); return r === "" || (!r.startsWith("..") && !path.isAbsolute(r)); };
const slugId = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "me";
function readCfg() { try { return JSON.parse(fs.readFileSync(CONFIG(), "utf8")); } catch (e) { return null; } }
function writeCfg(c) { fs.mkdirSync(path.dirname(CONFIG()), { recursive: true }); fs.writeFileSync(CONFIG(), JSON.stringify(c, null, 1)); }

// ---------- finding the 2Pricelists folder in Dropbox on this computer ----------
function dropboxRoots() {
  const roots = new Set();
  for (const base of [process.env.LOCALAPPDATA, process.env.APPDATA].filter(Boolean)) {
    try {
      const info = JSON.parse(fs.readFileSync(path.join(base, "Dropbox", "info.json"), "utf8"));
      for (const v of Object.values(info)) if (v && v.path) roots.add(v.path);
    } catch (e) {}
  }
  const home = os.homedir();
  try { for (const n of fs.readdirSync(home)) if (/dropbox/i.test(n)) roots.add(path.join(home, n)); } catch (e) {}
  for (const d of ["C:\\Dropbox", "D:\\Dropbox", "E:\\Dropbox"]) roots.add(d);
  return [...roots].filter(isDir);
}
function findPricelists() {
  for (const r of dropboxRoots()) {
    const cands = [path.join(r, "Maple Valley Inc", "2Pricelists")];
    try { for (const n of fs.readdirSync(r)) cands.push(path.join(r, n, "Maple Valley Inc", "2Pricelists")); } catch (e) {}
    for (const c of cands) if (isDir(c)) return c;
  }
  return null;
}
function newestBackup(folder) {
  const dir = path.join(folder, "Backups");
  let names = [];
  try { names = fs.readdirSync(dir).filter(n => /^Pricing backup .+\.json$/i.test(n)).sort().reverse(); } catch (e) {}
  for (const n of names) {
    try { const b = JSON.parse(fs.readFileSync(path.join(dir, n), "utf8")); bookFromBackup(b, "check"); return { path: path.join(dir, n), name: n, at: b.at }; } catch (e) {}
  }
  return null;
}
function checkFolder(folder) {
  if (!folder || !isDir(folder)) return { ok: false };
  const file = path.join(folder, DATA_DIR_NAME, FILE);
  let book = null;
  try { const b = JSON.parse(fs.readFileSync(file, "utf8")); if (validBook(b)) book = { savedBy: b.savedBy, savedAt: b.savedAt }; } catch (e) {}
  return { ok: true, folder, hasBook: !!book, book, backup: book ? null : newestBackup(folder), looksRight: /2pricelists$/i.test(folder) };
}

// ---------- windows ----------
function openSetup(note) {
  setupNote = note || "";
  if (setupWin) { setupWin.focus(); return; }
  setupWin = new BrowserWindow({ width: 640, height: 640, resizable: true, title: "Set up Price Lists", icon: path.join(__dirname, "build", "icon.png"),
    autoHideMenuBar: true, webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, sandbox: true } });
  setupWin.loadFile(path.join(__dirname, "app", "setup.html"));
  const w = setupWin;
  w.on("closed", () => { if (setupWin === w) setupWin = null; if (!mainWin && !setupWin) app.quit(); });
}
function startMain() {
  cfg = readCfg();
  if (!cfg || !cfg.folder || !isDir(cfg.folder)) return openSetup(cfg ? "The 2Pricelists folder wasn't found where it used to be. Pick it again." : "");
  const send = (ch, msg) => { if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send(ch, msg); };
  store = new Store({ dataDir: path.join(cfg.folder, DATA_DIR_NAME), me: { id: cfg.id, name: cfg.name }, lastGoodPath: LAST_GOOD(),
    onExternal: m => send("store:external", m), onStatus: m => send("store:status", m) });
  let warn = null;
  try { warn = store.open(); }
  catch (e) { store = null; return openSetup("There's no price book in that folder yet. Choose where to start it from."); }
  mainWin = new BrowserWindow({ width: 1360, height: 900, show: false, title: "Price Lists", icon: path.join(__dirname, "build", "icon.png"),
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, sandbox: true } });
  mainWin.maximize(); mainWin.show();
  mainWin.loadFile(path.join(__dirname, "app", "index.html"));
  mainWin.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url)) shell.openExternal(url); return { action: "deny" }; });
  mainWin.webContents.on("will-navigate", (e, url) => { if (!url.startsWith("file:")) { e.preventDefault(); if (/^https?:/.test(url)) shell.openExternal(url); } });
  if (warn) mainWin.webContents.once("did-finish-load", () => setTimeout(() => send("store:status", { kind: "warn", message: warn }), 1500));
  // closing: finish any typing that hasn't been saved yet (saves wait for a short pause in typing)
  let closingOk = false;
  mainWin.on("close", e => {
    if (closingOk) return;
    e.preventDefault();
    const w = mainWin, done = () => { if (closingOk) return; closingOk = true; if (store) store.flush(); if (!w.isDestroyed()) w.close(); };
    setTimeout(done, 4000);
    w.webContents.executeJavaScript(`(async () => { try { document.activeElement && document.activeElement.blur && document.activeElement.blur(); if (typeof flushAll === "function") await flushAll(); } catch (e) {} })()`, true)
      .then(() => setTimeout(done, 400), done);
  });
  mainWin.on("closed", () => { mainWin = null; });
  buildMenu();
  if (!claudeChecked) { claudeChecked = true; setTimeout(claudeCheck, 4000); }
}

// ----- Claude's read-only connection -----
let claudeChecked = false;
const canConnectClaude = () => process.platform === "win32" && app.isPackaged;
const RESTART_CLAUDE = "Now quit Claude completely and open it again: right-click the Claude icon by the clock (bottom right) and choose Quit, then open Claude.\n\n"
  + "After that you can ask Claude things like \"What's the Wormy 5/4 panel price?\" or \"What does Nithcraft pay for a Belmont in cherry?\"";
function claudeCheck() {
  if (!canConnectClaude() || !cfg) return;
  try { claude.connect(app, { onlyIfPresent: true }); } catch (e) {}          // keep the connection pointing at this version
  if (cfg.claudeAsked || !claude.hasClaude() || claude.isConnected()) return;
  cfg.claudeAsked = true; writeCfg(cfg);
  const r = dialog.showMessageBoxSync(mainWin, { type: "question", title: "Let Claude read the price lists?", buttons: ["Connect Claude", "Not now"], defaultId: 0, cancelId: 1,
    message: "Let Claude read the price lists?",
    detail: "The Claude app on this computer will be able to look up prices for you, even when this program is closed.\n\nClaude can only READ the prices. It can never change a price.\n\nYou can turn this off any time under Help › Claude can read the prices." });
  if (r === 0) connectClaude();
}
function connectClaude() {
  const r = claude.connect(app);
  if (!r.done) return dialog.showMessageBox(mainWin, { type: "warning", title: "Claude", message: "Couldn't connect Claude.", detail: r.problems.join("\n") || "The Claude desktop app's settings weren't found on this computer." });
  dialog.showMessageBox(mainWin, { type: "info", title: "Claude", message: "Claude can now read the price lists (read only).", detail: RESTART_CLAUDE });
}
async function claudeMenu() {
  if (!canConnectClaude()) return dialog.showMessageBox(mainWin, { type: "info", title: "Claude", message: "This only works in the installed program on Windows." });
  const on = claude.isConnected();
  const r = await dialog.showMessageBox(mainWin, { type: "question", title: "Claude",
    message: on ? "Claude can read the price lists on this computer." : "Claude can't read the price lists on this computer yet.",
    detail: "When it's on, the Claude app on this computer can look up prices, even when this program is closed. Claude can only read the prices; it can never change one.",
    buttons: on ? ["Keep it on", "Turn it off"] : ["Connect Claude", "Cancel"], defaultId: 0, cancelId: on ? 0 : 1 });
  if (!on && r.response === 0) connectClaude();
  if (on && r.response === 1) { claude.disconnect(); dialog.showMessageBox(mainWin, { type: "info", title: "Claude", message: "Claude can no longer read the price lists.", detail: "Quit Claude and open it again to finish." }); }
}
function buildMenu() {
  const tpl = [
    { label: "Price book", submenu: [
      { label: "Open the price book folder", click: () => cfg && shell.openPath(path.join(cfg.folder, DATA_DIR_NAME)) },
      { label: "Open the Backups folder", click: () => cfg && shell.openPath(path.join(cfg.folder, "Backups")) },
      { type: "separator" },
      { label: "Change name or folder…", click: () => { if (store) store.flush(); openSetup("Change who you are or which 2Pricelists folder the app uses."); } },
      { type: "separator" },
      { label: "Reload", accelerator: "F5", click: () => { if (store) store.flush(); mainWin && mainWin.reload(); } },
      { role: "quit", label: "Close" },
    ] },
    { label: "Edit", submenu: [{ role: "undo", label: "Undo" }, { role: "redo", label: "Redo" }, { type: "separator" }, { role: "cut", label: "Cut" }, { role: "copy", label: "Copy" }, { role: "paste", label: "Paste" }, { role: "selectAll", label: "Select all" }] },
    { label: "View", submenu: [{ role: "zoomIn", label: "Bigger" }, { role: "zoomOut", label: "Smaller" }, { role: "resetZoom", label: "Normal size" }, { type: "separator" }, { role: "togglefullscreen" }, { role: "toggleDevTools", visible: false }] },
    { label: "Help", submenu: [{ label: "Check for updates…", click: () => updater.check(true) }, { label: "Update key…", click: () => updater.openKeyWindow(mainWin) }, { label: "Claude can read the prices…", click: claudeMenu }, { label: "About Price Lists", click: () => dialog.showMessageBox(mainWin, { type: "info", title: "Price Lists",
      message: `Price Lists ${app.getVersion()}`, detail: `Signed in as ${cfg ? cfg.name : "—"}.\nPrice book: ${cfg ? path.join(cfg.folder, DATA_DIR_NAME, FILE) : "—"}` }) }] },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(tpl));
}

// ---------- price book ----------
ipcMain.handle("update:install", () => updater.install());
ipcMain.handle("store:load", () => ({ docs: store ? store.all() : {}, me: cfg ? { id: cfg.id, name: cfg.name } : { id: "me", name: "Me" } }));
ipcMain.handle("store:set", (_e, p, data) => { if (store) store.set(String(p), data); return true; });
ipcMain.handle("backup:get", (_e, p) => store ? store.getBackup(String(p)) : null);
ipcMain.handle("backup:set", (_e, p, data) => { if (store) store.setBackup(String(p), data); return true; });

// Save a PDF or backup file: ask where, then open PDFs so they can be printed
// This person's company (name, phone, email) for the top of their printed lists, from company-headers.json in Dropbox
ipcMain.handle("company:get", () => {
  if (!cfg) return null;
  const keep = path.join(app.getPath("userData"), "company.json"), first = String(cfg.name || "").trim().split(/\s+/)[0].toLowerCase();
  try {
    const all = JSON.parse(fs.readFileSync(path.join(cfg.folder, DATA_DIR_NAME, "company-headers.json"), "utf8").replace(/^\uFEFF/, ""));
    const c = all[cfg.id] || all[first];
    if (c && c.name) { try { fs.writeFileSync(keep, JSON.stringify({ first, c })); } catch (e) {} return c; }
  } catch (e) {}
  try { const k = JSON.parse(fs.readFileSync(keep, "utf8")); if (k.first === first) return k.c; } catch (e) {}
  return null;
});

// Email: write the list's PDF to a temp folder, then have Outlook (the program on this PC) open a new email
// with it attached. Nothing is sent: the person checks it and presses Send.
ipcMain.handle("mail:outlook", async (_e, m) => {
  const dir = path.join(app.getPath("temp"), "Maple Valley price lists");
  fs.mkdirSync(dir, { recursive: true });
  try { for (const f of fs.readdirSync(dir)) if (Date.now() - fs.statSync(path.join(dir, f)).mtimeMs > 7 * 864e5) fs.unlinkSync(path.join(dir, f)); } catch (e) {}
  const files = (m.files || [{ filename: m.filename, data: m.data }]).map(f => {
    const name = String(f.filename || "Price list.pdf").replace(/[\\/:*?"<>|]+/g, " ").trim() || "Price list.pdf";
    const file = path.join(dir, name);
    fs.writeFileSync(file, Buffer.from(f.data || []));
    return file;
  });
  const file = files[0];
  const html = String(m.body || "").split("\n").map(l => l.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;") || "&nbsp;")
    .map(l => `<p style="margin:0">${l}</p>`).join("");
  const job = path.join(dir, "email-" + Date.now() + ".json"), ps1 = path.join(dir, "open-in-outlook.ps1");
  fs.writeFileSync(job, JSON.stringify({ to: m.to || "", cc: m.cc || "", bcc: m.bcc || "", subject: m.subject || "", html, files }), "utf8");
  fs.writeFileSync(ps1, [
    "param([string]$j)",
    "$ErrorActionPreference = 'Stop'",
    "$d = Get-Content -Raw -Encoding UTF8 -LiteralPath $j | ConvertFrom-Json",
    "$o = New-Object -ComObject Outlook.Application",
    "$m = $o.CreateItem(0)",
    "$m.To = $d.to",
    "if ($d.cc) { $m.CC = $d.cc }",
    "if ($d.bcc) { $m.BCC = $d.bcc }",
    "$m.Subject = $d.subject",
    "foreach ($f in @($d.files)) { [void]$m.Attachments.Add([string]$f) }",
    "$m.Display()",                                            // Display first so Outlook adds your signature
    "$h = [string]$m.HTMLBody",
    "$i = $h.IndexOf('<body')",
    "if ($i -ge 0) { $k = $h.IndexOf('>', $i); $m.HTMLBody = $h.Insert($k + 1, [string]$d.html) } else { $m.HTMLBody = [string]$d.html + $h }",
    "try { $m.GetInspector.Activate() } catch {}",
  ].join("\r\n"), "utf8");
  const result = await new Promise(resolve => {
    if (process.platform !== "win32") return resolve({ ok: false, error: "Outlook only works on Windows." });
    const { execFile } = require("child_process");
    execFile("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-STA", "-File", ps1, "-j", job], { windowsHide: true, timeout: 60000 },
      (err, _out, stderr) => resolve(err ? { ok: false, error: String(stderr || err.message).trim().split("\n")[0].slice(0, 200) } : { ok: true }));
  });
  try { fs.unlinkSync(job); } catch (e) {}
  if (result.ok) return result;
  // Outlook couldn't be driven (e.g. the "new Outlook" app): start a plain email and show the PDF so it can be dragged in
  const q = [["cc", m.cc], ["bcc", m.bcc], ["subject", m.subject], ["body", m.body]].filter(([, v]) => v).map(([k, v]) => k + "=" + encodeURIComponent(v)).join("&");
  try { await shell.openExternal("mailto:" + encodeURIComponent(m.to || "") + (q ? "?" + q : "")); shell.showItemInFolder(file); return { ok: false, fallback: true, error: result.error }; }
  catch (e) { return result; }
});

// Read the members of an Outlook contact group (e.g. "Customers- Weekly") from the Contacts folders on this PC
ipcMain.handle("mail:outlookGroup", async (_e, name) => {
  if (process.platform !== "win32") return { ok: false, error: "Outlook only works on Windows." };
  const dir = path.join(app.getPath("temp"), "Maple Valley price lists");
  fs.mkdirSync(dir, { recursive: true });
  const stamp = Date.now(), job = path.join(dir, "group-" + stamp + ".json"), out = path.join(dir, "group-" + stamp + ".out.json"), ps1 = path.join(dir, "read-outlook-group.ps1");
  fs.writeFileSync(job, JSON.stringify({ name: String(name || ""), out }), "utf8");
  fs.writeFileSync(ps1, [
    "param([string]$j)",
    "$ErrorActionPreference = 'Stop'",
    "$d = Get-Content -Raw -Encoding UTF8 -LiteralPath $j | ConvertFrom-Json",
    "$o = New-Object -ComObject Outlook.Application",
    "$ns = $o.GetNamespace('MAPI')",
    "function Find-Group($folder) {",
    "  foreach ($it in $folder.Items) { if ($it.Class -eq 69 -and $it.DLName -eq $d.name) { return $it } }",
    "  foreach ($sub in $folder.Folders) { $g = Find-Group $sub; if ($g) { return $g } }",
    "  return $null",
    "}",
    "$g = Find-Group ($ns.GetDefaultFolder(10))",
    "if (-not $g) { throw ('No contact group called ' + $d.name) }",
    "$people = @()",
    "for ($i = 1; $i -le $g.MemberCount; $i++) {",
    "  $m = $g.GetMember($i); $a = [string]$m.Address",
    "  try { if ($m.AddressEntry.Type -eq 'EX') { $a = [string]$m.AddressEntry.GetExchangeUser().PrimarySmtpAddress } } catch {}",
    "  $people += [pscustomobject]@{ name = [string]$m.Name; email = $a }",
    "}",
    "ConvertTo-Json -InputObject @($people) -Compress | Out-File -Encoding utf8 -LiteralPath $d.out",
  ].join("\r\n"), "utf8");
  const result = await new Promise(resolve => {
    const { execFile } = require("child_process");
    execFile("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-STA", "-File", ps1, "-j", job], { windowsHide: true, timeout: 90000 }, (err, _o, stderr) => {
      if (err) return resolve({ ok: false, error: String(stderr || err.message).trim().split("\n")[0].slice(0, 200) });
      try { let people = JSON.parse(fs.readFileSync(out, "utf8").replace(/^\uFEFF/, "")); if (!Array.isArray(people)) people = [people]; resolve({ ok: true, people }); }
      catch (e) { resolve({ ok: false, error: "Couldn't read the group." }); }
    });
  });
  for (const f of [job, out]) { try { fs.unlinkSync(f); } catch (e) {} }
  return result;
});

ipcMain.handle("file:save", async (_e, name, bytes) => {
  const ext = path.extname(name).slice(1).toLowerCase();
  const r = await dialog.showSaveDialog(mainWin, { defaultPath: path.join(app.getPath("documents"), name),
    filters: ext ? [{ name: ext.toUpperCase() + " file", extensions: [ext] }] : [] });
  if (r.canceled || !r.filePath) return { ok: false, canceled: true };
  fs.writeFileSync(r.filePath, Buffer.from(bytes));
  if (ext === "pdf") shell.openPath(r.filePath);
  return { ok: true, path: r.filePath };
});

// The price list's Dropbox backup copies: "/Maple Valley Inc/2Pricelists/..." is the 2Pricelists folder on this computer
function localDbx(p) {
  if (typeof p !== "string" || !cfg) throw new Error("No folder");
  if (path.isAbsolute(p) && /^[a-z]:[\\/]/i.test(p)) { if (!inside(p, cfg.folder)) throw new Error("Outside 2Pricelists"); return p; }
  const pre = "/maple valley inc/2pricelists";
  if (!p.toLowerCase().startsWith(pre)) throw new Error("Outside 2Pricelists");
  const full = path.resolve(cfg.folder, ...p.slice(pre.length).split("/").filter(Boolean));
  if (!inside(full, cfg.folder)) throw new Error("Outside 2Pricelists");
  return full;
}
ipcMain.handle("dropbox:tool", (_e, tool, args) => {
  args = args || {};
  if (tool === "create_folder") { fs.mkdirSync(localDbx(args.path), { recursive: true }); return { ok: true }; }
  if (tool === "create_file") { const f = localDbx(args.path); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, String(args.content ?? "")); return { ok: true }; }
  if (tool === "list_folder") {
    if (args.cursor) return { entries: [], has_more: false, cursor: "" };
    const dir = localDbx(args.path);
    const entries = fs.readdirSync(dir, { withFileTypes: true }).map(d => ({ name: d.name, object_type: d.isDirectory() ? "folder" : "file", path: path.join(dir, d.name), file_id: path.join(dir, d.name) }));
    return { entries, has_more: false, cursor: "" };
  }
  if (tool === "delete") { for (const e of args.entries || []) { const f = localDbx(e.source_path); if (fs.statSync(f).isFile()) fs.unlinkSync(f); } return { ok: true }; }
  throw new Error("Not available");
});

// ---------- first-run setup ----------
ipcMain.handle("setup:info", () => {
  const c = readCfg();
  const folder = (c && isDir(c.folder) && c.folder) || findPricelists();
  let name = c ? c.name : "";
  if (!name) { const u = os.userInfo().username || ""; name = /^(admin|user|owner|pc)/i.test(u) ? "" : u.charAt(0).toUpperCase() + u.slice(1); }
  return { name, note: setupNote, check: checkFolder(folder), dataDirName: DATA_DIR_NAME };
});
ipcMain.handle("setup:pickFolder", async () => {
  const r = await dialog.showOpenDialog(setupWin, { title: "Pick the 2Pricelists folder in Dropbox", properties: ["openDirectory"] });
  if (r.canceled || !r.filePaths[0]) return null;
  return checkFolder(r.filePaths[0]);
});
ipcMain.handle("setup:pickBackup", async () => {
  const r = await dialog.showOpenDialog(setupWin, { title: "Pick a price book backup", properties: ["openFile"], filters: [{ name: "Price book backup", extensions: ["json"] }] });
  if (r.canceled || !r.filePaths[0]) return null;
  try { const b = JSON.parse(fs.readFileSync(r.filePaths[0], "utf8")); bookFromBackup(b, "check"); return { path: r.filePaths[0], name: path.basename(r.filePaths[0]), at: b.at }; }
  catch (e) { return { error: e.message || "That file isn't a price book backup." }; }
});
ipcMain.handle("setup:check", (_e, folder) => checkFolder(folder));
const prevCfgId = name => { const c = readCfg(); return (c && c.name === name && c.id) || slugId(name); };
ipcMain.handle("setup:finish", (_e, choice) => {
  const name = String(choice.name || "").trim();
  if (!name) return { error: "Type your name first." };
  const chk = checkFolder(choice.folder);
  if (!chk.ok) return { error: "That folder can't be found." };
  const dataDir = path.join(chk.folder, DATA_DIR_NAME);
  if (!chk.hasBook) {
    if (!choice.backupPath) return { error: "Pick a backup to start the price book from." };
    let book;
    try { book = bookFromBackup(JSON.parse(fs.readFileSync(choice.backupPath, "utf8")), name, (prevCfgId(name)) ); }
    catch (e) { return { error: e.message || "That backup couldn't be read." }; }
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, FILE), JSON.stringify(book));
    fs.writeFileSync(path.join(dataDir, "READ ME - do not edit.txt"),
      "This folder holds the price book that the Price Lists program uses on each computer.\r\n\r\n" +
      "Please don't open, move or change these files. Make price changes in the Price Lists program.\r\n" +
      "If the price file is ever changed or damaged outside the app, the app puts back its last good copy and keeps the changed file in \"Broken copies\".\r\n" +
      "Earlier versions of the whole price book are under Backups in the app (Costs tab), and Dropbox also keeps file history.\r\n");
  }
  const prev = readCfg();
  writeCfg({ name, id: (prev && prev.name === name && prev.id) || slugId(name), folder: chk.folder });
  if (store) { store.close(); store = null; }
  if (mainWin) { mainWin.destroy(); mainWin = null; }
  const w = setupWin; setupWin = null;
  startMain();
  if (w) w.destroy();
  return { ok: true };
});

app.on("second-instance", () => { const w = mainWin || setupWin; if (w) { if (w.isMinimized()) w.restore(); w.focus(); } });
app.whenReady().then(() => { startMain(); updater.start(() => mainWin); });
app.on("before-quit", () => {
  if (!store) return;
  // take down this computer's "is editing" note so the other computer stops showing it
  const mine = cfg && store.docs["editing/" + cfg.id];
  if (mine && mine.d !== null) { try { store.set("editing/" + cfg.id, null); } catch (e) {} }
  store.close();
});
app.on("window-all-closed", () => app.quit());

// Right-click menu for text boxes (Cut, Copy, Paste…) and for selected text: Electron has none built in
app.on("web-contents-created", (_e, wc) => {
  wc.on("context-menu", (_ev, p) => {
    const items = [];
    for (const s of (p.dictionarySuggestions || []).slice(0, 4)) items.push({ label: s, click: () => wc.replaceMisspelling(s) });
    if (items.length) items.push({ type: "separator" });
    if (p.isEditable) {
      items.push({ role: "undo", label: "Undo", enabled: p.editFlags.canUndo }, { role: "redo", label: "Redo", enabled: p.editFlags.canRedo }, { type: "separator" },
        { role: "cut", label: "Cut", enabled: p.editFlags.canCut }, { role: "copy", label: "Copy", enabled: p.editFlags.canCopy },
        { role: "paste", label: "Paste", enabled: p.editFlags.canPaste }, { type: "separator" }, { role: "selectAll", label: "Select all" });
    } else if (p.selectionText && p.selectionText.trim()) {
      items.push({ role: "copy", label: "Copy" }, { role: "selectAll", label: "Select all" });
    }
    if (items.length) Menu.buildFromTemplate(items).popup({ window: BrowserWindow.fromWebContents(wc) || undefined });
  });
});

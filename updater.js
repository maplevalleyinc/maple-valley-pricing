// Self-updating: looks for the newest version, downloads its setup file in the background, then offers "Restart to update".
// The setup runs quietly (/S), replaces the program and opens it again.
// The newest version comes from the update service on Cloudflare, which needs the update key (Help > Update key).
// The same file is used in Price Lists and FileSort: keep the two copies identical.
const { app, net, safeStorage, BrowserWindow, ipcMain } = require("electron");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawn } = require("child_process");

const SERVICE = "https://program-updates.sales-d14.workers.dev";    // the update service at Cloudflare (it says nothing without the key)
const PUBLIC_FALLBACK = true;    // also look on the public GitHub page. Turn off once every computer has its key

const newer = (a, b) => {           // is version a newer than b?
  const pa = String(a).replace(/^v/, "").split(".").map(n => parseInt(n, 10) || 0);
  const pb = String(b).replace(/^v/, "").split(".").map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) { if ((pa[i] || 0) > (pb[i] || 0)) return true; if ((pa[i] || 0) < (pb[i] || 0)) return false; }
  return false;
};
const problem = (message, needsKey) => Object.assign(new Error(message), { needsKey: !!needsKey });
const KEY_HINT = "Enter the update key under Help > Update key.";

// repo: the GitHub repository. program: its name in the update service. title: what people call the program
function createUpdater({ repo, program, title, onStatus, service = SERVICE, fallback = PUBLIC_FALLBACK, github = "https://api.github.com" }) {
  let ready = null, busy = false, toldAboutKey = false, keyWin = null;
  const agent = { "User-Agent": app.getName() };

  // ---------- the update key: kept on this computer only, encrypted by Windows ----------
  const FILE = () => path.join(app.getPath("userData"), "update-key.json");
  const readSaved = () => { try { return JSON.parse(fs.readFileSync(FILE(), "utf8")) || {}; } catch (e) { return {}; } };
  const writeSaved = s => { fs.mkdirSync(path.dirname(FILE()), { recursive: true }); fs.writeFileSync(FILE(), JSON.stringify(s, null, 1)); };
  function readKey() { try { const k = readSaved().key; return k ? safeStorage.decryptString(Buffer.from(k, "base64")) : ""; } catch (e) { return ""; } }

  // ---------- where the newest version comes from ----------
  async function ask(url, key) {
    let r;
    try { r = await net.fetch(service + url, { headers: { ...agent, Authorization: "Bearer " + key }, cache: "no-store", signal: AbortSignal.timeout(30000) }); }
    catch (e) { throw problem("The update service can't be reached. Check the internet connection."); }
    const j = await r.json().catch(() => ({}));
    if (r.status === 401) throw problem("The update key on this computer isn't right. " + KEY_HINT, true);
    if (!r.ok) throw problem(j.error || "The update service answered " + r.status + ".");
    return j;
  }
  async function fromService(key) {
    const n = await ask(`/${program}/latest`, key);
    return { via: "service", version: n.version, notes: n.notes, name: n.name, size: n.size, digest: n.digest, link: async () => (await ask(n.file, key)).link };
  }
  async function fromGitHub() {
    const r = await net.fetch(`${github}/repos/${repo}/releases/latest`, { headers: { ...agent, Accept: "application/vnd.github+json" }, cache: "no-store", signal: AbortSignal.timeout(30000) });
    if (r.status === 404) throw problem(KEY_HINT, true);      // the repository is private now
    if (!r.ok) throw problem("GitHub answered " + r.status + ".");
    const rel = await r.json(), asset = (rel.assets || []).find(a => /\.exe$/i.test(a.name));
    return { via: "github", version: String(rel.tag_name || "").replace(/^v/, ""), notes: rel.body || "", name: asset && asset.name, size: asset && asset.size, digest: (asset && asset.digest) || "", link: async () => asset.browser_download_url };
  }
  // The service when there's a key, else (for now) the public page. trouble: why the service didn't work, if it was tried
  async function newest() {
    const key = service ? readKey() : "";
    let trouble = null;
    if (key) { try { return { found: await fromService(key), trouble }; } catch (e) { trouble = e; } }
    if (!fallback) throw trouble || problem(KEY_HINT, true);
    try { return { found: await fromGitHub(), trouble }; } catch (e) { throw trouble || e; }
  }

  const goodFile = (buf, n) => (!n.size || buf.length === n.size) && (!/^sha256:/.test(n.digest || "") || crypto.createHash("sha256").update(buf).digest("hex") === n.digest.slice(7).toLowerCase());
  async function check(manual) {
    if (busy) return { state: "busy" };
    if (ready) { onStatus({ state: "ready", version: ready.version }); return { state: "ready", version: ready.version }; }
    busy = true;
    try {
      const { found, trouble } = await newest();
      if (!found.version || !newer(found.version, app.getVersion())) {
        if (trouble) throw trouble;                            // don't say "up to date" when the service didn't answer
        if (manual) onStatus({ state: "none", version: app.getVersion() });
        return { state: "none" };
      }
      if (!found.name) throw problem("The newest version isn't ready yet. Try again in a few minutes.");
      const { version } = found;
      const dir = path.join(os.tmpdir(), app.getName() + "-update"); fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, path.basename(found.name).replace(/[^\w.\- ]+/g, "_"));
      if (!fs.existsSync(file) || !goodFile(fs.readFileSync(file), found)) {
        if (manual) onStatus({ state: "downloading", version });
        const d = await net.fetch(await found.link(), { headers: agent });    // this link goes to GitHub's storage, so it never gets the key
        if (!d.ok) throw problem("Download failed: " + d.status);
        const buf = Buffer.from(await d.arrayBuffer());
        if (!goodFile(buf, found)) throw problem("The download was incomplete.");
        fs.writeFileSync(file + ".part", buf); fs.renameSync(file + ".part", file);
      }
      ready = { version, file, notes: found.notes || "", via: found.via };
      onStatus({ state: "ready", version, notes: ready.notes });
      return { state: "ready", version };
    } catch (e) {
      // A missing or wrong key would stop updates without anyone noticing, so that's said once even when nobody asked
      if (manual || (e.needsKey && !toldAboutKey)) onStatus({ state: "error", message: (e && e.message) || "Something went wrong." });
      if (e.needsKey) toldAboutKey = true;
      return { state: "error", message: e.message };
    } finally { busy = false; }
  }
  // run the downloaded setup quietly once this program has closed, then it reopens the program
  function install() {
    if (!ready) return false;
    try { writeSaved({ ...readSaved(), last: { version: ready.version, via: ready.via } }); } catch (e) {}
    const child = spawn(ready.file, ["/S"], { detached: true, stdio: "ignore" });
    child.unref();
    setTimeout(() => app.quit(), 200);
    return true;
  }
  // window: gives the program's main window, or null while it isn't open
  function start(window = () => null) {
    // Like Keel, ask for the key when the program opens, until there is one
    setTimeout(() => { if (service && !readKey() && window()) openKeyWindow(window()); }, 3000);
    setTimeout(() => check(false), 15000);
    setInterval(() => check(false), 4 * 60 * 60 * 1000);
  }

  // ---------- Help > Update key ----------
  async function saveKey(given) {
    const key = String(given || "").trim();
    if (!service) throw problem("The update service isn't set up in this version.");
    if (key.length < 20) throw problem("That's too short to be the update key.");
    let n;
    try { n = await fromService(key); await n.link(); }         // try it for real before keeping it
    catch (e) { throw e.needsKey ? problem("That update key isn't right.") : e; }
    if (!safeStorage.isEncryptionAvailable()) throw problem("Windows can't store the key safely on this computer.");
    writeSaved({ ...readSaved(), key: safeStorage.encryptString(key).toString("base64") });
    toldAboutKey = false;
    onStatus({ state: "keySaved" });       // the window closes, and the program shows a note for 5 seconds
    setTimeout(() => check(false), 500);
    return { newest: n.version };
  }
  function keyInfo() {
    const last = readSaved().last || {}, version = app.getVersion();
    return { title, version, hasKey: !!readKey(), via: last.version === version ? last.via : "" };
  }
  const fromKeyWin = fn => async (e, ...a) => {
    if (!keyWin || keyWin.isDestroyed() || e.sender !== keyWin.webContents) return { error: "Not allowed." };
    try { return await fn(...a); } catch (err) { return { error: err.message }; }
  };
  ipcMain.handle("updateKey:info", fromKeyWin(keyInfo));
  ipcMain.handle("updateKey:save", fromKeyWin(saveKey));
  function openKeyWindow(parent) {
    if (keyWin && !keyWin.isDestroyed()) { keyWin.focus(); return keyWin; }
    keyWin = new BrowserWindow({ width: 480, height: 390, useContentSize: true, resizable: false, minimizable: false, maximizable: false, parent: parent && !parent.isDestroyed() ? parent : undefined, title: "Update key", autoHideMenuBar: true,
      icon: path.join(app.getAppPath(), "build", "icon.png"), webPreferences: { preload: path.join(__dirname, "update-key-preload.js"), contextIsolation: true, sandbox: true } });
    keyWin.setMenuBarVisibility(false);
    keyWin.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    keyWin.webContents.on("will-navigate", e => e.preventDefault());
    keyWin.on("closed", () => { keyWin = null; });
    keyWin.loadFile(path.join(__dirname, "update-key.html"));
    return keyWin;
  }
  return { check, install, start, openKeyWindow };
}

module.exports = { createUpdater, newer };

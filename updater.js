// Self-updating from GitHub: looks at the newest release of the program's GitHub repository,
// downloads its setup file in the background, then offers "Restart to update".
// The setup runs quietly (/S), replaces the program and opens it again.
const { app, net } = require("electron");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawn } = require("child_process");

const newer = (a, b) => {           // is version a newer than b?
  const pa = String(a).replace(/^v/, "").split(".").map(n => parseInt(n, 10) || 0);
  const pb = String(b).replace(/^v/, "").split(".").map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) { if ((pa[i] || 0) > (pb[i] || 0)) return true; if ((pa[i] || 0) < (pb[i] || 0)) return false; }
  return false;
};

function createUpdater({ repo, onStatus }) {
  let ready = null, busy = false;
  async function check(manual) {
    if (busy) return { state: "busy" };
    if (ready) { onStatus({ state: "ready", version: ready.version }); return { state: "ready", version: ready.version }; }
    busy = true;
    try {
      const r = await net.fetch(`https://api.github.com/repos/${repo}/releases/latest`, { headers: { "User-Agent": app.getName(), Accept: "application/vnd.github+json" }, cache: "no-store" });
      if (r.status === 404) { if (manual) onStatus({ state: "none", version: app.getVersion() }); return { state: "none" }; }
      if (!r.ok) throw new Error("GitHub answered " + r.status);
      const rel = await r.json();
      const version = String(rel.tag_name || "").replace(/^v/, "");
      if (!version || !newer(version, app.getVersion())) { if (manual) onStatus({ state: "none", version: app.getVersion() }); return { state: "none" }; }
      const asset = (rel.assets || []).find(a => /\.exe$/i.test(a.name));
      if (!asset) throw new Error("The newest release has no setup file.");
      const dir = path.join(os.tmpdir(), app.getName() + "-update"); fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, asset.name.replace(/[^\w.\- ]+/g, "_"));
      if (!fs.existsSync(file) || fs.statSync(file).size !== asset.size) {
        if (manual) onStatus({ state: "downloading", version });
        const d = await net.fetch(asset.browser_download_url, { headers: { "User-Agent": app.getName() } });
        if (!d.ok) throw new Error("Download failed: " + d.status);
        const buf = Buffer.from(await d.arrayBuffer());
        if (asset.size && buf.length !== asset.size) throw new Error("The download was incomplete.");
        fs.writeFileSync(file + ".part", buf); fs.renameSync(file + ".part", file);
      }
      ready = { version, file, notes: rel.body || "" };
      onStatus({ state: "ready", version, notes: ready.notes });
      return { state: "ready", version };
    } catch (e) {
      if (manual) onStatus({ state: "error", message: (e && e.message) || "Couldn't check for updates." });
      return { state: "error" };
    } finally { busy = false; }
  }
  // run the downloaded setup quietly once this program has closed, then it reopens the program
  function install() {
    if (!ready) return false;
    const child = spawn(ready.file, ["/S"], { detached: true, stdio: "ignore" });
    child.unref();
    setTimeout(() => app.quit(), 200);
    return true;
  }
  function start() {
    setTimeout(() => check(false), 15000);
    setInterval(() => check(false), 4 * 60 * 60 * 1000);
  }
  return { check, install, start };
}

module.exports = { createUpdater, newer };

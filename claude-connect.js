// Adds (or refreshes) the read-only "maple-valley-pricing" connection in the Claude desktop app's settings file,
// so Claude can read the price lists. Claude can never change prices through it.
const fs = require("fs");
const path = require("path");

const NAME = "maple-valley-pricing";

// the Claude desktop app keeps claude_desktop_config.json in %APPDATA%\Claude
// (the Microsoft Store version keeps it under %LOCALAPPDATA%\Packages\Claude_…\LocalCache\Roaming\Claude)
function claudeDirs() {
  const out = [];
  const appData = process.env.APPDATA, local = process.env.LOCALAPPDATA;
  if (appData && fs.existsSync(path.join(appData, "Claude"))) out.push(path.join(appData, "Claude"));
  try {
    for (const d of fs.readdirSync(path.join(local, "Packages"))) {
      if (!/^(Claude|AnthropicPBC)/i.test(d)) continue;
      const p = path.join(local, "Packages", d, "LocalCache", "Roaming", "Claude");
      if (fs.existsSync(p)) out.push(p);
    }
  } catch (e) {}
  return out;
}
const hasClaude = () => claudeDirs().length > 0;

function entry(app) {
  return {
    command: process.execPath,
    args: [["app.asar.unpacked", "app"].map(d => path.join(process.resourcesPath, d, "mcp.js")).find(f => fs.existsSync(f))
      || path.join(process.resourcesPath, "app.asar.unpacked", "mcp.js")],
    env: { ELECTRON_RUN_AS_NODE: "1" },
  };
}
function readConf(file) {
  if (!fs.existsSync(file)) return {};
  const text = fs.readFileSync(file, "utf8");
  if (!text.trim()) return {};
  return JSON.parse(text);              // throws if the file is broken: then we leave it alone
}
function isConnected() {
  return claudeDirs().some(d => { try { return !!((readConf(path.join(d, "claude_desktop_config.json")).mcpServers || {})[NAME]); } catch (e) { return false; } });
}
// returns how many Claude settings files now have the connection; changed = true if anything was written
function connect(app, { onlyIfPresent = false } = {}) {
  let dirs = claudeDirs(), done = 0, changed = false, problems = [];
  if (!dirs.length && !onlyIfPresent && process.env.APPDATA) dirs = [path.join(process.env.APPDATA, "Claude")];
  const want = entry(app);
  for (const d of dirs) {
    const file = path.join(d, "claude_desktop_config.json");
    try {
      const conf = readConf(file);
      conf.mcpServers = conf.mcpServers || {};
      if (onlyIfPresent && !conf.mcpServers[NAME]) continue;
      if (JSON.stringify(conf.mcpServers[NAME]) !== JSON.stringify(want)) {
        conf.mcpServers[NAME] = want;
        fs.mkdirSync(d, { recursive: true });
        if (fs.existsSync(file)) fs.copyFileSync(file, file + ".before-maple-valley");
        fs.writeFileSync(file, JSON.stringify(conf, null, 2));
        changed = true;
      }
      done++;
    } catch (e) { problems.push(file + ": " + e.message); }
  }
  return { done, changed, problems };
}
function disconnect() {
  let changed = false;
  for (const d of claudeDirs()) {
    const file = path.join(d, "claude_desktop_config.json");
    try {
      const conf = readConf(file);
      if (conf.mcpServers && conf.mcpServers[NAME]) { delete conf.mcpServers[NAME]; fs.writeFileSync(file, JSON.stringify(conf, null, 2)); changed = true; }
    } catch (e) {}
  }
  return changed;
}

module.exports = { hasClaude, isConnected, connect, disconnect, NAME };

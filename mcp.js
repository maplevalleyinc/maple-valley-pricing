// Claude's read-only connection to Maple Valley Pricing (an MCP server, talking over stdin/stdout).
// The Claude desktop app starts it as:  "Maple Valley Pricing.exe" mcp.js   with ELECTRON_RUN_AS_NODE=1
// It can only READ prices. It never writes to the price file: every list comes from a hidden copy of the
// program (mcp-render.js) that works the prices out from the price file in Dropbox, so the program itself
// doesn't need to be open.
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");

const VERSION = (() => {
  for (const f of ["./package.json", "../app.asar/package.json", "../app/package.json"]) { try { return require(f).version; } catch (e) {} }
  return "1";
})();
const USERDATA = process.env.MVP_USERDATA || path.join(process.env.APPDATA || path.join(os.homedir(), ".config"), "Maple Valley Pricing");
const DATA_DIR_NAME = "Pricing App Data - do not edit", FILE = "pricebook.json";
const CACHE_DIR = path.join(os.tmpdir(), "Maple Valley Pricing - Claude reader");

// ---------- reading the price lists ----------
function priceFile() {
  let cfg = null;
  try { cfg = JSON.parse(fs.readFileSync(path.join(USERDATA, "config.json"), "utf8")); } catch (e) {}
  if (!cfg || !cfg.folder) throw new Error("Maple Valley Pricing isn't set up on this computer yet. Open the program once and pick the 2Pricelists folder.");
  return path.join(cfg.folder, DATA_DIR_NAME, FILE);
}
function readBook() { return JSON.parse(fs.readFileSync(priceFile(), "utf8")); }

const memo = new Map();
async function lists(edition) {
  edition = String(edition || "current").trim() || "current";
  let stamp = "none";
  try { const s = fs.statSync(priceFile()); stamp = s.mtimeMs + ":" + s.size; } catch (e) {}
  const key = crypto.createHash("sha1").update(VERSION + "|" + stamp + "|" + edition.toLowerCase()).digest("hex").slice(0, 16);
  if (memo.has(key)) return memo.get(key);
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const cached = path.join(CACHE_DIR, key + ".json");
  try { const r = JSON.parse(fs.readFileSync(cached, "utf8")); if (!r.error) { memo.set(key, r); return r; } } catch (e) {}
  const req = path.join(CACHE_DIR, key + ".req.json"), out = path.join(CACHE_DIR, key + ".out.json");
  fs.writeFileSync(req, JSON.stringify({ edition }));
  try { fs.unlinkSync(out); } catch (e) {}
  const env = Object.assign({}, process.env); delete env.ELECTRON_RUN_AS_NODE;
  const args = (process.env.MVP_APPDIR ? [process.env.MVP_APPDIR] : []).concat(["--mcp-render", req, out])
    .concat(process.platform === "linux" ? ["--no-sandbox"] : []);
  await new Promise(resolve => {
    const child = spawn(process.execPath, args, { env, stdio: "ignore", windowsHide: true });
    const t = setTimeout(() => { try { child.kill(); } catch (e) {} resolve(); }, 75000);
    child.on("exit", () => { clearTimeout(t); resolve(); });
    child.on("error", () => { clearTimeout(t); resolve(); });
  });
  let r;
  try { r = JSON.parse(fs.readFileSync(out, "utf8")); } catch (e) { r = { error: "The price list program didn't answer. Try again in a moment." }; }
  for (const f of [req, out]) { try { fs.unlinkSync(f); } catch (e) {} }
  if (!r.error) {
    memo.set(key, r);
    try { fs.writeFileSync(cached, JSON.stringify(r)); } catch (e) {}
    try { for (const f of fs.readdirSync(CACHE_DIR)) if (f.endsWith(".json") && f !== key + ".json" && Date.now() - fs.statSync(path.join(CACHE_DIR, f)).mtimeMs > 864e5) fs.unlinkSync(path.join(CACHE_DIR, f)); } catch (e) {}
  }
  return r;
}

const norm = s => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
function findList(all, name) {
  const n = norm(name);
  return all.find(l => norm(l.name) === n || norm(l.key) === n)
    || all.find(l => norm(l.name).startsWith(n) || n.startsWith(norm(l.name)))
    || all.find(l => n && norm(l.name).includes(n));
}
const when = iso => { const d = new Date(iso); return isNaN(d) ? "" : d.toLocaleString("en-CA", { dateStyle: "medium", timeStyle: "short" }); };
function header(r) {
  const others = (r.editions || []).filter(e => e.label !== r.edition.label).map(e => `${e.label} (${e.status})`);
  return `Edition: ${r.edition.label} (${r.edition.status})` + (others.length ? ` · other editions: ${others.join(", ")}` : "")
    + (r.savedAt ? `\nPrice file last saved ${when(r.savedAt)}${r.savedBy ? " by " + r.savedBy : ""}.` : "")
    + (r.edition.status === "draft" ? "\nTHIS IS A DRAFT: customers don't have these prices yet. Quote from the current edition unless told otherwise." : "")
    + (r.edition.status === "past" ? "\nTHIS IS A PAST EDITION: these prices are no longer in use." : "");
}

// ---------- the tools Claude sees ----------
const EDITION = { type: "string", description: 'Which edition: "current" (default, the prices customers have now), "draft" (the next edition being worked on), or an edition\'s date such as "Jan 4/2027".' };
const TOOLS = [
  {
    name: "price_lists_overview",
    title: "Price lists overview",
    description: "Read-only. Shows which price-list edition is current and which is a draft, the names of every list (Costs, Panels, Posts and each customer list), and when the price file was last saved. Start here.",
    inputSchema: { type: "object", properties: { edition: EDITION } },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "get_price_list",
    title: "Get a price list",
    description: "Read-only. Returns one price list exactly as the Maple Valley Pricing program works it out and shows it: Costs, Panels, Posts, or a customer's list (e.g. \"Nithcraft Mfg\", \"Pinebush\"). Customer lists include the customer's notes. Use \"all\" to get every list at once.",
    inputSchema: { type: "object", properties: { list: { type: "string", description: 'The list name, e.g. "Panels", "Posts", "Costs", "Nithcraft Mfg", or "all".' }, edition: EDITION }, required: ["list"] },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "recent_price_changes",
    title: "Recent price changes",
    description: "Read-only. Lists the latest changes made in the price list program: what changed, who changed it and when.",
    inputSchema: { type: "object", properties: { limit: { type: "number", description: "How many changes to show (default 25, at most 150)." } } },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

async function callTool(name, a) {
  a = a || {};
  if (name === "recent_price_changes") {
    const docs = readBook().docs || {};
    const log = ((docs["pricing/log"] || {}).d || {}).entries || [];
    const people = (docs["app/people"] || {}).d || {};
    const n = Math.max(1, Math.min(150, Math.round(+a.limit || 25)));
    if (!log.length) return "No changes recorded yet.";
    return log.slice(0, n).map(e => `- ${when(e.at)} · ${(people[e.who] && people[e.who].name) || e.who || "Someone"}: ${e.text}`).join("\n");
  }
  const r = await lists(a.edition);
  if (r.error) throw new Error(r.error + (r.editions ? " Editions: " + r.editions.map(e => `${e.label} (${e.status})`).join(", ") + "." : ""));
  if (name === "price_lists_overview") {
    return header(r) + "\n\nLists:\n" + r.lists.map(l => `- ${l.name}${l.customer ? " (customer list)" : ""}`).join("\n")
      + "\n\nThese prices are read-only here. Prices are only changed in the Maple Valley Pricing program.";
  }
  if (name === "get_price_list") {
    const want = String(a.list || "").trim();
    if (!want) throw new Error("Say which list, e.g. Panels or a customer's name.");
    if (/^all$/i.test(want)) return header(r) + "\n\n" + r.lists.map(l => l.text).join("\n\n---\n\n");
    const l = findList(r.lists, want);
    if (!l) throw new Error(`There's no list called "${want}". The lists are: ${r.lists.map(x => x.name).join(", ")}.`);
    return header(r) + "\n\n" + l.text;
  }
  throw new Error("Unknown tool: " + name);
}

// ---------- MCP over stdio (one JSON message per line) ----------
const send = m => process.stdout.write(JSON.stringify(m) + "\n");
async function handle(m) {
  const reply = result => m.id !== undefined && send({ jsonrpc: "2.0", id: m.id, result });
  const fail = (code, message) => m.id !== undefined && send({ jsonrpc: "2.0", id: m.id, error: { code, message } });
  switch (m.method) {
    case "initialize":
      return reply({
        protocolVersion: (m.params && m.params.protocolVersion) || "2025-06-18",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "maple-valley-pricing", title: "Maple Valley Pricing", version: VERSION },
        instructions: "Read-only access to Maple Valley Inc's price lists, worked out by the Maple Valley Pricing program from its price file in Dropbox. "
          + "Quote from the current edition unless the user asks about the draft. Never edit the price file in Dropbox; prices are only changed in the program.",
      });
    case "ping": return reply({});
    case "tools/list": return reply({ tools: TOOLS });
    case "tools/call": {
      const p = m.params || {};
      try { return reply({ content: [{ type: "text", text: await callTool(p.name, p.arguments) }] }); }
      catch (e) { return reply({ content: [{ type: "text", text: (e && e.message) || String(e) }], isError: true }); }
    }
    case "resources/list": return reply({ resources: [] });
    case "prompts/list": return reply({ prompts: [] });
    default:
      if (m.method && m.method.startsWith("notifications/")) return;
      return fail(-32601, "Method not found: " + m.method);
  }
}
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    let m; try { m = JSON.parse(line); } catch (e) { send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); continue; }
    handle(m).catch(e => m.id !== undefined && send({ jsonrpc: "2.0", id: m.id, error: { code: -32603, message: String(e && e.message || e) } }));
  }
});
process.stdin.on("end", () => process.exit(0));

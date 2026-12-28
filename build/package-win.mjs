// Turns the unpacked program (dist/win-unpacked) into the setup file: trims unused files,
// sets the icon and name on the .exe, then runs NSIS with build/installer.nsi.
// Usage: node build/package-win.mjs "<Program name>"
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import * as ResEdit from "resedit";

const name = process.argv[2];
const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
const version = pkg.version;
const out = path.join("dist", "win-unpacked");
const exe = path.join(out, name + ".exe");

// only the English language pack is needed
for (const f of fs.readdirSync(path.join(out, "locales"))) if (f !== "en-US.pak") fs.rmSync(path.join(out, "locales", f));
const app = path.join(out, "resources", "app");
for (const p of ["node_modules/pdfjs-dist/web", "node_modules/pdfjs-dist/image_decoders", "node_modules/pdfjs-dist/types", "node_modules/pdfjs-dist/build",
  "node_modules/pdfjs-dist/legacy/web", "node_modules/pdfjs-dist/legacy/image_decoders"]) fs.rmSync(path.join(app, p), { recursive: true, force: true });
const walk = d => { if (!fs.existsSync(d)) return; for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else if (f.endsWith(".map")) fs.rmSync(f); } };
walk(app);

// icon and version details on the program file
const data = fs.readFileSync(exe);
const e = ResEdit.NtExecutable.from(data, { ignoreCert: true });
const res = ResEdit.NtExecutableResource.from(e);
const iconFile = ResEdit.Data.IconFile.from(fs.readFileSync("build/icon.ico"));
const groups = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries);
ResEdit.Resource.IconGroupEntry.replaceIconsForResource(res.entries, groups.length ? groups[0].id : 1, groups.length ? groups[0].lang : 1033, iconFile.icons.map(i => i.data));
const vi = ResEdit.Resource.VersionInfo.fromEntries(res.entries)[0];
const [a, b, c] = version.split(".").map(Number);
vi.setFileVersion(a, b, c, 0, 1033); vi.setProductVersion(a, b, c, 0, 1033);
vi.setStringValues({ lang: 1033, codepage: 1200 }, { FileDescription: pkg.title || name, ProductName: pkg.title || name, CompanyName: pkg.author || name, LegalCopyright: pkg.author || name, OriginalFilename: name + ".exe", InternalName: name });
vi.outputToResourceEntries(res.entries);
res.outputResource(e);
fs.writeFileSync(exe, Buffer.from(e.generate()));

// the setup file
const makensis = process.platform === "win32"
  ? ["C:\\Program Files (x86)\\NSIS\\makensis.exe", "C:\\Program Files\\NSIS\\makensis.exe"].find(p => fs.existsSync(p)) || "makensis"
  : "makensis";
execFileSync(makensis, ["-V2", `-DVERSION=${version}`, "installer.nsi"], { cwd: "build", stdio: "inherit" });
console.log(`Built the setup file for ${pkg.title || name} ${version}`);

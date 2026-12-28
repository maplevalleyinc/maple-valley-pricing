// Small additions for the Windows app: say when the other computer's changes arrive, and when saving to Dropbox fails.
window.addEventListener("mvp-external", e => {
  const d = e.detail || {};
  if (d.note) { toast(d.note); return; }
  toast((d.who ? d.who + " saved changes" : "Changes came in from Dropbox") + " – the prices on screen are updated.");
});
window.addEventListener("mvp-status", e => {
  const s = e.detail || {};
  if (s.kind === "error") setSync("error", s.message);
  else if (s.kind === "warn") toast(s.message);
});

// "A new version is ready" card, bottom left
window.mvp.onUpdate(s => {
  if (s.state === "keySaved") { toast("✓ The update key works and is saved.", 5000); return; }
  if (s.state === "none") { toast(`Price Lists is up to date (version ${s.version}).`); return; }
  if (s.state === "error") { toast("Couldn't check for updates: " + (s.message || "")); return; }
  if (s.state === "downloading") { toast(`Downloading version ${s.version}…`); return; }
  if (s.state !== "ready" || document.getElementById("upd")) return;
  const d = document.createElement("div");
  d.id = "upd";
  d.style.cssText = "position:fixed;left:16px;bottom:16px;z-index:50;width:300px;background:var(--surface);color:var(--ink);border:1px solid var(--line);border-radius:10px;padding:14px;box-shadow:0 8px 24px rgba(0,0,0,.18);font:14px var(--font-ui)";
  d.innerHTML = `<b>Version ${s.version} is ready</b><div style="color:var(--muted);font-size:13px;margin:4px 0 10px">Takes a few seconds and reopens by itself. Your prices are saved first.</div>
    <button class="primary" id="updGo">Restart to update</button> <button id="updLater">Later</button>`;
  document.body.append(d);
  d.querySelector("#updLater").onclick = () => d.remove();
  d.querySelector("#updGo").onclick = async e => { e.target.disabled = true; e.target.textContent = "Saving…"; try { if (typeof flushAll === "function") await flushAll(); } catch (err) {} e.target.textContent = "Updating…"; await window.mvp.installUpdate(); };
});

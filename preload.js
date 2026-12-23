const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("mvp", {
  load: () => ipcRenderer.invoke("store:load"),
  company: () => ipcRenderer.invoke("company:get"),
  outlook: mail => ipcRenderer.invoke("mail:outlook", mail),
  outlookGroup: name => ipcRenderer.invoke("mail:outlookGroup", name),
  setDoc: (path, data) => ipcRenderer.invoke("store:set", path, data),
  getBackupDoc: path => ipcRenderer.invoke("backup:get", path),
  setBackupDoc: (path, data) => ipcRenderer.invoke("backup:set", path, data),
  saveFile: (name, bytes) => ipcRenderer.invoke("file:save", name, bytes),
  dropbox: (tool, args) => ipcRenderer.invoke("dropbox:tool", tool, args),
  onExternal: fn => ipcRenderer.on("store:external", (_e, msg) => fn(msg)),
  onUpdate: fn => ipcRenderer.on("update:status", (_e, msg) => fn(msg)),
  installUpdate: () => ipcRenderer.invoke("update:install"),
  onStatus: fn => ipcRenderer.on("store:status", (_e, msg) => fn(msg)),
  // first-run setup window
  setupInfo: () => ipcRenderer.invoke("setup:info"),
  setupPickFolder: () => ipcRenderer.invoke("setup:pickFolder"),
  setupPickBackup: () => ipcRenderer.invoke("setup:pickBackup"),
  setupCheck: folder => ipcRenderer.invoke("setup:check", folder),
  setupFinish: choice => ipcRenderer.invoke("setup:finish", choice),
});

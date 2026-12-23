const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("updateKey", {
  info: () => ipcRenderer.invoke("updateKey:info"),
  save: key => ipcRenderer.invoke("updateKey:save", key),
});

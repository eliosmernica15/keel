/* Keel Desktop preload — the ONLY bridge between the renderer and the
   signed updater in the main process. Sandboxed preload scripts are plain
   CommonJS (Electron ignores "type": "module" for preloads), so require()
   is used deliberately here. Only the four updater methods are exposed;
   no filesystem, process or arbitrary IPC access crosses contextBridge. */
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("keelUpdater", {
  check: () => ipcRenderer.invoke("updater:check"),
  install: () => ipcRenderer.invoke("updater:install"),
  onStatus: (callback) => {
    if (typeof callback !== "function") return () => {};
    const listener = (_event, status) => callback(status);
    ipcRenderer.on("updater:status", listener);
    // Return an unsubscribe handle so the renderer can clean up on unmount.
    return () => ipcRenderer.removeListener("updater:status", listener);
  },
  getStatus: () => ipcRenderer.invoke("updater:status-get"),
});

const { contextBridge, ipcRenderer } = require('electron');

const bridge = {
  getBackendConnection: () => ipcRenderer.invoke('backend:getConnection'),
  restartBackend: () => ipcRenderer.invoke('backend:restart'),
  getAppInfo: () => ipcRenderer.invoke('app:getInfo'),
  loadConfig: () => ipcRenderer.invoke('config:load'),
  saveConfig: (cfg) => ipcRenderer.invoke('config:save', cfg),
  importServerJson: () => ipcRenderer.invoke('config:importServerJson'),
  pickImage: () => ipcRenderer.invoke('dialog:pickImage'),
  pickDir: (title) => ipcRenderer.invoke('dialog:pickDir', title),
  pickExecutable: (title) => ipcRenderer.invoke('dialog:pickExecutable', title),
  openPath: (targetPath) => ipcRenderer.invoke('shell:openPath', targetPath),
  openExternal: (targetUrl) => ipcRenderer.invoke('shell:openExternal', targetUrl),
  checkUpdate: (cfg) => ipcRenderer.invoke('update:check', cfg),
  applyWebUpdate: (cfg, manifest) => ipcRenderer.invoke('update:applyWeb', cfg, manifest),
  downloadShellUpdate: (cfg, manifest) => ipcRenderer.invoke('update:downloadShell', cfg, manifest),
  resetOta: () => ipcRenderer.invoke('update:resetOta'),
  reloadApp: () => ipcRenderer.invoke('app:reload'),
};

contextBridge.exposeInMainWorld('allegroVoice', bridge);
contextBridge.exposeInMainWorld('sekaiVoice', bridge);

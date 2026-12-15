const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('shotfilmDesktop', {
  getServerAddress: () => ipcRenderer.invoke('settings:get-server'),
  setServerAddress: (value) => ipcRenderer.invoke('settings:set-server', value),
  getVersion: () => ipcRenderer.invoke('app:get-version'),
  saveDownload: (request) => ipcRenderer.invoke('files:save-download', request),
  getUpdateConfig: () => ipcRenderer.invoke('updates:get-config'),
  getUpdateState: () => ipcRenderer.invoke('updates:get-state'),
  setUpdateFeedUrl: (value) => ipcRenderer.invoke('updates:set-feed-url', value),
  checkForUpdates: () => ipcRenderer.invoke('updates:check'),
  downloadUpdate: () => ipcRenderer.invoke('updates:download'),
  installUpdate: () => ipcRenderer.invoke('updates:install'),
  onUpdateEvent: (listener) => {
    const handler = (_event, state) => listener(state)
    ipcRenderer.on('updates:event', handler)
    return () => ipcRenderer.removeListener('updates:event', handler)
  },
  setSession: (session) => ipcRenderer.send('session:update', session),
  readLegacyProviders: () => ipcRenderer.invoke('settings:read-legacy-providers'),
  getMcpInfo: () => ipcRenderer.invoke('mcp:get-info'),
  copyMcpConfig: (format) => ipcRenderer.invoke('mcp:copy-config', format),
  onComfyLog: (listener) => {
    const handler = (_event, line) => listener(String(line || ''))
    ipcRenderer.on('comfy:log', handler)
    return () => ipcRenderer.removeListener('comfy:log', handler)
  },
})

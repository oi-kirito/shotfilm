const { contextBridge, ipcRenderer } = require('electron')

ipcRenderer.on('gemini:session', () => window.dispatchEvent(new Event('shuo:refresh-models')))

const editors = new Set()
async function flushEditors() {
  const results = await Promise.allSettled([...editors].map(async (save) => save()))
  return results.every((r) => r.status === 'fulfilled' && r.value === true)
}
ipcRenderer.on('workspace:save', async (_event, id) => {
  ipcRenderer.send('workspace:saved', id, await flushEditors())
})

contextBridge.exposeInMainWorld('shotfilmDesktop', {
  getLocalSession: () => ipcRenderer.invoke('workspace:open'),
  onModelLink: (listener) => {
    const take = async () => {
      const code = await ipcRenderer.invoke('models:take-link')
      if (code) listener(code)
    }
    ipcRenderer.on('models:link', take)
    void take()
    return () => ipcRenderer.removeListener('models:link', take)
  },
  closeGeminiLoginWindow: () => ipcRenderer.invoke('gemini:close-login'),
  openLogFolder: () => ipcRenderer.invoke('workspace:logs'),
  openDataFolder: () => ipcRenderer.invoke('workspace:data'),
  flushEditors,
  beforeClose: (save) => {
    editors.add(save)
    return () => editors.delete(save)
  },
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
  getMcpInfo: () => ipcRenderer.invoke('mcp:get-info'),
  copyMcpConfig: (format) => ipcRenderer.invoke('mcp:copy-config', format),
  onComfyLog: (listener) => {
    const handler = (_event, line) => listener(String(line || ''))
    ipcRenderer.on('comfy:log', handler)
    return () => ipcRenderer.removeListener('comfy:log', handler)
  },
})

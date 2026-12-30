export {}

declare global {
  interface Window {
    shotfilmDesktop?: {
      getLocalSession?: () => Promise<{ apiBase: string; token: string; version: string }>
      closeGeminiLoginWindow?: () => Promise<boolean>
      onModelLink?: (listener: (code: string) => void) => () => void
      openLogFolder?: () => Promise<string>
      openDataFolder?: () => Promise<string>
      flushEditors?: () => Promise<boolean>
      beforeClose?: (save: () => Promise<boolean>) => () => void
      getServerAddress?: () => Promise<string>
      setServerAddress?: (value: string) => Promise<void>
      setSession?: (session: { apiBase: string; token: string }) => void
      getVersion: () => Promise<string>
      saveDownload?: (request: { url: string; filename: string; token: string; apiBase: string }) =>
        Promise<{ canceled: boolean; filePath?: string }>
      getUpdateConfig: () => Promise<{
        currentVersion: string
        feedUrl: string
        enabled: boolean
        packaged: boolean
      }>
      setUpdateFeedUrl: (value: string) => Promise<{
        currentVersion: string
        feedUrl: string
        enabled: boolean
        packaged: boolean
      }>
      getUpdateState: () => Promise<DesktopUpdateState>
      checkForUpdates: () => Promise<{
        status: 'busy' | 'development' | 'error' | 'not_configured' | 'requested'
      }>
      downloadUpdate: () => Promise<void>
      installUpdate: () => Promise<boolean>
      onUpdateEvent: (listener: (state: DesktopUpdateState) => void) => () => void
      onComfyLog: (listener: (line: string) => void) => () => void
      getMcpInfo?: () => Promise<{
        command: string
        args: string[]
        configPath: string
        enabled: boolean
      }>
      copyMcpConfig?: (format: 'codex' | 'json') => Promise<boolean>
    }
  }
}

export type DesktopUpdateState = {
  status: 'idle' | 'available' | 'downloading' | 'downloaded' | 'error'
  version?: string
  notes?: string
  percent?: number
  message?: string
}

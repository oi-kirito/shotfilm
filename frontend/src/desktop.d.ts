export {}

declare global {
  interface Window {
    shotfilmDesktop?: {
      getServerAddress: () => Promise<string>
      setServerAddress: (value: string) => Promise<void>
      setSession: (session: { apiBase: string; token: string }) => void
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
      readLegacyProviders?: () => Promise<LegacyProviderImport>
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

export type LegacyModel = {
  scene: 'text_generation' | 'image_generation' | 'video_generation'
  upstream_model: string
  display_name: string
}

export type LegacyProvider = {
  key: string
  name: string
  base_url: string
  protocol: string
  enabled: boolean
  api_key: string
  models: LegacyModel[]
}

export type LegacyProviderImport = {
  found: boolean
  providers: LegacyProvider[]
  source: string
}

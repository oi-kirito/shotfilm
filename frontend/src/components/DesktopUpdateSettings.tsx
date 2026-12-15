import { useEffect, useState } from 'react'
import type { DesktopUpdateState } from '../desktop'
import { useToast } from '../lib/store'

type UpdateConfig = {
  currentVersion: string
  feedUrl: string
  enabled: boolean
  packaged: boolean
}

export default function DesktopUpdateSettings() {
  const desktop = window.shotfilmDesktop
  const toast = useToast()
  const [config, setConfig] = useState<UpdateConfig | null>(null)
  const [state, setState] = useState<DesktopUpdateState>({ status: 'idle' })
  const [open, setOpen] = useState(false)
  const [feedUrl, setFeedUrl] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!desktop?.getUpdateConfig || !desktop.getUpdateState || !desktop.onUpdateEvent) return
    let stopped = false
    void Promise.all([desktop.getUpdateConfig(), desktop.getUpdateState()]).then(
      ([nextConfig, nextState]) => {
        if (stopped) return
        setConfig(nextConfig)
        setFeedUrl(nextConfig.feedUrl)
        setState(nextState)
      },
    )
    const unsubscribe = desktop.onUpdateEvent(setState)
    return () => {
      stopped = true
      unsubscribe()
    }
  }, [desktop])

  if (!desktop || !config) return null

  const stateLabel =
    state.status === 'available'
      ? `发现 ${state.version || '新版本'}`
      : state.status === 'downloading'
        ? `下载中 ${state.percent || 0}%`
        : state.status === 'downloaded'
          ? '已下载，等待重启安装'
          : state.status === 'error'
            ? '最近一次更新失败'
            : '启动时自动检查'

  async function saveAndCheck() {
    if (!desktop || busy) return
    setBusy(true)
    try {
      const next = await desktop.setUpdateFeedUrl(feedUrl.trim())
      setConfig(next)
      setFeedUrl(next.feedUrl)
      const result = await desktop.checkForUpdates()
      if (result.status === 'requested') toast.ok('正在检查更新')
    } catch (error) {
      toast.err((error as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="sf-card sf-mb">
      <div className="sf-row sf-between">
        <div>
          <div className="sf-section-title" style={{ margin: 0 }}>
            桌面更新
          </div>
          <div className="sf-hint">
            当前 {config.currentVersion} · {stateLabel}
          </div>
        </div>
        <button className="sf-btn sm" onClick={() => setOpen((value) => !value)}>
          {open ? '收起' : config.enabled ? '已开启' : '配置'}
        </button>
      </div>

      {open && (
        <div className="sf-mt">
          <div className="sf-field">
            <label className="sf-label">更新目录</label>
            <input
              className="sf-input sf-mono"
              value={feedUrl}
              onChange={(event) => setFeedUrl(event.target.value)}
              placeholder="https://downloads.example.com/shotfilm/stable/"
              spellCheck={false}
            />
            <div className="sf-hint">填写可匿名访问、包含 latest.yml 的 HTTPS 目录。</div>
          </div>
          <div className="sf-row" style={{ justifyContent: 'flex-end' }}>
            <button className="sf-btn sm" onClick={() => void saveAndCheck()} disabled={busy}>
              {busy && <span className="sf-spin" />}
              保存并检查
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

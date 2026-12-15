import { useEffect, useState } from 'react'
import type { DesktopUpdateState } from '../desktop'
import { IconRefresh } from './Icons'

export default function UpdateNotice({ collapsed }: { collapsed: boolean }) {
  const desktop = window.shotfilmDesktop
  const [state, setState] = useState<DesktopUpdateState>({ status: 'idle' })

  useEffect(() => {
    if (!desktop?.getUpdateState || !desktop.onUpdateEvent) return
    let stopped = false
    void desktop.getUpdateState().then((next) => {
      if (!stopped) setState(next)
    })
    const unsubscribe = desktop.onUpdateEvent(setState)
    return () => {
      stopped = true
      unsubscribe()
    }
  }, [desktop])

  if (state.status === 'idle' || !desktop) return null

  const version = state.version ? ` ${state.version}` : ''
  const label =
    state.status === 'downloading'
      ? `正在下载 ${state.percent || 0}%`
      : state.status === 'downloaded'
        ? '重启并安装'
        : state.status === 'error'
          ? '更新失败，重试'
          : `发现新版本${version}`

  function activate() {
    if (!desktop) return
    if (state.status === 'downloaded') {
      void desktop.installUpdate()
      return
    }
    if (state.status !== 'downloading') void desktop.downloadUpdate()
  }

  return (
    <button
      type="button"
      className={`sf-update-notice ${state.status}`}
      onClick={activate}
      disabled={state.status === 'downloading'}
      aria-live="polite"
      aria-busy={state.status === 'downloading'}
      title={collapsed ? label : state.notes || label}
      aria-label={label}
    >
      <span className="sf-update-notice-ico">
        <IconRefresh size={13} />
      </span>
      <span className="sf-update-notice-text">{label}</span>
    </button>
  )
}

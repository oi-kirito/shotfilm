import { useEffect, useState } from 'react'
import './DesktopStartup.css'

export default function DesktopStartup({ failed = false, onRetry }: {
  failed?: boolean
  onRetry?: () => void
}) {
  const [slow, setSlow] = useState(false)
  const openLogs = window.shotfilmDesktop?.openLogFolder
  useEffect(() => {
    if (failed) return
    setSlow(false)
    const timer = window.setTimeout(() => setSlow(true), 8000)
    return () => window.clearTimeout(timer)
  }, [failed])

  return (
    <main className="sf-startup" aria-live="polite" aria-busy={!failed}>
      <div className="sf-startup-brand"><img src="/favicon.svg" alt="" />ShotFilm</div>
      {failed ? <>
        <p role="alert">{openLogs ? '本机工作区未能打开。请重试，或查看启动日志。' : '桌面组件未加载，请重试或重新安装 ShotFilm。'}</p>
        <div className="sf-startup-actions">
          {openLogs && <button type="button" onClick={() => void openLogs()}>查看日志</button>}
          <button type="button" autoFocus onClick={onRetry}>重试</button>
        </div>
      </> : <>
        <p>{slow ? '正在准备本地数据，首次打开可能稍久…' : '正在打开本机工作区'}</p>
        <div className="sf-startup-track" aria-hidden />
      </>}
    </main>
  )
}

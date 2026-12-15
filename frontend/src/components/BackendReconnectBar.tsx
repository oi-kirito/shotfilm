import { useEffect, useRef, useState } from 'react'
import { restartHint, retryBackendNow, subscribeBackendDown } from '../lib/api'
import '../styles/app-guard.css'

/**
 * 顶部「正在重连后端…」细条（q1125）：后端断开 / 重启时出现，连上后显示 1.5 秒「已重新连上后端」再自动消失。
 * 断开判定和探测都在 lib/api.ts（连续 2 次连不上算断开，之后每 3 秒探一次 /health）。
 */
export default function BackendReconnectBar() {
  const [down, setDown] = useState(false)
  const [back, setBack] = useState(false)
  const [since, setSince] = useState(0)
  const [now, setNow] = useState(() => Date.now())
  const [retrying, setRetrying] = useState(false)
  const wasDown = useRef(false)

  useEffect(
    () =>
      subscribeBackendDown((next) => {
        if (next && !wasDown.current) {
          setSince(Date.now())
          setNow(Date.now())
        }
        setBack(!next && wasDown.current)
        wasDown.current = next
        setDown(next)
      }),
    [],
  )

  /* 断开期间每秒刷新「已断开 N 秒」 */
  useEffect(() => {
    if (!down) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [down])

  useEffect(() => {
    if (!back) return
    const timer = window.setTimeout(() => setBack(false), 1500)
    return () => window.clearTimeout(timer)
  }, [back])

  if (!down && !back) return null
  if (!down) {
    return (
      <div className="sf-reconnect-bar is-back" role="status" aria-live="polite">
        已重新连上后端
      </div>
    )
  }
  const seconds = Math.max(0, Math.round((now - since) / 1000))
  const hint = restartHint()
  return (
    <div className="sf-reconnect-bar" role="status" aria-live="polite" title={`后端没有响应，${hint}`}>
      <span className="sf-reconnect-dot" aria-hidden="true" />
      <span>正在重连后端…</span>
      {seconds >= 5 ? <span className="sf-reconnect-sub">已断开 {seconds} 秒</span> : null}
      {seconds >= 20 ? <span className="sf-reconnect-sub">一直连不上：{hint}</span> : null}
      <button
        type="button"
        className="sf-reconnect-btn"
        disabled={retrying}
        onClick={() => {
          setRetrying(true)
          void retryBackendNow().finally(() => setRetrying(false))
        }}
      >
        {retrying ? '连接中…' : '立即重试'}
      </button>
    </div>
  )
}

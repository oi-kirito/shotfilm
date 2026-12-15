import { useEffect, useRef, useState } from 'react'

/**
 * 值「变成」target 的那一刻返回 true，持续 ms 毫秒后自动变回 false。
 * 首次挂载时本来就是 target 不算（打开页面时已失败 / 已完成的卡片不会集体抖动、闪光）。
 *
 * 用法：
 *   const justFailed = useJustBecame(clip.video_status, 'failed')
 *   const justDone = useJustBecame(clip.video_status, 'ready')
 *   <div className={`sf-clip${justFailed ? ' sf-just-failed' : ''}${justDone ? ' sf-just-done' : ''}`}>
 * 动效样式（.sf-just-failed 抖一次 / .sf-just-done 绿边 + 对勾）在 styles/motion.css。
 */
export function useJustBecame<T>(value: T, target: T, ms = 700): boolean {
  const prev = useRef(value)
  const [on, setOn] = useState(false)
  useEffect(() => {
    const was = prev.current
    prev.current = value
    if (value === target && was !== target) {
      setOn(true)
      const id = window.setTimeout(() => setOn(false), ms)
      return () => window.clearTimeout(id)
    }
    if (value !== target) setOn(false)
    return undefined
  }, [value, target, ms])
  return on
}

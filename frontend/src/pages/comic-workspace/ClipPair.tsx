import { useEffect, useRef, useState, type SyntheticEvent } from 'react'
import './ClipCompareDialog.css'

// 两个播放器都能解码后再开放进度条。跳转历史版或切点会重新挂载这对播放器。
export function useClipPair(first: string, second: string) {
  const a = useRef<HTMLVideoElement>(null)
  const b = useRef<HTMLVideoElement>(null)
  const [durations, setDurations] = useState([0, 0])
  const [playing, setPlaying] = useState(false)
  const [buffering, setBuffering] = useState(false)
  const [error, setError] = useState('')
  const [slowLoad, setSlowLoad] = useState(false)
  const ready = durations[0] > 0 && !buffering && !error

  function pause() {
    a.current?.pause()
    b.current?.pause()
    setPlaying(false)
  }

  function checkMedia() {
    const left = a.current, right = b.current
    if (!left || !right) return
    if (left.error || right.error) {
      pause()
      setError((left.error ? first : second) + ' 加载失败')
    } else if ([left, right].every(v => v.readyState >= 3 && Number.isFinite(v.duration) && v.duration > 0)) {
      const fixed = [left, right].find(v => !v.seekable.length || v.seekable.end(v.seekable.length - 1) === 0)
      if (fixed) {
        pause()
        setError((fixed === left ? first : second) + ' 暂不支持跳转，无法精确对照')
        return
      }
      if (!durations[0]) setDurations([left.duration, right.duration])
      setBuffering(false)
      setSlowLoad(false)
    }
  }

  function onWaiting(e: SyntheticEvent<HTMLVideoElement>) {
    if (playing && !e.currentTarget.seeking && e.currentTarget.readyState < 3) {
      pause()
      setBuffering(true)
    }
  }

  useEffect(() => {
    if (ready || error || slowLoad) return
    const timer = window.setTimeout(() => setSlowLoad(true), 8000)
    return () => window.clearTimeout(timer)
  }, [ready, error, slowLoad])

  useEffect(() => {
    const left = a.current!, right = b.current!
    // 命中预览缓存时，canplay 可能在弹窗挂载前已经触发。
    checkMedia()
    function hide() { if (document.hidden) pause() }
    document.addEventListener('visibilitychange', hide)
    return () => {
      document.removeEventListener('visibilitychange', hide)
      left.pause()
      right.pause()
    }
  }, [])

  const mediaEvents = { onCanPlay: checkMedia, onWaiting, onError: checkMedia }
  function status(retry: () => void) {
    if (ready) return null
    return (
      <div className="sh-compare-status" role={error ? 'alert' : 'status'}>
        {error || (slowLoad ? '视频加载较慢' : buffering ? '正在缓冲，已暂停播放' : '正在加载视频…')}
        {(error || slowLoad) && <button type="button" onClick={retry}>重试</button>}
      </div>
    )
  }
  return { a, b, ready, playing, setPlaying, pause, setError, durations, mediaEvents, status }
}

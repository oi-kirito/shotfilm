import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { Repeat2, X } from 'lucide-react'
import type { ShotReplay } from '../lib/shotReplay'
import { useShotLoop } from '../lib/useShotLoop'

/** 复用当前播放层。只在复看时接管结束事件，退出后还原片段走带。 */
export default function ShotReplayBar({ videoRef, shot, time, duration, onSeek, onReplay }: {
  videoRef: RefObject<HTMLVideoElement | null> | null
  shot: ShotReplay
  time: number
  duration: number
  onSeek: (seconds: number) => void
  onReplay: (shot: ShotReplay | null) => void
}) {
  const [slow, setSlow] = useState(false)
  const bar = useRef<HTMLDivElement>(null)
  const { start, label } = shot
  const end = duration > 0 ? Math.min(duration, shot.end) : shot.end

  useLayoutEffect(() => {
    const player = bar.current?.parentElement
    if (!player) return
    const bounds = player.getBoundingClientRect()
    if (bounds.top < 0 || bounds.bottom > window.innerHeight) player.scrollIntoView({ block: 'center' })
  }, [shot])

  useEffect(() => {
    const video = videoRef?.current
    if (!video) return
    video.playbackRate = slow ? 0.5 : 1
    return () => { video.playbackRate = 1 }
  }, [videoRef, slow])

  useShotLoop(videoRef, shot, onReplay)

  const position = Math.max(start, Math.min(time, end))
  function seek(to: number) {
    const video = videoRef?.current
    if (!video) return
    video.pause()
    video.currentTime = Math.max(start, Math.min(to, end - 0.01))
    onSeek(video.currentTime)
  }
  return (
    <div ref={bar} className="sf-fbar sh-replay-bar" role="group" aria-label="按分镜时间复看"
      onKeyDown={event => {
        event.stopPropagation()
        if (event.key === 'Escape') onReplay(null)
      }}>
      <strong title={`按分镜时间复看 ${label}，实际切点可能有偏差`}><Repeat2 size={14} />{label}</strong>
      <input type="range" min={start} max={Math.max(start, end)} step={0.1} value={position}
        aria-label={`${label} 复看进度`} aria-valuetext={`${position.toFixed(2)} 秒`}
        onKeyDown={event => {
          const step = event.shiftKey ? 1 : 0.1
          const current = videoRef?.current?.currentTime ?? position
          const to = { Home: start, End: end, ArrowLeft: current - step, ArrowRight: current + step }[event.key]
          if (to === undefined) return
          event.preventDefault()
          seek(to)
        }}
        onChange={event => seek(Number(event.target.value))} />
      <span title={`片段内第 ${position.toFixed(2)} 秒`}>{(position - start).toFixed(1)} / {Math.max(0, end - start).toFixed(1)}s</span>
      <button type="button" aria-label="半速复看" aria-pressed={slow} onClick={() => setSlow(value => !value)}>0.5×</button>
      <button type="button" onClick={() => onReplay(null)} aria-label="退出复看" title="退出复看，恢复片段进度条">
        <X size={14} />退出
      </button>
    </div>
  )
}

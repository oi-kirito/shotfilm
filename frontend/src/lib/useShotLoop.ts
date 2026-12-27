import { useEffect, type RefObject } from 'react'
import type { ShotReplay } from './shotReplay'
import { useToast } from './store'

export type LoopRange = Pick<ShotReplay, 'start' | 'end' | 'label'>

/** 逐镜复看和审片标记共用播放区间。暂停时停止检查，退出时清理播放事件。 */
export function useShotLoop(
  videoRef: RefObject<HTMLVideoElement | null> | null,
  range: LoopRange | null,
  onReplay: (value: null) => void,
) {
  const toast = useToast()
  useEffect(() => {
    if (!range) return
    const shot = range
    const video = videoRef?.current
    let disposed = false
    let frame = 0
    function stop(message: string) {
      toast.warn(message)
      onReplay(null)
    }
    const timer = window.setTimeout(() => stop('成片加载较慢，等画面出现后再点复看'), 8000)
    if (!video) return () => clearTimeout(timer)
    function loop() {
      if (!video || video.paused) return
      if (!video.seeking && video.currentTime >= shot.end && shot.end < video.duration) video.currentTime = shot.start
      frame = requestAnimationFrame(loop)
    }
    function startLoop() {
      cancelAnimationFrame(frame)
      loop()
    }
    function playShot() {
      if (!video) return
      clearTimeout(timer)
      if (!Number.isFinite(video.duration) || !video.seekable.length) {
        stop('这条成片暂时无法按时间定位，请使用整段播放')
        return
      }
      if (shot.start >= video.duration) {
        stop(`成片只有 ${video.duration.toFixed(1)} 秒，未覆盖${shot.label}的计划起点`)
        return
      }
      video.currentTime = shot.start
      void video.play().catch(error => {
        if (!disposed && error.name !== 'AbortError') stop('复看未能开始，请先点击画面播放')
      })
    }
    video.addEventListener('playing', startLoop)
    video.addEventListener('ended', playShot)
    if (video.error) stop('成片加载失败，暂时无法复看')
    else if (video.readyState >= 2) playShot()
    // 刚拖过进度条时 readyState 会短暂回落，已加载的视频不会再发 loadeddata。
    else video.addEventListener('canplay', playShot, { once: true })
    return () => {
      disposed = true
      clearTimeout(timer)
      cancelAnimationFrame(frame)
      video.removeEventListener('canplay', playShot)
      video.removeEventListener('playing', startLoop)
      video.removeEventListener('ended', playShot)
      video.pause()
    }
  }, [videoRef, range, onReplay, toast])
}

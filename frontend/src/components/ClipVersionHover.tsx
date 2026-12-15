/* 分镜编辑页时间轴：鼠标停在片段卡上时，卡片上方弹出「历史版本」浮层（照 SHUO 截图）。
   - 只给出过 ≥2 版成片的片段用；数据走现有的 GET render-versions，不加新接口。
   - 当前选中的片段直接用工作台已经拉好的 renderVersions（和预览区「‹ x/y ›」同一份）；
     其他片段第一次悬停时拉一次并缓存，cacheKey 变了（出了新片 / 设为当前 / 删版本）就重拉。
   - 点某一版只回调 onPick(clipId, index, versionId)，由工作台按预览区左右切版本的同一套逻辑处理。
   - 浮层挂到 body（时间轴横向 overflow 会裁切），position: fixed，靠窗口边缘时自动挪回来。 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { get, mediaUrl, thumbUrl } from '../lib/api'
import type { ClipRenderVersion } from '../lib/types'

export type ClipVersionHoverTarget = {
  clipId: string
  /** 浮层标题，例如「片段03」 */
  label: string
  /** 片段卡在视口里的位置（悬停那一刻取的） */
  rect: DOMRect
}

/** 悬停计时：进卡片稍等一下再弹，离开卡片 / 浮层后稍等一下再收（中间那道缝不算离开） */
export function useClipVersionHover(openDelay = 260, closeDelay = 220) {
  const [target, setTarget] = useState<ClipVersionHoverTarget | null>(null)
  const openTimer = useRef<number | null>(null)
  const closeTimer = useRef<number | null>(null)
  const clear = useCallback(() => {
    if (openTimer.current) window.clearTimeout(openTimer.current)
    if (closeTimer.current) window.clearTimeout(closeTimer.current)
    openTimer.current = null
    closeTimer.current = null
  }, [])
  const enter = useCallback((next: ClipVersionHoverTarget) => {
    clear()
    openTimer.current = window.setTimeout(() => setTarget(next), openDelay)
  }, [clear, openDelay])
  const leave = useCallback(() => {
    if (openTimer.current) window.clearTimeout(openTimer.current)
    openTimer.current = null
    if (closeTimer.current) window.clearTimeout(closeTimer.current)
    closeTimer.current = window.setTimeout(() => setTarget(null), closeDelay)
  }, [closeDelay])
  /** 鼠标进了浮层：取消收起 */
  const hold = useCallback(() => {
    if (closeTimer.current) window.clearTimeout(closeTimer.current)
    closeTimer.current = null
  }, [])
  const close = useCallback(() => {
    clear()
    setTarget(null)
  }, [clear])
  useEffect(() => clear, [clear])
  return { target, enter, leave, hold, close }
}

type Props = {
  projectId: string
  target: ClipVersionHoverTarget
  /** 当前选中片段时传工作台那份版本列表（含当前，新→旧，只留有成片的） */
  versions?: ClipRenderVersion[]
  /** 正在播放的是第几版（下标，0 = 最新/当前）；不传就标后端的当前版本 */
  activeIndex?: number
  /** 数据变了就重拉（不是当前片段时用） */
  cacheKey?: string
  onPick: (clipId: string, index: number, versionId: string | null) => void
  onHold: () => void
  onLeave: () => void
  onClose: () => void
}

const cache = new Map<string, { key: string; items: ClipRenderVersion[] }>()

export default function ClipVersionHover({
  projectId, target, versions, activeIndex, cacheKey = '', onPick, onHold, onLeave, onClose,
}: Props) {
  const { clipId } = target
  const cached = cache.get(clipId)
  const [fetched, setFetched] = useState<ClipRenderVersion[] | null>(
    cached && cached.key === cacheKey ? cached.items : null,
  )
  const [failed, setFailed] = useState(false)
  const boxRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)

  useEffect(() => {
    if (versions) return
    const hit = cache.get(clipId)
    if (hit && hit.key === cacheKey) {
      setFetched(hit.items)
      return
    }
    let stop = false
    setFetched(null)
    setFailed(false)
    get<{ items: ClipRenderVersion[] }>(`/projects/${projectId}/clips/${clipId}/render-versions`)
      .then((out) => {
        if (stop) return
        /* 和预览区同一个过滤：只留有成片的，下标才对得上 */
        const items = (out.items || []).filter((v) => v.video_url)
        cache.set(clipId, { key: cacheKey, items })
        setFetched(items)
      })
      .catch(() => {
        if (!stop) setFailed(true)
      })
    return () => {
      stop = true
    }
  }, [projectId, clipId, cacheKey, versions])

  const items = versions ?? fetched ?? []
  const active = activeIndex ?? items.findIndex((v) => v.is_current)

  /* 放在卡片正上方；左右不出窗口，上面放不下就放到卡片下面 */
  useLayoutEffect(() => {
    const box = boxRef.current
    if (!box) return
    const w = box.offsetWidth
    const h = box.offsetHeight
    const r = target.rect
    const left = Math.max(8, Math.min(r.left + r.width / 2 - w / 2, window.innerWidth - w - 8))
    const above = r.top - h - 8
    const top = above >= 8 ? above : Math.min(r.bottom + 8, window.innerHeight - h - 8)
    setPos({ left, top })
  }, [target.rect, items.length, failed])

  /* 时间轴滚动、窗口缩放时位置就不对了，直接收起 */
  useEffect(() => {
    const off = (e: Event) => {
      if (boxRef.current && e.target instanceof Node && boxRef.current.contains(e.target)) return
      onClose()
    }
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('scroll', off, true)
    window.addEventListener('resize', off)
    window.addEventListener('keydown', esc)
    return () => {
      window.removeEventListener('scroll', off, true)
      window.removeEventListener('resize', off)
      window.removeEventListener('keydown', esc)
    }
  }, [onClose])

  /* 拉回来发现不到 2 版（比如刚删了），就不弹 */
  if (!failed && fetched && !versions && items.length < 2) return null
  if (versions && versions.length < 2) return null

  return createPortal(
    <div
      ref={boxRef}
      className="sh-verpop"
      role="dialog"
      aria-label={`${target.label} 历史版本`}
      style={pos ? { left: pos.left, top: pos.top } : { left: -9999, top: -9999 }}
      onMouseEnter={onHold}
      onMouseLeave={onLeave}
      /* 11-26 打磨16：别让滚轮冒泡到工作台（会滚动整页、浮层跟着被关掉）；左右滑动看更多版本照常 */
      onWheel={(e) => e.stopPropagation()}
    >
      <div className="sh-verpop-head">
        <b>{target.label}</b>
        <span>{items.length ? `${items.length} 个版本` : ''}</span>
      </div>
      {failed ? (
        <div className="sh-verpop-empty">历史版本读取失败，请稍后再试</div>
      ) : !items.length ? (
        <div className="sh-verpop-empty">正在读取历史版本…</div>
      ) : (
        <div className="sh-verpop-row">
          {items.map((v, k) => {
            const on = k === active
            const n = items.length - k
            const thumb = v.first_frame_url || ''
            return (
              <button
                key={v.id ?? `cur-${k}`}
                type="button"
                className={`sh-verpop-item${on ? ' on' : ''}`}
                aria-current={on ? 'true' : undefined}
                title={on ? `版本 ${n}（当前播放）` : `切换到版本 ${n}`}
                onClick={() => {
                  if (!on) onPick(clipId, k, v.id)
                  onClose()
                }}
              >
                <span className="sh-verpop-thumb">
                  {thumb ? (
                    <img src={thumbUrl(thumb, 240)} alt="" loading="lazy" decoding="async" />
                  ) : v.video_url ? (
                    <video
                      src={`${mediaUrl(v.video_url).split('#')[0]}#t=0.001`}
                      preload="metadata"
                      muted
                      playsInline
                      aria-hidden="true"
                    />
                  ) : null}
                </span>
                <span className="sh-verpop-cap">
                  <b>版本 {n}</b>
                  <em>{on ? '当前播放' : '点击切换'}</em>
                </span>
              </button>
            )
          })}
        </div>
      )}
    </div>,
    document.body,
  )
}

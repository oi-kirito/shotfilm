import { useEffect, useRef, useState } from 'react'
import { IconChevron, IconClose } from './Icons'

/** mm:ss */
function clock(sec: number) {
  const s = Math.max(0, Math.round(Number(sec) || 0))
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
}

/** 全屏放大查看：图片看原图，视频带控件放大播放。
 *
 * 点背景 / 点关闭 / 按 Esc 都退出；点画面本身不退出（不然拖进度条就关了）。
 * 复用同一套，别各页面自己搓一层 —— 层级（z-index）和键盘行为就容易走样。
 */
export default function Lightbox({
  open,
  src,
  kind = 'image',
  title,
  previewSrc,
  onEnded,
  onClose,
  onPrev,
  onNext,
  offsetSec = 0,
  totalSec = 0,
  label = '',
}: {
  open: boolean
  src: string
  kind?: 'image' | 'video'
  title?: string
  /** 原图解码前先铺小图，避免放大时短暂黑屏。 */
  previewSrc?: string
  /** 视频播完时叫一声（全屏连播用它续下一段）；不传就只放这一段 */
  onEnded?: () => void
  /** 放大播放里切上一段 / 下一段；不传就不显示那颗按钮（到头了） */
  onPrev?: () => void
  onNext?: () => void
  /** 整集时码：这一段在全集里从第几秒开始、全集多长（原生控件只显示本段自己的时长） */
  offsetSec?: number
  totalSec?: number
  label?: string
  onClose: () => void
}) {
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
      /* 全屏看的时候也要能翻段：← 上一段 / → 下一段（到头了就没反应） */
      if (e.key === 'ArrowLeft' && onPrev) {
        e.preventDefault()
        onPrev()
      }
      if (e.key === 'ArrowRight' && onNext) {
        e.preventDefault()
        onNext()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose, onPrev, onNext])

  /* 视频双缓冲：换段时先把新的一段挂到另一层，等它出画面了再显示。
     以前是 `key={src}` 把 <video> 重建，全屏连播换段必然黑一下 ——
     用户报「多段之间放大不连续，突然切一下体感不好」。 */
  const aRef = useRef<HTMLVideoElement | null>(null)
  const bRef = useRef<HTMLVideoElement | null>(null)
  const refs = [aRef, bRef]
  const [layers, setLayers] = useState<[string, string]>(['', ''])
  const [active, setActive] = useState(0)
  /* 放大播放里的时间码：原生控件只能显示这一段自己的 0:03/0:10，用户要看的是
     整集时码，所以叠一个小标签自己算（用户报「不能两个片段时间么」）。 */
  const [now, setNow] = useState(0)
  const [imageReady, setImageReady] = useState(false)
  const want = useRef(-1)
  const layersRef = useRef(layers)
  layersRef.current = layers
  const activeRef = useRef(active)
  activeRef.current = active

  /* 关掉时把两层都按停，别在后台接着出声 */
  useEffect(() => {
    if (open) return
    for (const r of refs) r.current?.pause()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  useEffect(() => {
    setImageReady(false)
  }, [open, src])

  /* 换源：已经挂过的层直接切过去（并从头播），否则让空闲层去加载 */
  useEffect(() => {
    if (!open || kind !== 'video' || !src) return
    const ls = layersRef.current
    const found = ls.indexOf(src)
    if (found >= 0) {
      want.current = -1
      setActive(found)
      const el = refs[found].current
      if (el) {
        el.currentTime = 0
        setNow(0)
        void el.play().catch(() => {})
      }
      return
    }
    const idle = ls[0] === '' ? 0 : ls[1] === '' ? 1 : activeRef.current === 0 ? 1 : 0
    want.current = idle
    setLayers((p) => {
      if (p[idle] === src) return p
      const n: [string, string] = [p[0], p[1]]
      n[idle] = src
      return n
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, kind, src])

  const activate = (i: number) => {
    want.current = -1
    setActive(i)
    setNow(0)
    const el = refs[i].current
    if (el) {
      el.currentTime = 0
      void el.play().catch(() => {})
    }
  }

  if (!open || !src) return null
  return (
    <div
      className="sf-lightbox"
      onClick={(e) => {
        /* q1126u：点背景关闭后不再把这次点击冒到外面（放大层写在卡片里面，冒上去可能又把它打开） */
        e.stopPropagation()
        onClose()
      }}
      role="dialog"
      aria-modal="true"
      aria-label={title || '放大查看'}
    >
      <div className="sf-lightbox-hud" onClick={(e) => e.stopPropagation()}>
        <div className="sf-lightbox-meta">
          {title ? (
            <span className="sf-lightbox-title" title={title}>
              {title}
            </span>
          ) : null}
          {kind === 'video' && totalSec > 0 ? (
            <span className="sf-lightbox-time">
              {label ? `${label} · ` : ''}
              {clock(offsetSec + now)}/{clock(totalSec)}
            </span>
          ) : null}
        </div>
        <button
          type="button"
          className="sf-lightbox-close"
          onClick={onClose}
          title="关闭（Esc）"
          aria-label="关闭预览"
        >
          <IconClose size={18} />
        </button>
      </div>
      {kind === 'video' ? (
        <div className="sf-lightbox-stack">
          {[0, 1].map((i) => (
            <video
              key={i}
              ref={refs[i]}
              className="sf-lightbox-media"
              src={layers[i] || undefined}
              controls={i === active}
              playsInline
              preload="auto"
              autoPlay={i === active}
              style={{
                opacity: i === active ? 1 : 0,
                pointerEvents: i === active ? 'auto' : 'none',
              }}
              /* 本层加载出画面了，且正等它 → 切过去（新的一段这时才起播） */
              onLoadedData={() => {
                if (want.current === i) activate(i)
              }}
              onTimeUpdate={(e) => {
                if (i === activeRef.current) setNow(e.currentTarget.currentTime)
              }}
              onEnded={() => {
                if (i === activeRef.current) onEnded?.()
              }}
              onClick={(e) => e.stopPropagation()}
            />
          ))}
        </div>
      ) : (
        <div
          className={`sf-lightbox-image${previewSrc && !imageReady ? ' is-loading' : ''}`}
        >
          {previewSrc && !imageReady ? (
            <img
              className="sf-lightbox-image-preview"
              src={previewSrc}
              alt=""
              aria-hidden="true"
              decoding="async"
            />
          ) : null}
          <img
            className={`sf-lightbox-media${imageReady ? ' is-ready' : ''}`}
            src={src}
            alt={title || ''}
            decoding="async"
            onLoad={() => setImageReady(true)}
            onError={() => setImageReady(true)}
            onClick={(e) => e.stopPropagation()}
          />
        </div>
      )}
      {/* 全屏里也要能翻段：左右两颗圆钮（到头就不显示）。Esc 关闭，← / → 同样能翻。 */}
      {kind === 'video' && onPrev ? (
        <button
          type="button"
          className="sf-lightbox-nav prev"
          title="上一段（←）"
          aria-label="上一段"
          onClick={(e) => {
            e.stopPropagation()
            onPrev()
          }}
        >
          <IconChevron size={22} />
        </button>
      ) : null}
      {kind === 'video' && onNext ? (
        <button
          type="button"
          className="sf-lightbox-nav next"
          title="下一段（→）"
          aria-label="下一段"
          onClick={(e) => {
            e.stopPropagation()
            onNext()
          }}
        >
          <IconChevron size={22} />
        </button>
      ) : null}
    </div>
  )
}

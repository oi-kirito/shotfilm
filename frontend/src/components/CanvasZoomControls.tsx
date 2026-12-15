import { useEffect, useRef, useState, type RefObject } from 'react'
import { Check, Focus, Maximize, Minus, Plus } from 'lucide-react'
import { MIN_ZOOM } from './BeefCanvas'

const MIN_PERCENT = Math.round(MIN_ZOOM * 100)

type Props = {
  labelRef: RefObject<HTMLButtonElement | null>
  initialZoom: number
  hasSelection: boolean
  getZoom: () => number
  onZoom: (zoom: number) => void
  onStep: (direction: 'in' | 'out') => void
  onFit: () => void
  onFocus: () => void
}

export default function CanvasZoomControls({
  labelRef, initialZoom, hasSelection, getZoom, onZoom, onStep, onFit, onFocus,
}: Props) {
  const [open, setOpen] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)
  /* 滑杆跟着缩放走：页面只更新百分比文字（不触发重渲染），这里监听文字变化来同步 */
  const [slider, setSlider] = useState(Math.round(initialZoom * 100))
  useEffect(() => {
    const label = labelRef.current
    if (!label || typeof MutationObserver === 'undefined') return
    const sync = () => {
      const value = parseInt(label.textContent || '', 10)
      if (Number.isFinite(value)) setSlider(value)
    }
    const observer = new MutationObserver(sync)
    observer.observe(label, { childList: true, characterData: true, subtree: true })
    return () => observer.disconnect()
  }, [labelRef])

  useEffect(() => {
    if (!open) return
    const closeOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !menuRef.current?.contains(event.target)) {
        setOpen(false)
      }
    }
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      setOpen(false)
      labelRef.current?.focus()
    }
    document.addEventListener('pointerdown', closeOutside)
    document.addEventListener('keydown', closeOnEscape, true)
    return () => {
      document.removeEventListener('pointerdown', closeOutside)
      document.removeEventListener('keydown', closeOnEscape, true)
    }
  }, [open, labelRef])

  function choose(action: () => void) {
    setOpen(false)
    action()
    labelRef.current?.focus()
  }

  return (
    <>
      <button
        type="button"
        className={`sf-canvas-mobile-zoom-tool sf-canvas-zoom-out-tool${slider <= MIN_PERCENT ? ' is-limit' : ''}`}
        title={slider <= MIN_PERCENT ? `已经缩到最小（${MIN_PERCENT}%）` : '缩小'}
        aria-label="缩小"
        onClick={() => onStep('out')}
      >
        <Minus size={14} />
      </button>
      <input
        type="range"
        className="sh-zoom-slider"
        min={MIN_PERCENT}
        max={240}
        step={1}
        value={Math.max(MIN_PERCENT, Math.min(240, slider))}
        aria-label="缩放比例"
        title="拖动缩放"
        onChange={(event) => {
          const value = Number(event.currentTarget.value)
          setSlider(value)
          onZoom(value / 100)
        }}
      />
      <div
        className="sf-canvas-zoom-menu"
        ref={menuRef}
        onBlur={(event) => {
          if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) {
            setOpen(false)
          }
        }}
      >
        <button
          type="button"
          ref={labelRef}
          className="sf-canvas-mobile-zoom-tool sf-canvas-zoom-value"
          title="缩放与定位"
          aria-label="缩放与定位"
          aria-expanded={open}
          aria-controls="canvas-zoom-options"
          onClick={() => {
            if (!open) setSlider(Math.round(getZoom() * 100))
            setOpen(!open)
          }}
        >
          {Math.round(initialZoom * 100)}%
        </button>
        {open && (
          <div id="canvas-zoom-options" className="sf-canvas-zoom-options" role="group" aria-label="缩放选项">
            <button type="button" onClick={() => choose(onFit)}>
              <Maximize size={14} /><span>适应全部</span>
            </button>
            <button type="button" disabled={!hasSelection} aria-keyshortcuts="Shift+F" title={hasSelection ? '定位选中节点 (Shift+F)' : '先在画布上点选一个节点'} onClick={() => choose(onFocus)}>
              <Focus size={14} /><span>定位选中节点</span>
            </button>
            {/* 打磨17：灰掉的原因以前只在悬停提示里（灰按钮的悬停提示很多浏览器不显示） */}
            {hasSelection ? null : <small className="sf-canvas-zoom-why">先在画布上点选一个节点，才能定位</small>}
            <hr />
            {[MIN_PERCENT, 25, 50, 75, 100, 150, 200].map((percent) => (
              <button
                type="button"
                key={percent}
                aria-pressed={slider === percent}
                onClick={() => choose(() => onZoom(percent / 100))}
              >
                <span>{percent}%</span>
                {slider === percent && <Check size={14} />}
              </button>
            ))}
          </div>
        )}
      </div>
      <button
        type="button"
        className={`sf-canvas-mobile-zoom-tool sf-canvas-zoom-in-tool${slider >= 240 ? ' is-limit' : ''}`}
        title={slider >= 240 ? '已经放到最大（240%）' : '放大'}
        aria-label="放大"
        onClick={() => onStep('in')}
      >
        <Plus size={14} />
      </button>
    </>
  )
}

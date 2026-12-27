import { useRef, useState } from 'react'
import { ZoomIn, ZoomOut } from 'lucide-react'
import './MediaMagnifier.css'

export default function MediaMagnifier({ label }: { label: string }) {
  const [zoom, setZoom] = useState(false)
  const focus = useRef({ x: 50, y: 50 })
  const drag = useRef({ x: 0, y: 0, moved: false })
  function move(el: HTMLElement, x: number, y: number) {
    const clamp = (v: number) => Math.min(100, Math.max(0, v))
    focus.current = { x: clamp(x), y: clamp(y) }
    el.parentElement?.style.setProperty('--detail-origin', focus.current.x + '% ' + focus.current.y + '%')
  }
  return <button type="button" className="sf-media-zoom" aria-label={'放大' + label} aria-pressed={zoom}
    title={zoom ? '拖动或用方向键查看细节，点按还原' : '点按放大' + label}
    onKeyDown={e => {
      if (!zoom || e.ctrlKey || e.altKey || e.metaKey) return
      const dx = e.key === 'ArrowLeft' ? -10 : e.key === 'ArrowRight' ? 10 : 0
      const dy = e.key === 'ArrowUp' ? -10 : e.key === 'ArrowDown' ? 10 : 0
      if (!dx && !dy) return
      e.stopPropagation()
      e.preventDefault()
      move(e.currentTarget, focus.current.x + dx, focus.current.y + dy)
    }}
    onPointerDown={e => {
      if (e.button !== 0 || !e.isPrimary) return
      drag.current = { x: e.clientX, y: e.clientY, moved: false }
      if (zoom) e.currentTarget.setPointerCapture(e.pointerId)
    }}
    onPointerMove={e => {
      if (!zoom || !e.currentTarget.hasPointerCapture(e.pointerId)) return
      const dx = drag.current.x - e.clientX, dy = drag.current.y - e.clientY
      if (!drag.current.moved && Math.hypot(dx, dy) < 4) return
      const el = e.currentTarget
      move(el, focus.current.x + 100 * dx / (el.clientWidth * 1.5), focus.current.y + 100 * dy / (el.clientHeight * 1.5))
      drag.current = { x: e.clientX, y: e.clientY, moved: true }
    }}
    onClick={e => {
      if (e.detail && drag.current.moved) return
      if (!zoom) {
        const r = e.currentTarget.getBoundingClientRect()
        move(e.currentTarget, e.detail ? 100 * (e.clientX - r.left) / r.width : 50, e.detail ? 100 * (e.clientY - r.top) / r.height : 50)
      }
      setZoom(!zoom)
    }}>
    {zoom ? <ZoomOut size={15} /> : <ZoomIn size={15} />}
  </button>
}

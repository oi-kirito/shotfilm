import { useEffect, useLayoutEffect, useState, type ComponentProps } from 'react'
import { createPortal } from 'react-dom'
import { mediaUrl, thumbUrl } from '../../lib/api'

// 顶部参考图和可编辑提示词里的 @ 引用共用一个预览，避免悬停时重绘整条时间轴。
export default function ClipReferenceBox({ clipId, children, ...props }: ComponentProps<'div'> & { clipId?: string }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const [preview, setPreview] = useState<HTMLElement | null>(null)
  useLayoutEffect(() => setAnchor(null), [clipId])

  useEffect(() => {
    if (!anchor) return
    const close = () => setAnchor(null)
    const timer = window.setTimeout(() => {
      if (anchor.isConnected) setPreview(anchor)
    }, 140)
    window.addEventListener('scroll', close, true)
    window.addEventListener('resize', close)
    window.addEventListener('blur', close)
    window.addEventListener('keydown', close, true)
    return () => {
      window.clearTimeout(timer)
      setPreview(null)
      window.removeEventListener('scroll', close, true)
      window.removeEventListener('resize', close)
      window.removeEventListener('blur', close)
      window.removeEventListener('keydown', close, true)
    }
  }, [anchor])

  function reference(target: EventTarget | null) {
    if (!(target instanceof Element) || target.closest('.sf-prompt-inline-ref-remove')) return null
    return target.closest<HTMLElement>('[data-preview-url]:not([data-preview-url=""])')
  }

  return (
    <div {...props}
      onPointerMove={e => {
        if (e.pointerType === 'touch' || e.buttons) return
        const next = reference(e.target)
        if (next !== anchor) setAnchor(next)
      }}
      onPointerOut={e => {
        if (reference(e.relatedTarget) !== anchor) setAnchor(null)
      }}
      onPointerDownCapture={() => setAnchor(null)}
      onFocus={e => { if (e.target.matches(':focus-visible')) setAnchor(reference(e.target)) }}
      onBlur={() => setAnchor(null)}
    >
      {children}
      {preview && preview === anchor && preview.isConnected && createPortal(
        <ReferencePreview anchor={preview} />, document.body,
      )}
    </div>
  )
}

function ReferencePreview({ anchor }: { anchor: HTMLElement }) {
  const url = anchor.dataset.previewUrl!
  const title = anchor.dataset.previewTitle
  const rect = anchor.getBoundingClientRect()
  const grid = anchor.closest('.sh-ref-grid, .sh-shotchar-row')?.getBoundingClientRect()
  const width = Math.min(360, window.innerWidth - 24)
  // 九宫格旁边留空时放在右边。行内引用放在上方或下方，不盖住正在看的那行。
  const beside = grid && grid.right + width + 24 <= window.innerWidth
  const above = !beside && rect.top >= window.innerHeight - rect.bottom
  const room = beside ? window.innerHeight : above ? rect.top : window.innerHeight - rect.bottom
  const imageHeight = Math.min(270, room - 68)
  const left = beside ? grid.right + 12
    : Math.max(12, Math.min(rect.left + (rect.width - width) / 2, window.innerWidth - width - 12))
  const top = beside ? Math.max(12, Math.min(grid.top, window.innerHeight - imageHeight - 56))
    : above ? rect.top - 10 : rect.bottom + 10
  return (
    <div className="sh-ref-preview" data-testid="clip-reference-preview" role="img" aria-label={`预览 ${title}`}
      style={{ width, top, left, transform: above ? 'translateY(-100%)' : undefined }}>
      <img src={thumbUrl(url, 640)} alt="" style={{ maxHeight: imageHeight }}
        onError={e => {
          const image = e.currentTarget
          if (image.getAttribute('src') !== mediaUrl(url)) image.src = mediaUrl(url)
          else image.hidden = true
        }} />
      <div><strong>{title}</strong><span>{anchor.dataset.previewHint || (anchor.closest('.sh-shotchar-row') ? '角色定妆图' : anchor.dataset.mentionToken ? '点击放大' : '点击编辑素材')}</span></div>
    </div>
  )
}

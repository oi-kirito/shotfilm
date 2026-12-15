import { useEffect, type ReactNode } from 'react'

export default function Modal({
  open,
  title,
  onClose,
  children,
  footer,
  width,
}: {
  open: boolean
  title: string
  onClose: () => void
  children: ReactNode
  footer?: ReactNode
  width?: number
}) {
  // Esc 关闭（键盘用户不用摸鼠标去点右上角）；弹窗里的下拉菜单开着时 Esc 只关菜单（ChipSelect 会 preventDefault）
  useEffect(() => {
    if (!open) return
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape' && !e.defaultPrevented) onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open, onClose])

  /* 打磨17（q1126z）：打开时把焦点放进弹窗（原来还停在被遮住的页面按钮上，Tab 会在背后乱跳），关掉后回到打开它的那个按钮。
     只跟 open 走：onClose 每次渲染都是新函数，放进依赖会在打字时把焦点抢走 */
  useEffect(() => {
    if (!open) return
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const boxes = document.querySelectorAll<HTMLElement>('.ad-modal')
    const box = boxes[boxes.length - 1]
    if (box && !box.contains(document.activeElement)) box.focus({ preventScroll: true })
    return () => {
      if (prev && prev.isConnected) prev.focus({ preventScroll: true })
    }
  }, [open])

  if (!open) return null
  return (
    // 只在遮罩本身上按下并松开才关：在输入框里拖选文字拖到遮罩上松手，不该把填了一半的表单关掉
    <div
      className="ad-mask"
      onMouseDown={(e) => {
        ;(e.currentTarget as HTMLDivElement).dataset.down = e.target === e.currentTarget ? '1' : ''
      }}
      onClick={(e) => {
        const downOnMask = (e.currentTarget as HTMLDivElement).dataset.down === '1'
        if (downOnMask && e.target === e.currentTarget) onClose()
      }}
    >
      <div
        className="ad-modal"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        style={width ? { maxWidth: width } : undefined}
        onKeyDown={(e) => {
          /* Tab / Shift+Tab 只在弹窗里转 */
          if (e.key !== 'Tab') return
          const items = Array.from(
            e.currentTarget.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), textarea:not([disabled]), a[href]'),
          )
          if (!items.length) return
          const first = items[0]
          const last = items[items.length - 1]
          if (e.shiftKey && (document.activeElement === first || document.activeElement === e.currentTarget)) {
            e.preventDefault()
            last.focus()
          } else if (!e.shiftKey && document.activeElement === last) {
            e.preventDefault()
            first.focus()
          }
        }}
      >
        <div className="ad-modal-head">
          <h3>{title}</h3>
          <div className="ad-grow" />
          <button className="ad-btn ghost sm" onClick={onClose} title="关闭（Esc）">
            关闭
          </button>
        </div>
        <div className="ad-modal-body">{children}</div>
        {footer && <div className="ad-modal-foot">{footer}</div>}
      </div>
    </div>
  )
}

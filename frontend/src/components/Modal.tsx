import { useEffect, useId, useRef, type ReactNode, type RefObject } from 'react'
import { IconClose } from './Icons'

/* 打开中的弹窗栈：Esc 只关最上面那一个 */
const openStack: symbol[] = []

const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[contenteditable="true"]',
  '[tabindex]:not([tabindex="-1"])',
].join(',')

function focusableIn(root: HTMLElement) {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (el) => el.getClientRects().length > 0 && !el.closest('[inert]'),
  )
}

/* 弹窗里展开的下拉、或者叠在上面的「确认 / 输入」询问框，Esc 应该先关它们，而不是把整个弹窗关掉 */
/* q1126z：加上模型选择器的浮层（.mp-layer）。它的 Esc 监听挂在 document 上，比这里挂在 window 上的晚一步，
   原来在项目设置里打开模型下拉按 Esc，会把整个项目设置弹窗一起关掉 */
function hasNestedLayerOpen() {
  return !!document.querySelector('.sf-cs-menu-portal, .sf-chip-select.open, .sf-ask-mask, .sf-lightbox, .mp-layer, .sf-node-mention-menu')
}

export function useModalFocus(open: boolean, dialogRef: RefObject<HTMLElement | null>, onClose: () => void) {
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  useEffect(() => {
    if (!open) return
    const token = Symbol('modal')
    openStack.push(token)
    /* 记住打开前的焦点，关闭后还给它：键盘用户不用从页面顶部重新 Tab 一遍 */
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null
    /* 等子组件自己的 autoFocus 生效后再判断；焦点不在弹窗里才把焦点放到弹窗本身 */
    const frame = window.requestAnimationFrame(() => {
      const dialog = dialogRef.current
      if (dialog && !dialog.contains(document.activeElement)) dialog.focus({ preventScroll: true })
    })
    const onKey = (event: KeyboardEvent) => {
      if (openStack[openStack.length - 1] !== token) return
      if (event.key === 'Escape') {
        /* 中文输入法选词时按 Esc 只是取消候选，不关弹窗 */
        if (event.isComposing || event.keyCode === 229) return
        if (event.target instanceof HTMLInputElement && event.target.type === 'search' && event.target.value) return
        if (hasNestedLayerOpen()) return
        event.preventDefault()
        event.stopPropagation()
        closeRef.current()
        return
      }
      if (event.key !== 'Tab') return
      /* Tab 在弹窗内循环，不会跑到被遮罩挡住的页面上 */
      const dialog = dialogRef.current
      if (!dialog) return
      const active = document.activeElement
      /* 焦点在挂到 body 上的下拉菜单里时不干预，交给菜单自己处理 */
      if (active && active !== document.body && active !== dialog && !dialog.contains(active)) return
      const items = focusableIn(dialog)
      if (!items.length) {
        event.preventDefault()
        return
      }
      const first = items[0]
      const last = items[items.length - 1]
      if (event.shiftKey && (active === first || active === dialog || active === document.body)) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && (active === last || active === document.body)) {
        event.preventDefault()
        first.focus()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.cancelAnimationFrame(frame)
      window.removeEventListener('keydown', onKey, true)
      const index = openStack.indexOf(token)
      if (index >= 0) openStack.splice(index, 1)
      /* 叠在上层的弹窗关掉时，焦点回到下层弹窗里原来那个按钮；最后一个关掉时回到页面上 */
      if (before && before.isConnected && before !== document.body) {
        window.requestAnimationFrame(() => {
          if (before.isConnected) before.focus({ preventScroll: true })
        })
      }
    }
  }, [open, dialogRef])
}

export default function Modal({
  open,
  title,
  sub,
  onClose,
  children,
  footer,
  width,
}: {
  open: boolean
  title: string
  /** 标题下的一行说明，没有就不占位 */
  sub?: string
  onClose: () => void
  children: ReactNode
  footer?: ReactNode
  width?: number
}) {
  const dialogRef = useRef<HTMLDivElement>(null)
  const titleId = useId()
  /* 按下发生在遮罩上才算「点外部」：从弹窗里拖选文字拖到外面松手不会误关 */
  const downOnMask = useRef(false)
  useModalFocus(open, dialogRef, onClose)
  if (!open) return null
  return (
    <div
      className="sf-mask"
      onMouseDown={(e) => { downOnMask.current = e.target === e.currentTarget }}
      onClick={(e) => {
        if (e.target === e.currentTarget && downOnMask.current) onClose()
        downOnMask.current = false
      }}
    >
      <div
        ref={dialogRef}
        className="sf-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        style={width ? { maxWidth: width } : undefined}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="sf-modal-head">
          <div className="sf-modal-title">
            {/* 标题过长时单行省略，悬停看全文 */}
            <h3 id={titleId} title={title}>{title}</h3>
            {sub ? <div className="sf-modal-sub" title={sub}>{sub}</div> : null}
          </div>
          <div className="sf-grow" />
          <button type="button" className="sf-iconbtn" onClick={onClose} title="关闭（Esc）" aria-label="关闭">
            <IconClose size={14} />
          </button>
        </div>
        <div className="sf-modal-body">{children}</div>
        {footer && <div className="sf-modal-foot">{footer}</div>}
      </div>
    </div>
  )
}

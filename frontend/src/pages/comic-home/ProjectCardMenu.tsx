import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'
import { createPortal } from 'react-dom'

export type CardMenuItem =
  | { kind?: 'item'; key: string; label: string; icon: ReactNode; hint?: string; danger?: boolean; disabled?: boolean; onSelect: () => void }
  | { kind: 'sep'; key: string }

/**
 * 项目卡片的 ⋯ 菜单（首页专用）。
 *
 * - 挂到 body 上 fixed 定位，贴着 ⋯ 按钮弹出，不会被卡片 overflow 裁掉、也不会把下一排卡片挤开；
 * - 下方放不下就向上翻，右边放不下就向左对齐，始终留 8px 边距不出屏；
 * - 点外部 / Esc / 滚动容器滚动 / 窗口缩放都会收起；
 * - ↑↓ Home End 切换焦点，Enter 选中，Tab 收起；关闭后焦点回到 ⋯ 按钮。
 * 「同一时间只开一个」由父组件只保存一个 menuId 保证。
 */
export default function ProjectCardMenu({
  anchor,
  point,
  items,
  onClose,
  label,
}: {
  /** ⋯ 按钮；右键打开时传 point，anchor 用来还焦点 */
  anchor: HTMLElement | null
  point?: { x: number; y: number } | null
  items: CardMenuItem[]
  onClose: () => void
  label: string
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ top: number; left: number; up: boolean } | null>(null)
  const closeRef = useRef(onClose)
  closeRef.current = onClose

  useLayoutEffect(() => {
    const menu = ref.current
    if (!menu) return
    const place = () => {
      const edge = 8
      const gap = 6
      const w = menu.offsetWidth
      const h = menu.offsetHeight
      const vw = window.innerWidth
      const vh = window.innerHeight
      let top: number
      let left: number
      let up = false
      if (point) {
        left = point.x + w + edge > vw ? point.x - w : point.x
        up = point.y + h + edge > vh && point.y - h >= edge
        top = up ? point.y - h : point.y
      } else if (anchor) {
        const r = anchor.getBoundingClientRect()
        /* 默认右对齐 ⋯ 按钮（按钮在卡片右上角）；左边放不下才改左对齐 */
        left = r.right - w
        if (left < edge) left = r.left
        const below = vh - r.bottom - gap - edge
        const above = r.top - gap - edge
        up = h > below && above > below
        top = up ? r.top - gap - h : r.bottom + gap
      } else return
      left = Math.max(edge, Math.min(left, vw - w - edge))
      top = Math.max(edge, Math.min(top, vh - h - edge))
      setPos({ top, left, up })
    }
    place()
    window.addEventListener('resize', place)
    return () => window.removeEventListener('resize', place)
  }, [anchor, point])

  /* 打开后焦点给第一项，键盘用户可以直接 ↑↓ */
  useEffect(() => {
    const first = ref.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')
    first?.focus({ preventScroll: true })
  }, [])

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node
      if (ref.current?.contains(t) || anchor?.contains(t)) return
      closeRef.current()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        closeRef.current()
        anchor?.focus({ preventScroll: true })
      }
    }
    /* 列表滚动时菜单会和按钮错位：直接收起，比跟着漂移更不容易误点 */
    const onScroll = (e: Event) => {
      if (ref.current && e.target instanceof Node && ref.current.contains(e.target)) return
      closeRef.current()
    }
    const onBlur = () => closeRef.current()
    document.addEventListener('mousedown', onDown, true)
    document.addEventListener('keydown', onKey, true)
    document.addEventListener('scroll', onScroll, true)
    window.addEventListener('blur', onBlur)
    return () => {
      document.removeEventListener('mousedown', onDown, true)
      document.removeEventListener('keydown', onKey, true)
      document.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('blur', onBlur)
    }
  }, [anchor])

  function onMenuKey(e: ReactKeyboardEvent<HTMLDivElement>) {
    const buttons = Array.from(ref.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') || [])
    if (!buttons.length) return
    const i = buttons.indexOf(document.activeElement as HTMLButtonElement)
    let next = -1
    if (e.key === 'ArrowDown') next = (i + 1) % buttons.length
    else if (e.key === 'ArrowUp') next = (i - 1 + buttons.length) % buttons.length
    else if (e.key === 'Home') next = 0
    else if (e.key === 'End') next = buttons.length - 1
    else if (e.key === 'Tab') {
      e.preventDefault()
      onClose()
      anchor?.focus({ preventScroll: true })
      return
    }
    if (next >= 0) {
      e.preventDefault()
      buttons[next].focus()
    }
  }

  return createPortal(
    <div
      ref={ref}
      className={`sh-cmenu${pos?.up ? ' is-up' : ''}`}
      role="menu"
      aria-label={label}
      style={{ top: pos?.top ?? -9999, left: pos?.left ?? -9999, visibility: pos ? 'visible' : 'hidden' }}
      onKeyDown={onMenuKey}
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
    >
      {items.map((item) =>
        item.kind === 'sep' ? (
          <div key={item.key} className="sh-cmenu-sep" role="separator" />
        ) : (
          <button
            key={item.key}
            type="button"
            role="menuitem"
            className={`sh-cmenu-item${item.danger ? ' danger' : ''}`}
            title={item.hint}
            disabled={item.disabled}
            onClick={() => {
              onClose()
              item.onSelect()
            }}
          >
            <span className="ico" aria-hidden="true">{item.icon}</span>
            <span className="lb">{item.label}</span>
          </button>
        ),
      )}
    </div>,
    document.body,
  )
}

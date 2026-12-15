import { useEffect, useRef, useState, type CSSProperties } from 'react'

export type ChipOption = { value: string; label: string; disabled?: boolean }

/**
 * 管理端的自绘下拉，跟用户端 ChipSelect 同一套外观：
 * 胶囊按钮 + 深色圆角菜单 + 右侧打勾。
 *
 * 原生 select 的弹层由操作系统绘制，样式改不动，在深色主题里会弹出一块
 * 浅色的系统菜单。这里换成按钮 + 自绘列表，颜色、圆角、动效都跟站点一致。
 */
export default function ChipSelect({
  value,
  options,
  onChange,
  title,
  align = 'left',
  className = '',
  disabled = false,
  style,
}: {
  value: string
  options: ChipOption[]
  onChange: (v: string) => void
  title?: string
  /** 菜单往哪边展开。靠页面右侧的下拉传 right，否则会顶出视口 */
  align?: 'left' | 'right'
  className?: string
  disabled?: boolean
  style?: CSSProperties
}) {
  const [open, setOpen] = useState(false)
  const boxRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    function onDocDown(e: MouseEvent) {
      if (!boxRef.current?.contains(e.target as Node)) setOpen(false)
    }
    function onDocKey(e: KeyboardEvent) {
      if (e.key !== 'Escape') return
      /* 打磨17（q1126z）：在弹窗里按 Esc 只关菜单、不连弹窗一起关（Modal 看 defaultPrevented），焦点回到按钮 */
      e.preventDefault()
      setOpen(false)
      boxRef.current?.querySelector<HTMLButtonElement>('.ad-cs-btn')?.focus({ preventScroll: true })
    }
    document.addEventListener('mousedown', onDocDown)
    document.addEventListener('keydown', onDocKey, true)
    /* 打开时焦点放到当前选中的那一项，↑ ↓ 直接选、回车确认（原来只能用鼠标） */
    const box = boxRef.current
    const target =
      box?.querySelector<HTMLButtonElement>('.ad-cs-opt.on:not(:disabled)') ||
      box?.querySelector<HTMLButtonElement>('.ad-cs-opt:not(:disabled)')
    target?.focus({ preventScroll: true })
    return () => {
      document.removeEventListener('mousedown', onDocDown)
      document.removeEventListener('keydown', onDocKey, true)
    }
  }, [open])

  const cur = options.find((o) => o.value === value)

  return (
    <div
      className={`ad-chip-select${open ? ' open' : ''}${className ? ' ' + className : ''}`}
      ref={boxRef}
      style={style}
    >
      <button
        type="button"
        className="ad-cs-btn"
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
        title={title || cur?.label || value}
        aria-haspopup="listbox"
        aria-expanded={open}
      >
        <span className="ad-cs-value">{cur?.label ?? value}</span>
        <svg
          className="ad-cs-caret"
          width={12}
          height={12}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.7}
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="m6 9.5 6 6 6-6" />
        </svg>
      </button>
      {open && !disabled && (
        <div
          className={`ad-cs-menu ${align}`}
          role="listbox"
          onKeyDown={(e) => {
            if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') return
            e.preventDefault()
            const opts = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('.ad-cs-opt:not(:disabled)'))
            if (!opts.length) return
            const i = opts.findIndex((el) => el === document.activeElement)
            const n = opts.length
            const j = e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : e.key === 'ArrowDown' ? (i + 1) % n : (i - 1 + n) % n
            opts[j].focus()
          }}
        >
          {options.map((o) => (
            <button
              key={o.value}
              type="button"
              role="option"
              aria-selected={o.value === value}
              disabled={o.disabled}
              className={`ad-cs-opt${o.value === value ? ' on' : ''}`}
              title={o.label}
              onClick={() => {
                if (o.disabled) return
                onChange(o.value)
                setOpen(false)
                boxRef.current?.querySelector<HTMLButtonElement>('.ad-cs-btn')?.focus({ preventScroll: true })
              }}
            >
              <span className="ad-grow">{o.label}</span>
              {o.value === value && (
                <svg
                  width={13}
                  height={13}
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={2.6}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M4 12.5 9.5 18 20 6.5" />
                </svg>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

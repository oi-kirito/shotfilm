import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { IconCheck, IconChevron } from './Icons'

export type ChipOption = {
  value: string
  label: string
  /** 收起状态使用的短名称；完整名称仍保留在菜单和 title 中。 */
  displayLabel?: string
  disabled?: boolean
  /** 右侧辅助信息，例如模型预计耗时 */
  meta?: string
}

/**
 * 自绘的胶囊下拉，用来替掉原生 <select>。
 *
 * 原生 select 的弹层是操作系统画的：样式改不动、点开还有肉眼可见的延迟，
 * 在深色主题里会突兀地弹出一块浅色系统菜单。这里换成按钮 + 自绘列表，
 * 外观、动效、键盘行为（Esc 关闭、点外面关闭）都归自己管。
 */
export default function ChipSelect({
  label,
  ariaLabel,
  value,
  options,
  onChange,
  title,
  placeholder,
  align = 'left',
  className = '',
  disabled = false,
  dark = false,
  menuVariant = 'default',
  menuWidth,
  menuMaxHeight,
}: {
  /** 左侧的小字说明，如「尺寸」。不传就只显示当前值 */
  label?: string
  ariaLabel?: string
  value: string
  options: ChipOption[]
  onChange: (v: string) => void
  title?: string
  placeholder?: string
  /** 菜单往哪边展开。顶栏靠右的胶囊要传 right，否则会顶出视口 */
  align?: 'left' | 'right'
  className?: string
  disabled?: boolean
  /** portal 菜单脱离画布 DOM 后仍可按深色主题渲染 */
  dark?: boolean
  menuVariant?: 'default' | 'model'
  /** 菜单宽度；不传时与触发按钮同宽，模型菜单可显式加宽 */
  menuWidth?: number
  /** 菜单最大高度；长列表应主动限高，避免铺满视口 */
  menuMaxHeight?: number
}) {
  const [open, setOpen] = useState(false)
  const [placement, setPlacement] = useState<{
    top: number
    left: number
    width: number
    maxHeight: number
    up: boolean
  } | null>(null)
  const boxRef = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const keyboardPick = useRef(false)

  useEffect(() => {
    if (disabled) setOpen(false)
    else if (!open && keyboardPick.current) {
      // 保存期间触发按钮可能临时禁用。恢复后只接回丢失的焦点，不抢走用户的新焦点。
      keyboardPick.current = false
      if (document.activeElement === document.body) focusTrigger()
    }
  }, [disabled, open])

  useEffect(() => {
    if (!open) return
    function onDocDown(e: MouseEvent) {
      const target = e.target as Node
      if (!boxRef.current?.contains(target) && !menuRef.current?.contains(target)) {
        setOpen(false)
      }
    }
    function onDocKey(e: KeyboardEvent) {
      if (e.key === 'Escape' && !e.isComposing && e.keyCode !== 229) {
        /* q1126u：焦点在菜单里时，关掉后把焦点还给触发按钮（键盘用户不会被丢回页面最前面） */
        const inMenu = !!menuRef.current?.contains(document.activeElement)
        setOpen(false)
        if (inMenu) focusTrigger()
      }
    }
    document.addEventListener('mousedown', onDocDown)
    document.addEventListener('keydown', onDocKey)
    return () => {
      document.removeEventListener('mousedown', onDocDown)
      document.removeEventListener('keydown', onDocKey)
    }
  }, [open])

  // 菜单挂到 body 上并用 fixed 定位，避免被弹窗滚动区或 overflow:hidden 裁掉。
  useLayoutEffect(() => {
    if (!open) {
      setPlacement(null)
      return
    }
    const box = boxRef.current
    const menu = menuRef.current
    if (!box || !menu) return
    const boxEl = box
    const menuEl = menu

    function updatePlacement(event?: Event) {
      // 列表自身滚动不会改变按钮位置。重新量高会临时取消限高，把滚动位置重置到顶部。
      if (event?.target === menuEl) return
      const button = boxEl.querySelector('button')
      const anchor = (button || boxEl).getBoundingClientRect()
      const edge = 8
      const viewportWidth = window.innerWidth
      const viewportHeight = window.innerHeight
      /* q1126z：按钮已经被滚出屏幕（比如设置弹窗里往下滚了一大截），菜单不再贴在屏幕边上悬着，直接收起 */
      if (anchor.bottom < 0 || anchor.top > viewportHeight) {
        const inMenu = menuEl.contains(document.activeElement)
        setOpen(false)
        if (inMenu) focusTrigger()
        return
      }
      let boundaryBottom = viewportHeight - edge
      /* q1126z：设置弹窗底部有「更改会自动保存 · 完成」那一条，和普通弹窗的底栏一样算作下边界，靠下的下拉改成往上翻 */
      const modalFoot = boxEl.closest('.sf-modal')?.querySelector('.sf-modal-foot')
        || boxEl.closest('.sh-set')?.querySelector('.sh-set-foot')
      if (modalFoot) {
        const footTop = modalFoot.getBoundingClientRect().top
        if (footTop > anchor.top && footTop < boundaryBottom) boundaryBottom = footTop - 6
      }

      const gap = 6
      /* p12：菜单至少和按钮一样宽，选项长时按内容加宽（最多 360px），不再把「小说转剧本」挤成两行。
         显式传了 menuWidth 的（模型菜单）照旧用传入的宽度。 */
      /* p12ui1：先定宽度、再按这个宽度量高度。以前先量高度（那时还没换行）再收窄宽度，
         窄了以后选项换行变高、出现滚动条，滚动条又吃掉宽度，于是「小说转剧本」照样被挤成两行，
         而且菜单高度停在没换行时的高度、明明下面还有空间也要滚动。 */
      let natural = 0
      if (menuWidth == null) {
        const prev = menuEl.style.width
        menuEl.style.width = 'max-content'
        /* +2：小数像素取整误差，免得最长那一项差 1px 换行 */
        natural = Math.ceil(menuEl.getBoundingClientRect().width) + 2
        menuEl.style.width = prev
      }
      const maxWidth = Math.max(0, viewportWidth - edge * 2)
      const measureHeight = (w: number) => {
        const prevW = menuEl.style.width
        const prevH = menuEl.style.maxHeight
        menuEl.style.width = `${w}px`
        menuEl.style.maxHeight = 'none'
        /* scrollHeight 不含上下边框，而 max-height 按 border-box 算：不补上边框会差 2px，平白多出滚动条 */
        const h = menuEl.scrollHeight + (menuEl.offsetHeight - menuEl.clientHeight)
        menuEl.style.width = prevW
        menuEl.style.maxHeight = prevH
        return h
      }
      let width = Math.min(menuWidth ?? Math.max(anchor.width, Math.min(natural, 360)), maxWidth)
      const down = Math.max(0, boundaryBottom - anchor.bottom - gap)
      const up = Math.max(0, anchor.top - edge - gap)
      const fullHeight = measureHeight(width)
      const desiredHeight = Math.min(fullHeight, menuMaxHeight ?? Number.POSITIVE_INFINITY)
      /* 资产详情同一行的参数菜单统一向上展开，避免选项少的往下、选项多的往上，
         看起来像菜单在上下乱跳。空间不足时仍回退到可用方向。 */
      /* 11-24：片段编辑区底栏（视频模型 / 首帧方式）也统一朝上，和模型选择器一致，不压住下面的时间轴 */
      const inParameterRow = !!boxEl.closest('.sf-airow, .sh-ed-bar')
      const placeUp = inParameterRow ? up > 0 : desiredHeight > down && up > down
      const available = Math.max(0, placeUp ? up : down)
      const maxHeight = Math.max(1, Math.min(desiredHeight, available))
      /* 要滚动时给滚动条留出宽度（只对按内容定宽的菜单），免得滚动条把文字挤到换行 */
      if (menuWidth == null && fullHeight > maxHeight + 1) {
        const scrollbar = Math.max(12, menuEl.offsetWidth - menuEl.clientWidth)
        width = Math.min(Math.max(width, Math.min(natural + scrollbar, 360 + scrollbar)), maxWidth)
      }
      const preferredLeft = align === 'right' ? anchor.right - width : anchor.left
      const left = Math.max(edge, Math.min(preferredLeft, viewportWidth - width - edge))
      const top = placeUp
        ? Math.max(edge, anchor.top - gap - maxHeight)
        : Math.min(anchor.bottom + gap, viewportHeight - maxHeight - edge)

      setPlacement({ top, left, width, maxHeight, up: placeUp })
    }

    updatePlacement()
    window.addEventListener('resize', updatePlacement)
    document.addEventListener('scroll', updatePlacement, true)
    return () => {
      window.removeEventListener('resize', updatePlacement)
      document.removeEventListener('scroll', updatePlacement, true)
    }
  }, [open, options.length, align, menuWidth, menuMaxHeight, dark, menuVariant])

  /* q1126u：键盘操作。菜单挂在 body 最后面，原来按 Tab 走不进去，键盘用户选不了。
     现在：用键盘打开（Enter / 空格 / ↓ ↑）时焦点放到当前选项上；↑ ↓ 换选项、Home / End 到头尾、
     Enter 选中，Esc / Tab 关掉并回到触发按钮。只是普通函数，没有新加 hook。 */
  function focusTrigger() {
    boxRef.current?.querySelector<HTMLButtonElement>('.sf-cs-btn')?.focus({ preventScroll: true })
  }
  function optionButtons(): HTMLButtonElement[] {
    const nodes = menuRef.current?.querySelectorAll<HTMLButtonElement>('.sf-cs-opt:not(:disabled)')
    return nodes ? Array.from(nodes) : []
  }
  function focusOption(step: number) {
    const list = optionButtons()
    if (!list.length) return
    const at = list.findIndex((el) => el === document.activeElement)
    const next = at < 0
      ? Math.max(0, list.findIndex((el) => el.classList.contains('on')))
      : (at + step + list.length) % list.length
    list[next]?.focus()
  }
  function openByKeyboard() {
    setOpen(true)
    /* 菜单先隐藏着量好位置再显示，等两帧（显示出来以后）再放焦点 */
    window.requestAnimationFrame(() => window.requestAnimationFrame(() => focusOption(0)))
  }

  const cur = options.find((o) => o.value === value)
  const currentLabel = cur?.label ?? placeholder ?? value
  const shownLabel = cur?.displayLabel ?? currentLabel

  return (
    <div
      className={`sf-chip-select${open ? ' open' : ''}${dark ? ' is-dark' : ''}${className ? ' ' + className : ''}`}
      ref={boxRef}
    >
      <button
        type="button"
        className="sf-cs-btn"
        disabled={disabled}
        onClick={(event) => {
          /* detail 为 0：是键盘（Enter / 空格）按的，打开后把焦点放进菜单 */
          if (!open && event.detail === 0) openByKeyboard()
          else setOpen((v) => !v)
        }}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
          event.preventDefault()
          event.stopPropagation()
          if (open) focusOption(0)
          else openByKeyboard()
        }}
        title={title || cur?.label || value}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
      >
        {label && <span className="sf-cs-label">{label}</span>}
        <span className="sf-cs-value">{shownLabel}</span>
        <IconChevron size={12} className="sf-cs-caret" />
      </button>
      {open &&
        !disabled &&
        createPortal(
          <div
            ref={menuRef}
            className={`sf-cs-menu sf-cs-menu-portal${placement?.up ? ' is-up' : ''}${dark ? ' is-dark' : ''}${menuVariant === 'model' ? ' is-model-menu' : ''}`}
            style={{
              top: placement?.top ?? -9999,
              left: placement?.left ?? -9999,
              width: placement?.width,
              maxHeight: placement?.maxHeight,
              visibility: placement ? 'visible' : 'hidden',
            }}
            role="listbox"
            aria-label={ariaLabel || label || title || currentLabel}
            onWheel={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              const key = event.key
              if (key !== 'ArrowDown' && key !== 'ArrowUp' && key !== 'Home' && key !== 'End' && key !== 'Tab') return
              /* 菜单是 portal 出去的：按键会顺着组件树冒到外面的弹窗 / 画布，这里处理过就拦住 */
              event.preventDefault()
              event.stopPropagation()
              event.nativeEvent.stopPropagation()
              if (key === 'Tab') {
                setOpen(false)
                focusTrigger()
                return
              }
              const list = optionButtons()
              if (!list.length) return
              if (key === 'Home') list[0].focus()
              else if (key === 'End') list[list.length - 1].focus()
              else focusOption(key === 'ArrowDown' ? 1 : -1)
            }}
          >
            {options.map((o) => (
              <button
                key={o.value}
                type="button"
                role="option"
                aria-selected={o.value === value}
                disabled={o.disabled}
                className={`sf-cs-opt${o.value === value ? ' on' : ''}`}
                title={o.label}
                onClick={(event) => {
                  if (o.disabled) return
                  keyboardPick.current = event.detail === 0
                  onChange(o.value)
                  setOpen(false)
                }}
              >
                {menuVariant === 'model' && (
                  <span className="sf-cs-model-glyph" aria-hidden="true">
                    <i />
                    <i />
                    <i />
                  </span>
                )}
                <span className="sf-grow">{o.label}</span>
                {o.meta && <span className="sf-cs-option-meta">{o.meta}</span>}
                {o.value === value && <IconCheck size={13} className="sf-cs-option-check" />}
              </button>
            ))}
          </div>,
          document.body,
        )}
    </div>
  )
}

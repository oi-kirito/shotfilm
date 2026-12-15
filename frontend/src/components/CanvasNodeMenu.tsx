import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Blocks, ChevronLeft, ChevronRight, Clapperboard, Pin, PinOff, Search, Upload, X } from 'lucide-react'
import type { CanvasGraphNodeType } from '../lib/types'

type MenuItem = {
  type: CanvasGraphNodeType
  label: string
  searchTerms: string
  icon: ReactNode
  /** 功能节点的一行说明（可选） */
  desc?: string
}

/** 不对应节点类型的功能入口（例如「剧本分镜」交给 Agent），放在「功能节点」子菜单里 */
export type MenuExtra = {
  key: string
  label: string
  desc?: string
  searchTerms?: string
  icon: ReactNode
  badge?: string
  /** 放进哪个子菜单：影视创作（剧本工坊等）或功能节点，默认功能节点 */
  group?: SubGroup
  onSelect: () => void
}

type SubGroup = 'film' | 'function'
const SUB_GROUPS: Array<{ key: SubGroup; label: string; icon: ReactNode }> = [
  { key: 'film', label: '影视创作', icon: <Clapperboard size={15} /> },
  { key: 'function', label: '功能节点', icon: <Blocks size={15} /> },
]

type Props = {
  x: number
  y: number
  title?: string
  items: MenuItem[]
  extras?: MenuExtra[]
  onSelect: (type: CanvasGraphNodeType) => void | Promise<void>
  onImport?: () => void
  pinned?: boolean
  onPin?: () => void
  onClose: () => void
}

/* 生成类节点放在主列；其余（合成视频、项目素材……）和 extras 收进「功能节点」子菜单 */
const BASIC_TYPES = new Set<CanvasGraphNodeType>(['prompt', 'image_generation', 'video_generation', 'audio_generation'])

type Choice =
  | { kind: 'node'; key: string; type: CanvasGraphNodeType; label: string; searchTerms: string; icon: ReactNode; desc?: string; group: 'basic' | SubGroup }
  | { kind: 'extra'; key: string; label: string; searchTerms: string; icon: ReactNode; desc?: string; badge?: string; group: SubGroup; run: () => void }
  | { kind: 'import'; key: string; label: string; searchTerms: string; icon: ReactNode; group: 'tail' }

export default function CanvasNodeMenu({
  x, y, title = '添加节点', items, extras = [], onSelect, onImport, pinned = false, onPin, onClose,
}: Props) {
  const menuRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const listId = useId()
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const [busy, setBusy] = useState(false)
  const [subOpen, setSubOpen] = useState<SubGroup | null>(null)
  /* 不搜索时只有一处高亮：主列第 mainIndex 行，或（level=sub 时）子菜单第 subIndex 项。
     以前鼠标悬停（subOpen）和键盘高亮（activeIndex）是两套状态，会出现「高亮在图像、却展开着影视创作」 */
  const [level, setLevel] = useState<'main' | 'sub'>('main')
  const [mainIndex, setMainIndex] = useState(0)
  const [subIndex, setSubIndex] = useState(0)
  const [subTop, setSubTop] = useState(0)
  const groupRowRefs = useRef<Partial<Record<SubGroup, HTMLDivElement | null>>>({})
  /* 悬停意图：鼠标斜着从「影视创作」移向子菜单时会擦过「功能节点」或离开菜单一小段，
     这时不要立刻切换 / 关闭子菜单，给一点时间让鼠标到达 */
  const hoverTimer = useRef<number | null>(null)
  function clearHoverTimer() {
    if (hoverTimer.current !== null) window.clearTimeout(hoverTimer.current)
    hoverTimer.current = null
  }
  /* delay=0 立即切换；否则留一点缓冲（约 150ms），鼠标斜着移向子菜单时擦过别的行不会误关 */
  function hoverGroup(group: SubGroup | null, delay = 150) {
    clearHoverTimer()
    if (delay <= 0) {
      setSubOpen(group)
      return
    }
    hoverTimer.current = window.setTimeout(() => {
      hoverTimer.current = null
      setSubOpen(group)
    }, delay)
  }
  useEffect(() => clearHoverTimer, [])
  const [placement, setPlacement] = useState({ x, y })
  /* 菜单靠近右边缘时，子菜单改到左侧展开 */
  const [flipSub, setFlipSub] = useState(false)
  const [compact, setCompact] = useState(false)
  const term = query.trim().toLowerCase()

  /* 键盘顺序 = 主列（生成节点）→ 功能节点 → 上传文件，和视觉顺序一致 */
  const all: Choice[] = [
    ...items.filter((item) => BASIC_TYPES.has(item.type)).map((item) => ({ kind: 'node' as const, key: item.type, group: 'basic' as const, ...item })),
    ...SUB_GROUPS.flatMap(({ key: group }) => [
      ...(group === 'function'
        ? items.filter((item) => !BASIC_TYPES.has(item.type)).map((item) => ({ kind: 'node' as const, key: item.type, group, ...item }))
        : []),
      ...extras.filter((extra) => (extra.group || 'function') === group).map((extra) => ({
        kind: 'extra' as const, key: `extra:${extra.key}`, group, label: extra.label, desc: extra.desc,
        badge: extra.badge, icon: extra.icon, searchTerms: extra.searchTerms || '', run: extra.onSelect,
      })),
    ]),
    ...(onImport ? [{
      kind: 'import' as const, key: 'import', group: 'tail' as const, label: '导入本地素材',
      searchTerms: '上传文件 导入 本地 素材 import upload local file', icon: <Upload size={15} />,
    }] : []),
  ]
  const words = term.split(/\s+/)
  /* 名称和别名优先，避免搜「分镜」按回车却打开说明中提到分镜的剧本工坊。 */
  const direct: Choice[] = []
  const related: Choice[] = []
  if (term) {
    for (const item of all) {
      const names = `${item.label} ${item.searchTerms} ${item.kind === 'extra' ? item.badge || '' : ''}`.toLowerCase()
      const desc = 'desc' in item ? item.desc?.toLowerCase() : ''
      if (words.every((word) => names.includes(word))) direct.push(item)
      else if (desc && words.every((word) => names.includes(word) || desc.includes(word))) related.push(item)
    }
  }
  const choices = term ? [...direct, ...related] : all
  const active = Math.min(activeIndex, Math.max(0, choices.length - 1))
  // 固定侧栏直接列出所有节点，和搜索结果共用一套键盘操作。
  const searching = pinned || Boolean(term)
  /* 主列的行：生成节点 → 影视创作 / 功能节点（各一行，带子菜单）→ 上传文件 */
  type MainRow =
    | { kind: 'opt'; key: string; item: Choice }
    | { kind: 'group'; key: string; group: SubGroup; label: string; icon: ReactNode; members: Choice[] }
  const mainRows: MainRow[] = searching ? [] : [
    ...choices.filter((item) => item.group === 'basic').map((item) => ({ kind: 'opt' as const, key: item.key, item })),
    ...SUB_GROUPS
      .map((group) => ({ kind: 'group' as const, key: `group:${group.key}`, group: group.key, label: group.label, icon: group.icon, members: choices.filter((item) => item.group === group.key) }))
      .filter((row) => row.members.length > 0),
    ...choices.filter((item) => item.group === 'tail').map((item) => ({ kind: 'opt' as const, key: item.key, item })),
  ]
  const mainActive = Math.min(mainIndex, Math.max(0, mainRows.length - 1))
  /* 子菜单只跟着 subOpen 走；subOpen 只会被「指向 / 选中带子菜单的那一行」打开 */
  const openGroup: SubGroup | null = searching || (compact && level !== 'sub') ? null : subOpen
  const subChoices = openGroup ? choices.filter((item) => item.group === openGroup) : []
  const showSub = subChoices.length > 0
  const inlineSub = compact && showSub
  const subLabel = SUB_GROUPS.find((group) => group.key === openGroup)?.label
  const subActive = Math.min(subIndex, Math.max(0, subChoices.length - 1))
  const activeId = searching
    ? (choices.length ? `${listId}-${active}` : undefined)
    : level === 'sub' && showSub ? `${listId}-s-${subActive}` : (mainRows.length ? `${listId}-m-${mainActive}` : undefined)
  function openSub(group: SubGroup) {
    clearHoverTimer()
    setSubOpen(group)
    setSubIndex(0)
    setLevel('sub')
  }
  function closeSub() {
    clearHoverTimer()
    setSubOpen(null)
    setLevel('main')
  }

  /* 子菜单顶部和触发它的那一行对齐（之前固定贴在菜单顶部，看起来是偏的） */
  useLayoutEffect(() => {
    if (!openGroup || compact) return
    const row = groupRowRefs.current[openGroup]
    const main = menuRef.current?.querySelector<HTMLElement>('.sh-add-main')
    if (!row || !main) return
    let top = row.getBoundingClientRect().top - main.getBoundingClientRect().top - 9
    /* 打磨17：小屏上靠下打开时，子菜单（功能节点有十来项）以前会伸出画布下沿被裁掉；往上挪到能放下为止 */
    const sub = menuRef.current?.querySelector<HTMLElement>('.sh-add-sub')
    const parent = menuRef.current?.offsetParent as HTMLElement | null
    if (sub && parent) {
      const mainTop = main.getBoundingClientRect().top
      const parentRect = parent.getBoundingClientRect()
      const maxTop = parentRect.bottom - 8 - sub.offsetHeight - mainTop
      const minTop = parentRect.top + 8 - mainTop
      top = Math.max(minTop, Math.min(top, maxTop))
    }
    setSubTop((current) => (current === top ? current : top))
  }, [openGroup, placement.y, compact])

  useLayoutEffect(() => {
    if (pinned) return
    const menu = menuRef.current
    const parent = menu?.offsetParent as HTMLElement | null
    if (!menu || !parent) return
    const place = () => {
      const next = {
        x: Math.max(8, Math.min(x, parent.clientWidth - menu.offsetWidth - 8)),
        y: Math.max(8, Math.min(y, parent.clientHeight - menu.offsetHeight - 8)),
      }
      setPlacement((current) => current.x === next.x && current.y === next.y ? current : next)
      /* 两边都放不下第二列时，在原位进入子菜单。 */
      const rightSpace = parent.clientWidth - next.x - menu.offsetWidth
      setFlipSub(rightSpace < 250)
      setCompact(Math.max(next.x, rightSpace) < 250 || parent.clientHeight < 400)
    }
    place()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(place)
    observer.observe(menu)
    observer.observe(parent)
    return () => observer.disconnect()
  }, [x, y, pinned])

  useEffect(() => {
    searchRef.current?.focus()
  }, [])

  useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView?.({ block: 'nearest' })
  }, [activeId])

  useEffect(() => {
    const outside = (event: PointerEvent) => {
      if (!(event.target instanceof Element) || menuRef.current?.contains(event.target)) return
      // 画布拖拽会阻止浏览器自动移焦，回到画布后不要继续往搜索框里打字。
      if (pinned) searchRef.current?.blur()
      else if (!event.target.closest('.sh-add-btn[aria-expanded="true"]')) onClose()
    }
    document.addEventListener('pointerdown', outside, true)
    return () => document.removeEventListener('pointerdown', outside, true)
  }, [onClose, pinned])

  function choose(index: number) {
    const item = choices[index]
    if (!item || busy) return
    if (item.kind === 'import') {
      onImport?.()
      return
    }
    if (item.kind === 'extra') {
      item.run()
      if (!pinned) onClose()
      return
    }
    const pending = onSelect(item.type)
    if (pending) {
      setBusy(true)
      void pending.finally(() => setBusy(false))
    }
  }

  function option(item: Choice, place?: { id: string; selected: boolean; onHover: () => void }) {
    const index = choices.indexOf(item)
    return (
      <button key={item.key} id={place ? place.id : `${listId}-${index}`} type="button" role="option"
        aria-selected={place ? place.selected : active === index} tabIndex={-1} disabled={busy}
        aria-label={item.label}
        className={`sh-add-opt${item.kind === 'import' ? ' sf-import-media' : ''}`}
        data-section={pinned && !term ? item.group : undefined}
        title={'desc' in item && item.desc ? item.desc : undefined}
        onPointerMove={place ? place.onHover : () => setActiveIndex(index)}
        onClick={() => choose(index)}>
        <span className="ic">{item.icon}</span>
        <span className="tx">
          <span className="lb">
            {item.kind === 'import' ? '上传文件' : item.label}
            {item.kind === 'extra' && item.badge ? <em>{item.badge}</em> : null}
          </span>
          {term && item.group !== 'basic' && item.group !== 'tail' && 'desc' in item && item.desc ? <small>{item.desc}</small> : null}
        </span>
      </button>
    )
  }

  return (
    <div
      ref={menuRef}
      className={pinned ? 'sh-add-menu sf-node-shelf' : `sf-canvas-add-menu sf-canvas-node-menu sh-add-menu${showSub ? ' sub-open' : ''}${flipSub ? ' sub-left' : ''}`}
      style={pinned ? undefined : { left: placement.x, top: placement.y, maxWidth: 'calc(100% - 16px)', maxHeight: 'calc(100% - 16px)' }}
      role={pinned ? 'region' : 'dialog'}
      aria-label={title}
      onDoubleClick={(event) => event.stopPropagation()}
      onPointerLeave={() => { if (level !== 'sub') hoverGroup(null, 320) }}
      onPointerEnter={clearHoverTimer}
      onKeyDown={(event) => {
        if (pinned && event.target !== searchRef.current && event.key !== 'Escape') return
        event.stopPropagation()
        if (event.nativeEvent.isComposing || event.keyCode === 229) return
        if (event.key === 'Escape') {
          event.preventDefault()
          onClose()
        }
      }}
    >
      <div className={pinned ? 'sf-shelf-inner' : 'sh-add-main'} style={{ display: 'flex', flexDirection: 'column', minHeight: 0 }}>
        <div className="sf-canvas-add-head">
          {inlineSub && (
            <button type="button" aria-label="返回节点菜单" title="返回节点菜单" onClick={() => {
              closeSub()
              searchRef.current?.focus({ preventScroll: true })
            }}>
              <ChevronLeft size={15} />
            </button>
          )}
          <span>{inlineSub ? subLabel : title}</span>
          {onPin && <button type="button" className="sf-add-pin" aria-label="固定到侧栏" title="固定到侧栏，连续添加节点" onClick={onPin}>
            <Pin size={14} />
          </button>}
          <button type="button" onClick={onClose} aria-label={pinned ? '取消固定' : '关闭节点菜单'} title={pinned ? '取消固定' : '关闭'}>
            {pinned ? <PinOff size={15} /> : <X size={13} />}
          </button>
        </div>
        <div className="sf-canvas-node-search">
          <Search size={14} aria-hidden="true" />
          <input
            ref={searchRef}
            role="combobox"
            aria-label="搜索节点类型"
            aria-controls={listId}
            aria-expanded="true"
            aria-autocomplete="list"
            aria-activedescendant={activeId}
            autoComplete="off"
            spellCheck={false}
            placeholder="搜索节点类型"
            value={query}
            onChange={(event) => {
              closeSub()
              setMainIndex(0)
              setQuery(event.target.value)
              setActiveIndex(0)
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return
              if (searching) {
                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                  event.preventDefault()
                  if (choices.length) {
                    setActiveIndex((active + (event.key === 'ArrowDown' ? 1 : -1) + choices.length) % choices.length)
                  }
                } else if (event.key === 'Enter') {
                  event.preventDefault()
                  choose(active)
                }
                return
              }
              /* 不搜索：↑↓ 移动高亮（在子菜单里就在子菜单里移动），→ / Enter 打开子菜单，← / Esc 收起 */
              const row = mainRows[mainActive]
              if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault()
                const step = event.key === 'ArrowDown' ? 1 : -1
                if (level === 'sub' && showSub) setSubIndex((subActive + step + subChoices.length) % subChoices.length)
                else if (mainRows.length) {
                  setMainIndex((mainActive + step + mainRows.length) % mainRows.length)
                  closeSub()
                }
              } else if (event.key === 'ArrowRight') {
                if (level === 'main' && row?.kind === 'group') {
                  event.preventDefault()
                  openSub(row.group)
                }
              } else if (event.key === 'ArrowLeft') {
                if (level === 'sub') {
                  event.preventDefault()
                  closeSub()
                }
              } else if (event.key === 'Escape') {
                if (level === 'sub' && showSub) {
                  event.preventDefault()
                  event.stopPropagation()
                  closeSub()
                }
              } else if (event.key === 'Enter') {
                event.preventDefault()
                if (level === 'sub' && showSub) choose(choices.indexOf(subChoices[subActive]))
                else if (row?.kind === 'group') openSub(row.group)
                else if (row) choose(choices.indexOf(row.item))
              }
            }}
          />
        </div>
        <div id={listId} role="listbox" aria-label="节点类型" aria-busy={busy}
          style={compact || searching ? { overflowY: 'auto', overscrollBehavior: 'contain' } : undefined}
          className="sf-canvas-add-grid sh-add-list">
          {pinned && !term ? (
            [{ key: 'basic', label: '常用' }, ...SUB_GROUPS, { key: 'tail', label: '本地' }].map(group => {
              const members = choices.filter(item => item.group === group.key)
              if (!members.length) return null
              return (
                <div key={group.key} role="group" aria-label={group.label}>
                  <div className="sf-shelf-label" aria-hidden="true">{group.label}</div>
                  {members.map(item => option(item))}
                </div>
              )
            })
          ) : searching ? (
            choices.map((item) => option(item))
          ) : (
            <>
              {!inlineSub && mainRows.map((row, rowIndex) => {
                const id = `${listId}-m-${rowIndex}`
                const highlighted = level === 'main' && mainActive === rowIndex
                if (row.kind === 'opt') {
                  return option(row.item, {
                    id,
                    selected: highlighted,
                    onHover: () => {
                      setLevel('main')
                      setMainIndex(rowIndex)
                      /* 移到没有子菜单的项：子菜单收起（留 150ms 缓冲，斜着移向子菜单时不误关） */
                      if (subOpen) hoverGroup(null, 150)
                    },
                  })
                }
                return (
                  <div
                    key={row.key}
                    id={id}
                    ref={(element) => { groupRowRefs.current[row.group] = element }}
                    className={`sh-add-group${openGroup === row.group || highlighted ? ' on' : ''}`}
                    role="option"
                    aria-selected={highlighted || openGroup === row.group}
                    aria-haspopup="listbox"
                    aria-expanded={openGroup === row.group}
                    title={`${row.members.slice(0, 3).map((item) => item.label).join('、')}${row.members.length > 3 ? ' 等' : ''}`}
                    onPointerEnter={(event) => {
                      if (compact || event.pointerType === 'touch') return
                      setLevel('main')
                      setMainIndex(rowIndex)
                      hoverGroup(row.group, subOpen === null || subOpen === row.group ? 0 : 150)
                    }}
                    onClick={() => {
                      searchRef.current?.focus({ preventScroll: true })
                      setMainIndex(rowIndex)
                      if (openGroup === row.group && level === 'sub') closeSub()
                      else openSub(row.group)
                    }}
                  >
                    <span className="ic">{row.icon}</span>
                    <span className="tx"><span className="lb">{row.label}</span></span>
                    <ChevronRight size={13} className="arr" />
                  </div>
                )
              })}
              {showSub ? (
                <div key={openGroup || ''} className={inlineSub ? undefined : 'sh-add-sub'} role="group" aria-label={subLabel}
                  style={inlineSub ? undefined : { top: subTop }}
                  onPointerEnter={() => {
                    clearHoverTimer()
                    if (openGroup) setSubOpen(openGroup)
                  }}>
                  {subChoices.map((item, subPos) => option(item, {
                    id: `${listId}-s-${subPos}`,
                    selected: level === 'sub' && subActive === subPos,
                    onHover: () => {
                      clearHoverTimer()
                      setLevel('sub')
                      setSubIndex(subPos)
                    },
                  }))}
                </div>
              ) : null}
            </>
          )}
          {!choices.length ? <div role="status" className="sf-canvas-node-empty">没有匹配的节点</div> : null}
        </div>
      </div>
    </div>
  )
}

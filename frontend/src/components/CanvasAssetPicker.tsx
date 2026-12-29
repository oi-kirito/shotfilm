import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { Check, Film, FolderOpen, Image as ImageIcon, Music, Search, Upload } from 'lucide-react'
import Modal from './Modal'
import { get, thumbUrl, videoUrl } from '../lib/api'
import type { Asset, ListOut, ProjectAsset } from '../lib/types'
import '../styles/canvas-asset-picker.css'

/**
 * 画布「从素材库添加」：从素材库（/assets）或当前项目的素材设定里挑图片 / 视频 / 音频，
 * 多选后一次放到画布上。只负责挑选，落节点、排位、撤销都在画布页里做。
 */

export type LibraryPick = {
  key: string
  kind: 'image' | 'video' | 'audio'
  url: string
  name: string
  width: number | null
  height: number | null
  assetId?: string
  /** 原始资产记录（只有来自 /assets 的才有） */
  asset?: Asset
  projectId: string | null
  projectTitle: string
  /** 节点上显示的来源，例如「素材库 · 《某项目》」「素材设定 · 角色」 */
  sourceLabel: string
  projectAssetId?: string
}

type Scope = 'project' | 'all'
type Filter = '' | 'image' | 'video' | 'audio' | 'character' | 'scene' | 'prop'

const FILTERS: Array<{ key: Filter; label: string; setting?: boolean }> = [
  { key: '', label: '全部' },
  { key: 'image', label: '图片' },
  { key: 'video', label: '视频' },
  { key: 'audio', label: '音频' },
  { key: 'character', label: '角色', setting: true },
  { key: 'scene', label: '场景', setting: true },
  { key: 'prop', label: '道具', setting: true },
]
const SETTING_LABEL: Record<string, string> = { character: '角色', scene: '场景', prop: '道具' }
const MEDIA_LABEL: Record<string, string> = { image: '图片', video: '视频', audio: '音频' }
const PAGE = 60
const MAX_PICK = 30
const SCOPE_KEY = 'sf_canvas_library_scope'

function readScope(): Scope {
  try {
    return window.localStorage.getItem(SCOPE_KEY) === 'all' ? 'all' : 'project'
  } catch {
    return 'project'
  }
}

function friendly(error: unknown): string {
  const message = (error as Error)?.message || ''
  if (/failed to fetch|networkerror|load failed/i.test(message)) return '网络连接失败，请确认后端正在运行'
  return /[\u4e00-\u9fa5]/.test(message) ? message : '读取素材库失败'
}

function fromAsset(asset: Asset, currentProjectId: string, projectTitle: (id: string | null) => string): LibraryPick | null {
  const url = asset.url || asset.cdn_url || ''
  if (!url || !['image', 'video', 'audio'].includes(asset.type)) return null
  const title = projectTitle(asset.project_id)
  const where = asset.project_id === currentProjectId ? '当前项目' : title ? `《${title}》` : '未归属项目'
  return {
    key: `asset:${asset.id}`,
    kind: asset.type as LibraryPick['kind'],
    url,
    /* 上传的文件标题带扩展名，节点上不需要 */
    name: (asset.title || asset.source_prompt || MEDIA_LABEL[asset.type] || '素材').trim().replace(/\.(png|jpe?g|webp|gif|bmp|mp4|mov|webm|mkv|mp3|wav|m4a|aac|flac|ogg)$/i, '').slice(0, 40) || '素材',
    width: asset.width,
    height: asset.height,
    assetId: asset.id,
    asset,
    projectId: asset.project_id,
    projectTitle: title,
    sourceLabel: `素材库 · ${where}`,
  }
}

function fromSetting(item: ProjectAsset, projectTitle: string): LibraryPick | null {
  const url = item.image_url || item.ref_urls?.[0] || ''
  if (!url) return null
  return {
    key: `setting:${item.id}`,
    kind: 'image',
    url,
    name: item.name || SETTING_LABEL[item.kind] || '素材',
    width: null,
    height: null,
    assetId: item.asset_id || undefined,
    projectId: item.project_id,
    projectTitle,
    sourceLabel: `素材设定 · ${SETTING_LABEL[item.kind] || '素材'}`,
    projectAssetId: item.id,
  }
}

export default function CanvasAssetPicker({
  projectId,
  projectTitle,
  projectAssets,
  onCanvasAssetIds,
  onClose,
  onConfirm,
  onOpenSettings,
  onImport,
}: {
  projectId: string
  projectTitle: string
  projectAssets: ProjectAsset[]
  /** 画布上已经用到的资产 id，卡片上标「已在画布」 */
  onCanvasAssetIds: Set<string>
  onClose: () => void
  onConfirm: (picks: LibraryPick[]) => void
  onOpenSettings: () => void
  onImport: () => void
}) {
  const [scope, setScopeState] = useState<Scope>(readScope)
  const [filter, setFilter] = useState<Filter>('')
  const [query, setQuery] = useState('')
  const [q, setQ] = useState('')
  const [items, setItems] = useState<Asset[]>([])
  const [total, setTotal] = useState(0)
  const [nextOffset, setNextOffset] = useState(0)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState('')
  const [projects, setProjects] = useState<Map<string, string>>(() => new Map())
  const [picked, setPicked] = useState<Map<string, LibraryPick>>(() => new Map())
  const [limitHint, setLimitHint] = useState(false)
  const seq = useRef(0)
  const [composing, setComposing] = useState(false)
  const searchInput = useRef<HTMLInputElement>(null)
  const results = useRef<HTMLDivElement>(null)
  const [focusedCard, setFocusedCard] = useState('')
  const pickedBar = useRef<HTMLDivElement>(null)
  const previousCount = useRef(0)
  const settingFilter = filter === 'character' || filter === 'scene' || filter === 'prop'

  function setScope(next: Scope) {
    setScopeState(next)
    try {
      window.localStorage.setItem(SCOPE_KEY, next)
    } catch {
      /* 写不进去只是下次不记得选择 */
    }
    /* 角色 / 场景 / 道具只在当前项目的素材设定里有 */
    if (next === 'all' && settingFilter) setFilter('')
  }

  /* 本地设定直接筛选，远程搜索防抖；输入法选词期间不触发 */
  useEffect(() => {
    if (composing) return
    if (settingFilter) {
      setQ(query.trim())
      return
    }
    const timer = window.setTimeout(() => setQ(query.trim()), 250)
    return () => window.clearTimeout(timer)
  }, [query, composing, settingFilter])

  function clearSearch() {
    setQuery('')
    setQ('')
    searchInput.current?.focus()
  }

  useEffect(() => {
    let alive = true
    get<{ items?: Array<{ id: string; title?: string | null }> }>('/assets/projects')
      .then((out) => {
        if (!alive) return
        setProjects(new Map((out.items || []).map((item) => [item.id, String(item.title || '')])))
      })
      .catch(() => {
        /* 拿不到项目名只影响显示 */
      })
    return () => {
      alive = false
    }
  }, [])

  const titleOf = useCallback(
    (id: string | null) => (!id ? '' : id === projectId ? projectTitle || projects.get(id) || '' : projects.get(id) || ''),
    [projectId, projectTitle, projects],
  )

  const fetchPage = useCallback(
    (offset: number) =>
      get<ListOut<Asset>>('/assets', {
        type: filter && !settingFilter ? filter : undefined,
        q: q || undefined,
        project_id: scope === 'project' ? projectId : undefined,
        limit: PAGE,
        offset,
      }),
    [filter, settingFilter, q, scope, projectId],
  )

  const reload = useCallback(async () => {
    const my = ++seq.current
    setLoading(true)
    setLoadingMore(false)
    setError('')
    try {
      const out = await fetchPage(0)
      if (my !== seq.current) return
      setItems(out.items || [])
      setNextOffset(out.items?.length || 0)
      setTotal(Number(out.total ?? out.items?.length ?? 0))
    } catch (err) {
      if (my !== seq.current) return
      setItems([])
      setTotal(0)
      setError(friendly(err))
    } finally {
      if (my === seq.current) setLoading(false)
    }
  }, [fetchPage])

  useEffect(() => {
    if (settingFilter) {
      seq.current += 1
      setLoadingMore(false)
      setLoading(false)
      setError('')
      return
    }
    void reload()
  }, [reload, settingFilter])

  async function loadMore() {
    if (loadingMore || loading) return
    const my = seq.current
    setLoadingMore(true)
    setError('')
    try {
      const out = await fetchPage(nextOffset)
      if (my !== seq.current) return
      const page = out.items || []
      setNextOffset(page.length ? nextOffset + page.length : 0)
      setItems((current) => {
        const seen = new Set(current.map((item) => item.id))
        return [...current, ...page.filter((item) => !seen.has(item.id))]
      })
      setTotal(Number(out.total ?? total))
    } catch (err) {
      if (my === seq.current) setError(friendly(err))
    } finally {
      if (my === seq.current) setLoadingMore(false)
    }
  }

  const cards = useMemo<LibraryPick[]>(() => {
    if (settingFilter) {
      const needle = q.toLowerCase()
      return projectAssets
        .filter((item) => item.kind === filter)
        .filter((item) => !needle || [item.name, item.description, item.prompt, ...(item.aliases || [])]
          .some((value) => value?.toLowerCase().includes(needle)))
        .sort((left, right) => left.sort_order - right.sort_order)
        .map((item) => fromSetting(item, projectTitle))
        .filter((item): item is LibraryPick => Boolean(item))
    }
    return items.map((asset) => fromAsset(asset, projectId, titleOf)).filter((item): item is LibraryPick => Boolean(item))
  }, [settingFilter, projectAssets, filter, q, projectTitle, items, projectId, titleOf])

  const { settingCounts, uniqueSettings } = useMemo(() => {
    const counts: Record<string, number> = { character: 0, scene: 0, prop: 0 }
    const owners = new Map<string, string | null>()
    for (const item of projectAssets) {
      if (!(item.kind in counts) || !(item.image_url || item.ref_urls?.[0])) continue
      counts[item.kind] += 1
      if (item.asset_id) owners.set(item.asset_id, owners.has(item.asset_id) ? null : `setting:${item.id}`)
    }
    return { settingCounts: counts, uniqueSettings: owners }
  }, [projectAssets])

  useEffect(() => {
    const bar = pickedBar.current
    if (bar && picked.size > previousCount.current) bar.scrollLeft = bar.scrollWidth
    previousCount.current = picked.size
  }, [picked.size])

  // 只同步一对一的库图与设定；多个角色共用同一张底图时保留各自身份。
  function pickedKey(card: LibraryPick) {
    if (picked.has(card.key)) return card.key
    const setting = card.assetId && uniqueSettings.get(card.assetId)
    if (!setting) return
    const other = card.projectAssetId ? `asset:${card.assetId}` : setting
    if (picked.has(other)) return other
  }

  function toggle(pick: LibraryPick) {
    const key = pickedKey(pick)
    if (!key && picked.size >= MAX_PICK) {
      setLimitHint(true)
      return
    }
    const next = new Map(picked)
    if (key) next.delete(key)
    else next.set(pick.key, pick)
    setPicked(next)
    setLimitHint(false)
  }

  function confirm() {
    if (!picked.size) return
    onConfirm([...picked.values()])
  }

  const filtered = Boolean(q) || Boolean(filter)
  const hasMore = !settingFilter && nextOffset > 0 && nextOffset < total
  const tabStop = cards.some(card => card.key === focusedCard) ? focusedCard : cards[0]?.key

  useEffect(() => {
    if (results.current) results.current.scrollTop = 0
    setFocusedCard('')
  }, [scope, filter, q])

  // 网格只有一个 Tab 停靠点，翻到下一页或旋转屏幕后按实际列数移动。
  function navigateCards(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const grid = event.currentTarget.parentElement
    if (!grid || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const columns = getComputedStyle(grid).gridTemplateColumns.split(' ').length
    if (event.key === 'ArrowUp' && index < columns) {
      searchInput.current?.focus()
      return
    }
    const next = {
      ArrowLeft: index - 1, ArrowRight: index + 1,
      ArrowUp: index - columns, ArrowDown: index + columns,
      Home: 0, End: cards.length - 1,
    }[event.key] ?? index
    const target = grid.children[Math.max(0, Math.min(cards.length - 1, next))]
    if (target instanceof HTMLElement) target.focus()
  }

  function renderEmpty() {
    if (error) {
      return (
        <div className="sh-alp-empty" role="alert">
          <div className="sh-alp-empty-title">{error}</div>
          <div className="sh-alp-empty-actions">
            <button type="button" className="sf-btn" onClick={() => void reload()}>重试</button>
          </div>
        </div>
      )
    }
    if (settingFilter) {
      const noMatch = q && settingCounts[filter] > 0
      return (
        <div className="sh-alp-empty">
          <FolderOpen size={30} strokeWidth={1.4} />
          <div className="sh-alp-empty-title">{noMatch ? `没有匹配的${SETTING_LABEL[filter]}` : `素材设定里还没有带图的${SETTING_LABEL[filter]}`}</div>
          <div className="sh-alp-empty-sub">{noMatch ? '可以搜索名称、别名、描述或提示词' : `在剧本工作台的「素材设定」里生成或上传${SETTING_LABEL[filter]}图后，就能在这里选中并添加到画布`}</div>
          <div className="sh-alp-empty-actions">
            {noMatch ? <button type="button" className="sf-btn" onClick={clearSearch}>清除关键词</button>
              : <button type="button" className="sf-btn primary" onClick={onOpenSettings}>去素材设定</button>}
          </div>
        </div>
      )
    }
    if (filtered) {
      return (
        <div className="sh-alp-empty">
          <Search size={28} strokeWidth={1.4} />
          <div className="sh-alp-empty-title">没有符合条件的素材</div>
          <div className="sh-alp-empty-sub">{scope === 'project' ? '换个关键词，或切到「全部项目」看看' : '换个关键词或类型试试'}</div>
          <div className="sh-alp-empty-actions">
            <button type="button" className="sf-btn" onClick={() => { setQuery(''); setQ(''); setFilter('') }}>清除筛选</button>
            {scope === 'project' ? <button type="button" className="sf-btn" onClick={() => setScope('all')}>查看全部项目</button> : null}
          </div>
        </div>
      )
    }
    return (
      <div className="sh-alp-empty">
        <FolderOpen size={30} strokeWidth={1.4} />
        <div className="sh-alp-empty-title">{scope === 'project' ? '这个项目还没有素材' : '素材库还是空的'}</div>
        <div className="sh-alp-empty-sub">生成的图片、视频和上传的素材都会自动进素材库；也可以先在「素材设定」里做好角色和场景</div>
        <div className="sh-alp-empty-actions">
          <button type="button" className="sf-btn primary" onClick={onImport}><Upload size={14} />导入素材</button>
          <button type="button" className="sf-btn" onClick={onOpenSettings}>去素材设定</button>
          {scope === 'project' ? <button type="button" className="sf-btn" onClick={() => setScope('all')}>查看全部项目</button> : null}
        </div>
      </div>
    )
  }

  const countText = settingFilter ? `${cards.length} 个` : loading ? '加载中…' : `共 ${total} 个`

  return (
    <Modal
      open
      title="从素材库添加"
      sub="可多选，添加后 Ctrl+Z 一步撤回"
      width={940}
      onClose={onClose}
      footer={
        <div className="sh-alp-foot">
          <span className="sh-alp-foot-info" aria-live="polite">
            {picked.size ? `已选 ${picked.size} 个` : '点卡片选择，可多选'}
            {limitHint ? <em>一次最多添加 {MAX_PICK} 个</em> : null}
            {picked.size ? (
              <button type="button" className="sh-alp-link" onClick={() => { setPicked(new Map()); setLimitHint(false) }}>清空</button>
            ) : null}
          </span>
          {picked.size > 0 && (
            <div className="sh-alp-picked" ref={pickedBar} role="group" aria-label="已选素材">
              {[...picked.values()].map((item) => {
                const image = item.kind === 'image' ? item.url : item.asset?.thumbnail_url
                return (
                  <button key={item.key} type="button" aria-label={`取消选择 ${item.name}`}
                    title={`${item.name}\n${item.sourceLabel}\n点击取消选择`}
                    onClick={(event) => {
                      if (event.detail === 0) {
                        const button = event.currentTarget
                        const neighbor = button.nextElementSibling || button.previousElementSibling
                        if (neighbor instanceof HTMLElement) neighbor.focus()
                        else searchInput.current?.focus()
                      }
                      toggle(item)
                    }}>
                    {image && (item.kind === 'image' || image !== item.url)
                      ? <img src={thumbUrl(image, 360)} alt="" />
                      : item.kind === 'audio' ? <Music size={15} /> : <Film size={15} />}
                    <span>{item.name}</span>
                    <span aria-hidden="true">×</span>
                  </button>
                )
              })}
            </div>
          )}
          <button type="button" className="sf-btn" onClick={onClose}>取消</button>
          <button type="button" className="sf-btn primary" disabled={!picked.size} onClick={confirm}>
            {picked.size ? `添加 ${picked.size} 个` : '添加'}
          </button>
        </div>
      }
    >
      <div className="sh-alp">
        <div className="sh-alp-bar">
          <div className="sh-alp-scope" role="tablist" aria-label="素材范围">
            <button type="button" role="tab" aria-selected={scope === 'project'} className={scope === 'project' ? 'on' : ''} onClick={() => setScope('project')}>
              当前项目
            </button>
            <button type="button" role="tab" aria-selected={scope === 'all'} className={scope === 'all' ? 'on' : ''} onClick={() => setScope('all')}>
              全部项目
            </button>
          </div>
          <label className="sh-alp-search">
            <Search size={14} />
            <input
              ref={searchInput}
              type="search"
              autoFocus={!window.matchMedia?.('(pointer: coarse)').matches}
              value={query}
              maxLength={60}
              placeholder={settingFilter ? '搜索名称、别名、描述或提示词' : '搜索名称或提示词'}
              aria-label="搜索素材"
              onChange={(event) => setQuery(event.target.value)}
              onCompositionStart={() => setComposing(true)}
              onCompositionEnd={(event) => {
                setComposing(false)
                setQ(event.currentTarget.value.trim())
              }}
              onKeyDown={(event) => {
                if (composing || event.nativeEvent.isComposing || event.keyCode === 229) return
                if (event.key === 'Escape' && query) {
                  event.preventDefault()
                  clearSearch()
                } else if (event.key === 'ArrowDown' && !loading && q === query.trim() && cards.length) {
                  event.preventDefault()
                  results.current?.querySelector<HTMLButtonElement>('[role="option"]')?.focus()
                } else if (event.key === 'Enter') {
                  event.preventDefault()
                  setQ(query.trim())
                }
              }}
            />
            {query ? <button type="button" className="sh-alp-clear" aria-label="清空搜索" title="清空搜索" onClick={clearSearch}>×</button> : null}
          </label>
          <span className="sh-alp-count">{countText}</span>
        </div>
        <div className="sh-alp-types" role="tablist" aria-label="素材类型">
          {FILTERS.map((item) => {
            const disabled = Boolean(item.setting) && scope === 'all'
            const count = item.setting ? settingCounts[item.key] : undefined
            return (
              <button
                key={item.key || 'all'}
                type="button"
                role="tab"
                aria-selected={filter === item.key}
                className={`${filter === item.key ? 'on' : ''}${item.setting ? ' is-setting' : ''}`}
                disabled={disabled}
                title={disabled ? '角色 / 场景 / 道具来自当前项目的素材设定，切回「当前项目」查看' : item.setting ? `当前项目素材设定里的${item.label}` : undefined}
                onClick={() => setFilter(item.key)}
              >
                {item.label}
                {count ? <small>{count}</small> : null}
              </button>
            )
          })}
          {/* 打磨16：灰掉的原因以前只在悬停提示里 */}
          {scope === 'all' ? <span className="sh-alp-types-note">角色 / 场景 / 道具只在「当前项目」里能选</span> : null}
        </div>
        <div className="sh-alp-body" ref={results} aria-busy={loading}>
          {loading ? (
            <div className="sh-alp-grid" aria-hidden="true">
              {Array.from({ length: 10 }, (_, index) => <div key={index} className="sh-alp-card is-skeleton"><div className="sh-alp-thumb" /><div className="sh-alp-meta"><i /><i /></div></div>)}
            </div>
          ) : !cards.length && !hasMore ? renderEmpty() : (
            <>
              {cards.length === 0 ? <div className="sh-alp-empty-sub">已加载的素材中没有可添加的图片、视频或音频。</div> : (
              <div className="sh-alp-grid" role="listbox" aria-multiselectable="true" aria-label="素材">
                {cards.map((card, index) => {
                  const on = Boolean(pickedKey(card))
                  const used = Boolean(card.assetId && onCanvasAssetIds.has(card.assetId))
                  const size = card.width && card.height ? `${card.width}×${card.height}` : ''
                  const duration = card.asset?.duration_sec ? `${Math.round(card.asset.duration_sec)} 秒` : ''
                  const poster = card.asset?.thumbnail_url && card.asset.thumbnail_url !== card.url ? card.asset.thumbnail_url : ''
                  return (
                    <button
                      key={card.key}
                      type="button"
                      role="option"
                      tabIndex={card.key === tabStop ? 0 : -1}
                      onFocus={() => setFocusedCard(card.key)}
                      onKeyDown={event => navigateCards(event, index)}
                      aria-selected={on}
                      className={`sh-alp-card${on ? ' on' : ''}`}
                      title={`${card.name}\n${card.sourceLabel}${used ? '\n已在画布上（还可以再添加一份）' : ''}`}
                      onClick={() => toggle(card)}
                    >
                      <div className={`sh-alp-thumb is-${card.kind}`}>
                        {card.kind === 'image' ? (
                          <img src={thumbUrl(card.url, 360)} alt="" loading="lazy" draggable={false} />
                        ) : card.kind === 'video' ? (
                          poster
                            ? <img src={thumbUrl(poster, 360)} alt="" loading="lazy" draggable={false} />
                            : <video src={`${videoUrl(card.url)}#t=0.5`} muted playsInline preload="metadata" />
                        ) : (
                          <Music size={26} strokeWidth={1.5} />
                        )}
                        <span className="sh-alp-kind">
                          {card.kind === 'video' ? <Film size={11} /> : card.kind === 'audio' ? <Music size={11} /> : <ImageIcon size={11} />}
                          {card.projectAssetId ? card.sourceLabel.replace('素材设定 · ', '') : MEDIA_LABEL[card.kind]}
                        </span>
                        {used ? <span className="sh-alp-used">已在画布</span> : null}
                        <span className="sh-alp-check" aria-hidden="true">{on ? <Check size={13} strokeWidth={3} /> : null}</span>
                      </div>
                      <div className="sh-alp-meta">
                        <b>{card.name}</b>
                        <span>{[scope === 'all' ? (card.projectId === projectId ? '当前项目' : card.projectTitle || '未归属项目') : '', size, duration].filter(Boolean).join(' · ') || card.sourceLabel}</span>
                      </div>
                    </button>
                  )
                })}
              </div>)}
              {hasMore || error ? (
                <div className="sh-alp-more">
                  {error ? <span className="sh-alp-more-err" role="alert">{error}</span> : null}
                  {hasMore ? <button type="button" className="sf-btn" disabled={loadingMore} onClick={() => void loadMore()}>
                    {loadingMore ? '加载中…' : `加载更多（还有 ${total - nextOffset} 个）`}
                  </button> : null}
                </div>
              ) : null}
            </>
          )}
        </div>
      </div>
    </Modal>
  )
}

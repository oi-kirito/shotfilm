import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import Modal from '../../components/Modal'
import { thumbUrl } from '../../lib/api'
import { clipLookOf } from '../../lib/clipLooks'
import { clipMentionIds } from '../../lib/clipMentions'
import type { Clip, ProjectAsset } from '../../lib/types'
import './ClipReferencePicker.css'

type Props = {
  clip: Clip
  assets: ProjectAsset[]
  episodeIndex?: number
  inEpisode: (asset: ProjectAsset) => boolean
  labels: Record<string, string>
  onAdd: (assets: ProjectAsset[]) => void
  onEdit: (id: string) => void
  onClose: () => void
}

export const referenceLimit = 9

export default function ClipReferencePicker({ clip, assets, episodeIndex, inEpisode, labels, onAdd, onEdit, onClose }: Props) {
  const [query, setQuery] = useState('')
  const [kind, setKind] = useState('')
  const [multi, setMulti] = useState(false)
  const [review, setReview] = useState(false)
  const [ids, setIds] = useState<string[]>([])
  const list = useRef<HTMLDivElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const { available, capacity } = useMemo(() => {
    const bound = new Set(clip.referenced_asset_ids)
    const mentioned = clipMentionIds(clip.prompt || '', assets)
    let used = 0
    const available = assets.flatMap(asset => {
      const { look } = clipLookOf(asset, clip, episodeIndex)
      const image = look?.url || asset.image_url
      if (image && (bound.has(asset.id) || mentioned.has(asset.id))) {
        used++
        return []
      }
      const aliases = asset.aliases || []
      const label = look?.label || ''
      const keywords = [asset.name, ...aliases, label].join(' ').toLowerCase()
      return [{ asset, image, label, keywords, local: inEpisode(asset) }]
    }).sort((a, b) => Number(b.local) - Number(a.local))
    return { available, capacity: Math.max(0, referenceLimit - used) }
  }, [clip, assets, episodeIndex, inEpisode])

  const term = query.trim().toLowerCase()
  const matches = term ? available.filter(row => row.keywords.includes(term)) : available
  const filtered = matches.filter(row => !kind || row.asset.kind === kind)
  // 刷新期间若图被移除，必须先让用户确认，不能静默提交剩下的几张。
  const selected = ids.flatMap(id => available.find(row => row.asset.id === id && row.image) || [])
  const outdated = selected.length !== ids.length || ids.length > capacity
  const full = ids.length >= capacity
  const reviewing = review && !!ids.length && !outdated
  const options = reviewing ? selected : filtered.filter(row => row.image)
  const missing = reviewing ? [] : filtered.filter(row => !row.image)
  const clear = () => { setQuery(''); setKind(''); search.current?.focus() }

  // 等 Modal 记住打开前的焦点，再聚焦搜索栏。触屏端不主动唤起软键盘。
  useEffect(() => {
    if (!window.matchMedia?.('(pointer: fine)').matches) return
    const frame = requestAnimationFrame(() => search.current?.focus({ preventScroll: true }))
    return () => cancelAnimationFrame(frame)
  }, [])

  useLayoutEffect(() => {
    if (list.current) list.current.scrollTop = 0
  }, [term, kind, reviewing])

  useLayoutEffect(() => {
    const mask = list.current?.closest<HTMLElement>('.sf-mask')
    const viewport = window.visualViewport
    if (!mask || !viewport) return
    // 软键盘和横竖屏切换都可能改变实际可用高度。
    const place = () => {
      mask.style.setProperty('--ref-height', viewport.height + 'px')
      mask.style.top = viewport.offsetTop + 'px'
    }
    place()
    viewport.addEventListener('resize', place)
    viewport.addEventListener('scroll', place)
    return () => {
      viewport.removeEventListener('resize', place)
      viewport.removeEventListener('scroll', place)
    }
  }, [])

  function choose(asset: ProjectAsset) {
    if (!multi) { onAdd([asset]); return }
    if (ids.length === 1 && ids[0] === asset.id) setReview(false)
    setIds(old => old.includes(asset.id) ? old.filter(id => id !== asset.id)
      : old.length < capacity ? [...old, asset.id] : old)
  }
  function navigate(e: KeyboardEvent) {
    if (e.nativeEvent.isComposing || e.altKey || e.metaKey || e.ctrlKey) return
    const fromSearch = e.target === search.current
    if (fromSearch && !['ArrowUp', 'ArrowDown'].includes(e.key)) return
    if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return
    const items = Array.from(list.current?.querySelectorAll<HTMLButtonElement>('.sh-ref-options button:enabled') || [])
    if (!items.length) return
    e.preventDefault()
    const at = items.indexOf(e.target as HTMLButtonElement)
    const columns = items[0].parentElement ? getComputedStyle(items[0].parentElement).gridTemplateColumns.split(' ').length : 1
    const step = e.key === 'ArrowDown' ? columns : e.key === 'ArrowUp' ? -columns : e.key === 'ArrowLeft' ? -1 : 1
    const index = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1
      : fromSearch ? (step < 0 ? items.length - 1 : 0) : (at + step + items.length) % items.length
    items[index]?.focus()
  }
  return (
    <Modal open title="选择参考素材" width={720} onClose={onClose}
      footer={multi && <div className="sh-ref-actions">
        {outdated ? <span role="alert">所选图片有变，请重选</span> :
          <button type="button" className="sh-ref-summary" aria-pressed={reviewing} disabled={!ids.length}
            title="按添加顺序查看已选素材" onClick={() => setReview(!reviewing)}>
            {reviewing ? '返回列表' : (full ? '已选满 ' : '已选 ') + ids.length + ' / ' + capacity}
          </button>}
        <button type="button" className="sf-btn" disabled={!ids.length} onClick={() => { setIds([]); setReview(false) }}>清空</button>
        <button type="button" className="sf-btn primary" disabled={!ids.length || outdated}
          onClick={() => onAdd(selected.map(row => row.asset))}>添加 {ids.length} 张</button>
      </div>}>
      <div className={'sh-ref-browser' + (available.length > 8 ? ' long' : '')}>
        <div className="sh-ref-query">
          <input ref={search} type="search"
            aria-label="搜索参考素材" placeholder="搜索名称、别名或造型" value={query}
            onChange={e => { setReview(false); setQuery(e.target.value) }}
            onKeyDown={e => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return
              navigate(e)
              if (e.key === 'Escape' && query) { e.preventDefault(); setQuery('') }
              if (e.key === 'Enter' && options.length === 1 && (!full || ids.includes(options[0].asset.id))) {
                e.preventDefault()
                choose(options[0].asset)
              }
            }} />
          <button type="button" className="sf-btn" aria-pressed={multi}
            onClick={() => { setMulti(!multi); setReview(false); setIds([]) }}>{multi ? '退出多选' : '多选'}</button>
        </div>
        {reviewing ? <div className="sh-ref-review">已选 {ids.length} 张 · 按选择顺序添加，点击可移除</div> :
        <div className="sh-ref-tabs" role="group" aria-label="素材分类">
          {['', ...Object.keys(labels)].map(key => (
            <button type="button" key={key} aria-pressed={kind === key} onClick={() => setKind(key)}>
              {labels[key] || '全部'} <small>{key ? matches.filter(row => row.asset.kind === key).length : matches.length}</small>
            </button>
          ))}
        </div>}
        <div className="sh-ref-results" ref={list}>
          {options.length > 0 && <div className="sh-ref-options" role="menu" aria-label="可添加的参考图" onKeyDown={navigate}>
            {options.map(({ asset, image, label, local }) => {
              const index = ids.indexOf(asset.id)
              const meta = [labels[asset.kind], label, !local && '其他集'].filter(Boolean).join(' · ')
              return (
                <button key={asset.id} type="button" role={multi ? 'menuitemcheckbox' : 'menuitem'}
                  aria-checked={multi ? index >= 0 : undefined} aria-label={asset.name} disabled={full && index < 0}
                  title={[asset.name, meta, ...(asset.aliases || [])].filter(Boolean).join(' · ')}
                  onClick={() => choose(asset)}>
                  <img src={thumbUrl(image, 240)} alt="" loading="lazy" decoding="async" />
                  {multi && <b aria-hidden="true">{index >= 0 ? index + 1 : ''}</b>}
                  <strong>{asset.name}</strong>
                  <small>{meta}</small>
                </button>
              )
            })}
          </div>}
          {!reviewing && !filtered.length && <div className="sh-ref-empty" role="status">
            {term || kind ? <>没有匹配的素材<button type="button" className="sf-btn sm" onClick={clear}>清除筛选</button></>
              : assets.length ? '已有图片均已加入本段。' : '项目还没有素材，请先到素材设定添加。'}
          </div>}
          {missing.length > 0 && <div className="sh-ref-missing">
            <span>还没有图片</span>
            {missing.map(({ asset }) => <button type="button" key={asset.id} className="sf-btn sm"
              disabled={!!ids.length} aria-label={'为' + asset.name + '补图'} onClick={() => onEdit(asset.id)}>
              {asset.name} · 去补图
            </button>)}
          </div>}
        </div>
      </div>
    </Modal>
  )
}

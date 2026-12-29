import { useState } from 'react'
import { ZoomIn, ZoomOut } from 'lucide-react'
import { mediaUrl, thumbUrl } from '../../lib/api'
import { clipLookOf } from '../../lib/clipLooks'
import type { Clip, Fragment, ProjectAsset } from '../../lib/types'
import './ClipReferenceReview.css'

type Reference = { id: string; kind: string; name: string; url: string }

export function reviewReferences(clip: Clip | undefined, assets: ProjectAsset[], episode?: number, fragments: Fragment[] = []): Reference[] {
  if (!clip) return []
  const byId = new Map(assets.map(a => [a.id, a]))
  const ids = new Set(clip.referenced_asset_ids)
  for (const fragment of fragments) {
    for (const id of fragment.character_asset_ids || []) {
      if (byId.get(id)?.kind === 'character') ids.add(id)
    }
  }
  return Array.from(ids).flatMap(id => {
    const asset = byId.get(id)
    if (!asset) return []
    const look = clipLookOf(asset, clip, episode).look
    const url = look?.url || asset.image_url
    const name = asset.name + (look?.label ? '（' + look.label + '）' : '')
    const kind = asset.kind === 'character' ? '角色' : asset.kind === 'scene' ? '场景' : '道具'
    return url ? [{ id, kind, name, url }] : []
  })
}

export function ReferenceImage({ item }: { item: Reference }) {
  const [zoom, setZoom] = useState(false)
  const [failed, setFailed] = useState(false)
  if (failed) return <button className="sh-proof-retry" type="button" onClick={() => setFailed(false)}>参考图加载失败，点击重试</button>
  return (
    <button type="button" className="sh-proof-image" aria-pressed={zoom} aria-label={zoom ? '还原参考图' : '放大参考图'}
      onPointerMove={e => {
        const r = e.currentTarget.getBoundingClientRect()
        e.currentTarget.style.setProperty('--zoom-origin', (e.clientX - r.left) + 'px ' + (e.clientY - r.top) + 'px')
      }}
      onClick={e => {
        if (!e.detail) e.currentTarget.style.removeProperty('--zoom-origin')
        setZoom(!zoom)
      }}>
      <img src={mediaUrl(item.url)} alt={item.name} draggable={false} onError={() => setFailed(true)} />
      {zoom ? <ZoomOut size={16} /> : <ZoomIn size={16} />}
    </button>
  )
}

export default function ClipReferenceReview({ items, selected, onSelect, onMark, ready }: {
  items: Reference[]; selected: Reference; onSelect: (id: string) => void
  onMark: (kind: string, note: string) => void; ready: boolean
}) {
  const { kind, name } = selected
  const detail = kind === '角色' ? '脸型、发型与服装' : kind === '场景' ? '空间布局与光向' : '外观、数量与位置'
  return (
    <section className="sh-ref-proof" aria-label="当前片段参考图">
      <div className="sh-proof-title"><span>{kind}</span><b title={name}>{name}</b></div>
      <ReferenceImage key={selected.url} item={selected} />
      <div className="sh-proof-strip" onKeyDown={e => {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
        e.preventDefault()
        const item = e.target as HTMLButtonElement
        const next = e.key === 'ArrowLeft' ? item.previousElementSibling : item.nextElementSibling
        if (next instanceof HTMLButtonElement) { next.focus(); next.click() }
      }}>
        {items.map((item, i) => (
          <button key={item.id} type="button" title={item.name} aria-label={'切换参考图 ' + (i + 1) + ' · ' + item.name}
            aria-pressed={item === selected} onClick={() => onSelect(item.id)}>
            <img src={thumbUrl(item.url, 120)} alt="" loading="lazy" />
            <small>{i + 1}</small>
          </button>
        ))}
      </div>
      <button type="button" disabled={!ready} className="sh-proof-mark"
        onClick={() => onMark(kind, '对照「' + name + '」核对' + detail + '。')}>标记{kind}差异</button>
    </section>
  )
}

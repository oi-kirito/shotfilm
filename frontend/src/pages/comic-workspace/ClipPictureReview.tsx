import { useLayoutEffect, useRef, useState } from 'react'
import { ArrowLeft, ImageOff, Layers } from 'lucide-react'
import Modal from '../../components/Modal'
import { thumbUrl } from '../../lib/api'
import { clipLookOf } from '../../lib/clipLooks'
import type { Clip, Fragment, ProjectAsset } from '../../lib/types'
import { ReferenceImage } from './ClipReferenceReview'
import { useClipCheck } from './useClipCheck'
import './ClipPictureReview.css'

type Picture = {
  id: string; kind: string; name: string; url: string; look?: string; reason?: string; pinned?: boolean
}
type PicturePlan = {
  model: string; capacity: number | null; numbered: boolean; extras: number; frame_slot: boolean
  frame: '' | 'manual' | 'previous' | 'waiting'
  selected: Picture[]; skipped: Picture[]
}

function pictureKind(item: Picture) {
  return item.kind === 'character' ? '角色' : item.kind === 'scene' ? '场景' : item.kind === 'prop' ? '道具' : '素材'
}

type PictureContext = {
  clipId: string; episodeIndex?: number; assets: ProjectAsset[]
  timeline: { clip?: Clip; fragments: Fragment[] }[]
  onLocate: (id: string) => void; onAsset: (id: string) => void
}

function PictureList({ plan, clipId, assets, episodeIndex, timeline, onLocate, onAsset }: PictureContext & { plan: PicturePlan }) {
  const [picked, setPicked] = useState('')
  const [trace, setTrace] = useState('')
  const { selected, skipped, frame, frame_slot, extras, numbered } = plan
  const items = [...selected, ...skipped]
  const current = items.find(item => item.id === picked) || items[0]
  const asset = assets.find(a => a.id === current?.id)
  const uses = asset ? timeline.flatMap(({ clip, fragments }, index) => {
    if (!clip) return []
    const here = clip.id === clipId
    const pinned = fragments.some(f => f.character_asset_ids?.includes(asset.id))
    if (!here && !pinned && !clip.referenced_asset_ids?.includes(asset.id)) return []
    const { look, plan } = clipLookOf(asset, clip, episodeIndex)
    const url = here ? current.url : look?.url || asset.image_url || ''
    const label = !url ? '缺图' : asset.kind === 'character'
      ? (here && current.look) || plan?.label || look?.label || '默认形象' : pictureKind(current)
    const changed = !!url && !!current.url && url !== current.url
    return [{ id: clip.id, no: String(index + 1).padStart(2, '0'), url, label, here, changed, pinned }]
  }) : []
  const linked = uses.length > 1 ? uses.find(use => use.id === trace) : undefined
  const looks = new Set(uses.map(use => use.url).filter(Boolean)).size
  const preview = linked ? { ...current, url: linked.url } : current
  const list = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    list.current?.querySelector('[aria-pressed=true]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [picked, trace])
  const opening = frame === 'manual' ? '手动首帧' : frame === 'previous' ? '上段尾帧' : ''
  const info = [
    opening && (frame_slot ? opening + '占用图 1' : numbered ? opening + '独立输入' : opening),
    frame === 'waiting' && '上段尾帧待生成',
    extras > 0 && ('另有 ' + extras + ' 张附加图'),
    numbered && plan.capacity != null && (plan.capacity + ' 个图位'),
  ].filter(Boolean)
  function row(item: Picture, index: number) {
    return (
      <button type="button" key={item.id} aria-pressed={current === item} onClick={() => setPicked(item.id)}>
        <span className="sh-pic-ordinal">{item.reason ? '—' : numbered ? '图 ' + (index + 1 + Number(frame_slot)) : index + 1}</span>
        {item.url ? <img src={thumbUrl(item.url, 120)} alt="" loading="lazy" /> : <ImageOff size={18} />}
        <span>
          <strong>{item.name}</strong>
          <small>{item.reason || [pictureKind(item), item.look, item.pinned && '分镜指定'].filter(Boolean).join(' · ')}</small>
        </span>
      </button>
    )
  }
  return <>
    <div className="sh-pic-meta">
      <strong>{plan.model || '尚未选择视频模型'}</strong>
      <span>{info.join(' · ')}</span>
    </div>
    {current ? <div className="sh-pic-body">
      <div className="sh-ref-proof sh-pic-preview">
        {preview.url ? <ReferenceImage key={preview.url} item={preview} /> :
          <div className="sh-pic-empty"><ImageOff size={24} />{current.kind ? '暂无图片' : '找不到这份素材'}</div>}
        <div>
          <div><strong>{current.name}</strong><small>{linked ? '片段 ' + linked.no + ' · ' + linked.label :
            [pictureKind(current), current.look, current.reason].filter(Boolean).join(' · ')}</small></div>
          {linked && !linked.here ? <button type="button" onClick={() => onLocate(linked.id)}>定位片段 {linked.no}</button> :
            current.kind && <button type="button" onClick={() => onAsset(current.id)}>{current.url ? '查看素材' : '去补素材'}</button>}
        </div>
      </div>
      <div className="sh-pic-rail">
        {uses.length > 1 && <button className="sh-pic-trace" type="button" aria-expanded={!!linked}
          onClick={() => setTrace(linked ? '' : clipId)}>
          {linked ? <><ArrowLeft size={14} />返回本段图单</> : <><Layers size={14} />本集引用 · {uses.length} 段</>}
          {looks > 1 && <b>{looks} 套造型</b>}
        </button>}
        <div className="sh-pic-list" ref={list} key={linked ? 'uses' : 'refs'} role="group"
          aria-label={linked ? '本集素材引用' : '片段参考素材'} onKeyDown={event => {
            if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
            event.preventDefault()
            const buttons = Array.from(event.currentTarget.querySelectorAll('button'))
            const delta = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0
            const index = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 :
              buttons.indexOf(event.target as HTMLButtonElement) + delta
            const button = buttons[index]
            if (button) { button.focus(); button.click() }
          }}>
          {linked ? uses.map(use => <button key={use.id} type="button" aria-pressed={linked === use}
            onClick={() => setTrace(use.id)} data-change={use.changed || undefined}>
            <span className="sh-pic-ordinal">{use.here ? '本段' : use.changed ? '不同' : ''}</span>
            {use.url ? <img src={thumbUrl(use.url, 120)} alt="" loading="lazy" /> : <ImageOff size={18} />}
            <span><strong>片段 {use.no}</strong><small>{use.label}{use.pinned && ' · 分镜指定'}</small></span>
          </button>) : <>
            <h4>{numbered ? '预计使用' : '画面候选'} · {selected.length}</h4>
            {selected.map(row)}
            {!!skipped.length && <>
              <h4>未选用 · {skipped.length}</h4>
              {skipped.map(row)}
            </>}
          </>}
        </div>
      </div>
    </div> : <div className="sh-pic-empty">
      <ImageOff size={26} /><strong>本段还没有参考素材</strong>
      <span>在提示词中输入 @ 选择角色、场景或道具。</span>
    </div>}
    {linked ? <p>按本集已保存的素材引用和分镜指定统计。不同造型会标出，实际用图以各段核对结果为准。</p> :
      <p>{numbered ? '按当前工作流预估图号。' : '仅列出素材候选，首帧模式可能只发送首帧。'}出片时会按最新分镜和接戏帧重新核对。</p>}
  </>
}

export default function ClipPictureReview({ projectId, number, model, edited, onClose, onFrame, ...context }: PictureContext & {
  projectId: string; number: number; model: string; edited: boolean; onClose: () => void
  onFrame?: () => void
}) {
  const { review, error, retry } = useClipCheck<PicturePlan>('/projects/' + projectId + '/clips/' + context.clipId + '/picture-check', model)
  const unavailable = review && (!Array.isArray(review.selected) || !Array.isArray(review.skipped))
  return <Modal open width={818} title={'图片核对 · 片段 ' + String(number).padStart(2, '0')} onClose={onClose}>
    <div className="sh-pic-review">
      {edited && <p role="status">这里显示已保存的分镜，尚未保存的编辑未计入。</p>}
      {error || unavailable ? <div role="alert">{error || '暂时无法读取图片核对结果'}
        {onFrame && <button type="button" onClick={onFrame}>检查手动首帧</button>}
        <button type="button" onClick={retry}>重新核对</button>
      </div> : review ? <PictureList plan={review} {...context} /> : <p role="status">正在核对参考图…</p>}
      {review && !unavailable && !review.selected.length && !review.skipped.length &&
        <button type="button" onClick={onClose}>返回编辑</button>}
    </div>
  </Modal>
}

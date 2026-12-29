import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Check, Download, ImageOff, Images } from 'lucide-react'
import Modal from '../../components/Modal'
import { downloadFile, mediaUrl, thumbUrl } from '../../lib/api'
import { useToast } from '../../lib/store'
import { assetImageStale } from '../../lib/assetStale'
import type { Clip, Fragment, ProjectAsset } from '../../lib/types'
import './ClipFrameSettings.css'

type Mode = 'auto' | 'none' | 'first_last'
export type FrameChange = { first_frame_mode: Mode } | { first_frame_asset_id: string; first_frame_asset_url: string }
type Pick = { id: string; url: string } | Mode
type Size = { url: string; width: number; height: number }
const labels = { manual: '手动首帧', auto: '自动衔接', none: '只用参考图', first_last: '首尾帧' }
const tips = {
  auto: '连续机位优先接上一段尾帧，没有可衔接的尾帧时按当前模型处理。',
  none: '只用参考图，不接上一段的尾帧。',
  first_last: '首帧接上一段的尾帧，尾帧参考下一段的开场。',
}

type Props = {
  clip: Clip
  number: string
  members: Fragment[]
  mode: Fragment['first_frame_origin']
  allowLast: boolean
  ratio: string
  assets: ProjectAsset[]
  inEpisode: (asset: ProjectAsset) => boolean
  kinds: Record<string, string>
  onClose: () => void
  onSave: (input: FrameChange) => Promise<void>
}

export default function ClipFrameSettings({ clip, number, members, mode, allowLast, ratio, assets,
  inEpisode, kinds, onClose, onSave }: Props) {
  const [query, setQuery] = useState('')
  const [choice, setChoice] = useState<Pick | null>(null)
  const [choosing, setChoosing] = useState(mode === 'manual')
  const [base, setBase] = useState(clip.version)
  const toast = useToast()
  const [size, setSize] = useState<Size | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [previous, setPrevious] = useState(false)
  const [index, setIndex] = useState(0)
  const list = useRef<HTMLDivElement>(null)
  const manual = members.filter(f => f.first_frame_origin === 'manual')
  const original = manual[index] || manual[0] || members[0]
  const picked = choice && typeof choice !== 'string' ? choice : null
  const option = typeof choice === 'string' ? choice : null
  const asset = picked && assets.find(a => a.id === picked.id && a.image_url === picked.url)
  const hasOriginal = !!original?.first_frame_url
  const preview = !previous && picked ? picked.url : original?.first_frame_url || ''
  const visible = size?.url === preview ? size : null
  const loading = !!preview && !visible
  const [rw, rh] = ratio.split(':').map(Number)
  const issue = visible && (!visible.width ? '首帧加载失败' :
    rw > 0 && rh > 0 && Math.abs(visible.width / visible.height / (rw / rh) - 1) > 0.03 ? '画幅不符' : '')
  const same = picked && manual.length === 1 && members[0] === manual[0] && picked.url === manual[0].first_frame_url
  const changed = base === clip.version && (option ? option !== mode && (option !== 'first_last' || allowLast)
    : asset && !same && !previous && visible && !issue)
  const stale = asset && assetImageStale(asset)
  const term = query.trim().toLowerCase()
  const options: Mode[] = allowLast ? ['auto', 'none', 'first_last'] : ['auto', 'none']
  const matches = assets.filter(a => a.image_url?.startsWith('/static/') &&
    [a.name, kinds[a.kind], ...a.aliases || []].some(word => word?.toLowerCase().includes(term)))
    .map(a => ({ a, local: inEpisode(a), bound: clip.referenced_asset_ids?.includes(a.id) }))
    .sort((a, b) => Number(b.bound) - Number(a.bound) || Number(b.local) - Number(a.local))

  useEffect(() => {
    // 只提交用户实际看过的版本，刷新后的新图需要重新确认。
    if (saving) return
    if (base !== clip.version || (picked && !asset)) {
      setBase(clip.version)
      setChoice(null)
      setPrevious(false)
      setIndex(0)
      setChoosing(mode === 'manual')
      if (choice) setError('图片或片段已更新，请重新选择')
    }
  }, [base, clip.version, mode, picked, asset, choice, saving])

  useLayoutEffect(() => {
    if (list.current) list.current.scrollTop = 0
  }, [term])

  useLayoutEffect(() => {
    const mask = list.current?.closest<HTMLElement>('.sf-mask')
    const viewport = window.visualViewport
    if (!mask || !viewport) return
    const place = () => {
      mask.style.setProperty('--frame-height', viewport.height + 'px')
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

  function choose(value: Pick) {
    if (saving) return
    setError('')
    setChoosing(typeof value !== 'string')
    if (visible?.width === 0) setSize(null)
    setPrevious(false)
    setChoice(value)
  }

  async function downloadOriginal() {
    if (!original?.first_frame_url) return
    try {
      if (await downloadFile(original.first_frame_url, `片段${number}_首帧_${index + 1}`)) toast.ok('已保存首帧原图')
    } catch {
      toast.err('首帧原图未能下载，请检查连接后重试')
    }
  }

  async function save() {
    if (!changed || saving) return
    const input: FrameChange | null = option ? { first_frame_mode: option } :
      picked ? { first_frame_asset_id: picked.id, first_frame_asset_url: picked.url } : null
    if (!input) return
    setSaving(true)
    try {
      await onSave(input)
      onClose()
    } catch (e) {
      setError((e as Error).message || '设置未保存，请重试')
      setChoice(null)
      setPrevious(false)
      setSaving(false)
    }
  }

  const changeNote = choice && manual.length && !same
    ? (picked ? '将替换' : '将解除') + manual.length + ' 个手动首帧。' : ''
  const message = error || (previous ? '正在查看原图，切回新图再保存。' :
    picked && loading ? '正在核对原图尺寸…' :
    issue && picked ? (issue === '画幅不符' ? '请换用 ' + ratio + ' 的图片，首帧不会自动裁切。' : '请重新加载或选择其他图片。') :
    same ? '已在使用这张图片。' : changeNote + (choice && clip.video_url ? '旧成片保留并标为过期。' : '保存不触发生成。'))

  return <Modal open title={'首帧设置 · 片段 ' + number} sub={'当前 · ' + labels[mode] + '　' + ratio}
    width={782} onClose={() => { if (!saving) onClose() }}
    footer={<div className="sh-frame-actions">
      <span role={error ? 'alert' : 'status'}>{message}</span>
      <button type="button" disabled={saving} className="sf-btn ghost sm" onClick={onClose}>取消</button>
      <button type="button" className="sf-btn primary sm" disabled={!changed || saving} onClick={save}>{saving ? '保存中…' : '保存设置'}</button>
    </div>}>
    <div className="sh-frame-settings">
      <div className="sh-frame-modes" role="group" aria-label="首帧来源">
        <button type="button" aria-pressed={choosing} disabled={saving}
          onClick={() => { setChoice(null); setChoosing(true); setPrevious(false); list.current?.querySelector('button')?.focus() }}>
          <Images size={14} />选素材图
        </button>
        {options.map(m => <button key={m} type="button" disabled={saving} aria-pressed={!choosing && (option || mode) === m}
          onClick={() => choose(m)}>{labels[m]}</button>)}
      </div>
      <div className="sh-frame-work">
        <div className="sh-frame-left">
          <div className="sh-frame-preview">
            {preview && visible?.width !== 0 ? <img key={preview + ':' + attempt} src={mediaUrl(preview)}
              alt={picked && !previous ? '拟使用的首帧' : '当前首帧'}
              onLoad={e => setSize({ url: preview, width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight })}
              onError={() => setSize({ url: preview, width: 0, height: 0 })} /> :
              <span><ImageOff size={23} />{preview || manual.length ? '首帧加载失败' : '选择素材预览首帧'}</span>}
            {loading && <span role="status">正在加载原图…</span>}
            {visible && visible.width > 0 && <small data-warn={!!issue}>
              {visible.width} × {visible.height}{issue && ' · ' + issue}
            </small>}
          </div>
          <div className="sh-frame-info">
            <strong>{picked && !previous ? '新图 · ' + asset?.name : manual.length ? '当前手动首帧' : hasOriginal ? '当前首帧' : '本段开场'}</strong>
            {preview && !visible?.width && <button type="button" onClick={() => {
              setSize(null)
              setAttempt(n => n + 1)
            }}>重新加载</button>}
            {manual.length > 1 && (!picked || previous) &&
              <button type="button" aria-label="查看下一张原图" onClick={() => setIndex((index + 1) % manual.length)}>
                {index + 1} / {manual.length} ›
              </button>}
            {hasOriginal && (!picked || previous) && !!visible?.width &&
              <button type="button" title="下载首帧原图" aria-label="下载首帧原图" onClick={downloadOriginal}><Download size={13} /></button>}
            {picked && hasOriginal && <button type="button" aria-pressed={previous} onClick={() => setPrevious(!previous)}>
              {previous ? '看新图' : '看原图'}</button>}
          </div>
          <p>{option ? tips[option] : previous ? '已保留所选新图，可随时切回对比。'
            : picked && (issue || loading) ? '需选用与项目画幅匹配的素材主图。'
            : stale?.text || (picked ? '这张主图将用于第一镜，不接上段尾帧。'
            : !choosing && mode === 'first_last' && !allowLast ? '当前工作流不支持首尾帧，将按自动衔接处理。'
            : '选用项目素材的当前主图，或切换上方的衔接方式。')}</p>
        </div>
        <div className="sh-frame-pick">
          <input type="search" value={query} placeholder="搜索素材名、别名或分类" aria-label="搜索首帧素材"
            onChange={e => setQuery(e.target.value)} onKeyDown={e => {
              if (e.nativeEvent.isComposing) return
              if (e.key === 'Escape' && query) { e.preventDefault(); setQuery('') }
              if (e.key === 'ArrowDown') { e.preventDefault(); list.current?.querySelector('button')?.focus() }
            }} />
          <div className="sh-frame-list" ref={list} role="group" aria-label="本项目素材主图" onKeyDown={e => {
            if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return
            const buttons = Array.from(e.currentTarget.querySelectorAll('button'))
            const i = buttons.indexOf(e.target as HTMLButtonElement)
            e.preventDefault()
            buttons[e.key === 'Home' ? 0 : e.key === 'End' ? buttons.length - 1 : i + (e.key === 'ArrowDown' ? 1 : -1)]?.focus()
          }}>
            {matches.map(({ a, local, bound }) => <button type="button" key={a.id} disabled={saving}
              aria-pressed={a.id === asset?.id} onClick={() => choose({ id: a.id, url: a.image_url! })}>
              <img src={thumbUrl(a.image_url, 144)} alt="" loading="lazy" onError={e => {
                const img = e.currentTarget
                const full = mediaUrl(a.image_url)
                if (img.getAttribute('src') === full) img.hidden = true
                else img.src = full
              }} key={a.image_url} />
              <span><strong>{a.name}</strong><small>
                {[kinds[a.kind], bound ? '本段引用' : local ? '本集' : '其他集', assetImageStale(a) && '旧图'].filter(Boolean).join(' · ')}
              </small></span>
              {a.id === asset?.id && <Check size={16} />}
            </button>)}
            {!matches.length && <p>{term ? '没有匹配的图片' : '本项目暂无本地素材图，可先在素材设定中添加。'}</p>}
          </div>
        </div>
      </div>
    </div>
  </Modal>
}

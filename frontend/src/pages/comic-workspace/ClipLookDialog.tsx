import { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Check, ImageOff } from 'lucide-react'
import Modal from '../../components/Modal'
import VoicePlayButton from '../../components/VoicePlayButton'
import { thumbUrl } from '../../lib/api'
import { clipLookOf } from '../../lib/clipLooks'
import type { Clip, ProjectAsset, Voice } from '../../lib/types'
import { assetVoiceSource, uploadedVoiceUrl } from '../../lib/voicePlayer'
import { ReferenceImage } from './ClipReferenceReview'
import './ClipLookDialog.css'

type Props = {
  asset: ProjectAsset
  clips: Clip[]
  initialEnd: string
  numberOf: (clip: Clip) => string
  locked: (clip: Clip) => boolean
  voices: Voice[]
  episodeIndex?: number | null
  disabled: boolean
  busy: boolean
  onClose: () => void
  onApply: (look: string, targets: Clip[]) => void
}

export default function ClipLookDialog({ asset, clips, initialEnd, numberOf, locked, voices, episodeIndex,
  disabled, busy, onClose, onApply }: Props) {
  // 形象规划的自动项和手选项可能共用一张图，但绑定不同的音色。
  function resolve(clip: Clip) {
    const { manual, look, plan, voicePlan } = clipLookOf(asset, clip, episodeIndex)
    const key = voicePlan?.voice_key
    const sample = assetVoiceSource(asset, voices, key)
    return {
      id: manual && look ? look.id : '', url: look?.url || asset.image_url || '',
      voice: key || uploadedVoiceUrl(asset) || asset.voice_key || '',
      label: sample?.label || '按角色描述推荐', sample: sample?.url, plan,
    }
  }
  const saved = resolve(clips[0])
  const [choice, setChoice] = useState(saved.id)
  const [end, setEnd] = useState(initialEnd)
  const list = useRef<HTMLDivElement>(null)
  const auto = resolve({ ...clips[0], asset_looks: {} })
  const options = [
    { ...auto, name: auto.plan ? '自动 · ' + auto.plan.label : '跟随当前形象' },
    ...(asset.looks || []).map((look, i) => ({
      ...resolve({ ...clips[0], asset_looks: { [asset.id]: { look: look.id, url: look.url } } }),
      name: look.label?.trim() || '第 ' + (i + 1) + ' 套',
    })),
  ]
  const next = options.find(o => o.id === choice)
  const targets = clips.slice(0, clips.findIndex(c => c.id === end) + 1)
  const working = targets.find(locked)
  const numbers = targets.map(numberOf).join('、')
  let changed = 0, voiceChanges = 0, outdated = 0
  if (next) for (const clip of targets) {
    const prior = resolve(clip)
    if (prior.id !== choice) changed++
    const voice = prior.voice !== next.voice
    if (voice) voiceChanges++
    if ((voice || prior.url !== next.url) && clip.video_url && clip.video_status !== 'stale') outdated++
  }
  const problem = !next ? '形象已移除，请重新选择' : !targets.length ? '片段已变动，请重选范围' :
    working ? '片段 ' + numberOf(working) + ' 正在处理，请调整范围' : ''
  const summary = [voiceChanges && voiceChanges + ' 段换音色', outdated && outdated + ' 段已有成片需更新']
    .filter(Boolean).join(' · ') || (changed ? '只保存选择，不会自动生成' : '已使用这项设置')
  useLayoutEffect(() => {
    const rail = list.current
    if (!rail) return
    const reveal = () => rail.querySelector('[aria-pressed=true]')?.scrollIntoView({ block: 'nearest' })
    const observer = new ResizeObserver(reveal)
    observer.observe(rail)
    reveal()
    return () => observer.disconnect()
  }, [choice])

  return createPortal(
    <Modal open width={800} title={'选择形象 · ' + asset.name} onClose={onClose}>
      <div className="sh-look">
        <div className="sh-look-view">
          <div className="sh-ref-proof sh-look-photo">
            {next?.url ? <ReferenceImage key={next.url} item={{ ...next, kind: '角色' }} /> :
              <span><ImageOff size={20} />暂无参考图</span>}
            {next?.sample && <div className="sh-look-voice">
              <VoicePlayButton url={next.sample} label={next.label} stopOnUnmount size="md" />
              <span>{next.label}</span>
            </div>}
          </div>
          <div ref={list} className="sh-look-list" role="group" aria-label="形象与音色"
            onKeyDown={e => {
              if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) return
              e.preventDefault()
              const buttons = Array.from(e.currentTarget.querySelectorAll('button'))
              const index = e.key === 'Home' ? 0 : e.key === 'End' ? buttons.length - 1 :
                buttons.indexOf(e.target as HTMLButtonElement) + (e.key === 'ArrowUp' ? -1 : 1)
              buttons[index]?.focus()
              buttons[index]?.click()
            }}>
            {options.map(o => <button key={o.id} type="button" disabled={busy} aria-pressed={choice === o.id}
              onClick={() => setChoice(o.id)}>
              {o.url ? <img src={thumbUrl(o.url, 120)} alt="" loading="lazy" /> : <ImageOff size={20} />}
              <span><strong>{o.name}</strong><small>{o.id === saved.id && <b>本段</b>}{o.label}</small></span>
              {choice === o.id && <Check size={16} />}
            </button>)}
          </div>
        </div>
        <div className="sh-look-action">
          <label>应用范围
            <select aria-label="应用范围" value={end} disabled={busy} onChange={e => setEnd(e.target.value)}>
              {!targets.length && <option value={end} disabled>请重新选择</option>}
              {clips.map((clip, i) => <option key={clip.id} value={clip.id}>
                {i ? '到片段 ' + numberOf(clip) : '只这一段'}
              </option>)}
            </select>
          </label>
          <div role="status">
            <strong title={numbers}>片段 {numbers || '待选'}</strong>
            <span className={problem || outdated ? 'warn' : undefined}>{problem || summary}</span>
          </div>
          <button type="button" className="sf-btn primary" disabled={busy || disabled || !!problem || !changed}
            onClick={() => onApply(choice, targets)}>{busy ? '保存中…' : '应用到 ' + targets.length + ' 段'}</button>
        </div>
      </div>
    </Modal>, document.body,
  )
}

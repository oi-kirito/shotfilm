/* 11-28：按片段选角色形象（片段面板参考图下面一行）。
   角色有两套以上形象时显示：选这一段（或这一段到后面某一段）用哪一套。
   出片时参考图换成选的那套；同一个角色和上一段用的形象不一样，这一段不接上一段尾帧（后端 clip_looks.py）。
   只改片段上的选择，不改素材本身；选择变了的段已有成片会标过期。 */
import { useMemo, useState } from 'react'
import { Images } from 'lucide-react'
import { put, thumbUrl } from '../../lib/api'
import { friendlyError } from '../../lib/friendlyError'
import { useToast } from '../../lib/store'
import type { Clip, Fragment, ProjectAsset, Voice } from '../../lib/types'
import { clipLookOf } from '../../lib/clipLooks'
import { assetVoiceSource } from '../../lib/voicePlayer'
import ClipLookDialog from './ClipLookDialog'

type Props = {
  projectId: string
  episodeId: string
  clip: Clip
  clips: Clip[]
  numbers?: ReadonlyMap<number, number>
  isProcessing?: (clip: Clip) => boolean
  fragments?: Fragment[]
  assets: ProjectAsset[]
  voices: Voice[]
  /** 片段所在的是第几集（形象规划按集自动选） */
  episodeIndex?: number | null
  disabled?: boolean
  beforeSave?: () => Promise<boolean>
  onSaving?: (clipIds: string[]) => void
  onDone: () => unknown
}

const lookName = (label: string | undefined, n: number) => (label || '').trim() || `第 ${n} 套`

export default function ClipLookPicker({ projectId, episodeId, clip, clips, fragments, assets, voices,
  episodeIndex, disabled, beforeSave, onSaving, onDone, numbers, isProcessing }: Props) {
  const toast = useToast()
  const [busy, setBusy] = useState('')
  const [preview, setPreview] = useState('')
  const [until, setUntil] = useState<Record<string, string>>({})
  const sorted = useMemo(() => clips.filter(c => !numbers || numbers.has(c.index)).sort((a, b) => a.index - b.index), [clips, numbers])
  const numberOf = (c: Clip) => String(numbers?.get(c.index) ?? (sorted.indexOf(c) + 1)).padStart(2, '0')
  const locked = (c: Clip) => c.video_status === 'rendering' || !!isProcessing?.(c)
  // 逐镜手选的角色可以不出现在提示词中。显示、范围选项和提交必须按同一份名单。
  const cast = useMemo(() => {
    const pinned = new Map(fragments?.map(f => [f.id, f.character_asset_ids]))
    return new Map(clips.map(c => {
      const ids = new Set(c.referenced_asset_ids)
      for (const fid of c.source_segment_ids || []) {
        for (const id of pinned.get(fid) || []) ids.add(id)
      }
      return [c.id, ids]
    }))
  }, [clips, fragments])
  const chars = Array.from(cast.get(clip.id) || [])
    .map((rid) => assets.find((a) => a.id === rid))
    .filter((a): a is ProjectAsset => !!a && a.kind === 'character' &&
      ((a.looks?.length || 0) > 1 || !!a.look_plans?.length || clipLookOf(a, clip, episodeIndex).manual))
  if (!chars.length) return null

  async function apply(asset: ProjectAsset, lookId: string, targets: Clip[]) {
    if (busy || disabled || !targets.length) return
    const working = targets.find(locked)
    if (working) return toast.warn('片段 ' + numberOf(working) + ' 正在处理，请缩小范围或稍后再试')
    const ids = targets.map(c => c.id)
    setBusy(asset.id)
    onSaving?.(ids)
    try {
      if (beforeSave && !await beforeSave()) return
      const out = await put<{ changed: number[]; updated: number[] }>(
        `/projects/${projectId}/episodes/${episodeId}/clip-looks`,
        { asset_id: asset.id, look_id: lookId || null, clip_ids: ids },
      )
      await onDone()
      setUntil(m => ({ ...m, [asset.id]: clip.id }))
      setPreview('')
      const n = out.updated.length
      if (n !== ids.length) {
        toast.warn(`已应用 ${n} 段，另有 ${ids.length - n} 段的角色已变动，请重新核对`)
        return
      }
      toast.ok((n > 1 ? `已给 ${n} 个片段设好${asset.name}的形象` : `已设好这一段${asset.name}的形象`)
        + (out.changed.length ? '，下次出片生效' : ''))
    } catch (e) {
      toast.err(friendlyError(e).text)
    } finally {
      setBusy('')
      onSaving?.([])
    }
  }

  return (
    <div className="sh-clook-row" role="group" aria-label="按片段选角色形象">
      {chars.map((a) => {
        const looks = a.looks || []
        const eff = clipLookOf(a, clip, episodeIndex)
        const current = eff.manual ? eff.look || undefined : undefined
        const eligible = sorted.filter(c => c.index >= clip.index && cast.get(c.id)?.has(a.id))
        const last = Math.max(0, eligible.findIndex(c => c.id === until[a.id]))
        const endpoint = eligible[last] || clip
        const canChoose = looks.length > 1 || eff.manual
        const shownUrl = eff.look?.url || a.image_url || ''
        const autoLabel = eff.plan ? `自动：${eff.plan.label}` : '跟随当前形象'
        const voiceName = assetVoiceSource(a, voices, eff.voicePlan?.voice_key)?.label || '按角色描述推荐'
        return (
          <div key={a.id} className="sh-clook-item">
            {canChoose ? <button type="button" className="sh-clook-open" aria-haspopup="dialog"
              aria-label={'看图选形象 · ' + a.name} title={a.name + ' · 看图选择形象，核对音色和应用片段'}
              disabled={disabled || !!busy} onClick={() => setPreview(a.id)}>
              {shownUrl && <img src={thumbUrl(shownUrl, 80)} alt="" />}
              <span>{a.name}</span><Images size={14} />
            </button> : <>
              {shownUrl && <img src={thumbUrl(shownUrl, 80)} alt="" />}
              <span className="sh-clook-name">{a.name}</span>
            </>}
            {canChoose && <select
              aria-label={`${a.name}的片段形象`}
              value={current?.id || ''}
              disabled={disabled || !!busy}
              onChange={(e) => void apply(a, e.currentTarget.value, eligible.slice(0, last + 1))}
              title="选了以后，出片用这套定妆图；和上一段用的不一样时，这一段不接上一段的结尾画面"
            >
              <option value="">{autoLabel}</option>
              {looks.map((l, i) => (
                <option key={l.id} value={l.id}>
                  {lookName(l.label, i + 1)}{l.url === a.image_url ? '（当前）' : ''}
                </option>
              ))}
            </select>}
            {eligible.length > 1 && canChoose ? (
              <select
                className="sh-clook-until"
                aria-label={a.name + '的形象应用范围'}
                value={endpoint.id}
                disabled={disabled || !!busy}
                onChange={(e) => {
                  const id = e.currentTarget.value
                  setUntil((m) => ({ ...m, [a.id]: id }))
                }}
                title="下次选形象时一起应用到这几段（只算这个角色出场的段）"
              >
                <option value={clip.id}>只这一段</option>
                {eligible.slice(1).map((c) => (
                  <option key={c.id} value={c.id}>到片段 {numberOf(c)}</option>
                ))}
              </select>
            ) : null}
            {!!a.look_plans?.length && <span className="sh-clook-voice">声音 · {eff.voicePlan && `${eff.voicePlan.label} · `}{voiceName}</span>}
            {busy === a.id ? <span className="sh-clook-busy">保存中…</span> : null}
            {preview === a.id && <ClipLookDialog asset={a} clips={eligible} initialEnd={endpoint.id}
              numberOf={numberOf} locked={locked} voices={voices} episodeIndex={episodeIndex}
              disabled={!!disabled} busy={!!busy} onClose={() => { if (!busy) setPreview('') }}
              onApply={(id, targets) => void apply(a, id, targets)} />}
          </div>
        )
      })}
    </div>
  )
}

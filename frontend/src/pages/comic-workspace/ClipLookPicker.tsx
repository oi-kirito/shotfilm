/* 11-28：按片段选角色形象（片段面板参考图下面一行）。
   角色有两套以上形象时显示：选这一段（或这一段到后面某一段）用哪一套。
   出片时参考图换成选的那套；同一个角色和上一段用的形象不一样，这一段不接上一段尾帧（后端 clip_looks.py）。
   只改片段上的选择，不改素材本身；选择变了的段已有成片会标过期。 */
import { useMemo, useState } from 'react'
import { put, thumbUrl } from '../../lib/api'
import { friendlyError } from '../../lib/friendlyError'
import { useToast } from '../../lib/store'
import type { Clip, ProjectAsset, Voice } from '../../lib/types'
import { clipLookOf } from '../../lib/clipLooks'
import { assetVoiceSource } from '../../lib/voicePlayer'

type Props = {
  projectId: string
  episodeId: string
  clip: Clip
  clips: Clip[]
  assets: ProjectAsset[]
  voices: Voice[]
  /** 片段所在的是第几集（形象规划按集自动选） */
  episodeIndex?: number | null
  disabled?: boolean
  onDone: () => unknown
}

const lookName = (label: string | undefined, n: number) => (label || '').trim() || `第 ${n} 套`

export default function ClipLookPicker({ projectId, episodeId, clip, clips, assets, voices, episodeIndex, disabled, onDone }: Props) {
  const toast = useToast()
  const [busy, setBusy] = useState('')
  const [until, setUntil] = useState<Record<string, string>>({})
  const sorted = useMemo(() => [...clips].sort((a, b) => a.index - b.index), [clips])
  const position = (c: Clip) => sorted.findIndex((x) => x.id === c.id) + 1
  const chars = (clip.referenced_asset_ids || [])
    .map((rid) => assets.find((a) => a.id === rid))
    .filter((a): a is ProjectAsset => !!a && a.kind === 'character' && ((a.looks?.length || 0) > 1 || !!a.look_plans?.length))
  if (!chars.length) return null

  async function apply(asset: ProjectAsset, lookId: string, last: number) {
    const ids = sorted
      .filter((c) => c.index >= clip.index && c.index <= last && (c.referenced_asset_ids || []).includes(asset.id))
      .map((c) => c.id)
    setBusy(asset.id)
    try {
      const out = await put<{ changed: number[]; updated: number[] }>(
        `/projects/${projectId}/episodes/${episodeId}/clip-looks`,
        { asset_id: asset.id, look_id: lookId || null, clip_ids: ids },
      )
      await onDone()
      const n = out.updated.length
      toast.ok((n > 1 ? `已给 ${n} 个片段设好${asset.name}的形象` : `已设好这一段${asset.name}的形象`)
        + (out.changed.length ? '；有成片的段已标过期，重出后生效' : ''))
    } catch (e) {
      toast.err(friendlyError(e).text)
    } finally {
      setBusy('')
    }
  }

  return (
    <div className="sh-clook-row" role="group" aria-label="按片段选角色形象">
      {chars.map((a) => {
        const looks = a.looks || []
        const eff = clipLookOf(a, clip, episodeIndex)
        const current = eff.manual ? eff.look || undefined : undefined
        const later = sorted.filter((c) => c.index > clip.index && (c.referenced_asset_ids || []).includes(a.id))
        const endpoint = later.find((c) => c.id === until[a.id]) || clip
        const shownUrl = eff.look?.url || a.image_url || ''
        const autoLabel = eff.plan ? `自动：${eff.plan.label}` : '跟随当前形象'
        const voiceName = assetVoiceSource(a, voices, eff.voicePlan?.voice_key)?.label || '按角色描述推荐'
        return (
          <div key={a.id} className="sh-clook-item">
            {shownUrl ? <img src={thumbUrl(shownUrl, 80)} alt="" aria-hidden="true" /> : null}
            <span className="sh-clook-name" title="这一段这个角色用哪套形象（出片参考图跟着换）">{a.name}</span>
            {(looks.length > 1 || eff.manual) && <select
              aria-label={`${a.name}的片段形象`}
              value={current?.id || ''}
              disabled={disabled || busy === a.id}
              onChange={(e) => void apply(a, e.currentTarget.value, endpoint.index)}
              title="选了以后，出片用这套定妆图；和上一段用的不一样时，这一段不接上一段的结尾画面"
            >
              <option value="">{autoLabel}</option>
              {looks.map((l, i) => (
                <option key={l.id} value={l.id}>
                  {lookName(l.label, i + 1)}{l.url === a.image_url ? '（当前）' : ''}
                </option>
              ))}
            </select>}
            {!!a.look_plans?.length && <span>声音 · {eff.voicePlan && `${eff.voicePlan.label} · `}{voiceName}</span>}
            {later.length && (looks.length > 1 || eff.manual) ? (
              <select
                className="sh-clook-until"
                value={endpoint.id}
                disabled={disabled || busy === a.id}
                onChange={(e) => {
                  const id = e.currentTarget.value
                  setUntil((m) => ({ ...m, [a.id]: id }))
                }}
                title="下次选形象时一起应用到这几段（只算这个角色出场的段）"
              >
                <option value={clip.id}>只这一段</option>
                {later.map((c) => (
                  <option key={c.id} value={c.id}>到片段 {String(position(c)).padStart(2, '0')}</option>
                ))}
              </select>
            ) : null}
            {busy === a.id ? <span className="sh-clook-busy">保存中…</span> : null}
          </div>
        )
      })}
    </div>
  )
}

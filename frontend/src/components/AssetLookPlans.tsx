/* 11-28：素材侧栏 · 形象规划（角色在剧情里的几套形象：幼年 / 成年、白大褂 / 便装）。
   - 没有规划：一个「按描述拆形象」按钮（一次文本调用，不出图）；
   - 有规划：每套一行 —— 名字、从第几集开始、绑哪张图（已有的形象里选，或「待出图」）；
     「生成缺的形象」只给还没图的那几套出图（每套一张，花出图额度）。
   片段按所在集自动选对应那套（手动在片段面板选的优先），见后端 services/clip_looks.py。 */
import { createPortal } from 'react-dom'
import VoicePickerModal from './VoicePickerModal'
import { assetVoiceSource } from '../lib/voicePlayer'
import { useState } from 'react'
import { ApiError, get, mediaUrl, post, put } from '../lib/api'
import { friendlyError } from '../lib/friendlyError'
import { useToast } from '../lib/store'
import type { LookPlan, ProjectAsset, Voice } from '../lib/types'

type Props = {
  projectId: string
  asset: ProjectAsset
  disabled?: boolean
  imageModel?: string
  voices?: Voice[]
  onSaved: (asset: ProjectAsset) => void
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function EpisodeStart({ plan, disabled, onSave }: {
  plan: LookPlan
  disabled: boolean
  onSave: (episode: number) => Promise<boolean>
}) {
  const [draft, setDraft] = useState<string | null>(null)
  const original = String(plan.from_episode ?? 1)
  const changed = draft !== null && draft !== original
  const episode = Number(draft)
  const valid = Number.isSafeInteger(episode) && episode >= 1

  async function commit() {
    if (!changed || !valid || disabled) return
    if (episode === Number(original) || await onSave(episode)) setDraft(null)
  }

  return <>
    <label className="sh-plan-ep">
      第
      <input type="number" min={1} step={1} value={draft ?? original} disabled={disabled}
        aria-label={`${plan.label}起始集`} aria-invalid={changed && !valid}
        onChange={e => setDraft(e.currentTarget.value === original ? null : e.currentTarget.value)}
        onKeyDown={e => {
          if (!changed || (e.key !== 'Enter' && e.key !== 'Escape')) return
          e.preventDefault()
          e.stopPropagation()
          if (e.key === 'Escape') setDraft(null)
          else void commit()
        }} />
      集起
    </label>
    {changed && <>
      <button type="button" aria-label={`保存${plan.label}起始集`} disabled={disabled || !valid} onClick={() => void commit()}>保存</button>
      <button type="button" aria-label={`取消修改${plan.label}起始集`} disabled={disabled} onClick={() => setDraft(null)}>取消</button>
      {!valid && <span className="tip">请输入大于 0 的整数</span>}
    </>}
  </>
}

export default function AssetLookPlans({ projectId, asset, disabled, imageModel, voices = [], onSaved }: Props) {
  const toast = useToast()
  const [busy, setBusy] = useState('')
  const [editingStage, setEditingStage] = useState<Pick<LookPlan, 'id' | 'label'> | null>(null)
  const [loadedVoices, setLoadedVoices] = useState<Voice[]>([])
  const library = voices.length ? voices : loadedVoices
  const plans = asset.look_plans || []
  const editing = plans.find(p => p.id === editingStage?.id && p.label === editingStage.label)
  const looks = asset.looks || []
  const lookOf = (plan: LookPlan) => looks.find((l) => l.id === plan.look_id)
  const missing = plans.filter((p) => !lookOf(p))
  /* 「跟随角色」实际是哪个声音：上传过声音就是上传的，否则是素材选的音色 */
  const baseVoice = assetVoiceSource(asset, library)?.label || ''

  async function openVoice(plan: LookPlan) {
    if (!library.length) {
      setBusy('voices')
      try {
        const out = await get<{ items: Voice[] }>(`/projects/${projectId}/voices`)
        if (!out.items.length) throw new Error('音色库为空，请检查项目音色配置')
        setLoadedVoices(out.items)
      } catch (e) {
        toast.err(friendlyError(e).text)
        return
      } finally {
        setBusy('')
      }
    }
    setEditingStage({ id: plan.id, label: plan.label })
  }

  async function recommend(plan: LookPlan) {
    setBusy('recommend')
    try {
      const out = await post<{ voice_key: string; name: string }>(`/projects/${projectId}/voice/recommend`, {
        name: asset.name, description: (asset.description || '').slice(0, 2000), stage_description: `${plan.label} ${plan.desc}`,
      })
      if (await save(plans.map((p) => p.id === plan.id ? { ...p, voice_key: out.voice_key } : p), `${plan.label}已改用${out.name}`)) {
        setEditingStage(null)
      }
    } catch (e) {
      toast.err(friendlyError(e).text)
    } finally {
      setBusy('')
    }
  }

  async function refresh() {
    const out = await get<{ items?: ProjectAsset[] }>(`/projects/${projectId}/assets`)
    const fresh = (out.items || []).find((a) => a.id === asset.id)
    if (fresh) onSaved(fresh)
  }

  async function split() {
    setBusy('split')
    try {
      const out = await post<{ task: { id: string } }>(`/projects/${projectId}/assets/${asset.id}/split-looks`)
      toast.push(`正在按描述拆「${asset.name}」的形象（只调用一次文本模型，不出图）…`)
      for (let i = 0; i < 90; i++) {
        await sleep(2000)
        const t = await get<{ task?: { status: string; stage?: string; error?: string } } & { status?: string; stage?: string; error?: string }>(`/tasks/${out.task.id}`)
        const task = t.task || t
        if (task.status === 'succeeded') {
          await refresh()
          toast.ok(task.stage || '拆好了')
          return
        }
        if (task.status === 'failed' || task.status === 'canceled') {
          toast.err(task.error || '拆形象没成功')
          return
        }
      }
      toast.warn('还在拆，稍后刷新看看')
    } catch (e) {
      toast.err(friendlyError(e).text)
    } finally {
      setBusy('')
    }
  }

  async function save(next: LookPlan[], tip?: string) {
    setBusy('save')
    try {
      const out = await put<{ asset: ProjectAsset }>(`/projects/${projectId}/assets/${asset.id}/look-plans`, { plans: next, base_plans: plans })
      onSaved(out.asset)
      if (tip) toast.ok(tip)
      return true
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        try {
          await refresh()
        } catch {
          toast.err('规划已变动，读取最新设置失败，请刷新后重试')
          return false
        }
      }
      toast.err(friendlyError(e).text)
      return false
    } finally {
      setBusy('')
    }
  }

  async function generateMissing() {
    setBusy('gen')
    try {
      await post(`/projects/${projectId}/assets/extract`, { asset_ids: [asset.id], model_str: imageModel || undefined })
      toast.push(`已开始给「${asset.name}」补出 ${missing.length} 套形象，每套一张图，完成后自动显示`)
    } catch (e) {
      toast.err(friendlyError(e).text)
    } finally {
      setBusy('')
    }
  }

  if (asset.kind !== 'character') return null
  if (!plans.length) {
    return (
      <div className="sh-side-plans is-empty">
        <button type="button" disabled={disabled || !!busy || !(asset.description || '').trim()} onClick={() => void split()}
          title="描述里写了几个年龄段或几套衣服（如「幼年穿…；成年穿…」）时，拆成几套形象，各出一张定妆图，片段按集自动选">
          {busy === 'split' ? '正在拆…' : '按描述拆形象'}
        </button>
        <span className="tip">剧情里年龄变了或长期换装时用</span>
      </div>
    )
  }
  return (
    <div className="sh-side-plans" role="group" aria-label="形象规划">
      <div className="sh-side-plans-head">
        <b>形象规划</b>
        <span className="tip">片段按所在集自动用对应那套的图和声音，片段面板里手动选的优先</span>
      </div>
      {plans.map((plan, i) => {
        const look = lookOf(plan)
        return (
          <div key={plan.id} className="sh-plan-row">
            {look ? <img src={mediaUrl(look.url)} alt="" aria-hidden="true" /> : <span className="sh-plan-noimg">待出图</span>}
            <div className="sh-plan-main">
              <b title={plan.desc}>{plan.label || `第 ${i + 1} 套`}</b>
              <span className="sh-plan-desc" title={plan.desc}>{plan.desc}</span>
            </div>
            <div className="sh-plan-ctrl">
            <EpisodeStart plan={plan} disabled={!!disabled || !!busy}
              onSave={episode => save(plans.map(p => p.id === plan.id ? { ...p, from_episode: episode } : p),
                `${plan.label}已设为从第 ${episode} 集开始`)} />
            <button type="button" className="sh-plan-voice" disabled={disabled || !!busy}
              aria-label={`更换${plan.label}的声音`} onClick={() => void openVoice(plan)}>
              {plan.voice_key ? library.find(v => v.key === plan.voice_key)?.name || plan.voice_key : `跟随角色 · ${baseVoice || '未设音色'}`} · 换声
            </button>
            <select value={plan.look_id && look ? plan.look_id : ''} disabled={disabled || !!busy}
              title="这一套用哪张图：可以绑已有的形象（不花钱），或留空等「生成缺的形象」出一张"
              onChange={(e) => {
                const id = e.currentTarget.value || null
                void save(plans.map((p) => (p.id === plan.id ? { ...p, look_id: id } : p)), id ? `「${plan.label}」已绑定` : undefined)
              }}>
              <option value="">图：待出图</option>
              {looks.map((l, k) => (
                <option key={l.id} value={l.id}>图：{l.label || `第 ${k + 1} 套`}{l.url === asset.image_url ? '（当前）' : ''}</option>
              ))}
            </select>
            </div>
          </div>
        )
      })}
      {editing && createPortal(<VoicePickerModal open busy={!!busy} voices={library} value={editing.voice_key || ''}
        title={`${asset.name} · ${editing.label}配音`} sub="试听后确认，只对这一套形象生效"
        onClose={() => setEditingStage(null)} onConfirm={(key) => save(plans.map(p => p.id === editing.id ? { ...p, voice_key: key } : p), `${editing.label}音色已保存`)}
        top={<div className="sh-plan-acts">
          <button className="sf-btn" type="button" onClick={() => void recommend(editing)}>应用阶段推荐</button>
          <button className="sf-btn" type="button" onClick={async () => {
            if (await save(plans.map(p => p.id === editing.id ? { ...p, voice_key: null } : p), `${editing.label}已跟随角色声音`)) setEditingStage(null)
          }}>跟随角色{baseVoice && ` · ${baseVoice}`}</button>
        </div>} />, document.body)}
      <div className="sh-plan-acts">
        {missing.length ? (
          <button type="button" className="primary" disabled={disabled || !!busy} onClick={() => void generateMissing()}
            title="只给还没绑图的那几套出图，每套一张（花出图额度）；当前主图不动">
            {busy === 'gen' ? '提交中…' : `生成缺的形象（${missing.length} 张）`}
          </button>
        ) : <span className="tip">每套都有图了</span>}
        <button type="button" disabled={disabled || !!busy} onClick={() => void split()} title="按现在的描述重新拆一遍（已绑的图按名字保留）">
          {busy === 'split' ? '正在拆…' : '重新拆'}
        </button>
        <button type="button" disabled={disabled || !!busy} onClick={() => void save([], '已去掉形象规划，片段恢复用当前形象')}>
          不要规划
        </button>
      </div>
    </div>
  )
}

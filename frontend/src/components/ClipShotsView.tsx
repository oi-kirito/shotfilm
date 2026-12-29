/**
 * 片段编辑区的「中文分镜描述」视图：把 clip.shots[] 里每个镜头的画面、动作、人物状态、台词、
 * 环境音按人能读的样子排出来，代替默认直接摊开几千字的原始提示词（含英文 H3 结构）。
 *
 * 出片用的仍然是 clip.prompt（完整提示词）。传了 onEdit 时画面 / 动作 / 声音可以逐项改：后端改 shots 后按同一套
 * 渲染重写 clip.prompt（POST /clips/:id/shots/edit）。台词只读：必须与剧本原文逐字一致。
 * 没有 shots（SHUO 导入、手写的片段）时退回显示成员分镜的原文；两样都没有时由调用方显示原文。
 *
 * 12-24：新增「角色参考」一行（跨镜头角色参考的选择与持久化，人物一致性）——每个镜头对应一条后端分镜
 * （ProjectFragment，按位置和 clip.shots 的下标一一对应，见后端 _official_member_shots 的排序口径），
 * 这里让用户为「这一镜」显式勾选要用哪些角色定妆图，存进 fragment.character_asset_ids，持久化后不随
 * 重新生成丢失；出片时只读，仍可查看这一镜指定的形象。
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Repeat2 } from 'lucide-react'
import type { Clip, Fragment, ProjectAsset } from '../lib/types'
import { shotWindows, type ShotReplay } from '../lib/shotReplay'
import AssetText from './AssetText'
import { thumbUrl } from '../lib/api'
import { clipLookOf } from '../lib/clipLooks'

export type ShotEditField = 'visual_content' | 'performance_flow' | 'sound_environment'
export type ShotEditHandler = (shotIndex: number, field: ShotEditField, value: string) => Promise<boolean>

/** 跨镜头角色参考：把这一镜（按 fragmentId）显式选中的角色资产 id 列表存起来 */
export type ShotCharacterHandler = (fragmentId: string, assetIds: string[]) => Promise<boolean>

/* 一行可编辑的分镜描述：点「改」变成输入框，保存成功才收起；失败保留输入内容 */
function EditableRow({
  label, text, assets, onSave, hint,
}: {
  label: string
  text: string
  assets: ProjectAsset[]
  onSave?: (value: string) => Promise<boolean>
  hint?: string
}) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(text)
  const [saving, setSaving] = useState(false)
  const pending = editing && !!onSave && (saving || draft.trim() !== text.trim())
  useEffect(() => {
    if (!pending) return
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [pending])
  /* 11-26 打磨16：取消 / 保存后焦点回到「改」按钮（输入框卸载后焦点会丢到页面最上面）。hook 在提前 return 之前 */
  const editBtn = useRef<HTMLButtonElement>(null)
  const backToButton = () => window.requestAnimationFrame(() => editBtn.current?.focus())
  const cancel = () => { setEditing(false); setDraft(text); backToButton() }
  const commit = async () => {
    if (!onSave || saving || draft.trim() === text.trim()) return
    setSaving(true)
    const ok = await onSave(draft)
    setSaving(false)
    if (ok) { setEditing(false); backToButton() }
  }
  if (editing && onSave) {
    return (
      <div className="sh-shot-row is-editing">
        <em>{label}</em>
        <div className="sh-shot-edit">
          <textarea
            className="sf-textarea"
            rows={Math.min(8, Math.max(2, Math.ceil(draft.length / 40)))}
            value={draft}
            data-shot-pending={pending || undefined}
            autoFocus
            disabled={saving}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) { event.stopPropagation(); return }
              if (event.key === 'Escape') { event.stopPropagation(); cancel() }
              else if ((event.ctrlKey || event.metaKey) && (event.key === 'Enter' || event.key.toLowerCase() === 's')) {
                event.preventDefault()
                if (!event.repeat) void commit()
              }
            }}
            aria-label={`修改${label}`}
          />
          <div className="sh-shot-edit-hint">{hint ? `${hint}。` : ''}Ctrl+Enter 保存，Esc 取消</div>
          <div className="sh-shot-edit-actions">
            <button type="button" className="sh-ed-mini" disabled={saving}
              onClick={cancel}>取消</button>
            <button type="button" className="sh-ed-mini primary" disabled={saving || draft.trim() === text.trim()}
              title={draft.trim() === text.trim() ? '还没有改动' : '保存（Ctrl+Enter）'}
              onClick={() => void commit()}>{saving ? '保存中…' : '保存'}</button>
          </div>
        </div>
      </div>
    )
  }
  return (
    <div className="sh-shot-row">
      <em>{label}</em>
      {text ? <AssetText className="sh-shot-text" text={text} assets={assets} /> : <span className="sh-shot-text sh-shot-empty">（未填写）</span>}
      {onSave ? (
        <button type="button" ref={editBtn} className="sh-shot-editbtn" title={`修改${label}`} aria-label={`修改${label}`}
          onClick={() => { setDraft(text); setEditing(true) }}>改</button>
      ) : null}
    </div>
  )
}

function ShotCharacterRow({ fragmentId, selectedIds, characters, onSet }: {
  fragmentId: string
  selectedIds: string[]
  characters: ProjectAsset[]
  onSet?: ShotCharacterHandler
}) {
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const row = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const available = characters.filter(a => a.image_url)
  const byId = new Map(characters.map(a => [a.id, a]))
  const expanded = open && !!onSet
  const chosen = selectedIds.filter(id => byId.get(id)?.image_url)
  const chips = expanded ? selectedIds.filter(id => !byId.get(id)?.image_url) : selectedIds

  // 只滚动分镜列表。避免最下面的镜头展开时，角色图全在可视区外。
  useLayoutEffect(() => {
    const list = row.current?.closest('.sh-shots')
    if (!expanded || !list || !row.current) return
    const bounds = row.current.getBoundingClientRect()
    const view = list.getBoundingClientRect()
    if (bounds.bottom > view.bottom) list.scrollTop += Math.max(0, bounds.top - view.top - 4)
  }, [expanded])
  useEffect(() => {
    if (!expanded) return
    const closeOutside = (event: PointerEvent) => {
      if (!row.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', closeOutside)
    return () => document.removeEventListener('pointerdown', closeOutside)
  }, [expanded])

  const toggle = async (assetId: string) => {
    if (saving || !onSet) return
    const next = selectedIds.includes(assetId)
      ? selectedIds.filter(x => x !== assetId)
      : [...selectedIds, assetId]
    setSaving(true)
    setFailed(false)
    try {
      setFailed(!await onSet(fragmentId, next))
    } finally {
      setSaving(false)
    }
  }
  return (
    <div className="sh-shotchar-row" ref={row} onKeyDown={event => {
      if (expanded && event.key === 'Escape') {
        event.stopPropagation()
        setOpen(false)
        trigger.current?.focus({ preventScroll: true })
      }
    }}>
      <div className="sh-shotchar-head">
        <span>角色参考</span>
        {saving ? <span role="status">保存中…</span> : failed ? <span role="alert">未保存，请重试</span>
          : chosen.length ? <span>已选 {chosen.length} 人</span> : available.length > 0 ? <span>自动匹配</span> : null}
        {onSet && available.length > 0 && (
          <button type="button" className="sh-ed-mini" ref={trigger} aria-expanded={expanded} onClick={() => setOpen(v => !v)}>
            {expanded ? '收起' : '+ 选角色'}
          </button>
        )}
      </div>
      {chips.length > 0 && (
        <div className="sh-shotchar-chips">
          {chips.map(assetId => {
            const asset = byId.get(assetId)
            const label = !asset ? '已删除的角色' : asset.image_url ? asset.name : `${asset.name} · 暂无定妆图`
            return (
              <span key={assetId} className={`sh-shotchar-chip${asset?.image_url ? '' : ' is-missing'}`} title={label}
                data-preview-url={asset?.image_url} data-preview-title={asset?.name}>
                {asset?.image_url && <img src={thumbUrl(asset.image_url, 80)} alt="" loading="lazy" decoding="async" />}
                <span>{label}</span>
                {onSet && <button type="button" aria-label={asset ? `取消「${asset.name}」的角色参考` : '移除这个失效的角色参考'}
                  disabled={saving} onClick={() => void toggle(assetId)}>×</button>}
              </span>
            )
          })}
        </div>
      )}
      {!available.length && (
        <span className="sh-shot-empty">{characters.length ? '先到「素材设定」生成角色定妆图' : '项目还没有角色素材，先去「素材设定」生成定妆图'}</span>
      )}
      {expanded && available.length > 0 && (
        <div className="sh-shotchar-pick" role="group" aria-label="本镜角色参考">
          <span>可多选，取消全部后自动匹配</span>
          <div className="sh-ref-pick-grid">
            {available.map(a => (
              <button key={a.id} type="button" aria-label={a.name} aria-pressed={selectedIds.includes(a.id)}
                aria-disabled={saving} title={a.name} data-preview-url={a.image_url} data-preview-title={a.name}
                onClick={() => void toggle(a.id)}>
                <img src={thumbUrl(a.image_url!, 160)} alt="" loading="lazy" decoding="async" />
                <span>{a.name}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
type Shot = Record<string, unknown>

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : ''
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

// 早期保存的动作和环境音也可能是整段文字，编辑时不能把已有内容显示成空值。
function descriptions(value: unknown) {
  return (typeof value === 'string' ? [value] : list(value)).map(str).filter(Boolean)
}

function secRange(shot: Shot): string {
  const a = Number(shot.start_sec)
  const b = Number(shot.end_sec)
  if (Number.isFinite(a) && Number.isFinite(b) && b > a) return `${a.toFixed(1).replace(/\.0$/, '')}–${b.toFixed(1).replace(/\.0$/, '')} 秒`
  return ''
}

/** 有没有能显示的中文分镜内容（调用方据此决定默认视图） */
export function hasShotView(clip: Clip | null | undefined, fragments: Fragment[]): boolean {
  if (!clip) return false
  if (list(clip.shots).some((shot) => str((shot as Shot).visual_content) || list((shot as Shot).speech).length)) return true
  return fragments.some((fragment) => str(fragment.body))
}

export default function ClipShotsView({
  clip,
  fragments,
  assets,
  episodeIndex,
  replay,
  onReplay,
  onEdit,
  onSetShotCharacters,
}: {
  clip: Clip
  fragments: Fragment[]
  assets: ProjectAsset[]
  episodeIndex?: number
  replay?: ShotReplay | null
  onReplay?: (shot: ShotReplay | null, trigger: HTMLButtonElement) => void
  onEdit?: ShotEditHandler
  onSetShotCharacters?: ShotCharacterHandler
}) {
  const characters = assets.filter(a => a.kind === 'character').map(a => {
    const { look } = clipLookOf(a, clip, episodeIndex)
    return look && a.image_url ? { ...a, image_url: look.url } : a
  })
  const castRow = (fragment?: Fragment) => fragment && (onSetShotCharacters || fragment.character_asset_ids?.length) ? (
    <ShotCharacterRow key={onSetShotCharacters ? 'edit' : 'view'} fragmentId={fragment.id}
      selectedIds={fragment.character_asset_ids || []} characters={characters} onSet={onSetShotCharacters} />
  ) : null
  const shots = list(clip.shots) as Shot[]
  const usable = shots
    .map((shot, index) => ({ shot, index }))
    .filter(({ shot }) => str(shot.visual_content) || list(shot.speech).length)
  const windows = onReplay ? shotWindows(usable.length ? shots : [], fragments) : []
  function replayButton(index: number, label: string) {
    const range = windows[index]
    if (!range || !onReplay) return null
    const active = replay?.index === index
    return (
      <button type="button" className="sh-shot-replay" aria-pressed={active} aria-label={`循环复看${label}`}
        title={`按分镜时间复看 ${range.start.toFixed(1)}–${range.end.toFixed(1)} 秒，实际切点可能有偏差`}
        onKeyDown={e => {
          if (active && e.key === 'Escape') {
            e.stopPropagation()
            onReplay(null, e.currentTarget)
          }
        }}
        onClick={e => onReplay(active ? null : { ...range, label, index }, e.currentTarget)}>
        <Repeat2 size={13} />{active ? '复看中' : '复看'}
      </button>
    )
  }
  if (!usable.length) {
    return (
      <div className="sh-shots">
        <div className="sh-shots-note">这一段还没有结构化的镜头描述，下面是分镜原文；点「生成提示词」或「AI 调整」后会按镜头整理。</div>
        {fragments.map((fragment, i) => (
          <div key={fragment.id} className="sh-shot">
            <div className="sh-shot-head">
              <b>{fragment.shot_no || `分镜 ${i + 1}`}</b>
              {fragment.duration_sec ? <span>{Number(fragment.duration_sec).toFixed(1).replace(/\.0$/, '')} 秒</span> : null}
              {replayButton(i, fragment.shot_no || `分镜 ${i + 1}`)}
            </div>
            <AssetText className="sh-shot-text" text={str(fragment.body) || '（这一镜还没有原文）'} assets={assets} />
            {castRow(fragment)}
          </div>
        ))}
      </div>
    )
  }
  return (
    <div className="sh-shots">
      {usable.map(({ shot, index: shotIndex }, i) => {
        const save = (field: ShotEditField) => onEdit ? (value: string) => onEdit(shotIndex, field, value) : undefined
        const meta = [secRange(shot), str(shot.shot_size), str(shot.camera_movement)].filter(Boolean)
        const scene = [str(shot.scene_name), str(shot.scene_time)].filter(Boolean).join(' · ')
        const flow = descriptions(shot.performance_flow)
        const states = list(shot.character_states)
          .map((row) => row as Shot)
          .filter((row) => str(row.character_name) && str(row.state))
        const speech = list(shot.speech).map((row) => row as Shot).filter((row) => str(row.text))
        const sounds = descriptions(shot.sound_environment)
        /* clip.shots 与成员分镜按同一份排序构建（见后端 _official_member_shots），
           下标直接对应；老数据数量对不上时拿不到就不渲染这一行，不瞎猜。 */
        const fragment = fragments[shotIndex] as Fragment | undefined
        return (
          <div key={`${clip.id}:${fragment?.id ?? shotIndex}`} className="sh-shot">
            <div className="sh-shot-head">
              <b>镜头 {str(shot.shot_number) || i + 1}</b>
              {meta.map((item) => <span key={item}>{item}</span>)}
              {replayButton(shotIndex, `镜头 ${str(shot.shot_number) || i + 1}`)}
            </div>
            {scene ? <div className="sh-shot-row"><em>场景</em><AssetText className="sh-shot-text" text={scene} assets={assets} /></div> : null}
            {str(shot.visual_content) || onEdit ? (
              <EditableRow label="画面" text={str(shot.visual_content)} assets={assets} onSave={save('visual_content')} />
            ) : null}
            {flow.length || onEdit ? (
              <EditableRow label="动作" text={flow.join(' → ')} assets={assets} onSave={save('performance_flow')}
                hint="按顺序写，每一步之间用「→」或换行分开" />
            ) : null}
            {states.length ? (
              <div className="sh-shot-row">
                <em>人物</em>
                <div className="sh-shot-text">
                  {states.map((row, k) => (
                    <div key={k}><AssetText text={`${str(row.character_name)}：${str(row.state)}`} assets={assets} /></div>
                  ))}
                </div>
              </div>
            ) : null}
            {speech.length ? (
              <div className="sh-shot-row">
                <em>台词</em>
                <div className="sh-shot-text">
                  {speech.map((row, k) => (
                    <div key={k} className="sh-shot-line">
                      <b>{str(row.speaker) || '旁白'}</b>
                      {str(row.speech_type) === 'voice_over' ? <span className="sh-shot-vo">画外音</span> : null}
                      {str(row.delivery) ? <span className="sh-shot-delivery">（{str(row.delivery)}）</span> : null}
                      ：{str(row.text)}
                    </div>
                  ))}
                </div>
              </div>
            ) : null}
            {sounds.length || onEdit ? (
              <EditableRow label="声音" text={sounds.join('、')} assets={assets} onSave={save('sound_environment')}
                hint="只写环境音和动作音效，用「、」分开；不要写台词和背景音乐" />
            ) : null}
            {castRow(fragment)}
          </div>
        )
      })}
    </div>
  )
}

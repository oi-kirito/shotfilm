/**
 * 片段编辑区的「中文分镜描述」视图：把 clip.shots[] 里每个镜头的画面、动作、人物状态、台词、
 * 环境音按人能读的样子排出来，代替默认直接摊开几千字的原始提示词（含英文 H3 结构）。
 *
 * 出片用的仍然是 clip.prompt（完整提示词）。传了 onEdit 时画面 / 动作 / 声音可以逐项改：后端改 shots 后按同一套
 * 渲染重写 clip.prompt（POST /clips/:id/shots/edit）。台词只读：必须与剧本原文逐字一致。
 * 没有 shots（SHUO 导入、手写的片段）时退回显示成员分镜的原文；两样都没有时由调用方显示原文。
 */
import { useRef, useState } from 'react'
import type { Clip, Fragment, ProjectAsset } from '../lib/types'
import AssetText from './AssetText'

export type ShotEditField = 'visual_content' | 'performance_flow' | 'sound_environment'
export type ShotEditHandler = (shotIndex: number, field: ShotEditField, value: string) => Promise<boolean>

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
            autoFocus
            disabled={saving}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') { event.stopPropagation(); cancel() }
              else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); void commit() }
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

type Shot = Record<string, unknown>

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : ''
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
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
  onEdit,
}: {
  clip: Clip
  fragments: Fragment[]
  assets: ProjectAsset[]
  onEdit?: ShotEditHandler
}) {
  const shots = list(clip.shots) as Shot[]
  const usable = shots
    .map((shot, index) => ({ shot, index }))
    .filter(({ shot }) => str(shot.visual_content) || list(shot.speech).length)
  if (!usable.length) {
    return (
      <div className="sh-shots">
        <div className="sh-shots-note">这一段还没有结构化的镜头描述，下面是分镜原文；点「生成提示词」或「AI 调整」后会按镜头整理。</div>
        {fragments.map((fragment, i) => (
          <div key={fragment.id} className="sh-shot">
            <div className="sh-shot-head">
              <b>{fragment.shot_no || `分镜 ${i + 1}`}</b>
              {fragment.duration_sec ? <span>{Number(fragment.duration_sec).toFixed(1).replace(/\.0$/, '')} 秒</span> : null}
            </div>
            <AssetText className="sh-shot-text" text={str(fragment.body) || '（这一镜还没有原文）'} assets={assets} />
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
        const flow = list(shot.performance_flow).map(str).filter(Boolean)
        const states = list(shot.character_states)
          .map((row) => row as Shot)
          .filter((row) => str(row.character_name) && str(row.state))
        const speech = list(shot.speech).map((row) => row as Shot).filter((row) => str(row.text))
        const sounds = list(shot.sound_environment).map(str).filter(Boolean)
        return (
          <div key={i} className="sh-shot">
            <div className="sh-shot-head">
              <b>镜头 {str(shot.shot_number) || i + 1}</b>
              {meta.map((item) => <span key={item}>{item}</span>)}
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
          </div>
        )
      })}
    </div>
  )
}

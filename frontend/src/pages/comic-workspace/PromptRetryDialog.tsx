import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import Modal from '../../components/Modal'
import { get, post } from '../../lib/api'
import { friendlyError } from '../../lib/friendlyError'
import type { Task } from '../../lib/types'
import './PromptRetryDialog.css'

type Item = { id: string, index: number, title?: string, version: number, edited: boolean, reason: string, can_use_current?: boolean }
type Plan = { episode_index: number, completed: number, removed: number, items: Item[] }

export function isPromptRetry(task: Task) {
  return task.domain === 'comic' && task.task_type === 'generate_clip_prompt' && !task.payload?.h3_preview_workflow
}

type Props = {
  task: Task
  textModel: string
  beforeSubmit: (ids: string[]) => Promise<string>
  onSubmitted: (task: Task, count: number, duplicate: boolean) => void
  onClose: () => void
}

export default function PromptRetryDialog({ task, textModel, beforeSubmit, onSubmitted, onClose }: Props) {
  const path = '/tasks/' + task.id + '/prompt-retry'
  const payload = task.payload || {}
  const models = payload.models as Record<string, unknown> | undefined
  const original = String(payload.model_str || models?.text_generation || '')
  const [changeModel, setChangeModel] = useState(false)
  const [rewrite, setRewrite] = useState(false)
  const [instruction, setInstruction] = useState(String(payload.instruction || ''))
  const [plan, setPlan] = useState<Plan | null>(null)
  const [selected, setSelected] = useState<Set<string> | null>(null)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [busy, setBusy] = useState(false)
  const sending = useRef(false)

  useEffect(() => {
    let active = true
    queueMicrotask(async () => {
      if (!active) return
      try {
        const next = await get<Plan>(path)
        if (!active) return
        if (!Array.isArray(next.items) || next.items.some(item => !item.id || !Number.isInteger(item.version) || item.version < 1)) {
          setError('未能核实片段版本，请重新读取。')
          return
        }
        setPlan(next)
        // 刷新后不扩大已选范围。手改过的稿件须主动勾选。
        setSelected(prev => new Set(next.items.filter(row => !row.edited && (!prev || prev.has(row.id))).map(row => row.id)))
      } catch (e) {
        if (active) setError(friendlyError(e).text)
      }
    })
    return () => { active = false }
  }, [path, attempt])

  const items = plan?.items || []
  const picks = items.filter(row => selected?.has(row.id))
  const all = !!items.length && picks.length === items.length
  const adjusting = payload.use_current_prompt === true && items.length === 1
  const stale = adjusting && items[0].can_use_current === false
  const valid = !!picks.length && !busy && !error && instruction.length <= 1000 && (!stale || rewrite)
  function toggle(row: Item) {
    const ids = new Set(selected)
    if (ids.has(row.id)) ids.delete(row.id)
    else ids.add(row.id)
    setSelected(ids)
  }
  async function submit() {
    if (sending.current || !valid) return
    sending.current = true
    setBusy(true)
    try {
      const blocked = await beforeSubmit(picks.map(row => row.id))
      if (blocked) { setError(blocked); return }
      const result = await post<{ task: Task, duplicate?: boolean }>(path, {
        prompt_versions: Object.fromEntries(picks.map(row => [row.id, row.version])),
        instruction: instruction.trim(),
        ...(adjusting && rewrite ? { use_current_prompt: false } : {}),
        ...(changeModel && textModel ? { model_str: textModel } : {}),
      })
      onSubmitted(result.task, picks.length, !!result.duplicate)
    } catch (e) {
      setError(friendlyError(e).text)
    } finally {
      sending.current = false
      setBusy(false)
    }
  }

  return createPortal(
    <Modal open title="重试提示词" width={640} onClose={() => { if (!sending.current) onClose() }}
      sub={plan ? ['第 ' + plan.episode_index + ' 集', '待处理 ' + items.length + ' 段',
        plan.completed && '跳过已完成 ' + plan.completed + ' 段',
        plan.removed && '已移除 ' + plan.removed + ' 段'].filter(Boolean).join(' · ') : undefined}
      footer={!!items.length && <div className="sh-retry-actions">
        <span>{busy ? '正在核对并提交…' : '将调用文本模型，消耗额度'}</span>
        <button type="button" className="sf-btn" disabled={busy} onClick={onClose}>取消</button>
        <button type="button" className="sf-btn primary" disabled={!valid} onClick={() => void submit()}>
          {busy ? '提交中…' : '重试 ' + picks.length + ' 段'}
        </button>
      </div>}>
      <div className="sh-prompt-retry">
        {error && <div className="sh-retry-error" role="alert">
          <span>{error}</span>
          <button className="sf-btn sm" type="button" onClick={() => {
            setError(''); setPlan(null); setAttempt(n => n + 1)
          }}>重新核对</button>
        </div>}
        {!plan && !error && <p role="status">正在核对未完成的片段…</p>}
        {plan && !items.length && <p role="status">没有需要重试的片段，已完成的提示词会保留。</p>}
        {!!items.length && <>
          <div className="sh-retry-toolbar">
            <b>选择片段</b>
            <span>{items.some(row => row.edited) ? '手改稿默认保留' : '仅重写勾选的片段'}</span>
            {items.length > 1 && <button className="sf-btn sm" type="button" disabled={busy}
              onClick={() => setSelected(new Set(all ? [] : items.map(row => row.id)))}>{all ? '取消全选' : '全选'}</button>}
          </div>
          <div className="sh-retry-clips" role="group" aria-label="待处理的片段">
            {items.map(row => <label key={row.id} className={selected?.has(row.id) ? 'picked' : ''}>
              <input type="checkbox" disabled={busy} checked={!!selected?.has(row.id)} onChange={() => toggle(row)} />
              <span>
                <strong>片段 {String(row.index).padStart(2, '0')}{row.title && ' · ' + row.title}</strong>
                <small>{row.reason || '上次未完成'}</small>
              </span>
              {row.edited && <em>手改稿</em>}
            </label>)}
          </div>
          <div className="sh-retry-settings">
            {adjusting && <label className="sh-retry-model">
              <input type="checkbox" disabled={busy} checked={rewrite} onChange={e => setRewrite(e.target.checked)} />
              {stale ? '现稿已过期或为空，请确认改为按分镜重写' :
                '改为按分镜重写（默认基于第 ' + items[0].version + ' 版现稿）'}
            </label>}
            <label>补充调整要求
              <textarea rows={instruction ? 3 : 2} value={instruction} aria-label="补充调整要求" disabled={busy}
                aria-invalid={instruction.length > 1000} placeholder="可选，写下这次要改进的地方"
                onChange={e => setInstruction(e.target.value)} />
            </label>
            <div className="sh-retry-info">
              <span title={changeModel ? textModel : original}>模型 · {(changeModel ? textModel : original) || '项目默认'}{payload.ratio ? ' · ' + String(payload.ratio) : ''}</span>
              <span role={instruction.length > 1000 ? 'alert' : undefined}>{instruction.length} / 1000</span>
            </div>
            {textModel && textModel !== original && <label className="sh-retry-model">
              <input type="checkbox" disabled={busy} checked={changeModel} onChange={e => setChangeModel(e.target.checked)} />
              改用当前文本模型 · {textModel}
            </label>}
          </div>
        </>}
      </div>
    </Modal>,
    document.body,
  )
}

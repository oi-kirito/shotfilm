import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { ChevronDown, X } from 'lucide-react'
import { useModalFocus } from '../../components/Modal'
import ModelPicker from '../../components/ModelPicker'
import { ADJUSTMENT_LIMIT, removeReview, type Adjustment } from './reviewAdjustment'
import './PromptAdjustDialog.css'
export function readAdjustment(key: string): Adjustment {
  try {
    const data = key && JSON.parse(sessionStorage.getItem(key) || 'null')
    if (data && typeof data.text === 'string') {
      return {
        text: data.text,
        review: typeof data.review === 'string' ? data.review : undefined,
        selection: typeof data.selection?.take === 'string' && Array.isArray(data.selection.ids)
          && data.selection.ids.every((id: unknown) => typeof id === 'string') ? data.selection : undefined,
        rewrite: data.rewrite === true,
        translate: data.translate === '中文' || data.translate === '英文' ? data.translate : undefined,
      }
    }
  } catch { /* 标签页存储禁用时仍可在页面内编辑 */ }
  return { text: '' }
}

export function storeAdjustment(key: string, draft: Adjustment) {
  if (!key) return
  try {
    if (draft.text || draft.translate || draft.rewrite) sessionStorage.setItem(key, JSON.stringify(draft))
    else sessionStorage.removeItem(key)
  } catch { /* 存储空间不足时，仍保留页面内的草稿 */ }
}

type Props = {
  number: string
  takeKey: string
  source: string
  stale: boolean
  model: string
  onModel: (model: string) => void
  target: '中文' | '英文'
  draft: Adjustment
  onChange: (draft: Adjustment) => void
  onClose: () => void
  onSubmit: () => void
  busy: boolean
  blocked: string
  error: string
}

export default function PromptAdjustDialog({
  number, takeKey, source, stale, model, onModel, target, draft, onChange, onClose, onSubmit, busy, blocked, error,
}: Props) {
  const panel = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const canUse = !!source.trim() && !stale
  const current = canUse && !draft.rewrite
  const overflow = draft.text.length - ADJUSTMENT_LIMIT
  const [acceptedTake, setAcceptedTake] = useState<string | null>(null)
  const oldTake = !!draft.selection && draft.selection.take !== takeKey
  const withoutReview = removeReview(draft)
  const disabled = busy || !!blocked || overflow > 0 || (oldTake && acceptedTake !== takeKey)
  const close = () => { if (!busy) onClose() }
  useModalFocus(true, panel, close)
  useLayoutEffect(() => {
    const view = window.visualViewport
    const place = () => {
      const style = panel.current?.style
      if (!style) return
      const w = view?.width ?? window.innerWidth
      const h = view?.height ?? window.innerHeight
      style.setProperty('--adj-x', (view?.offsetLeft ?? 0) + w / 2 + 'px')
      style.setProperty('--adj-y', (view?.offsetTop ?? 0) + h / 2 + 'px')
      style.setProperty('--adj-w', w + 'px')
      style.setProperty('--adj-h', h + 'px')
      panel.current?.classList.toggle('short', h < 435)
    }
    place()
    input.current?.focus({ preventScroll: true })
    view?.addEventListener('resize', place)
    view?.addEventListener('scroll', place)
    window.addEventListener('resize', place)
    return () => {
      view?.removeEventListener('resize', place)
      view?.removeEventListener('scroll', place)
      window.removeEventListener('resize', place)
    }
  }, [])
  const shortcuts = (e: KeyboardEvent) => {
    if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey) || e.nativeEvent.isComposing || e.keyCode === 229) return
    e.preventDefault()
    if (!disabled) onSubmit()
  }
  return createPortal(
    <div className="sh-aiadj-shade" onMouseDown={e => { if (e.target === e.currentTarget) close() }}>
      <div className="sh-aiadj-pop" role="dialog" tabIndex={-1} aria-modal="true" aria-label="AI 调整这一段的提示词"
        ref={panel} onClick={e => e.stopPropagation()}>
        <div className="sh-aiadj-head">
          <strong>AI 调整</strong><span>片段 {number}</span>
          <button className="sh-aiadj-close" aria-label="关闭调整" disabled={busy} onClick={close}><X size={17} /></button>
        </div>
        <div className="sh-aiadj-main">
          {canUse ? <div className="sh-aiadj-source">
            <div className="sh-aiadj-modes" role="group" aria-label="调整方式">
              <button aria-pressed={current} disabled={busy} onClick={() => onChange({ ...draft, rewrite: false })}>基于现稿</button>
              <button aria-pressed={!current} disabled={busy} onClick={() => onChange({ ...draft, rewrite: true })}>按分镜重写</button>
            </div>
            {current ? <details>
              <summary aria-label="查看现稿" title="查看现稿"><span>{source}</span><ChevronDown size={15} /></summary>
              <p tabIndex={0}>{source}</p>
            </details> : <span>从分镜重新写，不附带现稿。</span>}
          </div> : <div className="sh-aiadj-empty">{stale ? '现稿已过期' : '暂无提示词'}，将根据分镜重新写。</div>}
          <div className="sh-aiadj-options">
            <ModelPicker scene="text_generation" value={model} onChange={onModel} autoDefault={false} dark disabled={busy} menuWidth={260} />
            <button className="sh-aiadj-lang" aria-pressed={!!draft.translate} disabled={busy}
              onClick={() => onChange({ ...draft, translate: draft.translate ? undefined : target })}>
              {draft.translate ? '转' + draft.translate + ' · 已开启' : '转' + target}
            </button>
          </div>
          {draft.selection && <div className={'sh-aiadj-review' + (oldTake ? ' old' : '')}>
            <span>{oldTake ? '成片已更换，请核对旧版标记' : '已带入 ' + draft.selection.ids.length + ' 条审片标记'}
              {withoutReview === draft ? '，清单已手改' : ''}
            </span>
            {oldTake && <label>
              <input type="checkbox" checked={acceptedTake === takeKey} disabled={busy}
                onChange={e => setAcceptedTake(e.target.checked ? takeKey : null)} />
              沿用旧版标记
            </label>}
            {withoutReview !== draft && <button type="button" disabled={busy}
              title="从调整要求中移除清单，保留审片标记和手写要求" onClick={() => onChange(withoutReview)}>移除清单</button>}
          </div>}
          <label className="sh-aiadj-label">补充调整要求
            <span role={overflow > 0 ? 'alert' : undefined}>{overflow > 0 ? '请精简 ' + overflow + ' 字' : draft.text.length + ' / ' + ADJUSTMENT_LIMIT}</span>
            <textarea ref={input} rows={4} value={draft.text} disabled={busy} aria-label="补充调整要求"
              aria-invalid={overflow > 0} placeholder={current ? '例如，只调整最后一镜的构图，保留前面的对白和运镜' : '可选，写下画面、动作或镜头要求'}
              onChange={e => onChange({ ...draft, text: e.target.value, review: e.target.value ? draft.review : undefined,
                selection: e.target.value ? draft.selection : undefined })}
              onKeyDown={shortcuts} />
          </label>
          {(error || blocked) && <div className="sh-aiadj-error" role="alert">{error || blocked}</div>}
        </div>
        <div className="sh-aiadj-foot">
          <span>生成和自动返修可能消耗额度。旧稿可从历史版本恢复。</span>
          <kbd>Ctrl / ⌘ + Enter</kbd>
          <button className="sf-btn primary" disabled={disabled} onClick={onSubmit}>{busy ? '提交中…' : '生成'}</button>
        </div>
      </div>
    </div>,
    document.body,
  )
}

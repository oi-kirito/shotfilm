import { useId, useState } from 'react'
import Modal from '../../components/Modal'
import { api } from '../../lib/api'
import { friendlyError } from '../../lib/friendlyError'
import { useToast } from '../../lib/store'

const NOTE_MAX = 200

export default function QaFeedbackDialog({ projectId, kind, stage, onClose }: {
  projectId: string
  kind: 'good' | 'issue'
  stage: 'clip' | 'shots'
  onClose: () => void
}) {
  const inputId = useId()
  const toast = useToast()
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const length = Array.from(note.trim()).length
  const canSubmit = length > 0 && length <= NOTE_MAX && !busy
  const issue = kind === 'issue'

  async function submit() {
    if (!canSubmit) return
    setBusy(true)
    setError('')
    try {
      await api(`/projects/${projectId}/qa-candidates`, {
        method: 'POST', body: { note: note.trim(), stage, kind }, timeoutMs: 12000,
      })
      toast.ok(issue ? '问题已记录，等待管理员审核' : '做法已记录，等待管理员审核')
      onClose()
    } catch (e) {
      setError(friendlyError(e).text)
      setBusy(false)
    }
  }

  return (
    <Modal
      open
      title={issue ? '记录问题' : '存为满意做法'}
      sub={`管理员采纳后，同题材的新项目会在${stage === 'shots' ? '拆分镜头' : '生成片段提示词'}时使用这条反馈。`}
      onClose={() => { if (!busy) onClose() }}
      footer={<>
        <button type="button" className="sf-btn" disabled={busy} onClick={onClose}>取消</button>
        <button type="button" className="sf-btn primary" disabled={!canSubmit} onClick={() => void submit()}>
          {busy ? '提交中…' : '提交'}
        </button>
      </>}
    >
      <label className="sf-label" htmlFor={inputId}>{issue ? '问题在哪里' : '好在哪里'}</label>
      <textarea
        id={inputId}
        className="sf-textarea"
        rows={4}
        value={note}
        readOnly={busy}
        aria-invalid={length > NOTE_MAX}
        aria-describedby={inputId + '-count'}
        onChange={(e) => { setNote(e.target.value); setError('') }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
            e.preventDefault()
            void submit()
          }
        }}
        placeholder={issue ? '例如，内心独白时，画面里的角色也在跟着说话。' : '例如，只给当前说话人特写，听的人用眼神回应。'}
        autoFocus
      />
      <div className="sf-row sf-hint">
        <span className="sf-grow">Ctrl / ⌘ + Enter 提交</span>
        <span id={inputId + '-count'} style={{ color: length > NOTE_MAX ? 'var(--err)' : undefined }}>
          {length > NOTE_MAX ? `超出 ${length - NOTE_MAX} 字` : `${length} / ${NOTE_MAX}`}
        </span>
      </div>
      {error && <p role="alert" style={{ color: 'var(--err)' }}>{error}</p>}
    </Modal>
  )
}

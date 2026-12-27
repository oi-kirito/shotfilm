import { useEffect, useState } from 'react'
import Modal from '../../components/Modal'
import { api, downloadFile } from '../../lib/api'
import { friendlyError } from '../../lib/friendlyError'
import { useToast } from '../../lib/store'

type DraftJob = {
  id: string
  title: string
  message: string
  percent: number
  done: boolean
  error?: string | null
  filename?: string
  missing?: { index: number; reason: string }[]
  stale?: number[]
  clip_count?: number
  duration_sec?: number
}

export default function JianyingExportDialog({ projectId, episodeId, onClose }: {
  projectId: string
  episodeId: string
  onClose: () => void
}) {
  const toast = useToast()
  const [job, setJob] = useState<DraftJob | null>(null)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [cancelled, setCancelled] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    const options = { signal: controller.signal, timeoutMs: 12000, retries: 1 }
    const deadline = Date.now() + 120000
    let timer: number
    setError('')
    setJob(null)
    setCancelled(false)

    async function poll(jobId?: string) {
      try {
        if (Date.now() >= deadline) {
          setError('等待草稿超时，请检查后端连接后重试')
          return
        }
        // 创建接口返回 { job }，进度接口直接返回任务。
        const current = jobId
          ? await api<DraftJob>(`/jianying-export/jobs/${jobId}`, options)
          : (await api<{ job: DraftJob }>(`/projects/${projectId}/episodes/${episodeId}/jianying-export`,
            { ...options, method: 'POST', body: {} })).job
        if (controller.signal.aborted) return
        if (!current?.id) throw new Error('没有收到导出任务编号，请检查后端版本')
        setJob(current)
        if (current.error) setError(current.error)
        else if (!current.done) timer = window.setTimeout(() => void poll(current.id), jobId ? 1000 : 250)
      } catch (e) {
        if (!controller.signal.aborted) setError(friendlyError(e).text)
      }
    }
    timer = window.setTimeout(() => void poll(), 0)
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [projectId, episodeId, attempt])

  async function save() {
    if (!job?.done || saving) return
    setSaving(true)
    setCancelled(false)
    try {
      const saved = await downloadFile(`/jianying-export/jobs/${job.id}/file`, job.filename || '剪映草稿.zip')
      if (!saved) return setCancelled(true)
      toast.ok('剪映草稿已导出')
      onClose()
    } catch (e) {
      setError(friendlyError(e).text)
    } finally {
      setSaving(false)
    }
  }

  const missing = job?.missing || []
  const waiting = !error && !job?.done
  return (
    <Modal open title="导出剪映草稿" sub={job?.title} onClose={() => { if (!saving) onClose() }}
      footer={<>
        <button type="button" className="sf-btn" disabled={saving} onClick={onClose}>
          {waiting ? '停止等待' : '关闭'}
        </button>
        {error ? (
          <button type="button" className="sf-btn primary" onClick={() => setAttempt(n => n + 1)}>重新导出</button>
        ) : job?.done && (
          <button type="button" className="sf-btn primary" disabled={saving} onClick={() => void save()}>
            {saving ? '保存中…' : '保存草稿'}
          </button>
        )}
      </>}>
      <div className="sh-jianying">
        {error ? <strong role="alert">{error}</strong> : waiting ? (
          <>
            <div role="status">{job?.message || '正在准备草稿…'}</div>
            <progress aria-label="草稿生成进度" value={job?.percent ?? 0} max={100} />
          </>
        ) : <strong role="status">
          {cancelled ? '已取消保存，可以重新选择位置' : '草稿已生成'}
          {job?.clip_count && job.duration_sec ? ` · ${job.clip_count} 个片段 · ${Number(job.duration_sec.toFixed(2))} 秒` : null}
        </strong>}
        {!!missing.length && <div className="sh-jianying-skipped">
          <strong>已跳过 {missing.length} 个片段</strong>
          <ul>{missing.map(item => (
            <li key={item.index}>片段 {String(item.index).padStart(2, '0')} · {item.reason}</li>
          ))}</ul>
        </div>}
        {!!job?.stale?.length && <div className="sh-jianying-skipped">
          片段 {job.stale.map(n => String(n).padStart(2, '0')).join('、')} 使用旧版成片，尚未按最新修改重新生成。
        </div>}
        <span className="sf-muted">压缩包仅包含视频轨草稿和使用说明，不含视频文件。请在能访问原视频路径的电脑上打开，保留原文件位置。</span>
      </div>
    </Modal>
  )
}

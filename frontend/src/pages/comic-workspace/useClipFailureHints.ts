import { useEffect, useMemo, useState } from 'react'
import { api } from '../../lib/api'
import { friendlyError } from '../../lib/friendlyError'
import { taskFailureOf } from '../../lib/taskFailure'
import type { Clip, Task } from '../../lib/types'

export type ClipFailureHint = { reason: string; nextStep: string; pending?: boolean }

function idsOf(value: unknown): string[] {
  if (typeof value === 'string' && value) return [value]
  return Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string' && !!x) : []
}

function cause(text: unknown, nextStep = ''): ClipFailureHint | undefined {
  const raw = typeof text === 'string' ? text.trim() : ''
  if (!raw && !nextStep) return
  return { reason: raw ? friendlyError(raw).text : '出片失败', nextStep }
}

/** 批任务的 payload 指向最初选择的片段。连续生成失败的可能是另一段，以实发结果为准。 */
export function clipFailureHints(clips: Clip[], episode: string, live: Task[], recent: Task[]) {
  const hints = new Map<string, ClipFailureHint>()
  if (!clips.length) return hints
  const byFragment = new Map<string, string>()
  const ids = new Set(clips.map(c => c.id))
  for (const clip of clips) {
    for (const id of clip.source_segment_ids) byFragment.set(id, clip.id)
  }
  const latest = new Set<string>()
  function read(task: Task, active: boolean) {
    if (!['render_fragment', 'render_episode', 'auto_episode'].includes(task.task_type)) return
    const payload = task.payload || {}
    const result = task.result || {}
    const taskEpisode = payload.episode_id || result.episode_id
    if ((taskEpisode && taskEpisode !== episode) || payload.mode === 'image') return
    const failure = taskFailureOf(task)
    const next = result.video_submission_pending
      ? '请先到模型渠道核对是否已创建任务，避免重复提交。' : failure?.nextStep || ''
    // 当前稿的原因可以比任务摘要更具体，但不能因此丢失最近一次提交尚未确认的提醒。
    function record(id: unknown, hint: ClipFailureHint | undefined, single: boolean) {
      if (typeof id !== 'string' || !ids.has(id) || latest.has(id)) return
      const pending = result.video_submission_pending && (result.clip_id ? result.clip_id === id : single)
      if (!hint && !pending) return
      latest.add(id)
      const prior = hints.get(id)
      if (pending) hints.set(id, { reason: prior?.reason || hint?.reason || '提交结果待确认', nextStep: next, pending: true })
      else if (!prior && hint) hints.set(id, hint)
    }
    const failures = result.video_failures
    if (Array.isArray(failures) && failures.length) {
      // 同一任务可能记录多轮尝试，同一片段只取最后一次。
      for (let i = failures.length - 1; i >= 0; i--) {
        const row = failures[i]
        if (!row || typeof row.clip_id !== 'string') continue
        const single = failures.length === 1
        record(row.clip_id, cause(row.error || (single ? failure?.reason || task.error : ''), single ? next : ''), single)
      }
      return
    }
    if (active) return
    const hint = cause(failure?.reason || task.error, next)
    const clipIds = new Set([...idsOf(payload.clip_id), ...idsOf(payload.clip_ids)])
    const shots = [...idsOf(payload.fragment_id), ...idsOf(payload.fragment_ids)]
    for (const id of shots) clipIds.add(byFragment.get(id) || id)
    // 不把父任务的通用错误套给每个已选片段。
    if (clipIds.size > 1 || result.render_children) return
    record(result.clip_id || [...clipIds][0], hint, true)
  }
  for (const task of live) read(task, true)
  // 后端只会在最近一次失败对应当前提示词版本时给出 render_failure。
  for (const clip of clips) {
    const saved = cause(clip.render_failure?.reason)
    if (saved && !hints.has(clip.id)) hints.set(clip.id, saved)
  }
  for (const task of recent) read(task, false)
  return hints
}

type ReadResult = { key: string; rows: Task[]; error?: boolean }

/** 整集共享一次读取。切集、重试和任务结束后使旧请求失效，避免串用上次失败的原因。 */
export function useClipFailureHints(project: string | undefined, episode: string | null, failed: Clip[], live: Task[]) {
  const [result, setResult] = useState<ReadResult>()
  const [attempt, setAttempt] = useState(0)
  const running = live.filter(t => Array.isArray(t.result?.video_failures) && t.result.video_failures.length)
  const key = project && episode && failed.length ?
    JSON.stringify([project, episode, failed.map(c => [c.id, c.version]), running.map(t => t.id), attempt]) : ''
  useEffect(() => {
    if (!key || !project) {
      setResult(undefined)
      return
    }
    const controller = new AbortController()
    const signal = controller.signal
    queueMicrotask(() => {
      if (signal.aborted) return
      api<{ items?: Task[] }>('/tasks', {
        query: { project_id: project, status: 'failed', limit: 50 }, signal, timeoutMs: 8000, retries: 0,
      }).then(out => {
        if (!signal.aborted) setResult({ key, rows: Array.isArray(out?.items) ? out.items : [] })
      }).catch(() => {
        if (!signal.aborted) setResult({ key, rows: [], error: true })
      })
    })
    return () => controller.abort()
  }, [key, project])
  const current = result?.key === key ? result : undefined
  const hints = useMemo(() => clipFailureHints(failed, episode || '', live, current?.rows || []),
    [failed, episode, live, current])
  return { hints, loading: !!key && !current, error: !!current?.error, retry: () => setAttempt(n => n + 1) }
}

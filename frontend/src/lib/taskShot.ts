import type { Task } from './types'

export type TaskShot = { index: number; title: string }

/** 一个任务同时处理多个片段（clip_ids）或分镜（fragment_ids）时的数量；只有一个或没有时返回 null */
export function taskMultiTarget(task: Task): { count: number; unit: '片段' | '分镜' } | null {
  const payload = task.payload || {}
  const clips = Array.isArray(payload.clip_ids) ? new Set(payload.clip_ids.map(String)).size : 0
  if (clips > 1) return { count: clips, unit: '片段' }
  if (clips === 1) return null
  const frags = Array.isArray(payload.fragment_ids) ? new Set(payload.fragment_ids.map(String)).size : 0
  return frags > 1 ? { count: frags, unit: '分镜' } : null
}

export function taskShot(task: Task, shots: Record<string, TaskShot>): TaskShot | null {
  if (task.domain !== 'comic' ||
    !['render_episode', 'render_fragment', 'generate_clip_prompt'].includes(task.task_type)) return null
  const payload = task.payload || {}
  const result = task.result || {}
  const ids = Array.isArray(payload.clip_ids) && payload.clip_ids.length ? payload.clip_ids
    : Array.isArray(payload.fragment_ids) ? payload.fragment_ids
    : typeof payload.fragment_id === 'string' ? [payload.fragment_id] : []
  const resolved = ids.map((id) => shots[String(id)]).filter(Boolean)
  if (resolved.length === ids.length && resolved.length &&
    resolved.every((shot) => shot.index === resolved[0].index)) return resolved[0]
  /* 一次处理多个片段时，不拿 result.clip_id（只是最后处理的那个）或进度文字里的「片段 2」当镜号，
     否则会显示成「第 2 镜」；交给 taskMultiTarget 写「N 个片段」 */
  if (new Set(ids.map(String)).size > 1) return null
  if (typeof result.clip_id === 'string' && shots[result.clip_id]) return shots[result.clip_id]
  if (result.render_children) return null
  const match = task.stage?.match(/(?:片段|分镜)\s*(\d+)/)
  return match ? { index: Number(match[1]), title: '' } : null
}

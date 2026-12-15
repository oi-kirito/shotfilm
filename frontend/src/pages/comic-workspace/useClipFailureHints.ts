/* 片段卡「出片失败」的原因和下一步（q1125b）：片段本身只记 video_status=failed，
   原因和后端写好的「下一步怎么做」（task.result.failure.next_step）在任务上。
   当前分集有失败的片段时，读一次这个项目最近的失败任务（只读，不花钱），按片段 id / 分镜 id 对上。
   失败片段集合变了才重新读；读不到（后端没重启、出错）就返回空表，卡片照旧只显示「失败」。 */

import { useEffect, useState } from 'react'
import { get } from '../../lib/api'
import { taskFailureOf } from '../../lib/taskFailure'
import type { Task } from '../../lib/types'

export type ClipFailureHint = { reason: string; nextStep: string }

function idsOf(value: unknown): string[] {
  if (typeof value === 'string' && value) return [value]
  return Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string' && !!x) : []
}

/** failedKey：当前分集失败片段 id 拼起来（空串 = 没有失败的，不发请求） */
export function useClipFailureHints(projectId: string | undefined, failedKey: string): Map<string, ClipFailureHint> {
  const [hints, setHints] = useState<Map<string, ClipFailureHint>>(() => new Map())
  useEffect(() => {
    if (!projectId || !failedKey) {
      setHints((cur) => (cur.size ? new Map() : cur))
      return
    }
    let alive = true
    get<{ items?: Task[] }>('/tasks', { project_id: projectId, status: 'failed', limit: 50 })
      .then((out) => {
        if (!alive) return
        const map = new Map<string, ClipFailureHint>()
        /* 列表按创建时间倒序：同一片段只记最近一次失败 */
        for (const task of out.items || []) {
          /* 只看出片类任务：写提示词失败不该挂到「出片失败」的卡上 */
          if (!/render|video|comfy/i.test(task.task_type || '')) continue
          const failure = taskFailureOf(task)
          const reason = failure?.reason || String(task.error || '').trim()
          if (!reason && !failure?.nextStep) continue
          const result = (task.result || {}) as Record<string, unknown>
          const payload = (task.payload || {}) as Record<string, unknown>
          const keys = [
            ...idsOf(result.clip_id), ...idsOf(payload.clip_id), ...idsOf(payload.clip_ids),
            ...idsOf(payload.fragment_id), ...idsOf(payload.fragment_ids),
          ]
          for (const key of keys) {
            if (!map.has(key)) map.set(key, { reason, nextStep: failure?.nextStep || '' })
          }
        }
        setHints(map)
      })
      .catch(() => {
        if (alive) setHints((cur) => (cur.size ? new Map() : cur))
      })
    return () => {
      alive = false
    }
  }, [projectId, failedKey])
  return hints
}

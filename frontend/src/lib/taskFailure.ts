/* 任务失败的「原因 + 下一步」（q1125b）：后端失败时写 task.result.failure = {reason, kind, next_step, retryable}。
   有 failure 就优先用它；老任务 / 后端没重启时没有这个字段，调用方照旧按 task.error 显示。
   另外：出图任务完成后 result.size_note 说明「实际出图尺寸和请求的不一样」。 */

import { useEffect, useState } from 'react'
import { get } from './api'
import type { Task } from './types'

export type TaskFailureInfo = {
  reason: string
  kind: string
  /** 下一步怎么做（后端写好的中文） */
  nextStep: string
  retryable: boolean | null
}

type WithResult = { result?: Record<string, unknown> | null } | null | undefined

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** 读 task.result.failure；没有或格式不对返回 null */
export function taskFailureOf(task: WithResult): TaskFailureInfo | null {
  const raw = task?.result && typeof task.result === 'object' ? task.result.failure : null
  if (!raw || typeof raw !== 'object') return null
  const f = raw as Record<string, unknown>
  const nextStep = str(f.next_step)
  const reason = str(f.reason)
  if (!nextStep && !reason) return null
  return {
    reason,
    kind: str(f.kind),
    nextStep,
    retryable: typeof f.retryable === 'boolean' ? f.retryable : null,
  }
}

/** 只要「下一步」一句话 */
export function taskNextStep(task: WithResult): string {
  return taskFailureOf(task)?.nextStep || ''
}

/** 「下一步：…」；没有时返回 '' */
export function nextStepLine(next: string | null | undefined): string {
  const text = str(next)
  return text ? `下一步：${text}` : ''
}

/** 出图结果里的尺寸说明（请求 768 实际 1024 这类） */
export function taskSizeNote(task: WithResult): string {
  const result = task?.result
  return result && typeof result === 'object' ? str(result.size_note) : ''
}

/* ---- 只有任务编号时（画布节点）：按需读一次任务详情，结果缓存 ---- */

const cache = new Map<string, TaskFailureInfo | null>()
const inflight = new Map<string, Promise<TaskFailureInfo | null>>()

export function fetchTaskFailure(taskId: string): Promise<TaskFailureInfo | null> {
  if (cache.has(taskId)) return Promise.resolve(cache.get(taskId) ?? null)
  const running = inflight.get(taskId)
  if (running) return running
  const job = get<{ task: Task }>(`/tasks/${encodeURIComponent(taskId)}`)
    .then((out) => taskFailureOf(out?.task))
    .catch(() => null)
    .then((info) => {
      cache.set(taskId, info)
      inflight.delete(taskId)
      return info
    })
  inflight.set(taskId, job)
  return job
}

/** 画布节点失败时用：有任务编号就读这个任务的 failure（只读，不花钱） */
export function useTaskFailure(taskId: string | null | undefined): TaskFailureInfo | null {
  const id = str(taskId)
  const [info, setInfo] = useState<TaskFailureInfo | null>(() => (id ? cache.get(id) ?? null : null))
  useEffect(() => {
    if (!id) {
      setInfo(null)
      return
    }
    let alive = true
    void fetchTaskFailure(id).then((value) => {
      if (alive) setInfo(value)
    })
    return () => {
      alive = false
    }
  }, [id])
  return info
}

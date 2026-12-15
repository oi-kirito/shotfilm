import {
  createContext,
  useContext,
  startTransition,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { api, get, post, subscribeBackendDown } from './api'
import type { ListOut, Task } from './types'
import { isTerminal } from './format'

const LIVE_MS = 2500
const IDLE_MS = 6000
/** 页面切到后台（看别的窗口）时放慢到 20 秒一次，切回来立刻补拉 */
const HIDDEN_MS = 20000
/** 轮询失败（后端重启 / 断网）时静默退避：3s → 6s → 12s → 24s → 30s 封顶，不弹 Toast */
const FAIL_BASE_MS = 3000
const FAIL_MAX_MS = 30000

function backoffDelay(failures: number, normal: number) {
  if (failures <= 0) return normal
  return Math.min(FAIL_MAX_MS, Math.max(normal, FAIL_BASE_MS * 2 ** (failures - 1)))
}

function sameStringArray(a: unknown, b: unknown) {
  if (a === b) return true
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
  return a.every((value, i) => value === b[i])
}

function sameModels(a: unknown, b: unknown) {
  if (a === b) return true
  if (
    !a ||
    !b ||
    typeof a !== 'object' ||
    typeof b !== 'object' ||
    Array.isArray(a) ||
    Array.isArray(b)
  ) {
    return false
  }
  const left = a as Record<string, unknown>
  const right = b as Record<string, unknown>
  const keys = Object.keys(left)
  return keys.length === Object.keys(right).length && keys.every((key) => left[key] === right[key])
}

function sameTask(a: Task, b: Task) {
  const ap = a.payload || {}
  const bp = b.payload || {}
  const ar = a.result || {}
  const br = b.result || {}
  return (
    a.id === b.id &&
    a.domain === b.domain &&
    a.task_type === b.task_type &&
    a.status === b.status &&
    a.progress === b.progress &&
    a.stage === b.stage &&
    a.error === b.error &&
    a.started_at === b.started_at &&
    a.created_at === b.created_at &&
    a.finished_at === b.finished_at &&
    sameStringArray(a.asset_ids, b.asset_ids) &&
    ap.project_id === bp.project_id &&
    ap.episode_id === bp.episode_id &&
    ap.conversation_id === bp.conversation_id &&
    ap.fragment_id === bp.fragment_id &&
    sameStringArray(ap.asset_ids, bp.asset_ids) &&
    sameStringArray(ap.clip_ids, bp.clip_ids) &&
    sameStringArray(ap.fragment_ids, bp.fragment_ids) &&
    ap.model_str === bp.model_str &&
    sameModels(ap.models, bp.models) &&
    ar.phase === br.phase &&
    sameModels(ar.progress_phase, br.progress_phase) &&
    ar.progress_eta_sec === br.progress_eta_sec &&
    ar.progress_eta_at === br.progress_eta_at &&
    ar.progress_slow === br.progress_slow &&
    sameStringArray(ar.done_ids, br.done_ids) &&
    sameStringArray(ar.render_scope_ids, br.render_scope_ids) &&
    ar.prompt_active_id === br.prompt_active_id &&
    sameStringArray(ar.prompt_target_ids, br.prompt_target_ids) &&
    sameStringArray(ar.prompt_done_ids, br.prompt_done_ids) &&
    sameStringArray(ar.blocked_clip_ids, br.blocked_clip_ids) &&
    JSON.stringify(ar.video_failures) === JSON.stringify(br.video_failures) &&
    sameModels(ar.render_children, br.render_children) &&
    ar.ready === br.ready &&
    ar.clip_id === br.clip_id &&
    ar.comfy_child_task_id === br.comfy_child_task_id &&
    ar.project_asset_id === br.project_asset_id &&
    ar.item_progress === br.item_progress
  )
}

function mergeTaskObjects(previous: Task[], next: Task[]) {
  if (previous.length !== next.length) return next
  let changed = false
  const merged = next.map((task, index) => {
    if (sameTask(previous[index], task)) return previous[index]
    changed = true
    return task
  })
  return changed ? merged : previous
}

export type TaskFeed = {
  tasks: Task[]
  byId: Record<string, Task>
  active: Task[]
  loading: boolean
  reload: (accepted?: Task) => Promise<void>
  cancel: (taskId: string) => Promise<Task>
}

export const TaskFeedContext = createContext<TaskFeed | null>(null)

export function useTaskFeed(): TaskFeed {
  const feed = useContext(TaskFeedContext)
  if (!feed) throw new Error('Task feed provider is missing')
  return feed
}

/**
 * 全局任务轮询：存在未结束任务时按 2.5s 拉 /tasks/active，
 * 全部结束后降频到 6s，避免空转打后端。
 */
export function useTaskFeedPolling(enabled: boolean): TaskFeed {
  const [tasks, setTasks] = useState<Task[]>([])
  const [loading, setLoading] = useState(true)
  const scheduleRef = useRef<((latest?: Task[]) => void) | null>(null)
  const aliveRef = useRef(true)
  const requestSeq = useRef(0)
  const inFlight = useRef<{
    seq: number
    promise: Promise<ListOut<Task>>
    canceled?: Set<string>
    accepted?: Map<string, Task>
  } | null>(null)

  const load = useCallback(async (joinInFlight: boolean) => {
    let request = joinInFlight ? inFlight.current : null
    if (!request) {
      const seq = ++requestSeq.current
      // 轮询本身会退避重试，单次请求不再叠加通用 GET 的重试。
      const promise = api<ListOut<Task>>('/tasks/active', { query: { limit: 50 }, timeoutMs: 8000, retries: 0 })
      request = { seq, promise }
      inFlight.current = request
      const clear = () => {
        if (inFlight.current === request) inFlight.current = null
      }
      void promise.then(clear, clear)
    } else if (request.seq !== requestSeq.current) {
      request.seq = ++requestSeq.current
    }

    const { seq, promise } = request
    try {
      const out = await promise
      if (!aliveRef.current || seq !== requestSeq.current) return
      let items = out?.items ?? []
      // 查询发出后才提交的任务可能还不在这次响应中，只保留到下一轮权威刷新。
      if (request.accepted) {
        const returned = new Set(items.map(task => task.id))
        const missing = [...request.accepted.values()].filter(task => !returned.has(task.id))
        items = [...missing.reverse(), ...items]
      }
      const canceled = request.canceled
      const next = canceled ? items.filter(t => !canceled.has(t.id)) : items
      scheduleRef.current?.(next)
      startTransition(() => {
        setTasks((prev) => mergeTaskObjects(prev, next))
      })
    } catch {
      /* 轮询失败静默：不弹 Toast，由轮询循环退避；后端断开时顶部有「正在重连后端」细条 */
      if (aliveRef.current && seq === requestSeq.current) scheduleRef.current?.()
    } finally {
      if (aliveRef.current && seq === requestSeq.current) setLoading(false)
    }
  }, [])
  const reload = useCallback(async (accepted?: Task) => {
    // 创建接口已经返回任务，列表较慢时也能立即显示进度和停止按钮。
    if (accepted?.id && accepted.task_type && !isTerminal(accepted.status)) {
      setTasks(prev => prev.some(task => task.id === accepted.id) ? prev : [accepted, ...prev])
      const request = inFlight.current
      if (request) {
        request.accepted ??= new Map()
        request.accepted.set(accepted.id, accepted)
        return
      }
    }
    await load(false)
  }, [load])

  const cancel = useCallback(async (taskId: string) => {
    const out = await post<{ task: Task }>(`/tasks/${taskId}/cancel`)
    const request = inFlight.current
    if (request && isTerminal(out.task.status)) {
      request.canceled ??= new Set()
      request.canceled.add(taskId)
    }
    startTransition(() => {
      setTasks((previous) =>
        previous.map((task) => (task.id === taskId ? out.task : task)),
      )
    })
    return out.task
  }, [])

  useEffect(() => {
    if (!enabled) return
    aliveRef.current = true
    let stopped = false
    let timer: number | null = null

    let live = false
    let failures = 0
    const poll = () => {
      if (!stopped && !inFlight.current) void load(true)
    }
    /* 手动刷新和自动轮询共用一个计时器，直接按最新响应调频，不等 React 提交渲染。 */
    scheduleRef.current = (latest) => {
      if (timer !== null) window.clearTimeout(timer)
      if (latest) live = latest.some((task) => !isTerminal(task.status))
      failures = latest ? 0 : failures + 1
      const hidden = document.visibilityState === 'hidden'
      const normal = hidden ? HIDDEN_MS : live ? LIVE_MS : IDLE_MS
      timer = window.setTimeout(poll, backoffDelay(failures, normal))
    }
    const onVisible = () => {
      if (document.visibilityState === 'visible') poll()
    }
    /* 后端重连上的那一刻立刻补拉一次，不用等退避到期 */
    let wasDown = false
    const unsubscribeBackend = subscribeBackendDown((down) => {
      const recovered = wasDown && !down
      wasDown = down
      if (!recovered) return
      failures = 0
      poll()
    })
    document.addEventListener('visibilitychange', onVisible)
    void load(true)

    return () => {
      stopped = true
      scheduleRef.current = null
      aliveRef.current = false
      requestSeq.current += 1
      unsubscribeBackend()
      document.removeEventListener('visibilitychange', onVisible)
      if (timer) window.clearTimeout(timer)
    }
  }, [enabled, load])

  const active = useMemo(() => tasks.filter((t) => !isTerminal(t.status)), [tasks])
  const byId = useMemo(() => Object.fromEntries(tasks.map((t) => [t.id, t])), [tasks])

  return { tasks, byId, active, loading, reload, cancel }
}

/** 轮询单个任务直到结束（页面内「等这一件事做完」） */
export function useTaskWatch(taskId: string | null, onDone?: (t: Task) => void) {
  const [task, setTask] = useState<Task | null>(null)
  const doneRef = useRef(onDone)
  doneRef.current = onDone

  useEffect(() => {
    if (!taskId) {
      setTask(null)
      return
    }
    let stopped = false
    let timer: number | null = null
    let failures = 0

    const tick = async () => {
      try {
        const out = await get<{ task: Task }>(`/tasks/${taskId}`)
        if (stopped) return
        failures = 0
        setTask((prev) => (prev && sameTask(prev, out.task) ? prev : out.task))
        if (isTerminal(out.task.status)) {
          doneRef.current?.(out.task)
          return
        }
      } catch {
        /* 静默退避，不弹 Toast */
        failures += 1
      }
      if (!stopped) timer = window.setTimeout(tick, backoffDelay(failures, LIVE_MS))
    }
    void tick()

    return () => {
      stopped = true
      if (timer) window.clearTimeout(timer)
    }
  }, [taskId])

  return task?.id === taskId ? task : null
}

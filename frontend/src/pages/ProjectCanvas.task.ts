import type { CanvasGraphNodeData, Task } from '../lib/types'

type PendingNodeTask = { nodeId: string; taskId: string }

// 只保留本标签页正在跟踪的编号。提示词、素材地址和提交参数都不写入浏览器。
export function readNodeTask(key: string): PendingNodeTask | null {
  if (!key) return null
  try {
    const value = JSON.parse(sessionStorage.getItem(key) || 'null')
    if (typeof value?.nodeId !== 'string' || !value.nodeId ||
      typeof value.taskId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value.taskId)) return null
    return { nodeId: value.nodeId, taskId: value.taskId }
  } catch {
    return null
  }
}

export function rememberNodeTask(key: string, task: PendingNodeTask | null) {
  if (!key) return
  try {
    if (task) sessionStorage.setItem(key, JSON.stringify({ nodeId: task.nodeId, taskId: task.taskId }))
    else sessionStorage.removeItem(key)
  } catch {
    // 浏览器禁用了存储时仍能在当前页面跟踪任务。
  }
}

// 恢复后先从服务端核对任务归属。不能用单个素材或片段的停止按钮取消整集或批量任务。
export function matchesNodeTask(task: Pick<Task, 'domain' | 'task_type' | 'payload'>, projectId: string, data: CanvasGraphNodeData) {
  const payload = task.payload
  if (task.domain !== 'comic' || !payload) return false
  if (data.project_asset_id) {
    return task.task_type === 'extract_assets' && payload.project_id === (data.asset_project_id || projectId) &&
      Array.isArray(payload.asset_ids) && payload.asset_ids.length === 1 && payload.asset_ids[0] === data.project_asset_id
  }
  const ids = data.workspace_fragment_ids
  const fragments = payload.fragment_ids
  // 显式局部重出走 render_fragment。兼容更新前已经提交、仍在运行的补缺任务。
  const rerender = task.task_type === 'render_fragment' && payload.reset === true
  const legacy = task.task_type === 'render_episode' && (payload.reset == null || payload.reset === false)
  return (rerender || legacy) && !payload.render_parent_id && payload.project_id === projectId && !!data.workspace_id &&
    !!data.workspace_episode_id && payload.episode_id === data.workspace_episode_id &&
    payload.mode === 'video' && payload.follow_chain === false &&
    Array.isArray(fragments) && Array.isArray(ids) && ids.length > 0 && ids.length === fragments.length &&
    ids.every((id, index) => id === fragments[index])
}

export function waitForTaskPoll(delay: number, signal?: AbortSignal, reconnecting = false) {
  return new Promise<void>(resolve => {
    const finish = () => {
      window.clearTimeout(timer)
      window.removeEventListener('online', finish)
      document.removeEventListener('visibilitychange', visible)
      signal?.removeEventListener('abort', finish)
      resolve()
    }
    const visible = () => { if (document.visibilityState === 'visible') finish() }
    const timer = window.setTimeout(finish, delay)
    signal?.addEventListener('abort', finish, { once: true })
    if (reconnecting) {
      window.addEventListener('online', finish)
      document.addEventListener('visibilitychange', visible)
    }
  })
}

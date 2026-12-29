import { useEffect, useState } from 'react'
import { api, ApiError } from '../../lib/api'

export function useClipCheck<T>(path: string, model: string) {
  const [result, setResult] = useState<{ path: string; review?: T; error?: string } | null>(null)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (!path) return
    const controller = new AbortController()
    setResult(null)
    // StrictMode 会立即清理首次挂载的 effect。等清理结束，避免发出已取消的核对请求。
    queueMicrotask(() => {
      if (controller.signal.aborted) return
      api<T>(path, {
        query: model ? { model_str: model } : undefined, signal: controller.signal, retries: 0, timeoutMs: 8000,
      }).then(review => {
        if (!controller.signal.aborted) setResult({ path, review })
      }).catch(err => {
        if (controller.signal.aborted) return
        const missingRoute = err instanceof ApiError && err.status === 404 && err.message === 'Not Found'
        setResult({ path, error: missingRoute ? '后端尚未提供此核对功能，请等任务结束后更新并重启后端。' : err.message || '暂时没能读取分镜' })
      })
    })
    return () => controller.abort()
  }, [path, model, attempt])
  const current = result?.path === path ? result : null
  return { review: current?.review, error: current?.error, retry: () => setAttempt(n => n + 1) }
}

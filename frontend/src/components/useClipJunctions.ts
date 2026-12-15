/* 一集的衔接标记数据（原来在 ClipJunction.tsx 里，打磨 5 挪出来：组件文件只导出组件，Vite 才能局部热更新）。 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { get, post } from '../lib/api'
import type { Junction } from './ClipJunction'

/** 一集的全部衔接标记；key 变化（片段稿件 / 成片变化）时重新拉取。后端没有这个接口时静默为空。
 *  拉到「两段都出片但还没核验」的边界时，自动补一次整集抽帧核验（只比对，不调模型），完成后再拉一次。 */
export function useClipJunctions(projectId: string | undefined, episodeId: string | null | undefined, key: string) {
  const [items, setItems] = useState<Record<string, Junction>>({})
  const [nonce, setNonce] = useState(0)
  const [checking, setChecking] = useState(false)
  const tried = useRef<Set<string>>(new Set())
  useEffect(() => {
    if (!projectId || !episodeId) {
      setItems({})
      return
    }
    let canceled = false
    const timer = setTimeout(() => {
      get<{ items: Record<string, Junction> }>(`/projects/${projectId}/episodes/${episodeId}/junctions`)
        .then((out) => {
          if (canceled) return
          const next = out.items || {}
          setItems(next)
          const todo = Object.values(next).filter(
            (j) => j.verify?.status === 'unverified' && !tried.current.has(`${j.clip_id}:${j.signature}`),
          )
          if (!todo.length) return
          todo.forEach((j) => tried.current.add(`${j.clip_id}:${j.signature}`))
          setChecking(true)
          post(`/projects/${projectId}/episodes/${episodeId}/junctions/verify`, { force: false })
            .then(() => { if (!canceled) setNonce((n) => n + 1) })
            .catch(() => undefined)
            .finally(() => { if (!canceled) setChecking(false) })
        })
        .catch(() => { if (!canceled) setItems({}) })
    }, 300)
    return () => {
      canceled = true
      clearTimeout(timer)
    }
  }, [projectId, episodeId, key, nonce])
  const reload = useCallback(() => setNonce((n) => n + 1), [])
  return { items, reload, checking }
}

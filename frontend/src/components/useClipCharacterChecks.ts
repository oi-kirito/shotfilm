/* 人物一致性检查的数据（原来在 ClipCharacterCheck.tsx 里，打磨 5 挪出来：组件文件只导出组件，Vite 才能局部热更新）。 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { get, post } from '../lib/api'
import type { CharacterCheck } from './ClipCharacterCheck'

/** 手动重新检查一段（右键菜单用）：只抽帧比对，不调模型。 */
export function recheckClipCharacters(projectId: string, clipId: string) {
  return post<{ clip_id: string; check: CharacterCheck }>(`/projects/${projectId}/clips/${clipId}/character-check`, { force: true })
}

/** 一集各片段的人物一致性结论；key 变化（成片 / 定妆图变了）时重新拉取。后端没有接口时静默为空。
 *  拉到「有成片但还没检查」的片段时，自动补一次整集检查（只抽帧比对，不调模型），完成后再拉一次。 */
export function useClipCharacterChecks(projectId: string | undefined, episodeId: string | null | undefined, key: string) {
  const [items, setItems] = useState<Record<string, CharacterCheck>>({})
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
      get<{ items: Record<string, CharacterCheck> }>(`/projects/${projectId}/episodes/${episodeId}/character-checks`)
        .then((out) => {
          if (canceled) return
          const next = out.items || {}
          setItems(next)
          const todo = Object.entries(next).filter(
            ([clipId, c]) => c.status === 'unchecked' && !tried.current.has(`${clipId}:${c.signature || ''}`),
          )
          if (!todo.length) return
          todo.forEach(([clipId, c]) => tried.current.add(`${clipId}:${c.signature || ''}`))
          setChecking(true)
          post(`/projects/${projectId}/episodes/${episodeId}/character-checks/run`, { force: false })
            .then(() => { if (!canceled) setNonce((n) => n + 1) })
            .catch(() => undefined)
            .finally(() => { if (!canceled) setChecking(false) })
        })
        .catch(() => { if (!canceled) setItems({}) })
    }, 500)
    return () => {
      canceled = true
      clearTimeout(timer)
    }
  }, [projectId, episodeId, key, nonce])
  const reload = useCallback(() => setNonce((n) => n + 1), [])
  return { items, reload, checking }
}

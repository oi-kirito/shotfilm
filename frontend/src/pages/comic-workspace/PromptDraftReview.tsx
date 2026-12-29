import { useEffect, useState } from 'react'
import Modal from '../../components/Modal'
import { refsToNames } from '../../components/ClipPromptEditor'
import { get } from '../../lib/api'
import PromptComparison from '../../components/PromptComparison'
import type { Clip, ProjectAsset } from '../../lib/types'

export function readPromptDraft(key: string) {
  try {
    const data = JSON.parse(sessionStorage.getItem(key) || 'null')
    if (typeof data?.text === 'string' && Number.isInteger(data.version) && data.version > 0) {
      return { text: data.text as string, version: data.version as number }
    }
  } catch { /* 无法使用标签页缓存时仍可正常编辑 */ }
  return null
}

export function storePromptDraft(key: string, text?: string, version?: number) {
  if (!key) return
  try {
    if (text === undefined) sessionStorage.removeItem(key)
    else sessionStorage.setItem(key, JSON.stringify({ text, version }))
  } catch { /* 浏览器禁用存储或空间不足 */ }
}

export default function PromptDraftReview({ projectId, clipId, local, assets, onPick, onClose }: {
  projectId: string
  clipId: string
  local: string
  assets: ProjectAsset[]
  onPick: (latest: Clip, keepLocal: boolean) => void
  onClose: () => void
}) {
  const [latest, setLatest] = useState<Clip | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (failed) return
    let active = true
    get<{ clip: Clip }>(`/projects/${projectId}/clips/${clipId}`).then(({ clip }) => {
      if (!active) return
      if (clip?.id === clipId) setLatest(clip)
      else setFailed(true)
    }).catch(() => { if (active) setFailed(true) })
    return () => { active = false }
  }, [projectId, clipId, failed])
  const localText = refsToNames(local, assets)
  const projectText = refsToNames(latest?.prompt || '', assets)
  return (
    <Modal open title="核对提示词" sub="保留项目稿会清除本地草稿。" onClose={onClose} width={800}
      footer={<div className="sf-prompt-review-actions">
        <button type="button" className="sf-btn" onClick={onClose}>稍后处理</button>
        <button type="button" className="sf-btn" disabled={!latest} onClick={() => latest && onPick(latest, false)}>保留项目稿</button>
        <button type="button" className="sf-btn primary" disabled={!latest} onClick={() => latest && onPick(latest, true)}>保存本地稿</button>
      </div>}>
      <PromptComparison
        left={{ title: latest ? '项目最新稿 · 版本 ' + latest.version : '项目最新稿', text: projectText }}
        right={{ title: '本地稿', text: localText }}
        same={local !== latest?.prompt ? '显示文字一致，素材标记不同' : '正文一致'}
        loading={latest ? null : failed
          ? <p role="alert">读取失败，请检查网络。<button type="button" className="sf-btn" onClick={() => setFailed(false)}>重新读取</button></p>
          : <p role="status">正在读取最新稿…</p>}
      />
    </Modal>
  )
}

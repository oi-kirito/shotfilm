import { useEffect, useState } from 'react'
import { get, patch } from '../lib/api'
import { useToast } from '../lib/store'
import type {
  Clip,
  Episode,
  Fragment,
  ProjectAsset,
  ProjectCanvasNode,
} from '../lib/types'
import Modal from './Modal'

type Draft = {
  name: string
  description: string
  prompt: string
  title: string
  synopsis: string
  scriptText: string
  kind: string
  body: string
  framePrompt: string
  videoPrompt: string
  duration: string
}

const EMPTY: Draft = {
  name: '',
  description: '',
  prompt: '',
  title: '',
  synopsis: '',
  scriptText: '',
  kind: '',
  body: '',
  framePrompt: '',
  videoPrompt: '',
  duration: '',
}

function entityId(nodeId: string) {
  return nodeId.slice(nodeId.lastIndexOf(':') + 1)
}

function editorTitle(node: ProjectCanvasNode) {
  if (node.type === 'asset') return '编辑资产'
  if (node.type === 'episode') return '编辑分集'
  if (node.type === 'clip') return '编辑片段'
  if (node.type === 'fragment') return '编辑分镜'
  return '编辑成片来源'
}

export default function ProjectCanvasNodeModal({
  open,
  projectId,
  node,
  onClose,
  onSaved,
}: {
  open: boolean
  projectId: string
  node: ProjectCanvasNode | null
  onClose: () => void
  onSaved: () => void
}) {
  const toast = useToast()
  const [draft, setDraft] = useState<Draft>(EMPTY)
  const [loading, setLoading] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!open || !node) return
    const current = node
    let stopped = false
    const id = entityId(current.id)

    setDraft(EMPTY)
    setError('')
    setLoadFailed(false)
    setSaving(false)
    setLoading(true)

    async function load() {
      try {
        if (current.type === 'asset') {
          const out = await get<{ items: ProjectAsset[] }>(`/projects/${projectId}/assets`)
          const asset = (out.items || []).find((item) => item.id === id)
          if (!asset) throw new Error('资产不存在，请刷新画布')
          if (stopped) return
          setDraft({
            ...EMPTY,
            name: asset.name,
            description: asset.description || '',
            prompt: asset.prompt || '',
          })
          return
        }

        if (current.type === 'episode') {
          const out = await get<{ items: Episode[] }>(`/projects/${projectId}/episodes`)
          const episode = (out.items || []).find((item) => item.id === id)
          if (!episode) throw new Error('分集不存在，请刷新画布')
          if (stopped) return
          setDraft({
            ...EMPTY,
            title: episode.title,
            synopsis: episode.synopsis || '',
            scriptText: episode.script_text || '',
          })
          return
        }

        if (current.type === 'fragment') {
          const episodeId = current.data.episode_id
          if (!episodeId) throw new Error('分镜缺少分集信息，请刷新画布')
          const out = await get<{ items: Fragment[] }>(
            `/projects/${projectId}/episodes/${episodeId}/fragments`,
          )
          const fragment = (out.items || []).find((item) => item.id === id)
          if (!fragment) throw new Error('分镜不存在，请刷新画布')
          if (stopped) return
          setDraft({
            ...EMPTY,
            kind: fragment.kind || '',
            body: fragment.body || '',
            framePrompt: fragment.frame_prompt || '',
            videoPrompt: fragment.video_prompt || fragment.prompt || '',
            duration: fragment.duration_sec == null ? '' : String(fragment.duration_sec),
          })
          return
        }

        const out = await get<{ clip: Clip }>(`/projects/${projectId}/clips/${id}`)
        if (stopped) return
        setDraft({
          ...EMPTY,
          title: out.clip.title || '',
          prompt: out.clip.prompt || '',
        })
      } catch (err) {
        if (!stopped) setError((err as Error).message)
        if (!stopped) setLoadFailed(true)
      } finally {
        if (!stopped) setLoading(false)
      }
    }

    void load()
    return () => {
      stopped = true
    }
  }, [node, open, projectId])

  if (!open || !node) return null

  async function save() {
    if (!node) return
    const id = entityId(node.id)
    setSaving(true)
    setError('')
    try {
      if (node.type === 'asset') {
        await patch(`/projects/${projectId}/assets/${id}`, {
          name: draft.name,
          description: draft.description,
          prompt: draft.prompt,
        })
      } else if (node.type === 'episode') {
        await patch(`/projects/${projectId}/episodes/${id}`, {
          title: draft.title,
          synopsis: draft.synopsis,
          script_text: draft.scriptText,
        })
      } else if (node.type === 'fragment') {
        const payload: Record<string, unknown> = {
          kind: draft.kind,
          body: draft.body,
          frame_prompt: draft.framePrompt,
          video_prompt: draft.videoPrompt,
        }
        if (draft.duration.trim()) {
          const duration = Number(draft.duration)
          if (!Number.isFinite(duration) || duration < 1 || duration > 15) {
            throw new Error('分镜时长需要在 1 到 15 秒之间')
          }
          payload.duration_sec = duration
        }
        await patch(
          `/projects/${projectId}/episodes/${node.data.episode_id}/fragments/${id}`,
          payload,
        )
      } else {
        await patch(`/projects/${projectId}/clips/${id}`, {
          title: draft.title,
          prompt: draft.prompt,
        })
      }
      onSaved()
      toast.ok('已保存')
      onClose()
    } catch (err) {
      const message = (err as Error).message
      setError(message)
      toast.err(message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      open={open}
      title={editorTitle(node)}
      onClose={onClose}
      width={760}
      footer={
        <>
          <button className="sf-btn" onClick={onClose} disabled={saving}>
            取消
          </button>
          <button
            className="sf-btn primary"
            onClick={save}
            disabled={loading || saving || loadFailed}
          >
            {saving ? '保存中…' : '保存'}
          </button>
        </>
      }
    >
      {loading ? (
        <div className="sf-muted">正在读取完整内容…</div>
      ) : (
        <>
          {error ? <div className="sf-warn" style={{ marginBottom: 14 }}>{error}</div> : null}

          {node.type === 'asset' ? (
            <>
              <div className="sf-field">
                <label className="sf-label">资产名称</label>
                <input
                  className="sf-input"
                  value={draft.name}
                  maxLength={60}
                  onChange={(e) => setDraft((prev) => ({ ...prev, name: e.target.value }))}
                />
              </div>
              <div className="sf-field">
                <label className="sf-label">外观描述</label>
                <textarea
                  className="sf-textarea"
                  rows={5}
                  value={draft.description}
                  maxLength={2000}
                  onChange={(e) =>
                    setDraft((prev) => ({ ...prev, description: e.target.value }))
                  }
                />
              </div>
              <div className="sf-field">
                <label className="sf-label">生成提示词</label>
                <textarea
                  className="sf-textarea"
                  rows={5}
                  value={draft.prompt}
                  maxLength={2000}
                  onChange={(e) =>
                    setDraft((prev) => ({ ...prev, prompt: e.target.value }))
                  }
                />
              </div>
            </>
          ) : null}

          {node.type === 'episode' ? (
            <>
              <div className="sf-field">
                <label className="sf-label">标题</label>
                <input
                  className="sf-input"
                  value={draft.title}
                  maxLength={128}
                  onChange={(e) => setDraft((prev) => ({ ...prev, title: e.target.value }))}
                />
              </div>
              <div className="sf-field">
                <label className="sf-label">梗概</label>
                <textarea
                  className="sf-textarea"
                  rows={5}
                  value={draft.synopsis}
                  maxLength={4000}
                  onChange={(e) =>
                    setDraft((prev) => ({ ...prev, synopsis: e.target.value }))
                  }
                />
              </div>
              <div className="sf-field">
                <label className="sf-label">剧本正文</label>
                <textarea
                  className="sf-textarea"
                  rows={12}
                  value={draft.scriptText}
                  maxLength={100000}
                  onChange={(e) =>
                    setDraft((prev) => ({ ...prev, scriptText: e.target.value }))
                  }
                />
              </div>
            </>
          ) : null}

          {node.type === 'clip' || node.type === 'output' ? (
            <>
              <div className="sf-field">
                <label className="sf-label">标题</label>
                <input
                  className="sf-input"
                  value={draft.title}
                  maxLength={128}
                  onChange={(e) => setDraft((prev) => ({ ...prev, title: e.target.value }))}
                />
              </div>
              <div className="sf-field">
                <label className="sf-label">提示词文档</label>
                <textarea
                  className="sf-textarea"
                  rows={18}
                  value={draft.prompt}
                  maxLength={20000}
                  onChange={(e) =>
                    setDraft((prev) => ({ ...prev, prompt: e.target.value }))
                  }
                />
              </div>
            </>
          ) : null}

          {node.type === 'fragment' ? (
            <>
              <div className="sf-row" style={{ alignItems: 'flex-start' }}>
                <div className="sf-field sf-grow">
                  <label className="sf-label">类型</label>
                  <input
                    className="sf-input"
                    value={draft.kind}
                    maxLength={16}
                    onChange={(e) =>
                      setDraft((prev) => ({ ...prev, kind: e.target.value }))
                    }
                  />
                </div>
                <div className="sf-field" style={{ width: 150 }}>
                  <label className="sf-label">时长（秒）</label>
                  <input
                    className="sf-input"
                    type="number"
                    min={1}
                    max={15}
                    step={0.1}
                    value={draft.duration}
                    onChange={(e) =>
                      setDraft((prev) => ({ ...prev, duration: e.target.value }))
                    }
                  />
                </div>
              </div>
              <div className="sf-field">
                <label className="sf-label">正文</label>
                <textarea
                  className="sf-textarea"
                  rows={8}
                  value={draft.body}
                  maxLength={4000}
                  onChange={(e) => setDraft((prev) => ({ ...prev, body: e.target.value }))}
                />
              </div>
              <div className="sf-field">
                <label className="sf-label">首帧提示词</label>
                <textarea
                  className="sf-textarea"
                  rows={5}
                  value={draft.framePrompt}
                  maxLength={2000}
                  onChange={(e) =>
                    setDraft((prev) => ({ ...prev, framePrompt: e.target.value }))
                  }
                />
              </div>
              <div className="sf-field">
                <label className="sf-label">视频提示词</label>
                <textarea
                  className="sf-textarea"
                  rows={5}
                  value={draft.videoPrompt}
                  maxLength={2000}
                  onChange={(e) =>
                    setDraft((prev) => ({ ...prev, videoPrompt: e.target.value }))
                  }
                />
              </div>
            </>
          ) : null}
        </>
      )}
    </Modal>
  )
}

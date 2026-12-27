import { useMemo } from 'react'
import type { CanvasDraft } from '../lib/canvasPersistence'
import { copyText } from '../lib/clipboard'
import { useAsk, useToast } from '../lib/store'
import type { CanvasGraphDocument, CanvasGraphNode } from '../lib/types'
import Modal from './Modal'

function manuscript(node: CanvasGraphNode) {
  const { note_text, prompt, params } = node.data
  const words = typeof params?.dialogue === 'string' ? params.dialogue : ''
  const text = String(note_text || prompt || '')
  return words && !text.includes(words) ? [text, words].filter(Boolean).join('\n') : text
}

export default function CanvasRecoveryDialog({ draft, current, blocked, onRestore, onDiscard, onClose }: {
  draft: CanvasDraft
  current: string
  blocked: string
  onRestore: () => void
  onDiscard: () => void
  onClose: () => void
}) {
  const toast = useToast()
  const ask = useAsk()
  const { summary, changes } = useMemo(() => {
    const { nodes, edges } = JSON.parse(draft.snapshot) as CanvasGraphDocument
    const live = JSON.parse(current) as CanvasGraphDocument
    const byId = new Map(live.nodes.map(n => [n.id, manuscript(n)]))
    const changes = nodes.flatMap(node => {
      const text = manuscript(node)
      return text && text !== byId.get(node.id) ? ['【' + (node.data.label || '未命名节点') + '】\n' + text] : []
    }).join('\n\n')
    return { summary: nodes.length + ' 个节点 · ' + edges.length + ' 条连线', changes }
  }, [draft, current])

  async function discard() {
    if (await ask.confirm({
      title: '放弃本地草稿？', body: '只删除这个标签页暂存的草稿，服务器上的画布会保留。', okText: '放弃草稿', danger: true,
    })) onDiscard()
  }

  return (
    <Modal open title="发现未保存的画布" width={510} onClose={onClose}
      sub={new Date(draft.savedAt).toLocaleString('zh-CN', { hour12: false }) + ' · ' + summary}
      footer={<div className="sf-recovery-actions">
        <button type="button" className="sf-btn ghost" onClick={discard}>放弃草稿</button>
        {changes && <button type="button" className="sf-btn" onClick={async () => {
          if (await copyText(changes)) toast.ok('已复制草稿中改动的文字')
          else toast.warn('复制失败，请选中文字后手动复制')
        }}>复制文字</button>}
        {blocked
          ? <button type="button" className="sf-btn primary" onClick={onClose}>返回画布</button>
          : <button type="button" className="sf-btn primary" onClick={onRestore}>恢复草稿</button>}
      </div>}>
      <p className="sf-recovery-message">{blocked || '上次编辑没有保存完成。恢复后会自动保存，可用撤销回到当前版本。'}</p>
      {changes && <pre className="sf-recovery-text" tabIndex={0} aria-label="草稿中改动的文字">{changes}</pre>}
      <small className="sf-recovery-hint">草稿仅在当前标签页暂存。关闭标签页前请处理。</small>
    </Modal>
  )
}

import type { CanvasGraphEdge, CanvasGraphNode } from './types'

export function withoutCanvasRunState(
  nodes: CanvasGraphNode[],
): CanvasGraphNode[] {
  return nodes.map((node) => {
    const data = { ...node.data }
    delete data.status
    delete data.run_state
    return { ...node, data }
  })
}

export function canvasPersistenceSnapshot(
  nodes: CanvasGraphNode[],
  edges: CanvasGraphEdge[],
) {
  return JSON.stringify({
    nodes: withoutCanvasRunState(nodes),
    edges,
  })
}

// 刷新后仍可找回，关闭标签后不在共享电脑上长期留下剧本和素材地址。
export type CanvasDraft = { revision: number; savedAt: number; snapshot: string }

export function readCanvasDraft(key: string): CanvasDraft | null {
  if (!key) return null
  try {
    const value = sessionStorage.getItem(key)
    if (!value) return null
    const draft: CanvasDraft = JSON.parse(value)
    if (!Number.isInteger(draft.revision) || !Number.isFinite(draft.savedAt) || typeof draft.snapshot !== 'string') return null
    const { nodes, edges } = JSON.parse(draft.snapshot) as { nodes: CanvasGraphNode[]; edges: CanvasGraphEdge[] }
    if (!Array.isArray(nodes) || !Array.isArray(edges) ||
      !nodes.every(n => n?.id && n.type && n.data && Number.isFinite(n.position?.x) && Number.isFinite(n.position?.y)) ||
      !edges.every(e => e?.id && e.source && e.target)) return null
    return draft
  } catch {
    return null
  }
}

export function storeCanvasDraft(key: string, draft: CanvasDraft | null) {
  if (!key) return false
  try {
    if (draft) sessionStorage.setItem(key, JSON.stringify(draft))
    else sessionStorage.removeItem(key)
    return true
  } catch {
    return false
  }
}

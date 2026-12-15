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

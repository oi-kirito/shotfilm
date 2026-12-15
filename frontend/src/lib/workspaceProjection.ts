type ProjectionNode = {
  id: string
  position: { x: number; y: number }
  selected?: boolean
  data: Record<string, unknown>
}
type ProjectionEdge = { id: string; source: string; target: string }

export function mergeWorkspaceProjection<N extends ProjectionNode, E extends ProjectionEdge>(
  currentNodes: N[], currentEdges: E[], incomingNodes: N[], incomingEdges: E[],
  acknowledged?: Map<string, WorkspacePromptBaseline>,
) {
  const existing = new Map(currentNodes.map((node) => [node.id, node]))
  const nodes = [
    ...currentNodes.filter((node) => !node.data.workspace_id),
    ...incomingNodes.filter((node) => node.data.workspace_id).map((node) => {
      const previous = existing.get(node.id)
      const draft = previous && acknowledged?.has(String(node.data.workspace_id)) &&
        previous.data.prompt !== acknowledged.get(String(node.data.workspace_id))?.prompt
      return previous
        ? { ...node, position: previous.position, selected: previous.selected,
            data: draft ? { ...node.data, prompt: previous.data.prompt } : node.data }
        : node
    }),
  ]
  const ids = new Set(nodes.map((node) => node.id))
  const workspaceEdge = (edge: E) =>
    edge.source.startsWith('workspace-video:') || edge.target.startsWith('workspace-video:')
  const edges = [
    ...currentEdges.filter((edge) => !workspaceEdge(edge)),
    ...incomingEdges.filter(workspaceEdge),
  ].filter((edge) => ids.has(edge.source) && ids.has(edge.target))
  return { nodes, edges }
}
import type { WorkspacePromptBaseline } from './workspaceCanvasEdit'


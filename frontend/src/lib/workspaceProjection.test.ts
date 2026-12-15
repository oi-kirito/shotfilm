import { describe, expect, it } from 'vitest'
import { mergeWorkspaceProjection } from './workspaceProjection'

const local = { id: 'draft', position: { x: 1, y: 2 }, data: { workspace_id: undefined, prompt: 'unsaved' } }
const old = {
  id: 'workspace-video:clip:c1', position: { x: 300, y: 400 },
  selected: true, data: { workspace_id: 'c1', video_url: 'old.mp4' },
}
const incoming = { ...old, position: { x: 0, y: 0 }, data: { workspace_id: 'c1', video_url: 'new.mp4' } }

describe('workspace projection refresh', () => {
  it('updates results without discarding local edits, selection or layout', () => {
    const out = mergeWorkspaceProjection([local, old], [], [incoming], [])
    expect(out.nodes).toEqual([local, { ...incoming, position: old.position, selected: true }])
  })
  it('removes deleted results and their connections, but preserves local edges', () => {
    const another = { ...local, id: 'draft-2' }
    const edge = { id: 'local-edge', source: local.id, target: another.id }
    const out = mergeWorkspaceProjection([local, another, old], [
      edge, { id: 'projected-edge', source: local.id, target: old.id },
    ], [], [])
    expect(out.nodes).toEqual([local, another])
    expect(out.edges).toEqual([edge])
  })
  it('adds new workspace results and connections without importing unrelated server drafts', () => {
    const edge = { id: 'projection-edge', source: local.id, target: incoming.id }
    const out = mergeWorkspaceProjection([local], [], [{ ...local, id: 'server-draft' }, incoming], [edge])
    expect(out.nodes.map((node) => node.id)).toEqual([local.id, incoming.id])
    expect(out.edges).toEqual([edge])
  })
  it('preserves a pending workspace draft while refreshing its media', () => {
    const draft = { ...old, data: { ...old.data, prompt: 'draft' } }
    const updated = { ...incoming, data: { ...incoming.data, prompt: 'old' } }
    const out = mergeWorkspaceProjection([draft], [], [updated], [], new Map([['c1', { prompt: 'old', canonical: 'old' }]]))
    expect(out.nodes[0].data).toEqual({ ...updated.data, prompt: 'draft' })
  })
})

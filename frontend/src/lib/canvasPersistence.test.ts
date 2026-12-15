import { describe, expect, it } from 'vitest'
import type { CanvasGraphEdge, CanvasGraphNode } from './types'
import {
  canvasPersistenceSnapshot,
  withoutCanvasRunState,
} from './canvasPersistence'

const node = (data: CanvasGraphNode['data']): CanvasGraphNode => ({
  id: 'video-1',
  type: 'video_generation',
  position: { x: 10, y: 20 },
  data,
})

const edges: CanvasGraphEdge[] = []

describe('canvas persistence', () => {
  it('ignores transient run state and status changes', () => {
    const before = canvasPersistenceSnapshot(
      [node({ label: '镜头 1', params: { duration: 10 }, status: 'pending' })],
      edges,
    )
    const after = canvasPersistenceSnapshot(
      [
        node({
          label: '镜头 1',
          params: { duration: 10 },
          status: 'running',
          run_state: {
            run_id: 'run-1',
            status: 'running',
            progress: 72,
            task_id: 'task-1',
          },
        }),
      ],
      edges,
    )

    expect(after).toBe(before)
  })

  it('keeps real node edits persistable', () => {
    const before = canvasPersistenceSnapshot(
      [node({ label: '镜头 1', params: { duration: 10 }, status: 'running' })],
      edges,
    )
    const after = canvasPersistenceSnapshot(
      [node({ label: '镜头 1', params: { duration: 12 }, status: 'running' })],
      edges,
    )

    expect(after).not.toBe(before)
    expect(withoutCanvasRunState([
      node({ label: '镜头 1', status: 'running', run_state: { progress: 72 } }),
    ])[0].data).toEqual({ label: '镜头 1' })
  })
})

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CanvasGraphEdge, CanvasGraphNode } from './types'
import {
  canvasPersistenceSnapshot,
  readCanvasDraft,
  storeCanvasDraft,
  withoutCanvasRunState,
} from './canvasPersistence'

const node = (data: CanvasGraphNode['data']): CanvasGraphNode => ({
  id: 'video-1',
  type: 'video_generation',
  position: { x: 10, y: 20 },
  data,
})

const edges: CanvasGraphEdge[] = []

describe('canvas draft recovery', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('keeps drafts scoped to their tab account and project and clears a saved copy', () => {
    const entries = new Map<string, string>()
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => entries.get(key),
      setItem: (key: string, value: string) => entries.set(key, value),
      removeItem: (key: string) => entries.delete(key),
    })
    const draft = { revision: 1, savedAt: 123, snapshot: canvasPersistenceSnapshot([node({ prompt: '雨停。' })], []) }
    expect(storeCanvasDraft('user:night', draft)).toBe(true)
    expect(readCanvasDraft('user:night')).toEqual(draft)
    expect(readCanvasDraft('user:day')).toBeNull()
    expect(readCanvasDraft('guest:night')).toBeNull()
    expect(storeCanvasDraft('', draft)).toBe(false)
    expect(storeCanvasDraft('user:night', null)).toBe(true)
    expect(entries.size).toBe(0)
  })

  it('ignores damaged snapshots and leaves normal saving available when tab storage is blocked', () => {
    const broken = { revision: 2, savedAt: 123, snapshot: '{"nodes":[null],"edges":[]}' }
    vi.stubGlobal('sessionStorage', { getItem: () => JSON.stringify(broken) })
    expect(readCanvasDraft('user:night')).toBeNull()
    vi.stubGlobal('sessionStorage', { setItem() { throw new Error('quota') }, getItem() { throw new Error('denied') } })
    expect(readCanvasDraft('user:night')).toBeNull()
    expect(storeCanvasDraft('user:night', broken)).toBe(false)
  })
})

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

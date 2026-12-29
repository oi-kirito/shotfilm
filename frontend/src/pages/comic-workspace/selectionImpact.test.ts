import { describe, expect, it } from 'vitest'
import type { Clip, Fragment } from '../../lib/types'
import { selectionImpact, takesPreviousTail } from './selectionImpact'

const clips = [1, 2, 3, 4, 5].map(i => ({
  id: 'c' + i, index: i, source_segment_ids: ['f' + i], video_status: 'pending',
})) as Clip[]
const join = { kind: 'continuous', follows_previous: true } as const
const selected = new Set(['c1', 'c3', 'c4'])
const junctions = { c3: join, c4: join, c5: join }

describe('render selection boundaries', () => {
  it('starts only the head after an unavailable gap independently', () => {
    expect(selectionImpact(clips, selected, false, junctions, [])).toEqual({
      skipped: [], independent: [{ clip: clips[2], previous: clips[1] }],
    })
    expect(selectionImpact(clips, selected, true, junctions, []).independent).toEqual([])
  })
  it('uses a ready single-shot video when the clip has no video of its own', () => {
    const ready = clips.map(c => c.id === 'c2' ? { ...c, video_status: 'ready' } : c)
    const shots = [{ id: 'f2', status: 'ready', video_url: '/saved' }] as Fragment[]
    expect(selectionImpact(ready, selected, false, junctions, shots).independent).toEqual([])
  })
  it('warns about an intervening same-scene video even when it does not take a tail', () => {
    const ready = clips.map(c => c.id === 'c2' ? { ...c, video_status: 'ready', video_url: '/saved' } : c)
    const cut = { kind: 'cut', follows_previous: false, invalidated_by_previous: true } as const
    const result = selectionImpact(ready, selected, false, { ...junctions, c2: cut }, [])
    expect(result.skipped).toEqual([ready[1]])
    expect(result.independent).toEqual([{ clip: ready[2], previous: ready[1] }])
    const stop = selectionImpact(ready, selected, false, { ...junctions, c2: { ...cut, breakpoint: true } }, [])
    expect(stop).toEqual({ skipped: [], independent: [] })
  })
  it('honours explicit tail settings and honours breaks in old junction reports', () => {
    expect(takesPreviousTail({ kind: 'continuous' })).toBe(true)
    expect(takesPreviousTail({ ...join, breakpoint: true })).toBe(false)
    expect(takesPreviousTail({ ...join, follows_previous: false })).toBe(false)
  })
})

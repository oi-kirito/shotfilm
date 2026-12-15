import { describe, expect, it } from 'vitest'
import { estimatedSize, resolvedAspectRatios } from './BeefCanvas'

describe('text node bounds before measurement', () => {
  const node = { id: 'story', position: { x: 0, y: 0 }, data: { nodeType: 'prompt' } }

  it('uses the same default size with or without selection', () => {
    expect(estimatedSize(node)).toEqual({ width: 320, height: 240 })
    expect(estimatedSize({ ...node, selected: true })).toEqual({ width: 320, height: 240 })
  })

  it('respects saved dimensions and the editor resize limits', () => {
    const size = (width: number, height: number) => estimatedSize({ ...node, data: { ...node.data, width, height } })
    expect(size(440, 340)).toEqual({ width: 440, height: 340 })
    expect(size(100, 160)).toEqual({ width: 232, height: 184 })
    expect(size(1200, 1300)).toEqual({ width: 960, height: 1000 })
  })

  it('keeps script workshop cards at their own size', () => {
    expect(estimatedSize({ ...node, data: { ...node.data, workspace_script: true } })).toEqual({ width: 400, height: 260 })
  })

  it('does not pass the size of a text editor to downstream media as an aspect ratio', () => {
    const text = { ...node, data: { ...node.data, width: 440, height: 340 } }
    const video = { ...node, id: 'video', data: { nodeType: 'video_generation' } }
    expect(resolvedAspectRatios([text, video], [{ id: 'a', source: 'story', target: 'video' }]).has('video')).toBe(false)
  })
})

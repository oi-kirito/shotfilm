import { describe, expect, it } from 'vitest'
import {
  isCanvasNodeAnimating,
  shouldShowCanvasNodeProgress,
} from './canvasRunState'

describe('isCanvasNodeAnimating', () => {
  it('only animates a node with a real running task', () => {
    expect(isCanvasNodeAnimating('running')).toBe(true)
    expect(isCanvasNodeAnimating('pending')).toBe(false)
    expect(isCanvasNodeAnimating('queued')).toBe(false)
    expect(isCanvasNodeAnimating('succeeded')).toBe(false)
    expect(isCanvasNodeAnimating(undefined)).toBe(false)
  })
})

describe('shouldShowCanvasNodeProgress', () => {
  it('hides a meaningless zero percent while an output is composing', () => {
    expect(shouldShowCanvasNodeProgress('output', 'running', 0)).toBe(false)
  })

  it('keeps real generation progress', () => {
    expect(shouldShowCanvasNodeProgress('video_generation', 'running', 0)).toBe(
      true,
    )
    expect(shouldShowCanvasNodeProgress('output', 'running', 12)).toBe(true)
  })
})

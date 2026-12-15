import { describe, expect, it } from 'vitest'
import { alignCanvasNode } from './canvasAlignment'

const moving = { x: 0, y: 0, width: 100, height: 80 }

describe('canvas alignment', () => {
  it('snaps edges and draws a guide between the aligned nodes', () => {
    const result = alignCanvasNode(
      { ...moving, x: 297, y: 42 },
      [{ x: 300, y: 250, width: 160, height: 80 }],
      1,
    )
    expect(result.position).toEqual({ x: 300, y: 42 })
    expect(result.guides).toEqual([
      { axis: 'x', at: 300, from: 42, to: 330 },
    ])
  })

  it('aligns centers of different-sized nodes', () => {
    const result = alignCanvasNode(
      { ...moving, x: 328, y: 42 },
      [{ x: 300, y: 250, width: 160, height: 80 }],
      1,
    )
    expect(result.position.x).toBe(330)
    expect(result.guides[0]?.at).toBe(380)
  })

  it('chooses the nearest alignment rather than the first candidate', () => {
    const result = alignCanvasNode(
      { ...moving, x: 298, y: 42 },
      [
        { x: 303, y: 250, width: 160, height: 80 },
        { x: 299, y: 450, width: 160, height: 80 },
      ],
      1,
    )
    expect(result.position.x).toBe(299)
  })

  it('uses a six-screen-pixel threshold at every zoom', () => {
    const candidate = { x: 300, y: 250, width: 160, height: 80 }
    expect(alignCanvasNode({ ...moving, x: 290, y: 42 }, [candidate], 0.5).position.x).toBe(300)
    expect(alignCanvasNode({ ...moving, x: 290, y: 42 }, [candidate], 1).position.x).toBe(290)
    expect(alignCanvasNode({ ...moving, x: 296, y: 42 }, [candidate], 2).position.x).toBe(296)
  })

  it('snaps both axes and leaves empty or distant canvases unchanged', () => {
    expect(alignCanvasNode(
      { ...moving, x: 297, y: 248 },
      [{ x: 300, y: 250, width: 100, height: 80 }],
      1,
    ).position).toEqual({ x: 300, y: 250 })
    expect(alignCanvasNode(moving, [], 1)).toEqual({ position: { x: 0, y: 0 }, guides: [] })
    expect(alignCanvasNode(moving, [{ ...moving, x: 400, y: 400 }], 1).guides).toEqual([])
  })
})

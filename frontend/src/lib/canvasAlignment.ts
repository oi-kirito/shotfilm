export type AlignmentRect = {
  x: number
  y: number
  width: number
  height: number
}

export type AlignmentGuide = {
  axis: 'x' | 'y'
  at: number
  from: number
  to: number
}

export function alignCanvasNode(
  moving: AlignmentRect,
  candidates: AlignmentRect[],
  zoom: number,
) {
  const position = { x: moving.x, y: moving.y }
  const guides: AlignmentGuide[] = []
  const threshold = 6 / zoom
  for (const axis of ['x', 'y'] as const) {
    const size = axis === 'x' ? 'width' : 'height'
    const cross = axis === 'x' ? 'y' : 'x'
    const crossSize = axis === 'x' ? 'height' : 'width'
    let nearest: { delta: number; at: number; rect: AlignmentRect } | null = null
    for (const rect of candidates) {
      for (const anchor of [0, 0.5, 1]) {
        for (const targetAnchor of [0, 0.5, 1]) {
          const at = rect[axis] + rect[size] * targetAnchor
          const delta = at - (moving[axis] + moving[size] * anchor)
          if (
            Math.abs(delta) <= threshold &&
            (!nearest || Math.abs(delta) < Math.abs(nearest.delta))
          ) {
            nearest = { delta, at, rect }
          }
        }
      }
    }
    if (!nearest) continue
    position[axis] += nearest.delta
    guides.push({
      axis,
      at: nearest.at,
      from: Math.min(moving[cross], nearest.rect[cross]),
      to: Math.max(
        moving[cross] + moving[crossSize],
        nearest.rect[cross] + nearest.rect[crossSize],
      ),
    })
  }
  return { position, guides }
}

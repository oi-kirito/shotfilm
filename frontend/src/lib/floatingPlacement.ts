/**
 * 浮层定位（纯计算，不碰 DOM）：给 portal 到 body、position: fixed 的下拉用。
 *
 * · placeFloating：相对触发按钮摆主浮层。默认朝上弹，只有上方放不下、且下方更宽裕时才朝下；
 *   左右贴近屏幕边缘时自动挪回视口内。
 * · placeSide：相对主浮层摆二级浮层。默认往右展开，右边放不下就往左；上下夹在视口内。
 */

export type Rect = { top: number; left: number; right: number; bottom: number; width: number; height: number }

export type FloatingPlacement = {
  top: number
  left: number
  width: number
  maxHeight: number
  /** 主浮层：是否朝上；二级浮层：恒为 false */
  up: boolean
  /** 二级浮层：是否翻到了左边 */
  flipped?: boolean
}

export function placeFloating(
  anchor: Rect,
  width: number,
  naturalHeight: number,
  opts: { prefer?: 'up' | 'down'; gap?: number; edge?: number; align?: 'left' | 'right' } = {},
): FloatingPlacement {
  const gap = opts.gap ?? 6
  const edge = opts.edge ?? 8
  const vw = window.innerWidth
  const vh = window.innerHeight
  const w = Math.min(width, Math.max(0, vw - edge * 2))
  const spaceUp = Math.max(0, anchor.top - edge - gap)
  const spaceDown = Math.max(0, vh - anchor.bottom - edge - gap)
  const preferUp = (opts.prefer ?? 'up') === 'up'
  const up = preferUp
    ? naturalHeight <= spaceUp || spaceUp >= spaceDown
    : !(naturalHeight <= spaceDown || spaceDown >= spaceUp)
  const avail = up ? spaceUp : spaceDown
  const maxHeight = Math.max(80, Math.min(naturalHeight, avail))
  const top = up ? Math.max(edge, anchor.top - gap - maxHeight) : Math.min(anchor.bottom + gap, vh - edge - maxHeight)
  const preferredLeft = opts.align === 'right' ? anchor.right - w : anchor.left
  const left = Math.max(edge, Math.min(preferredLeft, vw - w - edge))
  return { top, left, width: w, maxHeight, up }
}

export function placeSide(
  parent: { top: number; left: number; width: number },
  rowTop: number,
  width: number,
  naturalHeight: number,
  opts: { gap?: number; edge?: number; maxHeight?: number } = {},
): FloatingPlacement {
  const gap = opts.gap ?? 4
  const edge = opts.edge ?? 8
  const vw = window.innerWidth
  const vh = window.innerHeight
  const w = Math.min(width, Math.max(0, vw - edge * 2))
  const cap = Math.min(opts.maxHeight ?? Number.POSITIVE_INFINITY, vh - edge * 2)
  const maxHeight = Math.max(80, Math.min(naturalHeight, cap))
  let left = parent.left + parent.width + gap
  let flipped = false
  if (left + w > vw - edge) {
    const leftSide = parent.left - gap - w
    if (leftSide >= edge) {
      left = leftSide
      flipped = true
    } else {
      /* 两边都放不下（窄屏）：贴右边缘，盖住一部分主浮层 */
      left = Math.max(edge, vw - edge - w)
    }
  }
  /* 二级浮层第一行与悬停的厂商行对齐（减去浮层内边距），再夹回视口 */
  let top = rowTop - 6
  if (top + maxHeight > vh - edge) top = vh - edge - maxHeight
  top = Math.max(edge, top)
  return { top, left, width: w, maxHeight, up: false, flipped }
}

export function samePlacement(a: FloatingPlacement | null, b: FloatingPlacement | null): boolean {
  if (!a || !b) return a === b
  return (
    Math.round(a.top) === Math.round(b.top) &&
    Math.round(a.left) === Math.round(b.left) &&
    Math.round(a.width) === Math.round(b.width) &&
    Math.round(a.maxHeight) === Math.round(b.maxHeight) &&
    a.up === b.up &&
    !!a.flipped === !!b.flipped
  )
}

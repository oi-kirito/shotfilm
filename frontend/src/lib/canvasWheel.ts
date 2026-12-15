/*
 * Adapted from BeefTV's MIT-era canvas-wheel behavior.
 * Source: glanderness/BeefTV @ a96baf082f478901ed558c91a80bc29dfade523c
 * License: MIT (see BeefTV LICENSE Part B)
 */
type CanvasWheelInput = Pick<
  WheelEvent,
  'deltaX' | 'deltaY' | 'deltaMode' | 'ctrlKey' | 'metaKey' | 'shiftKey'
>

type PreviousWheelIntent = {
  intent: 'pan' | 'zoom'
  at: number
}

export function canvasWheelIntent(
  event: CanvasWheelInput,
  previous: PreviousWheelIntent | null,
  now: number,
): PreviousWheelIntent['intent'] {
  if (event.ctrlKey || event.metaKey) return 'zoom'
  if (event.shiftKey || Math.abs(event.deltaX) > 0) return 'pan'
  if (previous && now - previous.at < 200) return previous.intent

  const magnitude = Math.abs(event.deltaY)
  return event.deltaMode !== 0 || (magnitude >= 40 && magnitude % 20 === 0)
    ? 'zoom'
    : 'pan'
}

export function wheelDeltaToPixels(delta: number, deltaMode: number) {
  if (deltaMode === WheelEvent.DOM_DELTA_LINE) return delta * 16
  if (deltaMode === WheelEvent.DOM_DELTA_PAGE) return delta * 800
  return delta
}

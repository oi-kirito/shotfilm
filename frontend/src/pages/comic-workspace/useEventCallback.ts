/* 原来在 ClipTimelineCard.tsx 里（打磨 5 挪出来：组件文件只导出组件，Vite 才能局部热更新）。 */
import { useCallback, useLayoutEffect, useRef } from 'react'

/** 回调引用永远不变、调用时总是最新的那一版。用来给 memo 子组件传回调，不用列一长串依赖。 */
export function useEventCallback<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const ref = useRef(fn)
  useLayoutEffect(() => {
    ref.current = fn
  })
  return useCallback((...args: A) => ref.current(...args), [])
}

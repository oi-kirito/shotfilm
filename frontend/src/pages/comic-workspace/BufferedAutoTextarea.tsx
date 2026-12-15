/* 剧本工作台 · 故事设定页「剧本原文」输入框（AutoTextarea 外面包一层缓冲）。
   原文动辄几千上万字，以前每敲一个字整个工作台都要重绘一遍，长文里打字发涩。
   现在：打字先存在这里，停 180ms 或离开输入框时再交给工作台；
   粘贴 / 大段删除（一次变化超过 20 字）和「空 ↔ 有内容」切换时立刻交上去，「开始分析」按钮的可点状态不会慢半拍。
   外部改了内容（拖入文件、AI 写故事、加载草稿）以外部为准；卸载时把没交的内容交上去。 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ComponentProps } from 'react'
import AutoTextarea from '../../components/AutoTextarea'

type BufferedAutoTextareaProps = ComponentProps<typeof AutoTextarea>

const IDLE_MS = 180
const BIG_CHANGE = 20

export default function BufferedAutoTextarea({ value, onChange, ...rest }: BufferedAutoTextareaProps) {
  const [local, setLocal] = useState(value)
  const pushedRef = useRef(value)
  const pendingRef = useRef<string | null>(null)
  const timerRef = useRef<number | null>(null)
  const onChangeRef = useRef(onChange)
  useLayoutEffect(() => {
    onChangeRef.current = onChange
  })
  const flush = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
    const next = pendingRef.current
    if (next === null) return
    pendingRef.current = null
    pushedRef.current = next
    onChangeRef.current(next)
  }, [])
  /* 外部换了内容：丢掉还没交上去的输入，以外部为准 */
  useLayoutEffect(() => {
    if (value === pushedRef.current) return
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
    pendingRef.current = null
    pushedRef.current = value
    setLocal(value)
  }, [value])
  useEffect(() => () => flush(), [flush])
  const change = useCallback((next: string) => {
    setLocal(next)
    pendingRef.current = next
    const prev = pushedRef.current
    if (Math.abs(next.length - prev.length) > BIG_CHANGE || !next.trim() !== !prev.trim()) {
      flush()
      return
    }
    if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(flush, IDLE_MS)
  }, [flush])
  return (
    /* display:contents：只为接住 textarea 的失焦事件，不参与布局 */
    <div style={{ display: 'contents' }} onBlur={flush}>
      <AutoTextarea {...rest} value={local} onChange={change} />
    </div>
  )
}

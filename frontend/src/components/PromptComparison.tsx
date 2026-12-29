import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { copyText } from '../lib/clipboard'
import { promptChanges, type PromptChange } from '../lib/promptDiff'
import { useToast } from '../lib/store'

type Draft = { title: string, text: string, detail?: ReactNode }

function ComparedText({ draft, changes, side, active }: {
  draft: Draft, changes: PromptChange[], side: 'left' | 'right', active: number
}) {
  const ref = useRef<HTMLPreElement>(null)
  useLayoutEffect(() => {
    const pre = ref.current
    if (!pre) return
    const mark = pre.querySelector<HTMLElement>('mark[aria-current="true"]')
    if (!mark) { pre.scrollTop = 0; return }
    const reveal = () => { pre.scrollTop = mark.offsetTop - pre.clientHeight / 3 }
    reveal()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(reveal)
    observer.observe(pre)
    return () => observer.disconnect()
  }, [changes, active])

  const parts: ReactNode[] = []
  let last = 0
  changes.forEach((change, index) => {
    const [start, end] = change[side]
    const value = draft.text.slice(start, end)
    parts.push(draft.text.slice(last, start),
      <mark key={index} aria-current={index === active ? 'true' : undefined}
        className={value && !value.trim() ? 'whitespace' : undefined}>{value}</mark>)
    last = end
  })
  return <pre aria-label={draft.title} ref={ref} tabIndex={0}>{parts}{draft.text.slice(last)}</pre>
}

export default function PromptComparison({ left, right, loading, same = '正文一致' }: {
  left: Draft, right: Draft, loading?: ReactNode, same?: string
}) {
  const toast = useToast()
  const changes = useMemo(() => loading ? [] : promptChanges(left.text, right.text), [left.text, right.text, loading])
  const [index, setIndex] = useState(0)
  const active = Math.min(index, changes.length - 1)
  const move = (step: number) => setIndex((active + step + changes.length) % changes.length)
  async function copy() {
    if (await copyText(right.text)) toast.ok(right.title + '已复制')
    else toast.err('请选中文字手动复制')
  }
  return <>
    {!loading && <div className="sf-prompt-diff-nav">
      <span role="status">{changes.length ? '正文差异 ' + (active + 1) + ' / ' + changes.length : same}</span>
      {changes.length > 1 && <>
        <button type="button" className="sf-btn sm" onClick={() => move(-1)}>上一处</button>
        <button type="button" className="sf-btn sm" onClick={() => move(1)}>下一处</button>
      </>}
    </div>}
    <div className="sf-prompt-review">
      <section>
        <header>{left.title}<small>{left.text.length} 字</small></header>
        {left.detail}
        {loading || <ComparedText draft={left} changes={changes} side="left" active={active} />}
      </section>
      <section>
        <header>{right.title}<small>{right.text.length} 字</small>
          <button type="button" className="sf-btn sm" disabled={!right.text} onClick={() => void copy()}>复制{right.title}</button>
        </header>
        {right.detail}
        <ComparedText draft={right} changes={changes} side="right" active={active} />
      </section>
    </div>
  </>
}

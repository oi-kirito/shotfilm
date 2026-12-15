import { useEffect, useRef } from 'react'
import type { ReactNode, RefObject } from 'react'

import { thumbUrl } from '../lib/api'
/** 要highlight的引用：资产名 + 它的定妆图（没有图就画个点） */
export type RefToken = { name: string; url?: string | null }

function esc(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function fitHeight(el: HTMLTextAreaElement) {
  const cs = getComputedStyle(el)
  const border = parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth)
  el.style.height = 'auto'
  el.style.height = `${el.scrollHeight + border}px`
}

/**
 * 把文本里的 `@资产名` 切出来包成引用块。
 *
 * 长的名字排前面：`李巨基` 和 `李巨基B` 同时存在时，短的会先把长的前缀吃掉。
 */
function splitRefs(text: string, tokens: RefToken[], mediaUrl: (u: string) => string): ReactNode[] {
  const names = tokens
    .map((t) => t.name)
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
  if (!names.length || !text) return [text]
  const re = new RegExp(`@(?:${names.map(esc).join('|')})`, 'g')
  const byName = new Map(tokens.map((t) => ['@' + t.name, t]))
  const out: ReactNode[] = []
  let last = 0
  let i = 0
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m.index > last) out.push(text.slice(last, m.index))
    const t = byName.get(m[0])
    out.push(
      <mark key={i++} className="sf-ref-token">
        {/* 胶囊里的小图只有十几像素：走缩略图，别把整张定妆图拉下来 */}
        {t?.url ? <img src={thumbUrl(mediaUrl(t.url), 64)} alt="" decoding="async" /> : <i className="sf-ref-dot" />}
        {m[0]}
      </mark>,
    )
    last = m.index + m[0].length
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}

/**
 * 随内容长高的多行输入框。
 *
 * 剧本原文这种「用户粘多长就有多长」的框，用固定 rows + overflow:auto 只会得到
 * 一条原生滚动条：内容看不全，还得在巴掌大的框里滚。这里让框跟着内容长高，
 * 滚动交给外层页面统一管 —— 框内永远不出滚动条。
 *
 * 注意：全局是 `box-sizing: border-box`，直接写 `height = scrollHeight` 会比内容
 * 矮一条边框，于是又挤出滚动条。得把上下边框补回去。
 *
 * 传了 `tokens` 时额外铺一层「高亮层」在输入框**底下**：输入框自身的字设成透明，
 * 于是文字由高亮层画出来，`@资产名` 就能显示成带缩略图的引用块 —— 纯 textarea 里
 * 做不到这件事。两层用同一套 `.sf-textarea` 盒子样式，字才不会错位。
 */
export default function AutoTextarea({
  value,
  onChange,
  placeholder,
  minRows = 4,
  className = '',
  variant = 'field',
  inputRef,
  tokens,
  mediaUrl = (u) => u,
}: {
  value: string
  onChange: (v: string) => void
  placeholder?: string
  /** 最小行数，空内容时也撑出这个高度 */
  minRows?: number
  className?: string
  /** `field` = 常规表单样式；`bare` = 只要自适应高度，不要边框/底色（生成台的大输入框用） */
  variant?: 'field' | 'bare'
  /** 外部要往光标处插字时传进来（画面描述的 @资产 快捷插入） */
  inputRef?: RefObject<HTMLTextAreaElement | null>
  /** 要在文字里高亮成引用块的资产；不给就退回普通输入框 */
  tokens?: RefToken[]
  /** 资产图是相对地址，渲染前要过一道 mediaUrl */
  mediaUrl?: (u: string) => string
}) {
  const inner = useRef<HTMLTextAreaElement | null>(null)
  const ref = inputRef ?? inner
  // 高亮层靠复用 .sf-textarea 的盒子样式对齐，bare 变体没有这层样式，不给高亮
  const hl = variant === 'field' && !!tokens && tokens.length > 0

  useEffect(() => {
    const el = ref.current
    if (el) fitHeight(el)
  }, [ref, value, minRows, hl])

  useEffect(() => {
    const el = ref.current
    if (!el || typeof ResizeObserver === 'undefined') return
    let lastWidth: number | undefined
    const observer = new ResizeObserver(([entry]) => {
      const width = entry.contentRect.width
      if (width === lastWidth) return
      lastWidth = width
      fitHeight(el)
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [ref, hl])

  const field = variant === 'field' ? 'sf-textarea' : ''
  const area = (
    <textarea
      ref={ref}
      className={`${field} sf-autoarea ${className}`.trim()}
      rows={minRows}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={placeholder}
    />
  )
  if (!hl) return area

  return (
    <div className="sf-autoarea-wrap">
      {/* 必须排在 textarea 前面：后者要盖在上面画光标和选区 */}
      <div className={`${field} sf-autoarea sf-autoarea-hl`} aria-hidden>
        {splitRefs(value, tokens, mediaUrl)}
      </div>
      {area}
    </div>
  )
}

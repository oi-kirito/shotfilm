import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { thumbUrl } from '../lib/api'
import VoicePlayButton from './VoicePlayButton'
import './asset-peek.css'
import './asset-detail-d09.css'

/* 分镜脚本左栏：单击素材卡片 = 轻量预览（不是编辑弹窗）。
   这一步的主操作是写提示词和出片，素材只需要「看一眼 / 插进提示词 / 去素材设定改」。
   点浮层外或按 Esc 关闭；浮层贴着卡片右侧出现，放不下就翻到左侧，上下夹在视口内。 */

export type AssetPeekData = {
  id: string
  name: string
  kindLabel: string
  imageUrl?: string | null
  /** 只有角色有：音色名 / 「已上传声音」/ 「未绑定音色」 */
  voiceText?: string
  /** 可试听的音频（角色配音优先，否则绑定音色的样音）；和素材卡共用全局播放器，同一时间只响一个 */
  voice?: { url: string; label: string } | null
}

type Props = {
  asset: AssetPeekData
  anchor: DOMRect
  canInsert: boolean
  insertHint?: string
  onInsert: () => void
  onEdit: () => void
  onClose: () => void
}

const WIDTH = 248
const GAP = 8
const MARGIN = 8

export default function AssetPeek({ asset, anchor, canInsert, insertHint, onInsert, onEdit, onClose }: Props) {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState(() => place(anchor, 320))

  /* 量出真实高度后再夹一次，保证 1366×768 这类小屏也不出屏 */
  useLayoutEffect(() => {
    const height = ref.current?.offsetHeight || 320
    setPos(place(anchor, height))
  }, [anchor, asset.id])

  useEffect(() => {
    function onDown(e: MouseEvent) {
      const target = e.target as Element | null
      if (!target || ref.current?.contains(target)) return
      // 点的是同一张卡片：交给卡片自己的 onClick 切换开关，这里不先关
      if (target.closest?.(`[data-peek-anchor="${asset.id}"]`)) return
      onClose()
    }
    /* 打磨17：左栏那张素材卡。Esc / 用 Tab 走出浮层时把焦点还给它（点外面关闭时不抢焦点） */
    const anchorEl = () =>
      document.querySelector<HTMLElement>(`[data-peek-anchor="${CSS.escape(asset.id)}"]`)
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        e.stopPropagation()
        const back = anchorEl()
        onClose()
        back?.focus()
        return
      }
      /* 浮层挂在 body 最后：在第一个 / 最后一个按钮上再按 Tab 往外走，就收起浮层、焦点回素材卡，不让焦点跑到页面外 */
      const box = ref.current
      if (e.key === 'Tab' && box && box.contains(document.activeElement)) {
        const list = Array.from(box.querySelectorAll<HTMLElement>('button:not(:disabled)'))
        const edge = e.shiftKey ? list[0] : list[list.length - 1]
        if (edge && document.activeElement === edge) {
          e.preventDefault()
          const back = anchorEl()
          onClose()
          back?.focus()
        }
      }
    }
    /* 卡片列表滚走了，浮层就不再贴着卡片：关掉（浮层自己内部滚动不算） */
    function onScroll(e: Event) {
      const target = e.target as Node | null
      if (target && ref.current?.contains(target)) return
      onClose()
    }
    /* 打磨17：用键盘（Tab 到卡片再按 Enter / 空格）打开的，焦点直接进浮层第一个能点的按钮；鼠标点开的不动焦点 */
    const opener = anchorEl()
    let byKeyboard = false
    try {
      byKeyboard = !!opener && document.activeElement === opener && opener.matches(':focus-visible')
    } catch {
      byKeyboard = false
    }
    if (byKeyboard) ref.current?.querySelector<HTMLElement>('button:not(:disabled)')?.focus({ preventScroll: true })
    document.addEventListener('mousedown', onDown, true)
    document.addEventListener('keydown', onKey, true)
    document.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onClose)
    return () => {
      document.removeEventListener('mousedown', onDown, true)
      document.removeEventListener('keydown', onKey, true)
      document.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onClose)
    }
  }, [asset.id, onClose])

  return createPortal(
    <div
      ref={ref}
      className="sh-peek"
      role="dialog"
      aria-label={`素材预览：${asset.name}`}
      /* 11-26 打磨16：滚轮别冒泡到工作台（会滚动整页并把浮层关掉） */
      onWheel={(e) => e.stopPropagation()}
      style={{ left: pos.left, top: pos.top, '--peek-origin': pos.origin } as CSSProperties}
    >
      <div className="sh-peek-media">
        {asset.imageUrl ? (
          <img src={thumbUrl(asset.imageUrl, 480)} alt={asset.name} decoding="async" />
        ) : (
          <div className="sh-peek-empty"><i aria-hidden="true">◇</i>还没有图<small>靠文字描述锁定</small></div>
        )}
        {asset.voice ? (
          <VoicePlayButton url={asset.voice.url} label={asset.voice.label} size="md" className="sh-peek-vplay" />
        ) : null}
      </div>
      <div className="sh-peek-head">
        <b title={asset.name}>{asset.name}</b>
        <span className="sh-peek-kind">{asset.kindLabel}</span>
      </div>
      {asset.voiceText ? (
        <div className="sh-peek-voice">
          <span title={asset.voiceText}>♪ {asset.voiceText}</span>
        </div>
      ) : null}
      <div className="sh-peek-actions">
        <button
          type="button"
          className="primary"
          disabled={!canInsert}
          title={canInsert ? '在提示词末尾插入这个素材的 @ 引用（也可以直接把卡片拖进提示词）' : insertHint}
          onClick={onInsert}
        >
          插入到提示词
        </button>
        <button type="button" onClick={onEdit}>去素材设定编辑 ›</button>
      </div>
      {/* 灰按钮的悬停提示很多浏览器不显示：点不了的原因直接写出来 */}
      {!canInsert && insertHint ? <div className="sh-peek-why">{insertHint}</div> : null}
    </div>,
    document.body,
  )
}

function place(anchor: DOMRect, height: number) {
  const vw = window.innerWidth
  const vh = window.innerHeight
  let left = anchor.right + GAP
  let origin = 'left top'
  if (left + WIDTH > vw - MARGIN) {
    left = Math.max(MARGIN, anchor.left - GAP - WIDTH)
    origin = 'right top'
  }
  /* 两侧都放不下（窄屏）：至少保证整块浮层在视口内，不溢出右缘 */
  left = Math.max(MARGIN, Math.min(left, vw - MARGIN - WIDTH))
  const maxTop = Math.max(MARGIN, vh - MARGIN - Math.min(height, vh - MARGIN * 2))
  const top = Math.min(Math.max(MARGIN, anchor.top), maxTop)
  return { left, top, origin }
}

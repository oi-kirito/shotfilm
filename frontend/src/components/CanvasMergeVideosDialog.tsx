import { useEffect, useRef, useState, type DragEvent } from 'react'
import { ArrowDown, ArrowUp, Film, GripVertical, X } from 'lucide-react'
import Modal from './Modal'
import { videoUrl } from '../lib/api'
import '../styles/canvas-asset-picker.css'

/**
 * 画布「合并视频」：确认拼接顺序（默认按画布从左到右、同一列从上到下），
 * 可以拖动或用上下箭头调整，实时显示总时长。只负责排序，提交和落节点在画布页里做。
 */

export type MergeClip = {
  nodeId: string
  assetId: string
  url: string
  name: string
  /** 已知时长（秒），不知道就让弹窗自己读视频元数据 */
  duration?: number
  width?: number
  height?: number
}

function formatSeconds(value: number) {
  if (!Number.isFinite(value) || value <= 0) return '—'
  const minutes = Math.floor(value / 60)
  const seconds = value - minutes * 60
  return minutes ? `${minutes} 分 ${seconds.toFixed(1)} 秒` : `${seconds.toFixed(1)} 秒`
}

export default function CanvasMergeVideosDialog({
  clips: initial,
  busy,
  onClose,
  onConfirm,
}: {
  clips: MergeClip[]
  busy: boolean
  onClose: () => void
  onConfirm: (clips: MergeClip[]) => void
}) {
  const [clips, setClips] = useState(initial)
  const [durations, setDurations] = useState<Record<string, number>>(() =>
    Object.fromEntries(initial.filter((clip) => clip.duration).map((clip) => [clip.nodeId, Number(clip.duration)])),
  )
  const [sizes, setSizes] = useState<Record<string, string>>(() =>
    Object.fromEntries(initial.filter((clip) => clip.width && clip.height).map((clip) => [clip.nodeId, `${clip.width}×${clip.height}`])),
  )
  const [dragging, setDragging] = useState<string | null>(null)
  const [over, setOver] = useState<{ id: string; after: boolean } | null>(null)
  const listRef = useRef<HTMLOListElement | null>(null)

  /* 拖动结束（包括拖到弹窗外松手）时清掉状态 */
  useEffect(() => {
    if (!dragging) return
    const clear = () => {
      setDragging(null)
      setOver(null)
    }
    window.addEventListener('dragend', clear)
    window.addEventListener('drop', clear)
    return () => {
      window.removeEventListener('dragend', clear)
      window.removeEventListener('drop', clear)
    }
  }, [dragging])

  function move(from: number, to: number) {
    setClips((current) => {
      if (to < 0 || to >= current.length || from === to) return current
      const next = [...current]
      const [item] = next.splice(from, 1)
      next.splice(to, 0, item)
      return next
    })
  }

  function moveWithFocus(index: number, delta: number) {
    move(index, index + delta)
    /* 键盘调整后焦点跟着这一行走，可以连续按 */
    window.requestAnimationFrame(() => {
      const row = listRef.current?.children[index + delta]
      const target =
        row?.querySelector<HTMLButtonElement>(delta < 0 ? '[data-move="up"]:not(:disabled)' : '[data-move="down"]:not(:disabled)') ||
        row?.querySelector<HTMLButtonElement>('[data-move]:not(:disabled)')
      target?.focus({ preventScroll: true })
    })
  }

  function onDragOver(event: DragEvent<HTMLLIElement>, id: string) {
    if (!dragging) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'move'
    const rect = event.currentTarget.getBoundingClientRect()
    const after = event.clientY > rect.top + rect.height / 2
    setOver((current) => (current?.id === id && current.after === after ? current : { id, after }))
  }

  function onDrop(event: DragEvent<HTMLLIElement>) {
    event.preventDefault()
    if (!dragging || !over) return
    const from = clips.findIndex((clip) => clip.nodeId === dragging)
    let to = clips.findIndex((clip) => clip.nodeId === over.id) + (over.after ? 1 : 0)
    if (from < to) to -= 1
    move(from, to)
    setDragging(null)
    setOver(null)
  }

  const known = clips.map((clip) => durations[clip.nodeId] || 0)
  const total = known.reduce((sum, value) => sum + value, 0)
  const pending = known.some((value) => !value)
  const firstSize = sizes[clips[0]?.nodeId || '']
  const mixed = new Set(clips.map((clip) => sizes[clip.nodeId]).filter(Boolean)).size > 1

  return (
    <Modal
      open
      title={`合并视频 · ${clips.length} 段`}
      sub="按下面的顺序首尾拼接成一条新视频，原视频保持不变"
      width={620}
      onClose={busy ? () => undefined : onClose}
      footer={
        <div className="sh-mvd-foot">
          <span className="sh-mvd-total" aria-live="polite">
            总时长 <b>{pending && !total ? '读取中…' : `${formatSeconds(total)}${pending ? ' 起' : ''}`}</b>
          </span>
          <div className="sf-grow" />
          <button type="button" className="sf-btn" onClick={onClose} disabled={busy}>取消</button>
          <button type="button" className="sf-btn primary" onClick={() => onConfirm(clips)} disabled={busy || clips.length < 2}>
            {busy ? <span className="sf-spin" /> : null}
            {busy ? '正在提交…' : `开始合并`}
          </button>
        </div>
      }
    >
      <div className="sh-mvd">
        <p className="sh-mvd-hint">
          拖动左边的把手，或点右边的 ↑ ↓ 调整顺序。{mixed && firstSize ? `各段尺寸不一致，会统一成第一段的 ${firstSize}（等比缩放、留黑边）。` : '尺寸、帧率不一致时统一到第一段的规格。'}没有声音的片段自动补静音。
        </p>
        <ol ref={listRef} className="sh-mvd-list">
          {clips.map((clip, index) => (
            <li
              key={clip.nodeId}
              className={[
                'sh-mvd-row',
                dragging === clip.nodeId ? 'is-dragging' : '',
                over?.id === clip.nodeId ? (over.after ? 'drop-after' : 'drop-before') : '',
              ].filter(Boolean).join(' ')}
              draggable={!busy}
              onDragStart={(event) => {
                event.dataTransfer.effectAllowed = 'move'
                event.dataTransfer.setData('text/plain', clip.nodeId)
                setDragging(clip.nodeId)
              }}
              onDragOver={(event) => onDragOver(event, clip.nodeId)}
              onDrop={onDrop}
            >
              <span className="sh-mvd-grip" aria-hidden="true"><GripVertical size={15} /></span>
              <span className="sh-mvd-index">{index + 1}</span>
              <span className="sh-mvd-thumb">
                <video
                  src={`${videoUrl(clip.url)}#t=0.3`}
                  muted
                  playsInline
                  preload="metadata"
                  onLoadedMetadata={(event) => {
                    const video = event.currentTarget
                    if (Number.isFinite(video.duration) && video.duration > 0) {
                      setDurations((current) => (current[clip.nodeId] ? current : { ...current, [clip.nodeId]: video.duration }))
                    }
                    if (video.videoWidth && video.videoHeight) {
                      setSizes((current) => (current[clip.nodeId] ? current : { ...current, [clip.nodeId]: `${video.videoWidth}×${video.videoHeight}` }))
                    }
                  }}
                />
                <Film size={12} className="sh-mvd-thumb-icon" />
              </span>
              <span className="sh-mvd-name">
                <b title={clip.name}>{clip.name}</b>
                <small>{[formatSeconds(durations[clip.nodeId] || 0), sizes[clip.nodeId]].filter((part) => part && part !== '—').join(' · ') || '读取中…'}</small>
              </span>
              <span className="sh-mvd-actions">
                <button type="button" data-move="up" aria-label={`把「${clip.name}」上移`} title="上移" disabled={busy || index === 0} onClick={() => moveWithFocus(index, -1)}>
                  <ArrowUp size={14} />
                </button>
                <button type="button" data-move="down" aria-label={`把「${clip.name}」下移`} title="下移" disabled={busy || index === clips.length - 1} onClick={() => moveWithFocus(index, 1)}>
                  <ArrowDown size={14} />
                </button>
                <button
                  type="button"
                  aria-label={`不合并「${clip.name}」`}
                  title={clips.length <= 2 ? '至少保留两段' : '这段不参与合并'}
                  disabled={busy || clips.length <= 2}
                  onClick={() => setClips((current) => current.filter((item) => item.nodeId !== clip.nodeId))}
                >
                  <X size={14} />
                </button>
              </span>
            </li>
          ))}
        </ol>
      </div>
    </Modal>
  )
}

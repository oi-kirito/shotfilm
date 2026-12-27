import { useEffect, type MouseEvent } from 'react'
import { stopVoice, toggleVoice, useVoicePlaying } from '../lib/voicePlayer'
import { useToast } from '../lib/store'
import { IconPlay } from './Icons'

/**
 * 图片上的小圆形试听按钮（素材卡 / 详情大图 / 画布节点共用）。
 * 点击只播放 / 暂停，不冒泡到卡片（不会打开或选中卡片）。
 */
export default function VoicePlayButton({
  url,
  label,
  className = '',
  size = 'sm',
  stopOnUnmount = false,
}: {
  url: string
  label: string
  className?: string
  size?: 'sm' | 'md'
  stopOnUnmount?: boolean
}) {
  const playing = useVoicePlaying(url)
  useEffect(() => {
    if (stopOnUnmount) return () => stopVoice(url)
  }, [url, stopOnUnmount])
  const toast = useToast()
  const title = playing ? `暂停：${label}` : `试听声音：${label}`

  function onClick(e: MouseEvent<HTMLButtonElement>) {
    e.stopPropagation()
    e.preventDefault()
    toggleVoice(url).catch((err: unknown) => {
      toast.err(`试听失败：${/[\u4e00-\u9fff]/.test((err as Error)?.message || '') ? (err as Error).message : '这段音频放不出来（文件可能被删了，或者浏览器不支持这个格式）'}`)
    })
  }

  return (
    <button
      type="button"
      className={`sf-vplay ${size}${playing ? ' on' : ''}${className ? ` ${className}` : ''}`}
      title={title}
      aria-label={title}
      aria-pressed={playing}
      onClick={onClick}
      onKeyDown={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
    >
      {playing ? (
        <span className="sf-vplay-pause" aria-hidden="true">
          <i />
          <i />
        </span>
      ) : (
        <IconPlay size={size === 'md' ? 12 : 10} />
      )}
      {playing ? <span className="sf-vplay-ring" aria-hidden="true" /> : null}
    </button>
  )
}

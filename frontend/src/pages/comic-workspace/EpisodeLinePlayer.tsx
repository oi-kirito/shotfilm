import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { videoUrl } from '../../lib/api'
import { cueLabels, type ShotLine } from '../../lib/shotSpeech'
import { useShotLoop, type LoopRange } from '../../lib/useShotLoop'

export type LineTake = LoopRange & {
  id: string; url: string; stale: boolean; lines: (ShotLine & { match: boolean })[]
}

export default function EpisodeLinePlayer({ takes, position, missing, onPick }: {
  takes: LineTake[]; position: number; missing: number; onPick: (id: string) => void
}) {
  const video = useRef<HTMLVideoElement>(null)
  const [slow, setSlow] = useState(false)
  const [failed, setFailed] = useState('')
  const { start, end, url, label, lines, stale, id } = takes[position]
  const key = id + '/' + url
  const error = failed === key
  const fail = useCallback(() => setFailed(key), [key])
  // 后台刷新本集状态不应打断复看。只在切镜、更换成片或重试时重新定位。
  const range = useMemo(() => ({ start, end, label }), [start, end, label])
  useShotLoop(video, error ? null : range, fail)
  useEffect(() => {
    if (video.current) video.current.playbackRate = slow ? 0.5 : 1
  }, [slow])

  function move(next: number) {
    setFailed('')
    onPick(takes[next].id)
  }

  return (
    <div className="sh-line-player">
      <div className="sh-voice-meta">
        <button type="button" autoFocus onClick={() => onPick('')}><ChevronLeft size={14} />返回台词本</button>
        <strong aria-live="polite">{label}</strong>
        <span>{position + 1} / {takes.length}</span>
      </div>
      {error ? <div role="alert">这镜暂时无法复看
        <button type="button" onClick={() => setFailed('')}>重试</button>
      </div> : (
        <video controls playsInline ref={video} aria-label="对词视频" key={url} src={videoUrl(url)}
          onLoadedMetadata={e => { e.currentTarget.playbackRate = slow ? 0.5 : 1 }}
          onError={fail} onSeeking={e => {
            const v = e.currentTarget
            if (v.duration > start && (v.currentTime < start - 0.03 || v.currentTime > end)) v.currentTime = start
          }} />
      )}
      <div className="sh-voice-meta">
        <button type="button" disabled={!position} onClick={() => move(position - 1)}><ChevronLeft size={14} />上一镜</button>
        <button type="button" aria-pressed={slow} aria-label="半速对词" onClick={() => setSlow(!slow)}>0.5×</button>
        <button type="button" disabled={position + 1 === takes.length} onClick={() => move(position + 1)}>下一镜<ChevronRight size={14} /></button>
        <span>计划 {start.toFixed(1)}–{end.toFixed(1)} 秒</span>
      </div>
      <div key={id} className="sh-line-turns">
        {stale && <p className="sh-line-stale">成片已过期，台词和画面可能不同步</p>}
        {lines.map((line, i) => (
          <div className="sh-voice-line" key={i} data-match={line.match}>
            <span data-kind={line.kind}>{cueLabels[line.kind]}</span>
            <div><b>{line.speaker}</b><p>{line.text}</p></div>
          </div>
        ))}
        {missing > 0 && <small>{missing} 镜暂无成片或时间信息，已跳过</small>}
      </div>
    </div>
  )
}

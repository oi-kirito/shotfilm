import { useEffect, useLayoutEffect, useState } from 'react'
import { ChevronLeft, ChevronRight, Repeat2 } from 'lucide-react'
import { IconPause, IconPlay, IconVolume, IconVolumeOff } from '../../components/Icons'
import Modal from '../../components/Modal'
import { videoUrl } from '../../lib/api'
import { useClipPair } from './ClipPair'

type Take = { number: number; url: string; stale: boolean; name?: string; scene?: string }
type Cut = { before: Take; after: Take }
type Props = { cut: Cut; cuts: Cut[]; onChoose: (number: number) => void; onClose: () => void; onLocate?: (number: number) => void }

const label = (take: Take) => String(take.number).padStart(2, '0')
const title = (take: Take) => take.name || '片段 ' + label(take)

export default function ClipCutDialog({ cut, cuts, onChoose, onClose, onLocate }: Props) {
  const [attempt, setAttempt] = useState(0)
  const [muted, setMuted] = useState(false)
  const [slow, setSlow] = useState(false)
  const [loop, setLoop] = useState(false)
  const index = cuts.findIndex(c => c.before.number === cut.before.number)
  return (
    <Modal open width={1150} title="接戏对照" onClose={onClose}>
      <div className="sh-compare">
        <div className="sh-compare-tools sh-cut-nav">
          {cuts.length > 1 && <button type="button" aria-label="上一个切点" title="上一个切点"
            disabled={index <= 0} onClick={() => onChoose(cuts[index - 1].before.number)}><ChevronLeft size={16} /></button>}
          <select aria-label="选择切点" value={cut.before.number} onChange={e => onChoose(Number(e.target.value))}>
            {cuts.map(({ before, after }) => (
              <option key={before.number} value={before.number}>{before.name
                ? label(before) + ' ' + before.name + ' → ' + label(after) + ' ' + after.name
                : '片段 ' + label(before) + ' → ' + label(after)}</option>
            ))}
          </select>
          {cuts.length > 1 && <button type="button" aria-label="下一个切点" title="下一个切点"
            disabled={index >= cuts.length - 1} onClick={() => onChoose(cuts[index + 1].before.number)}><ChevronRight size={16} /></button>}
          <span className="sh-compare-status">拖动进度条，检查切点前后的动作和视线</span>
        </div>
        <CutPair key={cut.before.number + '|' + cut.before.url + '|' + cut.after.url + '|' + attempt}
          {...cut} onLocate={onLocate} retry={() => setAttempt(n => n + 1)} loop={loop} setLoop={setLoop}
          slow={slow} setSlow={setSlow} muted={muted} setMuted={setMuted} />
      </div>
    </Modal>
  )
}

function CutPair({ before, after, retry, slow, setSlow, muted, setMuted, loop, setLoop, onLocate }: Cut & {
  loop: boolean; setLoop: (loop: boolean) => void
  slow: boolean; setSlow: (slow: boolean) => void
  muted: boolean; setMuted: (muted: boolean) => void
  retry: () => void
  onLocate?: Props['onLocate']
}) {
  const { a: left, b: right, durations, playing, setPlaying, pause, setError, ready, mediaEvents, status } =
    useClipPair(title(before), title(after))
  const [position, setPosition] = useState(0)
  const [tailReady, setTailReady] = useState(false)
  const start = -Math.min(2, durations[0]), end = Math.min(2, durations[1])

  function loadTail() {
    const first = left.current!
    if (Number.isFinite(first.duration)) first.currentTime = Math.max(0, first.duration - 0.001)
  }
  useLayoutEffect(loadTail, [])

  function seek(time: number) {
    const a = left.current!, b = right.current!
    pause()
    // 0 表示切点，两边都停在最靠近切点的画面。
    const tail = Math.max(0, a.duration + Math.min(-0.001, time))
    if (a.currentTime !== tail) a.currentTime = tail
    if (b.currentTime !== Math.max(0, time)) b.currentTime = Math.max(0, time)
    setPosition(time)
  }

  function play(video: HTMLVideoElement) {
    setPlaying(true)
    video.playbackRate = slow ? 0.5 : 1
    video.play().catch(err => {
      if (err.name === 'AbortError') return
      pause()
      setError('无法播放视频')
    })
  }

  function resume() {
    const from = position === 0 || position >= end ? start : position
    seek(from)
    play(from < 0 ? left.current! : right.current!)
  }

  useEffect(() => {
    if (!playing) return
    const a = left.current!, b = right.current!
    let frame: number
    function tick() {
      if (b.ended || b.currentTime >= end) {
        if (!loop) return seek(end)
        seek(start)
        play(a)
      } else {
        setPosition(a.paused ? b.currentTime : a.currentTime - a.duration)
      }
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [playing, start, end, loop, slow])

  return (
    <>
      <div className="sh-compare-pair">
        {[before, after].map((take, i) => (
          <div key={i} className="sh-compare-take" data-active={playing && (i === 0 ? position < 0 : position >= 0)}>
            <div className="sh-compare-label">
              <strong>{take.name ? label(take) : title(take)} · {i === 0 ? '结尾' : '开头'}</strong>
              <span title={[take.name, take.scene].filter(Boolean).join(' · ')}>
                {[take.stale && '成片已过期', take.name, take.scene].filter(Boolean).join(' · ')}
              </span>
              {ready && (i !== 0 || tailReady) && <small>{i === 0
                ? position < -0.005 ? '结束前 ' + (-position).toFixed(2) + ' 秒' : '尾帧'
                : position > 0.005 ? '开始后 ' + position.toFixed(2) + ' 秒' : '首帧'}</small>}
              {onLocate && <button type="button" aria-label={'定位' + title(take)}
                onClick={() => onLocate(take.number)}>定位</button>}
            </div>
            <video ref={i === 0 ? left : right} muted={muted} playsInline preload="auto" src={videoUrl(take.url)}
              aria-label={i === 0 ? '上一段结尾' : '下一段开头'} {...mediaEvents}
              style={i === 0 && !tailReady ? { visibility: 'hidden' } : undefined}
              onLoadedMetadata={i === 0 ? loadTail : undefined}
              onSeeked={i === 0 && !tailReady ? e => {
                if (e.currentTarget.duration - e.currentTarget.currentTime < 0.05) setTailReady(true)
              } : undefined}
              onEnded={() => { if (!i && playing) play(right.current!) }} />
          </div>
        ))}
      </div>
      {status(retry)}
      <div className="sh-compare-track">
        <button type="button" className="sh-compare-play" aria-label={playing ? '暂停衔接' : '播放衔接'}
          disabled={!ready} onClick={playing ? pause : resume}>
          {playing ? <IconPause /> : <IconPlay />}
        </button>
        <input type="range" aria-label="切点前后" min={start} max={end} step="0.01" value={position}
          disabled={!ready} onChange={e => seek(e.target.valueAsNumber)} />
        <button type="button" onClick={() => seek(0)} disabled={!ready}>回到切点</button>
      </div>
      <div className="sh-compare-tools sh-cut-actions">
        <div role="group" aria-label="微调切点">
          <button type="button" disabled={!ready || position <= start} onClick={() => seek(Math.max(start, position - 0.1))}>−0.1 秒</button>
          <button type="button" disabled={!ready || position >= end} onClick={() => seek(Math.min(end, position + 0.1))}>+0.1 秒</button>
          <button type="button" aria-label="半速播放" aria-pressed={slow} onClick={() => {
            left.current!.playbackRate = right.current!.playbackRate = slow ? 1 : 0.5
            setSlow(!slow)
          }}>0.5×</button>
          <button type="button" aria-label="循环切点" title={loop ? '取消循环' : '循环播放切点前后各两秒'}
            aria-pressed={loop} onClick={() => setLoop(!loop)}><Repeat2 size={16} /></button>
        </div>
        <button type="button" aria-label="静音" aria-pressed={muted} onClick={() => setMuted(!muted)}>
          {muted ? <IconVolumeOff size={14} /> : <IconVolume size={14} />}<span>静音</span>
        </button>
      </div>
    </>
  )
}

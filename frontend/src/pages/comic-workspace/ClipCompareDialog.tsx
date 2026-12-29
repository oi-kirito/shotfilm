import { useEffect, useMemo, useRef, useState } from 'react'
import { Flag, Repeat2 } from 'lucide-react'
import { IconPause, IconPlay, IconVolume, IconVolumeOff } from '../../components/Icons'
import Modal from '../../components/Modal'
import { videoUrl } from '../../lib/api'
import { useAuth } from '../../lib/store'
import type { ClipRenderVersion } from '../../lib/types'
import { useClipPair } from './ClipPair'
import { markKey, readMarks, stamp } from './clipMarks'

export type CanvasTake = { id: string; projectId: string; clipId: string; label: string; video_url: string; prompt?: string; stale: boolean }

type Props = { onClose: () => void } & ({
  videos: [CanvasTake, CanvasTake]
  onLocate: (id: string) => void
} | {
  projectId: string
  clipId: string
  current: ClipRenderVersion
  history: ClipRenderVersion
  versions: ClipRenderVersion[]
  clipNumber?: number
  onChoose: (id: string) => void
  onPreview: () => void
})

type Resume = { seconds: number; prompts: boolean; version?: string }

export default function ClipCompareDialog(props: Props) {
  // 只有同一对画布视频或同一条当前成片的重试、换版才共用查看位置。
  const source = 'videos' in props ? props.videos.map(v => [v.projectId, v.id, v.video_url])
    : [props.projectId, props.clipId, props.current.video_url]
  return <Comparison key={JSON.stringify(source)} {...props} />
}

function Comparison(props: Props) {
  const title = 'videos' in props ? '视频对照' : '成片对比 · 片段 ' + String(props.clipNumber).padStart(2, '0')
  const key = 'videos' in props ? 'canvas' : props.history.id
  const [attempt, setAttempt] = useState(0)
  const [resume, setResume] = useState<Resume>()
  const [audio, setAudio] = useState(0)
  const [slow, setSlow] = useState(false)
  function reload(point: Resume) {
    setResume(point)
    if (point.version && !('videos' in props)) props.onChoose(point.version)
    else setAttempt(n => n + 1)
  }
  return (
    <Modal open width={1150} title={title} onClose={props.onClose}>
      <TakePair {...props} key={key + '|' + attempt} resume={resume} reload={reload}
        audio={audio} setAudio={setAudio} slow={slow} setSlow={setSlow} />
    </Modal>
  )
}

function TakePair(props: Props & {
  audio: number; setAudio: (index: number) => void
  slow: boolean; setSlow: (slow: boolean) => void
  resume?: Resume
  reload: (point: Resume) => void
}) {
  const { audio, setAudio, slow, setSlow, resume, reload } = props
  const canvas = 'videos' in props
  const [current, history] = canvas ? props.videos : [props.current, props.history]
  const names = canvas ? ['视频 A', '视频 B'] : ['当前版', '历史版']
  const [left, right] = canvas ? props.videos : [props, props]
  const { a, b, durations, ready, pause, setError, playing, setPlaying, mediaEvents, status } = useClipPair(names[0], names[1])
  const [position, setPosition] = useState(0)
  const prompts = useRef<HTMLDetailsElement>(null)
  const track = useRef<HTMLInputElement>(null)
  const pending = useRef(resume)
  const duration = Math.min(...durations)
  const { user } = useAuth()
  const marks = useMemo(() => [history.video_url, current.video_url].flatMap((url, i) => {
    const { projectId, clipId } = i ? left : right
    return url ? readMarks(markKey(user?.id, projectId, clipId, url)).map(m => ({ ...m, take: names[1 - i] })) : []
  }).sort((a, b) => a.at - b.at), [user?.id, left.projectId, left.clipId, right.projectId, right.clipId,
    history.video_url, current.video_url, canvas])
  const [selected, setSelected] = useState(-1)
  const mark = marks[selected]
  const [looping, setLooping] = useState(false)
  const start = looping && mark ? Math.max(0, mark.at / 100 - 1) : 0
  const end = looping && mark ? Math.min(duration, mark.at / 100 + 1) : duration

  function seek(time: number, keepLoop = false) {
    if (!a.current || !b.current || !duration) return
    if (!keepLoop) setLooping(false)
    pause()
    const next = Math.max(0, Math.min(time, duration))
    if (a.current.currentTime !== next) a.current.currentTime = next
    if (b.current.currentTime !== next) b.current.currentTime = next
    setPosition(next)
  }

  function changePair(version?: string) {
    // 加载失败后浏览器可能已把 currentTime 清零，使用上一次同步成功的位置。
    const seconds = pending.current?.seconds ?? position
    reload({ seconds, prompts: prompts.current?.open ?? false, version })
  }

  useEffect(() => {
    const point = pending.current
    if (!ready || !point) return
    pending.current = undefined
    // 两边均已解码后只还原一次，较短版本止于共同终点。换版不沿用原标记和循环。
    seek(point.seconds)
    if (!point.version && document.activeElement === document.body) track.current?.focus()
  }, [ready])

  function play(from?: number) {
    const left = a.current, right = b.current
    if (!left || !right || !ready) return
    if (from !== undefined || left.currentTime >= end - 0.01) left.currentTime = from ?? start
    if (right.currentTime !== left.currentTime) right.currentTime = left.currentTime
    left.playbackRate = right.playbackRate = slow ? 0.5 : 1
    setPlaying(true)
    Promise.all([left.play(), right.play()]).catch((err) => {
      if (err.name === 'AbortError') return
      pause()
      setError('无法同步播放')
    })
  }

  // 只用一条时间轴。遇到缓冲先停住两边，避免把网络延迟看成口型偏差。
  useEffect(() => {
    if (!playing) return
    const left = a.current!, right = b.current!
    const [clock, follower] = audio === 1 ? [right, left] : [left, right]
    let frame: number
    function sync() {
      if (left.ended || right.ended || clock.currentTime >= end) {
        if (!looping) return seek(duration)
        play(start)
      }
      if (!clock.seeking && !follower.seeking && Math.abs(clock.currentTime - follower.currentTime) > 0.05) {
        follower.currentTime = clock.currentTime
      }
      setPosition(Math.round(clock.currentTime * 10) / 10)
      frame = requestAnimationFrame(sync)
    }
    frame = requestAnimationFrame(sync)
    return () => cancelAnimationFrame(frame)
  }, [playing, duration, audio, looping, start, end, slow])

  return (
    <div className="sh-compare sh-take-comparison">
      <div className="sh-compare-pair">
        {[current, history].map((take, i) => {
          const name = names[i]
          const label = canvas ? props.videos[i].label : (i ? props.history : props.current).model_label
          return (
            <div key={i} className="sh-compare-take">
              <div className="sh-compare-label">
                {canvas ? <strong>{name}</strong> : i === 0 ? <strong>当前版 V{String(props.versions.length).padStart(2, '0')}</strong> : (
                  <select aria-label="对比历史版本" value={history.id!} autoFocus={!!resume?.version}
                    onChange={e => changePair(e.target.value)}>
                    {props.versions.map((v, index) => v.id && v.video_url !== current.video_url && (
                      <option key={v.id} value={v.id}>历史版 V{String(props.versions.length - index).padStart(2, '0')}</option>
                    ))}
                  </select>
                )}
                <span title={label}>{canvas && props.videos[i].stale && '旧版 · '}{label}</span>
                {durations[i] > 0 && <small>{durations[i].toFixed(1)} 秒</small>}
                {canvas && <button type="button" aria-label={'定位' + name} title={'定位 ' + label}
                  onClick={() => props.onLocate(props.videos[i].id)}>定位</button>}
              </div>
              <video ref={i === 0 ? a : b} aria-label={name} src={videoUrl(take.video_url)}
                playsInline preload="auto" muted={audio !== i}
                {...mediaEvents} onEnded={e => {
                  if (!playing || !e.currentTarget.ended) return
                  if (looping) play(start)
                  else seek(duration)
                }} />
            </div>
          )
        })}
      </div>
      {status(() => changePair())}
      <div className="sh-compare-track">
        <button type="button" className="sh-compare-play" aria-label={playing ? '同步暂停' : '同步播放'}
          disabled={!ready} onClick={() => playing ? seek(a.current!.currentTime, true) : play()}>
          {playing ? <IconPause /> : <IconPlay />}
        </button>
        <input ref={track} type="range" aria-label="同步进度" min={0} max={duration} step={0.1} value={position}
          disabled={!ready} onChange={e => seek(e.target.valueAsNumber)} />
        <span>
          {ready && Math.abs(durations[0] - durations[1]) > 0.05 &&
            <small title="两版时长不同，同步播放到较短版本结束">共同范围</small>}
          {position.toFixed(1)} / {duration.toFixed(1)} 秒
        </span>
      </div>
      {!!marks.length && (
        <div className="sh-compare-marks" role="region" aria-label="审片标记对照">
          <div className="sh-compare-points">
            <strong><Flag size={13} />审片标记 · {marks.length}</strong>
            {marks.map((m, i) => {
              const outside = ready && m.at / 100 > duration
              const label = m.take + ' ' + stamp(m.at) + ' ' + m.kind
              return <button type="button" key={i} aria-label={label} aria-pressed={selected === i}
                disabled={!ready || outside} title={m.note || label}
                onClick={() => { setSelected(i); seek(m.at / 100) }}>
                <span>{m.take}</span>{stamp(m.at)} {m.kind}{outside && ' · 超出共同范围'}
              </button>
            })}
          </div>
          {mark && <div className="sh-compare-note">
            <span>{mark.note || mark.take + ' · ' + mark.kind + ' · ' + stamp(mark.at)}</span>
            <button type="button" aria-pressed={looping} aria-label="循环标记前后各一秒" disabled={!ready}
              onClick={() => {
                if (looping) return seek(mark.at / 100)
                setLooping(true)
                play(Math.max(0, mark.at / 100 - 1))
              }}><Repeat2 size={14} />{looping ? '结束循环' : '循环 ±1 秒'}</button>
          </div>}
        </div>
      )}
      <div className="sh-compare-tools">
        <div role="group" aria-label="微调进度">
          <button type="button" disabled={!ready || position <= 0} onClick={() => seek(position - 0.1)}>−0.1 秒</button>
          <button type="button" disabled={!ready || position >= duration} onClick={() => seek(position + 0.1)}>+0.1 秒</button>
          <button type="button" aria-label="半速播放" aria-pressed={slow} onClick={() => {
            if (a.current && b.current) a.current.playbackRate = b.current.playbackRate = slow ? 1 : 0.5
            setSlow(!slow)
          }}>0.5×</button>
        </div>
        <div role="group" aria-label="选择声音">
          {(canvas ? ['听 A', '听 B', '静音'] : ['听当前版', '听历史版', '静音']).map((label, i) => (
            <button type="button" key={label} aria-pressed={audio === i} onClick={() => setAudio(i)}>
              {i === 2 ? <IconVolumeOff size={14} /> : <IconVolume size={14} />}{label}
            </button>
          ))}
        </div>
        {!canvas && <button type="button" onClick={props.onPreview} title="回到工作台预览，不更换当前成片">单独预览历史版</button>}
      </div>
      {(current.prompt || history.prompt) && (
        <details ref={prompts} open={resume?.prompts}>
          <summary>对照提示词</summary>
          <div className="sh-compare-pair">
            <div><strong>{canvas ? 'A · 节点当前稿' : '当前编辑稿'}</strong><p>{current.prompt || '暂无提示词'}</p></div>
            <div><strong>{canvas ? 'B · 节点当前稿' : '历史版存稿'}</strong><p>{history.prompt || '未保存提示词'}</p></div>
          </div>
        </details>
      )}
    </div>
  )
}

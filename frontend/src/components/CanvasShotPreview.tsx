import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type ReactNode, type Ref } from 'react'
import { ArrowUpRight, ChevronLeft, ChevronRight, Flag, Pause, Play, Repeat1, Repeat2, RotateCcw, Volume2, VolumeX, X } from 'lucide-react'
import { useShotLoop } from '../lib/useShotLoop'
import Magnifier from './MediaMagnifier'
import { clock } from '../lib/episodeReel'
import { shotActionPreview } from '../lib/canvasShot'
import { mediaUrl, thumbUrl, videoUrl } from '../lib/api'
import { cueForActor, cueWindows, type ShotLine } from '../lib/shotSpeech'
import type { CanvasGraphEdge, CanvasGraphNodeData } from '../lib/types'
import type { VoiceInput } from '../lib/shotReferenceChanges'
import './CanvasShotPreview.css'

export type CheckedShot = {
  id: string
  label: string
  duration: number
  scene: string
  scene_time?: string
  characters: string[]
  props?: string[]
  voice_inputs?: VoiceInput[]
  reference_issues?: { index: number; source: string; edge: string; name: string }[]
  transition: string
  speech_seconds: number
  can_enable_audio?: boolean
  min_duration?: number
  mode: string
  warnings: string[]
  lines: ShotLine[]
}
export type ShotNodes = ReadonlyMap<string, { data: CanvasGraphNodeData & { outputUrl?: string; previewUrl?: string } }>
type Picture = { source: string; name: string; src: string; label: string; rank: number }
type Pin = Picture & { from: string }

export function previewShots(items: (CheckedShot & { start: number })[], nodes: ShotNodes, edges: CanvasGraphEdge[]) {
  // 只取直连首帧或参考图，换场时不能把上镜尾帧当作新镜头的画面。
  const inputs = new Map<string, Picture[]>()
  const scripts = new Map<string, string | null>()
  for (const { source, target, role } of edges) {
    const data = nodes.get(source)?.data
    if (data?.nodeType === 'prompt' && data.prompt?.trim()) {
      scripts.set(target, scripts.has(target) ? null : source)
      continue
    }
    if (role && role !== 'first_frame' && role !== 'reference' && role !== 'tail_frame') continue
    if (!data?.previewUrl || data.outputUrl || data.asset_kind === 'audio') continue
    const kind = data.production_role || data.asset_kind
    const rank = role === 'tail_frame' ? 0 : role === 'first_frame' ? 3 : kind === 'scene' ? 2 : 1
    const label = ['尾帧', '参考图', '场景参考', '首帧'][rank]
    const name = data.label?.trim().replace(/^(角色|场景|道具)\s*·\s*/, '').replace(/^@/, '') || label
    if (!inputs.has(target)) inputs.set(target, [])
    inputs.get(target)!.push({ source, name, src: data.previewUrl, label, rank })
  }
  return items.map(shot => {
    const data = nodes.get(shot.id)?.data
    let text = shotActionPreview(data?.prompt || '', shot.characters)
    const script = scripts.get(shot.id)
    if (!text && script && shot.mode !== 'compiled' && !shot.reference_issues?.some(r => r.source === script)) {
      text = shotActionPreview(nodes.get(script)?.data.prompt || '', shot.characters)
    }
    const pictures = inputs.get(shot.id) || []
    let board: Picture | undefined
    for (const image of pictures) if (image.rank > (board?.rank || 0)) board = image
    const scriptText = shot.mode === 'compiled' && data?.status !== 'stale' ? data?.prompt : undefined
    const lines: ShotLine[] = data?.status === 'stale' ? shot.lines.map(({ speaker, kind, text }) => ({ speaker, kind, text })) : shot.lines
    return { ...shot, lines, video: videoUrl(data?.outputUrl), stale: data?.status === 'stale', board, pictures, text, scriptText }
  })
}

export type Preview = ReturnType<typeof previewShots>[number]
export type MarkFrame = (shot: Preview, time: number, trigger: HTMLButtonElement) => void

function timecode(seconds: number) {
  const ticks = Math.round(seconds * 10)
  return clock(Math.floor(ticks / 10)) + '.' + ticks % 10
}

function PinnedPicture({ pin, onClose }: { pin: Pin; onClose: () => void }) {
  const [failed, setFailed] = useState(false)
  return <div className="sf-rehearsal-pin">
    {failed ? <button type="button" className="sf-rehearsal-retry" onClick={() => setFailed(false)}>重试加载对照图</button> : <>
      <img src={mediaUrl(pin.src)} alt={'对照 · ' + pin.name} onError={() => setFailed(true)} />
      <Magnifier label="对照图" />
    </>}
    <span title={pin.from + ' · ' + pin.name}>对照 · {pin.name}</span>
    <button type="button" className="sf-rehearsal-unpin" aria-label="取消固定对照" title="取消固定对照" onClick={onClose}><X size={16} /></button>
  </div>
}

function Take({ shot, playing, muted, loop, loopLine, speed, onEnd, onPause, onRetry, seekLine, onLine, onMark }: {
  shot: Preview; playing: boolean; muted: boolean; loop: boolean; speed: number; onEnd: () => void; onPause: () => void
  onRetry: () => void; loopLine: number
  onMark: MarkFrame
  seekLine: Ref<(index: number) => void>; onLine: (index: number) => void
}) {
  const video = useRef<HTMLVideoElement>(null)
  const [unavailable, setUnavailable] = useState(false)
  const [imageFailed, setImageFailed] = useState(false)
  const [waiting, setWaiting] = useState(!!shot.video)
  const [elapsed, setElapsed] = useState(0)
  const planned = shot.duration || 5
  const [length, setLength] = useState(planned)
  const position = useRef(0)
  const film = shot.video && !unavailable
  const board = !imageFailed && shot.board
  const windows = useMemo(() => cueWindows(shot.lines, length, shot.scriptText), [shot, length])
  const line = useMemo(() => windows[loopLine] && { ...windows[loopLine], label: '第 ' + (loopLine + 1) + ' 句' },
    [windows, loopLine])
  useShotLoop(video, playing && film && line ? line : null, onPause)
  const fallback = useCallback(() => {
    setUnavailable(true)
    setLength(planned)
    setElapsed(0)
    position.current = 0
  }, [planned])

  useEffect(() => {
    if (!film || !waiting || !playing) return
    const timer = window.setTimeout(fallback, 8000)
    return () => clearTimeout(timer)
  }, [film, waiting, playing, fallback])

  useEffect(() => {
    if (video.current) video.current.playbackRate = speed
  }, [film, speed])

  useEffect(() => {
    const player = video.current
    if (!playing || !player || line) return
    let active = true
    void player.play().catch(err => {
      if (!active || err.name === 'AbortError') return
      if (err.name === 'NotAllowedError') onPause()
      else fallback()
    })
    return () => { active = false; player.pause() }
  }, [film, playing, onPause, fallback, line])

  useEffect(() => {
    if (!playing || film) return
    let previous = performance.now()
    const timer = window.setInterval(() => {
      const now = performance.now()
      const next = position.current + (now - previous) * speed / 1000
      position.current = line && (next < line.start || next >= line.end) ? line.start
        : loop ? next % planned : Math.min(planned, next)
      previous = now
      setElapsed(position.current)
      if (position.current >= planned) onEnd()
    }, 80)
    return () => clearInterval(timer)
  }, [film, planned, playing, onEnd, speed, loop, line])

  const seek = (seconds: number, keepPlaying = playing) => {
    if (!keepPlaying || line) onPause()
    if (video.current) video.current.currentTime = seconds
    position.current = seconds
    setElapsed(seconds)
  }
  const step = (delta: number) => {
    const from = video.current?.currentTime ?? position.current
    seek(Math.max(0, Math.min(length, from + delta)), false)
  }
  // 只有跨句时才更新右侧列表，播放时钟留在播放器内。
  const active = line ? loopLine : windows.findIndex(w => elapsed >= w.start && elapsed < w.end)
  useEffect(() => onLine(active), [active, onLine])
  useImperativeHandle(seekLine, () => index => seek(windows[index].start, false))

  return (
    <>
      <div className="sf-rehearsal-current">
        {film ? <video ref={video} src={shot.video} playsInline loop={loop} muted={muted} aria-label={shot.label}
          onLoadedMetadata={e => {
            e.currentTarget.playbackRate = speed
            const seconds = e.currentTarget.duration
            if (Number.isFinite(seconds) && seconds > 0) setLength(seconds)
          }}
          onWaiting={() => setWaiting(true)} onPlaying={() => setWaiting(false)} onCanPlay={() => setWaiting(false)}
          onTimeUpdate={e => setElapsed(e.currentTarget.currentTime)} onError={fallback} onEnded={playing && !loop && !line ? onEnd : undefined} />
          : board ? <img src={mediaUrl(board.src)} alt={shot.label + ' · ' + board.label} onError={() => setImageFailed(true)} />
            : <div className="sf-rehearsal-words"><strong>{shot.label}</strong>
              <p>{shot.text || [shot.scene, shot.scene_time].filter(Boolean).join(' · ') || '暂无画面'}</p>
            </div>}
        {(film || board) && <Magnifier key={film ? 'video' : 'board'} label="预演画面" />}
        <span className="sf-rehearsal-source">{film ? waiting ? '载入成片…' : '成片'
          : (unavailable ? '视频无法播放 · ' : '') + (board ? board.label : '分镜文字')}</span>
        {film && !waiting && <button type="button" className="sf-rehearsal-flag" aria-label="标记当前画面" title="暂停并标记当前画面"
          onClick={e => {
            const el = video.current
            if (!el) return
            el.pause()
            onPause()
            onMark(shot, el.currentTime, e.currentTarget)
          }}><Flag size={14} />标记</button>}
        {unavailable && <button type="button" className="sf-rehearsal-retry" onClick={onRetry}>重试播放</button>}
      </div>
      <div className="sf-rehearsal-time">
        <button type="button" aria-label="后退 0.1 秒" title="暂停并后退 0.1 秒" onClick={() => step(-0.1)}>−0.1</button>
        <time>{timecode(elapsed)}</time>
        <input type="range" min={0} max={length} step={0.05} value={Math.min(length, elapsed)}
          aria-label="当前镜头进度" aria-valuetext={elapsed.toFixed(1) + ' 秒'}
          onChange={e => seek(Number(e.currentTarget.value))} />
        <time>{timecode(length)}</time>
        <button type="button" aria-label="前进 0.1 秒" title="暂停并前进 0.1 秒" onClick={() => step(0.1)}>+0.1</button>
      </div>
    </>
  )
}

export function ShotCue({ line, actor }: { line: ShotLine; actor: string }) {
  const cue = cueForActor(line, actor)
  return <span className={cue.talk ? 'talk' : ''}>{cue.text}</span>
}

export default function CanvasShotPreview({ shots, start = 0, renderLine, onBack, onLocate, onMark }: {
  shots: Preview[]; start?: number; renderLine: (line: ShotLine, index: number) => ReactNode
  onBack: () => void; onLocate: (id: string) => void
  onMark: MarkFrame
}) {
  const [current, setCurrent] = useState(start)
  const [activeLine, setActiveLine] = useState(-1)
  const seekLine = useRef<(index: number) => void>(null)
  const [playing, play] = useState(true)
  const [muted, mute] = useState(false)
  const [loop, setLoop] = useState(false)
  const [loopLine, setLoopLine] = useState(-1)
  const [slow, setSlow] = useState(false)
  const [pin, setPin] = useState<Pin | null>(null)
  const [finished, finish] = useState(false)
  const [round, replay] = useState(0)
  const playButton = useRef<HTMLButtonElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const notes = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const stopFollowing = () => { follow.current = false }
  const shot = shots[current]
  const pause = useCallback(() => { play(false); finish(false); setLoopLine(-1) }, [])
  useEffect(() => {
    playButton.current?.focus({ preventScroll: true })
    const hide = () => { if (document.hidden) play(false) }
    document.addEventListener('visibilitychange', hide)
    return () => document.removeEventListener('visibilitychange', hide)
  }, [])
  useEffect(() => {
    follow.current = true
    const panel = notes.current
    const match = panel?.querySelector('mark')
    if (panel && match) {
      const box = panel.getBoundingClientRect()
      const word = match.getBoundingClientRect()
      if (word.bottom > box.bottom) panel.scrollTop += word.top - box.top - box.height / 2
    }
    const strip = list.current
    const item = strip?.querySelector('[aria-current="step"]')
    if (!strip || !item) return
    const { left, right } = strip.getBoundingClientRect()
    const box = item.getBoundingClientRect()
    strip.scrollLeft += box.left < left ? box.left - left : Math.max(0, box.right - right)
  }, [current])
  useEffect(() => {
    const panel = notes.current
    if (!panel || !playing || !follow.current || panel.scrollHeight <= panel.clientHeight || panel.querySelector('mark')) return
    const cue = panel.querySelector('[aria-current="time"]')
    if (!cue) return
    const box = panel.getBoundingClientRect()
    const row = cue.getBoundingClientRect()
    if (row.top < box.top || row.bottom > box.bottom) {
      panel.scrollTop += row.top - box.top - Math.max(0, (box.height - row.height) / 2)
    }
  }, [activeLine, current, playing])
  const advance = useCallback(() => {
    if (current < shots.length - 1) setCurrent(current + 1)
    else { play(false); finish(true) }
  }, [current, shots.length])
  const choose = (index: number) => {
    if (index < 0 || index >= shots.length) return
    setLoopLine(-1)
    if (current === index) replay(r => r + 1)
    finish(false)
    setCurrent(index)
  }
  const toggle = () => {
    if (finished) choose(loop ? current : 0)
    play(!playing)
  }

  return (
    <div className="sf-rehearsal" onKeyDown={e => {
      if (e.target instanceof HTMLInputElement || e.ctrlKey || e.metaKey || e.altKey) return
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.stopPropagation()
        e.preventDefault()
        choose(current + (e.key === 'ArrowLeft' ? -1 : 1))
      }
    }}>
      <div className="sf-rehearsal-player">
        <div className={'sf-rehearsal-stage' + (pin ? ' has-pin' : '')}>
          <Take key={shot.id + ':' + round} shot={shot} playing={playing} muted={muted} loop={loop} loopLine={loopLine} speed={slow ? 0.5 : 1}
            onEnd={advance} onPause={pause} onMark={onMark} seekLine={seekLine} onLine={setActiveLine} onRetry={() => {
              choose(current)
              play(true)
              playButton.current?.focus({ preventScroll: true })
            }} />
          {pin && <PinnedPicture key={pin.source} pin={pin} onClose={() => {
            setPin(null)
            playButton.current?.focus({ preventScroll: true })
          }} />}
        </div>
        <div className="sf-rehearsal-controls">
          <button type="button" onClick={onBack}>返回检查</button>
          <div>
            <button type="button" aria-label="上一镜" title="上一镜 (←)" disabled={!current} onClick={() => choose(current - 1)}><ChevronLeft /></button>
            <button type="button" ref={playButton} className="sf-rehearsal-play" aria-label={finished ? '重新预演' : playing ? '暂停预演' : '继续预演'}
              onClick={toggle}>{finished ? <RotateCcw /> : playing ? <Pause /> : <Play />}</button>
            <button type="button" aria-label="下一镜" title="下一镜 (→)" disabled={current === shots.length - 1} onClick={() => choose(current + 1)}><ChevronRight /></button>
          </div>
          <div>
            <button type="button" aria-label="半速预演" aria-pressed={slow} title={slow ? '恢复正常速度' : '半速预演'}
              onClick={() => setSlow(!slow)}>{slow ? '0.5×' : '1×'}</button>
            <button type="button" aria-label="循环本镜" aria-pressed={loop} title={loop ? '取消循环本镜' : '循环本镜'}
              onClick={() => { setLoopLine(-1); setLoop(!loop) }}><Repeat1 /></button>
            <button type="button" aria-label={muted ? '打开成片声音' : '静音'} aria-pressed={muted}
              onClick={() => mute(!muted)}>{muted ? <VolumeX /> : <Volume2 />}</button>
          </div>
        </div>
      </div>
      <div key={shot.id} className="sf-rehearsal-notes" ref={notes}
        onWheel={stopFollowing} onTouchMove={stopFollowing} onPointerDown={stopFollowing} onKeyDown={stopFollowing}>
        <div className="sf-review-head">
          <time>{current + 1} / {shots.length}</time>
          <strong aria-live="polite">{shot.label}</strong>
          <button type="button" onClick={() => onLocate(shot.id)} aria-label="定位当前镜头">定位 <ArrowUpRight size={14} /></button>
        </div>
        <div className="sf-review-meta">{['预计起点 ' + timecode(shot.start), shot.scene, shot.scene_time, shot.characters.join('、'), shot.transition].filter(Boolean).join(' · ')}</div>
        {!!shot.pictures.length && <div className="sf-rehearsal-pictures" role="group" aria-label="固定参考图跨镜对照">
          {shot.pictures.map(picture => {
            const active = pin?.source === picture.source
            return <button key={picture.source + picture.label} type="button" aria-pressed={active}
              title={(active ? '取消对照' : '固定到画面旁，跨镜对照') + ' · ' + picture.name}
              aria-label={'固定对照 ' + picture.name} onClick={() => setPin(active ? null : { ...picture, from: shot.label })}>
              <img src={thumbUrl(picture.src, 160)} alt="" loading="lazy" />
              <span>{picture.name}</span>
            </button>
          })}
        </div>}
        {(shot.video || shot.board) && shot.text && <p className="sf-rehearsal-action">{shot.text}</p>}
        {shot.video && shot.stale && <div className="sf-review-warning">旧版成片，台词和画面可能不同步</div>}
        {shot.lines.length > 1 || shot.lines[0]?.planned || (shot.lines.length > 0 && shot.scriptText) ? <div className="sf-rehearsal-cues" role="group" aria-label="逐句定位">
          <small>{shot.lines[0]?.planned ? '原稿时间，超出片长则估时' : '按台词估时'} · 点一句定位，点右侧循环</small>
          {shot.lines.map((line, i) => (
            <div key={i}>
              <button type="button" onClick={() => { follow.current = true; seekLine.current?.(i) }}
                aria-label={'定位第 ' + (i + 1) + ' 句 ' + line.speaker + ' ' + line.text}
                aria-current={activeLine === i ? 'time' : undefined}>
                {renderLine(line, i)}
              </button>
              <button type="button" aria-label={'循环第 ' + (i + 1) + ' 句'} aria-pressed={loopLine === i}
                title={loopLine === i ? '停止循环，回到这句开头' : line.planned ? '循环这句' : '按估时循环这句'}
                onClick={() => {
                  follow.current = true
                  setLoop(false)
                  seekLine.current?.(i)
                  if (loopLine !== i) { setLoopLine(i); play(true) }
                }}><Repeat2 size={15} /></button>
            </div>
          ))}
        </div> : shot.lines.map(renderLine)}
        {shot.warnings.map((text, i) => <div key={i} className="sf-review-warning">{text}</div>)}
      </div>
      <div className="sf-rehearsal-strip" ref={list} role="group" aria-label="预演镜头">
        {shots.map((item, i) => (
          <button type="button" key={item.id} aria-current={i === current ? 'step' : undefined} onClick={() => choose(i)}>
            <b>{i + 1}</b><span>{item.label}</span><small>{item.video ? '成片' : item.board?.label || '分镜文字'}</small>
          </button>
        ))}
      </div>
    </div>
  )
}

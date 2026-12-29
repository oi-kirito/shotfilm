import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { videoUrl } from '../lib/api'
import {
  clock,
  firstReady,
  layoutReel,
  locate,
  nextReady,
  partStart,
  reelNumber,
  type ReelSegment,
} from '../lib/episodeReel'
import { IconEdit, IconPause, IconPlay, IconRefresh } from './Icons'

const IconPrev = ({ size = 14 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M6 5v14M18 6l-9 6 9 6V6Z" />
  </svg>
)
const IconNext = ({ size = 14 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M18 5v14M6 6l9 6-9 6V6Z" />
  </svg>
)

type Pos = { seg: number; part: number }
type MediaState = 'loading' | 'slow' | 'failed' | 'ready'

function nextPart(segments: ReelSegment[], { seg, part }: Pos): Pos | null {
  if (part + 1 < segments[seg]?.sources.length) return { seg, part: part + 1 }
  const next = nextReady(segments, seg)
  return next < 0 ? null : { seg: next, part: 0 }
}

function address({ seg, part }: Pos) {
  return seg + '-' + part
}

/** 整集预览只移动本地播放位置，点「去编辑」时才交给工作台处理切换和保存。 */
export default function EpisodeReelPlayer({
  segments, ratio, onLocate, onRefresh, busy,
}: {
  segments: ReelSegment[]
  ratio: string
  onLocate: (clipId: string) => void
  onRefresh: () => void
  busy: boolean
}) {
  const [pos, setPos] = useState<Pos>(() => ({ seg: Math.max(0, firstReady(segments)), part: 0 }))
  const [skipGaps, setSkipGaps] = useState(false)
  const [issuesOnly, setIssuesOnly] = useState(false)
  const [ended, setEnded] = useState(false)
  const [playing, setPlaying] = useState(false)
  const [time, setTime] = useState(0)
  const [media, setMedia] = useState<MediaState>('loading')
  const [actual, setActual] = useState<Record<string, number>>({})
  const [dragging, setDragging] = useState(false)
  const player = useRef<HTMLVideoElement>(null)
  const track = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const dragPlay = useRef(false)
  const wantPlay = useRef(false)
  const pending = useRef<number | null>(0)
  const attempt = useRef(0)

  const cur = segments[pos.seg]
  const src = cur?.sources[pos.part]
  const warm = nextPart(segments, pos)
  const next = nextReady(segments, pos.seg)
  const issueCount = segments.filter(s => !s.ready || s.stale).length
  const noVideo = !segments.some(s => s.ready)
  const layout = useMemo(() => layoutReel(segments, actual), [segments, actual])
  const inSeg = src ? partStart(cur, pos.part, actual) + time : 0
  const elapsed = (layout.starts[pos.seg] ?? 0) + Math.min(inSeg, layout.durs[pos.seg] ?? 0)
  const headPct = layout.total ? elapsed / layout.total * 100 : 0
  const failed = !!src && media === 'failed'
  const slow = !!src && media === 'slow'
  const label = '片段 ' + reelNumber(pos.seg)
  const [w, h] = ratio.split(':').map(Number)
  const state = !cur ? '' : !cur.ready ? cur.reason : cur.stale ? '旧稿成片' : ''

  function intent(value: boolean) {
    wantPlay.current = value
    setPlaying(value)
  }

  function fail() {
    attempt.current++
    intent(false)
    setMedia('failed')
  }

  function play(el: HTMLVideoElement) {
    const token = ++attempt.current
    void el.play().catch(() => {
      if (player.current !== el || attempt.current !== token) return
      if (el.error) fail()
      else intent(false)
    })
  }

  // 只有当前片源可以消费待定位时间。预热层即使已失败，也等选中后再提示。
  function land(el: HTMLVideoElement) {
    if (el !== player.current) return
    if (el.error) return fail()
    if (el.readyState < 2 || pending.current == null) return
    const offset = Math.min(pending.current, Number.isFinite(el.duration) ? Math.max(0, el.duration - 0.01) : Infinity)
    pending.current = null
    if (Math.abs(el.currentTime - offset) > 0.001) el.currentTime = offset
    setTime(offset)
    setMedia('ready')
    if (wantPlay.current) play(el)
    else el.pause()
  }

  useLayoutEffect(() => {
    const el = player.current
    if (!el) return
    land(el)
    return () => {
      attempt.current++
      el.pause()
    }
  }, [src, pos.seg, pos.part])

  useEffect(() => {
    if (!src || media !== 'loading') return
    const timer = window.setTimeout(() => setMedia('slow'), 8000)
    return () => window.clearTimeout(timer)
  }, [media, pos.seg, pos.part, src])

  useEffect(() => {
    const box = list.current
    const row = box?.querySelector<HTMLElement>('[aria-current="true"]')
    if (!box || !row) return
    const top = row.offsetTop
    if (top < box.scrollTop) box.scrollTop = top
    else if (top + row.offsetHeight > box.scrollTop + box.clientHeight) box.scrollTop = top + row.offsetHeight - box.clientHeight
  }, [pos.seg, issuesOnly])

  function goTo(seg: number, part = 0, offset = 0, autoplay = wantPlay.current) {
    const target = segments[seg]
    if (!target) return
    const same = seg === pos.seg && part === pos.part
    if (!same) player.current?.pause()
    attempt.current++
    setEnded(false)
    intent(autoplay && target.ready)
    setTime(offset)
    pending.current = offset
    if (same && player.current) {
      land(player.current)
    } else {
      setMedia('loading')
      setPos({ seg, part })
    }
  }

  function retry() {
    const el = player.current
    if (!el) return
    pending.current ??= el.currentTime
    intent(true)
    setMedia('loading')
    el.load()
  }

  function advance() {
    if (warm && (skipGaps || warm.seg <= pos.seg + 1)) {
      goTo(warm.seg, warm.part, 0, true)
    } else if (!skipGaps && pos.seg + 1 < segments.length) {
      goTo(pos.seg + 1)
    } else {
      intent(false)
      setEnded(true)
    }
  }

  function toggle() {
    if (failed) return retry()
    if (ended || (!src && next < 0)) return goTo(firstReady(segments), 0, 0, true)
    if (!src) return goTo(next, 0, 0, true)
    const el = player.current
    if (!el) return
    intent(!wantPlay.current)
    if (pending.current != null) return
    if (wantPlay.current) play(el)
    else {
      attempt.current++
      el.pause()
    }
  }

  function seek(clientX: number) {
    const rect = track.current?.getBoundingClientRect()
    if (!rect?.width) return
    const loc = locate(segments, layout, layout.total * (clientX - rect.left) / rect.width, actual)
    if (loc) goTo(loc.seg, loc.part, loc.offset, dragPlay.current)
  }

  function onKey(e: React.KeyboardEvent) {
    if (e.altKey || e.ctrlKey || e.metaKey || e.nativeEvent.isComposing) return
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') goTo(pos.seg + (e.key === 'ArrowRight' ? 1 : -1))
    else if (e.key === 'Home') goTo(0)
    else if (e.key === 'End') goTo(segments.length - 1)
    else if (e.key === 'k' || (e.key === ' ' && e.target === e.currentTarget)) toggle()
    else return
    e.preventDefault()
  }

  const action = failed ? '重新加载视频' : ended || (!src && next < 0) ? '从头再看' : playing ? '暂停' : '播放'
  return (
    <div className="sf-reel-player" data-portrait={h > w}>
      <div className="sf-reel-view">
        <div className="sf-reel-stage" onKeyDown={onKey} aria-label="整集预览播放器">
          {/* 同一位置用同一 key。预热视频转为当前视频时沿用已解码的节点。 */}
          {[...(src ? [pos] : []), ...(warm ? [warm] : [])].map(target => {
            const current = target === pos
            const url = segments[target.seg].sources[target.part]
            return (
              <video key={address(target)} ref={current ? player : null}
                className={'sf-vlayer' + (current && !failed ? ' on' : '')}
                src={videoUrl(url)} playsInline preload="auto"
                onLoadedMetadata={e => {
                  const d = e.currentTarget.duration
                  if (Number.isFinite(d) && d > 0) {
                    setActual(prev => Math.abs((prev[url] || 0) - d) < 0.01 ? prev : { ...prev, [url]: d })
                  }
                }}
                onLoadedData={e => land(e.currentTarget)}
                onCanPlay={e => {
                  if (e.currentTarget !== player.current) return
                  if (pending.current != null) land(e.currentTarget)
                  else setMedia('ready')
                }}
                onWaiting={e => {
                  if (e.currentTarget === player.current && wantPlay.current) setMedia('loading')
                }}
                onError={e => { if (e.currentTarget === player.current) fail() }}
                onPause={e => {
                  const el = e.currentTarget
                  if (el === player.current && !el.ended && el.paused && pending.current == null) intent(false)
                }}
                onTimeUpdate={e => {
                  if (e.currentTarget === player.current && pending.current == null) setTime(e.currentTarget.currentTime)
                }}
                onEnded={e => {
                  if (e.currentTarget === player.current && pending.current == null && wantPlay.current) advance()
                }} />
            )
          })}
          {!src || ended || failed || slow ? (
            <div className={'sf-reel-cover' + (!src ? ' is-gap' : '')} role="status">
              <h4>{noVideo ? (cur ? '本集暂无完整成片' : '本集还没有片段')
                : ended ? '整集播完了' : failed ? label + ' 加载失败' : slow ? label + ' 加载较慢' : label + ' · ' + state}</h4>
              {noVideo ? <p>{cur ? '在工作台补齐成片后刷新清单' : '请先拆分镜并生成视频'}</p>
                : failed || slow ? <button type="button" className="sf-btn sm" onClick={retry}>重新加载视频</button>
                : <button type="button" className="sf-btn sm" onClick={toggle}>
                  {ended || next < 0 ? '从头再看' : '跳过，播放片段 ' + reelNumber(next)}
                </button>}
            </div>
          ) : (
            <button type="button" className="sf-reel-hit" onClick={toggle} aria-label={action} title={action + '（空格）'}>
              {media === 'loading' ? <span className="sf-reel-wait">加载中 · {playing ? '取消播放' : '加载后播放'}</span>
                : !playing ? <span className="sf-reel-bigplay"><IconPlay size={24} /></span> : null}
            </button>
          )}
        </div>
        <div ref={track} className={'sf-reel-track' + (dragging ? ' drag' : '')}
          role="slider" tabIndex={segments.length ? 0 : -1} aria-label="整集进度，方向键切换片段"
          aria-valuemin={0} aria-valuemax={Math.round(layout.total)} aria-valuenow={Math.round(elapsed)}
          aria-valuetext={label + ' · ' + clock(elapsed) + ' / ' + clock(layout.total)}
          onKeyDown={onKey}
          onPointerDown={e => {
            if (!segments.length || e.button !== 0) return
            e.currentTarget.setPointerCapture(e.pointerId)
            dragPlay.current = wantPlay.current
            setDragging(true)
            seek(e.clientX)
          }}
          onPointerMove={e => { if (dragging && e.currentTarget.hasPointerCapture(e.pointerId)) seek(e.clientX) }}
          onLostPointerCapture={() => setDragging(false)}>
          {segments.map((s, i) => (
            <span key={s.clipId} className={'sf-reel-seg ' + (!s.ready ? 'is-gap' : s.stale ? 'is-stale' : 'is-ready')}
              style={{ flexGrow: layout.durs[i] }}
              title={`片段 ${reelNumber(i)} · ${s.title || ''} · ${clock(layout.durs[i])}${!s.ready ? ' · ' + s.reason : s.stale ? ' · 旧稿成片' : ''}`} />
          ))}
          {!!segments.length && <span className="sf-reel-head" style={{ left: headPct + '%' }} />}
        </div>
        <div className="sf-reel-ctrl">
          <button type="button" className="sf-reel-btn" onClick={() => goTo(pos.seg - 1)} disabled={!pos.seg} aria-label="上一段" title="上一段（←）"><IconPrev /></button>
          <button type="button" className="sf-reel-btn" onClick={toggle} disabled={noVideo} title={action}
            aria-label={failed ? '重试播放' : action}>
            {playing ? <IconPause size={14} /> : <IconPlay size={14} />}
          </button>
          <button type="button" className="sf-reel-btn" onClick={() => goTo(pos.seg + 1)} disabled={pos.seg >= segments.length - 1} aria-label="下一段" title="下一段（→）"><IconNext /></button>
          <span className="sf-reel-time" title="含缺片的时间轴，加载后按实际片长更新">{clock(elapsed)} / {clock(layout.total)}</span>
          <label title="连续播放时跳过没有完整成片的片段">
            <input type="checkbox" checked={skipGaps} onChange={e => setSkipGaps(e.target.checked)} />
            跳过缺片
          </label>
        </div>
        {cur && <div className="sf-reel-caption">
          <span className="sf-reel-now" title={cur.title}>{label}{cur.title && ' · ' + cur.title}</span>
          {state && <span className="sf-reel-tag">{state}</span>}
          <button type="button" className="sf-reel-edit" aria-label={'去编辑' + label} disabled={busy}
            onClick={() => { player.current?.pause(); intent(false); onLocate(cur.clipId) }}>
            <IconEdit size={13} />去编辑
          </button>
        </div>}
      </div>

      <section className="sf-reel-side" aria-label="本集片段">
        <div className="sf-reel-tabs">
          <button type="button" aria-pressed={!issuesOnly} onClick={() => setIssuesOnly(false)}>全部 {segments.length}</button>
          <button type="button" aria-pressed={issuesOnly} onClick={() => setIssuesOnly(true)}
            disabled={!issueCount} title="只看缺片和旧稿成片">待核对 {issueCount}</button>
          <button type="button" aria-label="刷新清单" title="重新读取本集成片" onClick={onRefresh} disabled={busy}><IconRefresh size={15} /></button>
        </div>
        <div className="sf-reel-list" ref={list}>
          {segments.map((s, i) => {
            if (issuesOnly && s.ready && !s.stale) return null
            const status = !s.ready ? s.reason : s.stale ? '旧稿成片' : ''
            const title = s.title || '未命名片段'
            const text = `片段 ${reelNumber(i)} · ${title} · ${status || clock(layout.durs[i])}`
            return <button key={s.clipId} type="button" aria-current={i === pos.seg} aria-label={text} title={text}
              onClick={() => goTo(i)}>
              <span className="sf-reel-num">{reelNumber(i)}</span>
              <span className="sf-reel-name">{title}</span>
              <span className={status ? 'sf-reel-tag' : 'sf-reel-length'}>{status || clock(layout.durs[i])}</span>
            </button>
          })}
        </div>
      </section>
    </div>
  )
}

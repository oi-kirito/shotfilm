import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { videoUrl } from '../lib/api'
import {
  clock,
  firstReady,
  layoutReel,
  locate,
  nextReady,
  partStart,
  type ReelSegment,
} from '../lib/episodeReel'
import { IconPause, IconPlay } from './Icons'

type Pos = { seg: number; part: number }
type Pending = { layer: number; offset: number; play: boolean }

/* 两层交叉淡化时长（与 .sf-vlayer 的 transition 对齐），预热要等淡出结束再换源 */
const SWAP_MS = 160
const clamp01 = (n: number) => Math.min(1, Math.max(0, n))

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

function stageStyle(ratio: string) {
  const [w, h] = ratio.split(':').map(Number)
  if (!w || !h) return { aspectRatio: '16 / 9', width: '100%' }
  return { aspectRatio: `${w} / ${h}`, width: `min(100%, calc(54vh * ${w / h}))` }
}

/**
 * 整集粗剪播放器：按片段顺序连播一集，每段用当前版本的成片。
 *
 * 照 FragmentPlayer 的**双缓冲**思路：两个 <video> 常驻叠放，只有一个是活动层；
 * 当前这条播着的时候，空闲层已经挂好并预解码下一条，切段只是换层显隐，不顿。
 * 和 FragmentPlayer 的区别：那个跟着工作台的「当前分镜」走（onSelect 回写选中项），
 * 这里自己管播放位置；并且把未出片的段画成灰色空档 —— 播到空档时停下来问
 * 「跳过 / 停在这里」，也可以勾「自动跳过」一路放到底。
 */
export default function EpisodeReelPlayer({
  segments,
  ratio = '9:16',
}: {
  segments: ReelSegment[]
  ratio?: string
}) {
  const el0 = useRef<HTMLVideoElement | null>(null)
  const el1 = useRef<HTMLVideoElement | null>(null)
  const els = useMemo(() => [el0, el1], [])
  const trackRef = useRef<HTMLDivElement | null>(null)

  const [layers, setLayers] = useState<[string, string]>(['', ''])
  const layersRef = useRef(layers)
  layersRef.current = layers
  const [active, setActive] = useState(0)
  const activeRef = useRef(0)
  const [pos, setPos] = useState<Pos>({ seg: 0, part: 0 })
  const posRef = useRef(pos)
  posRef.current = pos
  /* 停在某个未出片的段上（显示空档提示）；ask = 是播放中途撞上的，给「跳过 / 停下」两个选项 */
  const [gap, setGap] = useState<{ seg: number; ask: boolean } | null>(null)
  const [ended, setEnded] = useState(false)
  const [playing, setPlaying] = useState(false)
  const playingRef = useRef(false)
  playingRef.current = playing
  const [time, setTime] = useState(0)
  const [actual, setActual] = useState<Record<string, number>>({})
  const [skipGaps, setSkipGaps] = useState(false)
  const skipRef = useRef(skipGaps)
  skipRef.current = skipGaps
  const [dragging, setDragging] = useState(false)
  const pending = useRef<Pending | null>(null)
  const advancing = useRef(false) // 自然播完、正在接下一条：别把播放态落下去（大播放键会闪）
  const dragPlay = useRef(false)
  const segsRef = useRef(segments)
  segsRef.current = segments

  const layout = useMemo(() => layoutReel(segments, actual), [segments, actual])
  const readyCount = useMemo(() => segments.filter((s) => s.ready).length, [segments])

  const show = useCallback(
    (i: number) => {
      activeRef.current = i
      const other = els[i === 0 ? 1 : 0].current
      if (other && !other.paused) other.pause()
      setActive(i)
    },
    [els],
  )

  const start = useCallback((el: HTMLVideoElement, offset: number, play: boolean) => {
    try {
      el.currentTime = Math.max(0, offset)
    } catch {
      /* 元数据没到时设置会抛，loadeddata 里会再落一次 */
    }
    if (play) {
      void el.play().catch(() => {
        advancing.current = false
        setPlaying(false)
      })
    } else {
      el.pause()
    }
  }, [])

  /** 跳到第 seg 段第 part 条的 offset 秒处；play = 落地后是否接着播 */
  const goTo = useCallback(
    (seg: number, part: number, offset: number, play: boolean, ask = play) => {
      const s = segsRef.current[seg]
      if (!s) return
      setEnded(false)
      if (!s.ready) {
        pending.current = null
        advancing.current = false
        els.forEach((r) => r.current?.pause())
        setPos({ seg, part: 0 })
        setTime(0)
        setGap({ seg, ask })
        setPlaying(false)
        return
      }
      setGap(null)
      const p = Math.min(Math.max(0, part), s.sources.length - 1)
      const src = s.sources[p]
      setPos({ seg, part: p })
      setTime(offset)
      const ls = layersRef.current
      const found = ls.indexOf(src)
      if (found >= 0) {
        const el = els[found].current
        if (el && el.readyState >= 2) {
          pending.current = null
          start(el, offset, play)
          show(found)
          return
        }
        /* 预热层还在加载：等它 loadeddata 再切 */
        pending.current = { layer: found, offset, play }
        return
      }
      /* 两层都没有这一条：第一次用活动层（还空着），之后用空闲层加载，加载好再切（画面停在上一层，不黑） */
      const target = ls[activeRef.current] === '' ? activeRef.current : activeRef.current === 0 ? 1 : 0
      pending.current = { layer: target, offset, play }
      setLayers((prev) => {
        const n: [string, string] = [prev[0], prev[1]]
        n[target] = src
        return n
      })
    },
    [els, show, start],
  )

  /* 打开时停在第一段已出片的画面上（不自动响） */
  useEffect(() => {
    const f = firstReady(segments)
    if (f >= 0) goTo(f, 0, 0, false)
    else {
      setPos({ seg: 0, part: 0 })
      setGap(null)
    }
  }, [segments, goTo])

  useEffect(
    () => () => {
      els.forEach((r) => r.current?.pause())
    },
    [els],
  )

  /* 预热：把「接下来要播的那一条」挂进空闲层 */
  useEffect(() => {
    const s = segments[pos.seg]
    let want = ''
    if (s?.ready && pos.part + 1 < s.sources.length) want = s.sources[pos.part + 1]
    else {
      const r = nextReady(segments, pos.seg)
      if (r >= 0) want = segments[r].sources[0]
    }
    const idle = active === 0 ? 1 : 0
    if (!want || layersRef.current[idle] === want || layersRef.current[active] === want) return
    const t = window.setTimeout(() => {
      if (pending.current) return
      setLayers((prev) => {
        if (prev[idle] === want) return prev
        const n: [string, string] = [prev[0], prev[1]]
        n[idle] = want
        return n
      })
    }, SWAP_MS + 40)
    return () => window.clearTimeout(t)
  }, [pos, active, segments])

  /** 当前这条放完：段内下一条 → 下一段；撞上空档按「自动跳过」决定停不停 */
  const advance = useCallback(() => {
    const segs = segsRef.current
    const { seg, part } = posRef.current
    const s = segs[seg]
    if (s && part + 1 < s.sources.length) return goTo(seg, part + 1, 0, true)
    const n = seg + 1
    if (n >= segs.length) {
      advancing.current = false
      setPlaying(false)
      setEnded(true)
      return
    }
    if (segs[n].ready) return goTo(n, 0, 0, true)
    if (skipRef.current) {
      const r = nextReady(segs, n)
      if (r >= 0) return goTo(r, 0, 0, true)
      advancing.current = false
      setPlaying(false)
      setEnded(true)
      return
    }
    goTo(n, 0, 0, true)
  }, [goTo])

  function skipGap() {
    if (!gap) return
    const r = nextReady(segments, gap.seg)
    if (r >= 0) goTo(r, 0, 0, true)
    else {
      setGap(null)
      setEnded(true)
    }
  }

  function toggle() {
    if (gap) return skipGap()
    if (ended) {
      const f = firstReady(segments)
      if (f >= 0) goTo(f, 0, 0, true)
      return
    }
    const el = els[activeRef.current].current
    if (!el || !el.getAttribute('src')) return
    if (el.paused) void el.play().catch(() => setPlaying(false))
    else el.pause()
  }

  function step(delta: number) {
    const target = posRef.current.seg + delta
    if (target < 0 || target >= segments.length) return
    goTo(target, 0, 0, playingRef.current, false)
  }

  /* ---------- 走带拖动 ---------- */
  function timeAt(clientX: number) {
    const track = trackRef.current
    if (!track) return null
    const nodes = track.querySelectorAll<HTMLElement>('.sf-reel-seg')
    if (!nodes.length) return null
    for (let i = 0; i < nodes.length; i++) {
      const r = nodes[i].getBoundingClientRect()
      if (clientX <= r.right || i === nodes.length - 1) {
        return layout.starts[i] + clamp01((clientX - r.left) / Math.max(1, r.width)) * layout.durs[i]
      }
    }
    return null
  }

  function seekTo(clientX: number) {
    const t = timeAt(clientX)
    if (t == null) return
    const loc = locate(segments, layout, t, actual)
    if (!loc) return
    const cur = posRef.current
    const s = segments[loc.seg]
    if (s.ready && loc.seg === cur.seg && loc.part === cur.part && !gap) {
      const el = els[activeRef.current].current
      if (el) el.currentTime = loc.offset
      setTime(loc.offset)
      return
    }
    goTo(loc.seg, loc.part, loc.offset, dragPlay.current, false)
  }

  function onDown(e: React.PointerEvent<HTMLDivElement>) {
    if (!segments.length) return
    dragPlay.current = playingRef.current
    setDragging(true)
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {
      /* 拿不到捕获也能拖 */
    }
    seekTo(e.clientX)
  }
  function onMove(e: React.PointerEvent<HTMLDivElement>) {
    if (dragging) seekTo(e.clientX)
  }
  function onUp(e: React.PointerEvent<HTMLDivElement>) {
    if (!dragging) return
    setDragging(false)
    try {
      e.currentTarget.releasePointerCapture(e.pointerId)
    } catch {
      /* 没捕获就不用放 */
    }
  }

  function onKey(e: React.KeyboardEvent) {
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault()
      step(e.key === 'ArrowRight' ? 1 : -1)
    } else if (e.key === ' ' || e.key === 'k') {
      e.preventDefault()
      toggle()
    }
  }

  const cur = segments[pos.seg]
  const inSeg = cur?.ready && !gap ? partStart(cur, pos.part, actual) + time : 0
  const elapsed = (layout.starts[pos.seg] ?? 0) + Math.min(inSeg, layout.durs[pos.seg] ?? 0)
  const headPct = layout.total > 0 ? clamp01(elapsed / layout.total) * 100 : 0
  const gapNext = gap ? nextReady(segments, gap.seg) : -1
  const noVideo = readyCount === 0
  const showBig = !playing && !gap && !ended && !noVideo

  return (
    <div className="sf-reel-player">
      <div
        className="sf-reel-stage"
        style={stageStyle(ratio)}
        tabIndex={0}
        onKeyDown={onKey}
        aria-label="整集预览播放器（空格播放 / 暂停，← → 切换片段）"
      >
        <button
          type="button"
          className="sf-reel-hit"
          onClick={toggle}
          disabled={noVideo}
          aria-label={playing ? '暂停' : '播放'}
          title={noVideo ? '这一集还没有出片的片段' : playing ? '暂停（空格）' : '播放（空格）'}
        />
        {[0, 1].map((i) => (
          <video
            key={i}
            ref={els[i]}
            className={`sf-vlayer${i === active && !gap && layers[i] ? ' on' : ''}`}
            src={layers[i] ? videoUrl(layers[i]) : undefined}
            playsInline
            preload="auto"
            onLoadedMetadata={(e) => {
              const src = layersRef.current[i]
              const d = e.currentTarget.duration
              if (src && Number.isFinite(d) && d > 0) {
                setActual((prev) => (Math.abs((prev[src] || 0) - d) < 0.01 ? prev : { ...prev, [src]: d }))
              }
            }}
            onLoadedData={(e) => {
              const want = pending.current
              if (!want || want.layer !== i) return
              pending.current = null
              start(e.currentTarget, want.offset, want.play)
              show(i)
            }}
            onError={() => {
              /* 这条源坏了：别卡在等待里，按播完处理，接着往下走 */
              const want = pending.current
              if (want && want.layer === i) {
                pending.current = null
                show(i)
                if (want.play) {
                  advancing.current = true
                  advance()
                }
              }
            }}
            onTimeUpdate={(e) => {
              if (i !== activeRef.current || pending.current) return
              setTime(e.currentTarget.currentTime)
            }}
            onPlay={() => {
              if (i !== activeRef.current) return
              advancing.current = false
              setPlaying(true)
            }}
            onPause={(e) => {
              if (i !== activeRef.current) return
              if (advancing.current || e.currentTarget.ended) return
              setPlaying(false)
            }}
            onEnded={() => {
              if (i !== activeRef.current) return
              advancing.current = true
              advance()
            }}
          />
        ))}

        {showBig ? (
          <span className="sf-reel-bigplay" aria-hidden="true">
            <IconPlay size={26} />
          </span>
        ) : null}

        {noVideo ? (
          <div className="sf-reel-cover is-empty">
            <h4>{segments.length ? '这一集还没有出片的片段' : '这一集还没有片段'}</h4>
            <p>
              {segments.length
                ? `共 ${segments.length} 段，全部未出片。先在工作台给片段出片，出完就能在这里按顺序连播整集。`
                : '先在工作台拆分镜、生成片段，再回来预览整集。'}
            </p>
          </div>
        ) : gap ? (
          <div className="sf-reel-cover is-gap" role="status">
            <h4>第 {segments[gap.seg]?.index ?? gap.seg + 1} 段未出片</h4>
            <p>
              {segments[gap.seg]?.reason || '未出片'}
              {segments[gap.seg]?.title ? ` · ${segments[gap.seg].title}` : ''}
              。导出时这一段会被跳过。
            </p>
            <div className="sf-reel-actions">
              {gapNext >= 0 ? (
                <button type="button" className="sf-btn primary sm" onClick={skipGap}>
                  跳过，播放第 {segments[gapNext].index} 段
                </button>
              ) : null}
              {gap.ask ? (
                <button type="button" className="sf-btn ghost sm" onClick={() => setGap({ ...gap, ask: false })}>
                  停在这里
                </button>
              ) : null}
            </div>
          </div>
        ) : ended ? (
          <div className="sf-reel-cover is-end">
            <h4>整集播完了</h4>
            <div className="sf-reel-actions">
              <button type="button" className="sf-btn primary sm" onClick={toggle}>
                从头再看
              </button>
            </div>
          </div>
        ) : null}
      </div>

      <div
        ref={trackRef}
        className={`sf-reel-track${dragging ? ' drag' : ''}`}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={onUp}
        role="slider"
        aria-label="整集进度（拖动跳转）"
        aria-valuemin={0}
        aria-valuemax={Math.round(layout.total)}
        aria-valuenow={Math.round(elapsed)}
        aria-valuetext={`${clock(elapsed)} / ${clock(layout.total)}`}
      >
        {segments.map((s, i) => {
          const on = i === pos.seg
          const fill = !s.ready ? 0 : i < pos.seg ? 100 : on ? clamp01(inSeg / (layout.durs[i] || 1)) * 100 : 0
          return (
            <span
              key={s.clipId}
              className={`sf-reel-seg ${s.ready ? 'is-ready' : 'is-gap'}${on ? ' on' : ''}`}
              style={{ flexGrow: layout.durs[i] || 1 }}
              title={`第 ${s.index} 段${s.title ? ` · ${s.title}` : ''} · ${clock(layout.durs[i])}${s.ready ? (s.stale ? ' · 旧稿成片' : '') : ` · ${s.reason || '未出片'}`}`}
            >
              {fill > 0 ? <span className="sf-reel-seg-fill" style={{ width: `${fill}%` }} /> : null}
            </span>
          )
        })}
        {segments.length ? <span className="sf-reel-head" style={{ left: `${headPct}%` }} /> : null}
      </div>

      <div className="sf-reel-ctrl">
        <button type="button" className="sf-reel-btn" onClick={() => step(-1)} disabled={pos.seg <= 0} title="上一段（←）" aria-label="上一段">
          <IconPrev />
        </button>
        <button type="button" className="sf-reel-btn" onClick={toggle} disabled={noVideo} title={playing ? '暂停（空格）' : '播放（空格）'} aria-label={playing ? '暂停' : '播放'}>
          {playing ? <IconPause size={14} /> : <IconPlay size={14} />}
        </button>
        <button type="button" className="sf-reel-btn" onClick={() => step(1)} disabled={pos.seg >= segments.length - 1} title="下一段（→）" aria-label="下一段">
          <IconNext />
        </button>
        <span className="sf-reel-time">
          {clock(elapsed)} / {clock(layout.total)}
        </span>
        <span className="sf-reel-now" title={cur?.title || ''}>
          {cur ? `第 ${cur.index} 段 / 共 ${segments.length} 段${cur.title ? ` · ${cur.title}` : ''}${cur.sources.length > 1 ? `（${cur.sources.length} 个分镜连播）` : ''}` : ''}
        </span>
        <label className="sf-reel-toggle" title="勾上后播到未出片的段直接跳过；不勾会停下来问">
          <input type="checkbox" checked={skipGaps} onChange={(e) => setSkipGaps(e.target.checked)} />
          自动跳过未出片
        </label>
      </div>
    </div>
  )
}

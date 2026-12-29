import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Clapperboard, RotateCw } from 'lucide-react'
import { mediaUrl, thumbUrl, videoUrl } from '../lib/api'
import { useToast } from '../lib/store'
import { IconCollapse, IconExpand, IconPause, IconPlay } from './Icons'
import type { Fragment } from '../lib/types'
import type { ShotReplay } from '../lib/shotReplay'
import ShotReplayBar from './ShotReplayBar'

/** mm:ss */
function clock(sec: number) {
  const s = Math.max(0, Math.round(Number(sec) || 0))
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
}

/** 片段时长：优先用声明值，缺了按 4s 兜底（走带宽度要用它） */
function clipDur(f: Fragment) {
  const d = Number(f.duration_sec)
  return Number.isFinite(d) && d > 0 ? d : 4
}

const clamp01 = (n: number) => Math.min(1, Math.max(0, n))
const NONE = -1

/** 切段时两层交叉淡化的时长（ms），跟 CSS 里 .sf-vlayer 的 transition 对齐 */
const SWAP_MS = 160

/* 11-26 打磨16：这一段没成片时，画面下方直接写一句（原来只有悬停提示，很多人看不到） */
const NO_FILM_TIP: React.CSSProperties = {
  position: 'absolute', left: '50%', bottom: 10, zIndex: 4, transform: 'translateX(-50%)',
  maxWidth: 'calc(100% - 16px)', padding: '3px 10px', borderRadius: 10, boxSizing: 'border-box',
  background: 'rgba(0, 0, 0, 0.55)', color: 'rgba(255, 255, 255, 0.82)', fontSize: 12, lineHeight: '18px',
  /* 打磨17：窄播放器里一行放不下就换行（原来省略号截掉、又没法悬停看全） */
  width: 'max-content', whiteSpace: 'normal', textAlign: 'center', pointerEvents: 'none',
}

/** 成片按实际画幅预览，尚未出片时使用项目画幅。 */
function frameStyle(ratio: string, dimensions?: { width: number; height: number }) {
  const [w, h] = dimensions
    ? [dimensions.width, dimensions.height]
    : ratio.split(':').map(Number)
  if (!w || !h) return {}
  return {
    aspectRatio: `${w} / ${h}`,
    width: `min(100%, calc(52vh * ${w / h}))`,
    '--sf-ar': w / h,
  }
}

/**
 * 一个「片段」= 若干分镜的合并编排单位。
 * 默认一镜一片段；用户勾选多个分镜合并后，它们同属一个片段。
 * 出片仍然是逐镜的（画面精确），片段只决定走带怎么分节、怎么连播。
 */
export type ClipGroup = { index: number; fragments: Fragment[] }

/**
 * 片段级播放器。
 *
 * 形态照参照站：一条**按片段切成一节一节**的走带 —— 点哪节就切到哪段，
 * 当前那节里走进度和圆点，右边是 `片段 n/N` 和整集时码。
 *
 * 「切段顿一下」的根子在于：换段时 `<video>` 的 `src` 变了，新片子要从头
 * 拉流 + 解码，第一帧出来之前必有一段空档。只靠预热 HTTP 缓存救不了 ——
 * 数据在磁盘上，可解码器还是冷的。
 *
 * 这里用**双缓冲**：挂两个 `<video>` 叠在一起，只有一个是「活动层」。
 * 每段播完之前，空闲层已经挂着**下一镜**并预解码好；切段时只是把活动层
 * 换一个、把画面显隐对调 —— 新画面早已就绪，不存在重新加载的等待。
 *
 * 缓冲层以**分镜**为单位（出片就是逐镜的），片段只负责把相邻几镜归到一节里：
 * 一个合并片段播完会顺着平铺顺序自然接上它的下一镜，于是「合成一条」看起来
 * 就是连着放，而每镜的画面仍然是各自生成的。
 */
export default function FragmentPlayer({
  clips,
  current,
  onSelect,
  onGenerate,
  fallback,
  emptyHint = '点击「生成视频」，完成后在这里预览',
  ratio = '9:16',
  clipVideos = {},
  onReplaceFirstFrame,
  onPlayingChange,
  suspended = false,
  replay,
  onReplay,
  expanded = false,
  onToggleExpanded,
}: {
  clips: ClipGroup[]
  current: Fragment | null
  /** 各片段的片段级成片（key = 片段号 index）：有值时这一段整段播这一条，
      没有才回退到逐镜连播。见 2026-10-10「一个片段 = 一次生成 = 一条视频」。 */
  clipVideos?: Record<number, string>
  /** 切片段（点走带/键盘/自动续播都走它） */
  onSelect: (id: string) => void
  /** 这一镜还没出片时，点播放键改做的事：给它排一次出片（没有就不传） */
  onGenerate?: () => void
  /** 没有片段时显示的东西（空态或首帧） */
  fallback?: React.ReactNode
  emptyHint?: string
  /** 未取得成片尺寸时使用的项目画幅 */
  ratio?: string
  /** 已有手动首帧时，右上角菜单里提供「更换首帧」 */
  onReplaceFirstFrame?: () => void
  /** 把播放器实际播放状态同步给片段条，用于突出「当前播放到哪」 */
  onPlayingChange?: (playing: boolean) => void
  suspended?: boolean
  replay?: ShotReplay | null
  onReplay?: (shot: ShotReplay | null) => void
  expanded?: boolean
  onToggleExpanded?: () => void
}) {
  const toast = useToast()
  /* 两个缓冲层。顺序固定，所以数组里放 hook 是安全的 */
  const el0 = useRef<HTMLVideoElement | null>(null)
  const el1 = useRef<HTMLVideoElement | null>(null)
  const els = useMemo(() => [el0, el1], [])
  const trackRef = useRef<HTMLDivElement | null>(null)
  /* 预览框的形状：项目选 16:9 就横着放，9:16 就竖着放 */
  const [mediaDimensions, setMediaDimensions] = useState<Record<string, { width: number; height: number }>>({})

  /* 每层当前挂的是哪一镜（空串 = 没挂） */
  const [layers, setLayers] = useState<[string, string]>(['', ''])
  /* 首层加载完成时 active 仍是 0，不会触发预热 effect；用一个版本号让
     「缓冲完成」也成为预热触发条件，下一段才会在首段播放前真正挂进空闲层。 */
  const [bufferRevision, setBufferRevision] = useState(0)
  const [active, setActive] = useState(0)
  const [playing, setPlaying] = useState(false)
  const onPlayingChangeRef = useRef(onPlayingChange)
  onPlayingChangeRef.current = onPlayingChange
  useEffect(() => {
    onPlayingChangeRef.current?.(playing)
  }, [playing])
  useEffect(() => () => onPlayingChangeRef.current?.(false), [])
  const [curS, setCur] = useState(0)
  const [durS, setDur] = useState(0)
  const [autoNext, setAutoNext] = useState(true)
  const [dragging, setDragging] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)

  /* cur/dur 只对「当前这一镜」有意义。换镜那一帧里旧数值还没被清掉，
     直接拿来算进度会让走带先按旧进度画一帧（先冲到节尾、再弹回开头，
     看着就是「闪一下」）。所以把「这组数值属于哪一镜」一起存着，
     对不上就一律当 0 —— 派生出来的值永远干净，不依赖清状态的时序。 */
  const [posId, setPosId] = useState<string | null>(null)
  const cur = posId === current?.id ? curS : 0
  const dur = posId === current?.id ? durS : 0

  const wantPlay = useRef(false) // 切段完成后是否接着播
  const wantSwap = useRef(NONE) // 正在等哪一层加载好再切过去
  const loading = useRef(false) // 空闲层正在为「跳段」加载，此时别去改它
  const seekFrac = useRef<number | null>(null) // 切段后要落的相对位置（拖走带用）
  const lastSeg = useRef(NONE) // 拖动时别对同一镜反复发切段
  const ptr = useRef(false) // 指针已经处理过，抑制随之而来的 click
  const draggingRef = useRef(false)

  // 整集预览接管播放时，连尚未加载完成的自动续播也要停下。
  useEffect(() => {
    if (!suspended) return
    wantPlay.current = false
    els.forEach(ref => ref.current?.pause())
    setPlaying(false)
  }, [suspended, els])

  const activeRef = useRef(active)
  activeRef.current = active
  const layersRef = useRef(layers)
  layersRef.current = layers

  useEffect(() => {
    setMoreOpen(false)
  }, [current?.id])

  /* 平铺的分镜序列（出片/缓冲的单位），以及它到片段的映射 */
  const frags = useMemo(() => clips.flatMap((c) => c.fragments), [clips])
  const lay = useMemo(() => {
    const fragDurs: number[] = []
    const groupOf: number[] = []
    const clipDurs: number[] = []
    const clipStart: number[] = [] // 该片段第一镜在 frags 里的下标
    const clipBegin: number[] = [] // 该片段之前累计的时长
    let t = 0
    clips.forEach((c, gi) => {
      clipStart.push(fragDurs.length)
      clipBegin.push(t)
      let cd = 0
      c.fragments.forEach((f) => {
        const d = clipDur(f)
        fragDurs.push(d)
        groupOf.push(gi)
        cd += d
      })
      clipDurs.push(cd)
      t += cd
    })
    return { fragDurs, groupOf, clipDurs, clipStart, clipBegin, total: t }
  }, [clips])

  const byId = useMemo(() => {
    const m = new Map<string, Fragment>()
    frags.forEach((f) => m.set(f.id, f))
    return m
  }, [frags])

  /* 片段级成片的「内容签名」：片段号 + 成员 id + 成片地址。 */
  const clipVideoSig = useMemo(
    () =>
      clips
        .map(
          (c) =>
            `${c.index}:${c.fragments.map((f) => f.id).join(',')}:${clipVideos[c.index] ?? ''}`,
        )
        .join('|'),
    [clips, clipVideos],
  )

  /* 片段级成片优先：一个片段已合成时，段内所有镜都用这一条播，回退才是逐镜 */
  const clipVideoByFrag = useMemo(() => {
    const m = new Map<string, string>()
    clips.forEach((c) => {
      const u = clipVideos[c.index]
      if (u) c.fragments.forEach((f) => m.set(f.id, u))
    })
    return m
    /* ⚠️ 依赖是「内容签名」而不是 clips / clipVideos 这两个对象：出片任务运行时
       每 2.5 秒刷一次数据，两者每次都是新对象 → 这个 Map 每次重建 → 下面「换片段」
       的 effect 跟着重跑，把正在播的视频 pause、进度归零
       （用户报：生成视频任务中点播放就会暂停）。内容没变就复用同一个 Map。 */
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clipVideoSig])
  const videoOf = (f: Fragment | null | undefined) =>
    f ? clipVideoByFrag.get(f.id) || f.video_url || '' : ''
  /* 当前这一镜的成片地址。下面「换片段」的 effect 必须跟着它一起重跑 ——
     出片任务把 video_url 写回「就是当前这一镜」时，current.id 没变；不重跑
     的话这一层永远不会挂上新片子，画面就卡在出片前的首帧上
     （用户报：守着工作台等出片，任务跑完了播放器里也没引入新片段）。 */
  const curSrc = videoOf(current)
  const [failedSrc, setFailedSrc] = useState('')
  const loadFailed = !!curSrc && failedSrc === curSrc
  const [slow, setSlow] = useState(false)
  const retryable = loadFailed || slow
  const { '--sf-ar': previewAspect, ...frame } = frameStyle(ratio, mediaDimensions[curSrc])

  const idx = current ? frags.findIndex((f) => f.id === current.id) : -1
  const gi = idx >= 0 ? lay.groupOf[idx] : -1
  /* 整段合成时，段内任何一镜都代表整段：上一/下一镜直接跨到相邻片段 */
  const curClipVideo = !!current && clipVideoByFrag.has(current.id)
  /* 下一段 / 上一段 = 「后面（前面）第一条真能播的镜」。
     逐镜连播时后面的镜常常还没出片，取「紧邻的下一镜」会正好停在没片的那一镜上
     （用户报：一段放完不会自动接下一段）。所以跳过空档，跨片段找能播的那条。
     片段级成片时，段内任何一镜都代表整段，直接跨到相邻片段。 */
  const next = curClipVideo
    ? clips.slice(gi + 1).flatMap((c) => c.fragments).find((f) => videoOf(f)) ?? null
    : idx >= 0
      ? frags.slice(idx + 1).find((f) => videoOf(f)) ?? null
      : null
  const prev = curClipVideo
    ? clips.slice(0, gi).reverse().flatMap((c) => [...c.fragments].reverse()).find((f) => videoOf(f)) ?? null
    : idx > 0
      ? frags.slice(0, idx).reverse().find((f) => videoOf(f)) ?? null
      : null

  const hasVideo = !!videoOf(current)
  /* 这一镜没片子、后面也没有可播的片子时，播放键就是个死键 ——
     以前点了静默 return，用户以为是播放器坏了（图43「点了不能播放」）。
     现在把它禁掉并在 title 里说清原因。 */
  const playTarget = hasVideo ? null : frags.slice(idx + 1).find((f) => videoOf(f)) ?? null
  const canPlay = hasVideo || !!playTarget
  const curDur = dur > 0 ? dur : idx >= 0 ? lay.fragDurs[idx] : 0

  /* 在当前这一节里已经走了多远（跨镜累计）—— 走带的进度和圆点用它 */
  let inClip = 0
  if (gi >= 0) {
    for (let j = lay.clipStart[gi]; j < idx; j++) inClip += lay.fragDurs[j]
    inClip += Math.min(cur, curDur)
  }
  const curClipDur = gi >= 0 ? lay.clipDurs[gi] : 0
  const pct = curClipDur > 0 ? clamp01(inClip / curClipDur) * 100 : 0
  const elapsed = (gi >= 0 ? lay.clipBegin[gi] : 0) + inClip

  const fragOf = (i: number) => (layers[i] ? byId.get(layers[i]) ?? null : null)
  const srcOf = (i: number) => {
    const u = videoOf(fragOf(i))
    return u ? videoUrl(u) : ''
  }
  const posterOf = (i: number) => {
    const f = fragOf(i)
    return f?.first_frame_url ? mediaUrl(f.first_frame_url) : undefined
  }

  const activeEl = () => els[activeRef.current].current
  /* 切到空片段或等待换层时，旧视频的事件不能再推进当前片段。 */
  const isCurrentLayer = (i: number) => hasVideo && i === activeRef.current && layers[i] === current?.id

  /**
   * 切段时「要不要接着播」的判据：**保持当前播放状态**。
   * 没点过播放就一直不播（点开一段只是为了看，不该自己响起来）；
   * 已经在播就接着播（正在看的时候翻下一段，断了很别扭）。
   */
  const isPlaying = () => {
    if (loading.current) return wantPlay.current
    const el = activeEl()
    return !!el && !el.paused
  }

  /** 切活动层：顺手把另一层按停，否则两层会一起出声 */
  const show = useCallback(
    (i: number) => {
      /* 同步更新 activeRef：切换后紧跟着的 play() 会触发 onPlay，而 setActive 还没
         走完一次渲染 —— 那时 activeRef 还是旧层，onPlay 认不出「这是我」，播放
         状态就一直挂着 false（用户报：自动续下一段后按钮不显示「播放中」、大
         播放键又盖回画面上）。这里先把它改成新层，onPlay/onPause 就能对上号。 */
      activeRef.current = i
      const other = els[i === 0 ? 1 : 0].current
      if (other && !other.paused) other.pause()
      setActive(i)
    },
    [els],
  )

  /** 某一层加载出第一帧了：如果正等它，就切过去 */
  const onLayerReady = useCallback(
    (i: number, el: HTMLVideoElement) => {
      // 换层的 effect 已经选中了空闲层，但 setLayers 还没把预加载的旧地址换掉。
      // 旧视频的 readyState 不能消费新片段的定位和播放请求。
      if (wantSwap.current !== i || !current?.id || layersRef.current[i] !== current.id ||
          !curSrc || el.getAttribute('src') !== videoUrl(curSrc)) return
      wantSwap.current = NONE
      loading.current = false
      const d = el.duration
      setPosId(current?.id ?? null)
      setDur(Number.isFinite(d) && d > 0 ? d : Number(current?.duration_sec) || 0)
      const f = seekFrac.current
      seekFrac.current = null
      /* 没指定落点（没拖过走带）就从头播：这一层可能还停在上次的位置 */
      if (f != null && Number.isFinite(d) && d > 0) el.currentTime = f * d
      else el.currentTime = 0
      /* 先把新层定位到目标帧，再让它淡入，避免旧位置先露一帧再跳回开头。 */
      show(i)
      if (wantPlay.current) {
        wantPlay.current = false
        void el.play().catch(() => {
          if (activeRef.current === i && layersRef.current[i] === current?.id && el.paused) setPlaying(false)
        })
      }
      setBufferRevision((n) => n + 1)
    },
    [show, current?.id, current?.duration_sec, curSrc],
  )

  /* 换片段：决定用哪一层出画 */
  useEffect(() => {
    const id = current?.id
    setFailedSrc('')
    setSlow(false)
    setPosId(id ?? null)
    setCur(0)
    setDur(0)
    /* 自动续播时旧层还在画面上等新层就绪。此时先把 playing 落回 false，
       中间会闪回大播放键；保持播放态，等新层 onPlay 接手。 */
    if (!(wantPlay.current && videoOf(current))) setPlaying(false)

    /* 这一镜没出片（也没有片段级成片）：不往缓冲层里塞（没 src 就永远不会
       loadeddata，一塞进去 loading 就卡死了）。空着，让预热逻辑去挂下一镜。 */
    if (!id || !curSrc) {
      wantPlay.current = false
      wantSwap.current = NONE
      loading.current = false
      seekFrac.current = null
      const previous = activeEl()
      if (previous && !previous.paused) previous.pause()
      return
    }

    const ls = layersRef.current
    const found = ls.indexOf(id)
    if (found >= 0) {
      /* 这镜已经在某个层里（多半就是预热好的下一镜）→ 直接切，不重新加载 */
      wantSwap.current = NONE
      loading.current = false
      const el = els[found].current
      if (el) {
        // 预热时失败只在选中这一段后提示，不能让自动连播卡在「播放中」。
        if (el.error && el.getAttribute('src') === videoUrl(curSrc)) {
          wantPlay.current = false
          seekFrac.current = null
          setPlaying(false)
          setFailedSrc(curSrc)
          show(found)
          return
        }
        // 已挂上预热地址但还没有时长，保留拖动比例，等首帧到达后再定位。
        if (!el.error && el.readyState < HTMLMediaElement.HAVE_METADATA) {
          activeEl()?.pause()
          loading.current = true
          wantSwap.current = found
          return
        }
        const d = el.duration
        setPosId(id)
        setDur(Number.isFinite(d) && d > 0 ? d : Number(current?.duration_sec) || 0)
        const f = seekFrac.current
        seekFrac.current = null
        /* 不显式跳段（没拖走带）时一律从 0 开始。以前这里不动 currentTime：
           这一层是双缓冲留下的，里面还停在上次播到的位置，于是切回来会从中途接着
           播，而进度条已经被 setCur(0) 归零 —— 看着就是「跳到中间了」。
           （用户报：第二段放了一半，切第一段再切回来会跳到中间。） */
        if (f != null && Number.isFinite(d) && d > 0) el.currentTime = f * d
        else el.currentTime = 0
        /* 同上：先落到目标帧，再切可见层。 */
        show(found)
        if (wantPlay.current) {
          wantPlay.current = false
          void el.play().catch(() => {})
        } else {
          el.pause()
        }
      }
      return
    }

    /* 两层都没这镜 → 让空闲层去加载，加载好再切（期间画面停在上一层，不黑） */
    const idle = ls[0] === '' ? 0 : ls[1] === '' ? 1 : activeRef.current === 0 ? 1 : 0
    activeEl()?.pause()
    loading.current = true
    wantSwap.current = idle
    setLayers((p) => {
      if (p[idle] === id) return p
      const n: [string, string] = [p[0], p[1]]
      n[idle] = id
      return n
    })
    // Other clips finishing must not pause or rewind the current source.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current?.id, curSrc])

  // 首帧迟迟不到时提供手动重试。慢网请求仍可正常完成，不能自动中断它。
  useEffect(() => {
    const id = current?.id
    if (!id || !curSrc || retryable) return
    const timeout = window.setTimeout(() => {
      const video = els[layersRef.current.indexOf(id)]?.current
      if (video && !video.error && video.readyState < 2 && !video.currentTime) setSlow(true)
    }, 8000)
    return () => window.clearTimeout(timeout)
  }, [current?.id, curSrc, retryable, els])

  /* setLayers 之后 DOM 才真正换 src。若那一层恰好早就是这个源、早就解码完了，
     `loadeddata` 不会再触发一次 —— 在这儿补一刀，免得切换一直等在那儿不落地。 */
  useEffect(() => {
    const i = wantSwap.current
    if (i === NONE) return
    const el = els[i].current
    if (!el || !el.getAttribute('src')) return
    if (el.readyState >= 2) onLayerReady(i, el)
  }, [layers, els, onLayerReady])

  /* 活动层定了之后，把下一镜塞进空闲层预热 —— 这就是「切段不顿」的来源。
     要等淡出结束再换那层的 src：它这会儿还在往 0 淡，立刻换源会在渐隐过程中
     闪出新片子的画面（正好叠在进来的那层上，很脏）。 */
  useEffect(() => {
    if (loading.current) return
    const idle = active === 0 ? 1 : 0
    const want = (next ?? prev)?.id ?? ''
    if (layersRef.current[idle] === want) return
    const t = window.setTimeout(() => {
      setLayers((p) => {
        if (p[idle] === want) return p
        const n: [string, string] = [p[0], p[1]]
        n[idle] = want
        return n
      })
    }, SWAP_MS + 40)
    return () => window.clearTimeout(t)
  }, [active, next?.id, prev?.id, bufferRevision])

  const go = useCallback(
    (target: Fragment | null, autoplay: boolean) => {
      if (!target || !videoOf(target)) return
      wantPlay.current = autoplay
      onSelect(target.id)
    },
    [onSelect, clipVideoByFrag],
  )

  /** 切到第 g 个片段、落在节内 f 比例处（拖走带/点走带共用）。
      片段内可能有好几镜，这里把它换算成「具体哪一镜 + 镜内比例」。 */
  const applyPos = useCallback(
    (g: number, f: number) => {
      const c = clips[g]
      if (!c || !c.fragments.length) return
      /* 片段级成片：这一段就是一条视频，走带比例直接落在整条上 */
      if (clipVideos[c.index]) {
        const lead = c.fragments[0]
        const ti = frags.findIndex((x) => x.id === lead.id)
        if (ti !== idx) {
          seekFrac.current = f
          if (lastSeg.current === ti) return
          lastSeg.current = ti
          wantPlay.current = isPlaying()
          onSelect(lead.id)
          return
        }
        lastSeg.current = ti
        if (loading.current) {
          seekFrac.current = f
          return
        }
        const cvEl = activeEl()
        if (!cvEl) return
        cvEl.currentTime = f * (cvEl.duration || 0)
        setPosId(lead.id)
        setCur(cvEl.currentTime)
        return
      }
      const pos = f * lay.clipDurs[g]
      let acc = 0
      let k = 0
      let frac = 0
      for (let j = 0; j < c.fragments.length; j++) {
        const d = clipDur(c.fragments[j])
        if (pos <= acc + d || j === c.fragments.length - 1) {
          k = j
          frac = d > 0 ? clamp01((pos - acc) / d) : 0
          break
        }
        acc += d
      }
      const t = c.fragments[k]
      const ti = frags.findIndex((x) => x.id === t.id)
      if (ti !== idx) {
        seekFrac.current = frac
        if (lastSeg.current === ti) return
        lastSeg.current = ti
        /* 拖着换段也遵守「保持播放状态」—— 暂停时拖走带不该突然响起来 */
        wantPlay.current = !!t.video_url && isPlaying()
        onSelect(t.id)
        return
      }
      lastSeg.current = ti
      if (loading.current) {
        seekFrac.current = frac
        return
      }
      const el = activeEl()
      if (!el || !curDur) return
      el.currentTime = frac * curDur
      setPosId(frags[idx]?.id ?? null)
      setCur(el.currentTime)
      // eslint-disable-next-line react-hooks/exhaustive-deps
    },
    [clips, lay, frags, idx, curDur, onSelect, clipVideos],
  )

  /** 指针横坐标落在走带哪一节的哪个比例上（节与节之间的缝归到前一节尾部） */
  function segAt(clientX: number) {
    const track = trackRef.current
    if (!track) return null
    const segs = track.querySelectorAll<HTMLElement>('.sf-fseg')
    if (!segs.length) return null
    for (let i = 0; i < segs.length - 1; i++) {
      const r = segs[i].getBoundingClientRect()
      if (clientX <= r.right) return { i, f: clamp01((clientX - r.left) / r.width) }
    }
    const r = segs[segs.length - 1].getBoundingClientRect()
    return { i: segs.length - 1, f: clamp01((clientX - r.left) / r.width) }
  }

  function onDown(e: React.PointerEvent<HTMLDivElement>) {
    const p = segAt(e.clientX)
    if (!p) return
    ptr.current = true
    draggingRef.current = true
    setDragging(true)
    lastSeg.current = NONE
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {
      /* 拿不到捕获也能拖，只是指针滑出去会断 */
    }
    applyPos(p.i, p.f)
  }

  function onMove(e: React.PointerEvent<HTMLDivElement>) {
    if (!draggingRef.current) return
    const p = segAt(e.clientX)
    if (p) applyPos(p.i, p.f)
  }

  function onUp(e: React.PointerEvent<HTMLDivElement>) {
    if (!draggingRef.current) return
    draggingRef.current = false
    setDragging(false)
    lastSeg.current = NONE
    try {
      e.currentTarget.releasePointerCapture(e.pointerId)
    } catch {
      /* 没捕获成功就没什么可放的 */
    }
  }

  async function toggle() {
    /* 这一镜没出片时 `<video>` 里的 src 是空的。三种处理：
       后面某一镜有片子 → 顺延过去接着播；
       还没有成片 → 问一句要不要先出片（出完就能播）。 */
    if (!hasVideo) {
      if (playTarget) {
        wantPlay.current = true
        onSelect(playTarget.id)
        return
      }
      if (onGenerate) {
        onGenerate()
        return
      }
      toast.push(emptyHint)
      return
    }
    // 加载期间展示的是上一段的停帧。把播放意图留给新片，不能重新播放旧片。
    if (loading.current) {
      if (slow && wantSwap.current !== NONE) {
        setSlow(false)
        wantPlay.current = true
        els[wantSwap.current].current?.load()
      } else {
        wantPlay.current = !wantPlay.current
      }
      setPlaying(wantPlay.current)
      setAutoNext(wantPlay.current)
      return
    }
    const el = activeEl()
    if (!el) return
    if (retryable && isCurrentLayer(activeRef.current)) {
      setSlow(false)
      setFailedSrc('')
      el.load()
    }
    if (el.paused) {
      /* 重新开播就把「播完自动接下一镜」打开 —— 否则暂停过一次之后，
         合并片段再也连不起来（用户会以为合并没生效）。 */
      setAutoNext(true)
      void el.play().catch(() => {})
    } else {
      setAutoNext(false)
      el.pause()
    }
  }

  /** ←/→ 切**片段**（保持当前播放状态），空格播放/暂停 */
  function onKey(e: React.KeyboardEvent) {
    if (replay && e.key === 'Escape') {
      e.stopPropagation()
      onReplay?.(null)
      return
    }
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      // 播放器有焦点时别让方向键去滚页面
      e.preventDefault()
      const c = clips[gi + (e.key === 'ArrowRight' ? 1 : -1)]
      if (!c) return
      const t = c.fragments.find((x) => videoOf(x)) ?? c.fragments[0]
      if (!t) return
      /* 在播就接着播，暂停就保持暂停 —— 翻着看不该自己响起来 */
      wantPlay.current = !!videoOf(t) && isPlaying()
      onSelect(t.id)
    } else if (e.key === ' ' || e.key === 'k') {
      e.preventDefault()
      void toggle()
    }
  }

  if (!current)
    return (
      <div className="sf-player" style={frame}>
        {fallback ?? <span className="ph">🎬</span>}
      </div>
    )

  return (
    <div className={`sf-fplayer${previewAspect && previewAspect < 1 ? ' is-portrait' : ''}`} style={{ '--sf-ar': previewAspect } as React.CSSProperties} tabIndex={0} onKeyDown={onKey} aria-label="分镜播放器">
      <div className="sf-player" style={frame}>
        {/* 抖音式：点整块画面播/停，暂停时中间压一个大播放键；底部那排不再放小播放键。
            打磨17：这一段没出片、后面也没有出好的段时不画这颗键（原来画着、点了没反应），画面底下那行字说明怎么办 */}
        {canPlay ? (
          <button
            type="button"
            className={`sf-playbig${playing ? ' on' : ''}`}
            onClick={() => void toggle()}
            title={retryable ? '只重试播放，保留当前成片' : playing ? '暂停' : hasVideo ? '播放' : '这一段还没出片，点了会跳到后面已出好的段播放'}
            aria-label={retryable ? '重新加载视频' : playing ? '暂停' : '播放'}
          >
            {retryable ? <span className="sf-player-retry">
              <span role="status">{loadFailed ? '视频加载失败' : '视频加载较慢'}</span>
              <strong><RotateCw size={15} aria-hidden="true" />重新加载</strong>
            </span> : hasVideo && layers[active] !== current.id ? <span className="sf-player-retry">
              <span role="status">正在加载片段 {String(gi + 1).padStart(2, '0')}</span>
              <strong>{playing ? <IconPause size={15} /> : <IconPlay size={15} />}{playing ? '取消播放' : '加载后播放'}</strong>
            </span> : <span className="sf-playbig-icon">
              {playing ? <IconPause size={24} /> : <IconPlay size={28} />}
            </span>}
          </button>
        ) : null}
        {onReplaceFirstFrame ? (
          <>
            <button
              type="button"
              className="sf-iconbtn sf-player-more"
              title="更多"
              aria-label="更多"
              aria-expanded={moreOpen}
              onClick={(e) => {
                e.stopPropagation()
                setMoreOpen((open) => !open)
              }}
            >
              <span className="sf-more-dots" aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
            </button>
            {moreOpen ? (
              <div
                className="sf-player-more-menu"
                onClick={(e) => e.stopPropagation()}
              >
                <button
                  type="button"
                  onClick={() => {
                    setMoreOpen(false)
                    onReplaceFirstFrame()
                  }}
                >
                  更换首帧
                </button>
              </div>
            ) : null}
          </>
        ) : null}
        {/* 抖音式：点整块画面播/停，暂停时中间是大播放键 */}
        {/* 双缓冲：两层常驻（哪怕暂时没挂片子也留着元素），谁「在」谁出画。
            常驻是有意的 —— 元素一卸载，缓冲和解码器就没了，预热白做。 */}
        {[0, 1].map((i) => {
          const el = els[i]
          return (
            <video
              key={i}
              ref={el}
              className={`sf-vlayer${i === active && hasVideo ? ' on' : ''}`}
              src={srcOf(i) || undefined}
              poster={posterOf(i)}
              playsInline
              preload="auto"
              onLoadedData={(e) => {
                if (isCurrentLayer(i) || wantSwap.current === i) setSlow(false)
                onLayerReady(i, e.currentTarget)
              }}
              /* 这段源坏了：别把切换卡在这儿，直接放行到它（至少显示 poster） */
              onError={(e) => {
                if (!isCurrentLayer(i) && wantSwap.current !== i) return
                if (layersRef.current[i] !== current?.id || !curSrc || e.currentTarget.getAttribute('src') !== videoUrl(curSrc)) return
                setSlow(false)
                wantPlay.current = false
                seekFrac.current = null
                setPlaying(false)
                setFailedSrc(curSrc)
                if (wantSwap.current !== i) return
                wantSwap.current = NONE
                loading.current = false
                show(i)
                setBufferRevision((n) => n + 1)
              }}
              onLoadedMetadata={(e) => {
                const video = e.currentTarget
                const source = videoOf(fragOf(i))
                if (source && video.videoWidth > 0 && video.videoHeight > 0) {
                  setMediaDimensions((previous) => ({
                    ...previous, [source]: { width: video.videoWidth, height: video.videoHeight },
                  }))
                }
                if (!isCurrentLayer(i)) return
                const d = e.currentTarget.duration
                setPosId(current.id)
                setDur(Number.isFinite(d) && d > 0 ? d : Number(current.duration_sec) || 0)
              }}
              onPlay={e => {
                if (suspended) return e.currentTarget.pause()
                if (isCurrentLayer(i)) setPlaying(true)
              }}
              onPause={(e) => {
                if (!isCurrentLayer(i)) return
                /* 自然播完会紧跟 onEnded 续下一段，浏览器也可能先发一次
                   pause。这里别把播放态落下去，否则切段瞬间大播放键会闪回。 */
                if (e.currentTarget.ended && autoNext && next && videoOf(next)) return
                setPlaying(false)
              }}
              onTimeUpdate={(e) => {
                if (!isCurrentLayer(i)) return
                setPosId(current.id)
                setCur(e.currentTarget.currentTime)
              }}
              onEnded={() => {
                if (!isCurrentLayer(i)) return
                if (suspended || (replay && onReplay)) return
                /* 有下一段就直接续上，别先把 playing 落回 false —— 中间那一帧里
                   大播放键会闪回画面上（用户报：切段时「播放框会跳」）。接着播的
                   状态由新层的 onPlay 接管；真没得续了才落回暂停态。
                   （合并片段里接着放下一镜、片段末尾再滚到下一片段，都是这一条） */
                if (autoNext && next && videoOf(next)) {
                  setPlaying(true)
                  go(next, true)
                  return
                }
                setPlaying(false)
              }}
            />
          )
        })}

        {/* 这一镜没出片：退回首帧/占位 */}
        {!hasVideo &&
          (current.first_frame_url ? (
            <img className="sf-vstill" src={thumbUrl(current.first_frame_url, 720)} alt="" decoding="async" />
          ) : !playTarget ? (
            <div className="sf-preview-empty" role="status">
              <Clapperboard size={32} strokeWidth={1.5} aria-hidden="true" />
              <span>{emptyHint}</span>
            </div>
          ) : null)}
        {!hasVideo && (current.first_frame_url || playTarget) ? (
          <span style={NO_FILM_TIP} aria-live="polite">
            {playTarget ? '点击播放下一段已生成的视频' : emptyHint}
          </span>
        ) : null}
      </div>

      {/* 走带：按片段切节 —— ▶ ▮▮▮ ▮▮▮ 片段 n/N 00:07/00:26
          整条可拖：按住横向拖 = 连续擦洗，拖过界就切到那节并落点。 */}
      {replay && onReplay ? (
        <ShotReplayBar videoRef={isCurrentLayer(active) ? els[active] : null}
          shot={replay} time={cur} duration={dur} onSeek={setCur} onReplay={onReplay} />
      ) : (
      <div className="sf-fbar">

        <div
          ref={trackRef}
          className={`sf-ftrack${dragging ? ' drag' : ''}`}
          style={{ gap: clips.length > 12 ? 2 : 4 }}
          onPointerDown={onDown}
          onPointerMove={onMove}
          onPointerUp={onUp}
          onPointerCancel={onUp}
          /* 指针事件已经处理过，别让随之而来的 click 再切一次 */
          onClickCapture={(e) => {
            if (!ptr.current) return
            ptr.current = false
            e.preventDefault()
            e.stopPropagation()
          }}
        >
          {clips.map((c, g) => {
            const past = g < gi
            const on = g === gi
            const n = c.fragments.length
            const hasAny = !!clipVideos[c.index] || c.fragments.some((f) => videoOf(f))
            return (
              <button
                key={c.fragments[0]?.id ?? g}
                type="button"
                /* 未出片的段画成灰色虚线空档：连播时会自动跳过它们（next/prev 只找有成片的镜），
                   总时长仍按整集计划算，用户能看出还差多少 */
                className={`sf-fseg${on ? ' on' : ''}${past ? ' past' : ''}${hasAny ? '' : ' empty'}`}
                style={{ flexGrow: lay.clipDurs[g] }}
                title={`分镜 ${g + 1} · ${lay.clipDurs[g]}s${n > 1 ? ` · ${n} 个镜头` : ''}${hasAny ? '' : '（未出片，连播时跳过）'}`}
                aria-current={on ? 'true' : undefined}
                /* 键盘 Enter/空格走这里；鼠标/触摸走上面的指针逻辑 */
                onClick={() => {
                  if (on) return
                  const t = c.fragments.find((x) => videoOf(x)) ?? c.fragments[0]
                  if (!t) return
                  wantPlay.current = !!videoOf(t) && isPlaying()
                  onSelect(t.id)
                }}
              >
                {past ? <span className="sf-fseg-fill" style={{ width: '100%' }} /> : null}
                {on ? (
                  <>
                    <span className="sf-fseg-fill" style={{ width: `${pct}%` }} />
                    <span className="sf-fdot" style={{ left: `${pct}%` }} />
                  </>
                ) : null}
              </button>
            )
          })}
        </div>

        <span className="sf-ftime" title={(() => {
          const missing = clips.filter((c) => !clipVideos[c.index] && !c.fragments.some((f) => videoOf(f))).length
          return missing
            ? `整集计划时长；还有 ${missing} 段没出片（走带上灰色的段），连播时自动跳过`
            : '整集时长'
        })()}>
          {clock(elapsed)}/{clock(lay.total)}
        </span>
        {onToggleExpanded && (hasVideo || expanded) ? (
          <button
            type="button"
            className="sf-iconbtn sf-player-zoom"
            title={expanded ? '缩小预览' : '放大预览'}
            aria-label={expanded ? '缩小预览' : '放大预览'}
            aria-pressed={expanded}
            onClick={(e) => {
              e.stopPropagation()
              onToggleExpanded()
            }}
          >
            {expanded ? <IconCollapse size={14} /> : <IconExpand size={14} />}
          </button>
        ) : null}
      </div>
      )}
    </div>
  )
}

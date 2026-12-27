import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { ApiError, del, downloadFile, get, mediaUrl, patch, post, thumbUrl, videoUrl } from '../lib/api'
import { useAsk, useToast } from '../lib/store'
import type { Asset, AssetStats, ListOut } from '../lib/types'
import { formatSec, formatTime } from '../lib/format'
import { isTypingTarget } from '../lib/clipboard'
import { loadLibraryProjects } from '../lib/libraryProjects'
import { assetSourceTag, assetTitle } from '../lib/assetDisplay'
import { friendlyError } from '../lib/friendlyError'
import TopBar from '../components/TopBar'
import ChipSelect, { type ChipOption } from '../components/ChipSelect'
import Empty from '../components/Empty'
import LibraryAssetDetail, { type LibraryProject } from '../components/LibraryAssetDetail'
import {
  IconCanvas,
  IconCheck,
  IconClose,
  IconDownload,
  IconImage,
  IconPause,
  IconPlay,
  IconRefresh,
  IconStar,
  IconTrash,
  IconUpload,
  IconVideo,
  IconVolume,
} from '../components/Icons'
import '../styles/assets-library.css'

/** 每次加载条数；后端 limit 上限 200 */
const PAGE = 60
const UPLOAD_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.mp4', '.mov', '.webm', '.m4v', '.mp3', '.wav', '.m4a', '.aac', '.ogg']
const PREF_KEY = 'sf_assets_prefs_v2'
const VIEW_KEY = 'sf_assets_view_v2'

const TYPES = [
  { key: '', label: '全部' },
  { key: 'image', label: '图片' },
  { key: 'video', label: '视频' },
  { key: 'audio', label: '音频' },
] as const

type Density = 's' | 'm' | 'l'
const DENSITY: { key: Density; label: string; title: string }[] = [
  { key: 's', label: '小', title: '小缩略图，一屏看更多' },
  { key: 'm', label: '中', title: '中等缩略图' },
  { key: 'l', label: '大', title: '大缩略图，看清细节' },
]

type Prefs = { type: string; projectId: string; density: Density; favorited: boolean }

function readPrefs(): Prefs {
  const fallback: Prefs = { type: '', projectId: '', density: 'm', favorited: false }
  try {
    const raw = JSON.parse(localStorage.getItem(PREF_KEY) || 'null') as Partial<Prefs> | null
    if (!raw) return fallback
    return {
      type: TYPES.some((t) => t.key === raw.type) ? (raw.type as string) : '',
      projectId: typeof raw.projectId === 'string' ? raw.projectId : '',
      density: raw.density === 's' || raw.density === 'l' ? raw.density : 'm',
      favorited: raw.favorited === true,
    }
  } catch {
    return fallback
  }
}

function writePrefs(p: Prefs) {
  try {
    localStorage.setItem(PREF_KEY, JSON.stringify(p))
  } catch {
    /* 存储不可用时只是记不住偏好 */
  }
}

type SavedView = { key: string; count: number; top: number }
function readView(): SavedView | null {
  try {
    return JSON.parse(sessionStorage.getItem(VIEW_KEY) || 'null') as SavedView | null
  } catch {
    return null
  }
}

/** 只接受站内路径，防止 ?from= 被拿去跳到外站 */
function safeBack(from: string | null): string {
  if (!from || !from.startsWith('/') || from.startsWith('//') || from.startsWith('/assets')) return ''
  return from
}

function backLabel(path: string) {
  if (path.includes('/canvas')) return '返回画布'
  if (path.startsWith('/comic/')) return '返回项目'
  return '返回'
}

/* 报错统一翻成人话（英文 / 技术原文不直接给新手看） */
const msgOf = (e: unknown) => friendlyError(e).text

/* ------------------------------------------------------------------ 卡片 */

/** 同一时间只让一个音频出声：点另一张卡片的试听会先停掉上一张 */
let activeAudio: HTMLAudioElement | null = null

function useInView<T extends Element>(root: HTMLElement | null) {
  const ref = useRef<T>(null)
  const [seen, setSeen] = useState(false)
  useEffect(() => {
    if (seen) return
    const el = ref.current
    if (!el) return
    if (typeof IntersectionObserver === 'undefined') {
      setSeen(true)
      return
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setSeen(true)
          io.disconnect()
        }
      },
      { root, rootMargin: '480px 0px' },
    )
    io.observe(el)
    return () => io.disconnect()
  }, [seen, root])
  return [ref, seen] as const
}

/** 用 id 算一组固定的波形高度，音频卡片每张长得不一样但不会每次渲染都变 */
function waveOf(id: string) {
  let h = 0
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0
  return Array.from({ length: 28 }, (_, i) => {
    h = (h * 1103515245 + 12345) >>> 0
    return 22 + ((h >>> 8) % 70) * (0.55 + 0.45 * Math.sin((i / 27) * Math.PI))
  })
}

type CardProps = {
  asset: Asset
  index: number
  selected: boolean
  selecting: boolean
  trashed: boolean
  pending: boolean
  projectTitle: string
  root: HTMLElement | null
  onOpen: (index: number) => void
  onToggle: (id: string, index: number, range: boolean) => void
  onFav: (a: Asset) => void
  onDownload: (a: Asset) => void
  onTrash: (a: Asset) => void
  onRestore: (a: Asset) => void
  onPurge: (a: Asset) => void
  onMediaError: (text: string) => void
}

/* 缩略图和原图都加载失败（文件丢了、后端没起）时的占位：不显示浏览器的破图标 */
const BROKEN_STYLE: CSSProperties = {
  position: 'absolute',
  inset: 0,
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 6,
  background: 'var(--panel-2)',
  color: '#8a8a96',
  fontSize: 12,
}

const LibCard = memo(function LibCard({
  asset,
  index,
  selected,
  selecting,
  trashed,
  pending,
  projectTitle,
  root,
  onOpen,
  onToggle,
  onFav,
  onDownload,
  onTrash,
  onRestore,
  onPurge,
  onMediaError,
}: CardProps) {
  const [ref, seen] = useInView<HTMLDivElement>(root)
  const [previewing, setPreviewing] = useState(false)
  const [playing, setPlaying] = useState(false)
  /* 库里没记时长（上传的视频）时，用浏览器读到的元数据补上角标，不显示笼统的「视频」 */
  const [metaDur, setMetaDur] = useState(0)
  /* 媒体加载失败次数：0 先用缩略图 / 预览，1 改用原文件，2 显示占位 */
  const [mediaFail, setMediaFail] = useState(0)
  const videoRef = useRef<HTMLVideoElement>(null)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const barRef = useRef<HTMLSpanElement>(null)
  const hoverTimer = useRef<number | null>(null)

  const src = asset.cdn_url || asset.url || ''
  const isVideo = asset.type === 'video'
  const isAudio = asset.type === 'audio'
  const poster = asset.thumbnail_url && asset.thumbnail_url !== src ? thumbUrl(asset.thumbnail_url, 480) : ''
  const title = assetTitle(asset)
  const sourceTag = assetSourceTag(asset)
  const size = asset.width && asset.height ? `${asset.width}×${asset.height}` : ''
  /* 超宽横幅、竖屏视频用 cover 会被裁掉一大半：比例偏离卡片太多时改成完整显示 */
  const ratio = asset.width && asset.height ? asset.width / asset.height : 0
  const fit = ratio && (ratio > 2.1 || ratio < 0.8) ? ' contain' : ''
  const wave = useMemo(() => (isAudio ? waveOf(asset.id) : []), [isAudio, asset.id])

  useEffect(
    () => () => {
      if (hoverTimer.current) window.clearTimeout(hoverTimer.current)
      const a = audioRef.current
      if (a) {
        a.pause()
        if (activeAudio === a) activeAudio = null
      }
    },
    [],
  )

  function setBar(ratio: number) {
    if (barRef.current) barRef.current.style.width = `${Math.max(0, Math.min(1, ratio)) * 100}%`
  }

  /* 视频：悬停 0.15 秒后静音播放，移开立即停并回到开头，避免划过一排卡片全都开播 */
  function enter() {
    if (!isVideo || !src) return
    if (hoverTimer.current) window.clearTimeout(hoverTimer.current)
    hoverTimer.current = window.setTimeout(() => {
      const v = videoRef.current
      if (!v) return
      setPreviewing(true)
      void v.play().catch(() => setPreviewing(false))
    }, 150)
  }
  function leave() {
    if (hoverTimer.current) window.clearTimeout(hoverTimer.current)
    if (!isVideo) return
    const v = videoRef.current
    if (v) {
      v.pause()
      try {
        v.currentTime = poster ? 0 : 0.5
      } catch {
        /* 还没加载元数据时设不了进度，忽略 */
      }
    }
    setPreviewing(false)
    setBar(0)
  }

  function toggleAudio(e: ReactMouseEvent) {
    e.stopPropagation()
    if (!src) return
    let a = audioRef.current
    if (!a) {
      a = new Audio(mediaUrl(src))
      a.preload = 'auto'
      a.addEventListener('timeupdate', () => {
        const el = audioRef.current
        if (el && el.duration) setBar(el.currentTime / el.duration)
      })
      a.addEventListener('play', () => setPlaying(true))
      a.addEventListener('pause', () => setPlaying(false))
      a.addEventListener('ended', () => {
        setPlaying(false)
        setBar(0)
      })
      a.addEventListener('error', () => {
        setPlaying(false)
        onMediaError('这段音频无法播放：文件可能已丢失或格式不受支持')
      })
      audioRef.current = a
    }
    if (a.paused) {
      if (activeAudio && activeAudio !== a) activeAudio.pause()
      activeAudio = a
      void a.play().catch(() => onMediaError('浏览器拦截了播放，请再点一次试听'))
    } else {
      a.pause()
    }
  }

  const stop = (fn: () => void) => (e: ReactMouseEvent) => {
    e.stopPropagation()
    if (!pending) fn()
  }

  return (
    <div
      ref={ref}
      className={`al-card${fit}${selected ? ' selected' : ''}${selecting ? ' selecting' : ''}${pending ? ' pending' : ''}`}
      role="button"
      tabIndex={0}
      aria-label={title}
      aria-pressed={selecting ? selected : undefined}
      onMouseEnter={enter}
      onMouseLeave={leave}
      onMouseDown={(e) => {
        if (e.shiftKey) e.preventDefault()
      }}
      onClick={(e) => {
        if (e.shiftKey || e.metaKey || e.ctrlKey || selecting) onToggle(asset.id, index, e.shiftKey)
        else onOpen(index)
      }}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return
        if (e.key === 'Enter') {
          e.preventDefault()
          onOpen(index)
        } else if (e.key === ' ') {
          e.preventDefault()
          onToggle(asset.id, index, e.shiftKey)
        }
      }}
    >
      <div className={`al-media${isAudio ? ' audio' : ''}`}>
        {seen && isVideo && src && mediaFail < 2 ? (
          <video
            ref={videoRef}
            src={mediaFail ? mediaUrl(src) : poster ? videoUrl(src) : `${videoUrl(src)}#t=0.5`}
            onError={() => setMediaFail((n) => n + 1)}
            poster={poster || undefined}
            muted
            loop
            playsInline
            preload={poster ? 'none' : 'metadata'}
            onTimeUpdate={(e) => {
              const v = e.currentTarget
              if (previewing && v.duration) setBar(v.currentTime / v.duration)
            }}
            onLoadedMetadata={(e) => {
              const d = e.currentTarget.duration
              if (!asset.duration_sec && Number.isFinite(d) && d > 0) setMetaDur(d)
            }}
          />
        ) : null}
        {seen && !isVideo && !isAudio && src && mediaFail < 2 ? (
          <img
            src={mediaFail ? mediaUrl(src) : thumbUrl(asset.thumbnail_url || src, 480)}
            alt={title}
            loading="lazy"
            decoding="async"
            draggable={false}
            onError={() => setMediaFail((n) => n + 1)}
          />
        ) : null}
        {seen && !isAudio && (!src || mediaFail >= 2) ? (
          <span className="al-broken" role="img" aria-label={src ? '文件加载失败' : '没有文件'} style={BROKEN_STYLE}>
            {isVideo ? <IconVideo size={20} /> : <IconImage size={20} />}
            {src ? '文件加载失败' : '没有文件'}
          </span>
        ) : null}
        {isAudio ? (
          <div className="al-audio">
            <div className="al-wave" aria-hidden>
              {wave.map((h, i) => (
                <i key={i} style={{ height: `${h}%` }} />
              ))}
            </div>
            <button
              className={`al-audio-play${playing ? ' on' : ''}`}
              title={playing ? '暂停试听' : '试听'}
              aria-label={playing ? '暂停试听' : '试听'}
              onClick={toggleAudio}
            >
              {playing ? <IconPause size={16} /> : <IconPlay size={16} />}
            </button>
          </div>
        ) : null}
        {!seen && !isAudio ? <span className="al-ph" aria-hidden /> : null}

        {isVideo || isAudio ? (
          <span className="al-badge-type" aria-hidden>
            {isVideo ? <IconVideo size={11} /> : <IconVolume size={11} />}
            {asset.duration_sec || metaDur ? formatSec(asset.duration_sec || metaDur) : isVideo ? '视频' : '音频'}
          </span>
        ) : null}
        {(isVideo || isAudio) && <span className="al-progress"><span ref={barRef} /></span>}

        <button
          className={`al-check${selected ? ' on' : ''}`}
          title={selected ? '取消选择' : '选择（按住 Shift 可连选）'}
          aria-label={selected ? '取消选择' : '选择'}
          onClick={(e) => {
            e.stopPropagation()
            onToggle(asset.id, index, e.shiftKey)
          }}
        >
          {selected ? <IconCheck size={11} /> : null}
        </button>

        {asset.is_favorited && !trashed ? (
          <span className="al-fav-badge" title="已收藏">
            <IconStar size={11} />
          </span>
        ) : null}

        <div className="al-acts">
          {trashed ? (
            <>
              <button className="al-act" title="恢复" aria-label="恢复" disabled={pending} onClick={stop(() => onRestore(asset))}>
                <IconRefresh size={13} />
              </button>
              <button className="al-act danger" title="彻底删除" aria-label="彻底删除" disabled={pending} onClick={stop(() => onPurge(asset))}>
                <IconTrash size={13} />
              </button>
            </>
          ) : (
            <>
              <button
                className={`al-act${asset.is_favorited ? ' fav' : ''}`}
                title={asset.is_favorited ? '取消收藏' : '收藏'}
                aria-label={asset.is_favorited ? '取消收藏' : '收藏'}
                disabled={pending}
                onClick={stop(() => onFav(asset))}
              >
                <IconStar size={13} />
              </button>
              <button className="al-act" title={src ? '下载' : '这个素材没有文件，不能下载'} aria-label="下载" disabled={pending || !src} onClick={stop(() => onDownload(asset))}>
                <IconDownload size={13} />
              </button>
              <button className="al-act" title="移入回收站" aria-label="移入回收站" disabled={pending} onClick={stop(() => onTrash(asset))}>
                <IconTrash size={13} />
              </button>
            </>
          )}
        </div>
        {pending ? <span className="al-pending"><span className="sf-spin" /></span> : null}
      </div>

      <div className="al-body">
        <div className="al-title" title={title}>{title}</div>
        <div className="al-meta">
          {sourceTag && <span className="al-src-tag" title="来源">{sourceTag}</span>}
          <span className="al-ellipsis" title={projectTitle || (asset.project_id ? '' : '未归属项目')}>
            {projectTitle || (asset.project_id ? '项目' : size || '未归属项目')}
          </span>
          <span className="al-time">{formatTime(asset.created_at)}</span>
        </div>
      </div>
    </div>
  )
})

/* ------------------------------------------------------------------ 页面 */

export default function Assets() {
  const toast = useToast()
  const ask = useAsk()
  const nav = useNavigate()
  const [params, setParams] = useSearchParams()
  /** 从画布「从素材库添加」等入口带参数进来：按参数筛选，并且不覆盖用户平时记住的筛选 */
  const entry = useRef(params.has('project_id') || params.has('type') || params.has('from'))
  const initial = useMemo<Prefs>(() => {
    const saved = readPrefs()
    if (!entry.current) return saved
    const t = params.get('type') || ''
    return {
      ...saved,
      type: TYPES.some((x) => x.key === t) ? t : '',
      projectId: params.get('project_id') || '',
      favorited: false,
    }
    // 只在首次进入时读取
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const backPath = safeBack(params.get('from'))

  const [type, setType] = useState(initial.type)
  const [projectId, setProjectId] = useState(initial.projectId)
  const [favorited, setFavorited] = useState(initial.favorited)
  const [trashed, setTrashed] = useState(false)
  const [density, setDensity] = useState<Density>(initial.density)
  const [q, setQ] = useState('')
  const [query, setQuery] = useState('')

  const [items, setItems] = useState<Asset[]>([])
  const [total, setTotal] = useState(0)
  const [stats, setStats] = useState<AssetStats | null>(null)
  const [projects, setProjects] = useState<LibraryProject[]>([])
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [moreError, setMoreError] = useState(false)
  const [error, setError] = useState('')

  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [pending, setPending] = useState<Set<string>>(() => new Set())
  const [batchBusy, setBatchBusy] = useState<'' | 'download' | 'delete' | 'restore' | 'purge' | 'fav' | 'canvas'>('')
  const [batchNote, setBatchNote] = useState('')
  const [detailId, setDetailId] = useState<string | null>(null)
  const [uploading, setUploading] = useState<{ done: number; total: number } | null>(null)
  const [dragOver, setDragOver] = useState(false)

  const scrollRef = useRef<HTMLDivElement>(null)
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const sentinelRef = useRef<HTMLDivElement>(null)
  const seq = useRef(0)
  const statsSeq = useRef(0)
  const statsScope = useRef({ trashed, projectId })
  statsScope.current = { trashed, projectId }
  const itemsRef = useRef(items)
  itemsRef.current = items
  const totalRef = useRef(total)
  totalRef.current = total
  const anchor = useRef<number | null>(null)
  const loadingMoreRef = useRef(false)
  const composing = useRef(false)
  const queryTimer = useRef<number | null>(null)
  const dragDepth = useRef(0)

  const filterKey = JSON.stringify({ type, projectId, favorited, trashed, query })
  const restore = useRef<SavedView | null>(null)
  if (restore.current === null) {
    const v = readView()
    restore.current = v && v.key === filterKey ? v : { key: '', count: 0, top: 0 }
  }
  const pendingScroll = useRef(restore.current.top > 0 ? restore.current.top : 0)

  /* 记住筛选偏好（从外部入口带参数进来时不写，免得把平时的习惯改掉） */
  useEffect(() => {
    if (entry.current) return
    writePrefs({ type, projectId, density, favorited })
  }, [type, projectId, density, favorited])
  useEffect(() => {
    if (!entry.current) return
    try {
      const saved = readPrefs()
      writePrefs({ ...saved, density })
    } catch {
      /* ignore */
    }
  }, [density])

  /* 地址栏跟着筛选走：刷新页面、从别处返回都还是这一组筛选 */
  useEffect(() => {
    const next = new URLSearchParams(params)
    const set = (k: string, v: string) => (v ? next.set(k, v) : next.delete(k))
    set('type', type)
    set('project_id', projectId)
    if (next.toString() !== params.toString()) setParams(next, { replace: true })
  }, [type, projectId, params, setParams])

  const projectMap = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects])

  useEffect(() => {
    let alive = true
    loadLibraryProjects(trashed)
      .then((list) => {
        if (alive) setProjects(list)
      })
      .catch(() => {
        /* 拿不到项目名只影响显示，不打断主流程 */
      })
    return () => {
      alive = false
    }
  }, [trashed])

  const fetchList = useCallback(
    (offset: number, limit: number) =>
      get<ListOut<Asset>>('/assets', {
        type: type || undefined,
        favorited: favorited ? true : undefined,
        trashed,
        q: query || undefined,
        project_id: projectId || undefined,
        limit,
        offset,
      }),
    [type, favorited, trashed, query, projectId],
  )

  const refreshStats = useCallback(async () => {
    const my = ++statsSeq.current
    const scope = statsScope.current
    try {
      const result = await get<AssetStats>('/assets/stats', {
        trashed: scope.trashed, project_id: scope.projectId || undefined,
      })
      if (my === statsSeq.current && scope.projectId === statsScope.current.projectId &&
          scope.trashed === statsScope.current.trashed) setStats(result)
    } catch {
      // 统计读取失败时列表仍可操作。
    }
  }, [])

  useEffect(() => {
    setStats(null)
  }, [trashed, projectId])

  const reload = useCallback(
    async (keepCount = false) => {
      const my = ++seq.current
      void refreshStats()
      setLoading(true)
      setError('')
      setMoreError(false)
      const want = keepCount ? itemsRef.current.length : restore.current?.count || 0
      const limit = Math.min(200, Math.max(PAGE, want))
      try {
        const list = await fetchList(0, limit)
        if (my !== seq.current) return
        const got = Array.isArray(list?.items) ? list.items.filter((a) => !!a && typeof a.id === 'string') : []
        setItems(got)
        setTotal(list?.total ?? got.length)
        const live = new Set(got.map((a) => a.id))
        setSelected((prev) => {
          const next = new Set([...prev].filter((id) => live.has(id)))
          return next.size === prev.size ? prev : next
        })
      } catch (e) {
        if (my === seq.current) setError(msgOf(e))
      } finally {
        if (my === seq.current) setLoading(false)
        if (restore.current) restore.current.count = 0
      }
    },
    [fetchList, refreshStats],
  )

  const libraryView = useRef({ filterKey, q, reload })
  libraryView.current = { filterKey, q, reload }

  useEffect(() => {
    void reload()
  }, [reload])

  /* 换筛选回到顶部；首次进入且是同一组筛选时恢复上次的滚动位置 */
  const firstFilter = useRef(true)
  useEffect(() => {
    if (firstFilter.current) {
      firstFilter.current = false
      return
    }
    pendingScroll.current = 0
    anchor.current = null
    scrollRef.current?.scrollTo({ top: 0 })
  }, [filterKey])

  useLayoutEffect(() => {
    if (loading || !pendingScroll.current || !scrollRef.current) return
    scrollRef.current.scrollTop = pendingScroll.current
    pendingScroll.current = 0
  }, [loading, items.length])

  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    let raf = 0
    const save = () => {
      raf = 0
      try {
        sessionStorage.setItem(
          VIEW_KEY,
          JSON.stringify({ key: filterKey, count: itemsRef.current.length, top: el.scrollTop }),
        )
      } catch {
        /* ignore */
      }
    }
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(save)
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      el.removeEventListener('scroll', onScroll)
      if (raf) cancelAnimationFrame(raf)
    }
  }, [filterKey])

  const loadMore = useCallback(async () => {
    if (loadingMoreRef.current) return
    const cur = itemsRef.current
    if (cur.length >= totalRef.current) return
    loadingMoreRef.current = true
    setLoadingMore(true)
    setMoreError(false)
    const my = seq.current
    try {
      const list = await fetchList(cur.length, PAGE)
      if (my !== seq.current) return
      setItems((prev) => {
        const ids = new Set(prev.map((a) => a.id))
        const more = Array.isArray(list?.items) ? list.items.filter((a) => !!a && typeof a.id === 'string') : []
        return [...prev, ...more.filter((a) => !ids.has(a.id))]
      })
      if (list.total != null) setTotal(list.total)
    } catch (e) {
      if (my === seq.current) {
        setMoreError(true)
        toast.err(`加载更多素材失败：${msgOf(e)}。可点列表底部的「重新加载」再试`)
      }
    } finally {
      loadingMoreRef.current = false
      setLoadingMore(false)
    }
  }, [fetchList, toast])

  /* 滚到底部附近自动加载下一批 */
  useEffect(() => {
    const el = sentinelRef.current
    if (!el || loading || moreError || typeof IntersectionObserver === 'undefined') return
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) void loadMore()
      },
      { root: scrollRef.current, rootMargin: '900px 0px' },
    )
    io.observe(el)
    return () => io.disconnect()
  }, [loading, moreError, loadMore, items.length])

  /* ------------------------------------------------ 搜索（中文输入法友好） */
  function scheduleQuery(value: string, now = false) {
    if (queryTimer.current) window.clearTimeout(queryTimer.current)
    if (now) {
      setQuery(value.trim())
      return
    }
    queryTimer.current = window.setTimeout(() => setQuery(value.trim()), 300)
  }
  useEffect(
    () => () => {
      if (queryTimer.current) window.clearTimeout(queryTimer.current)
    },
    [],
  )

  /* ------------------------------------------------ 单个操作 */
  const markPending = useCallback((id: string, on: boolean) => {
    setPending((prev) => {
      const next = new Set(prev)
      if (on) next.add(id)
      else next.delete(id)
      return next
    })
  }, [])

  const removeLocal = useCallback((ids: string[]) => {
    const gone = new Set(ids)
    setItems((prev) => prev.filter((a) => !gone.has(a.id)))
    setTotal((t) => Math.max(0, t - ids.length))
    setSelected((prev) => {
      if (![...prev].some((id) => gone.has(id))) return prev
      return new Set([...prev].filter((id) => !gone.has(id)))
    })
    setDetailId((cur) => {
      if (!cur || !gone.has(cur)) return cur
      const list = itemsRef.current
      const i = list.findIndex((a) => a.id === cur)
      const next = list.slice(i + 1).find((a) => !gone.has(a.id)) || list.slice(0, i).reverse().find((a) => !gone.has(a.id))
      return next ? next.id : null
    })
  }, [])

  const patchLocal = useCallback((asset: Asset) => {
    setItems((prev) => prev.map((a) => (a.id === asset.id ? { ...a, ...asset } : a)))
  }, [])

  const finishRemoval = useCallback((view: number, ids: string[]) => {
    if (view !== seq.current) {
      void libraryView.current.reload(true)
      return
    }
    removeLocal(ids)
    void refreshStats()
  }, [removeLocal, refreshStats])

  const toggleFav = useCallback(
    async (a: Asset) => {
      const view = seq.current
      const next = !a.is_favorited
      markPending(a.id, true)
      patchLocal({ ...a, is_favorited: next })
      try {
        await patch(`/assets/${a.id}`, { is_favorited: next })
        if (view === seq.current && favorited && !next) removeLocal([a.id])
      } catch (e) {
        if (view === seq.current) patchLocal({ ...a, is_favorited: !next })
        toast.err(`${next ? '收藏' : '取消收藏'}失败：${msgOf(e)}`)
      } finally {
        markPending(a.id, false)
        void refreshStats()
      }
    },
    [favorited, markPending, patchLocal, refreshStats, removeLocal, toast],
  )

  const downloadOne = useCallback(
    async (a: Asset) => {
      const src = a.cdn_url || a.url
      if (!src) {
        toast.err('这个素材没有可下载的文件')
        return
      }
      markPending(a.id, true)
      try {
        if (await downloadFile(src, a.title || a.id)) toast.ok('素材已保存到本地')
      } catch (e) {
        toast.err(`下载失败：${msgOf(e)}`)
      } finally {
        markPending(a.id, false)
      }
    },
    [markPending, toast],
  )

  /* 移入回收站后提示条上带「撤销」：恢复这些素材并按原数量重读列表 */
  const undoTrash = useCallback(
    async (ids: string[]) => {
      const res = await Promise.allSettled(ids.map((id) => post(`/assets/${id}/restore`)))
      const bad = res.filter((r) => r.status === 'rejected').length
      if (bad) toast.err(`有 ${bad} 个没恢复成功，可到「回收站」里手动恢复`)
      else toast.ok(ids.length > 1 ? `已撤销，${ids.length} 个素材已恢复` : '已撤销，素材已恢复')
      void libraryView.current.reload(true)
    },
    [toast],
  )

  const trashOne = useCallback(
    async (a: Asset) => {
      const view = seq.current
      markPending(a.id, true)
      try {
        await del(`/assets/${a.id}`)
        finishRemoval(view, [a.id])
        toast.ok('已移入回收站，可在「回收站」里恢复', { ms: 8000, action: { label: '撤销', onClick: () => void undoTrash([a.id]) } })
      } catch (e) {
        toast.err(`删除失败：${msgOf(e)}`)
      } finally {
        markPending(a.id, false)
      }
    },
    [markPending, finishRemoval, toast, undoTrash],
  )

  const restoreOne = useCallback(
    async (a: Asset) => {
      const view = seq.current
      markPending(a.id, true)
      try {
        await post(`/assets/${a.id}/restore`)
        finishRemoval(view, [a.id])
        toast.ok('已恢复到素材库')
      } catch (e) {
        toast.err(`恢复失败：${msgOf(e)}`)
      } finally {
        markPending(a.id, false)
      }
    },
    [markPending, finishRemoval, toast],
  )

  const purgeOne = useCallback(
    async (a: Asset) => {
      const view = seq.current
      const yes = await ask.confirm({
        title: '彻底删除这个素材？',
        body: '文件会从电脑上删除且无法恢复；已经引用它的分镜会失去这张素材。',
        okText: '彻底删除',
        danger: true,
      })
      if (!yes) return
      markPending(a.id, true)
      try {
        await del(`/assets/${a.id}/purge`)
        finishRemoval(view, [a.id])
        toast.ok('已彻底删除')
      } catch (e) {
        if (e instanceof ApiError && (e.status === 409 || e.status === 404)) {
          void libraryView.current.reload(true)
          toast.warn(e.status === 409 ? '素材已不在回收站，已保留' : '素材已不存在')
        } else toast.err(`删除失败：${msgOf(e)}`)
      } finally {
        markPending(a.id, false)
      }
    },
    [ask, markPending, finishRemoval, toast],
  )

  const mediaError = useCallback((text: string) => toast.warn(text), [toast])

  /* ------------------------------------------------ 选择 */
  const toggleSelect = useCallback((id: string, index: number, range: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (range && anchor.current !== null) {
        const [s, e] = [Math.min(anchor.current, index), Math.max(anchor.current, index)]
        for (const a of itemsRef.current.slice(s, e + 1)) next.add(a.id)
      } else if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
    anchor.current = index
  }, [])

  const clearSelection = useCallback(() => {
    setSelected(new Set())
    anchor.current = null
  }, [])

  const selectAll = useCallback(() => {
    setSelected(new Set(itemsRef.current.map((a) => a.id)))
  }, [])

  const openDetail = useCallback((index: number) => {
    const a = itemsRef.current[index]
    if (a) setDetailId(a.id)
  }, [])

  const selectedList = useMemo(() => items.filter((a) => selected.has(a.id)), [items, selected])
  const allSelected = items.length > 0 && selected.size === items.length

  /* ------------------------------------------------ 批量操作 */
  async function createCanvas() {
    if (batchBusy || trashed || !selected.size) return
    const ids = [...selected]
    if (ids.length > 30) return toast.warn('一次最多用 30 个素材新建画布，请减少选择')
    const first = selectedList.find(asset => asset.id === ids[0])
    const title = await ask.prompt({
      title: '用 ' + ids.length + ' 个素材新建画布',
      body: '按选择顺序排好素材。原文件留在素材库，不会开始生成。',
      input: { value: first?.title ? first.title.slice(0, 60) + ' · 画布' : '未命名画布', placeholder: '画布名称' },
      okText: '创建并打开',
    })
    if (title === null) return
    if (!title.trim() || title.trim().length > 128) return toast.warn('请输入 1 到 128 个字的画布名称')
    setBatchBusy('canvas')
    setBatchNote('正在创建画布')
    try {
      const { project } = await post<{ project: { id: string } }>('/projects', {
        title: title.trim(), canvas_asset_ids: ids,
      })
      nav('/projects/' + project.id + '/canvas')
    } catch (e) {
      toast.err(msgOf(e))
    } finally {
      setBatchBusy('')
      setBatchNote('')
    }
  }

  async function batchDownload() {
    const list = selectedList.filter((a) => a.cdn_url || a.url)
    if (batchBusy) return
    if (!list.length) {
      /* 打磨17（q1126z）：选中的都没有文件时，原来点了没有任何反应 */
      if (selectedList.length) toast.warn('选中的素材都没有文件，不能下载')
      return
    }
    if (list.length === 1) {
      await downloadOne(list[0])
      return
    }
    setBatchBusy('download')
    setBatchNote(`正在打包 ${list.length} 个素材…`)
    try {
      const ids = list.map((a) => a.id).join(',')
      if (await downloadFile(`/assets/batch-download?ids=${encodeURIComponent(ids)}`, `素材-${list.length}个.zip`)) {
        toast.ok(`已打包下载 ${list.length} 个素材`)
      }
    } catch (e) {
      /* 后端还是旧版本时这个地址会落到「素材详情」报 404 / 422：退回逐个下载 */
      const legacy = e instanceof ApiError && (e.status === 422 || (e.status === 404 && e.message === '素材不存在'))
      if (!legacy) {
        toast.err(`打包下载失败：${msgOf(e)}`)
      } else {
        let ok = 0
        for (let i = 0; i < list.length; i++) {
          setBatchNote(`正在下载 ${i + 1} / ${list.length}`)
          try {
            if (await downloadFile((list[i].cdn_url || list[i].url) as string, list[i].title || list[i].id)) ok++
          } catch {
            /* 单个失败继续下一个 */
          }
        }
        if (ok === list.length) toast.ok(`已下载 ${ok} 个素材`)
        else toast.warn(`已下载 ${ok} 个，${list.length - ok} 个没有保存（取消或失败）`)
      }
    } finally {
      setBatchBusy('')
      setBatchNote('')
    }
  }

  async function batchDelete() {
    const view = seq.current
    const ids = selectedList.map((a) => a.id)
    if (!ids.length || batchBusy) return
    const yes = await ask.confirm({
      title: trashed ? `彻底删除选中的 ${ids.length} 个素材？` : `把选中的 ${ids.length} 个素材移入回收站？`,
      body: trashed
        ? '文件会从电脑上删除且无法恢复；已经引用它们的分镜会失去这些素材。'
        : '移入回收站后项目里不再使用；可以随时在「回收站」里恢复。',
      okText: trashed ? '彻底删除' : '移入回收站',
      danger: true,
    })
    if (!yes) return
    setBatchBusy(trashed ? 'purge' : 'delete')
    setBatchNote(trashed ? '正在彻底删除…' : '正在移入回收站…')
    try {
      const out = await post<{ deleted: number; deleted_ids?: string[] }>(trashed ? '/assets/batch-purge' : '/assets/batch-delete', { ids })
      const n = out.deleted ?? ids.length
      const changed = out.deleted_ids ?? (n === ids.length ? ids : [])
      if (view === seq.current) anchor.current = null
      if (n !== ids.length) void libraryView.current.reload(true)
      else finishRemoval(view, changed)
      const skipped = n < ids.length ? `，${ids.length - n} 个素材状态已变化，已跳过` : ''
      const undo = !trashed && changed.length ? { ms: 8000, action: { label: '撤销', onClick: () => void undoTrash(changed) } } : undefined
      toast.ok(`已${trashed ? '彻底删除' : '移入回收站'} ${n} 个素材${skipped}`, undo)
    } catch (e) {
      toast.err(`删除失败：${msgOf(e)}。请稍后重试`)
    } finally {
      setBatchBusy('')
      setBatchNote('')
    }
  }

  async function batchRestore() {
    const view = seq.current
    const ids = selectedList.map((a) => a.id)
    if (!ids.length || batchBusy) return
    setBatchBusy('restore')
    const done: string[] = []
    let failed = 0
    for (let i = 0; i < ids.length; i += 6) {
      setBatchNote(`正在恢复 ${Math.min(i + 6, ids.length)} / ${ids.length}`)
      const chunk = ids.slice(i, i + 6)
      const res = await Promise.allSettled(chunk.map((id) => post(`/assets/${id}/restore`)))
      res.forEach((r, k) => (r.status === 'fulfilled' ? done.push(chunk[k]) : failed++))
    }
    finishRemoval(view, done)
    if (failed) toast.warn(`已恢复 ${done.length} 个，${failed} 个恢复失败，请重试`)
    else toast.ok(`已恢复 ${done.length} 个素材`)
    setBatchBusy('')
    setBatchNote('')
  }

  async function batchFav() {
    const list = selectedList
    if (!list.length || batchBusy) return
    const target = list.some((a) => !a.is_favorited)
    const todo = list.filter((a) => a.is_favorited !== target)
    setBatchBusy('fav')
    const view = seq.current
    const failed = new Set<string>()
    const done: string[] = []
    for (let i = 0; i < todo.length; i += 6) {
      const chunk = todo.slice(i, i + 6)
      const results = await Promise.allSettled(chunk.map(a => patch(`/assets/${a.id}`, { is_favorited: target })))
      results.forEach((result, index) => {
        const asset = chunk[index]
        if (result.status === 'rejected') failed.add(asset.id)
        else {
          done.push(asset.id)
          if (view === seq.current) patchLocal({ ...asset, is_favorited: target })
        }
      })
    }
    if (view === seq.current) {
      if (favorited && !target) removeLocal(done)
      if (failed.size) setSelected(prev => new Set([...prev].filter(id => failed.has(id))))
    }
    void refreshStats()
    if (failed.size) toast.warn(`${done.length} 个已${target ? '收藏' : '取消收藏'}，${failed.size} 个失败，可重试`)
    else toast.ok(target ? `已收藏 ${list.length} 个素材` : `已取消收藏 ${list.length} 个素材`)
    setBatchBusy('')
  }

  /* ------------------------------------------------ 上传（按钮 / 拖拽） */
  async function upload(files: File[]) {
    if (!files.length || uploading) return
    const startView = libraryView.current
    const valid = files.filter(file => UPLOAD_EXTENSIONS.some(ext => file.name.toLowerCase().endsWith(ext)))
    const skipped = files.length - valid.length
    if (!valid.length) {
      toast.err(`文件格式不支持。可上传 ${UPLOAD_EXTENSIONS.join('、')}`)
      return
    }
    setUploading({ done: 0, total: valid.length })
    const failed: string[] = []
    const uploadedTypes = new Set<string>()
    for (let i = 0; i < valid.length; i++) {
      const fd = new FormData()
      fd.append('file', valid[i])
      try {
        const out = await post<{ asset: Asset }>('/assets/upload', fd)
        uploadedTypes.add(out.asset.type)
      } catch (e) {
        failed.push(`${valid[i].name}（${msgOf(e)}）`)
      }
      setUploading({ done: i + 1, total: valid.length })
    }
    setUploading(null)
    if (fileRef.current) fileRef.current.value = ''
    const okCount = valid.length - failed.length
    const parts = [okCount ? `已上传 ${okCount} 个` : '', failed.length ? `${failed.length} 个失败：${failed.slice(0, 2).join('；')}` : '', skipped ? `跳过 ${skipped} 个不支持的文件` : '']
    const text = parts.filter(Boolean).join('，')
    if (failed.length || skipped) toast.warn(text)
    else toast.ok(text)
    if (!okCount) return
    const current = libraryView.current
    if (startView.filterKey !== current.filterKey || startView.q !== current.q) {
      void current.reload()
      return
    }
    const resetType = type && [...uploadedTypes].some(kind => kind !== type)
    if (resetType) setType('')
    setProjectId('')
    setFavorited(false)
    setQ('')
    scheduleQuery('', true)
    if (resetType || projectId || favorited || query) {
      toast.push('已调整筛选，可以查看刚上传的素材')
    } else {
      void reload()
    }
  }

  function onDragEnter(e: DragEvent) {
    if (trashed || !e.dataTransfer.types.includes('Files')) return
    e.preventDefault()
    dragDepth.current += 1
    setDragOver(true)
  }
  function onDragLeave(e: DragEvent) {
    if (!dragOver) return
    e.preventDefault()
    dragDepth.current = Math.max(0, dragDepth.current - 1)
    if (!dragDepth.current) setDragOver(false)
  }
  function onDrop(e: DragEvent) {
    if (!dragOver) return
    e.preventDefault()
    dragDepth.current = 0
    setDragOver(false)
    void upload(Array.from(e.dataTransfer.files || []))
  }

  /* ------------------------------------------------ 键盘 */
  const keyState = useRef({ selected, detailId, batchBusy })
  keyState.current = { selected, detailId, batchBusy }
  const batchDeleteRef = useRef(batchDelete)
  batchDeleteRef.current = batchDelete
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented) return
      const s = keyState.current
      if (s.detailId || document.querySelector('.sf-mask, .sf-lightbox')) return
      if (e.key === '/' && !isTypingTarget(e.target)) {
        e.preventDefault()
        searchRef.current?.focus()
        return
      }
      if (isTypingTarget(e.target)) return
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
        if (!itemsRef.current.length) return
        e.preventDefault()
        selectAll()
      } else if (e.key === 'Escape' && s.selected.size && !document.querySelector('.sf-cs-menu')) {
        clearSelection()
      } else if (e.key === 'Delete' && s.selected.size && !s.batchBusy) {
        e.preventDefault()
        void batchDeleteRef.current()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [selectAll, clearSelection])

  /* ------------------------------------------------ 派生 */
  const filtered = !!(type || projectId || favorited || query)
  const detailIndex = detailId ? items.findIndex((a) => a.id === detailId) : -1
  const detail = detailIndex >= 0 ? items[detailIndex] : null
  useEffect(() => {
    if (detailId && detailIndex < 0 && !loading) setDetailId(null)
  }, [detailId, detailIndex, loading])
  useEffect(() => {
    if (detailIndex >= 0 && detailIndex >= items.length - 3) void loadMore()
  }, [detailIndex, items.length, loadMore])

  const projectOptions = useMemo<ChipOption[]>(() => {
    const list = projects.filter((p) => p.count === undefined || p.count > 0 || p.id === projectId)
    const opts: ChipOption[] = [{ value: '', label: '全部项目' }]
    for (const p of list) {
      opts.push({
        value: p.id,
        label: p.deleted ? `${p.title}（已删除）` : p.title,
        meta: p.count !== undefined ? String(p.count) : undefined,
      })
    }
    if (projectId && !list.some((p) => p.id === projectId)) opts.push({ value: projectId, label: '指定项目' })
    return opts
  }, [projects, projectId])

  const currentProject = projectId ? projectMap.get(projectId) : undefined
  const headSub = loading && !items.length
    ? '正在读取…'
    : `${trashed ? '回收站 · ' : ''}${currentProject ? `${currentProject.title} · ` : ''}共 ${total} 个`

  function clearFilters() {
    setType('')
    setProjectId('')
    setFavorited(false)
    setQ('')
    scheduleQuery('', true)
  }

  const anySelected = selected.size > 0

  return (
    <>
      <TopBar
        title="素材库"
        sub={headSub}
        titleAccessory={
          backPath ? (
            <button className="sf-btn sm al-back" onClick={() => nav(backPath)} title={`回到 ${backLabel(backPath).replace('返回', '')}`}>
              ‹ {backLabel(backPath)}
            </button>
          ) : undefined
        }
      >
        <button
          className="sf-btn"
          onClick={() => fileRef.current?.click()}
          disabled={!!uploading || trashed}
          title={trashed ? '回收站里不能上传' : '上传图片、视频或音频（也可以直接拖进页面）'}
        >
          {uploading ? <span className="sf-spin" /> : <IconUpload size={15} />}
          {uploading ? `上传中 ${uploading.done}/${uploading.total}` : '上传'}
        </button>
        <input
          ref={fileRef}
          type="file"
          accept={UPLOAD_EXTENSIONS.join(',')}
          multiple
          hidden
          onChange={(e) => {
            const files = Array.from(e.target.files || [])
            /* 先清空：选了不支持的文件被拒后，再选同一个文件也能触发 */
            e.target.value = ''
            void upload(files)
          }}
        />
      </TopBar>

      <div
        className="sf-scroll al-scroll" data-select-all-scope
        ref={(el) => {
          scrollRef.current = el
          if (el !== scrollEl) setScrollEl(el)
        }}
        onDragEnter={onDragEnter}
        onDragOver={(e) => {
          if (dragOver) e.preventDefault()
        }}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
      >
        <div className="sf-page al-page">
          <div className="al-toolbar">
            <div
              className="al-seg"
              role="tablist"
              aria-label="素材类型"
              onKeyDown={(e) => {
                /* 打磨17（q1126z）：类型标签之间用 ← → / Home / End 切换，Tab 只停在选中的那个上 */
                if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return
                e.preventDefault()
                const i = Math.max(0, TYPES.findIndex((t) => t.key === type))
                const n = TYPES.length
                const j = e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : (i + (e.key === 'ArrowRight' ? 1 : -1) + n) % n
                setType(TYPES[j].key)
                e.currentTarget.querySelectorAll<HTMLButtonElement>('button')[j]?.focus()
              }}
            >
              {TYPES.map((t) => {
                const n = stats ? (t.key ? stats.by_type[t.key] ?? 0 : stats.total) : null
                return (
                  <button
                    key={t.key}
                    role="tab"
                    aria-selected={type === t.key}
                    tabIndex={type === t.key ? 0 : -1}
                    className={type === t.key ? 'on' : ''}
                    onClick={() => setType(t.key)}
                  >
                    {t.label}
                    {n !== null ? <span className="al-count">{n}</span> : null}
                  </button>
                )
              })}
            </div>

            <ChipSelect
              className="al-project-select"
              dark
              value={projectId}
              options={projectOptions}
              onChange={setProjectId}
              title="按来源项目筛选"
              menuWidth={280}
              menuMaxHeight={360}
            />

            <button
              className={`al-toggle${favorited ? ' on' : ''}`}
              aria-pressed={favorited}
              onClick={() => setFavorited((v) => !v)}
              disabled={trashed}
              title={trashed ? '回收站里不能按收藏筛选，再点一次「回收站」回到素材库' : '只看收藏的素材'}
            >
              <IconStar size={13} />
              收藏{stats && !trashed ? <span className="al-count">{stats.favorited}</span> : null}
            </button>
            <button
              className={`al-toggle${trashed ? ' on' : ''}`}
              aria-pressed={trashed}
              onClick={() => {
                setTrashed((v) => !v)
                setFavorited(false)
                clearSelection()
              }}
              title="删除的素材会先放在回收站，可以恢复"
            >
              <IconTrash size={13} />
              回收站
            </button>

            <span className="al-grow" />

            <div className="al-search">
              <input
                ref={searchRef}
                className="sf-input"
                placeholder="搜索标题或提示词"
                title="快捷键：按 / 直接开始搜索"
                value={q}
                onChange={(e) => {
                  setQ(e.target.value)
                  if (!composing.current) scheduleQuery(e.target.value)
                }}
                onCompositionStart={() => (composing.current = true)}
                onCompositionEnd={(e) => {
                  composing.current = false
                  scheduleQuery(e.currentTarget.value)
                }}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || composing.current) return
                  if (e.key === 'Enter') scheduleQuery(q, true)
                  else if (e.key === 'Escape') {
                    if (q) {
                      e.stopPropagation()
                      setQ('')
                      scheduleQuery('', true)
                    } else e.currentTarget.blur()
                  }
                }}
              />
              {q ? (
                <button className="al-search-clear" title="清空搜索" aria-label="清空搜索" onClick={() => { setQ(''); scheduleQuery('', true); searchRef.current?.focus() }}>
                  <IconClose size={11} />
                </button>
              ) : null}
            </div>

            <div className="al-seg small" role="group" aria-label="缩略图大小">
              {DENSITY.map((d) => (
                <button key={d.key} className={density === d.key ? 'on' : ''} title={d.title} aria-pressed={density === d.key} onClick={() => setDensity(d.key)}>
                  {d.label}
                </button>
              ))}
            </div>
          </div>

          {trashed && (
            <div className="al-note">回收站里的素材不会出现在项目中，可以恢复，或彻底删除以释放磁盘空间。回收站里不能上传、也不能按收藏筛选；再点一次「回收站」就回到素材库。</div>
          )}

          {error && !items.length ? (
            <Empty
              icon="!"
              title="素材加载失败"
              hint={/双击|后端/.test(error) ? error : `${error.replace(/[。.！!]+$/, '')}。确认后端在运行（没开就双击 _check_and_run.cmd）后点「重试」。`}
              action={
                <button className="sf-btn" onClick={() => void reload()}>
                  <IconRefresh size={14} />
                  重试
                </button>
              }
            />
          ) : loading && !items.length ? (
            <div className={`al-grid d-${density}`} aria-busy>
              {Array.from({ length: 12 }, (_, i) => (
                <div key={i} className="al-card skeleton">
                  <div className="al-media" />
                  <div className="al-body">
                    <div className="al-sk-line" />
                    <div className="al-sk-line short" />
                  </div>
                </div>
              ))}
            </div>
          ) : !items.length ? (
            trashed && !filtered ? (
              <Empty icon={<IconTrash size={26} />} title="回收站是空的" hint="删除的素材会先放在这里，可以随时恢复。" />
            ) : filtered ? (
              /* p12ui2：「收藏」筛选会被记住，下次进来只剩空白，原来的提示只说换类型、新手找不到原因 */
              <Empty
                icon={<IconImage size={26} />}
                title={favorited && !query ? '没有收藏的素材' : '没有符合条件的素材'}
                hint={query ? `没有找到包含「${query}」的素材，换个关键词试试。` : favorited ? '现在只显示收藏的素材。点下面「清除筛选」看全部；在素材上点 ☆ 就能收藏。' : '换一个类型或项目看看。'}
                action={<button className="sf-btn" onClick={clearFilters}>清除筛选</button>}
              />
            ) : (
              <Empty
                icon={<IconImage size={26} />}
                title="素材库还是空的"
                hint="项目里生成的图片、视频、音频会自动收进这里；也可以把文件直接拖进页面上传。"
                action={
                  <button className="sf-btn primary" onClick={() => fileRef.current?.click()}>
                    <IconUpload size={14} />
                    上传素材
                  </button>
                }
              />
            )
          ) : (
            <>
              <div className={`al-grid d-${density}${loading ? ' refreshing' : ''}`}>
                {items.map((a, i) => (
                  <LibCard
                    key={a.id}
                    asset={a}
                    index={i}
                    selected={selected.has(a.id)}
                    selecting={anySelected}
                    trashed={trashed}
                    pending={pending.has(a.id)}
                    projectTitle={a.project_id ? projectMap.get(a.project_id)?.title || '' : ''}
                    root={scrollEl}
                    onOpen={openDetail}
                    onToggle={toggleSelect}
                    onFav={toggleFav}
                    onDownload={downloadOne}
                    onTrash={trashOne}
                    onRestore={restoreOne}
                    onPurge={purgeOne}
                    onMediaError={mediaError}
                  />
                ))}
              </div>
              <div ref={sentinelRef} className="al-more">
                {loadingMore ? (
                  <span className="al-more-text"><span className="sf-spin" />正在加载更多…</span>
                ) : moreError ? (
                  <button className="sf-btn sm" onClick={() => void loadMore()}>
                    <IconRefresh size={13} />
                    重新加载
                  </button>
                ) : items.length < total ? (
                  <button className="sf-btn sm" onClick={() => void loadMore()}>
                    加载更多（还有 {total - items.length} 个）
                  </button>
                ) : items.length > PAGE ? (
                  <span className="al-more-text">已经到底了 · 共 {total} 个</span>
                ) : null}
              </div>
            </>
          )}
        </div>

        {anySelected && (
          <div className="al-batchbar" role="toolbar" aria-label="批量操作">
            <span className="al-batch-count">已选 <b>{selected.size}</b> 个</span>
            <button className="al-link" onClick={allSelected ? clearSelection : selectAll} disabled={!!batchBusy}>
              {allSelected ? '取消全选' : `全选已加载的 ${items.length} 个`}
            </button>
            <span className="al-batch-sep" />
            {batchNote ? <span className="al-batch-note"><span className="sf-spin" />{batchNote}</span> : null}
            {trashed ? (
              <>
                <button className="sf-btn sm" disabled={!!batchBusy} onClick={() => void batchRestore()}>
                  <IconRefresh size={13} />
                  恢复
                </button>
                <button className="sf-btn sm danger" disabled={!!batchBusy} onClick={() => void batchDelete()} title="快捷键 Delete">
                  <IconTrash size={13} />
                  彻底删除
                </button>
              </>
            ) : (
              <>
                <button className="sf-btn sm primary" disabled={!!batchBusy} onClick={() => void createCanvas()}>
                  <IconCanvas size={14} />新建画布
                </button>
                <button className="sf-btn sm" disabled={!!batchBusy} onClick={() => void batchFav()}>
                  <IconStar size={13} />
                  {selectedList.some((a) => !a.is_favorited) ? '收藏' : '取消收藏'}
                </button>
                <button className="sf-btn sm" disabled={!!batchBusy} onClick={() => void batchDownload()} title={selected.size > 1 ? '打包成一个 zip 下载' : '下载'}>
                  <IconDownload size={13} />
                  下载
                </button>
                <button className="sf-btn sm danger" disabled={!!batchBusy} onClick={() => void batchDelete()} title="移入回收站（快捷键 Delete）">
                  <IconTrash size={13} />
                  删除
                </button>
              </>
            )}
            <button className="sf-iconbtn" title="取消选择（Esc）" aria-label="取消选择" onClick={clearSelection} disabled={!!batchBusy}>
              <IconClose size={12} />
            </button>
          </div>
        )}

        {dragOver && (
          <div className="al-drop" aria-hidden>
            <div className="al-drop-box">
              <IconUpload size={28} />
              <div>松开即可上传到素材库</div>
              <small>支持图片、视频、音频，可以一次拖多个</small>
            </div>
          </div>
        )}
      </div>

      {detail && (
        <LibraryAssetDetail
          asset={detail}
          index={detailIndex}
          count={total}
          project={detail.project_id ? projectMap.get(detail.project_id) || null : null}
          trashed={trashed}
          onClose={() => setDetailId(null)}
          onPrev={detailIndex > 0 ? () => setDetailId(items[detailIndex - 1].id) : undefined}
          onNext={detailIndex < items.length - 1 ? () => setDetailId(items[detailIndex + 1].id) : undefined}
          onPatched={(a) => {
            if (favorited && !a.is_favorited) removeLocal([a.id])
            else patchLocal(a)
            void refreshStats()
          }}
          onDownload={downloadOne}
          onTrash={trashOne}
          onRestore={restoreOne}
          onPurge={purgeOne}
          onFilterProject={(pid) => {
            setDetailId(null)
            setProjectId(pid)
          }}
        />
      )}
    </>
  )
}

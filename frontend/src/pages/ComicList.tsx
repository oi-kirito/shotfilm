import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { api, ApiError, del, downloadFile, get, getApiBase, getToken, patch, post, thumbUrl } from '../lib/api'
import { useAsk, useToast } from '../lib/store'
import type { TaskFeed } from '../lib/useTasks'
import type { ListOut, Project, ProjectAsset, Task } from '../lib/types'
import Modal from '../components/Modal'
import ChipSelect from '../components/ChipSelect'
import ModelPicker from '../components/ModelPicker'
import ComicSettingsModal from '../components/ComicSettingsModal'
import CaseLibraryModal from '../components/CaseLibraryModal'
import PackageProgressDialog, { type PackageDuplicate, type PackageFailure, type PackageOverlay } from '../components/PackageProgressDialog'
import {
  DEFAULT_STYLE_KEY,
  RATIOS,
  ratioLabel,
  STORY_IDEA_LIMIT,
  storyIdeaError,
  STYLE_GROUPS,
  styleGroupLabel,
  styleGroupTitle,
  styleMatchesQuery,
  inStyleGroup,
  STYLE_PRESETS,
  prodStyleForStyleKey,
  styleByKey,
} from '../lib/comic'
import { useProjectTypes } from '../lib/useProjectTypes'
import { etaText, foldChildTasks, videoProgressOf } from '../lib/taskFamily'
import { nextStepLine, taskFailureOf } from '../lib/taskFailure'
import { useTabTitleNotice } from './comic-workspace/useTabTitleNotice'
import { rememberedProjectView } from '../lib/projectView'
import { IconCheck } from '../components/Icons'
import '../styles/comic-home-d07.css'
import '../styles/q-canvas.css'
import { formatTime } from '../lib/format'
/* 只借用它把英文 / 技术报错翻成人话；本文件自己的 friendlyError 另外处理「后端没重启」 */
import { friendlyError as humanError } from '../lib/friendlyError'
import RelativeUpdatedText from '../components/RelativeUpdatedText'
import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  BookOpen,
  CircleAlert,
  Copy,
  Ellipsis,
  Image as ImageIcon,
  LayoutDashboard,
  ListChecks,
  Package,
  PackageOpen,
  PencilLine,
  Search,
  Settings2,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react'
import ProjectCardMenu, { type CardMenuItem } from './comic-home/ProjectCardMenu'
import { loadProjectPages } from './comic-home/loadProjectPages'
import UploadPanel, { EMPTY_UPLOAD, type UploadState } from './comic-home/UploadPanel'
import { SCRIPT_ACCEPT, SCRIPT_CHAR_LIMIT, ScriptFileError, countChars, readScriptFile } from './comic-home/scriptFile'

const STAGE_TEXT: Record<string, string> = {
  script: '待分析剧本',
  assets: '素材设定中',
  video: '分镜制作中',
  render: '分集成片中',
  done: '已完成',
}
const STAGE_ORDER = ['script', 'assets', 'video', 'render', 'done']

/* ---------- 项目包（复制 / 收集 / 导入）---------- */
type PackageJob = {
  id: string
  kind: 'export' | 'import'
  title: string
  stage: string
  percent: number
  message: string
  elapsed_sec: number
  done: boolean
  error: string | null
  filename: string | null
  project: Project | null
  warnings: string[]
  counts?: Record<string, number> | null
  failures?: PackageFailure[]
  duplicate?: PackageDuplicate | null
}
const PACKAGE_EXT = /\.(aicpkg|zip)$/i
const RESTART_HINT = '后端还没加载这个功能：请重启后端（双击仓库根目录的 _check_and_run.cmd）后再试'

/** 后端没重启时新接口是 FastAPI 默认的 404 Not Found / 405，和业务 404（项目不存在）区分开 */
function isMissingRoute(error: unknown) {
  if (!(error instanceof ApiError)) return false
  return error.status === 405 || (error.status === 404 && /^not found$/i.test(error.message))
}

function friendlyError(error: unknown) {
  return isMissingRoute(error) ? RESTART_HINT : humanError(error).text
}

/** 失败时告诉用户下一步怎么办（按错误内容给最可能有效的一条） */
function nextStepHint(message: string) {
  if (/双击|重启后端/.test(message)) return ''
  if (/无法连接服务器|后端/.test(message)) return '确认后端已启动（双击 _check_and_run.cmd），然后重新导入'
  if (/登录/.test(message)) return '重新登录后再导入'
  if (/损坏|不完整|校验|zip/.test(message)) return '在原来的软件里重新导出一次项目包，再拖进来'
  if (/版本过新|升级/.test(message)) return '升级 ShotFilm 后再导入'
  if (/20GB|过多/.test(message)) return '把项目拆小（少带历史成片）后重新导出'
  return '可以再试一次；仍失败请把项目包发给开发者，按它的格式做适配'
}

/** 带上传进度的 multipart 上传（fetch 拿不到上传进度） */
function uploadWithProgress<T>(path: string, form: FormData, onProgress: (ratio: number) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', getApiBase() + path)
    const token = getToken()
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`)
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) onProgress(event.loaded / event.total)
    }
    xhr.onerror = () => reject(new ApiError(0, '无法连接服务器，请确认后端已启动'))
    xhr.onload = () => {
      let data: unknown = null
      try {
        data = xhr.responseText ? JSON.parse(xhr.responseText) : null
      } catch {
        data = xhr.responseText
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(data as T)
        return
      }
      const detail = data && typeof data === 'object' && 'detail' in data ? (data as { detail: unknown }).detail : data
      reject(new ApiError(xhr.status, typeof detail === 'string' ? detail : `请求失败（${xhr.status}）`, detail))
    }
    xhr.send(form)
  })
}

const sleep = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms))

/* ---------- 首页：记住上次的选择（本机长期）/ 当前视图（本次会话） ---------- */
/* 合并画布项目列表后补上「名称」排序（原 /projects-classic 有） */
type SortKey = 'created-desc' | 'created-asc' | 'updated-desc' | 'updated-asc' | 'title-asc'
const SORT_OPTIONS: { value: SortKey; label: string }[] = [
  { value: 'created-desc', label: '最近创建' },
  { value: 'updated-desc', label: '最近更新' },
  { value: 'created-asc', label: '最早创建' },
  { value: 'updated-asc', label: '最久未更新' },
  { value: 'title-asc', label: '按名称' },
]
type HomePrefs = {
  tab?: 'upload' | 'ai'
  ratio?: string
  styleKey?: string
  textModel?: string
  /** 11-27：首页选过的视频模型；空 = 用默认（账号里有 U24 / H3 工作流就用它） */
  videoModel?: string
  episodeCount?: string
  scriptMode?: 'dialogue' | 'narration'
  sort?: SortKey
}
const PREFS_KEY = 'sh.homePrefs'
function readPrefs(): HomePrefs {
  try {
    const v = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}')
    return v && typeof v === 'object' ? (v as HomePrefs) : {}
  } catch {
    return {}
  }
}
function writePrefs(next: HomePrefs) {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify({ ...readPrefs(), ...next }))
  } catch {
    /* 写不进去就算了 */
  }
}
function readSession<T>(key: string, fallback: T): T {
  try {
    const raw = sessionStorage.getItem(key)
    return raw ? (JSON.parse(raw) as T) : fallback
  } catch {
    return fallback
  }
}
function writeSession(key: string, value: unknown) {
  try {
    if (value === null || value === undefined) sessionStorage.removeItem(key)
    else sessionStorage.setItem(key, JSON.stringify(value))
  } catch {
    /* 存储满了 / 隐私模式：不影响使用 */
  }
}
function initialUpload(): UploadState {
  const v = readSession<UploadState | null>('sh.homeUpload', null)
  return v && typeof v.text === 'string' && (v.mode === 'file' || v.mode === 'paste') ? v : EMPTY_UPLOAD
}
/** 从故事想法里取一个短标题：第一句、去掉首尾标点，最多 16 字 */
function titleFromText(text: string) {
  const first = text.trim().split(/[\n。！？!?；;]/)[0] || ''
  return first.replace(/^[\s，,、：:“”"'‘’《》#*]+|[\s，,、：:“”"'‘’《》#*]+$/g, '').slice(0, 16)
}
/* 首页快速创建的默认值：每段时长 / 画幅 / 分辨率都不在首页问，进项目后在「项目设置」里改 */
const DEFAULT_SHOT_TIER = 10
const DEFAULT_RATIO = '16:9' // 11-23 用户要求：新项目默认横版
const DEFAULT_RESOLUTION = '720p'
const OVERLAY_SELECTOR = '.sf-mask, .sh-lib-mask, .sh-pkg-mask, .sh-cmenu'

function EpisodePicker({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const [open, setOpen] = useState(false)
  const [custom, setCustom] = useState('')
  const wrap = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const presets = ['3', '5', '10', '20']
  useEffect(() => {
    if (!open) return
    const down = (e: MouseEvent) => { if (wrap.current && !wrap.current.contains(e.target as Node)) setOpen(false) }
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape' && !e.isComposing) { e.stopPropagation(); setOpen(false); trigger.current?.focus() } }
    document.addEventListener('mousedown', down)
    document.addEventListener('keydown', key, true)
    return () => { document.removeEventListener('mousedown', down); document.removeEventListener('keydown', key, true) }
  }, [open])
  const isCustom = !!value && !presets.includes(value)
  const count = Number(custom)
  const valid = Number.isInteger(count) && count >= 1 && count <= 100
  function choose(next: string) {
    onChange(next)
    setOpen(false)
    trigger.current?.focus()
  }
  return (
    <div className="sh-ep" ref={wrap}>
      <button ref={trigger} type="button" className="sh-ep-btn" title="目标集数" aria-expanded={open} onClick={() => {
        if (!open) setCustom(isCustom ? value : '')
        setOpen(!open)
      }}>
        {value ? `≡ ${value}集` : '≡ 自动'}
        <svg viewBox="0 0 12 12" width="10" height="10" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><path d="M3 4.5 6 7.5 9 4.5" /></svg>
      </button>
      {open && (
        <div className="sh-ep-menu">
          <div className="sh-ep-t">目标分集数</div>
          <button type="button" className={`sh-ep-it${!value ? ' on' : ''}`} title="由 AI 根据剧本长度决定集数" onClick={() => choose('')}>≡ 自动</button>
          {presets.map((n) => (
            <button key={n} type="button" className={`sh-ep-it${value === n ? ' on' : ''}`} onClick={() => choose(n)}>{n} 集</button>
          ))}
          <div className={`sh-ep-it sh-ep-custom${isCustom ? ' on' : ''}`}>
            <span>自定义</span>
            <input
              type="number" min={1} max={100} value={custom} aria-label="自定义目标集数" placeholder="1–100"
              onChange={(e) => setCustom(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) { e.preventDefault(); if (valid) choose(String(count)) } }}
            />
            <span>集</span>
            <button type="button" className="sh-ep-apply" disabled={!valid} onClick={() => choose(String(count))}>确定</button>
          </div>
        </div>
      )}
    </div>
  )
}

/** 列表刷新时内容没变的项目沿用旧对象（按 id 对比整份 JSON）；整份都没变就原样返回 prev，连列表都不重算 */
function reuseUnchanged(prev: Project[], next: Project[]): Project[] {
  if (!prev.length) return next
  const byId = new Map(prev.map((p) => [p.id, p]))
  let changed = prev.length !== next.length
  const merged = next.map((item, index) => {
    const old = byId.get(item.id)
    if (old && JSON.stringify(old) === JSON.stringify(item)) {
      if (prev[index] !== old) changed = true
      return old
    }
    changed = true
    return item
  })
  return changed ? merged : prev
}

/* ---------- 首页项目卡 ----------
   11-24 抽成 memo 组件：props 只传原始值和父组件的稳定回调（useCallback / setState），
   菜单展开、批量选中、重命名、搜索打字时只重画状态变了的那一两张卡，不再整列表一起重画。 */
type CardMenuState = { id: string; anchor: HTMLElement | null; point: { x: number; y: number } | null }
type EndedInfo = { ok: boolean; text: string; title: string }

/* 任务种类 → 卡片上的短说法（「出片完成」「拆分镜失败」） */
function endedLabel(task: Task): string {
  const type = String(task.task_type || '')
  if (/render|auto_episode/.test(type)) return '出片'
  if (/clip_prompt|prompt/.test(type)) return '写提示词'
  if (/storyboard|split|shot/.test(type)) return '拆分镜'
  if (/asset|image|character/.test(type)) return '出图'
  if (/script|outline|analy/.test(type)) return '剧本分析'
  return '任务'
}

type HomeProjectCardProps = {
  p: Project
  picked: boolean
  selMode: boolean
  flash: boolean
  menuOpen: boolean
  running: boolean
  busyText: string
  busyTitle: string
  busyPercent: number | null
  /* 11-25：任务刚结束时的结果（刚完成 / 失败），几秒后自动消失 */
  ended: EndedInfo | null
  onToggle: (id: string) => void
  onMenu: (next: CardMenuState | null) => void
  onGo: (path: string) => void
}

const HomeProjectCard = memo(function HomeProjectCard({
  p,
  picked,
  selMode,
  flash,
  menuOpen,
  running,
  busyText,
  busyTitle,
  busyPercent,
  ended,
  onToggle,
  onMenu,
  onGo,
}: HomeProjectCardProps) {
  const card = p.comic_card
  const assetLeft = Math.max(0, card?.asset_image_missing ?? ((card?.asset_total ?? 0) - (card?.asset_ready ?? 0)))
  const clipLeft = Math.max(0, (card?.fragment_total ?? 0) - (card?.fragment_ready ?? 0))
  const stale = Math.max(0, card?.clip_prompt_stale ?? 0)
  const promptLeft = Math.max(0, (card?.clip_prompt_missing ?? 0) - stale)
  const pending = [
    assetLeft && `${assetLeft} 个素材${card?.asset_image_missing == null ? '待处理' : '没有图'}`,
    promptLeft && `${promptLeft} 个片段${card?.clip_prompt_stale == null ? '提示词待处理' : '没写提示词'}`,
    stale && `${stale} 个片段提示词已过期`,
    clipLeft && `${clipLeft} 个分镜未出片`,
  ].filter(Boolean)
  /* 后端的 stage 是「上次停在哪一步」：在工作台点回故事设定，卡片就会退回「待分析剧本」。
     这里按实际进度推断一个阶段，取两者里更靠后的那个，卡片才反映做到哪了。 */
  const inferred = (card?.fragment_total ?? 0) > 0 ? 'video' : (card?.asset_total ?? 0) > 0 ? 'assets' : 'script'
  const rawStage = card?.stage || 'script'
  const stage = STAGE_ORDER.indexOf(rawStage) >= STAGE_ORDER.indexOf(inferred) ? rawStage : inferred
  /* 原来每张卡都写「AI剧本」，等于没写；只标出能区分的「个人剧本」 */
  const src = (p.config as Record<string, unknown> | undefined)?.source === 'upload' ? '个人剧本' : ''
  /* 点卡片：进这个项目上次用的视图（自动判断，没进过就进工作台） */
  const lastView = rememberedProjectView(p.id)
  const openWorkspace = () => onGo(`/comic/${p.id}`)
  const openCanvas = () => onGo(`/projects/${p.id}/canvas`)
  const openCard = () => (selMode ? onToggle(p.id) : lastView === 'canvas' ? openCanvas() : openWorkspace())
  return (
    <div
      data-project-id={p.id}
      className={`sh-card${picked ? ' picked' : ''}${flash ? ' flash' : ''}${menuOpen ? ' menu-open' : ''}`}
      role={selMode ? 'checkbox' : 'link'}
      aria-checked={selMode ? picked : undefined}
      aria-label={p.title}
      tabIndex={0}
      onClick={openCard}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          openCard()
        }
      }}
      onContextMenu={(e) => {
        if (selMode) return
        e.preventDefault()
        onMenu({ id: p.id, anchor: e.currentTarget.querySelector<HTMLElement>('.sh-more'), point: { x: e.clientX, y: e.clientY } })
      }}
    >
      <div className="sh-cover">
        {p.cover_url ? (
          /* q1126u：封面文件被删 / 地址失效时不露裂图，露出底下的胶片占位图标（样式见 comic-home-d07.css） */
          <img key={p.cover_url} src={thumbUrl(p.cover_url, 640)} alt="" loading="lazy" decoding="async" onError={(e) => { e.currentTarget.style.visibility = 'hidden' }} />
        ) : (
          <div className="sh-cover-empty" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" strokeWidth="1.5">
              <rect x="3" y="5" width="18" height="14" rx="2" />
              <path d="M3 9h18M8 5v4M13 5v4M18 5v4" />
            </svg>
          </div>
        )}
        {selMode && <span className={`sh-pick${picked ? ' on' : ''}`}>{picked && <IconCheck size={11} />}</span>}
        {!running && ended ? (
          <span className={`sh-ended ${ended.ok ? 'ok' : 'fail'}${ended.ok ? '' : ' sf-just-failed'}`} title={ended.title}>
            <span className="ic" aria-hidden="true">{ended.ok ? '✓' : '!'}</span>
            {ended.text}
          </span>
        ) : null}
        {running && <span className="sh-running" title={busyTitle || '这个项目有任务正在执行'}><span className="sf-spin" />{busyText || '执行中'}</span>}
        {running && busyPercent != null ? (
          /* transform 进度：<i> 宽 100%，scaleX(进度) 从左边缩放（q1125h 由 translateX 改来：渐变铺满已完成部分、
             上沿光晕不被裁，和最早的 width 写法看起来一样；轨道 overflow 见 comic-home-d07.css） */
          <span className="sh-run-bar" aria-hidden="true"><i className="sf-m-fill" style={{ width: '100%', transformOrigin: 'left center', transform: `scaleX(${Math.max(2, Math.min(100, busyPercent)) / 100})` }} /></span>
        ) : null}
        {!selMode && (
          <button
            type="button"
            className={`sh-more${menuOpen ? ' on' : ''}`}
            title="更多操作（也可以右键卡片）"
            aria-label={`「${p.title}」的更多操作`}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={(e) => {
              e.stopPropagation()
              onMenu(menuOpen ? null : { id: p.id, anchor: e.currentTarget, point: null })
            }}
            onKeyDown={(e) => e.stopPropagation()}
          >
            <Ellipsis size={16} />
          </button>
        )}
      </div>
      <div className="sh-card-body">
        <div className="sh-card-top">
          {src ? <span className="sh-kind">{src}</span> : <span className="sh-kind" />}
          <span className={`sh-stage s-${stage}`} title={`当前阶段：${STAGE_TEXT[stage] || '制作中'}`}>
            {stage === 'script' && !(card?.episode_count ?? 0) && lastView === 'canvas' ? '画布项目' : STAGE_TEXT[stage] || '制作中'}
          </span>
        </div>
        <div className="sh-title" title={p.title}>{p.title}</div>
        <div className="sh-meta">
          <span title={[p.created_at ? `创建于 ${formatTime(p.created_at)}` : '', p.updated_at ? `最近更新 ${formatTime(p.updated_at)}` : ''].filter(Boolean).join('；') || undefined}>
            <RelativeUpdatedText iso={p.updated_at || p.created_at} />
            {/* 纯画布项目没有分集，「0 集」没有信息量 */}
            {(card?.episode_count ?? 0) > 0 ? ` · ${card?.episode_count} 集` : ''}
          </span>
          {pending.length > 0 && !selMode && (
            /* 原来写「N 个任务需处理」：其实是没生成的素材和片段，不是任务中心里的任务。
               现在写清楚缺什么，点了直接进对应步骤（先素材、后出片，按流程顺序）。 */
            <button
              type="button"
              className="sh-warn"
              title={`${pending.join('、')}，点这里直接去处理`}
              onClick={(e) => {
                e.stopPropagation()
                const step = assetLeft ? (card?.asset_image_missing == null ? 'assets' : 'assets&filter=todo') : 'video'
                onGo(`/comic/${p.id}?step=${step}`)
              }}
              onKeyDown={(e) => e.stopPropagation()}
            >
              {pending[0]}
              <span aria-hidden="true">›</span>
            </button>
          )}
        </div>
        {!selMode ? (
          <div className="sh-card-entry" role="group" aria-label={`打开「${p.title}」`}>
            <button
              type="button"
              className={lastView !== 'canvas' ? 'on' : ''}
              title="剧本工作台：故事设定、素材、分镜脚本"
              onClick={(e) => { e.stopPropagation(); openWorkspace() }}
              onKeyDown={(e) => e.stopPropagation()}
            >
              <BookOpen size={13} aria-hidden="true" />
              工作台
            </button>
            <button
              type="button"
              className={lastView === 'canvas' ? 'on' : ''}
              title="无限画布：自由连节点出图出片"
              onClick={(e) => { e.stopPropagation(); openCanvas() }}
              onKeyDown={(e) => e.stopPropagation()}
            >
              <LayoutDashboard size={13} aria-hidden="true" />
              画布
            </button>
          </div>
        ) : null}
      </div>
    </div>
  )
})

export default function ComicList({ feed }: { feed: TaskFeed }) {
  const toast = useToast()
  const ask = useAsk()
  const nav = useNavigate()
  const [projects, setProjects] = useState<Project[]>([])
  const latestProjects = useRef(projects)
  latestProjects.current = projects
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  // 题材：不让用户选，剧本分析时按故事内容自动归类（后端 _auto_project_type）；这里只取列表第一项做创建时的兜底值。
  const typeOptions = useProjectTypes()
  /* 首页输入的故事想法存一份草稿：页面刷新 / 热更新 / 误关都不丢 */
  const [desc, setDesc] = useState(() => {
    try {
      return sessionStorage.getItem('sh.homeDraft') || ''
    } catch {
      return ''
    }
  })
  useEffect(() => {
    try {
      if (desc) sessionStorage.setItem('sh.homeDraft', desc)
      else sessionStorage.removeItem('sh.homeDraft')
    } catch {
      /* 隐私模式等写不进去就算了 */
    }
  }, [desc])
  /* 画面风格 / 文本模型记住上次的选择 */
  const [style, setStyle] = useState(
    () => styleByKey(readPrefs().styleKey || '')?.prompt ?? styleByKey(DEFAULT_STYLE_KEY)?.prompt ?? '',
  )
  const [busy, setBusy] = useState(false)
  const [styleKey, setStyleKey] = useState<string>(() => {
    const k = readPrefs().styleKey
    return k && styleByKey(k) ? k : DEFAULT_STYLE_KEY
  })
  const [styleCat, setStyleCat] = useState<string>('全部')
  const [styleLibOpen, setStyleLibOpen] = useState(false)
  const [styleQuery, setStyleQuery] = useState('')
  const libGridRef = useRef<HTMLDivElement>(null)
  /* q1126u：风格库关掉后光标回到「风格」按钮，键盘用户接着按 Tab 不用从页面顶部重找 */
  const styleBtnRef = useRef<HTMLButtonElement>(null)
  const closeStyleLib = () => {
    setStyleLibOpen(false)
    window.requestAnimationFrame(() => styleBtnRef.current?.focus({ preventScroll: true }))
  }
  const libList = STYLE_PRESETS.filter((s) => inStyleGroup(s, styleCat) && styleMatchesQuery(s, styleQuery))
  const [textModel, setTextModel] = useState(() => readPrefs().textModel || '')
  /* 11-27：新建项目的视频模型。拆分镜按视频模型决定拆法（U24 / H3 = 15 秒一组、每组 4–5 镜；
     其他 = 普通分镜），所以建项目时就让人看到、能换。videoModel = 用户在首页明确选的（存本地偏好）；
     没选时显示并提交 defaultComfyVideo：账号级、启用的 H3 ComfyUI 视频工作流（和后端 _default_comfy_video_model 同口径）。 */
  const [videoModel, setVideoModel] = useState(() => readPrefs().videoModel || '')
  const [comfyVideoIds, setComfyVideoIds] = useState<string[] | null>(null)
  const [defaultComfyVideo, setDefaultComfyVideo] = useState('')
  useEffect(() => {
    let stop = false
    get<{ items?: Array<{ id: string; output_type?: string; prompt_profile?: string | null; project_id?: string | null; enabled?: boolean }> }>('/comfy/workflows')
      .then((out) => {
        if (stop) return
        const videos = (out.items || []).filter((w) => w.output_type === 'video')
        setComfyVideoIds(videos.map((w) => w.id))
        const h3 = videos.find((w) => w.prompt_profile === 'h3' && !w.project_id && w.enabled !== false)
        setDefaultComfyVideo(h3 ? `__comfy_workflow__:${h3.id}` : '')
      })
      /* 后端没开 / 旧版：当没有 ComfyUI 工作流，下拉照常列 API 模型 */
      .catch(() => { if (!stop) { setComfyVideoIds([]); setDefaultComfyVideo('') } })
    return () => { stop = true }
  }, [])
  /* 记住的是一条已经删掉的工作流：当没选，回到默认 */
  const videoPrefGone = !!comfyVideoIds && videoModel.startsWith('__comfy_workflow__:') &&
    !comfyVideoIds.includes(videoModel.slice('__comfy_workflow__:'.length))
  const createVideoModel = (videoPrefGone ? '' : videoModel) || defaultComfyVideo
  /* 批量管理 */
  const [selMode, setSelMode] = useState(false)
  const [checkedIds, setSelected] = useState<string[]>([])
  const [archiveProgress, setArchiveProgress] = useState<{ finished: number; total: number } | null>(null)
  /* 单卡项目管理菜单 */
  /* 同一时间只开一个：anchor = ⋯ 按钮；point = 右键位置 */
  const [menu, setMenu] = useState<CardMenuState | null>(null)
  const [rename, setRename] = useState<Project | null>(null)
  const [renameText, setRenameText] = useState('')
  /* 项目设置：就地弹框改，不跳进工作台 */
  const [settings, setSettings] = useState<Project | null>(null)
  /* 设置封面：从项目里已有的图里挑一张 */
  const [cover, setCover] = useState<Project | null>(null)
  const [coverImgs, setCoverImgs] = useState<ProjectAsset[]>([])
  const [coverLoading, setCoverLoading] = useState(false)
  const aliveRef = useRef(true)
  const loadSeq = useRef(0)
  const loadInFlight = useRef<{
    seq: number
    promise: Promise<ListOut<Project>>
  } | null>(null)

  const load = useCallback(async (quiet = false, fresh = false) => {
    let request = fresh ? null : loadInFlight.current
    if (!request) {
      const seq = ++loadSeq.current
      // 只有后台轮询才允许沿用后续页。初次加载、导入后和手动重试都取完整列表。
      const promise = loadProjectPages(quiet && !fresh ? latestProjects.current : [],
        () => aliveRef.current && loadInFlight.current?.promise === promise)
      request = { seq, promise }
      loadInFlight.current = request
      const clear = () => {
        if (loadInFlight.current === request) loadInFlight.current = null
      }
      void promise.then(clear, clear)
    } else if (request.seq !== loadSeq.current) {
      request.seq = ++loadSeq.current
    }

    const { seq, promise } = request
    try {
      const out = await promise
      if (!aliveRef.current || seq !== loadSeq.current) return
      /* q1125h：轮询每 2.5 秒拉一次，内容没变的项目沿用旧对象，memo 项目卡才不会每次都重画 */
      setProjects((prev) => reuseUnchanged(prev, out.items || []))
      setTotal(out.total ?? out.items?.length ?? 0)
      setLoadError(null)
    } catch (e) {
      if (aliveRef.current && seq === loadSeq.current) {
        setLoadError(friendlyError(e))
        if (!quiet) toast.err(`项目列表加载失败：${friendlyError(e)}`)
      }
    } finally {
      if (aliveRef.current && seq === loadSeq.current) setLoading(false)
    }
  }, [toast])

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      decideRef.current?.('cancel')
      loadSeq.current += 1
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  // 有漫剧任务在跑时，进度卡自动刷新
  const comicLive = feed.active.some((t) => t.domain === 'comic')

  /* 哪些项目有任务在跑：任务 payload 里带 project_id，卡片上直接标出来 */
  const busyProjects = useMemo(() => {
    const set = new Set<string>()
    for (const t of feed.active) {
      const pid = (t.payload || {}).project_id
      if (typeof pid === 'string' && pid) set.add(pid)
    }
    return set
  }, [feed.active])
  /* C13 首页卡片具体进度：每个项目取一条顶层任务（不取出片子任务），写成「出片 2/7 段 · 当前段 77%」。
     进度数和工作台片段卡、任务中心同一个来源（videoProgressOf） */
  const busyInfo = useMemo(() => {
    const map = new Map<string, { text: string; title: string; percent: number | null }>()
    const live = feed.active
    for (const t of live) {
      const payload = (t.payload || {}) as Record<string, unknown>
      const pid = payload.project_id
      if (typeof pid !== 'string' || !pid || payload.render_parent_id) continue
      if (map.has(pid) && !(t.result as Record<string, unknown> | null)?.render_children) continue
      const v = videoProgressOf(t, live)
      const rawStage = String(v?.stage || t.stage || '')
      const done = rawStage.match(/已完成\s*(\d+)\s*\/\s*(\d+)\s*镜/)
      const cur = rawStage.match(/当前片段\s*(\d+)%/)
      const percent = v ? v.percent : Number(t.progress) > 0 ? Math.round(Number(t.progress)) : null
      const text = done
        ? `出片 ${done[1]}/${done[2]} 镜${cur ? ` · 当前镜 ${cur[1]}%` : ''}`
        : v ? `出片 ${percent ?? 0}%`
        : (rawStage.split(/[；·]/)[0] || '执行中').trim().slice(0, 16) + (percent ? ` ${percent}%` : '')
      const eta = v ? etaText(v.etaSec, v.slow) : ''
      map.set(pid, { text, title: [percent != null ? `底部进度条＝整体 ${percent}%` : '', rawStage || '执行中', eta].filter(Boolean).join(' · '), percent })
    }
    return map
  }, [feed.active])
  /* 浏览器标签页标题提醒（和工作台同一套）：有任务在跑「(N) 生成中 · ShotFilm」，页面在后台时跑完显示完成 / 失败 */
  const homeLiveCount = useMemo(
    () => foldChildTasks(feed.active).length,
    [feed.active],
  )
  const noteTabFailed = useTabTitleNotice(null, homeLiveCount)
  /* 11-25 首页卡片「刚完成 / 失败」：项目从「有任务在跑」变成没有时，查一次它最近结束的顶层任务。
     成功留 8 秒，失败留 30 秒（悬停看原因）；取消的不提示。 */
  const [justEnded, setJustEnded] = useState<Map<string, EndedInfo>>(() => new Map())
  const prevBusyRef = useRef<Set<string> | null>(null)
  const endedTimers = useRef<Map<string, number>>(new Map())
  useEffect(() => {
    const prev = prevBusyRef.current
    prevBusyRef.current = busyProjects
    if (!prev) return
    const ended = [...prev].filter((pid) => !busyProjects.has(pid))
    for (const pid of ended) {
      void get<ListOut<Task>>('/tasks', { project_id: pid, limit: 20 })
        .then((out) => {
          /* 只看主任务：出片子任务、云机任务、出片后的人物一致性 / 衔接核验不算（它们最后结束，会盖掉出片本身的结果） */
          const last = (out?.items || []).find(
            (t) => !(t.payload || {}).render_parent_id && t.domain !== 'comfyui' && !/check|verify/.test(String(t.task_type || '')),
          )
          if (!last || !['succeeded', 'failed'].includes(String(last.status))) return
          const ok = last.status === 'succeeded'
          const label = endedLabel(last)
          if (!ok) noteTabFailed()
          /* q1125b：失败时悬停提示带上后端写好的「下一步怎么做」 */
          const failure = ok ? null : taskFailureOf(last)
          const next = nextStepLine(failure?.nextStep)
          const why = String(failure?.reason || (last.error ? humanError(last.error).text : '') || last.stage || '点右上角铃铛看原因').slice(0, 160)
          const info: EndedInfo = {
            ok,
            text: ok ? `${label}完成` : `${label}失败`,
            title: ok ? `${label}刚完成` : `${label}失败：${why}${next ? `\n${next}` : ''}`,
          }
          setJustEnded((m) => new Map(m).set(pid, info))
          window.clearTimeout(endedTimers.current.get(pid))
          endedTimers.current.set(pid, window.setTimeout(() => {
            endedTimers.current.delete(pid)
            setJustEnded((m) => {
              if (!m.has(pid)) return m
              const next = new Map(m)
              next.delete(pid)
              return next
            })
          }, ok ? 8000 : 30000))
        })
        .catch(() => {
          /* 查不到就不提示 */
        })
    }
  }, [busyProjects])
  useEffect(() => () => {
    for (const timer of endedTimers.current.values()) window.clearTimeout(timer)
  }, [])
  const liveWasActive = useRef(false)
  useEffect(() => {
    if (!comicLive) {
      if (liveWasActive.current) {
        liveWasActive.current = false
        void load(false, true)
      }
      return
    }
    liveWasActive.current = true
    let stopped = false
    let busy = false
    let timer: number | null = null
    const poll = async () => {
      if (stopped || busy) return
      busy = true
      try {
        await load(true)
      } finally {
        busy = false
        if (!stopped) timer = window.setTimeout(poll, 2500)
      }
    }
    void poll()
    return () => {
      stopped = true
      if (timer) window.clearTimeout(timer)
    }
  }, [comicLive, load])

  // 风格库：Esc 关闭
  useEffect(() => {
    if (!styleLibOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeStyleLib()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [styleLibOpen])

  // 批量模式：Esc 退出（弹窗 / 菜单开着时让它们先处理）
  useEffect(() => {
    if (!selMode || archiveProgress) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || document.querySelector(OVERLAY_SELECTOR)) return
      setSelMode(false)
      setSelected([])
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [selMode, archiveProgress])

  function exitSelect() {
    setSelMode(false)
    setSelected([])
  }

  /* 稳定引用：项目卡是 memo 组件，回调不变卡片才不会跟着整页重画 */
  const toggleOne = useCallback((id: string) => {
    setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
  }, [])

  function toggleAll() {
    setSelected(allSelected ? [] : shown.map((p) => p.id))
  }

  /* 删除的项目同时从顶栏「已打开的画布」标签里去掉（原画布项目列表有这一步，合并后保留） */
  function dropCanvasTabs(ids: string[]) {
    try {
      const key = 'sh.canvasTabs'
      const tabs = JSON.parse(window.localStorage.getItem(key) || '[]')
      if (Array.isArray(tabs)) {
        const next = tabs.filter((t: { id?: string }) => !t || !ids.includes(String(t.id)))
        if (next.length !== tabs.length) window.localStorage.setItem(key, JSON.stringify(next))
      }
    } catch {
      /* 读写不了本地存储就算了 */
    }
  }

  /* ---------- 删除：确认 → 先从列表拿掉 → 8 秒内可撤销 → 到时才真正删除（离开页面立即提交） ---------- */
  const UNDO_MS = 8000
  const [hiddenIds, setHiddenIds] = useState<Set<string>>(() => new Set())
  const [undoDel, setUndoDel] = useState<{ id: number; label: string; count: number } | null>(null)
  const pendingDel = useRef(new Map<number, { projects: Project[]; timer: number }>())
  const delSeq = useRef(0)
  const toastRef = useRef(toast)
  toastRef.current = toast

  const commitDelete = useCallback(async (batchId: number) => {
    const batch = pendingDel.current.get(batchId)
    if (!batch) return
    pendingDel.current.delete(batchId)
    window.clearTimeout(batch.timer)
    if (aliveRef.current) setUndoDel((cur) => (cur?.id === batchId ? null : cur))
    const ids = batch.projects.map((p) => p.id)
    let removed: string[] = []
    let failMsg = ''
    try {
      if (ids.length === 1) {
        try {
          await del(`/projects/${ids[0]}`)
        } catch (e) {
          if (!(e instanceof ApiError && e.status === 404)) throw e
        }
        removed = ids
      } else {
        await post<{ deleted: number }>('/projects/batch-delete', { ids })
        removed = ids
      }
    } catch (e) {
      failMsg = friendlyError(e)
    }
    if (removed.length) dropCanvasTabs(removed)
    if (aliveRef.current) {
      if (removed.length) {
        setProjects((prev) => prev.filter((x) => !removed.includes(x.id)))
        setTotal((n) => Math.max(0, n - removed.length))
      }
      setHiddenIds((cur) => {
        const next = new Set(cur)
        ids.forEach((id) => next.delete(id))
        return next
      })
    }
    if (failMsg) toastRef.current.err(`${ids.length > 1 ? `${ids.length} 个项目` : '项目'}没删掉：${failMsg}。已放回列表，可以稍后再删`)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /* 离开页面 / 关窗口时，把还在等撤销的删除立即提交 */
  useEffect(() => {
    const flush = () => {
      Array.from(pendingDel.current.keys()).forEach((id) => void commitDelete(id))
    }
    window.addEventListener('pagehide', flush)
    return () => {
      window.removeEventListener('pagehide', flush)
      flush()
    }
  }, [commitDelete])

  function startDelete(list: Project[]) {
    if (!list.length) return
    /* 上一批还在等撤销：先提交掉，同一时间只留一个撤销条 */
    if (undoDel) void commitDelete(undoDel.id)
    delSeq.current += 1
    const batchId = delSeq.current
    const timer = window.setTimeout(() => void commitDelete(batchId), UNDO_MS)
    pendingDel.current.set(batchId, { projects: list, timer })
    const ids = list.map((p) => p.id)
    setHiddenIds((cur) => {
      const next = new Set(cur)
      ids.forEach((id) => next.add(id))
      return next
    })
    setSelected((prev) => prev.filter((x) => !ids.includes(x)))
    setUndoDel({
      id: batchId,
      count: list.length,
      label: list.length === 1 ? `「${list[0].title || '未命名项目'}」` : `${list.length} 个项目`,
    })
  }

  function undoDelete() {
    if (!undoDel) return
    const batch = pendingDel.current.get(undoDel.id)
    setUndoDel(null)
    if (!batch) return
    window.clearTimeout(batch.timer)
    pendingDel.current.delete(undoDel.id)
    setHiddenIds((cur) => {
      const next = new Set(cur)
      batch.projects.forEach((p) => next.delete(p.id))
      return next
    })
    toast.ok(batch.projects.length === 1 ? '已撤销删除' : `已撤销，${batch.projects.length} 个项目都放回来了`)
  }

  /* 撤销条显示时 Ctrl+Z 撤销（输入框里的 Ctrl+Z 不拦） */
  useEffect(() => {
    if (!undoDel) return
    const onKey = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'z' || event.shiftKey) return
      const target = event.target as HTMLElement | null
      if (target?.closest('input, textarea, [contenteditable]:not([contenteditable="false"])')) return
      event.preventDefault()
      undoDelete()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  async function remove(p: Project) {
    const yes = await ask.confirm({
      title: `删除项目「${p.title}」？`,
      body: '项目下的分镜、片段和素材会一起删除。删除后 8 秒内可以撤销。',
      danger: true,
    })
    if (!yes) return
    startDelete([p])
  }

  async function removeSelected() {
    const ids = [...selected]
    if (!ids.length) return
    const yes = await ask.confirm({
      title: `删除选中的 ${ids.length} 个项目？`,
      body: '这些项目下的分镜、片段和素材会一起删除。删除后 8 秒内可以撤销。',
      danger: true,
    })
    if (!yes) return
    startDelete(projects.filter((p) => ids.includes(p.id)))
    exitSelect()
  }

  /** 不同项目可并行写入，最多同时请求 3 个，慢请求不阻塞后面的项目。 */
  async function archiveSelected(archived: boolean) {
    const total = selected.length
    if (!total || busy || archiveProgress) return
    const status = archived ? 'archived' : 'active'
    const pending = selected.values()
    const done = new Set<string>()
    let finished = 0
    setArchiveProgress({ finished, total })
    async function processNext() {
      for (const id of pending) {
        try {
          await patch(`/projects/${id}`, { status })
          done.add(id)
        } catch {
          /* 汇总后统一提示 */
        }
        setArchiveProgress({ finished: ++finished, total })
      }
    }
    await Promise.all(Array.from({ length: Math.min(3, total) }, processNext))
    setProjects((prev) => prev.map((x) => (done.has(x.id) ? { ...x, status } : x)))
    setArchiveProgress(null)
    const verb = archived ? '归档' : '取消归档'
    if (done.size === total) {
      exitSelect()
      toast.ok(`已${verb} ${done.size} 个项目${archived ? '，可在「已归档」里找回' : ''}`)
    } else {
      setSelected((prev) => prev.filter((id) => !done.has(id)))
      toast.err(`${total - done.size} 个项目${verb}失败，可重试`)
    }
  }

  function openRename(p: Project) {
    setRename(p)
    setRenameText(p.title)
  }
  /* 重命名弹窗打开时原名全选：直接输入就是改名 */
  const renameInputRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (!rename) return
    const id = window.setTimeout(() => {
      renameInputRef.current?.focus()
      renameInputRef.current?.select()
    }, 30)
    return () => window.clearTimeout(id)
  }, [rename])

  /** 打开封面选择：把这个项目里已经出图的资产拉出来当候选 */
  function openCover(p: Project) {
    setCoverLoading(true)
    setCoverImgs([])
    setCover(p)
  }

  useEffect(() => {
    if (!cover) return
    let current = true
    get<ListOut<ProjectAsset>>(`/projects/${cover.id}/assets`)
      .then(out => {
        if (current) setCoverImgs((out.items || []).filter(a => a.image_url))
      })
      .catch(e => {
        if (!current) return
        setCover(null)
        toastRef.current.err(`封面候选图没读出来：${friendlyError(e)}`)
      })
      .finally(() => { if (current) setCoverLoading(false) })
    return () => { current = false }
  }, [cover])

  async function useCover(url: string) {
    if (!cover) return
    setBusy(true)
    try {
      await patch(`/projects/${cover.id}`, { cover_url: url })
      setProjects((prev) => prev.map((x) => (x.id === cover.id ? { ...x, cover_url: url } : x)))
      setCover(current => current?.id === cover.id ? null : current)
      toast.ok('封面已更新')
    } catch (e) {
      toast.err(friendlyError(e))
    } finally {
      setBusy(false)
    }
  }

  /** 清掉手动封面，回到「自动取第一张资产图」 */
  async function clearCover() {
    if (!cover) return
    setBusy(true)
    try {
      await patch(`/projects/${cover.id}`, { cover_url: '' })
      setProjects((prev) => prev.map((x) => (x.id === cover.id ? { ...x, cover_url: null } : x)))
      setCover(current => current?.id === cover.id ? null : current)
      toast.ok('已恢复自动封面')
    } catch (e) {
      toast.err(friendlyError(e))
    } finally {
      setBusy(false)
    }
  }

  async function doRename() {
    if (!rename || busy) return
    const next = renameText.trim()
    if (!next) {
      /* 原来清空名字点保存会直接关掉弹窗、什么也没改，看着像保存成功了 */
      toast.warn('项目名称不能为空')
      renameInputRef.current?.focus()
      return
    }
    if (next === rename.title) {
      setRename(null)
      return
    }
    setBusy(true)
    try {
      await patch(`/projects/${rename.id}`, { title: next })
      setProjects((prev) => prev.map((x) => (x.id === rename.id ? { ...x, title: next } : x)))
      setRename(null)
      toast.ok('已重命名')
    } catch (e) {
      toast.err(friendlyError(e))
    } finally {
      setBusy(false)
    }
  }

  const fileRef = useRef<HTMLInputElement>(null)
  const ideaRef = useRef<HTMLTextAreaElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const [heroTab, setHeroTab] = useState<'upload' | 'ai'>(() => (readPrefs().tab === 'upload' ? 'upload' : 'ai'))
  const [ratio, setRatio] = useState<string>(() => {
    const saved = readPrefs().ratio
    return RATIOS.find(r => r === saved) ?? DEFAULT_RATIO
  })
  /* 搜索词 / 已归档视图存在本次会话里：进项目再返回还是原样 */
  const [query, setQuery] = useState(() => readSession('sh.homeQuery', ''))
  const [sort, setSort] = useState<SortKey>(() => {
    const v = readPrefs().sort
    return SORT_OPTIONS.some((o) => o.value === v) ? (v as SortKey) : 'created-desc'
  })
  const [showArchived, setShowArchived] = useState(() => readSession('sh.homeArchived', false))
  const [episodeCount, setEpisodeCount] = useState(() => readPrefs().episodeCount ?? '3')
  const [scriptMode, setScriptMode] = useState<'dialogue' | 'narration'>(() => (readPrefs().scriptMode === 'narration' ? 'narration' : 'dialogue'))
  /* 上传剧本：文件读出的 / 粘贴的文本都放这里，存会话草稿，刷新不丢 */
  const [upload, setUpload] = useState<UploadState>(initialUpload)
  const [parsing, setParsing] = useState<string | null>(null)
  const [uploadError, setUploadError] = useState<string | null>(null)
  const parseSeq = useRef(0)
  const submitLock = useRef(false)
  useEffect(() => {
    writePrefs({ tab: heroTab, styleKey, textModel, videoModel, ratio, episodeCount, scriptMode, sort })
  }, [heroTab, styleKey, textModel, videoModel, ratio, episodeCount, scriptMode, sort])
  useEffect(() => writeSession('sh.homeQuery', query || null), [query])
  useEffect(() => writeSession('sh.homeArchived', showArchived || null), [showArchived])
  useEffect(() => writeSession('sh.homeUpload', upload.text || upload.mode === 'paste' ? upload : null), [upload])

  /* 进项目再返回：回到原来的滚动位置 */
  const scrollRaf = useRef(0)
  const scrollRestored = useRef(false)
  useEffect(() => {
    if (loading || scrollRestored.current) return
    scrollRestored.current = true
    const y = readSession('sh.homeScroll', 0)
    if (y && scrollRef.current) scrollRef.current.scrollTop = y
  }, [loading])
  function onHomeScroll() {
    if (scrollRaf.current) return
    scrollRaf.current = window.requestAnimationFrame(() => {
      scrollRaf.current = 0
      writeSession('sh.homeScroll', scrollRef.current?.scrollTop || null)
    })
  }

  /* 「/」聚焦搜索框（不在输入框里、没有弹窗时） */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return
      const t = e.target as HTMLElement | null
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return
      if (document.querySelector(OVERLAY_SELECTOR)) return
      e.preventDefault()
      searchRef.current?.focus()
      searchRef.current?.select()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])
  const importRef = useRef<HTMLInputElement>(null)
  const [importing, setImporting] = useState(false)
  const [casesOpen, setCasesOpen] = useState(false)
  /* 打磨17（q1126z）：刚删掉、还在等撤销的项目已从列表拿掉，标题旁的数量也不再算它们 */
  const archivedCount = useMemo(() => projects.filter((p) => p.status === 'archived' && !hiddenIds.has(p.id)).length, [projects, hiddenIds])
  const IDEAS = [
    '一场暴雨夜，落魄剑客在山道隘口为护送的伤者断后，追兵首领竟是他失散多年的师兄。',
    '90年代的工厂小镇，女工发现厂长办公室的保险柜里藏着一封写给她母亲的信。',
    '赛博都市里，一名外卖骑手意外接到一份“送往过去”的订单。',
  ]
  /* 搜索：输入框立即响应，卡片列表的过滤排序放到空闲时做 */
  const deferredQuery = useDeferredValue(query)
  const shown = useMemo(() => {
    const q = deferredQuery.trim().toLowerCase()
    const list = projects.filter(
      (p) => !hiddenIds.has(p.id) &&
        (showArchived ? p.status === 'archived' : p.status !== 'archived') &&
        (!q || p.title.toLowerCase().includes(q)),
    )
    if (sort === 'title-asc') {
      list.sort((x, y) => (x.title || '').localeCompare(y.title || '', 'zh-Hans-CN'))
      return list
    }
    const [field, dir] = sort.split('-') as ['created' | 'updated', 'asc' | 'desc']
    const key = (p: Project) => String((field === 'created' ? p.created_at : p.updated_at || p.created_at) || '')
    list.sort((x, y) => (dir === 'desc' ? -1 : 1) * key(x).localeCompare(key(y)))
    return list
  }, [projects, deferredQuery, sort, showArchived, hiddenIds])
  const selected = useMemo(() => {
    const checked = new Set(checkedIds)
    return shown.filter((p) => checked.has(p.id)).map((p) => p.id)
  }, [checkedIds, shown])
  const allSelected = shown.length > 0 && shown.length === selected.length
  const activeCount = projects.filter((p) => !hiddenIds.has(p.id)).length - archivedCount
  const menuProject = menu ? projects.find((p) => p.id === menu.id) || null : null

  async function importCase(f: File | undefined) {
    if (!f || importing) return
    setImporting(true)
    try {
      const fd = new FormData()
      fd.append('file', f)
      const out = await post<{ project: Project }>('/project-cases/import', fd)
      toast.ok(`已导入「${out.project?.title || f.name}」`)
      setShowArchived(false)
      void load(false, true)
    } catch (e) {
      toast.err(friendlyError(e))
    } finally {
      setImporting(false)
    }
  }

  /* ---------- 项目包：复制 / 收集 / 导入 ---------- */
  const [pkg, setPkg] = useState<PackageOverlay | null>(null)
  const [flashId, setFlashId] = useState<string | null>(null)
  /* 拖文件进首页：script = 剧本文本，package = 项目包，any = 还看不出来（.md / .aicpkg 浏览器不给类型） */
  const [dropActive, setDropActive] = useState<false | 'script' | 'package' | 'any'>(false)
  const pkgBusy = useRef(false)
  const pkgImportRef = useRef<HTMLInputElement>(null)
  /* 「已导入过」弹窗里的选择，交回给正在轮询的 waitJob */
  const decideRef = useRef<((action: 'new' | 'cancel' | 'open') => void) | null>(null)

  /* 进度弹窗里的「已用 N 秒」由 PackageProgressDialog 自己每秒刷新，首页不再跟着重渲染 */

  /* 新卡片：滚到可见处并闪两下，告诉用户东西在哪 */
  useEffect(() => {
    if (!flashId) return
    const scroll = window.setTimeout(() => {
      document.querySelector(`[data-project-id="${flashId}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }, 120)
    const clear = window.setTimeout(() => setFlashId(null), 2600)
    return () => {
      window.clearTimeout(scroll)
      window.clearTimeout(clear)
    }
  }, [flashId, projects])

  async function waitJob(id: string, title: string): Promise<PackageJob> {
    let misses = 0
    let decisionHint = ''
    const path = `/project-packages/jobs/${id}`
    while (aliveRef.current) {
      let job: PackageJob
      try {
        job = (await api<{ job: PackageJob }>(path, { timeoutMs: 12000, retries: 0 })).job
        if (!aliveRef.current) break
        misses = 0
      } catch (error) {
        if (error instanceof ApiError && [401, 403, 404, 410].includes(error.status)) throw error
        /* 偶发断线不立刻判失败，连续 5 次才算 */
        if (++misses >= 5) throw error
        setPkg(current => current && { ...current, message: `正在重新连接，重试 ${misses}/4` })
        await sleep(800)
        continue
      }
      if (job.error) throw new Error(job.error)
      if (job.stage === 'duplicate' && job.duplicate && !job.done) {
        /* 同一个包导入过：停在这里等用户选，后端那边同样挂起、不用重新上传 */
        const duplicate = job.duplicate
        setPkg((current) => current && { ...current, title, duplicate, stage: 'duplicate', message: job.message, hint: decisionHint })
        const action = await new Promise<'new' | 'cancel' | 'open'>((resolve) => { decideRef.current = resolve })
        decideRef.current = null
        setPkg((current) => current && { ...current, duplicate: undefined, hint: '', message: action === 'new' ? '正在确认另存为新项目…' : '正在取消…' })
        try {
          await api(`${path}/decision`, { method: 'POST', body: { action: action === 'new' ? 'new' : 'cancel' }, timeoutMs: 12000 })
        } catch {
          // 回包丢失时服务端可能已经收到选择。先查询状态，只在还等确认时请用户重选。
          decisionHint = '上次选择没有确认成功，请重新选择。无需再次上传。'
        }
        if (action === 'open' && aliveRef.current) {
          setPkg(null)
          nav(`/comic/${duplicate.id}`)
          throw new Error('__opened_existing__')
        }
        await sleep(300)
        continue
      }
      setPkg((current) => current && {
        ...current,
        title,
        message: job.message,
        percent: current.kind === 'import' ? Math.floor(30 + job.percent * 0.7) : job.percent,
        stage: job.stage,
      })
      if (job.done) return job
      await sleep(500)
    }
    throw new Error('页面已离开')
  }

  function showWarnings(job: PackageJob) {
    for (const warning of job.warnings || []) toast.warn(warning)
  }

  async function landNewProject(project: Project | null | undefined) {
    setShowArchived(false)
    setQuery('')
    await load(false, true)
    if (project?.id) setFlashId(project.id)
  }

  async function duplicateProject(p: Project) {
    if (pkgBusy.current) return
    pkgBusy.current = true
    setPkg({ kind: 'copy', title: '正在复制项目', message: `正在复制「${p.title}」…`, percent: null, startedAt: Date.now() })
    try {
      const out = await post<{ project: Project; counts?: { missing_media?: number } }>(`/projects/${p.id}/duplicate`)
      setPkg(null)
      toast.ok(`已复制为「${out.project?.title || p.title + ' - 副本'}」`)
      if (out.counts?.missing_media) toast.warn(`原项目有 ${out.counts.missing_media} 个媒体文件已丢失，副本里同样缺失`)
      await landNewProject(out.project)
    } catch (error) {
      setPkg((current) => current && { ...current, error: friendlyError(error) })
    } finally {
      pkgBusy.current = false
    }
  }

  /** format=shuo：导出成 SHUO Canvas 能直接打开的项目包 */
  async function collectProject(p: Project, format: 'shotfilm' | 'shuo' = 'shotfilm') {
    if (pkgBusy.current) return
    pkgBusy.current = true
    const title = format === 'shuo' ? '正在收集项目（通用格式）' : '正在收集项目'
    setPkg({ kind: 'export', title, message: '正在整理项目数据…', percent: 0, stage: 'collect', startedAt: Date.now() })
    try {
      const started = await post<{ job: PackageJob }>(
        `/projects/${p.id}/package${format === 'shuo' ? '?format=shuo' : ''}`,
      )
      const job = await waitJob(started.job.id, title)
      setPkg((current) => current && { ...current, message: '项目包已就绪，请选择保存位置…', percent: 100, stage: 'save' })
      const filename = job.filename || `${p.title || '未命名项目'}${format === 'shuo' ? '-通用' : ''}.aicpkg`
      const saved = await downloadFile(`/project-packages/jobs/${job.id}/file`, filename)
      setPkg(null)
      if (saved) {
        /* 桌面版保存完会弹系统提示（带「打开所在文件夹」），这里只补一句结果，不再叠第二个弹窗 */
        toast.ok(`已${format === 'shuo' ? '导出为通用项目包' : '收集'}「${p.title}」→ ${filename}`)
        showWarnings(job)
      } else {
        toast.push('已取消保存')
        void del(`/project-packages/jobs/${job.id}`).catch(() => undefined)
      }
    } catch (error) {
      setPkg((current) => current && { ...current, error: friendlyError(error) })
    } finally {
      pkgBusy.current = false
    }
  }

  async function importPackage(file: File | undefined) {
    if (!file) return
    if (!PACKAGE_EXT.test(file.name)) {
      toast.err('请选择 .aicpkg 项目包（或 .zip 案例包）')
      return
    }
    if (pkgBusy.current) {
      toast.push('上一个项目包还在处理，请稍等')
      return
    }
    pkgBusy.current = true
    const title = '正在导入项目'
    setPkg({ kind: 'import', title, message: '正在上传项目包… 0%', percent: 0, stage: 'upload', startedAt: Date.now() })
    try {
      const form = new FormData()
      form.append('file', file)
      let started: { job: PackageJob }
      try {
        started = await uploadWithProgress<{ job: PackageJob }>('/projects/import-package', form, (ratio) => {
          /* 上传占前 30%，后端解包 / 落库占后 70% */
          setPkg((current) => current && {
            ...current,
            message: `正在上传项目包… ${Math.round(ratio * 100)}%`,
            percent: Math.round(ratio * 30),
          })
        })
      } catch (error) {
        /* 后端没重启但选的是旧案例包：退回老接口，照样能导 */
        if (isMissingRoute(error) && /\.zip$/i.test(file.name)) {
          setPkg(null)
          pkgBusy.current = false
          await importCase(file)
          return
        }
        throw error
      }
      const job = await waitJob(started.job.id, title)
      if (job.stage === 'cancelled') {
        setPkg(null)
        toast.push(job.message || '已取消导入')
        return
      }
      /* 不再连弹一串 toast：数量、提示、失败清单都放进导入摘要里，可展开、可复制 */
      setPkg((current) => current && {
        ...current,
        percent: 100,
        stage: 'done',
        result: {
          project: job.project,
          counts: job.counts || null,
          warnings: job.warnings || [],
          failures: job.failures || [],
        },
      })
      await landNewProject(job.project)
    } catch (error) {
      if ((error as Error)?.message === '__opened_existing__') return
      const message = friendlyError(error)
      setPkg((current) => current && { ...current, error: message, hint: nextStepHint(message) })
    } finally {
      pkgBusy.current = false
    }
  }

  /* 首页任意位置都能拖入：TXT / DOCX / PDF 剧本读进「上传剧本」，.aicpkg / .zip 项目包直接导入 */
  useEffect(() => {
    let depth = 0
    const hasFiles = (event: DragEvent) => Array.from(event.dataTransfer?.types || []).includes('Files')
    const kindOf = (event: DragEvent): 'script' | 'package' | 'any' => {
      const types = Array.from(event.dataTransfer?.items || []).filter((item) => item.kind === 'file').map((item) => item.type)
      if (types.length && types.every((type) => type.startsWith('text/') || type === 'application/pdf' || /wordprocessingml/.test(type))) return 'script'
      if (types.some((type) => /zip/i.test(type))) return 'package'
      return 'any'
    }
    const onEnter = (event: DragEvent) => {
      if (!hasFiles(event)) return
      depth += 1
      setDropActive(kindOf(event))
    }
    const onLeave = (event: DragEvent) => {
      if (!hasFiles(event)) return
      depth = Math.max(0, depth - 1)
      if (!depth) setDropActive(false)
    }
    const onOver = (event: DragEvent) => {
      if (!hasFiles(event)) return
      event.preventDefault()
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
    }
    const onDrop = (event: DragEvent) => {
      depth = 0
      setDropActive(false)
      const file = event.dataTransfer?.files?.[0]
      if (!file) return
      /* 文件一律自己处理，别让浏览器把它当网页打开 */
      event.preventDefault()
      if (PACKAGE_EXT.test(file.name)) void importPackageRef.current(file)
      else readTxtRef.current(file)
    }
    window.addEventListener('dragenter', onEnter)
    window.addEventListener('dragleave', onLeave)
    window.addEventListener('dragover', onOver)
    window.addEventListener('drop', onDrop)
    return () => {
      window.removeEventListener('dragenter', onEnter)
      window.removeEventListener('dragleave', onLeave)
      window.removeEventListener('dragover', onOver)
      window.removeEventListener('drop', onDrop)
    }
  }, [])
  const importPackageRef = useRef(importPackage)
  importPackageRef.current = importPackage
  const readTxtRef = useRef<(file: File | undefined) => void>(() => undefined)

  async function setArchived(p: Project, archived: boolean) {
    try {
      await patch(`/projects/${p.id}`, { status: archived ? 'archived' : 'active' })
      setProjects((prev) => prev.map((x) => (x.id === p.id ? { ...x, status: archived ? 'archived' : 'active' } : x)))
      toast.ok(archived ? `已归档「${p.title}」，可在「已归档」里找回` : `已取消归档「${p.title}」`)
    } catch (e) {
      toast.err(friendlyError(e))
    }
  }

  /* 主按钮：没内容 / 正在解析 / 超字数时禁用 */
  const uploadChars = useMemo(() => countChars(upload.text), [upload.text])
  const ideaChars = useMemo(() => Array.from(desc.trim()).length, [desc])
  const goReason =
    heroTab === 'upload'
      ? parsing
        ? '正在解析文件…'
        : !upload.text.trim()
          ? '请先上传剧本文件或粘贴文本'
          : uploadChars > SCRIPT_CHAR_LIMIT
            ? `超出 ${(uploadChars - SCRIPT_CHAR_LIMIT).toLocaleString()} 字，请删减到 100000 字以内`
            : ''
      : storyIdeaError(ideaChars)

  async function quickCreate() {
    if (busy || submitLock.current) return
    if (goReason) {
      toast.warn(goReason)
      return
    }
    const isUpload = heroTab === 'upload'
    const text = (isUpload ? upload.text : desc).trim()
    const type = typeOptions[0]?.key
    if (!type) {
      toast.err('题材列表还没加载出来，请稍后再试')
      return
    }
    submitLock.current = true
    setBusy(true)
    try {
      /* 上传剧本时可手填项目名称；留空沿用原规则：文件名 → 正文第一句 */
      const name = isUpload
        ? upload.title?.trim() || upload.file?.name.replace(/\.[^.]+$/, '').trim() || titleFromText(text)
        : titleFromText(text)
      const out = await post<{ project: Project }>('/projects', {
        title: (name || '未命名剧本').slice(0, 60),
        type,
        prod_style: prodStyleForStyleKey(styleKey),
        shot_tier: DEFAULT_SHOT_TIER,
        description: text.replace(/\s+/g, ' ').slice(0, 120),
        config: {
          stage: 'script',
          source: isUpload ? 'upload' : 'ai',
          /* 首页没手动选题材时，交给剧本分析按故事内容自动归类（见后端 _auto_project_type） */
          type_auto: true,
          /* 进工作台后预填到剧本原文框（见 ComicWorkspace 的 seed_text） */
          seed_text: text,
          seed_kind: isUpload ? 'upload' : 'ai',
          /* 集数、对白 / 旁白只在 AI 创作里选；上传的剧本按原文结构走，进工作台后仍可调整 */
          ...(isUpload ? {} : { episode_count: episodeCount ? Number(episodeCount) : undefined, script_mode: scriptMode }),
          style_key: styleKey,
          /* 风格提示词不能为空：为空时后端会退回默认的「国漫风格」，和选中的风格对不上 */
          style_prompt: style.trim() || styleByKey(styleKey)?.prompt || undefined,
          style_negative: styleByKey(styleKey)?.negative || undefined,
          aspect_ratio: ratio,
          resolution: DEFAULT_RESOLUTION,
          text_model: textModel || undefined,
          /* 空 = 交给后端挑默认（有 U24 用 U24，否则系统默认视频模型） */
          video_model: createVideoModel || undefined,
        },
      })
      if (!aliveRef.current) return
      toast.ok(isUpload ? '剧本已导入，正在进入工作台' : '项目已创建，正在进入工作台')
      if (isUpload) setUpload((current) => current === upload ? EMPTY_UPLOAD : current)
      else setDesc((current) => current === desc ? '' : current)
      nav(`/comic/${out.project.id}`)
    } catch (e) {
      toast.err(`创建项目失败：${friendlyError(e)}。内容已保留，可稍后重试`)
    } finally {
      setBusy(false)
      submitLock.current = false
    }
  }

  function pickScriptFile() {
    fileRef.current?.click()
  }

  /** 读剧本文件（点「上传剧本」和拖进页面共用）：TXT / DOCX / 文本型 PDF */
  async function loadScriptFile(file: File | undefined) {
    if (!file) return
    if (PACKAGE_EXT.test(file.name)) {
      void importPackage(file)
      return
    }
    setHeroTab('upload')
    if (upload.text.trim() && upload.mode === 'paste') {
      const yes = await ask.confirm({
        title: '用这个文件替换当前剧本文本？',
        body: '文本框里已经有内容，读入文件后会整段替换掉。',
        okText: '替换',
      })
      if (!yes) return
    }
    const seq = ++parseSeq.current
    setUploadError(null)
    setParsing(`正在读取「${file.name}」…`)
    try {
      const out = await readScriptFile(file, (message) => {
        if (seq === parseSeq.current) setParsing(message)
      })
      if (seq !== parseSeq.current) return
      if (out.chars > SCRIPT_CHAR_LIMIT) {
        const msg = `「${file.name}」共 ${out.chars.toLocaleString()} 字，超过 100000 字上限。请删减，或拆成几个文件分别导入`
        setUploadError(msg)
        toast.err(msg)
        return
      }
      setUpload((prev) => ({ mode: 'file', text: out.text, file: { name: file.name, size: file.size, kind: out.kind, pages: out.pages }, title: prev.title }))
      toast.ok(`已读入「${file.name}」，共 ${out.chars.toLocaleString()} 字`)
    } catch (error) {
      if (seq !== parseSeq.current) return
      const msg = error instanceof ScriptFileError ? error.message : `「${file.name}」解析失败，请另存为 TXT 后再上传`
      setUploadError(msg)
      toast.err(msg)
    } finally {
      if (seq === parseSeq.current) setParsing(null)
    }
  }
  readTxtRef.current = (file) => void loadScriptFile(file)

  /** 故事示例：已经写了自己的内容时先确认，别把用户的输入盖掉 */
  async function fillIdea() {
    const cur = desc.trim()
    if (cur && !IDEAS.includes(cur)) {
      const yes = await ask.confirm({ title: '用故事示例替换当前内容？', body: '输入框里已有你写的内容，替换后无法恢复。', okText: '替换' })
      if (!yes) return
    }
    const pool = IDEAS.filter((x) => x !== cur)
    setDesc(pool[Math.floor(Math.random() * pool.length)] || IDEAS[0])
    ideaRef.current?.focus()
  }

  /** 空状态引导：切到对应标签并回到顶部 */
  function startFrom(tab: 'upload' | 'ai') {
    setHeroTab(tab)
    scrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' })
    if (tab === 'ai') window.setTimeout(() => ideaRef.current?.focus(), 60)
  }

  /* ---------- 合并后的项目列表：一个项目两个视图（工作台 / 画布），点卡片进上次用的那个 ---------- */
  const [creatingCanvas, setCreatingCanvas] = useState(false)
  async function createBlankCanvas() {
    if (creatingCanvas) return
    setCreatingCanvas(true)
    try {
      const out = await post<{ project: Project }>('/projects', { title: '未命名画布', config: { stage: 'script', aspect_ratio: ratio } })
      nav(`/projects/${out.project.id}/canvas`)
    } catch (e) {
      toast.err(`新建画布失败：${friendlyError(e)}`)
    } finally {
      setCreatingCanvas(false)
    }
  }
  /* 项目卡里的跳转统一走 goTo：引用稳定，nav 变了也不让所有卡片重画 */
  const navRef = useRef(nav)
  navRef.current = nav
  const goTo = useCallback((path: string) => navRef.current(path), [])
  /* 旧地址 /projects-classic 会跳到 /projects?list=1：直接滚到项目列表 */
  useEffect(() => {
    if (!new URLSearchParams(window.location.search).has('list')) return
    const id = window.setTimeout(() => document.querySelector('.sh-projects')?.scrollIntoView({ block: 'start' }), 60)
    return () => window.clearTimeout(id)
  }, [])

  function menuItems(p: Project): CardMenuItem[] {
    const archived = p.status === 'archived'
    return [
      /* 「在工作台 / 画布打开」和卡片底部两个按钮重复、「批量选择」和工具栏「批量管理」重复，已从菜单去掉 */
      /* 编辑 */
      { key: 'rename', label: '重命名', icon: <PencilLine size={15} />, onSelect: () => openRename(p) },
      { key: 'cover', label: '设置封面', icon: <ImageIcon size={15} />, onSelect: () => void openCover(p) },
      { key: 'dup', label: '复制项目', icon: <Copy size={15} />, hint: '生成一份副本，剧本和素材一起复制', onSelect: () => void duplicateProject(p) },
      { kind: 'sep', key: 's1' },
      /* 导出 */
      { key: 'pack', label: '收集项目', icon: <Package size={15} />, hint: '把项目和全部素材打包成 .aicpkg，可在别的电脑导入', onSelect: () => void collectProject(p) },
      { key: 'shuo', label: '导出为通用项目包', icon: <PackageOpen size={15} />, hint: '导出成其他同类工作台也能直接打开的 .aicpkg（剧本、素材、分镜和视频）', onSelect: () => void collectProject(p, 'shuo') },
      { kind: 'sep', key: 's2' },
      /* 设置 / 管理 */
      { key: 'settings', label: '项目设置', icon: <Settings2 size={15} />, onSelect: () => setSettings(p) },
      {
        key: 'archive',
        label: archived ? '取消归档' : '归档项目',
        icon: archived ? <ArchiveRestore size={15} /> : <Archive size={15} />,
        hint: archived ? '移回「我的项目」' : '暂时不用的项目收进「已归档」，随时可找回',
        onSelect: () => void setArchived(p, !archived),
      },
      { kind: 'sep', key: 's3' },
      { key: 'del', label: '删除项目', icon: <Trash2 size={15} />, danger: true, onSelect: () => void remove(p) },
    ]
  }

  return (
    <>
      <div ref={scrollRef} className="sf-scroll sh-home" onScroll={onHomeScroll}>
        <section className="sh-hero">
          <h1 className="sh-h1">从一个想法到完整的 AI 视频</h1>
          <p className="sh-sub">输入想法或上传剧本，和 AI 一起完成创作</p>

          <div className="sh-composer">
            <div className="sh-tabs" role="tablist" aria-label="创作方式">
              <button
                type="button"
                role="tab"
                aria-selected={heroTab === 'upload'}
                className={`sh-tab${heroTab === 'upload' ? ' on' : ''}`}
                onClick={() => setHeroTab('upload')}
              >
                <Upload size={14} aria-hidden="true" />
                上传剧本
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={heroTab === 'ai'}
                className={`sh-tab${heroTab === 'ai' ? ' on' : ''}`}
                onClick={() => setHeroTab('ai')}
              >
                <Sparkles size={14} aria-hidden="true" />
                AI 创作
              </button>
            </div>
            <input
              ref={fileRef}
              type="file"
              accept={SCRIPT_ACCEPT}
              hidden
              onChange={(e) => {
                void loadScriptFile(e.target.files?.[0])
                e.target.value = ''
              }}
            />
            <div className={`sh-box${heroTab === 'upload' ? ' is-upload' : ''}`}>
              {heroTab === 'upload' ? (
                <UploadPanel
                  state={upload}
                  onChange={(next) => {
                    setUploadError(null)
                    setUpload(next)
                  }}
                  parsing={parsing}
                  error={uploadError}
                  dragging={!!dropActive && dropActive !== 'package'}
                  onPick={pickScriptFile}
                  onSubmitShortcut={() => void quickCreate()}
                />
              ) : (
                <div className="sh-box-main">
                  <div className="sh-box-head">
                    <label htmlFor="sh-story-idea">输入故事想法</label>
                    <button type="button" className="sh-link" title="随机填入一个故事示例" onClick={() => void fillIdea()}>
                      ↻ 故事示例
                    </button>
                  </div>
                  <textarea
                    ref={ideaRef}
                    id="sh-story-idea"
                    className="sh-textarea"
                    value={desc}
                    onChange={(e) => setDesc(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
                        e.preventDefault()
                        void quickCreate()
                      }
                    }}
                    placeholder="写下人物、冲突或想要的氛围，一句话也可以，AI 会扩写成完整剧本……"
                  />
                  <div className={`sh-count${ideaChars > STORY_IDEA_LIMIT ? ' is-over' : ''}`}>
                    {goReason
                      ? <span className="sh-go-hint">{goReason}</span>
                      : <span className="sh-kbd-hint">Ctrl + Enter 开始创作</span>}
                    <span>{ideaChars} / {STORY_IDEA_LIMIT}</span>
                  </div>
                </div>
              )}
            </div>
            <div className={`sh-bar${heroTab === 'ai' ? ' sh-bar-ai' : ''}`}>
              <div className="sh-pill sh-pill-model" title="剧本 / 台本模型">
                <ModelPicker scene="text_generation" value={textModel} onChange={setTextModel} dark menuWidth={300} />
              </div>
              <div
                className="sh-pill sh-pill-model"
                title={'视频模型：决定拆分镜怎么拆、出片用哪个。U24（ComfyUI H3 工作流）按 15 秒一组、每组 4–5 镜拆，其他模型按普通分镜拆。进工作台后也能在项目设置里改'}
              >
                <ModelPicker
                  scene="video_generation"
                  value={createVideoModel}
                  /* 选「跟随项目设置」= 清掉首页偏好，回到默认（有 U24 就是 U24） */
                  onChange={setVideoModel}
                  autoDefault={false}
                  /* 只为让空值时按钮显示「默认 · xxx」或「未选视频模型」 */
                  onPromptFormat={() => undefined}
                  includeComfyWorkflows
                  dark
                  menuWidth={300}
                />
              </div>
              <button
                type="button"
                ref={styleBtnRef}
                className="sh-chip"
                title={`画面风格：${styleByKey(styleKey)?.label || '自定义'}（点击打开风格库）`}
                onClick={() => setStyleLibOpen(true)}
              >
                <span className="star">✦</span>
                <span className="sf-truncate" style={{ maxWidth: 110 }}>{styleByKey(styleKey)?.label || (styleKey === '__custom' ? '自定义风格' : '选择风格')}</span>
                <svg className="caret" viewBox="0 0 12 12" width="10" height="10" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
                  <path d="M3 4.5 6 7.5 9 4.5" />
                </svg>
              </button>
              <div className="sh-pill sh-ratio">
                <ChipSelect
                  dark
                  title={`新项目画幅 · ${ratioLabel(ratio)}`}
                  value={ratio}
                  options={RATIOS.map(value => ({ value, label: ratioLabel(value), displayLabel: ratioLabel(value).split(' · ')[0] }))}
                  onChange={setRatio}
                />
              </div>
              {heroTab === 'ai' && (
                <>
                  <div className="sh-pill sh-episode-count">
                    <EpisodePicker value={episodeCount} onChange={setEpisodeCount} />
                  </div>
                  <button
                    type="button"
                    className="sh-chip"
                    title={scriptMode === 'dialogue' ? '当前：对白剧本（角色对话为主）。点击切换为旁白剧本' : '当前：旁白剧本（解说旁白为主）。点击切换为对白剧本'}
                    onClick={() => setScriptMode((m) => (m === 'dialogue' ? 'narration' : 'dialogue'))}
                  >
                    <span className="caret" style={{ opacity: 0.9 }}>⇄</span>
                    {scriptMode === 'dialogue' ? '对白剧本' : '旁白剧本'}
                  </button>
                </>
              )}
              {heroTab === 'upload' && goReason && !busy ? <span className="sh-go-hint" title={goReason}>{goReason}</span> : null}
              <button
                type="button"
                className="sh-go"
                onClick={() => void quickCreate()}
                disabled={busy || !!goReason}
                title={goReason || (heroTab === 'upload' ? '用这份剧本新建项目并进入工作台' : '新建项目，进入工作台后由 AI 扩写剧本')}
              >
                {busy && <span className="sf-spin" />}
                {busy
                  ? heroTab === 'upload' ? '正在导入…' : '正在创建…'
                  : heroTab === 'upload' ? <>导入剧本 <span aria-hidden="true">→</span></> : '开始创作'}
              </button>
            </div>
          </div>
        </section>

        <section className="sh-projects">
          <div className="sh-proj-head">
            <h2>
              {showArchived ? '已归档项目' : '我的项目'}
              {!loading && !loadError ? (
                <span className="sh-proj-count" title={query.trim() ? '搜索到的 / 全部' : undefined}>
                  {query.trim() ? `${shown.length} / ` : ''}{showArchived ? archivedCount : activeCount}
                </span>
              ) : null}
            </h2>
            <div className="sh-proj-tools">
              {archiveProgress ? (
                <span className="sh-sel-count" role="status">
                  <span className="sf-spin" /> {showArchived ? '取消归档' : '归档'}中 {archiveProgress.finished} / {archiveProgress.total}
                </span>
              ) : selMode ? (
                <>
                  <span className="sh-sel-count">已选 <b>{selected.length}</b> / {shown.length}</span>
                  {!selected.length ? <span className="sh-sel-hint">点卡片勾选，按 Esc 退出</span> : null}
                  <button type="button" className="sh-tool" onClick={toggleAll} disabled={!shown.length || busy} title={busy ? '正在处理，稍等' : !shown.length ? '没有可选的项目' : undefined}>
                    {allSelected ? '取消全选' : '全选'}
                  </button>
                  <button type="button" className="sh-tool" onClick={() => void archiveSelected(!showArchived)} disabled={!selected.length || busy} title={busy ? '正在处理，稍等' : !selected.length ? '先勾选项目' : undefined}>
                    {showArchived ? <ArchiveRestore size={14} /> : <Archive size={14} />}
                    {showArchived ? '取消归档' : '归档'}
                  </button>
                  <button type="button" className="sh-tool danger" onClick={removeSelected} disabled={!selected.length || busy} title={busy ? '正在处理，稍等' : !selected.length ? '先勾选项目' : undefined}>
                    <Trash2 size={14} />
                    删除
                  </button>
                  <button type="button" className="sh-tool primary" onClick={exitSelect} title="退出批量管理（Esc）">
                    完成
                  </button>
                </>
              ) : (
                <>
                  <div className="sh-pill sh-pill-tool sh-import">
                    <ChipSelect
                      dark
                      value=""
                      placeholder={importing ? '导入中…' : '导入项目'}
                      title="导入项目：支持其他工作台导出的 .aicpkg，也可以直接拖到页面上"
                      menuWidth={250}
                      disabled={importing}
                      options={[
                        { value: 'pkg', label: '导入项目包（.aicpkg）' },
                        { value: 'zip', label: '导入案例包（.zip）' },
                        { value: 'case', label: '从案例库复制' },
                      ]}
                      onChange={(v) => {
                        if (v === 'pkg') pkgImportRef.current?.click()
                        else if (v === 'zip') importRef.current?.click()
                        else if (v === 'case') setCasesOpen(true)
                      }}
                    />
                  </div>
                  <input
                    ref={pkgImportRef}
                    type="file"
                    accept=".aicpkg,.zip"
                    hidden
                    onChange={(e) => {
                      void importPackage(e.target.files?.[0])
                      e.target.value = ''
                    }}
                  />
                  <input
                    ref={importRef}
                    type="file"
                    accept=".zip"
                    hidden
                    onChange={(e) => {
                      void importCase(e.target.files?.[0])
                      e.target.value = ''
                    }}
                  />
                  <label className="sh-search">
                    <Search size={14} aria-hidden="true" />
                    <input
                      ref={searchRef}
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape' && query) {
                          e.preventDefault()
                          e.stopPropagation()
                          setQuery('')
                        }
                      }}
                      placeholder="搜索项目名称"
                      aria-label="搜索项目名称"
                    />
                    {query ? (
                      <button
                        type="button"
                        className="sh-search-x"
                        title="清除搜索（Esc）"
                        aria-label="清除搜索"
                        onClick={() => {
                          setQuery('')
                          searchRef.current?.focus()
                        }}
                      >
                        <X size={13} />
                      </button>
                    ) : (
                      <kbd className="sh-kbd" title="按 / 快速搜索">/</kbd>
                    )}
                  </label>
                  <div className="sh-pill sh-pill-tool sh-sort">
                    <ChipSelect
                      dark
                      align="right"
                      value={sort}
                      onChange={(v) => setSort(v as SortKey)}
                      menuWidth={140}
                      title="排序方式"
                      options={SORT_OPTIONS}
                    />
                  </div>
                  <button
                    type="button"
                    className={`sh-tool${showArchived ? ' on' : ''}`}
                    onClick={() => setShowArchived((v) => !v)}
                    disabled={!showArchived && archivedCount === 0}
                    title={!showArchived && archivedCount === 0 ? '还没有归档的项目，可以在卡片的 ⋯ 菜单里归档' : undefined}
                  >
                    {showArchived ? <ArrowLeft size={14} /> : <Archive size={14} />}
                    {showArchived ? '返回项目' : `已归档 ${archivedCount}`}
                  </button>
                  {shown.length > 0 ? (
                    <button type="button" className="sh-tool" onClick={() => setSelMode(true)} title="批量归档或删除项目">
                      <ListChecks size={14} />
                      批量管理
                    </button>
                  ) : null}
                </>
              )}
            </div>
          </div>

          {!loading && total > projects.length && (
            <div className="sh-cap-note" role="status">
              暂时只读到 {projects.length} / {total} 个项目，搜索和全选只覆盖已加载的项目。
              <button type="button" className="sh-link" onClick={() => void load(false, true)}>重新加载</button>
            </div>
          )}
          {loading ? (
            <div className="sh-grid" aria-busy="true" aria-label="正在加载项目">
              {Array.from({ length: 4 }, (_, i) => (
                <div key={i} className="sh-card sh-skel" aria-hidden="true">
                  <div className="sh-cover" />
                  <div className="sh-card-body">
                    <i />
                    <i />
                    <i />
                  </div>
                </div>
              ))}
            </div>
          ) : loadError && projects.length === 0 ? (
            <div className="sh-state is-error" role="alert">
              <CircleAlert size={22} aria-hidden="true" />
              <b>项目列表加载失败</b>
              <span>{loadError}</span>
              <div className="acts">
                <button
                  type="button"
                  className="sh-tool primary"
                  onClick={() => {
                    setLoading(true)
                    void load(false, true)
                  }}
                >
                  重新加载
                </button>
              </div>
            </div>
          ) : projects.length === 0 && !showArchived ? (
            <div className="sh-state sh-first">
              <svg className="sh-first-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M7 3.75h8.5L19 7.25v13H7z" />
                <path d="M15.5 3.75v3.5H19M10 11h6M10 14.5h6M10 18h4" />
              </svg>
              <b>还没有项目</b>
              <span>写下故事想法、上传剧本，或直接在画布上制作图片和视频。</span>
              <div className="acts">
                <button type="button" className="sh-tool" onClick={() => startFrom('ai')}>
                  <BookOpen size={14} /> 新建剧本项目
                </button>
                <button type="button" className="sh-tool" disabled={creatingCanvas} onClick={() => void createBlankCanvas()}>
                  <LayoutDashboard size={14} /> {creatingCanvas ? '正在新建…' : '新建空白画布'}
                </button>
              </div>
            </div>
          ) : shown.length === 0 ? (
            <div className="sh-state">
              {/* q1126u：在「已归档」里搜索没结果时，原来写「没有已归档的项目」、按钮是「返回项目」，看着像归档丢了 */}
              {/* 打磨17（q1126z）：「我的项目」一个都不剩（全归档了 / 刚删掉还在等撤销）时，原来会写「没有名称包含「」的项目」 */}
              <b>{showArchived ? (query.trim() ? '没有匹配的已归档项目' : '没有已归档的项目') : query.trim() ? '没有匹配的项目' : '「我的项目」里暂时没有项目'}</b>
              <span className="sf-truncate" title={query.trim()}>
                {query.trim()
                  ? `没有名称包含「${query.trim()}」的${showArchived ? '已归档' : ''}项目，换个关键词试试`
                  : showArchived
                    ? '在项目卡片的 ⋯ 菜单里可以归档暂时不用的项目'
                    : archivedCount > 0
                      ? `另外 ${archivedCount} 个项目在「已归档」里，点右上角「已归档 ${archivedCount}」就能看到`
                      : '在上方写下故事想法或上传剧本，就会创建新项目'}
              </span>
              <div className="acts">
                {!query.trim() && showArchived ? (
                  <button type="button" className="sh-tool" onClick={() => setShowArchived(false)}>
                    <ArrowLeft size={14} />
                    返回项目
                  </button>
                ) : !query.trim() && archivedCount > 0 ? (
                  <button type="button" className="sh-tool" onClick={() => setShowArchived(true)}>
                    <Archive size={14} />
                    查看已归档
                  </button>
                ) : !query.trim() ? (
                  <button type="button" className="sh-tool" onClick={() => startFrom('ai')}>
                    创建项目
                  </button>
                ) : (
                  <button
                    type="button"
                    className="sh-tool"
                    onClick={() => {
                      setQuery('')
                      searchRef.current?.focus()
                    }}
                  >
                    <X size={14} />
                    清除搜索
                  </button>
                )}
              </div>
            </div>
          ) : (
            <div className="sh-grid" inert={!!archiveProgress}>
              {shown.map((p) => {
                const info = busyInfo.get(p.id)
                return (
                  <HomeProjectCard
                    key={p.id}
                    p={p}
                    picked={selected.includes(p.id)}
                    selMode={selMode}
                    flash={flashId === p.id}
                    menuOpen={menu?.id === p.id}
                    running={busyProjects.has(p.id)}
                    busyText={info?.text || ''}
                    busyTitle={info?.title || ''}
                    busyPercent={info?.percent ?? null}
                    ended={justEnded.get(p.id) ?? null}
                    onToggle={toggleOne}
                    onMenu={setMenu}
                    onGo={goTo}
                  />
                )
              })}
              {!showArchived && !selMode ? (
                <>
                  {/* 11-24 照 SHUO Canvas（story-project-create-tile「+ 新建剧本项目」）：列表末尾的新建剧本卡，
                      点了回到顶部并聚焦故事想法输入框（和空状态「创建第一个项目」同一动作）。搜索无结果时不显示 */}
                  {shown.length > 0 ? (
                    <button type="button" className="sh-card sh-new sh-new-story" onClick={() => startFrom('ai')} aria-label="新建剧本项目">
                      <span className="sh-new-plus" aria-hidden="true">+</span>
                      <span>新建剧本项目</span>
                      <small>写下故事想法或上传剧本，AI 拆成分集与分镜</small>
                    </button>
                  ) : null}
                  <button type="button" className="sh-card sh-new" disabled={creatingCanvas} aria-busy={creatingCanvas} onClick={() => void createBlankCanvas()}>
                    <LayoutDashboard size={18} aria-hidden="true" />
                    <span>{creatingCanvas ? '正在新建…' : '新建空白画布'}</span>
                    <small>不写剧本，直接在画布上连节点出图出片</small>
                  </button>
                </>
              ) : null}
            </div>
          )}
          {menu && menuProject ? (
            <ProjectCardMenu
              key={`${menu.id}-${menu.point ? 'p' : 'a'}`}
              anchor={menu.anchor}
              point={menu.point}
              label={`「${menuProject.title}」的操作`}
              items={menuItems(menuProject)}
              onClose={() => setMenu(null)}
            />
          ) : null}
        </section>
      </div>

      <Modal
        open={!!rename}
        title="重命名项目"
        onClose={() => setRename(null)}
        footer={
          <>
            <button className="sf-btn" onClick={() => setRename(null)}>
              取消
            </button>
            <button className="sf-btn primary" onClick={doRename} disabled={busy || !renameText.trim()} title={!renameText.trim() ? '先填一个项目名称' : undefined}>
              {busy && <span className="sf-spin" />}
              保存
            </button>
          </>
        }
      >
        <div className="sf-field">
          <label className="sf-label">项目名称</label>
          <input
            ref={renameInputRef}
            className="sf-input"
            value={renameText}
            maxLength={60}
            autoFocus
            onChange={(e) => setRenameText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) void doRename()
            }}
          />
          {/* 打磨17（q1126z）：名字清空时「保存」是灰的，原因原来只在悬停提示里 */}
          {!renameText.trim() ? <div className="sh-rename-hint" role="status">项目名称不能为空，填好才能保存</div> : null}
        </div>
      </Modal>

      {styleLibOpen && (
        <div className="sh-lib-mask" onClick={closeStyleLib}>
          <div
            className="sh-lib"
            role="dialog"
            aria-modal="true"
            aria-label="风格库"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              /* q1126u：Tab 只在风格库里转，不跑到被遮住的首页上 */
              if (e.key !== 'Tab') return
              const items = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('input, button:not([disabled])'))
              if (!items.length) return
              const first = items[0]
              const last = items[items.length - 1]
              if (e.shiftKey && document.activeElement === first) {
                e.preventDefault()
                last.focus()
              } else if (!e.shiftKey && document.activeElement === last) {
                e.preventDefault()
                first.focus()
              }
            }}
          >
            <div className="sh-lib-head">
              <div>
                <div className="sh-lib-title">风格库</div>
                <div className="sh-lib-sub">为后续角色、场景、道具和分集画面统一视觉方向</div>
              </div>
              <label className="sh-search">
                <span>⌕</span>
                <input value={styleQuery} onChange={(e) => setStyleQuery(e.target.value)} placeholder="搜索风格" aria-label="搜索风格" autoFocus />
              </label>
              {/* p12ui2：原来只能按 Esc 或点外面关，新手找不到关闭的地方 */}
              <button type="button" className="sh-lib-x" title="关闭风格库" aria-label="关闭风格库" onClick={closeStyleLib}>
                <X size={16} />
              </button>
            </div>
            <div className="sh-lib-cats">
              {STYLE_GROUPS.map((c) => (
                <button
                  key={c}
                  type="button"
                  className={`sh-lib-cat${styleCat === c ? ' on' : ''}`}
                  aria-pressed={styleCat === c}
                  title={styleGroupTitle(c)}
                  onClick={() => { setStyleCat(c); libGridRef.current?.scrollTo({ top: 0 }) }}
                >
                  {styleGroupLabel(c)}
                </button>
              ))}
            </div>
            <div className="sh-lib-grid" ref={libGridRef}>
              {libList.map((s) => (
                <button
                  key={s.key}
                  type="button"
                  className={`sh-lib-card${styleKey === s.key ? ' on' : ''}`}
                  aria-pressed={styleKey === s.key}
                  title={s.label}
                  onClick={() => { setStyleKey(s.key); setStyle(s.prompt); closeStyleLib() }}
                >
                  <img src={s.thumb} alt={s.label} loading="lazy" decoding="async" />
                  <span className="lb">{s.label}</span>
                  {styleKey === s.key && <span className="chk">✓</span>}
                </button>
              ))}
              {libList.length === 0 && (
                <div className="sh-lib-empty">
                  {/* 打磨17（q1126z）：分类 + 搜索一起筛空时，说清楚是在哪一类里没找到，并给「到全部里找」 */}
                  <div>{styleQuery.trim() ? `「${styleGroupLabel(styleCat)}」里没有找到「${styleQuery.trim()}」` : '这一类下暂时没有风格'}</div>
                  {styleQuery.trim() ? <button type="button" onClick={() => setStyleQuery('')}>清除搜索</button> : null}
                  {styleCat !== '全部' ? <button type="button" onClick={() => setStyleCat('全部')}>到「全部」里找</button> : null}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {dropActive && !pkg ? (
        <div className="sh-pkg-drop" aria-hidden="true">
          <div className="box">
            <span className="ico">⇩</span>
            <b>{dropActive === 'script' ? '松开读入剧本' : dropActive === 'package' ? '松开导入项目包' : '松开导入'}</b>
            <span>
              {dropActive === 'script'
                ? '支持 TXT、DOCX、文本型 PDF，读入后在「上传剧本」里确认，再点「导入剧本」'
                : dropActive === 'package'
                  ? '支持 .aicpkg 项目包（本软件或其他工作台导出）、.zip 案例包'
                  : '剧本（TXT / DOCX / PDF）读进「上传剧本」；项目包 .aicpkg / .zip 直接导入'}
            </span>
          </div>
        </div>
      ) : null}

      {pkg ? (
        <PackageProgressDialog
          pkg={pkg}
          onClose={() => setPkg(null)}
          onDecide={(action) => decideRef.current?.(action)}
          onEnter={(project) => { setPkg(null); nav(`/comic/${project.id}`) }}
          onCanvas={(project) => { setPkg(null); nav(`/projects/${project.id}/canvas`) }}
        />
      ) : null}

      <CaseLibraryModal
        open={casesOpen}
        onClose={() => setCasesOpen(false)}
        onCopied={(project) => {
          setCasesOpen(false)
          nav(`/projects/${project.id}/canvas`)
        }}
      />

      <ComicSettingsModal
        project={settings}
        open={!!settings}
        onClose={() => setSettings(null)}
        onSaved={(p) => {
          /* 列表里那份也跟着换掉，否则关掉再开还是旧配置 */
          setProjects((prev) => prev.map((x) => (x.id === p.id ? p : x)))
          setSettings(prev => prev?.id === p.id ? p : prev)
        }}
      />

      <Modal
        open={!!cover}
        title="设置封面"
        sub="从项目里已有的图挑一张"
        onClose={() => setCover(null)}
        width={720}
        footer={
          <>
            {cover?.cover_url ? (
              <button className="sf-btn" onClick={() => void clearCover()} disabled={busy}>
                恢复自动封面
              </button>
            ) : null}
            <button className="sf-btn" onClick={() => setCover(null)}>
              关闭
            </button>
          </>
        }
      >
        {coverLoading ? (
          <div className="sf-hint">正在读取图片…</div>
        ) : coverImgs.length === 0 ? (
          <div className="sf-hint">这个项目还没有出好的素材图。先在卡片上点「工作台」→「素材设定」给角色或场景出图，再回来选封面。</div>
        ) : (
          <div className="sf-thumbs">
            {coverImgs.map((a) => (
              <button
                key={a.id}
                className={`sf-thumb${cover?.cover_url === a.image_url ? ' on' : ''}`}
                title={a.name}
                disabled={busy}
                onClick={() => void useCover(a.image_url as string)}
              >
                <img src={thumbUrl(a.image_url as string, 240)} alt={a.name} loading="lazy" decoding="async" />
              </button>
            ))}
          </div>
        )}
      </Modal>
      {undoDel ? (
        <div className="sh-undo" role="status" aria-live="polite" key={undoDel.id}>
          <span className="sh-undo-text">已删除<b title={undoDel.label}>{undoDel.label}</b></span>
          <button type="button" className="sh-undo-btn" onClick={undoDelete} title="撤销（Ctrl+Z）">撤销</button>
          <button
            type="button"
            className="sh-undo-x"
            aria-label="关闭提示，立即删除"
            title="关闭（立即删除）"
            onClick={() => void commitDelete(undoDel.id)}
          >
            ×
          </button>
          <i className="sh-undo-timer" style={{ animationDuration: `${UNDO_MS}ms` }} aria-hidden="true" />
        </div>
      ) : null}
    </>
  )
}

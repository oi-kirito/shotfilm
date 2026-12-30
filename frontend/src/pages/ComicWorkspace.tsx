import {
  Fragment as ReactFragment,
  Suspense,
  lazy,
  startTransition,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type WheelEvent as ReactWheelEvent,
} from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { ChevronDown, ChevronLeft, ChevronRight, Maximize2, Minimize2, Search } from 'lucide-react'
import type { FrameChange } from './comic-workspace/ClipFrameSettings'
import { ApiError, api, del, downloadFile, get, patch, post, thumbUrl, videoUrl } from '../lib/api'
import { videoResolution } from '../lib/chenyuT8'
import {
  rememberProjectTitle,
  rememberProjectView,
} from '../lib/projectView'
import { isTerminal } from '../lib/format'
import { useAsk, useAuth, useToast, type AskOpts } from '../lib/store'
import { useDesktopClose } from '../lib/useDesktopClose'
import PromptDraftReview, { readPromptDraft, storePromptDraft } from './comic-workspace/PromptDraftReview'
import PromptRetryDialog, { isPromptRetry } from './comic-workspace/PromptRetryDialog'
import PromptAdjustDialog, { readAdjustment, storeAdjustment } from './comic-workspace/PromptAdjustDialog'
import { ADJUSTMENT_LIMIT, type Adjustment } from './comic-workspace/reviewAdjustment'
import { friendlyError, taskFriendlyError, type FriendlyError } from '../lib/friendlyError'
import { nextStepLine } from '../lib/taskFailure'
import { useClipFailureHints } from './comic-workspace/useClipFailureHints'
import { h3SpeechWarnings } from './comic-workspace/h3SpeechWarnings'
import { etaText, foldChildTasks, liveLeafTask, rootsTouchingFragments, videoProgressOf } from '../lib/taskFamily'
import { friendlyComfyStage } from '../lib/generationStream'
import { SCRIPT_ACCEPT, SCRIPT_CHAR_LIMIT, countChars, readScriptFile as parseScriptFile } from './comic-home/scriptFile'
import { openSettings } from '../lib/settingsEvents'
import { projectRatio, storyIdeaError, styleByKey } from '../lib/comic'
import { useProjectTypes } from '../lib/useProjectTypes'
import { clipOutputReady } from '../lib/comicQuality'
import { videoGenerationState } from '../lib/videoGenerationState'
import { assetRunningLabel, clipPromptItemPercent, clipPromptLabel, progressBarStyle } from '../lib/taskProgress'
import { assetImageStale } from '../lib/assetStale'
import { checkClip, pictureWarnings, timingWarnings } from './comic-workspace/episodeChecks'
import { finderRow } from './comic-workspace/clipFinder'
import { selectionImpact, takesPreviousTail } from './comic-workspace/selectionImpact'
import ClipFinderDialog from './comic-workspace/ClipFinderDialog'
import EpisodeChecksDialog from './comic-workspace/EpisodeChecksDialog'
import { exportWithReview } from '../lib/episodeExport'
import JianyingExportDialog from './comic-workspace/JianyingExportDialog'
import QaFeedbackDialog from './comic-workspace/QaFeedbackDialog'
import { ffmpegBlockReason, useCapabilities } from '../lib/capabilities'
import { useTaskFeed } from '../lib/useTasks'
import type {
  Clip,
  ClipRenderVersion,
  Episode,
  Fragment,
  ListOut,
  Project,
  ProjectAsset,
  ScriptOut,
  Task,
  Voice,
  VoicesOut,
} from '../lib/types'
import ModelPicker from '../components/ModelPicker'
import Modal from '../components/Modal'
import type { EpisodeGenerationTarget, EpisodeGenerationOptions } from '../components/EpisodeGenerationDialog'
import { revisedEpisodeClips } from '../lib/episodeRevision'
import { episodeTaskLocks } from '../lib/episodeTaskLocks'
import { clipRenderRequest } from '../lib/clipRenderRequest'
import ChipSelect from '../components/ChipSelect'
/* q1125h：AI 助手面板按需加载（第一次点顶栏「AI 助手」才下载），见 comic-workspace/LazyWorkspaceAssistant */
import LazyWorkspaceAssistant from './comic-workspace/LazyWorkspaceAssistant'
import type { AssistantAction } from '../components/WorkspaceAssistant'
import StoryboardRestartToggle from './comic-workspace/StoryboardRestartToggle'
import GenerationProgress from '../components/GenerationProgress'
import {
  IdeateLive,
  discardStoryPartial,
  emptyIdeateSnapshot,
  ideateErrorToast,
  ideateStory,
  storyPartialOf,
  storyPartialStage,
  type IdeateOutcome,
  type IdeateSnapshot,
  type StoryPartial,
} from './comic-workspace/ideateStream'
import TaskGenProgress from './comic-workspace/TaskGenProgress'
import { useTabTitleNotice } from './comic-workspace/useTabTitleNotice'
import ComicSettingsModal from '../components/ComicSettingsModal'
import type { SoundEffect } from '../components/SoundPickerModal'
import FragmentPlayer, { type ClipGroup } from '../components/FragmentPlayer'
import AutoTextarea from '../components/AutoTextarea'
import AssetText from '../components/AssetText'
import AssetSidePanel, { SHEET_MODEL } from '../components/AssetSidePanel'
import VoicePlayButton from '../components/VoicePlayButton'
import ClipVoiceReview from './comic-workspace/ClipVoiceReview'
import { localCheck, markKey, subtitleSpans } from './comic-workspace/clipMarks'
import { assetVoiceSource } from '../lib/voicePlayer'
import ClipVersionHover, { useClipVersionHover } from '../components/ClipVersionHover'
import ImportedStorySetting from '../components/ImportedStorySetting'
import ClipShotsView, { hasShotView, type ShotEditField } from '../components/ClipShotsView'
import type { ShotReplay } from '../lib/shotReplay'
import H3ReadyBadge from '../components/H3ReadyBadge'
import AssetPeek from '../components/AssetPeek'
import '../components/clip-card.css'
import '../styles/detail-workspace.css'
import ClipJunction from '../components/ClipJunction'
import { useClipJunctions } from '../components/useClipJunctions'
import { recheckClipCharacters, useClipCharacterChecks } from '../components/useClipCharacterChecks'
import ClipPromptEditor, {
  refsToNames,
  refsToVisibleText,
} from '../components/ClipPromptEditor'
import Empty, { Loading } from '../components/Empty'
import {
  IconDownload,
  IconEdit,
  IconFilm,
  IconGear,
  IconCheck,
  IconPlus,
  IconPlay,
  IconSpark,
  IconTrash,
  IconUpload,
  IconWand,
  IconChevron,
} from '../components/Icons'
import '../styles/q-workspace.css'
import ClipTimelineCard, { type ClipCardFeedbackKind } from './comic-workspace/ClipTimelineCard'
import ClipLookPicker from './comic-workspace/ClipLookPicker'
import ClipReferenceBox from './comic-workspace/ClipReferenceBox'
import ClipReferencePicker, { referenceLimit } from './comic-workspace/ClipReferencePicker'
import { clipLookOf } from '../lib/clipLooks'
import { clipMentionIds, unlinkClipAsset } from '../lib/clipMentions'
import { useEventCallback } from './comic-workspace/useEventCallback'
import AssetCardFrame from './comic-workspace/AssetCardFrame'
import AudioLibrary from '../components/AudioLibrary'
import BufferedAutoTextarea from './comic-workspace/BufferedAutoTextarea'

/* 不常用的弹窗按需加载：首屏不下载它们的代码，第一次打开时才加载 */
const EpisodeGenerationDialog = lazy(() => import('../components/EpisodeGenerationDialog'))
const EpisodeContinuationModal = lazy(() => import('../components/EpisodeContinuationModal'))
const SoundPickerModal = lazy(() => import('../components/SoundPickerModal'))
const FragmentVersionsModal = lazy(() => import('../components/FragmentVersionsModal'))
const EpisodeReelModal = lazy(() => import('../components/EpisodeReelModal'))
const ClipVersionsModal = lazy(() => import('../components/ClipVersionsModal'))
const ClipCompareDialog = lazy(() => import('./comic-workspace/ClipCompareDialog'))
const ClipCutDialog = lazy(() => import('./comic-workspace/ClipCutDialog'))
const ClipMarkersDialog = lazy(() => import('./comic-workspace/ClipMarkersDialog'))
const ClipPictureReview = lazy(() => import('./comic-workspace/ClipPictureReview'))
const ClipFrameSettings = lazy(() => import('./comic-workspace/ClipFrameSettings'))

/** 弹窗第一次打开时才挂载（之后一直挂着，保留关闭动画和内部状态） */
function MountWhenOpened({ open, children }: { open: boolean; children: ReactNode }) {
  const [seen, setSeen] = useState(open)
  if (open && !seen) setSeen(true)
  return seen || open ? <Suspense fallback={null}>{children}</Suspense> : null
}

/** 提示词编辑框：打字先存在自己这里，停顿 180ms（或失焦）再交给工作台。
    以前每敲一个字整个工作台（时间轴、预览、所有片段卡）都要重绘一遍，长片段列表时打字发涩。
    失焦时先交出缓冲内容，再保存当前片段。 */
function BufferedPromptEditor({ value, onBuffer, onChange, assets, onBlur }: {
  value: string
  onBuffer: (value: string) => void
  onChange: (value: string) => void
  assets: ProjectAsset[]
  onBlur?: () => void
}) {
  const [local, setLocal] = useState(value)
  const pushedRef = useRef(value)
  const pendingRef = useRef<string | null>(null)
  const timerRef = useRef<number | null>(null)
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const onBlurRef = useRef(onBlur)
  onBlurRef.current = onBlur
  const flush = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
    const next = pendingRef.current
    if (next === null) return
    pendingRef.current = null
    pushedRef.current = next
    onChangeRef.current(next)
  }, [])
  /* 外部换了内容（切片段、AI 改写、插音效）：丢掉还没交上去的输入，以外部为准 */
  useLayoutEffect(() => {
    if (value === pushedRef.current) return
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
    pendingRef.current = null
    pushedRef.current = value
    setLocal(value)
  }, [value])
  useEffect(() => () => flush(), [flush])
  const change = useCallback((next: string) => {
    onBuffer(next)
    setLocal(next)
    pendingRef.current = next
    if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(flush, 180)
  }, [flush, onBuffer])
  const blur = useCallback(() => {
    flush()
    onBlurRef.current?.()
  }, [flush])
  return <ClipPromptEditor value={local} onChange={change} assets={assets} onBlur={blur} />
}

/* 「帮我写故事」（20–60 秒）：优先走流式接口，边写边显示、点停止后端也真的停（见 comic-workspace/ideateStream.ts）；
   后端没重启时退回同步接口。切到画布 / 首页再回来时组件会重建，所以这次写作记在模块级：
   回来后重新订阅 live，接着显示已写出的正文和停止按钮，写完照样填进原文框。 */
const ideateInflight = new Map<string, { idea: string; startedAt: number; ctrl: AbortController; promise: Promise<IdeateOutcome>; live: IdeateLive }>()

/* 同一项目的生成稿和手改稿按顺序落库。离开工作台后仍在保存的稿子，回来时继续等这一笔。 */
type DraftWrite = { text: string; finishIdea: boolean; saved: Promise<boolean> }
const draftWrites = new Map<string, DraftWrite>()
function writeDraft(projectId: string, text: string, finishIdea = false): DraftWrite {
  const previous = draftWrites.get(projectId)
  const config = finishIdea
    ? { story_draft: text, seed_ideated: true, story_draft_partial: null }
    : { story_draft: text }
  const saved = Promise.resolve(previous?.saved)
    .then(() => patch(`/projects/${projectId}`, { config }))
    .then(() => true, () => false)
  const write = { text, finishIdea, saved }
  draftWrites.set(projectId, write)
  void saved.then(ok => {
    // 离开工作台后才失败的稿件留在本页内存，直到原项目重新接手。
    if (ok && draftWrites.get(projectId) === write) draftWrites.delete(projectId)
  })
  return write
}

/* 人物「定位」的候选：可下拉选，也能直接敲别的（datalist 两者都支持） */
/* 已用时间改由 GenerationProgress 自己每秒走（原 ElapsedSince 已并进去） */

/** 当前英文稿的对白时长估算与出片任务的提醒。 */
export function OfficialPromptNote({ warnings, prompt, duration, shots }: {
  warnings?: string[]; prompt: string; duration: number; shots: Clip['shots']
}) {
  const timing = useMemo(() => h3SpeechWarnings(prompt, duration, shots), [prompt, duration, shots])
  if (!warnings && !timing.length) return null
  /* p12：后端提醒原文带内部说法（第 N 条、Static Shot、Closed Cast Lock…），给用户看大白话；去重 */
  const items = [...new Set([...timing, ...(warnings || []).map(plainOfficialWarning).filter(Boolean)])]
  const n = items.length
  return (
    <details className="sf-official-note">
      <summary title="查看英文稿提醒">英文稿{n ? ` · ${n} 条提醒` : ''}{timing.length ? ' · 对白时间偏紧' : ''}</summary>
      {n ? (
        <>
          <ul>{items.map((w, i) => <li key={i}>{w}</li>)}</ul>
          <p className="sf-official-note-tip">{timing.length
            ? '按每秒 4.5 字、另留 0.8 秒估算。对白太密可能说不完或口型错位，建议把长对白拆成多个片段。仍可直接出片。'
            : '只是提醒，不影响出片。想改可以点「重新生成提示词」（会再用一次文本模型）。'}</p>
        </>
      ) : null}
    </details>
  )
}

/* 打磨15：轻语式分镜剧本（【…约x秒：…】镜头、【配音指令：…】、组头、@ 分组）。阅读模式按行上色，别糊成一坨；
   这里只有纯函数组件，没有 hook（ComicWorkspace 里新 hook 必须放在第一个提前 return 之前） */
const SHOT_MARK_RE = /【[^】\n]*?约\s*\d+(?:\.\d+)?\s*秒\s*[：:]/
function hasShotMarks(text?: string | null): boolean {
  return SHOT_MARK_RE.test(text || '')
}
function markLineClass(line: string): string {
  const t = line.trim()
  if (/^[@＠]+$/.test(t)) return 'sf-mark-break'
  if (/^【配音指令[：:]/.test(t)) return 'sf-mark-voice'
  if (t.startsWith('【') && SHOT_MARK_RE.test(t)) return 'sf-mark-shot'
  if (/^【[^】]*[｜|]\s*\d+(?:\.\d+)?\s*秒】$/.test(t)) return 'sf-mark-title'
  if (/^(场景|人物|物品|站位|风格|情绪|音效)\s*[：:]/.test(t) || /^[（(]?\s*no\s*srt/i.test(t)) return 'sf-mark-head'
  return ''
}
function MarkedScriptText({ text, assets }: { text: string; assets?: ProjectAsset[] }) {
  return (
    <div className="sf-script sf-script-marked">
      {text.split('\n').map((line, i) => {
        const cls = markLineClass(line)
        if (cls === 'sf-mark-break') {
          return <div key={i} className="sf-mark-break" title="@：上下是两个 15 秒片段">@ 下一组</div>
        }
        return <AssetText key={i} className={cls ? `sf-mark-line ${cls}` : 'sf-mark-line'} text={line || ' '} assets={assets} />
      })}
    </div>
  )
}
/* 后端 comic._save_script_warnings 记的「对照小说原文」提醒；剧本改过（字数变了）就不再显示旧提醒 */
function scriptWarningsOf(cfg: Record<string, unknown>, ep: { id: string; script_text?: string | null }): string[] {
  const all = cfg.script_warnings as Record<string, { chars?: number; issues?: unknown }> | undefined
  const w = all && typeof all === 'object' ? all[ep.id] : undefined
  if (!w || !Array.isArray(w.issues)) return []
  if (typeof w.chars === 'number' && w.chars !== (ep.script_text || '').length) return []
  return w.issues.filter((x): x is string => typeof x === 'string' && !!x)
}
const SCRIPT_MARK_TIP = '【】和 @ 是分镜标记：改秒数 / 镜头直接改这里，删掉标记会改回由 AI 拆分镜（会调用文本模型）。'
function ScriptMarkNote({ marked, warnings }: { marked: boolean; warnings: string[] }) {
  if (!marked && !warnings.length) return null
  return (
    <div className="sf-mark-note">
      {marked ? <div>{SCRIPT_MARK_TIP}</div> : null}
      {warnings.length ? (
        <details className="sf-mark-warn">
          <summary>对照小说原文有 {warnings.length} 条提醒（只是提醒，没有自动改）</summary>
          <ul>{warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>
        </details>
      ) : null}
    </div>
  )
}

/* 和后端 comic._plain_official_hint 同一套说法（这里翻老任务里存的原文） */
const OFFICIAL_HINT_RULES: Array<[RegExp, string]> = [
  [/^Static Shot 占 (\d+)\/(\d+)/, '$1/$2 个镜头是固定机位，画面会偏呆'],
  [/^有运镜的镜头只有 (\d+)\/(\d+)/, '只有 $1/$2 个镜头有运镜'],
  [/没写看得见的表情[^：]*：([^（]+)/, '$1 没写人物的表情反应，情绪可能出不来'],
  [/没写 Emotional arc/, '没写整段的情绪走向'],
  [/^用了抽象情绪词：([^（]+)/, '用了空泛的情绪词（$1），视频模型演不出来'],
  [/^@?(\S+) 在 ([^没]+) 没写数量/, '「$1」在 $2 没写数量，可能多出或少一个'],
  [/^画外人物写得太长/, '画外人物写得太长，占篇幅'],
  [/^服装锁写了 (\d+) 次/, '服装说明重复写了 $1 次，占篇幅'],
  [/^英文稿 (\d+) 字符/, '英文稿偏长（$1 字），视频模型可能顾不过来'],
  [/^原文台词没有逐字出现/, '有原文台词没写进英文稿'],
  [/Closed Cast Lock/, '少了「锁定出场人物」那一句，可能多出人'],
  [/缺少 \[Shot N\]/, '英文稿没按镜头分段'],
  [/<Picture N>|Picture 编号/, '英文稿里图片编号写得不对，出片时可能对不上参考图'],
  [/^缺少 \S+ 段/, '英文稿格式不完整'],
]
function plainOfficialWarning(text: string): string {
  /* 出片时提醒里的 @名称 已换成 <Picture N>：说成「参考图N」 */
  const value = String(text || '').trim().replace(/<Picture (\d+)>/g, '参考图$1')
  for (const [pattern, template] of OFFICIAL_HINT_RULES) {
    const m = pattern.exec(value)
    if (m) {
      const out = template.replace(/\$(\d)/g, (_all, n: string) => String(m[Number(n)] || '').trim().replace(/^@/, ''))
      return out.replace(/\bShot (\d+)\b/g, '镜头$1')
    }
  }
  return value.replace(/（第 ?\d+ ?条[^）]*）/g, '').replace(/\bShot (\d+)\b/g, '镜头$1').trim()
}

const ROLE_OPTIONS = ['主角', '配角', '重要配角', '次要角色', '反派', '群像', '龙套', '旁白']

const STEPS = [
  { key: 'script', n: 1, label: '故事设定' },
  { key: 'assets', n: 2, label: '素材设定' },
  { key: 'video', n: 3, label: '分镜脚本' },
] as const

const KINDS = [
  { key: 'character', label: '角色', ph: '☺' },
  { key: 'scene', label: '场景', ph: '⛰' },
  { key: 'prop', label: '道具', ph: '◆' },
] as const

/** kind → 中文名。别在各处再写一份字符串映射，改这里就够了。 */
const KIND_LABELS: Record<string, string> = Object.fromEntries(
  KINDS.map((k) => [k.key, k.label]),
)

/** 秒 → 分秒 */
function secClock(sec: number) {
  const s = Math.max(0, Math.round(Number(sec) || 0))
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
}

/** 片段总时长（秒 → 分秒） */
function totalClock(items: Fragment[]) {
  return secClock(items.reduce((acc, f) => acc + (Number(f.duration_sec) || 0), 0))
}

function firstFrameModeOf(items: Fragment[]): Fragment['first_frame_origin'] {
  if (items.some((f) => f.first_frame_origin === 'manual')) return 'manual'
  if (items.some((f) => f.first_frame_origin === 'none')) return 'none'
  if (items.some((f) => f.first_frame_origin === 'first_last')) return 'first_last'
  return 'auto'
}

function inheritsPreviousFrame(items: Fragment[], previousItems?: Fragment[]) {
  const currentKey = (items[0]?.continuity_key || '').trim()
  const previousKey =
    previousItems?.[previousItems.length - 1]?.continuity_key?.trim() || ''
  return (
    ['auto', 'first_last'].includes(firstFrameModeOf(items)) &&
    !!currentKey &&
    currentKey === previousKey
  )
}

/* 11-24：素材属于哪几集。episode_indexes 有值就照它（项目包导入会写）。空的以前一律算「每一集都有」，
   于是「继续导入下一部分」新建的素材（第二章的异兽、石兵卫…）也出现在第 1 集的本集素材里（用户：这不是本集的吧）。
   续导入时会在 config.import_parts 记下时间和集号范围，素材是同一时刻建的：按创建时间认回那几集。
   其余空的（首次分析建的）仍算每一集都有。 */
type ImportPartRange = { at?: string; from?: number; to?: number }
function toTime(value: unknown): number {
  const text = String(value || '').trim()
  if (!text) return NaN
  return Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(text) ? text : `${text}Z`)
}
function importedEpisodeRange(asset: ProjectAsset, parts: ImportPartRange[]): [number, number] | null {
  const created = toTime((asset as { created_at?: string }).created_at)
  if (!Number.isFinite(created)) return null
  for (const part of parts) {
    const at = toTime(part.at)
    if (!Number.isFinite(at) || typeof part.from !== 'number' || typeof part.to !== 'number') continue
    if (created <= at + 5000 && created >= at - 180000) return [part.from, part.to]
  }
  return null
}
function assetInEpisode(
  asset: ProjectAsset,
  episode: { index: number } | null | undefined,
  parts: ImportPartRange[],
): boolean {
  const explicit = asset.episode_indexes || []
  if (explicit.length) return !!episode && explicit.includes(episode.index)
  const range = importedEpisodeRange(asset, parts)
  if (range) return !!episode && episode.index >= range[0] && episode.index <= range[1]
  return true
}

function normalizeStoryboardPrompt(text: string): string {
  return text
    .replace(/^# 片段描述$/gm, '# 分镜描述')
    .replace(/^## 片段(\d+)/gm, '## 分镜$1')
    .replace(/^### 【片段时间轴】$/gm, '### 【分镜时间轴】')
    .replace(/｜本片段：/g, '｜当前分镜：')
    .replace(/本片段/g, '当前分镜')
}

type LoadAllData = {
  project: Project
  script: ScriptOut
  assets: ProjectAsset[]
}

type LoadFragmentsData = {
  episode: Episode
  items: Fragment[]
  clips: Clip[]
}

function sameAssetSnapshot(previous: ProjectAsset[], next: ProjectAsset[]) {
  if (previous.length !== next.length) return false
  return previous.every((asset, index) => {
    const other = next[index]
    return (
      asset.id === other.id &&
      asset.status === other.status &&
      asset.image_url === other.image_url &&
      asset.audio_status === other.audio_status &&
      asset.audio_url === other.audio_url &&
      !!asset.style_stale === !!other.style_stale
    )
  })
}

type EpisodeStat = {
  total: number
  ready: number
  ok: boolean
  pct: number
  thumb: string | null
  /** 当前 H3 模型与本集已有分镜不匹配，出片前要重拆。旧后端没有这个字段 */
  split_mismatch?: boolean
}

type EpisodeStatsData = {
  items: Array<EpisodeStat & { episode_id: string }>
}


/* 视频模型单次生成的时长上限（秒）。一个片段合并超过它就不能一次出片（后端也拦），
   与 backend/app/api/projects.py 的 CLIP_MAX_SECONDS 对齐。 */
/* 批量优化一次最多几镜（与后端 projects.py 的 BATCH_OPTIMIZE_MAX 对齐） */
const BATCH_OPTIMIZE_MAX = 12

/** 这些任务跑完不会改项目的音色列表：结束后的刷新不用重拉 /voices（配音、素材、剧本分析等其余任务照旧重拉） */
const VOICE_FREE_TASKS = new Set([
  'render_fragment',
  'render_episode',
  'generate_clip_prompt',
  'generate_storyboard',
  'junction_verify',
  'character_check',
  'export_episode',
])

/**
 * 分镜条上一块的生成状态。
 *
 * 一块可能由多个分镜合并而来（`.sf-clip-badge` 会标「N 镜」），所以按整体汇总：
 * 全出片 → 已出片；只出了一部分 → 「2/3 已出片」。以前只靠缩略图有无 + `.ready`
 * 描边暗示，看不出到底哪些生成过 —— 用户要求「要明确哪些已经生成过了」。
 */

function taskControlSignature(tasks: Task[]) {
  return tasks
    .map((task) => {
      const payload = (task.payload || {}) as Record<string, unknown>
      return JSON.stringify([
        task.id,
        task.status,
        task.task_type,
        (task.result as Record<string, unknown> | null)?.phase,
        (task.result as Record<string, unknown> | null)?.clip_id,
        (task.result as Record<string, unknown> | null)?.comfy_child_task_id,
        task.task_type === 'generate_clip_prompt' ? task.result?.done_ids : null,
        task.result?.render_scope_ids,
        task.result?.prompt_active_id,
        task.result?.prompt_target_ids,
        task.result?.prompt_done_ids,
        task.result?.blocked_clip_ids,
        task.result?.video_failures,
        task.result?.render_children,
        task.result?.ready,
        task.task_type === 'extract_assets' ? task.result?.item_progress : null,
        task.stage?.startsWith('远程 ComfyUI') ? task.stage : null,
        payload.episode_id,
        payload.fragment_id,
        payload.asset_ids,
        payload.clip_ids,
        payload.fragment_ids,
      ])
    })
    .join('|')
}

/** 集名展示：标题为空或本身就是「第N集」时只显示「第 N 集」，避免「第 1 集 · 第1集」 */
function episodeDisplayName(index: number | string, title?: string | null): string {
  const name = (title || '').trim()
  const head = `第 ${index} 集`
  if (!name || /^第\s*[0-9一二三四五六七八九十百千零〇两]+\s*[集话]$/.test(name)) return head
  return `${head} · ${name}`
}

/** 与后端 _reusable_clip_prompt 一致，自动续拍不能沿用调整分镜前的旧稿。 */
function reusablePrompt(clip?: Clip | null): boolean {
  return !!clip?.prompt?.trim() && !clip.prompt_stale
}

/* 报错条里的英文字段名（提示词校验报错常带 start_state.props 这类）→ 中文说法 */
const ISSUE_FIELD_LABELS: Record<string, string> = {
  start_state: '开场状态', end_state: '结束状态', props: '道具', position: '站位', posture: '姿态',
  left_hand: '左手', right_hand: '右手', costume: '服装', injury: '伤势', expression: '表情',
  camera_movement: '运镜', camera_side: '机位朝向', scene_axis: '轴线', direction: '调度', camera: '机位',
  shots: '镜头', action: '动作', dialogue: '台词', duration: '时长', duration_sec: '时长', characters: '人物',
  scene: '场景', composition: '构图', shot_size: '景别', lighting: '光线', emotion: '情绪',
  frame_prompt: '首帧提示词', video_prompt: '视频提示词', prompt: '提示词', continuity_key: '连续机位',
}
function humanizeIssueFields(text: string): string {
  const label = (seg: string) => ISSUE_FIELD_LABELS[seg.replace(/\[\d+\]$/, '')]
  return text
    .replace(/\b[a-z][a-z0-9_]*(?:\[\d+\])?(?:\.[a-z][a-z0-9_]*(?:\[\d+\])?)+\b/g, (m) => {
      const segs = m.split('.')
      return segs.every((seg) => label(seg)) ? `「${segs.map((seg) => label(seg)).join('·')}」` : m
    })
    .replace(/\b[a-z]+(?:_[a-z0-9]+)+\b/g, (m) => (ISSUE_FIELD_LABELS[m] ? `「${ISSUE_FIELD_LABELS[m]}」` : m))
}
/** 上游英文原文的中文概括 */
function englishIssueSummary(raw: string): string {
  const s = raw.toLowerCase()
  if (/safety|moderat|policy|sensitive|nsfw|inappropriate|content.?filter|flagged/.test(s)) return '内容没通过模型服务的安全审核，请调整提示词或参考图后重试'
  if (/rate.?limit|too many requests|\b429\b|quota|insufficient|balance/.test(s)) return '模型服务限流或额度不足，请稍后重试，或点右上角「◎ 模型服务」检查渠道'
  if (/\b5\d\d\b|internal server|bad gateway|service unavailable|overloaded/.test(s)) return '模型服务暂时出错，请稍后重试'
  if (/\b400\b|invalid|bad request|unsupported|not supported|parameter|must be|required/.test(s)) return '模型服务拒绝了这次请求（参数不被接受），可以换个模型或调整设置后重试'
  if (/json|parse|decode|schema/.test(s)) return '模型返回的内容格式不对，可以重试一次'
  return '模型服务返回了一条英文报错'
}
/** 报错条展示：字段名转中文；夹着一大段英文原文的，换成一句中文概括，原文折叠起来 */
function issueDisplay(text: string): { text: string; detail?: string } {
  const t = humanizeIssueFields(text)
  // 批量生成可能逐段返回数十条错误。保留汇总，核对弹窗里按片段查看原因。
  const batch = t.match(/^(\d+) 个片段提示词没有生成（其余 (\d+) 个已生成）：/)
  if (batch && Number(batch[1]) > 1) {
    return {
      text: batch[1] + ' 个片段未完成' + (Number(batch[2]) ? '，另有 ' + batch[2] + ' 个已生成' : ''),
      detail: text,
    }
  }
  if (t.length > 120 && /[\u4e00-\u9fff]/.test(t.slice(0, 32))) {
    return { text: Array.from(t).slice(0, 64).join('').trimEnd() + '…', detail: text }
  }
  const m = t.match(/[A-Za-z][A-Za-z0-9'",.:;_\-/()[\]{}=<>!?%#&*+| ]{30,}/)
  if (!m || (m[0].match(/[A-Za-z]{2,}/g) || []).length < 4) return { text: t }
  const lead = t.slice(0, m.index).replace(/[：:，,\s{["'(]+$/, '').trim()
  const summary = englishIssueSummary(m[0])
  return { text: lead && lead !== '操作失败' ? `${lead}：${summary}` : summary, detail: text }
}

function ComicTaskLayer({
  projectId,
  episodes,
  onControl,
  onProgress,
  onFailed,
  reloadRef,
  cancelRef,
}: {
  projectId: string
  episodes: Episode[]
  onControl: (tasks: Task[]) => void
  /** 出片进度通道：出片相关任务（含 ComfyUI 子任务）的进度 / 阶段一变就推一次，片段卡用它，不跟着 onControl 的签名走 */
  onProgress?: (tasks: Task[]) => void
  /** 本项目有任务刚失败：工作台要就地说清原因（预览区任务浮层去掉后，原来失败是完全静默的） */
  onFailed?: (tasks: Task[]) => void
  reloadRef: { current: ((accepted?: Task) => Promise<void>) | null }
  cancelRef: { current: ((taskId: string) => Promise<Task>) | null }
}) {
  const feed = useTaskFeed()
  const episodeLabels = useMemo(
    () =>
      Object.fromEntries(
        episodes.map((episode) => [
          episode.id,
          episodeDisplayName(episode.index, episode.title),
        ]),
      ),
    [episodes],
  )
  const liveTasks = useMemo(
    () =>
      feed.tasks.filter(
        (task) =>
          task.domain === 'comic' &&
          !isTerminal(task.status) &&
          (task.payload as Record<string, unknown> | null)?.project_id ===
            projectId,
      ),
    [feed.tasks, projectId],
  )
  const previousLiveRef = useRef<Task[]>([])
  const onFailedRef = useRef(onFailed)
  onFailedRef.current = onFailed
  const controlSignature = taskControlSignature(liveTasks)
  const latestTasksRef = useRef(liveTasks)
  latestTasksRef.current = liveTasks
  /* 以前这里按任务所在分集拉 /episodes/{id}/clips 只为算镜号标签（taskShots），
     预览区任务浮层去掉后这份标签没人用了，白白多打请求，已删除。 */

  // 其它任务的进度变化不应丢弃尚未返回的失败原因。切换项目时再作废。
  const projectScope = useRef(0)
  useEffect(() => {
    previousLiveRef.current = []
    return () => { projectScope.current += 1 }
  }, [projectId])
  useEffect(() => {
    const activeIds = new Set(liveTasks.map((task) => task.id))
    const missing = previousLiveRef.current.filter((task) => !activeIds.has(task.id))
    previousLiveRef.current = liveTasks
    if (!missing.length) return

    const scope = projectScope.current
    const failed: Task[] = []
    for (const task of missing) {
      if (feed.byId[task.id]?.status === 'canceled') continue
      void get<{ task: Task }>(`/tasks/${task.id}`).then(({ task }) => {
        if (projectScope.current !== scope || task?.status !== 'failed' || task.payload?.project_id !== projectId) return
        failed.push(task)
        onFailedRef.current?.(failed)
      }, () => { /* 任务详情暂时不可用，不影响同批其它任务 */ })
    }
  }, [controlSignature, projectId])

  useEffect(() => {
    reloadRef.current = feed.reload
    return () => {
      if (reloadRef.current === feed.reload) reloadRef.current = null
    }
  }, [feed.reload, reloadRef])

  useEffect(() => {
    cancelRef.current = feed.cancel
    return () => {
      if (cancelRef.current === feed.cancel) cancelRef.current = null
    }
  }, [cancelRef, feed.cancel])

  useEffect(() => {
    onControl(latestTasksRef.current)
  }, [controlSignature, onControl])

  /* 片段卡的进度来源：onControl 只在任务结构变化时推送，进度和阶段文字变了不推，
     片段卡曾一直停在「视频采样 1/4 步」。这里单独推出片相关任务（含 ComfyUI 子任务），只在进度 / 阶段变化时推。 */
  const videoTasks = useMemo(
    () => feed.tasks.filter((task) => !isTerminal(task.status) &&
      (task.domain === 'comfyui' || /render|auto_episode/.test(task.task_type))),
    [feed.tasks],
  )
  const videoSignature = videoTasks
    .map(({ id, status, progress, stage, result }) => JSON.stringify([
      id, status, progress, stage, result?.progress_phase, result?.progress_eta_sec,
      result?.progress_eta_at, result?.progress_slow, result?.comfy_child_task_id,
    ]))
    .join('|')
  const videoTasksRef = useRef(videoTasks)
  videoTasksRef.current = videoTasks
  useEffect(() => {
    onProgress?.(videoTasksRef.current)
  }, [videoSignature, onProgress])

  /* 进度已经显示在底部片段卡和右上角任务中心，预览区不再弹任务浮层。
     这里只保留任务刷新 / 取消 / 联动控制的逻辑。 */
  void episodeLabels
  return null
}

function ComicWorkspace() {
  const { id = '' } = useParams()
  const [searchParams, setSearchParams] = useSearchParams()
  const requestedEpisodeId = searchParams.get('episode') || ''
  const requestedFragmentId = searchParams.get('fragment') || ''
  /* 从画布点分镜序号进来时带的片段 id：定位到它的第一个分段 */
  const requestedClipId = searchParams.get('clip') || ''
  /* 片段编辑页会把 ?episode=&clip= 写回地址栏（刷新后停在同一段）。加载函数只在首次定位时读这几个参数，
     走 ref 读，免得每切一段、地址栏一变就整页重拉。 */
  const requestedEpisodeIdRef = useRef(requestedEpisodeId)
  requestedEpisodeIdRef.current = requestedEpisodeId
  const requestedFragmentIdRef = useRef(requestedFragmentId)
  requestedFragmentIdRef.current = requestedFragmentId
  const requestedClipIdRef = useRef(requestedClipId)
  requestedClipIdRef.current = requestedClipId
  /* 内嵌在画布的「剧本工坊」抽屉里：跳转类操作改成通知画布 */
  const embedded = searchParams.get('embed') === '1' && typeof window !== 'undefined' && window.parent !== window
  const backToCanvas = embedded || searchParams.get('from') === 'canvas'
  const saveAssetBeforeLeave = useRef<(() => Promise<boolean>) | null>(null)
  const [leaving, setLeaving] = useState(false)
  function postToCanvas(type: 'close' | 'import-episode', extra: Record<string, string> = {}) {
    window.parent.postMessage({ source: 'shotfilm-workshop', type, projectId: id, ...extra }, window.location.origin)
  }
  const nav = useNavigate()
  const toast = useToast()
  const { user } = useAuth()
  const ask = useAsk()
  async function openCanvas(u30Draft?: string) {
    if (pendingShotEdit()) return
    if (promptDirty && !(await savePrompt(true))) return
    if (embedded && !u30Draft) {
      postToCanvas('close')
      return
    }
    document
      .querySelectorAll<HTMLMediaElement>('video, audio')
      .forEach((media) => media.pause())
    if (u30Draft) {
      startTransition(() => nav(`/projects/${id}/canvas`, { state: { u30Draft } }))
      return
    }
    const fragment = fragments.find((item) => item.id === fragId)
    const clip = clipsApi.find((item) => fragment && item.source_segment_ids.includes(fragment.id))
    const nodeId = clip?.video_url
      ? `workspace-video:clip:${clip.id}`
      : fragment?.video_url ? `workspace-video:fragment:${fragment.id}` : ''
    startTransition(() => nav(`/projects/${id}/canvas${nodeId ? `?node=${encodeURIComponent(nodeId)}` : ''}`))
  }
  function forwardWorkspaceWheel(event: ReactWheelEvent<HTMLDivElement>) {
    /* 11-26：从 portal 浮层（挂在 body 上）冒泡上来的滚轮不管，免得每个浮层都要自己拦 */
    if (!event.currentTarget.contains(event.target as Node)) return
    const workspace = event.currentTarget.querySelector<HTMLElement>('.sf-comic-video')
    if (!workspace || workspace.contains(event.target as Node)) return
    const scroller =
      workspace.scrollHeight > workspace.clientHeight
        ? workspace
        : [
            '.sf-ep-grid-wrap',
            '.sf-seg-list',
            '.sf-asset-scroll',
            '.sf-manual-body > .sf-col',
          ]
            .map((selector) => workspace.querySelector<HTMLElement>(selector))
            .find((element) => element && element.scrollHeight > element.clientHeight)
    if (!scroller) return
    const delta =
      event.deltaMode === 1
        ? event.deltaY * 16
        : event.deltaMode === 2
          ? event.deltaY * scroller.clientHeight
          : event.deltaY
    const before = scroller.scrollTop
    scroller.scrollTop += delta
    if (scroller.scrollTop !== before) event.preventDefault()
  }
  useEffect(() => {
    if (id) rememberProjectView(id, 'workspace')
  }, [id])
  /* 题材下拉（内置六项 + 后台新增）；「沉淀到题材」弹窗要报出题材中文名 */

  const [project, setProject] = useState<Project | null>(null)
  const [script, setScript] = useState<ScriptOut | null>(null)
  const [assets, setAssets] = useState<ProjectAsset[]>([])
  const [voices, setVoices] = useState<Voice[]>([])
  const [voiceGroups, setVoiceGroups] = useState<string[]>([])
  /* 默认音色只在旧的「编辑角色」弹窗里用过；弹窗去掉后仍随音色列表一起记下，留给新建角色等后续用途 */
  const [, setDefaultVoice] = useState('female_warm')
  const [loading, setLoading] = useState(true)
  /* 11-30：分析完成后给用户看一眼 AI 识别出的题材（见下方「识别题材」提示芯片） */
  const projectTypeOptions = useProjectTypes()

  const [rawText, setRawText] = useState('')
  const scriptChars = useMemo(() => countChars(rawText), [rawText])
  const scriptFileInput = useRef<HTMLInputElement>(null)
  /* 还没有剧本时的入口：null = 只显示两个主按钮；paste = 粘贴 / 上传原文；idea = 一句话让 AI 写 */
  const [entryPick, setEntryPick] = useState<'paste' | 'idea' | null>(null)
  /* 原文框草稿：最后一次成功存进项目的内容，用来判断「有没有未保存的改动」 */
  const draftSavedRef = useRef('')
  const draftWriteRef = useRef<DraftWrite | null>(null)
  const [draftState, setDraftState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle')
  /* 拖拽进原文框：拖拽中高亮，松手就读 */
  const [dragOver, setDragOver] = useState(false)
  /* 一句话想法 → 让模型写故事（结果填进原文框，不落库） */
  const [idea, setIdea] = useState('')
  const ideaError = useMemo(() => storyIdeaError(Array.from(idea.trim()).length), [idea])
  const [ideaBusy, setIdeaBusy] = useState(false)
  const [ideaStartedAt, setIdeaStartedAt] = useState<number | null>(null)
  /* 「帮我写故事」实时正文 / 停止或中断后留下的部分（null = 不显示） */
  const [ideaLive, setIdeaLive] = useState<IdeateSnapshot | null>(null)
  /* 打磨 5：后端存的「上次没写完的故事稿」（config.story_draft_partial）；进度框正显示它时 ideaFromSaved = true */
  const [ideaPartial, setIdeaPartial] = useState<StoryPartial | null>(null)
  const ideaFromSaved = !ideaBusy && !!ideaPartial && !!ideaLive && ideaLive.text === ideaPartial.text
  /* 剧本分析的「目标集数」：留空 = 让模型按剧情量判断（推荐） */
  // 数字框输入未完成（如负号）时 value 也是空串，用 null 和主动留空区分。
  const [episodeCount, setEpisodeCount] = useState<string | null>('')
  const targetEpisodes = episodeCount === '' ? undefined : Number(episodeCount)
  const countError = targetEpisodes !== undefined && (
    !Number.isInteger(targetEpisodes) || targetEpisodes < 1 || targetEpisodes > 200
  ) ? '请填写 1–200 的整数，或留空自动分集' : ''

  const [textModel, setTextModel] = useState('')
  const [imageModel, setImageModel] = useState('')
  const [sheetSize, setSheetSize] = useState('1K')
  const sheetKey = 'shotfilm.characterSheet.' + id
  const [sheetFor, setSheetFor] = useState<string | null>(null)
  const [imageLabel, setImageLabel] = useState({ model: '', name: '' })
  useEffect(() => {
    setSheetSize('1K')
    setSheetFor(window.localStorage.getItem(sheetKey))
  }, [sheetKey])
  // 只有用户在角色栏明确选过才覆盖同一项目模型。旧版 on/off 不能覆盖项目里选定的模型。
  const useSheet = imageModel === SHEET_MODEL || sheetFor === imageModel
  const imageName = (imageLabel.model === imageModel && imageLabel.name) || imageModel || '默认生图模型'
  function clearSheet() {
    setSheetFor(null)
    window.localStorage.removeItem(sheetKey)
  }
  function selectAssetModel(kind: string, model: string) {
    if (kind !== 'character' && model === SHEET_MODEL) {
      toast.push('本地三视图只支持角色')
      return
    }
    if (model === SHEET_MODEL) {
      setSheetFor(imageModel)
      window.localStorage.setItem(sheetKey, imageModel)
      return
    }
    clearSheet()
    setProjectModel('image_model', model)
  }
  /* 分集单独选过的视频模型；未单独选择时直接显示项目模型。 */
  const [videoChoice, setVideoChoice] = useState({ video_model: '', episode_video_models: {} as Record<string, string> })
  const { video_model: videoModel, episode_video_models: episodeVideoModels } = videoChoice
  const videoWrites = useRef({ saved: videoChoice, tail: Promise.resolve() })
  const savingVideoModel = videoChoice !== videoWrites.current.saved

  const [kindTab, setKindTab] = useState<(typeof KINDS)[number]['key']>('character')
  /* 素材设定页（截图版）：右侧详情选中的素材、音频视图、多选模式 */
  const [selAssetId, setSelAssetId] = useState<string | null>(null)
  const [audioView, setAudioView] = useState(false)
  /* 11-27：音频页实际列出来的条数（AudioLibrary 拉到后回报）；还没打开过音频页时按 config 估 */
  const [audioLibCount, setAudioLibCount] = useState<number | null>(null)
  /* 素材卡片按出图状态筛选：全部 / 待生成 / 已生成 */
  const [assetFilter, setAssetFilter] = useState<'all' | 'todo' | 'done' | 'failed' | 'stale'>('all')
  const [checkingEpisode, setCheckingEpisode] = useState<string | null>(null)
  const [finder, setFinder] = useState<{ episode: string; failures?: boolean } | null>(null)
  const [assetQuery, setAssetQuery] = useState('')
  const [assetImport, setAssetImport] = useState<{ done: number; total: number } | null>(null)
  const [assetDropOver, setAssetDropOver] = useState(false)
  const [stoppingAssets, setStoppingAssets] = useState(false)
  /* 正在停止的后台任务（剧本分析 / 拆分镜 / 写提示词）：防连点，停止中按钮先收起 */
  const [stoppingTaskIds, setStoppingTaskIds] = useState<string[]>([])
  const [uploadingAssetId, setUploadingAssetId] = useState<string | null>(null)
  const [assetPickMode, setAssetPickMode] = useState(false)
  const [assetPicked, setAssetPicked] = useState<string[]>([])
  const assetUploadRef = useRef<HTMLInputElement>(null)
  const assetUploadTarget = useRef<ProjectAsset | null>(null)

  const [episodeId, setEpisodeId] = useState<string | null>(null)
  const [fragments, setFragments] = useState<Fragment[]>([])
  const [savingShotIds, setSavingShotIds] = useState<string[]>([])
  const [savingLookIds, setSavingLookIds] = useState<string[]>([])
  /* 片段层（对齐参考站 aimetis）：后端按 clip_index 归好组，还带着这一段的提示词文档。
     分镜条本地也能按 clip_index 分组，但「片段描述」只有后端有 —— 所以这份要留着。 */
  const [clipsApi, setClipsApi] = useState<Clip[]>([])
  /* 视频生成阶段：先看「分集总览」（缩略图 + 完成进度），点进某一集才是分镜 / 片段。
    总览数据（每集完成度 / 代表帧）另拉，不动 detail 那份 fragments / clips。 */
  const [epDetail, setEpDetail] = useState(false)
  const [epStats, setEpStats] = useState<
    Record<string, EpisodeStat>
  >({})
  const [epStatsLoading, setEpStatsLoading] = useState(false)
  /* 分镜脚本列表：多选 + 「进入某集后自动执行」的待办动作 */
  const [sbPickMode, setSbPickMode] = useState(false)
  const [sbPicked, setSbPicked] = useState<string[]>([])
  const [pendingEpAction, setPendingEpAction] = useState<{ ep: string; kind: 'continue' | 'storyboard' } | null>(null)
  /* 分镜编辑页左栏：本集素材 / 片段帧 / 总素材 */
  const [edTab, setEdTab] = useState<'ep' | 'frames' | 'all'>('ep')
  /* 左栏单击素材 = 轻量预览浮层（不弹编辑窗）；记下是哪张卡片和它的位置 */
  const [assetPeek, setAssetPeek] = useState<{ id: string; rect: DOMRect } | null>(null)
  const closeAssetPeek = useCallback(() => setAssetPeek(null), [])
  /* 片段编辑页（截图 6）：参考图选择弹层、视频模型展示名、成片版本数 */
  const [refPickOpen, setRefPickOpen] = useState(false)
  const refPickRef = useRef<HTMLDivElement>(null)
  /* 「AI 调整」就地浮层（对齐 SHUO）：补充要求 + 语言转换 */
  const [aiAdjOpen, setAiAdjOpen] = useState(false)
  const [aiAdjDrafts, setAiAdjDrafts] = useState<Record<string, Adjustment>>({})
  const [aiAdjError, setAiAdjError] = useState('')
  const [aiAdjBusy, setAiAdjBusy] = useState(false)
  const aiAdjBusyRef = useRef(false)
  const aiAdjRef = useRef<HTMLDivElement>(null)
  const [videoModelLabel, setVideoModelLabel] = useState('')
  /* 分镜脚本页「分镜提示词格式」按钮上显示的实际格式（ModelPicker 按当前视频模型回报） */
  const [sbFormat, setSbFormat] = useState('')
  const [sbH3Target, setSbH3Target] = useState<string | null>(null)
  /* 片段编辑区：默认看「分镜描述」（中文、按镜头），原始提示词收进「完整提示词」 */
  const [promptView, setPromptView] = useState<'desc' | 'raw'>('desc')
  const [expandedEditor, setExpandedEditor] = useState(false)
  const editorToggle = useRef<HTMLButtonElement>(null)
  const promptColumn = useRef<HTMLDivElement>(null)
  // 分镜逐项编辑需要手动确认。切换位置、改写或出片前，先让用户处理原处的草稿。
  function pendingShotEdit() {
    const field = promptColumn.current?.querySelector<HTMLTextAreaElement>('textarea[data-shot-pending]')
    if (!field) return false
    toast.warn(field.disabled ? '正在保存分镜，请稍候' : '分镜描述还没保存，请先保存或取消本次修改')
    field.focus({ preventScroll: true })
    field.scrollIntoView({ block: 'nearest' })
    return true
  }
  const [shotReplay, setShotReplay] = useState<ShotReplay | null>(null)
  const replayTrigger = useRef<HTMLButtonElement | null>(null)
  const [voiceReviewOpen, setVoiceReviewOpen] = useState(false)
  const [pictureReviewOpen, setPictureReviewOpen] = useState(false)
  const [frameTarget, setFrameTarget] = useState<string | null>(null)
  const voiceReviewTrigger = useRef<HTMLButtonElement>(null)
  const changeReplay = useCallback((shot: ShotReplay | null, trigger?: HTMLButtonElement) => {
    if (!shot) {
      replayTrigger.current?.focus({ preventScroll: true })
      replayTrigger.current?.scrollIntoView({ block: 'nearest' })
    }
    replayTrigger.current = shot ? trigger ?? null : null
    setShotReplay(shot)
  }, [])
  /* 用版本 ID 记录预览，历史列表刷新后也能定位到原来那一版。null 表示当前成片。 */
  const [renderVersions, setRenderVersions] = useState<ClipRenderVersion[]>([])
  const [pvVersionId, setPvVersionId] = useState<string | null>(null)
  const [compareId, setCompareId] = useState<string | null>(null)
  const [cutNumber, setCutNumber] = useState<number | null>(null)
  const [markedTake, setMarkedTake] = useState<{
    clipId: string; url: string; time: number; label: string; inspect: boolean
  } | null>(null)
  const [pvVerWithPrompt, setPvVerWithPrompt] = useState(false)
  const [pvVerBusy, setPvVerBusy] = useState(false)
  const [pvVerDur, setPvVerDur] = useState(0)
  const [renderVersionsTick, setRenderVersionsTick] = useState(0)
  /* 时间轴片段卡悬停「历史版本」浮层；点了别的片段的某一版：等那段版本列表拉回来再切过去 */
  const verHover = useClipVersionHover()
  const pendingVerRef = useRef<{ clipId: string; versionId: string | null } | null>(null)
  const [renderStep, setRenderStep] = useState<'check' | 'confirm' | 'submit' | null>(null)
  const renderLabel = renderStep === 'check' ? '检查中…' : renderStep === 'confirm' ? '待确认' : renderStep === 'submit' ? '提交中…' : ''
  /* 视频工作台默认收起分镜 / 资产栏，把宽度留给提示词和预览。 */
  const [generationTarget, setGenerationTarget] = useState<EpisodeGenerationTarget | null>(null)
  const [continuationFrom, setContinuationFrom] = useState<Episode | null>(null)
  useEffect(() => setContinuationFrom(null), [id])
  useEffect(() => setGenerationTarget(null), [episodeId])
  const [promptDraft, setPromptDraft] = useState('')
  const [savingPrompt, setSavingPrompt] = useState(false)
  const [promptSaveFailed, setPromptSaveFailed] = useState(false)
  const [promptReview, setPromptReview] = useState<'recovered' | 'conflict' | null>(null)
  const [reviewOpen, setReviewOpen] = useState(false)
  const [promptCopied, setPromptCopied] = useState(false)
  /* 人物小传：展开哪一条来编辑 */
  const [openChar, setOpenChar] = useState<number | null>(null)
  const [cName, setCName] = useState('')
  const [cRole, setCRole] = useState('')
  const [cApp, setCApp] = useState('')
  const [cBusy, setCBusy] = useState(false)
  /* 「定位」的自绘候选列表开合。roleQuery=null 表示「刚点开、还没打字」——这时给全部候选，
     不拿输入框里已有的值当筛选词（否则只会剩当前那一条） */
  const [roleOpen, setRoleOpen] = useState(false)
  const [roleQuery, setRoleQuery] = useState<string | null>(null)
  /* 分集大纲：展开哪一集来编辑，以及它的草稿 */
  const [openEp, setOpenEp] = useState<string | null>(null)
  /* 故事设定页的三个子页：故事设定 / 分集大纲 / 剧本正文 */
  const [scriptTab, setScriptTab] = useState<'story' | 'outline' | 'body'>('body')
  const [modeBusy, setModeBusy] = useState(false)
  /* 分集剧本正文的折叠状态；首次载入默认全部折叠，避免长文淹没摘要和人物。 */
  const [collapsedEps, setCollapsedEps] = useState<Set<string>>(new Set())
  const [epTitle, setEpTitle] = useState('')
  const [epSyn, setEpSyn] = useState('')
  const [epScript, setEpScript] = useState('')
  const [epBusy, setEpBusy] = useState(false)
  /* 故事设定页「编辑中还没保存」：分集（标题/梗概/正文）和人物小传各算一份。
     用来显示「未保存」标记、切走 / 取消 / 关页前提醒。 */
  const editingEpisode = openEp ? script?.episodes.find((e) => e.id === openEp) : undefined
  const epDirty = !!editingEpisode && (
    epTitle !== (editingEpisode.title || '') ||
    epSyn !== (editingEpisode.synopsis || '') ||
    epScript !== (editingEpisode.script_text || '')
  )
  const editingChar = openChar !== null ? script?.characters?.[openChar] : undefined
  const charDirty = !!editingChar && (
    cName !== String(editingChar.name ?? '') ||
    cRole !== String(editingChar.role ?? '') ||
    cApp !== String(editingChar.appearance ?? editingChar.description ?? '')
  )
  const storyEditDirty = epDirty || charDirty
  /** 有没保存的分集 / 人物改动时先问一句；返回 true = 可以继续（用户选了放弃改动） */
  async function confirmDiscardStoryEdits(): Promise<boolean> {
    if (!storyEditDirty) return true
    const ok = await ask.confirm({
      title: '放弃还没保存的修改？',
      body: epDirty
        ? `「${editingEpisode?.title || '这一集'}」的标题、梗概或正文改过但还没点「保存这一集」，继续的话这些改动会丢掉。`
        : '人物小传改过但还没点「保存这一条」，继续的话这些改动会丢掉。',
      okText: '放弃修改',
      cancelText: '继续编辑',
      danger: true,
    })
    if (ok) {
      setOpenEp(null)
      setOpenChar(null)
    }
    return ok
  }
  /* 片段描述的版本历史弹窗 */
  const [clipVerOpen, setClipVerOpen] = useState(false)
  const [fragId, setFragId] = useState<string | null>(null)
  const [playerPlaying, setPlayerPlaying] = useState(false)
  /* 预览区固定放大显示（放大 / 缩小按钮已去掉，见 FragmentPlayer 调用处） */
  const previewExpanded = true
  // 台本草稿。值本身不读（只靠 setDraft 驱动），所以省略第一个解构位。
  const [, setDraft] = useState<Record<string, string>>({})
  /* 正在「自动优化」的片段 id。以前是一个全局布尔：优化某一镜时切到别的镜头，
     那边也显示「优化中…」且按钮被禁用，看起来像「一次只能优化一个镜头」。 */
  const [optimizingIds, setOptimizingIds] = useState<string[]>([])
  /* 「AI 优化这一集」「批量优化镜头」是同步请求（10–60 秒）：记开始时间，显示已用时间，别只写「处理中…」 */
  const [epOptAt, setEpOptAt] = useState<number | null>(null)
  const [batchOptAt, setBatchOptAt] = useState<number | null>(null)

  const [soundOpen, setSoundOpen] = useState(false)
  const [versionsOpen, setVersionsOpen] = useState(false)

  const [settingsOpen, setSettingsOpen] = useState(false)
  /* 11-30：从「识别题材」提示点进设置时，告诉设置弹窗滚到题材那一项 */
  const [settingsFocusField, setSettingsFocusField] = useState<string | null>(null)
  const [addOpen, setAddOpen] = useState(false)
  const [feedback, setFeedback] = useState<{ kind: 'good' | 'issue'; stage: 'clip' | 'shots' } | null>(null)
  const [jianyingOpen, setJianyingOpen] = useState(false)
  useEffect(() => {
    setJianyingOpen(false)
    setFeedback(null)
  }, [id, episodeId])
  const [assetContextMenu, setAssetContextMenu] = useState<{
    asset: ProjectAsset

    x: number
    y: number
  } | null>(null)

  useEffect(() => {
    if (!assetContextMenu) return
    const close = () => setAssetContextMenu(null)
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close()
    }
    window.addEventListener('click', close)
    window.addEventListener('scroll', close, true)
    window.addEventListener('resize', close)
    window.addEventListener('keydown', esc)
    return () => {
      window.removeEventListener('click', close)
      window.removeEventListener('scroll', close, true)
      window.removeEventListener('resize', close)
      window.removeEventListener('keydown', esc)
    }
  }, [assetContextMenu])
  /* 时间轴片段卡右键菜单：删除不再常驻在卡片上（选片段 / 拖时间轴时容易误点） */
  const [clipContextMenu, setClipContextMenu] = useState<{ clipIndex: number; x: number; y: number } | null>(null)
  useEffect(() => {
    if (!clipContextMenu) return
    const close = () => setClipContextMenu(null)
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close()
    }
    window.addEventListener('click', close)
    // 时间轴自动滚动也会触发 scroll；只在用户主动滚动时关闭指针菜单。
    window.addEventListener('wheel', close, { passive: true, capture: true })
    window.addEventListener('touchmove', close, { passive: true, capture: true })
    window.addEventListener('resize', close)
    window.addEventListener('keydown', esc)
    return () => {
      window.removeEventListener('click', close)
      window.removeEventListener('wheel', close, true)
      window.removeEventListener('touchmove', close, true)
      window.removeEventListener('resize', close)
      window.removeEventListener('keydown', esc)
    }
  }, [clipContextMenu])
  /* 选中片段后按 Delete / Backspace 删除（焦点在时间轴上、不在输入框里、没有弹窗时）。
     处理函数每次渲染更新到 ref 里，监听只挂一次。 */
  const clipDeleteKeyRef = useRef<() => boolean>(() => false)
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if ((e.key !== 'Delete' && e.key !== 'Backspace') || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return
      const el = e.target as HTMLElement | null
      if (!el || el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return
      if (!el.closest('.sf-timeline')) return
      if (document.querySelector('[role="dialog"], [aria-modal="true"]')) return
      if (clipDeleteKeyRef.current()) e.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  const [newName, setNewName] = useState('')
  const [newKind, setNewKind] = useState<(typeof KINDS)[number]['key']>('character')
  const [newDesc, setNewDesc] = useState('')

  const [changingFragments, setChangingFragments] = useState(false)
  const changingFragmentsRef = useRef(false)
  const activeEpisodeRef = useRef(episodeId)
  activeEpisodeRef.current = episodeId
  const [pickQ, setPickQ] = useState('')

  /* 批量优化台本：勾选多镜，一次 AI 请求全部改写（搜索框复用 pickQ / pickList） */
  const [batchOpen, setBatchOpen] = useState(false)
  const [batchPicked, setBatchPicked] = useState<string[]>([])

  /* 画面描述的输入框 —— 「@资产」按钮要往光标处插字 */

  const cfg = (project?.config || {}) as Record<string, unknown>
  const importParts = (Array.isArray(cfg.import_parts) ? cfg.import_parts : []) as ImportPartRange[]
  const stage = (cfg.stage as string) || 'script'
  useEffect(() => { setExpandedEditor(false) }, [id, episodeId, stage, epDetail])
  useEffect(() => {
    setAssetPickMode(false)
    setAssetPicked([])
  }, [id, stage, audioView, kindTab, assetFilter, assetQuery])
  const ratio = projectRatio(cfg)
  /* 画幅数值（宽/高）：预览列宽与预览框都按它反推 —— 9:16 → 0.5625，16:9 → 1.778 */
  const aspectNumber = (() => {
    const [w, h] = ratio.split(':').map((x) => Number(x))
    return w > 0 && h > 0 ? w / h : 9 / 16
  })()
  /* 三个模型选择要跟着项目走，否则刷新一次就丢回默认 */
  const modelsSeededFor = useRef<string | null>(null)
  const stageSaveSeq = useRef(0)
  const stageSaveChain = useRef<Promise<void>>(Promise.resolve())
  const confirmedStageRef = useRef('')
  const projectModelSaveChain = useRef<Promise<void>>(Promise.resolve())
  const modelWrites = useRef({ text_model: { saved: '', revision: 0 }, image_model: { saved: '', revision: 0 } })
  /** 项目 config 里的三个模型 → 本地状态。刷新、设置框里改完都要同步。 */
  function syncModels(p: Project | null) {
    if (!p) return
    const c = (p.config || {}) as Record<string, unknown>
    modelWrites.current = {
      text_model: { saved: typeof c.text_model === 'string' ? c.text_model : '', revision: 0 },
      image_model: { saved: typeof c.image_model === 'string' ? c.image_model : '', revision: 0 },
    }
    setTextModel(modelWrites.current.text_model.saved)
    setImageModel(modelWrites.current.image_model.saved)
    const savedEpisodeModels =
      c.episode_video_models &&
      typeof c.episode_video_models === 'object' &&
      !Array.isArray(c.episode_video_models)
        ? c.episode_video_models
        : {}
    const saved = {
      video_model: typeof c.video_model === 'string' ? c.video_model : '',
      episode_video_models: Object.fromEntries(
        Object.entries(savedEpisodeModels).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string',
        ),
      ),
    }
    videoWrites.current = { saved, tail: Promise.resolve() }
    setVideoChoice(saved)
  }

  function setProjectModel(key: 'text_model' | 'image_model', model: string) {
    const entry = modelWrites.current[key]
    const revision = ++entry.revision
    if (key === 'text_model') setTextModel(model)
    else setImageModel(model)
    const config = { [key]: model }
    setProject((prev) =>
      prev ? { ...prev, config: { ...(prev.config || {}), ...config } } : prev,
    )
    projectModelSaveChain.current = projectModelSaveChain.current
      .catch(() => undefined)
      .then(async () => {
        try {
          await patch(`/projects/${id}`, { config })
          entry.saved = model
        } catch (e) {
          // 只回滚最后一次失败的选择，避免旧请求覆盖新选择或另一个项目。
          if (entry !== modelWrites.current[key] || revision !== entry.revision || loadedProjectIdRef.current !== id) return
          const restored = entry.saved
          if (key === 'text_model') setTextModel(restored)
          else setImageModel(restored)
          setProject(prev => prev?.id === id ? { ...prev, config: { ...prev.config, [key]: restored } } : prev)
          toast.err(`模型没保存上，已恢复上次选择。${friendlyError(e).text}`)
        }
      })
  }

  useEffect(() => {
    if (!project || modelsSeededFor.current === project.id) return
    modelsSeededFor.current = project.id
    syncModels(project)
    const count = project.config?.episode_count
    setEpisodeCount(typeof count === 'number' || typeof count === 'string' ? String(count) : '')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project])

  /* ---------------- 数据加载 ---------------- */
  const aliveRef = useRef(true)
  const scriptImportSeq = useRef(0)
  useLayoutEffect(() => () => { scriptImportSeq.current += 1 }, [id])
  const loadedProjectIdRef = useRef<string | null>(null)
  const loadAllSeq = useRef(0)
  const voicesSeq = useRef(0)
  /* 首次加载失败的原因：'' 没失败；'missing' 后端说项目不存在；其他是错误信息 */
  const [loadErr, setLoadErr] = useState('')
  const loadFragmentsSeq = useRef(0)
  const epStatsSeq = useRef(0)
  const loadAllInFlight = useRef<{
    id: string
    light: boolean
    /** 这次请求有没有拉 voices */
    voices: boolean
    seq: number
    promise: Promise<LoadAllData>
  } | null>(null)
  const loadFragmentsInFlight = useRef<{
    key: string
    seq: number
    promise: Promise<LoadFragmentsData>
    savedCast?: Map<string, string[]>
  } | null>(null)
  const epStatsInFlight = useRef<{
    id: string
    seq: number
    promise: Promise<EpisodeStatsData>
  } | null>(null)

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      loadAllSeq.current += 1
      loadFragmentsSeq.current += 1
      epStatsSeq.current += 1
    }
  }, [])

  useEffect(() => {
    loadAllSeq.current += 1
    loadFragmentsSeq.current += 1
    epStatsSeq.current += 1
    loadedProjectIdRef.current = null
    draftWriteRef.current = null
    setDraftState('idle')
    setEntryPick(null)
    setIdeaBusy(false)
    setIdeaStartedAt(null)
    setIdeaLive(null)
    setIdeaPartial(null)
    modelsSeededFor.current = null
    setLoading(true)
    setLoadErr('')
    setProject(null)
    setScript(null)
    setAssets([])
    setAssetQuery('')
    setAssetFilter('all')
    setSelAssetId(null)
    setAudioView(false)
    setVoices([])
    setVoiceGroups([])
    setDefaultVoice('female_warm')
    setRawText('')
    setEpisodeId(null)
    setFragments([])
    setClipsApi([])
    setFragId(null)
    setEpStats({})
    setEpDetail(Boolean(requestedEpisodeId || requestedClipId))
  }, [id])

  const loadAll = useCallback(
    async (quiet = false, light = false, fresh = false, skipVoices = false) => {
      const savingAtStart = draftWrites.get(id)
      /* skipVoices：任务结束后的刷新，只有可能动到音色的任务才重拉 voices（见文件顶部 VOICE_FREE_TASKS） */
      const wantVoices = !light && !skipVoices
      let request = fresh ? null : loadAllInFlight.current
      if (request && request.id !== id) request = null
      if (request && !light && request.light) request = null
      if (request && wantVoices && !request.voices) request = null
      if (!request) {
        const seq = ++loadAllSeq.current
        // 音色用于试听和选音，慢响应或失败不应挡住分镜和视频编辑。
        if (wantVoices) {
          const voiceSeq = ++voicesSeq.current
          void get<VoicesOut>(`/projects/${id}/voices`).then((out) => {
            if (!aliveRef.current || voiceSeq !== voicesSeq.current) return
            setVoices(out.items || [])
            setVoiceGroups(out.groups || [])
            setDefaultVoice(out.default || 'female_warm')
          }, () => {
            if (!quiet && aliveRef.current && voiceSeq === voicesSeq.current) toast.warn('音色列表暂时无法加载，可继续编辑分镜')
          })
        }
        const promise = Promise.all([
          get<{ project: Project }>(
            `/projects/${id}${light ? '?include_card=false' : ''}`,
          ),
          get<ScriptOut>(`/projects/${id}/script${light ? '?include_raw=false' : ''}`),
          get<ListOut<ProjectAsset>>(`/projects/${id}/assets`),
        ]).then(([p, s, a]): LoadAllData => ({
          project: p.project,
          script: s,
          assets: a.items || [],
        }))
        request = { id, light, voices: wantVoices, seq, promise }
        loadAllInFlight.current = request
        const clear = () => {
          if (loadAllInFlight.current === request) loadAllInFlight.current = null
        }
        void promise.then(clear, clear)
      } else if (request.seq !== loadAllSeq.current) {
        request.seq = ++loadAllSeq.current
      }

      const { seq, promise } = request
      try {
        const data = await promise
        if (!aliveRef.current || seq !== loadAllSeq.current) return
        setLoadErr('')
        const sameProject = loadedProjectIdRef.current === data.project.id
        loadedProjectIdRef.current = data.project.id
        rememberProjectTitle(data.project.id, data.project.title)
        setProject((prev) => {
          /* 11-28：这里会整份替换 project（含 config.stage）。如果恰好和 goStageNow 的
             切步骤请求撞车——本地已经切到「分镜脚本」，但这次刷新用的是切步骤请求落库前
             取到的旧数据——就会把页面蹦回「故事设定」。stage 永远是本地交互驱动的，这次
             刷新不需要它来定真相，和 comic_card/raw_text 一样优先保留本地值。 */
          const localStage = sameProject ? (prev?.config as Record<string, unknown> | undefined)?.stage : undefined
          return {
            ...data.project,
            comic_card:
              data.project.comic_card ?? (sameProject ? prev?.comic_card ?? null : null),
            config: localStage !== undefined
              ? { ...(data.project.config || {}), stage: localStage }
              : data.project.config,
          }
        })
        setScript((prev) => ({
          ...data.script,
          raw_text:
            data.script.raw_text ?? (sameProject ? prev?.raw_text ?? null : null),
        }))
        if (!sameProject) {
          setCollapsedEps(new Set())
        }
        setAssets(data.assets)
        /* 首页「开始创作」带过来的想法 / 剧本：只在还没分析过（无原文、无分集）时预填，
           分析之后以后端 raw_text 为准，不会再被首页内容盖掉 */
        const seedCfg = (data.project.config || {}) as Record<string, unknown>
        /* 原文框草稿（story_draft）在分析前自动存进项目：刷新页面、分析失败后都还在 */
        const seed =
          !data.script.raw_text && data.script.episodes.length === 0
            ? typeof seedCfg.story_draft === 'string' ? seedCfg.story_draft :
              (typeof seedCfg.seed_text === 'string' ? seedCfg.seed_text : '')
            : ''
        if (!sameProject) draftSavedRef.current = typeof seedCfg.story_draft === 'string' ? seedCfg.story_draft : seed
        const analyzed = !!data.script.summary && Object.keys(data.script.summary).length > 0
        if (analyzed) draftWrites.delete(id)
        const pending = !sameProject && !analyzed && (draftWrites.get(id) ?? savingAtStart)
        if (pending) {
          autoIdeateRef.current = id
          watchDraft(pending)
          setEntryPick('paste')
        }
        setRawText((prev) =>
          sameProject ? prev || data.script.raw_text || '' : pending ? pending.text : data.script.raw_text || seed,
        )
        /* 打磨 5：上次「帮我写故事」停止 / 中断时后端存下的半截稿。当前没在写时显示在进度框位置，
           带「填进原文框 / 复制 / 丢弃」；正在写（切走再回来）时由下面的「接着等」负责，不动 */
        if (!sameProject && !ideateInflight.has(data.project.id)) {
          const partial = pending ? null : storyPartialOf(seedCfg)
          const originalIdea = seedCfg.seed_kind === 'ai' && typeof seedCfg.seed_text === 'string' ? seedCfg.seed_text : ''
          setIdea(partial?.idea || originalIdea)
          if (partial && !seedCfg.story_draft && !data.script.raw_text) setEntryPick('idea')
          setIdeaPartial(partial)
          setIdeaLive(partial ? { ...emptyIdeateSnapshot(), status: 'stopped', text: partial.text } : null)
        }
        setEpisodeId((cur) =>
          sameProject && cur && data.script.episodes.some((e) => e.id === cur)
            ? cur
            : (data.script.episodes.find((episode) => episode.id === requestedEpisodeIdRef.current)?.id ??
              data.script.episodes[0]?.id ?? null),
        )
        if (!sameProject) {
          setFragments([])
          setClipsApi([])
          setFragId(null)
        }
      } catch (e) {
        if (aliveRef.current && seq === loadAllSeq.current) {
          /* 首次加载失败时记下原因：页面给「重试」，别笼统说「项目不存在」 */
          if (loadedProjectIdRef.current !== id) {
            const status = (e as { status?: number }).status
            setLoadErr(status === 404 ? 'missing' : (e as Error).message || '网络异常')
          }
          if (!quiet) toast.err(friendlyError(e).text)
        }
      } finally {
        if (aliveRef.current && seq === loadAllSeq.current) setLoading(false)
      }
    },
    [id, toast],
  )

  const loadFragments = useCallback(
    async (eid: string, quiet = false, fresh = false, focusFragmentId?: string) => {
      const key = `${id}:${eid}`
      let request = fresh ? null : loadFragmentsInFlight.current
      if (request && request.key !== key) request = null
      if (!request) {
        const seq = ++loadFragmentsSeq.current
        const promise = get<{
          episode: Episode
          items: Fragment[]
          clips?: Clip[]
        }>(`/projects/${id}/episodes/${eid}/fragments`).then(
          (out): LoadFragmentsData => ({
            episode: out.episode,
            items: out.items || [],
            clips: out.clips || [],
          }),
        )
        request = { key, seq, promise }
        loadFragmentsInFlight.current = request
        const clear = () => {
          if (loadFragmentsInFlight.current === request) loadFragmentsInFlight.current = null
        }
        void promise.then(clear, clear)
      } else if (request.seq !== loadFragmentsSeq.current) {
        request.seq = ++loadFragmentsSeq.current
      }

      const { seq, promise } = request
      try {
        const data = await promise
        if (!aliveRef.current || seq !== loadFragmentsSeq.current || activeEpisodeRef.current !== eid) return
        // 整集请求可能比选角保存更早发出，保留期间刚保存的选择。
        const savedCast = request.savedCast
        setFragments(savedCast ? data.items.map(f => savedCast.has(f.id)
          ? { ...f, character_asset_ids: savedCast.get(f.id)! } : f) : data.items)
        // 整集刷新可能早于手改保存发出、晚于它返回，不能把刚保存的片段退回旧稿。
        setClipsApi(previous => {
          const byId = new Map(previous.map(clip => [clip.id, clip]))
          return data.clips.map(clip => {
            const local = byId.get(clip.id)
            return local && local.version > clip.version ? local : clip
          })
        })
        setFragId((cur) =>
          focusFragmentId && data.items.some((f) => f.id === focusFragmentId) ? focusFragmentId :
            data.items.some((f) => f.id === cur) ? cur :
            (data.items.find((fragment) => fragment.id === requestedFragmentIdRef.current)?.id ??
              data.items.find((fragment) => data.clips.some((clip) => clip.id === requestedClipIdRef.current && clip.source_segment_ids.includes(fragment.id)))?.id ??
              data.items[0]?.id ?? null),
        )
      } catch (e) {
        if (aliveRef.current && seq === loadFragmentsSeq.current && !quiet) {
          toast.err(friendlyError(e).text)
        }
      }
    },
    [id, toast],
  )

  useEffect(() => {
    void loadAll()
  }, [loadAll])

  const episodeBelongs = !!episodeId && !!script?.episodes.some(
    (e) => e.id === episodeId && e.project_id === id,
  )
  useEffect(() => {
    if (episodeId && episodeBelongs) void loadFragments(episodeId)
  }, [episodeId, episodeBelongs, loadFragments])

  /* 视频阶段的总览：每集拉一次分镜 / 片段，汇总成完成度 + 代表帧。
     依赖锁在「集 id 列表」上：任务结束后的全量刷新会换一个新的 script 对象，
     直接依赖它会让这里重复重拉一次。 */
  const episodeKey = useMemo(
    () => (script?.episodes || []).map((e) => e.id).join(','),
    [script],
  )
  const loadEpStats = useCallback(async (quiet = false, fresh = false) => {
    let request = fresh ? null : epStatsInFlight.current
    if (request && request.id !== id) request = null
    if (!request) {
      const seq = ++epStatsSeq.current
      const promise = get<EpisodeStatsData>(`/projects/${id}/episode-stats`)
      request = { id, seq, promise }
      epStatsInFlight.current = request
      const clear = () => {
        if (epStatsInFlight.current === request) epStatsInFlight.current = null
      }
      void promise.then(clear, clear)
    } else if (request.seq !== epStatsSeq.current) {
      request.seq = ++epStatsSeq.current
    }

    const { seq, promise } = request
    setEpStatsLoading(true)
    try {
      const out = await promise
      if (!aliveRef.current || seq !== epStatsSeq.current) return
      setEpStats(
        Object.fromEntries(out.items.map(({ episode_id, ...stat }) => [episode_id, stat])),
      )
    } catch (e) {
      if (aliveRef.current && seq === epStatsSeq.current && !quiet) {
        toast.err(friendlyError(e).text)
      }
    } finally {
      if (aliveRef.current && seq === epStatsSeq.current) setEpStatsLoading(false)
    }
  }, [id, toast])

  /* 打磨16：故事 / 素材步骤和分集详情里也拉一次（不弹错）：顶部「N 个片段待出片」和底栏靠它算，
     不拉就只能退回项目卡的镜头数（单位是镜头，还把写好文字的镜头算成已出片），3 段会报成 9 段 */
  useEffect(() => {
    void loadEpStats(stage !== 'video' || epDetail)
  }, [stage, epDetail, episodeKey, loadEpStats])

  /* 整集粗剪预览 / 后台导出 MP4（EpisodeReelModal）。
     顶栏「导出 → 导出整集视频」也打开它：以前那条是同步拼接直接下载，和这里的后台导出
     是两套整集导出（结果也不进素材库），现在只留这一条（可跳过未出片段、进素材库、任务中心可见）。 */
  const [reelOpen, setReelOpen] = useState(false)
  /* 片段多选：勾几段 → 合并成一条 / 逐段各下一个文件 */
  const [pickedClipIds, setPickedClipIds] = useState<string[]>([])
  useEffect(() => setPickedClipIds([]), [episodeId])
  /* q1125c：本机没有 ffmpeg 时「所选几段合并成一条」提前灰掉并写明原因（以 /tasks/_/capabilities 为准；接口没有时照常可点） */
  const ffMergeBlocked = ffmpegBlockReason(useCapabilities(), 'merge')
  /* 11-24：多选时按 Esc 取消选择（输入框里、弹窗打开时不管） */
  useEffect(() => {
    if (!pickedClipIds.length) return
    function onKey(e: KeyboardEvent) {
      if (e.key !== 'Escape') return
      const el = e.target as HTMLElement | null
      if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return
      if (document.querySelector('[role="dialog"], [aria-modal="true"]')) return
      setPickedClipIds([])
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [pickedClipIds.length])
  const [pickingClips, setPickingClips] = useState(false)

  /* 某一段的成片地址：片段级成片优先，没有就退回成员分镜的成片 */
  function clipVideoUrl(clipId: string): string | null {
    const api = clipsApi.find((c) => c.id === clipId)
    if (api?.video_url) return api.video_url
    const local = api ? clips.find((g) => g.index === api.index) : undefined
    return local?.fragments.find((f) => f.video_url)?.video_url ?? null
  }

  /* 多选 → 合并成一条：只把选中的几段按片段号拼起来 */
  async function exportPickedClips() {
    if (!episodeId || pickedClipIds.length === 0) return
    if (ffMergeBlocked) {
      toast.err(`${ffMergeBlocked}；可以改用「下载所选」逐段保存`)
      return
    }
    setPickingClips(true)
    try {
      const out = await exportWithReview(
        `/projects/${id}/episodes/${episodeId}/export`, pickedClipIds, (options) => ask.confirm(options),
      )
      if (!out) return
      const saved = await downloadFile(out.url, `${project?.title || '片段'}_${out.clips}个片段${out.requires_confirmation ? '_预览版' : ''}.mp4`)
      toast.push(
        `${saved ? '已合并保存' : '已合并，已取消保存'} ${out.clips} 段` +
          (out.seconds ? ` · ${Math.round(Number(out.seconds))} 秒` : '') +
          (out.warning ? ` ⚠️ ${out.warning}` : ''),
      )
      setPickedClipIds([])
    } catch (e) {
      toast.err(friendlyError(e).text)
    } finally {
      setPickingClips(false)
    }
  }

  /* 串行保存，取消当前选择时停止后续保存。 */
  async function downloadPickedClips() {
    setPickingClips(true)
    let n = 0
    try {
      const selected = clipsApi.filter((x) => pickedClipIds.includes(x.id) && clipVideoUrl(x.id))
      if (!selected.length) {
        toast.warn('选中的片段还没有成片')
        return
      }
      for (const c of selected) {
        if (!await downloadFile(clipVideoUrl(c.id)!, `${project?.title || '片段'}_片段${String(c.index).padStart(2, '0')}.mp4`)) break
        n += 1
      }
      if (n) toast.ok(`已保存 ${n} 个片段`)
    } catch (error) {
      toast.err(`已保存 ${n} 个片段；${(error as Error).message}`)
    } finally {
      setPickingClips(false)
    }
  }

  const [liveTasks, setLiveTasks] = useState<Task[]>([])
  const taskReloadRef = useRef<((accepted?: Task) => Promise<void>) | null>(null)
  const taskCancelRef = useRef<((taskId: string) => Promise<Task>) | null>(null)
  const syncLiveTasks = useCallback((tasks: Task[]) => {
    setLiveTasks(tasks)
  }, [])
  /* 出片相关任务的最新进度（含 ComfyUI 子任务），片段卡和任务中心取同一条任务的进度 */
  const [videoTasks, setVideoTasks] = useState<Task[]>([])
  /* 进度每次轮询都会变：放进低优先级更新，打字、点击不会被整页重绘卡住 */
  const syncVideoTasks = useCallback((tasks: Task[]) => {
    startTransition(() => setVideoTasks(tasks))
  }, [])
  /* 工作台里的「失败提示条」：任务失败 / 提交被拒时就地说清原因，并给「去设置」「去补齐」入口。
     以前任务失败只在右上角铃铛里能看到，工作台上按钮恢复原样，看着像什么都没发生。 */
  const [wsIssue, setWsIssue] = useState<{
    title: string
    error: FriendlyError
    /* 素材出图失败：涉及的素材，后来都出图成功就自动收起 */
    assetIds?: string[]
    retryPrompt?: Task
  } | null>(null)
  const reportIssue = useCallback((title: string, error: unknown) => {
    setWsIssue({ title, error: friendlyError(error) })
  }, [])
  /* 标签页标题提醒：有任务失败时，页面在后台就把标题换成失败提醒（useTabTitleNotice 在 liveCount 之后才能调用，这里先放个引用） */
  const tabFailedRef = useRef<() => void>(() => undefined)
  const onTasksFailed = useCallback((tasks: Task[]) => {
    if (tasks.length) tabFailedRef.current()
    const labels: Record<string, string> = {
      analyze_script: '剧本分析失败',
      extract_assets: '素材出图失败',
      generate_storyboard: '生成分镜失败',
      generate_clip_prompt: '生成提示词失败',
      render_fragment: '出片失败',
      render_episode: '出片失败',
      auto_episode: '一键成片中断',
      synthesize_voice: '配音失败',
    }
    /* q1125b：有 task.result.failure（后端写好的原因 + 下一步）就优先用它 */
    const rows = tasks.map((task) => ({ task, error: taskFriendlyError(task) }))
    const pick = rows.find((row) => row.error.fix) || rows[0]
    if (!pick) return
    const label = labels[pick.task.task_type] ||
      (/render/.test(pick.task.task_type) ? '出片失败' : /prompt/.test(pick.task.task_type) ? '生成提示词失败' : '任务失败')
    const payloadOf = (task: Task) => (task.payload || {}) as Record<string, unknown>
    const idList = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x) : [])
    const assetIds = pick.task.task_type === 'extract_assets'
      ? [...new Set(tasks.filter((task) => task.task_type === 'extract_assets').flatMap((task) => idList(payloadOf(task).asset_ids)))]
      : []
    const pp = payloadOf(pick.task)
    const retryPrompt = isPromptRetry(pick.task) && typeof pp.episode_id === 'string' && pp.episode_id
      ? pick.task
      : undefined
    setWsIssue({
      title: tasks.length > 1 ? `${label}（共 ${tasks.length} 个任务失败）` : label,
      error: pick.error,
      ...(assetIds.length ? { assetIds } : {}),
      ...(retryPrompt ? { retryPrompt } : {}),
    })
  }, [])
  const toastErr = useCallback((title: string, error: unknown) => {
    const fe = friendlyError(error)
    toast.err(fe.text)
    /* 能指出「去哪儿修」的错误再留一条常驻提示，toast 4 秒就没了 */
    if (fe.fix) setWsIssue({ title, error: fe })
  }, [toast])
  /* 「素材出图失败」提示条：这批素材里看到过失败 / 生成中的，后来都出图成功了，就把提示条清掉 */
  const issueAssetSeen = useRef<{ issue: unknown; bad: Set<string> }>({ issue: null, bad: new Set() })
  useEffect(() => {
    const ids = wsIssue?.assetIds
    if (issueAssetSeen.current.issue !== wsIssue) issueAssetSeen.current = { issue: wsIssue, bad: new Set() }
    if (!ids?.length) return
    const bad = issueAssetSeen.current.bad
    const byId = new Map(assets.map((a) => [a.id, a]))
    const live = ids.filter((aid) => byId.has(aid))
    if (!live.length) {
      if (assets.length) setWsIssue(null)
      return
    }
    let pending = false
    for (const aid of live) {
      const a = byId.get(aid)!
      if (a.status !== 'ready' || !a.image_url) {
        bad.add(aid)
        pending = true
      }
    }
    if (!pending && live.some((aid) => bad.has(aid))) setWsIssue(null)
  }, [wsIssue, assets])
  function fixIssue(fix: NonNullable<FriendlyError['fix']>) {
    if (fix.kind === 'settings') {
      openSettings(fix.section)
      return
    }
    setWsIssue(null)
    void goStage('assets')
  }
  /* 一次出片在任务表里是父任务 + 子任务（+ ComfyUI 任务），按任务中心同一口径折叠，只数用户发起的那一次 */
  const liveCount = foldChildTasks(liveTasks).length
  /* 长任务跑完时浏览器标签页标题提醒（切到别的窗口也看得到） */
  tabFailedRef.current = useTabTitleNotice(project?.title, liveCount)
  /* 哪个动作在跑。按钮只用 liveCount 变灰、文案不动的话，点完「生成本集」
     页面看着跟没反应一样 —— 文案要跟着任务类型变「生成中」。 */
  const liveTypes = useMemo(() => new Set(liveTasks.map((t) => t.task_type)), [liveTasks])

  const episodeLiveTasks = useMemo(
    () =>
      episodeId
        ? liveTasks.filter(
            (t) => (t.payload as Record<string, unknown> | null)?.episode_id === episodeId,
          )
        : [],
    [episodeId, liveTasks],
  )
  const episodeBusy = episodeLiveTasks.length > 0
  /* 11-25 晚：「停止出片」按钮。一次出片在任务表里是父任务 + 每段一条 + ComfyUI 子任务，只取最上层那几条；
     取消父任务后端会连带取消子任务、并给云机发 interrupt（services/tasks/service.cancel_task）。 */
  const episodeRenderRoots = useMemo(
    () => foldChildTasks(episodeLiveTasks.filter((t) => ['render_fragment', 'render_episode', 'auto_episode'].includes(t.task_type))),
    [episodeLiveTasks],
  )
  const promptWaits = useMemo(() => {
    const waits = new Map<number, Task>()
    for (const root of episodeRenderRoots) {
      const index = root.result?.chain_wait_index
      if (typeof index === 'number' && root.payload?.follow_chain === true) waits.set(index, root)
    }
    return waits
  }, [episodeRenderRoots])
  const [stoppingRender, setStoppingRender] = useState(false)
  /* 连续生成按编号逐段出片，失败即停。关掉后只出所选片段。 */
  const [followChain, setFollowChain] = useState<boolean>(() => {
    try { return window.localStorage.getItem('sf.followChain') !== '0' } catch { return true }
  })
  function toggleFollowChain(on: boolean) {
    setFollowChain(on)
    try { window.localStorage.setItem('sf.followChain', on ? '1' : '0') } catch { /* ignore */ }
  }
  async function stopEpisodeRender(onlyClips?: Clip[]) {
    /* p12：时间轴选中栏里原位的「停止出片」只停所选片段所在的那次出片；这一集同时还有别的出片（比如另一台云机在出
       别的段）时不连带停。找不到对应的那次（老任务没记范围）就照旧全停。右边那颗独立按钮不传 onlyClips = 全停。 */
    const related = onlyClips?.length
      ? rootsTouchingFragments(episodeRenderRoots, episodeLiveTasks, onlyClips.flatMap((clip) => clip.source_segment_ids),
        onlyClips.map((clip) => clip.id))
      : []
    const waiting = onlyClips?.length === 1 && promptWaits.get(onlyClips[0].index)
    const roots = waiting ? [waiting] : related.length ? related : episodeRenderRoots
    const others = episodeRenderRoots.length - roots.length
    const cancel = taskCancelRef.current
    if (!roots.length || !cancel || stoppingRender) return
    const yes = await ask.confirm({
      title: waiting ? '停止这次连续生成？' : others > 0 ? '停止这次出片？' : '停止这一集的出片？',
      body: (waiting
        ? '写提示词的任务会继续，已出好的片段会保留。若这批视频刚开始续拍，也会一并停止。'
        : '已出好的片段会保留。正在生成和排队的都会停下，已经用掉的云机时间不退。') +
        (others > 0 ? `这一集另外还有 ${others} 次出片在跑，不受影响。` : ''),
      okText: waiting ? '停止等待' : '停止出片',
      danger: true,
    })
    if (!yes) return
    setStoppingRender(true)
    try {
      const results = await Promise.allSettled(roots.map(task => cancel(task.id)))
      const failed = results.filter(result => result.status === 'rejected' &&
        !(result.reason instanceof ApiError && result.reason.status === 400 && result.reason.message.includes('任务已结束')))
      if (failed.length) {
        toast.err(`有 ${failed.length} 个任务未能确认停止，请在任务中心查看状态`)
      } else {
        toast.push(results.every(result => result.status === 'rejected') ? '出片已经结束了，不用停止'
          : waiting ? '已停止连续生成，提示词仍会正常保存' : '已停止出片，已出完的片段保留')
      }
      if (results.some(result => result.status === 'rejected')) void taskReloadRef.current?.()
      if (episodeId) void loadFragments(episodeId, true, true)
    } finally {
      setStoppingRender(false)
    }
  }
  const taskLocks = useMemo(
    () => episodeTaskLocks(liveTasks, episodeId, clipsApi),
    [liveTasks, episodeId, clipsApi],
  )
  const revisedClips = useMemo(() => revisedEpisodeClips(clipsApi), [clipsApi])
  /* 时间轴每张卡都要按 index 找对应片段：先建好索引，别每张卡都把整集扫一遍 */
  const clipApiByIndex = useMemo(() => {
    const byIndex = new Map<number, Clip>()
    for (const clip of clipsApi) if (!byIndex.has(clip.index)) byIndex.set(clip.index, clip)
    return byIndex
  }, [clipsApi])
  const currentEpisodeAutoLive = episodeLiveTasks.some((t) => t.task_type === 'auto_episode')
  /* 资产分析会改项目共享数据；分镜、提示词、出片都按分集隔离，
     这样第二集生成时仍可操作第一集。 */
  const otherProjectTaskBusy = liveTasks.some(
    (t) => t.task_type === 'analyze_script',
  )
  const availableContinueClips = clipsApi.filter((clip) =>
    !(clip.video_status === 'ready' && clip.video_url) &&
    clip.video_status !== 'rendering' &&
    !taskLocks.prompts.has(clip.id) &&
    !clip.source_segment_ids.some((fragmentId) => taskLocks.reserved.has(fragmentId)),
  )
  const canAutoEpisode = Boolean(episodeId) && !taskLocks.structure && !taskLocks.batch &&
    !otherProjectTaskBusy && (!episodeBusy || (
      availableContinueClips.length > 0 && availableContinueClips.every(reusablePrompt)
    ))
  const episodeVideoModelValue = episodeId ? episodeVideoModels[episodeId] || videoModel : ''
  const [h3ReferenceWorkflow, setH3ReferenceWorkflow] = useState<string | null>(null)
  const resolution = videoResolution(episodeVideoModelValue || h3ReferenceWorkflow || sbH3Target || '', cfg)
  /* 出片前置条件：有没有可用的视频模型（API 渠道里的视频模型，或 ComfyUI 视频工作流）。
     null = 还没查到。新电脑没配任何 Key 时以前点「生成本片段」会提交一个必然失败的任务。 */
  const [videoModelsReady, setVideoModelsReady] = useState<boolean | null>(null)
  const videoCheck = useRef<Promise<boolean | null> | null>(null)
  const checkVideoModels = useCallback(() => {
    if (videoCheck.current) return videoCheck.current
    // 只要一个来源可用就能出片。首屏、窗口聚焦和提交共用正在进行的检查。
    const opts = { timeoutMs: 8000, retries: 0 }
    const sources = [
      api<{ models?: Array<{ model_str?: string; available?: boolean; access?: { allowed?: boolean } | null }> }>('/models/available', { ...opts, query: { scene: 'video_generation' } })
        .then(out => (out.models || []).some(model => model.model_str && model.available !== false && model.access?.allowed !== false)),
      api<{ items?: Array<{ id: string; output_type?: string; enabled?: boolean }> }>('/comfy/workflows', opts)
        .then(out => {
          const active = (out.items || []).filter(w => w.enabled !== false)
          return active.some(w => w.output_type === 'video')
        }),
    ]
    const empty = new Error('没有可用的视频模型')
    const check = Promise.any(sources.map(async source => {
      if (!await source) throw empty
      return true
    })).catch((error: AggregateError) => error.errors.every(reason => reason === empty) ? false : null).then(ready => {
      videoCheck.current = null
      if (aliveRef.current) setVideoModelsReady(ready)
      return ready
    })
    videoCheck.current = check
    return check
  }, [])
  const videoReadyCheckKey = id
  useEffect(() => {
    if (!videoReadyCheckKey) return
    let ready: boolean | null = null
    let lastCheck = Date.now()
    void checkVideoModels().then((value) => { ready = value })
    /* 去设置里配好模型再切回来时重新查一次。已经可用时 1 分钟内不重查（以前每次切窗口都打两个接口） */
    const onFocus = () => {
      if (ready && Date.now() - lastCheck < 60_000) return
      lastCheck = Date.now()
      void checkVideoModels().then((value) => { ready = value })
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [videoReadyCheckKey, checkVideoModels])
  const [englishPreview, setEnglishPreview] = useState<{
    taskId: string; prompt?: string; error?: string; submitted?: boolean
  } | null>(null)
  const englishPreviewTaskId = englishPreview?.taskId
  useEffect(() => {
    if (!englishPreviewTaskId) return
    let canceled = false
    let timer: ReturnType<typeof setTimeout>
    async function check() {
      try {
        const { task } = await get<{ task: Task }>(`/tasks/${englishPreviewTaskId}`)
        if (canceled) return
        if (isTerminal(task.status)) {
          const prompt = task.result?.english_prompt
          setEnglishPreview({
            taskId: englishPreviewTaskId!,
            prompt: typeof prompt === 'string' ? prompt : undefined,
            submitted: task.result?.preview_source === 'submission',
            error: typeof prompt === 'string' ? undefined : task.error || '未生成英文提示词',
          })
          return
        }
        timer = setTimeout(() => void check(), 1500)
      } catch (error) {
        if (!canceled) setEnglishPreview({ taskId: englishPreviewTaskId!, error: (error as Error).message })
      }
    }
    if (englishPreviewTaskId !== 'starting') void check()
    return () => {
      canceled = true
      clearTimeout(timer)
    }
  }, [englishPreviewTaskId])
  /* 上下镜衔接标记：片段稿件 / 成片 / 状态变了就重新比对台账（后端纯代码比对，不调模型） */
  const junctionKey = useMemo(
    () => clipsApi.map((clip) => `${clip.id}:${clip.version}:${clip.video_status}:${clip.video_url || ''}:${clip.last_frame_url || ''}:${clip.shots?.length ?? 0}`).join('|'),
    [clipsApi],
  )
  const clipJunctions = useClipJunctions(id, episodeId, junctionKey)
  /* 人物一致性：成片或角色定妆图变了就重新拉（后端抽帧比服装颜色，不调模型） */
  const charCheckKey = useMemo(
    () => `${junctionKey}#${assets.filter((asset) => asset.kind === 'character').map((asset) => `${asset.id}:${asset.image_url || ''}`).join('|')}`,
    [junctionKey, assets],
  )
  const clipCharChecks = useClipCharacterChecks(id, episodeId, charCheckKey)

  /* 分镜脚本列表点了「继续生成 / 重新生成」：进入那一集，等分镜加载完再执行一次 */
  useEffect(() => {
    if (!pendingEpAction || !epDetail || episodeId !== pendingEpAction.ep) return
    const hasShots = (epStats[pendingEpAction.ep]?.total ?? 0) > 0
    const loaded = fragments.some((f) => f.episode_id === pendingEpAction.ep)
    if (hasShots && !loaded) return
    const kind = pendingEpAction.kind
    setPendingEpAction(null)
    if (kind === 'storyboard' || !hasShots) void generateStoryboard()
    else openEpisodeGeneration('continue')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingEpAction, epDetail, episodeId, fragments, epStats])

  function changeVideoModel(model: string, ep?: string) {
    const queue = videoWrites.current
    // 分集覆盖是整张表写回。排队中的每次修改只叠加到上次成功的结果，避免把失败的选择再写回去。
    const apply = (base: typeof videoChoice) => ep
      ? { ...base, episode_video_models: { ...base.episode_video_models, [ep]: model } }
      : { video_model: model, episode_video_models: {} }
    setVideoChoice(apply)
    const write = queue.tail.then(async () => {
      const next = apply(queue.saved)
      const config = ep ? { episode_video_models: next.episode_video_models } : next
      try {
        await patch(`/projects/${id}`, { config })
        queue.saved = next
      } catch (e) {
        if (queue === videoWrites.current) toast.err(`视频模型没保存上，${friendlyError(e).text}`)
      }
      if (queue !== videoWrites.current || queue.tail !== write || loadedProjectIdRef.current !== id || !aliveRef.current) return
      const saved = queue.saved
      setVideoChoice(saved)
      setProject(prev => prev?.id === id ? { ...prev, config: { ...prev.config, ...saved } } : prev)
      void loadEpStats(true, true)
    })
    queue.tail = write
  }

  async function videoModelSaved(targets = episodeId ? [episodeId] : []) {
    const queue = videoWrites.current
    const pending = queue.tail
    await pending
    if (queue !== videoWrites.current || !aliveRef.current || loadedProjectIdRef.current !== id) return false
    if (pending !== queue.tail || queue.saved.video_model !== videoModel ||
        targets.some(ep => queue.saved.episode_video_models[ep] !== episodeVideoModels[ep])) {
      toast.warn('视频模型已变化，请确认模型后再提交')
      return false
    }
    return true
  }

  function selectEpisode(nextEpisodeId: string) {
    return selectAfterSaving(() => {
      if (nextEpisodeId === episodeId) return
      setEpisodeId(nextEpisodeId)
      setFragments([])
      setClipsApi([])
      setFragId(null)
    })
  }

  /* 资产任务最多分 4 路并行，每路按 sort_order 一张一张处理。每个队列的第一个
     未完成项是「生成中」，后面的才是「排队中」——不能把整批都写成生成中。 */
  const assetRunStates = useMemo(() => {
    const states = new Map<string, 'running' | 'queued'>()
    /* 旧图会保留到新图生成完成，所以 image_url 不能当作“已处理”。
       重出时 status 回到 pending，这张卡仍应显示新一轮的生成中 / 排队中。 */
    const done = new Set(
      assets.filter((asset) => asset.status === 'ready').map((asset) => asset.id),
    )
    for (const task of liveTasks) {
      if (task.task_type !== 'extract_assets') continue
      const payload = (task.payload || {}) as Record<string, unknown>
      const ids = Array.isArray(payload.asset_ids)
        ? payload.asset_ids.filter((id): id is string => typeof id === 'string' && !done.has(id))
        : []
      const canRun = task.status === 'running' || task.status === 'leased' || task.status === 'awaiting_poll'
      const currentId = canRun ? ids.find((id) => !states.has(id)) : undefined
      if (currentId) states.set(currentId, 'running')
      for (const id of ids) if (!states.has(id)) states.set(id, 'queued')
    }
    return states
  }, [liveTasks, assets])

  const assetRunStats = useMemo(() => {
    let ready = 0
    let waiting = 0
    let failed = 0
    let running = 0
    let queued = 0
    const runningNames: string[] = []
    for (const asset of assets) {
      const state = assetRunStates.get(asset.id)
      if (asset.image_url?.trim()) ready += 1
      if (state === 'running' || asset.status === 'generating') {
        running += 1
        runningNames.push(asset.name)
      } else if (state === 'queued') {
        queued += 1
      } else if (asset.status === 'failed') {
        failed += 1
      } else if (!asset.image_url?.trim()) {
        waiting += 1
      }
    }
    return {
      ready,
      failed,
      running,
      queued,
      waiting,
      runningNames,
    }
  }, [assets, assetRunStates])

  /* 生成期间只轮询资产快照，不重拉剧本 / 声音 / 模型目录。
     图片一好就原位替换；没有变化时保留旧数组，避免整页无意义重绘。 */
  useEffect(() => {
    if (stage !== 'assets' || !liveTypes.has('extract_assets')) return
    let stopped = false
    let timer: number | null = null
    const tick = async () => {
      try {
        const out = await get<ListOut<ProjectAsset>>(`/projects/${id}/assets`)
        if (stopped) return
        const next = out.items || []
        startTransition(() => {
          setAssets((previous) => (sameAssetSnapshot(previous, next) ? previous : next))
        })
      } catch {
        /* 全局任务轮询已经负责提示主错误，这里失败不打断生成 */
      }
      if (!stopped) timer = window.setTimeout(tick, 2500)
    }
    timer = window.setTimeout(tick, 1200)
    return () => {
      stopped = true
      if (timer) window.clearTimeout(timer)
    }
  }, [id, stage, liveTypes])

  /* 这个任务具体挂在哪些分镜 / 片段上。转圈只该落在被点的那一块 ——
     以前只看任务类型，一个片段出片会让全页每个片段都显示「生成中」。 */
  const busyFragmentIds = taskLocks.rendering
  const busyPromptClipIds = taskLocks.prompts
  const liveWasActive = useRef(false)
  /* 这一轮跑过的任务类型：结束时只有可能动到音色的任务才重拉 voices */
  const liveTypesSeen = useRef<Set<string>>(new Set())
  useEffect(() => {
    if (!liveCount) {
      if (liveWasActive.current) {
        liveWasActive.current = false
        const seen = Array.from(liveTypesSeen.current)
        liveTypesSeen.current = new Set()
        const skipVoices = seen.length > 0 && seen.every((type) => VOICE_FREE_TASKS.has(type))
        void loadAll(true, false, true, skipVoices)
        if (episodeId) void loadFragments(episodeId, true, true)
        void loadEpStats(true, true)
      }
      return
    }
    liveWasActive.current = true
    liveTypes.forEach((type) => liveTypesSeen.current.add(String(type)))
  }, [liveCount, liveTypes, loadAll, loadFragments, episodeId, stage, epDetail, loadEpStats])

  /* 同轮任务结束、提示词落库和出片进度变化只刷新一次。切集和全部完成时已有各自的加载。 */
  const episodeProgress = useRef({ episodeId, keys: new Map<string, string>() })
  useEffect(() => {
    const prev = episodeProgress.current
    const keys = new Map<string, string>()
    let startedRender = false
    let advanced = false
    for (const task of episodeLiveTasks) {
      const r = task.result
      let key = ''
      if (task.task_type === 'generate_clip_prompt') {
        key = Array.isArray(r?.done_ids) ? r.done_ids.join(',') : String(task.stage || '').replace(/[，,]?\s*等待.*$/, '')
      } else if (task.task_type === 'render_episode' || task.task_type === 'render_fragment' ||
          (task.task_type === 'auto_episode' && ['prompts', 'render'].includes(String(r?.phase)))) {
        key = JSON.stringify([r?.phase, r?.ready, r?.clip_id, r?.render_scope_ids, r?.render_children,
          r?.blocked_clip_ids, r?.video_failures, r?.prompt_active_id, r?.prompt_done_ids])
        if (!prev.keys.has(task.id)) startedRender = true
      }
      keys.set(task.id, key)
      if (prev.keys.has(task.id) && prev.keys.get(task.id) !== key) advanced = true
    }
    episodeProgress.current = { episodeId, keys }
    if (!episodeId || prev.episodeId !== episodeId || !liveCount) return
    const ended = Array.from(prev.keys.keys()).some(id => !keys.has(id))
    if (advanced || ended || startedRender) void loadFragments(episodeId, true, advanced || ended)
  }, [episodeId, episodeLiveTasks, liveCount, loadFragments])

  /* 选中片段变化 → 把台本灌进草稿 */
  const current = useMemo(
    () => fragments.find((f) => f.id === fragId) || fragments[0] || null,
    [fragments, fragId],
  )
  const currentId = current?.id ?? null

  /* 按 clip_index 把分镜归成片段（保持镜号顺序）。默认一镜一片段；
     用户勾选多个分镜合并后，它们共用一个号，于是合成一节。 */
  const clips = useMemo<ClipGroup[]>(() => {
    const out: ClipGroup[] = []
    const seen = new Map<number, ClipGroup>()
    fragments.forEach((f) => {
      /* clip_index = 0 的旧分镜在整集生成时自动编入片段。 */
      const k = f.clip_index ?? f.index
      if (!k) return
      let g = seen.get(k)
      if (!g) {
        g = { index: k, fragments: [] }
        seen.set(k, g)
        out.push(g)
      }
      g.fragments.push(f)
    })
    return out
  }, [fragments])

  const currentClip = useMemo(
    () =>
      currentId
        ? clips.find((g) => g.fragments.some((f) => f.id === currentId)) ?? null
        : null,
    [clips, currentId],
  )
  const currentClipNumber = currentClip ? clips.indexOf(currentClip) + 1 : current?.index
  const cuts = useMemo(() => {
    const takes = clips.map((group, i) => {
      const row = clipApiByIndex.get(group.index)
      const url = row?.video_url || (group.fragments.length === 1 && group.fragments[0].video_url)
      return url ? { number: i + 1, url, stale: row?.video_status === 'stale' } : null
    })
    // 只看时间轴相邻的成片，缺片时不能跳过去拼接。
    return takes.flatMap((after, i) => {
      const before = takes[i - 1]
      return before && after ? [{ before, after }] : []
    })
  }, [clips, clipApiByIndex])
  const nearestCut = cuts.find(cut => cut.after.number === currentClipNumber || cut.before.number === currentClipNumber)
  const reviewCut = cutNumber && cuts.find(cut => cut.before.number === cutNumber)

  /* 当前片段对应的后端片段行（带提示词文档）。本地分组只按 clip_index 认号，
     「片段描述」得从后端这份取 —— 找不到就是还没生成过提示词。 */
  const currentClipApi = useMemo(
    () => (currentClip ? clipsApi.find((c) => c.index === currentClip.index) ?? null : null),
    [clipsApi, currentClip],
  )
  /* 「视频结果 n/N」：这一段一共出过几条成片（含当前） */
  const historyClipId = stage === 'video' && epDetail ? currentClipApi?.id : undefined
  const editingWide = expandedEditor && !!historyClipId
  function toggleEditor() {
    if (!editingWide) {
      editorToggle.current?.closest('.sf-clip-split')?.querySelectorAll('video').forEach(video => video.pause())
      setShotReplay(null)
    }
    setExpandedEditor(!editingWide)
    requestAnimationFrame(() => {
      const button = editorToggle.current
      button?.focus({ preventScroll: true })
      button?.scrollIntoView({ block: 'nearest' })
    })
  }
  const historyUrl = currentClipApi?.video_url
  const hasVersions = !!historyUrl || currentClipApi?.render_version_count !== 0
  const renderVersionCount = renderVersions.length || currentClipApi?.render_version_count || (historyUrl ? 1 : 0)
  const pvVer = renderVersions.findIndex(v => v.id === pvVersionId)
  const previewVersion = pvVersionId ? renderVersions[pvVer] : undefined
  const previewText = previewVersion?.prompt?.trim()
  const samePrompt = previewText === (currentClipApi?.prompt || '').trim()
  const differentRefs = Array.isArray(previewVersion?.referenced_asset_ids) &&
    JSON.stringify(previewVersion.referenced_asset_ids) !== JSON.stringify(currentClipApi?.referenced_asset_ids || [])
  const canRestorePrompt = !!previewText && (!samePrompt || differentRefs)
  const reviewUrl = previewVersion?.video_url || historyUrl
  const subtitles = previewVersion ? [] : subtitleSpans(currentClipApi)
  function openMarkers(button: HTMLButtonElement, at?: number) {
    if (!historyClipId || !reviewUrl) return
    const player = button.closest('.sf-preview-column')?.querySelector<HTMLVideoElement>('.sf-vlayer.on, .sh-pv-ver video')
    player?.pause()
    const version = renderVersionCount - Math.max(0, pvVer)
    const label = '片段 ' + String(currentClipNumber).padStart(2, '0') + ' · V' + String(version).padStart(2, '0')
    setMarkedTake({ clipId: historyClipId, url: reviewUrl, time: at ?? player?.currentTime ?? 0, label, inspect: at != null })
  }
  useLayoutEffect(() => { setMarkedTake(null) }, [historyClipId])
  useLayoutEffect(() => { setFrameTarget(null) }, [historyClipId])
  const currentTake = historyUrl && renderVersions.find(v => v.is_current && v.video_url === historyUrl)
  const otherTakes = renderVersions.filter(v => v.id && v.video_url !== historyUrl)
  useLayoutEffect(() => {
    setVoiceReviewOpen(false)
    setPictureReviewOpen(false)
  }, [historyClipId, episodeVideoModelValue])
  const compareTake = compareId ? otherTakes.find(v => v.id === compareId) : undefined
  useLayoutEffect(() => {
    replayTrigger.current = null
    setShotReplay(null)
  }, [historyClipId, historyUrl, pvVersionId, compareId, cutNumber, versionsOpen, promptView])
  useLayoutEffect(() => {
    setCompareId(null)
    setCutNumber(null)
    setRenderVersions([])
    const want = pendingVerRef.current
    setPvVersionId(want && want.clipId === historyClipId ? want.versionId : null)
    pendingVerRef.current = null
  }, [historyClipId, historyUrl])
  useLayoutEffect(() => {
    setPvVerWithPrompt(false)
    setPvVerDur(0)
  }, [pvVersionId])
  useEffect(() => {
    if (!historyClipId || !hasVersions) return
    const controller = new AbortController()
    const { signal } = controller
    api<{ items: ClipRenderVersion[] }>(`/projects/${id}/clips/${historyClipId}/render-versions`, { signal })
      .then((out) => {
        if (signal.aborted) return
        const items = (out.items || []).filter((v) => v.video_url)
        setRenderVersions(items)
        setPvVersionId(cur => items.some(v => v.id === cur) ? cur : null)
      })
      .catch(() => {
        if (signal.aborted) return
        setRenderVersions([])
        setPvVersionId(null)
      })
    return () => controller.abort()
  }, [id, historyClipId, historyUrl, hasVersions, renderVersionsTick])
  /* /fragments 已带成片数，保留一份供单片段 PATCH 后使用。仅老后端需要再拉 /clips。 */
  const [versionCounts, setVersionCounts] = useState<Record<string, number>>({})
  const clipVideoSig = clipsApi.map((c) => `${c.id}:${c.video_url || ''}`).join(',')
  useEffect(() => {
    if (!episodeId || !clipVideoSig) {
      setVersionCounts({})
      return
    }
    if (clipsApi.every(clip => clip.render_version_count != null)) {
      setVersionCounts(Object.fromEntries(clipsApi.map(clip => [clip.id, clip.render_version_count!])))
      return
    }
    let stop = false
    get<{ items: Clip[] }>(`/projects/${id}/episodes/${episodeId}/clips`)
      .then((out) => {
        if (!stop) setVersionCounts(Object.fromEntries((out.items || []).map((c) => [c.id, c.render_version_count ?? 0])))
      })
      .catch(() => {
        /* 拿不到就不显示「N 版」和悬停浮层 */
      })
    return () => {
      stop = true
    }
  }, [id, episodeId, clipVideoSig, renderVersionsTick])

  /* 11-25：「刚出完片 / 刚出完图」的高亮只用卡片自己的 useJustBecame（.sf-just-done）。
     这里原来另有一套 justDoneIds（.just-done，1.8 秒），同一次完成会闪两遍。 */

  /** 时间轴悬停浮层里点某一版：和预览区「‹ x/y ›」切版本同一套，只换预览；要用它再点「设为当前」 */
  function pickHoverVersion(clipId: string, _index: number, versionId: string | null) {
    if (currentClipApi?.id === clipId) {
      setPvVersionId(versionId)
      return
    }
    const target = clipsApi.find((x) => x.id === clipId)
    const group = target ? clips.find((g) => g.index === target.index) : undefined
    const frag = group?.fragments.find((f) => f.video_url) ?? group?.fragments[0]
    if (!frag) return
    void selectAfterSaving(() => {
      pendingVerRef.current = { clipId, versionId }
      setFragId(frag.id)
    })
  }

  /** 把预览中的历史成片设为当前；withPrompt = 连当时的提示词一起换回 */
  async function adoptPreviewVersion() {
    const v = previewVersion
    if (!currentClipApi || !v?.id || pvVerBusy) return
    const restorePrompt = pvVerWithPrompt && canRestorePrompt
    setPvVerBusy(true)
    try {
      if ((promptDirty || promptSaveRef.current) && !await savePrompt(true)) return
      if (promptClipIdRef.current !== currentClipApi.id || activeEpisodeRef.current !== episodeId) return
      const out = await post<{ clip: Clip }>(
        `/projects/${id}/clips/${currentClipApi.id}/render-versions/${v.id}/restore${restorePrompt ? '?with_prompt=true' : ''}`,
      )
      setClipsApi((prev) => prev.map((c) => (c.id === out.clip.id ? out.clip : c)))
      if (promptClipIdRef.current === currentClipApi.id) {
        setPvVersionId(null)
        if (out.clip.video_url === currentClipApi.video_url) setRenderVersionsTick(n => n + 1)
      }
      if (episodeId && activeEpisodeRef.current === episodeId) await loadFragments(episodeId, true, true)
      if (restorePrompt && out.clip.video_status === 'stale') {
        toast.warn('已恢复历史成片，素材引用或分镜有变化，请先核对再出片')
      } else {
        toast.ok(restorePrompt ? '已恢复成片、提示词和可用的素材引用' : '已设为当前版本，上一版存进了历史')
      }
    } catch (e) {
      toast.err(friendlyError(e).text)
    } finally {
      setPvVerBusy(false)
    }
  }

  /** 「分镜描述」里改一项（画面 / 动作 / 声音）：后端写回 shots 并按分镜重新渲染完整提示词 */
  async function editClipShot(shotIndex: number, field: ShotEditField, value: string, force = false): Promise<boolean> {
    const clip = currentClipApi
    if (!clip) return false
    if (promptDirty) {
      toast.err('完整提示词里有没保存的修改，请先保存或撤销，再改分镜描述')
      return false
    }
    try {
      const out = await post<{ clip: Clip; warnings?: string[] }>(`/projects/${id}/clips/${clip.id}/shots/edit`, {
        shot_index: shotIndex, field, value, expected_version: clip.version, force,
      })
      setClipsApi((prev) => prev.map((c) => (c.id === out.clip.id ? out.clip : c)))
      if (episodeId) await loadFragments(episodeId, true, true)
      if (out.warnings?.length) toast.err(`已保存。注意和上一片段的衔接有冲突：${out.warnings[0]}`)
      else toast.ok(clip.video_url ? '已保存，提示词已按分镜更新；旧成片已标为过期，需要重新生成' : '已保存，提示词已按分镜更新')
      return true
    } catch (e) {
      const status = e instanceof ApiError ? e.status : 0
      const message = (e as Error).message || ''
      if (status === 409 && !force && /手动改过/.test(message)) {
        /* 12-09：旧稿会存进提示词历史、能恢复，不再弹确认，直接覆盖并说一声 */
        const saved = await editClipShot(shotIndex, field, value, true)
        if (saved) toast.push('手改过的完整提示词已按分镜覆盖，旧稿在提示词历史里可以恢复')
        return saved
      }
      toast.err(status === 405 || (status === 404 && !/镜头|片段/.test(message))
        ? '修改分镜描述需要新版后端，请先重启后端（双击 _check_and_run.cmd）再试'
        : friendlyError(e).text)
      return false
    }
  }

  /** 12-24：跨镜头角色参考的选择与持久化（人物一致性）——给这一镜（具体一条分镜）显式指定要用的
   * 角色资产 id，存进 fragment.character_asset_ids；只影响下一次出片，不动已出的成片（同 ref_image_urls）。
   * 空数组 = 清空显式选择，退回按本镜文字自动匹配角色（向下兼容旧项目）。 */
  async function setShotCharacterRefs(fragmentId: string, assetIds: string[]): Promise<boolean> {
    if (!id || !episodeId || savingShotIds.includes(fragmentId)) return false
    setSavingShotIds(prev => [...prev, fragmentId])
    try {
      const out = await patch<{ fragment: Fragment }>(
        `/projects/${id}/episodes/${episodeId}/fragments/${fragmentId}`,
        { character_asset_ids: assetIds },
      )
      if (!aliveRef.current || activeEpisodeRef.current !== episodeId) return false
      const saved = out.fragment.character_asset_ids
      if (!Array.isArray(saved)) {
        toast.err('当前后端还不支持逐镜选角，请更新并重启后端')
        return false
      }
      const request = loadFragmentsInFlight.current
      if (request?.key === `${id}:${episodeId}`) {
        request.savedCast ??= new Map()
        request.savedCast.set(fragmentId, saved)
      }
      setFragments(prev => prev.map(f => f.id === fragmentId ? { ...f, character_asset_ids: saved } : f))
      return true
    } catch (e) {
      if (aliveRef.current && activeEpisodeRef.current === episodeId) toast.err(friendlyError(e).text)
      return false
    } finally {
      setSavingShotIds(prev => prev.filter(fid => fid !== fragmentId))
    }
  }

  async function deletePreviewVersion() {
    const v = previewVersion
    if (!currentClipApi || !v?.id || pvVerBusy) return
    const ok = await ask.confirm({
      title: `删除这一版成片（V${String(renderVersions.length - pvVer).padStart(2, '0')}）？`,
      body: '只从这个片段的历史版本里移除，删了就不能在这里换回来；视频文件还在素材库里。当前版本不受影响。',
      okText: '删除这一版',
      danger: true,
    })
    if (!ok) return
    setPvVerBusy(true)
    try {
      await del(`/projects/${id}/clips/${currentClipApi.id}/render-versions/${v.id}`)
      setClipsApi(prev => prev.map(c => c.id === currentClipApi.id
        ? { ...c, render_version_count: renderVersions.length - 1 } : c))
      if (promptClipIdRef.current === currentClipApi.id) {
        setRenderVersions(prev => prev.filter(item => item.id !== v.id))
        setPvVersionId(renderVersions[pvVer - 1]?.id ?? null)
        setRenderVersionsTick(n => n + 1)
      }
      toast.ok('已删除这一版成片')
    } catch (e) {
      const status = e instanceof ApiError ? e.status : 0
      toast.err(status === 404 || status === 405 ? '删除历史版本需要新版后端，请先重启后端（双击 _check_and_run.cmd）再试' : friendlyError(e).text)
    } finally {
      setPvVerBusy(false)
    }
  }

  useEffect(() => setRefPickOpen(false), [currentClipApi?.id])
  useEffect(() => {
    setAiAdjOpen(false)
    setAiAdjError('')
  }, [currentClipApi?.id])
  /* 提示词改了但旧成片还在：旧片继续可播（用户要看得到），旁边明确标需重出 */
  const clipStale = currentClipApi?.video_status === 'stale'
  /* 片段级成片映射：片段号 → 成片地址，交给播放器优先整段播 */
  const clipVideos = useMemo(() => {
    const m: Record<number, string> = {}
    clipsApi.forEach((c) => {
      /* 状态只描述这一稿是否最新，不决定旧成片能不能预览。 */
      if (c.video_url)
        m[c.index] = c.video_url
    })
    return m
  }, [clipsApi])
  const currentClipBusy = !!currentClip && currentClip.fragments.some((f) => busyFragmentIds.has(f.id))
  const currentPromptWait = currentClipApi && promptWaits.has(currentClipApi.index)
  /* p11：时间轴选中栏里「生成视频」是否已原位变成「停止出片」（和下面 IIFE 里 inPlaceStop 同一口径）；
     是的话右边那颗独立停止按钮不重复显示，不是就一定显示（以前多选时两颗都可能不显示） */
  const timelineStopInPlace = episodeRenderRoots.length > 0 && (pickedClipIds.length
    ? clipsApi.some((clip) => pickedClipIds.includes(clip.id) &&
      (clip.video_status === 'rendering' || clip.source_segment_ids.some((fid) => busyFragmentIds.has(fid))))
    : !!currentClipApi && (currentPromptWait || currentClipBusy || currentClipApi.video_status === 'rendering'))
  const confirmingClipIds = useRef(new Set<string>())
  const currentPromptBusy = !!currentClipApi && busyPromptClipIds.has(currentClipApi.id)
  /* p06：liveTasks 只含进行中的任务，出片结束后提醒就丢了；这里按项目查一次已结束的任务记录（只读），
     liveTasks 数量变化（有任务结束）时重新查。 */
  const [doneOfficialTasks, setDoneOfficialTasks] = useState<Task[]>([])
  const liveTaskCount = liveTasks.length
  useEffect(() => {
    if (!id) return
    let stopped = false
    get<{ items?: Task[] }>(`/tasks?project_id=${encodeURIComponent(id)}`)
      .then((out) => {
        if (stopped) return
        const items = Array.isArray(out?.items) ? out.items : []
        setDoneOfficialTasks(items.filter((t) => (t.result as Record<string, unknown> | null)?.h3_prompt_mode === 'official'))
      })
      .catch(() => undefined)
    return () => {
      stopped = true
    }
  }, [id, liveTaskCount])
  /* 当前片段最近一次官方模式出片任务（result.h3_prompt_mode === 'official'）的提醒 */
  const officialNote = useMemo(() => {
    if (!currentClipApi) return null
    const resOf = (t: Task) => (t.result || null) as Record<string, unknown> | null
    const hit = [...liveTasks, ...doneOfficialTasks.filter((d) => !liveTasks.some((t) => t.id === d.id))]
      .filter((t) => resOf(t)?.clip_id === currentClipApi.id && resOf(t)?.h3_prompt_mode === 'official')
      .sort((a, b) => String((b as { created_at?: string }).created_at || '').localeCompare(String((a as { created_at?: string }).created_at || '')))[0]
    if (!hit) return null
    const w = resOf(hit)?.h3_official_warnings
    return { warnings: Array.isArray(w) ? w.filter((x): x is string => typeof x === 'string' && !!x) : [] }
  }, [liveTasks, doneOfficialTasks, currentClipApi])
  const clipHasVideoConflict = (clip: Clip) => episodeLiveTasks.some((task) => {
    if (task.task_type === 'auto_episode') {
      if (task.result?.phase === 'render') return false
      const targets = task.result?.prompt_target_ids
      const done = task.result?.prompt_done_ids
      return !Array.isArray(targets) ||
        (targets.includes(clip.id) && !(Array.isArray(done) && done.includes(clip.id)))
    }
    if (!['render_episode', 'render_fragment'].includes(task.task_type)) return false
    /* p11：「连续生成」往后带出来的段只记在 result.render_scope_ids（payload 里只有用户点的那几段），也算冲突 */
    const scope = task.result?.render_scope_ids
    if (Array.isArray(scope) && clip.source_segment_ids.some((id) => scope.includes(id))) return true
    const ids = task.payload?.fragment_ids
    return Array.isArray(ids) && ids.length
      ? clip.source_segment_ids.some((id) => ids.includes(id))
      : typeof task.payload?.fragment_id === 'string'
        ? clip.source_segment_ids.includes(task.payload.fragment_id)
        : true
  })
  const pickedRerenderClips = taskLocks.structure || otherProjectTaskBusy ? [] : clipsApi.filter((clip) =>
    pickedClipIds.includes(clip.id) && !!clip.prompt?.trim() && clip.source_segment_ids.length > 0 &&
    clip.video_status !== 'rendering' && !taskLocks.prompts.has(clip.id) &&
    !clip.source_segment_ids.some((id) => taskLocks.reserved.has(id)) &&
    !clipHasVideoConflict(clip),
  )
  const readyVideoClips = taskLocks.structure || otherProjectTaskBusy ? [] : clipsApi.filter((clip) =>
    reusablePrompt(clip) && clip.source_segment_ids.length > 0 &&
    !(clip.video_status === 'ready' && clip.video_url) && clip.video_status !== 'rendering' &&
    !taskLocks.prompts.has(clip.id) &&
    !clip.source_segment_ids.some((id) => taskLocks.rendering.has(id)) &&
    !taskLocks.blockedClips.has(clip.id) &&
    !clipHasVideoConflict(clip),
  )
  /* 11-24：「生成提示词 / 生成视频」只锁真正冲突的片段，不再整集有任务就全灰；灰的时候把原因写出来 */
  const clipNumbers = useMemo(() => new Map(clips.map((group, i) => [group.index, i + 1])), [clips])
  const clipNoOf = (clip: Clip) => String(clipNumbers.get(clip.index) ?? clip.index).padStart(2, '0')
  // 时间轴、预览和操作提示共用本轮的状态，出片锁会保留到整批结束。
  const clipStates = useMemo(() => new Map(clips.map((group, i) => {
    const clip = clipApiByIndex.get(group.index)
    const previous = clips[i - 1]
    const junction = clip && clipJunctions.items[clip.id]
    const blocked = !!clip && taskLocks.blockedClips.has(clip.id)
    const waiting = promptWaits.has(group.index)
    const queued = waiting || blocked || group.fragments.some(f => taskLocks.reserved.has(f.id))
    // 旧版调度也把普通排队写进 blocked_clip_ids，只有真正接尾帧的段才提示等上一段。
    const waitingForPrevious = blocked && !!previous && (junction?.follows_previous ??
      (junction ? junction.kind === 'continuous' : inheritsPreviousFrame(group.fragments, previous.fragments)))
    const state = videoGenerationState(group.fragments, clip?.video_status, {
      running: group.fragments.some(f => taskLocks.rendering.has(f.id)),
      failed: !!clip && taskLocks.failedClips.has(clip.id),
      queued, waitingForPrevious,
      waitingForPrompt: waiting || (currentEpisodeAutoLive && !reusablePrompt(clip)),
      videoUrl: clip?.video_url || '',
    })
    const no = String(i + 1).padStart(2, '0')
    const prev = previous && clipApiByIndex.get(previous.index)
    const previousFailed = prev && taskLocks.failedClips.has(prev.id)
    const hold = waiting ? `片段 ${no} 等提示词，写好后自动出片`
      : queued && state.tone === 'err' ? `片段 ${no} 出片失败，本批结束后可重试`
      : state.text === '等前镜末帧'
        ? `片段 ${no} 等待片段 ${String(i).padStart(2, '0')} 的末帧${previousFailed ? '（前段出片失败）' : ''}` : ''
    return [group.index, { ...state, hold }]
  })), [clips, clipApiByIndex, clipJunctions.items, taskLocks, currentEpisodeAutoLive, promptWaits])
  const failedClips = useMemo(() => clipsApi.filter(c => clipStates.get(c.index)?.tone === 'err' &&
    (!c.episode_id || c.episode_id === episodeId)), [clipsApi, clipStates, episodeId])
  const failures = useClipFailureHints(id, episodeId, failedClips, episodeLiveTasks)
  function savingCast(clip: Clip) {
    return savingLookIds.includes(clip.id) ||
      (savingShotIds.length > 0 && clip.source_segment_ids.some(fid => savingShotIds.includes(fid)))
  }

  const retryableFailures = new Set<string>()
  if (finder && !failures.loading && !failures.error) {
    const ready = new Set(readyVideoClips.map(c => c.id))
    for (const clip of failedClips) {
      if (ready.has(clip.id) && clip.video_status !== 'ready' && !savingCast(clip) &&
        !clip.source_segment_ids.some(fid => taskLocks.reserved.has(fid)) &&
        !failures.hints.get(clip.id)?.pending) retryableFailures.add(clip.id)
    }
  }
  const failuresStillSelected = useEventCallback((targets: Clip[]) => targets.every(clip => retryableFailures.has(clip.id)))

  function promptBlockReason(clipIds: string[]): string {
    if (!clipIds.length) return '先选片段'
    if (taskLocks.structure) return '正在拆分镜，拆完才能写提示词'
    if (currentEpisodeAutoLive) return '一键成片正在进行，结束后才能单独写提示词'
    if (otherProjectTaskBusy) return '项目里有别的任务在改片段，稍后再试'
    for (const clipId of clipIds) {
      const clip = clipsApi.find((x) => x.id === clipId)
      if (!clip) continue
      if (savingCast(clip)) return '正在保存角色参考'
      if (taskLocks.prompts.has(clip.id)) return `片段 ${clipNoOf(clip)} 正在写提示词`
      const hold = clipStates.get(clip.index)?.hold
      if (hold) return hold
      if (clip.video_status === 'rendering' || clip.source_segment_ids.some((fid) => taskLocks.rendering.has(fid))) {
        return `片段 ${clipNoOf(clip)} 正在出片，出完再重写提示词`
      }
      if (clip.source_segment_ids.some((fid) => taskLocks.reserved.has(fid))) {
        return clip.video_status === 'ready'
          ? `片段 ${clipNoOf(clip)} 所在的这批出片还没结束，整批出完再重写提示词`
          : `片段 ${clipNoOf(clip)} 在出片队列里，出完再重写提示词`
      }
    }
    return ''
  }
  /* 11-24c：没多选时，时间轴选中栏操作的就是当前片段（单击即选中）。原来编辑区的「生成本片段」并到这里 */
  function singleRenderReason(): string {
    const clip = currentClipApi
    if (!clip) return '先选一个片段'
    if (savingCast(clip)) return '正在保存角色参考'
    if (!promptDraft.trim()) return `片段 ${clipNoOf(clip)} 还没有提示词，先生成提示词`
    if (renderStep) return renderLabel
    if (taskLocks.structure) return '正在拆分镜，拆完才能出片'
    if (otherProjectTaskBusy) return '项目里有别的任务在改片段，稍后再试'
    if (currentPromptBusy) return `片段 ${clipNoOf(clip)} 正在写提示词`
    const hold = clipStates.get(clip.index)?.hold
    if (hold) return hold
    if (currentClipBusy || clip.video_status === 'rendering') return `片段 ${clipNoOf(clip)} 正在出片`
    if (clip.source_segment_ids.some((fid) => taskLocks.reserved.has(fid))) return `片段 ${clipNoOf(clip)} 在出片队列里`
    if (clipHasVideoConflict(clip)) return `片段 ${clipNoOf(clip)} 已有出片任务`
    return ''
  }
  const busyElsewhere = (clip: Clip) => clip.video_status === 'rendering' ||
    clip.source_segment_ids.some((fid) => taskLocks.reserved.has(fid) || taskLocks.rendering.has(fid))
  function pickedRenderReason(): string {
    if (pickedRerenderClips.some(savingCast)) return '正在保存角色参考'
    if (taskLocks.structure) return '正在拆分镜，拆完才能出片'
    if (otherProjectTaskBusy) return '项目里有别的任务在改片段，稍后再试'
    if (followChain && pickedRerenderClips.length > 1) {
      const indexes = pickedRerenderClips.map(clip => clip.index)
      const first = Math.min(...indexes), last = Math.max(...indexes)
      for (const clip of clipsApi) {
        if (clip.index <= first || clip.index >= last || pickedClipIds.includes(clip.id)) continue
        if (!clip.source_segment_ids.length) return `片段 ${clipNoOf(clip)} 缺少分镜，请先检查分镜`
        if (busyElsewhere(clip)) return `片段 ${clipNoOf(clip)} 正在出片或排队，请等它完成或关闭连续生成`
        if (taskLocks.prompts.has(clip.id)) return `片段 ${clipNoOf(clip)} 正在写提示词，写好后再连续生成`
        if (clip.prompt_stale) return `片段 ${clipNoOf(clip)} 提示词已过期，请先更新再连续生成`
        if (!reusablePrompt(clip)) return `片段 ${clipNoOf(clip)} 还没有提示词，请先补齐再连续生成`
      }
    }
    for (const clipId of pickedClipIds) {
      if (pickedRerenderClips.some((x) => x.id === clipId)) continue
      const clip = clipsApi.find((x) => x.id === clipId)
      if (!clip) continue
      if (!clip.prompt?.trim()) return `片段 ${clipNoOf(clip)} 还没有提示词`
      if (taskLocks.prompts.has(clip.id)) return `片段 ${clipNoOf(clip)} 正在写提示词`
      const hold = clipStates.get(clip.index)?.hold
      if (hold) return hold
      if (busyElsewhere(clip)) {
        return `片段 ${clipNoOf(clip)} 正在出片或排队`
      }
      return `片段 ${clipNoOf(clip)} 暂时不能出片`
    }
    return ''
  }
  /* p11：点「生成视频」前算一遍这次实际会出哪些段（和后端 _schedule_videos 扩段同一口径）：
     「连续生成」开着时，所选之间的段一起出，再往后带写好提示词的段（11-26 用户选 A：换场 / 切镜、不接尾帧的段
     也接着出，按顺序排队；已出好的不接尾帧段跳过不重出；不接尾帧、成片过期的段停，重出要再花钱）。
     衔接数据来自衔接标记接口（follows_previous；老后端没有这个字段时按衔接类型「同机位连续」估）。 */
  function chainPlan(selected: Clip[], saved?: Clip, continuous = followChain) {
    const ordered = clipsApi.map(clip => clip.id === saved?.id ? saved : clip).sort((a, b) => a.index - b.index)
    const picked = new Set(selected.map((clip) => clip.id))
    const impact = selectionImpact(ordered, picked, continuous, clipJunctions.items, fragments)
    const empty = { continuous, between: [] as Clip[], after: [] as Clip[], ...impact, stale: false, stopAt: null as Clip | null, writing: null as Clip | null }
    if (!selected.length) return empty
    /* p12：衔接接口没有 follows_previous 字段 = 后台还是老版本（没重启），连带范围按老规则估，结果可能不准 */
    const junctionList = Object.values(clipJunctions.items) as Array<{ follows_previous?: unknown }>
    const stale = junctionList.length > 0 && junctionList.every((j) => !('follows_previous' in j))
    const first = Math.min(...selected.map((clip) => clip.index))
    let last = Math.max(...selected.map((clip) => clip.index))
    const after: Clip[] = []
    let stopAt: Clip | null = null
    let writing: Clip | null = null
    for (const clip of ordered) {
      if (!continuous) break
      if (clip.index <= last) continue
      if (!clip.source_segment_ids.length || busyElsewhere(clip)) break
      if (taskLocks.prompts.has(clip.id)) {
        writing = clip
        break
      }
      if (!reusablePrompt(clip)) {
        if (clip.prompt_stale) stopAt = clip
        break
      }
      const takesTail = takesPreviousTail(clipJunctions.items[clip.id])
      if (!takesTail && clip.video_status === 'ready') {
        last = clip.index
        continue
      }
      if (!takesTail && clip.video_status === 'stale') {
        stopAt = clip
        break
      }
      after.push(clip)
      last = clip.index
    }
    const between = continuous
      ? ordered.filter((clip) => clip.index > first && clip.index < Math.max(...selected.map((c) => c.index)) &&
        !picked.has(clip.id) && reusablePrompt(clip))
      : []
    return { continuous, between, after, ...impact, stale, stopAt, writing }
  }
  /** 确认框里那一段说明：会连带出哪几段、要多久；关掉开关时哪几段会过期；第一段为什么不接尾帧 */
  function chainNote(selected: Clip[], plan = chainPlan(selected)): string {
    const parts: string[] = []
    const stale = selected.filter(clip => clip.prompt_stale)
    if (stale.length) parts.push(`片段 ${stale.map(clipNoOf).join('、')} 的分镜已调整，旧稿可能与当前画面或台词不符。建议先更新提示词。`)
    if (plan.continuous && (selected.length > 1 || plan.after.length || plan.writing)) {
      parts.push('按编号逐段出片，失败就停。修好后从失败段继续。')
    }
    if (plan.between.length) parts.push(`中间的片段 ${plan.between.map(clipNoOf).join('、')} 会一起出。`)
    if (plan.after.length) {
      parts.push(`还会生成片段 ${plan.after.map(clipNoOf).join('、')}，消耗额外生成额度。`)
    } else if (plan.skipped.length) {
      parts.push(`片段 ${plan.skipped.map(clipNoOf).join('、')} 与前段有衔接关系。前段更新后，已有成片可能过期，需要时可单独重出。`)
    }
    if (plan.writing) {
      parts.push(`片段 ${clipNoOf(plan.writing)} 正在写提示词，写好后自动续片并消耗额度。写稿失败或取消时不会使用旧稿。`)
    }
    if (plan.stopAt?.prompt_stale) {
      parts.push(`连续生成会在片段 ${clipNoOf(plan.stopAt)} 前停止，请更新该段提示词后继续。`)
    } else if (plan.stopAt) {
      parts.push(`片段 ${clipNoOf(plan.stopAt)} 成片已过期、又不接上一段，连续生成到它为止（重出要再花一次钱，要重出就单独点它）。`)
    }
    for (const { clip, previous } of plan.independent) {
      const state = busyElsewhere(previous) ? '正在出片或排队' : '没有可用的尾帧或即将过期'
      parts.push(`片段 ${clipNoOf(previous)} ${state}，片段 ${clipNoOf(clip)} 将独立起步，不接上一段尾帧。`)
    }
    if (plan.stale && (plan.after.length || plan.skipped.length)) {
      parts.push('（后台还没重启到最新版：上面说的连带范围和「连续生成」开关，要重启后台后才完全准。）')
    }
    return parts.length ? '\n' + parts.join('\n') : ''
  }
  const currentClipDur = currentClip
    ? Math.round(currentClip.fragments.reduce((a, f) => a + (Number(f.duration_sec) || 4), 0))
    : 0
  const readyStoryboardCount = clips.filter((group) => clipOutputReady(
    clipsApi.find((clip) => clip.index === group.index), group.fragments,
  )).length

  const promptDraftRef = useRef('')
  /* 只在用户真的改过输入框时置 true。不能用 promptDraft !== prompt 推导：
     后台生成完新稿时，这个差值也会是 true，旧逻辑因此拒绝接收新稿，
     接着自动保存把旧稿写回去（资产引用就是这样丢的）。 */
  const promptUserEditedRef = useRef(false)
  const promptSaveRef = useRef<Promise<Clip | false> | null>(null)
  const promptClipIdRef = useRef<string | null>(null)
  const promptBaseVersion = useRef(1)
  const draftKey = user?.id && currentClipApi ? `sf:clip-draft:${user.id}:${id}:${currentClipApi.id}` : ''
  // 仅在离开、转后台或保存失败时备份。最初 180ms 仍在编辑器里的输入也要保住。
  const backupPrompt = useCallback(() => {
    if (promptUserEditedRef.current) storePromptDraft(draftKey, promptDraftRef.current, promptBaseVersion.current)
  }, [draftKey])
  useLayoutEffect(() => {
    if (!draftKey) return
    const onHide = () => { if (document.hidden) backupPrompt() }
    window.addEventListener('pagehide', backupPrompt)
    document.addEventListener('visibilitychange', onHide)
    return () => {
      window.removeEventListener('pagehide', backupPrompt)
      document.removeEventListener('visibilitychange', onHide)
      backupPrompt()
    }
  }, [draftKey, backupPrompt])

  /* 提示词始终可编辑：切片段或后台生成完成时只换草稿，不切阅读/编辑模式。 */
  /* 11-26：换片段时用 useLayoutEffect 在画面出来之前就换好草稿。以前用 useEffect，换片段后的第一帧草稿还是上一段的，
     promptDirty 误判为 true → 「分镜描述」整块先变成「完整提示词」编辑框再变回来（用户：切换片段这一块都会闪） */
  useLayoutEffect(() => {
    const clipChanged = promptClipIdRef.current !== (currentClipApi?.id || null)
    promptClipIdRef.current = currentClipApi?.id || null
    const next = normalizeStoryboardPrompt(currentClipApi?.prompt || '')
    if (clipChanged || !promptUserEditedRef.current) {
      const cached = clipChanged && draftKey ? readPromptDraft(draftKey) : null
      const recover = cached && cached.text !== next ? cached : null
      if (cached && !recover) storePromptDraft(draftKey)
      promptDraftRef.current = recover?.text ?? next
      promptBaseVersion.current = recover?.version ?? (currentClipApi?.version || 1)
      setPromptDraft(promptDraftRef.current)
      setPromptSaveFailed(false)
      setPromptReview(recover ? 'recovered' : null)
      setReviewOpen(false)
      promptUserEditedRef.current = !!recover
    }
    setPromptCopied(false)
  }, [currentClipApi?.id, currentClipApi?.prompt, currentClipApi?.version, draftKey, assets])

  useEffect(() => {
    if (!promptCopied) return
    const timer = window.setTimeout(() => setPromptCopied(false), 1600)
    return () => window.clearTimeout(timer)
  }, [promptCopied])

  const promptDirty =
    !!currentClipApi &&
    /* 草稿还属于上一个片段（刚切过来、还没同步）时不算改过 */
    promptClipIdRef.current === currentClipApi.id &&
    promptDraft !== normalizeStoryboardPrompt(currentClipApi?.prompt || '')
  const promptLength = refsToVisibleText(promptDraft, assets).length
  const previewState = currentClip && clipStates.get(currentClip.index)
  const currentFailure = currentClipApi && failures.hints.get(currentClipApi.id)
  const previewHint = currentPromptWait ? previewState?.hold
    : currentPromptBusy ? '正在写提示词，完成后会自动显示'
    : previewState?.hold ? previewState.hold
    : previewState?.text === '生成中' ? '已提交，生成后会自动显示视频'
    : previewState?.text === '排队中' ? '已加入队列，轮到这一段时会自动生成'
    : renderStep === 'check' ? '正在检查提示词和视频模型…'
    : renderStep === 'confirm' ? '等待确认，尚未提交出片'
    : renderStep === 'submit' ? (savingVideoModel ? '模型保存后将提交本次生成' : '正在提交视频生成任务…')
    : previewState?.tone === 'err' ? currentFailure
      ? `本段出片失败，${currentFailure.reason.length > 55 ? currentFailure.reason.slice(0, 55) + '…' : currentFailure.reason}`
      : '本段出片失败，点「失败详情」查看原因'
    : !promptDraft.trim() ? '先填写提示词，或点击「生成提示词」'
    : videoModelsReady === false ? '请先在「模型服务」中配置视频模型'
    : '点击「生成视频」，完成后在这里预览'

  const bufferPrompt = useCallback((next: string) => {
    if (promptDraftRef.current !== next) setPromptSaveFailed(false)
    promptDraftRef.current = next
    promptUserEditedRef.current = true
  }, [])
  function changePromptDraft(next: string) {
    bufferPrompt(next)
    setPromptDraft(next)
  }

  async function copyClipPrompt() {
    const text = refsToNames(promptDraft, assets)
    if (!text) return
    try {
      await navigator.clipboard.writeText(text)
      setPromptCopied(true)
    } catch (e) {
      toast.err((e as Error).message || '复制失败')
    }
  }

  /** 保存片段描述（提示词文档）：后端 PATCH 片段就是收这个 prompt */
  async function savePrompt(quiet = false, remove?: ProjectAsset, reviewed?: Clip): Promise<Clip | false> {
    let clip = reviewed || currentClipApi
    if (!clip || promptClipIdRef.current !== clip.id) return false
    if (promptReview && !reviewed) {
      setReviewOpen(true)
      return false
    }
    const clipId = clip.id
    const prompt = promptDraftRef.current
    const stillCurrent = () => promptClipIdRef.current === clipId && promptDraftRef.current === prompt
    // 失焦、自动保存和出片可能同时等上一稿。只让最后一次编辑继续写入。
    while (promptSaveRef.current) {
      const saved = await promptSaveRef.current
      if (!saved || saved.id !== clipId || !stillCurrent()) return false
      clip = saved
    }
    const edited = promptUserEditedRef.current && prompt !== normalizeStoryboardPrompt(clip.prompt || '')
    if (!edited && !remove) {
      promptUserEditedRef.current = false
      storePromptDraft(draftKey)
      return clip
    }
    const url = `/projects/${id}/clips/${clipId}`
    let savedClip = clip
    const pending = (async (): Promise<Clip | false> => {
      setSavingPrompt(true)
      setPromptSaveFailed(false)
      try {
        // 先收下失焦时的最新稿及其新绑定，再从这份列表移除，避免覆盖刚添加的图。
        if (edited) {
          const out = await patch<{ clip: Clip }>(url, { prompt, expected_version: promptBaseVersion.current })
          savedClip = out.clip
          setClipsApi((prev) => prev.map((c) => (c.id === clipId ? out.clip : c)))
          if (promptClipIdRef.current === clipId) promptBaseVersion.current = savedClip.version
          if (stillCurrent()) {
            promptUserEditedRef.current = false
            storePromptDraft(draftKey)
          }
        }
        if (remove && stillCurrent() && savedClip.referenced_asset_ids.includes(remove.id)) {
          const out = await patch<{ clip: Clip }>(url, {
            expected_version: savedClip.version,
            prompt: unlinkClipAsset(savedClip.prompt || '', assets, remove.id),
            referenced_asset_ids: savedClip.referenced_asset_ids.filter(aid => aid !== remove.id),
          })
          savedClip = out.clip
          setClipsApi((prev) => prev.map((c) => (c.id === clipId ? out.clip : c)))
          const rendering = currentClipBusy || out.clip.video_status === 'rendering'
          toast.ok(`已移除参考图「${remove.name}」${rendering ? '，下次出片生效' : '，原素材已保留'}`)
        } else if (!quiet && stillCurrent()) toast.ok('提示词已保存')
        return savedClip
      } catch (e) {
        if (promptClipIdRef.current === clipId && promptUserEditedRef.current) {
          backupPrompt()
          if (e instanceof ApiError && e.status === 409) setPromptReview('conflict')
          else if (stillCurrent()) setPromptSaveFailed(true)
        }
        toast.err(friendlyError(e).text)
        return false
      } finally {
        setSavingPrompt(false)
        promptSaveRef.current = null
      }
    })()
    promptSaveRef.current = pending
    const saved = await pending
    return stillCurrent() && saved
  }

  useEffect(() => {
    if (!promptDirty || savingPrompt || promptSaveFailed || currentPromptBusy || promptReview) return
    const timer = window.setTimeout(() => void savePrompt(true), 800)
    return () => window.clearTimeout(timer)
    // savePrompt 读取的就是这一组状态；单独列 promptDraft 已能保证每次输入重置计时。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [promptDraft, promptDirty, savingPrompt, promptSaveFailed, currentPromptBusy, currentClipApi?.id, promptReview])

  function pickPrompt(latest: Clip, keepLocal: boolean) {
    if (promptClipIdRef.current !== latest.id) return
    setReviewOpen(false)
    setPromptReview(null)
    promptBaseVersion.current = latest.version
    setClipsApi(prev => prev.map(c => c.id === latest.id ? latest : c))
    if (keepLocal && promptDraftRef.current !== normalizeStoryboardPrompt(latest.prompt || '')) {
      void savePrompt(false, undefined, latest)
      return
    }
    promptUserEditedRef.current = false
    promptDraftRef.current = normalizeStoryboardPrompt(latest.prompt || '')
    setPromptDraft(promptDraftRef.current)
    storePromptDraft(draftKey)
  }
  /* 当前分集。这里不能读下面那个 `episodes` 变量（它在本行之后才声明） */
  const curEp = (script?.episodes || []).find((e) => e.id === episodeId) || null
  const referencesById = useMemo(() => new Map(assets.map(asset => [asset.id, asset])), [assets])
  const finderRows = useMemo(() => {
    if (!finder || finder.episode !== episodeId || !epDetail || stage !== 'video') return []
    return clips.flatMap(({ index, fragments }, i) => {
      const clip = clipApiByIndex.get(index)
      const state = clipStates.get(index)
      if (!state || !clip || (clip.episode_id && clip.episode_id !== episodeId)) return []
      return [finderRow(clip, String(i + 1).padStart(2, '0'), fragments, referencesById, state, taskLocks.prompts.has(clip.id))]
    })
  }, [stage, epDetail, episodeId, finder, clips, clipApiByIndex, referencesById, clipStates, taskLocks.prompts])
  const savedChecks = useMemo(() => {
    if (stage !== 'video' || !epDetail || !episodeId) return []
    return clips.flatMap(({ index, fragments }, i) => {
      const clip = clipApiByIndex.get(index)
      if (!clip || (clip.episode_id && clip.episode_id !== episodeId)) return []
      return [checkClip(clip, String(i + 1).padStart(2, '0'), fragments, referencesById,
        curEp?.index, assetRunStates, taskLocks.prompts.has(clip.id))]
    })
  }, [stage, epDetail, episodeId, clips, clipApiByIndex, referencesById, curEp?.index, assetRunStates, taskLocks.prompts])
  // 长集只重算正在输入的这一段，避免每次打字都解析整集英文稿。
  const episodeChecks = useMemo(() => savedChecks.flatMap(saved => {
    const item = promptDirty && currentClip && currentClipApi?.id === saved.clip.id
      ? checkClip({ ...saved.clip, prompt: promptDraft }, saved.number, currentClip.fragments, referencesById,
        curEp?.index, assetRunStates, taskLocks.prompts.has(saved.clip.id))
      : saved
    return item.promptIssue || item.timing.length || item.pictures.length ? [item] : []
  }), [savedChecks, currentClip, currentClipApi?.id, promptDraft, promptDirty, referencesById, curEp?.index, assetRunStates, taskLocks.prompts])
  function clipPreview(asset: ProjectAsset) {
    const { look, voicePlan } = clipLookOf(asset, currentClipApi, curEp?.index)
    return { imageUrl: look?.url || asset.image_url, voice: assetVoiceSource(asset, voices, voicePlan?.voice_key) }
  }
  const promptAssets = useMemo(() => assets.map(asset => {
    const url = clipLookOf(asset, currentClipApi, curEp?.index).look?.url
    return url && url !== asset.image_url ? { ...asset, image_url: url } : asset
  }), [assets, currentClipApi, curEp?.index])

  /* 批量优化分镜的搜索过滤 */
  const pickList = useMemo(() => {
    const q = pickQ.trim().toLowerCase()
    if (!q) return fragments
    return fragments.filter((f) =>
      [f.shot_no, f.prompt, f.body, `镜头 ${f.index}`]
        .filter(Boolean)
        .some((s) => String(s).toLowerCase().includes(q)),
    )
  }, [fragments, pickQ])
  const appliedRef = useRef<string | null>(null)
  /* 「当前打开的是哪一镜」的最新值。自动优化是异步的，请求回来时闭包里的 current
     早已过时 —— 靠它判断「用户还停在这一镜吗」，不然会把正在看的另一镜草稿覆盖掉。 */
  const curFragRef = useRef<string | null>(null)
  curFragRef.current = currentId
  /* 自动续播/键盘切段时把选中的卡片滚进可视区。只动横向 scrollLeft ——
     scrollIntoView 会顺带把整页纵向也滚一下，看片时页面跟着跳很难受。 */
  const stripRef = useRef<HTMLDivElement>(null)
  const appendedFragmentRef = useRef<string | null>(null)
  useLayoutEffect(() => {
    const strip = stripRef.current
    const el = strip?.querySelector<HTMLElement>('.sf-clip.on')
    if (!strip || !el) return
    if (currentId && appendedFragmentRef.current === currentId) {
      appendedFragmentRef.current = null
      strip.scrollTo({ left: strip.scrollWidth, behavior: 'instant' })
      return
    }
    const bounds = strip.getBoundingClientRect()
    const card = el.getBoundingClientRect()
    if (card.left < bounds.left || card.right > bounds.right) {
      // 卡片按中心吸附。窄屏仅滚到边缘时浏览器可能吸回上一段，挡住本段的操作。
      strip.scrollTo({ left: strip.scrollLeft + card.left - bounds.left - (bounds.width - card.width) / 2, behavior: 'instant' })
    }
  }, [currentId])

  /* 底部这排卡片：按住可以直接拖着横向看，不用去够那条细滚动条。
     拖动超过阈值才算「拖」，否则放行给卡片的点击（不然轻轻一动就选不中）。 */
  const stripDrag = useRef<{ x: number; left: number; moved: boolean } | null>(null)
  const stripMoved = useRef(false)
  /* 时间轴片段卡（memo）的回调：引用不变，父组件重渲染时卡片不跟着重绘 */
  const onClipHoverEnter = useEventCallback((clipId: string, clipNumber: number, rect: DOMRect) => {
    if (stripMoved.current) return
    verHover.enter({ clipId, label: `片段${String(clipNumber).padStart(2, '0')}`, rect })
  })
  // 时间轴、播放器和分集切换共用同一次保存。等待期间再次跳转时只执行最后一次。
  const selectionRequest = useRef(0)
  const selectAfterSaving = useEventCallback(async (apply: () => void) => {
    const request = ++selectionRequest.current
    if (pendingShotEdit()) return false
    if (promptSaveFailed) {
      setEpDetail(true)
      if (stage !== 'video') goStage('video')
      toast.warn('提示词尚未保存，请在当前片段重试后再切换')
      return false
    }
    if ((promptUserEditedRef.current || promptSaveRef.current) && !(await savePrompt(true))) return false
    if (request !== selectionRequest.current || activeEpisodeRef.current !== episodeId || !aliveRef.current) return false
    apply()
    return true
  })
  const selectFragment = useEventCallback((fragmentId: string) => {
    void selectAfterSaving(() => setFragId(fragmentId))
  })
  function openEpisodeReel() {
    void selectAfterSaving(() => {
      editorToggle.current?.closest('.sf-clip-split')?.querySelectorAll('video').forEach(video => video.pause())
      setShotReplay(null)
      setReelOpen(true)
    })
  }
  function locateReviewedClip(clipId: string) {
    const group = clips.find(c => clipApiByIndex.get(c.index)?.id === clipId)
    if (!group?.fragments.length) return toast.warn('片段已变动，请重新核对')
    void selectAfterSaving(() => {
      setPickedClipIds([])
      pickAnchorRef.current = null
      setFragId(group.fragments[0].id)
      setVoiceReviewOpen(false)
      setPictureReviewOpen(false)
      setCheckingEpisode(null)
      setFinder(null)
      setReelOpen(false)
    })
  }
  function applyClipSelection(ids: string[]) {
    if (ids.length === 1) return locateReviewedClip(ids[0])
    void selectAfterSaving(() => {
      pickAnchorRef.current = null
      if (ids.length && (!currentClipApi || !ids.includes(currentClipApi.id))) {
        const first = clips.find(c => clipApiByIndex.get(c.index)?.id === ids[0])
        if (first?.fragments.length) setFragId(first.fragments[0].id)
      }
      setPickedClipIds(ids)
      setExpandedEditor(false)
      setFinder(null)
      setCheckingEpisode(null)
    })
  }
  /* 11-24：选片段像文件管理器 —— 单击看这一段（并清掉多选）；Ctrl/⌘ 单击逐个加减；Shift 单击连选 */
  const pickAnchorRef = useRef<number | null>(null)
  const onClipSelect = useEventCallback((clipIndex: number, mods?: { ctrl?: boolean; shift?: boolean }) => {
    if (stripMoved.current) return
    const group = clips[clipIndex]
    const clickedId = group ? clipApiByIndex.get(group.index)?.id : undefined
    const currentIndex = currentClip ? clips.indexOf(currentClip) : -1
    if (mods?.shift && clickedId) {
      const from = pickAnchorRef.current ?? (currentIndex >= 0 ? currentIndex : clipIndex)
      const lo = Math.min(from, clipIndex)
      const hi = Math.max(from, clipIndex)
      const range = clips.slice(lo, hi + 1)
        .map((g) => clipApiByIndex.get(g.index)?.id)
        .filter((x): x is string => !!x)
      const additive = !!mods.ctrl
      setPickedClipIds((prev) => (additive ? Array.from(new Set([...prev, ...range])) : range))
      return
    }
    if (mods?.ctrl && clickedId) {
      pickAnchorRef.current = clipIndex
      const currentApiId = currentClip ? clipApiByIndex.get(currentClip.index)?.id : undefined
      setPickedClipIds((prev) => {
        const base = prev.length ? prev : currentApiId && currentApiId !== clickedId ? [currentApiId] : []
        return base.includes(clickedId) ? base.filter((x) => x !== clickedId) : [...base, clickedId]
      })
      return
    }
    pickAnchorRef.current = clipIndex
    if (pickedClipIds.length) setPickedClipIds([])
    const target = group?.fragments.find((f) => f.video_url) ?? group?.fragments[0]
    if (target) selectFragment(target.id)
  })
  const onClipMenu = useCallback((clipIndex: number, x: number, y: number) => {
    setClipContextMenu({ clipIndex, x, y })
  }, [])
  const onClipTogglePick = useCallback((clipId: string, checked: boolean) => {
    setPickedClipIds((prev) => (checked ? [...prev, clipId] : prev.filter((x) => x !== clipId)))
  }, [])
  /* 11-24：鼠标按住拖 = 框选片段（按住 Ctrl/Shift 拖是追加）；横向看用滚轮 / 触控板，框到两端会自动滚。
     触屏仍是拖动滚动。 */
  const marqueeRef = useRef<{ x: number; y: number; additive: boolean; base: string[]; moved: boolean; last: string } | null>(null)
  const [marquee, setMarquee] = useState<{ left: number; top: number; width: number; height: number } | null>(null)
  function stripDown(e: React.PointerEvent<HTMLDivElement>) {
    stripMoved.current = false
    if (e.pointerType === 'mouse') {
      if (e.button !== 0) return
      const strip = e.currentTarget
      const r = strip.getBoundingClientRect()
      marqueeRef.current = {
        x: e.clientX - r.left + strip.scrollLeft, y: e.clientY - r.top,
        additive: e.ctrlKey || e.metaKey || e.shiftKey, base: pickedClipIds, moved: false, last: pickedClipIds.join(','),
      }
      return
    }
    stripDrag.current = { x: e.clientX, left: e.currentTarget.scrollLeft, moved: false }
  }
  function stripMove(e: React.PointerEvent<HTMLDivElement>) {
    const m = marqueeRef.current
    if (m) {
      const strip = e.currentTarget
      const r = strip.getBoundingClientRect()
      const x0 = e.clientX - r.left + strip.scrollLeft
      const y0 = e.clientY - r.top
      if (!m.moved) {
        if (Math.abs(x0 - m.x) < 6 && Math.abs(y0 - m.y) < 6) return
        m.moved = true
        strip.classList.add('marqueeing')
        try {
          strip.setPointerCapture(e.pointerId)
        } catch {
          /* 捕获失败也能框 */
        }
      }
      if (e.clientX < r.left + 36) strip.scrollLeft -= 16
      else if (e.clientX > r.right - 36) strip.scrollLeft += 16
      const x = Math.max(0, Math.min(strip.scrollWidth, e.clientX - r.left + strip.scrollLeft))
      const y = Math.max(0, Math.min(r.height, y0))
      const left = Math.min(m.x, x)
      const right = Math.max(m.x, x)
      const top = Math.min(m.y, y)
      const bottom = Math.max(m.y, y)
      setMarquee({ left, top, width: right - left, height: bottom - top })
      const hits: string[] = []
      strip.querySelectorAll<HTMLElement>('.sf-clip-slot[data-clip-id]').forEach((slot) => {
        const b = slot.getBoundingClientRect()
        const sl = b.left - r.left + strip.scrollLeft
        const st = b.top - r.top
        if (sl + b.width > left && sl < right && st + b.height > top && st < bottom && slot.dataset.clipId) {
          hits.push(slot.dataset.clipId)
        }
      })
      const next = m.additive ? Array.from(new Set([...m.base, ...hits])) : hits
      const key = next.join(',')
      if (key !== m.last) {
        m.last = key
        setPickedClipIds(next)
      }
      return
    }
    const d = stripDrag.current
    if (!d) return
    const dx = e.clientX - d.x
    if (!d.moved) {
      if (Math.abs(dx) < 5) return
      d.moved = true
      e.currentTarget.classList.add('dragging')
      try {
        e.currentTarget.setPointerCapture(e.pointerId)
      } catch {
        /* 捕获失败也能拖 */
      }
    }
    e.currentTarget.scrollLeft = d.left - dx
  }
  function stripUp(e: React.PointerEvent<HTMLDivElement>) {
    const m = marqueeRef.current
    if (m) {
      marqueeRef.current = null
      if (!m.moved) return
      stripMoved.current = true
      /* 只挡住松手后紧跟的那一下 click；之后马上放开，免得悬停版本浮层也被挡着 */
      window.setTimeout(() => { stripMoved.current = false }, 0)
      e.currentTarget.classList.remove('marqueeing')
      try {
        e.currentTarget.releasePointerCapture(e.pointerId)
      } catch {
        /* 没捕获成功就没什么可放的 */
      }
      setMarquee(null)
      return
    }
    const d = stripDrag.current
    stripDrag.current = null
    if (!d?.moved) return
    stripMoved.current = true
    e.currentTarget.classList.remove('dragging')
    try {
      e.currentTarget.releasePointerCapture(e.pointerId)
    } catch {
      /* 没捕获成功就没什么可放的 */
    }
  }
  useEffect(() => {
    if (!current) {
      setDraft({})
      appliedRef.current = null
      return
    }
    if (appliedRef.current === current.id) return
    appliedRef.current = current.id
    setDraft({
      /* 一镜只留「类型 + 正文」：正文是整段剧本原文，说话人写在里面 */
      kind: current.kind || '',
      body: current.body || '',
      /* 每镜两条提示词：frame_prompt 喂图模型出首帧、video_prompt 喂视频模型出片。
         老数据只有 prompt（= 视频提示词的旧名字），后端会兜底，这里也兜一层。 */
      frame_prompt: current.frame_prompt || '',
      prompt: current.video_prompt || current.prompt || '',
    })
  }, [current])

  /* ---------------- 动作 ---------------- */
  const pendingRequests = useRef(new Set<string>())
  /* 正在提交的动作（POST 发出到任务出现在列表里之前）。以前这段时间按钮文案不变、还能再点，看着像没反应 */
  const [startingPaths, setStartingPaths] = useState<string[]>([])
  const isStarting = (suffix: string) => startingPaths.some((path) => path.endsWith(suffix))
  async function run(path: string, body: unknown, okText: string, requestKey = `${path}:${JSON.stringify(body)}`,
    onError?: (e: unknown) => void | Promise<void>) {
    if (pendingRequests.current.has(requestKey)) return null
    pendingRequests.current.add(requestKey)
    setStartingPaths((prev) => [...prev, path])
    try {
      // 提示词格式由后台读取已保存的视频模型决定。
      if (path.endsWith('/clips/prompts') && !await videoModelSaved()) {
        await onError?.(new Error('视频模型已变化，请确认模型后再提交'))
        return null
      }
      const out = await post<{ task: Task }>(path, body)
      toast.push(okText)
      void taskReloadRef.current?.(out.task)
      return out.task
    } catch (e) {
      if (e instanceof ApiError && !e.status) void taskReloadRef.current?.()
      if (onError) await onError(e)
      else toastErr('没能开始这一步', e)
      return null
    } finally {
      pendingRequests.current.delete(requestKey)
      setStartingPaths((prev) => {
        const at = prev.indexOf(path)
        return at < 0 ? prev : [...prev.slice(0, at), ...prev.slice(at + 1)]
      })
    }
  }

  /** 上传和拖入共用；只接纳当前项目最近一次导入的结果。 */
  async function readScriptFile(file: File) {
    const seq = ++scriptImportSeq.current
    if (rawText.trim()) {
      const yes = await ask.confirm({
        title: '用这个文件替换原文框里的内容？',
        body: '原文框里已经有内容了，读进来的剧本会整段替换掉它。',
        okText: '替换',
        danger: true,
      })
      if (!yes || seq !== scriptImportSeq.current) return
    }
    try {
      /* 和首页上传区同一套解析：TXT / DOCX / PDF 都在浏览器里读 */
      const out = await parseScriptFile(file)
      if (seq !== scriptImportSeq.current) return
      setRawText(out.text)
      setEntryPick('paste')
      if (out.chars > SCRIPT_CHAR_LIMIT) {
        toast.warn(`已读入 ${file.name}（${out.chars.toLocaleString()} 字），超过单次分析上限 ${SCRIPT_CHAR_LIMIT.toLocaleString()} 字，请先保留前面一部分，后面的分析完再继续导入`)
      } else {
        toast.ok(`已读入 ${file.name}（${out.chars.toLocaleString()} 字），确认没问题再点「开始分析」`)
      }
    } catch (err) {
      if (seq !== scriptImportSeq.current) return
      toast.err(friendlyError(err).text)
    }
  }

  function loadScriptFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (file) void readScriptFile(file)
  }

  /** 一句话想法 → 模型写一份故事稿，填进原文框（原文非空时先问一句，别盖掉人家写的） */
  async function ideate(auto = false) {
    if (ideaBusy) return
    if (ideaError) {
      if (!auto) toast.warn(ideaError)
      return
    }
    if (!auto && rawText.trim() && rawText.trim() !== idea.trim()) {
      const yes = await ask.confirm({
        title: '用新故事替换原文框里现在的内容？',
        body: '原文框里已经有内容了，生成的故事会把它整段替换掉（页面上的分析结果不受影响）。',
        okText: '替换',
        danger: true,
      })
      if (!yes) return
    }
    if (!id || loadedProjectIdRef.current !== id || ideateInflight.has(id)) return
    const projectId = id
    const ctrl = new AbortController()
    const startedAt = Date.now()
    setIdeaBusy(true)
    setIdeaStartedAt(startedAt)
    /* 重新写：上次的半截稿不再显示（后端在这次结束时会覆盖或清掉它） */
    setIdeaPartial(null)
    const live = new IdeateLive()
    const current = () => aliveRef.current && loadedProjectIdRef.current === projectId && !ctrl.signal.aborted
    const unsubscribe = live.subscribe((snap) => {
      if (current()) setIdeaLive(snap)
    })
    const promise = ideateStory(
      projectId,
      { idea: idea.trim(), model_str: textModel || undefined },
      { signal: ctrl.signal, live },
    )
    ideateInflight.set(projectId, { idea, startedAt, ctrl, promise, live })
    try {
      const out = await promise
      if (out.status === 'done' && !ctrl.signal.aborted) {
        /* 写好的故事稿存进项目：刷新页面、切走再回来都还在（分析前一直以它预填原文框）。
           页面已经切走也要存，回来时由下面的「接着等」那段填进原文框 */
        const write = writeDraft(projectId, out.text, true)
        if (!current()) return
        watchDraft(write)
        setRawText(out.text)
        setEntryPick('paste')
        setIdeaLive(null)
        setProject((cur) =>
          cur ? { ...cur, config: { ...(cur.config || {}), story_draft: out.text, seed_ideated: true } } : cur,
        )
        toast.ok(auto ? 'AI 已按你的想法写好故事稿，确认没问题点「开始分析」' : '已写进原文框，确认没问题再点「开始分析」')
      } else if (out.status === 'error' && current()) {
        /* 写到一半断了：已写出的部分留在进度框里，可以「填进原文框」或「重试」 */
        toast.err(ideateErrorToast(out))
      }
    } catch (e) {
      if (current()) {
        setIdeaLive(null)
        toastErr(auto ? '没能自动把想法写成故事稿' : '「帮我写故事」没有成功', e)
      }
    } finally {
      unsubscribe()
      if (ideateInflight.get(projectId)?.promise === promise) ideateInflight.delete(projectId)
      if (current()) {
        setIdeaBusy(false)
        setIdeaStartedAt(null)
      }
    }
  }

  /** 停止「帮我写故事」：断开连接，后端随之取消对模型的请求；原文框不动，已写出的部分留在进度框里可以「填进原文框」。
      后端还没重启（走的同步接口）时只能不再等结果，那一次模型会照常写完。 */
  function stopIdeate() {
    const job = id ? ideateInflight.get(id) : undefined
    if (!job) return
    job.ctrl.abort()
    ideateInflight.delete(id!)
    setIdeaBusy(false)
    setIdeaStartedAt(null)
    const snap = job.live.snap
    setIdeaLive(snap.text ? { ...snap, status: 'stopped', thinking: false } : null)
    if (!snap.streamed) toast.push('已停止等待，原文框没动（后端还没重启，这一次模型那边会照常写完）')
    else toast.push(snap.text ? '已停止，模型也停下了；写出的部分留在下面，可以「填进原文框」' : '已停止，模型也停下了，原文框没动')
  }

  /** 把停止 / 中断前写出的部分填进原文框，接着手动改 */
  function adoptIdeaPartial(text: string) {
    setRawText(text)
    setEntryPick('paste')
    setIdeaLive(null)
    setIdeaPartial(null)
    /* 采用和清除残稿同一次提交，保存失败仍有备份。 */
    if (id && !scriptAnalyzed) watchDraft(writeDraft(id, text, true))
    toast.ok('已填进原文框，可以接着改；确认没问题再点「开始分析」')
  }

  /** 清掉后端存的半截稿（config.story_draft_partial），本地 project.config 同步去掉这个键 */
  function dropServerPartial(projectId: string) {
    setProject((cur) => {
      if (!cur || cur.id !== projectId || !cur.config || !('story_draft_partial' in cur.config)) return cur
      const config: Record<string, unknown> = { ...cur.config }
      delete config.story_draft_partial
      return { ...cur, config }
    })
    return discardStoryPartial(projectId)
  }

  /** 进度框里的「丢弃」：不要这份没写完的稿了 */
  function discardIdeaPartial() {
    if (!id) return
    setIdeaLive(null)
    setIdeaPartial(null)
    dropServerPartial(id).then(
      () => toast.push('已丢弃这份没写完的故事稿'),
      (e) => toastErr('丢弃没成功，下次打开还会看到它', e),
    )
  }

  /* 切走再回来时「帮我写故事」还没写完：接着显示进度，写完填进原文框（存项目那一步由发起的那次负责） */
  useEffect(() => {
    const job = id ? ideateInflight.get(id) : undefined
    if (!job) return
    let live = true
    setIdea(job.idea)
    setIdeaBusy(true)
    setIdeaStartedAt(job.startedAt)
    const unsubscribe = job.live.subscribe((snap) => {
      if (live) setIdeaLive(snap)
    })
    job.promise.then(
      (out) => {
        if (!live || job.ctrl.signal.aborted) return
        if (out.status !== 'done') {
          if (out.status === 'error') toast.err(ideateErrorToast(out))
          return
        }
        const write = draftWrites.get(id)
        if (write) watchDraft(write)
        setRawText(out.text)
        setIdeaLive(null)
        setEntryPick('paste')
        setProject((cur) =>
          cur ? { ...cur, config: { ...(cur.config || {}), story_draft: out.text, seed_ideated: true } } : cur,
        )
        toast.ok('故事稿写好了，已填进原文框，确认没问题再点「开始分析」')
      },
      () => undefined,
    ).finally(() => {
      if (!live || job.ctrl.signal.aborted) return
      setIdeaBusy(false)
      setIdeaStartedAt(null)
    })
    return () => {
      live = false
      unsubscribe()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id])

  /* 首页「AI创作 → 开始创作」：进来后自动按想法写一次故事稿（只写一次，失败了可以手动点「帮我写故事」） */
  const autoIdeateRef = useRef('')
  useEffect(() => {
    if (!project || project.id !== id || !script || autoIdeateRef.current === project.id) return
    // 首次载入时决定是否自动写，丢弃残稿或稍后编辑想法都不应重新触发。
    autoIdeateRef.current = project.id
    const c = (project.config || {}) as Record<string, unknown>
    if (c.seed_kind !== 'ai' || c.seed_ideated || typeof c.story_draft === 'string' || storyPartialOf(c)) return
    if (script.raw_text || script.episodes.length || !idea.trim() || ideaBusy || draftWriteRef.current) return
    void ideate(true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, project, script])

  /* 分析前，原文框内容停笔 1.2 秒自动存成项目草稿（config.story_draft）。
     以前只在内存里：粘了一大段剧本、分析失败或误刷新，整段就没了。 */
  const scriptAnalyzed = !!script?.summary && Object.keys(script.summary).length > 0
  function watchDraft(write: DraftWrite) {
    draftWriteRef.current = write
    setDraftState('saving')
    void write.saved.then((ok) => {
      if (!aliveRef.current || draftWriteRef.current !== write) return
      if (ok) {
        draftSavedRef.current = write.text
        draftWriteRef.current = null
      } else if (draftWrites.get(id) === write) draftWrites.delete(id)
      setDraftState(ok ? 'saved' : 'error')
    })
  }
  function saveDraft() {
    if (!id || project?.id !== id || !script || scriptAnalyzed || draftWrites.has(id)) return
    const retry = draftWriteRef.current
    if (rawText === draftSavedRef.current && !retry?.finishIdea) return
    watchDraft(writeDraft(id, rawText, retry?.finishIdea))
  }
  // 路由切换会取消防抖计时器，离开时把还没提交的最后一次编辑排在已有写入之后。
  const flushDraft = useEventCallback(() => {
    if (!script || scriptAnalyzed || project?.id !== id) return
    const pending = draftWriteRef.current
    if (rawText === (pending?.text ?? draftSavedRef.current) && draftState !== 'error') return
    if (rawText === draftSavedRef.current && !pending?.finishIdea && !draftWrites.has(id)) return
    const write = writeDraft(id, rawText, pending?.finishIdea)
    void write.saved.then(ok => {
      if (!ok) toast.err(`「${project.title || '未命名项目'}」离开前的编辑未能保存`)
    })
  })
  useLayoutEffect(() => () => flushDraft(), [id, flushDraft])
  useEffect(() => {
    if (!project || !script || scriptAnalyzed || project.id !== id) return
    if (rawText === (draftWriteRef.current?.text ?? draftSavedRef.current)) return
    let superseded = false
    const timer = window.setTimeout(async () => {
      if (draftWriteRef.current) await draftWriteRef.current.saved
      if (!superseded) void saveDraft()
    }, 1200)
    return () => {
      superseded = true
      window.clearTimeout(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rawText, project?.id, !!script, scriptAnalyzed])
  const draftDirty = !!script && !scriptAnalyzed && (rawText !== draftSavedRef.current || !!draftWriteRef.current?.finishIdea)
  const draftFailed = draftDirty && draftState === 'error'
  async function saveDraftBeforeLeave() {
    let pending = draftWriteRef.current
    if (pending?.text !== rawText || draftFailed) {
      pending = writeDraft(id, rawText, pending?.finishIdea)
      watchDraft(pending)
    }
    return pending.saved
  }
  useDesktopClose(async () => {
    if (storyEditDirty || pendingShotEdit()) return false
    if (saveAssetBeforeLeave.current && !await saveAssetBeforeLeave.current()) return false
    if ((draftDirty || draftState === 'saving') && !await saveDraftBeforeLeave()) return false
    return !promptDirty || Boolean(await savePrompt(true))
  })
  async function goBack() {
    if (leaving || pendingShotEdit() || !(await confirmDiscardStoryEdits())) return
    setLeaving(true)
    try {
      if (saveAssetBeforeLeave.current && !await saveAssetBeforeLeave.current()) return
      // 返回列表时由 flushDraft 接续保存。画布需要立即读回新稿，已知失败也要在这里重试。
      if (draftFailed || (backToCanvas && (draftDirty || draftState === 'saving'))) {
        if (!await saveDraftBeforeLeave()) {
          toast.err('剧本草稿还没保存成功，请重试后再返回')
          return
        }
      }
      if (!aliveRef.current) return
      if (backToCanvas) await openCanvas()
      else if (!promptDirty || await savePrompt(true)) nav('/projects')
    } finally {
      setLeaving(false)
    }
  }
  /* 关页 / 刷新前提醒：分集、人物小传、片段提示词有改动没保存，或原文草稿还没来得及存 */
  const leaveGuard = storyEditDirty || promptDirty || draftDirty || draftState === 'saving'
  useEffect(() => {
    if (!leaveGuard) return
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [leaveGuard])

  /** 把这一整块当拖拽落点：文件拖进来直接读，别让浏览器自己打开它 */
  const dropProps = {
    onInput: () => { scriptImportSeq.current += 1 },
    onDragOver: (e: React.DragEvent) => {
      e.preventDefault()
      setDragOver(true)
    },
    onDragEnter: (e: React.DragEvent) => {
      e.preventDefault()
      setDragOver(true)
    },
    onDragLeave: () => setDragOver(false),
    onDrop: (e: React.DragEvent) => {
      e.preventDefault()
      setDragOver(false)
      const file = e.dataTransfer?.files?.[0]
      if (file) void readScriptFile(file)
    },
  }

  /** 开始 / 重新分析。已有分析结果时先确认：重新分析会重建分集，覆盖已有的人物和分集数据 */
  const analysisPath = `/projects/${id}/analyze`
  const analysisSubmitting = startingPaths.includes(analysisPath)
  const analysisControlsBusy = analysisSubmitting || liveCount > 0
  const analyze = async (confirmed = false) => {
    if (pendingRequests.current.has(analysisPath)) return null
    if (countError) {
      toast.warn(countError)
      return null
    }
    if (scriptAnalyzed && !confirmed && !(await ask.confirm({
      title: '重新分析整部剧本？',
      body: '会按原文重新拆分集和人物小传，已有的分集、分镜会被替换（已生成的素材图按名字保留），并重新调用文本模型（消耗文本额度）。只想接着导入后面的内容，请用「继续导入下一部分」。',
      okText: '重新分析',
      danger: true,
    }))) return null
    return run(
      analysisPath,
      {
        raw_text: rawText || null,
        model_str: textModel || undefined,
        // 留空 = 交给模型按剧情量判断集数（长篇小说会拆出足够多的集）
        episode_count: targetEpisodes,
      },
      '剧本分析已开始',
      analysisPath,
    )
  }

  /* 剧本形式：对白 / 旁白（后端按 config.script_mode 追加旁白规则） */
  const scriptMode = cfg.script_mode === 'narration' ? 'narration' : 'dialogue'
  async function toggleScriptMode() {
    const next = scriptMode === 'narration' ? 'dialogue' : 'narration'
    const label = next === 'narration' ? '旁白剧本' : '对白剧本'
    setModeBusy(true)
    try {
      await patch(`/projects/${id}`, { config: { script_mode: next } })
      setProject((cur) =>
        cur ? { ...cur, config: { ...(cur.config || {}), script_mode: next } } : cur,
      )
    } catch (e) {
      toast.err(friendlyError(e).text)
      return
    } finally {
      setModeBusy(false)
    }
    /* 12-09：以前点「重新分析」后 analyze() 还会再问一次，合成这一个框 */
    const yes = await ask.confirm({
      title: `已切换为${label}，现在重新分析吗？`,
      body: '分集剧本会按新形式重写，覆盖现有的分集和分镜（已生成的素材图按名字保留），消耗文本额度。',
      okText: '重新分析',
      danger: true,
    })
    if (yes) void analyze(true)
    else toast.ok(`已切换为${label}，下次分析时生效`)
  }

  /** 下载剧本：所有分集正文拼成一个 txt；资产引用 token 只留名字 */
  function downloadScript() {
    const eps = script?.episodes || []
    if (!eps.length) return
    const clean = (t: string) =>
      t.replace(/\[creative-asset:[0-9a-fA-F-]{6,}\]/g, '').replace(/\*\*(.+?)\*\*/g, '$1')
    const text = eps
      .map((e) => `第 ${e.index} 集 · ${e.title || ''}\n\n${clean(e.script_text || '')}`)
      .join('\n\n\n')
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }))
    const a = document.createElement('a')
    a.href = url
    a.download = `${project?.title || '剧本'}.txt`
    document.body.appendChild(a)
    a.click()
    a.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 2000)
  }

  function extraLookNotice(targets: ProjectAsset[]) {
    let extra = 0
    for (const a of targets) {
      if (a.kind !== 'character' || !a.look_plans || a.look_plans.length < 2) continue
      const missing = a.look_plans.filter(plan => !a.looks?.some(look => look.id === plan.look_id))
      // 第一套未出图的形象用作主图，其余才是额外请求。
      extra += Math.max(0, missing.length - 1)
    }
    return extra ? `另有 ${extra} 套角色形象待补，预计生成 ${targets.length + extra} 张图。` : ''
  }

  /* 出图要花额度：点下去先确认一次（对齐「重新出片」的二次确认）。 */
  const extractAll = async (kind?: string) => {
    const scope = kind ? KIND_LABELS[kind] || '素材' : '全部素材'
    const pending = assets.filter((a) => (!kind || a.kind === kind) && !a.image_url?.trim())
    const todo = pending.length
    const local = kind === 'character' && useSheet
    if (local && pending.some(a => a.ref_urls?.length)) {
      toast.push('待生成角色中有参考图，请切换支持参考图的模型')
      return
    }
    const yes = await ask.confirm({
      title: todo ? `生成 ${todo} 个还没有形象图的${kind ? scope : '素材'}？` : `一键生成${scope}？`,
      body: (local ? `使用本地 Krea2 生成 ${sheetSize} 近景和三视图，保留已有图片。` : `使用「${imageName}」生成还没出图或失败的${kind ? scope : '素材'}，保留已有图片。每张消耗一次出图额度，过程中可停止。`) + extraLookNotice(pending),
      okText: '开始生成',
    })
    if (!yes) return
    const qs = new URLSearchParams()
    if (kind) qs.set('kind', kind)
    if (local) {
      qs.set('model_str', SHEET_MODEL)
      qs.set('size', sheetSize)
    } else if (imageModel) qs.set('model_str', imageModel)
    const q = qs.toString()
    return run(
      `/projects/${id}/assets/generate-all${q ? `?${q}` : ''}`,
      undefined,
      kind ? `已开始生成${scope}资源` : '已开始生成全部资源',
    )
  }


  /* 单张重出：已有图时会替换原图，先确认；第一次出图（还没有图）直接开始，不弹确认 */
  const regenerateAsset = async (a: ProjectAsset) => {
    const local = a.kind === 'character' && useSheet
    if (local && a.ref_urls?.length) {
      toast.push('此角色有参考图，请切换支持参考图的模型')
      return
    }
    if (a.image_url) {
      const yes = await ask.confirm({
        title: `重新生成「${a.name}」？`,
        body: local ? `将用本地 Krea2 生成 ${sheetSize} 角色设定板并替换当前图片。` : `将用「${imageName}」按提示词重新生成并替换当前图片，消耗一次出图额度。`,
        okText: '重新生成',
        danger: true,
      })
      if (!yes) return
    }
    const q = local
      ? `?model_str=${encodeURIComponent(SHEET_MODEL)}&size=${sheetSize}`
      : imageModel ? `?model_str=${encodeURIComponent(imageModel)}` : ''
    return run(
      `/projects/${id}/assets/${a.id}/generate${q}`,
      undefined,
      a.image_url ? `已开始重新生成「${a.name}」` : `已开始生成「${a.name}」`,
    )
  }


  /** 卡片上的「上传」：直接把图片设成这个素材的形象图（同详情里的上传） */
  async function uploadAssetImage(a: ProjectAsset, file: File) {
    if (uploadingAssetId) return
    setUploadingAssetId(a.id)
    try {
      const form = new FormData()
      form.append('file', file)
      const up = await post<{ asset: { cdn_url?: string | null; url: string } }>('/assets/upload', form)
      const url = up.asset.cdn_url || up.asset.url
      const out = await patch<{ asset: ProjectAsset }>(`/projects/${id}/assets/${a.id}`, {
        image_url: url,
        ref_urls: [url],
      })
      setAssets((prev) => prev.map((x) => (x.id === a.id ? out.asset : x)))
      setSelAssetId(a.id)
      toast.ok(`已上传「${a.name}」的形象图`)
    } catch (e) {
      toast.err(`上传「${a.name}」的图片失败：${(e as Error).message || '请检查网络后重试'}`)
    } finally {
      setUploadingAssetId(null)
    }
  }

  /** 把多张图片一起拖到「上传角色 / 场景 / 道具」卡上：每张图建一个素材，文件名当名字 */
  async function bulkCreateAssets(files: File[], kind: (typeof KINDS)[number]['key']) {
    const images = files.filter((f) => f.type.startsWith('image/'))
    if (!images.length) {
      toast.err('只能拖入图片文件（jpg / png / webp）')
      return
    }
    if (assetImport) return
    setAssetImport({ done: 0, total: images.length })
    let ok = 0
    const failed: string[] = []
    for (const file of images) {
      const name = file.name.replace(/\.[^.]+$/, '').trim().slice(0, 40) || `${KIND_LABELS[kind]}${ok + 1}`
      try {
        const form = new FormData()
        form.append('file', file)
        const up = await post<{ asset: { cdn_url?: string | null; url: string } }>('/assets/upload', form)
        const url = up.asset.cdn_url || up.asset.url
        const created = await post<{ asset: ProjectAsset }>(`/projects/${id}/assets`, { kind, name, description: null })
        const out = await patch<{ asset: ProjectAsset }>(`/projects/${id}/assets/${created.asset.id}`, {
          image_url: url,
          ref_urls: [url],
        })
        setAssets((prev) => [...prev, out.asset])
        ok += 1
      } catch {
        failed.push(name)
      }
      setAssetImport({ done: ok + failed.length, total: images.length })
    }
    setAssetImport(null)
    if (ok) toast.ok(`已导入 ${ok} 个${KIND_LABELS[kind]}，名字取自文件名，可在右侧改`)
    if (failed.length) toast.err(`${failed.length} 张没导入成功（${failed.slice(0, 3).join('、')}${failed.length > 3 ? ' 等' : ''}），请检查网络后重新拖入这几张`)
  }

  /** 停止正在跑的素材出图：已经出好的保留，没开始的取消 */
  async function stopAssetRun() {
    const tasks = liveTasks.filter((t) => t.task_type === 'extract_assets')
    /* 12-09：停止不花钱、出好的图保留、随时能继续，不再弹确认 */
    if (!tasks.length || stoppingAssets) return
    setStoppingAssets(true)
    try {
      await Promise.all(tasks.map((t) => taskCancelRef.current?.(t.id)))
      toast.ok('已停止，未生成的素材可以稍后继续')
      await taskReloadRef.current?.()
    } catch (e) {
      toast.err(`停止失败：${(e as Error).message || '请稍后再试'}`)
    } finally {
      setStoppingAssets(false)
    }
  }

  /** 停止一个后台文本任务（剧本分析 / 拆分镜 / 写提示词 / 一键成片）：直接停（12-09 去掉确认框：停止不额外花钱、
      已保存的内容不受影响、随时能重新开始），停止中不能再点 */
  async function stopTask(task: Task, what: string, extra = '') {
    if (stoppingTaskIds.includes(task.id)) return
    setStoppingTaskIds((prev) => [...prev, task.id])
    try {
      await taskCancelRef.current?.(task.id)
      toast.ok(`已停止${what}${extra ? `。${extra.replace(/[。\s]+$/, '')}` : ''}`)
      await taskReloadRef.current?.()
    } catch (e) {
      toastErr(`没能停止${what}`, e)
    } finally {
      setStoppingTaskIds((prev) => prev.filter((x) => x !== task.id))
    }
  }

  /** 素材还没出齐就去分镜：提醒会缺参考图，可以选「先全部生成」或「继续」 */
  async function goNextFromAssets() {
    const missing = assets.filter((a) => !a.image_url)
    if (!missing.length) {
      void goStage('next')
      return
    }
    /* 12-09：不花钱、之后能补，不再拦一个确认框；直接往下走，提示条带「回去补图」 */
    const busyCount = missing.filter((a) => assetRunStates.has(a.id) || a.status === 'generating').length
    void goStage('next')
    toast.warn(
      `还有 ${missing.length} 个素材没有形象图${busyCount ? `（${busyCount} 个正在生成）` : ''}，出片时会缺参考图`,
      { ms: 8000, action: { label: '回去补图', onClick: () => void goStage('assets') } },
    )
  }

  async function regeneratePicked(updateVisible = false) {
    const targets = updateVisible ? shAssetVisible.filter(staleAsset) : visiblePicked
    const ids = targets.map((a) => a.id)
    const local = useSheet && targets.every(a => a.kind === 'character')
    if (local && targets.some(a => a.ref_urls?.length)) {
      toast.push('选中角色中有参考图，请切换支持参考图的模型')
      return
    }
    if (!ids.length) return
    const names = targets.slice(0, 5).map(a => a.name).join('、') + (ids.length > 5 ? ' 等' : '')
    const yes = await ask.confirm({
      title: updateVisible ? `更新当前筛选的 ${ids.length} 张素材图？` : `重新生成选中的 ${ids.length} 个素材？`,
      body: names + '\n' + (local ? `将用本地 Krea2 生成 ${sheetSize} 角色设定板并替换已选图片。` : `将用「${imageName}」重新生成并替换已选图片，每张消耗一次出图额度。`) + extraLookNotice(targets),
      okText: '开始生成',
      danger: true,
    })
    if (!yes) return
    const task = await run(
      `/projects/${id}/assets/regenerate`,
      local
        ? { asset_ids: ids, model_str: SHEET_MODEL, size: sheetSize }
        : { asset_ids: ids, model_str: imageModel || undefined },
      `已开始生成 ${ids.length} 个素材`,
    )
    if (task) {
      setAssetPickMode(false)
      setAssetPicked([])
    }
  }

  /* q1125j：这一集上次拆到一半留下的断点（后端 config.storyboard_checkpoints）。
     有能接着用的就在「生成分镜」旁显示「从头拆」勾选；默认不勾 = 接着拆。换集 / 拆镜任务开始或结束时重查一次，勾选复位。 */
  const [sbCkpt, setSbCkpt] = useState<{ episodeId: string; done: number; total: number } | null>(null)
  const [sbFromScratch, setSbFromScratch] = useState(false)
  const sbStructureBusy = taskLocks.structure
  useEffect(() => {
    setSbFromScratch(false)
    if (!episodeId || stage !== 'video') {
      setSbCkpt(null)
      return
    }
    let stop = false
    get<{ available?: boolean; done?: number; total?: number }>(`/projects/${id}/episodes/${episodeId}/storyboard-checkpoint`)
      .then((out) => {
        if (stop) return
        setSbCkpt(out?.available ? { episodeId, done: Number(out.done) || 0, total: Number(out.total) || 0 } : null)
      })
      /* 后端还没重启（旧版没有这个接口，404）或网络失败：当作没有断点，不显示勾选 */
      .catch(() => { if (!stop) setSbCkpt(null) })
    return () => { stop = true }
  }, [id, episodeId, stage, sbStructureBusy, fragments.length])
  const sbCkptHere = sbCkpt && sbCkpt.episodeId === episodeId && sbCkpt.done > 0 ? sbCkpt : null

  /* 11-27：拆分镜按视频模型决定拆法，没选视频模型就拆、之后换模型要重拆。
     12-09：不再单独弹框（以前和「重新生成分镜」「一次拆 N 集」连弹两次），改成并进那一个确认框里的一句话。 */
  function splitModelNote(epIds: string[]): string {
    if (sbH3Target) return ''
    const missing = epIds.filter((eid) => !String(episodeVideoModels[eid] || videoModel || '').trim())
    if (!missing.length) return ''
    return epIds.length > 1 ? `其中 ${missing.length} 集还没选视频模型，之后换模型可能要重拆。` : '还没选视频模型，之后换模型可能要重拆。'
  }

  async function confirmSplitWithoutVideoModel(epIds: string[]): Promise<boolean> {
    const note = splitModelNote(epIds)
    if (!note) return true
    return ask.confirm({ title: '还没选视频模型', body: note, okText: '仍然拆', cancelText: '先去选' })
  }

  /* 只拆镜不出片：按这一集的剧本正文生成分镜列表，先看再决定出不出片。 */
  const generateStoryboard = async () => {
    if (!episodeId) {
      toast.warn('先选择一个分集')
      return
    }
    /* q1125j：勾了「从头拆」才带 from_scratch；没勾（默认）后端有断点就接着拆 */
    const fromScratch = !!sbCkptHere && sbFromScratch
    // 已经有分镜 = 重生成：先把「会覆盖」说清楚再发（没选视频模型的提醒并进这个框，不再单独弹）
    const remake = fragments.length > 0
    if (!remake && (!(await confirmSplitWithoutVideoModel([episodeId])) || activeEpisodeRef.current !== episodeId)) return
    if (remake) {
      const modelNote = splitModelNote([episodeId])
      const yes = await ask.confirm({
        title: '重新生成这一集的分镜？',
        body: (() => {
          const rendered = clipsApi.filter((clip) => clip.video_url).length
          const prompted = clipsApi.filter((clip) => clip.prompt?.trim()).length
          /* 12-09：正文只留会丢什么、花不花钱 */
          return `会清掉现有的 ${fragments.length} 个镜头` +
            (prompted ? `、${prompted} 段提示词` : '') +
            (rendered ? `和 ${rendered} 段成片的关联（视频文件仍在素材库）` : '') +
            '，不能恢复。' +
            (hasShotMarks(script?.episodes.find((e) => e.id === episodeId)?.script_text)
              ? '剧本里有分镜标记，直接切分，不花钱。'
              : '消耗文本额度。') +
            (modelNote ? `\n${modelNote}` : '') +
            (sbCkptHere
              ? fromScratch
                ? `\n\n已勾「从头拆」：上次拆到一半保留的 ${sbCkptHere.done} 段也会丢掉，整集从头重拆。`
                : `\n\n上次拆到一半保留了 ${sbCkptHere.done} 段，这次会接着拆没拆完的段；要整集重拆，先勾上旁边的「从头拆」。`
              : '')
        })(),
        okText: '重新生成',
        danger: true,
      })
      if (!yes || activeEpisodeRef.current !== episodeId) return
    }
    if (!await videoModelSaved() || activeEpisodeRef.current !== episodeId) return
    const task = await run(
      `/projects/${id}/episodes/${episodeId}/storyboard`,
      { model_str: textModel || undefined, force: remake, ...(fromScratch ? { from_scratch: true } : {}) },
      remake ? '正在重新生成分镜' : fromScratch ? '分镜生成已开始（整集从头拆）' : sbCkptHere ? `分镜生成已开始（接着上次已拆好的 ${sbCkptHere.done} 段）` : '分镜生成已开始',
    )
    if (task && activeEpisodeRef.current === episodeId) setPickedClipIds([])
  }

  /** 从分镜脚本列表发起某一集的动作：先进入这一集，等它的分镜加载好再执行 */
  async function startEpisodeAction(epId: string, kind: 'continue' | 'storyboard') {
    if (!await selectEpisode(epId)) return false
    setEpDetail(true)
    setPendingEpAction({ ep: epId, kind })
    return true
  }

  /** 批量生成：给选中（没选就是全部）还没有分镜的分集各建一个拆镜任务，不覆盖已有分镜 */
  async function batchStoryboard() {
    const ids = sbPickMode && sbPicked.length ? sbPicked : episodes.map((e) => e.id)
    const targets = ids.filter((eid) => (epStats[eid]?.total ?? 0) === 0)
    if (!targets.length) {
      toast.push('选中的分集都已经有分镜了；要重拆请点卡片上的「重新生成」')
      return
    }
    const modelNote = splitModelNote(targets)
    const yes = await ask.confirm({
      title: `一次拆 ${targets.length} 集分镜？`,
      body: `第 ${targets.map((eid) => episodes.find((e) => e.id === eid)?.index ?? '?').join('、')} 集各拆一次，按集消耗文本额度；已有分镜的不覆盖。`
        + (modelNote ? `\n${modelNote}` : ''),
      okText: `拆 ${targets.length} 集`,
    })
    if (!yes) return
    if (!await videoModelSaved(targets)) return
    let ok = 0
    for (const eid of targets) {
      const task = await run(
        `/projects/${id}/episodes/${eid}/storyboard`,
        { model_str: textModel || undefined, force: false },
        `第 ${episodes.find((e) => e.id === eid)?.index ?? ''} 集分镜生成已开始`,
      )
      if (task) ok += 1
    }
    if (ok) {
      setSbPickMode(false)
      setSbPicked([])
      void loadEpStats(true, true)
    }
  }

  function openEpisodeGeneration(
    mode: EpisodeGenerationTarget['mode'],
    startIndex?: number,
    clipIds?: string[],
  ) {
    if (!episodeId) return
    if (mode === 'continue' && !canAutoEpisode) {
      toast.push('没有可以补齐的片段：要么都已出片，要么待出片的片段还没有提示词')
      return
    }
    if (episodeBusy && mode !== 'continue') {
      toast.push('这一集的任务还在跑，先等它完成')
      return
    }
    if (otherProjectTaskBusy) {
      toast.push('提取素材 / 拆分镜 / 写提示词的任务还在跑，先等它完成')
      return
    }
    const selected = clipIds?.length
      ? clipsApi.filter((clip) => clipIds.includes(clip.id))
      : mode === 'continue' && episodeBusy ? availableContinueClips
      : mode === 'revised' ? revisedClips
      : clipsApi.filter((clip) => startIndex == null || clip.index >= startIndex)
    if (mode !== 'continue' && !selected.length) {
      toast.warn('没有可重新生成的片段')
      return
    }
    setGenerationTarget({
      episodeId, mode,
      start: selected.length ? Math.min(...selected.map((clip) => clip.index)) : 1,
      end: selected.length ? Math.max(...selected.map((clip) => clip.index)) : 0,
      count: selected.length,
      ...(clipIds?.length ? {
        selection: true,
        indexes: selected.map((clip) => clip.index),
        fragmentIds: selected.flatMap((clip) => clip.source_segment_ids),
      } : {}),
      ...(mode === 'continue' && episodeBusy ? {
        fragmentIds: selected.flatMap((clip) => clip.source_segment_ids),
        indexes: selected.map((clip) => clip.index),
      } : {}),
      ...(mode === 'revised' ? {
        revised: selected.map((clip) => ({
          index: clip.index, title: clip.title,
          reason: String(clip.shots.find((shot) => shot.revision_note)?.revision_note || ''),
        })),
        fragmentIds: selected.flatMap((clip) => clip.source_segment_ids),
      } : {}),
    })
  }

  async function submitEpisodeGeneration(options: EpisodeGenerationOptions) {
    if (pendingShotEdit()) return false
    if (!generationTarget || generationTarget.episodeId !== episodeId || !canAutoEpisode) return false
    if (options.fragment_ids?.some((fragmentId) => taskLocks.reserved.has(fragmentId))) {
      toast.push('部分片段已在出片队列里，请关闭后重新选择')
      return false
    }
    if ((promptDirty || promptSaveRef.current) && !(await savePrompt(true))) return false
    if (!await videoModelSaved() || activeEpisodeRef.current !== episodeId) return false
    const task = await run(
      `/projects/${id}/episodes/${episodeId}/${generationTarget.mode === 'revised' || generationTarget.fragmentIds ? 'render' : 'auto'}`,
      {
        resolution,
        model_str: episodeVideoModelValue || undefined,
        ...options,
      },
      generationTarget.mode === 'revised' ? '已开始按修订稿重新生成所选片段'
        : generationTarget.mode === 'continue' ? '已开始补齐没出片的片段' : '重新生成任务已开始',
    )
    return Boolean(task)
  }

  function showEpisodeList() {
    if (pendingShotEdit()) return
    setEpDetail(false)
    goStage('video')
  }
  /** 切步骤：故事设定里有没保存的改动时先问一句 */
  function goStage(next: string) {
    if (pendingShotEdit()) return
    if (storyEditDirty) {
      void confirmDiscardStoryEdits().then((ok) => { if (ok) goStageNow(next) })
      return
    }
    goStageNow(next)
  }
  function goStageNow(next: string) {
    const cur = STEPS.findIndex((s) => s.key === stage)
    const idx = next === 'prev' ? cur - 1 : next === 'next' ? cur + 1 : STEPS.findIndex((s) => s.key === next)
    const target = STEPS[Math.max(0, Math.min(STEPS.length - 1, idx))]
    if (!target || target.key === stage) return
    if (stage === 'assets' && searchParams.has('asset')) {
      const nextParams = new URLSearchParams(searchParams)
      nextParams.delete('asset')
      setSearchParams(nextParams, { replace: true })
    }
    if (stageSaveSeq.current === 0) confirmedStageRef.current = stage
    const seq = ++stageSaveSeq.current
    setProject((current) =>
      current
        ? {
            ...current,
            config: { ...(current.config || {}), stage: target.key },
          }
        : current,
    )
    stageSaveChain.current = stageSaveChain.current
      .catch(() => undefined)
      .then(async () => {
        try {
          const out = await post<{ project: Project }>(`/projects/${id}/stage`, {
            stage: target.key,
          })
          confirmedStageRef.current = target.key
          if (seq !== stageSaveSeq.current) return
          setProject((current) =>
            current
              ? {
                  ...out.project,
                  config: {
                    ...(out.project.config || {}),
                    ...(current.config || {}),
                    stage: target.key,
                  },
                }
              : out.project,
          )
        } catch (e) {
          if (seq !== stageSaveSeq.current) return
          setProject((current) =>
            current
              ? {
                  ...current,
                  config: {
                    ...(current.config || {}),
                    stage: confirmedStageRef.current || stage,
                  },
                }
              : current,
          )
          toast.err(friendlyError(e).text)
        }
      })
  }
  /* 从任务中心或画布定位。工作台已打开时路由不会重新挂载，也要切到目标片段。 */
  const clipJumpDone = useRef('')
  const clipEpisodeLookup = useRef('')
  const syncClipUrl = useEventCallback(() => {
    const clipKey = currentClipApi?.id
    if (!episodeId || !clipKey) return
    if (requestedEpisodeId === episodeId && requestedClipId === clipKey && !requestedFragmentId) return
    clipJumpDone.current = clipKey
    clipEpisodeLookup.current = clipKey
    const next = new URLSearchParams(searchParams)
    next.set('episode', episodeId)
    next.set('clip', clipKey)
    next.delete('fragment')
    next.delete('asset')
    setSearchParams(next, { replace: true })
  })
  useEffect(() => {
    const key = requestedClipId || requestedFragmentId
    if (!key) {
      clipJumpDone.current = ''
      return
    }
    if (!project || project.id !== id || clipJumpDone.current === key) return
    clipJumpDone.current = key
    if (stage !== 'video') goStage('video')
    setEpDetail(true)
    // 保存失败时保留当前稿和对应的链接。较晚发起的定位优先。
    const afterJump = (ok: boolean) => {
      if (!ok && aliveRef.current && clipJumpDone.current === key) syncClipUrl()
    }
    if (requestedEpisodeId && requestedEpisodeId !== episodeId) {
      if (script?.episodes.some(ep => ep.id === requestedEpisodeId)) void selectEpisode(requestedEpisodeId).then(afterJump)
      return
    }
    const target = requestedFragmentId || clipsApi.find(c => c.id === requestedClipId)?.source_segment_ids[0]
    if (target && fragments.some(f => f.id === target) && (target !== fragId || pickedClipIds.length)) {
      void selectAfterSaving(() => {
        setPickedClipIds([])
        pickAnchorRef.current = null
        setFragId(target)
      }).then(afterJump)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project, requestedClipId, requestedFragmentId, requestedEpisodeId])
  /* 只带 ?clip=、没带 ?episode= 的链接：片段不一定在第一集，逐集找到它所在的那一集再进去 */
  useEffect(() => {
    if (!script || !requestedClipId || requestedEpisodeId || clipEpisodeLookup.current === requestedClipId) return
    clipEpisodeLookup.current = requestedClipId
    const eps = script.episodes
    if (eps.length < 2) return
    void (async () => {
      for (const e of eps) {
        if (!aliveRef.current || requestedClipIdRef.current !== requestedClipId) return
        try {
          const out = await get<{ clips?: Clip[] }>(`/projects/${id}/episodes/${e.id}/fragments`)
          if (requestedClipIdRef.current !== requestedClipId) return
          if ((out.clips || []).some((c) => c.id === requestedClipId)) {
            if (aliveRef.current && activeEpisodeRef.current !== e.id) selectEpisode(e.id)
            return
          }
        } catch {
          /* 某一集查不到就接着查下一集，都查不到就留在当前集 */
        }
      }
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [script, requestedClipId, requestedEpisodeId])
  /* 片段编辑页把「哪一集、哪一段」写进地址栏（?episode=&clip=），刷新后停在同一段；离开编辑页时清掉。
     只在「编辑页 → 非编辑页」这一下才清，首屏加载还没进编辑页时不动地址栏里带进来的参数。 */
  const editingClipUrl = stage === 'video' && epDetail && !!episodeId
  const wasEditingRef = useRef(false)
  useEffect(() => {
    if (editingClipUrl && currentClipApi?.id) {
      wasEditingRef.current = true
      syncClipUrl()
      return
    }
    if (!editingClipUrl && wasEditingRef.current) {
      wasEditingRef.current = false
      if (!searchParams.has('episode') && !searchParams.has('clip') && !searchParams.has('fragment')) return
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev)
          ;['episode', 'clip', 'fragment'].forEach((k) => next.delete(k))
          return next
        },
        { replace: true },
      )
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editingClipUrl, episodeId, currentClipApi?.id])
  /* 从任务中心「定位 / 去补齐」进来：?step=assets（也认 ?stage= / ?tab=）切到对应步骤；
     带 &asset=<素材 id> 就切到它所在的分类、选中并滚动过去闪一下。
     带步骤的定位参数用完即清。单独的 ?asset= 是素材详情链接，离开时清理。 */
  const requestedStep = searchParams.get('step') || searchParams.get('stage') || searchParams.get('tab') || ''
  const requestedAssetId = searchParams.get('asset') || searchParams.get('asset_id') || ''
  const stepJumpDone = useRef('')
  const [pendingAssetFocus, setPendingAssetFocus] = useState('')
  /* ?filter=todo 进来：素材加载后切到第一个有没图素材的分类 */
  const [pendingTodoKind, setPendingTodoKind] = useState(false)
  useEffect(() => {
    if (!pendingTodoKind || !assets.length) return
    setPendingTodoKind(false)
    const todo = assets.filter((a) => !a.image_url?.trim())
    if (todo.some((a) => a.kind === kindTab)) return
    const k = KINDS.find((kk) => todo.some((a) => a.kind === kk.key))?.key
    if (k) setKindTab(k)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingTodoKind, assets])
  useEffect(() => {
    if (!requestedStep && !requestedAssetId) {
      stepJumpDone.current = ''
      return
    }
    const requestKey = requestedStep + ':' + requestedAssetId
    if (!project || stepJumpDone.current === requestKey) return
    stepJumpDone.current = requestKey
    const raw = requestedStep.toLowerCase()
    const target =
      raw === 'assets' || raw === 'asset' || raw === 'materials' ? 'assets'
        : raw === 'video' || raw === 'storyboard' || raw === 'shots' ? 'video'
          : raw === 'script' || raw === 'story' ? 'script'
            : requestedAssetId ? 'assets' : ''
    if (target && stage !== target) goStage(target)
    if (target === 'assets' && requestedAssetId) setPendingAssetFocus(requestedAssetId)
    if (requestedAssetId && !requestedStep && searchParams.has('asset')) return
    /* 「去补齐」可带 &filter=todo：直接筛出还没出图的 */
    const requestedFilter = searchParams.get('filter') || ''
    if (target === 'assets' && !requestedAssetId && (requestedFilter === 'todo' || requestedFilter === 'done')) {
      setAudioView(false)
      setAssetQuery('')
      setSelAssetId(null)
      setAssetFilter(requestedFilter)
      if (requestedFilter === 'todo') setPendingTodoKind(true)
    }
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev)
        ;['step', 'stage', 'tab', 'asset', 'asset_id', 'filter'].forEach((k) => next.delete(k))
        return next
      },
      { replace: true },
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project, requestedStep, requestedAssetId])
  // 只在用户离开已经选中的素材后清理链接，首次加载时允许异步定位。
  const previousAssetId = useRef(selAssetId)
  useEffect(() => {
    const previous = previousAssetId.current
    previousAssetId.current = selAssetId
    if (!previous || previous === selAssetId || stage !== 'assets' || requestedStep ||
        searchParams.get('asset') !== previous) return
    const next = new URLSearchParams(searchParams)
    next.delete('asset')
    setSearchParams(next, { replace: true })
  }, [stage, requestedStep, selAssetId, searchParams, setSearchParams])
  useEffect(() => {
    if (!pendingAssetFocus || stage !== 'assets') return
    const asset = assets.find((a) => a.id === pendingAssetFocus)
    if (!asset) {
      /* 素材已加载但找不到：多半是被删了，别一直挂着等 */
      if (assets.length) {
        setPendingAssetFocus('')
        toast.warn('没找到要定位的素材，可能已被删除或重新提取过')
      }
      return
    }
    const kind = KINDS.find((k) => k.key === asset.kind)?.key
    if (kind) setKindTab(kind)
    setAudioView(false)
    setAssetFilter('all')
    setAssetQuery('')
    setSelAssetId(asset.id)
    setPendingAssetFocus('')
    let tries = 0
    const seek = () => {
      const el = document.querySelector<HTMLElement>(`[data-asset-id="${CSS.escape(asset.id)}"]`)
      if (!el) {
        if (++tries < 20) window.setTimeout(seek, 150)
        return
      }
      el.scrollIntoView({ block: 'center', behavior: 'smooth' })
      el.animate?.(
        [{ boxShadow: '0 0 0 3px rgba(64,150,255,.9)' }, { boxShadow: '0 0 0 3px rgba(64,150,255,0)' }],
        { duration: 900, iterations: 2 },
      )
    }
    window.setTimeout(seek, 50)
  }, [pendingAssetFocus, stage, assets])


  /** 展开某一条人物小传来改 */
  function openCharacter(i: number) {
    if (storyEditDirty) {
      void confirmDiscardStoryEdits().then((ok) => { if (ok && openChar !== i) openCharacterNow(i) })
      return
    }
    openCharacterNow(i)
  }
  function openCharacterNow(i: number) {
    if (openChar === i) {
      setOpenChar(null)
      return
    }
    const c = characters[i] || {}
    setOpenChar(i)
    setCName(String(c.name ?? ''))
    setCRole(String(c.role ?? ''))
    setCApp(String(c.appearance ?? c.description ?? ''))
  }

  /** 保存这条人物：写回剧本分析里的人物清单，并同步同名资产 */
  async function saveCharacter(i: number) {
    setCBusy(true)
    try {
      const out = await patch<{ index: number; character: Record<string, unknown> }>(
        `/projects/${id}/script/characters/${i}`,
        { name: cName, role: cRole, appearance: cApp },
      )
      setScript((prev) =>
        prev
          ? {
              ...prev,
              characters: prev.characters.map((x, k) =>
                k === out.index ? (out.character as Record<string, unknown>) : x,
              ),
            }
          : prev,
      )
      setOpenChar(null)
      toast.ok('人物已保存（同名素材的描述也一起改了；已出的图不会自动重新生成）')
    } catch (err) {
      toast.err(friendlyError(err).text)
    } finally {
      setCBusy(false)
    }
  }

  /** 展开某一集来改标题、梗概和正文。 */
  function openEpisode(e: Episode) {
    if (storyEditDirty) {
      void confirmDiscardStoryEdits().then((ok) => { if (ok && openEp !== e.id) openEpisodeNow(e) })
      return
    }
    openEpisodeNow(e)
  }
  function openEpisodeNow(e: Episode) {
    // 编辑时把正文展开，避免标题/梗概改了却看不到上下文
    setCollapsedEps((prev) => {
      if (!prev.has(e.id)) return prev
      const next = new Set(prev)
      next.delete(e.id)
      return next
    })
    if (openEp === e.id) {
      setOpenEp(null)
      return
    }
    setOpenEp(e.id)
    setEpTitle(e.title || '')
    setEpSyn(e.synopsis || '')
    setEpScript(e.script_text || '')
  }

  function toggleEpisodeScript(id: string) {
    setCollapsedEps((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function toggleAllEpisodeScripts() {
    setCollapsedEps(
      allEpisodesCollapsed ? new Set() : new Set(episodes.map((e) => e.id)),
    )
  }

  /** 把某一集的改动写回局部状态（不整页重拉） */
  function applyEpisode(ep: Episode) {
    setScript((prev) =>
      prev ? { ...prev, episodes: prev.episodes.map((x) => (x.id === ep.id ? ep : x)) } : prev,
    )
  }

  /** 保存这一集 —— 只动这一集，别的集不受影响 */
  async function saveEpisode(e: Episode) {
    setEpBusy(true)
    try {
      const out = await patch<{ episode: Episode }>(`/projects/${id}/episodes/${e.id}`, {
        title: epTitle,
        synopsis: epSyn,
        script_text: epScript === (e.script_text || '') ? undefined : epScript,
      })
      applyEpisode(out.episode)
      setOpenEp(null)
      toast.ok('这一集已保存')
    } catch (err) {
      toast.err(friendlyError(err).text)
    } finally {
      setEpBusy(false)
    }
  }

  /** AI 优化这一集：拿全剧大纲当上下文，只重写这一集的标题 + 梗概 */
  async function optimizeEpisode(e: Episode) {
    if (epBusy) return
    setEpBusy(true)
    setEpOptAt(Date.now())
    try {
      const out = await post<{ episode: Episode }>(
        `/projects/${id}/episodes/${e.id}/optimize`,
        {},
      )
      applyEpisode(out.episode)
      setEpTitle(out.episode.title || '')
      setEpSyn(out.episode.synopsis || '')
      toast.ok('这一集已按全剧大纲重写')
    } catch (err) {
      toastErr('AI 优化这一集没有成功', err)
    } finally {
      setEpBusy(false)
      setEpOptAt(null)
    }
  }

  async function addAsset() {
    if (!newName.trim()) return
    try {
      const out = await post<{ asset: ProjectAsset }>(`/projects/${id}/assets`, {
        kind: newKind,
        name: newName.trim(),
        description: newDesc.trim() || null,
      })
      setAssets((prev) => [...prev, out.asset])
      setAddOpen(false)
      setNewName('')
      setNewDesc('')
      toast.ok('已添加，点「一键生成」出图')
    } catch (e) {
      toast.err(friendlyError(e).text)
    }
  }

  async function clearAssetImage(asset: ProjectAsset) {
    setAssetContextMenu(null)
    if (!asset.image_url) return
    try {
      const out = await del<{ asset: ProjectAsset }>(`/projects/${id}/assets/${asset.id}/image`)
      setAssets((prev) => prev.map((item) => (item.id === asset.id ? out.asset : item)))
      toast.ok('已清空生成内容')
    } catch (err) {
      toast.err(friendlyError(err).text)
    }
  }

  /** 往「画面描述（视频提示词）」的光标处插一个 `@资产名`；后端生成时才展开成设定 + 定妆图。
   *  只有这一格有「@资产」按钮排（首帧图提示词那格不再放，见那边的注释）。 */
  function fragDraftOf(f: Fragment): Record<string, string> {
    return {
      kind: f.kind || '',
      body: f.body || '',
      frame_prompt: f.frame_prompt || '',
      prompt: f.video_prompt || f.prompt || '',
    }
  }

  /* 自动优化：让文本模型读这一镜的类型 + 正文，派生出两条提示词后写回 */
  async function optimizeBatch() {
    const targets = batchPicked.filter((x) => fragments.some((f) => f.id === x))
    if (!targets.length || !episodeId || targets.some((x) => optimizingIds.includes(x))) return
    setOptimizingIds((ids) => [...new Set([...ids, ...targets])])
    setBatchOptAt(Date.now())
    try {
      const out = await post<{ fragments: Fragment[]; mock: boolean }>(
        `/projects/${id}/episodes/${episodeId}/fragments/optimize`,
        { fragment_ids: targets, model_str: textModel || undefined },
      )
      if (out.mock) {
        toast.warn('未接真上游（演示模式），本次没有改动')
        return
      }
      const byId = new Map(out.fragments.map((f) => [f.id, f]))
      setFragments((prev) => prev.map((x) => byId.get(x.id) || x))
      // 只有用户还停在被改过的那一镜时才回填草稿（同单镜优化，别覆盖正在看的另一镜）
      const mine = curFragRef.current ? byId.get(curFragRef.current) : undefined
      if (mine) setDraft(fragDraftOf(mine))
      toast.ok(`已优化 ${out.fragments.length} 镜并写回台本`)
      setBatchOpen(false)
      setBatchPicked([])
    } catch (e) {
      toastErr('批量优化没有成功', e)
    } finally {
      setOptimizingIds((ids) => ids.filter((x) => !targets.includes(x)))
      setBatchOptAt(null)
    }
  }

  /** 从系统音效库挑一个：作为 `【音效：名字】` 追加进正文（已写过就不重复加）。
      这类编排标记不会被当成台词念出来（见后端 services/dialogue.py）。 */
  function pickSound(item: SoundEffect) {
    setDraft((d) => {
      const tag = `【音效：${item.name}】`
      if ((d.body || '').includes(tag)) return d
      const cur = (d.body || '').replace(/\s+$/, '')
      return { ...d, body: cur ? `${cur}\n${tag}` : tag }
    })
    setSoundOpen(false)
    toast.ok(`已加入正文：${item.name}（记得保存台本）`)
  }


  async function insertFragment(after?: Fragment) {
    if (!episodeId || episodeBusy || changingFragmentsRef.current) return
    changingFragmentsRef.current = true
    setChangingFragments(true)
    try {
      if (promptDirty && !(await savePrompt(true))) return
      if (activeEpisodeRef.current !== episodeId) return
      const out = await post<{ fragment: Fragment }>(
        `/projects/${id}/episodes/${episodeId}/fragments`,
        after ? { after_fragment_id: after.id } : {},
      )
      if (!aliveRef.current || activeEpisodeRef.current !== episodeId) return
      if (!after || after.id === fragments[fragments.length - 1]?.id) {
        appendedFragmentRef.current = out.fragment.id
      }
      await loadFragments(episodeId, false, true, out.fragment.id)
    } catch (e) {
      toast.err(friendlyError(e).text)
    } finally {
      changingFragmentsRef.current = false
      setChangingFragments(false)
    }
  }

  clipDeleteKeyRef.current = () => {
    if (stage !== 'video' || episodeBusy || changingFragments) return false
    if (pickedClipIds.length) {
      const ids = new Set(clipsApi.filter((clip) => pickedClipIds.includes(clip.id)).flatMap((clip) => clip.source_segment_ids))
      void removeFragments(fragments.filter((fragment) => ids.has(fragment.id)))
      return true
    }
    if (!currentClip) return false
    void removeFragments(currentClip.fragments)
    return true
  }

  async function removeFragments(targets: Fragment[]) {
    if (!episodeId || !targets.length || episodeBusy || changingFragmentsRef.current) return
    const ids = new Set(targets.map((fragment) => fragment.id))
    changingFragmentsRef.current = true
    setChangingFragments(true)
    try {
      const clipNumber = clips.findIndex((clip) => clip.fragments.some((fragment) => ids.has(fragment.id))) + 1
      /* 删的是片段（一段可能有好几个镜头）：按片段数说，别说成「删除选中的 4 个分镜」 */
      const hitClips = clips.filter((clip) => clip.fragments.some((fragment) => ids.has(fragment.id))).length
      const confirmed = await ask.confirm({
        title: hitClips <= 1 ? `删除片段 ${String(clipNumber || targets[0].index).padStart(2, '0')}？` : `删除选中的 ${hitClips} 个片段？`,
        body: '片段里的镜头、提示词和成片会从本集移除。',
        okText: '删除片段',
        danger: true,
      })
      if (!confirmed || activeEpisodeRef.current !== episodeId) return
      if (promptDirty && !(await savePrompt(true))) return
      const path = `/projects/${id}/episodes/${episodeId}/fragments`
      const deletedIds = new Set<string>()
      try {
        if (targets.length > 1) {
          try {
            await post(`${path}/delete`, { fragment_ids: [...ids] })
            ids.forEach((id) => deletedIds.add(id))
          } catch (error) {
            if (!(error instanceof ApiError) || error.status !== 405) throw error
          }
        }
        if (!deletedIds.size) {
          for (const id of ids) {
            await del(`${path}/${id}`)
            deletedIds.add(id)
          }
        }
      } finally {
        if (deletedIds.size && aliveRef.current && activeEpisodeRef.current === episodeId) {
          const index = Math.max(fragments.findIndex((item) => item.id === currentId), 0)
          const neighbor = fragments.slice(index).find((item) => !deletedIds.has(item.id)) ??
            fragments.slice(0, index).reverse().find((item) => !deletedIds.has(item.id))
          const removedClips = clipsApi.filter((clip) =>
            clip.source_segment_ids.length && clip.source_segment_ids.every((id) => deletedIds.has(id)),
          )
          setPickedClipIds((pickedIds) => pickedIds.filter((id) => !removedClips.some((clip) => clip.id === id)))
          await loadFragments(episodeId, false, true, neighbor?.id)
        }
      }
    } catch (e) {
      toast.err(friendlyError(e).text)
    } finally {
      changingFragmentsRef.current = false
      setChangingFragments(false)
    }
  }

  /** 拆成独立分镜 */
  async function splitClip(g: ClipGroup) {
    if (!episodeId || g.fragments.length < 2) return
    try {
      const out = await post<{ episode: Episode; items: Fragment[] }>(
        `/projects/${id}/episodes/${episodeId}/clips/split`,
        { fragment_ids: g.fragments.map((f) => f.id) },
      )
      setFragments(out.items || [])
      appliedRef.current = null
      toast.ok('已拆开，每镜各自成段')
    } catch (e) {
      toast.err(friendlyError(e).text)
    }
  }

  function renderWarnings(selected: Clip[], plan = chainPlan(selected)) {
    const byShot = new Map(fragments.map(f => [f.id, f]))
    const ordered = [...selected, ...plan.between, ...plan.after].sort((a, b) => a.index - b.index)
    const checks = ordered.map(clip => {
      const members = clip.source_segment_ids.map(fid => byShot.get(fid)).filter((f): f is Fragment => !!f)
      return checkClip(clip, clipNoOf(clip), members, referencesById, curEp?.index, assetRunStates)
    })
    const { body: picture, first, empty } = pictureWarnings(checks)
    const timing = timingWarnings(checks)
    const body = [timing, picture].filter(Boolean).join('\n\n')
    const canFill = first?.asset || (empty && assets.some(a => !a.image_url?.trim()))
    return { body, timing, action: canFill ? {
      cancelText: first && first.kind !== 'missing' ? '先检查素材' : '先去补素材',
      onCancelClick: () => void selectAfterSaving(() => first?.asset ? openAssetInSettings(first.asset.id) : goStage('assets')),
    } : {} }
  }

  /** 仅当连续生成扩大了范围时，允许本次只出所选，不改时间轴偏好。 */
  async function confirmRenderScope(targets: Clip[], plan: ReturnType<typeof chainPlan>, prompt: AskOpts, saved?: Clip, skipped = '') {
    const count = targets.length + plan.between.length + plan.after.length
    if (!plan.continuous || (count === targets.length && !plan.writing)) {
      return await ask.confirm(prompt) ? { follow: plan.continuous } : null
    }
    const only = chainPlan(targets, saved, false)
    const warning = renderWarnings(targets, only)
    const choice = await ask.choose([
      { ...prompt, label: plan.writing ? '连续生成并等稿' : `连续生成 ${count} 段` },
      {
        label: `只出所选 ${targets.length} 段`,
        title: targets.length === 1 ? `本次只生成片段 ${clipNoOf(targets[0])}` : `本次只生成所选的 ${targets.length} 段`,
        body: [
          (targets.length > 1 ? `片段 ${targets.map(clipNoOf).join('、')}` : '仅所选片段') +
            '会消耗生成额度，旧视频保留到新视频生成成功。下次仍按时间轴开关执行。',
          skipped,
          warning.body, chainNote(targets, only).trim(),
        ].filter(Boolean).join('\n\n'),
        ...warning.action,
        danger: prompt.danger,
        okText: `仅生成 ${targets.length} 段`,
      },
    ])
    return choice == null ? null : { follow: choice === 0 }
  }

  /** 未完成分镜补缺失视频，已完成的单镜明确提交重出任务。 */
  async function renderReadyClips(selection?: Clip[], failedOnly = false) {
    if (!episodeId || renderStep || pendingShotEdit()) return
    const targets = (selection ?? readyVideoClips).filter((clip) => !confirmingClipIds.current.has(clip.id))
    if (!targets.length) return
    if (targets.some(savingCast)) {
      toast.warn('正在保存角色参考，请稍后再生成')
      return
    }
    targets.forEach((clip) => confirmingClipIds.current.add(clip.id))
    setRenderStep('check')
    try {
      if (failedOnly && (targets.length !== selection?.length || !failuresStillSelected(targets))) {
        toast.warn('片段状态已变化，请重新核对失败清单')
        return
      }
      if (failedOnly && videoModelsReady !== true && !await checkVideoModels()) {
        toast.warn('没有找到可用的视频模型，请检查模型服务和连接')
        return
      }
      // 失焦保存会重新解析素材绑定，本次确认必须使用保存后的稿件和引用。
      let savedClip: Clip | undefined
      if (promptUserEditedRef.current || promptDirty || promptSaveRef.current) {
        const saved = await savePrompt(true)
        if (!saved || activeEpisodeRef.current !== episodeId) return
        savedClip = saved
        const index = targets.findIndex(clip => clip.id === saved.id)
        if (index >= 0) {
          if (!saved.prompt?.trim()) {
            toast.warn(`片段 ${clipNoOf(saved)} 还没有提示词，请先补全再生成`)
            return
          }
          targets[index] = saved
        }
      }
      const plan = chainPlan(targets, savedClip, failedOnly ? false : followChain)
      const warning = renderWarnings(targets, plan)
      const skipped = !failedOnly && targets.length < pickedClipIds.length ? `本次跳过 ${pickedClipIds.length - targets.length} 个暂不可提交的片段。` : ''
      if (selection) setRenderStep('confirm')
      const scope = selection ? await confirmRenderScope(targets, plan, {
        title: failedOnly ? `仅重试这 ${targets.length} 个失败片段？` : `重新生成所选的 ${targets.length} 个片段？`,
        body: `片段 ${targets.map(clipNoOf).join('、')} 将用当前提示词和视频模型出片，消耗生成额度。旧视频保留到新视频生成成功。` +
          (failedOnly ? ' 本次不连带生成其他片段，时间轴设置不变。' : '') +
          (skipped ? ' ' + skipped : '') +
          (warning.body ? '\n' + warning.body : '') + chainNote(targets, plan),
        ...warning.action,
        okText: failedOnly ? '确认重试' : '重新生成',
        danger: true,
      }, savedClip, skipped) : { follow: followChain }
      if (!scope) return
      setRenderStep('check')
      if (!await videoModelSaved() || activeEpisodeRef.current !== episodeId) return
      if (failedOnly && !failuresStillSelected(targets)) {
        toast.warn('片段状态已变化，请重新核对失败清单')
        return
      }
      if (promptUserEditedRef.current) {
        toast.warn('提示词已更新，请确认后重新生成')
        return
      }
      /* 一次提交、按片段顺序出（用户：没按顺序提交）。以前每段各发一条，几条同时进云机队列，
         谁先排上谁先出，后一段也拿不到前一段的尾帧；合成一条后由后端在一台机器上按顺序出、连戏段等前一段尾帧 */
      const ordered = [...targets].sort((a, b) => a.index - b.index)
      const fragmentIds = ordered.flatMap((clip) => clip.source_segment_ids)
      const request = clipRenderRequest(id, episodeId, fragmentIds, true, {
        model_str: episodeVideoModelValue || undefined, resolution, follow_chain: scope.follow, allow_independent_start: true,
        ...(failedOnly ? { failed_clip_versions: Object.fromEntries(ordered.map(c => [c.id, c.version])) } : {}),
      })
      setRenderStep('submit')
      const accepted = await run(request.path, request.body,
        `已按顺序提交 ${ordered.length} 个片段出片（片段 ${ordered.map(clipNoOf).join('、')}）`, undefined,
        failedOnly ? async error => {
          toastErr('未能重试所选片段', error)
          if (error instanceof ApiError && error.status === 409 && activeEpisodeRef.current === episodeId) {
            failures.retry()
            await loadFragments(episodeId, true, true)
          }
        } : undefined)
      if (accepted && failedOnly && activeEpisodeRef.current === episodeId) setFinder(null)
    } catch (error) {
      toast.err((error as Error).message)
    } finally {
      targets.forEach((clip) => confirmingClipIds.current.delete(clip.id))
      setRenderStep(null)
    }
  }

  async function generatePickedPrompts(clipIds: string[] = pickedClipIds) {
    if (!episodeId || !clipIds.length || pendingShotEdit()) return
    const why = promptBlockReason(clipIds)
    if (why) {
      toast.warn(why)
      return
    }
    /* 12-09：手改过的旧稿会存进提示词历史、能恢复，不再弹确认；提交提示里说一声 */
    const edited = clipsApi.filter((clip) => clipIds.includes(clip.id) && clip.prompt_edited)
    if (promptDirty && !(await savePrompt(true))) return
    const editedNote = edited.length ? `（片段 ${edited.map(clipNoOf).join('、')} 手改过的旧稿已存进提示词历史，可以恢复）` : ''
    await run(`/projects/${id}/episodes/${episodeId}/clips/prompts`, {
      clip_ids: clipIds,
      model_str: textModel || undefined,
    }, (clipIds.length === 1 ? '已开始重新生成这一段的提示词' : `已开始生成所选 ${clipIds.length} 个片段的提示词`) + editedNote)
  }

  // 固定本次核对的原任务，另一条任务晚到的失败消息不能换掉已打开的选择。
  const [retryTarget, setRetryTarget] = useState<Task | null>(null)

  /* ---------- 片段编辑页（截图 6）的动作 ---------- */
  /** 「语言转换」的目标语言：当前稿以中文为主就转英文，否则转中文 */
  const adjustmentKey = user?.id && currentClipApi ? `sf:adjust:${user.id}:${id}:${currentClipApi.id}` : ''
  const restoredAdjustment = useMemo(() => readAdjustment(adjustmentKey), [adjustmentKey])
  const aiAdjDraft = aiAdjDrafts[adjustmentKey] ?? restoredAdjustment
  const aiAdjText = aiAdjDraft.text
  function updateAdjustment(draft: Adjustment) {
    storeAdjustment(adjustmentKey, draft)
    setAiAdjDrafts(old => ({ ...old, [adjustmentKey]: draft }))
  }
  function applyReview(next: Adjustment) {
    updateAdjustment(next)
    setMarkedTake(null)
    toggleAiAdjust(true)
  }
  const aiAdjTarget = (() => {
    const text = promptDraft || currentClipApi?.prompt || ''
    const cjk = (text.match(/[\u4e00-\u9fff]/g) || []).length
    const latin = (text.match(/[A-Za-z]/g) || []).length
    return cjk >= latin / 4 ? '英文' : '中文'
  })()

  /** AI 调整：打开 / 关闭就地浮层（不再弹确认框） */
  function toggleAiAdjust(open?: boolean) {
    if (!currentClipApi || (!aiAdjOpen && pendingShotEdit())) return
    if (promptReview) { setReviewOpen(true); return }
    setAiAdjError('')
    setRefPickOpen(false)
    setAiAdjOpen((v) => open ?? !v)
  }

  const adjustmentStale = !!currentClipApi?.prompt_stale && !promptDirty
  async function submitAiAdjust() {
    if (pendingShotEdit() || !episodeId || !currentClipApi || aiAdjBusyRef.current || aiAdjText.length > ADJUSTMENT_LIMIT) return
    if (promptBlockReason([currentClipApi.id]) || currentPromptBusy || episodeBusy) return
    const useCurrent = !!promptDraft.trim() && !adjustmentStale && !aiAdjDraft.rewrite
    const instruction = [aiAdjText.trim(), aiAdjDraft.translate ? '请输出' + aiAdjDraft.translate + '提示词' : ''].filter(Boolean).join('\n')
    aiAdjBusyRef.current = true
    setAiAdjBusy(true)
    setAiAdjError('')
    try {
      // 失焦保存、工具栏和模型切换可能同时进行。只按最终保存的版本和模型提交。
      const saved = await savePrompt(true)
      if (!saved) {
        setAiAdjError('现稿尚未保存，调整要求已保留。请先核对提示词。')
        if (promptUserEditedRef.current) setAiAdjOpen(false)
        return
      }
      await projectModelSaveChain.current
      if (activeEpisodeRef.current !== episodeId || promptClipIdRef.current !== saved.id || promptUserEditedRef.current) return
      if (modelWrites.current.text_model.saved !== textModel) {
        setAiAdjError('文本模型已变化，请核对后重新生成。')
        return
      }
      const task = await run(`/projects/${id}/episodes/${episodeId}/clips/prompts`, {
        clip_ids: [saved.id],
        expected_version: saved.version,
        use_current_prompt: useCurrent,
        model_str: textModel || undefined,
        ...(instruction ? { instruction } : {}),
      }, '正在 AI 调整这一段的提示词', undefined, async error => {
        setAiAdjError(friendlyError(error).text)
        if (error instanceof ApiError && error.status === 409) await loadFragments(episodeId, false, true)
      })
      if (task) {
        updateAdjustment({ text: '' })
        if (promptClipIdRef.current === saved.id) setAiAdjOpen(false)
      }
    } finally {
      aiAdjBusyRef.current = false
      setAiAdjBusy(false)
    }
  }
  /** 生成本片段：没有提示词先写提示词，有提示词就按当前视频模型出片 */
  async function generateCurrentClip() {
    if (!episodeId || !currentClipApi || renderStep || pendingShotEdit()) return
    const clip = currentClipApi
    if (savingCast(clip)) return
    if (!clip.prompt?.trim() && !promptDraft.trim()) {
      await run(`/projects/${id}/episodes/${episodeId}/clips/prompts`, {
        clip_ids: [clip.id],
        model_str: textModel || undefined,
      }, '正在生成这一段的提示词')
      return
    }
    setRenderStep('check')
    try {
      const saved = await savePrompt(true)
      if (!saved || saved.id !== clip.id || activeEpisodeRef.current !== episodeId) return
      if (!saved.prompt?.trim()) return
      await submitCurrentClip(episodeId, saved)
    } finally {
      setRenderStep(null)
    }
  }

  async function submitCurrentClip(episodeId: string, clip: Clip) {
    /* 前置条件：没有可用视频模型就别提交必然失败的任务，直接说清楚去哪儿配 */
    const ready = videoModelsReady === true || await checkVideoModels()
    if (ready === null) {
      toast.err('暂时无法确认视频模型，请检查连接后重试')
      return
    }
    if (!ready) {
      reportIssue('还不能出片', '没有可用的视频模型')
      return
    }
    const no = String(currentClipNumber ?? clip.index).padStart(2, '0')
    const plan = chainPlan([clip])
    const extraClips = plan.between.length + plan.after.length
    const warning = renderWarnings([clip], plan)
    const impact = plan.independent.length > 0 || plan.skipped.length > 0
    const confirmRender = extraClips > 0 || !!plan.writing || !!warning.body || clip.prompt_stale || impact
    let follow = followChain
    if (confirmRender) {
      setRenderStep('confirm')
      const scope = await confirmRenderScope([clip], plan, {
        title: plan.writing ? `从片段 ${no} 连续生成？`
          : extraClips > 0 ? `片段 ${no} 将连带生成 ${extraClips} 段`
          : clip.prompt_stale ? `片段 ${no} 提示词已过期`
          : warning.timing ? `请核对片段 ${no} 的台词时长`
          : impact ? `请确认片段 ${no} 的衔接` : `请检查片段 ${no} 的参考图`,
        body: [warning.body, chainNote([clip], plan).trim()].filter(Boolean).join('\n\n'),
        okText: plan.writing ? '按顺序生成' : extraClips > 0 ? `出 ${extraClips + 1} 段` : clip.prompt_stale ? '仍用旧稿生成' : '仍然生成',
        ...warning.action,
      }, clip)
      if (!scope) return
      follow = scope.follow
    }
    try {
      setRenderStep('submit')
      if (!await videoModelSaved()) return
      if (activeEpisodeRef.current !== episodeId || promptClipIdRef.current !== clip.id) return
      if (promptUserEditedRef.current || promptDraftRef.current !== normalizeStoryboardPrompt(clip.prompt || '')) {
        toast.warn('提示词已更新，请确认后重新生成')
        return
      }
      const request = clipRenderRequest(id, episodeId, clip.source_segment_ids, true, { model_str: episodeVideoModelValue || undefined, resolution, follow_chain: follow, allow_independent_start: true })
      const out = await post<{ task: Task }>(request.path, request.body)
      void taskReloadRef.current?.(out.task)
      const note = confirmRender ? '' : chainNote([clip], plan).trim()
      if (note) toast.warn(`片段${no}已提交出片。${note}`, { ms: 9000 })
      else toast.push(`片段${no}已用「${videoModelLabel || '项目默认视频模型'}」提交${clip.video_url ? '重新出片，旧视频留在历史版本里' : '出片'}`)
    } catch (e) {
      if (e instanceof ApiError && !e.status) void taskReloadRef.current?.()
      toastErr(`片段${no}没能提交出片`, e)
    }
  }

  function openFrameSettings() {
    if (!currentClipApi) return
    void selectAfterSaving(() => {
      setPictureReviewOpen(false)
      editorToggle.current?.closest('.sf-clip-split')?.querySelectorAll('video').forEach(video => video.pause())
      setShotReplay(null)
      setFrameTarget(currentClipApi.id)
    })
  }

  async function saveFrameSettings(input: FrameChange) {
    const target = currentClipApi
    if (!target || !episodeId || target.id !== frameTarget || promptClipIdRef.current !== target.id) {
      throw new Error('当前片段已切换，请重新打开首帧设置')
    }
    if (currentPromptBusy || savingCast(target) || renderStep || taskLocks.structure || promptUserEditedRef.current) {
      throw new Error('片段正在更新，请稍后再保存')
    }
    try {
      const { clip } = await patch<{ clip: Clip }>(`/projects/${id}/clips/${target.id}`, {
        expected_version: target.version, ...input,
      })
      if (!aliveRef.current || activeEpisodeRef.current !== episodeId) return
      if ('first_frame_asset_id' in input && clip.version === target.version) {
        throw new Error('服务端未确认更换首帧，请刷新清单或更新后端再试')
      }
      setClipsApi(old => old.map(c => c.id === clip.id && c.version <= clip.version ? clip : c))
      // 整集刷新失败时也显示已提交的首帧，避免下次预检仍按旧策略估算。
      const members = new Set(clip.source_segment_ids)
      setFragments(old => old.map(f => {
        if (!members.has(f.id)) return f
        if ('first_frame_mode' in input) {
          return f.first_frame_origin === input.first_frame_mode ? f :
            { ...f, first_frame_origin: input.first_frame_mode, first_frame_url: null }
        }
        if (clip.source_segment_ids[0] === f.id) return { ...f, first_frame_origin: 'manual', first_frame_url: input.first_frame_asset_url }
        return f.first_frame_origin === 'auto' ? f : { ...f, first_frame_origin: 'auto', first_frame_url: null }
      }))
      void loadFragments(episodeId, true, true)
      toast.ok('已保存片段 ' + clipNoOf(clip) + ' 的首帧设置' + (clip.video_status === 'stale' ? '，旧成片仍可预览' : ''))
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        await Promise.all([loadFragments(episodeId, true, true), loadAll(true, false, true, true)])
        throw new Error((e.message || '素材或片段已更新') + (e.message?.includes('重新选择') ? '' : '，请重新选择'))
      }
      throw new Error(friendlyError(e).text)
    }
  }

  /** 拖放可能发生在编辑器的 180ms 缓冲期内。始终从最新输入追加，并将整批引用存为一版。 */
  function appendAssetRefs(picks: ProjectAsset[]) {
    if (!currentClipApi || promptClipIdRef.current !== currentClipApi.id || pendingShotEdit()) return
    if (currentPromptBusy) return toast.warn('正在写提示词，完成后可添加参考图')
    if (promptReview) { setReviewOpen(true); return }
    const source = promptDraftRef.current
    const existing = clipMentionIds(source, assets)
    const added = picks.filter(a => !existing.has(a.id))
    if (!added.length) return toast.push('所选素材已在提示词里')
    const tokens = added.map(a => `${a.name}[creative-asset:${a.id}]`).join(' ')
    const next = `${source.trimEnd()}${source.trim() ? ' ' : ''}${tokens} `
    if (Array.from(next).length > 20000) return toast.warn('添加后超过提示词长度上限，请先精简正文')
    setRefPickOpen(false)
    changePromptDraft(next)
    void savePrompt(true).then(saved => {
      if (!saved || promptClipIdRef.current !== saved.id) return
      const label = added.length === 1 ? '「' + added[0].name + '」' : ' ' + added.length + ' 张参考图'
      toast.ok('已加入' + label + (currentClipBusy || saved.video_status === 'rendering' ? '，下次出片生效' : ''))
    })
  }

  /** 一次性把片段链接换成素材链接，避免两次导航互相覆盖。 */
  function openAssetInSettings(assetId: string) {
    if (pendingShotEdit()) return
    setAssetPeek(null)
    const next = new URLSearchParams(searchParams)
    for (const key of ['episode', 'clip', 'fragment', 'step', 'stage', 'tab', 'filter', 'asset_id']) next.delete(key)
    next.set('asset', assetId)
    setSearchParams(next, { replace: true })
  }

  async function downloadCurrentClip() {
    if (!currentClipApi) return
    const url = clipVideoUrl(currentClipApi.id)
    if (!url) {
      toast.warn('这一段还没有成片')
      return
    }
    const ep = String(curEp?.index ?? 1).padStart(2, '0')
    const no = String(currentClipNumber ?? currentClipApi.index).padStart(2, '0')
    const saved = await downloadFile(url, `E${ep}-C${no}.mp4`)
    if (saved) toast.ok('片段视频已保存')
  }

  async function previewEnglishPrompt() {
    if (!episodeId || !currentClipApi?.prompt?.trim() || !h3ReferenceWorkflow || englishPreview) return
    setEnglishPreview({ taskId: 'starting' })
    const task = await run(`/projects/${id}/episodes/${episodeId}/clips/prompts`, {
      clip_ids: [currentClipApi.id],
      model_str: textModel || undefined,
      h3_preview_workflow: h3ReferenceWorkflow,
    }, '正在生成英文预览')
    setEnglishPreview((current) =>
      current?.taskId === 'starting' ? (task ? { taskId: task.id } : null) : current,
    )
  }


  const characters = script?.characters || []
  /* 角色卡排序：主角 → 配角 → 反派 → 其它。资产表里没存 role（提取时丢掉了），
     但剧本分析产出的 characters 里有，所以直接从剧本查 —— 不改表、不重跑，老项目立刻生效。 */
  const roleRank = useMemo(() => {
    const order: Record<string, number> = { 主角: 0, 配角: 1, 反派: 2 }
    const m = new Map<string, number>()
    for (const c of characters) {
      const name = typeof c.name === 'string' ? c.name : ''
      const role = typeof c.role === 'string' ? c.role : ''
      if (name && role in order) m.set(name, order[role])
    }
    return m
  }, [characters])
  /* 「有图就算生成过」：提示词改过会把 status 打回 pending，但图还在，
     不该显示成「待生成」（用户当 bug 提过）。 */
  const generated = (a: ProjectAsset) => a.status === 'ready' || !!a.image_url

  const COMFY_VIDEO_PREFIX = '__comfy_workflow__:'
  const usesComfyVideo = String(videoModel || '').startsWith(COMFY_VIDEO_PREFIX) ||
    Object.values(episodeVideoModels).some((value) => String(value || '').startsWith(COMFY_VIDEO_PREFIX))
  const [assistCloud, setAssistCloud] = useState<{ total: number; online: number } | null>(null)
  useEffect(() => {
    if (!usesComfyVideo) return
    let last = 0
    /* 只读本地记录的云机状态（不连云平台、不开关机）；切回窗口或每分钟刷新一次 */
    const load = () => {
      if (Date.now() - last < 30_000) return
      last = Date.now()
      void get<{ items?: Array<{ enabled?: boolean; status?: string }> }>('/comfy/instances')
        .then((out) => {
          const rows = (out.items || []).filter((row) => row.enabled !== false)
          if (aliveRef.current) setAssistCloud({ total: rows.length, online: rows.filter((row) => row.status === 'online').length })
        })
        .catch(() => undefined)
    }
    load()
    window.addEventListener('focus', load)
    const timer = window.setInterval(load, 60_000)
    return () => {
      window.removeEventListener('focus', load)
      window.clearInterval(timer)
    }
  }, [usesComfyVideo])
  /* 要先进到那一集、等片段加载好才能做的动作（写英文稿 / 出片 / 定位片段）；20 秒内没就绪就作废，免得之后误触发 */
  const [assistPending, setAssistPending] = useState<{ action: AssistantAction; at: number } | null>(null)
  /* 打磨 12 的助手动作：这里的 hook 必须在下面的提前 return 之前（23:32 工作台崩过：Rendered more hooks）。
     effect 里要用的处理函数定义在后面，每次渲染存进 ref 再调。 */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const assistRunRef = useRef<any>(null)
  useEffect(() => {
    const pending = assistPending
    if (!pending) return
    const action = pending.action
    if (Date.now() - pending.at > 20_000) {
      setAssistPending(null)
      return
    }
    if (!action.episode_id || episodeId !== action.episode_id || !epDetail) return
    const shots = epStats[action.episode_id]?.total ?? 0
    const loaded = fragments.some((f) => f.episode_id === action.episode_id) && clipsApi.length > 0
    if (shots > 0 && !loaded) return
    setAssistPending(null)
    if (!loaded) {
      toast.warn(`第 ${action.episode_index ?? ''} 集还没拆分镜，先拆分镜`)
      return
    }
    const run = assistRunRef.current
    if (!run) return
    const picked: Clip[] = run.assistClipsOf(action)
    const wanted = Boolean(action.clip_nos?.length || action.clip_ids?.length)
    if (wanted && !picked.length) {
      toast.warn('没找到助手说的这几个片段，可能已经重新拆过分镜')
      return
    }
    if (action.do === 'locate') {
      const first = picked[0]?.source_segment_ids[0]
      if (first) selectFragment(first)
      return
    }
    if (action.do === 'prompts') {
      const ids = picked.length ? picked.map((clip) => clip.id) : clipsApi.filter((clip) => !reusablePrompt(clip)).map((clip) => clip.id)
      if (!ids.length) {
        toast.push('这一集的片段都有英文稿了')
        return
      }
      setPickedClipIds(ids)
      void run.generatePickedPrompts(ids)
      return
    }
    if (action.do === 'render') {
      if (picked.length) {
        setPickedClipIds(picked.map((clip) => clip.id))
        void run.renderReadyClips(picked)
      } else run.openEpisodeGeneration('continue')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [assistPending, episodeId, epDetail, fragments, clipsApi, epStats])

  const waitingForProject = loading || (project !== null && project.id !== id)
  if (waitingForProject || !project) {
    return (
      <div className="sf-scroll sh-ws">
        <div className="sh-ws-nav">
          <div className="sh-ws-left">
            <button type="button" className="sh-ws-back" disabled={leaving}
              onClick={() => backToCanvas ? void openCanvas() : nav('/projects')}>
              <span className="ic" aria-hidden="true">◀</span>
              {backToCanvas ? '回到画布' : '剧本项目'}
            </button>
          </div>
          <div className="sh-ws-steps" aria-hidden="true">
            {STEPS.map(s => (
              <span className="sh-ws-step" key={s.key}>
                <span className="n">{s.n}</span>{s.label}
              </span>
            ))}
          </div>
        </div>
        <div className="sh-ws-status" role="status" aria-busy={waitingForProject}>
          {waitingForProject ? (
            <Loading text="加载项目…" />
          ) : loadErr && loadErr !== 'missing' ? (
            <Empty
              icon="⚠"
              title="项目加载失败"
              hint={/后端|网络/.test(loadErr) ? loadErr : `${loadErr}。请确认后端已启动、网络正常后重试`}
              action={
                <div className="sf-row" style={{ gap: 8, justifyContent: 'center' }}>
                  <button type="button" className="sf-btn primary" onClick={() => { setLoading(true); void loadAll(false, false, true) }}>
                    重试
                  </button>
                  <button type="button" className="sf-btn" onClick={() => nav('/projects')}>
                    返回项目列表
                  </button>
                </div>
              }
            />
          ) : (
            <Empty
              icon="⚠"
              title="项目不存在或已被删除"
              hint="可能已在别处删除，返回列表重新选择"
              action={
                <button type="button" className="sf-btn" onClick={() => nav('/projects')}>
                  返回项目列表
                </button>
              }
            />
          )}
        </div>
      </div>
    )
  }

  const episodes = script?.episodes || []
  const lastEpisode = episodes[episodes.length - 1]
  /* 没有剧本时显示哪个入口：用户点过的优先；AI 正在写 → 想法区；原文框已有内容（草稿 / 首页带来的）→ 原文区 */
  const entryMode = entryPick ?? (ideaBusy ? 'idea' : rawText.trim() ? 'paste' : null)
  const allEpisodesCollapsed =
    episodes.length > 0 && episodes.every((e) => collapsedEps.has(e.id))
  const summary = script?.summary && Object.keys(script.summary).length ? script.summary : null
  const episodeCountField = (
    <label className={summary ? 'sh-entry-count sf-script-target' : 'sh-entry-count'} title="留空时按剧情自动分集">
      目标集数
      <input className="sf-input" type="number" min={1} max={200} placeholder="自动"
        value={episodeCount ?? ''} disabled={analysisControlsBusy}
        aria-invalid={!!countError} aria-describedby={countError ? 'episode-count-error' : undefined}
        onInput={({ currentTarget }) => setEpisodeCount(currentTarget.validity.badInput ? null : currentTarget.value)}
      />
    </label>
  )
  const episodeCountHint = countError && <span id="episode-count-error" role="status" className="sh-draft-state is-error">{countError}</span>
  const storyLogline = summary?.one_sentence_story ?? summary?.logline
  const storyGenre = summary?.story_type ?? summary?.genre
  /* 11-30：题材（project.type）决定写剧本/拆分镜时按哪一类写法，创建时不让选、分析完才自动归类；
     这里找一下当前 type 对应的中文名——找不到说明是旧值 comic_v3（没分类过），这时不显示芯片。
     见产品讨论：分析完成后要把归类结果主动亮给用户，而不是藏进项目设置里。 */
  const recognizedType = project ? projectTypeOptions.find((o) => o.key === project.type) : undefined
  const currentStep = STEPS.findIndex((s) => s.key === stage)

  /* 时间顺序上的「上一镜」。出片靠它的末帧接力：上一镜没出片 → 没有末帧，
     这一镜现在出片只能当首镜硬出，画面接不上。所以这种情况下先别让点。 */
  /* 只有「这一镜」在优化时才显示优化中 / 禁用 —— 别的镜头不受影响 */

  const byKind = KINDS.map((k) => {
    const items = assets.filter((a) => a.kind === k.key)
    // 剧本里没标 role 就保持原顺序；sort 是稳定的，同档位内不会被打乱
    if (k.key !== 'character' || roleRank.size === 0) return { ...k, items }
    return {
      ...k,
      items: [...items].sort((a, b) => (roleRank.get(a.name) ?? 9) - (roleRank.get(b.name) ?? 9)),
    }
  })
  const tabItems = byKind.find((k) => k.key === kindTab)?.items || []
  const readyAssets = assets.filter(generated).length
  const characterAssets = assets.filter((asset) => asset.kind === 'character')
  const readyVoices = characterAssets.filter(
    /* 和素材卡「♪ 音色名」、出片参考音频同一口径：绑了音色或上传了声音都算 */
    (asset) => asset.audio_status === 'ready' || !!asset.audio_url || !!asset.voice_key,
  ).length
  const shCard = project.comic_card
  /* 出片数：当前分集用已拉到的片段算，其余分集用分集统计（和分集卡「视频 n/N」同一口径）。
     项目卡片的 fragment_ready 把「分镜文字已就绪」也算成了出片，会少报没出片的数（后端 projects.py _comic_cards 待修），
     只在统计还没拉到时兜底用。 */
  const epRender = episodes.map((e) =>
    e.id === episodeId && clipsApi.length
      ? { total: clipsApi.length, ready: clipsApi.filter((c) => c.video_status === 'ready' && !!c.video_url).length }
      : epStats[e.id] ?? null,
  )
  const epRenderFull = epRender.length > 0 && epRender.every(Boolean)
  const renderTotal = epRenderFull ? epRender.reduce((n, x) => n + (x?.total ?? 0), 0) : shCard?.fragment_total ?? 0
  const renderReady = epRenderFull ? epRender.reduce((n, x) => n + (x?.ready ?? 0), 0) : shCard?.fragment_ready ?? 0
  /* 已经拆出分镜、但还有分镜没出片 */
  const shRenderPending = renderTotal > 0 && renderReady < renderTotal
  /* 分镜总览：有分集但一个分镜都还没拆 */
  const shNoStoryboard = episodes.length > 0 && renderTotal === 0
  /* 每屏只突出一个主按钮：素材页素材没出齐时主操作是「全部生成」，其余（一键成片 / 继续处理原任务 / 下一步）都降为描边 */
  const shAssetsMissing = assets.length > 0 && assets.length - assetRunStats.ready > 0
  const shAnalyzing = liveTypes.has('analyze_script')
  const analyzeDisabledReason = shAnalyzing ? '剧本分析中'
    : analysisSubmitting ? '正在创建分析任务'
    : liveCount > 0 ? '等当前任务结束后再分析'
    : countError || (!summary && !scriptChars ? '先粘贴或上传剧本原文'
      : !summary && scriptChars > SCRIPT_CHAR_LIMIT ? `请先删减到 ${SCRIPT_CHAR_LIMIT.toLocaleString()} 字以内` : '')
  const analyzeButton = (
    <button type="button" className={lastEpisode && summary ? 'sf-btn' : 'sf-btn primary'}
      onClick={() => void analyze()} aria-busy={analysisSubmitting || shAnalyzing}
      disabled={!!analyzeDisabledReason}
      title={analyzeDisabledReason || (summary ? '按当前原文重新分析，确认后消耗文本额度' : '按原文拆出人物、场景、道具和分集，消耗文本额度')}>
      <IconSpark size={summary ? 15 : 14} />
      {shAnalyzing ? '分析中…' : analysisSubmitting ? '正在提交分析…' : summary ? '重新分析' : '开始分析'}
    </button>
  )
  const shFootTitle =
    stage === 'script'
      ? summary ? '分集正文已完成' : '还没有剧本'
      : stage === 'assets'
        ? shRenderPending ? '创作尚未完成' : assets.length > 0 && readyAssets >= assets.length ? '素材已全部生成' : '素材设定'
        : epDetail ? '分镜编辑' : '分镜脚本'
  const shFootScriptSub = summary
    ? '下一步：给角色、场景、道具出图并选音色'
    : '输入想法或粘贴原文，点「开始分析」生成故事设定与分集剧本。'
  const shRoleOf = new Map<string, string>(
    characters.map((c) => [String(c.name ?? ''), String(c.role ?? '')] as [string, string]),
  )
  const failedAsset = (a: ProjectAsset) => a.status === 'failed' && !assetRunStates.has(a.id)
  const query = assetQuery.trim().toLowerCase()
  const matchingAssets = tabItems.filter(a => !query ||
    [a.name, ...(a.aliases || [])].some(name => name.toLowerCase().includes(query)))
  const staleAsset = (a: ProjectAsset) => !assetRunStates.has(a.id) && a.status !== 'generating' && !!a.image_url?.trim() && !!assetImageStale(a)
  const shAssetVisible = audioView ? [] : matchingAssets.filter(a => {
    if (assetFilter === 'failed') return failedAsset(a)
    if (assetFilter === 'stale') return staleAsset(a)
    if (assetFilter === 'all') return true
    return (assetFilter === 'done') === !!a.image_url?.trim()
  })
  const shSelAsset = shAssetVisible.find(a => a.id === selAssetId) || shAssetVisible[0] || null
  const visiblePicked = shAssetVisible.filter(a => assetPicked.includes(a.id))
  /* 11-26：重新分析时没提到、但已有图或声音所以保留下来的素材（后端记在 config.analysis_orphans） */
  const analysisOrphans = new Set(
    Array.isArray(cfg.analysis_orphans) ? (cfg.analysis_orphans as unknown[]).map(String) : [],
  )
  /* 11-27：「音频 N」= 音频页里的条数（音频库 + 角色的声音，同一个地址只算一次），不再是配了音色的角色数 */
  const audioTabCount =
    audioLibCount ??
    new Set([
      ...characterAssets.map((a) =>
        a.voice_ref_source === 'upload' || a.audio_url ? a.audio_url || '' : a.voice_key ? `voice:${a.voice_key}` : '',
      ),
      ...(Array.isArray(cfg.audio_library) ? (cfg.audio_library as { url?: unknown }[]) : []).map((x) => String(x?.url || '')),
    ].filter(Boolean)).size
  const shRoleClass = (role: string) =>
    /主角/.test(role) ? 'lead' : /反派/.test(role) ? 'villain' : /路人|龙套|群像/.test(role) ? 'extra' : 'support'
  /* 「下一步」清单：一眼看到项目还差什么，每项都能点过去。替代原来零散的状态提示条。
     数据全部来自已加载的项目卡片 / 素材 / 当前集片段，不额外请求。 */
  /* 筛「待生成」时：当前分类一个没图的都没有，就切到第一个有没图素材的分类，免得点过去看到空列表 */
  const focusTodoKind = (failed = false) => {
    setAssetQuery('')
    setSelAssetId(null)
    const todo = assets.filter(a => failed ? failedAsset(a) : !a.image_url?.trim())
    if (todo.some((a) => a.kind === kindTab)) return
    const k = KINDS.find((kk) => todo.some((a) => a.kind === kk.key))?.key
    if (k) setKindTab(k)
  }
  type TodoItem = { key: string; label: string; tone?: 'busy' | 'warn' | 'err' | 'ok'; title?: string; onClick?: () => void }
  const todoItems: TodoItem[] = []
  const gotoClip = (clip: Clip) => {
    void selectAfterSaving(() => {
      setPickedClipIds([])
      pickAnchorRef.current = null
      if (clip.source_segment_ids[0]) setFragId(clip.source_segment_ids[0])
      setEpDetail(true)
      void goStage('video')
    })
  }
  if (liveCount > 0) {
    todoItems.push({ key: 'live', tone: 'busy', label: `${liveCount} 个任务进行中`, title: '完成后自动刷新；点这里查看任务记录', onClick: () => nav('/tasks') })
  }
  if (episodeChecks.length) {
    todoItems.push({
      key: 'preflight', tone: 'warn', label: `出片检查 · ${episodeChecks.length} 段`,
      title: '查看本集提示词、台词时长和参考图提醒，定位到片段或素材',
      onClick: () => setCheckingEpisode(episodeId),
    })
  }
  const stalePrompts = clipsApi.filter(c => c.prompt_stale && c.prompt?.trim() && !taskLocks.prompts.has(c.id))
  if (episodeId && failedClips.length && (summary || stage === 'video')) {
    todoItems.push({
      key: 'clipfail', tone: 'err', label: `第 ${curEp?.index ?? 1} 集 ${failedClips.length} 个片段出片失败`,
      title: '查看每段失败的原因和处理建议',
      onClick: () => stage === 'video' && epDetail ? setFinder({ episode: episodeId, failures: true }) : gotoClip(failedClips[0]),
    })
  }
  if (stage === 'video' && episodeId && stalePrompts.length) {
    todoItems.push({
      key: 'stale', tone: 'warn', label: `${stalePrompts.length} 个片段提示词已过期`,
      title: `片段 ${stalePrompts.map(clipNoOf).join('、')} 的分镜有变，点这里查看旧稿`,
      onClick: () => gotoClip(stalePrompts[0]),
    })
  }
  if (!summary) {
    if (stage !== 'script') todoItems.push({ key: 'story', label: '故事设定未分析', onClick: () => void goStage('script') })
  } else {
    const noImage = assets.filter((a) => !a.image_url?.trim() && a.status !== 'failed').length
    const failedImage = assets.filter(failedAsset).length
    if (!assets.length) todoItems.push({ key: 'assets', label: '还没有素材', onClick: () => void goStage('assets') })
    if (noImage) {
      todoItems.push({
        key: 'noimg', label: `${noImage} 个素材没有图`, title: '没有图的素材不会作为参考图提交，人物前后可能不一致',
        onClick: () => { setAudioView(false); setAssetFilter('todo'); focusTodoKind(); void goStage('assets') },
      })
    }
    if (failedImage) {
      todoItems.push({ key: 'imgfail', tone: 'err', label: `${failedImage} 个素材出图失败`, onClick: () => { setAudioView(false); setAssetFilter('failed'); focusTodoKind(true); void goStage('assets') } })
    }
    const staleImages = assets.filter(staleAsset)
    if (staleImages.length && !(stage === 'video' && epDetail)) {
      todoItems.push({
        key: 'stale-image', tone: 'warn', label: `${staleImages.length} 张素材图待更新`,
        title: '图片沿用旧设定或风格。查看素材后，可自行决定是否重新生成',
        onClick: () => {
          setAudioView(false)
          setAssetQuery('')
          setSelAssetId(null)
          setAssetFilter('stale')
          const kind = KINDS.find(k => k.key === staleImages[0].kind)
          if (kind) setKindTab(kind.key)
          goStage('assets')
        },
      })
    }
    if (shCard && shCard.fragment_total === 0 && episodes.length) {
      todoItems.push({ key: 'sb', label: '还没有分镜', onClick: showEpisodeList })
    } else if (shRenderPending) {
      todoItems.push({
        key: 'render', label: epRenderFull ? `${renderTotal - renderReady} 个片段待出片` : '还有片段待出片',
        title: '包括还没出片的，以及分镜或素材改过、成片已过期要重新生成的；已有片段和任务都保留着',
        onClick: showEpisodeList,
      })
    }
    if (episodeId && clipsApi.length) {
      const noPrompt = clipsApi.filter((c) => !c.prompt?.trim())
      const epNo = episodes.find((e) => e.id === episodeId)?.index
      if (noPrompt.length && !(stage === 'video' && epDetail && episodeChecks.length)) {
        todoItems.push({ key: 'prompt', label: `第 ${epNo} 集 ${noPrompt.length} 个片段没写提示词`, onClick: () => gotoClip(noPrompt[0]) })
      }
      /* 11-27：出片后本地检查（疑似字幕 / 镜头没切）标出来的段，汇总成一条，点了跳到第一段 */
      const qaClips = clipsApi.filter(c => localCheck(c))
      if (qaClips.length) {
        const labels = Array.from(new Set(qaClips.map((c) => c.quality_review?.label || '待复核')))
        todoItems.push({
          key: 'localqa', tone: 'warn',
          label: `第 ${epNo} 集 ${qaClips.length} 段待复核（${labels.join('、')}）`,
          title: qaClips.map((c) => `片段 ${String(c.index).padStart(2, '0')}：${c.quality_review?.reason || ''}`).join('\n') + '\n只是提醒，没有挡出片；点这里跳到第一段',
          onClick: () => gotoClip(qaClips[0]),
        })
      }
    }
    /* 先拆分镜、后换 H3 的集，镜头时长和分组对不上，出片前要重拆 */
    const mismatchEps = episodes.filter((e) => epStats[e.id]?.split_mismatch)
    if (mismatchEps.length) {
      todoItems.push({
        key: 'splitmm', tone: 'warn',
        label: `第 ${mismatchEps.map((e) => e.index).join('、')} 集要按 H3 重拆分镜`,
        title: '这些集的分镜不符合 H3 的 15 秒多镜头规则。点这里进入第一集，再点「重拆本集」。重拆会替换原分镜、提示词和成片关联。',
        onClick: () => { selectEpisode(mismatchEps[0].id); setEpDetail(true); void goStage('video') },
      })
    }
    if (videoModelsReady === false) {
      todoItems.push({ key: 'vmodel', tone: 'warn', label: '视频模型未配置', title: '点右上角「◎ 模型服务」配置视频模型，或添加 ComfyUI 并导入视频工作流', onClick: () => openSettings('models') })
    }
    if (!todoItems.length && shCard && shCard.fragment_total > 0) {
      todoItems.push({ key: 'done', tone: 'ok', label: '全部完成 · 可以导出', onClick: () => { setEpDetail(true); void goStage('video') } })
    }
  }
  /* ================= 打磨 12：AI 助手回复里的动作按钮 =================
     按钮是后端校验过的建议，用户点了才执行；执行全部走上面现有的处理函数
     （analyze / generateStoryboard / generatePickedPrompts / extractAll / renderReadyClips / openEpisodeGeneration），
     衔接判断、长链断点、英文稿规则、确认框都照旧。这里只负责「能不能点」和「点了交给谁」。 */
  const assistEpisodeOf = (action: AssistantAction) =>
    action.episode_id ? episodes.find((e) => e.id === action.episode_id) : undefined
  /** 助手说的片段 → 当前这一集的 Clip（先按 id，再按片段序号兜底） */
  function assistClipsOf(action: AssistantAction): Clip[] {
    const byId = (action.clip_ids || []).map((cid) => clipsApi.find((clip) => clip.id === cid)).filter(Boolean) as Clip[]
    if (byId.length && byId.length === (action.clip_ids || []).length) return byId
    const byIndex = (action.clip_indexes || []).map((ix) => clipsApi.find((clip) => clip.index === ix)).filter(Boolean) as Clip[]
    if (byIndex.length && byIndex.length === (action.clip_indexes || []).length) return byIndex
    return (action.clip_nos || [])
      .map((no) => clips[no - 1])
      .map((group) => (group ? clipsApi.find((clip) => clip.index === group.index) : undefined))
      .filter(Boolean) as Clip[]
  }
  function assistantActionBlock(action: AssistantAction): string | null {
    const ep = assistEpisodeOf(action)
    if (action.episode_id && !ep) return `第 ${action.episode_index ?? ''} 集已经不在了（可能重新分析过），让助手重新看一下`
    const epName = ep ? `第 ${ep.index} 集` : ''
    const shots = ep ? epStats[ep.id]?.total ?? 0 : 0
    const epTasks = ep
      ? liveTasks.filter((task) => String(((task.payload || {}) as Record<string, unknown>).episode_id || '') === ep.id)
      : []
    const isCurrent = Boolean(ep && ep.id === episodeId && clipsApi.length)
    switch (action.do) {
      case 'goto':
        return null
      case 'locate':
        if (action.asset_id && !assets.some((asset) => asset.id === action.asset_id)) return '这个素材已经删掉了'
        if (action.clip_nos?.length && ep && shots === 0) return `${epName}还没拆分镜`
        return null
      case 'analyze':
        if (analysisSubmitting) return '正在提交分析…'
        if (otherProjectTaskBusy) return '剧本分析正在进行，等它结束'
        if (countError) return countError
        if (!rawText.trim()) return '故事原文还是空的，先在「故事设定」里写好或导入'
        return null
      case 'storyboard':
        if (!ep) return '没说是第几集'
        if (!String(ep.script_text || '').trim()) return `${epName}还没有剧本正文，先把正文写好`
        if (otherProjectTaskBusy) return '剧本分析正在进行，等它结束'
        if (epTasks.length) return `${epName}有任务在跑，等它结束`
        return null
      case 'prompts': {
        if (!ep) return '没说是第几集'
        if (shots === 0) return `${epName}还没拆分镜，先拆分镜`
        if (otherProjectTaskBusy) return '剧本分析正在进行，等它结束'
        if (isCurrent) {
          const picked = assistClipsOf(action)
          const ids = picked.length ? picked.map((clip) => clip.id) : clipsApi.filter((clip) => !reusablePrompt(clip)).map((clip) => clip.id)
          if (!ids.length) return `${epName}的片段都有英文稿了；要重写请说明是哪几段`
          return promptBlockReason(ids) || null
        }
        if (epTasks.some((task) => task.task_type === 'generate_storyboard')) return `${epName}正在拆分镜，拆完再写`
        return null
      }
      case 'assets': {
        if (!summary) return '还没做剧本分析，还没有素材'
        const todo = assets.filter((asset) => !asset.image_url && (!action.kind || asset.kind === action.kind))
        if (!todo.length) return `${action.kind ? KIND_LABELS[action.kind] || '素材' : '素材'}都已经有图了`
        if (liveTasks.some((task) => task.task_type === 'extract_assets')) return '素材正在出图，等这一批出完'
        return null
      }
      case 'render': {
        if (!ep) return '没说是第几集'
        if (shots === 0) return `${epName}还没拆分镜，先拆分镜`
        if (videoModelsReady === false) return '还没配置视频模型：先点右上角「◎ 模型服务」配好，或导入 ComfyUI 视频工作流'
        const epModel = String(episodeVideoModels[ep.id] || videoModel || '')
        if (epModel.startsWith(COMFY_VIDEO_PREFIX) && assistCloud && assistCloud.online === 0) {
          return assistCloud.total ? '云机没开：点右上角「◎ 模型服务」→ ComfyUI 把云机开起来，再回来点' : '还没添加云机：这个项目用 ComfyUI 出片，先点右上角「◎ 模型服务」→ ComfyUI 添加一台'
        }
        if (otherProjectTaskBusy) return '剧本分析正在进行，等它结束'
        if (isCurrent && (action.clip_nos?.length || action.clip_ids?.length)) {
          const picked = assistClipsOf(action)
          const noPrompt = picked.filter((clip) => !clip.prompt?.trim())
          if (noPrompt.length) return `片段 ${noPrompt.map(clipNoOf).join('、')} 还没写英文稿，先写英文稿`
          if (picked.some((clip) => clip.video_status === 'rendering')) return '所选片段正在出片，等它出完'
        }
        return null
      }
    }
    return null
  }
  async function runAssistantAction(action: AssistantAction): Promise<boolean> {
    if (pendingShotEdit()) return false
    const ep = assistEpisodeOf(action)
    const enterEpisode = async () => {
      if (!ep || !await selectEpisode(ep.id)) return false
      if (stage !== 'video') goStage('video')
      setEpDetail(true)
      return true
    }
    switch (action.do) {
      case 'goto':
        if (action.step === 'video') {
          if (ep) return enterEpisode()
          else {
            setEpDetail(false)
            goStage('video')
          }
        } else if (action.step === 'assets') goStage('assets')
        else {
          goStage('script')
          if (action.step === 'story' || action.step === 'outline' || action.step === 'body') setScriptTab(action.step)
        }
        return true
      case 'analyze':
        goStage('script')
        return Boolean(await analyze())
      case 'assets':
        goStage('assets')
        return Boolean(await extractAll(action.kind))
      case 'storyboard':
        if (!ep) return false
        if (stage !== 'video') goStage('video')
        return startEpisodeAction(ep.id, 'storyboard')
      case 'locate':
        if (action.asset_id) {
          openAssetInSettings(action.asset_id)
          return true
        }
        if (ep && !await enterEpisode()) return false
        if (action.clip_nos?.length || action.clip_ids?.length) setAssistPending({ action, at: Date.now() })
        return true
      case 'prompts':
      case 'render':
        if (!await enterEpisode()) return false
        setAssistPending({ action, at: Date.now() })
        return true
    }
    return false
  }
  assistRunRef.current = { assistClipsOf, generatePickedPrompts, renderReadyClips, openEpisodeGeneration }

  return (
    <>
      {/* 右侧「AI创作助手」：自己挂到 body，空间够时把工作台往左挤。
          入口只有顶栏「AI 助手」（工作台工具栏里原来的「创作助手」按钮已去掉），面板按需加载 */}
      <LazyWorkspaceAssistant
        projectId={id}
        tab={stage === 'script' ? scriptTab : stage === 'assets' ? 'assets' : 'video'}
        episodeId={episodeId}
        defaultModel={textModel}
        analyzed={Boolean(summary)}
        embedded={embedded}
        actionBlock={assistantActionBlock}
        onAction={runAssistantAction}
        onApplied={async (info) => {
          if (info.target === 'story') setRawText(info.text)
          if (stage === 'script' && summary) {
            setScriptTab(
              info.target === 'story' || info.target === 'logline' || info.target === 'character'
                ? 'story'
                : info.target === 'episode' || info.target === 'new_episode'
                  ? 'body'
                  : 'outline',
            )
          }
          if (info.target !== 'story') await loadAll(true, false, true)
        }}
      />
      <div className="sf-scroll sh-ws" onWheel={forwardWorkspaceWheel}>
        {/* 顶部导航：剧本项目 / 三个步骤 / 当前分集 / AI创作 */}
        <div className="sh-ws-nav">
          <div className="sh-ws-left">
            <button type="button" className="sh-ws-back" title={backToCanvas ? '回到画布' : '返回剧本项目'}
              disabled={leaving} aria-busy={leaving} onClick={() => void goBack()}>
              <span className="ic" aria-hidden="true">{leaving ? '…' : '◀'}</span>
              {backToCanvas ? '回到画布' : '剧本项目'}
            </button>
          </div>
          <div className="sh-ws-steps">
            {STEPS.map((s, i) => (
              <button
                key={s.key}
                type="button"
                className={`sh-ws-step${currentStep === i ? ' on' : ''}${currentStep > i ? ' done' : ''}`}
                onClick={() => {
                  if (s.key === 'video' && stage === 'video') showEpisodeList()
                  else void goStage(s.key)
                }}
                aria-current={currentStep === i ? 'step' : undefined}
              >
                <span className="n">{s.n}</span>
                {s.label}
              </button>
            ))}
            {episodes.length > 0 ? (
              <div className={`sh-ws-ep${stage === 'video' && epDetail ? ' on' : ''}`}>
                <span className="sh-ep-short" aria-hidden="true">{curEp?.index ?? episodes[0].index}集</span>
                <ChipSelect
                  dark
                  value={episodeId || episodes[0].id}
                  title="进入这一集的分镜编辑"
                  menuWidth={280}
                  onChange={async (v) => {
                    if (!await selectEpisode(v)) return
                    setEpDetail(true)
                    void goStage('video')
                  }}
                  options={episodes.map((e) => ({
                    value: e.id,
                    label: episodeDisplayName(e.index, e.title),
                  }))}
                />
              </div>
            ) : null}
          </div>
          <div className="sh-ws-right">
            {stage === 'video' && epDetail ? (
              <>
                {/* 分镜编辑页只突出「生成本片段」：加入画布 / 导出 / 一键成片都降为描边 */}
                <div className="sh-pill sh-nav-ghost">
                  <ChipSelect value="" placeholder="加入画布" title="加入画布" align="right"
                    menuWidth={240}
                    options={[
                      { value: 'episode', label: '生成本集视频节点到画布', disabled: !episodeId || clips.length === 0 },
                      { value: 'clip', label: '在画布中打开当前片段' },
                      { value: 'project', label: '打开项目画布' },
                    ]}
                    onChange={(v) => {
                      if (v === 'episode' && episodeId) {
                        void (async () => {
                          if (promptDirty && !(await savePrompt(true))) return
                          document.querySelectorAll<HTMLMediaElement>('video, audio').forEach((media) => media.pause())
                          if (embedded) postToCanvas('import-episode', { episodeId })
                          else nav(`/projects/${id}/canvas`, { state: { importEpisode: episodeId } })
                        })()
                      } else if (v === 'clip') void openCanvas()
                      else if (v === 'project') {
                        void (async () => {
                          if (promptDirty && !(await savePrompt(true))) return
                          if (embedded) postToCanvas('close')
                          else nav(`/projects/${id}/canvas`)
                        })()
                      }
                    }}
                  />
                </div>
                <button type="button" className="sh-ws-ghost" disabled={!episodeId} onClick={openEpisodeReel} title="按片段顺序连播整集，并可一键导出成一个 MP4">
                  整集预览
                </button>
                <div className="sh-pill sh-nav-ghost">
                  <ChipSelect value="" placeholder="导出" title="导出" align="right" menuWidth={200}
                    options={[
                      { value: 'episode', label: '导出整集视频…', disabled: clips.length === 0 || !episodeId },
                      { value: 'jianying', label: '导出剪映草稿…',
                        disabled: clips.length === 0 || !episodeId },
                      /* 11-24：时间轴多选时，下载并进这里（选中栏不再单独放「下载」，免得两处重复） */
                      ...(pickedClipIds.length
                        ? [
                          { value: 'picked', label: `下载所选 ${pickedClipIds.length} 段`, disabled: pickingClips },
                          { value: 'picked-merged', label: `所选 ${pickedClipIds.length} 段合并成一条`, disabled: pickingClips || pickedClipIds.length < 2 || !!ffMergeBlocked, meta: ffMergeBlocked ? '本机缺视频组件' : undefined },
                        ]
                        : [{ value: 'clip', label: '下载当前片段', disabled: !currentClipApi }]),
                      { value: 'script', label: '下载剧本（txt）', disabled: episodes.length === 0 },
                    ]}
                    onChange={(v) => {
                      /* 整集导出统一走「整集预览」弹窗里的后台导出（可跳过未出片段、结果进素材库） */
                      if (v === 'episode') openEpisodeReel()
                      else if (v === 'jianying') setJianyingOpen(true)
                      else if (v === 'clip') void downloadCurrentClip()
                      else if (v === 'picked') void downloadPickedClips()
                      else if (v === 'picked-merged') void exportPickedClips()
                      else if (v === 'script') downloadScript()
                    }}
                  />
                </div>
              </>
            ) : null}
            <button type="button" className="sh-ws-icon" onClick={() => setSettingsOpen(true)} title="项目设置" aria-label="项目设置">
              <IconGear size={14} />
            </button>
            {/* 11-25 晚：用户要求片段编辑页去掉「一键成片」（时间轴上已有生成提示词 / 生成视频 / 停止出片）；
                分集列表页还保留，那里它是「继续出完没完成的段」的唯一入口 */}
            {/* 11-25 晚：分集列表页也去掉（用户定），整个按钮不再显示 */}
            {true ? null : (
            <button
              type="button"
              className={`sh-ws-ai${stage === 'video' && !epDetail ? '' : ' sec'}`}
              disabled={!canAutoEpisode}
              title={canAutoEpisode ? '一键成片：按本集剧本自动拆分镜、写提示词并出片，生成前可先确认设置' : '先选中一集，并等当前任务结束'}
              onClick={() => openEpisodeGeneration('continue')}
            >
              <IconSpark size={13} />
              一键成片
            </button>
            )}
          </div>
        </div>
        <div className={`sf-page sf-comic${stage === 'video' ? ' sf-comic-video' : ''}${stage === 'video' && epDetail ? ' sh-ed-page' : ''}${editingWide ? ' sh-ed-expanded' : ''}`}>
          <div className="sf-comic-content">
          {todoItems.length ? (
            <nav className="sh-todo" aria-label="这个项目还差什么">
              <span className="sh-todo-t">下一步</span>
              {todoItems.map((item) => (
                <button key={item.key} type="button" className={`sh-todo-item${item.tone ? ` is-${item.tone}` : ''}`}
                  title={item.title} onClick={item.onClick}>
                  {item.label}
                </button>
              ))}
            </nav>
          ) : null}
          {wsIssue ? (
            <div className="sh-ws-issue" role="alert" title={wsIssue.error.raw !== wsIssue.error.text ? `原始报错：${wsIssue.error.raw}` : undefined}>
              <span className="sh-ws-issue-ic" aria-hidden="true">!</span>
              {(() => {
                const shown = issueDisplay(wsIssue.error.text)
                return (
                  <div className="sh-ws-issue-main">
                    <b>{wsIssue.title}</b>
                    <span>{shown.text}</span>
                    {shown.detail ? (
                      <details className="sh-ws-issue-raw">
                        <summary>查看原文</summary>
                        <code>{shown.detail}</code>
                      </details>
                    ) : null}
                  </div>
                )
              })()}
              {wsIssue.error.fix ? (
                <button type="button" className="sh-ws-issue-fix" onClick={() => fixIssue(wsIssue.error.fix!)}>
                  {wsIssue.error.fix.label}
                </button>
              ) : null}
              {wsIssue.retryPrompt ? (
                <button
                  type="button"
                  className={wsIssue.error.fix ? undefined : 'sh-ws-issue-fix'}
                  onClick={() => {
                    const target = wsIssue.retryPrompt!
                    void selectAfterSaving(() => setRetryTarget(target))
                  }}
                  title="选择未完成的片段，核对要求后重试"
                >
                  核对重试
                </button>
              ) : null}
              <button type="button" className="sh-ws-issue-more" onClick={() => nav('/tasks')} title="在任务记录里查看失败详情、重试">
                任务记录
              </button>
              <button type="button" className="sh-ws-issue-x" aria-label="关闭提示" title="关闭" onClick={() => setWsIssue(null)}>
                ×
              </button>
            </div>
          ) : null}
          {/* ============ 阶段 1：剧本分析 ============ */}
          {stage === 'script' && (
            <>
            <div className={`sf-card sf-mb sh-script-card${shAnalyzing ? ' is-analyzing' : summary ? '' : entryMode ? ' is-entry' : ' is-empty'}`}>
              {summary && !shAnalyzing ? (
                <div className="sh-script-tabs">
                  <div className="sh-seg">
                    {(
                      [
                        ['story', '故事设定'],
                        ['outline', '分集大纲'],
                        ['body', '剧本正文'],
                      ] as const
                    ).map(([k, label]) => (
                      <button
                        key={k}
                        type="button"
                        className={`sh-seg-btn${scriptTab === k ? ' on' : ''}`}
                        onClick={() => setScriptTab(k)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <div className="sf-grow" />
                  <button
                    type="button"
                    className="sh-ws-ghost"
                    onClick={() => void toggleScriptMode()}
                    disabled={modeBusy || analysisControlsBusy}
                    title={liveCount > 0 ? '有任务在跑，等它结束再切换' : modeBusy ? '正在切换…' : '切换剧本形式，重新分析后生效'}
                  >
                    <span aria-hidden="true">⇄</span>
                    {scriptMode === 'narration' ? '改为对白剧本' : '改为旁白剧本'}
                  </button>
                  <button
                    type="button"
                    className="sh-ws-ghost"
                    onClick={downloadScript}
                    disabled={episodes.length === 0}
                    title={episodes.length === 0 ? '还没有分集，分析完剧本才能下载' : '把所有分集正文拼成一个 txt 下载'}
                  >
                    <IconDownload size={13} />
                    下载剧本
                  </button>
                </div>
              ) : null}
              <div className="sh-script-scroll">
              {summary && !shAnalyzing && scriptTab === 'story' && (
              <div className="sf-workbench-head sf-mb sf-script-controls">
                <div className="sf-workbench-main sf-section-title" style={{ margin: 0 }}>
                  <IconWand size={15} />
                  剧本
                </div>
                <div className="sf-workbench-model-slot">
                  <span className="sf-workbench-model-label">文本模型</span>
                  <div className="sf-workbench-model">
                    <ModelPicker
                      scene="text_generation"
                      value={textModel}
                      onChange={(model) => setProjectModel('text_model', model)}
                      autoDefault={false}
                      disabled={analysisControlsBusy}
                      menuWidth={260}
                    />
                  </div>
                </div>
                <div className="sf-flex sf-script-actions sf-workbench-head-actions" style={{ gap: 10 }}>
                  {episodeCountField}
                  {analyzeButton}
                  {lastEpisode && (
                    <button className="sf-btn" onClick={() => setContinuationFrom(lastEpisode)}
                      disabled={analysisSubmitting || shAnalyzing}
                      title={liveTypes.has('analyze_script') ? '剧本还在分析，分析完再导入后面的内容' : '长篇分批导入：把后面的章节接在最后一集后面'}>
                      <IconPlus size={15} />
                      继续导入下一部分
                    </button>
                  )}
                </div>
              </div>
              )}
              {summary && scriptTab === 'story' && episodeCountHint}

              {liveTypes.has('analyze_script') ? (
                (() => {
                  /* 分析通常要一两分钟：步骤条 + 阶段 + 已用时间 + 预计 + 停止（GenerationProgress），别只转圈 */
                  const task = liveTasks.find((t) => t.task_type === 'analyze_script')
                  return (
                    <div className="sh-analyzing">
                      {task ? (
                        <TaskGenProgress
                          className="sh-genp"
                          task={task}
                          title="剧本分析"
                          fallbackStage="正在拆分人物、场景、道具和分集"
                          stopping={stoppingTaskIds.includes(task.id)}
                          onStop={() => void stopTask(task, '分析剧本', '原文框里的剧本会保留。')}
                        />
                      ) : null}
                      <div className="sh-entry-sub">离开页面不会中断分析。预览内容会在校验后保存。</div>
                    </div>
                  )
                })()
              ) : summary ? (
                <div className="sf-col">
                  {scriptTab === 'story' && (
                  <>
                  <div className="sf-section-title" style={{ marginTop: 6 }}>
                    剧本摘要
                  </div>
                  <div className="sf-script-overview">
                    <div className="sf-script-logline">
                      <span className="sf-script-logline-label">一句话故事</span>
                      <p>{String(storyLogline || '还没有提炼出一句话故事。')}</p>
                    </div>
                    <div className="sf-script-facts">
                      <span className="sf-script-fact">{episodes.length} 集</span>
                      {storyGenre ? (
                        <span className="sf-script-fact">{String(storyGenre)}</span>
                      ) : null}
                      {recognizedType ? (
                        <button
                          type="button"
                          className="sf-script-fact sf-script-fact-btn"
                          onClick={() => {
                            setSettingsFocusField('type')
                            setSettingsOpen(true)
                          }}
                          title="AI 按剧情内容自动归的类，决定写剧本、拆分镜时按哪一类写法；点击可在项目设置里修改"
                        >
                          识别题材：{recognizedType.label}
                        </button>
                      ) : null}
                      {summary.target_audience ? (
                        <span
                          className="sf-script-fact"
                          title={String(summary.target_audience)}
                        >
                          {String(summary.target_audience)
                            .split(/[，,。；;]/)
                            .slice(0, 2)
                            .join(' · ')}
                        </span>
                      ) : null}
                    </div>
                  </div>
                  {[summary.core_hooks, summary.episode_plan_note].some(
                    (value) => value !== null && value !== undefined && String(value).trim(),
                  ) ? (
                    <details className="sf-script-notes">
                      <summary>创作依据</summary>
                      <div className="sf-script-notes-body">
                        {summary.core_hooks ? (
                          <div className="sf-script-note">
                            <span className="sf-script-note-label">核心梗</span>
                            <p>{String(summary.core_hooks)}</p>
                          </div>
                        ) : null}
                        {summary.episode_plan_note ? (
                          <div className="sf-script-note">
                            <span className="sf-script-note-label">集数规划</span>
                            <p>{String(summary.episode_plan_note)}</p>
                          </div>
                        ) : null}
                      </div>
                    </details>
                  ) : null}
                  <ImportedStorySetting summary={summary} config={cfg} />

                  {characters.length > 0 && (
                    <>
                      <div className="sf-section-title" style={{ marginTop: 6 }}>
                        人物小传
                      </div>
                      <div className="sf-grid sf-char-grid" style={{ alignItems: 'start' }}>
                        {characters.map((c, i) => (
                          <div key={i} className={`sf-asset sf-char${openChar === i ? ' on' : ''}`}>
                            <div
                              className="sf-asset-body"
                              role="button"
                              title="点开改这一条人物小传"
                              onClick={() => openCharacter(i)}
                            >
                              <div className="sf-asset-title">
                                {String(c.name ?? '未命名')}
                                {c.role ? (
                                  <span className="sf-tag" style={{ marginLeft: 6 }}>
                                    {String(c.role)}
                                  </span>
                                ) : null}
                                <span className="sf-grow" />
                                <span className="sf-small sf-muted">{openChar === i ? '收起' : '编辑'}</span>
                              </div>
                              <AssetText
                                className="sf-small sf-muted"
                                text={String(c.bio ?? c.appearance ?? c.description ?? '—')}
                                assets={assets}
                              />
                            </div>
                            {openChar === i ? (
                              <div className="sf-char-body" onClick={(e) => e.stopPropagation()}>
                                <input
                                  className="sf-input"
                                  value={cName}
                                  onChange={(e) => setCName(e.target.value)}
                                  placeholder="姓名"
                                />
                                <div className="sf-combo">
                                  <input
                                    className="sf-input"
                                    value={cRole}
                                    onChange={(e) => {
                                      setCRole(e.target.value)
                                      setRoleQuery(e.target.value)
                                      setRoleOpen(true)
                                    }}
                                    onFocus={() => {
                                      setRoleQuery(null)
                                      setRoleOpen(true)
                                    }}
                                    onBlur={() => window.setTimeout(() => setRoleOpen(false), 150)}
                                    placeholder="定位：可直接输入，或从候选里选（主角 / 配角 / 反派…）"
                                  />
                                  {roleOpen ? (
                                    <div className="sf-combo-menu">
                                      {(roleQuery
                                        ? ROLE_OPTIONS.filter((r) => r.includes(roleQuery.trim()))
                                        : ROLE_OPTIONS
                                      ).map((r) => (
                                        <button
                                          key={r}
                                          type="button"
                                          className={`sf-combo-item${r === cRole ? ' on' : ''}`}
                                          onMouseDown={(e) => {
                                            e.preventDefault()
                                            setCRole(r)
                                            setRoleOpen(false)
                                          }}
                                        >
                                          {r}
                                        </button>
                                      ))}
                                      {cRole.trim() && !ROLE_OPTIONS.includes(cRole.trim()) ? (
                                        <div className="sf-combo-hint">将使用自定义定位「{cRole.trim()}」</div>
                                      ) : null}
                                    </div>
                                  ) : null}
                                </div>
                                <AutoTextarea
                                  value={cApp}
                                  onChange={setCApp}
                                  minRows={3}
                                  placeholder="外貌、身份、性格、标志性动作…"
                                />
                                <div className="sf-row" style={{ gap: 8 }}>
                                  <button
                                    className="sf-btn primary"
                                    onClick={() => void saveCharacter(i)}
                                    disabled={cBusy || !charDirty}
                                    title={charDirty ? undefined : '还没有改动'}
                                  >
                                    {cBusy ? '保存中…' : '保存这一条'}
                                  </button>
                                  <button className="sf-btn" onClick={() => void confirmDiscardStoryEdits().then((ok) => { if (ok) setOpenChar(null) })} disabled={cBusy}>
                                    取消
                                  </button>
                                  {charDirty ? <span className="sh-dirty-tag">有改动未保存</span> : null}
                                </div>
                              </div>
                            ) : null}
                          </div>
                        ))}
                      </div>
                    </>
                  )}
                  </>
                  )}

                  {scriptTab === 'outline' && (
                    <div className="sh-outline">
                      {episodes.map((e) => (
                        <div key={e.id} className="sh-outline-row">
                          <div className="sh-outline-idx">第 {e.index} 集</div>
                          <div className="sh-outline-main">
                            {episodeDisplayName(e.index, e.title) === `第 ${e.index} 集` ? null : (
                              <div className="sh-outline-title">{(e.title || '').trim()}</div>
                            )}
                            <div className="sh-outline-syn">{e.synopsis || '—'}</div>
                          </div>
                          <button
                            type="button"
                            className="sh-ws-ghost"
                            onClick={() => {
                              setScriptTab('body')
                              if (openEp !== e.id) openEpisode(e)
                            }}
                          >
                            编辑
                          </button>
                        </div>
                      ))}
                      {lastEpisode ? (
                        <button
                          type="button"
                          className="sh-ws-ghost sh-outline-add"
                          onClick={() => setContinuationFrom(lastEpisode)}
                          disabled={liveTypes.has('analyze_script')}
                          title={liveTypes.has('analyze_script') ? '剧本还在分析，分析完再导入后面的内容' : '长篇分批导入：把后面的章节接在最后一集后面'}
                        >
                          <IconPlus size={13} />
                          继续导入下一部分
                        </button>
                      ) : null}
                    </div>
                  )}

                  {scriptTab === 'body' && (
                  <>
                  <div className="sh-body-head">
                    <button type="button" className="sh-fold" onClick={toggleAllEpisodeScripts}>
                      <span className="sh-ep-arrow">{allEpisodesCollapsed ? '▶' : '▼'}</span>
                      剧本正文
                    </button>
                    <div className="sh-body-desc">
                      每集先按场次写时间、地点、人物、动作与对白，再提取素材，最后拆分镜头。
                    </div>
                  </div>
                  <div className="sf-col sh-body-list" style={{ gap: 8 }}>
                    {episodes.map((e) => (
                      <div key={e.id} className={`sf-ep${openEp === e.id ? ' on' : ''}`}>
                        <div className="sf-ep-head">
                          <button
                            className="sf-ep-toggle"
                            onClick={() => toggleEpisodeScript(e.id)}
                            title={collapsedEps.has(e.id) ? '展开这一集剧本' : '折叠这一集剧本'}
                            aria-expanded={!collapsedEps.has(e.id)}
                          >
                            <span className="sh-ep-arrow">{collapsedEps.has(e.id) ? '▶' : '▼'}</span>
                            <span className="sh-ep-name">{episodeDisplayName(e.index, e.title)}</span>
                            <span className="sf-grow" />
                          </button>
                          <button
                            className="sf-btn ghost sm"
                            onClick={() => openEpisode(e)}
                            title="编辑这一集的标题、梗概和正文"
                          >
                            编辑
                          </button>
                        </div>
                        {collapsedEps.has(e.id) || openEp === e.id ? null : (
                          <>
                            <ScriptMarkNote marked={hasShotMarks(e.script_text)} warnings={scriptWarningsOf(cfg, e)} />
                            {hasShotMarks(e.script_text) ? (
                              <MarkedScriptText text={e.script_text || ''} assets={assets} />
                            ) : (
                              <AssetText
                                className="sf-script"
                                text={e.script_text || '（本集暂无剧本正文）'}
                                assets={assets}
                              />
                            )}
                          </>
                        )}
                        {openEp === e.id ? (
                          <div className="sf-ep-body">
                            <input
                              className="sf-input"
                              value={epTitle}
                              onChange={(ev) => setEpTitle(ev.target.value)}
                              placeholder="这一集的标题"
                            />
                            <AutoTextarea
                              value={epSyn}
                              onChange={setEpSyn}
                              minRows={3}
                              placeholder="这一集的梗概：谁 / 在哪 / 发生了什么 / 结果如何"
                            />
                            {hasShotMarks(epScript) ? <div className="sf-mark-note">{SCRIPT_MARK_TIP}</div> : null}
                            <label className="sf-field">
                              <span className="sf-label">剧本正文</span>
                              <textarea className="sf-textarea" rows={10} maxLength={100000}
                                value={epScript} onChange={(event) => setEpScript(event.target.value)} />
                            </label>
                            <div className="sf-row" style={{ gap: 8 }}>
                              <button
                                className="sf-btn primary"
                                onClick={() => void saveEpisode(e)}
                                disabled={epBusy || !epDirty}
                                title={epDirty ? undefined : '还没有改动'}
                              >
                                保存这一集
                              </button>
                              <button
                                className="sf-btn"
                                onClick={() => void optimizeEpisode(e)}
                                disabled={epBusy}
                                title="让文本模型按全剧大纲重写这一集的标题和梗概，别的集不动"
                              >
                                <IconSpark size={13} />
                                {epOptAt ? '优化中…' : epBusy ? '处理中…' : 'AI 优化这一集'}
                              </button>
                              <button className="sf-btn" onClick={() => void confirmDiscardStoryEdits().then((ok) => { if (ok) setOpenEp(null) })} disabled={epBusy}>
                                取消
                              </button>
                              {epDirty ? <span className="sh-dirty-tag">有改动未保存</span> : null}
                            </div>
                            {epOptAt ? (
                              <GenerationProgress
                                className="sh-genp"
                                compact
                                title="AI 正在优化这一集"
                                status="running"
                                stage="按全剧大纲重写标题和梗概，写完自动填进上面"
                                eta="通常 10–20 秒"
                                startedAt={epOptAt}
                                hideText
                              />
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                    ))}
                  </div>
                  </>
                  )}

                {scriptTab === 'story' && (
                <div
                  {...dropProps}
                  className={`sf-drop${dragOver ? ' on' : ''}`}
                >
                  <div className="sf-section-title" style={{ marginTop: 6 }}>
                    剧本原文
                  </div>
                  <BufferedAutoTextarea
                    value={rawText}
                    onChange={setRawText}
                    minRows={3}
                    placeholder="可继续修改原文后重新分析，也可以把 txt / word 文件拖进来"
                  />
                {dragOver ? <div className="sf-drop-hint">松手就读进来</div> : null}
                </div>
                )}
                </div>
              ) : (
                <div className={`sh-entry${entryMode ? ' is-open' : ''}`}>
                  {!entryMode ? (
                    <div className="sh-entry-empty">
                      <div className="sh-entry-title">这个项目还没有剧本</div>
                      <div className="sh-entry-sub">
                        先放进一份剧本原文，或者用一句话让 AI 写一版故事稿。分析后会自动拆出人物、场景、道具和分集。
                      </div>
                      <div className="sh-entry-actions">
                        <button type="button" className="sh-entry-btn primary" onClick={() => setEntryPick('paste')}>
                          <IconUpload size={15} />
                          粘贴或上传剧本
                        </button>
                        <button type="button" className="sh-entry-btn" onClick={() => setEntryPick('idea')}>
                          <IconSpark size={15} />
                          用一句话让 AI 写
                        </button>
                      </div>
                    </div>
                  ) : entryMode === 'idea' ? (
                    <div className="sh-entry-panel">
                      <div className="sh-entry-head">
                        <span className="sh-entry-label">一句话想法</span>
                        <span className="sf-grow" />
                        <button type="button" className="sh-entry-switch" disabled={ideaBusy}
                          onClick={() => setEntryPick('paste')}>
                          改为粘贴或上传剧本
                        </button>
                      </div>
                      <AutoTextarea
                        value={idea}
                        onChange={setIdea}
                        minRows={3}
                        placeholder="写下人物、冲突或想要的氛围，一句话也可以。例：民国侦探接到一桩失踪案…"
                      />
                      {ideaBusy || (ideaLive && ideaLive.status !== 'done' && ideaLive.status !== 'running' && ideaLive.text) ? (
                        <GenerationProgress
                          className="sh-genp"
                          compact
                          title={ideaBusy ? 'AI 正在写故事稿' : ideaFromSaved ? '上次没写完的故事稿' : ideaLive?.status === 'stopped' ? '已停止的故事稿' : '没写完的故事稿'}
                          status={ideaBusy ? 'running' : ideaLive?.status === 'stopped' ? 'stopped' : 'error'}
                          stage={ideaFromSaved && ideaPartial
                            ? storyPartialStage(ideaPartial)
                            : ideaLive?.streamed === false
                              ? '写好后自动填进原文框，可以先去别的页面'
                              : '边写边显示，写好后自动填进原文框；可以先去别的页面'}
                          stoppedNote={ideaFromSaved ? '上次写到这里就停了，这一段已经自动存在项目里' : undefined}
                          onDiscard={ideaBusy ? undefined : discardIdeaPartial}
                          eta="通常 20–60 秒"
                          startedAt={ideaBusy ? ideaStartedAt : null}
                          text={ideaLive?.text || ''}
                          thinking={ideaBusy && !!ideaLive?.thinking}
                          attemptLabel={ideaLive?.attemptLabel || undefined}
                          error={ideaBusy ? null : ideaLive?.error ?? null}
                          hideText={ideaBusy && ideaLive?.streamed === false}
                          hideBar={!!ideaLive?.text}
                          placeholder="AI 正在构思，写出来的故事会实时显示在这里（思考过程不显示）"
                          maxTextHeight={220}
                          onStop={stopIdeate}
                          onAdopt={adoptIdeaPartial}
                          adoptLabel="填进原文框"
                          onRetry={() => void ideate()}
                        />
                      ) : null}
                      <div className="sh-entry-foot">
                        <span className="sh-draft-state" aria-live="polite">
                          {ideaBusy ? '' : ideaError || '写好的故事稿会填进原文框，确认后再开始分析'}
                        </span>
                        <span className="sf-grow" />
                        <div className="sh-entry-model" title="用哪个文本模型来写">
                          <span className="sh-entry-model-label">文本模型</span>
                          <ModelPicker
                            scene="text_generation"
                            value={textModel}
                            onChange={(model) => setProjectModel('text_model', model)}
                            autoDefault={false}
                            disabled={ideaBusy || liveCount > 0}
                            menuWidth={260}
                          />
                        </div>
                        <button className="sf-btn primary" onClick={() => void ideate()}
                          disabled={ideaBusy || liveCount > 0 || !!ideaError}
                          title={ideaBusy ? '正在写，写完自动填进原文框' : liveCount > 0 ? '有任务在跑，等它结束再写' : ideaError || '调用文本模型写一版故事稿（消耗少量文本额度），写好先填进原文框给你改'}>
                          <IconSpark size={14} />
                          {ideaBusy ? '写作中…' : '帮我写故事'}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="sh-entry-panel">
                      <div className="sh-entry-head">
                        <span className="sh-entry-label">剧本原文</span>
                        <span className="sf-grow" />
                        <button type="button" className="sf-btn sm" onClick={() => scriptFileInput.current?.click()}>
                          <IconUpload size={13} />
                          上传文件
                        </button>
                        <input ref={scriptFileInput} type="file" accept={SCRIPT_ACCEPT} hidden onChange={loadScriptFile} />
                        <button type="button" className="sh-entry-switch" onClick={() => setEntryPick('idea')}>
                          改为一句话让 AI 写
                        </button>
                      </div>
                      <div {...dropProps} onFocus={() => setEntryPick('paste')} className={`sf-drop${dragOver ? ' on' : ''}`}>
                        <BufferedAutoTextarea
                          value={rawText}
                          onChange={setRawText}
                          minRows={10}
                          placeholder="把小说或剧本原文粘贴到这里，也可以把 TXT / DOCX / PDF 文件直接拖进来…"
                        />
                        {dragOver ? <div className="sf-drop-hint">松手就读进来</div> : null}
                      </div>
                      {scriptChars > SCRIPT_CHAR_LIMIT ? (
                        <div className="sh-entry-warn" role="alert">
                          超出单次分析上限 {(scriptChars - SCRIPT_CHAR_LIMIT).toLocaleString()} 字。请分段分析，剩余内容可在分析后通过「继续导入下一部分」追加。
                        </div>
                      ) : null}
                      <div className="sh-entry-foot">
                        {scriptChars > 0 ? <span className="sh-draft-state">{scriptChars.toLocaleString()} 字</span> : null}
                        {scriptChars > 0 || draftDirty || draftState !== 'idle' ? (
                          <span
                            className={`sh-draft-state${draftState === 'saving' || draftDirty ? ' is-saving' : ''}${draftFailed ? ' is-error' : ''}`}
                            aria-live="polite"
                          >
                            {draftFailed ? '草稿保存失败' : draftDirty || draftState === 'saving' ? '草稿保存中…' : '草稿已自动保存'}
                          </span>
                        ) : null}
                        {draftFailed && <button type="button" className="sf-btn sm" onClick={() => void saveDraft()}>重试保存</button>}
                        <span className="sf-grow" />
                        <div className="sh-entry-model" title="用哪个文本模型来分析">
                          <span className="sh-entry-model-label">文本模型</span>
                          <ModelPicker
                            scene="text_generation"
                            value={textModel}
                            onChange={(model) => setProjectModel('text_model', model)}
                            autoDefault={false}
                            disabled={analysisControlsBusy}
                            menuWidth={260}
                          />
                        </div>
                        {episodeCountField}
                        {analyzeButton}
                      </div>
                      {episodeCountHint}
                    </div>
                  )}
                </div>
              )}
              </div>
            </div>
            </>
          )}

          {/* ============ 阶段 2：素材设定（照 shuo 截图：左素材网格 + 右详情） ============ */}
          {stage === 'assets' && (
            <div className={`sh-assets${audioView ? '' : selAssetId && selAssetId === shSelAsset?.id ? ' show-asset-detail' : ' show-asset-list'}`}>
              <div className="sh-assets-left">
                <div className="sh-assets-bar">
                  <div className="sh-asset-tabs" role="group" aria-label="素材分类">
                    {byKind.map((k) => (
                      <button
                        key={k.key}
                        type="button"
                        className={`sh-asset-tab${!audioView && kindTab === k.key ? ' on' : ''}`}
                        aria-pressed={!audioView && kindTab === k.key}
                        onClick={() => {
                          setAudioView(false)
                          setAssetQuery('')
                          setKindTab(k.key)
                          setSelAssetId(null)
                        }}
                      >
                        <span className="ic" aria-hidden="true">{k.key === 'character' ? '♙' : k.key === 'scene' ? '▣' : '◈'}</span>
                        {k.label}
                        <span className="c">{k.items.length}</span>
                      </button>
                    ))}
                    <button
                      type="button"
                      className={`sh-asset-tab${audioView ? ' on' : ''}`}
                      aria-pressed={audioView}
                      onClick={() => {
                        setAudioView(true)
                        setSelAssetId(null)
                      }}
                    >
                      <span className="ic" aria-hidden="true">♫</span>
                      音频
                      <span className="c">{audioTabCount}</span>
                    </button>
                  </div>
                  {/* 11-24：音频页签旁的「绑定角色声音 ⓘ」提示去掉（用户：多余） */}
                  {audioView ? null : (
                    <div className="sh-asset-filter" role="group" aria-label="按出图状态筛选" title="点卡片在右侧编辑；「上传」直接替换形象图，「生成」按提示词出图">
                      {(
                        [
                          ['all', '全部', matchingAssets.length],
                          ['todo', '待生成', matchingAssets.filter((x) => !x.image_url?.trim()).length],
                          ['stale', '待更新', matchingAssets.filter(staleAsset).length],
                          ['failed', '失败', matchingAssets.filter(failedAsset).length],
                          ['done', '已生成', matchingAssets.filter((x) => !!x.image_url?.trim()).length],
                        ] as const
                      ).filter(([k, , n]) => (k !== 'failed' && k !== 'stale') || n > 0 || assetFilter === k).map(([k, label, n]) => (
                        <button key={k} type="button" className={assetFilter === k ? 'on' : ''} aria-pressed={assetFilter === k}
                          onClick={() => { setSelAssetId(null); setAssetFilter(k) }}>
                          {label}
                          <span className="c">{n}</span>
                        </button>
                      ))}
                    </div>
                  )}
                  <span className="sf-grow" />
                  {!audioView && <input type="search" className="sh-asset-search" aria-label="按素材名称或别名搜索"
                    placeholder={`搜索${KIND_LABELS[kindTab]}`} value={assetQuery}
                    onChange={e => { setSelAssetId(null); setAssetQuery(e.target.value) }} />}
                  {!audioView && !assetPickMode && assetFilter === 'stale' && shAssetVisible.length > 0 && (
                    <button type="button" className="sh-ws-ghost light"
                      disabled={liveTypes.has('analyze_script') || liveTypes.has('extract_assets')}
                      onClick={() => void regeneratePicked(true)}
                      title="只重新生成当前筛选出的旧图，提交前会确认素材和模型">
                      更新图片（{shAssetVisible.length}）
                    </button>
                  )}
                  {assetPickMode ? (
                    <>
                      <span className="sh-asset-picked">已选 {visiblePicked.length}</span>
                      <button
                        type="button"
                        className="sh-ws-ghost"
                        onClick={() => void extractAll(kindTab)}
                        disabled={liveTypes.has('analyze_script') || liveTypes.has('extract_assets')}
                        title={
                          liveTypes.has('extract_assets')
                            ? '上一批素材还在出图，完成后再点；想马上出这几张可以勾选后点「生成所选」'
                            : liveTypes.has('analyze_script')
                              ? '剧本还在分析，分析完再出图'
                              : '只给还没出图 / 失败的出图，已生成的不重新生成'
                        }
                      >
                        {liveTypes.has('extract_assets') ? '出图中…' : '生成未出图'}
                      </button>
                      <button
                        type="button"
                        className="sh-ws-ghost light"
                        onClick={() => void regeneratePicked()}
                        disabled={!visiblePicked.length}
                        title={assetPicked.length ? '给勾选的素材重新出图（会先确认，消耗出图额度）' : '先在卡片上勾选要出图的素材'}
                      >
                        生成所选
                      </button>
                      <button
                        type="button"
                        className="sh-ws-ghost"
                        onClick={() => {
                          setAssetPickMode(false)
                          setAssetPicked([])
                        }}
                      >
                        取消
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="sh-ws-ghost"
                      disabled={audioView || shAssetVisible.length === 0}
                      onClick={() => {
                        setAssetPickMode(true)
                        setAssetPicked(shAssetVisible.map((x) => x.id))
                      }}
                    >
                      全选
                    </button>
                  )}
                </div>

              {assets.length > 0 && !audioView && (assetFilter !== 'stale' || liveTypes.has('extract_assets')) &&
              !(
                assetRunStats.ready === assets.length &&
                !assetRunStats.running &&
                !assetRunStats.queued &&
                !assetRunStats.failed
              ) ? (
                <div
                  className={`sf-asset-run-strip${assetRunStats.running ? ' live' : ''}${
                    assetRunStats.failed ? ' has-failure' : ''
                  }`}
                  role="status"
                  aria-live="polite"
                >
                  <span className="sf-asset-run-dot" aria-hidden />
                  <strong>
                    {assetRunStats.running
                      ? `正在生成 ${assetRunStats.running} 个`
                      : assetRunStats.queued
                        ? '准备下一张'
                        : assetRunStats.failed
                          ? `${assetRunStats.failed} 个生成失败`
                          : assetRunStats.ready === assets.length
                            ? '全部素材已生成'
                            : `全部分类还有 ${assetRunStats.waiting} 个待生成`}
                  </strong>
                  <span className="sf-asset-run-current">
                    {assetRunStats.runningNames.length
                      ? assetRunStats.runningNames.slice(0, 2).join('、') +
                        (assetRunStats.runningNames.length > 2 ? ' 等' : '')
                      : assetRunStats.queued
                        ? `${assetRunStats.queued} 个排队中`
                        : assetRunStats.failed
                          ? assetRunStats.ready < assets.length ? '点「全部生成」补齐失败和待生成的素材' : '可在素材卡片上重新生成'
                          : ''}
                  </span>
                  <div
                    className="sf-asset-run-meter"
                    role="progressbar"
                    aria-label="素材生成进度"
                    aria-valuemin={0}
                    aria-valuemax={assets.length}
                    aria-valuenow={assetRunStats.ready}
                  >
                    <i
                      style={{
                        width: `${Math.round((assetRunStats.ready / Math.max(1, assets.length)) * 100)}%`,
                      }}
                    />
                  </div>
                  <b>
                    {assetRunStats.ready}/{assets.length}
                  </b>
                  {liveTypes.has('extract_assets') ? (
                    <button
                      type="button"
                      className="sf-asset-run-btn"
                      disabled={stoppingAssets}
                      onClick={() => void stopAssetRun()}
                      title="停止批量出图：已生成的保留，排队中的取消"
                    >
                      {stoppingAssets ? '停止中…' : '停止'}
                    </button>
                  ) : assets.length - assetRunStats.ready > 0 ? (
                    <button
                      type="button"
                      className="sf-asset-run-btn primary"
                      disabled={liveTypes.has('analyze_script')}
                      onClick={() => void extractAll()}
                      title={liveTypes.has('analyze_script') ? '剧本还在分析，分析完再出图' : '给所有还没有形象图的素材出图，已生成的不重新生成'}
                    >
                      全部生成（{assets.length - assetRunStats.ready}）
                    </button>
                  ) : null}
                </div>
              ) : null}

                {/* 11-27：音频页换成项目音频库（列表在这里，右侧详情画进 .sh-audio-slot） */}
                {audioView ? (
                  <AudioLibrary
                    projectId={id}
                    characters={characterAssets}
                    onAssetSaved={(a) => setAssets((prev) => prev.map((x) => (x.id === a.id ? a : x)))}
                    onCount={setAudioLibCount}
                  />
                ) : null}
                <div className="sh-asset-grid" style={audioView ? { display: 'none' } : undefined}>
                  {!audioView && (assetFilter !== 'all' || query) && shAssetVisible.length === 0 ? (
                    <div className="sh-asset-grid-empty">
                      {query ? '没有匹配的素材' : assetFilter === 'stale' ? '当前分类没有待更新的图片' : assetFilter === 'failed' ? '当前分类没有出图失败的素材' : assetFilter === 'todo' ? `${KIND_LABELS[kindTab]}都已经有形象图了` : `还没有已生成的${KIND_LABELS[kindTab]}`}
                      <button type="button" className="sh-ws-ghost" onClick={() => { setAssetQuery(''); setAssetFilter('all') }}>查看全部</button>
                    </div>
                  ) : null}
                  {shAssetVisible.map((a) => {
                    const runState = assetRunStates.get(a.id)
                    const isRunning = runState === 'running' || a.status === 'generating'
                    const isQueued = runState === 'queued'
                    const isFailed = !isRunning && !isQueued && a.status === 'failed'
                    const isUploading = uploadingAssetId === a.id
                    const role = a.kind === 'character' ? shRoleOf.get(a.name) || '' : ''
                    const picked = assetPicked.includes(a.id)
                    const staleReason = assetImageStale(a)
                    const voiceSrc = assetVoiceSource(a, voices)
                    return (
                      <AssetCardFrame
                        key={a.id}
                        phase={isRunning || isQueued ? 'busy' : isFailed ? 'failed' : a.image_url ? 'done' : 'idle'}
                        data-asset-id={a.id}
                        className={`sh-acard${shSelAsset?.id === a.id ? ' on' : ''}${picked ? ' picked' : ''}${a.image_url ? ' has-img' : ''}`}
                        data-state={isRunning ? 'running' : isQueued ? 'queued' : isFailed ? 'failed' : 'idle'}
                        aria-busy={isRunning || isQueued}
                        aria-pressed={assetPickMode ? picked : shSelAsset?.id === a.id}
                        role="button"
                        tabIndex={0}
                        title={a.description ? `${a.name}：${a.description}` : a.name}
                        onKeyDown={(e) => {
                          if (e.target !== e.currentTarget || (e.key !== 'Enter' && e.key !== ' ')) return
                          e.preventDefault()
                          e.currentTarget.click()
                        }}
                        onContextMenu={(e) => {
                          e.preventDefault()
                          setAssetContextMenu(a.image_url ? { asset: a, x: e.clientX, y: e.clientY } : null)
                        }}
                        onClick={() => {
                          setAssetContextMenu(null)
                          if (assetPickMode) {
                            setAssetPicked((prev) => (prev.includes(a.id) ? prev.filter((x) => x !== a.id) : [...prev, a.id]))
                          } else {
                            setSelAssetId(a.id)
                          }
                        }}
                      >
                        <div className="sh-acard-media">
                          {a.image_url ? (
                            <img src={thumbUrl(a.image_url, 480)} alt={a.name} loading="lazy" decoding="async" />
                          ) : (
                            <span className="sh-acard-wait" aria-label={isRunning ? '生成中' : isQueued ? '排队中' : isFailed ? '生成失败' : '待生成'}>
                              <i className="ic" aria-hidden="true">
                                {isRunning || isUploading ? <span className="sf-spin" /> : isFailed ? '!' : <IconPlus size={14} />}
                              </i>
                              {isUploading ? '上传中…' : isRunning ? assetRunningLabel(liveTasks, a.id) : isQueued ? '排队中' : isFailed ? '生成失败，可重试' : '还没有图 · 点「生成」或「上传」'}
                            </span>
                          )}
                          {a.image_url && (isRunning || isQueued) ? (
                            <span className="sh-acard-badge">{isRunning ? assetRunningLabel(liveTasks, a.id, '生成中') : '排队中'}</span>
                          ) : null}
                          {staleReason && !isRunning && !isQueued && !audioView ? (
                            <button
                              type="button"
                              className="sh-acard-stale"
                              disabled={isUploading}
                              title={`${staleReason.text}。点这里按当前提示词重新生成（会先确认）。`}
                              onClick={(e) => {
                                e.stopPropagation()
                                void regenerateAsset(a)
                              }}
                            >
                              {staleReason.short}
                            </button>
                          ) : null}
                          {assetPickMode ? (
                            <span className={`sh-pick${picked ? ' on' : ''}`}>{picked ? <IconCheck size={11} /> : null}</span>
                          ) : null}
                          <div className="sh-acard-name">
                            <b>{a.name}</b>
                            {role ? <span className={`sh-role ${shRoleClass(role)}`}>{role}</span> : null}
                            {analysisOrphans.has(a.id) ? (
                              <span
                                className="sh-acard-orphan"
                                title="重新分析时没出现，但已有图或声音，所以保留了；不需要可以手动删除"
                              >
                                本次分析没提到
                              </span>
                            ) : null}
                            {voiceSrc?.url ? <VoicePlayButton url={voiceSrc.url} label={voiceSrc.label} className="sh-acard-vplay" /> : null}
                          </div>
                        </div>
                        <div className="sh-acard-desc">{a.description || '还没有描述'}</div>
                        <div className="sh-acard-foot">
                          {audioView ? (
                            <span className={`sh-acard-voice${voiceSrc ? ' ok' : ''}`}>
                              ♪ {voiceSrc?.label || '还没选音色'}
                            </span>
                          ) : (
                            <>
                              <button
                                type="button"
                                disabled={isUploading || isRunning}
                                title={a.image_url ? '上传一张图，替换当前形象图' : '上传已有图片作为形象图'}
                                onClick={(e) => {
                                  e.stopPropagation()
                                  assetUploadTarget.current = a
                                  assetUploadRef.current?.click()
                                }}
                              >
                                <IconUpload size={12} />
                                {isUploading ? '上传中…' : '上传'}
                              </button>
                              <button
                                type="button"
                                className="gen"
                                disabled={isRunning || isQueued || isUploading}
                                title={isRunning ? '正在生成，完成后自动刷新' : isQueued ? '已在队列里，马上轮到' : a.image_url ? '按提示词重新生成一张' : '按提示词生成形象图'}
                                onClick={(e) => {
                                  e.stopPropagation()
                                  void regenerateAsset(a)
                                }}
                              >
                                {isRunning ? <span className="sf-spin" /> : <IconSpark size={12} />}
                                {isRunning ? '生成中' : isQueued ? '排队中' : a.image_url ? '重新生成' : '生成'}
                              </button>
                            </>
                          )}
                          <span className="sf-grow" />
                          {/* 11-27：多套形象，照 SHUO 卡片右下角的「1/1」：当前是第几套 / 共几套 */}
                          {!audioView && (a.looks?.length || 0) > 0 ? (
                            <span
                              className="sh-acard-looks"
                              title={`共 ${a.looks?.length} 套形象，出片用当前这套；在右侧详情里切换`}
                            >
                              {Math.max(0, (a.looks || []).findIndex((l) => l.url === a.image_url) + 1)}/{a.looks?.length}
                            </span>
                          ) : null}
                        </div>
                      </AssetCardFrame>
                    )
                  })}
                  {!audioView ? (
                    <button
                      type="button"
                      className={`sh-acard sh-acard-add${assetDropOver ? ' drag' : ''}`}
                      disabled={!!assetImport}
                      title={`新建${KIND_LABELS[kindTab]}；也可以把多张图片一起拖进来，每张建一个${KIND_LABELS[kindTab]}`}
                      onClick={() => {
                        setNewKind(kindTab)
                        setAddOpen(true)
                      }}
                      onDragOver={(e) => {
                        if (!Array.from(e.dataTransfer.types).includes('Files') || assetImport) return
                        e.preventDefault()
                        setAssetDropOver(true)
                      }}
                      onDragLeave={() => setAssetDropOver(false)}
                      onDrop={(e) => {
                        setAssetDropOver(false)
                        if (!e.dataTransfer.files.length) return
                        e.preventDefault()
                        void bulkCreateAssets(Array.from(e.dataTransfer.files), kindTab)
                      }}
                    >
                      {assetImport ? (
                        <span className="sh-acard-add-t">正在导入 {assetImport.done}/{assetImport.total}…</span>
                      ) : (
                        <>
                          <span className="sh-acard-add-t">{assetDropOver ? `松手导入为${KIND_LABELS[kindTab]}` : `新建${KIND_LABELS[kindTab]}`}</span>
                          <span className="sh-acard-add-s">可拖入多张图片批量创建</span>
                        </>
                      )}
                    </button>
                  ) : null}
                </div>
                <input
                  ref={assetUploadRef}
                  type="file"
                  accept="image/*"
                  hidden
                  onChange={(e) => {
                    const f = e.target.files?.[0]
                    const target = assetUploadTarget.current
                    e.target.value = ''
                    if (f && target) void uploadAssetImage(target, f)
                  }}
                />
                {assetContextMenu ? (
                  <div
                    className="sf-canvas-context-menu"
                    role="menu"
                    aria-label="素材操作"
                    style={{
                      /* 靠近窗口右 / 下边缘时往左 / 往上翻，菜单不出屏 */
                      left: Math.max(8, Math.min(assetContextMenu.x, window.innerWidth - 208)),
                      top: assetContextMenu.y + 60 > window.innerHeight
                        ? Math.max(8, assetContextMenu.y - 56)
                        : assetContextMenu.y,
                      position: 'fixed',
                    }}
                    onClick={(e) => e.stopPropagation()}
                  >
                    <button
                      type="button"
                      role="menuitem"
                      className="is-danger"
                      onClick={() => void clearAssetImage(assetContextMenu.asset)}
                    >
                      <IconTrash size={14} />
                      <span className="sf-context-label">清空生成内容</span>
                    </button>
                  </div>
                ) : null}
              </div>
              <div className="sh-assets-right">
                {!audioView && selAssetId && shSelAsset?.id === selAssetId && (
                  <button type="button" className="sh-ws-ghost sh-asset-back" onClick={() => {
                    const card = document.querySelector<HTMLElement>(`[data-asset-id="${CSS.escape(selAssetId)}"]`)
                    setSelAssetId(null)
                    requestAnimationFrame(() => card?.focus())
                  }}>← 返回{KIND_LABELS[kindTab]}列表</button>
                )}
                {audioView ? (
                  <div className="sh-side sh-audio-slot" />
                ) : shSelAsset ? (
                  <AssetSidePanel
                    key={shSelAsset.id}
                    saveBeforeLeave={saveAssetBeforeLeave}
                    projectId={id}
                    asset={shSelAsset}
                    role={shSelAsset.kind === 'character' ? shRoleOf.get(shSelAsset.name) || '' : ''}
                    running={assetRunStates.get(shSelAsset.id) === 'running' || assetRunStates.get(shSelAsset.id) === 'queued'}
                    voices={voices}
                    voiceGroups={voiceGroups}
                    imageModel={shSelAsset.kind === 'character' && useSheet ? SHEET_MODEL : imageModel}
                    imageLabel={imageLabel}
                    onImageLabel={setImageLabel}
                    onImageModel={(model) => selectAssetModel(shSelAsset.kind, model)}
                    sheetSize={sheetSize}
                    setSheetSize={setSheetSize}
                    onSaved={(a) => setAssets((prev) => prev.map((x) => (x.id === a.id ? a : x)))}
                    onDeleted={(aid) => setAssets((prev) => prev.filter((x) => x.id !== aid))}
                  />
                ) : (
                  <div className="sh-side sh-side-empty">
                    {assets.length ? (
                      '当前列表没有可查看的素材'
                    ) : (
                      <>
                        <div>
                          还没有素材。
                          <br />
                          分析剧本后会自动拆出角色、场景和道具，也可以手动新建。
                        </div>
                        <div className="sh-side-empty-acts">
                          <button type="button" className="sh-ws-ghost light" onClick={() => void goStage('script')}>
                            去故事设定分析剧本
                          </button>
                          <button
                            type="button"
                            className="sh-ws-ghost"
                            onClick={() => {
                              setNewKind(kindTab)
                              setAddOpen(true)
                            }}
                          >
                            手动新建{KIND_LABELS[kindTab]}
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* ============ 阶段 3：视频生成 ============ */}
          {stage === 'video' && (
            <div className="sf-manual">
              {/* 一级页：每集一张卡（缩略图 + 完成进度），点进去才是分镜 / 片段。
                  对齐参考站 —— 集数多的时候先选集，不要一进来就砸一整屏分镜。 */}
              {!epDetail ? (
                <div className="sh-sb">
                  <div className="sh-sb-head">
                    <div>
                      <div className="sh-sb-eyebrow">剧本拆分结果</div>
                      <div className="sh-sb-title">分镜脚本</div>
                      <div className="sh-sb-desc">
                        {sbH3Target
                          ? 'H3 默认按 15 秒一段拆分，每段包含多个镜头。短稿不凑时长。已有片段不会自动重拆。'
                          : '逐场设计分镜并自动调整。已生成的片段可随时查看、编辑和制作视频。'}
                      </div>
                    </div>
                    <div className="sh-sb-tools">
                      <div className="sh-pill sh-pill-tool sh-sb-format" title="分镜提示词格式跟着视频模型走：选哪个视频模型，就按它的格式写提示词">
                        <span className="pre" aria-live="polite">{savingVideoModel ? '正在保存模型…' : <>分镜格式{sbFormat ? <> · <b className="fmt">{sbFormat}</b></> : '跟随视频模型'}</>}</span>
                        <ModelPicker
                          scene="video_generation"
                          value={videoModel}
                          onPromptFormat={setSbFormat}
                          onH3ReferenceWorkflow={setSbH3Target}
                          onChange={(model) => changeVideoModel(model)}
                          autoDefault={false}
                          includeComfyWorkflows
                          dark
                          menuWidth={300}
                        />
                      </div>
                      {!episodes.length ? null : sbPickMode ? (
                        <button type="button" className="sh-ws-ghost" onClick={() => { setSbPickMode(false); setSbPicked([]) }}>
                          取消
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="sh-ws-ghost"
                          onClick={() => { setSbPickMode(true); setSbPicked(episodes.map((e) => e.id)) }}
                        >
                          全选
                        </button>
                      )}
                      {/* 一个分镜都没拆时，生成分镜只留底栏和分集卡上的入口 */}
                      {!episodes.length || shNoStoryboard ? null : (
                        <button
                          type="button"
                          className="sh-ws-ghost"
                          disabled={!episodes.length || liveTypes.has('analyze_script')}
                          title={liveTypes.has('analyze_script') ? '剧本还在分析，分析完再拆分镜' : !episodes.length ? '还没有分集' : '给选中（未选时为全部）还没有分镜的分集拆分镜；已有分镜的分集不会被覆盖。会调用文本模型、消耗文本额度（剧本里已用【】和 @ 分好镜的集直接切分，不调模型）'}
                          onClick={() => void batchStoryboard()}
                        >
                          {(() => {
                            /* 11-27：写明会拆几集（只算还没分镜的），0 集时提示已拆完 */
                            const pool = sbPickMode && sbPicked.length ? sbPicked : episodes.map((e) => e.id)
                            const n = pool.filter((eid) => (epStats[eid]?.total ?? 0) === 0).length
                            return n ? `${sbPickMode && sbPicked.length ? '拆选中' : '拆剩下'}的 ${n} 集` : '都已拆完'
                          })()}
                        </button>
                      )}
                    </div>
                  </div>
                  {epStatsLoading && !episodes.length ? (
                    <Loading />
                  ) : episodes.length ? (
                    <div className="sh-sb-grid">
                      {episodes.map((e) => {
                        const s = epStats[e.id]
                        const inEp = (a: ProjectAsset) => assetInEpisode(a, e, importParts)
                        const cnt = (k: string) => assets.filter((a) => a.kind === k && inEp(a)).length
                        const picked = sbPicked.includes(e.id)
                        /* 这一集正在拆分镜：卡片跟着任务显示阶段和进度（用户：状态呢），别还写「未生成分镜 · 0%」 */
                        const sbTask = liveTasks.find((t) =>
                          (t.payload as Record<string, unknown> | null)?.episode_id === e.id &&
                          (t.task_type === 'generate_storyboard' || (t.task_type === 'auto_episode' && !(s && s.total > 0))))
                        const sbQueued = !!sbTask && (sbTask.status === 'pending' || sbTask.status === 'queued')
                        const sbPct = sbTask ? Math.max(2, Math.min(99, Math.round(Number(sbTask.progress) || 0))) : 0
                        const unfinished = !sbTask && !!s && s.total > 0 && !s.ok
                        return (
                          <div
                            key={e.id}
                            className={`sh-sb-card${picked ? ' picked' : ''}`}
                            role="button"
                            tabIndex={0}
                            onKeyDown={(ev) => {
                              if (ev.target !== ev.currentTarget || (ev.key !== 'Enter' && ev.key !== ' ')) return
                              ev.preventDefault()
                              ev.currentTarget.click()
                            }}
                            onClick={async () => {
                              if (sbPickMode) {
                                setSbPicked((prev) => (prev.includes(e.id) ? prev.filter((x) => x !== e.id) : [...prev, e.id]))
                                return
                              }
                              if (await selectEpisode(e.id)) setEpDetail(true)
                            }}
                          >
                            <div className="sh-sb-bg">
                              {s?.thumb ? <img src={thumbUrl(s.thumb, 480)} alt="" loading="lazy" decoding="async" /> : null}
                            </div>
                            <div className="sh-sb-top">
                              {sbPickMode ? (
                                <span className={`sh-pick${picked ? ' on' : ''}`}>{picked ? <IconCheck size={11} /> : null}</span>
                              ) : sbTask ? (
                                <span className={`sh-sb-badge run${sbQueued ? ' warn' : ''}`}>{sbQueued ? '排队中' : s && s.total > 0 ? '重拆分镜中' : '拆分镜中'}</span>
                              ) : s && s.total === 0 ? (
                                <span className="sh-sb-badge gray">还没拆分镜</span>
                              ) : s?.split_mismatch ? (
                                <span
                                  className="sh-sb-badge warn"
                                  title="本集分镜不符合 H3 的 15 秒多镜头规则。重拆会替换原分镜、提示词和成片关联，视频文件仍在素材库。"
                                >
                                  要按 H3 重拆
                                </span>
                              ) : unfinished ? (
                                <span className="sh-sb-badge warn">出片未完成</span>
                              ) : s?.ok ? (
                                <span className="sh-sb-badge ok">已完成</span>
                              ) : null}
                              <span className="sf-grow" />
                              {!sbPickMode && !sbTask && s && s.total > 0 ? (
                                <button
                                  type="button"
                                  className="sh-sb-regen"
                                  title="清掉这一集现有分镜，按剧本重新拆分（会先确认）"
                                  onClick={(ev) => {
                                    ev.stopPropagation()
                                    startEpisodeAction(e.id, 'storyboard')
                                  }}
                                >
                                  ↻ 重拆本集
                                </button>
                              ) : null}
                            </div>
                            {unfinished ? (
                              <div className="sh-sb-note">
                                分镜已拆好，还有 {(s?.total ?? 0) - (s?.ready ?? 0)} 段待出片。点进这一集，在时间轴上选中要出的片段生成即可，已完成的不用重出。
                              </div>
                            ) : null}
                            <div className="sh-sb-info">
                              <div className="sh-sb-ep">第 {e.index} 集</div>
                              {/* 集名为空或只是「第N集」时不再重复显示大标题 */}
                              {episodeDisplayName(e.index, e.title) === `第 ${e.index} 集` ? null : (
                                <div className="sh-sb-name">{(e.title || '').trim()}</div>
                              )}
                              <div className="sh-sb-count">
                                角色 {cnt('character')} · 场景 {cnt('scene')} · 道具 {cnt('prop')}
                              </div>
                              <div className={`sh-sb-bar${sbTask ? ' run' : ''}`}>
                                <i style={sbTask ? progressBarStyle(sbQueued ? 2 : sbPct, true) : { width: `${s?.pct ?? 0}%` }} />
                                <b>{sbTask ? (sbQueued ? '' : `${sbPct}%`) : `${s?.pct ?? 0}%`}</b>
                              </div>
                              {sbTask ? (
                                <div className="sh-sb-stats run" title={sbTask.stage || ''}>
                                  <span className="st">{sbQueued ? '排队中，马上开始拆分镜' : sbTask.stage || '正在拆分镜'}</span>
                                </div>
                              ) : (
                                <div className="sh-sb-stats">
                                  <span><IconFilm size={12} /> {s?.total ?? 0} 个片段</span>
                                  <span><IconFilm size={12} /> 视频 {s?.ready ?? 0}/{s?.total ?? 0}</span>
                                </div>
                              )}
                              <div className="sh-sb-enter">
                                {/* 继续出片：点进这一集在时间轴上选片段出；卡片上只在还没拆分镜时保留「拆分镜」 */}
                                {sbTask ? (
                                  <span className="sh-sb-cont is-running" aria-live="polite">{s && s.total > 0 ? '重拆分镜中…' : '拆分镜中…'}</span>
                                ) : s && s.total > 0 ? null : (
                                  <button
                                    type="button"
                                    className="sh-sb-cont"
                                    onClick={(ev) => {
                                      ev.stopPropagation()
                                      startEpisodeAction(e.id, 'storyboard')
                                    }}
                                    title="只给这一集拆分镜"
                                  >
                                    拆本集
                                  </button>
                                )}
                                <span className="sh-sb-enter-t">
                                  <IconEdit size={13} /> 进入编辑 <IconChevron size={12} />
                                </span>
                              </div>
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  ) : (
                    <Empty
                      title={shAnalyzing || analysisSubmitting ? '正在分析剧本' : '还没有分集'}
                      hint={shAnalyzing || analysisSubmitting ? '分析完成后会自动显示分集。' : '在「故事设定」里分析剧本，分集后就能在这里拆分镜。'}
                      action={<button type="button" className="sh-foot-btn primary" onClick={() => goStage('script')}>前往故事设定</button>}
                    />
                  )}
                </div>
              ) : (
              <>
              <div className="sf-manual-body">
                {/* 左栏（照 shuo 截图）：本集素材 / 片段帧 / 总素材，点素材弹出轻量预览（编辑去素材设定），点帧切到对应分镜 */}
                <aside className="sh-ed-left">
                  {(() => {
                    const epAssets = assets.filter((a) => assetInEpisode(a, curEp, importParts))
                    const frameGroups = clips
                      .map((c, i) => ({
                        no: String(i + 1).padStart(2, '0'),
                        items: c.fragments.flatMap((f) =>
                          [
                            f.first_frame_url ? { id: `${f.id}-a`, frag: f.id, url: f.first_frame_url, label: '首帧' } : null,
                            f.last_frame_url ? { id: `${f.id}-b`, frag: f.id, url: f.last_frame_url, label: '尾帧' } : null,
                          ].filter((x): x is { id: string; frag: string; url: string; label: string } => !!x),
                        ),
                      }))
                      .filter((g) => g.items.length > 0)
                    const frameCount = frameGroups.reduce((n, g) => n + g.items.length, 0)
                    const list = edTab === 'all' ? assets : epAssets
                    return (
                      <>
                        <div className="sh-ed-tabs" role="group" aria-label="素材来源">
                          {(
                            [
                              ['ep', '本集素材', epAssets.length],
                              ['frames', '片段帧', frameCount],
                              ['all', '总素材', assets.length],
                            ] as const
                          ).map(([k, label, n]) => (
                            <button
                              key={k}
                              type="button"
                              className={`sh-ed-tab${edTab === k ? ' on' : ''}`}
                              onClick={() => setEdTab(k)}
                            >
                              {label} <span>{n}</span>
                            </button>
                          ))}
                        </div>
                        <div className="sh-ed-hint">
                          {edTab === 'frames'
                            ? '点帧图切换到对应片段，查看它的提示词和视频结果'
                            : '点素材预览形象和声音，可插入或拖入提示词作为参考'}
                        </div>
                        <div className="sh-ed-list">
                          {edTab === 'frames' ? (
                            frameGroups.length ? (
                              frameGroups.map((g) => (
                                <div key={g.no} className="sh-ed-group">
                                  <div className="sh-ed-group-t">片段{g.no} · {g.items.length} 项</div>
                                  <div className="sh-ed-thumbs">
                                    {g.items.map((it) => (
                                      <button
                                        key={it.id}
                                        type="button"
                                        className={`sh-ed-thumb${it.frag === currentId ? ' on' : ''}`}
                                        onClick={() => selectFragment(it.frag)}
                                        title={`片段${g.no} · ${it.label}`}
                                      >
                                        <img src={thumbUrl(it.url, 240)} alt="" loading="lazy" decoding="async" />
                                        <span>片段{g.no} · {it.label}</span>
                                      </button>
                                    ))}
                                  </div>
                                </div>
                              ))
                            ) : (
                              <div className="sh-ed-empty">还没有片段帧，出片后会出现在这里</div>
                            )
                          ) : list.length ? (
                            <>
                              {KINDS.map((k) => {
                                const items = list.filter((a) => a.kind === k.key)
                                if (!items.length) return null
                                return (
                                  <div key={k.key} className="sh-ed-group">
                                    <div className="sh-ed-group-t">{k.label} <span>{items.length}</span></div>
                                    <div className="sh-ed-thumbs">
                                      {items.map((a) => {
                                        const preview = clipPreview(a)
                                        return <div key={a.id} className="sh-ed-thumb-wrap">
                                    <button
                                      type="button"
                                      className={`sh-ed-thumb${assetPeek?.id === a.id ? ' on' : ''}`}
                                      data-peek-anchor={a.id}
                                      draggable
                                      onDragStart={(e) => {
                                        setAssetPeek(null)
                                        e.dataTransfer.setData('application/x-shuo-asset', a.id)
                                        e.dataTransfer.effectAllowed = 'copy'
                                      }}
                                      onClick={(e) => {
                                        const rect = e.currentTarget.getBoundingClientRect()
                                        setAssetPeek((cur) => (cur?.id === a.id ? null : { id: a.id, rect }))
                                      }}
                                      aria-haspopup="dialog"
                                      aria-expanded={assetPeek?.id === a.id}
                                      title={`${KIND_LABELS[a.kind] || '素材'} · ${a.name}（点开预览，可拖入提示词）`}
                                    >
                                      {preview.imageUrl ? (
                                        <img src={thumbUrl(preview.imageUrl, 240)} alt="" loading="lazy" decoding="async" />
                                      ) : (
                                        <i>{KINDS.find((k) => k.key === a.kind)?.ph || '◆'}</i>
                                      )}
                                      <span>{a.name}</span>
                                    </button>
                                    {/* 角色试听：和素材设定页同一个按钮 / 全局播放器；放在卡片外层（不嵌进可拖拽的按钮），
                                        点它不会打开预览、不会插入提示词、也拖不动卡片 */}
                                    {preview.voice?.url ? <VoicePlayButton url={preview.voice.url} label={preview.voice.label} className="sh-ed-vplay" /> : null}
                                    {!preview.imageUrl ? (
                                      <button
                                        type="button"
                                        className="sh-ed-gen"
                                        title="还没有形象图，去素材设定生成"
                                        onClick={() => openAssetInSettings(a.id)}
                                      >
                                        去生成
                                      </button>
                                    ) : null}
                                  </div>
                                      })}
                                    </div>
                                  </div>
                                )
                              })}
                            </>
                          ) : (
                            <div className="sh-ed-empty">这一集还没有素材</div>
                          )}
                        </div>
                        {(() => {
                          const peek = assetPeek && edTab !== 'frames' ? assets.find((x) => x.id === assetPeek.id) : null
                          if (!peek || !assetPeek) return null
                          const isCharacter = peek.kind === 'character'
                          const { imageUrl, voice: peekVoice } = clipPreview(peek)
                          return (
                            <AssetPeek
                              asset={{
                                id: peek.id,
                                name: peek.name,
                                kindLabel: KIND_LABELS[peek.kind] || '素材',
                                imageUrl,
                                voiceText: isCharacter
                                  ? peekVoice?.label || '还没选声音，去素材设定选音色或上传'
                                  : undefined,
                                voice: peekVoice?.url ? peekVoice : null,
                              }}
                              anchor={assetPeek.rect}
                              canInsert={!!currentClipApi}
                              insertHint="这一段还没有提示词，先点时间轴上方的「生成提示词」"
                              onInsert={() => {
                                appendAssetRefs([peek])
                                setAssetPeek(null)
                              }}
                              onEdit={() => openAssetInSettings(peek.id)}
                              onClose={closeAssetPeek}
                            />
                          )
                        })()}
                      </>
                    )
                  })()}
                </aside>
                {/* 主工作区：只保留当前分镜的提示词与预览。 */}
                <div className="sf-col" style={{ gap: 14 }}>
                  <div className="sf-card">
                    {!currentClip ? (
                      <div className="sh-ed-empty-main">
                        <div className="t">{fragments.length === 0 ? '这一集还没有分镜' : '已有分镜，继续生成时会自动编排'}</div>
                        <div className="s">
                          {fragments.length === 0
                            ? '按剧本正文拆出分镜后，就可以逐段写提示词、出片。'
                            : '在时间轴上点选一段片段，就能写提示词、出片。'}
                        </div>
                        {fragments.length === 0 ? (() => {
                          /* 拆镜要一到几分钟：显示任务自己报的阶段、进度和已用时间，别只写「生成中…」（用户：看不出进度） */
                          const sbTask = episodeLiveTasks.find((t) => t.task_type === 'generate_storyboard')
                            || episodeLiveTasks.find((t) => t.task_type === 'auto_episode')
                          if (!sbTask) {
                            return (
                              <>
                              <button className="sh-foot-btn primary" onClick={generateStoryboard} disabled={episodeBusy || !episodeId || isStarting(`/episodes/${episodeId}/storyboard`)}>
                                {isStarting(`/episodes/${episodeId}/storyboard`) ? '正在提交…' : taskLocks.structure ? '正在拆分镜…' : '拆本集分镜'}
                              </button>
                              {sbCkptHere ? (
                                <StoryboardRestartToggle done={sbCkptHere.done} total={sbCkptHere.total} checked={sbFromScratch}
                                  disabled={episodeBusy} onChange={setSbFromScratch} />
                              ) : null}
                              </>
                            )
                          }
                          const isAuto = sbTask.task_type === 'auto_episode'
                          return (
                            <div className="sh-sb-progress" role="status" aria-live="polite">
                              <TaskGenProgress
                                className="sh-genp"
                                task={sbTask}
                                title={isAuto ? '一键成片' : 'AI 正在拆分镜'}
                                fallbackStage="正在拆分镜"
                                stopping={stoppingTaskIds.includes(sbTask.id)}
                                onStop={() => void stopTask(sbTask, isAuto ? '一键成片' : '拆分镜', isAuto ? '已经写好、出好的片段会保留。' : '这一集会回到没有分镜的状态。')}
                              />
                              <div className="sh-sb-progress-foot">
                                剧本越长、段数越多越久；完成后自动显示分镜，可以先离开这个页面，回来接着看进度
                              </div>
                            </div>
                          )
                        })() : null}
                      </div>
                    ) : (
                      <>
                    {/* 主工作区：左提示词，右预览。 */}
                    <div
                      className={`sf-clip-split${previewExpanded ? ' is-preview-expanded' : ''}`}
                      /* 预览列宽 / 框子比例都读它（见 app.css 的 .sf-clip-split） */
                      style={{ '--sf-ar': aspectNumber } as React.CSSProperties}
                    >
                    <div className="sf-col sf-prompt-column" ref={promptColumn} style={{ gap: 12 }}
                      onKeyDown={e => {
                        if (e.defaultPrevented || e.nativeEvent.isComposing || e.keyCode === 229 ||
                            !e.currentTarget.contains(e.target as Node)) return
                        if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 's' &&
                            (e.target as Element).closest('.sf-prompt-area')) {
                          e.preventDefault()
                          if (!e.repeat) void savePrompt()
                        }
                        if (editingWide && e.key === 'Escape' && !refPickOpen && !aiAdjOpen &&
                            !document.querySelector('[role="dialog"], .mp-layer, [role="listbox"], [role="menu"]')) {
                          e.preventDefault()
                          e.stopPropagation()
                          toggleEditor()
                        }
                      }}>
                    {(() => {
                      const refAssets = (currentClipApi?.referenced_asset_ids || [])
                        .map((rid) => assets.find((a) => a.id === rid))
                        .filter((a): a is ProjectAsset => !!a)
                      const refImages = refAssets.filter(a => clipPreview(a).imageUrl)
                      const no = String(currentClipNumber ?? '').padStart(2, '0')
                      /* 有提示词、且有镜头描述或分镜原文时才提供「分镜描述」视图；正在手改原文时保持在原文 */
                      const canDesc = !!currentClipApi?.prompt?.trim() && !(officialNote && !currentClipApi?.shots?.length) && hasShotView(currentClipApi, currentClip?.fragments || [])
                      const showDesc = canDesc && promptView === 'desc' && !promptDirty
                      const styleName = styleByKey(String(cfg.style_key || ''))?.label || (cfg.style_prompt ? '自定义风格' : '未设风格')
                      const ffMode = currentClip ? firstFrameModeOf(currentClip.fragments) : 'auto'
                      const referenceItem = (a: ProjectAsset, i: number) => {
                        const look = clipLookOf(a, currentClipApi, curEp?.index ?? null).look
                        const shown = look?.url || a.image_url
                        const alternate = look && look.url !== a.image_url
                        const title = `参考图 ${i + 1} · ${a.name}${alternate ? `（${look.label || '另一套形象'}）` : ''}`
                        return (
                          <div key={a.id} className="sh-ref-item" role={i < referenceLimit ? 'listitem' : undefined}>
                            <button type="button" className={i < referenceLimit ? `sh-ref-slot filled${alternate ? ' has-look' : ''}` : 'sh-ref-thumb'}
                              data-preview-url={shown} data-preview-title={title}
                              aria-label={`${title}，点击编辑素材`} onClick={() => openAssetInSettings(a.id)}>
                              <img src={thumbUrl(shown, 160)} alt={a.name} loading="lazy" decoding="async" />
                              {i < referenceLimit && <span>{i + 1}</span>}
                            </button>
                            <button type="button" className="sh-ref-remove" aria-label={`移除参考图 ${a.name}`}
                              disabled={currentPromptBusy} onClick={() => void savePrompt(true, a)}
                              title={currentPromptBusy ? '正在写提示词，完成后可移除' : `从当前片段移除「${a.name}」的所有图片引用，保留原素材和正文`}>×</button>
                          </div>
                        )
                      }
                      return (
                        <>
                          <div className="sh-ed-head">
                            <div className="sh-ed-title" title={currentClipApi?.title || current?.shot_no || ''}>
                              片段 {no}
                              {clipStale && !currentClipBusy ? (
                                <span className="sf-stale-label" title="提示词改了，或上一段重新出过片（这一段接它的尾帧）；当前成片是旧的，重新生成后才对得上">成片过期</span>
                              ) : null}
                              {currentClipApi?.prompt_stale && !currentPromptBusy ? (
                                <span className="sf-stale-label" title="分镜或素材改过，这一段的提示词还是按旧内容写的">提示词已过期，请重新生成</span>
                              ) : null}
                            </div>
                            <div className="sh-ed-chips">
                              <span title={String(cfg.style_prompt || '')}>{styleName}</span>
                              <span>{ratio}</span>
                              {/* 「提示词格式 · 工作流名」芯片已去掉：和底部视频模型选择框重复（用户：多余） */}
                              {currentClipDur ? <span>{currentClipDur}s</span> : null}
                            </div>
                            {currentClipApi && (
                              <div className="sh-editor-layout">
                                {editingWide && clips.length > 1 && (
                                  <div className="sh-editor-step" role="group" aria-label="切换编辑片段">
                                    <button type="button" aria-label="编辑上一片段" disabled={!currentClipNumber || currentClipNumber === 1}
                                      onClick={() => onClipSelect((currentClipNumber || 1) - 2)}><ChevronLeft size={16} /></button>
                                    <span>{currentClipNumber} / {clips.length}</span>
                                    <button type="button" aria-label="编辑下一片段" disabled={!currentClipNumber || currentClipNumber >= clips.length}
                                      onClick={() => onClipSelect(currentClipNumber || 0)}><ChevronRight size={16} /></button>
                                  </div>
                                )}
                                <button ref={editorToggle} type="button" onClick={toggleEditor} aria-expanded={editingWide}
                                  aria-label={editingWide ? '收起编辑' : '展开编辑'} title={editingWide ? '收起编辑（Esc）' : '展开分镜与提示词编辑区'}>
                                  {editingWide ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
                                  {editingWide && '收起编辑'}
                                </button>
                              </div>
                            )}
                            <div className="sh-ed-meta">
                              <div className="sh-ed-tools">
                                {canDesc ? (
                                  <div className="sh-ed-view" role="group" aria-label="提示词视图">
                                    <button type="button" className={showDesc ? 'on' : ''} aria-pressed={showDesc}
                                      onClick={() => setPromptView('desc')} title="按镜头看画面、动作和台词（中文）">分镜描述</button>
                                    <button type="button" className={showDesc ? '' : 'on'} aria-pressed={!showDesc}
                                      onClick={() => { if (!pendingShotEdit()) setPromptView('raw') }} title="查看 / 手改发给视频模型的完整提示词">完整提示词</button>
                                  </div>
                                ) : null}
                                {promptReview ? (
                                  <button type="button" className="sh-ed-mini primary" onClick={() => setReviewOpen(true)}>
                                    {promptReview === 'conflict' ? '版本冲突' : '已找回草稿'}，核对两稿
                                  </button>
                                ) : promptSaveFailed ? (
                                  <button type="button" className="sh-ed-mini" onClick={() => void savePrompt()}>保存失败，重试</button>
                                ) : null}
                                {h3ReferenceWorkflow && currentClipApi?.prompt && id && episodeId ? (
                                  <H3ReadyBadge projectId={id} episodeId={episodeId} clipId={currentClipApi.id}
                                    version={`${currentClipApi.version}:${currentClipApi.prompt.length}:${currentClipApi.shots?.length ?? 0}`} />
                                ) : null}
                                {/* 复制 / 历史版本 / 英文预览 / 字数 / 已手动修改 收进一个「⋯」菜单（用户：这一排太挤） */}
                                {currentClipApi || promptLength ? (
                                  <div className={`sh-pill sh-ed-more${promptCopied ? ' is-copied' : ''}`}>
                                    <ChipSelect
                                      dark
                                      value=""
                                      placeholder={promptCopied ? '已复制' : '⋯'}
                                      title={[
                                        '更多操作（复制、历史版本）',
                                        promptLength ? `提示词 ${promptLength} 字` : '',
                                        currentClipApi?.prompt_edited ? '完整提示词被手动改过，重新生成会覆盖（旧稿进历史版本）' : '',
                                      ].filter(Boolean).join(' · ') || '更多'}
                                      align="right"
                                      menuWidth={230}
                                      options={[
                                        { value: 'copy', label: '复制提示词', meta: promptLength ? `${promptLength} 字` : undefined, disabled: !promptLength },
                                        { value: 'history', label: '提示词历史版本', disabled: !currentClipApi },
                                        { value: 'mark_good', label: showDesc ? '存为满意做法（分镜）' : '存为满意做法',
                                          disabled: !currentClipApi?.prompt?.trim() },
                                        { value: 'mark_issue', label: showDesc ? '记录问题（分镜）' : '记录问题',
                                          disabled: !currentClipApi?.prompt?.trim() },
                                        ...(h3ReferenceWorkflow && currentClipApi?.prompt
                                          ? [{ value: 'english', label: '英文预览', disabled: !!englishPreview }]
                                          : []),
                                        ...(currentClipApi?.prompt_edited
                                          ? [{ value: 'edited', label: '已手动修改 · 重新生成会覆盖', disabled: true }]
                                          : []),
                                      ]}
                                      onChange={(v) => {
                                        if (v === 'copy') void copyClipPrompt()
                                        else if (v === 'history') void selectAfterSaving(() => setClipVerOpen(true))
                                        else if (v === 'english') void previewEnglishPrompt()
                                        else if (v === 'mark_good' || v === 'mark_issue') {
                                          setFeedback({ stage: showDesc ? 'shots' : 'clip', kind: v === 'mark_good' ? 'good' : 'issue' })
                                        }
                                      }}
                                    />
                                  </div>
                                ) : null}
                                {/* 失焦保存时别挪动刚按下的「更多」，否则松开鼠标无法展开菜单。 */}
                                {savingPrompt || savingVideoModel ? <span className="sf-prompt-saving" aria-live="polite">{savingVideoModel ? '正在保存模型…' : '保存中…'}</span> : null}
                              </div>
                              <div className="sh-ed-counts">
                                {currentClipApi && <button type="button" className="sh-voice-open" aria-label="核对图片与造型"
                                  aria-haspopup="dialog" title="查看角色造型、场景和未选用的参考图"
                                  onClick={e => {
                                    e.currentTarget.closest('.sf-clip-split')?.querySelectorAll('video').forEach(v => v.pause())
                                    setShotReplay(null)
                                    setPictureReviewOpen(true)
                                  }}>图片核对 <b>{refImages.length}</b></button>}
                                {currentClipApi && <button type="button" className="sh-voice-open" ref={voiceReviewTrigger}
                                  aria-haspopup="dialog" aria-label="核对台词与音色" title="逐镜核对台词、口型和参考音频"
                                  onClick={e => {
                                    e.currentTarget.closest('.sf-clip-split')?.querySelectorAll('video').forEach(v => v.pause())
                                    setShotReplay(null)
                                    setVoiceReviewOpen(true)
                                  }}>音频核对</button>}
                                <span>视频：<b>{renderVersionCount}</b></span>
                              </div>
                            </div>
                          </div>
                          <ClipReferenceBox clipId={currentClipApi?.id}
                            className={`sf-prompt-box sh-ed-box${currentClipApi ? ' is-editing' : ''}`}
                            onDragOverCapture={(e) => {
                              if (e.dataTransfer.types.includes('application/x-shuo-asset')) e.preventDefault()
                            }}
                            onDropCapture={(e) => {
                              const aid = e.dataTransfer.getData('application/x-shuo-asset')
                              if (!aid) return
                              e.preventDefault()
                              e.stopPropagation()
                              const asset = assets.find((x) => x.id === aid)
                              if (asset) appendAssetRefs([asset])
                            }}
                          >
                            <div className="sh-ref-row" ref={refPickRef}>
                              <div className="sh-ref-grid" role="list" aria-label="参考图">
                                {/* 只显示已有的参考图，后面一个「+」添加位（以前固定画 9 格，空的「参考图 4–9」是噪音） */}
                                {refImages.slice(0, referenceLimit).map(referenceItem)}
                                {refImages.length < referenceLimit ? (
                                  <div role="listitem" className="sh-ref-item">
                                    <button type="button" className="sh-ref-slot sh-ref-add"
                                      title={currentClipApi ? `搜索或批量添加参考图（还能加 ${referenceLimit - refImages.length} 张）` : '先生成提示词'}
                                      aria-label="添加参考图" aria-haspopup="dialog" aria-expanded={refPickOpen}
                                      disabled={!currentClipApi || currentPromptBusy}
                                      onClick={() => void selectAfterSaving(() => setRefPickOpen(true))}>
                                      <IconPlus size={14} />
                                    </button>
                                  </div>
                                ) : null}
                              </div>
                              <div className="sh-ref-extra">
                                {refImages.slice(referenceLimit).map((a, i) => referenceItem(a, i + referenceLimit))}
                              </div>
                              <div className="sh-aiadj-wrap" ref={aiAdjRef}>
                                <button type="button" className={`sh-ai-adjust${aiAdjOpen ? ' is-open' : ''}`}
                                  aria-haspopup="dialog"
                                  onClick={() => toggleAiAdjust()}
                                  disabled={!currentClipApi || !!promptBlockReason([currentClipApi.id]) || currentPromptBusy}
                                  aria-expanded={aiAdjOpen}
                                  title={(currentClipApi && promptBlockReason([currentClipApi.id])) || '带上你的要求，让 AI 按这一段的分镜重写视频提示词'}>
                                  <span aria-hidden="true">✦</span> AI 调整
                                </button>
                                {/* 11-26：灰掉时把原因直接写在按钮下面（灰按钮的悬停提示很多浏览器不显示；用户：不能点击么） */}
                                {currentClipApi && !aiAdjOpen && promptBlockReason([currentClipApi.id]) ? (
                                  <span className="sh-aiadj-why" role="note">{promptBlockReason([currentClipApi.id])}</span>
                                ) : null}
                                {aiAdjOpen && currentClipApi && (
                                  <PromptAdjustDialog key={currentClipApi.id} number={clipNoOf(currentClipApi)}
                                    takeKey={historyUrl ? markKey(user?.id, id, currentClipApi.id, historyUrl) : ''}
                                    source={refsToNames(promptDraft, assets)} stale={adjustmentStale}
                                    draft={aiAdjDraft} onChange={updateAdjustment} target={aiAdjTarget} model={textModel}
                                    onModel={model => setProjectModel('text_model', model)}
                                    busy={aiAdjBusy} error={aiAdjError}
                                    blocked={promptBlockReason([currentClipApi.id]) || (currentPromptBusy || episodeBusy ? '请等待当前任务完成' : '')}
                                    onSubmit={() => void submitAiAdjust()}
                                    onClose={() => {
                                      setAiAdjOpen(false)
                                      aiAdjRef.current?.querySelector<HTMLButtonElement>('.sh-ai-adjust')?.focus()
                                    }} />
                                )}
                              </div>
                            </div>
                            {currentClipApi && id && episodeId ? (
                              <ClipLookPicker key={currentClipApi.id} projectId={id} episodeId={episodeId} clip={currentClipApi}
                                clips={clipsApi} fragments={fragments} assets={assets} voices={voices} episodeIndex={curEp?.index}
                                numbers={clipNumbers} isProcessing={c => taskLocks.prompts.has(c.id) || taskLocks.blockedClips.has(c.id)
                                  || promptWaits.has(c.index) || c.source_segment_ids.some(fid => taskLocks.reserved.has(fid) || taskLocks.rendering.has(fid))}
                                disabled={currentPromptBusy || !!renderStep || !!savingLookIds.length || !!savingShotIds.length
                                  || taskLocks.structure || currentEpisodeAutoLive || otherProjectTaskBusy}
                                onSaving={setSavingLookIds}
                                beforeSave={async () => {
                                  if (pendingShotEdit()) return false
                                  if ((promptUserEditedRef.current || promptSaveRef.current) && !(await savePrompt(true))) return false
                                  return aliveRef.current && activeEpisodeRef.current === episodeId
                                }}
                                onDone={() => activeEpisodeRef.current === episodeId && loadFragments(episodeId, true, true)} />
                            ) : null}
                            <div className="sh-ed-editor">
                              {currentClipApi && !currentPromptBusy ? (
                                <OfficialPromptNote key={`note-${currentClipApi.id}`} warnings={officialNote?.warnings}
                                  prompt={promptDirty ? promptDraft : currentClipApi.prompt || ''}
                                  duration={currentClipApi.duration_sec} shots={currentClipApi.shots || []} />
                              ) : null}
                              {currentPromptBusy ? (() => {
                                /* 写提示词：显示是哪个任务在写、到哪一步、已用多久、能停（一键成片里写的也认） */
                                const cid = currentClipApi?.id
                                const promptTask = episodeLiveTasks.find((t) => {
                                  const pl = (t.payload || {}) as Record<string, unknown>
                                  if (t.task_type !== 'generate_clip_prompt' || pl.h3_preview_workflow) return false
                                  const ids = Array.isArray(pl.clip_ids) ? pl.clip_ids.map(String) : []
                                  return !ids.length || (!!cid && ids.includes(cid))
                                }) || episodeLiveTasks.find((t) => t.task_type === 'auto_episode' && (t.result as Record<string, unknown> | null)?.prompt_active_id === cid)
                                if (!promptTask) {
                                  return (
                                    <div className="sf-prompt-loading" role="status" aria-label="正在写分镜提示词">
                                      <span className="sf-spin" />
                                      <span className="sf-prompt-loading-t">正在写这一段的提示词，写完自动显示</span>
                                    </div>
                                  )
                                }
                                const batchIds = ((promptTask.payload || {}) as Record<string, unknown>).clip_ids
                                const many = promptTask.task_type === 'auto_episode' || !Array.isArray(batchIds) || batchIds.length !== 1
                                return (
                                  <div className="sf-prompt-loading is-genp">
                                    <TaskGenProgress
                                      className="sh-genp"
                                      compact
                                      task={promptTask}
                                      title={promptTask.task_type === 'auto_episode' ? '一键成片 · 正在写这一段的提示词' : '正在写这一段的提示词'}
                                      fallbackStage="写完自动显示，可以先看别的片段"
                                      stopping={stoppingTaskIds.includes(promptTask.id)}
                                      onStop={() => void stopTask(
                                        promptTask,
                                        promptTask.task_type === 'auto_episode' ? '一键成片' : '写提示词',
                                        many ? '这一批里还没写完的片段也会一起停下，已经写好的保留。' : '这一段的旧稿保留不变。',
                                      )}
                                    />
                                  </div>
                                )
                              })() : currentClipApi && showDesc ? (
                                <ClipShotsView key={`shots-${currentClipApi.id}`} clip={currentClipApi} fragments={currentClip?.fragments || []} assets={assets}
                                  replay={shotReplay}
                                  onReplay={historyUrl && !previewVersion && !editingWide ? changeReplay : undefined}
                                  episodeIndex={curEp?.index}
                                  onEdit={currentPromptBusy || episodeBusy ? undefined : editClipShot}
                                  onSetShotCharacters={currentPromptBusy || episodeBusy || renderStep ? undefined : setShotCharacterRefs} />
                              ) : currentClipApi ? (
                                <BufferedPromptEditor
                                  value={promptDraft}
                                  onBuffer={bufferPrompt}
                                  onChange={changePromptDraft}
                                  assets={promptAssets}
                                  onBlur={() => { if (!promptSaveFailed && !promptReview) void savePrompt(true) }}
                                />
                              ) : (
                                <div className="sf-small sf-muted" style={{ padding: 12 }}>
                                  还没有提示词。点时间轴上方的「生成提示词」，先按当前分镜写出视频提示词（需要可用的文本模型）。
                                </div>
                              )}
                            </div>
                            <div className="sh-ed-bar">
                              <div className="sh-pill sh-ed-model">
                                <ModelPicker
                                  scene="video_generation"
                                  value={episodeVideoModelValue}
                                  onChange={(model) => { if (episodeId) changeVideoModel(model, episodeId) }}
                                  onH3ReferenceWorkflow={setH3ReferenceWorkflow}
                                  /* 跟随项目时下拉显示「跟随项目设置」，这里清空，确认框里退回「项目默认视频模型」 */
                                  onSelectedLabel={(label) => setVideoModelLabel(label === '跟随项目设置' ? '' : label)}
                                  /* 11-27：以前是 autoDefault={!episodeVideoModelValue}：项目和这一集都没选视频模型时，
                                     下拉会自己挑「上次用过」的模型写进 episode_video_models，用户不知道，拆分镜也跟着按它拆。
                                     改成不自动挑：空值 = 跟随项目设置（出片时后端按项目 / 系统默认取），按钮上写明实际会用哪个。 */
                                  autoDefault={false}
                                  /* 只为让按钮显示「默认 · xxx」/「未选视频模型」，格式名这里用不上 */
                                  onPromptFormat={() => undefined}
                                  includeComfyWorkflows
                                  disabled={currentEpisodeAutoLive}
                                  dark
                                  menuWidth={300}
                                />
                              </div>
                              <span className="sh-ed-sep" />
                              <div className="sh-pill sh-ed-mode">
                                <button type="button" className="sf-cs-btn" title="首帧设置与参考方式" aria-haspopup="dialog"
                                  disabled={!currentClipApi || !!renderStep || taskLocks.structure || currentPromptBusy}
                                  onClick={openFrameSettings}>
                                  {ffMode === 'manual' ? '手动首帧' : ffMode === 'none' ? '只用参考图' :
                                    ffMode === 'first_last' ? '首尾帧' : '自动衔接'}
                                  <ChevronDown size={13} />
                                </button>
                              </div>
                              {/* 11-24：编辑区的「☰ 出片分辨率 / 更多生成选项」去掉（用户：没啥用）。分辨率在项目设置里改；U24 这类带放大节点的工作流清晰度由工作流钉死，这里改了也不生效 */}
                              <span className="sf-grow" />
                              {editingWide && !showDesc && !currentPromptBusy && (
                                <span className="sh-editor-saved" title="Ctrl + S 或 ⌘ + S 保存完整提示词">
                                  {promptLength} 字{!savingPrompt && !promptReview && !promptSaveFailed && (promptDirty ? ' · 待保存' : ' · 已保存')}
                                </span>
                              )}
                              {/* 「全选」挪进时间轴「片段管理」菜单：它选的是整集片段（批量操作），不是这一段里的东西 */}
                            </div>
                          </ClipReferenceBox>
                        </>
                      )
                    })()}
                    </div>
                    <div className="sf-col sf-preview-column" style={{ gap: 0 }}>
                    {current ? (
                      <>
                        {/* 出片期间**不替换播放器**：别的镜在跑，不该连已经出好的片都看不了
                            （用户报「生成中不能影响播放之前的吧」）。只有重新拆镜时才让位 ——
                            那时候分镜本身正在被清掉，播放器的数据是脏的。 */}
                        {taskLocks.structure ? (
                          <Loading text={clipsApi.length ? '正在按剧本重拆这一集：左边和下面还是旧的分镜，拆完会整批换成新的并自动刷新，现在不用改它们' : '正在按剧本拆镜，完成后自动刷新'} />
                        ) : (
                          <>
                          {/* 「内容已修改 / 正在重新生成，当前播放旧版视频」提示条已去掉：
                              片段标题旁的「需重出」标记和底部片段卡已经说明状态，预览区只放画面。 */}
                          {!previewVersion ? <FragmentPlayer
                            clips={clips}
                            emptyHint={previewHint}
                            ratio={ratio}
                            current={current}
                            onSelect={selectFragment}
                            onPlayingChange={setPlayerPlaying}
                            suspended={reelOpen}
                            replay={shotReplay}
                            onReplay={changeReplay}
                            expanded={previewExpanded}
                            /* 「放大 / 缩小预览」按钮已去掉（用户：多余）：预览区默认就是放大的，
                               不传 onToggleExpanded，播放器就不渲染那个按钮。 */
                            /* 已有整段成片优先播放，没有才按成员镜头连播。 */
                            clipVideos={clipVideos}
                          /> : (() => {
                            const v = previewVersion
                            const label = `V${String(renderVersions.length - pvVer).padStart(2, '0')}`
                            const when = v.created_at ? new Date(v.created_at).toLocaleString('zh-CN', { hour12: false }) : ''
                            const promptNote = !previewText ? '未保存提示词' : differentRefs
                              ? (samePrompt ? '提示词相同，素材引用不同' : '提示词和素材引用均不同')
                              : samePrompt ? '提示词与当前一致' : '提示词与当前不同'
                            const details = [v.model_label, when, pvVerDur ? `${pvVerDur.toFixed(1)} 秒` : ''].filter(Boolean).join(' · ')
                            return (
                              <div className="sh-pv-ver" role="region" aria-label={`历史成片 ${label}`}>
                                <video key={v.video_url} src={videoUrl(v.video_url)} controls autoPlay playsInline
                                  onLoadedMetadata={(e) => setPvVerDur(e.currentTarget.duration || 0)} />
                                <div className="sh-pv-ver-bar">
                                  <div className="sh-pv-ver-info">
                                    <b>{label} · 历史版本</b>
                                    <span className="m" title={details}>{details}</span>
                                    <span>{promptNote}</span>
                                  </div>
                                  <label className="sh-pv-ver-check" title={!canRestorePrompt ? promptNote : '当前提示词和素材引用会存进历史'}>
                                    <input type="checkbox" checked={pvVerWithPrompt && canRestorePrompt} disabled={!canRestorePrompt || pvVerBusy}
                                      onChange={(e) => setPvVerWithPrompt(e.target.checked)} />
                                    {differentRefs ? (samePrompt ? '同时恢复当时的素材引用' : '同时恢复提示词和素材引用') : '同时恢复当时的提示词'}
                                  </label>
                                  <div className="sh-pv-ver-actions">
                                    <button type="button" className="primary" disabled={pvVerBusy || !v.id || currentClipApi?.video_status === 'rendering'}
                                      onClick={() => void adoptPreviewVersion()}
                                      title={currentClipApi?.video_status === 'rendering' ? '这一段正在出片，等完成后再切换' : '把这一版换成当前版本，现在的当前版本存进历史'}>
                                      {pvVerBusy ? '处理中…' : '设为当前'}
                                    </button>
                                    <button type="button" className="danger" disabled={pvVerBusy || !v.id} onClick={() => void deletePreviewVersion()}>删除此版本</button>
                                    <button type="button" disabled={pvVerBusy} onClick={() => setPvVersionId(null)}>回到当前</button>
                                  </div>
                                </div>
                              </div>
                            )
                          })()}
                          </>
                        )}
                        {(() => {
                          const ci = currentClip ? clips.indexOf(currentClip) : -1
                          const go = (k: number) => {
                            const g = clips[k]
                            const t = g?.fragments.find((f) => f.video_url) ?? g?.fragments[0]
                            if (t) selectFragment(t.id)
                          }
                          return (
                            <>
                              <button type="button" className="sh-pv-nav prev" disabled={ci <= 0}
                                onClick={() => go(ci - 1)} aria-label="上一个片段" title="上一个片段">‹</button>
                              <button type="button" className="sh-pv-nav next" disabled={ci < 0 || ci >= clips.length - 1}
                                onClick={() => go(ci + 1)} aria-label="下一个片段" title="下一个片段">›</button>
                            </>
                          )
                        })()}
                        <div className="sh-pv-foot">
                          {previewState?.tone === 'err' && episodeId && failedClips.length > 0 && !previewVersion && (
                            <button type="button" className="sh-pv-failure" aria-haspopup="dialog"
                              onClick={() => setFinder({ episode: episodeId, failures: true })}>失败详情</button>
                          )}
                          {subtitles.length > 0 ? (
                            <button type="button" className="sh-pv-flag" aria-haspopup="dialog"
                              aria-label={'复核疑似字幕 ' + subtitles.length + ' 处'} title="暂停到第一处疑似字幕，逐段复核"
                              onClick={e => openMarkers(e.currentTarget, subtitles[0].at / 100)}>疑似字幕 · {subtitles.length} 处</button>
                          ) : <span>{previewVersion ? <em className="sh-pv-foot-old">导出和一键成片使用当前版</em> : '视频结果'}</span>}
                          <div className="sh-pv-ver-nav">
                            {historyClipId && reviewUrl && (
                              <button type="button" className="sh-compare-trigger" aria-label="审片标记" aria-haspopup="dialog"
                                title="在这一帧记录口型、角色或场景问题，复制返修清单"
                                onClick={e => openMarkers(e.currentTarget)}>标记</button>
                            )}
                            {nearestCut && !previewVersion && (
                              <button type="button" className="sh-compare-trigger" aria-label="接戏对照" aria-haspopup="dialog"
                                title="对照相邻片段的尾帧和首帧，播放切点前后" onClick={e => {
                                  e.currentTarget.closest('.sf-preview-column')?.querySelectorAll('video').forEach(v => v.pause())
                                  setCutNumber(nearestCut.before.number)
                                }}>接戏</button>
                            )}
                            {currentTake && otherTakes.length > 0 && (
                              <button type="button" className="sh-compare-trigger" aria-label="对比成片" aria-haspopup="dialog"
                                title="与历史版同步播放，检查画面和口型" disabled={pvVerBusy || taskLocks.structure}
                                onClick={e => {
                                  e.currentTarget.closest('.sf-preview-column')?.querySelectorAll('video').forEach(v => v.pause())
                                  setCompareId((otherTakes.find(v => v.id === pvVersionId) ?? otherTakes[0]).id)
                                }}>对比</button>
                            )}
                            <button type="button" aria-label="更早的一版" title="更早的一版"
                              disabled={pvVerBusy || pvVer >= renderVersions.length - 1} onClick={() => setPvVersionId(renderVersions[pvVer + 1].id)}>‹</button>
                            <button type="button" onClick={() => setVersionsOpen(true)} title="查看全部成片版本列表"
                              disabled={!currentClipApi}>
                              {renderVersionCount && (historyUrl || previewVersion)
                                ? `${renderVersionCount - Math.max(0, pvVer)}/${renderVersionCount}` : `${renderVersionCount} 版`}
                            </button>
                            <button type="button" aria-label="更新的一版" title="更新的一版"
                              disabled={pvVerBusy || !previewVersion} onClick={() => setPvVersionId(renderVersions[pvVer - 1]?.id ?? null)}>›</button>
                          </div>
                        </div>
                      </>
                    ) : null}
                    </div>
                    </div>
                      </>
                    )}
                  </div>
                  {/* 分镜导航 */}
                  {fragments.length > 0 && (
                    <div className={`sf-timeline${pickedClipIds.length ? ' sh-picking' : ''}`}>
                      <div className="sf-clip-pickbar sh-tl-head">
                        <div className="sh-tl-left">
                          <span className="sh-tl-total" title={`${clips.length} 个片段（${fragments.length} 个镜头）· 已出片 ${readyStoryboardCount}`}>
                            {totalClock(fragments)}
                          </span>
                          {playerPlaying && currentClip ? (
                            <span className="sf-clip-now" role="status" aria-live="polite">
                              <IconPlay size={11} />
                              播放中
                            </span>
                          ) : null}
                          {(() => {
                            const multi = pickedClipIds.length > 0
                            const sel = multi ? pickedClipIds : currentClipApi ? [currentClipApi.id] : []
                            if (!sel.length) return null
                            const selClips = clipsApi.filter((clip) => sel.includes(clip.id))
                            const single = !multi && !!currentClipApi
                            const promptWhy = promptBlockReason(sel)
                            const startingPrompt = isStarting('/clips/prompts')
                            const renderWhy = single ? singleRenderReason() : pickedRenderReason()
                            const deleteWhy = episodeBusy ? '有任务在跑，跑完才能删除' : changingFragments ? '正在调整片段，稍等' : ''
                            const noPrompt = selClips.length > 0 && selClips.every((clip) => !clip.prompt?.trim())
                            /* 打磨16：还没提示词时「生成视频」是灰的，原来不写原因；「生成提示词」也灰时先说它为什么灰 */
                            const waiting = single && currentPromptWait
                            const why = waiting ? previewState?.hold : renderStep ? '' : promptWhy || (noPrompt ? '先点「生成提示词」，写好提示词才能出片' : renderWhy)
                            /* p11：原位「停止出片」——所选片段正在出（或在这次出片的队列里）就把「生成视频」换成停止；
                               多选时所选都没在出（出的是被连续生成带出来的后段）也要能停：交给右边那颗独立按钮 */
                            const inPlaceStop = episodeRenderRoots.length > 0 && (single
                              ? waiting || currentClipBusy || currentClipApi?.video_status === 'rendering'
                              : selClips.some((clip) => clip.video_status === 'rendering' || clip.source_segment_ids.some((fid) => busyFragmentIds.has(fid))))
                            const videoLabel = renderLabel || (single
                              ? currentClipBusy || currentClipApi?.video_status === 'rendering' ? '生成中…'
                                  : videoModelsReady === false ? '先配置视频模型'
                                    : currentClipApi?.video_url ? '重新生成视频' : '生成视频'
                              : '生成视频')
                            return (
                              <>
                                <button type="button" className="sh-tl-picked" title="查找片段，按状态筛选或多选"
                                  aria-label={`查找片段，${single ? '当前片段 ' + clipNoOf(currentClipApi as Clip) : '已选 ' + sel.length + ' 个片段'}`}
                                  aria-haspopup="dialog" onClick={() => episodeId && setFinder({ episode: episodeId })}>
                                  <Search size={13} aria-hidden />
                                  {single ? `片段 ${clipNoOf(currentClipApi as Clip)}` : <>已选 {sel.length}<span className="sh-tl-count-unit"> 个片段</span></>}
                                </button>
                                <button type="button" className={`sh-tl-btn${noPrompt ? ' primary' : ''}`}
                                  disabled={!!promptWhy || pickingClips || startingPrompt}
                                  title={promptWhy || '按分镜写所选片段的提示词（每段调用 1 次文本模型；旧稿存进提示词历史版本）'}
                                  onClick={() => void generatePickedPrompts(sel)}>{startingPrompt ? '正在提交提示词…' : noPrompt ? '生成提示词' : '重新生成提示词'}</button>
                                {/* 11-25 晚：正在出片时这个按钮直接变「停止出片」（用户：生成中也要能随时取消，ComfyUI 一起停） */}
                                {inPlaceStop ? (
                                  <button type="button" className="sh-tl-btn danger" disabled={stoppingRender}
                                    title={waiting ? '只停止这批连续生成，保留写稿任务' : '停止正在出的片和后面排队的片（已出完的保留，云机上的生成也一起停）'}
                                    onClick={() => void stopEpisodeRender(selClips)}>{stoppingRender ? '正在停止…' : waiting ? '■ 停止等待' : '■ 停止出片'}</button>
                                ) : (
                                <button type="button" className={`sh-tl-btn${noPrompt ? '' : ' primary'}`}
                                  disabled={!!renderWhy || !!renderStep || pickingClips}
                                  title={renderWhy || '用当前提示词、参考图和视频模型出片（多段按片段顺序）'}
                                  onClick={() => void (single ? generateCurrentClip() : renderReadyClips(pickedRerenderClips))}>{videoLabel}</button>
                                )}
                                <button type="button" className="sh-tl-btn danger"
                                  disabled={!!deleteWhy}
                                  title={deleteWhy || '删除所选片段'}
                                  onClick={() => {
                                    const ids = new Set(selClips.flatMap((clip) => clip.source_segment_ids))
                                    void removeFragments(fragments.filter((fragment) => ids.has(fragment.id)))
                                  }}>删除</button>
                                <label className={`sh-tl-toggle${followChain ? ' on' : ''}`}
                                  title={followChain
                                    ? '按编号逐段生成，换场也要等上一段成功。失败就停，修好后从失败片段继续。'
                                    : '关：只出选中的片段。后面接它尾帧的片段会标成过期，要自己再点生成'}>
                                  <input type="checkbox" checked={followChain} onChange={(e) => toggleFollowChain(e.target.checked)} />
                                  <span className="sw" aria-hidden="true"><i /></span>
                                  连续生成
                                </label>
                                {why ? <span className="sh-tl-why" title={why}>{why}</span>
                                  : !renderStep && single && clipsApi.length > 1 ? <span className="sh-tl-tip">Ctrl 点选多段 · Shift 连选 · 拖动框选 · Esc 取消</span>
                                    : null}
                              </>
                            )
                          })()}
                          {episodeRenderRoots.length && !timelineStopInPlace ? (
                            <button type="button" className="sh-tl-btn danger" disabled={stoppingRender}
                              title="停止这一集正在出的片和后面排队的片（已出完的保留）"
                              onClick={() => void stopEpisodeRender()}>{stoppingRender ? '正在停止…' : '■ 停止出片'}</button>
                          ) : null}
                        </div>
                        <div className="sh-tl-right">
                          {/* 常驻提示「点击片段切换提示词和视频结果」已去掉：片段卡本身就是可点的 */}
                          {/* q1125j：上次「按剧本重新拆镜」拆到一半失败（旧分镜还在）时，重拆前可以选从头拆 */}
                          {sbCkptHere ? (
                            <StoryboardRestartToggle done={sbCkptHere.done} total={sbCkptHere.total} checked={sbFromScratch}
                              disabled={episodeBusy || changingFragments} onChange={setSbFromScratch} />
                          ) : null}
                          <div className="sh-pill sh-tl-act">
                            <ChipSelect value="" title="片段管理" placeholder="片段管理" dark align="right" menuWidth={200}
                              disabled={episodeBusy || changingFragments}
                              options={[
                                {
                                  value: 'pick-all',
                                  label: pickedClipIds.length ? '取消选择' : '选择全部片段（批量操作）',
                                  disabled: !clipsApi.length,
                                },
                                { value: 'insert', label: '追加片段' },
                                { value: 'insert-after', label: '在当前片段后插入', disabled: !currentClip },
                                { value: 'split', label: '拆分当前片段', disabled: !currentClip || currentClip.fragments.length < 2 },
                                {
                                  value: 'storyboard',
                                  /* 11-27：上次重拆拆到一半（断点还在）时写明只拆剩下的段 */
                                  label: sbCkptHere && !sbFromScratch
                                    ? `按剧本重拆本集（接着拆剩下 ${sbCkptHere.total - sbCkptHere.done} 段）`
                                    : '按剧本重拆本集',
                                },
                                { value: 'delete-current', label: '删除当前片段', disabled: !currentClip },
                              ]}
                              onChange={(value) => {
                                if (value === 'pick-all') {
                                  setPickedClipIds(pickedClipIds.length ? [] : clipsApi.map((clip) => clip.id))
                                } else if (value === 'delete-current') {
                                  if (currentClip) void removeFragments(currentClip.fragments)
                                } else if (value === 'split' && currentClip) void splitClip(currentClip)
                                else if (value === 'insert-after' && currentClip) void insertFragment(currentClip.fragments[currentClip.fragments.length - 1])
                                else if (value === 'storyboard') void generateStoryboard()
                                else {
                                  const last = fragments[fragments.length - 1]
                                  void insertFragment(last?.clip_index ? last : undefined)
                                }
                              }}
                            />
                          </div>
                        </div>
                      </div>
                      <div
                        className="sf-timeline-strip"
                        ref={stripRef}
                        onPointerDown={stripDown}
                        onPointerMove={stripMove}
                        onPointerUp={stripUp}
                        onPointerCancel={stripUp}
                        onKeyDown={(event) => {
                          /* 打磨16：焦点在片段卡上时用 ← → 换到相邻的卡（只挪焦点，按 Enter / 空格才选中）；
                             portal 弹窗（衔接、版本浮层）里按方向键会按组件树冒泡上来，不在时间轴里的不管 */
                          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
                          const target = event.target as HTMLElement
                          if (!event.currentTarget.contains(target) || !target.classList.contains('sf-clip')) return
                          const cards = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button.sf-clip'))
                          const next = cards[cards.indexOf(target as HTMLButtonElement) + (event.key === 'ArrowRight' ? 1 : -1)]
                          if (!next) return
                          event.preventDefault()
                          next.focus()
                          next.scrollIntoView({ block: 'nearest', inline: 'nearest' })
                        }}
                        onWheel={(event) => {
                          if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return
                          /* 11-26：只认真正在时间轴里的滚轮；从 portal 弹窗（衔接、版本浮层等）冒泡上来的不管 */
                          if (!event.currentTarget.contains(event.target as Node)) return
                          event.currentTarget.scrollLeft += event.deltaY
                          event.preventDefault()
                        }}
                      >
                        {clips.map((c, i) => {
                          const clipNumber = i + 1
                          const ownLead =
                            c.fragments.find((f) => f.first_frame_url) ?? c.fragments[0]
                          const previousGroup = i > 0 ? clips[i - 1] : null
                          const inheritsPrevious =
                            !!previousGroup &&
                            inheritsPreviousFrame(c.fragments, previousGroup.fragments)
                          const on = c.fragments.some((f) => f.id === currentId)
                          const clipApi = clipApiByIndex.get(c.index)
                          const check = localCheck(clipApi)
                          const versionCount = clipApi ? clipApi.render_version_count ?? versionCounts[clipApi.id] ?? 0 : 0
                          const selected = !!clipApi && pickedClipIds.includes(clipApi.id)
                          const dur = c.fragments.reduce((a, f) => a + (Number(f.duration_sec) || 4), 0)
                          const clipTask = episodeLiveTasks.filter((task) => {
                            const ids = task.payload?.fragment_ids
                            /* p12：「连续生成」带出来的段只在 result.render_scope_ids 里 */
                            const scope = task.result?.render_scope_ids
                            return (clipApi && task.result?.clip_id === clipApi.id) ||
                              (Array.isArray(ids) && c.fragments.some((f) => ids.includes(f.id))) ||
                              c.fragments.some((f) => f.id === task.payload?.fragment_id) ||
                              (Array.isArray(scope) && c.fragments.some((f) => scope.includes(f.id)))
                          }).sort((a, b) =>
                            Number(Boolean(a.result?.render_children)) - Number(Boolean(b.result?.render_children)),
                          )[0]
                          /* 出片：顺着父子关联取 ComfyUI 子任务的整体进度和阶段（和任务中心、铃铛同一个数） */
                          /* 整集出片任务覆盖多段：每张卡只看这一段自己的子任务（render_children[片段 id]）。
                             以前每张卡都拿整集的数，03–08 画一样长的条；还没轮到 / 已跳过的段不画条（C13） */
                          const renderChildren = clipTask?.result?.render_children as Record<string, string> | undefined
                          /* 子任务本身也是 render_episode，但 fragment_ids 只含这一段：算「自己的」；含别的段才算整集 */
                          const clipTaskIds = clipTask?.payload?.fragment_ids
                          const episodeWide = !!renderChildren || (Array.isArray(clipTaskIds) &&
                            clipTaskIds.some((fid) => !c.fragments.some((f) => f.id === fid)))
                          const ownChildId = episodeWide && clipApi ? renderChildren?.[clipApi.id] : undefined
                          const progressTask = episodeWide
                            ? (ownChildId ? videoTasks.find((task) => task.id === ownChildId) : undefined)
                            : videoTasks.find((task) => task.id === clipTask?.id) ?? clipTask
                          const clipVideo = progressTask ? videoProgressOf(progressTask, videoTasks) : null
                          const clipLeaf = progressTask ? liveLeafTask(progressTask, videoTasks) : null
                          const clipStage = clipVideo?.stage || clipLeaf?.stage || progressTask?.stage || ''
                          const sampleCount = Number((clipLeaf?.result?.progress_phase as Record<string, unknown> | undefined)?.count) || 1
                          const clipEta = clipVideo && !/比预计慢/.test(clipVideo.stage) ? etaText(clipVideo.etaSec, clipVideo.slow) : ''
                          /* 写提示词任务（含整集批量）：片段卡显示这一段自己的进度，不是整批的 */
                          const clipProgress = clipVideo ? Math.min(99, clipVideo.percent) : progressTask
                            ? clipPromptItemPercent(progressTask) ?? Math.max(0, Math.min(99, Number(progressTask.progress) || 0))
                            : 0
                          const clipProgressLabel = clipTask && clipPromptLabel(clipTask) ? clipPromptLabel(clipTask) || ''
                            : /编译|英文|文本模型/.test(clipStage) ? '编译英文稿'
                            : /重试|失败|不可用/.test(clipStage) ? '连接重试'
                            : /采样/.test(clipStage) ? friendlyComfyStage(clipStage.split('；').pop() || clipStage, sampleCount)
                            : /解码|合成|保存结果|等待结果文件/.test(clipStage) ? clipStage.replace(/\s*·.*$/, '')
                            : /正在生成|出片中/.test(clipStage) ? '视频生成中'
                            : /排队|调度/.test(clipStage) || clipTask?.status === 'pending' ? '排队中'
                            : /提交|输入|连接/.test(clipStage) ? '准备提交'
                            : clipTask ? '准备中' : ''
                          const remoteQueued = episodeLiveTasks.some((task) => {
                            const ids = task.payload?.fragment_ids
                            return task.stage === '远程 ComfyUI 已排队' &&
                              ((clipApi && task.result?.clip_id === clipApi.id) ||
                                (Array.isArray(ids) && c.fragments.some((f) => ids.includes(f.id))))
                          })
                          const stRaw = clipStates.get(c.index)!
                          /* p12：video_status = stale 时 videoGenerationState 只看有没有旧片，会显示「已完成」（绿）。
                             上一段重出后，后面接它尾帧的段旧片还能播，但已经对不上了：卡片上写「成片过期」（提示词过期优先显示那个） */
                          const videoStale = clipApi?.video_status === 'stale' && stRaw.tone === 'ok' && !clipApi.prompt_stale
                          const st = videoStale ? { text: '成片过期', tone: 'warn' } : stRaw.text === '待生成' ? { ...stRaw, tone: 'muted' } : stRaw
                          const failHint = st.tone === 'err' && clipApi ? failures.hints.get(clipApi.id) : undefined
                          const failTitle = failHint ? [failHint.reason, nextStepLine(failHint.nextStep)].filter(Boolean).join('\n') : ''
                          const stTitle = videoStale ? '上一段重出了或提示词改了，这一段的成片是旧的（还能播放）；重新生成后才对得上'
                            : failTitle || stRaw.hold
                          const ready = stRaw.tone === 'ok'
                          const previewVideo = ready ? clipApi?.video_url || c.fragments[0]?.video_url : null
                          /* 没成片、也没首帧图时，用这一段的场景素材图当缩略图（取不到就用第一个出场角色），
                             暗化并标「未出片」，一眼能认出哪段是书店、哪段是咖啡馆（用户：03–08 只有时长认不出） */
                          const posterAsset = !previewVideo && !ownLead?.first_frame_url
                            ? (() => {
                                const refs = (clipApi?.referenced_asset_ids || [])
                                  .map((rid) => assets.find((a) => a.id === rid))
                                  .filter((a): a is ProjectAsset => !!a && !!a.image_url)
                                return refs.find((a) => a.kind === 'scene') ?? refs.find((a) => a.kind === 'character') ?? null
                              })()
                            : null
                          /* 这一块里有镜正在被自动优化 */
                          const busy = c.fragments.some((f) => optimizingIds.includes(f.id))
                          const feedbackKind: ClipCardFeedbackKind = st.tone === 'accent' ? 'run'
                            : st.tone === 'err' || ['排队中', '等前镜末帧', '等提示词', '成片过期'].includes(st.text) ? 'state'
                            : clipApi?.prompt_stale ? 'stale' : ''
                          const charCheck = clipApi ? clipCharChecks.items[clipApi.id] : undefined
                          return (
                            <ReactFragment key={c.fragments[0]?.id ?? i}>
                              {i > 0 && clipApi && clipJunctions.items[clipApi.id] ? (
                                <ClipJunction
                                  junction={clipJunctions.items[clipApi.id]}
                                  projectId={id}
                                  currentVideo={clipApi.video_url}
                                  onChanged={clipJunctions.reload}
                                  onRerender={() => void renderReadyClips([clipApi])}
                                />
                              ) : inheritsPrevious ? (
                                <span
                                  className="sf-clip-inherit"
                                  title="同一连续机位，承接上一分镜尾帧"
                                  aria-hidden="true"
                                >
                                  <i />
                                </span>
                              ) : null}
                              <ClipTimelineCard
                                clipIndex={i}
                                clipNumber={clipNumber}
                                clipId={clipApi?.id || ''}
                                projectId={id}
                                videoStatus={clipApi?.video_status || ''}
                                versionCount={versionCount}
                                on={on}
                                playing={on && playerPlaying}
                                ready={ready}
                                picked={selected}
                                                                previewVideo={previewVideo || ''}
                                firstFrameUrl={previewVideo ? '' : ownLead?.first_frame_url || ''}
                                posterUrl={posterAsset?.image_url || ''}
                                posterName={posterAsset?.name || ''}
                                showUnrendered={!previewVideo && !clipTask && st.tone !== 'err' && st.tone !== 'accent'}
                                fragmentCount={c.fragments.length}
                                durationText={`${dur.toFixed(1)}s`}
                                stateText={st.text}
                                cardTitle={`${clipStage || st.text} · ${ownLead?.prompt ? (ownLead.prompt.length > 90 ? `${ownLead.prompt.slice(0, 90)}…` : ownLead.prompt) : `片段 ${String(clipNumber).padStart(2, '0')}`}${failTitle ? `\n${failTitle}` : ''}`}
                                feedbackKind={feedbackKind}
                                feedbackText={feedbackKind === 'run' ? (remoteQueued ? '渲染排队' : clipProgressLabel || st.text) : st.text}
                                feedbackTone={st.tone}
                                feedbackTitle={stTitle || ''}
                                feedbackPercent={feedbackKind === 'run' && !remoteQueued && clipVideo && clipProgress > 0 ? clipProgress : 0}
                                showProgress={!!progressTask}
                                progress={clipProgress}
                                progressLabel={clipProgressLabel}
                                progressValueText={[clipStage || clipProgressLabel, clipEta].filter(Boolean).join(' · ')}
                                progressTitle={clipVideo ? [`${clipVideo.percent}%`, clipStage, clipEta].filter(Boolean).join(' · ') : ''}
                                busy={busy}
                                qaWarn={check?.reason || ''}
                                qaLabel={check?.label || ''}
                                charCheck={charCheck && charCheck.status !== 'skipped' ? charCheck : undefined}
                                charChecking={clipCharChecks.checking}
                                onHoverEnter={onClipHoverEnter}
                                onHoverLeave={verHover.leave}
                                onSelect={onClipSelect}
                                onOpenMenu={onClipMenu}
                                onTogglePick={onClipTogglePick}
                                onCharChanged={clipCharChecks.reload}
                              />
                            </ReactFragment>
                          )
                        })}
                        {marquee ? <div className="sf-tl-marquee" style={marquee} aria-hidden="true" /> : null}
                      </div>
                      {verHover.target ? (() => {
                        const hoverTarget = verHover.target
                        const isCur = currentClipApi?.id === hoverTarget.clipId
                        const hoverClip = clipsApi.find((x) => x.id === hoverTarget.clipId)
                        return (
                          <ClipVersionHover
                            key={hoverTarget.clipId}
                            projectId={id}
                            target={hoverTarget}
                            versions={isCur ? renderVersions : undefined}
                            activeIndex={isCur ? pvVer : undefined}
                            cacheKey={`${hoverClip?.video_url || ''}|${versionCounts[hoverTarget.clipId] ?? 0}|${renderVersionsTick}`}
                            onPick={pickHoverVersion}
                            onHold={verHover.hold}
                            onLeave={verHover.leave}
                            onClose={verHover.close}
                          />
                        )
                      })() : null}
                      {clipContextMenu && clips[clipContextMenu.clipIndex] ? (() => {
                        const target = clips[clipContextMenu.clipIndex]
                        const locked = episodeBusy || changingFragments
                        return (
                          <div
                            className="sf-canvas-context-menu"
                            role="menu"
                            aria-label={`片段 ${String(clipContextMenu.clipIndex + 1).padStart(2, '0')} 操作`}
                            style={{
                              /* 靠近窗口右 / 下边缘时往左 / 往上翻，菜单不出屏 */
                              left: Math.max(8, Math.min(clipContextMenu.x, window.innerWidth - 208)),
                              top: clipContextMenu.y + 130 > window.innerHeight
                                ? Math.max(8, clipContextMenu.y - 124)
                                : clipContextMenu.y,
                              position: 'fixed',
                            }}
                            onClick={(e) => e.stopPropagation()}
                          >
                            <button
                              type="button"
                              role="menuitem"
                              disabled={locked}
                              onClick={() => {
                                setClipContextMenu(null)
                                void insertFragment(target.fragments[target.fragments.length - 1])
                              }}
                            >
                              <span className="sf-context-label">在此片段后插入</span>
                            </button>
                            {(() => {
                              const targetClip = clipsApi.find((x) => x.index === target.index)
                              if (!targetClip) return null
                              const ids = pickedClipIds.length > 1 && pickedClipIds.includes(targetClip.id) ? pickedClipIds : [targetClip.id]
                              const why = promptBlockReason(ids)
                              return (
                                <button
                                  type="button"
                                  role="menuitem"
                                  disabled={!!why}
                                  title={why || '每段调用 1 次文本模型；旧稿存进提示词历史版本'}
                                  onClick={() => {
                                    setClipContextMenu(null)
                                    void generatePickedPrompts(ids)
                                  }}
                                >
                                  <span className="sf-context-label">
                                    {ids.length > 1 ? `重新生成所选 ${ids.length} 段的提示词` : targetClip.prompt?.trim() ? '重新生成提示词' : '生成提示词'}
                                  </span>
                                </button>
                              )
                            })()}
                            {(() => {
                              const targetClip = clipsApi.find((x) => x.index === target.index)
                              return targetClip?.video_url && clipCharChecks.items[targetClip.id] && clipCharChecks.items[targetClip.id].status !== 'skipped' ? (
                                <button
                                  type="button"
                                  role="menuitem"
                                  title="重新抽帧，和角色定妆图比服装颜色（不调模型，不花钱）"
                                  onClick={() => {
                                    setClipContextMenu(null)
                                    void recheckClipCharacters(id, targetClip.id)
                                      .then(() => clipCharChecks.reload())
                                      .catch((exc) => toast.err((exc as Error).message || '人物检查失败'))
                                  }}
                                >
                                  <span className="sf-context-label">重新检查人物</span>
                                </button>
                              ) : null
                            })()}
                            {target.fragments.length > 1 ? (
                              <button
                                type="button"
                                role="menuitem"
                                disabled={locked}
                                onClick={() => {
                                  setClipContextMenu(null)
                                  void splitClip(target)
                                }}
                              >
                                <span className="sf-context-label">拆分片段</span>
                              </button>
                            ) : null}
                            <button
                              type="button"
                              role="menuitem"
                              className="is-danger"
                              disabled={locked}
                              onClick={() => {
                                setClipContextMenu(null)
                                void removeFragments(target.fragments)
                              }}
                            >
                              <IconTrash size={14} />
                              <span className="sf-context-label">删除片段</span>
                            </button>
                          </div>
                        )
                      })() : null}
                    </div>
                  )}
                </div>
              </div>
              </>
              )}
            </div>
          )}

          </div>
          {/* 底部悬浮条（照 shuo 截图）。分镜编辑页没有底栏：时间线占底部 */}
          {/* 大纲先于正文保存，等分析结束再显示下一步，避免底栏挡住预览。 */}
          {(stage === 'video' && (epDetail || !episodes.length)) || (stage === 'script' && (shAnalyzing || (!summary && !shRenderPending))) ? null : (
          <div className="sf-footerbar sh-footbar">
            <div className="sh-foot-text">
              <div className="t">{stage === 'video' ? (shNoStoryboard ? '还没有分镜' : '分镜脚本已生成') : shFootTitle}</div>
              <div className="s">
              {stage === 'script'
                ? shFootScriptSub
                : stage === 'assets'
                  ? shRenderPending
                    ? `还有${epRenderFull ? ` ${renderTotal - renderReady} 个` : ''}片段没出片，已有片段和任务都保留着，可以继续处理。`
                    : `素材 ${readyAssets}/${assets.length} 已生成${
                        characterAssets.length ? ` · 配音 ${readyVoices}/${characterAssets.length}` : ''
                      }`
                  : shNoStoryboard
                      ? '按剧本正文拆出分镜后，就可以进入分集逐段写提示词、出片。'
                      : '进入分集后可编辑片段并选择视频模型'}
              </div>
            </div>
            <div className="sf-grow" />
            {stage === 'video' ? (
              <>
                <button className="sh-foot-btn" onClick={() => void goStage('prev')}>
                  上一步
                </button>
                <button className="sh-foot-btn" title="改动都是自动保存的，不用另外点保存"
                  disabled={leaving} onClick={() => void goBack()}>
                  {backToCanvas ? '回到画布' : '返回项目列表'}
                  <span aria-hidden="true">⟶</span>
                </button>
                {/* 0 个分镜时，这一屏的主操作是「生成分镜」（只给还没分镜的分集拆镜，不覆盖已有的） */}
                {shNoStoryboard ? (
                  <button
                    className="sh-foot-btn primary"
                    disabled={taskLocks.structure || liveTypes.has('analyze_script') || isStarting('/storyboard')}
                    title={liveTypes.has('analyze_script') ? '剧本还在分析，分析完再拆分镜'
                      : taskLocks.structure ? '正在拆分镜，完成后自动刷新' : isStarting('/storyboard') ? '正在提交…'
                        : '给所有还没有分镜的分集一起拆分镜（会先确认，按集消耗文本额度）；只拆一集请点分集卡片上的「拆本集」'}
                    onClick={() => void batchStoryboard()}
                  >
                    {/* 11-27：这个按钮一次给所有还没分镜的分集拆镜；写明集数，别和单集页的「拆本集分镜」混 */}
                    {isStarting('/storyboard') ? '正在提交…' : taskLocks.structure ? '正在拆分镜…'
                      : sbPickMode && sbPicked.length ? `拆选中的 ${sbPicked.length} 集`
                        : `拆全部 ${episodes.filter((e) => (epStats[e.id]?.total ?? 0) === 0).length} 集`}
                  </button>
                ) : null}
              </>
            ) : stage === 'script' && shRenderPending ? (
              <>
              <button className="sh-foot-btn" onClick={() => void goStage('next')}>
                下一步：素材设定
                <span aria-hidden="true">⟶</span>
              </button>
              {/* p12：「一键成片」已去掉（用户定），这里不再弹一键成片设置，直接带去分镜脚本的分集列表 */}
              <button
                className="sh-foot-btn primary"
                onClick={showEpisodeList}
                title="去「分镜脚本」：点进还没出完的那一集，在时间轴上选中片段生成即可，已完成的不用重出"
              >
                继续未完成的出片
              </button>
              </>
            ) : (
              <>
                {stage === 'assets' && shRenderPending ? (
                  <button
                    className={`sh-foot-btn${shAssetsMissing ? '' : ' primary'}`}
                    title="去「分镜脚本」：点进还没出完的那一集，在时间轴上选中片段生成即可，已完成的不用重出"
                    onClick={showEpisodeList}
                  >
                    继续未完成的出片
                  </button>
                ) : null}
                <button
                  className={`sh-foot-btn${stage === 'assets' && shAssetsMissing ? '' : stage === 'assets' && shRenderPending ? ' muted' : ' primary'}`}
                  onClick={() => (stage === 'assets' ? void goNextFromAssets() : void goStage('next'))}
                  /* 一步一步过：剧本没分析出结果、资产一个都没有时，不让往下走 */
                  disabled={
                    (stage === 'script' && !summary) ||
                    (stage === 'assets' && assets.length === 0)
                  }
                  title={
                    stage === 'script' && !summary
                      ? '先「开始分析」，把角色 / 场景 / 分集定下来再进下一步'
                      : stage === 'assets' && assets.length === 0
                        ? '先提取素材，有角色 / 场景 / 道具再进下一步'
                        : undefined
                  }
                >
                  {stage === 'script' ? '下一步：素材设定' : '下一步：分镜脚本'}
                  <span aria-hidden="true">⟶</span>
                </button>
              </>
            )}
          </div>
          )}
        </div>
      </div>

      {generationTarget && generationTarget.episodeId === episodeId && (
        <Suspense fallback={null}>
          <EpisodeGenerationDialog target={generationTarget}
            onClose={() => setGenerationTarget(null)} onSubmit={submitEpisodeGeneration} />
        </Suspense>
      )}

      {continuationFrom?.project_id === id && (
        <Suspense fallback={null}>
        <EpisodeContinuationModal
          key={id}
          projectId={id}
          lastEpisode={continuationFrom}
          onClose={() => setContinuationFrom(null)}
          onAssetsChanged={() => void loadAll(true, false, true)}
          onEpisodesRefreshed={(items) => {
            if (loadedProjectIdRef.current !== id) return
            setScript((prev) => prev ? { ...prev, episodes: items } : prev)
          }}
          onAdded={(episodes) => {
            if (loadedProjectIdRef.current !== id) return
            setScript((prev) => prev ? {
              ...prev,
              episodes: [...prev.episodes, ...episodes.filter((episode) =>
                !prev.episodes.some((item) => item.id === episode.id))],
            } : prev)
            const added = new Set(episodes.map((episode) => episode.id))
            setCollapsedEps((prev) => new Set([...prev].filter((item) => !added.has(item))))
            setContinuationFrom(null)
            /* 提示由导入弹窗自己给（带新增素材数），这里不重复 */
            void loadEpStats(true, true)
          }}
        />
        </Suspense>
      )}

      {retryTarget && retryTarget.payload?.project_id === id && (
        <PromptRetryDialog key={retryTarget.id} task={retryTarget} textModel={textModel}
          onClose={() => setRetryTarget(null)}
          beforeSubmit={async ids => {
            const eid = String(retryTarget.payload?.episode_id)
            if (!await videoModelSaved([eid])) return '视频模型已变化，请重新核对。'
            return eid === episodeId ? promptBlockReason(ids) : ''
          }}
          onSubmitted={(task, count, duplicate) => {
            if (!aliveRef.current || loadedProjectIdRef.current !== id) return
            setRetryTarget(null)
            setWsIssue(prev => prev?.retryPrompt?.id === retryTarget.id ? null : prev)
            void taskReloadRef.current?.(task)
            toast.ok(duplicate ? '这些片段已在队列中，无需重复提交' : '已提交 ' + count + ' 段提示词')
          }} />
      )}
      {refPickOpen && currentClipApi && stage === 'video' && epDetail && (
        <ClipReferencePicker key={currentClipApi.id} clip={currentClipApi} assets={assets}
          labels={KIND_LABELS} episodeIndex={curEp?.index} inEpisode={asset => assetInEpisode(asset, curEp, importParts)}
          onClose={() => setRefPickOpen(false)} onAdd={appendAssetRefs}
          onEdit={assetId => { setRefPickOpen(false); openAssetInSettings(assetId) }} />
      )}
      {reviewOpen && currentClipApi && promptReview && (
        <PromptDraftReview key={currentClipApi.id} projectId={id} clipId={currentClipApi.id} local={promptDraft}
          assets={assets} onPick={pickPrompt} onClose={() => setReviewOpen(false)} />
      )}
      <Modal open={!!englishPreview} title={englishPreview?.submitted ? 'H3 本版已提交提示词' : 'H3 英文提示词预览'} width={760}
        sub="对白保留原文。正式提交稿取决于实际参考图、接戏设置和工作流的提示词优化方式。"
        onClose={() => setEnglishPreview(null)}>
        {englishPreview?.prompt ? (
          <textarea className="sf-textarea" rows={18} readOnly value={englishPreview.prompt} aria-label="英文提示词" />
        ) : (
          <p role="status">{englishPreview?.error || '正在生成英文提示词…'}</p>
        )}
      </Modal>
      {stage === 'video' && epDetail && finder && episodeId === finder.episode && (
        <ClipFinderDialog rows={finderRows} episode={curEp?.index} current={currentClipApi?.id}
          failures={failures} showFailures={finder.failures}
          retryable={retryableFailures} retryBusy={renderLabel}
          onRetry={ids => {
            const targets = failedClips.filter(c => ids.includes(c.id)).sort((a, b) => a.index - b.index)
            if (ids.length === targets.length) void renderReadyClips(targets, true)
          }}
          selected={finder.failures ? [] : pickedClipIds} onClose={() => setFinder(null)} onLocate={locateReviewedClip}
          onApply={applyClipSelection} />
      )}
      {stage === 'video' && epDetail && checkingEpisode && episodeId === checkingEpisode && (
        <EpisodeChecksDialog items={episodeChecks} episodeIndex={curEp?.index} edited={promptDirty || savingPrompt}
          onLocate={locateReviewedClip} onSelect={applyClipSelection} onClose={() => setCheckingEpisode(null)}
          onAsset={assetId => void selectAfterSaving(() => {
            setCheckingEpisode(null)
            openAssetInSettings(assetId)
          })} />
      )}
      {frameTarget && currentClipApi?.id === frameTarget && currentClip && (
        <Suspense fallback={null}>
          <ClipFrameSettings key={frameTarget} clip={currentClipApi} members={currentClip.fragments}
            number={clipNoOf(currentClipApi)} ratio={ratio} allowLast={!!h3ReferenceWorkflow && episodeVideoModelValue === COMFY_VIDEO_PREFIX + h3ReferenceWorkflow}
            mode={firstFrameModeOf(currentClip.fragments)} assets={assets} kinds={KIND_LABELS}
            inEpisode={asset => assetInEpisode(asset, curEp, importParts)}
            onSave={saveFrameSettings} onClose={() => setFrameTarget(null)} />
        </Suspense>
      )}
      {pictureReviewOpen && currentClipApi && id && (
        <Suspense fallback={null}>
          <ClipPictureReview projectId={id} clipId={currentClipApi.id} number={currentClipNumber ?? currentClipApi.index}
            timeline={clips.map(group => ({ clip: clipApiByIndex.get(group.index), fragments: group.fragments }))}
            assets={assets} episodeIndex={curEp?.index} onLocate={locateReviewedClip}
            model={episodeVideoModelValue} edited={promptDirty} onClose={() => setPictureReviewOpen(false)}
            onFrame={currentClip && firstFrameModeOf(currentClip.fragments) === 'manual' ? openFrameSettings : undefined}
            onAsset={assetId => void selectAfterSaving(() => {
              setPictureReviewOpen(false)
              openAssetInSettings(assetId)
            })} />
        </Suspense>
      )}
      {voiceReviewOpen && currentClipApi && id && (
        <ClipVoiceReview projectId={id} episodeId={episodeId} clip={currentClipApi} fragments={currentClip?.fragments || []}
          timeline={new Map(clips.map(group => [group.index, { clip: clipApiByIndex.get(group.index), fragments: group.fragments }]))}
          model={episodeVideoModelValue} assets={assets} voices={voices} edited={promptDirty || !!currentClipApi.prompt_edited}
          onLocate={locateReviewedClip}
          onClose={() => setVoiceReviewOpen(false)}
          onReplay={historyUrl && !previewVersion ? shot => {
            setVoiceReviewOpen(false)
            changeReplay(shot, voiceReviewTrigger.current || undefined)
          } : undefined} />
      )}
      {reviewCut && (
        <Suspense fallback={null}>
          <ClipCutDialog cut={reviewCut} cuts={cuts} onChoose={setCutNumber} onClose={() => setCutNumber(null)} />
        </Suspense>
      )}
      {markedTake && (
        <Suspense fallback={null}>
          <ClipMarkersDialog {...markedTake} projectId={id} projectTitle={project?.title || ''}
            adjustmentDraft={aiAdjDraft}
            onAdjust={markedTake.clipId === historyClipId && markedTake.url === historyUrl && !previewVersion &&
              !episodeBusy && !currentPromptBusy && !aiAdjBusy && !promptBlockReason([markedTake.clipId]) ? applyReview : undefined}
            episodeId={episodeId} model={episodeVideoModelValue} assets={assets}
            plans={clips.map(group => ({ clip: clipApiByIndex.get(group.index), fragments: group.fragments }))}
            episode={curEp?.index} onClose={() => setMarkedTake(null)} />
        </Suspense>
      )}
      {historyClipId && currentTake && compareTake && (
        <Suspense fallback={null}>
          <ClipCompareDialog projectId={id} clipId={historyClipId} current={currentTake} history={compareTake} versions={renderVersions}
            clipNumber={currentClipNumber} onChoose={setCompareId} onClose={() => setCompareId(null)}
            onPreview={() => { setPvVersionId(compareTake.id); setCompareId(null) }} />
        </Suspense>
      )}
      <MountWhenOpened open={clipVerOpen}>
        <ClipVersionsModal
          open={clipVerOpen}
          projectId={id}
          clipId={currentClipApi?.id ?? null}
          assets={assets}
          onClose={() => setClipVerOpen(false)}
          onConflict={() => {
            if (episodeId && activeEpisodeRef.current === episodeId) void loadFragments(episodeId, true, true)
          }}
          onRestored={(c) => {
            if (!aliveRef.current || !episodeId || activeEpisodeRef.current !== episodeId) return
            setClipsApi(prev => prev.map(x => x.id === c.id && x.version <= c.version ? c : x))
            void loadFragments(episodeId, true, true)
          }}
        />
      </MountWhenOpened>

      {feedback && id && (
        <QaFeedbackDialog projectId={id} {...feedback} onClose={() => setFeedback(null)} />
      )}
      {/* 「编辑角色 / 场景 / 道具」弹窗已去掉：改名、音色、音频、删除都在右侧详情（AssetSidePanel）的「⋯」里 */}

      {/* 系统音效库：挑一个作为【音效：…】追加进当前镜的正文。
          不再传 value —— 以前传的是「声音设计」那格的原值（多个音效用「、」连起来），
          跟单个音效名比不可能相等，高亮从来没亮过；现在正文里是 【音效：名字】 标记，
          要精确匹配得改弹窗的比对口径，不值得。 */}
      <MountWhenOpened open={soundOpen}>
        <SoundPickerModal
          open={soundOpen}
          onClose={() => setSoundOpen(false)}
          onConfirm={pickSound}
        />
      </MountWhenOpened>

      {jianyingOpen && id && episodeId && (
        <JianyingExportDialog projectId={id} episodeId={episodeId} onClose={() => setJianyingOpen(false)} />
      )}

      {reelOpen && episodeId && <Suspense fallback={null}>
        <EpisodeReelModal key={episodeId} onClose={() => setReelOpen(false)} onLocate={locateReviewedClip}
          projectId={id || ''} episodeId={episodeId} projectTitle={project?.title || ''} ratio={ratio} />
      </Suspense>}

      {/* 片段历史版本：重出是就地覆盖，覆盖前的旧成片存在这，可以预览 / 换回去 */}
      <MountWhenOpened open={versionsOpen}>
      <FragmentVersionsModal
        open={versionsOpen}
        projectId={id}
        episodeId={episodeId || ''}
        fragment={current}
        clip={currentClipApi}
        onClose={() => setVersionsOpen(false)}
        onRestored={(f) => {
          setFragments((prev) => prev.map((x) => (x.id === f.id ? f : x)))
          if (episodeId && activeEpisodeRef.current === episodeId) void loadFragments(episodeId, true, true)
        }}
        onClipRestored={(c) => {
          setClipsApi((prev) => prev.map((x) => (x.id === c.id ? c : x)))
          if (episodeId && activeEpisodeRef.current === episodeId) void loadFragments(episodeId, true, true)
        }}
      />
      </MountWhenOpened>

      {/* 批量优化：勾选多镜 → 一次 AI 请求全部改写（后端一次调用，不是 N 次单镜请求） */}
      <Modal
        open={batchOpen}
        title="批量优化台本"
        sub={`勾选多镜，一次请求让文本模型逐镜改写。一次最多 ${BATCH_OPTIMIZE_MAX} 镜。`}
        width={520}
        onClose={() => setBatchOpen(false)}
        footer={
          <>
            <div className="sf-pick-foot">
              <span className="sf-small sf-muted">
                已选 {batchPicked.length ? batchPicked.length : '未选择'} 镜
              </span>
              {batchPicked.length > BATCH_OPTIMIZE_MAX && (
                <span className="sf-small sf-warn">
                  一次最多 {BATCH_OPTIMIZE_MAX} 镜，请分两批
                </span>
              )}
            </div>
            <button className="sf-btn" onClick={() => setBatchOpen(false)}>
              取消
            </button>
            <button
              className="sf-btn primary"
              disabled={!batchPicked.length || batchPicked.length > BATCH_OPTIMIZE_MAX || batchOptAt !== null}
              title={batchOptAt !== null ? '正在优化，完成后自动写回' : !batchPicked.length ? '先在下面勾选要优化的镜头' : batchPicked.length > BATCH_OPTIMIZE_MAX ? `一次最多 ${BATCH_OPTIMIZE_MAX} 镜` : undefined}
              onClick={() => void optimizeBatch()}
            >
              <IconWand size={13} />
              {batchOptAt !== null ? '优化中…' : '开始优化'}
            </button>
          </>
        }
      >
        {batchOptAt !== null ? (
          <GenerationProgress
            className="sh-genp"
            compact
            title={`AI 正在优化 ${optimizingIds.length} 个镜头`}
            status="running"
            stage="每镜写两条提示词（首帧 / 视频），写完自动写回台本"
            eta="每镜约 5 秒"
            startedAt={batchOptAt}
            hideText
          />
        ) : null}
        <input
          className="sf-input"
          value={pickQ}
          onChange={(e) => setPickQ(e.target.value)}
          placeholder="搜索镜头（镜号 / 画面描述）…"
        />
        <div className="sf-row" style={{ gap: 8, marginTop: 8 }}>
          <button
            className="sf-btn sm"
            onClick={() => setBatchPicked(pickList.slice(0, BATCH_OPTIMIZE_MAX).map((f) => f.id))}
          >
            全选（最多 {BATCH_OPTIMIZE_MAX}）
          </button>
          {batchPicked.length ? (
            <button className="sf-btn sm" onClick={() => setBatchPicked([])}>
              清空
            </button>
          ) : null}
        </div>
        {pickList.length === 0 ? (
          <div className="sf-small sf-muted sf-mt">没有匹配的镜头</div>
        ) : (
          <div className="sf-pick-list">
            {pickList.map((f) => {
              const on = batchPicked.includes(f.id)
              return (
                <button
                  key={f.id}
                  type="button"
                  className={`sf-pick-row${on ? ' on' : ''}`}
                  onClick={() =>
                    setBatchPicked((p) =>
                      on
                        ? p.filter((x) => x !== f.id)
                        : p.length >= BATCH_OPTIMIZE_MAX
                          ? p
                          : [...p, f.id],
                    )
                  }
                >
                  <span className={`sf-pick-box${on ? ' on' : ''}`}>{on ? '✓' : ''}</span>
                  <span className="sf-pick-main">
                    <span className="sf-pick-tt">
                      分镜 {f.index}
                      {f.shot_no ? (
                        <span className="sf-small sf-muted" style={{ marginLeft: 6 }}>
                          {f.shot_no}
                        </span>
                      ) : null}
                    </span>
                    <span className="sf-small sf-muted sf-ellipsis">
                      {f.prompt || f.body || '—'}
                    </span>
                  </span>
                  {optimizingIds.includes(f.id) ? (
                    <span className="sf-tag">优化中…</span>
                  ) : null}
                </button>
              )
            })}
          </div>
        )}
      </Modal>

      <Modal
        open={addOpen}
        title="手工添加素材"
        onClose={() => setAddOpen(false)}
        footer={
          <>
            <button className="sf-btn" onClick={() => setAddOpen(false)}>
              取消
            </button>
            <button className="sf-btn primary" onClick={addAsset}>
              添加
            </button>
          </>
        }
      >
        <div className="sf-field">
          <label className="sf-label">类型</label>
          <ChipSelect
            value={newKind}
            onChange={(v) => setNewKind(v as typeof newKind)}
            options={KINDS.map((k) => ({ value: k.key, label: k.label }))}
          />
        </div>
        <div className="sf-field">
          <label className="sf-label">名称</label>
          <input
            className="sf-input"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            placeholder="例：女主角·林晚"
          />
        </div>
        <div className="sf-field">
          <label className="sf-label">外观描述</label>
          <textarea
            className="sf-textarea"
            rows={3}
            value={newDesc}
            onChange={(e) => setNewDesc(e.target.value)}
            placeholder="例：22 岁，齐肩短发，白色衬衫，清冷气质"
          />
        </div>
      </Modal>

      <ComicSettingsModal
        project={project}
        open={settingsOpen}
        onResetSheet={sheetFor === imageModel ? clearSheet : undefined}
        focusField={settingsFocusField}
        onClose={() => { setSettingsOpen(false); setSettingsFocusField(null) }}
        onSaved={(p) => {
          if (loadedProjectIdRef.current !== p.id) return
          if ((p.config?.image_model || '') !== imageModel) clearSheet()
          setProject(p)
          /* 设置框里换了生图 / 视频模型，本地这份也要跟上 —— 出片请求读的是它 */
          syncModels(p)
        }}
      />
      <ComicTaskLayer
        projectId={id}
        episodes={script?.episodes || []}
        onControl={syncLiveTasks}
        onProgress={syncVideoTasks}
        onFailed={onTasksFailed}
        reloadRef={taskReloadRef}
        cancelRef={taskCancelRef}
      />
    </>
  )
}

export default memo(ComicWorkspace)

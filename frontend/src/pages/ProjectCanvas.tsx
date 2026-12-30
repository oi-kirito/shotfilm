import {
  createContext,
  forwardRef,
  lazy,
  memo,
  startTransition,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type SetStateAction,
} from 'react'
import { createPortal, flushSync } from 'react-dom'
import { buildProductionNodes } from '../lib/productionWorkflow'
import { batchVideoOrder, canvasReadingOrder, cutForCast, durationPresets, editedShotParams, shotVoiceActors, voiceOutsideShot } from '../lib/canvasShot'
import { isChenyuT8, T8_RATIOS, T8_RESOLUTIONS, videoResolution } from '../lib/chenyuT8'
import {
  ArrowRight, ArrowUp, AudioLines, Camera, Clapperboard, Columns2, Crop, EyeOff, PenLine, FlipHorizontal, Grid3x3, Group, Hand, ImagePlus, Layers, LayoutGrid,
  ListChecks, Maximize2, MoreHorizontal, MousePointer2, MoveDiagonal2, Rewind, RotateCw, Scissors, ScrollText, Search, SkipBack, SkipForward,
  Flag, Star, StepForward, VolumeX, Waypoints, UserRound as LcUserRound, Mountain as LcMountain, Package as LcPackage,
 Copy as LcCopy, Magnet as LcMagnet, Eraser as LcEraser, Heading1 as LcH1, Heading2 as LcH2, Heading3 as LcH3, Pilcrow as LcPilcrow, Italic as LcItalic, List as LcList, ListOrdered as LcListOrdered, Minus as LcMinus, X as LcClose, Bold as LcBold, Square as LcStop,
} from 'lucide-react'
import {
  contactSheet, cropBitmap, CropDialog, GridSplitDialog, loadBitmap, splitBitmap, transformBitmap, TrimDialog,
  videoDuration, type NormRect,
} from '../components/CanvasMediaDialogs'
import { CANVAS_META_EVENT, type CanvasMetaDetail } from '../components/ShuoHeader'
import { CANVAS_AGENT_EVENT, emitAiState, type AiToggleDetail } from '../lib/aiAssistant'
import { assetImageStale } from '../lib/assetStale'
import { friendlyError as explainFailure } from '../lib/friendlyError'
import { ffmpegBlockReason, ffmpegMessageText, useCapabilities } from '../lib/capabilities'
import { nextStepLine, taskFailureOf, useTaskFailure } from '../lib/taskFailure'
import { useTabTitleNotice } from './comic-workspace/useTabTitleNotice'
import { IdeateLive, ideateStory } from './comic-workspace/ideateStream'
import { useTaskLiveBoard } from './comic-workspace/useTaskLiveBoard'
import { openSettings, REFRESH_MODELS_EVENT } from '../lib/settingsEvents'
import { TASK_CENTER_EVENT } from '../components/TaskBell'
import { SIZE_BY_MODEL_HINT, SIZE_BY_MODEL_LABEL, isPersonalModel, tierPixels, useImageSizePixels, useSizeDecidedByModel } from '../lib/modelSizePolicy'
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import {
  addEdge,
  useEdgesState,
  useNodesState,
  type Edge,
  type Node as FlowGraphNode,
  type Viewport,
  type XYPosition,
  ReactFlowProvider,
} from '@xyflow/react'
import {
  ApiError,
  api,
  del,
  downloadFile,
  get,
  getApiBase,
  resolveFileDownloadUrl,
  getToken,
  mediaUrl,
  patch,
  post,
  put,
  restartHint,
  thumbUrl,
  videoUrl,
} from '../lib/api'
import { useAsk, useAuth, useToast, type AskOpts } from '../lib/store'
import { useDesktopClose } from '../lib/useDesktopClose'
import { retryConfirmOf, taskRetryCost, type TaskCostInput } from '../lib/taskCost'
import Lightbox from '../components/Lightbox'
import ModelPicker, { type ModelReadiness } from '../components/ModelPicker'
import ChipSelect, { type ChipOption } from '../components/ChipSelect'
import ProjectViewTabs from '../components/ProjectViewTabs'
import CanvasZoomControls from '../components/CanvasZoomControls'
import CanvasViewOptions from '../components/CanvasViewOptions'
import CanvasNodeMenu from '../components/CanvasNodeMenu'
import CanvasTextTools from '../components/CanvasTextTools'
import Modal, { useModalFocus } from '../components/Modal'
import CanvasRecoveryDialog from '../components/CanvasRecoveryDialog'
import CanvasNextShotDialog from '../components/CanvasNextShotDialog'
import CanvasImageCompare, { type CompareImage } from '../components/CanvasImageCompare'
import CanvasStoryboardDialog, { type StoryboardNode } from '../components/CanvasStoryboardDialog'
import CanvasVideoDraft from '../components/CanvasVideoDraft'
import { CANVAS_SAVE_EDGE_LIMIT, cutForSetting, storyboardMode } from '../lib/canvasStoryboard'
import type { ReferenceSwap } from '../lib/shotReferenceChanges'
import VoicePlayButton from '../components/VoicePlayButton'
import CanvasShotReview from '../components/CanvasShotReview'
import type { Preview as RehearsalShot } from '../components/CanvasShotPreview'
import type { CanvasTake } from './comic-workspace/ClipCompareDialog'
import '../styles/detail-canvas.css'
import '../styles/q-canvas2.css'
import CanvasAnnotateEditor from '../components/CanvasAnnotateEditor'
import CanvasNodeToolbar, { CanvasImageViewer, ToolbarDropdown, setToolbarLocalJob, type ToolbarAction } from '../components/CanvasNodeToolbar'
import CanvasAssetPicker, { type LibraryPick } from '../components/CanvasAssetPicker'
import ResetAssetPrompt from '../components/ResetAssetPrompt'
import CanvasMergeVideosDialog, { type MergeClip } from '../components/CanvasMergeVideosDialog'
import { CanvasPresenceNotice, PRESENCE_TEXT, useCanvasPresence, type CanvasPresenceHandlers } from '../components/CanvasPresence'
import { CanvasShortcutHelp, isShortcutHelpKey } from '../components/CanvasShortcutHelp'
import { CANVAS_NODE_RENAME_EVENT, CANVAS_NODE_UPLOAD_EVENT, type CanvasLink } from '../components/BeefCanvas'
import { mergeWorkspaceProjection } from '../lib/workspaceProjection'
import { CAPTION_SAFE_GAP, layoutWorkshop } from '../lib/workshopLayout'
import { clipMentionNames, inSpokenLine, matchMentionImages } from '../lib/clipMentions'
import { saveWorkspacePrompts, type WorkspacePromptBaseline } from '../lib/workspaceCanvasEdit'
import { matchesNodeTask, readNodeTask, rememberNodeTask, waitForTaskPoll } from './ProjectCanvas.task'
import type {
  Asset,
  CanvasAgentAction,
  CanvasAgentWorkflowShot,
  CanvasAgentResponse,
  CanvasGraphDocument,
  CanvasGraphEdge,
  CanvasGraphNode,
  CanvasGraphNodeData,
  CanvasGraphNodeType,
  CanvasPreview,
  CanvasRun,
  ListOut,
  Project,
  ProjectAsset,
  Task,
} from '../lib/types'
import { formatTime, parseServerDate } from '../lib/format'
import {
  isCanvasNodeAnimating,
  shouldShowCanvasNodeProgress,
} from '../lib/canvasRunState'
import {
  canvasPersistenceSnapshot,
  readCanvasDraft,
  storeCanvasDraft,
  withoutCanvasRunState,
} from '../lib/canvasPersistence'
import { createId } from '../lib/id'
import { clipDisplayName, displayNodeLabel } from '../lib/canvasLabel'
import { QUICK_GENERATION } from '../lib/quickGeneration'
import {
  projectTitleOf,
  rememberProjectTitle,
  rememberProjectView,
} from '../lib/projectView'
import {
  BeefCanvas,
  estimatedSize,
  MIN_ZOOM,
  resolvedAspectRatios,
  type BeefCanvasHandle,
} from '../components/BeefCanvas'
import {
  IconArrowUp,
  IconCanvas,
  IconCheck,
  IconChevron,
  IconClose,
  IconCollapse,
  IconCopy,
  IconDownload,
  IconEdit,
  IconExpand,
  IconFilm,
  IconFolder,
  IconGear,
  IconHelp,
  IconImage,
  IconImmersive,
  IconList,
  IconMap,
  IconPause,
  IconPaste,
  IconPlay,
  IconPlus,
  IconRedo,
  IconRefresh,
  IconSend,
  IconSpark,
  IconTrash,
  IconUndo,
  IconUpload,
  IconVideo,
  IconVolume,
  IconVolumeOff,
  IconWand,
} from '../components/Icons'

type PromptReferencePlacement = {
  assetId: string
  offset: number
}

type FlowData = CanvasGraphNodeData & {
  nodeType: CanvasGraphNodeType
  previewUrl?: string
  outputUrl?: string
  audioUrl?: string
  mediaDuration?: number
  mediaPrompt?: string
  prompt_reference_layout_version?: number
  prompt_reference_layout?: PromptReferencePlacement[]
  reference_settings?: {
    params?: Record<string, unknown>
  }
  reference_data?: {
    params?: Record<string, unknown>
  }
  /** 后端按素材查到的最近一次失败任务（只用于显示，不存进画布） */
  last_failure?: NodeFailureInfo
  /** 素材图和当前设定对不上时的原因（lib/assetStale.ts，只用于显示，不存进画布） */
  asset_stale?: string
  prompt_customized?: boolean
}
export type FlowNode = FlowGraphNode<FlowData, 'canvasNode'>
/** 画布接口 asset_failures 的一项：项目素材 id → 最近一次失败且之后没成功的任务 */
export type NodeFailureInfo = { error: string; task_id?: string | null; failed_at?: string | null }
export type AssetFailureMap = Record<string, NodeFailureInfo>

type PromptCandidate = {
  nodeId: string
  source: string
  prompt: string
  mock: boolean
  workflowId?: string
}
type RunPreview = CanvasPreview & { revision: number; inputRevision: number }
type NodeRunAction = 'generate' | 'regenerate' | 'retry'

/** 只列预检判定要实际执行、且不在本次选择里的节点。文本透传和复用素材不产生额外任务。 */
function upstreamRunDetails(preview: CanvasPreview, nodes: FlowNode[], targets: string[]) {
  const requested = new Set(targets)
  const extra = (preview.entries || []).filter(entry => entry.action === 'run' && !requested.has(entry.node_id))
  const count = extra.length || Math.max(0, preview.rerun_count - requested.size)
  if (!count) return null
  const labels = new Map(nodes.map(node => [node.id, displayNodeLabel(node.data.label)]))
  return (
    <div className="sf-run-upstream">
      <strong>还会生成 {count} 个上游节点</strong>
      <span>
        本次共 {preview.rerun_count} 个任务
        {preview.reuse_count > 0 && ` · 复用 ${preview.reuse_count} 个`}
        {preview.estimated_seconds > 0 && ` · 预计 ${formatRunEstimate(preview.estimated_seconds)}`}
      </span>
      {extra.length > 0 && (
        <ul aria-label="额外生成的上游节点">
          {extra.map(entry => (
            <li key={entry.node_id}>
              <span>{MENU_LABEL[entry.node_type] || TYPE_LABEL[entry.node_type]}</span>
              <span>{labels.get(entry.node_id) || entry.node_id}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function referenceWarning(preview: CanvasPreview, onReview?: () => void) {
  const warnings = preview.reference_warnings
  if (!warnings?.length) return null
  return (
    <div className="sf-run-ref-warning">
      <span>{warnings.length > 1 && '共 ' + warnings.length + ' 条提醒。'}可在「连戏检查」里核对后再生成。</span>
      <div>{warnings.map((text, i) => <div key={i}>{text}</div>)}</div>
      {onReview && <button type="button" className="sf-btn ghost sm" onClick={onReview}>先去核对</button>}
    </div>
  )
}
const ClipCompareDialog = lazy(() => import('./comic-workspace/ClipCompareDialog'))
const ClipMarkersDialog = lazy(() => import('./comic-workspace/ClipMarkersDialog'))
const STALE_PREVIEW = '画布内容已变更，本次未提交，请确认后重新生成'
export type ComfyWorkflowOption = {
  id: string
  name: string
  output_type: string
  field_map?: Record<string, unknown>
  prompt_profile?: 'h3' | null
  operation?: 'character_swap' | null
}
const COMFY_WORKFLOW_VALUE_PREFIX = '__comfy_workflow__:'

// 存档里的 tail_frame 既可指上一段接戏，也可指本段的结束图。
function canvasInputRole(role: unknown, source?: FlowData, target?: FlowData): string {
  const legacy = !role && source?.nodeType === 'video_generation' && target?.nodeType === 'video_generation'
  if ((!legacy && role !== 'tail_frame') || !(source?.nodeType === 'video_generation' || source?.asset_kind === 'video')) {
    return String(role || '')
  }
  const before = source.params || {}
  const after = target?.params || {}
  if (cutForSetting(before, after)) return 'scene_change'
  if (cutForCast(before.characters, after.characters, !!after.continuity_reference)) return 'cast_change'
  return after.continuity_reference ? 'reference' : 'continuity'
}

function inputSlot(role: string) {
  return role === 'continuity' ? 'first_frame' : role
}

export function promptPolishContext(node: FlowNode, nodes: FlowNode[], edges: Edge[]) {
  const downstream = edges.filter((edge) => edge.source === node.id)
    .map((edge) => nodes.find((item) => item.id === edge.target))
    .filter((item) => item && ['image_generation', 'video_generation', 'audio_generation'].includes(item.data.nodeType))
  const generation = node.data.nodeType === 'prompt' && downstream.length === 1
    ? downstream[0] : node
  const types = [node.data.nodeType, ...downstream.map((item) => item!.data.nodeType)]
  const inputs = edges.filter((edge) => edge.target === generation?.id)
  const roles = inputs.map(edge => canvasInputRole(edge.data?.role, nodes.find(item => item.id === edge.source)?.data, generation?.data))
  const first = roles.includes('first_frame') || roles.includes('continuity')
  const last = roles.includes('tail_frame')
  const references = roles.includes('reference') || roles.includes('source_video')
  const useComfy = generation?.data.execution_engine === 'comfyui'
  return {
    scene: types.includes('audio_generation') ? 'music'
      : types.includes('video_generation') ? 'video' : 'image',
    ...(node.data.nodeType === 'prompt' && node.data.model_str ? { model_str: node.data.model_str } : {}),
    target_model: useComfy || !generation || generation.data.nodeType === 'prompt' ? null : generationPickerValue(generation.data) || null,
    workflow_id: useComfy
      ? generation.data.workflow_id || null : null,
    duration: generation?.data.nodeType === 'video_generation'
      ? Number(generation.data.params?.duration ?? generation.data.duration) || null : null,
    input_mode: generation && isChenyuT8(generationPickerValue(generation.data)) && (references || first) ? 'ref2va'
      : useComfy && references ? 'ref2va'
      : first && last ? 'fl2va' : first ? 'i2va' : last ? 'l2va'
      : references ? 'ref2va' : 't2va',
  }
}

export function comfyWorkflowIsV2V(workflow?: ComfyWorkflowOption): boolean {
  return Boolean(workflow?.field_map?.source_video)
}

function isH3VideoNode(data: CanvasGraphNodeData, workflows: ComfyWorkflowOption[]) {
  return data.nodeType === 'video_generation' && (
    isChenyuT8(generationPickerValue(data)) || (data.execution_engine === 'comfyui' &&
      workflows.some((workflow) => workflow.id === data.workflow_id && workflow.prompt_profile === 'h3'))
  )
}

function h3PromptTarget(data: CanvasGraphNodeData) {
  const model = generationPickerValue(data)
  return isChenyuT8(model) ? model : data.workflow_id
}

export function comfyWorkflowLabel(workflow: ComfyWorkflowOption): string {
  if (workflow.operation === 'character_swap') return 'OpenJutsu · 角色替换'
  return comfyWorkflowIsV2V(workflow)
    ? '动作迁移 · 跟着源视频的动作出片'
    : workflow.name
}

function nodeUsesV2VWorkflow(
  data: CanvasGraphNodeData,
  workflows: ComfyWorkflowOption[],
): boolean {
  const usesComfy =
    data.nodeType === 'comfyui' ||
    (data.nodeType === 'video_generation' &&
      data.execution_engine === 'comfyui')
  if (!usesComfy) return false
  return Boolean(
    data.v2v_source_required ||
      comfyWorkflowIsV2V(
        workflows.find((workflow) => workflow.id === data.workflow_id),
      ),
  )
}

function comfyWorkflowOptions(
  workflows: ComfyWorkflowOption[],
  outputType: 'image' | 'video',
): ChipOption[] {
  return workflows
    .filter((workflow) => workflow.output_type === outputType)
    .map((workflow) => ({
      value: `${COMFY_WORKFLOW_VALUE_PREFIX}${workflow.id}`,
      label: `${comfyWorkflowLabel(workflow)} · ComfyUI`,
      displayLabel: comfyWorkflowLabel(workflow),
      meta: workflow.operation === 'character_swap' ? '角色替换' : comfyWorkflowIsV2V(workflow)
        ? '动作迁移'
        : outputType === 'video'
          ? 'ComfyUI 视频'
          : 'ComfyUI 图片',
    }))
}

function generationPickerValue(data: CanvasGraphNodeData): string {
  if (data.execution_engine === 'comfyui' && data.workflow_id) {
    return `${COMFY_WORKFLOW_VALUE_PREFIX}${data.workflow_id}`
  }
  return data.model_str || (typeof data.params?.model_str === 'string' ? data.params.model_str : '')
}

function generationPickerPatch(
  value: string,
  workflows: ComfyWorkflowOption[],
): Partial<CanvasGraphNodeData> {
  if (!value.startsWith(COMFY_WORKFLOW_VALUE_PREFIX)) {
    return {
      execution_engine: 'shotfilm',
      model_str: value,
      workflow_id: undefined,
    }
  }
  const workflowId = value.slice(COMFY_WORKFLOW_VALUE_PREFIX.length)
  const workflow = workflows.find((workflow) => workflow.id === workflowId)
  if (!workflow) return {}
  return { execution_engine: 'comfyui', workflow_id: workflowId,
    ...(workflow.operation === 'character_swap' ? { connection_pool: 'remote' as const } : {}),
  }
}

type ComfyInstanceOption = {
  id: string
  name: string
  scope: 'local' | 'lan' | 'remote'
  base_url: string
  status: string
  queue_length: number
}

function isLoopbackComfyUrl(value: string): boolean {
  try {
    const host = new URL(value).hostname.toLowerCase()
    return host === 'localhost' || host === '::1' || host === '[::1]' || host.startsWith('127.')
  } catch {
    return false
  }
}

function comfyInstanceMatchesPool(
  instance: ComfyInstanceOption,
  pool: 'local' | 'lan' | 'remote',
): boolean {
  return (
    instance.scope === pool ||
    (pool === 'local' &&
      instance.scope === 'remote' &&
      isLoopbackComfyUrl(instance.base_url))
  )
}

const EMPTY_ASSETS: Asset[] = []
const CANVAS_VIDEO_PLAY_EVENT = 'shotfilm:canvas-video-play'
type MentionMenuPosition = {
  left: number
  top?: number
  bottom?: number
  width: number
  maxHeight: number
}
type PendingPromptCaret = {
  offset: number
  afterReferenceIndex?: number
}
type AgentMessage = {
  id: string
  role: 'user' | 'assistant'
  text: string
  skillsUsed?: string[]
  undo?: { before: string; after: string; inputRevision: number }
  undone?: boolean
  viewNodeIds?: string[]
}
type NodeClipboard = {
  node: FlowNode
  /** 复制节点时同时写进系统剪贴板的文字；粘贴时系统剪贴板还是它，就粘节点 */
  text?: string | null
  /** 写系统剪贴板失败时：之后在别处复制过东西 / 切走过窗口，就不再当节点粘 */
  stale?: boolean
}

type CanvasRailFilter = 'all' | 'image' | 'video' | 'audio' | 'related'
const railNameOrder = new Intl.Collator('zh-CN', { numeric: true })
const railRoleLabels: Record<string, string> = {
  first_frame: '首帧', tail_frame: '尾帧', reference: '参考素材', source_video: '源视频', singing: '音频', voice_reference: '角色音色',
  continuity: '尾帧接续', scene_change: '转场', cast_change: '切换出镜角色',
}

/** 画布导演写剧本被停止 / 中途断了：message 就是给用户看的完整说明（含已写出的内容），不再加「执行未完成」前缀 */
class CanvasStoryInterrupted extends Error {}

const AGENT_WELCOME: AgentMessage = {
  id: 'agent-welcome',
  role: 'assistant',
  text: '直接告诉我要改什么。我可以创作完整镜头、整理画布、连线、调整参数和提示词，也能准备一键生成。',
}

function loadAgentMessages(projectId: string): AgentMessage[] {
  if (!projectId) return [AGENT_WELCOME]
  try {
    const raw = localStorage.getItem(`sf_canvas_agent_history:${projectId}`)
    const saved = raw ? JSON.parse(raw) : []
    if (!Array.isArray(saved)) return [AGENT_WELCOME]
    const messages = saved
      .filter(
        (item): item is AgentMessage =>
          Boolean(item) &&
          typeof item.id === 'string' &&
          (item.role === 'user' || item.role === 'assistant') &&
          typeof item.text === 'string',
      )
      .slice(-12)
    return [AGENT_WELCOME, ...messages]
  } catch {
    return [AGENT_WELCOME]
  }
}

function loadAgentDraft(projectId: string) {
  let text = ''
  if (projectId) {
    try {
      text = localStorage.getItem(`sf_canvas_agent_draft:${projectId}`) || ''
    } catch {
      // Drafts still work in memory when storage is unavailable.
    }
  }
  return { projectId, text }
}

type ConnectedNode = {
  id: string
  edgeId: string
  label: string
  type: CanvasGraphNodeType
  assetKind?: string
  role?: string
  voiceActor?: string
  audioUrl?: string
  fromPrevious?: boolean
}

function connectedNodeTitle(item: ConnectedNode) {
  const role = railRoleLabels[item.role || '']
  return role ? `查看 ${item.label} · ${role}` : `查看 ${item.label}`
}

type CanvasTextSource = { id: string; label: string; text: string }

function isCapturedFrame(data: FlowData) {
  return data.nodeType === 'image_generation' && !!data.asset_id &&
    (data.params?.size === '原帧' || data.run_state?.stage === '视频截帧')
}

export function canvasTextSources(
  targetId: string,
  nodes: ReadonlyMap<string, FlowNode>,
  edges: readonly Edge[],
): CanvasTextSource[] {
  const target = nodes.get(targetId)?.data
  if (!target || target.workspace_id ||
    !['image_generation', 'video_generation', 'audio_generation'].includes(target.nodeType)) return []

  // 与 canvas_runtime._all_ancestor_prompts 的遍历顺序、提交时的正文去重保持一致。
  const parents = new Map<string, string[]>()
  for (const edge of edges) {
    // 和 graph_for_execution 一致。截帧连线用于追溯来源，不再传递旧剧本。
    const receiver = nodes.get(edge.target)?.data
    if (receiver && isCapturedFrame(receiver)) continue
    const source = nodes.get(edge.source)?.data
    if (target.nodeType === 'video_generation' && source?.nodeType !== 'prompt' && (
      source?.nodeType === 'video_generation' || source?.asset_kind === 'video' || source?.nodeType === 'audio_generation' ||
      (source?.nodeType === 'project_asset' && source.asset_kind === 'audio') ||
      ['reference', 'tail_frame', 'source_video'].includes(String(edge.data?.role || ''))
    )) continue
    if (!parents.has(edge.target)) parents.set(edge.target, [])
    parents.get(edge.target)!.push(edge.source)
  }
  const stack = [...(parents.get(targetId) || [])]
  const seen = new Set<string>()
  const sources = new Map<string, CanvasTextSource>()
  while (stack.length) {
    const id = stack.pop()!
    if (seen.has(id)) continue
    seen.add(id)
    const data = nodes.get(id)?.data
    if (data?.nodeType === 'prompt') {
      const text = data.prompt?.trim()
      if (text && !sources.has(text)) {
        sources.set(text, { id, label: displayNodeLabel(data.label) || TYPE_LABEL.prompt, text })
      }
    }
    stack.push(...(parents.get(id) || []))
  }
  return Array.from(sources.values())
}

type ProjectAssetSavePatch = {
  name?: string
  description?: string
  prompt?: string
  audio_text?: string
}

// 素材文本另存到所属工坊。只给本页实际编辑过的字段记版本，移动节点、刷新工坊和换图不回写旧值。
type AssetEdit = { name?: symbol; description?: symbol; prompt?: symbol; customized?: boolean }
type HistoryPoint = { snapshot: string; assetEdits: Map<string, AssetEdit> }

const PROMPT_REFERENCE_LAYOUT_VERSION = 2
const LEGACY_MEDIA_REFERENCE_RE =
  /\{\{\s*(Image|Mixed|Video|Audio)\s+(\d+)\s*\}\}/gi
const INLINE_ASSET_REFERENCE_RE =
  /\[creative-asset:([0-9a-fA-F-]{6,})\]/gi

export function normalizeLegacyPromptReferences(
  data: FlowData,
  referenceAssets: Asset[],
  referenceNodeAssetIds: ReadonlyMap<string, string> = new Map(),
  allAssets: Asset[] = referenceAssets,
  projectAssets: ProjectAsset[] = [],
): { prompt: string; layout: PromptReferencePlacement[] } | null {
  const prompt = String(data.prompt || '')
  if (prompt.search(LEGACY_MEDIA_REFERENCE_RE) < 0 && prompt.search(INLINE_ASSET_REFERENCE_RE) < 0) return null

  const referenceNodeByAssetId = new Map<string, string>()
  for (const asset of allAssets) {
    const nodeKey = asset.source_params?.reference_node_key
    if (typeof nodeKey === 'string' && nodeKey) {
      referenceNodeByAssetId.set(asset.id, nodeKey)
    }
  }

  const settings =
    data.reference_settings?.params || data.reference_data?.params || {}
  const orderNames: Record<string, string> = {
    image: 'imageListOrder',
    mixed: 'mixedListOrder',
    video: 'videoListOrder',
    audio: 'audioListOrder',
  }
  const referencedAsset = (kind: string, index: number) => {
    const orderName = orderNames[kind.toLowerCase()]
    const order = orderName ? settings[orderName] : null
    if (!Array.isArray(order) || !order[index - 1]) return ''
    const nodeKey = String(order[index - 1])
    const edgeAssetId = referenceNodeAssetIds.get(nodeKey)
    if (edgeAssetId && referenceAssets.some((asset) => asset.id === edgeAssetId)) {
      return edgeAssetId
    }
    return (
      referenceAssets.find(
        (asset) => referenceNodeByAssetId.get(asset.id) === nodeKey,
      )?.id || ''
    )
  }

  let normalized = ''
  let cursor = 0
  const layout: PromptReferencePlacement[] = []
  const assetById = new Map(allAssets.map((asset) => [asset.id, asset]))
  const projectAssetById = new Map(
    projectAssets.map((asset) => [asset.id, asset]),
  )
  const references: Array<{ start: number; end: number; assetId: string }> = []
  for (const match of prompt.matchAll(LEGACY_MEDIA_REFERENCE_RE)) {
    const assetId = referencedAsset(match[1], Number(match[2]))
    if (assetId) {
      references.push({
        start: match.index ?? 0,
        end: (match.index ?? 0) + match[0].length,
        assetId,
      })
    }
  }
  for (const match of prompt.matchAll(INLINE_ASSET_REFERENCE_RE)) {
    const directAsset = assetById.get(match[1])
    const projectAsset = projectAssetById.get(match[1])
    const directReference = directAsset
      ? referenceAssets.find((asset) => asset.id === directAsset.id)
      : undefined
    const projectReference = projectAsset
      ? referenceAssets.find(
          (asset) =>
            asset.id === projectAsset.asset_id ||
            (Boolean(projectAsset.image_url) &&
              mediaUrlKey(asset.url || asset.thumbnail_url) ===
                mediaUrlKey(projectAsset.image_url)),
        )
      : undefined
    const resolvedAssetId =
      directReference?.id ||
      projectReference?.id ||
      (directAsset
        ? directAsset.id
        : projectAsset?.asset_id && assetById.has(projectAsset.asset_id)
          ? projectAsset.asset_id
          : projectAsset
            ? `canvas:asset:${projectAsset.id}`
            : '')
    if (!resolvedAssetId) continue
    const tokenStart = match.index ?? 0
    const end = tokenStart + match[0].length
    const title = String(projectAsset?.name || directAsset?.title || '')
    const titleStart = Math.max(0, tokenStart - title.length)
    references.push({
      start:
        title && prompt.slice(titleStart, tokenStart) === title
          ? titleStart
          : tokenStart,
      end,
      assetId: resolvedAssetId,
    })
  }
  references.sort((left, right) => left.start - right.start)
  for (const reference of references) {
    if (reference.start < cursor) continue
    normalized += prompt.slice(cursor, reference.start)
    layout.push({ assetId: reference.assetId, offset: normalized.length })
    cursor = reference.end
  }
  normalized += prompt.slice(cursor)
  if (!layout.length) return null
  const leadingWhitespace = normalized.length - normalized.trimStart().length
  return {
    prompt: normalized.trim(),
    layout: layout.map((item) => ({
      ...item,
      offset: Math.max(0, item.offset - leadingWhitespace),
    })),
  }
}

export function referenceAssetNumber(
  assets: Array<Pick<Asset, 'id'>>,
  assetId: string,
  fallbackIndex: number,
): number {
  const index = assets.findIndex((asset) => asset.id === assetId)
  return index >= 0 ? index + 1 : fallbackIndex + 1
}

function readPromptReferenceLayout(data: FlowData): PromptReferencePlacement[] {
  if (data.prompt_reference_layout_version !== PROMPT_REFERENCE_LAYOUT_VERSION) {
    return []
  }
  const raw = data.prompt_reference_layout
  if (!Array.isArray(raw)) return []
  return raw
    .map((item) => {
      if (!item || typeof item !== 'object') return null
      const value = item as { assetId?: unknown; offset?: unknown }
      if (typeof value.assetId !== 'string') return null
      return {
        assetId: value.assetId,
        offset: Math.max(0, Number(value.offset) || 0),
      }
    })
    .filter((item): item is PromptReferencePlacement => Boolean(item))
}

export function insertPromptReferencePlacement(
  placements: PromptReferencePlacement[],
  assetId: string,
  start: number,
  removeEnd: number,
): {
  placements: PromptReferencePlacement[]
  insertedIndex: number
} {
  const safeStart = Math.max(0, Math.round(start))
  const safeRemoveEnd = Math.max(safeStart, Math.round(removeEnd))
  const removedLength = safeRemoveEnd - safeStart
  let insertedIndex = placements.findIndex((item) => item.offset > safeStart)
  if (insertedIndex < 0) insertedIndex = placements.length

  const next = placements.map((item) => {
    if (item.offset >= safeRemoveEnd) {
      return { ...item, offset: item.offset - removedLength }
    }
    if (item.offset > safeStart) {
      return { ...item, offset: safeStart }
    }
    return item
  })
  next.splice(insertedIndex, 0, { assetId, offset: safeStart })
  return { placements: next, insertedIndex }
}

export function removePromptMention(
  value: string,
  start: number,
  caret: number,
): string {
  const safeStart = Math.max(0, Math.min(value.length, Math.round(start)))
  const safeEnd = Math.max(safeStart, Math.min(value.length, Math.round(caret)))
  return `${value.slice(0, safeStart)}${value.slice(safeEnd)}`
}

function canvasNodeFallbackAsset(node: FlowNode): Asset | null {
  const data = node.data
  const url = [
    data.outputUrl,
    data.asset_url,
    data.previewUrl,
    data.audioUrl,
  ].find((value): value is string => typeof value === 'string' && Boolean(value))
  if (!url) return null
  const assetKind = String(
    data.asset_kind || data.nodeType || data.node_type || '',
  ).toLowerCase()
  const type = assetKind.includes('audio')
    ? 'audio'
    : assetKind.includes('video')
      ? 'video'
      : 'image'
  return {
    id: `canvas:${node.id}`,
    type,
    url,
    cdn_url: null,
    thumbnail_url:
      typeof data.thumbnail_url === 'string' ? data.thumbnail_url : null,
    width: Number(data.width) || null,
    height: Number(data.height) || null,
    duration_sec: Number(data.duration_sec) || null,
    file_size_bytes: null,
    mime_type: null,
    source_model: typeof data.model_str === 'string' ? data.model_str : null,
    source_model_label: null,
    source_prompt:
      typeof data.source_prompt === 'string' ? data.source_prompt : null,
    source_params: {
      reference_node_key: node.id,
      canvas_node_fallback: true,
    },
    title: String(data.label || TYPE_LABEL[data.nodeType] || '参考素材'),
    is_favorited: false,
    task_id: null,
    conversation_id: null,
    project_id: null,
    created_at: null,
  }
}

function canvasNodeReferenceAsset(node: FlowNode): Asset | null {
  const fallback = canvasNodeFallbackAsset(node)
  if (!fallback) return null
  const assetId =
    typeof node.data.asset_id === 'string' ? node.data.asset_id.trim() : ''
  return assetId ? { ...fallback, id: assetId } : fallback
}

function projectAssetMentionAsset(
  asset: ProjectAsset,
  nodeId: string,
): Asset | null {
  if (!asset.image_url) return null
  return {
    id: asset.asset_id || `canvas:${nodeId}`,
    type: 'image',
    url: asset.image_url,
    cdn_url: null,
    thumbnail_url: asset.image_url,
    width: null,
    height: null,
    duration_sec: null,
    file_size_bytes: null,
    mime_type: null,
    source_model: null,
    source_model_label: null,
    source_prompt: asset.prompt || asset.description || null,
    source_params: {
      reference_node_key: nodeId,
      project_asset_id: asset.id,
      canvas_node_fallback: true,
    },
    title: asset.name,
    is_favorited: false,
    task_id: null,
    conversation_id: null,
    project_id: asset.project_id,
    created_at: asset.created_at,
  }
}

function referenceAssetKey(asset: Asset): string {
  const rawUrl = String(asset.url || asset.cdn_url || asset.thumbnail_url || '').trim()
  if (!rawUrl) return `id:${asset.id}`
  try {
    const url = new URL(rawUrl, 'http://shotfilm.local')
    return `url:${asset.type}:${url.pathname}${url.search}`
  } catch {
    return `url:${asset.type}:${rawUrl}`
  }
}

export function canvasReferenceLinks(
  nodes: FlowNode[],
  edges: Edge[],
  assets: Asset[],
) {
  const referenceAssetsByNode = new Map<string, Asset[]>()
  const referenceNodeAssetIdsByNode = new Map<string, Map<string, string>>()
  const referenceEdgesByNode = new Map<string, Map<string, string>>()
  const sourceVideoAssetsByNode = new Map<string, Asset>()
  const sourceVideoEdgesByNode = new Map<string, string>()
  const nodeById = new Map(nodes.map((node) => [node.id, node]))
  const incoming = new Map<string, Edge[]>()
  for (const edge of edges) {
    const bucket = incoming.get(edge.target)
    if (bucket) bucket.push(edge)
    else incoming.set(edge.target, [edge])
  }
  const mediaAssetById = new Map(
    assets
      .filter(
        (asset) =>
          Boolean(asset.url) &&
          ['image', 'video', 'audio'].includes(asset.type),
      )
      .map((asset) => [asset.id, asset]),
  )
  const fallbackAssetByCanvasId = new Map<string, Asset>()
  for (const node of nodes) {
    const fallback = canvasNodeFallbackAsset(node)
    if (fallback) fallbackAssetByCanvasId.set(fallback.id, fallback)
    const referenceFallback = canvasNodeReferenceAsset(node)
    if (referenceFallback) {
      fallbackAssetByCanvasId.set(referenceFallback.id, referenceFallback)
    }
  }

  for (const node of nodes) {
    const connected: Asset[] = []
    const nodeAssetIds = new Map<string, string>()
    const linkedEdges = new Map<string, string>()
    for (const edge of incoming.get(node.id) || []) {
      const source = nodeById.get(edge.source)
      if (!source) continue
      const role = canvasInputRole(edge.data?.role, source.data, node.data)
      if (role === 'scene_change' || role === 'cast_change') continue
      const sourceAssetIds = [
        ...(source.data.asset_id ? [source.data.asset_id] : []),
        ...(source.data.run_state?.asset_ids || []),
      ]
      if (edge.data?.role === 'source_video') {
        const fallbackVideo = canvasNodeReferenceAsset(source)
        const sourceVideo =
          sourceAssetIds
            .map((assetId) => mediaAssetById.get(assetId))
            .find((asset): asset is Asset => asset?.type === 'video') ||
          (fallbackVideo?.type === 'video' ? fallbackVideo : null)
        if (sourceVideo && !sourceVideoAssetsByNode.has(node.id)) {
          sourceVideoAssetsByNode.set(node.id, sourceVideo)
          sourceVideoEdgesByNode.set(node.id, edge.id)
        }
        continue
      }
      for (const assetId of sourceAssetIds) {
        const asset = mediaAssetById.get(assetId)
        if (asset) connected.push(asset)
        if (!linkedEdges.has(assetId)) linkedEdges.set(assetId, edge.id)
      }
      const sourceAssetId = sourceAssetIds.find((assetId) =>
        mediaAssetById.has(assetId),
      )
      if (sourceAssetId) nodeAssetIds.set(source.id, sourceAssetId)
      if (!sourceAssetId) {
        const fallbackAsset = canvasNodeReferenceAsset(source)
        if (fallbackAsset) {
          connected.push(fallbackAsset)
          linkedEdges.set(fallbackAsset.id, edge.id)
          nodeAssetIds.set(source.id, fallbackAsset.id)
        }
      }
    }
    const inlineAssetIds = readPromptReferenceLayout(node.data).map(
      (item) => item.assetId,
    )
    const inlineAssets = inlineAssetIds
      .map(
        (assetId) =>
          mediaAssetById.get(assetId) ||
          fallbackAssetByCanvasId.get(assetId),
      )
      .filter((asset): asset is Asset => Boolean(asset))
    const linkedAssets = [...connected, ...inlineAssets]
    const seenReferenceKeys = new Set<string>()
    referenceAssetsByNode.set(
      node.id,
      linkedAssets.filter((asset) => {
        const key = referenceAssetKey(asset)
        if (seenReferenceKeys.has(key)) return false
        seenReferenceKeys.add(key)
        return true
      }),
    )
    referenceNodeAssetIdsByNode.set(node.id, nodeAssetIds)
    referenceEdgesByNode.set(node.id, linkedEdges)
  }
  return {
    referenceAssetsByNode,
    referenceNodeAssetIdsByNode,
    referenceEdgesByNode,
    sourceVideoAssetsByNode,
    sourceVideoEdgesByNode,
  }
}

type CanvasEditorActions = {
  projectId: string
  assets: Asset[]
  projectAssets: ProjectAsset[]
  projectAssetNodeIds: Map<string, string>
  comfyWorkflows: ComfyWorkflowOption[]
  comfyInstances: ComfyInstanceOption[]
  referenceAssetsByNode: Map<string, Asset[]>
  referenceNodeAssetIdsByNode: Map<string, Map<string, string>>
  referenceEdgesByNode: Map<string, Map<string, string>>
  sourceVideoAssetsByNode: Map<string, Asset>
  sourceVideoEdgesByNode: Map<string, string>
  promptRevision: number
  pendingPrompts: Set<() => void>
  optimizingId: string | null
  generationBusy: boolean
  savingRetry: boolean
  candidate: PromptCandidate | null
  selectedNodeId: string | null
  upstream: ConnectedNode[]
  downstream: ConnectedNode[]
  textSources: CanvasTextSource[]
  relatedNodeIds: Set<string>
  updateNode: (id: string, patch: Partial<FlowData>) => void
  updateParam: (id: string, key: string, value: unknown) => void
  setVoiceActor: (edgeId: string, actor: string) => void
  saveProjectAsset: (id: string, patch: ProjectAssetSavePatch) => void
  flushProjectAsset: (id: string) => Promise<boolean>
  uploadProjectAssetMedia: (id: string, file: File, kind: 'image' | 'audio') => Promise<void>
  importFrame: (id: string, files: FileList | null, role: 'first_frame' | 'tail_frame') => void
  uploadReferenceMedia: (
    targetId: string,
    files: File[],
    role?: 'reference' | 'source_video',
  ) => Promise<void>
  optimizePrompt: (id: string) => void
  textPolishContext: (id: string) => ReturnType<typeof promptPolishContext>
  addTextOutput: (id: string, type: 'image_generation' | 'video_generation' | 'audio_generation') => void
  openStoryboard: (id: string) => void
  setTextPending: (id: string, pending: boolean) => void
  restorePrompt: (id: string) => void
  updateCandidate: (value: string) => void
  adoptCandidate: (id: string) => void
  discardCandidate: () => void
  selectNode: (id: string) => void
  focusNode: (id: string) => void
  connectAsset: (assetId: string, targetId: string, replaceEdgeId?: string) => void
  removeReference: (edgeId: string, assetTitle?: string) => void
  removeNode: (id: string) => void
  expandNode: (id: string) => void
  openMedia: (src: string, title: string, kind: 'image' | 'video') => void
  requestNodeGeneration: (id: string, action?: NodeRunAction) => void
  cancelNodeGeneration: (id: string) => void
  captureVideoFrame: (
    videoNodeId: string,
    sourceUrl: string,
    timeSec: number,
  ) => Promise<void>
  startNextShot: (frameNodeId: string) => void
  planNextShot: (nodeId: string, durations: number[]) => void
  clearSelection: () => void
  openWorkspace: () => void
}

const CanvasEditorContext = createContext<CanvasEditorActions | null>(null)

function useCanvasEditor() {
  const editor = useContext(CanvasEditorContext)
  if (!editor) throw new Error('Canvas editor context is missing')
  return editor
}

const TYPE_LABEL: Record<CanvasGraphNodeType, string> = {
  prompt: '提示词',
  project_asset: '项目素材',
  image_generation: '图像生成',
  video_generation: '视频生成',
  audio_generation: '音频生成',
  comfyui: 'ComfyUI',
  output: '输出',
  group: '分组',
  note: '注释',
}

/* 添加菜单里的叫法（参考 shuo）：主列叫「文本 / 图像 / 视频 / 音频」，功能节点带一句说明 */
const MENU_LABEL: Partial<Record<CanvasGraphNodeType, string>> = {
  prompt: '文本',
  image_generation: '图像',
  video_generation: '视频',
  audio_generation: '音频',
  output: '合成视频',
  project_asset: '项目素材',
}
const MENU_DESC: Partial<Record<CanvasGraphNodeType, string>> = {
  output: '把上游片段按顺序拼成一条成片',
  project_asset: '角色 / 场景 / 道具，可作为参考图连到生成节点',
}

/** 节点卡片上浮动工具条发出的动作，由画布页统一处理（下载、存资产等需要页面级状态） */
const NODE_ACTION_EVENT = 'shotfilm:canvas-node-action'
type MediaTool =
  | 'trim' | 'marks' | 'frame-first' | 'frame-last' | 'contact' | 'reverse' | 'extract_audio' | 'mute' | 'next-shot'
  | 'grid' | 'crop' | 'rotate' | 'flip' | 'ref-image' | 'ref-video' | 'annotate'
type NodeActionDetail = {
  id: string
  action: 'download' | 'save' | 'duplicate' | 'delete' | 'more' | 'arrange' | MediaTool
    | 'open-workshop' | 'import-episode' | 'edit-clip' | 'replace-media' | 'tb' | 'retry-describe'
  /** 图片工具条（CanvasNodeToolbar）发出的具体操作 */
  tb?: ToolbarAction
  x?: number
  y?: number
  time?: number
  episodeId?: string
  file?: File
}
function emitNodeAction(detail: NodeActionDetail) {
  window.dispatchEvent(new CustomEvent<NodeActionDetail>(NODE_ACTION_EVENT, { detail }))
}

const COMPATIBLE_TARGETS: Record<CanvasGraphNodeType, Set<CanvasGraphNodeType>> = {
  prompt: new Set(['image_generation', 'video_generation', 'audio_generation', 'comfyui']),
  project_asset: new Set(['image_generation', 'video_generation', 'audio_generation', 'comfyui']),
  image_generation: new Set([
    'image_generation',
    'video_generation',
    'comfyui',
    'output',
  ]),
  video_generation: new Set([
    'image_generation',
    'video_generation',
    'comfyui',
    'output',
  ]),
  audio_generation: new Set(['video_generation']),
  comfyui: new Set(['image_generation', 'video_generation', 'output']),
  output: new Set(),
  group: new Set(),
  note: new Set(),
}

const TYPE_PREFIX: Record<CanvasGraphNodeType, string> = {
  prompt: 'prompt',
  project_asset: 'asset',
  image_generation: 'image',
  video_generation: 'video',
  audio_generation: 'audio',
  comfyui: 'comfy',
  output: 'output',
  group: 'group',
  note: 'note',
}

function canCopyCanvasNode(node: FlowNode) {
  return node.data.nodeType !== 'project_asset' && node.data.nodeType !== 'group' &&
    !node.data.workspace_script && node.id !== SCRIPT_CARD_ID && !node.id.startsWith(WORKSHOP_NODE_PREFIX)
}

function cloneCanvasNode(source: FlowNode, position: XYPosition): FlowNode {
  const {
    previewUrl: _previewUrl,
    outputUrl: _outputUrl,
    audioUrl: _audioUrl,
    last_failure: _lastFailure,
    group_member_ids: _groupMembers,
    ...data
  } = source.data
  // 工坊片段的副本是独立草稿。保留提示词和已有媒体，但不能再回写原片段。
  for (const key of Object.keys(data)) {
    if (key.startsWith('workspace_') || key.startsWith('story_')) delete data[key]
  }
  return {
    ...source,
    id: `${TYPE_PREFIX[source.data.nodeType]}-${createId().slice(0, 8)}`,
    position,
    data: {
      ...data,
      previewUrl: typeof data.preview_url === 'string' ? data.preview_url : undefined,
      outputUrl: typeof data.video_url === 'string' ? data.video_url : undefined,
      label: `${source.data.label || TYPE_LABEL[source.data.nodeType]} 副本`,
      params: data.params ? { ...data.params } : undefined,
      run_state: undefined,
      status: 'idle',
    },
    selected: true,
  }
}

const STATUS_LABEL: Record<string, string> = {
  idle: '待生成',
  pending: '等待上游',
  queued: '排队中',
  running: '生成中',
  succeeded: '已完成',
  reused: '已复用',
  failed: '失败',
  blocked: '被卡住',
  canceled: '已取消',
}

const RUN_ACTIVE = new Set(['pending', 'running', 'queued'])
/** 写系统剪贴板：没有 clipboard API（非 https 访问）或被拒绝时退回旧办法，仍失败返回 false，不抛错 */
async function copyTextSafe(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    /* 退回下面的旧办法 */
  }
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0'
    document.body.appendChild(area)
    area.select()
    const ok = document.execCommand('copy')
    area.remove()
    return ok
  } catch {
    return false
  }
}
/** 画布能直接导入的本地文件：和后端 /assets/upload 的扩展名白名单（storage.IMAGE_EXT / VIDEO_EXT / AUDIO_EXT）一致 */
const IMPORTABLE_MEDIA_EXT = /\.(png|jpe?g|webp|gif|mp4|mov|webm|m4v|mp3|wav|m4a|aac|ogg)$/i
function isImportableMedia(file: File) {
  return IMPORTABLE_MEDIA_EXT.test(file.name)
}
/** 和后端 settings.upload_max_mb（默认 50）一致：超过的先拦下，免得整个传完才被拒 */
const UPLOAD_MAX_MB = 50
type MediaDropRole = 'reference' | 'first_frame' | 'tail_frame'
/** 视口保存和读取共用缩放下限，兼容旧版 250% 的画布。 */
function safeCanvasViewport(viewport: { x?: unknown; y?: unknown; zoom?: unknown } | null | undefined) {
  const finite = (value: unknown, fallback: number) => {
    const number = Number(value)
    return Number.isFinite(number) ? number : fallback
  }
  return {
    x: Math.max(-1_000_000, Math.min(1_000_000, finite(viewport?.x, 0))),
    y: Math.max(-1_000_000, Math.min(1_000_000, finite(viewport?.y, 0))),
    zoom: Math.max(MIN_ZOOM, Math.min(2.5, finite(viewport?.zoom, 1))),
  }
}
/** 存盘前最后一道兜底：去掉重复节点，以及重复、自己连自己、指向不存在节点的连线（旧数据留下的），不让一条坏数据拖住整张画布 */
function sanitizeGraphForSave(graphNodes: CanvasGraphNode[], graphEdges: CanvasGraphEdge[]) {
  const seenNodes = new Set<string>()
  const cleanNodes = graphNodes.filter((node) => {
    if (!node.id || seenNodes.has(node.id)) return false
    seenNodes.add(node.id)
    return true
  })
  const seenEdges = new Set<string>()
  const cleanEdges = graphEdges.filter((edge) => {
    if (!edge.id || seenEdges.has(edge.id)) return false
    if (edge.source === edge.target || !seenNodes.has(edge.source) || !seenNodes.has(edge.target)) return false
    seenEdges.add(edge.id)
    return true
  })
  return { nodes: cleanNodes, edges: cleanEdges }
}
/** 画布保存失败的原因写成中文（422 的原文是英文字段校验） */
function canvasSaveErrorText(error: unknown): string {
  const status = error instanceof ApiError ? error.status : 0
  const message = (error as Error)?.message || '未知原因'
  /* 413：保存前自己拦下的「画布太大」，文案已经写好 */
  if (status === 413) return message
  if (status === 422) {
    /* 打磨 12：常见的两种 422 说成人话（原文是英文字段校验 / 英文节点类型） */
    if (/at most \d+ items|too_long|too many/i.test(message)) {
      return `画布上的节点或连线太多（一张画布最多 ${CANVAS_SAVE_NODE_LIMIT} 个节点、${CANVAS_SAVE_EDGE_LIMIT} 条连线），存不上。改动还在这个页面上，先别刷新：删掉一些用不到的节点后会自动保存`
    }
    if (/不能连接到|循环连接|连线必须|不能连接自己|不能为空或重复|不支持的节点类型/.test(message)) {
      const readable = message.replace(
        /\b(prompt|project_asset|image_generation|video_generation|audio_generation|comfyui|output|group|note)\b/g,
        (type) => TYPE_LABEL[type as CanvasGraphNodeType] || type,
      )
      return `画布里有一条连线或一个节点不合规（${readable.slice(0, 80)}），整张画布暂时存不上。改动还在这个页面上：按 Ctrl+Z 撤销刚才的连线，或者删掉那条连线，之后会自动保存`
    }
    return `后端不接受这份画布数据（${message.slice(0, 120)}）。改动还在这个页面上，先别刷新，把这条提示截图发给开发者`
  }
  if (status === 404) return '这个画布已经不存在（可能被删除了）'
  if (status === 403) return '没有权限修改这个画布'
  if (status >= 500) return `后端出错或正在重启（${status}）`
  return message
}
/** 文本节点里有没有 Markdown 写法（标题、列表、加粗、分隔线）：有才在不编辑时显示渲染效果 */
const TEXT_MARKDOWN_HINT = /(^|\n)\s{0,3}(#{1,3}\s|[-*]\s|\d+[.)]\s|(-{3,}|\*{3,})\s*(\n|$))|\*\*[^*\n]+\*\*/
/** 剪贴板里的文件类型 → 扩展名（和 IMPORTABLE_MEDIA_EXT 对得上） */
const CLIPBOARD_MIME_EXT: Record<string, string> = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif',
  'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm',
  'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'aac', 'audio/ogg': 'ogg',
}
/** 多选「批量生成」能带上的节点类型、一次最多几个（和后端 canvas_graph.MAX_BATCH_TARGETS 一致） */
const BATCH_RUN_TYPES = new Set<string>(['image_generation', 'video_generation', 'audio_generation', 'comfyui'])
const BATCH_RUN_LIMIT = 20
const HISTORY_LIMIT = 40
/** 后端一张画布最多存这么多（schemas.ProjectCanvasIn）；超了整张画布存不上，保存前先拦下并说清楚（打磨 12） */
const CANVAS_SAVE_NODE_LIMIT = 1000
const CANVAS_NODE_WARN_AT = 900
const NODE_MENU_TYPES: CanvasGraphNodeType[] = [
  'prompt',
  'project_asset',
  'image_generation',
  'video_generation',
  'audio_generation',
  'output',
]

export function nodeMenuTypesForConnection(
  anchorType?: CanvasGraphNodeType,
  direction: 'input' | 'output' = 'output',
) {
  if (!anchorType) return NODE_MENU_TYPES
  return NODE_MENU_TYPES.filter((type) =>
    direction === 'output'
      ? COMPATIBLE_TARGETS[anchorType].has(type)
      : COMPATIBLE_TARGETS[type].has(anchorType),
  )
}

const NODE_SEARCH_TERMS: Partial<Record<CanvasGraphNodeType, string>> = {
  prompt: '文本 text prompt',
  project_asset: '素材 asset',
  image_generation: '图片 image picture',
  video_generation: '视频 video',
  audio_generation: '声音 音乐 audio music',
  output: '成片 导出 output export',
}

function nodeIcon(type: CanvasGraphNodeType, size = 15) {
  if (type === 'prompt') return <PenLine size={size} />
  if (type === 'project_asset') return <IconFolder size={size} />
  if (type === 'image_generation') return <IconImage size={size} />
  if (type === 'video_generation') return <IconVideo size={size} />
  if (type === 'audio_generation') return <IconVolume size={size} />
  if (type === 'comfyui') return <IconWand size={size} />
  if (type === 'output') return <IconPlay size={size} />
  return <IconList size={size} />
}

/**
 * 素材设定里的素材状态（pending / generating / ready / failed）换成画布节点的运行状态。
 * 素材的 pending 是「还没出图」，不是「等上游」：原样用会被算成「1 项生成中」，还会显示英文 ready。
 */
function projectAssetRunStatus(status?: string | null, hasImage = false): string {
  if (status === 'generating') return 'running'
  if (status === 'ready') return 'succeeded'
  if (status === 'failed') return 'failed'
  if (!status || status === 'pending') return hasImage ? 'succeeded' : 'idle'
  return status
}

/**
 * 打磨16：工作台同步来的片段 / 分镜（data.workspace_id）带的是工作台的原始状态（pending / rendering / ready / stale / failed_hard…），
 * 工作台出片任务还有 leased / awaiting_poll。原样用会显示英文，还会把「还没出片」的 pending 当成「等待上游」，
 * 节点栏底部算成「N 项生成中」、卡片外圈一直呼吸。后端有成片时已经写成 succeeded，
 * 所以这里收到的 ready / stale / framed 都是「还没有能播的成片」，按「待生成」显示。
 */
function workspaceRunStatus(status: string | null | undefined, pendingAs: 'idle' | 'queued'): string | undefined {
  if (!status) return undefined
  if (status === 'pending') return pendingAs
  if (status === 'requeued') return 'queued'
  if (status === 'rendering' || status === 'leased' || status === 'awaiting_poll') return 'running'
  if (status === 'failed_hard') return 'failed'
  if (status === 'ready' || status === 'stale' || status === 'framed') return 'idle'
  return status
}

/* 打磨17：工作台 / 任务原样带来的英文状态，换成画布的叫法（以前查不到就把英文原样显示出来） */
const STATUS_ALIAS: Record<string, string> = {
  rendering: 'running',
  leased: 'running',
  awaiting_poll: 'running',
  failed_hard: 'failed',
  error: 'failed',
  cancelled: 'canceled',
  completed: 'succeeded',
  done: 'succeeded',
}

/** 打磨17：后端不少说明还写「设置 → 模型服务」「设置 → 模型服务API」，真实入口是右上角「◎ 模型服务」里的「服务与模型」 */
function fixEntryName(text: string): string {
  return text.replace(/「(?:账号)?设置\s*→\s*模型服务(?:API)?」/g, '右上角「◎ 模型服务」里的「服务与模型」')
}

function statusText(status?: string) {
  const key = STATUS_ALIAS[status || ''] || status || 'idle'
  return STATUS_LABEL[key] || (/[\u4e00-\u9fff]/.test(key) ? key : '待生成')
}

function canvasRailKind(data: FlowData): Exclude<CanvasRailFilter, 'all' | 'related'> | 'text' {
  if (data.nodeType === 'audio_generation') return 'audio'
  if (data.nodeType === 'video_generation') return 'video'
  if (data.nodeType === 'image_generation') return 'image'
  if (data.nodeType === 'project_asset') {
    if (data.asset_kind === 'video') return 'video'
    if (data.asset_kind === 'audio') return 'audio'
    return 'image'
  }
  if (data.nodeType === 'output') {
    return data.outputUrl ? 'video' : 'image'
  }
  if (data.nodeType === 'comfyui') {
    if (data.outputUrl) return 'video'
    if (data.previewUrl) return 'image'
  }
  return 'text'
}

function reviewTarget(projectId: string, node: FlowNode) {
  const linked = node.data.story_clip_id || (node.data.workspace_source === 'clip' && node.data.workspace_id)
  return { projectId: String(node.data.story_project_id || projectId), clipId: String(linked || 'canvas:' + node.id) }
}

function compareImage(node?: FlowNode): CompareImage[] {
  if (!node || canvasRailKind(node.data) !== 'image') return []
  const url = mediaUrl(node.data.previewUrl || node.data.asset_url)
  return url ? [{ id: node.id, label: displayNodeLabel(node.data.label) || '图片', url }] : []
}

const TERMINAL_TASK_STATUS = new Set(['succeeded', 'failed', 'canceled'])

async function waitForTask(
  taskId: string, onProgress?: (task: Task) => void, signal?: AbortSignal, onDisconnect?: () => void,
) {
  let failures = 0
  for (let attempt = 0; attempt < 1200; attempt += 1) {
    let out: { task: Task }
    try {
      out = await api(`/tasks/${taskId}`, { signal, retries: onDisconnect ? 0 : undefined })
    } catch (error) {
      signal?.throwIfAborted()
      if (!onDisconnect || !(error instanceof ApiError) ||
        !(error.status === 0 || error.status === 408 || error.status === 429 || error.status >= 500)) throw error
      // 只重读已提交的任务，绝不重发生成请求。回到前台或网络恢复时立即再查。
      if (!failures) onDisconnect()
      await waitForTaskPoll(Math.min(15000, 2000 * 2 ** Math.min(failures++, 3)), signal, true)
      signal?.throwIfAborted()
      continue
    }
    signal?.throwIfAborted()
    failures = 0
    const task = out.task
    onProgress?.(task)
    signal?.throwIfAborted()
    if (task.status === 'succeeded') return task
    if (TERMINAL_TASK_STATUS.has(task.status)) {
      throw new Error(task.error || (task.status === 'canceled' ? '任务已取消' : '任务失败'))
    }
    await waitForTaskPoll(1500, signal)
    signal?.throwIfAborted()
  }
  throw new Error('任务等待超时，请到任务记录里查看进度')
}

function nodeSummary(data: FlowData) {
  if (data.nodeType === 'prompt') return data.prompt?.trim() || '写一句你想要的画面'
  if (data.nodeType === 'project_asset') {
    if (data.asset_kind === 'video') return '本地视频'
    if (data.asset_kind === 'audio') return '本地音频'
    if (data.asset_kind === 'image' && !data.project_asset_id) return '本地图片'
    if (data.audio_url) return '项目素材 · 含配音'
    return data.asset_url ? '项目素材 · 已生成' : data.project_asset_id ? '待生成图片' : '选择项目素材'
  }
  if (data.nodeType === 'image_generation') {
    const params = data.params || {}
    if (data.execution_engine === 'comfyui') return 'ComfyUI 图片'
    return `${params.ratio || '9:16'} · ${params.size || '2K'}`
  }
  if (data.nodeType === 'video_generation') {
    const params = data.params || {}
    if (data.execution_engine === 'comfyui') return 'ComfyUI 视频'
    return `${params.duration || 5} 秒 · ${videoResolution(generationPickerValue(data), params)}`
  }
  if (data.nodeType === 'audio_generation') {
    const params = data.params || {}
    const duration = Number(data.mediaDuration || params.duration || 30)
    return `${duration} 秒 · ${params.instrumental ? '纯音乐' : '含人声'}`
  }
  if (data.nodeType === 'comfyui') return data.connection_pool ? `${data.connection_pool} 连接池` : '选择连接池'
  if (data.nodeType === 'output') return '自动沿用上游结果'
  return '整理画布结构'
}

function isAudioInput(item: ConnectedNode) {
  return item.type === 'audio_generation' || (item.type === 'project_asset' && item.assetKind === 'audio')
}

function videoAudioSource(data: FlowData, editor: CanvasEditorActions) {
  if (data.nodeType !== 'video_generation') return ''
  const audio = editor.upstream.filter(isAudioInput)
  const names = audio.map(item => item.voiceActor).filter(Boolean)
  if (names.length) return '角色音色 · ' + names.join('、')
  if (audio.length) return '已连接上游音频'
  if (data.execution_engine === 'comfyui' &&
    !editor.comfyWorkflows.find(item => item.id === data.workflow_id)?.field_map?.generate_audio) {
    return '声音由工作流控制'
  }
  return ''
}

function composerSettingsSummary(data: FlowData) {
  const params = data.params || {}
  if (data.nodeType === 'image_generation') {
    return `${String(params.ratio || '9:16')} · ${String(params.size || '2K')}`
  }
  if (data.nodeType === 'video_generation') {
    return `${String(params.ratio || '9:16')} · ${videoResolution(generationPickerValue(data), params)} · ${Number(params.duration || 5)}s`
  }
  if (data.nodeType === 'audio_generation') {
    return `${Number(params.duration || 30)}s · ${params.instrumental ? '纯音乐' : '含人声'}`
  }
  if (data.nodeType === 'comfyui') {
    const pool =
      data.connection_pool === 'lan'
        ? '局域网'
        : data.connection_pool === 'remote'
          ? '远程'
          : '本机'
    return `${pool}连接池`
  }
  return '生成参数'
}

function groupedRailNodes(nodes: FlowNode[], collapsed: Set<string>) {
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const groups = new Map<string, FlowNode[]>()
  const members = new Set<string>()
  /* 画布只支持单层分组。旧数据里重复归组的成员只在第一个有效组出现。 */
  for (const { id, data } of byId.values()) {
    if (data.nodeType !== 'group' || !Array.isArray(data.group_member_ids)) continue
    const children: FlowNode[] = []
    for (const memberId of data.group_member_ids) {
      const child = byId.get(memberId)
      if (!child || child.data.nodeType === 'group' || members.has(memberId)) continue
      children.push(child)
      members.add(memberId)
    }
    if (children.length) groups.set(id, children)
  }
  const rows: FlowNode[] = []
  for (const node of byId.values()) {
    if (members.has(node.id)) continue
    rows.push(node)
    const children = groups.get(node.id)
    if (children && !collapsed.has(node.id)) rows.push(...children)
  }
  return { rows, groups, members }
}

function readRailStars(key?: string) {
  try {
    const ids = key && JSON.parse(localStorage.getItem(key) || '[]')
    if (Array.isArray(ids)) return new Set(ids.filter((id): id is string => typeof id === 'string'))
  } catch { /* 无法读取本机偏好时仍可使用节点栏 */ }
  return new Set<string>()
}

export function CanvasNodeRail({
  nodes,
  starKey,
  connections,
  selectedNodeIds,
  query,
  filter,
  onQuery,
  onFilter,
  onSelect,
  onFrameRelated,
  framing,
  onCollapse,
  onSelectionChange,
}: {
  nodes: FlowNode[]
  starKey?: string
  connections?: Pick<CanvasEditorActions, 'upstream' | 'downstream'>
  selectedNodeIds: string[]
  query: string
  filter: CanvasRailFilter
  onQuery: (value: string) => void
  onFilter: (value: CanvasRailFilter) => void
  onSelect: (nodeId: string) => void
  onFrameRelated?: (ids: string[]) => void
  framing?: boolean
  onCollapse: () => void
  onSelectionChange?: (nodeIds: string[]) => void
}) {
  const searchRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const firstResultRef = useRef<HTMLButtonElement>(null)
  const [selecting, setSelecting] = useState(false)
  const [collapsed, setCollapsed] = useState(() => new Set<string>())
  const [stars, setStars] = useState(() => readRailStars(starKey))
  const [starFilter, setStarFilter] = useState(false)
  const [temporary, setTemporary] = useState(false)
  const starCount = stars.size ? nodes.filter(node => stars.has(node.id)).length : 0
  const onlyStars = starFilter && starCount > 0
  useEffect(() => {
    if (!starKey) return
    const refresh = (e: StorageEvent) => {
      if (e.key === starKey || e.key === null) setStars(readRailStars(starKey))
    }
    window.addEventListener('storage', refresh)
    return () => window.removeEventListener('storage', refresh)
  }, [starKey])

  function toggleStar(nodeId: string) {
    if (!starKey) return
    const next = new Set(stars)
    if (next.has(nodeId)) next.delete(nodeId)
    else next.add(nodeId)
    if (starCount <= 1 && stars.has(nodeId)) setStarFilter(false)
    setStars(next)
    try {
      if (next.size) localStorage.setItem(starKey, JSON.stringify([...next]))
      else localStorage.removeItem(starKey)
      setTemporary(false)
    } catch { setTemporary(true) }
  }
  const multiSelect = selecting && Boolean(onSelectionChange)
  const selectedIds = new Set(selectedNodeIds)
  const { active, failed } = useMemo(() => {
    const active: FlowNode[] = []
    const failed: FlowNode[] = []
    for (const node of nodes) {
      const raw = node.data.status || node.data.run_state?.status || ''
      const status = STATUS_ALIAS[raw] || raw
      if (RUN_ACTIVE.has(status)) active.push(node)
      if (status === 'failed') failed.push(node)
    }
    return { active, failed }
  }, [nodes])

  function statusButton(items: FlowNode[], label: '生成中' | '失败') {
    if (!items.length) return null
    const current = items.findIndex(item => selectedIds.has(item.id))
    const next = items[(current + 1) % items.length]
    return (
      <button type="button" className={`sf-rail-jump${label === '失败' ? ' is-failed' : ''}`}
        title={`定位${items.length > 1 ? '下一个' : ''}${label}的节点 · ${displayNodeLabel(next.data.label) || TYPE_LABEL[next.data.nodeType]}`}
        onClick={() => onSelect(next.id)}>
        {items.length} 项{label}<ArrowRight size={11} aria-hidden="true" />
      </button>
    )
  }

  function selectNode(nodeId: string) {
    if (multiSelect) {
      if (selectedIds.has(nodeId)) selectedIds.delete(nodeId)
      else selectedIds.add(nodeId)
      onSelectionChange?.([...selectedIds])
    } else {
      onSelect(nodeId)
    }
  }

  const searchTerms = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const isFiltered = searchTerms.length > 0 || filter !== 'all' || onlyStars
  const grouped = useMemo(() => isFiltered ? null : groupedRailNodes(nodes, collapsed), [nodes, collapsed, isFiltered])
  const currentId = selectedNodeIds.length === 1 ? selectedNodeIds[0] : ''
  const related = useMemo(() => {
    if (filter !== 'related') return null
    const byId = new Map(nodes.map(node => [node.id, node]))
    const labels = new Map<string, string>()
    const rows: FlowNode[] = []
    for (const [direction, items] of [['上游', connections?.upstream], ['下游', connections?.downstream]] as const) {
      for (const item of items || []) {
        const node = byId.get(item.id)
        if (!node || labels.has(item.id)) continue
        labels.set(item.id, `${direction} · ${railRoleLabels[item.role || ''] || TYPE_LABEL[item.type]}`)
        rows.push(node)
      }
    }
    return { rows, labels, current: byId.get(currentId) }
  }, [filter, nodes, connections, currentId])
  const visibleNodes = grouped?.rows ?? (related?.rows ?? nodes).filter((node) => {
    if (onlyStars && !stars.has(node.id)) return false
    if (!related && filter !== 'all' && canvasRailKind(node.data) !== filter) return false
    if (!searchTerms.length) return true
    const searchText = [
      node.data.label,
      displayNodeLabel(node.data.label),
      related?.labels.get(node.id),
      TYPE_LABEL[node.data.nodeType],
      node.data.prompt,
      node.data.mediaPrompt,
      statusText(node.data.status || node.data.run_state?.status),
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
    return searchTerms.every((term) => searchText.includes(term))
  })

  // 只跟随用户的定位操作，任务进度刷新时保留手动滚动位置。
  useLayoutEffect(() => {
    const list = listRef.current
    if (!list) return
    const active = list.querySelector<HTMLElement>('.sf-canvas-rail-item.on')
    if (active) active.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
    else if (filter === 'related' || query || onlyStars) list.scrollTop = 0
  }, [currentId, filter, query, onlyStars])

  return (
    <aside className="sf-canvas-rail" aria-label="画布节点导航">
      <div className="sf-canvas-rail-head">
        <span><IconCanvas size={14} /> 项目节点</span>
        {starCount > 0 && <button type="button" className="sf-rail-star-filter" data-ro-ok
          title={onlyStars ? '取消星标筛选' : '只看星标 · 保存在本机'}
          aria-label={'只看星标 ' + starCount} aria-pressed={onlyStars} onClick={() => setStarFilter(!onlyStars)}>
          <Star size={14} fill={onlyStars ? 'currentColor' : 'none'} />{starCount}
        </button>}
        {onSelectionChange ? (
          <button type="button" className="sf-canvas-rail-multi" onClick={multiSelect ? onCollapse : () => {
            if (filter === 'related') onFilter('all')
            setSelecting(true)
          }}>
            {multiSelect ? '完成' : '多选'}
          </button>
        ) : null}
        <button type="button" onClick={onCollapse} title="收起节点栏" aria-label="收起节点栏">
          <IconChevron size={14} />
        </button>
      </div>
      <div className="sf-canvas-rail-search">
        <Search size={15} />
        <input
          ref={searchRef}
          value={query}
          onChange={(event) => onQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return
            const first = visibleNodes[0]
            if (event.key === 'Enter' && first) {
              event.preventDefault()
              selectNode(first.id)
            } else if (event.key === 'ArrowDown' && first) {
              event.preventDefault()
              firstResultRef.current?.focus()
            } else if (event.key === 'Escape') {
              event.stopPropagation()
              if (query) onQuery('')
              else event.currentTarget.blur()
            }
          }}
          placeholder="搜索节点"
          aria-label="搜索画布节点"
          aria-keyshortcuts="/"
          autoComplete="off"
          spellCheck={false}
        />
        {!query && !onSelectionChange && <kbd>/</kbd>}
        {query ? (
          <button type="button" aria-label="清除节点搜索" title="清除搜索" onClick={() => {
            onQuery('')
            searchRef.current?.focus()
          }}>
            <IconClose size={12} />
          </button>
        ) : null}
      </div>
      {temporary && <small role="status">本机存储不可用，星标仅本次有效</small>}
      <div className="sf-canvas-rail-filters" role="tablist" aria-label="节点类型">
        {([
          ['all', '全部'],
          ['image', '画面'],
          ['video', '视频'],
          ['audio', '声音'],
          ['related', '关联'],
        ] as const).map(([value, label]) => (
          <button
            key={value}
            type="button"
            role="tab"
            disabled={value === 'related' && multiSelect}
            aria-selected={filter === value}
            className={filter === value ? 'on' : ''}
            onClick={() => onFilter(value)}
          >
            {label}
          </button>
        ))}
      </div>
      {related?.current && (
        <div className="sf-canvas-rail-context">
          <button type="button" className="sf-canvas-rail-origin" onClick={() => onSelect(currentId)}
            title="定位当前节点">
            <Waypoints size={14} aria-hidden="true" />
            <span>{displayNodeLabel(related.current.data.label) || TYPE_LABEL[related.current.data.nodeType]}</span>
          </button>
          {framing ? (
            <button type="button" aria-label="返回当前节点" title="返回当前节点" onClick={() => onSelect(currentId)}>
              <IconUndo size={13} />返回
            </button>
          ) : onFrameRelated && related.rows.length > 0 && (
            <button type="button" title="同屏查看当前节点及它的上下游"
              aria-label="同屏查看关联节点" onClick={() => onFrameRelated([currentId, ...related.labels.keys()])}>
              <IconExpand size={13} />同屏
            </button>
          )}
        </div>
      )}
      <div
        ref={listRef}
        className="sf-canvas-rail-list"
        onKeyDown={(event) => {
          /* 打磨17：结果列表里 ↑ ↓ 在节点之间移动（以前只能按 Tab），最上面一行再按 ↑ 回到搜索框 */
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
          const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('.sf-canvas-rail-item')]
          const index = items.findIndex((item) => item === document.activeElement)
          if (index < 0) return
          event.preventDefault()
          if (event.key === 'ArrowUp' && index === 0) searchRef.current?.focus()
          else items[Math.max(0, Math.min(items.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))]?.focus()
        }}
      >
        {visibleNodes.map((node, index) => {
          const data = node.data
          const kind = canvasRailKind(data)
          const status = data.status || data.run_state?.status || 'idle'
          const title = displayNodeLabel(data.label) || TYPE_LABEL[data.nodeType]
          const isSelected = selectedIds.has(node.id)
          const count = grouped?.groups.get(node.id)?.length
          const relation = related?.labels.get(node.id)
          const subtitle = relation
            ? relation + (status !== 'idle' && status !== 'succeeded' ? ` · ${statusText(status)}` : '')
            : data.nodeType === 'group' && grouped ? `${count ?? 0} 个节点` : railSubtitle(data, status, title)
          const item = (
            <button
              ref={index === 0 ? firstResultRef : undefined}
              key={node.id}
              type="button"
              className={`sf-canvas-rail-item${isSelected ? ' on' : ''}${grouped?.members.has(node.id) ? ' is-member' : ''}`}
              aria-pressed={multiSelect ? isSelected : undefined}
              onClick={() => selectNode(node.id)}
              title={`${title}\n${subtitle}`}
            >
              <span className={`sf-canvas-rail-thumb kind-${kind}`}>
                {data.nodeType === 'group' ? (
                  <IconFolder size={18} />
                ) : data.previewUrl ? (
                  <img src={thumbUrl(data.previewUrl, 120)} alt="" loading="lazy" />
                ) : data.outputUrl && kind === 'video' ? (
                  <video
                    src={videoUrl(data.outputUrl)}
                    poster={thumbUrl(data.outputUrl, 180)}
                    muted
                    preload="none"
                  />
                ) : (
                  nodeIcon(data.nodeType, 16)
                )}
              </span>
              <span className="sf-canvas-rail-copy">
                <b>{title}</b>
                <small className={`tone-${status}`}>{subtitle}</small>
              </span>
              {multiSelect ? (
                <span className="sf-canvas-rail-check" aria-hidden="true">{isSelected ? <IconCheck size={12} /> : null}</span>
              ) : isSelected ? <i aria-hidden="true" /> : null}
            </button>
          )
          const star = starKey && !multiSelect && (
            <button type="button" data-ro-ok className="sf-rail-star" aria-pressed={stars.has(node.id)}
              title={stars.has(node.id) ? '取消「' + title + '」的星标' : '给「' + title + '」添加星标'}
              aria-label={stars.has(node.id) ? '取消星标' : '添加星标'}
              onClick={() => toggleStar(node.id)}>
              <Star size={14} fill={stars.has(node.id) ? 'currentColor' : 'none'} />
            </button>
          )
          if (!count) return star ? <div className="sf-rail-row" key={node.id}>{item}{star}</div> : item
          const expanded = !collapsed.has(node.id)
          const action = `${expanded ? '收起' : '展开'}分组 ${title}`
          return (
            <div key={node.id} className="sf-canvas-rail-group sf-rail-row">
              <button type="button" className="sf-canvas-rail-toggle" aria-expanded={expanded}
                aria-label={action} title={action} onClick={() => setCollapsed((prev) => {
                  const next = new Set(prev)
                  if (next.has(node.id)) next.delete(node.id)
                  else next.add(node.id)
                  return next
                })}>
                <IconChevron size={14} />
              </button>
              {item}
              {star}
            </div>
          )
        })}
        {!visibleNodes.length ? (
          <div className="sf-canvas-rail-empty">{
            !nodes.length ? '画布还没有节点' : onlyStars ? '没有匹配的星标节点' : related && !related.current ? '请在画布上选中一个节点'
              : related && !related.rows.length ? '当前节点还没有连线' : '没有匹配的节点'
          }</div>
        ) : null}
      </div>
      <div className="sf-canvas-rail-foot">
        {multiSelect ? (
          <>
            <span role="status">已选择 {selectedNodeIds.length} 个节点</span>
            <button type="button" onClick={() => onSelectionChange?.([])} disabled={!selectedNodeIds.length}>清空选择</button>
          </>
        ) : (
          <>
            <span>{isFiltered ? `${visibleNodes.length} / ${nodes.length} 个节点` : `${nodes.length} 个节点`}</span>
            {statusButton(active, '生成中')}
            {statusButton(failed, '失败')}
            {!active.length && !failed.length ? <span>和工作台同步</span> : null}
          </>
        )}
      </div>
    </aside>
  )
}

/** 左栏节点副标题：有状态写状态；素材写类别（角色 / 场景 / 视频…）；标题就是类型名时写「未生成」，不再重复一遍 */
function railSubtitle(data: FlowData, status: string, title: string) {
  if (status !== 'idle' && status !== 'succeeded') return statusText(status)
  /* 剧本工坊卡片本身是文本节点，以前这里写「提示词」，新手看不懂 */
  if (data.workspace_script) {
    const episodeCount = Number(data.script_episode_count) || 0
    return episodeCount ? `剧本 · ${episodeCount} 集` : '剧本'
  }
  if (data.nodeType === 'project_asset') {
    const kind = String(data.asset_kind || '')
    const label = ({ character: '角色', scene: '场景', prop: '道具', video: '视频', audio: '音频', image: '图片' } as Record<string, string>)[kind]
    return label ? `${label}素材` : TYPE_LABEL[data.nodeType]
  }
  if (title === TYPE_LABEL[data.nodeType]) return data.outputUrl || data.previewUrl ? '已生成' : '未生成'
  return status === 'succeeded' ? `${TYPE_LABEL[data.nodeType]} · 已生成` : TYPE_LABEL[data.nodeType]
}

function isReferenceSheetNode(node: FlowNode) {
  if (node.data.nodeType === 'project_asset') return true
  if (node.data.nodeType !== 'image_generation') return false
  const prompt = String(node.data.prompt || node.data.source_prompt || '').toLowerCase()
  return [
    '三视图',
    '角色设定板',
    '角色参考图',
    '多视图',
    '正面、侧面与背面',
    '正面/侧面/背面',
    'character sheet',
  ].some((marker) => prompt.includes(marker))
}

function defaultEdgeRole(
  source: FlowNode | undefined,
  target: FlowNode | undefined,
  workflows: ComfyWorkflowOption[] = [],
) {
  if (!source || !target) return null
  if (nodeUsesV2VWorkflow(target.data, workflows)) {
    const sourceIsVideo =
      source.data.nodeType === 'video_generation' ||
      source.data.asset_kind === 'video' ||
      canvasNodeFallbackAsset(source)?.type === 'video'
    if (sourceIsVideo) return 'source_video'
    if (source.data.nodeType === 'audio_generation') return 'singing'
    if (
      source.data.nodeType === 'image_generation' ||
      source.data.nodeType === 'comfyui' ||
      source.data.nodeType === 'project_asset'
    ) {
      return 'reference'
    }
    return null
  }
  if (target.data.nodeType !== 'video_generation') return null
  if (source.data.nodeType === 'audio_generation') return 'singing'
  if (source.data.nodeType === 'video_generation') return 'tail_frame'
  if (isReferenceSheetNode(source)) return 'reference'
  if (
    source.data.nodeType === 'image_generation' ||
    source.data.nodeType === 'comfyui'
  ) {
    return 'first_frame'
  }
  return null
}

export function v2vSourceValidationError(
  nodes: FlowNode[],
  edges: Edge[],
  targetNodeId: string,
  workflows: ComfyWorkflowOption[],
  allNodes = false,
): string | null {
  const nodeById = new Map(nodes.map((node) => [node.id, node]))
  const selected = new Set<string>()
  if (allNodes) {
    nodes.forEach((node) => selected.add(node.id))
  } else {
    const pending = [targetNodeId]
    while (pending.length) {
      const current = pending.pop()
      if (!current || selected.has(current)) continue
      selected.add(current)
      edges
        .filter((edge) => edge.target === current)
        .forEach((edge) => pending.push(edge.source))
    }
  }
  for (const node of nodes) {
    if (!selected.has(node.id) || !nodeUsesV2VWorkflow(node.data, workflows)) {
      continue
    }
    const sourceEdges = edges.filter(
      (edge) =>
        edge.target === node.id && edge.data?.role === 'source_video',
    )
    const label = node.data.label || TYPE_LABEL[node.data.nodeType]
    if (!sourceEdges.length) {
      return `「${label}」请先连接一个源视频`
    }
    if (sourceEdges.length > 1) {
      return `「${label}」只能连接一个源视频，请移除多余的视频引用`
    }
    const sourceNode = nodeById.get(sourceEdges[0].source)
    if (
      !sourceNode ||
      (sourceNode.data.nodeType !== 'video_generation' &&
        sourceNode.data.asset_kind !== 'video' &&
        canvasNodeFallbackAsset(sourceNode)?.type !== 'video')
    ) {
      return `「${label}」的源视频引用无效，请重新选择视频`
    }
    const workflow = workflows.find((item) => item.id === node.data.workflow_id)
    if (workflow?.operation === 'character_swap') {
      const references = edges.filter((edge) => edge.target === node.id && edge.data?.role !== 'source_video')
      const reference = references.length === 1 ? nodeById.get(references[0].source) : undefined
      if (!reference || references[0].data?.role !== 'reference' ||
          !(['image_generation', 'comfyui'].includes(reference.data.nodeType) ||
            (reference.data.nodeType === 'project_asset' && reference.data.asset_kind !== 'video' && reference.data.asset_kind !== 'audio'))) {
        return `「${label}」需要恰好一张目标角色图，请移除其他参考输入`
      }
    }
  }
  return null
}

function nodeAspectRatio(data: FlowData) {
  const resolved = Number(data.aspect_ratio ?? data.aspectRatio)
  if (Number.isFinite(resolved) && resolved > 0.1) {
    return `${resolved} / 1`
  }
  const fallback =
    data.nodeType === 'image_generation' || data.nodeType === 'video_generation'
      ? '9:16'
      : '16:9'
  const raw = String(data.params?.ratio || fallback).trim()
  const match = raw.match(/^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/)
  return match ? `${match[1]} / ${match[2]}` : fallback.replace(':', ' / ')
}

function compactAssetLabel(value: string) {
  const firstLine = value.trim().split(/[\r\n，,。；;！？!?]/)[0].replace(/\s+/g, '')
  return Array.from(firstLine || '项目图片').slice(0, 6).join('')
}

function isClipVideo(data: CanvasGraphNodeData) {
  return Boolean(data.workspace_id || data.story_clip_id)
}

function clipMentionImages(projectAssets: ProjectAsset[], linked: Asset[]) {
  const images = new Map<string, string>()
  for (const asset of linked) {
    if (asset.type === 'image' && asset.title?.trim()) {
      images.set(asset.title.trim(), asset.url || asset.thumbnail_url || '')
    }
  }
  for (const [name, asset] of clipMentionNames(projectAssets)) {
    if (asset?.name.trim() !== name && images.has(name)) continue
    images.set(name, asset?.image_url || (asset && images.get(asset.name.trim())) || '')
  }
  return [...images].sort(([a], [b]) => b.length - a.length)
}

function compactAssetMentions(text: string, assets: Iterable<Asset>) {
  let next = text
  for (const asset of assets) {
    const name = String(asset.title || asset.source_prompt || '').trim()
    const label = compactAssetLabel(name)
    if (name && label !== name) next = next.split(`@${name}`).join(`@${label}`)
  }
  return next
}

function withoutAssetMention(text: string, title: string) {
  const cleanTitle = title.trim()
  if (!text || !cleanTitle) return text
  const escaped = cleanTitle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return text
    .replace(new RegExp(`@${escaped}(?=$|[\\s，。！？、；：,.!?;:)）])`, 'g'), '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+([，。！？、；：,.!?;:)）])/g, '$1')
    .trimStart()
}

type PromptTextareaHandle = {
  insertMention: () => void
  insertConnectedReference: (asset: Asset) => void
}

type PromptTextareaProps = {
  id: string
  data: FlowData
  editor: CanvasEditorActions
  ariaLabel: string
  placeholder: string
  onBlur?: () => void
  expanded?: boolean
  referenceTray?: boolean
  autoGrow?: boolean
  readOnly?: boolean
}

function referencePreviewUrl(asset?: Asset) {
  if (asset?.type === 'video') {
    return asset.thumbnail_url || (asset.url?.startsWith('/static/') ? asset.url : '')
  }
  return asset?.type === 'image' ? asset.url || asset.thumbnail_url : ''
}

function referencePreview(element: HTMLElement, url: string, title: string) {
  const rect = element.getBoundingClientRect()
  const inset = Math.min(140, window.innerWidth * 0.21) + 8
  const below = rect.top < 290 && window.innerHeight - rect.bottom > rect.top
  const available = below ? window.innerHeight - rect.bottom : rect.top
  return {
    src: thumbUrl(url, 640),
    title,
    style: {
      '--sf-ref-height': `${Math.max(40, Math.floor(available) - 54)}px`,
      left: Math.max(inset, Math.min(rect.left + rect.width / 2, window.innerWidth - inset)),
      top: below ? rect.bottom + 8 : rect.top - 8,
      transform: below ? 'translateX(-50%)' : undefined,
    },
  }
}

function ReferenceTray({
  assets,
  expanded = false,
  onOpen,
  onRemove,
  onMention,
}: {
  assets: Asset[]
  expanded?: boolean
  onOpen: (asset: Asset) => void
  /* 不传就是只读托盘（工作台投影的片段）：只能看、点开放大，不显示「断开素材连线」 */
  onRemove?: (asset: Asset) => void
  onMention?: (asset: Asset) => void
}) {
  const [hovered, setHovered] = useState<ReturnType<typeof referencePreview> | null>(null)
  // 参考图多时横向滚动：隐藏滚动条，用左右渐隐提示还有内容，滚轮上下滚动也能横向翻
  const trayRef = useRef<HTMLDivElement | null>(null)
  const [overflow, setOverflow] = useState({ start: false, end: false })
  const measureOverflow = useCallback(() => {
    const el = trayRef.current
    if (!el || expanded) return
    const start = el.scrollLeft > 1
    const end = el.scrollLeft + el.clientWidth < el.scrollWidth - 1
    setOverflow((prev) => (prev.start === start && prev.end === end ? prev : { start, end }))
  }, [expanded])
  useLayoutEffect(() => {
    measureOverflow()
    const el = trayRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measureOverflow)
    observer.observe(el)
    return () => observer.disconnect()
  }, [assets.length, measureOverflow])

  if (!assets.length) return null

  return (
    <>
      <div
        ref={trayRef}
        className={`sf-node-reference-tray${expanded ? ' is-expanded' : ''}${overflow.start ? ' is-overflow-start' : ''}${overflow.end ? ' is-overflow-end' : ''}`}
        aria-label="已连接参考素材"
        onScroll={measureOverflow}
        onWheel={(event) => {
          const el = event.currentTarget
          if (expanded || el.scrollWidth <= el.clientWidth) return
          if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) el.scrollLeft += event.deltaY
        }}
      >
        {assets.map((asset) => {
          const isVideo = asset.type === 'video'
          const isAudio = asset.type === 'audio'
          const referenceNumber =
            assets.findIndex((item) => item.id === asset.id) + 1
          const previewUrl = referencePreviewUrl(asset)
          const preview = (button: HTMLElement) => {
            if (previewUrl) setHovered(referencePreview(button, previewUrl, asset.title || (isVideo ? '参考视频' : '参考图')))
          }

          return (
            <div className="sf-node-reference-chip" key={asset.id}>
              <button
                type="button"
                data-ro-ok
                className={`sf-node-reference-chip-open${isAudio ? ' is-audio' : ''}`}
                aria-label={
                  isAudio
                    ? `音频参考素材 ${asset.title || ''}`.trim()
                    : `放大参考${isVideo ? '视频' : '图片'} ${asset.title || ''}`.trim()
                }
                title={asset.title || (isAudio ? '音频素材' : '参考素材')}
                onPointerDown={(event) => event.preventDefault()}
                onPointerEnter={(event) => preview(event.currentTarget)}
                onPointerLeave={() => setHovered(null)}
                onFocus={event => preview(event.currentTarget)}
                onBlur={() => setHovered(null)}
                onClick={() => { setHovered(null); onOpen(asset) }}
              >
                {isAudio ? (
                  <span className="sf-node-reference-audio">
                    <IconVolume size={17} />
                    <small>
                      {typeof asset.duration_sec === 'number'
                        ? `${asset.duration_sec.toFixed(1)}s`
                        : '音频'}
                    </small>
                  </span>
                ) : isVideo && !previewUrl ? (
                  <video
                    src={videoUrl(asset.url || '')}
                    muted
                    playsInline
                    preload="metadata"
                  />
                ) : (
                  <img src={thumbUrl(previewUrl, 96)} alt="" loading="lazy" decoding="async" />
                )}
                {isVideo ? (
                  <span className="sf-node-reference-video-mark" aria-hidden="true">
                    <IconPlay size={10} />
                  </span>
                ) : null}
                <span className="sf-node-reference-index" aria-hidden="true">
                  {referenceNumber}
                </span>
              </button>
              {onMention && (
                <button
                  type="button"
                  className="sf-node-reference-chip-mention"
                  aria-label={`引用素材 ${asset.title || referenceNumber} 到提示词`}
                  title="一键 @ 到提示词"
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={() => onMention(asset)}
                >
                  @
                </button>
              )}
              {onRemove ? (
                <button
                  type="button"
                  className="sf-node-reference-chip-remove"
                  aria-label={`移除引用素材 ${asset.title || ''}`.trim()}
                  title="断开素材连线"
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={() => onRemove?.(asset)}
                >
                  <IconClose size={8} />
                </button>
              ) : null}
            </div>
          )
        })}
      </div>
      {hovered
        ? createPortal(
            <div
              className="sf-node-ref-hover-preview"
              style={hovered.style}
              role="img"
              aria-label={`预览 ${hovered.title}`}
            >
              <img src={hovered.src} alt="" />
              <span>{hovered.title}</span>
            </div>,
            document.body,
          )
        : null}
    </>
  )
}

function SourceVideoSlot({
  targetId,
  asset,
  edgeId,
  editor,
  uploading,
  onUpload,
}: {
  targetId: string
  asset?: Asset
  edgeId?: string
  editor: CanvasEditorActions
  uploading: boolean
  onUpload: (file: File) => Promise<void>
}) {
  const [open, setOpen] = useState(false)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const videoAssets = editor.assets.filter((item) => item.type === 'video')

  useEffect(() => {
    if (!open) return
    function closeOnOutside(event: PointerEvent) {
      if (
        event.target instanceof Node &&
        rootRef.current?.contains(event.target)
      ) {
        return
      }
      setOpen(false)
    }
    document.addEventListener('pointerdown', closeOnOutside, true)
    return () => document.removeEventListener('pointerdown', closeOnOutside, true)
  }, [open])

  return (
    <div
      ref={rootRef}
      className={`sf-node-source-video${asset ? ' has-source' : ''}`}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <div className="sf-node-source-video-slot">
        <button
          type="button"
          className="sf-node-source-video-open"
          onClick={() => setOpen((value) => !value)}
          aria-label={asset ? '替换源视频' : '选择源视频'}
          title={asset ? '点击替换源视频' : '选择源视频'}
        >
          {asset ? (
            asset.thumbnail_url ? (
              <img src={thumbUrl(asset.thumbnail_url, 160)} alt="" loading="lazy" decoding="async" />
            ) : (
              <video
                src={videoUrl(asset.url || '')}
                muted
                playsInline
                preload="metadata"
              />
            )
          ) : (
            <IconVideo size={16} />
          )}
          <span>
            <b>源视频</b>
            <small>{asset?.title || (uploading ? '上传中' : '选择视频')}</small>
          </span>
        </button>
        {asset && edgeId ? (
          <button
            type="button"
            className="sf-node-source-video-remove"
            aria-label="移除源视频"
            title="移除源视频"
            onClick={() => editor.removeReference(edgeId)}
          >
            <IconClose size={8} />
          </button>
        ) : null}
      </div>
      {open ? (
        <div className="sf-node-source-video-picker" role="dialog">
          <div className="sf-node-source-video-picker-head">
            <span>源视频</span>
            <small>24fps · 最长 5 秒 · 保留原声</small>
          </div>
          <button
            type="button"
            className="sf-node-source-video-upload"
            onClick={() => inputRef.current?.click()}
            disabled={uploading}
          >
            {uploading ? <span className="sf-spin" /> : <IconUpload size={13} />}
            上传本地视频
          </button>
          <div className="sf-node-source-video-list">
            {videoAssets.length ? (
              videoAssets.map((item) => (
                <button
                  type="button"
                  key={item.id}
                  className={item.id === asset?.id ? 'is-current' : ''}
                  onClick={() => {
                    editor.connectAsset(item.id, targetId)
                    setOpen(false)
                  }}
                >
                  {item.thumbnail_url ? (
                    <img src={thumbUrl(item.thumbnail_url, 80)} alt="" loading="lazy" decoding="async" />
                  ) : (
                    <IconVideo size={14} />
                  )}
                  <span>{item.title || '未命名视频'}</span>
                  {item.id === asset?.id ? <IconCheck size={12} /> : null}
                </button>
              ))
            ) : (
              <span className="sf-node-source-video-empty">项目里还没有视频素材</span>
            )}
          </div>
        </div>
      ) : null}
      <input
        ref={inputRef}
        type="file"
        accept="video/*"
        hidden
        onChange={(event) => {
          const file = event.currentTarget.files?.[0]
          event.currentTarget.value = ''
          if (!file) return
          setOpen(false)
          void onUpload(file)
        }}
      />
    </div>
  )
}

function PromptSuggestion({ candidate, data, editor, expanded }: {
  candidate: PromptCandidate; data: FlowData; editor: CanvasEditorActions; expanded?: boolean
}) {
  const toast = useToast()
  const changed = candidate.source !== String(data.prompt || '').trim()
  return (
    <div className={expanded ? 'sf-node-expand-optimizer' : 'sf-node-composer-optimizer'} aria-label="提示词优化结果">
      <div className="sf-node-optimizer-head">
        <span>{changed ? '原文已修改' : '优化结果'}</span>
        <span>{candidate.mock ? '本地规则' : 'AI'}</span>
      </div>
      <textarea
        aria-label="优化后的提示词"
        className={expanded ? undefined : 'sf-node-prompt-input nodrag nowheel'}
        value={candidate.prompt}
        onChange={(event) => editor.updateCandidate(event.target.value)}
        onPointerDown={(event) => event.stopPropagation()}
      />
      <div className="sf-node-editor-actions">
        <button type="button" onClick={editor.discardCandidate}>取消</button>
        <button type="button" className="primary" disabled={!candidate.prompt.trim()}
          title={changed ? '保留当前原文，复制这份优化结果' : '将原文替换为优化结果'}
          onClick={() => {
            if (!changed) return editor.adoptCandidate(candidate.nodeId)
            void copyTextSafe(candidate.prompt).then(ok => ok ? toast.ok('已复制结果') : toast.err('请选中优化结果手动复制'))
          }}>
          {changed ? '复制结果' : '采用'}
        </button>
      </div>
    </div>
  )
}

function VideoShotSummary({ id, data, editor }: { id: string; data: FlowData; editor: CanvasEditorActions }) {
  const params = data.params || {}
  const place = [params.scene_name || params.scene || params.scene_key, params.scene_time].filter(Boolean).join(' · ').trim()
  const cast = Array.isArray(params.characters) ? params.characters.filter(Boolean).join('、') : ''
  const speaker = String(params.speaker || '').trim()
  const mode = params.audio_mode
  const cut = editor.upstream.find(item => item.role === 'scene_change' || item.role === 'cast_change')
  const previous = !cut && editor.upstream.find(item => item.fromPrevious)
  const manual = editor.upstream.some(item => item.role === 'first_frame')
  const silent = mode === 'silent' || (!params.generate_audio && !videoAudioSource(data, editor))
  const voice = !mode && !speaker && !params.dialogue ? ''
    : silent ? '无人声' : mode === 'singing' ? '演唱'
    : mode === 'voiceover' || voiceOutsideShot(speaker, params.characters) ? '画外音' : '对白'
  const voiceLabel = voice && speaker && !silent ? `${voice} · ${speaker}` : voice
  if (!place && !cast && !voice && !cut && !previous) return null
  const reason = cut?.role === 'cast_change' ? '换人' : '换场'
  const voiceHint = voice === '画外音' ? '画外发声，画中人闭口，不出字幕'
    : voice === '对白' ? '只让当前说话人开口，其他人闭口倾听' : ''
  return (
    <div className="sf-shot-summary" role="group" aria-label="本镜连戏">
      {place && <span title={`场景 · ${place}`}><LcMountain size={13} /><span>{place}</span></span>}
      {cast && <span title={`出镜 · ${cast}`}><LcUserRound size={13} /><span>{cast}</span></span>}
      {voice && <span className="sf-shot-voice" title={`${voiceLabel}　${voiceHint}`}>
        {silent ? <VolumeX size={13} /> : <AudioLines size={13} />}<span>{voiceLabel}</span>
      </span>}
      {previous && (
        <select className="sf-shot-link-mode" aria-label="接戏方式"
          title={'上一镜「' + previous.label + '」' + (params.continuity_reference ? '只参考人物位置、服装和道具，可换机位' :
            manual ? '使用指定首帧，不接上一镜画面' : '用上镜尾帧接本镜开头，适合连续动作')}
          value={params.continuity_reference ? 'reference' : 'first'}
          onChange={event => {
            const next = { ...params }
            if (event.target.value === 'reference') next.continuity_reference = true
            else delete next.continuity_reference
            editor.updateNode(id, { params: next })
          }}>
          <option value="first">{manual ? '指定首帧' : '尾帧接开头'}</option>
          <option value="reference">只参考上镜</option>
        </select>
      )}
      {cut && <button type="button" data-ro-ok onClick={() => editor.focusNode(cut.id)}
        aria-label={`${reason}，不接尾帧，定位上镜「${cut.label}」`}
        title={`${reason === '换场' ? '地点或时间改变' : '出镜角色不同'}，不沿用上镜尾帧和声音。点击查看「${cut.label}」`}>
        <Waypoints size={12} />{reason} · 不接尾帧
      </button>}
    </div>
  )
}

function videoInputs(id: string, data: FlowData, editor: CanvasEditorActions, assets: Asset[]) {
  if (data.nodeType !== 'video_generation' || data.workspace_id || id !== editor.selectedNodeId ||
      editor.comfyWorkflows.find(item => item.id === data.workflow_id)?.operation === 'character_swap') {
    return { frameSlots: [], references: assets }
  }
  const t8 = isChenyuT8(generationPickerValue(data))
  const frameSlots = (['first_frame', 'tail_frame'] as const).map(role => {
    const source = editor.upstream.find(item => item.role === role) ||
      (role === 'first_frame' ? editor.upstream.find(item => item.role === 'continuity') : undefined)
    const assetId = source && editor.referenceNodeAssetIdsByNode.get(id)?.get(source.id)
    return { role, source, asset: assets.find(item => item.id === assetId) }
  }).filter(slot => !t8 || slot.role !== 'tail_frame' || slot.source)
  return { frameSlots, references: assets.filter(asset => !frameSlots.some(slot => slot.asset === asset)) }
}

export const PromptTextarea = forwardRef<PromptTextareaHandle, PromptTextareaProps>(
  function PromptTextarea(
    {
      id,
      data,
      editor,
      ariaLabel,
      placeholder,
      onBlur,
      expanded = false,
      referenceTray = true,
      autoGrow = false,
      readOnly = false,
    },
    ref,
  ) {
  const inputRef = useRef<HTMLTextAreaElement | null>(null)
  const richRef = useRef<HTMLDivElement | null>(null)
  const promptWrapRef = useRef<HTMLDivElement | null>(null)
  const referencePickerRef = useRef<HTMLDivElement | null>(null)
  const externalValue = String(data.prompt || '')
  const [draft, setDraft] = useState(externalValue)
  const [mention, setMention] = useState<{ start: number; query: string } | null>(null)
  const mentionListId = useId()
  const mentionList = useRef<HTMLDivElement>(null)
  const [mentionIndex, setMentionIndex] = useState(0)
  const [mentionMenuPosition, setMentionMenuPosition] =
    useState<MentionMenuPosition | null>(null)
  const [referencePicker, setReferencePicker] = useState<{
    placementIndex: number
    assetId: string
    hoverAssetId: string
    trigger: HTMLElement
    query: string
  } | null>(null)
  const [inlineReferencePreview, setInlineReferencePreview] = useState<ReturnType<typeof referencePreview> | null>(null)
  const [referenceLayout, setReferenceLayout] = useState<PromptReferencePlacement[]>(
    readPromptReferenceLayout(data),
  )
  const draftRef = useRef(externalValue)
  const pendingCaret = useRef<PendingPromptCaret | null>(null)
  const renderedDraft = useRef('')
  const renderedSignature = useRef('')
  const renderedLayout = useRef(JSON.stringify(readPromptReferenceLayout(data)))
  const skipRichRender = useRef(false)
  const forceRichRender = useRef(false)
  const externalRevisionRef = useRef(editor.promptRevision)
  const commitTimer = useRef<{ timer: number; flush: () => void } | null>(null)
  const referenceClickTimer = useRef<number | null>(null)
  const pendingReferenceClick = useRef<{
    assetId: string
    placementIndex: number
    trigger: HTMLElement
    startedAt: number
  } | null>(null)
  const focusedRef = useRef(false)
  const composingRef = useRef(false)
  const compositionDirtyRef = useRef(false)
  const lastRichCaretRef = useRef<number | null>(null)
  const latestRef = useRef({ data, editor })
  latestRef.current = { data, editor }
  const referenceAssets = editor.referenceAssetsByNode.get(id) || EMPTY_ASSETS
  const clipVideo = data.nodeType === 'video_generation' && isClipVideo(data)
  const mentionImages = useMemo(() => clipVideo
    ? clipMentionImages(
        data.story_project_id && data.story_project_id !== editor.projectId ? [] : editor.projectAssets,
        referenceAssets,
      )
    : [], [clipVideo, data.story_project_id, editor.projectId, editor.projectAssets, referenceAssets])
  const referenceNodeAssetIds =
    editor.referenceNodeAssetIdsByNode.get(id) || new Map<string, string>()
  const referenceNodeAssetIdsSignature = [...referenceNodeAssetIds.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([nodeId, assetId]) => `${nodeId}:${assetId}`)
    .join('|')
  // 参考图先编号，独立首尾帧排在其后。保留原始资产顺序用于读取旧稿里的位置引用。
  const { frameSlots, references } = videoInputs(id, data, editor, referenceAssets)
  const referenceTrayAssets = frameSlots.length
    ? [...references, ...frameSlots.flatMap(slot => slot.asset ? [slot.asset] : [])]
    : referenceAssets
  const pickerSource = referencePicker && referenceTrayAssets.find(asset => asset.id === referencePicker.assetId)
  const pickerLabels = referencePicker && new Map(references.map((asset, index) => [asset.id, '参考 ' + (index + 1)]))
  if (pickerLabels) {
    for (const slot of frameSlots) {
      if (slot.asset) pickerLabels.set(slot.asset.id, railRoleLabels[slot.role])
    }
  }
  const referenceSignature = useMemo(() => referenceTrayAssets
    .map((asset) => `${asset.id}:${asset.url || asset.thumbnail_url || ''}`)
    .join('|') + (mentionImages.length ? JSON.stringify(mentionImages) : ''), [referenceTrayAssets, mentionImages])
  const referenceLayoutSignature = JSON.stringify(referenceLayout)
  const referenceLayoutRefState = useRef(referenceLayout)
  const pendingStoredLayoutRef = useRef('')
  referenceLayoutRefState.current = referenceLayout
  const storedReferenceLayout = JSON.stringify(readPromptReferenceLayout(data))
  const mentionOpen = Boolean(mention)
  const imageAssets = useMemo(() => {
    if (!mentionOpen) return EMPTY_ASSETS
    const projectImageAssets = editor.projectAssets
      .map((asset) =>
        projectAssetMentionAsset(
          asset,
          editor.projectAssetNodeIds.get(asset.id) || `asset:${asset.id}`,
        ),
      )
      .filter((asset): asset is Asset => Boolean(asset))
    const projectImageUrls = new Set(
      projectImageAssets.map((asset) => mediaUrlKey(asset.url)),
    )
    return [
      ...projectImageAssets,
      ...editor.assets.filter(
        (asset) =>
          asset.type === 'image' &&
          asset.url &&
          !projectImageUrls.has(mediaUrlKey(asset.url)),
      ),
    ].sort((left, right) => {
      const leftTime = Date.parse(left.created_at || '') || 0
      const rightTime = Date.parse(right.created_at || '') || 0
      return rightTime - leftTime
    })
  }, [mentionOpen, editor.assets, editor.projectAssets, editor.projectAssetNodeIds])
  const switchableAssets = referencePicker
    ? editor.assets.filter(
        (asset) =>
          ['image', 'video', 'audio'].includes(asset.type) &&
          (asset.url || asset.thumbnail_url),
      )
    : EMPTY_ASSETS
  const pickerAssets = referencePicker
    ? switchableAssets.filter((asset) =>
        `${asset.title || ''} ${asset.source_prompt || ''}`
          .toLowerCase()
          .includes(referencePicker.query.trim().toLowerCase()),
      )
    : []

  useLayoutEffect(() => {
    const input = inputRef.current
    if (!autoGrow || !input) return
    input.style.height = 'auto'
    input.style.height = `${input.scrollHeight}px`
  }, [autoGrow, draft])

  useEffect(() => {
    if (!autoGrow) return
    function resizeInput() {
      const input = inputRef.current
      if (!input) return
      input.style.height = 'auto'
      input.style.height = `${input.scrollHeight}px`
    }
    window.addEventListener('resize', resizeInput)
    return () => window.removeEventListener('resize', resizeInput)
  }, [autoGrow])
  const matches = useMemo(() => matchMentionImages(imageAssets, mention?.query || ''), [imageAssets, mention?.query])

  useEffect(() => {
    setMentionIndex(0)
  }, [mention?.query, mention?.start])

  useEffect(() => {
    if (!matches.length) {
      setMentionIndex(0)
      return
    }
    setMentionIndex((index) => Math.min(index, matches.length - 1))
  }, [matches.length])

  const mentionAria = mentionOpen ? {
    'aria-autocomplete': 'list' as const,
    'aria-controls': mentionListId,
    'aria-activedescendant': matches[mentionIndex] ? `${mentionListId}-${mentionIndex}` : undefined,
  } : {}
  useLayoutEffect(() => {
    mentionList.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' })
  }, [mentionIndex, mention?.query, matches.length, mentionMenuPosition?.maxHeight])

  useLayoutEffect(() => {
    const anchor = richRef.current ?? inputRef.current
    if (!mentionOpen || !anchor) return
    const canvas = anchor.closest('.beef-canvas')
    let frame = 0
    const reposition = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        const caret = anchor instanceof HTMLTextAreaElement ? anchor.selectionStart : 0
        setMentionMenuPosition(measureMentionPosition(anchor, caret))
      })
    }
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(reposition)
    observer?.observe(anchor)
    canvas?.addEventListener('sf-canvas-viewport-change', reposition)
    window.addEventListener('resize', reposition)
    window.visualViewport?.addEventListener('resize', reposition)
    window.visualViewport?.addEventListener('scroll', reposition)
    anchor.addEventListener('scroll', reposition)
    return () => {
      observer?.disconnect()
      canvas?.removeEventListener('sf-canvas-viewport-change', reposition)
      window.removeEventListener('resize', reposition)
      window.visualViewport?.removeEventListener('resize', reposition)
      window.visualViewport?.removeEventListener('scroll', reposition)
      anchor.removeEventListener('scroll', reposition)
      cancelAnimationFrame(frame)
    }
  }, [mentionOpen])

  const pickerTrigger = referencePicker?.trigger
  useLayoutEffect(() => {
    const panel = referencePickerRef.current
    const field = richRef.current
    if (!pickerTrigger || !panel || !field) return
    const canvas = field.closest('.beef-canvas')
    const viewport = window.visualViewport
    // 焦点进入搜索框时软键盘会改变可见区域，重新摆位时保留查询和列表滚动。
    const position = () => {
      const anchor = (pickerTrigger.isConnected ? pickerTrigger : field).getBoundingClientRect()
      const x = (viewport?.offsetLeft ?? 0) + 10
      const y = (viewport?.offsetTop ?? 0) + 10
      const width = Math.max(1, (viewport?.width ?? window.innerWidth) - 20)
      const height = Math.max(1, (viewport?.height ?? window.innerHeight) - 20)
      const panelWidth = Math.min(336, width)
      const above = anchor.top - y - 8
      const below = y + height - anchor.bottom - 8
      const room = Math.max(above, below)
      const beside = room < 220 && anchor.left - x >= panelWidth + 8
      const left = beside ? anchor.left - panelWidth - 8 : anchor.left
      panel.style.width = panelWidth + 'px'
      panel.style.maxHeight = Math.min(340, height, beside ? height : Math.max(196, room)) + 'px'
      const actualHeight = panel.offsetHeight
      const top = beside ? anchor.top - actualHeight / 2 : above > below ? anchor.top - 8 - actualHeight : anchor.bottom + 8
      panel.style.left = Math.max(x, Math.min(left, x + width - panelWidth)) + 'px'
      panel.style.top = Math.max(y, Math.min(top, y + height - actualHeight)) + 'px'
      panel.querySelector<HTMLElement>('.sf-node-ref-picker-list button:focus')?.scrollIntoView({ block: 'nearest' })
    }
    position()
    const observer = new ResizeObserver(position)
    observer.observe(panel)
    observer.observe(field)
    if (canvas) observer.observe(canvas)
    canvas?.addEventListener('sf-canvas-viewport-change', position)
    window.addEventListener('resize', position)
    viewport?.addEventListener('resize', position)
    viewport?.addEventListener('scroll', position)
    return () => {
      observer.disconnect()
      canvas?.removeEventListener('sf-canvas-viewport-change', position)
      window.removeEventListener('resize', position)
      viewport?.removeEventListener('resize', position)
      viewport?.removeEventListener('scroll', position)
    }
  }, [pickerTrigger])

  useEffect(() => {
    if (!pickerTrigger) return
    function closePicker(event: PointerEvent) {
      const target = event.target
      if (!(target instanceof Node)) return
      if (referencePickerRef.current?.contains(target)) return
      if (target instanceof Element && target.closest('.sf-node-inline-reference')) return
      setReferencePicker(null)
    }
    function closePickerOnEscape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.isComposing) return
      event.preventDefault()
      event.stopPropagation()
      setReferencePicker(null)
      richRef.current?.focus({ preventScroll: true })
    }
    document.addEventListener('pointerdown', closePicker)
    document.addEventListener('keydown', closePickerOnEscape)
    return () => {
      document.removeEventListener('pointerdown', closePicker)
      document.removeEventListener('keydown', closePickerOnEscape)
    }
  }, [pickerTrigger])

  useEffect(() => {
    setReferencePicker(null)
    setInlineReferencePreview(null)
    if (referenceClickTimer.current !== null) {
      window.clearTimeout(referenceClickTimer.current)
      referenceClickTimer.current = null
    }
    pendingReferenceClick.current = null
    return () => {
      if (referenceClickTimer.current !== null) {
        window.clearTimeout(referenceClickTimer.current)
        referenceClickTimer.current = null
      }
      pendingReferenceClick.current = null
    }
  }, [id])

  // 全屏编辑返回时，先同步正文再恢复卡内选区，避免 textarea 更新后把光标推回文末。
  useLayoutEffect(() => {
    if (focusedRef.current || externalValue === draftRef.current) return
    draftRef.current = externalValue
    setDraft(externalValue)
  }, [externalValue])

  useEffect(() => {
    const next = readPromptReferenceLayout(data)
    const nextSignature = JSON.stringify(next)
    if (pendingStoredLayoutRef.current) {
      if (nextSignature === pendingStoredLayoutRef.current) {
        pendingStoredLayoutRef.current = ''
      }
      return
    }
    if (nextSignature === referenceLayoutSignature) return
    referenceLayoutRefState.current = next
    setReferenceLayout(next)
    forceRichRender.current = true
  }, [id, referenceLayoutSignature, storedReferenceLayout])

  useEffect(() => {
    const normalized = normalizeLegacyPromptReferences(
      data,
      referenceAssets,
      referenceNodeAssetIds,
      editor.assets,
      editor.projectAssets,
    )
    if (!normalized) return
    const source = latestRef.current.data
    const sourcePrompt =
      !source.source_prompt || source.source_prompt === source.prompt
        ? normalized.prompt
        : String(source.source_prompt)
    draftRef.current = normalized.prompt
    setDraft(normalized.prompt)
    referenceLayoutRefState.current = normalized.layout
    setReferenceLayout(normalized.layout)
    forceRichRender.current = true
    latestRef.current.editor.updateNode(id, {
      prompt: normalized.prompt,
      source_prompt: sourcePrompt,
      optimization_status:
        normalized.prompt === sourcePrompt ? 'original' : 'edited',
      prompt_reference_layout_version: PROMPT_REFERENCE_LAYOUT_VERSION,
      prompt_reference_layout: normalized.layout,
    })
  }, [
    data,
    id,
    referenceAssets,
    referenceNodeAssetIds,
    referenceNodeAssetIdsSignature,
    referenceSignature,
    editor.assets,
    editor.projectAssets,
  ])

  useEffect(() => {
    // 撤销或重做会同时切换连线和正文。等本地排版追上存档，避免拿上一版过滤后写回。
    if (!referenceAssets.length || storedReferenceLayout !== referenceLayoutSignature) return
    const linkedIds = new Set(referenceAssets.map((asset) => asset.id))
    const next = referenceLayout.filter((item) => linkedIds.has(item.assetId))
    if (next.length === referenceLayout.length) return
    updateReferenceLayout(next)
  }, [referenceLayout, referenceSignature, storedReferenceLayout, referenceLayoutSignature])

  useEffect(() => {
    if (externalRevisionRef.current === editor.promptRevision) return
    externalRevisionRef.current = editor.promptRevision
    draftRef.current = externalValue
    setDraft(externalValue)
  }, [editor.promptRevision, externalValue])

  function clearCommitTimer() {
    const pending = commitTimer.current
    if (!pending) return
    window.clearTimeout(pending.timer)
    editor.pendingPrompts.delete(pending.flush)
    commitTimer.current = null
  }

  function deferCommit(commit: () => void) {
    clearCommitTimer()
    const flush = () => {
      clearCommitTimer()
      commit()
    }
    editor.pendingPrompts.add(flush)
    commitTimer.current = { timer: window.setTimeout(flush, 240), flush }
  }

  useEffect(() => () => {
    if (commitTimer.current) commitPrompt(draftRef.current)
  }, [])

  function commitPrompt(value: string) {
    clearCommitTimer()
    const current = latestRef.current
    if (value === String(current.data.prompt || '')) return
    const source =
      !current.data.source_prompt || current.data.source_prompt === current.data.prompt
        ? value
        : String(current.data.source_prompt)
    current.editor.updateNode(id, {
      prompt: value,
      source_prompt: source,
      optimization_status: value === source ? 'original' : 'edited',
    })
    if (current.data.nodeType === 'project_asset') {
      current.editor.saveProjectAsset(id, { prompt: value })
    }
  }

  function updateDraft(value: string, immediate = false) {
    draftRef.current = value
    setDraft(value)
    if (composingRef.current) return
    if (immediate) {
      commitPrompt(value)
      return
    }
    deferCommit(() => commitPrompt(draftRef.current))
  }

  function commitRichInput() {
    const value = draftRef.current
    const nextLayout = referenceLayoutRefState.current
    const nextLayoutSignature = JSON.stringify(nextLayout)
    if (value === draft && nextLayoutSignature === renderedLayout.current) return
    skipRichRender.current = true
    setDraft(value)
    if (nextLayoutSignature !== renderedLayout.current) {
      referenceLayoutRefState.current = nextLayout
      setReferenceLayout(nextLayout)
      editor.updateNode(id, {
        prompt_reference_layout_version: PROMPT_REFERENCE_LAYOUT_VERSION,
        prompt_reference_layout: nextLayout,
      })
    }
    commitPrompt(value)
  }

  function measureMentionPosition(
    anchorElement: HTMLTextAreaElement | HTMLDivElement,
    caret: number,
  ): MentionMenuPosition | null {
    const anchorRect = anchorElement.getBoundingClientRect()
    let caretRect: Pick<DOMRect, 'left' | 'top' | 'bottom'> | null = null
    const characterRect = (
      node: Node | null,
      side: 'start' | 'end',
    ): Pick<DOMRect, 'left' | 'top' | 'bottom'> | null => {
      if (!(node instanceof Text) || !node.length) return null
      const range = document.createRange()
      if (side === 'start') {
        range.setStart(node, 0)
        range.setEnd(node, Math.min(1, node.length))
      } else {
        range.setStart(node, Math.max(0, node.length - 1))
        range.setEnd(node, node.length)
      }
      const rect = range.getBoundingClientRect()
      if (rect.height <= 0) return null
      return {
        left: side === 'start' ? rect.left : rect.right,
        top: rect.top,
        bottom: rect.bottom,
      }
    }
    const boundaryRect = (range: Range) => {
      const container = range.startContainer
      if (container.nodeType === Node.TEXT_NODE) {
        const node = container as Text
        const nextRect = characterRect(node, 'start')
        const previousRect = characterRect(node, 'end')
        return range.startOffset < node.length
          ? nextRect || previousRect
          : previousRect || nextRect
      }
      if (!(container instanceof HTMLElement)) return null
      const children = Array.from(container.childNodes)
      for (let index = range.startOffset; index < children.length; index += 1) {
        const child = children[index]
        const rect = characterRect(child, 'start')
        if (rect) return rect
        if (child instanceof HTMLElement) {
          const elementRect = child.getBoundingClientRect()
          if (elementRect.height > 0) {
            return {
              left: elementRect.left,
              top: elementRect.top,
              bottom: elementRect.bottom,
            }
          }
        }
      }
      for (let index = range.startOffset - 1; index >= 0; index -= 1) {
        const rect = characterRect(children[index], 'end')
        if (rect) return rect
      }
      return null
    }

    if (anchorElement instanceof HTMLDivElement) {
      const selection = window.getSelection()
      if (selection?.rangeCount) {
        const range = selection.getRangeAt(0).cloneRange()
        if (anchorElement.contains(range.startContainer)) {
          range.collapse(true)
          const rangeRect =
            range.getClientRects()[0] || range.getBoundingClientRect()
          if (
            rangeRect.width > 0 ||
            rangeRect.height > 0 ||
            rangeRect.top > 0 ||
            rangeRect.left > 0
          ) {
            caretRect = rangeRect
          }
        }
        if (!caretRect && anchorElement.contains(range.startContainer)) {
          caretRect = boundaryRect(range)
        }
      }
    } else {
      const style = window.getComputedStyle(anchorElement)
      const mirror = document.createElement('div')
      mirror.style.cssText = [
        'position:fixed',
        'visibility:hidden',
        'pointer-events:none',
        'box-sizing:border-box',
        'overflow:hidden',
        'white-space:pre-wrap',
        'overflow-wrap:break-word',
        `left:${anchorRect.left}px`,
        `top:${anchorRect.top}px`,
        `width:${anchorElement.clientWidth}px`,
        `font:${style.font}`,
        `letter-spacing:${style.letterSpacing}`,
        `line-height:${style.lineHeight}`,
        `padding:${style.padding}`,
        `border:${style.border}`,
      ].join(';')
      mirror.textContent = anchorElement.value.slice(0, caret)
      const marker = document.createElement('span')
      marker.textContent = '\u200b'
      mirror.appendChild(marker)
      document.body.appendChild(mirror)
      mirror.scrollTop = anchorElement.scrollTop
      const markerRect = marker.getBoundingClientRect()
      mirror.remove()
      caretRect = markerRect
    }

    const caretAnchor = caretRect || anchorRect
    const viewport = window.visualViewport
    const edge = 8
    const gap = 6
    const x = (viewport?.offsetLeft ?? 0) + edge
    const y = (viewport?.offsetTop ?? 0) + edge
    const right = x + (viewport?.width ?? window.innerWidth) - edge * 2
    const lower = y + (viewport?.height ?? window.innerHeight) - edge * 2
    const width = Math.min(320, right - x, Math.max(180, anchorRect.width - 18))
    const left = Math.max(x, Math.min(caretAnchor.left, right - width))
    // 优先避开整个输入框。软键盘或大编辑器挤满屏幕时才贴着光标行放。
    const avoid = Math.max(anchorRect.top - y, lower - anchorRect.bottom) >= 100 ? anchorRect : caretAnchor
    const above = Math.min(lower, avoid.top - gap)
    const below = Math.max(y, avoid.bottom + gap)
    const opensUp = above - y > lower - below
    return {
      left, width,
      maxHeight: Math.min(226, Math.max(above - y, lower - below)),
      ...(opensUp ? { bottom: window.innerHeight - above } : { top: below }),
    }
  }

  function updateMention(
    value: string,
    caret: number,
    anchorElement?: HTMLTextAreaElement | HTMLDivElement | null,
  ) {
    const before = value.slice(0, caret)
    const match = before.match(/@+([^@\s()（）]*)$/)
    // 光标在已插入的图片后继续写中文时，不再把整句当成搜索词。
    if (!match || inSpokenLine(before, match.index ?? 0) || (!mention && match[1] &&
      mentionImages.some(([name, url]) => url && match[1].startsWith(name)))) {
      setMention(null)
      setMentionMenuPosition(null)
      return
    }
    setMention({ start: match.index ?? 0, query: match[1] || '' })
    setMentionMenuPosition(
      anchorElement ? measureMentionPosition(anchorElement, caret) : null,
    )
  }

  function updateReferenceLayout(
    next: PromptReferencePlacement[],
    persist = true,
  ) {
    const clean = next
      .filter((item) => typeof item.assetId === 'string')
      .map((item) => ({
        assetId: item.assetId,
        offset: Math.max(0, Math.round(item.offset)),
      }))
    referenceLayoutRefState.current = clean
    if (JSON.stringify(clean) === referenceLayoutSignature) return
    pendingStoredLayoutRef.current = JSON.stringify(clean)
    setReferenceLayout(clean)
    if (persist) {
      editor.updateNode(id, {
        prompt_reference_layout_version: PROMPT_REFERENCE_LAYOUT_VERSION,
        prompt_reference_layout: clean,
      })
    }
  }

  function pickAsset(asset: Asset, alreadyConnected = false) {
    if (readOnly || composingRef.current) return
    const input = inputRef.current
    const rich = richRef.current
    const richContent = rich ? readRichPrompt(rich) : null
    const value =
      input?.value ??
      richContent?.text ??
      draftRef.current
    const caret =
      input?.selectionStart ??
      (alreadyConnected ? richCaretOffset(rich) : null) ??
      lastRichCaretRef.current ??
      richCaretOffset(rich) ??
      value.length
    const before = value.slice(0, caret)
    const contiguousMention = /@+[^@\s()（）]*$/.exec(before)
    const start = alreadyConnected
      ? caret
      : mention?.start ?? contiguousMention?.index ?? caret
    const removeEnd = !alreadyConnected && mention
      ? mention.start + 1 + mention.query.length
      : caret
    const currentLayout =
      richContent?.references || referenceLayoutRefState.current
    // 投影片段只把正文写回工作台，画布的独立排版数据不会随片段保存。
    if (data.workspace_id && asset.source_params?.project_asset_id && asset.title) {
      const token = `@${asset.title}`
      const delta = token.length - (removeEnd - start)
      updateReferenceLayout(currentLayout.map((item) =>
        item.offset >= removeEnd ? { ...item, offset: item.offset + delta } : item,
      ))
      pendingCaret.current = { offset: start + token.length }
      forceRichRender.current = true
      updateDraft(value.slice(0, start) + token + value.slice(removeEnd), true)
      if (!referenceAssets.some((item) => item.id === asset.id)) editor.connectAsset(asset.id, id)
      setMention(null)
      return
    }
    const next = removePromptMention(value, start, removeEnd)
    const inserted = insertPromptReferencePlacement(
      currentLayout,
      asset.id,
      start,
      removeEnd,
    )
    updateReferenceLayout(inserted.placements)
    pendingCaret.current = {
      offset: start,
      afterReferenceIndex: inserted.insertedIndex,
    }
    forceRichRender.current = true
    updateDraft(next, true)
    if (!alreadyConnected && !editor.referenceEdgesByNode.get(id)?.has(asset.id)) editor.connectAsset(asset.id, id)
    setMention(null)
  }

  function insertConnectedReference(asset: Asset) {
    pickAsset(asset, true)
  }

  function openReferencePicker(
    trigger: HTMLElement,
    placementIndex: number,
    assetId: string,
  ) {
    setInlineReferencePreview(null)
    setReferencePicker({
      placementIndex,
      assetId,
      hoverAssetId: '',
      trigger,
      query: '',
    })
  }

  function replacePickerReference(asset: Asset) {
    const picker = referencePicker
    if (!picker) return
    const layout = referenceLayoutRefState.current
    const current = layout[picker.placementIndex]
    if (!current || current.assetId !== picker.assetId || readOnly) {
      setReferencePicker(null)
      return
    }
    if (current.assetId !== asset.id) {
      // 替换正文里的一处引用，不改变已经指定的首尾帧，也不移除其他位置仍在使用的素材。
      const links = editor.referenceEdgesByNode.get(id)
      const edgeId = links?.get(picker.assetId)
      const oldLink = editor.upstream.find(item => item.edgeId === edgeId)
      const stillUsed = layout.some((item, index) => index !== picker.placementIndex && item.assetId === current.assetId)
      const replaceEdgeId = oldLink && !oldLink.fromPrevious && (!oldLink.role || oldLink.role === 'reference') && !stillUsed
        ? oldLink.edgeId : undefined
      if (!links?.has(asset.id)) editor.connectAsset(asset.id, id, replaceEdgeId)
      else if (replaceEdgeId) editor.removeReference(replaceEdgeId)
      forceRichRender.current = true
      const nextLayout = layout.map((item, index) =>
        index === picker.placementIndex ? { ...item, assetId: asset.id } : item,
      )
      updateReferenceLayout(nextLayout)
    }
    setReferencePicker(null)
  }

  async function uploadReferenceFiles(files: FileList | null) {
    if (!files?.length) return
    try {
      await editor.uploadReferenceMedia(id, Array.from(files))
    } catch {
      /* 上传错误由画布统一提示 */
    }
  }

  function readRichPrompt(root: Node) {
    let text = ''
    const references: PromptReferencePlacement[] = []
    const visit = (node: Node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        text += node.textContent || ''
        return
      }
      if (!(node instanceof HTMLElement)) return
      if (node.dataset.promptReference === 'true') {
        const assetId = node.dataset.assetId || ''
        if (assetId) references.push({ assetId, offset: text.length })
        return
      }
      if (node.dataset.promptCaret === 'true') {
        text += (node.textContent || '').replace(/\u200b/g, '')
        return
      }
      if (node.tagName === 'BR') {
        text += '\n'
        return
      }
      const block = node !== root && /^(DIV|P)$/.test(node.tagName) && node.previousSibling
      if (block) text += '\n'
      Array.from(node.childNodes).forEach(visit)
    }
    visit(root)
    return { text, references }
  }

  function richCaretOffset(root: HTMLElement | null) {
    if (!root) return null
    const selection = window.getSelection()
    if (!selection?.rangeCount) return null
    const range = selection.getRangeAt(0)
    if (!root.contains(range.startContainer)) return null
    const before = document.createRange()
    before.selectNodeContents(root)
    before.setEnd(range.startContainer, range.startOffset)
    const holder = document.createElement('div')
    holder.appendChild(before.cloneContents())
    return readRichPrompt(holder).text.length
  }

  function inlineReferenceBesideCaret(
    root: HTMLElement,
    direction: 'backward' | 'forward',
  ): HTMLElement | null {
    const selection = window.getSelection()
    if (!selection?.rangeCount) return null
    const range = selection.getRangeAt(0)
    if (!range.collapsed || !root.contains(range.startContainer)) return null

    const caretElement =
      range.startContainer instanceof HTMLElement
        ? range.startContainer
        : range.startContainer.parentElement
    const containing = caretElement?.closest<HTMLElement>('.sf-node-inline-reference')
    if (containing && root.contains(containing)) return containing

    let candidate: Node | null = null
    const anchor = caretElement?.closest<HTMLElement>('[data-prompt-caret="true"]')
    if (anchor && root.contains(anchor)) {
      const adjacent = range.cloneRange()
      if (direction === 'backward') adjacent.setStart(anchor, 0)
      else adjacent.setEnd(anchor, anchor.childNodes.length)
      if (adjacent.toString().replace(/\u200b/g, '')) return null
      candidate = direction === 'backward' ? anchor.previousSibling : anchor.nextSibling
    } else if (range.startContainer === root) {
      candidate =
        root.childNodes[
          range.startOffset + (direction === 'backward' ? -1 : 0)
        ] || null
    } else if (range.startContainer.nodeType === Node.TEXT_NODE) {
      const text = range.startContainer as Text
      if (direction === 'backward' && range.startOffset === 0) {
        candidate = text.previousSibling
      } else if (
        direction === 'forward' &&
        range.startOffset === text.length
      ) {
        candidate = text.nextSibling
      }
    } else if (range.startContainer instanceof HTMLElement) {
      candidate =
        range.startContainer.childNodes[
          range.startOffset + (direction === 'backward' ? -1 : 0)
        ] || null
    }

    if (candidate instanceof HTMLElement && candidate.dataset.promptCaret === 'true' &&
      !candidate.textContent?.replace(/\u200b/g, '')) {
      candidate = direction === 'backward' ? candidate.previousSibling : candidate.nextSibling
    }
    return candidate instanceof HTMLElement &&
      candidate.dataset.promptReference === 'true'
      ? candidate
      : null
  }

  function appendTextWithBreaks(parent: Node, text: string, offset: number, end = text.length) {
    const parts = text.slice(offset, end).split('\n')
    parts.forEach((part, index) => {
      let start = 0
      if (mentionImages.length) {
        for (let at = part.indexOf('@'); at >= 0; at = part.indexOf('@', at + 1)) {
          if (inSpokenLine(text, offset + at)) continue
          const match = mentionImages.find(([name]) => part.startsWith(name, at + 1))
          if (!match?.[1]) continue
          const [name, url] = match
          if (start < at) parent.appendChild(document.createTextNode(part.slice(start, at)))
          // 只装饰原稿。正文里的 @名称 仍按原文计入光标偏移和保存内容。
          const token = document.createElement('span')
          token.className = 'sf-node-clip-mention'
          token.contentEditable = 'false'
          token.dataset.promptRefAction = 'preview'
          token.dataset.previewUrl = url
          token.title = name
          const image = document.createElement('img')
          image.src = thumbUrl(url, 96)
          image.alt = ''
          image.draggable = false
          image.onerror = () => token.replaceWith(`@${name}`)
          token.append(image, `@${name}`)
          parent.appendChild(token)
          at += name.length
          start = at + 1
        }
      }
      if (start < part.length) parent.appendChild(document.createTextNode(part.slice(start)))
      if (index < parts.length - 1) parent.appendChild(document.createElement('br'))
      offset += part.length + 1
    })
  }

  function appendPromptCaretAnchor(parent: Node) {
    const anchor = document.createElement('span')
    anchor.className = 'sf-node-prompt-caret-anchor'
    anchor.dataset.promptCaret = 'true'
    anchor.textContent = '\u200b'
    parent.appendChild(anchor)
  }

  function focusReferenceAsset(assetId: string) {
    const linkedNodeId = [...referenceNodeAssetIds.entries()].find(
      ([, linkedAssetId]) => linkedAssetId === assetId,
    )?.[0]
    if (!linkedNodeId) return
    if (referenceClickTimer.current !== null) {
      window.clearTimeout(referenceClickTimer.current)
      referenceClickTimer.current = null
    }
    pendingReferenceClick.current = null
    setReferencePicker(null)
    editor.focusNode(linkedNodeId)
  }

  function referenceNode(asset: Asset, placementIndex: number) {
    const referenceNumber = referenceAssetNumber(
      referenceTrayAssets,
      asset.id,
      placementIndex,
    )
    const name = asset.title?.trim() || (
      asset.type === 'audio' ? `音频 ${referenceNumber}`
        : asset.type === 'video' ? `视频 ${referenceNumber}` : `图片 ${referenceNumber}`
    )
    const shell = document.createElement('span')
    shell.className = 'sf-node-inline-reference'
    if (asset.type === 'audio') shell.classList.add('is-audio')
    shell.contentEditable = 'false'
    shell.dataset.promptReference = 'true'
    shell.dataset.assetId = asset.id
    shell.dataset.promptReferenceIndex = String(placementIndex)
    shell.title = name

    const open = document.createElement('span')
    open.className = 'sf-node-inline-reference-open'
    open.setAttribute('role', 'button')
    open.dataset.assetId = asset.id
    open.dataset.promptReferenceIndex = String(placementIndex)
    if (asset.type === 'audio') {
      open.dataset.promptRefAction = 'open'
      open.setAttribute('aria-label', `替换音频参考 ${asset.title || ''}`.trim())
      open.title = `${name} · 单击替换音频，双击定位素材节点`
      const audio = document.createElement('span')
      audio.className = 'sf-node-reference-audio'
      const audioIcon = document.createElement('span')
      audioIcon.className = 'sf-node-reference-audio-icon'
      audioIcon.textContent = '♪'
      const audioLabel = document.createElement('span')
      audioLabel.className = 'sf-node-inline-reference-name'
      audioLabel.textContent = name
      audio.append(audioIcon, audioLabel)
      open.appendChild(audio)
    } else {
      open.dataset.promptRefAction = 'open'
      open.setAttribute(
        'aria-label',
        `替换参考${asset.type === 'video' ? '视频' : '图'} ${asset.title || ''}`.trim(),
      )
      open.title = `${name} · 单击替换参考，双击定位素材节点`
      const thumbnail = document.createElement('span')
      thumbnail.className = 'sf-node-inline-reference-thumbnail'
      const preview = referencePreviewUrl(asset)
      if (asset.type === 'video' && !preview) {
        const video = document.createElement('video')
        video.src = videoUrl(asset.url)
        video.muted = true
        video.playsInline = true
        video.preload = 'metadata'
        thumbnail.appendChild(video)
      } else {
        const image = document.createElement('img')
        image.src = thumbUrl(preview, 96)
        image.alt = asset.title || '参考素材'
        image.loading = 'lazy'
        image.decoding = 'async'
        thumbnail.appendChild(image)
      }
      const index = document.createElement('span')
      index.className = 'sf-node-inline-reference-index'
      index.textContent = String(referenceNumber)
      thumbnail.appendChild(index)
      const label = document.createElement('span')
      label.className = 'sf-node-inline-reference-name'
      label.textContent = name
      open.append(thumbnail, label)
    }

    const remove = document.createElement('button')
    remove.type = 'button'
    remove.className = 'sf-node-inline-reference-remove'
    remove.dataset.promptRefAction = 'remove'
    remove.dataset.assetId = asset.id
    remove.dataset.promptReferenceIndex = String(placementIndex)
    remove.setAttribute('aria-label', `删除引用 ${name}`)
    remove.title = '只删除这里的引用，保留素材连线'
    shell.append(open, remove)
    return shell
  }

  function renderRichPrompt(editorElement: HTMLDivElement) {
    const text = draftRef.current
    const assetById = new Map(referenceAssets.map((asset) => [asset.id, asset]))
    const placements = referenceLayout
      .map((placement, index) => ({
        ...placement,
        index,
        asset: assetById.get(placement.assetId),
      }))
      .filter(
        (
          placement,
        ): placement is PromptReferencePlacement & {
          index: number
          asset: Asset
        } => Boolean(placement.asset),
      )
    const grouped = new Map<
      number,
      Array<PromptReferencePlacement & { index: number; asset: Asset }>
    >()
    for (const placement of placements) {
      const position = Math.max(0, Math.min(text.length, placement.offset))
      const current = grouped.get(position) || []
      current.push(placement)
      grouped.set(position, current)
    }
    const positions = [...grouped.keys()].sort((a, b) => a - b)
    const fragment = document.createDocumentFragment()
    let cursor = 0
    for (const position of positions) {
      appendTextWithBreaks(fragment, text, cursor, position)
      for (const placement of grouped.get(position) || []) {
        fragment.appendChild(referenceNode(placement.asset, placement.index))
      }
      cursor = position
    }
    appendTextWithBreaks(fragment, text, cursor)
    appendPromptCaretAnchor(fragment)
    editorElement.replaceChildren(fragment)
    editorElement.dataset.empty = text || placements.length ? 'false' : 'true'
  }

  useLayoutEffect(() => {
    const rich = richRef.current
    if (!rich) return
    if (skipRichRender.current && !forceRichRender.current) {
      renderedDraft.current = draft
      renderedSignature.current = referenceSignature
      renderedLayout.current = referenceLayoutSignature
      skipRichRender.current = false
      return
    }
    if (
      !forceRichRender.current &&
      renderedDraft.current === draft &&
      renderedSignature.current === referenceSignature &&
      renderedLayout.current === referenceLayoutSignature
    ) {
      return
    }
    const focused = document.activeElement === rich
    renderRichPrompt(rich)
    renderedDraft.current = draft
    renderedSignature.current = referenceSignature
    renderedLayout.current = referenceLayoutSignature
    skipRichRender.current = false
    forceRichRender.current = false
    if (focused || pendingCaret.current) {
      const pending = pendingCaret.current
      pendingCaret.current = null
      rich.focus({ preventScroll: true })
      setTextCaret(
        rich,
        pending?.offset ?? draftRef.current.length,
        pending?.afterReferenceIndex,
      )
      focusedRef.current = true
    }
  }, [draft, referenceLayoutSignature, referenceSignature, mentionOpen])

  function setTextCaret(
    root: HTMLElement,
    offset: number,
    afterReferenceIndex?: number,
  ) {
    if (afterReferenceIndex !== undefined) {
      const reference = root.querySelector<HTMLElement>(
        `[data-prompt-reference-index="${afterReferenceIndex}"]`,
      )
      if (reference) {
        const range = document.createRange()
        const next = reference.nextSibling
        if (
          next instanceof HTMLElement &&
          next.dataset.promptCaret === 'true'
        ) {
          range.setStart(next.firstChild || next, 0)
        } else if (next?.nodeType === Node.TEXT_NODE) {
          range.setStart(next, 0)
        } else {
          range.setStartAfter(reference)
        }
        range.collapse(true)
        const selection = window.getSelection()
        selection?.removeAllRanges()
        selection?.addRange(range)
        return
      }
    }
    let remaining = Math.max(0, offset)
    let target: Node = root
    let targetOffset = root.childNodes.length
    const visit = (node: Node): boolean => {
      if (node.nodeType === Node.TEXT_NODE) {
        const length = node.textContent?.length || 0
        if (remaining <= length) {
          target = node
          targetOffset = remaining
          return true
        }
        remaining -= length
        return false
      }
      if (node instanceof HTMLElement && node.dataset.promptReference === 'true') return false
      if (node instanceof HTMLElement && node.dataset.promptRefAction === 'preview') {
        if (!remaining) {
          target = root
          targetOffset = Array.from(root.childNodes).indexOf(node)
          return true
        }
        remaining -= node.textContent?.length || 0
        if (remaining > 0) return false
        target = node
        return true
      }
      if (node instanceof HTMLElement && node.tagName === 'BR') {
        if (remaining <= 1) {
          target = node
          targetOffset = 0
          return true
        }
        remaining -= 1
        return false
      }
      for (const child of Array.from(node.childNodes)) {
        if (visit(child)) return true
      }
      return false
    }
    visit(root)
    const range = document.createRange()
    if (target instanceof HTMLElement && (target.tagName === 'BR' || target.dataset.promptRefAction === 'preview')) {
      range.setStartAfter(target)
    } else {
      range.setStart(target, targetOffset)
    }
    range.collapse(true)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
  }

  function removeInlineReference(assetId: string, placementIndex: number) {
    if (readOnly) return
    const currentLayout = referenceLayoutRefState.current
    const indexedPlacement = currentLayout[placementIndex]
    const resolvedIndex =
      indexedPlacement?.assetId === assetId
        ? placementIndex
        : currentLayout.findIndex((item) => item.assetId === assetId)
    if (resolvedIndex < 0) return
    const removed = currentLayout[resolvedIndex]
    const nextLayout = currentLayout.filter((_, index) => index !== resolvedIndex)
    pendingCaret.current = { offset: removed.offset }
    forceRichRender.current = true
    updateReferenceLayout(nextLayout)
  }

  function removeConnectedReference(assetId: string) {
    forceRichRender.current = true
    updateReferenceLayout(
      referenceLayout.filter((item) => item.assetId !== assetId),
    )
    const edgeId = editor.referenceEdgesByNode.get(id)?.get(assetId) || ''
    editor.removeReference(edgeId)
  }

  function applyRichInput(element: HTMLDivElement, inputType = '') {
    const rich = readRichPrompt(element)
    element.dataset.empty = rich.text || rich.references.length ? 'false' : 'true'
    const previousLayout = referenceLayoutRefState.current
    if (
      rich.references.length < previousLayout.length &&
      !inputType.startsWith('delete')
    ) {
      const caret = richCaretOffset(element) ?? rich.text.length
      draftRef.current = rich.text
      referenceLayoutRefState.current = previousLayout
      renderRichPrompt(element)
      setTextCaret(element, caret)
      updateMention(rich.text, caret, element)
      deferCommit(commitRichInput)
      return
    }
    lastRichCaretRef.current = richCaretOffset(element) ?? rich.text.length
    draftRef.current = rich.text
    referenceLayoutRefState.current = rich.references
    updateMention(
      rich.text,
      richCaretOffset(element) ?? rich.text.length,
      element,
    )
    if (composingRef.current) return
    deferCommit(commitRichInput)
  }

  function handlePromptKeyDown(
    event: ReactKeyboardEvent<HTMLTextAreaElement | HTMLDivElement>,
  ) {
    if (event.nativeEvent.isComposing || composingRef.current || event.keyCode === 229) {
      event.stopPropagation()
      return
    }
    // 先交出防抖中的草稿，让冒泡到画布的保存快捷键拿到这次输入。
    if (commitTimer.current && !event.repeat && (event.ctrlKey || event.metaKey) &&
        !event.altKey && event.key.toLowerCase() === 's') {
      commitTimer.current.flush()
      return
    }
    if (
      event.currentTarget instanceof HTMLDivElement &&
      (event.key === 'Backspace' || event.key === 'Delete')
    ) {
      const reference = inlineReferenceBesideCaret(
        event.currentTarget,
        event.key === 'Backspace' ? 'backward' : 'forward',
      )
      if (reference) {
        event.preventDefault()
        removeInlineReference(
          reference.dataset.assetId || '',
          Number(reference.dataset.promptReferenceIndex),
        )
        return
      }
    }
    if (!mention) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      setMention(null)
      setMentionMenuPosition(null)
      return
    }
    if (!matches.length) return
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setMentionIndex((index) => (index + 1) % matches.length)
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      setMentionIndex((index) => (index - 1 + matches.length) % matches.length)
      return
    }
    if (event.key === 'Enter' || event.key === 'Tab') {
      event.preventDefault()
      pickAsset(matches[Math.min(mentionIndex, matches.length - 1)])
    }
  }

  function insertMention() {
    const input = inputRef.current
    if (input) {
      const start = input.selectionStart ?? draftRef.current.length
      const end = input.selectionEnd ?? start
      input.focus({ preventScroll: true })
      input.setRangeText('@', start, end, 'end')
      updateDraft(input.value)
      updateMention(input.value, start + 1, input)
      return
    }

    const rich = richRef.current
    if (!rich) return
    rich.focus({ preventScroll: true })
    const selection = window.getSelection()
    let range = selection?.rangeCount ? selection.getRangeAt(0) : null
    if (!range || !rich.contains(range.startContainer)) {
      setTextCaret(rich, draftRef.current.length)
      range = selection?.rangeCount ? selection.getRangeAt(0) : null
    }
    if (!range) return
    range.deleteContents()
    const mentionText = document.createTextNode('@')
    range.insertNode(mentionText)
    range.setStartAfter(mentionText)
    range.collapse(true)
    selection?.removeAllRanges()
    selection?.addRange(range)
    applyRichInput(rich)
  }

  function previewInlineReference(event: ReactPointerEvent<HTMLDivElement>) {
    if (referencePicker) return
    const button = (event.target as HTMLElement).closest<HTMLElement>(
      '[data-prompt-ref-action="open"], .sf-node-clip-mention',
    )
    if (!button) return
    const asset = referenceAssets.find(
      (item) => item.id === (button.dataset.assetId || ''),
    )
    const previewUrl = button.dataset.previewUrl || referencePreviewUrl(asset)
    if (!previewUrl) {
      setInlineReferencePreview(null)
      return
    }
    setInlineReferencePreview(referencePreview(button, previewUrl,
      asset?.title || (asset?.type === 'video' ? '参考视频' : button.title || '参考图')))
  }

  function hideInlineReferencePreview(
    event: ReactPointerEvent<HTMLDivElement>,
  ) {
    const button = (event.target as HTMLElement).closest<HTMLElement>(
      '[data-prompt-ref-action="open"], .sf-node-clip-mention',
    )
    if (
      button &&
      event.relatedTarget instanceof Node &&
      button.contains(event.relatedTarget)
    ) {
      return
    }
    setInlineReferencePreview(null)
  }

  useImperativeHandle(ref, () => ({ insertMention, insertConnectedReference }))

  return (
    <div ref={promptWrapRef} className="sf-node-prompt-wrap">
      {expanded ? (
        <div className="sf-node-prompt-expanded-tools">
          <label className="sf-node-prompt-upload">
            <IconUpload size={13} />
            <span>上传素材</span>
            <input
              type="file"
              accept={isChenyuT8(generationPickerValue(data)) ? 'image/*,audio/*' : 'image/*,video/*,audio/*'}
              multiple
              onChange={(event) => {
                void uploadReferenceFiles(event.currentTarget.files)
                event.currentTarget.value = ''
              }}
            />
          </label>
          <span>{referenceAssets.length} 个参考素材</span>
        </div>
      ) : null}
      {referenceAssets.length || mentionImages.length ? (
        <>
          {referenceTray && referenceTrayAssets.length ? (
            <ReferenceTray
              assets={referenceTrayAssets}
              expanded={expanded}
              onOpen={(asset) => {
                if (asset.type === 'audio') return
                editor.openMedia(
                  mediaUrl(asset.url || asset.thumbnail_url),
                  asset.title ||
                    (asset.type === 'video' ? '参考视频' : '参考图'),
                  asset.type === 'video' ? 'video' : 'image',
                )
              }}
              onRemove={(asset) => removeConnectedReference(asset.id)}
              onMention={readOnly ? undefined : insertConnectedReference}
            />
          ) : null}
          <div
            ref={richRef}
            className="sf-node-prompt-rich nodrag nowheel"
            aria-label={ariaLabel}
            {...mentionAria}
            aria-readonly={readOnly || undefined}
            contentEditable={!readOnly}
            suppressContentEditableWarning
            role="textbox"
            aria-multiline="true"
            data-placeholder={placeholder}
            onInput={(event) => {
              if (
                composingRef.current ||
                (event.nativeEvent as InputEvent).isComposing
              ) {
                compositionDirtyRef.current = true
                return
              }
              applyRichInput(event.currentTarget, (event.nativeEvent as InputEvent).inputType)
            }}
            onClick={(event) => {
              const button = (event.target as HTMLElement).closest<HTMLElement>(
                '[data-prompt-ref-action]',
              )
              if (button) {
                event.preventDefault()
                event.stopPropagation()
                const assetId = button.dataset.assetId || ''
                const asset = referenceAssets.find((item) => item.id === assetId)
                if (button.dataset.promptRefAction === 'preview') {
                  setInlineReferencePreview(null)
                  editor.openMedia(mediaUrl(button.dataset.previewUrl), button.title, 'image')
                } else if (button.dataset.promptRefAction === 'open' && asset) {
                  const placementIndex = Number(
                    button.dataset.promptReferenceIndex,
                  )
                  const previous = pendingReferenceClick.current
                  if (
                    previous?.assetId === assetId &&
                    previous.placementIndex === placementIndex &&
                    Date.now() - previous.startedAt < 280
                  ) {
                    focusReferenceAsset(assetId)
                    return
                  }
                  if (referenceClickTimer.current !== null) {
                    window.clearTimeout(referenceClickTimer.current)
                  }
                  const pending = {
                    assetId,
                    placementIndex,
                    trigger: button,
                    startedAt: Date.now(),
                  }
                  pendingReferenceClick.current = pending
                  referenceClickTimer.current = window.setTimeout(() => {
                    referenceClickTimer.current = null
                    pendingReferenceClick.current = null
                    openReferencePicker(
                      pending.trigger,
                      pending.placementIndex,
                      pending.assetId,
                    )
                  }, 190)
                } else if (button.dataset.promptRefAction === 'remove') {
                  removeInlineReference(
                    assetId,
                    Number(button.dataset.promptReferenceIndex),
                  )
                }
                return
              }
              lastRichCaretRef.current =
                richCaretOffset(event.currentTarget) ?? draftRef.current.length
              updateMention(
                draftRef.current,
                richCaretOffset(event.currentTarget) ?? draftRef.current.length,
                event.currentTarget,
              )
            }}
            onPointerDown={(event) => {
              event.stopPropagation()
              if ((event.target as HTMLElement).closest('[data-prompt-ref-action]')) {
                event.preventDefault()
              }
            }}
            onPointerOver={previewInlineReference}
            onPointerOut={hideInlineReferencePreview}
            onKeyDown={(event) => {
              if (event.target instanceof HTMLButtonElement) {
                event.stopPropagation()
                return
              }
              handlePromptKeyDown(event)
            }}
            onKeyUp={(event) => {
              if (event.nativeEvent.isComposing) return
              if (
                !['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape'].includes(
                  event.key,
                )
              ) {
                lastRichCaretRef.current =
                  richCaretOffset(event.currentTarget) ?? draftRef.current.length
                updateMention(
                  draftRef.current,
                  richCaretOffset(event.currentTarget) ?? draftRef.current.length,
                  event.currentTarget,
                )
              }
            }}
            onFocus={() => {
              focusedRef.current = true
            }}
            onBlur={(event) => {
              if (event.currentTarget.contains(event.relatedTarget)) return
              focusedRef.current = false
              clearCommitTimer()
              commitRichInput()
              setMention(null)
              if (mentionImages.length && draftRef.current.includes('@')) renderRichPrompt(event.currentTarget)
              onBlur?.()
            }}
            onCompositionStart={(event) => {
              event.currentTarget.dataset.empty = 'false'
              composingRef.current = true
              compositionDirtyRef.current = false
            }}
            onCompositionEnd={(event) => {
              const element = event.currentTarget
              window.setTimeout(() => {
                composingRef.current = false
                if (!element.isConnected) return
                compositionDirtyRef.current = false
                applyRichInput(element)
              }, 0)
            }}
          />
        </>
      ) : (
        <textarea
          ref={inputRef}
          className="sf-node-prompt-input nodrag nowheel"
          maxLength={data.nodeType === 'project_asset' ? 16000 : undefined}
          aria-label={ariaLabel}
          {...mentionAria}
          aria-readonly={readOnly || undefined}
          readOnly={readOnly}
          value={draft}
          onChange={(event) => {
            updateDraft(event.target.value)
            updateMention(
              event.target.value,
              event.target.selectionStart,
              event.currentTarget,
            )
          }}
          onKeyDown={handlePromptKeyDown}
          onFocus={() => {
            focusedRef.current = true
          }}
          onSelect={(event) =>
            updateMention(
              draftRef.current,
              event.currentTarget.selectionStart,
              event.currentTarget,
            )
          }
          onBlur={() => {
            focusedRef.current = false
            commitPrompt(draftRef.current)
            onBlur?.()
          }}
          onCompositionStart={() => {
            composingRef.current = true
          }}
          onCompositionEnd={(event) => {
            composingRef.current = false
            updateDraft(event.currentTarget.value)
          }}
          onPointerDown={(event) => event.stopPropagation()}
          placeholder={placeholder}
        />
      )}
      {inlineReferencePreview
        ? createPortal(
            <div
              className="sf-node-ref-hover-preview"
              style={inlineReferencePreview.style}
              role="img"
              aria-label={`预览 ${inlineReferencePreview.title}`}
            >
              <img src={inlineReferencePreview.src} alt="" />
              <span>{inlineReferencePreview.title}</span>
            </div>,
            document.body,
          )
        : null}
      {mention
        ? createPortal(
            <div
              className="sf-node-mention-menu is-portal"
              ref={mentionList}
              id={mentionListId}
              role="listbox"
              aria-label="插入项目图片"
              style={
                mentionMenuPosition
                  ? {
                      position: 'fixed',
                      left: mentionMenuPosition.left,
                      top: mentionMenuPosition.top ?? 'auto',
                      right: 'auto',
                      bottom: mentionMenuPosition.bottom ?? 'auto',
                      width: mentionMenuPosition.width,
                      maxHeight: mentionMenuPosition.maxHeight,
                      zIndex: 1400,
                    }
                  : { visibility: 'hidden' }
              }
            >
              <div className="sf-node-mention-head">项目图片与本地素材</div>
              {matches.length ? (
                matches.map((asset, index) => (
                  <button
                    key={asset.id}
                    type="button"
                    className={index === mentionIndex ? 'is-active' : undefined}
                    id={`${mentionListId}-${index}`}
                    role="option"
                    aria-selected={index === mentionIndex}
                    tabIndex={-1}
                    onPointerDown={(event) => {
                      event.preventDefault()
                      lastRichCaretRef.current = mention
                        ? mention.start + 1 + mention.query.length
                        : richCaretOffset(richRef.current) ??
                          draftRef.current.length
                    }}
                    onPointerMove={() => setMentionIndex(index)}
                    onClick={() => pickAsset(asset)}
                  >
                    <img
                      src={thumbUrl(asset.thumbnail_url || asset.url || '', 96)}
                      alt=""
                    />
                    <span>{asset.title || asset.source_prompt || '未命名图片'}</span>
                  </button>
                ))
              ) : (
                <p>{imageAssets.length ? '没有匹配的图片' : '项目里还没有图片素材'}</p>
              )}
            </div>,
            document.body,
          )
        : null}
      {referencePicker
        ? createPortal(
            <div
              ref={referencePickerRef}
              className="sf-node-ref-picker"
              role="dialog"
              aria-label="替换参考素材"
              onPointerDown={(event) => event.stopPropagation()}
              onKeyDown={event => {
                if (event.nativeEvent.isComposing || !['ArrowDown', 'ArrowUp'].includes(event.key)) return
                const options = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('.sf-node-ref-picker-list button')]
                if (!options.length) return
                event.preventDefault()
                event.stopPropagation()
                const index = options.indexOf(event.target as HTMLButtonElement)
                const next = event.key === 'ArrowDown' ? index + 1 : index < 0 ? options.length - 1 : index - 1
                if (next < 0 || next >= options.length) event.currentTarget.querySelector('input')?.focus()
                else options[next].focus()
              }}
            >
              <div className="sf-node-ref-picker-head">
                <b title={pickerSource?.title || undefined}>
                  {pickerSource ? ['替换引用', pickerLabels?.get(pickerSource.id), pickerSource.title].filter(Boolean).join(' · ') : '替换参考素材'}
                </b>
                <button
                  type="button"
                  aria-label="关闭参考素材选择器"
                  onClick={() => setReferencePicker(null)}
                >
                  ×
                </button>
              </div>
              <input
                autoFocus
                value={referencePicker.query}
                aria-label="搜索项目素材"
                placeholder="搜索图片、视频或音频"
                onChange={(event) =>
                  setReferencePicker((current) =>
                    current ? { ...current, query: event.target.value } : current,
                  )
                }
              />
              <div
                className="sf-node-ref-picker-list"
                onPointerLeave={() =>
                  setReferencePicker((current) =>
                    current ? { ...current, hoverAssetId: '' } : current,
                  )
                }
              >
                {pickerAssets.length ? (
                  pickerAssets.map((asset) => (
                    <button
                      type="button"
                      key={asset.id}
                      data-asset-id={asset.id}
                      aria-current={asset.id === referencePicker.assetId ? 'true' : undefined}
                      aria-description={pickerLabels?.get(asset.id)}
                      className={[
                        asset.id === referencePicker.assetId ? 'is-current' : '',
                        asset.id === referencePicker.hoverAssetId &&
                        asset.id !== referencePicker.assetId
                          ? 'is-preview'
                          : '',
                      ]
                        .filter(Boolean)
                        .join(' ')}
                      onClick={() => replacePickerReference(asset)}
                      onPointerEnter={() =>
                        setReferencePicker((current) =>
                          current
                            ? { ...current, hoverAssetId: asset.id }
                            : current,
                        )
                      }
                      onFocus={() =>
                        setReferencePicker((current) =>
                          current
                            ? { ...current, hoverAssetId: asset.id }
                            : current,
                        )
                      }
                    >
                      {asset.type === 'audio' ? (
                        <span className="sf-node-ref-picker-audio" aria-hidden="true">
                          ♪
                        </span>
                      ) : asset.type === 'video' && !asset.thumbnail_url ? (
                        <video
                          src={videoUrl(asset.url || '')}
                          muted
                          playsInline
                          preload="metadata"
                        />
                      ) : (
                        <img
                          src={thumbUrl(asset.thumbnail_url || asset.url || '', 96)}
                          alt=""
                        />
                      )}
                      <span>
                        {asset.title ||
                          asset.source_prompt ||
                          (asset.type === 'audio'
                            ? '未命名音频'
                            : asset.type === 'video'
                              ? '未命名视频'
                              : '未命名图片')}
                      </span>
                      {pickerLabels?.has(asset.id) && (
                        <small aria-hidden="true">
                          {asset.id === referencePicker.assetId && <IconCheck size={13} />}
                          {pickerLabels.get(asset.id)}
                        </small>
                      )}
                    </button>
                  ))
                ) : (
                  <p>
                    {switchableAssets.length
                      ? '没有匹配的素材'
                      : '项目里还没有可引用的素材'}
                  </p>
                )}
              </div>
            </div>,
            document.body,
          )
        : null}
    </div>
  )
  },
)

function ProjectAssetFields({
  id,
  data,
  editor,
  expanded = false,
}: {
  id: string
  data: FlowData
  editor: CanvasEditorActions
  expanded?: boolean
}) {
  const imageInput = useRef<HTMLInputElement | null>(null)
  const audioInput = useRef<HTMLInputElement | null>(null)
  const [uploading, setUploading] = useState<'image' | 'audio' | null>(null)
  const hasVoice = data.asset_kind === 'character' || Boolean(data.audioUrl || data.audio_text)

  async function upload(file: File | undefined, kind: 'image' | 'audio') {
    if (!file) return
    setUploading(kind)
    try {
      await editor.uploadProjectAssetMedia(id, file, kind)
    } catch {
      /* 具体错误由画布统一 toast 展示 */
    } finally {
      setUploading(null)
      if (kind === 'image' && imageInput.current) imageInput.current.value = ''
      if (kind === 'audio' && audioInput.current) audioInput.current.value = ''
    }
  }

  return (
    <div
      className={`sf-project-asset-fields${expanded ? ' expanded' : ''}`}
      onPointerDown={(event) => event.stopPropagation()}
    >
      {expanded && (data.previewUrl || data.outputUrl || data.audioUrl) ? (
        <div className="sf-project-asset-media">
          {data.previewUrl ? (
            <img src={thumbUrl(data.previewUrl, 960)} alt={data.label || '项目素材'} />
          ) : null}
          {data.outputUrl ? (
            <video
              src={videoUrl(data.outputUrl)}
              poster={thumbUrl(data.outputUrl, 960)}
              controls
              preload="metadata"
              playsInline
            />
          ) : null}
          {data.audioUrl ? (
            <div>
              <span>
                配音
                {typeof data.voice_key === 'string' && data.voice_key
                  ? ` · ${data.voice_key}`
                  : ''}
              </span>
              <audio src={mediaUrl(data.audioUrl)} controls preload="metadata" />
            </div>
          ) : null}
        </div>
      ) : null}
      {data.project_asset_id ? (
        <div className="sf-project-asset-media-actions">
          <button
            type="button"
            onClick={() => imageInput.current?.click()}
            disabled={uploading !== null}
          >
            {uploading === 'image' ? <span className="sf-spin" /> : <IconImage size={13} />}
            {data.previewUrl ? '替换图片' : '上传图片'}
          </button>
          {hasVoice && <button
            type="button"
            onClick={() => audioInput.current?.click()}
            disabled={uploading !== null}
          >
            {uploading === 'audio' ? <span className="sf-spin" /> : <IconPlay size={13} />}
            {data.audioUrl ? '替换配音' : '上传配音'}
          </button>}
          <input
            ref={imageInput}
            type="file"
            accept="image/*"
            aria-label="替换素材图片文件"
            hidden
            onChange={(event) => void upload(event.target.files?.[0], 'image')}
          />
          <input
            ref={audioInput}
            type="file"
            accept="audio/*"
            aria-label="替换素材配音文件"
            hidden
            onChange={(event) => void upload(event.target.files?.[0], 'audio')}
          />
        </div>
      ) : null}
      <div className="sf-project-asset-grid">
        <label>
          <span>名称</span>
          <input
            className="nodrag nowheel"
            aria-label="素材名称"
            maxLength={60}
            value={String(data.label || '')}
            onChange={(event) => editor.saveProjectAsset(id, { name: event.target.value })}
            onBlur={() => editor.flushProjectAsset(id)}
            onPointerDown={(event) => {
              event.stopPropagation()
              editor.selectNode(id)
            }}
            placeholder="素材名称"
          />
        </label>
        <label>
          <span>画面设定</span>
          <textarea
            className="nodrag nowheel"
            aria-label="素材描述"
            maxLength={2000}
            value={String(data.description || '')}
            onChange={(event) =>
              editor.saveProjectAsset(id, { description: event.target.value })
            }
            onBlur={() => editor.flushProjectAsset(id)}
            onPointerDown={(event) => {
              event.stopPropagation()
              editor.selectNode(id)
            }}
            placeholder="人物外貌、服装、场景或道具设定；工作台同步"
            rows={expanded ? 3 : 2}
          />
        </label>
      </div>
      {expanded ? (
        <div className="sf-project-asset-prompt">
          <div className="sf-project-asset-prompt-head">
            <span>{data.prompt_customized ? '自定义提示词' : '完整提示词'}</span>
            {data.prompt_customized && (
              <ResetAssetPrompt disabled={editor.generationBusy} onReset={() => {
                editor.saveProjectAsset(id, { prompt: '' })
                void editor.flushProjectAsset(id)
              }} />
            )}
          </div>
          <PromptTextarea
            id={id}
            data={data}
            editor={editor}
            ariaLabel="素材提示词"
            placeholder="需要覆盖自动生成的提示词时再修改"
            onBlur={() => editor.flushProjectAsset(id)}
          />
        </div>
      ) : null}
      {expanded && hasVoice ? (
        <label className="sf-project-asset-audio-text">
          <span>配音文案</span>
          <textarea
            className="nodrag nowheel"
            aria-label="素材配音文案"
            maxLength={600}
            value={String(data.audio_text || '')}
            onChange={(event) =>
              editor.saveProjectAsset(id, { audio_text: event.target.value })
            }
            onBlur={() => editor.flushProjectAsset(id)}
            onPointerDown={(event) => event.stopPropagation()}
            placeholder="留空则不生成配音"
            rows={2}
          />
        </label>
      ) : null}
    </div>
  )
}

/** 节点生成失败：直接在节点上说清原因，并给一个「重试」 */
/** 失败时间：今天只写「HH:MM」，更早的写「M月D日 HH:MM」 */
function failureTimeText(value?: string | null): string {
  if (!value) return ''
  const at = new Date(value)
  if (Number.isNaN(at.getTime())) return ''
  const hm = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`
  return at.toDateString() === new Date().toDateString() ? hm : `${at.getMonth() + 1}月${at.getDate()}日 ${hm}`
}

/* G2（11-25）：花钱任务重试前先确认（判定复用 lib/taskCost，确认框用 ask.confirm，danger 时默认焦点在「先不了」）。
   画布节点类型 → taskCost 的判定输入：出图、出视频、音频、ComfyUI 云机要确认；提示词、合成输出、注释、分组不调付费模型，直接重试；
   认不出的类型按 taskCost 的规矩一律先确认 */
function canvasNodeCostInput(nodeType: string | null | undefined): TaskCostInput {
  switch (nodeType) {
    case 'image_generation':
    case 'project_asset':
      return { domain: 'image', task_type: 'generate' }
    case 'video_generation':
      return { domain: 'video', task_type: 'generate' }
    case 'audio_generation':
      return { domain: 'audio', task_type: 'generate' }
    case 'comfyui':
      return { domain: 'comfyui', task_type: 'generate' }
    case 'output':
      return { domain: 'video', task_type: 'compose' }
    case 'prompt':
    case 'note':
    case 'group':
      return { domain: 'chat', task_type: 'generate' }
    default:
      return { domain: String(nodeType || ''), task_type: '' }
  }
}

/** 单个节点「重试」：要确认就给确认框参数；不花钱返回 null（直接重试） */
function canvasNodeRetryConfirm(nodeType: string | null | undefined, label: string): AskOpts | null {
  const base = retryConfirmOf(canvasNodeCostInput(nodeType), label)
  if (!base) return null
  /* 画布的音频节点是音乐 / 配音，taskCost 的「配音（TTS）模型」说法不全 */
  const what = nodeType === 'audio_generation' ? '音频（音乐 / 配音）模型' : taskRetryCost(canvasNodeCostInput(nodeType)).what
  return { ...base, body: `重试会再次调用${what}，可能产生费用，确定吗？`, danger: true }
}

/** 「重试失败项」：把要重跑的失败 / 被卡住的节点按类型数一数，写明几个出图、几个出视频；全都不花钱返回 null（不弹） */
function canvasRunRetryConfirm(types: Array<string | null | undefined>, sequence: string[] = []): AskOpts | null {
  let image = 0
  let video = 0
  let audio = 0
  let comfy = 0
  let other = 0
  let free = 0
  for (const type of types) {
    if (!taskRetryCost(canvasNodeCostInput(type)).costly) free += 1
    else if (type === 'image_generation' || type === 'project_asset') image += 1
    else if (type === 'video_generation') video += 1
    else if (type === 'audio_generation') audio += 1
    else if (type === 'comfyui') comfy += 1
    else other += 1
  }
  if (!(image + video + audio + comfy + other)) return null
  const parts = [
    image ? `${image} 个出图` : '',
    video ? `${video} 个出视频` : '',
    audio ? `${audio} 个音频（音乐 / 配音）` : '',
    comfy ? `${comfy} 个 ComfyUI 云机` : '',
    other ? `${other} 个其他会调用模型或云机的节点` : '',
  ].filter(Boolean)
  const total = types.length
  if (sequence.length) return {
    title: `继续逐镜生成 ${sequence.length} 镜？`,
    body: '按上次顺序从中断处继续，失败即停。' + parts.join('、') + '，可能产生费用。已完成的镜头不会重出。',
    content: <div className="sf-resume-sequence">{sequence.join(' → ')}</div>,
    okText: '继续生成', cancelText: '先不了', danger: true,
  }
  return {
    title: `重试失败项（${total}）？`,
    body:
      `将按画布最新内容重试 ${total} 个失败或被卡住的节点，其中${parts.join('、')}，会再次调用付费模型或云机，可能产生费用` +
      (free ? `；另外 ${free} 个不花钱` : '') +
      '。上次已经成功的结果会直接复用。确定吗？',
    okText: '确定重试',
    cancelText: '先不了',
    danger: true,
  }
}

function CanvasNodeFailure({ error, failedAt, taskId, busy, savingRetry, previous, onRetry }: {
  error: string
  failedAt?: string | null
  taskId?: string | null
  busy: boolean
  savingRetry: boolean
  previous: boolean
  onRetry: () => void
}) {
  const [details, setDetails] = useState(false)
  const toast = useToast()
  const explained = error ? explainFailure(error) : null
  const fix = explained?.fix?.kind === 'settings' ? explained.fix : null
  const failure = useTaskFailure(previous && !details ? null : taskId)
  const reason = fixEntryName(failure?.reason || explained?.text || '没有记录具体原因，可以到任务中心查看')
  const nextLine = fixEntryName(nextStepLine(failure?.nextStep))
  const when = failureTimeText(failedAt)
  const waiting = savingRetry ? '正在保存画布，修改内容后需重新确认' : '已有任务正在处理，请稍后再试'
  const retry = (
    <button type="button" className={fix ? 'sf-btn cv-node-fail-secondary' : 'sf-btn'} disabled={busy}
      title={busy ? waiting : '按当前设置重试'} onClick={() => { setDetails(false); onRetry() }}>
      重试
    </button>
  )
  const help = fix ? <button type="button" className="sf-btn" onClick={() => {
    setDetails(false)
    openSettings(fix.section)
  }}>{fix.label}</button> : !error && !failure ? (
    <button type="button" className="sf-btn cv-node-fail-secondary" onClick={() => {
      setDetails(false)
      window.dispatchEvent(new CustomEvent(TASK_CENTER_EVENT, { detail: { tab: 'failed' } }))
    }}>查看失败原因</button>
  ) : null
  const more = <button type="button" className="cv-node-fail-more" aria-label="查看失败详情" aria-haspopup="dialog"
    title={[reason, nextLine].filter(Boolean).join('\n')} onClick={() => setDetails(true)}>
    {previous ? '生成失败 · 旧结果' : '详情'} <IconChevron size={12} />
  </button>
  return (
    <div className={`cv-node-fail nodrag${previous ? ' has-previous' : ''}`} role="alert"
      onPointerDown={event => event.stopPropagation()} onClick={event => event.stopPropagation()}
      onDoubleClick={event => event.stopPropagation()}>
      {previous ? more : <>
        <div className="cv-node-fail-head"><b>生成失败{when && <small className="cv-node-fail-time">{when}</small>}</b>{more}</div>
        <p title={reason}>{reason}</p>
        {busy ? <p className="cv-node-fail-why" role="status">{waiting}</p> : null}
        <div className="cv-node-fail-actions">{help}{retry}</div>
      </>}
      {details && createPortal(
        <Modal open title="生成失败详情" width={510} onClose={() => setDetails(false)}
          footer={<div className="cv-failure-actions">
            {help}
            {retry}
            <button type="button" className="sf-btn primary" onClick={() => setDetails(false)}>返回画布</button>
          </div>}>
          <div className="cv-failure-details">
            {previous && <strong>本次生成失败，画布仍显示之前的结果。</strong>}
            <p>{reason}{when && <small>（{when}）</small>}</p>
            {nextLine && <p>{nextLine}</p>}
            {busy && <p role="status">{waiting}</p>}
            {taskId && <div className="cv-failure-task">任务编号 <code>{taskId}</code>
              <button type="button" className="sf-btn" aria-label="复制任务编号" onClick={async () => {
                if (await copyTextSafe(taskId)) toast.ok('已复制任务编号')
                else toast.warn('请选中任务编号手动复制')
              }}>复制</button>
            </div>}
            {error && error !== reason && <details><summary>原始报错</summary><p>{error}</p></details>}
          </div>
        </Modal>, document.body)}
    </div>
  )
}

/* ---------- 11-24 照 SHUO：注释节点 ----------
 * 只放说明、备注、待办：没有连接口、不参与生成，「整理」时也不挪动。
 * 双击正文编辑（失焦保存）；选中时下方出现工具条：字号、文字颜色、背景色。
 */
const NOTE_TEXT_COLORS: Array<[string, string]> = [
  ['#ececf1', '白色'], ['#ff6b6b', '红色'], ['#ffa94d', '橙色'], ['#ffd43b', '黄色'], ['#69db7c', '绿色'],
  ['#4dabf7', '蓝色'], ['#b197fc', '紫色'], ['#66d9e8', '青色'], ['#f783ac', '粉色'], ['#9a9aa4', '灰色'],
]
const NOTE_BG_COLORS: Array<[string, string]> = [
  ['', '默认底色'], ['#4a2323', '红色背景'], ['#4a3520', '橙色背景'], ['#4a4320', '黄色背景'], ['#23402a', '绿色背景'],
  ['#1f3550', '蓝色背景'], ['#33264f', '紫色背景'], ['#1f4247', '青色背景'], ['transparent', '无背景'],
]
const NOTE_FONT_MIN = 11
const NOTE_FONT_MAX = 40

// 全屏编辑和原地注释平时等完成或失焦才写回。刷新、切到后台或移交编辑权时，
// 让画布在生成本地快照前也能取到仍在输入框里的最后一版。
function usePendingCanvasText(changed: boolean, commit: () => void) {
  const { pendingPrompts } = useCanvasEditor()
  useLayoutEffect(() => {
    if (!changed) return
    pendingPrompts.add(commit)
    return () => { pendingPrompts.delete(commit) }
  }, [changed, commit, pendingPrompts])
}

function CanvasNoteCard({ id, data, selected = false }: { id: string; data: FlowData; selected?: boolean }) {
  const editor = useCanvasEditor()
  const text = String(data.note_text ?? '')
  const fontSize = Math.min(NOTE_FONT_MAX, Math.max(NOTE_FONT_MIN, Number(data.note_font_size) || 15))
  const color = String(data.note_color || '#ececf1')
  const background = String(data.note_bg || '')
  const width = Math.max(160, Number(data.width) || 260)
  const maxHeight = Number(data.height) - 22
  const [fullscreen, setFullscreen] = useState(false)
  const body = useRef<HTMLDivElement>(null)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(text)
  useEffect(() => {
    if (!editing) setDraft(text)
  }, [editing, text])
  useEffect(() => {
    if (!selected) setEditing(false)
  }, [selected])
  const commit = () => {
    if (draft !== text) editor.updateNode(id, { note_text: draft })
  }
  usePendingCanvasText(editing && draft !== text, commit)
  const stop = (event: { stopPropagation: () => void }) => event.stopPropagation()
  return (
    <div
      className={`sf-node-card sf-node-note${selected ? ' selected' : ''}${editing ? ' editing' : ''}`}
      data-node-id={id}
      data-node-selected={selected ? 'true' : 'false'}
      style={{ width, ...(background ? { '--note-bg': background } : {}) } as CSSProperties}
    >
      {editing ? (
        <textarea
          className="sf-note-text nodrag nowheel"
          autoFocus
          value={draft}
          placeholder="写下说明、备注或待办…"
          style={{ fontSize, color }}
          onPointerDown={stop}
          onChange={(event) => setDraft(event.currentTarget.value)}
          onBlur={() => {
            commit()
            setEditing(false)
          }}
          onKeyDown={(event) => {
            event.stopPropagation()
            if (event.key === 'Escape') event.currentTarget.blur()
          }}
        />
      ) : (
        <div
          className={maxHeight > 0 ? 'sf-note-text nowheel' : 'sf-note-text'}
          ref={body}
          style={{ fontSize, color, ...(maxHeight > 0 ? { maxHeight, overflowY: 'auto' } : {}) }}
          title="双击编辑"
          onDoubleClick={(event) => {
            event.stopPropagation()
            const scale = Number(getComputedStyle(event.currentTarget).getPropertyValue('--canvas-inverse-scale')) || 1
            if (fontSize / scale < 12 || event.currentTarget.scrollHeight > event.currentTarget.clientHeight) setFullscreen(true)
            else setEditing(true)
          }}
        >
          {text || <span className="sf-note-empty">双击输入说明、备注或待办</span>}
        </div>
      )}
      {selected ? (
        <div
          className="sf-note-toolbar nodrag"
          data-canvas-no-drag
          role="toolbar"
          aria-label="注释样式"
          onPointerDown={stop}
          onDoubleClick={stop}
        >
          <button type="button" title="放大注释" aria-label="放大注释" onClick={() => setFullscreen(true)}>
            <Maximize2 size={14} />
          </button>
          <button
            type="button"
            title="减小字号"
            aria-label="减小字号"
            disabled={fontSize <= NOTE_FONT_MIN}
            onClick={() => editor.updateNode(id, { note_font_size: Math.max(NOTE_FONT_MIN, fontSize - 2) })}
          >
            A−
          </button>
          <span className="sf-note-size" aria-label="字号">{fontSize}</span>
          <button
            type="button"
            title="增大字号"
            aria-label="增大字号"
            disabled={fontSize >= NOTE_FONT_MAX}
            onClick={() => editor.updateNode(id, { note_font_size: Math.min(NOTE_FONT_MAX, fontSize + 2) })}
          >
            A+
          </button>
          <span className="sf-note-sep" />
          {NOTE_TEXT_COLORS.map(([value, label]) => (
            <button
              key={value}
              type="button"
              className={`sf-note-swatch${value === color ? ' on' : ''}`}
              title={`${label}文字`}
              aria-label={`${label}文字`}
              aria-pressed={value === color}
              style={{ '--swatch': value } as CSSProperties}
              onClick={() => editor.updateNode(id, { note_color: value })}
            />
          ))}
          <span className="sf-note-sep" />
          {NOTE_BG_COLORS.map(([value, label]) => (
            <button
              key={value || 'default'}
              type="button"
              className={`sf-note-swatch is-bg${value === background ? ' on' : ''}${value === 'transparent' ? ' is-clear' : ''}${!value ? ' is-default' : ''}`}
              title={label}
              aria-label={label}
              aria-pressed={value === background}
              style={value && value !== 'transparent' ? ({ '--swatch': value } as CSSProperties) : undefined}
              onClick={() => editor.updateNode(id, { note_bg: value })}
            />
          ))}
        </div>
      ) : null}
      {fullscreen && createPortal(
        <TextNodeFullscreen plain title={data.label || '注释'} value={text} inline={body.current}
          onSave={note_text => editor.updateNode(id, { note_text })} onClose={() => setFullscreen(false)} />,
        document.body,
      )}
    </div>
  )
}

/* ---------- 文本节点「全屏显示」：大编辑框 + 格式按钮（写成 Markdown 标记）+ 右侧预览 ---------- */
type TextFormat = 'h1' | 'h2' | 'h3' | 'p' | 'ul' | 'ol' | 'bold' | 'italic' | 'hr'
const TEXT_LINE_PREFIX = /^(#{1,3}\s+|[-*]\s+|\d+[.)]\s+)/

function applyTextFormat(text: string, start: number, end: number, kind: TextFormat) {
  if (kind === 'bold' || kind === 'italic') {
    const mark = kind === 'bold' ? '**' : '*'
    const inner = text.slice(start, end) || (kind === 'bold' ? '粗体' : '斜体')
    const next = text.slice(0, start) + mark + inner + mark + text.slice(end)
    return { text: next, start: start + mark.length, end: start + mark.length + inner.length }
  }
  const lineStart = text.lastIndexOf('\n', Math.max(0, start - 1)) + (start > 0 ? 1 : 0)
  const fixedStart = start === 0 ? 0 : lineStart
  let lineEnd = text.indexOf('\n', end)
  if (lineEnd < 0) lineEnd = text.length
  if (kind === 'hr') {
    const insert = (lineEnd > 0 ? '\n' : '') + '---\n'
    const next = text.slice(0, lineEnd) + insert + text.slice(lineEnd).replace(/^\n/, '')
    const caret = lineEnd + insert.length
    return { text: next, start: caret, end: caret }
  }
  const lines = text.slice(fixedStart, lineEnd).split('\n')
  const prefixOf = (index: number) =>
    kind === 'h1' ? '# ' : kind === 'h2' ? '## ' : kind === 'h3' ? '### ' : kind === 'ul' ? '- ' : kind === 'ol' ? `${index + 1}. ` : ''
  const already = kind !== 'p' && lines.every((line, index) => line.startsWith(prefixOf(index)) && line.trim())
  const formatted = lines.map((line, index) => {
    const bare = line.replace(TEXT_LINE_PREFIX, '')
    if (already || kind === 'p' || !bare.trim()) return bare
    return prefixOf(index) + bare
  }).join('\n')
  const next = text.slice(0, fixedStart) + formatted + text.slice(lineEnd)
  return { text: next, start: fixedStart, end: fixedStart + formatted.length }
}

function renderTextPreview(source: string): string {
  const escape = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const inline = (value: string) => escape(value)
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
  const out: string[] = []
  let list: 'ul' | 'ol' | '' = ''
  const closeList = () => { if (list) { out.push(`</${list}>`); list = '' } }
  for (const line of source.split('\n')) {
    let match: RegExpMatchArray | null
    if ((match = line.match(/^(#{1,3})\s+(.*)$/))) {
      closeList(); out.push(`<h${match[1].length}>${inline(match[2])}</h${match[1].length}>`)
    } else if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
      closeList(); out.push('<hr />')
    } else if ((match = line.match(/^[-*]\s+(.*)$/))) {
      if (list !== 'ul') { closeList(); out.push('<ul>'); list = 'ul' }
      out.push(`<li>${inline(match[1])}</li>`)
    } else if ((match = line.match(/^\d+[.)]\s+(.*)$/))) {
      if (list !== 'ol') { closeList(); out.push('<ol>'); list = 'ol' }
      out.push(`<li>${inline(match[1])}</li>`)
    } else if (line.trim()) {
      closeList(); out.push(`<p>${inline(line)}</p>`)
    } else {
      closeList()
    }
  }
  closeList()
  return out.join('')
}

/** 直接改文本（清除空行 / 全屏编辑）：没经过 AI 优化时原文跟着一起改，不出现「恢复原文」 */
function textNodePatch(data: FlowData, next: string): Partial<FlowData> {
  return !data.source_prompt || data.source_prompt === data.prompt
    ? { prompt: next, source_prompt: next, optimization_status: 'original' }
    : { prompt: next }
}

function textScrollProgress(element: HTMLElement) {
  return element.scrollTop / Math.max(1, element.scrollHeight - element.clientHeight)
}

function TextNodeFullscreen({ title, value, inline, onSave, onClose, plain = false }: {
  title: string
  plain?: boolean
  value: string
  inline: HTMLElement | null
  onSave: (text: string) => void
  onClose: () => void
}) {
  const [draft, setDraft] = useState(value)
  const draftRef = useRef(value)
  const inputRef = useRef<HTMLTextAreaElement | null>(null)
  const previewRef = useRef<HTMLDivElement>(null)
  const [previewing, setPreviewing] = useState(false)
  const syncPreview = () => {
    const input = inputRef.current
    const preview = previewRef.current
    if (input && preview) preview.scrollTop = textScrollProgress(input) * (preview.scrollHeight - preview.clientHeight)
  }
  useLayoutEffect(() => {
    const input = inputRef.current
    if (!input) return
    input.focus({ preventScroll: true })
    if (inline instanceof HTMLTextAreaElement && !inline.readOnly) {
      input.setSelectionRange(inline.selectionStart, inline.selectionEnd, inline.selectionDirection)
    }
    if (inline) input.scrollTop = textScrollProgress(inline) * (input.scrollHeight - input.clientHeight)
  }, [inline])
  useLayoutEffect(syncPreview, [draft, previewing])
  draftRef.current = draft
  const saveDraft = useCallback(() => {
    if (draftRef.current !== value) onSave(draftRef.current)
  }, [onSave, value])
  usePendingCanvasText(draft !== value, saveDraft)
  const finish = useCallback(() => {
    const input = inputRef.current
    if (input && inline) {
      const progress = textScrollProgress(input)
      const { selectionStart, selectionEnd, selectionDirection } = input
      window.requestAnimationFrame(() => {
        if (!inline.isConnected) return
        if (inline instanceof HTMLTextAreaElement && !inline.readOnly) {
          inline.focus({ preventScroll: true })
          inline.setSelectionRange(selectionStart, selectionEnd, selectionDirection)
        }
        inline.scrollTop = progress * (inline.scrollHeight - inline.clientHeight)
      })
    }
    saveDraft()
    onClose()
  }, [inline, onClose, saveDraft])
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return
      if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 's') {
        event.preventDefault()
        event.stopPropagation()
        if (!event.repeat) saveDraft()
      } else if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        finish()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [finish, saveDraft])
  const format = (kind: TextFormat) => {
    const input = inputRef.current
    if (!input) return
    const result = applyTextFormat(draftRef.current, input.selectionStart, input.selectionEnd, kind)
    setDraft(result.text)
    window.requestAnimationFrame(() => {
      input.focus()
      input.setSelectionRange(result.start, result.end)
    })
  }
  const buttons: Array<[TextFormat, string, ReactNode]> = [
    ['h1', '一级标题', <LcH1 size={16} />],
    ['h2', '二级标题', <LcH2 size={16} />],
    ['h3', '三级标题', <LcH3 size={16} />],
    ['p', '正文', <LcPilcrow size={16} />],
    ['bold', '加粗', <LcBold size={16} />],
    ['italic', '斜体', <LcItalic size={16} />],
    ['ul', '无序列表', <LcList size={16} />],
    ['ol', '有序列表', <LcListOrdered size={16} />],
    ['hr', '分割线', <LcMinus size={16} />],
  ]
  return (
    <div className="sf-mask sf-text-full-mask" onPointerDown={(event) => {
      // 弹窗通过 portal 挂载，阻止画布截走按钮点击和文本框选。
      event.stopPropagation()
      if (event.target === event.currentTarget) finish()
    }} onDoubleClick={event => event.stopPropagation()}>
      <div className={`sf-text-full${previewing ? ' is-previewing' : ''}`} role="dialog" aria-label={`全屏编辑：${title}`}>
        <header className="sf-text-full-head">
          <b>{title}</b>
          {!plain && <div className="sf-text-full-tools" role="toolbar" aria-label="文本格式">
            {buttons.map(([kind, label, icon]) => (
              <button key={kind} type="button" title={label} aria-label={label}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => format(kind)}>
                {icon}
              </button>
            ))}
          </div>}
          <span className="sf-text-full-count">{draft.trim().length} 字</span>
          {!plain && <button type="button" className="sf-text-full-switch" onClick={() => {
            setPreviewing(!previewing)
            if (previewing) window.requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }))
          }}>{previewing ? '编辑' : '预览'}</button>}
          <button type="button" className="sf-text-full-close" title="完成（Esc）" aria-label="完成" onClick={finish}>
            <LcClose size={18} /><span>完成</span>
          </button>
        </header>
        <div className="sf-text-full-body">
          <textarea
            ref={inputRef}
            className="sf-text-full-input"
            aria-label={plain ? '编辑注释' : '编辑正文'}
            value={draft}
            spellCheck={false}
            placeholder={plain ? '写下说明、备注或待办…' : '输入文本，可用上方按钮设置标题、加粗、列表'}
            onScroll={syncPreview}
            onChange={(event) => setDraft(event.target.value)}
          />
          {!plain && <div className="sf-text-full-preview" ref={previewRef} aria-label="正文预览"
            dangerouslySetInnerHTML={{ __html: renderTextPreview(draft) || '<p class="is-empty">预览</p>' }} />}
        </div>
      </div>
    </div>
  )
}

const GROUP_COLORS: Array<[string, string]> = [
  ['', '默认'], ['#ef4444', '红'], ['#f97316', '橙'], ['#eab308', '黄'], ['#22c55e', '绿'],
  ['#06b6d4', '青'], ['#3b82f6', '蓝'], ['#a855f7', '紫'], ['#ec4899', '粉'],
]

/** 第一次打开画布的两步引导（照 SHUO）：① 选模型服务 ② 点节点开始创作。看完记在本机，不再出现 */
function CanvasGuide({ onDone }: { onDone: () => void }) {
  const [step, setStep] = useState(0)
  const findTarget = (index: number): HTMLElement | null => {
    if (index === 0) {
      return [...document.querySelectorAll<HTMLElement>('header button')].find((button) => button.innerText.includes('模型服务')) || null
    }
    return document.querySelector<HTMLElement>('[role="toolbar"][aria-label="创作工具"] button')
  }
  useEffect(() => {
    const element = findTarget(step)
    element?.classList.add('sf-guide-focus')
    return () => element?.classList.remove('sf-guide-focus')
  }, [step])
  const steps = [
    { title: '先选好生成模型', body: '在右上角「模型服务」中设置文本、图片和视频模型。' },
    { title: '点节点开始创作', body: '双击画布空白处，或点「＋」添加节点。选中节点后在下方写描述，再点生成。' },
  ]
  const current = steps[step]
  return (
    <div className={`sf-canvas-guide is-step-${step}`} aria-live="polite" data-canvas-no-drag data-canvas-no-zoom>
      <div className="sf-canvas-guide-step">{step + 1} / {steps.length}</div>
      <b>{current.title}</b>
      <p>{current.body}</p>
      <div className="sf-canvas-guide-actions">
        <button type="button" className="sf-canvas-guide-skip" onClick={onDone}>跳过</button>
        {step === 0 ? (
          <>
            <button type="button" onClick={() => { findTarget(0)?.click(); setStep(1) }}>去选模型</button>
            <button type="button" className="primary" onClick={() => setStep(1)}>下一步</button>
          </>
        ) : (
          <button type="button" className="primary" onClick={onDone}>知道了</button>
        )}
      </div>
    </div>
  )
}

const CanvasNodeCard = memo(function CanvasNodeCard({
  id,
  data,
  selected = false,
  dragging = false,
  canvasInteracting = false,
  videoPreviewLocked = false,
  generationBusy = false,
  optimizing = false,
  candidate: candidateProp = null,
  referenceAssets: referenceAssetsProp = EMPTY_ASSETS,
  modelRevision = 0,
  workflows,
  workflowStatus,
  promptRevision = 0,
}: {
  id: string
  data: FlowData
  selected?: boolean
  dragging?: boolean
  canvasInteracting?: boolean
  videoPreviewLocked?: boolean
  generationBusy?: boolean
  optimizing?: boolean
  candidate?: PromptCandidate | null
  referenceAssets?: Asset[]
  modelRevision?: number
  workflows?: ComfyWorkflowOption[]
  workflowStatus?: 'loading' | 'ready' | 'error'
  promptRevision?: number
}) {
  const editor = useCanvasEditor()
  const toast = useToast()
  /* 本机没有 ffmpeg 时，倒放 / 剪辑 / 提取音频 / 截帧提前灰掉并写明原因（以 /tasks/_/capabilities 为准；接口没有时照常可点） */
  const caps = useCapabilities()
  const ffTrim = ffmpegBlockReason(caps, 'trim')
  const ffFrame = ffmpegBlockReason(caps, 'frame')
  const cardRef = useRef<HTMLDivElement | null>(null)
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const videoPausedByUser = useRef(false)
  const hoveredRef = useRef(false)
  const [capturing, setCapturing] = useState(false)
  const [muted, setMuted] = useState(false)
  const [volume, setVolume] = useState(1)
  const [mediaTime, setMediaTime] = useState(0)
  const [mediaDuration, setMediaDuration] = useState(0)
  const [mediaPlaying, setMediaPlaying] = useState(false)
  const [previewPlayback, setPreviewPlayback] = useState<'ready' | 'loading' | 'failed'>('ready')
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const [audioPlaying, setAudioPlaying] = useState(false)
  const [audioTime, setAudioTime] = useState(0)
  const [audioDuration, setAudioDuration] = useState(0)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [modelState, setModelState] = useState<ModelReadiness>('loading')
  const [videoSpecs, setVideoSpecs] = useState<Record<string, string[] | number[]>>({})
  const modelPickerRef = useRef<HTMLDivElement | null>(null)
  const [englishWorkflow, setEnglishWorkflow] = useState<string>()
  const [quickSettings, setQuickSettings] = useState<'format' | 'timing' | null>(null)
  const [referenceUploading, setReferenceUploading] = useState(false)
  const [sourceVideoUploading, setSourceVideoUploading] = useState(false)
  const [videoEngaged, setVideoEngaged] = useState(false)
  const [frozenFrame, setFrozenFrame] = useState('')
  const frozenFrameRef = useRef('')
  const [posterFailed, setPosterFailed] = useState(false)
  const [posterLoaded, setPosterLoaded] = useState(false)
  const referenceInputRef = useRef<HTMLInputElement | null>(null)
  const frameInputRef = useRef<HTMLInputElement>(null)
  /* 右上角「上传」替换图片：进度和失败原因由画布通过事件推过来 */
  const replaceInputRef = useRef<HTMLInputElement | null>(null)
  const [replaceState, setReplaceState] = useState<{ percent: number | null; error?: string }>({ percent: null })
  useEffect(() => {
    let errorTimer: number | null = null
    const onProgress = (event: Event) => {
      const detail = (event as CustomEvent<{ id: string; percent: number | null; error?: string }>).detail
      if (!detail || detail.id !== id) return
      if (errorTimer) window.clearTimeout(errorTimer)
      setReplaceState({ percent: detail.percent, error: detail.error })
      if (detail.error) errorTimer = window.setTimeout(() => setReplaceState({ percent: null }), 6000)
    }
    window.addEventListener(CANVAS_NODE_UPLOAD_EVENT, onProgress)
    return () => {
      window.removeEventListener(CANVAS_NODE_UPLOAD_EVENT, onProgress)
      if (errorTimer) window.clearTimeout(errorTimer)
    }
  }, [id])
  const composerPromptRef = useRef<PromptTextareaHandle | null>(null)
  const [promptResize, setPromptResize] = useState<{ width: number; height: number } | null>(null)
  /** 文本节点「全屏显示」 */
  const [textFullscreen, setTextFullscreen] = useState(false)
  /* 节点下方提示词框拖动调高：拖动中只改本地，松手写进节点 composer_height */
  const [composerResize, setComposerResize] = useState<number | null>(null)
  const composerResizeRef = useRef<{ pointerId: number; y: number; height: number; scale: number } | null>(null)
  const composerHeight = composerResize ?? (Number(data.composer_height) || 0)
  const composerResized = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const start = composerResizeRef.current
    if (!start || start.pointerId !== event.pointerId) return null
    return Math.round(Math.max(48, Math.min(520, start.height + (event.clientY - start.y) / (start.scale || 1))))
  }
  const promptResizeRef = useRef<{
    pointerId: number; x: number; y: number; width: number; height: number; scale: number
  } | null>(null)
  const promptWidth = Math.max(232, Math.min(960, Number(data.width) || 320))
  const promptHeight = Math.max(184, Math.min(1000, Number(data.height) || 240))
  const promptSize = promptResize || { width: promptWidth, height: promptHeight }

  function resizedPrompt(event: ReactPointerEvent<HTMLButtonElement>) {
    const start = promptResizeRef.current
    if (!start || start.pointerId !== event.pointerId) return null
    return {
      width: Math.round(Math.max(232, Math.min(960, start.width + (event.clientX - start.x) / start.scale))),
      height: Math.round(Math.max(184, Math.min(1000, start.height + (event.clientY - start.y) / start.scale))),
    }
  }
  // Decode one high-resolution preview only when the user is inspecting that node.
  const previewThumbWidth = selected ? 960 : 640

  useEffect(() => {
    if (!settingsOpen && !quickSettings) return

    function closeOnOutsidePointer(event: PointerEvent) {
      const target = event.target
      if (
        target instanceof Element &&
        target.closest(
          '.sf-node-settings-popover, .sf-node-composer-param, .sf-node-composer-settings-toggle',
        )
      ) {
        return
      }
      setSettingsOpen(false)
      setQuickSettings(null)
    }

    function closeOnEscape(event: KeyboardEvent) {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      setSettingsOpen(false)
      setQuickSettings(null)
    }

    document.addEventListener('pointerdown', closeOnOutsidePointer, true)
    document.addEventListener('keydown', closeOnEscape, true)
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsidePointer, true)
      document.removeEventListener('keydown', closeOnEscape, true)
    }
  }, [quickSettings, settingsOpen])
  const isGroup = data.nodeType === 'group'
  const isProjectAsset = data.nodeType === 'project_asset'
  const isLocalAsset = isProjectAsset && !data.project_asset_id
  const isWorkspaceProjection = Boolean(data.workspace_id)
  const storedStatus = data.status || data.run_state?.status || 'idle'
  const status =
    isProjectAsset && !data.run_state && RUN_ACTIVE.has(storedStatus) ? 'idle' : storedStatus
  const dynamic = isCanvasNodeAnimating(status) ||
    ((isProjectAsset || isWorkspaceProjection) && status === 'queued' && Boolean(data.run_state?.task_id))
  const waitingForRun = !isProjectAsset && !isWorkspaceProjection && Boolean(data.run_state?.run_id) &&
    (status === 'pending' || status === 'queued')
  /* 生成刚结束：卡片外圈短暂亮一下（只动 opacity），告诉用户「这个好了」 */
  const wasDynamicRef = useRef(dynamic)
  const [justDone, setJustDone] = useState(false)
  /* 视频节点工具条「更多」下拉的触发按钮（null = 关闭）；取消选中时自动关 */
  const [videoMoreAnchor, setVideoMoreAnchor] = useState<HTMLElement | null>(null)
  useEffect(() => {
    if (!selected) setVideoMoreAnchor(null)
  }, [selected])
  useEffect(() => {
    const was = wasDynamicRef.current
    wasDynamicRef.current = dynamic
    if (was && !dynamic && status === 'succeeded') setJustDone(true)
  }, [dynamic, status])
  useEffect(() => {
    if (!justDone) return
    const timer = window.setTimeout(() => setJustDone(false), 1500)
    return () => window.clearTimeout(timer)
  }, [justDone])
  const showEditor = selected && !dragging
  const [dockTextOutputs, setDockTextOutputs] = useState(false)
  /* 卡片单击选中、双击编辑，空卡也可从快捷操作进入编辑。 */
  const [editStart, setEditStart] = useState<{ point?: { x: number; y: number }; sourceOffset?: number } | null>(null)
  const textEditing = editStart !== null
  const promptEditorRef = useRef<HTMLDivElement | null>(null)
  const promptEmpty = !String(data.prompt || '').trim()
  const promptEditable = textEditing || !!data.workspace_script
  useEffect(() => {
    if (!selected) setEditStart(null)
  }, [selected])
  const enterTextEdit = (point?: { x: number; y: number }) => {
    if (promptEditable) return
    // 预览切换到源码后行高和换行都会变，先按预览里的文本位置还原源码偏移。
    const preview = promptEditorRef.current?.querySelector('.sf-text-md-preview')
    const hit = point && preview && document.caretPositionFromPoint?.(point.x, point.y)
    let sourceOffset: number | undefined
    if (hit) {
      const blocks = Array.from(preview.querySelectorAll('h1,h2,h3,p,li,hr'))
      const row = blocks.findIndex(block => block.contains(hit.offsetNode))
      const line = [...promptSource.replace(/\r\n/g, '\n').matchAll(/^.*\S.*$/gm)][row]
      if (line) {
        let start = line.index + (line[0].match(/^(?:#{1,3}|[-*]|\d+[.)])\s+/)?.[0].length || 0)
        for (const part of blocks[row].childNodes) {
          const marks = part.nodeName === 'STRONG' ? 2 : part.nodeName === 'EM' ? 1 : 0
          if (part.contains(hit.offsetNode)) {
            sourceOffset = start + marks + hit.offset
            break
          }
          start += (part.textContent?.length || 0) + marks * 2
        }
      }
    }
    if (!selected) editor.selectNode(id)
    setEditStart({ point, sourceOffset })
  }
  // 编辑器挂载时就定位光标，避免下一帧覆盖用户刚做的全选或点击。
  useLayoutEffect(() => {
    if (!editStart) return
    const target = promptEditorRef.current?.querySelector<HTMLElement>('[contenteditable="true"], textarea:not([readonly])')
    if (!target) return
    const { point, sourceOffset } = editStart
    const caret = point && document.caretPositionFromPoint?.(point.x, point.y)
    if (target instanceof HTMLTextAreaElement) {
      const offset = sourceOffset ?? (caret?.offsetNode === target ? caret.offset : target.value.length)
      target.setSelectionRange(offset, offset)
      target.focus()
      return
    }
    target.focus({ preventScroll: true })
    const selection = window.getSelection()
    const chip = caret?.offsetNode.parentElement?.closest('[data-prompt-reference]')
    if (chip?.parentNode === target) {
      selection?.collapse(target, [...target.childNodes].indexOf(chip) + 1)
    } else if (caret && target.contains(caret.offsetNode)) {
      selection?.collapse(caret.offsetNode, caret.offset)
    } else {
      selection?.collapse(target, target.childNodes.length)
    }
  }, [editStart])
  const clipVideo = data.nodeType === 'video_generation' && isClipVideo(data)
  const [expandedOverride, setTextExpanded] = useState<boolean | null>(null)
  const textExpanded = expandedOverride ?? clipVideo
  const expandedTargets = textExpanded && selected && data.nodeType === 'prompt'
    ? editor.downstream.map(item => `[data-canvas-node-id="${CSS.escape(item.id)}"]`).join(',')
    : ''
  useEffect(() => {
    if (!showEditor) setTextExpanded(null)
  }, [showEditor])
  const referenceAssets = referenceAssetsProp
  const isV2V = nodeUsesV2VWorkflow(data, editor.comfyWorkflows)
  const t8 = isChenyuT8(generationPickerValue(data))
  const isCharacterSwap = editor.comfyWorkflows.find((workflow) => workflow.id === data.workflow_id)?.operation === 'character_swap'
  useLayoutEffect(() => {
    if (!selected) return
    const card = cardRef.current
    const canvas = card?.closest<HTMLElement>('.beef-canvas')
    const composer = card?.querySelector<HTMLElement>('.sf-node-composer')
    if (!card || !canvas || !composer) return
    // 横屏下编辑器本身可滚动，参数面板用顶层显示，避免被编辑器截断。
    const panel = composer.querySelector<HTMLElement>('.sf-node-settings-popover')
    if (panel?.showPopover) {
      panel.popover = 'manual'
      panel.showPopover()
    }
    const tools = canvas.closest('.sf-graph-stage')?.querySelector<HTMLElement>('.sh-left-tools')
    // 优先放在节点下方。下方放不下且上方有空间时避开预览和节点工具栏。
    const placeComposer = () => {
      composer.style.translate = ''
      const bounds = canvas.getBoundingClientRect()
      const leftInset = tools && tools.offsetHeight > tools.offsetWidth
        ? tools.offsetLeft + tools.offsetWidth + 12 : 16
      const anchor = (card.querySelector('.sf-node-preview, .sf-node-placeholder') || card).getBoundingClientRect()
      const inverseScale = Number(getComputedStyle(card).getPropertyValue('--canvas-inverse-scale')) || 1
      const inView = anchor.right > bounds.left && anchor.left < bounds.right && anchor.bottom > bounds.top && anchor.top < bounds.bottom
      const own = card.closest<HTMLElement>('[data-canvas-node-id]')
      const toolbar = own?.querySelector<HTMLElement>('.cv-tb:not(.cv-tb-measure), .sh-node-toolbar')?.getBoundingClientRect()
      const topEdge = Math.min(anchor.top, toolbar?.top ?? anchor.top)
      let right = bounds.right - 16
      const textEditor = composer.classList.contains('sf-text-composer')
      if (textEditor) {
        const room = Math.max(bounds.bottom - 70 - anchor.bottom, topEdge - bounds.top - 62) - 12
        composer.style.setProperty('--sf-text-room', Math.floor(room) + 'px')
        // 展开对照时，右侧已有相连的卡片就优先利用左边的空白。
        if (expandedTargets && inView) {
          for (const target of canvas.querySelectorAll(expandedTargets)) {
            const edge = target.getBoundingClientRect().left - 42
            if (edge > anchor.right && edge - bounds.left - leftInset >= 560) right = Math.min(right, edge)
          }
        }
      }
      // 横屏同时保留图片或视频预览和提示词，避免展开节点栏后编辑器盖住整张图。
      const mediaEditor = card.matches('.sf-node-video_generation, .sf-node-image_generation') ||
        Boolean(card.querySelector('.sh-video-toolbar, .cv-tb'))
      const side = bounds.height < 460 && bounds.width - leftInset >= (textEditor ? 448 : mediaEditor ? 464 : 580)
      if (side) composer.dataset.side = mediaEditor && bounds.width <= 760 ? 'compact' : ''
      else composer.removeAttribute('data-side')
      const sideWidth = textEditor ? Math.max(272, bounds.width * 0.48) : Math.max(mediaEditor ? 280 : 370, bounds.width * 0.54)
      const preferredWidth = side ? Math.min(480, sideWidth) : textExpanded ? 820 : 560
      composer.style.width = `${Math.max(160, Math.min(preferredWidth, right - bounds.left - leftInset))}px`
      const base = composer.getBoundingClientRect()
      const centerX = side ? (mediaEditor && inView ? right - base.width : anchor.right + 26)
        : anchor.left + (anchor.width - base.width) / 2
      const left = inView ? Math.max(bounds.left + leftInset, Math.min(centerX, right - base.width)) : centerX
      const below = bounds.bottom - base.height - 70
      const above = topEdge - base.height - 12
      // 在聚焦前就为输入框预留空间，避免展开到一半突然翻到节点另一侧。
      const prompt = !side && !textExpanded && !composer.matches('.sf-text-composer, .has-custom-height')
        ? composer.querySelector<HTMLElement>('.sf-node-prompt-shell :is(.sf-node-prompt-input, .sf-node-prompt-rich)') : null
      const promptHeight = prompt?.getBoundingClientRect().height || 0
      const lowerRoom = Math.floor(below - base.top + promptHeight)
      const upperRoom = Math.floor(above - bounds.top - 62 + promptHeight)
      const preferAbove = !!prompt && lowerRoom < 74 && upperRoom >= 74
      const room = preferAbove ? upperRoom : lowerRoom
      if (prompt && room >= 74 && room < 110) composer.style.setProperty('--sf-prompt-room', room + 'px')
      else composer.style.removeProperty('--sf-prompt-room')
      const top = !inView ? base.top
        : side ? Math.max(bounds.top + 58, bounds.top + (bounds.height - base.height) / 2)
        : (preferAbove || below < anchor.bottom) && above >= bounds.top + 62 ? above
        : Math.max(bounds.top + 62, Math.min(base.top, below))

      // 遮挡超过 8% 时让未聚焦的编辑器稍透明。达到阈值后不用再测量其余节点。
      const overlap = (rect: DOMRect) =>
        Math.max(0, Math.min(left + base.width, rect.right) - Math.max(left, rect.left)) *
        Math.max(0, Math.min(top + base.height, rect.bottom) - Math.max(top, rect.top))
      const limit = base.width * base.height * 0.08
      let covered = toolbar ? overlap(toolbar) : 0
      for (const element of canvas.querySelectorAll<HTMLElement>('[data-canvas-node-id]')) {
        if (covered > limit) break
        if (element === own || element.dataset.nodeKind === 'group') continue
        const rect = element.getBoundingClientRect()
        if (rect.right < left || rect.left > left + base.width || rect.bottom < top) continue
        covered += overlap(rect)
        const caption = element.querySelector(':scope > .beef-node-caption')
        if (caption) covered += overlap(caption.getBoundingClientRect())
      }
      if (covered > limit) composer.dataset.crowded = '1'
      else delete composer.dataset.crowded
      composer.style.translate = `${(left - base.left) * inverseScale}px ${(top - base.top) * inverseScale}px`
      if (panel?.popover) {
        const foot = panel.parentElement!.getBoundingClientRect()
        panel.style.maxHeight = Math.max(0, bounds.height - 24) + 'px'
        panel.style.maxWidth = Math.max(0, bounds.width - 24) + 'px'
        panel.style.left = Math.max(bounds.left + 12, Math.min(
          bounds.right - panel.offsetWidth - 12, foot.left + (foot.width - panel.offsetWidth) / 2,
        )) + 'px'
        panel.style.top = Math.max(bounds.top + 8, Math.min(bounds.bottom, foot.top) - panel.offsetHeight - 8) + 'px'
      }
    }
    const resize = () => {
      if (composer.classList.contains('sf-text-composer')) {
        // 触屏和小窗口中让拆镜、连接按钮跟随编辑器，避免随画布缩小到无法点按。
        setDockTextOutputs(canvas.clientWidth <= 760 || canvas.clientHeight < 460 || window.matchMedia('(pointer: coarse)').matches)
      }
      placeComposer()
    }
    resize()
    const observer = new ResizeObserver(resize)
    observer.observe(composer)
    observer.observe(canvas)
    observer.observe(card)
    if (panel) observer.observe(panel)
    if (tools) observer.observe(tools)
    canvas.addEventListener('sf-canvas-viewport-change', placeComposer)
    return () => {
      observer.disconnect()
      canvas.removeEventListener('sf-canvas-viewport-change', placeComposer)
      composer.style.translate = ''
      composer.style.width = ''
      composer.style.removeProperty('--sf-prompt-room')
      composer.removeAttribute('data-side')
      delete composer.dataset.crowded
    }
  }, [selected, dragging, textExpanded, expandedTargets, quickSettings, settingsOpen])
  useLayoutEffect(() => {
    if ((!selected && !videoEngaged) || canvasInteracting || dragging) return
    const preview = videoRef.current?.parentElement
    const controls = preview?.querySelector<HTMLElement>('.sf-node-video-time')
    const canvas = preview?.closest<HTMLElement>('.beef-canvas')
    if (!preview || !controls || !canvas) return
    const stage = canvas.closest('.sf-graph-stage')
    const tools = stage?.querySelector<HTMLElement>('.sf-canvas-tools')
    const createTools = stage?.querySelector<HTMLElement>('.sh-left-tools')
    const ports = preview.closest('[data-canvas-node-id]')?.querySelectorAll<HTMLElement>('.beef-node-port-zone')
    const composer = cardRef.current?.querySelector<HTMLElement>('.sf-node-composer')
    // 将播放条留在画布内实际可见的视频区域，不移动节点、镜头或画布。
    const placeControls = () => {
      const area = canvas.getBoundingClientRect()
      const rect = preview.getBoundingClientRect()
      const scale = Number(getComputedStyle(preview).getPropertyValue('--canvas-inverse-scale')) || 1
      const controlHeight = controls.offsetHeight + 8
      let left = Math.max(area.left, rect.left)
      let right = Math.min(area.right, rect.right)
      let bottom = Math.min(area.bottom, rect.bottom)
      for (const overlay of [tools, composer]) {
        const box = overlay?.getBoundingClientRect()
        if (box && box.left < right && box.right > left && box.bottom > bottom - controlHeight && box.top < bottom) {
          if (overlay === composer && box.left - left >= 170) right = box.left
          else bottom = box.top
        }
      }
      for (const overlay of [createTools, ...ports || []]) {
        const box = overlay?.getBoundingClientRect()
        if (!box || box.top >= bottom || box.bottom <= bottom - controlHeight || box.left >= right || box.right <= left) continue
        if (box.right <= left + (right - left) / 2) left = box.right
        else if (box.left >= left + (right - left) / 2) right = box.left
        else if (right - box.right >= 96) left = box.right
      }
      controls.style.left = (left - rect.left + 8) * scale + 'px'
      controls.style.width = Math.max(0, right - left - 16) + 'px'
      controls.style.bottom = Math.max(0, Math.min(rect.height - controlHeight, rect.bottom - bottom + 8)) * scale + 'px'
    }
    placeControls()
    const observer = new ResizeObserver(placeControls)
    for (const element of [canvas, preview, tools, createTools, composer]) if (element) observer.observe(element)
    canvas.addEventListener('sf-canvas-viewport-change', placeControls)
    return () => {
      observer.disconnect()
      canvas.removeEventListener('sf-canvas-viewport-change', placeControls)
    }
  }, [selected, videoEngaged, canvasInteracting, dragging, data.outputUrl, textExpanded, previewPlayback])
  const sourceVideoAsset = editor.sourceVideoAssetsByNode.get(id)
  const sourceVideoEdgeId = editor.sourceVideoEdgesByNode.get(id)
  const progress = Math.max(0, Math.min(100, Number(data.run_state?.progress) || 0))
  const showProgress = shouldShowCanvasNodeProgress(
    data.nodeType,
    status,
    progress,
  )
  const stage = String(
    data.run_state?.stage ||
      (data.nodeType === 'output' && dynamic ? '正在合成成片' : ''),
  )
  const isPrompt = data.nodeType === 'prompt'
  /* 不编辑时，写了 Markdown（标题 / 列表 / 加粗）的文本节点显示渲染效果，双击进入编辑看源码。
     带 @ 素材、参考图的照旧显示原文（要保留能点的参考图胶囊） */
  const promptSource = String(data.prompt || '')
  const splitMode = useMemo(() => isPrompt && showEditor && !data.workspace_script && storyboardMode(promptSource),
    [isPrompt, showEditor, data.workspace_script, promptSource])
  const markdownPreview =
    isPrompt && !promptEditable && !data.workspace_script &&
    !promptSource.includes('@') && !readPromptReferenceLayout(data).length &&
    !(editor.referenceAssetsByNode.get(id) || []).length &&
    TEXT_MARKDOWN_HINT.test(promptSource)
      ? renderTextPreview(promptSource)
      : ''
  const modelAction = isWorkspaceProjection || isLocalAsset || data.nodeType === 'comfyui' ? 'ready' : modelState
  const generationBlocked = generationBusy || modelAction === 'loading'
  const generationKind =
    data.nodeType === 'video_generation'
      ? '视频'
      : data.nodeType === 'audio_generation'
        ? '音频'
        : data.nodeType === 'comfyui'
          ? 'ComfyUI 结果'
          : '图片'
  // 重出失败仍可能保留旧媒体。编辑器发送也要重新预检并确认费用。
  const hasGeneratedResult =
    ['succeeded', 'reused'].includes(storedStatus) || (isProjectAsset && Boolean(data.previewUrl)) ||
    (status === 'failed' && Boolean(data.previewUrl || data.outputUrl || data.audioUrl))
  const generationAction = isCharacterSwap ? (hasGeneratedResult ? '重新替换角色' : '替换角色')
    : `${hasGeneratedResult ? '重新生成' : '生成'}${generationKind}`
  const sendLabel = isLocalAsset ? '完成编辑' : generationBusy ? '生成任务进行中'
    : modelAction === 'loading' ? '正在加载模型'
    : modelAction === 'configure' ? `配置${generationKind}模型`
    : modelAction === 'retry' ? `重试加载${generationKind}模型`
    : modelAction === 'choose' ? `选择${generationKind}模型`
    : generationAction
  const isMediaComposer =
    data.nodeType === 'image_generation' ||
    data.nodeType === 'video_generation' ||
    data.nodeType === 'audio_generation' ||
    data.nodeType === 'comfyui' ||
    data.nodeType === 'project_asset'
  const mediaNode =
    data.nodeType === 'image_generation' ||
    data.nodeType === 'video_generation' ||
    data.nodeType === 'audio_generation' ||
    data.nodeType === 'project_asset' ||
    data.nodeType === 'output' ||
    data.nodeType === 'comfyui' ||
    Boolean(data.asset_url || data.audioUrl)
  const sourcePrompt = String(data.source_prompt ?? data.prompt ?? '')
  const h3Target = h3PromptTarget(data)
  const candidate = !candidateProp?.workflowId || candidateProp.workflowId === h3Target
    ? candidateProp : null
  const h3Video = isH3VideoNode(data, editor.comfyWorkflows)
  const showEnglish = h3Video && englishWorkflow === h3Target
  const englishDraft = candidate?.workflowId === h3Target &&
    candidate?.source === String(data.prompt || '').trim() && !candidate?.mock ? candidate?.prompt : undefined
  const lastEnglish = data.run_state?.h3_workflow_id === h3Target
    ? data.run_state?.h3_execution_prompt : undefined
  const supportsPromptOptimization = !isCharacterSwap && [
    'prompt',
    'project_asset',
    'image_generation',
    'video_generation',
    'audio_generation',
    'comfyui',
  ].includes(data.nodeType)

  async function uploadReferences(files: File[]) {
    if (!files.length) return
    setReferenceUploading(true)
    try {
      await editor.uploadReferenceMedia(id, files)
    } finally {
      setReferenceUploading(false)
    }
  }
  async function uploadSourceVideo(file: File) {
    setSourceVideoUploading(true)
    try {
      await editor.uploadReferenceMedia(id, [file], 'source_video')
    } finally {
      setSourceVideoUploading(false)
    }
  }
  const optimized =
    supportsPromptOptimization && Boolean(sourcePrompt) && data.prompt !== sourcePrompt
  const hasCurrentMedia = Boolean(data.previewUrl || data.outputUrl || data.audioUrl)
  const hasMedia = hasCurrentMedia
  const runFailure = data.run_state?.error || data.run_state?.blocking_reason
  const failedTaskId = data.run_state?.task_id || (runFailure ? undefined : data.last_failure?.task_id)
  const isAudioMedia =
    data.nodeType === 'audio_generation' || data.asset_kind === 'audio'
  const composerWorkflows =
    data.nodeType === 'image_generation'
      ? workflows?.filter((workflow) => workflow.output_type === 'image') || []
      : data.nodeType === 'video_generation'
        ? workflows?.filter((workflow) => workflow.output_type === 'video') || []
        : []
  const mediaPrompt = String(
    data.mediaPrompt || data.run_state?.result_prompt || data.prompt || '',
  ).trim()
  const hasUpstreamText = editor.selectedNodeId === id && !isCharacterSwap && editor.textSources.length > 0
  const fallbackPrompt = hasUpstreamText ? '' : data.mediaPrompt || ''
  const composerData: FlowData = {
    ...data,
    prompt: String(data.prompt ?? fallbackPrompt),
    source_prompt: String(data.source_prompt || (data.prompt ? '' : fallbackPrompt)),
  }
  const composerRatio = String(data.params?.ratio || '9:16')
  const composerQuality = String(
    isProjectAsset || data.nodeType === 'image_generation'
      ? data.params?.size || '2K'
      : videoResolution(generationPickerValue(data), data.params),
  )
  /* grsai gpt-image 这类模型不按档位出图：档位换成「自动尺寸」 */
  const composerSizeByModel = useSizeDecidedByModel(
    generationPickerValue(data),
    (isProjectAsset || data.nodeType === 'image_generation') && data.execution_engine !== 'comfyui',
  )
  const composerQualityLabel =
    data.nodeType === 'video_generation'
      ? composerQuality.toUpperCase()
      : composerSizeByModel
        ? SIZE_BY_MODEL_LABEL
        : composerQuality
  const composerDuration = Number(data.params?.duration || 5)
  const audioSource = selected ? videoAudioSource(data, editor) : ''
  const audioEnabled = t8 ? data.params?.generate_audio !== false : data.params?.generate_audio
  const audioLabel = audioSource || `生成音频已${audioEnabled ? '开启' : '关闭'}`
  const mediaRatio = nodeAspectRatio(data)
  const ratioParts = mediaRatio.split('/').map((part) => Number(part.trim()))
  const ratioValue =
    ratioParts.length === 2 && ratioParts.every((part) => part > 0)
      ? ratioParts[0] / ratioParts[1]
      : 1
  const mediaOrientation =
    ratioValue >= 1.15
      ? 'landscape'
      : ratioValue < 0.85
        ? 'portrait'
        : 'square'
  const headerMeta =
    isCharacterSwap ? `最长 5 秒 · ${String(data.params?.swap_resolution || '480p')}` : data.nodeType === 'prompt'
      ? `${String(data.prompt || '').trim().length} 字`
      : data.nodeType === 'image_generation'
        ? `${String(data.params?.ratio || '9:16')} · ${String(data.params?.size || '2K')}`
        : data.nodeType === 'video_generation'
          ? `${String(data.params?.duration || 5)} 秒 · ${videoResolution(generationPickerValue(data), data.params)}`
          : data.nodeType === 'audio_generation'
            ? `${String(data.params?.duration || 30)} 秒 · ${data.params?.instrumental ? '纯音乐' : '含人声'}`
          : ''
  useEffect(() => {
    const video = videoRef.current
    if (!video) return
    video.volume = volume
    video.muted = muted
  }, [muted, volume, data.outputUrl])

  useEffect(() => {
    setVideoEngaged(false)
    videoPausedByUser.current = false
    setMediaDuration(0)
    setMediaTime(0)
    setPreviewPlayback('ready')
    setMediaPlaying(false)
    frozenFrameRef.current = ''
    setFrozenFrame('')
    setPosterFailed(false)
    setPosterLoaded(false)
  }, [data.outputUrl])

  useEffect(() => {
    setAudioPlaying(false)
    setAudioTime(0)
    setAudioDuration(0)
    const audio = audioRef.current
    if (!audio) return
    audio.pause()
    audio.currentTime = 0
  }, [data.audioUrl])

  async function captureFrame() {
    const video = videoRef.current
    if (!video || !data.outputUrl) {
      toast.warn('视频还没准备好')
      return
    }
    setCapturing(true)
    try {
      await editor.captureVideoFrame(
        id,
        data.outputUrl,
        Number.isFinite(video.currentTime) ? video.currentTime : 0,
      )
      toast.ok('已创建截帧，可用作下一镜首帧')
    } catch (error) {
      toast.err((error as Error).message)
    } finally {
      setCapturing(false)
    }
  }

  function changeVolume(next: number) {
    const value = Math.max(0, Math.min(1, next))
    setVolume(value)
    setMuted(value === 0)
  }

  function seekVolume(event: ReactPointerEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect()
    if (!rect.width) return
    changeVolume((event.clientX - rect.left) / rect.width)
  }

  function toggleMuted() {
    if (muted) {
      if (volume === 0) setVolume(1)
      setMuted(false)
      return
    }
    setMuted(true)
  }

  async function togglePlayback() {
    const video = videoRef.current
    if (!video || canvasInteracting || dragging) return
    // 媒体元素进入错误状态后直接 play() 不会重新取流。只重读当前预览，不重新生成。
    if (video.error) {
      setPreviewPlayback('loading')
      video.load()
    }
    videoPausedByUser.current = !video.paused
    if (video.paused) {
      if (video.ended) {
        video.currentTime = 0
        setMediaTime(0)
      }
      window.dispatchEvent(
        new CustomEvent(CANVAS_VIDEO_PLAY_EVENT, { detail: id }),
      )
      await video.play().catch(() => undefined)
    } else {
      video.pause()
    }
  }

  async function playVideoPreview() {
    const video = videoRef.current
    if (
      !video ||
      !data.outputUrl ||
      videoPausedByUser.current ||
      canvasInteracting ||
      dragging ||
      videoPreviewLocked
    ) {
      return
    }
    video.muted = muted
    if (video.paused) {
      window.dispatchEvent(
        new CustomEvent(CANVAS_VIDEO_PLAY_EVENT, { detail: id }),
      )
      await video.play().catch(() => undefined)
    }
  }

  function enterVideoPreview(event: ReactMouseEvent<HTMLDivElement>) {
    if (event.buttons !== 0 || videoPreviewLocked) return
    const canvas = cardRef.current?.closest('.beef-canvas')
    if (
      canvas?.classList.contains('is-panning') ||
      canvas?.classList.contains('is-node-dragging') ||
      canvas?.classList.contains('is-wheel-moving')
    ) {
      return
    }
    /* 缩放低于 50%（只看标题和画面）时，划过节点不加载视频 */
    if (cardRef.current?.closest('.beef-canvas-world.is-overview')) return
    hoveredRef.current = true
    setVideoEngaged(true)
    void playVideoPreview()
  }

  function leaveVideoPreview() {
    hoveredRef.current = false
    if (selected || videoRef.current?.parentElement?.contains(document.activeElement)) return
    videoPausedByUser.current = false
    const video = videoRef.current
    if (!video) return
    video.pause()
    video.muted = muted
    setVideoEngaged(false)
  }

  function clickVideo(event: ReactMouseEvent<HTMLVideoElement>) {
    event.stopPropagation()
    const video = videoRef.current
    if (!video || canvasInteracting || dragging) return
    if (!selected) {
      editor.selectNode(id)
      setVideoEngaged(true)
      videoPausedByUser.current = false
      video.muted = muted
      if (video.error) {
        void togglePlayback()
        return
      }
      if (video.paused) {
        window.dispatchEvent(
          new CustomEvent(CANVAS_VIDEO_PLAY_EVENT, { detail: id }),
        )
        void video.play().catch(() => undefined)
      }
      return
    }
    void togglePlayback()
  }

  useEffect(() => {
    const pauseOtherPreview = (event: Event) => {
      if ((event as CustomEvent<string>).detail === id) return
      videoRef.current?.pause()
    }
    window.addEventListener(CANVAS_VIDEO_PLAY_EVENT, pauseOtherPreview)
    return () =>
      window.removeEventListener(CANVAS_VIDEO_PLAY_EVENT, pauseOtherPreview)
  }, [id])

  useEffect(() => {
    if (!canvasInteracting && !dragging) {
      if (frozenFrameRef.current) {
        frozenFrameRef.current = ''
        setFrozenFrame('')
      }
      return
    }
    hoveredRef.current = false
    setVideoEngaged(false)
    const video = videoRef.current
    if (!video) return
    if (
      !frozenFrameRef.current &&
      video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
      video.videoWidth > 0 &&
      video.videoHeight > 0
    ) {
      try {
        const scale = Math.min(1, 960 / video.videoWidth)
        const canvas = document.createElement('canvas')
        canvas.width = Math.max(1, Math.round(video.videoWidth * scale))
        canvas.height = Math.max(1, Math.round(video.videoHeight * scale))
        canvas
          .getContext('2d')
          ?.drawImage(video, 0, 0, canvas.width, canvas.height)
        const frame = canvas.toDataURL('image/jpeg', 0.84)
        frozenFrameRef.current = frame
        setFrozenFrame(frame)
      } catch {
        /* 跨域或解码尚未就绪时保留视频当前帧 */
      }
    }
    video.pause()
    setMediaPlaying(false)
  }, [canvasInteracting, dragging])

  useEffect(() => {
    if (!videoPreviewLocked) return
    hoveredRef.current = false
    const video = videoRef.current
    if (!video) return
    video.pause()
    video.muted = muted
    setVideoEngaged(false)
  }, [muted, videoPreviewLocked])

  useEffect(() => {
    if (selected || hoveredRef.current || !data.outputUrl || videoRef.current?.parentElement?.contains(document.activeElement)) return
    videoPausedByUser.current = false
    const video = videoRef.current
    if (!video) return
    video.pause()
    video.muted = muted
    setVideoEngaged(false)
  }, [data.outputUrl, muted, selected])

  useEffect(() => {
    if (!selected && !hoveredRef.current) return
    if (canvasInteracting || dragging || videoPausedByUser.current) return
    const video = videoRef.current
    if (!video) return
    video.muted = muted
    if (video.paused) {
      window.dispatchEvent(
        new CustomEvent(CANVAS_VIDEO_PLAY_EVENT, { detail: id }),
      )
      void video.play().catch(() => undefined)
    }
  }, [
    canvasInteracting,
    dragging,
    muted,
    selected,
    videoEngaged,
  ])

  function inspectVideoTime(seconds: number) {
    const video = videoRef.current
    if (!video || !Number.isFinite(video.duration) || video.duration <= 0) return
    videoPausedByUser.current = true
    video.pause()
    video.currentTime = Math.min(video.duration, Math.max(0, seconds))
    setMediaTime(video.currentTime)
  }

  function seekMedia(event: ReactPointerEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect()
    if (rect.width) inspectVideoTime(((event.clientX - rect.left) / rect.width) * mediaDuration)
  }

  async function toggleAudioPlayback() {
    editor.selectNode(id)
    const audio = audioRef.current
    if (!audio) return
    if (audio.paused) {
      if (audio.ended || (audio.duration > 0 && audio.currentTime >= audio.duration)) {
        audio.currentTime = 0
        setAudioTime(0)
      }
      await audio.play().catch(() => undefined)
    } else {
      audio.pause()
    }
  }

  function seekAudioAt(
    clientX: number,
    element: HTMLDivElement,
    audio: HTMLAudioElement,
  ) {
    const duration =
      Number.isFinite(audio.duration) && audio.duration > 0
        ? audio.duration
        : audioDuration || Number(data.params?.duration) || 0
    if (duration <= 0) return
    const rect = element.getBoundingClientRect()
    const ratio = Math.max(
      0,
      Math.min(1, (clientX - rect.left) / rect.width),
    )
    const nextTime = ratio * duration
    audio.currentTime = nextTime
    setAudioTime(nextTime)
  }

  const audioBars = Array.from({ length: 56 }, (_, index) => {
    const wave =
      Math.abs(Math.sin(index * 0.58)) * 0.58 +
      Math.abs(Math.sin(index * 1.37 + 0.4)) * 0.28 +
      Math.abs(Math.sin(index * 2.11 + 1.2)) * 0.14
    return Math.max(16, Math.min(92, Math.round(14 + wave * 78)))
  })
  const audioTotal =
    audioDuration || Number(data.mediaDuration) || Number(data.params?.duration) || 0
  const audioProgress = audioTotal
    ? Math.max(0, Math.min(1, audioTime / audioTotal))
    : 0
  const visibleUpstream = editor.upstream.slice(0, 3)
  const overflowUpstream = editor.upstream.slice(3)
  const visibleDownstream = editor.downstream.slice(0, 3)
  const overflowDownstream = editor.downstream.slice(3)

  function removeComposerReference(asset: Asset, edgeId = editor.referenceEdgesByNode.get(id)?.get(asset.id)) {
    const nextLayout = readPromptReferenceLayout(data).filter(
      (item) => item.assetId !== asset.id,
    )
    editor.updateNode(id, {
      prompt_reference_layout_version: PROMPT_REFERENCE_LAYOUT_VERSION,
      prompt_reference_layout: nextLayout,
    })
    if (edgeId) editor.removeReference(edgeId)
  }

  function openReference(asset: Asset) {
    if (asset.type === 'audio') return
    editor.openMedia(
      mediaUrl(asset.url || asset.thumbnail_url),
      asset.title || (asset.type === 'video' ? '参考视频' : '参考图'),
      asset.type === 'video' ? 'video' : 'image',
    )
  }

  const { frameSlots, references } = videoInputs(id, data, editor, referenceAssets)

  if (data.workspace_script) {
    const counts = (data.script_counts || {}) as Record<string, number>
    return (
      <div
        ref={cardRef}
        className={`sf-node-card sh-script-node${selected ? ' selected' : ''}`}
        data-node-id={id}
        data-node-status="idle"
        data-node-selected={selected ? 'true' : 'false'}
      >
        <div className="sh-script-node-kicker">
          <IconEdit size={11} />
          剧本工坊
          {id === SCRIPT_CARD_ID ? <em>本项目</em> : null}
        </div>
        <div className="sh-script-node-body">
          <div className="t">{String(data.script_title || '未命名剧本')}</div>
          <div className="m">
            <span>共 {Number(data.script_episode_count || 0)} 集</span>
            <i />
            <span>{data.script_analyzed ? '已解析素材' : '未提取素材'}</span>
          </div>
          <p>{String(data.script_synopsis || '还没有故事梗概，点「打开剧本」在工坊里写故事、拆分集。')}</p>
          {Array.isArray(data.script_episodes) && data.script_episodes.length ? (
            <div className="eps" title="点某一集：把这一集的分镜生成到画布（已存在的会就地更新）">
              <span className="eps-l">分镜上画布</span>
              {(data.script_episodes as Array<{ id: string; index: number; title?: string }>).slice(0, 12).map((episode) => (
                <button
                  key={episode.id}
                  type="button"
                  className="nodrag"
                  title={episode.title ? `第${episode.index}集：${episode.title}` : `第${episode.index}集`}
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation()
                    emitNodeAction({ id, action: 'import-episode', episodeId: episode.id })
                  }}
                >
                  {episode.index}
                </button>
              ))}
              {(data.script_episodes as unknown[]).length > 12 ? (
                <button
                  type="button"
                  className="nodrag more"
                  title="集数较多，进工坊挑一集放上画布"
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation()
                    emitNodeAction({ id, action: 'open-workshop' })
                  }}
                >
                  +{(data.script_episodes as unknown[]).length - 12}
                </button>
              ) : null}
            </div>
          ) : null}
          <div className="f">
            <span>{counts.character || 0} 角色</span>
            <span>{counts.scene || 0} 场景</span>
            <span>{counts.prop || 0} 道具</span>
            <span className="sf-grow" />
            <button
              type="button"
              className="nodrag ghost"
              title="按角色、场景、道具分组，按集排列片段（可撤销）"
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation()
                emitNodeAction({ id, action: 'arrange' })
              }}
            >
              整理素材
            </button>
            <button
              type="button"
              className="nodrag"
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation()
                emitNodeAction({ id, action: 'open-workshop' })
              }}
            >
              打开剧本
            </button>
          </div>
        </div>
      </div>
    )
  }

  const textOutputs = isPrompt && showEditor && !data.workspace_script && !promptEmpty && (
    <div className="sf-text-outputs nodrag nowheel" data-canvas-no-drag aria-label="节点连接关系"
      onPointerDown={e => e.stopPropagation()} onDoubleClick={e => e.stopPropagation()} onClick={e => e.stopPropagation()}
      onKeyDown={e => {
        const picker = e.currentTarget.querySelector<HTMLButtonElement>('[aria-expanded="true"]')
        if (!picker) return
        e.stopPropagation()
        if (e.key === 'Escape') {
          picker.click()
          picker.focus({ preventScroll: true })
        }
      }}>
      {editor.downstream.length > 1 ? (
        <ChipSelect dark value="" title="查看下游节点" placeholder={`已连接 ${editor.downstream.length}`}
          options={editor.downstream.map(item => ({
            value: item.id, label: `${MENU_LABEL[item.type] || TYPE_LABEL[item.type]} · ${item.label}`,
          }))}
          menuWidth={260} menuMaxHeight={280} onChange={editor.focusNode} />
      ) : editor.downstream.map(item => (
        <button type="button" key={item.id} className="is-linked" title={`查看 ${item.label}`} onClick={() => editor.focusNode(item.id)}>
          {nodeIcon(item.type, 14)}<span>{item.label}</span>
        </button>
      ))}
      {splitMode && (
        <button type="button" className="is-split" aria-label={splitMode === 'dialogue' ? '按台词拆镜' : '按镜头创建视频节点'}
          title={splitMode === 'dialogue' ? '按台词拆镜，先核对说话人和时长' : '预览分镜，按镜头创建独立的视频节点'}
          onClick={() => editor.openStoryboard(id)}>拆镜</button>
      )}
      {(['image_generation', 'video_generation', 'audio_generation'] as const).map(type => {
        if (editor.downstream.some(item => item.type === type)) return null
        const label = type === 'image_generation' ? '图片' : type === 'video_generation' ? '视频' : '音乐'
        return <button type="button" key={type} aria-label={'连接' + label} title={'连接' + label + '节点，自动引用正文'}
          onClick={() => editor.addTextOutput(id, type)}>{nodeIcon(type, 14)}{label}</button>
      })}
    </div>
  )

  return (
    <div
      ref={cardRef}
      className={`sf-node-card sf-node-${data.nodeType}${selected ? ' selected' : ''}${showEditor ? ' editing' : ''}${hasMedia ? ' has-media' : ''}${isAudioMedia ? ' audio-media' : ''}${isGroup ? ' group' : ''}${dynamic ? ' active-run' : ''}${justDone ? ' is-just-done' : ''}`}
      data-node-id={id}
      data-node-status={status}
      data-node-selected={selected ? 'true' : 'false'}
      data-media-orientation={mediaOrientation}
      data-prompt-revision={promptRevision}
      data-story-clip={data.story_clip_id ? 'true' : undefined}
      data-group-color={isGroup && data.group_color ? 'true' : undefined}
      style={isPrompt ? {
        '--prompt-node-width': `${promptSize.width}px`,
        '--prompt-node-height': `${promptSize.height}px`,
      } as CSSProperties : isGroup && data.group_color ? {
        '--group-tint': String(data.group_color),
      } as CSSProperties : undefined}
    >
      {justDone ? <span className="sh-done-flash" aria-hidden="true" /> : null}
      {data.story_clip_id ? (
        <button
          type="button"
          className="sh-node-index nodrag"
          title="在剧本工坊里编辑这条分镜（改动会同步回画布）"
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation()
            emitNodeAction({ id, action: 'edit-clip' })
          }}
        >
        {Number(data.story_clip_index) || '·'}
        </button>
      ) : null}
      {hasMedia && !isGroup && !isAudioMedia && !data.outputUrl && !id.startsWith('workspace-video:') ? (
        <label
          className={`sh-node-replace cv-replace nodrag${replaceState.percent !== null ? ' is-busy' : ''}${replaceState.error ? ' is-error' : ''}`}
          title={replaceState.error
            ? `上传失败：${replaceState.error}（点击重新选择）`
            : replaceState.percent !== null ? '正在上传…' : '用本地图片替换这张图（可以撤销）'}
          role="button"
          tabIndex={0}
          aria-busy={replaceState.percent !== null}
          aria-label={replaceState.percent !== null ? `正在上传 ${replaceState.percent}%` : '替换图片'}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation()
            if (replaceState.percent !== null) event.preventDefault()
          }}
          onDoubleClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return
            event.preventDefault()
            event.stopPropagation()
            if (replaceState.percent === null) replaceInputRef.current?.click()
          }}
        >
          {replaceState.percent !== null ? <IconUpload size={12} /> : <ArrowUp size={12} strokeWidth={2.4} />}
          <span>{replaceState.percent !== null ? `${replaceState.percent}%` : replaceState.error ? '重试' : '替换'}</span>
          <input
            ref={replaceInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            hidden
            disabled={replaceState.percent !== null}
            onChange={(event) => {
              const file = event.target.files?.[0]
              event.target.value = ''
              if (file) emitNodeAction({ id, action: 'replace-media', file })
            }}
          />
        </label>
      ) : null}
      {selected && !dragging && !canvasInteracting && hasMedia && !isGroup && !isAudioMedia && !data.outputUrl ? (
        <CanvasNodeToolbar
          nodeId={id}
          generationBusy={generationBusy}
          canGenerate={!id.startsWith('workspace-video:')}
          hasPrompt={Boolean(String(data.prompt || data.source_prompt || '').trim())}
          canDelete={!id.startsWith('workspace-video:')}
          onAction={(tb) => emitNodeAction({ id, action: 'tb', tb })}
        />
      ) : null}
      {selected && !dragging && !canvasInteracting && isPrompt && !data.workspace_script && (!promptEmpty || textEditing) ? (
        <div
          className="sh-node-toolbar sf-text-node-toolbar nodrag nowheel"
          role="toolbar"
          aria-label="文本工具"
          data-canvas-no-drag
          data-canvas-no-zoom
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()}
        >
          {!textEditing && <button type="button" title="编辑正文" aria-label="编辑正文" onClick={() => enterTextEdit()}>
            <PenLine size={15} /><span className="lb">编辑</span>
          </button>}
          <button type="button" title="复制" aria-label="复制" onClick={() => {
            const text = String(data.prompt || '')
            if (!text.trim()) { toast.warn('没有可复制的文本'); return }
            document.dispatchEvent(new Event('sf-clipboard-external'))
            void copyTextSafe(text).then((ok) => (ok ? toast.ok('已复制') : toast.err('复制失败：浏览器不允许写剪贴板，请手动选中复制')))
          }}>
            <LcCopy size={15} /><span className="lb">复制</span>
          </button>
          <button type="button" title="清除空行" aria-label="清除空行" onClick={() => {
            const text = String(data.prompt || '')
            if (!text.trim()) { toast.warn('没有可清理的文本'); return }
            const next = text.split('\n').filter((line) => line.trim()).join('\n')
            if (next === text) { toast.warn('未检测到空行'); return }
            editor.updateNode(id, textNodePatch(data, next))
            toast.ok('已清除空行')
          }}>
            <LcEraser size={15} /><span className="lb">清除空行</span>
          </button>
          <button type="button" title="全屏显示" aria-label="全屏显示" onClick={() => setTextFullscreen(true)}>
            <Maximize2 size={15} /><span className="lb">全屏显示</span>
          </button>
        </div>
      ) : null}
      {selected && !dragging && !canvasInteracting && isGroup ? (
        <div
          className="sh-node-toolbar sf-group-color-bar nodrag nowheel"
          role="toolbar"
          aria-label="分组颜色"
          data-canvas-no-drag
          data-canvas-no-zoom
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()}
        >
          {GROUP_COLORS.map(([value, label]) => (
            <button
              key={label}
              type="button"
              title={`分组颜色：${label}`}
              aria-label={`分组颜色：${label}`}
              aria-pressed={(data.group_color || '') === value}
              className={`sf-group-swatch${value ? '' : ' is-default'}${(data.group_color || '') === value ? ' is-active' : ''}`}
              style={value ? ({ '--swatch': value } as CSSProperties) : undefined}
              onClick={() => editor.updateNode(id, { group_color: value || undefined })}
            />
          ))}
        </div>
      ) : null}
      {textFullscreen && isPrompt ? createPortal(
        <TextNodeFullscreen
          title={String(data.label || '文本')}
          value={String(data.prompt || '')}
          inline={promptEditorRef.current?.querySelector('textarea, .sf-text-md-preview, .sf-node-prompt-rich') ?? null}
          onSave={(text) => editor.updateNode(id, textNodePatch(data, text))}
          onClose={() => setTextFullscreen(false)}
        />,
        document.body,
      ) : null}
      {selected && !dragging && hasMedia && !isGroup && !isAudioMedia && Boolean(data.outputUrl) ? (() => {
        const isVideoNode = Boolean(data.outputUrl)
        const fromWorkspace = id.startsWith('workspace-video:')
        const tool = (action: NodeActionDetail['action'], label: string, icon: ReactNode, extra?: Partial<NodeActionDetail>) => (
          <button type="button" title={label} aria-label={label} onClick={() => emitNodeAction({ id, action, ...extra })}>
            {icon}
            <span className="lb">{label}</span>
          </button>
        )
        return (
          <div
            className="sh-node-toolbar sh-video-toolbar nodrag nowheel"
            role="toolbar"
            aria-label={isVideoNode ? '视频工具' : '图片工具'}
            data-canvas-no-drag
            data-canvas-no-zoom
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => event.stopPropagation()}
            onDoubleClick={(event) => event.stopPropagation()}
          >
            {isVideoNode ? (
              <>
                <button type="button" title="在当前帧标记口型、角色或场景问题" aria-label="审片标记"
                  onClick={() => emitNodeAction({ id, action: 'marks', time: videoRef.current?.currentTime || 0 })}>
                  <Flag size={15} /><span className="lb">审片标记</span>
                </button>
                <button type="button" title={ffTrim || '剪辑'} aria-label="剪辑" disabled={!!ffTrim} onClick={() => emitNodeAction({ id, action: 'trim', time: videoRef.current?.currentTime || 0 })}>
                  <Scissors size={15} /><span className="lb">剪辑</span>
                </button>
                <button type="button" title={ffFrame || '截取当前帧'} aria-label="截取当前帧" disabled={capturing || !!ffFrame} onClick={() => void captureFrame()}>
                  {capturing ? <span className="sf-spin" /> : <Camera size={15} />}<span className="lb">截取当前帧</span>
                </button>
                {tool('next-shot', '用尾帧接下一镜', <StepForward size={15} />)}
              </>
            ) : (
              <>
                {tool('annotate', '标注', <PenLine size={15} />)}
                {tool('grid', '宫格裁切', <LayoutGrid size={15} />)}
                {tool('crop', '裁切', <Crop size={15} />)}
                {tool('rotate', '旋转 90°', <RotateCw size={15} />)}
                {tool('flip', '水平镜像', <FlipHorizontal size={15} />)}
                {fromWorkspace ? null : tool('ref-image', '作为参考生图', <ImagePlus size={15} />)}
                {fromWorkspace ? null : tool('ref-video', '作为首帧生视频', <Clapperboard size={15} />)}
              </>
            )}
            {isVideoNode ? (
              <button
                type="button"
                className={videoMoreAnchor ? 'is-open' : undefined}
                title="更多：提取首帧 / 尾帧、抽帧宫格、倒放、提取音频、去除声音、保存、下载、复制、删除等"
                aria-label="更多操作"
                aria-haspopup="menu"
                aria-expanded={Boolean(videoMoreAnchor)}
                onClick={(event) => {
                  const button = event.currentTarget
                  setVideoMoreAnchor((current) => (current ? null : button))
                }}
              >
                <MoreHorizontal size={15} /><span className="lb">更多</span>
              </button>
            ) : (
              <button type="button" title="更多操作" aria-label="更多操作" onClick={(event) => {
                const r = event.currentTarget.getBoundingClientRect()
                emitNodeAction({ id, action: 'more', x: r.left, y: r.bottom + 6 })
              }}>
                <MoreHorizontal size={15} />
              </button>
            )}
            <span className="sep" />
            {!isVideoNode && ['image_generation', 'video_generation', 'comfyui'].includes(data.nodeType) ? (
              <button type="button" title="放大编辑提示词与参数" aria-label="放大编辑" onClick={() => editor.expandNode(id)}>
                <IconExpand size={15} /><span className="lb">放大编辑</span>
              </button>
            ) : null}
            <button type="button" title="全屏预览" aria-label="全屏预览" onClick={() => {
              const src = String(data.outputUrl || data.previewUrl || '')
              if (src) editor.openMedia(mediaUrl(src), data.label || TYPE_LABEL[data.nodeType], isVideoNode ? 'video' : 'image')
            }}>
              <Maximize2 size={15} /><span className="lb">全屏</span>
            </button>
            {isVideoNode ? null : tool('save', '保存到素材库', <IconFolder size={15} />)}
            {isVideoNode ? null : tool('download', '下载', <IconDownload size={15} />)}
            {isVideoNode && videoMoreAnchor ? (
              <ToolbarDropdown
                anchor={videoMoreAnchor}
                label="更多视频操作"
                onClose={() => setVideoMoreAnchor(null)}
                items={[
                  { key: 'frame-first', label: '提取首帧', icon: <SkipBack size={14} />, onSelect: () => emitNodeAction({ id, action: 'frame-first' }) },
                  { key: 'frame-last', label: '提取尾帧', icon: <SkipForward size={14} />, onSelect: () => emitNodeAction({ id, action: 'frame-last' }) },
                  { key: 'contact', label: '抽帧宫格', icon: <Grid3x3 size={14} />, onSelect: () => emitNodeAction({ id, action: 'contact' }) },
                  { key: 'reverse', label: '倒放', icon: <Rewind size={14} />, disabled: !!ffmpegBlockReason(caps, 'reverse'), title: ffmpegBlockReason(caps, 'reverse') || undefined, onSelect: () => emitNodeAction({ id, action: 'reverse' }) },
                  { key: 'extract_audio', label: '提取音频', icon: <AudioLines size={14} />, disabled: !!ffmpegBlockReason(caps, 'extract_audio'), title: ffmpegBlockReason(caps, 'extract_audio') || undefined, onSelect: () => emitNodeAction({ id, action: 'extract_audio' }) },
                  { key: 'mute', label: '去除声音', icon: <VolumeX size={14} />, disabled: !!ffmpegBlockReason(caps, 'mute'), title: ffmpegBlockReason(caps, 'mute') || undefined, onSelect: () => emitNodeAction({ id, action: 'mute' }) },
                  ...(['image_generation', 'video_generation', 'comfyui'].includes(data.nodeType)
                    ? [{ key: 'expand', label: '放大编辑', title: '放大编辑提示词与参数', icon: <IconExpand size={14} />, divider: true, onSelect: () => editor.expandNode(id) }]
                    : []),
                  { key: 'save', label: '保存到素材库', icon: <IconFolder size={14} />, divider: !['image_generation', 'video_generation', 'comfyui'].includes(data.nodeType), onSelect: () => emitNodeAction({ id, action: 'save' }) },
                  { key: 'download', label: '下载', icon: <IconDownload size={14} />, onSelect: () => emitNodeAction({ id, action: 'download' }) },
                  {
                    key: 'node-menu', label: '其他操作（复制、删除…）', icon: <MoreHorizontal size={14} />, divider: true,
                    onSelect: () => {
                      const r = videoMoreAnchor.getBoundingClientRect()
                      emitNodeAction({ id, action: 'more', x: r.left, y: r.bottom + 6 })
                    },
                  },
                ]}
              />
            ) : null}
          </div>
        )
      })() : null}
      <div className="sf-node-head">
        <span className="sf-node-icon">{nodeIcon(data.nodeType)}</span>
        <span className="sf-node-title" title={displayNodeLabel(data.label) || TYPE_LABEL[data.nodeType]}>{displayNodeLabel(data.label) || TYPE_LABEL[data.nodeType]}</span>
        {headerMeta ? <span className="sf-node-head-meta">{headerMeta}</span> : null}
        {!isGroup && status !== 'idle' && (
          <span className={`sf-node-status tone-${status}`}>
            <i />
            {statusText(status)}
          </span>
        )}
      </div>
      {!isGroup && !isPrompt && !selected && <div className="sf-node-summary">{nodeSummary(data)}</div>}
      {showEditor &&
        !isGroup &&
        (!isPrompt || (promptEmpty && !promptEditable)) &&
        !(hasUpstreamText && !editor.downstream.length && editor.upstream.every(item => item.type === 'prompt')) &&
        (editor.upstream.length > 0 || editor.downstream.length > 0) && (
        <div
          className="sf-node-connections nodrag nowheel"
          data-ro-ok
          aria-label="节点连接关系"
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
        >
          {editor.upstream.length ? (
            <div>
              <span>上游</span>
              {visibleUpstream.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => editor.focusNode(item.id)}
                  title={connectedNodeTitle(item)}
                >
                  {nodeIcon(item.type, 11)}
                  {item.label}
                </button>
              ))}
              {overflowUpstream.length ? (
                <details
                  className="sf-node-connection-overflow"
                  title={overflowUpstream.map((item) => item.label).join('、')}
                >
                  <summary>+{overflowUpstream.length}</summary>
                  <div className="sf-node-connection-overflow-menu">
                    {overflowUpstream.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => editor.focusNode(item.id)}
                        title={connectedNodeTitle(item)}
                      >
                        {nodeIcon(item.type, 11)}
                        {item.label}
                      </button>
                    ))}
                  </div>
                </details>
              ) : null}
            </div>
          ) : null}
          {editor.downstream.length ? (
            <div>
              <span>下游</span>
              {visibleDownstream.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => editor.focusNode(item.id)}
                  title={connectedNodeTitle(item)}
                >
                  {nodeIcon(item.type, 11)}
                  {item.label}
                </button>
              ))}
              {overflowDownstream.length ? (
                <details
                  className="sf-node-connection-overflow"
                  title={overflowDownstream.map((item) => item.label).join('、')}
                >
                  <summary>+{overflowDownstream.length}</summary>
                  <div className="sf-node-connection-overflow-menu">
                    {overflowDownstream.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => editor.focusNode(item.id)}
                        title={connectedNodeTitle(item)}
                      >
                        {nodeIcon(item.type, 11)}
                        {item.label}
                      </button>
                    ))}
                  </div>
                </details>
              ) : null}
            </div>
          ) : null}
        </div>
      )}
      {isPrompt && (!promptEmpty || promptEditable) && (
        <div
          ref={promptEditorRef}
          className={`sf-node-editor nowheel${promptEditable ? ' nodrag' : ' is-idle'}`}
          title={promptEditable ? undefined : '双击编辑文字'}
          onPointerDown={promptEditable ? (event) => event.stopPropagation() : undefined}
          onDoubleClick={promptEditable ? undefined : (event) => {
            event.stopPropagation()
            if ((event.target as Element).closest('[data-prompt-ref-action]')) return
            enterTextEdit({ x: event.clientX, y: event.clientY })
          }}
          onKeyDown={textEditing ? (event) => {
            if (event.key === 'Escape' && !event.nativeEvent.isComposing && event.keyCode !== 229) {
              event.stopPropagation()
              setEditStart(null)
              ;(document.activeElement as HTMLElement | null)?.blur()
            }
          } : undefined}
          onFocus={() => {
            if (!selected) editor.selectNode(id)
          }}
        >
          {markdownPreview ? (
            <div
              className="sf-text-md-preview"
              aria-label="文本内容（双击编辑）"
              dangerouslySetInnerHTML={{ __html: markdownPreview }}
            />
          ) : (
            <PromptTextarea
              id={id}
              data={data}
              editor={editor}
              ariaLabel="提示词内容"
              placeholder="在这里写下故事、台词或提示词…"
              readOnly={!promptEditable}
            />
          )}
          {!data.workspace_script ? (
            <div className="sf-text-node-foot">
              <span aria-hidden="true">{promptSource.trim().length} 字</span>
              {!dockTextOutputs && textOutputs}
            </div>
          ) : null}
        </div>
      )}
      {isPrompt && (
        <CanvasTextTools
          nodeId={id} setPending={editor.setTextPending}
          outputs={dockTextOutputs && textOutputs}
          expanded={textExpanded} setExpanded={setTextExpanded}
          projectId={editor.projectId} active={showEditor} empty={promptEmpty && !promptEditable}
          source={promptSource} model={data.model_str || ''}
          onModel={model_str => editor.updateNode(id, { model_str })}
          onSelect={() => editor.selectNode(id)}
          onWrite={type => {
            if (type) editor.addTextOutput(id, type)
            enterTextEdit()
          }}
          onAdopt={text => {
            editor.updateNode(id, { prompt: text, source_prompt: promptSource || text, optimization_status: promptSource ? 'optimized' : 'original' })
            setEditStart(null)
          }}
          onRestore={optimized ? () => editor.restorePrompt(id) : undefined}
          getPolishContext={() => editor.textPolishContext(id)}
        />
      )}
      {isPrompt ? (
        <button
          type="button"
          className="sf-prompt-node-resize nodrag nowheel"
          aria-label="调整文本节点大小"
          title="拖动调整文本节点大小"
          onPointerDown={(event) => {
            if (event.button !== 0 || !cardRef.current) return
            event.preventDefault()
            event.stopPropagation()
            const card = cardRef.current
            promptResizeRef.current = {
              pointerId: event.pointerId, x: event.clientX, y: event.clientY,
              width: card.offsetWidth, height: card.offsetHeight,
              scale: card.getBoundingClientRect().width / card.offsetWidth,
            }
            editor.selectNode(id)
            event.currentTarget.setPointerCapture(event.pointerId)
          }}
          onPointerMove={(event) => {
            const size = resizedPrompt(event)
            if (size) setPromptResize(size)
          }}
          onPointerUp={(event) => {
            const size = resizedPrompt(event)
            if (!size) return
            promptResizeRef.current = null
            editor.updateNode(id, size)
            setPromptResize(null)
            event.currentTarget.releasePointerCapture(event.pointerId)
          }}
          onLostPointerCapture={() => {
            promptResizeRef.current = null
            setPromptResize(null)
          }}
          onPointerCancel={() => {
            promptResizeRef.current = null
            setPromptResize(null)
          }}
          onKeyDown={(event) => {
            if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return
            event.preventDefault()
            event.stopPropagation()
            const step = event.shiftKey ? 100 : 20
            editor.updateNode(id, {
              width: Math.max(232, Math.min(960, promptWidth + (event.key === 'ArrowRight' ? step : event.key === 'ArrowLeft' ? -step : 0))),
              height: Math.max(184, Math.min(1000, promptHeight + (event.key === 'ArrowDown' ? step : event.key === 'ArrowUp' ? -step : 0))),
            })
          }}
        >
          <MoveDiagonal2 size={12} />
        </button>
      ) : null}
      {data.previewUrl && (
        <div
          className="sf-node-preview nowheel"
          style={{ aspectRatio: mediaRatio }}
        >
          <img
            className="sf-node-image-open"
            src={thumbUrl(data.previewUrl, previewThumbWidth)}
            alt={mediaPrompt || '生成图像'}
            loading="lazy"
            decoding="async"
            draggable={false}
            onClick={() => editor.selectNode(id)}
            onDoubleClick={() =>
              editor.openMedia(
                mediaUrl(data.previewUrl),
                data.label || '图片预览',
                'image',
              )
            }
          />
          {data.nodeType === 'project_asset' && data.asset_stale && !RUN_ACTIVE.has(status) ? (
            <button
              type="button"
              className="sh-acard-stale cv-node-stale nodrag"
              title={generationBusy ? `${data.asset_stale}（正在生成别的内容，等它结束后再点）` : `${data.asset_stale}（点击重新生成，会先确认）`}
              aria-label={data.asset_stale}
              disabled={generationBusy}
              onPointerDown={(event) => event.stopPropagation()}
              onDoubleClick={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation()
                editor.requestNodeGeneration(id, 'regenerate')
              }}
            >
              需重新生成
            </button>
          ) : null}
          {isCapturedFrame(data) && (
            <button
              type="button"
              className="sf-node-next-shot nodrag"
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation()
                editor.startNextShot(id)
              }}
            >
              用作下一镜首帧
            </button>
          )}
        </div>
      )}
      {data.outputUrl && (
        <div
          className="sf-node-preview output nowheel"
          style={{ aspectRatio: mediaRatio }}
          onMouseEnter={enterVideoPreview}
          onMouseLeave={leaveVideoPreview}
          onBlur={event => {
            if (!hoveredRef.current && !event.currentTarget.contains(event.relatedTarget)) leaveVideoPreview()
          }}
        >
          {selected || videoEngaged || posterFailed ? (
            <>
              <video
                key={data.outputUrl}
                ref={videoRef}
                src={videoUrl(data.outputUrl)}
                poster={thumbUrl(data.outputUrl, 720)}
                muted={muted}
                playsInline
                preload="metadata"
                onClick={clickVideo}
                onPlay={event => {
                  setMediaPlaying(true)
                  if (event.currentTarget.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) setPreviewPlayback('loading')
                }}
                onCanPlay={() => setPreviewPlayback('ready')}
                onError={event => {
                  if (!event.currentTarget.error || event.currentTarget.error.code === 1) return
                  setMediaPlaying(false)
                  setPreviewPlayback('failed')
                }}
                onPause={() => setMediaPlaying(false)}
                onEnded={() => {
                  setMediaPlaying(false)
                  setMediaTime(videoRef.current?.duration || 0)
                }}
                onTimeUpdate={(event) => setMediaTime(event.currentTarget.currentTime)}
                onLoadedMetadata={(event) =>
                  setMediaDuration(event.currentTarget.duration || 0)
                }
              />
              {previewPlayback !== 'ready' ? (
                <div className="sf-node-video-time sf-node-preview-notice nodrag" onPointerDown={event => event.stopPropagation()}>
                  {previewPlayback === 'failed' ? <>
                    <strong role="status">预览加载失败</strong>
                    <button type="button" aria-label="重试加载视频预览" title="重新加载已有视频，不会重新生成"
                      onClick={event => { event.stopPropagation(); void togglePlayback() }}>
                      <IconRefresh size={14} />
                      <b>重载预览</b>
                    </button>
                    {videoUrl(data.outputUrl) !== mediaUrl(data.outputUrl) && (
                      <button type="button" className="sf-node-original-video" onClick={event => {
                        event.stopPropagation()
                        editor.openMedia(mediaUrl(data.outputUrl), data.label || '视频预览', 'video')
                      }}>查看原片</button>
                    )}
                  </> : <strong role="status" className="is-loading">加载视频中</strong>}
                </div>
              ) : (
              <div className="sf-node-video-time nodrag">
                <button
                  type="button"
                  className="sf-node-video-toggle"
                  aria-label={mediaPlaying ? '暂停视频' : '播放视频'}
                  title={mediaPlaying ? '暂停' : '播放'}
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation()
                    void togglePlayback()
                  }}
                >
                  {mediaPlaying ? <IconPause size={11} /> : <IconPlay size={11} />}
                </button>
                <span className="sf-node-time-current">{formatClock(mediaTime)}</span>
                <div
                  className="sf-node-video-track"
                  role="slider"
                  aria-label="视频进度"
                  data-frame-time={!mediaPlaying && mediaTime > 0 ? formatFrameTime(mediaTime) : undefined}
                  title="拖动查看画面，方向键微调 0.1 秒，Shift + 方向键移动 1 秒"
                  tabIndex={0}
                  aria-valuemin={0}
                  aria-valuemax={Number(mediaDuration.toFixed(1))}
                  aria-valuenow={Number(mediaTime.toFixed(1))}
                  aria-valuetext={mediaTime.toFixed(2) + ' 秒'}
                  onKeyDown={event => {
                    const step = event.shiftKey ? 1 : 0.1
                    const time = videoRef.current?.currentTime ?? mediaTime
                    switch (event.key) {
                      case 'ArrowRight': case 'ArrowUp': inspectVideoTime(time + step); break
                      case 'ArrowLeft': case 'ArrowDown': inspectVideoTime(time - step); break
                      case 'Home': inspectVideoTime(0); break
                      case 'End': inspectVideoTime(mediaDuration); break
                      case ' ': void togglePlayback(); break
                      default: return
                    }
                    event.stopPropagation()
                    event.preventDefault()
                  }}
                  onPointerDown={(event) => {
                    event.stopPropagation()
                    event.currentTarget.setPointerCapture(event.pointerId)
                    seekMedia(event)
                  }}
                  onPointerMove={(event) => {
                    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                      seekMedia(event)
                    }
                  }}
                  onPointerUp={(event) => {
                    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                      event.currentTarget.releasePointerCapture(event.pointerId)
                    }
                  }}
                >
                  <i
                    style={{
                      width: `${mediaDuration ? Math.min(100, (mediaTime / mediaDuration) * 100) : 0}%`,
                    }}
                  />
                </div>
                <span className="sf-node-time-duration">{formatClock(mediaDuration)}</span>
                <button
                  type="button"
                  className="sf-node-frame"
                  aria-label="截帧"
                  title={ffFrame || '截取当前帧并创建图片节点'}
                  disabled={capturing || !!ffFrame}
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation()
                    void captureFrame()
                  }}
                >
                  {capturing ? <span className="sf-spin" /> : <IconImage size={12} />}
                </button>
                <div className="sf-node-volume-control">
                  <button
                    type="button"
                    className="sf-node-volume"
                    aria-label={muted ? '取消静音' : '静音'}
                    title={muted ? '取消静音' : '静音'}
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={(event) => {
                      event.stopPropagation()
                      toggleMuted()
                    }}
                  >
                    {muted || volume === 0 ? (
                      <IconVolumeOff size={12} />
                    ) : (
                      <IconVolume size={12} />
                    )}
                  </button>
                  <div
                    className="sf-node-volume-range"
                    role="slider"
                    aria-label="视频音量"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={Math.round((muted ? 0 : volume) * 100)}
                    tabIndex={0}
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={(event) => event.stopPropagation()}
                    onPointerDownCapture={(event) => {
                      event.currentTarget.setPointerCapture(event.pointerId)
                      seekVolume(event)
                    }}
                    onPointerMove={(event) => {
                      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                        seekVolume(event)
                      }
                    }}
                    onPointerUp={(event) => {
                      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                        event.currentTarget.releasePointerCapture(event.pointerId)
                      }
                    }}
                    onKeyDown={(event) => {
                      if (event.key.startsWith('Arrow') || event.key === 'Home' || event.key === 'End') event.stopPropagation()
                      if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
                        event.preventDefault()
                        changeVolume((muted ? 0 : volume) - 0.05)
                      } else if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
                        event.preventDefault()
                        changeVolume((muted ? 0 : volume) + 0.05)
                      } else if (event.key === 'Home') {
                        event.preventDefault()
                        changeVolume(0)
                      } else if (event.key === 'End') {
                        event.preventDefault()
                        changeVolume(1)
                      }
                    }}
                  >
                    <i style={{ width: `${Math.round((muted ? 0 : volume) * 100)}%` }} />
                  </div>
                </div>
              </div>
              )}
              {frozenFrame && (canvasInteracting || dragging) ? (
                <img
                  className="sf-node-video-freeze"
                  src={frozenFrame}
                  alt=""
                  draggable={false}
                />
              ) : null}
            </>
          ) : (
            <>
              {!posterLoaded && (
                <span className="sf-node-video-poster-placeholder" aria-hidden="true">
                  <IconVideo size={26} />
                </span>
              )}
              <img
                className="sf-node-video-poster"
                src={thumbUrl(data.outputUrl, previewThumbWidth)}
                alt={mediaPrompt || '视频首帧'}
                loading="lazy"
                decoding="async"
                draggable={false}
                onClick={() => editor.selectNode(id)}
                onDoubleClick={() =>
                  editor.openMedia(
                    videoUrl(data.outputUrl),
                    data.label || '视频预览',
                    'video',
                  )
                }
                onLoad={() => setPosterLoaded(true)}
                onError={() => setPosterFailed(true)}
              />
            </>
          )}
        </div>
      )}
      {data.audioUrl && (
        <div
          className="sf-node-audio nowheel"
          data-audio-playing={audioPlaying ? 'true' : 'false'}
        >
          <div
            className="sf-node-audio-wave"
            role="slider"
            aria-label="音频进度"
            aria-valuemin={0}
            aria-valuemax={Math.round(audioTotal)}
            aria-valuenow={Math.round(audioTime)}
            tabIndex={0}
            onPointerDown={(event) => {
              const audio = audioRef.current
              if (!audio || event.button !== 0) return
              const element = event.currentTarget
              const startX = event.clientX
              const startY = event.clientY
              const pointerId = event.pointerId
              const cancel = () => {
                window.removeEventListener('pointerup', finish, {
                  capture: true,
                })
                window.removeEventListener('pointercancel', cancel, {
                  capture: true,
                })
              }
              const finish = (up: PointerEvent) => {
                if (up.pointerId !== pointerId) return
                cancel()
                if (Math.hypot(up.clientX - startX, up.clientY - startY) <= 3) {
                  seekAudioAt(up.clientX, element, audio)
                }
              }
              window.addEventListener('pointerup', finish, { capture: true })
              window.addEventListener('pointercancel', cancel, { capture: true })
            }}
          >
            <div className="sf-node-audio-bars" aria-hidden="true">
              {audioBars.map((height, index) => (
                <i key={index} style={{ height: `${height}%` }} />
              ))}
            </div>
            <div
              className="sf-node-audio-bars is-progress"
              aria-hidden="true"
              style={{ clipPath: `inset(0 ${100 - audioProgress * 100}% 0 0)` }}
            >
              {audioBars.map((height, index) => (
                <i key={index} style={{ height: `${height}%` }} />
              ))}
            </div>
            <span
              className="sf-node-audio-playhead"
              style={{ left: `${audioProgress * 100}%` }}
              aria-hidden="true"
            />
          </div>
          <div className="sf-node-audio-controls">
            <span>{formatClock(audioTime)}</span>
            <button
              type="button"
              aria-label={audioPlaying ? '暂停音频' : '播放音频'}
              title={audioPlaying ? '暂停' : '播放'}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={() => void toggleAudioPlayback()}
            >
              {audioPlaying ? <IconPause size={13} /> : <IconPlay size={13} />}
            </button>
            <span>{formatClock(audioTotal)}</span>
          </div>
          <audio
            ref={audioRef}
            src={mediaUrl(data.audioUrl)}
            preload="metadata"
            onPlay={() => setAudioPlaying(true)}
            onPause={() => setAudioPlaying(false)}
            onEnded={() => {
              setAudioPlaying(false)
              setAudioTime(audioTotal)
            }}
            onDurationChange={(event) => {
              const duration = event.currentTarget.duration
              if (Number.isFinite(duration) && duration > 0) {
                setAudioDuration(duration)
              }
            }}
            onLoadedMetadata={(event) => {
              const duration = event.currentTarget.duration
              if (Number.isFinite(duration) && duration > 0) {
                setAudioDuration(duration)
              }
            }}
            onTimeUpdate={(event) => setAudioTime(event.currentTarget.currentTime)}
          />
        </div>
      )}
      {!isGroup && !hasMedia && mediaNode && (
        <div
          className={`sf-node-placeholder nowheel${status === 'running' ? ' running' : ''}`}
          style={{ aspectRatio: mediaRatio }}
        >
          {!dynamic && !waitingForRun && status !== 'failed' && (data.nodeType === 'video_generation' && status === 'idle'
            && !isWorkspaceProjection && !hasUpstreamText && promptSource.trim() && !promptSource.includes('<d>')
            ? <CanvasVideoDraft data={data} />
            : (
            <div className={`sf-node-placeholder-center${data.nodeType === 'project_asset' && data.project_asset_id ? ' cv-asset-empty' : ''}`}>
                <span className="sf-node-placeholder-icon">{data.nodeType === 'project_asset' && data.project_asset_id
                  ? data.asset_kind === 'character' ? <LcUserRound size={22} /> : data.asset_kind === 'scene' ? <LcMountain size={22} /> : <LcPackage size={22} />
                  : nodeIcon(data.nodeType, 22)}</span>
                {data.nodeType === 'image_generation' || data.nodeType === 'video_generation' ? (
                  status === 'pending' || status === 'queued' ? <em>{statusText(status)}</em>
                    : <em className="cv-empty-hint">{hasUpstreamText
                      ? data.nodeType === 'image_generation' ? '已引用上游文本，可直接生成图片' : '已引用上游文本，可直接生成视频'
                      : data.nodeType === 'video_generation' && String(data.prompt || '').trim()
                      ? `${composerDuration} 秒 · 视频待生成`
                      : selected
                      ? `在下方输入${data.nodeType === 'image_generation' ? '画面' : '视频'}描述，或把参考图拖到这里`
                      : data.nodeType === 'video_generation' ? '选中后设置镜头、时长和声音'
                      : '选中后在下方输入描述，或拖入参考图'}</em>
                ) : <>
                {/* 素材节点有「生成形象图 / 场景图 / 素材图」按钮时，标题和「待生成图片」说的是同一件事，只留按钮 */}
                {/* 11-25：没图的素材节点按类型显示图标 + 名字 + 「角色素材 · 未生成」，生成按钮只在悬停 / 选中时出现（.cv-asset-empty） */}
                {data.nodeType === 'project_asset' && data.project_asset_id && !RUN_ACTIVE.has(status) && status !== 'pending' && status !== 'queued' ? (
                  <span className="cv-asset-empty-meta">
                    <b>{data.label || '未命名素材'}</b>
                    <em>{data.asset_kind === 'character' ? '角色' : data.asset_kind === 'scene' ? '场景' : '道具'}素材 · 未生成</em>
                  </span>
                ) : null}
                {data.nodeType === 'project_asset' && data.project_asset_id && !RUN_ACTIVE.has(status) && status !== 'pending' && status !== 'queued' ? null : <>
                <b>
                  {data.nodeType === 'audio_generation'
                        ? '生成音频'
                      : data.nodeType === 'comfyui'
                        ? 'ComfyUI'
                      : data.nodeType === 'output'
                        ? '成片输出'
                        : data.project_asset_id ? '生成画面' : '项目素材'}
                </b>
                <em>
                  {status === 'pending'
                    ? '上游完成后自动开始'
                    : status === 'queued'
                      ? '队列空出后自动开始'
                      : nodeSummary(data)}
                </em>
                </>}
                {data.nodeType === 'project_asset' && data.project_asset_id && !RUN_ACTIVE.has(status) ? (
                  <button
                    type="button"
                    className="cv-gen-portrait nodrag"
                    disabled={generationBusy || !String(data.prompt || '').trim()}
                    title={generationBusy
                      ? '已有生成任务正在进行，完成后再试'
                      : !String(data.prompt || '').trim()
                        ? '这个素材还没有描述：选中后在下方写一句外观描述再生成'
                        : '用这个素材的描述直接生成图片'}
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={(event) => {
                      event.stopPropagation()
                      editor.requestNodeGeneration(id)
                    }}
                  >
                    <ImagePlus size={14} />
                    {data.asset_kind === 'character' ? '生成形象图' : data.asset_kind === 'scene' ? '生成场景图' : '生成素材图'}
                  </button>
                ) : null}
                </>}
            </div>
          ))}
        </div>
      )}
      {/* 占位图会裁掉缩放后的操作按钮。失败提示独立于占位图，保留旧媒体时只显示一个入口。 */}
      {!isGroup && mediaNode && status === 'failed' && !dynamic ? (
        <CanvasNodeFailure
          key={failedTaskId}
          previous={hasMedia}
          error={String(runFailure || data.last_failure?.error || '')}
          failedAt={runFailure ? null : data.last_failure?.failed_at}
          taskId={failedTaskId}
          busy={generationBusy}
          savingRetry={editor.savingRetry}
          onRetry={() => {
            if ((data.toolbar_job as { tool?: string } | undefined)?.tool === 'describe') {
              emitNodeAction({ id, action: 'retry-describe' })
              return
            }
            editor.requestNodeGeneration(id, 'retry')
          }}
        />
      ) : null}
      {!isGroup && (hasMedia || mediaNode) && (dynamic || waitingForRun) ? (
        <div className="sf-node-generation-overlay nodrag">
          <div className="sf-node-generation-status" role="status">
            <b>{stage || statusText(status)}</b>
            {dynamic && showProgress && progress > 0 && <small>{Math.round(progress)}%</small>}
            {dynamic && <ElapsedClock startedAt={data.run_state?.started_at} />}
          </div>
          {dynamic && <div className="sf-node-generation-track" aria-hidden="true">
            {showProgress && progress > 0
              ? <span className="is-determinate" style={{ transform: `scaleX(${progress / 100})` }} />
              : <span className="indeterminate" />}
          </div>}
          <button
            type="button"
            aria-label="停止生成"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation()
              editor.cancelNodeGeneration(id)
            }}
          >
            停止
          </button>
        </div>
      ) : null}
      {showEditor &&
        !isGroup &&
        !isPrompt &&
        data.nodeType !== 'audio_generation' &&
        data.nodeType !== 'image_generation' &&
        data.nodeType !== 'video_generation' &&
        data.nodeType !== 'project_asset' &&
        data.nodeType !== 'comfyui' && (
        <NodeInlineSettings id={id} data={data} editor={editor} />
      )}
      {showEditor &&
        !isGroup &&
        isMediaComposer && (
          <div
            className={`sf-node-composer nodrag nowheel${textExpanded ? ' is-text-expanded' : ''}${clipVideo ? ' is-clip' : ''}${composerHeight ? ' has-custom-height' : ''}${composerResize !== null ? ' is-resizing' : ''}`}
            style={composerHeight ? ({ '--composer-prompt-h': `${composerHeight}px` } as CSSProperties) : undefined}
            aria-label={
              data.nodeType === 'video_generation'
                ? '视频生成编辑器'
                : data.nodeType === 'audio_generation'
                  ? '音频生成编辑器'
                : data.nodeType === 'comfyui'
                  ? 'ComfyUI 生成编辑器'
                : data.nodeType === 'project_asset'
                  ? '项目素材编辑器'
                  : '图像生成编辑器'
            }
            onPointerDown={(event) => {
              event.stopPropagation()
              // 收起时按钮拿到焦点会撑高输入框，松手已不在原按钮上。编辑中则保留正常失焦保存。
              if ((event.target as Element).closest('button') && !event.currentTarget.matches(':focus-within')) {
                event.preventDefault()
              }
            }}
            onClick={(event) => event.stopPropagation()}
          >
            <span className="sf-node-composer-grip" aria-hidden="true" />
            {!isLocalAsset ? (
              <div className="sf-node-composer-aux">
                <div className="sf-node-composer-media">
                  {/* 11-26：工作台同步来的片段（workspace_id）首尾帧连线不会保存、出片也不用，不显示这两个槽 */}
                  {frameSlots.length ? (
                    <div className="sf-node-frame-inputs" aria-label={t8 ? '开场参考图' : '首尾帧输入'}>
                      <input type="file" ref={frameInputRef} accept="image/png,image/jpeg,image/webp,image/gif" hidden
                        onChange={event => {
                          const input = event.currentTarget
                          const role = input.dataset.role
                          if (role === 'first_frame' || role === 'tail_frame') editor.importFrame(id, input.files, role)
                          input.value = ''
                        }} />
                      {frameSlots.map(({ role, source, asset }) => {
                        const label = t8 && role === 'first_frame' ? '开场' : railRoleLabels[role]
                        const continuity = source && source.role === 'continuity'
                        const action = source ? `定位${continuity ? '接戏视频' : label} ${source.label}` : `上传${label}`
                        return source ? (
                          <div key={role} className="sf-node-frame-link" data-canvas-input-role={role}>
                            {asset && <div className="sf-node-composer-refs">
                              <ReferenceTray assets={[asset]} onOpen={openReference}
                                onMention={asset.type === 'image' ? image => composerPromptRef.current?.insertConnectedReference(image) : undefined} />
                            </div>}
                            <button type="button" className="sf-node-frame-slot is-linked"
                              data-ro-ok title={t8 ? (role === 'tail_frame' ? '晨羽 T8 不支持指定尾帧，请断开这条连线' : '作为开场参考图发送，不锁定第一帧') : action} aria-label={action}
                              onClick={() => editor.focusNode(source.id)}>
                              <span>{continuity ? '接戏' : label}</span>
                            </button>
                            <button type="button" className="sf-node-frame-disconnect"
                              aria-label={`断开${continuity ? '接戏视频' : label} ${source.label}`}
                              title="断开连线，保留源节点" onPointerDown={event => event.preventDefault()}
                              onClick={() => asset ? removeComposerReference(asset, source.edgeId) : editor.removeReference(source.edgeId)}>
                              <IconClose size={11} />
                            </button>
                          </div>
                        ) : (
                          <button type="button" key={role} className="sf-node-frame-slot" data-canvas-input-role={role}
                            aria-label={action} title={t8 ? '上传开场参考图，不锁定第一帧' : `${label}：点击上传、拖入图片或连接图片节点`}
                            onClick={() => {
                              const input = frameInputRef.current
                              if (!input) return
                              input.dataset.role = role
                              input.click()
                            }}>
                            <IconPlus size={12} /><span>{label}</span>
                          </button>
                        )
                      })}
                    </div>
                  ) : null}
                  {isV2V && !isWorkspaceProjection ? (
                    <SourceVideoSlot
                      targetId={id}
                      asset={sourceVideoAsset}
                      edgeId={sourceVideoEdgeId}
                      editor={editor}
                      uploading={sourceVideoUploading}
                      onUpload={uploadSourceVideo}
                    />
                  ) : null}
                  {!isWorkspaceProjection && !isProjectAsset ? (
                    <div className="sf-node-composer-refs">
                    <ReferenceTray
                      assets={references}
                      onOpen={openReference}
                      onRemove={removeComposerReference}
                      onMention={isCharacterSwap
                        ? undefined
                        : (asset) => composerPromptRef.current?.insertConnectedReference(asset)}
                    />
                    <button
                      type="button"
                      className="sf-node-composer-upload"
                      aria-label={isCharacterSwap ? '上传目标角色图' : isV2V || t8 ? '上传参考图片或音频' : '上传参考素材'}
                      title={
                        t8 ? '晨羽 T8 最多支持 9 张图片（含开场参考）和 3 段音频' : isCharacterSwap ? '上传一张目标角色参考图' : isV2V
                          ? '上传参考图片或音频；动作源视频请使用左侧专用槽'
                          : '上传图片、视频或音频并引用到当前节点'
                      }
                      disabled={referenceUploading}
                      onClick={() => referenceInputRef.current?.click()}
                    >
                      {referenceUploading ? (
                        <span className="sf-spin" />
                      ) : (
                        <IconPlus size={16} />
                      )}
                    </button>
                    </div>
                  ) : null}
                  {isWorkspaceProjection && referenceAssets.length ? (
                    /* 工作台投影的片段：只读显示这一段连着的素材（就是画布上连进来的那几条紫线），不能断线、不能上传 */
                    <div className="sf-node-composer-refs is-readonly" title="这一段用到的素材，要改请到剧本工作台里改">
                      <ReferenceTray
                        assets={referenceAssets}
                        onOpen={(asset) => {
                          if (asset.type === 'audio') return
                          editor.openMedia(
                            mediaUrl(asset.url || asset.thumbnail_url),
                            asset.title ||
                              (asset.type === 'video' ? '参考视频' : '参考图'),
                            asset.type === 'video' ? 'video' : 'image',
                          )
                        }}
                      />
                      <span className="sf-node-composer-refs-note">
                        {referenceAssets.length > 1 ? `${referenceAssets.length} 个素材 · 在工作台里改` : '素材在工作台里改'}
                      </span>
                    </div>
                  ) : isWorkspaceProjection ? (
                    /* 打磨16：一个素材都没有时以前什么都不显示，看不出是没连还是没读到 */
                    <span className="sf-node-composer-refs-note is-empty" title="这一段在工作台里没连素材，或者连的素材还没出图">
                      没有可显示的关联素材
                    </span>
                  ) : null}
                </div>
                <div className="sf-node-composer-aux-actions">
                  {frameSlots.length > 0 && !isV2V && (
                    <button type="button" className="sf-plan-next-shot" aria-label="新建下一镜" aria-haspopup="dialog"
                      title="新建下一镜 · 接动作、反打、换场或空镜" onClick={() =>
                        editor.planNextShot(id, durationPresets(data.execution_engine === 'comfyui' ? undefined : videoSpecs.duration))}>
                      <StepForward size={14} /><span>下一镜</span>
                    </button>
                  )}
                  {h3Video ? (
                    <div className="sf-node-prompt-language" role="group" aria-label="提示词语言">
                      <button type="button" aria-pressed={!showEnglish} onClick={() => setEnglishWorkflow(undefined)}>
                        中文
                      </button>
                      <button type="button" aria-pressed={showEnglish} onClick={() => setEnglishWorkflow(h3Target)}>
                        English
                      </button>
                    </div>
                  ) : supportsPromptOptimization ? (
                    <button
                      type="button"
                      className="sf-node-composer-optimize"
                      aria-label="AI 优化提示词"
                      title="AI 优化提示词"
                      onClick={() => editor.optimizePrompt(id)}
                      disabled={optimizing || !String(data.prompt || '').trim()}
                    >
                      {optimizing ? (
                        <span className="sf-spin" />
                      ) : (
                        <IconWand size={14} />
                      )}
                    </button>
                  ) : null}
                  {optimized && data.optimization_status === 'optimized' && !h3Video && !isWorkspaceProjection && (
                    <button type="button" className="sf-node-composer-textsize" aria-label="恢复原文"
                      title="恢复 AI 优化前的提示词" disabled={optimizing} onClick={() => editor.restorePrompt(id)}>
                      <IconUndo size={14} />
                    </button>
                  )}
                  {isProjectAsset || (textExpanded && !isWorkspaceProjection && !isCharacterSwap && data.nodeType !== 'comfyui') ? (
                    <button type="button" className="sf-node-composer-textsize" aria-haspopup="dialog"
                      aria-label={isProjectAsset ? '编辑素材详情' : '完整编辑'}
                      title={isProjectAsset ? '编辑素材详情' : '完整编辑提示词与参数'}
                      onClick={() => editor.expandNode(id)}>
                      <Maximize2 size={14} />
                    </button>
                  ) : null}
                  {!isCharacterSwap ? <button
                    type="button"
                    className="sf-node-composer-textsize"
                    aria-label={textExpanded ? '收起提示词' : '放大提示词编辑'}
                    title={textExpanded ? '收起提示词' : '放大提示词编辑'}
                    aria-pressed={textExpanded}
                    onClick={() => setTextExpanded(!textExpanded)}
                  >
                    <IconExpand size={14} />
                  </button> : null}
                </div>
              </div>
            ) : null}
            {frameSlots.length > 0 && <VideoShotSummary id={id} data={data} editor={editor} />}
            {hasUpstreamText ? (
              <div className="sf-composer-text-sources nowheel" role="group" aria-label="生成时引用的文本">
                {editor.textSources.map(item => (
                  <button type="button" key={item.id} data-ro-ok
                    aria-label={`查看上游文本：${item.label}`}
                    title={`生成时自动引用，点击回到「${item.label}」编辑正文\n${item.text}`}
                    onClick={() => editor.focusNode(item.id)}>
                    <PenLine size={13} />
                    <span>{item.label}</span>
                    <span>{item.text}</span>
                    <ArrowRight size={13} />
                  </button>
                ))}
              </div>
            ) : null}
            {showEnglish ? (
              <div className="sf-node-prompt-shell">
                <textarea
                  className="sf-node-prompt-input nodrag nowheel"
                  aria-label={englishDraft ? '英文提示词预览' : '上次提交的英文提示词'}
                  value={englishDraft || lastEnglish || ''}
                  placeholder={isChenyuT8(h3Target) ? '生成后可查看实际提交给晨羽 T8 的英文提示词' : '生成后可查看实际提交给 ComfyUI 的英文提示词'}
                  readOnly
                />
                <button
                  type="button"
                  className="sf-node-composer-optimize"
                  aria-label="生成英文预览"
                  title="生成英文预览"
                  onClick={() => editor.optimizePrompt(id)}
                  disabled={optimizing || !String(data.prompt || '').trim()}
                >
                  {optimizing ? <span className="sf-spin" /> : <IconWand size={14} />}
                </button>
              </div>
            ) : !isCharacterSwap ? <div
              className={`sf-node-prompt-shell${
                referenceAssets.length > 0 ? ' has-references' : ''
              }${isWorkspaceProjection ? ' is-workspace-projection' : ''}`}
            >
              <PromptTextarea
                ref={composerPromptRef}
                id={id}
                data={composerData}
                editor={editor}
                referenceTray={false}
                autoGrow
                ariaLabel={
                  data.nodeType === 'video_generation'
                    ? '视频提示词'
                    : data.nodeType === 'audio_generation'
                      ? '音乐提示词'
                    : data.nodeType === 'comfyui'
                      ? 'ComfyUI 提示词'
                    : data.nodeType === 'project_asset'
                      ? '素材提示词'
                      : '图像提示词'
                }
                placeholder={
                  hasUpstreamText
                    ? data.nodeType === 'audio_generation'
                      ? '补充曲风、配器或节奏（选填）'
                      : data.nodeType === 'image_generation'
                        ? '补充构图、光线或画面风格（选填）'
                        : '补充镜头运动、节奏或声音（选填）'
                    : data.nodeType === 'project_asset'
                      ? '描述这个项目素材的画面和用途'
                    : data.nodeType === 'audio_generation'
                      ? '描述曲风、情绪、配器、节奏和使用场景'
                    : data.nodeType === 'comfyui'
                      ? '描述工作流要生成的画面，可 @ 引用上游素材'
                    : data.nodeType === 'video_generation'
                      ? '添加参考素材、输入文字，自由组合。例如：@图片1 的人物在雨夜回头，镜头缓慢推近'
                    : '描述任何你想生成的画面，可 @ 引用参考素材'
                }
              />
              <button
                type="button"
                className="sf-node-composer-resize nodrag nowheel"
                title="拖动调整提示词框高度（双击恢复自动）"
                aria-label="调整提示词框高度"
                onMouseDown={(event) => event.preventDefault()}
                onPointerDown={(event) => {
                  if (event.button !== 0) return
                  event.preventDefault()
                  event.stopPropagation()
                  const input = event.currentTarget.parentElement?.querySelector<HTMLElement>('.sf-node-prompt-input, .sf-node-prompt-rich')
                  if (!input) return
                  composerResizeRef.current = {
                    pointerId: event.pointerId,
                    y: event.clientY,
                    height: input.offsetHeight,
                    scale: input.getBoundingClientRect().height / (input.offsetHeight || 1),
                  }
                  setComposerResize(input.offsetHeight)
                  event.currentTarget.setPointerCapture(event.pointerId)
                }}
                onPointerMove={(event) => {
                  const height = composerResized(event)
                  if (height) setComposerResize(height)
                }}
                onPointerUp={(event) => {
                  const height = composerResized(event)
                  composerResizeRef.current = null
                  if (height) editor.updateNode(id, { composer_height: height })
                  setComposerResize(null)
                  if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
                }}
                onLostPointerCapture={() => {
                  if (!composerResizeRef.current) return
                  composerResizeRef.current = null
                  setComposerResize(null)
                }}
                onDoubleClick={() => editor.updateNode(id, { composer_height: undefined })}
              />
            </div> : null}
            {candidate && !h3Video ? (
              <PromptSuggestion candidate={candidate} data={data} editor={editor} />
            ) : null}
            {!isProjectAsset && !isWorkspaceProjection ? (
              <input
                ref={referenceInputRef}
                type="file"
                accept={isCharacterSwap ? 'image/*' : isV2V || t8 ? 'image/*,audio/*' : 'image/*,video/*,audio/*'}
                aria-label="选择参考素材文件"
                multiple={!isCharacterSwap}
                hidden
                onChange={(event) => {
                  const files = Array.from(event.currentTarget.files || [])
                  event.currentTarget.value = ''
                  void uploadReferences(files)
                }}
              />
            ) : null}
            <div className="sf-node-composer-foot">
              <div className="sf-node-composer-tools">
                  <>
                    {!isLocalAsset && ['image_generation', 'video_generation', 'audio_generation', 'project_asset'].includes(
                      data.nodeType,
                    ) ? (
                      <div className="sf-node-composer-model" ref={modelPickerRef}>
                        <ModelPicker
                          key={modelRevision}
                          preserveUnavailable
                          extraWorkflowStatus={isWorkspaceProjection || data.nodeType === 'audio_generation' ? undefined : workflowStatus}
                          onReadinessChange={isWorkspaceProjection ? undefined : setModelState}
                          onSpecs={data.nodeType === 'video_generation' ? setVideoSpecs : undefined}
                          scene={isProjectAsset ? 'image_generation' : data.nodeType}
                          value={generationPickerValue(data)}
                          onChange={(modelStr) =>
                            editor.updateNode(
                              id,
                              generationPickerPatch(modelStr, composerWorkflows),
                            )
                          }
                          autoDefault={isWorkspaceProjection || data.nodeType === 'audio_generation' ? false : 'scene'}
                          modelFilter={
                            data.nodeType === 'audio_generation'
                              ? (model) =>
                                  model.capabilities.audio_protocol === 'acemusic'
                              : undefined
                          }
                          emptyLabel={
                            data.nodeType === 'audio_generation'
                              ? '先在「服务与模型」里配 ACE Music'
                              : '暂无可用模型'
                          }
                          extraOptions={isWorkspaceProjection ? [] : comfyWorkflowOptions(
                            composerWorkflows,
                            data.nodeType === 'image_generation' ? 'image' : 'video',
                          )}
                          dark
                        />
                      </div>
                    ) : data.nodeType === 'comfyui' ? (
                      <span className="sf-node-composer-engine">ComfyUI</span>
                    ) : null}
                    {isCharacterSwap ? (
                      <div className="sf-node-composer-model">
                      <ChipSelect value={String(data.params?.swap_resolution || '480p')}
                        options={['480p', '736p'].map((value) => ({ value, label: value }))}
                        onChange={(value) => editor.updateParam(id, 'swap_resolution', value)}
                        title="替换清晰度" dark />
                      </div>
                    ) : (isProjectAsset && !isLocalAsset) || data.nodeType === 'image_generation' ||
                    data.nodeType === 'video_generation' ? (
                      <>
                        <button
                          type="button"
                          className={`sf-node-composer-param is-format-summary${quickSettings === 'format' ? ' open' : ''}`}
                          aria-label={`画面比例 ${composerRatio}，清晰度 ${composerQualityLabel}`}
                          aria-expanded={quickSettings === 'format'}
                          onClick={() => {
                            setSettingsOpen(false)
                            setQuickSettings((current) =>
                              current === 'format' ? null : 'format',
                            )
                          }}
                        >
                          <span>{composerRatio} {composerQualityLabel}</span>
                          <IconChevron size={10} />
                        </button>
                        {data.nodeType === 'video_generation' && !isWorkspaceProjection ? (
                          <button
                            type="button"
                            className={`sf-node-composer-param${quickSettings === 'timing' ? ' open' : ''}`}
                            aria-label={`视频时长 ${composerDuration} 秒，${audioLabel}`}
                            title={`视频时长与声音 · ${audioLabel}`}
                            aria-expanded={quickSettings === 'timing'}
                            onClick={() => {
                              setSettingsOpen(false)
                              setQuickSettings((current) =>
                                current === 'timing' ? null : 'timing',
                              )
                            }}
                          >
                            <span>{composerDuration}s</span>
                            {audioSource ? <AudioLines size={12} /> : audioEnabled ? <IconVolume size={12} /> : <IconVolumeOff size={12} />}
                            <IconChevron size={10} />
                          </button>
                        ) : null}
                      </>
                    ) : data.nodeType === 'audio_generation' ||
                      data.nodeType === 'comfyui' ? (
                      <button
                        type="button"
                        className={`sf-node-composer-settings-toggle${settingsOpen ? ' open' : ''}`}
                        aria-label={`生成参数 ${composerSettingsSummary(data)}`}
                        aria-expanded={settingsOpen}
                        onClick={() => {
                          setQuickSettings(null)
                          setSettingsOpen((open) => !open)
                        }}
                      >
                        <IconGear size={13} />
                        <span>{composerSettingsSummary(data)}</span>
                        <IconChevron size={11} />
                      </button>
                    ) : null}
                  </>
              </div>
              <div className="sf-node-composer-end">
                {!isLocalAsset && !isCharacterSwap && !hasUpstreamText && !composerData.prompt?.trim() ? (
                  <span className="sh-need-prompt" role="status">请输入提示词</span>
                ) : null}
                {!isProjectAsset && !isCharacterSwap ? (
                  <button
                    type="button"
                    className="sf-node-composer-mention"
                    aria-label="插入项目图片引用"
                    title="插入项目图片引用"
                    onPointerDown={(event) => event.preventDefault()}
                    onClick={() => composerPromptRef.current?.insertMention()}
                  >
                    @
                  </button>
                ) : null}
                  <button
                    type="button"
                    className="sf-node-composer-send"
                    data-model-action={modelAction}
                    disabled={generationBlocked}
                    aria-label={sendLabel}
                    title={sendLabel}
                    onClick={() => {
                      if (isLocalAsset) return editor.clearSelection()
                      if (modelAction === 'configure') return openSettings('models')
                      if (modelAction === 'retry') return void window.dispatchEvent(new Event(REFRESH_MODELS_EVENT))
                      if (modelAction === 'choose') return modelPickerRef.current?.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')?.click()
                      editor.requestNodeGeneration(id, hasGeneratedResult ? 'regenerate' : 'generate')
                    }}
                  >
                    {isLocalAsset ? <IconCheck size={16} /> : generationBlocked ? <span className="sf-spin" />
                      : modelAction === 'configure' ? <IconGear size={16} />
                      : modelAction === 'retry' ? <IconRefresh size={16} />
                      : modelAction === 'choose' ? <IconChevron size={16} />
                      : <IconArrowUp size={16} />}
                  </button>
              </div>
              {quickSettings &&
              (isProjectAsset || data.nodeType === 'image_generation' ||
                data.nodeType === 'video_generation') ? (
                <div
                  className={`sf-node-settings-popover is-quick is-${quickSettings}`}
                  role="dialog"
                  aria-label={
                    quickSettings === 'format' ? '比例与清晰度' : '视频时长与声音'
                  }
                  onPointerDown={(event) => event.stopPropagation()}
                >
                  <button
                    type="button"
                    className="sf-node-settings-popover-close"
                    aria-label="关闭生成参数"
                    onClick={() => setQuickSettings(null)}
                  >
                    <IconClose size={13} />
                  </button>
                  <NodeInlineSettings
                    id={id}
                    data={isProjectAsset ? { ...data, nodeType: 'image_generation' } : data}
                    editor={editor}
                    videoSpecs={data.execution_engine !== 'comfyui' ? videoSpecs : undefined}
                    hideModel
                    sections={
                      quickSettings === 'format'
                        ? isProjectAsset || data.nodeType === 'image_generation'
                          ? ['ratio', 'size']
                          : ['ratio', 'resolution']
                        : ['duration', 'audio']
                    }
                  />
                </div>
              ) : null}
              {!isProjectAsset && settingsOpen ? (
                <div
                  className="sf-node-settings-popover"
                  role="dialog"
                  aria-label="生成参数面板"
                  onPointerDown={(event) => event.stopPropagation()}
                >
                  <div className="sf-node-settings-popover-head">
                    <span>生成参数</span>
                    <button
                      type="button"
                      aria-label="关闭生成参数"
                      onClick={() => setSettingsOpen(false)}
                    >
                      <IconClose size={13} />
                    </button>
                  </div>
                  <NodeInlineSettings id={id} data={data} editor={editor} hideModel />
                </div>
              ) : null}
            </div>
          </div>
        )}
      {!isGroup &&
        !isMediaComposer &&
        data.run_state?.task_id && (
        <div className="sf-node-foot">
          <span>任务 {data.run_state.task_id.slice(0, 6)}</span>
        </div>
      )}
    </div>
  )
})

function ParamSection({
  title,
  hint,
  children,
  className = '',
}: {
  title: string
  hint?: string
  children: ReactNode
  className?: string
}) {
  return (
    <section className={`sf-param-section${className ? ` ${className}` : ''}`}>
      <div className="sf-param-section-head">
        <span>{title}</span>
        {hint ? <small>{hint}</small> : null}
      </div>
      {children}
    </section>
  )
}

function ParamChoiceGrid({
  value,
  options,
  onChange,
}: {
  value: string
  options: { value: string; label: string }[]
  onChange: (value: string) => void
}) {
  return (
    <div className="sf-param-choice-grid">
      {options.map((option) => {
        const ratio = option.value === 'auto' ? 1.8 : Number(option.value.split(':')[0]) / Number(option.value.split(':')[1])
        const safeRatio = Number.isFinite(ratio) ? ratio : 1.8
        const shapeWidth = safeRatio >= 1 ? 22 : Math.max(8, Math.round(22 * safeRatio))
        const shapeHeight = safeRatio >= 1 ? Math.max(8, Math.round(22 / safeRatio)) : 22
        return (
          <button
            key={option.value}
            type="button"
            className={`sf-param-choice${option.value === value ? ' on' : ''}`}
            aria-pressed={option.value === value}
            onClick={() => onChange(option.value)}
          >
            <span
              className="sf-param-ratio-shape"
              style={{ width: shapeWidth, height: shapeHeight }}
            />
            <b>{option.label}</b>
          </button>
        )
      })}
    </div>
  )
}

function ParamSegments({
  value,
  options,
  onChange,
}: {
  value: string
  options: { value: string; label: string }[]
  onChange: (value: string) => void
}) {
  return (
    <div className="sf-param-segments">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          className={option.value === value ? 'on' : ''}
          aria-pressed={option.value === value}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  )
}

type InlineSettingSection =
  | 'engine'
  | 'model'
  | 'ratio'
  | 'size'
  | 'resolution'
  | 'duration'
  | 'audio'

function VoiceInputSettings({ id, data, editor }: { id: string; data: FlowData; editor: CanvasEditorActions }) {
  const inputs = editor.upstream.filter(isAudioInput)
  if (!inputs.length) return null
  const actors = shotVoiceActors(data, editor.textSources.map(item => item.text))
  const assigned = inputs.filter(item => item.role === 'voice_reference')
  const mode = data.params?.audio_mode
  const muted = mode === 'silent' || mode === 'singing' || data.params?.generate_audio === false
  const problem = assigned.some(item => !actors.includes(item.voiceActor || '')) ? '台词已变，请重新选择角色'
    : assigned.length && assigned.length < inputs.length ? '角色音色与演唱不能混用，请分别指定角色'
    : assigned.length && !isH3VideoNode(data, editor.comfyWorkflows) && data.execution_engine !== 'comfyui' && actors.length > 1 ? '多人音色请拆镜或选用 H3 工作流'
    : ''
  return (
    <div className="sf-voice-inputs">
      {inputs.map(item => (
        <div key={item.edgeId} className="sf-voice-input-row">
          <div>
            {item.audioUrl && <VoicePlayButton url={item.audioUrl} label={item.label} stopOnUnmount />}
            <span title={item.label}>{item.label}</span>
          </div>
          <select aria-label={'音频用途 ' + item.label} value={item.voiceActor || ''}
            onChange={event => editor.setVoiceActor(item.edgeId, event.target.value)}>
            <option value="">演唱或伴奏</option>
            {item.voiceActor && !actors.includes(item.voiceActor) && (
              <option value={item.voiceActor}>{item.voiceActor} · 待核对</option>
            )}
            {actors.map(actor => (
              <option key={actor} value={actor} disabled={assigned.some(other => other.edgeId !== item.edgeId && other.voiceActor === actor)}>
                {actor} · 音色
              </option>
            ))}
          </select>
        </div>
      ))}
      <small className={problem ? 'warning' : ''}>
        {problem || (assigned.length ? '只借音色，按本镜台词发声' : actors.length ? '选角色可只借音色，保留本镜台词' : '用「角色名：台词」指定音色归属')}
      </small>
      {assigned.length > 0 && muted && (
        <button type="button" onClick={() => editor.updateNode(id, { params: {
          ...data.params, generate_audio: true, audio_mode: mode === 'voiceover' ? 'voiceover' : 'dialogue',
        } })}>开启台词声音</button>
      )}
    </div>
  )
}

function NodeInlineSettings({
  id,
  data,
  editor,
  compact = false,
  hideModel = false,
  sections,
  videoSpecs,
}: {
  id: string
  data: FlowData
  editor: CanvasEditorActions
  compact?: boolean
  hideModel?: boolean
  sections?: InlineSettingSection[]
  videoSpecs?: Record<string, string[] | number[]>
}) {
  const params = data.params || {}
  const model = generationPickerValue(data)
  const t8 = isChenyuT8(model)
  const durations = durationPresets(t8 ? [3, 5, 8, 10, 12, 15] : videoSpecs?.duration)
  function presetHint(field: 'ratio' | 'resolution', fallback: string) {
    const choices = videoSpecs?.[field]
    const value = String(params[field] || fallback).toLowerCase()
    if (choices?.length && !choices.some(item => String(item).toLowerCase() === value)) {
      return `模型预设 ${choices.join(' / ')}`
    }
  }
  const audioSource = videoAudioSource(data, editor)
  const autoVoice = audioSource === '声音由工作流控制' && params.audio_mode !== 'silent' &&
    (Boolean(params.speaker) || editor.upstream.some(item => item.role === 'continuity'))
  const imageWorkflows = editor.comfyWorkflows.filter(
    (workflow) => workflow.output_type === 'image',
  )
  const videoWorkflows = editor.comfyWorkflows.filter(
    (workflow) => workflow.output_type === 'video',
  )
  const shows = (section: InlineSettingSection) =>
    !sections || sections.includes(section)
  const sizeByModel = useSizeDecidedByModel(
    generationPickerValue(data),
    data.nodeType === 'image_generation' && data.execution_engine !== 'comfyui' && shows('size'),
  )
  /* B1（打磨 4）：清晰度下面标实际像素，跟着画幅变 */
  const sizePx = useImageSizePixels(
    generationPickerValue(data),
    data.nodeType === 'image_generation' && data.execution_engine !== 'comfyui' && shows('size'),
  )
  const sizePxText = tierPixels(sizePx, String(params.size || '2K'), String(params.ratio || '9:16'))
  return (
    <div
      className={`sf-node-settings nodrag nowheel${compact ? ' compact' : ''}`}
      onPointerDown={(event) => event.stopPropagation()}
    >
      {data.nodeType === 'image_generation' && (
        <>
          {shows('engine') ? (
            <ParamSection title="生成方式">
              <select
                aria-label="图像生成方式"
                value={data.execution_engine || 'shotfilm'}
                onChange={(event) => {
                  const execution_engine = event.target.value as
                    | 'shotfilm'
                    | 'comfyui'
                  editor.updateNode(id, {
                    execution_engine,
                    ...(execution_engine === 'comfyui' &&
                    !imageWorkflows.some((workflow) => workflow.id === data.workflow_id) &&
                    imageWorkflows[0]
                      ? { workflow_id: imageWorkflows[0].id }
                      : {}),
                  })
                }}
              >
                <option value="shotfilm">ShotFilm 模型</option>
                <option value="comfyui">ComfyUI 图片工作流</option>
              </select>
            </ParamSection>
          ) : null}
          {shows('engine') && data.execution_engine === 'comfyui' ? (
            <ComfyEngineFields
              id={id}
              data={data}
              editor={editor}
              outputType="image"
              workflows={imageWorkflows}
            />
          ) : shows('model') && !hideModel ? (
            <ParamSection title="模型">
              <ModelPicker
                preserveUnavailable
                scene="image_generation"
                autoDefault={data.workspace_id ? false : 'scene'}
                value={generationPickerValue(data)}
                onChange={(modelStr) => editor.updateNode(id, { model_str: modelStr })}
                dark
              />
            </ParamSection>
          ) : null}
          {shows('ratio') ? (
            <ParamSection title="选择比例">
              <ParamChoiceGrid
                value={String(params.ratio || '9:16')}
                options={[
                  { value: '16:9', label: '16:9' },
                  { value: '4:3', label: '4:3' },
                  { value: '1:1', label: '1:1' },
                  { value: '3:4', label: '3:4' },
                  { value: '9:16', label: '9:16' },
                  { value: '21:9', label: '21:9' },
                ]}
                onChange={(value) => editor.updateParam(id, 'ratio', value)}
              />
            </ParamSection>
          ) : null}
          {shows('size') && sizeByModel ? (
            <ParamSection title="清晰度">
              <p className="sf-param-size-auto">{SIZE_BY_MODEL_HINT}</p>
            </ParamSection>
          ) : shows('size') ? (
            <ParamSection title="清晰度">
              <ParamSegments
                value={String(params.size || '2K')}
                options={[
                  { value: '1K', label: '1K' },
                  { value: '2K', label: '2K' },
                  { value: '4K', label: '4K' },
                ]}
                onChange={(value) => editor.updateParam(id, 'size', value)}
              />
              {sizePxText ? (
                <p className="sf-param-size-auto">实际出图 {sizePxText}（{String(params.ratio || '9:16')}）</p>
              ) : null}
            </ParamSection>
          ) : null}
        </>
      )}

      {data.nodeType === 'video_generation' && (
        <>
          {shows('engine') ? (
            <ParamSection title="生成方式">
              <select
                aria-label="视频生成方式"
                value={data.execution_engine || 'shotfilm'}
                onChange={(event) => {
                  const execution_engine = event.target.value as
                    | 'shotfilm'
                    | 'comfyui'
                  editor.updateNode(id, {
                    execution_engine,
                    ...(execution_engine === 'comfyui' &&
                    !videoWorkflows.some((workflow) => workflow.id === data.workflow_id) &&
                    videoWorkflows[0]
                      ? { workflow_id: videoWorkflows[0].id }
                      : {}),
                  })
                }}
              >
                <option value="shotfilm">ShotFilm 模型</option>
                <option value="comfyui">ComfyUI 视频工作流</option>
              </select>
            </ParamSection>
          ) : null}
          {shows('engine') && data.execution_engine === 'comfyui' ? (
            <ComfyEngineFields
              id={id}
              data={data}
              editor={editor}
              outputType="video"
              workflows={videoWorkflows}
            />
          ) : shows('model') && !hideModel ? (
            <ParamSection title="模型">
              <ModelPicker
                preserveUnavailable
                scene="video_generation"
                autoDefault={data.workspace_id ? false : 'scene'}
                value={generationPickerValue(data)}
                onChange={(modelStr) => editor.updateNode(id, { model_str: modelStr })}
                dark
              />
            </ParamSection>
          ) : null}
          {shows('ratio') ? (
            <ParamSection title="选择比例" hint={presetHint('ratio', '9:16')}>
              <ParamChoiceGrid
                value={String(params.ratio || '9:16')}
                options={t8 ? T8_RATIOS.map(value => ({ value, label: value })) : [
                  { value: '16:9', label: '16:9' },
                  { value: '4:3', label: '4:3' },
                  { value: '1:1', label: '1:1' },
                  { value: '3:4', label: '3:4' },
                  { value: '9:16', label: '9:16' },
                  { value: '21:9', label: '21:9' },
                ]}
                onChange={(value) => editor.updateParam(id, 'ratio', value)}
              />
            </ParamSection>
          ) : null}
          {shows('resolution') ? (
            <ParamSection title="选择清晰度" hint={t8 ? '晨羽 T8' : presetHint('resolution', '720p')}>
              <ParamSegments
                value={videoResolution(model, params)}
                options={t8 ? T8_RESOLUTIONS.map(value => ({ value, label: value.toUpperCase() })) : [
                  { value: '480p', label: '480P' },
                  { value: '720p', label: '720P' },
                  { value: '1080p', label: '1080P' },
                ]}
                onChange={(value) => editor.updateParam(id, t8 ? 'chenyu_t8_resolution' : 'resolution', value)}
              />
            </ParamSection>
          ) : null}
          {shows('duration') ? (
            <ParamSection title="选择视频时长" hint={t8 ? '3–15 秒' : durations.length
              ? durations.includes(Number(params.duration || 5)) ? '模型预设' : '当前时长不在模型预设内'
              : undefined}>
              {durations.length > 0 && (
                <div className="sf-video-duration-presets">
                  {durations.map(seconds => (
                    <button key={seconds} type="button" aria-label={`时长预设 ${seconds} 秒`}
                      aria-pressed={Number(params.duration || 5) === seconds}
                      onClick={() => editor.updateParam(id, 'duration', seconds)}>
                      {seconds}s
                    </button>
                  ))}
                </div>
              )}
              <div className="sf-param-range">
                <input
                  type="range"
                  aria-label="视频时长（秒）"
                  min={t8 ? 3 : 2}
                  max={t8 ? 15 : 30}
                  step={1}
                  value={Number(params.duration || 5)}
                  onChange={(event) =>
                    editor.updateParam(id, 'duration', Number(event.target.value) || 5)
                  }
                />
                <output>{Number(params.duration || 5)} s</output>
              </div>
            </ParamSection>
          ) : null}
          {shows('audio') ? (
            <ParamSection title={autoVoice ? '自动引用音色' : audioSource || '生成音频'} hint={autoVoice ? audioSource : undefined}>
              <VoiceInputSettings id={id} data={data} editor={editor} />
              {(!audioSource || autoVoice) && (
                <ParamSegments
                  value={(autoVoice || t8 ? params.generate_audio !== false : params.generate_audio) ? 'on' : 'off'}
                  options={[
                    { value: 'on', label: '开启' },
                    { value: 'off', label: '关闭' },
                  ]}
                  onChange={(value) => editor.updateParam(id, 'generate_audio', value === 'on')}
                />
              )}
            </ParamSection>
          ) : null}
        </>
      )}

      {data.nodeType === 'audio_generation' && (
        <>
          {!hideModel && (
            <ParamSection title="模型">
              <ModelPicker
                preserveUnavailable
                scene="audio_generation"
                value={data.model_str || 'acemusic:acemusic/acestep-v1.5-turbo'}
                onChange={(modelStr) => editor.updateNode(id, { model_str: modelStr })}
                autoDefault={false}
                modelFilter={(model) => model.capabilities.audio_protocol === 'acemusic'}
                emptyLabel="先在「服务与模型」里配 ACE Music"
                dark
              />
            </ParamSection>
          )}
          <ParamSection title="音频时长">
            <div className="sf-param-range">
              <input
                type="range"
                min={5}
                max={240}
                step={5}
                value={Number(params.duration || 30)}
                onChange={(event) =>
                  editor.updateParam(id, 'duration', Number(event.target.value) || 30)
                }
              />
              <output>{Number(params.duration || 30)} s</output>
            </div>
          </ParamSection>
          <ParamSection title="语言">
            <ParamSegments
              value={String(params.language || 'zh')}
              options={[
                { value: 'zh', label: '中文' },
                { value: 'en', label: '英语' },
                { value: 'ja', label: '日语' },
              ]}
              onChange={(value) => editor.updateParam(id, 'language', value)}
            />
          </ParamSection>
          <ParamSection title="人声">
            <ParamSegments
              value={params.instrumental ? 'instrumental' : 'vocal'}
              options={[
                { value: 'vocal', label: '含人声' },
                { value: 'instrumental', label: '纯音乐' },
              ]}
              onChange={(value) =>
                editor.updateParam(id, 'instrumental', value === 'instrumental')
              }
            />
          </ParamSection>
          <ParamSection title="歌词" hint="可选">
            <textarea
              className="sf-param-textarea"
              rows={compact ? 2 : 4}
              value={String(params.lyrics || '')}
              onChange={(event) => editor.updateParam(id, 'lyrics', event.target.value)}
              placeholder="留空则由 ACE Music 根据提示词生成"
            />
          </ParamSection>
        </>
      )}

      {data.nodeType === 'project_asset' && (
        data.project_asset_id ? (
          <div className="sf-node-output-state">
            <span>项目素材</span>
            <span>{data.audio_url ? '图片与配音自动同步' : '修改后自动保存'}</span>
          </div>
        ) : (
          <label className="sf-node-setting-full">
            <span>项目素材</span>
            <select
              value={data.asset_id || ''}
              onChange={(event) => {
                const asset = editor.assets.find((item) => item.id === event.target.value)
                editor.updateNode(id, {
                  asset_id: event.target.value || undefined,
                  asset_url: asset?.url || undefined,
                })
              }}
            >
              <option value="">选择素材</option>
              {editor.assets.map((asset) => (
                <option key={asset.id} value={asset.id}>
                  {asset.title || asset.id.slice(0, 8)}
                </option>
              ))}
            </select>
          </label>
        )
      )}

      {data.nodeType === 'comfyui' && (
        <>
          <label className="sf-node-setting-full">
            <span>连接池</span>
            <select
              aria-label="ComfyUI 连接池"
              value={data.connection_pool || 'local'}
              onChange={(event) =>
                editor.updateNode(id, {
                  connection_pool: event.target.value as 'local' | 'lan' | 'remote',
                })
              }
            >
              {(['local', 'lan', 'remote'] as const).map((scope) => {
                const online = editor.comfyInstances.filter(
                  (item) =>
                    comfyInstanceMatchesPool(item, scope) &&
                    item.status === 'online',
                ).length
                const label =
                  scope === 'local' ? '本机' : scope === 'lan' ? '局域网' : '远程'
                return (
                  <option key={scope} value={scope}>
                    {label} · {online ? `${online} 在线` : '未连接'}
                  </option>
                )
              })}
            </select>
          </label>
          <label className="sf-node-setting-full">
            <span>工作流</span>
            <select
              aria-label="ComfyUI 工作流"
              value={
                editor.comfyInstances.some(
                  (item) =>
                    comfyInstanceMatchesPool(
                      item,
                      (data.connection_pool || 'local') as 'local' | 'lan' | 'remote',
                    ) &&
                    item.status === 'online',
                )
                  ? data.workflow_id || ''
                  : ''
              }
              disabled={
                !editor.comfyInstances.some(
                  (item) =>
                    comfyInstanceMatchesPool(
                      item,
                      (data.connection_pool || 'local') as 'local' | 'lan' | 'remote',
                    ) &&
                    item.status === 'online',
                )
              }
              onChange={(event) => editor.updateNode(id, { workflow_id: event.target.value })}
            >
              <option value="">
                {!editor.comfyInstances.some(
                  (item) =>
                    comfyInstanceMatchesPool(
                      item,
                      (data.connection_pool || 'local') as 'local' | 'lan' | 'remote',
                    ) &&
                    item.status === 'online',
                )
                  ? `${data.connection_pool === 'remote' ? '远程' : data.connection_pool === 'lan' ? '局域网' : '本机'}暂无在线实例`
                  : editor.comfyWorkflows.length
                    ? '选择已导入工作流'
                    : '先到「服务与模型 → ComfyUI」导入工作流'}
              </option>
              {editor.comfyWorkflows.map((workflow) => (
                <option key={workflow.id} value={workflow.id}>
                  {comfyWorkflowLabel(workflow)} ·{' '}
                  {workflow.output_type === 'video' ? '视频' : '图片'}
                </option>
              ))}
            </select>
          </label>
          {editor.comfyWorkflows.length === 0 ? (
            <div className="sf-node-setting-full sf-hint">
              点右上角「◎ 模型服务」，在「服务与模型 → ComfyUI」里导入 API 格式工作流
            </div>
          ) : null}
        </>
      )}

      {data.nodeType === 'output' && (
        <div className="sf-node-output-state">
          <span className={`sf-node-status tone-${data.run_state?.status || 'idle'}`}>
            <i />
            {statusText(data.run_state?.status)}
          </span>
          <span>
            {data.run_state?.asset_ids?.length
              ? `${data.run_state.asset_ids.length} 个结果`
              : '等待上游结果'}
          </span>
        </div>
      )}
    </div>
  )
}

function ComfyEngineFields({
  id,
  data,
  editor,
  outputType,
  workflows,
}: {
  id: string
  data: FlowData
  editor: CanvasEditorActions
  outputType: 'image' | 'video'
  workflows: ComfyWorkflowOption[]
}) {
  const pool = data.connection_pool || 'local'
  const currentWorkflow = workflows.some(
    (workflow) => workflow.id === data.workflow_id,
  )
    ? data.workflow_id || ''
    : ''
  return (
    <>
      <label className="sf-node-setting-full">
        <span>连接池</span>
        <select
          aria-label="ComfyUI 连接池"
          value={pool}
          onChange={(event) =>
            editor.updateNode(id, {
              connection_pool: event.target.value as 'local' | 'lan' | 'remote',
            })
          }
        >
          {(['local', 'lan', 'remote'] as const).map((scope) => {
            const online = editor.comfyInstances.filter(
              (item) =>
                comfyInstanceMatchesPool(item, scope) &&
                item.status === 'online',
            ).length
            const label =
              scope === 'local' ? '本机' : scope === 'lan' ? '局域网' : '远程'
            return (
              <option key={scope} value={scope}>
                {label} · {online ? `${online} 在线` : '未连接'}
              </option>
            )
          })}
        </select>
      </label>
      <label className="sf-node-setting-full">
        <span>工作流</span>
        <select
          aria-label={`ComfyUI ${outputType === 'image' ? '图片' : '视频'}工作流`}
          value={currentWorkflow}
          onChange={(event) =>
            editor.updateNode(id, { workflow_id: event.target.value })
          }
        >
          <option value="">
            {workflows.length
              ? `选择 ComfyUI ${outputType === 'image' ? '图片' : '视频'}工作流`
              : `请先导入 ComfyUI ${outputType === 'image' ? '图片' : '视频'}工作流`}
          </option>
          {workflows.map((workflow) => (
            <option key={workflow.id} value={workflow.id}>
              {comfyWorkflowLabel(workflow)}
            </option>
          ))}
        </select>
      </label>
    </>
  )
}

function ExpandedQuickSettings({
  id,
  data,
  editor,
}: {
  id: string
  data: FlowData
  editor: CanvasEditorActions
}) {
  const params = data.params || {}
  const engine = data.execution_engine || 'shotfilm'
  const [quickSettings, setQuickSettings] =
    useState<'format' | 'timing' | null>(null)
  const formatRef = useRef<HTMLDivElement>(null)
  const timingRef = useRef<HTMLDivElement>(null)
  const durationFallback = data.nodeType === 'audio_generation' ? 30 : 5
  const durationMin = data.nodeType === 'audio_generation' ? 5 : 2
  const durationMax = data.nodeType === 'audio_generation' ? 240 : 30
  const parsedDuration = Number(params.duration)
  const durationValue = Number.isFinite(parsedDuration) ? parsedDuration : durationFallback
  const [durationDraft, setDurationDraft] = useState(String(durationValue))

  useEffect(() => {
    setDurationDraft(String(durationValue))
  }, [id, durationValue])

  useEffect(() => {
    if (!quickSettings) return
    function closeOnOutside(event: MouseEvent) {
      const target = event.target as Node
      if (
        !formatRef.current?.contains(target) &&
        !timingRef.current?.contains(target)
      ) {
        setQuickSettings(null)
      }
    }
    function closeOnEscape(event: KeyboardEvent) {
      if (event.key === 'Escape') setQuickSettings(null)
    }
    document.addEventListener('mousedown', closeOnOutside)
    window.addEventListener('keydown', closeOnEscape)
    return () => {
      document.removeEventListener('mousedown', closeOnOutside)
      window.removeEventListener('keydown', closeOnEscape)
    }
  }, [quickSettings])

  function commitDuration() {
    const parsed = Number(durationDraft)
    const next = Number.isFinite(parsed)
      ? Math.max(durationMin, Math.min(durationMax, Math.round(parsed)))
      : durationFallback
    setDurationDraft(String(next))
    editor.updateParam(id, 'duration', next)
  }

  const imageWorkflows = editor.comfyWorkflows.filter(
    (workflow) => workflow.output_type === 'image',
  )
  const videoWorkflows = editor.comfyWorkflows.filter(
    (workflow) => workflow.output_type === 'video',
  )
  const workflows =
    data.nodeType === 'image_generation' ? imageWorkflows : videoWorkflows
  const ratio = String(
    params.ratio || (data.nodeType === 'image_generation' ? '9:16' : '9:16'),
  )
  const quality = String(
    data.nodeType === 'image_generation'
      ? params.size || '2K'
      : videoResolution(generationPickerValue(data), params),
  )
  const sizeByModel = useSizeDecidedByModel(
    generationPickerValue(data),
    data.nodeType === 'image_generation' && engine !== 'comfyui',
  )
  const qualityLabel =
    data.nodeType === 'video_generation'
      ? quality.toUpperCase()
      : sizeByModel
        ? SIZE_BY_MODEL_LABEL
        : quality

  if (editor.comfyWorkflows.find((workflow) => workflow.id === data.workflow_id)?.operation === 'character_swap') {
    return <div className="sf-node-expand-quick">
      <ChipSelect title="替换清晰度" value={String(params.swap_resolution || '480p')}
        options={['480p', '736p'].map((value) => ({ value, label: value }))}
        onChange={(value) => editor.updateParam(id, 'swap_resolution', value)} dark />
    </div>
  }

  if (data.nodeType === 'prompt') {
    return (
      <div className="sf-node-expand-quick">
        <ModelPicker
          scene="text_generation"
          value={data.model_str || ''}
          onChange={(modelStr) => editor.updateNode(id, { model_str: modelStr })}
          autoDefault={false}
          preserveUnavailable
          dark
        />
      </div>
    )
  }

  if (data.nodeType === 'image_generation' || data.nodeType === 'video_generation') {
    const outputType = data.nodeType === 'image_generation' ? 'image' : 'video'
    return (
      <div className="sf-node-expand-quick">
        <div className="sf-node-expand-model-picker">
          <ModelPicker
            preserveUnavailable
            scene={
              data.nodeType === 'image_generation'
                ? 'image_generation'
                : 'video_generation'
            }
            value={generationPickerValue(data)}
            onChange={(modelStr) =>
              editor.updateNode(id, generationPickerPatch(modelStr, workflows))
            }
            autoDefault={data.workspace_id ? false : 'scene'}
            extraOptions={comfyWorkflowOptions(workflows, outputType)}
            dark
          />
        </div>
        <div className="sf-node-expand-format" ref={formatRef}>
          <button
            type="button"
            className={`sf-node-expand-param${quickSettings === 'format' ? ' open' : ''}`}
            aria-label={`画面比例 ${ratio}，清晰度 ${qualityLabel}`}
            aria-expanded={quickSettings === 'format'}
            onClick={() =>
              setQuickSettings((current) => (current === 'format' ? null : 'format'))
            }
          >
            <span>
              {ratio} {qualityLabel}
            </span>
            <IconChevron size={10} />
          </button>
          {quickSettings === 'format' ? (
            <div
              className="sf-node-settings-popover is-quick is-format sf-node-expand-format-panel"
              role="dialog"
              aria-label="比例与清晰度"
            >
              <button
                type="button"
                className="sf-node-settings-popover-close"
                aria-label="关闭生成参数"
                onClick={() => setQuickSettings(null)}
              >
                <IconClose size={13} />
              </button>
              <NodeInlineSettings
                id={id}
                data={data}
                editor={editor}
                hideModel
                sections={
                  data.nodeType === 'image_generation'
                    ? ['ratio', 'size']
                    : ['ratio', 'resolution']
                }
              />
            </div>
          ) : null}
        </div>
        {data.nodeType === 'video_generation' ? (
          <div className="sf-node-expand-timing" ref={timingRef}>
            <button
              type="button"
              className={`sf-node-expand-param${quickSettings === 'timing' ? ' open' : ''}`}
              aria-label={`视频时长 ${durationValue} 秒`}
              aria-expanded={quickSettings === 'timing'}
              onClick={() =>
                setQuickSettings((current) =>
                  current === 'timing' ? null : 'timing',
                )
              }
            >
              <span>{durationValue}s</span>
              <IconChevron size={10} />
            </button>
            {quickSettings === 'timing' ? (
              <div
                className="sf-node-settings-popover is-quick is-timing sf-node-expand-timing-panel"
                role="dialog"
                aria-label="视频时长与声音"
              >
                <button
                  type="button"
                  className="sf-node-settings-popover-close"
                  aria-label="关闭视频时长与声音"
                  onClick={() => setQuickSettings(null)}
                >
                  <IconClose size={13} />
                </button>
                <NodeInlineSettings
                  id={id}
                  data={data}
                  editor={editor}
                  hideModel
                  sections={['duration', 'audio']}
                />
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    )
  }

  if (data.nodeType === 'audio_generation') {
    return (
      <div className="sf-node-expand-quick">
        <ModelPicker
          preserveUnavailable
          scene="audio_generation"
          value={data.model_str || 'acemusic:acemusic/acestep-v1.5-turbo'}
          onChange={(modelStr) => editor.updateNode(id, { model_str: modelStr })}
          autoDefault={false}
          modelFilter={(model) => model.capabilities.audio_protocol === 'acemusic'}
          emptyLabel="先在「服务与模型」里配 ACE Music"
          dark
        />
        <label className="sf-node-expand-duration" title="音频时长">
          <input
            type="number"
          min={durationMin}
          max={durationMax}
          step={1}
          value={durationDraft}
            aria-label="音频时长"
          onChange={(event) => setDurationDraft(event.target.value)}
          onBlur={commitDuration}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              commitDuration()
              event.currentTarget.blur()
            }
          }}
          onFocus={(event) => event.currentTarget.select()}
          />
          <span>s</span>
        </label>
        <ChipSelect
          className="is-language"
          title="音频语言"
          value={String(params.language || 'zh')}
          options={[
            { value: 'zh', label: '中文' },
            { value: 'en', label: '英语' },
            { value: 'ja', label: '日语' },
          ]}
          onChange={(language) => editor.updateParam(id, 'language', language)}
          dark
        />
        <ChipSelect
          className="is-voice"
          title="人声设置"
          value={params.instrumental ? 'instrumental' : 'vocal'}
          options={[
            { value: 'vocal', label: '含人声' },
            { value: 'instrumental', label: '纯音乐' },
          ]}
          onChange={(next) =>
            editor.updateParam(id, 'instrumental', next === 'instrumental')
          }
          dark
        />
      </div>
    )
  }

  return (
    <div className="sf-node-expand-quick">
      <span>{data.nodeType === 'project_asset' ? '项目素材自动保存' : '输出节点'}</span>
    </div>
  )
}

function ExpandedNodeEditor({
  node,
  editor,
  onClose,
}: {
  node: FlowNode
  editor: CanvasEditorActions
  onClose: () => void
}) {
  const { data } = node
  const id = node.id
  const isWorkspaceProjection = Boolean(data.workspace_id)
  const label = data.label || TYPE_LABEL[data.nodeType]
  const cardRef = useRef<HTMLElement>(null)
  const [motionReady, setMotionReady] = useState(false)
  const [motionStyle, setMotionStyle] = useState<CSSProperties>({})
  const [closing, setClosing] = useState(false)
  const closeTimerRef = useRef<number | null>(null)
  const expandedPromptRef = useRef<PromptTextareaHandle | null>(null)
  const [savingAsset, setSavingAsset] = useState(false)
  const supportsPrompt = editor.comfyWorkflows.find((workflow) => workflow.id === data.workflow_id)?.operation !== 'character_swap' && [
    'prompt',
    'project_asset',
    'image_generation',
    'video_generation',
    'audio_generation',
  ].includes(data.nodeType)
  const candidate = editor.candidate?.nodeId === id ? editor.candidate : null
  const promptLabel =
    data.nodeType === 'video_generation'
      ? '视频提示词'
      : data.nodeType === 'audio_generation'
        ? '音乐提示词'
      : data.nodeType === 'image_generation'
        ? '图像提示词'
        : data.nodeType === 'project_asset'
          ? '素材提示词'
        : '提示词内容'

  useLayoutEffect(() => {
    const card = cardRef.current
    if (!card) return
    const source = Array.from(
      document.querySelectorAll<HTMLElement>('.beef-canvas-node'),
    ).find((element) => element.dataset.nodeId === id)
    const cardRect = card.getBoundingClientRect()
    if (!source || cardRect.width <= 0 || cardRect.height <= 0) {
      setMotionReady(true)
      return
    }
    const sourceRect = source.getBoundingClientRect()
    if (sourceRect.width <= 0 || sourceRect.height <= 0) {
      setMotionReady(true)
      return
    }
    const originX =
      ((sourceRect.left + sourceRect.width / 2 - cardRect.left) / cardRect.width) * 100
    const originY =
      ((sourceRect.top + sourceRect.height / 2 - cardRect.top) / cardRect.height) * 100
    const startScaleX = Math.max(
      0.08,
      Math.min(1, sourceRect.width / cardRect.width),
    )
    const startScaleY = Math.max(
      0.08,
      Math.min(1, sourceRect.height / cardRect.height),
    )
    setMotionStyle({
      '--sf-expand-origin-x': `${originX}%`,
      '--sf-expand-origin-y': `${originY}%`,
      '--sf-expand-scale-x': startScaleX,
      '--sf-expand-scale-y': startScaleY,
    } as CSSProperties)
    setMotionReady(true)
  }, [id])

  const requestClose = useCallback(() => {
    if (closing) return
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return onClose()
    setClosing(true)
    closeTimerRef.current = window.setTimeout(onClose, 260)
  }, [closing, onClose])

  useModalFocus(true, cardRef, requestClose)

  async function finishEditing() {
    if (data.project_asset_id) {
      setSavingAsset(true)
      const ok = await editor.flushProjectAsset(id)
      setSavingAsset(false)
      if (!ok || !cardRef.current) return
    }
    requestClose()
  }

  useEffect(
    () => () => {
      if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current)
    },
    [],
  )

  return (
    <div
      className={`sf-node-expand-layer${motionReady ? ' is-ready' : ''}${
        closing ? ' is-closing' : ''
      }`}
    >
      <button
        type="button"
        className="sf-node-expand-backdrop"
        aria-label="缩小编辑器"
        onClick={requestClose}
      />
      <section
        ref={cardRef}
        className="sf-node-expand-card"
        tabIndex={-1}
        style={motionStyle}
        role="dialog"
        aria-modal="true"
        aria-label={`${label}编辑器`}
      >
        <header className="sf-node-expand-head">
          <div>
            <span className="sf-node-expand-type">{nodeIcon(data.nodeType, 14)}</span>
            <b>{label}</b>
          </div>
          <div className="sf-node-expand-meta">
            {supportsPrompt && <span>{String(data.prompt || '').trim().length} 字</span>}
            {supportsPrompt && data.optimization_status === 'optimized' && data.source_prompt && !isH3VideoNode(data, editor.comfyWorkflows) && (
              <button type="button" className="sf-iconbtn" aria-label="恢复原文" title="恢复 AI 优化前的提示词"
                disabled={editor.optimizingId === id} onClick={() => editor.restorePrompt(id)}>
                <IconUndo size={14} />
              </button>
            )}
            {supportsPrompt && !isH3VideoNode(data, editor.comfyWorkflows) ? (
              <button
                type="button"
                className="sf-iconbtn sf-node-expand-head-optimize"
                aria-label="AI 优化提示词"
                title="AI 优化提示词"
                onClick={() => editor.optimizePrompt(id)}
                disabled={
                  editor.optimizingId === id || !String(data.prompt || '').trim()
                }
              >
                {editor.optimizingId === id ? (
                  <span className="sf-spin" />
                ) : (
                  <IconWand size={14} />
                )}
              </button>
            ) : null}
            <button
              type="button"
              className="sf-iconbtn"
              aria-label="缩小编辑器"
              title="缩小编辑器"
              onClick={requestClose}
            >
              <IconCollapse size={15} />
            </button>
          </div>
        </header>

        <div className={`sf-node-expand-body${supportsPrompt && data.nodeType !== 'project_asset' ? ' is-prompt-editor' : ''}`}>
          {data.nodeType === 'project_asset' ? (
            <ProjectAssetFields id={id} data={data} editor={editor} expanded />
          ) : supportsPrompt ? (
            <div className="sf-node-expand-prompt-shell">
              <PromptTextarea
                ref={expandedPromptRef}
                id={id}
                data={data}
                editor={editor}
                ariaLabel={promptLabel}
                expanded
                placeholder={
                  data.nodeType === 'audio_generation'
                    ? '例：中国风电影主题曲，女声演唱，弦乐与笛声，情绪辽阔'
                    : '例：镜头缓慢推进，人物回头看向窗外，电影感侧逆光'
                }
              />
            </div>
          ) : (
            <div className="sf-node-expand-empty">
              {nodeIcon(data.nodeType, 22)}
              <b>{label}</b>
              <span>在下方设置这个节点的参数</span>
            </div>
          )}

          {candidate && !isH3VideoNode(data, editor.comfyWorkflows) && (
            <PromptSuggestion candidate={candidate} data={data} editor={editor} expanded />
          )}
        </div>

        <footer className="sf-node-expand-foot">
          <div className="sf-node-expand-settings">
            {!isWorkspaceProjection ? (
              <ExpandedQuickSettings id={id} data={data} editor={editor} />
            ) : null}
            {supportsPrompt && data.nodeType !== 'project_asset' ? (
              <button
                type="button"
                className="sf-node-expand-mention"
                aria-label="插入项目图片引用"
                title="插入项目图片引用"
                onPointerDown={(event) => event.preventDefault()}
                onClick={() => expandedPromptRef.current?.insertMention()}
              >
                @
              </button>
            ) : null}
          </div>
          <div className="sf-node-expand-actions">
            <button
              type="button"
              className="sf-node-expand-done"
              aria-label="完成编辑"
              title="完成编辑"
              disabled={savingAsset || closing}
              onClick={finishEditing}
            >
              {savingAsset ? '保存中…' : '完成'}
            </button>
          </div>
        </footer>
      </section>
    </div>
  )
}

const CANVAS_ASPECT_RATIOS = ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9'] as const

export function closestCanvasAspectRatio(
  width: number | null | undefined,
  height: number | null | undefined,
): string | null {
  const safeWidth = Number(width)
  const safeHeight = Number(height)
  if (!(safeWidth > 0) || !(safeHeight > 0)) return null
  const actual = Math.log(safeWidth / safeHeight)
  return CANVAS_ASPECT_RATIOS.reduce((closest, ratio) => {
    const [ratioWidth, ratioHeight] = ratio.split(':').map(Number)
    const distance = Math.abs(actual - Math.log(ratioWidth / ratioHeight))
    const [closestWidth, closestHeight] = closest.split(':').map(Number)
    const closestDistance = Math.abs(
      actual - Math.log(closestWidth / closestHeight),
    )
    return distance < closestDistance ? ratio : closest
  })
}

function mediaUrlKey(value: string | null | undefined): string {
  const raw = String(value || '').trim()
  if (!raw) return ''
  try {
    const url = new URL(raw, 'http://shotfilm.local')
    return `${url.pathname}${url.search}`
  } catch {
    return raw
  }
}

/** 带进度的 multipart 上传（fetch 拿不到上传进度）：画布「上传替换图片」用 */
function uploadFormWithProgress<T>(path: string, form: FormData, onProgress: (ratio: number) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', getApiBase() + path)
    const token = getToken()
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`)
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) onProgress(event.loaded / event.total)
    }
    xhr.onerror = () => reject(new ApiError(0, '无法连接服务器，请确认后端已启动'))
    xhr.ontimeout = () => reject(new ApiError(0, '上传超时，请检查网络后重试'))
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
      reject(new ApiError(xhr.status, typeof detail === 'string' && detail ? detail : `请求失败（${xhr.status}）`, detail))
    }
    xhr.send(form)
  })
}

/** 上传失败原因转成用户看得懂的中文 */
function replaceUploadErrorText(error: unknown) {
  const status = (error as { status?: number })?.status
  if (status === 413) return '图片太大，超过了服务器的上传上限'
  if (status === 401) return '登录已失效，请重新登录'
  if (status === 415) return '不支持这种图片格式'
  return (error as Error)?.message || '上传失败'
}

type ReplaceUndoState = { nodeId: string; label: string; revert: () => void | Promise<void> }

function toFlowNode(
  node: CanvasGraphNode,
  assetsById: Map<string, Asset>,
): FlowNode {
  /* 旧数据兼容：缺 data / position、坐标不是数字时补默认值，不让一个坏节点拖垮整张画布 */
  if (!node.data || typeof node.data !== 'object' || !node.position ||
    !Number.isFinite(Number(node.position.x)) || !Number.isFinite(Number(node.position.y))) {
    node = {
      ...node,
      data: node.data && typeof node.data === 'object' ? node.data : ({} as CanvasGraphNodeData),
      position: { x: Number(node.position?.x) || 0, y: Number(node.position?.y) || 0 },
    }
  }
  const rawAssetIds = node.data.run_state?.asset_ids
  const ids = Array.isArray(rawAssetIds) ? rawAssetIds : []
  const linked = ids.map((id) => assetsById.get(id)).find(Boolean)
  const bound = node.data.asset_id ? assetsById.get(node.data.asset_id) : undefined
  const asset =
    node.type === 'output'
      ? ids
          .map((id) => assetsById.get(id))
          .find((item) => item?.type === 'video') ||
        linked
      : linked || bound
  const projectAssetUrl =
    node.type === 'project_asset' &&
    node.data.asset_kind !== 'audio' &&
    typeof node.data.asset_url === 'string'
      ? node.data.asset_url
      : ''
  const rawPreviewUrl =
    node.type === 'image_generation' && typeof node.data.preview_url === 'string'
      ? node.data.preview_url
      : ''
  const rawVideoUrl =
    typeof node.data.video_url === 'string' ? node.data.video_url : ''
  // 旧成片的尺寸只给缺少画幅的生成节点兜底，不能改掉下次生成的设置。
  const hasTargetRatio = (node.type === 'video_generation' || node.type === 'comfyui') &&
    Boolean(String(node.data.params?.ratio || '').trim())
  let inferredRatio: string | null = null
  if (!hasTargetRatio) {
    const videoKey = mediaUrlKey(rawVideoUrl)
    const video = asset?.type === 'video' ? asset : videoKey
      ? [...assetsById.values()].find((item) => item.type === 'video' && mediaUrlKey(item.url) === videoKey)
      : undefined
    if (video) inferredRatio = closestCanvasAspectRatio(video.width, video.height)
  }
  const audioUrl =
    node.type === 'project_asset' && typeof node.data.audio_url === 'string'
      ? node.data.audio_url
      : asset?.type === 'audio'
        ? asset.url || ''
        : ''
  const prompt =
    typeof node.data.prompt === 'string' && !isClipVideo(node.data)
      ? compactAssetMentions(node.data.prompt, assetsById.values())
      : node.data.prompt
  const sourcePrompt =
    typeof node.data.source_prompt === 'string' && !isClipVideo(node.data)
      ? compactAssetMentions(node.data.source_prompt, assetsById.values())
      : node.data.source_prompt
  const workspaceStatus = node.data.workspace_id
    ? workspaceRunStatus(typeof node.data.status === 'string' ? node.data.status : undefined, 'idle')
    : undefined
  return {
    id: node.id,
    type: 'canvasNode',
    position: node.position,
    data: {
      ...node.data,
      ...(workspaceStatus ? { status: workspaceStatus } : {}),
      nodeType: node.type,
      prompt,
      source_prompt: sourcePrompt,
      params: inferredRatio
        ? { ...(node.data.params || {}), ratio: inferredRatio }
        : node.data.params,
      previewUrl:
        projectAssetUrl ||
        rawPreviewUrl ||
        (asset?.type === 'image' ? asset.url || undefined : undefined),
      outputUrl:
        rawVideoUrl || (asset?.type === 'video' ? asset.url || undefined : undefined),
      audioUrl: audioUrl || undefined,
      mediaDuration:
        asset?.type === 'audio' ? Number(asset.duration_sec) || undefined : undefined,
      mediaPrompt:
        asset?.source_prompt ||
        (typeof node.data.source_prompt === 'string' ? node.data.source_prompt : undefined),
    },
    zIndex: node.type === 'group' ? 0 : 1,
    style:
      node.type === 'group'
        ? { width: Number(node.data.width || 520), height: Number(node.data.height || 320) }
        : undefined,
  }
}

/* C2（11-25）：素材节点里和工坊同步的媒体字段（图片 / 配音）。替换素材图不进撤销历史：
   撤销 / 重做时这些字段保留当前值，历史里也一起改成新值，Ctrl+Z 不会把图换回去，也不会悄悄改工坊 */
const WORKSHOP_MEDIA_KEYS = ['asset_url', 'ref_urls', 'asset_id', 'audio_url', 'voice_key', 'audio_text'] as const

function workshopMediaFields(data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of WORKSHOP_MEDIA_KEYS) out[key] = data[key]
  return out
}

/** 撤销历史（JSON 字符串）里某个节点的工坊媒体字段改成新值；解析不了就原样返回 */
function rewriteHistoryNodeMedia(value: string, nodeId: string, fields: Record<string, unknown>): string {
  try {
    const graph = JSON.parse(value) as { nodes?: Array<{ id?: string; data?: Record<string, unknown> } | null> }
    if (!Array.isArray(graph.nodes)) return value
    let changed = false
    const nodes = graph.nodes.map((node) => {
      if (!node || node.id !== nodeId) return node
      changed = true
      const data: Record<string, unknown> = { ...(node.data || {}) }
      for (const [key, next] of Object.entries(fields)) {
        if (next === undefined) delete data[key]
        else data[key] = next
      }
      return { ...node, data }
    })
    return changed ? JSON.stringify({ ...graph, nodes }) : value
  } catch {
    return value
  }
}

function toGraphNode(node: FlowNode): CanvasGraphNode {
  const {
    nodeType: _nodeType,
    mediaPrompt: _mediaPrompt,
    previewUrl: _previewUrl,
    outputUrl: _outputUrl,
    audioUrl: _audioUrl,
    mediaDuration: _mediaDuration,
    last_failure: _lastFailure,
    asset_stale: _assetStale,
    prompt_customized: _customized,
    ...data
  } = node.data
  return {
    id: node.id,
    type: node.data.nodeType,
    position: { x: Math.round(Number(node.position.x) || 0), y: Math.round(Number(node.position.y) || 0) },
    data,
  }
}

/* ---------- 剧本工坊卡片：工作台的剧本在画布里的入口（参考 RunningHub 的画布 × 剧本工作台） ---------- */
export const SCRIPT_CARD_ID = 'script:card'
type ScriptLite = {
  summary?: Record<string, unknown> | null
  episodes?: Array<{ id: string; index: number; title?: string; synopsis?: string | null }>
}

/** 额外的剧本工坊：节点 id = workshop:<项目 id>，每个工坊就是一个独立的剧本项目 */
export const WORKSHOP_NODE_PREFIX = 'workshop:'

type WorkshopSnapshot = {
  project: Project
  script: ScriptLite | null
  projectAssets: ProjectAsset[]
  assets: Asset[]
}

/** 卡片上显示的剧本信息（主工坊和额外工坊共用） */
export function workshopCardFields(
  script: ScriptLite | null,
  projectAssets: ProjectAsset[],
  projectTitle: string,
): Partial<FlowData> {
  const episodes = [...(script?.episodes || [])].sort((left, right) => left.index - right.index)
  const summary = (script?.summary || {}) as Record<string, unknown>
  const synopsis = String(
    summary.one_sentence_story || summary.logline || episodes[0]?.synopsis || '',
  ).trim()
  const counts = { character: 0, scene: 0, prop: 0 }
  for (const asset of projectAssets) {
    if (asset.kind === 'character' || asset.kind === 'scene' || asset.kind === 'prop') {
      ;(counts as Record<string, number>)[asset.kind] += 1
    }
  }
  return {
    nodeType: 'prompt',
    label: '剧本工坊',
    workspace_script: true,
    script_title: String(summary.title || projectTitle || '未命名剧本'),
    script_episode_count: episodes.length,
    script_episodes: episodes.map((episode) => ({ id: episode.id, index: episode.index, title: episode.title || '' })),
    script_synopsis: synopsis,
    script_counts: counts,
    script_analyzed: projectAssets.length > 0,
    /* 卡片本身也是一个文本节点：连到图片 / 视频节点时，故事梗概就是输入文字 */
    prompt: synopsis,
    source_prompt: synopsis,
    status: 'idle',
  }
}

export function mergeScriptCardNode(
  nodes: FlowNode[],
  script: ScriptLite | null,
  projectAssets: ProjectAsset[],
  projectTitle: string,
): { nodes: FlowNode[]; created: boolean } {
  const episodes = script?.episodes || []
  const summary = (script?.summary || {}) as Record<string, unknown>
  const existingIndex = nodes.findIndex((node) => node.id === SCRIPT_CARD_ID)
  if (!episodes.length && !Object.keys(summary).length) return { nodes, created: false }
  const existing = existingIndex >= 0 ? nodes[existingIndex] : null
  const card: FlowNode = {
    id: SCRIPT_CARD_ID,
    type: 'canvasNode',
    position: existing?.position || { x: -620, y: 720 },
    data: {
      ...initialNodeData('prompt'),
      ...existing?.data,
      ...workshopCardFields(script, projectAssets, projectTitle),
      nodeType: 'prompt',
    },
    selected: existing?.selected,
    zIndex: 2,
  }
  if (existing) {
    const next = [...nodes]
    next[existingIndex] = card
    return { nodes: next, created: false }
  }
  return { nodes: [...nodes, card], created: true }
}


/**
 * 新素材第一次上画布时找落点：从默认格子开始，先向右、再向下，找一块不压住已有节点（含标题和间距）的空地。
 * 旧的固定网格一格只有 330 宽，横图素材节点实际 480 宽，新加的节点（如刚生成的角色）会压住旁边的节点。
 */
function freeAssetSpot(node: FlowNode, placed: FlowNode[]): XYPosition {
  const size = estimatedSize(node as never)
  const rects = placed.map((item) => {
    const itemSize = estimatedSize(item as never)
    /* 上方让出它自己的标题（分组是分组标题），下方让出新节点的标题：缩到最小也不压住 */
    return { x: item.position.x - 40, y: item.position.y - CAPTION_SAFE_GAP, w: itemSize.width + 80, h: itemSize.height + CAPTION_SAFE_GAP * 2 }
  })
  const hits = (x: number, y: number) =>
    rects.some((rect) => x < rect.x + rect.w && x + size.width > rect.x && y < rect.y + rect.h && y + size.height > rect.y)
  const start = node.position
  const stepX = size.width + 80
  const stepY = size.height + 140
  for (let row = 0; row < 40; row += 1) {
    for (let column = 0; column < 6; column += 1) {
      const x = start.x + column * stepX
      const y = start.y + row * stepY
      if (!hits(x, y)) return { x, y }
    }
  }
  return start
}

export function mergeProjectAssetNodes(
  nodes: FlowNode[],
  projectAssets: ProjectAsset[],
  /* 传了就按它刷新每个素材节点的失败原因；不传保留节点上原有的 */
  failures?: AssetFailureMap,
): FlowNode[] {
  const liveAssetIds = new Set(projectAssets.map((asset) => asset.id))
  const next = nodes.filter(
    (node) =>
      node.data.nodeType !== 'project_asset' ||
      !node.data.project_asset_id ||
      /* 其他剧本工坊的素材：由 refreshWorkshops 负责同步 */
      Boolean(node.data.asset_project_id) ||
      liveAssetIds.has(String(node.data.project_asset_id)),
  )
  const indexes = new Map(next.map((node, index) => [node.id, index]))
  const projectAssetIndexes = new Map(
    next
      .map((node, index) => [String(node.data.project_asset_id || ''), index] as const)
      .filter(([projectAssetId]) => Boolean(projectAssetId)),
  )
  const visibleAssets = [...projectAssets]
    .sort(
      (left, right) =>
        left.sort_order - right.sort_order || left.name.localeCompare(right.name, 'zh-CN'),
    )
  visibleAssets.forEach((asset, index) => {
    const nodeId = `asset:${asset.id}`
    const existingIndex = indexes.get(nodeId) ?? projectAssetIndexes.get(asset.id)
    const existing = existingIndex === undefined ? null : next[existingIndex]
    const mergedAssetUrl = asset.image_url || undefined
    const node: FlowNode = {
      id: existing?.id || nodeId,
      type: 'canvasNode',
      position:
        existing?.position ||
        {
          x: 40 + (index % 4) * 330,
          y: 720 + Math.floor(index / 4) * 440,
        },
      data: {
        ...initialNodeData('project_asset'),
        ...existing?.data,
        nodeType: 'project_asset',
        label: asset.name,
        status: asset.status ? projectAssetRunStatus(asset.status, Boolean(mergedAssetUrl)) : 'succeeded',
        params: { ratio: '16:9', ...existing?.data.params },
        prompt: asset.prompt || asset.description || '',
        source_prompt: asset.prompt || asset.description || '',
        description: asset.description || '',
        project_asset_id: asset.id,
        asset_id: asset.asset_id || undefined,
        asset_kind: asset.kind,
        asset_url: mergedAssetUrl,
        ref_urls: asset.ref_urls,
        audio_url: asset.audio_url || undefined,
        previewUrl: mergedAssetUrl,
        audioUrl: asset.audio_url || undefined,
        voice_key: asset.voice_key || undefined,
        audio_text: asset.audio_text || undefined,
        last_failure: failures ? failures[asset.id] : existing?.data.last_failure,
        asset_stale: assetImageStale(asset)?.text,
        prompt_customized: asset.prompt_customized,
      },
      selected: existing?.selected,
      zIndex: 1,
    }
    if (existingIndex === undefined) {
      node.position = freeAssetSpot(node, next)
      indexes.set(nodeId, next.length)
      projectAssetIndexes.set(asset.id, next.length)
      next.push(node)
    } else {
      next[existingIndex] = node
      projectAssetIndexes.set(asset.id, existingIndex)
    }
  })
  return next
}

function spaceLegacyStarterNodes(nodes: FlowNode[]) {
  if (nodes.length !== 4) return nodes
  const expected = new Map([
    ['prompt-1', 'prompt'],
    ['image-1', 'image_generation'],
    ['video-1', 'video_generation'],
    ['output-1', 'output'],
  ])
  const isLegacyStarter = nodes.every((node, index) => {
    if (expected.get(node.id) !== node.data.nodeType) return false
    const legacyX = [40, 340, 700, 1060][index]
    return (
      Math.abs(node.position.x - legacyX) <= 2 &&
      Math.abs(node.position.y - 170) <= 2
    )
  })
  if (!isLegacyStarter) return nodes
  const xById = new Map([
    ['prompt-1', 40],
    ['image-1', 420],
    ['video-1', 800],
    ['output-1', 1180],
  ])
  return nodes.map((node) => ({
    ...node,
    position: { x: xById.get(node.id) || node.position.x, y: node.position.y },
  }))
}

function nodeProducesAsset(node: FlowNode, assetId: string) {
  return (
    node.data.asset_id === assetId ||
    Boolean(node.data.run_state?.asset_ids?.includes(assetId))
  )
}

function findAssetNode(nodes: FlowNode[], assetId: string) {
  return (
    nodes.find(
      (node) => node.data.nodeType !== 'project_asset' && nodeProducesAsset(node, assetId),
    ) ||
    nodes.find(
      (node) => node.data.nodeType === 'project_asset' && nodeProducesAsset(node, assetId),
    )
  )
}

export function dedupeMentionAssetNodes(nodes: FlowNode[], edges: Edge[]) {
  const redirects = new Map<string, string>()
  for (const node of nodes) {
    if (
      node.data.nodeType !== 'project_asset' ||
      !node.id.startsWith('asset-') ||
      node.data.project_asset_id ||
      !node.data.asset_id
    ) {
      continue
    }
    const assetId = String(node.data.asset_id)
    const peers = nodes.filter((candidate) => candidate.id !== node.id)
    const existing =
      peers.find(
        (candidate) =>
          candidate.data.nodeType === 'project_asset' &&
          candidate.data.asset_id === assetId,
      ) || findAssetNode(peers, assetId)
    if (existing) {
      redirects.set(node.id, existing.id)
    }
  }
  if (!redirects.size) return { nodes, edges }

  const nextEdges: Edge[] = []
  const edgeIndexByKey = new Map<string, number>()
  for (const edge of edges) {
    const source = redirects.get(edge.source) || edge.source
    const target = redirects.get(edge.target) || edge.target
    if (source === target) continue
    const key = `${source}:${target}:${edge.sourceHandle || ''}:${edge.targetHandle || ''}`
    const existingIndex = edgeIndexByKey.get(key)
    if (existingIndex !== undefined) {
      if (redirects.has(edge.source)) {
        nextEdges[existingIndex] = {
          ...nextEdges[existingIndex],
          data: { ...nextEdges[existingIndex].data, role: 'reference' },
        }
      }
      continue
    }
    edgeIndexByKey.set(key, nextEdges.length)
    nextEdges.push({
      ...edge,
      source,
      target,
      data: {
        ...edge.data,
        role: redirects.has(edge.source) ? 'reference' : edge.data?.role,
      },
    })
  }
  return {
    nodes: nodes.filter((node) => !redirects.has(node.id)),
    edges: nextEdges,
  }
}

function toFlowEdge(edge: CanvasGraphEdge): Edge {
  return {
    id: edge.id,
    source: edge.source,
    target: edge.target,
    sourceHandle: edge.source_handle || 'out',
    targetHandle: edge.target_handle || 'in',
    type: 'default',
    data: { role: edge.role || null, ...(edge.role === 'voice_reference' && { voice_actor: edge.voice_actor }) },
    style: { stroke: '#596576', strokeWidth: 1.35 },
  }
}

function toGraphEdge(edge: Edge): CanvasGraphEdge {
  return {
    id: edge.id,
    source: edge.source,
    target: edge.target,
    source_handle: edge.sourceHandle || null,
    target_handle: edge.targetHandle || null,
    ...(edge.data?.role === 'voice_reference' && { voice_actor: String(edge.data.voice_actor || '') }),
    role:
      edge.data?.role === 'reference' ||
      edge.data?.role === 'first_frame' ||
      edge.data?.role === 'tail_frame' ||
      edge.data?.role === 'singing' ||
      edge.data?.role === 'voice_reference' ||
      edge.data?.role === 'source_video'
        ? edge.data.role
        : null,
  }
}

function initialNodeData(type: CanvasGraphNodeType): CanvasGraphNodeData {
  if (type === 'prompt') return { label: '文本节点', prompt: '', params: {}, status: 'idle' }
  if (type === 'image_generation') {
    return { label: '图像生成', params: { ratio: '9:16', size: '2K' }, status: 'idle' }
  }
  if (type === 'video_generation') {
    return {
      label: '视频生成',
      params: { ratio: '9:16', resolution: '720p', duration: 5 },
      status: 'idle',
    }
  }
  if (type === 'audio_generation') {
    return {
      label: '音频生成',
      model_str: 'acemusic:acemusic/acestep-v1.5-turbo',
      params: { duration: 30, instrumental: false, language: 'zh', lyrics: '' },
      status: 'idle',
    }
  }
  if (type === 'comfyui') {
    return { label: 'ComfyUI', connection_pool: 'local', params: {}, status: 'idle' }
  }
  if (type === 'project_asset') return { label: '项目素材', status: 'idle' }
  if (type === 'group') return { label: '分组', width: 520, height: 320, group_member_ids: [] }
  if (type === 'note') return { label: '注释', note_text: '', note_font_size: 15, width: 260 }
  return { label: '输出', status: 'idle' }
}

function formatClock(seconds: number) {
  const safe = Number.isFinite(seconds) ? Math.max(0, seconds) : 0
  return `${Math.floor(safe / 60)}:${String(Math.floor(safe % 60)).padStart(2, '0')}`
}

function formatFrameTime(seconds: number) {
  const ticks = Math.round(seconds * 100)
  return formatClock(ticks / 100) + '.' + String(ticks % 100).padStart(2, '0')
}

function formatRunEstimate(seconds: number) {
  const safe = Number.isFinite(seconds) ? Math.max(0, seconds) : 0
  if (safe < 1) return '0 秒'
  if (safe < 60) return `${Math.ceil(safe)} 秒`
  const minutes = Math.ceil(safe / 60)
  if (minutes < 60) return `${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest ? `${hours} 小时 ${rest} 分` : `${hours} 小时`
}

function useElapsedSeconds(startedAt?: string | null) {
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    if (!startedAt) return
    setNow(Date.now())
    /* 页面在后台时不走秒，切回来马上补一次 */
    const tick = () => { if (!document.hidden) setNow(Date.now()) }
    const timer = window.setInterval(tick, 1000)
    document.addEventListener('visibilitychange', tick)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', tick)
    }
  }, [startedAt])

  if (!startedAt) return 0
  const started = parseServerDate(startedAt)
  return started ? Math.max(0, (now - started.getTime()) / 1000) : 0
}

/*
 * 性能：ComfyUI 工作流 / 实例、可用模型这类配置，在页面内（含切换画布）1 分钟内只拉一次，
 * 多处同时要时共用同一个请求；失败不缓存，下次再拉
 */
const OPTIONS_CACHE_MS = 60_000
let comfyOptionsCache: { at: number; promise: Promise<[{ items: ComfyWorkflowOption[] }, { items: ComfyInstanceOption[] }]> } | null = null
function loadComfyOptions() {
  if (comfyOptionsCache && Date.now() - comfyOptionsCache.at < OPTIONS_CACHE_MS) return comfyOptionsCache.promise
  const promise = Promise.all([
    get<{ items: ComfyWorkflowOption[] }>('/comfy/workflows'),
    get<{ items: ComfyInstanceOption[] }>('/comfy/instances'),
  ])
  const entry = { at: Date.now(), promise }
  comfyOptionsCache = entry
  promise.catch(() => { if (comfyOptionsCache === entry) comfyOptionsCache = null })
  return promise
}
type AvailableModelsOut = { models: Array<{ model_str: string; is_winner?: boolean }> }
const availableModelsCache = new Map<string, { at: number; promise: Promise<AvailableModelsOut> }>()
function loadAvailableModels(scene: string) {
  const cached = availableModelsCache.get(scene)
  if (cached && Date.now() - cached.at < OPTIONS_CACHE_MS) return cached.promise
  const promise = get<AvailableModelsOut>('/models/available', { scene })
  const entry = { at: Date.now(), promise }
  availableModelsCache.set(scene, entry)
  promise.catch(() => { if (availableModelsCache.get(scene) === entry) availableModelsCache.delete(scene) })
  return promise
}

/* 性能：每秒走的计时只让这个小叶子组件重渲染，不带动整张节点卡片 */
function ElapsedClock({ startedAt }: { startedAt?: string | null }) {
  const seconds = useElapsedSeconds(startedAt)
  return seconds > 0 ? <small>{formatClock(seconds)}</small> : null
}

function layoutByDependency(
  sourceNodes: FlowNode[],
  sourceEdges: Edge[],
  mode: 'compact' | 'wide',
  /* 传了就用画布上实际量到的尺寸（「整理」用），否则按类型估算 */
  sizeOf?: (node: FlowNode) => { width: number; height: number },
) {
  const ranks: Record<CanvasGraphNodeType, number> = {
    prompt: 0,
    project_asset: 0,
    group: 0,
    note: 0,
    image_generation: 1,
    comfyui: 2,
    video_generation: 2,
    audio_generation: 2,
    output: 3,
  }
  const layoutNodes = sourceNodes.filter((node) => node.data.nodeType !== 'group' && node.data.nodeType !== 'note')
  const byId = new Map(layoutNodes.map((node) => [node.id, node]))
  const depths = new Map(
    layoutNodes.map((node) => [node.id, ranks[node.data.nodeType] || 0]),
  )

  for (let pass = 0; pass < layoutNodes.length; pass += 1) {
    let changed = false
    for (const edge of sourceEdges) {
      if (!byId.has(edge.source) || !byId.has(edge.target)) continue
      const next = Math.min(8, (depths.get(edge.source) || 0) + 1)
      if (next > (depths.get(edge.target) || 0)) {
        depths.set(edge.target, next)
        changed = true
      }
    }
    if (!changed) break
  }

  const columns = new Map<number, FlowNode[]>()
  for (const node of layoutNodes) {
    const depth = depths.get(node.id) || 0
    const column = columns.get(depth) || []
    column.push(node)
    columns.set(depth, column)
  }

  const positions = new Map<string, XYPosition>()
  const aspects = resolvedAspectRatios(layoutNodes, sourceEdges)
  const columnGap = mode === 'wide' ? 128 : 80
  /* 行距至少要放得下下一行节点的标题（见 CAPTION_SAFE_GAP），否则缩小后下一行标题压在上一行图片上 */
  const rowGap = Math.max(mode === 'wide' ? 88 : 64, CAPTION_SAFE_GAP)
  /* 紧凑整理时同一层超过 6 个就折到右边一列，不排成一条很长的竖线 */
  const maxRows = mode === 'compact' ? 6 : Number.POSITIVE_INFINITY
  let x = 80
  for (const depth of [...columns.keys()].sort((left, right) => left - right)) {
    const column = columns.get(depth)!
    column.sort((left, right) => left.position.y - right.position.y || left.position.x - right.position.x)
    let width = 0
    let y = 100
    let count = 0
    for (const node of column) {
      if (count >= maxRows) {
        x += width + columnGap
        width = 0
        y = 100
        count = 0
      }
      const size = sizeOf?.(node) || estimatedSize(node, aspects.get(node.id))
      positions.set(node.id, { x, y })
      width = Math.max(width, size.width)
      y += size.height + rowGap
      count += 1
    }
    x += width + columnGap
  }

  return sourceNodes.map((node) => {
    const position = positions.get(node.id)
    return position ? { ...node, position } : node
  })
}

function emptyWorkflowStarter(nodes: FlowNode[], edges: Edge[]) {
  const byId = new Map(nodes.map((node) => [node.id, node]))
  for (const prompt of nodes.filter((node) => node.data.nodeType === 'prompt')) {
    if (
      String(prompt.data.prompt || '').trim() ||
      prompt.data.run_state ||
      !['idle', 'pending', undefined, ''].includes(prompt.data.status)
    ) {
      continue
    }
    const chain = [prompt]
    let current = prompt
    for (const expectedType of [
      'image_generation',
      'video_generation',
      'output',
    ] as const) {
      const nextEdge = edges.find((edge) => edge.source === current.id)
      const next = nextEdge ? byId.get(nextEdge.target) : undefined
      if (
        !next ||
        next.data.nodeType !== expectedType ||
        next.data.run_state ||
        !['idle', 'pending', undefined, ''].includes(next.data.status)
      ) {
        break
      }
      chain.push(next)
      current = next
    }
    if (chain.length === 4) return chain
  }
  return null
}

export const WORKFLOW_NODE_GAP = 560

type CreateWorkflowAction = Extract<CanvasAgentAction, { type: 'create_workflow' }>
type ReplaceVideoNodeAction = Extract<
  CanvasAgentAction,
  { type: 'replace_video_node' }
>

function workflowAudioMode(shot: CanvasAgentWorkflowShot) {
  if ((!shot.audio_mode || shot.audio_mode === 'dialogue') && !shot.dialogue?.includes('\n')
      && voiceOutsideShot(shot.speaker || '', shot.characters)) return 'voiceover'
  return String(shot.audio_mode || '').trim()
}

export function workflowVideoPrompt(shot: CanvasAgentWorkflowShot) {
  const videoPrompt = String(shot.video_prompt || '').trim()
  const lyrics = String(shot.lyrics || '').trim()
  const scene = String(shot.scene || '').trim()
  const sceneKey = String(shot.scene_key || '').trim()
  const characters = (shot.characters || []).map((item) => item.trim()).filter(Boolean)
  const props = (shot.props || []).map((item) => item.trim()).filter(Boolean)
  const speaker = String(shot.speaker || '').trim()
  const dialogue = String(shot.dialogue || '').trim()
  const continuityNotes = String(shot.continuity_notes || '').trim()
  const audioMode = workflowAudioMode(shot)
  const voiceover = audioMode === 'voiceover'
  // “收好车票”里的“好”不是已经写过的答话。
  const inPrompt = !!dialogue && videoPrompt.includes(dialogue) && (dialogue.length > 2 ||
    videoPrompt.split(/[：:“「『"‘\n]|<d>/).some(part => {
      const line = part.trimStart()
      return line.startsWith(dialogue) && /^\s*(?:[。！？!?…；;.，,”」』"’]|<\/d>|$)/.test(line.slice(dialogue.length))
    }))
  const speaking = !voiceover && audioMode !== 'silent' && audioMode !== 'singing'
  const context = [
    audioMode === 'singing'
      ? '音频模式：必须按旋律演唱，不是朗读、念白或普通说话。'
      : '',
    audioMode === 'dialogue' ? '音频模式：角色对白，不唱歌。' : '',
    voiceover ? '画外音仅保留声音，画面人物闭口，不对口型，不出字幕。' : '',
    audioMode === 'silent' ? '音频模式：无人声。' : '',
    scene || sceneKey
      ? `场景${sceneKey ? `（${sceneKey}）` : ''}：${scene || '按本镜画面重新建立'}`
      : '',
    shot.scene_change ? '本镜换场，不延续上一镜空间和构图。' : '',
    shot.scene_time ? '场景时间：' + shot.scene_time : '',
    characters.length ? `在场角色：${characters.join('、')}。` : '',
    speaking && speaker && !dialogue.includes('\n') && (!dialogue || inPrompt)
      ? `本镜唯一主说话人：${speaker}；其他在场角色闭口无声。`
      : '',
    dialogue && audioMode !== 'silent' && !inPrompt
      ? dialogue.includes('\n') || /^[^：:]{1,30}[：:]/.test(dialogue) ? dialogue
        : voiceover ? `${speaker || '旁白'}（画外音）：${dialogue}`
        : `台词（${speaker || '指定说话人'}）：${dialogue}`
      : '',
    props.length ? `本镜道具：${props.join('、')}。` : '',
    continuityNotes ? `人物与道具变化：${continuityNotes}` : '',
  ].filter(Boolean)
  const lyricBlock =
    lyrics && !videoPrompt.includes(lyrics) ? `本段歌词：\n${lyrics}` : ''
  return [videoPrompt, context.join('\n'), lyricBlock]
    .filter(Boolean)
    .join('\n\n')
}

export function workflowShotParams(shot: CanvasAgentWorkflowShot) {
  const params: Record<string, unknown> = {}
  const sceneKey = String(shot.scene_key || '').trim()
  const scene = String(shot.scene || '').trim()
  const speaker = String(shot.speaker || '').trim()
  const dialogue = String(shot.dialogue || '').trim()
  const continuityNotes = String(shot.continuity_notes || '').trim()
  const audioMode = workflowAudioMode(shot)
  const characters = (shot.characters || [])
    .map((value) => String(value || '').trim())
    .filter(Boolean)
  const props = (shot.props || [])
    .map((value) => String(value || '').trim())
    .filter(Boolean)
  if (sceneKey) params.scene_key = sceneKey
  if (shot.scene_time) params.scene_time = shot.scene_time
  if (audioMode) params.audio_mode = audioMode
  if (scene) params.scene = scene
  if (characters.length) params.characters = characters
  if (speaker) params.speaker = speaker
  if (dialogue) params.dialogue = dialogue
  if (props.length) params.props = props
  if (typeof shot.scene_change === 'boolean') {
    params.scene_change = shot.scene_change
  }
  if (shot.continuity_reference) params.continuity_reference = true
  if (continuityNotes) params.continuity_notes = continuityNotes
  return params
}

export function workflowStartPosition(nodes: FlowNode[]): XYPosition {
  if (!nodes.length) return { x: 80, y: 100 }
  const rightmost = nodes.reduce(
    (value, node) => Math.max(value, node.position.x),
    -Infinity,
  )
  return { x: rightmost + WORKFLOW_NODE_GAP, y: 100 }
}

export type WorkflowConnection = {
  source: string
  target: string
  role?: 'first_frame' | 'tail_frame' | 'singing' | 'reference'
}

export function workflowConnections(nodes: FlowNode[]): WorkflowConnection[] {
  if (nodes.some((node) => node.data.production_inputs)) {
    return nodes.flatMap((node) => (node.data.production_inputs as Array<{ source: string; role?: WorkflowConnection['role'] }> || [])
      .map((input) => ({ ...input, target: node.id })))
  }
  const prompt = nodes.find((node) => node.data.nodeType === 'prompt')
  const image = nodes.find((node) => node.data.nodeType === 'image_generation')
  const audio = nodes.find((node) => node.data.nodeType === 'audio_generation')
  const videos = nodes.filter(
    (node) => node.data.nodeType === 'video_generation',
  )
  const output = nodes.find((node) => node.data.nodeType === 'output')
  if (!prompt || !image || !videos.length) return []

  const connections: WorkflowConnection[] = [
    { source: prompt.id, target: image.id },
    { source: image.id, target: videos[0].id, role: 'first_frame' },
  ]
  if (audio) {
    for (const video of videos) {
      connections.push({
        source: audio.id,
        target: video.id,
        role: 'singing',
      })
    }
  }
  for (let index = 0; index < videos.length - 1; index += 1) {
    connections.push({
      source: videos[index].id,
      target: videos[index + 1].id,
      role: 'tail_frame',
    })
  }
  if (output) {
    connections.push({
      source: videos.at(-1)!.id,
      target: output.id,
    })
  }
  return connections
}

export function buildWorkflowNodes(
  action: CreateWorkflowAction,
  starter: FlowNode[] | null,
  suffix: string,
  start: XYPosition,
  workflows: ComfyWorkflowOption[] = [],
): FlowNode[] {
  if (action.production_assets?.length) {
    return buildProductionNodes(action, suffix, start, workflows).map((node) => ({
      ...node, type: 'canvasNode', data: { ...node.data, nodeType: node.type },
    }))
  }
  const ratio = String(action.params.ratio || '9:16')
  const size = String(action.params.size || '2K')
  const resolution = String(action.params.resolution || '720p')
  const fallbackDuration = Number(action.params.duration) || 5
  const generateAudio = Boolean(action.params.generate_audio)
  const imagePrompt = action.image_prompt || action.video_prompt
  const shots: CanvasAgentWorkflowShot[] = action.shots?.length
    ? action.shots
    : [
        {
          label: '视频',
          duration: fallbackDuration,
          lyrics: action.lyrics || '',
          audio_mode: generateAudio && action.music_style ? 'singing' : undefined,
          video_prompt: action.video_prompt,
        },
      ]
  const shotDurations = shots.map(
    (shot) => Number(shot.duration) || fallbackDuration,
  )
  const fullSongDuration = Math.max(
    5,
    Math.min(
      240,
      shotDurations.reduce((total, duration) => total + duration, 0),
    ),
  )
  const fullLyrics =
    String(action.lyrics || '').trim() ||
    shots
      .map((shot) => String(shot.lyrics || '').trim())
      .filter(Boolean)
      .join('\n')
  const singingWorkflow =
    generateAudio &&
    Boolean(fullLyrics) &&
    (Boolean(action.music_style) ||
      shots.some((shot) => shot.audio_mode === 'singing'))
  const musicPrompt =
    String(action.music_style || '').trim() ||
    `${action.name}，原创中文歌曲，清晰人声，旋律与画面情绪同步`
  let audioStartSeconds = 0
  const videoDefinitions = shots.map((shot, index) => {
    const prompt = workflowVideoPrompt(shot)
    const duration = shotDurations[index]
    const currentAudioStart = audioStartSeconds
    audioStartSeconds += duration
    return {
      nodeType: 'video_generation' as const,
      idPrefix: `video-${index + 1}`,
      data: {
        label: `${action.name} · ${shot.label || `视频 ${index + 1}`}`,
        prompt,
        source_prompt: prompt,
        optimization_status: 'edited' as const,
        params: {
          ratio,
          resolution,
          duration,
          generate_audio: generateAudio,
          ...(generateAudio &&
          (shot.audio_mode ||
            (shot.lyrics && action.music_style))
            ? {
                audio_mode:
                  shot.audio_mode ||
                  (shot.lyrics && action.music_style
                    ? 'singing'
                    : undefined),
              }
            : {}),
          ...(singingWorkflow
            ? { audio_start_seconds: currentAudioStart }
            : {}),
          ...workflowShotParams(shot),
          ...(shot.lyrics ? { lyrics: shot.lyrics } : {}),
          ...(action.music_style ? { music_style: action.music_style } : {}),
        },
        model_str: action.params.model_str,
        status: 'idle',
        run_state: undefined,
      },
    }
  })
  const definitions: Array<{
    nodeType: CanvasGraphNodeType
    idPrefix: string
    data: Partial<CanvasGraphNodeData>
  }> = [
    {
      nodeType: 'prompt',
      idPrefix: 'prompt',
      data: {
        label: `${action.name} · 画面`,
        prompt: imagePrompt,
        source_prompt: imagePrompt,
        optimization_status: 'edited',
        status: 'idle',
        run_state: undefined,
      },
    },
    {
      nodeType: 'image_generation',
      idPrefix: 'image',
      data: {
        label: `${action.name} · 首帧`,
        prompt: '',
        params: { ratio, size },
        model_str: action.params.model_str,
        status: 'idle',
        run_state: undefined,
      },
    },
    ...(singingWorkflow
      ? [
          {
            nodeType: 'audio_generation' as const,
            idPrefix: 'audio',
            data: {
              label: `${action.name} · 整曲人声`,
              prompt: musicPrompt,
              source_prompt: musicPrompt,
              optimization_status: 'edited' as const,
              params: {
                duration: fullSongDuration,
                instrumental: false,
                language: 'zh',
                format: 'mp3',
                lyrics: fullLyrics,
                generate_audio: true,
              },
              model_str: 'acemusic:acemusic/acestep-v1.5-turbo',
              status: 'idle',
              run_state: undefined,
            },
          },
        ]
      : []),
    ...videoDefinitions,
    {
      nodeType: 'output',
      idPrefix: 'output',
      data: {
        label: `${action.name} · 成片`,
        status: 'idle',
        run_state: undefined,
      },
    },
  ]

  const starterVideo = starter?.find(
    (node) => node.data.nodeType === 'video_generation',
  )
  let starterVideoReused = false
  return definitions.map((definition, index) => {
    let reused: FlowNode | undefined
    if (starter) {
      if (definition.nodeType === 'prompt') {
        reused = starter.find((node) => node.data.nodeType === 'prompt')
      } else if (definition.nodeType === 'image_generation') {
        reused = starter.find(
          (node) => node.data.nodeType === 'image_generation',
        )
      } else if (
        definition.nodeType === 'video_generation' &&
        !starterVideoReused
      ) {
        reused = starterVideo
        starterVideoReused = true
      } else if (definition.nodeType === 'output') {
        reused = starter.find((node) => node.data.nodeType === 'output')
      }
    }
    const initial = initialNodeData(definition.nodeType)
    return {
      id: reused?.id || `${definition.idPrefix}-${suffix}`,
      type: 'canvasNode',
      position: {
        x: start.x + index * WORKFLOW_NODE_GAP,
        y: start.y,
      },
      data: {
        ...initial,
        ...(reused?.data || {}),
        ...definition.data,
        nodeType: definition.nodeType,
        params:
          definition.data.params === undefined
            ? reused?.data.params
            : { ...(reused?.data.params || {}), ...definition.data.params },
      },
      selected: false,
      zIndex: 1,
    }
  })
}

export function replaceVideoNodeWithShots(
  action: ReplaceVideoNodeAction,
  node: FlowNode,
  suffix: string,
): FlowNode[] {
  const duration = Number(action.params.duration) || 5
  const { model_str, execution_engine, workflow_id, connection_pool, scope, v2v_source_required } = node.data
  const shared = Object.fromEntries(Object.entries(node.data.params || {}).filter(([key]) =>
    ['ratio', 'size', 'resolution', 'generate_audio', 'model_str', 'seed', 'fps', 'reference_scope'].includes(key),
  ))
  return action.shots.map((shot, index) => {
    const prompt = workflowVideoPrompt(shot)
    const shotDuration = Number(shot.duration) || duration
    return {
      id: index === 0 ? node.id : `video-${index + 1}-${suffix}`,
      type: 'canvasNode',
      position: {
        x: node.position.x + index * WORKFLOW_NODE_GAP,
        y: node.position.y,
      },
      data: {
        model_str, execution_engine, workflow_id, connection_pool, scope, v2v_source_required,
        nodeType: 'video_generation',
        label: `${action.name} · ${shot.label || `视频 ${index + 1}`}`,
        prompt,
        source_prompt: prompt,
        optimization_status: 'edited',
        params: {
          ...shared,
          ...action.params,
          duration: shotDuration,
          ...(action.params.generate_audio && shot.lyrics && action.params.music_style
            ? { audio_mode: 'singing' }
            : {}),
          ...workflowShotParams(shot),
          ...(shot.lyrics ? { lyrics: shot.lyrics } : {}),
        },
        status: 'idle',
        run_state: undefined,
        preview_url: undefined,
        output_url: undefined,
        audio_url: undefined,
      },
      selected: index === 0 && Boolean(node.selected),
      zIndex: 1,
    }
  })
}

// 拆镜只移动整段的结束图和出边，上一段视频仍从第一镜接入。
export function splitVideoEdges(edges: Edge[], nodes: FlowNode[], shots: FlowNode[]): Edge[] {
  if (shots.length < 2) return edges
  const first = shots[0].id
  const last = shots[shots.length - 1].id
  const byId = new Map(nodes.map(node => [node.id, node.data]))
  return edges.flatMap(edge => {
    if (edge.source === first) return [{ ...edge, source: last }]
    if (edge.target !== first) return [edge]
    const source = byId.get(edge.source)
    if (!source || source.nodeType === 'video_generation' || source.nodeType === 'audio_generation' ||
        source.asset_kind === 'video' || source.asset_kind === 'audio') return [edge]
    if (edge.data?.role === 'tail_frame') return [{ ...edge, target: last }]
    if (edge.data?.role !== 'reference') return [edge]
    const kind = source.production_role || source.asset_kind
    const name = String(source.label || '').replace(/^角色 · /, '')
    const connected = [edge]
    for (let i = 1; i < shots.length; i++) {
      const shot = shots[i]
      const role = canvasInputRole('tail_frame', shots[i - 1].data, shot.data)
      if (role === 'scene_change' || (role === 'cast_change' && kind !== 'scene' && !(kind === 'character' && name))) break
      if (kind === 'character' && voiceOutsideShot(name, shot.data.params?.characters)) continue
      connected.push({ ...edge, id: 'e-' + createId().slice(0, 8), target: shot.id })
    }
    return connected
  })
}

export function removeWorkflowStarterOutputEdge(
  edges: Edge[],
  starter: FlowNode[] | null,
) {
  if (!starter) return edges
  const videoId = starter[2]?.id
  const outputId = starter[3]?.id
  if (!videoId || !outputId) return edges
  return edges.filter(
    (edge) => edge.source !== videoId || edge.target !== outputId,
  )
}

export function generationTargetNodes(nodes: FlowNode[]): FlowNode[] {
  return nodes.filter(
    (node) =>
      node.data.nodeType === 'output' ||
      node.data.nodeType === 'audio_generation',
  )
}

export function resolveGenerationTargetId(
  targets: FlowNode[],
  requestedId: string,
  selectedId: string | null,
): string {
  if (targets.some((node) => node.id === requestedId)) return requestedId
  if (selectedId && targets.some((node) => node.id === selectedId)) {
    return selectedId
  }
  return (
    targets.filter((node) => node.data.nodeType === 'output').at(-1)?.id ||
    targets.at(-1)?.id ||
    ''
  )
}

export function resolveAgentGenerationTarget(
  nodes: FlowNode[],
  requestedId: string,
  workflowOutputId = '',
): string {
  const targets = generationTargetNodes(nodes)
  const requested = nodes.find((node) => node.id === requestedId)
  if (
    requested &&
    [
      'image_generation',
      'video_generation',
      'audio_generation',
      'comfyui',
      'output',
    ].includes(requested.data.nodeType)
  ) {
    return requestedId
  }
  if (targets.some((node) => node.id === workflowOutputId)) {
    return workflowOutputId
  }
  return resolveGenerationTargetId(targets, '', null)
}

/**
 * 画布顶栏「图片 · 尺寸 960 × 540 · 时长…」信息条。
 * 性能：媒体尺寸要等节点渲染出来再读（下一帧），以前这个状态放在整页里，选中一次节点整页多渲染两次；
 * 拆成独立组件后只刷新这一小块。
 */
function CanvasSelectionInfo({ selected, selectedCount }: { selected: FlowNode | null; selectedCount: number }) {
  const selectedNodeId = selected?.id || ''
  const [selectionMedia, setSelectionMedia] = useState<{ w: number; h: number; dur: number } | null>(null)
  const selectedMediaKey = selected ? String(selected.data.outputUrl || selected.data.previewUrl || selected.data.audioUrl || '') : ''
  useEffect(() => {
    /* 换节点先清空（只刷新这一小块），避免短暂显示上一个节点的尺寸 */
    setSelectionMedia(null)
    if (!selectedNodeId || !selectedMediaKey) return
    let stop = false
    let cleanup = () => {}
    const read = () => {
      if (stop) return
      const root = document.querySelector(`[data-node-id="${CSS.escape(selectedNodeId)}"]`)
      const video = root?.querySelector('video')
      const audio = root?.querySelector('audio')
      const img = root?.querySelector<HTMLImageElement>('.sf-node-preview img, img')
      if (video) {
        const update = () => setSelectionMedia({ w: video.videoWidth, h: video.videoHeight, dur: video.duration || 0 })
        if (video.readyState >= 1) update()
        video.addEventListener('loadedmetadata', update)
        cleanup = () => video.removeEventListener('loadedmetadata', update)
      } else if (audio) {
        const update = () => setSelectionMedia({ w: 0, h: 0, dur: audio.duration || 0 })
        if (audio.readyState >= 1) update()
        audio.addEventListener('loadedmetadata', update)
        cleanup = () => audio.removeEventListener('loadedmetadata', update)
      } else if (img) {
        const update = () => setSelectionMedia({ w: img.naturalWidth, h: img.naturalHeight, dur: 0 })
        if (img.complete && img.naturalWidth) update()
        img.addEventListener('load', update)
        cleanup = () => img.removeEventListener('load', update)
      }
    }
    const frame = window.requestAnimationFrame(read)
    return () => {
      stop = true
      window.cancelAnimationFrame(frame)
      cleanup()
    }
  }, [selectedNodeId, selectedMediaKey])

  const selectionInfo = (() => {
    if (selectedCount > 1) return [`已选 ${selectedCount} 个节点`]
    if (!selected) return [] as string[]
    const t = selected.data.nodeType
    if (t === 'note') return ['注释', `${String(selected.data.note_text || '').trim().length} 字`, '双击编辑']
    const kind = t === 'video_generation' || selected.data.asset_kind === 'video' ? '视频'
      : t === 'audio_generation' || selected.data.asset_kind === 'audio' ? '音频'
      : t === 'prompt' ? '文本' : t === 'group' ? '分组' : t === 'output' ? '合成视频' : '图片'
    if (selected.data.workspace_script) return ['剧本工坊', '点卡片上的「打开剧本」，在画布里打开它的剧本工作台']
    const parts = [kind]
    if (kind === '文本') {
      parts.push(`${String(selected.data.prompt || '').trim().length} 字`)
      return parts
    }
    /* 还没有结果时不显示一排「—」，直接说未生成 */
    if (kind !== '音频' && selectionMedia?.w) parts.push(`尺寸 ${selectionMedia.w} × ${selectionMedia.h}`)
    else if (kind !== '音频' && !selected.data.outputUrl && !selected.data.previewUrl) parts.push('未生成')
    if (kind === '视频' || kind === '音频' || kind === '合成视频') {
      const dur = selectionMedia?.dur || 0
      if (dur) parts.push(`时长 ${dur.toFixed(2)} 秒`)
      else if (selected.data.params?.duration) parts.push(`时长 ${String(selected.data.params.duration)} 秒`)
    }
    if ((kind === '视频' || kind === '合成视频') && selectionMedia?.dur) {
      const fps = Number(selected.data.params?.fps || 0)
      parts.push(`帧率 ${fps ? `${fps} fps` : '—'}`)
      parts.push(`帧数 ${fps && selectionMedia?.dur ? `${Math.round(fps * selectionMedia.dur)} 帧` : '—'}`)
    }
    return parts
  })()

  return (
    <>
      {selectionInfo.map((part, index) => (
        <span key={index}>{part}</span>
      ))}
    </>
  )
}

export default function ProjectCanvasRoute() {
  const { id } = useParams()
  const nodeClipboardRef = useRef<NodeClipboard | null>(null)
  return <ReactFlowProvider key={id}><ProjectCanvasPage nodeClipboardRef={nodeClipboardRef} /></ReactFlowProvider>
}

function ProjectCanvasPage({ nodeClipboardRef }: { nodeClipboardRef: { current: NodeClipboard | null } }) {
  const { id = '' } = useParams<{ id: string }>()
  const { user } = useAuth()
  const draftKey = user?.id && id ? 'sf_canvas_unsaved:' + user.id + ':' + id : ''
  const taskKey = user?.id && id ? 'sf_canvas_task:' + user.id + ':' + id : ''
  const [localDraft, setLocalDraft] = useState(() => readCanvasDraft(draftKey))
  const [draftOpen, setDraftOpen] = useState(true)
  const backedUp = useRef<ReturnType<typeof readCanvasDraft>>(null)
  const [backupNotice, setBackupNotice] = useState('')
  /* 本机能力自检（合并视频要 ffmpeg）；标签页标题的失败提醒（useTabTitleNotice 在 canvasRunActive 之后才能调用，这里先放个引用） */
  const caps = useCapabilities()
  const canvasTabFailedRef = useRef<() => void>(() => undefined)
  const [searchParams] = useSearchParams()
  const requestedNodeId = searchParams.get('node') || ''
  const initialNodeId = useRef(requestedNodeId)
  const location = useLocation()
  const u30Draft = typeof location.state?.u30Draft === 'string' ? location.state.u30Draft : ''
  const nav = useNavigate()
  const toast = useToast()
  const ask = useAsk()
  useEffect(() => {
    if (id) rememberProjectView(id, 'canvas')
  }, [id])
  const [nodes, setNodes] = useNodesState<FlowNode>([])
  const [edges, setEdges] = useEdgesState<Edge>([])
  const liveGraphRef = useRef({ nodes, edges })
  liveGraphRef.current = { nodes, edges }
  const [viewport, setViewport] = useState<Viewport>({ x: 20, y: 20, zoom: 0.9 })
  const [project, setProject] = useState<Project | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [immersiveCanvas, setImmersiveCanvas] = useState(false)
  const [switchingView, setSwitchingView] = useState(false)
  const [selectedNodeIds, setSelectedNodeIds] = useState<string[]>([])
  // 平移、缩小画布时保留正在请求的文本节点，避免视口裁剪中断写作。
  const [pendingTextIds, setPendingTextIds] = useState<Set<string>>(() => new Set())
  const setTextPending = useCallback((nodeId: string, pending: boolean) => {
    setPendingTextIds(current => {
      const next = new Set(current)
      if (pending) next.add(nodeId)
      else next.delete(nodeId)
      return next
    })
  }, [])
  const selectedId = selectedNodeIds.length === 1 ? selectedNodeIds[0] : null
  const [framedNode, setFramedNode] = useState('')
  const framingRelated = !!selectedId && selectedId === framedNode
  const setSelectedId = useCallback((value: SetStateAction<string | null>) => {
    setFramedNode('')
    setSelectedNodeIds((current) => {
      const selected = current.length === 1 ? current[0] : null
      const next = typeof value === 'function' ? value(selected) : value
      return next ? [next] : []
    })
  }, [])
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [nextShot, setNextShot] = useState<{ id: string; durations: number[] } | null>(null)
  const [storyboardId, setStoryboardId] = useState<string | null>(null)
  const [comparison, setComparison] = useState<
    { project: string; images: CompareImage[] } | { project: string; videos: [CanvasTake, CanvasTake] } | null
  >(null)
  const [reviewOpen, setReviewOpen] = useState<false | 'all' | 'warnings'>(false)
  const [reviewNotice, setReviewNotice] = useState('')
  useEffect(() => {
    if (!reviewNotice) return
    if (!reviewOpen) { setReviewNotice(''); return }
    const timer = window.setTimeout(() => setReviewNotice(''), 3200)
    return () => window.clearTimeout(timer)
  }, [reviewOpen, reviewNotice])
  useEffect(() => {
    const liveIds = new Set(nodes.map((node) => node.id))
    setSelectedNodeIds((current) => {
      const next = current.filter((nodeId) => liveIds.has(nodeId))
      return next.length === current.length ? current : next
    })
  }, [nodes])
  const [savedAt, setSavedAt] = useState<string | null>(null)
  const [savedCanvasSnapshot, setSavedCanvasSnapshot] = useState('')
  const [canvasSaveError, setSaveError] = useState('')
  const [assetSync, setAssetSync] = useState(() => new Map<string, 'pending' | 'failed'>())
  const unsynced = [...assetSync.values()].filter(state => state === 'failed').length
  const saveError = canvasSaveError || (unsynced ? `${unsynced} 个素材未同步到工坊，请勿刷新` : '')
  const conflictRef = useRef<ApiError | null>(null)
  const [savingBeforeLeave, setSavingBeforeLeave] = useState(false)
  const [addMenu, setAddMenu] = useState<{
    x: number
    y: number
    position: XYPosition
    fromToolbar?: boolean
    connection?: {
      sourceId: string
      direction: 'input' | 'output'
    }
  } | null>(null)
  const [canvasMenu, setCanvasMenu] = useState<{
    x: number
    y: number
    width: number
    position: XYPosition
  } | null>(null)
  const [nodeMenu, setNodeMenu] = useState<{
    nodeId: string
    x: number
    y: number
    width: number
  } | null>(null)
  const [previewing, setPreviewing] = useState(false)
  const [running, setRunning] = useState(false)
  const [savingRetry, setSavingRetry] = useState(false)
  const retryDisabled = previewing || running || savingRetry
  const retryLabel = savingRetry ? '保存画布中…' : '重试失败项'
  const [run, setRun] = useState<CanvasRun | null>(null)
  const [runPreview, setRunPreview] = useState<RunPreview | null>(null)
  const [previewAll, setPreviewAll] = useState(false)
  const [generationTargetId, setGenerationTargetId] = useState('')
  const [recoveringRunId, setRecoveringRunId] = useState('')
  const [lightboxMedia, setLightboxMedia] = useState<{
    src: string
    title: string
    kind: 'image' | 'video'
  } | null>(null)
  const [agentOpen, setAgentOpen] = useState(Boolean(u30Draft))
  const [agentExpanded, setAgentExpanded] = useState(true)
  /* 顶栏「AI 助手」是唯一入口：收到事件就开关面板，开关后把状态告诉顶栏 */
  useEffect(() => {
    const onToggle = (event: Event) => {
      const detail = (event as CustomEvent<AiToggleDetail>).detail
      if (detail) detail.handled = true
      setAgentOpen((open) => {
        const next = detail?.toggle === false ? true : !open
        if (next) {
          window.setTimeout(() => {
            document.querySelector<HTMLTextAreaElement>('#canvas-agent textarea')?.focus()
          }, 0)
        }
        return next
      })
    }
    window.addEventListener(CANVAS_AGENT_EVENT, onToggle)
    return () => window.removeEventListener(CANVAS_AGENT_EVENT, onToggle)
  }, [])
  useEffect(() => {
    emitAiState({ open: agentOpen, source: 'canvas' })
  }, [agentOpen])
  useEffect(() => () => emitAiState({ open: false, source: 'canvas' }), [])
  const [agentDraft, setAgentDraft] = useState(() => u30Draft ? { projectId: id, text: u30Draft } : loadAgentDraft(id))
  const agentInput = agentDraft.projectId === id ? agentDraft.text : ''
  useEffect(() => {
    if (u30Draft) nav(location.pathname + location.search, { replace: true, state: null })
  }, [location.pathname, location.search, nav, u30Draft])
  const [agentExcludedSelection, setAgentExcludedSelection] = useState<string | null>(null)
  const [agentBusy, setAgentBusy] = useState(false)
  const agentSendingRef = useRef(false)
  const agentPlanningRef = useRef<AbortController | null>(null)
  const [agentPlanning, setAgentPlanning] = useState(false)
  const [agentProgress, setAgentProgress] = useState('')
  /* 画布导演流式写剧本时边写边显示的正文（不存进对话历史），以及停止按钮的说法 */
  const [agentLiveText, setAgentLiveText] = useState('')
  const [agentAnalysisId, setAgentAnalysisId] = useState<string>()
  const [agentWritingStory, setAgentWritingStory] = useState(false)
  const [agentMessages, setAgentMessages] = useState<AgentMessage[]>(() =>
    loadAgentMessages(id),
  )
  // 不同节点的请求可能倒序返回，切换选区时也要保留各自正在修改的建议稿。
  const [suggestions, setSuggestions] = useState(() => new Map<string, PromptCandidate | 'pending'>())
  const suggestion = selectedId ? suggestions.get(selectedId) : null
  const optimizingId = suggestion === 'pending' ? selectedId : null
  const promptCandidate = suggestion && suggestion !== 'pending' ? suggestion : null
  const [promptRevision, setPromptRevision] = useState(0)
  const pendingPrompts = useRef(new Set<() => void>()).current
  const flushPromptEdits = useCallback(() => {
    // 退出页面时来不及等正常防抖，先让画布快照拿到最后一次输入和内联引用。
    if (pendingPrompts.size) flushSync(() => pendingPrompts.forEach(commit => commit()))
  }, [pendingPrompts])
  const [modelRevision, setModelRevision] = useState(0)
  const [assets, setAssets] = useState<Asset[]>([])
  const [projectAssets, setProjectAssets] = useState<ProjectAsset[]>([])
  const [comfyWorkflows, setComfyWorkflows] = useState<ComfyWorkflowOption[]>([])
  const [workflowStatus, setWorkflowStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const comfyWorkflowRequest = useRef<Promise<ComfyWorkflowOption[]> | null>(null)
  const [comfyInstances, setComfyInstances] = useState<ComfyInstanceOption[]>([])
  const mediaBatchRef = useRef<File[] | null>(null)
  const [mediaProgress, setMediaProgress] = useState<{ current: number; total: number; name: string } | null>(null)
  const importingMedia = Boolean(mediaProgress)
  const [mediaDropHint, setMediaDropHint] = useState('')
  useLayoutEffect(() => {
    mediaBatchRef.current = null
    setMediaProgress(null)
    setMediaDropHint('')
  }, [id])
  const [miniMapOpen, setMiniMapOpen] = useState(false)
  const [canvasTool, setCanvasTool] = useState<'select' | 'hand'>('select')
  /* 11-24 照 SHUO：网格点（.）、连接线（B）显隐，记在本机 */
  const [gridVisible, setGridVisible] = useState(() => localStorage.getItem('sf_canvas_grid') !== '0')
  const [edgesVisible, setEdgesVisible] = useState(() => localStorage.getItem('sf_canvas_edges') !== '0')
  const [relatedEdgesOnly, setRelatedEdgesOnly] = useState(() => localStorage.getItem('sf_canvas_related_edges') === '1')
  useEffect(() => { localStorage.setItem('sf_canvas_related_edges', relatedEdgesOnly ? '1' : '0') }, [relatedEdgesOnly])
  useEffect(() => { localStorage.setItem('sf_canvas_grid', gridVisible ? '1' : '0') }, [gridVisible])
  useEffect(() => { localStorage.setItem('sf_canvas_edges', edgesVisible ? '1' : '0') }, [edgesVisible])
  /* 网格吸附（默认关）、新手引导（看过一次就不再出现），记在本机 */
  const [snapGrid, setSnapGrid] = useState(() => localStorage.getItem('sf_canvas_snap') === '1')
  useEffect(() => { localStorage.setItem('sf_canvas_snap', snapGrid ? '1' : '0') }, [snapGrid])
  const [guideOpen, setGuideOpen] = useState(() => localStorage.getItem('sf_canvas_guide_done') !== '1')
  const [generationDockHost, setGenerationDockHost] =
    useState<HTMLDivElement | null>(null)
  const [narrowCanvas, setNarrowCanvas] = useState(() => window.matchMedia('(max-width: 760px)').matches)
  const [compactCanvas, setCompactCanvas] = useState(() => window.matchMedia('(max-width: 1199px)').matches)
  const [addPinned, setAddPinned] = useState(false)
  const [nodeRailOpen, setNodeRailOpen] = useState(
    () => !window.matchMedia('(max-width: 760px)').matches && localStorage.getItem('sf_canvas_node_rail_open') !== '0',
  )
  const [nodeRailQuery, setNodeRailQuery] = useState('')
  const [nodeRailFilter, setNodeRailFilter] = useState<CanvasRailFilter>('all')
  const [historyCounts, setHistoryCounts] = useState({ undo: 0, redo: 0 })

  const revisionRef = useRef(0)
  const saveTimer = useRef<number | null>(null)
  const saveQueueRef = useRef<Promise<void> | null>(null)
  const workspacePromptBaselines = useRef(new Map<string, WorkspacePromptBaseline>())
  const savedSnapshot = useRef('')
  const historySnapshotRef = useRef<HistoryPoint | null>(null)
  const historyBaseRef = useRef<HistoryPoint | null>(null)
  const historyTimer = useRef<number | null>(null)
  const agentHistoryProjectRef = useRef(id)
  /* 11-24 打磨 2：保存失败自动重试、同一轮失败只提示一次；停止后迟到的轮询结果不再把状态改回「运行中」 */
  const saveFailRef = useRef({ count: 0, warned: false })
  const saveRetryTimer = useRef<number | null>(null)
  const [saveRetryTick, setSaveRetryTick] = useState(0)
  const canceledRunIdsRef = useRef(new Set<string>())
  const batchBusyRef = useRef(false)
  const stopBusyRef = useRef(false)
  const canvasIdRef = useRef(id)
  canvasIdRef.current = id
  /* C3（11-25）：同一张画布开了两个窗口 → 「只读查看 / 在这里接管」。处理函数在后面赋值（要用到 loadCanvas / persist） */
  const presenceHandlersRef = useRef<CanvasPresenceHandlers>({})
  const presence = useCanvasPresence(id, presenceHandlersRef)
  const canvasReadOnly = presence.readOnly
  // 窄桌面一次只停靠一侧。关闭助手后恢复原有节点栏，不覆盖用户的展开偏好。
  const singleSidebar = compactCanvas && !narrowCanvas && agentOpen && agentExpanded
  const showAddShelf = addPinned && !narrowCanvas && !immersiveCanvas && !canvasReadOnly && !singleSidebar
  const showNodeRail = nodeRailOpen && !showAddShelf && !singleSidebar
  const canvasReadOnlyRef = useRef(canvasReadOnly)
  canvasReadOnlyRef.current = canvasReadOnly
  const presenceRef = useRef(presence)
  presenceRef.current = presence
  const readOnlyToastAt = useRef(0)
  const notifyReadOnly = useCallback(() => {
    const now = Date.now()
    if (now - readOnlyToastAt.current < 3500) return
    readOnlyToastAt.current = now
    toast.warn(PRESENCE_TEXT.blocked)
  }, [toast])
  const notifyReadOnlyRef = useRef(notifyReadOnly)
  notifyReadOnlyRef.current = notifyReadOnly
  /* 快捷键帮助面板（? / Shift+/ 或工具栏「?」） */
  const [shortcutHelpOpen, setShortcutHelpOpen] = useState(false)
  const closeShortcutHelp = useCallback(() => setShortcutHelpOpen(false), [])

  useEffect(() => {
    const narrow = window.matchMedia('(max-width: 760px)')
    const compact = window.matchMedia('(max-width: 1199px)')
    const updateCompact = () => setCompactCanvas(compact.matches)
    const updateLayout = () => {
      setNarrowCanvas(narrow.matches)
      if (narrow.matches) setAddPinned(false)
      setNodeRailOpen(!narrow.matches && localStorage.getItem('sf_canvas_node_rail_open') !== '0')
    }
    narrow.addEventListener('change', updateLayout)
    compact.addEventListener('change', updateCompact)
    return () => {
      narrow.removeEventListener('change', updateLayout)
      compact.removeEventListener('change', updateCompact)
    }
  }, [])

  useEffect(() => {
    const viewport = window.visualViewport
    const root = stageRef.current?.closest<HTMLElement>('.sf-canvas-editor')
    if (!loaded || !narrowCanvas || !viewport || !root) return
    const updateHeight = () => root.style.setProperty('--canvas-visible-height', `${viewport.height}px`)
    updateHeight()
    viewport.addEventListener('resize', updateHeight)
    return () => {
      viewport.removeEventListener('resize', updateHeight)
      root.style.removeProperty('--canvas-visible-height')
    }
  }, [loaded, narrowCanvas])

  useEffect(() => {
    if (agentHistoryProjectRef.current === id) return
    agentHistoryProjectRef.current = id
    setAgentMessages(loadAgentMessages(id))
    setAgentDraft(loadAgentDraft(id))
  }, [id])

  useEffect(() => {
    if (!id || agentDraft.projectId !== id) return
    try {
      const key = `sf_canvas_agent_draft:${id}`
      if (agentDraft.text) localStorage.setItem(key, agentDraft.text)
      else localStorage.removeItem(key)
    } catch {
      // Storage is optional.
    }
  }, [agentDraft, id])

  function setAgentInput(value: SetStateAction<string>) {
    setAgentDraft((current) => ({
      projectId: id,
      text: typeof value === 'function' ? value(current.projectId === id ? current.text : '') : value,
    }))
  }

  useEffect(() => {
    setAgentExcludedSelection(null)
  }, [id, selectedNodeIds])

  useEffect(() => {
    const refresh = () => {
      comfyOptionsCache = null
      availableModelsCache.clear()
      setModelRevision(value => value + 1)
    }
    window.addEventListener(REFRESH_MODELS_EVENT, refresh)
    return () => window.removeEventListener(REFRESH_MODELS_EVENT, refresh)
  }, [])

  useEffect(() => {
    let active = true
    setWorkflowStatus('loading')
    comfyWorkflowRequest.current = loadComfyOptions()
      .then(([workflowOut, instanceOut]) => {
        if (active) {
          setComfyWorkflows(workflowOut.items || [])
          setComfyInstances(instanceOut.items || [])
          setWorkflowStatus('ready')
        }
        return workflowOut.items || []
      })
      .catch(() => {
        if (active) {
          setComfyWorkflows([])
          setComfyInstances([])
          setWorkflowStatus('error')
        }
        return []
      })
    return () => {
      active = false
    }
  }, [id, modelRevision])

  useEffect(() => {
    if (!id || agentHistoryProjectRef.current !== id) return
    const saved = agentMessages
      .filter((message) => message.id !== AGENT_WELCOME.id)
      .slice(-12)
      .map(({ id: messageId, role, text }) => ({ id: messageId, role, text }))
    try {
      localStorage.setItem(
        `sf_canvas_agent_history:${id}`,
        JSON.stringify(saved),
      )
    } catch {
      // 历史只是辅助上下文，存储失败不影响画布操作。
    }
  }, [agentMessages, id])
  const historyRef = useRef<{ past: HistoryPoint[]; future: HistoryPoint[] }>({ past: [], future: [] })
  const assetEdits = useRef(new Map<string, AssetEdit>())
  function historyPoint(snapshot: string, graphNodes = liveGraphRef.current.nodes): HistoryPoint {
    const edits = new Map<string, AssetEdit>()
    for (const { id, data } of graphNodes) {
      if (data.project_asset_id) edits.set(id, { ...assetEdits.current.get(id), customized: data.prompt_customized })
    }
    return { snapshot, assetEdits: edits }
  }
  /* 打磨 12：节点的运行状态（生成中 / 失败 / 生成结果 asset_ids）不进撤销历史。撤销 / 重做时按 id 带回最新的，
     删掉又撤销回来的节点用这里记着的最后一次状态（以前撤销一次，所有生成结果和「生成中」都从画布上消失，要刷新才回来） */
  const runtimeStateRef = useRef(new Map<string, Pick<FlowData, 'status' | 'run_state' | 'last_failure'>>())
  const projectAssetTimers = useRef(new Map<string, number>())
  const projectAssetPending = useRef(new Map<string, ProjectAssetSavePatch>())
  const projectAssetSaving = useRef(new Map<string, Promise<boolean>>())
  const addingProjectAsset = useRef(false)
  const startingRunRef = useRef(false)
  const nodeTaskRef = useRef<{
    projectId: string; nodeId: string; taskId: string; stopping: boolean; restoring: boolean; controller: AbortController
  } | null>(null)
  const restoredTaskKey = useRef('')
  const fitOnLoad = useRef(false)
  const applyingHistoryRef = useRef(false)
  const viewportRef = useRef<Viewport>(viewport)
  const loadedRef = useRef(false)
  const pollingRef = useRef<number | null>(null)
  const pollingAssetsSignatureRef = useRef('')
  const pollingRunSignatureRef = useRef('')
  const displayNodesCacheRef = useRef(
    new Map<
      string,
      {
        sourceNode: FlowNode
        assets: Asset[]
        runSignature: string
        displayNode: FlowNode
      }
    >(),
  )
  const editorActionsRef = useRef<CanvasEditorActions | null>(null)
  const zoomLabelRef = useRef<HTMLButtonElement | null>(null)
  const flowRef = useRef<BeefCanvasHandle | null>(null)
  const stageRef = useRef<HTMLElement | null>(null)
  const mediaInputRef = useRef<HTMLInputElement | null>(null)
  const importPositionRef = useRef<XYPosition | null>(null)

  const selected = nodes.find((node) => node.id === selectedId) || null
  const agentSelectionKey = selectedNodeIds.join('\u001f')
  const agentReferenceNodeIds = agentExcludedSelection === agentSelectionKey ? [] : selectedNodeIds
  const expandedNode = nodes.find((node) => node.id === expandedId) || null
  const selectedEdge = edges.find((edge) => edge.selected) || null
  const activeRun = Boolean(run && RUN_ACTIVE.has(run.status))
  const activeRunId = activeRun ? run?.id || '' : recoveringRunId
  const interruptedSequence = Boolean(run?.summary?.sequential && run.status !== 'canceled')
  const canRetryRun = Boolean(
    run &&
      !RUN_ACTIVE.has(run.status) &&
      (run.nodes || []).some((node) =>
        ['failed', 'blocked'].includes(node.status) || (interruptedSequence && node.status === 'canceled'),
      ),
  )
  const nodeById = useMemo(
    () => new Map(nodes.map((node) => [node.id, node])),
    [nodes],
  )
  const nodeMenuNode = nodeMenu ? nodeById.get(nodeMenu.nodeId) || null : null
  const canGroupSelection = selectedNodeIds.length > 1 && selectedNodeIds.every(
    (nodeId) => nodeById.has(nodeId) && nodeById.get(nodeId)?.data.nodeType !== 'group',
  )
  const nodeMenuRunNode = nodeMenu
    ? (run?.nodes || []).find((node) => node.node_id === nodeMenu.nodeId)
    : undefined
  const nodeMenuAssetId = String(
    nodeMenuRunNode?.asset_ids?.[0] ||
      nodeMenuNode?.data.run_state?.asset_ids?.[0] ||
      nodeMenuNode?.data.asset_id ||
      '',
  )
  const nodeMenuAsset = assets.find((asset) => asset.id === nodeMenuAssetId)
  const nodeMenuMediaPath = String(
    nodeMenuAsset?.url ||
      nodeMenuNode?.data.asset_url ||
      nodeMenuNode?.data.outputUrl ||
      nodeMenuNode?.data.audioUrl ||
      nodeMenuNode?.data.previewUrl ||
      '',
  )
  const nodeMenuTaskId = String(nodeMenuNode?.data.run_state?.task_id || '')
  const runNodeById = useMemo(
    () => new Map((run?.nodes || []).map((node) => [node.node_id, node])),
    [run],
  )
  const connections = useMemo(() => {
    if (!selectedId) {
      return {
        upstream: [] as ConnectedNode[],
        downstream: [] as ConnectedNode[],
        textSources: [],
        relatedNodeIds: new Set<string>(),
      }
    }
    const collect = (items: Edge[]) => items.flatMap(edge => {
      const node = nodeById.get(edge.source === selectedId ? edge.target : edge.source)
      return node ? [{
        id: node.id,
        edgeId: edge.id,
        label: displayNodeLabel(node.data.label) || TYPE_LABEL[node.data.nodeType],
        type: node.data.nodeType,
        assetKind: String(node.data.asset_kind || ''),
        voiceActor: edge.data?.role === 'voice_reference' ? String(edge.data.voice_actor || '') : undefined,
        audioUrl: node.data.audioUrl,
        fromPrevious: edge.target === selectedId && (
          (edge.data?.role === 'tail_frame' && (node.data.nodeType === 'video_generation' || node.data.asset_kind === 'video')) ||
          (!edge.data?.role && node.data.nodeType === 'video_generation')
        ),
        role: canvasInputRole(edge.data?.role, nodeById.get(edge.source)?.data, nodeById.get(edge.target)?.data),
      }] : []
    })
    const upstream = collect(edges.filter((edge) => edge.target === selectedId))
    const downstream = collect(edges.filter((edge) => edge.source === selectedId))
    return {
      upstream,
      downstream,
      textSources: canvasTextSources(selectedId, nodeById, edges),
      relatedNodeIds: new Set([
        selectedId,
        ...upstream.map((node) => node.id),
        ...downstream.map((node) => node.id),
      ]),
    }
  }, [edges, nodeById, selectedId])

  const referenceLinks = useMemo(() => {
    return canvasReferenceLinks(nodes, edges, assets)
  }, [assets, edges, nodes])

  const displayNodes = useMemo(() => {
    const previousCache = displayNodesCacheRef.current
    const nextCache = displayNodesCacheRef.current
    const mapped = nodes.map((node) => {
        const current = runNodeById.get(node.id)
        if (!current) return node
        const runSignature = JSON.stringify(current)
        const cached = previousCache.get(node.id)
        if (
          cached &&
          cached.sourceNode === node &&
          cached.assets === assets &&
          cached.runSignature === runSignature
        ) {
          nextCache.set(node.id, cached)
          return cached.displayNode
        }
        const result = current.result || {}
        const stage =
          typeof result.stage === 'string' && result.stage.trim()
            ? result.stage
            : null
        const displayStatus =
          current.status === 'running' &&
          (stage?.includes('队列') || stage?.includes('排队'))
            ? 'queued'
            : current.status
        const linkedAssets = (current.asset_ids || [])
          .map((assetId) => assets.find((asset) => asset.id === assetId))
          .filter((asset): asset is Asset => Boolean(asset))
        const mediaAsset =
          node.data.nodeType === 'output' ||
          node.data.nodeType === 'video_generation'
            ? linkedAssets.find((asset) => asset.type === 'video') || linkedAssets[0]
            : node.data.nodeType === 'comfyui'
              ? linkedAssets.find((asset) => asset.type === 'video') ||
                linkedAssets.find((asset) => asset.type === 'image') ||
                linkedAssets[0]
            : linkedAssets.find((asset) => asset.type === 'image') || linkedAssets[0]
        const hasCurrentMedia =
          Boolean(mediaAsset) &&
          ['succeeded', 'reused'].includes(displayStatus)
        const displayNode: FlowNode = {
          ...node,
          data: {
            ...node.data,
            status: displayStatus,
            previewUrl:
              mediaAsset?.type === 'image'
                ? mediaAsset.url || undefined
                : undefined,
            outputUrl:
              mediaAsset?.type === 'video'
                ? mediaAsset.url || undefined
                : undefined,
            audioUrl:
              mediaAsset?.type === 'audio'
                ? mediaAsset.url || undefined
                : undefined,
            mediaDuration:
              mediaAsset?.type === 'audio'
                ? Number(mediaAsset.duration_sec) || undefined
                : undefined,
            mediaPrompt:
              mediaAsset?.source_prompt ||
              (typeof result.prompt === 'string' ? result.prompt : '') ||
              (hasCurrentMedia ? node.data.mediaPrompt : undefined),
            run_state: {
              ...node.data.run_state,
              run_id: current.run_id,
              status: displayStatus,
              signature: current.input_signature,
              result_version: current.result_version,
              task_id: current.task_id,
              asset_ids: current.asset_ids,
              error: current.error,
              blocking_reason: current.blocking_reason,
              progress: Number(result.progress) || 0,
              result_prompt:
                typeof result.prompt === 'string'
                  ? result.prompt
                  : node.data.run_state?.result_prompt,
              h3_execution_prompt: typeof result.h3_execution_prompt === 'string'
                ? result.h3_execution_prompt : node.data.run_state?.h3_execution_prompt,
              h3_workflow_id: typeof result.h3_workflow_id === 'string'
                ? result.h3_workflow_id : node.data.run_state?.h3_workflow_id,
              stage,
              started_at:
                typeof result.started_at === 'string'
                  ? result.started_at
                  : node.data.run_state?.started_at,
            },
          },
        }
        nextCache.set(node.id, {
          sourceNode: node,
          assets,
          runSignature,
          displayNode,
        })
        return displayNode
      })
    const liveNodeIds = new Set(nodes.map((node) => node.id))
    for (const nodeId of previousCache.keys()) {
      if (!liveNodeIds.has(nodeId)) nextCache.delete(nodeId)
    }
    return mapped
  }, [assets, nodes, runNodeById])

  const displayEdges = useMemo<Edge[]>(
    () =>
      edges.map((edge) => {
        const sourceData = nodeById.get(edge.source)?.data
        const targetData = nodeById.get(edge.target)?.data
        const sourceStatus = runNodeById.get(edge.source)?.status || sourceData?.run_state?.status || sourceData?.status
        const targetStatus = runNodeById.get(edge.target)?.status || targetData?.run_state?.status || targetData?.status
        const role = canvasInputRole(edge.data?.role, sourceData, targetData)
        const tailLink = edge.data?.role === 'tail_frame' || role === 'continuity' || role === 'scene_change' || role === 'cast_change'
        const singingLink = targetData?.nodeType === 'video_generation' && (
          sourceData?.nodeType === 'audio_generation' || (sourceData?.nodeType === 'project_asset' && sourceData.asset_kind === 'audio')
        )
        const referenceLink = !singingLink && edge.data?.role === 'reference'
        const sourceVideoLink = edge.data?.role === 'source_video'
        const live = isCanvasNodeAnimating(sourceStatus) || isCanvasNodeAnimating(targetStatus)
        const waiting =
          Boolean(run) &&
          !live &&
          (['pending', 'queued'].includes(sourceStatus || '') ||
            ['pending', 'queued'].includes(targetStatus || ''))
        const classes = [
          edge.selected ? 'selected' : '',
          live ? 'live' : '',
          waiting ? 'queued' : '',
        ]
          .filter(Boolean)
          .join(' ')
        return {
          ...edge,
          label: tailLink
            ? role === 'tail_frame' ? '尾帧定格' : role === 'reference' ? '上镜参考' : railRoleLabels[role]
            : edge.data?.role === 'first_frame'
              ? '首帧驱动'
            : sourceVideoLink
              ? '动作源视频'
              : referenceLink
                ? '参考图'
                : singingLink
                  ? role === 'voice_reference' ? String(edge.data?.voice_actor || '角色') + ' · 音色' : '演唱参考'
                  : edge.label,
          labelStyle: tailLink || referenceLink || sourceVideoLink || singingLink
            ? { fill: '#7d8aa0', fontSize: 10, fontWeight: 500 }
            : edge.labelStyle,
          labelBgStyle: tailLink || referenceLink || sourceVideoLink || singingLink
            ? { fill: '#fbfbfc', fillOpacity: 0.96 }
            : edge.labelBgStyle,
          labelBgPadding:
            tailLink || referenceLink || sourceVideoLink || singingLink
              ? [7, 3]
              : edge.labelBgPadding,
          labelBgBorderRadius:
            tailLink || referenceLink || sourceVideoLink || singingLink
              ? 8
              : edge.labelBgBorderRadius,
          animated: live,
          className: classes,
          style: {
            ...edge.style,
            stroke: live ? '#7187a3' : '#9d9d97',
            strokeWidth: live ? 1.35 : 1,
            opacity: live ? 1 : 0.52,
          },
        }
      }),
    [edges, nodeById, run, runNodeById],
  )

  const railNodes = useMemo(
    () =>
      [...displayNodes].sort((a, b) => {
        const typeOrder: CanvasGraphNodeType[] = [
          'prompt',
          'project_asset',
          'image_generation',
          'video_generation',
          'audio_generation',
          'comfyui',
          'output',
        ]
        return (
          typeOrder.indexOf(a.data.nodeType) - typeOrder.indexOf(b.data.nodeType) ||
          railNameOrder.compare(displayNodeLabel(a.data.label), displayNodeLabel(b.data.label))
        )
      }),
    [displayNodes],
  )
  const generationTargets = useMemo(
    () => generationTargetNodes(displayNodes),
    [displayNodes],
  )
  const activeGenerationTargetId = resolveGenerationTargetId(
    generationTargets,
    generationTargetId,
    selectedId,
  )
  const activeGenerationTarget =
    generationTargets.find((node) => node.id === activeGenerationTargetId) || null
  const runProgress = useMemo(() => {
    const passNodeIds = new Set(
      (run?.summary?.entries || [])
        .filter((entry) => entry.action === 'pass')
        .map((entry) => entry.node_id),
    )
    const items = (run?.nodes || []).filter(
      (node) => !passNodeIds.has(node.node_id),
    )
    const total = items.length
    const terminal = items.filter((node) =>
      ['succeeded', 'reused', 'failed', 'blocked', 'canceled'].includes(node.status),
    ).length
    const runningCount = items.filter((node) =>
      ['pending', 'queued', 'running', 'leased', 'awaiting_poll', 'requeued'].includes(
        node.status,
      ),
    ).length
    const activeOutputs = items.filter(
      (node) =>
        node.node_type === 'output' &&
        ['running', 'leased', 'awaiting_poll'].includes(node.status),
    )
    const outputComposing =
      activeOutputs.length === 1 &&
      runningCount === 1 &&
      terminal === total - 1
    const failedCount = items.filter((node) =>
      ['failed', 'blocked', 'canceled'].includes(node.status),
    ).length
    const percent = total ? Math.round((terminal / total) * 100) : 0
    return {
      total,
      terminal,
      runningCount,
      failedCount,
      outputComposing,
      percent: Math.max(0, Math.min(100, percent)),
    }
  }, [run])

  // Share catalog initialization so late metadata cannot restart an editing session.
  /* 剧本卡片第一次出现时，顺手把素材按角色 / 场景 / 道具分组排好 */
  const pendingArrangeRef = useRef(false)
  const refreshWorkshopsRef = useRef<() => Promise<void>>(async () => undefined)
  const syncStoryClipsRef = useRef<(source: FlowNode[]) => Promise<void>>(async () => undefined)
  const syncEpisodeGroupsRef = useRef<(projectId?: string) => Promise<number>>(async () => 0)
  /* replaceGraph（打磨 12）：多窗口接管 / 自动恢复 / 另一个窗口存了新版时用，整张换成服务器上的最新内容（只保留视图和选中）。
     不带它时是「生成结束后刷新」的老路子：普通节点保留本窗口内容，只换工作台同步来的片段 */
  const loadCanvas = useCallback(async (preserveView = false, replaceGraph = false, isCancelled?: () => boolean) => {
    if (!id) throw new Error('项目不存在')
    const [canvasOut, projectOut, assetOut, projectAssetOut, scriptOut] = await Promise.all([
      get<{ canvas: CanvasGraphDocument & { asset_failures?: AssetFailureMap } }>(`/projects/${id}/canvas`),
      get<{ project: Project }>(`/projects/${id}`),
      // 画布引用池只取当前项目素材，避免把其他项目的资产带进 @ 候选。
      get<ListOut<Asset>>('/assets', { project_id: id, limit: 200 }),
      get<ListOut<ProjectAsset>>(`/projects/${id}/assets`),
      /* 剧本卡片的数据；读不到（新项目 / 纯画布项目）就当没有剧本 */
      get<ScriptLite>(`/projects/${id}/script`, { include_raw: false }).catch(() => null),
    ])
    // 只有缺少连线用途的旧 ComfyUI 节点需要等工作流判断源视频、首帧或参考图。
    const untypedTargets = new Set((canvasOut.canvas.edges || []).filter(edge => edge && !edge.role).map(edge => edge.target))
    const needsWorkflows = (canvasOut.canvas.nodes || []).some(node =>
      node?.data?.execution_engine === 'comfyui' && node.data.workflow_id &&
      !node.data.v2v_source_required && untypedTargets.has(node.id))
    const workflows = needsWorkflows ? await comfyWorkflowRequest.current : []
    // 同一项目的旧请求也可能晚到，不能覆盖刚整理的节点或刚定位的视角。
    if (canvasIdRef.current !== id || isCancelled?.()) return
    // 后台生成刷新的节点会与本页合并，不能借此把有冲突的旧稿标记成最新版本。
    if (conflictRef.current && !replaceGraph) return
    const canvas = canvasOut.canvas
    if (preserveView && canvas.revision < revisionRef.current) return
    setProject(projectOut.project)
    rememberProjectTitle(id, projectOut.project.title)
    setAssets(assetOut.items || [])
    setProjectAssets(projectAssetOut.items || [])
    const map = new Map((assetOut.items || []).map((asset) => [asset.id, asset]))
    const savedNodes = (canvas.nodes || []).filter((node) => node && node.id).map((node) => toFlowNode(node, map))
    const rawSavedEdges = (canvas.edges || []).filter((edge) => edge && edge.id && edge.source && edge.target).map(toFlowEdge)
    const savedReferenceLinks = canvasReferenceLinks(
      savedNodes,
      rawSavedEdges,
      assetOut.items || [],
    )
    const normalizedSavedNodes = savedNodes.map((node) => {
      if (node.data.workspace_id) return node
      const normalized = normalizeLegacyPromptReferences(
        node.data,
        savedReferenceLinks.referenceAssetsByNode.get(node.id) || [],
        savedReferenceLinks.referenceNodeAssetIdsByNode.get(node.id) ||
          new Map(),
        assetOut.items || [],
        projectAssetOut.items || [],
      )
      if (!normalized) return node
      const sourcePrompt =
        !node.data.source_prompt ||
        node.data.source_prompt === node.data.prompt
          ? normalized.prompt
          : String(node.data.source_prompt)
      return {
        ...node,
        data: {
          ...node.data,
          prompt: normalized.prompt,
          source_prompt: sourcePrompt,
          optimization_status:
            normalized.prompt === sourcePrompt
              ? ('original' as const)
              : ('edited' as const),
          prompt_reference_layout_version: PROMPT_REFERENCE_LAYOUT_VERSION,
          prompt_reference_layout: normalized.layout,
        },
      }
    })
    const scriptMerge = mergeScriptCardNode(
      mergeProjectAssetNodes(
        normalizedSavedNodes,
        projectAssetOut.items || [],
        canvas.asset_failures || {},
      ),
      scriptOut,
      projectAssetOut.items || [],
      projectOut.project.title,
    )
    /* 只在全新画布上自动整理素材；已经存过布局的画布不动用户的摆放，点卡片上的「整理素材」才排 */
    if (!preserveView && scriptMerge.created && !canvas.graph_saved) pendingArrangeRef.current = true
    const mergedNodes = scriptMerge.nodes.filter((node) => node.data.nodeType !== 'group' || Array.isArray(node.data.group_member_ids))
    /* 打磨 12：大画布（1000 节点 / 2000 连线）读入时按 id 查，不再每条连线把节点从头找一遍 */
    const mergedById = new Map(mergedNodes.map((node) => [node.id, node]))
    const savedEdges = rawSavedEdges.map((flowEdge) => {
      if (flowEdge.data?.role) return flowEdge
      const source = mergedById.get(flowEdge.source)
      const target = mergedById.get(flowEdge.target)
      return {
        ...flowEdge,
        data: { role: defaultEdgeRole(source, target, workflows || []) },
      }
    })
    const liveNodeIds = new Set(mergedNodes.map((node) => node.id))
    const cleanGraph = dedupeMentionAssetNodes(
      mergedNodes,
      savedEdges.filter(
        (edge) => liveNodeIds.has(edge.source) && liveNodeIds.has(edge.target),
      ),
    )
    const nextNodes = spaceLegacyStarterNodes(cleanGraph.nodes).map((node) =>
      !preserveView && initialNodeId.current
        ? { ...node, selected: node.id === initialNodeId.current }
        : node,
    )
    for (const node of nextNodes) {
      const workspaceId = String(node.data.workspace_id || '')
      if (workspaceId && (!preserveView || replaceGraph || !workspacePromptBaselines.current.has(workspaceId))) {
        workspacePromptBaselines.current.set(workspaceId, {
          prompt: String(node.data.prompt || ''),
          canonical: String(node.data.workspace_prompt ?? node.data.prompt ?? ''),
        })
      }
    }
    const nextEdges = cleanGraph.edges
    const activeRecoveryRunId =
      nextNodes.find((node) => {
        const runStatus =
          node.data.run_state?.status || node.data.status || ''
        return Boolean(node.data.run_state?.run_id) && RUN_ACTIVE.has(runStatus)
      })?.data.run_state?.run_id || ''
    setRecoveringRunId(activeRecoveryRunId)
    setRunning(Boolean(activeRecoveryRunId))
    if (!preserveView && !activeRecoveryRunId) setRun(canvas.retry_run || null)
    if (!preserveView) {
      const savedIds = new Set(savedNodes.map((node) => node.id))
      // 新建时用当前视口和素材真实比例排一次，保存过的布局不再动。
      const newLibrary = canvas.revision === 0 && nextNodes.length > 0 && nextNodes.every(node => node.data.library_source)
      if (newLibrary) layoutMediaNodes(nextNodes, { x: 0, y: 0 }, false, [])
      if (localStorage.getItem('sf_canvas_node_rail_open') === null) {
        setNodeRailOpen(nextNodes.length > 0 && !window.matchMedia('(max-width: 760px)').matches)
      }
      fitOnLoad.current = newLibrary || !canvas.graph_saved || !canvas.viewport?.zoom || nextNodes.some(
        (node) => (node.data.nodeType === 'project_asset' || node.data.workspace_id) && !savedIds.has(node.id),
      )
      setSelectedId(nextNodes.some((node) => node.id === initialNodeId.current) ? initialNodeId.current : null)
      setNodes(nextNodes)
      setEdges(nextEdges)
      setViewport(safeCanvasViewport(canvas.viewport))
      viewportRef.current = safeCanvasViewport(canvas.viewport)
    } else if (replaceGraph) {
      /* 打磨 12：以前这里也走下面的合并（普通节点留本窗口的旧内容），只读窗口「自动刷新」其实没刷到，
         点「在这里接管」或另一个窗口关掉自动恢复后，会拿这份旧内容把另一个窗口的改动覆盖掉 */
      const keepSelected = new Set(liveGraphRef.current.nodes.filter((node) => node.selected).map((node) => node.id))
      const nextIds = new Set(nextNodes.map((node) => node.id))
      setNodes(nextNodes.map((node) => (keepSelected.has(node.id) ? { ...node, selected: true } : node)))
      setEdges(nextEdges)
      setSelectedNodeIds((current) => {
        const kept = current.filter((nodeId) => nextIds.has(nodeId))
        return kept.length === current.length ? current : kept
      })
    } else {
      const synced = mergeWorkspaceProjection(
        liveGraphRef.current.nodes, liveGraphRef.current.edges, nextNodes, nextEdges,
        workspacePromptBaselines.current,
      )
      setNodes(synced.nodes)
      setEdges(synced.edges)
    }
    revisionRef.current = canvas.revision
    const savedSnapshotValue = canvasPersistenceSnapshot(
      savedNodes.map(toGraphNode),
      savedEdges.map(toGraphEdge),
    )
    const nextSnapshot = canvasPersistenceSnapshot(
      nextNodes.map(toGraphNode),
      nextEdges.map(toGraphEdge),
    )
    savedSnapshot.current = savedSnapshotValue
    setSavedCanvasSnapshot(savedSnapshotValue)
    if (!preserveView || replaceGraph) {
      assetEdits.current.clear()
      historySnapshotRef.current = historyPoint(nextSnapshot, nextNodes)
      historyBaseRef.current = null
      historyRef.current = { past: [], future: [] }
      applyingHistoryRef.current = false
      setHistoryCounts({ undo: 0, redo: 0 })
    }
    setSavedAt(canvas.updated_at)
    setSaveError('')
    conflictRef.current = null
    if (!preserveView) {
      setLoaded(true)
      loadedRef.current = true
    }
    /* 画布上的其他剧本工坊：读完主项目后再同步它们的剧本 / 素材，再把工坊里改过的分镜拉回画布 */
    window.setTimeout(() => {
      void refreshWorkshopsRef.current().then(() => (preserveView ? undefined : syncEpisodeGroupsRef.current()))
    }, 0)
  }, [id, setEdges, setNodes])

  useEffect(() => {
    let stopped = false
    setLoaded(false)
    loadedRef.current = false
    void loadCanvas(false, false, () => stopped).catch((error) => {
      if (!stopped) {
        setSaveError((error as Error).message)
        setLoaded(true)
      }
    })
    return () => {
      stopped = true
      loadedRef.current = false
      if (saveTimer.current) window.clearTimeout(saveTimer.current)
      if (historyTimer.current) window.clearTimeout(historyTimer.current)
      if (pollingRef.current) window.clearInterval(pollingRef.current)
    }
  }, [loadCanvas])

  const snapshot = useMemo(
    () => canvasPersistenceSnapshot(
      nodes.map(toGraphNode),
      edges.map(toGraphEdge),
    ),
    [edges, nodes],
  )
  const agentContextRef = useRef<{ projectId: string | undefined; snapshot: string } | null>(null)
  const canvasInputRevisionRef = useRef(0)
  useLayoutEffect(() => () => agentPlanningRef.current?.abort(), [id])
  useLayoutEffect(() => {
    agentContextRef.current = { projectId: id, snapshot }
    return () => { agentContextRef.current = null }
  }, [id, snapshot])

  useEffect(() => {
    if (!loaded || !activeGenerationTargetId) return
    if (activeGenerationTargetId !== generationTargetId) {
      setGenerationTargetId(activeGenerationTargetId)
    }
  }, [activeGenerationTargetId, generationTargetId, loaded])

  useEffect(() => {
    if (!running) setRunPreview(null)
  }, [running, snapshot])

  const persist = useCallback((
    sourceNodes: FlowNode[] = nodes,
    sourceEdges: Edge[] = edges,
    { automatic, confirmedRevision }: { automatic?: boolean; confirmedRevision?: number } = {},
  ) => {
    if (!id || !loadedRef.current) return Promise.resolve(revisionRef.current)
    /* C3：只读 / 还在确认是不是别的窗口在编辑时不往服务器存（改动留在页面上，拿到编辑权后再存） */
    if (!presenceRef.current.canSave()) return Promise.resolve(revisionRef.current)
    if (saveTimer.current) {
      window.clearTimeout(saveTimer.current)
      saveTimer.current = null
    }
    const save = (saveQueueRef.current ?? Promise.resolve())
      .then(async () => {
        if (conflictRef.current && confirmedRevision === undefined) throw conflictRef.current
        const graphNodes = withoutCanvasRunState(sourceNodes.map(toGraphNode))
        const graphEdges = sourceEdges.map(toGraphEdge)
        const sourceSnapshot = canvasPersistenceSnapshot(graphNodes, graphEdges)
        // 防抖或重复切后台可能排入相同内容。等上一笔落定再比较，失败或有新稿仍继续写。
        if (automatic && sourceSnapshot === savedSnapshot.current) return revisionRef.current
        const cleanGraph = sanitizeGraphForSave(graphNodes, graphEdges)
        if (cleanGraph.nodes.length > CANVAS_SAVE_NODE_LIMIT || cleanGraph.edges.length > CANVAS_SAVE_EDGE_LIMIT) {
          /* 打磨 12：超过后端上限时不发请求（发了也是 422、一直重试），直接说清楚怎么办 */
          const tooBig = new ApiError(
            413,
            `画布上现在有 ${cleanGraph.nodes.length} 个节点、${cleanGraph.edges.length} 条连线，超过了一张画布能存的上限（${CANVAS_SAVE_NODE_LIMIT} 个节点、${CANVAS_SAVE_EDGE_LIMIT} 条连线），这次没存上。` +
              '改动还在这个页面上，先别刷新：删掉一些用不到的节点（重复的、试废的）后会自动保存',
          )
          setSaveError(tooBig.message)
          throw tooBig
        }
        const payload = {
          nodes: cleanGraph.nodes,
          edges: cleanGraph.edges,
          viewport: safeCanvasViewport(viewportRef.current),
          revision: confirmedRevision ?? revisionRef.current,
        }
        let out: { canvas: CanvasGraphDocument }
        try {
          await saveWorkspacePrompts(id, sourceNodes, workspacePromptBaselines.current)
          /* 分镜节点在画布里改过提示词：写回所属剧本工坊（失败不挡画布保存，下次保存再试） */
          await syncStoryClipsRef.current(sourceNodes).catch(() => undefined)
          try {
            out = await put<{ canvas: CanvasGraphDocument }>(
              `/projects/${id}/canvas?lite=1`,
              payload,
            )
          } catch (error) {
            if (!(error instanceof ApiError) || error.status !== 409) throw error
            conflictRef.current = new ApiError(409, '画布有新版本，本页改动尚未保存')
            throw conflictRef.current
          }
          if (saveFailRef.current.count > 0) {
            if (saveFailRef.current.warned) toast.ok('画布改动已保存（之前没存上的也都存好了）')
            saveFailRef.current.count = 0
            saveFailRef.current.warned = false
          }
          revisionRef.current = out.canvas.revision
          savedSnapshot.current = sourceSnapshot
          setSavedCanvasSnapshot(sourceSnapshot)
          setSavedAt(out.canvas.updated_at)
          setSaveError('')
          conflictRef.current = null
          presenceRef.current.announceSaved(out.canvas.revision)
          return out.canvas.revision
        } catch (error) {
          setSaveError(canvasSaveErrorText(error))
          throw error
        }
      })
    const settled = save.then(() => undefined, () => undefined)
    saveQueueRef.current = settled
    void settled.then(() => {
      if (saveQueueRef.current === settled) saveQueueRef.current = null
    })
    return save
  }, [edges, id, nodes])

  const unmountedRef = useRef(false)
  useEffect(() => {
    unmountedRef.current = false
    return () => {
      unmountedRef.current = true
      // 切换画布只结束本页轮询，后台任务仍可在原标签页接续。
      nodeTaskRef.current?.controller.abort()
      if (saveRetryTimer.current) window.clearTimeout(saveRetryTimer.current)
    }
  }, [])

  const saveConflict = !!conflictRef.current
  const showDraft = !!localDraft && loaded && loadedRef.current && localDraft.snapshot !== savedCanvasSnapshot &&
    ((presence.mode === 'owner' && localDraft.snapshot !== snapshot) ||
      (presence.mode === 'readonly' && presence.reason !== PRESENCE_TEXT.takingOver))
  useEffect(() => {
    /* loadedRef 为 false 说明正在换画布：这时的 nodes 还是上一个画布的，不能排进保存 */
    if (!loaded || !loadedRef.current || saveConflict || (showDraft && draftOpen)) return
    if (snapshot === savedSnapshot.current) {
      setSaveError('')
      return
    }
    /* C3：只读（或还在确认）时不排保存；拿到编辑权后这里会重跑 */
    if (presence.mode !== 'owner') return
    const scheduledFor = id
    const scheduledSnapshot = snapshot
    if (saveTimer.current) window.clearTimeout(saveTimer.current)
    saveTimer.current = window.setTimeout(() => {
      saveTimer.current = null
      if (canvasIdRef.current !== scheduledFor) return
      void persist(nodes, edges, { automatic: true }).catch((error) => {
        if (unmountedRef.current) return
        const status = error instanceof ApiError ? error.status : 0
        if (status === 409) return
        const fail = saveFailRef.current
        fail.count += 1
        /* 401 / 403 / 404 重试也没用；断网、后端重启中（0 / 5xx）自动重试。
           422（数据被拒）也慢慢重试：后端修好重启后能自己存上，不用用户再动一下画布 */
        const retryable = ![401, 403, 404, 413].includes(status)
        if (!fail.warned) {
          fail.warned = true
          if (retryable && status !== 422) toast.warn(`画布暂时没保存上（${canvasSaveErrorText(error)}），改动都还在，正在自动重试`)
          else toast.err(`画布保存失败：${canvasSaveErrorText(error)}`)
        }
        if (!retryable) return
        if (saveRetryTimer.current) window.clearTimeout(saveRetryTimer.current)
        saveRetryTimer.current = window.setTimeout(() => {
          saveRetryTimer.current = null
          setSaveRetryTick((tick) => tick + 1)
        }, Math.min(30000, 2000 * 2 ** Math.min(fail.count - 1, 4)))
      })
    }, 700)
    return () => {
      const pending = saveTimer.current !== null
      if (saveTimer.current) window.clearTimeout(saveTimer.current)
      saveTimer.current = null
      /* 切走页面或换画布时，还在防抖里的改动按原画布补存一次（失败就算了，不影响新画布） */
      if (
        pending &&
        scheduledSnapshot !== savedSnapshot.current &&
        (unmountedRef.current || canvasIdRef.current !== scheduledFor)
      ) {
        const graphNodes = withoutCanvasRunState(nodes.map(toGraphNode))
        const graphEdges = edges.map(toGraphEdge)
        void (saveQueueRef.current ?? Promise.resolve())
          .then(async () => {
            if (conflictRef.current || scheduledSnapshot === savedSnapshot.current) return
            await saveWorkspacePrompts(scheduledFor, nodes, workspacePromptBaselines.current)
            await put(`/projects/${scheduledFor}/canvas?lite=1`, {
              ...sanitizeGraphForSave(graphNodes, graphEdges),
              viewport: safeCanvasViewport(viewportRef.current),
              revision: revisionRef.current,
            })
          })
          .catch(() => undefined)
      }
    }
  }, [id, loaded, persist, saveRetryTick, snapshot, savedCanvasSnapshot, saveConflict, presence.mode, showDraft, draftOpen])

  /* 切到别的标签页 / 关闭页面前，立刻存一次；浏览器里还有没存上的改动时，关页面先提醒 */
  const leaveStateRef = useRef({ snapshot, persist, flushAllProjectAssets })
  leaveStateRef.current = { snapshot, persist, flushAllProjectAssets }
  // 正常编辑不反复写浏览器存储。只在保存失败、页面退出或切到后台时留一份未提交的快照。
  const backupDraft = useCallback(() => {
    if (!loadedRef.current || !presenceRef.current.canSave()) return
    flushPromptEdits()
    const current = leaveStateRef.current.snapshot
    if (current === savedSnapshot.current) return
    if (current === backedUp.current?.snapshot && revisionRef.current === backedUp.current.revision) return backedUp.current
    const draft = { revision: revisionRef.current, savedAt: Date.now(), snapshot: current }
    const ok = storeCanvasDraft(draftKey, draft)
    if (ok) backedUp.current = draft
    setBackupNotice(ok ? '本页已暂存，关闭前请重试' : '暂存不可用，请勿刷新')
    return draft
  }, [draftKey, flushPromptEdits])
  useEffect(() => {
    if (!loaded || !loadedRef.current) return
    if (localDraft && localDraft.snapshot === savedCanvasSnapshot) {
      setLocalDraft(null)
      storeCanvasDraft(draftKey, null)
    }
    if (presence.mode !== 'owner') return
    if (snapshot === savedCanvasSnapshot) {
      if (backedUp.current) storeCanvasDraft(draftKey, null)
      backedUp.current = null
      setBackupNotice('')
    } else if (canvasSaveError && !showDraft) {
      const timer = window.setTimeout(backupDraft, 180)
      return () => window.clearTimeout(timer)
    }
  }, [loaded, snapshot, savedCanvasSnapshot, localDraft, draftKey, presence.mode, canvasSaveError, showDraft, backupDraft])
  // 等正在写入的版本落定后再比较。用户可能在请求中途撤销，回到上一个已保存版本。
  const flushCanvas = useCallback(async () => {
    if (!loadedRef.current || presenceRef.current.readOnly) return true
    flushPromptEdits()
    const slow = window.setTimeout(() => setSavingBeforeLeave(true), 350)
    try {
      if (!await leaveStateRef.current.flushAllProjectAssets()) return false
      await saveQueueRef.current
      if (unmountedRef.current) return false
      const current = leaveStateRef.current
      if (conflictRef.current) return false
      if (current.snapshot !== savedSnapshot.current) await current.persist()
      if (leaveStateRef.current.snapshot !== savedSnapshot.current) {
        toast.warn('画布还有新改动，请等保存完成后再试')
        return false
      }
      return true
    } catch (error) {
      if (!(error instanceof ApiError && [409, 413].includes(error.status))) {
        setSaveRetryTick(tick => tick + 1)
      }
      return false
    } finally {
      window.clearTimeout(slow)
      setSavingBeforeLeave(false)
    }
  }, [toast, flushPromptEdits])
  useDesktopClose(flushCanvas)

  async function resolveConflict(overwrite: boolean) {
    try {
      const latest = overwrite ? await get<{ canvas: CanvasGraphDocument }>(`/projects/${id}/canvas`) : null
      if (unmountedRef.current || !conflictRef.current) return
      const confirmed = await ask.confirm({
        title: latest ? '用本页覆盖服务器上的画布？' : '放弃本页改动并读取新版？',
        body: latest
          ? `服务器上的版本 ${latest.canvas.revision} 会被替换，其他窗口刚保存的改动可能丢失。`
          : '本页尚未保存的节点和连线将被替换，无法撤销。',
        okText: latest ? '确认覆盖' : '确认读取',
        danger: true,
      })
      if (!confirmed || unmountedRef.current || !conflictRef.current) return
      if (latest) {
        await leaveStateRef.current.persist(undefined, undefined, { confirmedRevision: latest.canvas.revision })
      } else {
        const before = leaveStateRef.current.snapshot
        await loadCanvas(true, true, () => before !== leaveStateRef.current.snapshot || unmountedRef.current)
      }
    } catch (error) {
      toast.err(canvasSaveErrorText(error))
    }
  }
  presenceHandlersRef.current = {
    beforeRelease: async (flush) => {
      const draft = backupDraft()
      const { snapshot: current, persist: save } = leaveStateRef.current
      if (!draft) return
      setLocalDraft(draft)
      setDraftOpen(false)
      if (!flush) return
      await saveQueueRef.current
      if (current !== savedSnapshot.current && presenceRef.current.canSave()) await save().catch(() => undefined)
    },
    /* 接管 / 自动恢复编辑前：按服务器最新内容重读一遍，撤销历史清空（重读进来的内容不算一步可撤销的改动） */
    beforeOwn: async () => {
      await loadCanvas(true, true).catch(() => undefined)
      setDraftOpen(true)
      await new Promise<void>((resolve) => window.setTimeout(resolve, 450))
      if (historyTimer.current) window.clearTimeout(historyTimer.current)
      historyTimer.current = null
      historyBaseRef.current = null
      historySnapshotRef.current = historyPoint(leaveStateRef.current.snapshot)
      historyRef.current = { past: [], future: [] }
      setHistoryCounts({ undo: 0, redo: 0 })
    },
    onRecovered: () => toast.ok(PRESENCE_TEXT.recovered),
    /* 另一个窗口存了新版本：只读窗口跟着刷新（编辑中的窗口有没存的改动时不拉，交给保存时的版本冲突处理） */
    onPeerSaved: (revision) => {
      const skipRefresh = () => !loadedRef.current || revision <= revisionRef.current ||
        (presenceRef.current.mode === 'owner' && leaveStateRef.current.snapshot !== savedSnapshot.current)
      if (skipRefresh()) return
      void loadCanvas(true, true, skipRefresh).catch(() => undefined)
    },
  }
  /* C3：只读时，点到会改画布的按钮 / 输入框先拦下并说明原因（看图、平移、缩放、概览、节点列表照常能用） */
  useEffect(() => {
    if (!canvasReadOnly) return
    const blockSelector = [
      '.beef-canvas button', '.beef-canvas input', '.beef-canvas textarea', '.beef-canvas select',
      '.beef-canvas [contenteditable]:not([contenteditable="false"])', '.beef-canvas [role="button"]',
      '.sf-generation-dock', '.sf-canvas-create-tools button:not([data-ro-ok])', '.sf-canvas-selection-info button',
      '.sf-canvas-edit-tool', '.sf-canvas-empty button', '.sh-canvas-info button', '.sf-status-retry',
      '.sf-canvas-agent textarea', '.sf-canvas-agent [type="submit"]', '.sh-undo-bar-action', '.sf-canvas-context-menu',
    ].join(',')
    const editScope = '.sf-graph-stage, .sf-canvas-agent'
    const onPointer = (event: Event) => {
      const target = event.target instanceof Element ? event.target : null
      if (!target || target.closest('[data-ro-ok]') ||
        !(target.closest(blockSelector) || (event.type === 'dblclick' && target.closest('.sf-note-text')))) return
      event.preventDefault()
      event.stopPropagation()
      if (event.type === 'pointerdown' || event.type === 'click') notifyReadOnlyRef.current()
    }
    const onEdit = (event: Event) => {
      const target = event.target instanceof Element ? event.target : null
      if (!target || target.closest('[data-ro-ok]') || !target.closest(editScope)) return
      event.preventDefault()
      notifyReadOnlyRef.current()
    }
    const pointerEvents = ['pointerdown', 'mousedown', 'click', 'dblclick'] as const
    pointerEvents.forEach((name) => document.addEventListener(name, onPointer, true))
    document.addEventListener('beforeinput', onEdit, true)
    document.addEventListener('drop', onEdit, true)
    const active = document.activeElement
    if (active instanceof HTMLElement && active.closest(editScope) && active.matches('input, textarea, select, [contenteditable]')) active.blur()
    return () => {
      pointerEvents.forEach((name) => document.removeEventListener(name, onPointer, true))
      document.removeEventListener('beforeinput', onEdit, true)
      document.removeEventListener('drop', onEdit, true)
    }
  }, [canvasReadOnly])
  useEffect(() => {
    const flushNow = () => {
      if (document.visibilityState !== 'hidden' || !loadedRef.current) return
      backupDraft()
      const { snapshot: current, persist: save } = leaveStateRef.current
      if (current !== savedSnapshot.current) void save(undefined, undefined, { automatic: true }).catch(() => undefined)
    }
    const warnUnsaved = (event: BeforeUnloadEvent) => {
      backupDraft()
      if (window.shotfilmDesktop || !loadedRef.current) return
      if (!presenceRef.current.canSave()) return
      if (!projectAssetPending.current.size && !projectAssetSaving.current.size &&
        !saveQueueRef.current && leaveStateRef.current.snapshot === savedSnapshot.current) return
      event.preventDefault()
      event.returnValue = ''
    }
    /* 打磨 12：网络恢复时立刻补存一次，不用等退避的 2→30 秒 */
    const retryOnOnline = () => {
      if (saveFailRef.current.count > 0) setSaveRetryTick((tick) => tick + 1)
      if (projectAssetPending.current.size && presenceRef.current.canSave()) void leaveStateRef.current.flushAllProjectAssets()
    }
    document.addEventListener('visibilitychange', flushNow)
    window.addEventListener('pagehide', backupDraft)
    window.addEventListener('beforeunload', warnUnsaved)
    window.addEventListener('online', retryOnOnline)
    return () => {
      document.removeEventListener('visibilitychange', flushNow)
      window.removeEventListener('pagehide', backupDraft)
      window.removeEventListener('beforeunload', warnUnsaved)
      window.removeEventListener('online', retryOnOnline)
    }
  }, [backupDraft])

  useEffect(() => {
    const cache = runtimeStateRef.current
    for (const node of nodes) {
      const data = node.data
      if (data.status !== undefined || data.run_state || data.last_failure) {
        cache.set(node.id, { status: data.status, run_state: data.run_state, last_failure: data.last_failure })
      }
    }
  }, [nodes])

  /* 打磨 12：快到上限时提前说一声（每次涨过 CANVAS_NODE_WARN_AT 只说一次） */
  const nodeLimitWarnedRef = useRef(false)
  useEffect(() => {
    if (!loaded) return
    if (nodes.length < CANVAS_NODE_WARN_AT) {
      nodeLimitWarnedRef.current = false
      return
    }
    if (nodeLimitWarnedRef.current || nodes.length > CANVAS_SAVE_NODE_LIMIT) return
    nodeLimitWarnedRef.current = true
    toast.warn(`画布上已经有 ${nodes.length} 个节点了，一张画布最多能存 ${CANVAS_SAVE_NODE_LIMIT} 个，再多就存不上。建议把用不到的节点删掉，或者开一个新项目接着做`)
  }, [loaded, nodes.length, toast])

  useEffect(() => {
    if (!loaded) return
    if (applyingHistoryRef.current || !historySnapshotRef.current) {
      applyingHistoryRef.current = false
      historySnapshotRef.current = historyPoint(snapshot)
      return
    }
    if (snapshot === historySnapshotRef.current.snapshot) return
    if (historyBaseRef.current === null) historyBaseRef.current = historySnapshotRef.current
    historySnapshotRef.current = historyPoint(snapshot)
    if (historyTimer.current) window.clearTimeout(historyTimer.current)
    historyTimer.current = window.setTimeout(() => {
      const base = historyBaseRef.current
      historyBaseRef.current = null
      historyTimer.current = null
      if (!base || base.snapshot === historySnapshotRef.current?.snapshot) return
      const past = [...historyRef.current.past, base].slice(-HISTORY_LIMIT)
      historyRef.current = { past, future: [] }
      setHistoryCounts({ undo: past.length, redo: 0 })
    }, 360)
    return () => {
      if (historyTimer.current) window.clearTimeout(historyTimer.current)
    }
  }, [loaded, snapshot])

  function fitCanvas() {
    flowRef.current?.fitView({ padding: 0.08, maxZoom: 1 })
  }

  function focusSelectedNodes() {
    if (selectedId) focusCanvasNode(selectedId)
    else if (selectedNodeIds.length) flowRef.current?.fitView({
      nodes: selectedNodeIds.map((id) => ({ id })),
      padding: 0.08,
    })
  }

  // 初次定位只执行一次，避免多个延时缩放互相覆盖。软键盘改变高度时保留当前镜头。
  useEffect(() => {
    const stage = stageRef.current
    if (!loaded || !stage || !nodes.length) return
    if (requestedNodeId && nodeById.has(requestedNodeId)) {
      focusCanvasNode(requestedNodeId)
      return
    }
    const { x, y, zoom } = viewportRef.current
    const { clientWidth, clientHeight } = stage
    const anyVisible = nodes.some((node) => {
      const left = node.position.x * zoom + x
      const top = node.position.y * zoom + y
      const size = estimatedSize(node)
      return left < clientWidth && top < clientHeight && left + size.width * zoom > 0 && top + size.height * zoom > 0
    })
    if (!fitOnLoad.current && !narrowCanvas && anyVisible) return
    const frame = window.requestAnimationFrame(fitCanvas)
    return () => window.cancelAnimationFrame(frame)
  }, [loaded, requestedNodeId])

  // 窗口变窄或侧栏展开时只照顾原本可见的选中节点，软键盘弹出时保持镜头。
  useLayoutEffect(() => {
    const stage = stageRef.current
    if (!loaded || !selectedId || !stage) return
    let width = stage.clientWidth
    let height = stage.clientHeight
    const scale = { preferred: 0, applied: 0 }
    const observer = new ResizeObserver(() => {
      // 跨过侧栏断点时舞台可能暂时没有高度，保留上次有效尺寸来判断节点是否原本可见。
      if (!stage.clientWidth || !stage.clientHeight) return
      const before = width
      const beforeHeight = height
      width = stage.clientWidth
      height = stage.clientHeight
      if (width === before && height === beforeHeight) return
      if (width === before && width <= 760 &&
        document.activeElement?.closest('input, textarea, [contenteditable="true"]')) return
      const card = stage.querySelector('.beef-canvas-node.is-selected')
      if (!card) return
      const box = card.getBoundingClientRect()
      const bounds = stage.getBoundingClientRect()
      const x = box.left - bounds.left
      const y = box.top - bounds.top
      if (x >= before || x + box.width <= 0 || y + box.height <= 0 || y >= beforeHeight) return
      if (x < 16 || x + box.width > width - 16 || y + box.height > height - 70 ||
          before <= 760 || scale.applied < scale.preferred || (height < 460) !== (beforeHeight < 460)) {
        positionCanvasNode(selectedId, scale)
      }
    })
    observer.observe(stage)
    return () => observer.disconnect()
  }, [loaded, selectedId])

  useEffect(() => {
    if (!activeRunId || !id || switchingView) return
    if (pollingRef.current) window.clearInterval(pollingRef.current)
    let stopped = false
    let querying = false
    pollingAssetsSignatureRef.current = ''
    pollingRunSignatureRef.current = ''
    let tick = 0
    let refreshingAssets = false
    const refreshAssets = async () => {
      if (refreshingAssets) return
      refreshingAssets = true
      try {
        const out = await get<ListOut<Asset>>('/assets', { project_id: id, limit: 200 })
        if (stopped) return
        const items = out.items || []
        const signature = JSON.stringify(items)
        if (signature !== pollingAssetsSignatureRef.current) {
          pollingAssetsSignatureRef.current = signature
          startTransition(() => setAssets(items))
        }
      } catch {
        /* 素材暂不可用时保留原预览，下轮再试。素材 404 不代表运行记录被清理。 */
      } finally {
        refreshingAssets = false
      }
    }
    /* 打磨 12：断网 / 后端重启时轮询连续失败，约 10 秒后说一声；连回来再说一声（以前一直不说，节点卡在「生成中」） */
    let pollFailStreak = 0
    let pollOfflineWarned = false
    const poll = async () => {
      /* 页面在后台时不拉；同一时刻只有一个请求在路上 */
      if (stopped || querying || document.hidden) return
      querying = true
      try {
        const out = await get<{ run: CanvasRun }>(`/projects/${id}/canvas/runs/${activeRunId}`)
        if (stopped) return
        if (pollFailStreak) {
          if (pollOfflineWarned) toast.ok('已重新连上后端，生成进度接着更新')
          pollFailStreak = 0
          pollOfflineWarned = false
        }
        /* 已点过停止：停止前发出的请求迟到回来，不能再把状态改回「运行中」 */
        if (canceledRunIdsRef.current.has(out.run.id) && RUN_ACTIVE.has(out.run.status)) return
        /* 素材列表隔一轮异步刷新，不挡生成进度。结束时 loadCanvas 会拉最新素材。 */
        if (RUN_ACTIVE.has(out.run.status) && tick++ % 2 === 0) void refreshAssets()
        const runSignature = JSON.stringify(out.run)
        if (runSignature !== pollingRunSignatureRef.current) {
          pollingRunSignatureRef.current = runSignature
          startTransition(() => setRun(out.run))
        }
        if (!RUN_ACTIVE.has(out.run.status)) {
          const terminalNodes = new Map(
            (out.run.nodes || []).map((node) => [node.node_id, node]),
          )
          setNodes((current) =>
            current.map((node) => {
              const nodeRun = terminalNodes.get(node.id)
              if (!nodeRun) return node
              return {
                ...node,
                data: {
                  ...node.data,
                  status: nodeRun.status,
                  run_state: {
                    ...node.data.run_state,
                    run_id: out.run.id,
                    status: nodeRun.status,
                    signature: nodeRun.input_signature,
                    result_version: nodeRun.result_version,
                    task_id: nodeRun.task_id,
                    asset_ids: nodeRun.asset_ids,
                    error: nodeRun.error,
                    blocking_reason: nodeRun.blocking_reason,
                    progress: Number(nodeRun.result?.progress) || 0,
                    stage:
                      typeof nodeRun.result?.stage === 'string'
                        ? nodeRun.result.stage
                        : null,
                    started_at:
                      typeof nodeRun.result?.started_at === 'string'
                        ? nodeRun.result.started_at
                        : node.data.run_state?.started_at,
                  },
                },
              }
            }),
          )
          const sequence = out.run.summary?.sequential
          const failedNodes = (out.run.nodes || []).filter(
            (node) => node.status === 'failed' || (sequence && out.run.status !== 'canceled' && node.status === 'canceled'),
          )
          const failedNode = failedNodes[0]
          if (canceledRunIdsRef.current.has(out.run.id)) {
            /* 用户自己停止的，不再弹失败 / 完成 */
          } else if (failedNode) {
            canvasTabFailedRef.current()
            const reason = failedNode.error || '生成失败，请检查节点设置后重试'
            if (sequence) {
              const label = liveGraphRef.current.nodes.find(n => n.id === failedNode.node_id)?.data.label
              toast.err(`逐镜生成在「${label || failedNode.node_id}」停止。修好后点「重试失败项」继续。${reason}`)
            } else toast.err(failedNodes.length > 1 ? `${failedNodes.length} 个节点生成失败，可点「重试失败项」。第一个原因：${reason}` : reason)
          } else if (
            ['succeeded', 'reused'].includes(out.run.status)
          ) {
            if (
              (out.run.summary?.rerun_count || 0) === 0 &&
              (out.run.summary?.reuse_count || 0) > 0
            ) {
              toast.ok('内容已是最新，已复用现有结果')
            } else {
              toast.ok('生成完成')
            }
          }
          setRecoveringRunId('')
          setRunning(false)
          /* 运行结束：停掉轮询，切回前台的补拉也不再触发 */
          stopped = true
          if (pollingRef.current) window.clearInterval(pollingRef.current)
          pollingRef.current = null
          await loadCanvas(true).catch(() => {
            if (canvasIdRef.current === id && loadedRef.current) {
              toast.warn('画布结果暂时没有刷新，请稍后刷新页面查看，无需重复生成')
            }
          })
        }
      } catch (error) {
        /* 运行记录没了（被清理）：别一直轮询、节点别一直卡在「运行中」 */
        if (!stopped && error instanceof ApiError && error.status === 404) {
          stopped = true
          if (pollingRef.current) window.clearInterval(pollingRef.current)
          pollingRef.current = null
          setRecoveringRunId('')
          setRunning(false)
          setRun((current) => (current?.id === activeRunId ? null : current))
          setNodes((current) => current.map((node) => {
            const state = node.data.run_state
            if (state?.run_id !== activeRunId || !RUN_ACTIVE.has(node.data.status || state?.status || '')) return node
            return { ...node, data: { ...node.data, status: 'failed', run_state: { ...state, status: 'failed', error: '这次生成的运行记录已不存在，请重新生成' } } }
          }))
          toast.warn('这次生成的运行记录已不存在，相关节点已标为失败，可重新生成')
        } else if (!stopped) {
          /* 其它错误（断网、后端重启中）：下一轮继续，后端回来后自动接上 */
          pollFailStreak += 1
          if (pollFailStreak >= 6 && !pollOfflineWarned) {
            pollOfflineWarned = true
            toast.warn('暂时连不上后端（可能正在重启，或者网络断了），生成进度先停在这里。不用重新点生成，连上后会自动接着显示进度')
          }
        }
      } finally {
        querying = false
      }
    }
    void poll()
    pollingRef.current = window.setInterval(poll, 1500)
    /* 从后台切回来立刻补拉一次 */
    const pollOnVisible = () => { if (!document.hidden) void poll() }
    document.addEventListener('visibilitychange', pollOnVisible)
    return () => {
      stopped = true
      document.removeEventListener('visibilitychange', pollOnVisible)
      if (pollingRef.current) window.clearInterval(pollingRef.current)
    }
  }, [activeRunId, id, loadCanvas, switchingView])

  function updateNode(id: string, patch: Partial<FlowData>) {
    let nextPatch = patch
    if ('model_str' in patch) {
      const params = nodes.find(node => node.id === id)?.data.params
      if (params?.model_str) {
        const { model_str: _oldModel, ...rest } = params
        nextPatch = { ...patch, params: { ...rest, ...patch.params } }
      }
    }
    if ('workflow_id' in patch || 'execution_engine' in patch) {
      const current = nodes.find((node) => node.id === id)
      if (current) {
        const nextData = { ...current.data, ...patch }
        const isV2V = nodeUsesV2VWorkflow(nextData, comfyWorkflows)
        nextPatch = { ...nextPatch, v2v_source_required: isV2V }
        if (isV2V) {
          setEdges((currentEdges) => currentEdges.map((edge) => edge.target === id && edge.data?.role !== 'voice_reference'
            ? { ...edge, data: { ...edge.data, role: defaultEdgeRole(
                nodes.find((node) => node.id === edge.source),
                { ...current, data: nextData }, comfyWorkflows,
              ) } }
            : edge))
        } else {
          setEdges((currentEdges) =>
            currentEdges.filter(
              (edge) =>
                !(
                  edge.target === id &&
                  edge.data?.role === 'source_video'
                ),
            ),
          )
        }
      }
    }
    setNodes((current) =>
      current.map((node) =>
        node.id === id ? { ...node, data: {
          ...node.data,
          params: editedShotParams(node.data, nextPatch.prompt),
          ...(node.data.workspace_id && 'prompt' in nextPatch && nextPatch.prompt !== node.data.prompt
            ? { workspace_video_status: 'stale' } : {}),
          ...nextPatch,
        } } : node,
      ),
    )
  }

  function updateNodeParam(id: string, key: string, value: unknown) {
    const node = nodes.find((item) => item.id === id)
    if (!node) return
    updateNode(id, {
      params: { ...(node.data.params || {}), [key]: value },
    })
  }

  function mergeProjectAssetNodeData(node: FlowNode, asset: ProjectAsset): FlowNode {
    const mergedAssetUrl = asset.image_url || undefined
    return {
      ...node,
      data: {
        ...node.data,
        label: asset.name,
        description: asset.description || '',
        prompt: asset.prompt || asset.description || '',
        source_prompt: asset.prompt || asset.description || '',
        status: projectAssetRunStatus(asset.status, Boolean(mergedAssetUrl)),
        project_asset_id: asset.id,
        asset_id: asset.asset_id || undefined,
        asset_kind: asset.kind,
        asset_url: mergedAssetUrl,
        ref_urls: asset.ref_urls,
        previewUrl: mergedAssetUrl,
        audio_url: asset.audio_url || undefined,
        audioUrl: asset.audio_url || undefined,
        voice_key: asset.voice_key || undefined,
        audio_text: asset.audio_text || undefined,
        asset_stale: assetImageStale(asset)?.text,
        prompt_customized: asset.prompt_customized,
      },
    }
  }

  /**
   * C2（11-25）：替换素材图 / 配音（会同步到工坊）不进画布的撤销历史。先把还没结算的改动单独记一步，
   * 再把历史里这个节点的图一起换成新图，这次变化本身也不记一步：Ctrl+Z 不会把图换回去，也就不会和工坊对不上。
   */
  function applyWorkshopAssetOutsideHistory(nodeId: string, asset: ProjectAsset, imageOnly = false) {
    settleHistory()
    const live = liveGraphRef.current.nodes.find((item) => item.id === nodeId)
    if (!live || live.data.project_asset_id !== asset.id) return
    const merge = (item: FlowNode) => {
      if (item.id !== nodeId || item.data.project_asset_id !== asset.id) return item
      if (!imageOnly) return mergeProjectAssetNodeData(item, asset)
      // 生成期间还可以修改下一版文案。只接收本次结果，不用迟到的工坊快照替换编辑器。
      return { ...item, data: {
        ...item.data, asset_id: asset.asset_id || undefined, asset_url: asset.image_url || undefined,
        previewUrl: asset.image_url || undefined, ref_urls: asset.ref_urls,
        status: projectAssetRunStatus(asset.status, !!asset.image_url), asset_stale: assetImageStale(asset)?.text,
        last_failure: undefined,
      } }
    }
    const merged = merge(live)
    const fields = workshopMediaFields(toGraphNode(merged).data as unknown as Record<string, unknown>)
    const rewrite = (point: HistoryPoint) => ({ ...point, snapshot: rewriteHistoryNodeMedia(point.snapshot, nodeId, fields) })
    historyRef.current = {
      past: historyRef.current.past.map(rewrite),
      future: historyRef.current.future.map(rewrite),
    }
    if (canvasPersistenceSnapshot([toGraphNode(live)], []) !== canvasPersistenceSnapshot([toGraphNode(merged)], [])) {
      applyingHistoryRef.current = true
    }
    setNodes((current) => current.map(merge))
  }

  // 画布布局和工坊素材分别保存。不能让布局的成功响应清掉还在等待重试的素材。
  function markAssetSync(nodeId: string, state?: 'pending' | 'failed') {
    setAssetSync(current => {
      if (current.get(nodeId) === state) return current
      const next = new Map(current)
      if (state) next.set(nodeId, state)
      else next.delete(nodeId)
      return next
    })
  }

  async function flushProjectAsset(nodeId: string): Promise<boolean> {
    const inFlight = projectAssetSaving.current.get(nodeId)
    if (inFlight) {
      if (!await inFlight) return false
      return flushProjectAsset(nodeId)
    }
    const timer = projectAssetTimers.current.get(nodeId)
    if (timer) window.clearTimeout(timer)
    projectAssetTimers.current.delete(nodeId)
    const body = projectAssetPending.current.get(nodeId)
    if (!body) return true
    projectAssetPending.current.delete(nodeId)
    const node = nodes.find((item) => item.id === nodeId)
    const assetId = String(node?.data.project_asset_id || '')
    if (!assetId) {
      markAssetSync(nodeId)
      return false
    }
    const save = (async () => {
      try {
        const out = await patch<{ asset: ProjectAsset }>(
          `/projects/${String(node?.data.asset_project_id || id)}/assets/${assetId}`,
          body,
        )
        // 后续编辑和撤销已经在画布上了。旧请求不能覆盖它们，尤其不能把“恢复自动稿”的空串当正文。
        if (projectAssetPending.current.has(nodeId)) return true
        const latest = out.asset
        setNodes(current => current.map(item =>
          item.id === nodeId && item.data.project_asset_id === assetId ? mergeProjectAssetNodeData(item, latest) : item,
        ))
        setProjectAssets(current => current.map(item => item.id === assetId ? latest : item))
        markAssetSync(nodeId)
        return true
      } catch (error) {
        if (!liveGraphRef.current.nodes.some(item => item.id === nodeId && item.data.project_asset_id === assetId)) return false
        toast.err((error as Error).message)
        projectAssetPending.current.set(nodeId, { ...body, ...projectAssetPending.current.get(nodeId) })
        markAssetSync(nodeId, 'failed')
        return false
      } finally {
        projectAssetSaving.current.delete(nodeId)
      }
    })()
    projectAssetSaving.current.set(nodeId, save)
    // 请求期间又编辑或撤销过，发起生成前也要等最新一笔落库。
    return await save && flushProjectAsset(nodeId)
  }

  async function flushAllProjectAssets() {
    const nodeIds = new Set([
      ...projectAssetTimers.current.keys(),
      ...projectAssetPending.current.keys(),
      ...projectAssetSaving.current.keys(),
    ])
    if (!nodeIds.size) return true
    const results = await Promise.all([...nodeIds].map((nodeId) => flushProjectAsset(nodeId)))
    return results.every(Boolean)
  }

  function saveProjectAsset(nodeId: string, changes: ProjectAssetSavePatch) {
    const node = nodes.find((item) => item.id === nodeId)
    if (!node) return
    const { name, ...fields } = changes
    updateNode(nodeId, {
      ...fields,
      ...(name !== undefined ? { label: name } : {}),
      ...(changes.prompt !== undefined ? { prompt_customized: !!changes.prompt.trim() } : {}),
    } as Partial<FlowData>)
    if (!node.data.project_asset_id) return
    const versions = { ...assetEdits.current.get(nodeId) }
    for (const field of ['name', 'description', 'prompt'] as const) {
      if (changes[field] !== undefined) versions[field] = Symbol()
    }
    assetEdits.current.set(nodeId, versions)
    queueProjectAssetSave(nodeId, changes)
  }

  function queueProjectAssetSave(nodeId: string, changes: ProjectAssetSavePatch) {
    markAssetSync(nodeId, 'pending')
    const pending = {
      ...(projectAssetPending.current.get(nodeId) || {}),
      ...changes,
    }
    projectAssetPending.current.set(nodeId, pending)
    const existingTimer = projectAssetTimers.current.get(nodeId)
    if (existingTimer) window.clearTimeout(existingTimer)
    projectAssetTimers.current.set(
      nodeId,
      window.setTimeout(() => {
        void flushProjectAsset(nodeId)
      }, 520),
    )
  }

  async function uploadProjectAssetMedia(
    nodeId: string,
    file: File,
    kind: 'image' | 'audio',
  ) {
    const node = nodes.find((item) => item.id === nodeId)
    const assetId = String(node?.data.project_asset_id || '')
    if (!assetId) return
    try {
      const form = new FormData()
      form.append('file', file)
      form.append('project_id', id)
      const uploaded = await post<{ asset: Asset }>('/assets/upload', form)
      if (!uploaded.asset.url) throw new Error('上传失败，没有返回文件地址')
      const body =
        kind === 'image'
          ? {
              image_url: uploaded.asset.url,
              ref_urls: [uploaded.asset.url],
            }
          : {
              audio_url: uploaded.asset.url,
              audio_seconds: uploaded.asset.duration_sec,
            }
      const out = await patch<{ asset: ProjectAsset }>(
        `/projects/${String(node?.data.asset_project_id || id)}/assets/${assetId}`,
        body,
      )
      applyWorkshopAssetOutsideHistory(nodeId, out.asset)
      toast.ok(kind === 'image' ? '素材图片已替换（已同步到工坊，不进 Ctrl+Z 撤销）' : '素材配音已替换（已同步到工坊，不进 Ctrl+Z 撤销）')
    } catch (error) {
      toast.err((error as Error).message)
      throw error
    }
  }

  function setSuggestion(id: string, value?: PromptCandidate | 'pending') {
    setSuggestions(current => {
      const next = new Map(current)
      if (value) next.set(id, value)
      else next.delete(id)
      return next
    })
  }

  async function optimizePrompt(id: string) {
    const previous = suggestions.get(id)
    if (previous === 'pending') return
    const node = nodes.find((item) => item.id === id)
    if (
      !node ||
      ![
        'prompt',
        'project_asset',
        'image_generation',
        'video_generation',
        'audio_generation',
      ].includes(node.data.nodeType)
    ) {
      return
    }
    const source = String(node.data.prompt || '').trim()
    if (source.length > 4000 && node.data.nodeType === 'prompt') {
      toast.warn('优化提示词最多支持 4000 字，长文请在下方输入改写要求')
      return
    }
    if (!source) {
      toast.warn(
        node.data.nodeType === 'audio_generation' ? '先写一句音乐描述' : '先写一句画面描述',
      )
      return
    }
    setSuggestion(id, 'pending')
    const current = () => !unmountedRef.current && liveGraphRef.current.nodes.some(item => item.id === id)
    try {
      const out = await post<{
        prompt: string
        source_prompt?: string
        mock?: boolean
      }>('/generations/prompt', {
        text: source,
        source_prompt: source,
        ...promptPolishContext(node, nodes, edges),
      })
      if (!current()) return
      setSuggestion(id, {
        nodeId: id,
        source: out.source_prompt?.trim() || source,
        prompt: out.prompt.trim() || source,
        mock: Boolean(out.mock),
        workflowId: isH3VideoNode(node.data, comfyWorkflows) ? h3PromptTarget(node.data) : undefined,
      })
      toast.ok(out.mock ? '本地优化已生成' : '优化结果已生成')
    } catch (error) {
      if (!current()) return
      setSuggestion(id, previous)
      toast.err(explainFailure(error).text)
    }
  }

  function updateCandidate(value: string) {
    if (promptCandidate) setSuggestion(promptCandidate.nodeId, { ...promptCandidate, prompt: value })
  }

  function restorePrompt(id: string) {
    const node = nodes.find((item) => item.id === id)
    if (!node) return
    const original = String(node.data.source_prompt ?? '')
    const source = node.data.nodeType === 'prompt' ? original : original.trim()
    if (!source.trim()) return
    updateNode(id, {
      prompt: source,
      optimization_status: 'original',
    })
    if (node.data.nodeType === 'project_asset') {
      saveProjectAsset(id, { prompt: source })
    }
  }

  function adoptCandidate(id: string) {
    if (!promptCandidate || promptCandidate.nodeId !== id) return
    const node = liveGraphRef.current.nodes.find((item) => item.id === id)
    if (!node || String(node.data.prompt || '').trim() !== promptCandidate.source) {
      toast.warn('原文已修改，请复制需要的内容或重新优化')
      return
    }
    updateNode(id, {
      prompt: promptCandidate.prompt.trim(),
      source_prompt: promptCandidate.source,
      optimization_status: 'optimized',
    })
    if (node?.data.nodeType === 'project_asset') {
      saveProjectAsset(id, { prompt: promptCandidate.prompt.trim() })
    }
    setSuggestion(id)
    toast.ok('已采用优化结果')
  }

  function openMediaPicker(position?: XYPosition) {
    importPositionRef.current = position || viewportCenterFlow()
    setAddMenu(null)
    setCanvasMenu(null)
    mediaInputRef.current?.click()
  }

  function frameOccupied(target: FlowNode, role: string) {
    const graph = liveGraphRef.current
    return graph.edges.some(edge => {
      if (edge.target !== target.id) return false
      const source = graph.nodes.find(node => node.id === edge.source)
      return inputSlot(canvasInputRole(edge.data?.role, source?.data, target.data)) === role
    })
  }

  function mediaDropTarget(element: EventTarget): { hint: string; node?: FlowNode; role?: MediaDropRole; blocked?: boolean } {
    const el = element instanceof Element ? element : null
    const id = el?.closest<HTMLElement>('[data-canvas-node-id]')?.dataset.canvasNodeId
    const node = id && nodeById.get(id)
    if (!node || !['image_generation', 'video_generation', 'audio_generation', 'comfyui'].includes(node.data.nodeType)) {
      return { hint: '松开以导入素材' }
    }
    if (node.data.workspace_id) return { hint: '请在剧本工坊修改片段素材', blocked: true }
    const role = el?.closest<HTMLElement>('[data-canvas-input-role]')?.dataset.canvasInputRole
    if (role === 'first_frame' || role === 'tail_frame') {
      const frame = role === 'first_frame' ? '首帧' : '尾帧'
      if (frameOccupied(node, role)) {
        return { hint: `${frame}已有连线，请先断开再替换`, blocked: true }
      }
      return { hint: `松开以添加${frame}`, node, role }
    }
    return { hint: `松开以添加参考素材 · ${node.data.label || TYPE_LABEL[node.data.nodeType]}`, node }
  }

  async function uploadMediaNodes(files: File[], role?: MediaDropRole | 'source_video', failures: string[] = []): Promise<FlowNode[]> {
    const uploaded: Array<{ asset: Asset; fileName: string }> = []
    // 节点内的上传有自己的进度，只有当前导入批次能更新画布提示。
    const batch = mediaBatchRef.current === files
    const stale = () => unmountedRef.current || canvasIdRef.current !== id || canvasReadOnlyRef.current ||
      (batch && mediaBatchRef.current !== files)
    for (const [index, file] of files.entries()) {
      if (stale()) return []
      if (batch) setMediaProgress({ current: index + 1, total: files.length, name: file.name })
      try {
        const form = new FormData()
        form.append('file', file)
        form.append('project_id', id)
        const result = await post<{ asset: Asset }>('/assets/upload', form)
        const asset = result.asset
        if (!asset.url || !['image', 'video', 'audio'].includes(asset.type)) {
          throw new Error('仅支持图片、视频和音频文件')
        }
        if (role === 'source_video' && asset.type !== 'video') {
          throw new Error('动作迁移的源视频必须是视频文件')
        }
        if ((role === 'first_frame' || role === 'tail_frame') && asset.type !== 'image') {
          throw new Error('首帧或尾帧只能使用图片')
        }
        uploaded.push({ asset, fileName: file.name })
      } catch (error) {
        failures.push(`${file.name}：${(error as Error).message}`)
      }
    }

    if (stale()) return []
    if (failures.length && uploaded.length && !role) {
      toast.warn(`已导入 ${uploaded.length} 个，${failures.length} 个失败。${failures[0]}`)
    } else if (failures.length) {
      toast.err(
        failures.length === 1
          ? failures[0]
          : `${failures.length} 个文件上传失败：${failures[0]}`,
      )
    }

    if (!uploaded.length) return []
    setAssets((current) => [
      ...current,
      ...uploaded
        .map(({ asset }) => asset)
        .filter((asset) => !current.some((item) => item.id === asset.id)),
    ])
    return uploaded.map(({ asset, fileName }) => mediaNodeForAsset(asset, fileName))
  }

  function mediaNodeForAsset(asset: Asset, fallbackLabel: string): FlowNode {
    const url = asset.url || ''
    const ratio =
      asset.width && asset.height ? `${asset.width}:${asset.height}` : '16:9'
    return {
      id: `asset-${createId().slice(0, 8)}`,
      type: 'canvasNode',
      position: { x: 0, y: 0 },
      data: {
        ...initialNodeData('project_asset'),
        nodeType: 'project_asset',
        label: asset.title || fallbackLabel,
        asset_id: asset.id,
        asset_kind: asset.type,
        video_url: asset.type === 'video' ? url : undefined,
        asset_url: asset.type === 'image' ? url : undefined,
        audio_url: asset.type === 'audio' ? url : undefined,
        params: { ratio },
        status: 'succeeded',
        previewUrl: asset.type === 'image' ? url : undefined,
        outputUrl: asset.type === 'video' ? url : undefined,
        audioUrl: asset.type === 'audio' ? url : undefined,
      },
      zIndex: 1,
    }
  }

  async function importLocalMedia(fileList: FileList | null, target?: FlowNode, role: MediaDropRole = 'reference') {
    const picked = Array.from(fileList || [])
    if (!picked.length || canvasReadOnlyRef.current) return
    if (mediaBatchRef.current) {
      toast.warn('上一批文件还在导入，请稍候再粘贴 / 拖入')
      return
    }
    /* 不支持的文件不上传（省得白传一遍再被后端拒绝），直接告诉用户 */
    /* 超过上传上限的也先拦下（后端 upload_max_mb 默认 50MB），免得传完才被拒 */
    const tooLarge = picked.filter((file) => isImportableMedia(file) && file.size > UPLOAD_MAX_MB * 1024 * 1024)
    const files = picked.filter((file) => isImportableMedia(file) && !tooLarge.includes(file))
    const unsupported = picked.filter((file) => !isImportableMedia(file))
    if (!files.length && tooLarge.length) {
      toast.warn(`文件太大，单个不能超过 ${UPLOAD_MAX_MB}MB（${tooLarge[0].name}）`)
      return
    }
    if (!files.length) {
      toast.warn(`只能导入图片、视频和音频文件${unsupported[0]?.name ? `（${unsupported[0].name} 不支持）` : ''}`)
      return
    }
    if (target) {
      if (unsupported.length || tooLarge.length) {
        toast.warn(`有文件不支持或超过 ${UPLOAD_MAX_MB}MB，本次未添加参考素材`)
        return
      }
      const swap = comfyWorkflows.some(item => item.id === target.data.workflow_id && item.operation === 'character_swap')
      if ((role !== 'reference' || swap) && (files.length !== 1 || !/\.(png|jpe?g|webp|gif)$/i.test(files[0].name))) {
        toast.warn(swap ? '请只拖入一张目标角色图' : '首帧或尾帧只能放一张图片')
        return
      }
    }
    mediaBatchRef.current = files
    try {
      if (target) {
        await uploadReferenceMedia(target.id, files, role)
        return
      }
      const base = importPositionRef.current || viewportCenterFlow()
      const importedNodes = await uploadMediaNodes(files, undefined, [
        ...unsupported.map((file) => `${file.name}：不支持这种文件`),
        ...tooLarge.map((file) => `${file.name}：超过 ${UPLOAD_MAX_MB}MB`),
      ])
      const last = importedNodes.at(-1)
      if (!last) return
      settleHistory()
      last.selected = true
      const needsFit = layoutMediaNodes(importedNodes, base)
      setNodes((current) => [
        ...current.map((node) => (node.selected ? { ...node, selected: false } : node)),
        ...importedNodes,
      ])
      setEdges((current) =>
        current.map((edge) => (edge.selected ? { ...edge, selected: false } : edge)),
      )
      setSelectedId(last.id)
      if (needsFit) window.setTimeout(() => {
        if (canvasIdRef.current !== id) return
        void flowRef.current?.fitView({
          nodes: importedNodes.map((node) => ({ id: node.id })),
          padding: 0.24,
          maxZoom: 1,
          duration: 260,
        })
      }, 80)
      if (importedNodes.length === picked.length) {
        toast.ok(importedNodes.length === 1 ? '本地素材已导入画布' : `已导入 ${importedNodes.length} 个本地素材`)
      }
    } finally {
      if (mediaBatchRef.current === files) {
        mediaBatchRef.current = null
        setMediaProgress(null)
      }
    }
  }

  async function uploadReferenceMedia(
    targetId: string,
    files: File[],
    role: MediaDropRole | 'source_video' = 'reference',
  ) {
    const target = nodes.find((node) => node.id === targetId)
    if (
      !target || target.data.workspace_id ||
      !['image_generation', 'video_generation', 'audio_generation', 'comfyui'].includes(
        target.data.nodeType,
      )
    ) {
      toast.err('当前节点不能引用素材')
      return
    }
    const targetUsesV2V = nodeUsesV2VWorkflow(target.data, comfyWorkflows)
    if (isChenyuT8(generationPickerValue(target.data)) &&
        (role === 'tail_frame' || files.some(file => file.type.startsWith('video/')))) {
      toast.warn('晨羽 T8 仅支持图片和音频参考，不支持视频或指定尾帧')
      return
    }
    if (role === 'source_video') {
      if (!targetUsesV2V) {
        toast.err('当前工作流不支持源视频输入')
        return
      }
      if (files.length !== 1 || !files[0]?.type.startsWith('video/')) {
        toast.err('动作迁移只能选一个视频当源视频')
        return
      }
    } else if (
      targetUsesV2V &&
      files.some((file) => file.type.startsWith('video/'))
    ) {
      toast.err('视频请放进左侧源视频槽，参考素材只接受图片或音频')
      return
    }

    const addedNodes = await uploadMediaNodes(files, role)
    if (!addedNodes.length) return
    const currentTarget = liveGraphRef.current.nodes.find(node => node.id === targetId)
    if (!currentTarget) {
      toast.warn('目标节点已移除，已上传的文件可在素材库中找到')
      return
    }
    if ((role === 'first_frame' || role === 'tail_frame') && frameOccupied(currentTarget, role)) {
      toast.warn('该位置已有连线，已上传的图片可在素材库中找到')
      return
    }
    settleHistory()
    layoutMediaNodes(addedNodes, currentTarget.position, true)
    setNodes((current) => [...current, ...addedNodes])
    setEdges((current) => {
      const base = role === 'source_video'
        ? current.filter(edge => !(edge.target === target.id && edge.data?.role === 'source_video'))
        : current
      return addedNodes.reduce(
        (next, assetNode) =>
          addEdge(
            {
              id: `e-${createId().slice(0, 8)}`,
              source: assetNode.id,
              target: target.id,
              type: 'default',
              data: { role },
              style: { stroke: '#596576', strokeWidth: 1.35 },
            },
            next,
          ),
        base,
      )
    })
    toast.ok(
      role === 'first_frame' || role === 'tail_frame' ? `${railRoleLabels[role]}已连接` : role === 'source_video'
        ? '源视频已上传并连接'
        : addedNodes.length === 1
          ? '素材已上传并引用'
          : `已上传并引用 ${addedNodes.length} 个素材`,
    )
  }

  async function addNode(
    type: CanvasGraphNodeType,
    position?: XYPosition,
  ): Promise<FlowNode | null> {
    if (type === 'project_asset' && addingProjectAsset.current) return null
    const anchor = selected?.position || { x: 280, y: 180 }
    let node: FlowNode = {
      id: `${TYPE_PREFIX[type]}-${createId().slice(0, 8)}`,
      type: 'canvasNode',
      position: position || { x: anchor.x + 56, y: anchor.y + 76 },
      data: { ...initialNodeData(type), nodeType: type },
      selected: true,
      zIndex: type === 'group' ? 0 : 1,
      style:
        type === 'group'
          ? { width: 520, height: 320 }
          : undefined,
    }
    if (type === 'prompt') {
      const labels = new Set(nodes.map(item => item.data.label))
      let index = 1
      while (labels.has(`文本节点 ${index}`)) index++
      node.data.label = `文本节点 ${index}`
    }
    if (type === 'project_asset') {
      addingProjectAsset.current = true
      try {
        const ordinal =
          nodes.filter((item) => item.data.nodeType === 'project_asset').length + 1
        const out = await post<{ asset: ProjectAsset }>(`/projects/${id}/assets`, {
          kind: 'scene',
          name: `新素材 ${ordinal}`,
        })
        node = mergeProjectAssetNodeData(
          {
            ...node,
            id: `asset:${out.asset.id}`,
          },
          out.asset,
        )
      } catch (error) {
        toast.err((error as Error).message)
        return null
      } finally {
        addingProjectAsset.current = false
      }
    }
    const measured = new Map(
      Array.from(stageRef.current?.querySelectorAll<HTMLElement>('[data-canvas-node-id]') || [], (element) => [
        element.dataset.canvasNodeId,
        { width: element.offsetWidth, height: element.offsetHeight },
      ] as const),
    )
    setNodes((current) => {
      const position = { ...node.position }
      const size = estimatedSize(node)
      const gap = 48
      const bounds = current.map((item) => ({
        ...item.position,
        ...(measured.get(item.id) || estimatedSize(item)),
      }))
      for (const rect of bounds.sort((a, b) => a.x - b.x)) {
        if (
          position.x < rect.x + rect.width + gap &&
          position.x + size.width + gap > rect.x &&
          position.y < rect.y + rect.height + gap &&
          position.y + size.height + gap > rect.y
        ) {
          position.x = rect.x + rect.width + gap
        }
      }
      return [
        ...current.map((item) => (item.selected ? { ...item, selected: false } : item)),
        { ...node, position },
      ]
    })
    setEdges((current) => current.map((edge) => (edge.selected ? { ...edge, selected: false } : edge)))
    setSelectedId(node.id)
    setAddMenu(null)
    return node
  }

  async function addNodeFromMenu(menu: NonNullable<typeof addMenu>, type: CanvasGraphNodeType) {
    if (menu.fromToolbar) {
      setCanvasTool('select')
      addNodeAtCanvasCenter(type)
      return
    }
    const anchor = menu.connection
      ? nodes.find((node) => node.id === menu.connection?.sourceId)
      : null
    if (menu.connection && (!anchor || !nodeMenuTypesForConnection(
      anchor.data.nodeType, menu.connection.direction,
    ).includes(type))) return
    const created = await addNode(type, menu.position)
    if (!created || !menu.connection || !anchor) return
    const source = menu.connection.direction === 'output' ? anchor : created
    const target = menu.connection.direction === 'output' ? created : anchor
    connectNodes(source, target)
  }

  function addNodeAtCanvasCenter(type: CanvasGraphNodeType) {
    const stage = stageRef.current
    const position = stage
      ? {
          x: (stage.clientWidth / 2 - viewportRef.current.x) / viewportRef.current.zoom - 111,
          y: (stage.clientHeight / 2 - viewportRef.current.y) / viewportRef.current.zoom - 72,
        }
      : { x: 320, y: 180 }
    void addNode(type, position).then((node) => {
      if (node) window.requestAnimationFrame(() => focusCanvasNode(node.id))
    })
  }

  function startVideoWorkflow() {
    if (canvasReadOnlyRef.current || nodes.length) return
    const workflow = buildWorkflowNodes({
      type: 'create_workflow', name: '镜头 01', image_prompt: '', video_prompt: '', params: {},
    }, null, createId().slice(0, 8), workflowStartPosition([]))
    setCanvasTool('select')
    setNodes(workflow)
    setEdges(workflowConnections(workflow).map(edge => toFlowEdge({ id: `e-${createId().slice(0, 8)}`, ...edge })))
    window.requestAnimationFrame(fitCanvas)
  }

  function startScriptFromEmptyCanvas() {
    const title = project?.title && project.title !== '未命名项目' ? `《${project.title}》` : '这个项目'
    setAgentInput(`为${title}写一份完整短剧剧本，并同步角色、场景和道具素材。故事主题：`)
    setAgentExpanded(false)
    setAgentOpen(true)
    window.setTimeout(() => {
      document.querySelector<HTMLTextAreaElement>('#canvas-agent textarea')?.focus()
    }, 0)
  }

  async function removeSelected(nodeId = selectedId, skipConfirm = false) {
    if (!nodeId) return
    const node = nodes.find((item) => item.id === nodeId)
    if (!node) return
    /* 额外的剧本工坊：只把它和它的素材 / 分镜从画布拿掉，工坊（剧本项目）里的内容一律不动 */
    if (nodeId.startsWith(WORKSHOP_NODE_PREFIX)) {
      const workshopId = nodeId.slice(WORKSHOP_NODE_PREFIX.length)
      const owned = new Set(nodes.filter((item) =>
        item.id === nodeId ||
        item.data.asset_project_id === workshopId ||
        item.data.story_project_id === workshopId ||
        item.data.workshop_project_id === workshopId).map((item) => item.id))
      const yes = await ask.confirm({
        title: `从画布移除「${String(node.data.script_title || '剧本工坊')}」？`,
        body: owned.size > 1
          ? `会一起移除画布上属于它的 ${owned.size - 1} 个素材 / 分镜 / 分组节点。剧本项目本身和里面的素材、分镜都会保留，之后可以再关联回来。`
          : '剧本项目本身不会删除，之后可以再关联回来。',
        okText: '移除',
      })
      if (!yes) return
      for (const removedId of owned) {
        const timer = projectAssetTimers.current.get(removedId)
        if (timer) window.clearTimeout(timer)
        projectAssetTimers.current.delete(removedId)
        projectAssetPending.current.delete(removedId)
        markAssetSync(removedId)
      }
      setNodes((current) => current.filter((item) => !owned.has(item.id)))
      setEdges((current) => current.filter((edge) => !owned.has(edge.source) && !owned.has(edge.target)))
      if (expandedId && owned.has(expandedId)) setExpandedId(null)
      setSelectedId(null)
      toast.ok('已从画布移除，剧本项目里的内容都还在')
      return
    }
    const projectAssetId = String(node.data.project_asset_id || '')
    const removedNodeIds = new Set(
      nodes
        .filter(
          (item) =>
            item.id === nodeId ||
            (projectAssetId &&
              String(item.data.project_asset_id || '') === projectAssetId),
        )
        .map((item) => item.id),
    )
    const yes = skipConfirm || await ask.confirm({
      title: `删除「${node.data.label || TYPE_LABEL[node.data.nodeType]}」？`,
      body: projectAssetId
        ? '项目素材和工作台是同一份，删除后两边都会移除；素材库里的文件会保留。'
        : RUN_ACTIVE.has(node.data.status || node.data.run_state?.status || '')
          ? '这个节点正在生成：删除后已提交的任务仍会跑完（结果进素材库），画布上不再显示。与它相连的线也会一起删除。'
          : '与这个节点相连的线也会一起删除。生成结果不会从素材库移除。',
      danger: true,
      okText: '删除',
    })
    if (!yes) return
    for (const nodeId of removedNodeIds) {
      const timer = projectAssetTimers.current.get(nodeId)
      if (timer) window.clearTimeout(timer)
      projectAssetTimers.current.delete(nodeId)
      projectAssetPending.current.delete(nodeId)
      markAssetSync(nodeId)
    }
    if (projectAssetId) {
      try {
        await del(`/projects/${String(node.data.asset_project_id || id)}/assets/${projectAssetId}`)
      } catch (error) {
        if (!(error instanceof ApiError && error.status === 404)) {
          toast.err((error as Error).message)
          return
        }
      }
    }
    setNodes((current) => current.filter((item) => !removedNodeIds.has(item.id)))
    setEdges((current) =>
      current.filter(
        (edge) => !removedNodeIds.has(edge.source) && !removedNodeIds.has(edge.target),
      ),
    )
    setSuggestions(current => new Map([...current].filter(([id]) => !removedNodeIds.has(id))))
    if (expandedId && removedNodeIds.has(expandedId)) setExpandedId(null)
    setSelectedId(null)
  }

  function duplicateSelected(nodeId = selectedId) {
    const ids = nodeId && !selectedNodeIds.includes(nodeId) ? [nodeId] : selectedNodeIds
    if (!ids.length) return
    duplicateNodesAt(ids.flatMap(id => {
      const source = nodeById.get(id)
      return source ? [{ id, position: source.position }] : []
    }), 'copy')
  }

  function copySelected(nodeId = selectedId, silent = false) {
    const source = nodes.find((node) => node.id === nodeId)
    if (!source) return false
    if (!canCopyCanvasNode(source)) {
      toast.warn('分组框、项目素材和剧本卡片不能创建副本，请选中普通节点')
      return false
    }
    /* 同时把节点的文字写进系统剪贴板（在别的软件里粘贴得到提示词）；粘贴回画布时据此判断是粘节点还是粘外面复制的内容 */
    const clipText = String(source.data.prompt || source.data.label || TYPE_LABEL[source.data.nodeType] || '节点')
    const clipboardEntry: NodeClipboard = {
      node: {
        ...source,
        data: {
          ...source.data,
          params: source.data.params ? { ...source.data.params } : undefined,
        },
      },
      text: null,
    }
    nodeClipboardRef.current = clipboardEntry
    void navigator.clipboard?.writeText?.(clipText).then(
      () => { clipboardEntry.text = clipText },
      () => undefined,
    )
    setNodeMenu(null)
    if (!silent) toast.ok('节点已复制')
    return true
  }

  /** Ctrl+X：复制后直接移除（不再弹删除确认，可撤销） */
  function cutSelected(nodeId = selectedId) {
    const source = nodes.find((node) => node.id === nodeId)
    if (!source) return
    if (source.id.startsWith(WORKSHOP_NODE_PREFIX) || source.id.startsWith('workspace-video:') || source.data.workspace_script) {
      toast.warn('剧本工坊和工作台的节点不能剪切')
      return
    }
    if (!copySelected(source.id, true)) return
    void removeSelected(source.id, true).then(() => toast.ok('节点已剪切，Ctrl+V 粘贴'))
  }

  function fitsInCanvas(spot: XYPosition, width: number, height: number) {
    const stage = stageRef.current
    const { x, y, zoom } = viewportRef.current
    return stage && x + spot.x * zoom >= 0 && x + (spot.x + width) * zoom <= stage.clientWidth &&
      y + spot.y * zoom >= 0 && y + (spot.y + height) * zoom <= stage.clientHeight - 64
  }

  /** 复制选区内部的连线，避免副本继续驱动原有节点。 */
  function duplicateNodesAt(positions: Array<{ id: string; position: XYPosition }>, mode: 'drag' | 'copy' | 'draft' = 'drag', checklist?: string) {
    const copyIds = new Map<string, string>()
    const copies: FlowNode[] = []
    for (const item of positions) {
      const source = nodeById.get(item.id)
      if (!source || !canCopyCanvasNode(source)) continue
      const copy = cloneCanvasNode(source, item.position)
      if (mode === 'draft') {
        copy.data.label = (source.data.label || TYPE_LABEL[source.data.nodeType]) + (checklist ? ' · 返修' : ' · 草稿')
        for (const key of ['asset_id', 'asset_ids', 'asset_url', 'preview_url', 'video_url', 'output_url', 'audio_url',
          'previewUrl', 'outputUrl', 'mediaDuration', 'mediaPrompt', 'asset_stale', 'last_run', 'error']) delete copy.data[key]
      }
      copies.push(copy)
      copyIds.set(source.id, copy.id)
    }
    if (!copies.length) {
      toast.warn('分组框、项目素材和剧本卡片不能创建副本，请选中普通节点')
      return
    }
    const links = edges.flatMap(edge => {
      const source = mode === 'draft' ? edge.source : copyIds.get(edge.source)
      const target = copyIds.get(edge.target)
      return source && target ? [{ ...edge, id: `e-${createId().slice(0, 8)}`, source, target, selected: false }] : []
    })
    const bounds = mode !== 'drag' && flowRef.current?.getNodesBounds([...copyIds.keys()])
    // 清单只作注释，独立于提示词和输入连线，避免模型读出备注。
    if (checklist) {
      if (!bounds) return
      const x = bounds.right + 64
      const width = 350
      const height = 260
      copies.push({
        id: 'note-' + createId().slice(0, 8), type: 'canvasNode', position: { x, y: bounds.top }, zIndex: 1,
        data: { ...initialNodeData('note'), nodeType: 'note', label: '返修清单', note_text: checklist, width, height },
      })
      bounds.right = x + width
      bounds.bottom = Math.max(bounds.bottom, bounds.top + height)
    }
    if (nodes.length + copies.length > CANVAS_SAVE_NODE_LIMIT || edges.length + links.length > CANVAS_SAVE_EDGE_LIMIT) {
      toast.warn(`复制会超过画布上限（${CANVAS_SAVE_NODE_LIMIT} 个节点、${CANVAS_SAVE_EDGE_LIMIT} 条连线），请先精简画布`)
      return
    }
    // 整块平移，保留节点间距。Alt 拖动时尊重用户指定的落点。
    if (bounds) {
      const width = bounds.right - bounds.left
      const height = bounds.bottom - bounds.top
      const spot = findFreeSpot(bounds.left, bounds.bottom + CAPTION_SAFE_GAP, width, height, nodes)
      for (const copy of copies) {
        copy.position = { x: spot.x + copy.position.x - bounds.left, y: spot.y + copy.position.y - bounds.top }
      }
      if (checklist || !fitsInCanvas(spot, width, height)) {
        const ids = checklist ? copies.map(n => n.id) : [...copyIds.keys(), ...copyIds.values()]
        window.requestAnimationFrame(() => flowRef.current?.fitView({ nodes: ids.map(id => ({ id })), padding: 0.12, maxZoom: checklist ? 1 : viewportRef.current.zoom }))
      }
    }
    settleHistory()
    setNodes((current) => [
      ...current.map((node) => (node.selected ? { ...node, selected: false } : node)),
      ...copies,
    ])
    if (links.length) setEdges(current => [...current, ...links])
    selectCanvasNodes([...copyIds.values()])
    if (checklist) {
      setMediaDialog(null)
      setReviewOpen(false)
      toast.ok('已创建返修草稿和清单，原片保留 · Ctrl+Z 撤销')
      return
    }
    if (mode === 'draft') {
      toast.ok(`已复用 ${links.length} 路输入，新草稿可独立修改 · Ctrl+Z 撤销`)
      return
    }
    const skipped = positions.length - copies.length
    toast.ok(skipped ? `已复制 ${copies.length} 个节点，跳过 ${skipped} 个不可复制的节点` : copies.length > 1 ? `已复制 ${copies.length} 个节点` : '已复制节点')
  }

  function pasteNode(position?: XYPosition) {
    const clipboard = nodeClipboardRef.current
    if (!clipboard || !canCopyCanvasNode(clipboard.node)) return false
    let reveal = false
    if (!position) {
      const { width, height } = estimatedSize(clipboard.node)
      const source = nodeById.get(clipboard.node.id)?.position
      const start = source && fitsInCanvas(source, width, height) ? source : pasteCenterPosition(width, height)
      position = findFreeSpot(start.x, start.y, width, height, nodes)
      reveal = !fitsInCanvas(position, width, height)
    }
    const copy = cloneCanvasNode(clipboard.node, position)
    settleHistory()
    setNodes((current) => [
      ...current.map((node) => (node.selected ? { ...node, selected: false } : node)),
      copy,
    ])
    setEdges((current) =>
      current.some((edge) => edge.selected)
        ? current.map((edge) => ({ ...edge, selected: false }))
        : current,
    )
    setSelectedId(copy.id)
    setNodeMenu(null)
    if (reveal) window.requestAnimationFrame(() => focusCanvasNode(copy.id))
    toast.ok('节点已粘贴')
    return true
  }

  function clearSelection() {
    setEdges((current) =>
      current.some((edge) => edge.selected)
        ? current.map((edge) => (edge.selected ? { ...edge, selected: false } : edge))
        : current,
    )
    setSelectedId(null)
    setAddMenu(null)
    setCanvasMenu(null)
    setNodeMenu(null)
  }

  function selectCanvasNodes(ids: string[]) {
    setFramedNode('')
    setSelectedNodeIds(ids)
    setEdges((current) => current.some((edge) => edge.selected)
      ? current.map((edge) => edge.selected ? { ...edge, selected: false } : edge)
      : current)
    setAddMenu(null)
    setCanvasMenu(null)
    setNodeMenu(null)
  }

  function groupSelection() {
    if (!canGroupSelection) return
    const bounds = flowRef.current?.getNodesBounds(selectedNodeIds)
    if (!bounds) return
    settleHistory()
    const groupId = `group-${createId().slice(0, 8)}`
    const memberIds = new Set(selectedNodeIds)
    const group: FlowNode = {
      id: groupId,
      type: 'canvasNode',
      position: { x: bounds.left - 28, y: bounds.top - 48 },
      data: {
        ...initialNodeData('group'),
        nodeType: 'group',
        group_member_ids: selectedNodeIds,
        width: bounds.right - bounds.left + 56,
        height: bounds.bottom - bounds.top + 76,
      },
      zIndex: 0,
    }
    setNodes((current) => {
      const next: FlowNode[] = []
      for (const node of current) {
        const members = node.data.nodeType === 'group' ? node.data.group_member_ids : undefined
        if (!Array.isArray(members) || !members.some((id) => memberIds.has(id))) {
          next.push(node)
          continue
        }
        const remaining = members.filter((id) => !memberIds.has(id))
        if (remaining.length) next.push({ ...node, data: { ...node.data, group_member_ids: remaining } })
      }
      return [...next, group]
    })
    selectCanvasNodes([groupId])
  }

  function ungroupNode(group: FlowNode) {
    settleHistory()
    setNodes((current) => current.filter((node) => node.id !== group.id))
    selectCanvasNodes((group.data.group_member_ids || []).filter((id) => nodeById.has(id)))
  }

  function selectNode(nodeId: string) {
    const node = nodeById.get(nodeId)
    if (!node) return
    setEdges((current) =>
      current.some((edge) => edge.selected)
        ? current.map((edge) => ({ ...edge, selected: false }))
        : current,
    )
    setSelectedId(nodeId)
    setAddMenu(null)
    setCanvasMenu(null)
    setNodeMenu(null)
  }

  function openAddMenu(
    position: XYPosition,
    event?: { clientX: number; clientY: number },
    connection?: { sourceId: string; direction: 'input' | 'output' },
  ) {
    if (canvasReadOnlyRef.current) {
      notifyReadOnly()
      return
    }
    const stage = stageRef.current
    if (!stage) return
    const rect = stage.getBoundingClientRect()
    const clientX = event?.clientX ?? rect.left + rect.width / 2
    const clientY = event?.clientY ?? rect.top + rect.height / 2
    setAddMenu({
      x: clientX - rect.left,
      y: clientY - rect.top,
      position,
      connection,
    })
    setCanvasMenu(null)
    setNodeMenu(null)
  }

  function openCanvasMenu(position: XYPosition, event: ReactMouseEvent<HTMLDivElement>) {
    if (canvasReadOnlyRef.current) {
      event.preventDefault?.()
      notifyReadOnly()
      return
    }
    const stage = stageRef.current
    if (!stage) return
    clearSelection()
    const rect = stage.getBoundingClientRect()
    const menuWidth = Math.min(258, Math.max(96, rect.width - 16))
    setCanvasMenu({
      x: Math.min(
        Math.max(8, event.clientX - rect.left),
        Math.max(8, rect.width - menuWidth - 8),
      ),
      y: Math.min(Math.max(8, event.clientY - rect.top), Math.max(8, rect.height - 232)),
      width: menuWidth,
      position,
    })
  }

  function showAddMenuFromCanvasMenu() {
    if (!canvasMenu || !stageRef.current) return
    const stage = stageRef.current.getBoundingClientRect()
    openAddMenu(canvasMenu.position, {
      clientX: stage.left + canvasMenu.x,
      clientY: stage.top + canvasMenu.y,
    })
  }

  /** 画布右键「粘贴」：画布里复制的节点优先；否则读系统剪贴板（图片 / 文字）。浏览器不给读时提示改按 Ctrl+V */
  async function pasteFromCanvasMenu() {
    const menuPosition = canvasMenu?.position
    setCanvasMenu(null)
    const clip = nodeClipboardRef.current
    if (clip && !clip.stale) {
      pasteNode(menuPosition)
      return
    }
    const reader = navigator.clipboard
    if (!reader || (typeof reader.read !== 'function' && typeof reader.readText !== 'function')) {
      toast.warn('当前环境不能从菜单读取剪贴板，请在画布空白处直接按 Ctrl+V 粘贴')
      return
    }
    try {
      if (typeof reader.read === 'function') {
        const items = await reader.read()
        const files: File[] = []
        for (const item of items) {
          const type = item.types.find((value) => /^(image|video|audio)\//.test(value))
          if (!type) continue
          const blob = await item.getType(type)
          const ext = CLIPBOARD_MIME_EXT[type] || type.split('/')[1] || 'png'
          files.push(new File([blob], `粘贴-${Date.now()}-${files.length + 1}.${ext}`, { type }))
        }
        if (files.length) {
          const transfer = new DataTransfer()
          files.forEach((file) => transfer.items.add(file))
          importPositionRef.current = menuPosition || viewportCenterFlow()
          await importLocalMedia(transfer.files)
          return
        }
      }
      const text = typeof reader.readText === 'function' ? await reader.readText() : ''
      if (clip && clip.text != null && text === clip.text) {
        pasteNode(menuPosition)
        return
      }
      if (text.trim()) {
        pasteTextAsNode(text, menuPosition)
        return
      }
      if (clip) {
        pasteNode(menuPosition)
        return
      }
      toast.push('剪贴板里没有能放到画布上的内容（支持图片、视频、音频文件和文字）')
    } catch (error) {
      const name = (error as { name?: string })?.name || ''
      if (name === 'NotAllowedError' || name === 'SecurityError') {
        toast.warn('浏览器没允许读取剪贴板，请在画布空白处直接按 Ctrl+V 粘贴')
      } else {
        toast.warn(`读取剪贴板失败（${(error as Error)?.message || name || '未知原因'}），请直接按 Ctrl+V 粘贴`)
      }
    }
  }

  function openAgentFromCanvasMenu() {
    setCanvasMenu(null)
    setAgentExpanded(false)
    setAgentOpen(true)
    window.setTimeout(() => {
      document.querySelector<HTMLTextAreaElement>('#canvas-agent textarea')?.focus()
    }, 0)
  }

  function openNodeMenu(
    nodeId: string,
    event: ReactMouseEvent<HTMLElement>,
  ) {
    if (canvasReadOnlyRef.current) {
      event.preventDefault?.()
      notifyReadOnly()
      return
    }
    const stage = stageRef.current
    if (!stage) return
    const rect = stage.getBoundingClientRect()
    const menuWidth = Math.min(258, Math.max(220, rect.width - 16))
    const maxX = Math.max(8, rect.width - menuWidth - 8)
    /* 打磨16：去掉 4 个一直灰着的占位项后菜单矮了，按约 360px 估高（原来 456，小屏上菜单被压得离鼠标很远） */
    const maxY = Math.max(8, rect.height - 360)
    /* 靠近右 / 下边缘时翻到鼠标的左 / 上方，而不是硬挤回来盖住鼠标所在位置 */
    const pointerX = event.clientX - rect.left
    const pointerY = event.clientY - rect.top
    const menuX = pointerX + menuWidth + 8 > rect.width ? pointerX - menuWidth : pointerX
    const menuY = pointerY + 360 + 8 > rect.height ? pointerY - 360 : pointerY
    setAddMenu(null)
    setCanvasMenu(null)
    setNodeMenu({
      nodeId,
      x: Math.min(Math.max(8, menuX), maxX),
      y: Math.min(Math.max(8, menuY), maxY),
      width: menuWidth,
    })
  }

  async function saveNodeToLibrary(nodeId: string) {
    setNodeMenu(null)
    const node = nodes.find((item) => item.id === nodeId)
    const assetId = String(
      node?.data.run_state?.asset_ids?.[0] || node?.data.asset_id || '',
    )
    if (!assetId) return
    try {
      await post(`/assets/${assetId}/library`)
      toast.ok('已保存到素材库')
    } catch (error) {
      toast.err((error as Error).message)
    }
  }

  /** 节点可下载的文件：地址 + 建议文件名（单个下载和多选批量下载共用） */
  function canvasNodeDownload(nodeId: string): { path: string; filename: string } | null {
    const node = nodes.find((item) => item.id === nodeId)
    if (!node) return null
    const currentRunNode = (run?.nodes || []).find(
      (item) => item.node_id === nodeId,
    )
    const assetId = String(
      currentRunNode?.asset_ids?.[0] ||
        node.data.run_state?.asset_ids?.[0] ||
        node.data.asset_id ||
        '',
    )
    const asset = assets.find((item) => item.id === assetId)
    const resultAssets = currentRunNode?.result?.assets
    const resultMedia =
      Array.isArray(resultAssets) && resultAssets[0] &&
      typeof resultAssets[0] === 'object'
        ? (resultAssets[0] as { url?: unknown }).url
        : ''
    const path = String(
      asset?.url ||
        (typeof resultMedia === 'string' ? resultMedia : '') ||
        node.data.asset_url ||
        node.data.outputUrl ||
        node.data.audioUrl ||
        node.data.previewUrl ||
        '',
    )
    if (!path) return null
    const label = String(
      asset?.title || node.data.label || TYPE_LABEL[node.data.nodeType] || 'ShotFilm',
    )
      .replace(/[\\/:*?"<>|]/g, '_')
      .slice(0, 72)
    const sourceExtension = /\.(mp4|mov|webm|m4v|mp3|wav|m4a|aac|ogg|png|jpe?g|webp|gif)(?:\?|$)/i.exec(
      path,
    )?.[1]
    const extension =
      sourceExtension?.toLowerCase() ||
      (asset?.type === 'video'
        ? 'mp4'
        : asset?.type === 'audio'
          ? 'mp3'
          : asset?.type === 'image'
            ? 'png'
            : 'bin')
    return { path, filename: `${label}.${extension}` }
  }

  async function downloadCanvasNode(nodeId: string) {
    setNodeMenu(null)
    const file = canvasNodeDownload(nodeId)
    if (!file) return
    try {
      const saved = await downloadFile(file.path, file.filename)
      if (saved) toast.ok('素材已保存')
    } catch (error) {
      toast.err((error as Error).message)
    }
  }

  /** 11-24 照 SHUO：多选批量下载。支持选文件夹的环境只问一次保存位置，否则逐个弹保存框 */
  async function downloadSelectedNodes() {
    const files = selectedNodeIds
      .map((nodeId) => canvasNodeDownload(nodeId))
      .filter((file): file is { path: string; filename: string } => Boolean(file))
    if (!files.length) {
      toast.err('选中的节点没有可下载的内容')
      return
    }
    type DirHandle = { getFileHandle: (name: string, options: { create: boolean }) => Promise<{ createWritable: () => Promise<{ write: (data: Blob) => Promise<void>; close: () => Promise<void> }> }> }
    const pickDir = (window as unknown as { showDirectoryPicker?: (options?: object) => Promise<DirHandle> }).showDirectoryPicker
    /* 不能选文件夹（浏览器不支持 / 不允许）：逐个保存，失败只汇总提示一次 */
    const saveOneByOne = async () => {
      let saved = 0
      const failedNames: string[] = []
      for (const file of files) {
        try {
          if (await downloadFile(file.path, file.filename)) saved += 1
        } catch (error) {
          if (error instanceof DOMException && error.name === 'AbortError') continue
          failedNames.push(file.filename)
        }
      }
      if (failedNames.length) toast.err(`已保存 ${saved} 个，${failedNames.length} 个失败：${failedNames.slice(0, 3).join('、')}${failedNames.length > 3 ? ' 等' : ''}`)
      else if (saved) toast.ok(`批量下载完成：已保存 ${saved} 个`)
    }
    if (!pickDir) {
      await saveOneByOne()
      return
    }
    let dir: DirHandle
    try {
      dir = await pickDir.call(window, { mode: 'readwrite' })
    } catch (error) {
      /* 用户在选文件夹框里点了取消 */
      if (error instanceof DOMException && error.name === 'AbortError') return
      toast.warn('浏览器不允许选择文件夹，改为逐个保存')
      await saveOneByOne()
      return
    }
    toast.push(`正在批量下载 ${files.length} 个…`)
    const used = new Set<string>()
    let saved = 0
    const failed: string[] = []
    for (const file of files) {
      let name = file.filename
      for (let index = 2; used.has(name); index += 1) {
        name = file.filename.replace(/(\.[^.]+)?$/, ` (${index})$1`)
      }
      used.add(name)
      try {
        const response = await fetch(resolveFileDownloadUrl(file.path))
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const blob = await response.blob()
        const handle = await dir.getFileHandle(name, { create: true })
        const writable = await handle.createWritable()
        await writable.write(blob)
        await writable.close()
        saved += 1
      } catch {
        failed.push(name)
      }
    }
    if (failed.length) toast.err(`已保存 ${saved} 个，${failed.length} 个失败：${failed.slice(0, 3).join('、')}${failed.length > 3 ? ' 等' : ''}`)
    else toast.ok(`批量下载完成：已保存 ${saved} 个`)
  }

  async function copyNodeTaskId(nodeId: string) {
    setNodeMenu(null)
    const taskId = String(
      nodes.find((item) => item.id === nodeId)?.data.run_state?.task_id || '',
    )
    if (!taskId) return
    if (await copyTextSafe(taskId)) toast.ok('任务编号已复制（发给开发者排查用）')
    else toast.err('无法写入剪贴板')
  }

  /* wholeCanvas：右键菜单「优化工作流布局」用，不管选中了什么都整理整张画布 */
  function tidyCanvas(wholeCanvas = false) {
    settleHistory()
    const selSet = new Set<string>(wholeCanvas ? [] : selectedNodeIds)
    const all = nodes
    if (!wholeCanvas && selectedId === SCRIPT_CARD_ID) { arrangeAssetGroups(); return }
    if (!selSet.size && all.some(n => n.id === SCRIPT_CARD_ID) && arrangeAssetGroups(false, true)) return
    for (const g of all.filter((n) => selSet.has(n.id) && n.data.nodeType === 'group')) for (const m of g.data.group_member_ids || []) selSet.add(m)
    const inScope = (n: FlowNode) => selSet.size === 0 || selSet.has(n.id)
    const groups = all.filter((n) => n.data.nodeType === 'group' && (selSet.size === 0 || selSet.has(n.id) || (n.data.group_member_ids || []).some((m) => selSet.has(m))))
    const taken = new Set<string>()
    const memberLists = groups.map((g) => {
      const list = (g.data.group_member_ids || []).map(key => nodeById.get(key))
        .filter((n): n is FlowNode => !!n && n.data.nodeType !== 'group' && inScope(n) && !taken.has(n.id))
      list.forEach((n) => taken.add(n.id))
      return list
    })
    /* 注释节点是贴在内容旁边的说明，「整理」时留在原处 */
    const loose = all.filter((n) => n.data.nodeType !== 'group' && n.data.nodeType !== 'note' && inScope(n) && !taken.has(n.id))
    const moving = [...all.filter((n) => taken.has(n.id)), ...loose]
    if (!moving.length) { toast.push('没有可整理的节点'); return }
    const GAP = 40
    /* 竖向行距 / 分组顶部留白要给成员标题留位置（见 CAPTION_SAFE_GAP），否则「整理」后第二行标题压住第一行 */
    const ROW_GAP = CAPTION_SAFE_GAP
    const PAD = 28
    const HEAD = CAPTION_SAFE_GAP
    // 单独整理一个组时锚定第一格，避免每次再往右下方偏移一份内边距。
    const oneGroup = groups.length === 1 && !loose.length
    const originX = Math.min(...moving.map((n) => n.position.x)) - (oneGroup ? PAD : 0)
    const originY = Math.min(...moving.map((n) => n.position.y)) - (oneGroup ? HEAD : 0)
    /*
     * 成员尺寸优先用画布上实际量到的（竖版视频节点 300×533）；没量到时按连线推算画幅再估，
     * 不再一律按横版估：否则竖版节点的行距比节点还矮，下一行压在上一行图片上
     */
    const tidyAspects = resolvedAspectRatios(all as never, edges as never)
    const tidySize = (n: FlowNode) => {
      const b = flowRef.current?.getNodesBounds([n.id])
      if (b && b.right - b.left > 1 && b.bottom - b.top > 1) return { width: b.right - b.left, height: b.bottom - b.top }
      return estimatedSize(n as never, tidyAspects.get(n.id))
    }
    const pos = new Map<string, XYPosition>()
    const groupBox = new Map<string, { x: number; y: number; width: number; height: number }>()
    let cursorY = 0
    let rightEdge = 0
    groups.forEach((g, gi) => {
      const members = memberLists[gi]
      if (!members.length) return
      const sizes = members.map(tidySize)
      const cols = g.id.includes('group:episode:') ? Math.min(4, members.length) : Math.min(4, Math.ceil(Math.sqrt(members.length)))
      const cellW = Math.max(...sizes.map((z) => z.width))
      const cellH = Math.max(...sizes.map((z) => z.height))
      const rows = Math.ceil(members.length / cols)
      members.forEach((n, i) => {
        pos.set(n.id, { x: PAD + (i % cols) * (cellW + GAP), y: cursorY + HEAD + Math.floor(i / cols) * (cellH + ROW_GAP) })
      })
      const width = PAD * 2 + cols * cellW + (cols - 1) * GAP
      const height = HEAD + rows * cellH + (rows - 1) * ROW_GAP + PAD
      groupBox.set(g.id, { x: 0, y: cursorY, width, height })
      rightEdge = Math.max(rightEdge, width)
      /* 下一个分组的标题在框外上方，要让出标题高度，不然压住上一个分组的底边 */
      cursorY += height + GAP + CAPTION_SAFE_GAP
    })
    if (loose.length) {
      const laid = layoutByDependency(loose, edges, 'compact', tidySize)
      const dx = groupBox.size ? rightEdge + 120 : 0
      for (const n of laid) pos.set(n.id, { x: n.position.x - 80 + dx, y: n.position.y - 100 })
    }
    let next = all.map((n) => {
      const box = groupBox.get(n.id)
      if (box) return { ...n, position: { x: originX + box.x, y: originY + box.y }, data: { ...n.data, width: box.width, height: box.height } }
      const p = pos.get(n.id)
      return p ? { ...n, position: { x: originX + p.x, y: originY + p.y } } : n
    })
    /*
     * 只整理选中的分组时，行距加大后分组会变高。下方原来紧挨着的节点（不在整理范围内）整体往下让，
     * 让出多出来的高度，不压上去；左右不相交的节点不动。整理整个画布时所有节点都在范围内，不走这里。
     */
    if (selSet.size) {
      const touched = new Set([...pos.keys(), ...groupBox.keys()])
      const boxOf = (n: FlowNode) => {
        const size = n.data.nodeType === 'group' ? { width: Number(n.data.width) || 0, height: Number(n.data.height) || 0 } : estimatedSize(n as never)
        return { left: n.position.x, top: n.position.y, right: n.position.x + size.width, bottom: n.position.y + size.height }
      }
      const before = all.filter((n) => touched.has(n.id)).map(boxOf)
      const after = next.filter((n) => touched.has(n.id)).map(boxOf)
      if (before.length && after.length) {
        const oldBottom = Math.max(...before.map((b) => b.bottom))
        const newBottom = Math.max(...after.map((b) => b.bottom))
        const left = Math.min(...after.map((b) => b.left))
        const right = Math.max(...after.map((b) => b.right))
        const grow = newBottom - oldBottom
        if (grow > 0) {
          next = next.map((n) => {
            if (touched.has(n.id)) return n
            const b = boxOf(n)
            return b.top >= oldBottom - 24 && b.right > left && b.left < right ? { ...n, position: { x: n.position.x, y: n.position.y + grow } } : n
          })
        }
      }
    }
    const changed = next.some((n, i) => {
      const old = all[i]
      return n !== old && (n.position.x !== old.position.x || n.position.y !== old.position.y || n.data.width !== old.data.width || n.data.height !== old.data.height)
    })
    if (!changed) { toast.push('节点已经排好了'); return }
    /*
     * 「整理」单独记成一步：先把整理前的画布压进撤销栈，再让历史记录跳过这次变化，
     * 不和前后的编辑合并（也不受 360ms 防抖影响），Ctrl+Z 一步撤回
     */
    const tidyPast = [...historyRef.current.past, historyPoint(snapshot)].slice(-HISTORY_LIMIT)
    historyRef.current = { past: tidyPast, future: [] }
    setHistoryCounts({ undo: tidyPast.length, redo: 0 })
    applyingHistoryRef.current = true
    setNodes(next)
    toast.ok(`已整理 ${moving.length} 个节点（Ctrl+Z 可撤销）`)
    /* 只整理选中节点时，视图只适配这些节点（含被重排的分组框）的包围盒，不缩放到整个画布 */
    const fitIds = !wholeCanvas && selectedNodeIds.length ? [...moving.map((n) => n.id), ...groupBox.keys()] : null
    window.setTimeout(() => {
      void flowRef.current?.fitView(fitIds
        ? { nodes: fitIds.map((id) => ({ id })), padding: 0.22, maxZoom: 1, duration: 260 }
        : { padding: 0.22, duration: 260 })
    }, 60)
  }

  function layoutCanvasFromMenu(nodeId: string) {
    setNodeMenu(null)
    setSelectedId(nodeId)
    /* 以前走老的竖排：不看分组框、不用量到的尺寸，一列排到底，剧本工坊卡片会压住下面的素材。
       现在和左下角「整理」同一套，整张画布一起排，Ctrl+Z 一步撤回 */
    tidyCanvas(true)
  }

  function moveNode(nodeId: string, position: XYPosition) {
    setNodes((current) =>
      current.map((node) => (node.id === nodeId ? { ...node, position } : node)),
    )
  }

  function selectEdge(edgeId: string) {
    setSelectedId(null)
    setNodeMenu(null)
    setEdges((current) =>
      current.map((edge) => ({ ...edge, selected: edge.id === edgeId })),
    )
  }

  function toggleCanvasEdges() {
    // 连线隐藏后，Delete 不应再删掉原先选中的连线。
    if (selectedEdge) clearSelection()
    setEdgesVisible(open => !open)
  }

  function toggleRelatedEdges() {
    setEdgesVisible(true)
    setRelatedEdgesOnly(only => !edgesVisible || !only)
  }

  function addTextOutput(sourceId: string, type: 'image_generation' | 'video_generation' | 'audio_generation') {
    const source = nodeById.get(sourceId)
    if (!source || canvasReadOnlyRef.current) return
    const linked = edges.find(edge => edge.source === sourceId && nodeById.get(edge.target)?.data.nodeType === type)
    const targetId = linked?.target || `${TYPE_PREFIX[type]}-${createId().slice(0, 8)}`
    if (!linked) {
      settleHistory()
      const target: FlowNode = {
        id: targetId, type: 'canvasNode', data: { ...initialNodeData(type), nodeType: type },
        position: source.position, zIndex: 1,
      }
      const size = estimatedSize(target)
      target.position = findFreeSpot(source.position.x + estimatedSize(source).width + 164, source.position.y, size.width, size.height, nodes)
      setNodes(current => [...current, target])
      connectNodes(source, target)
    }
    if (source.data.prompt?.trim()) {
      if (!linked) setSelectedId(targetId)
      return focusCanvasNode(targetId)
    }
    if (narrowCanvas) return focusCanvasNode(sourceId)
    window.requestAnimationFrame(() => flowRef.current?.fitView({
      nodes: [source, { id: targetId }], padding: 0.15, maxZoom: 1,
    }))
  }

  function connectNodes(source: FlowNode, target: FlowNode, targetRole?: string) {
    if (target.data.workspace_id) {
      toast.warn('请在剧本工坊修改片段素材')
      return
    }
    if (!COMPATIBLE_TARGETS[source.data.nodeType].has(target.data.nodeType)) {
      toast.warn(
        `「${TYPE_LABEL[source.data.nodeType]}」不能直接连接到「${TYPE_LABEL[target.data.nodeType]}」`,
      )
      return
    }
    let role = defaultEdgeRole(source, target, comfyWorkflows)
    if (targetRole === 'first_frame' || targetRole === 'tail_frame') {
      const label = railRoleLabels[targetRole]
      if (target.data.nodeType !== 'video_generation' || inputKindOf(source) !== 'image') {
        toast.warn(`${label}只能连接图片节点`)
        return
      }
      if (frameOccupied(target, targetRole)) {
        toast.warn(`${label}已有连线，请先断开再替换`)
        return
      }
      role = targetRole
    } else if (role === 'first_frame' || role === 'tail_frame') {
      const slot = inputSlot(canvasInputRole(role, source.data, target.data))
      if (frameOccupied(target, slot)) role = 'reference'
    }
    const existing = edges.find(edge => edge.source === source.id && edge.target === target.id)
    if (existing) {
      if (targetRole && existing.data?.role === 'reference') {
        settleHistory()
        setEdges(current => current.map(edge => edge.id === existing.id ? { ...edge, data: { ...edge.data, role } } : edge))
        return
      }
      toast.warn('这两个节点已经连接')
      return
    }
    const pending = [target.id]
    const visited = new Set<string>()
    while (pending.length) {
      const current = pending.pop()
      if (!current) continue
      if (current === source.id) {
        toast.warn('不能创建循环连接')
        return
      }
      if (visited.has(current)) continue
      visited.add(current)
      for (const edge of edges) {
        if (edge.source === current) pending.push(edge.target)
      }
    }
    setEdges((current) =>
      addEdge(
        {
          source: source.id,
          target: target.id,
          sourceHandle: 'out',
          targetHandle: 'in',
          id: `e-${createId().slice(0, 8)}`,
          type: 'default',
          data: { role },
          style: { stroke: '#596576', strokeWidth: 1.35 },
        },
        current,
      ),
    )
  }

  function connect(sourceId: string, targetId: string, targetRole?: string) {
    if (!sourceId || !targetId) return
    const source = nodes.find((node) => node.id === sourceId)
    const target = nodes.find((node) => node.id === targetId)
    if (!source || !target) return
    connectNodes(source, target, targetRole)
  }

  /** 目标节点各类输入的上限：参考图最多 9 张，视频 / 音频参考各 3 段（V2V 的源视频只能 1 段） */
  function inputCapsOf(target: FlowNode): Partial<Record<'image' | 'video' | 'audio', number>> {
    const type = target.data.nodeType
    if (type === 'video_generation') {
      return nodeUsesV2VWorkflow(target.data, comfyWorkflows) ? { image: 9, video: 1, audio: 3 } : { image: 9, video: 3, audio: 3 }
    }
    if (type === 'image_generation') return { image: 9 }
    if (type === 'comfyui') return { image: 9, audio: 3 }
    return {}
  }

  function inputKindOf(node: FlowNode): 'image' | 'video' | 'audio' | 'text' {
    const type = node.data.nodeType
    if (type === 'prompt') return 'text'
    if (type === 'audio_generation' || node.data.asset_kind === 'audio') return 'audio'
    if (type === 'video_generation' || type === 'output' || node.data.asset_kind === 'video') return 'video'
    return 'image'
  }

  function reuseShotReference(change: ReferenceSwap, targetId: string) {
    const graph = liveGraphRef.current
    const edge = graph.edges.find(e => e.id === change.edge && e.target === targetId)
    const source = graph.nodes.find(n => n.id === change.from)
    const target = graph.nodes.find(n => n.id === targetId)
    const voice = change.kind === 'voice'
    const matches = voice
      ? edge?.data?.role === 'voice_reference' && edge.data.voice_actor === change.name && source?.data.asset_kind === 'audio'
      : !edge?.data?.role || edge.data.role === 'reference'
    if (!change.canReuse || !edge || edge.source !== change.to || !matches
      || source?.data.nodeType !== 'project_asset' || target?.data.nodeType !== 'video_generation'
      || target.data.workspace_id || (!voice && target.data.prompt_reference_layout?.length)
      || graph.edges.some(e => e.target === change.from || (e.source === change.from && e.target === targetId))) {
      toast.warn('连线已变化，请重新检查本镜')
      return
    }
    settleHistory()
    setEdges(graph.edges.map(e => e === edge ? { ...e, source: source.id } : e))
    const status = change.switchLight ? '本镜已改用「' + change.name + '」' : '「' + change.name + '」已沿用' + (voice ? '上次音色' : '前图')
    setReviewNotice(status + '，Ctrl+Z 可撤销')
  }

  /**
   * 多选连线：框选 / Shift 多选后从其中任一节点的输出口拖到目标，所有选中的节点一起连过去。
   * 类型不匹配、自连、重复、成环、超过输入上限的跳过并说明原因；只 setEdges 一次 = 一步撤销。
   */
  function connectMany(sourceIds: string[], targetId: string) {
    const graph = liveGraphRef.current
    const byId = new Map(graph.nodes.map((node) => [node.id, node]))
    const target = byId.get(targetId)
    if (!target) return
    if (target.data.workspace_id) {
      toast.warn('请在剧本工坊修改片段素材')
      return
    }
    const nextEdges = [...graph.edges]
    const { added, skipped, detail } = appendConnections(sourceIds, target, byId, nextEdges, 'selection')
    if (added) {
      settleHistory()
      setEdges(nextEdges)
    }
    const name = String(target.data.label || TYPE_LABEL[target.data.nodeType] || '目标节点')
    if (!added) toast.warn(skipped ? `没有连上「${name}」：跳过 ${skipped} 个（${detail}）` : '没有可连接的节点')
    else if (skipped) toast.warn(`已连接 ${added} 个到「${name}」，跳过 ${skipped} 个（${detail}）`)
    else toast.ok(`已连接 ${added} 个到「${name}」，Ctrl+Z 可一步撤回`)
  }

  function connectShotReferences(plan: { target: string; sources: string[] }[]) {
    const graph = liveGraphRef.current
    const byId = new Map(graph.nodes.map(node => [node.id, node]))
    const nextEdges = [...graph.edges]
    // 在副本中核对整份清单，有一处失效就不落盘，避免用户误以为全部补齐。
    for (const item of plan) {
      const target = byId.get(item.target)
      if (!target || target.data.nodeType !== 'video_generation' || target.data.workspace_id ||
        item.sources.some(id => byId.get(id)?.data.nodeType !== 'project_asset')) {
        toast.warn('画布素材已变化，请重新核对参考图')
        return false
      }
      const { added, detail } = appendConnections(item.sources, target, byId, nextEdges, 'shotReferences')
      if (added !== item.sources.length) {
        toast.warn('未补入参考图，请检查「' + (target.data.label || target.id) + '」' + detail)
        return false
      }
    }
    const added = nextEdges.length - graph.edges.length
    if (!added || nextEdges.length > CANVAS_SAVE_EDGE_LIMIT) {
      toast.warn('最多还能补入 ' + Math.max(0, CANVAS_SAVE_EDGE_LIMIT - graph.edges.length) + ' 张参考图，请减少勾选')
      return false
    }
    settleHistory()
    setEdges(nextEdges)
    setReviewNotice('已为 ' + plan.length + ' 镜补入 ' + added + ' 张参考图，Ctrl+Z 可一步撤销')
    return true
  }

  function appendConnections(sourceIds: string[], target: FlowNode, byId: Map<string, FlowNode>, nextEdges: Edge[],
                             mode: 'selection' | 'shotReferences') {
    const targetId = target.id
    const KIND_NAME = { image: '参考图', video: '视频', audio: '音频' } as const
    const caps = inputCapsOf(target)
    const counts: Record<string, number> = {}
    const occupied = new Set<string>()
    for (const edge of nextEdges) {
      if (edge.target !== targetId) continue
      const from = byId.get(edge.source)
      if (from) counts[inputKindOf(from)] = (counts[inputKindOf(from)] || 0) + 1
      occupied.add(inputSlot(canvasInputRole(edge.data?.role, from?.data, target.data)))
    }
    const reasons = new Map<string, number>()
    const skip = (reason: string) => reasons.set(reason, (reasons.get(reason) || 0) + 1)
    /* 框选从左到右连接；连戏检查按预览的场景、人物、道具顺序编号。 */
    const sources = [...new Set(sourceIds)]
      .map((sourceId) => byId.get(sourceId))
      .filter((node): node is FlowNode => Boolean(node && node.data.nodeType !== 'group'))
    if (mode === 'selection') sources.sort((left, right) => left.position.x - right.position.x || left.position.y - right.position.y)
    const reaches = (from: string, to: string) => {
      const pending = [from]
      const seen = new Set<string>()
      while (pending.length) {
        const current = pending.pop() as string
        if (current === to) return true
        if (seen.has(current)) continue
        seen.add(current)
        for (const edge of nextEdges) if (edge.source === current) pending.push(edge.target)
      }
      return false
    }
    let added = 0
    for (const source of sources) {
      if (source.id === targetId) { skip('不能连到自己'); continue }
      if (!COMPATIBLE_TARGETS[source.data.nodeType]?.has(target.data.nodeType)) { skip('类型不匹配'); continue }
      if (nextEdges.some((edge) => edge.source === source.id && edge.target === targetId)) { skip('已经连过'); continue }
      if (nextEdges.some(edge => edge.target === source.id) && reaches(targetId, source.id)) { skip('会形成循环'); continue }
      const kind = inputKindOf(source)
      const cap = kind === 'text' ? undefined : caps[kind]
      if (cap !== undefined && (counts[kind] || 0) >= cap) { skip(`${KIND_NAME[kind as keyof typeof KIND_NAME]}超过上限 ${cap} 个`); continue }
      counts[kind] = (counts[kind] || 0) + 1
      /* 首帧 / 尾帧每个目标只能有一个，其余按参考处理 */
      let role = mode === 'shotReferences' ? 'reference' : defaultEdgeRole(source, target, comfyWorkflows)
      if (role === 'first_frame' || role === 'tail_frame') {
        const slot = inputSlot(canvasInputRole(role, source.data, target.data))
        if (occupied.has(slot)) role = 'reference'
        else occupied.add(slot)
      }
      nextEdges.push({
        id: `e-${createId().slice(0, 8)}`,
        source: source.id,
        target: targetId,
        sourceHandle: 'out',
        targetHandle: 'in',
        type: 'default',
        data: { role },
        style: { stroke: '#596576', strokeWidth: 1.35 },
      })
      added += 1
    }
    const skipped = [...reasons.values()].reduce((sum, value) => sum + value, 0)
    const detail = [...reasons.entries()].map(([reason, count]) => `${reason} ${count} 个`).join('、')
    return { added, skipped, detail }
  }

  function connectAsset(assetId: string, targetId: string, replaceEdgeId?: string) {
    const target = nodes.find((node) => node.id === targetId)
    if (
      !target ||
      !['image_generation', 'video_generation', 'audio_generation', 'comfyui'].includes(
        target.data.nodeType,
      )
    ) {
      return
    }
    const asset = assets.find((item) => item.id === assetId)
    const existing = asset ? findAssetNode(nodes, assetId) : nodes.find(
      node => canvasNodeFallbackAsset(node)?.id === assetId || node.data.asset_id === assetId,
    )
    const source = existing ?? (asset && mediaNodeForAsset(asset, '项目素材'))
    if (!source) return
    const sourceKind = asset?.type || canvasNodeFallbackAsset(source)?.type
    const role = nodeUsesV2VWorkflow(target.data, comfyWorkflows) && sourceKind === 'video'
      ? 'source_video' : 'reference'
    if (replaceEdgeId) settleHistory()
    if (!existing) {
      layoutMediaNodes([source], target.position, true)
      setNodes(current => [...current, source])
    } else if (asset) {
      updateNode(existing.id, {
        label: asset.title || '项目素材',
        asset_url: asset.url || undefined,
        previewUrl: asset.url || undefined,
      })
    }
    setEdges(current => {
      // 生成按直连顺序给素材编号。原位改线，避免把新图追加到末尾、挤乱其余图号。
      const connected = current.find(edge => edge.source === source.id && edge.target === targetId)
      const slot = connected ?? current.find(edge => edge.id === replaceEdgeId && edge.target === targetId)
      const remaining = current.filter(edge => edge.id === slot?.id || (
        edge.id !== replaceEdgeId &&
        !(role === 'source_video' && edge.target === targetId && edge.data?.role === 'source_video')
      ))
      if (slot) {
        return remaining.map(edge => edge.id === slot.id
          ? { ...edge, source: source.id, data: { ...edge.data, role } }
          : edge)
      }
      return addEdge(
        {
          id: `e-${createId().slice(0, 8)}`,
          source: source.id,
          target: targetId,
          ...(!asset && { sourceHandle: 'out', targetHandle: 'in' }),
          type: 'default',
          data: { role },
          style: { stroke: '#596576', strokeWidth: 1.35 },
        },
        remaining,
      )
    })
  }

  function removeReference(edgeId: string, assetTitle = '') {
    if (!edgeId) return
    const edge = edges.find((item) => item.id === edgeId)
    setEdges((current) => current.filter((edge) => edge.id !== edgeId))
    if (edge && assetTitle) {
      setNodes((current) =>
        current.map((node) => {
          if (node.id !== edge.target) return node
          const prompt = String(node.data.prompt || '')
          const source = String(node.data.source_prompt ?? prompt)
          const mentionLabels = [assetTitle, compactAssetLabel(assetTitle)].filter(
            (label, index, labels) => label && labels.indexOf(label) === index,
          )
          const nextPrompt = mentionLabels.reduce(withoutAssetMention, prompt)
          const nextSource = mentionLabels.reduce(withoutAssetMention, source)
          if (nextPrompt === prompt && nextSource === source) return node
          return {
            ...node,
            data: {
              ...node.data,
              prompt: nextPrompt,
              source_prompt: nextSource,
              optimization_status:
                nextPrompt === nextSource ? 'original' : 'edited',
            },
          }
        }),
      )
      setPromptRevision((value) => value + 1)
    }
  }

  async function startDockRun(all = false) {
    await previewDockRun(all)
  }

  async function previewDockRun(all = false) {
    if (
      !activeGenerationTargetId ||
      previewing ||
      running ||
      startingRunRef.current
    ) {
      return
    }
    const prepared = await requestRunPreview(
      all,
      activeGenerationTargetId,
      nodes,
      edges,
    )
    if (!prepared) return
    setRunPreview(prepared)
    setPreviewAll(all)
    setRun(null)
  }

  async function confirmDockRun() {
    if (!runPreview || running || startingRunRef.current) return
    const started = await launchRun(runPreview, previewAll)
    if (started) {
      setRunPreview(null)
      setPreviewAll(false)
    }
  }

  function previewIsCurrent(preview: Pick<RunPreview, 'revision' | 'inputRevision'>) {
    return preview.revision === revisionRef.current && preview.inputRevision === canvasInputRevisionRef.current
      && savedSnapshot.current === leaveStateRef.current.snapshot
  }

  // 失败项重试和工作台片段重出不经过普通节点预检，同样要核对确认时的输入。
  function retryInputs() {
    flushPromptEdits()
    return { inputRevision: canvasInputRevisionRef.current, snapshot: leaveStateRef.current.snapshot }
  }

  async function saveRetryInputs(confirmed: ReturnType<typeof retryInputs>) {
    if (unmountedRef.current || canvasIdRef.current !== id || canvasReadOnlyRef.current) return null
    if (confirmed.snapshot !== leaveStateRef.current.snapshot || confirmed.inputRevision !== canvasInputRevisionRef.current) {
      toast.warn(STALE_PREVIEW)
      return null
    }
    const { nodes, edges } = liveGraphRef.current
    let revision: number
    setSavingRetry(true)
    try {
      revision = await persist(nodes, edges)
    } catch (error) {
      if (!unmountedRef.current) toast.err(`画布改动还没保存上（${canvasSaveErrorText(error)}），本次未提交。保存成功后请重新确认。`)
      return null
    } finally {
      setSavingRetry(false)
    }
    if (unmountedRef.current || canvasIdRef.current !== id || canvasReadOnlyRef.current) return null
    if (!previewIsCurrent({ revision, inputRevision: confirmed.inputRevision })) {
      toast.warn(STALE_PREVIEW)
      return null
    }
    return revision
  }

  async function requestRunPreview(
    all = false,
    requestedTargetId = '',
    sourceNodes: FlowNode[] = nodes,
    sourceEdges: Edge[] = edges,
    throwOnError = false,
    forceTarget = false,
    targets?: string[],
  ): Promise<RunPreview | null> {
    if (previewing || running || startingRunRef.current) return null
    if (!requestedTargetId) {
      toast.warn('请先选择一个可生成的节点')
      return null
    }
    const sourceVideoError = v2vSourceValidationError(
      sourceNodes,
      sourceEdges,
      requestedTargetId,
      comfyWorkflows,
      all,
    )
    if (sourceVideoError) {
      toast.err(sourceVideoError)
      return null
    }
    const inputRevision = canvasInputRevisionRef.current
    setPreviewing(true)
    try {
      const revision = await persist(sourceNodes, sourceEdges)
      if (unmountedRef.current) return null
      const out = await post<{ preview: CanvasPreview; revision: number }>(
        `/projects/${id}/canvas/preview`,
        { target_node_id: requestedTargetId, target_node_ids: targets, all, force_target: forceTarget },
      )
      if (unmountedRef.current) return null
      // 预览是只读请求。慢响应既不能倒退本地版本，也不能替用户确认另一个版本的任务。
      const prepared = { ...out.preview, revision, inputRevision }
      const unexpectedTarget = !targets && prepared.target_node_ids?.some(key => key !== requestedTargetId)
      if (out.revision !== revision || prepared.target_node_id !== requestedTargetId || unexpectedTarget || !previewIsCurrent(prepared)) {
        throw new Error(STALE_PREVIEW)
      }
      return prepared
    } catch (error) {
      if (unmountedRef.current) return null
      toast.err(explainFailure(error).text)
      if (throwOnError) throw error
      return null
    } finally {
      setPreviewing(false)
    }
  }

  function reviewWarnings() {
    setRunPreview(null)
    setReviewOpen('warnings')
  }

  function warningOptions(preview: CanvasPreview) {
    const content = referenceWarning(preview)
    return content && { content, danger: true, cancelText: '先去核对', onCancelClick: reviewWarnings }
  }

  async function preparePreview(
    all = false,
    requestedTargetId = '',
    sourceNodes: FlowNode[] = nodes,
    sourceEdges: Edge[] = edges,
    throwOnError = false,
    action?: NodeRunAction,
  ) {
    if (canvasReadOnlyRef.current) {
      notifyReadOnly()
      return false
    }
    // 明确重试时即使更早的成功结果可复用，也要重新执行当前节点。预检和实际提交使用相同参数。
    const forceTarget = action === 'regenerate' || action === 'retry'
    const prepared = await requestRunPreview(
      all,
      requestedTargetId,
      sourceNodes,
      sourceEdges,
      throwOnError,
      forceTarget,
    )
    if (!prepared) return false
    const warning = warningOptions(prepared)
    const upstream = action && upstreamRunDetails(prepared, sourceNodes, [requestedTargetId])
    const data = sourceNodes.find(item => item.id === requestedTargetId)?.data
    const label = data && (displayNodeLabel(data.label) || TYPE_LABEL[data.nodeType])
    let confirm: AskOpts | null = null
    if (action === 'retry' && data) {
      confirm = canvasNodeRetryConfirm(data.nodeType, label || '')
    } else if (action === 'regenerate' && data) {
      confirm = {
        title: label === TYPE_LABEL[data.nodeType] && MENU_LABEL[data.nodeType]
          ? `重新生成${MENU_LABEL[data.nodeType]}？`
          : `重新生成「${label}」？`,
        body: upstream ? '部分上游内容需要先生成，可能产生额外费用。' : '按当前设置重新生成，复用未变化的上游素材。生成可能产生费用。',
        okText: '重新生成',
      }
    } else if (upstream) {
      confirm = {
        title: `生成「${label || requestedTargetId}」？`,
        body: '部分上游内容需要先生成，可能产生额外费用。',
        okText: `生成 ${prepared.rerun_count} 个任务`,
      }
    }
    if (warning || confirm) {
      const confirmed = await ask.confirm({
        title: '出片前请核对分镜', okText: '仍按当前设置生成',
        ...confirm, ...warning,
        danger: Boolean(upstream || warning || confirm?.danger),
        content: upstream ? <>{warning?.content}{upstream}</> : warning?.content,
      })
      if (!confirmed) return false
    }
    return launchRun(prepared, all, throwOnError, forceTarget)
  }

  // 严格区分本次提交与刷新后接续的任务，旧节点的 run_state 里可能还存着上次的编号。
  async function waitForNodeTask(node: FlowNode, submitted: Promise<{ task: Task }> | string) {
    const nodeId = node.id
    const restoring = typeof submitted === 'string'
    const active = { projectId: id, nodeId, taskId: '', stopping: false, restoring, controller: new AbortController() }
    nodeTaskRef.current = active
    const { signal } = active.controller
    const current = () => !unmountedRef.current && canvasIdRef.current === id && nodeTaskRef.current === active
    let taskId = ''
    let lastProgress = 0
    let mismatch = false
    try {
      taskId = restoring ? submitted : (await submitted).task.id
      // 提交回执可能在切换画布后才到。只给原项目留编号，不覆盖之后提交的新任务。
      if (!current()) {
        if (!restoring && !readNodeTask(taskKey)) rememberNodeTask(taskKey, { nodeId, taskId })
        return false
      }
      if (restoring) {
        updateNode(nodeId, { status: 'running', run_state: { status: 'running', stage: '正在同步进度' } })
      } else {
        active.taskId = taskId
        rememberNodeTask(taskKey, { nodeId, taskId })
        if (node.data.workspace_id) toast.push('已开始重新生成，完成后画布会自动刷新')
      }
      await waitForTask(taskId, (result) => {
        if (restoring && !active.taskId) {
          if (result.id !== taskId || !matchesNodeTask(result, id, node.data)) {
            mismatch = true
            active.controller.abort()
            return
          }
          active.taskId = taskId
        }
        if (!current() || result.status === 'canceled') {
          active.controller.abort()
          return
        }
        const status = workspaceRunStatus(result.status, 'queued') || result.status
        lastProgress = Number(result.progress) || 0
        updateNode(nodeId, {
          status,
          run_state: { status, task_id: taskId, progress: lastProgress, stage: result.stage, error: result.error },
        })
      }, signal, () => {
        if (current()) updateNode(nodeId, {
          status: 'running',
          run_state: { status: 'running', task_id: active.taskId || null, progress: lastProgress, stage: '进度中断，正在重连' },
        })
      })
      return current()
    } catch (error) {
      if (!current()) return false
      if (mismatch || (taskId && error instanceof ApiError)) {
        updateNode(nodeId, { status: node.data.status, run_state: node.data.run_state })
        toast.warn('无法核对原任务，请到任务中心查看进度，避免重复生成')
        return false
      }
      if (!signal.aborted) throw error
      updateNode(nodeId, { status: 'canceled', run_state: { status: 'canceled', task_id: active.taskId } })
      toast.push('已停止生成')
      return false
    } finally {
      if (current() && taskId && readNodeTask(taskKey)?.taskId === taskId) rememberNodeTask(taskKey, null)
      if (nodeTaskRef.current === active) nodeTaskRef.current = null
    }
  }

  async function followNodeTask(node: FlowNode, submitted: Promise<{ task: Task }> | string) {
    if (!await waitForNodeTask(node, submitted)) return
    // 任务本身已成功，刷新画面失败不应把节点标为生成失败。
    try {
      if (node.data.workspace_id) {
        await loadCanvas(true)
        if (!unmountedRef.current) toast.ok('工作台视频已更新')
      } else {
        await refreshGeneratedAsset(node)
      }
    } catch {
      if (!unmountedRef.current) toast.warn('生成已完成，画面暂时无法刷新。请稍后查看工作台，无需重新生成')
    }
  }

  useEffect(() => {
    if (!taskKey || restoredTaskKey.current === taskKey || !loaded || presence.mode !== 'owner' ||
      running || activeRunId || startingRunRef.current) return
    restoredTaskKey.current = taskKey
    const saved = readNodeTask(taskKey)
    if (!saved) return
    const node = liveGraphRef.current.nodes.find(item => item.id === saved.nodeId)
    if (!node || !(node.data.project_asset_id || node.data.workspace_id)) {
      rememberNodeTask(taskKey, null)
      return
    }
    startingRunRef.current = true
    setRunning(true)
    void followNodeTask(node, saved.taskId).catch(error => {
      if (unmountedRef.current) return
      updateNode(node.id, { status: 'failed', run_state: {
        status: 'failed', task_id: saved.taskId, error: (error as Error).message,
      } })
      toast.err(explainFailure(error).text)
    }).finally(() => {
      startingRunRef.current = false
      setRunning(false)
    })
  }, [taskKey, loaded, presence.mode, running, activeRunId])

  async function refreshGeneratedAsset(node: FlowNode) {
    const owner = String(node.data.asset_project_id || id)
    const [list, pool] = await Promise.all([
      get<ListOut<ProjectAsset>>(`/projects/${owner}/assets`),
      get<ListOut<Asset>>('/assets', { project_id: owner, limit: 200 }).catch(() => null),
    ])
    if (unmountedRef.current || canvasIdRef.current !== id) return
    const live = liveGraphRef.current.nodes.find(item => item.id === node.id)
    if (!live || live.data.project_asset_id !== node.data.project_asset_id) return
    const result = list.items.find(item => item.id === live.data.project_asset_id)
    if (!result?.image_url || result.status === 'failed') {
      toast.warn('生成任务已结束，尚未拿到新图，请到任务中心查看结果')
      return
    }
    mergeAssetPool(pool?.items || [])
    if (live.data.asset_url !== node.data.asset_url && live.data.asset_url !== result.image_url) {
      toast.warn('生成已完成，保留你刚替换的素材图。新图可在工坊中查看')
      return
    }
    const edited = node.data.prompt !== live.data.prompt || node.data.description !== live.data.description
    const asset = edited ? { ...result, status: 'pending' } : result
    applyWorkshopAssetOutsideHistory(node.id, asset, true)
    if (owner === id) setProjectAssets(current => current.map(item => item.id !== asset.id ? item : {
      ...item, image_url: asset.image_url, asset_id: asset.asset_id, ref_urls: asset.ref_urls, status: asset.status,
    }))
    toast.ok(edited ? '新图已显示，保留了生成期间编辑的文案' : '项目素材已更新，工作台同步可见')
  }

  async function requestNodeGeneration(nodeId: string, action: NodeRunAction = 'generate') {
    if (canvasReadOnlyRef.current) return notifyReadOnly()
    const node = nodes.find((item) => item.id === nodeId)
    if (
      !node ||
      !['image_generation', 'video_generation', 'audio_generation', 'comfyui', 'project_asset'].includes(
        node.data.nodeType,
      )
    ) {
      toast.warn('当前节点不能直接生成')
      return
    }
    if (previewing || running || startingRunRef.current) {
      toast.warn('已有生成任务正在进行')
      return
    }
    if (node.data.nodeType === 'project_asset') {
      const assetId = String(node.data.project_asset_id || '')
      if (!assetId) {
        toast.warn('请先选择项目素材')
        return
      }
      startingRunRef.current = true
      try {
        // 素材角标和编辑器共用确认流程，避免直接替换已有的素材图。
        const confirm = action === 'retry'
          ? canvasNodeRetryConfirm(node.data.nodeType, node.data.label || '素材')
          : action === 'regenerate' ? {
              title: `重新生成「${node.data.label || '素材'}」的图片？`,
              body: (node.data.asset_stale ? `${node.data.asset_stale}。` : '') +
                '新图会替换画布和工作台里的当前素材图，生成可能产生费用。',
              okText: '重新生成',
              danger: true,
            } : null
        if (confirm && !await ask.confirm(confirm)) return
        if (!await flushProjectAsset(nodeId)) return
        if (unmountedRef.current || canvasIdRef.current !== id || canvasReadOnlyRef.current) return
        const query = new URLSearchParams()
        if (node.data.model_str) query.set('model_str', node.data.model_str)
        query.set('size', String(node.data.params?.size || '2K'))
        query.set('ratio', String(node.data.params?.ratio || '16:9'))
        setRunning(true)
        updateNode(nodeId, { status: 'running', run_state: { status: 'running', progress: 0 } })
        const submitted = post<{ task: Task }>(
          `/projects/${String(node.data.asset_project_id || id)}/assets/${assetId}/generate?${query}`, {},
        )
        await followNodeTask(node, submitted)
      } catch (error) {
        updateNode(nodeId, { status: 'failed', run_state: { status: 'failed', error: (error as Error).message } })
        toast.err(explainFailure(error).text)
      } finally {
        startingRunRef.current = false
        setRunning(false)
      }
      return
    }
    if (node.data.workspace_id) {
      const episodeId = String(node.data.workspace_episode_id || '')
      const fragmentIds = Array.isArray(node.data.workspace_fragment_ids)
        ? node.data.workspace_fragment_ids.map(String).filter(Boolean)
        : []
      if (!episodeId || !fragmentIds.length) {
        toast.warn('同步数据不完整，请刷新画布后重试')
        return
      }
      const label = node.data.label || '工作台视频'
      const patchWorkspaceNode = (patch: Partial<FlowData>) => {
        setNodes((current) =>
          current.map((item) =>
            item.id === nodeId
              ? {
                  ...item,
                  data: {
                    ...item.data,
                    ...patch,
                    run_state: {
                      ...item.data.run_state,
                      ...(patch.run_state || {}),
                    },
                  },
                }
              : item,
          ),
        )
      }
      startingRunRef.current = true
      try {
        const inputs = retryInputs()
        const confirmed = await ask.confirm({
          title: `重新生成「${label}」？`,
          /* 打磨 12：只出这一段。以前没带「连续生成」参数，后端按老规矩会接着把后面接这段尾帧的片段也一起出（多花云机时间、事先没说） */
          body: '只重出这一段，旧片保留到新片完成。上一段还没出片时，本段会独立开场。' +
            '后续同场或使用本段尾帧的成片可能过期，需要时可单独重出。费用按所选模型或云机用量计算。',
          okText: '重新生成',
          danger: true,
        })
        if (!confirmed || await saveRetryInputs(inputs) === null) return
        const currentNode = liveGraphRef.current.nodes.find((item) => item.id === nodeId)
        if (!currentNode) return
        setRunning(true)
        patchWorkspaceNode({
          status: 'running',
          run_state: { status: 'running', run_id: null, task_id: null, progress: 0, stage: null, error: null },
        })
        const submitted = post<{ task: Task }>(
          `/projects/${id}/episodes/${episodeId}/render`,
          {
            fragment_ids: fragmentIds,
            // 工作台已有可用成片时，补缺模式会直接跳过。明确重出仍保留旧片供预览。
            reset: true,
            mode: 'video',
            /* 和工作台时间轴同口径：上一段没出好时这一段单独起步；不连带出后面的段 */
            follow_chain: false,
            allow_independent_start: true,
            model_str: currentNode.data.model_str || undefined,
            resolution: String(currentNode.data.params?.resolution || '720p'),
            ratio: String(currentNode.data.params?.ratio || '9:16'),
          },
        )
        await followNodeTask(currentNode, submitted)
      } catch (error) {
        patchWorkspaceNode({
          status: 'failed',
          run_state: {
            status: 'failed',
            progress: 0,
            error: (error as Error).message,
          },
        })
        /* 打磨16：报错多是英文原文，换成人话（原文留在节点的失败卡片悬停提示里） */
        toast.err(explainFailure(error).text)
      } finally {
        startingRunRef.current = false
        setRunning(false)
      }
      return
    }
    await preparePreview(false, nodeId, nodes, edges, false, action)
  }

  async function launchRun(
    prepared: RunPreview,
    all: boolean,
    throwOnError = false,
    forceTarget = false,
    batchTargetIds: string[] = [],
    sequential = false,
  ) {
    if (!prepared || running || startingRunRef.current || unmountedRef.current) return false
    if (!previewIsCurrent(prepared)) {
      setRunPreview(null)
      toast.warn(STALE_PREVIEW)
      if (throwOnError) throw new Error(STALE_PREVIEW)
      return false
    }
    if (canvasReadOnlyRef.current) {
      notifyReadOnly()
      return false
    }
    startingRunRef.current = true
    const batch = batchTargetIds.length > 0
    if (!batch) selectNode(prepared.target_node_id)
    setRunning(true)
    try {
      const out = await post<{ run: CanvasRun; deduplicated?: boolean }>(`/projects/${id}/canvas/runs`, {
        target_node_id: prepared.target_node_id,
        ...(batch ? { target_node_ids: batchTargetIds } : {}),
        ...(sequential ? { sequential: true } : {}),
        revision: prepared.revision,
        confirmed: true,
        all,
        force_target: forceTarget,
      })
      setRecoveringRunId(RUN_ACTIVE.has(out.run.status) ? out.run.id : '')
      setRun(out.run)
      const runNodes = new Map(
        (out.run.nodes || []).map((node) => [node.node_id, node]),
      )
      setNodes((current) =>
        current.map((node) => {
          const nodeRun = runNodes.get(node.id)
          if (!nodeRun) return node
          return {
            ...node,
            data: {
              ...node.data,
              status: nodeRun.status,
              run_state: {
                ...node.data.run_state,
                run_id: out.run.id,
                status: nodeRun.status,
                task_id: nodeRun.task_id,
                progress: Number(nodeRun.result?.progress) || 0,
                error: nodeRun.error,
                blocking_reason: nodeRun.blocking_reason,
              },
            },
          }
        }),
      )
      const active = RUN_ACTIVE.has(out.run.status)
      if (!active) setRunning(false)
      if (active) {
        if (batch && out.deduplicated) toast.warn('已有画布生成在运行，已接续它；这次批量生成没有启动')
        else if (out.run.summary?.sequential) toast.push(`已开始逐镜生成，共 ${batchTargetIds.length} 镜，失败即停`)
        else toast.push(batch ? `已开始批量生成 ${batchTargetIds.length} 个节点` : '已开始生成')
      } else if (out.run.status === 'failed' || out.run.status === 'blocked') {
        const failedNode = (out.run.nodes || []).find((node) =>
          ['failed', 'blocked'].includes(node.status),
        )
        toast.err(failedNode?.error || '生成失败，请检查节点设置后重试')
      } else if (
        (out.run.summary?.rerun_count || 0) === 0 &&
        (out.run.summary?.reuse_count || 0) > 0
      ) {
        toast.ok('内容已是最新，已复用现有结果')
      } else if (['succeeded', 'reused'].includes(out.run.status)) {
        toast.ok('生成完成')
      } else if (out.run.status === 'canceled') {
        toast.push('生成已取消')
      }
      return true
    } catch (error) {
      setRecoveringRunId('')
      setRunning(false)
      toast.err(explainFailure(error).text)
      if (throwOnError) throw error
      return false
    } finally {
      startingRunRef.current = false
    }
  }

  async function retryFailedRun() {
    if (!run?.id || retryDisabled || startingRunRef.current) return
    if (canvasReadOnlyRef.current) {
      notifyReadOnly()
      return
    }
    /* G2（11-25）：花钱的失败项重试前先确认一次，写明其中几个出图、几个出视频；全是不花钱的就不弹。
       按最新画布数（已经删掉的节点后端会跳过，不算进去），类型以画布上现在的为准 */
    const inputs = retryInputs()
    const live = new Map(liveGraphRef.current.nodes.map(node => [node.id, node.data]))
    const failed = (run.nodes || []).filter(node =>
      ['failed', 'blocked'].includes(node.status) || (interruptedSequence && node.status === 'canceled'))
    const remaining = interruptedSequence ? (run.target_node_ids || []).filter(key => failed.some(node => node.node_id === key)) : []
    if (interruptedSequence && (!remaining.length || remaining.some(key => live.get(key)?.nodeType !== 'video_generation'))) {
      toast.warn('原来的逐镜生成目标已变化，请重新选择要生成的镜头')
      return
    }
    const retryTypes = failed.filter(node => live.has(node.node_id)).map(node => live.get(node.node_id)?.nodeType || node.node_type)
    const retryConfirm = canvasRunRetryConfirm(retryTypes, remaining.map(key => live.get(key)?.label || key))
    if (retryConfirm) {
      if (!(await ask.confirm(retryConfirm))) return
      if (running || startingRunRef.current || canvasReadOnlyRef.current) return
    }
    startingRunRef.current = true
    try {
      const revision = await saveRetryInputs(inputs)
      if (revision === null) return
      setRunning(true)
      const out = await post<{
        run: CanvasRun
        deduplicated?: boolean
        skipped?: Array<{ node_id: string; label?: string; reason: string }>
      }>(`/projects/${id}/canvas/runs/${run.id}/retry-failed`, { revision })
      const active = RUN_ACTIVE.has(out.run.status)
      setRun(out.run)
      setRecoveringRunId(active ? out.run.id : '')
      setRunning(active)
      const skipped = out.skipped || []
      if (out.deduplicated) toast.ok('已接续正在运行的画布任务')
      else if (skipped.length) {
        const names = skipped.slice(0, 3).map((item) => `「${item.label || item.node_id}」${item.reason}`).join('；')
        toast.warn(`已按画布最新内容重试；${skipped.length} 个节点没重试：${names}${skipped.length > 3 ? ' 等' : ''}`)
      } else if (remaining.length) toast.push(`已从「${live.get(remaining[0])?.label || remaining[0]}」继续逐镜生成`)
      else toast.push('已按画布最新内容重试失败项（没变的结果直接复用）')
    } catch (error) {
      setRunning(false)
      toast.err(`重试失败：${explainFailure(error).text}`)
    } finally {
      startingRunRef.current = false
    }
  }

  /** 批量生成默认并行，纯视频多选可在确认时改为逐镜生成。 */
  async function batchGenerateSelected() {
    /* 连点：第一次还在预览 / 等确认时，后面的点击直接忽略 */
    if (batchBusyRef.current) return
    if (canvasReadOnlyRef.current) {
      notifyReadOnly()
      return
    }
    batchBusyRef.current = true
    try {
      await batchGenerateSelectedOnce()
    } finally {
      batchBusyRef.current = false
    }
  }

  async function batchGenerateSelectedOnce() {
    const pickedTargets = batchTargetIds
    if (!pickedTargets.length) {
      toast.warn('选中的节点里没有可生成的图像、视频、音频或 ComfyUI 节点')
      return
    }
    if (pickedTargets.length > BATCH_RUN_LIMIT) {
      toast.warn(`一次最多批量生成 ${BATCH_RUN_LIMIT} 个节点，请少选一些`)
      return
    }
    if (previewing || running || startingRunRef.current) {
      toast.warn('已有生成任务正在进行，可以先点「停止」')
      return
    }
    /* 某个节点还缺源视频等：只跳过它，其它照常生成（确认框里写明跳过了几个） */
    const invalidReasons: string[] = []
    const valid = pickedTargets.filter((targetId) => {
      const sourceVideoError = v2vSourceValidationError(nodes, edges, targetId, comfyWorkflows, false)
      if (sourceVideoError) invalidReasons.push(sourceVideoError)
      return !sourceVideoError
    })
    if (!valid.length) {
      toast.err(invalidReasons[0] || '选中的节点都还不能生成')
      return
    }
    const videos = valid.map(key => nodeById.get(key)!).filter(node => node.data.nodeType === 'video_generation')
    const ordered = !invalidReasons.length && videos.length > 1 && videos.length === valid.length ? batchVideoOrder(videos) : []
    const targets = ordered.length ? ordered.map(node => node.id) : valid
    const prepared = await requestRunPreview(false, targets[0], nodes, edges, false, false, targets)
    if (!prepared) return
    /* 后端没重启时不认 target_node_ids，只会预览第一个：直接拦下，免得跑错 */
    if ((prepared.target_node_ids || []).length !== targets.length) {
      toast.err('后端还不支持批量生成，请先重启后端再试')
      return
    }
    if (targets.some((target, index) => prepared.target_node_ids?.[index] !== target)) {
      toast.warn(STALE_PREVIEW)
      return
    }
    const skipped = selectedNodeIds.length - pickedTargets.length
    const warning = warningOptions(prepared)
    const upstream = upstreamRunDetails(prepared, nodes, targets)
    const canSequence = ordered.length > 1 && prepared.sequential_supported
    let sequential = false
    const confirmed = await ask.confirm({
      title: `批量生成 ${targets.length} 个节点？`,
      ...warning,
      danger: Boolean(upstream || warning),
      body:
        (upstream ? '部分上游内容需要先生成，可能产生额外费用。' :
          `新提交 ${prepared.rerun_count} 个任务，复用 ${prepared.reuse_count} 个。` + (prepared.rerun_count ? '生成可能产生费用。' : '')) +
        (prepared.rerun_count ? '默认最多同时跑 2 个，失败只影响下游。中途可点「停止」。' : '') +
        (skipped > 0 ? `另有 ${skipped} 个选中的节点（文本、素材、分组、工作台同步来的片段等）不参与批量生成。` : '') +
        (invalidReasons.length ? `${invalidReasons.length} 个节点还不能生成、先跳过（${invalidReasons[0]}）。` : ''),
      content: canSequence || prepared.sequence_error || upstream ? <>
        {warning?.content}
        {canSequence ? <label className="sf-batch-sequence">
          <input type="checkbox" onChange={e => { sequential = e.currentTarget.checked }} />
          <strong>逐镜生成，失败即停</strong>
          <span>{ordered.map(node => displayNodeLabel(node.data.label) || node.id).join(' → ')}</span>
          <small>每次只跑一个任务，修好后可从失败处继续。</small>
        </label> : prepared.sequence_error ? <div className="sf-run-ref-warning">无法逐镜生成，{prepared.sequence_error}</div> : null}
        {upstream}
      </> : warning?.content,
      okText: !prepared.rerun_count ? '复用已有结果' :
        upstream || prepared.rerun_count !== targets.length ? `生成 ${prepared.rerun_count} 个任务` : `生成 ${targets.length} 个`,
    })
    if (!confirmed) return
    await launchRun(prepared, false, false, false, targets, sequential)
  }

  /** 多选浮条「停止」：取消当前画布运行（已提交的任务一起取消，已生成的结果保留） */
  async function stopActiveRun() {
    if (stopBusyRef.current) return
    /* 刚刷新页面、第一次轮询还没回来时 run 为空，用恢复中的运行 ID */
    const runId = activeRunId
    if (!runId) {
      toast.warn(running ? '素材出图 / 工作台出片请在对应节点上取消' : '当前没有进行中的画布生成')
      return
    }
    stopBusyRef.current = true
    try {
      const yes = await ask.confirm({
        title: '停止当前生成？',
        body: '会取消这次运行里还没完成的节点（已提交的任务一起取消），已经生成好的结果保留。',
        okText: '停止',
      })
      if (!yes) return
      await cancelCanvasRun(runId)
    } finally {
      stopBusyRef.current = false
    }
  }

  async function cancelCanvasRun(runId: string) {
    if (canceledRunIdsRef.current.has(runId)) return
    canceledRunIdsRef.current.add(runId)
    try {
      const out = await post<{ run: CanvasRun }>(`/projects/${id}/canvas/runs/${runId}/cancel`)
      setRun(out.run)
      setRecoveringRunId('')
      setRunning(false)
      setNodes((current) =>
        current.map((item) => {
          const state = item.data.run_state
          if (state?.run_id !== runId || !RUN_ACTIVE.has(item.data.status || state?.status || '')) return item
          return {
            ...item,
            data: { ...item.data, status: 'canceled', run_state: { ...state, status: 'canceled', error: '生成已取消' } },
          }
        }),
      )
      toast.push(out.run.status === 'canceled' ? '已停止生成' : '这次生成已经结束，不用停止')
    } catch (error) {
      canceledRunIdsRef.current.delete(runId)
      toast.err((error as Error).message)
    }
  }

  async function cancelNodeGeneration(nodeId: string) {
    const node = nodes.find((item) => item.id === nodeId)
    if (node?.data.nodeType === 'project_asset' || node?.data.workspace_id) {
      const active = nodeTaskRef.current
      if (!active || active.projectId !== id || active.nodeId !== nodeId) {
        toast.warn('请到任务中心查看并停止这次生成')
        return
      }
      if (!active.taskId) {
        toast.warn(active.restoring ? '正在核对原任务，请稍后再停止' : '任务正在提交，请稍后再停止')
        return
      }
      if (active.stopping || active.controller.signal.aborted) return
      active.stopping = true
      try {
        const { task } = await post<{ task: Task }>(`/tasks/${active.taskId}/cancel`)
        if (task.id === active.taskId && task.status === 'canceled') active.controller.abort()
      } catch (error) {
        if (nodeTaskRef.current === active && canvasIdRef.current === id) toast.err((error as Error).message)
      } finally {
        active.stopping = false
      }
      return
    }
    const runId =
      runNodeById.get(nodeId)?.run_id || node?.data.run_state?.run_id
    if (!runId) {
      if (node && RUN_ACTIVE.has(node.data.status || node.data.run_state?.status || '')) {
        updateNode(nodeId, {
          status: 'idle',
          run_state: {
            ...node.data.run_state,
            status: 'idle',
            progress: 0,
            stage: null,
          },
        })
      }
      toast.warn('这个节点当前没有进行中的生成任务')
      return
    }
    /* 批量生成是一次运行：取消一个节点会停掉整批，先说清楚 */
    if (run && run.id === runId && (run.target_node_ids || []).length > 1) {
      const yes = await ask.confirm({
        title: '停止整批生成？',
        body: `这个节点属于一次批量生成（${(run.target_node_ids || []).length} 个节点），取消会停止整批里还没完成的节点，已生成的结果保留。`,
        okText: '停止整批',
      })
      if (!yes) return
    }
    await cancelCanvasRun(runId)
  }

  async function captureVideoFrame(
    videoNodeId: string,
    sourceUrl: string,
    timeSec: number,
  ) {
    const label = '截帧 ' + formatFrameTime(timeSec)
    const asset = await frameAsset(sourceUrl, timeSec, label)
    if (asset.type !== 'image' || !asset.url) {
      throw new Error('截帧素材保存失败')
    }
    const videoNode = liveGraphRef.current.nodes.find((node) => node.id === videoNodeId)
    if (!videoNode || canvasIdRef.current !== id || unmountedRef.current || canvasReadOnlyRef.current) {
      throw new Error('画布或原视频已变更，截帧已保存在原项目')
    }
    const imageNodeId = `image-${createId().slice(0, 8)}`
    const ratio =
      asset.width && asset.height
        ? `${asset.width}:${asset.height}`
        : String(videoNode.data.params?.ratio || '9:16')
    const imageNode: FlowNode = {
      id: imageNodeId,
      type: 'canvasNode',
      position: videoNode.position,
      data: {
        ...initialNodeData('image_generation'),
        nodeType: 'image_generation',
        label,
        params: { ratio, size: '原帧' },
        status: 'succeeded',
        asset_id: asset.id,
        asset_url: asset.url,
        run_state: {
          status: 'succeeded',
          asset_ids: [asset.id],
          result_version: asset.id,
          stage: '视频截帧',
        },
        previewUrl: asset.url,
      },
      selected: true,
      zIndex: 1,
    }
    const size = estimatedSize(imageNode)
    imageNode.position = toolbarResultSpot(videoNode, size.width, size.height)
    settleHistory()
    setAssets((current) =>
      current.some((item) => item.id === asset.id) ? current : [...current, asset],
    )
    setNodes((current) => [
      ...current.map((node) => (node.selected ? { ...node, selected: false } : node)),
      imageNode,
    ])
    setEdges((current) => [
      ...current.map((edge) => (edge.selected ? { ...edge, selected: false } : edge)),
      {
        id: `e-${createId().slice(0, 8)}`,
        source: videoNode.id,
        target: imageNodeId,
        sourceHandle: 'out',
        targetHandle: 'in',
        type: 'default',
        data: { role: null },
        style: { stroke: '#596576', strokeWidth: 1.35 },
      },
    ])
    setSelectedId(imageNodeId)
    positionCanvasNode(imageNodeId)
  }

  function createStoryboard(drafts: StoryboardNode[]) {
    if (!selected || selected.id !== storyboardId || canvasReadOnlyRef.current || !drafts.length) return
    const created: FlowNode[] = drafts.map(({ data }) => ({
      id: 'video-' + createId().slice(0, 8), type: 'canvasNode', selected: true, zIndex: 1,
      position: selected.position,
      data: { ...data, nodeType: 'video_generation', status: 'idle' },
    }))
    // 连戏检查和顺序预演按列读。先填满一列，再向右换列。
    const size = estimatedSize(created[0])
    const rows = Math.max(1, Math.round(Math.sqrt(created.length * size.width / size.height / 1.6)))
    const stepX = size.width + 80
    const stepY = size.height + CAPTION_SAFE_GAP
    const start = findFreeSpot(selected.position.x + estimatedSize(selected).width + 140, selected.position.y,
      Math.ceil(created.length / rows) * stepX - 80, rows * stepY - CAPTION_SAFE_GAP, nodes)
    created.forEach((node, i) => {
      node.position = { x: start.x + Math.floor(i / rows) * stepX, y: start.y + i % rows * stepY }
    })
    const links = drafts.flatMap((draft, i) => draft.inputs.map(source => toFlowEdge({
      id: 'e-' + createId().slice(0, 8), source, target: created[i].id, role: 'reference',
    })))
    settleHistory()
    setNodes(current => [...current.map(n => n.selected ? { ...n, selected: false } : n), ...created])
    if (links.length) setEdges(current => [...current, ...links])
    setStoryboardId(null)
    selectCanvasNodes(created.map(n => n.id))
    if (created.length === 1) positionCanvasNode(created[0].id)
    else window.requestAnimationFrame(() => flowRef.current?.fitView({ nodes: created, padding: 0.16, maxZoom: 1 }))
    toast.ok('已创建 ' + created.length + ' 个视频节点，Ctrl+Z 可一次撤销')
  }

  function createNextShot(shot: CanvasAgentWorkflowShot, referenceIds: string[], linkTail: boolean, voiceId?: string) {
    if (!selected || selected.id !== nextShot?.id || canvasReadOnlyRef.current) return
    const { model_str, workflow_id, execution_engine, connection_pool, scope, params } = selected.data
    const prompt = workflowVideoPrompt(shot)
    const node: FlowNode = {
      id: 'video-' + createId().slice(0, 8), type: 'canvasNode', selected: true, zIndex: 1,
      position: selected.position,
      data: {
        nodeType: 'video_generation', status: 'idle', label: shot.label,
        prompt, source_prompt: prompt, optimization_status: 'edited',
        model_str, workflow_id, execution_engine, connection_pool, scope,
        params: {
          ratio: params?.ratio || '9:16', resolution: params?.resolution || '720p', duration: shot.duration,
          generate_audio: shot.dialogue ? true : params?.generate_audio,
          reference_scope: 'direct', ...workflowShotParams(shot),
        },
      },
    }
    const size = estimatedSize(node)
    node.position = findFreeSpot(selected.position.x + estimatedSize(selected).width + 140,
      selected.position.y, size.width, size.height, nodes)
    const inputs = linkTail ? [...referenceIds, selected.id] : referenceIds
    const links = inputs.map(source => toFlowEdge({
      id: 'e-' + createId().slice(0, 8), source, target: node.id,
      role: source === selected.id ? 'tail_frame' : 'reference',
    }))
    if (voiceId && shot.speaker) links.push(toFlowEdge({
      id: 'e-' + createId().slice(0, 8), source: voiceId, target: node.id, role: 'voice_reference', voice_actor: shot.speaker,
    }))
    settleHistory()
    setNodes(current => [...current.map(n => n.selected ? { ...n, selected: false } : n), node])
    setEdges(current => [...current.map(e => e.selected ? { ...e, selected: false } : e), ...links])
    setNextShot(null)
    setSelectedId(node.id)
    positionCanvasNode(node.id)
  }

  async function startNextShot(frameNodeId: string) {
    const frame = nodeById.get(frameNodeId)
    if (!frame) return

    const nextShot = await addNode('video_generation', {
      x: frame.position.x + 520,
      y: frame.position.y,
    })
    if (!nextShot) return

    const [width, height] = String(frame.data.params?.ratio || '').split(':').map(Number)
    const ratio = closestCanvasAspectRatio(width, height)
    if (ratio) updateNode(nextShot.id, { params: { ...nextShot.data.params, ratio } })
    connectNodes(frame, nextShot, 'first_frame')
    window.requestAnimationFrame(() => focusCanvasNode(nextShot.id))
  }

  function settleHistory() {
    if (historyTimer.current) {
      window.clearTimeout(historyTimer.current)
      historyTimer.current = null
    }
    const base = historyBaseRef.current
    historyBaseRef.current = null
    if (!base || base.snapshot === historySnapshotRef.current?.snapshot) return
    const past = [...historyRef.current.past, base].slice(-HISTORY_LIMIT)
    historyRef.current = { past, future: [] }
    setHistoryCounts({ undo: past.length, redo: 0 })
  }

  function restoreSnapshot(value: string, edits?: HistoryPoint['assetEdits']) {
    const graph = JSON.parse(value) as {
      nodes: CanvasGraphNode[]
      edges: CanvasGraphEdge[]
    }
    const assetsById = new Map(assets.map((asset) => [asset.id, asset]))
    /* 打磨 12：撤销历史里没有运行状态，按 id 带回当前的（删掉的节点用最后记着的），生成结果和失败提示不丢 */
    const liveById = new Map(nodes.map((node) => [node.id, node]))
    const nextNodes = graph.nodes.map((node) => {
      const live = liveById.get(node.id)?.data
      const runtime = live
        ? { status: live.status, run_state: live.run_state, last_failure: live.last_failure }
        : runtimeStateRef.current.get(node.id)
      if (!runtime || (runtime.status === undefined && !runtime.run_state && !runtime.last_failure)) return toFlowNode(node, assetsById)
      return toFlowNode({
        ...node,
        data: {
          ...node.data,
          status: runtime.status,
          run_state: runtime.run_state,
          ...(runtime.last_failure ? { last_failure: runtime.last_failure } : {}),
        } as CanvasGraphNode['data'],
      }, assetsById)
    })
    const keepSelection = new Set(selectedNodeIds)
    /*
     * C2（11-25）：素材节点的图片 / 配音存在所属工坊里，替换它们不进撤销历史。撤销 / 重做只还原画布上的其他改动，
     * 这些字段保留当前值（以前会把旧图悄悄写回工坊，和工坊里看到的对不上）。
     */
    const currentById = new Map(nodes.map((node) => [node.id, node]))
    let keptMedia = 0
    nextNodes.forEach((node, index) => {
      const assetId = String(node.data.project_asset_id || '')
      if (node.data.nodeType !== 'project_asset' || !assetId) return
      const before = currentById.get(node.id)
      if (!before || String(before.data.project_asset_id || '') !== assetId) return
      const previous = assetEdits.current.get(node.id)
      const restored = edits?.get(node.id)
      if (restored) {
        const changes: ProjectAssetSavePatch = {}
        if (restored.name !== previous?.name) changes.name = node.data.label || ''
        if (restored.description !== previous?.description) changes.description = String(node.data.description || '')
        // 自动稿用空串解除自定义覆盖，让后端根据最新画面设定和风格重建。
        if (restored.prompt !== previous?.prompt) changes.prompt = restored.customized === false ? '' : node.data.prompt || ''
        assetEdits.current.set(node.id, restored)
        if (Object.keys(changes).length) queueProjectAssetSave(node.id, changes)
      }
      if (
        String(before.data.asset_url || '') !== String(node.data.asset_url || '') ||
        String(before.data.audio_url || '') !== String(node.data.audio_url || '')
      ) keptMedia += 1
      nextNodes[index] = {
        ...node,
        data: {
          ...node.data,
          asset_url: before.data.asset_url,
          previewUrl: before.data.previewUrl,
          ref_urls: before.data.ref_urls,
          asset_id: before.data.asset_id,
          audio_url: before.data.audio_url,
          audioUrl: before.data.audioUrl,
          voice_key: before.data.voice_key,
          audio_text: before.data.audio_text,
          asset_stale: before.data.asset_stale,
          prompt_customized: restored?.customized ?? before.data.prompt_customized,
          status: before.data.status,
        },
      }
    })
    if (keptMedia) toast.push('素材的图片 / 配音和工坊同步，不跟着撤销；要换旧图，请到工坊里重新选')
    applyingHistoryRef.current = true
    setNodes(
      nextNodes.map((node) =>
        keepSelection.has(node.id) ? { ...node, selected: true } : node,
      ),
    )
    setEdges(graph.edges.map(toFlowEdge))
    setAddMenu(null)
  }

  function undo() {
    settleHistory()
    const history = historyRef.current
    const previous = history.past.at(-1)
    if (!previous) return
    const past = history.past.slice(0, -1)
    const future = [...history.future, historyPoint(snapshot)].slice(-HISTORY_LIMIT)
    historyRef.current = { past, future }
    setHistoryCounts({ undo: past.length, redo: future.length })
    restoreSnapshot(previous.snapshot, previous.assetEdits)
  }

  function restoreLocalDraft() {
    if (!localDraft || !presenceRef.current.canSave() || localDraft.revision !== revisionRef.current ||
      snapshot !== savedSnapshot.current || conflictRef.current) return
    settleHistory()
    const past = [...historyRef.current.past, historyPoint(snapshot)].slice(-HISTORY_LIMIT)
    historyRef.current = { past, future: [] }
    setHistoryCounts({ undo: past.length, redo: 0 })
    restoreSnapshot(localDraft.snapshot)
    backedUp.current = localDraft
    setLocalDraft(null)
  }

  function redo() {
    settleHistory()
    const history = historyRef.current
    const next = history.future.at(-1)
    if (!next) return
    const future = history.future.slice(0, -1)
    const past = [...history.past, historyPoint(snapshot)].slice(-HISTORY_LIMIT)
    historyRef.current = { past, future }
    setHistoryCounts({ undo: past.length, redo: future.length })
    restoreSnapshot(next.snapshot, next.assetEdits)
  }

  useEffect(() => {
    function handleShortcut(event: KeyboardEvent) {
      /* 弹窗（素材库、合并视频、宫格裁剪等 Modal）开着时 Esc / 快捷键都归弹窗，画布不清选中 */
      if (expandedId || document.querySelector('.sf-workspace-prompt-mask, .sf-mask')) return
      const target = event.target as HTMLElement | null
      const editing = !!target?.closest(
        'input, textarea, select, [contenteditable]:not([contenteditable="false"])',
      )
      if (event.key === 'Escape') {
        if (nodeMenu) {
          setNodeMenu(null)
          return
        }
        if (immersiveCanvas) {
          setImmersiveCanvas(false)
          return
        }
        if (editing) {
          target?.blur()
        } else {
          clearSelection()
        }
        return
      }
      const modified = event.ctrlKey || event.metaKey
      const findNode = event.key === '/' && !modified || event.key.toLowerCase() === 'f' && modified
      const createNode = event.key === 'Tab' && !modified && target === document.body &&
        loadedRef.current && !canvasReadOnlyRef.current && !nodeMenu && !canvasMenu
      if ((findNode || createNode) && !editing && !event.isComposing && !event.shiftKey &&
        !event.altKey && !immersiveCanvas &&
        !document.querySelector('[role="dialog"],[aria-modal="true"]')) {
        event.preventDefault()
        if (createNode) {
          const shelf = stageRef.current?.parentElement?.querySelector<HTMLInputElement>('.sf-node-shelf input')
          if (shelf) shelf.select()
          else stageRef.current?.querySelector<HTMLButtonElement>('.sh-add-btn')?.click()
          return
        }
        if (singleSidebar) setAgentOpen(false)
        setAddPinned(false)
        setNodeRailOpen(true)
        setNodeRailFilter(current => current === 'related' ? 'all' : current)
        window.requestAnimationFrame(() => {
          stageRef.current?.parentElement?.querySelector<HTMLInputElement>('.sf-canvas-rail-search input')?.select()
        })
        return
      }
      /* C3：只读时只留看图类按键（F / M / . / B / ?），会改画布的按键拦下并说明原因 */
      if (canvasReadOnlyRef.current) {
        const roKey = event.key.toLowerCase()
        const roModifier = event.metaKey || event.ctrlKey
        if (roModifier && !event.altKey && roKey === 's') {
          event.preventDefault()
          notifyReadOnlyRef.current()
          return
        }
        if (editing || document.querySelector('[role="dialog"],[aria-modal="true"]')) return
        if (isShortcutHelpKey(event)) {
          event.preventDefault()
          setShortcutHelpOpen(true)
          return
        }
        if (!roModifier && !event.altKey && ['f', 'm', '.', 'b'].includes(roKey)) {
          /* 落到下面照常处理 */
        } else {
          if ((roModifier && ['z', 'y', 'd', 'g', 'x', 'v', 'backspace'].includes(roKey)) || roKey === 'delete' || roKey === 'backspace') {
            event.preventDefault()
            notifyReadOnlyRef.current()
          }
          return
        }
      }
      /* Ctrl+S：画布是自动保存的，拦下浏览器的「网页另存为」，顺手立刻存一次；
         Ctrl+D 在输入框里也拦下（否则弹「添加书签」） */
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 's') {
        event.preventDefault()
        if (event.repeat) return
        void flushCanvas().then(saved => { if (saved) toast.ok('画布已保存') })
        return
      }
      if ((event.metaKey || event.ctrlKey) && editing && event.key.toLowerCase() === 'd') {
        event.preventDefault()
        return
      }
      if (editing || event.isComposing || document.querySelector('[role="dialog"],[aria-modal="true"]')) return
      if (event.altKey) {
        if (event.shiftKey && !event.ctrlKey && !event.metaKey && event.code === 'KeyF') {
          event.preventDefault()
          if (!event.repeat && nodes.length) tidyCanvas(true)
        }
        return
      }
      if (isShortcutHelpKey(event)) {
        event.preventDefault()
        setShortcutHelpOpen(true)
        return
      }
      const modifier = event.metaKey || event.ctrlKey
      const key = event.key.toLowerCase()
      const shortcutNodeId = nodeMenu?.nodeId || selectedId
      if (modifier && key === 'a') {
        event.preventDefault()
        setSelectedNodeIds(nodes.map((node) => node.id))
        setEdges((current) => current.map((edge) => edge.selected ? { ...edge, selected: false } : edge))
        setNodeMenu(null)
        return
      }
      if (modifier && key === 'z') {
        event.preventDefault()
        if (event.shiftKey) redo()
        else undo()
        return
      }
      if (modifier && key === 'y') {
        event.preventDefault()
        redo()
        return
      }
      if (modifier && key === 'd') {
        /* 没选中节点也拦下，不然浏览器会弹「添加书签」 */
        event.preventDefault()
        if (!event.repeat) duplicateSelected(shortcutNodeId)
        return
      }
      if (modifier && key === 'g') {
        event.preventDefault()
        if (event.repeat) return
        if (event.shiftKey) {
          const group = nodeMenuNode || selected
          if (group?.data.nodeType === 'group' && group.data.group_member_ids?.length) ungroupNode(group)
          else toast.push('请先选中要解除的分组框')
        } else if (canGroupSelection) groupSelection()
        else toast.push('请先选中两个或更多节点，不含分组框')
        return
      }
      if (modifier && key === 'c') {
        if (!shortcutNodeId) return
        event.preventDefault()
        copySelected(shortcutNodeId)
        return
      }
      if (modifier && key === 'x') {
        if (!shortcutNodeId) return
        event.preventDefault()
        cutSelected(shortcutNodeId)
        return
      }
      /* Ctrl+V 交给下面的 paste 事件：能区分粘节点、粘外面复制的文字 / 图片 */
      if (modifier && key === 'v') return
      if (modifier && event.key === 'Backspace') {
        if (!shortcutNodeId) return
        event.preventDefault()
        void removeSelected(shortcutNodeId)
        return
      }
      if (modifier) return
      if (key === 'v' || key === 'h') {
        event.preventDefault()
        setCanvasTool(key === 'h' ? 'hand' : 'select')
        return
      }
      /* 11-24 照 SHUO 的画布快捷键：M 小地图、. 网格点、B 连接线（F 适应画布在下面） */
      if (key === 'm') {
        event.preventDefault()
        setMiniMapOpen((open) => !open)
        return
      }
      if (event.key === '.') {
        event.preventDefault()
        setGridVisible((open) => !open)
        return
      }
      if (key === 'b') {
        event.preventDefault()
        if (event.shiftKey) toggleRelatedEdges()
        else toggleCanvasEdges()
        return
      }
      if (event.key === 'Delete' || event.key === 'Backspace') {
        if (selectedEdge && !nodeMenu) {
          event.preventDefault()
          setEdges((current) => current.filter((edge) => edge.id !== selectedEdge.id))
          return
        }
        if (shortcutNodeId) {
          event.preventDefault()
          void removeSelected(shortcutNodeId)
        }
        return
      }
      if (event.key.toLowerCase() === 'f') {
        event.preventDefault()
        if (event.shiftKey && selectedNodeIds.length) focusSelectedNodes()
        else fitCanvas()
      }
    }
    window.addEventListener('keydown', handleShortcut)
    return () => window.removeEventListener('keydown', handleShortcut)
  }, [
    singleSidebar,
    selected,
    selectedEdge,
    edgesVisible,
    selectedId,
    selectedNodeIds,
    nodeMenu,
    canvasMenu,
    expandedId,
    immersiveCanvas,
    nodes,
    edges,
    snapshot,
    assets,
  ])

  const savingCanvas = snapshot !== savedCanvasSnapshot || assetSync.size > 0
  const saveLabel = saveError ? '保存失败' : savingCanvas ? '正在保存…' : savedAt ? '已保存' : '自动保存'

  /* 顶栏画布标签：把标题和保存状态告诉 shuo 顶栏 */
  useEffect(() => {
    if (!id) return
    const detail: CanvasMetaDetail = {
      id,
      title: project?.title || '',
      beforeLeave: flushCanvas,
      save: saveError ? 'error' : savingCanvas ? 'saving' : savedAt ? 'saved' : 'idle',
      saveText: saveError || saveLabel,
    }
    window.dispatchEvent(new CustomEvent<CanvasMetaDetail>(CANVAS_META_EVENT, { detail }))
  }, [id, project?.title, saveError, savingCanvas, savedAt, saveLabel, flushCanvas])

  /* 底部信息条：选中节点的媒体尺寸 / 时长（读节点里真实的 video / img 元素） */

  /* ---------- 粘贴到画布：节点 / 外面复制的图片视频音频文件 / 一段文字（变成文本节点） ---------- */
  function pasteCenterPosition(width = 320, height = 240): XYPosition {
    const stage = stageRef.current
    if (!stage) return { x: 320, y: 180 }
    return {
      x: (stage.clientWidth / 2 - viewportRef.current.x) / viewportRef.current.zoom - width / 2,
      y: (stage.clientHeight / 2 - viewportRef.current.y) / viewportRef.current.zoom - height / 2,
    }
  }
  function pasteTextAsNode(text: string, position?: XYPosition) {
    const value = text.replace(/\r\n/g, '\n').trim()
    if (!value) return
    const long = value.length > 240
    const size = long ? { width: 440, height: 340 } : { width: 320, height: 240 }
    void addNode('prompt', position ?? pasteCenterPosition(size.width, size.height)).then((node) => {
      if (!node) return
      updateNode(node.id, {
        prompt: value,
        source_prompt: value,
        optimization_status: 'original',
        ...(long ? size : {}),
      })
      toast.ok('已粘贴为文本节点')
    })
  }
  const pasteActionsRef = useRef({ pasteNode, pasteTextAsNode, importLocalMedia, viewportCenterFlow })
  pasteActionsRef.current = { pasteNode, pasteTextAsNode, importLocalMedia, viewportCenterFlow }
  useEffect(() => {
    const markStale = () => {
      if (nodeClipboardRef.current) nodeClipboardRef.current.stale = true
    }
    const onPaste = (event: ClipboardEvent) => {
      if (!stageRef.current) return
      if (document.querySelector('.sf-workspace-prompt-mask, .sf-mask, [role="dialog"], [aria-modal="true"]')) return
      const target = event.target as HTMLElement | null
      if (target?.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return
      if (canvasReadOnlyRef.current) {
        event.preventDefault()
        notifyReadOnlyRef.current()
        return
      }
      const data = event.clipboardData
      const text = data?.getData('text/plain') || ''
      const files = data?.files
      const hasFiles = Boolean(files && files.length)
      const clip = nodeClipboardRef.current
      const actions = pasteActionsRef.current
      const pasteClip = clip && (
        (clip.text != null && text === clip.text && !hasFiles) ||
        (clip.text == null && !clip.stale) ||
        (!text.trim() && !hasFiles)
      )
      if (pasteClip) {
        event.preventDefault()
        actions.pasteNode()
        return
      }
      if (hasFiles && files) {
        event.preventDefault()
        importPositionRef.current = actions.viewportCenterFlow()
        void actions.importLocalMedia(files)
        return
      }
      if (text.trim()) {
        event.preventDefault()
        actions.pasteTextAsNode(text)
        return
      }
      toast.push('剪贴板里没有能放到画布上的内容（支持图片、视频、音频文件和文字）')
    }
    document.addEventListener('paste', onPaste)
    document.addEventListener('copy', markStale)
    document.addEventListener('cut', markStale)
    document.addEventListener('sf-clipboard-external', markStale)
    window.addEventListener('blur', markStale)
    return () => {
      document.removeEventListener('paste', onPaste)
      document.removeEventListener('copy', markStale)
      document.removeEventListener('cut', markStale)
      document.removeEventListener('sf-clipboard-external', markStale)
      window.removeEventListener('blur', markStale)
    }
  }, [])

  /* ---------- 图片工具条（CanvasNodeToolbar）：每一项都落到画布已有的能力上 ---------- */
  const [imageViewer, setImageViewer] = useState<{ src: string; title: string } | null>(null)
  const toolbarJobsRef = useRef(new Set<string>())
  function toolbarResultSpot(source: FlowNode, width: number, height: number): XYPosition {
    const size = estimatedSize(source as never)
    return findFreeSpot(source.position.x + size.width + 120, source.position.y, width, height,
      liveGraphRef.current.nodes.filter((node) => node.id !== source.id))
  }
  async function describeInto(source: FlowNode, targetId: string) {
    const src = String(source.data.previewUrl || source.data.asset_url || '')
    try {
      const out = await post<{ description: string; prompt: string }>(`/projects/${id}/canvas/describe-image`, { url: src })
      updateNode(targetId, {
        prompt: `画面描述：${out.description}\n\n提示词：${out.prompt}`,
        status: 'succeeded',
        run_state: { status: 'succeeded' },
      })
      toast.ok('解析完成，已生成文本节点')
    } catch (error) {
      const status = (error as { status?: number }).status
      const reason = status === 404 || status === 405
        ? '后端还没加载「解析」接口，重启后端后再试'
        : friendlyError(error, '看图没成功，可以稍后再点一次「解析」')
      updateNode(targetId, { prompt: `解析失败：${reason}`, status: 'failed', run_state: { status: 'failed', error: reason } })
      toast.err(`解析失败：${reason}`)
    }
  }
  async function runToolbarAction(nodeId: string, action?: ToolbarAction) {
    const source = liveGraphRef.current.nodes.find((node) => node.id === nodeId)
    if (!source || !action) return
    const name = String(source.data.label || TYPE_LABEL[source.data.nodeType] || '图片')
    const src = String(source.data.previewUrl || source.data.asset_url || '')
    if (action.kind === 'download') return void downloadCanvasNode(nodeId)
    if (action.kind === 'save-asset') return void saveNodeToLibrary(nodeId)
    if (action.kind === 'duplicate') return duplicateSelected(nodeId)
    if (action.kind === 'delete') return void removeSelected(nodeId)
    if (action.kind === 'fullscreen') {
      if (src) setImageViewer({ src: mediaUrl(src), title: name })
      return
    }
    if (action.kind === 'grid-split') return void gridSplitNode(source, action.rows, action.cols)
    if (action.kind === 'annotate' || action.kind === 'grid-custom') {
      return void runMediaTool({ id: nodeId, action: action.kind === 'annotate' ? 'annotate' : 'grid' })
    }
    if (action.kind === 'view-prompt') {
      const text = String(source.data.prompt || source.data.source_prompt || '').trim()
      if (!text) return toast.warn('这张图没有记录提示词')
      const copy = await ask.confirm({ title: `「${name}」的提示词`, body: text, okText: '复制提示词' })
      if (copy) {
        if (await copyTextSafe(text)) toast.ok('已复制提示词')
        else toast.err('复制失败：浏览器不允许写剪贴板')
      }
      return
    }
    const key = action.kind === 'describe' ? `${nodeId}|describe` : `${nodeId}|${action.tool}|${action.prompt}`
    if (toolbarJobsRef.current.has(key)) return toast.push('同样的操作正在进行，请稍等')
    if (!src) return toast.warn('这个节点还没有图片')
    if (action.kind === 'describe') {
      toolbarJobsRef.current.add(key)
      const node: FlowNode = {
        id: `prompt-${createId().slice(0, 8)}`,
        type: 'canvasNode',
        position: toolbarResultSpot(source, 320, 200),
        data: {
          ...initialNodeData('prompt'), nodeType: 'prompt', label: `解析 · ${name}`, prompt: '正在用视觉模型解析画面…',
          status: 'running', derived_from: source.id, toolbar_job: { tool: 'describe', source_id: source.id },
        },
        selected: false,
        zIndex: 1,
      }
      setNodes((current) => [...current, node])
      try { await describeInto(source, node.id) } finally { toolbarJobsRef.current.delete(key) }
      return
    }
    if (running || previewing || startingRunRef.current) return toast.warn('已有生成任务正在进行，完成后再试')
    toolbarJobsRef.current.add(key)
    try {
      const size = estimatedSize(source as never)
      const ratio = action.ratio || String(source.data.params?.ratio || '') || '16:9'
      const node: FlowNode = {
        id: `image-${createId().slice(0, 8)}`,
        type: 'canvasNode',
        position: toolbarResultSpot(source, size.width, size.height),
        data: {
          ...initialNodeData('image_generation'), nodeType: 'image_generation', label: action.label,
          prompt: action.prompt, source_prompt: action.prompt,
          /* 改图类先出 1K 看效果（省积分、出得快），满意再用「画质」放大 */
          params: { ratio, size: action.size || '1K', reference_scope: 'direct' },
          status: 'queued', run_state: { status: 'queued', progress: 0 },
          toolbar_job: { tool: action.tool, source_id: source.id },
        },
        selected: false,
        zIndex: 1,
      }
      const edge: Edge = {
        id: `e-${createId().slice(0, 8)}`, source: source.id, target: node.id, sourceHandle: 'out', targetHandle: 'in',
        type: 'default', data: { role: defaultEdgeRole(source, node, comfyWorkflows) }, style: { stroke: '#596576', strokeWidth: 1.35 },
      }
      const nextNodes = [...liveGraphRef.current.nodes, node]
      const nextEdges = [...liveGraphRef.current.edges, edge]
      setNodes(nextNodes)
      setEdges(nextEdges)
      try {
        await preparePreview(false, node.id, nextNodes, nextEdges, true)
      } catch (error) {
        updateNode(node.id, { status: 'failed', run_state: { status: 'failed', error: (error as Error).message || '没能开始生成' } })
      }
    } finally {
      toolbarJobsRef.current.delete(key)
    }
  }

  /* 节点浮动工具条的动作：用 ref 拿最新的处理函数，监听只挂一次 */
  const nodeActionRef = useRef<(detail: NodeActionDetail) => void>(() => undefined)
  nodeActionRef.current = (detail) => {
    if (detail.action === 'download') void downloadCanvasNode(detail.id)
    else if (detail.action === 'save') void saveNodeToLibrary(detail.id)
    else if (detail.action === 'duplicate') duplicateSelected(detail.id)
    else if (detail.action === 'delete') void removeSelected(detail.id)
    else if (detail.action === 'arrange') {
      const pid = workshopIdOfNode(detail.id)
      if (pid && pid !== id) void syncWorkshopAssets(pid, true)
      else arrangeAssetGroups()
    } else if (detail.action === 'open-workshop') {
      const pid = workshopIdOfNode(detail.id)
      if (pid) void openWorkshopDrawer(pid)
    } else if (detail.action === 'import-episode') {
      const pid = workshopIdOfNode(detail.id)
      if (pid && detail.episodeId) void importEpisodeToCanvas(detail.episodeId, pid)
    } else if (detail.action === 'edit-clip') {
      const node = nodes.find((item) => item.id === detail.id)
      void openWorkshopDrawer(String(node?.data.story_project_id || id), {
        episode: String(node?.data.story_episode_id || ''),
        clip: String(node?.data.story_clip_id || ''),
      })
    } else if (detail.action === 'replace-media') {
      if (detail.file) void replaceNodeMedia(detail.id, detail.file)
    } else if (detail.action === 'more') {
      /* 11-25：工具条在小缩放下是隐藏的，按钮位置量出来是 0,0，菜单会跑到左上角。量不到就贴着节点右上角弹 */
      let x = Number(detail.x) || 0
      let y = Number(detail.y) || 0
      if (x <= 1 && y <= 7) {
        const card = document.querySelector<HTMLElement>(`[data-canvas-node-id="${CSS.escape(detail.id)}"]`)
        const rect = card?.getBoundingClientRect()
        if (rect && rect.width) {
          x = Math.min(rect.right + 8, window.innerWidth - 240)
          y = Math.max(8, rect.top)
        } else {
          x = window.innerWidth / 2 - 110
          y = window.innerHeight / 3
        }
      }
      openNodeMenu(detail.id, { clientX: x, clientY: y } as unknown as ReactMouseEvent<HTMLElement>)
    } else if (detail.action === 'tb') {
      void runToolbarAction(detail.id, detail.tb)
    } else if (detail.action === 'retry-describe') {
      const target = nodes.find((item) => item.id === detail.id)
      const sourceId = String((target?.data.toolbar_job as { source_id?: string } | undefined)?.source_id || '')
      const source = nodes.find((item) => item.id === sourceId)
      if (source && target) {
        updateNode(target.id, { prompt: '正在用视觉模型解析画面…', status: 'running', run_state: { status: 'running' } })
        void describeInto(source, target.id)
      } else toast.warn('原图已经不在画布上，无法重新解析')
    } else void runMediaTool(detail)
  }
  useEffect(() => {
    const onAction = (event: Event) => {
      const detail = (event as CustomEvent<NodeActionDetail>).detail
      if (detail?.id) nodeActionRef.current(detail)
    }
    window.addEventListener(NODE_ACTION_EVENT, onAction)
    return () => window.removeEventListener(NODE_ACTION_EVENT, onAction)
  }, [])


  /* ---------- 节点工具条：图片 / 视频处理 ---------- */
  const [mediaDialog, setMediaDialog] = useState<
    { kind: 'grid' | 'crop' | 'trim' | 'annotate'; nodeId: string; src: string; time: number }
    | { kind: 'marks'; nodeId: string; src: string; time: number; projectId: string; clipId: string; label: string
        guide?: RehearsalShot; trigger?: HTMLButtonElement }
    | null
  >(null)
  const [mediaBusy, setMediaBusy] = useState(false)
  const reviewed = mediaDialog?.kind === 'marks' ? nodeById.get(mediaDialog.nodeId) : undefined
  const canRepair = reviewed && !canvasReadOnly && !running && reviewed.data.nodeType === 'video_generation' &&
    reviewed.data.outputUrl === mediaDialog?.src && canCopyCanvasNode(reviewed) && !isClipVideo(reviewed.data) &&
    !reviewed.data.asset_stale && ['idle', 'succeeded'].includes(reviewed.data.status || reviewed.data.run_state?.status || 'idle')

  async function createRepairDraft(checklist: string) {
    if (!reviewed || !canRepair || !await ask.confirm({
      title: '创建返修草稿？',
      body: '将复用原镜头的提示词、输入和生成设置。时间点和备注会作为独立注释保存在项目中。原片保留，不会启动生成。',
      okText: '创建草稿',
    })) return
    const graph = liveGraphRef.current
    if (unmountedRef.current || canvasIdRef.current !== id || canvasReadOnlyRef.current || startingRunRef.current ||
      !graph.nodes.includes(reviewed) || graph.edges !== edges) {
      toast.warn('画布已变化，请重新打开审片标记')
      return
    }
    duplicateNodesAt([{ id: reviewed.id, position: reviewed.position }], 'draft', checklist)
  }
  const mediaBusyRef = useRef(false)
  /** 「从素材库添加」弹窗；anchor 是右键 / 双击处的画布坐标，从工具栏打开时为空（放到视口中心） */
  const [libraryPicker, setLibraryPicker] = useState<{ anchor?: XYPosition } | null>(null)

  function nodeMedia(node: FlowNode): { kind: 'image' | 'video'; url: string } | null {
    if (node.data.outputUrl) return { kind: 'video', url: String(node.data.outputUrl) }
    const image = String(node.data.previewUrl || node.data.asset_url || '')
    return image ? { kind: 'image', url: image } : null
  }

  async function uploadDerivedBlob(blob: Blob, name: string): Promise<Asset> {
    const form = new FormData()
    form.append('file', new File([blob], name, { type: blob.type || 'application/octet-stream' }))
    form.append('project_id', id)
    const out = await post<{ asset: Asset }>('/assets/upload', form)
    if (!out.asset?.url) throw new Error('处理结果保存失败')
    return out.asset
  }

  async function derivedMediaAsset(
    endpoint: 'frame' | 'media', body: Record<string, unknown>, label: string,
  ): Promise<Asset> {
    const out = await post<{ url: string; asset?: Asset; kind?: string }>(`/projects/${id}/canvas/${endpoint}`, {
      ...body, asset_title: label.slice(0, 150),
    })
    if (out.asset?.id && out.asset.url) return out.asset
    // 旧后端只返回文件地址。
    const response = await fetch(mediaUrl(out.url))
    if (!response.ok) throw new Error(`读取处理结果失败（${response.status}）`)
    const ext = endpoint === 'frame' ? 'jpg' : out.kind === 'audio' ? 'm4a' : 'mp4'
    return uploadDerivedBlob(await response.blob(), `${label}.${ext}`)
  }

  /** 处理结果统一落成「本地素材」节点：放在原节点右侧，可以再连到任何生成节点当参考 */
  /** 找一块不压住现有节点 / 分组框的空地：先放源节点右侧，挡住了就往下挪 */
  function findFreeSpot(startX: number, startY: number, width: number, height: number, avoid: FlowNode[]): XYPosition {
    const rects = avoid.map((node) => {
      const size = node.data.nodeType === 'group'
        ? { width: Number(node.data.width) || 520, height: Number(node.data.height) || 320 }
        : estimatedSize(node as never)
      /* 上下都让出标题高度（分组标题在框外上方），新放的分组 / 卡片不会压住已有节点的标题，反过来也一样 */
      return { x: node.position.x - 40, y: node.position.y - CAPTION_SAFE_GAP, w: size.width + 80, h: size.height + CAPTION_SAFE_GAP * 2 }
    })
    const hits = (x: number, y: number) =>
      rects.some((r) => x < r.x + r.w && x + width > r.x && y < r.y + r.h && y + height > r.y)
    for (let column = 0; column < 6; column += 1) {
      const x = startX + column * (width + 120)
      for (let step = 0; step < 30; step += 1) {
        const y = startY + step * 120
        if (!hits(x, y)) return { x, y }
      }
    }
    return { x: startX, y: startY }
  }

  function placeDerivedAssets(source: FlowNode, items: Array<{ asset: Asset; label: string }>, cols = 1): FlowNode[] {
    const latest = liveGraphRef.current.nodes.find(node => node.id === source.id)
    if (!latest || canvasIdRef.current !== id || unmountedRef.current || canvasReadOnlyRef.current) {
      throw new Error('画布或原节点已变更，处理结果已保存在原项目')
    }
    source = latest
    const size = estimatedSize(source as never)
    const drafts: FlowNode[] = items.map(({ asset, label }, index) => {
      const url = asset.url || ''
      const kind = asset.type
      return {
        id: `asset-${createId().slice(0, 8)}`,
        type: 'canvasNode',
        position: { x: 0, y: 0 },
        data: {
          ...initialNodeData('project_asset'),
          nodeType: 'project_asset',
          label,
          asset_id: asset.id,
          asset_kind: kind,
          asset_url: kind === 'image' ? url : undefined,
          audio_url: kind === 'audio' ? url : undefined,
          params: { ratio: asset.width && asset.height ? `${asset.width}:${asset.height}` : String(source.data.params?.ratio || '16:9') },
          status: 'succeeded',
          previewUrl: kind === 'image' ? url : undefined,
          outputUrl: kind === 'video' ? url : undefined,
          audioUrl: kind === 'audio' ? url : undefined,
        },
        selected: index === items.length - 1,
        zIndex: 1,
      }
    })
    /* 11-25：格子按新节点自己的尺寸算（以前按来源节点、高度封顶 360：竖图截帧 / 裁剪出来的高节点会压到下面的节点） */
    const draftSizes = drafts.map((node) => estimatedSize(node as never))
    const cellW = Math.max(...draftSizes.map((z) => z.width)) + 60
    const cellH = Math.max(...draftSizes.map((z) => z.height)) + 110
    const rows = Math.ceil(drafts.length / cols)
    const spot = findFreeSpot(
      source.position.x + size.width + 120,
      source.position.y,
      cols * cellW - 60,
      rows * cellH - 110 + CAPTION_SAFE_GAP,
      liveGraphRef.current.nodes.filter((node) => node.id !== source.id),
    )
    const created: FlowNode[] = drafts.map((node, index) => ({
      ...node,
      position: { x: spot.x + (index % cols) * cellW, y: spot.y + Math.floor(index / cols) * cellH },
    }))
    setAssets((current) => [...current, ...items.map((item) => item.asset).filter((asset) => !current.some((x) => x.id === asset.id))])
    setNodes((current) => [
      ...current.map((node) => (node.selected ? { ...node, selected: false } : node)),
      ...created,
    ])
    setSelectedId(created.at(-1)?.id || null)
    window.setTimeout(() => {
      if (canvasIdRef.current !== id || !liveGraphRef.current.nodes.some(node => node.selected && node.id === created.at(-1)?.id)) return
      void flowRef.current?.fitView({ nodes: [source, ...created].map((node) => ({ id: node.id })), padding: 0.2, maxZoom: 1, duration: 260 })
    }, 80)
    return created
  }

  async function frameAsset(url: string, timeSec: number, label: string): Promise<Asset> {
    return derivedMediaAsset('frame', { url, time_sec: timeSec }, label)
  }

  async function withMediaBusy(label: string, job: () => Promise<void>) {
    if (mediaBusyRef.current) {
      toast.push('上一个处理还没完成，请稍等')
      return
    }
    mediaBusyRef.current = true
    setMediaBusy(true)
    toast.push(`正在${label}…`)
    try {
      await job()
    } catch (error) {
      const status = (error as { status?: number }).status
      toast.err(status === 404 || status === 405
        ? '后端还没加载这个功能：请重启后端（双击 _check_and_run.cmd）后再试'
        : (error as Error).message || `${label}失败`)
    } finally {
      mediaBusyRef.current = false
      setMediaBusy(false)
    }
  }

  async function runMediaTool(detail: NodeActionDetail) {
    const source = nodes.find((node) => node.id === detail.id)
    if (!source) return
    const media = nodeMedia(source)
    if (!media) {
      toast.warn('这个节点还没有可处理的画面')
      return
    }
    const name = String(source.data.label || TYPE_LABEL[source.data.nodeType] || '素材')
    const action = detail.action
    if (action === 'marks') {
      window.dispatchEvent(new CustomEvent(CANVAS_VIDEO_PLAY_EVENT))
      setMediaDialog({ kind: action, nodeId: source.id, src: media.url, time: detail.time || 0,
        label: displayNodeLabel(name), ...reviewTarget(id, source) })
      return
    }
    if (action === 'grid' || action === 'crop' || action === 'trim' || action === 'annotate') {
      setMediaDialog({ kind: action, nodeId: source.id, src: media.url, time: detail.time || 0 })
      return
    }
    if (action === 'ref-image' || action === 'ref-video') {
      const size = estimatedSize(source as never)
      const created = await addNode(action === 'ref-image' ? 'image_generation' : 'video_generation', {
        x: source.position.x + size.width + 140,
        y: source.position.y,
      })
      if (!created) return
      connectNodes(source, created)
      window.requestAnimationFrame(() => focusCanvasNode(created.id))
      return
    }
    if (action === 'frame-first' || action === 'frame-last') {
      await withMediaBusy(action === 'frame-first' ? '提取首帧' : '提取尾帧', async () => {
        const label = `${name} · ${action === 'frame-first' ? '首帧' : '尾帧'}`
        const asset = await frameAsset(media.url, action === 'frame-first' ? 0 : 86000, label)
        placeDerivedAssets(source, [{ asset, label }])
      })
      return
    }
    if (action === 'next-shot') {
      await withMediaBusy('提取尾帧并新建下一镜', async () => {
        const label = `${name} · 尾帧`
        const asset = await frameAsset(media.url, 86000, label)
        const [frame] = placeDerivedAssets(source, [{ asset, label }])
        if (!frame) return
        const next = await addNode('video_generation', { x: frame.position.x + 560, y: frame.position.y })
        if (!next) return
        const ratio = String(source.data.params?.ratio || '')
        if (ratio) updateNode(next.id, { params: { ...next.data.params, ratio } })
        connectNodes(frame, next, 'first_frame')
        window.requestAnimationFrame(() => focusCanvasNode(next.id))
      })
      return
    }
    if (action === 'contact') {
      await withMediaBusy('抽帧', async () => {
        const live = document.querySelector<HTMLVideoElement>(`[data-node-id="${CSS.escape(source.id)}"] video`)
        const duration = await videoDuration(media.url, live)
        const count = 9
        const frames: Array<{ bitmap: ImageBitmap; time: number }> = []
        for (let index = 0; index < count; index += 1) {
          const time = ((index + 0.5) / count) * duration
          const out = await post<{ url: string }>(`/projects/${id}/canvas/frame`, { url: media.url, time_sec: time })
          frames.push({ bitmap: await loadBitmap(out.url), time })
        }
        const blob = await contactSheet(frames, 3)
        frames.forEach((frame) => frame.bitmap.close())
        const label = `${name} · 抽帧宫格`
        const asset = await uploadDerivedBlob(blob, `${label}.jpg`)
        placeDerivedAssets(source, [{ asset, label }])
      })
      return
    }
    if (action === 'rotate' || action === 'flip') {
      await withMediaBusy(action === 'rotate' ? '旋转' : '镜像', async () => {
        const bitmap = await loadBitmap(media.url)
        const blob = await transformBitmap(bitmap, action)
        bitmap.close()
        const label = `${name} · ${action === 'rotate' ? '旋转' : '镜像'}`
        const asset = await uploadDerivedBlob(blob, `${label}.png`)
        placeDerivedAssets(source, [{ asset, label }])
      })
      return
    }
    if (action === 'reverse' || action === 'extract_audio' || action === 'mute') {
      const text = action === 'reverse' ? '倒放' : action === 'extract_audio' ? '提取音频' : '去除声音'
      await withMediaBusy(text, async () => {
        const label = `${name} · ${text}`
        const asset = await derivedMediaAsset('media', { url: media.url, op: action }, label)
        placeDerivedAssets(source, [{ asset, label }])
      })
    }
  }

  async function confirmGridSplit(rows: number, cols: number) {
    const dialog = mediaDialog
    const source = dialog ? liveGraphRef.current.nodes.find((node) => node.id === dialog.nodeId) : null
    if (!dialog || !source) return
    if (await gridSplitNode(source, rows, cols)) setMediaDialog(null)
  }

  /** 把报错整理成给人看的中文（浏览器原生错误多是英文） */
  function friendlyError(error: unknown, fallback: string): string {
    const status = (error as { status?: number }).status
    if (status === 404 || status === 405) return '后端还没加载这个功能，请重启后端后再试'
    const message = (error as Error)?.message || ''
    if (/failed to fetch|networkerror|load failed/i.test(message)) return '网络连接失败，请确认后端正在运行'
    /* 用户定了本机不装 ffmpeg：只说明做不了，不引导安装；新后端的说明原样用 */
    if (/ffmpeg|ffprobe/i.test(message)) return ffmpegMessageText(/本机没有可用的\s*ffmpeg/i.test(message) ? message : null)
    /* 打磨17：后端有的说明写「设置 → 模型服务」，换成真实入口的叫法 */
    return /[\u4e00-\u9fa5]/.test(message) ? fixEntryName(message) : fallback
  }

  /**
   * 宫格裁剪：本地把图切成 rows×cols 张 → 每张上传成素材（和「自定义行列」对话框同一条路）→
   * 一次性放到原图右侧、用分组框住。放节点只有一次 setNodes，所以 Ctrl+Z 一步撤回全部。
   */
  async function gridSplitNode(source: FlowNode, rows: number, cols: number): Promise<boolean> {
    const media = nodeMedia(source)
    if (!media || media.kind !== 'image') {
      toast.warn('这个节点还没有图片，等图片出来后再切')
      return false
    }
    if (mediaBusyRef.current) {
      toast.push('上一个处理还没完成，请稍等')
      return false
    }
    const name = String(source.data.label || TYPE_LABEL[source.data.nodeType] || '素材')
    const total = rows * cols
    mediaBusyRef.current = true
    setMediaBusy(true)
    setToolbarLocalJob(source.id, '读取图片…')
    try {
      let bitmap: ImageBitmap
      try {
        bitmap = await loadBitmap(media.url)
      } catch (error) {
        throw new Error(friendlyError(error, '图片还没加载好或格式不支持，暂时切不了'))
      }
      let blobs: Blob[]
      try {
        if (!bitmap.width || !bitmap.height) throw new Error('图片还没加载好，请稍后再试')
        setToolbarLocalJob(source.id, '切图中…')
        blobs = await splitBitmap(bitmap, rows, cols)
      } finally {
        bitmap.close()
      }
      /* 最多同时传 3 张；结果按宫格编号（从左到右、从上到下）排好 */
      const results: Array<{ asset: Asset; label: string }> = new Array(total)
      let cursor = 0
      let done = 0
      let failed: Error | null = null
      setToolbarLocalJob(source.id, `上传 0/${total}`)
      const worker = async () => {
        while (!failed && cursor < blobs.length) {
          const index = cursor
          cursor += 1
          const label = `${name} · ${index + 1}`
          try {
            results[index] = { asset: await uploadDerivedBlob(blobs[index], `${label}.png`), label }
          } catch (error) {
            failed = failed || new Error(`第 ${index + 1} 张保存失败：${friendlyError(error, '上传出错')}`)
            return
          }
          done += 1
          setToolbarLocalJob(source.id, `上传 ${done}/${total}`)
        }
      }
      await Promise.all(Array.from({ length: Math.min(3, total) }, worker))
      if (failed) throw failed
      const live = liveGraphRef.current.nodes.find((node) => node.id === source.id)
      if (!live) throw new Error('原图节点已经删掉了；切好的图已存进素材库，可以用「从素材库添加」找回')
      placeGridPieces(live, results, rows, cols, name)
      toast.ok(`已切成 ${total} 张，按 Ctrl+Z 可一步撤回`)
      return true
    } catch (error) {
      toast.err(`宫格裁剪失败：${friendlyError(error, '处理出错，请重试')}`)
      return false
    } finally {
      mediaBusyRef.current = false
      setMediaBusy(false)
      setToolbarLocalJob(source.id, '')
    }
  }

  /** 切好的图按宫格原样排列在原图右侧，外面套一个分组（标题写明来自哪张图），不压住已有节点 */
  function placeGridPieces(source: FlowNode, items: Array<{ asset: Asset; label: string }>, rows: number, cols: number, name: string) {
    /* 之前还没结算的改动先单独记一步，切图结果自成一步 */
    settleHistory()
    const pieces: FlowNode[] = items.map(({ asset, label }, index) => {
      const url = asset.url || ''
      return {
        id: `asset-${createId().slice(0, 8)}`,
        type: 'canvasNode',
        position: { x: 0, y: 0 },
        data: {
          ...initialNodeData('project_asset'),
          nodeType: 'project_asset',
          label,
          asset_id: asset.id,
          asset_kind: 'image',
          asset_url: url,
          previewUrl: url,
          params: { ratio: asset.width && asset.height ? `${asset.width}:${asset.height}` : String(source.data.params?.ratio || '1:1') },
          status: 'succeeded',
          derived_from: source.id,
          grid_cell: { rows, cols, index },
        },
        selected: false,
        zIndex: 1,
      }
    })
    const sizes = pieces.map((node) => estimatedSize(node as never))
    /* 行距和顶部留白都按标题在最小缩放下的高度留（CAPTION_SAFE_GAP），缩到最小第二行标题也不压第一行 */
    const gapX = 48
    const gapY = CAPTION_SAFE_GAP
    const padX = 32
    const padTop = CAPTION_SAFE_GAP
    const padBottom = 32
    const cellW = Math.max(...sizes.map((size) => size.width)) + gapX
    const cellH = Math.max(...sizes.map((size) => size.height)) + gapY
    const groupW = cols * cellW - gapX + padX * 2
    const groupH = rows * cellH - gapY + padTop + padBottom
    const sourceSize = estimatedSize(source as never)
    const spot = findFreeSpot(
      source.position.x + sourceSize.width + 120,
      source.position.y - padTop,
      groupW,
      groupH,
      liveGraphRef.current.nodes.filter((node) => node.id !== source.id),
    )
    pieces.forEach((node, index) => {
      node.position = {
        x: Math.round(spot.x + padX + (index % cols) * cellW),
        y: Math.round(spot.y + padTop + Math.floor(index / cols) * cellH),
      }
    })
    const group: FlowNode = {
      id: `group-${createId().slice(0, 8)}`,
      type: 'canvasNode',
      position: { x: Math.round(spot.x), y: Math.round(spot.y) },
      data: {
        ...initialNodeData('group'),
        nodeType: 'group',
        label: `宫格 ${rows}×${cols} · ${name}`,
        group_member_ids: pieces.map((node) => node.id),
        width: Math.round(groupW),
        height: Math.round(groupH),
        derived_from: source.id,
      },
      zIndex: 0,
      style: { width: Math.round(groupW), height: Math.round(groupH) },
    }
    setAssets((current) => [...current, ...items.map((item) => item.asset).filter((asset) => !current.some((x) => x.id === asset.id))])
    setNodes((current) => [
      ...current.map((node) => (node.selected ? { ...node, selected: false } : node)),
      group,
      ...pieces,
    ])
    setEdges((current) => current.some((edge) => edge.selected) ? current.map((edge) => edge.selected ? { ...edge, selected: false } : edge) : current)
    setSelectedId(null)
    window.setTimeout(() => {
      void flowRef.current?.fitView({ nodes: [source, group, ...pieces].map((node) => ({ id: node.id })), padding: 0.18, maxZoom: 1, duration: 260 })
    }, 80)
  }

  /** 画布可视区中心对应的画布坐标 */
  function viewportCenterFlow(): XYPosition {
    const stage = stageRef.current
    const view = viewportRef.current
    return stage
      ? { x: (stage.clientWidth / 2 - view.x) / view.zoom, y: (stage.clientHeight / 2 - view.y) / view.zoom }
      : { x: 320, y: 180 }
  }

  /** 导入、粘贴和素材库共用排布。新素材围绕落点摆放，参考素材优先放在目标左边。 */
  function layoutMediaNodes(created: FlowNode[], anchor: XYPosition, reference = false, occupied = liveGraphRef.current.nodes) {
    const sizes = created.map((node) => estimatedSize(node as never))
    const count = created.length
    const cols = count <= 3 ? count : count === 4 ? 2 : count <= 9 ? 3 : 4
    const rows = Math.ceil(count / cols)
    /* 按真实宽高逐行排：每行左对齐、行与行之间按该行最高的节点留距，宽窄不一的图也不会空出大缝 */
    const gapX = 48
    const gapY = CAPTION_SAFE_GAP
    const rowWidths: number[] = []
    const rowHeights: number[] = []
    for (let row = 0; row < rows; row += 1) {
      const members = sizes.slice(row * cols, row * cols + cols)
      rowWidths.push(members.reduce((sum, size) => sum + size.width, 0) + gapX * (members.length - 1))
      rowHeights.push(Math.max(...members.map((size) => size.height)))
    }
    const blockW = Math.max(...rowWidths)
    const blockH = rowHeights.reduce((sum, height) => sum + height, 0) + gapY * (rows - 1)
    const start = reference
      ? { x: anchor.x - blockW - 120, y: anchor.y }
      : { x: Math.round(anchor.x - blockW / 2), y: Math.round(anchor.y - blockH / 2) }
    const spot = findFreeSpot(start.x, start.y, blockW, blockH, occupied)
    let rowTop = spot.y
    for (let row = 0; row < rows; row += 1) {
      let left = spot.x
      for (let index = row * cols; index < Math.min(count, row * cols + cols); index += 1) {
        created[index].position = { x: Math.round(left), y: Math.round(rowTop) }
        left += sizes[index].width + gapX
      }
      rowTop += rowHeights[row] + gapY
    }
    const stage = stageRef.current
    const zoom = viewportRef.current.zoom
    return spot.x !== start.x || spot.y !== start.y || Boolean(stage && (
      blockW * zoom > stage.clientWidth * 0.9 || blockH * zoom > stage.clientHeight * 0.85
    ))
  }

  /**
   * 「从素材库添加」：图片 / 视频 / 音频都落成素材节点（和「导入素材」同一种），
   * 以视口中心（或右键处）为中心整齐排成网格，挡住已有节点就顺延到空地；一次 setNodes = 一步撤销。
   */
  function addLibraryItems(picks: LibraryPick[], anchor?: XYPosition) {
    if (!picks.length) return
    settleHistory()
    const created: FlowNode[] = picks.map((pick) => {
      const kind = pick.kind
      return {
        id: `asset-${createId().slice(0, 8)}`,
        type: 'canvasNode',
        position: { x: 0, y: 0 },
        data: {
          ...initialNodeData('project_asset'),
          nodeType: 'project_asset',
          label: pick.name,
          asset_id: pick.assetId,
          asset_kind: kind,
          asset_url: kind === 'image' ? pick.url : undefined,
          audio_url: kind === 'audio' ? pick.url : undefined,
          /* 其他项目的视频不在本项目素材列表里，刷新后靠它找回画面 */
          video_url: kind === 'video' ? pick.url : undefined,
          params: { ratio: pick.width && pick.height ? `${pick.width}:${pick.height}` : '16:9' },
          status: 'succeeded',
          previewUrl: kind === 'image' ? pick.url : undefined,
          outputUrl: kind === 'video' ? pick.url : undefined,
          audioUrl: kind === 'audio' ? pick.url : undefined,
          library_source: {
            label: pick.sourceLabel,
            asset_id: pick.assetId || null,
            project_id: pick.projectId,
            project_title: pick.projectTitle,
            project_asset_id: pick.projectAssetId || null,
          },
        },
        selected: false,
        zIndex: 1,
      }
    })
    const needsFit = layoutMediaNodes(created, anchor || viewportCenterFlow())
    const last = created.at(-1)
    /* 只把本项目的资产并进引用池（其他项目的不进 @ 候选，画面靠节点自带的地址显示） */
    const own = picks.map((pick) => pick.asset).filter((asset): asset is Asset => Boolean(asset && asset.project_id === id))
    if (own.length) setAssets((current) => [...current, ...own.filter((asset) => !current.some((x) => x.id === asset.id))])
    setNodes((current) => [
      ...current.map((node) => (node.selected ? { ...node, selected: false } : node)),
      ...created.map((node) => (node.id === last?.id ? { ...node, selected: true } : node)),
    ])
    setEdges((current) => current.some((edge) => edge.selected) ? current.map((edge) => edge.selected ? { ...edge, selected: false } : edge) : current)
    setSelectedId(last?.id || null)
    setLibraryPicker(null)
    /* 正中有空地就原地放，不动视口；被挤开了或者一屏放不下，再把镜头移过去 */
    if (needsFit) {
      const zoom = viewportRef.current.zoom
      window.setTimeout(() => {
        void flowRef.current?.fitView({ nodes: created.map((node) => ({ id: node.id })), padding: 0.22, maxZoom: Math.max(zoom, MIN_ZOOM), duration: 260 })
      }, 80)
    }
    toast.ok(`已从素材库添加 ${created.length} 个节点，Ctrl+Z 可一步撤回`)
  }

  /* ---------- 多选视频 → 合并视频（后台任务 video/compose，进度也在任务中心） ---------- */
  type MergeJob = { projectId: string; taskId: string; sourceIds: string[]; count: number; progress: number; stage: string }
  const MERGE_JOBS_KEY = 'sf_canvas_merge_jobs'
  const [mergeDialog, setMergeDialog] = useState<MergeClip[] | null>(null)
  const [mergeSubmitting, setMergeSubmitting] = useState(false)
  const [mergeJobs, setMergeJobs] = useState<MergeJob[]>(() => {
    try {
      const raw = JSON.parse(window.localStorage.getItem(MERGE_JOBS_KEY) || '[]') as MergeJob[]
      return Array.isArray(raw) ? raw.filter((job) => job && job.taskId && job.projectId) : []
    } catch {
      return []
    }
  })
  const mergeJobsRef = useRef(mergeJobs)
  mergeJobsRef.current = mergeJobs
  const mergeInFlight = useRef(new Set<string>())
  useEffect(() => {
    try {
      window.localStorage.setItem(MERGE_JOBS_KEY, JSON.stringify(mergeJobs))
    } catch {
      /* 存不下只影响刷新后继续跟进度 */
    }
  }, [mergeJobs])
  const activeMergeJobs = mergeJobs.filter((job) => job.projectId === id)

  function videoAssetIdOf(node: FlowNode): string {
    const ids = (node.data.run_state?.asset_ids || []).map(String)
    const video = ids.find((assetId) => assets.find((asset) => asset.id === assetId)?.type === 'video')
    return String(video || (node.data.asset_kind === 'video' ? node.data.asset_id : '') || ids[0] || node.data.asset_id || '')
  }

  const selectedImages = useMemo(() => {
    if (selectedNodeIds.length !== 2) return []
    return canvasReadingOrder(displayNodes.filter(node => selectedNodeIds.includes(node.id))).flatMap(compareImage)
  }, [displayNodes, selectedNodeIds])
  const linkedImages = useMemo(() => {
    if (!nodeMenu) return []
    const sources = new Set(edges.filter(edge => edge.target === nodeMenu.nodeId &&
      (!edge.data?.role || edge.data.role === 'reference')).map(edge => edge.source))
    if (!sources.size) return []
    const shown = new Map(displayNodes.map(node => [node.id, node]))
    const result = compareImage(shown.get(nodeMenu.nodeId))
    return result.length ? [...sources].flatMap(key => compareImage(shown.get(key))).concat(result) : []
  }, [displayNodes, edges, nodeMenu])
  const selectedVideoNodes = selectedNodeIds
    .map((nodeId) => nodeById.get(nodeId))
    .filter((node): node is FlowNode => Boolean(node && node.data.nodeType !== 'group' && node.data.outputUrl))
  function compareVideos() {
    const takes = canvasReadingOrder(selectedVideoNodes).map(node => ({
      ...reviewTarget(id, node),
      id: node.id, label: displayNodeLabel(node.data.label) || '视频', video_url: node.data.outputUrl!,
      prompt: node.data.prompt, stale: node.data.status === 'stale',
    }))
    if (takes.length !== 2) return
    window.dispatchEvent(new CustomEvent(CANVAS_VIDEO_PLAY_EVENT))
    setComparison({ project: id, videos: [takes[0], takes[1]] })
  }
  /** 多选里能「批量生成」的节点（项目素材走工作台出图、工作台成片节点不在画布里跑，都不算） */
  const batchTargetIds = selectedNodeIds.filter((nodeId) => {
    const node = nodeById.get(nodeId)
    return Boolean(node && BATCH_RUN_TYPES.has(node.data.nodeType) && !node.id.startsWith('workspace-video:'))
  })
  const canvasRunActive = running || Boolean(run && RUN_ACTIVE.has(run.status))
  /* 浏览器标签页标题提醒（和工作台同一套）：画布生成 / 合并视频在跑时「(N) 生成中」，页面在后台时跑完显示完成 / 失败 */
  canvasTabFailedRef.current = useTabTitleNotice(project?.title, (canvasRunActive ? 1 : 0) + activeMergeJobs.length)
  const ffMerge = ffmpegBlockReason(caps, 'merge')

  function openMergeDialog() {
    const ordered = canvasReadingOrder(selectedVideoNodes)
    const clips: MergeClip[] = []
    let missing = 0
    for (const node of ordered) {
      const assetId = videoAssetIdOf(node)
      if (!assetId) {
        missing += 1
        continue
      }
      const asset = assets.find((item) => item.id === assetId)
      clips.push({
        nodeId: node.id,
        assetId,
        url: String(node.data.outputUrl || asset?.url || ''),
        name: String(node.data.label || TYPE_LABEL[node.data.nodeType] || '视频'),
        duration: Number(asset?.duration_sec || node.data.mediaDuration || 0) || undefined,
        width: asset?.width || undefined,
        height: asset?.height || undefined,
      })
    }
    if (missing) toast.warn(`${missing} 个视频没有素材记录（例如还没生成完），不参与合并`)
    if (clips.length < 2) return toast.warn('至少选两段已经生成好的视频才能合并')
    setMergeDialog(clips)
  }

  async function confirmMerge(clips: MergeClip[]) {
    if (mergeSubmitting) return
    setMergeSubmitting(true)
    try {
      const out = await post<{ task: { id: string; progress?: number; stage?: string | null } }>(
        `/projects/${id}/canvas/merge-videos`,
        { asset_ids: clips.map((clip) => clip.assetId) },
      )
      setMergeJobs((current) => [
        ...current,
        { projectId: id || '', taskId: out.task.id, sourceIds: clips.map((clip) => clip.nodeId), count: clips.length, progress: out.task.progress || 0, stage: out.task.stage || '排队中' },
      ])
      setMergeDialog(null)
      toast.ok('已开始合并，完成后新视频会出现在原视频右侧；进度也可以在任务中心查看')
    } catch (error) {
      toast.err(`合并视频失败：${friendlyError(error, '提交失败，请重试')}`)
    } finally {
      setMergeSubmitting(false)
    }
  }

  function placeMergedVideo(job: MergeJob, asset: Asset) {
    settleHistory()
    const live = liveGraphRef.current.nodes
    const sources = job.sourceIds.map((nodeId) => live.find((node) => node.id === nodeId)).filter((node): node is FlowNode => Boolean(node))
    const url = asset.url || ''
    const node: FlowNode = {
      id: `asset-${createId().slice(0, 8)}`,
      type: 'canvasNode',
      position: { x: 0, y: 0 },
      data: {
        ...initialNodeData('project_asset'),
        nodeType: 'project_asset',
        label: `合并视频 · ${job.count} 段`,
        asset_id: asset.id,
        asset_kind: 'video',
        video_url: url,
        outputUrl: url,
        params: { ratio: asset.width && asset.height ? `${asset.width}:${asset.height}` : '16:9' },
        status: 'succeeded',
        merged_from: job.sourceIds,
      },
      selected: true,
      zIndex: 1,
    }
    const size = estimatedSize(node as never)
    const anchor = sources.length
      ? {
          x: Math.max(...sources.map((item) => item.position.x + estimatedSize(item as never).width)) + 160,
          y: Math.min(...sources.map((item) => item.position.y)),
        }
      : (() => {
          const center = viewportCenterFlow()
          return { x: center.x - size.width / 2, y: center.y - size.height / 2 }
        })()
    const spot = findFreeSpot(Math.round(anchor.x), Math.round(anchor.y), size.width, size.height, live)
    node.position = { x: Math.round(spot.x), y: Math.round(spot.y) }
    if (asset.project_id === id) setAssets((current) => (current.some((item) => item.id === asset.id) ? current : [...current, asset]))
    setNodes((current) => [...current.map((item) => (item.selected ? { ...item, selected: false } : item)), node])
    setSelectedId(node.id)
    window.setTimeout(() => {
      void flowRef.current?.fitView({ nodes: [...sources, node].map((item) => ({ id: item.id })), padding: 0.2, maxZoom: 1, duration: 260 })
    }, 80)
    const seconds = Number(asset.duration_sec || 0)
    toast.ok(`视频已合并${seconds ? `（${seconds.toFixed(1)} 秒）` : ''}，放在原视频右侧`)
  }

  const mergeTickRef = useRef<() => Promise<void>>(async () => undefined)
  mergeTickRef.current = async () => {
    for (const job of mergeJobsRef.current.filter((item) => item.projectId === id)) {
      if (mergeInFlight.current.has(job.taskId)) continue
      mergeInFlight.current.add(job.taskId)
      const drop = () => setMergeJobs((current) => current.filter((item) => item.taskId !== job.taskId))
      try {
        const { task } = await get<{ task: Task }>(`/tasks/${job.taskId}`)
        if (task.status === 'succeeded') {
          const resultAssets = (task.result?.assets as Array<{ id?: string }> | undefined) || []
          const assetId = String(task.asset_ids?.[0] || resultAssets[0]?.id || '')
          if (!assetId) throw new Error('合并完成了，但没有拿到新视频')
          const { asset } = await get<{ asset: Asset }>(`/assets/${assetId}`)
          drop()
          placeMergedVideo(job, asset)
        } else if (task.status === 'failed' || task.status === 'canceled') {
          drop()
          const reason = String(task.error || (task.status === 'canceled' ? '任务已取消' : '未知原因')).replace('成片合成失败', '合并失败')
          const next = nextStepLine(taskFailureOf(task)?.nextStep)
          if (task.status === 'failed') canvasTabFailedRef.current()
          toast.err(`合并视频失败：${reason}${next ? `。${next}` : ''}`)
        } else if (task.progress !== job.progress || (task.stage || '') !== job.stage) {
          setMergeJobs((current) => current.map((item) => (item.taskId === job.taskId ? { ...item, progress: task.progress || 0, stage: task.stage || '处理中' } : item)))
        }
      } catch (error) {
        const status = (error as { status?: number }).status
        if (status === 404) drop()
        else if (!(error as { status?: number }).status && (error as Error).message?.startsWith('合并完成')) {
          drop()
          toast.err((error as Error).message)
        }
      } finally {
        mergeInFlight.current.delete(job.taskId)
      }
    }
  }
  useEffect(() => {
    if (!loaded || !activeMergeJobs.length) return
    void mergeTickRef.current()
    /* 页面在后台时不查合并进度；切回来马上查一次 */
    const tick = () => { if (!document.hidden) void mergeTickRef.current() }
    const timer = window.setInterval(tick, 2000)
    document.addEventListener('visibilitychange', tick)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', tick)
    }
  }, [loaded, activeMergeJobs.length, id])

  /** 节点右上角「上传」：用本地图片替换这个节点的画面（素材节点同步回所属工坊） */
  const replacingRef = useRef(new Set<string>())
  const [replaceUndo, setReplaceUndo] = useState<ReplaceUndoState | null>(null)
  const replaceUndoTimer = useRef<number | null>(null)
  function showReplaceUndo(next: ReplaceUndoState) {
    if (replaceUndoTimer.current) window.clearTimeout(replaceUndoTimer.current)
    setReplaceUndo(next)
    replaceUndoTimer.current = window.setTimeout(() => setReplaceUndo(null), 8000)
  }
  useEffect(() => () => {
    if (replaceUndoTimer.current) window.clearTimeout(replaceUndoTimer.current)
  }, [])
  async function replaceNodeMedia(nodeId: string, file: File) {
    const node = nodes.find((item) => item.id === nodeId)
    if (!node) return
    if (!file.type.startsWith('image/')) {
      toast.warn('这里只能换成图片（PNG / JPG / WebP / GIF）；视频请用左侧「导入素材」')
      return
    }
    if (replacingRef.current.has(nodeId)) {
      toast.push('这张图还在上传，请稍等')
      return
    }
    const label = String(node.data.label || '图片')
    const report = (percent: number | null, error?: string) =>
      window.dispatchEvent(new CustomEvent(CANVAS_NODE_UPLOAD_EVENT, { detail: { id: nodeId, percent, error } }))
    replacingRef.current.add(nodeId)
    report(0)
    try {
      const form = new FormData()
      form.append('file', file, file.name || `替换-${Date.now()}.png`)
      form.append('project_id', id)
      const uploaded = await uploadFormWithProgress<{ asset: Asset }>('/assets/upload', form, (ratio) =>
        report(Math.min(99, Math.round(ratio * 100))))
      const asset = uploaded?.asset
      if (!asset?.url) throw new Error('服务器没有返回图片地址')
      const assetId = String(node.data.project_asset_id || '')
      if (node.data.nodeType === 'project_asset' && assetId) {
        /* 素材节点：直接改所属工坊里的素材图。C2：不进 Ctrl+Z 历史，要换回旧图用提示条上的「撤销」（会把原图写回工坊） */
        const assetPath = `/projects/${String(node.data.asset_project_id || id)}/assets/${assetId}`
        const beforeUrl = String(node.data.asset_url || node.data.previewUrl || '')
        const beforeRefs = Array.isArray(node.data.ref_urls) ? [...(node.data.ref_urls as string[])] : []
        const out = await patch<{ asset: ProjectAsset }>(assetPath, { image_url: asset.url, ref_urls: [asset.url] })
        applyWorkshopAssetOutsideHistory(nodeId, out.asset)
        showReplaceUndo({
          nodeId,
          label,
          revert: beforeUrl
            ? async () => {
                const back = await patch<{ asset: ProjectAsset }>(assetPath, { image_url: beforeUrl, ref_urls: beforeRefs.length ? beforeRefs : [beforeUrl] })
                applyWorkshopAssetOutsideHistory(nodeId, back.asset)
              }
            : () => undefined,
        })
      } else {
        setAssets((current) => (current.some((item) => item.id === asset.id) ? current : [...current, asset]))
        /* 生成节点：新图放到结果列表第一位（重新加载时优先显示它，旧结果仍保留） */
        const before: Partial<FlowData> = {
          asset_id: node.data.asset_id,
          asset_url: node.data.asset_url,
          previewUrl: node.data.previewUrl,
          status: node.data.status,
          params: node.data.params,
          run_state: node.data.run_state,
        }
        const oldIds = (node.data.run_state?.asset_ids || []).filter((item) => item !== asset.id)
        updateNode(nodeId, {
          asset_id: asset.id,
          asset_url: asset.url || undefined,
          previewUrl: asset.url || undefined,
          status: 'succeeded',
          ...(node.data.run_state || oldIds.length
            ? { run_state: { ...(node.data.run_state || {}), status: 'succeeded', asset_ids: [asset.id, ...oldIds], result_version: asset.id } as FlowData['run_state'] }
            : {}),
          ...(asset.width && asset.height ? { params: { ...node.data.params, ratio: `${asset.width}:${asset.height}` } } : {}),
        })
        showReplaceUndo({ nodeId, label, revert: () => updateNode(nodeId, before) })
      }
      report(null)
    } catch (error) {
      const reason = replaceUploadErrorText(error)
      report(null, reason)
      toast.err(`「${label}」图片上传失败：${reason}`)
    } finally {
      replacingRef.current.delete(nodeId)
    }
  }
  async function revertReplace() {
    const current = replaceUndo
    if (!current) return
    setReplaceUndo(null)
    if (replaceUndoTimer.current) window.clearTimeout(replaceUndoTimer.current)
    try {
      await current.revert()
      toast.ok(`已撤销「${current.label}」的图片替换`)
    } catch (error) {
      toast.err(`撤销失败：${friendlyError(error, '请稍后重试')}`)
    }
  }

  /* 节点标题改名：普通节点改画布里的名字，素材节点同时改所属工坊里的素材名 */
  const renameRef = useRef<(nodeId: string, label: string) => void>(() => undefined)
  renameRef.current = (nodeId, label) => {
    const node = nodes.find((item) => item.id === nodeId)
    if (!node) return
    if (node.data.nodeType === 'project_asset' && node.data.project_asset_id) saveProjectAsset(nodeId, { name: label })
    else updateNode(nodeId, { label })
  }
  useEffect(() => {
    const onRename = (event: Event) => {
      const detail = (event as CustomEvent<{ id: string; label: string }>).detail
      if (detail?.id && detail.label) renameRef.current(detail.id, detail.label)
    }
    window.addEventListener(CANVAS_NODE_RENAME_EVENT, onRename)
    return () => window.removeEventListener(CANVAS_NODE_RENAME_EVENT, onRename)
  }, [])

  /** 标注保存：replace 覆盖原节点（素材节点会同步回所属工坊），new 另存为新素材节点 */
  async function confirmAnnotate(blob: Blob, mode: 'replace' | 'new') {
    const dialog = mediaDialog
    const source = dialog ? nodes.find((node) => node.id === dialog.nodeId) : null
    if (!dialog || !source) return
    const name = String(source.data.label || '素材')
    const fileName = `${name}-标注-${Date.now()}.png`
    if (mode === 'replace' && source.data.nodeType === 'project_asset' && source.data.project_asset_id) {
      await uploadProjectAssetMedia(source.id, new File([blob], fileName, { type: 'image/png' }), 'image')
      setMediaDialog(null)
      return
    }
    await withMediaBusy('保存标注', async () => {
      const asset = await uploadDerivedBlob(blob, fileName)
      if (mode === 'new') {
        placeDerivedAssets(source, [{ asset, label: `${name} · 标注` }])
      } else {
        setAssets((current) => (current.some((item) => item.id === asset.id) ? current : [...current, asset]))
        updateNode(source.id, {
          asset_id: asset.id,
          asset_url: asset.url || undefined,
          previewUrl: asset.url || undefined,
        })
        toast.ok('标注已保存到这个节点')
      }
      setMediaDialog(null)
    })
  }

  async function confirmCrop(rect: NormRect) {
    const dialog = mediaDialog
    const source = dialog ? nodes.find((node) => node.id === dialog.nodeId) : null
    if (!dialog || !source) return
    await withMediaBusy('裁切', async () => {
      const bitmap = await loadBitmap(dialog.src)
      const blob = await cropBitmap(bitmap, rect)
      bitmap.close()
      const label = `${String(source.data.label || '素材')} · 裁切`
      placeDerivedAssets(source, [{ asset: await uploadDerivedBlob(blob, `${label}.png`), label }])
      setMediaDialog(null)
    })
  }

  async function confirmTrim(start: number, end: number) {
    const dialog = mediaDialog
    const source = dialog ? nodes.find((node) => node.id === dialog.nodeId) : null
    if (!dialog || !source) return
    await withMediaBusy('剪辑', async () => {
      const label = `${String(source.data.label || '视频')} · ${start.toFixed(1)}–${end.toFixed(1)}s`
      const asset = await derivedMediaAsset('media', {
        url: dialog.src, op: 'trim', start_sec: start, end_sec: end,
      }, label)
      placeDerivedAssets(source, [{ asset, label }])
      setMediaDialog(null)
    })
  }

  /* ---------- 剧本工坊：一张画布可以挂多个工坊，每个工坊就是一个剧本项目 ----------
     · 主工坊 = 本项目（节点 script:card），额外工坊 = workshop:<项目 id>
     · 工坊的素材 / 分镜生成到画布后，用关系线连回所属工坊
     · 素材节点直接读写所属项目的素材（asset_project_id），画布里改 = 工坊里改
     · 打开剧本 = 画布内嵌工作台（抽屉），关掉后画布就地同步，不会丢未保存的布局 */
  type WorkshopDrawerState = { projectId: string; title: string; src: string }
  const [workshopDrawer, setWorkshopDrawer] = useState<WorkshopDrawerState | null>(null)
  const [workshopDialog, setWorkshopDialog] = useState<{ position: XYPosition } | null>(null)
  const [workshopName, setWorkshopName] = useState('')
  const [workshopTab, setWorkshopTab] = useState<'new' | 'link'>('new')
  const [linkCandidates, setLinkCandidates] = useState<Project[] | null>(null)
  const [linkQuery, setLinkQuery] = useState('')
  const [workshopBusy, setWorkshopBusy] = useState(false)
  const workshopSnapshots = useRef(new Map<string, WorkshopSnapshot>())

  function workshopIdOfNode(nodeId: string): string | null {
    if (nodeId === SCRIPT_CARD_ID) return id || null
    if (nodeId.startsWith(WORKSHOP_NODE_PREFIX)) return nodeId.slice(WORKSHOP_NODE_PREFIX.length) || null
    return null
  }

  function workshopCardId(projectId: string) {
    return projectId === id ? SCRIPT_CARD_ID : `${WORKSHOP_NODE_PREFIX}${projectId}`
  }

  function mergeAssetPool(extra: Asset[]) {
    if (!extra.length) return
    setAssets((current) => {
      const known = new Set(current.map((asset) => asset.id))
      const fresh: Asset[] = []
      for (const asset of extra) {
        if (known.has(asset.id)) continue
        known.add(asset.id)
        fresh.push(asset)
      }
      return fresh.length ? [...current, ...fresh] : current
    })
  }

  async function fetchWorkshop(projectId: string): Promise<WorkshopSnapshot> {
    const [projectOut, script, projectAssetOut, assetOut] = await Promise.all([
      get<{ project: Project }>(`/projects/${projectId}`),
      get<ScriptLite>(`/projects/${projectId}/script`, { include_raw: false }).catch(() => null),
      get<ListOut<ProjectAsset>>(`/projects/${projectId}/assets`),
      get<ListOut<Asset>>('/assets', { project_id: projectId, limit: 200 }).catch(() => null),
    ])
    const snapshot: WorkshopSnapshot = {
      project: projectOut.project,
      script,
      projectAssets: projectAssetOut.items || [],
      assets: assetOut?.items || [],
    }
    workshopSnapshots.current.set(projectId, snapshot)
    return snapshot
  }

  /** 同步额外工坊：卡片信息 + 画布上属于它的素材节点（不动位置） */
  async function refreshWorkshops(only?: string[]) {
    const ids = only?.length
      ? only.filter((projectId) => projectId && projectId !== id)
      : [...new Set(
          liveGraphRef.current.nodes
            .map((node) => workshopIdOfNode(node.id))
            .filter((projectId): projectId is string => Boolean(projectId) && projectId !== id),
        )]
    if (!ids.length) return
    const [results, failureOut] = await Promise.all([
      Promise.all(ids.map(async (projectId) => {
        try {
          return [projectId, await fetchWorkshop(projectId)] as const
        } catch {
          return [projectId, null] as const
        }
      })),
      /* 一次请求批量取这些工坊的素材失败原因；后端还没这个参数（没重启）时没有 workshop_failures，保留原值 */
      id
        ? get<{ workshop_failures?: Record<string, AssetFailureMap> }>(
            `/projects/${id}/canvas/failures`,
            { workshops: ids.join(',') },
          ).catch(() => null)
        : Promise.resolve(null),
    ])
    const workshopFailures = failureOut?.workshop_failures
    const live = new Map<string, WorkshopSnapshot>()
    for (const [projectId, snapshot] of results) if (snapshot) live.set(projectId, snapshot)
    if (!live.size) return
    mergeAssetPool([...live.values()].flatMap((snapshot) => snapshot.assets))
    setNodes((current) => current.map((node) => {
      const projectId = workshopIdOfNode(node.id)
      const snapshot = projectId ? live.get(projectId) : undefined
      if (snapshot && projectId !== id) {
        return {
          ...node,
          data: {
            ...node.data,
            ...workshopCardFields(snapshot.script, snapshot.projectAssets, snapshot.project.title),
            nodeType: 'prompt',
          },
        }
      }
      const assetProject = String(node.data.asset_project_id || '')
      const owner = assetProject ? live.get(assetProject) : undefined
      if (owner && node.data.project_asset_id) {
        const asset = owner.projectAssets.find((item) => item.id === node.data.project_asset_id)
        if (asset) {
          const merged = mergeProjectAssetNodeData(node, asset)
          if (!workshopFailures) return merged
          return {
            ...merged,
            data: { ...merged.data, last_failure: workshopFailures[assetProject]?.[asset.id] },
          }
        }
      }
      return node
    }))
  }
  refreshWorkshopsRef.current = () => refreshWorkshops()

  /** 主工坊（本项目）在抽屉里改完后：只刷新素材和剧本卡片，不重读画布，避免冲掉还没保存的摆放 */
  async function refreshHostWorkshop() {
    if (!id) return
    const [projectAssetOut, scriptOut, assetOut, failureOut] = await Promise.all([
      get<ListOut<ProjectAsset>>(`/projects/${id}/assets`),
      get<ScriptLite>(`/projects/${id}/script`, { include_raw: false }).catch(() => null),
      get<ListOut<Asset>>('/assets', { project_id: id, limit: 200 }).catch(() => null),
      /* 抽屉里重出失败后顺手取失败原因；接口不可用时保留节点上原有的 */
      get<{ asset_failures?: AssetFailureMap }>(`/projects/${id}/canvas/failures`).catch(() => null),
    ])
    const items = projectAssetOut.items || []
    setProjectAssets(items)
    mergeAssetPool(assetOut?.items || [])
    const title = project?.title || ''
    let created = false
    setNodes((current) => {
      const merged = mergeScriptCardNode(
        mergeProjectAssetNodes(current, items, failureOut?.asset_failures),
        scriptOut,
        items,
        title,
      )
      created = merged.created
      return merged.nodes
    })
    window.setTimeout(() => {
      if (created) arrangeAssetGroups(true)
    }, 60)
  }

  /**
   * 规划某个额外工坊的素材节点：已有的保留（rearrange 时重新排成角色 / 场景 / 道具三组），
   * 缺的补上。纯计算，返回要写回画布的节点和「项目素材 id → 节点 id」映射。
   */
  function planWorkshopAssets(projectId: string, snapshot: WorkshopSnapshot, current: FlowNode[], rearrange: boolean) {
    const existingByAsset = new Map(
      current
        .filter((node) => node.data.nodeType === 'project_asset' && node.data.asset_project_id === projectId && node.data.project_asset_id)
        .map((node) => [String(node.data.project_asset_id), node]),
    )
    const listed = snapshot.projectAssets.filter((asset) => ['character', 'scene', 'prop'].includes(asset.kind))
    const missing = listed.filter((asset) => !existingByAsset.has(asset.id))
    const mapping = new Map<string, string>()
    for (const [assetId, node] of existingByAsset) mapping.set(assetId, node.id)
    const doLayout = rearrange || missing.length > 0
    const upserts: FlowNode[] = []
    const groups: FlowNode[] = []
    if (!doLayout) return { upserts, groups, mapping, created: 0 }
    const card = current.find((node) => node.id === workshopCardId(projectId))
    const sample = mergeProjectAssetNodeData({
      id: 'sample', type: 'canvasNode', position: { x: 0, y: 0 },
      data: { ...initialNodeData('project_asset'), nodeType: 'project_asset', params: { ratio: '16:9' } },
    }, listed[0] || snapshot.projectAssets[0] || ({ id: 'sample', kind: 'scene', name: '', ref_urls: [] } as unknown as ProjectAsset))
    const size = estimatedSize(sample as never)
    const cellW = size.width + 60
    const cellH = size.height + 130
    const KINDS: Array<[string, string]> = [['character', '角色组'], ['scene', '场景组'], ['prop', '道具组']]
    const plan = KINDS.map(([kind, label]) => {
      const members = listed
        .filter((asset) => asset.kind === kind)
        .sort((left, right) => left.sort_order - right.sort_order || left.name.localeCompare(right.name, 'zh-CN'))
      const cols = kind === 'character' ? Math.min(2, members.length) : members.length > 3 ? 2 : 1
      return { kind, label, members, cols }
    }).filter((item) => item.members.length)
    const planWidth = plan.reduce((total, item) => total + item.cols * cellW + 160, 0)
    const planHeight = Math.max(0, ...plan.map((item) => Math.ceil(item.members.length / item.cols) * cellH + 64))
    const own = new Set([
      ...existingByAsset.values(),
    ].map((node) => node.id))
    const avoid = current.filter((node) =>
      !own.has(node.id) && !node.id.startsWith(`group:ws:${projectId}:`) && node.id !== card?.id)
    const origin = findFreeSpot(
      card ? card.position.x + 400 + 180 : workflowStartPosition(current).x,
      card ? card.position.y - 40 : 100,
      planWidth,
      planHeight,
      avoid,
    )
    let x = origin.x
    let created = 0
    for (const item of plan) {
      const memberIds: string[] = []
      item.members.forEach((asset, index) => {
        const position = {
          x: x + 40 + (index % item.cols) * cellW,
          y: origin.y + 64 + Math.floor(index / item.cols) * cellH,
        }
        const existing = existingByAsset.get(asset.id)
        const base: FlowNode = existing
          ? { ...existing, position }
          : {
              id: `ws-asset:${asset.id}`,
              type: 'canvasNode',
              position,
              data: {
                ...initialNodeData('project_asset'),
                nodeType: 'project_asset',
                params: { ratio: '16:9' },
                asset_project_id: projectId,
              },
              zIndex: 1,
            }
        if (!existing) created += 1
        const node = mergeProjectAssetNodeData(base, asset)
        node.data = { ...node.data, asset_project_id: projectId }
        upserts.push(node)
        memberIds.push(node.id)
        mapping.set(asset.id, node.id)
      })
      groups.push({
        id: `group:ws:${projectId}:${item.kind}`,
        type: 'canvasNode',
        position: { x, y: origin.y },
        data: {
          ...initialNodeData('group'),
          nodeType: 'group',
          label: item.label,
          workshop_project_id: projectId,
          group_member_ids: memberIds,
          width: item.cols * cellW + 40,
          height: Math.ceil(item.members.length / item.cols) * cellH + 64,
        },
        zIndex: 0,
      })
      x += item.cols * cellW + 160
    }
    return { upserts, groups, mapping, created }
  }

  function applyWorkshopPlan(projectId: string, plan: ReturnType<typeof planWorkshopAssets>, extra: FlowNode[] = []) {
    const upsertById = new Map(plan.upserts.map((node) => [node.id, node]))
    const extraIds = new Set(extra.map((node) => node.id))
    setNodes((current) => {
      const next: FlowNode[] = []
      for (const node of current) {
        if (plan.groups.length && node.id.startsWith(`group:ws:${projectId}:`)) continue
        if (extraIds.has(node.id)) continue
        const update = upsertById.get(node.id)
        if (update) {
          next.push({ ...update, selected: node.selected })
          upsertById.delete(node.id)
        } else next.push(node)
      }
      return [...next, ...upsertById.values(), ...plan.groups, ...extra]
    })
  }

  async function syncWorkshopAssets(projectId: string, rearrange: boolean) {
    let snapshot: WorkshopSnapshot
    try {
      snapshot = await fetchWorkshop(projectId)
    } catch (error) {
      toast.err((error as Error).message)
      return
    }
    mergeAssetPool(snapshot.assets)
    const plan = planWorkshopAssets(projectId, snapshot, liveGraphRef.current.nodes, rearrange)
    if (!plan.upserts.length && !plan.groups.length) {
      toast.push('这个工坊还没有素材，先在工坊里提取角色 / 场景 / 道具')
      return
    }
    applyWorkshopPlan(projectId, plan)
    window.setTimeout(() => {
      void flowRef.current?.fitView({
        nodes: [workshopCardId(projectId), ...plan.groups.map((group) => group.id)].map((nodeId) => ({ id: nodeId })),
        padding: 0.18,
        duration: 260,
      })
    }, 80)
    toast.ok(plan.created ? `已把 ${plan.created} 个素材放上画布并按角色 / 场景 / 道具分组` : '素材已重新整理')
  }

  /**
   * 画布提示词 → 工坊原文：画布把「名字[creative-asset:id]」拆成了素材小标签（layout），
   * 写回前按位置还原成工坊的标记格式；画布里引用的非项目素材工坊认不出，只保留文字。
   */
  function storyPromptForWorkshop(data: FlowData, projectId: string, pool: Asset[] = assets): string {
    const prompt = String(data.prompt || '')
    const layout = Array.isArray(data.prompt_reference_layout) ? [...data.prompt_reference_layout] : []
    if (!layout.length) return prompt
    const owned = projectId === id ? projectAssets : workshopSnapshots.current.get(projectId)?.projectAssets || []
    const urlKeyOf = new Map(pool.map((asset) => [asset.id, mediaUrlKey(asset.url || asset.thumbnail_url)]))
    const resolve = (assetId: string) => {
      if (assetId.startsWith('canvas:asset:')) return owned.find((item) => item.id === assetId.slice('canvas:asset:'.length))
      const key = urlKeyOf.get(assetId)
      return owned.find((item) => item.asset_id === assetId || (key && item.image_url && mediaUrlKey(item.image_url) === key))
    }
    let out = ''
    let cursor = 0
    for (const item of layout.sort((left, right) => left.offset - right.offset)) {
      const offset = Math.max(cursor, Math.min(prompt.length, item.offset))
      out += prompt.slice(cursor, offset)
      cursor = offset
      const owner = resolve(String(item.assetId))
      if (owner) out += `${owner.name}[creative-asset:${owner.id}]`
      else {
        /* 对不上项目素材时不能整段丢掉（片段 01、05 的人名和引用就是这样丢的）：
           先用画布素材的名字回找项目素材，找不到也至少保留名字 */
        const canvasAsset = pool.find((asset) => asset.id === String(item.assetId))
        const name = String(canvasAsset?.title || '').split(' · ')[0].trim()
        const byName = name ? owned.find((asset) => asset.name === name) : undefined
        if (byName) out += `${byName.name}[creative-asset:${byName.id}]`
        else if (name) out += name
      }
    }
    return out + prompt.slice(cursor)
  }

  /* 冲突提示只报一次：同一条分镜同一版草稿不反复弹 */
  const storyClipConflicts = useRef(new Set<string>())
  async function syncStoryClips(source: FlowNode[]) {
    /* 只看「导入时的还原稿」和「现在的还原稿」是否不同，不会因为格式差异误写 */
    const pending = source.flatMap((node) => {
      if (!node.data.story_clip_id || typeof node.data.story_prompt_serialized !== 'string') return []
      const projectId = String(node.data.story_project_id || id)
      const serialized = storyPromptForWorkshop(node.data, projectId)
      return serialized === node.data.story_prompt_serialized ? [] : [{ node, projectId, serialized }]
    })
    if (!pending.length) return
    const synced = new Map<string, { prompt: string; serialized: string }>()
    for (const { node, projectId, serialized } of pending) {
      const clipId = String(node.data.story_clip_id)
      const prompt = serialized
      const key = `${clipId}:${prompt}`
      if (storyClipConflicts.current.has(key)) continue
      const url = `/projects/${projectId}/clips/${clipId}`
      try {
        const { clip } = await get<{ clip: { prompt: string | null; version: number } }>(url)
        const current = String(clip.prompt || '')
        const baseline = String(node.data.story_prompt_raw ?? '')
        if (current !== prompt) {
          /* 画布稿的素材标记比工坊少一半以上：多半是还原时丢了引用，不自动覆盖，交给用户核对 */
          const marks = (text: string) => (text.match(/\[creative-asset:[^\]]+\]/g) || []).length
          if (marks(current) >= 2 && marks(prompt) * 2 < marks(current)) {
            storyClipConflicts.current.add(key)
            toast.warn(`「${String(node.data.label || '分镜')}」画布这版少了素材引用，没有覆盖工坊。请在工坊里核对`)
            continue
          }
          if (current !== baseline) {
            storyClipConflicts.current.add(key)
            toast.warn(`「${String(node.data.label || '分镜')}」在工坊里也改过，画布这版没有覆盖。点节点左上角序号进工坊核对`)
            continue
          }
          await patch(url, { prompt, expected_version: clip.version })
        }
        synced.set(node.id, { prompt: String(node.data.prompt || ''), serialized })
      } catch (error) {
        /* 分镜已在工坊里删掉：不再重试；其他错误留到下次保存 */
        if (error instanceof ApiError && (error.status === 404 || error.status === 409)) {
          storyClipConflicts.current.add(key)
          if (error.status === 409) toast.warn(`「${String(node.data.label || '分镜')}」工坊版本已更新，画布这版没有覆盖`)
        }
      }
    }
    if (!synced.size) return
    setNodes((current) => current.map((node) => {
      const done = synced.get(node.id)
      return done && node.data.prompt === done.prompt
        ? {
            ...node,
            data: {
              ...node.data,
              story_prompt: done.prompt,
              story_prompt_raw: done.serialized,
              story_prompt_serialized: done.serialized,
            },
          }
        : node
    }))
  }
  syncStoryClipsRef.current = syncStoryClips

  /** 工坊里改过的分镜同步回画布：只更新画布里没改过的节点，新增的分镜补进对应分组 */
  async function syncEpisodeGroups(projectId?: string) {
    const groups = liveGraphRef.current.nodes.filter((node) =>
      node.id.startsWith('group:episode:') &&
      (!projectId || String(node.data.workshop_project_id || id) === projectId))
    let touched = 0
    for (const group of groups) {
      touched += await importEpisodeToCanvas(
        group.id.slice('group:episode:'.length),
        String(group.data.workshop_project_id || id),
        { quiet: true },
      )
    }
    return touched
  }
  syncEpisodeGroupsRef.current = syncEpisodeGroups

  async function openWorkshopDrawer(projectId: string, focus?: { episode?: string; clip?: string }) {
    /* 先把画布上没保存的改动（包括分镜提示词）落盘，工坊打开时看到的就是最新稿 */
    await persist().catch(() => undefined)
    const query = new URLSearchParams({ embed: '1' })
    if (id) query.set('host', id)
    if (focus?.episode) query.set('episode', focus.episode)
    if (focus?.clip) query.set('clip', focus.clip)
    document.querySelectorAll<HTMLMediaElement>('video, audio').forEach((media) => media.pause())
    const card = liveGraphRef.current.nodes.find((node) => node.id === workshopCardId(projectId))
    setWorkshopDrawer({
      projectId,
      title: String(card?.data.script_title || (projectId === id ? project?.title : '') || '剧本工坊'),
      src: `${window.shotfilmDesktop ? '/index.html#' : ''}/comic/${projectId}?${query}`,
    })
  }

  async function closeWorkshopDrawer(openInWorkspace = false) {
    const projectId = workshopDrawer?.projectId
    if (!projectId) return false
    // 直接移除 iframe 不会触发工坊内的 React 卸载保存。
    if (window.shotfilmDesktop?.flushEditors && !await window.shotfilmDesktop.flushEditors()) {
      toast.warn('还有修改未保存，请检查剧本和画布后重试')
      return false
    }
    setWorkshopDrawer(null)
    if (openInWorkspace) {
      nav(`/comic/${projectId}`)
      return true
    }
    try {
      if (projectId === id) await refreshHostWorkshop()
      else await refreshWorkshops([projectId])
      const touched = await syncEpisodeGroups(projectId)
      if (touched) toast.ok(`已从工坊同步 ${touched} 个分镜`)
    } catch (error) {
      toast.err((error as Error).message)
    }
    return true
  }

  /* 内嵌工作台发来的消息：关闭 / 把某一集分镜放上画布 */
  const workshopMessageRef = useRef<(message: { type?: string; projectId?: string; episodeId?: string }) => void>(() => undefined)
  workshopMessageRef.current = (message) => {
    if (message.type === 'close') void closeWorkshopDrawer()
    else if (message.type === 'import-episode' && message.projectId && message.episodeId) {
      const projectId: string = message.projectId
      const episodeId: string = message.episodeId
      void closeWorkshopDrawer().then(closed => {
        if (closed) void importEpisodeToCanvas(episodeId, projectId)
      })
    }
  }
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return
      const message = event.data as { source?: string; type?: string; projectId?: string; episodeId?: string } | null
      if (!message || message.source !== 'shotfilm-workshop') return
      workshopMessageRef.current(message)
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [])
  useEffect(() => {
    if (!workshopDrawer) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') void closeWorkshopDrawer()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workshopDrawer])

  function canvasCenterPosition(): XYPosition {
    const stage = stageRef.current
    return stage
      ? {
          x: (stage.clientWidth / 2 - viewportRef.current.x) / viewportRef.current.zoom - 200,
          y: (stage.clientHeight / 2 - viewportRef.current.y) / viewportRef.current.zoom - 110,
        }
      : { x: 320, y: 180 }
  }

  function openWorkshopDialog(position?: XYPosition) {
    setWorkshopName('')
    setWorkshopTab('new')
    setLinkQuery('')
    setWorkshopDialog({ position: position || canvasCenterPosition() })
    if (!linkCandidates) {
      void get<ListOut<Project>>('/projects', { limit: 100 })
        .then((out) => setLinkCandidates((out.items || []).filter((item) => item.id !== id && item.status !== 'deleted')))
        .catch(() => setLinkCandidates([]))
    }
  }

  function addWorkshopCard(target: Project, position: XYPosition) {
    const nodeId = workshopCardId(target.id)
    if (liveGraphRef.current.nodes.some((node) => node.id === nodeId)) {
      toast.push('这个剧本工坊已经在画布上了')
      window.requestAnimationFrame(() => focusCanvasNode(nodeId))
      return false
    }
    /* 落点被占了就往下找空地，别压住已有的分组 */
    const spot = findFreeSpot(position.x, position.y, 420, 300, liveGraphRef.current.nodes)
    const card: FlowNode = {
      id: nodeId,
      type: 'canvasNode',
      position: spot,
      data: {
        ...initialNodeData('prompt'),
        ...workshopCardFields(null, [], target.title),
        nodeType: 'prompt',
      },
      selected: true,
      zIndex: 2,
    }
    setNodes((current) => [...current.map((node) => (node.selected ? { ...node, selected: false } : node)), card])
    setSelectedId(nodeId)
    if (spot.x !== position.x || spot.y !== position.y) positionCanvasNode(nodeId)
    window.setTimeout(() => void refreshWorkshops([target.id]), 30)
    return true
  }

  async function createWorkshop() {
    const dialog = workshopDialog
    if (!dialog || workshopBusy) return
    const count = liveGraphRef.current.nodes.filter((node) => node.id.startsWith(WORKSHOP_NODE_PREFIX)).length
    const title = workshopName.trim() || `剧本工坊 ${count + 2}`
    setWorkshopBusy(true)
    try {
      const cfg = (project?.config || {}) as Record<string, unknown>
      /* 新工坊沿用本画布项目的风格、画幅和模型，进去直接写故事 */
      const out = await post<{ project: Project }>('/projects', {
        title,
        type: project?.type || 'lishi_gudai',
        prod_style: project?.prod_style || '3d',
        shot_tier: project?.shot_tier || 10,
        config: {
          stage: 'script',
          style_key: cfg.style_key,
          style_prompt: cfg.style_prompt,
          style_negative: cfg.style_negative,
          aspect_ratio: cfg.aspect_ratio,
          resolution: cfg.resolution,
          text_model: cfg.text_model,
          image_model: cfg.image_model,
          video_model: cfg.video_model,
          script_mode: cfg.script_mode,
          source: 'canvas-workshop',
          workshop_host: id,
        },
      })
      setLinkCandidates((current) => (current ? [out.project, ...current] : current))
      if (addWorkshopCard(out.project, dialog.position)) {
        setWorkshopDialog(null)
        toast.ok('剧本工坊已创建，先在工坊里写故事吧')
        void openWorkshopDrawer(out.project.id)
      }
    } catch (error) {
      toast.err((error as Error).message)
    } finally {
      setWorkshopBusy(false)
    }
  }

  function linkWorkshop(target: Project) {
    const dialog = workshopDialog
    if (!dialog) return
    if (addWorkshopCard(target, dialog.position)) {
      setWorkshopDialog(null)
      toast.ok(`已关联「${target.title}」，点卡片上的集数可以把分镜放上画布`)
    }
  }

  /** 剧本工坊 → 素材组 / 分镜组 的关系线（只显示，不参与生成） */
  const workshopLinks = useMemo<CanvasLink[]>(() => {
    const cards = new Set(
      nodes.filter((node) => node.id === SCRIPT_CARD_ID || node.id.startsWith(WORKSHOP_NODE_PREFIX)).map((node) => node.id),
    )
    const out: CanvasLink[] = []
    /* 派生关系线（虚线、不可点）：宫格裁剪的分组 ← 原图，合并视频 ← 各段原视频（标第几段） */
    const present = new Set(nodes.map((node) => node.id))
    for (const node of nodes) {
      const mergedFrom = node.data.merged_from
      if (Array.isArray(mergedFrom)) {
        mergedFrom.forEach((sourceId, index) => {
          const source = String(sourceId)
          if (present.has(source)) out.push({ id: `link:merge:${source}:${node.id}`, source, target: node.id, label: `第 ${index + 1} 段` })
        })
      }
      const derivedFrom = typeof node.data.derived_from === 'string' ? node.data.derived_from : ''
      if (node.data.nodeType === 'group' && derivedFrom && present.has(derivedFrom)) {
        out.push({ id: `link:grid:${derivedFrom}:${node.id}`, source: derivedFrom, target: node.id, label: '宫格' })
      }
    }
    if (!cards.size) return out
    for (const node of nodes) {
      if (node.data.nodeType !== 'group') continue
      let projectId = ''
      let label = ''
      if (node.id.startsWith('group:assets:')) {
        projectId = id || ''
        label = '素材'
      } else if (node.id.startsWith('group:ws:')) {
        projectId = node.id.split(':')[2] || ''
        label = '素材'
      } else if (node.id.startsWith('group:episode:')) {
        projectId = String(node.data.workshop_project_id || id || '')
        label = '分镜'
      }
      if (!projectId) continue
      const cardId = projectId === id ? SCRIPT_CARD_ID : `${WORKSHOP_NODE_PREFIX}${projectId}`
      if (!cards.has(cardId)) continue
      out.push({ id: `link:${cardId}:${node.id}`, source: cardId, target: node.id, label })
    }
    return out
  }, [nodes, id])

  /** 剧本卡和整张剧本画布共用一次排版，手工节点不参与素材整理。 */
  function arrangeAssetGroups(quiet = false, whole = false) {
    const { nodes: current, edges: links } = liveGraphRef.current
    const ratios = resolvedAspectRatios(current as never, links as never)
    const plan = layoutWorkshop(current, id, node => estimatedSize(node as never, ratios.get(node.id)))
    if (!plan || (whole && plan.others)) {
      if (!quiet && !whole) toast.push('画布里还没有可整理的项目素材')
      return false
    }
    const before = canvasPersistenceSnapshot(current.map(toGraphNode), links.map(toGraphEdge))
    const changed = before !== canvasPersistenceSnapshot(plan.nodes.map(toGraphNode), links.map(toGraphEdge))
    if (changed) {
      if (!quiet) {
        settleHistory()
        const past = [...historyRef.current.past, historyPoint(before, current)].slice(-HISTORY_LIMIT)
        historyRef.current = { past, future: [] }
        setHistoryCounts({ undo: past.length, redo: 0 })
        applyingHistoryRef.current = true
      }
      setNodes(plan.nodes)
    }
    if (!quiet && selectedId === SCRIPT_CARD_ID) setSelectedId(null)
    window.requestAnimationFrame(() => {
      void flowRef.current?.fitView({
        nodes: plan.fitIds.map(id => ({ id })), padding: 0.11, maxZoom: 1, duration: 260,
      })
    })
    if (!quiet) {
      const clips = plan.clipCount ? `、${plan.clipCount} 个片段` : ''
      toast.ok(changed ? `已整理 ${plan.assetCount} 个素材${clips}（Ctrl+Z 可撤销）` : '节点已经排好了')
    }
    return true
  }

  useEffect(() => {
    if (!loaded || !pendingArrangeRef.current) return
    pendingArrangeRef.current = false
    const timer = window.setTimeout(() => arrangeAssetGroups(true), 120)
    return () => window.clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded])

  /**
   * 把某个剧本工坊的一集分镜放上画布（参考 libtv：一集一个分组，4 列网格，「分镜视频 N」）。
   * 每个片段一个视频节点，带提示词、时长、画幅、模型，并自动连好素材参考线；
   * 已经在画布上的片段就地更新提示词（只要你没在画布里改过它），不会重复创建。
   */
  async function importEpisodeToCanvas(
    episodeId: string,
    workshopProjectId?: string,
    options: { quiet?: boolean } = {},
  ): Promise<number> {
    const quiet = Boolean(options.quiet)
    const projectId = workshopProjectId || id
    if (!projectId) return 0
    type ClipLite = {
      id: string
      index: number
      title?: string
      prompt: string | null
      duration_sec: number
      referenced_asset_ids?: string[]
    }
    type ClipsOut = { episode: { id: string; index: number; title?: string }; items: ClipLite[] }
    const isHost = projectId === id
    let out: ClipsOut
    let snapshot: WorkshopSnapshot | null = null
    try {
      ;[out, snapshot] = await Promise.all([
        get<ClipsOut>(`/projects/${projectId}/episodes/${episodeId}/clips`),
        isHost ? Promise.resolve(null) : fetchWorkshop(projectId),
      ])
    } catch (error) {
      if (!quiet) toast.err((error as Error).message)
      return 0
    }
    const clips = [...(out.items || [])].sort((left, right) => left.index - right.index)
    if (!clips.length) {
      if (!quiet) toast.warn('这一集还没有分镜，先在工坊的「分镜脚本」里拆分镜')
      return 0
    }
    const ownerProject = isHost ? project : snapshot?.project || null
    const ownerAssets = isHost ? projectAssets : snapshot?.projectAssets || []
    const ownerPool = isHost ? assets : [...assets, ...(snapshot?.assets || [])]
    if (snapshot) mergeAssetPool(snapshot.assets)
    const cfg = (ownerProject?.config || {}) as Record<string, unknown>
    const ratio = String(cfg.aspect_ratio || '16:9')
    const resolution = String(cfg.resolution || '720p')
    const videoModel = typeof cfg.video_model === 'string' ? cfg.video_model : ''
    const epNo = out.episode?.index ?? 1
    const current = liveGraphRef.current.nodes

    /* 素材节点：主项目用已有的 asset:<id>；其他工坊先把缺的素材补上画布 */
    const assetPlan = snapshot ? planWorkshopAssets(projectId, snapshot, current, false) : null
    const assetNodeByProjectAsset = assetPlan
      ? assetPlan.mapping
      : new Map(
          current
            .filter((node) => node.data.nodeType === 'project_asset' && node.data.project_asset_id && !node.data.asset_project_id)
            .map((node) => [String(node.data.project_asset_id), node.id]),
        )
    const planned = assetPlan ? [...current.filter((node) => !assetPlan.upserts.some((item) => item.id === node.id)), ...assetPlan.upserts, ...assetPlan.groups] : current
    const byId = new Map(planned.map((node) => [node.id, node]))

    const sample: FlowNode = {
      id: 'sample', type: 'canvasNode', position: { x: 0, y: 0 },
      data: { ...initialNodeData('video_generation'), nodeType: 'video_generation', params: { ratio } },
    }
    const size = estimatedSize(sample as never)
    const cols = Math.min(4, clips.length)
    const cellW = size.width + 70
    const cellH = size.height + 110
    const groupW = cols * cellW + 40
    const groupH = Math.ceil(clips.length / cols) * cellH + 64
    const groupId = `group:episode:${episodeId}`
    const previousGroup = byId.get(groupId)
    const card = byId.get(workshopCardId(projectId))
    const origin = previousGroup?.position || findFreeSpot(
      card ? card.position.x : workflowStartPosition(planned).x,
      card ? card.position.y + estimatedSize(card as never).height + 200 : 100,
      groupW,
      groupH,
      planned.filter((node) => node.id !== groupId),
    )

    const created: FlowNode[] = []
    const updated = new Map<string, Partial<FlowData>>()
    const newEdges: Edge[] = []
    const memberIds: string[] = []
    /* 放上过画布的分镜：自动同步时，用户在画布里删掉的不再补回来 */
    const knownClipIds = new Set((previousGroup?.data.story_clip_ids as string[] | undefined) || [])
    let reused = 0
    clips.forEach((clip, index) => {
      const order = index + 1
      const projected = `workspace-video:clip:${clip.id}`
      const nodeId = `ep-video:${clip.id}`
      const rawPrompt = String(clip.prompt || '').trim()
      const base: FlowData = {
        ...initialNodeData('video_generation'),
        nodeType: 'video_generation',
        /* 和工作台同一个叫法「片段 01」；画布里已有节点的名字不动（见下方 existing 分支） */
        label: clipDisplayName(order),
        prompt: rawPrompt,
        source_prompt: rawPrompt,
        params: { ratio, resolution, duration: Math.max(2, Math.round(Number(clip.duration_sec) || 5)) },
        ...(videoModel ? { model_str: videoModel } : {}),
        story_project_id: projectId,
        story_clip_id: clip.id,
        story_clip_index: order,
        story_episode_id: episodeId,
      }
      const normalized = normalizeLegacyPromptReferences(base, [], new Map(), ownerPool, ownerAssets)
      const prompt = normalized ? normalized.prompt : rawPrompt
      const data: FlowData = normalized
        ? {
            ...base,
            prompt,
            source_prompt: prompt,
            prompt_reference_layout_version: PROMPT_REFERENCE_LAYOUT_VERSION,
            prompt_reference_layout: normalized.layout,
          }
        : base
      data.story_prompt = prompt
      /* 工坊里的原文：画布改稿写回时用来判断工坊那边是不是也改过 */
      data.story_prompt_raw = rawPrompt
      data.story_prompt_serialized = storyPromptForWorkshop(data, projectId, ownerPool)
      const existing = byId.get(nodeId) || byId.get(projected)
      if (existing) {
        memberIds.push(existing.id)
        reused += 1
        /* 画布里没改过的分镜跟着工坊更新；改过的保留画布版本 */
        const untouched = typeof existing.data.story_prompt_serialized === 'string'
          ? storyPromptForWorkshop(existing.data, projectId, ownerPool) === existing.data.story_prompt_serialized
          : !existing.data.story_prompt || existing.data.story_prompt === existing.data.prompt
        if (existing.id === nodeId) {
          updated.set(nodeId, untouched
            ? { ...data, label: existing.data.label || data.label, params: { ...existing.data.params, ...data.params } }
            : { label: existing.data.label || data.label, story_clip_index: order, story_project_id: projectId })
        }
        return
      }
      if (quiet && knownClipIds.has(clip.id)) return
      created.push({
        id: nodeId,
        type: 'canvasNode',
        position: {
          x: origin.x + 40 + (index % cols) * cellW,
          y: origin.y + 64 + Math.floor(index / cols) * cellH,
        },
        data,
      })
      memberIds.push(nodeId)
      for (const assetId of [...new Set(clip.referenced_asset_ids || [])]) {
        const source = assetNodeByProjectAsset.get(assetId)
        if (!source) continue
        newEdges.push({
          id: `ep-ref:${assetId}:${clip.id}`,
          source,
          target: nodeId,
          sourceHandle: 'out',
          targetHandle: 'in',
          type: 'default',
          data: { role: 'reference' },
          style: { stroke: '#596576', strokeWidth: 1.35 },
        })
      }
    })
    const group: FlowNode = {
      id: groupId,
      type: 'canvasNode',
      position: origin,
      data: {
        ...initialNodeData('group'),
        ...previousGroup?.data,
        nodeType: 'group',
        label: `第${epNo}集：${out.episode?.title || '分镜'}`,
        workshop_project_id: projectId,
        story_clip_ids: [...new Set([...knownClipIds, ...clips.map((clip) => clip.id)])],
        group_member_ids: [...new Set([
          ...((previousGroup?.data.group_member_ids as string[] | undefined) || []),
          ...memberIds,
        ])],
        ...(previousGroup ? {} : { width: groupW, height: groupH }),
      },
      zIndex: 0,
    }
    const withUpdates = (list: FlowNode[]) => list.map((node) => {
      const patchData = updated.get(node.id)
      return patchData ? { ...node, data: { ...node.data, ...patchData } } : node
    })
    if (assetPlan) {
      applyWorkshopPlan(projectId, assetPlan, [...created, group])
      if (updated.size) setNodes((nodesNow) => withUpdates(nodesNow))
    } else {
      const createdIds = new Set(created.map((node) => node.id))
      setNodes((nodesNow) => [
        ...withUpdates(nodesNow.filter((node) => node.id !== groupId && !createdIds.has(node.id))),
        ...created,
        group,
      ])
    }
    if (newEdges.length) {
      setEdges((edgesNow) => {
        const known = new Set(edgesNow.map((edge) => edge.id))
        return [...edgesNow, ...newEdges.filter((edge) => !known.has(edge.id))]
      })
    }
    const changed = [...updated.values()].filter((item) => 'prompt' in item).length
    if (quiet) return created.length + changed
    window.setTimeout(() => {
      void flowRef.current?.fitView({
        nodes: [workshopCardId(projectId), groupId, ...memberIds].map((nodeId) => ({ id: nodeId })),
        padding: 0.14,
        duration: 280,
      })
    }, 80)
    toast.ok(
      `第${epNo}集：新建 ${created.length} 个分镜节点` +
        (reused ? `，${reused} 个已在画布上${changed ? `（${changed} 个跟随工坊更新）` : ''}` : '') +
        (newEdges.length ? `，连好 ${newEdges.length} 条素材参考` : '') +
        (assetPlan?.created ? `，补上 ${assetPlan.created} 个素材` : ''),
    )
    return created.length + changed
  }

  const importEpisodeId = typeof location.state?.importEpisode === 'string' ? location.state.importEpisode : ''
  const importHandledRef = useRef('')
  useEffect(() => {
    if (!loaded || !importEpisodeId || importHandledRef.current === importEpisodeId) return
    importHandledRef.current = importEpisodeId
    nav(location.pathname + location.search, { replace: true, state: null })
    void importEpisodeToCanvas(importEpisodeId)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded, importEpisodeId])

  async function openComicWorkspace(step?: 'assets') {
    if (switchingView) return
    document
      .querySelectorAll<HTMLMediaElement>('video, audio')
      .forEach((media) => media.pause())
    setSwitchingView(true)
    const target = selected?.data
    const query = new URLSearchParams()
    if (step) query.set('step', step)
    else if (target?.workspace_episode_id) {
      query.set('episode', String(target.workspace_episode_id))
      const fragmentIds = target.workspace_fragment_ids
      if (Array.isArray(fragmentIds) && fragmentIds[0]) query.set('fragment', String(fragmentIds[0]))
    }
    try {
      const assetsSaved = await flushAllProjectAssets()
      if (!assetsSaved) {
        toast.err('项目素材没有保存成功，请重试后再切换')
        setSwitchingView(false)
        return
      }
      if (snapshot !== savedSnapshot.current) {
        await persist(liveGraphRef.current.nodes, liveGraphRef.current.edges)
      }
      query.set('from', 'canvas')
      startTransition(() => nav(`/comic/${id}?${query}`))
    } catch {
      toast.err('素材或画布还没保存成功，请稍后重试')
      setSwitchingView(false)
    }
  }

  function focusAgentChanges(nodeIds: string[]) {
    if (!nodeIds.length || !flowRef.current) return
    const knownIds = nodeIds.filter((nodeId) => nodeById.has(nodeId))
    if (knownIds.length) {
      flowRef.current.fitView({
        nodes: knownIds.map((nodeId) => ({ id: nodeId })),
        padding: 0.24,
        maxZoom: 1,
        duration: 260,
      })
      return
    }
    void flowRef.current.fitView({ padding: 0.2, maxZoom: 0.9, duration: 260 })
  }

  function focusCanvasNode(nodeId: string) {
    setExpandedId(null)
    selectNode(nodeId)
    positionCanvasNode(nodeId)
  }

  function positionCanvasNode(nodeId: string, resize?: { preferred: number; applied: number }) {
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        const stage = stageRef.current
        const flow = flowRef.current
        if (!stage || !flow) return
        const current = flow.getViewport()
        const node = stage.querySelector<HTMLElement>(
          `.beef-canvas-node[data-node-id="${CSS.escape(nodeId)}"]`,
        )
        if (!node || (resize && !node.classList.contains('is-selected'))) return
        const stageRect = stage.getBoundingClientRect()
        const nodeRect = node.getBoundingClientRect()
        const composer = node.querySelector<HTMLElement>('.sf-node-composer')
        const composerRect = composer?.getBoundingClientRect()
        const contentTop = nodeRect.top
        // 没有悬浮工具条的节点也可能有上下游入口，不能压到手机顶部的创作工具下。
        const hasToolbar = node.querySelector('.cv-tb, .sh-node-toolbar')
        const tools = stage.querySelector<HTMLElement>('.sh-left-tools')
        const mobileTools = tools && tools.offsetWidth > tools.offsetHeight
        const linkHeight = mobileTools ? node.querySelector<HTMLElement>('.sf-node-connections')?.offsetHeight || 0 : 0
        const side = composer?.hasAttribute('data-side')
        const compactText = (side || (mobileTools && hasToolbar)) && composer?.classList.contains('sf-text-composer')
        const compactMedia = composer?.dataset.side === 'compact' && mobileTools && hasToolbar
        const topPadding = compactMedia ? 128
          : compactText ? (mobileTools ? 108 : 62)
          : hasToolbar ? (mobileTools ? 152 : 96)
          : linkHeight ? 96 + linkHeight : 64
        const bottomPadding = compactText || compactMedia ? 64 : hasToolbar || linkHeight ? 72 : 96
        const leftInset = tools && tools.offsetHeight > tools.offsetWidth ? tools.offsetLeft + tools.offsetWidth + 12 : 16
        const availableWidth = Math.max(1, stageRect.width - leftInset - 16 - (side && composerRect ? composerRect.width + 26 : 0))
        const availableHeight = Math.max(1, stageRect.height - topPadding - bottomPadding)
        const editorHeight = side ? 0 : composerRect?.height || 0
        const editorGap = composerRect && !side ? Math.max(0, composerRect.top - nodeRect.bottom) : 0
        const scalableHeight = Math.max(1, nodeRect.height + editorGap)
        // 只恢复因可用空间不足而缩小的比例，保留用户后续的手动缩放。
        if (resize && current.zoom !== resize.applied) resize.preferred = current.zoom
        const zoom = Math.max(MIN_ZOOM, Math.min(
          resize ? resize.preferred : Math.max(0.85, current.zoom),
          current.zoom * availableWidth / Math.max(1, nodeRect.width),
          current.zoom * Math.max(1, availableHeight - editorHeight) / scalableHeight,
        ))
        if (resize) resize.applied = zoom
        const contentHeight = scalableHeight * zoom / current.zoom + editorHeight
        const anchor = flow.screenToFlowPosition({
          x: nodeRect.left + nodeRect.width / 2,
          y: contentTop,
        })
        flow.setViewport({
          x: leftInset + availableWidth / 2 - anchor.x * zoom,
          y: topPadding + Math.max(0, (availableHeight - contentHeight) / 2) - anchor.y * zoom,
          zoom,
        })
      })
    })
  }

  function toggleNodeRail(open = !showNodeRail) {
    if (open && singleSidebar) setAgentOpen(false)
    setAddPinned(false)
    setNodeRailOpen(open)
    if (!narrowCanvas) localStorage.setItem('sf_canvas_node_rail_open', open ? '1' : '0')
  }

  function undoAgentMessage(message: AgentMessage) {
    if (!message.undo || message.undone || agentSendingRef.current) return
    if (snapshot !== message.undo.after || canvasInputRevisionRef.current !== message.undo.inputRevision) {
      toast.warn('画布已有后续编辑，无法单独撤销这一轮')
      return
    }
    restoreSnapshot(message.undo.before)
    setAgentMessages((messages) =>
      messages.map((item) =>
        item.id === message.id ? { ...item, undone: true } : item,
      ),
    )
    toast.ok('已撤销这一轮画布修改')
  }

  async function writeScriptWithAssets(
    action: Extract<CanvasAgentAction, { type: 'write_script' }>,
  ) {
    if (activeRun) throw new Error('当前画布正在生成，请等这次任务结束再写剧本')

    const defaultModel = async (scene: string) => {
      try {
        const out = await loadAvailableModels(scene)
        const shared = out.models.filter(model => !isPersonalModel(model.model_str))
        return shared.find((model) => model.is_winner)?.model_str || shared.at(0)?.model_str
      } catch {
        return undefined
      }
    }

    const [textModel, imageModel] = await Promise.all([
      defaultModel('text_generation'),
      defaultModel('image_generation'),
    ])
    setAgentProgress('正在写剧本')
    /* 11-25：画布导演写剧本改用流式（和工作台「帮我写故事」同一套 comic-workspace/ideateStream 的 ideateStory）：
       - 边写边在 AI 助手面板里显示正文（思考内容不显示）；
       - 「停止写剧本」= 断开连接，后端随之取消对模型的请求，真的停下来；
       - 后端还没重启、没有流式接口时自动退回原来的同步接口，并如实说明（写完才一次性出现，停止也拦不住后端）；
       - 停止或中途断了：已写出的内容保留在对话里，不拿半截故事去分析 */
    const writing = new AbortController()
    agentPlanningRef.current = writing
    setAgentPlanning(true)
    setAgentWritingStory(true)
    const storyLive = new IdeateLive()
    const stopStoryProgress = storyLive.subscribe((snap) => {
      if (snap.status !== 'running') return
      setAgentLiveText(snap.text)
      setAgentProgress(
        snap.text
          ? `正在写剧本（已写 ${snap.text.length} 字）`
          : snap.attemptLabel ||
            (!snap.streamed
              ? '正在写剧本（后端还没重启，用的是旧接口：写完后一次性出现，中途停止也拦不住后端）'
              : snap.thinking ? '正在构思剧本' : '正在写剧本'),
      )
    })
    let out: Awaited<ReturnType<typeof ideateStory>>
    try {
      out = await ideateStory(String(id || ''), { idea: action.idea, model_str: textModel }, { signal: writing.signal, live: storyLive })
    } finally {
      stopStoryProgress()
      if (agentPlanningRef.current === writing) {
        agentPlanningRef.current = null
        setAgentPlanning(false)
      }
      setAgentWritingStory(false)
      setAgentLiveText('')
    }
    const written = out.text.trim()
    const keep = written ? `\n\n已写出的 ${written.length} 字保留在下面，可以复制到工作台「原文」里接着改：\n\n${written}` : ''
    if (out.status === 'stopped') {
      throw new CanvasStoryInterrupted(
        out.streamed
          ? `已停止写剧本，后端也已经停下。${keep || '这次还没写出内容。'}`
          : '已停止等待。后端还没重启（用的是旧的一次性接口），模型那边可能仍会写完；重启后端后，停止就能让后端真的停下。',
      )
    }
    if (out.status !== 'done') {
      throw new CanvasStoryInterrupted(`剧本没有写完：${(out.error || '写剧本没有成功').replace(/[。.]$/, '')}。${keep || '可以再发一次要求重试。'}`)
    }
    if (!out.streamed) toast.push('后端还没重启，这次写剧本用的是旧的一次性接口；重启后端后就能边写边看、点停止也会真的停')
    const story = { text: out.text }
    if (!story.text.trim()) throw new Error('文本模型没有返回剧本')

    setAgentProgress('正在分析角色、场景和道具')
    const analyzed = await post<{ task: Task }>(`/projects/${id}/analyze`, {
      raw_text: story.text,
      episode_count: action.episode_count,
      model_str: textModel,
    })
    setAgentAnalysisId(analyzed.task.id)
    const analysis = await waitForTask(analyzed.task.id, (task) => {
      setAgentProgress(task.stage || '正在分析剧本')
    }).finally(() => setAgentAnalysisId(undefined))
    await loadCanvas()

    if (action.generate_assets !== false) {
      setAgentProgress('正在生成素材图')
      const extracted = await post<{ task: Task }>(
        `/projects/${id}/assets/extract`,
        { model_str: imageModel },
      )
      await waitForTask(extracted.task.id, (task) => {
        setAgentProgress(task.stage || '正在生成素材图')
      })
      await loadCanvas()
    }

    const characters = Number(analysis.result?.characters || 0)
    const scenes = Number(analysis.result?.scenes || 0)
    const props = Number(analysis.result?.props || 0)
    return action.generate_assets === false
      ? `剧本已写入工作台，${characters} 角色 / ${scenes} 场景 / ${props} 道具已提取。`
      : `剧本已写入工作台，${characters} 角色 / ${scenes} 场景 / ${props} 道具素材图已同步到画布。`
  }

  async function sendToCanvasAgent() {
    const message = agentInput.trim()
    if (!message || agentSendingRef.current || !id) return
    if (canvasReadOnlyRef.current) {
      notifyReadOnly()
      return
    }
    agentSendingRef.current = true
    const planning = new AbortController()
    agentPlanningRef.current = planning
    setAgentPlanning(true)
    const beforeSnapshot = snapshot
    const beforeInputRevision = canvasInputRevisionRef.current
    const userMessage: AgentMessage = {
      id: `agent-user-${createId()}`,
      role: 'user',
      text: message,
    }
    setAgentMessages((messages) => [...messages, userMessage])
    setAgentInput('')
    setAgentBusy(true)
    setAgentProgress('正在理解你的要求')
    let appliedChanges: Pick<AgentMessage, 'undo' | 'viewNodeIds'> | undefined
    try {
      const request = {
        message,
        selected_node_ids: agentReferenceNodeIds,
        history: agentMessages
          .filter((item) => item.id !== 'agent-welcome')
          .slice(-8)
          .map((item) => ({ role: item.role, content: item.text })),
        graph: {
          nodes: nodes.map(toGraphNode),
          edges: edges.map(toGraphEdge),
        },
      }
      const result = await api<CanvasAgentResponse>(`/projects/${id}/canvas/assistant`, {
        method: 'POST', body: request, signal: planning.signal,
      })
      planning.signal.throwIfAborted()
      agentPlanningRef.current = null
      setAgentPlanning(false)
      if (agentContextRef.current?.projectId !== id) return
      if (agentContextRef.current.snapshot !== beforeSnapshot || canvasInputRevisionRef.current !== beforeInputRevision) {
        throw new Error('等待回复期间画布已有更新，请基于当前画布重新发送要求。')
      }
      setAgentProgress('正在执行画布操作')
      let nextNodes: FlowNode[] = nodes.map((node) => ({
        ...node,
        data: {
          ...node.data,
          params: node.data.params ? { ...node.data.params } : undefined,
        },
      }))
      let nextEdges: Edge[] = [...edges]
      let mutated = false
      let focusNodeId = ''
      let generationTarget = ''
      let generationRequested = false
      let workflowOutputId = ''
      const changedNodeIds = new Set<string>()
      const syncedProjectAssets = new Set<string>()
      let scriptSummary = ''

      const updateWorkingNode = (
        nodeId: string,
        updater: (node: FlowNode) => FlowNode,
      ) => {
        nextNodes = nextNodes.map((node) => (node.id === nodeId ? updater(node) : node))
      }

      const appendConnection = (
        sourceId: string,
        targetId: string,
        role?: WorkflowConnection['role'],
      ) => {
        const source = nextNodes.find((node) => node.id === sourceId)
        const target = nextNodes.find((node) => node.id === targetId)
        const existingIndex = nextEdges.findIndex(
          (edge) => edge.source === sourceId && edge.target === targetId,
        )
        if (
          !source ||
          !target ||
          !COMPATIBLE_TARGETS[source.data.nodeType].has(target.data.nodeType)
        ) {
          return false
        }
        if (existingIndex >= 0) {
          if (role && nextEdges[existingIndex].data?.role !== role) {
            nextEdges = nextEdges.map((edge, index) =>
              index === existingIndex
                ? { ...edge, data: { ...edge.data, role } }
                : edge,
            )
            return true
          }
          return false
        }
        const pending = [targetId]
        const visited = new Set<string>()
        while (pending.length) {
          const current = pending.pop()
          if (!current) continue
          if (current === sourceId) return false
          if (visited.has(current)) continue
          visited.add(current)
          for (const edge of nextEdges) {
            if (edge.source === current) pending.push(edge.target)
          }
        }
        nextEdges = [
          ...nextEdges,
          {
            id: `e-${createId().slice(0, 8)}`,
            source: sourceId,
            target: targetId,
            sourceHandle: 'out',
            targetHandle: 'in',
            type: 'default',
            data: { role: role ?? defaultEdgeRole(source, target, comfyWorkflows) },
            style: { stroke: '#596576', strokeWidth: 1.35 },
          },
        ]
        return true
      }

      for (const action of result.actions || []) {
        if (action.type === 'write_script') {
          scriptSummary = await writeScriptWithAssets(action)
          continue
        }

        if (action.type === 'cancel_runs') {
          for (const runId of action.run_ids) {
            const out = await post<{ run: CanvasRun }>(
              `/projects/${id}/canvas/runs/${runId}/cancel`,
            )
            if (run?.id === runId) setRun(out.run)
            nextNodes = nextNodes.map((node) => {
              if (node.data.run_state?.run_id !== runId) return node
              changedNodeIds.add(node.id)
              return {
                ...node,
                data: {
                  ...node.data,
                  status: 'canceled',
                  run_state: {
                    ...node.data.run_state,
                    status: 'canceled',
                    error: '生成已取消',
                  },
                },
              }
            })
          }
          setRunning(false)
          mutated = true
          continue
        }

        if (action.type === 'delete_nodes') {
          const removed = new Set(action.node_ids)
          if (!removed.size) continue
          nextNodes = nextNodes.filter((node) => !removed.has(node.id))
          nextEdges = nextEdges.filter(
            (edge) => !removed.has(edge.source) && !removed.has(edge.target),
          )
          mutated = true
          continue
        }

        if (action.type === 'create_workflow') {
          const starter = emptyWorkflowStarter(nextNodes, nextEdges)
          const start = starter
            ? starter[0].position
            : workflowStartPosition(nextNodes)
          const workflowNodes = buildWorkflowNodes(
            action,
            starter,
            createId().slice(0, 8),
            start,
            comfyWorkflows,
          )
          if (starter && !action.production_assets?.length) {
            const replacements = new Map(
              workflowNodes.map((node) => [node.id, node]),
            )
            nextNodes = nextNodes.map((node) => {
              return replacements.get(node.id) || node
            })
            nextEdges = removeWorkflowStarterOutputEdge(nextEdges, starter)
          } else {
            nextNodes = [...nextNodes, ...workflowNodes]
          }
          for (const connection of workflowConnections(workflowNodes)) {
            appendConnection(
              connection.source,
              connection.target,
              connection.role,
            )
          }
          workflowNodes.forEach((node) => changedNodeIds.add(node.id))
          focusNodeId = workflowNodes.at(-1)?.id || workflowNodes[0]?.id || ''
          workflowOutputId =
            workflowNodes.find((node) => node.data.nodeType === 'output')?.id || ''
          mutated = true
          continue
        }

        if (action.type === 'layout') {
          nextNodes = layoutByDependency(nextNodes, nextEdges, action.mode)
          nextNodes.forEach((node) => changedNodeIds.add(node.id))
          mutated = true
          continue
        }

        if (action.type === 'connect_sequence') {
          for (let index = 0; index < action.node_ids.length - 1; index += 1) {
            if (appendConnection(action.node_ids[index], action.node_ids[index + 1])) {
              mutated = true
              changedNodeIds.add(action.node_ids[index])
              changedNodeIds.add(action.node_ids[index + 1])
            }
          }
          continue
        }

        if (action.type === 'replace_video_node') {
          const targetIndex = nextNodes.findIndex(
            (node) => node.id === action.node_id,
          )
          const target = nextNodes[targetIndex]
          if (!target || target.data.nodeType !== 'video_generation') continue
          const replacement = replaceVideoNodeWithShots(
            action,
            target,
            createId().slice(0, 8),
          )
          if (!replacement.length) continue
          nextEdges = splitVideoEdges(nextEdges, nextNodes, replacement)
          nextNodes = [
            ...nextNodes.slice(0, targetIndex),
            ...replacement,
            ...nextNodes.slice(targetIndex + 1),
          ]
          for (let index = 0; index < replacement.length - 1; index += 1) {
            appendConnection(replacement[index].id, replacement[index + 1].id)
          }
          const lastId = replacement.at(-1)?.id || target.id
          replacement.forEach((node) => changedNodeIds.add(node.id))
          focusNodeId = lastId
          mutated = true
          continue
        }

        if (action.type === 'update_node') {
          const patch = action.data
          updateWorkingNode(action.node_id, (node) => ({
            ...node,
            data: {
              ...node.data,
              ...patch,
              params: patch.params === undefined
                ? editedShotParams(node.data, patch.prompt)
                : { ...editedShotParams(node.data, patch.prompt), ...patch.params },
              optimization_status:
                patch.prompt === undefined
                  ? node.data.optimization_status
                  : 'edited',
            },
          }))
          if (patch.prompt !== undefined) {
            const current = nextNodes.find((node) => node.id === action.node_id)
            if (current?.data.nodeType === 'project_asset') {
              syncedProjectAssets.add(action.node_id)
            }
          }
          changedNodeIds.add(action.node_id)
          focusNodeId = action.node_id
          mutated = true
          continue
        }

        if (action.type === 'optimize_prompts') {
          for (const nodeId of action.node_ids) {
            const node = nextNodes.find((item) => item.id === nodeId)
            if (
              !node ||
              ![
                'prompt',
                'project_asset',
                'image_generation',
                'video_generation',
                'audio_generation',
              ].includes(node.data.nodeType)
            ) {
              continue
            }
            const source = String(node.data.prompt || '').trim()
            if (!source) continue
            const out = await post<{
              prompt: string
              source_prompt?: string
              mock?: boolean
            }>('/generations/prompt', {
              text: source,
              source_prompt: source,
              ...promptPolishContext(node, nextNodes, nextEdges),
            })
            const prompt = out.prompt.trim()
            if (!prompt) continue
            updateWorkingNode(nodeId, (current) => ({
              ...current,
              data: {
                ...current.data,
                prompt,
                params: editedShotParams(current.data, prompt),
                source_prompt: out.source_prompt?.trim() || source,
                optimization_status: 'optimized',
              },
            }))
            if (node.data.nodeType === 'project_asset') {
              syncedProjectAssets.add(nodeId)
            }
            changedNodeIds.add(nodeId)
            focusNodeId = nodeId
            mutated = true
          }
          continue
        }

        if (action.type === 'add_node') {
          const rightmost = nextNodes.reduce(
            (value, node) => Math.max(value, node.position.x),
            80,
          )
          const node: FlowNode = {
            id: `${TYPE_PREFIX[action.node_type]}-${createId().slice(0, 8)}`,
            type: 'canvasNode',
            position: { x: rightmost + 340, y: 160 },
            data: {
              ...initialNodeData(action.node_type),
              ...(action.data || {}),
              nodeType: action.node_type,
            },
            selected: false,
            zIndex: 1,
          }
          nextNodes = [
            ...nextNodes,
            node,
          ]
          changedNodeIds.add(node.id)
          focusNodeId = node.id
          mutated = true
          continue
        }

        if (action.type === 'generate') {
          generationRequested = true
          generationTarget = action.target_node_id
          changedNodeIds.add(action.target_node_id)
          continue
        }

        if (action.type === 'select_node') {
          focusNodeId = action.node_id
          changedNodeIds.add(action.node_id)
        }
      }

      if (mutated || focusNodeId || generationRequested) {
        if (agentContextRef.current?.projectId !== id) return
        if (agentContextRef.current.snapshot !== beforeSnapshot || canvasInputRevisionRef.current !== beforeInputRevision) {
          throw new Error('执行期间画布已有更新，请基于当前画布重新发送要求。')
        }
        if (focusNodeId) {
          nextNodes = nextNodes.map((node) => ({ ...node, selected: node.id === focusNodeId }))
          setSelectedId(focusNodeId)
        } else {
          setSelectedId((current) => nextNodes.some((node) => node.id === current) ? current : null)
        }
        setExpandedId((current) => nextNodes.some((node) => node.id === current) ? current : null)
        setNodes(nextNodes)
        setEdges(nextEdges)
      }
      if (mutated) {
        appliedChanges = {
          undo: syncedProjectAssets.size || result.actions?.some((action) => action.type === 'cancel_runs' || action.type === 'write_script')
            ? undefined
            : {
                before: beforeSnapshot,
                after: canvasPersistenceSnapshot(nextNodes.map(toGraphNode), nextEdges.map(toGraphEdge)),
                inputRevision: beforeInputRevision,
              },
          viewNodeIds: changedNodeIds.size ? [...changedNodeIds] : undefined,
        }
      }
      for (const nodeId of syncedProjectAssets) {
        const node = nextNodes.find((item) => item.id === nodeId)
        const prompt = String(node?.data.prompt || '').trim()
        if (prompt) saveProjectAsset(nodeId, { prompt })
      }
      if (generationRequested) {
        setAgentProgress('正在准备生成任务')
        if (!(await flushAllProjectAssets())) {
          throw new Error('项目素材没有保存成功，暂时无法生成')
        }
        const runTarget = resolveAgentGenerationTarget(
          nextNodes,
          generationTarget,
          workflowOutputId,
        )
        if (!runTarget) {
          throw new Error(
            '没有找到可生成的节点',
          )
        }
        const started = await preparePreview(
          false,
          runTarget,
          nextNodes,
          nextEdges,
          true,
        )
        if (!started) {
          throw new Error('生成任务没有启动')
        }
      }
      if (agentContextRef.current?.projectId !== id) return
      if (changedNodeIds.size) {
        window.setTimeout(() => {
          if (agentContextRef.current?.projectId !== id) return
          flowRef.current?.fitView({
            nodes: [...changedNodeIds].map((nodeId) => ({ id: nodeId })),
            padding: 0.24,
            maxZoom: 0.95,
            duration: 260,
          })
        }, 120)
      }

      const assistantMessage: AgentMessage = {
        id: `agent-assistant-${createId()}`,
        role: 'assistant',
        text: scriptSummary || result.reply,
        skillsUsed: result.skills_used,
        undo: appliedChanges?.undo,
        viewNodeIds: changedNodeIds.size ? [...changedNodeIds] : undefined,
      }
      setAgentMessages((messages) => [...messages, assistantMessage])
    } catch (error) {
      if (agentContextRef.current?.projectId !== id) return
      if (!appliedChanges) setAgentInput((draft) => draft || message)
      const stopped = planning.signal.aborted
      setAgentMessages((messages) => [
        ...messages,
        {
          id: `agent-error-${createId()}`,
          role: 'assistant',
          text: stopped ? '已停止等待回复。' : error instanceof CanvasStoryInterrupted ? error.message : appliedChanges
            ? `画布修改已保留，生成任务未能完成准备：${(error as Error).message}`
            : `执行未完成：${(error as Error).message}`,
          ...appliedChanges,
        },
      ])
    } finally {
      agentPlanningRef.current = null
      agentSendingRef.current = false
      if (agentContextRef.current) {
        setAgentPlanning(false)
        setAgentProgress('')
        setAgentBusy(false)
      }
    }
  }

  const nextEditorActions: CanvasEditorActions = {
    projectId: id,
    assets,
    projectAssets,
    projectAssetNodeIds: new Map(
      nodes
        .filter(
          (node) =>
            node.data.nodeType === 'project_asset' && node.data.project_asset_id,
        )
        .map((node) => [String(node.data.project_asset_id), node.id] as const),
    ),
    comfyWorkflows,
    comfyInstances,
    referenceAssetsByNode: referenceLinks.referenceAssetsByNode,
    referenceNodeAssetIdsByNode: referenceLinks.referenceNodeAssetIdsByNode,
    referenceEdgesByNode: referenceLinks.referenceEdgesByNode,
    sourceVideoAssetsByNode: referenceLinks.sourceVideoAssetsByNode,
    sourceVideoEdgesByNode: referenceLinks.sourceVideoEdgesByNode,
    promptRevision,
    pendingPrompts,
    optimizingId,
    generationBusy: retryDisabled,
    savingRetry,
    candidate: promptCandidate,
    selectedNodeId: selectedId,
    upstream: connections.upstream,
    downstream: connections.downstream,
    textSources: connections.textSources,
    relatedNodeIds: connections.relatedNodeIds,
    updateNode,
    updateParam: updateNodeParam,
    setVoiceActor: (edgeId, actor) => {
      settleHistory()
      setEdges(current => current.map(edge => edge.id !== edgeId ? edge : {
        ...edge, data: actor ? { role: 'voice_reference', voice_actor: actor } : { role: 'singing' },
      }))
    },
    saveProjectAsset,
    flushProjectAsset,
    uploadProjectAssetMedia,
    importFrame: (nodeId, files, role) => {
      const target = nodeById.get(nodeId)
      if (target) void importLocalMedia(files, target, role)
    },
    uploadReferenceMedia,
    optimizePrompt: (nodeId) => void optimizePrompt(nodeId),
    textPolishContext: nodeId => promptPolishContext(nodeById.get(nodeId)!, nodes, edges),
    addTextOutput,
    openStoryboard: setStoryboardId,
    setTextPending,
    restorePrompt,
    updateCandidate,
    adoptCandidate,
    discardCandidate: () => { if (promptCandidate) setSuggestion(promptCandidate.nodeId) },
    selectNode,
    focusNode: focusCanvasNode,
    connectAsset,
    removeReference,
    removeNode: (nodeId) => void removeSelected(nodeId),
    expandNode: (nodeId) => {
      if (canvasReadOnlyRef.current) return notifyReadOnly()
      selectNode(nodeId)
      setExpandedId(nodeId)
    },
    openMedia: (src, title, kind) => setLightboxMedia({ src, title, kind }),
    requestNodeGeneration,
    cancelNodeGeneration: (nodeId) => void cancelNodeGeneration(nodeId),
    captureVideoFrame,
    startNextShot: (frameNodeId) => void startNextShot(frameNodeId),
    planNextShot: (nodeId, durations) => {
      if (canvasReadOnlyRef.current) return notifyReadOnly()
      setNextShot({ id: nodeId, durations })
    },
    clearSelection,
    openWorkspace: () => void openComicWorkspace(),
  }
  if (!editorActionsRef.current) {
    editorActionsRef.current = nextEditorActions
  } else {
    Object.assign(editorActionsRef.current, nextEditorActions)
  }
  const editorActions = editorActionsRef.current

  function renderAddMenu(menu: NonNullable<typeof addMenu>, pinned = false) {
    return (
      <CanvasNodeMenu
        x={menu.x}
        y={menu.y}
        title={menu.connection
          ? menu.connection.direction === 'input' ? '添加上游节点' : '添加下游节点'
          : '添加节点'}
        items={nodeMenuTypesForConnection(
          menu.connection ? nodeById.get(menu.connection.sourceId)?.data.nodeType : undefined,
          menu.connection?.direction,
        ).map((type) => ({
          type, label: MENU_LABEL[type] || TYPE_LABEL[type], icon: nodeIcon(type),
          searchTerms: `${TYPE_LABEL[type]} ${NODE_SEARCH_TERMS[type] || ''}`,
          desc: MENU_DESC[type],
        }))}
        extras={menu.connection ? [] : [
          {
            key: 'workshop', label: '剧本工坊', group: 'film', icon: <IconEdit size={15} />,
            desc: '新建或关联一个剧本，素材和分镜生成后自动连到这个工坊',
            searchTerms: '剧本 工坊 workshop 新建 关联 多剧本',
            onSelect: () => openWorkshopDialog(menu.fromToolbar ? undefined : menu.position),
          },
          {
            key: 'script', label: '剧本分镜', badge: 'AI', group: 'film', icon: <IconSpark size={15} />,
            desc: '让 AI 写剧本并拆成分镜节点，角色 / 场景同步成素材',
            searchTerms: '剧本 分镜 脚本 script storyboard agent',
            onSelect: startScriptFromEmptyCanvas,
          },
          {
            key: 'workspace', label: '剧本工作台', group: 'film', icon: <Clapperboard size={15} />,
            desc: '按故事设定 → 素材设定 → 分镜脚本一步步做',
            searchTerms: '剧本 工作室 工作台 workspace',
            onSelect: () => void openComicWorkspace(),
          },
          {
            key: 'note', label: '注释', group: 'function', icon: <IconEdit size={15} />,
            desc: '说明、备注、待办；不连线、不生成',
            searchTerms: '注释 备注 说明 便签 待办 note comment',
            onSelect: () => {
              if (menu.fromToolbar) {
                setCanvasTool('select')
                addNodeAtCanvasCenter('note')
              } else {
                void addNode('note', menu.position)
              }
            },
          },
          {
            key: 'asset-library', label: '从素材库添加', group: 'function', icon: <IconFolder size={15} />,
            desc: '把素材库里保存过的图片、视频放到画布上',
            searchTerms: '素材库 资产 资产库 我的资产 素材 library asset',
            onSelect: () => {
              setLibraryPicker({ anchor: menu.fromToolbar ? undefined : menu.position })
              setAddMenu(null)
            },
          },
        ]}
        onSelect={type => addNodeFromMenu(menu, type)}
        onImport={menu.connection ? undefined : () => openMediaPicker(menu.fromToolbar ? undefined : menu.position)}
        pinned={pinned}
        onPin={!pinned && !showAddShelf && !narrowCanvas && menu.fromToolbar ? () => {
          if (singleSidebar) setAgentOpen(false)
          setAddMenu(null)
          setAddPinned(true)
        } : undefined}
        onClose={() => pinned ? setAddPinned(false) : setAddMenu(null)}
      />
    )
  }

  if (!loaded) {
    return (
      <div className="sf-workbench">
        <header className="sf-canvas-top">
          <button
            className="sf-iconbtn sf-top-back"
            title="返回项目"
            aria-label="返回项目"
            onClick={() => nav('/projects-classic')}
          >
            <IconChevron size={15} />
          </button>
          <div className="sf-canvas-title">
            <div>
              <div className="sf-canvas-project">
                {project?.title || projectTitleOf(id) || '项目画布'}
              </div>
            </div>
          </div>
          <div className="sf-project-top-actions sf-canvas-actions views-only">
            <ProjectViewTabs
              projectId={id}
              active="canvas"
              onOpenWorkspace={() => void openComicWorkspace()}
            />
          </div>
          <div className="sf-top-spacer" />
        </header>
        <div className="sf-canvas-loading">
          <span className="sf-spin" />
          正在打开项目画布
        </div>
        <CanvasPresenceNotice mode={presence.mode} reason={presence.reason} onTakeOver={presence.takeOver} onViewOnly={presence.viewOnly} />
      </div>
    )
  }

  return (
    <div
      className={`sf-workbench${immersiveCanvas ? ' is-canvas-immersive' : ''}${canvasReadOnly ? ' is-canvas-readonly' : ''}`}
    >
      <header className="sf-canvas-top">
        <button
          className="sf-iconbtn sf-top-back"
          title="返回项目"
          aria-label="返回项目"
          onClick={() => nav('/projects-classic')}
        >
          <IconChevron size={15} />
        </button>
        <div className="sf-canvas-title">
          <div>
            <div className="sf-canvas-project">{project?.title || '项目画布'}</div>
            <div
              className={`sf-canvas-save${saveError ? ' error' : savingCanvas ? ' is-saving' : ''}`}
              title={
                saveError ||
                (savingCanvas ? '正在保存画布更改' : savedAt ? `已保存 ${formatTime(savedAt)}` : '画布会自动保存')
              }
            >
              <i />
              {saveLabel}
            </div>
          </div>
        </div>
        <div className="sf-project-top-actions sf-canvas-actions views-only">
          <ProjectViewTabs
            projectId={id}
            active="canvas"
            onOpenWorkspace={() => void openComicWorkspace()}
          />
        </div>
        <div className="sf-top-spacer" />
        <input
          ref={mediaInputRef}
          type="file"
          accept="image/*,video/*,audio/*"
          aria-label="导入本地图片视频音频"
          multiple
          hidden
          onChange={(event) => {
            void importLocalMedia(event.currentTarget.files)
            event.currentTarget.value = ''
          }}
        />
      </header>

      <div
        className={`sf-canvas-body${agentOpen ? ' agent-open' : ''}${showNodeRail || showAddShelf ? ' rail-open' : ' rail-closed'}`}
      >
        {showNodeRail && narrowCanvas && !immersiveCanvas ? (
          <button type="button" className="sf-canvas-rail-backdrop" aria-label="关闭节点列表" onClick={() => toggleNodeRail(false)} />
        ) : null}
        {showAddShelf ? renderAddMenu({ fromToolbar: true, x: 0, y: 0, position: { x: 0, y: 0 } }, true) : showNodeRail ? (
          <CanvasNodeRail
            key={user?.id + ':' + id}
            starKey={user?.id && id ? 'sf_canvas_stars:' + user.id + ':' + id : undefined}
            nodes={railNodes}
            connections={connections}
            selectedNodeIds={selectedNodeIds}
            query={nodeRailQuery}
            filter={nodeRailFilter}
            onQuery={setNodeRailQuery}
            onFilter={setNodeRailFilter}
            framing={framingRelated}
            onFrameRelated={(ids) => {
              flushPromptEdits()
              setFramedNode(ids[0])
              if (narrowCanvas) toggleNodeRail(false)
              flowRef.current?.fitView({ nodes: ids.map(id => ({ id })), padding: 0.12, maxZoom: 1 })
            }}
            onSelect={(nodeId) => {
              if (narrowCanvas) toggleNodeRail(false)
              focusCanvasNode(nodeId)
            }}
            onCollapse={() => toggleNodeRail(false)}
            onSelectionChange={narrowCanvas ? selectCanvasNodes : undefined}
          />
        ) : null}
        <main
          className={`sf-graph-stage${framingRelated ? ' is-framing-related' : ''}${
            selected &&
            [
              'image_generation',
              'video_generation',
              'audio_generation',
              'comfyui',
              'project_asset',
            ].includes(selected.data.nodeType)
              ? ' composer-open'
              : ''
          }`}
          ref={stageRef}
          onInputCapture={() => { canvasInputRevisionRef.current += 1 }}
          onDragOver={event => {
            if (!event.dataTransfer.types.includes('Files')) return
            event.preventDefault()
            if (canvasReadOnly || !loadedRef.current || importingMedia) {
              event.dataTransfer.dropEffect = 'none'
              return
            }
            event.dataTransfer.dropEffect = 'copy'
            setMediaDropHint(mediaDropTarget(event.target).hint)
          }}
          onDragLeave={event => {
            if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setMediaDropHint('')
          }}
          onDrop={event => {
            setMediaDropHint('')
            if (!event.dataTransfer.types.includes('Files')) return
            event.preventDefault()
            if (canvasReadOnly || !loadedRef.current) return
            const target = mediaDropTarget(event.target)
            if (target.blocked) {
              toast.warn(target.hint)
              return
            }
            importPositionRef.current = flowRef.current?.screenToFlowPosition({ x: event.clientX, y: event.clientY }) || null
            void importLocalMedia(event.dataTransfer.files, target.node, target.role)
          }}
          data-edge-count={edges.length}
        >
          {(mediaDropHint || importingMedia) && (
            <div className="sf-canvas-file-hint" role="status" aria-atomic="true">
              {mediaProgress ? <>
                <span className="sf-spin" aria-hidden="true" />
                <span>正在导入 {mediaProgress.current} / {mediaProgress.total}</span>
                <span className="sf-canvas-file-name">{mediaProgress.name}</span>
              </> : <><IconUpload size={16} />{mediaDropHint}</>}
            </div>
          )}
          <CanvasPresenceNotice mode={presence.mode} reason={presence.reason} onTakeOver={presence.takeOver} onViewOnly={presence.viewOnly}
            onReviewDraft={showDraft ? () => setDraftOpen(true) : undefined} />
          {showDraft && localDraft && (draftOpen ? createPortal(
            <CanvasRecoveryDialog draft={localDraft} current={savedCanvasSnapshot}
              blocked={canvasReadOnly ? '此窗口为只读。可以复制文字，取回编辑权后再处理草稿。'
                : localDraft.revision !== revisionRef.current || saveConflict ? '服务器已有新版。为保护新的改动，无法直接覆盖。'
                : snapshot !== savedCanvasSnapshot ? '当前画布已有改动，无法直接覆盖。' : ''}
              onClose={() => setDraftOpen(false)} onRestore={restoreLocalDraft}
              onDiscard={() => { storeCanvasDraft(draftKey, null); setLocalDraft(null) }} />,
            document.body
          ) : !canvasReadOnly && !saveError && !savingBeforeLeave && (
            <div className="sf-canvas-save-notice">
              <button type="button" onClick={() => setDraftOpen(true)}>查看本地草稿</button>
            </div>
          ))}
          {loadedRef.current && !canvasReadOnly && (saveError || savingBeforeLeave) && (
            <div className="sf-canvas-save-notice" role={saveError ? 'alert' : 'status'}>
              {savingBeforeLeave ? <><span className="sf-spin" />正在保存画布…</> : saveConflict ? (
                <>
                  <span>画布有新版本，本页改动尚未保存</span>
                  <button type="button" onClick={() => void resolveConflict(false)}>读取新版</button>
                  <button type="button" onClick={() => void resolveConflict(true)}>用本页覆盖</button>
                </>
              ) : (
                <>
                  <span title={saveError}>未保存 · {saveError}{backupNotice && ' · ' + backupNotice}</span>
                  <button type="button" onClick={() => void flushCanvas()}>重试保存</button>
                </>
              )}
            </div>
          )}
          {!showNodeRail && !showAddShelf ? (
            <button
              type="button"
              className="sf-canvas-rail-reopen"
              onClick={() => toggleNodeRail(true)}
              title="展开节点栏"
              aria-label="展开节点栏"
            >
              <IconChevron size={14} />
              {narrowCanvas ? <span>节点</span> : null}
            </button>
          ) : null}
          {immersiveCanvas ? (
            <button
              type="button"
              className="sf-canvas-immersive-exit"
              title="退出沉浸式画布 (Esc)"
              aria-label="退出沉浸式画布"
              onClick={() => setImmersiveCanvas(false)}
            >
              <IconCollapse size={15} />
              <span>退出沉浸</span>
            </button>
          ) : null}
          <CanvasEditorContext.Provider
            value={editorActions}
          >
            <BeefCanvas
              ref={flowRef}
              nodes={displayNodes}
              edges={displayEdges}
              links={workshopLinks}
              viewport={viewport}
              selectedNodeId={selectedId}
              selectedNodeIds={selectedNodeIds}
              pendingTextIds={pendingTextIds}
              onNodesSelect={selectCanvasNodes}
              onNodesMove={(positions) => {
                if (canvasReadOnlyRef.current) return
                const moved = new Map(positions.map((item) => [item.id, item.position]))
                setNodes((current) => current.map((node) => moved.has(node.id) ? { ...node, position: moved.get(node.id)! } : node))
              }}
              expandedNodeId={expandedId}
              showMiniMap={miniMapOpen}
              showGrid={gridVisible}
              showEdges={edgesVisible}
              relatedEdgesOnly={relatedEdgesOnly}
              snapToGrid={snapGrid}
              onNodesDuplicate={(positions) => {
                if (canvasReadOnlyRef.current) notifyReadOnly()
                else duplicateNodesAt(positions)
              }}
              panMode={canvasTool === 'hand' || canvasReadOnly}
              overlayNodeId={
                !framingRelated && selectedId === activeGenerationTargetId
                  ? activeGenerationTargetId
                  : ''
              }
              onOverlayHostChange={setGenerationDockHost}
              renderNode={(node, dragging, canvasInteracting) => (node.data as FlowData).nodeType === 'note' ? (
                <CanvasNoteCard id={node.id} data={node.data as FlowData} selected={node.id === selectedId && !nodeMenu && !framingRelated} />
              ) : (
                <CanvasNodeCard
                  id={node.id}
                  data={node.data as FlowData}
                  selected={node.id === selectedId && !nodeMenu && !framingRelated}
                  dragging={dragging}
                  canvasInteracting={canvasInteracting || switchingView}
                  videoPreviewLocked={
                    Boolean(selected?.data.outputUrl) && node.id !== selectedId
                  }
                  generationBusy={
                    node.id === selectedId ? editorActions.generationBusy : false
                  }
                  optimizing={node.id === optimizingId}
                  modelRevision={node.id === selectedId ? modelRevision : 0}
                  workflows={node.id === selectedId ? comfyWorkflows : undefined}
                  workflowStatus={node.id === selectedId ? workflowStatus : undefined}
                  candidate={
                    editorActions.candidate?.nodeId === node.id
                      ? editorActions.candidate
                      : null
                  }
                  referenceAssets={
                    node.id === selectedId
                      ? referenceLinks.referenceAssetsByNode.get(node.id) ||
                        EMPTY_ASSETS
                      : EMPTY_ASSETS
                  }
                  promptRevision={
                    node.id === selectedId ? promptRevision : 0
                  }
                />
              )}
              onViewportChange={(next) => {
                viewportRef.current = next
                if (zoomLabelRef.current) {
                  zoomLabelRef.current.textContent = `${Math.round(next.zoom * 100)}%`
                }
              }}
              onNodeClick={(nodeId) => {
                selectNode(nodeId)
                // 按下时先选中，松开且未拖动才避让右侧编辑器。保留用户手动缩小的比例。
                if (nodeId !== selectedId) return
                const card = stageRef.current?.querySelector('.beef-canvas-node.is-selected .sf-node-image_generation')
                const panel = card?.querySelector('.sf-node-composer[data-side]')
                if (card && panel && card.getBoundingClientRect().right > panel.getBoundingClientRect().left) {
                  positionCanvasNode(nodeId, { preferred: 0, applied: 0 })
                }
              }}
              onNodeContextMenu={(nodeId, _position, event) => {
                openNodeMenu(nodeId, event)
              }}
              onNodeMove={(nodeId, position) => {
                if (!canvasReadOnlyRef.current) moveNode(nodeId, position)
              }}
              onEdgeClick={selectEdge}
              onConnect={(sourceId, targetId, targetRole) => {
                if (canvasReadOnlyRef.current) notifyReadOnly()
                else connect(sourceId, targetId, targetRole)
              }}
              onConnectMany={(sourceIds, targetId) => {
                if (canvasReadOnlyRef.current) notifyReadOnly()
                else connectMany(sourceIds, targetId)
              }}
              onConnectionDrop={(sourceId, direction, position, event) => {
                openAddMenu(position, event, { sourceId, direction })
              }}
              onPaneClick={clearSelection}
              onPaneDoubleClick={(position, event) => {
                openAddMenu(
                  position,
                  event as unknown as ReactMouseEvent<HTMLElement>,
                )
              }}
              onPaneContextMenu={(position, event) => {
                openCanvasMenu(position, event)
              }}
            />
            {expandedNode && !canvasReadOnly && (
              <ExpandedNodeEditor
                node={expandedNode}
                editor={editorActions}
                onClose={() => setExpandedId(null)}
              />
            )}
          </CanvasEditorContext.Provider>
          {generationDockHost &&
          activeGenerationTarget &&
          activeGenerationTarget.data.nodeType === 'output' &&
          selectedId === activeGenerationTargetId && !nodeMenu && !framingRelated
            ? createPortal(
                <section
                  className={`sf-generation-dock${runPreview ? ' summary-open' : ''}${
                    running || (run && RUN_ACTIVE.has(run.status))
                      ? ' run-active'
                      : ''
                  }`}
                  aria-label="一键生成"
                  data-canvas-no-drag
                  data-canvas-no-zoom
                >
              {runPreview ? (
                <div className="sf-run-summary">
                  <div className="sf-run-summary-head">
                    <div>
                      <b>{previewAll ? '全部重新生成' : '增量生成'}</b>
                      <span>
                        {previewAll
                          ? '忽略已有结果，按顺序重新执行整条工作流'
                          : '复用未变化的结果，只执行有变化或缺失的节点'}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="sf-run-summary-close"
                      title="收起摘要"
                      aria-label="收起生成摘要"
                      onClick={() => setRunPreview(null)}
                    >
                      <IconClose size={13} />
                    </button>
                  </div>
                  <div className="sf-run-metrics">
                    <div>
                      <b>{runPreview.reuse_count}</b>
                      <span>复用</span>
                    </div>
                    <div>
                      <b>{runPreview.rerun_count}</b>
                      <span>重跑</span>
                    </div>
                    <div>
                      <b>{formatRunEstimate(runPreview.estimated_seconds)}</b>
                      <span>预计耗时</span>
                    </div>
                    <div>
                      <b>
                        {runPreview.local_tasks}/{runPreview.cloud_tasks}
                      </b>
                      <span>本机/云端</span>
                    </div>
                  </div>
                  {referenceWarning(runPreview, reviewWarnings)}
                  {runPreview.blocked_count > 0 ? (
                    <div className="sf-run-warning">
                      {runPreview.blocked_count} 个节点缺少输入或配置，执行时会标记为阻塞
                    </div>
                  ) : null}
                </div>
              ) : null}
              {running || (run && RUN_ACTIVE.has(run.status)) ? (
                <div className="sf-run-active">
                  <div className="sf-run-active-top">
                    <span>
                      <span className="sf-spin" />
                      {run?.summary?.sequential ? '逐镜生成中' : '正在生成'}
                    </span>
                    <span>
                      {runProgress.terminal}/{runProgress.total} 节点
                      {runProgress.outputComposing
                        ? ' · 正在合成'
                        : ` · ${runProgress.percent}%`}
                    </span>
                  </div>
                  {runProgress.outputComposing ? null : (
                    <div className="sf-run-progress" aria-hidden="true">
                      <i style={{ width: `${runProgress.percent}%` }} />
                    </div>
                  )}
                  <div className="sf-run-stages">
                    <span className="tone-running">
                      <i />
                      {runProgress.runningCount} 个进行中
                    </span>
                    <span className="tone-succeeded">
                      <i />
                      {runProgress.terminal - runProgress.failedCount} 个已完成
                    </span>
                    {runProgress.failedCount ? (
                      <span className="tone-failed">
                        <i />
                        {runProgress.failedCount} 个失败或阻塞
                      </span>
                    ) : null}
                  </div>
                </div>
              ) : null}
              {run &&
              !RUN_ACTIVE.has(run.status) &&
              !running ? (
                <div
                  className={
                    runProgress.failedCount ? 'sf-run-partial' : 'sf-run-success'
                  }
                >
                  <div className="sf-run-active-top">
                    <span>
                      {runProgress.failedCount ? '部分完成' : '已完成'} ·{' '}
                      {run.summary?.reuse_count || 0} 个复用 ·{' '}
                      {run.summary?.rerun_count || 0} 个重跑
                    </span>
                  </div>
                  {canRetryRun ? (
                    <button
                      type="button"
                      className="sf-btn sm"
                      disabled={retryDisabled}
                      onClick={() => void retryFailedRun()}
                    >
                      <IconRefresh size={12} />
                      {retryLabel}
                    </button>
                  ) : null}
                </div>
              ) : null}
              <div className="sf-generation-main">
                <div className="sf-generate-target">
                  <span>生成目标</span>
                  {generationTargets.length > 1 ? (
                    <>
                      <select
                        aria-label="选择生成目标"
                        value={activeGenerationTargetId}
                        disabled={running || previewing}
                        onChange={(event) => {
                          setGenerationTargetId(event.target.value)
                          setRunPreview(null)
                        }}
                      >
                        {generationTargets.map((node) => (
                          <option key={node.id} value={node.id}>
                            {node.data.label || TYPE_LABEL[node.data.nodeType]}
                          </option>
                        ))}
                      </select>
                      <IconChevron size={12} />
                    </>
                  ) : (
                    <b>
                      {activeGenerationTarget.data.label ||
                        TYPE_LABEL[activeGenerationTarget.data.nodeType]}
                    </b>
                  )}
                </div>
                <span className="sf-generate-mode">
                  {runPreview && previewAll ? '全部' : '增量'}
                </span>
                <span className="sf-generation-spacer" />
                <div className="sf-generate-actions">
                  {!running && !previewing ? (
                    <button
                      type="button"
                      className="sf-more-btn"
                      title="全部重新生成"
                      aria-label="全部重新生成"
                      onClick={() => void previewDockRun(true)}
                    >
                      <IconRefresh size={13} />
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="sf-btn primary sf-generate-button"
                    disabled={previewing || running || !activeGenerationTargetId}
                    onClick={() =>
                      runPreview
                        ? void confirmDockRun()
                        : void startDockRun(false)
                    }
                  >
                    {previewing ? (
                      <>
                        <span className="sf-spin" />
                        计算中
                      </>
                    ) : running ? (
                      <>
                        <span className="sf-spin" />
                        生成中
                      </>
                    ) : (
                      <>
                        {runPreview ? (
                          <IconRefresh size={13} />
                        ) : (
                          <IconSpark size={13} />
                        )}
                        {runPreview
                          ? previewAll
                            ? '确认全部生成'
                            : '确认增量生成'
                          : '一键生成'}
                      </>
                    )}
                  </button>
                </div>
              </div>
                </section>,
                generationDockHost,
              )
            : null}
          <div className="sf-canvas-create-tools sh-left-tools" role="toolbar" aria-label="创作工具">
            <button type="button" className="sf-canvas-mobile-add sh-add-btn" aria-label="添加节点"
              aria-expanded={showAddShelf || !!addMenu?.fromToolbar}
              title={showAddShelf ? '收起添加节点侧栏' : '添加节点 (Tab) · 也可以双击画布'} onClick={(event) => {
              if (showAddShelf || addMenu?.fromToolbar) {
                setAddMenu(null)
                setAddPinned(false)
                return
              }
              const stage = stageRef.current?.getBoundingClientRect()
              const button = event.currentTarget.getBoundingClientRect()
              if (!stage) return
              setNodeMenu(null)
              setCanvasMenu(null)
              setAddMenu(
                narrowCanvas
                  ? { x: 8, y: button.bottom - stage.top + 8, position: { x: 0, y: 0 }, fromToolbar: true }
                  : { x: button.right - stage.left + 12, y: button.top - stage.top, position: { x: 0, y: 0 }, fromToolbar: true },
              )
            }}>
              <IconPlus size={18} /><span>添加</span>
            </button>
            <button type="button" data-ro-ok aria-label="选择工具" title="框选或移动节点 (V) · Shift 加选" aria-pressed={canvasTool === 'select'} onClick={() => setCanvasTool('select')}>
              <MousePointer2 size={17} /><span>选择</span>
            </button>
            <button type="button" data-ro-ok aria-label="平移工具" title="平移画布 (H) · 按住空格临时平移" aria-pressed={canvasTool === 'hand'} onClick={() => setCanvasTool('hand')}>
              <Hand size={17} /><span>平移</span>
            </button>
            <span className="sf-canvas-create-divider" />
            <button type="button" className="sf-canvas-direct-add" data-ro-ok aria-label="节点列表" title={showNodeRail ? '收起节点列表' : '展开节点列表 (Ctrl+F)'} aria-pressed={showNodeRail} onClick={() => toggleNodeRail()}>
              <Layers size={17} /><span>节点</span>
            </button>
            <button type="button" className="sf-canvas-direct-add" aria-label="素材库" aria-haspopup="dialog"
              title="从素材库添加到画布" onClick={() => setLibraryPicker({})}>
              <IconFolder size={17} /><span>素材库</span>
            </button>
            <button type="button" className="sf-canvas-direct-add" aria-label="导入素材" title="导入图片、视频或音频" disabled={importingMedia} onClick={() => openMediaPicker()}>
              <IconUpload size={17} /><span>导入</span>
            </button>
            {/* 编组所选节点只留选区浮条上的「编组」（和快捷键），这里固定是「添加分组框」 */}
            <button type="button" className="sf-canvas-direct-add" aria-label="添加分组" title="添加分组框" onClick={() => {
              setCanvasTool('select')
              addNodeAtCanvasCenter('group')
            }}>
              <Group size={17} /><span>分组</span>
            </button>
            <span className="sf-canvas-create-divider" />
            <button type="button" className="sf-canvas-direct-add" data-ro-ok aria-label="剧本工作台" title="打开这个项目的剧本工作台（写故事、做素材、拆分镜、出片）" onClick={() => void openComicWorkspace()}>
              <Clapperboard size={17} /><span>剧本</span>
            </button>
            {selectedId ? (
              <button type="button" className="sf-canvas-mobile-node-menu" aria-label="所选节点操作" onClick={(event) => openNodeMenu(selectedId, event)}>
                <IconList size={17} />
              </button>
            ) : null}
          </div>
          {selectedNodeIds.length > 1 ? (
            <div className="sf-canvas-selection-info" role="toolbar" aria-label="多选节点操作">
              <span>{selectedNodeIds.length} 个节点</span>
              {selectedImages.length === 2 && (
                <button type="button" onClick={() => setComparison({ project: id, images: selectedImages })}
                  title="并排或滑动对照两张图，放大检查角色和场景">
                  <Columns2 size={14} />图片对照
                </button>
              )}
              {selectedNodeIds.length === 2 && selectedVideoNodes.length === 2 && (
                <button type="button" onClick={compareVideos} title="同步对照两段视频，可切换声音和查看提示词">
                  <Columns2 size={14} />视频对照
                </button>
              )}
              {canGroupSelection ? (
                <button type="button" onClick={groupSelection} title="编组 (Ctrl+G)" aria-keyshortcuts="Control+G Meta+G"><Group size={14} />编组</button>
              ) : null}
              {selectedNodeIds.some((nodeId) => canvasNodeDownload(nodeId)) ? (
                <button type="button" onClick={() => void downloadSelectedNodes()} title="把选中节点的图片 / 视频 / 音频一次下载到同一个文件夹">
                  <IconDownload size={14} />批量下载
                </button>
              ) : null}
              {batchTargetIds.length > 0 && !canvasRunActive ? (
                <button
                  type="button"
                  className="sf-batch-run-btn"
                  disabled={previewing}
                  onClick={() => void batchGenerateSelected()}
                  title="把选中的图像 / 视频 / 音频 / ComfyUI 节点一起生成（会先弹确认）"
                >
                  <IconPlay size={14} />批量生成{batchTargetIds.length < selectedNodeIds.length ? ` ${batchTargetIds.length} 个` : ''}
                </button>
              ) : null}
              {canvasRunActive ? (
                <button type="button" className="sf-batch-stop-btn" onClick={() => void stopActiveRun()} title="停止当前画布生成，已生成的结果保留">
                  <LcStop size={12} />停止
                </button>
              ) : null}
              {selectedVideoNodes.length >= 2 ? (
                <button type="button" onClick={openMergeDialog} disabled={!!ffMerge} title={ffMerge || '按画布上从左到右（同一列从上到下）的顺序拼成一条新视频'}>
                  <IconFilm size={14} />合并视频
                </button>
              ) : null}
              <span className="sh-selection-tip" title="从任一选中节点的输出口拖到目标节点，所有选中的节点会一起连过去">拖输出口可一起连线</span>
            </div>
          ) : null}
          {activeMergeJobs.length ? (
            <div className="sh-merge-chip" role="status" aria-live="polite">
              {activeMergeJobs.map((job) => (
                <span key={job.taskId} className="sh-merge-chip-item">
                  <span className="sf-spin" aria-hidden="true" />
                  <span>合并 {job.count} 段视频 · {job.stage || '处理中'}{job.progress ? ` ${Math.round(job.progress)}%` : ''}</span>
                  <span className="sh-merge-chip-bar" aria-hidden="true"><i style={{ transform: `scaleX(${Math.max(0.04, Math.min(1, (job.progress || 0) / 100))})` }} /></span>
                </span>
              ))}
            </div>
          ) : null}
          <div className="sf-canvas-tools" aria-label="画布工具">
            <button
              className="sf-canvas-edit-tool"
              onClick={undo}
              disabled={!historyCounts.undo}
              title="撤销 (Ctrl+Z)"
              aria-label="撤销"
            >
              <IconUndo size={14} />
            </button>
            <button
              className="sf-canvas-edit-tool"
              onClick={redo}
              disabled={!historyCounts.redo}
              title="重做 (Ctrl+Shift+Z)"
              aria-label="重做"
            >
              <IconRedo size={14} />
            </button>
            <button
              className="sf-canvas-edit-tool"
              onClick={() => tidyCanvas(!!selected && selected.data.nodeType !== 'group' && selectedId !== SCRIPT_CARD_ID)}
              disabled={!nodes.length}
              title={selectedId === SCRIPT_CARD_ID ? '整理剧本素材' : selectedNodeIds.length > 1 || selected?.data.nodeType === 'group'
                ? '整理所选节点（Alt+Shift+F 整理整张画布）' : '整理整张画布 (Alt+Shift+F) · 可撤销'}
              aria-label="整理"
              style={{ width: 'auto', padding: '0 8px', fontSize: 12 }}
            >
              整理
            </button>
            {!narrowCanvas && !singleSidebar && (
              <button type="button" className={`sf-canvas-edge-toggle${edgesVisible && !relatedEdgesOnly ? '' : ' on'}`} aria-keyshortcuts="B"
                aria-label={edgesVisible ? '隐藏连接线' : '显示连接线'}
                title={!edgesVisible ? '显示连接线 (B)' : relatedEdgesOnly ? '隐藏连接线 (B) · Shift+B 查看全部连线' : '隐藏连接线 (B)'}
                onClick={toggleCanvasEdges}>
                {edgesVisible ? <Waypoints size={15} /> : <EyeOff size={15} />}{edgesVisible && relatedEdgesOnly ? '关联线' : '连线'}
              </button>
            )}
            {nodes.some(node => node.data.nodeType === 'video_generation' && !node.data.workspace_id) && (
              <button type="button" className="sf-canvas-shot-review" data-ro-ok aria-haspopup="dialog"
                aria-label="连戏检查" title="连戏检查 · 查看角色、台词时长和转场提醒"
                onClick={() => setReviewOpen('all')}>
                <ListChecks size={16} /><span>连戏检查</span>
              </button>
            )}
            <span className="sf-canvas-tool-sep" />
            <button
              className="sf-canvas-edit-tool"
              onClick={() => duplicateSelected()}
              disabled={!selectedNodeIds.some(id => {
                const node = nodeById.get(id)
                return node && canCopyCanvasNode(node)
              })}
              title={selectedNodeIds.length > 1 ? '复制选中节点和它们之间的连线 (Ctrl+D)' : '复制节点 (Ctrl+D)'}
              aria-label="复制节点"
            >
              <IconCopy size={14} />
            </button>
            <button
              className="sf-canvas-mobile-zoom-tool sf-canvas-fit-tool"
              onClick={fitCanvas}
              title="适应画布 (F)"
              aria-label="适应画布"
            >
              <IconExpand size={14} />
            </button>
            <span className="sf-canvas-tool-sep" />
            <CanvasZoomControls
              labelRef={zoomLabelRef}
              initialZoom={viewportRef.current.zoom}
              getZoom={() => flowRef.current?.getViewport().zoom ?? viewportRef.current.zoom}
              hasSelection={selectedNodeIds.length > 0}
              onZoom={(zoom) => flowRef.current?.zoomTo(zoom)}
              onStep={(direction) => direction === 'in'
                ? flowRef.current?.zoomIn()
                : flowRef.current?.zoomOut()}
              onFit={fitCanvas}
              onFocus={focusSelectedNodes}
            />
            <span className="sf-canvas-tool-sep" />
            <button
              className={miniMapOpen ? 'on' : ''}
              onClick={() => setMiniMapOpen((open) => !open)}
              title="画布概览 (M)"
              aria-label="画布概览"
              aria-pressed={miniMapOpen}
            >
              <IconMap size={14} />
            </button>
            <CanvasViewOptions>
              <button type="button" aria-pressed={gridVisible} onClick={() => setGridVisible(open => !open)}>
                <Grid3x3 size={15} />网格点<kbd aria-hidden="true">.</kbd>
              </button>
              {(narrowCanvas || singleSidebar) && <button type="button" aria-pressed={edgesVisible} onClick={toggleCanvasEdges}>
                <Waypoints size={15} />连接线<kbd aria-hidden="true">B</kbd>
              </button>}
              <button type="button" aria-pressed={edgesVisible && relatedEdgesOnly} onClick={toggleRelatedEdges}
                aria-keyshortcuts="Shift+B" title="选择节点后只显示它们的上下游连线，取消选择恢复全图">
                <Waypoints size={15} />只看关联线<kbd aria-hidden="true">⇧B</kbd>
              </button>
              <button type="button" aria-pressed={snapGrid} onClick={() => setSnapGrid(on => !on)}
                title="拖动时按住 Ctrl 可临时关闭吸附">
                <LcMagnet size={15} />网格吸附
              </button>
              {narrowCanvas && <button type="button" data-ro-ok onClick={() => setShortcutHelpOpen(true)}>
                <IconHelp size={15} />快捷键帮助
              </button>}
              {canRetryRun && !canvasReadOnly && (
                <button type="button" className="sf-canvas-compact-retry" disabled={retryDisabled} onClick={() => void retryFailedRun()}>
                  <IconRefresh size={15} />{retryLabel}
                </button>
              )}
            </CanvasViewOptions>
            <span className="sf-canvas-tool-sep" />
            <button
              type="button"
              className="sf-canvas-immersive-trigger"
              title="沉浸式画布"
              aria-label="进入沉浸式画布"
              onClick={() => setImmersiveCanvas(true)}
            >
              <IconImmersive size={14} />
            </button>
            {!narrowCanvas && <button
              type="button"
              className="sf-canvas-shortcut-trigger"
              data-ro-ok
              title="快捷键（按 ? 打开）"
              aria-label="快捷键帮助"
              onClick={() => setShortcutHelpOpen(true)}
            >
              <IconHelp size={14} />
            </button>}
            <div className="sh-canvas-info" aria-live="polite">
              <CanvasSelectionInfo selected={selected} selectedCount={selectedNodeIds.length} />
              {canRetryRun ? (
                <button type="button" disabled={retryDisabled} onClick={() => void retryFailedRun()}>
                  <IconRefresh size={11} />
                  {retryLabel}
                </button>
              ) : null}
            </div>
          </div>
          {guideOpen && !nodes.length && !saveError && !canvasReadOnly && !immersiveCanvas && !addMenu && !canvasMenu ? (
            <CanvasGuide onDone={() => { localStorage.setItem('sf_canvas_guide_done', '1'); setGuideOpen(false) }} />
          ) : null}
          {nodes.length === 0 && !loadedRef.current && saveError ? (
            /* 画布没读出来：以前这里照样显示「双击画布自由生成节点」，像是画布被清空了；这时加的节点也不会保存 */
            <div className="sf-canvas-empty sf-canvas-load-error" role="alert">
              {/* 打磨17：项目不存在（被删掉 / 链接不对）时，以前也写「画布内容还在服务器上，没有丢」，会误导 */}
              {/^not found$|不存在|找不到/i.test(saveError.trim()) ? (
                <>
                  <div className="sf-canvas-empty-kicker">
                    <IconRefresh size={17} />
                    <span>画布没读出来：找不到这个项目（可能已经删掉了，或者链接不对）</span>
                  </div>
                  <p className="sf-canvas-load-error-tip">
                    点下面「返回项目列表」重新选一个项目；确定项目还在的话，点「重新读取」再试一次。
                  </p>
                </>
              ) : (
                <>
                  <div className="sf-canvas-empty-kicker">
                    <IconRefresh size={17} />
                    <span>画布没读出来：{/[\u4e00-\u9fa5]/.test(saveError) ? saveError : '连不上后端，或者网络断了'}</span>
                  </div>
                  <p className="sf-canvas-load-error-tip">
                    画布内容还在服务器上，没有丢。先别在这里加节点（现在加的不会保存），点下面「重新读取」；
                    一直读不出来：{restartHint()}。
                  </p>
                </>
              )}
              <div className="sf-canvas-empty-actions">
                <button type="button" onClick={() => window.location.reload()}>
                  <IconRefresh size={17} />
                  <span>重新读取</span>
                </button>
                <button type="button" onClick={() => nav('/projects-classic')}>
                  <IconChevron size={17} />
                  <span>返回项目列表</span>
                </button>
              </div>
            </div>
          ) : null}
          {nodes.length === 0 && !(!loadedRef.current && saveError) && (
            <div className="sf-canvas-empty sf-canvas-start" aria-label="新建画布快捷入口">
              <div className="sf-canvas-empty-kicker">
                {narrowCanvas ? '轻点上方 ＋ 添加更多节点' : <><MousePointer2 size={15} />双击空白处创建节点，或按 <kbd>Tab</kbd> 搜索</>}
              </div>
              <div className="sf-canvas-empty-actions" role="group" aria-label="开始创作">
                <button type="button" onClick={startScriptFromEmptyCanvas} title="打开 AI 助手，输入故事主题">
                  <ScrollText size={23} />
                  <span>剧本生成</span>
                </button>
                <button type="button" onClick={() => addNodeAtCanvasCenter('image_generation')}>
                  <ImagePlus size={23} />
                  <span>图片生成</span>
                </button>
                <button type="button" onClick={() => addNodeAtCanvasCenter('video_generation')}>
                  <IconVideo size={23} />
                  <span>视频生成</span>
                </button>
                <button type="button" onClick={() => addNodeAtCanvasCenter('audio_generation')}>
                  <AudioLines size={23} />
                  <span>音频生成</span>
                </button>
              </div>
              <button type="button" className="sf-start-flow" onClick={startVideoWorkflow}
                aria-label="搭建视频工作流" aria-describedby="sf-start-description">
                <span className="sf-start-steps" aria-hidden="true">
                  <span><PenLine />提示词</span><i />
                  <span><IconImage />首帧</span><i />
                  <span><IconVideo />视频</span><i />
                  <span><Clapperboard />成片</span>
                </span>
                <span className="sf-start-copy">
                  <strong>搭建视频工作流 <ArrowRight size={16} /></strong>
                  <small id="sf-start-description">自动连好 4 个节点，确认后再生成</small>
                </span>
              </button>
              <div className="sf-start-links">
                <button type="button" onClick={() => openMediaPicker()} disabled={importingMedia}
                  title="也可以直接将图片、视频或音频拖入画布">
                  <IconUpload size={17} />
                  <span>导入文件</span>
                </button>
                <button type="button" title="编辑故事、准备素材、拆分镜头和出片" onClick={() => void openComicWorkspace()}>
                  <IconFilm size={17} />
                  <span>剧本工坊</span>
                </button>
              </div>
            </div>
          )}
          {nodeMenu && nodeMenuNode ? (
            <div
              className="sf-canvas-context-menu sf-canvas-node-menu"
              role="menu"
              aria-label="节点操作"
              style={{ left: nodeMenu.x, top: nodeMenu.y, width: nodeMenu.width }}
              onDoubleClick={(event) => event.stopPropagation()}
              onContextMenu={(event) => {
                event.preventDefault()
                event.stopPropagation()
              }}
            >
              {/* 打磨16：去掉一直灰着的占位项「评级」「生成内容合规校验」「创建主体」「检验生成结果」（当前版本没接入，对新手是干扰） */}
              <button
                type="button"
                role="menuitem"
                disabled={!nodeMenuAssetId}
                title={nodeMenuAssetId ? undefined : '当前节点没有可以存进素材库的内容'}
                onClick={() => void saveNodeToLibrary(nodeMenu.nodeId)}
              >
                <IconFolder size={14} />
                <span className="sf-context-label">保存到素材库</span>
              </button>
              {linkedImages.length >= 2 && (
                <button type="button" role="menuitem" onClick={() => {
                  setComparison({ project: id, images: linkedImages })
                  setNodeMenu(null)
                }}>
                  <Columns2 size={14} />
                  <span className="sf-context-label">与参考图对照</span>
                </button>
              )}
              <button
                type="button"
                role="menuitem"
                onClick={() => layoutCanvasFromMenu(nodeMenu.nodeId)}
                title="和左下角「整理」一样：按连线顺序重新排整张画布（Ctrl+Z 可撤销）"
              >
                <IconCanvas size={14} />
                <span className="sf-context-label">优化工作流布局</span>
              </button>
              {canGroupSelection && selectedNodeIds.includes(nodeMenu.nodeId) ? (
                <button type="button" role="menuitem" onClick={groupSelection}>
                  <Group size={14} />
                  <span className="sf-context-label">编组</span>
                </button>
              ) : null}
              {nodeMenuNode.data.nodeType === 'group' && Boolean(nodeMenuNode.data.group_member_ids?.length) ? (
                <button type="button" role="menuitem" onClick={() => ungroupNode(nodeMenuNode)}>
                  <Group size={14} />
                  <span className="sf-context-label">解除编组</span>
                  <span className="sf-context-meta">Ctrl+Shift+G</span>
                </button>
              ) : null}
              <span className="sf-canvas-context-sep" />
              <button
                type="button"
                role="menuitem"
                disabled={!nodeMenuMediaPath}
                title={nodeMenuMediaPath ? undefined : '当前节点没有可下载的媒体'}
                onClick={() => void downloadCanvasNode(nodeMenu.nodeId)}
              >
                <IconDownload size={14} />
                <span className="sf-context-label">下载</span>
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={!canCopyCanvasNode(nodeMenuNode)}
                onClick={() => copySelected(nodeMenu.nodeId)}
              >
                <IconCopy size={14} />
                <span className="sf-context-label">复制节点</span>
                <span className="sf-context-meta">Ctrl+C</span>
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={!canCopyCanvasNode(nodeMenuNode)}
                onClick={() => duplicateSelected(nodeMenu.nodeId)}
              >
                <IconCopy size={14} />
                <span className="sf-context-label">创建副本</span>
                <span className="sf-context-meta">Ctrl+D</span>
              </button>
              {selectedNodeIds.length <= 1 && canCopyCanvasNode(nodeMenuNode) &&
                ['image_generation', 'video_generation'].includes(nodeMenuNode.data.nodeType) &&
                !isClipVideo(nodeMenuNode.data) && !isCapturedFrame(nodeMenuNode.data) &&
                edges.some(edge => edge.target === nodeMenuNode.id) && (
                <button type="button" role="menuitem" title="沿用提示词、生成设置和所有输入连线，保留原结果"
                  onClick={() => duplicateNodesAt([{ id: nodeMenuNode.id, position: nodeMenuNode.position }], 'draft')}>
                  <Waypoints size={14} />
                  <span className="sf-context-label">复用输入建草稿</span>
                </button>
              )}
              <button
                type="button"
                role="menuitem"
                disabled={!nodeClipboardRef.current}
                onClick={() => pasteNode()}
              >
                <IconPaste size={14} />
                <span className="sf-context-label">粘贴</span>
                <span className="sf-context-meta">Ctrl+V</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="is-danger"
                onClick={() => void removeSelected(nodeMenu.nodeId)}
              >
                <IconTrash size={14} />
                <span className="sf-context-label">删除</span>
                <span className="sf-context-meta">Ctrl+Backspace</span>
              </button>
              <span className="sf-canvas-context-sep" />
              <button
                type="button"
                role="menuitem"
                disabled={!nodeMenuTaskId}
                title={nodeMenuTaskId ? '复制这个节点最近一次生成的任务编号，排查问题时发给开发者' : '这个节点还没有生成过，没有任务编号'}
                onClick={() => void copyNodeTaskId(nodeMenu.nodeId)}
              >
                <IconCopy size={14} />
                <span className="sf-context-label">复制任务编号</span>
              </button>
            </div>
          ) : null}
          {canvasMenu && (
            <div
              className="sf-canvas-context-menu sf-canvas-pane-menu"
              role="menu"
              aria-label="画布操作"
              style={{ left: canvasMenu.x, top: canvasMenu.y, width: canvasMenu.width }}
              onDoubleClick={(event) => event.stopPropagation()}
              onContextMenu={(event) => {
                event.preventDefault()
                event.stopPropagation()
              }}
            >
              <button type="button" role="menuitem" onClick={showAddMenuFromCanvasMenu}>
                <IconCanvas size={14} />
                <span className="sf-context-label">新建节点</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => openMediaPicker(canvasMenu.position)}
              >
                <IconUpload size={14} />
                <span className="sf-context-label">导入本地素材</span>
              </button>
              <button type="button" role="menuitem" onClick={() => void pasteFromCanvasMenu()}>
                <IconPaste size={14} />
                <span className="sf-context-label">粘贴</span>
                <span className="sf-context-meta">Ctrl+V</span>
              </button>
              <button type="button" role="menuitem" onClick={openAgentFromCanvasMenu}>
                <IconSpark size={14} />
                <span className="sf-context-label">让 AI 助手处理画布</span>
              </button>
              <span className="sf-canvas-context-sep" />
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setCanvasMenu(null)
                  fitCanvas()
                }}
              >
                <IconExpand size={14} />
                <span className="sf-context-label">适应画布</span>
                <span className="sf-context-meta">F</span>
              </button>
            </div>
          )}
          {addMenu && renderAddMenu(addMenu)}
          {nodes.length > 0 ? (
            <div className="sf-canvas-hint">
              <span>{nodes.length} 个节点</span>
              <span>增量生成</span>
            </div>
          ) : null}
        </main>
        {agentOpen ? (
          <CanvasAgentPanel
            messages={agentMessages}
            input={agentInput}
            busy={agentBusy}
            busyText={agentProgress}
            liveText={agentLiveText}
            analysisTaskId={agentAnalysisId}
            stopText={agentWritingStory ? '停止写剧本' : undefined}
            selectedNodeLabel={selected ? selected.data.label || TYPE_LABEL[selected.data.nodeType] : selectedNodeIds.length ? `所选 ${selectedNodeIds.length} 个节点` : undefined}
            referencesSelectedNode={Boolean(agentReferenceNodeIds.length)}
            onToggleReference={() => setAgentExcludedSelection(agentReferenceNodeIds.length ? agentSelectionKey : null)}
            onStopWaiting={agentPlanning ? () => agentPlanningRef.current?.abort() : undefined}
            expanded={agentExpanded}
            onInput={setAgentInput}
            onSend={() => void sendToCanvasAgent()}
            onView={focusAgentChanges}
            onUndo={undoAgentMessage}
            onToggleExpanded={() => setAgentExpanded((value) => !value)}
            onClose={() => setAgentOpen(false)}
          />
        ) : null}
      </div>

      <footer className="sf-canvas-statusbar">
        <div>
          <span className="sf-status-dot online" />
          已连接服务器
        </div>
        <div>
          {canRetryRun ? (
            <button
              type="button"
              className="sf-status-retry"
              disabled={retryDisabled}
              onClick={() => void retryFailedRun()}
            >
              <IconRefresh size={11} />
              {retryLabel}
            </button>
          ) : null}
          画布 v{revisionRef.current}
        </div>
      </footer>
      {workshopDrawer ? createPortal(
        <div
          className="sh-wsd-mask"
          onPointerDown={(event) => {
            if (event.target === event.currentTarget) void closeWorkshopDrawer()
          }}
        >
          <aside className="sh-wsd" role="dialog" aria-label="剧本工坊">
            <header>
              <span className="k"><IconEdit size={12} />剧本工坊</span>
              <b>{workshopDrawer.title}</b>
              <span className="hint">在这里改剧本、素材和分镜，关闭后画布自动同步</span>
              <span className="sf-grow" />
              {window.shotfilmDesktop
                ? <button type="button" onClick={() => void closeWorkshopDrawer(true)}>在工作台打开</button>
                : <button type="button" onClick={() => window.open(`/comic/${workshopDrawer.projectId}`, '_blank')}>新窗口打开</button>}
              <button type="button" className="x" aria-label="关闭剧本工坊" title="关闭（Esc）" onClick={() => void closeWorkshopDrawer()}>✕</button>
            </header>
            <iframe title="剧本工坊" src={workshopDrawer.src} />
          </aside>
        </div>,
        document.body,
      ) : null}
      {reviewOpen && id && (
        <CanvasShotReview
          projectId={id}
          initialFilter={reviewOpen}
          notice={reviewNotice}
          onNotice={setReviewNotice}
          snapshot={snapshot}
          nodes={nodeById}
          selectedIds={selectedNodeIds}
          onMark={(shot, time, trigger) => {
            const source = nodeById.get(shot.id)
            const src = source?.data.outputUrl
            if (!source || !src || videoUrl(src) !== shot.video) {
              toast.warn('成片已变化，请返回检查后重新预演')
              return
            }
            setMediaDialog({ kind: 'marks', nodeId: shot.id, src, time, label: shot.label, trigger,
              guide: shot.stale || source.data.status === 'stale' ? undefined : shot, ...reviewTarget(id, source) })
          }}
          onConnect={canvasReadOnly || running ? undefined : connectShotReferences}
          onDetach={canvasReadOnly || running ? undefined : (target, source, edgeId) => {
            const graph = liveGraphRef.current
            const link = graph.edges.find(e => e.id === edgeId)
            const text = graph.nodes.find(n => n.id === source)?.data.nodeType === 'prompt'
            if (!link || link.target !== target || link.source !== source || (!text && link.data?.role !== 'reference')) {
              toast.warn('连线已变化，请重新检查本镜')
              return
            }
            settleHistory()
            removeReference(edgeId)
            setReviewNotice(text ? '已断开本镜文本，原稿仍保留。Ctrl+Z 可撤销' : '已移除本镜引用，素材仍保留。Ctrl+Z 可撤销')
          }}
          onReuse={canvasReadOnly || running ? undefined : reuseShotReference}
          workflows={comfyWorkflows}
          onAssign={canvasReadOnly || running ? undefined : (id, original, prompt, nextVoice) => {
            const node = liveGraphRef.current.nodes.find(n => n.id === id)
            if (!node || node.data.nodeType !== 'video_generation' || node.data.workspace_id || node.data.prompt !== original) {
              toast.warn('镜头已变化，请重新检查本镜')
              return
            }
            settleHistory()
            updateNode(id, { ...textNodePatch(node.data, prompt), params: editedShotParams(node.data, prompt, true) })
            const change = nextVoice === 'inner' ? '已改为心声，闭口留声' : nextVoice === 'dialogue' ? '已改为对白，开口说话' : '已更新本镜说话人'
            setReviewNotice(change + '，Ctrl+Z 可撤销')
          }}
          onRepair={canvasReadOnly || running ? undefined : changes => {
            settleHistory()
            const patches = new Map(changes.map(({ id, ...patch }) => [id, patch]))
            setNodes(current => current.map(node => {
              const patch = patches.get(node.id)
              return patch ? { ...node, data: { ...node.data, params: { ...node.data.params, ...patch } } } : node
            }))
            const summary = changes.length > 1 ? '已延长 ' + changes.length + ' 镜'
              : 'duration' in changes[0] ? '本镜已延长到 ' + changes[0].duration + ' 秒' : '已开启本镜声音'
            setReviewNotice(summary + '，Ctrl+Z 可撤销')
          }}
          onClose={() => setReviewOpen(false)}
          onLocate={nodeId => { setReviewOpen(false); focusCanvasNode(nodeId) }}
        />
      )}
      {selected && selected.id === storyboardId && !canvasReadOnly && (
        <CanvasStoryboardDialog
          source={String(selected.data.prompt || '')}
          assets={nodes.filter(n => n.data.nodeType === 'project_asset')}
          nodeCount={nodes.length}
          edgeCount={edges.length}
          onCreate={createStoryboard}
          onClose={() => setStoryboardId(null)}
        />
      )}
      {comparison?.project === id && ('images' in comparison ? (
        <CanvasImageCompare images={comparison.images} onClose={() => setComparison(null)} />
      ) : (
        <Suspense fallback={<Modal open width={680} title="视频对照" onClose={() => setComparison(null)}>正在打开对照…</Modal>}>
          <ClipCompareDialog videos={comparison.videos} onClose={() => setComparison(null)}
            onLocate={nodeId => { setComparison(null); focusCanvasNode(nodeId) }} />
        </Suspense>
      ))}
      {selected && nextShot && selected.id === nextShot.id && !canvasReadOnly && (
        <CanvasNextShotDialog
          source={selected.data}
          durations={nextShot.durations}
          voices={connections.upstream.filter(item => isAudioInput(item) && item.voiceActor && item.audioUrl)}
          references={connections.upstream.flatMap(item => {
            const node = nodeById.get(item.id)
            return node && inputKindOf(node) === 'image' && (!item.role || item.role === 'reference') ? [node] : []
          })}
          onCreate={createNextShot}
          onClose={() => setNextShot(null)}
        />
      )}
      {workshopDialog ? (
        <Modal open title="剧本工坊" sub="一张画布可以挂多个剧本：每个工坊的素材和分镜都会连回它自己" width={520}
          onClose={() => setWorkshopDialog(null)}
          footer={workshopTab === 'new' ? (
            <>
              <button className="sf-btn" onClick={() => setWorkshopDialog(null)} disabled={workshopBusy}>取消</button>
              <button className="sf-btn primary" onClick={() => void createWorkshop()} disabled={workshopBusy}>
                {workshopBusy ? <span className="sf-spin" /> : null}
                创建并打开
              </button>
            </>
          ) : undefined}>
          <div className="sh-wsdlg-tabs">
            <button type="button" className={workshopTab === 'new' ? 'on' : ''} onClick={() => setWorkshopTab('new')}>新建剧本</button>
            <button type="button" className={workshopTab === 'link' ? 'on' : ''} onClick={() => setWorkshopTab('link')}>关联已有剧本</button>
          </div>
          {workshopTab === 'new' ? (
            <label className="sh-wsdlg-field">
              <span>工坊名称</span>
              <input
                autoFocus
                value={workshopName}
                maxLength={60}
                placeholder="例如：番外篇 · 雪夜"
                onChange={(event) => setWorkshopName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing) void createWorkshop()
                }}
              />
              <small>风格、画幅和模型沿用当前画布项目，创建后直接在工坊里写故事。</small>
            </label>
          ) : (
            <div className="sh-wsdlg-link">
              <input value={linkQuery} placeholder="搜索剧本项目" onChange={(event) => setLinkQuery(event.target.value)} />
              <div className="list">
                {linkCandidates === null ? <div className="sf-hint">正在读取项目…</div> : null}
                {(linkCandidates || [])
                  .filter((item) => item.status !== 'archived' && item.title.toLowerCase().includes(linkQuery.trim().toLowerCase()))
                  .slice(0, 60)
                  .map((item) => {
                    const linked = nodes.some((node) => node.id === workshopCardId(item.id))
                    return (
                      <button key={item.id} type="button" disabled={linked} onClick={() => linkWorkshop(item)}>
                        <b>{item.title}</b>
                        <small>{linked ? '已在画布上' : item.updated_at ? `更新于 ${formatTime(item.updated_at)}` : ''}</small>
                      </button>
                    )
                  })}
                {linkCandidates && !linkCandidates.length ? <div className="sf-hint">还没有其他剧本项目</div> : null}
              </div>
            </div>
          )}
        </Modal>
      ) : null}
      {shortcutHelpOpen ? <CanvasShortcutHelp onClose={closeShortcutHelp} /> : null}
      {imageViewer ? (
        <CanvasImageViewer src={imageViewer.src} title={imageViewer.title} onClose={() => setImageViewer(null)} />
      ) : null}
      {mediaDialog?.kind === 'annotate' ? (
        <CanvasAnnotateEditor
          src={mediaDialog.src}
          title={String(nodes.find((node) => node.id === mediaDialog.nodeId)?.data.label || '标注')}
          onClose={() => setMediaDialog(null)}
          onSave={(blob, mode) => confirmAnnotate(blob, mode)}
        />
      ) : null}
      {mergeDialog ? (
        <CanvasMergeVideosDialog
          clips={mergeDialog}
          busy={mergeSubmitting}
          onClose={() => setMergeDialog(null)}
          onConfirm={(clips) => void confirmMerge(clips)}
        />
      ) : null}
      {libraryPicker ? (
        <CanvasAssetPicker
          projectId={id || ''}
          projectTitle={project?.title || ''}
          projectAssets={projectAssets}
          onCanvasAssetIds={new Set(nodes.map((node) => String(node.data.asset_id || '')).filter(Boolean))}
          onClose={() => setLibraryPicker(null)}
          onConfirm={(picks) => addLibraryItems(picks, libraryPicker.anchor)}
          onOpenSettings={() => {
            setLibraryPicker(null)
            void openComicWorkspace('assets')
          }}
          onImport={() => {
            setLibraryPicker(null)
            openMediaPicker(libraryPicker.anchor)
          }}
        />
      ) : null}
      {mediaDialog?.kind === 'grid' ? (
        <GridSplitDialog src={mediaDialog.src} busy={mediaBusy} onClose={() => setMediaDialog(null)}
          onConfirm={(rows, cols) => void confirmGridSplit(rows, cols)} />
      ) : null}
      {mediaDialog?.kind === 'crop' ? (
        <CropDialog src={mediaDialog.src} busy={mediaBusy} onClose={() => setMediaDialog(null)}
          onConfirm={(rect) => void confirmCrop(rect)} />
      ) : null}
      {mediaDialog?.kind === 'marks' && (
        <Suspense fallback={<Modal open width={680} title="审片标记" onClose={() => setMediaDialog(null)}>正在打开审片…</Modal>}>
          <ClipMarkersDialog projectId={mediaDialog.projectId} projectTitle={project?.title || ''}
            clipId={mediaDialog.clipId} url={mediaDialog.src} label={mediaDialog.label} time={mediaDialog.time}
            guide={mediaDialog.guide}
            onDraft={canRepair ? createRepairDraft : undefined}
            onClose={() => {
              setMediaDialog(null)
              // 首次加载会经过占位弹窗，不能把焦点还给已经卸载的占位层。
              if (mediaDialog.trigger) requestAnimationFrame(() => mediaDialog.trigger?.focus({ preventScroll: true }))
            }} />
        </Suspense>
      )}
      {mediaDialog?.kind === 'trim' ? (
        <TrimDialog src={mediaDialog.src} initialTime={mediaDialog.time} busy={mediaBusy} onClose={() => setMediaDialog(null)}
          onConfirm={(start, end) => void confirmTrim(start, end)} />
      ) : null}
      {replaceUndo ? (
        <div className="sh-undo-bar" role="status" aria-live="polite">
          <span title={`已替换「${replaceUndo.label}」的图片`}>已替换「{replaceUndo.label}」的图片</span>
          <button type="button" className="sh-undo-bar-action" onClick={() => void revertReplace()}>
            撤销
          </button>
          <button type="button" className="sh-undo-bar-close" aria-label="关闭提示" title="关闭" onClick={() => setReplaceUndo(null)}>
            ×
          </button>
        </div>
      ) : null}
      <Lightbox
        open={Boolean(lightboxMedia)}
        src={lightboxMedia?.src || ''}
        kind={lightboxMedia?.kind || 'image'}
        title={lightboxMedia?.title}
        onClose={() => setLightboxMedia(null)}
      />
    </div>
  )
}

export function CanvasAgentPanel({
  messages,
  input,
  busy,
  busyText,
  liveText: storyText,
  analysisTaskId,
  stopText,
  selectedNodeLabel,
  referencesSelectedNode,
  onToggleReference,
  onStopWaiting,
  expanded,
  onInput,
  onSend,
  onView,
  onUndo,
  onToggleExpanded,
  onClose,
}: {
  messages: AgentMessage[]
  input: string
  busy: boolean
  busyText: string
  /** 流式写剧本时边写边显示的正文 */
  liveText?: string
  analysisTaskId?: string
  /** 停止按钮的说法（默认「停止等待」） */
  stopText?: string
  selectedNodeLabel?: string
  referencesSelectedNode?: boolean
  onToggleReference?: () => void
  onStopWaiting?: () => void
  expanded: boolean
  onInput: (value: string) => void
  onSend: () => void
  onView: (nodeIds: string[]) => void
  onUndo: (message: AgentMessage) => void
  onToggleExpanded: () => void
  onClose: () => void
}) {
  const listRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLTextAreaElement | null>(null)
  const followMessagesRef = useRef(true)
  const composingRef = useRef(false)
  const visibleMessages = messages.filter((message) => message.id !== AGENT_WELCOME.id)
  const showEmpty = !visibleMessages.length && !busy
  const analysis = useTaskLiveBoard(analysisTaskId, busy && !!analysisTaskId, true)
  const liveText = analysisTaskId
    ? analysis.text || analysis.items.map((row) => [row.title, row.body].filter(Boolean).join('\n')).join('\n\n')
    : storyText

  useEffect(() => {
    const list = listRef.current
    if (list && !showEmpty && followMessagesRef.current) list.scrollTop = list.scrollHeight
  }, [busy, busyText, liveText, messages, showEmpty])

  function submitMessage() {
    if (busy || !input.trim() || composingRef.current) return
    followMessagesRef.current = true
    onSend()
  }

  return (
    <aside
      className={`sf-canvas-agent${expanded ? ' is-expanded' : ''}`}
      id="canvas-agent"
      aria-label="AI 助手"
    >
      <header className="sf-agent-head">
        <span className="sf-agent-mark">
          <IconSpark size={15} />
        </span>
        <div className="sf-agent-title">
          <b>AI 助手</b>
          <small title="可输入 $分镜 或 $视频提示词 指定技能">画布 · 可用技能：分镜、视频提示词</small>
        </div>
        <div className="sf-agent-head-actions">
          <button
            type="button"
            aria-label={expanded ? '收起为浮窗' : '展开到侧栏'}
            title={expanded ? '收起为浮窗' : '展开到侧栏'}
            onClick={onToggleExpanded}
          >
            <IconExpand size={14} />
          </button>
          <button type="button" aria-label="关闭 AI 助手" title="关闭" onClick={onClose}>
            <IconClose size={15} />
          </button>
        </div>
      </header>
      <div
        className="sf-agent-messages"
        ref={listRef}
        aria-live="polite"
        onScroll={(event) => {
          const list = event.currentTarget
          followMessagesRef.current = list.scrollHeight - list.scrollTop - list.clientHeight < 48
        }}
      >
        {showEmpty ? (
          <div className="sf-agent-empty">
            <span className="sf-agent-orb" aria-hidden="true"><IconSpark size={24} /></span>
            <b>让 AI 助手辅助你的创作</b>
            <div className="sf-agent-starters">
              {[
                ['一键整片', '$一键出片 根据当前画布已有的故事和镜头，用远程 ComfyUI 完成整片：先锁定角色和场景，再逐镜生成构图参考与 H3 英文视频提示词，生成视频后合成；复用已完成素材，失败只修对应镜头。'],
                ['生成一组分镜', '$分镜 根据当前画布生成一组连续分镜，并保持角色、场景和道具一致。'],
                ['优化视频提示词', '$视频提示词 优化所选镜头的视频提示词，写清表演、动作和运镜。'],
                ['优化当前流程', '检查当前画布连线，补齐缺失的图片、视频和成片输出流程。'],
                ['整理项目素材', '把当前项目里的角色、场景和道具整理成可复用素材。'],
              ].map(([label, prompt]) => (
                <button
                  key={label}
                  type="button"
                  onClick={() => {
                    onInput(prompt)
                    inputRef.current?.focus()
                  }}
                >
                  <IconSpark size={13} />
                  <span>{label}</span>
                  <IconChevron size={12} />
                </button>
              ))}
            </div>
          </div>
        ) : null}
        {visibleMessages.map((message) => (
          <article key={message.id} className={`sf-agent-message ${message.role}`}>
            {message.skillsUsed?.length ? (
              <small className="sf-agent-skills-used">技能 · {message.skillsUsed.join('、')}</small>
            ) : null}
            <div className="sf-agent-message-text">{message.text}</div>
            {message.viewNodeIds?.length || message.undo ? (
              <div className="sf-agent-message-actions">
                {message.viewNodeIds?.length ? (
                  <button
                    type="button"
                    onClick={() => onView(message.viewNodeIds || [])}
                  >
                    <IconExpand size={12} />
                    在画布上查看
                  </button>
                ) : null}
                {message.undo ? (
                  <button
                    type="button"
                    disabled={busy || message.undone}
                    onClick={() => onUndo(message)}
                  >
                    <IconUndo size={12} />
                    {message.undone ? '已撤销' : '撤销这一轮'}
                  </button>
                ) : null}
              </div>
            ) : null}
          </article>
        ))}
        {busy && liveText ? (
          <article className="sf-agent-message assistant sf-agent-live">
            <div className="sf-agent-message-text sf-agent-live-text">{liveText}</div>
          </article>
        ) : null}
        {busy ? (
          <div className="sf-agent-thinking">
            <span className="sf-spin" aria-hidden="true" />
            <span role="status">{busyText || '正在调整画布'}</span>
            {onStopWaiting ? <button type="button" onClick={onStopWaiting}>{stopText || '停止等待'}</button> : null}
          </div>
        ) : null}
      </div>
      <form
        className="sf-agent-composer"
        onSubmit={(event) => {
          event.preventDefault()
          submitMessage()
        }}
      >
        <details className="sf-agent-quick-generation">
          <summary>快捷生成</summary>
          <div className="sf-agent-starters">
            {QUICK_GENERATION.map((preset) => (
              <button
                key={preset.label}
                type="button"
                title={preset.description}
                onClick={() => {
                  const previous = QUICK_GENERATION.find((item) => input.startsWith(`${item.prompt}\n\n创作需求：`))
                  const request = previous ? input.slice(previous.prompt.length + '\n\n创作需求：'.length) : input.trim()
                  onInput(`${preset.prompt}\n\n创作需求：${request}`)
                  inputRef.current?.focus()
                }}
              >
                <IconSpark size={13} />
                <span>{preset.label}</span>
                <IconChevron size={12} />
              </button>
            ))}
          </div>
        </details>
        <div className="sf-agent-reference">
          {selectedNodeLabel && referencesSelectedNode ? (
            <span title={selectedNodeLabel}>引用节点 · <strong>{selectedNodeLabel}</strong></span>
          ) : <span>范围 · 当前画布</span>}
          {selectedNodeLabel ? (
            <button
              type="button"
              aria-label={referencesSelectedNode ? '移除节点引用' : '引用所选节点'}
              title={referencesSelectedNode ? '移除节点引用' : `引用 ${selectedNodeLabel}`}
              onClick={onToggleReference}
            >
              {referencesSelectedNode ? '移除' : '引用所选节点'}
            </button>
          ) : null}
        </div>
        <textarea
          ref={inputRef}
          value={input}
          onChange={(event) => onInput(event.target.value)}
          onCompositionStart={() => { composingRef.current = true }}
          onCompositionEnd={() => { composingRef.current = false }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || composingRef.current || event.keyCode === 229) return
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault()
              submitMessage()
            }
          }}
          placeholder="让 AI 助手调整画布"
          aria-label="给 AI 助手发消息"
          rows={3}
        />
        <div className="sf-agent-composer-foot">
          <span>{busy ? '执行中，可继续起草下一条' : 'Enter 发送 · Shift+Enter 换行'}</span>
          <button
            type="submit"
            aria-label="发送给 AI 助手"
            disabled={busy || !input.trim()}
          >
            {busy ? <span className="sf-spin" /> : <IconSend size={15} />}
          </button>
        </div>
      </form>
    </aside>
  )
}

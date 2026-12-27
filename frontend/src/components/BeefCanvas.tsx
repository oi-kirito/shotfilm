/*
 * Interaction model adapted from BeefTV's MIT-era infinite canvas.
 * Source: glanderness/BeefTV @ a96baf082f478901ed558c91a80bc29dfade523c
 * License: MIT. See BeefCanvas.LICENSE.txt.
 */
import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import type { Edge, Node, XYPosition, Viewport } from '@xyflow/react'
import { canvasWheelIntent, wheelDeltaToPixels } from '../lib/canvasWheel'
import {
  alignCanvasNode,
  type AlignmentGuide,
  type AlignmentRect,
} from '../lib/canvasAlignment'
import { displayNodeLabel } from '../lib/canvasLabel'
import { thumbUrl } from '../lib/api'
import { videoDraftSummary } from '../lib/canvasShot'
import { WORKSHOP_GROUP_TOP } from '../lib/workshopLayout'

type CanvasNode = Pick<Node, 'id' | 'position' | 'selected' | 'zIndex'> & {
  data?: unknown
}

type CanvasEdge = Pick<
  Edge,
  'id' | 'source' | 'target' | 'selected' | 'className' | 'animated'
> & {
  label?: ReactNode
  data?: Record<string, unknown>
}

type NodeSize = {
  width: number
  height: number
}

type CanvasSize = NodeSize

type WorldRect = {
  left: number
  top: number
  right: number
  bottom: number
}

type MiniMapLayout = WorldRect & {
  scale: number
  offsetX: number
  offsetY: number
}

export type PortDirection = 'input' | 'output'

const MINIMAP_WIDTH = 168
const MINIMAP_HEIGHT = 108
const VIEWPORT_OVERSCAN = 640
/** 低于这个缩放比例时，没选中的节点画成简化卡片 */
const LOD_ZOOM = 0.35
/** 网格吸附步长（网格点间距 48 的一半） */
const GRID_SNAP = 24
const CONNECTION_AUTO_PAN_EDGE = 56
const CONNECTION_AUTO_PAN_MAX_SPEED = 960

type FitViewOptions = {
  padding?: number
  minZoom?: number
  maxZoom?: number
  duration?: number
  nodes?: Array<{ id: string }>
}

export type BeefCanvasHandle = {
  fitView: (options?: FitViewOptions) => void
  zoomIn: (options?: { duration?: number }) => void
  zoomOut: (options?: { duration?: number }) => void
  zoomTo: (zoom: number, options?: { duration?: number }) => void
  getViewport: () => Viewport
  setViewport: (viewport: Viewport) => void
  screenToFlowPosition: (position: XYPosition) => XYPosition
  getNodesBounds: (ids: string[]) => WorldRect | null
}

/** 只用来显示的关系线（剧本工坊 → 素材组 / 分镜组），不进画布数据、不参与生成 */
export type CanvasLink = { id: string; source: string; target: string; label?: string }

type BeefCanvasProps = {
  nodes: CanvasNode[]
  edges: CanvasEdge[]
  links?: CanvasLink[]
  viewport: Viewport
  selectedNodeId: string | null
  selectedNodeIds?: string[]
  pendingTextIds?: ReadonlySet<string>
  onNodesSelect?: (nodeIds: string[]) => void
  onNodesMove?: (positions: Array<{ id: string; position: XYPosition }>) => void
  /** 按住 Alt 拖动：在落点复制一份，原节点不动 */
  onNodesDuplicate?: (positions: Array<{ id: string; position: XYPosition }>) => void
  /** 拖动时吸附网格（每 24px），按住 Ctrl / ⌘ 临时关闭吸附和对齐 */
  snapToGrid?: boolean
  expandedNodeId?: string | null
  showMiniMap?: boolean
  /** 11-24 照 SHUO：网格点（快捷键 .）、连接线（快捷键 B）显隐，只影响显示 */
  showGrid?: boolean
  showEdges?: boolean
  relatedEdgesOnly?: boolean
  panMode?: boolean
  overlayNodeId?: string | null
  onOverlayHostChange?: (host: HTMLDivElement | null) => void
  renderNode: (
    node: CanvasNode,
    dragging: boolean,
    interactionLocked: boolean,
  ) => ReactNode
  onViewportChange: (viewport: Viewport) => void
  onNodeClick: (nodeId: string) => void
  onNodeContextMenu: (
    nodeId: string,
    position: XYPosition,
    event: ReactMouseEvent<HTMLDivElement>,
  ) => void
  onNodeMove: (nodeId: string, position: XYPosition) => void
  onEdgeClick: (edgeId: string) => void
  onConnect: (sourceId: string, targetId: string, targetRole?: string) => void
  /** 多选状态下从其中一个节点的输出口拖线：所有选中的节点一起连到目标（不传就只连拖的那一个） */
  onConnectMany?: (sourceIds: string[], targetId: string) => void
  onConnectionDrop: (
    sourceId: string,
    direction: PortDirection,
    position: XYPosition,
    event: PointerEvent,
  ) => void
  onPaneClick: () => void
  onPaneDoubleClick: (
    position: XYPosition,
    event: ReactPointerEvent<HTMLDivElement>,
  ) => void
  onPaneContextMenu: (
    position: XYPosition,
    event: ReactMouseEvent<HTMLDivElement>,
  ) => void
}

type LayoutNodeCacheEntry = {
  sourceNode: CanvasNode
  aspect: number
  layoutNode: CanvasNode
}

/** 节点标题改名：BeefCanvas 只负责输入，由页面决定怎么保存（素材节点要同步回工坊） */
export const CANVAS_NODE_RENAME_EVENT = 'shotfilm:canvas-node-rename'
/** 节点右上角「上传」替换图片的进度：detail = { id, percent: 0-100 | null, error?: string } */
export const CANVAS_NODE_UPLOAD_EVENT = 'shotfilm:canvas-node-upload'

export const MIN_ZOOM = 0.1
const DISTANT_ZOOM = 0.25
const MAX_ZOOM = 2.4
const CANVAS_IGNORE_SELECTOR =
  '[data-canvas-no-drag],.nodrag,button,input,textarea,select,a,[contenteditable]:not([contenteditable="false"])'
const CANVAS_WHEEL_IGNORE_SELECTOR =
  '[data-canvas-no-zoom],.nodrag,.nowheel,input,textarea,select,[contenteditable]:not([contenteditable="false"])'

const NODE_LABELS: Record<string, string> = {
  prompt: '提示词',
  project_asset: '项目素材',
  image_generation: '图像生成',
  video_generation: '视频生成',
  audio_generation: '声音生成',
  comfyui: 'ComfyUI',
  output: '成片输出',
  note: '注释',
}

function clampZoom(value: number) {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value))
}

function gridSize(zoom: number) {
  // 总览时隔行取点，避免网格比缩略图还抢眼。
  const gap = 48 * zoom * (zoom < DISTANT_ZOOM ? 4 : zoom < 0.5 ? 2 : 1)
  return `${gap}px ${gap}px`
}

function rectsIntersect(first: WorldRect, second: WorldRect) {
  return (
    first.left <= second.right &&
    first.right >= second.left &&
    first.top <= second.bottom &&
    first.bottom >= second.top
  )
}

function nodeData(node: CanvasNode) {
  return (node.data || {}) as Record<string, unknown>
}

function explicitMediaAspect(node: CanvasNode) {
  const data = nodeData(node)
  if (data.nodeType === 'prompt') return null
  const direct = Number(data.aspect_ratio ?? data.aspectRatio)
  if (Number.isFinite(direct) && direct > 0.1) return direct
  const width = Number(data.width)
  const height = Number(data.height)
  if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
    return width / height
  }
  const params =
    data.params && typeof data.params === 'object'
      ? (data.params as Record<string, unknown>)
      : {}
  const match = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(
    String(params.ratio || ''),
  )
  if (match) {
    const ratio = Number(match[1]) / Number(match[2])
    if (Number.isFinite(ratio) && ratio > 0.1) return ratio
  }
  return null
}

function mediaAspect(node: CanvasNode) {
  return explicitMediaAspect(node) ?? 16 / 9
}

export function resolvedAspectRatios(nodes: CanvasNode[], edges: CanvasEdge[]) {
  const parents = new Map<string, string[]>()
  for (const edge of edges) {
    parents.set(edge.target, [...(parents.get(edge.target) || []), edge.source])
  }
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const resolved = new Map<string, number>()
  const visiting = new Set<string>()

  const resolve = (nodeId: string): number | null => {
    const known = resolved.get(nodeId)
    if (known) return known
    const node = byId.get(nodeId)
    if (!node || visiting.has(nodeId)) return null
    const direct = explicitMediaAspect(node)
    if (direct) {
      resolved.set(nodeId, direct)
      return direct
    }
    visiting.add(nodeId)
    const upstream = (parents.get(nodeId) || [])
      .map(resolve)
      .find((aspect): aspect is number => Boolean(aspect))
    visiting.delete(nodeId)
    if (upstream) {
      resolved.set(nodeId, upstream)
      return upstream
    }
    return null
  }

  for (const node of nodes) resolve(node.id)
  return resolved
}

function mediaLayout(node: CanvasNode, aspect = mediaAspect(node)) {
  if (aspect < 0.85) {
    return { aspect, width: 300, height: Math.round(300 / aspect), size: 'portrait' }
  }
  if (aspect < 1.15) {
    return { aspect, width: 360, height: Math.round(360 / aspect), size: 'square' }
  }
  return { aspect, width: 480, height: Math.round(480 / aspect), size: 'landscape' }
}

function isMediaNode(node: CanvasNode) {
  const data = nodeData(node)
  return (
    ['image_generation', 'video_generation', 'project_asset', 'output'].includes(
      String(data.nodeType || ''),
    ) &&
    Boolean(data.previewUrl || data.outputUrl || data.asset_url)
  )
}

function isAudioMediaNode(node: CanvasNode) {
  const data = nodeData(node)
  const type = String(data.nodeType || '')
  return type === 'audio_generation' || (type === 'project_asset' && data.asset_kind === 'audio')
}

export function estimatedSize(node: CanvasNode, aspect?: number): NodeSize {
  const data = nodeData(node)
  const type = String(data.nodeType || '')
  if (isAudioMediaNode(node)) {
    return { width: 360, height: data.audioUrl ? 166 : node.selected ? 250 : 150 }
  }
  if (
    type === 'image_generation' ||
    type === 'video_generation' ||
    type === 'output' ||
    type === 'project_asset'
  ) {
    const layout = mediaLayout(node, aspect)
    return { width: layout.width, height: layout.height }
  }
  if (type === 'comfyui') {
    return {
      width: 320,
      height: data.previewUrl ? 380 : node.selected ? 280 : 160,
    }
  }
  if (type === 'group') return { width: Number(data.width) || 520, height: Number(data.height) || 320 }
  if (type === 'note') return { width: Number(data.width) || 260, height: Number(data.height) || 120 }
  /* 剧本工坊卡片（带「打开剧本」）实际约 400×250，按普通文本节点估会小一半，找空位时会压到旁边的素材 */
  if (data.workspace_script) return { width: 400, height: 260 }
  if (type === 'prompt') {
    return {
      width: Math.max(232, Math.min(960, Number(data.width) || 320)),
      height: Math.max(184, Math.min(1000, Number(data.height) || 240)),
    }
  }
  return { width: 240, height: node.selected ? 230 : 116 }
}

function groupMemberIds(node: CanvasNode): string[] {
  const data = nodeData(node)
  return data.nodeType === 'group' && Array.isArray(data.group_member_ids) ? data.group_member_ids : []
}

function boundsOf(nodes: CanvasNode[], sizeOf: (node: CanvasNode) => NodeSize): WorldRect | null {
  if (!nodes.length) return null
  const rects = nodes.map((node) => ({ ...node.position, ...sizeOf(node) }))
  return {
    left: Math.min(...rects.map((rect) => rect.x)),
    top: Math.min(...rects.map((rect) => rect.y)),
    right: Math.max(...rects.map((rect) => rect.x + rect.width)),
    bottom: Math.max(...rects.map((rect) => rect.y + rect.height)),
  }
}

function connectionPath(startX: number, startY: number, endX: number, endY: number) {
  const curve = Math.max(48, Math.abs(endX - startX) * 0.46)
  return `M ${startX} ${startY} C ${startX + curve} ${startY}, ${endX - curve} ${endY}, ${endX} ${endY}`
}

function NodePort({
  nodeId,
  direction,
  forceVisible,
  onStartConnection,
}: {
  nodeId: string
  direction: PortDirection
  forceVisible: boolean
  onStartConnection: (
    event: ReactPointerEvent<HTMLButtonElement>,
    nodeId: string,
    direction: PortDirection,
  ) => void
}) {
  const defaultOffset = direction === 'input' ? -24 : 24
  const [active, setActive] = useState(false)

  return (
    <div
      className={[
        'beef-node-port-zone',
        `beef-node-port-zone-${direction}`,
        active ? 'is-active' : '',
        forceVisible ? 'is-forced' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      data-canvas-no-drag
      onPointerEnter={() => setActive(true)}
      onPointerLeave={() => setActive(false)}
    >
      <button
        type="button"
        className={`beef-node-port beef-node-port-${direction}`}
        style={
          {
            '--beef-port-x': `${defaultOffset}px`,
            '--beef-port-y': '0px',
          } as CSSProperties
        }
        aria-label={direction === 'input' ? '连接到此节点' : '从此节点连线'}
        title={direction === 'input' ? '拖线到这里' : '拖动创建连接'}
        data-canvas-no-drag
        onPointerDown={(event) => onStartConnection(event, nodeId, direction)}
      >
        <i />
      </button>
    </div>
  )
}

const MeasuredNode = memo(function MeasuredNode({
  node,
  selected,
  related,
  expandedSource,
  size,
  connectionSource,
  connectionTarget,
  entering = false,
  lod = false,
  onMeasure,
  onPointerDown,
  onStartConnection,
  children,
}: {
  node: CanvasNode
  selected: boolean
  related: boolean
  expandedSource: boolean
  size: NodeSize
  connectionSource: boolean
  connectionTarget: boolean
  /** 刚加到画布上：播一次轻微的淡入 */
  entering?: boolean
  /** 性能：缩得很小时只画简化卡片（画面缩略图或标题），尺寸沿用完整节点最后一次量到的大小 */
  lod?: boolean
  onMeasure: (nodeId: string, size: NodeSize) => void
  onPointerDown: (
    event: ReactPointerEvent<HTMLDivElement>,
    node: CanvasNode,
  ) => void
  onStartConnection: (
    event: ReactPointerEvent<HTMLButtonElement>,
    nodeId: string,
    direction: PortDirection,
  ) => void
  children: ReactNode
}) {
  const elementRef = useRef<HTMLDivElement | null>(null)
  const data = nodeData(node)
  const type = String(data.nodeType || '')
  const media = isMediaNode(node)
  const audio = isAudioMediaNode(node)
  const layout = mediaLayout(node)
  /* 旧版自动名「分镜视频N」显示成工作台的叫法「片段 0N」（数据不改） */
  const caption = displayNodeLabel(data.label) || NODE_LABELS[type] || ''
  /* 从素材库添加的节点：标题前的小字写「素材库」（旧节点存的「资产库 · …」也显示成素材库），悬停看具体来源 */
  const librarySource = data.library_source && typeof data.library_source === 'object'
    ? String((data.library_source as { label?: unknown }).label || '素材库').replace(/^资产库/, '素材库')
    : ''
  /* 点选中节点的标题就地改名（照 shuo）：回车 / 失焦保存，Esc 取消 */
  const [renaming, setRenaming] = useState(false)
  const [nameDraft, setNameDraft] = useState('')
  const renameInputRef = useRef<HTMLInputElement | null>(null)
  /* 防重复提交：回车提交后输入框卸载还会再触发一次 blur；Esc 取消后也不能被 blur 偷偷保存 */
  const renameDoneRef = useRef(true)
  const nameDraftRef = useRef('')
  const composingRef = useRef(false)
  /* 按下时节点是否已选中：第一次点标题只是选中节点，第二次点才进入改名 */
  const selectedAtPressRef = useRef(false)
  const renamable = !String(node.id).startsWith('workspace-video:')
  useEffect(() => {
    if (!renaming) return
    const input = renameInputRef.current
    input?.focus()
    input?.select()
  }, [renaming])
  function startRename() {
    renameDoneRef.current = false
    composingRef.current = false
    nameDraftRef.current = caption
    setNameDraft(caption)
    setRenaming(true)
  }
  function commitRename() {
    if (renameDoneRef.current) return
    renameDoneRef.current = true
    const next = nameDraftRef.current.trim()
    setRenaming(false)
    if (!next || next === caption) return
    window.dispatchEvent(new CustomEvent(CANVAS_NODE_RENAME_EVENT, { detail: { id: node.id, label: next.slice(0, 60) } }))
  }
  function cancelRename() {
    renameDoneRef.current = true
    setRenaming(false)
  }
  /* 点别处取消选中时：按「点别处保存」处理，而不是把已经输入的名字丢掉 */
  useEffect(() => {
    if (!selected && renaming) commitRename()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected])
  /* 输入框宽度跟着字数走：中文按 2 个字符宽算（field-sizing 不支持时的兜底） */
  const renameSize = Math.min(
    32,
    Math.max(10, [...nameDraft].reduce((sum, ch) => sum + (/[\u2e80-\uffff]/.test(ch) ? 2 : 1), 0) + 2),
  )
  const canReceive = !['prompt', 'project_asset', 'group', 'note'].includes(type)
  const canSend = !['output', 'group', 'note'].includes(type)
  // 只复用画面区的缩略图，避免把提示词里的素材、模型图标当成成片。
  const thumbnail = lod && media && !audio ? thumbUrl(String(data.outputUrl || data.previewUrl || ''), 640) : ''
  const draft = lod && !thumbnail && type === 'video_generation' && !data.workspace_id
    && (!data.status || data.status === 'idle') && !String(data.prompt || '').includes('<d>')
    ? videoDraftSummary(data) : null

  useLayoutEffect(() => {
    const element = elementRef.current
    if (!element) return
    const measure = () => {
      if (element.classList.contains('is-lod')) return
      const rect = element.getBoundingClientRect()
      const scale = Number(
        getComputedStyle(element).getPropertyValue('--canvas-inverse-scale') || 1,
      )
      const width = element.offsetWidth || rect.width
      const height = element.offsetHeight || rect.height
      // 缩略图加载前有时只能量到两条边框。此时切换到简化卡片会把 2px 高度一直缓存下来。
      if (media && height <= 2) return
      if (width > 0 && height > 0) {
        onMeasure(node.id, {
          width,
          height: scale > 0 ? height : height,
        })
      }
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [node.id, media, onMeasure])

  return (
    <div
      ref={elementRef}
      data-node-id={node.id}
      data-canvas-node-id={node.id}
      data-node-kind={type}
      className={[
        'beef-canvas-node',
        selected ? 'is-selected' : '',
        related ? 'is-related' : '',
        expandedSource ? 'is-expanded-source' : '',
        connectionSource ? 'is-connection-source' : '',
        connectionTarget ? 'is-connection-target' : '',
        entering ? 'is-entering' : '',
        media || audio ? 'has-media' : '',
        media ? `media-${layout.size}` : '',
        audio ? 'media-audio' : '',
        lod ? 'is-lod' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      style={{
        width:
          lod || (type === 'group' && size.width)
            ? `${size.width}px`
            : media || audio
              ? `min(${layout.width}px, calc(100vw - 72px))`
              : undefined,
        height: lod || type === 'group' ? `${size.height}px` : undefined,
        zIndex: type === 'group' ? undefined : selected ? 50 : node.zIndex || 1,
        transform: `translate3d(${node.position.x}px, ${node.position.y}px, 0)`,
      }}
      onPointerDown={(event) => onPointerDown(event, node)}
    >
      {!audio && (['image_generation', 'video_generation', 'project_asset', 'output', 'comfyui'].includes(type) || (type === 'prompt' && !data.workspace_script)) && caption ? (
        renaming ? (
          <span className="beef-node-caption is-renaming" data-canvas-no-drag>
            <input
              ref={renameInputRef}
              className="beef-node-rename nodrag"
              value={nameDraft}
              maxLength={60}
              size={renameSize}
              spellCheck={false}
              aria-label="节点名称"
              title="回车保存，Esc 取消"
              onPointerDown={(event) => event.stopPropagation()}
              onDoubleClick={(event) => event.stopPropagation()}
              onChange={(event) => {
                nameDraftRef.current = event.target.value
                setNameDraft(event.target.value)
              }}
              onCompositionStart={() => { composingRef.current = true }}
              onCompositionEnd={() => {
                /* 部分输入法在 compositionend 之后紧跟一个 Enter keydown，下一帧再解除 */
                window.setTimeout(() => { composingRef.current = false }, 0)
              }}
              onBlur={commitRename}
              onKeyDown={(event) => {
                event.stopPropagation()
                if (event.nativeEvent.isComposing || composingRef.current || event.keyCode === 229) return
                if (event.key === 'Enter') {
                  event.preventDefault()
                  commitRename()
                } else if (event.key === 'Escape') {
                  event.preventDefault()
                  cancelRename()
                }
              }}
            />
          </span>
        ) : (
          <span
            className={`beef-node-caption${selected && renamable ? ' can-rename' : ''}`}
            title={`${selected && renamable ? `${caption}（点击改名）` : caption}${librarySource ? `\n来源：${librarySource}` : ''}`}
            role={selected && renamable ? 'button' : undefined}
            tabIndex={selected && renamable ? 0 : undefined}
            aria-label={selected && renamable ? `${caption}，点击改名` : undefined}
            onPointerDown={(event) => {
              selectedAtPressRef.current = selected
              /* 已选中的节点：点标题进入改名，不触发拖动 */
              if (selected && renamable) event.stopPropagation()
            }}
            onClick={(event) => {
              if (!selected || !renamable || !selectedAtPressRef.current) return
              event.stopPropagation()
              startRename()
            }}
            onKeyDown={(event) => {
              if (!selected || !renamable) return
              if (event.key !== 'Enter' && event.key !== 'F2') return
              event.preventDefault()
              event.stopPropagation()
              startRename()
            }}
          >
            <small>{librarySource ? '素材库' : NODE_LABELS[type] || '素材'}</small>
            <span>{caption}</span>
          </span>
        )
      ) : null}
      {lod ? (
        <div className="beef-node-lod" aria-hidden="true">
          {thumbnail ? (
            <img src={thumbnail} alt="" draggable={false} loading="lazy" decoding="async" />
          ) : (
            <span data-short={caption.split('·').at(-1)?.trim() || NODE_LABELS[type]}>
              {draft?.heading || draft?.body.slice(0, 60) || caption || '节点'}
            </span>
          )}
        </div>
      ) : children}
      {canReceive ? (
        <NodePort
          nodeId={node.id}
          direction="input"
          forceVisible={connectionTarget}
          onStartConnection={onStartConnection}
        />
      ) : null}
      {canSend ? (
        <NodePort
          nodeId={node.id}
          direction="output"
          forceVisible={connectionSource}
          onStartConnection={onStartConnection}
        />
      ) : null}
    </div>
  )
})

/**
 * 画布左侧浮着的创建工具条（.sh-left-tools）会盖住画布左边一条：
 * 「适应画布」时把它占的宽度从可用区域里扣掉，节点不会被挡。没有工具条时返回 0。
 */
function overlayInsetLeft(shell: HTMLElement): number {
  const stage = shell.closest('.sf-graph-stage') || shell.parentElement
  const bar = stage?.querySelector<HTMLElement>('.sh-left-tools')
  if (!bar) return 0
  const s = shell.getBoundingClientRect()
  const b = bar.getBoundingClientRect()
  if (b.width <= 0 || b.height <= b.width || b.right <= s.left || b.left > s.left + s.width / 3) return 0
  return Math.round(b.right - s.left + 12)
}

export const BeefCanvas = forwardRef<BeefCanvasHandle, BeefCanvasProps>(
  function BeefCanvas(
    {
      nodes,
      edges,
      links,
      viewport,
      selectedNodeId,
      selectedNodeIds = [],
      pendingTextIds,
      onNodesSelect,
      onNodesMove,
      onNodesDuplicate,
      snapToGrid = false,
      expandedNodeId = '',
      showMiniMap = false,
      showGrid = true,
      showEdges = true,
      relatedEdgesOnly = false,
      panMode = false,
      overlayNodeId = '',
      onOverlayHostChange,
      renderNode,
      onViewportChange,
      onNodeClick,
      onNodeContextMenu,
      onNodeMove,
      onEdgeClick,
      onConnect,
      onConnectMany,
      onConnectionDrop,
      onPaneClick,
      onPaneDoubleClick,
      onPaneContextMenu,
    },
    ref,
  ) {
    const shellRef = useRef<HTMLDivElement | null>(null)
    const panModeRef = useRef(panMode)
    const arrowId = useId()
    const selection = useMemo(() => new Set([...selectedNodeIds, ...(selectedNodeId ? [selectedNodeId] : [])]), [selectedNodeIds, selectedNodeId])
    // 只收起工坊自动建立的素材引用和分组关系，手动画的 reference 线仍可操作。
    const overviewDetail = ({ id, source, target }: Pick<CanvasLink, 'id' | 'source' | 'target'>) =>
      /^(?:ep-ref:|workspace-edge:|link:script:card:|link:workshop:)/.test(id) &&
      !selection.has(source) && !selection.has(target)
    const [selectionRect, setSelectionRect] = useState<{ x: number; y: number; width: number; height: number } | null>(null)
    const marqueeRef = useRef<{ pointerId: number; x: number; y: number; clientX: number; clientY: number; additive: string[] } | null>(null)
    useLayoutEffect(() => { panModeRef.current = panMode }, [panMode])
    /* 性能：框选时直接改这个 div 的样式，不再每次 pointermove 都 setState 带着整张画布重渲染 */
    const selectionBoxRef = useRef<HTMLDivElement | null>(null)
    /* 性能：父组件每次重渲染都会传新的回调函数；这里存最新的一份，全局指针监听和视口回调不必跟着重挂 */
    const callbacksRef = useRef({ onNodesSelect, onNodesMove, onNodesDuplicate, onViewportChange, onNodeClick, onNodeMove, onConnect, onConnectionDrop, onPaneClick })
    useLayoutEffect(() => {
      callbacksRef.current = { onNodesSelect, onNodesMove, onNodesDuplicate, onViewportChange, onNodeClick, onNodeMove, onConnect, onConnectionDrop, onPaneClick }
    })
    const worldRef = useRef<HTMLDivElement | null>(null)
    const gridRef = useRef<HTMLDivElement | null>(null)
    const viewportRef = useRef(viewport)
    const canvasSizeRef = useRef<CanvasSize>({ width: 0, height: 0 })
    const [canvasSize, setCanvasSize] = useState<CanvasSize>({
      width: 0,
      height: 0,
    })
    const [cullingViewport, setCullingViewport] = useState<Viewport>(viewport)
    // 性能：上次渲染（裁剪）覆盖的世界坐标范围；视口仍在范围内时停手不必重渲染
    const cullingRectRef = useRef<{ left: number; top: number; right: number; bottom: number; zoom: number } | null>(null)
    const pendingInverseScaleRef = useRef(false)
    const miniMapLayoutRef = useRef<MiniMapLayout | null>(null)
    const miniMapViewportRef = useRef<SVGRectElement | null>(null)
    const miniMapDragPointerRef = useRef<number | null>(null)
    const viewportCommitTimerRef = useRef<number | null>(null)
    const wheelMovingTimerRef = useRef<number | null>(null)
    const wheelGestureRef = useRef<{
      intent: 'pan' | 'zoom'
      at: number
    } | null>(null)
    const [sizes, setSizes] = useState<Map<string, NodeSize>>(new Map())
    const dragFrameRef = useRef<number | null>(null)
    const pendingDragOffsetRef = useRef<(XYPosition & { bypass: boolean }) | null>(null)
    const alignmentLinesRef = useRef<SVGGElement | null>(null)
    const alignmentCandidatesRef = useRef<AlignmentRect[]>([])
    const spacePressedRef = useRef(false)
    const dragRef = useRef<{
      pointerId: number
      nodeId: string
      startX: number
      startY: number
      initialX: number
      initialY: number
      moved: boolean
      members: CanvasNode[]
      movingIds: Set<string>
      duplicate: boolean
    } | null>(null)
    const snapToGridRef = useRef(snapToGrid)
    snapToGridRef.current = snapToGrid
    useEffect(() => {
      const stopAlt = (event: KeyboardEvent) => {
        if (event.key === 'Alt' && dragRef.current?.duplicate) event.preventDefault()
      }
      window.addEventListener('keyup', stopAlt, true)
      return () => window.removeEventListener('keyup', stopAlt, true)
    }, [])
    const [connection, setConnection] = useState<{
      sourceId: string
      direction: PortDirection
      start: XYPosition
      pointer: XYPosition
      targetId: string
      /** 多选连线时一起连的其他节点和它们的输出口位置 */
      members: string[]
      memberStarts: XYPosition[]
    } | null>(null)
    const onConnectManyRef = useRef(onConnectMany)
    onConnectManyRef.current = onConnectMany
    /* 新出现的节点（宫格切出、素材库添加、合并视频、撤销恢复…）轻微淡入；
       第一次渲染和视口裁剪后重新挂载的不算，一次进来太多（整理 / 同步）也不播 */
    const seenNodeIdsRef = useRef<Set<string> | null>(null)
    const [enteringIds, setEnteringIds] = useState<Set<string>>(() => new Set())
    useLayoutEffect(() => {
      const ids = nodes.map((node) => node.id)
      const seen = seenNodeIdsRef.current
      if (!seen) {
        if (ids.length) seenNodeIdsRef.current = new Set(ids)
        return
      }
      const fresh = ids.filter((nodeId) => !seen.has(nodeId))
      fresh.forEach((nodeId) => seen.add(nodeId))
      if (!fresh.length || fresh.length > 40) return
      setEnteringIds((current) => new Set([...current, ...fresh]))
      window.setTimeout(() => {
        setEnteringIds((current) => {
          const next = new Set(current)
          fresh.forEach((nodeId) => next.delete(nodeId))
          return next
        })
      }, 420)
    }, [nodes])
    const connectionRef = useRef<{
      sourceId: string
      pointerId: number
      direction: PortDirection
      start: XYPosition
      startClientX: number
      startClientY: number
      clientX: number
      clientY: number
      targetId: string
      moved: boolean
      members: string[]
    } | null>(null)
    const connectionAutoPanFrameRef = useRef<number | null>(null)
    const connectionAutoPanLastRef = useRef(0)
    const connectionAutoPanMovedRef = useRef(false)
    const connectionPreviewPathRef = useRef<SVGPathElement | null>(null)
    const connectionPreviewDotRef = useRef<SVGCircleElement | null>(null)
    const panRef = useRef<{
      pointerId: number
      startX: number
      startY: number
      initialX: number
      initialY: number
      moved: boolean
      preserveSelection: boolean
    } | null>(null)
    const touchPointersRef = useRef(new Map<number, XYPosition>())
    const pinchRef = useRef<{
      pointerIds: [number, number]
      startDistance: number
      startZoom: number
      worldX: number
      worldY: number
    } | null>(null)
    const pausedMediaRef = useRef<HTMLMediaElement[]>([])
    const layoutNodeCacheRef = useRef(new Map<string, LayoutNodeCacheEntry>())

    const pauseCanvasMedia = useCallback(() => {
      const shell = shellRef.current
      if (!shell || pausedMediaRef.current.length) return
      pausedMediaRef.current = Array.from(
        shell.querySelectorAll<HTMLMediaElement>('video, audio'),
      ).filter((media) => !media.paused)
      pausedMediaRef.current.forEach((media) => media.pause())
    }, [])

    const resumeCanvasMedia = useCallback(() => {
      pausedMediaRef.current.forEach((media) => {
        if (media.isConnected) void media.play().catch(() => undefined)
      })
      pausedMediaRef.current = []
    }, [])

    const setCanvasPanning = useCallback((active: boolean) => {
      const shell = shellRef.current
      if (!shell) return
      shell.classList.toggle('is-panning', active)
      if (active) {
        pauseCanvasMedia()
        return
      }
      resumeCanvasMedia()
    }, [pauseCanvasMedia, resumeCanvasMedia])

    const paintMiniMapViewport = useCallback((next: Viewport) => {
      const layout = miniMapLayoutRef.current
      const rect = miniMapViewportRef.current
      const size = canvasSizeRef.current
      if (!layout || !rect || !size.width || !size.height) return
      const viewLeft = -next.x / next.zoom
      const viewTop = -next.y / next.zoom
      rect.setAttribute(
        'x',
        String((viewLeft - layout.left) * layout.scale + layout.offsetX),
      )
      rect.setAttribute(
        'y',
        String((viewTop - layout.top) * layout.scale + layout.offsetY),
      )
      rect.setAttribute(
        'width',
        String((size.width / next.zoom) * layout.scale),
      )
      rect.setAttribute(
        'height',
        String((size.height / next.zoom) * layout.scale),
      )
    }, [])

    const paintViewport = useCallback((next: Viewport, deferInverse = false) => {
      const world = worldRef.current
      const grid = gridRef.current
      if (world) {
        world.style.transform = `translate3d(${next.x}px, ${next.y}px, 0) scale(${next.zoom})`
        // 性能：滚轮缩放过程中改这个变量会让所有标题/工具条重算样式（每步约 8-11ms），停下再统一更新
        if (deferInverse) {
          pendingInverseScaleRef.current = true
        } else {
          pendingInverseScaleRef.current = false
          world.style.setProperty('--canvas-inverse-scale', String(1 / next.zoom))
        }
        world.classList.toggle('is-overview', next.zoom < 0.5)
        world.classList.toggle('is-distant', next.zoom < DISTANT_ZOOM)
      }
      if (grid) {
        grid.style.backgroundPosition = `${next.x}px ${next.y}px`
        grid.style.backgroundSize = gridSize(next.zoom)
      }
      paintMiniMapViewport(next)
    }, [paintMiniMapViewport])

    const flushInverseScale = useCallback(() => {
      if (!pendingInverseScaleRef.current) return
      pendingInverseScaleRef.current = false
      worldRef.current?.style.setProperty('--canvas-inverse-scale', String(1 / viewportRef.current.zoom))
    }, [])

    // 视口还在上次渲染覆盖范围内、且没放大超过 2 倍时，屏幕上该出现的节点不会变，不用重渲染
    const cullingCovers = (next: Viewport) => {
      const last = cullingRectRef.current
      const shell = shellRef.current
      if (!last || !shell) return false
      if (next.zoom / last.zoom > 2) return false
      if ((next.zoom < LOD_ZOOM) !== (last.zoom < LOD_ZOOM)) return false
      const width = shell.clientWidth || 1600
      const height = shell.clientHeight || 900
      const left = -next.x / next.zoom
      const top = -next.y / next.zoom
      const right = (width - next.x) / next.zoom
      const bottom = (height - next.y) / next.zoom
      return left >= last.left && top >= last.top && right <= last.right && bottom <= last.bottom
    }

    const applyViewport = useCallback(
      (next: Viewport, notify = false, deferCommit = false, deferInverse = false) => {
        viewportRef.current = next
        paintViewport(next, deferInverse)

        if (notify) {
          if (viewportCommitTimerRef.current) {
            window.clearTimeout(viewportCommitTimerRef.current)
          }
          if (deferCommit) {
            viewportCommitTimerRef.current = window.setTimeout(() => {
              const committed = viewportRef.current
              if (cullingCovers(committed)) {
                shellRef.current?.dispatchEvent(new Event('sf-canvas-viewport-change'))
              } else {
                setCullingViewport(committed)
              }
              callbacksRef.current.onViewportChange(committed)
              viewportCommitTimerRef.current = null
            }, 120)
          } else {
            setCullingViewport(next)
            callbacksRef.current.onViewportChange(next)
          }
        }
      },
      [paintViewport],
    )

    const paintConnectionPreview = useCallback(
      (current = viewportRef.current) => {
        const connectionState = connectionRef.current
        const shell = shellRef.current
        if (!connectionState || !shell) return
        const rect = shell.getBoundingClientRect()
        const pointer = {
          x:
            (connectionState.clientX - rect.left - current.x) / current.zoom,
          y:
            (connectionState.clientY - rect.top - current.y) / current.zoom,
        }
        connectionPreviewPathRef.current?.setAttribute(
          'd',
          connectionPath(
            connectionState.start.x,
            connectionState.start.y,
            pointer.x,
            pointer.y,
          ),
        )
        connectionPreviewDotRef.current?.setAttribute('cx', String(pointer.x))
        connectionPreviewDotRef.current?.setAttribute('cy', String(pointer.y))
      },
      [],
    )

    useEffect(() => {
      if (panRef.current || dragRef.current || connectionRef.current) return
      viewportRef.current = viewport
      paintViewport(viewport)
      setCullingViewport(viewport)
    }, [paintViewport, viewport])

    useLayoutEffect(() => {
      const shell = shellRef.current
      if (!shell) return
      const measure = () => {
        const next = {
          width: shell.clientWidth,
          height: shell.clientHeight,
        }
        const previous = canvasSizeRef.current
        if (
          previous.width === next.width &&
          previous.height === next.height
        ) {
          return
        }
        canvasSizeRef.current = next
        setCanvasSize(next)
        paintMiniMapViewport(viewportRef.current)
      }
      measure()
      if (typeof ResizeObserver === 'undefined') return
      const observer = new ResizeObserver(measure)
      observer.observe(shell)
      return () => observer.disconnect()
    }, [paintMiniMapViewport])

    useEffect(
      () => () => {
        if (viewportCommitTimerRef.current) {
          window.clearTimeout(viewportCommitTimerRef.current)
        }
        if (wheelMovingTimerRef.current) {
          window.clearTimeout(wheelMovingTimerRef.current)
        }
        if (dragFrameRef.current) {
          window.cancelAnimationFrame(dragFrameRef.current)
        }
      },
      [],
    )

    const layoutNodes = useMemo(() => {
      const aspects = resolvedAspectRatios(nodes, edges)
      const previousCache = layoutNodeCacheRef.current
      const nextCache = new Map<string, LayoutNodeCacheEntry>()
      const mapped = nodes.map((node) => {
        const aspect = aspects.get(node.id)
        if (!aspect || explicitMediaAspect(node)) return node
        const cached = previousCache.get(node.id)
        if (cached?.sourceNode === node && cached.aspect === aspect) {
          nextCache.set(node.id, cached)
          return cached.layoutNode
        }
        const layoutNode = {
          ...node,
          data: {
            ...nodeData(node),
            aspect_ratio: aspect,
          },
        }
        nextCache.set(node.id, {
          sourceNode: node,
          aspect,
          layoutNode,
        })
        return layoutNode
      })
      layoutNodeCacheRef.current = nextCache
      const byId = new Map(mapped.map((node) => [node.id, node]))
      return mapped.map((node) => {
        const memberIds = groupMemberIds(node)
        if (!memberIds.length) return node
        const members = memberIds.flatMap((id) => {
          const member = byId.get(id)
          return member && nodeData(member).nodeType !== 'group' ? [member] : []
        })
        const bounds = boundsOf(members, (member) => sizes.get(member.id) || estimatedSize(member))
        if (!bounds) return node
        const head = /^(?:group:assets:|group:ws:|(?:workspace-video:)?group:episode:)/.test(node.id) ? WORKSHOP_GROUP_TOP : 48
        return {
          ...node,
          position: { x: bounds.left - 28, y: bounds.top - head },
          data: {
            ...nodeData(node),
            width: bounds.right - bounds.left + 56,
            height: bounds.bottom - bounds.top + head + 28,
          },
        }
      })
    }, [edges, nodes, sizes])

    const nodeById = useMemo(
      () => new Map(layoutNodes.map((node) => [node.id, node])),
      [layoutNodes],
    )
    const edgesByNode = useMemo(() => {
      const result = new Map<string, CanvasEdge[]>()
      for (const edge of edges) {
        for (const nodeId of [edge.source, edge.target]) {
          const bucket = result.get(nodeId)
          if (bucket) bucket.push(edge)
          else result.set(nodeId, [edge])
        }
      }
      return result
    }, [edges])

    // 远处的节点和连线进入视口时才挂载，渲染时按当前选择标亮。
    const relatedNodes = useMemo(() => {
      const related = new Set<string>()
      if (selectedNodeId) {
        for (const edge of edgesByNode.get(selectedNodeId) || []) {
          related.add(edge.source === selectedNodeId ? edge.target : edge.source)
        }
      }
      return related
    }, [edgesByNode, selectedNodeId])

    const sizeOf = useCallback(
      (node: CanvasNode) => nodeData(node).nodeType === 'group' ? estimatedSize(node) : sizes.get(node.id) || estimatedSize(node),
      [sizes],
    )

    const visibleWorldRect = useMemo(() => {
      const width = canvasSize.width || 1600
      const height = canvasSize.height || 900
      const margin = VIEWPORT_OVERSCAN / cullingViewport.zoom
      return {
        left: -cullingViewport.x / cullingViewport.zoom - margin,
        top: -cullingViewport.y / cullingViewport.zoom - margin,
        right: (width - cullingViewport.x) / cullingViewport.zoom + margin,
        bottom: (height - cullingViewport.y) / cullingViewport.zoom + margin,
      }
    }, [canvasSize, cullingViewport])

    useEffect(() => {
      cullingRectRef.current = { ...visibleWorldRect, zoom: cullingViewport.zoom }
    }, [visibleWorldRect, cullingViewport.zoom])

    const visibleNodes = useMemo(() => {
      const pinned = new Set(
        [
          ...selectedNodeIds,
          selectedNodeId,
          overlayNodeId,
          connection?.sourceId,
          connection?.targetId,
        ].filter((value): value is string => Boolean(value)),
      )
      return layoutNodes.filter((node) => {
        if (pinned.has(node.id) || pendingTextIds?.has(node.id)) return true
        const size = sizeOf(node)
        return rectsIntersect(
          {
            left: node.position.x,
            top: node.position.y,
            right: node.position.x + size.width,
            bottom: node.position.y + size.height,
          },
          visibleWorldRect,
        )
      })
    }, [
      pendingTextIds,
      connection?.sourceId,
      connection?.targetId,
      layoutNodes,
      overlayNodeId,
      selectedNodeId,
      selectedNodeIds,
      sizeOf,
      visibleWorldRect,
    ])

    // 只过滤渲染路径。节点比例、连线校验、参考图仍按完整图计算。
    const scope = relatedEdgesOnly && selection.size ? selection : null
    const renderedEdges = useMemo(
      () => !showEdges ? [] :
        edges.flatMap((edge) => {
          if (scope && !scope.has(edge.source) && !scope.has(edge.target)) return []
          const source = nodeById.get(edge.source)
          const target = nodeById.get(edge.target)
          if (!source || !target) return []
          const sourceSize = sizeOf(source)
          const targetSize = sizeOf(target)
          const startX = source.position.x + sourceSize.width
          const startY = source.position.y + sourceSize.height / 2
          const endX = target.position.x
          const endY = target.position.y + targetSize.height / 2
          const edgeBounds = {
            left: Math.min(startX, endX),
            top: Math.min(startY, endY),
            right: Math.max(startX, endX),
            bottom: Math.max(startY, endY),
          }
          if (!edge.selected && !rectsIntersect(edgeBounds, visibleWorldRect)) {
            return []
          }
          return [
            {
              edge,
              path: connectionPath(startX, startY, endX, endY),
              startX,
              startY,
              endX,
              endY,
            },
          ]
        }),
      [edges, nodeById, showEdges, scope, sizeOf, visibleWorldRect],
    )

    const renderedLinks = useMemo(
      () => !showEdges ? [] :
        (links || []).flatMap((link) => {
          if (scope && !scope.has(link.source) && !scope.has(link.target)) return []
          const source = nodeById.get(link.source)
          const target = nodeById.get(link.target)
          if (!source || !target) return []
          const sourceSize = sizeOf(source)
          const targetSize = sizeOf(target)
          /* 目标在左边时从卡片左侧出线，避免绕一大圈 */
          const forward = target.position.x >= source.position.x + sourceSize.width / 2
          const startX = forward ? source.position.x + sourceSize.width : source.position.x
          const startY = source.position.y + sourceSize.height / 2
          const endX = forward ? target.position.x : target.position.x + targetSize.width
          const endY = target.position.y + Math.min(targetSize.height / 2, 60)
          const bounds = {
            left: Math.min(startX, endX),
            top: Math.min(startY, endY),
            right: Math.max(startX, endX),
            bottom: Math.max(startY, endY),
          }
          if (!rectsIntersect(bounds, visibleWorldRect)) return []
          return [{ link, path: connectionPath(startX, startY, endX, endY), startX, startY, endX, endY }]
        }),
      [links, nodeById, showEdges, scope, sizeOf, visibleWorldRect],
    )

    const connectionPreview = useMemo(() => {
      if (!connection) return null
      return connectionPath(
        connection.start.x,
        connection.start.y,
        connection.pointer.x,
        connection.pointer.y,
      )
    }, [connection])

    const paintDraggedNode = useCallback(
      (nodeId: string, offset: XYPosition, movingIds: Set<string>) => {
        const shell = shellRef.current
        const node = nodeById.get(nodeId)
        if (!shell || !node) return
        const element = shell.querySelector<HTMLElement>(
          `.beef-canvas-node[data-node-id="${nodeId}"]`,
        )
        if (element) {
          element.style.transform = `translate3d(${node.position.x + offset.x}px, ${node.position.y + offset.y}px, 0)`
          if (nodeData(node).nodeType !== 'group') element.style.zIndex = '80'
          element.classList.add('is-dragging')
        }
        if (node.id === overlayNodeId) {
          const overlayHost = shell.querySelector<HTMLElement>(
            '.beef-canvas-overlay-anchor',
          )
          const nodeSize = sizeOf(node)
          if (overlayHost) {
            overlayHost.style.left = `${node.position.x + offset.x + nodeSize.width / 2}px`
            overlayHost.style.top = `${node.position.y + offset.y + nodeSize.height + 12}px`
          }
        }
        if (!shell.classList.contains('is-node-dragging')) {
          shell.classList.add('is-node-dragging')
          pauseCanvasMedia()
        }
        if (!showEdges) return
        for (const edge of edgesByNode.get(nodeId) || []) {
          // 两端一起移动时只从起点更新一次。
          if (edge.source !== nodeId && movingIds.has(edge.source)) continue
          const source = nodeById.get(edge.source)
          const target = nodeById.get(edge.target)
          if (!source || !target) continue
          const sourceSize = sizeOf(source)
          const targetSize = sizeOf(target)
          const sourceOffset = movingIds.has(source.id) ? offset : { x: 0, y: 0 }
          const targetOffset = movingIds.has(target.id) ? offset : { x: 0, y: 0 }
          const startX = source.position.x + sourceOffset.x + sourceSize.width
          const startY = source.position.y + sourceOffset.y + sourceSize.height / 2
          const endX = target.position.x + targetOffset.x
          const endY = target.position.y + targetOffset.y + targetSize.height / 2
          const group = shell.querySelector<SVGGElement>(
            `[data-edge-id="${edge.id}"]`,
          )
          if (!group) continue
          const path = connectionPath(startX, startY, endX, endY)
          group
            .querySelectorAll<SVGPathElement>(
              '.beef-canvas-edge-hit,.beef-canvas-edge-path,.beef-canvas-edge-pulse',
            )
            .forEach((item) => item.setAttribute('d', path))
          const label = group.querySelector<SVGTextElement>('.beef-canvas-edge-label')
          label?.setAttribute('x', String((startX + endX) / 2))
          label?.setAttribute('y', String((startY + endY) / 2 - 6))
          const dots = group.querySelectorAll<SVGCircleElement>(
            '.beef-canvas-edge-dot',
          )
          dots[0]?.setAttribute('cx', String(startX))
          dots[0]?.setAttribute('cy', String(startY))
          dots[1]?.setAttribute('cx', String(endX))
          dots[1]?.setAttribute('cy', String(endY))
        }
      },
      [
        edgesByNode,
        nodeById,
        overlayNodeId,
        pauseCanvasMedia,
        showEdges,
        sizeOf,
      ],
    )

    const paintAlignmentGuides = useCallback((guides: AlignmentGuide[]) => {
      for (const axis of ['x', 'y'] as const) {
        const line = alignmentLinesRef.current?.querySelector(`[data-axis="${axis}"]`)
        if (!line) continue
        const guide = guides.find((item) => item.axis === axis)
        line.setAttribute('visibility', guide ? 'visible' : 'hidden')
        if (!guide) continue
        const padding = 16 / viewportRef.current.zoom
        line.setAttribute('x1', String(axis === 'x' ? guide.at : guide.from - padding))
        line.setAttribute('x2', String(axis === 'x' ? guide.at : guide.to + padding))
        line.setAttribute('y1', String(axis === 'y' ? guide.at : guide.from - padding))
        line.setAttribute('y2', String(axis === 'y' ? guide.at : guide.to + padding))
      }
    }, [])

    const alignedDragOffset = useCallback((position: XYPosition, bypass: boolean) => {
      const drag = dragRef.current
      const node = drag && nodeById.get(drag.nodeId)
      if (!drag || !node) return position
      if (bypass) {
        paintAlignmentGuides([])
        return position
      }
      const aligned = alignCanvasNode({
        x: drag.initialX + position.x,
        y: drag.initialY + position.y,
        ...sizeOf(node),
      }, alignmentCandidatesRef.current, viewportRef.current.zoom)
      paintAlignmentGuides(aligned.guides)
      let x = aligned.position.x
      let y = aligned.position.y
      /* 网格吸附：哪条轴已经贴着别的节点对齐，就以对齐为准，另一条轴吸到网格 */
      if (snapToGridRef.current) {
        if (!aligned.guides.some((guide) => guide.axis === 'x')) x = Math.round(x / GRID_SNAP) * GRID_SNAP
        if (!aligned.guides.some((guide) => guide.axis === 'y')) y = Math.round(y / GRID_SNAP) * GRID_SNAP
      }
      return {
        x: x - drag.initialX,
        y: y - drag.initialY,
      }
    }, [nodeById, paintAlignmentGuides, sizeOf])

    /* 性能：运行中轮询会不断更新节点；指针监听里读最新的几何信息，不因此在拖动途中拆掉重挂 */
    const geometryRef = useRef({ layoutNodes, sizeOf, alignedDragOffset, paintDraggedNode })
    useLayoutEffect(() => {
      geometryRef.current = { layoutNodes, sizeOf, alignedDragOffset, paintDraggedNode }
    })

    const handleMeasure = useCallback((nodeId: string, size: NodeSize) => {
      setSizes((current) => {
        const previous = current.get(nodeId)
        if (
          previous &&
          Math.abs(previous.width - size.width) < 1 &&
          Math.abs(previous.height - size.height) < 1
        ) {
          return current
        }
        const next = new Map(current)
        next.set(nodeId, size)
        return next
      })
    }, [])

    const handleNodePointerDown = useCallback(
      (event: ReactPointerEvent<HTMLDivElement>, node: CanvasNode) => {
        if (event.button !== 0) return
        if (
          pinchRef.current ||
          (event.pointerType === 'touch' && touchPointersRef.current.size > 1)
        ) {
          return
        }
        const target = event.target instanceof Element ? event.target : null
        if (target?.closest(CANVAS_IGNORE_SELECTOR)) return
        event.preventDefault()
        if (event.shiftKey && onNodesSelect) {
          const next = new Set(selection)
          if (next.has(node.id)) next.delete(node.id)
          else next.add(node.id)
          onNodesSelect([...next])
          return
        }
        const movingIds = selection.has(node.id) ? new Set(selection) : new Set([node.id])
        for (const item of layoutNodes) {
          if (movingIds.has(item.id)) groupMemberIds(item).forEach((id) => movingIds.add(id))
        }
        const members = layoutNodes.filter((item) => movingIds.has(item.id))
        if (!selection.has(node.id)) onNodeClick(node.id)
        dragRef.current = {
          pointerId: event.pointerId,
          nodeId: node.id,
          startX: event.clientX,
          startY: event.clientY,
          initialX: node.position.x,
          initialY: node.position.y,
          moved: false,
          members,
          movingIds,
          duplicate: event.altKey && Boolean(onNodesDuplicate),
        }
        if (event.altKey && onNodesDuplicate) shellRef.current?.classList.add('is-duplicating')
        alignmentCandidatesRef.current = layoutNodes
          .filter((candidate) => !movingIds.has(candidate.id))
          .map((candidate) => ({
            x: candidate.position.x,
            y: candidate.position.y,
            ...sizeOf(candidate),
          }))
        // 捕获元素也会收到双击。只读文本由编辑区捕获，保留双击编辑和按住拖动。
        const captureTarget = target?.closest('.sf-node-editor.is-idle, .sf-node-note div.sf-note-text') ?? event.currentTarget
        captureTarget.setPointerCapture(event.pointerId)
      },
      [layoutNodes, sizeOf, selection, onNodesSelect, onNodeClick, onNodesDuplicate],
    )

    useEffect(() => {
      const shell = shellRef.current
      if (!shell) return
      /* 回调都取最新一份（见 callbacksRef），这个 effect 不再因父组件重渲染而重挂监听 */
      const latest = () => callbacksRef.current
      const onPaneClick = () => latest().onPaneClick()
      const onNodesSelect = (ids: string[]) => latest().onNodesSelect?.(ids)
      const onViewportChange = (next: Viewport) => latest().onViewportChange(next)
      const onNodeClick = (nodeId: string) => latest().onNodeClick(nodeId)
      const onNodeMove = (nodeId: string, position: XYPosition) => latest().onNodeMove(nodeId, position)
      const onConnect = (sourceId: string, targetId: string, targetRole?: string) => latest().onConnect(sourceId, targetId, targetRole)
      const onConnectionDrop: BeefCanvasProps['onConnectionDrop'] = (...args) => latest().onConnectionDrop(...args)
      const sizeOf = (node: CanvasNode) => geometryRef.current.sizeOf(node)
      const alignedDragOffset = (position: XYPosition, bypass: boolean) => geometryRef.current.alignedDragOffset(position, bypass)
      /* 拖连线：一帧最多更新一次预览线（高刷鼠标一秒会来几百次 pointermove） */
      let connectionFrame: number | null = null
      let pendingConnection: { pointer: XYPosition; targetId: string } | null = null

      const finishNodeDrag = (restore: boolean) => {
        const drag = dragRef.current
        if (restore && drag?.moved && shell.querySelector('.beef-canvas-node.is-dragging')) {
          drag.members.forEach((node) => geometryRef.current.paintDraggedNode(node.id, { x: 0, y: 0 }, drag.movingIds))
        }
        dragRef.current = null
        pendingDragOffsetRef.current = null
        alignmentCandidatesRef.current = []
        paintAlignmentGuides([])
        if (dragFrameRef.current !== null) {
          window.cancelAnimationFrame(dragFrameRef.current)
          dragFrameRef.current = null
        }
        shell.querySelectorAll<HTMLElement>('.beef-canvas-node.is-dragging').forEach((element) => {
          element.classList.remove('is-dragging')
          element.style.zIndex = ''
        })
        shell.classList.remove('is-node-dragging')
        /* 双指缩放打断 Alt 复制拖动时也要清掉「复制中」样式 */
        shell.classList.remove('is-duplicating')
        resumeCanvasMedia()
      }

      const finishConnection = () => {
        stopConnectionAutoPan(true)
        if (connectionFrame !== null) window.cancelAnimationFrame(connectionFrame)
        connectionFrame = null
        pendingConnection = null
        connectionRef.current = null
        setConnection(null)
      }

      const handlePointerDownCapture = (event: PointerEvent) => {
        const target = event.target instanceof Element ? event.target : null
        const touch = event.pointerType === 'touch'
        if (touch) touchPointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
        if (
          (!touch || touchPointersRef.current.size === 1) &&
          (event.button === 1 || (event.button === 0 && (spacePressedRef.current || panModeRef.current))) &&
          !target?.closest(
            '[data-canvas-no-drag],button,input,textarea,select,a,[contenteditable]:not([contenteditable="false"])',
          ) &&
          !dragRef.current && !connectionRef.current
        ) {
          event.preventDefault()
          event.stopPropagation()
          panRef.current = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            initialX: viewportRef.current.x,
            initialY: viewportRef.current.y,
            moved: false,
            preserveSelection: true,
          }
          setCanvasPanning(true)
          shell.setPointerCapture(event.pointerId)
          return
        }
        if (!touch) return
        if (touchPointersRef.current.size < 2) return
        event.stopPropagation()
        if (touchPointersRef.current.size !== 2 || pinchRef.current) return

        const entries = Array.from(touchPointersRef.current.entries())
        const [[firstId, first], [secondId, second]] = entries
        const rect = shell.getBoundingClientRect()
        const centerX = (first.x + second.x) / 2 - rect.left
        const centerY = (first.y + second.y) / 2 - rect.top
        const current = viewportRef.current

        pinchRef.current = {
          pointerIds: [firstId, secondId],
          startDistance: Math.max(
            1,
            Math.hypot(second.x - first.x, second.y - first.y),
          ),
          startZoom: current.zoom,
          worldX: (centerX - current.x) / current.zoom,
          worldY: (centerY - current.y) / current.zoom,
        }
        if (dragRef.current) finishNodeDrag(true)
        panRef.current = null
        if (connectionRef.current) finishConnection()
        setCanvasPanning(false)
      }

      const handlePointerMove = (event: PointerEvent) => {
        const marquee = marqueeRef.current
        if (marquee && marquee.pointerId === event.pointerId) {
          const bounds = shell.getBoundingClientRect()
          const x = Math.max(0, Math.min(shell.clientWidth, event.clientX - bounds.left))
          const y = Math.max(0, Math.min(shell.clientHeight, event.clientY - bounds.top))
          const box = { x: Math.min(x, marquee.x), y: Math.min(y, marquee.y), width: Math.abs(x - marquee.x), height: Math.abs(y - marquee.y) }
          const boxElement = selectionBoxRef.current
          if (boxElement) {
            boxElement.style.left = `${box.x}px`
            boxElement.style.top = `${box.y}px`
            boxElement.style.width = `${box.width}px`
            boxElement.style.height = `${box.height}px`
          } else {
            setSelectionRect(box)
          }
          return
        }
        if (event.pointerType === 'touch' && touchPointersRef.current.has(event.pointerId)) {
          touchPointersRef.current.set(event.pointerId, {
            x: event.clientX,
            y: event.clientY,
          })
        }

        const pinch = pinchRef.current
        if (pinch) {
          if (!pinch.pointerIds.includes(event.pointerId)) return
          const first = touchPointersRef.current.get(pinch.pointerIds[0])
          const second = touchPointersRef.current.get(pinch.pointerIds[1])
          if (!first || !second) return

          const rect = shell.getBoundingClientRect()
          const centerX = (first.x + second.x) / 2 - rect.left
          const centerY = (first.y + second.y) / 2 - rect.top
          const distance = Math.max(
            1,
            Math.hypot(second.x - first.x, second.y - first.y),
          )
          const zoom = clampZoom(
            pinch.startZoom * (distance / pinch.startDistance),
          )
          applyViewport(
            {
              x: centerX - pinch.worldX * zoom,
              y: centerY - pinch.worldY * zoom,
              zoom,
            },
            true,
            true,
          )
          return
        }

        const drag = dragRef.current
        if (drag && drag.pointerId === event.pointerId) {
          const dx = (event.clientX - drag.startX) / viewportRef.current.zoom
          const dy = (event.clientY - drag.startY) / viewportRef.current.zoom
          if (!drag.moved && (Math.abs(dx) > 2 || Math.abs(dy) > 2)) {
            drag.moved = true
          }
          if (!drag.moved) return
          const offset = { x: dx, y: dy, bypass: event.ctrlKey || event.metaKey }
          pendingDragOffsetRef.current = offset
          if (!dragFrameRef.current) {
            dragFrameRef.current = window.requestAnimationFrame(() => {
              dragFrameRef.current = null
              const pendingOffset = pendingDragOffsetRef.current
              const current = dragRef.current
              if (pendingOffset && current) {
                const offset = alignedDragOffset(pendingOffset, pendingOffset.bypass)
                current.members.forEach((node) => geometryRef.current.paintDraggedNode(node.id, offset, current.movingIds))
              }
            })
          }
          return
        }

        const connectionState = connectionRef.current
        if (connectionState && connectionState.pointerId === event.pointerId) {
          connectionState.clientX = event.clientX
          connectionState.clientY = event.clientY
          if (
            Math.hypot(
              event.clientX - connectionState.startClientX,
              event.clientY - connectionState.startClientY,
            ) > 4
          ) {
            connectionState.moved = true
          }
          const shell = shellRef.current
          if (!shell) return
          const rect = shell.getBoundingClientRect()
          const current = viewportRef.current
          const pointer = {
            x: (event.clientX - rect.left - current.x) / current.zoom,
            y: (event.clientY - rect.top - current.y) / current.zoom,
          }
          const hit = document.elementFromPoint(event.clientX, event.clientY)
          const targetNode = hit?.closest<HTMLElement>('[data-canvas-node-id]')
          const hitId = targetNode?.dataset.canvasNodeId || ''
          const targetId = hitId && hitId !== connectionState.sourceId && !connectionState.members.includes(hitId) ? hitId : ''
          connectionState.targetId = targetId
          pendingConnection = { pointer, targetId }
          if (connectionFrame === null) {
            connectionFrame = window.requestAnimationFrame(() => {
              connectionFrame = null
              const pending = pendingConnection
              pendingConnection = null
              if (!pending || !connectionRef.current) return
              setConnection((value) =>
                value && (value.pointer.x !== pending.pointer.x || value.pointer.y !== pending.pointer.y || value.targetId !== pending.targetId)
                  ? { ...value, pointer: pending.pointer, targetId: pending.targetId }
                  : value,
              )
            })
          }
          updateConnectionAutoPan()
          return
        }

        const pan = panRef.current
        if (pan && pan.pointerId === event.pointerId) {
          const dx = event.clientX - pan.startX
          const dy = event.clientY - pan.startY
          if (Math.abs(dx) > 2 || Math.abs(dy) > 2) pan.moved = true
          const next = {
            x: pan.initialX + dx,
            y: pan.initialY + dy,
            zoom: viewportRef.current.zoom,
          }
          viewportRef.current = next
          paintViewport(next)
        }
      }

      const handlePointerUp = (event: PointerEvent) => {
        const marquee = marqueeRef.current
        if (marquee && marquee.pointerId === event.pointerId) {
          marqueeRef.current = null
          setSelectionRect(null)
          if (event.type === 'pointercancel') return
          if (Math.hypot(event.clientX - marquee.clientX, event.clientY - marquee.clientY) <= 4) {
            if (!marquee.additive.length) onPaneClick()
            return
          }
          const bounds = shell.getBoundingClientRect()
          const current = viewportRef.current
          const endX = Math.max(0, Math.min(shell.clientWidth, event.clientX - bounds.left))
          const endY = Math.max(0, Math.min(shell.clientHeight, event.clientY - bounds.top))
          const rect = {
            left: (Math.min(marquee.x, endX) - current.x) / current.zoom,
            top: (Math.min(marquee.y, endY) - current.y) / current.zoom,
            right: (Math.max(marquee.x, endX) - current.x) / current.zoom,
            bottom: (Math.max(marquee.y, endY) - current.y) / current.zoom,
          }
          const hits = geometryRef.current.layoutNodes.filter((node) => {
            if (groupMemberIds(node).length) return false
            const size = sizeOf(node)
            return rectsIntersect(rect, { left: node.position.x, top: node.position.y, right: node.position.x + size.width, bottom: node.position.y + size.height })
          }).map((node) => node.id)
          onNodesSelect?.([...new Set([...marquee.additive, ...hits])])
          return
        }
        const pinch = pinchRef.current
        if (pinch?.pointerIds.includes(event.pointerId)) {
          touchPointersRef.current.delete(event.pointerId)
          pinchRef.current = null
          setCanvasPanning(false)
          setCullingViewport(viewportRef.current)
          onViewportChange(viewportRef.current)
          return
        }
        if (event.pointerType === 'touch') {
          touchPointersRef.current.delete(event.pointerId)
        }

        const drag = dragRef.current
        if (drag && drag.pointerId === event.pointerId) {
          const cancelled = event.type === 'pointercancel'
          if (!cancelled && drag.moved) {
            const dx = (event.clientX - drag.startX) / viewportRef.current.zoom
            const dy = (event.clientY - drag.startY) / viewportRef.current.zoom
            const offset = alignedDragOffset({ x: dx, y: dy }, event.ctrlKey || event.metaKey)
            const positions = drag.members.map((node) => ({ id: node.id, position: { x: node.position.x + offset.x, y: node.position.y + offset.y } }))
            const { onNodesDuplicate, onNodesMove } = latest()
            if (drag.duplicate && onNodesDuplicate) onNodesDuplicate(positions)
            else if (onNodesMove) onNodesMove(positions)
            else positions.forEach((item) => onNodeMove(item.id, item.position))
          } else if (!cancelled) {
            onNodeClick(drag.nodeId)
          }
          /* Alt 复制：原节点放回原位 */
          finishNodeDrag(cancelled || drag.duplicate)
          shellRef.current?.classList.remove('is-duplicating')
        }

        const connectionState = connectionRef.current
        if (connectionState && connectionState.pointerId === event.pointerId) {
          finishConnection()
          if (event.type === 'pointercancel') return
          const hit = document.elementFromPoint(event.clientX, event.clientY)
          const targetNode = hit?.closest<HTMLElement>('[data-canvas-node-id]')
          const targetId = targetNode?.dataset.canvasNodeId || ''
          const targetRole = hit?.closest<HTMLElement>('[data-canvas-input-role]')?.dataset.canvasInputRole
          if (
            targetId &&
            !targetRole &&
            connectionState.members.length &&
            connectionState.direction === 'output' &&
            onConnectManyRef.current
          ) {
            onConnectManyRef.current([connectionState.sourceId, ...connectionState.members], targetId)
          } else if (targetId && targetId !== connectionState.sourceId) {
            if (connectionState.direction === 'input') {
              onConnect(targetId, connectionState.sourceId)
            } else {
              onConnect(connectionState.sourceId, targetId, targetRole)
            }
          } else if (
            connectionState.moved &&
            !hit?.closest('[data-canvas-no-drag]')
          ) {
            const shell = shellRef.current
            const rect = shell?.getBoundingClientRect()
            const current = viewportRef.current
            onConnectionDrop(
              connectionState.sourceId,
              connectionState.direction,
              rect
                ? {
                    x: (event.clientX - rect.left - current.x) / current.zoom,
                    y: (event.clientY - rect.top - current.y) / current.zoom,
                  }
                : { x: 0, y: 0 },
              event,
            )
          }
        }

        const pan = panRef.current
        if (pan && pan.pointerId === event.pointerId) {
          panRef.current = null
          setCanvasPanning(false)
          if (pan.moved) {
            setCullingViewport(viewportRef.current)
            onViewportChange(viewportRef.current)
          } else if (!pan.preserveSelection) {
            onPaneClick()
          }
        }
      }

      const stopConnectionAutoPan = (commit = false) => {
        if (connectionAutoPanFrameRef.current !== null) {
          window.cancelAnimationFrame(connectionAutoPanFrameRef.current)
          connectionAutoPanFrameRef.current = null
        }
        if (commit && connectionAutoPanMovedRef.current) {
          connectionAutoPanMovedRef.current = false
          setCullingViewport(viewportRef.current)
          onViewportChange(viewportRef.current)
        }
        connectionAutoPanLastRef.current = 0
        shellRef.current?.classList.remove('is-auto-panning')
      }

      const updateConnectionAutoPan = () => {
        const connectionState = connectionRef.current
        const shell = shellRef.current
        if (!connectionState?.moved || !shell) {
          stopConnectionAutoPan(true)
          return
        }
        const rect = shell.getBoundingClientRect()
        if (
          connectionState.clientX < rect.left ||
          connectionState.clientX > rect.right ||
          connectionState.clientY < rect.top ||
          connectionState.clientY > rect.bottom
        ) {
          stopConnectionAutoPan(true)
          return
        }
        const nearEdge =
          connectionState.clientX - rect.left < CONNECTION_AUTO_PAN_EDGE ||
          rect.right - connectionState.clientX < CONNECTION_AUTO_PAN_EDGE ||
          connectionState.clientY - rect.top < CONNECTION_AUTO_PAN_EDGE ||
          rect.bottom - connectionState.clientY < CONNECTION_AUTO_PAN_EDGE
        if (!nearEdge) {
          stopConnectionAutoPan(true)
          return
        }
        if (connectionAutoPanFrameRef.current === null) {
          shell.classList.add('is-auto-panning')
          connectionAutoPanLastRef.current = 0
          connectionAutoPanFrameRef.current = window.requestAnimationFrame(
            runConnectionAutoPan,
          )
        }
      }

      const runConnectionAutoPan = (now: number) => {
        connectionAutoPanFrameRef.current = null
        const connectionState = connectionRef.current
        const shell = shellRef.current
        if (!connectionState?.moved || !shell) {
          stopConnectionAutoPan(true)
          return
        }
        const rect = shell.getBoundingClientRect()
        const edgeSpeed = (distance: number) => {
          if (distance < 0 || distance >= CONNECTION_AUTO_PAN_EDGE) return 0
          const strength = 1 - distance / CONNECTION_AUTO_PAN_EDGE
          return CONNECTION_AUTO_PAN_MAX_SPEED * strength * strength
        }
        const speedX =
          edgeSpeed(connectionState.clientX - rect.left) -
          edgeSpeed(rect.right - connectionState.clientX)
        const speedY =
          edgeSpeed(connectionState.clientY - rect.top) -
          edgeSpeed(rect.bottom - connectionState.clientY)
        if (!speedX && !speedY) {
          stopConnectionAutoPan(true)
          return
        }
        const elapsed = connectionAutoPanLastRef.current
          ? Math.min((now - connectionAutoPanLastRef.current) / 1000, 0.05)
          : 0
        connectionAutoPanLastRef.current = now
        if (!elapsed) {
          connectionAutoPanFrameRef.current = window.requestAnimationFrame(
            runConnectionAutoPan,
          )
          return
        }
        const current = viewportRef.current
        const next = {
          x: current.x + speedX * elapsed,
          y: current.y + speedY * elapsed,
          zoom: current.zoom,
        }
        connectionAutoPanMovedRef.current = true
        viewportRef.current = next
        paintViewport(next)
        paintConnectionPreview(next)
        const hit = document.elementFromPoint(
          connectionState.clientX,
          connectionState.clientY,
        )
        const targetNode = hit?.closest<HTMLElement>('[data-canvas-node-id]')
        const hitId = targetNode?.dataset.canvasNodeId || ''
        const targetId = hitId && hitId !== connectionState.sourceId ? hitId : ''
        if (targetId !== connectionState.targetId) {
          connectionState.targetId = targetId
          setConnection((value) =>
            value ? { ...value, targetId } : value,
          )
        }
        connectionAutoPanFrameRef.current = window.requestAnimationFrame(
          runConnectionAutoPan,
        )
      }

      const releaseHand = () => {
        spacePressedRef.current = false
        shell.classList.remove('is-pan-ready')
      }
      const cancelGesture = (event: KeyboardEvent) => {
        if (event.key !== 'Escape' || !(marqueeRef.current || dragRef.current || connectionRef.current)) return
        event.preventDefault()
        event.stopPropagation()
        marqueeRef.current = null
        setSelectionRect(null)
        if (dragRef.current) finishNodeDrag(true)
        if (connectionRef.current) finishConnection()
      }
      const handleKeyDown = (event: KeyboardEvent) => {
        const target = event.target instanceof Element ? event.target : null
        if (
          event.code !== 'Space' || event.ctrlKey || event.metaKey || event.altKey ||
          target?.closest(CANVAS_IGNORE_SELECTOR) ||
          document.querySelector('[role="dialog"],[aria-modal="true"]') ||
          dragRef.current || connectionRef.current
        ) return
        event.preventDefault()
        spacePressedRef.current = true
        shell.classList.add('is-pan-ready')
      }
      const handleKeyUp = (event: KeyboardEvent) => {
        if (event.code === 'Space') releaseHand()
      }
      const handleBlur = () => {
        marqueeRef.current = null
        setSelectionRect(null)
        releaseHand()
        if (dragRef.current) finishNodeDrag(true)
        if (connectionRef.current) finishConnection()
        touchPointersRef.current.clear()
        if (!panRef.current && !pinchRef.current) return
        panRef.current = null
        pinchRef.current = null
        setCanvasPanning(false)
        applyViewport(viewportRef.current, true)
      }

      shell.addEventListener('pointerdown', handlePointerDownCapture, {
        capture: true,
      })
      window.addEventListener('pointermove', handlePointerMove)
      window.addEventListener('pointerup', handlePointerUp)
      window.addEventListener('pointercancel', handlePointerUp)
      window.addEventListener('keydown', cancelGesture, true)
      window.addEventListener('keydown', handleKeyDown)
      window.addEventListener('keyup', handleKeyUp)
      window.addEventListener('blur', handleBlur)
      return () => {
        stopConnectionAutoPan()
        if (connectionFrame !== null) window.cancelAnimationFrame(connectionFrame)
        shellRef.current?.classList.remove('is-panning')
        shellRef.current?.classList.remove('is-node-dragging')
        shell.removeEventListener('pointerdown', handlePointerDownCapture, {
          capture: true,
        })
        window.removeEventListener('pointermove', handlePointerMove)
        window.removeEventListener('pointerup', handlePointerUp)
        window.removeEventListener('pointercancel', handlePointerUp)
        window.removeEventListener('keydown', cancelGesture, true)
        window.removeEventListener('keydown', handleKeyDown)
        window.removeEventListener('keyup', handleKeyUp)
        window.removeEventListener('blur', handleBlur)
      }
    }, [
      applyViewport,
      paintAlignmentGuides,
      paintViewport,
      resumeCanvasMedia,
      setCanvasPanning,
    ])

    const startConnection = useCallback(
      (
        event: ReactPointerEvent<HTMLButtonElement>,
        nodeId: string,
        direction: PortDirection,
      ) => {
        const node = nodeById.get(nodeId)
        if (!node) return
        if (pinchRef.current) return
        event.preventDefault()
        event.stopPropagation()
        const nodeSize = sizeOf(node)
        const start = {
          x:
            direction === 'input'
              ? node.position.x
              : node.position.x + nodeSize.width,
          y: node.position.y + nodeSize.height / 2,
        }
        /* 拖的是多选里的一个节点的输出口：其余选中的（分组框除外）一起连 */
        const members =
          direction === 'output' && onConnectManyRef.current && selection.size > 1 && selection.has(nodeId)
            ? [...selection].filter((id) => {
                const member = id === nodeId ? null : nodeById.get(id)
                return Boolean(member && nodeData(member).nodeType !== 'group')
              })
            : []
        const memberStarts = members.map((id) => {
          const member = nodeById.get(id) as CanvasNode
          const memberSize = sizeOf(member)
          return { x: member.position.x + memberSize.width, y: member.position.y + memberSize.height / 2 }
        })
        connectionRef.current = {
          sourceId: nodeId,
          pointerId: event.pointerId,
          direction,
          start,
          startClientX: event.clientX,
          startClientY: event.clientY,
          clientX: event.clientX,
          clientY: event.clientY,
          targetId: '',
          moved: false,
          members,
        }
        setConnection({
          sourceId: nodeId,
          direction,
          start,
          pointer: start,
          targetId: '',
          members,
          memberStarts,
        })
      },
      [nodeById, selection, sizeOf],
    )

    const handleBackgroundPointerDown = useCallback(
      (event: ReactPointerEvent<HTMLDivElement>) => {
        if (
          pinchRef.current ||
          (event.pointerType === 'touch' && touchPointersRef.current.size > 1)
        ) {
          return
        }
        const target = event.target instanceof Element ? event.target : null
        if (target?.closest('[data-canvas-node-id],[data-canvas-no-drag]')) return
        if (event.button !== 0 && event.button !== 1) return
        event.preventDefault()
        if (event.button === 0 && event.pointerType !== 'touch' && !panModeRef.current && !spacePressedRef.current && onNodesSelect) {
          const rect = event.currentTarget.getBoundingClientRect()
          marqueeRef.current = { pointerId: event.pointerId, x: event.clientX - rect.left, y: event.clientY - rect.top, clientX: event.clientX, clientY: event.clientY, additive: event.shiftKey ? [...selection] : [] }
          event.currentTarget.setPointerCapture(event.pointerId)
          return
        }
        panRef.current = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          initialX: viewportRef.current.x,
          initialY: viewportRef.current.y,
          moved: false,
          preserveSelection: false,
        }
        setCanvasPanning(true)
        event.currentTarget.setPointerCapture(event.pointerId)
      },
      [setCanvasPanning, selection, onNodesSelect],
    )

    useEffect(() => {
      const shell = shellRef.current
      if (!shell) return
      const handleWheel = (event: WheelEvent) => {
        const target = event.target instanceof Element ? event.target : null
        if (target?.closest(CANVAS_WHEEL_IGNORE_SELECTOR)) return
        event.preventDefault()
        const current = viewportRef.current
        const now = performance.now()
        const previous =
          wheelGestureRef.current &&
          now - wheelGestureRef.current.at < 200
            ? wheelGestureRef.current
            : null
        const intent = canvasWheelIntent(event, previous, now)
        wheelGestureRef.current = { intent, at: now }
        shell.classList.add('is-wheel-moving')
        if (wheelMovingTimerRef.current) {
          window.clearTimeout(wheelMovingTimerRef.current)
        }
        wheelMovingTimerRef.current = window.setTimeout(() => {
          shell.classList.remove('is-wheel-moving')
          wheelMovingTimerRef.current = null
          flushInverseScale()
        }, 160)
        const dx = wheelDeltaToPixels(event.deltaX, event.deltaMode)
        const dy = wheelDeltaToPixels(event.deltaY, event.deltaMode)
        if (intent === 'pan') {
          applyViewport(
            {
              x: current.x - (event.shiftKey && Math.abs(dx) < 1 ? dy : dx),
              y: current.y - (event.shiftKey && Math.abs(dx) < 1 ? 0 : dy),
              zoom: current.zoom,
            },
            true,
            true,
          )
          return
        }
        const rect = shell.getBoundingClientRect()
        const pointerX = event.clientX - rect.left
        const pointerY = event.clientY - rect.top
        const zoomDelta =
          (event.ctrlKey || event.metaKey) && event.deltaMode === 0 && Math.abs(dy) < 40
            ? 24
            : 72
        const zoom = clampZoom(current.zoom * Math.pow(1.1, -dy / zoomDelta))
        const worldX = (pointerX - current.x) / current.zoom
        const worldY = (pointerY - current.y) / current.zoom
        applyViewport(
          {
            x: pointerX - worldX * zoom,
            y: pointerY - worldY * zoom,
            zoom,
          },
          true,
          true,
          true,
        )
      }
      shell.addEventListener('wheel', handleWheel, { passive: false, capture: true })
      return () => shell.removeEventListener('wheel', handleWheel, { capture: true })
    }, [applyViewport, flushInverseScale])

    const screenToFlowPosition = useCallback((position: XYPosition) => {
      const shell = shellRef.current
      const current = viewportRef.current
      if (!shell) return { x: position.x, y: position.y }
      const rect = shell.getBoundingClientRect()
      return {
        x: (position.x - rect.left - current.x) / current.zoom,
        y: (position.y - rect.top - current.y) / current.zoom,
      }
    }, [])

    const fitView = useCallback(
      (options: FitViewOptions = {}) => {
        const shell = shellRef.current
        if (!shell || !layoutNodes.length) return
        const selectedIds = new Set((options.nodes || []).map((node) => node.id))
        const visibleNodes = selectedIds.size
          ? layoutNodes.filter((node) => selectedIds.has(node.id))
          : layoutNodes
        if (!visibleNodes.length) return
        const bounds = visibleNodes.map((node) => {
          const size = sizeOf(node)
          return {
            left: node.position.x,
            top: node.position.y,
            right: node.position.x + size.width,
            bottom: node.position.y + size.height,
          }
        })
        const left = Math.min(...bounds.map((item) => item.left))
        const top = Math.min(...bounds.map((item) => item.top))
        const right = Math.max(...bounds.map((item) => item.right))
        const bottom = Math.max(...bounds.map((item) => item.bottom))
        const width = Math.max(1, right - left)
        const height = Math.max(1, bottom - top)
        const padding = options.padding ?? 0.2
        /* 左边让出工具条：在工具条右侧那块区域里居中 */
        const insetLeft = overlayInsetLeft(shell)
        const viewWidth = Math.max(1, shell.clientWidth - insetLeft)
        const availableWidth = Math.max(1, viewWidth * (1 - padding * 2))
        const availableHeight = Math.max(1, shell.clientHeight * (1 - padding * 2))
        const zoom = Math.min(
          options.maxZoom ?? MAX_ZOOM,
          Math.max(
            options.minZoom ?? MIN_ZOOM,
            Math.min(availableWidth / width, availableHeight / height),
          ),
        )
        applyViewport(
          {
            x: insetLeft + viewWidth / 2 - (left + width / 2) * zoom,
            y: shell.clientHeight / 2 - (top + height / 2) * zoom,
            zoom,
          },
          true,
        )
      },
      [applyViewport, layoutNodes, sizeOf],
    )

    const zoomAroundCenter = useCallback(
      (nextZoom: number) => {
        const shell = shellRef.current
        if (!shell) return
        const current = viewportRef.current
        const zoom = clampZoom(nextZoom)
        const centerX = shell.clientWidth / 2
        const centerY = shell.clientHeight / 2
        const worldX = (centerX - current.x) / current.zoom
        const worldY = (centerY - current.y) / current.zoom
        applyViewport(
          {
            x: centerX - worldX * zoom,
            y: centerY - worldY * zoom,
            zoom,
          },
          true,
        )
      },
      [applyViewport],
    )

    useImperativeHandle(
      ref,
      () => ({
        fitView,
        zoomIn: () => zoomAroundCenter(viewportRef.current.zoom * 1.16),
        zoomOut: () => zoomAroundCenter(viewportRef.current.zoom / 1.16),
        zoomTo: (zoom) => zoomAroundCenter(zoom),
        getViewport: () => viewportRef.current,
        setViewport: (next) => applyViewport(next, true),
        screenToFlowPosition,
        getNodesBounds: (ids) => boundsOf(ids.flatMap(id => nodeById.get(id) || []), sizeOf),
      }),
      [applyViewport, fitView, nodeById, screenToFlowPosition, sizeOf, zoomAroundCenter],
    )

    const miniMapNodes = useMemo(() => {
      if (!showMiniMap || !layoutNodes.length) return null
      const viewWidth = canvasSize.width || 1200
      const viewHeight = canvasSize.height || 800
      const bounds = layoutNodes.map((node) => {
        const size = sizeOf(node)
        return {
          node,
          left: node.position.x,
          top: node.position.y,
          width: size.width,
          height: size.height,
        }
      })
      const left = Math.min(...bounds.map((item) => item.left))
      const top = Math.min(...bounds.map((item) => item.top))
      const right = Math.max(...bounds.map((item) => item.left + item.width))
      const bottom = Math.max(...bounds.map((item) => item.top + item.height))
      const scale = Math.min(
        154 / Math.max(1, right - left),
        94 / Math.max(1, bottom - top),
      )
      const offsetX = (MINIMAP_WIDTH - (right - left) * scale) / 2
      const offsetY = (MINIMAP_HEIGHT - (bottom - top) * scale) / 2
      const layout = {
        left,
        top,
        right,
        bottom,
        scale,
        offsetX,
        offsetY,
      }
      miniMapLayoutRef.current = layout
      const current = viewportRef.current
      const viewLeft = -current.x / current.zoom
      const viewTop = -current.y / current.zoom
      return {
        nodes: bounds.map((item) => ({
          id: item.node.id,
          x: (item.left - left) * scale + offsetX,
          y: (item.top - top) * scale + offsetY,
          width: Math.max(2, item.width * scale),
          height: Math.max(2, item.height * scale),
        })),
        viewport: {
          x: (viewLeft - left) * scale + offsetX,
          y: (viewTop - top) * scale + offsetY,
          width: (viewWidth / current.zoom) * scale,
          height: (viewHeight / current.zoom) * scale,
        },
      }
    }, [canvasSize, layoutNodes, showMiniMap, sizeOf])

    const moveViewportFromMiniMap = useCallback(
      (event: ReactPointerEvent<HTMLDivElement>) => {
        const layout = miniMapLayoutRef.current
        const size = canvasSizeRef.current
        if (!layout || !size.width || !size.height) return
        const rect = event.currentTarget.getBoundingClientRect()
        if (!rect.width || !rect.height) return
        const mapX =
          ((event.clientX - rect.left) / rect.width) * MINIMAP_WIDTH
        const mapY =
          ((event.clientY - rect.top) / rect.height) * MINIMAP_HEIGHT
        const worldX = layout.left + (mapX - layout.offsetX) / layout.scale
        const worldY = layout.top + (mapY - layout.offsetY) / layout.scale
        const zoom = viewportRef.current.zoom
        const next = {
          x: size.width / 2 - worldX * zoom,
          y: size.height / 2 - worldY * zoom,
          zoom,
        }
        viewportRef.current = next
        paintViewport(next)
      },
      [paintViewport],
    )

    const overlayNode = overlayNodeId ? nodeById.get(overlayNodeId) : null
    const overlayNodeSize = overlayNode ? sizeOf(overlayNode) : null
    const selectedPosition = selectedNodeId ? nodeById.get(selectedNodeId)?.position : null
    useLayoutEffect(() => {
      shellRef.current?.dispatchEvent(new Event('sf-canvas-viewport-change'))
    }, [cullingViewport, canvasSize, sizes, selectedPosition?.x, selectedPosition?.y])

    const renderedViewport = viewportRef.current
    const worldStyle = {
      transform: `translate3d(${renderedViewport.x}px, ${renderedViewport.y}px, 0) scale(${renderedViewport.zoom})`,
      '--canvas-inverse-scale': String(1 / renderedViewport.zoom),
    } as CSSProperties

    return (
      <div
        ref={shellRef}
        className={`beef-canvas${connection ? ' is-connecting' : ''}${panMode ? ' is-hand-tool' : ''}${showGrid ? '' : ' is-grid-hidden'}${showEdges ? '' : ' is-edges-hidden'}`}
        onPointerDown={handleBackgroundPointerDown}
        onClickCapture={(event) => {
          const target = event.target instanceof Element ? event.target : null
          if ((panModeRef.current || event.shiftKey) && !target?.closest(CANVAS_IGNORE_SELECTOR)) {
            event.preventDefault()
            event.stopPropagation()
          }
        }}
        onDoubleClick={(event) => {
          if (panModeRef.current) return
          const target = event.target instanceof Element ? event.target : null
          if (target?.closest('[data-canvas-node-id],[data-canvas-no-drag]')) return
          onPaneDoubleClick(
            screenToFlowPosition({ x: event.clientX, y: event.clientY }),
            event as unknown as ReactPointerEvent<HTMLDivElement>,
          )
        }}
        onContextMenu={(event) => {
          const target = event.target instanceof Element ? event.target : null
          if (
            target?.closest(
              'input,textarea,select,[contenteditable]:not([contenteditable="false"])',
            )
          ) {
            return
          }
          const nodeElement = target?.closest<HTMLElement>('[data-canvas-node-id]')
          const nodeId = nodeElement?.dataset.canvasNodeId || ''
          if (nodeId) {
            event.preventDefault()
            onNodeContextMenu(
              nodeId,
              screenToFlowPosition({ x: event.clientX, y: event.clientY }),
              event,
            )
            return
          }
          if (target?.closest('[data-canvas-no-drag]')) return
          event.preventDefault()
          onPaneContextMenu(
            screenToFlowPosition({ x: event.clientX, y: event.clientY }),
            event,
          )
        }}
      >
        <div
          ref={gridRef}
          className="beef-canvas-grid"
          style={{
            backgroundPosition: `${renderedViewport.x}px ${renderedViewport.y}px`,
            backgroundSize: gridSize(renderedViewport.zoom),
          }}
        />
        <div
          ref={worldRef}
          className={`beef-canvas-world${renderedViewport.zoom < 0.5 ? ' is-overview' : ''}${renderedViewport.zoom < DISTANT_ZOOM ? ' is-distant' : ''}`}
          style={worldStyle}
        >
          <svg className="beef-canvas-edges" aria-hidden="true">
            <defs>
              <marker id={arrowId} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M 1 1 L 9 5 L 1 9" fill="none" stroke="#8c99ac" strokeWidth="1.5" />
              </marker>
            </defs>
            {renderedLinks.map(({ link, path, startX, startY, endX, endY }) => (
              <g key={link.id} className={`beef-canvas-link${overviewDetail(link) ? ' is-overview-detail' : ''}`} data-link-id={link.id}
                data-source-id={link.source} data-target-id={link.target}>
                <path d={path} className="beef-canvas-link-path" />
                <circle cx={startX} cy={startY} r="3" className="beef-canvas-link-dot" />
                <circle cx={endX} cy={endY} r="3" className="beef-canvas-link-dot" />
                {link.label ? (
                  <text className="beef-canvas-link-label" x={(startX + endX) / 2} y={(startY + endY) / 2 - 6} textAnchor="middle">
                    {link.label}
                  </text>
                ) : null}
              </g>
            ))}
            {renderedEdges.map(({ edge, path, startX, startY, endX, endY }) => {
              const edgeClasses = String(edge.className || '')
                .split(/\s+/)
                .filter(Boolean)
              const live = edge.animated || edgeClasses.includes('live')
              if (selectedNodeId) {
                if (edge.source === selectedNodeId || edge.target === selectedNodeId) edgeClasses.push('is-node-related')
                else if (!live) edgeClasses.push('is-dimmed')
              }
              const queued = edgeClasses.includes('queued')
              const expandedSource =
                edge.source === expandedNodeId || edge.target === expandedNodeId
              const showDots = edge.selected || live || queued
              // 文字按屏幕像素显示，两端还要给连线按钮留出空间。
              const compactLabel = typeof edge.label === 'string' && edge.label &&
                (endX - startX) * renderedViewport.zoom < edge.label.length * 12 + 48
              const pathClasses = [
                'beef-canvas-edge-path',
                edge.selected ? 'is-selected' : '',
                live ? 'is-live' : '',
                queued ? 'is-queued' : '',
                ...edgeClasses,
              ]
                .filter(Boolean)
                .join(' ')
              const groupClasses = [
                'beef-canvas-edge-group',
                !showDots && overviewDetail(edge) ? 'is-overview-detail' : '',
                expandedSource ? 'is-expanded-source' : '',
                edge.selected ? 'is-selected' : '',
                live ? 'is-live' : '',
                queued ? 'is-queued' : '',
                ...edgeClasses,
              ]
                .filter(Boolean)
                .join(' ')
              return (
                <g
                  key={edge.id}
                  className={groupClasses}
                  role="group"
                  aria-label={typeof edge.label === 'string' && edge.label ? `连线：${edge.label}` : '连线'}
                  data-edge-id={edge.id}
                  data-source-id={edge.source}
                  data-target-id={edge.target}
                  data-role={String(edge.data?.role || 'default')}
                >
                  {compactLabel ? <title>{edge.label}</title> : null}
                  <path
                    d={path}
                    className="beef-canvas-edge-hit"
                    onPointerDown={(event) => {
                      event.stopPropagation()
                      onEdgeClick(edge.id)
                    }}
                  />
                  <path d={path} className={pathClasses} markerEnd={`url(#${arrowId})`} />
                  <path d={path} pathLength={100} className="beef-canvas-edge-pulse" />
                  {typeof edge.label === 'string' && edge.label ? (
                    <text
                      className="beef-canvas-edge-label"
                      visibility={compactLabel ? 'hidden' : undefined}
                      x={(startX + endX) / 2}
                      y={(startY + endY) / 2 - 6}
                      textAnchor="middle"
                    >
                      {edge.label}
                    </text>
                  ) : null}
                  {showDots ? (
                    <>
                      <circle
                        cx={startX}
                        cy={startY}
                        r="2.4"
                        className="beef-canvas-edge-dot"
                      />
                      <circle
                        cx={endX}
                        cy={endY}
                        r="2.4"
                        className="beef-canvas-edge-dot"
                      />
                    </>
                  ) : null}
                </g>
              )
            })}
            {connectionPreview ? (
              <>
                <path
                  ref={connectionPreviewPathRef}
                  d={connectionPreview}
                  className="beef-canvas-edge-preview"
                />
                <circle
                  ref={connectionPreviewDotRef}
                  cx={connection?.pointer.x}
                  cy={connection?.pointer.y}
                  r="4"
                  className="beef-canvas-edge-preview-dot"
                />
                {connection?.memberStarts.map((memberStart, index) => (
                  <path
                    key={connection.members[index]}
                    d={connectionPath(memberStart.x, memberStart.y, connection.pointer.x, connection.pointer.y)}
                    className={`beef-canvas-edge-preview is-multi${connection.targetId ? ' has-target' : ''}`}
                  />
                ))}
              </>
            ) : null}
            <g ref={alignmentLinesRef} className="beef-canvas-alignment">
              <line data-axis="x" visibility="hidden" vectorEffect="non-scaling-stroke" />
              <line data-axis="y" visibility="hidden" vectorEffect="non-scaling-stroke" />
            </g>
          </svg>
          {connection?.members.length ? (
            <div
              className={`beef-canvas-connect-badge${connection.targetId ? ' has-target' : ''}`}
              style={{ transform: `translate(${connection.pointer.x}px, ${connection.pointer.y}px) scale(var(--canvas-inverse-scale, 1))` }}
              aria-hidden="true"
            >
              <span>{connection.targetId ? `松开：${connection.members.length + 1} 个节点一起连过去` : `一起连线 · ${connection.members.length + 1} 个节点`}</span>
            </div>
          ) : null}
          {visibleNodes.map((node) => {
            const lodKind = String(nodeData(node).nodeType || '')
            const lod =
              cullingViewport.zoom < LOD_ZOOM &&
              lodKind !== 'group' &&
              lodKind !== 'note' &&
              !nodeData(node).workspace_script &&
              !selection.has(node.id) &&
              !pendingTextIds?.has(node.id) &&
              node.id !== expandedNodeId &&
              connection?.sourceId !== node.id &&
              connection?.targetId !== node.id &&
              sizes.has(node.id)
            return (
              <MeasuredNode
                key={node.id}
                node={node}
                selected={selection.has(node.id)}
                related={relatedNodes.has(node.id)}
                expandedSource={node.id === expandedNodeId}
                size={sizeOf(node)}
                connectionSource={connection?.sourceId === node.id || Boolean(connection?.members.includes(node.id))}
                connectionTarget={connection?.targetId === node.id}
                entering={enteringIds.has(node.id)}
                lod={lod}
                onMeasure={handleMeasure}
                onPointerDown={handleNodePointerDown}
                onStartConnection={startConnection}
              >
                {lod ? null : renderNode(
                  node,
                  false,
                  false,
                )}
              </MeasuredNode>
            )
          })}
          {overlayNode && overlayNodeSize ? (
            <div
              ref={onOverlayHostChange}
              className="beef-canvas-overlay-anchor"
              data-canvas-no-drag
              data-canvas-no-zoom
              style={{
                left: overlayNode.position.x + overlayNodeSize.width / 2,
                top: overlayNode.position.y + overlayNodeSize.height + 12,
              }}
            />
          ) : null}
        </div>
        {selectionRect ? <div ref={selectionBoxRef} className="beef-canvas-selection" style={{ left: selectionRect.x, top: selectionRect.y, width: selectionRect.width, height: selectionRect.height }} /> : null}
        {miniMapNodes ? (
          <div
            className="beef-canvas-minimap"
            aria-label="画布概览，点击或拖动定位"
            data-canvas-no-drag
            onPointerDown={(event) => {
              if (event.button !== 0) return
              event.preventDefault()
              event.stopPropagation()
              miniMapDragPointerRef.current = event.pointerId
              event.currentTarget.setPointerCapture(event.pointerId)
              setCanvasPanning(true)
              moveViewportFromMiniMap(event)
            }}
            onPointerMove={(event) => {
              if (miniMapDragPointerRef.current !== event.pointerId) return
              event.preventDefault()
              moveViewportFromMiniMap(event)
            }}
            onPointerUp={(event) => {
              if (miniMapDragPointerRef.current !== event.pointerId) return
              miniMapDragPointerRef.current = null
              if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                event.currentTarget.releasePointerCapture(event.pointerId)
              }
              setCanvasPanning(false)
              setCullingViewport(viewportRef.current)
              onViewportChange(viewportRef.current)
            }}
            onPointerCancel={(event) => {
              if (miniMapDragPointerRef.current !== event.pointerId) return
              miniMapDragPointerRef.current = null
              if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                event.currentTarget.releasePointerCapture(event.pointerId)
              }
              setCanvasPanning(false)
              setCullingViewport(viewportRef.current)
              onViewportChange(viewportRef.current)
            }}
          >
            <svg viewBox="0 0 168 108">
              {miniMapNodes.nodes.map((node) => (
                <rect
                  key={node.id}
                  className={selection.has(node.id) ? 'is-selected' : undefined}
                  x={node.x}
                  y={node.y}
                  width={node.width}
                  height={node.height}
                  rx="2"
                />
              ))}
              <rect
                ref={miniMapViewportRef}
                className="viewport"
                x={miniMapNodes.viewport.x}
                y={miniMapNodes.viewport.y}
                width={miniMapNodes.viewport.width}
                height={miniMapNodes.viewport.height}
                rx="2"
              />
            </svg>
          </div>
        ) : null}
      </div>
    )
  },
)

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  Box, ChevronDown, Clapperboard, Copy, Download, Ellipsis, FileText, FolderPlus, Grid3x3, ImageUpscale, Layers2,
  Maximize2, PenLine, RectangleHorizontal, RotateCcw, ScanSearch, Sun, Trash, UserRoundCog, X, ZoomIn, ZoomOut,
} from 'lucide-react'

/**
 * 图片节点选中时浮在标题上方的工具条（照 shuo 参考图）。
 *
 * 只负责交互和摆位：每一项都发一个动作给画布页，真正的生成 / 解析 / 裁剪都在页里做，
 * 这样进度节点、连线、撤销都走画布原有的那一套。
 * 大小不随画布缩放（scale(var(--canvas-inverse-scale))），靠近可视区边缘时自动左右平移、
 * 上方放不下或会挡住别的节点标题时翻到节点下方；放不下的项按优先级收进「更多」。
 */

export type ToolbarAction =
  | { kind: 'describe' }
  | { kind: 'generate'; tool: GenerativeTool; label: string; prompt: string; size?: string; ratio?: string }
  | { kind: 'grid-split'; rows: number; cols: number }
  | { kind: 'grid-custom' }
  | { kind: 'annotate' }
  | { kind: 'download' }
  | { kind: 'fullscreen' }
  | { kind: 'duplicate' }
  | { kind: 'view-prompt' }
  | { kind: 'save-asset' }
  | { kind: 'delete' }

export type GenerativeTool = 'person' | 'panorama' | 'quality' | 'edit' | 'storyboard' | 'angle' | 'light'

type Preset = { id: string; label: string; prompt: string; size?: string; ratio?: string; hint?: string }

const KEEP = '以参考图为准，保持主体身份、外观、服装、画风和色调一致，'

const PRESETS: Record<GenerativeTool, Preset[]> = {
  person: [
    { id: 'smile', label: '表情：微笑', prompt: `${KEEP}只把人物表情改为自然的微笑，其他不变` },
    { id: 'sad', label: '表情：难过', prompt: `${KEEP}只把人物表情改为难过、眼眶微红，其他不变` },
    { id: 'angry', label: '表情：愤怒', prompt: `${KEEP}只把人物表情改为愤怒、眉头紧皱，其他不变` },
    { id: 'surprised', label: '表情：惊讶', prompt: `${KEEP}只把人物表情改为惊讶，其他不变` },
    { id: 'sit', label: '姿势：坐姿', prompt: `${KEEP}把人物姿势改为自然坐姿` },
    { id: 'walk', label: '姿势：行走', prompt: `${KEEP}把人物姿势改为向前行走` },
    { id: 'turn', label: '姿势：回头', prompt: `${KEEP}把人物姿势改为回头看向镜头` },
    { id: 'sheet', label: '角色三视图', prompt: `${KEEP}生成同一角色的正面、侧面、背面全身三视图，纯色背景，排成一行`, ratio: '16:9' },
  ],
  angle: [
    { id: 'front', label: '正面', prompt: `${KEEP}机位改为正面平视` },
    { id: 'side', label: '侧面', prompt: `${KEEP}机位改为 90 度侧面` },
    { id: 'three-quarter', label: '45° 侧前方', prompt: `${KEEP}机位改为 45 度侧前方` },
    { id: 'back', label: '背面', prompt: `${KEEP}机位改为从背后拍摄` },
    { id: 'top', label: '俯视', prompt: `${KEEP}机位改为高角度俯视` },
    { id: 'low', label: '仰视', prompt: `${KEEP}机位改为低角度仰视` },
    { id: 'close', label: '特写', prompt: `${KEEP}镜头推近为面部或主体特写` },
  ],
  light: [
    { id: 'backlight', label: '逆光', prompt: `${KEEP}构图不变，光线改为逆光，主体边缘有轮廓光` },
    { id: 'side', label: '侧光', prompt: `${KEEP}构图不变，光线改为强烈侧光，明暗对比明显` },
    { id: 'dusk', label: '黄昏', prompt: `${KEEP}构图不变，改为黄昏暖色夕阳光` },
    { id: 'neon', label: '霓虹', prompt: `${KEEP}构图不变，改为夜晚霓虹灯光，蓝紫与洋红色调` },
    { id: 'overcast', label: '阴天柔光', prompt: `${KEEP}构图不变，改为阴天柔和漫射光` },
    { id: 'candle', label: '烛光', prompt: `${KEEP}构图不变，改为昏暗室内烛光，暖黄色点光源` },
  ],
  panorama: [
    { id: 'wide', label: '宽幅全景 21:9', prompt: `${KEEP}把画面向左右两侧自然扩展成电影宽幅全景，原画面内容保持在中间`, ratio: '21:9' },
    { id: 'outpaint', label: '扩展为 16:9', prompt: `${KEEP}把画面向四周自然扩展为 16:9 横构图，原画面内容保持在中间`, ratio: '16:9' },
    { id: '360', label: '360° 环境全景 2:1', prompt: `${KEEP}根据参考图的场景生成 360 度等距柱状投影全景图，水平无缝衔接`, ratio: '2:1' },
  ],
  quality: [
    { id: '2x', label: '2 倍（2K）', prompt: '高清修复：严格保持参考图的构图、主体、颜色和所有细节完全一致，只提升清晰度、去除噪点和压缩痕迹，增强纹理细节', size: '2K', hint: '用图像模型按原图重绘到 2K' },
    { id: '4x', label: '4 倍（4K）', prompt: '超清修复：严格保持参考图的构图、主体、颜色和所有细节完全一致，只提升清晰度、去除噪点和压缩痕迹，增强纹理细节', size: '4K', hint: '用图像模型按原图重绘到 4K，耗时更长' },
  ],
  storyboard: [
    { id: '4', label: '4 宫格分镜', prompt: `${KEEP}以参考图为第一镜，生成同一场戏连续的 4 个分镜，2×2 宫格排列，景别和机位有变化，格子之间留细白边，不要文字` },
    { id: '9', label: '9 宫格分镜', prompt: `${KEEP}以参考图为第一镜，生成同一场戏连续的 9 个分镜，3×3 宫格排列，景别和机位有变化，格子之间留细白边，不要文字` },
  ],
  edit: [
    { id: 'clean-bg', label: '去掉背景杂物', prompt: `${KEEP}去掉背景里多余的杂物，其他不变` },
    { id: 'white-bg', label: '换成纯白背景', prompt: `${KEEP}背景换成干净的纯白色，主体不变` },
    { id: 'remove-text', label: '去掉文字水印', prompt: `${KEEP}去掉画面中的文字和水印，其他不变` },
  ],
}

const TOOL_META: Record<GenerativeTool, { label: string; tip: string; custom?: string }> = {
  person: { label: '人物调节', tip: '以原图为参考，改表情 / 姿势，或出角色三视图', custom: '例如：换成红色汉服，双手抱胸' },
  panorama: { label: '全景图', tip: '把画面扩展成宽幅或 360° 全景', custom: '例如：向右扩展出一片竹林' },
  quality: { label: '画质', tip: '高清放大：用图像模型按原图重绘到 2K / 4K（细微处可能略有变化）' },
  edit: { label: '编辑元素', tip: '用一句话修改画面里的元素，其余部分保持不变', custom: '例如：把杯子换成白色瓷杯' },
  storyboard: { label: '分镜大师', tip: '以这张图为第一镜，生成 4 宫格或 9 宫格连续分镜' },
  angle: { label: '角度', tip: '保持主体不变，换一个机位重新出图', custom: '例如：从左下方仰拍' },
  light: { label: '打光', tip: '保持构图不变，换一种光线氛围', custom: '例如：窗外透进的清晨阳光' },
}

const LAST_KEY = 'shotfilm.canvasToolbar.last'
type LastMap = Record<string, { id?: string; custom?: string }>
function readLast(): LastMap {
  try {
    return JSON.parse(window.localStorage.getItem(LAST_KEY) || '{}') as LastMap
  } catch {
    return {}
  }
}
function writeLast(tool: string, value: { id?: string; custom?: string }) {
  try {
    const all = readLast()
    all[tool] = { ...all[tool], ...value }
    window.localStorage.setItem(LAST_KEY, JSON.stringify(all))
  } catch {
    /* 隐私模式下写不进去也不影响使用 */
  }
}

/*
 * 本地处理（宫格裁剪）的进度：画布页在处理期间写入，工具条据此把按钮置灰并显示进度。
 * 放在模块里而不是组件 state，是因为处理中途选中会变、工具条会卸载重挂，进度不能丢。
 */
const localJobs = new Map<string, string>()
const LOCAL_JOB_EVENT = 'sf-toolbar-local-job'
export function setToolbarLocalJob(nodeId: string, label: string) {
  if (label) localJobs.set(nodeId, label)
  else localJobs.delete(nodeId)
  window.dispatchEvent(new CustomEvent(LOCAL_JOB_EVENT, { detail: { nodeId } }))
}
/** 有没有任何节点正在本地处理（同一时间只跑一个，防止重复点击） */
function anyLocalJob() {
  return localJobs.size > 0
}

type ItemKey =
  | 'describe' | 'person' | 'panorama' | 'quality' | 'edit' | 'storyboard' | 'grid' | 'angle' | 'light' | 'annotate'

type ItemDef = { key: ItemKey; label: string; icon: ReactNode; tip: string; menu: boolean; generative: boolean }

const ICON = 15
const ITEMS: ItemDef[] = [
  { key: 'describe', label: '解析', icon: <ScanSearch size={ICON} />, tip: '用视觉模型看图，反推画面描述和提示词，生成一个文本节点', menu: false, generative: true },
  { key: 'person', label: '人物调节', icon: <UserRoundCog size={ICON} />, tip: TOOL_META.person.tip, menu: true, generative: true },
  { key: 'panorama', label: '全景图', icon: <RectangleHorizontal size={ICON} />, tip: TOOL_META.panorama.tip, menu: true, generative: true },
  { key: 'quality', label: '画质', icon: <ImageUpscale size={ICON} />, tip: TOOL_META.quality.tip, menu: true, generative: true },
  { key: 'edit', label: '编辑元素', icon: <Layers2 size={ICON} />, tip: TOOL_META.edit.tip, menu: true, generative: true },
  { key: 'storyboard', label: '分镜大师', icon: <Clapperboard size={ICON} />, tip: TOOL_META.storyboard.tip, menu: true, generative: true },
  { key: 'grid', label: '宫格裁剪', icon: <Grid3x3 size={ICON} />, tip: '把宫格图切成多张单图节点（本地处理，不调用模型）', menu: true, generative: false },
  { key: 'angle', label: '角度', icon: <Box size={ICON} />, tip: TOOL_META.angle.tip, menu: true, generative: true },
  { key: 'light', label: '打光', icon: <Sun size={ICON} />, tip: TOOL_META.light.tip, menu: true, generative: true },
  { key: 'annotate', label: '标注', icon: <PenLine size={ICON} />, tip: '在图上画框、箭头、写字，保存为新图或替换原图', menu: false, generative: false },
]
/*
 * 工具条外面只放最常用的 3 项（每屏只突出一个主操作），其余固定收进「更多」：
 * 画质（高清放大）、宫格裁剪、编辑元素；右侧再留一个「全屏预览」图标。
 * 其余 7 项和下载、复制、查看提示词、设为素材、删除都在「更多」里，功能一个不少（P8 画布二轮）。
 */
const PRIMARY: ItemKey[] = ['quality', 'grid', 'edit']
/* 可视区太窄、连这 3 项都放不下时，按这个顺序再收（越靠前越先收） */
const COLLAPSE_ORDER: ItemKey[] = ['edit', 'grid', 'quality']
const PRIMARY_ITEMS = ITEMS.filter((item) => PRIMARY.includes(item.key))

type Props = {
  nodeId: string
  /** 正在进行的生成任务（全局只能跑一个），生成类按钮置灰并说明原因 */
  generationBusy: boolean
  /** 这个节点能不能作为参考图生成（剧本工作台投影过来的只读节点不行） */
  canGenerate: boolean
  hasPrompt: boolean
  canDelete: boolean
  onAction: (action: ToolbarAction) => void
}

export default function CanvasNodeToolbar({ nodeId, generationBusy, canGenerate, hasPrompt, canDelete, onAction }: Props) {
  const rootRef = useRef<HTMLDivElement | null>(null)
  const measureRef = useRef<HTMLDivElement | null>(null)
  const [below, setBelow] = useState(false)
  const [dx, setDx] = useState(0)
  const [hidden, setHidden] = useState<Set<ItemKey>>(() => new Set())
  const [menu, setMenu] = useState<{ key: ItemKey | 'more'; left: number; top: number; up: boolean } | null>(null)
  const [pending, setPending] = useState<string>('')
  const pendingTimer = useRef<number | null>(null)
  const [localJob, setLocalJob] = useState(() => localJobs.get(nodeId) || '')
  const [localBusy, setLocalBusy] = useState(anyLocalJob)
  useEffect(() => {
    const sync = () => {
      setLocalJob(localJobs.get(nodeId) || '')
      setLocalBusy(anyLocalJob())
    }
    sync()
    window.addEventListener(LOCAL_JOB_EVENT, sync)
    return () => window.removeEventListener(LOCAL_JOB_EVENT, sync)
  }, [nodeId])

  /* ---------- 摆位：左右避让、上下翻转、宽度不够收进「更多」 ---------- */
  const place = useCallback(() => {
    const root = rootRef.current
    const measure = measureRef.current
    const node = root?.closest<HTMLElement>('[data-canvas-node-id]')
    const shell = root?.closest<HTMLElement>('.beef-canvas')
    if (!root || !measure || !node || !shell) return
    const bounds = shell.getBoundingClientRect()
    const nodeRect = (node.querySelector<HTMLElement>('.sf-node-preview, .sf-node-placeholder') || node).getBoundingClientRect()
    const inverse = Number(getComputedStyle(node).getPropertyValue('--canvas-inverse-scale')) || 1
    const tools = shell.closest('.sf-graph-stage')?.querySelector<HTMLElement>('.sh-left-tools')
    const vertical = tools && tools.offsetHeight > tools.offsetWidth
    const leftInset = vertical ? tools.offsetLeft + tools.offsetWidth + 12 : 16
    /* 1. 宽度：最多铺满可视区（留 16px），按优先级把放不下的收进「更多」 */
    const widths = new Map<string, number>()
    measure.querySelectorAll<HTMLElement>('[data-tb-key]').forEach((element) => {
      widths.set(element.dataset.tbKey || '', element.offsetWidth + 2)
    })
    const fixed = (widths.get('more') || 64) + (widths.get('sep') || 12) + (widths.get('fullscreen') || 36) + 14
    // 横屏的右侧留给编辑器。工具按预览列宽折叠，避免压住上传和展开按钮。
    const sidePanel = node.querySelector<HTMLElement>('.sf-node-composer[data-side]')
    const rightEdge = bounds.right - 16 - (sidePanel ? sidePanel.offsetWidth + 10 : 0)
    const limit = Math.max(fixed, rightEdge - bounds.left - leftInset)
    let total = fixed + PRIMARY_ITEMS.reduce((sum, item) => sum + (widths.get(item.key) || 70), 0)
    const nextHidden = new Set<ItemKey>()
    for (const key of COLLAPSE_ORDER) {
      if (total <= limit) break
      nextHidden.add(key)
      total -= widths.get(key) || 70
    }
    setHidden((current) => (current.size === nextHidden.size && [...current].every((key) => nextHidden.has(key)) ? current : nextHidden))
    /* 2. 上下：上方空间不够，或会压住其他节点的标题，就翻到下方 */
    const height = 42
    const gapAbove = 40
    const centerX = nodeRect.left + nodeRect.width / 2
    const left = Math.max(bounds.left + leftInset, Math.min(centerX - total / 2, rightEdge - total))
    setDx(Math.round((left - (centerX - total / 2)) * inverse))
    const aboveRect = { left, right: left + total, top: nodeRect.top - gapAbove - height, bottom: nodeRect.top - gapAbove }
    // 下方有提示词面板时，翻转会挡住上传和展开按钮。节点靠上时贴住可用区域上沿。
    if (node.querySelector('.sf-node-composer')) {
      const top = tools && !vertical ? tools.getBoundingClientRect().bottom + 6 : bounds.top + 8
      const offset = nodeRect.bottom > top ? Math.max(0, top - aboveRect.top) : 0
      root.style.setProperty('--tb-dy', `${offset * inverse}px`)
      setBelow(false)
      return
    }
    root.style.removeProperty('--tb-dy')
    const belowRect = { left, right: left + total, top: nodeRect.bottom + 12, bottom: nodeRect.bottom + 12 + height }
    const captions = [...shell.querySelectorAll<HTMLElement>('.beef-node-caption, .sf-node-head .sf-node-title')]
      .filter((element) => !node.contains(element))
      .map((element) => element.getBoundingClientRect())
    const overlap = (rect: typeof aboveRect) => captions.reduce((sum, c) => {
      const w = Math.min(rect.right, c.right) - Math.max(rect.left, c.left)
      const h = Math.min(rect.bottom, c.bottom) - Math.max(rect.top, c.top)
      return w > 0 && h > 0 ? sum + w * h : sum
    }, 0)
    const aboveFits = aboveRect.top >= bounds.top + 8
    const belowFits = belowRect.bottom <= bounds.bottom - 8
    const aboveCost = (aboveFits ? 0 : 1e9) + overlap(aboveRect)
    const belowCost = (belowFits ? 0 : 1e9) + overlap(belowRect) + 1 /* 同样干净时优先放上方 */
    setBelow(belowCost < aboveCost)
  }, [])

  useLayoutEffect(() => {
    place()
    const shell = rootRef.current?.closest<HTMLElement>('.beef-canvas')
    if (!shell) return
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => place())
    observer?.observe(shell)
    const composer = rootRef.current?.closest('[data-canvas-node-id]')?.querySelector('.sf-node-composer')
    if (composer) observer?.observe(composer)
    shell.addEventListener('sf-canvas-viewport-change', place)
    window.addEventListener('resize', place)
    return () => {
      observer?.disconnect()
      shell.removeEventListener('sf-canvas-viewport-change', place)
      window.removeEventListener('resize', place)
    }
  }, [place, nodeId])

  useEffect(() => () => {
    if (pendingTimer.current) window.clearTimeout(pendingTimer.current)
  }, [])

  /* 菜单外点击 / Esc 关闭 */
  useEffect(() => {
    if (!menu) return
    const close = (event: Event) => {
      const target = event.target as HTMLElement | null
      if (target?.closest('.cv-tb-menu, .cv-tb')) return
      setMenu(null)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        setMenu(null)
      }
    }
    window.addEventListener('pointerdown', close, true)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('pointerdown', close, true)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [menu])

  /** 防连点：同一个按钮 1.5 秒内只认一次（真正的去重在画布页按任务做） */
  function fire(key: string, action: ToolbarAction) {
    if (pending === key) return
    setPending(key)
    if (pendingTimer.current) window.clearTimeout(pendingTimer.current)
    pendingTimer.current = window.setTimeout(() => setPending(''), 1500)
    setMenu(null)
    onAction(action)
  }

  function openMenu(key: ItemKey | 'more', button: HTMLElement) {
    if (menu?.key === key) {
      setMenu(null)
      return
    }
    const rect = button.getBoundingClientRect()
    const width = key === 'more' ? 200 : 248
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))
    const up = rect.bottom + 320 > window.innerHeight && rect.top > 320
    setMenu({ key, left, top: up ? rect.top - 6 : rect.bottom + 6, up })
  }

  function disabledReason(item: ItemDef): string {
    if (item.key === 'grid' && localJob) return `正在宫格裁剪（${localJob}），完成后再试`
    if (item.key === 'grid' && localBusy) return '另一张图正在宫格裁剪，完成后再试'
    if (!item.generative) return ''
    if (!canGenerate) return '剧本工作台同步过来的画面不能直接改，请先「设为素材」再操作'
    if (generationBusy && item.key !== 'describe') return '已有生成任务正在进行，完成后再试'
    return ''
  }
  /* 打磨16：生成类按钮灰掉的原因以前只写在悬停提示里（很多浏览器不显示灰按钮的悬停提示），在工具条下面用一行小字写出来 */
  const blockedHint = !canGenerate
    ? '工作台同步来的画面不能直接改：先在「更多」里点「设为素材」'
    : generationBusy
      ? '有内容正在生成，生成类工具先灰着，结束后再用'
      : ''

  function renderItem(item: ItemDef, measureOnly = false) {
    const reason = measureOnly ? '' : disabledReason(item)
    const working = !measureOnly && item.key === 'grid' && Boolean(localJob)
    const busy = pending === item.key || working
    return (
      <button
        key={item.key}
        type="button"
        data-tb-key={item.key}
        className={`cv-tb-btn${menu?.key === item.key ? ' is-open' : ''}${busy ? ' is-busy' : ''}`}
        title={reason ? `${item.label}：${reason}` : item.tip}
        aria-label={item.label}
        aria-haspopup={item.menu ? 'menu' : undefined}
        aria-expanded={item.menu ? menu?.key === item.key : undefined}
        aria-disabled={reason ? true : undefined}
        disabled={Boolean(reason) || measureOnly}
        tabIndex={measureOnly ? -1 : 0}
        onClick={measureOnly ? undefined : (event) => {
          if (reason) return
          if (item.menu) {
            openMenu(item.key, event.currentTarget)
            return
          }
          if (item.key === 'describe') fire('describe', { kind: 'describe' })
          else if (item.key === 'annotate') fire('annotate', { kind: 'annotate' })
        }}
      >
        {item.icon}
        <span>{working ? localJob : item.label}</span>
        {item.menu ? <ChevronDown size={11} className="cv-tb-caret" /> : null}
      </button>
    )
  }

  const visible = PRIMARY_ITEMS.filter((item) => !hidden.has(item.key))
  /* 「更多」里：被挤下来的常用项在前，其余工具按原顺序 */
  const overflow = [...PRIMARY_ITEMS.filter((item) => hidden.has(item.key)), ...ITEMS.filter((item) => !PRIMARY.includes(item.key))]

  return (
    <>
      <div
        ref={rootRef}
        className={`cv-tb nodrag nowheel${below ? ' is-below' : ''}`}
        style={{ '--tb-dx': `${dx}px` } as CSSProperties}
        role="toolbar"
        aria-label="图片工具"
        data-canvas-no-drag
        data-canvas-no-zoom
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
        onContextMenu={(event) => event.stopPropagation()}
      >
        {visible.map((item) => renderItem(item))}
        <button
          type="button"
          className={`cv-tb-btn${menu?.key === 'more' ? ' is-open' : ''}`}
          title={`更多：${overflow.map((item) => item.label).join('、')}，以及下载、复制、查看提示词、设为素材、删除`}
          aria-label="更多操作"
          aria-haspopup="menu"
          aria-expanded={menu?.key === 'more'}
          onClick={(event) => openMenu('more', event.currentTarget)}
        >
          <Ellipsis size={ICON} />
          <span>更多</span>
        </button>
        <span className="cv-tb-sep" aria-hidden="true" />
        <button type="button" className="cv-tb-btn is-icon" title="全屏预览（滚轮缩放，Esc 关闭）" aria-label="全屏预览" onClick={() => fire('fullscreen', { kind: 'fullscreen' })}>
          <Maximize2 size={ICON} />
        </button>
        {blockedHint ? <span className="cv-tb-why" role="note">{blockedHint}</span> : null}
      </div>
      {/* 隐藏的量尺：按真实字宽算能放下几项 */}
      <div ref={measureRef} className="cv-tb cv-tb-measure" aria-hidden="true">
        {PRIMARY_ITEMS.map((item) => renderItem(item, true))}
        <span data-tb-key="more" className="cv-tb-btn"><Ellipsis size={ICON} /><span>更多</span></span>
        <span data-tb-key="sep" className="cv-tb-sep" />
        <span data-tb-key="fullscreen" className="cv-tb-btn is-icon"><Maximize2 size={ICON} /></span>
      </div>
      {menu ? createPortal(
        <ToolbarMenu
          menu={menu}
          overflow={overflow}
          hasPrompt={hasPrompt}
          canDelete={canDelete}
          disabledReason={disabledReason}
          onClose={() => setMenu(null)}
          onOpenSub={(key, anchor) => openMenu(key, anchor)}
          onFire={fire}
        />,
        document.body,
      ) : null}
    </>
  )
}

function ToolbarMenu({
  menu, overflow, hasPrompt, canDelete, disabledReason, onClose, onOpenSub, onFire,
}: {
  menu: { key: ItemKey | 'more'; left: number; top: number; up: boolean }
  overflow: ItemDef[]
  hasPrompt: boolean
  canDelete: boolean
  disabledReason: (item: ItemDef) => string
  onClose: () => void
  onOpenSub: (key: ItemKey, anchor: HTMLElement) => void
  onFire: (key: string, action: ToolbarAction) => void
}) {
  const ref = useRef<HTMLDivElement | null>(null)
  const [custom, setCustom] = useState(() => (menu.key !== 'more' ? readLast()[menu.key]?.custom || '' : ''))
  const composing = useRef(false)
  const last = menu.key !== 'more' ? readLast()[menu.key] : undefined
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>('button:not([disabled]), input')?.focus({ preventScroll: true })
  }, [menu.key])
  useLayoutEffect(() => {
    /* 下方放不下就贴着按钮往上开 */
    const element = ref.current
    if (!element) return
    const rect = element.getBoundingClientRect()
    if (menu.up) element.style.top = `${Math.max(8, menu.top - rect.height)}px`
    else if (rect.bottom > window.innerHeight - 8) element.style.top = `${Math.max(8, window.innerHeight - 8 - rect.height)}px`
  }, [menu])

  const style = { left: menu.left, top: menu.top }

  /* 键盘：↑ / ↓ 在菜单项之间移动，Home / End 跳到首尾（Esc 由工具条统一关闭）。输入框里的方向键不拦 */
  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    if ((event.target as HTMLElement).tagName === 'INPUT') return
    const items = [...(ref.current?.querySelectorAll<HTMLElement>('button[role="menuitem"]:not([disabled])') || [])]
    if (!items.length) return
    event.preventDefault()
    event.stopPropagation()
    const at = items.indexOf(document.activeElement as HTMLElement)
    const next = event.key === 'Home' ? 0
      : event.key === 'End' ? items.length - 1
        : event.key === 'ArrowDown' ? (at + 1) % items.length
          : (at <= 0 ? items.length - 1 : at - 1)
    items[next].focus({ preventScroll: true })
  }

  if (menu.key === 'more') {
    return (
      <div ref={ref} className="cv-tb-menu" role="menu" aria-label="更多操作" style={style} onPointerDown={(event) => event.stopPropagation()} onKeyDown={onMenuKeyDown}>
        {overflow.length ? (
          <>
            {overflow.map((item) => {
              const reason = disabledReason(item)
              return (
                <button
                  key={item.key}
                  type="button"
                  role="menuitem"
                  disabled={Boolean(reason)}
                  title={reason || item.tip}
                  onClick={(event) => {
                    if (item.menu) onOpenSub(item.key, event.currentTarget)
                    else if (item.key === 'describe') onFire('describe', { kind: 'describe' })
                    else if (item.key === 'annotate') onFire('annotate', { kind: 'annotate' })
                  }}
                >
                  {item.icon}<span>{item.label}</span>{item.menu ? <ChevronDown size={11} className="cv-tb-caret is-side" /> : null}
                  {/* 打磨17：灰掉的项在菜单里写一句短原因（悬停提示很多浏览器不显示） */}
                  {reason ? <small className="cv-tb-why-item">{reason.includes('同步') ? '先设为素材' : reason.includes('宫格') ? '正在裁剪' : '等生成结束'}</small> : null}
                </button>
              )
            })}
            <hr />
          </>
        ) : null}
        <button type="button" role="menuitem" title="下载这张图的原图" onClick={() => onFire('download', { kind: 'download' })}>
          <Download size={14} /><span>下载原图</span>
        </button>
        <button type="button" role="menuitem" title="在旁边复制一个同样的节点" onClick={() => onFire('duplicate', { kind: 'duplicate' })}>
          <Copy size={14} /><span>复制节点</span><kbd>Ctrl D</kbd>
        </button>
        <button
          type="button"
          role="menuitem"
          disabled={!hasPrompt}
          title={hasPrompt ? '查看并复制这张图的提示词' : '这张图没有记录提示词（上传或外部导入的图片）'}
          onClick={() => onFire('view-prompt', { kind: 'view-prompt' })}
        >
          <FileText size={14} /><span>查看提示词</span>
          {hasPrompt ? null : <small className="cv-tb-why-item">没记录提示词</small>}
        </button>
        <button type="button" role="menuitem" title="保存到素材库，其他项目也能用" onClick={() => onFire('save-asset', { kind: 'save-asset' })}>
          <FolderPlus size={14} /><span>设为素材</span>
        </button>
        <hr />
        <button
          type="button"
          role="menuitem"
          className="is-danger"
          disabled={!canDelete}
          title={canDelete ? '删除这个节点（可以撤销）' : '剧本工作台同步过来的节点请在工作台里删除'}
          onClick={() => onFire('delete', { kind: 'delete' })}
        >
          <Trash size={14} /><span>删除</span>
          {canDelete ? <kbd>Del</kbd> : <small className="cv-tb-why-item">到工作台里删</small>}
        </button>
      </div>
    )
  }

  if (menu.key === 'grid') {
    return (
      <div ref={ref} className="cv-tb-menu" role="menu" aria-label="宫格裁剪" style={style} onPointerDown={(event) => event.stopPropagation()} onKeyDown={onMenuKeyDown}>
        <div className="cv-tb-menu-title">宫格裁剪 · 本地处理，不调用模型</div>
        {[[2, 2], [3, 3], [1, 2], [2, 1]].map(([rows, cols]) => (
          <button
            key={`${rows}x${cols}`}
            type="button"
            role="menuitem"
            className={last?.id === `${rows}x${cols}` ? 'is-last' : ''}
            onClick={() => {
              writeLast('grid', { id: `${rows}x${cols}` })
              onFire(`grid-${rows}x${cols}`, { kind: 'grid-split', rows, cols })
            }}
          >
            <Grid3x3 size={14} />
            <span>{rows === cols ? `${rows}×${cols}（${rows * cols} 张）` : rows === 1 ? '左右两张' : '上下两张'}</span>
            {last?.id === `${rows}x${cols}` ? <em>上次</em> : null}
          </button>
        ))}
        <hr />
        <button type="button" role="menuitem" onClick={() => onFire('grid-custom', { kind: 'grid-custom' })}>
          <Grid3x3 size={14} /><span>自定义行列…</span>
        </button>
        <div className="cv-tb-menu-foot">点预设直接切，结果用分组排在原图右侧；Ctrl+Z 一步撤回</div>
      </div>
    )
  }

  const tool = menu.key as GenerativeTool
  const meta = TOOL_META[tool]
  const presets = PRESETS[tool] || []
  const submitCustom = () => {
    const text = custom.trim()
    if (!text) return
    writeLast(tool, { id: 'custom', custom: text })
    onFire(`${tool}-custom`, { kind: 'generate', tool, label: `${meta.label} · ${text.slice(0, 12)}`, prompt: `${KEEP}${text}` })
  }
  return (
    <div ref={ref} className="cv-tb-menu is-wide" role="menu" aria-label={meta.label} style={style} onPointerDown={(event) => event.stopPropagation()} onKeyDown={onMenuKeyDown}>
      <div className="cv-tb-menu-title">{meta.tip}</div>
      {presets.map((preset) => (
        <button
          key={preset.id}
          type="button"
          role="menuitem"
          className={last?.id === preset.id ? 'is-last' : ''}
          title={preset.hint || preset.prompt}
          onClick={() => {
            writeLast(tool, { id: preset.id })
            onFire(`${tool}-${preset.id}`, {
              kind: 'generate', tool, label: `${meta.label} · ${preset.label}`, prompt: preset.prompt, size: preset.size, ratio: preset.ratio,
            })
          }}
        >
          <span>{preset.label}</span>
          {last?.id === preset.id ? <em>上次</em> : null}
        </button>
      ))}
      {meta.custom ? (
        <form
          className="cv-tb-custom"
          onSubmit={(event) => {
            event.preventDefault()
            if (!composing.current) submitCustom()
          }}
        >
          <input
            value={custom}
            maxLength={200}
            placeholder={meta.custom}
            aria-label={`${meta.label}：自定义描述`}
            onChange={(event) => setCustom(event.target.value)}
            onCompositionStart={() => { composing.current = true }}
            onCompositionEnd={() => { window.setTimeout(() => { composing.current = false }, 0) }}
            onKeyDown={(event) => {
              event.stopPropagation()
              if (event.key === 'Escape') onClose()
            }}
          />
          <button type="submit" disabled={!custom.trim()} title={custom.trim() ? '按这段描述生成' : '先输入描述'}>生成</button>
        </form>
      ) : null}
      <div className="cv-tb-menu-foot">结果会作为新节点排在原图右侧，并连上原图</div>
    </div>
  )
}

export type ToolbarDropdownItem = { key: string; label: string; icon?: ReactNode; title?: string; danger?: boolean; divider?: boolean; onSelect: () => void; /** 灰掉（title 写原因） */ disabled?: boolean }

/**
 * 节点工具条的「更多」下拉（视频节点等不走 CanvasNodeToolbar 的工具条用）：
 * 和图片工具条的菜单同一套样式（.cv-tb-menu），挂到 body 上；↑ / ↓ / Home / End 移动，
 * Esc 或点外面关闭，选中一项后关闭。anchor 是触发按钮，下方放不下就往上开。
 */
export function ToolbarDropdown({ anchor, items, label, onClose }: { anchor: HTMLElement; items: ToolbarDropdownItem[]; label: string; onClose: () => void }) {
  const ref = useRef<HTMLDivElement | null>(null)
  const [pos, setPos] = useState<{ left: number; top: number }>(() => {
    const rect = anchor.getBoundingClientRect()
    return { left: Math.max(8, Math.min(rect.left, window.innerWidth - 220)), top: rect.bottom + 6 }
  })
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    const rect = anchor.getBoundingClientRect()
    const box = element.getBoundingClientRect()
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - box.width - 8))
    const top = rect.bottom + 6 + box.height > window.innerHeight - 8 ? Math.max(8, rect.top - 6 - box.height) : rect.bottom + 6
    setPos((current) => (current.left === left && current.top === top ? current : { left, top }))
    element.querySelector<HTMLElement>('button[role="menuitem"]:not([disabled])')?.focus({ preventScroll: true })
  }, [anchor])
  useEffect(() => {
    const close = (event: Event) => {
      const target = event.target as Node | null
      if (target && (ref.current?.contains(target) || anchor.contains(target))) return
      onClose()
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      onClose()
      anchor.focus({ preventScroll: true })
    }
    window.addEventListener('pointerdown', close, true)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('pointerdown', close, true)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [anchor, onClose])
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    const buttons = [...(ref.current?.querySelectorAll<HTMLElement>('button[role="menuitem"]:not([disabled])') || [])]
    if (!buttons.length) return
    event.preventDefault()
    event.stopPropagation()
    const at = buttons.indexOf(document.activeElement as HTMLElement)
    const next = event.key === 'Home' ? 0
      : event.key === 'End' ? buttons.length - 1
        : event.key === 'ArrowDown' ? (at + 1) % buttons.length
          : (at <= 0 ? buttons.length - 1 : at - 1)
    buttons[next].focus({ preventScroll: true })
  }
  return createPortal(
    <div
      ref={ref}
      className="cv-tb-menu"
      role="menu"
      aria-label={label}
      style={{ left: pos.left, top: pos.top }}
      onPointerDown={(event) => event.stopPropagation()}
      onKeyDown={onKeyDown}
    >
      {items.flatMap((item) => [
        item.divider ? <hr key={`${item.key}-hr`} /> : null,
        <button
          key={item.key}
          type="button"
          role="menuitem"
          className={item.danger ? 'is-danger' : undefined}
          title={item.title || item.label}
          disabled={item.disabled}
          aria-disabled={item.disabled || undefined}
          onClick={() => {
            if (item.disabled) return
            onClose()
            item.onSelect()
          }}
        >
          {item.icon}<span>{item.label}</span>
        </button>,
      ])}
    </div>,
    document.body,
  )
}

/** 全屏看图：滚轮缩放（以指针为中心）、拖动平移、双击复位、Esc 关闭 */
export function CanvasImageViewer({ src, title, onClose }: { src: string; title: string; onClose: () => void }) {
  const [view, setView] = useState({ scale: 1, x: 0, y: 0 })
  const drag = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null)
  const stageRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        onClose()
      } else if (event.key === '0') setView({ scale: 1, x: 0, y: 0 })
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onClose])
  useEffect(() => {
    const stage = stageRef.current
    if (!stage) return
    const onWheel = (event: WheelEvent) => {
      event.preventDefault()
      const rect = stage.getBoundingClientRect()
      const px = event.clientX - rect.left - rect.width / 2
      const py = event.clientY - rect.top - rect.height / 2
      setView((current) => {
        const scale = Math.max(0.2, Math.min(8, current.scale * Math.pow(1.0015, -event.deltaY)))
        const k = scale / current.scale
        return { scale, x: px - (px - current.x) * k, y: py - (py - current.y) * k }
      })
    }
    stage.addEventListener('wheel', onWheel, { passive: false })
    return () => stage.removeEventListener('wheel', onWheel)
  }, [])
  const zoomBy = (factor: number) => setView((current) => {
    const scale = Math.max(0.2, Math.min(8, current.scale * factor))
    const k = scale / current.scale
    return { scale, x: current.x * k, y: current.y * k }
  })
  return createPortal(
    <div className="cv-viewer" role="dialog" aria-modal="true" aria-label={`全屏预览：${title}`}>
      <div className="cv-viewer-bar">
        <span className="cv-viewer-title" title={title}>{title}</span>
        <span className="cv-viewer-zoom">{Math.round(view.scale * 100)}%</span>
        <button type="button" title="缩小" aria-label="缩小" onClick={() => zoomBy(1 / 1.25)}><ZoomOut size={16} /></button>
        <button type="button" title="放大" aria-label="放大" onClick={() => zoomBy(1.25)}><ZoomIn size={16} /></button>
        <button type="button" title="复位（0 或双击图片）" aria-label="复位" onClick={() => setView({ scale: 1, x: 0, y: 0 })}><RotateCcw size={16} /></button>
        <button type="button" title="关闭（Esc）" aria-label="关闭" onClick={onClose}><X size={18} /></button>
      </div>
      <div
        ref={stageRef}
        className="cv-viewer-stage"
        onPointerDown={(event) => {
          if (event.target === event.currentTarget && event.button === 0 && view.scale === 1) return
          drag.current = { x: event.clientX, y: event.clientY, ox: view.x, oy: view.y }
          event.currentTarget.setPointerCapture(event.pointerId)
        }}
        onPointerMove={(event) => {
          const start = drag.current
          if (!start) return
          setView((current) => ({ ...current, x: start.ox + event.clientX - start.x, y: start.oy + event.clientY - start.y }))
        }}
        onPointerUp={(event) => {
          const start = drag.current
          drag.current = null
          /* 点空白处（没拖动）关闭 */
          if (event.target === event.currentTarget && (!start || (Math.abs(event.clientX - start.x) < 3 && Math.abs(event.clientY - start.y) < 3))) onClose()
        }}
      >
        <img
          src={src}
          alt={title}
          draggable={false}
          style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}
          onDoubleClick={() => setView({ scale: 1, x: 0, y: 0 })}
        />
      </div>
      <div className="cv-viewer-hint">滚轮缩放 · 拖动平移 · 双击复位 · Esc 关闭</div>
    </div>,
    document.body,
  )
}

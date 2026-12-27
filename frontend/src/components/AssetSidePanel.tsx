import { useEffect, useImperativeHandle, useRef, useState, type CSSProperties, type ReactNode, type Ref } from 'react'
import { createPortal } from 'react-dom'
import { del, downloadFile, get, mediaUrl, patch, post } from '../lib/api'
import { useAsk, useToast } from '../lib/store'
import type { Asset, AssetLook, ProjectAsset, Voice } from '../lib/types'
import { assetImageStale } from '../lib/assetStale'
import ResetAssetPrompt from './ResetAssetPrompt'
import ModelPicker from './ModelPicker'
import { SIZE_BY_MODEL_HINT, SIZE_BY_MODEL_LABEL, tierPixels, tierTitle, useImageSizePixels, useSizeDecidedByModel } from '../lib/modelSizePolicy'
import VoicePickerModal from './VoicePickerModal'
import VoicePlayButton from './VoicePlayButton'
import { assetVoiceSource, uploadedVoiceUrl } from '../lib/voicePlayer'
import Lightbox from './Lightbox'
import Modal from './Modal'
import AssetLookPlans from './AssetLookPlans'
import './asset-detail-d09.css'
import { IconDownload, IconEdit, IconExpand, IconImage, IconSpark, IconTrash, IconUpload, IconVolume, IconVolumeOff } from './Icons'

/* ---------- 构图预设（参考 shuo「人设参考」，措辞是我们自己的） ----------
   预设只是提示词开头的一行「【构图】…」：换预设 = 换掉这一行，选「无」= 删掉这一行。
   所以用户手改的其余提示词不受影响，生成接口也不用改。 */
type Preset = { key: string; label: string; line: string; ratio?: string; figure: 'three' | 'three-face' | 'front-back' | 'sheet' | 'headless' | 'scene' | 'quad' | 'prop' | 'detail' }
const LAYOUT_MARK = '【构图】'
const PRESET_SYNC_KEY = 'sf.asset-preset-sync'
const PRESETS: Record<string, Preset[]> = {
  character: [
    { key: 'three', label: '人物三视图', figure: 'three', ratio: '16:9',
      line: '同一角色的正面、侧面、背面三视图，全身站姿横向并排，等高等比例，纯浅灰背景，平光，不加任何文字标注。' },
    { key: 'three-face', label: '人物三视图+脸部', figure: 'three-face', ratio: '16:9',
      line: '最左侧一张脸部正面特写（肩部以上），右侧依次为正面、侧面、背面全身三视图，人物比例一致，纯浅灰背景，不加文字。' },
    { key: 'front-back', label: '前后视图+脸部', figure: 'front-back', ratio: '16:9',
      line: '左侧脸部正面特写，右侧为同一角色的正面与背面全身站姿，服装细节前后对应清楚，纯浅灰背景，不加文字。' },
    { key: 'sheet', label: '人设解析图', figure: 'sheet', ratio: '16:9',
      line: '角色设定解析图：中间为正面全身主图，周围配三个表情特写、服装与配饰的局部细节拆解，版式整洁，纯浅色背景，不加文字说明。' },
    { key: 'headless', label: '无头三视图+脸部', figure: 'headless', ratio: '16:9',
      line: '左侧一张脸部正面特写；右侧正面、侧面、背面三视图只画脖子以下的身体与服装（头部在画面外），用于后续统一五官，纯浅灰背景，不加文字。' },
  ],
  scene: [
    { key: 'wide', label: '全景空镜', figure: 'scene', ratio: '16:9',
      line: '场景全景空镜，平视中景机位，完整交代空间结构、出入口和主要陈设，画面内没有任何人物。' },
    { key: 'quad', label: '四角度空镜', figure: 'quad', ratio: '16:9',
      line: '同一场景的四宫格空镜：正面全景、反打角度、俯视布局、局部陈设特写，光线和陈设保持一致，画面内没有人物，不加文字。' },
  ],
  prop: [
    { key: 'prop-three', label: '道具三视图', figure: 'prop', ratio: '16:9',
      line: '同一道具的正面、侧面、背面三视图横向并排，纯浅灰背景，比例一致，不加文字标注。' },
    { key: 'detail', label: '道具+细节特写', figure: 'detail', ratio: '16:9',
      line: '左侧为道具完整外观，右侧两张材质与关键结构的细节特写，纯浅灰背景，不加文字。' },
  ],
}

function presetOf(prompt: string, list: Preset[]): Preset | null {
  /* 老素材的默认提示词把【构图】写在【主体】【外观】后面，不一定在第一行 */
  const line = prompt.split('\n').find((ln) => ln.startsWith(LAYOUT_MARK)) || ''
  if (!line) return null
  const body = line.slice(LAYOUT_MARK.length)
  return list.find((p) => p.line === body) || null
}

function applyPreset(prompt: string, preset: Preset | null): string {
  /* 去掉所有【构图】行再把新预设放第一行：不然老提示词中间那行默认构图会和新预设打架 */
  const rest = prompt.split('\n').filter((ln) => !ln.startsWith(LAYOUT_MARK))
  return preset ? [`${LAYOUT_MARK}${preset.line}`, ...rest].join('\n') : rest.join('\n')
}

/** 预设的示意图：几何线框，不依赖额外图片资源 */
function PresetFigure({ kind }: { kind: Preset['figure'] }) {
  const body = (x: number, head = true) => (
    <g>
      {head ? <circle cx={x} cy={14} r={5} /> : null}
      <rect x={x - 5} y={21} width={10} height={20} rx={3} />
      <rect x={x - 5} y={42} width={4} height={14} rx={2} />
      <rect x={x + 1} y={42} width={4} height={14} rx={2} />
    </g>
  )
  const face = (x: number) => (
    <g>
      <circle cx={x} cy={24} r={11} />
      <rect x={x - 12} y={37} width={24} height={10} rx={5} />
    </g>
  )
  let content
  if (kind === 'three') content = <>{body(28)}{body(50)}{body(72)}</>
  else if (kind === 'three-face') content = <>{face(16)}{body(44)}{body(64)}{body(84)}</>
  else if (kind === 'front-back') content = <>{face(20)}{body(54)}{body(78)}</>
  else if (kind === 'headless') content = <>{face(16)}{body(44, false)}{body(64, false)}{body(84, false)}</>
  else if (kind === 'sheet')
    content = (
      <>
        {body(50)}
        <circle cx={18} cy={14} r={6} /><circle cx={18} cy={32} r={6} /><circle cx={18} cy={50} r={6} />
        <rect x={74} y={8} width={18} height={14} rx={3} /><rect x={74} y={28} width={18} height={14} rx={3} /><rect x={74} y={48} width={18} height={10} rx={3} />
      </>
    )
  else if (kind === 'scene')
    content = <><path d="M6 52 L36 26 L58 40 L76 22 L94 52 Z" /><rect x={40} y={44} width={14} height={8} /></>
  else if (kind === 'quad')
    content = <><rect x={6} y={4} width={42} height={26} rx={3} /><rect x={52} y={4} width={42} height={26} rx={3} /><rect x={6} y={34} width={42} height={24} rx={3} /><rect x={52} y={34} width={42} height={24} rx={3} /></>
  else if (kind === 'prop')
    content = <><rect x={16} y={18} width={16} height={28} rx={4} /><rect x={44} y={18} width={10} height={28} rx={4} /><rect x={66} y={18} width={16} height={28} rx={4} /></>
  else content = <><rect x={10} y={14} width={34} height={36} rx={5} /><circle cx={70} cy={20} r={10} /><circle cx={70} cy={46} r={10} /></>
  return (
    <svg viewBox="0 0 100 62" className="sh-preset-fig" aria-hidden="true">
      {content}
    </svg>
  )
}

export const SHEET_MODEL = '__comfy_workflow__:6b8d5cd7-5861-4e53-9235-b80fc232f892'
const QUALITIES = ['1K', '2K', '4K'] as const
const RATIO_GRID = ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '5:4', '4:5', '21:9', '9:21', '1:3', '3:1', '2:1', '1:2']
const GEN_PREF_KEY = 'sh.assetGenPref'
function readPref(): { size: string; ratio: string } {
  try {
    const v = JSON.parse(window.localStorage.getItem(GEN_PREF_KEY) || '{}')
    return { size: QUALITIES.includes(v.size) ? v.size : '1K', ratio: typeof v.ratio === 'string' ? v.ratio : '' }
  } catch {
    return { size: '1K', ratio: '' }
  }
}
/** 接口报错转成看得懂的中文：后端给的是中文就原样带上，英文或空白就换成一句说明 + 下一步 */
function errText(action: string, e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e || '')
  const msg = /[\u4e00-\u9fa5]/.test(raw) ? raw : '网络或服务暂时不可用，请确认后端已启动后重试'
  return `${action}失败：${msg}`
}

/* 11-25 打磨13「用自己的声音」：和后端 storage.AUDIO_EXT、upload_max_mb=50 对齐，先在前端拦一次，
   免得传了半天才被后端退回来。「⋯」菜单的「上传音频」和弹窗里那块走同一套。 */
const OWN_VOICE_EXT = ['mp3', 'wav', 'm4a', 'aac', 'ogg']
const OWN_VOICE_MAX_MB = 50
function ownVoiceProblem(file: File): string {
  const ext = (file.name.split('.').pop() || '').toLowerCase()
  if (!OWN_VOICE_EXT.includes(ext)) return `这个文件格式用不了：请换成 ${OWN_VOICE_EXT.join(' / ')} 格式的音频`
  if (file.size > OWN_VOICE_MAX_MB * 1024 * 1024) return `文件太大了（超过 ${OWN_VOICE_MAX_MB}MB）：剪成 10–30 秒再传就够用`
  return ''
}
function secText(sec: number | null | undefined): string {
  const n = Number(sec)
  return Number.isFinite(n) && n > 0 ? `${Math.round(n)} 秒` : ''
}
/** 提示词里的【主体】【风格锁定】这类段落标签：铺在文本框底下的高亮层，方便扫读 */
function highlightLabels(text: string): ReactNode[] {
  return text.split(/(【[^】\n]{1,16}】)/).map((part, i) =>
    i % 2 === 1 ? <mark key={i}>{part}</mark> : <span key={i}>{part}</span>,
  )
}
/** 拖进来的是不是文件（用来决定要不要显示「松手上传」） */
function dragHasFiles(e: { dataTransfer: DataTransfer | null }): boolean {
  return !!e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files')
}
function RatioIcon({ r }: { r: string }) {
  const [w, h] = r.split(':').map(Number)
  const k = 14 / Math.max(w, h)
  return <span className="sh-ratio-ic" style={{ width: Math.max(4, w * k), height: Math.max(4, h * k) }} />
}

type Props = {
  projectId: string
  asset: ProjectAsset
  role: string
  running: boolean
  voices: Voice[]
  voiceGroups?: string[]
  imageModel: string
  imageLabel?: { model: string; name: string }
  onImageLabel?: (value: { model: string; name: string }) => void
  onImageModel: (model: string) => void
  sheetSize: string
  setSheetSize: (size: string) => void
  onSaved: (asset: ProjectAsset) => void
  saveBeforeLeave?: Ref<() => Promise<boolean>>
  /** 删除素材后通知页面从列表里去掉（原「编辑」弹窗里的「删除资产」挪到这里的「⋯」） */
  onDeleted: (id: string) => void
}

/** 素材设定页右侧详情（照 shuo 截图）：大图 + 名称 + 参考切换 + 生图提示词 + 模型与生成 */
// 同一素材的写入按提交顺序完成；重新打开详情时先等待上次保存。
const promptWrites = new Map<string, { text: string; done: Promise<void> }>()

export default function AssetSidePanel({
  projectId, asset, role, running, voices, voiceGroups, imageModel, imageLabel, onImageLabel, onImageModel, sheetSize, setSheetSize, onSaved, onDeleted, saveBeforeLeave,
}: Props) {
  const toast = useToast()
  const ask = useAsk()
  const [prompt, setPrompt] = useState('')
  const [original, setOriginal] = useState<string | null>(null)
  const [promptError, setPromptError] = useState(false)
  const [promptRetry, setPromptRetry] = useState(0)
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle')
  const restoring = useRef<Promise<void> | null>(null)
  const [busy, setBusy] = useState(false)
  const [generating, setGenerating] = useState(asset.status === 'generating')
  const [voiceOpen, setVoiceOpen] = useState(false)
  const [zoom, setZoom] = useState(false)
  const [bigEdit, setBigEdit] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  /* 「⋯」菜单 + 点名字改名（原「编辑角色」弹窗的功能都并进侧栏） */
  /* 菜单挂到 body、按按钮位置固定定位：大图区 overflow:hidden 且矮屏只有 150px，放在里面会被裁掉 */
  const [moreAt, setMoreAt] = useState<{ left: number; top: number } | null>(null)
  const moreOpen = !!moreAt
  const setMoreOpen = (open: boolean) => {
    if (!open) {
      setMoreAt(null)
      return
    }
    const r = moreBtnRef.current?.getBoundingClientRect()
    if (!r) return
    setMoreAt({ left: Math.max(8, Math.min(r.right - 208, window.innerWidth - 216)), top: r.bottom + 6 })
  }
  const [renaming, setRenaming] = useState(false)
  /* 11-27：点形象缩略图放大看哪一张 */
  const [lookZoom, setLookZoom] = useState<string | null>(null)
  const moreBtnRef = useRef<HTMLButtonElement>(null)
  const moreMenuRef = useRef<HTMLDivElement>(null)
  const renameCancel = useRef(false)
  const renameWrite = useRef<Promise<boolean> | null>(null)
  const audioUpload = useRef<HTMLInputElement>(null)
  const [imgRatio, setImgRatio] = useState<number | null>(null)
  const hlRef = useRef<HTMLDivElement>(null)
  const hlBigRef = useRef<HTMLDivElement>(null)
  const [pop, setPop] = useState<'quality' | 'preset' | null>(null)
  /* 选预设时是否同步到本项目同类型的其余素材（用户：不要每个都得改）；记在本机，默认开 */
  const [presetSync, setPresetSync] = useState(() => {
    try {
      return window.localStorage.getItem(PRESET_SYNC_KEY) !== '0'
    } catch {
      return true
    }
  })
  const localSheet = imageModel === SHEET_MODEL
  const imageName = (imageLabel?.model === imageModel && imageLabel.name) || imageModel || '默认生图模型'
  const [savedPref, setGenPref] = useState(readPref)
  const genPref = localSheet ? { size: sheetSize, ratio: '16:9' } : savedPref
  /* grsai gpt-image 这类模型不按档位出图：档位换成「自动尺寸」（ComfyUI 工作流不受影响） */
  const sizeByModel = useSizeDecidedByModel(imageModel, !imageModel.startsWith('__comfy_workflow__'))
  /* B1：档位旁边标实际像素（「自适应」比例时由后端按素材类型定画幅，不标） */
  const sizePx = useImageSizePixels(imageModel, !imageModel.startsWith('__comfy_workflow__'))
  const curPx = localSheet
    ? ({ '1K': '1536×864', '2K': '2048×1152', '4K': '3840×2160' } as Record<string, string>)[sheetSize]
    : tierPixels(sizePx, genPref.size, genPref.ratio)
  const popRef = useRef<HTMLDivElement>(null)
  const popBoxRef = useRef<HTMLDivElement>(null)
  const qualityBtnRef = useRef<HTMLButtonElement>(null)
  const presetBtnRef = useRef<HTMLButtonElement>(null)
  /* 11-28：画质 / 构图预设弹窗原来用 CSS `bottom: calc(100% + 8px)` 贴着按钮往上长，
     侧栏矮或按钮靠下时会被视口顶部裁掉（构图预设弹窗有 4 行示意图，最容易裁）。
     改成按钮位置算好 fixed 坐标再传出 body：优先还是往上开，上面空间不够且下面更宽裕
     时翻到按钮下方；两种情况都夹在视口内，超出的内容用内部滚动，不会再被裁。 */
  const [popBox, setPopBox] = useState<{ left: number; top?: number; bottom?: number; maxHeight: number; width: number } | null>(null)
  function positionPop(which: 'quality' | 'preset') {
    const btn = (which === 'quality' ? qualityBtnRef : presetBtnRef).current
    if (!btn) return null
    const r = btn.getBoundingClientRect()
    const margin = 8
    const width = which === 'preset' ? Math.min(560, window.innerWidth - margin * 2) : 300
    const left = Math.max(margin, Math.min(
      which === 'preset' ? r.right - width : r.left,
      window.innerWidth - width - margin,
    ))
    const spaceAbove = r.top - margin
    const spaceBelow = window.innerHeight - r.bottom - margin
    const openBelow = spaceAbove < 220 && spaceBelow > spaceAbove
    const maxHeight = Math.max(160, openBelow ? spaceBelow : spaceAbove)
    return openBelow
      ? { left, top: r.bottom + margin, maxHeight, width }
      : { left, bottom: window.innerHeight - r.top + margin, maxHeight, width }
  }
  const upload = useRef<HTMLInputElement>(null)
  const saved = useRef(onSaved)
  saved.current = onSaved
  const isCharacter = asset.kind === 'character'
  const kindLabel = isCharacter ? '角色' : asset.kind === 'scene' ? '场景' : '道具'
  const voice = voices.find((v) => v.key === asset.voice_key)
  const working = running || generating
  const staleReason = assetImageStale(asset)
  const voiceSrc = assetVoiceSource(asset, voices)
  const uploadUrl = uploadedVoiceUrl(asset)
  const presetList = PRESETS[asset.kind] || []
  const currentPreset = presetOf(prompt, presetList)
  /* 11-25 P7-A：别名 —— 剧本里的其他叫法，写英文稿和绑定参考图时都认成这个素材 */
  const aliasJoined = (asset.aliases || []).join('、')
  const [aliasText, setAliasText] = useState(aliasJoined)
  const [aliasBusy, setAliasBusy] = useState(false)
  useEffect(() => {
    setAliasText(aliasJoined)
  }, [asset.id, aliasJoined])

  useEffect(() => {
    try {
      window.localStorage.setItem(GEN_PREF_KEY, JSON.stringify(savedPref))
    } catch {
      /* 隐私模式下写不了就算了 */
    }
  }, [savedPref])

  useEffect(() => {
    if (!pop) return
    const close = (e: MouseEvent) => {
      const t = e.target as Node
      // 弹窗本体现在传到了 body 外面（popBoxRef），不再是 popRef 的子节点，
      // 这里也要放过，否则弹窗内任何点击都会被当成「点了外面」立刻关掉。
      if (popRef.current?.contains(t) || popBoxRef.current?.contains(t)) return
      setPop(null)
    }
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPop(null)
    }
    const reposition = () => setPopBox(positionPop(pop as 'quality' | 'preset'))
    document.addEventListener('mousedown', close)
    document.addEventListener('keydown', esc)
    window.addEventListener('resize', reposition)
    return () => {
      document.removeEventListener('mousedown', close)
      document.removeEventListener('keydown', esc)
      window.removeEventListener('resize', reposition)
    }
  }, [pop])

  useEffect(() => {
    if (!moreOpen) return
    const close = (e: MouseEvent) => {
      const t = e.target as Node
      if (moreMenuRef.current?.contains(t) || moreBtnRef.current?.contains(t)) return
      setMoreOpen(false)
    }
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        setMoreOpen(false)
        moreBtnRef.current?.focus()
      }
    }
    const drop = () => setMoreAt(null)
    document.addEventListener('mousedown', close)
    document.addEventListener('keydown', esc, true)
    window.addEventListener('resize', drop)
    document.addEventListener('scroll', drop, true)
    return () => {
      document.removeEventListener('mousedown', close)
      document.removeEventListener('keydown', esc, true)
      window.removeEventListener('resize', drop)
      document.removeEventListener('scroll', drop, true)
    }
  }, [moreOpen])

  /* 换了素材就收起菜单、退出改名 */
  useEffect(() => {
    setMoreOpen(false)
    setRenaming(false)
  }, [asset.id])

  function choosePreset(preset: Preset | null) {
    setPop(null)
    if (original === null) return
    setPrompt((cur) => applyPreset(cur, preset))
    /* 构图预设大多是横向拼版；比例还在「自适应」时顺手切到预设建议的比例 */
    if (!localSheet && preset?.ratio && !genPref.ratio) setGenPref((p) => ({ ...p, ratio: preset.ratio as string }))
    if (presetSync) void syncPresetToSameKind(preset)
  }

  function togglePresetSync(on: boolean) {
    setPresetSync(on)
    try {
      window.localStorage.setItem(PRESET_SYNC_KEY, on ? '1' : '0')
    } catch {
      /* 隐私模式下写不了就算了 */
    }
  }

  /* 把同一个构图预设写进本项目其余同类型素材的提示词第一行（只改第一行，其余照旧；正在生成的跳过） */
  async function syncPresetToSameKind(preset: Preset | null) {
    let done = 0
    let skipped = 0
    try {
      const out = await get<{ items: ProjectAsset[] }>(`/projects/${projectId}/assets`)
      const others = out.items.filter((x) => x.kind === asset.kind && x.id !== asset.id)
      for (const x of others) {
        if (x.status === 'generating') {
          skipped += 1
          continue
        }
        try {
          const cur = await get<{ prompt: string }>(`/projects/${projectId}/assets/${x.id}/image-prompt`)
          const next = applyPreset(cur.prompt, preset)
          if (next === cur.prompt) continue
          const res = await patch<{ asset: ProjectAsset }>(`/projects/${projectId}/assets/${x.id}`, {
            image_prompt_override: next,
          })
          saved.current(res.asset)
          done += 1
        } catch {
          skipped += 1
        }
      }
    } catch (e) {
      toast.err(errText('同步构图预设', e))
      return
    }
    const label = preset?.label || '无预设'
    if (done || skipped) {
      toast.ok(
        `已把「${label}」同步到其余 ${done} 个${kindLabel}` +
          (skipped ? `；${skipped} 个正在生成或读取失败，没改` : '') +
          '。已出图的不会自动重出，需要时再点生成。',
      )
    }
  }

  useEffect(() => {
    let active = true
    setPrompt('')
    setOriginal(null)
    setPromptError(false)
    const path = `/projects/${projectId}/assets/${asset.id}`
    Promise.resolve(promptWrites.get(path)?.done).catch(() => undefined)
      .then(() => get<{ prompt: string }>(`${path}/image-prompt`))
      .then((out) => {
        if (!active) return
        if (typeof out?.prompt !== 'string') {
          setPromptError(true)
          return
        }
        setPrompt(out.prompt)
        setOriginal(out.prompt)
      })
      .catch(() => {
        if (active) setPromptError(true)
      })
    return () => {
      active = false
    }
  }, [projectId, asset.id, promptRetry])

  useEffect(() => {
    if (!generating) return
    let stopped = false
    const timer = window.setInterval(async () => {
      try {
        const out = await get<{ items: ProjectAsset[] }>(`/projects/${projectId}/assets`)
        if (stopped) return
        const fresh = out.items.find((x) => x.id === asset.id)
        if (!fresh) {
          setGenerating(false)
          return
        }
        saved.current(fresh)
        if (!['pending', 'generating'].includes(fresh.status || '')) setGenerating(false)
      } catch {
        /* 读失败不代表任务失败，下一轮再看 */
      }
    }, 3000)
    return () => {
      stopped = true
      window.clearInterval(timer)
    }
  }, [generating, projectId, asset.id])

  async function persistPrompt(text = prompt) {
    if (restoring.current) return restoring.current
    const path = `/projects/${projectId}/assets/${asset.id}`
    const previous = promptWrites.get(path)
    if (original === null || (!previous && text === original)) return
    if (previous?.text === text) return previous.done
    setSaveState('saving')
    const done = Promise.resolve(previous?.done).catch(() => undefined).then(async () => {
      const out = await patch<{ asset: ProjectAsset }>(path, { image_prompt_override: text })
      const saved = text.trim() ? text : out.asset.prompt || ''
      setOriginal(saved)
      if (promptWrites.get(path)?.done === done) {
        if (!text.trim()) setPrompt(current => current === prompt ? saved : current)
        setSaveState('saved')
        onSaved(out.asset)
      }
    }).catch(e => {
      if (promptWrites.get(path)?.done === done) setSaveState('error')
      throw e
    }).finally(() => {
      if (promptWrites.get(path)?.done === done) promptWrites.delete(path)
    })
    promptWrites.set(path, { text, done })
    return done
  }

  async function restorePrompt() {
    setBusy(true)
    try {
      restoring.current = persistPrompt('')
      await restoring.current
    } catch (error) {
      setSaveState('idle')
      toast.err(errText('恢复提示词', error))
    } finally {
      restoring.current = null
      setBusy(false)
    }
  }

  useImperativeHandle(saveBeforeLeave, () => async () => {
    const pendingName = renameWrite.current
    try {
      await persistPrompt()
      return !pendingName || await pendingName
    } catch {
      return false
    }
  })

  const flushOnLeave = useRef(() => {})
  flushOnLeave.current = () => {
    void persistPrompt().catch(e => toast.err(errText('保存提示词', e)))
  }
  useEffect(() => () => flushOnLeave.current(), [])

  /* 停止输入 1.5 秒自动保存：不用等失焦，切走素材或关页面也不丢字 */
  useEffect(() => {
    if (original === null || prompt === original) return
    const timer = window.setTimeout(() => {
      void persistPrompt().catch((e) => toast.err(errText('保存提示词', e)))
    }, 1500)
    return () => window.clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prompt, original])

  async function generate() {
    if (localSheet && asset.ref_urls?.length) {
      toast.push('此角色有参考图，请切换支持参考图的模型')
      return
    }
    if (asset.image_url) {
      const yes = await ask.confirm({
        title: `重新生成「${asset.name}」？`,
        body: localSheet ? `将用本地 Krea2 生成 ${sheetSize} 角色设定板并替换当前图片。` : `将用「${imageName}」按当前提示词重新生成并替换当前图片。`,
        okText: '重新生成',
        danger: true,
      })
      if (!yes) return
    }
    setBusy(true)
    try {
      await persistPrompt()
      const q = new URLSearchParams()
      if (imageModel) q.set('model_str', imageModel)
      q.set('size', genPref.size)
      if (genPref.ratio) q.set('ratio', genPref.ratio)
      await post(`/projects/${projectId}/assets/${asset.id}/generate?${q}`)
      setGenerating(true)
      toast.push(`已开始生成「${asset.name}」，完成后自动显示`)
    } catch (e) {
      toast.err(errText('提交生成', e))
    } finally {
      setBusy(false)
    }
  }

  async function uploadImage(file: File) {
    setBusy(true)
    try {
      const form = new FormData()
      form.append('file', file)
      const up = await post<{ asset: { cdn_url?: string | null; url: string } }>('/assets/upload', form)
      const url = up.asset.cdn_url || up.asset.url
      const out = await patch<{ asset: ProjectAsset }>(`/projects/${projectId}/assets/${asset.id}`, {
        image_url: url,
        ref_urls: [url],
      })
      onSaved(out.asset)
      toast.ok('已替换形象图')
    } catch (e) {
      toast.err(errText('上传图片', e))
    } finally {
      setBusy(false)
      if (upload.current) upload.current.value = ''
    }
  }

  /* 11-27：多套形象。设为当前 / 删除 / 改名都走 /looks/{id}，出片只用当前那套 */
  async function applyLook(look: AssetLook) {
    setBusy(true)
    try {
      const out = await post<{ asset: ProjectAsset }>(`/projects/${projectId}/assets/${asset.id}/looks/${look.id}/use`)
      onSaved(out.asset)
      toast.ok(`已把「${look.label || '这套形象'}」设为当前形象，之后出片用它`)
    } catch (e) {
      toast.err(errText('切换形象', e))
    } finally {
      setBusy(false)
    }
  }

  async function deleteLook(look: AssetLook, isCurrent: boolean, rest: number) {
    const yes = await ask.confirm({
      title: `删除「${look.label || '这套形象'}」？`,
      body: isCurrent
        ? rest > 0
          ? '这是当前形象，删除后自动换成剩下最新的一套。'
          : '这是最后一套形象，删除后这个素材就没有图了（名称和提示词保留）。'
        : '只删这一套，当前形象不变。',
      okText: '删除',
      danger: true,
    })
    if (!yes) return
    setBusy(true)
    try {
      const out = await del<{ asset: ProjectAsset }>(`/projects/${projectId}/assets/${asset.id}/looks/${look.id}`)
      if (out?.asset) onSaved(out.asset)
      toast.ok('已删除这套形象')
    } catch (e) {
      toast.err(errText('删除形象', e))
    } finally {
      setBusy(false)
    }
  }

  async function renameLook(look: AssetLook) {
    const label = await ask.prompt({
      title: '给这套形象起个名字',
      body: '比如「雨夜造型」「少年时」，只是方便自己区分，不会发给模型。',
      input: { value: look.label, placeholder: '最多 24 个字' },
      okText: '保存',
    })
    if (label === null || label.trim() === look.label) return
    setBusy(true)
    try {
      const out = await patch<{ asset: ProjectAsset }>(`/projects/${projectId}/assets/${asset.id}/looks/${look.id}`, {
        label: label.trim().slice(0, 24),
      })
      onSaved(out.asset)
    } catch (e) {
      toast.err(errText('改形象名', e))
    } finally {
      setBusy(false)
    }
  }

  async function clearImage() {
    const yes = await ask.confirm({
      title: `清空「${asset.name}」的图片？`,
      body: '只删这张图，名称、描述和提示词都保留，之后可以重新生成或上传。',
      okText: '清空',
      danger: true,
    })
    if (!yes) return
    setBusy(true)
    try {
      const out = await del<{ asset: ProjectAsset }>(`/projects/${projectId}/assets/${asset.id}/image`)
      if (out?.asset) onSaved(out.asset)
      toast.ok('已清空图片')
    } catch (e) {
      toast.err(errText('清空图片', e))
    } finally {
      setBusy(false)
    }
  }

  async function bindVoice(key: string) {
    if (key === (asset.voice_key || '')) return true
    setBusy(true)
    try {
      const out = await patch<{ asset: ProjectAsset }>(`/projects/${projectId}/assets/${asset.id}`, { voice_key: key })
      onSaved(out.asset)
      toast.ok(uploadedVoiceUrl(out.asset) ? '已保存备用音色，角色默认使用上传的声音' : '已绑定音色')
      return true
    } catch (e) {
      toast.err(errText('绑定音色', e))
      return false
    } finally {
      setBusy(false)
    }
  }

  function splitAliases(text: string) {
    return Array.from(new Set(text.split(/[、,，;；/\n]+/).map((x) => x.trim()).filter(Boolean)))
  }

  async function saveAliases(next: string[]) {
    if (next.join('、') === aliasJoined) {
      setAliasText(aliasJoined)
      return
    }
    setAliasBusy(true)
    try {
      const out = await patch<{ asset: ProjectAsset }>(`/projects/${projectId}/assets/${asset.id}`, { aliases: next })
      onSaved(out.asset)
      setAliasText((out.asset.aliases || []).join('、'))
    } catch (e) {
      toast.err(errText('保存别名', e))
    } finally {
      setAliasBusy(false)
    }
  }

  async function aliasesFromBio() {
    setAliasBusy(true)
    try {
      const out = await get<{ aliases: string[]; has_bio: boolean }>(
        `/projects/${projectId}/assets/${asset.id}/alias-suggestions`,
      )
      if (!out.aliases.length) {
        toast.ok(out.has_bio ? '人物小传里没找到别的叫法' : '这个角色没有人物小传，可以直接手填')
        return
      }
      await saveAliases(Array.from(new Set([...splitAliases(aliasText), ...out.aliases])))
      toast.ok(`已从小传补上：${out.aliases.join('、')}`)
    } catch (e) {
      toast.err(errText('从小传找别名', e))
    } finally {
      setAliasBusy(false)
    }
  }

  async function rename(next: string) {
    setRenaming(false)
    const name = next.trim().slice(0, 60)
    if (!name || name === asset.name) return true
    setBusy(true)
    try {
      const out = await patch<{ asset: ProjectAsset }>(`/projects/${projectId}/assets/${asset.id}`, { name })
      onSaved(out.asset)
      toast.ok('已改名')
      return true
    } catch (e) {
      toast.err(errText('改名', e))
      return false
    } finally {
      setBusy(false)
    }
  }

  async function unbindVoice() {
    setBusy(true)
    try {
      const out = await patch<{ asset: ProjectAsset }>(`/projects/${projectId}/assets/${asset.id}`, { voice_key: '' })
      onSaved(out.asset)
      toast.ok('已解除音色绑定')
    } catch (e) {
      toast.err(errText('解除音色绑定', e))
    } finally {
      setBusy(false)
    }
  }

  async function uploadAudio(file: File) {
    const problem = ownVoiceProblem(file)
    if (problem) {
      toast.err(problem)
      if (audioUpload.current) audioUpload.current.value = ''
      return
    }
    setBusy(true)
    try {
      const form = new FormData()
      form.append('file', file)
      const up = await post<{ asset: Asset }>('/assets/upload', form)
      const out = await patch<{ asset: ProjectAsset }>(`/projects/${projectId}/assets/${asset.id}`, {
        audio_url: up.asset.cdn_url || up.asset.url,
        audio_seconds: up.asset.duration_sec,
      })
      onSaved(out.asset)
      const sec = Number(up.asset.duration_sec)
      toast.ok(
        Number.isFinite(sec) && sec > 0 && (sec < 5 || sec > 60)
          ? `已保存音频（${Math.round(sec)} 秒）。建议 10–30 秒效果最好，不满意可以点「替换」重新传`
          : '已保存音频，出片时会用这段当这个角色的声音',
      )
    } catch (e) {
      toast.err(errText('上传音频', e))
    } finally {
      setBusy(false)
      if (audioUpload.current) audioUpload.current.value = ''
    }
  }

  async function removeAudio() {
    const yes = await ask.confirm({
      title: `移除「${asset.name}」上传的声音？`,
      body: voice
        ? `移除后出片改用音色库里的「${voice.name}」。音频文件本身还在素材库里，之后可以重新传。`
        : '移除后这个角色就没有声音参考了，可以再上传一段或者从音色库里选一个。',
      okText: '移除',
      danger: true,
    })
    if (!yes) return
    setBusy(true)
    try {
      /* 后端没有单独的「清音频」接口：传空地址就是清掉（后端那边会补成真正置空，见打磨13报告） */
      const out = await patch<{ asset: ProjectAsset }>(`/projects/${projectId}/assets/${asset.id}`, {
        audio_url: '',
        audio_seconds: null,
      })
      onSaved(out.asset)
      toast.ok('已移除上传的声音')
    } catch (e) {
      toast.err(errText('移除声音', e))
    } finally {
      setBusy(false)
    }
  }

  async function removeAsset() {
    const yes = await ask.confirm({
      title: `删除${kindLabel}「${asset.name}」？`,
      body: '图片、提示词和绑定的声音会一起删掉；已经出好的视频不受影响。',
      okText: '删除',
      danger: true,
    })
    if (!yes) return
    setBusy(true)
    try {
      await del(`/projects/${projectId}/assets/${asset.id}`)
      toast.ok(`已删除${kindLabel}`)
      onDeleted(asset.id)
    } catch (e) {
      toast.err(errText('删除', e))
      setBusy(false)
    }
  }

  const ownVoiceBlock = (
    <section className="sh-own-voice" aria-label="用自己的声音">
      <div className="sh-own-voice-head">
        <b>用自己的声音</b>
        <span className={`sh-own-voice-state${uploadUrl ? ' ok' : ''}`}>{uploadUrl ? '已上传' : '还没上传'}</span>
      </div>
      {uploadUrl ? (
        <>
          <audio className="sh-own-voice-player" controls preload="metadata" src={mediaUrl(uploadUrl)} />
          <div className="sh-own-voice-note">
            角色默认使用这段声音。
            {secText(asset.audio_seconds) ? `（${secText(asset.audio_seconds)}）` : ''}
          </div>
          {voice ? (
            <div className="sh-own-voice-warn">移除上传的录音后，角色默认使用「{voice.name}」。</div>
          ) : null}
          <div className="sh-own-voice-actions">
            <button type="button" className="sf-btn" disabled={busy} onClick={() => audioUpload.current?.click()}>
              {busy ? '处理中…' : '替换'}
            </button>
            <button type="button" className="sf-btn" disabled={busy} onClick={() => void removeAudio()}>
              移除
            </button>
          </div>
        </>
      ) : (
        <div className="sh-own-voice-actions">
          <button type="button" className="sf-btn primary" disabled={busy} onClick={() => audioUpload.current?.click()}>
            {busy ? '上传中…' : '上传一段我的声音'}
          </button>
        </div>
      )}
      <ul className="sh-own-voice-rules">
        <li>格式 mp3 / wav / m4a / aac / ogg，{OWN_VOICE_MAX_MB}MB 以内</li>
        <li>建议 10–30 秒，只有一个人说话，没有背景音乐</li>
        <li>只上传你自己录的、或者本人同意使用的声音</li>
      </ul>
      <div className="sh-own-voice-or">{uploadUrl ? '也可以在下面选一个音色库的声音备用' : '或者在下面选一个音色库里的声音'}</div>
    </section>
  )

  const eps = (asset.episode_indexes || []).filter((n) => Number.isFinite(n))
  const canGenerate = !busy && !working && original !== null && !!prompt.trim()
  /* 文本框和高亮层共用一套：侧栏里一个，「放大编辑」弹窗里一个 */
  const renderEditor = (big: boolean) => {
    const layer = big ? hlBigRef : hlRef
    return (
      <div className={`sh-side-editor${big ? ' big' : ''}`}>
        <div className="sh-side-hl" ref={layer} aria-hidden="true">
          {highlightLabels(prompt)}
          {'\n'}
        </div>
        <textarea
          className="sh-side-prompt"
          aria-label="素材提示词"
          value={prompt}
          maxLength={16000}
          autoFocus={big}
          disabled={busy || working || original === null}
          onChange={(e) => setPrompt(e.target.value)}
          onScroll={(e) => {
            if (layer.current) layer.current.scrollTop = e.currentTarget.scrollTop
          }}
          onBlur={() => void persistPrompt().catch((e) => toast.err(errText('保存提示词', e)))}
          onKeyDown={(e) => {
            /* Ctrl / ⌘ + Enter 直接生成；中文输入法选词时的回车不算 */
            if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey) || e.nativeEvent.isComposing) return
            e.preventDefault()
            if (canGenerate) {
              setBigEdit(false)
              void generate()
            }
          }}
          placeholder={promptError ? '暂时无法读取提示词，请重试' : original === null ? '正在加载生图提示词…' : '写下这个素材的外观、服装、材质和风格要求…'}
        />
      </div>
    )
  }
  return (
    <div className="sh-side">
      <div
        className={`sh-side-media${asset.image_url ? '' : ' empty'}${dragOver ? ' drag' : ''}`}
        style={asset.image_url && imgRatio ? ({ '--sh-img-ar': String(imgRatio) } as CSSProperties) : undefined}
        onDragOver={(e) => {
          if (!dragHasFiles(e) || busy || working) return
          e.preventDefault()
          setDragOver(true)
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false)
        }}
        onDrop={(e) => {
          setDragOver(false)
          if (!dragHasFiles(e)) return
          e.preventDefault()
          const file = Array.from(e.dataTransfer.files).find((f) => f.type.startsWith('image/'))
          if (!file) {
            toast.err('只能拖入图片文件（jpg / png / webp）')
            return
          }
          if (!busy && !working) void uploadImage(file)
        }}
      >
        {asset.image_url ? (
          <button type="button" className="sh-side-img" onClick={() => setZoom(true)} aria-label="放大图片">
            <img
              src={mediaUrl(asset.image_url)}
              alt={asset.name}
              onLoad={(e) => {
                const { naturalWidth: w, naturalHeight: h } = e.currentTarget
                if (w > 0 && h > 0) setImgRatio(w / h)
              }}
            />
          </button>
        ) : (
          <div className="sh-side-noimg">
            <span className="ic">{working ? <span className="sf-spin" /> : <IconImage size={22} />}</span>
            <div className="t">{working ? '正在生成形象图…' : `还没有${kindLabel}形象图`}</div>
            <div className="s">{working ? '完成后会自动显示在这里' : '没有图也可以：出片时靠下方文字描述锁定外观。想要参考图，可生成、上传或拖入图片'}</div>
            {!working ? (
              <div className="acts">
                <button type="button" className="pri" disabled={!canGenerate} onClick={() => void generate()}
                  title={canGenerate && localSheet ? '本地生成角色三视图与近景' : canGenerate ? '按提示词生成一张形象图（会调用出图模型，花一次出图的钱）' : !prompt.trim() ? '先写好提示词再生成' : original === null ? '提示词还在加载，稍等' : '正在处理上一步，稍等'}>
                  <IconSpark size={13} />
                  生成形象图
                </button>
                <button type="button" disabled={busy} onClick={() => upload.current?.click()}>
                  <IconUpload size={13} />
                  上传图片
                </button>
              </div>
            ) : null}
            {/* 打磨17：灰按钮的悬停提示很多浏览器不显示，「生成形象图」点不了的原因直接写出来 */}
            {!working && !canGenerate ? (
              <div className="s" style={{ color: '#f5b041' }}>
                {!prompt.trim() ? '「生成形象图」灰着：先在下方写好提示词' : original === null ? '「生成形象图」灰着：提示词还在加载，稍等' : '「生成形象图」灰着：正在处理上一步，稍等'}
              </div>
            ) : null}
          </div>
        )}
        {staleReason && !working ? (
          <button
            type="button"
            className="sh-side-stale"
            disabled={busy}
            title={`${staleReason.text}。点这里按当前提示词重新生成（会先确认）。`}
            onClick={() => void generate()}
          >
            {staleReason.short}
          </button>
        ) : null}
        {voiceSrc?.url ? <VoicePlayButton url={voiceSrc.url} label={voiceSrc.label} size="md" className="sh-side-vplay" /> : null}
        {dragOver ? <div className="sh-side-drop">松手替换{kindLabel}形象图</div> : null}
        <div className="sh-side-acts">
          <button
            type="button"
            title={asset.image_url ? '下载图片' : '还没有图片，暂不能下载'}
            disabled={!asset.image_url}
            onClick={() => asset.image_url && void downloadFile(asset.image_url, `${asset.name}.png`)}
          >
            <IconDownload size={14} />
          </button>
          <button type="button" title={asset.image_url ? '清空图片（名称和提示词保留）' : '还没有图片，无需清空'} disabled={!asset.image_url || busy || working} onClick={() => void clearImage()}>
            <IconTrash size={14} />
          </button>
          <span className="gap" />
          <button
            type="button"
            ref={moreBtnRef}
            className={`sh-side-more-btn${moreOpen ? ' on' : ''}`}
            title="更多：改名、音色、音频、删除"
            aria-label="更多操作"
            aria-haspopup="menu"
            aria-expanded={moreOpen}
            onClick={() => setMoreOpen(!moreOpen)}
          >
            ⋯
          </button>
          <button type="button" title="上传图片" disabled={busy || working} onClick={() => upload.current?.click()}>
            <IconUpload size={14} />
          </button>
        </div>
        <input
          ref={upload}
          type="file"
          accept="image/*"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0]
            if (f) void uploadImage(f)
          }}
        />
        <input
          ref={audioUpload}
          type="file"
          accept=".mp3,.wav,.m4a,.aac,.ogg,audio/mpeg,audio/wav,audio/x-wav,audio/mp4,audio/aac,audio/ogg"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0]
            if (f) void uploadAudio(f)
          }}
        />
        {moreAt ? createPortal(
          <div
            ref={moreMenuRef}
            className="sf-canvas-context-menu sh-side-more-menu"
            role="menu"
            aria-label={`${kindLabel}操作`}
            style={{ left: moreAt.left, top: moreAt.top }}
          >
            <button type="button" role="menuitem" disabled={busy} onClick={() => { setMoreOpen(false); setRenaming(true) }}>
              <IconEdit size={14} />
              <span className="sf-context-label">改名</span>
            </button>
            {isCharacter ? (
              <button type="button" role="menuitem" disabled={busy} onClick={() => { setMoreOpen(false); setVoiceOpen(true) }}>
                <IconVolume size={14} />
                <span className="sf-context-label">{asset.voice_key ? '更换音色' : '选择音色'}</span>
              </button>
            ) : null}
            {isCharacter && asset.voice_key ? (
              <button type="button" role="menuitem" disabled={busy} onClick={() => { setMoreOpen(false); void unbindVoice() }}>
                <IconVolumeOff size={14} />
                <span className="sf-context-label">解除音色绑定</span>
              </button>
            ) : null}
            <button type="button" role="menuitem" disabled={busy || working} onClick={() => { setMoreOpen(false); audioUpload.current?.click() }}>
              <IconUpload size={14} />
              <span className="sf-context-label">{uploadUrl ? '替换音频' : '上传音频'}</span>
            </button>
            <button type="button" role="menuitem" className="is-danger" disabled={busy || working} onClick={() => { setMoreOpen(false); void removeAsset() }}>
              <IconTrash size={14} />
              <span className="sf-context-label">删除{kindLabel}</span>
            </button>
          </div>,
          document.body,
        ) : null}
      </div>

      {/* 11-27：多套形象（两套以上才显示）。上传 / 生成的新图会自动成为新的一套并设为当前 */}
      {(asset.looks?.length || 0) > 1 ? (
        <div className="sh-side-looks" role="group" aria-label={`${kindLabel}形象`}>
          <div className="sh-side-looks-head">
            <b>形象</b>
            <span>
              {Math.max(0, (asset.looks || []).findIndex((l) => l.url === asset.image_url) + 1)}/{asset.looks?.length}
            </span>
            <span className="tip">{(asset.look_plans?.length || 0) > 1 ? '片段按形象规划自动选' : '出片只用当前形象'}</span>
          </div>
          <div className="sh-side-looks-row">
            {(asset.looks || []).map((look, i) => {
              const isCurrent = look.url === asset.image_url
              const rest = (asset.looks?.length || 1) - 1
              return (
                <div key={look.id} className={`sh-look${isCurrent ? ' on' : ''}`}>
                  <button
                    type="button"
                    className="sh-look-img"
                    title={`${look.label || `第 ${i + 1} 套`}${isCurrent ? '（当前）' : ''} · 点击放大`}
                    onClick={() => setLookZoom(look.url)}
                  >
                    <img src={mediaUrl(look.url)} alt={look.label || `${asset.name} 第 ${i + 1} 套`} loading="lazy" />
                    {isCurrent ? <span className="cur">当前</span> : null}
                  </button>
                  <button type="button" className="sh-look-name" disabled={busy || working} title="改名" onClick={() => void renameLook(look)}>
                    {look.label || `第 ${i + 1} 套`}
                  </button>
                  <div className="sh-look-acts">
                    {!isCurrent ? (
                      <button type="button" disabled={busy || working} title="出片改用这套形象" onClick={() => void applyLook(look)}>
                        设为当前
                      </button>
                    ) : null}
                    <button type="button" className="del" disabled={busy || working} title="删除这套形象" onClick={() => void deleteLook(look, isCurrent, rest)}>
                      <IconTrash size={12} />
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      ) : null}

      {isCharacter ? (
        <AssetLookPlans projectId={projectId} asset={asset} disabled={busy || working} imageModel={imageModel} voices={voices} onSaved={onSaved} />
      ) : null}

      <div className="sh-side-head">
        <div className="sh-side-name">
          {renaming ? (
            <input
              className="n sh-side-rename-input"
              defaultValue={asset.name}
              maxLength={60}
              autoFocus
              aria-label={`${kindLabel}名称`}
              onFocus={(e) => e.currentTarget.select()}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return
                if (e.key === 'Enter') {
                  e.preventDefault()
                  e.currentTarget.blur()
                } else if (e.key === 'Escape') {
                  e.preventDefault()
                  e.stopPropagation()
                  renameCancel.current = true
                  e.currentTarget.blur()
                }
              }}
              onBlur={(e) => {
                if (renameCancel.current) {
                  renameCancel.current = false
                  setRenaming(false)
                  return
                }
                renameWrite.current = rename(e.currentTarget.value).finally(() => { renameWrite.current = null })
              }}
            />
          ) : (
            <button type="button" className="n sh-side-rename" title="点击改名" disabled={busy} onClick={() => setRenaming(true)}>
              {asset.name}
            </button>
          )}
          <div className="s">
            {role || kindLabel}
            {eps.length ? ` · 第${eps.join('、')}集` : ''}
          </div>
        </div>
        <div className="sh-side-refs">
          {isCharacter ? (
            <button
              type="button"
              className={`sh-ref-pill voice${voiceSrc ? ' bound' : ''}`}
              onClick={() => setVoiceOpen(true)}
              title={voiceSrc ? `角色默认声音：${voiceSrc.label}` : '上传参考录音或选择音色'}
            >
              ♪ 声音参考
            </button>
          ) : null}
        </div>
      </div>

      <div className="sh-side-alias">
        <label htmlFor={`sh-alias-${asset.id}`}>别名</label>
        <input
          id={`sh-alias-${asset.id}`}
          className="sh-side-alias-input"
          value={aliasText}
          maxLength={160}
          disabled={aliasBusy}
          placeholder={isCharacter ? '剧本里的其他叫法，用顿号分隔，例：店主、周老板' : '剧本里的其他叫法，例：后间'}
          title="写英文稿和绑定参考图时，剧本里出现这些叫法也认成这个素材。「少年」「姑娘」这类泛称不要填。"
          onChange={(e) => setAliasText(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (e.key === 'Enter') {
              e.preventDefault()
              e.currentTarget.blur()
            } else if (e.key === 'Escape') {
              e.preventDefault()
              e.stopPropagation()
              setAliasText(aliasJoined)
            }
          }}
          onBlur={() => void saveAliases(splitAliases(aliasText))}
        />
        {isCharacter ? (
          <button
            type="button"
            className="sh-side-alias-bio"
            disabled={aliasBusy}
            title="从剧本分析写的人物小传里找「又称 / 人称 / 外号 / 叫他『…』」这类叫法（不调用模型）"
            onClick={() => void aliasesFromBio()}
          >
            从小传找
          </button>
        ) : null}
      </div>
      {renderEditor(false)}
      <div className={`sh-side-save${saveState === 'error' ? ' err' : ''}`} aria-live="polite">
        <span className="st">
          {original === null
            ? ''
            : saveState === 'saving'
              ? '保存中…'
              : saveState === 'error'
                ? '保存失败，继续编辑会自动重试'
                : prompt !== original
                  ? '有改动，停笔后自动保存'
                  : saveState === 'saved'
                    ? '已自动保存'
                    : asset.prompt_customized ? '自定义提示词' : '自动保存 · Ctrl+Enter 生成'}
        </span>
        {promptError ? (
          <button type="button" className="retry" onClick={() => setPromptRetry(n => n + 1)}>
            重新加载提示词
          </button>
        ) : saveState === 'error' ? (
          <button type="button" className="retry" onClick={() => void persistPrompt().catch((e) => toast.err(errText('保存提示词', e)))}>
            重试
          </button>
        ) : null}
        <span className="sf-grow" />
        {asset.prompt_customized && saveState !== 'error' && (
          <ResetAssetPrompt disabled={busy || working || original === null || saveState === 'saving'}
            onReset={() => void restorePrompt()} />
        )}
        {prompt ? <span className="len">{prompt.length} 字</span> : null}
        <button type="button" className="expand" disabled={original === null} onClick={() => setBigEdit(true)} title="在大窗口里编辑提示词">
          <IconExpand size={12} />
          展开
        </button>
      </div>

      <div className="sh-side-foot" ref={popRef}>
        <div className="sh-pill sh-pill-model">
          <ModelPicker
            scene="image_generation"
            value={imageModel}
            onChange={onImageModel}
            onSelectedLabel={name => onImageLabel?.({ model: imageModel, name })}
            autoDefault="scene"
            preserveUnavailable
            includeComfyWorkflows
            dark
            menuWidth={280}
          />
        </div>
        <button
          ref={qualityBtnRef}
          type="button"
          className={`sh-side-chip${pop === 'quality' ? ' on' : ''}`}
          onClick={() => {
            if (pop === 'quality') { setPop(null); return }
            setPopBox(positionPop('quality'))
            setPop('quality')
          }}
          title={curPx ? `画质与比例（实际出图 ${curPx}）` : '画质与比例'}
        >
          <span className="sh-ratio-ic sq" />
          {sizeByModel ? `${genPref.ratio || '自适应'} ${SIZE_BY_MODEL_LABEL}` : `${genPref.ratio || '自适应'} · ${genPref.size}${curPx ? ` · ${curPx}` : ''}`}
        </button>
        <span className="sf-grow" />
        {presetList.length ? (
          <button
            ref={presetBtnRef}
            type="button"
            className={`sh-side-chip boxed${pop === 'preset' ? ' on' : ''}`}
            onClick={() => {
              if (pop === 'preset') { setPop(null); return }
              setPopBox(positionPop('preset'))
              setPop('preset')
            }}
            disabled={original === null || busy || working}
            title="构图预设：在提示词开头加一行构图要求"
          >
            预设：{currentPreset?.label || '无'}
            <svg viewBox="0 0 12 12" width="10" height="10" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
              <path d={pop === 'preset' ? 'M3 7.5 6 4.5 9 7.5' : 'M3 4.5 6 7.5 9 4.5'} />
            </svg>
          </button>
        ) : null}
        <button
          type="button"
          className="sh-side-gen"
          disabled={busy || working || original === null || !prompt.trim()}
          title={working ? '正在生成，完成后自动显示' : !prompt.trim() ? '先写好提示词再生成' : original === null ? '提示词还在加载，稍等' : busy ? '正在处理上一步，稍等' : localSheet ? '本地生成角色三视图与近景（Ctrl+Enter）' : '按当前提示词生成（Ctrl+Enter；会调用出图模型，花一次出图的钱）'}
          onClick={() => void generate()}
        >
          {working ? '生成中…' : '生成素材图'}
        </button>

        {pop === 'quality' && popBox ? createPortal(
          <div
            ref={popBoxRef}
            className="sh-side-pop sh-quality-pop"
            role="dialog"
            aria-label="画质与比例"
            style={{
              position: 'fixed', left: popBox.left, right: 'auto', width: popBox.width,
              maxHeight: popBox.maxHeight, overflowY: 'auto', zIndex: 90,
              ...(popBox.top !== undefined ? { top: popBox.top, bottom: 'auto' } : { bottom: popBox.bottom, top: 'auto' }),
            }}
          >
            <div className="sh-pop-t">画质</div>
            {sizeByModel ? (
              <div className="sh-pop-note sh-size-auto">{sizePx?.note || SIZE_BY_MODEL_HINT}</div>
            ) : (
              <>
                <div className="sh-pop-seg">
                  {QUALITIES.map((q) => (
                    <button key={q} type="button" className={genPref.size === q ? 'on' : ''}
                      title={localSheet ? undefined : tierTitle(sizePx, q, genPref.ratio) || undefined}
                      onClick={() => localSheet ? setSheetSize(q) : setGenPref((p) => ({ ...p, size: q }))}>{q}</button>
                  ))}
                </div>
                {curPx ? <div className="sh-pop-note">{genPref.size} · {genPref.ratio} 实际出图 {curPx}</div> : null}
              </>
            )}
            {localSheet ? (
              <div className="sh-pop-note">文生图 · 16:9 近景＋三视图。沿用项目风格提示词，不接收参考图。4K 使用原生 2K 分块重绘及固定区域面部细化。</div>
            ) : <>
            <div className="sh-pop-t">比例</div>
            <div className="sh-ratio-wrap">
              <button type="button" className={`sh-ratio-auto${!genPref.ratio ? ' on' : ''}`}
                onClick={() => setGenPref((p) => ({ ...p, ratio: '' }))}
                title="角色三视图横屏，场景和道具方形">
                <span className="sh-ratio-ic sq big" />
                自适应
              </button>
              <div className="sh-ratio-grid">
                {RATIO_GRID.map((r) => (
                  <button key={r} type="button" className={genPref.ratio === r ? 'on' : ''}
                    onClick={() => setGenPref((p) => ({ ...p, ratio: r }))}>
                    <RatioIcon r={r} />
                    <span>{r}</span>
                  </button>
                ))}
              </div>
            </div>
            {!sizeByModel && <div className="sh-pop-note">画质越高出图越慢；部分图片模型不支持 4K 或极端比例，会自动回退。</div>}
            </>}
          </div>,
          document.body,
        ) : null}

        {pop === 'preset' && popBox ? createPortal(
          <div
            ref={popBoxRef}
            className="sh-side-pop sh-preset-pop"
            role="dialog"
            aria-label="构图预设"
            style={{
              position: 'fixed', left: popBox.left, right: 'auto', width: popBox.width,
              maxHeight: popBox.maxHeight, overflowY: 'auto', zIndex: 90,
              ...(popBox.top !== undefined ? { top: popBox.top, bottom: 'auto' } : { bottom: popBox.bottom, top: 'auto' }),
            }}
          >
            <div className="sh-pop-t">{isCharacter ? '人设参考' : asset.kind === 'scene' ? '场景参考' : '道具参考'}</div>
            <button type="button" className={`sh-preset-none${!currentPreset ? ' on' : ''}`} onClick={() => choosePreset(null)}>无</button>
            <div className="sh-preset-grid">
              {presetList.map((p) => (
                <button key={p.key} type="button" className={`sh-preset${currentPreset?.key === p.key ? ' on' : ''}`}
                  onClick={() => choosePreset(p)} title={p.line}>
                  <span className="fig"><PresetFigure kind={p.figure} /><i>构图示意</i></span>
                  <span className="lb">{p.label}</span>
                </button>
              ))}
            </div>
            <label className="sh-preset-sync">
              <input type="checkbox" checked={presetSync} onChange={(e) => togglePresetSync(e.target.checked)} />
              <span>同时应用到本项目全部{kindLabel}</span>
            </label>
            <div className="sh-pop-note">预设只改提示词第一行，其余内容保持不变；生成前可以继续手改。</div>
          </div>,
          document.body,
        ) : null}
      </div>

      <Modal
        open={bigEdit}
        title={`编辑提示词 · ${asset.name}`}
        width={920}
        onClose={() => {
          setBigEdit(false)
          void persistPrompt().catch((e) => toast.err(errText('保存提示词', e)))
        }}
        footer={
          <>
            <span className="sf-small sf-muted">{prompt.length} 字 · 关闭时自动保存 · Ctrl+Enter 直接生成</span>
            <span className="sf-grow" />
            <button type="button" className="sf-btn primary" onClick={() => setBigEdit(false)}>完成</button>
          </>
        }
      >
        {renderEditor(true)}
      </Modal>
      <VoicePickerModal
        open={voiceOpen}
        voices={voices}
        groups={voiceGroups}
        value={asset.voice_key || ''}
        onClose={() => setVoiceOpen(false)}
        busy={busy}
        onConfirm={bindVoice}
        top={isCharacter ? ownVoiceBlock : undefined}
      />
      <Lightbox open={zoom} src={mediaUrl(asset.image_url)} kind="image" title={asset.name} onClose={() => setZoom(false)} />
      <Lightbox open={!!lookZoom} src={mediaUrl(lookZoom)} kind="image" title={asset.name} onClose={() => setLookZoom(null)} />
    </div>
  )
}

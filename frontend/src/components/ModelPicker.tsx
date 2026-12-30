import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import type { ChipOption } from './ChipSelect'
import { IconCheck, IconChevron } from './Icons'
import { openSettings, REFRESH_MODELS_EVENT } from '../lib/settingsEvents'
import { get } from '../lib/api'
import { isChenyuT8 } from '../lib/chenyuT8'
import { isPersonalModel } from '../lib/modelSizePolicy'
import { useToast } from '../lib/store'
import type { ModelItem, ModelsOut } from '../lib/types'
import { placeFloating, placeSide, samePlacement, type FloatingPlacement } from '../lib/floatingPlacement'
import '../styles/model-picker.css'

type ComfyWorkflow = {
  id: string
  name: string
  output_type: string
  prompt_profile?: string | null
  field_map?: Record<string, unknown>
  detected_fields?: Record<string, unknown>
}

const COMFY_WORKFLOW_VALUE_PREFIX = '__comfy_workflow__:'
const COMFY_VENDOR = '__comfy'
const EXTRA_VENDOR = '__extra'
const LEVEL1_WIDTH = 260
const SEARCH_THRESHOLD = 8
const RECENT_LIMIT = 3

/* ---------------- G1：存着的模型不能用了 → 照旧换成默认，但弹一条提示 ---------------- */

const SCENE_WORD: Record<string, string> = {
  text_generation: '文本',
  image_generation: '图像',
  video_generation: '视频',
  audio_generation: '配音',
}

/* 同一个模型在一次会话里只提示一次：内存里记一份（同页多个选择器共用），
   sessionStorage 再记一份（刷新页面、热更新后不再重复弹；关掉标签页就清了） */
const REPLACED_NOTICE_KEY = 'sf.modelPicker.replacedNotice'
const replacedNoticed = new Set<string>()
function noticeOnce(key: string): boolean {
  if (replacedNoticed.has(key)) return false
  try {
    const raw: unknown = JSON.parse(sessionStorage.getItem(REPLACED_NOTICE_KEY) || '[]')
    if (Array.isArray(raw) && raw.includes(key)) {
      replacedNoticed.add(key)
      return false
    }
  } catch {
    /* 读不到就只靠内存记 */
  }
  replacedNoticed.add(key)
  try {
    sessionStorage.setItem(REPLACED_NOTICE_KEY, JSON.stringify([...replacedNoticed].slice(-60)))
  } catch {
    /* 隐私模式等写不进去就算了，内存里的记录照样防止循环弹 */
  }
  return true
}

/** 拿提示条接口；单独渲染（测试、没包 ToastProvider 的页面）时返回 null，不报错 */
function useOptionalToast(): ReturnType<typeof useToast> | null {
  try {
    return useToast()
  } catch {
    return null
  }
}

const isUsableModel = (m: ModelItem) => !unavailableReason(m)
const canAutoPick = (m: ModelItem) => !isPersonalModel(m.model_str) && isUsableModel(m)

function usableDefaultOf(models: ModelItem[]) {
  return models.find((m) => m.is_winner && canAutoPick(m)) ||
    models.find((m) => m.is_default && canAutoPick(m)) ||
    models.find(canAutoPick)
}

/** 后端 /models/available 额外下发的渠道状态（types.ts 不归本组件维护，这里本地扩一下） */
type AvailModel = ModelItem & { available?: boolean; unavailable_reason?: string | null }

/** 不能用的原因：渠道没配 Key →「未配置」；停用 →「渠道已停用」；其余门控 →「不可用」。能用返回空串。 */
function unavailableReason(m: ModelItem): string {
  const a = m as AvailModel
  if (a.available === false) return a.unavailable_reason || '未配置'
  if (m.access?.allowed === false) return '不可用'
  return ''
}

function reasonHint(reason: string): string {
  if (reason === '请先登录 Gemini') return '到「模型服务 → Gemini 内置」中登录 Google 账号'
  if (reason === '未配置') return '这个渠道还没填 API Key，到「管理模型服务」里配置后就能用'
  if (reason === '渠道已停用') return '这个渠道已停用，到「管理模型服务」里启用后就能用'
  return reason ? '当前不可用' : ''
}

/**
 * 上游模型 id 直接当展示名时（`doubao-seedance-1-0-pro-250528`），下拉里又长又难认，
 * 跟旁边的「Seedance 2.5」摆一起像是两套东西。这里只在**展示层**美化一下：
 * 去掉厂商前缀和日期尾巴，`1-0` 变 `1.0`。认不出来的名字原样返回，不硬猜。
 */
function prettyName(name: string): string {
  if (!/^[a-z0-9]+(?:-[a-z0-9.]+)*$/i.test(name)) return name
  const dated = /-\d{6}$/.test(name)
  const body = dated ? name.replace(/^[a-z]+-/, '').replace(/-\d{6}$/, '') : name
  return body
    .split('-')
    .map((w) => (/^\d+(?:\.\d+)?$/.test(w) ? w : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(' ')
    .replace(/\b(\d+) (\d+)\b/g, '$1.$2')
}

/* 视频提示词格式：和后端 video_prompt_profiles 同一口径（显式 prompt_profile 优先，否则按协议 / 模型名推断） */
const PROMPT_FORMAT_LABELS: Record<string, string> = {
  h3: 'MiniMax H3', seedance: 'Seedance', agnes: 'Agnes', muse: 'Muse', generic: '通用格式',
}

function modelPromptFormat(m: ModelItem): string {
  const caps = (m.capabilities || {}) as Record<string, unknown>
  const explicit = String(caps.prompt_profile || '').trim().toLowerCase()
  const protocol = String(caps.video_protocol || '').trim().toLowerCase()
  if (explicit === 'generic' && protocol === 'muse2api') return 'muse'
  if (explicit && PROMPT_FORMAT_LABELS[explicit]) return explicit
  const name = `${m.model_name || ''} ${m.model_str || ''}`.toLowerCase()
  if (protocol === 'muse2api') return 'muse'
  if (name.includes('minimax') && name.includes('h3')) return 'h3'
  if (protocol === 'ark') return 'seedance'
  if (protocol === 'openai' || protocol === 'agnes') return 'agnes'
  if (protocol === 'media') return 'h3'
  if (name.includes('seedance')) return 'seedance'
  return 'generic'
}

function estimatedTime(scene: string, model: ModelItem): string {
  /* 后端漏发 capabilities 时按空对象处理，不让整个下拉崩掉 */
  const caps: ModelItem['capabilities'] = model.capabilities || {}
  const raw = caps.estimated_time || caps.eta || caps.generation_time
  if (typeof raw === 'string' && raw.trim()) return raw
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw >= 60 ? `约 ${Math.ceil(raw / 60)} 分钟` : `约 ${Math.round(raw)} 秒`
  }

  const name = `${model.name || ''} ${caps.display_name || ''}`.toLowerCase()
  if (scene.includes('video')) {
    if (/(preview|flash|mini|turbo|lite)/.test(name)) return '约 1–2 分钟'
    if (/(pro|prime|max)/.test(name)) return '约 3–5 分钟'
    return '约 3 分钟'
  }
  /* 11-23 实测：grsai gpt-image 出一张图 56–122 秒，原来写的「约 30 秒」明显偏短 */
  if (scene.includes('image')) {
    if (/(flash|mini|turbo|lite)/.test(name)) return '约 30–60 秒'
    return '约 1–2 分钟'
  }
  if (scene.includes('audio')) return '约 1–2 分钟'
  return '约 30 秒'
}

/* ---------------- 厂商图标：项目里没有现成 logo，统一用首字母色块 ---------------- */

const KNOWN_VENDORS: { test: RegExp; text: string; bg: string }[] = [
  { test: /^(ark|volc|doubao)|火山|方舟|豆包/i, text: '火', bg: 'linear-gradient(135deg,#2f6bff,#22c1ff)' },
  { test: /dashscope|bailian|aliyun|qwen|百炼|阿里|通义/i, text: '阿', bg: 'linear-gradient(135deg,#6b4dff,#b04dff)' },
  /* shuo 渠道不显示品牌字母「S」+ 品牌渐变（界面不出现 SHUO 标识），用通用的中性图标 */
  { test: /shuo/i, text: '✦', bg: '#3f3f4a' },
  { test: /grsai/i, text: 'G', bg: '#3b3b44' },
  { test: /apimart/i, text: 'AM', bg: '#1f6feb' },
  { test: /agnes/i, text: 'AG', bg: '#4b5563' },
  { test: /runninghub|running hub/i, text: 'R', bg: '#16a34a' },
  { test: /openai|gpt/i, text: 'OA', bg: '#10a37f' },
  { test: /gemini|google/i, text: 'G', bg: 'linear-gradient(135deg,#4285f4,#9b72cb)' },
  { test: /claude|anthropic/i, text: 'A', bg: '#c26a3d' },
  { test: /deepseek/i, text: 'D', bg: '#4d6bfe' },
  { test: /kling|可灵|快手/i, text: '可', bg: '#ff7a1a' },
  { test: /minimax|海螺/i, text: 'M', bg: '#e5484d' },
  { test: /acemusic|ace music/i, text: '♪', bg: '#0ea5a4' },
  { test: /^__comfy$|comfy/i, text: 'C', bg: '#7c3aed' },
  { test: /自定义|custom/i, text: '自', bg: '#52525b' },
]
const PALETTE = ['#5b5bd6', '#0e9f6e', '#d97706', '#db2777', '#0891b2', '#7c3aed', '#2563eb', '#65a30d']

function vendorBadge(key: string, name: string): { text: string; bg: string } {
  for (const v of KNOWN_VENDORS) {
    if (v.test.test(key) || v.test.test(name)) return { text: v.text, bg: v.bg }
  }
  const src = (name || key || '?').trim()
  const words = src.split(/[\s\-_·]+/).filter(Boolean)
  let text = src.charAt(0).toUpperCase()
  if (/^[a-z]/i.test(src) && words.length >= 2) text = (words[0][0] + words[1][0]).toUpperCase()
  let h = 0
  for (const ch of key || name) h = (h * 31 + ch.charCodeAt(0)) >>> 0
  return { text, bg: PALETTE[h % PALETTE.length] }
}

function VendorIcon({ vendorKey, name, size = 'md' }: { vendorKey: string; name: string; size?: 'sm' | 'md' | 'lg' }) {
  const b = vendorBadge(vendorKey, name)
  return (
    <span className={`mp-icon${size === 'sm' ? ' is-sm' : size === 'lg' ? ' is-lg' : ''}`} style={{ background: b.bg }} aria-hidden="true">
      {b.text}
    </span>
  )
}

/* ---------------- 最近使用（按用途分别记） ---------------- */

const recentKey = (scene: string) => `sf.modelPicker.recent.${scene}`
function readRecent(scene: string): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(recentKey(scene)) || '[]')
    return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string' && !!v) : []
  } catch {
    return []
  }
}
function pushRecent(scene: string, value: string): string[] {
  const next = [value, ...readRecent(scene).filter((v) => v !== value)].slice(0, 6)
  try {
    localStorage.setItem(recentKey(scene), JSON.stringify(next))
  } catch {
    /* 隐私模式等写不进去就算了 */
  }
  return next
}

/* ---------------- 数据整理 ---------------- */

type Tag = { kind: 'default' | 'rec' | 'fast' | 'lock'; text: string }
type Entry = {
  value: string
  name: string
  /** 悬停提示里给的原始 ID */
  rawId: string
  vendorKey: string
  vendorName: string
  tags: Tag[]
  eta: string
  disabled: boolean
  /** 不能用的原因（「未配置」等），能用时为空 */
  reason: string
  isModel: boolean
}
type Vendor = { key: string; name: string; entries: Entry[] }
type Nav1 =
  | { kind: 'follow' }
  | { kind: 'recent'; entry: Entry }
  | { kind: 'vendor'; vendor: Vendor }
  | { kind: 'hit'; entry: Entry }

function modelTags(m: ModelItem): Tag[] {
  const tags: Tag[] = []
  // 只给**真正兜底**的那条标「默认」：is_winner 与后端 resolve() 同口径
  if (m.is_winner) tags.push({ kind: 'default', text: '默认' })
  const caps = m.capabilities || {}
  const capTags = Array.isArray(caps.tags) ? (caps.tags as unknown[]).map(String) : []
  if (caps.recommended === true || capTags.includes('推荐') || capTags.includes('recommended')) {
    tags.push({ kind: 'rec', text: '推荐' })
  }
  const label = `${m.name} ${caps.display_name || ''} ${m.model_name || ''}`.toLowerCase()
  if (caps.fast === true || capTags.includes('快') || /(flash|turbo|lite|mini|fast)/.test(label)) {
    tags.push({ kind: 'fast', text: '快' })
  }
  const reason = unavailableReason(m)
  if (reason) tags.push({ kind: 'lock', text: reason })
  return tags
}

function SearchBox({
  value,
  onChange,
  inputRef,
  placeholder,
}: {
  value: string
  onChange: (v: string) => void
  inputRef?: RefObject<HTMLInputElement | null>
  placeholder: string
}) {
  return (
    <label className="mp-search">
      <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
        <circle cx="7" cy="7" r="4.6" />
        <path d="m10.5 10.5 3 3" />
      </svg>
      <input
        ref={inputRef}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        aria-label={placeholder}
        spellCheck={false}
      />
    </label>
  )
}

/**
 * 全站通用模型选择器（照 SHUO）：触发按钮 = 厂商图标 + 模型名 + ˅/˄；
 * 浮层挂 body、默认朝上弹；一级列厂商，悬停/点击/→ 展开二级模型列表。
 * 从 /models/available?scene= 拉模型；model_str 形如 `ark:doubao-...`。
 * props 与旧版完全兼容，各页面不用改调用方式。
 */
export default function ModelPicker(props: Parameters<typeof SceneModelPicker>[0]) {
  /* 用途切换时丢弃旧列表和工作流，避免新模型被上一用途的默认值覆盖。 */
  return <SceneModelPicker key={props.scene} {...props} />
}

export type ModelReadiness = 'loading' | 'retry' | 'configure' | 'choose' | 'ready'

function SceneModelPicker({
  scene,
  value: rawValue,
  onChange,
  disabled,
  onSpecs,
  onH3ReferenceWorkflow,
  autoDefault: defaultMode = true,
  preserveUnavailable = false,
  modelFilter,
  emptyLabel = '还没配置模型',
  dark = false,
  extraOptions = [],
  extraWorkflowStatus,
  includeComfyWorkflows = false,
  menuWidth = 300,
  menuMaxHeight = 420,
  onSelectedLabel,
  onReadinessChange,
  onPromptFormat,
}: {
  scene: string
  value: string
  onChange: (modelStr: string) => void
  disabled?: boolean
  onSpecs?: (specs: Record<string, string[] | number[]>) => void
  /** H3 多参考目标。ComfyUI 返回工作流 id，API 返回含渠道的完整 model_str。 */
  onH3ReferenceWorkflow?: (target: string | null) => void
  /**
   * 列表拉回来后，value 为空时是否自动选中默认模型。
   * 默认 true（独立使用时省得父组件自己挑一个；优先用该用途「上次用过」的模型）；
   * false 跟随项目设置，'scene' 跟随模型服务默认并显示实际模型和预设，两者都不写回。
   */
  autoDefault?: boolean | 'scene'
  /** 画布已保存的模型涉及生成费用和素材去向，失效时保留原选择，等用户手动更换。 */
  preserveUnavailable?: boolean
  modelFilter?: (model: ModelItem) => boolean
  emptyLabel?: string
  dark?: boolean
  extraOptions?: ChipOption[]
  extraWorkflowStatus?: 'loading' | 'ready' | 'error'
  includeComfyWorkflows?: boolean
  /** 二级（模型）浮层的宽度参考；一级固定约 260px */
  menuWidth?: number
  /** 二级浮层最大高度参考 */
  menuMaxHeight?: number
  /** 当前选中项的展示名（给外面做「提示词格式 · xxx」这类标签用） */
  onSelectedLabel?: (label: string) => void
  onReadinessChange?: (status: ModelReadiness) => void
  /**
   * 视频场景：回报当前实际生效模型的提示词格式名（如「MiniMax H3」）；空值时按场景默认模型算，
   * 场景里一个能用的都没有时回报空串。同时把触发按钮上的「跟随项目设置」换成实际会用到的模型。
   */
  onPromptFormat?: (format: string) => void
}) {
  /* 调用方偶尔会传 undefined / null（项目配置还没读到），统一当空串，免得 .startsWith 之类崩 */
  const value = typeof rawValue === 'string' ? rawValue : ''
  const autoDefault = defaultMode === true
  const followScene = defaultMode === 'scene'
  const [data, setData] = useState<ModelsOut | null>(null)
  const [comfyWorkflows, setComfyWorkflows] = useState<ComfyWorkflow[]>([])
  const [modelsLoading, setModelsLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [reloadKey, setReloadKey] = useState(0)
  const [internalWorkflowStatus, setWorkflowStatus] = useState<'loading' | 'ready' | 'error'>('ready')
  const workflowStatus = extraWorkflowStatus ?? internalWorkflowStatus
  const [workflowReloadKey, setWorkflowReloadKey] = useState(0)
  const [recent, setRecent] = useState<string[]>(() => readRecent(scene))

  /* ---------- 浮层状态 ---------- */
  const [open, setOpen] = useState(false)
  const [openVendor, setOpenVendor] = useState<string | null>(null)
  const [level, setLevel] = useState<1 | 2>(1)
  const [compact, setCompact] = useState(false)
  const [active1, setActive1] = useState(0)
  const [active2, setActive2] = useState(0)
  const [query, setQuery] = useState('')
  const [query2, setQuery2] = useState('')
  const [p1, setP1] = useState<FloatingPlacement | null>(null)
  const [p2, setP2] = useState<FloatingPlacement | null>(null)

  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const layer1Ref = useRef<HTMLDivElement>(null)
  const layer2Ref = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const hoverTimer = useRef<number | null>(null)

  // 拉模型是异步的，回来时父组件可能已经换了 value（例如项目 config 刚加载完）。
  // 直接读闭包里的 value 会拿到旧值，进而把父组件刚设好的模型覆盖成场景默认值。
  const valueRef = useRef(value)
  useEffect(() => {
    valueRef.current = value
  })

  /* G1：自动换掉不可用的模型时弹提示（提示条接口放 ref 里，不进 effect 依赖） */
  const toast = useOptionalToast()
  const toastRef = useRef(toast)
  toastRef.current = toast
  const noticeReplaced = (oldValue: string, oldName: string, next: ModelItem | null) => {
    if (!noticeOnce(`${scene}|${oldValue}`)) return
    const word = SCENE_WORD[scene] || ''
    const nextName = next ? prettyName(next.name || next.model_name || next.model_str) : ''
    const text = !next
      ? `之前选的${word}模型「${oldName}」已不可用，这里也没有能用的${word}模型，请点「去设置」，在「服务与模型」里配置`
      : autoDefault
        ? `之前选的${word}模型「${oldName}」已不可用，已换成默认「${nextName}」`
        : `之前选的${word}模型「${oldName}」已不可用，已改为跟随项目设置（默认「${nextName}」）`
    toastRef.current?.warn(text, { ms: 9000, action: { label: '去设置', onClick: () => openSettings('models') } })
  }

  useEffect(() => {
    let stop = false
    setModelsLoading(true)
    setLoadError('')
    void (async () => {
      try {
        const out = await get<ModelsOut>('/models/available', { scene })
        if (stop) return
        /* 后端重启中可能回空包、缺字段：没有 model_str 的条目直接丢掉 */
        if (!Array.isArray(out?.models)) throw new Error('模型列表不完整，请重试')
        const list = out.models.filter(
          (model) => !!model && typeof model.model_str === 'string' && (!modelFilter || modelFilter(model)),
        )
        setData({ ...out, models: list })
        const cur = valueRef.current || ''
        /* 自动选中（只管「还没选」的情况）：先用该用途上次选过、现在仍可用的模型（记忆），
           否则跟后端 resolve() 的兜底口径一致 —— (is_default desc, sort_order asc) 跨渠道取一条，即 is_winner。
           已经存着一个值、但它不在列表里 / 不能用了：交给下面那个 effect 统一换成默认并提示（G1），
           这里不再悄悄换，免得同一件事换两次、提示也弹不出来。 */
        if (!cur && autoDefault) {
          const remembered = readRecent(scene)
            .map((v) => list.find((m) => m.model_str === v && canAutoPick(m)))
            .find(Boolean)
          const pick = remembered || usableDefaultOf(list)
          if (pick) onChange(pick.model_str)
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : ''
        if (!stop) setLoadError(/[\u4e00-\u9fa5]/.test(msg) ? msg : '网络异常，请检查后端是否在运行')
      } finally {
        if (!stop) setModelsLoading(false)
      }
    })()
    return () => {
      stop = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scene, reloadKey])

  useEffect(() => {
    if (scene !== 'text_generation' && scene !== 'image_generation') return
    const refresh = () => setReloadKey(k => k + 1)
    window.addEventListener(REFRESH_MODELS_EVENT, refresh)
    return () => window.removeEventListener(REFRESH_MODELS_EVENT, refresh)
  }, [scene])

  useEffect(() => {
    const outputType = scene.includes('video') ? 'video' : scene.includes('image') ? 'image' : ''
    if (!includeComfyWorkflows || !outputType) {
      setComfyWorkflows([])
      setWorkflowStatus('ready')
      return
    }
    let stop = false
    setWorkflowStatus('loading')
    void get<{ items: ComfyWorkflow[] }>('/comfy/workflows')
      .then((out) => {
        if (stop) return
        setComfyWorkflows(out.items.filter((workflow) => workflow.output_type === outputType))
        setWorkflowStatus('ready')
      })
      .catch(() => {
        if (!stop) setWorkflowStatus('error')
      })
    return () => {
      stop = true
    }
  }, [includeComfyWorkflows, scene, workflowReloadKey])

  /* 保存失败回滚到旧值时，避免同一份列表反复触发自动保存。 */
  const lastReplacement = useRef<{ data: ModelsOut; value: string } | null>(null)
  /* 项目里存的模型后来不能用了（已下线、已删除、渠道停用、等级不够）：在值变化后再核一次，
     照旧换成当前默认模型（autoDefault=false 时改成「跟随项目设置」），并弹一条提示带「去设置」（G1）。
     同一个模型一次会话只提示一次；没有任何能用的模型时不乱换，保持原值，由浮层顶部的警告说明。 */
  useEffect(() => {
    if (preserveUnavailable || !data || !value || !data.models.length) return
    // 登录过期时保留用户选择，禁止把原本发给个人模型的内容自动转到其他渠道。
    if (value.startsWith(COMFY_WORKFLOW_VALUE_PREFIX) || value.startsWith('gemini-desktop:') || isPersonalModel(value)) return
    if (extraOptions.some((option) => option.value === value)) return
    const hit = data.models.find((model) => model.model_str === value)
    if (hit && isUsableModel(hit)) return
    const usableDefault = usableDefaultOf(data.models)
    if (hit && !usableDefault) return
    if (lastReplacement.current?.data === data && lastReplacement.current.value === value) return
    lastReplacement.current = { data, value }
    const oldName = hit
      ? prettyName(hit.name || hit.model_name || value)
      : prettyName(value.split(':').pop() || value)
    /* autoDefault=false 时空值就是「跟随项目默认」，清空即可；否则换成当前默认模型 */
    noticeReplaced(value, oldName, usableDefault ?? null)
    if (usableDefault) onChange(autoDefault ? usableDefault.model_str : '')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, value, autoDefault, preserveUnavailable])

  const sceneDefault = followScene && data ? usableDefaultOf(data.models) : undefined
  useEffect(() => {
    if (data) {
      const selected = value ? data.models.find((model) => model.model_str === value) : sceneDefault
      onSpecs?.(selected?.specs || {})
    }
  }, [data, onSpecs, value, sceneDefault])

  /* ---------- 整理成「厂商 → 模型」 ---------- */
  const models = data?.models
  const vendors = useMemo<Vendor[]>(() => {
    const map = new Map<string, Vendor>()
    const add = (v: Vendor['key'], name: string, entry: Entry) => {
      let g = map.get(v)
      if (!g) {
        g = { key: v, name, entries: [] }
        map.set(v, g)
      }
      if (!g.entries.some((e) => e.value === entry.value)) g.entries.push(entry)
    }
    for (const m of models || []) {
      const key = m.provider_key || m.provider || 'other'
      const name = m.provider || m.provider_key || '其它渠道'
      const locked = !isUsableModel(m)
      add(key, name, {
        value: m.model_str,
        name: prettyName(m.name || m.model_name || m.model_str),
        rawId: m.model_name && m.model_name !== m.name ? `${m.model_str}（上游：${m.model_name}）` : m.model_str,
        vendorKey: key,
        vendorName: name,
        tags: modelTags(m),
        eta: locked ? '' : estimatedTime(scene, m),
        disabled: locked,
        reason: unavailableReason(m),
        isModel: true,
      })
    }
    const extras: ChipOption[] = [
      ...extraOptions,
      ...comfyWorkflows.map((workflow) => ({
        value: `${COMFY_WORKFLOW_VALUE_PREFIX}${workflow.id}`,
        label: `${workflow.name} · ComfyUI`,
        displayLabel: workflow.name,
        meta: workflow.output_type === 'video' ? 'ComfyUI 视频' : 'ComfyUI 图片',
      })),
    ]
    for (const o of extras) {
      const comfy = o.value.startsWith(COMFY_WORKFLOW_VALUE_PREFIX)
      const key = comfy ? COMFY_VENDOR : EXTRA_VENDOR
      add(key, comfy ? 'ComfyUI 工作流' : '其他', {
        value: o.value,
        name: o.displayLabel || o.label,
        rawId: o.label,
        vendorKey: key,
        vendorName: comfy ? 'ComfyUI 工作流' : '其他',
        tags: [],
        eta: o.meta || '',
        disabled: !!o.disabled,
        reason: '',
        isModel: false,
      })
    }
    /* 能用的排前面：厂商按「有没有能用的模型」排，厂商内模型也一样（稳定排序，原顺序不乱） */
    const usableFirst = (a: Entry, b: Entry) => Number(a.disabled) - Number(b.disabled)
    return [...map.values()]
      .filter((v) => v.entries.length > 0)
      .map((v) => ({ ...v, entries: [...v.entries].sort(usableFirst) }))
      .sort((a, b) => Number(a.entries.every((e) => e.disabled)) - Number(b.entries.every((e) => e.disabled)))
  }, [models, extraOptions, comfyWorkflows, scene])

  const allEntries = useMemo(() => vendors.flatMap((v) => v.entries), [vendors])
  const current = allEntries.find((e) => e.value === value)
  const isFollow = !autoDefault && !value
  const isWorkflow = value.startsWith(COMFY_WORKFLOW_VALUE_PREFIX)
  const loading = !allEntries.length && (modelsLoading || workflowStatus === 'loading')
  const selectionPending = !current && (isWorkflow ? workflowStatus === 'loading' : modelsLoading)
  const selectionError = !current && (isWorkflow ? workflowStatus === 'error' : !!loadError || (!allEntries.length && workflowStatus === 'error'))
  const catalogReady = !modelsLoading && !loadError && workflowStatus === 'ready'
  const unavailable = !!value && !current && !selectionPending && !selectionError
  const unavailableName = isWorkflow
    ? 'ComfyUI 工作流'
    : prettyName(value.split(':').pop() || value)
  const noEntries = catalogReady && allEntries.length === 0
  /* 选中的模型渠道没配 Key / 已停用：触发按钮标橙，浮层顶部给「换成可用的」和「去配置」 */
  const currentBlocked = !loading && !!current && current.isModel && current.disabled
  const usableAlt =
    allEntries.find((e) => e.isModel && !e.disabled && e.tags.some((t) => t.kind === 'default')) ||
    allEntries.find((e) => !e.disabled)
  const noneUsable = catalogReady && allEntries.length > 0 && !usableAlt
  const readiness: ModelReadiness = current && !current.disabled ? 'ready'
    : loading || selectionPending ? 'loading'
    : selectionError ? 'retry'
    : noEntries || noneUsable ? 'configure'
    : isFollow && models?.some(canAutoPick) ? 'ready'
    : 'choose'
  useEffect(() => {
    onReadinessChange?.(readiness)
  }, [onReadinessChange, readiness])

  const recentEntries = useMemo(
    () =>
      recent
        .map((v) => allEntries.find((e) => e.value === v && !e.disabled))
        .filter((e): e is Entry => !!e)
        .slice(0, RECENT_LIMIT),
    [recent, allEntries],
  )
  /* 只有一个模型时「最近使用」没有意义 */
  const showRecent = recentEntries.length > 0 && allEntries.length > 1
  const showSearch = allEntries.length > SEARCH_THRESHOLD
  const q = query.trim().toLowerCase()
  const hits = useMemo(
    () =>
      q
        ? allEntries.filter((e) =>
            `${e.name} ${e.rawId} ${e.vendorName} ${e.tags.map((t) => t.text).join(' ')}`.toLowerCase().includes(q),
          )
        : [],
    [q, allEntries],
  )

  const nav1 = useMemo<Nav1[]>(() => {
    if (q) return hits.map((entry) => ({ kind: 'hit' as const, entry }))
    const items: Nav1[] = []
    if (!autoDefault && !modelsLoading && !loadError) items.push({ kind: 'follow' })
    if (showRecent) recentEntries.forEach((entry) => items.push({ kind: 'recent', entry }))
    vendors.forEach((vendor) => items.push({ kind: 'vendor', vendor }))
    return items
  }, [q, hits, autoDefault, modelsLoading, loadError, showRecent, recentEntries, vendors])

  const subVendor = !q && openVendor ? vendors.find((v) => v.key === openVendor) || null : null
  const compactSub = compact && level === 2 && !!subVendor
  const q2 = query2.trim().toLowerCase()
  const subEntries = useMemo(
    () =>
      subVendor
        ? subVendor.entries.filter(
            (e) => !q2 || `${e.name} ${e.rawId} ${e.tags.map((t) => t.text).join(' ')}`.toLowerCase().includes(q2),
          )
        : [],
    [subVendor, q2],
  )

  /* ---------- 选中项展示名（兼容旧的 onSelectedLabel 口径） ---------- */
  const defaultName = sceneDefault && prettyName(sceneDefault.name || sceneDefault.model_name || sceneDefault.model_str)
  const serviceLabel = defaultName ? '默认 · ' + defaultName : '未选默认模型'
  const selectedLabel = loading || selectionPending || selectionError
    ? ''
    : current
      ? current.name
      : isFollow
        ? followScene ? serviceLabel : '跟随项目设置'
        : value
          ? unavailableName
          : allEntries.length === 0
            ? emptyLabel
            : ''
  const onSelectedLabelRef = useRef(onSelectedLabel)
  onSelectedLabelRef.current = onSelectedLabel
  useEffect(() => {
    onSelectedLabelRef.current?.(selectedLabel)
  }, [selectedLabel, value])

  /* ---------- 提示词格式（用户：按钮上写出实际格式，别只写「跟随项目设置」） ---------- */
  const fallbackModel = useMemo(
    () => (models || []).find((m) => m.is_winner && canAutoPick(m)) ||
      (models || []).find((m) => m.is_default && canAutoPick(m)),
    [models],
  )
  const workflow = isWorkflow ? comfyWorkflows.find(w => COMFY_WORKFLOW_VALUE_PREFIX + w.id === value) : undefined
  const selectedModel = value ? models?.find(m => m.model_str === value) : fallbackModel
  const profile = workflow ? String(workflow.prompt_profile || 'generic').toLowerCase()
    : selectedModel ? modelPromptFormat(selectedModel) : isChenyuT8(value) ? 'h3' : ''
  useEffect(() => {
    const fields = { ...workflow?.detected_fields, ...workflow?.field_map }
    onH3ReferenceWorkflow?.(profile === 'h3' && !fields.first_frame
      ? workflow?.id || selectedModel?.model_str || value : null)
  }, [workflow, selectedModel, profile, value, onH3ReferenceWorkflow])
  const promptFormat = onPromptFormat && !loading && profile
    ? PROMPT_FORMAT_LABELS[profile] || PROMPT_FORMAT_LABELS.generic : ''
  const onPromptFormatRef = useRef(onPromptFormat)
  onPromptFormatRef.current = onPromptFormat
  useEffect(() => {
    onPromptFormatRef.current?.(promptFormat)
  }, [promptFormat])
  const followName = followScene
    ? serviceLabel
    : scene === 'text_generation' && !autoDefault && preserveUnavailable
    ? fallbackModel ? `默认 · ${prettyName(fallbackModel.name)}` : '默认文本模型'
    : onPromptFormat
    ? fallbackModel ? `默认 · ${prettyName(fallbackModel.name)}` : '未选视频模型'
    : '跟随项目设置'

  /* ---------- 开关 ---------- */
  const clearHover = () => {
    if (hoverTimer.current != null) {
      window.clearTimeout(hoverTimer.current)
      hoverTimer.current = null
    }
  }
  const close = useCallback((focusTrigger = false) => {
    clearHover()
    setOpen(false)
    setOpenVendor(null)
    setLevel(1)
    setQuery('')
    setQuery2('')
    setP1(null)
    setP2(null)
    if (focusTrigger) triggerRef.current?.focus()
  }, [])

  function openMenu() {
    if (disabled) return
    const curVendor = current?.vendorKey || null
    setOpen(true)
    setLevel(1)
    setQuery('')
    setQuery2('')
    /* 打开时直接展开当前模型所属厂商：只有一两个厂商时一眼就能看到全部模型 */
    setOpenVendor(curVendor)
    setP1(null)
    setP2(null)
  }

  /* 打开后把键盘高亮放到当前厂商上 */
  useEffect(() => {
    if (!open) return
    const idx = nav1.findIndex((n) => n.kind === 'vendor' && n.vendor.key === current?.vendorKey)
    const followIdx = isFollow ? nav1.findIndex((n) => n.kind === 'follow') : -1
    setActive1(idx >= 0 ? idx : followIdx >= 0 ? followIdx : 0)
    // 只在打开那一刻定位
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  useEffect(() => {
    if (!open) return
    const t = window.setTimeout(() => {
      if (compactSub) layer2Ref.current?.focus()
      else if (!compact && searchRef.current) searchRef.current.focus()
      else layer1Ref.current?.focus()
    }, 0)
    return () => window.clearTimeout(t)
  }, [open, showSearch, compact, compactSub])

  useEffect(() => {
    setQuery2('')
    if (!subVendor) return
    const idx = subVendor.entries.findIndex((e) => e.value === value)
    setActive2(idx >= 0 ? idx : 0)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openVendor])

  useEffect(() => {
    if (q) setActive1(0)
  }, [q])

  useEffect(() => () => clearHover(), [])

  function choose(entry: Entry | null) {
    if (entry?.disabled) return
    const next = entry ? entry.value : ''
    if (next !== value) onChange(next)
    if (entry?.isModel) setRecent(pushRecent(scene, entry.value))
    close(true)
  }

  function hoverVendor(key: string | null, immediate = false) {
    clearHover()
    if (immediate || openVendor === null) {
      setOpenVendor(key)
      return
    }
    /* 斜着把鼠标移向二级浮层时会划过别的行：稍等一下再切，避免二级浮层乱跳 */
    hoverTimer.current = window.setTimeout(() => {
      hoverTimer.current = null
      setOpenVendor(key)
    }, 110)
  }

  /* ---------- 定位 ---------- */
  const layoutSig = `${loading}|${loadError}|${workflowStatus}|${q}|${q2}|${nav1.length}|${subEntries.length}|${noEntries}`
  useLayoutEffect(() => {
    if (!open) return
    function measure(el: HTMLElement): number {
      // 解除限高会让内部列表瞬间不再溢出，浏览器随即把 scrollTop 清零。
      const list = el.querySelector<HTMLElement>('.mp-scroll')
      return el.offsetHeight + (list ? list.scrollHeight - list.clientHeight : 0)
    }
    function placeMenu(anchor: DOMRect, width: number, height: number) {
      const pos = placeFloating(anchor, width, height)
      // 横屏小窗口里，搜索和底栏可能挤掉全部选项。上下都放不下三行时允许覆盖触发按钮。
      if (pos.maxHeight >= 224 || height <= pos.maxHeight) return pos
      const maxHeight = Math.min(height, window.innerHeight - 16)
      return { ...pos, maxHeight, top: (window.innerHeight - maxHeight) / 2 }
    }
    function update() {
      const trig = triggerRef.current
      const l1 = layer1Ref.current
      if (!trig || !l1) return
      const anchor = trig.getBoundingClientRect()
      const next1 = placeMenu(anchor, LEVEL1_WIDTH, measure(l1))
      setP1((prev) => (samePlacement(prev, next1) ? prev : next1))
      const width2 = Math.max(280, Math.min(menuWidth || 300, 360))
      const sideSpace = Math.max(next1.left, window.innerWidth - next1.left - next1.width)
      const stacked = sideSpace < width2 + 12 // 4px 间距与 8px 视口边距
      setCompact(stacked)
      const l2 = layer2Ref.current
      const row = openVendor
        ? Array.from(l1.querySelectorAll<HTMLElement>('[data-vendor]')).find((el) => el.dataset.vendor === openVendor)
        : null
      if (!l2 || !row) {
        setP2(null)
        return
      }
      const l1Rect = l1.getBoundingClientRect()
      const rowOffset = row.getBoundingClientRect().top - l1Rect.top
      const maxHeight = Math.max(menuMaxHeight || 0, 360)
      const next2 = stacked
        ? placeMenu(anchor, width2, Math.min(measure(l2), maxHeight))
        : placeSide(next1, next1.top + rowOffset, width2, measure(l2), { maxHeight })
      setP2((prev) => (samePlacement(prev, next2) ? prev : next2))
    }
    update()
    window.addEventListener('resize', update)
    document.addEventListener('scroll', update, true)
    return () => {
      window.removeEventListener('resize', update)
      document.removeEventListener('scroll', update, true)
    }
  }, [open, openVendor, layoutSig, menuWidth, menuMaxHeight, compact, compactSub])

  /* ---------- 点外面关闭 ---------- */
  useEffect(() => {
    if (!open) return
    function onDown(e: PointerEvent) {
      const t = e.target as Node
      if (rootRef.current?.contains(t) || layer1Ref.current?.contains(t) || layer2Ref.current?.contains(t)) return
      close()
    }
    document.addEventListener('pointerdown', onDown, true)
    return () => document.removeEventListener('pointerdown', onDown, true)
  }, [open, close])

  /* ---------- 键盘 ---------- */
  useEffect(() => {
    if (!open) return
    function onKey(e: KeyboardEvent) {
      /* 中文输入法选词时按 Enter / 方向键不能误选 */
      if (e.isComposing || e.keyCode === 229) return
      const handled = () => {
        e.preventDefault()
        e.stopPropagation()
      }
      if (e.key === 'Escape') {
        handled()
        if (level === 2) {
          setLevel(1)
          return
        }
        close(true)
        return
      }
      if (e.key === 'Tab') {
        close()
        return
      }
      if (level === 2 && subVendor) {
        const n = subEntries.length
        if (e.key === 'ArrowDown') {
          handled()
          if (n) setActive2((i) => (i + 1) % n)
        } else if (e.key === 'ArrowUp') {
          handled()
          if (n) setActive2((i) => (i - 1 + n) % n)
        } else if (e.key === 'ArrowLeft') {
          handled()
          setLevel(1)
        } else if (e.key === 'Enter') {
          handled()
          const entry = subEntries[active2]
          if (entry) choose(entry)
        }
        return
      }
      const n = nav1.length
      const item = nav1[active1]
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        handled()
        if (!n) return
        const next = e.key === 'ArrowDown' ? (active1 + 1) % n : (active1 - 1 + n) % n
        setActive1(next)
        const it = nav1[next]
        clearHover()
        setOpenVendor(it && it.kind === 'vendor' ? it.vendor.key : null)
      } else if ((e.key === 'ArrowRight' || e.key === 'Enter') && item?.kind === 'vendor') {
        handled()
        clearHover()
        setOpenVendor(item.vendor.key)
        setLevel(2)
      } else if (e.key === 'Enter' && item) {
        handled()
        if (item.kind === 'follow') choose(null)
        else if (item.kind === 'recent' || item.kind === 'hit') choose(item.entry)
      }
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  })

  /* 键盘移动时把高亮行滚进视野 */
  useEffect(() => {
    if (!open) return
    layer1Ref.current?.querySelector<HTMLElement>(`[data-nav1="${active1}"]`)?.scrollIntoView?.({ block: 'nearest' })
  }, [open, active1])
  useEffect(() => {
    if (!open || level !== 2) return
    layer2Ref.current?.querySelector<HTMLElement>(`[data-nav2="${active2}"]`)?.scrollIntoView?.({ block: 'nearest' })
  }, [open, level, active2])

  /* ---------- 渲染 ---------- */
  const triggerName = (() => {
    if (loading) return ''
    if (current) return current.name
    if (selectionError) return isWorkflow ? '工作流加载失败' : '模型加载失败'
    if (selectionPending) return isWorkflow ? '正在读取工作流…' : '正在读取模型…'
    if (isFollow) return followName
    if (unavailable) return unavailableName
    if (noEntries) return emptyLabel
    return allEntries.length ? '选择模型' : '工作流加载失败'
  })()
  const triggerTitle = loading
    ? '正在加载模型…'
    : current
      ? currentBlocked
        ? `${current.vendorName} · ${current.name}（${current.reason}：${reasonHint(current.reason)}）`
        : `${current.vendorName} · ${current.name}`
      : unavailable
        ? `${unavailableName}（原渠道已删除或模型已下线，请重新选择；渠道配置可在「管理模型服务」里检查）`
        : isFollow && onPromptFormat && !selectionError && !selectionPending
          ? fallbackModel
            ? `项目没单独选视频模型，出片时用默认的「${prettyName(fallbackModel.name)}」`
            : '项目还没选视频模型，也没有可用的默认视频模型：出片会失败，点这里选一个'
          : triggerName

  function renderModelRow(entry: Entry, opts: { idx: number; nav: 'nav1' | 'nav2'; active: boolean; showVendor?: boolean; onHover: () => void }) {
    const selected = entry.value === value
    const navAttr = opts.nav === 'nav1' ? { 'data-nav1': opts.idx } : { 'data-nav2': opts.idx }
    return (
      <button
        key={`${opts.nav}-${entry.value}`}
        type="button"
        role="option"
        aria-selected={selected}
        aria-disabled={entry.disabled || undefined}
        disabled={entry.disabled}
        className={`mp-row is-compact${opts.active ? ' is-active' : ''}${selected ? ' is-current' : ''}`}
        title={`${entry.name}\n${entry.vendorName} · ${entry.rawId}${entry.reason ? `\n${reasonHint(entry.reason)}` : ''}`}
        onMouseMove={opts.active ? undefined : opts.onHover}
        onClick={() => choose(entry)}
        {...navAttr}
      >
        {opts.showVendor ? <VendorIcon vendorKey={entry.vendorKey} name={entry.vendorName} size="sm" /> : null}
        <span className="mp-model-main">
          <span className="mp-row-name">{entry.name}</span>
          {entry.tags.map((t) => (
            <span key={t.kind} className={`mp-tag is-${t.kind}`}>
              {t.text}
            </span>
          ))}
        </span>
        {entry.eta ? <span className="mp-row-sub">{entry.eta}</span> : null}
        <span className="mp-row-check">{selected ? <IconCheck size={13} /> : null}</span>
      </button>
    )
  }

  const foot = (
    <button
      type="button"
      className="mp-foot"
      onClick={() => {
        close()
        openSettings('models')
      }}
    >
      <span>管理模型服务</span>
      <span aria-hidden="true">→</span>
    </button>
  )

  let body1: ReactNode
  if (loading) {
    body1 = (
      <div className="mp-scroll" aria-busy="true" aria-label="正在加载模型">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="mp-skel-row">
            <span className="mp-sk" style={{ width: 20, height: 20 }} />
            <span className="mp-sk" style={{ width: 90 + ((i * 37) % 60), height: 12 }} />
          </div>
        ))}
      </div>
    )
  } else {
    body1 = (
      <div className="mp-scroll" role="menu" aria-label="选择模型厂商">
        {q && hits.length === 0 ? <div className="mp-state">没有匹配「{query.trim()}」的模型</div> : null}
        {q ? (
          <div role="listbox" aria-label="搜索结果">
            {nav1.map((n, i) =>
              n.kind === 'hit'
                ? renderModelRow(n.entry, {
                    idx: i,
                    nav: 'nav1',
                    active: level === 1 && active1 === i,
                    showVendor: true,
                    onHover: () => {
                      setLevel(1)
                      setActive1(i)
                    },
                  })
                : null,
            )}
          </div>
        ) : (
          nav1.map((n, i) => {
            const isActive = level === 1 && active1 === i
            if (n.kind === 'follow') {
              return (
                <button
                  key="follow"
                  type="button"
                  role="menuitemradio"
                  aria-checked={isFollow}
                  data-nav1={i}
                  className={`mp-row is-compact${isActive ? ' is-active' : ''}${isFollow ? ' is-current' : ''}`}
                  title={followScene ? '随模型服务中的默认选择变化' : '不单独指定，使用项目设置里的默认模型'}
                  onMouseMove={() => {
                    if (isActive && !openVendor) return
                    setLevel(1)
                    setActive1(i)
                    hoverVendor(null)
                  }}
                  onClick={() => choose(null)}
                >
                  <span className="mp-icon" style={{ background: '#3a3a44' }} aria-hidden="true">
                    ⟲
                  </span>
                  <span className="mp-row-name">{followScene ? '跟随默认模型' : '跟随项目设置'}</span>
                  <span className="mp-row-check">{isFollow ? <IconCheck size={13} /> : null}</span>
                </button>
              )
            }
            if (n.kind === 'recent') {
              const first = i === nav1.findIndex((x) => x.kind === 'recent')
              const last = nav1[i + 1]?.kind !== 'recent'
              return (
                <div key={`recent-${n.entry.value}`} role="none">
                  {first ? <div className="mp-section-title">最近使用</div> : null}
                  {renderModelRow(n.entry, {
                    idx: i,
                    nav: 'nav1',
                    active: isActive,
                    showVendor: true,
                    onHover: () => {
                      setLevel(1)
                      setActive1(i)
                      hoverVendor(null)
                    },
                  })}
                  {last ? <div className="mp-sep" /> : null}
                </div>
              )
            }
            if (n.kind === 'vendor') {
              const v = n.vendor
              const isOpen = openVendor === v.key && (!compact || compactSub)
              const holdsCurrent = current?.vendorKey === v.key
              const usableN = v.entries.filter((e) => !e.disabled).length
              const vendorReason = usableN > 0 ? '' : v.entries[0]?.reason || '不可用'
              return (
                <button
                  key={`vendor-${v.key}`}
                  type="button"
                  role="menuitem"
                  aria-haspopup="listbox"
                  aria-expanded={isOpen}
                  data-vendor={v.key}
                  data-nav1={i}
                  className={`mp-row${isActive || isOpen ? ' is-active' : ''}${holdsCurrent ? ' is-current' : ''}${vendorReason ? ' is-muted' : ''}`}
                  title={vendorReason ? `${v.name}：${reasonHint(vendorReason)}` : `${v.name}（${usableN} 个可用）`}
                  onMouseMove={() => {
                    if (isActive && openVendor === v.key) return
                    setLevel(1)
                    setActive1(i)
                    hoverVendor(v.key)
                  }}
                  onClick={() => {
                    setActive1(i)
                    hoverVendor(v.key, true)
                    if (compact) setLevel(2)
                  }}
                >
                  <VendorIcon vendorKey={v.key} name={v.name} size="lg" />
                  <span className="mp-row-name">{v.name}</span>
                  {vendorReason ? <span className="mp-tag is-lock">{vendorReason}</span> : null}
                  {holdsCurrent ? <span className="mp-row-dot" aria-label="当前模型所在厂商" /> : null}
                  <span className="mp-row-chev" aria-hidden="true">
                    ›
                  </span>
                </button>
              )
            }
            return null
          })
        )}
        {noEntries ? (
          <div className="mp-state">
            <span>{emptyLabel && emptyLabel !== '还没配置模型' ? emptyLabel : '这个用途还没有模型，点下面按钮到「服务与模型」里添加'}</span>
            <button
              type="button"
              className="mp-btn is-primary"
              onClick={() => {
                close()
                openSettings('models')
              }}
            >
              去设置添加模型
            </button>
          </div>
        ) : null}
      </div>
    )
  }

  return (
    <div
      ref={rootRef}
      className={`sf-chip-select mp-root${open ? ' open' : ''}${dark ? ' is-dark' : ''}`}
    >
      <button
        ref={triggerRef}
        type="button"
        className={`sf-cs-btn mp-trigger${unavailable || currentBlocked || noEntries ? ' is-unavailable' : ''}`}
        disabled={disabled}
        onClick={() => (open ? close() : openMenu())}
        onKeyDown={(e) => {
          if (!open && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
            e.preventDefault()
            openMenu()
          }
        }}
        title={triggerTitle}
        aria-label={`选择模型${triggerName ? `：${triggerName}` : ''}`}
        aria-haspopup="menu"
        aria-expanded={open}
      >
        {loading ? (
          <span className="mp-trigger-skel" aria-hidden="true" />
        ) : current ? (
          <VendorIcon vendorKey={current.vendorKey} name={current.vendorName} size="sm" />
        ) : null}
        {loading ? null : isFollow && defaultName && triggerName === followName ? <>
          <span className="mp-tag is-default">默认</span>
          <span className="sf-cs-value">{defaultName}</span>
        </> : <span className="sf-cs-value">{triggerName}</span>}
        {currentBlocked ? <span className="mp-trigger-tag">{current?.reason}</span> : null}
        <IconChevron size={12} className="sf-cs-caret" />
      </button>
      {open && !disabled
        ? createPortal(
            <div
              ref={layer1Ref}
              tabIndex={-1}
              className={`mp-layer${p1?.up === false ? ' is-down' : ' is-up'}`}
              style={{
                top: p1?.top ?? -9999,
                left: p1?.left ?? -9999,
                width: p1?.width ?? LEVEL1_WIDTH,
                maxHeight: p1?.maxHeight,
                visibility: p1 && !compactSub ? 'visible' : 'hidden',
                outline: 'none',
              }}
              onWheel={(e) => e.stopPropagation()}
              onMouseLeave={() => clearHover()}
            >
              {loadError || workflowStatus === 'error' ? (
                <div className="mp-warn" role="alert">
                  <span>{[loadError && `模型列表加载失败：${loadError}`, workflowStatus === 'error' && 'ComfyUI 工作流加载失败'].filter(Boolean).join('；')}</span>
                  <button type="button" className="mp-btn" onClick={() => {
                    if (loadError) setReloadKey((k) => k + 1)
                    if (extraWorkflowStatus === 'error') window.dispatchEvent(new Event(REFRESH_MODELS_EVENT))
                    else if (workflowStatus === 'error') setWorkflowReloadKey((k) => k + 1)
                  }}>重试</button>
                </div>
              ) : null}
              {showSearch && !loading ? (
                <SearchBox value={query} onChange={setQuery} inputRef={searchRef} placeholder="搜索模型" />
              ) : null}
              {currentBlocked || noneUsable || unavailable ? (
                <div className="mp-warn" role="alert">
                  <span>
                    {currentBlocked
                      ? `当前选的「${current?.name}」${current?.reason}，用它生成会失败。`
                      : noneUsable
                        ? '这里的模型都还没配置，生成会失败。'
                        : `之前选的「${unavailableName}」已不可用（原渠道已删除或模型已下线），请在下面重新选一个。`}
                  </span>
                  <span className="mp-warn-actions">
                    {currentBlocked && usableAlt ? (
                      <button type="button" className="mp-btn is-primary" onClick={() => choose(usableAlt ?? null)}>
                        换成 {usableAlt?.name}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="mp-btn"
                      onClick={() => {
                        close()
                        openSettings('models')
                      }}
                    >
                      去配置
                    </button>
                  </span>
                </div>
              ) : null}
              {body1}
              {foot}
            </div>,
            document.body,
          )
        : null}
      {open && !disabled && subVendor && (!compact || compactSub)
        ? createPortal(
            <div
              ref={layer2Ref}
              tabIndex={-1}
              className="mp-layer is-sub"
              style={{
                outline: 'none',
                top: p2?.top ?? -9999,
                left: p2?.left ?? -9999,
                width: p2?.width ?? Math.max(280, Math.min(menuWidth || 300, 360)),
                maxHeight: p2?.maxHeight,
                visibility: p2 ? 'visible' : 'hidden',
              }}
              onWheel={(e) => e.stopPropagation()}
              onMouseEnter={() => {
                clearHover()
                setLevel(2)
              }}
            >
              {compactSub ? (
                <button type="button" className="mp-row is-compact" aria-label="返回模型厂商" onClick={() => setLevel(1)}>
                  <span aria-hidden="true">‹</span>
                  <span className="mp-row-name">{subVendor.name}</span>
                  <span className="mp-row-sub">返回厂商</span>
                </button>
              ) : <div className="mp-section-title">{subVendor.name}</div>}
              {subVendor.entries.length > SEARCH_THRESHOLD ? (
                <SearchBox value={query2} onChange={setQuery2} placeholder={`在 ${subVendor.name} 中搜索`} />
              ) : null}
              <div className="mp-scroll" role="listbox" aria-label={`${subVendor.name} 的模型`}>
                {subEntries.length === 0 ? <div className="mp-state">没有匹配的模型</div> : null}
                {subEntries.map((entry, i) =>
                  renderModelRow(entry, {
                    idx: i,
                    nav: 'nav2',
                    active: level === 2 && active2 === i,
                    onHover: () => {
                      setLevel(2)
                      setActive2(i)
                    },
                  }),
                )}
              </div>
            </div>,
            document.body,
          )
        : null}
    </div>
  )
}

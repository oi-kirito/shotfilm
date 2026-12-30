import {
  Fragment,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import { useLocation, useNavigate } from 'react-router-dom'
import {
  Activity,
  Check,
  Cloud,
  Copy,
  Eye,
  EyeOff,
  FolderOpen,
  Keyboard,
  LayoutGrid,
  Link2,
  LoaderCircle,
  LogOut,
  Monitor,
  MousePointer2,
  Plug,
  Plus,
  RefreshCw,
  RotateCcw,
  ScrollText,
  Search,
  Server,
  SlidersHorizontal,
  Trash2,
  TriangleAlert,
  User,
  X,
} from 'lucide-react'
import { ApiError, del, desktopVersion, get, getApiBase, patch, post, put, restartHint } from '../lib/api'
import { taskTypeLabel } from '../lib/taskLabels'
import { retryConfirmOf } from '../lib/taskCost'
import { prettyModel } from '../lib/modelLabels'
import { useAsk, useAuth, useToast } from '../lib/store'
import type { ListOut, ProviderInfo, ProviderTestResult } from '../lib/types'
import { formatTime } from '../lib/format'
import ChipSelect from './ChipSelect'
import ChannelModelsSection, { OrphanModelsCleanup } from './ChannelModelsSection'
import { useProviderDelete } from './useProviderDelete'
import ComfySettings from './ComfySettings'
import { comfyAddress, DEFAULT_COMFY_ADDRESS } from '../lib/comfyAddress'
import GeminiSettings from './GeminiSettings'
import GeminiLink from './GeminiLink'
import ChenyuCloudControls, { type ChenyuCloudState } from './ChenyuCloudControls'
import CloudAccountBar from './CloudAccountBar'
import pkg from '../../package.json'
import { CANVAS_TABS_RESET_EVENT, OPEN_SETTINGS_EVENT, REFRESH_MODELS_EVENT, openSettings, type SettingsSection } from '../lib/settingsEvents'
import '../styles/settings-modal.css'

/* ======================================================================
   设置弹窗（照 SHUO 的设置面板）：左栏分类 + 搜索，右侧分类内容，底部常驻「完成」。
   · 只放真实能保存、能生效的设置；后端没有的能力不做假按钮
   · 改动自动保存（输入防抖 / 失焦提交），底部状态条统一显示 保存中 / 已保存 / 失败原因
   · 任何地方调 openSettings('models') 都能打开到指定分类
   ====================================================================== */

/* openSettings / 事件名 / SettingsSection 在 lib/settingsEvents.ts（Fast Refresh：组件文件只导出组件）。 */

const LAST_SECTION_KEY = 'sh.settingsSection'
const LAST_VENDOR_KEY = 'sh.settingsVendor'

type SectionDef = {
  key: SettingsSection
  label: string
  icon: ReactNode
  /** 搜索用：分类里的设置项名称和同义词 */
  keywords: string
  admin?: boolean
  desktop?: boolean
}

const localDesktop = Boolean(window.shotfilmDesktop?.getLocalSession) || location.protocol === 'shotfilm:'
const SECTIONS: SectionDef[] = [
  { key: 'account', label: localDesktop ? '本机工作区' : '账号与资料', icon: localDesktop ? <Monitor size={15} /> : <User size={15} />,
    keywords: localDesktop ? '本机 工作区 数据 目录 昵称 日志 检查更新' : '账号 资料 邮箱 昵称 密码 修改密码 退出登录 管理员 身份' },
  { key: 'general', label: '常规', icon: <LayoutGrid size={15} />, keywords: '常规 版本 站点 品牌 名称 标语' },
  { key: 'canvas', label: '画布与对齐', icon: <MousePointer2 size={15} />, keywords: '画布 对齐 标签页 清空 自动保存 快捷键' },
  { key: 'models', label: '服务与模型', icon: <Server size={15} />, keywords: '模型 服务 api 渠道 厂商 key 密钥 base url 地址 协议 测试连接 模型清单 火山方舟 百炼 openai 中转 muse 生成方式 演示 当前使用 默认模型 文本模型 图像模型 视频模型 音频模型 comfyui comfy 本地 云端 机器 工作流 8188 队列 Gemini Codex 配对 连接网页版 连接桌面模型' },
  { key: 'comfy', label: 'ComfyUI', icon: <Activity size={15} />, keywords: 'comfyui comfy 本地 云端 机器 地址 工作流 测试连接 8188 队列' },
  { key: 'defaults', label: '节点默认', icon: <SlidersHorizontal size={15} />, keywords: '节点 节点栏 默认展开 默认 尺寸 画幅 张数 分辨率 时长 演示模式 mock' },
  { key: 'files', label: '文件与保存', icon: <FolderOpen size={15} />, keywords: '文件 保存 上传 上限 对外地址 项目包 导入 导出 收集' },
  { key: 'prompts', label: '内置提示词', icon: <ScrollText size={15} />, keywords: '提示词 模板 剧本 分镜 片段 题材 阶段', admin: true },
  { key: 'agent', label: '智能体连接', icon: <Plug size={15} />, keywords: 'mcp codex workbuddy 智能体', desktop: true },
  { key: 'diagnose', label: '错误诊断', icon: <TriangleAlert size={15} />, keywords: '错误 诊断 健康 后端 上游 渠道 连接 失败任务 重试 复制诊断' },
  { key: 'shortcuts', label: '键盘快捷键', icon: <Keyboard size={15} />, keywords: '快捷键 键盘 撤销 重做 复制 粘贴 删除 全选 平移 适应 标注' },
]

/* 左栏只放 6 个分组（原来 11 个分类平铺）。原有的 11 个 key 都保留为分组里的子分类：
   openSettings('comfy') / /settings?section=files 这些旧调用照样能打开到对应内容，不会是空页。 */
type SettingsGroup = 'models' | 'account' | 'general' | 'diagnose' | 'advanced' | 'shortcuts'

type GroupDef = {
  key: SettingsGroup
  label: string
  icon: ReactNode
  members: SettingsSection[]
  /** 不常用：排在分隔线下面 */
  tail?: boolean
}

const GROUPS: GroupDef[] = [
  { key: 'models', label: '模型服务', icon: <Server size={15} />, members: ['models', 'defaults'] },
  { key: 'account', label: localDesktop ? '本机工作区' : '账号', icon: localDesktop ? <Monitor size={15} /> : <User size={15} />, members: ['account'] },
  { key: 'general', label: '常规', icon: <LayoutGrid size={15} />, members: ['general', 'canvas', 'files'] },
  { key: 'diagnose', label: '错误诊断', icon: <TriangleAlert size={15} />, members: ['diagnose'] },
  { key: 'advanced', label: '高级', icon: <SlidersHorizontal size={15} />, members: ['prompts', 'agent'], tail: true },
  { key: 'shortcuts', label: '快捷键', icon: <Keyboard size={15} />, members: ['shortcuts'], tail: true },
]

function groupOf(section: SettingsSection): GroupDef {
  return GROUPS.find((group) => group.members.includes(section)) || GROUPS[0]
}

/* 每个分组上次看的子分类：点左栏分组时回到那里 */
const lastMember: Partial<Record<SettingsGroup, SettingsSection>> = {}

const SECTION_DESC: Record<SettingsSection, string> = {
  account: localDesktop ? '项目和素材保存在当前电脑，与网页版分开存储。' : '你的登录信息与密码',
  general: '版本信息与站点名称',
  canvas: '画布界面的个人偏好，只保存在这台电脑上',
  defaults: '节点栏偏好与新建节点时的默认参数；在节点上单独选的参数总是优先',
  files: '项目文件怎么保存、怎么打包；管理员还能在这里改上传上限和对外访问地址',
  models: '先看顶部「当前使用」：文本、图像、视频、音频各用哪个模型、能不能用；下面管理各家服务的连接',
  comfy: '本地或云端 ComfyUI 的地址、连接状态与工作流',
  prompts: '剧本分析、拆镜和片段提示词的系统底稿',
  agent: '通过 MCP 让外部智能体读写你的项目',
  diagnose: '生成失败时先看这里：服务、渠道、ComfyUI 和最近的失败任务',
  shortcuts: '画布、图片标注和设置弹窗里可用的快捷键',
}

function readLocal(key: string, fallback = '') {
  try {
    return window.localStorage.getItem(key) ?? fallback
  } catch {
    return fallback
  }
}

function writeLocal(key: string, value: string | null) {
  try {
    if (value === null) window.localStorage.removeItem(key)
    else window.localStorage.setItem(key, value)
  } catch {
    /* 隐私模式下存不了，就只在本次有效 */
  }
}

function isSection(value: unknown): value is SettingsSection {
  return typeof value === 'string' && SECTIONS.some((item) => item.key === value)
}

/* 并入别处的旧分类：ComfyUI 现在是「服务与模型」里的一个服务，不再单独占一个标签。
   openSettings('comfy') / ?section=comfy 这些旧调用打开到「服务与模型」并选中 ComfyUI。 */
const SECTION_ALIAS: Partial<Record<SettingsSection, { to: SettingsSection; vendor: string }>> = {
  comfy: { to: 'models', vendor: 'comfy' },
}
const SETTINGS_VENDOR_EVENT = 'shuo:settings-vendor'

/** 旧分类 → 合并后的分类；带 announce 时顺便让「服务与模型」选中对应的服务 */
function resolveSection(next: SettingsSection, announce = true): SettingsSection {
  const alias = SECTION_ALIAS[next]
  if (!alias) return next
  if (announce) {
    writeLocal(LAST_VENDOR_KEY, alias.vendor)
    window.dispatchEvent(new CustomEvent(SETTINGS_VENDOR_EVENT, { detail: { vendor: alias.vendor } }))
  }
  return alias.to
}

/** 把接口错误翻译成一句能看懂、知道怎么办的话 */
const HAS_CJK = /[\u4e00-\u9fa5]/
const TIMEOUT_MARK = '__sh_timeout__'

/** 给测试连接这类可能卡住的请求加个上限，超时按「超时」处理，不让按钮一直转 */
function withTimeout<T>(job: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error(TIMEOUT_MARK)), ms)
    job.then(
      (value) => {
        window.clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        window.clearTimeout(timer)
        reject(error)
      },
    )
  })
}

function formatMs(ms?: number) {
  if (ms === undefined || !Number.isFinite(ms)) return ''
  return ms < 1000 ? `${Math.max(1, Math.round(ms))} 毫秒` : `${(ms / 1000).toFixed(1)} 秒`
}

/** 地址校验：空值交给调用方决定；返回中文问题描述，没问题返回空串 */
function checkUrl(value: string): string {
  const text = value.trim()
  if (!text) return ''
  if (/\s/.test(text)) return '地址里不能有空格'
  if (!/^https?:\/\//i.test(text)) return '要以 http:// 或 https:// 开头'
  try {
    const url = new URL(text)
    if (!url.hostname) return '地址不完整，缺少主机名'
  } catch {
    return '地址格式不对，例如 https://api.example.com/v1'
  }
  return ''
}

function errorText(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 401) return '登录已过期，请重新登录'
    if (error.status === 403) return '需要管理员权限'
    if (error.status === 404) return '后端没有这个接口，可能需要重启后端（双击 _check_and_run.cmd）'
    const message = error.message || ''
    if (message && HAS_CJK.test(message)) return message
    if (error.status === 409) return '和已有的配置冲突了，换一个名称或标识再试'
    if (error.status === 413) return '内容太大，超过了后端允许的上限'
    if (error.status === 422 || error.status === 400) return '填写的内容格式不对，请检查后再试'
    if (error.status >= 500) return `后端处理出错（${error.status}），请稍后重试；一直失败可到「错误诊断」复制诊断信息`
    return `请求失败（${error.status}），请稍后重试`
  }
  const message = (error as Error)?.message || ''
  if (message === TIMEOUT_MARK) return '等待超时：很久没有响应，可能是网络较慢或地址不通，请稍后重试'
  if (/failed to fetch|networkerror|load failed/i.test(message)) {
    return '连不上后端服务，请确认后端已启动（端口 8100）'
  }
  if (/abort/i.test(message)) return '请求被中断，请重试'
  if (message && HAS_CJK.test(message)) return message
  return '操作失败，请稍后重试'
}

/**
 * 上游返回的原始报错（常见是一段 JSON）翻译成人话：
 * 额度不足 / Key 无效 / 模型没开通 / 限流 / 超时，其余取出 message 字段，去掉 request id。
 */
function friendlyUpstreamError(raw: string): { text: string; detail?: string } {
  const source = String(raw || '').trim()
  if (!source) return { text: '' }
  let message = source
  let code = ''
  const jsonStart = source.indexOf('{')
  if (jsonStart >= 0) {
    try {
      const parsed = JSON.parse(source.slice(jsonStart, source.lastIndexOf('}') + 1)) as {
        error?: { message?: string; code?: string; type?: string } | string
        message?: string
        code?: string
      }
      const inner = typeof parsed.error === 'object' && parsed.error ? parsed.error : null
      message = String(inner?.message || (typeof parsed.error === 'string' ? parsed.error : '') || parsed.message || source)
      code = String(inner?.code || parsed.code || inner?.type || '')
    } catch {
      /* 不是 JSON 就按原文处理 */
    }
  }
  message = message.replace(/\s*\(request id:[^)]*\)/gi, '').trim()
  const prefix = jsonStart > 0 ? source.slice(0, jsonStart).replace(/[（(：:\s]+$/, '') : ''
  const money = message.match(/剩余额度[:：]\s*(¥?[\d.]+)[,，]\s*需要预扣费额度[:：]\s*(¥?[\d.]+)/)
  if (/insufficient_user_quota|insufficient_quota|余额不足|额度不足|预扣费额度失败/i.test(`${code} ${message}`)) {
    return {
      text: money
        ? `上游账户余额不足：剩余 ${money[1]}，这次需要 ${money[2]}。请到渠道后台充值后再点「重试」`
        : '上游账户余额不足，请到渠道后台充值后再点「重试」',
      detail: source,
    }
  }
  if (/invalid_api_key|incorrect api key|unauthorized|无效的令牌|令牌/i.test(`${code} ${message}`)) {
    return { text: 'API Key 无效或已过期，请点右上角「◎ 模型服务」，在「服务与模型」里重新填写', detail: source }
  }
  if (/model_not_found|no available channel|模型.*(不存在|未开通)|无可用渠道/i.test(`${code} ${message}`)) {
    return { text: '这个模型在上游没有开通，换一个模型或到渠道后台开通', detail: source }
  }
  if (/rate.?limit|429|too many requests/i.test(`${code} ${message}`)) {
    return { text: '请求太频繁被上游限流，稍等一会儿再重试', detail: source }
  }
  if (/timeout|timed out|超时/i.test(message)) {
    return { text: '上游响应超时，网络或对方服务较慢，稍后重试', detail: source }
  }
  const text = prefix && message !== source ? `${prefix}：${message}` : message
  if (!HAS_CJK.test(text)) return { text: '上游返回了错误（原文可悬停查看）', detail: source }
  return text === source ? { text } : { text, detail: source }
}

/* ---------------- 自动保存状态：所有字段共用，底部统一显示 ---------------- */

type SaveState = { state: 'idle' | 'saving' | 'saved' | 'error'; text?: string; at?: number }
type TrackFn = (job: () => Promise<unknown>, label?: string) => Promise<boolean>
const SaveContext = createContext<TrackFn>(async () => false)
/** 搜索词：用来高亮命中的设置项 */
const QueryContext = createContext('')

function Highlight({ text }: { text: string }) {
  const query = useContext(QueryContext).trim()
  if (!query) return <>{text}</>
  const index = text.toLowerCase().indexOf(query.toLowerCase())
  if (index < 0) return <>{text}</>
  return (
    <>
      {text.slice(0, index)}
      <mark>{text.slice(index, index + query.length)}</mark>
      {text.slice(index + query.length)}
    </>
  )
}

function Row({ label, hint, children, stack }: { label: string; hint?: ReactNode; children: ReactNode; stack?: boolean }) {
  const query = useContext(QueryContext).trim().toLowerCase()
  const hit = Boolean(query) && `${label} ${typeof hint === 'string' ? hint : ''}`.toLowerCase().includes(query)
  return (
    <div className={`sh-set-row${stack ? ' stack' : ''}${hit ? ' hit' : ''}`}>
      <div className="l">
        <b><Highlight text={label} /></b>
        {hint ? <small>{typeof hint === 'string' ? <Highlight text={hint} /> : hint}</small> : null}
      </div>
      <div className="c">{children}</div>
    </div>
  )
}

function Group({ title, extra, children }: { title: string; extra?: ReactNode; children: ReactNode }) {
  return (
    <section className="sh-set-group">
      <header>
        <h4><Highlight text={title} /></h4>
        {extra}
      </header>
      <div className="body">{children}</div>
    </section>
  )
}

function Toggle({ checked, onChange, disabled, label }: { checked: boolean; onChange: (next: boolean) => void; disabled?: boolean; label: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      className={`sh-set-switch${checked ? ' on' : ''}`}
      onClick={() => onChange(!checked)}
    >
      <i />
    </button>
  )
}

/**
 * 自动保存的输入框：打字停 0.7 秒或失焦就保存，回车立即保存。
 * 关弹窗时还没保存的内容会立刻提交，不会丢。
 */
function AutoInput({
  value,
  onSave,
  label,
  type = 'text',
  placeholder,
  validate,
  disabled,
  mono,
  debounce = 700,
}: {
  value: string
  onSave: (value: string) => Promise<unknown>
  label: string
  type?: 'text' | 'number'
  placeholder?: string
  validate?: (value: string) => string
  disabled?: boolean
  mono?: boolean
  debounce?: number
}) {
  const track = useContext(SaveContext)
  const [draft, setDraft] = useState(value)
  const [problem, setProblem] = useState('')
  const focused = useRef(false)
  const timer = useRef<number | null>(null)
  const saved = useRef(value)
  const draftRef = useRef(value)
  const commitRef = useRef<(next: string) => void>(() => undefined)

  useEffect(() => {
    if (focused.current) return
    setDraft(value)
    draftRef.current = value
    saved.current = value
  }, [value])

  commitRef.current = (next: string) => {
    if (timer.current) {
      window.clearTimeout(timer.current)
      timer.current = null
    }
    const clean = next.trim()
    if (clean === saved.current) return
    const message = validate?.(clean) || ''
    setProblem(message)
    if (message) return
    saved.current = clean
    void track(() => onSave(clean), label).then((ok) => {
      /* 失败了允许用同样的值再试一次 */
      if (!ok) saved.current = '\u0000'
    })
  }

  useEffect(() => () => {
    if (timer.current) {
      window.clearTimeout(timer.current)
      timer.current = null
      commitRef.current(draftRef.current)
    }
  }, [])

  return (
    <div className="sh-set-input">
      <input
        className={`${mono ? 'mono' : ''}${problem ? ' bad' : ''}`}
        type={type}
        value={draft}
        disabled={disabled}
        placeholder={placeholder}
        aria-label={label}
        spellCheck={false}
        onFocus={() => {
          focused.current = true
        }}
        onBlur={() => {
          focused.current = false
          commitRef.current(draftRef.current)
        }}
        onChange={(event) => {
          const next = event.target.value
          setDraft(next)
          draftRef.current = next
          setProblem('')
          if (timer.current) window.clearTimeout(timer.current)
          timer.current = window.setTimeout(() => commitRef.current(draftRef.current), debounce)
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) commitRef.current(draftRef.current)
        }}
      />
      {problem ? <small className="err">{problem}</small> : null}
    </div>
  )
}

/**
 * Key 输入框外观：默认遮住，右侧「显示 / 隐藏」「复制」两个按钮都有即时反馈。
 * 只复制输入框里的内容 —— 已保存的 Key 只存在服务端，浏览器拿不到，所以也复制不了。
 */
function KeyBox({
  value,
  onChange,
  onCommit,
  disabled,
  placeholder,
  label = 'API Key',
  hasSaved,
}: {
  value: string
  onChange: (value: string) => void
  onCommit?: () => void
  disabled?: boolean
  placeholder?: string
  label?: string
  hasSaved?: boolean
}) {
  const toast = useToast()
  const [visible, setVisible] = useState(false)
  const [copied, setCopied] = useState(false)
  const copyTimer = useRef<number | null>(null)
  useEffect(() => () => {
    if (copyTimer.current) window.clearTimeout(copyTimer.current)
  }, [])

  async function copy() {
    if (!value) {
      toast.warn(hasSaved ? '已保存的 Key 只存在服务端，出于安全不能复制出来；需要的话到厂商控制台重新复制' : '输入框是空的，先粘贴 Key')
      return
    }
    try {
      await navigator.clipboard.writeText(value)
      setCopied(true)
      if (copyTimer.current) window.clearTimeout(copyTimer.current)
      copyTimer.current = window.setTimeout(() => setCopied(false), 1600)
    } catch {
      toast.err('复制失败：浏览器不允许访问剪贴板，可以手动选中后按 Ctrl+C')
    }
  }

  return (
    <div className="sh-set-input secret">
      <input
        className="mono"
        type={visible ? 'text' : 'password'}
        value={value}
        disabled={disabled}
        autoComplete="off"
        spellCheck={false}
        aria-label={label}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value.replace(/^\s+|\s+$/g, ''))}
        onBlur={() => onCommit?.()}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) onCommit?.()
        }}
      />
      <div className="tools">
        <button type="button" className={`eye${visible ? ' on' : ''}`} disabled={disabled}
          title={visible ? '隐藏 Key' : '显示 Key'} aria-label={visible ? '隐藏 Key' : '显示 Key'} aria-pressed={visible}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => setVisible((current) => !current)}>
          {visible ? <EyeOff size={14} /> : <Eye size={14} />}
        </button>
        <button type="button" className={`eye${copied ? ' done' : ''}${value ? '' : ' dim'}`} disabled={disabled}
          title={copied ? '已复制' : value ? '复制输入框里的 Key' : hasSaved ? '已保存的 Key 不能复制' : '先粘贴 Key'}
          aria-label="复制 Key"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => void copy()}>
          {copied ? <Check size={14} /> : <Copy size={14} />}
        </button>
      </div>
    </div>
  )
}

/** 已有渠道的 API Key：失焦或回车才保存，保存后清空输入框并提示「已保存」 */
function SecretInput({
  hasValue,
  onSave,
  disabled,
  placeholder,
  label = 'API Key',
}: {
  hasValue: boolean
  onSave: (value: string) => Promise<unknown>
  disabled?: boolean
  placeholder?: string
  label?: string
}) {
  const track = useContext(SaveContext)
  const [draft, setDraft] = useState('')
  const [problem, setProblem] = useState('')
  const [state, setState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle')
  const busy = useRef(false)
  const timer = useRef<number | null>(null)
  useEffect(() => () => {
    if (timer.current) window.clearTimeout(timer.current)
  }, [])

  function commit() {
    const clean = draft.trim()
    if (!clean || busy.current) return
    if (/\s/.test(clean)) {
      setProblem('Key 中间不应有空格或换行，请到厂商控制台重新复制')
      return
    }
    if (HAS_CJK.test(clean)) {
      setProblem('Key 里有中文字符，可能复制错了内容')
      return
    }
    setProblem('')
    busy.current = true
    setState('saving')
    void track(() => onSave(clean), label).then((ok) => {
      busy.current = false
      setState(ok ? 'saved' : 'error')
      if (ok) setDraft('')
      if (timer.current) window.clearTimeout(timer.current)
      if (ok) timer.current = window.setTimeout(() => setState('idle'), 3000)
    })
  }

  return (
    <div className="sh-set-keywrap">
      <KeyBox
        value={draft}
        label={label}
        hasSaved={hasValue}
        disabled={disabled || state === 'saving'}
        placeholder={placeholder || (hasValue ? '已配置 · 留空不修改，粘贴新 Key 即替换' : `粘贴 ${label}`)}
        onChange={(value) => {
          setDraft(value)
          setProblem('')
        }}
        onCommit={commit}
      />
      <small className={`sh-set-keystate ${problem ? 'error' : state}`}>
        {problem ? problem
          : state === 'saving' ? <><Spin size={11} />正在保存 Key…</>
            : state === 'saved' ? <><Check size={11} />Key 已保存，之后的请求立即使用新 Key</>
              : state === 'error' ? '保存失败，原因见底部状态栏；可以再按一次回车重试'
                : hasValue ? '已配置 · 出于安全不显示原 Key' : '尚未配置'}
      </small>
    </div>
  )
}

function Badge({ tone, children }: { tone: 'ok' | 'bad' | 'warn' | 'muted' | 'accent'; children: ReactNode }) {
  return <span className={`sh-set-badge ${tone}`}>{children}</span>
}

function Spin({ size = 13 }: { size?: number }) {
  return <LoaderCircle size={size} className="sh-set-spin" />
}

/* ======================================================================
   宿主：挂在 App 里，监听 openSettings 事件；直接访问 /settings 也打开它
   ====================================================================== */

export function SettingsModalHost() {
  const loc = useLocation()
  const nav = useNavigate()
  const [open, setOpen] = useState(false)
  const [closing, setClosing] = useState(false)
  const [modelLink, setModelLink] = useState('')
  const closeTimer = useRef<number | null>(null)
  const visitedModels = useRef(false)
  const [section, setSection] = useState<SettingsSection>(() => {
    const saved = readLocal(LAST_SECTION_KEY)
    return isSection(saved) ? resolveSection(saved, false) : 'models'
  })

  useEffect(() => {
    if (open && section === 'models') visitedModels.current = true
  }, [open, section])

  useEffect(() => {
    const onOpen = (event: Event) => {
      const next = (event as CustomEvent<{ section?: SettingsSection }>).detail?.section
      if (isSection(next)) setSection(resolveSection(next))
      if (closeTimer.current) {
        window.clearTimeout(closeTimer.current)
        closeTimer.current = null
      }
      setClosing(false)
      setOpen(true)
    }
    window.addEventListener(OPEN_SETTINGS_EVENT, onOpen)
    const unsubscribe = localDesktop && window.shotfilmDesktop?.onModelLink?.(code => {
      if (!/^[A-Z0-9]{16}$/.test(code)) return
      setModelLink(code)
      openSettings('models')
    })
    return () => {
      window.removeEventListener(OPEN_SETTINGS_EVENT, onOpen)
      if (unsubscribe) unsubscribe()
    }
  }, [])

  useEffect(() => {
    if (loc.pathname !== '/settings') return
    const next = new URLSearchParams(loc.search).get('section')
    if (isSection(next)) setSection(resolveSection(next))
    setOpen(true)
  }, [loc.pathname, loc.search])

  useEffect(() => () => {
    if (closeTimer.current) window.clearTimeout(closeTimer.current)
  }, [])

  /* 先播 0.15 秒淡出，再真正卸载；重复点「完成」/ Esc 不会重复触发 */
  function close() {
    if (closeTimer.current) return
    const leavingRoute = loc.pathname === '/settings'
    setClosing(true)
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = null
      setOpen(false)
      setModelLink('')
      setClosing(false)
      if (visitedModels.current) {
        visitedModels.current = false
        window.dispatchEvent(new Event(REFRESH_MODELS_EVENT))
      }
      if (leavingRoute) nav('/projects', { replace: true })
    }, 150)
  }

  if (!open) return null
  return (
    <SettingsModal
      closing={closing}
      modelLink={modelLink}
      section={section}
      onSection={(next) => {
        const target = resolveSection(next)
        if (target !== 'models') setModelLink('')
        setSection(target)
        writeLocal(LAST_SECTION_KEY, target)
      }}
      onClose={close}
    />
  )
}

/* 各分类的滚动位置：切换分类、关掉再打开都回到上次看的位置 */
const scrollMemo: Partial<Record<SettingsSection, number>> = {}

function SettingsModal({
  closing,
  modelLink,
  section,
  onSection,
  onClose,
}: {
  closing: boolean
  modelLink: string
  section: SettingsSection
  onSection: (next: SettingsSection) => void
  onClose: () => void
}) {
  const { user } = useAuth()
  const isAdmin = Boolean(user?.is_admin)
  const hasDesktopMcp = Boolean(window.shotfilmDesktop?.getMcpInfo)
  const rootRef = useRef<HTMLDivElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState('')
  useEffect(() => { if (modelLink) setQuery('') }, [modelLink])
  const [save, setSave] = useState<SaveState>({ state: 'idle' })
  const pending = useRef(0)
  const lastFailed = useRef<{ job: () => Promise<unknown>; label?: string } | null>(null)

  const track = useCallback<TrackFn>(async (job, label) => {
    pending.current += 1
    setSave({ state: 'saving' })
    try {
      await job()
      pending.current = Math.max(0, pending.current - 1)
      if (lastFailed.current?.job === job) lastFailed.current = null
      if (!pending.current) setSave(lastFailed.current ? { state: 'error', text: '有一项没保存成功，点「重试」再保存一次' } : { state: 'saved', at: Date.now() })
      return true
    } catch (error) {
      pending.current = Math.max(0, pending.current - 1)
      lastFailed.current = { job, label }
      setSave({ state: 'error', text: `${label ? `「${label}」` : ''}保存失败：${errorText(error)}` })
      return false
    }
  }, [])

  function retrySave() {
    const failed = lastFailed.current
    if (!failed || save.state === 'saving') return
    void track(failed.job, failed.label)
  }

  const available = SECTIONS.filter((item) => !SECTION_ALIAS[item.key] && (!item.admin || isAdmin) && (!item.desktop || hasDesktopMcp))
  const term = query.trim().toLowerCase()
  const visible = term
    ? available.filter((item) => `${groupOf(item.key).label} ${item.label} ${item.keywords}`.toLowerCase().includes(term))
    : available
  /* 要打开的子分类当前不可用（如浏览器里没有「智能体连接」）：先退到同一分组里能用的，再退到模型服务 */
  const current = available.some((item) => item.key === section)
    ? section
    : groupOf(section).members.find((key) => available.some((item) => item.key === key)) || 'models'

  /* 搜索时如果当前分类没命中，跳到第一个命中的分类（不记住，清空搜索就回原处） */
  const [searchSection, setSearchSection] = useState<SettingsSection | null>(null)
  useEffect(() => {
    if (!term) {
      setSearchSection(null)
      return
    }
    if (visible.some((item) => item.key === current)) setSearchSection(null)
    else if (visible[0]) setSearchSection(visible[0].key)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [term])
  const shown = searchSection || current
  const shownGroup = groupOf(shown)
  lastMember[shownGroup.key] = shown
  /* 分组里能看到的子分类（权限过滤后；搜索时只留命中的） */
  const membersOf = (group: GroupDef) => group.members
    .map((key) => (term ? visible : available).find((item) => item.key === key))
    .filter((item): item is SectionDef => Boolean(item))
  const visibleGroups = GROUPS.filter((group) => membersOf(group).length > 0)
  const shownMembers = membersOf(shownGroup)

  const shownRef = useRef(shown)
  useLayoutEffect(() => {
    const body = bodyRef.current
    shownRef.current = shown
    if (!body || (modelLink && shown === 'models')) return
    const target = scrollMemo[shown] || 0
    body.scrollTop = target
    if (!target) return
    /* 内容多是异步读取的：数据回来、高度够了再补滚一次 */
    const timers = [60, 200, 500, 900].map((ms) => window.setTimeout(() => {
      if (shownRef.current === shown && Math.abs(body.scrollTop - target) > 2) body.scrollTop = target
    }, ms))
    const stop = () => timers.forEach((id) => window.clearTimeout(id))
    /* 用户自己开始滚了就不再抢 */
    body.addEventListener('wheel', stop, { once: true, passive: true })
    return () => {
      stop()
      body.removeEventListener('wheel', stop)
    }
  }, [shown, modelLink])

  /* 打开时把焦点放进弹窗；关闭时还给原来的元素 */
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    window.setTimeout(() => searchRef.current?.focus(), 30)
    document.querySelectorAll<HTMLMediaElement>('video, audio').forEach((media) => media.pause())
    return () => {
      if (previous && document.contains(previous)) previous.focus()
    }
  }, [])

  /* 上面还压着别的弹窗（确认框）时，Esc 和 Tab 交给那个弹窗 */
  const nestedOpen = () => Boolean(document.querySelector('.sf-mask'))

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || nestedOpen()) return
      /* q1126z：下拉（ChipSelect / 模型选择器）或放大图开着时，Esc 先交给它们，不把整个设置关掉 */
      if (document.querySelector('.sf-cs-menu-portal, .mp-layer, .sf-lightbox')) return
      /* 搜索框有字、添加机器输入框里：Esc 先清空 / 收起，不关弹窗 */
      if ((event.target as HTMLElement | null)?.dataset?.escLocal) return
      event.preventDefault()
      event.stopPropagation()
      onClose()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onClose])

  function trapFocus(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'Tab' || nestedOpen()) return
    const root = rootRef.current
    if (!root) return
    const items = [...root.querySelectorAll<HTMLElement>(
      'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
    )].filter((element) => element.offsetParent !== null)
    if (!items.length) return
    const first = items[0]
    const last = items[items.length - 1]
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault()
      first.focus()
    }
  }

  const saveLabel =
    save.state === 'saving' ? <><Spin size={12} />正在保存…</>
      : save.state === 'saved' ? <><Check size={12} />已保存 · {new Date(save.at || Date.now()).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</>
        : save.state === 'error' ? <><TriangleAlert size={12} />{save.text}</>
          : '更改会自动保存'

  return createPortal(
    <div
      className={`sh-set-mask${closing ? ' out' : ''}`}
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        ref={rootRef}
        className="sh-set"
        role="dialog"
        aria-modal="true"
        aria-label="设置"
        onKeyDown={trapFocus}
      >
        <aside className="sh-set-nav">
          <h2>设置</h2>
          <label className="sh-set-search">
            <Search size={14} />
            <input
              ref={searchRef}
              value={query}
              placeholder="搜索设置"
              aria-label="搜索设置"
              data-esc-local={query ? '1' : undefined}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && query) {
                  event.preventDefault()
                  setQuery('')
                }
              }}
            />
            {query ? (
              <button type="button" aria-label="清空搜索" onClick={() => setQuery('')}><X size={12} /></button>
            ) : null}
          </label>
          <nav aria-label="设置分类">
            {visibleGroups.map((group, index) => {
              const members = membersOf(group)
              const on = group.key === shownGroup.key
              const remembered = lastMember[group.key]
              const target = members.find((item) => item.key === remembered)?.key || members[0].key
              return (
                <Fragment key={group.key}>
                  {group.tail && !visibleGroups[index - 1]?.tail && index > 0 ? <span className="sh-set-nav-sep" aria-hidden="true" /> : null}
                  <button
                    type="button"
                    className={on ? 'on' : ''}
                    aria-current={on ? 'page' : undefined}
                    title={members.length > 1 ? members.map((item) => item.label).join(' · ') : undefined}
                    onClick={() => {
                      setSearchSection(null)
                      onSection(target)
                    }}
                  >
                    <span className="ic">{group.icon}</span>
                    <QueryContext.Provider value={query}><Highlight text={group.label} /></QueryContext.Provider>
                  </button>
                </Fragment>
              )
            })}
            {!visible.length ? <div className="sh-set-empty">没有匹配「{query.trim()}」的设置</div> : null}
          </nav>
        </aside>

        <div className="sh-set-main">
          <header className="sh-set-head">
            <div className="sh-set-head-l">
              <h3>{shownGroup.label}</h3>
              {shownMembers.length > 1 ? (
                <div className="sh-set-subtabs" role="tablist" aria-label={`${shownGroup.label}的子分类`}>
                  {shownMembers.map((item) => (
                    <button
                      key={item.key}
                      type="button"
                      role="tab"
                      aria-selected={item.key === shown}
                      className={item.key === shown ? 'on' : ''}
                      onClick={() => {
                        setSearchSection(null)
                        onSection(item.key)
                      }}
                    >
                      <QueryContext.Provider value={query}><Highlight text={item.label} /></QueryContext.Provider>
                    </button>
                  ))}
                </div>
              ) : shownGroup.members.length > 1 && shownMembers[0] ? (
                /* 分组里只剩一项能用（权限 / 桌面版限制）：不出标签，直接写明是哪一项 */
                <span className="sh-set-head-sub">{shownMembers[0].label}</span>
              ) : null}
            </div>
            <button type="button" className="sh-set-x" aria-label="关闭设置" title="关闭（Esc）" onClick={onClose}>
              <X size={16} />
            </button>
          </header>
          <div className="sh-set-body" ref={bodyRef}
            onScroll={(event) => {
              scrollMemo[shownRef.current] = event.currentTarget.scrollTop
            }}>
            {term && !visible.length ? (
              <div className="sh-set-nores" role="status">
                <Search size={22} />
                <b>没有找到「{query.trim()}」相关的设置</b>
                <small>换个说法试试，比如「Key」「地址」「ComfyUI」「快捷键」「密码」</small>
                <button type="button" className="sh-set-btn sm" onClick={() => {
                  setQuery('')
                  searchRef.current?.focus()
                }}>清空搜索</button>
              </div>
            ) : (
            <>
            <p className="sh-set-desc">{SECTION_DESC[shown]}</p>
            <SaveContext.Provider value={track}>
              <QueryContext.Provider value={query}>
                {shown === 'account' ? <AccountSection /> : null}
                {shown === 'general' ? <GeneralSection isAdmin={isAdmin} /> : null}
                {shown === 'canvas' ? <CanvasSection onShortcuts={() => onSection('shortcuts')} /> : null}
                {shown === 'defaults' ? <NodesSection isAdmin={isAdmin} onModels={() => onSection('models')} /> : null}
                {shown === 'files' ? <FilesSection isAdmin={isAdmin} /> : null}
                {shown === 'models' ? <ModelsSection isAdmin={isAdmin} modelLink={modelLink} /> : null}
                {shown === 'prompts' && isAdmin ? <PromptsSection /> : null}
                {shown === 'agent' && hasDesktopMcp ? <AgentSection /> : null}
                {shown === 'diagnose' ? <DiagnoseSection isAdmin={isAdmin} onModels={() => onSection('models')} /> : null}
                {shown === 'shortcuts' ? <ShortcutsSection /> : null}
              </QueryContext.Provider>
            </SaveContext.Provider>
            </>
            )}
          </div>
          <footer className="sh-set-foot">
            <div className="sh-set-foot-l">
              <span className={`sh-set-status ${save.state}`} role="status" aria-live="polite" title={save.text}>
                {saveLabel}
              </span>
              {save.state === 'error' && lastFailed.current ? (
                <button type="button" className="sh-set-btn xs" onClick={retrySave}><RotateCcw size={11} />重试</button>
              ) : null}
            </div>
            <button type="button" className="sh-set-done" onClick={onClose}>完成</button>
          </footer>
        </div>
      </div>
    </div>,
    document.body,
  )
}

/* ======================================================================
   账号与资料
   ====================================================================== */

function AccountSection() {
  const { user, logout, patchUser } = useAuth()
  const toast = useToast()
  const ask = useAsk()
  const [oldPwd, setOldPwd] = useState('')
  const [newPwd, setNewPwd] = useState('')
  const [savingPwd, setSavingPwd] = useState(false)
  const [checking, setChecking] = useState(false)

  async function checkUpdate() {
    setChecking(true)
    try {
      await window.shotfilmDesktop?.checkForUpdates()
    } catch {
      toast.err('暂时无法检查更新，请稍后重试')
    } finally {
      setChecking(false)
    }
  }

  async function savePassword() {
    if (savingPwd) return
    if (!oldPwd || !newPwd) {
      toast.warn('请填写原密码和新密码')
      return
    }
    if (newPwd.length < 6) {
      toast.warn('新密码至少 6 位')
      return
    }
    setSavingPwd(true)
    try {
      await post('/users/me/password', { old_password: oldPwd, new_password: newPwd })
      setOldPwd('')
      setNewPwd('')
      toast.ok('密码已修改')
    } catch (error) {
      toast.err(errorText(error))
    } finally {
      setSavingPwd(false)
    }
  }

  return (
    <>
      <Group title="个人资料">
        {!localDesktop && <Row label="邮箱" hint="登录账号，不能修改">
          <div className="sh-set-input"><input value={user?.email || ''} disabled aria-label="邮箱" /></div>
        </Row>}
        <Row label="昵称" hint="显示在协作和任务记录里">
          <AutoInput
            label="昵称"
            value={user?.nickname || ''}
            placeholder="怎么称呼你"
            onSave={async (value) => {
              const out = await patch<{ user: NonNullable<typeof user> }>('/users/me', { nickname: value || null })
              patchUser(out.user)
            }}
          />
        </Row>
        {!localDesktop && <Row label="身份">
          <Badge tone={user?.is_admin ? 'accent' : 'muted'}>{user?.is_admin ? '管理员' : '普通用户'}</Badge>
        </Row>}
      </Group>

      {localDesktop ? <Group title="桌面版">
        <Row label="本机数据" hint="迁移项目时请使用首页的项目包导入和导出功能">
          <button type="button" className="sh-set-btn" onClick={() => void window.shotfilmDesktop?.openDataFolder?.()}>
            <FolderOpen size={13} />打开数据目录
          </button>
        </Row>
        <Row label="运行日志" hint="本地服务启动失败时可在这里查看原因">
          <button type="button" className="sh-set-btn" onClick={() => void window.shotfilmDesktop?.openLogFolder?.()}>查看日志</button>
        </Row>
        <Row label={`ShotFilm V${desktopVersion}`} hint="手动检查更新时需要联网">
          <button type="button" className="sh-set-btn" disabled={checking} onClick={() => void checkUpdate()}>
            {checking ? <Spin /> : <RefreshCw size={13} />}{checking ? '检查中…' : '检查更新'}
          </button>
        </Row>
      </Group> : <>
      <Group title="修改密码">
        <Row label="原密码">
          <div className="sh-set-input">
            <input type="password" value={oldPwd} autoComplete="current-password" aria-label="原密码" placeholder="输入当前密码" onChange={(event) => setOldPwd(event.target.value)} />
          </div>
        </Row>
        <Row label="新密码" hint="至少 6 位">
          <div className="sh-set-input">
            <input type="password" value={newPwd} autoComplete="new-password" aria-label="新密码" placeholder="至少 6 位"
              className={newPwd && newPwd.length < 6 ? 'bad' : ''}
              onChange={(event) => setNewPwd(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) void savePassword()
              }} />
            {newPwd && newPwd.length < 6 ? <small className="err">还差 {6 - newPwd.length} 位</small> : null}
          </div>
        </Row>
        <div className="sh-set-actions">
          {!savingPwd && (!oldPwd || !newPwd) ? <small className="sh-set-muted">填好原密码和新密码后才能点「更新密码」</small> : null}
          <button type="button" className="sh-set-btn" disabled={savingPwd || !oldPwd || !newPwd} onClick={() => void savePassword()}
            title={savingPwd ? '正在保存…' : !oldPwd || !newPwd ? '先填写原密码和新密码' : undefined}>
            {savingPwd ? <Spin /> : null}更新密码
          </button>
        </div>
      </Group>

      <Group title="退出登录">
        <Row label="退出当前账号" hint="只清除这台电脑上的登录状态，不影响已生成的素材">
          <button type="button" className="sh-set-btn danger" onClick={() => void (async () => {
            const yes = await ask.confirm({ title: '退出登录？', body: '退出后需要重新输入账号密码。', okText: '退出' })
            if (yes) void logout()
          })()}>
            <LogOut size={13} />退出登录
          </button>
        </Row>
      </Group>
      </>}
    </>
  )
}

/* ======================================================================
   站点配置（/admin/settings）：分组表单，生成默认值 / 品牌 / 上传等都在这里
   ====================================================================== */

type SiteItem = {
  key: string
  label: string
  type: 'text' | 'number' | 'boolean'
  value: string | number | boolean
  default: string | number | boolean
  overridden: boolean
}
type SiteGroup = { group: string; items: SiteItem[] }

function useSiteSettings(enabled: boolean) {
  const [groups, setGroups] = useState<SiteGroup[] | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    if (!enabled) return
    let alive = true
    get<{ groups: SiteGroup[] }>('/admin/settings')
      .then((out) => alive && setGroups(out.groups || []))
      .catch((err) => alive && setError(errorText(err)))
    return () => {
      alive = false
    }
  }, [enabled])
  const saveItem = useCallback(async (key: string, value: unknown) => {
    const out = await post<{ settings: { groups: SiteGroup[] } }>('/admin/settings', { updates: { [key]: value } })
    setGroups(out.settings?.groups || null)
  }, [])
  const item = useCallback(
    (key: string) => groups?.flatMap((group) => group.items).find((row) => row.key === key),
    [groups],
  )
  return { groups, error, saveItem, item }
}

const SITE_HINTS: Record<string, string> = {
  ark_mock: '开启后，「跟随全局」的渠道只返回演示素材、不调用真实模型；正式出片请关闭',
  model_text: '没在节点或项目里选模型时使用',
  model_image: '没在节点或项目里选模型时使用',
  model_video: '没在节点或项目里选模型时使用',
  image_default_size: '如 1K / 2K / 4K',
  image_default_ratio: '如 1:1 / 16:9 / 9:16',
  video_default_resolution: '如 480p / 720p / 1080p',
  video_default_ratio: '如 16:9 / 9:16',
  upload_max_mb: '单个文件上传的大小上限',
  public_base_url: '生成的文件链接用这个地址拼接，局域网或公网访问时要改成对应地址',
  brand_slogan: '显示在登录页',
}

function SiteField({ row, onSave }: { row: SiteItem; onSave: (key: string, value: unknown) => Promise<void> }) {
  const track = useContext(SaveContext)
  const label = row.label.replace(/（无 Key 时开）/, '')
  const resetButton = row.overridden && String(row.value) !== String(row.default) ? (
    <button type="button" className="sh-set-link" title={`恢复默认值：${String(row.default)}`}
      onClick={() => void track(() => onSave(row.key, row.default), label)}>
      <RotateCcw size={11} />恢复默认
    </button>
  ) : null
  if (row.type === 'boolean') {
    return (
      <Row label={label === 'Mock 模式' ? '演示模式（全局）' : label} hint={SITE_HINTS[row.key]}>
        <div className="sh-set-inline">
          {resetButton}
          <Toggle label={label} checked={Boolean(row.value)} onChange={(next) => void track(() => onSave(row.key, next), label)} />
        </div>
      </Row>
    )
  }
  return (
    <Row label={label} hint={SITE_HINTS[row.key]}>
      <div className="sh-set-inline">
        {resetButton}
        <AutoInput
          label={label}
          type={row.type === 'number' ? 'number' : 'text'}
          mono={row.key.startsWith('model_') || row.key === 'public_base_url'}
          value={String(row.value ?? '')}
          placeholder={String(row.default ?? '') ? `默认：${String(row.default)}` : `填写${label}`}
          validate={(value) => {
            if (row.type === 'number' && (value === '' || !Number.isFinite(Number(value)) || Number(value) < 0)) return '请输入不小于 0 的数字'
            if (row.key === 'public_base_url') return value ? checkUrl(value) : '对外地址不能为空'
            return ''
          }}
          onSave={(value) => onSave(row.key, row.type === 'number' ? Number(value) : value)}
        />
      </div>
    </Row>
  )
}

function SiteGroupBlock({ title, keys, site }: { title: string; keys: string[]; site: ReturnType<typeof useSiteSettings> }) {
  const rows = keys.map((key) => site.item(key)).filter((row): row is SiteItem => Boolean(row))
  if (!rows.length) return null
  return (
    <Group title={title}>
      {rows.map((row) => <SiteField key={row.key} row={row} onSave={site.saveItem} />)}
    </Group>
  )
}

function SiteState({ site }: { site: ReturnType<typeof useSiteSettings> }) {
  if (site.error) return <div className="sh-set-note bad">读取站点配置失败：{site.error}</div>
  if (!site.groups) return <div className="sh-set-loading"><Spin />正在读取站点配置…</div>
  return null
}

/* ======================================================================
   常规
   ====================================================================== */

function GeneralSection({ isAdmin }: { isAdmin: boolean }) {
  const site = useSiteSettings(isAdmin)
  const [health, setHealth] = useState<{ ok: boolean; version?: string } | null>(null)
  useEffect(() => {
    get<{ ok: boolean; version?: string }>('/health').then(setHealth).catch(() => setHealth({ ok: false }))
  }, [])

  return (
    <>
      <Group title="版本">
        <Row label={desktopVersion ? '桌面版' : '前端版本'}><span className="sh-set-mono">V{desktopVersion || pkg.version}</span></Row>
        <Row label="后端服务" hint={health && !health.ok ? `连不上后端：${restartHint()}` : undefined}>
          {health === null ? <Spin /> : health.ok ? <Badge tone="ok">运行中{health.version ? ` · V${health.version}` : ''}</Badge> : <Badge tone="bad">未连接</Badge>}
        </Row>
      </Group>
      {/* q1126u：原来这里有「任务浮窗位置 → 恢复默认位置」，但那个右下角浮窗（LiveTasksDock）现在全站都没用上，
          点了没有任何效果，按本弹窗「只放真实能生效的设置」的规矩去掉；任务进度看右上角的铃铛 */}
      {isAdmin ? (
        <>
          <SiteState site={site} />
          <SiteGroupBlock title="站点名称" keys={['brand_name', 'brand_name_cn', 'brand_slogan']} site={site} />
        </>
      ) : null}
    </>
  )
}

/* ======================================================================
   画布与对齐（只放这台电脑上真的会生效的偏好）
   ====================================================================== */

function CanvasSection({ onShortcuts }: { onShortcuts: () => void }) {
  const toast = useToast()
  const [tabCount, setTabCount] = useState(() => {
    try {
      const raw = JSON.parse(readLocal('sh.canvasTabs', '[]'))
      return Array.isArray(raw) ? raw.length : 0
    } catch {
      return 0
    }
  })

  return (
    <>
      <Group title="界面">
        <Row label="已打开的画布标签" hint={`顶栏当前有 ${tabCount} 个画布标签。清空不会删除任何画布，只是关掉标签`}>
          <button type="button" className="sh-set-btn" disabled={!tabCount} title={tabCount ? undefined : '现在没有打开的画布标签'} onClick={() => {
            writeLocal('sh.canvasTabs', '[]')
            window.dispatchEvent(new CustomEvent(CANVAS_TABS_RESET_EVENT))
            setTabCount(0)
            toast.ok('画布标签已清空')
          }}>
            清空标签
          </button>
        </Row>
      </Group>
      <Group title="保存">
        <Row label="自动保存" hint="画布上的每次移动、连线和编辑都会在停顿后自动保存，顶栏标签上的小圆点显示保存状态">
          <Badge tone="ok">始终开启</Badge>
        </Row>
        <Row label="快捷键" hint="撤销、复制、平移、适应画布等">
          <button type="button" className="sh-set-btn" onClick={onShortcuts}><Keyboard size={13} />查看快捷键</button>
        </Row>
      </Group>
    </>
  )
}

/* ======================================================================
   生成默认值（管理员，站点级）
   ====================================================================== */

function NodesSection({ isAdmin, onModels }: { isAdmin: boolean; onModels: () => void }) {
  const track = useContext(SaveContext)
  const site = useSiteSettings(isAdmin)
  const [railOpen, setRailOpen] = useState(() => readLocal('sf_canvas_node_rail_open') !== '0')
  return (
    <>
      <Group title="节点栏">
        <Row label="节点栏默认展开" hint="打开画布时左侧节点列表是否展开；在画布里手动收起 / 展开也会记住（只保存在这台电脑上）">
          <Toggle label="节点栏默认展开" checked={railOpen} onChange={(next) => {
            setRailOpen(next)
            void track(async () => writeLocal('sf_canvas_node_rail_open', next ? '1' : '0'), '节点栏默认展开')
          }} />
        </Row>
      </Group>
      {isAdmin ? (
        <>
          <SiteState site={site} />
          <Group title="默认模型">
            <div className="sh-set-note">默认模型在「服务与模型」顶部的「当前使用」里切换（文本、图像、音频各一个）；视频在项目里选 ComfyUI 工作流或视频模型。在节点上单独选的模型总是优先。</div>
            <div className="sh-set-actions">
              <button type="button" className="sh-set-btn sm" onClick={onModels}><Server size={12} />去切换默认模型</button>
            </div>
          </Group>
          <SiteGroupBlock title="图片节点" keys={['image_default_size', 'image_default_ratio', 'image_default_count']} site={site} />
          <SiteGroupBlock title="视频节点" keys={['video_default_resolution', 'video_default_ratio', 'video_default_duration']} site={site} />
          <SiteGroupBlock title="演示模式" keys={['ark_mock']} site={site} />
        </>
      ) : (
        <Group title="新建节点的默认参数">
          <div className="sh-set-note">默认模型、尺寸、时长是站点级设置，由管理员统一配置；在节点上单独选的参数总是优先。</div>
          <div className="sh-set-actions">
            <button type="button" className="sh-set-btn sm" onClick={onModels}><Server size={12} />去「服务与模型」</button>
          </div>
        </Group>
      )}
    </>
  )
}

/* ======================================================================
   文件与保存
   ====================================================================== */

function FilesSection({ isAdmin }: { isAdmin: boolean }) {
  const site = useSiteSettings(isAdmin)
  return (
    <>
      {isAdmin ? (
        <>
          <SiteState site={site} />
          <SiteGroupBlock title="上传与访问" keys={['upload_max_mb', 'public_base_url']} site={site} />
        </>
      ) : null}
      <Group title="项目文件">
        <Row label="自动保存" hint="剧本、素材、分镜和画布都实时保存在本机后端，关掉页面不会丢">
          <Badge tone="ok">始终开启</Badge>
        </Row>
        <Row label="项目包" hint="首页项目卡片「⋯」里可以复制项目、收集项目（导出 .aicpkg）；「导入项目」可导入 .aicpkg，也能直接把文件拖到首页">
          <Badge tone="muted">在首页操作</Badge>
        </Row>
      </Group>
    </>
  )
}

/* ======================================================================
   服务与模型：顶部「当前使用」四格 + 左列服务列表（已添加 / 可添加）+ 右侧详情（ComfyUI 也在这里）
   ====================================================================== */

type SceneKey = 'text' | 'image' | 'video' | 'audio'

type Preset = {
  id: string
  key: string
  name: string
  protocol: 'ark' | 'openai' | 'muse2api'
  base_url: string
  abbr: string
  scenes: SceneKey[]
  hint: string
  keyLabel?: string
}

/* 只放后端协议真的支持的厂商（ark / OpenAI 兼容 / Muse 桥接），地址都是官方公开的 */
const PRESETS: Preset[] = [
  { id: 'preset:ark', key: 'ark', name: '火山方舟', protocol: 'ark', base_url: 'https://ark.cn-beijing.volces.com/api/v3', abbr: '火', scenes: ['text', 'image', 'video', 'audio'], hint: '豆包文本 / Seedream 生图 / Seedance 视频，在火山方舟控制台创建 API Key' },
  { id: 'preset:dashscope', key: 'dashscope', name: '阿里云百炼', protocol: 'openai', base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1', abbr: '百', scenes: ['text', 'image', 'video'], hint: '通义千问等模型，走 OpenAI 兼容接口，在百炼控制台创建 API Key' },
  { id: 'preset:openai', key: 'openai', name: 'OpenAI 兼容格式', protocol: 'openai', base_url: '', abbr: 'AI', scenes: ['text', 'image'], hint: '任何提供 /v1/models、/v1/chat/completions 的服务都可以接' },
  { id: 'preset:relay', key: 'relay', name: '自定义中转站', protocol: 'openai', base_url: '', abbr: 'CP', scenes: ['text', 'image', 'video', 'audio'], hint: '第三方中转（OpenAI 兼容格式），填中转站给你的地址和 Key' },
  { id: 'preset:muse', key: 'muse', name: 'Muse 网页桥接', protocol: 'muse2api', base_url: 'http://127.0.0.1:18610/v1', abbr: 'MU', scenes: ['text', 'image', 'video'], hint: '本机运行的 Muse 桥接程序，填它显示的桥接密钥', keyLabel: '桥接密钥' },
]

const PROTOCOL_OPTIONS = [
  { value: 'openai', label: 'OpenAI 兼容' },
  { value: 'ark', label: '火山方舟（Ark）' },
  { value: 'muse2api', label: 'Muse 网页桥接' },
]

type ComfyInstance = {
  id: string
  name: string
  scope: 'local' | 'lan' | 'remote'
  base_url: string
  enabled: boolean
  status: string
  queue_length: number
  tags: string[]
  last_seen_at?: string | null
  /** 地址是 *.chenyu.cn 的云机 / 晨羽智云 Key 填没填（打磨 7） */
  chenyu?: boolean
  chenyu_key_set?: boolean
  /** 打磨 8：云平台托管的云机（目前只有 chenyu；手填地址的机器是 null） */
  cloud_provider?: string | null
  cloud_instance_id?: string | null
}
type ComfyWorkflowLite = { id: string; name: string; output_type: string }
type TestState = { testing?: boolean; result?: ProviderTestResult; ms?: number }

/** ComfyUI 机器和工作流：模型服务页和 ComfyUI 页共用 */
function useComfyData() {
  const [instances, setInstances] = useState<ComfyInstance[]>([])
  const [workflows, setWorkflows] = useState<ComfyWorkflowLite[]>([])
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState('')
  const reload = useCallback(async () => {
    setLoaded(false)
    try {
      const [instanceOut, workflowOut] = await Promise.all([
        get<{ items: ComfyInstance[] }>('/comfy/instances'),
        get<{ items: ComfyWorkflowLite[] }>('/comfy/workflows'),
      ])
      setInstances(instanceOut.items || [])
      setWorkflows((workflowOut.items || []).map((item) => ({ id: item.id, name: item.name, output_type: item.output_type })))
      setError('')
    } catch (err) {
      setError(errorText(err))
    } finally {
      setLoaded(true)
    }
  }, [])
  useEffect(() => {
    void reload()
  }, [reload])
  return { instances, workflows, loaded, error, reload }
}

/** ComfyUI 测试失败：把后端透传的英文异常翻成一句原因 + 一句怎么办 */
function explainComfyFailure(raw: string | undefined, isLocal: boolean): { reason: string; fix: string } {
  const text = String(raw || '')
  const localFix = '请启动本机 ComfyUI，核对上方端口与启动窗口显示的端口一致，再点「测试连接」'
  const cloudFix = '在云平台确认机器已开机、ComfyUI 已启动；云机重新开机后地址可能会变（例如 gz15 变成 gz14），复制最新地址后点「改地址」'
  const fix = isLocal ? localFix : cloudFix
  if (!text) return { reason: isLocal ? '本机 ComfyUI 没有响应' : '云端 ComfyUI 没有响应', fix }
  /* 连不上的是 ShotFilm 自己的后端（重启中 / 没启动），不是 ComfyUI */
  if (/后端/.test(text)) return { reason: text, fix: '先启动 ShotFilm 后端（双击 _check_and_run.cmd），等页面恢复后再点「测试连接」' }
  if (/timeout|timed out|超时/i.test(text)) return { reason: '连接超时：几秒内没有响应', fix: isLocal ? localFix : '云机可能还在启动或网络较慢，等一会儿再测；地址变了请粘贴新的' }
  if (!isLocal && /\b404\b|not found/i.test(text)) return { reason: '云平台返回 404：机器可能已关机，或访问地址已过期', fix: cloudFix }
  if (/\b404\b|not found/i.test(text)) return { reason: '地址能打开，但不是 ComfyUI 接口（404）', fix: '地址只保留到端口即可，例如 http://127.0.0.1:8188，不要带 /prompt 之类的路径' }
  if (/\b40[13]\b|unauthori|forbidden/i.test(text)) return { reason: '访问被拒绝：需要登录或令牌', fix: '请确认 ShotFilm 可以访问该接口。地址栏不会保存网址中的登录参数。' }
  if (/\b50[234]\b|bad gateway|service unavailable|gateway/i.test(text)) return { reason: '云平台网关返回错误：ComfyUI 可能还没启动完', fix: cloudFix }
  if (/ssl|certificate|tls/i.test(text)) return { reason: 'HTTPS 证书校验失败', fix: '确认地址是 https 且证书有效，或改用平台提供的另一个地址' }
  if (/getaddrinfo|name or service|nodename|name resolution|dns/i.test(text)) return { reason: '域名解析失败：找不到这个地址', fix: isLocal ? '检查地址拼写' : '检查地址拼写；云机重新开机后地址可能会变（例如 gz15 变成 gz14），复制最新地址后点「改地址」' }
  if (/refused|all connection attempts failed|connect/i.test(text)) return { reason: '连不上这个地址：对应端口上没有服务', fix }
  if (/json|expecting value|decode/i.test(text)) return { reason: '地址有响应，但返回的不是 ComfyUI 数据', fix: '确认地址指向 ComfyUI 本身，而不是登录页或其他网页' }
  if (HAS_CJK.test(text)) return { reason: text, fix }
  return { reason: '没连上 ComfyUI', fix }
}

type Vendor =
  | { id: string; kind: 'provider'; name: string; abbr: string; scenes: SceneKey[]; provider: ProviderInfo }
  | { id: string; kind: 'preset'; name: string; abbr: string; scenes: SceneKey[]; preset: Preset }
  | { id: 'comfy'; kind: 'comfy'; name: string; abbr: string; scenes: SceneKey[] }

function abbrOf(name: string) {
  const ascii = name.replace(/[^A-Za-z0-9]/g, '')
  if (ascii.length >= 2) return ascii.slice(0, 2).toUpperCase()
  return name.trim().slice(0, 1) || '?'
}

const SCENE_FROM_ENTRY: Record<string, SceneKey> = {
  text_generation: 'text',
  image_generation: 'image',
  video_generation: 'video',
  audio_generation: 'audio',
}

/** 渠道连接测试失败时：一句原因 + 一句怎么办（按「先排除自己这边，再看厂商」的顺序判断） */
function explainProviderFailure(result: ProviderTestResult): { reason: string; fix: string } {
  const status = Number(result.status || 0)
  const raw = result.error || ''
  /* 连不上的是 ShotFilm 自己的后端（重启中 / 没启动），不是厂商 */
  if (!status && /后端/.test(raw)) {
    return { reason: raw, fix: '先启动 ShotFilm 后端（双击 _check_and_run.cmd），等页面恢复后再点「测试连接」' }
  }
  if (!status && /登录已过期/.test(raw)) {
    return { reason: '登录已过期', fix: '刷新页面重新登录后，再点「测试连接」' }
  }
  if (result.has_key === false) {
    return { reason: '还没有填 API Key', fix: '在上面粘贴 API Key 后再测试' }
  }
  if (result.provider_key === 'codex-local') {
    if (status === 422) return { reason: '找不到本机 Codex 程序', fix: '检查后端 CODEX_IMAGE_BIN 指向的程序是否存在，修改配置后重启后端' }
    if (status === 404) return { reason: '本机 Codex 接口或密钥不匹配', fix: '检查本机地址是否以 /api/v1/codex-image 结尾，并确认渠道密钥与 CODEX_IMAGE_TOKEN 一致' }
    return { reason: '本机 Codex 连接失败', fix: '检查 ShotFilm 后端是否已启动，确认本机地址和端口后重试' }
  }
  if (status === 402 || /insufficient|quota|balance|余额|欠费|额度不足/i.test(raw)) {
    return { reason: `厂商账户余额或额度不足${status ? `（${status}）` : ''}`, fix: '到厂商控制台查看余额 / 套餐额度；处理好后再点「测试连接」' }
  }
  if (status === 401 || /unauthor|invalid.*key|incorrect.*key|api key/i.test(raw)) {
    return { reason: `API Key 不对或已失效${status ? `（${status}）` : ''}`, fix: '到厂商控制台重新复制 Key（注意不要多复制空格），粘贴到上面的 API Key 框' }
  }
  if (status === 403 || /forbidden|permission|not allowed|未开通/i.test(raw)) {
    return { reason: `Key 有效，但没有权限${status ? `（${status}）` : ''}`, fix: '到厂商控制台确认已开通对应模型 / 服务，子账号要授予调用权限' }
  }
  if (status === 404) {
    return { reason: '地址路径不对（404）', fix: '检查 Base URL：OpenAI 兼容一般以 /v1 结尾，火山方舟以 /api/v3 结尾' }
  }
  if (status === 400 || status === 422) {
    return { reason: `厂商拒绝了测试请求（${status}）`, fix: '一般是协议类型选错了：确认这个渠道的「协议」和厂商文档一致，Base URL 也要对应' }
  }
  if (status === 429) {
    return { reason: '请求太频繁（429）', fix: '等 1 分钟再测；一直这样请到厂商控制台检查限流设置' }
  }
  if (status >= 500) {
    return { reason: `厂商服务暂时出错（${status}）`, fix: '一般是对方的问题，过几分钟再测；中转服务可以问一下服务方' }
  }
  if (/<!doctype|<html/i.test(raw)) {
    return { reason: '地址返回的是网页，不是接口', fix: 'Base URL 要填 API 地址（文档里写的 base_url），不是厂商官网或控制台地址' }
  }
  if (/timeout|timed out|超时/i.test(raw)) {
    return { reason: '连接超时：很久没有响应', fix: '检查网络和代理；国外服务一般要开代理才能访问，开了再测' }
  }
  if (/proxy/i.test(raw)) {
    return { reason: '代理连不上', fix: '检查代理软件是否开着、代理地址和端口是否正确' }
  }
  if (/ssl|certificate|tls/i.test(raw)) {
    return { reason: 'HTTPS 证书校验失败', fix: '确认 Base URL 是 https 且域名正确；公司网络 / 代理拦截证书时换个网络再试' }
  }
  if (/getaddrinfo|name or service|nodename|resolve|dns/i.test(raw)) {
    return { reason: '域名解析失败：找不到这个地址', fix: '检查 Base URL 拼写；能在浏览器里打开再测' }
  }
  if (/connect|refused|unreachable|network/i.test(raw)) {
    return { reason: '连不上这个地址', fix: '检查 Base URL 是否拼写正确、能否在浏览器里打开，以及网络 / 代理' }
  }
  const friendly = friendlyUpstreamError(raw)
  return { reason: friendly.text || '没连上', fix: result.hint && HAS_CJK.test(result.hint) ? result.hint : '检查地址和 Key 后再试一次；还不行到「错误诊断」复制诊断信息' }
}

/** /models/available 返回的一条模型（只取设置页用得到的字段） */
type AvailableModel = {
  model_str: string
  name: string
  provider_key: string
  is_default?: boolean
  is_winner?: boolean
  available?: boolean
  unavailable_reason?: string | null
  capabilities?: Record<string, unknown> | null
}
type BadgeTone = 'ok' | 'bad' | 'warn' | 'muted' | 'accent'
type SceneUse = {
  tone: BadgeTone
  badge: string
  name: string
  sub: string
  runtimeLabel?: string
  retry?: () => void
  vendor: string
  choices: Array<{ value: string; label: string; meta?: string }>
  value: string
}

const SCENE_ORDER: Array<{ key: SceneKey; api: string; label: string }> = [
  { key: 'text', api: 'text_generation', label: '文本' },
  { key: 'image', api: 'image_generation', label: '图像' },
  { key: 'video', api: 'video_generation', label: '视频' },
  { key: 'audio', api: 'audio_generation', label: '音频' },
]
const SCENE_LABEL: Record<SceneKey, string> = { text: '文本', image: '图像', video: '视频', audio: '音频' }

function ModelsSection({ isAdmin, modelLink }: { isAdmin: boolean; modelLink: string }) {
  const toast = useToast()
  const track = useContext(SaveContext)
  const [providers, setProviders] = useState<ProviderInfo[] | null>(null)
  const [mockModes, setMockModes] = useState<Array<{ key: string; label: string }>>([])
  const [globalMock, setGlobalMock] = useState(false)
  const [scenesByProvider, setScenesByProvider] = useState<Record<string, SceneKey[]>>({})
  const [entryIds, setEntryIds] = useState<Record<string, string>>({})
  const [usage, setUsage] = useState<Partial<Record<SceneKey, AvailableModel[] | null>>>({})
  const usageRequests = useRef<Partial<Record<SceneKey, number>>>({})
  const comfy = useComfyData()
  const { instances, workflows } = comfy
  const loadComfy = comfy.reload
  const [loadError, setLoadError] = useState('')
  const [selectedId, setSelectedId] = useState(() => readLocal(LAST_VENDOR_KEY))
  const [tests, setTests] = useState<Record<string, TestState>>({})
  const [configuring, setConfiguring] = useState<'Codex' | 'Gemini'>()
  const [setupError, setSetupError] = useState('')
  const [geminiSession, setGeminiSession] = useState(0)
  const detailRef = useRef<HTMLDivElement>(null)

  const loadProviders = useCallback(async () => {
    try {
      const out = await get<ListOut<ProviderInfo> & { mock_modes?: Array<{ key: string; label: string }>; global_mock?: boolean }>('/models/providers')
      setProviders(out.items || [])
      setMockModes(out.mock_modes || [])
      setGlobalMock(Boolean(out.global_mock))
      setLoadError('')
    } catch (error) {
      setLoadError(errorText(error))
      setProviders((current) => current || [])
    }
  }, [])

  /* 「当前使用」：每个场景实际生效的模型（is_winner = 不选模型时真正用的那条） */
  const loadUsage = useCallback(async (only?: SceneKey) => {
    if (only) setUsage((current) => ({ ...current, [only]: undefined }))
    await Promise.all(SCENE_ORDER.map(async ({ key, api }) => {
      if (only && key !== only) return
      const request = (usageRequests.current[key] || 0) + 1
      usageRequests.current[key] = request
      const out = await get<{ models?: AvailableModel[] }>('/models/available', { scene: api }).catch(() => null)
      if (request !== usageRequests.current[key]) return
      // 个人桌面模型只能在项目或节点选择，不进入全站默认模型列表。
      const models = Array.isArray(out?.models)
        ? out.models.filter(m => m.provider_key !== 'gemini-personal' && m.provider_key !== 'codex-personal') : null
      setUsage((current) => ({ ...current, [key]: models }))
    }))
  }, [])

  const loadEntries = useCallback(async () => {
    if (!isAdmin) return
    try {
      const out = await get<{ items: Array<{ id: string; provider_key: string; scene: string; model_str: string }> }>('/models/entries')
      const map: Record<string, Set<SceneKey>> = {}
      const ids: Record<string, string> = {}
      for (const entry of out.items || []) {
        if (entry.model_str) ids[entry.model_str] = entry.id
        const scene = SCENE_FROM_ENTRY[entry.scene]
        if (!scene) continue
        ;(map[entry.provider_key] ||= new Set()).add(scene)
      }
      setScenesByProvider(Object.fromEntries(Object.entries(map).map(([key, set]) => [key, [...set]])))
      setEntryIds(ids)
    } catch {
      /* 读不到模型目录只影响「有哪些能力」的小字，不挡主流程 */
    }
  }, [isAdmin])

  /* 渠道改了（填 Key、停用、删除）：当前使用和能力小字一起刷新 */
  const refreshAll = useCallback(async () => {
    await Promise.all([loadProviders(), loadUsage(), loadEntries()])
  }, [loadProviders, loadUsage, loadEntries])

  useEffect(() => {
    void refreshAll()
  }, [refreshAll])

  const vendors = useMemo<Vendor[]>(() => {
    const list: Vendor[] = []
    const known = new Set((providers || []).map((item) => item.key))
    const knownUrls = new Set((providers || []).map((item) => (item.base_url || '').replace(/\/+$/, '')))
    for (const provider of providers || []) {
      list.push({
        id: `provider:${provider.key}`,
        kind: 'provider',
        name: provider.name,
        abbr: abbrOf(provider.name),
        scenes: scenesByProvider[provider.key] || [],
        provider,
      })
    }
    list.push({ id: 'comfy', kind: 'comfy', name: 'ComfyUI', abbr: 'CU', scenes: ['image', 'video'] })
    for (const preset of PRESETS) {
      if (known.has(preset.key)) continue
      if (preset.base_url && knownUrls.has(preset.base_url.replace(/\/+$/, ''))) continue
      list.push({ id: preset.id, kind: 'preset', name: preset.name, abbr: preset.abbr, scenes: preset.scenes, preset })
    }
    return list
  }, [providers, scenesByProvider])

  const selected = vendors.find((vendor) => vendor.id === selectedId) ||
    vendors.find((vendor) => vendor.kind === 'provider' && vendor.provider.active) ||
    vendors[0]

  const select = useCallback((id: string) => {
    setSelectedId(id)
    writeLocal(LAST_VENDOR_KEY, id)
    /* 窄屏时详情排在列表下面，滚过去；宽屏两栏并排时这一步不会动 */
    window.setTimeout(() => detailRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }), 40)
  }, [])

  /* openSettings('comfy') 这类旧入口：弹窗已经开着时也切到对应服务 */
  useEffect(() => {
    const onVendor = (event: Event) => {
      const vendor = (event as CustomEvent<{ vendor?: string }>).detail?.vendor
      if (vendor) select(vendor)
    }
    window.addEventListener(SETTINGS_VENDOR_EVENT, onVendor)
    return () => window.removeEventListener(SETTINGS_VENDOR_EVENT, onVendor)
  }, [select])

  const testingKeys = useRef(new Set<string>())
  async function testProvider(key: string): Promise<ProviderTestResult> {
    /* 同一个渠道正在测时，再点不会重复发请求 */
    if (testingKeys.current.has(key)) return { ok: false, error: '正在测试中，请稍候' }
    testingKeys.current.add(key)
    const started = performance.now()
    setTests((current) => ({ ...current, [key]: { ...current[key], testing: true } }))
    try {
      const result = await withTimeout(post<ProviderTestResult>(`/models/providers/${key}/test`), 45000)
      setTests((current) => ({ ...current, [key]: { result, ms: performance.now() - started } }))
      return result
    } catch (error) {
      const result: ProviderTestResult = { ok: false, error: errorText(error) }
      setTests((current) => ({ ...current, [key]: { result, ms: performance.now() - started } }))
      return result
    } finally {
      testingKeys.current.delete(key)
    }
  }

  async function setDefault(scene: SceneKey, modelStr: string) {
    const id = entryIds[modelStr]
    if (!id) {
      toast.err('没找到这个模型的目录记录，到对应服务详情的「模型」一节里设为默认')
      return
    }
    const ok = await track(() => patch(`/models/entries/${id}`, { is_default: true }), `默认${SCENE_LABEL[scene]}模型`)
    if (ok) await loadUsage()
  }

  async function setupLocal(name: 'Codex' | 'Gemini') {
    if (configuring) return
    const codex = name === 'Codex'
    const key = codex ? 'codex-local' : 'gemini-desktop'
    setConfiguring(name)
    setSetupError('')
    try {
      const info = await post<{ connected: boolean }>(
        codex ? '/models/desktop-codex' : '/models/desktop-gemini', codex ? {} : { action: 'setup' },
      )
      await refreshAll()
      if (!codex) setGeminiSession(n => n + 1)
      setTests(current => ({ ...current, [key]: {} }))
      select('provider:' + key)
      if (info.connected) {
        window.dispatchEvent(new Event(REFRESH_MODELS_EVENT))
        toast.ok(name + ' 已连接，可在模型选择器中使用')
      }
    } catch (error) {
      setSetupError(errorText(error))
    } finally {
      setConfiguring(undefined)
    }
  }

  if (providers === null) return <div className="sh-set-loading"><Spin />正在读取模型服务…</div>

  const providerOf = (key: string) => providers.find((item) => item.key === key)
  const isMock = (provider?: ProviderInfo) => Boolean(provider && (provider.mock_mode === 'on' || (provider.mock_mode === 'auto' && globalMock)))
  const onlineCount = instances.filter((item) => item.status === 'online').length
  const videoFlows = workflows.filter((item) => item.output_type === 'video')

  function firstVendorFor(scene: SceneKey) {
    return vendors.find((vendor) => vendor.kind === 'preset' && vendor.scenes.includes(scene))?.id || 'comfy'
  }

  function sceneUse(scene: SceneKey): SceneUse {
    const models = usage[scene]
    const empty = { choices: [], value: '' }
    const pending: SceneUse = { ...empty, tone: 'muted', badge: '读取中', name: '…', sub: '', vendor: '' }
    const failed: SceneUse = { ...empty, tone: 'warn', badge: '读取失败', name: '暂时无法确认', sub: '重新读取', vendor: '' }
    if (models === undefined) return pending
    if (models === null) return { ...failed, retry: () => void loadUsage(scene) }
    const labels = new Map(models.map((item) => [item.model_str, String(item.capabilities?.display_name || item.name || '')]))
    const nameOf = (item: AvailableModel) => prettyModel(item.model_str, labels) || item.name
    const usable = models.filter((item) => item.available !== false)
    /* 都用不了时也显示第一条（例如 ACE-Step 缺 Key），让人知道差的是 Key 而不是没有模型 */
    const winner = models.find((item) => item.is_winner) || models.find((item) => item.is_default) || usable[0] || models[0]
    if (scene === 'video' && !usable.length) {
      if (!comfy.loaded) return pending
      if (comfy.error) return { ...failed, retry: loadComfy }
      if (videoFlows.length) {
        return {
          ...empty,
          tone: onlineCount ? 'ok' : 'warn',
          badge: onlineCount ? '在线' : instances.length ? '机器离线' : '缺机器',
          name: videoFlows[0].name,
          sub: `ComfyUI 工作流${videoFlows.length > 1 ? ` 等 ${videoFlows.length} 个` : ''} · 在项目里选用`,
          vendor: 'comfy',
        }
      }
      return { ...empty, tone: 'bad', badge: '未配置', name: '还没有视频模型', sub: '添加 ComfyUI 并导入视频工作流', vendor: 'comfy' }
    }
    if (!winner) {
      return { ...empty, tone: 'bad', badge: '未配置', name: `还没有${SCENE_LABEL[scene]}模型`, sub: '在下面添加支持它的服务', vendor: firstVendorFor(scene) }
    }
    const provider = providerOf(winner.provider_key)
    const providerName = provider?.name || winner.provider_key
    const down = winner.available === false
    const mock = !down && isMock(provider)
    const runtime = winner.provider_key === 'codex-local' && !down && !mock && winner.capabilities?.runtime_label
    const choices = isAdmin && usable.length > 1
      ? usable.map((item) => ({ value: item.model_str, label: nameOf(item), meta: providerOf(item.provider_key)?.name || item.provider_key }))
      : []
    return {
      tone: down || mock ? 'warn' : 'ok',
      badge: down ? (winner.unavailable_reason || '不可用') : mock ? '演示素材' : '可用',
      name: nameOf(winner),
      runtimeLabel: typeof runtime === 'string' ? runtime.trim() || undefined : undefined,
      sub: down && provider?.base_url === 'shotfilm://gemini' ? '到 Gemini 内置中登录'
        : down && localDesktop && winner.provider_key === 'codex-local' ? '点一键配置登录 Codex'
        : down ? `${providerName} · ${provider && !provider.has_key ? '还没填 API Key' : '暂时用不了'}` : mock ? `${providerName} · 只返回演示素材` : providerName,
      vendor: provider ? `provider:${provider.key}` : firstVendorFor(scene),
      choices,
      value: winner.model_str,
    }
  }

  /** 服务列表上的状态：统一用文字徽标，不靠底色猜 */
  function statusOf(vendor: Vendor): { tone: BadgeTone; text: string } {
    if (vendor.kind === 'preset') return { tone: 'muted', text: '未添加' }
    if (vendor.kind === 'comfy') {
      if (!instances.length) return { tone: 'muted', text: '未添加' }
      /* q1126z：离线多半是云机关机省钱，和「错误诊断」一样用橙色提醒，不用失败的红色 */
      return onlineCount ? { tone: 'ok', text: '在线' } : { tone: 'warn', text: '离线' }
    }
    const provider = vendor.provider
    const test = tests[provider.key]
    if (test?.testing) return { tone: 'muted', text: '测试中' }
    if (!provider.enabled) return { tone: 'muted', text: '已停用' }
    if (provider.base_url === 'shotfilm://gemini') return provider.has_key ? { tone: 'ok', text: '已配置' } : { tone: 'warn', text: '待登录' }
    if (localDesktop && provider.key === 'codex-local' && !provider.has_key) return { tone: 'warn', text: '待登录' }
    if (!provider.has_key && provider.protocol !== 'muse2api') return { tone: 'warn', text: '缺 Key' }
    if (test?.result && !test.result.ok) return { tone: 'bad', text: '未通过' }
    return { tone: 'ok', text: '可用' }
  }

  /** 服务下面那行小字：正在用于什么 / 能做什么 */
  function lineOf(vendor: Vendor): string {
    if (vendor.kind === 'comfy') {
      if (!instances.length) return '本机或云端 ComfyUI，出图出片'
      const image = workflows.filter((item) => item.output_type === 'image').length
      return `${instances.length} 台机器 · 工作流 ${image ? `图片 ${image} · ` : ''}视频 ${videoFlows.length}`
    }
    if (vendor.kind === 'preset') return `支持 ${vendor.scenes.map((scene) => SCENE_LABEL[scene]).join(' · ')}`
    const providerKey = vendor.provider.key
    const using = SCENE_ORDER.filter((scene) => {
      const models = usage[scene.key] || []
      const winner = models.find((item) => item.is_winner) || models.find((item) => item.is_default)
      return winner?.provider_key === providerKey && winner.available !== false
    }).map((scene) => scene.label)
    if (using.length) return `正在用于 ${using.join(' · ')}`
    if (vendor.scenes.length) return `有 ${vendor.scenes.map((scene) => SCENE_LABEL[scene]).join(' · ')} 模型`
    return '还没挑选模型'
  }

  const added = vendors.filter((vendor) => vendor.kind === 'provider' || (vendor.kind === 'comfy' && instances.length > 0))
  const addable = vendors.filter((vendor) => vendor.kind === 'preset' || (vendor.kind === 'comfy' && !instances.length))

  function vendorButton(vendor: Vendor) {
    const status = statusOf(vendor)
    const on = vendor.id === selected?.id
    const fresh = vendor.kind === 'preset' || (vendor.kind === 'comfy' && !instances.length)
    return (
      <button
        key={vendor.id}
        type="button"
        className={`sh-set-vitem${on ? ' on' : ''}${fresh ? ' preset' : ''}`}
        aria-current={on ? 'true' : undefined}
        onClick={() => select(vendor.id)}
      >
        <span className="ab">{vendor.abbr}</span>
        <span className="tx">
          <b><Highlight text={vendor.name} /></b>
          <small>{lineOf(vendor)}</small>
        </span>
        {fresh ? <span className="add"><Plus size={12} />添加</span> : <Badge tone={status.tone}>{status.text}</Badge>}
      </button>
    )
  }

  return (
    <>
      {loadError ? <div className="sh-set-note bad">读取渠道失败：{loadError}</div> : null}
      {globalMock && providers.some((item) => item.mock_mode === 'auto') ? (
        <div className="sh-set-note warn">
          全局演示模式开着：「生成方式」为「跟随全局」的渠道只返回演示素材，不会调用真实模型。
          {isAdmin ? '可在「节点默认 → 演示模式」里关闭，或把渠道的生成方式改成「真实上游」。' : ''}
        </div>
      ) : null}

      <section className="sh-set-usage" aria-label="当前使用的模型">
        <header>
          <b>当前使用</b>
          <small>{configuring === 'Codex' ? '正在检查登录，如打开浏览器请完成授权' : configuring === 'Gemini' ? '正在检查专用浏览器和登录状态' : '没在节点或项目里单独选模型时，用的就是这几个'}</small>
          {localDesktop && isAdmin && <>
            <span className="sh-grow" />
            {(['Codex', 'Gemini'] as const).map(name => (
              <button type="button" key={name} className="sh-set-btn sm" disabled={!!configuring}
                onClick={() => void setupLocal(name)}>
                {configuring === name ? <Spin size={13} /> : <Link2 size={13} />}
                {configuring === name ? '正在配置 ' : '一键配置 '}{name}
              </button>
            ))}
          </>}
        </header>
        {setupError && <div className="sh-set-note warn" role="alert">{setupError}</div>}
        <div className="cells">
          {SCENE_ORDER.map((scene) => {
            const info = sceneUse(scene.key)
            return (
              <div key={scene.key} className={`sh-set-use ${info.tone}`}>
                <div className="k">
                  <span>{scene.label}</span>
                  <Badge tone={info.tone}>{info.badge}</Badge>
                </div>
                {info.choices.length ? (
                  <ChipSelect dark className="sh-set-use-pick" value={info.value} options={info.choices} menuWidth={260}
                    title={`切换默认${scene.label}模型`}
                    onChange={(value) => {
                      if (value !== info.value) void setDefault(scene.key, value)
                    }} />
                ) : (
                  <b className="v" title={info.name}>{info.name}</b>
                )}
                {info.retry || info.vendor ? (
                  <button type="button" className="go" title={info.retry ? undefined : '查看这项服务的连接设置'}
                    aria-label={info.retry ? `重新读取${scene.label}模型` : undefined}
                    onClick={info.retry || (() => select(info.vendor))}>
                    <span title={info.runtimeLabel}>{info.runtimeLabel || info.sub || '查看设置'}</span>
                    <i aria-hidden="true">›</i>
                  </button>
                ) : null}
              </div>
            )
          })}
        </div>
      </section>

      <GeminiLink key={modelLink} desktop={localDesktop} incomingCode={modelLink} />
      <div className="sh-set-split">
        <nav className="sh-set-vlist" aria-label="模型服务">
          {added.length ? <div className="grp">已添加</div> : null}
          {added.map(vendorButton)}
          {addable.length ? <div className="grp">可添加<small>选一个，填地址和 Key 即可</small></div> : null}
          {addable.map(vendorButton)}
        </nav>

        <div ref={detailRef} className="sh-set-vdetail">
          {localDesktop && selected?.kind === 'provider' && selected.provider.base_url === 'shotfilm://gemini' ? (
            <GeminiSettings
              key={geminiSession}
              connected={selected.provider.has_key}
              defaults={{ text: sceneUse('text').value, image: sceneUse('image').value }}
              onDefault={setDefault}
              onChanged={refreshAll}
            />
          ) : selected?.kind === 'provider' ? (
            <ProviderPanel
              key={selected.provider.key}
              provider={selected.provider}
              isAdmin={isAdmin}
              mockModes={mockModes}
              globalMock={globalMock}
              test={tests[selected.provider.key]}
              onTest={() => testProvider(selected.provider.key)}
              onChanged={refreshAll}
              onDeleted={async () => {
                await refreshAll()
                select('comfy')
              }}
            />
          ) : null}
          {selected?.kind === 'preset' ? (
            <PresetPanel
              key={selected.preset.id}
              preset={selected.preset}
              isAdmin={isAdmin}
              existingKeys={(providers || []).map((item) => item.key)}
              onCreated={async (key) => {
                await refreshAll()
                select(`provider:${key}`)
                const result = await testProvider(key)
                if (result.ok) toast.ok(`已连接，上游有 ${result.count ?? 0} 个模型，在下面「模型」一节点「拉取上游模型」挑选要用的`)
              }}
            />
          ) : null}
          {selected?.kind === 'comfy' ? (
            comfy.error && !instances.length ? (
              <div className="sh-set-note bad">
                读取 ComfyUI 配置失败，{comfy.error}
                <button className="sh-set-btn sm" type="button" disabled={!comfy.loaded} onClick={loadComfy}>重新读取</button>
              </div>
            ) : <ComfyPanel instances={instances} workflows={workflows} reload={loadComfy} loading={!comfy.loaded} />
          ) : null}
        </div>
      </div>
      {/* B3：渠道删掉后还留在库里的模型，先预览再删（只有管理员能改目录） */}
      {isAdmin ? <OrphanModelsCleanup onChanged={refreshAll} /> : null}
    </>
  )
}

function TestOutcome({ test }: { test?: TestState }) {
  if (!test?.result || test.testing) return null
  const result = test.result
  if (result.ok) {
    return (
      <div className="sh-set-note ok">
        <Check size={13} />连接正常，上游有 {result.count ?? 0} 个模型可用{test.ms !== undefined ? ` · 耗时 ${formatMs(test.ms)}` : ''}。
      </div>
    )
  }
  const { reason, fix } = explainProviderFailure(result)
  return (
    /* 打磨 12：接口状态码只放在鼠标悬停提示里，界面上只留大白话 */
    <div className="sh-set-note bad" title={[result.error, result.status ? `接口返回 ${result.status}` : ''].filter(Boolean).join(' · ') || undefined}>
      <div><b>未通过：</b>{reason}</div>
      <div className="fix">怎么办：{fix}</div>
      {result.provider_key !== 'codex-local' && result.hint && result.hint !== fix && HAS_CJK.test(result.hint) ? <div className="fix">{result.hint}</div> : null}
      <div className="meta">
        {test.ms !== undefined ? `耗时 ${formatMs(test.ms)}` : ''}
        {result.base_url ? ` · ${result.base_url}` : ''}
      </div>
    </div>
  )
}

function ProviderPanel({
  provider,
  isAdmin,
  mockModes,
  globalMock,
  test,
  onTest,
  onChanged,
  onDeleted,
}: {
  provider: ProviderInfo
  isAdmin: boolean
  mockModes: Array<{ key: string; label: string }>
  globalMock: boolean
  test?: TestState
  onTest: () => Promise<ProviderTestResult>
  onChanged: () => Promise<void>
  onDeleted: () => Promise<void>
}) {
  /* B3：删渠道时连带删它的模型（确认框里写明会删几个），逻辑在 ChannelModelsSection 里 */
  const deleteProvider = useProviderDelete()
  const track = useContext(SaveContext)
  /* 连续改几个字段时，每次保存都要带上前面已改的值，不能用还没刷新回来的旧 props */
  const currentRef = useRef({
    key: provider.key,
    name: provider.name,
    base_url: provider.base_url || '',
    protocol: provider.protocol || 'openai',
    enabled: provider.enabled,
    sort_order: provider.sort_order ?? 100,
    mock_mode: provider.mock_mode || 'auto',
  })
  const [view, setView] = useState(currentRef.current)
  /* 新手只需要名称 / 地址 / Key / 启用；标识、协议、生成方式、排序收进「更多选项」 */
  const [more, setMore] = useState(false)

  async function upsert(patchValues: Partial<typeof currentRef.current> & { api_key?: string }) {
    const { api_key, ...rest } = patchValues
    currentRef.current = { ...currentRef.current, ...rest }
    setView(currentRef.current)
    await post('/models/providers', { ...currentRef.current, ...(api_key ? { api_key } : {}) })
    await onChanged()
  }

  const testing = Boolean(test?.testing)
  const result = test?.result
  const readonly = !isAdmin
  const automaticCodex = localDesktop && provider.key === 'codex-local'
    && provider.base_url === `${getApiBase()}/codex-image`

  return (
    <div className="sh-set-card">
      <div className="sh-set-card-head">
        <span className="ab">{abbrOf(provider.name)}</span>
        <b>{view.name}</b>
        {provider.active ? <Badge tone="accent">默认</Badge> : null}
        {!provider.enabled ? <Badge tone="muted">已停用</Badge> : !provider.has_key ? <Badge tone="warn">{automaticCodex ? '待登录' : '缺 Key'}</Badge> : !testing && !result ? <Badge tone="ok">可用</Badge> : null}
        {testing ? <Badge tone="muted"><Spin size={11} />测试中…</Badge> : result ? <Badge tone={result.ok ? 'ok' : 'bad'}>{result.ok ? '通过' : '未通过'}</Badge> : null}
        <span className="sh-grow" />
        {isAdmin ? (
          <>
            <button type="button" className="sh-set-btn sm" disabled={testing} onClick={() => void onTest()}>
              {testing ? <Spin size={12} /> : <Link2 size={12} />}{testing ? '测试中…' : '测试连接'}
            </button>
            <button type="button" className="sh-set-btn sm icon danger" title="删除渠道" aria-label="删除渠道" onClick={() => void (async () => {
              if (await deleteProvider({ key: provider.key, name: provider.name })) await onDeleted()
            })()}>
              <Trash2 size={13} />
            </button>
          </>
        ) : null}
      </div>
      <TestOutcome test={test} />
      {provider.key !== 'codex-local' && result && !result.ok && result.suggest_base_url && isAdmin ? (
        <div className="sh-set-note">
          检测到可用地址 <span className="sh-set-mono">{result.suggest_base_url}</span>
          <button type="button" className="sh-set-btn sm" onClick={() => void track(async () => {
            await upsert({ base_url: String(result.suggest_base_url) })
            await onTest()
          }, 'Base URL')}>换成这个地址</button>
        </div>
      ) : null}
      {readonly ? <div className="sh-set-note">渠道是站点级配置，只有管理员能修改。</div> : null}
      {automaticCodex && <div className="sh-set-note">
        {provider.has_key
          ? '地址与密钥由桌面版自动管理。生成时使用本机 Codex 的登录状态和额度。'
          : '点击上方「一键配置 Codex」完成登录，无需填写地址和密钥。'}
      </div>}

      <div className="sh-set-grid2">
        <Row label="显示名称" stack>
          <AutoInput label="显示名称" value={view.name} disabled={readonly} placeholder="例如：火山方舟"
            validate={(value) => (value ? value.length > 40 ? '名称最多 40 个字' : '' : '名称不能为空')}
            onSave={(value) => upsert({ name: value })} />
        </Row>
        {!automaticCodex && <Row label="接口地址（Base URL）" stack>
          <AutoInput label="Base URL" mono value={view.base_url} disabled={readonly} placeholder="https://…/v1"
            validate={(value) => (value ? checkUrl(value) : 'Base URL 不能为空')}
            onSave={(value) => upsert({ base_url: value.replace(/\/+$/, '') })} />
        </Row>}
        {!automaticCodex && <Row label={provider.protocol === 'muse2api' ? '桥接密钥' : 'API Key'} hint="只存在服务端，不会回传到浏览器" stack>
          <SecretInput hasValue={provider.has_key} disabled={readonly} label={provider.protocol === 'muse2api' ? '桥接密钥' : 'API Key'}
            onSave={(value) => upsert({ api_key: value })} />
        </Row>}
        <Row label="启用" hint="停用后这条渠道的模型不再出现在选择器里" stack>
          <Toggle label="启用渠道" checked={view.enabled} disabled={readonly}
            onChange={(next) => void track(() => upsert({ enabled: next }), '启用')} />
        </Row>
      </div>
      <button type="button" className="sh-set-btn xs" style={{ marginTop: 8 }} aria-expanded={more} onClick={() => setMore((v) => !v)}>
        {more ? '收起更多选项' : '更多选项（一般不用改）'}
      </button>
      {more ? (
      <div className="sh-set-grid2">
        <Row label="渠道标识" hint="模型路由用「标识:模型名」引用，不能修改" stack>
          <div className="sh-set-input"><input className="mono" value={provider.key} disabled aria-label="渠道标识" /></div>
        </Row>
        <Row label="协议" stack>
          <ChipSelect dark value={view.protocol} options={PROTOCOL_OPTIONS} disabled={readonly}
            onChange={(value) => void track(() => upsert({ protocol: value }), '协议')} />
        </Row>
        <Row label="生成方式" hint={globalMock ? '演示模式开着：「跟随全局」只出演示素材，不调用模型' : '「跟随全局」= 正常调用模型'} stack>
          <ChipSelect dark value={view.mock_mode} disabled={readonly}
            options={(mockModes.length ? mockModes : [{ key: 'auto', label: '跟随全局' }, { key: 'on', label: '演示素材' }, { key: 'off', label: '真实上游' }]).map((item) => ({ value: item.key, label: item.label }))}
            onChange={(value) => void track(() => upsert({ mock_mode: value as 'auto' | 'on' | 'off' }), '生成方式')} />
        </Row>
        <Row label="排序" hint="数字小的优先，排最前且可用的是默认渠道" stack>
          <AutoInput label="排序" type="number" value={String(view.sort_order)} disabled={readonly} placeholder="100"
            validate={(value) => (Number.isFinite(Number(value)) && value !== '' ? '' : '请输入数字')}
            onSave={(value) => upsert({ sort_order: Math.round(Number(value)) })} />
        </Row>
      </div>
      ) : null}

      {/* 模型清单直接嵌在详情里（原来要再点「模型清单」弹一个弹窗）。只有管理员能改目录 */}
      {isAdmin ? (
        <ChannelModelsSection
          providerKey={provider.key}
          providerName={provider.name}
          providerProtocol={provider.protocol}
          onChanged={() => void onChanged()}
        />
      ) : null}
    </div>
  )
}

function PresetPanel({
  preset,
  isAdmin,
  existingKeys,
  onCreated,
}: {
  preset: Preset
  isAdmin: boolean
  existingKeys: string[]
  onCreated: (key: string) => Promise<void>
}) {
  const toast = useToast()
  const [name, setName] = useState(preset.name)
  const [key, setKey] = useState(() => {
    let candidate = preset.key
    let index = 2
    while (existingKeys.includes(candidate)) candidate = `${preset.key}-${index++}`
    return candidate
  })
  const [baseUrl, setBaseUrl] = useState(preset.base_url)
  const [apiKey, setApiKey] = useState('')
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const [problem, setProblem] = useState('')
  const urlProblem = baseUrl.trim() ? checkUrl(baseUrl) : ''

  async function create() {
    if (busyRef.current) return
    const cleanKey = key.trim().toLowerCase()
    const url = baseUrl.trim().replace(/\/+$/, '')
    if (!name.trim()) return setProblem('给渠道起个名字')
    if (!/^[a-z0-9_-]{1,32}$/.test(cleanKey)) return setProblem('标识只能用小写字母、数字、下划线和短横线（≤32 位）')
    if (existingKeys.includes(cleanKey)) return setProblem('这个标识已经被别的渠道用了，换一个')
    if (!url) return setProblem('请填写 Base URL（厂商文档里的接口地址）')
    if (checkUrl(url)) return setProblem(`Base URL ${checkUrl(url)}`)
    if (preset.protocol !== 'muse2api' && !apiKey.trim()) return setProblem('请粘贴 API Key')
    setProblem('')
    busyRef.current = true
    setBusy(true)
    try {
      await post('/models/providers', {
        key: cleanKey,
        name: name.trim(),
        base_url: url,
        protocol: preset.protocol,
        enabled: true,
        sort_order: 100,
        mock_mode: 'off',
        api_key: apiKey.trim() || undefined,
      })
      toast.ok(`已添加「${name.trim()}」，正在测试连接…`)
      await onCreated(cleanKey)
    } catch (error) {
      setProblem(errorText(error))
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  return (
    <div className="sh-set-card">
      <div className="sh-set-card-head">
        <span className="ab">{preset.abbr}</span>
        <b>{preset.name}</b>
        <Badge tone="muted">未添加</Badge>
      </div>
      <div className="sh-set-note">{preset.hint}</div>
      {!isAdmin ? <div className="sh-set-note">添加渠道需要管理员权限。</div> : (
        <>
          <div className="sh-set-grid2">
            <Row label="显示名称" stack>
              <div className="sh-set-input"><input value={name} aria-label="显示名称" placeholder="例如：我的中转站" maxLength={40} onChange={(event) => setName(event.target.value)} /></div>
            </Row>
            <Row label="渠道标识" hint="小写字母 / 数字 / _ / -，添加后不能改" stack>
              <div className="sh-set-input">
                <input className={`mono${key && !/^[a-z0-9_-]{1,32}$/.test(key.toLowerCase()) ? ' bad' : ''}`} value={key} aria-label="渠道标识" placeholder="例如：relay-1"
                  onChange={(event) => setKey(event.target.value.trim())} />
                {key && !/^[a-z0-9_-]{1,32}$/.test(key.toLowerCase()) ? <small className="err">只能用小写字母、数字、_ 和 -（≤32 位）</small> : null}
              </div>
            </Row>
            <Row label="接口地址（Base URL）" stack>
              <div className="sh-set-input">
                <input className={`mono${urlProblem ? ' bad' : ''}`} value={baseUrl} placeholder="https://…/v1" aria-label="接口地址" onChange={(event) => setBaseUrl(event.target.value)} />
                {urlProblem ? <small className="err">{urlProblem}</small> : null}
              </div>
            </Row>
            <Row label={preset.keyLabel || 'API Key'} stack>
              <KeyBox
                value={apiKey}
                label={preset.keyLabel || 'API Key'}
                placeholder={preset.protocol === 'muse2api' ? '桥接程序显示的密钥（没有可留空）' : '粘贴 API Key'}
                onChange={setApiKey}
              />
              <small className="sh-set-keystate">只保存在服务端，添加后不会再显示</small>
            </Row>
          </div>
          {problem ? <div className="sh-set-note bad">{problem}</div> : null}
          <div className="sh-set-actions">
            <button type="button" className="sh-set-btn primary" disabled={busy} onClick={() => void create()}>
              {busy ? <Spin /> : <Plus size={13} />}{busy ? '正在添加…' : '添加并测试连接'}
            </button>
          </div>
        </>
      )}
    </div>
  )
}

/* ---------------- ComfyUI：一份机器列表（本机 / 云端自动判断）+ 一份工作流列表 ---------------- */

type ComfyTest = { testing?: boolean; ok?: boolean; error?: string; version?: string; at?: number; ms?: number }

function ComfyPanel({ instances, workflows, reload, loading }: {
  instances: ComfyInstance[]
  workflows: ComfyWorkflowLite[]
  reload: () => Promise<void>
  loading: boolean
}) {
  const ask = useAsk()
  const toast = useToast()
  const [tests, setTests] = useState<Record<string, ComfyTest>>({})
  const [editing, setEditing] = useState('')
  const [adding, setAdding] = useState(false)
  const [newUrl, setNewUrl] = useState('')
  const [scanRequest, setScanRequest] = useState<ComfyInstance>()
  const draft = comfyAddress(newUrl)
  const canConnectLocal = localDesktop || comfyAddress(location.origin).kind === '本机'
  const hasDefault = instances.some(item => comfyAddress(item.base_url).address === DEFAULT_COMFY_ADDRESS)
  const [busy, setBusy] = useState(false)
  /* 打磨 8：晨羽智云账号级 Key 填没填（undefined = 老后端，卡片退回实例级 Key） */
  const [chenyuKeySet, setChenyuKeySet] = useState<boolean | undefined>(undefined)
  /* 打磨 12：晨羽智云真实状态（关机了就别再显示库里的「在线」） */
  const [cloudStates, setCloudStates] = useState<Record<string, ChenyuCloudState>>({})

  const running = useRef(new Set<string>())
  const test = useCallback(async (instance: ComfyInstance, scan = false) => {
    if (running.current.has(instance.id)) return
    running.current.add(instance.id)
    const started = performance.now()
    setTests((current) => ({ ...current, [instance.id]: { testing: true } }))
    try {
      const out = await withTimeout(post<{ ok: boolean; error?: string; version?: string }>(`/comfy/instances/${instance.id}/test`), 20000)
      setTests((current) => ({ ...current, [instance.id]: { ok: out.ok, error: out.error, version: out.version, at: Date.now(), ms: performance.now() - started } }))
      if (out.ok && scan) setScanRequest({ ...instance })
    } catch (error) {
      setTests((current) => ({ ...current, [instance.id]: { ok: false, error: errorText(error), at: Date.now(), ms: performance.now() - started } }))
    } finally {
      running.current.delete(instance.id)
    }
    await reload()
  }, [reload])

  function closeAddress() {
    setAdding(false)
    setEditing('')
    setNewUrl('')
  }

  async function connect(value: string, machine?: ComfyInstance) {
    if (busy) return
    const { address, kind, error } = comfyAddress(value)
    if (error) {
      toast.err(error)
      return
    }
    const existing = instances.find(item => comfyAddress(item.base_url).address === address)
    if (existing) {
      if (machine && existing.id !== machine.id) {
        toast.warn('这台机器已经添加过了')
        return
      }
      closeAddress()
      await test(existing, true)
      return
    }
    /* 云机重新开机后地址常会变，先问是不是改原来那台 */
    const sameMachine = !machine && kind === '云端' && instances.find((item) => {
      const before = comfyAddress(item.base_url)
      if (before.kind !== '云端') return false
      const host = new URL(before.address).host
      const next = new URL(address).host
      return host !== next && host.replace(/\d+/g, '#') === next.replace(/\d+/g, '#')
    })
    if (sameMachine) {
      const yes = await ask.confirm({
        title: '是不是同一台云机换了地址？',
        body: `「${sameMachine.name}」原来的地址是 ${sameMachine.base_url}，和新地址只差几个数字（云机重新开机后常这样，例如 gz15 变成 gz14）。改成新地址后，导入的工作流照常能用。`,
        okText: '改原来那台',
        cancelText: '另加一台',
      })
      if (yes) machine = sameMachine
    }
    setBusy(true)
    try {
      /* 这里由 ShotFilm 后端直连，scope=remote 是传输方式，与地址位于本机或局域网无关。 */
      const name = kind === '本机' ? '本机 ComfyUI' : new URL(address).host
      const previous = machine && comfyAddress(machine.base_url).address
      const autoNamed = machine && (machine.name === '本机 ComfyUI' || (previous && machine.name === new URL(previous).host))
      const out = machine
        ? await patch<{ instance: ComfyInstance }>(`/comfy/instances/${machine.id}`, {
          name: autoNamed ? name : machine.name, scope: machine.scope, base_url: address, enabled: machine.enabled, tags: machine.tags || [],
        })
        : await post<{ instance: ComfyInstance }>('/comfy/instances', {
          name, scope: 'remote', base_url: address, enabled: true, tags: [],
        })
      closeAddress()
      const saved = out.instance
      setTests(current => ({ ...current, [saved.id]: {} }))
      await reload()
      if (saved.status === 'online') {
        setScanRequest(saved)
      } else {
        toast.warn('已保存地址，暂时无法连接。启动 ComfyUI 后再点「测试连接」')
      }
    } catch (error) {
      toast.err(errorText(error))
    } finally {
      setBusy(false)
    }
  }

  function editAddress(instance: ComfyInstance) {
    setAdding(false)
    setEditing(instance.id)
    setNewUrl(instance.base_url)
  }

  function addressForm(machine?: ComfyInstance) {
    return (
      <div className="sh-comfy-address">
        <div className="sh-set-input">
          <input className={`mono${newUrl && draft.error ? ' bad' : ''}`} autoFocus={Boolean(machine || adding)}
            value={newUrl} disabled={busy} spellCheck={false} autoComplete="off"
            placeholder="端口、局域网 IP 或云端网址" aria-label={machine ? 'ComfyUI 地址' : '新机器地址'}
            data-esc-local={machine || adding || newUrl ? '1' : undefined}
            onChange={event => setNewUrl(event.target.value.trim())}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing) return
              if (event.key === 'Enter' && !draft.error) void connect(newUrl, machine)
              if (event.key === 'Escape') closeAddress()
            }} />
        </div>
        <button type="button" className="sh-set-btn primary" disabled={busy || Boolean(draft.error)} onClick={() => void connect(newUrl, machine)}>
          {busy ? <Spin size={13} /> : <Link2 size={13} />}{busy ? '连接中…' : machine ? '保存并连接' : '连接'}
        </button>
        {machine || instances.length ? <button type="button" className="sh-set-btn" disabled={busy} onClick={closeAddress}>取消</button> : null}
        <small className={newUrl && draft.error ? 'err' : ''} aria-live="polite">
          {!newUrl ? '例如 8188、192.168.1.8:8188 或 https://comfy.example.com'
            : draft.error || `${draft.kind} · ${draft.address}`}
        </small>
      </div>
    )
  }
  async function removeMachine(instance: ComfyInstance) {
    const yes = await ask.confirm({
      title: `删除机器「${instance.name}」？`,
      body: '只是从 ShotFilm 里移除这个地址，云平台上的机器不受影响；导入的工作流会保留。',
      danger: true,
      okText: '删除',
    })
    if (!yes) return
    try {
      await del(`/comfy/instances/${instance.id}`)
      if (editing === instance.id) closeAddress()
      toast.ok('已删除')
      await reload()
    } catch (error) {
      toast.err(errorText(error))
    }
  }

  async function copyAddress(url: string) {
    try {
      await navigator.clipboard.writeText(url)
      toast.ok('地址已复制')
    } catch {
      toast.err('复制失败：浏览器不允许访问剪贴板，可以手动选中后按 Ctrl+C')
    }
  }

  const online = instances.filter((item) => item.status === 'online').length
  const imageCount = workflows.filter((item) => item.output_type === 'image').length
  const videoCount = workflows.filter((item) => item.output_type === 'video').length

  return (
    <div className="sh-set-card">
      <div className="sh-set-card-head">
        <span className="ab">CU</span>
        <b>ComfyUI</b>
        {!instances.length ? <Badge tone="muted">未添加</Badge>
          : online ? <Badge tone="ok">{online} 台在线</Badge>
            : <Badge tone="warn">离线</Badge>}
        <span className="sh-grow" />
        <span className="sh-set-muted">工作流：图片 {imageCount} · 视频 {videoCount}</span>
      </div>

      {/* 打磨 8：晨羽智云账号（账号级 Key + 从平台添加云机）；手填地址照旧在下面 */}
      <CloudAccountBar provider="chenyu" onKeyState={setChenyuKeySet} reload={reload} />

      <div className="sh-set-sub">
        <b>机器</b>
        <small>{canConnectLocal ? '连接成功后自动扫描已保存的工作流' : '由 ShotFilm 服务器连接，请填写服务器能访问的地址'}</small>
      </div>
      {online > 1 ? (
        <small className="sh-set-muted" style={{ display: 'block', margin: '-2px 0 6px' }}>
          {online} 台在线：出片时自动分给排队少的那台。接上一段结尾画面的片段要等上一段出完，只能按顺序一台台出。
        </small>
      ) : null}

      {instances.length ? (
        <div className="sh-set-machines">
          {instances.map((instance) => {
            const result = tests[instance.id]
            const isOnline = instance.status === 'online'
            const kind = comfyAddress(instance.base_url).kind || '云端'
            const local = kind !== '云端'
            const passed = result?.at ? Boolean(result.ok) : isOnline
            const failed = !result?.testing && !passed
            const cloud = instance.chenyu ? cloudStates[instance.id] : null
            return (
              <div key={instance.id} className={`sh-set-machine${failed && !cloud?.stopped ? ' bad' : ''}`}>
                <div className="top">
                  {local ? <Monitor size={14} /> : <Cloud size={14} />}
                  <b title={instance.name}>{instance.name}</b>
                  <span className="kind">{kind}</span>
                  {result?.testing ? <Badge tone="muted"><Spin size={11} />测试中…</Badge>
                    : cloud && !cloud.running ? <Badge tone={cloud.stopped ? 'warn' : 'muted'}>{cloud.stopped ? '云机已关机' : cloud.text}</Badge>
                    : passed ? <Badge tone="ok">在线</Badge>
                      : <Badge tone="bad">连不上</Badge>}
                  <span className="sh-grow" />
                  <button type="button" className="sh-set-btn sm" disabled={busy || result?.testing} onClick={() => void test(instance, !workflows.length)}>
                    {result?.testing ? <Spin size={12} /> : <Link2 size={12} />}{result?.testing ? '测试中…' : '测试连接'}
                  </button>
                  <button type="button" className="sh-set-btn sm icon danger" title="删除这台机器" aria-label="删除这台机器" disabled={busy || result?.testing}
                    onClick={() => void removeMachine(instance)}>
                    <Trash2 size={13} />
                  </button>
                </div>
                {editing === instance.id ? addressForm(instance) : (
                  <div className="addr">
                    <code title={instance.base_url}>{instance.base_url || '还没填地址'}</code>
                    <button type="button" className="sh-set-btn xs icon" title="复制地址" aria-label="复制地址"
                      disabled={!instance.base_url} onClick={() => void copyAddress(instance.base_url)}>
                      <Copy size={12} />
                    </button>
                    <button type="button" className="sh-set-btn xs" disabled={busy || result?.testing} onClick={() => editAddress(instance)}>改地址</button>
                  </div>
                )}
                <small className="hint">
                  {isOnline ? `当前排队 ${instance.queue_length || 0}` : local ? '由 ShotFilm 后端直接连接' : failed ? '' : '云机地址变化后，点「改地址」即可'}
                  {!isOnline && instance.last_seen_at ? ` · 上次在线 ${formatTime(instance.last_seen_at)}` : ''}
                </small>
                {failed ? (() => {
                  /* p12ui1：平台已经告诉我们云机关着，就直说「关机了，点开机」，不再让新手去云平台确认 */
                  const explain = cloud?.stopped
                    ? { reason: '云机已关机', fix: '点这张卡片下面晨羽智云那一行的「开机」（开机后开始计费），显示「可以出片」后再点「测试连接」' }
                    : kind === '局域网' && !/后端/.test(result?.error || '')
                      ? { reason: '局域网中的 ComfyUI 没有响应', fix: '确认两台电脑在同一网络，ComfyUI 已开启局域网访问，并核对 IP 和端口' }
                      : explainComfyFailure(result?.error, local)
                  return (
                    <div className={`sh-set-note ${cloud?.stopped ? 'warn' : 'bad'}`} title={result?.error || undefined}>
                      <div><b>{cloud?.stopped ? '现在用不了：' : '没连上：'}</b>{explain.reason}</div>
                      <div className="fix">怎么办：{explain.fix}</div>
                      {result?.ms !== undefined ? <div className="meta">耗时 {formatMs(result.ms)}</div> : null}
                    </div>
                  )
                })() : null}
                {result?.at && result.ok ? (
                  <div className="sh-set-note ok"><Check size={12} />已连接{result.version ? ` · ComfyUI ${result.version}` : ''}{result.ms !== undefined ? ` · 耗时 ${formatMs(result.ms)}` : ''}</div>
                ) : null}
                {/* 打磨 7/8：晨羽智云云机的真实状态 + 开机 / 关机过程（Key 在顶部「晨羽智云账号」） */}
                {instance.chenyu ? (
                  <ChenyuCloudControls instance={instance} accountKeySet={chenyuKeySet} onChanged={reload}
                    onEditAddress={() => editAddress(instance)}
                    onCloudState={(state) => setCloudStates((current) => (current[instance.id] === state ? current : { ...current, [instance.id]: state }))} />
                ) : null}
              </div>
            )
          })}
        </div>
      ) : null}

      {loading && !instances.length ? <div className="sh-set-loading"><Spin />正在读取机器…</div> : !editing && (adding || !instances.length) ? (
        <div className="sh-comfy-setup">
          {canConnectLocal && !hasDefault ? (
            <div className="sh-comfy-quick">
              <Monitor size={17} />
              <div><b>本机 ComfyUI</b><small>先启动 ComfyUI，默认端口 8188</small></div>
              <button type="button" className="sh-set-btn sm" disabled={busy} onClick={() => void connect(DEFAULT_COMFY_ADDRESS)}>
                连接本机
              </button>
            </div>
          ) : null}
          {addressForm()}
        </div>
      ) : !editing ? (
        <button type="button" className="sh-set-btn sm" onClick={() => setAdding(true)}>
          <Plus size={12} />再添加一台
        </button>
      ) : null}
      <div className="sh-set-sub">
        <b>工作流</b>
        <small>导入后在节点和项目的模型选择里出现；视频项目在项目设置里选用</small>
      </div>
      <div className="sh-set-legacy"><ComfySettings workflowsOnly machines={instances} scanRequest={scanRequest} onChanged={reload} /></div>
    </div>
  )
}

/* ======================================================================
   内置提示词（管理员）：剧本分析、拆镜和片段提示词的系统底稿
   ====================================================================== */

type BuiltinPrompt = {
  project_type: string
  project_type_label: string
  stage: string
  stage_label: string
  body: string
  customized: boolean
  updated_at: string | null
}

function PromptsSection() {
  const toast = useToast()
  const ask = useAsk()
  const [items, setItems] = useState<BuiltinPrompt[] | null>(null)
  const [type, setType] = useState('')
  const [stage, setStage] = useState('')
  const [body, setBody] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    try {
      const out = await get<{ items: BuiltinPrompt[] }>('/admin/prompt-templates/builtin')
      setItems(out.items || [])
      setError('')
    } catch (err) {
      setError(errorText(err))
      setItems([])
    }
  }, [])
  useEffect(() => {
    void load()
  }, [load])

  const types = Array.from(new Map((items || []).map((item) => [item.project_type, item.project_type_label])).entries())
  const stages = Array.from(new Map((items || []).map((item) => [item.stage, item.stage_label])).entries())
  const activeType = type || types[0]?.[0] || ''
  const activeStage = stage || stages[0]?.[0] || ''
  const current = (items || []).find((item) => item.project_type === activeType && item.stage === activeStage)
  useEffect(() => {
    setBody(current?.body || '')
  }, [current?.body, activeType, activeStage])
  const dirty = Boolean(current) && body !== current?.body

  async function saveBody() {
    if (!current || !body.trim() || saving) return
    setSaving(true)
    try {
      await put(`/admin/prompt-templates/builtin/${encodeURIComponent(activeType)}/${encodeURIComponent(activeStage)}`, { body })
      await load()
      toast.ok('内置提示词已保存，新任务立即生效')
    } catch (err) {
      toast.err(errorText(err))
    } finally {
      setSaving(false)
    }
  }

  async function reset() {
    const yes = await ask.confirm({ title: '恢复官方提示词？', body: '当前题材和阶段的自定义内容会被官方版本替换。', okText: '恢复' })
    if (!yes) return
    setSaving(true)
    try {
      await post(`/admin/prompt-templates/builtin/${encodeURIComponent(activeType)}/${encodeURIComponent(activeStage)}/reset`)
      await load()
      toast.ok('已恢复官方提示词')
    } catch (err) {
      toast.err(errorText(err))
    } finally {
      setSaving(false)
    }
  }

  if (items === null) return <div className="sh-set-loading"><Spin />正在读取提示词…</div>
  if (error) return <div className="sh-set-note bad">读取失败：{error}</div>

  return (
    <Group title="提示词底稿" extra={current?.customized ? <Badge tone="accent">已自定义</Badge> : <Badge tone="muted">官方版本</Badge>}>
      <div className="sh-set-note">提示词较长，这一页需要手动点「保存提示词」；项目里的提示词仍可在工作台和画布直接改。</div>
      <div className="sh-set-grid2">
        <Row label="题材" stack>
          <ChipSelect dark value={activeType} options={types.map(([value, label]) => ({ value, label }))} onChange={(value) => {
            if (dirty) toast.warn('切换前先保存或放弃当前修改')
            else setType(value)
          }} />
        </Row>
        <Row label="阶段" stack>
          <ChipSelect dark value={activeStage} options={stages.map(([value, label]) => ({ value, label }))} onChange={(value) => {
            if (dirty) toast.warn('切换前先保存或放弃当前修改')
            else setStage(value)
          }} />
        </Row>
      </div>
      <textarea className="sh-set-textarea" rows={16} value={body} spellCheck={false} disabled={!current}
        onChange={(event) => setBody(event.target.value)}
        onKeyDown={(event) => {
          if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
            event.preventDefault()
            void saveBody()
          }
        }} />
      <div className="sh-set-actions">
        <span className="sh-set-muted">{dirty ? '有未保存的修改 · Ctrl+S 保存' : current?.updated_at ? `上次保存 ${formatTime(current.updated_at)}` : ''}</span>
        <span className="sh-grow" />
        {dirty ? <button type="button" className="sh-set-btn" onClick={() => setBody(current?.body || '')}>放弃修改</button> : null}
        <button type="button" className="sh-set-btn" disabled={saving || !current?.customized} onClick={() => void reset()}
          title={!current?.customized ? '现在用的就是官方版本' : undefined}>恢复官方版本</button>
        <button type="button" className="sh-set-btn primary" disabled={saving || !dirty || !body.trim()} onClick={() => void saveBody()}
          title={saving ? '正在保存…' : !body.trim() ? '提示词不能为空' : !dirty ? '还没有修改' : undefined}>
          {saving ? <Spin /> : null}保存提示词
        </button>
      </div>
    </Group>
  )
}

/* ======================================================================
   智能体连接（只在桌面端有 MCP 桥时出现）
   ====================================================================== */

function AgentSection() {
  const toast = useToast()
  const [info, setInfo] = useState<{ configPath: string; enabled: boolean } | null>(null)
  useEffect(() => {
    void window.shotfilmDesktop?.getMcpInfo?.()
      .then((out) => setInfo({ configPath: out.configPath, enabled: out.enabled }))
      .catch(() => setInfo({ configPath: '', enabled: false }))
  }, [])
  async function copy(format: 'codex' | 'json') {
    try {
      await window.shotfilmDesktop?.copyMcpConfig?.(format)
      toast.ok(format === 'codex' ? 'Codex 配置已复制' : 'MCP JSON 已复制')
    } catch {
      toast.err('复制失败')
    }
  }
  return (
    <Group title="MCP">
      <Row label="状态" hint={info?.configPath || undefined}>
        {info === null ? <Spin /> : <Badge tone={info.enabled ? 'ok' : 'muted'}>{info.enabled ? '已开启' : '未开启'}</Badge>}
      </Row>
      <Row label="复制配置" hint="粘贴到 Codex、WorkBuddy 等智能体的 MCP 配置里">
        <div className="sh-set-inline">
          <button type="button" className="sh-set-btn" onClick={() => void copy('json')}><Copy size={13} />MCP JSON</button>
          <button type="button" className="sh-set-btn" onClick={() => void copy('codex')}><Copy size={13} />Codex 配置</button>
        </div>
      </Row>
    </Group>
  )
}

/* ======================================================================
   错误诊断：只读面板 + 一键检测
   ====================================================================== */

type HealthOut = { ok: boolean; version?: string; mock?: boolean; runtime?: { worker?: string; running?: number } }
type UpstreamOut = { ark?: { offline_reason?: string; offline_fix?: string; base_url?: string; provider_key?: string | null; mock?: boolean } }
type TaskLite = { id: string; domain?: string | null; task_type: string; status: string; stage?: string | null; error?: string | null; created_at?: string | null; finished_at?: string | null }

const TASK_LABELS: Record<string, string> = {
  generate_storyboard: '生成分镜',
  generate_clip_prompt: '生成片段提示词',
  analyze_script: '分析剧本',
  generate_asset: '生成素材图',
  render_fragment: '生成视频片段',
  precompile_h3: '准备英文稿',
  junction_verify: '衔接核验',
  character_check: '人物一致性检查',
  export_episode: '整集导出',
  render_episode: '合成整集',
  canvas_node: '画布节点',
}

function DiagnoseSection({ isAdmin, onModels }: { isAdmin: boolean; onModels: () => void }) {
  const toast = useToast()
  const ask = useAsk()
  const [health, setHealth] = useState<HealthOut | null>(null)
  const [upstream, setUpstream] = useState<UpstreamOut | null>(null)
  const [providers, setProviders] = useState<ProviderInfo[]>([])
  const [instances, setInstances] = useState<ComfyInstance[]>([])
  const [failed, setFailed] = useState<TaskLite[] | null>(null)
  const [checks, setChecks] = useState<Record<string, TestState>>({})
  const [checkingAll, setCheckingAll] = useState(false)
  const [loading, setLoading] = useState(false)
  /* 「最近失败的任务」重试：提交中 / 已提交的不能再点，免得确认两次排出两条 */
  const [retryState, setRetryState] = useState<Record<string, 'busy' | 'done'>>({})

  const load = useCallback(async () => {
    setLoading(true)
    const [h, u, p, c, t] = await Promise.allSettled([
      get<HealthOut>('/health'),
      get<UpstreamOut>('/models/upstream'),
      get<ListOut<ProviderInfo>>('/models/providers'),
      get<{ items: ComfyInstance[] }>('/comfy/instances'),
      isAdmin
        ? get<{ items: TaskLite[] }>('/admin/tasks', { status: 'failed', limit: 8 })
        : get<{ items: TaskLite[] }>('/tasks', { limit: 60 }),
    ])
    setHealth(h.status === 'fulfilled' ? h.value : { ok: false })
    setUpstream(u.status === 'fulfilled' ? u.value : null)
    setProviders(p.status === 'fulfilled' ? p.value.items || [] : [])
    setInstances(c.status === 'fulfilled' ? c.value.items || [] : [])
    setFailed(t.status === 'fulfilled' ? (t.value.items || []).filter((item) => item.status === 'failed').slice(0, 8) : [])
    setLoading(false)
  }, [isAdmin])
  useEffect(() => {
    void load()
  }, [load])

  async function checkProvider(key: string) {
    if (checks[key]?.testing) return
    const started = performance.now()
    setChecks((current) => ({ ...current, [key]: { testing: true } }))
    try {
      const result = await withTimeout(post<ProviderTestResult>(`/models/providers/${key}/test`), 45000)
      setChecks((current) => ({ ...current, [key]: { result, ms: performance.now() - started } }))
    } catch (error) {
      setChecks((current) => ({ ...current, [key]: { result: { ok: false, error: errorText(error) }, ms: performance.now() - started } }))
    }
  }

  async function checkAll() {
    if (checkingAll) return
    setCheckingAll(true)
    for (const provider of providers.filter((item) => item.enabled)) await checkProvider(provider.key)
    setCheckingAll(false)
  }

  async function copyReport() {
    const report = {
      time: new Date().toISOString(),
      frontend: pkg.version,
      backend: health,
      upstream: upstream?.ark,
      providers: providers.map((item) => ({
        key: item.key, name: item.name, base_url: item.base_url, protocol: item.protocol,
        enabled: item.enabled, has_key: item.has_key, mock_mode: item.mock_mode,
        test: checks[item.key]?.result ? { ok: checks[item.key]?.result?.ok, error: checks[item.key]?.result?.error, status: checks[item.key]?.result?.status } : undefined,
      })),
      comfyui: instances.map((item) => ({ name: item.name, base_url: item.base_url, status: item.status })),
      failed_tasks: (failed || []).map((item) => ({ type: item.task_type, stage: item.stage, error: item.error, at: item.finished_at || item.created_at })),
    }
    try {
      await navigator.clipboard.writeText(JSON.stringify(report, null, 2))
      toast.ok('诊断信息已复制（不含任何密钥），可以直接发给技术支持')
    } catch {
      toast.err('复制失败，浏览器不允许访问剪贴板')
    }
  }

  const ark = upstream?.ark
  return (
    <>
      <div className="sh-set-actions top">
        <button type="button" className="sh-set-btn" disabled={loading} onClick={() => void load()}>
          {loading ? <Spin /> : <RefreshCw size={13} />}重新检查
        </button>
        <button type="button" className="sh-set-btn" onClick={() => void copyReport()}><Copy size={13} />复制诊断信息</button>
      </div>

      <Group title="后端服务">
        <Row label="服务状态" hint={health && !health.ok ? `连不上后端：${restartHint()}` : health?.runtime?.worker}>
          {health === null ? <Spin /> : health.ok ? <Badge tone="ok">运行中{health.version ? ` · V${health.version}` : ''}</Badge> : <Badge tone="bad">未连接</Badge>}
        </Row>
        {health?.ok ? (
          <Row label="正在运行的任务">
            <span className="sh-set-mono">{health.runtime?.running ?? 0}</span>
          </Row>
        ) : null}
        <Row label="默认上游" hint={ark?.offline_reason ? `${ark.offline_reason}${ark.offline_fix ? ` · ${ark.offline_fix}` : ''}` : ark?.base_url}>
          {ark ? (ark.offline_reason ? <Badge tone="bad">不可用</Badge> : ark.mock ? <Badge tone="warn">演示素材</Badge> : <Badge tone="ok">可调用 · {ark.provider_key || '环境变量'}</Badge>) : <Badge tone="muted">未知</Badge>}
        </Row>
      </Group>

      <Group title="模型渠道" extra={isAdmin && providers.length ? (
        <button type="button" className="sh-set-btn sm" disabled={checkingAll} onClick={() => void checkAll()}>
          {checkingAll ? <Spin size={12} /> : <Link2 size={12} />}{checkingAll ? '检测中…' : '全部检测'}
        </button>
      ) : undefined}>
        {!providers.length ? <div className="sh-set-note">还没有渠道。<button type="button" className="sh-set-link" onClick={onModels}>去添加</button></div> : null}
        {providers.map((provider) => {
          const check = checks[provider.key]
          const result = check?.result
          const explain = result && !result.ok ? explainProviderFailure(result) : null
          return (
            <Row key={provider.key} label={provider.name}
              hint={explain ? `${explain.reason} · ${explain.fix}${check?.ms !== undefined ? ` · 耗时 ${formatMs(check.ms)}` : ''}` : result?.ok ? `连接正常，${result.count ?? 0} 个模型${check?.ms !== undefined ? ` · 耗时 ${formatMs(check.ms)}` : ''}` : `${provider.base_url} · ${provider.has_key ? '已配 Key' : '缺 Key'}${provider.enabled ? '' : ' · 已停用'}`}>
              <div className="sh-set-inline">
                {check?.testing ? <Badge tone="muted"><Spin size={11} />测试中…</Badge>
                  : result ? <Badge tone={result.ok ? 'ok' : 'bad'}>{result.ok ? '通过' : '未通过'}</Badge>
                    : !provider.enabled ? <Badge tone="muted">已停用</Badge>
                      : !provider.has_key ? <Badge tone="warn">缺 Key</Badge>
                        : <Badge tone="muted">未检测</Badge>}
                {isAdmin ? (
                  <button type="button" className="sh-set-btn xs" disabled={check?.testing} onClick={() => void checkProvider(provider.key)}>检测</button>
                ) : null}
              </div>
            </Row>
          )
        })}
      </Group>

      <Group title="ComfyUI">
        {!instances.length ? <div className="sh-set-note">还没有添加 ComfyUI。<button type="button" className="sh-set-link" onClick={onModels}>去添加</button></div> : null}
        {instances.map((instance) => (
          <Row key={instance.id} label={instance.name} hint={`${instance.base_url}${instance.last_seen_at ? ` · 上次在线 ${formatTime(instance.last_seen_at)}` : ''}${instance.status === 'online' ? '' : ' · 云机关机了也显示离线，到「服务与模型 → ComfyUI」看卡片上的状态'}`}>
            {/* q1126u：离线多半是云机关机省钱，按全站规则用橙色提醒，不用失败的红色 */}
            {instance.status === 'online' ? <Badge tone="ok">在线 · 排队 {instance.queue_length}</Badge> : <Badge tone="warn">离线</Badge>}
          </Row>
        ))}
      </Group>

      <Group title="最近失败的任务">
        {failed === null ? <div className="sh-set-loading"><Spin />读取中…</div> : null}
        {failed && !failed.length ? <div className="sh-set-note ok"><Check size={13} />最近没有失败的任务</div> : null}
        {(failed || []).map((task) => (
          <div key={task.id} className="sh-set-task">
            <div className="h">
              <b>{TASK_LABELS[task.task_type] || taskTypeLabel(task.task_type)}</b>
              <span className="sh-set-muted">{formatTime(task.finished_at || task.created_at)}</span>
              <span className="sh-grow" />
              <button type="button" className="sh-set-btn xs" disabled={!!retryState[task.id]} onClick={() => void (async () => {
                if (retryState[task.id]) return
                /* G2（11-25）：只有出图、出片、配音、云机这类花钱的才确认，写稿、拆分镜等直接重试 */
                const confirm = retryConfirmOf(task, TASK_LABELS[task.task_type] || taskTypeLabel(task.task_type))
                if (confirm && !(await ask.confirm({ ...confirm, danger: true }))) return
                setRetryState((m) => ({ ...m, [task.id]: 'busy' }))
                try {
                  await post(`/tasks/${task.id}/retry`)
                  setRetryState((m) => ({ ...m, [task.id]: 'done' }))
                  toast.ok('已重新提交，进度在「任务记录」里看')
                  void load()
                } catch (error) {
                  setRetryState((m) => {
                    const next = { ...m }
                    delete next[task.id]
                    return next
                  })
                  toast.err(errorText(error))
                }
              })()}>{retryState[task.id] === 'busy' ? '提交中…' : retryState[task.id] === 'done' ? '已重试' : '重试'}</button>
            </div>
            {(() => {
              const friendly = friendlyUpstreamError(String(task.error || ''))
              return (
                <div className="e" title={friendly.detail || undefined}>
                  {friendly.text || task.stage || '没有返回错误原因'}
                </div>
              )
            })()}
          </div>
        ))}
      </Group>
    </>
  )
}

/* ======================================================================
   键盘快捷键（只读，和代码里实际绑定的一致）
   ====================================================================== */

const SHORTCUT_GROUPS: Array<{ title: string; items: Array<[string, string]> }> = [
  {
    title: '画布',
    items: [
      ['撤销', 'Ctrl + Z'],
      ['重做', 'Ctrl + Shift + Z / Ctrl + Y'],
      ['全选节点', 'Ctrl + A'],
      ['复制 / 粘贴节点', 'Ctrl + C / Ctrl + V'],
      ['创建副本', 'Ctrl + D'],
      ['删除选中', 'Delete / Backspace'],
      ['选择工具', 'V'],
      ['平移工具', 'H（或按住空格拖动）'],
      ['适应画布', 'F'],
      ['关闭菜单 / 取消', 'Esc'],
    ],
  },
  {
    title: '图片标注',
    items: [
      ['画笔 / 矩形 / 填充', 'B / R / G'],
      ['文字 / 橡皮擦', 'T / E'],
      ['调粗细', '[ / ]（按住 Shift 一次 10）'],
      ['撤销 / 重做', 'Ctrl + Z / Ctrl + Shift + Z'],
      ['保存', 'Ctrl + S'],
    ],
  },
  {
    title: '设置',
    items: [
      ['关闭设置', 'Esc'],
      ['下拉菜单换选项', '↑ / ↓（Enter 选中，Esc 收起）'],
      ['保存内置提示词', 'Ctrl + S'],
      ['输入框立即保存', 'Enter'],
    ],
  },
]

function ShortcutsSection() {
  return (
    <>
      {SHORTCUT_GROUPS.map((group) => (
        <Group key={group.title} title={group.title}>
          {group.items.map(([label, keys]) => (
            <Row key={label} label={label}>
              <span className="sh-set-keys">
                {keys.split(/(\s\/\s|\s\+\s|（.*）)/).map((part, index) => (
                  /^\s[/+]\s$/.test(part) ? <i key={index}>{part.trim()}</i>
                    : /^（/.test(part) ? <small key={index}>{part}</small>
                      : part ? <kbd key={index}>{part}</kbd> : null
                ))}
              </span>
            </Row>
          ))}
        </Group>
      ))}
    </>
  )
}

import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import { ArrowDown, ArrowUp, History, PanelRightOpen, Plus, Sparkles, X } from 'lucide-react'
import { ApiError, del, get, getApiBase, getToken, patch, post } from '../lib/api'
import { useAsk, useToast } from '../lib/store'
import { WORKSPACE_ASSISTANT_EVENT, emitAiState, type WorkspaceAssistantEventDetail } from '../lib/aiAssistant'
import ModelPicker from './ModelPicker'
import { taskRetryCost } from '../lib/taskCost'
import { stripThinking } from '../lib/generationStream'
import '../styles/workspace-assistant.css'

/* ================================================================ 类型 */

export type AssistantTab = 'story' | 'outline' | 'body' | 'assets' | 'video'
export type AssistantTarget = 'story' | 'logline' | 'outline' | 'episode' | 'character' | 'new_episode'

export type AssistantApplied = {
  target: AssistantTarget
  /** 写回后的完整内容（故事设定原文要同步进工作台的原文框） */
  text: string
  episodeId?: string
}

type Proposal = {
  id: string
  target: AssistantTarget | string
  label: string
  mode: 'replace' | 'append'
  content: string
  original: string
  status: 'pending' | 'applied' | 'undone' | 'dismissed' | 'invalid'
  invalid?: string
  previous?: string
  episode_id?: string
  episode_index?: number
  title?: string
  original_title?: string
  character_index?: number
  last_episode_id?: string | null
}

/* 打磨 12：回复里的「动作按钮」（后端解析 :::action 块并校验过集数 / 片段 / 素材都真实存在）。
   点了才由工作台用它现有的处理函数去做，助手自己不动手。 */
export type AssistantActionKind = 'goto' | 'analyze' | 'storyboard' | 'prompts' | 'assets' | 'render' | 'locate'
export type AssistantAction = {
  id: string
  do: AssistantActionKind
  /** free 不花钱；text 调文本模型；image 出图；render 出片 / 云机 */
  cost: 'free' | 'text' | 'image' | 'render'
  label: string
  reason?: string
  status: 'pending' | 'done' | 'failed'
  note?: string | null
  step?: AssistantTab
  episode_index?: number
  episode_id?: string
  clip_nos?: number[]
  clip_indexes?: number[]
  clip_ids?: Array<string | null>
  kind?: string
  asset_id?: string
  asset_name?: string
}

/** 按钮旁边那句「花不花钱」：花钱的用 lib/taskCost 里同一份说法 */
function actionCostText(action: AssistantAction): string {
  if (action.cost === 'free') return '不花钱'
  if (action.cost === 'text') return action.do === 'prompts' ? '会调用文本模型（每段 1 次）' : '会调用 1 次文本模型'
  const what = taskRetryCost({ domain: 'comic', task_type: action.cost === 'image' ? 'extract_assets' : 'render_episode' }).what
  return `要花钱：${what}，点了会先让你确认`
}

type ChatMessage = {
  id: string
  role: 'user' | 'assistant'
  content: string
  proposals: Proposal[]
  actions?: AssistantAction[]
  error?: string | null
  stopped?: boolean
  /** 只在本地：还在生成 / 刚开始思考 */
  streaming?: boolean
  /** 只在本地：失败的那条回复对应的用户原话，用来「重试」 */
  retryText?: string
  quote?: string
}

type SessionItem = { id: string; title: string; message_count: number; updated_at: string | null }

/** 外部（空状态文案、入口按钮）唤起助手：open=true 打开，text 预填，send=true 直接发送。
 *  q1125c：事件名和 openWorkspaceAssistant 挪到 lib/aiAssistant.ts（组件文件只导出组件，热更新不退成整页刷新） */
const ASSISTANT_EVENT = WORKSPACE_ASSISTANT_EVENT
export type AssistantEventDetail = WorkspaceAssistantEventDetail

/* ================================================================ 小工具 */

/** 面板顶部的上下文标签：发消息时自动带上的「所在步骤」 */
const CONTEXT_LABEL: Record<AssistantTab, string> = { story: '故事设定', outline: '分集大纲', body: '分集正文', assets: '素材设定', video: '分镜脚本' }

const MIN_W = 340
const DEFAULT_W = 420
const MAIN_MIN_W = 900

const lsGet = (key: string) => {
  try {
    return window.localStorage.getItem(key)
  } catch {
    return null
  }
}
const lsSet = (key: string, value: string | null) => {
  try {
    if (value === null) window.localStorage.removeItem(key)
    else window.localStorage.setItem(key, value)
  } catch {
    /* 隐私模式等写不进去就算了 */
  }
}

function maxWidth() {
  return Math.max(MIN_W, Math.min(760, Math.round(window.innerWidth * 0.55)))
}

function clampWidth(value: number) {
  return Math.round(Math.min(maxWidth(), Math.max(MIN_W, value)))
}

const hasCjk = (text: string) => /[\u4e00-\u9fff]/.test(text)

function friendlyError(error: unknown): string {
  if (error instanceof ApiError) {
    const msg = String(error.message || '')
    if (error.status === 404 && hasCjk(msg) && !/Not Found/i.test(msg)) return msg
    if (error.status === 404 || error.status === 405) {
      return '后端还没加载 AI 助手：请重启后端（双击仓库根目录的 _check_and_run.cmd）后再试'
    }
    if (error.status === 0) return '连接不上后端，请确认后端已启动后重试'
    if (error.status === 401) return '登录已过期，请重新登录后再试'
    if (error.status === 409) return hasCjk(msg) ? msg : '上一条还在生成中，请等它完成或先点「停止」'
    if (error.status === 413 || error.status === 422) return '内容太长或格式不对：消息最多 8000 字，请精简后再发'
    if (error.status === 429) return '请求太频繁了，模型那边暂时限流，请等一两分钟再试'
    if (error.status >= 500 && !hasCjk(msg)) return '后端出错了，请稍后重试；如果一直失败，重启后端看看'
    return hasCjk(msg) ? msg : '请求失败，请稍后重试'
  }
  if (error instanceof TypeError) return '网络连接中断了，请检查后端是否还在运行后重试'
  const msg = (error as Error)?.message || ''
  return msg && hasCjk(msg) ? msg : '出错了，请重试'
}

/* ---------- 回复正文：拆成普通文字和 :::change 块 ---------- */

type Segment =
  | { kind: 'text'; text: string }
  | { kind: 'change'; head: string; content: string; closed: boolean; order: number }

function splitSegments(raw: string): Segment[] {
  const lines = raw.split('\n')
  const out: Segment[] = []
  let buffer: string[] = []
  let change: { head: string; lines: string[] } | null = null
  let order = 0
  /* :::action 块不显示原文，按钮由 message.actions 画（后端校验过的才有） */
  let inAction = false
  const flushText = () => {
    // 去掉模型偶尔包在块外面的 ``` 围栏
    const text = buffer.join('\n').replace(/^\s*```\w*\s*$/gm, '').trim()
    if (text) out.push({ kind: 'text', text })
    buffer = []
  }
  for (const line of lines) {
    if (!change && /^:::action\b/.test(line.trim())) {
      inAction = !/\S\s*:::$/.test(line.trim().replace(/^:::action/, ''))
      continue
    }
    if (inAction) {
      const trimmed = line.trim()
      if (trimmed === ':::') {
        inAction = false
        continue
      }
      if (!/^:::change\b/.test(trimmed)) continue
      inAction = false
    }
    if (!change && /^:::change\b/.test(line.trim())) {
      flushText()
      change = { head: line.trim().replace(/^:::change\s*/, ''), lines: [] }
      continue
    }
    if (change && line.trim() === ':::') {
      out.push({ kind: 'change', head: change.head, content: change.lines.join('\n').trim(), closed: true, order: order++ })
      change = null
      continue
    }
    if (change) change.lines.push(line)
    else buffer.push(line)
  }
  if (change) out.push({ kind: 'change', head: change.head, content: change.lines.join('\n').trim(), closed: false, order: order++ })
  flushText()
  return out
}

function headLabel(head: string) {
  const target = /target=(\S+)/.exec(head)?.[1] || ''
  const episode = /episode=(\d+)/.exec(head)?.[1]
  const name = /name=("([^"]*)"|\S+)/.exec(head)
  const map: Record<string, string> = {
    story: '故事设定原文',
    logline: '一句话故事',
    outline: `第${episode || '?'}集 · 梗概`,
    episode: `第${episode || '?'}集 · ${/mode=append/.test(head) ? '续写' : '正文'}`,
    character: `人物 · ${name ? name[2] ?? name[1] : '?'}`,
    new_episode: '新增一集',
  }
  return map[target] || '修改建议'
}

/* ---------- 迷你 markdown：标题、列表、引用、粗体、行内代码、分隔线 ---------- */

function inline(text: string, keyBase: string): ReactNode[] {
  const out: ReactNode[] = []
  const re = /(\*\*[^*]+\*\*|`[^`]+`)/g
  let last = 0
  let index = 0
  for (const m of text.matchAll(re)) {
    const at = m.index ?? 0
    if (at > last) out.push(text.slice(last, at))
    const token = m[0]
    out.push(token.startsWith('**')
      ? <strong key={`${keyBase}-${index++}`}>{token.slice(2, -2)}</strong>
      : <code key={`${keyBase}-${index++}`}>{token.slice(1, -1)}</code>)
    last = at + token.length
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}

function Markdown({ text }: { text: string }) {
  const blocks: ReactNode[] = []
  const lines = text.split('\n')
  let list: { ordered: boolean; items: string[] } | null = null
  let para: string[] = []
  const flushPara = () => {
    if (!para.length) return
    const key = `p-${blocks.length}`
    blocks.push(
      <p key={key}>
        {para.map((line, i) => (
          <Fragment key={i}>
            {i ? <br /> : null}
            {inline(line, `${key}-${i}`)}
          </Fragment>
        ))}
      </p>,
    )
    para = []
  }
  const flushList = () => {
    if (!list) return
    const key = `l-${blocks.length}`
    const items = list.items.map((item, i) => <li key={i}>{inline(item, `${key}-${i}`)}</li>)
    blocks.push(list.ordered ? <ol key={key}>{items}</ol> : <ul key={key}>{items}</ul>)
    list = null
  }
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '')
    const heading = /^(#{1,4})\s+(.*)$/.exec(line)
    const bullet = /^\s*[-*•]\s+(.*)$/.exec(line)
    const ordered = /^\s*\d+[.、)]\s+(.*)$/.exec(line)
    if (!line.trim()) {
      flushPara()
      flushList()
    } else if (heading) {
      flushPara()
      flushList()
      blocks.push(<div key={`h-${blocks.length}`} className={`h h${heading[1].length}`}>{inline(heading[2], `h-${blocks.length}`)}</div>)
    } else if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
      flushPara()
      flushList()
      blocks.push(<hr key={`hr-${blocks.length}`} />)
    } else if (line.startsWith('>')) {
      flushPara()
      flushList()
      blocks.push(<blockquote key={`q-${blocks.length}`}>{inline(line.replace(/^>\s?/, ''), `q-${blocks.length}`)}</blockquote>)
    } else if (bullet || ordered) {
      flushPara()
      const isOrdered = Boolean(ordered && !bullet)
      if (list && list.ordered !== isOrdered) flushList()
      if (!list) list = { ordered: isOrdered, items: [] }
      list.items.push((bullet ? bullet[1] : ordered![1]) || '')
    } else {
      flushList()
      para.push(line)
    }
  }
  flushPara()
  flushList()
  return <div className="sh-wa-md">{blocks}</div>
}

/* ---------- 对比：按行 LCS，改动行内再标出首尾相同之外的部分 ---------- */

type DiffRow = { kind: 'same' | 'add' | 'del'; text: string; parts?: Array<[boolean, string]> }

/** 两行之间按字做 LCS，返回两边各自的 [是否改动, 文字] 片段 */
function charParts(before: string, after: string): [Array<[boolean, string]>, Array<[boolean, string]>] {
  const a = Array.from(before)
  const b = Array.from(after)
  const dp: Uint16Array[] = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1))
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  const left: Array<[boolean, string]> = []
  const right: Array<[boolean, string]> = []
  const push = (list: Array<[boolean, string]>, changed: boolean, ch: string) => {
    const last = list[list.length - 1]
    if (last && last[0] === changed) last[1] += ch
    else list.push([changed, ch])
  }
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      push(left, false, a[i++])
      push(right, false, b[j++])
    } else if (dp[i + 1][j] >= dp[i][j + 1]) push(left, true, a[i++])
    else push(right, true, b[j++])
  }
  while (i < a.length) push(left, true, a[i++])
  while (j < b.length) push(right, true, b[j++])
  return [left, right]
}

function lineDiff(before: string, after: string): DiffRow[] | null {
  const a = before.split('\n')
  const b = after.split('\n')
  if (a.length * b.length > 1_500_000) return null
  const dp: Uint16Array[] = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1))
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  const rows: DiffRow[] = []
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      rows.push({ kind: 'same', text: a[i] })
      i += 1
      j += 1
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      rows.push({ kind: 'del', text: a[i++] })
    } else {
      rows.push({ kind: 'add', text: b[j++] })
    }
  }
  while (i < a.length) rows.push({ kind: 'del', text: a[i++] })
  while (j < b.length) rows.push({ kind: 'add', text: b[j++] })
  /* 相邻的「删一行、加一行」：逐字标出真正变了的字（太长的行就整行标） */
  for (let k = 0; k + 1 < rows.length; k += 1) {
    const del = rows[k]
    const add = rows[k + 1]
    if (del.kind !== 'del' || add.kind !== 'add') continue
    if (del.text.length * add.text.length > 160_000) continue
    const [left, right] = charParts(del.text, add.text)
    const kept = left.filter(([changed]) => !changed).reduce((n, [, text]) => n + text.length, 0)
    /* 几乎全改了就别逐字标，反而难读 */
    if (kept >= Math.min(del.text.length, add.text.length) * 0.3) {
      del.parts = left
      add.parts = right
    }
    k += 1
  }
  return rows
}

function DiffView({ before, after }: { before: string; after: string }) {
  const rows = useMemo(() => lineDiff(before, after), [before, after])
  if (!rows) return <div className="sh-wa-plain">{after}</div>
  /* 长文只展示改动附近，未改动的大段折叠 */
  const keep = new Set<number>()
  rows.forEach((row, index) => {
    if (row.kind === 'same') return
    for (let k = Math.max(0, index - 2); k <= Math.min(rows.length - 1, index + 2); k += 1) keep.add(k)
  })
  const out: ReactNode[] = []
  let skipped = 0
  rows.forEach((row, index) => {
    if (!keep.has(index)) {
      skipped += 1
      return
    }
    if (skipped) {
      out.push(<div key={`s-${index}`} className="sk">… 未改动 {skipped} 行 …</div>)
      skipped = 0
    }
    const text = row.text || ' '
    out.push(
      <div key={index} className={`r ${row.kind}`}>
        <span className="g">{row.kind === 'add' ? '+' : row.kind === 'del' ? '−' : ' '}</span>
        {row.parts ? (
          <span>
            {row.parts.map(([changed, part], i) => (changed ? <mark key={i}>{part}</mark> : <Fragment key={i}>{part}</Fragment>))}
          </span>
        ) : <span>{text}</span>}
      </div>,
    )
  })
  if (skipped) out.push(<div key="s-end" className="sk">… 未改动 {skipped} 行 …</div>)
  if (!rows.some((row) => row.kind !== 'same')) return <div className="sh-wa-plain sh-wa-muted">内容和原文一样，没有改动</div>
  return <div className="sh-wa-diff">{out}</div>
}

/** 写回后在工作台里找到对应文字，滚过去闪一下 */
function flashWorkspace(content: string) {
  const probe = content.replace(/\s+/g, '').slice(0, 18)
  if (probe.length < 4) return
  const root = document.querySelector('.sh-ws') || document.body
  const squash = (value: string) => value.replace(/\s+/g, '')
  let hit: HTMLElement | null = null
  for (const area of Array.from(root.querySelectorAll<HTMLTextAreaElement>('textarea'))) {
    if (squash(area.value).includes(probe)) {
      hit = area
      break
    }
  }
  if (!hit) {
    const candidates = Array.from(root.querySelectorAll<HTMLElement>('p, .sf-asset-body, .sf-small, div'))
      .filter((el) => el.childElementCount < 6 && squash(el.textContent || '').includes(probe))
    hit = candidates.sort((x, y) => (x.textContent || '').length - (y.textContent || '').length)[0] || null
  }
  if (!hit || hit.closest('.sh-wa')) return
  hit.scrollIntoView({ block: 'center', behavior: 'smooth' })
  hit.classList.remove('sh-wa-flash')
  void hit.offsetWidth
  hit.classList.add('sh-wa-flash')
  window.setTimeout(() => hit?.classList.remove('sh-wa-flash'), 2400)
}

/* ================================================================ 组件 */

/* 记住工作台里最后一次聚焦的输入框和光标位置，供「插入到光标处」使用 */
const caret: { el: HTMLTextAreaElement | HTMLInputElement | null; start: number; end: number } = { el: null, start: 0, end: 0 }
if (typeof document !== 'undefined') {
  const track = (event: Event) => {
    const el = event.target as HTMLTextAreaElement | HTMLInputElement | null
    if (!el || !(el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && el.type === 'text'))) return
    if (el.closest('.sh-wa') || el.readOnly || el.disabled) return
    caret.el = el
    caret.start = el.selectionStart ?? el.value.length
    caret.end = el.selectionEnd ?? caret.start
  }
  for (const name of ['focusin', 'keyup', 'mouseup', 'select', 'input']) document.addEventListener(name, track, true)
}

/** 像用户打字一样把文字插到光标处（走工作台自己的保存逻辑，不直接改库） */
function insertAtCaret(text: string): boolean {
  const el = caret.el
  if (!el || !el.isConnected) return false
  const start = Math.min(caret.start, el.value.length)
  const end = Math.min(Math.max(caret.end, start), el.value.length)
  const next = el.value.slice(0, start) + text + el.value.slice(end)
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, next)
  el.dispatchEvent(new Event('input', { bubbles: true }))
  const pos = start + text.length
  el.focus()
  try {
    el.setSelectionRange(pos, pos)
  } catch {
    /* 某些输入框不支持 */
  }
  caret.start = pos
  caret.end = pos
  el.scrollIntoView({ block: 'center', behavior: 'smooth' })
  el.classList.remove('sh-wa-flash')
  void el.offsetWidth
  el.classList.add('sh-wa-flash')
  window.setTimeout(() => el.classList.remove('sh-wa-flash'), 2400)
  return true
}

export default function WorkspaceAssistant({
  projectId,
  tab,
  episodeId,
  defaultModel,
  analyzed,
  embedded = false,
  onApplied,
  actionBlock,
  onAction,
}: {
  projectId: string
  tab: AssistantTab
  episodeId: string | null
  defaultModel: string
  analyzed: boolean
  embedded?: boolean
  onApplied: (info: AssistantApplied) => void | Promise<void>
  /** 动作按钮现在能不能点：返回原因（按钮灰掉并显示）或 null */
  actionBlock?: (action: AssistantAction) => string | null
  /** 用户点了动作按钮：工作台用现有处理函数执行；返回 false = 用户在确认框里取消了 */
  onAction?: (action: AssistantAction) => Promise<boolean | void> | boolean | void
}) {
  const toast = useToast()
  const ask = useAsk()
  const [open, setOpen] = useState(() => lsGet('sh.wa.open') === '1')
  const [collapsed, setCollapsed] = useState(false)
  const [width, setWidth] = useState(() => clampWidth(Number(lsGet('sh.wa.width')) || DEFAULT_W))
  const [top, setTop] = useState(0)
  const [push, setPush] = useState(true)
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [sessionId, setSessionId] = useState<string | null>(() => lsGet(`sh.wa.session.${projectId}`))
  const [sessions, setSessions] = useState<SessionItem[] | null>(null)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [draft, setDraft] = useState(() => lsGet(`sh.wa.draft.${projectId}`) || '')
  const [quote, setQuote] = useState('')
  const [model, setModel] = useState(() => lsGet('sh.wa.model') || defaultModel || '')
  const [busy, setBusy] = useState(false)
  const [phase, setPhase] = useState('')
  const [applying, setApplying] = useState<string | null>(null)
  /* 正在执行的动作按钮 id */
  const [acting, setActing] = useState<string | null>(null)
  const [loadingSession, setLoadingSession] = useState(false)
  /* 每张修改建议卡片看「对比」还是「新文」 */
  const [views, setViews] = useState<Record<string, 'diff' | 'new'>>({})
  /* 长卡片是否展开 */
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  /* 刚应用的修改：底部撤销提示条 */
  const [undoBar, setUndoBar] = useState<{ messageId: string; proposalId: string; label: string } | null>(null)
  /* 用户上翻后显示「回到底部」 */
  const [showJump, setShowJump] = useState(false)
  /* 收起动画进行中 */
  const [closing, setClosing] = useState(false)
  const scrollMemo = useRef<Map<string, number>>(new Map())
  const historyRef = useRef<HTMLDivElement>(null)
  const flushRef = useRef<number | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const stickRef = useRef(true)
  const sendRef = useRef<(text: string, opts?: { retry?: boolean }) => Promise<void>>(async () => undefined)

  /* ---------- 记住：开关、宽度、草稿、当前对话、模型 ---------- */
  useEffect(() => lsSet('sh.wa.open', open ? '1' : '0'), [open])
  /* 告诉顶栏「AI 助手」按钮现在开没开；离开工作台时算关闭 */
  useEffect(() => {
    emitAiState({ open, source: 'workspace' })
  }, [open])
  useEffect(() => () => emitAiState({ open: false, source: 'workspace' }), [])
  const openRef = useRef(open)
  openRef.current = open
  useEffect(() => lsSet('sh.wa.width', String(width)), [width])
  const draftProjectRef = useRef(projectId)
  useEffect(() => {
    /* 换了项目：读那个项目自己的草稿和对话，不把上一个项目的草稿写过去 */
    if (draftProjectRef.current === projectId) return
    draftProjectRef.current = projectId
    setDraft(lsGet(`sh.wa.draft.${projectId}`) || '')
    setSessionId(lsGet(`sh.wa.session.${projectId}`))
    setMessages([])
  }, [projectId])
  useEffect(() => {
    if (draftProjectRef.current === projectId) lsSet(`sh.wa.draft.${projectId}`, draft || null)
  }, [draft, projectId])
  useEffect(() => lsSet(`sh.wa.session.${projectId}`, sessionId), [sessionId, projectId])
  useEffect(() => {
    if (model) lsSet('sh.wa.model', model)
  }, [model])

  /* ---------- 版式：贴在工作台右侧，空间够就挤开主区，不够就浮在上面 ---------- */
  const visible = open && !collapsed
  useLayoutEffect(() => {
    const measure = () => {
      const host = document.querySelector('.sh-ws') as HTMLElement | null
      setTop(host ? Math.max(0, Math.round(host.getBoundingClientRect().top)) : 0)
      setPush(window.innerWidth - width >= MAIN_MIN_W)
      setWidth((current) => clampWidth(current))
    }
    measure()
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [width, open])
  useEffect(() => {
    const root = document.documentElement
    root.style.setProperty('--sh-wa-w', `${width}px`)
    root.style.setProperty('--sh-wa-top', `${top}px`)
    root.classList.toggle('sh-wa-push', visible && push)
    return () => {
      root.classList.remove('sh-wa-push')
    }
  }, [visible, push, width, top])

  /* ---------- 拖宽 ---------- */
  const dragRef = useRef<{ x: number; w: number } | null>(null)
  function onResizeDown(event: ReactPointerEvent<HTMLDivElement>) {
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    dragRef.current = { x: event.clientX, w: width }
    document.documentElement.classList.add('sh-wa-resizing')
  }
  function onResizeMove(event: ReactPointerEvent<HTMLDivElement>) {
    const drag = dragRef.current
    if (!drag) return
    setWidth(clampWidth(drag.w + (drag.x - event.clientX)))
  }
  function onResizeUp() {
    dragRef.current = null
    document.documentElement.classList.remove('sh-wa-resizing')
  }

  /* ---------- 对话：读历史 ---------- */
  const loadSession = useCallback(async (id: string) => {
    abortRef.current?.abort()
    setLoadingSession(true)
    try {
      const out = await get<{ messages: ChatMessage[] }>(`/projects/${projectId}/assistant/sessions/${id}`)
      setMessages((out.messages || []).map((m) => ({ ...m, proposals: m.proposals || [] })))
      setSessionId(id)
      /* 回到这段对话之前看到的位置；没看过就到底部 */
      const memo = scrollMemo.current.get(id)
      stickRef.current = memo === undefined
      window.requestAnimationFrame(() => {
        const list = listRef.current
        if (list && memo !== undefined) list.scrollTop = memo
      })
    } catch (error) {
      setSessionId(null)
      setMessages([])
      /* 对话已删除 / 后端还没加载：回到新对话；其他错误才提示 */
      if (!(error instanceof ApiError && error.status === 404)) toast.err(friendlyError(error))
    } finally {
      setLoadingSession(false)
    }
  }, [projectId, toast])

  const restoredRef = useRef('')
  useEffect(() => {
    if (!open || restoredRef.current === projectId) return
    restoredRef.current = projectId
    const saved = lsGet(`sh.wa.session.${projectId}`)
    if (saved) void loadSession(saved)
  }, [open, projectId, loadSession])

  async function refreshSessions() {
    try {
      const out = await get<{ items: SessionItem[] }>(`/projects/${projectId}/assistant/sessions`)
      setSessions(out.items || [])
    } catch (error) {
      setSessions([])
      toast.err(friendlyError(error))
    }
  }

  function newSession() {
    if (busy) abortRef.current?.abort()
    setMessages([])
    setSessionId(null)
    setHistoryOpen(false)
    setUndoBar(null)
    stickRef.current = true
    window.requestAnimationFrame(() => inputRef.current?.focus())
  }

  async function removeSession(id: string) {
    const yes = await ask.confirm({ title: '删除这段对话？', body: '只删除对话记录，已经写进剧本的内容不受影响。', danger: true, okText: '删除' })
    if (!yes) return
    try {
      await del(`/projects/${projectId}/assistant/sessions/${id}`)
      setSessions((current) => (current || []).filter((item) => item.id !== id))
      if (id === sessionId) newSession()
    } catch (error) {
      toast.err(friendlyError(error))
    }
  }

  /* ---------- 自动滚到底（用户往上翻时不拉回） ---------- */
  useLayoutEffect(() => {
    const list = listRef.current
    if (list && stickRef.current) list.scrollTop = list.scrollHeight
  }, [messages, phase])
  /* 收起再展开：恢复之前的滚动位置 */
  useLayoutEffect(() => {
    if (!visible) return
    const list = listRef.current
    if (!list) return
    const memo = scrollMemo.current.get(sessionId || '__new')
    if (stickRef.current || memo === undefined) list.scrollTop = list.scrollHeight
    else list.scrollTop = memo
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible])
  function onListScroll() {
    const list = listRef.current
    if (!list) return
    const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 80
    stickRef.current = nearBottom
    setShowJump(!nearBottom && list.scrollHeight > list.clientHeight + 160)
    scrollMemo.current.set(sessionId || '__new', list.scrollTop)
  }
  function jumpToBottom() {
    const list = listRef.current
    if (!list) return
    stickRef.current = true
    setShowJump(false)
    list.scrollTo({ top: list.scrollHeight, behavior: 'smooth' })
  }

  /* ---------- 输入框自动增高 ---------- */
  useLayoutEffect(() => {
    const input = inputRef.current
    if (!input) return
    input.style.height = 'auto'
    input.style.height = `${Math.min(200, Math.max(64, input.scrollHeight))}px`
  }, [draft, visible])

  /* ---------- 页面上选中的文字 → 引用 ---------- */
  useEffect(() => {
    if (!visible) return
    const pick = (text: string, from: Node | null) => {
      if (!from || (from instanceof Element ? from : from.parentElement)?.closest('.sh-wa')) return
      const value = text.trim()
      if (value.length >= 2) setQuote(value.slice(0, 3000))
    }
    const onSelection = () => {
      const selection = window.getSelection()
      if (!selection || selection.isCollapsed) return
      pick(selection.toString(), selection.anchorNode)
    }
    const onSelect = (event: Event) => {
      const target = event.target as HTMLTextAreaElement | HTMLInputElement | null
      if (!target || typeof target.selectionStart !== 'number' || target.selectionStart === target.selectionEnd) return
      pick(target.value.slice(target.selectionStart, target.selectionEnd ?? target.selectionStart), target)
    }
    document.addEventListener('mouseup', onSelection)
    document.addEventListener('select', onSelect, true)
    return () => {
      document.removeEventListener('mouseup', onSelection)
      document.removeEventListener('select', onSelect, true)
    }
  }, [visible])

  /* ---------- 外部唤起 ---------- */
  useEffect(() => {
    const onEvent = (event: Event) => {
      const detail = (event as CustomEvent<AssistantEventDetail>).detail || {}
      detail.handled = true
      /* 顶栏统一入口：再点一次就关上 */
      if (detail.toggle && openRef.current) {
        setHistoryOpen(false)
        setOpen(false)
        return
      }
      setOpen(true)
      setCollapsed(false)
      if (detail.send && detail.text) {
        void sendRef.current(detail.text)
      } else if (detail.text) {
        setDraft(detail.text)
        window.requestAnimationFrame(() => inputRef.current?.focus())
      } else {
        window.requestAnimationFrame(() => inputRef.current?.focus())
      }
    }
    window.addEventListener(ASSISTANT_EVENT, onEvent)
    return () => window.removeEventListener(ASSISTANT_EVENT, onEvent)
  }, [])

  useEffect(() => () => abortRef.current?.abort(), [])

  /* 历史面板：点外面或按 Esc 关闭 */
  useEffect(() => {
    if (!historyOpen) return
    const onDown = (event: MouseEvent) => {
      const target = event.target as Element | null
      if (!target || historyRef.current?.contains(target) || target.closest('.sh-wa-hist-btn')) return
      setHistoryOpen(false)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      setHistoryOpen(false)
    }
    document.addEventListener('mousedown', onDown, true)
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('mousedown', onDown, true)
      document.removeEventListener('keydown', onKey, true)
    }
  }, [historyOpen])

  /* 撤销提示条 8 秒后自动收起 */
  useEffect(() => {
    if (!undoBar) return
    const timer = window.setTimeout(() => setUndoBar(null), 8000)
    return () => window.clearTimeout(timer)
  }, [undoBar])

  /* 「收起」并入「关闭」：草稿和会话都存在本地，关掉不会丢；入口统一在顶栏「AI 助手」 */
  function collapse() {
    setHistoryOpen(false)
    setClosing(true)
    window.setTimeout(() => {
      setClosing(false)
      setOpen(false)
    }, 160)
  }

  /* ---------- 发送（SSE 流式） ---------- */
  async function send(text: string, opts: { retry?: boolean } = {}) {
    const message = text.trim()
    if (!message || abortRef.current) return
    const controller = new AbortController()
    abortRef.current = controller
    const sentQuote = quote
    const userId = `local-u-${Date.now()}`
    const botId = `local-a-${Date.now()}`
    stickRef.current = true
    setMessages((current) => [
      ...(opts.retry ? current.filter((item) => !(item.role === 'assistant' && item.retryText === message)) : current),
      ...(opts.retry ? [] : [{ id: userId, role: 'user' as const, content: message, proposals: [], quote: sentQuote || undefined }]),
      { id: botId, role: 'assistant', content: '', proposals: [], streaming: true },
    ])
    if (!opts.retry) {
      setDraft('')
      setQuote('')
    }
    setBusy(true)
    setPhase(/方案/.test(message) ? '创作方案生成中' : /改写|润色|改一下|修改|改成/.test(message) ? '正在改写' : /续写|接着写|下一集/.test(message) ? '正在续写' : '')
    let content = ''
    let finished = false
    /* meta 事件会把本地 id 换成后端 id，之后的更新都按新 id 找 */
    let currentBotId = botId
    const patchBot = (patchData: Partial<ChatMessage>) => {
      const target = currentBotId
      setMessages((current) => current.map((item) => (item.id === target ? { ...item, ...patchData } : item)))
    }
    try {
      const response = await fetch(`${getApiBase()}/projects/${projectId}/assistant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', Authorization: `Bearer ${getToken()}` },
        body: JSON.stringify({
          message,
          session_id: sessionId,
          tab,
          episode_id: episodeId,
          selection: sentQuote || null,
          model_str: model || null,
          retry: Boolean(opts.retry),
        }),
        signal: controller.signal,
        cache: 'no-store',
      })
      if (!response.ok) {
        let detail = ''
        try {
          const data = await response.json()
          detail = typeof data?.detail === 'string' ? data.detail : ''
        } catch {
          /* 不是 JSON */
        }
        throw new ApiError(response.status, detail || `请求失败（${response.status}）`)
      }
      if (!response.body) throw new Error('浏览器不支持流式读取')
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let cut = buffer.indexOf('\n\n')
        while (cut >= 0) {
          const chunk = buffer.slice(0, cut)
          buffer = buffer.slice(cut + 2)
          cut = buffer.indexOf('\n\n')
          const line = chunk.split('\n').find((item) => item.startsWith('data:'))
          if (!line) continue
          let event: { type: string; [key: string]: unknown }
          try {
            event = JSON.parse(line.slice(5))
          } catch {
            continue
          }
          if (event.type === 'meta') {
            const sid = String(event.session_id || '')
            if (sid) setSessionId(sid)
            const realUser = String(event.user_message_id || '')
            const realBot = String(event.message_id || '')
            const localBot = currentBotId
            setMessages((current) => current.map((item) => {
              if (item.id === userId && realUser) return { ...item, id: realUser }
              if (item.id === localBot && realBot) return { ...item, id: realBot }
              return item
            }))
            if (realBot) currentBotId = realBot
          } else if (event.type === 'delta') {
            content += String(event.text || '')
            /* 一帧最多刷新一次，长回复也顺滑 */
            if (flushRef.current === null) {
              flushRef.current = window.requestAnimationFrame(() => {
                flushRef.current = null
                /* 模型把思考写进正文（<think>…</think>）时不显示出来（S14 ②，前端先兜一层） */
                patchBot({ content: stripThinking(content) })
              })
            }
          } else if (event.type === 'done') {
            finished = true
            if (flushRef.current !== null) {
              window.cancelAnimationFrame(flushRef.current)
              flushRef.current = null
            }
            patchBot({
              content: stripThinking(String(event.content ?? content)),
              proposals: (event.proposals as Proposal[]) || [],
              actions: (event.actions as AssistantAction[]) || [],
              streaming: false,
            })
          } else if (event.type === 'error') {
            finished = true
            const raw = String(event.message || '')
            patchBot({ content: stripThinking(content), error: raw && hasCjk(raw) ? raw : '生成失败了，请重试或换一个模型', streaming: false, retryText: message })
          }
        }
      }
      if (flushRef.current !== null) {
        window.cancelAnimationFrame(flushRef.current)
        flushRef.current = null
      }
      if (!finished) patchBot({ content: stripThinking(content), streaming: false, stopped: true, error: content ? null : '连接提前断开了，没有收到回复', retryText: content ? undefined : message })
    } catch (error) {
      if (flushRef.current !== null) {
        window.cancelAnimationFrame(flushRef.current)
        flushRef.current = null
      }
      if (controller.signal.aborted) {
        patchBot({ content: stripThinking(content), streaming: false, stopped: true })
      } else {
        patchBot({ streaming: false, error: friendlyError(error), retryText: message })
      }
    } finally {
      abortRef.current = null
      setBusy(false)
      setPhase('')
    }
  }
  sendRef.current = send

  function stop() {
    abortRef.current?.abort()
  }

  function onKeyDown(event: ReactKeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== 'Enter' || event.shiftKey) return
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    event.preventDefault()
    if (!busy) void send(draft)
  }

  /* ---------- 写回 ---------- */
  async function writeBack(proposal: Proposal, value: string, extraTitle?: string) {
    const target = proposal.target as AssistantTarget
    if (target === 'story' || target === 'logline') {
      const out = await post<{ text: string; previous: string; analyzed?: boolean }>(
        `/projects/${projectId}/assistant/story`,
        { field: target, text: value },
      )
      await onApplied({ target, text: out.text })
      if (target === 'story' && out.analyzed) toast.push('原文已更新；想让分集和人物跟着变，点「重新分析」')
      return out.previous
    }
    if (target === 'outline' || target === 'episode') {
      if (!proposal.episode_id) throw new Error('找不到这一集')
      const body: Record<string, string> = target === 'outline' ? { synopsis: value } : { script_text: value }
      if (target === 'outline' && extraTitle !== undefined) body.title = extraTitle
      await patch(`/projects/${projectId}/episodes/${proposal.episode_id}`, body)
      await onApplied({ target, text: value, episodeId: proposal.episode_id })
      return proposal.original
    }
    if (target === 'character') {
      if (proposal.character_index === undefined) throw new Error('找不到这个人物')
      await patch(`/projects/${projectId}/script/characters/${proposal.character_index}`, { appearance: value })
      await onApplied({ target, text: value })
      return proposal.original
    }
    if (target === 'new_episode') {
      /* 用最新的末集 id，避免对话期间分集有变化导致追加冲突 */
      const latest = await get<{ items?: Array<{ id: string; index: number }> } | Array<{ id: string; index: number }>>(
        `/projects/${projectId}/episodes`,
      ).catch(() => null)
      const list = Array.isArray(latest) ? latest : latest?.items || []
      const last = [...list].sort((x, y) => x.index - y.index).at(-1)
      await post(`/projects/${projectId}/episodes/append`, {
        last_episode_id: last ? last.id : proposal.last_episode_id ?? null,
        episodes: [{ title: proposal.title || '新的一集', script_text: value }],
      })
      await onApplied({ target, text: value })
      return ''
    }
    throw new Error('这个修改建议无法写回')
  }

  function setProposal(messageId: string, proposalId: string, patchData: Partial<Proposal>) {
    setMessages((current) => current.map((item) => item.id !== messageId ? item : {
      ...item,
      proposals: item.proposals.map((p) => (p.id === proposalId ? { ...p, ...patchData } : p)),
    }))
  }

  async function recordState(messageId: string, proposal: Proposal, statusValue: Proposal['status'], previous?: string) {
    if (messageId.startsWith('local-')) return
    try {
      await patch(`/projects/${projectId}/assistant/messages/${messageId}`, {
        proposal_id: proposal.id,
        status: statusValue,
        ...(previous !== undefined ? { previous } : {}),
      })
    } catch {
      /* 状态记录失败不影响已写回的内容 */
    }
  }

  async function applyProposal(messageId: string, proposal: Proposal, mode: 'replace' | 'append' = proposal.mode) {
    if (applying) return
    const appending = mode === 'append'
    const value = appending && proposal.target !== 'new_episode'
      ? `${proposal.original.replace(/\s+$/, '')}${proposal.original.trim() ? '\n\n' : ''}${proposal.content}`
      : proposal.content
    const yes = await ask.confirm({
      title: `${appending ? '插入到' : '应用到'}「${proposal.label}」？`,
      body: proposal.target === 'new_episode'
        ? '会在最后追加一集。'
        : appending
          ? '新内容会接在原文末尾，原文保留。应用后可以在这里撤销。'
          : '会用新内容替换原文（上面是对比）。应用后可以在这里撤销。',
      okText: appending ? '插入' : '应用',
    })
    if (!yes) return
    setApplying(proposal.id)
    try {
      const previous = await writeBack(proposal, value, proposal.title)
      setProposal(messageId, proposal.id, { status: 'applied', previous })
      void recordState(messageId, proposal, 'applied', previous)
      setUndoBar(proposal.target === 'new_episode' ? null : { messageId, proposalId: proposal.id, label: proposal.label })
      if (proposal.target === 'new_episode') toast.ok(`已写入「${proposal.label}」`)
      window.setTimeout(() => flashWorkspace(proposal.content), 380)
    } catch (error) {
      toast.err(friendlyError(error))
    } finally {
      setApplying(null)
    }
  }

  async function undoProposal(messageId: string, proposal: Proposal) {
    if (applying || proposal.previous === undefined) return
    setApplying(proposal.id)
    try {
      await writeBack(proposal, proposal.previous, proposal.original_title)
      setProposal(messageId, proposal.id, { status: 'undone' })
      setUndoBar(null)
      void recordState(messageId, proposal, 'undone')
      toast.ok(`已撤销，「${proposal.label}」恢复为原文`)
      window.setTimeout(() => flashWorkspace(proposal.previous || ''), 380)
    } catch (error) {
      toast.err(friendlyError(error))
    } finally {
      setApplying(null)
    }
  }

  function insertHere(text: string) {
    if (insertAtCaret(text)) toast.ok('已插入到光标处，确认无误后按工作台原来的方式保存')
    else toast.push('先在左侧要插入的位置点一下，再点「插入到光标处」')
  }
  async function copyText(text: string) {
    try {
      await navigator.clipboard.writeText(text)
      toast.ok('已复制')
    } catch {
      toast.err('复制失败，请手动选中复制')
    }
  }

  /* ---------- 渲染：修改建议卡片 ---------- */
  function renderProposal(message: ChatMessage, segment: Extract<Segment, { kind: 'change' }>, proposal?: Proposal) {
    const viewKey = proposal?.id || `${message.id}-${segment.order}`
    const view = views[viewKey] || (proposal?.original?.trim() && proposal.mode === 'replace' ? 'diff' : 'new')
    const setView = (next: 'diff' | 'new') => setViews((current) => ({ ...current, [viewKey]: next }))
    const label = proposal?.label || headLabel(segment.head)
    const writing = !segment.closed && message.streaming
    const statusValue = proposal?.status
    const lockedTarget = proposal?.target === 'new_episode'
    const long = segment.content.length > 700 || (proposal?.original?.length || 0) > 1200
    const unfolded = Boolean(expanded[viewKey])
    return (
      <div key={viewKey} className={`sh-wa-card${statusValue === 'applied' ? ' applied' : ''}${statusValue === 'invalid' ? ' invalid' : ''}`}>
        <div className="hd">
          <span className="tg">{(proposal ? proposal.mode === 'append' : /mode=append/.test(segment.head)) ? '续写' : '修改建议'}</span>
          <b>{label}</b>
          <span className="sf-grow" />
          {writing ? <span className="st writing">正在写入<i className="dots" /></span> : null}
          {statusValue === 'applied' ? <span className="st ok">已应用</span> : null}
          {statusValue === 'undone' ? <span className="st">已撤销</span> : null}
          {proposal && proposal.original?.trim() && proposal.mode === 'replace' && !writing ? (
            <span className="vw">
              <button type="button" className={view === 'diff' ? 'on' : ''} onClick={() => setView('diff')}>对比</button>
              <button type="button" className={view === 'new' ? 'on' : ''} onClick={() => setView('new')}>新文</button>
            </span>
          ) : null}
        </div>
        <div className={`bd${!writing && long && !unfolded ? ' clip' : ''}`}>
          {proposal && view === 'diff' && !writing
            ? <DiffView before={proposal.original} after={proposal.content} />
            : <div className="sh-wa-plain">{segment.content || (writing ? '' : '（空）')}</div>}
        </div>
        {!writing && long ? (
          <button type="button" className="more" onClick={() => setExpanded((current) => ({ ...current, [viewKey]: !unfolded }))}>
            {unfolded ? '收起' : `展开全部（${segment.content.length} 字）`}
          </button>
        ) : null}
        {proposal?.invalid ? <div className="iv">无法直接写回：{proposal.invalid}。可以复制后手动粘贴。</div> : null}
        {!writing && message.stopped && !proposal ? <div className="iv">回复被停止，这条建议没有保存，可以复制使用或重新生成。</div> : null}
        {!writing ? (
          <div className="ft">
            {proposal && statusValue !== 'invalid' && statusValue !== 'applied' ? (
              <>
                <button type="button" className="pri" disabled={Boolean(applying)} title={applying ? '正在应用，稍等' : undefined} onClick={() => void applyProposal(message.id, proposal, proposal.mode)}>
                  {applying === proposal.id ? <span className="sf-spin" /> : null}
                  {proposal.target === 'new_episode'
                    ? '新增这一集'
                    : proposal.mode === 'append'
                      ? '插入到末尾'
                      : proposal.target === 'story'
                        ? (proposal.original?.trim() ? '替换故事设定' : '应用到故事设定')
                        : proposal.target === 'logline'
                          ? '应用到一句话故事'
                          : '替换原文'}
                </button>
                {proposal.mode === 'replace' && proposal.original?.trim() && !lockedTarget && proposal.target !== 'logline' ? (
                  <button type="button" disabled={Boolean(applying)} title={applying ? '正在应用，稍等' : undefined} onClick={() => void applyProposal(message.id, proposal, 'append')}>插入到后面</button>
                ) : null}
              </>
            ) : null}
            {proposal && statusValue === 'applied' && !lockedTarget && proposal.previous !== undefined ? (
              <button type="button" disabled={Boolean(applying)} title={applying ? '正在应用，稍等' : undefined} onClick={() => void undoProposal(message.id, proposal)}>
                {applying === proposal.id ? <span className="sf-spin" /> : null}
                撤销
              </button>
            ) : null}
            <span className="sf-grow" />
            <button type="button" onClick={() => insertHere(segment.content)} title="插到左侧工作台最后点过的光标位置">插入到光标处</button>
            <button type="button" onClick={() => void copyText(segment.content)}>复制</button>
          </div>
        ) : null}
      </div>
    )
  }

  /* ---------- 动作按钮：点了才执行 ---------- */
  function setActionState(messageId: string, actionId: string, patchData: Partial<AssistantAction>) {
    setMessages((current) => current.map((item) => item.id !== messageId ? item : {
      ...item,
      actions: (item.actions || []).map((a) => (a.id === actionId ? { ...a, ...patchData } : a)),
    }))
  }

  async function runAction(message: ChatMessage, action: AssistantAction) {
    if (!onAction || acting) return
    const why = actionBlock?.(action)
    if (why) {
      toast.warn(why)
      return
    }
    setActing(action.id)
    let result: AssistantAction['status'] | null = null
    let note: string | undefined
    try {
      const out = await onAction(action)
      if (out !== false) result = 'done'
    } catch (error) {
      result = 'failed'
      note = friendlyError(error)
      toast.err(note)
    } finally {
      setActing(null)
    }
    if (!result) return
    setActionState(message.id, action.id, { status: result, note: note ?? null })
    /* 记一笔：刷新后按钮显示「已点过」，不会被当成没点过 */
    if (message.id.startsWith('local-')) return
    try {
      await patch(`/projects/${projectId}/assistant/messages/${message.id}/actions`, {
        action_id: action.id,
        status: result,
        ...(note ? { note: note.slice(0, 300) } : {}),
      })
    } catch {
      /* 记录失败不影响已经做了的事 */
    }
  }

  function renderActions(message: ChatMessage) {
    const actions = message.actions || []
    if (message.streaming) {
      return /^\s*:::action\b/m.test(message.content)
        ? <div className="sh-wa-acts-wait">正在准备操作按钮…</div>
        : null
    }
    if (!actions.length) return null
    return (
      <div className="sh-wa-acts">
        <div className="sh-wa-acts-h">想继续的话点下面的按钮（点了才会做，助手不会自己动手）</div>
        {actions.map((action) => {
          const why = actionBlock ? actionBlock(action) : '工作台还没准备好，稍等再点'
          const running = acting === action.id
          const done = action.status === 'done'
          const failed = action.status === 'failed'
          const disabled = Boolean(why) || Boolean(acting) || !onAction
          return (
            <div key={action.id} className={`sh-wa-act ${action.cost}${disabled ? ' off' : ''}`}>
              <div className="row">
                <button type="button" disabled={disabled}
                  title={why || (acting && !running ? '上一个按钮还在处理，稍等' : actionCostText(action))}
                  onClick={() => void runAction(message, action)}>
                  {running ? <span className="sf-spin" /> : null}
                  {done && action.cost !== 'free' ? `${action.label}（再点一次）` : action.label}
                </button>
                <span className={`cost ${action.cost}`}>{actionCostText(action)}</span>
                {done ? <span className="st ok">已点过</span> : failed ? <span className="st err">没做成</span> : null}
              </div>
              {action.reason ? <div className="why">{action.reason}</div> : null}
              {why && !done ? <div className="block">现在点不了：{why}</div> : null}
              {failed && action.note ? <div className="block">{action.note}</div> : null}
            </div>
          )
        })}
      </div>
    )
  }

  function renderAssistant(message: ChatMessage, isLast: boolean) {
    const segments = splitSegments(message.content)
    const waiting = message.streaming && !message.content
    return (
      <div className="sh-wa-msg bot">
        {waiting && isLast && phase ? <div className="sh-wa-phase">{phase}</div> : null}
        {waiting ? <div className="sh-wa-thinking">正在思考<i className="dots" /></div> : null}
        {segments.map((segment, index) => segment.kind === 'text'
          ? <Markdown key={index} text={segment.text} />
          : renderProposal(message, segment, message.proposals[segment.order]))}
        {message.streaming && message.content ? <span className="sh-wa-caret" /> : null}
        {renderActions(message)}
        {message.stopped ? (
          <div className="sh-wa-note"><span className="badge">已停止</span>{message.content ? '上面是停止前已经写出来的部分' : '还没写出内容'}</div>
        ) : null}
        {!message.streaming && message.content.trim() ? (
          <div className="sh-wa-tools">
            <button type="button" onClick={() => void copyText(splitSegments(message.content).map((seg) => seg.kind === 'text' ? seg.text : seg.content).join('\n\n'))} title="复制这条回复的文字（不含下面的操作按钮）">复制回复</button>
            <button type="button" onClick={() => insertHere(splitSegments(message.content).map((seg) => seg.kind === 'text' ? seg.text : seg.content).join('\n\n'))} title="插到左侧工作台最后点过的光标位置">插入到光标处</button>
          </div>
        ) : null}
        {message.error ? (
          <div className="sh-wa-err">
            <span>{message.error}</span>
            {message.retryText ? (
              <button type="button" disabled={busy} title={busy ? 'AI 还在回答，停止或等它写完再重试' : undefined} onClick={() => void send(message.retryText || '', { retry: true })}>重试</button>
            ) : null}
          </div>
        ) : null}
      </div>
    )
  }

  /* ---------- 快捷提问 ---------- */
  /* 打磨17：按所在步骤给推荐（原来在素材设定 / 分镜脚本里也推「优化分集大纲的节奏」）。
     只换按钮上的字：点了只是填进输入框，用户改完自己发；发给模型的内容不变 */
  const workStep = tab === 'video' || tab === 'assets'
  const suggestions = tab === 'video'
    ? episodeId
      ? ['这一集下一步该做什么？', '这一集哪些片段还没写提示词？', '这一集哪些片段还没出片？', '有出片失败的片段吗？该怎么处理？']
      : ['下一步该做什么？', '哪几集还没拆分镜？', '哪几集还有片段没出片？', '有出片失败的片段吗？该怎么处理？']
    : tab === 'assets'
      ? ['下一步该做什么？', '还有哪些素材没出图？', '帮我检查人物设定有没有前后矛盾', '把选中的这段外貌描写写得更具体']
      : analyzed
        ? ['下一步该做什么？', '帮我检查剧情有没有矛盾', tab === 'body' ? '续写当前这一集' : '帮我优化分集大纲的节奏', '加强每集结尾的钩子', '把选中的这段改得冲突更强']
        : ['生成创作方案', '帮我写分集大纲', '给我三个故事方向', '把我的想法扩写成故事稿']

  if (!open) return null

  const panel = collapsed ? (
    <button
      type="button"
      className={`sh-wa-handle${embedded ? ' embedded' : ''}`}
      style={{ top: top + 80 }}
      onClick={() => setCollapsed(false)}
      title="展开 AI 助手（草稿和对话都还在）"
    >
      {busy ? <i className="pulse" /> : <PanelRightOpen size={14} />}
      AI 助手
    </button>
  ) : (
    <aside
      className={`sh-wa${push ? '' : ' overlay'}${embedded ? ' embedded' : ''}${closing ? ' closing' : ''}`}
      style={{ top, width }}
      aria-label="AI 助手"
      onKeyDown={(event) => {
        /* 焦点在助手面板里时按 Esc 关掉面板（草稿和对话都会保留）；历史列表开着时先关历史（它在捕获阶段拦了） */
        if (event.key !== 'Escape' || event.nativeEvent.isComposing || historyOpen) return
        event.stopPropagation()
        collapse()
      }}
    >
      <div
        className="sh-wa-resize"
        role="separator"
        aria-orientation="vertical"
        aria-label="拖动调整宽度"
        onPointerDown={onResizeDown}
        onPointerMove={onResizeMove}
        onPointerUp={onResizeUp}
        onPointerCancel={onResizeUp}
        onDoubleClick={() => setWidth(clampWidth(DEFAULT_W))}
      />
      <header className="sh-wa-head">
        <div className="ttl">AI 助手</div>
        <span className="sh-wa-ctx" title="发消息时会自动带上这些上下文">{CONTEXT_LABEL[tab] || '剧本'}{episodeId ? ' · 当前分集' : ''}</span>
        <div className="acts">
          <button type="button" title="新对话" aria-label="新对话" onClick={newSession}><Plus size={16} /></button>
          <button
            type="button"
            title="历史对话"
            aria-label="历史对话"
            className={`sh-wa-hist-btn${historyOpen ? ' on' : ''}`}
            onClick={() => {
              const next = !historyOpen
              setHistoryOpen(next)
              if (next) void refreshSessions()
            }}
          >
            <History size={15} />
          </button>
          <button type="button" title="关闭（草稿和对话都会保留）" aria-label="关闭 AI 助手" onClick={collapse}><X size={16} /></button>
        </div>
        {historyOpen ? (
          <div className="sh-wa-history" role="menu" ref={historyRef}>
            <div className="ht">历史对话</div>
            {sessions === null ? <div className="em">读取中…</div> : null}
            {sessions && !sessions.length ? <div className="em">还没有历史对话</div> : null}
            {(sessions || []).map((item) => (
              <div key={item.id} className={`it${item.id === sessionId ? ' on' : ''}`}>
                <button type="button" className="go" onClick={() => {
                  setHistoryOpen(false)
                  void loadSession(item.id)
                }}>
                  <b>{item.title || '新对话'}</b>
                  <small>{item.message_count} 条 · {item.updated_at ? new Date(item.updated_at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : ''}</small>
                </button>
                <button type="button" className="rm" title="删除这段对话" aria-label={`删除对话：${item.title || '新对话'}`} onClick={() => void removeSession(item.id)}>✕</button>
              </div>
            ))}
          </div>
        ) : null}
      </header>

      <div className="sh-wa-listwrap">
      <div className="sh-wa-list" ref={listRef} onScroll={onListScroll}>
        {loadingSession ? <div className="sh-wa-empty-tip">正在读取对话…</div> : null}
        {!loadingSession && !messages.length ? (
          <div className="sh-wa-welcome">
            <div className="w1"><Sparkles size={16} /> 我是你的编剧搭档</div>
            <div className="w2">
              {workStep
                ? '可以问我出片进度、哪些片段或素材还缺什么、下一步做什么。回复里的按钮旁会写花不花钱，你点了才会执行。'
                : '可以和我聊想法、生成创作方案，或者选中页面上的一段文字让我改写。我给出的修改会先展示对比，你确认后才会写进剧本。'}
            </div>
            <div className="chips">
              {suggestions.map((item) => (
                <button
                  key={item}
                  type="button"
                  title="点一下填入输入框，可以改完再发"
                  onClick={() => {
                    setDraft(item)
                    window.requestAnimationFrame(() => {
                      const input = inputRef.current
                      if (!input) return
                      input.focus()
                      input.setSelectionRange(item.length, item.length)
                    })
                  }}
                >
                  {item}
                </button>
              ))}
            </div>
          </div>
        ) : null}
        {messages.map((message, index) => message.role === 'user' ? (
          <div key={message.id} className="sh-wa-msg user">
            {message.quote ? <div className="qt">引用：{message.quote.slice(0, 80)}{message.quote.length > 80 ? '…' : ''}</div> : null}
            <div className="bubble">{message.content}</div>
          </div>
        ) : (
          <Fragment key={message.id}>{renderAssistant(message, index === messages.length - 1)}</Fragment>
        ))}
      </div>
      {showJump ? (
        <button type="button" className="sh-wa-jump" onClick={jumpToBottom} title="回到最新消息">
          <ArrowDown size={14} /> 回到底部{busy ? '（生成中）' : ''}
        </button>
      ) : null}
      {undoBar ? (() => {
        const owner = messages.find((item) => item.id === undoBar.messageId)
        const target = owner?.proposals.find((p) => p.id === undoBar.proposalId)
        return (
          <div className="sh-wa-undo" role="status">
            <span>已应用到「{undoBar.label}」</span>
            {owner && target && target.previous !== undefined ? (
              <button type="button" className="u" disabled={Boolean(applying)} title={applying ? '正在应用，稍等' : undefined} onClick={() => void undoProposal(owner.id, target)}>撤销</button>
            ) : null}
            <button type="button" className="x" aria-label="关闭提示" onClick={() => setUndoBar(null)}>✕</button>
          </div>
        )
      })() : null}
      </div>

      <div className="sh-wa-compose">
        {quote ? (
          <>
            <div className="sh-wa-quote">
              <span title={quote}>引用选中内容：{quote.slice(0, 60)}{quote.length > 60 ? '…' : ''}</span>
              <button type="button" aria-label="取消引用" onClick={() => setQuote('')}>✕</button>
            </div>
            {!draft.trim() ? (
              <div className="sh-wa-quick">
                {['改写这段，冲突更强', '精简这段', '扩写这段', '这段台词更口语化'].map((item) => (
                  <button key={item} type="button" disabled={busy} onClick={() => void send(item)} title={busy ? 'AI 还在回答，等它写完再发' : '直接发送（会带上引用的文字）'}>{item}</button>
                ))}
              </div>
            ) : null}
          </>
        ) : null}
        <div className="box">
          <textarea
            ref={inputRef}
            value={draft}
            placeholder="聊聊你的想法，或告诉我这段怎么改…（Enter 发送，Shift+Enter 换行）"
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={onKeyDown}
            maxLength={8000}
            rows={2}
            aria-label="给 AI 助手的消息"
          />
          <div className="bar">
            <div className="mdl">
              <ModelPicker scene="text_generation" value={model} onChange={setModel} dark menuWidth={280} disabled={busy} />
            </div>
            <span className="sf-grow" />
            <span className="hint">Enter 发送 · Shift+Enter 换行</span>
            {draft.length ? <span className={`cnt${draft.length > 7600 ? ' warn' : ''}`}>{draft.length}/8000</span> : null}
            {busy ? (
              <button type="button" className="send stop" onClick={stop} title="停止生成（保留已输出的部分）" aria-label="停止生成">
                <i />
              </button>
            ) : (
              <button type="button" className="send" onClick={() => void send(draft)} disabled={!draft.trim()} title={draft.trim() ? '发送' : '先输入要 AI 做的事'} aria-label="发送">
                <ArrowUp size={17} strokeWidth={2.4} />
              </button>
            )}
          </div>
        </div>
      </div>
    </aside>
  )

  return createPortal(
    <>
      {panel}
      {busy ? (
        <div className="sh-wa-status" style={{ right: visible && push ? width : 0 }}>
          <div>
            <b>正在创作</b>
            <span>内容自动保存，可切换子页继续创作</span>
          </div>
          <button type="button" onClick={stop} title="停止生成（已经写出来的部分会保留）">
            <i className="sf-spin" />
            停止生成
          </button>
        </div>
      ) : null}
    </>,
    document.body,
  )
}

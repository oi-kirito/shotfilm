import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { ApiError, get, post } from '../lib/api'
import { taskTypeLabel } from '../lib/taskLabels'
import { formatElapsedSeconds, isTerminal, parseServerDate, relativeTime, statusText } from '../lib/format'
import type { Clip, ListOut, Project, Task } from '../lib/types'
import type { TaskFeed } from '../lib/useTasks'
import { chainClipId, chainStopReason, taskMultiTarget, taskShot, type TaskShot } from '../lib/taskShot'
import { usesVideoStage, videoTaskStage } from '../lib/videoGenerationState'
import { progressGlideStyle, taskProgressText } from '../lib/taskProgress'
import { childTasksByRoot, etaText, foldChildTasks, taskEtaSeconds, videoProgressOf } from '../lib/taskFamily'
import { friendlyError as explainError } from '../lib/friendlyError'
import { nextStepLine, taskFailureOf, taskSizeNote } from '../lib/taskFailure'
import { openSettings } from '../lib/settingsEvents'
import { useAsk, type AskOpts } from '../lib/store'
import { retryAllConfirmOf, retryConfirmOf, summarizeRetryCost } from '../lib/taskCost'
import PromptRetryDialog, { isPromptRetry } from '../pages/comic-workspace/PromptRetryDialog'
import './TaskBell.css'

/*
 * 顶栏右上角的「任务中心」：铃铛 + 下拉面板。
 * - 进行中的任务直接用顶栏已有的 useTaskFeed（/tasks/active），不另起轮询；
 * - 失败 / 已完成读 /tasks 最近 50 条，只在面板打开、或有任务刚结束时才刷新，
 *   面板关着且没事时 60 秒才看一次（为了让失败角标能亮起来）。
 */

type Tab = 'active' | 'failed' | 'done'
/** 别的页面要打开任务中心（例如画布节点失败但没记录原因）时发这个事件，detail.tab 指定先看哪一栏 */
export const TASK_CENTER_EVENT = 'shotfilm:task-center'
/** left：还剩多少毫秒自动消失（页面在后台、鼠标悬停时不减） */
type Notice = { key: number; task: Task; text: string; tone: 'ok' | 'err' | 'warn'; left: number }

const HISTORY_LIMIT = 50
const SEEN_KEY = 'sh.taskBell.seenFailed'
const NOTIFIED_KEY = 'sh.taskBell.notified'
const CLEARED_KEY = 'sh.taskBell.clearedAt'
const MAX_IDS = 300

/* ---------------- localStorage：失败已读 / 已提示 / 清空时间 ---------------- */
function readIds(key: string): string[] | null {
  try {
    const raw = window.localStorage.getItem(key)
    if (raw === null) return null
    const list = JSON.parse(raw)
    return Array.isArray(list) ? list.filter((x) => typeof x === 'string') : []
  } catch {
    return []
  }
}
function writeIds(key: string, ids: Iterable<string>) {
  try {
    window.localStorage.setItem(key, JSON.stringify([...ids].slice(-MAX_IDS)))
  } catch {
    /* 存不了就只在本次会话有效 */
  }
}
function readNumber(key: string): number {
  try {
    return Number(window.localStorage.getItem(key)) || 0
  } catch {
    return 0
  }
}

/* ---------------- 名称：项目名 / 素材名 / 镜头号（模块级缓存，按需拉取） ---------------- */
const projectTitles = new Map<string, string>()
let projectsAt = 0
let projectsReq: Promise<void> | null = null
const assetInfo = new Map<string, { name: string; kind: string }>()
const assetProjects = new Map<string, Promise<void>>()
const shotLabels = new Map<string, TaskShot>()
const clipEpisodes = new Map<string, Promise<void>>()

function ensureProjects(ids: string[]): Promise<void> {
  if (!ids.some((id) => !projectTitles.has(id))) return Promise.resolve()
  if (projectsReq) return projectsReq
  if (Date.now() - projectsAt < 60_000) return Promise.resolve()
  projectsReq = get<ListOut<Project>>('/projects', { limit: 100 })
    .then((out) => {
      for (const p of out.items || []) projectTitles.set(p.id, p.title || '未命名项目')
    })
    .catch(() => undefined)
    .finally(() => {
      projectsAt = Date.now()
      projectsReq = null
    })
  return projectsReq
}
function ensureAssets(projectId: string): Promise<void> {
  let req = assetProjects.get(projectId)
  if (!req) {
    req = get<ListOut<{ id: string; name?: string; kind?: string }>>(`/projects/${projectId}/assets`)
      .then((out) => {
        for (const a of out.items || []) assetInfo.set(a.id, { name: a.name || '', kind: a.kind || '' })
      })
      .catch(() => {
        assetProjects.delete(projectId)
      })
    assetProjects.set(projectId, req)
  }
  return req
}
function ensureClips(projectId: string, episodeId: string): Promise<void> {
  const key = `${projectId}/${episodeId}`
  let req = clipEpisodes.get(key)
  if (!req) {
    req = get<ListOut<Clip>>(`/projects/${projectId}/episodes/${episodeId}/clips`)
      .then((out) => {
        for (const clip of out.items || []) {
          const shot = { index: clip.index, title: clip.title || '' }
          shotLabels.set(clip.id, shot)
          clip.source_segment_ids?.forEach((fid) => shotLabels.set(fid, shot))
        }
      })
      .catch(() => {
        clipEpisodes.delete(key)
      })
    clipEpisodes.set(key, req)
  }
  return req
}

const str = (v: unknown) => (typeof v === 'string' ? v : '')
const strList = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])

/** 拉齐这些任务显示名称所需的数据；全部来自缓存时不发请求 */
async function ensureNames(tasks: Task[]) {
  const pids = [...new Set(tasks.map((t) => str(t.payload?.project_id)).filter(Boolean))]
  const jobs: Promise<void>[] = [ensureProjects(pids)]
  for (const t of tasks) {
    const p = t.payload || {}
    const pid = str(p.project_id)
    if (!pid) continue
    if (t.task_type === 'extract_assets' && strList(p.asset_ids).some((id) => !assetInfo.has(id))) jobs.push(ensureAssets(pid))
    const eid = str(p.episode_id)
    if (t.domain === 'comic' && eid && ['render_episode', 'render_fragment', 'generate_clip_prompt'].includes(t.task_type)) {
      jobs.push(ensureClips(pid, eid))
    }
  }
  await Promise.all(jobs)
}

const KIND_LABEL: Record<string, string> = { character: '形象图', scene: '场景图', prop: '道具图' }

/** 片段标题 a 是否只是项目名 b 的重复：去掉括号里的备注和空白后相等，或被项目名包含（至少 2 个字） */
function sameName(a: string, b: string): boolean {
  const norm = (v: string) => v.replace(/[（(][^）)]*[）)]/g, '').replace(/\s+/g, '')
  const x = norm(a)
  const y = norm(b)
  if (!x || !y) return false
  return x === y || (x.length >= 2 && y.includes(x))
}

type Desc = { icon: string; tone: string; detail: string; produce: boolean }

function describe(task: Task): Desc {
  const p = task.payload || {}
  const r = task.result || {}
  const type = task.task_type
  if (type === 'extract_assets') {
    const ids = strList(p.asset_ids)
    const first = ids.length ? assetInfo.get(ids[0]) : undefined
    const detail = first?.name
      ? ids.length > 1 ? `${first.name} 等 ${ids.length} 个素材` : `${first.name} ${KIND_LABEL[first.kind] || '素材图'}`
      : '素材设定图'
    return { icon: '◐', tone: 'teal', detail, produce: true }
  }
  if (type === 'analyze_script') return { icon: '✎', tone: 'violet', detail: '剧本分析', produce: false }
  if (type === 'generate_storyboard') return { icon: '▦', tone: 'violet', detail: '拆分分镜', produce: false }
  if (type === 'synthesize_voice') return { icon: '♪', tone: 'amber', detail: '配音', produce: true }
  if (task.domain === 'comic' && ['render_episode', 'render_fragment', 'generate_clip_prompt'].includes(type)) {
    if (p.follow_chain === true && r.render_children) {
      return { icon: '▶', tone: 'blue', detail: '连续生成', produce: false }
    }
    const shot = taskShot(task, Object.fromEntries(shotLabels))
    /* 一次处理多个片段：写「2 个片段 出片」，不写成「第 2 镜」，也不写成整集 */
    const multi = shot ? null : taskMultiTarget(task)
    const batch = !!r.render_children && !shot && !multi
    const verb = type === 'generate_clip_prompt' ? '生成提示词'
      : batch || (type === 'render_fragment' && !shot && !multi) ? '整集出片' : '出片'
    /* 片段标题和项目名一样（常见于单集项目）时不再重复写一遍，标题前面已经有项目名 */
    const pid = str(p.project_id)
    const shotTitle = shot?.title && !sameName(shot.title, pid ? projectTitles.get(pid) || '' : '') ? ` ${shot.title}` : ''
    const detail = shot ? `第 ${shot.index} 镜${shotTitle} ${verb}`
      : multi ? `${multi.count} 个${multi.unit} ${verb}`
      : verb === '出片' ? '分镜出片' : verb
    return { icon: type === 'generate_clip_prompt' ? '✎' : '▶', tone: 'blue', detail, produce: type !== 'generate_clip_prompt' }
  }
  const onCanvas = !!str(p.canvas_node_id)
  const where = onCanvas ? '画布 · ' : ''
  if (task.domain === 'comfyui') {
    const clip = shotLabels.get(str(p.clip_id))
    const kind = str(p.expected_output_type) === 'image' ? '图片' : '视频'
    return { icon: kind === '图片' ? '▣' : '▶', tone: 'blue', detail: clip ? `第 ${clip.index} 镜 ComfyUI ${kind}` : `${where}ComfyUI ${kind}生成`, produce: true }
  }
  if (task.domain === 'image') return { icon: '▣', tone: 'teal', detail: `${where}图片生成`, produce: true }
  if (task.domain === 'video') {
    return { icon: '▶', tone: 'blue', detail: p.canvas_merge ? '画布 · 合并视频' : type === 'compose' ? `${where}视频合成` : `${where}视频生成`, produce: true }
  }
  if (task.domain === 'audio') return { icon: '♪', tone: 'amber', detail: `${where}音频生成`, produce: true }
  if (task.domain === 'chat') return { icon: '✎', tone: 'violet', detail: '对话生成', produce: false }
  if (type === 'precompile_h3') return { icon: '✎', tone: 'violet', detail: '预编译英文稿', produce: false }
  if (type === 'junction_verify') return { icon: '⧉', tone: 'violet', detail: '衔接核验', produce: false }
  if (type === 'character_check') return { icon: '人', tone: 'violet', detail: '人物一致性检查', produce: false }
  if (type === 'export_episode') return { icon: '▶', tone: 'blue', detail: '整集导出', produce: true }
  return { icon: '◇', tone: 'gray', detail: taskTypeLabel(type, '任务'), produce: false }
}

function taskName(task: Task, d = describe(task)): string {
  const pid = str(task.payload?.project_id)
  const project = pid ? projectTitles.get(pid) : ''
  return [project, d.detail].filter(Boolean).join(' · ')
}

/** 「定位」的目标页面；拿不到项目就返回空（不显示按钮） */
function taskTarget(task: Task): string {
  const p = task.payload || {}
  const r = task.result || {}
  const pid = str(p.project_id)
  if (!pid) return ''
  const node = str(p.canvas_node_id)
  if (node) return `/projects/${pid}/canvas?node=${encodeURIComponent(node)}`
  /* 素材出图：直接进素材设定那一步，并定位到（第一个）素材 */
  if (task.task_type === 'extract_assets') {
    const q = new URLSearchParams({ step: 'assets' })
    const aid = strList(p.asset_ids)[0] || str(r.asset_id)
    if (aid) q.set('asset', aid)
    return `/comic/${pid}?${q}`
  }
  if (task.domain === 'comic' || task.domain === 'comfyui') {
    const q = new URLSearchParams()
    const eid = str(p.episode_id)
    if (eid) q.set('episode', eid)
    const clip = chainClipId(task) || str(p.clip_id) || str(r.clip_id) || strList(p.clip_ids)[0] || ''
    const frag = str(p.fragment_id) || strList(p.fragment_ids)[0] || ''
    if (clip) q.set('clip', clip)
    else if (frag) q.set('fragment', frag)
    const qs = q.toString()
    return `/comic/${pid}${qs ? `?${qs}` : ''}`
  }
  return `/projects/${pid}/canvas`
}

/** 失败原因：去掉上游原样塞进来的 JSON，只留一句中文；全文放悬停提示 */
function friendlyError(raw: string | null): { short: string; full: string } {
  const full = (raw || '').trim() || '未知原因'
  let short = full.replace(/\s*[（(:：]\s*[{[][\s\S]*$/, '').trim() || full
  const tail = full.slice(short.length)
  const upstream = /"message"\s*:\s*"([^"]{1,160})"/.exec(tail)?.[1] || ''
  if (/额度|余额|quota|insufficient|balance/i.test(tail)) {
    if (!/额度|余额/.test(short)) short += ' · 账户额度不足'
  } else if (/overload|excessive|system load|busy|capacity|繁忙/i.test(upstream)) {
    short += '：上游服务繁忙，请稍后重试'
  } else if (/timeout|timed out/i.test(upstream)) {
    short += '：上游处理超时，请稍后重试'
  } else if (upstream) {
    short += `：${upstream}`
  }
  if (!/[\u4e00-\u9fa5]/.test(short)) {
    if (/timeout|timed out/i.test(full)) short = '请求超时，请稍后重试'
    else if (/refused|connect|network|unreachable/i.test(full)) short = '连不上上游服务，请检查网络或服务地址'
    else if (/\b401\b|\b403\b|unauthori|forbidden|api key/i.test(full)) short = '上游拒绝访问：密钥无效或没有权限'
    else if (/\b429\b|rate limit/i.test(full)) short = '请求太频繁或额度不足，请稍后再试'
    else short = `生成失败：${short.slice(0, 120)}`
  }
  return { short, full }
}

function errText(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.message && /[\u4e00-\u9fa5]/.test(e.message)) return e.message
    return `后端返回错误（${e.status}）`
  }
  if (/failed to fetch|networkerror|load failed/i.test((e as Error)?.message || '')) return '连不上后端服务'
  return (e as Error)?.message || '请稍后重试'
}

function omit<T>(m: Record<string, T>, key: string): Record<string, T> {
  if (!(key in m)) return m
  const next = { ...m }
  delete next[key]
  return next
}

const sig = (t: Task) => `${t.domain}|${t.task_type}|${JSON.stringify(t.payload || {})}`
const ts = (iso: string | null) => parseServerDate(iso)?.getTime() || 0

function BellIcon() {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
      <path d="M6 9a6 6 0 1 1 12 0c0 6 2.5 7.5 2.5 7.5h-17S6 15 6 9" />
      <path d="M10 20a2 2 0 0 0 4 0" />
    </svg>
  )
}

export default function TaskBell({ feed }: { feed: TaskFeed }) {
  const nav = useNavigate()
  const ask = useAsk()
  /* 重试确认框开着时：面板别因为点到框上（在面板外）、按 Esc 而收起 */
  const askingRef = useRef(false)
  const [promptRetry, setPromptRetry] = useState<Task | null>(null)
  const wrapRef = useRef<HTMLDivElement>(null)
  const bellRef = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState<Tab>('active')
  const [pos, setPos] = useState<{ top: number; right: number; width: number; maxHeight: number } | null>(null)

  const [history, setHistory] = useState<Task[]>([])
  const [histState, setHistState] = useState<'loading' | 'ok' | 'error'>('loading')
  const [histErr, setHistErr] = useState('')
  const [refreshing, setRefreshing] = useState(false)
  const histReq = useRef<Promise<Task[] | null> | null>(null)
  /* 连续读取失败的次数：断线时按 3→6→12→24→30 秒退避重连，读到一次就归零 */
  const [failStreak, setFailStreak] = useState(0)

  /* 本地覆盖：重试后新排的任务、刚取消的任务（等下一次拉取历史再并回去） */
  const [local, setLocal] = useState<Record<string, Task>>({})
  const [retrying, setRetrying] = useState<Record<string, boolean>>({})
  const retryingRef = useRef(new Set<string>())
  const [rowErr, setRowErr] = useState<Record<string, string>>({})
  const [confirmCancel, setConfirmCancel] = useState('')
  const [canceling, setCanceling] = useState('')
  const [clearedAt, setClearedAt] = useState(() => readNumber(CLEARED_KEY))

  const [seen, setSeen] = useState<Set<string> | null>(() => {
    const ids = readIds(SEEN_KEY)
    return ids ? new Set(ids) : null
  })
  const notifiedRef = useRef(new Set(readIds(NOTIFIED_KEY) || []))
  const [notices, setNotices] = useState<Notice[]>([])
  const noticeSeq = useRef(0)
  const [ring, setRing] = useState(0)
  const [, setNamesVer] = useState(0)
  const [now, setNow] = useState(() => Date.now())

  const loadHistory = useCallback((): Promise<Task[] | null> => {
    if (histReq.current) return histReq.current
    const req = get<ListOut<Task>>('/tasks', { limit: HISTORY_LIMIT })
      .then((out) => {
        /* 后端重启中可能回空包或缺字段：只留有 id 的条目，免得后面 .startsWith 之类直接崩 */
        const items = Array.isArray(out?.items) ? out.items.filter((t): t is Task => !!t && typeof t.id === 'string') : []
        setHistory(items)
        setHistState('ok')
        setHistErr('')
        setFailStreak(0)
        const ids = new Set(items.map((t) => t.id))
        setLocal((prev) => {
          const keys = Object.keys(prev).filter((id) => ids.has(id))
          if (!keys.length) return prev
          const next = { ...prev }
          for (const id of keys) delete next[id]
          return next
        })
        /* 第一次用：24 小时前的旧失败不算未读，免得一上来就满屏红点 */
        setSeen((prev) => {
          if (prev) return prev
          const old = items.filter((t) => t.status === 'failed' && Date.now() - ts(t.finished_at || t.created_at) > 86_400_000)
          const next = new Set(old.map((t) => t.id))
          writeIds(SEEN_KEY, next)
          return next
        })
        return items
      })
      .catch((e) => {
        setHistState('error')
        setHistErr(errText(e))
        setFailStreak((n) => n + 1)
        return null
      })
      .finally(() => {
        histReq.current = null
      })
    histReq.current = req
    return req
  }, [])

  const refreshAll = useCallback(async () => {
    setRefreshing(true)
    try {
      await Promise.all([loadHistory(), feed.reload()])
    } finally {
      setRefreshing(false)
    }
  }, [loadHistory, feed])

  /* ---------- 合并：历史 < 本地覆盖 < 实时 feed ---------- */
  const merged = useMemo(() => {
    const map = new Map<string, Task>()
    for (const t of history) map.set(t.id, t)
    for (const t of Object.values(local)) map.set(t.id, t)
    for (const t of feed.tasks) if (t?.id) map.set(t.id, t)
    /* feed 已经拉到、但不在 /tasks/active 里的「进行中」历史条目，说明已经结束，等历史刷新 */
    return [...map.values()]
  }, [history, local, feed.tasks])

  const groups = useMemo(() => {
    const latestBySig = new Map<string, number>()
    for (const t of merged) {
      const k = sig(t)
      latestBySig.set(k, Math.max(latestBySig.get(k) || 0, ts(t.created_at)))
    }
    /* 同样的任务后来又跑过（重试过）就不再算作失败 */
    const superseded = (t: Task) => (latestBySig.get(sig(t)) || 0) > ts(t.created_at) || !!retrying[t.id]
    const activeIds = new Set(feed.active.map((t) => t.id))
    /* 一次出片的父 / 子 / ComfyUI 三条只显示父任务（见 lib/taskFamily） */
    const active = foldChildTasks(merged
      .filter((t) => !isTerminal(t.status) && (activeIds.has(t.id) || feed.loading || t.id.startsWith('retry:') || !!local[t.id]))
      .sort((a, b) => ts(b.created_at) - ts(a.created_at)))
    const failed = foldChildTasks(merged
      .filter((t) => t.status === 'failed' && !superseded(t))
      .sort((a, b) => ts(b.finished_at || b.created_at) - ts(a.finished_at || a.created_at)))
    /* p11：已完成 / 已取消也按一家折叠（以前一次出片在这里是父任务 + 每段 + ComfyUI 三行） */
    const done = foldChildTasks(merged
      .filter((t) => (t.status === 'succeeded' || (t.status === 'canceled' && !superseded(t))) && ts(t.finished_at || t.created_at) > clearedAt)
      .sort((a, b) => ts(b.finished_at || b.created_at) - ts(a.finished_at || a.created_at)))
    return { active, failed, done }
  }, [merged, feed.active, feed.loading, local, retrying, clearedAt])
  /* p11：每个父任务行下面折起来的子任务（每段出片、ComfyUI 生成），点「展开」才显示；取消 / 重试只在父任务行上 */
  const kids = useMemo(() => {
    const pool = [...merged].sort((a, b) => ts(a.created_at) - ts(b.created_at))
    return childTasksByRoot([...groups.active, ...groups.failed, ...groups.done], pool)
  }, [merged, groups])
  const [openKids, setOpenKids] = useState<Record<string, boolean>>({})

  const unread = seen ? groups.failed.filter((t) => !seen.has(t.id)).length : 0
  const shown = groups[tab]

  /* ---------- 名称补齐：只为面板里看得到的任务查 ---------- */
  const nameKey = open ? shown.map((t) => t.id).join('|') : ''
  useEffect(() => {
    if (!open || !shown.length) return
    let alive = true
    void ensureNames(shown.slice(0, 30)).then(() => alive && setNamesVer((v) => v + 1))
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nameKey])

  /* ---------- 轮询（克制）：开着面板才勤快；关着只为失败角标每分钟看一次 ---------- */
  useEffect(() => {
    void loadHistory()
  }, [loadHistory])
  const hasActive = groups.active.length > 0
  const offline = histState === 'error'
  const reloadFeed = feed.reload
  useEffect(() => {
    const normal = open ? (hasActive ? 4000 : 15000) : 60000
    /* 连不上后端（重启中、断网）时静默退避重连，不弹提示；读到一次就回到正常节奏 */
    const ms = offline ? Math.min(30000, 3000 * 2 ** Math.min(Math.max(0, failStreak - 1), 4)) : normal
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible') void loadHistory()
    }, ms)
    return () => window.clearInterval(id)
  }, [open, hasActive, loadHistory, offline, failStreak])
  /* 断线时：网络恢复、切回本页就立刻试一次，顺带把进行中的列表也拉一下 */
  useEffect(() => {
    if (!offline) return
    const kick = () => {
      if (document.visibilityState !== 'visible') return
      void loadHistory()
      void reloadFeed()
    }
    window.addEventListener('online', kick)
    document.addEventListener('visibilitychange', kick)
    return () => {
      window.removeEventListener('online', kick)
      document.removeEventListener('visibilitychange', kick)
    }
  }, [offline, loadHistory, reloadFeed])

  useEffect(() => {
    if (!open || !hasActive || tab !== 'active') return
    const id = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [open, hasActive, tab])

  /* ---------- 任务结束：铃铛动一下 + 一条可点的提示（同一任务只提示一次） ---------- */
  const prevActive = useRef<Map<string, Task> | null>(null)
  useEffect(() => {
    if (feed.loading) return
    const cur = new Map(feed.active.map((t) => [t.id, t]))
    const prev = prevActive.current
    prevActive.current = cur
    if (!prev) return
    const gone = [...prev.keys()].filter((id) => !cur.has(id))
    if (!gone.length) return
    void (async () => {
      const items = (await loadHistory()) || []
      const finished: Task[] = []
      for (const id of gone) {
        let t: Task | undefined = items.find((x) => x.id === id) || feed.byId[id]
        if (!t || !isTerminal(t.status)) {
          try {
            t = (await get<{ task?: Task }>(`/tasks/${id}`))?.task
          } catch {
            continue
          }
        }
        if (!t) continue
        if ((t.status === 'succeeded' || t.status === 'failed') && !notifiedRef.current.has(t.id)) finished.push(t)
      }
      if (!finished.length) return
      for (const t of finished) notifiedRef.current.add(t.id)
      writeIds(NOTIFIED_KEY, notifiedRef.current)
      await ensureNames(finished)
      setRing((v) => v + 1)
      const add: Notice[] = finished.slice(0, 3).map((t) => {
        const stopped = chainStopReason(t)
        if (stopped) return { key: ++noticeSeq.current, task: t, text: stopped, tone: 'warn', left: 12000 }
        const d = describe(t)
        const name = taskName(t, d)
        const text = t.status === 'failed' ? `${name} 失败` : `${name}${d.produce ? '已生成' : '已完成'}`
        /* 失败的多留一会儿（12 秒），成功 6.5 秒 */
        return { key: ++noticeSeq.current, task: t, text, tone: t.status === 'failed' ? 'err' : 'ok', left: t.status === 'failed' ? 12000 : 6500 }
      })
      setNotices((list) => [...list, ...add].slice(-3))
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [feed.active, feed.loading])

  /* 完成提示的倒计时：页面在后台（切到别的标签页 / 别的窗口）时不走，切回前台才开始计时；鼠标悬停时也不走 */
  const noticeHoverRef = useRef(false)
  const hasNotices = notices.length > 0
  useEffect(() => {
    /* 提示全没了时容器被卸掉、收不到 mouseleave：这里复位，免得下一批提示永远不消失 */
    if (!hasNotices) {
      noticeHoverRef.current = false
      return
    }
    const STEP = 500
    const id = window.setInterval(() => {
      const background = document.hidden || (typeof document.hasFocus === 'function' && !document.hasFocus())
      if (background || noticeHoverRef.current) return
      setNotices((list) => {
        const next = list.map((n) => ({ ...n, left: n.left - STEP })).filter((n) => n.left > 0)
        return next.length === list.length && !next.length ? list : next
      })
    }, STEP)
    return () => window.clearInterval(id)
  }, [hasNotices])

  /* ---------- 打开 / 关闭 ---------- */
  function openPanel() {
    autoTabRef.current = true
    setTab(groups.active.length ? 'active' : groups.failed.length ? 'failed' : groups.done.length ? 'done' : 'active')
    setConfirmCancel('')
    setNotices([])
    setOpen(true)
    void refreshAll()
  }
  function closePanel(focusBell = false) {
    setOpen(false)
    setConfirmCancel('')
    if (focusBell) bellRef.current?.focus()
  }

  /* 用户没手动点过筛选时：当前筛选空了而别的筛选有内容，就自动切过去（刚打开时数据还是旧的） */
  const autoTabRef = useRef(true)
  const openPanelRef = useRef(openPanel)
  openPanelRef.current = openPanel
  useEffect(() => {
    const onOpen = (event: Event) => {
      openPanelRef.current()
      const want = (event as CustomEvent<{ tab?: Tab }>).detail?.tab
      if (want) {
        autoTabRef.current = false
        setTab(want)
      }
    }
    window.addEventListener(TASK_CENTER_EVENT, onOpen)
    return () => window.removeEventListener(TASK_CENTER_EVENT, onOpen)
  }, [])
  const counts = `${groups.active.length}|${groups.failed.length}|${groups.done.length}`
  useEffect(() => {
    if (!open || !autoTabRef.current || groups[tab].length) return
    const next: Tab | null = groups.active.length ? 'active' : groups.failed.length ? 'failed' : groups.done.length ? 'done' : null
    if (next && next !== tab) setTab(next)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, counts, tab])

  /* 打开着就把失败标成已读（新失败进来也一样） */
  const failedKey = groups.failed.map((t) => t.id).join('|')
  useEffect(() => {
    if (!open || !seen) return
    if (groups.failed.every((t) => seen.has(t.id))) return
    const next = new Set(seen)
    groups.failed.forEach((t) => next.add(t.id))
    writeIds(SEEN_KEY, next)
    setSeen(next)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, failedKey, seen])

  /* Esc：先收起行内的「确定取消？」确认条，再按一次才关面板（「全部重试」改用统一确认框，G2） */
  const inlineConfirmRef = useRef(false)
  inlineConfirmRef.current = !!confirmCancel
  useEffect(() => {
    if (!open || promptRetry) return
    const onDown = (e: PointerEvent) => {
      if (askingRef.current) return
      if (!wrapRef.current?.contains(e.target as Node)) closePanel()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing) return
      if (askingRef.current) return
      if (inlineConfirmRef.current) {
        setConfirmCancel('')
        return
      }
      closePanel(true)
    }
    document.addEventListener('pointerdown', onDown, true)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onDown, true)
      document.removeEventListener('keydown', onKey)
    }
  }, [open, promptRetry])

  /* 打开后把焦点移进面板（当前标签上），键盘可以直接 ← → 切换、Tab 往下走；关闭时 closePanel(true) 还给铃铛 */
  const panelRef = useRef<HTMLDivElement>(null)
  const panelShown = open && !!pos
  useEffect(() => {
    if (!panelShown) return
    const id = window.requestAnimationFrame(() => {
      const el = panelRef.current
      if (!el || el.contains(document.activeElement)) return
      const target = el.querySelector<HTMLElement>('.tb-tab.on') || el
      target.focus({ preventScroll: true })
    })
    return () => window.cancelAnimationFrame(id)
  }, [panelShown])
  function onTabKey(e: React.KeyboardEvent<HTMLDivElement>) {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
    const order: Tab[] = ['active', 'failed', 'done']
    const i = order.indexOf(tab)
    const next = order[(i + (e.key === 'ArrowRight' ? 1 : order.length - 1)) % order.length]
    e.preventDefault()
    autoTabRef.current = false
    setTab(next)
    window.requestAnimationFrame(() => panelRef.current?.querySelector<HTMLElement>('.tb-tab.on')?.focus())
  }

  /* 面板贴着铃铛右对齐，但永远留在视口里 */
  useLayoutEffect(() => {
    if (!open) return
    const place = () => {
      const r = bellRef.current?.getBoundingClientRect()
      if (!r) return
      const vw = window.innerWidth
      const vh = window.innerHeight
      const width = Math.min(392, vw - 16)
      const right = Math.min(Math.max(8, vw - r.right), vw - width - 8)
      const top = r.bottom + 8
      setPos({ top, right, width, maxHeight: Math.max(240, vh - top - 12) })
    }
    place()
    window.addEventListener('resize', place)
    return () => window.removeEventListener('resize', place)
  }, [open])

  /* ---------- 操作 ---------- */
  function locate(task: Task) {
    const to = taskTarget(task)
    if (!to) return
    closePanel()
    setNotices((list) => list.filter((n) => n.task.id !== task.id))
    nav(to)
  }

  async function retry(task: Task): Promise<boolean> {
    if (retryingRef.current.has(task.id)) return false
    retryingRef.current.add(task.id)
    setRetrying((m) => ({ ...m, [task.id]: true }))
    setRowErr((m) => omit(m, task.id))
    const tempId = `retry:${task.id}`
    const placeholder: Task = {
      ...task, id: tempId, status: 'pending', progress: 0, error: null, stage: '正在重新排队…',
      result: null, created_at: new Date().toISOString(), started_at: null, finished_at: null,
    }
    setLocal((m) => ({ ...m, [tempId]: placeholder }))
    try {
      const out = await post<{ task: Task; duplicate?: boolean }>(`/tasks/${task.id}/retry`, {})
      setLocal((m) => ({ ...omit(m, tempId), [out.task.id]: out.task }))
      void feed.reload()
      return true
    } catch (e) {
      setLocal((m) => omit(m, tempId))
      setRetrying((m) => omit(m, task.id))
      setRowErr((m) => ({ ...m, [task.id]: `重试没成功：${errText(e)}` }))
      return false
    } finally {
      retryingRef.current.delete(task.id)
    }
  }

  /** 统一确认框（lib/store 的 ask.confirm）；开着时 askingRef 挡住面板的「点外面 / Esc 收起」 */
  async function askConfirm(o: AskOpts): Promise<boolean> {
    askingRef.current = true
    try {
      return await ask.confirm(o)
    } finally {
      window.setTimeout(() => { askingRef.current = false }, 0)
    }
  }

  /** 单条「重试」（G2）：出图、出片、配音、云机这类花钱的先确认，不花钱的直接重试 */
  async function askRetry(task: Task) {
    if (retryingRef.current.has(task.id)) return
    if (isPromptRetry(task)) {
      setPromptRetry(task)
      return
    }
    const confirm = retryConfirmOf(task, taskName(task))
    if (confirm && !(await askConfirm({ ...confirm, danger: true }))) return
    await retry(task)
  }

  /** 「全部重试（N）」：一定确认一次，确认框里写明其中几个要花钱（G2） */
  async function retryAll() {
    const list = groups.failed.slice()
    if (!list.length) return
    const yes = await askConfirm({ ...retryAllConfirmOf(list), danger: summarizeRetryCost(list).costly > 0 })
    if (!yes) return
    for (const t of list) await retry(t)
    setTab('active')
  }

  async function cancel(task: Task) {
    setConfirmCancel('')
    setCanceling(task.id)
    try {
      const out = await feed.cancel(task.id)
      setLocal((m) => ({ ...m, [out.id]: out }))
    } catch (e) {
      setRowErr((m) => ({ ...m, [task.id]: `取消没成功：${errText(e)}` }))
    } finally {
      setCanceling('')
    }
  }

  function clearDone() {
    const t = Date.now()
    setClearedAt(t)
    try {
      window.localStorage.setItem(CLEARED_KEY, String(t))
    } catch {
      /* ignore */
    }
  }
  function restoreDone() {
    setClearedAt(0)
    try {
      window.localStorage.removeItem(CLEARED_KEY)
    } catch {
      /* ignore */
    }
  }

  /* ---------- 渲染 ---------- */
  const busyCount = groups.active.length
  /* 有新任务进来（进行中数量变多）时铃铛也轻摆一下；复用完成提醒的 ring 计数。首次加载不摆。 */
  const prevBusyRef = useRef<number | null>(null)
  useEffect(() => {
    if (feed.loading) return
    const prev = prevBusyRef.current
    prevBusyRef.current = busyCount
    if (prev !== null && busyCount > prev) setRing((v) => v + 1)
  }, [busyCount, feed.loading])
  const bellTitle = [
    unread ? `${unread} 个失败任务未查看` : '',
    busyCount ? `${busyCount} 个任务进行中` : '',
    offline ? '连接中断，正在重连' : '',
  ].filter(Boolean).join(' · ') || '任务中心'

  const needConfig = groups.failed.filter((t) => t.error && explainError(t.error).fix?.kind === 'settings').length

  function renderRow(task: Task, nested = false) {
    const d = describe(task)
    const family: Task[] = nested ? [] : kids.get(task.id) || []
    const kidsOpen = !!openKids[task.id]
    const name = taskName(task, d) || d.detail
    const target = taskTarget(task)
    const live = !isTerminal(task.status)
    const temp = task.id.startsWith('retry:')
    /* 出片任务：顺着父子关联取最底下那条 ComfyUI 任务的整体进度（和片段卡、任务记录同一个数） */
    const video = live && usesVideoStage(task) ? videoProgressOf(task, feed.tasks, now) : null
    const progress = video ? video.percent : Math.max(0, Math.min(100, Number(task.progress) || 0))
    const stageOnly = live && usesVideoStage(task) && !video
    const stage = live ? (video ? video.stage : stageOnly ? videoTaskStage(task.stage) : task.stage) || '' : ''
    /* 父任务的阶段是「视频已完成 0/1 镜；1 个片段生成中；视频采样 3/5 步」，面板窄，只露最后一段，全文放悬停 */
    const stageShort = stageOnly && stage.includes(' · ') ? stage.split(' · ').pop() || stage : stage
    const eta = video
      ? (video.slow && /比预计慢/.test(video.stage) ? '' : etaText(video.etaSec, video.slow))
      : live && stageOnly ? etaText(taskEtaSeconds(task, feed.tasks, now)) : ''
    const startAt = ts(task.started_at || task.created_at)
    const err = task.status === 'failed' ? friendlyError(task.error) : null
    /* q1125b：后端写好的「下一步怎么做」（task.result.failure.next_step）；出图实际尺寸和请求不一样时的说明 */
    const nextLine = task.status === 'failed' ? nextStepLine(taskFailureOf(task)?.nextStep) : ''
    const stopped = chainStopReason(task)
    const sizeNote = task.status === 'succeeded' ? taskSizeNote(task) : ''
    /* 缺配置（没模型、接口 404、Key 无效、ComfyUI 没连上）时重试没用：换成中文说明 + 「去设置」做主按钮 */
    const explained = task.status === 'failed' && task.error ? explainError(task.error) : null
    const fix = explained?.fix?.kind === 'settings' ? explained.fix : null
    const confirming = confirmCancel === task.id
    /* 刚结束（8 秒内）的行：完成弹一下勾、失败抖一下，让人一眼看到「刚刚发生了什么」 */
    const endAt = live ? 0 : ts(task.finished_at)
    const fresh = endAt > 0 && Date.now() - endAt < 8000
    const when = live
      ? task.status === 'pending' || task.status === 'requeued'
        ? `排队中 · 已等 ${formatElapsedSeconds((now - startAt) / 1000)}`
        : `${statusText(task.status)} · 已进行 ${formatElapsedSeconds((now - startAt) / 1000)}`
      : `${statusText(task.status)} · ${relativeTime(task.finished_at || task.created_at)}`
    return (
      <li key={task.id} className={`tb-row s-${task.status}${fresh ? ' fresh' : ''}`}>
        <span className={`tb-ic ${d.tone}`} aria-hidden="true">{d.icon}</span>
        <div className="tb-body">
          <div className="tb-name" title={name}>{name}</div>
          <div className="tb-meta">{stopped ? `连续生成已停止 · ${relativeTime(task.finished_at || task.created_at)}` : when}</div>
          {stopped ? <div className="tb-next sf-task-next">{stopped}</div> : null}
          {live ? (
            <div className="tb-prog">
              {stageOnly ? (
                <span className="tb-stage" title={stage}>{stageShort || '处理中…'}{eta ? ` · ${eta}` : ''}</span>
              ) : (
                <>
                  <span className={`tb-bar${progress === 0 ? ' indeterminate' : ''}`}>
                    <i className={progress === 0 ? undefined : 'sf-m-fill is-striped'}
                      style={progress === 0 ? { width: '34%' } : progressGlideStyle(progress, true)} />
                  </span>
                  <span className="tb-pct">{video ? `${progress}%` : taskProgressText(task)}</span>
                </>
              )}
            </div>
          ) : null}
          {live && stage && !stageOnly ? <div className="tb-stage" title={stage}>{stage}{eta ? ` · ${eta}` : ''}</div> : null}
          {err ? <div className="tb-err" title={fix && explained ? `${explained.text}\n原始信息：${err.full}` : err.full}>{fix && explained ? explained.text : err.short}</div> : null}
          {nextLine ? <div className="tb-next sf-task-next">{nextLine}</div> : null}
          {sizeNote ? <div className="tb-size-note sf-size-note" title={sizeNote}>{sizeNote}</div> : null}
          {rowErr[task.id] ? <div className="tb-rowerr" role="alert">{rowErr[task.id]}</div> : null}
          {family.length ? (
            <div className="tb-kids">
              <button type="button" className="tb-btn" style={{ marginTop: 4 }} aria-expanded={kidsOpen}
                title="这次生成拆出来的每段出片和 ComfyUI 任务；要停就取消这一行（会连带停掉它们）"
                onClick={() => setOpenKids((m) => ({ ...m, [task.id]: !m[task.id] }))}>
                {kidsOpen ? '收起' : '展开'} {family.length} 个子任务
              </button>
              {kidsOpen ? (
                <ul className="tb-list" style={{ marginTop: 6, paddingLeft: 8, borderLeft: '2px solid rgba(127,127,127,.25)' }}>
                  {family.map((k) => renderRow(k, true))}
                </ul>
              ) : null}
            </div>
          ) : null}
          {confirming ? (
            <div className="tb-confirm" role="group" aria-label="确认取消任务">
              <span>{family.some((k) => !isTerminal(k.status))
                ? `确定取消这个任务？会连带停掉它下面 ${family.filter((k) => !isTerminal(k.status)).length} 个子任务（含云机上正在跑的生成），已完成的保留。`
                : '确定取消这个任务？取消后需要重新提交才能继续。'}</span>
              <button type="button" className="tb-btn danger" onClick={() => void cancel(task)}>取消任务</button>
              <button type="button" className="tb-btn" onClick={() => setConfirmCancel('')}>继续生成</button>
            </div>
          ) : null}
        </div>
        <div className="tb-acts">
          {target ? (
            <button type="button" className="tb-btn" title="打开这个任务所在的位置" onClick={() => locate(task)}>定位</button>
          ) : null}
          {fix ? (
            <button type="button" className="tb-btn primary" title={`${fix.label}：这类失败要先改配置，改好后再点重试`}
              onClick={() => { closePanel(); openSettings(fix.section) }}>
              去设置
            </button>
          ) : null}
          {!nested && (task.status === 'failed' || task.status === 'canceled') ? (
            <button type="button" className={`tb-btn${task.status === 'failed' && !fix ? ' primary' : ''}`} disabled={!!retrying[task.id]}
              title={isPromptRetry(task) ? '核对待重试的片段和调整要求' : '按原来的参数重新提交一次'} onClick={() => void askRetry(task)}>
              {retrying[task.id] ? '提交中…' : '重试'}
            </button>
          ) : null}
          {live && !temp && !confirming && !nested ? (
            <button type="button" className="tb-btn icon" disabled={canceling === task.id}
              title="取消任务" aria-label={`取消 ${name}`} onClick={() => setConfirmCancel(task.id)}>
              {canceling === task.id ? <span className="tb-spin" aria-hidden="true" /> : '×'}
            </button>
          ) : null}
        </div>
      </li>
    )
  }

  function renderEmpty() {
    const nothing = !groups.active.length && !groups.failed.length && !groups.done.length
    if (nothing) {
      return (
        <div className="tb-empty">
          <span className="tb-empty-ic" aria-hidden="true"><BellIcon /></span>
          <b>暂无任务</b>
          <span>生成图片或视频后会显示在这里</span>
          <button type="button" className="tb-btn primary" onClick={() => { closePanel(); nav('/projects') }}>去创作</button>
        </div>
      )
    }
    if (tab === 'active') {
      return (
        <div className="tb-empty">
          <b>没有进行中的任务</b>
          <span>新的生成任务会实时显示进度</span>
          {groups.failed.length ? (
            <button type="button" className="tb-btn" onClick={() => setTab('failed')}>查看 {groups.failed.length} 个失败任务</button>
          ) : (
            <button type="button" className="tb-btn" onClick={() => setTab('done')}>查看已完成</button>
          )}
        </div>
      )
    }
    if (tab === 'failed') {
      return (
        <div className="tb-empty">
          <b>没有失败的任务</b>
          <span>最近的任务都顺利完成了</span>
        </div>
      )
    }
    return (
      <div className="tb-empty">
        <b>{clearedAt ? '列表已清空' : '还没有已完成的任务'}</b>
        <span>{clearedAt ? '新完成的任务会继续出现在这里' : '任务完成后可以在这里直接定位到结果'}</span>
        {clearedAt ? <button type="button" className="tb-btn" onClick={restoreDone}>恢复显示</button> : null}
      </div>
    )
  }

  const firstLoad = histState === 'loading' && !history.length && feed.loading

  return (
    <div className="tb" ref={wrapRef}>
      <button
        ref={bellRef}
        type="button"
        className={`sh-bell tb-bell${open ? ' on' : ''}${busyCount > 0 ? ' is-busy' : ''}`}
        key={`bell-${ring}`}
        data-ring={ring > 0 ? '1' : undefined}
        title={bellTitle}
        aria-label={bellTitle}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => (open ? closePanel() : openPanel())}
      >
        <BellIcon />
        {unread > 0 ? (
          <span key={`n-${unread}`} className="tb-badge err">{unread > 99 ? '99+' : unread}</span>
        ) : busyCount > 0 ? (
          <span className="tb-badge busy" aria-hidden="true" />
        ) : null}
      </button>

      {!open && notices.length ? (
        <div className="tb-notices" role="status" aria-live="polite"
          onMouseEnter={() => { noticeHoverRef.current = true }}
          onMouseLeave={() => { noticeHoverRef.current = false }}>
          {notices.map((n) => (
            <div key={n.key} className={`tb-notice ${n.tone}`}>
              <button type="button" className="tb-notice-main" onClick={() => (taskTarget(n.task) ? locate(n.task) : openPanel())}>
                <span className="tb-notice-dot" aria-hidden="true" />
                <span className="tb-notice-text" title={n.text}>{n.text}</span>
                <span className="tb-notice-go">{taskTarget(n.task) ? '查看' : '详情'}</span>
              </button>
              <button type="button" className="tb-notice-x" aria-label="关闭提示"
                onClick={() => setNotices((list) => list.filter((x) => x.key !== n.key))}>×</button>
            </div>
          ))}
        </div>
      ) : null}

      {open && pos ? (
        <div className="tb-panel" role="dialog" aria-label="任务中心" ref={panelRef} tabIndex={-1}
          style={{ top: pos.top, right: pos.right, width: pos.width, maxHeight: pos.maxHeight }}>
          <div className="tb-head">
            <b>任务</b>
            <button type="button" className={`tb-btn icon ghost${refreshing ? ' spinning' : ''}`} title="刷新" aria-label="刷新任务列表"
              disabled={refreshing} onClick={() => void refreshAll()}>↻</button>
          </div>
          <div className="tb-tabs" role="tablist" aria-label="任务筛选" onKeyDown={onTabKey}>
            {([
              ['active', '进行中', groups.active.length],
              ['failed', '失败', groups.failed.length],
              ['done', '已完成', groups.done.length],
            ] as const).map(([key, label, n]) => (
              <button key={key} type="button" role="tab" aria-selected={tab === key} tabIndex={tab === key ? 0 : -1}
                className={`tb-tab${tab === key ? ' on' : ''}${key === 'failed' && n ? ' has-err' : ''}`}
                onClick={() => { autoTabRef.current = false; setTab(key) }}>
                {label}
                <span className="tb-count">{n}</span>
              </button>
            ))}
          </div>

          {offline && (history.length || groups.active.length) ? (
            <div className="tb-banner" role="status">
              <span>连接中断，正在自动重连…下面是上次读到的数据</span>
              <button type="button" className="tb-btn" disabled={refreshing} onClick={() => void refreshAll()}>{refreshing ? '重连中…' : '立即重试'}</button>
            </div>
          ) : null}

          {tab === 'failed' && groups.failed.length > 1 ? (
            <div className="tb-tools">
              {needConfig ? <span className="tb-tools-note">其中 {needConfig} 个要先改配置，直接重试还会失败</span> : null}
              <button type="button" className="tb-btn" onClick={() => void retryAll()}>全部重试（{groups.failed.length}）</button>
            </div>
          ) : null}
          {tab === 'done' && groups.done.length > 0 ? (
            <div className="tb-tools">
              <button type="button" className="tb-btn" title="只在这里隐藏，不会删除任务记录" onClick={clearDone}>清空列表</button>
            </div>
          ) : null}

          <div className="tb-scroll">
            {firstLoad ? (
              <ul className="tb-list tb-skel" role="status" aria-label="正在读取任务">
                {[0, 1, 2].map((i) => (
                  <li key={i} className="tb-row">
                    <span className="tb-ic sf-skel" aria-hidden="true" />
                    <div className="tb-body" aria-hidden="true">
                      <span className="sf-skel-line w60" />
                      <span className="sf-skel-line w40" />
                    </div>
                  </li>
                ))}
              </ul>
            ) : offline && !history.length && !groups.active.length ? (
              <div className="tb-empty">
                <b>连接中断，正在自动重连…</b>
                <span>{histErr && histErr !== '连不上后端服务' ? histErr : '请确认后端已启动（端口 8100）'}</span>
                <button type="button" className="tb-btn primary" disabled={refreshing} onClick={() => void refreshAll()}>
                  {refreshing ? '正在重试…' : '立即重试'}
                </button>
              </div>
            ) : shown.length ? (
              <ul className="tb-list">{shown.map((task) => renderRow(task))}</ul>
            ) : (
              renderEmpty()
            )}
          </div>

          <div className="tb-foot">
            <span className="tb-foot-note">{merged.length ? `失败、已完成只统计最近 ${HISTORY_LIMIT} 条` : ''}</span>
            <button type="button" className="tb-link" onClick={() => { closePanel(); nav('/tasks') }}>查看全部任务记录 →</button>
          </div>
        </div>
      ) : null}
      {promptRetry && <PromptRetryDialog task={promptRetry} textModel="" beforeSubmit={async () => ''}
        onClose={() => setPromptRetry(null)}
        onSubmitted={(accepted) => {
          const id = promptRetry.id
          setPromptRetry(null)
          setRetrying((m) => ({ ...m, [id]: true }))
          setRowErr((m) => omit(m, id))
          setNotices((list) => list.filter((n) => n.task.id !== id))
          setLocal((m) => ({ ...m, [accepted.id]: accepted }))
          setTab('active')
          void feed.reload(accepted)
        }} />}
    </div>
  )
}

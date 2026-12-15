import type { Task } from './types'

/*
 * 一次出片在任务表里是一串父子任务：
 *   单镜出片（render_fragment）→ 子任务 render_episode（payload.render_parent_id）
 *   → ComfyUI 生成（render_episode.result.comfy_child_task_id）
 * 三条的阶段文字是一样的（父任务已经把子任务的阶段拼进来了），任务中心里并排三张卡，
 * 用户会以为同一个镜头在出三遍。这里只在「父任务也在同一个列表里」时把子任务收起来，
 * 父任务不在（例如父任务已结束、或被筛选掉）时子任务照常显示。
 */

const rec = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})
const str = (v: unknown) => (typeof v === 'string' ? v : '')

/** 子任务 id → 父任务 id（只看 payload / result 里已有的关联字段） */
export function parentLinks(tasks: Task[]): Map<string, string> {
  const links = new Map<string, string>()
  for (const t of tasks) {
    const p = rec(t.payload)
    const r = rec(t.result)
    const parent = str(p.render_parent_id)
    if (parent && parent !== t.id) links.set(t.id, parent)
    const comfy = str(r.comfy_child_task_id)
    if (comfy && comfy !== t.id) links.set(comfy, t.id)
    for (const child of Object.values(rec(r.render_children))) {
      if (typeof child === 'string' && child && child !== t.id) links.set(child, t.id)
    }
  }
  return links
}

/** 去掉父任务（或祖父任务）也在列表里的子任务；顺序不变。 */
export function foldChildTasks(tasks: Task[]): Task[] {
  if (tasks.length < 2) return tasks
  const ids = new Set(tasks.map((t) => t.id))
  const links = parentLinks(tasks)
  const hasListedAncestor = (id: string) => {
    let cur = links.get(id)
    for (let hop = 0; cur && hop < 4; hop++) {
      if (ids.has(cur)) return true
      cur = links.get(cur)
    }
    return false
  }
  const out = tasks.filter((t) => !hasListedAncestor(t.id))
  return out.length === tasks.length ? tasks : out
}

/** 每个根任务下面挂着的子孙任务（p11：任务中心把一次出片的「每段 + ComfyUI」折进父任务那一行，可展开）。
 *  roots = foldChildTasks 留下的那些；pool 里按关联字段（render_parent_id / render_children / comfy_child_task_id）
 *  往上找，最近的那个根就是它的家；顺序同 pool。找不到根的不算。 */
export function childTasksByRoot<T extends Task>(roots: readonly T[], pool: readonly T[]): Map<string, T[]> {
  const links = parentLinks([...pool])
  const rootIds = new Set(roots.map((t) => t.id))
  const out = new Map<string, T[]>()
  for (const t of pool) {
    if (rootIds.has(t.id)) continue
    let cur = links.get(t.id)
    for (let hop = 0; cur && hop < 4; hop++) {
      if (rootIds.has(cur)) {
        const list = out.get(cur) || []
        list.push(t)
        out.set(cur, list)
        break
      }
      cur = links.get(cur)
    }
  }
  return out
}

/** p12：这些根任务（每个 = 一次出片）里，哪些碰到了给定的分镜 / 片段——根任务自己或它下面任一子孙任务的范围里有它们
 *  （payload.fragment_ids / fragment_id、result.render_scope_ids、result.clip_id、result.render_children 的片段键）。
 *  工作台原位「停止出片」只停所选片段所在的那次出片用；一个都对不上时返回空数组，由调用方决定退回全停。 */
export function rootsTouchingFragments<T extends Task>(
  roots: readonly T[], pool: readonly T[], fragmentIds: readonly string[], clipIds: readonly string[] = [],
): T[] {
  const fids = new Set(fragmentIds)
  const cids = new Set(clipIds)
  if (!fids.size && !cids.size) return []
  const touches = (t: Task) => {
    const p = rec(t.payload)
    const r = rec(t.result)
    const ids: unknown[] = [
      ...(Array.isArray(p.fragment_ids) ? p.fragment_ids : []),
      str(p.fragment_id),
      ...(Array.isArray(r.render_scope_ids) ? r.render_scope_ids : []),
    ]
    if (ids.some((id) => typeof id === 'string' && fids.has(id))) return true
    if (cids.has(str(r.clip_id))) return true
    return Object.keys(rec(r.render_children)).some((clipId) => cids.has(clipId))
  }
  const children = childTasksByRoot(roots, pool)
  return roots.filter((root) => touches(root) || (children.get(root.id) || []).some(touches))
}

/* ---------------------------------------------------------------- 视频进度：统一取 ComfyUI 子任务
   一次出片是「父任务 → render_episode → ComfyUI」三条任务，父任务的进度 / 阶段是转抄子任务的，
   要等父任务下一次轮询才更新（片段卡曾比任务慢一整步）。片段卡、任务中心、铃铛都顺着关联找到
   最底下那条在跑的 ComfyUI 任务，用它的 progress / stage / 预计剩余，三处显示同一个数。
   后端（重启后）按整条流程给进度：提交 15 → 第 1 段采样 18–55 → 第 2 段 55–85 → 解码合成 85–97 → 落库 100，
   并在 result 里给 progress_phase / progress_eta_sec / progress_eta_at / progress_slow。 */

type TaskLike = Pick<Task, 'id' | 'status' | 'progress' | 'stage' | 'domain'> & {
  result?: Task['result']
  payload?: Task['payload']
  started_at?: Task['started_at']
  created_at?: Task['created_at']
}

const LIVE = (t: { status?: string }) => !['succeeded', 'failed', 'canceled'].includes(String(t.status || ''))

/** 顺着 comfy_child_task_id / render_children 找到最底下那条还在跑的子任务；找不到就是它自己。 */
export function liveLeafTask<T extends TaskLike>(task: T, tasks: readonly T[]): T {
  const byId = new Map(tasks.map((t) => [t.id, t]))
  let cur = task
  for (let hop = 0; hop < 4; hop++) {
    const r = rec(cur.result)
    const ids = [str(r.comfy_child_task_id), ...Object.values(rec(r.render_children)).map(str)].filter(Boolean)
    const next = ids.map((id) => byId.get(id)).find((t): t is T => !!t && t.id !== cur.id && LIVE(t))
    if (!next) break
    cur = next
  }
  return cur
}

/* 服务端预计剩余：同一个值第一次在本页看到时开始倒数（不用服务端时间戳，避免两边时钟不准）。 */
const serverEtaSeen = new Map<string, { key: string; eta: number; seenAt: number }>()

function serverEta(task: TaskLike, now: number): number | null {
  const r = rec(task.result)
  const eta = Number(r.progress_eta_sec)
  if (!Number.isFinite(eta) || eta < 0) return null
  const key = `${eta}|${String(r.progress_eta_at ?? '')}`
  let s = serverEtaSeen.get(task.id)
  if (!s || s.key !== key) {
    s = { key, eta, seenAt: now }
    serverEtaSeen.set(task.id, s)
  }
  return Math.max(0, s.eta - (now - s.seenAt) / 1000)
}

export type VideoProgress = {
  /** 0-100 的整体进度 */
  percent: number
  /** 当前阶段：「第 2 段采样 3/5 步」「正在解码视频」 */
  stage: string
  /** 整条流程还要多少秒（含后面的采样段和解码）；没有依据时 null */
  etaSec: number | null
  /** 已超出预计耗时 */
  slow: boolean
  /** 进度取自哪条任务 */
  leafId: string
}

/* ---------------------------------------------------------------- 整集出片（父任务）的进度
   整集出片 / 一键成片的调度任务（result.render_children）每个片段一个子任务。整集的数 =
   已完成镜数 + 每个在出片段（按镜数加权）× 它自己的完成度，映射到 55–95，只升不降；
   范围里只有一个片段在出时直接用那个片段的完成度（和片段卡同一个数）。
   和后端 progress.episode_render_progress / child_render_fraction 同一个算法：后端每 2 秒写一次父任务进度，
   前端用列表里子任务的最新进度算，不用等父任务下一次轮询。 */

export const EPISODE_RENDER_LO = 55
export const EPISODE_RENDER_HI = 95

export type RenderPart = { members: number; fraction: number }

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))

/** 整集父任务进度（0–99）：completed 已完成镜数，total 范围内镜数，active 每个在出片段的镜数和完成度 0..1 */
export function episodeRenderPercent(completed: number, total: number, active: readonly RenderPart[], floor = 0): number {
  const t = Math.max(1, Math.floor(Number(total) || 1))
  const done = clamp(Math.floor(Number(completed) || 0), 0, t)
  const parts = active.map((p) => ({ members: Math.max(1, Math.floor(Number(p.members) || 1)), fraction: clamp(Number(p.fraction) || 0, 0, 0.99) }))
  const base = Math.floor(Number(floor) || 0)
  if (parts.length === 1 && done === 0 && parts[0].members >= t) {
    return clamp(Math.max(base, Math.floor(parts[0].fraction * 100 + 1e-9)), 0, 99)
  }
  const inflight = parts.reduce((a, p) => a + p.members * p.fraction, 0)
  const share = Math.min(t, done + inflight) / t
  let value = EPISODE_RENDER_LO + Math.floor((EPISODE_RENDER_HI - EPISODE_RENDER_LO) * share + 1e-9)
  if (parts.length) value = Math.min(value, EPISODE_RENDER_HI)
  return clamp(Math.max(base, value), 0, 99)
}

/** 一个在出片段自己的完成度：ComfyUI 子任务进度优先；ComfyUI 已完成按 0.99；其次上游回报的 clip_progress；
 *  子任务不在列表里时用父任务记下的 render_child_progress。 */
function childFraction<T extends TaskLike>(child: T, byId: Map<string, T>, stored: unknown, now = Date.now()): number {
  const r = rec(child.result)
  const kept = Number(stored)
  const comfyId = str(r.comfy_child_task_id)
  const comfy = comfyId ? byId.get(comfyId) : undefined
  if (comfy) {
    if (LIVE(comfy)) return clamp((Number(comfy.progress) || 0) / 100, 0, 0.99)
    return comfy.status === 'succeeded' ? 0.99 : 0
  }
  if (!comfyId && r.clip_progress != null && Number.isFinite(Number(r.clip_progress))) {
    return clamp(Number(r.clip_progress) / 100, 0, 0.99)
  }
  const fromParent = Number.isFinite(kept) ? clamp(kept, 0, 0.99) : 0
  /* r04（对齐后端 p03）：上游不回报进度时按片段已跑时间估算（8 分钟 0.8、最多 0.9），
     和父任务 render_child_progress 取大，整集进度不再停在「已完成镜数」那一格。 */
  if (!comfyId && LIVE(child)) return Math.max(fromParent, elapsedRenderFraction(childElapsedSec(child, now)))
  return fromParent
}

/** 和后端 progress.RENDER_CLIP_EXPECTED_SEC / RENDER_ELAPSED_CAP 一致 */
export const RENDER_CLIP_EXPECTED_SEC = 480
export const RENDER_ELAPSED_CAP = 0.9
const EST_KNEE = 0.85
const EST_TAIL_RATE = 1.2

/** 片段出片按已等待时间估算的完成度 0..0.9（后端 elapsed_render_fraction 的同一条曲线）。 */
export function elapsedRenderFraction(elapsedSec: number, expectedSec = RENDER_CLIP_EXPECTED_SEC): number {
  const elapsed = Math.max(0, Number(elapsedSec) || 0)
  const ratio = elapsed / (expectedSec > 0 ? expectedSec : RENDER_CLIP_EXPECTED_SEC)
  const f = ratio <= 1 ? EST_KNEE * ratio : EST_KNEE + (1 - EST_KNEE) * (1 - Math.exp(-(ratio - 1) * EST_TAIL_RATE))
  return clamp((f / EST_KNEE) * 0.8, 0, RENDER_ELAPSED_CAP)
}

/** 片段任务从开始（没有 started_at 用 created_at）到 now 的秒数；时间缺失 / 解析不了按 0。 */
function childElapsedSec(child: TaskLike, now: number): number {
  const raw = child.started_at || child.created_at
  if (!raw) return 0
  /* 后端时间没带时区时按 UTC（和后端 _child_elapsed_sec 一致） */
  const text = /[zZ]|[+-]\d\d:?\d\d$/.test(raw) ? raw : `${raw}Z`
  const start = Date.parse(text)
  return Number.isFinite(start) ? Math.max(0, (now - start) / 1000) : 0
}

export type EpisodeRenderProgress<T extends TaskLike = TaskLike> = {
  percent: number
  ready: number
  shots: number
  /** 在出的片段子任务（按 render_children 顺序） */
  active: T[]
  /** 范围里只有一个片段在出：直接用那个片段的进度 */
  single: boolean
  /** 每个在出片段自己的完成度 0..1（和 active 同顺序） */
  fractions: number[]
}

/** 整集出片调度任务的进度；不是调度任务、还在写提示词阶段、或列表里没有子任务时返回 null。 */
export function episodeRenderProgressOf<T extends TaskLike>(task: T, tasks: readonly T[] = []): EpisodeRenderProgress<T> | null {
  const r = rec(task.result)
  const childIds = Object.values(rec(r.render_children)).map(str).filter(Boolean)
  const shots = Number(r.shots)
  if (!childIds.length || !(shots > 0) || !LIVE(task)) return null
  /* 一键成片还在写提示词时（视频子任务并行在出），父任务的数是写提示词的进度，不按出片算 */
  const phase = str(r.phase)
  if (phase && phase !== 'render') return null
  const byId = new Map(tasks.map((t) => [t.id, t]))
  const stored = rec(r.render_child_progress)
  const active = childIds.map((id) => byId.get(id)).filter((t): t is T => !!t && t.id !== task.id && LIVE(t))
  if (!active.length) return null
  const parts = active.map((child) => {
    const ids = rec(child.payload).fragment_ids
    return {
      members: Array.isArray(ids) && ids.length ? ids.length : 1,
      fraction: childFraction(child, byId, stored[child.id]),
    }
  })
  const ready = Number(r.ready) || 0
  const single = parts.length === 1 && ready === 0 && parts[0].members >= shots
  return {
    percent: episodeRenderPercent(ready, shots, parts, Number(task.progress) || 0),
    ready,
    shots,
    active,
    single,
    fractions: parts.map((p) => p.fraction),
  }
}

/** 出片类任务的统一进度。只有后端按整条流程算过（result.progress_phase）时才返回，旧数据返回 null 照旧显示。 */
export function videoProgressOf<T extends TaskLike>(task: T, tasks: readonly T[] = [], now = Date.now()): VideoProgress | null {
  const episode = episodeRenderProgressOf(task, tasks)
  if (episode && !episode.single) {
    /* 整集：进度按全部片段加权；阶段写「已完成 k/N 镜 · 第一个在出片段的最新阶段」；多段时不给整体预计剩余 */
    const leaf = liveLeafTask(episode.active[0], tasks)
    const r = rec(leaf.result)
    const leafStage = String(leaf.stage || '')
    return {
      percent: episode.percent,
      /* 整集每段只占几个百分点，单段出片期间整集数字几乎不动：把正在出的那段自己的进度也写出来 */
      stage: [
        `已完成 ${episode.ready}/${episode.shots} 镜`,
        `当前片段 ${Math.floor((episode.fractions[0] ?? 0) * 100)}%`,
        leafStage,
      ].filter(Boolean).join(' · '),
      etaSec: null,
      slow: r.progress_slow === true,
      leafId: leaf.id,
    }
  }
  const leaf = liveLeafTask(task, tasks.length ? tasks : [task])
  const r = rec(leaf.result)
  const phase = rec(r.progress_phase)
  if (!phase.kind || !LIVE(leaf)) return null
  const count = Number(phase.count) || 1
  noteSampleStep(leaf.id, leaf.stage, now, count)
  const leafPercent = Math.max(0, Math.min(100, Math.round(Number(leaf.progress) || 0)))
  /* 单段调度任务：和片段卡同一个数（父任务自己的数只当下限，保证只升不降） */
  const percent = episode ? Math.max(episode.percent, leafPercent) : leafPercent
  const eta = serverEta(leaf, now) ?? sampleEtaSeconds(leaf.id, now)
  return { percent, stage: String(leaf.stage || ''), etaSec: eta, slow: r.progress_slow === true, leafId: leaf.id }
}

/** 一条任务的整体预计剩余（秒）：优先服务端给的整条流程预计，其次按前端看到的步数估算。 */
export function taskEtaSeconds<T extends TaskLike>(task: T, tasks: readonly T[] = [], now = Date.now()): number | null {
  const v = videoProgressOf(task, tasks, now)
  if (v) return v.etaSec
  const leaf = liveLeafTask(task, tasks.length ? tasks : [task])
  noteSampleStep(leaf.id, leaf.stage, now)
  return sampleEtaSeconds(leaf.id, now)
}

/** 「预计还要约 4 分钟」；快结束时「快完成了」；超出预计时「比预计慢，请稍候」。 */
export function etaText(seconds: number | null, slow = false): string {
  if (slow) return '比预计慢，请稍候'
  if (seconds == null) return ''
  if (seconds < 45) return '快完成了'
  return `预计还要约 ${Math.max(1, Math.round(seconds / 60))} 分钟`
}

/* ---------------------------------------------------------------- 采样步数 → 预计剩余（后端没给预计时的兜底）
   前端记下每一步第一次出现的时间，亲眼看到至少一整步之后，按平均每步耗时估算：
   本段剩下的步 + 后面每一段（按同样步数、同样每步耗时）+ 解码合成（DECODE_GUESS_SEC）。
   刚打开页面时没有依据，不显示。 */

/** 解码 + 合成 + 保存的兜底预计（秒），U24 实测约 40–60 秒 */
export const DECODE_GUESS_SEC = 45

type StepSeen = { k: number; n: number; seg: number; count: number; at: number; stepMs: number[]; firstSeen: boolean }
const seen = new Map<string, StepSeen>()

/** 「视频采样 3/5 步」「第 2 段采样 3/5 步」→ { k, n, seg }（seg 从 1 开始，没写段号时为 1） */
export function parseSampleStep(stage: string | null | undefined): { k: number; n: number; seg: number } | null {
  const text = String(stage || '')
  const m = text.match(/采样\s*(\d+)\s*\/\s*(\d+)\s*步/)
  if (!m) return null
  const k = Number(m[1])
  const n = Number(m[2])
  const segMatch = text.match(/第\s*(\d+)\s*段采样/)
  const seg = segMatch ? Math.max(1, Number(segMatch[1])) : 1
  return n > 0 && k >= 1 && k <= n ? { k, n, seg } : null
}

/** 记录一次看到的阶段（同一步重复调用无副作用）。count 是总段数（后端 progress_phase.count），不知道时按当前段号。 */
export function noteSampleStep(taskId: string, stage: string | null | undefined, now = Date.now(), count?: number) {
  const step = parseSampleStep(stage)
  if (!step) return
  const total = Math.max(step.seg, Number(count) || 0, 1)
  const prev = seen.get(taskId)
  if (!prev || prev.n !== step.n || prev.seg !== step.seg || step.k < prev.k) {
    seen.set(taskId, { ...step, count: total, at: now, stepMs: [], firstSeen: true })
    return
  }
  if (step.k === prev.k) {
    if (prev.count !== total) seen.set(taskId, { ...prev, count: total })
    return
  }
  /* 只有「看着它从上一步开始」的那一步才算完整一步；第一次看到时那一步已经走了多久不知道 */
  const stepMs = prev.firstSeen ? prev.stepMs : [...prev.stepMs, (now - prev.at) / (step.k - prev.k)]
  seen.set(taskId, { ...step, count: total, at: now, stepMs: stepMs.slice(-6), firstSeen: false })
}

/** 整条流程还需要多少秒（本段剩余步 + 后面的段 + 解码）；没有依据时返回 null。 */
export function sampleEtaSeconds(taskId: string, now = Date.now()): number | null {
  const s = seen.get(taskId)
  if (!s || !s.stepMs.length) return null
  const avg = s.stepMs.reduce((a, b) => a + b, 0) / s.stepMs.length
  const thisSegment = Math.max(0, avg * (s.n - s.k + 1) - (now - s.at))
  const laterSegments = Math.max(0, s.count - s.seg) * s.n * avg
  return (thisSegment + laterSegments) / 1000 + DECODE_GUESS_SEC
}

export function forgetSampleStep(taskId: string) {
  seen.delete(taskId)
  serverEtaSeen.delete(taskId)
}

/** 兼容旧调用：同 etaText（整条流程的剩余，含解码） */
export function sampleEtaText(seconds: number | null): string {
  return etaText(seconds)
}

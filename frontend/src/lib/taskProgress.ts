import type { CSSProperties } from 'react'
import type { Task } from './types'

/* 任务进度的显示规则（任务中心 / 任务记录 / 任务卡 / 素材卡共用）。
   后端 progress：同步出图期间是按「已等待 / 预计耗时」估算的平滑值，上游报了真实进度就用真实值；
   失败时保留失败前最后的进度。前端只负责把 0% 说成人话，不显示一个空进度条配「0%」。 */

const QUEUED = new Set(['pending', 'requeued', 'leased'])

/** 0-100 的整数进度。 */
export function taskPercent(task: Pick<Task, 'progress'>) {
  return Math.max(0, Math.min(100, Math.round(Number(task.progress) || 0)))
}

/** 进度旁的文字：有进度显示百分比；0% 时排队显示「排队中」，已开始显示「准备中」。 */
export function taskProgressText(task: Pick<Task, 'status' | 'progress'>) {
  const percent = taskPercent(task)
  if (percent > 0) return `${percent}%`
  return QUEUED.has(String(task.status)) ? '排队中' : '准备中'
}

/** 素材卡：正在给这张资产出图的任务里，这一张自己的进度（后端 result.item_progress）。没有就返回 null。 */
export function assetItemProgress(tasks: Task[], assetId: string): number | null {
  for (const task of tasks) {
    if (task.task_type !== 'extract_assets') continue
    const result = (task.result || {}) as Record<string, unknown>
    if (result.project_asset_id !== assetId) continue
    const value = Number(result.item_progress)
    return Number.isFinite(value) && value > 0 ? Math.min(99, Math.round(value)) : null
  }
  return null
}

/** 素材卡「生成中」文案：拿得到单张进度就带上百分比。 */
export function assetRunningLabel(tasks: Task[], assetId: string, fallback = '生成中…') {
  const percent = assetItemProgress(tasks, assetId)
  return percent == null ? fallback : `生成中 ${percent}%`
}

/* ---------------------------------------------------------------- 文本任务（剧本分析 / 拆镜 / 写提示词）
   后端等文本模型期间每 1.5 秒写一次估算进度（6% 起、平滑上涨、封顶 90%、只升不降），
   任务列表每 2.5 秒轮询一次。进度条宽度用接近轮询间隔的线性过渡，两次轮询之间是滑过去的，
   不是一格一格跳。系统开了「减少动态效果」时不加过渡。 */

/** 和 useTasks 的 LIVE_MS（2500）对齐，略短一点，下一次数据到之前刚好走完。 */
const GLIDE_MS = 2400

function reducedMotion() {
  return typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
}

function clampPercent(percent: number) {
  return Math.max(0, Math.min(100, Number(percent) || 0))
}

/** 进度条 <i> 的样式：只动 transform（不改 width，不触发重排）。
    <i> 占满整条，scaleX(进度) + 左端为原点；轨道不需要 overflow:hidden（.sh-sb-bar 右侧还挂着百分比文字）。
    运行中时给 transform 加平滑过渡。percent 为 0 时由调用方决定显示不定态。 */
export function progressBarStyle(percent: number, live: boolean): CSSProperties {
  const style: CSSProperties = {
    width: '100%',
    transform: `scaleX(${clampPercent(percent) / 100})`,
    transformOrigin: 'left center',
  }
  if (!live || reducedMotion()) return style
  return { ...style, transition: `transform ${GLIDE_MS}ms linear` }
}

/** 同上，但用 translateX(进度-100%) 平移：条纹 / 圆角不会被拉伸。轨道必须 overflow:hidden（任务中心、任务卡用）。 */
export function progressGlideStyle(percent: number, live: boolean): CSSProperties {
  const style: CSSProperties = { width: '100%', transform: `translateX(${clampPercent(percent) - 100}%)` }
  if (!live || reducedMotion()) return style
  return { ...style, transition: `transform ${GLIDE_MS}ms linear` }
}

/* 后端 generate_clip_prompt 批量时整条任务占 [6, 100]，第 k 段占 (100-6)/N（见 comic.py ComicGenerateClipPrompt）。
   片段卡要显示「这一段自己」的进度：从 stage 里的「k/N」反推。拿不到 k/N（单段）就用整体进度。 */
const CLIP_PROMPT_START = 6

/** 片段卡：写提示词任务里，正在写的这一段自己的 0-99 进度。不是写提示词任务返回 null。 */
export function clipPromptItemPercent(task: Pick<Task, 'task_type' | 'progress' | 'stage'>): number | null {
  if (task.task_type !== 'generate_clip_prompt') return null
  const overall = taskPercent(task)
  const match = String(task.stage || '').match(/(\d+)\s*\/\s*(\d+)/)
  const k = match ? Number(match[1]) : 0
  const n = match ? Number(match[2]) : 0
  if (!(n > 1 && k >= 1 && k <= n)) return Math.min(99, overall)
  const span = (100 - CLIP_PROMPT_START) / n
  const lo = CLIP_PROMPT_START + span * (k - 1)
  const item = ((overall - lo) / span) * 100
  return Math.max(CLIP_PROMPT_START, Math.min(99, Math.round(item)))
}

/** 片段卡上写提示词任务的短标签。 */
export function clipPromptLabel(task: Pick<Task, 'task_type' | 'stage'>): string | null {
  if (task.task_type !== 'generate_clip_prompt') return null
  const stage = String(task.stage || '')
  if (/英文/.test(stage)) return '编译英文稿'
  if (/机位/.test(stage)) return '规划机位'
  if (/调整/.test(stage)) return 'AI 调整中'
  if (/修正|校验/.test(stage)) return '校验提示词'
  return '写提示词'
}


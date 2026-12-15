/*
 * 重试前要不要先确认（G2）：只看任务的 domain / task_type，纯函数，不碰 React、不发请求。
 *
 * - 花钱的任务（出图、出片、配音 / TTS、ComfyUI 云机这类会调付费模型或占用云机时长的）：
 *   重试前弹统一确认框「重试会再次调用 X，可能产生费用，确定吗？」。
 * - 不花钱的任务（文本整理、导出、本地抽帧核验、本地合成等）：直接重试。
 * - 不认识的类型一律按「要确认」处理（宁可多问一句，也不悄悄花钱）。
 *
 * 类型清单和后端 services/tasks/handlers 里登记的 (domain, task_type) 对过（11-25）。
 * 以后后端新增任务类型，在下面两张表里补一行；没补也只是多弹一次确认，不会出错。
 */

export type TaskCostInput = {
  domain?: string | null
  task_type?: string | null
}

export type TaskCost = {
  /** true：重试前要先确认 */
  costly: boolean
  /** 会再次调用的东西，用在提示里：「重试会再次调用{what}」 */
  what: string
}

/** 确认框参数，和 lib/store 的 AskOpts 字段一致（这里不引用它，保持纯函数文件） */
export type RetryConfirm = {
  title: string
  body: string
  okText: string
  cancelText: string
}

const IMAGE = '出图模型'
const VIDEO = '视频模型'
const RENDER = '出片（视频模型或 ComfyUI 云机）'
const VOICE = '配音（TTS）模型'
const COMFY = 'ComfyUI 云机'
const UNKNOWN = '模型或云机'

/** 按「domain/task_type」精确匹配 */
const COSTLY_EXACT: Record<string, string> = {
  'image/generate': IMAGE,
  'video/generate': VIDEO,
  'audio/generate': VOICE,
  'comfyui/generate': COMFY,
  'comic/extract_assets': IMAGE,
  'comic/render_episode': RENDER,
  'comic/render_fragment': RENDER,
  'comic/auto_episode': RENDER,
  'comic/synthesize_voice': VOICE,
}

/** 不花钱：文本整理、导出、本地处理 */
const FREE_EXACT = new Set([
  'chat/generate',
  'comic/analyze_script',
  'comic/generate_storyboard',
  'comic/generate_clip_prompt',
  'comic/precompile_h3',
  'comic/export_episode',
  'comic/episode_export',
  'comic/junction_verify',
  'comic/character_check',
  'comic/concat',
  'video/compose',
  'video/concat',
])

/** domain 对不上（老记录、别名）时，再只按 task_type 认一次 */
const COSTLY_BY_TYPE: Record<string, string> = {
  extract_assets: IMAGE,
  render_episode: RENDER,
  render_fragment: RENDER,
  auto_episode: RENDER,
  synthesize_voice: VOICE,
}
const FREE_BY_TYPE = new Set([
  'analyze_script',
  'generate_storyboard',
  'generate_clip_prompt',
  'precompile_h3',
  'export_episode',
  'episode_export',
  'junction_verify',
  'character_check',
  'concat',
  'compose',
])

/** 只按 domain 认（task_type 是 generate 之类的通用名、又不在上面表里时） */
const COSTLY_BY_DOMAIN: Record<string, string> = {
  image: IMAGE,
  video: VIDEO,
  audio: VOICE,
  comfyui: COMFY,
}

const norm = (v: unknown) => (typeof v === 'string' ? v.trim().toLowerCase() : '')

/** 这个任务重试要不要花钱；未知类型按「要确认」 */
export function taskRetryCost(task: TaskCostInput | null | undefined): TaskCost {
  const domain = norm(task?.domain)
  const type = norm(task?.task_type)
  const key = `${domain}/${type}`
  if (COSTLY_EXACT[key]) return { costly: true, what: COSTLY_EXACT[key] }
  if (FREE_EXACT.has(key)) return { costly: false, what: '' }
  if (COSTLY_BY_TYPE[type]) return { costly: true, what: COSTLY_BY_TYPE[type] }
  if (FREE_BY_TYPE.has(type)) return { costly: false, what: '' }
  if (COSTLY_BY_DOMAIN[domain]) return { costly: true, what: COSTLY_BY_DOMAIN[domain] }
  return { costly: true, what: UNKNOWN }
}

/** 单条重试：要确认就给确认框参数，不用确认返回 null（直接重试） */
export function retryConfirmOf(task: TaskCostInput | null | undefined, name?: string): RetryConfirm | null {
  const cost = taskRetryCost(task)
  if (!cost.costly) return null
  const label = (name || '').trim()
  return {
    title: label ? `重试「${label}」？` : '重试这个任务？',
    body: `重试会再次调用${cost.what}，可能产生费用，确定吗？`,
    okText: '确定重试',
    cancelText: '先不了',
  }
}

export type RetryCostSummary = {
  total: number
  /** 其中花钱的个数 */
  costly: number
  /** 花钱任务会调用的东西（去重、按出现顺序） */
  whats: string[]
}

export function summarizeRetryCost(tasks: readonly (TaskCostInput | null | undefined)[]): RetryCostSummary {
  const whats: string[] = []
  let costly = 0
  for (const t of tasks) {
    const c = taskRetryCost(t)
    if (!c.costly) continue
    costly += 1
    if (!whats.includes(c.what)) whats.push(c.what)
  }
  return { total: tasks.length, costly, whats }
}

/** 「全部重试（N）」的确认框：一定要确认一次，写明其中几个花钱 */
export function retryAllConfirmOf(tasks: readonly (TaskCostInput | null | undefined)[]): RetryConfirm {
  const s = summarizeRetryCost(tasks)
  const body = s.costly
    ? `将按原来的参数重新提交 ${s.total} 个任务，其中 ${s.costly} 个会再次调用${s.whats.join('、')}，可能产生费用` +
      (s.costly < s.total ? `；另外 ${s.total - s.costly} 个不花钱` : '') + '。确定吗？'
    : `将按原来的参数重新提交 ${s.total} 个任务，都不会调用付费模型或云机。确定吗？`
  return {
    title: `全部重试（${s.total}）？`,
    body,
    okText: `全部重试（${s.total}）`,
    cancelText: '先不了',
  }
}

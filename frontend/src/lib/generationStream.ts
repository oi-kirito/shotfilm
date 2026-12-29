/* 生成过程：边生成边看（流式文本、阶段步骤、逐条出现的结果、出片四段进度）。

   和后端 services/generation_stream.py 是一套：
   - streamPost：POST 一个 SSE 接口（像 AI 创作助手那样），边收边显示，停止 = 断开连接；
   - subscribeTaskLive：订阅后台任务的生成看板 GET /tasks/{id}/stream（只读，不花钱）；
     后端没有这条接口或任务没开看板时返回 'absent'，调用方照旧按 task.progress / stage 显示；
   - stepsForTask：不改后端也能用——按任务类型 + 现在的 stage 文案推出「步骤条」；
   - comfyProgressView：出片 / 出图的「准备 → 低采样 → 高采样 → 解码合成」+「高采样 5/8 步 · 预计还要约 2 分钟」；
   - useGenerationStream：上面几样包成一个 React hook，给 GenerationProgress 组件用。
   思考内容（<think>…</think>、reasoning）一律不显示，只给「正在构思」信号。 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError, UNAUTHORIZED_MESSAGE, getApiBase, getToken, notifyUnauthorized } from './api'
import { etaText, videoProgressOf } from './taskFamily'
import type { Task } from './types'

export type GenStepState = 'todo' | 'doing' | 'done' | 'error' | 'skipped'
export type GenStep = { key: string; label: string; state: GenStepState; detail?: string }
export type GenStatus = 'idle' | 'running' | 'done' | 'stopped' | 'error'
export type GenItem = Record<string, unknown>

export type GenState = {
  status: GenStatus
  /** 已写出的正文（已去掉思考内容） */
  text: string
  /** 模型正在思考（内容不显示） */
  thinking: boolean
  steps: GenStep[]
  /** 逐条出现的结果（分镜卡、片段、人物…） */
  items: GenItem[]
  error: string | null
  /** 开始时间（毫秒） */
  startedAt: number | null
  /** 重试 / 修正时的说明：「第 2 次尝试」「修正格式」 */
  attemptLabel: string
}

export function emptyGenState(steps: GenStep[] = []): GenState {
  return { status: 'idle', text: '', thinking: false, steps, items: [], error: null, startedAt: null, attemptLabel: '' }
}

/* ---------------------------------------------------------------- 思考内容过滤 */

const THINK_OPEN = '<think>'
const THINK_CLOSE = '</think>'

function partialSuffix(text: string, tag: string): number {
  for (let k = Math.min(tag.length - 1, text.length); k > 0; k--) {
    if (text.endsWith(tag.slice(0, k))) return k
  }
  return 0
}

/** 逐段过滤 <think>…</think>：标签被切成两段也认得出，没闭合的思考到最后都不放出。 */
export class ThinkFilter {
  private buf = ''
  private insideThink = false
  private eatNewline = false

  get inside() {
    return this.insideThink
  }

  feed(chunk: string): string {
    this.buf += chunk || ''
    let out = ''
    while (this.buf) {
      if (this.insideThink) {
        const cut = this.buf.indexOf(THINK_CLOSE)
        if (cut < 0) {
          const keep = partialSuffix(this.buf, THINK_CLOSE)
          this.buf = keep ? this.buf.slice(this.buf.length - keep) : ''
          break
        }
        this.buf = this.buf.slice(cut + THINK_CLOSE.length)
        this.insideThink = false
        this.eatNewline = true
        continue
      }
      if (this.eatNewline) {
        if (this.buf.startsWith('\r\n')) this.buf = this.buf.slice(2)
        else if (this.buf.startsWith('\n')) this.buf = this.buf.slice(1)
        this.eatNewline = false
        if (!this.buf) break
      }
      const cut = this.buf.indexOf(THINK_OPEN)
      if (cut < 0) {
        const keep = partialSuffix(this.buf, THINK_OPEN)
        out += this.buf.slice(0, this.buf.length - keep)
        this.buf = keep ? this.buf.slice(this.buf.length - keep) : ''
        break
      }
      out += this.buf.slice(0, cut)
      this.buf = this.buf.slice(cut + THINK_OPEN.length)
      this.insideThink = true
    }
    return out
  }

  flush(): string {
    const rest = this.buf
    this.buf = ''
    return this.insideThink ? '' : rest
  }
}

/** 一次性去掉整段文本里的思考内容 */
export function stripThinking(text: string): string {
  const f = new ThinkFilter()
  return f.feed(text || '') + f.flush()
}

/* ---------------------------------------------------------------- 半截 JSON：逐条取出已写完的对象 */

function escapeRe(text: string): string {
  return text.replace(/[.*+?^$()|[\]\\{}]/g, '\\$&')
}

/** 从不断变长的 JSON 文本里取出某个数组里已经写完的对象（key 为空 = 第一个数组）。 */
export class JsonArrayItems {
  private buf = ''
  private seekFrom = 0
  private stateName: 'seek' | 'array' | 'closed' = 'seek'
  private pos = 0
  private depth = 0
  private inStr = false
  private esc = false
  private objStart = -1
  private readonly pattern: RegExp

  constructor(private readonly key: string | null = null) {
    this.pattern = key ? new RegExp('"' + escapeRe(key) + '"\\s*:\\s*\\[', 'g') : /\[/g
  }

  get state() {
    return this.stateName
  }

  get pendingObject(): string {
    return this.objStart < 0 ? '' : this.buf.slice(this.objStart)
  }

  feed(chunk: string): GenItem[] {
    this.buf += chunk || ''
    const found: GenItem[] = []
    if (this.stateName === 'closed') return found
    if (this.stateName === 'seek') {
      this.pattern.lastIndex = this.seekFrom
      const m = this.pattern.exec(this.buf)
      if (!m) {
        this.seekFrom = Math.max(0, this.buf.length - ((this.key || '').length + 16))
        return found
      }
      this.stateName = 'array'
      this.pos = m.index + m[0].length
    }
    const b = this.buf
    let i = this.pos
    for (; i < b.length; i++) {
      const ch = b[i]
      if (this.inStr) {
        if (this.esc) this.esc = false
        else if (ch === '\\') this.esc = true
        else if (ch === '"') this.inStr = false
      } else if (ch === '"') {
        this.inStr = true
      } else if (ch === '{' || ch === '[') {
        if (this.depth === 0 && ch === '{') this.objStart = i
        this.depth++
      } else if (ch === '}' || ch === ']') {
        if (this.depth === 0) {
          if (ch === ']') {
            this.stateName = 'closed'
            i++
            break
          }
        } else {
          this.depth--
          if (this.depth === 0 && ch === '}' && this.objStart >= 0) {
            try {
              const item = JSON.parse(b.slice(this.objStart, i + 1)) as unknown
              if (item && typeof item === 'object' && !Array.isArray(item)) found.push(item as GenItem)
            } catch {
              /* 这一条写坏了，跳过 */
            }
            this.objStart = -1
          }
        }
      }
    }
    this.pos = i
    return found
  }
}

const JSON_ESCAPES: Record<string, string> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' }

/** 最后一次出现的 "key": "……" 的值（可以还没写完）；用于「正在写第 3 镜：……」 */
export function partialStringValue(text: string, key: string): string | null {
  if (!text || !key) return null
  const re = new RegExp('"' + escapeRe(key) + '"\\s*:\\s*"', 'g')
  let last: RegExpExecArray | null = null
  for (let m = re.exec(text); m; m = re.exec(text)) last = m
  if (!last) return null
  let out = ''
  let i = last.index + last[0].length
  while (i < text.length) {
    const ch = text[i]
    if (ch === '"') break
    if (ch === '\\') {
      if (i + 1 >= text.length) break
      const nxt = text[i + 1]
      if (nxt === 'u') {
        const code = text.slice(i + 2, i + 6)
        if (code.length < 4) break
        const n = Number.parseInt(code, 16)
        if (Number.isFinite(n)) out += String.fromCharCode(n)
        i += 6
        continue
      }
      out += JSON_ESCAPES[nxt] ?? nxt
      i += 2
      continue
    }
    out += ch
    i++
  }
  return out
}

/** 看板只负责预览，最终结果以服务端校验、保存后的剧本为准。 */
export function analysisPreview(raw: string, phase: string) {
  const items: { title: string; body: string }[] = []
  if (phase === 'read') return { text: /^\s*(?:```json|\{")/.test(raw) ? '' : raw, items }
  if (phase === 'script') return { text: partialStringValue(raw, 'script') ?? '', items }
  if (phase !== 'analyze' || !raw) return { text: '', items }

  // 分集也有 title，不能用它覆盖剧名。
  const header = raw.split(/"episodes"\s*:\s*\[/, 1)[0]
  const field = (key: string) => partialStringValue(header, key)?.trim() || ''
  const title = field('title')
  const summary = [
    field('story_type') || field('genre'),
    field('one_sentence_story') || field('logline'),
    field('core_hooks'), field('episode_plan_note'),
  ].filter(Boolean).join('\n')
  if (title || summary) items.push({ title: title || '故事梗概', body: summary })

  for (const [key, label, bodyKey] of [
    ['characters', '角色', 'bio'], ['scenes', '场景', 'description'],
    ['props', '道具', 'description'], ['episodes', '分集', 'synopsis'],
  ] as const) {
    const array = new JsonArrayItems(key)
    const entries = array.feed(raw)
    const pending = array.pendingObject
    const nameKey = key === 'episodes' ? 'title' : 'name'
    // 当前对象还没闭合，也可以先读出写到一半的名称和正文。
    if (pending) entries.push({
      index: /"index"\s*:\s*(\d+)/.exec(pending)?.[1],
      [nameKey]: partialStringValue(pending, nameKey),
      [bodyKey]: partialStringValue(pending, bodyKey),
      appearance: partialStringValue(pending, 'appearance'),
    })
    entries.forEach((entry, i) => {
      const name = entry[nameKey]
      const body = [entry[bodyKey], entry.appearance]
        .filter((value) => typeof value === 'string' && value.trim()).join('\n')
      const hasName = typeof name === 'string' && name.trim()
      if (!hasName && !body) return
      const tag = key === 'episodes' ? `第 ${Number(entry.index) || i + 1} 集` : label
      items.push({ title: hasName ? `${tag} · ${name}` : tag, body })
    })
  }
  return { text: '', items }
}

/* ---------------------------------------------------------------- SSE 解析 */

export type GenEvent = { type: string; [key: string]: unknown }

/** 把累积的 SSE 文本切成事件：返回解析出的 data 事件和剩下没收完的部分。注释行（: keep-alive）忽略。 */
export function parseSseBuffer(buffer: string): { events: GenEvent[]; rest: string } {
  const events: GenEvent[] = []
  let rest = buffer.replace(/\r\n/g, '\n')
  let cut = rest.indexOf('\n\n')
  while (cut >= 0) {
    const block = rest.slice(0, cut)
    rest = rest.slice(cut + 2)
    cut = rest.indexOf('\n\n')
    const data = block
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /, ''))
      .join('\n')
    if (!data) continue
    try {
      const event = JSON.parse(data) as unknown
      if (event && typeof event === 'object' && typeof (event as GenEvent).type === 'string') events.push(event as GenEvent)
    } catch {
      /* 不是 JSON，跳过 */
    }
  }
  return { events, rest }
}

/** 读完一条 SSE 响应体，每个事件回调一次。 */
export async function readSseStream(body: ReadableStream<Uint8Array>, onEvent: (event: GenEvent) => void): Promise<void> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const parsed = parseSseBuffer(buffer)
    buffer = parsed.rest
    parsed.events.forEach(onEvent)
  }
  buffer += decoder.decode()
  parseSseBuffer(buffer + '\n\n').events.forEach(onEvent)
}

/* ---------------------------------------------------------------- 事件 → 状态 */

export type GenHandlers = {
  onDelta?: (text: string) => void
  onThinking?: (thinking: boolean) => void
  onSteps?: (steps: GenStep[]) => void
  onStep?: (step: Partial<GenStep> & { key: string }) => void
  onItem?: (item: GenItem) => void
  onAttempt?: (label: string) => void
  onSnapshot?: (snap: Partial<GenState>) => void
  onMeta?: (event: GenEvent) => void
}

const STEP_STATES: GenStepState[] = ['todo', 'doing', 'done', 'error', 'skipped']

function toSteps(raw: unknown): GenStep[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((s): s is Record<string, unknown> => !!s && typeof s === 'object')
    .map((s) => {
      const detail = s.detail
      const step: GenStep = {
        key: String(s.key ?? ''),
        label: String(s.label ?? s.key ?? ''),
        state: STEP_STATES.includes(s.state as GenStepState) ? (s.state as GenStepState) : 'todo',
      }
      if (typeof detail === 'string' && detail) step.detail = detail
      return step
    })
    .filter((s) => s.key)
}

/** 把一步标成某状态；进入新的一步时，前面 doing 的记 done、没碰过的记 skipped（和后端 LiveBoard.step 一样）。 */
export function applyStep(steps: GenStep[], change: Partial<GenStep> & { key: string }): GenStep[] {
  const state = change.state && STEP_STATES.includes(change.state) ? change.state : 'doing'
  let index = steps.findIndex((s) => s.key === change.key)
  const next = steps.map((s) => ({ ...s }))
  if (index < 0) {
    next.push({ key: change.key, label: change.label || change.key, state: 'todo' })
    index = next.length - 1
  }
  if (state === 'doing') {
    next.forEach((s, i) => {
      if (i < index && (s.state === 'doing' || s.state === 'todo')) s.state = s.state === 'doing' ? 'done' : 'skipped'
    })
  }
  next[index] = {
    ...next[index],
    state,
    ...(change.label ? { label: change.label } : {}),
    ...(change.detail !== undefined ? { detail: change.detail } : {}),
  }
  return next
}

export type Outcome = { status: GenStatus; text: string; error: string | null }

/** 分发一个事件；返回结束信息（done / end / error / absent），没结束返回 null。 */
function dispatch(event: GenEvent, h: GenHandlers, think: ThinkFilter, acc: { text: string }): Outcome | 'absent' | null {
  switch (event.type) {
    case 'meta':
      h.onMeta?.(event)
      return null
    case 'snapshot': {
      const text = stripThinking(String(event.text ?? ''))
      acc.text = text
      h.onSnapshot?.({
        text,
        thinking: event.thinking === true,
        steps: toSteps(event.steps),
        items: Array.isArray(event.items) ? (event.items as GenItem[]) : [],
        attemptLabel: String(event.attempt_label ?? ''),
      })
      return null
    }
    case 'delta': {
      const visible = think.feed(String(event.text ?? ''))
      if (think.inside) h.onThinking?.(true)
      if (visible) {
        acc.text += visible
        h.onDelta?.(visible)
      }
      return null
    }
    case 'thinking':
      h.onThinking?.(event.thinking !== false)
      return null
    case 'steps':
      h.onSteps?.(toSteps(event.steps))
      return null
    case 'step': {
      const { key, label, state, detail } = event
      if (typeof key === 'string' && key) {
        const change: Partial<GenStep> & { key: string } = { key }
        if (typeof label === 'string') change.label = label
        if (typeof state === 'string') change.state = state as GenStepState
        if (typeof detail === 'string') change.detail = detail
        h.onStep?.(change)
      }
      return null
    }
    case 'item': {
      const item = event.item
      if (item && typeof item === 'object') h.onItem?.(item as GenItem)
      return null
    }
    case 'attempt':
      acc.text = ''
      h.onAttempt?.(String(event.label ?? ''))
      return null
    case 'done': {
      const content = event.content
      const final = typeof content === 'string' ? stripThinking(content) : acc.text
      return { status: 'done', text: final, error: null }
    }
    case 'end': {
      const raw = String(event.status ?? '')
      const status: GenStatus = raw === 'stopped' || raw === 'error' ? raw : 'done'
      const error = event.error
      return { status, text: acc.text, error: typeof error === 'string' ? error : null }
    }
    case 'error':
      return { status: 'error', text: acc.text, error: String(event.message ?? event.error ?? '生成失败了，请重试') }
    case 'absent':
      return 'absent'
    default:
      return null
  }
}

function authHeaders(extra: Record<string, string> = {}) {
  const token = getToken()
  return { Accept: 'text/event-stream', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...extra }
}

async function failResponse(res: Response, requestToken?: string): Promise<never> {
  /* 401：和 api() 一样清掉登录、跳登录页（打磨 5），不再只弹「请求失败（401）」 */
  if (res.status === 401) {
    notifyUnauthorized(requestToken ?? getToken())
    throw new ApiError(401, UNAUTHORIZED_MESSAGE)
  }
  let detail = ''
  try {
    const data = (await res.json()) as { detail?: unknown }
    detail = typeof data?.detail === 'string' ? data.detail : ''
  } catch {
    /* 不是 JSON */
  }
  throw new ApiError(res.status, detail || `请求失败（${res.status}）`)
}

/** POST 一个 SSE 接口，边收边回调。用户停止（signal 中断）时返回 status=stopped 和已收到的正文，不抛错。 */
export async function streamPost(path: string, body: unknown, handlers: GenHandlers, signal?: AbortSignal): Promise<Outcome> {
  const think = new ThinkFilter()
  const acc = { text: '' }
  const box: { out: Outcome | null } = { out: null }
  const requestToken = getToken()
  try {
    const res = await fetch(`${getApiBase()}${path}`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(body ?? {}),
      signal,
      cache: 'no-store',
    })
    if (!res.ok) await failResponse(res, requestToken)
    if (!res.body) throw new Error('浏览器不支持流式读取')
    await readSseStream(res.body, (event) => {
      const r = dispatch(event, handlers, think, acc)
      if (r && r !== 'absent') box.out = r
    })
  } catch (error) {
    if (signal?.aborted) return { status: 'stopped', text: acc.text + think.flush(), error: null }
    throw error
  }
  const tail = think.flush()
  if (tail) {
    acc.text += tail
    handlers.onDelta?.(tail)
  }
  return box.out ?? { status: 'stopped', text: acc.text, error: acc.text ? null : '连接提前断开了，没有收到内容' }
}

/** 最近一次 GET /tasks/{id}/stream 返回 404 / 405 的时间（后端没重启、还没有这条接口）：调用方据此隔一阵再试，不要一直打 */
export const taskStreamMissing = { at: 0 }

/** 订阅后台任务的生成看板（GET /tasks/{id}/stream）。接口不存在 / 任务没开看板 → 'absent'，调用方照旧轮询。 */
export async function subscribeTaskLive(taskId: string, handlers: GenHandlers, signal?: AbortSignal): Promise<Outcome | 'absent'> {
  const think = new ThinkFilter()
  const acc = { text: '' }
  const box: { out: Outcome | 'absent' | null } = { out: null }
  const requestToken = getToken()
  try {
    const res = await fetch(`${getApiBase()}/tasks/${encodeURIComponent(taskId)}/stream`, {
      headers: authHeaders(),
      signal,
      cache: 'no-store',
    })
    if (res.status === 404 || res.status === 405) {
      taskStreamMissing.at = Date.now()
      return 'absent'
    }
    if (!res.ok) await failResponse(res, requestToken)
    if (!res.body) return 'absent'
    await readSseStream(res.body, (event) => {
      const r = dispatch(event, handlers, think, acc)
      if (r) box.out = r
    })
  } catch (error) {
    if (signal?.aborted) return { status: 'stopped', text: acc.text, error: null }
    throw error
  }
  return box.out ?? { status: 'stopped', text: acc.text, error: null }
}

/* ---------------------------------------------------------------- 不改后端：按 stage 文案推步骤条 */

export type StepPlanEntry = { key: string; label: string; match: RegExp }

/** 各类后台任务的步骤（文案对应 handlers/comic.py 里写进 stage 的句子） */
export const STEP_PLANS: Record<string, StepPlanEntry[]> = {
  analyze_script: [
    { key: 'read', label: '通读原文', match: /通读原文/ },
    { key: 'analyze', label: '分析人物·素材·分集', match: /分析剧本|重新提取素材|重试剧本分析/ },
    /* 11-26：后端写的是「正在写第 9/18 集剧本」，原来的 /写剧本/ 认不出，步骤一直停在「通读原文」 */
    { key: 'script', label: '逐集写剧本', match: /写(?:第\s*\d+\s*\/\s*\d+\s*集)?剧本|逐集/ },
    { key: 'done', label: '完成', match: /分析完成/ },
  ],
  extract_assets: [
    { key: 'extract', label: '提取角色·场景·道具', match: /提取|规划/ },
    { key: 'image', label: '出素材图', match: /资产就绪|正在生成|出图/ },
  ],
  generate_storyboard: [
    { key: 'plan', label: '规划整集切点', match: /规划整集/ },
    { key: 'split', label: '拆分镜', match: /拆镜|拆分镜|生成分镜|沿用上次/ },
    { key: 'check', label: '校验保存', match: /校验|已拆出/ },
  ],
  generate_clip_prompt: [
    { key: 'direction', label: '规划机位', match: /机位/ },
    { key: 'write', label: '写分镜提示词', match: /正在写|调整|修正/ },
    { key: 'check', label: '校验', match: /校验|已收到/ },
    { key: 'compile', label: '英文稿', match: /英文预览|预编译|提示词就绪/ },
  ],
  'generate_clip_prompt:official': [
    { key: 'write', label: '写英文稿（官方模式）', match: /官方模式/ },
    { key: 'check', label: '核对台词', match: /核对|补齐|校验/ },
    { key: 'done', label: '保存', match: /就绪|已读取/ },
  ],
  auto_episode: [
    { key: 'storyboard', label: '拆分镜', match: /拆|规划|开始处理本集/ },
    { key: 'clips', label: '编片段', match: /编片段|已拆出/ },
    { key: 'prompts', label: '写提示词', match: /提示词/ },
    { key: 'render', label: '出片', match: /出片|ComfyUI|采样|解码|已完成 \d+\/\d+ 镜|首帧/ },
  ],
}

/** 按 stage 文案推出步骤：最后一个匹配上的是当前步，前面算完成；成功全完成，失败当前步标红。 */
export function stepsFromStage(plan: StepPlanEntry[], stage: string | null | undefined, status: string): GenStep[] {
  const text = String(stage || '')
  let current = -1
  plan.forEach((entry, i) => {
    if (entry.match.test(text)) current = i
  })
  const finished = status === 'succeeded'
  const failed = status === 'failed' || status === 'canceled'
  if (current < 0 && !finished) current = 0
  return plan.map((entry, i) => {
    let state: GenStepState = 'todo'
    if (finished || i < current) state = 'done'
    else if (i === current) state = failed ? 'error' : 'doing'
    return { key: entry.key, label: entry.label, state }
  })
}

/** 文本类任务的步骤条（出片类返回 null，用 comfyProgressView） */
export function stepsForTask(task: Pick<Task, 'task_type' | 'stage' | 'status'>): GenStep[] | null {
  const official = task.task_type === 'generate_clip_prompt' && /官方模式/.test(String(task.stage || ''))
  const plan = STEP_PLANS[official ? 'generate_clip_prompt:official' : task.task_type]
  return plan ? stepsFromStage(plan, task.stage, String(task.status || '')) : null
}

/* ---------------------------------------------------------------- 出片 / 出图：四段进度 */

/** 两段采样叫「低采样 / 高采样」（U24：先低分辨率、放大后再高分辨率） */
export function comfySegmentLabel(index: number, count: number): string {
  if (count === 2 && (index === 0 || index === 1)) return index === 0 ? '低采样' : '高采样'
  if (count <= 1) return '采样'
  return `第 ${index + 1} 段采样`
}

/** 后端阶段文案改成用户说法：「第 2 段采样 5/8 步」→「高采样 5/8 步」（只在两段时改） */
export function friendlyComfyStage(stage: string | null | undefined, count: number): string {
  const text = String(stage || '')
  if (count !== 2) return text
  return text.replace(/第\s*([12])\s*段采样/g, (_m, n: string) => comfySegmentLabel(Number(n) - 1, 2))
}

export type ComfyView = { steps: GenStep[]; headline: string; eta: string; percent: number }

function rec(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

/** 出片 / 出图的步骤条 + 「高采样 5/8 步」+「预计还要约 2 分钟」。后端没给 progress_phase（老数据、连不上 /ws）时返回 null。 */
export function comfyProgressView(task: Task, tasks: readonly Task[] = [], now = Date.now()): ComfyView | null {
  const video = videoProgressOf(task, tasks, now)
  if (!video) return null
  const leaf = tasks.find((t) => t.id === video.leafId) || task
  const phase = rec(rec(leaf.result).progress_phase)
  const kind = String(phase.kind || '')
  const count = Math.max(1, Number(phase.count) || 1)
  const index = Math.max(0, Number(phase.index) || 0)
  const steps: GenStep[] = [
    { key: 'prep', label: '准备', state: 'todo' },
    ...Array.from({ length: count }, (_v, i) => ({ key: `seg${i}`, label: comfySegmentLabel(i, count), state: 'todo' as GenStepState })),
    { key: 'decode', label: '解码合成', state: 'todo' },
  ]
  let current = -1
  if (kind === 'prep') current = 0
  else if (kind === 'sample') current = 1 + Math.min(index, count - 1)
  else if (kind === 'decode' || kind === 'combine') current = count + 1
  else if (kind === 'save') current = steps.length
  steps.forEach((s, i) => {
    s.state = i < current ? 'done' : i === current ? 'doing' : 'todo'
  })
  const k = Number(phase.k) || 0
  const n = Number(phase.n) || 0
  if (kind === 'sample' && n > 0 && steps[current]) steps[current].detail = `${k}/${n} 步`
  return {
    steps,
    headline: friendlyComfyStage(video.stage, count),
    eta: etaText(video.etaSec, video.slow),
    percent: video.percent,
  }
}

/* ---------------------------------------------------------------- React hook */

export type GenerationStream = {
  state: GenState
  /** POST 一个 SSE 接口开始生成 */
  start: (path: string, body: unknown) => Promise<Outcome | null>
  /** 订阅一个后台任务的生成看板；返回 'absent' 时请继续按任务进度显示 */
  attach: (taskId: string) => Promise<Outcome | 'absent' | null>
  /** 停止：断开连接，已写好的部分留着（后台任务要另外调取消接口） */
  stop: () => void
  reset: (steps?: GenStep[]) => void
}

export function useGenerationStream(initialSteps: GenStep[] = []): GenerationStream {
  const [state, setState] = useState<GenState>(() => emptyGenState(initialSteps))
  const live = useRef<GenState>(state)
  const ctrl = useRef<AbortController | null>(null)
  const frame = useRef<number | null>(null)

  const commit = useCallback((patch: Partial<GenState>, immediate = false) => {
    live.current = { ...live.current, ...patch }
    const hasRaf = typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
    if (immediate || !hasRaf) {
      if (frame.current !== null) window.cancelAnimationFrame(frame.current)
      frame.current = null
      setState(live.current)
      return
    }
    /* 一帧最多刷新一次，长文本也顺滑 */
    if (frame.current === null) {
      frame.current = window.requestAnimationFrame(() => {
        frame.current = null
        setState(live.current)
      })
    }
  }, [])

  useEffect(() => () => {
    ctrl.current?.abort()
    if (frame.current !== null) window.cancelAnimationFrame(frame.current)
  }, [])

  const handlers = useCallback((): GenHandlers => ({
    onDelta: (text) => commit({ text: live.current.text + text, thinking: false }),
    onThinking: (thinking) => commit({ thinking }),
    onSteps: (steps) => commit({ steps }),
    onStep: (step) => commit({ steps: applyStep(live.current.steps, step) }),
    onItem: (item) => commit({ items: [...live.current.items, item] }),
    onAttempt: (label) => commit({ text: '', items: [], attemptLabel: label }),
    onSnapshot: (snap) => commit({
      ...snap,
      steps: snap.steps && snap.steps.length ? snap.steps : live.current.steps,
    }),
  }), [commit])

  const begin = useCallback(() => {
    ctrl.current?.abort()
    const c = new AbortController()
    ctrl.current = c
    const steps = live.current.steps.map((s) => ({ key: s.key, label: s.label, state: 'todo' as GenStepState }))
    commit({ ...emptyGenState(steps), status: 'running', startedAt: Date.now() }, true)
    return c
  }, [commit])

  const finish = useCallback((c: AbortController, out: Outcome | 'absent' | null, error?: unknown) => {
    if (ctrl.current !== c) return
    ctrl.current = null
    if (error !== undefined) {
      commit({ status: 'error', thinking: false, error: error instanceof Error ? error.message : '生成失败了，请重试' }, true)
    } else if (out && out !== 'absent') {
      commit({
        status: out.status,
        error: out.error,
        thinking: false,
        text: out.text || live.current.text,
        steps: out.status === 'done'
          ? live.current.steps.map((s) => (s.state === 'doing' || s.state === 'todo' ? { ...s, state: 'done' as GenStepState } : s))
          : live.current.steps,
      }, true)
    }
  }, [commit])

  const start = useCallback(async (path: string, body: unknown) => {
    const c = begin()
    try {
      const out = await streamPost(path, body, handlers(), c.signal)
      finish(c, out)
      return out
    } catch (error) {
      finish(c, null, error)
      return null
    }
  }, [begin, finish, handlers])

  const attach = useCallback(async (taskId: string) => {
    const c = begin()
    try {
      const out = await subscribeTaskLive(taskId, handlers(), c.signal)
      if (out === 'absent') {
        if (ctrl.current === c) ctrl.current = null
        commit({ status: 'idle' }, true)
      } else {
        finish(c, out)
      }
      return out
    } catch (error) {
      finish(c, null, error)
      return null
    }
  }, [begin, commit, finish, handlers])

  const stop = useCallback(() => {
    const c = ctrl.current
    if (!c) return
    ctrl.current = null
    c.abort()
    commit({ status: 'stopped', thinking: false }, true)
  }, [commit])

  const reset = useCallback((steps?: GenStep[]) => {
    ctrl.current?.abort()
    ctrl.current = null
    commit(emptyGenState(steps ?? initialSteps), true)
  }, [commit, initialSteps])

  return { state, start, attach, stop, reset }
}

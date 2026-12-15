/* 「帮我写故事」流式版（11-25 打磨 4：W3 / B6）。

   以前是同步 POST /projects/{id}/ideate：点「停止」只是前端不等了，模型照样写完、照样计费。
   现在优先走 POST /projects/{id}/ideate/stream（SSE，事件见后端 services/ideate_stream.py）：
   - 边写边显示，思考内容不显示（lib/generationStream 的 streamPost 已经滤掉 <think>）；
   - 停止 = 断开连接，后端随之取消对模型的请求，真的停下来；
   - 网络中途断了：已经写出来的内容保留，给中文提示和下一步；
   - 后端还没重启、没有这条接口（404「Not Found」/ 405）：退回原来的同步接口，行为和以前一样。
   本文件不碰页面状态，进度通过 IdeateLive 推给订阅者；页面切走再回来也能接着看（见 ComicWorkspace 的 ideateInflight）。
   - 登录过期（401）：streamPost 里和 api() 一样清掉登录、跳登录页（lib/generationStream 的 failResponse → lib/api 的
     notifyUnauthorized），这里照旧把 ApiError(401,「登录已失效，请重新登录」) 抛给调用方（打磨 5）。
   - 停止 / 中断时后端会把已写出的部分存进 config.story_draft_partial（打磨 5），下次打开项目用 storyPartialOf 读出来，
     「丢弃」调 discardStoryPartial。 */

import { ApiError, api as apiRequest, del } from '../../lib/api'
import { streamPost } from '../../lib/generationStream'

export type IdeateBody = { idea: string; model_str?: string }
export type IdeateStatus = 'running' | 'done' | 'stopped' | 'error'

export type IdeateSnapshot = {
  status: IdeateStatus
  /** 已经写出的正文（不含思考内容） */
  text: string
  /** 模型正在构思（内容不显示） */
  thinking: boolean
  error: string | null
  /** 是不是走的流式接口（false = 退回同步接口，只能等写完一次性出现） */
  streamed: boolean
  /** 上游重试时的说明：「网络不稳，正在重新写（第 1 次重试）」 */
  attemptLabel: string
}

export type IdeateOutcome = { status: Exclude<IdeateStatus, 'running'>; text: string; error: string | null; streamed: boolean }

export function emptyIdeateSnapshot(): IdeateSnapshot {
  return { status: 'running', text: '', thinking: false, error: null, streamed: true, attemptLabel: '' }
}

/** 一次写作的实时状态：可以多次订阅（页面切走再回来重新订阅），正文更新合并到约 60ms 一次 */
export class IdeateLive {
  snap: IdeateSnapshot = emptyIdeateSnapshot()
  private listeners = new Set<(snap: IdeateSnapshot) => void>()
  private timer: ReturnType<typeof setTimeout> | null = null

  subscribe(fn: (snap: IdeateSnapshot) => void): () => void {
    this.listeners.add(fn)
    fn(this.snap)
    return () => {
      this.listeners.delete(fn)
    }
  }

  update(patch: Partial<IdeateSnapshot>, immediate = false) {
    this.snap = { ...this.snap, ...patch }
    if (immediate) {
      if (this.timer !== null) clearTimeout(this.timer)
      this.timer = null
      this.notify()
      return
    }
    if (this.timer === null) {
      this.timer = setTimeout(() => {
        this.timer = null
        this.notify()
      }, 60)
    }
  }

  private notify() {
    const snap = this.snap
    this.listeners.forEach((fn) => {
      try {
        fn(snap)
      } catch {
        /* 订阅者出错不影响写作 */
      }
    })
  }
}

/** 后端存的「上次没写完的故事稿」（config.story_draft_partial） */
export type StoryPartial = {
  text: string
  status: 'stopped' | 'error'
  /** ISO 时间；老数据可能没有 */
  savedAt: string
  idea: string
}

/** 从项目 config 里读半截稿；没有 / 格式不对 / 正文为空返回 null */
export function storyPartialOf(config: Record<string, unknown> | null | undefined): StoryPartial | null {
  const raw = config?.story_draft_partial
  if (!raw || typeof raw !== 'object') return null
  const v = raw as Record<string, unknown>
  const text = typeof v.text === 'string' ? v.text.trim() : ''
  if (!text) return null
  return {
    text,
    status: v.status === 'error' ? 'error' : 'stopped',
    savedAt: typeof v.saved_at === 'string' ? v.saved_at : '',
    idea: typeof v.idea === 'string' ? v.idea : '',
  }
}

/** 「上次没写完的故事稿」下面那行说明：哪天几点停下的 */
export function storyPartialStage(partial: Pick<StoryPartial, 'savedAt' | 'status'>): string {
  const date = partial.savedAt ? new Date(partial.savedAt) : null
  const when = date && !Number.isNaN(date.getTime())
    ? date.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    : ''
  const how = partial.status === 'error' ? '中途断了' : '停下'
  return `${when ? `${when} ` : '上次'}${how}时自动存的，可以填进原文框接着改`
}

/** 丢弃后端存的半截稿。后端没重启（没有这条接口）时静默：那种情况下后端本来也不会存 */
export async function discardStoryPartial(projectId: string): Promise<void> {
  try {
    await del(`/projects/${projectId}/ideate/partial`)
  } catch (error) {
    if (error instanceof ApiError && (error.status === 404 || error.status === 405)) return
    throw error
  }
}

/** 最近一次发现后端没有 /ideate/stream 的时间：5 分钟内直接走同步接口，不每次都先试一遍 */
export const ideateStreamMissing = { at: 0 }
const MISSING_RETRY_MS = 5 * 60_000

/** 后端没这条路由（没重启）：404「Not Found」或 405。项目不存在的 404 是中文，不算 */
export function isMissingStreamRoute(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false
  if (error.status === 405) return true
  return error.status === 404 && /^not found$/i.test(String(error.message || '').trim())
}

/** 连接中途断开时的说法。界面（GenerationProgress）会在后面自己补「已写好的部分保留在上面」，这里不重复 */
export function brokenMessage(chars: number): string {
  return chars > 0
    ? `和后端的连接中途断了（已写出 ${chars} 字）`
    : '和后端的连接断了，故事还没开始写。请确认后端在运行、网络正常，再点一次「帮我写故事」。'
}

/** 没写完时弹的提示：原因 + 下一步 */
export function ideateErrorToast(out: Pick<IdeateOutcome, 'error' | 'text'>): string {
  const reason = (out.error || '写故事没有成功').replace(/[。.]$/, '')
  if (out.text) return `${reason}。已写出的部分保留在下面：可以点「填进原文框」接着改，或点「重试」重新写`
  return /帮我写故事|重试|再试/.test(reason) ? `${reason}。` : `${reason}。可以再点一次「帮我写故事」`
}

async function ideateSync(projectId: string, body: IdeateBody, live: IdeateLive, signal?: AbortSignal): Promise<IdeateOutcome> {
  live.update({ streamed: false }, true)
  try {
    const out = await apiRequest<{ text: string }>(`/projects/${projectId}/ideate`, { method: 'POST', body, signal })
    const text = String(out?.text || '')
    live.update({ status: 'done', text, thinking: false }, true)
    return { status: 'done', text, error: null, streamed: false }
  } catch (error) {
    if (signal?.aborted) {
      live.update({ status: 'stopped', thinking: false }, true)
      return { status: 'stopped', text: '', error: null, streamed: false }
    }
    throw error
  }
}

/** 写一次故事稿。
 *  - 成功 → status 'done'，text 是完整稿；
 *  - 用户停止（signal 中断）→ 'stopped'，text 是停止前写出的部分；
 *  - 写到一半失败 / 网络断了 → 'error'，error 是中文提示，text 是已写出的部分；
 *  - 还没开始写就失败（没配文本模型、后端连不上等）→ 抛错（ApiError 或带中文的 Error），调用方照旧弹提示。 */
export async function ideateStory(
  projectId: string,
  body: IdeateBody,
  opts: { signal?: AbortSignal; live?: IdeateLive } = {},
): Promise<IdeateOutcome> {
  const live = opts.live ?? new IdeateLive()
  const { signal } = opts
  if (Date.now() - ideateStreamMissing.at < MISSING_RETRY_MS) return ideateSync(projectId, body, live, signal)

  let acc = ''
  const finish = (out: IdeateOutcome): IdeateOutcome => {
    live.update({ status: out.status, text: out.text, error: out.error, thinking: false }, true)
    return out
  }
  try {
    const out = await streamPost(
      `/projects/${projectId}/ideate/stream`,
      body,
      {
        onDelta: (text) => {
          acc += text
          live.update({ text: acc, thinking: false })
        },
        onThinking: (thinking) => live.update({ thinking }),
        onAttempt: (label) => {
          acc = ''
          live.update({ text: '', attemptLabel: label }, true)
        },
      },
      signal,
    )
    if (out.status === 'done') {
      const text = (out.text || acc).trim()
      if (text) return finish({ status: 'done', text, error: null, streamed: true })
      return finish({ status: 'error', text: '', error: '模型这次没写出内容。可以再点一次「帮我写故事」，或换一个文本模型试试', streamed: true })
    }
    if (signal?.aborted) return finish({ status: 'stopped', text: acc, error: null, streamed: true })
    if (out.status === 'error') {
      const message = out.error || '写故事没有成功，可以再点一次「帮我写故事」'
      return finish({ status: 'error', text: acc, error: message, streamed: true })
    }
    /* 没收到 done / error 就结束了：连接中途断开 */
    return finish({ status: 'error', text: acc, error: brokenMessage(acc.length), streamed: true })
  } catch (error) {
    if (signal?.aborted) return finish({ status: 'stopped', text: acc, error: null, streamed: true })
    if (isMissingStreamRoute(error)) {
      ideateStreamMissing.at = Date.now()
      return ideateSync(projectId, body, live, signal)
    }
    if (acc) return finish({ status: 'error', text: acc, error: brokenMessage(acc.length), streamed: true })
    live.update({ status: 'error', thinking: false }, true)
    if (error instanceof ApiError) throw error
    throw new Error(brokenMessage(0))
  }
}

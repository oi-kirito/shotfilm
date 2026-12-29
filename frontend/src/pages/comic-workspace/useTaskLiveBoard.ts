/* 后台文本任务的「生成看板」订阅（q1125b）：GET /tasks/{id}/stream（SSE，只读，不花钱）。
   - 拆分镜：已写好的镜头逐条出现（items）；官方英文稿：正文边写边显示（text）；
   - 思考内容（<think>…</think>）不显示：generationStream 里已过滤，这里只拿「正在构思」信号；
   - 接口不存在（后端没重启，404 / 405）：1 分钟内不再试，live=false，调用方照旧按 stage / progress 轮询显示；
   - 任务还没开看板（排队中、或拆镜结束后进入写稿这类没有看板的阶段）：后端发 absent，6 秒后再订阅一次；
   - 收到 end（看板关了）但任务还在跑：2.5 秒后重新订阅（一键成片里拆完镜还会开写稿的新看板）；
   - 订阅出错：退避重试（3 → 6 → 12 → 24 → 30 秒），期间退回轮询显示。 */

import { useEffect, useMemo, useRef, useState } from 'react'
import { analysisPreview, subscribeTaskLive, taskStreamMissing, type GenItem, type GenStep } from '../../lib/generationStream'

export type TaskLiveBoard = {
  /** 收到过看板快照：true 时用下面这些内容；false 时调用方按任务自身的 stage / progress 显示 */
  live: boolean
  text: string
  thinking: boolean
  steps: GenStep[]
  items: GenItem[]
  attemptLabel: string
}

const EMPTY: TaskLiveBoard = { live: false, text: '', thinking: false, steps: [], items: [], attemptLabel: '' }
const MISSING_COOLDOWN_MS = 60_000
const ABSENT_RETRY_MS = 6_000
const END_RETRY_MS = 2_500

export function useTaskLiveBoard(taskId: string | null | undefined, enabled: boolean, analysis = false): TaskLiveBoard {
  const [current, setCurrent] = useState({ taskId, board: EMPTY })
  const liveRef = useRef<TaskLiveBoard>(EMPTY)

  useEffect(() => {
    if (!taskId || !enabled) {
      liveRef.current = EMPTY
      setCurrent({ taskId, board: EMPTY })
      return
    }
    let stopped = false
    let ctrl: AbortController | null = null
    let timer: number | null = null
    let frame: number | null = null
    let failures = 0

    /* 一帧最多刷新一次：长文本打字机效果也不卡 */
    const flush = () => {
      frame = null
      if (!stopped) setCurrent({ taskId, board: liveRef.current })
    }
    const commit = (patch: Partial<TaskLiveBoard>, immediate = false) => {
      liveRef.current = { ...liveRef.current, ...patch }
      if (immediate || typeof window.requestAnimationFrame !== 'function') {
        if (frame !== null) window.cancelAnimationFrame(frame)
        flush()
        return
      }
      if (frame === null) frame = window.requestAnimationFrame(flush)
    }
    const later = (ms: number) => {
      if (stopped) return
      timer = window.setTimeout(() => void run(), ms)
    }

    const run = async () => {
      timer = null
      if (stopped) return
      const cooldown = taskStreamMissing.at + MISSING_COOLDOWN_MS - Date.now()
      if (cooldown > 0) {
        later(cooldown)
        return
      }
      const c = new AbortController()
      ctrl = c
      try {
        const out = await subscribeTaskLive(taskId, {
          onSnapshot: (snap) => commit({
            live: true,
            text: snap.text ?? '',
            thinking: !!snap.thinking,
            steps: snap.steps ?? [],
            items: snap.items ?? [],
            attemptLabel: snap.attemptLabel ?? '',
          }, true),
          onDelta: (text) => commit({ live: true, text: liveRef.current.text + text, thinking: false }),
          onThinking: (thinking) => commit({ thinking }),
          onSteps: (steps) => commit({ steps }),
          onStep: () => undefined,
          onItem: (item) => commit({ items: [...liveRef.current.items, item] }),
          onAttempt: (label) => commit({ text: '', items: [], thinking: false, attemptLabel: label }),
        }, c.signal)
        if (stopped) return
        failures = 0
        if (out === 'absent') {
          /* 没有看板：退回轮询显示 */
          commit(EMPTY, true)
          later(Date.now() - taskStreamMissing.at < 5_000 ? MISSING_COOLDOWN_MS : ABSENT_RETRY_MS)
          return
        }
        /* end 或连接断开：任务多半还在跑（effect 还在就说明调用方认为它没结束），稍后重新订阅 */
        commit({ thinking: false }, true)
        // 剧本分析每个分块、每集都重新开看板，及时接上下一个快照。
        later(analysis ? 800 : END_RETRY_MS)
      } catch {
        if (stopped) return
        failures += 1
        commit(EMPTY, true)
        later(Math.min(30_000, 3_000 * 2 ** (failures - 1)))
      } finally {
        if (ctrl === c) ctrl = null
      }
    }

    void run()
    return () => {
      stopped = true
      ctrl?.abort()
      if (timer !== null) window.clearTimeout(timer)
      if (frame !== null) window.cancelAnimationFrame(frame)
      liveRef.current = EMPTY
    }
  }, [taskId, enabled, analysis])

  const board = current.taskId === taskId && enabled ? current.board : EMPTY
  return useMemo(() => {
    if (!analysis || !board.live) return board
    const phase = [...board.steps].reverse().find((step) => step.state !== 'todo' && step.state !== 'skipped')
    return { ...board, ...analysisPreview(board.text, phase?.key ?? '') }
  }, [analysis, board])
}

import type { Fragment, Task } from './types'

export function usesVideoStage(task: Task) {
  /* ComfyUI 图片任务有真实采样进度，显示百分比；视频类只显示阶段文字 */
  return (task.domain === 'comfyui' && task.payload?.expected_output_type !== 'image') || (task.domain === 'comic' &&
    ['auto_episode', 'render_episode', 'render_fragment'].includes(task.task_type) &&
    task.payload?.mode !== 'image')
}

export function videoTaskStage(stage: string | null | undefined) {
  const s = stage?.replace(/^(ComfyUI 出片中)[…\s]+\d+%$/, '$1')
  if (!s) return s
  /* 「视频已完成 0/4 镜；1 个片段生成中；第 1 段采样准备中」→「已出 0/4 镜 · 1 个片段生成中 · 第 1 段采样准备中」 */
  const m = /^视频已完成\s*(\d+)\/(\d+)\s*镜(.*)$/.exec(s)
  if (!m) return s
  const rest = m[3].split(/[；;]/).map((x) => x.trim()).filter(Boolean)
  return [`已出 ${m[1]}/${m[2]} 镜`, ...rest].join(' · ')
}

/** Generation progress is independent of subjective content approval. */
export function videoGenerationState(
  fragments: Fragment[], status?: string | null,
  { running = false, queued = false, failed = false, waitingForPrevious = false, waitingForPrompt = false, videoUrl = '' } = {},
) {
  if (failed && !running) return { text: '失败', tone: 'err' }
  if (running || status === 'rendering' || fragments.some((item) => item.status === 'rendering'))
    return { text: '生成中', tone: 'accent' }
  if (waitingForPrevious) return { text: '等前镜末帧', tone: 'warn' }
  // 重试排队时，片段和分镜仍可能保留上一次的失败状态。以当前批次的失败记录为准。
  if (!queued && (
    ['failed', 'failed_hard'].includes(status || '') ||
    fragments.some((item) => ['failed', 'failed_hard'].includes(item.status))
  )) return { text: '失败', tone: 'err' }
  if (status === 'ready' && videoUrl) return { text: '已完成', tone: 'ok' }
  if (waitingForPrompt) return { text: '等提示词', tone: 'warn' }
  if (queued) return { text: '排队中', tone: 'warn' }
  if (videoUrl || (fragments.length > 0 && fragments.every((item) => !!item.video_url)))
    return { text: '已完成', tone: 'ok' }
  return { text: '待生成', tone: 'warn' }
}

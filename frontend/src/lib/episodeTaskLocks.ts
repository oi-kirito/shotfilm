import { isTerminal } from './format'
import type { Clip, Task } from './types'

export function episodeTaskLocks(
  tasks: Pick<Task, 'status' | 'task_type' | 'payload' | 'result'>[],
  episodeId: string | null,
  clips: Pick<Clip, 'id' | 'source_segment_ids'>[],
) {
  const rendering = new Set<string>()
  const reserved = new Set<string>()
  const failedClips = new Set<string>()
  const blockedClips = new Set<string>()
  const prompts = new Set<string>()
  let structure = false
  let batch = false
  const allIds = clips.flatMap((clip) => clip.source_segment_ids)
  for (const task of tasks) {
    const payload = task.payload || {}
    const result = task.result || {}
    if (isTerminal(task.status) || !episodeId || payload.episode_id !== episodeId) continue
    if (task.task_type === 'generate_storyboard') structure = true
    if (task.task_type === 'auto_episode') {
      batch = true
      structure ||= !result.phase || ['storyboard', 'clips'].includes(String(result.phase))
      if (typeof result.prompt_active_id === 'string') prompts.add(result.prompt_active_id)
      const scope = Array.isArray(payload.fragment_ids) && payload.fragment_ids.length
        ? payload.fragment_ids : allIds
      scope.forEach((id) => reserved.add(String(id)))
    }
    if (task.task_type === 'generate_clip_prompt' && !payload.h3_preview_workflow) {
      const scope = Array.isArray(payload.clip_ids) && payload.clip_ids.length
        ? payload.clip_ids : clips.map((clip) => clip.id)
      /* 整集批量写提示词时，后端每写完一段就记进 result.done_ids。已写完的段不再锁：
         以前整批跑完前，第 1 段也一直显示加载圈、内容区空白（用户截图：片段 01 一直转圈）。 */
      const done = new Set(Array.isArray(result.done_ids) ? result.done_ids.map(String) : [])
      scope.forEach((id) => {
        if (!done.has(String(id))) prompts.add(String(id))
      })
    }
    if (!['render_fragment', 'render_episode', 'auto_episode'].includes(task.task_type)) continue
    const ids = Array.isArray(payload.fragment_ids) && payload.fragment_ids.length
      ? payload.fragment_ids.map(String)
      : typeof payload.fragment_id === 'string' ? [payload.fragment_id] : allIds
    if (task.task_type === 'render_episode' && !payload.render_parent_id &&
      !(Array.isArray(payload.fragment_ids) && payload.fragment_ids.length)) batch = true
    ids.forEach((id) => reserved.add(id))
    /* p12：「连续生成」往后带出来的段只记在 result.render_scope_ids（payload 里只有用户点的那几段）。
       也算排队范围：被带上的段在轮到之前显示「排队中」，不再像没任务一样显示「待生成 / 未出片」 */
    if (Array.isArray(result.render_scope_ids) && result.render_scope_ids.length) {
      result.render_scope_ids.forEach((id) => reserved.add(String(id)))
    } else if (payload.follow_chain === true && !payload.render_parent_id && ids.length > 1) {
      const picked = new Set(ids)
      const positions = clips.flatMap((clip, i) => clip.source_segment_ids.some(id => picked.has(id)) ? [i] : [])
      if (positions.length > 1) {
        for (const clip of clips.slice(positions[0] + 1, positions[positions.length - 1])) {
          clip.source_segment_ids.forEach(id => reserved.add(id))
        }
      }
    }
    // 整批结束前失败的片段仍要防重复提交，但不能再当成待出片。
    if (Array.isArray(result.video_failures)) {
      for (const failure of result.video_failures) {
        if (typeof failure?.clip_id === 'string') failedClips.add(failure.clip_id)
      }
    }
    if (Array.isArray(result.blocked_clip_ids)) result.blocked_clip_ids.forEach(id => blockedClips.add(String(id)))
    // 协调任务的范围是排队范围，不等于每一镜都在渲染。
    if (result.render_children) continue
    const current = clips.find((clip) => clip.id === result.clip_id)
    if (current) current.source_segment_ids.forEach((id) => rendering.add(id))
    else if (task.task_type !== 'auto_episode') ids.forEach((id) => rendering.add(id))
  }
  return { rendering, reserved, failedClips, blockedClips, prompts, structure, batch }
}

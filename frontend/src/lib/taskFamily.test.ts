import { describe, expect, it } from 'vitest'
import {
  DECODE_GUESS_SEC, episodeRenderPercent, episodeRenderProgressOf, etaText, foldChildTasks, liveLeafTask,
  noteSampleStep, parseSampleStep, sampleEtaSeconds, sampleEtaText, taskEtaSeconds, videoProgressOf,
} from './taskFamily'
import type { Task } from './types'

const task = (id: string, payload: Record<string, unknown> = {}, result: Record<string, unknown> | null = null) =>
  ({ id, domain: 'comic', task_type: 'render_fragment', status: 'awaiting_poll', payload, result }) as unknown as Task

describe('foldChildTasks', () => {
  it('单镜出片的父子孙三条只留父任务', () => {
    const parent = task('p', {}, { render_children: { clip1: 'c' } })
    const child = task('c', { render_parent_id: 'p' }, { comfy_child_task_id: 'g' })
    const comfy = task('g', { workflow_id: 'w' })
    expect(foldChildTasks([comfy, child, parent]).map((t) => t.id)).toEqual(['p'])
  })
  it('父任务不在列表里时子任务照常显示', () => {
    const child = task('c', { render_parent_id: 'p' }, { comfy_child_task_id: 'g' })
    const comfy = task('g')
    expect(foldChildTasks([child, comfy]).map((t) => t.id)).toEqual(['c'])
    expect(foldChildTasks([comfy]).map((t) => t.id)).toEqual(['g'])
  })
  it('没有关联的任务原样返回（同一个数组）', () => {
    const list = [task('a'), task('b')]
    expect(foldChildTasks(list)).toBe(list)
  })
  it('自己指向自己不会把自己藏掉', () => {
    expect(foldChildTasks([task('a', { render_parent_id: 'a' }), task('b')]).map((t) => t.id)).toEqual(['a', 'b'])
  })
})

describe('采样步数估算剩余时间（整条流程）', () => {
  it('解析「视频采样 k/N 步」「第 2 段采样 k/N 步」，别的文字返回 null', () => {
    expect(parseSampleStep('视频已完成 0/1 镜；1 个片段生成中；视频采样 3/5 步')).toEqual({ k: 3, n: 5, seg: 1 })
    expect(parseSampleStep('第 2 段采样 3/5 步')).toEqual({ k: 3, n: 5, seg: 2 })
    expect(parseSampleStep('视频已完成 0/1 镜')).toBeNull()
    expect(parseSampleStep('视频采样 6/5 步')).toBeNull()
  })
  it('第一次看到时没有依据；看完一整步后 = 本段剩余 + 解码', () => {
    const t0 = 1_000_000
    noteSampleStep('x', '视频采样 1/5 步', t0)
    expect(sampleEtaSeconds('x', t0)).toBeNull()
    noteSampleStep('x', '视频采样 2/5 步', t0 + 50_000) // 第 1 步看到时已经开始了，不算
    expect(sampleEtaSeconds('x', t0 + 50_000)).toBeNull()
    noteSampleStep('x', '视频采样 3/5 步', t0 + 170_000) // 第 2 步完整：120 秒
    expect(sampleEtaSeconds('x', t0 + 170_000)).toBe(360 + DECODE_GUESS_SEC) // 第 3、4、5 步 + 解码
    expect(sampleEtaSeconds('x', t0 + 230_000)).toBe(300 + DECODE_GUESS_SEC)
  })
  it('两段采样：第 1 段时把第 2 段也算进去，不只算当前段', () => {
    noteSampleStep('two', '第 1 段采样 1/4 步', 0, 2)
    noteSampleStep('two', '第 1 段采样 2/4 步', 20_000, 2)
    noteSampleStep('two', '第 1 段采样 3/4 步', 40_000, 2) // 每步 20 秒
    // 本段剩第 3、4 步 40 秒 + 第 2 段 4 步 80 秒 + 解码
    expect(sampleEtaSeconds('two', 40_000)).toBe(40 + 80 + DECODE_GUESS_SEC)
    // 进入第 2 段重新计时，第一次看到时没有依据
    noteSampleStep('two', '第 2 段采样 1/5 步', 70_000, 2)
    expect(sampleEtaSeconds('two', 70_000)).toBeNull()
  })
  it('步数回退（重试）重新计', () => {
    noteSampleStep('y', '视频采样 1/5 步', 0)
    noteSampleStep('y', '视频采样 2/5 步', 10_000)
    noteSampleStep('y', '视频采样 3/5 步', 20_000)
    noteSampleStep('y', '视频采样 1/5 步', 30_000)
    expect(sampleEtaSeconds('y', 30_000)).toBeNull()
  })
  it('文案', () => {
    expect(sampleEtaText(null)).toBe('')
    expect(sampleEtaText(20)).toBe('快完成了')
    expect(sampleEtaText(300)).toBe('预计还要约 5 分钟')
    expect(etaText(300, true)).toBe('比预计慢，请稍候')
  })
})

describe('片段卡 / 任务中心 / 铃铛用同一条 ComfyUI 任务的进度', () => {
  const t = (id: string, extra: Record<string, unknown>) =>
    ({ id, domain: 'comic', task_type: 'render_fragment', status: 'awaiting_poll', progress: 0, stage: '', payload: {}, result: {}, ...extra }) as unknown as Task
  const parent = t('p', { progress: 55, stage: '视频已完成 0/1 镜；1 个片段生成中；第 1 段采样 4/4 步', result: { render_children: { c1: 'c' } } })
  const child = t('c', { progress: 60, stage: '第 1 段采样 4/4 步', payload: { render_parent_id: 'p' }, result: { comfy_child_task_id: 'g' } })
  const comfy = t('g', {
    domain: 'comfyui', task_type: 'generate', progress: 73, stage: '第 2 段采样 3/5 步',
    result: { progress_phase: { kind: 'sample', index: 1, count: 2, k: 3, n: 5 }, progress_eta_sec: 150, progress_eta_at: 1 },
  })
  it('顺着父 → 子 → ComfyUI 找到最底下在跑的任务', () => {
    expect(liveLeafTask(parent, [parent, child, comfy]).id).toBe('g')
    expect(liveLeafTask(child, [parent, child, comfy]).id).toBe('g')
    expect(liveLeafTask(parent, [parent]).id).toBe('p')
  })
  it('三处拿到同一个进度、阶段和预计剩余，并按本页时间倒数', () => {
    const all = [parent, child, comfy]
    const a = videoProgressOf(parent, all, 5_000)
    const b = videoProgressOf(child, all, 5_000)
    expect(a).toEqual(b)
    expect(a?.percent).toBe(73)
    expect(a?.stage).toBe('第 2 段采样 3/5 步')
    expect(a?.etaSec).toBe(150)
    expect(taskEtaSeconds(parent, all, 35_000)).toBe(120)
  })
  it('后端还没按整条流程算（旧数据）时返回 null，照旧显示阶段', () => {
    const old = t('o', { domain: 'comfyui', progress: 90, stage: '视频采样 1/5 步' })
    expect(videoProgressOf(old, [old])).toBeNull()
  })
})

describe('整集出片父任务进度：已完成镜数 + 在出片段完成度加权（和后端 episode_render_progress 同一个算法）', () => {
  const t = (id: string, extra: Record<string, unknown>) =>
    ({ id, domain: 'comic', task_type: 'render_episode', status: 'awaiting_poll', progress: 0, stage: '', payload: {}, result: {}, ...extra }) as unknown as Task
  it('算法和后端一致', () => {
    expect(episodeRenderPercent(0, 8, [])).toBe(55)
    expect(episodeRenderPercent(4, 8, [])).toBe(75)
    expect(episodeRenderPercent(2, 8, [{ members: 2, fraction: 0.5 }])).toBe(70)
    expect(episodeRenderPercent(7, 8, [{ members: 1, fraction: 0.99 }])).toBe(94)
    expect(episodeRenderPercent(8, 8, [{ members: 1, fraction: 0.99 }])).toBe(95)
    expect(episodeRenderPercent(2, 8, [{ members: 2, fraction: 0.5 }], 80)).toBe(80) // 只升不降
    expect(episodeRenderPercent(0, 2, [{ members: 2, fraction: 0.42 }])).toBe(42) // 范围里只有这一段
  })
  const parent = t('p', {
    progress: 65, stage: '视频已完成 2/8 镜；2 个片段生成中',
    result: { phase: 'render', ready: 2, shots: 8, render_children: { a: 'c1', b: 'c2', z: 'done' }, render_child_progress: { c2: 0.3 } },
  })
  const c1 = t('c1', { progress: 55, payload: { render_parent_id: 'p', fragment_ids: ['f1', 'f2'] }, result: { comfy_child_task_id: 'g1' } })
  const g1 = t('g1', { domain: 'comfyui', task_type: 'generate', progress: 73, stage: '第 2 段采样 3/5 步', result: { progress_phase: { kind: 'sample' } } })
  const c2 = t('c2', { progress: 55, payload: { render_parent_id: 'p', fragment_ids: ['f3'] }, result: { comfy_child_task_id: 'g2' } })
  const finished = t('done', { status: 'succeeded', progress: 100, payload: { fragment_ids: ['f0'] } })
  it('父任务读 ComfyUI 子任务的最新进度，不等父任务下一次轮询；子任务不在列表里时用父任务记下的值', () => {
    const e = episodeRenderProgressOf(parent, [parent, c1, g1, c2, finished])
    // 55 + 40 × (2 + 2×0.73 + 1×0.3) / 8 = 55 + 18.8 → 73
    expect(e?.percent).toBe(73)
    expect(e?.active.map((x) => x.id)).toEqual(['c1', 'c2'])
    const v = videoProgressOf(parent, [parent, c1, g1, c2, finished])
    expect(v?.percent).toBe(73)
    expect(v?.stage).toBe('已完成 2/8 镜 · 当前片段 73% · 第 2 段采样 3/5 步')
    expect(v?.etaSec).toBeNull()
  })
  it('ComfyUI 已完成、片段在保存：按 0.99；Seedance 用 clip_progress', () => {
    const gDone = { ...g1, status: 'succeeded', progress: 100 } as Task
    expect(episodeRenderProgressOf(parent, [parent, c1, gDone, c2])?.percent).toBe(
      episodeRenderPercent(2, 8, [{ members: 2, fraction: 0.99 }, { members: 1, fraction: 0.3 }], 65),
    )
    const seed = t('c1', { payload: { fragment_ids: ['f1', 'f2'] }, result: { clip_progress: 50 } })
    expect(episodeRenderProgressOf(parent, [parent, seed])?.percent).toBe(
      episodeRenderPercent(2, 8, [{ members: 2, fraction: 0.5 }], 65),
    )
  })
  it('一键成片写提示词阶段、不是调度任务、子任务都不在列表里时返回 null', () => {
    const prompts = { ...parent, result: { ...(parent.result as object), phase: 'prompts' } } as Task
    expect(episodeRenderProgressOf(prompts, [prompts, c1, g1])).toBeNull()
    expect(episodeRenderProgressOf(c1, [c1, g1])).toBeNull()
    expect(episodeRenderProgressOf(parent, [parent])).toBeNull()
  })
  it('范围里只有一个片段：和片段卡同一个数', () => {
    const single = t('s', { progress: 40, result: { phase: 'render', ready: 0, shots: 2, render_children: { a: 'c1' } } })
    const v = videoProgressOf(single, [single, c1, g1])
    expect(v?.percent).toBe(73)
    expect(v?.stage).toBe('第 2 段采样 3/5 步')
    expect(videoProgressOf(c1, [single, c1, g1])?.percent).toBe(73)
  })
})

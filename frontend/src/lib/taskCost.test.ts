import { describe, expect, it } from 'vitest'
import { retryAllConfirmOf, retryConfirmOf, summarizeRetryCost, taskRetryCost } from './taskCost'

describe('taskRetryCost', () => {
  it('出图 / 出片 / 配音 / ComfyUI 算花钱', () => {
    expect(taskRetryCost({ domain: 'image', task_type: 'generate' })).toEqual({ costly: true, what: '出图模型' })
    expect(taskRetryCost({ domain: 'video', task_type: 'generate' }).costly).toBe(true)
    expect(taskRetryCost({ domain: 'audio', task_type: 'generate' }).what).toContain('TTS')
    expect(taskRetryCost({ domain: 'comfyui', task_type: 'generate' }).what).toBe('ComfyUI 云机')
    expect(taskRetryCost({ domain: 'comic', task_type: 'render_fragment' }).costly).toBe(true)
    expect(taskRetryCost({ domain: 'comic', task_type: 'render_episode' }).costly).toBe(true)
    expect(taskRetryCost({ domain: 'comic', task_type: 'auto_episode' }).costly).toBe(true)
    expect(taskRetryCost({ domain: 'comic', task_type: 'extract_assets' }).what).toBe('出图模型')
    expect(taskRetryCost({ domain: 'comic', task_type: 'synthesize_voice' }).costly).toBe(true)
  })

  it('文本整理、导出、本地处理不花钱', () => {
    for (const [domain, type] of [
      ['chat', 'generate'], ['comic', 'analyze_script'], ['comic', 'generate_storyboard'],
      ['comic', 'generate_clip_prompt'], ['comic', 'precompile_h3'], ['comic', 'export_episode'],
      ['comic', 'episode_export'], ['comic', 'junction_verify'], ['comic', 'character_check'],
      ['video', 'compose'],
    ]) {
      expect(taskRetryCost({ domain, task_type: type })).toEqual({ costly: false, what: '' })
    }
  })

  it('未知类型一律要确认', () => {
    expect(taskRetryCost({ domain: 'canvas', task_type: 'run' })).toEqual({ costly: true, what: '模型或云机' })
    expect(taskRetryCost({})).toEqual({ costly: true, what: '模型或云机' })
    expect(taskRetryCost(null).costly).toBe(true)
    expect(taskRetryCost({ domain: 'image', task_type: 'upscale' }).what).toBe('出图模型')
  })

  it('domain 对不上时按 task_type 认，大小写和空格不影响', () => {
    expect(taskRetryCost({ domain: 'legacy', task_type: 'render_fragment' }).costly).toBe(true)
    expect(taskRetryCost({ domain: 'legacy', task_type: 'export_episode' }).costly).toBe(false)
    expect(taskRetryCost({ domain: ' Image ', task_type: 'GENERATE' }).costly).toBe(true)
  })
})

describe('确认框文案', () => {
  it('花钱的单条重试给确认框，不花钱的返回 null', () => {
    const c = retryConfirmOf({ domain: 'image', task_type: 'generate' }, '出图')
    expect(c?.title).toBe('重试「出图」？')
    expect(c?.body).toBe('重试会再次调用出图模型，可能产生费用，确定吗？')
    expect(retryConfirmOf({ domain: 'comic', task_type: 'analyze_script' })).toBeNull()
    expect(retryConfirmOf({ domain: 'x', task_type: 'y' })?.title).toBe('重试这个任务？')
  })

  it('全部重试写明其中几个花钱', () => {
    const list = [
      { domain: 'image', task_type: 'generate' },
      { domain: 'comic', task_type: 'render_fragment' },
      { domain: 'image', task_type: 'generate' },
      { domain: 'comic', task_type: 'analyze_script' },
    ]
    expect(summarizeRetryCost(list)).toEqual({ total: 4, costly: 3, whats: ['出图模型', '出片（视频模型或 ComfyUI 云机）'] })
    const c = retryAllConfirmOf(list)
    expect(c.title).toBe('全部重试（4）？')
    expect(c.body).toContain('其中 3 个会再次调用出图模型、出片')
    expect(c.body).toContain('另外 1 个不花钱')
    expect(retryAllConfirmOf([{ domain: 'chat', task_type: 'generate' }]).body).toContain('都不会调用付费模型')
  })
})

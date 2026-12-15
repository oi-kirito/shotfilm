import { describe, expect, it } from 'vitest'
import { videoGenerationState } from './videoGenerationState'
import type { Fragment } from './types'

const fragment = (status: string, video_url: string | null = null) => ({ status, video_url }) as Fragment

describe('workbench generation state', () => {
  it('does not confuse a first frame or a partial render with a complete video', () => {
    expect(videoGenerationState([{ ...fragment('ready'), first_frame_url: '/frame.png' }]).text).toBe('待生成')
    expect(videoGenerationState([fragment('ready', '/one.mp4'), fragment('pending')]).text).toBe('待生成')
  })

  it('distinguishes queued work from rendering, including rerenders of existing media', () => {
    expect(videoGenerationState([], 'pending', { queued: true }).text).toBe('排队中')
    expect(videoGenerationState([], 'rendering', { videoUrl: '/old.mp4' }).text).toBe('生成中')
    expect(videoGenerationState([], 'ready', { running: true, queued: true }).text).toBe('生成中')
  })

  it('shows failures even when an old video remains available', () => {
    expect(videoGenerationState([], 'failed_hard', { videoUrl: '/old.mp4' }).text).toBe('失败')
  })

  it('distinguishes a live batch failure from an old failure waiting for retry', () => {
    expect(videoGenerationState([fragment('rendering')], 'pending', { queued: true, failed: true }).text).toBe('失败')
    expect(videoGenerationState([fragment('failed')], 'failed_hard', { queued: true }).text).toBe('排队中')
    expect(videoGenerationState([fragment('failed')], 'failed', { queued: true, running: true }).text).toBe('生成中')
  })

  it('keeps completed clips visible during the rest of the episode queue', () => {
    expect(videoGenerationState([], 'ready', { queued: true, videoUrl: '/new.mp4' }).text).toBe('已完成')
  })

  it('does not add a content-review or stale state to completed outputs', () => {
    expect(videoGenerationState([], 'ready', { videoUrl: '/new.mp4' }).text).toBe('已完成')
    expect(videoGenerationState([], 'stale', { videoUrl: '/old.mp4' }).text).toBe('已完成')
    expect(videoGenerationState([fragment('ready', '/one.mp4')]).text).toBe('已完成')
  })
})

import { describe, expect, it, vi } from 'vitest'
import { exportWithReview } from './episodeExport'
import { post } from './api'
import { clipOutputReady, clipReviewLabel } from './comicQuality'
import type { Clip, Fragment } from './types'

vi.mock('./api', () => ({ post: vi.fn() }))

describe('export review confirmation', () => {
  it('canceling does not concatenate or download anything', async () => {
    vi.mocked(post).mockReset().mockResolvedValueOnce({
      requires_confirmation: true, warning: '尚待复核',
      issues: [{ index: 3, reason: '缺少完整成片' }],
    })
    const confirm = vi.fn().mockResolvedValue(false)
    expect(await exportWithReview('/export', ['c'], confirm)).toBeNull()
    expect(post).toHaveBeenCalledTimes(1)
    expect(confirm.mock.calls[0][0].body).toContain('片段 3')
  })

  it('explicit preview consent is sent only after confirmation', async () => {
    vi.mocked(post).mockReset()
      .mockResolvedValueOnce({ requires_confirmation: true, issues: [] })
      .mockResolvedValueOnce({ url: '/preview.mp4' })
    const confirm = vi.fn().mockResolvedValue(true)
    await exportWithReview('/export', ['c'], confirm)
    expect(post).toHaveBeenLastCalledWith('/export', { clip_ids: ['c'], allow_preview: true })
  })

  it('clean export does not ask for preview consent', async () => {
    vi.mocked(post).mockReset()
      .mockResolvedValueOnce({ requires_confirmation: false, issues: [] })
      .mockResolvedValueOnce({ url: '/complete.mp4' })
    const confirm = vi.fn()
    await exportWithReview('/export', [], confirm)
    expect(confirm).not.toHaveBeenCalled()
    expect(post).toHaveBeenLastCalledWith('/export', { clip_ids: [], allow_preview: false })
  })
})

it('generated media without a review is not labeled accepted', () => {
  expect(clipReviewLabel({ video_url: '/v.mp4' } as Clip, [])).toBe('待复核')
  expect(clipReviewLabel({
    video_url: '/v.mp4', quality_review: { status: 'passed' },
  } as Clip, [])).toBe('已验收')
  expect(clipReviewLabel(undefined, [
    { video_url: '/v.mp4', quality_review: { status: 'pending_review' } } as Fragment,
  ])).toBe('待复核')
})

it('completion includes single-fragment renders but excludes stale or partial outputs', () => {
  const ready = { video_url: '/v.mp4', status: 'ready' } as Fragment
  expect(clipOutputReady({ video_status: 'ready', video_url: null } as Clip, [ready])).toBe(true)
  expect(clipOutputReady({ video_status: 'stale', video_url: '/old.mp4' } as Clip, [ready])).toBe(false)
  expect(clipOutputReady(undefined, [ready, { video_url: null } as Fragment])).toBe(false)
})

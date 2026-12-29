import { describe, expect, it } from 'vitest'
import type { Clip, Task } from '../../lib/types'
import { clipFailureHints } from './useClipFailureHints'

const clips = [
  { id: 'c1', source_segment_ids: ['f1', 'f2'] },
  { id: 'c2', source_segment_ids: ['f3'] },
] as Clip[]
const task = (payload: Task['payload'], result: Task['result'] = null) => ({
  task_type: 'render_episode', status: 'failed', error: '整批中断', payload, result,
}) as Task

describe('per-clip failure details', () => {
  it('uses the last failed attempt per actual clip, including clips added after submission', () => {
    const batch = task({ fragment_ids: ['f1'] }, {
      video_failures: [
        { clip_id: 'c2', error: '旧回执' },
        { clip_id: 'c2', error: '镜头时长超限' },
        { clip_id: 'c3', error: '另一段' },
      ],
    })
    const hints = clipFailureHints(clips, 'ep', [batch], [task({ clip_id: 'c2' })])
    expect([...hints]).toEqual([['c2', { reason: '镜头时长超限', nextStep: '' }]])
  })
  it('uses the failure for the current prompt before a previous task, but prefers a live failure', () => {
    const failed = [{ ...clips[0], render_failure: { kind: 'generation', reason: '该版本失败' } }]
    const old = task({ fragment_id: 'f1' })
    expect(clipFailureHints(failed, 'ep', [], [old]).get('c1')?.reason).toBe('该版本失败')
    const live = task({}, { video_failures: [{ clip_id: 'c1', error: '新尝试失败' }] })
    expect(clipFailureHints(failed, 'ep', [live], [old]).get('c1')?.reason).toBe('新尝试失败')
  })
  it('keeps one clip with several shots and gives the pending submission guidance priority', () => {
    const legacy = task({ fragment_ids: ['f1', 'f2'] }, {
      failure: { reason: '回执未收到', next_step: '直接重试' }, video_submission_pending: true,
    })
    const hint = clipFailureHints(clips, 'ep', [], [legacy]).get('c1')
    expect(hint?.reason).toBe('回执未收到')
    expect(hint?.nextStep).toContain('避免重复提交')
  })
  it('keeps receipt uncertainty alongside the saved cause, but ignores older uncertainty after a newer failure', () => {
    const failed = [{ ...clips[0], render_failure: { kind: 'generation', reason: '本版等待回执' } }]
    const pending = task({ fragment_id: 'f1' }, { video_submission_pending: 'old' })
    const newer = task({ fragment_id: 'f1' }, { failure: { reason: '新任务超时' } })
    expect(clipFailureHints(failed, 'ep', [], [pending]).get('c1')).toMatchObject({
      reason: '本版等待回执', pending: true, nextStep: expect.stringContaining('核对'),
    })
    expect(clipFailureHints(failed, 'ep', [], [newer, pending]).get('c1')?.pending).toBeFalsy()
  })
  it('ignores unrelated and ambiguous failures instead of assigning the batch reason to all shots', () => {
    const recent = [
      task({ clip_id: 'c1', episode_id: 'other' }), task({ clip_id: 'c1', mode: 'image' }),
      task({ fragment_ids: ['f1', 'f3'] }), task({ clip_id: 'c1' }, { render_children: { c2: 'task' } }),
      { ...task({ clip_id: 'c1' }), task_type: 'generate_asset' },
    ]
    expect(clipFailureHints(clips, 'ep', [task({ clip_id: 'c1' })], recent).size).toBe(0)
  })
})

import { expect, it } from 'vitest'
import type { Task } from './types'
import { chainClipId, chainStopReason, taskShot } from './taskShot'

const shots = {
  c17: { index: 17, title: '呈上证物' },
  f17: { index: 17, title: '呈上证物' },
  f18: { index: 18, title: '堂前对质' },
}
const task = (overrides: Partial<Task> = {}) => ({
  domain: 'comic', task_type: 'render_episode', payload: {}, result: {}, stage: null,
  ...overrides,
} as Task)

it('uses result identity or fragment scope rather than mistaking a UUID for a shot number', () => {
  expect(taskShot(task({ result: { clip_id: 'c17' } }), shots)).toEqual(shots.c17)
  expect(taskShot(task({ payload: { fragment_ids: ['f18'] } }), shots)).toEqual(shots.f18)
  expect(taskShot(task({ payload: { fragment_ids: ['unknown-uuid'] } }), shots)).toBeNull()
})

it('targets the stopped or waiting clip, and keeps a future stop hidden while the current video renders', () => {
  const payload = { fragment_ids: ['f17'], follow_chain: true }
  const result = { render_children: { c17: 'job' }, chain_next_clip_id: 'f18', chain_stop: '片段 18 提示词已过期' }
  const current = task({ payload, result, status: 'running' })
  expect(chainClipId(current)).toBe('')
  expect(chainStopReason(current)).toBe('')
  const ended = task({ payload, result, status: 'succeeded' })
  expect(taskShot(ended, shots)).toEqual(shots.f18)
  expect(chainStopReason(ended)).toBe(result.chain_stop)
  expect(chainClipId(task({ payload, result: { ...result, chain_wait_index: 18 }, status: 'pending' }))).toBe('f18')
  expect(chainClipId(task({ payload, result, status: 'canceled' }))).toBe('')
})

it('locates the earliest failed clip of a legacy continuous batch, without redirecting individual renders', () => {
  const result = { video_failures: [{ clip_id: 'c7', clip_index: 7 }, { clip_id: 'c2', clip_index: 2 }] }
  expect(chainClipId(task({ status: 'failed', payload: { follow_chain: true }, result }))).toBe('c2')
  expect(chainClipId(task({ status: 'failed', payload: { follow_chain: false }, result }))).toBe('')
})

it('keeps the whole-episode coordinator distinct from individual shot workers', () => {
  expect(taskShot(task({ task_type: 'auto_episode', result: { clip_id: 'c17' } }), shots)).toBeNull()
  expect(taskShot(task({
    payload: { fragment_ids: ['f17', 'f18'] },
    result: { render_children: { c17: 'child' } },
  }), shots)).toBeNull()
})

it('can identify an existing render from its stage while metadata is still loading', () => {
  expect(taskShot(task({ stage: '片段 18 渲染中（已完成 15/34）' }), {}))
    .toEqual({ index: 18, title: '' })
})

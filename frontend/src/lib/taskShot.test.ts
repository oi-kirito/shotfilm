import { expect, it } from 'vitest'
import type { Task } from './types'
import { taskShot } from './taskShot'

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

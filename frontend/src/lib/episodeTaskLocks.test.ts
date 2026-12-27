import { expect, it } from 'vitest'
import { episodeTaskLocks } from './episodeTaskLocks'

const clips = [
  { id: 'c1', source_segment_ids: ['f1'] },
  { id: 'c2', source_segment_ids: ['f2'] },
]
const task = (task_type: string, payload: Record<string, unknown>, result: Record<string, unknown> = {}) =>
  ({ task_type, payload: { episode_id: 'e1', ...payload }, result, status: 'awaiting_poll' })

it('a single render does not lock an unrelated shot or whole-episode continuation', () => {
  const locks = episodeTaskLocks([
    task('render_episode', { fragment_ids: ['f1'] }, { render_children: { c1: 'child' } }),
    task('render_episode', { fragment_ids: ['f1'], render_parent_id: 'parent' }, { clip_id: 'c1' }),
  ], 'e1', clips)
  expect([...locks.rendering]).toEqual(['f1'])
  expect([...locks.reserved]).toEqual(['f1'])
  expect(locks.prompts.size).toBe(0)
  expect(locks.batch).toBe(false)
  expect(locks.structure).toBe(false)
})

it('reserves the ordered gap before the first poll without pretending it is rendering', () => {
  const three = [...clips, { id: 'c3', source_segment_ids: ['f3'] }]
  const payload = { fragment_ids: ['f3', 'f1'], follow_chain: true }
  const pending = episodeTaskLocks([task('render_fragment', payload)], 'e1', three)
  expect(pending.reserved.has('f2')).toBe(true)
  expect(pending.rendering.has('f2')).toBe(false)
  const independent = episodeTaskLocks([task('render_fragment', { ...payload, follow_chain: false })], 'e1', three)
  expect(independent.reserved.has('f2')).toBe(false)
})

it('separates queued shots from rendering shots while preventing duplicate batch submission', () => {
  const locks = episodeTaskLocks([
    task('auto_episode', {}, { phase: 'render', render_children: { c1: 'child' } }),
    task('render_episode', { fragment_ids: ['f1'], render_parent_id: 'parent' }, { clip_id: 'c1' }),
  ], 'e1', clips)
  expect([...locks.rendering]).toEqual(['f1'])
  expect([...locks.reserved]).toEqual(['f1', 'f2'])
  expect(locks.batch).toBe(true)
  expect(locks.structure).toBe(false)
})

it('scopes prompt and structural locks to their episode, ignoring finished tasks', () => {
  const locks = episodeTaskLocks([
    task('generate_clip_prompt', { episode_id: 'e2' }),
    task('generate_storyboard', { episode_id: 'e2' }),
    { ...task('render_episode', { fragment_ids: ['f2'] }), status: 'succeeded' },
    task('generate_clip_prompt', { clip_ids: ['c1'] }),
  ], 'e1', clips)
  expect([...locks.prompts]).toEqual(['c1'])
  expect(locks.rendering.size).toBe(0)
  expect(locks.structure).toBe(false)
})

it('treats an empty render scope as a whole-episode reservation', () => {
  const locks = episodeTaskLocks([
    task('render_episode', { fragment_ids: [] }),
  ], 'e1', clips)
  expect(locks.batch).toBe(true)
  expect([...locks.reserved]).toEqual(['f1', 'f2'])
})

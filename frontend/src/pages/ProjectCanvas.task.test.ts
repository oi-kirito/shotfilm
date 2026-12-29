// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { matchesNodeTask, readNodeTask, rememberNodeTask } from './ProjectCanvas.task'

const key = 'sf_canvas_task:user:project'
const task = { nodeId: 'asset:shop', taskId: 'task_2-image' }

afterEach(() => {
  vi.restoreAllMocks()
  sessionStorage.clear()
})

it('retains only the two identifiers and ignores invalid task paths', () => {
  const submitted = { ...task, prompt: 'evening', token: 'secret' }
  rememberNodeTask(key, submitted)
  expect(JSON.parse(sessionStorage.getItem(key)!)).toEqual(task)
  expect(readNodeTask(key)).toEqual(task)
  expect(readNodeTask('sf_canvas_task:other:project')).toBeNull()
  rememberNodeTask(key, { ...task, taskId: '../tasks?limit=10' })
  expect(readNodeTask(key)).toBeNull()
  rememberNodeTask(key, null)
  expect(sessionStorage.getItem(key)).toBeNull()
})

it('does not interrupt an active task if the browser disables session storage', () => {
  const blocked = () => { throw new DOMException('Storage disabled') }
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(blocked)
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(blocked)
  expect(() => rememberNodeTask(key, task)).not.toThrow()
  expect(readNodeTask(key)).toBeNull()
})

it('binds a shared asset only to its source project and a single-asset job', () => {
  const data = { project_asset_id: 'shop', asset_project_id: 'source' }
  const matches = (project_id: string, asset_ids: string[]) => matchesNodeTask({
    domain: 'comic', task_type: 'extract_assets', payload: { project_id, asset_ids },
  }, 'current', data)
  expect(matches('source', ['shop'])).toBe(true)
  expect(matches('current', ['shop'])).toBe(false)
  expect(matches('source', ['shop', 'station'])).toBe(false)
})

it('never treats whole episodes, downstream chains or unrelated clips as one requested video', () => {
  const data = { workspace_id: 'take', workspace_episode_id: 'episode', workspace_fragment_ids: ['one', 'two'] }
  const payload = { project_id: 'current', episode_id: 'episode', mode: 'video', follow_chain: false, fragment_ids: ['one', 'two'] }
  const matches = (patch: Record<string, unknown>, taskType = 'render_episode') => matchesNodeTask({
    domain: 'comic', task_type: taskType, payload: { ...payload, ...patch },
  }, 'current', data)
  expect(matches({})).toBe(true)
  expect(matches({ reset: true }, 'render_fragment')).toBe(true)
  expect(matches({ reset: true, render_parent_id: 'batch' }, 'render_fragment')).toBe(false)
  expect(matches({ reset: true, follow_chain: true }, 'render_fragment')).toBe(false)
  expect(matches({ reset: true, fragment_ids: ['one', 'other'] }, 'render_fragment')).toBe(false)
  expect(matches({ reset: false }, 'render_fragment')).toBe(false)
  expect(matches({ reset: true }, 'render_episode')).toBe(false)
  expect(matches({ reset: false })).toBe(true)
  expect(matches({ follow_chain: true })).toBe(false)
  expect(matches({ follow_chain: undefined })).toBe(false)
  expect(matches({ fragment_ids: [] })).toBe(false)
  expect(matches({ fragment_ids: ['one'] })).toBe(false)
  expect(matches({ episode_id: 'elsewhere' })).toBe(false)
  expect(matches({ mode: 'frame' })).toBe(false)
})

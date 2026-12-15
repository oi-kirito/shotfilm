import { beforeEach, expect, it, vi } from 'vitest'
import { get, patch } from './api'
import { saveWorkspacePrompts, type WorkspacePromptBaseline } from './workspaceCanvasEdit'

vi.mock('./api', () => ({ get: vi.fn(), patch: vi.fn() }))
const node = (prompt: string) => ({
  data: { workspace_id: 'c1', workspace_source: 'clip', prompt, source_prompt: 'old' },
})
beforeEach(() => vi.clearAllMocks())

it('writes the exact inline draft with optimistic version checking', async () => {
  vi.mocked(get).mockResolvedValue({ clip: { prompt: 'old', version: 3 } })
  const acknowledged = new Map<string, WorkspacePromptBaseline>()
  await saveWorkspacePrompts('p1', [node('@[沈砚](asset:a1)\n过肩反打')], acknowledged)
  expect(patch).toHaveBeenCalledWith('/projects/p1/clips/c1', {
    prompt: '@[沈砚](asset:a1)\n过肩反打', expected_version: 3,
  })
  expect(acknowledged.get('c1')?.prompt).toBe('@[沈砚](asset:a1)\n过肩反打')
})

it('does not save unchanged nodes or duplicate acknowledged drafts', async () => {
  const acknowledged = new Map([['c1', { prompt: 'new', canonical: 'new' }]])
  await saveWorkspacePrompts('p1', [node('new')], acknowledged)
  expect(get).not.toHaveBeenCalled()
  expect(patch).not.toHaveBeenCalled()
})

it('keeps the draft and blocks generation when the workbench has a newer edit', async () => {
  vi.mocked(get).mockResolvedValue({ clip: { prompt: 'external', version: 4 } })
  const acknowledged = new Map([['c1', { prompt: 'old', canonical: 'old' }]])
  await expect(saveWorkspacePrompts('p1', [node('draft')], acknowledged)).rejects.toThrow('草稿未覆盖')
  expect(patch).not.toHaveBeenCalled()
  expect(acknowledged.get('c1')?.prompt).toBe('old')
})

it('keeps the baseline after failed saves so retry still writes the draft', async () => {
  vi.mocked(get).mockResolvedValue({ clip: { prompt: 'old', version: 3 } })
  vi.mocked(patch).mockRejectedValueOnce(new Error('offline'))
  const acknowledged = new Map([['c1', { prompt: 'old', canonical: 'old' }]])
  await expect(saveWorkspacePrompts('p1', [node('draft')], acknowledged)).rejects.toThrow('offline')
  expect(acknowledged.get('c1')?.prompt).toBe('old')
})

it('also saves legacy shots through their canonical endpoint', async () => {
  await saveWorkspacePrompts('p1', [{
    data: { workspace_id: 'f1', workspace_episode_id: 'e1', workspace_source: 'fragment', source_prompt: 'old', prompt: 'new' },
  }], new Map())
  expect(patch).toHaveBeenCalledWith('/projects/p1/episodes/e1/fragments/f1', {
    video_prompt: 'new', expected_prompt: 'old',
  })
})

it('does not write a legacy fallback prompt until the user edits it', async () => {
  const acknowledged = new Map([['c1', { prompt: 'shot fallback', canonical: '' }]])
  await saveWorkspacePrompts('p1', [node('shot fallback')], acknowledged)
  expect(patch).not.toHaveBeenCalled()
  vi.mocked(get).mockResolvedValue({ clip: { prompt: '', version: 1 } })
  await saveWorkspacePrompts('p1', [node('edited fallback')], acknowledged)
  expect(patch).toHaveBeenCalledWith('/projects/p1/clips/c1', { prompt: 'edited fallback', expected_version: 1 })
})

// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'
import { get, post } from '../lib/api'
import { AskProvider, ToastProvider } from '../lib/store'
import TaskBell from './TaskBell'

vi.mock('../lib/api', async (original) => ({
  ...(await original<typeof import('../lib/api')>()), get: vi.fn(), post: vi.fn(),
}))

afterEach(() => { cleanup(); vi.clearAllMocks(); localStorage.clear() })

async function openBell({ preview = false, batch = false } = {}) {
  const failed = { id: 'old', domain: 'comic', task_type: 'generate_clip_prompt', status: 'failed',
    created_at: new Date().toISOString(), payload: { h3_preview_workflow: preview } }
  const accepted = { ...failed, id: 'new', status: 'pending' }
  const rows = batch ? [failed, { ...failed, id: 'other', task_type: 'compose' }] : [failed]
  const feed = { tasks: [], byId: {}, active: [], loading: false, reload: vi.fn(), cancel: vi.fn() }
  vi.mocked(get).mockImplementation(async path => path === '/tasks/old/prompt-retry'
    ? { episode_index: 1, items: [{ id: 'a', index: 1, version: 3 }, { id: 'b', index: 2, version: 1, edited: true }] }
    : { items: path === '/tasks' ? rows : [] })
  vi.mocked(post).mockResolvedValue({ task: accepted })
  render(<MemoryRouter><ToastProvider><AskProvider><TaskBell feed={feed} /></AskProvider></ToastProvider></MemoryRouter>)
  fireEvent.click(screen.getByRole('button'))
  fireEvent.click(await screen.findByRole('button', { name: batch ? '全部重试（2）' : '重试' }))
  return { feed, accepted }
}

it('keeps the bell open while reviewing prompt versions and after dismissing the portal', async () => {
  const { feed, accepted } = await openBell()
  fireEvent.pointerDown(await screen.findByRole('button', { name: '重试 1 段' }))
  expect(screen.getByRole('dialog', { name: '任务中心' })).toBeTruthy()
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(screen.queryByRole('dialog', { name: '重试提示词' })).toBeNull()
  expect(post).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: '重试' }))
  fireEvent.click(await screen.findByRole('button', { name: '重试 1 段' }))
  await waitFor(() => expect(feed.reload).toHaveBeenCalledWith(accepted))
  expect(post).toHaveBeenCalledExactlyOnceWith('/tasks/old/prompt-retry', { prompt_versions: { a: 3 }, instruction: '' })
  expect(screen.getByRole('tab', { name: /进行中/ }).getAttribute('aria-selected')).toBe('true')
  expect(screen.queryByRole('dialog', { name: '重试提示词' })).toBeNull()
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('keeps a preview workflow on the original retry endpoint', async () => {
  await openBell({ preview: true })
  await waitFor(() => expect(post).toHaveBeenCalledExactlyOnceWith('/tasks/old/retry', {}))
  expect(screen.queryByRole('dialog', { name: '重试提示词' })).toBeNull()
})

it('keeps batch retry on the shared confirmation and original endpoints', async () => {
  await openBell({ batch: true })
  const confirm = screen.getByRole('dialog', { name: /全部重试/ })
  fireEvent.click(within(confirm).getByRole('button', { name: '全部重试（2）' }))
  await waitFor(() => expect(post).toHaveBeenCalledTimes(2))
  expect(post).toHaveBeenCalledWith('/tasks/old/retry', {})
  expect(post).toHaveBeenCalledWith('/tasks/other/retry', {})
})

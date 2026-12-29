// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'
import { api, get, post } from '../lib/api'
import { AskProvider, ToastProvider } from '../lib/store'
import { useTaskFeedPolling } from '../lib/useTasks'
import Tasks from './Tasks'

vi.mock('../lib/api', async (original) => ({
  ...(await original<typeof import('../lib/api')>()), api: vi.fn(), get: vi.fn(), post: vi.fn(),
}))
vi.mock('../lib/libraryProjects', () => ({ loadLibraryProjects: async () => [] }))
vi.mock('../lib/modelLabels', () => ({ loadModelLabels: async () => new Map(), prettyModel: () => '' }))

afterEach(() => { cleanup(); vi.clearAllMocks(); localStorage.clear(); sessionStorage.clear() })

function PollingTasks() {
  return <Tasks feed={useTaskFeedPolling(true)} />
}

it('shows an accepted retry and prevents resubmission while the active list is slow', async () => {
  const failed = { id: 'first', domain: 'comic', task_type: 'compose', status: 'failed', error: '处理失败' }
  vi.mocked(get).mockImplementation(async path => ({ total: 1, items: path === '/tasks' ? [failed] : [] }))
  vi.mocked(api).mockReturnValue(new Promise(() => {}))
  vi.mocked(post).mockResolvedValueOnce({ task: { ...failed, id: 'retry', status: 'pending', error: null } })
  render(<MemoryRouter initialEntries={['/tasks?status=failed']}><ToastProvider><AskProvider><PollingTasks /></AskProvider></ToastProvider></MemoryRouter>)
  fireEvent.click(await screen.findByRole('button', { name: '重试' }))
  await screen.findByText('已重试 · 排队中')
  const retry = screen.getByRole('button', { name: '再试一次' })
  expect(retry.hasAttribute('disabled')).toBe(true)
  fireEvent.click(retry)
  expect(post).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('tab', { name: /进行中/ }))
  expect(screen.getByRole('button', { name: '取消任务' })).toBeTruthy()
})

it('reviews unfinished comic prompts before retry and keeps edited drafts out by default', async () => {
  const failed = { id: 'first', domain: 'comic', task_type: 'generate_clip_prompt', status: 'failed',
    payload: { instruction: '保留台词', h3_preview_workflow: false }, error: '处理失败' }
  const path = '/tasks/first/prompt-retry'
  vi.mocked(get).mockImplementation(async url => url === path ? {
    episode_index: 2, completed: 1, removed: 0, items: [
      { id: 'a', index: 1, version: 4, edited: true },
      { id: 'b', index: 2, version: 3, edited: false },
    ],
  } : { total: 1, items: url === '/tasks' ? [failed] : [] })
  vi.mocked(api).mockReturnValue(new Promise(() => {}))
  vi.mocked(post).mockResolvedValueOnce({ task: { ...failed, id: 'new', status: 'pending', error: null } })
  render(<MemoryRouter initialEntries={['/tasks?status=failed']}><ToastProvider><AskProvider><PollingTasks /></AskProvider></ToastProvider></MemoryRouter>)
  fireEvent.click(await screen.findByRole('button', { name: '重试' }))
  const review = within(await screen.findByRole('dialog'))
  await review.findByText('手改稿默认保留')
  expect(post).not.toHaveBeenCalled()
  fireEvent.click(review.getByRole('button', { name: '取消' }))
  expect(post).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: '重试' }))
  fireEvent.click(await screen.findByRole('button', { name: '重试 1 段' }))
  await screen.findByText('已重试 · 排队中')
  expect(post).toHaveBeenCalledExactlyOnceWith(path, { prompt_versions: { b: 3 }, instruction: '保留台词' })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByRole('button', { name: '再试一次' }).hasAttribute('disabled')).toBe(true)
})

it.each([['comic', true], ['other', false]] as const)('keeps the ordinary retry for %s with preview %s', async (domain, preview) => {
  const failed = { id: 'other', domain, task_type: 'generate_clip_prompt', status: 'failed', payload: { h3_preview_workflow: preview } }
  vi.mocked(get).mockImplementation(async path => ({ total: 1, items: path === '/tasks' ? [failed] : [] }))
  vi.mocked(api).mockReturnValue(new Promise(() => {}))
  vi.mocked(post).mockResolvedValueOnce({ task: { ...failed, id: 'new', status: 'pending' } })
  render(<MemoryRouter initialEntries={['/tasks?status=failed']}><ToastProvider><AskProvider><PollingTasks /></AskProvider></ToastProvider></MemoryRouter>)
  fireEvent.click(await screen.findByRole('button', { name: '重试' }))
  await screen.findByText('已重试 · 排队中')
  expect(post).toHaveBeenCalledExactlyOnceWith('/tasks/other/retry')
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('shows each accepted task before a batch retry finishes', async () => {
  const row = { id: 'a', domain: 'comic', task_type: 'compose', status: 'canceled' }
  vi.mocked(get).mockImplementation(async path => ({ total: 2, items: path === '/tasks' ? [row, { ...row, id: 'b' }] : [] }))
  vi.mocked(api).mockReturnValue(new Promise(() => {}))
  vi.mocked(post).mockResolvedValueOnce({ task: { ...row, id: 'new', status: 'pending' } }).mockReturnValueOnce(new Promise(() => {}))
  render(<MemoryRouter><ToastProvider><AskProvider><PollingTasks /></AskProvider></ToastProvider></MemoryRouter>)
  fireEvent.click(await screen.findByRole('button', { name: '全部重试（2）' }))
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '全部重试（2）' }))
  expect(await screen.findByRole('button', { name: '取消任务' })).toBeTruthy()
  expect(post).toHaveBeenCalledTimes(2)
  expect(api).toHaveBeenCalledTimes(1)
})

it.each(['all', 'active'])('keeps live tasks actionable on %s when history fails', async status => {
  vi.mocked(get).mockImplementation(async path => {
    if (path === '/tasks') throw new Error('网络错误')
    return { items: [] }
  })
  vi.mocked(api).mockResolvedValue({ items: [{ id: 'live', domain: 'comic', task_type: 'compose', status: 'running', progress: 33 }] })
  render(<MemoryRouter initialEntries={['/tasks?status=' + status]}><ToastProvider><AskProvider><PollingTasks /></AskProvider></ToastProvider></MemoryRouter>)
  await screen.findByText(/连接中断，正在自动重连/)
  expect(await screen.findByRole('button', { name: '取消任务' })).toBeTruthy()
  fireEvent.click(screen.getByTitle('立即刷新任务列表'))
  expect(api).toHaveBeenCalledTimes(2)
})

it('can paginate a new filter while the previous page request is still pending', async () => {
  let finishOld!: (value: unknown) => void
  const oldPage = new Promise((resolve) => { finishOld = resolve })
  const row = { id: 'ok', domain: 'comic', task_type: 'compose', status: 'succeeded' }
  vi.mocked(get).mockImplementation(async (path, params) => {
    if (path !== '/tasks') return { items: [] }
    if (params?.offset && !params.status) return oldPage
    return { total: 2, items: [{ ...row, id: params?.offset ? 'next' : 'ok' }] }
  })
  const feed = { tasks: [], byId: {}, active: [], loading: false, reload: vi.fn(), cancel: vi.fn() }
  render(<MemoryRouter><ToastProvider><AskProvider><Tasks feed={feed} /></AskProvider></ToastProvider></MemoryRouter>)
  fireEvent.click(await screen.findByRole('button', { name: /加载更多/ }))
  fireEvent.click(screen.getByRole('tab', { name: '已完成' }))
  fireEvent.click(await screen.findByRole('button', { name: /加载更多/ }))
  expect(get).toHaveBeenCalledWith('/tasks', expect.objectContaining({ offset: 1, status: 'succeeded' }))
  await act(async () => finishOld({ total: 9, items: [] }))
  expect(screen.queryByRole('button', { name: /加载更多/ })).toBeNull()
})

it('refreshes the current filter when an earlier retry finishes', async () => {
  let finish!: (value: unknown) => void
  vi.mocked(post).mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
  const failed = { id: 'first', domain: 'comic', task_type: 'compose', status: 'failed', error: '处理失败' }
  const filters: unknown[] = []
  vi.mocked(get).mockImplementation(async (path, params) => {
    if (path !== '/tasks') return { items: [] }
    filters.push(params?.status)
    return { total: 1, items: params?.status === 'succeeded' ? [{ ...failed, id: 'second', status: 'succeeded' }] : [failed] }
  })
  const feed = { tasks: [], byId: {}, active: [], loading: false, reload: vi.fn(), cancel: vi.fn() }
  render(<MemoryRouter><ToastProvider><AskProvider><Tasks feed={feed} /></AskProvider></ToastProvider></MemoryRouter>)
  fireEvent.click(await screen.findByRole('button', { name: '重试' }))
  expect(post).toHaveBeenCalledWith('/tasks/first/retry')
  fireEvent.click(screen.getByRole('tab', { name: '已完成' }))
  await screen.findByText('合成成片')
  filters.length = 0
  await act(async () => finish({ task: { id: 'retry' } }))
  expect(filters).toContain('succeeded')
  expect(filters).not.toContain(undefined)
})

it('keeps successful records out of the failed list while loading and after a request error', async () => {
  let rejectRequest!: (reason: Error) => void
  const failedPage = new Promise((_, reject) => { rejectRequest = reject })
  vi.mocked(get).mockImplementation(async (path, params) => {
    if (path !== '/tasks') return { items: [] }
    if (params?.status === 'failed') return failedPage
    return { total: 1, items: [{ id: 'ok', domain: 'comic', task_type: 'compose', status: 'succeeded', stage: '成片已生成' }] }
  })
  const feed = { tasks: [], byId: {}, active: [], loading: false, reload: vi.fn(), cancel: vi.fn() }
  render(<MemoryRouter><ToastProvider><AskProvider><Tasks feed={feed} /></AskProvider></ToastProvider></MemoryRouter>)
  await screen.findByText('合成成片')
  fireEvent.click(screen.getByRole('tab', { name: '失败' }))
  expect(screen.queryByText('合成成片')).toBeNull()
  expect(screen.queryByText('没有失败的任务')).toBeNull()
  await act(async () => rejectRequest(new Error('网络错误')))
  expect(screen.getByText('任务记录读取失败')).toBeTruthy()
})

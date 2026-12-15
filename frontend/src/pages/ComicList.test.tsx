// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'
import { get, patch, post } from '../lib/api'
import { AskProvider, ToastProvider } from '../lib/store'
import ComicList from './ComicList'

vi.mock('../lib/api', async (original) => ({
  ...(await original<typeof import('../lib/api')>()), get: vi.fn(), patch: vi.fn(), post: vi.fn(),
}))

afterEach(() => {
  cleanup()
  sessionStorage.clear()
  localStorage.clear()
  vi.resetAllMocks()
})

function renderHome() {
  const feed = { tasks: [], active: [], byId: {}, loading: false, cancel: vi.fn(), reload: vi.fn() }
  return render(<MemoryRouter><ToastProvider><AskProvider><ComicList feed={feed} /></AskProvider></ToastProvider></MemoryRouter>)
}

it('keeps the archive queue bounded and shows progress on the action in use', async () => {
  const projects = ['甲', '乙', '丙', '丁'].map((title, i) => ({ id: String(i), title, status: 'active' }))
  vi.mocked(get).mockImplementation(async (path) => ({ items: path === '/projects' ? projects : [] }))
  const replies: (() => void)[] = []
  vi.mocked(patch).mockImplementation(() => new Promise(resolve => replies.push(() => resolve({}))))
  renderHome()
  fireEvent.click(await screen.findByRole('button', { name: '批量管理' }))
  fireEvent.click(screen.getByRole('button', { name: '全选' }))
  fireEvent.click(screen.getByRole('button', { name: '归档' }))
  expect(replies).toHaveLength(3)
  expect(screen.getByRole('button', { name: '开始创作' })).toBeTruthy()
  await act(async () => replies[1]())
  expect(replies).toHaveLength(4)
  expect(screen.getByText('归档中 1 / 4').getAttribute('role')).toBe('status')
  await act(async () => { replies.forEach(reply => reply()) })
  expect(vi.mocked(get).mock.calls.filter(([path]) => path === '/projects')).toHaveLength(1)
  expect(screen.getByRole('button', { name: '已归档 4' })).toBeTruthy()
})

it.each(['ai', 'upload'])('keeps newer %s edits when a slow create finishes', async (tab) => {
  vi.mocked(get).mockResolvedValue({ items: [] })
  let finish!: () => void
  vi.mocked(post).mockImplementation(() => new Promise(resolve => { finish = () => resolve({ project: { id: 'new' } }) }))
  renderHome()
  if (tab === 'upload') {
    fireEvent.click(screen.getByRole('tab', { name: '上传剧本' }))
    fireEvent.click(screen.getByRole('button', { name: '改为粘贴文本' }))
  }
  const input = screen.getByPlaceholderText(tab === 'upload' ? /把剧本正文粘贴/ : /写下人物/)
  fireEvent.change(input, { target: { value: '提交的故事' } })
  fireEvent.click(screen.getByRole('button', { name: tab === 'upload' ? '导入剧本' : '开始创作' }))
  fireEvent.change(input, { target: { value: '刚改的故事' } })
  await act(async () => finish())
  expect(sessionStorage.getItem(tab === 'upload' ? 'sh.homeUpload' : 'sh.homeDraft')).toContain('刚改的故事')
})

it('retries only projects whose archive request failed', async () => {
  const projects = ['甲', '乙'].map((title, i) => ({ id: String(i), title, status: 'active' }))
  vi.mocked(get).mockImplementation(async (path) => ({ items: path === '/projects' ? projects : [] }))
  vi.mocked(patch).mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({})
  renderHome()
  await screen.findByRole('link', { name: '甲' })
  fireEvent.click(screen.getByRole('button', { name: '批量管理' }))
  fireEvent.click(screen.getByRole('button', { name: '全选' }))
  fireEvent.click(screen.getByRole('button', { name: '归档' }))
  await waitFor(() => expect(screen.queryByRole('checkbox', { name: '甲' })).toBeNull())
  expect(screen.getByRole('checkbox', { name: '乙' }).getAttribute('aria-checked')).toBe('true')
  fireEvent.click(screen.getByRole('button', { name: '归档' }))
  expect(vi.mocked(patch).mock.calls.map(([path]) => path)).toEqual(['/projects/0', '/projects/1', '/projects/1'])
})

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

it.each(['ai', 'upload'])('uses the chosen aspect ratio when creating a project from %s', async tab => {
  vi.mocked(get).mockResolvedValue({ items: [] })
  vi.mocked(post).mockResolvedValue({ project: { id: 'new' } })
  localStorage.setItem('sh.homePrefs', JSON.stringify({ ratio: 'invalid' }))
  renderHome()
  fireEvent.click(screen.getByTitle(/新项目画幅.*16:9/))
  fireEvent.click(screen.getByRole('option', { name: /9:16/ }))
  if (tab === 'upload') {
    fireEvent.click(screen.getByRole('tab', { name: '上传剧本' }))
    fireEvent.click(screen.getByRole('button', { name: '改为粘贴文本' }))
  }
  fireEvent.change(screen.getByPlaceholderText(tab === 'upload' ? /把剧本正文粘贴/ : /写下人物/), { target: { value: '少年去渡口送信' } })
  await act(async () => fireEvent.click(screen.getByRole('button', { name: tab === 'upload' ? '导入剧本' : '开始创作' })))
  expect(post).toHaveBeenCalledWith('/projects', expect.objectContaining({
    config: expect.objectContaining({ aspect_ratio: '9:16', source: tab }),
  }))
  expect(JSON.parse(localStorage.getItem('sh.homePrefs')!).ratio).toBe('9:16')
})

it('shows real missing counts separately from outdated prompts', async () => {
  const project = { id: 'a', title: '渡口', status: 'active', comic_card: {
    asset_total: 4, asset_ready: 1, asset_image_missing: 1, clip_prompt_missing: 3, clip_prompt_stale: 2,
  } }
  vi.mocked(get).mockImplementation(async path => ({ items: path === '/projects' ? [project] : [] }))
  renderHome()
  const warning = await screen.findByRole('button', { name: '1 个素材没有图' })
  expect(warning.title).toContain('1 个片段没写提示词、2 个片段提示词已过期')
})

it('keeps project search usable after a partial page failure and retries the missing results', async () => {
  const row = { id: 'a', title: '渡口', status: 'active' }
  let calls = 0
  vi.mocked(get).mockImplementation(async (path, params) => {
    if (path !== '/projects') return { items: [] }
    if (!params?.offset) return { items: [row], total: 2 }
    if (!calls++) throw new Error('offline')
    return { items: [{ ...row, id: 'b', title: '夜航' }], total: 2 }
  })
  renderHome()
  await screen.findByRole('link', { name: '渡口' })
  fireEvent.change(screen.getByRole('textbox', { name: '搜索项目名称' }), { target: { value: '夜航' } })
  fireEvent.click(screen.getByRole('button', { name: '重新加载' }))
  expect(await screen.findByRole('link', { name: '夜航' })).toBeTruthy()
  expect(screen.queryByText(/暂时只读到/)).toBeNull()
})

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

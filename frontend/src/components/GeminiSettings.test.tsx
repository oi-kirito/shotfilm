// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { post } from '../lib/api'
import GeminiSettings from './GeminiSettings'

vi.mock('../lib/api', () => ({ post: vi.fn() }))
const api = vi.mocked(post)
const initial = { state: 'idle', connected: false, limit: 5, running: 0, queued: 0, browser: 'Chrome' }
const props = {
  connected: false, defaults: { text: '', image: '' }, onDefault: vi.fn(), onChanged: vi.fn(),
}

afterEach(() => {
  cleanup()
  vi.resetAllMocks()
})

it('shows a separate browser login and saves a limit of ten without changing either model', async () => {
  api.mockResolvedValueOnce(initial).mockResolvedValueOnce({ ...initial, limit: 10 })
    .mockResolvedValueOnce({ ...initial, limit: 10, state: 'login' })
  render(<GeminiSettings {...props} />)
  expect((await screen.findByLabelText('5 路')).getAttribute('aria-pressed')).toBe('true')
  expect(screen.getByText(/专用的 Chrome/)).toBeTruthy()
  fireEvent.click(screen.getByLabelText('10 路'))
  await waitFor(() => expect(screen.getByLabelText('10 路').getAttribute('aria-pressed')).toBe('true'))
  expect(api).toHaveBeenLastCalledWith('/models/desktop-gemini', { action: 'status', limit: 10 })
  fireEvent.click(screen.getByText('登录 Gemini'))
  expect(await screen.findByText('等待登录')).toBeTruthy()
  expect((screen.getByText('登录 Gemini') as HTMLButtonElement).disabled).toBe(true)
  expect(props.onDefault).not.toHaveBeenCalled()
})

it('syncs a verified account and allows a deliberate change of the image default only', async () => {
  api.mockResolvedValueOnce({ ...initial, state: 'connected', connected: true, running: 3, queued: 2 })
  render(<GeminiSettings {...props} defaults={{ text: 'gemini-desktop:gemini-web', image: '' }} />)
  expect(await screen.findByText('当前默认')).toBeTruthy()
  expect(props.onChanged).toHaveBeenCalledOnce()
  expect(screen.getByText(/运行中 3.*排队中 2/)).toBeTruthy()
  expect((screen.getByText('管理账号') as HTMLButtonElement).disabled).toBe(true)
  fireEvent.click(screen.getByText('设为默认生图'))
  expect(props.onDefault).toHaveBeenCalledWith('image', 'gemini-desktop:gemini-web-image')
})

it('retains the previous value on a failed save and lets the user retry', async () => {
  api.mockResolvedValueOnce(initial).mockRejectedValueOnce(new Error('暂时无法保存'))
    .mockResolvedValueOnce({ ...initial, limit: 8 })
  render(<GeminiSettings {...props} />)
  fireEvent.click(await screen.findByLabelText('8 路'))
  expect((await screen.findByRole('alert')).textContent).toContain('暂时无法保存')
  expect(screen.getByLabelText('5 路').getAttribute('aria-pressed')).toBe('true')
  fireEvent.click(screen.getByLabelText('8 路'))
  await waitFor(() => expect(screen.getByLabelText('8 路').getAttribute('aria-pressed')).toBe('true'))
  expect(screen.queryByRole('alert')).toBeNull()
})

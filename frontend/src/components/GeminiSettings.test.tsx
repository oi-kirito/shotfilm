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
  vi.unstubAllGlobals()
  vi.resetAllMocks()
})

it('rechecks a saved session after restart instead of showing connected for an idle browser', async () => {
  api.mockResolvedValueOnce({ ...initial, connected: true })
    .mockResolvedValueOnce({ ...initial, state: 'signed_out' })
  render(<GeminiSettings {...props} connected />)
  await waitFor(() => expect(api).toHaveBeenCalledWith('/models/desktop-gemini', { action: 'check' }))
  expect(screen.queryByText('已连接')).toBeNull()
  expect(props.onChanged).toHaveBeenCalledOnce()
  expect((screen.getByText('设为默认文本') as HTMLButtonElement).disabled).toBe(true)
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
  expect(await screen.findByText('等待关闭登录窗口')).toBeTruthy()
  expect(screen.queryByText('检查连接')).toBeNull()
  expect(document.querySelector('.sh-set-spin')).toBeNull()
  expect(props.onDefault).not.toHaveBeenCalled()
})

it('asks to close the login window only on click, then shows real verification progress', async () => {
  const close = vi.fn().mockResolvedValue(true)
  vi.stubGlobal('shotfilmDesktop', { closeGeminiLoginWindow: close })
  api.mockResolvedValueOnce({ ...initial, state: 'login' })
    .mockResolvedValueOnce({ ...initial, state: 'checking' })
  render(<GeminiSettings {...props} />)
  const finish = await screen.findByRole('button', { name: '已登录，关闭窗口并检查' })
  expect(close).not.toHaveBeenCalled()
  fireEvent.click(finish)
  expect(await screen.findByText('正在检查')).toBeTruthy()
  expect(close).toHaveBeenCalledOnce()
  expect(screen.queryByText('已连接')).toBeNull()
  expect(api).toHaveBeenLastCalledWith('/models/desktop-gemini', { action: 'status', limit: undefined })
})

it('keeps polling for manual close when the dedicated window cannot be closed', async () => {
  vi.stubGlobal('shotfilmDesktop', { closeGeminiLoginWindow: vi.fn().mockResolvedValue(false) })
  api.mockResolvedValueOnce({ ...initial, state: 'login' })
    .mockResolvedValueOnce({ ...initial, state: 'login' })
    .mockResolvedValueOnce({ ...initial, state: 'connected', connected: true })
  render(<GeminiSettings {...props} />)
  fireEvent.click(await screen.findByText('已登录，关闭窗口并检查'))
  expect(await screen.findByText(/请手动关闭/)).toBeTruthy()
  expect(await screen.findByText('已连接', {}, { timeout: 3000 })).toBeTruthy()
  expect(props.onChanged).toHaveBeenCalledOnce()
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

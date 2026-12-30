// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import { get, post } from '../lib/api'
import { AskProvider, AuthProvider, ToastProvider } from '../lib/store'
import GeminiLink from './GeminiLink'

vi.mock('../lib/api', async original => ({ ...await original<typeof import('../lib/api')>(), get: vi.fn(), post: vi.fn() }))
const status = vi.mocked(get)
const submit = vi.mocked(post)
const unpaired = { paired: false, online: false, connected: false, codex_connected: false }
const paired = { paired: true, online: true, connected: true, codex_connected: false }
const code = 'ABCDEFGHIJKLMNOP'
const account = 'me@example.org'
const permission = { account, online: true, paired: true, gemini_enabled: true, codex_enabled: false }
const desktopPair = { ...paired, accounts: [permission] }

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.resetAllMocks()
})

it('launches the desktop only from a click on the official website and keeps a manual fallback', async () => {
  const assign = vi.fn()
  vi.stubGlobal('location', { origin: 'https://mj.kiritoai.cn', assign })
  status.mockResolvedValue(unpaired)
  submit.mockResolvedValue({ code, expires_in: 180 })
  render(<GeminiLink desktop={false} />)
  await screen.findByText('未配对')
  expect(assign).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('连接本机'))
  await waitFor(() => expect(assign).toHaveBeenCalledWith('shotfilm-link://connect/' + code))
  expect(screen.queryByDisplayValue(code)).toBeNull()
  fireEvent.click(screen.getByText('手动配对'))
  expect(screen.getByDisplayValue(code)).toBeTruthy()
  expect(submit).toHaveBeenCalledOnce()
})

it('opens desktop settings and inspects a code from the system protocol, without granting access', async () => {
  let deliver: (code: string) => void
  const stop = vi.fn()
  vi.stubGlobal('shotfilmDesktop', { getLocalSession: vi.fn(), onModelLink: (fn: typeof deliver) => { deliver = fn; return stop } })
  const { SettingsModalHost } = await import('./SettingsModal')
  status.mockImplementation(async path => {
    if (path === '/auth/me') return { user: { is_admin: true } }
    if (path === '/models/gemini-link/status') return { ...unpaired, connected: true }
    return { items: [], models: [] }
  })
  submit.mockResolvedValue({ account })
  const view = render(<MemoryRouter>
    <AuthProvider><ToastProvider><AskProvider><SettingsModalHost /></AskProvider></ToastProvider></AuthProvider>
  </MemoryRouter>)
  await act(async () => deliver('not a pairing code'))
  expect(screen.queryByRole('dialog')).toBeNull()
  await act(async () => deliver(code))
  expect(await screen.findByText(account)).toBeTruthy()
  expect(screen.getByText('确认授权')).toBeTruthy()
  expect(submit).toHaveBeenCalledOnce()
  expect(submit).toHaveBeenCalledWith('/models/gemini-link/inspect', { code })
  view.unmount()
  expect(stop).toHaveBeenCalledOnce()
})

it('does not replace a paired account when a protocol request arrives', async () => {
  status.mockResolvedValue(desktopPair)
  submit.mockRejectedValueOnce(new Error('此账号已配对'))
  render(<GeminiLink desktop incomingCode={code} />)
  await screen.findByText(/已配对/)
  expect(submit).toHaveBeenCalledOnce()
  expect(submit).toHaveBeenCalledWith('/models/gemini-link/inspect', { code })
  expect(screen.queryByText('确认授权')).toBeNull()
})

it('keeps the protocol code out of the manual form while the desktop checks the account', async () => {
  status.mockResolvedValue(unpaired)
  submit.mockImplementationOnce(() => new Promise(() => {}))
  render(<GeminiLink desktop incomingCode={code} />)
  await waitFor(() => expect(submit).toHaveBeenCalledOnce())
  expect(screen.queryByDisplayValue(code)).toBeNull()
  expect(screen.getByText(/正在核对/)).toBeTruthy()
})

it('adds a second website account by explicit consent, then removes it without replacing the first', async () => {
  const second = 'second@example.org'
  const both = { ...desktopPair, accounts: [permission, { ...permission, account: second }] }
  status.mockResolvedValue(desktopPair)
  submit.mockResolvedValueOnce({ account: second }).mockResolvedValueOnce(both).mockResolvedValueOnce(desktopPair)
  render(<GeminiLink desktop incomingCode={code} />)
  await screen.findByText(second)
  expect(submit).toHaveBeenCalledOnce()
  fireEvent.click(screen.getByText('确认授权'))
  const other = within(await screen.findByRole('group', { name: second }))
  expect(screen.getByRole('group', { name: account })).toBeTruthy()
  fireEvent.click(other.getByText('断开连接'))
  expect(submit).toHaveBeenCalledTimes(2)
  fireEvent.click(other.getByText('确认断开'))
  await waitFor(() => expect(screen.queryByRole('group', { name: second })).toBeNull())
  expect(submit).toHaveBeenLastCalledWith('/models/gemini-link/disconnect', { account: second })
  expect(screen.getByRole('group', { name: account })).toBeTruthy()
})

it('creates a personal code only on request, copies it and notifies model pickers on pairing', async () => {
  const assign = vi.fn()
  vi.stubGlobal('location', { origin: 'https://other.invalid', assign })
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  status.mockResolvedValue(unpaired)
  submit.mockResolvedValue({ code, expires_in: 180 })
  const changed = vi.fn()
  window.addEventListener('shuo:refresh-models', changed, { once: true })
  render(<GeminiLink desktop={false} />)
  await screen.findByText('未配对')
  expect(submit).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: '连接桌面模型' }))
  expect(await screen.findByDisplayValue(code)).toBeTruthy()
  expect(submit).toHaveBeenCalledWith('/models/gemini-link/code')
  expect(assign).not.toHaveBeenCalled()
  expect(screen.getByText(/3:00/)).toBeTruthy()
  fireEvent.click(screen.getByText('复制配对码'))
  expect(writeText).toHaveBeenCalledWith(code)
  expect(changed).not.toHaveBeenCalled()
  status.mockResolvedValue(paired)
  fireEvent.focus(window)
  expect(await screen.findByText('已连接')).toBeTruthy()
  expect(screen.queryByDisplayValue(code)).toBeNull()
  expect(changed).toHaveBeenCalledOnce()
})

it('clears an expired code and lets the user create a fresh one', async () => {
  vi.useFakeTimers()
  status.mockResolvedValue(unpaired)
  submit.mockResolvedValue({ code, expires_in: 3 })
  render(<GeminiLink desktop={false} />)
  await act(async () => {})
  await act(async () => { fireEvent.click(screen.getByText('连接桌面模型')) })
  expect(screen.getByDisplayValue(code)).toBeTruthy()
  await act(async () => { await vi.advanceTimersByTimeAsync(3500) })
  expect(screen.queryByDisplayValue(code)).toBeNull()
  expect(screen.getByText('重新获取')).toBeTruthy()
})

it('checks the account first and only authorizes the confirmed code on desktop', async () => {
  status.mockResolvedValue({ ...unpaired, connected: true })
  submit.mockResolvedValueOnce({ account }).mockResolvedValueOnce(desktopPair)
  render(<GeminiLink desktop />)
  await screen.findByText('未配对')
  fireEvent.click(screen.getByText('连接网页版'))
  const input = screen.getByLabelText('网页版配对码')
  fireEvent.change(input, { target: { value: 'abcd efgh ijkl mnop' } })
  fireEvent.click(screen.getByText('核对账号'))
  expect(await screen.findByText(account)).toBeTruthy()
  expect(submit).toHaveBeenCalledOnce()
  expect(submit).toHaveBeenCalledWith('/models/gemini-link/inspect', { code })
  expect((screen.getByLabelText('授权 Codex') as HTMLInputElement).checked).toBe(false)
  fireEvent.click(screen.getByText('确认授权'))
  await screen.findByText('已连接')
  expect(submit).toHaveBeenLastCalledWith('/models/gemini-link/pair', { code, gemini_enabled: true, codex_enabled: false })
  expect(screen.queryByDisplayValue(code)).toBeNull()
})

it('supports Codex alone and lets the desktop owner change permissions without re-pairing', async () => {
  const ready = { ...unpaired, connected: true, codex_connected: true }
  const scope = { ...permission, gemini_enabled: false, codex_enabled: true }
  const codexOnly = { ...paired, codex_connected: true, accounts: [scope] }
  status.mockResolvedValue(ready)
  submit.mockResolvedValueOnce({ account }).mockResolvedValueOnce(codexOnly)
    .mockResolvedValueOnce({ ...codexOnly, accounts: [{ ...scope, gemini_enabled: true }] })
  render(<GeminiLink desktop />)
  await screen.findByText('未配对')
  fireEvent.click(screen.getByText('连接网页版'))
  fireEvent.change(screen.getByLabelText('网页版配对码'), { target: { value: code } })
  fireEvent.click(screen.getByText('核对账号'))
  await screen.findByText(account)
  fireEvent.click(screen.getByLabelText('授权 Gemini'))
  expect((screen.getByText('确认授权') as HTMLButtonElement).disabled).toBe(true)
  fireEvent.click(screen.getByLabelText('授权 Codex'))
  fireEvent.click(screen.getByText('确认授权'))
  await screen.findByText('已连接')
  expect(submit).toHaveBeenLastCalledWith('/models/gemini-link/pair', { code, gemini_enabled: false, codex_enabled: true })
  fireEvent.click(screen.getByLabelText('授权 Gemini'))
  fireEvent.click(screen.getByText('保存授权'))
  await waitFor(() => expect(submit).toHaveBeenLastCalledWith('/models/gemini-link/permissions',
    { account, gemini_enabled: true, codex_enabled: true }))
})

it('shows the available model on the web without allowing a website visitor to activate another service', async () => {
  status.mockResolvedValue({ ...paired, connected: false, codex_connected: true })
  render(<GeminiLink desktop={false} />)
  await screen.findByText('已连接')
  fireEvent.click(screen.getByText('管理连接'))
  expect(screen.getByText(/我的 Codex/)).toBeTruthy()
  expect(screen.queryByLabelText('授权 Gemini')).toBeNull()
  expect(screen.queryByText('保存授权')).toBeNull()
})

it('allows disconnecting an offline device without changing a shared model or logging out', async () => {
  status.mockResolvedValue({ ...unpaired, paired: true })
  submit.mockResolvedValue({ ok: true })
  render(<GeminiLink desktop={false} />)
  await screen.findByText('桌面版离线')
  fireEvent.click(screen.getByText('管理连接'))
  fireEvent.click(screen.getByText('断开连接'))
  expect(submit).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('确认断开'))
  await waitFor(() => expect(screen.getByText('未配对')).toBeTruthy())
  expect(submit).toHaveBeenCalledOnce()
  expect(submit).toHaveBeenCalledWith('/models/gemini-link/disconnect')
})

it('closes the management panel when disconnected from the desktop', async () => {
  status.mockResolvedValueOnce(paired).mockResolvedValue(unpaired)
  render(<GeminiLink desktop={false} />)
  await screen.findByText('已连接')
  fireEvent.click(screen.getByText('管理连接'))
  fireEvent.focus(window)
  await screen.findByText('未配对')
  expect(screen.queryByText('配对码已过期')).toBeNull()
  expect(screen.getByText('连接桌面模型')).toBeTruthy()
  expect(submit).not.toHaveBeenCalled()
})

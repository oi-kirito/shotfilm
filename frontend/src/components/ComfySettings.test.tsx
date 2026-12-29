// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'
import { api, get, post } from '../lib/api'
import { AskProvider, AuthProvider, ToastProvider } from '../lib/store'
import { SettingsModalHost } from './SettingsModal'

vi.mock('../lib/api', async (original) => ({
  ...await original<typeof import('../lib/api')>(), get: vi.fn(), api: vi.fn(), post: vi.fn(),
}))
afterEach(() => { cleanup(); vi.resetAllMocks() })

const local = { id: 'a', name: '本机 ComfyUI', base_url: 'http://127.0.0.1:8188', status: 'online', scope: 'remote', enabled: true }
const lan = { ...local, id: 'b', name: '工作站', base_url: 'http://192.168.1.9:8188' }
const item = { path: 'workflows/video.json', name: '视频工作流', output_type: 'video', importable: true, format: 'api' }

async function openPanel(machines: typeof local[]) {
  const workflows: typeof item[] = []
  vi.mocked(get).mockImplementation(async path => {
    if (path === '/auth/me') return { user: { is_admin: true } }
    if (path === '/comfy/instances') return { items: [...machines] }
    if (path === '/comfy/workflows') return { items: [...workflows] }
    return { items: [], models: [], scenes: [] }
  })
  render(<MemoryRouter initialEntries={['/settings?section=models']}>
    <AuthProvider><ToastProvider><AskProvider><SettingsModalHost /></AskProvider></ToastProvider></AuthProvider>
  </MemoryRouter>)
  await screen.findByText('工作流', { selector: '.sh-set-sub b' })
  return workflows
}

it('connects a new LAN machine and immediately scans it without reopening settings', async () => {
  const machines: typeof local[] = []
  vi.mocked(post).mockImplementation(async () => { machines.push(lan); return { instance: lan } })
  vi.mocked(api).mockResolvedValue({ items: [item] })
  await openPanel(machines)
  const input = screen.getByLabelText('新机器地址')
  fireEvent.change(input, { target: { value: '192.168.1.9' } })
  expect(screen.getByText(/局域网.*192\.168\.1\.9:8188/)).toBeTruthy()
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(await screen.findByText(item.name)).toBeTruthy()
  expect(post).toHaveBeenCalledWith('/comfy/instances', expect.objectContaining({ base_url: lan.base_url, scope: 'remote' }))
  expect(api).toHaveBeenCalledWith('/comfy/workflows/discover', expect.objectContaining({ query: { instance_id: lan.id } }))
  expect(api).toHaveBeenCalledTimes(1)
  expect(post).toHaveBeenCalledTimes(1)
})

it('connects localhost in one click and keeps local scan errors specific to this computer', async () => {
  const machines: typeof local[] = []
  vi.mocked(post).mockImplementation(async () => { machines.push(local); return { instance: local } })
  vi.mocked(api).mockRejectedValue(new Error('503 Service Unavailable'))
  await openPanel(machines)
  fireEvent.click(await screen.findByRole('button', { name: '连接本机' }))
  const error = await screen.findByText(/扫描失败/)
  expect(error.textContent).toContain('本机')
  expect(error.textContent).not.toContain('云机')
  expect(post).toHaveBeenCalledWith('/comfy/instances', expect.objectContaining({ base_url: local.base_url }))
  expect(api).toHaveBeenCalledTimes(1)
})

it('ignores expired responses after choosing another machine and supports retrying empty scans', async () => {
  let finish!: (value: unknown) => void
  vi.mocked(api).mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    .mockResolvedValueOnce({ items: [] }).mockRejectedValueOnce(new Error('连接失败'))
    .mockResolvedValueOnce({ items: [item] })
  const workflows = await openPanel([{ ...lan, status: 'offline' }, local])
  fireEvent.click(screen.getByRole('button', { name: '扫描已保存' }))
  const select = screen.getByLabelText('选择 ComfyUI 实例') as HTMLSelectElement
  expect(select.value).toBe(local.id)
  expect(screen.getByText(/正在扫描/)).toBeTruthy()
  fireEvent.change(select, { target: { value: lan.id } })
  await screen.findByText(/没有找到已保存/)
  expect(vi.mocked(api).mock.calls[0][1]?.signal?.aborted).toBe(true)
  finish({ items: [{ ...item, name: '旧结果' }] })
  fireEvent.click(screen.getByRole('button', { name: '重新扫描' }))
  await screen.findByText(/扫描失败/)
  fireEvent.click(screen.getByRole('button', { name: '重新扫描' }))
  const result = await screen.findByText(item.name)
  expect(screen.queryByText('旧结果')).toBeNull()
  const row = within(result.closest<HTMLElement>('.sf-workflow-row')!)
  const saved = { ...item, id: 'v' }
  workflows.push(saved)
  vi.mocked(post).mockResolvedValueOnce({ workflow: saved })
  fireEvent.click(row.getByRole('button', { name: '导入' }))
  await waitFor(() => expect(post).toHaveBeenCalledWith('/comfy/workflows/discover/import', { instance_id: lan.id, path: item.path }))
  expect(await row.findByText('已导入')).toBeTruthy()
})

it('reuses the existing machine for an equivalent address and scans once', async () => {
  vi.mocked(post).mockResolvedValue({ ok: true })
  vi.mocked(api).mockResolvedValue({ items: [] })
  await openPanel([local])
  fireEvent.click(screen.getByRole('button', { name: '再添加一台' }))
  const input = screen.getByLabelText('新机器地址')
  fireEvent.change(input, { target: { value: 'localhost:8188/' } })
  fireEvent.click(screen.getByRole('button', { name: '连接' }))
  await screen.findByText(/没有找到已保存/)
  expect(post).toHaveBeenCalledTimes(1)
  expect(post).toHaveBeenCalledWith('/comfy/instances/a/test')
  expect(api).toHaveBeenCalledTimes(1)
})

it('keeps a failed connection for retry without trying to scan the offline server', async () => {
  const machines: typeof local[] = []
  const offline = { ...lan, status: 'offline' }
  vi.mocked(post).mockImplementationOnce(async () => { machines.push(offline); return { instance: offline } })
  await openPanel(machines)
  const input = screen.getByLabelText('新机器地址')
  fireEvent.change(input, { target: { value: '65536' } })
  fireEvent.keyDown(input, { key: 'Enter' })
  expect((screen.getByRole('button', { name: '连接' }) as HTMLButtonElement).disabled).toBe(true)
  expect(post).not.toHaveBeenCalled()
  fireEvent.change(input, { target: { value: '192.168.1.9:8188' } })
  fireEvent.click(screen.getByRole('button', { name: '连接' }))
  await screen.findByText(/确认两台电脑在同一网络/)
  expect(screen.getByRole('button', { name: '测试连接' })).toBeTruthy()
  expect(api).not.toHaveBeenCalled()
})

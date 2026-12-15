// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'
import { get, post } from '../lib/api'
import { AskProvider, AuthProvider, ToastProvider } from '../lib/store'
import { SettingsModalHost } from './SettingsModal'

vi.mock('../lib/api', async (original) => ({ ...await original<typeof import('../lib/api')>(), get: vi.fn(), post: vi.fn() }))
afterEach(cleanup)

it.each([422, 404])('shows local Codex recovery steps without offering another provider (%i)', async (status) => {
  const key = 'codex-local'
  vi.mocked(get).mockImplementation(async (path) => {
    if (path === '/auth/me') return { user: { is_admin: true } }
    if (path === '/models/providers') return { items: [{ key, name: '本机 Codex', enabled: true, has_key: true }] }
    return { items: [], models: [], scenes: [] }
  })
  vi.mocked(post).mockResolvedValue({
    ok: false, status, provider_key: key, has_key: true,
    hint: '火山方舟的 Base URL 应该是 /api/v3 结尾。', suggest_base_url: 'https://example.org/api/v3',
  })
  render(<MemoryRouter initialEntries={['/settings?section=models']}>
    <AuthProvider><ToastProvider><AskProvider><SettingsModalHost /></AskProvider></ToastProvider></AuthProvider>
  </MemoryRouter>)
  const button = await screen.findByRole('button', { name: '测试连接' })
  fireEvent.click(button)
  const card = within(button.closest<HTMLElement>('.sh-set-card')!)
  expect(await card.findByText(status === 422 ? /CODEX_IMAGE_BIN/ : /CODEX_IMAGE_TOKEN/)).toBeTruthy()
  expect(card.queryByText(/火山方舟|换成这个地址|^可用$/)).toBeNull()
})

it.each(['/models/available', '/comfy/workflows'])('retries %s instead of guessing the video configuration', async (failedPath) => {
  let offline = true
  vi.mocked(get).mockClear().mockImplementation(async (path, query) => {
    if (query?.scene === 'audio_generation') return new Promise(() => {})
    if (path === '/models/available' && query?.scene === 'text_generation') {
      return { models: [{ model_str: 'local:text', provider_key: 'local', name: '本机文本' }] }
    }
    if (offline && path === failedPath && (path === '/comfy/workflows' || query?.scene === 'video_generation')) {
      throw new Error('连接失败')
    }
    if (path === '/comfy/workflows') return { items: [{ id: 'wf', name: '备用工作流', output_type: 'video' }] }
    return { items: [], models: [] }
  })
  render(<MemoryRouter initialEntries={['/settings?section=models']}>
    <AuthProvider><ToastProvider><AskProvider><SettingsModalHost /></AskProvider></ToastProvider></AuthProvider>
  </MemoryRouter>)
  const usage = within(await screen.findByLabelText('当前使用的模型'))
  const retry = await usage.findByRole('button', { name: '重新读取视频模型' })
  expect(usage.getByText('本机文本')).toBeTruthy()
  expect(usage.queryByText('备用工作流')).toBeNull()
  expect(usage.queryByText('还没有视频模型')).toBeNull()
  offline = false
  fireEvent.click(retry)
  expect(await usage.findByText('备用工作流')).toBeTruthy()
  expect(usage.queryByText('读取失败')).toBeNull()
  expect(vi.mocked(get).mock.calls.filter(([, query]) => query?.scene === 'text_generation')).toHaveLength(1)
})

it.each([
  ['codex-local', 'text', 'off', true, 'gpt-6.3-astra · low', 'gpt-6.3-astra · low'],
  ['codex-local', 'image', 'off', true, '内置生图 · 版本由 Codex 决定', '内置生图 · 版本由 Codex 决定'],
  ['codex-local', 'text', 'off', true, undefined, '本机'],
  ['codex-local', 'text', 'off', false, '未启用', '本机 · 暂时用不了'],
  ['codex-local', 'text', 'on', true, '未启用', '本机 · 只返回演示素材'],
  ['other', 'text', 'off', true, '未启用', '本机'],
] as const)('shows %s %s details (%s, available=%s, %s)', async (key, scene, mode, available, label, expected) => {
  const name = scene === 'image' ? 'Codex 文生图' : 'Codex 文本'
  vi.mocked(get).mockImplementation(async (path, query) => {
    if (path === '/models/providers') return { items: [{ key, name: '本机', enabled: true, has_key: true, mock_mode: mode }] }
    if (path === '/models/available' && query?.scene === scene + '_generation') return { models: [{
      model_str: key + ':codex-' + scene, provider_key: key, name, available,
      capabilities: { runtime_label: label },
    }] }
    return { items: [], models: [] }
  })
  render(<MemoryRouter initialEntries={['/settings?section=models']}>
    <AuthProvider><ToastProvider><AskProvider><SettingsModalHost /></AskProvider></ToastProvider></AuthProvider>
  </MemoryRouter>)
  const usage = within(await screen.findByLabelText('当前使用的模型'))
  expect(await usage.findByText(name)).toBeTruthy()
  const line = usage.getByText(expected)
  expect(line.closest('button')).toBeTruthy()
  if (label === expected) expect(line.closest('[title]')?.getAttribute('title')).toContain(expected)
})

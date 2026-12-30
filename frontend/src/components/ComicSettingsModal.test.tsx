// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { get, patch } from '../lib/api'
import { ToastProvider } from '../lib/store'
import type { Project } from '../lib/types'
import ComicSettingsModal from './ComicSettingsModal'

vi.mock('../lib/api', async (original) => ({
  ...await original<typeof import('../lib/api')>(),
  get: vi.fn(async () => ({ items: [], models: [] })),
  patch: vi.fn(),
}))

const project: Project = {
  id: 'a', config: { resolution: '720p' }, shot_tier: 10, type: 'comic_v3', prod_style: '3d',
  title: '示例', description: null, status: 'draft', comic_card: null, cover_url: null,
  created_at: null, updated_at: null,
}
HTMLElement.prototype.scrollIntoView = vi.fn()
const modal = (p: Project) => (
  <ToastProvider>
    <ComicSettingsModal project={p} open onClose={vi.fn()} />
  </ToastProvider>
)

function select(current: string, next: string) {
  fireEvent.click(screen.getByText(current))
  fireEvent.click(screen.getByRole('option', { name: next }))
}

afterEach(() => {
  cleanup()
  vi.mocked(get).mockReset()
  vi.mocked(patch).mockReset()
})

describe('ComicSettingsModal', () => {
  it('offers H3 prompt modes and saves T8 quality separately from other video models', async () => {
    const video_model = 'chenyu-t8:minimax-h3-comfyui-max-10021'
    vi.mocked(patch).mockResolvedValueOnce({ ...project, config: {
      resolution: '720p', video_model, chenyu_t8_resolution: '608p',
    } })
    render(modal({ ...project, config: { ...project.config, video_model } }))
    expect(await screen.findByText('提示词方式')).toBeTruthy()
    expect(screen.getByText(/沿用 U24 的 H3 提示词/)).toBeTruthy()
    expect(screen.getByText(/15 秒一段.*多个镜头/)).toBeTruthy()
    expect(screen.queryByText('10 秒')).toBeNull()
    select('768P', '608P')
    await act(async () => {})
    expect(patch).toHaveBeenCalledWith('/projects/a', { config: { chenyu_t8_resolution: '608p' } })
  })

  it.each(['', '__comfy_workflow__:u24', 'custom:future'])('shows the H3 rule and prompt modes without rewriting the saved tier (%s)', async (video_model) => {
    vi.mocked(get).mockImplementation(async <T,>(path: string) => ({
      items: path === '/comfy/workflows' ? [{ id: 'u24', name: 'U24', output_type: 'video', prompt_profile: 'h3' }] : [],
      models: [
        { model_str: 'chenyu-t8:minimax-h3-comfyui-max-10021', name: '晨羽 T8', is_winner: true },
        { model_str: 'custom:future', name: 'Video', capabilities: { prompt_profile: 'h3' } },
      ],
    }) as T)
    render(modal({ ...project, shot_tier: 30, config: { video_model, h3_prompt_mode: 'fast' } }))
    expect(await screen.findByText(/15 秒一段.*多个镜头/)).toBeTruthy()
    expect(screen.getByText('提示词方式')).toBeTruthy()
    expect(screen.queryByText(/^30 秒/)).toBeNull()
    expect(screen.getByText(video_model ? '720P' : '768P')).toBeTruthy()
    expect(patch).not.toHaveBeenCalled()
  })

  it('keeps a newer choice pending when the first save fails, then restores the saved value if both fail', async () => {
    let failFirst!: () => void
    let failSecond!: () => void
    vi.mocked(patch)
      .mockImplementationOnce(() => new Promise((_, reject) => { failFirst = () => reject(new Error('保存失败')) }))
      .mockImplementationOnce(() => new Promise((_, reject) => { failSecond = () => reject(new Error('保存失败')) }))
    render(modal(project))
    select('720P', '1080P')
    select('1080P', '480P')
    await act(async () => {})
    expect(patch).toHaveBeenCalledTimes(1)
    await act(async () => failFirst())
    expect(patch).toHaveBeenLastCalledWith('/projects/a', { config: { resolution: '480p' } })
    expect(screen.getByText('480P')).toBeTruthy()
    await act(async () => failSecond())
    expect(screen.getByText('720P')).toBeTruthy()
  })

  it('shows subsequent project updates after a shot tier save settles', async () => {
    const saved = { ...project, shot_tier: 15 }
    vi.mocked(patch).mockResolvedValueOnce({ project: saved })
    const { rerender } = render(modal(project))
    select('10 秒', '15 秒')
    await act(async () => {})
    expect(patch).toHaveBeenCalledWith('/projects/a', { shot_tier: 15 })
    rerender(modal(saved))
    expect(screen.getByText('15 秒')).toBeTruthy()
    rerender(modal(project))
    expect(screen.getByText('10 秒')).toBeTruthy()
  })
})

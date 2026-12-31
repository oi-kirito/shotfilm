// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { get } from '../lib/api'
import { ToastProvider } from '../lib/store'
import ModelPicker from './ModelPicker'

vi.mock('../lib/settingsEvents', () => ({ openSettings: vi.fn(), REFRESH_MODELS_EVENT: 'shuo:refresh-models' }))

vi.mock('../lib/api', () => ({
  get: vi.fn((path: string) => {
    if (path === '/models/available') {
      return Promise.resolve({
        models: [
          {
            model_str: 'ark:default-image',
            name: 'Default Image',
            provider: 'ark',
            provider_key: 'ark',
            is_default: true,
            is_winner: true,
            specs: {},
            capabilities: {},
          },
        ],
      })
    }
    if (path === '/comfy/workflows') {
      return Promise.resolve({
        items: [
          {
            id: 'video-workflow',
            name: '分镜流水线-视频',
            output_type: 'video',
          },
        ],
      })
    }
    return Promise.resolve({ items: [] })
  }),
}))

afterEach(() => {
  cleanup()
  localStorage.clear()
})

const trigger = () => screen.getByRole('button', { name: /^选择模型/ }) as HTMLButtonElement

describe('ModelPicker', () => {
  it('refreshes the home video default after adding and removing a model without remounting', async () => {
    const video = { model_str: 'chenyu-t8:minimax-h3-comfyui-max-10021', name: '晨羽 T8', available: true, is_winner: true }
    vi.mocked(get).mockResolvedValueOnce({ models: [] })
      .mockResolvedValueOnce({ models: [video] })
      .mockResolvedValueOnce({ models: [] })
    const onChange = vi.fn()
    render(<ModelPicker scene="video_generation" value="" autoDefault={false} onChange={onChange} onPromptFormat={() => undefined} />)
    await waitFor(() => expect(trigger().textContent).toContain('未选视频模型'))
    fireEvent(window, new Event('shuo:refresh-models'))
    await waitFor(() => expect(trigger().textContent).toContain(video.name))
    fireEvent(window, new Event('shuo:refresh-models'))
    await waitFor(() => expect(trigger().textContent).toContain('未选视频模型'))
    expect(onChange).not.toHaveBeenCalled()
  })

  const personal = { model_str: 'codex-personal:codex-text', provider_key: 'codex-personal', name: '我的 Codex · 文本' }

  it('never auto-selects a personal model from browser recents or fallback, even when first', async () => {
    localStorage.setItem('sf.modelPicker.recent.text_generation', JSON.stringify([personal.model_str]))
    const shared = { model_str: 'other:text', name: '共享文本' }
    vi.mocked(get).mockResolvedValueOnce({ models: [personal, shared] })
    const onChange = vi.fn()
    render(<ModelPicker scene="text_generation" value="" onChange={onChange} />)
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(shared.model_str))
    expect(onChange).toHaveBeenCalledOnce()
  })

  it('requires a manual choice when only a personal model is available', async () => {
    vi.mocked(get).mockResolvedValueOnce({ models: [personal] })
    const onChange = vi.fn()
    const onReadinessChange = vi.fn()
    render(<ModelPicker scene="text_generation" value="" autoDefault="scene" onChange={onChange}
      onReadinessChange={onReadinessChange} />)
    await waitFor(() => expect(onReadinessChange).toHaveBeenLastCalledWith('choose'))
    expect(trigger().textContent).not.toContain('我的 Codex')
    expect(onChange).not.toHaveBeenCalled()
    fireEvent.click(trigger())
    fireEvent.click(await screen.findByRole('menuitem', { name: /codex-personal/ }))
    fireEvent.click(await screen.findByRole('option', { name: /我的 Codex/ }))
    expect(onChange).toHaveBeenCalledWith(personal.model_str)
  })

  it('does not replace an unavailable shared model with a personal model', async () => {
    vi.mocked(get).mockResolvedValueOnce({ models: [personal] })
    const onChange = vi.fn()
    render(<ModelPicker scene="text_generation" value="other:retired" onChange={onChange} />)
    await waitFor(() => expect(trigger().classList.contains('is-unavailable')).toBe(true))
    expect(onChange).not.toHaveBeenCalled()
  })

  it('keeps a personal connection selected when unavailable and picks up pairing without a reload', async () => {
    const model = { model_str: 'gemini-personal:gemini-web', provider_key: 'gemini-personal', name: '我的 Gemini · 文本' }
    const shared = { model_str: 'other:text', name: '其他文本', available: true, is_winner: true }
    vi.mocked(get).mockResolvedValueOnce({ models: [shared] })
      .mockResolvedValueOnce({ models: [shared, { ...model, available: true }] })
      .mockResolvedValueOnce({ models: [shared, { ...model, available: false, unavailable_reason: '桌面版离线' }] })
    const onChange = vi.fn()
    render(<ModelPicker scene="text_generation" value={model.model_str} onChange={onChange} />)
    await waitFor(() => expect(trigger().classList.contains('is-unavailable')).toBe(true))
    fireEvent(window, new Event('shuo:refresh-models'))
    await waitFor(() => expect(trigger().textContent).toContain(model.name))
    fireEvent(window, new Event('shuo:refresh-models'))
    await waitFor(() => expect(trigger().classList.contains('is-unavailable')).toBe(true))
    expect(onChange).not.toHaveBeenCalled()
  })

  it('keeps a signed-out Gemini selection and rechecks it when the session changes', async () => {
    const model = { model_str: 'gemini-desktop:gemini-web', provider_key: 'gemini-desktop', name: 'Gemini 内置文本' }
    const other = { model_str: 'other:text', provider_key: 'other', name: 'Other', is_winner: true }
    vi.mocked(get).mockResolvedValueOnce({ models: [other, { ...model, available: false, unavailable_reason: '请先登录 Gemini' }] })
      .mockResolvedValueOnce({ models: [other, { ...model, available: true }] })
    const onChange = vi.fn()
    render(<ModelPicker scene="text_generation" value={model.model_str} onChange={onChange} />)
    await waitFor(() => expect(trigger().classList.contains('is-unavailable')).toBe(true))
    fireEvent(window, new Event('shuo:refresh-models'))
    await waitFor(() => expect(trigger().classList.contains('is-unavailable')).toBe(false))
    expect(trigger().textContent).toContain(model.name)
    expect(onChange).not.toHaveBeenCalled()
  })

  it('shows the selected workflow without waiting for a delayed model list', async () => {
    vi.mocked(get).mockImplementationOnce(() => new Promise(() => {}))
    const onChange = vi.fn()
    render(<ModelPicker scene="video_generation" value="__comfy_workflow__:video-workflow" onChange={onChange} includeComfyWorkflows />)
    await waitFor(() => expect(trigger().textContent).toContain('分镜流水线-视频'))
    fireEvent.click(trigger())
    expect(await screen.findByRole('menuitem', { name: /ComfyUI 工作流/ })).toBeTruthy()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('keeps working ComfyUI options accessible if the model list fails', async () => {
    vi.mocked(get).mockRejectedValueOnce(new Error('连接失败'))
    const onChange = vi.fn()
    render(<ModelPicker scene="video_generation" value="" onChange={onChange} autoDefault={false} includeComfyWorkflows />)
    await waitFor(() => expect(trigger().querySelector('.mp-trigger-skel')).toBeNull())
    fireEvent.click(trigger())
    expect((await screen.findByRole('alert')).textContent).toContain('模型列表加载失败')
    fireEvent.click(await screen.findByRole('menuitem', { name: /ComfyUI 工作流/ }))
    fireEvent.click(await screen.findByRole('option', { name: /分镜流水线-视频/ }))
    expect(onChange).toHaveBeenCalledWith('__comfy_workflow__:video-workflow')
  })

  it('retries failed workflows without marking the saved workflow as removed or changing it', async () => {
    vi.mocked(get).mockClear().mockResolvedValueOnce({ models: [{ model_str: 'ark:video', provider_key: 'ark', name: 'Video' }] })
      .mockRejectedValueOnce(new Error('连接失败'))
    const onChange = vi.fn()
    render(<ModelPicker scene="video_generation" value="__comfy_workflow__:video-workflow" onChange={onChange} includeComfyWorkflows />)
    await waitFor(() => expect(trigger().querySelector('.mp-trigger-skel')).toBeNull())
    expect(trigger().title).not.toContain('下线')
    fireEvent.click(trigger())
    expect((await screen.findByRole('alert')).textContent).toContain('ComfyUI 工作流加载失败')
    expect(screen.getByRole('menuitem', { name: /ark/ })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(trigger().textContent).toContain('分镜流水线-视频'))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(onChange).not.toHaveBeenCalled()
    expect(vi.mocked(get).mock.calls.filter(([path]) => path === '/models/available')).toHaveLength(1)
  })

  it.each([true, false])('never validates a video choice against the previous image list (autoDefault=%s)', async (autoDefault) => {
    const onChange = vi.fn()
    const { rerender } = render(
      <ModelPicker scene="image_generation" value="ark:default-image" onChange={onChange} autoDefault={autoDefault} />,
    )
    await waitFor(() => expect(trigger().textContent).toContain('Default Image'))
    vi.mocked(get).mockResolvedValueOnce({ models: [{ model_str: 'ark:video', name: 'Video Model' }] })
    rerender(<ModelPicker scene="video_generation" value="ark:video" onChange={onChange} autoDefault={autoDefault} />)
    await waitFor(() => expect(trigger().textContent).toContain('Video Model'))
    expect(onChange).not.toHaveBeenCalled()
  })

  it.each([['', true], ['ark:removed', true], ['ark:removed', false]] as const)(
    'preserves "%s" with autoDefault=%s when every model is locked',
    async (value, autoDefault) => {
      vi.mocked(get).mockResolvedValueOnce({ models: [
        { model_str: 'ark:locked', name: 'Locked', access: { allowed: false }, is_default: true },
      ] })
      const onChange = vi.fn()
      render(<ModelPicker scene="video_generation" value={value} autoDefault={autoDefault} onChange={onChange} />)
      await waitFor(() => expect(trigger().querySelector('.mp-trigger-skel')).toBeNull())
      expect(onChange).not.toHaveBeenCalled()
    },
  )

  it('skips a locked winner when selecting the initial model', async () => {
    vi.mocked(get).mockResolvedValueOnce({ models: [
      { model_str: 'ark:locked', name: 'Locked', access: { allowed: false }, is_winner: true },
      { model_str: 'ark:usable', name: 'Usable' },
    ] })
    const onChange = vi.fn()
    render(<ModelPicker scene="video_generation" value="" onChange={onChange} />)
    await waitFor(() => expect(trigger().querySelector('.mp-trigger-skel')).toBeNull())
    expect(onChange).toHaveBeenCalledWith('ark:usable')
  })

  it.each([
    ['chenyu-t8:minimax-h3-comfyui-max-10021', {}],
    ['custom:future', { prompt_profile: 'h3' }],
    ['custom:video', { video_protocol: 'media' }],
  ] as const)('recognizes explicit and default H3 API targets without saving a selection (%s)', async (target, capabilities) => {
    vi.mocked(get).mockResolvedValueOnce({ models: [
      { model_str: 'ark:video', name: 'Other', is_default: true },
      { model_str: target, name: 'Video', is_winner: true, capabilities },
    ] })
    const onChange = vi.fn()
    const onH3ReferenceWorkflow = vi.fn()
    const picker = (value: string) => (
      <ModelPicker scene="video_generation" value={value} autoDefault={false}
        onChange={onChange} onH3ReferenceWorkflow={onH3ReferenceWorkflow} />
    )
    const { rerender } = render(picker(''))
    await waitFor(() => expect(onH3ReferenceWorkflow).toHaveBeenLastCalledWith(target))
    rerender(picker('ark:video'))
    expect(onH3ReferenceWorkflow).toHaveBeenLastCalledWith(null)
    rerender(picker(target))
    expect(onH3ReferenceWorkflow).toHaveBeenLastCalledWith(target)
    expect(onChange).not.toHaveBeenCalled()
  })

  it('keeps workflow ids separate from API models and respects explicit non-H3 profiles', async () => {
    vi.mocked(get)
      .mockResolvedValueOnce({ models: [
        { model_str: 'custom:minimax-h3', name: 'Generic', capabilities: { prompt_profile: 'generic' } },
        { model_str: 'custom:locked', name: 'Unavailable', capabilities: { prompt_profile: 'h3' }, is_winner: true, available: false },
      ] })
      .mockResolvedValueOnce({ items: [
        { id: 'u24', name: 'U24', output_type: 'video', prompt_profile: 'h3' },
        { id: 'first', name: 'First', output_type: 'video', prompt_profile: 'h3', field_map: { first_frame: 'image' } },
      ] })
    const onH3ReferenceWorkflow = vi.fn()
    const picker = (value: string) => (
      <ModelPicker scene="video_generation" value={value} autoDefault={false} includeComfyWorkflows
        onChange={vi.fn()} onH3ReferenceWorkflow={onH3ReferenceWorkflow} />
    )
    const { rerender } = render(picker('__comfy_workflow__:u24'))
    await waitFor(() => expect(onH3ReferenceWorkflow).toHaveBeenLastCalledWith('u24'))
    for (const value of ['__comfy_workflow__:first', 'custom:minimax-h3', '']) {
      rerender(picker(value))
      expect(onH3ReferenceWorkflow).toHaveBeenLastCalledWith(null)
    }
  })

  it('does not continuously retry an automatic replacement rolled back by the server', async () => {
    const onChange = vi.fn()
    const picker = (value: string) => (
      <ModelPicker scene="image_generation" value={value} onChange={onChange} autoDefault={false} />
    )
    const { rerender } = render(picker('ark:retired'))
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(''))
    rerender(picker(''))
    rerender(picker('ark:retired'))
    expect(onChange).toHaveBeenCalledTimes(1)
  })

  it('updates duration specs when the selected episode model changes', async () => {
    vi.mocked(get).mockResolvedValueOnce({ models: [
      { model_str: 'ark:seedance', name: 'Seedance', capabilities: {}, specs: { duration: [4, 12, 30] } },
      { model_str: 'ark:other', name: 'Other', capabilities: {}, specs: { duration: [4, 12] } },
    ] })
    const onSpecs = vi.fn()
    const onChange = vi.fn()
    const { rerender } = render(<ModelPicker scene="video_generation" value="ark:seedance"
      onChange={onChange} onSpecs={onSpecs} />)
    await waitFor(() => expect(onSpecs).toHaveBeenLastCalledWith({ duration: [4, 12, 30] }))
    rerender(<ModelPicker scene="video_generation" value="ark:other"
      onChange={onChange} onSpecs={onSpecs} />)
    await waitFor(() => expect(onSpecs).toHaveBeenLastCalledWith({ duration: [4, 12] }))
  })

  it('shows the selected extra workflow even when no cloud models are available', async () => {
    vi.mocked(get).mockResolvedValueOnce({ models: [] })
    render(<ModelPicker scene="video_generation" value="__comfy_workflow__:swap"
      onChange={vi.fn()} autoDefault={false}
      extraOptions={[{ value: '__comfy_workflow__:swap', label: 'OpenJutsu · 角色替换', displayLabel: 'OpenJutsu' }]} />)
    await waitFor(() => expect(trigger().textContent).toContain('OpenJutsu'))
    expect(trigger().disabled).toBe(false)
    expect(trigger().textContent).not.toContain('暂无可用模型')
  })

  it('keeps a selected ComfyUI workflow when model options load', async () => {
    const onChange = vi.fn()
    const value = '__comfy_workflow__:workflow-1'

    render(
      <ModelPicker
        scene="image_generation"
        value={value}
        onChange={onChange}
        includeComfyWorkflows
      />,
    )

    await waitFor(() => {
      expect(get).toHaveBeenCalledWith('/models/available', {
        scene: 'image_generation',
      })
    })
    expect(onChange).not.toHaveBeenCalled()
  })

  it('lists ComfyUI video workflows under their own vendor group', async () => {
    render(
      <ModelPicker
        scene="video_generation"
        value=""
        onChange={() => {}}
        autoDefault={false}
        includeComfyWorkflows
      />,
    )

    await waitFor(() => expect(trigger().querySelector('.mp-trigger-skel')).toBeNull())
    fireEvent.click(trigger())
    fireEvent.click(await screen.findByRole('menuitem', { name: /ComfyUI 工作流/ }))
    expect(await screen.findByRole('option', { name: /分镜流水线-视频/ })).not.toBeNull()
  })

  it('remembers the chosen model per scene', async () => {
    const onChange = vi.fn()
    render(<ModelPicker scene="image_generation" value="" onChange={onChange} autoDefault={false} />)
    await waitFor(() => expect(trigger().querySelector('.mp-trigger-skel')).toBeNull())
    fireEvent.click(trigger())
    fireEvent.click(await screen.findByRole('menuitem', { name: /ark/ }))
    fireEvent.click(await screen.findByRole('option', { name: /Default Image/ }))
    expect(onChange).toHaveBeenCalledWith('ark:default-image')
    expect(JSON.parse(localStorage.getItem('sf.modelPicker.recent.image_generation') || '[]')).toEqual(['ark:default-image'])
  })

  it('G1: replaces an unavailable saved model with the default and tells the user once', async () => {
    const onChange = vi.fn()
    const { unmount } = render(
      <ToastProvider>
        <ModelPicker scene="image_generation" value="ark:gone-model" onChange={onChange} />
      </ToastProvider>,
    )
    await waitFor(() => expect(onChange).toHaveBeenCalledWith('ark:default-image'))
    expect(await screen.findByText(/已不可用，已换成默认「Default Image」/)).not.toBeNull()
    expect(screen.getByRole('button', { name: '去设置' })).not.toBeNull()
    unmount()

    /* 同一个模型同一会话里不再提示（另一个选择器、重新挂载都一样），但照样换成默认 */
    const again = vi.fn()
    render(
      <ToastProvider>
        <ModelPicker scene="image_generation" value="ark:gone-model" onChange={again} />
      </ToastProvider>,
    )
    await waitFor(() => expect(again).toHaveBeenCalledWith('ark:default-image'))
    expect(screen.queryByText(/已不可用/)).toBeNull()
  })
})

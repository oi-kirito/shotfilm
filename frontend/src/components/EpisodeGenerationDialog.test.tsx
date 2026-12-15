// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import EpisodeGenerationDialog, { type EpisodeGenerationTarget } from './EpisodeGenerationDialog'

afterEach(cleanup)

const range: EpisodeGenerationTarget = {
  episodeId: 'episode-2', mode: 'range', start: 8, end: 21, count: 14,
}

it('submits only the displayed range, reusing prompts and preserving old videos by default', async () => {
  const onSubmit = vi.fn().mockResolvedValue(true)
  const onClose = vi.fn()
  render(<EpisodeGenerationDialog target={range} onSubmit={onSubmit} onClose={onClose} />)
  expect(screen.getByText('处理范围：第 8–21 镜，共 14 个分镜。')).toBeTruthy()
  expect(screen.getByText('第 1–7 镜的提示词和视频保持不变。')).toBeTruthy()
  expect(screen.getByText(/旧视频保留到对应的新视频生成成功/)).toBeTruthy()
  expect((screen.getByLabelText('沿用已有提示词，只补缺失项') as HTMLInputElement).checked).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: '确认重新生成' }))
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
  expect(onSubmit).toHaveBeenCalledExactlyOnceWith({
    fresh: false, reuse_prompts: true, start_clip_index: 8,
  })
})

it('rewrites prompts only when explicitly chosen, retaining the same range', async () => {
  const onSubmit = vi.fn().mockResolvedValue(true)
  render(<EpisodeGenerationDialog target={range} onSubmit={onSubmit} onClose={vi.fn()} />)
  fireEvent.click(screen.getByLabelText('重新编写范围内的提示词'))
  fireEvent.click(screen.getByRole('button', { name: '确认重新生成' }))
  await waitFor(() => expect(onSubmit).toHaveBeenCalledExactlyOnceWith({
    fresh: false, reuse_prompts: false, start_clip_index: 8,
  }))
})

it('continues missing work without setting a rerender range or offering prompt rewrites', async () => {
  const onSubmit = vi.fn().mockResolvedValue(true)
  render(<EpisodeGenerationDialog target={{ ...range, mode: 'continue', start: 1, count: 21 }}
    onSubmit={onSubmit} onClose={vi.fn()} />)
  expect(screen.queryByRole('radio')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '开始补齐' }))
  await waitFor(() => expect(onSubmit).toHaveBeenCalledExactlyOnceWith({
    fresh: false, reuse_prompts: true,
  }))
})

it('distinguishes whole-episode regeneration and resets prompt choice on reopening', () => {
  const props = { target: { ...range, mode: 'all' as const, start: 1, count: 21 },
    onSubmit: vi.fn(), onClose: vi.fn() }
  const first = render(<EpisodeGenerationDialog {...props} />)
  expect(screen.getByRole('dialog', { name: '重新生成整集' })).toBeTruthy()
  fireEvent.click(screen.getByLabelText('重新编写范围内的提示词'))
  first.unmount()
  render(<EpisodeGenerationDialog {...props} />)
  expect((screen.getByLabelText('沿用已有提示词，只补缺失项') as HTMLInputElement).checked).toBe(true)
})

it('continues only the displayed free shots, excluding shots already queued', async () => {
  const onSubmit = vi.fn().mockResolvedValue(true)
  render(<EpisodeGenerationDialog target={{
    ...range, mode: 'continue', start: 2, end: 4, count: 2,
    indexes: [2, 4], fragmentIds: ['f2', 'f4'],
  }} onSubmit={onSubmit} onClose={vi.fn()} />)
  expect(screen.getByText('本次补齐：第 2、4 镜，共 2 个分镜。已在队列中的分镜保持不变。')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '开始补齐' }))
  await waitFor(() => expect(onSubmit).toHaveBeenCalledExactlyOnceWith({
    fresh: false, reuse_prompts: true, fragment_ids: ['f2', 'f4'], follow_chain: false,
  }))
})

it('submits only explicitly picked clips instead of an adjacent range', async () => {
  const onSubmit = vi.fn().mockResolvedValue(true)
  render(<EpisodeGenerationDialog target={{
    ...range, selection: true, count: 2, indexes: [2, 7],
    fragmentIds: ['f2', 'f7'],
  }} onSubmit={onSubmit} onClose={vi.fn()} />)
  expect(screen.getByText('本次只处理所选 2 个分镜：第 2、7 镜。')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '生成所选 2 个分镜' }))
  await waitFor(() => expect(onSubmit).toHaveBeenCalledExactlyOnceWith({
    fresh: false, reuse_prompts: true, fragment_ids: ['f2', 'f7'], follow_chain: false,
  }))
})

it('does not submit an empty selection as a whole-episode render', () => {
  const onSubmit = vi.fn()
  render(<EpisodeGenerationDialog target={{
    ...range, selection: true, count: 1, indexes: [8], fragmentIds: [],
  }} onSubmit={onSubmit} onClose={vi.fn()} />)
  fireEvent.click(screen.getByRole('button', { name: '生成所选 1 个分镜' }))
  expect(onSubmit).not.toHaveBeenCalled()
  expect(screen.getByRole('alert').textContent).toContain('所选分镜列表为空')
})

it('does not submit an empty continuation scope as a whole-episode render', () => {
  const onSubmit = vi.fn()
  render(<EpisodeGenerationDialog target={{
    ...range, mode: 'continue', count: 0, fragmentIds: [], indexes: [],
  }} onSubmit={onSubmit} onClose={vi.fn()} />)
  fireEvent.click(screen.getByRole('button', { name: '开始补齐' }))
  expect(screen.getByRole('alert').textContent).toContain('待补齐分镜列表为空')
  expect(onSubmit).not.toHaveBeenCalled()
})

it('cancel and Escape close without submitting any work', () => {
  const onSubmit = vi.fn()
  const onClose = vi.fn()
  render(<EpisodeGenerationDialog target={range} onSubmit={onSubmit} onClose={onClose} />)
  fireEvent.click(screen.getByRole('button', { name: '取消' }))
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(onClose).toHaveBeenCalledTimes(2)
  expect(onSubmit).not.toHaveBeenCalled()
})

it('regenerates only revised fragments, without rewriting prompts or using an open-ended range', async () => {
  const onSubmit = vi.fn().mockResolvedValue(true)
  render(<EpisodeGenerationDialog target={{
    ...range, mode: 'revised', count: 2, fragmentIds: ['f8', 'f17'],
    revised: [
      { index: 8, title: '蜡屑辨认', reason: '删除提前出现的完整蜡丸' },
      { index: 17, title: '指认凶手', reason: '补回遗漏台词' },
    ],
  }} onSubmit={onSubmit} onClose={vi.fn()} />)
  expect(screen.getByText(/第 8 镜 · 蜡屑辨认/)).toBeTruthy()
  expect(screen.getByText(/第 17 镜 · 指认凶手/)).toBeTruthy()
  expect(screen.queryByRole('radio')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '重生成 2 个分镜' }))
  await waitFor(() => expect(onSubmit).toHaveBeenCalledExactlyOnceWith({
    fresh: false, reuse_prompts: true, fragment_ids: ['f8', 'f17'], follow_chain: false,
  }))
})

it('does not submit an empty revised selection as a whole-episode render', () => {
  const onSubmit = vi.fn()
  render(<EpisodeGenerationDialog target={{ ...range, mode: 'revised', fragmentIds: [] }}
    onSubmit={onSubmit} onClose={vi.fn()} />)
  fireEvent.click(screen.getByRole('button', { name: `重生成 ${range.count} 个分镜` }))
  expect(screen.getByRole('alert').textContent).toContain('修订分镜列表为空')
  expect(onSubmit).not.toHaveBeenCalled()
})

it('blocks duplicate submission and dismissal while pending, then keeps failed submissions open', async () => {
  let resolve!: (value: boolean) => void
  const onSubmit = vi.fn(() => new Promise<boolean>((done) => { resolve = done }))
  const onClose = vi.fn()
  render(<EpisodeGenerationDialog target={range} onSubmit={onSubmit} onClose={onClose} />)
  fireEvent.click(screen.getByLabelText('重新编写范围内的提示词'))
  fireEvent.doubleClick(screen.getByRole('button', { name: '确认重新生成' }))
  fireEvent.click(screen.getByRole('button', { name: '确认重新生成' }))
  fireEvent.click(screen.getByRole('button', { name: '正在提交…' }))
  fireEvent.keyDown(document, { key: 'Escape' })
  fireEvent.click(screen.getByRole('button', { name: '关闭' }))
  expect(onSubmit).toHaveBeenCalledTimes(1)
  expect(onClose).not.toHaveBeenCalled()
  resolve(false)
  await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy())
  expect(onClose).not.toHaveBeenCalled()
  expect((screen.getByLabelText('重新编写范围内的提示词') as HTMLInputElement).checked).toBe(true)
})



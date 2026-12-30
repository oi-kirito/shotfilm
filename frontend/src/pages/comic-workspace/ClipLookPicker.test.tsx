// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { put } from '../../lib/api'
import type { Clip, ProjectAsset } from '../../lib/types'
import ClipLookPicker from './ClipLookPicker'

vi.mock('../../lib/api', () => ({ put: vi.fn(), thumbUrl: (url: string) => url }))
vi.mock('../../lib/store', () => ({ useToast: () => ({ ok: vi.fn(), err: vi.fn(), warn: vi.fn() }) }))

afterEach(() => { cleanup(); vi.resetAllMocks() })

const asset = {
  id: 'actor', kind: 'character', name: '小林',
  looks: [{ id: 'a', url: '/a.jpg' }, { id: 'b', url: '/b.jpg' }],
} as ProjectAsset
const segment = (id: string, index: number) =>
  ({ id, index, referenced_asset_ids: ['actor'] }) as Clip
const clip = segment('first', 1)
const props = { projectId: 'p', episodeId: 'ep', clip, assets: [asset], voices: [], onDone: vi.fn() }

function choose(label: string, name: string) {
  fireEvent.click(screen.getByRole('button', { name: label }), { detail: 1 })
  fireEvent.click(screen.getByRole('option', { name }), { detail: 1 })
}

it('shows automatic and current looks separately and closes when disabled', () => {
  const actor = { ...asset, image_url: '/a.jpg', look_plans: [{ label: '青年', look_id: 'a', from_episode: 1 }] } as ProjectAsset
  const scene = { ...props, assets: [actor], clips: [clip], episodeIndex: 1 }
  const view = render(<ClipLookPicker {...scene} />)
  const button = screen.getByRole<HTMLButtonElement>('button', { name: '小林的片段形象' })
  fireEvent.click(button, { detail: 1 })
  const menu = screen.getByRole('listbox', { name: '小林的片段形象' })
  expect(menu.classList.contains('is-dark')).toBe(true)
  expect(screen.getByRole('option', { selected: true }).textContent).toBe('自动：青年')
  expect(screen.getByRole('option', { name: '第 1 套（当前）' }).getAttribute('aria-selected')).toBe('false')
  fireEvent.click(screen.getByRole('option', { selected: true }), { detail: 1 })
  expect(put).not.toHaveBeenCalled()
  fireEvent.click(button, { detail: 1 })
  view.rerender(<ClipLookPicker {...scene} disabled />)
  expect(button.disabled).toBe(true)
  expect(screen.queryByRole('listbox')).toBeNull()
  expect(put).not.toHaveBeenCalled()
})

it('falls back to the displayed single clip if the chosen endpoint disappears during refresh', () => {
  vi.mocked(put).mockResolvedValue({ updated: [1], changed: [] })
  const view = render(<ClipLookPicker {...props} clips={[clip, segment('middle', 2), segment('end', 3)]} />)
  choose('小林的形象应用范围', '到片段 03')
  view.rerender(<ClipLookPicker {...props} clips={[clip, segment('middle', 2), segment('replacement', 3)]} />)
  choose('小林的片段形象', '第 2 套')
  expect(put).toHaveBeenCalledWith('/projects/p/episodes/ep/clip-looks', {
    asset_id: 'actor', look_id: 'b', clip_ids: ['first'],
  })
})

it.each(['draft', 'look'])('releases the affected clips after a failed %s save', async step => {
  const onSaving = vi.fn()
  if (step === 'look') vi.mocked(put).mockRejectedValueOnce(new Error('offline'))
  render(<ClipLookPicker {...props} clips={[clip, segment('end', 2)]}
    beforeSave={async () => step !== 'draft'} onSaving={onSaving} />)
  choose('小林的形象应用范围', '到片段 02')
  choose('小林的片段形象', '第 2 套')
  expect(onSaving).toHaveBeenCalledWith(['first', 'end'])
  await waitFor(() => expect(onSaving).toHaveBeenLastCalledWith([]))
  expect(put).toHaveBeenCalledTimes(step === 'draft' ? 0 : 1)
  expect(props.onDone).not.toHaveBeenCalled()
})

it('refuses a range that includes a busy later clip and allows a shorter range', async () => {
  vi.mocked(put).mockResolvedValue({ updated: [1], changed: [1] })
  const working = segment('working', 3)
  const beforeSave = vi.fn(async () => true)
  render(<ClipLookPicker {...props} clips={[clip, working]} beforeSave={beforeSave}
    isProcessing={c => c.id === working.id} />)
  choose('小林的形象应用范围', '到片段 02')
  choose('小林的片段形象', '第 2 套')
  expect(put).not.toHaveBeenCalled()
  expect(beforeSave).not.toHaveBeenCalled()
  choose('小林的形象应用范围', '只这一段')
  choose('小林的片段形象', '第 2 套')
  await waitFor(() => expect(props.onDone).toHaveBeenCalledOnce())
  expect(put).toHaveBeenCalledWith('/projects/p/episodes/ep/clip-looks', {
    asset_id: 'actor', look_id: 'b', clip_ids: ['first'],
  })
})

it('uses timeline numbers, excludes hidden clips and resets the range after a successful save', async () => {
  vi.mocked(put).mockResolvedValue({ updated: [1, 7], changed: [7] })
  render(<ClipLookPicker {...props} clips={[clip, segment('hidden', 2), segment('last', 7)]}
    numbers={new Map([[1, 1], [7, 4]])} />)
  const range = screen.getByRole('button', { name: '小林的形象应用范围' })
  fireEvent.click(range, { detail: 1 })
  expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['只这一段', '到片段 04'])
  fireEvent.click(screen.getByRole('option', { name: '到片段 04' }), { detail: 1 })
  choose('小林的片段形象', '第 2 套')
  await waitFor(() => expect(range.textContent).toBe('只这一段'))
  expect(put).toHaveBeenCalledWith('/projects/p/episodes/ep/clip-looks', {
    asset_id: 'actor', look_id: 'b', clip_ids: ['first', 'last'],
  })
})

it('allows returning to automatic mode when only the manually selected look remains', async () => {
  vi.mocked(put).mockResolvedValue({ updated: [1], changed: [1] })
  const manual = { ...clip, asset_looks: { actor: { look: 'a', url: '/a.jpg' } } }
  render(<ClipLookPicker {...props} clip={manual} clips={[manual]} assets={[{ ...asset, looks: asset.looks!.slice(0, 1) }]} />)
  choose('小林的片段形象', '跟随当前形象')
  expect(put).toHaveBeenCalledWith('/projects/p/episodes/ep/clip-looks', {
    asset_id: 'actor', look_id: null, clip_ids: ['first'],
  })
  await waitFor(() => expect(props.onDone).toHaveBeenCalledOnce())
})

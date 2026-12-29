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

it('falls back to the displayed single clip if the chosen endpoint disappears during refresh', () => {
  vi.mocked(put).mockResolvedValue({ updated: [1], changed: [] })
  const view = render(<ClipLookPicker {...props} clips={[clip, segment('middle', 2), segment('end', 3)]} />)
  const range = screen.getByTitle(/下次选形象/)
  fireEvent.change(range, { target: { value: screen.getByRole<HTMLOptionElement>('option', { name: '到片段 03' }).value } })
  view.rerender(<ClipLookPicker {...props} clips={[clip, segment('middle', 2), segment('replacement', 3)]} />)
  fireEvent.change(screen.getByLabelText('小林的片段形象'), { target: { value: 'b' } })
  expect(put).toHaveBeenCalledWith('/projects/p/episodes/ep/clip-looks', {
    asset_id: 'actor', look_id: 'b', clip_ids: ['first'],
  })
})

it.each(['draft', 'look'])('releases the affected clips after a failed %s save', async step => {
  const onSaving = vi.fn()
  if (step === 'look') vi.mocked(put).mockRejectedValueOnce(new Error('offline'))
  render(<ClipLookPicker {...props} clips={[clip, segment('end', 2)]}
    beforeSave={async () => step !== 'draft'} onSaving={onSaving} />)
  fireEvent.change(screen.getByTitle(/下次选形象/), { target: { value: 'end' } })
  fireEvent.change(screen.getByLabelText('小林的片段形象'), { target: { value: 'b' } })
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
  const range = screen.getByLabelText('小林的形象应用范围')
  fireEvent.change(range, { target: { value: 'working' } })
  fireEvent.change(screen.getByLabelText('小林的片段形象'), { target: { value: 'b' } })
  expect(put).not.toHaveBeenCalled()
  expect(beforeSave).not.toHaveBeenCalled()
  fireEvent.change(range, { target: { value: clip.id } })
  fireEvent.change(screen.getByLabelText('小林的片段形象'), { target: { value: 'b' } })
  await waitFor(() => expect(props.onDone).toHaveBeenCalledOnce())
  expect(put).toHaveBeenCalledWith('/projects/p/episodes/ep/clip-looks', {
    asset_id: 'actor', look_id: 'b', clip_ids: ['first'],
  })
})

it('uses timeline numbers, excludes hidden clips and resets the range after a successful save', async () => {
  vi.mocked(put).mockResolvedValue({ updated: [1, 7], changed: [7] })
  render(<ClipLookPicker {...props} clips={[clip, segment('hidden', 2), segment('last', 7)]}
    numbers={new Map([[1, 1], [7, 4]])} />)
  const range = screen.getByLabelText<HTMLSelectElement>('小林的形象应用范围')
  expect(Array.from(range.options, option => option.text)).toEqual(['只这一段', '到片段 04'])
  fireEvent.change(range, { target: { value: 'last' } })
  fireEvent.change(screen.getByLabelText('小林的片段形象'), { target: { value: 'b' } })
  await waitFor(() => expect(range.value).toBe('first'))
  expect(put).toHaveBeenCalledWith('/projects/p/episodes/ep/clip-looks', {
    asset_id: 'actor', look_id: 'b', clip_ids: ['first', 'last'],
  })
})

it('allows returning to automatic mode when only the manually selected look remains', async () => {
  vi.mocked(put).mockResolvedValue({ updated: [1], changed: [1] })
  const manual = { ...clip, asset_looks: { actor: { look: 'a', url: '/a.jpg' } } }
  render(<ClipLookPicker {...props} clip={manual} clips={[manual]} assets={[{ ...asset, looks: asset.looks!.slice(0, 1) }]} />)
  fireEvent.change(screen.getByLabelText('小林的片段形象'), { target: { value: '' } })
  expect(put).toHaveBeenCalledWith('/projects/p/episodes/ep/clip-looks', {
    asset_id: 'actor', look_id: null, clip_ids: ['first'],
  })
  await waitFor(() => expect(props.onDone).toHaveBeenCalledOnce())
})

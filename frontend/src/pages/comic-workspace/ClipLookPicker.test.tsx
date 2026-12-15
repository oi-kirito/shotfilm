// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { put } from '../../lib/api'
import type { Clip, ProjectAsset } from '../../lib/types'
import ClipLookPicker from './ClipLookPicker'

vi.mock('../../lib/api', () => ({ put: vi.fn(), thumbUrl: (url: string) => url }))
vi.mock('../../lib/store', () => ({ useToast: () => ({ ok: vi.fn(), err: vi.fn() }) }))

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

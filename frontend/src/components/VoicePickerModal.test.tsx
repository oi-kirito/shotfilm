// @vitest-environment jsdom
import { act, fireEvent, render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import type { Voice } from '../lib/types'
import VoicePickerModal from './VoicePickerModal'

const { err } = vi.hoisted(() => ({ err: vi.fn() }))
vi.mock('../lib/store', () => ({ useToast: () => ({ err }) }))

it('keeps the latest audition playing when the previous sample is interrupted', async () => {
  let interrupt!: (reason: Error) => void
  const first = new Promise<void>((_, reject) => { interrupt = reject })
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockReturnValueOnce(first).mockResolvedValue(undefined)
  const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
  const voices = ['童声', '青年'].map((name, i) => ({
    key: String(i), name, sample_url: `/${i}.mp3`, duration_sec: 2,
  })) as Voice[]
  const view = render(<VoicePickerModal open value="" voices={voices} onClose={() => {}} onConfirm={() => {}} />)
  try {
    fireEvent.click(screen.getByRole('button', { name: '试听：童声' }))
    fireEvent.click(screen.getByRole('button', { name: '试听：青年' }))
    await act(async () => interrupt(new DOMException('interrupted', 'AbortError')))
    expect(screen.getByRole('button', { name: '暂停：青年' })).toBeTruthy()
    expect(err).not.toHaveBeenCalled()
    pause.mockClear()
    view.unmount()
    expect(pause).toHaveBeenCalled()
  } finally {
    view.unmount()
    vi.restoreAllMocks()
  }
})

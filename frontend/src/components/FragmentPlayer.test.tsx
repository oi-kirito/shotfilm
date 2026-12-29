// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Fragment } from '../lib/types'
import FragmentPlayer, { type ClipGroup } from './FragmentPlayer'

vi.mock('../lib/store', () => ({ useToast: () => ({ push: vi.fn() }) }))

let paused: WeakMap<HTMLMediaElement, boolean>
beforeEach(() => {
  paused = new WeakMap()
  vi.useFakeTimers()
  vi.spyOn(HTMLMediaElement.prototype, 'paused', 'get').mockImplementation(function (this: HTMLMediaElement) {
    return paused.get(this) ?? true
  })
  vi.spyOn(HTMLMediaElement.prototype, 'readyState', 'get').mockReturnValue(4)
  vi.spyOn(HTMLMediaElement.prototype, 'duration', 'get').mockReturnValue(10)
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) {
    paused.set(this, false)
    this.dispatchEvent(new Event('play'))
    return Promise.resolve()
  })
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (this: HTMLMediaElement) {
    if (paused.get(this) !== false) return
    paused.set(this, true)
    this.dispatchEvent(new Event('pause'))
  })
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

const fragment = (id: string, video_url: string | null = null) =>
  ({ id, duration_sec: 10, video_url } as Fragment)
const f1 = fragment('f1')
const f2 = fragment('f2')
const f3 = fragment('f3')
const clips: ClipGroup[] = [
  { index: 1, fragments: [f1] },
  { index: 2, fragments: [f2] },
  { index: 3, fragments: [f3] },
]

it('does not pause or reset the current video when another render finishes', () => {
  const onSelect = vi.fn()
  const view = render(<FragmentPlayer clips={clips} current={f1} onSelect={onSelect}
    clipVideos={{ 1: '/static/one.mp4', 2: '/static/two.mp4' }} />)
  fireEvent.click(screen.getByRole('button', { name: '播放' }))
  const video = view.container.querySelector('video.on') as HTMLVideoElement
  video.currentTime = 4
  fireEvent.timeUpdate(video)
  vi.mocked(video.pause).mockClear()
  view.rerender(<FragmentPlayer clips={clips.map((c) => ({ ...c, fragments: [...c.fragments] }))}
    current={{ ...f1 }} onSelect={onSelect}
    clipVideos={{ 1: '/static/one.mp4', 2: '/static/two-new.mp4', 3: '/static/three.mp4' }} />)
  expect(video.pause).not.toHaveBeenCalled()
  expect(video.currentTime).toBe(4)
  expect(screen.getByRole('button', { name: '暂停' })).toBeTruthy()
})

it('does not treat a ready second clip as the requested third clip when reusing its layer', () => {
  const props = { clips, onSelect: vi.fn(), clipVideos: { 1: '/static/one.mp4', 2: '/static/two.mp4', 3: '/static/three.mp4' } }
  const view = render(<FragmentPlayer {...props} current={f1} />)
  act(() => vi.advanceTimersByTime(300))
  const first = view.container.querySelector('video.on') as HTMLVideoElement
  const idle = view.container.querySelector('video[src*="two.mp4"]') as HTMLVideoElement
  expect(idle.readyState).toBe(4)
  vi.spyOn(HTMLMediaElement.prototype, 'readyState', 'get').mockImplementation(function (this: HTMLMediaElement) {
    return this.src.includes('three.mp4') ? 0 : 4
  })
  view.rerender(<FragmentPlayer {...props} current={f3} />)
  expect(idle.getAttribute('src')).toContain('three.mp4')
  expect(view.container.querySelector('video.on')).toBe(first)
  fireEvent.click(screen.getByRole('button', { name: '播放' }))
  act(() => vi.advanceTimersByTime(300))
  expect(first.getAttribute('src')).toContain('one.mp4')
  expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled()
  fireEvent.loadedData(idle)
  expect(view.container.querySelector('video.on')).toBe(idle)
  expect(idle.paused).toBe(false)
  expect(first.paused).toBe(true)
})

it('automatically continues to the next playable clip across an unfinished gap', () => {
  const onSelect = vi.fn()
  const view = render(<FragmentPlayer clips={clips} current={f1} onSelect={onSelect}
    clipVideos={{ 1: '/static/one.mp4', 3: '/static/three.mp4' }} />)
  fireEvent.click(screen.getByRole('button', { name: '播放' }))
  act(() => vi.advanceTimersByTime(250))
  fireEvent.ended(view.container.querySelector('video.on')!)
  expect(onSelect).toHaveBeenCalledWith('f3')
  view.rerender(<FragmentPlayer clips={clips} current={f3} onSelect={onSelect}
    clipVideos={{ 1: '/static/one.mp4', 3: '/static/three.mp4' }} />)
  expect(screen.getByRole('button', { name: '暂停' })).toBeTruthy()
  expect(view.container.querySelector('video.on')?.getAttribute('src')).toContain('three.mp4')
})

it('stops the previous clip and ignores its late events when selecting an unfinished clip', () => {
  const onSelect = vi.fn()
  const props = { clips, onSelect, clipVideos: { 1: '/static/one.mp4', 3: '/static/three.mp4' } }
  const view = render(<FragmentPlayer {...props} current={f1} />)
  fireEvent.click(screen.getByRole('button', { name: '播放' }))
  const previous = view.container.querySelector('video.on') as HTMLVideoElement
  fireEvent.keyDown(screen.getByLabelText('分镜播放器'), { key: 'ArrowRight' })
  expect(onSelect).toHaveBeenCalledWith('f2')
  view.rerender(<FragmentPlayer {...props} current={f2} />)
  expect(previous.paused).toBe(true)
  previous.currentTime = 8
  fireEvent.timeUpdate(previous)
  fireEvent.ended(previous)
  expect(screen.getByText('00:10/00:30')).toBeTruthy()
  expect(onSelect).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('button', { name: '播放' }))
  expect(onSelect).toHaveBeenLastCalledWith('f3')
})

it('cancels pending autoplay when switching to an unfinished clip before the next video loads', () => {
  const props = { clips, onSelect: vi.fn(), clipVideos: { 1: '/static/one.mp4', 2: '/static/two.mp4' } }
  const view = render(<FragmentPlayer {...props} current={f1} />)
  fireEvent.click(screen.getByRole('button', { name: '播放' }))
  vi.spyOn(HTMLMediaElement.prototype, 'readyState', 'get').mockReturnValue(0)
  fireEvent.ended(view.container.querySelector('video.on')!)
  view.rerender(<FragmentPlayer {...props} current={f2} />)
  const pending = view.container.querySelector('video[src*="two.mp4"]') as HTMLVideoElement
  view.rerender(<FragmentPlayer {...props} current={f3} />)
  fireEvent.loadedData(pending)
  expect(pending.paused).toBe(true)
  expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1)
})

it('keeps a user-paused video paused when polling refreshes unchanged media', () => {
  const props = { clips, current: f1, onSelect: vi.fn(), clipVideos: { 1: '/static/one.mp4' } }
  const view = render(<FragmentPlayer {...props} />)
  fireEvent.click(screen.getByRole('button', { name: '播放' }))
  fireEvent.click(screen.getByRole('button', { name: '暂停' }))
  view.rerender(<FragmentPlayer {...props} clips={[...clips]} clipVideos={{ ...props.clipVideos }} />)
  expect(screen.getByRole('button', { name: '播放' })).toBeTruthy()
})

it('fits codec-rounded portrait dimensions without letterboxing or cropping', () => {
  const view = render(<FragmentPlayer clips={clips} current={f1} onSelect={vi.fn()}
    clipVideos={{ 1: '/static/one.mp4', 2: '/static/two.mp4' }} />)
  const video = view.container.querySelector('video.on') as HTMLVideoElement
  Object.defineProperties(video, {
    videoWidth: { value: 720 },
    videoHeight: { value: 1260 },
  })
  fireEvent.loadedMetadata(video)
  expect((view.container.querySelector('.sf-player') as HTMLElement).style.aspectRatio).toBe('720 / 1260')
  expect(video.style.objectFit).not.toBe('cover')
})

it('uses the project ratio until the actual video dimensions are known', () => {
  const view = render(<FragmentPlayer clips={clips} current={f1} onSelect={vi.fn()}
    ratio="16:9" clipVideos={{ 1: '/static/one.mp4' }} />)
  const frame = view.container.querySelector<HTMLElement>('.sf-player')!
  expect(frame.style.aspectRatio).toBe('16 / 9')
  const video = view.container.querySelector('video.on') as HTMLVideoElement
  Object.defineProperties(video, {
    videoWidth: { value: 405 },
    videoHeight: { value: 720 },
  })
  fireEvent.loadedMetadata(video)
  expect(frame.style.aspectRatio).toBe('405 / 720')
  expect(view.container.querySelector<HTMLElement>('.sf-fplayer')?.style.getPropertyValue('--sf-ar')).toBe('0.5625')
})

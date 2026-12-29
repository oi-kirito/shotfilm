import { expect, it } from 'vitest'
import { clipRenderRequest } from './clipRenderRequest'

const settings = { model_str: 'ag2:agnes-video-2.5-flash', resolution: '720p' }

it('forces a completed single shot through the rerender endpoint', () => {
  expect(clipRenderRequest('p', 'e2', ['shot12'], true, settings)).toEqual({
    path: '/projects/p/episodes/e2/fragments/shot12/render',
    body: settings,
  })
})

it('renders a stale shot through the scoped episode route with project image settings', () => {
  expect(clipRenderRequest('p', 'e2', ['shot12'], false, settings)).toEqual({
    path: '/projects/p/episodes/e2/render',
    body: { fragment_ids: ['shot12'], reset: false, mode: 'video', allow_independent_start: true, ...settings },
  })
})

it('submits only the selected unfinished shot, preserving other videos', () => {
  expect(clipRenderRequest('p', 'e2', ['shot13'], false, settings)).toEqual({
    path: '/projects/p/episodes/e2/render',
    body: { fragment_ids: ['shot13'], reset: false, mode: 'video', allow_independent_start: true, ...settings },
  })
})

it('resets every member when rerendering a completed multi-shot clip', () => {
  expect(clipRenderRequest('p', 'e2', ['shot12', 'shot13'], true, settings)).toEqual({
    path: '/projects/p/episodes/e2/render',
    body: { fragment_ids: ['shot12', 'shot13'], reset: true, mode: 'video', allow_independent_start: true, ...settings },
  })
})

it('rejects an empty selection instead of submitting the entire episode', () => {
  expect(() => clipRenderRequest('p', 'e2', [], true, settings)).toThrow('没有可生成的镜头')
})

it('validates a retry against the confirmed version even for a single shot', () => {
  const retry = { ...settings, follow_chain: false, failed_clip_versions: { target: 7 } }
  expect(clipRenderRequest('p', 'e2', ['shot12'], true, retry)).toEqual({
    path: '/projects/p/episodes/e2/render',
    body: { fragment_ids: ['shot12'], reset: true, mode: 'video', allow_independent_start: true, ...retry },
  })
})

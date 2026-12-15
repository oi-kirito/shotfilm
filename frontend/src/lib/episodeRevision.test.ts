import { expect, it } from 'vitest'
import { revisedEpisodeClips } from './episodeRevision'

it('selects stale videos and unfinished revision shots, not unrelated pending or completed clips', () => {
  const clips = [
    { id: 'old', video_status: 'stale', shots: [] },
    { id: 'new', video_status: 'pending', shots: [{ revision_note: '补回证据镜' }] },
    { id: 'retry', video_status: 'failed', shots: [{ revision_note: '修正伤势' }] },
    { id: 'unrelated', video_status: 'pending', shots: [] },
    { id: 'done', video_status: 'ready', shots: [{ revision_note: '修正伤势' }] },
  ]
  expect(revisedEpisodeClips(clips).map((clip) => clip.id)).toEqual(['old', 'new', 'retry'])
})

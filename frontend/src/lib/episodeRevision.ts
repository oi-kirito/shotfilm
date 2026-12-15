import type { Clip } from './types'

export function revisedEpisodeClips<T extends Pick<Clip, 'video_status' | 'shots'>>(clips: T[]): T[] {
  return clips.filter((clip) =>
    clip.video_status === 'stale' ||
    (clip.video_status !== 'ready' && clip.shots.some((shot) => Boolean(shot.revision_note))),
  )
}

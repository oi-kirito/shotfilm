import type { Junction } from '../../components/ClipJunction'
import { clipOutputReady } from '../../lib/comicQuality'
import type { Clip, Fragment } from '../../lib/types'

type Boundary = Pick<Junction, 'kind' | 'breakpoint' | 'follows_previous' | 'invalidated_by_previous'>

export function takesPreviousTail(junction?: Boundary) {
  return !!junction && !junction.breakpoint && (junction.follows_previous ?? junction.kind === 'continuous')
}

/** 在每个选区前检查尾帧。跨过未选区时，前面刚重出的片段也可能让这个尾帧过期。 */
export function selectionImpact(
  ordered: Clip[], selected: Set<string>, continuous: boolean,
  junctions: Record<string, Boundary>, fragments: Fragment[],
) {
  const skipped: Clip[] = []
  const independent: { clip: Clip; previous: Clip }[] = []
  const byId = new Map(fragments.map(f => [f.id, f]))
  const members = (clip: Clip) => clip.source_segment_ids.map(id => byId.get(id)).filter((f): f is Fragment => !!f)
  let affected = false
  for (const [index, clip] of ordered.entries()) {
    const junction = junctions[clip.id]
    if (selected.has(clip.id)) {
      const previous = ordered[index - 1]
      if (previous && !selected.has(previous.id) && takesPreviousTail(junction) &&
          (affected || !clipOutputReady(previous, members(previous)))) {
        independent.push({ clip, previous })
      }
      if (continuous) break // 其余间隔由连续生成补齐
      affected = true
    } else {
      affected = affected && !!junction && !junction.breakpoint &&
        (junction.invalidated_by_previous ?? takesPreviousTail(junction))
      if (affected && clip.video_status !== 'stale' &&
          (clip.video_url || members(clip).some(f => f.video_url))) skipped.push(clip)
    }
  }
  return { skipped, independent }
}

import type { Clip, Fragment } from './types'

type Window = { start: number; end: number }
export type ShotReplay = Window & { index: number; label: string }

/** 与后端 _clip_script 对齐。拆镜或并镜后旧稿数量不再匹配，台词下标指向新的原始分镜。 */
export function voiceShots(shots: Clip['shots'], fragments: Fragment[]) {
  return fragments.length && fragments.length !== shots.length ? [] : shots
}

/** 分镜时间是计划切点。整集时间码从本片段第一镜起算，缺时长的旧稿不猜位置。 */
export function shotWindows(shots: Clip['shots'], fragments: Pick<Fragment, 'duration_sec'>[]): (Window | null)[] {
  const origin = Number(shots[0]?.start_sec ?? 0)
  const aligned = !shots.length || shots.length === fragments.length
  let cursor = 0
  return (shots.length ? shots : fragments).map((_, i) => {
    const shot = shots[i]
    const start = shot?.start_sec != null ? Number(shot.start_sec) - origin : cursor
    const duration = shot?.duration_sec ?? shot?.duration ?? (aligned ? fragments[i].duration_sec : null)
    const end = shot?.end_sec != null ? Number(shot.end_sec) - origin : start + Number(duration)
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) {
      cursor = NaN
      return null
    }
    cursor = end
    return { start, end }
  })
}

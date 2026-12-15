import type { Clip, Fragment } from './types'

export function clipOutputReady(clip: Clip | undefined, fragments: Fragment[]) {
  if (clip && clip.video_status !== 'ready') return false
  return !!clip?.video_url || (
    fragments.length > 0 && fragments.every(
      (fragment) => !!fragment.video_url && fragment.status === 'ready',
    )
  )
}

export function clipReviewLabel(clip: Clip | undefined, fragments: Fragment[]) {
  const reviews = clip?.video_url
    ? [clip.quality_review]
    : fragments.filter((fragment) => fragment.video_url).map((fragment) => fragment.quality_review)
  if (reviews.some((review) => review?.status === 'failed')) return '验收未过'
  const complete = !!clip?.video_url || (
    fragments.length > 0 && fragments.every((fragment) => !!fragment.video_url)
  )
  return complete && reviews.length > 0 && reviews.every((review) => review?.status === 'passed')
    ? '已验收' : '待复核'
}

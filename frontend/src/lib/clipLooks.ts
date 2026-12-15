/* 11-28：片段里某个角色实际用哪套形象（和后端 services/clip_looks.py 同一套规则）：
   片段手动选的 → 形象规划按所在集自动选 → 素材的当前形象。 */
import type { AssetLook, Clip, LookPlan, ProjectAsset } from './types'

export type ClipLook = { look: AssetLook | null; plan: LookPlan | null; voicePlan: LookPlan | null; manual: boolean }

function stageAt(plans: LookPlan[], episodeIndex?: number | null): LookPlan | null {
  if (!plans.length || episodeIndex == null) return null
  const started = plans.filter((p) => (p.from_episode || 1) <= episodeIndex)
  const pick = (list: LookPlan[], better: (a: number, b: number) => boolean) =>
    list.reduce((best, p) => (better(p.from_episode || 1, best.from_episode || 1) ? p : best), list[0])
  return started.length ? pick(started, (a, b) => a > b) : pick(plans, (a, b) => a < b)
}

export function clipLookOf(asset: ProjectAsset, clip: Clip | null | undefined, episodeIndex?: number | null): ClipLook {
  if (!clip || asset.kind !== 'character') return { look: null, plan: null, voicePlan: null, manual: false }
  const looks = asset.looks || []
  const plans = asset.look_plans || []
  const voicePlan = stageAt(plans, episodeIndex)
  const plan = stageAt(plans.filter(p => looks.some(l => l.id === p.look_id)), episodeIndex)
  const chosen = clip.asset_looks?.[asset.id]
  if (chosen) {
    const look = looks.find((l) => l.id === chosen.look) || looks.find((l) => l.url === chosen.url) || null
    if (look) {
      const matches = plans.filter(p => p.look_id === look.id)
      return { look, plan, voicePlan: stageAt(matches, episodeIndex) || matches[0] || voicePlan, manual: true }
    }
  }
  return { look: looks.find(l => l.id === plan?.look_id) || null, plan, voicePlan, manual: false }
}

import type { ProjectAsset } from './types'

export type AssetStaleReason = {
  kind: 'style' | 'prompt'
  /* 卡片角标上的短字 */
  short: string
  /* 详情面板 / 悬停说明里的完整一句 */
  text: string
}

/**
 * 素材已有图，但图和当前设定对不上时给出原因；对得上返回 null。
 * - style：后端 style_stale，素材出图提示词里的风格段 ≠ 项目当前生效风格；
 * - prompt：有图但 status=pending，说明提示词 / 描述 / 风格改过（后端改完会打回 pending），
 *   图还是按旧提示词出的。U24 实测：项目改成写实后提示词已重拼，旧国漫图只能靠这一条标出来。
 * 只做提示，不自动重出图（会花钱）。
 */
export function assetImageStale(asset: Pick<ProjectAsset, 'image_url' | 'status' | 'style_stale'>): AssetStaleReason | null {
  if (!asset.image_url) return null
  if (asset.style_stale) {
    return { kind: 'style', short: '需重新生成', text: '风格与项目不一致，建议重新生成' }
  }
  if (asset.status === 'pending') {
    return { kind: 'prompt', short: '需重新生成', text: '提示词已更新，图还是旧的，建议重新生成' }
  }
  return null
}

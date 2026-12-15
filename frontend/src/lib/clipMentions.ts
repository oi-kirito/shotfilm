import type { ProjectAsset } from './types'

// 画布和工坊共用。正式名优先，别名只能指向一个素材。
// 无图或有歧义的长名称也要占位，避免 @林老头土屋 被当成 @林老头。
export function clipMentionNames(assets: ProjectAsset[]) {
  const names = new Map<string, ProjectAsset | null>()
  for (const asset of assets) {
    if (!asset.name?.trim()) continue
    for (const alias of asset.aliases || []) {
      if (!alias) continue
      const owner = names.get(alias)
      names.set(alias, owner === undefined || owner?.id === asset.id ? asset : null)
    }
  }
  for (const asset of assets) {
    const name = asset.name?.trim()
    if (name) names.set(name, asset)
  }
  return names
}

// 仅解除图片绑定。保留人物、场景和道具在正文中的名称，避免改写动作和台词。
export function unlinkClipAsset(text: string, assets: ProjectAsset[], assetId: string) {
  const names = clipMentionNames(assets)
  const longestFirst = [...names.keys()].sort((a, b) => b.length - a.length)
  return text.replace(/@/g, (at, index: number) => {
    const name = longestFirst.find(key => text.startsWith(key, index + 1))
    return name && names.get(name)?.id === assetId ? '' : at
  }).split(`[creative-asset:${assetId}]`).join('')
}

import type { Asset, ProjectAsset } from './types'

const byName = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })

export function matchMentionImages<T extends Pick<Asset, 'title' | 'source_prompt'>>(images: T[], query: string) {
  const term = query.trim().toLowerCase()
  if (!term) return images
  const hits = []
  for (const image of images) {
    const title = image.title?.trim().toLowerCase() || ''
    const rank = title === term ? 0 : title.startsWith(term) ? 1 : title.includes(term) ? 2 : 3
    if (rank === 3 && !image.source_prompt?.toLowerCase().includes(term)) continue
    hits.push({ image, rank, title })
  }
  return hits.sort((a, b) => a.rank - b.rank || byName.compare(a.title, b.title)).map(hit => hit.image)
}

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
  const formal = new Set<string>()
  for (const asset of assets) {
    const name = asset.name?.trim()
    if (!name) continue
    names.set(name, formal.has(name) && names.get(name)?.id !== asset.id ? null : asset)
    formal.add(name)
  }
  return names
}

// H3 的 <d> 中是逐字口播，@ 不是图片引用。编辑到一半时也不要弹素材菜单。
export function inSpokenLine(text: string, at: number) {
  const start = text.lastIndexOf('<d>', at)
  return start >= 0 && start > text.lastIndexOf('</d>', at)
}

// 新增和移除都按同一套规则识别正文引用，保留同名前缀、歧义别名和逐字口播。
function mapClipMentions(text: string, assets: ProjectAsset[], visit: (id: string, marker: string) => string) {
  const names = clipMentionNames(assets)
  const longestFirst = [...names.keys()].sort((a, b) => b.length - a.length)
  return text.replace(/@|\[creative-asset:([^\]]+)\]/g, (at, id: string | undefined, index: number) => {
    if (inSpokenLine(text, index)) return at
    if (id) return visit(id, at)
    const name = longestFirst.find(key => text.startsWith(key, index + 1))
    const owner = name && names.get(name)
    return owner ? visit(owner.id, at) : at
  })
}

export function unlinkClipAsset(text: string, assets: ProjectAsset[], assetId: string) {
  return mapClipMentions(text, assets, (id, marker) => id === assetId ? '' : marker)
}

export function clipMentionIds(text: string, assets: ProjectAsset[]) {
  const ids = new Set<string>()
  mapClipMentions(text, assets, (id, marker) => {
    ids.add(id)
    return marker
  })
  return ids
}

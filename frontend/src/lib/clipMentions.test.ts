import { expect, it } from 'vitest'
import type { ProjectAsset } from './types'
import { unlinkClipAsset } from './clipMentions'

const assets = [
  { id: 'lin', name: '林老头', aliases: ['老林', '店主'] },
  { id: 'room', name: '林老头土屋堂屋' },
  { id: 'other', name: '阿梅', aliases: ['店主'] },
] as ProjectAsset[]

it('解除同一素材的所有引用，保留正文、同名前缀场景、歧义别名和其他标记', () => {
  const text = 'Scene: @林老头土屋堂屋\n@林老头看向@店主，@老林说：“林老头。”\n林老头[creative-asset:lin] @林老头 阿梅[creative-asset:other]'
  expect(unlinkClipAsset(text, assets, 'lin')).toBe(
    'Scene: @林老头土屋堂屋\n林老头看向@店主，老林说：“林老头。”\n林老头 林老头 阿梅[creative-asset:other]',
  )
})

it('移除只在参考图列表里绑定的图不改正文', () => {
  const text = '林老头进屋。@阿梅坐下。'
  expect(unlinkClipAsset(text, assets, 'lin')).toBe(text)
})

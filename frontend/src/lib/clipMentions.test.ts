import { expect, it } from 'vitest'
import type { ProjectAsset } from './types'
import { clipMentionIds, clipMentionNames, matchMentionImages, unlinkClipAsset } from './clipMentions'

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

it('口播内容不参与图片解绑，正式名重复时避免按素材顺序随意选人', () => {
  const original = '<d>[Chinese]请@老林，\n有空@林老头。</d>'
  expect(unlinkClipAsset('@老林招手。' + original + '@林老头微笑。', assets, 'lin'))
    .toBe('老林招手。' + original + '林老头微笑。')
  const another = { ...assets[0], id: 'other-lin', aliases: ['店主', '林伯'] }
  expect(clipMentionNames([...assets, another]).get('林老头')).toBeNull()
  expect(clipMentionNames([another, ...assets]).get('林老头')).toBeNull()
  expect(clipMentionNames([...assets, another]).get('林伯')).toBe(another)
  expect(clipMentionNames([...assets, { ...another, name: '老林' }]).get('老林')?.id).toBe('other-lin')
})

it('添加时去重按实际素材判断，口播里的名字不占图位', () => {
  expect([...clipMentionIds('@林老头土屋堂屋 @店主 <d>联系@老林</d> 阿梅[creative-asset:other]', assets)])
    .toEqual(['room', 'other'])
  expect([...clipMentionIds('@老林 老名字[creative-asset:lin] @林老头', assets)]).toEqual(['lin'])
})

it('移除只在参考图列表里绑定的图不改正文', () => {
  const text = '林老头进屋。@阿梅坐下。'
  expect(unlinkClipAsset(text, assets, 'lin')).toBe(text)
})

it('空查询保留最近顺序，搜索先找准名字，再按编号选图，提示词命中排在最后', () => {
  const images = ['小林', '林10', '雨夜', '林2', '林', '雨巷'].map((title, index) => ({
    title, source_prompt: title === '雨夜' ? '林在等车' : '', created_at: '2026-01-01T00:00:0' + (5 - index) + 'Z',
  }))
  expect(matchMentionImages(images, '').map(a => a.title)).toEqual(['小林', '林10', '雨夜', '林2', '林', '雨巷'])
  expect(matchMentionImages(images, '林').map(a => a.title)).toEqual(['林', '林2', '林10', '小林', '雨夜'])
  expect(images[0].title).toBe('小林')
})

it('连续上传跨秒后，同一组文件也按名称稳定排列', () => {
  const images = [{ title: 'Test-b.webp', source_prompt: null }, { title: 'test-a.webp', source_prompt: null }]
  expect(matchMentionImages(images, 'TEST-')).toEqual([images[1], images[0]])
})

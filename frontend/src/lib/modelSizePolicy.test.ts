// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import {
  GENERATION_UNKNOWN_HINT, allowedTiers, arkAllowedTiers, arkEffectiveTier, arkPixelRange, arkTierPixels, effectiveTier,
  fallbackPixels, generationFromModelId, normalizeGeneration, pickModel, seedreamGenerationOf, sizeDecidedByModel,
  sizePixelsOf, tierFits, tierPixels, tierTitle,
} from './modelSizePolicy'
import type { SizePixels } from './modelSizePolicy'
import type { ModelItem } from './types'

const model = (model_str: string, capabilities: Record<string, unknown> = {}, extra: Partial<ModelItem> = {}) =>
  ({ model_str, name: model_str, capabilities, is_default: false, ...extra }) as ModelItem

describe('sizeDecidedByModel', () => {
  it('grsai 协议的图像模型尺寸由模型决定', () => {
    expect(sizeDecidedByModel(model('grsai:gpt-image-2.6', { image_protocol: 'grsai' }))).toBe(true)
  })
  it('条目显式 size_policy=ratio_only 也算', () => {
    expect(sizeDecidedByModel(model('x:y', { size_policy: 'ratio_only' }))).toBe(true)
  })
  it('不看模型名：名字像 gpt-image 但协议不是 grsai 的照常给档位', () => {
    expect(sizeDecidedByModel(model('openai:gpt-image-2', { image_protocol: 'openai' }))).toBe(false)
  })
  it('没有模型 / 没有 capabilities 时不改档位', () => {
    expect(sizeDecidedByModel(undefined)).toBe(false)
    expect(sizeDecidedByModel({ capabilities: undefined } as unknown as ModelItem)).toBe(false)
  })
})

describe('pickModel', () => {
  it('个人模型仅在用户指定时提供尺寸，不能当作默认模型', () => {
    const personal = model('gemini-personal:gemini-web-image')
    expect(pickModel([personal], '')).toBeUndefined()
    expect(pickModel([personal], personal.model_str)).toBe(personal)
  })
  const list = [model('a:1'), model('b:2', {}, { is_winner: true }), model('c:3', {}, { is_default: true })]
  it('有值按 model_str 找', () => {
    expect(pickModel(list, 'c:3')?.model_str).toBe('c:3')
    expect(pickModel(list, 'zz')).toBeUndefined()
  })
  it('空值按兜底口径取 is_winner', () => {
    expect(pickModel(list, '')?.model_str).toBe('b:2')
    expect(pickModel([model('a:1'), model('c:3', {}, { is_default: true })], '')?.model_str).toBe('c:3')
  })
})

/* B1-B（11-25 打磨 5）：方舟档位按长边 1024/2048/4096，和后端 services/ark_image_size.py 同一算法 */
describe('方舟档位按长边', () => {
  const RATIOS = ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '21:9']

  it('不夹范围时长边就是档位', () => {
    expect(fallbackPixels('1K', '1:1')).toBe('1024x1024')
    expect(fallbackPixels('2K', '16:9')).toBe('2048x1152')
    expect(fallbackPixels('2K', '9:16')).toBe('1152x2048')
    expect(fallbackPixels('4K', '4:3')).toBe('4096x3072')
    expect(fallbackPixels('2K', '3:2')).toBe('2048x1360')
    expect(fallbackPixels('2K', '21:9')).toBe('2048x880')
    for (const tier of ['1K', '2K', '4K']) {
      for (const ratio of RATIOS) {
        const [w, h] = fallbackPixels(tier, ratio).split('x').map(Number)
        expect(Math.max(w, h)).toBe({ '1K': 1024, '2K': 2048, '4K': 4096 }[tier])
        expect(w % 16).toBe(0)
        expect(h % 16).toBe(0)
      }
    }
  })

  it('按 Seedream 官方范围夹（和后端表一致）', () => {
    const s4 = arkPixelRange('doubao-seedream-4-0-20260415')
    const s5 = arkPixelRange('doubao-seedream-5-0-flash-260915')
    expect(s4).toEqual([921600, 16777216])
    expect(s5).toEqual([921600, 4624220])
    expect(arkPixelRange('ep-123')).toEqual([0, 0])
    expect(arkPixelRange('x', { min_image_pixels: 1, max_image_pixels: 2 })).toEqual([1, 2])
    expect(fallbackPixels('1K', '16:9', s4)).toBe('1280x720')
    expect(fallbackPixels('1K', '4:3', s4)).toBe('1120x832')
    expect(fallbackPixels('1K', '21:9', s4)).toBe('1488x624')
    expect(fallbackPixels('4K', '1:1', s5)).toBe('2144x2144')
    expect(fallbackPixels('4K', '16:9', s5)).toBe('2864x1600')
    expect(fallbackPixels('4K', '1:1', s4)).toBe('4096x4096')
    for (const range of [s4, s5]) {
      for (const tier of ['1K', '2K', '4K']) {
        for (const ratio of RATIOS) {
          const hit = arkTierPixels(tier, ratio, range[0], range[1])!
          const area = hit.px[0] * hit.px[1]
          expect(area).toBeGreaterThanOrEqual(range[0])
          expect(area).toBeLessThanOrEqual(range[1])
        }
      }
    }
  })

  it('档位以外的值不按长边算', () => {
    expect(arkTierPixels('3K', '1:1')).toBeNull()
    expect(arkTierPixels('2K', '宽屏')).toBeNull()
    expect(fallbackPixels('2K', '宽屏')).toBe('')
  })

  it('兜底模式按模型 id 算并在悬停里说明放大 / 缩小', () => {
    const info = sizePixelsOf(model('ark:doubao-seedream-5-0-flash-260915', {}, {
      provider_key: 'ark', model_name: 'doubao-seedream-5-0-flash-260915', specs: {},
    }))!
    expect(info.mode).toBe('exact')
    expect(tierPixels(info, '2K', '16:9')).toBe('2048×1152')
    /* 打磨 6：5.x 没有 4K，老设置里的 4K 按 2K 标（和出图一致） */
    expect(tierPixels(info, '4K', '1:1')).toBe('2048×2048')
    expect(tierTitle(info, '4K', '1:1')).toBe('Seedream 5.0 没有 4K 档，按 2K 出图：2K 档、1:1 画幅实际出图 2048×2048')
    expect(tierTitle(info, '1K', '16:9')).toContain('放大')
    /* 超上限缩小的情况用自定义范围测 */
    const small = sizePixelsOf(model('ark:custom', { min_image_pixels: 1, max_image_pixels: 4624220 }, {
      provider_key: 'ark', model_name: 'custom', specs: {},
    }))!
    expect(tierTitle(small, '2K', '21:9')).toBe('2K 档、21:9 画幅实际出图 2048×880')
    const tight = sizePixelsOf(model('ark:custom', { min_image_pixels: 1, max_image_pixels: 1048576 }, {
      provider_key: 'ark', model_name: 'custom', specs: {},
    }))!
    expect(tierTitle(tight, '1K', '1:1')).toBe('1K 档、1:1 画幅实际出图 1024×1024')
    const shrink = { mode: 'exact', pixel_range: [0, 1000000] } as SizePixels
    expect(tierTitle(shrink, '1K', '1:1')).toContain('缩小')
    expect(tierTitle(info, '2K', '16:9')).toBe('2K 档、16:9 画幅实际出图 2048×1152')
  })

  it('后端给的 adjusted 直接用', () => {
    const info: SizePixels = {
      mode: 'exact', table: { '1K': { '16:9': '1280x720' } }, adjusted: { '1K': { '16:9': '1024x576' } },
    }
    expect(tierPixels(info, '1K', '16:9')).toBe('1280×720')
    expect(tierTitle(info, '1K', '16:9')).toBe('1K 档、16:9 画幅实际出图 1280×720（按长边应为 1024×576，低于这个模型的最小尺寸，已按比例放大）')
  })

  it('grsai 口径不变', () => {
    const info = sizePixelsOf(model('grsai:gpt-image-2', { image_protocol: 'grsai' }, { provider_key: 'grsai', specs: {} }))!
    expect(info.mode).toBe('model_decides')
    expect(tierPixels(info, '1K', '1:1')).toBe('')
  })
})

/* 打磨 6（11-25 用户拍板）：Seedream 5.x 去掉 4K + 模型条目上可选「Seedream 版本」，和后端 ark_image_size.py 一致 */
describe('Seedream 版本与档位', () => {
  const S4 = 'doubao-seedream-4-0-20260415'
  const S5 = 'doubao-seedream-5-0-flash-260915'
  const S55 = 'doubao-seedream-5-5-261001'
  const arkModel = (name: string, caps: Record<string, unknown> = {}) =>
    sizePixelsOf(model(`ark:${name}`, caps, { provider_key: 'ark', model_name: name, specs: {} }))!

  it('认代际：选的优先，其次模型 id', () => {
    expect(seedreamGenerationOf(S4)).toEqual(['4.0', 'model_id'])
    expect(seedreamGenerationOf(S5)).toEqual(['5.0', 'model_id'])
    expect(seedreamGenerationOf(S55)).toEqual(['5.5', 'model_id'])
    expect(seedreamGenerationOf('ep-123')).toEqual(['', ''])
    expect(seedreamGenerationOf('ep-123', { seedream_generation: '5' })).toEqual(['5.0', 'setting'])
    expect(seedreamGenerationOf(S5, { seedream_generation: '4.0' })).toEqual(['4.0', 'setting'])
    expect(seedreamGenerationOf('ep-123', { seedream_generation: 'auto' })).toEqual(['', ''])
    expect(generationFromModelId('doubao-seedream-5-5-x')).toBe('5.5')
    expect(normalizeGeneration(' 5.5 ')).toBe('5.5')
    expect(normalizeGeneration('9.9')).toBe('')
  })

  it('像素范围：选了版本就按那一代（压过 capabilities 里的数）', () => {
    expect(arkPixelRange('ep-1', { seedream_generation: '5.5' })).toEqual([921600, 4624220])
    expect(arkPixelRange(S5, { seedream_generation: '4.0', min_image_pixels: 921600, max_image_pixels: 4624220 })).toEqual([921600, 16777216])
    expect(arkPixelRange(S4, { min_image_pixels: 1, max_image_pixels: 2 })).toEqual([1, 2])
  })

  it('档位规则：上限装得下长边 × 长边才留', () => {
    expect(tierFits('4K', 4096 * 4096)).toBe(true)
    expect(tierFits('4K', 4624220)).toBe(false)
    expect(tierFits('2K', 4624220)).toBe(true)
    expect(tierFits('4K', 0)).toBe(true)
    expect(arkAllowedTiers(['1K', '2K', '4K'], 4624220)).toEqual(['1K', '2K'])
    expect(arkAllowedTiers(['1K', '2K', '4K'], 16777216)).toEqual(['1K', '2K', '4K'])
    expect(arkAllowedTiers(['4K'], 4624220)).toEqual(['2K'])
    expect(arkEffectiveTier('4K', 4624220)).toBe('2K')
    expect(arkEffectiveTier('4K', 16777216)).toBe('4K')
  })

  it('兜底模式：5.x 只给 1K / 2K，4.0 和认不出的照旧三档', () => {
    const base = ['1K', '2K', '4K']
    expect(allowedTiers(arkModel(S5), base)).toEqual(['1K', '2K'])
    expect(allowedTiers(arkModel(S55), base)).toEqual(['1K', '2K'])
    expect(allowedTiers(arkModel('ep-1', { seedream_generation: '5.0' }), base)).toEqual(['1K', '2K'])
    expect(allowedTiers(arkModel(S4), base)).toEqual(base)
    expect(allowedTiers(arkModel('ep-1'), base)).toEqual(base)
    expect(effectiveTier(arkModel(S5), '4K')).toBe('2K')
    expect(effectiveTier(arkModel(S4), '4K')).toBe('4K')
  })

  it('后端给了 tiers / tier_fallback 就按后端', () => {
    const info: SizePixels = {
      mode: 'exact', tiers: ['1K', '2K'], tier_fallback: { '4K': '2K' }, seedream_generation: '5.0',
      table: { '1K': { '16:9': '1280x720' }, '2K': { '16:9': '2048x1152' } },
    }
    expect(allowedTiers(info, ['1K', '2K', '4K'])).toEqual(['1K', '2K'])
    expect(allowedTiers(info, ['2K', '4K'])).toEqual(['2K'])
    expect(allowedTiers(info, ['4K'])).toEqual(['1K', '2K'])
    expect(tierPixels(info, '4K', '16:9')).toBe('2048×1152')
    expect(tierTitle(info, '4K', '16:9')).toBe('Seedream 5.0 没有 4K 档，按 2K 出图：2K 档、16:9 画幅实际出图 2048×1152')
    /* grsai 等非 exact 不动 */
    expect(allowedTiers({ mode: 'model_decides' }, ['1K', '4K'])).toEqual(['1K', '4K'])
    expect(allowedTiers(null, ['1K', '4K'])).toEqual(['1K', '4K'])
  })

  it('认不出版本时提示去设置里选', () => {
    const info = arkModel('ep-20000101000000-demo')
    expect(info.generation_unknown).toBe(true)
    expect(info.note).toBe(GENERATION_UNKNOWN_HINT)
    expect(tierTitle(info, '2K', '16:9')).toBe(`2K 档、16:9 画幅实际出图 2048×1152（${GENERATION_UNKNOWN_HINT}）`)
    expect(arkModel('ep-1', { seedream_generation: '4.0' }).generation_unknown).toBeUndefined()
    expect(arkModel(S5).generation_unknown).toBeUndefined()
  })
})

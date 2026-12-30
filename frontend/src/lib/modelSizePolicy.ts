import { useEffect, useState } from 'react'
import { get } from './api'
import type { ModelItem, ModelsOut } from './types'

/**
 * 出图尺寸是不是「由模型决定」。
 *
 * grsai 的 gpt-image 这类上游不按请求的像素出图（请求 768×768 实际拿到 1024×1024，
 * 请求 1280×720 拿到 1672×941），只认画幅比例。界面上给它们 1K / 2K / 4K 档位会让人以为
 * 选了就能拿到对应尺寸，所以这类模型只给画幅、把档位换成说明。
 *
 * 判断只看模型条目 capabilities，不写死模型名：
 * - `image_protocol === 'grsai'`
 * - 或条目显式写了 `size_policy: 'ratio_only'`（以后别的厂商也这样时在条目上配）
 */
export function sizeDecidedByModel(model?: Pick<ModelItem, 'capabilities'> | null): boolean {
  const caps = (model?.capabilities || {}) as Record<string, unknown>
  return caps.image_protocol === 'grsai' || caps.size_policy === 'ratio_only'
}

/** 桌面模型使用用户自己的登录和额度，只有明确指定时才能使用。 */
export function isPersonalModel(modelStr: string): boolean {
  return /^(gemini-personal|codex-personal):/.test(modelStr)
}

/** 没选模型（空串）时按后端兜底口径取 is_winner，和 ModelPicker 自动选中一致 */
export function pickModel(models: ModelItem[], modelStr: string): ModelItem | undefined {
  if (modelStr) return models.find((m) => m.model_str === modelStr)
  const shared = models.filter(m => !isPersonalModel(m.model_str))
  return shared.find((m) => m.is_winner) || shared.find((m) => m.is_default) || shared[0]
}

export const SIZE_BY_MODEL_LABEL = '自动尺寸'
export const SIZE_BY_MODEL_HINT = '尺寸由模型决定，只按画幅比例出图'

/* ---------------- B1：档位旁边标实际像素 ---------------- */

/**
 * 后端 `/models/available` 在图像模型的 specs 上挂的 `size_pixels`（backend services/image_size_preview.py）。
 * - exact：table 里就是后端真正发给上游的像素。方舟这条路 B1-B（11-25 打磨 5）起按长边换算：
 *   1K / 2K / 4K = 长边 1024 / 2048 / 4096（2K + 16:9 = 2048x1152），再夹到模型的总像素范围；
 *   被夹过的格子在 adjusted 里写着「只按长边算本来是多少」
 * - model_decides：grsai 这类，table 是请求像素，实际以出图结果为准（最小约 1024）
 * - tier / ratio_only：只发档位 / 比例，像素由模型决定，不给数字
 */
export type SizePixels = {
  mode: 'exact' | 'model_decides' | 'tier' | 'ratio_only'
  note?: string
  min_side?: number
  table?: Record<string, Record<string, string>>
  /** 旧版后端（打磨 4）：低于最小尺寸时的请求值 */
  requested?: Record<string, Record<string, string>>
  /** B1-B：被模型像素范围放大 / 缩小过的格子，值是只按长边算出来的像素 */
  adjusted?: Record<string, Record<string, string>>
  /** 模型总像素范围 [最小, 最大]，0 = 不限 */
  pixel_range?: [number, number]
  basis?: 'long_edge'
  /** 打磨 6：这个模型留下的档位（这一代装不下的已去掉，Seedream 5.x 没有 4K） */
  tiers?: string[]
  /** 打磨 6：去掉的档位出图时按哪档，例：{ '4K': '2K' }（老项目里存着 4K 的） */
  tier_fallback?: Record<string, string>
  /** 打磨 6：认出的 Seedream 代际（'4.0' / '5.0' / '5.5'，认不出是空串）和来源 */
  seedream_generation?: string
  generation_source?: 'setting' | 'model_id' | ''
  /** 打磨 6：认不出代际、条目上也没选版本、也没写像素范围 → 档位旁提示去设置里选 */
  generation_unknown?: boolean
}

/*
 * 后端拿不到（还没重启到新版）时的兜底，照抄 backend services/ark_image_size.py：
 * 1K/2K/4K 按长边、短边取 16 的倍数，再按 Seedream 官方总像素范围夹
 * （https://www.volcengine.com/docs/82379/1541523 ：4.0 为 [921600, 16777216]，5.x 为 [921600, 4624220]）。
 * 其它档位仍照抄 handlers/_shared.py 的 size_for（以 2K 为基准）。
 */
export const ARK_LONG_EDGE: Record<string, number> = { '1K': 1024, '2K': 2048, '4K': 4096 }
const ARK_MULTIPLE = 16
const SEEDREAM_MIN_PIXELS = 1280 * 720
const SEEDREAM_4_MAX_PIXELS = 4096 * 4096
const SEEDREAM_5_MAX_PIXELS = 4624220

/*
 * 打磨 6（11-25 用户拍板）：Seedream 各代的官方总像素范围，照抄 backend services/ark_image_size.py 的
 * SEEDREAM_GENERATIONS。设置里方舟图像模型的「Seedream 版本」下拉就用这几个键，
 * 选的值存在模型条目 capabilities 的 `seedream_generation`（空 / 'auto' = 自动识别，按模型 id 认）。
 */
export const SEEDREAM_GENERATION_FIELD = 'seedream_generation'
export const SEEDREAM_GENERATIONS: Record<string, [number, number]> = {
  '4.0': [SEEDREAM_MIN_PIXELS, SEEDREAM_4_MAX_PIXELS],
  '5.0': [SEEDREAM_MIN_PIXELS, SEEDREAM_5_MAX_PIXELS],
  '5.5': [SEEDREAM_MIN_PIXELS, SEEDREAM_5_MAX_PIXELS],
}
export const GENERATION_UNKNOWN_HINT = '认不出 Seedream 版本，请在设置里选择'

/** '5' / '5.0' / ' 5.5 ' → '5.0' / '5.5'；'auto'、空、不认识的值 → ''（= 自动识别）。和后端 normalize_generation 一致 */
export function normalizeGeneration(value: unknown): string {
  let text = String(value ?? '').trim().toLowerCase()
  if (text.startsWith('seedream')) text = text.slice('seedream'.length).trim()
  if (!text || text === 'auto') return ''
  if (SEEDREAM_GENERATIONS[text]) return text
  if (SEEDREAM_GENERATIONS[`${text}.0`]) return `${text}.0`
  return ''
}

/** 按上游模型 id 认代际（5.5 要先于 5 判断） */
export function generationFromModelId(modelName: string | undefined): string {
  const name = String(modelName || '')
  if (/seedream[-_]?4/i.test(name)) return '4.0'
  if (/seedream[-_]?5[-_.]5/i.test(name)) return '5.5'
  if (/seedream[-_]?5/i.test(name)) return '5.0'
  return ''
}

/** [代际, 来源]：条目上选的优先（'setting'），其次按模型 id（'model_id'），都认不出是 ['', ''] */
export function seedreamGenerationOf(
  modelName: string | undefined, caps?: Record<string, unknown> | null,
): [string, 'setting' | 'model_id' | ''] {
  const chosen = normalizeGeneration(caps?.[SEEDREAM_GENERATION_FIELD])
  if (chosen) return [chosen, 'setting']
  const byId = generationFromModelId(modelName)
  return byId ? [byId, 'model_id'] : ['', '']
}

/** 这一档留不留：上限装得下「长边 × 长边」才留（5.x 的 4K 装不下）；上限为 0（不限）全留 */
export function tierFits(tier: string, maxPixels: number): boolean {
  const edge = ARK_LONG_EDGE[(tier || '').trim().toUpperCase()]
  if (!edge || !maxPixels) return true
  return edge * edge <= maxPixels
}

/** 装不下的档位往下退到装得下的最大一档（5.x 的 4K → 2K），和后端 ark_effective_tier 一致 */
export function arkEffectiveTier(tier: string, maxPixels: number): string {
  const key = (tier || '').trim().toUpperCase()
  if (!ARK_LONG_EDGE[key] || tierFits(key, maxPixels)) return key
  const lower = Object.keys(ARK_LONG_EDGE)
    .filter((t) => ARK_LONG_EDGE[t] < ARK_LONG_EDGE[key] && tierFits(t, maxPixels))
    .sort((a, b) => ARK_LONG_EDGE[b] - ARK_LONG_EDGE[a])
  if (lower.length) return lower[0]
  return Object.keys(ARK_LONG_EDGE).sort((a, b) => ARK_LONG_EDGE[a] - ARK_LONG_EDGE[b])[0]
}

/** 去掉装不下的档位（保持顺序）；全去光时留最小那档退到的档位。和后端 ark_allowed_tiers 一致 */
export function arkAllowedTiers(tiers: string[], maxPixels: number): string[] {
  const raw = tiers.map((t) => String(t || '').trim()).filter(Boolean)
  const kept = raw.filter((t) => tierFits(t, maxPixels))
  if (kept.length || !raw.length) return kept
  const smallest = raw.reduce((a, b) => ((ARK_LONG_EDGE[b.toUpperCase()] || 0) < (ARK_LONG_EDGE[a.toUpperCase()] || 0) ? b : a))
  return [arkEffectiveTier(smallest, maxPixels)]
}

const RATIO_WH: Record<string, [number, number]> = {
  '1:1': [1024, 1024],
  '4:3': [1152, 864],
  '3:4': [864, 1152],
  '16:9': [1280, 720],
  '9:16': [720, 1280],
  '3:2': [1216, 832],
  '2:3': [832, 1216],
  '21:9': [1344, 576],
}

/** Python 的 round() 是「四舍六入五成双」，这里保持一致，免得 .5 的情况前后端差 8 像素 */
function roundHalfEven(x: number): number {
  const r = Math.round(x)
  return Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r
}

function positiveInt(value: unknown): number {
  const n = Math.trunc(Number(value))
  return Number.isFinite(n) && n > 0 ? n : 0
}

/**
 * 模型总像素范围（和后端 ark_pixel_limits 一致）：条目上选了 Seedream 版本 → 那一代的范围；
 * 否则 capabilities 写了 min/max_image_pixels 就用写的（只写一半时另一半按模型 id 补）；再否则按模型 id 认代际。
 */
export function arkPixelRange(modelName: string | undefined, caps?: Record<string, unknown> | null): [number, number] {
  const [generation, source] = seedreamGenerationOf(modelName, caps)
  if (source === 'setting') return [...SEEDREAM_GENERATIONS[generation]] as [number, number]
  const lo = positiveInt(caps?.min_image_pixels)
  const hi = positiveInt(caps?.max_image_pixels)
  if (lo && hi) return [lo, hi]
  if (generation) {
    const [defLo, defHi] = SEEDREAM_GENERATIONS[generation]
    return [lo || defLo, hi || defHi]
  }
  return [lo, hi]
}

function parseRatio(ratio: string): [number, number] | null {
  const m = /^\s*(\d+)\s*:\s*(\d+)\s*$/.exec(ratio || '')
  if (!m) return null
  const w = Number(m[1])
  const h = Number(m[2])
  return w > 0 && h > 0 ? [w, h] : null
}

const roundTo = (v: number) => Math.max(ARK_MULTIPLE, Math.floor(v / ARK_MULTIPLE + 0.5) * ARK_MULTIPLE)
const ceilTo = (v: number) => Math.max(ARK_MULTIPLE, Math.ceil(v / ARK_MULTIPLE - 1e-9) * ARK_MULTIPLE)
const floorTo = (v: number) => Math.max(ARK_MULTIPLE, Math.floor(v / ARK_MULTIPLE + 1e-9) * ARK_MULTIPLE)

/** 方舟档位 → { px: 实际发出的像素, base: 只按长边算的像素 }；档位不是 1K/2K/4K 或画幅不认识时返回 null */
export function arkTierPixels(
  tier: string, ratio: string, minPixels = 0, maxPixels = 0,
): { px: [number, number]; base: [number, number] } | null {
  const longEdge = ARK_LONG_EDGE[(tier || '').trim().toUpperCase()]
  const pair = parseRatio(ratio)
  if (!longEdge || !pair) return null
  const [rw, rh] = pair
  const base: [number, number] = rw >= rh ? [longEdge, roundTo((longEdge * rh) / rw)] : [roundTo((longEdge * rw) / rh), longEdge]
  const area = base[0] * base[1]
  let px: [number, number] = base
  if (minPixels && area < minPixels) {
    const f = Math.sqrt(minPixels / area)
    px = [ceilTo(base[0] * f), ceilTo(base[1] * f)]
  } else if (maxPixels && area > maxPixels) {
    const f = Math.sqrt(maxPixels / area)
    px = [floorTo(base[0] * f), floorTo(base[1] * f)]
  }
  return { px, base }
}

/** 和后端同一算法：档位 + 画幅 → "2048x1152"；画幅不在表里时返回空串（后端会直接发档位，像素由模型定） */
export function fallbackPixels(tier: string, ratio: string, range?: [number, number]): string {
  const ark = arkTierPixels(tier, ratio, range?.[0] || 0, range?.[1] || 0)
  if (ark) return `${ark.px[0]}x${ark.px[1]}`
  const base = RATIO_WH[(ratio || '').trim()]
  if (!base) return ''
  const w = roundHalfEven(base[0] / 8) * 8
  const h = roundHalfEven(base[1] / 8) * 8
  return `${w}x${h}`
}

function asSizePixels(raw: unknown): SizePixels | null {
  if (!raw || typeof raw !== 'object') return null
  const mode = (raw as { mode?: unknown }).mode
  if (mode !== 'exact' && mode !== 'model_decides' && mode !== 'tier' && mode !== 'ratio_only') return null
  return raw as SizePixels
}

/** 模型的像素说明：优先用后端给的；后端没给时，只对「明显是方舟直发像素」的模型自己算，别的宁可不标 */
export function sizePixelsOf(
  model?: (Pick<ModelItem, 'specs' | 'capabilities' | 'provider_key'> & { model_name?: string }) | null,
): SizePixels | null {
  if (!model) return null
  const fromBackend = asSizePixels((model.specs as Record<string, unknown> | undefined)?.size_pixels)
  if (fromBackend) return fromBackend
  if (sizeDecidedByModel(model)) return { mode: 'model_decides', note: SIZE_BY_MODEL_HINT }
  const caps = (model.capabilities || {}) as Record<string, unknown>
  const key = String(model.provider_key || '').toLowerCase()
  if (!caps.image_protocol && /^(ark|volc)/.test(key)) {
    const range = arkPixelRange(model.model_name, caps)
    const [generation, source] = seedreamGenerationOf(model.model_name, caps)
    const unknown = !range[0] && !range[1]
    return {
      mode: 'exact', basis: 'long_edge', pixel_range: range,
      seedream_generation: generation, generation_source: source,
      ...(unknown ? { generation_unknown: true, note: GENERATION_UNKNOWN_HINT } : {}),
    }
  }
  return null
}

/**
 * 打磨 6：这个模型能选的档位。后端给了 tiers 就按它（和下发的 specs.size 同口径）；
 * 兜底模式按像素范围自己去掉装不下的（5.x 没有 4K）；拿不准时原样返回。
 * `base` 是页面原本的档位列表（specs.size 或写死的 1K/2K/4K），1K/2K/4K 以外的值不动。
 */
export function allowedTiers(info: SizePixels | null, base: readonly string[]): string[] {
  const list = [...base]
  if (!info || info.mode !== 'exact') return list
  if (Array.isArray(info.tiers)) {
    const keep = new Set(info.tiers.map((t) => String(t).toUpperCase()))
    const kept = list.filter((t) => keep.has(t.toUpperCase()) || !ARK_LONG_EDGE[t.toUpperCase()])
    return kept.length ? kept : [...info.tiers]
  }
  if (info.pixel_range) return arkAllowedTiers(list, info.pixel_range[1] || 0)
  return list
}

/** 打磨 6：这一档出图时实际按哪档（5.x 的 4K → 2K）；不调整时原样返回（大写） */
export function effectiveTier(info: SizePixels | null, tier: string): string {
  const key = (tier || '').trim().toUpperCase()
  if (!info || info.mode !== 'exact') return key
  const mapped = info.tier_fallback?.[key]
  if (mapped) return mapped
  if (!info.table && info.pixel_range) return arkEffectiveTier(key, info.pixel_range[1] || 0)
  return key
}

/** "1280x720" → "1280×720" */
export function prettyPixels(px: string): string {
  return px ? px.replace(/x/i, '×') : ''
}

/** 某档位 + 画幅的实际像素（"1280×720"）；不确定时返回空串。只有 exact 才算「实际像素」。 */
export function tierPixels(info: SizePixels | null, tier: string, ratio: string): string {
  if (!info || info.mode !== 'exact') return ''
  /* 打磨 6：这一代没有的档位（5.x 的 4K）按退到的档位（2K）标，和出图时一致 */
  const key = effectiveTier(info, tier)
  const hit = info.table?.[key]?.[(ratio || '').trim()]
  if (hit) return prettyPixels(hit)
  /* 后端给了表但没这一格（画幅不在表里）→ 后端会直接发档位，不编数字；没表（兜底模式）才自己算 */
  if (info.table) return ''
  return prettyPixels(fallbackPixels(key, ratio, info.pixel_range))
}

/** 档位按钮 / 下拉里的文字：「2K · 1280×720」，没像素时就是「2K」 */
export function tierLabel(tier: string, px: string): string {
  return px ? `${tier} · ${px}` : tier
}

/** 悬停说明：这一档实际出多大、为什么 */
export function tierTitle(info: SizePixels | null, tier: string, ratio: string): string {
  if (!info) return ''
  const asked = (tier || '').trim().toUpperCase()
  const eff = effectiveTier(info, asked)
  if (eff !== asked) {
    /* 打磨 6：老项目里存着这一代没有的档位 */
    const who = info.seedream_generation ? `Seedream ${info.seedream_generation} ` : '这个模型'
    const inner = tierTitle(info, eff, ratio)
    return `${who}没有 ${asked} 档，按 ${eff} 出图` + (inner ? `：${inner}` : '')
  }
  const unknownHint = info.generation_unknown ? `（${GENERATION_UNKNOWN_HINT}）` : ''
  const px = tierPixels(info, tier, ratio)
  if (px) {
    const key = (tier || '').toUpperCase()
    const r = (ratio || '').trim()
    let base = info.adjusted?.[key]?.[r]
    if (!base && !info.table && info.pixel_range) {
      /* 兜底模式：自己判断这一格有没有被模型范围夹过 */
      const hit = arkTierPixels(key, r, info.pixel_range[0], info.pixel_range[1])
      if (hit && (hit.px[0] !== hit.base[0] || hit.px[1] !== hit.base[1])) base = `${hit.base[0]}x${hit.base[1]}`
    }
    if (base) {
      const [bw, bh] = base.split('x').map(Number)
      const [pw, ph] = px.split('×').map(Number)
      const how = pw * ph > bw * bh ? '低于这个模型的最小尺寸，已按比例放大' : '超出这个模型的最大尺寸，已按比例缩小'
      return `${tier} 档、${ratio} 画幅实际出图 ${px}（按长边应为 ${prettyPixels(base)}，${how}）`
    }
    const req = info.requested?.[key]?.[r]
    return req
      ? `${tier} 档、${ratio} 画幅：实际约 ${px}（请求 ${prettyPixels(req)}，低于这个模型的最小尺寸）`
      : `${tier} 档、${ratio} 画幅实际出图 ${px}${unknownHint}`
  }
  if (info.mode === 'model_decides') return info.note || SIZE_BY_MODEL_HINT
  if (info.mode === 'tier' || info.mode === 'ratio_only') return info.note || '具体像素由模型决定'
  return ratio ? '' : '没选画幅时按模型默认画幅出图，像素由模型决定'
}

const CACHE_MS = 60_000
let cache: { at: number; promise: Promise<ModelItem[]> } | null = null

function loadImageModels(): Promise<ModelItem[]> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.promise
  const promise = get<ModelsOut>('/models/available', { scene: 'image_generation' })
    .then((out) => out.models || [])
    .catch(() => {
      cache = null
      return [] as ModelItem[]
    })
  cache = { at: Date.now(), promise }
  return promise
}

/** 画布图像节点用：当前（或默认）图像模型的尺寸是否由模型决定。enabled=false 时不请求。 */
export function useSizeDecidedByModel(modelStr: string, enabled: boolean): boolean {
  const [fixed, setFixed] = useState(false)
  useEffect(() => {
    if (!enabled) {
      setFixed(false)
      return
    }
    let stop = false
    void loadImageModels().then((models) => {
      if (!stop) setFixed(sizeDecidedByModel(pickModel(models, modelStr)))
    })
    return () => {
      stop = true
    }
  }, [modelStr, enabled])
  return fixed
}

/**
 * B1：当前（或默认）图像模型的像素说明。和 useSizeDecidedByModel 共用一份 60 秒缓存，不多发请求。
 * 用法：`const px = useImageSizePixels(model, true)` → `tierLabel('2K', tierPixels(px, '2K', ratio))`。
 * 拿不到（后端没起来、模型列表为空）时返回 null，调用方照旧只显示档位。
 */
export function useImageSizePixels(modelStr: string, enabled: boolean): SizePixels | null {
  const [info, setInfo] = useState<SizePixels | null>(null)
  useEffect(() => {
    if (!enabled || modelStr.startsWith('__comfy_workflow__')) {
      setInfo(null)
      return
    }
    let stop = false
    void loadImageModels().then((models) => {
      if (!stop) setInfo(sizePixelsOf(pickModel(models, modelStr)))
    })
    return () => {
      stop = true
    }
  }, [modelStr, enabled])
  return info
}

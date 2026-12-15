import { get } from './api'
import type { ModelsOut } from './types'

/**
 * 模型 ID（如 grsai:gpt-6.2-sol）→ 给人看的显示名（如 GPT 6.2 Sol）。
 * 从 /models/available 按场景各拉一次，整页共用一份缓存；拉不到时按 ID 规则美化兜底。
 */
const SCENES = ['text_generation', 'image_generation', 'video_generation', 'audio_generation']
let cache: Promise<Map<string, string>> | null = null

export function loadModelLabels(): Promise<Map<string, string>> {
  if (!cache) {
    cache = (async () => {
      const map = new Map<string, string>()
      const res = await Promise.allSettled(SCENES.map((scene) => get<ModelsOut>('/models/available', { scene })))
      for (const r of res) {
        if (r.status !== 'fulfilled') continue
        for (const m of r.value.models || []) {
          const label = (m.capabilities?.display_name as string | undefined) || m.name
          if (m.model_str && label) {
            map.set(m.model_str, label)
            if (m.model_name && !map.has(m.model_name)) map.set(m.model_name, label)
          }
        }
      }
      if (!map.size) cache = null
      return map
    })()
  }
  return cache
}

const UPPER = /^(gpt|ai|tts|hd|sd|xl|sdxl|asr|llm|vl|api|v\d+)$/i

export function prettyModel(id: string | null | undefined, labels?: Map<string, string>): string {
  if (!id) return ''
  const bare = id.includes(':') ? id.slice(id.indexOf(':') + 1) : id
  /* 目录里有的模型名就是原始 ID（如 gpt-image-2），这种不算显示名，继续按规则美化 */
  const usable = (v?: string) => !!v && v !== id && v !== bare
  const hit = labels?.get(id)
  if (usable(hit)) return hit as string
  const alt = labels?.get(bare)
  if (usable(alt)) return alt as string
  return bare
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((w) => (UPPER.test(w) ? w.toUpperCase() : /^\d/.test(w) ? w : w[0].toUpperCase() + w.slice(1)))
    .join(' ')
}

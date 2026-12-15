/* 本机能力自检（GET /tasks/_/capabilities，q1125b）：现在只有 ffmpeg 一项。
   用户定了本机不装 ffmpeg，所以这里只负责「提前灰掉做不了的按钮、写明原因」，界面上不引导安装。
   - 结果缓存在前端：成功的 5 分钟内不再问；接口还不存在（后端没重启）或读失败时 1 分钟后再试，
     这期间返回 null = 「不知道」，按钮照常可点（退回到点了才由后端报错的老行为）；
   - 受影响的功能以接口返回的 affected 清单为准，前端按关键字对上自己的按钮。 */

import { useEffect, useState } from 'react'
import { api } from './api'

export type FfmpegCapability = {
  /** true 可用；false 不可用；null 后端自检出错（当作不知道） */
  ok: boolean | null
  message: string | null
  affected: string[]
}

export type Capabilities = { ffmpeg: FfmpegCapability }

/** 按钮上写的原因（不出现「安装」） */
export const NO_FFMPEG_TEXT = '本机没有视频处理组件（ffmpeg），这个功能暂时用不了'

/** 前端按钮 → affected 清单里的关键字 */
const FEATURE_WORDS = {
  reverse: ['倒放'],
  trim: ['剪辑'],
  extract_audio: ['提取音频'],
  /* 去除声音：后端清单里没有单列，和提取音频是同一类 ffmpeg 处理，所以「提取音频」也算 */
  mute: ['去除声音', '去声', '提取音频'],
  frame: ['截取当前帧', '截帧'],
  merge: ['合并'],
  export: ['导出整集', '整集拼接', '导出'],
} as const

export type FfmpegFeature = keyof typeof FEATURE_WORDS

const OK_TTL_MS = 5 * 60_000
const RETRY_TTL_MS = 60_000

let cache: Capabilities | null = null
let fetchedAt = 0
let ttl = 0
let inflight: Promise<Capabilities | null> | null = null
const listeners = new Set<(value: Capabilities | null) => void>()

function normalize(raw: unknown): Capabilities | null {
  if (!raw || typeof raw !== 'object') return null
  const ff = (raw as { ffmpeg?: unknown }).ffmpeg
  if (!ff || typeof ff !== 'object') return null
  const f = ff as Record<string, unknown>
  return {
    ffmpeg: {
      ok: typeof f.ok === 'boolean' ? f.ok : null,
      message: typeof f.message === 'string' && f.message.trim() ? f.message.trim() : null,
      affected: Array.isArray(f.affected) ? f.affected.filter((x): x is string => typeof x === 'string') : [],
    },
  }
}

/** 读能力自检（带缓存）。接口不存在 / 出错时返回 null，不抛错、不弹提示。 */
export function loadCapabilities(force = false): Promise<Capabilities | null> {
  if (!force && fetchedAt && Date.now() - fetchedAt < ttl) return Promise.resolve(cache)
  if (inflight) return inflight
  inflight = api<unknown>('/tasks/_/capabilities', { retries: 0, timeoutMs: 10_000 })
    .then((raw) => {
      const value = normalize(raw)
      ttl = value ? OK_TTL_MS : RETRY_TTL_MS
      return value
    })
    .catch(() => {
      ttl = RETRY_TTL_MS
      return null
    })
    .then((value) => {
      cache = value
      fetchedAt = Date.now()
      inflight = null
      listeners.forEach((fn) => fn(value))
      return value
    })
  return inflight
}

/** 当前缓存（不发请求） */
export function cachedCapabilities(): Capabilities | null {
  return cache
}

/** React 里用：首次挂载读一次（有缓存直接用），结果变了跟着刷新 */
export function useCapabilities(): Capabilities | null {
  const [value, setValue] = useState<Capabilities | null>(() => cache)
  useEffect(() => {
    let alive = true
    const fn = (next: Capabilities | null) => {
      if (alive) setValue(next)
    }
    listeners.add(fn)
    void loadCapabilities().then(fn)
    return () => {
      alive = false
      listeners.delete(fn)
    }
  }, [])
  return value
}

/** 本机确定没有 ffmpeg（不知道时返回 false） */
export function ffmpegMissing(caps: Capabilities | null | undefined): boolean {
  return caps?.ffmpeg.ok === false
}

/**
 * 这个功能现在做不了的原因；能做或不知道时返回 ''。
 * 后端给了 affected 清单就按清单对；清单是空的（老版本）就按「没有 ffmpeg 全部做不了」处理。
 */
export function ffmpegBlockReason(caps: Capabilities | null | undefined, feature: FfmpegFeature): string {
  if (!ffmpegMissing(caps)) return ''
  const affected = caps!.ffmpeg.affected
  if (affected.length && !affected.some((item) => FEATURE_WORDS[feature].some((word) => item.includes(word)))) return ''
  return NO_FFMPEG_TEXT
}

/** 后端给的 ffmpeg 说明：老后端的文案会引导安装，这种换成统一说法 */
export function ffmpegMessageText(message: string | null | undefined, fallback = NO_FFMPEG_TEXT): string {
  const text = String(message || '').trim()
  if (!text || /安装|install|PATH/i.test(text)) return fallback
  return text
}

/**
 * 整集粗剪预览的时间轴（纯函数，播放器和测试共用）。
 *
 * 取片规则与后端 services/episode_export.py 一致：
 * - 片段级成片（clip.video_url = 版本历史里当前选中的那一版）优先；
 * - 没有时退回成员分镜的成片，成员**全部**有片才算这一段可用；
 * - 其余都是「未出片」，在时间轴上是灰色空档。
 */
import type { Clip, Fragment } from './types'

export type ReelSegment = {
  /** 片段号（第 N 段） */
  index: number
  clipId: string
  title: string
  /** 按顺序播放的成片地址：片段级成片 1 条，否则是成员分镜的成片；未出片为空 */
  sources: string[]
  /** 每条成片的声明时长（秒），与 sources 一一对应；未出片时只有一项 = 整段时长 */
  partDurations: number[]
  ready: boolean
  reason: string | null
  stale: boolean
}

export type ExportSegment = {
  index: number
  clip_id: string
  title?: string
  duration_sec?: number
  ready: boolean
  stale: boolean
  reason?: string | null
  parts: number
  preview_urls?: string[]
}

const FALLBACK_SEC = 4

const positive = (n: unknown) => {
  const v = Number(n)
  return Number.isFinite(v) && v > 0 ? v : 0
}

/** 老后端没有随预检返回地址时才按分镜推算。 */
export function buildReel(clips: Clip[], fragments: Fragment[]): ReelSegment[] {
  const ordered = clips.filter(c => c.is_current !== false).sort((a, b) => a.index - b.index)
  return ordered.map((c) => {
    /* 成员分镜：后端按 clip_id 现算好放在 source_segment_ids；老数据没有时按片段号分组 */
    const ids = new Set(c.source_segment_ids || [])
    const members = fragments.filter(f => ids.size ? ids.has(f.id) : f.clip_index === c.index)
      .sort((a, b) => a.index - b.index)
    const declared =
      positive(c.duration_sec) || members.reduce((s, f) => s + positive(f.duration_sec), 0) || FALLBACK_SEC
    const base = { index: c.index, clipId: c.id, title: c.title || '' }
    if (c.video_url) {
      return { ...base, sources: [c.video_url], partDurations: [declared], ready: true, reason: null, stale: c.video_status === 'stale' }
    }
    if (members.length && (!ids.size || members.length === ids.size) && members.every((f) => !!f.video_url)) {
      const even = declared / members.length
      return {
        ...base,
        sources: members.map((f) => f.video_url as string),
        partDurations: members.map((f) => positive(f.duration_sec) || even),
        ready: true,
        reason: null,
        stale: members.some((f) => f.status === 'stale'),
      }
    }
    return {
      ...base,
      sources: [],
      partDurations: [declared],
      ready: false,
      reason: members.some((f) => !!f.video_url) ? '部分分镜未出片' : '未出片',
      stale: false,
    }
  })
}

/** 用预检选定的文件、顺序和状态连播。旧版接口只按同一片段 ID 补地址，不跨段借片。 */
export function reelFromPlan(rows: ExportSegment[], legacy: ReelSegment[] = []): ReelSegment[] {
  const byId = new Map(legacy.map(s => [s.clipId, s]))
  return rows.map(row => {
    const old = byId.get(row.clip_id)
    const sources = row.ready ? row.preview_urls ?? old?.sources ?? [] : []
    if (row.ready && (!sources.length || sources.length !== row.parts || sources.some(url => !url?.trim()))) {
      throw new Error('片段和预检结果不一致，请刷新清单')
    }
    const count = sources.length || 1
    const duration = positive(row.duration_sec) || FALLBACK_SEC
    return {
      clipId: row.clip_id, index: row.index, title: row.title || '', sources,
      partDurations: !row.preview_urls && old?.partDurations.length === count ? old.partDurations : Array(count).fill(duration / count),
      ready: row.ready, reason: row.ready ? null : row.reason || '未出片', stale: row.ready && !!row.stale,
    }
  })
}

export const reelNumber = (i: number) => String(i + 1).padStart(2, '0')

/** 和工作台一样按位置编号，合并连续范围，给确认框留出操作空间。 */
export function reelRanges(segments: ReelSegment[], include: (segment: ReelSegment) => boolean) {
  const ranges: string[] = []
  for (let i = 0; i < segments.length; i++) {
    if (!include(segments[i])) continue
    const start = i
    while (i + 1 < segments.length && include(segments[i + 1])) i++
    ranges.push(reelNumber(start) + (i > start ? '–' + reelNumber(i) : ''))
  }
  return ranges.length > 5 ? ranges.slice(0, 5).join('、') + ' 等' : ranges.join('、')
}

/** 某段第 p 条成片的时长：播过 / 预加载过就用真实时长，否则用声明值 */
export function partDuration(seg: ReelSegment, p: number, actual: Record<string, number>) {
  const src = seg.sources[p]
  const real = src ? positive(actual[src]) : 0
  return real || seg.partDurations[p] || FALLBACK_SEC
}

export function segDuration(seg: ReelSegment, actual: Record<string, number>) {
  if (!seg.ready) return seg.partDurations[0] || FALLBACK_SEC
  let s = 0
  for (let p = 0; p < seg.sources.length; p++) s += partDuration(seg, p, actual)
  return s
}

export type ReelLayout = { durs: number[]; starts: number[]; total: number }

export function layoutReel(segs: ReelSegment[], actual: Record<string, number>): ReelLayout {
  const durs: number[] = []
  const starts: number[] = []
  let t = 0
  segs.forEach((s) => {
    starts.push(t)
    const d = segDuration(s, actual)
    durs.push(d)
    t += d
  })
  return { durs, starts, total: t }
}

/** 全局时间 → 第几段、段内第几条成片、条内偏移（秒） */
export function locate(segs: ReelSegment[], layout: ReelLayout, t: number, actual: Record<string, number>) {
  if (!segs.length) return null
  const time = Math.min(Math.max(0, t), layout.total)
  let seg = segs.length - 1
  for (let i = 0; i < segs.length; i++) {
    if (time < layout.starts[i] + layout.durs[i]) {
      seg = i
      break
    }
  }
  let offset = time - layout.starts[seg]
  const s = segs[seg]
  if (!s.ready) return { seg, part: 0, offset: 0 }
  for (let p = 0; p < s.sources.length; p++) {
    const d = partDuration(s, p, actual)
    if (offset < d || p === s.sources.length - 1) return { seg, part: p, offset: Math.min(offset, d) }
    offset -= d
  }
  return { seg, part: 0, offset: 0 }
}

/** 段内第 p 条成片之前累计的时长 */
export function partStart(seg: ReelSegment, p: number, actual: Record<string, number>) {
  let s = 0
  for (let i = 0; i < p; i++) s += partDuration(seg, i, actual)
  return s
}

export function nextReady(segs: ReelSegment[], from: number) {
  for (let i = from + 1; i < segs.length; i++) if (segs[i].ready) return i
  return -1
}

export function firstReady(segs: ReelSegment[]) {
  return nextReady(segs, -1)
}

export function reelStats(segs: ReelSegment[], actual: Record<string, number> = {}) {
  const ready = segs.filter((s) => s.ready)
  return {
    total: segs.length,
    ready: ready.length,
    missing: segs.filter((s) => !s.ready).map((s) => s.index),
    readySeconds: ready.reduce((sum, s) => sum + segDuration(s, actual), 0),
    totalSeconds: segs.reduce((sum, s) => sum + segDuration(s, actual), 0),
  }
}

/** mm:ss（超过一小时 h:mm:ss） */
export function clock(sec: number) {
  const s = Math.max(0, Math.round(Number(sec) || 0))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const r = String(s % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${String(m).padStart(2, '0')}:${r}`
}

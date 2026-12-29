import { clipOutputReady } from '../../lib/comicQuality'
import type { Clip, Fragment, ProjectAsset } from '../../lib/types'

export const finderFilters = {
  all: '全部', pending: '待出片', active: '进行中', ready: '已出片', failed: '失败', draft: '待写稿',
} as const
export type FinderFilter = keyof typeof finderFilters
type VideoState = { text: string; tone: string }

export type FinderRow = {
  id: string
  number: string
  body: string
  title: string
  prompt: string
  assets: string
  state: Exclude<FinderFilter, 'all' | 'draft'>
  label: string
  draft: boolean
}

/** 用时间轴上的连续编号定位。后端 index 在插入、删除和合并片段后可能不连续。 */
export function finderRow(clip: Clip, number: string, members: Fragment[],
  references: ReadonlyMap<string, ProjectAsset>, video: VideoState, writing: boolean): FinderRow {
  const ids = new Set([...members.flatMap(f => f.character_asset_ids || []), ...(clip.referenced_asset_ids || [])])
  const names = [...ids].flatMap(id => {
    const asset = references.get(id)
    return asset ? [asset.name, ...(asset.aliases || [])] : []
  })
  const prompt = clip.prompt?.trim() || ''
  const draft = !writing && (!prompt || !!clip.prompt_stale)
  const active = writing || video.tone === 'accent' ||
    (video.tone === 'warn' && video.text !== '待生成')
  const state = active ? 'active' : video.tone === 'err' ? 'failed'
    : clipOutputReady(clip, members) ? 'ready' : 'pending'
  const label = writing ? '正在写稿' : active ? video.text : state === 'failed' ? '出片失败'
    : clip.video_status === 'stale' ? '成片过期' : finderFilters[state]
  return {
    id: clip.id, number, title: clip.title?.trim() || '', prompt, state, draft, label,
    body: members.map(f => f.body?.trim()).filter(Boolean).join(' '),
    assets: names.join('、'),
  }
}

export function matchClip(row: FinderRow, query: string): string | null {
  const needle = query.trim().toLowerCase()
  const fallback = row.body || row.prompt || row.assets || '暂无分镜描述'
  if (!needle) return fallback
  const number = /^(?:第|片段|#)?\s*(\d+)\s*(?:段|片段)?$/.exec(needle)
  if (number) return Number(number[1]) === Number(row.number) ? fallback : null
  if (row.title.toLowerCase().includes(needle)) return fallback
  for (const text of [row.body, row.prompt, row.assets]) {
    const i = text.toLowerCase().indexOf(needle)
    if (i >= 0) return i > 9 ? '…' + text.slice(i - 6) : text
  }
  return null
}

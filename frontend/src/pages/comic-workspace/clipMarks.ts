import type { Clip } from '../../lib/types'

export const kinds = ['口型', '角色', '场景', '道具', '动作', '字幕', '声音', '其他']
export type Mark = { at: number; kind: string; note: string }

export function localCheck(clip?: Clip | null) {
  const check = clip?.quality_review
  if (!check || !clip?.video_url || clip.video_status !== 'ready' || clip.prompt_stale
    || check.video_url !== clip.video_url || (check.prompt_version != null && check.prompt_version !== clip.version)) return
  if (check.source === 'local_check' || check.source === 'local_subtitle_check') return check
}

export function subtitleSpans(clip?: Clip | null) {
  const spans = localCheck(clip)?.checks?.burned_subtitles
  if (!Array.isArray(spans)) return []
  // 在检测区间中间停住，避开字幕淡入淡出的帧。at 与手动标记同为百分之一秒。
  return spans.filter(s => Array.isArray(s) && Number.isFinite(s[0]) && Number.isFinite(s[1]) && s[0] >= 0 && s[0] < s[1])
    .map(([start, end]) => ({ start, end, at: Math.round((start + end) * 50) }))
}

// 用百分之一秒存时间点。同一帧同一类问题再次点选时，回到已有记录。
export function stamp(at: number) {
  const pad = (n: number) => String(n).padStart(2, '0')
  return pad(Math.floor(at / 6000)) + ':' + pad(Math.floor(at / 100) % 60) + '.' + pad(at % 100)
}

export function markKey(userId: string | undefined, projectId: string, clipId: string, url: string) {
  // 不持久化签名和令牌；同一成片更新下载签名后仍可找到标记。
  const file = new URL(url, location.href)
  return ['sf.clipMarks', userId, projectId, clipId, file.origin + file.pathname].join(':')
}

export function readMarks(key: string): Mark[] {
  try {
    const items = JSON.parse(localStorage.getItem(key) || '[]')
    return items.filter((m: Mark) => m && Number.isSafeInteger(m.at) && m.at >= 0
      && kinds.includes(m.kind) && typeof m.note === 'string')
  } catch {
    return []
  }
}

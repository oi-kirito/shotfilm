import { assetImageStale } from '../../lib/assetStale'
import { clipLookOf } from '../../lib/clipLooks'
import type { Clip, Fragment, ProjectAsset } from '../../lib/types'
import { h3SpeechWarnings, hasH3Body } from './h3SpeechWarnings'

type PictureIssue = {
  kind: 'missing' | 'style' | 'prompt' | 'updating' | 'lost' | 'look' | 'empty'
  asset?: ProjectAsset
}

export type ClipCheck = {
  clip: Clip
  number: string
  promptIssue: string
  timing: string[]
  pictures: PictureIssue[]
}

/** 只核对已保存的引用关系。选用哪几张图及图位顺序由「图片核对」按模型决定。 */
export function checkClip(
  clip: Clip, number: string, members: Fragment[], assets: ReadonlyMap<string, ProjectAsset>,
  episodeIndex?: number, updating?: ReadonlyMap<string, unknown>, writing = false,
): ClipCheck {
  let promptIssue = ''
  const pictures: PictureIssue[] = []
  if (!writing) {
    if (!clip.prompt?.trim()) promptIssue = '还没写提示词'
    else if (clip.prompt_stale) promptIssue = '分镜或素材有变，提示词已过期'
  }
  // 原分镜没有跟着手改英文稿更新。即使新稿已缩短到没有提醒，也不能回退到旧台词。
  const timing = hasH3Body(clip.prompt || '')
    ? h3SpeechWarnings(clip.prompt || '', clip.duration_sec, clip.shots || [])
    : members.flatMap((f, i) =>
      f.speech_over && Number.isFinite(f.speech_seconds) && f.speech_seconds > 0 && Number(f.duration_sec) > 0
        ? [`镜头 ${i + 1} 的台词预计需 ${f.speech_seconds.toFixed(1)} 秒，镜头只有 ${f.duration_sec} 秒`] : [])

  const ids = new Set([...members.flatMap(f => f.character_asset_ids || []), ...(clip.referenced_asset_ids || [])])
  let hasPicture = members.some(f => f.ref_image_urls?.some(url => url?.trim()) ||
    (f.first_frame_origin === 'manual' && f.first_frame_url?.trim()))
  for (const id of ids) {
    if (!id) continue
    const asset = assets.get(id)
    if (!asset) {
      if (!pictures.some(issue => issue.kind === 'lost')) pictures.push({ kind: 'lost' })
      continue
    }
    const { look, manual } = clipLookOf(asset, clip, episodeIndex)
    const url = (look?.url || asset.image_url)?.trim()
    if (!url) {
      pictures.push({ kind: 'missing', asset })
      continue
    }
    hasPicture = true
    if (asset.kind === 'character' && clip.asset_looks?.[id] && !manual) {
      pictures.push({ kind: 'look', asset })
    }
    // 状态只描述素材的当前图。片段单独选用了另一套形象时不能套用旧图标记。
    if (url !== asset.image_url?.trim()) continue
    const stale = assetImageStale(asset)
    if (updating?.has(id)) pictures.push({ kind: 'updating', asset })
    else if (stale) pictures.push({ kind: stale.kind, asset })
  }
  if (!hasPicture && !pictures.length && !writing && clip.prompt?.trim()) pictures.push({ kind: 'empty' })
  return { clip, number, promptIssue, timing, pictures }
}

export function pictureMessage({ kind, asset }: PictureIssue) {
  const name = `「${asset?.name || '未命名素材'}」`
  switch (kind) {
    case 'missing': return `缺少${name}参考图`
    case 'style': return `${name}参考图与项目风格不一致`
    case 'prompt': return `${name}已改设定，参考图还是旧版`
    case 'updating': return `${name}正在出图，当前仍是旧图`
    case 'lost': return '有素材引用已失效，请重新选择'
    case 'look': return `${name}指定的造型已失效，请重新选择`
    case 'empty': return '没有参考图，人物和场景可能与前后镜头不一致'
  }
}

/** 同一素材与同一问题只列一次。优先处理影响片段最多的素材，同名素材按编号区分。 */
export function pictureGroups(checks: ClipCheck[]) {
  const groups = new Map<string, { key: string; issue: PictureIssue; clips: Map<string, string> }>()
  for (const { clip, number, pictures } of checks) {
    for (const issue of pictures) {
      const key = issue.kind + ':' + (issue.asset?.id || '')
      const group = groups.get(key) || { key, issue, clips: new Map<string, string>() }
      group.clips.set(number, clip.id)
      groups.set(key, group)
    }
  }
  return [...groups.values()].sort((a, b) => b.clips.size - a.clips.size)
}

/** 一次提交只弹一次，长列表在本集检查里展开。 */
export function pictureWarnings(checks: ClipCheck[]) {
  const rows = pictureGroups(checks)
  const messages = rows.slice(0, 4).map(({ issue, clips }) => {
    const list = [...clips.keys()].slice(0, 4).join('、') + (clips.size > 4 ? ' 等' : '')
    return `片段 ${list} ${pictureMessage(issue)}。`
  })
  if (rows.length > 4) messages.push(`另有 ${rows.length - 4} 项参考图提醒，可在「出片检查」查看。`)
  const first = rows.find(({ issue }) => issue.asset && issue.kind !== 'look')?.issue
  return { body: messages.join('\n'), first, empty: rows.some(({ issue }) => issue.kind === 'empty') }
}

export function timingWarnings(checks: ClipCheck[]) {
  const issues = checks.flatMap(item => item.timing.map(text => '片段 ' + item.number + ' · ' + text))
  if (!issues.length) return ''
  const more = issues.length > 2 ? `另有 ${issues.length - 2} 个镜头，可在「出片检查」核对。` : ''
  return ['台词时间偏紧，可能出现抢词或截断。', ...issues.slice(0, 2), more].filter(Boolean).join('\n')
}

import { cueLabels, type ShotLine } from '../../lib/shotSpeech'
import { stamp, type Mark } from './clipMarks'

export const ADJUSTMENT_LIMIT = 950
export type ReviewShot = { start: number; end: number; label: string; lines: ShotLine[] }
export type Adjustment = {
  text: string
  review?: string
  selection?: { take: string; ids: string[] }
  rewrite?: boolean
  translate?: '中文' | '英文'
}

export const markId = (m: Mark) => m.at + ':' + m.kind

export function shotAt(shots: ReviewShot[], at: number) {
  const matches = shots.filter(s => at >= s.start && at < s.end)
  return matches.length === 1 ? matches[0] : null
}

export function speakingNote(shot: ReviewShot | null) {
  if (!shot?.lines.length || shot.lines.some(l => !cueLabels[l.kind] || (!l.speaker && l.kind === 'dialogue'))) return ''
  const rules = shot.lines.map(line => (line.speaker || (line.kind === 'narration' ? '旁白' : '原声')) + '（' + cueLabels[line.kind] + '）')
  return shot.label + '：' + rules.join(' → ') + '。其余人闭口，保留原声，不出字幕。'
}

const hints: Record<string, string> = {
  口型: '每句只让分镜指定的说话人开口，听者闭口。心声、旁白与广播保留声音，画中人闭口。',
  角色: '按本镜角色参考保持同一张脸、发型和服装，不增加路人。',
  场景: '核对本镜地点、光向、人物站位与道具位置，换场时移除上一场陈设。',
  道具: '以参考图为准，保持同一道具的外观、数量和持有关系连续。',
  动作: '对照相邻镜头衔接动作方向、视线与持物手。',
  字幕: '画面不出现对白字幕或叠字。',
  声音: '逐句核对声源与角色音色，不串声或重复朗读。',
}

/** 只带入选中时间点的原文备注。说话规则按镜头去重，不把台词再抄进修改要求。 */
export function composeReview(marks: Mark[], shots: ReviewShot[]) {
  if (!marks.length) return ''
  const sorted = [...marks].sort((a, b) => a.at - b.at)
  const notes = sorted.map(m => stamp(m.at) + ' ' + m.kind + (m.note.trim() ? ' · ' + m.note.trim() : ''))
  const rules = new Set<string>()
  for (const m of sorted) {
    if (m.kind === '口型' || m.kind === '声音') {
      const voice = speakingNote(shotAt(shots, m.at))
      if (voice && !notes.some(n => n.includes(voice))) rules.add(voice)
    }
    if (hints[m.kind]) rules.add(hints[m.kind])
  }
  return ['请按片内时间修正样片中的问题，保留原台词和未标记的内容。', ...notes, ...rules].join('\n')
}

/** 上一次带入的清单仍完整才替换，清单前后新加的话原样保留。 */
export function mergeReview({ text, review }: Pick<Adjustment, 'text' | 'review'>, next: string) {
  if (!next) return text
  if (review && text.includes(review)) return text.replace(review, () => next)
  if (text.includes(next)) return text
  return [text, next].filter(Boolean).join('\n')
}

/** 只移除仍然完整的自动清单和一处拼接换行，手改过的清单由用户自行核对。 */
export function removeReview(draft: Adjustment): Adjustment {
  const { text, review } = draft
  if (!review) return draft
  const at = text.indexOf(review)
  if (at < 0 || text.lastIndexOf(review) !== at) return draft
  const end = at + review.length
  const start = at > 0 && text[at - 1] === '\n' ? at - 1 : at
  const after = start === at && text[end] === '\n' ? end + 1 : end
  return { ...draft, text: text.slice(0, start) + text.slice(after), review: undefined, selection: undefined }
}

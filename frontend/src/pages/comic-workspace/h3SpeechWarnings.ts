import { estimateSpeech } from '../../lib/shotSpeech'

export function hasH3Body(prompt: string) {
  return /^(?:integrated_multimodal_description|subject_definitions)\s*:/im.test(prompt)
}

/** 仅读取 H3 正文，旧稿无须重新生成。英文切点优先于中文分镜的计划时长。 */
export function h3SpeechWarnings(prompt: string, duration: number, shots: Record<string, unknown>[]): string[] {
  if (!Number.isFinite(duration) || duration <= 0 || !hasH3Body(prompt)) return []
  const blocks = prompt.split(/^overall_soundscape\s*:/im, 1)[0].split(/^[ \t]*\[Shot\s+(\d+)\]/im)
  const parts: string[] = []
  for (let i = 1; i < blocks.length; i += 2) {
    if (Number(blocks[i]) !== parts.length + 1) return []
    parts.push(blocks[i + 1].trim())
  }
  if (!parts.length) return []
  let seconds: number[]
  if (parts.some((part) => /^At\s+\d+:/i.test(part))) {
    const cuts = parts.map((part, i) => {
      const time = /^At\s+(\d+):([0-5]\d(?:\.\d+)?)(?=[,\s，]|$)/i.exec(part)
      return time ? Number(time[1]) * 60 + Number(time[2]) : i === 0 ? 0 : NaN
    })
    if (cuts[0] !== 0) return []
    cuts.push(duration)
    seconds = parts.map((_, i) => cuts[i + 1] - cuts[i])
  } else if (parts.length === 1) {
    seconds = [duration]
  } else {
    if (shots.length !== parts.length) return []
    seconds = shots.map((shot) => Number(shot?.duration ?? shot?.duration_sec ?? (Number(shot?.end_sec) - Number(shot?.start_sec))))
    if (Math.abs(seconds.reduce((sum, s) => sum + s, 0) - duration) > 0.01) return []
  }
  if (seconds.some((s) => !Number.isFinite(s) || s <= 0)) return []

  const warnings: string[] = []
  parts.forEach((part, i) => {
    if (!/\bACTIVE SPEAKER\b/i.test(part) || /voice[-_ ]?over|narrator|narration|旁白|画外音/i.test(part)) return
    const lines = [...part.matchAll(/<d>\s*\[(?:Chinese|English)\]([^<]+)<\/d>/gi)]
    const { chars, words, seconds: estimate } = estimateSpeech(lines.map(line => line[1]).join('\n'))
    const available = seconds[i]
    if (estimate - available < 1 || estimate <= available * 1.3) return
    const count = [chars && chars + ' 字', words && words + ' 词'].filter(Boolean).join('、')
    warnings.push(`镜头 ${i + 1} 共 ${Number(available.toFixed(3))} 秒，对白 ${count}，预计需要 ${Number(estimate.toFixed(1))} 秒。`)
  })
  return warnings
}

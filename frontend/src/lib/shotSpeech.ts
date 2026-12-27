export const cueLabels = {
  dialogue: '对白 · 开口',
  inner: '心声 · 闭口',
  offscreen: '画外音 · 闭口',
  narration: '旁白 · 闭口',
  broadcast: '广播 · 闭口',
}
export type ShotLine = { kind: keyof typeof cueLabels; speaker: string; text: string; planned?: { start: number; end: number } }

// 只认句首带单位或分秒的时间码，保留台词里「00:10 到站」等原话。
const clockStamp = String.raw`\d{1,3}:[0-5]\d(?::[0-5]\d)?(?:[.,]\d+)?`
const rangeGap = String.raw`\s*(?:-->|[-~～—–至])\s*`
export const cueTime = new RegExp(
  String.raw`^(?:(${clockStamp})(?:${rangeGap}(${clockStamp}))?|第\s*\d+(?:\.\d+)?\s*秒`
  + String.raw`|(\d+(?:\.\d+)?)\s*(?:s|秒)?${rangeGap}(\d+(?:\.\d+)?)\s*(?:s|秒))(?=[\s:：|｜]|$)\s*[:：|｜]?\s*`, 'i',
)

export function cueForActor(line: ShotLine, actor: string) {
  const label = cueLabels[line.kind]
  if (line.kind === 'dialogue' && !line.speaker) {
    return { kind: 'unknown', option: '说话人待确认', talk: false, text: '说话人待确认' }
  }
  if (!actor || line.kind !== 'dialogue') return {
    kind: line.kind, option: label, talk: line.kind === 'dialogue', text: actor ? label.replace('闭口', actor + '闭口') : label,
  }
  return line.speaker === actor
    ? { kind: 'dialogue', option: '本人开口', talk: true, text: actor + '开口' }
    : { kind: 'listener', option: '听者闭口', talk: false, text: actor + '闭口听' }
}

/** 与后端 rehearsal_seconds 保持相同语速和起落余量。 */
export function estimateSpeech(text: string) {
  const chars = text.match(/[一-鿿0-9０-９]/g)?.length || 0
  const words = text.match(/[A-Za-z]+(?:['’][A-Za-z]+)*/g)?.length || 0
  return { chars, words, seconds: chars || words ? chars / 4.5 + words / 2.5 + 0.8 : 0 }
}

function distribute(lines: ShotLine[], from: number, to: number) {
  const weights = lines.map(line => estimateSpeech(line.text).seconds || 0.8)
  const total = weights.reduce((sum, w) => sum + w, 0)
  let elapsed = 0
  // 媒体解码器会截断小数，避免点下一句却仍高亮上一句。
  const time = () => Math.round((from + elapsed / total * (to - from)) * 1000) / 1000
  return weights.map(weight => {
    const start = time()
    elapsed += weight
    return { start, end: time() }
  })
}

export function hasCuePlan(lines: ShotLine[], duration: number) {
  return lines.length > 0 && lines.every(line => line.planned && line.planned.end <= duration)
}

/** 完整原稿时间或 H3 切点优先。无对白的镜头留空，其余按语速估时。 */
export function cueWindows(lines: ShotLine[], duration: number, prompt = '') {
  if (hasCuePlan(lines, duration)) return lines.map(line => line.planned!)
  const estimate = () => distribute(lines, 0, duration)
  const detail = prompt.split(/^(?:detailed_description|integrated_multimodal_description)\s*:/im)[1]
  if (!detail || !lines.length) return estimate()
  const parts = detail.split(/^overall_soundscape\s*:/im)[0].split(/\[Shot\s+(\d+)\]\s*/i)
  const cuts: { start: number; lines: ShotLine[] }[] = []
  let n = 0
  for (let i = 1; i < parts.length; i += 2) {
    if (Number(parts[i]) !== cuts.length + 1) return estimate()
    const body = parts[i + 1]
    const time = /^At\s+(\d+):([0-5]\d(?:\.\d+)?)(?=[,\s，]|$)/i.exec(body)
    if (/\bAt\s+\d+:\d{2}\./i.test(body.slice(time?.[0].length ?? 0))) return estimate()
    const start = time ? Number(time[1]) * 60 + Number(time[2]) : 0
    const last = cuts.at(-1)
    if (start >= duration || (last ? start <= last.start : start !== 0)) return estimate()
    const offset = n
    for (const match of body.matchAll(/<d>\s*(?:\[[^\]]+\])?\s*([^<]+)<\/d>/gi)) {
      if (match[1].trim() !== lines[n]?.text.trim()) return estimate()
      n++
    }
    cuts.push({ start, lines: lines.slice(offset, n) })
  }
  if (n !== lines.length) return estimate()
  return cuts.flatMap((cut, i) => distribute(cut.lines, cut.start, cuts[i + 1]?.start ?? duration))
}

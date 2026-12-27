import type { ShotLine } from '../../lib/shotSpeech'
export { useClipCheck as useVoiceCheck } from './useClipCheck'

export const sources = {
  character: '角色音色', upload: '上传的声音', automatic: '人设推荐', fragment: '分镜指定', narrator: '旁白音色',
}
export type Review = {
  model: string
  note: string
  error: string
  voices: { speaker: string; aliases?: string[]; asset_id: string | null; source: keyof typeof sources; voice_key: string | null }[]
  items: {
    index: number; label: string; duration: number | null; speech_seconds: number
    lines: ShotLine[]
  }[]
}

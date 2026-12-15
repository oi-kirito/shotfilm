import { expect, it } from 'vitest'
import { assetVoiceSource } from './voicePlayer'
import type { ProjectAsset, Voice } from './types'

const voices = [{ key: 'child', name: '童声', sample_url: '/child.mp3' },
  { key: 'young', name: '青年', sample_url: '/young.mp3' }] as Voice[]
const asset = { kind: 'character', voice_key: 'child', audio_url: '/uploads/actor.wav' } as ProjectAsset

it('previews the same reference used for the role and its stage', () => {
  expect(assetVoiceSource(asset, voices)?.url).toBe('/uploads/actor.wav')
  expect(assetVoiceSource(asset, voices, 'young')).toEqual({ url: '/young.mp3', label: '青年' })
  expect(assetVoiceSource({ ...asset, voice_ref_source: 'voice' }, voices)?.url).toBe('/child.mp3')
  expect(assetVoiceSource({ ...asset, audio_asset_id: 'tts' }, voices)?.url).toBe('/child.mp3')
  expect(assetVoiceSource({ ...asset, audio_url: '/static/generated/u/voice_old.mp3?v=1' }, voices)?.url).toBe('/child.mp3')
  expect(assetVoiceSource({ ...asset, voice_ref_source: null, voice_key: null }, voices)).toBeNull()
})

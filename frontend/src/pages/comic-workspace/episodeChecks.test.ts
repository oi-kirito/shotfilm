import { describe, expect, it } from 'vitest'
import type { Clip, Fragment, ProjectAsset } from '../../lib/types'
import { checkClip, pictureGroups, pictureWarnings } from './episodeChecks'

const base = { id: 'c', prompt: '雨中撑伞', referenced_asset_ids: ['a'] } as Clip
const look = { id: 'rain', url: 'rain.jpg' }
const actor = {
  id: 'a', name: '林芷', kind: 'character', status: 'ready', image_url: 'usual.jpg',
  style_stale: true, looks: [look], look_plans: [{ from_episode: 3, look_id: 'rain' }],
} as ProjectAsset
const assets = new Map([[actor.id, actor]])
const shot = { character_asset_ids: ['a'], duration_sec: 4, speech_over: true, speech_seconds: 5.5 } as Fragment

describe('episode inputs', () => {
  it('keeps timing and prompt issues independent of the chosen picture', () => {
    const old = checkClip({ ...base, prompt_stale: true }, '02', [shot], assets)
    expect(old.promptIssue).toBe('分镜或素材有变，提示词已过期')
    expect(old.timing).toEqual(['镜头 1 的台词预计需 5.5 秒，镜头只有 4 秒'])
    expect(old.pictures).toEqual([{ kind: 'style', asset: actor }])
    expect(checkClip({ ...base, prompt: ' ' }, '03', [], assets, 1, undefined, true).promptIssue).toBe('')
  })
  it('honors the episode plan, manual override, and fallback after the selected look is deleted', () => {
    expect(checkClip(base, '01', [], assets, 3).pictures).toEqual([])
    const chosen = (id: string, url: string) => ({ ...base, asset_looks: { a: { look: id, url } } })
    expect(checkClip(chosen('rain', look.url), '01', [], assets).pictures).toEqual([])
    expect(checkClip(chosen('deleted', 'gone.jpg'), '01', [], assets, 3).pictures).toEqual([{ kind: 'look', asset: actor }])
  })
  it('does not double count a pinned role or count an uploaded frame as missing', () => {
    const missing = new Map([['a', { ...actor, image_url: ' ' }]])
    const checks = ['01', '04'].map(n => checkClip(base, n, [shot, shot], missing))
    expect(pictureWarnings(checks).body).toBe('片段 01、04 缺少「林芷」参考图。')
    const bare = { ...base, referenced_asset_ids: [] }
    expect(checkClip(bare, '01', [{ ref_image_urls: ['photo'] } as Fragment], assets).pictures).toEqual([])
    expect(checkClip(bare, '01', [{ first_frame_origin: 'manual', first_frame_url: 'photo' } as Fragment], assets).pictures).toEqual([])
    expect(checkClip(bare, '01', [], assets).pictures).toEqual([{ kind: 'empty' }])
  })
  it('distinguishes deleted references from images being replaced', () => {
    expect(checkClip(base, '01', [], new Map()).pictures).toEqual([{ kind: 'lost' }])
    const refreshing = checkClip(base, '01', [], assets, undefined, new Map([['a', 'running']]))
    expect(refreshing.pictures[0].kind).toBe('updating')
    expect(pictureWarnings([refreshing]).body).toContain('正在出图')
  })
  it('groups by asset id, keeps each clip link once and puts shared problems first', () => {
    const refs = new Map([...assets, ['b', { ...actor, id: 'b' }] as const])
    const one = checkClip({ ...base, referenced_asset_ids: ['b', 'a'] }, '01', [], refs)
    const two = checkClip({ ...base, id: 'd' }, '04', [], refs)
    const grouped = pictureGroups([one, one, two])
    expect(grouped.map(row => row.issue.asset?.id)).toEqual(['a', 'b'])
    expect([...grouped[0].clips]).toEqual([['01', 'c'], ['04', 'd']])
  })
  it('uses the actual H3 speech and edited cut instead of the original script warning', () => {
    const h3 = (line: string, cut: string) => ({ ...base, duration_sec: 8,
      prompt: `integrated_multimodal_description:\n[Shot 1] ACTIVE SPEAKER: <d>[Chinese]${line}</d>\n[Shot 2] At 00:0${cut}.000, quiet.` })
    const long = '好'.repeat(18)
    expect(checkClip(h3(long, '5'), '01', [shot], assets).timing).toEqual([])
    expect(checkClip(h3('走！', '3'), '01', [shot], assets).timing).toEqual([])
    expect(checkClip(h3(long, '3'), '01', [], assets).timing).toEqual(['镜头 1 共 3 秒，对白 18 字，预计需要 4.8 秒。'])
  })
})

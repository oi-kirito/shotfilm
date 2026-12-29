import { describe, expect, it } from 'vitest'
import type { Clip, Fragment, ProjectAsset } from '../../lib/types'
import { finderRow, matchClip } from './clipFinder'

const actor = { id: 'a', name: '何云舟', aliases: ['船长'] } as ProjectAsset
const room = { id: 'b', name: '驾驶舱' } as ProjectAsset
const refs = new Map([['a', actor], ['b', room]])
const clip = { id: 'c', index: 19, title: '靠岸', referenced_asset_ids: ['b'], prompt: 'Low angle at sunset.' } as Clip
const shots = [
  { body: '暮色渐浓', character_asset_ids: ['a'] },
  { body: '船长拍了拍同伴的肩膀，指着海面说：“前面就是码头。”' },
] as Fragment[]
const waiting = { text: '待生成', tone: 'warn' }
const ready = { text: '已完成', tone: 'ok' }
const row = finderRow(clip, '02', shots, refs, waiting, false)

describe('finding clips', () => {
  it.each(['2', '02', '片段 02', '第 2 段', '#2', '第2片段'])('matches the visible number %s', query => {
    expect(matchClip(row, query)).toContain('暮色')
  })
  it.each(['0', '-2', '19', '片段 20', '[.*', '9999999999999999999999'])('does not match an unrelated value %s', query => {
    expect(matchClip(row, query)).toBeNull()
  })
  it('matches any shot, an asset name, a pinned alias, title or saved prompt and shows the relevant excerpt', () => {
    expect(matchClip(row, '码头')).toContain('码头')
    expect(matchClip(row, '靠岸')).toContain('暮色')
    expect(matchClip(row, '  SUNSET  ')).toContain('sunset')
    expect(matchClip(row, '驾驶舱')).toContain('驾驶舱')
    expect(matchClip(row, '何云舟')).toContain('何云舟')
    expect(matchClip({ ...row, body: '' }, '船长')).toContain('船长')
    expect(matchClip(row, '  ')).toBe(row.body)
  })
  it('keeps writing, queued, failed and stale states distinct, even when the old file still plays', () => {
    const old = { ...clip, video_url: 'old.mp4', video_status: 'stale', prompt_stale: true } as Clip
    expect(finderRow(old, '02', shots, refs, ready, false)).toMatchObject({ state: 'pending', label: '成片过期', draft: true })
    expect(finderRow(old, '02', shots, refs, ready, true)).toMatchObject({ state: 'active', label: '正在写稿', draft: false })
    expect(finderRow(old, '02', shots, refs, { tone: 'warn', text: '等前镜末帧' }, false).state).toBe('active')
    expect(finderRow(old, '02', shots, refs, { tone: 'err', text: '失败' }, false).state).toBe('failed')
  })
  it('counts completed fragment-level output without treating a blank prompt as ready to use', () => {
    const members = [{ status: 'ready', video_url: 'shot.mp4' }] as Fragment[]
    const saved = { ...clip, video_status: 'ready', prompt: '  ' } as Clip
    expect(finderRow(saved, '01', members, refs, ready, false)).toMatchObject({ state: 'ready', draft: true })
    expect(finderRow(saved, '01', [], refs, ready, false).state).toBe('pending')
  })
})

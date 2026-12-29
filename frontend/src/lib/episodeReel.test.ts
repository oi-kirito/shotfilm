import { describe, expect, it } from 'vitest'
import { buildReel, clock, firstReady, layoutReel, locate, nextReady, partStart, reelFromPlan, reelRanges, reelStats } from './episodeReel'
import type { Clip, Fragment } from './types'

const clip = (index: number, extra: Partial<Clip> = {}) =>
  ({ id: `c${index}`, index, title: `片段${index}`, duration_sec: 5, video_url: null, video_status: 'pending', source_segment_ids: [], ...extra }) as Clip
const frag = (id: string, index: number, extra: Partial<Fragment> = {}) =>
  ({ id, index, clip_index: null, duration_sec: 2, video_url: null, status: 'pending', ...extra }) as Fragment

describe('整集预览时间轴', () => {
  const clips = [
    clip(2, { source_segment_ids: ['f1', 'f2'] }),
    clip(1, { video_url: '/static/c1.mp4', video_status: 'ready' }),
    clip(3, { source_segment_ids: ['f3', 'f4'] }),
    clip(4),
  ]
  const frags = [
    frag('f1', 1, { video_url: '/static/f1.mp4' }),
    frag('f2', 2, { video_url: '/static/f2.mp4', duration_sec: 3 }),
    frag('f3', 3, { video_url: '/static/f3.mp4' }),
    frag('f4', 4),
  ]
  const segs = buildReel(clips, frags)

  it('按预检选择多镜成片，忽略未出齐片段的残留文件，旧版本号不影响列表位置', () => {
    const row = { clip_id: 'c2', index: 8, ready: true, parts: 2, stale: true,
      duration_sec: 10, preview_urls: ['/static/b.mp4', '/static/a.mp4'] }
    const result = reelFromPlan([row,
      { ...row, clip_id: 'c7', index: 11, ready: false, reason: '成片文件丢失' }], segs)
    expect(result[0]).toMatchObject({ sources: row.preview_urls, stale: true, partDurations: [5, 5] })
    expect(result[1]).toMatchObject({ sources: [], stale: false, reason: '成片文件丢失' })
    expect(reelStats(result)).toMatchObject({ ready: 1, readySeconds: 10, totalSeconds: 20 })
    expect(reelRanges(result, s => !s.ready)).toBe('02')
    expect(reelRanges(result, s => !s.ready || s.stale)).toBe('01–02')
  })

  it('旧版预检仅按同一片段补齐地址，片数不符时拒绝误播', () => {
    const row = { clip_id: 'c2', index: 1, ready: true, parts: 2, stale: false }
    expect(reelFromPlan([row], segs)[0].partDurations).toEqual([2, 3])
    expect(() => reelFromPlan([{ ...row, parts: 1 }], segs)).toThrow('不一致')
    expect(() => reelFromPlan([{ ...row, preview_urls: ['', 'a'] }], segs)).toThrow('不一致')
    expect(() => reelFromPlan([{ ...row, preview_urls: [] }], segs)).toThrow('不一致')
    expect(() => reelFromPlan([{ ...row, clip_id: 'gone' }], segs)).toThrow('不一致')
  })

  it('旧项目跳过失效片段，部分成员丢失时不拼接残余分镜', () => {
    const one = frag('f1', 1, { video_url: '/static/f1.mp4', clip_index: 2 })
    const list = buildReel([clip(1, { is_current: false }), clip(2, { source_segment_ids: ['f1', 'removed'] }),
      clip(3, { source_segment_ids: ['missing'] })], [one, { ...one, id: 'orphan', clip_index: 3 }])
    expect(list.map(s => s.index)).toEqual([2, 3])
    expect(list.every(s => !s.ready)).toBe(true)
  })

  it('按片段号排序，片段级成片优先，成员全有片才算出片', () => {
    expect(segs.map((s) => s.index)).toEqual([1, 2, 3, 4])
    expect(segs[0].sources).toEqual(['/static/c1.mp4'])
    expect(segs[1].sources).toEqual(['/static/f1.mp4', '/static/f2.mp4'])
    expect(segs[1].partDurations).toEqual([2, 3])
    expect(segs.map((s) => s.ready)).toEqual([true, true, false, false])
    expect(segs[2].reason).toBe('部分分镜未出片')
    expect(segs[3].reason).toBe('未出片')
  })

  it('统计已出片段数和总时长，空档也占时长', () => {
    const st = reelStats(segs)
    expect(st).toMatchObject({ total: 4, ready: 2, missing: [3, 4], readySeconds: 10, totalSeconds: 20 })
  })

  it('真实时长覆盖声明时长；拖动定位到段内具体哪一条', () => {
    const actual = { '/static/f1.mp4': 2.5 }
    const layout = layoutReel(segs, actual)
    expect(layout.durs).toEqual([5, 5.5, 5, 5])
    expect(layout.starts).toEqual([0, 5, 10.5, 15.5])
    expect(locate(segs, layout, 8, actual)).toEqual({ seg: 1, part: 1, offset: 0.5 })
    expect(locate(segs, layout, 12, actual)).toEqual({ seg: 2, part: 0, offset: 0 })
    expect(locate(segs, layout, 999, actual)?.seg).toBe(3)
    expect(partStart(segs[1], 1, actual)).toBe(2.5)
  })

  it('跳过空档找下一段', () => {
    expect(firstReady(segs)).toBe(0)
    expect(nextReady(segs, 1)).toBe(-1)
    expect(nextReady(segs, 0)).toBe(1)
  })

  it('没有片段 / 全部未出片', () => {
    expect(buildReel([], [])).toEqual([])
    const none = buildReel([clip(1)], [])
    expect(firstReady(none)).toBe(-1)
    expect(reelStats(none).ready).toBe(0)
  })

  it('时码', () => {
    expect(clock(0)).toBe('00:00')
    expect(clock(83.4)).toBe('01:23')
    expect(clock(3725)).toBe('1:02:05')
  })
})

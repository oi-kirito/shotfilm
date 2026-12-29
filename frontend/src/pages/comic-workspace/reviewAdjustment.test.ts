import { describe, expect, it } from 'vitest'
import { composeReview, mergeReview, removeReview, shotAt, speakingNote, type ReviewShot } from './reviewAdjustment'

const one: ReviewShot = { start: 0, end: 100, label: '镜头 1', lines: [
  { speaker: '叶青', kind: 'inner', text: '车来了' },
] }
const two: ReviewShot = { start: 100, end: 260, label: '镜头 2', lines: [
  { speaker: '李岩', kind: 'dialogue', text: '等等' },
  { speaker: '站台广播', kind: 'broadcast', text: '请上车' },
] }
const mark = { at: 100, kind: '口型', note: '听者抢话' }

describe('审片返修范围', () => {
  it('sends only the marked shot and deduplicates speaking directions across marks', () => {
    const text = composeReview([{ ...mark, at: 170, kind: '声音' }, mark], [one, two])
    expect(text.indexOf('00:01.00')).toBeLessThan(text.indexOf('00:01.70'))
    expect(text).not.toContain('叶青')
    expect(text).toContain('李岩（对白 · 开口）')
    expect(text.match(/站台广播/g)).toHaveLength(1)
    expect(text).not.toContain('请上车')
  })

  it('never guesses on overlapping windows, gaps, silence or unassigned dialogue', () => {
    expect(shotAt([one, { ...two, start: 80 }], 90)).toBeNull()
    expect(shotAt([one, two], 260)).toBeNull()
    expect(speakingNote({ ...two, lines: [] })).toBe('')
    expect(speakingNote({ ...one, lines: [{ kind: 'dialogue', speaker: '', text: '等等' }] })).toBe('')
    expect(composeReview([{ ...mark, kind: '场景' }], [two])).not.toContain('李岩')
  })

  it('respects hand-added guidance and preserves all note text', () => {
    const note = '原始备注\n' + speakingNote(two)
    const text = composeReview([{ ...mark, note }], [two])
    expect(text).toContain(note)
    expect(text.match(/李岩/g)).toHaveLength(1)
    expect(composeReview([], [one, two])).toBe('')
  })

  it('replaces the exact prior list in place and leaves a manually modified list intact', () => {
    const old = { text: '保留开头\n原清单\n加上结尾', review: '原清单' }
    expect(mergeReview(old, '新清单')).toBe('保留开头\n新清单\n加上结尾')
    expect(mergeReview(old, '原清单')).toBe(old.text)
    expect(mergeReview({ ...old, text: '新清单\n我改过的清单' }, '新清单')).toBe('新清单\n我改过的清单')
    expect(mergeReview({ ...old, text: '改过的清单' }, '新清单')).toBe('改过的清单\n新清单')
    expect(mergeReview({ text: '手改' }, '')).toBe('手改')
  })

  it('removes only a single intact list and leaves manually changed or ambiguous content alone', () => {
    const review = '返修清单\n 02 口型'
    for (const text of [review + '\n手写', '手写\n' + review]) {
      expect(removeReview({ text, review }).text).toBe('手写')
    }
    expect(removeReview({ text: '上文\n' + review + '\n下文', review }).text).toBe('上文\n下文')
    for (const text of ['手改清单', review + '\n' + review]) {
      const draft = { text, review }
      expect(removeReview(draft)).toBe(draft)
    }
  })

  it('can drop a trailing mark even when the chosen text is a prefix of the old list', () => {
    const first = { at: 90, kind: '其他', note: '把光调暗' }
    const last = { at: 130, kind: '其他', note: '门口反射过亮' }
    const review = composeReview([first, last], [])
    const next = composeReview([first], [])
    expect(mergeReview({ text: review, review }, next)).toBe(next)
  })
})

import { expect, it } from 'vitest'
import { promptChanges } from './promptDiff'

it('matches the same lines after an insertion and highlights only the changed text', () => {
  const left = '渡口\n阿诚：今天走。\n远景\n淡出'
  const right = '渡口\n船靠岸。\n阿诚：今天走。\n近景\n淡出'
  const pairs = promptChanges(left, right)
  expect(pairs.map(p => [left.slice(...p.left), right.slice(...p.right)])).toEqual([
    ['', '船靠岸。\n'], ['远', '近'],
  ])
  expect(promptChanges(right, left)).toEqual(pairs.map(p => ({ left: p.right, right: p.left })))
})

it.each([
  ['😀', '😁'], ['𠮷', '吉'], ['𠮷', '𡮷'], ['\n', ''], ['', '有人吗？'], ['', '  '],
])('keeps Unicode and whitespace changes visible for %j and %j', (a, b) => {
  const [first] = promptChanges(a, b)
  expect(a.slice(...first.left)).toBe(a)
  expect(b.slice(...first.right)).toBe(b)
})

it('covers the exact original text even for long unrelated drafts and repeated blank lines', () => {
  const left = '\n\n' + '船离岸。\r\n'.repeat(2100) + '停'
  const right = '风起。\n'.repeat(1800) + '\n\n终'
  const pairs = promptChanges(left, right)
  expect(pairs.length).toBeLessThan(210)
  let i = 0, j = 0
  for (const { left: [a, b], right: [c, d] } of pairs) {
    expect(a).toBeGreaterThanOrEqual(i)
    expect(c).toBeGreaterThanOrEqual(j)
    expect(left.slice(i, a)).toBe(right.slice(j, c))
    i = b
    j = d
  }
  expect(left.slice(i)).toBe(right.slice(j))
  expect(promptChanges(left, left)).toEqual([])
})

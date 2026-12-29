/** 每对范围都是原文的 UTF-16 偏移，插入 / 删除在另一份稿中是零宽标记。 */
export type PromptChange = { left: [number, number], right: [number, number] }

function trimChange(a: string, b: string, i: number, j: number): PromptChange {
  let head = 0
  let tail = 0
  while (head < a.length && a[head] === b[head]) head++
  while (tail < Math.min(a.length, b.length) - head && a.at(-tail - 1) === b.at(-tail - 1)) tail++
  // 不拆开 emoji 和扩展区汉字的代理对。
  if (/[\uD800-\uDBFF]/.test(a[head - 1])) head--
  if (tail && /[\uDC00-\uDFFF]/.test(a[a.length - tail])) tail--
  return { left: [i + head, i + a.length - tail], right: [j + head, j + b.length - tail] }
}

export function promptChanges(left: string, right: string): PromptChange[] {
  if (left === right) return []
  const a = left.split(/(?<=\n)/)
  const b = right.split(/(?<=\n)/)
  const changes: PromptChange[] = []
  let i = 0, j = 0, x = 0, y = 0
  while (i < a.length || j < b.length) {
    let takeA = i < a.length ? 1 : 0
    let takeB = j < b.length ? 1 : 0
    if (a[i] !== b[j]) {
      // 只在附近寻找下一条相同行。避免插入一行后整篇错位，也避免长稿的平方级开销。
      if (changes.length >= 200) {
        changes.push(trimChange(left.slice(x), right.slice(y), x, y))
        break
      }
      for (let d = 1; d <= 24 && i < a.length && j < b.length; d++) {
        if (a[i + d] === b[j]) { takeA = d; takeB = 0; break }
        if (b[j + d] === a[i]) { takeA = 0; takeB = d; break }
        if (a[i + d] === b[j + d]) break
      }
      const partA = a.slice(i, i + takeA).join('')
      const partB = b.slice(j, j + takeB).join('')
      changes.push(trimChange(partA, partB, x, y))
      x += partA.length
      y += partB.length
    } else {
      x += a[i].length
      y += b[j].length
    }
    i += takeA
    j += takeB
  }
  return changes
}

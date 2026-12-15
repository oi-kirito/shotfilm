/**
 * 长篇小说 / 剧本「分批导入」用的纯函数：估算集数、按章节切分、判断是否重复导入。
 * 不依赖 React，方便单测（scriptParts.test.ts）。
 */

/** 单次「继续导入」建议的最大字数：解析接口要把整段改写成分集剧本，太长会被模型截断 */
export const PART_CHAR_LIMIT = 12000

/** 章节 / 分集标题：第12章、第十二集、Chapter 3、## 第3回 */
const HEADING_RE =
  /^[ \t]*(?:#{1,6}[ \t]*)?(?:第[ \t]*[0-9０-９零〇一二两三四五六七八九十百千]+[ \t]*[章集回节幕]|chapter[ \t]+\d+)[^\n]{0,40}$/gim

export function countText(text: string): number {
  return text.replace(/\s/g, '').length
}

export function chapterHeadings(text: string): string[] {
  return (text.match(HEADING_RE) || []).map((line) => line.trim())
}

/** 预计能拆成几集：有「第N集」标题就按标题数，否则按每集约 1500 字估 */
export function estimateEpisodes(text: string): number {
  const chars = countText(text)
  if (!chars) return 0
  const episodeHeads = chapterHeadings(text).filter((line) => /集/.test(line))
  if (episodeHeads.length) return episodeHeads.length
  return Math.max(1, Math.round(chars / 1500))
}

/**
 * 按章节标题把长文切成不超过 limit 字的若干段（尽量整章放在一起）；
 * 没有章节标题或单章超长时，退回按空行 / 句号切。
 */
export function splitIntoParts(text: string, limit = PART_CHAR_LIMIT): string[] {
  const source = text.replace(/\r\n?/g, '\n').trim()
  if (!source) return []
  if (countText(source) <= limit) return [source]
  const starts: number[] = []
  HEADING_RE.lastIndex = 0
  for (let m = HEADING_RE.exec(source); m; m = HEADING_RE.exec(source)) {
    starts.push(m.index)
    if (m.index === HEADING_RE.lastIndex) HEADING_RE.lastIndex++
  }
  let units: string[]
  if (starts.length >= 2) {
    if (starts[0] !== 0) starts.unshift(0)
    units = starts.map((start, i) => source.slice(start, starts[i + 1] ?? source.length).trim()).filter(Boolean)
  } else {
    units = source.split(/\n\s*\n/).map((s) => s.trim()).filter(Boolean)
  }
  /* 超长章节优先按句切，单句也超限时才按字切。 */
  const fine: string[] = []
  for (const unit of units) {
    if (countText(unit) <= limit) {
      fine.push(unit)
      continue
    }
    let buf = ''
    let size = 0
    for (const piece of unit.split(/(?<=[。！？!?…])/)) {
      const pieceSize = countText(piece)
      if (size && size + pieceSize > limit) {
        fine.push(buf.trim())
        buf = ''
        size = 0
      }
      if (pieceSize <= limit) {
        buf += piece
        size += pieceSize
        continue
      }
      for (const char of piece) {
        const width = /\s/.test(char) ? 0 : char.length
        if (size && size + width > limit) {
          fine.push(buf.trim())
          buf = ''
          size = 0
        }
        buf += char
        size += width
      }
    }
    if (buf.trim()) fine.push(buf.trim())
  }
  const parts: string[] = []
  let current = ''
  let currentSize = 0
  for (const unit of fine) {
    const unitSize = countText(unit)
    if (current && currentSize + unitSize > limit) {
      parts.push(current.trim())
      current = ''
      currentSize = 0
    }
    current += (current ? '\n\n' : '') + unit
    currentSize += unitSize
  }
  if (current.trim()) parts.push(current.trim())
  return parts
}

/** 保持既有指纹长度，同时避免截断扩展汉字或表情产生无效的 JSON 字符串。 */
export function textPrefix(text: string, limit: number): string {
  return text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '')
}

/** 开头指纹：去掉空白和标点后的前 n 个字，用来判断「这段是不是已经导入过」 */
export function headPrint(text: string, n = 40): string {
  return textPrefix(text.replace(/[\s\p{P}\p{S}]/gu, ''), n)
}

/** 已导入的文字预先去掉空白和标点（每次按键都要比对，长剧本别每次重算） */
export function normalizeTexts(texts: string[]): string[] {
  return texts.map((text) => headPrint(text, Number.MAX_SAFE_INTEGER)).filter(Boolean)
}

/**
 * 这段是不是已经导入过：开头指纹出现在已导入的原文 / 分集正文里，或和某次导入的开头一致。
 * 返回命中的说明，没命中返回 null。norm = normalizeTexts(texts) 的结果，传了就不再重算。
 */
export function findDuplicate(
  source: string,
  imported: { heads: string[]; texts: string[]; norm?: string[] },
): string | null {
  const head = headPrint(source, 40)
  if (head.length < 12) return null
  /* p12：太短的旧指纹（只剩「第二章」几个字）不参与比对，免得任何以它开头的内容都被当成重复 */
  const partIndex = imported.heads.findIndex((h) => h && h.length >= 12 && (h === head || h.startsWith(head) || head.startsWith(h)))
  if (partIndex >= 0) return `和第 ${partIndex + 1} 部分的开头一致`
  const opening = headPrint(source.split(/[。！？!?]/, 1)[0], 24)
  const probe = opening.length >= 12 ? opening : headPrint(source, 24)
  const norm = imported.norm ?? normalizeTexts(imported.texts)
  if (norm.some((text) => text.includes(probe))) return '开头这段文字已经出现在已导入的剧本里'
  return null
}

/** 按章节标题切开（至少两章才切）；第一个标题之前的文字算单独一段 */
function chapterUnits(text: string): { label: string; text: string }[] {
  const source = text.replace(/\r\n?/g, '\n').trim()
  const starts: number[] = []
  HEADING_RE.lastIndex = 0
  for (let m = HEADING_RE.exec(source); m; m = HEADING_RE.exec(source)) {
    starts.push(m.index)
    if (m.index === HEADING_RE.lastIndex) HEADING_RE.lastIndex++
  }
  HEADING_RE.lastIndex = 0
  if (starts.length < 2) return []
  if (starts[0] !== 0) starts.unshift(0)
  return starts
    .map((start, i) => source.slice(start, starts[i + 1] ?? source.length).trim())
    .filter(Boolean)
    .map((unit) => ({ label: unit.split('\n', 1)[0].trim().slice(0, 24), text: unit }))
}

/** 比对章节时通常取正文，正文太短则连标题一起取。 */
function normalizedUnit(unit: string): string {
  const lines = unit.split('\n')
  const body = lines.length > 1 ? lines.slice(1).join('\n') : unit
  const normalized = headPrint(body, Number.MAX_SAFE_INTEGER)
  return normalized.length >= 12 ? normalized : headPrint(unit, Number.MAX_SAFE_INTEGER)
}

/** 每章开头的指纹，记进导入记录，下次续导入时用来认出「前几章已经导入过」 */
export function chapterPrints(text: string): string[] {
  const units = chapterUnits(text)
  return (units.length ? units.map((u) => u.text) : [text])
    .map(unit => textPrefix(normalizedUnit(unit), 24)).filter((p) => p.length >= 12)
}

/**
 * p12：粘进来的内容里，开头连续几章已经导入过（常见：从上次导入的最后一章开始复制）。
 * 返回已导入的章数、章名和去掉这几章后剩下的内容；不到两章或第一章就是新的，count = 0。
 */
export function leadingImportedChapters(
  source: string,
  imported: { prints: string[]; norm: string[] },
): { count: number; labels: string[]; rest: string } {
  const units = chapterUnits(source)
  const known = new Set(imported.prints.filter((p) => p && p.length >= 12))
  let count = 0
  for (const unit of units) {
    const normalized = normalizedUnit(unit.text)
    const probe = textPrefix(normalized, 24)
    if (probe.length < 12) break
    if (!known.has(probe)) {
      // 仅保存过章节开头时，后半章仍需导入。标题前的序言也要完整匹配。
      const full = chapterHeadings(unit.label).length
        ? normalized
        : headPrint(unit.text, Number.MAX_SAFE_INTEGER)
      if (!imported.norm.some((text) => text.includes(full))) break
    }
    count += 1
  }
  if (!count) return { count: 0, labels: [], rest: source }
  return {
    count,
    labels: units.slice(0, count).map((u) => u.label),
    rest: units.slice(count).map((u) => u.text).join('\n\n'),
  }
}

import { describe, expect, it } from 'vitest'
import { chapterPrints, estimateEpisodes, findDuplicate, headPrint, leadingImportedChapters, normalizeTexts, splitIntoParts } from './scriptParts'
import { friendlyError } from './friendlyError'

describe('scriptParts', () => {
  it('splits a long novel by chapter headings without exceeding the limit', () => {
    let novel = ''
    for (let i = 1; i <= 10; i++) novel += `第${i}章 标题${i}\n${'他走进房间，看着窗外的雨。'.repeat(250)}\n\n`
    const parts = splitIntoParts(novel, 12000)
    expect(parts.length).toBe(4)
    expect(parts[0].startsWith('第1章')).toBe(true)
    expect(parts[1].startsWith('第4章')).toBe(true)
    parts.forEach((part) => expect(part.replace(/\s/g, '').length).toBeLessThanOrEqual(12000))
  })

  it('falls back to sentence cuts when there is no heading', () => {
    const parts = splitIntoParts('句子很长很长。'.repeat(3000), 12000)
    expect(parts.length).toBe(2)
    expect(parts.join('').replace(/\s/g, '').length).toBe(21000)
  })

  it('estimates episodes from 第N集 headings, otherwise by length', () => {
    expect(estimateEpisodes('第1集 a\n内容\n第2集 b\n内容')).toBe(2)
    expect(estimateEpisodes('字'.repeat(4500))).toBe(3)
    expect(estimateEpisodes('')).toBe(0)
  })

  it('splits a single oversized sentence without losing its ending or dividing a Unicode character', () => {
    const text = '夜'.repeat(11999) + '🌙\n走进长廊，'.repeat(2300) + '天亮了。'
    const parts = splitIntoParts(text)
    expect(parts.length).toBeGreaterThan(1)
    for (const part of parts) {
      expect(part.replace(/\s/g, '').length).toBeLessThanOrEqual(12000)
      expect(part).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/)
    }
    expect(parts.join('').replace(/\s/g, '')).toBe(text.replace(/\s/g, ''))
  })

  it('flags a part that was already imported', () => {
    const first = '第1集 雨夜书店\n林川推门进店，雨水顺着伞尖滴落，店主老周头也不抬。'
    expect(findDuplicate(first, { heads: [headPrint(first)], texts: [] })).toContain('第 1 部分')
    expect(findDuplicate('第2集 新内容\n苏晚撑着红伞走进咖啡馆，水珠洒在地上。', { heads: [headPrint(first)], texts: [first] })).toBeNull()
    expect(findDuplicate('林川推门进店，雨水顺着伞尖滴落，店主老周头也不抬。后面不一样', { heads: [], texts: [first] })).not.toBeNull()
  })

  it('keeps stored chapter and source fingerprints valid at a supplementary Han character', () => {
    expect(headPrint('木'.repeat(39) + '𠮷')).toBe('木'.repeat(39))
    const chapter = '第一章\n' + '木'.repeat(23) + '𠮷野'
    const prints = chapterPrints(chapter)
    expect(prints).toEqual(['木'.repeat(23)])
    expect(leadingImportedChapters(chapter + '\n第二章\n新的章节', { prints, norm: [] }).count).toBe(1)
  })

  it('p12: ignores too-short old heads and accepts pre-normalized texts', () => {
    expect(findDuplicate('第二章 夜雨\n苏晚撑着红伞走进咖啡馆，水珠洒在地上。', { heads: ['第二章'], texts: [] })).toBeNull()
    const first = '林川推门进店，雨水顺着伞尖滴落，店主老周头也不抬。'
    expect(findDuplicate(first + '后面', { heads: [], texts: [], norm: normalizeTexts([first]) })).not.toBeNull()
  })

  it('p12: finds leading chapters that were already imported', () => {
    const ch3 = '第3章 雨夜\n林川推门进店，雨水顺着伞尖滴落，店主老周头也不抬。'
    const ch4 = '第4章 来客\n苏晚撑着红伞走进咖啡馆，水珠洒在地上，她四下张望。'
    const ch5 = '第5章 旧信\n老周从柜台底下摸出一封发黄的信，信封上的邮戳是十年前的。'
    const prints = chapterPrints(`${ch3}\n\n${ch4}`)
    expect(prints.length).toBe(2)
    const out = leadingImportedChapters(`${ch4}\n\n${ch5}`, { prints, norm: [] })
    expect(out.count).toBe(1)
    expect(out.labels[0]).toBe('第4章 来客')
    expect(out.rest.startsWith('第5章')).toBe(true)
    /* 首次分析的原文里出现过也算 */
    const viaRaw = leadingImportedChapters(`${ch3}\n\n${ch5}`, { prints: [], norm: normalizeTexts([ch3]) })
    expect(viaRaw.count).toBe(1)
    expect(leadingImportedChapters(`${ch5}\n\n${ch3}`, { prints, norm: [] }).count).toBe(0)
    expect(leadingImportedChapters(ch4, { prints, norm: [] }).count).toBe(0)
  })

  it('keeps a chapter when the saved episode only contains its opening', () => {
    const opening = '渡船缓缓离岸，码头上最后一盏灯也熄灭了。她攥着船票，仍然没有回头。'
    const chapter = '第三章 渡口\n' + opening + '\n有人从舱底递出一封信。'
    const next = '第四章 来信\n信封上写着母亲的名字。'
    const source = chapter + '\n\n' + next
    expect(leadingImportedChapters(source, { prints: [], norm: normalizeTexts([opening]) }).rest).toBe(source)
    expect(leadingImportedChapters(source, { prints: [], norm: normalizeTexts([chapter]) }).rest).toBe(next)
  })
})

describe('friendlyError', () => {
  it('rewrites technical upstream errors into Chinese with a fix entry', () => {
    const notFound = friendlyError('上游 404：404 page not found')
    expect(notFound.text).toContain('模型服务')
    expect(notFound.fix).toMatchObject({ kind: 'settings', section: 'models' })
    expect(friendlyError('没有可用的video_generation模型，请到后台检查模型配置').text).toContain('视频模型')
    expect(friendlyError('演示视频生成失败：本机 FFmpeg 不可用').text).toContain('ffmpeg')
    expect(friendlyError('剧本分析使用了演示素材，请检查真实文本模型配置后重试').fix?.kind).toBe('settings')
    expect(friendlyError('Failed to fetch').text).toContain('后端')
    expect(friendlyError('connection reset').text.startsWith('操作失败')).toBe(true)
    expect(friendlyError('片段不存在').text).toBe('片段不存在')
  })
})

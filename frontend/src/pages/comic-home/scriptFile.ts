/**
 * 剧本工作室首页专用：在浏览器里把剧本文件读成纯文本。
 *
 * - TXT / MD：自动识别 UTF-8 / UTF-16 / GBK（记事本另存的中文常见 GBK）。
 * - DOCX：本身是 zip，取 word/document.xml 按段落拼正文（和后端 _docx_text 同一思路）。
 *   后端那条 /projects/{id}/script-file 要先有项目，首页还没建项目，所以在前端解析。
 * - PDF：只支持「文本型」PDF —— 解析页面内容流 + 字体的 ToUnicode 编码表。
 *   扫描件 / 加密 / 字体没带编码表的读不出来时，明确告诉用户另存为 TXT，不硬塞乱码。
 *
 * 不依赖任何第三方库：解压用浏览器自带的 DecompressionStream。
 */

export const SCRIPT_CHAR_LIMIT = 100000
/** 文件体积上限：100000 字的 TXT 不到 1MB，DOCX / PDF 带图片会大很多，给足余量 */
const MAX_FILE_BYTES = 40 * 1024 * 1024

export type ScriptFileKind = 'txt' | 'docx' | 'pdf'
export type ParsedScript = { text: string; chars: number; kind: ScriptFileKind; pages?: number }

export class ScriptFileError extends Error {}

export const SCRIPT_ACCEPT =
  '.txt,.md,.markdown,.text,.docx,.pdf,text/plain,text/markdown,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document'

/** 字数：不算空格和换行，和 Word 的「字数」口径一致 */
export function countChars(text: string): number {
  return text.replace(/\s+/g, '').length
}

export function scriptKindOf(file: File): ScriptFileKind | 'doc' | 'unknown' {
  const name = file.name.toLowerCase()
  if (/\.(txt|md|markdown|text)$/.test(name)) return 'txt'
  if (name.endsWith('.docx')) return 'docx'
  if (name.endsWith('.pdf')) return 'pdf'
  if (/\.(doc|wps|rtf|pages|odt)$/.test(name)) return 'doc'
  if ((file.type || '').startsWith('text/')) return 'txt'
  return 'unknown'
}

/** 规整换行和空白：统一 \n、去 BOM、去行尾空格、最多保留一个空行 */
function tidy(raw: string): string {
  return raw
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\u00A0\u3000]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export async function readScriptFile(file: File, onProgress?: (message: string) => void): Promise<ParsedScript> {
  const kind = scriptKindOf(file)
  if (kind === 'doc') {
    throw new ScriptFileError(`暂不支持该格式（${extOf(file.name)}），请另存为 TXT 或 DOCX 后再上传`)
  }
  if (kind === 'unknown') {
    throw new ScriptFileError(`暂不支持该格式${file.name.includes('.') ? `（${extOf(file.name)}）` : ''}，请另存为 TXT 后再上传。支持 TXT、DOCX、文本型 PDF`)
  }
  if (file.size === 0) throw new ScriptFileError('这个文件是空的，请换一个文件')
  if (file.size > MAX_FILE_BYTES) {
    throw new ScriptFileError(`文件太大（${(file.size / 1024 / 1024).toFixed(1)}MB，上限 40MB）。请只保留剧本正文，或另存为 TXT 后再上传`)
  }
  let bytes: Uint8Array
  try {
    bytes = new Uint8Array(await file.arrayBuffer())
  } catch {
    throw new ScriptFileError('文件读取失败，请确认文件没有被其他程序占用后重试')
  }

  let text = ''
  let pages: number | undefined
  if (kind === 'txt') {
    text = decodeText(bytes)
  } else if (kind === 'docx') {
    onProgress?.('正在解析 Word 文档…')
    text = await docxText(bytes)
  } else {
    onProgress?.('正在解析 PDF…')
    const out = await pdfText(bytes, onProgress)
    text = out.text
    pages = out.pages
  }
  /* p12：编码认错时读出来是一串「�」或夹着空字符，别把乱码当剧本塞进去（导入后分析只会更乱） */
  if (kind === 'txt' && looksGarbled(text)) {
    throw new ScriptFileError('这个文件的文字编码认不出来，读出来是乱码。请用记事本打开它，「另存为」时编码选「UTF-8」，再重新上传')
  }
  text = tidy(text.replace(/\u0000/g, ''))
  if (!text) {
    throw new ScriptFileError(kind === 'pdf'
      ? '没有从这个 PDF 里读到文字：它可能是扫描件或图片型 PDF。请使用文本型 PDF，或另存为 TXT 后上传'
      : '文件里没有读到文字内容，请检查文件后重试')
  }
  return { text, chars: countChars(text), kind, pages }
}

function extOf(name: string) {
  const m = /\.[^.]+$/.exec(name)
  return m ? m[0].toUpperCase().slice(1) : '未知格式'
}

/* ---------------------------------------------------------------- TXT */

/** 乱码判断：替换符「�」或空字符超过 1%（至少 3 个） */
export function looksGarbled(text: string): boolean {
  if (!text) return false
  let bad = 0
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c === 0xfffd || c === 0) bad++
  }
  return bad >= 3 && bad > text.length * 0.01
}

/** 没有 BOM 的 UTF-16：英文 / 数字 / 标点那半边字节是 0（只看前 4000 字节） */
function sniffUtf16(bytes: Uint8Array): 'utf-16le' | 'utf-16be' | null {
  const n = Math.min(bytes.length, 4000) & ~1
  if (n < 8) return null
  let evenZero = 0
  let oddZero = 0
  for (let i = 0; i < n; i += 2) {
    if (bytes[i] === 0) evenZero++
    if (bytes[i + 1] === 0) oddZero++
  }
  const pairs = n / 2
  if (oddZero > pairs * 0.2 && evenZero < pairs * 0.02) return 'utf-16le'
  if (evenZero > pairs * 0.2 && oddZero < pairs * 0.02) return 'utf-16be'
  return null
}

function decodeText(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes)
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes)
  const utf16 = sniffUtf16(bytes)
  if (utf16) return new TextDecoder(utf16).decode(bytes)
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    /* 不是合法 UTF-8：中文 Windows 记事本的「ANSI」就是 GBK */
    try {
      return new TextDecoder('gb18030').decode(bytes)
    } catch {
      return new TextDecoder('utf-8').decode(bytes)
    }
  }
}

/* ---------------------------------------------------------------- 解压 */

async function inflate(data: Uint8Array, format: 'deflate' | 'deflate-raw'): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new ScriptFileError('当前浏览器版本过低，无法解析该文件。请升级浏览器，或另存为 TXT 后上传')
  }
  const ds = new DecompressionStream(format)
  const writer = ds.writable.getWriter()
  writer.write(data as unknown as BufferSource).catch(() => undefined)
  writer.close().catch(() => undefined)
  const reader = ds.readable.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
      total += value.length
    }
  } catch (error) {
    /* 末尾多几个垃圾字节也会报错：已经解出来的内容照样用 */
    if (!total) throw error
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

/* ---------------------------------------------------------------- DOCX */

function zipEntry(bytes: Uint8Array, wanted: string): { method: number; data: Uint8Array } | null {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let eocd = -1
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) return null
  const count = dv.getUint16(eocd + 10, true)
  let p = dv.getUint32(eocd + 16, true)
  const utf8 = new TextDecoder('utf-8')
  for (let n = 0; n < count && p + 46 <= bytes.length; n++) {
    if (dv.getUint32(p, true) !== 0x02014b50) break
    const method = dv.getUint16(p + 10, true)
    const csize = dv.getUint32(p + 20, true)
    const nameLen = dv.getUint16(p + 28, true)
    const extraLen = dv.getUint16(p + 30, true)
    const commentLen = dv.getUint16(p + 32, true)
    const localOffset = dv.getUint32(p + 42, true)
    const name = utf8.decode(bytes.subarray(p + 46, p + 46 + nameLen))
    if (name === wanted) {
      const lNameLen = dv.getUint16(localOffset + 26, true)
      const lExtraLen = dv.getUint16(localOffset + 28, true)
      const start = localOffset + 30 + lNameLen + lExtraLen
      return { method, data: bytes.subarray(start, start + csize) }
    }
    p += 46 + nameLen + extraLen + commentLen
  }
  return null
}

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
function unescapeXml(s: string) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : ''
    }
    return XML_ENTITIES[e.toLowerCase()] ?? ''
  })
}

async function docxText(bytes: Uint8Array): Promise<string> {
  const isZip = bytes.length > 4 && bytes[0] === 0x50 && bytes[1] === 0x4b
  const entry = isZip ? zipEntry(bytes, 'word/document.xml') : null
  if (!entry) {
    throw new ScriptFileError(isZip
      ? '这个 DOCX 里没有找到正文，文件可能已损坏。请在 Word 中另存为 TXT 后上传'
      : '无法解析这个 DOCX：文件可能设置了密码或已损坏。请在 Word 中另存为 TXT 后上传')
  }
  let raw: Uint8Array
  if (entry.method === 0) raw = entry.data
  else if (entry.method === 8) raw = await inflate(entry.data, 'deflate-raw')
  else throw new ScriptFileError('这个 DOCX 使用了不常见的压缩方式，暂不支持。请另存为 TXT 后上传')

  let xml = new TextDecoder('utf-8').decode(raw)
  /* 文本框会在 mc:Choice 和 mc:Fallback 各存一份，只留一份；删除修订的文字不要 */
  xml = xml
    .replace(/<mc:Fallback\b[\s\S]*?<\/mc:Fallback>/g, '')
    .replace(/<w:delText\b[^>]*>[\s\S]*?<\/w:delText>/g, '')
    .replace(/<w:instrText\b[^>]*>[\s\S]*?<\/w:instrText>/g, '')
  const body = /<w:body\b[^>]*>([\s\S]*)<\/w:body>/.exec(xml)?.[1] ?? xml
  const lines: string[] = []
  for (const para of body.split(/<\/w:p>/)) {
    let line = ''
    const re = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\s*\/>|<w:(?:br|cr)\b[^>]*\/>/g
    let m: RegExpExecArray | null
    while ((m = re.exec(para))) {
      if (m[1] !== undefined) line += unescapeXml(m[1])
      else if (m[0].startsWith('<w:tab')) line += '\t'
      else line += '\n'
    }
    lines.push(line.replace(/\s+$/, ''))
  }
  return lines.join('\n')
}

/* ---------------------------------------------------------------- PDF */

class PName {
  constructor(public n: string) {}
}
class PStr {
  constructor(public s: string) {}
}
class PRef {
  constructor(public num: number) {}
}
class POp {
  constructor(public op: string) {}
}
class PDict {
  constructor(public m: Record<string, PVal>) {}
  get(key: string): PVal | undefined {
    return this.m[key]
  }
}
type PVal = number | boolean | null | PName | PStr | PRef | POp | PDict | PVal[]

function isWs(c: number) {
  return c === 0 || c === 9 || c === 10 || c === 12 || c === 13 || c === 32
}
function isDelim(c: number) {
  /* ( ) < > [ ] { } / % */
  return c === 40 || c === 41 || c === 60 || c === 62 || c === 91 || c === 93 || c === 123 || c === 125 || c === 47 || c === 37
}

const END = Symbol('end')
type Tok = PVal | typeof END | { mark: '[' | ']' | '<<' | '>>' }

/** 极简 PDF 词法 / 语法解析：够读字典、数组、内容流 */
class PdfParser {
  pos = 0
  constructor(public s: string, start = 0) {
    this.pos = start
  }

  private skipWs() {
    const s = this.s
    while (this.pos < s.length) {
      const c = s.charCodeAt(this.pos)
      if (c === 37) {
        while (this.pos < s.length && s[this.pos] !== '\n' && s[this.pos] !== '\r') this.pos++
      } else if (isWs(c)) this.pos++
      else break
    }
  }

  private token(): Tok {
    this.skipWs()
    const s = this.s
    if (this.pos >= s.length) return END
    const ch = s[this.pos]
    if (ch === '[' || ch === ']') {
      this.pos++
      return { mark: ch }
    }
    if (ch === '<' && s[this.pos + 1] === '<') {
      this.pos += 2
      return { mark: '<<' }
    }
    if (ch === '>' && s[this.pos + 1] === '>') {
      this.pos += 2
      return { mark: '>>' }
    }
    if (ch === '<') {
      const end = s.indexOf('>', this.pos)
      const hex = s.slice(this.pos + 1, end < 0 ? s.length : end).replace(/[^0-9a-fA-F]/g, '')
      this.pos = end < 0 ? s.length : end + 1
      const even = hex.length % 2 ? hex + '0' : hex
      let out = ''
      for (let i = 0; i < even.length; i += 2) out += String.fromCharCode(parseInt(even.slice(i, i + 2), 16))
      return new PStr(out)
    }
    if (ch === '(') return this.literal()
    if (ch === '/') {
      let j = this.pos + 1
      while (j < s.length && !isWs(s.charCodeAt(j)) && !isDelim(s.charCodeAt(j))) j++
      const name = s.slice(this.pos + 1, j).replace(/#([0-9a-fA-F]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)))
      this.pos = j
      return new PName(name)
    }
    if (ch === ')' || ch === '>' || ch === '{' || ch === '}') {
      this.pos++
      return new POp(ch)
    }
    let j = this.pos
    while (j < s.length && !isWs(s.charCodeAt(j)) && !isDelim(s.charCodeAt(j))) j++
    if (j === this.pos) j++
    const word = s.slice(this.pos, j)
    this.pos = j
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(word)) return parseFloat(word)
    if (word === 'true') return true
    if (word === 'false') return false
    if (word === 'null') return null
    return new POp(word)
  }

  private literal(): PStr {
    const s = this.s
    let i = this.pos + 1
    let depth = 1
    let out = ''
    while (i < s.length) {
      const c = s[i]
      if (c === '\\') {
        const n = s[i + 1]
        i += 2
        if (n === 'n') out += '\n'
        else if (n === 'r') out += '\r'
        else if (n === 't') out += '\t'
        else if (n === 'b') out += '\b'
        else if (n === 'f') out += '\f'
        else if (n === '\r') {
          if (s[i] === '\n') i++
        } else if (n === '\n') {
          /* 续行 */
        } else if (n >= '0' && n <= '7') {
          let oct = n
          while (oct.length < 3 && s[i] >= '0' && s[i] <= '7') oct += s[i++]
          out += String.fromCharCode(parseInt(oct, 8) & 0xff)
        } else if (n !== undefined) out += n
        continue
      }
      if (c === '(') depth++
      else if (c === ')') {
        depth--
        if (!depth) {
          i++
          break
        }
      }
      out += c
      i++
    }
    this.pos = i
    return new PStr(out)
  }

  /** 读一个值；遇到结束标记返回 END；数字后跟「n R」合成引用 */
  value(): PVal | typeof END | { mark: ']' | '>>' } {
    const t = this.token()
    if (t === END) return END
    if (typeof t === 'number' && Number.isInteger(t)) {
      const save = this.pos
      const t2 = this.token()
      if (typeof t2 === 'number' && Number.isInteger(t2)) {
        const t3 = this.token()
        if (t3 instanceof POp && t3.op === 'R') return new PRef(t)
      }
      this.pos = save
      return t
    }
    if (t && typeof t === 'object' && 'mark' in t) {
      if (t.mark === '[') {
        const arr: PVal[] = []
        for (;;) {
          const v = this.value()
          if (v === END || (v && typeof v === 'object' && 'mark' in v)) break
          arr.push(v)
        }
        return arr
      }
      if (t.mark === '<<') {
        const m: Record<string, PVal> = {}
        for (;;) {
          const k = this.value()
          if (k === END || (k && typeof k === 'object' && 'mark' in k)) break
          if (!(k instanceof PName)) continue
          const v = this.value()
          if (v === END || (v && typeof v === 'object' && 'mark' in v)) break
          m[k.n] = v
        }
        return new PDict(m)
      }
      return t as { mark: ']' | '>>' }
    }
    return t as PVal
  }
}

type PdfObj = { body: string; stream?: Uint8Array; dict?: PDict; parsed?: PVal }

type CMap = {
  ranges: { len: number; lo: number; hi: number }[]
  map: Map<string, string>
}
type FontInfo = {
  twoByte: boolean
  cmap: CMap | null
  /** 预定义的 Unicode 编码（UniGB-UCS2-H 等）或 GBK 编码 */
  direct: 'utf16' | 'gbk' | 'big5' | null
  /** 是 Identity-H 但没有 ToUnicode：读不出来 */
  unknown: boolean
  diff: Map<number, string>
}

function utf16be(s: string): string {
  let out = ''
  for (let i = 0; i + 1 < s.length; i += 2) out += String.fromCharCode((s.charCodeAt(i) << 8) | s.charCodeAt(i + 1))
  return out
}

function hexToStr(hex: string) {
  let out = ''
  for (let i = 0; i + 1 < hex.length; i += 2) out += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16))
  return out
}

function parseCMap(src: string): CMap {
  const ranges: CMap['ranges'] = []
  const map = new Map<string, string>()
  for (const block of src.matchAll(/begincodespacerange([\s\S]*?)endcodespacerange/g)) {
    for (const m of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) {
      ranges.push({ len: Math.ceil(m[1].length / 2), lo: parseInt(m[1], 16), hi: parseInt(m[2], 16) })
    }
  }
  for (const block of src.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const m of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]*)>/g)) {
      map.set(hexToStr(m[1]), utf16be(hexToStr(m[2])))
    }
  }
  for (const block of src.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const m of block[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(<[0-9a-fA-F]*>|\[[^\]]*\])/g)) {
      const width = m[1].length
      const lo = parseInt(m[1], 16)
      const hi = parseInt(m[2], 16)
      if (!(hi >= lo) || hi - lo > 65535) continue
      const key = (code: number) => hexToStr(code.toString(16).padStart(width, '0'))
      if (m[3][0] === '[') {
        const items = [...m[3].matchAll(/<([0-9a-fA-F]*)>/g)].map((x) => utf16be(hexToStr(x[1])))
        items.forEach((dst, i) => {
          if (lo + i <= hi) map.set(key(lo + i), dst)
        })
      } else {
        const base = utf16be(hexToStr(m[3].slice(1, -1)))
        if (!base) continue
        const head = base.slice(0, -1)
        const last = base.charCodeAt(base.length - 1)
        for (let code = lo; code <= hi; code++) map.set(key(code), head + String.fromCharCode(last + (code - lo)))
      }
    }
  }
  return { ranges, map }
}

async function pdfText(bytes: Uint8Array, onProgress?: (message: string) => void): Promise<{ text: string; pages: number }> {
  const s = latin1(bytes)
  if (!s.startsWith('%PDF') && s.indexOf('%PDF') < 0) {
    throw new ScriptFileError('这个文件不是有效的 PDF，请确认文件格式，或另存为 TXT 后上传')
  }
  if (/\/Encrypt\s*(\d+\s+\d+\s+R|<<)/.test(s)) {
    throw new ScriptFileError('这个 PDF 设置了密码或权限保护，无法读取文字。请去除保护或另存为 TXT 后上传')
  }

  /* 1. 扫出所有对象（后出现的覆盖先出现的，兼容增量更新） */
  const objs = new Map<number, PdfObj>()
  const objRe = /(\d+)\s+(\d+)\s+obj\b/g
  let m: RegExpExecArray | null
  while ((m = objRe.exec(s))) {
    const num = Number(m[1])
    const start = m.index + m[0].length
    const endObj = s.indexOf('endobj', start)
    const streamAt = s.indexOf('stream', start)
    if (streamAt >= 0 && (endObj < 0 || streamAt < endObj) && s.slice(start, streamAt).includes('<<')) {
      let dataStart = streamAt + 6
      if (s[dataStart] === '\r') dataStart++
      if (s[dataStart] === '\n') dataStart++
      const dictStr = s.slice(start, streamAt)
      const lenMatch = /\/Length\s+(\d+)(?!\s+\d+\s+R)/.exec(dictStr)
      let dataEnd = -1
      if (lenMatch) {
        const guess = dataStart + Number(lenMatch[1])
        const probe = s.slice(guess, guess + 24)
        if (/^\s*endstream/.test(probe)) dataEnd = guess
      }
      if (dataEnd < 0) {
        const es = s.indexOf('endstream', dataStart)
        if (es < 0) break
        dataEnd = es
        while (dataEnd > dataStart && (s[dataEnd - 1] === '\n' || s[dataEnd - 1] === '\r')) dataEnd--
      }
      objs.set(num, { body: dictStr, stream: bytes.subarray(dataStart, dataEnd) })
      const after = s.indexOf('endobj', dataEnd)
      objRe.lastIndex = after < 0 ? dataEnd : after
    } else {
      objs.set(num, { body: s.slice(start, endObj < 0 ? s.length : endObj) })
      if (endObj >= 0) objRe.lastIndex = endObj
    }
  }
  if (!objs.size) throw new ScriptFileError('无法解析这个 PDF 的结构，文件可能已损坏。请另存为 TXT 后上传')

  const dictOf = (o: PdfObj): PDict | null => {
    if (o.dict) return o.dict
    const v = new PdfParser(o.body).value()
    o.dict = v instanceof PDict ? v : new PDict({})
    if (!o.stream) o.parsed = v === END || (v && typeof v === 'object' && 'mark' in v) ? null : (v as PVal)
    return o.dict
  }
  const nameOf = (v: PVal | undefined) => (v instanceof PName ? v.n : '')
  const filtersOf = (d: PDict) => {
    const f = d.get('Filter')
    return f instanceof PName ? [f.n] : Array.isArray(f) ? f.map(nameOf) : []
  }
  const streamCache = new Map<PdfObj, Uint8Array | null>()
  const decodeStream = async (o: PdfObj): Promise<Uint8Array | null> => {
    if (!o.stream) return null
    if (streamCache.has(o)) return streamCache.get(o) ?? null
    const d = dictOf(o) || new PDict({})
    let data: Uint8Array | null = o.stream
    for (const f of filtersOf(d)) {
      if (f === 'FlateDecode' || f === 'Fl') {
        try {
          data = await inflate(data, 'deflate')
        } catch {
          data = null
          break
        }
      } else if (f === 'ASCII85Decode' || f === 'A85') {
        data = ascii85(data)
      } else if (f === 'ASCIIHexDecode' || f === 'AHx') {
        data = asciiHex(data)
      } else {
        /* 图片类（DCT / JBIG2 …）或少见编码：跳过 */
        data = null
        break
      }
    }
    streamCache.set(o, data)
    return data
  }

  /* 2. 对象流里的压缩对象 */
  for (const o of [...objs.values()]) {
    if (!o.stream) continue
    const d = dictOf(o)
    if (!d || nameOf(d.get('Type')) !== 'ObjStm') continue
    const data = await decodeStream(o)
    if (!data) continue
    const text = latin1(data)
    const n = Number(d.get('N')) || 0
    const first = Number(d.get('First')) || 0
    const head = text.slice(0, first).trim().split(/\s+/).map(Number)
    for (let i = 0; i < n; i++) {
      const num = head[i * 2]
      const off = head[i * 2 + 1]
      const next = i + 1 < n ? head[(i + 1) * 2 + 1] : text.length - first
      if (!Number.isFinite(num) || objs.has(num)) continue
      objs.set(num, { body: text.slice(first + off, first + next) })
    }
  }

  const resolve = (v: PVal | undefined, depth = 0): PVal | undefined => {
    if (!(v instanceof PRef) || depth > 8) return v
    const o = objs.get(v.num)
    if (!o) return undefined
    if (o.stream) return dictOf(o) ?? undefined
    dictOf(o)
    return resolve(o.parsed ?? undefined, depth + 1)
  }
  const dictAt = (v: PVal | undefined): PDict | null => {
    const r = resolve(v)
    return r instanceof PDict ? r : null
  }

  /* 3. 页面顺序：Root → Pages → Kids；找不到就按对象号收集 /Type /Page */
  const pages: PDict[] = []
  const rootMatch = [...s.matchAll(/\/Root\s+(\d+)\s+\d+\s+R/g)].pop()
  const seen = new Set<PDict>()
  const walk = (node: PDict | null, depth: number) => {
    if (!node || depth > 32 || seen.has(node)) return
    seen.add(node)
    const type = nameOf(node.get('Type'))
    const kids = resolve(node.get('Kids'))
    if (type === 'Page' || (!Array.isArray(kids) && node.get('Contents') !== undefined)) {
      pages.push(node)
      return
    }
    if (Array.isArray(kids)) for (const k of kids) walk(dictAt(k), depth + 1)
  }
  if (rootMatch) {
    const root = dictAt(new PRef(Number(rootMatch[1])))
    walk(dictAt(root?.get('Pages')), 0)
  }
  if (!pages.length) {
    for (const num of [...objs.keys()].sort((a, b) => a - b)) {
      const o = objs.get(num)
      if (!o || o.stream) continue
      const d = dictOf(o)
      if (d && nameOf(d.get('Type')) === 'Page') pages.push(d)
    }
  }
  if (!pages.length) throw new ScriptFileError('这个 PDF 里没有找到页面，文件可能已损坏。请另存为 TXT 后上传')

  /* 4. 字体 → 解码方式 */
  const fontCache = new Map<PDict, FontInfo>()
  const fontInfo = async (font: PDict): Promise<FontInfo> => {
    const hit = fontCache.get(font)
    if (hit) return hit
    const subtype = nameOf(font.get('Subtype'))
    const enc = resolve(font.get('Encoding'))
    const encName = nameOf(enc)
    const info: FontInfo = { twoByte: subtype === 'Type0', cmap: null, direct: null, unknown: false, diff: new Map() }
    const tu = font.get('ToUnicode')
    if (tu instanceof PRef) {
      const o = objs.get(tu.num)
      const data = o ? await decodeStream(o) : null
      if (data) {
        const cm = parseCMap(latin1(data))
        if (cm.map.size) info.cmap = cm
      }
    }
    if (!info.cmap && subtype === 'Type0') {
      if (/UCS2|UTF16/i.test(encName)) info.direct = 'utf16'
      else if (/^(GBK|GBpc|GBK2K|GB-EUC|GBT)/i.test(encName)) info.direct = 'gbk'
      else if (/^(B5|ETen|HKscs)/i.test(encName)) info.direct = 'big5'
      else info.unknown = true
    }
    if (enc instanceof PDict) {
      const diffs = resolve(enc.get('Differences'))
      if (Array.isArray(diffs)) {
        let code = 0
        for (const d of diffs) {
          if (typeof d === 'number') code = d
          else if (d instanceof PName) {
            const g = glyphChar(d.n)
            if (g) info.diff.set(code, g)
            code++
          }
        }
      }
    }
    fontCache.set(font, info)
    return info
  }

  let unmapped = 0
  let mapped = 0
  const decodeWith = (info: FontInfo | null, raw: string): string => {
    if (!info) {
      mapped += raw.length
      return raw
    }
    if (info.cmap) {
      const { ranges, map } = info.cmap
      let out = ''
      let i = 0
      while (i < raw.length) {
        let len = 0
        if (ranges.length) {
          for (let l = 1; l <= 4 && i + l <= raw.length; l++) {
            let code = 0
            for (let k = 0; k < l; k++) code = code * 256 + raw.charCodeAt(i + k)
            if (ranges.some((r) => r.len === l && code >= r.lo && code <= r.hi)) {
              len = l
              break
            }
          }
        }
        if (!len) len = info.twoByte ? 2 : 1
        const key = raw.slice(i, i + len)
        const ch = map.get(key)
        if (ch !== undefined) {
          out += ch
          mapped++
        } else if (!info.twoByte && len === 1) {
          const c = raw.charCodeAt(i)
          out += info.diff.get(c) ?? (c >= 32 ? String.fromCharCode(c) : '')
          mapped++
        } else unmapped++
        i += len
      }
      return out
    }
    if (info.direct) {
      const u8 = new Uint8Array(raw.length)
      for (let i = 0; i < raw.length; i++) u8[i] = raw.charCodeAt(i)
      mapped += raw.length
      if (info.direct === 'utf16') return new TextDecoder('utf-16be').decode(u8)
      try {
        return new TextDecoder(info.direct === 'gbk' ? 'gb18030' : 'big5').decode(u8)
      } catch {
        return ''
      }
    }
    if (info.unknown) {
      unmapped += Math.ceil(raw.length / 2)
      return ''
    }
    let out = ''
    for (let i = 0; i < raw.length; i++) {
      const c = raw.charCodeAt(i)
      out += info.diff.get(c) ?? (c >= 32 ? WIN_ANSI[c] ?? String.fromCharCode(c) : '')
    }
    mapped += raw.length
    return out
  }

  /* 5. 逐页跑内容流 */
  const inherited = (page: PDict, key: string): PVal | undefined => {
    let node: PDict | null = page
    for (let depth = 0; node && depth < 32; depth++) {
      const v = node.get(key)
      if (v !== undefined) return v
      node = dictAt(node.get('Parent'))
    }
    return undefined
  }
  const out: string[] = []
  const runContent = async (content: string, resources: PDict | null, depth: number) => {
    const fonts = dictAt(resources?.get('Font'))
    const xobjects = dictAt(resources?.get('XObject'))
    const parser = new PdfParser(content)
    let ops: PVal[] = []
    let font: FontInfo | null = null
    let y = 0
    let lastY: number | null = null
    const emit = (raw: string) => {
      const piece = decodeWith(font, raw)
      if (!piece) return
      if (lastY !== null && Math.abs(y - lastY) > 0.5) {
        if (out.length && out[out.length - 1] !== '\n') out.push('\n')
      }
      lastY = y
      out.push(piece)
    }
    const newline = () => {
      if (out.length && out[out.length - 1] !== '\n') out.push('\n')
      lastY = null
    }
    for (let guard = 0; guard < 2_000_000; guard++) {
      const v = parser.value()
      if (v === END) break
      if (v && typeof v === 'object' && 'mark' in v) continue
      if (!(v instanceof POp)) {
        ops.push(v as PVal)
        continue
      }
      const op = v.op
      if (op === 'BI') {
        /* 内嵌图片：跳到 EI */
        const ei = content.indexOf('EI', parser.pos)
        parser.pos = ei < 0 ? content.length : ei + 2
      } else if (op === 'Tf') {
        const fd = dictAt(fonts?.get(nameOf(ops[0])))
        font = fd ? await fontInfo(fd) : null
      } else if (op === 'Tm') {
        y = Number(ops[5]) || 0
      } else if (op === 'Td' || op === 'TD') {
        y += Number(ops[1]) || 0
      } else if (op === 'T*') {
        newline()
      } else if (op === 'Tj') {
        if (ops[0] instanceof PStr) emit(ops[0].s)
      } else if (op === "'" || op === '"') {
        newline()
        const str = ops[ops.length - 1]
        if (str instanceof PStr) emit(str.s)
      } else if (op === 'TJ') {
        const arr = ops[0]
        if (Array.isArray(arr)) {
          for (const item of arr) {
            if (item instanceof PStr) emit(item.s)
            else if (typeof item === 'number' && item < -250) {
              const prev = out[out.length - 1] || ''
              if (/[A-Za-z0-9,.;:!?]$/.test(prev)) out.push(' ')
            }
          }
        }
      } else if (op === 'Do' && depth < 4) {
        const xo = xobjects?.get(nameOf(ops[0]))
        if (xo instanceof PRef) {
          const o = objs.get(xo.num)
          const d = o ? dictOf(o) : null
          if (o && d && nameOf(d.get('Subtype')) === 'Form') {
            const data = await decodeStream(o)
            if (data) await runContent(latin1(data), dictAt(d.get('Resources')) || resources, depth + 1)
          }
        }
      }
      ops = []
    }
  }

  for (let i = 0; i < pages.length; i++) {
    if (pages.length > 3 && (i === 0 || i % 5 === 0)) onProgress?.(`正在解析 PDF 第 ${i + 1} / ${pages.length} 页…`)
    const page = pages[i]
    const resources = dictAt(inherited(page, 'Resources'))
    const contents = resolve(page.get('Contents'))
    const refs: PVal[] = Array.isArray(contents) ? contents : [page.get('Contents') as PVal]
    const parts: string[] = []
    for (const ref of refs) {
      if (!(ref instanceof PRef)) continue
      const o = objs.get(ref.num)
      const data = o ? await decodeStream(o) : null
      if (data) parts.push(latin1(data))
    }
    if (parts.length) await runContent(parts.join('\n'), resources, 0)
    if (out.length && out[out.length - 1] !== '\n') out.push('\n')
    out.push('\n')
  }

  const text = out.join('')
  if (unmapped > 20 && unmapped > mapped * 0.3) {
    throw new ScriptFileError('这个 PDF 的字体没有附带文字编码，无法准确读出文字。请从原文档另存为 TXT 后上传')
  }
  return { text, pages: pages.length }
}

function latin1(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    out += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + 0x8000)))
  }
  return out
}

/** ASCII85（ReportLab 等工具常用）→ 原始字节 */
function ascii85(input: Uint8Array): Uint8Array {
  let s = latin1(input).replace(/\s+/g, '')
  if (s.startsWith('<~')) s = s.slice(2)
  const end = s.indexOf('~>')
  if (end >= 0) s = s.slice(0, end)
  const out: number[] = []
  let group: number[] = []
  const flush = (n: number) => {
    while (group.length < 5) group.push(84)
    let v = 0
    for (const c of group) v = v * 85 + c
    const bytes = [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]
    out.push(...bytes.slice(0, n))
    group = []
  }
  for (const ch of s) {
    if (ch === 'z' && !group.length) {
      out.push(0, 0, 0, 0)
      continue
    }
    const c = ch.charCodeAt(0) - 33
    if (c < 0 || c > 84) continue
    group.push(c)
    if (group.length === 5) flush(4)
  }
  if (group.length > 1) flush(group.length - 1)
  return new Uint8Array(out)
}

function asciiHex(input: Uint8Array): Uint8Array {
  const hex = latin1(input).replace(/>[\s\S]*$/, '').replace(/[^0-9a-fA-F]/g, '')
  const even = hex.length % 2 ? hex + '0' : hex
  const out = new Uint8Array(even.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(even.slice(i * 2, i * 2 + 2), 16)
  return out
}

/** Differences 里常见的字形名 → 字符（只覆盖剧本里会出现的） */
function glyphChar(name: string): string {
  const uni = /^uni([0-9A-Fa-f]{4})$/.exec(name)
  if (uni) return String.fromCharCode(parseInt(uni[1], 16))
  if (name.length === 1) return name
  return GLYPHS[name] ?? ''
}
const GLYPHS: Record<string, string> = {
  space: ' ', comma: ',', period: '.', colon: ':', semicolon: ';', exclam: '!', question: '?', hyphen: '-',
  quoteleft: '‘', quoteright: '’', quotedblleft: '“', quotedblright: '”', quotesingle: "'", quotedbl: '"',
  parenleft: '(', parenright: ')', bracketleft: '[', bracketright: ']', slash: '/', ellipsis: '…', endash: '–', emdash: '—',
  zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9',
}
const WIN_ANSI: Record<number, string> = {
  0x91: '‘', 0x92: '’', 0x93: '“', 0x94: '”', 0x85: '…', 0x96: '–', 0x97: '—', 0x95: '•',
}

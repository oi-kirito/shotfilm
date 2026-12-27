import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { mediaUrl, thumbUrl } from '../lib/api'
import { clipMentionNames, inSpokenLine } from '../lib/clipMentions'
import type { ProjectAsset } from '../lib/types'
import { IconImage } from './Icons'
import Lightbox from './Lightbox'

/**
 * Editable clip prompt.
 *
 * Both `name[creative-asset:id]` and plain `@name` references display a thumbnail.
 * The exact token, including any alias, is kept for editing and saving.
 */

type MentionState = {
  start: number
  query: string
}

function assetToken(asset: ProjectAsset): string {
  return `${asset.name}[creative-asset:${asset.id}]`
}

export function refsToNames(text: string, assets: ProjectAsset[]): string {
  let out = text
  for (const asset of orderedAssets(assets)) {
    out = out.split(assetToken(asset)).join(`@${asset.name}`)
  }
  return out
}

export function refsToVisibleText(text: string, assets: ProjectAsset[]): string {
  return refsToNames(text, assets)
}

function orderedAssets(assets: ProjectAsset[]): ProjectAsset[] {
  return [...assets].filter((asset) => asset.name).sort((a, b) => assetToken(b).length - assetToken(a).length)
}

// 软键盘等原生输入可能产生 A<div>B</div>，空行是 <div><br></div>。
// DOM 转提示词和光标偏移必须按相同规则计算换行，否则 @ 素材会插错位置。
function paragraph(node: Node | null) {
  return node instanceof HTMLElement && (node.tagName === 'DIV' || node.tagName === 'P')
}

function paragraphBreakBefore(node: Node) {
  return node.previousSibling && paragraph(node) ? 1 : 0
}

function breakLength(node: HTMLElement) {
  return !node.previousSibling && (!node.nextSibling || paragraph(node.nextSibling)) ? 0 : 1
}

function serializeNode(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent || ''
  if (!(node instanceof HTMLElement)) return ''
  if (node.dataset.mentionToken) return node.dataset.mentionToken
  if (node.tagName === 'BR') return breakLength(node) ? '\n' : ''
  const prefix = paragraphBreakBefore(node) ? '\n' : ''
  return prefix + Array.from(node.childNodes).map(serializeNode).join('')
}

function serializeEditableValue(root: HTMLElement): string {
  return Array.from(root.childNodes)
    .map(serializeNode)
    .join('')
    .replace(/\u00a0/g, ' ')
    .replace(/\n+$/g, '')
}

function plainTextLength(node: Node): number {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent?.length || 0
  if (node instanceof HTMLElement) {
    if (node.dataset.mentionToken) return node.dataset.mentionToken.length
    if (node.tagName === 'BR') return breakLength(node)
  }
  return Array.from(node.childNodes).reduce((total, child) => total + plainTextLength(child), paragraphBreakBefore(node))
}

function offsetForPoint(root: Node, target: Node, targetOffset: number): number {
  if (root === target) {
    if (root.nodeType === Node.TEXT_NODE) return targetOffset
    return Array.from(root.childNodes)
      .slice(0, targetOffset)
      .reduce((offset, node) => offset + plainTextLength(node), 0)
  }
  let offset = 0
  for (const child of Array.from(root.childNodes)) {
    if (child === target || child.contains(target)) {
      return offset + paragraphBreakBefore(child) + offsetForPoint(child, target, targetOffset)
    }
    offset += plainTextLength(child)
  }
  return offset
}

function selectionOffsets(root: HTMLElement) {
  const selection = window.getSelection()
  const range = selection?.rangeCount ? selection.getRangeAt(0) : null
  if (!range || !root.contains(range.startContainer) || !root.contains(range.endContainer)) {
    const end = serializeEditableValue(root).length
    return { start: end, end }
  }
  const start = offsetForPoint(root, range.startContainer, range.startOffset)
  return { start, end: range.collapsed ? start : offsetForPoint(root, range.endContainer, range.endOffset) }
}

function pointForOffset(root: Node, offset: number): { node: Node; offset: number } {
  if (root.nodeType === Node.TEXT_NODE) {
    return { node: root, offset: Math.min(offset, root.textContent?.length || 0) }
  }
  let remaining = Math.max(0, offset)
  const children = Array.from(root.childNodes)
  for (let index = 0; index < children.length; index += 1) {
    const child = children[index]
    const length = plainTextLength(child)
    if (remaining > length) {
      remaining -= length
      continue
    }
    if (child instanceof HTMLElement && child.dataset.mentionToken) {
      return { node: root, offset: remaining <= length / 2 ? index : index + 1 }
    }
    return pointForOffset(child, remaining - paragraphBreakBefore(child))
  }
  return { node: root, offset: children.length }
}

function setEditorSelection(root: HTMLElement, offset: number, end = offset) {
  const point = pointForOffset(root, Math.max(0, offset))
  const range = document.createRange()
  range.setStart(point.node, point.offset)
  if (end === offset) range.collapse(true)
  else {
    const last = pointForOffset(root, end)
    range.setEnd(last.node, last.offset)
  }
  const selection = window.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)
}

function createReferenceNode(asset: ProjectAsset, token: string): HTMLElement {
  const chip = document.createElement('span')
  chip.className = 'sf-prompt-inline-ref'
  chip.contentEditable = 'false'
  chip.dataset.mentionToken = token
  chip.dataset.assetId = asset.id
  chip.dataset.previewUrl = asset.image_url || ''
  chip.dataset.previewTitle = asset.name
  chip.setAttribute('aria-label', `参考图 ${asset.name}，点击放大`)

  if (asset.image_url) {
    const image = document.createElement('img')
    const original = mediaUrl(asset.image_url)
    image.onerror = () => {
      if (image.getAttribute('src') !== original) image.src = original
      else image.remove()
    }
    image.src = thumbUrl(asset.image_url, 160)
    image.alt = ''
    image.loading = 'lazy'
    image.decoding = 'async'
    chip.appendChild(image)
  }

  const name = document.createElement('span')
  name.className = 'sf-prompt-inline-ref-name'
  name.textContent = token.startsWith('@') ? token : `@${asset.name}`
  chip.appendChild(name)

  const remove = document.createElement('span')
  remove.className = 'sf-prompt-inline-ref-remove'
  remove.setAttribute('role', 'button')
  remove.setAttribute('aria-label', `删除引用 ${asset.name}`)
  remove.title = '删除引用'
  chip.appendChild(remove)
  return chip
}

function renderEditableContent(editor: HTMLElement, value: string, assets: ProjectAsset[]) {
  const fragment = document.createDocumentFragment()
  const references = new Map<string, ProjectAsset | null>()
  if (value.includes('[creative-asset:')) {
    for (const asset of assets) references.set(assetToken(asset), asset)
  }
  if (value.includes('@')) {
    for (const [name, asset] of clipMentionNames(assets)) {
      references.set(`@${name}`, asset?.image_url ? asset : null)
    }
  }
  let cursor = 0
  while (cursor < value.length) {
    let nextIndex = -1
    let nextToken = ''
    for (const token of references.keys()) {
      const index = value.indexOf(token, cursor)
      if (
        index >= 0 &&
        (nextIndex < 0 || index < nextIndex || (index === nextIndex && token.length > nextToken.length))
      ) {
        nextIndex = index
        nextToken = token
      }
    }
    if (nextIndex < 0) {
      fragment.appendChild(document.createTextNode(value.slice(cursor)))
      break
    }
    if (nextIndex > cursor) {
      fragment.appendChild(document.createTextNode(value.slice(cursor, nextIndex)))
    }
    const asset = inSpokenLine(value, nextIndex) ? null : references.get(nextToken)
    fragment.append(asset ? createReferenceNode(asset, nextToken) : nextToken)
    cursor = nextIndex + nextToken.length
  }

  editor.replaceChildren(fragment)
  editor.dataset.empty = value ? 'false' : 'true'
}

function caretRect(editor: HTMLElement): DOMRect {
  const selection = window.getSelection()
  if (selection?.rangeCount) {
    const range = selection.getRangeAt(0).cloneRange()
    if (editor.contains(range.startContainer)) {
      const rect = range.getBoundingClientRect()
      if (rect.width || rect.height) return rect
    }
  }
  return editor.getBoundingClientRect()
}

export default function ClipPromptEditor({
  value,
  onChange,
  assets,
  onBlur,
}: {
  value: string
  onChange: (value: string) => void
  assets: ProjectAsset[]
  onBlur?: () => void
}) {
  const editorRef = useRef<HTMLDivElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const menuId = useId()
  const compositionBase = useRef<string | null>(null)
  const assetsSignatureRef = useRef('')
  const [mention, setMention] = useState<MentionState | null>(null)
  const [highlightedId, setHighlightedId] = useState<string | null>(null)
  const [position, setPosition] = useState({ left: 12, top: 34 })
  const [preview, setPreview] = useState<{
    src: string
    thumb: string
    title: string
  } | null>(null)

  const assetsById = useMemo(() => new Map(assets.map((asset) => [asset.id, asset])), [assets])
  const assetsSignature = useMemo(
    () => JSON.stringify(assets.map(({ id, name, aliases, image_url }) => [id, name, aliases, image_url])),
    [assets],
  )
  const options = useMemo(() => {
    if (!mention) return []
    const query = mention.query.trim().toLowerCase()
    return assets.filter((asset) => asset.status === 'ready' && asset.name && (
      !query || asset.name.toLowerCase().includes(query) ||
      asset.aliases?.some((alias) => alias.toLowerCase().includes(query))
    ))
  }, [mention, assets])
  const highlighted = Math.max(0, options.findIndex((asset) => asset.id === highlightedId))

  function refreshEditor(editor: HTMLElement, text: string, sameText: boolean) {
    const range = document.activeElement === editor ? selectionOffsets(editor) : null
    renderEditableContent(editor, text, assets)
    assetsSignatureRef.current = assetsSignature
    if (range) setEditorSelection(editor, range.start, sameText ? range.end : range.start)
  }

  useLayoutEffect(() => {
    const editor = editorRef.current
    // 后台更新造型时，先让输入法完成选词。切换到另一份提示词仍按新稿显示。
    if (!editor || compositionBase.current === value) return
    const rendered = serializeEditableValue(editor)
    if (rendered === value && assetsSignatureRef.current === assetsSignature) {
      editor.dataset.empty = value ? 'false' : 'true'
      return
    }
    refreshEditor(editor, value, rendered === value)
  }, [value, assets, assetsSignature])

  useLayoutEffect(() => {
    setHighlightedId(null)
  }, [mention?.query])

  useLayoutEffect(() => {
    const menu = menuRef.current
    const item = menu?.querySelector<HTMLElement>('.sf-atitem.on')
    if (!menu || !item) return
    const bottom = item.offsetTop + item.offsetHeight
    if (item.offsetTop < menu.scrollTop) menu.scrollTop = item.offsetTop
    else if (bottom > menu.scrollTop + menu.clientHeight) menu.scrollTop = bottom - menu.clientHeight
  }, [highlighted, mention?.query, options.length])

  useLayoutEffect(() => {
    if (!mention) return
    const frame = requestAnimationFrame(updateMenuPosition)
    return () => cancelAnimationFrame(frame)
  }, [mention, options.length])

  function updateMenuPosition() {
    const editor = editorRef.current
    const wrap = editor?.closest('.sf-prompt-edit')
    if (!editor || !(wrap instanceof HTMLElement)) return
    const rect = caretRect(editor)
    const bounds = wrap.getBoundingClientRect()
    const clipBounds = wrap.closest('.sf-prompt-box')?.getBoundingClientRect() || bounds
    const menuHeight = menuRef.current?.offsetHeight || 216
    const bottom = Math.min(bounds.bottom, clipBounds.bottom, window.innerHeight - 8)
    setPosition({
      left: Math.max(8, Math.min(rect.left - bounds.left, bounds.width - 228)),
      top: Math.max(0, Math.min(rect.bottom - bounds.top + 4, bottom - bounds.top - menuHeight - 8)),
    })
  }

  function syncMention() {
    const editor = editorRef.current
    if (!editor) return
    const offset = selectionOffsets(editor).start
    const before = serializeEditableValue(editor).slice(0, offset)
    const match = /@([^@\s[\]()（）]*)$/.exec(before)
    // 现有图片里的 @ 是原稿的一部分，光标经过它时不弹素材菜单。
    if (!match || inSpokenLine(before, match.index) || pointForOffset(editor, match.index + 1).node === editor) {
      setMention(null)
      return
    }
    setMention({ start: before.lastIndexOf('@'), query: match[1] || '' })
  }

  function emitChange() {
    const editor = editorRef.current
    if (!editor) return
    const next = serializeEditableValue(editor)
    editor.dataset.empty = next ? 'false' : 'true'
    onChange(next)
  }

  function isComposing(event: KeyboardEvent) {
    return compositionBase.current !== null || event.isComposing || event.keyCode === 229
  }

  function openPicker() {
    const editor = editorRef.current
    if (!editor) return
    editor.focus()
    if (!window.getSelection()?.rangeCount || !editor.contains(window.getSelection()!.anchorNode)) {
      setEditorSelection(editor, serializeEditableValue(editor).length)
    }
    setMention({ start: selectionOffsets(editor).start, query: '' })
  }

  function insertAsset(asset: ProjectAsset) {
    const editor = editorRef.current
    if (!editor) return
    editor.focus()
    const currentValue = serializeEditableValue(editor)
    const range = selectionOffsets(editor)
    const replacing = range.start !== range.end
    const start = !replacing && mention ? Math.min(mention.start, range.start) : range.start
    const inserted = assetToken(asset) + (replacing ? '' : ' ')
    const next = `${currentValue.slice(0, start)}${inserted}${currentValue.slice(range.end)}`
    renderEditableContent(editor, next, assets)
    editor.dataset.empty = 'false'
    setEditorSelection(editor, start + inserted.length)
    setMention(null)
    onChange(next)
  }

  function insertPlainText(text: string) {
    const editor = editorRef.current
    if (!editor || !text) return
    editor.focus()
    const selection = window.getSelection()
    const range = selection?.rangeCount ? selection.getRangeAt(0) : document.createRange()
    if (!selection?.rangeCount || !editor.contains(range.startContainer)) {
      const point = pointForOffset(editor, serializeEditableValue(editor).length)
      range.setStart(point.node, point.offset)
    }
    range.deleteContents()
    const node = document.createTextNode(text)
    range.insertNode(node)
    range.setStartAfter(node)
    range.collapse(true)
    selection?.removeAllRanges()
    selection?.addRange(range)
    if (text.includes('@') || text.includes('[creative-asset:')) {
      const offset = selectionOffsets(editor).start
      renderEditableContent(editor, serializeEditableValue(editor), assets)
      setEditorSelection(editor, offset)
      setMention(null)
    }
    emitChange()
  }

  function removeReference(chip: HTMLElement) {
    const editor = editorRef.current
    if (!editor) return
    const offset = offsetForPoint(editor, chip, 0)
    chip.remove()
    setEditorSelection(editor, offset)
    emitChange()
    editor.focus()
  }

  return (
    <div className="sf-prompt-edit">
      <div className="sf-prompt-edit-tools">
        <button
          type="button"
          className="sf-prompt-ref-btn"
          title="插入素材引用（也可以直接输入 @）"
          /* 打磨17：读屏名保持「插入图片引用」—— ClipPromptEditor.test.tsx 按这个名字找按钮（打磨16 改名后单测会找不到） */
          aria-label="插入图片引用"
          onMouseDown={(event) => event.preventDefault()}
          onClick={openPicker}
        >
          <IconImage size={14} />
        </button>
      </div>
      <div
        ref={editorRef}
        className="sf-prompt-area sf-prompt-rich"
        contentEditable
        suppressContentEditableWarning
        role="textbox"
        aria-label="视频提示词"
        aria-multiline="true"
        aria-autocomplete="list"
        aria-controls={mention ? menuId : undefined}
        aria-activedescendant={options.length ? `${menuId}-${highlighted}` : undefined}
        data-placeholder="视频提示词：场景 / 角色状态 / 画面 / 台词 / 声音"
        onInput={() => {
          if (compositionBase.current !== null) return
          emitChange()
          syncMention()
        }}
        onCompositionStart={() => {
          compositionBase.current = value
        }}
        onCompositionEnd={(event) => {
          compositionBase.current = null
          if (assetsSignatureRef.current !== assetsSignature) {
            refreshEditor(event.currentTarget, serializeEditableValue(event.currentTarget), true)
          }
          emitChange()
          syncMention()
        }}
        onClick={(event) => {
          const target = event.target
          if (!(target instanceof Element)) return
          const remove = target.closest('.sf-prompt-inline-ref-remove')
          const chip = target.closest<HTMLElement>('.sf-prompt-inline-ref')
          if (remove && chip) {
            event.preventDefault()
            removeReference(chip)
            return
          }
          if (chip?.dataset.previewUrl) {
            setPreview({
              src: mediaUrl(chip.dataset.previewUrl),
              thumb: thumbUrl(chip.dataset.previewUrl, 320),
              title: chip.dataset.previewTitle || '',
            })
            return
          }
          if (!chip) syncMention()
        }}
        onPointerDown={(event) => {
          if (!(event.target instanceof Element)) return
          const chip = event.target.closest<HTMLElement>('.sf-prompt-inline-ref')
          if (chip) {
            event.preventDefault()
            if (
              !event.target.closest('.sf-prompt-inline-ref-remove') &&
              chip.dataset.previewUrl
            ) {
              setPreview({
                src: mediaUrl(chip.dataset.previewUrl),
                thumb: thumbUrl(chip.dataset.previewUrl, 320),
                title: chip.dataset.previewTitle || '',
              })
            }
          }
        }}
        onKeyDown={(event) => {
          /* 让输入法处理选词和确认，避免 Enter 插入素材或换行、Esc 关闭外层面板。 */
          if (isComposing(event.nativeEvent)) {
            event.stopPropagation()
            return
          }
          if (mention && event.key === 'Escape') {
            event.preventDefault()
            /* 只关 @ 菜单，别连带关掉外面的弹窗 / 助手面板 */
            event.stopPropagation()
            setMention(null)
            return
          }
          if (mention && options.length > 0) {
            if (event.key === 'ArrowDown') {
              event.preventDefault()
              setHighlightedId(options[(highlighted + 1) % options.length].id)
              return
            }
            if (event.key === 'ArrowUp') {
              event.preventDefault()
              setHighlightedId(options[(highlighted - 1 + options.length) % options.length].id)
              return
            }
            if (event.key === 'Enter') {
              event.preventDefault()
              insertAsset(options[highlighted])
              return
            }
          }
          if (event.key === 'Enter') {
            event.preventDefault()
            insertPlainText('\n')
          }
        }}
        onKeyUp={(event) => {
          if (isComposing(event.nativeEvent)) return
          if (!['ArrowDown', 'ArrowUp', 'Enter', 'Escape'].includes(event.key)) syncMention()
        }}
        onPaste={(event) => {
          event.preventDefault()
          insertPlainText(event.clipboardData.getData('text/plain'))
        }}
        onBlur={(event) => {
          /* 11-26 打磨16：焦点离开输入框就收起 @ 菜单（点菜单项不会失焦，不受影响） */
          setMention(null)
          const editor = event.currentTarget
          if (Array.from(editor.childNodes).some(node => node.nodeType === Node.TEXT_NODE && node.textContent?.includes('@'))) {
            renderEditableContent(editor, serializeEditableValue(editor), assets)
          }
          onBlur?.()
        }}
        onScroll={() => {
          if (mention) updateMenuPosition()
        }}
      />
      {mention ? (
        <div ref={menuRef} id={menuId} role="listbox" aria-label="可引用的素材" className="sf-atlist" style={position}>
          {options.length > 0 ? (
            options.map((asset, index) => (
              <button
                key={asset.id}
                type="button"
                id={`${menuId}-${index}`}
                role="option"
                aria-selected={index === highlighted}
                tabIndex={-1}
                className={`sf-atitem${index === highlighted ? ' on' : ''}`}
                onMouseDown={(event) => event.preventDefault()}
                onPointerMove={(event) => {
                  if (event.pointerType !== 'touch' && index !== highlighted) setHighlightedId(asset.id)
                }}
                onClick={() => insertAsset(asset)}
              >
                {asset.image_url ? (
                  <img src={thumbUrl(asset.image_url, 64)} alt="" loading="lazy" decoding="async" />
                ) : (
                  <span className="sf-atph" />
                )}
                <span className="sf-atname" title={asset.name}>{asset.name}</span>
              </button>
            ))
          ) : (
            <div className="sf-small sf-muted" style={{ padding: '6px 9px' }}>
              {mention.query.trim()
                ? `没有名字含「${mention.query.trim()}」的素材，按 Esc 收起`
                : assetsById.size ? '还没有出好图的素材：素材出好图后才能 @ 引用' : '项目里还没有素材'}
            </div>
          )}
        </div>
      ) : null}
      <Lightbox
        open={!!preview}
        src={preview?.src || ''}
        previewSrc={preview?.thumb}
        title={preview?.title}
        onClose={() => setPreview(null)}
      />
    </div>
  )
}

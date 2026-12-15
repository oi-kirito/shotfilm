import { useEffect, useRef } from 'react'
import { ClipboardPaste, FileText, PencilLine, RefreshCw, Upload, X } from 'lucide-react'
import { SCRIPT_CHAR_LIMIT, countChars } from './scriptFile'
import type { ScriptFileKind } from './scriptFile'

export type UploadFileInfo = { name: string; size: number; kind: ScriptFileKind; pages?: number }
/** title：用户手填的项目名称（可选）；留空时按原规则取文件名或正文第一句 */
export type UploadState = { mode: 'file' | 'paste'; text: string; file: UploadFileInfo | null; title?: string }
export const EMPTY_UPLOAD: UploadState = { mode: 'file', text: '', file: null }

const KIND_LABEL: Record<ScriptFileKind, string> = { txt: 'TXT', docx: 'DOCX', pdf: 'PDF' }
/** p12：正文太短时提醒一句（不拦）：几十个字分析出来往往只有一集、几个镜头 */
const SHORT_SCRIPT_CHARS = 200
const PREVIEW_CHARS = 6000
const NOTE_STYLE = { fontSize: 12, lineHeight: 1.6, color: '#b9b2d6', marginTop: 6 } as const

function sizeText(n: number) {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

/**
 * 首页「上传剧本」标签的中间区域（照 SHUO）：
 * 空态 = 上传区（标题 + 说明 + 「上传剧本」「粘贴文本」），可把文件拖进来；
 * 读入后 = 文件卡（文件名 / 字数 / 重新选择 / 移除）+ 正文预览；
 * 粘贴 = 文本框 + 字数统计。
 */
export default function UploadPanel({
  state,
  onChange,
  parsing,
  error,
  dragging,
  onPick,
  onSubmitShortcut,
}: {
  state: UploadState
  onChange: (next: UploadState) => void
  /** 正在解析时的进度文字；null = 空闲 */
  parsing: string | null
  /** 上一次读文件失败的原因（常驻显示，toast 容易错过） */
  error: string | null
  /** 正有文件拖在页面上 */
  dragging: boolean
  onPick: () => void
  onSubmitShortcut: () => void
}) {
  const areaRef = useRef<HTMLTextAreaElement>(null)
  const chars = countChars(state.text)
  const over = chars > SCRIPT_CHAR_LIMIT
  const short = chars > 0 && chars < SHORT_SCRIPT_CHARS
  /* 读文件 / 粘贴后出的错也要常驻显示（以前只有空状态上传区会显示，换文件失败时只剩一闪而过的 toast） */
  const errorLine = error ? <div className="sh-up-err" role="alert">{error}</div> : null
  const shortLine = short ? (
    <div style={NOTE_STYLE}>
      内容只有 {chars} 字，导入后 AI 会照原文分析，通常只能拆出 1 集、几个镜头。想让 AI 先扩写成完整故事，可以切到上面的「AI创作」。
    </div>
  ) : null

  /* 切到粘贴模式时光标直接进文本框 */
  const prevMode = useRef(state.mode)
  useEffect(() => {
    if (state.mode === 'paste' && prevMode.current !== 'paste') areaRef.current?.focus()
    prevMode.current = state.mode
  }, [state.mode])

  /* 可选的项目名称：粘贴和读入文件后都显示，留空则沿用文件名 / 正文第一句 */
  const nameField = (
    <label className="sh-up-name">
      <span>项目名称</span>
      <input
        type="text"
        value={state.title || ''}
        maxLength={60}
        onChange={(e) => onChange({ ...state, title: e.target.value })}
        placeholder={state.file ? '可选，留空则用文件名' : '可选，留空则取正文第一句'}
        aria-label="项目名称（可选）"
      />
    </label>
  )

  if (parsing) {
    return (
      <div className="sh-up sh-up-zone is-busy" aria-live="polite">
        <span className="sf-spin lg" />
        <div className="sh-up-title">{parsing}</div>
        <div className="sh-up-desc">较大的 PDF 可能需要几秒钟，请稍候</div>
      </div>
    )
  }

  if (state.mode === 'paste') {
    return (
      <div className="sh-up sh-up-paste">
        <div className="sh-box-head">
          <span>{state.file ? `编辑「${state.file.name}」的文本` : '粘贴剧本文本'}</span>
          <span className="sh-up-links">
            <button type="button" className="sh-link" onClick={onPick}>
              <Upload size={13} />
              改为上传文件
            </button>
            {!state.text.trim() && (
              <button type="button" className="sh-link" onClick={() => onChange({ ...state, mode: 'file' })}>
                返回
              </button>
            )}
          </span>
        </div>
        {nameField}
        <textarea
          ref={areaRef}
          className="sh-textarea"
          value={state.text}
          onChange={(e) => onChange({ ...state, text: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
              e.preventDefault()
              onSubmitShortcut()
            }
          }}
          placeholder="把剧本正文粘贴到这里（Ctrl + V）。支持对白、旁白、场景描写等任意格式，导入后会进入剧本分析。"
        />
        <div className={`sh-count${over ? ' is-over' : ''}`}>
          {over ? `已超出 ${(chars - SCRIPT_CHAR_LIMIT).toLocaleString()} 字 · ` : ''}
          {chars.toLocaleString()} / {SCRIPT_CHAR_LIMIT.toLocaleString()} 字
        </div>
        {shortLine}
        {errorLine}
      </div>
    )
  }

  if (state.file && state.text) {
    const f = state.file
    const meta = [KIND_LABEL[f.kind], `${chars.toLocaleString()} 字`, f.pages ? `${f.pages} 页` : '', sizeText(f.size)].filter(Boolean)
    return (
      <div className="sh-up sh-up-done">
        <div className="sh-up-file">
          <span className={`sh-up-ext k-${f.kind}`} aria-hidden="true">
            <FileText size={18} />
            <i>{KIND_LABEL[f.kind]}</i>
          </span>
          <div className="sh-up-file-main">
            <div className="sh-up-file-name" title={f.name}>{f.name}</div>
            <div className="sh-up-file-meta">{meta.join(' · ')}</div>
          </div>
          <div className="sh-up-file-acts">
            <button type="button" className="sh-up-act" title="在文本框里修改读入的内容" onClick={() => onChange({ ...state, mode: 'paste' })}>
              <PencilLine size={14} />
              编辑
            </button>
            <button type="button" className="sh-up-act" onClick={onPick}>
              <RefreshCw size={14} />
              重新选择
            </button>
            <button type="button" className="sh-up-act danger" onClick={() => onChange(EMPTY_UPLOAD)}>
              <X size={14} />
              移除
            </button>
          </div>
        </div>
        {nameField}
        <div className="sh-up-preview" tabIndex={0} aria-label="剧本内容预览">
          {state.text.length > PREVIEW_CHARS
            ? state.text.slice(0, PREVIEW_CHARS) + `\n……\n（预览只显示前 ${PREVIEW_CHARS.toLocaleString()} 个字符，导入时用全文；要改内容点右上角「编辑」）`
            : state.text}
        </div>
        {shortLine}
        {errorLine}
      </div>
    )
  }

  return (
    /* 上传入口只留一个：整块虚线区就是「选择文件」，不再另放一个「上传剧本」按钮（和上方标签重复） */
    <div
      className={`sh-up sh-up-zone is-pick${dragging ? ' is-drag' : ''}`}
      role="button"
      tabIndex={0}
      aria-label="选择剧本文件"
      onClick={onPick}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onPick()
        }
      }}
    >
      <span className="sh-up-ico" aria-hidden="true">
        <Upload size={22} />
      </span>
      <div className="sh-up-title">{dragging ? '松开即可读入剧本' : '点击选择剧本文件，或拖到这里'}</div>
      <div className="sh-up-desc">支持 TXT、DOCX、文本型 PDF，文本内容不超过 100000 字。</div>
      <div className="sh-up-btns">
        <button
          type="button"
          className="sh-up-btn"
          onClick={(e) => {
            e.stopPropagation()
            onChange({ ...state, mode: 'paste' })
          }}
        >
          <ClipboardPaste size={15} />
          改为粘贴文本
        </button>
      </div>
      {error ? (
        <div className="sh-up-err" role="alert">{error}</div>
      ) : null}
    </div>
  )
}

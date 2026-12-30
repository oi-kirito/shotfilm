import { type ReactNode, useEffect, useRef, useState } from 'react'
import { AlignLeft, ArrowUp, BookOpenText, Check, ChevronDown, ChevronRight, History, Image as ImageIcon, Languages, Maximize2, Minimize2, Music, PenLine, Square, Video, WandSparkles, X } from 'lucide-react'
import { api, thumbUrl } from '../lib/api'
import { friendlyError } from '../lib/friendlyError'
import { useAuth, useToast } from '../lib/store'
import { ElapsedClock } from './GenerationProgress'
import ModelPicker from './ModelPicker'
import '../styles/canvas-text.css'

const presets = [
  ['故事梗概', '根据以下设定写一段有冲突和转折的短剧梗概，结尾留下悬念。'],
  ['分镜脚本', '拆成可拍摄的分镜。每镜另起一行，以“镜头1（5秒）：”这样的连续编号和实际时长开头，避免表格。逐镜分行写“场景：”“在场角色：”“本镜道具：”和景别、运镜、动作，角色和素材名称保持一致。逐句另起一行，按“人名：原话”“人名（内心）：原话”或“旁白：原话”区分声源。'],
  ['角色设定', '写一份可用于连续拍摄的角色设定，明确外形、服装、性格和习惯动作。'],
  ['音乐描述', '为这段故事写配乐提示词，描述情绪变化、节奏、乐器和环境声。'],
]
type Task = 'write' | 'translate' | 'describe' | 'polish'
const taskLabel = { write: '生成文本', translate: '翻译提示词', describe: '图片反推提示词', polish: '优化提示词' }
type Draft = {
  instruction: string
  result?: { text: string; source: string; mode?: Task; mock?: boolean; image?: string; keepInstruction?: boolean }
  dismissed?: boolean
}

function readDraft(key: string): Draft {
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) || 'null')
    if (typeof saved?.instruction === 'string' && (!saved.result ||
      (typeof saved.result.text === 'string' && typeof saved.result.source === 'string'))) return saved
  } catch { /* 禁用站点存储时仍能在当前节点写作。 */ }
  return { instruction: '' }
}

type Props = {
  projectId: string
  nodeId: string
  setPending: (id: string, pending: boolean) => void
  expanded: boolean
  setExpanded: (expanded: boolean) => void
  active: boolean
  outputs?: ReactNode
  empty: boolean
  source: string
  model: string
  onModel: (model: string) => void
  onWrite: (type?: 'image_generation' | 'video_generation' | 'audio_generation') => void
  onSelect: () => void
  onAdopt: (text: string) => void
  getPolishContext: () => object
  onRestore?: () => void
}

export default function CanvasTextTools({
  projectId, nodeId, setPending, expanded, setExpanded, active, outputs, empty, source, model, onModel, onWrite, onSelect, onAdopt, getPolishContext, onRestore,
}: Props) {
  const input = useRef<HTMLTextAreaElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const request = useRef<AbortController | null>(null)
  const { user } = useAuth()
  const toast = useToast()
  const storageKey = `sf-text-draft:${user?.id}:${projectId}:${nodeId}`
  const [draft, setDraft] = useState(() => readDraft(storageKey))
  const { instruction } = draft
  const result = draft.dismissed ? undefined : draft.result
  const [compare, setCompare] = useState(false)
  const [showPresets, setShowPresets] = useState(false)
  const [task, setTask] = useState<{ mode: Task; since: number }>()
  const [uploaded, setUploaded] = useState('')
  const [error, setError] = useState('')
  const storageFailed = useRef(false)
  useEffect(() => {
    try {
      if (draft.instruction || draft.result) sessionStorage.setItem(storageKey, JSON.stringify(draft))
      else sessionStorage.removeItem(storageKey)
      storageFailed.current = false
    } catch { storageFailed.current = true }
  }, [storageKey, draft])
  useEffect(() => {
    if (!task) return
    setPending(nodeId, true)
    return () => setPending(nodeId, false)
  }, [task, nodeId, setPending])
  useEffect(() => () => request.current?.abort(), [])
  useEffect(() => { if (!active) { setShowPresets(false); setCompare(false) } }, [active])

  const busy = !!task
  const body = source.trim()
  const instructionLength = Array.from(instruction.trim()).length
  const canWrite = instructionLength > 0 && instructionLength <= 4000 && !busy
  const preset = presets.find(([, prompt]) => instruction === prompt || instruction.startsWith(prompt + '\n'))
  const custom = preset ? instruction.slice(preset[1].length + 1) : instruction
  const stale = !!result && result.source !== source
  const preview = result?.image || (task?.mode === 'describe' ? uploaded : '')
  const status = task ? taskLabel[task.mode] + '中…' : result ? '草稿待采用' : error ? '生成失败' : draft.result ? '可找回草稿' : '已暂存指令'

  function editInstruction(next: string) {
    setDraft(draft.result
      ? { instruction: next, dismissed: true, result: { ...draft.result, keepInstruction: true } }
      : { instruction: next })
    setError('')
  }

  function applyText(text: string) {
    if (!text.trim()) return
    onAdopt(text)
    setDraft(result ? { instruction: result.keepInstruction ? instruction : '' } : { ...draft, instruction: '' })
    setError('')
    setCompare(false)
    setExpanded(false)
    setShowPresets(false)
  }

  async function run(mode: Task, file?: File) {
    if (request.current || busy) return
    if (file || mode !== 'describe') setUploaded('')
    const original = mode === 'translate' && !body ? instruction : source
    if (mode === 'polish' && Array.from(body).length > 4000) return setError('优化提示词最多支持 4000 字，长文请在下方输入改写要求。')
    if (Array.from(original).length > 20000) return setError('原文超过 2 万字，请分段处理。')
    if (file && file.size > 15 * 1024 * 1024) return setError('图片超过 15 MB，请压缩后再试。')
    const controller = new AbortController()
    request.current = controller
    setTask({ mode, since: Date.now() })
    setError('')
    setShowPresets(false)
    // Gemini 在本机排队后才开始计时，等待桌面端返回具体结果，仍可随时停止等待。
    const timeoutMs = /^(gemini-desktop|gemini-personal):/.test(model) ? 0
      : model.startsWith('codex-personal:') ? 680000 : !model || model.startsWith('codex-local:') ? 640000 : 130000
    const options = { method: 'POST', signal: controller.signal, timeoutMs }
    try {
      let text: string
      let mock = false
      let image: string | undefined
      if (mode === 'polish') {
        const out = await api<{ prompt: string; mock?: boolean }>('/generations/prompt', {
          ...options, body: { text: body, source_prompt: body, ...getPolishContext() },
        })
        text = out.prompt
        mock = !!out.mock
      } else if (mode === 'describe') {
        image = uploaded
        if (file) {
          const form = new FormData()
          form.append('file', file)
          form.append('project_id', projectId)
          const { asset } = await api<{ asset: { url: string } }>('/assets/upload', { ...options, body: form })
          image = asset.url
          setUploaded(image)
        }
        const out = await api<{ prompt: string }>('/projects/' + projectId + '/canvas/describe-image', {
          ...options, body: { url: image, model_str: model || null },
        })
        text = out.prompt
      } else {
        const out = await api<{ text: string }>('/generations/text-draft', {
          ...options, body: {
            mode, source: original,
            instruction: mode === 'write' ? instruction.trim() : '', model_str: model || null,
          },
        })
        text = out.text
      }
      if (!text?.trim()) throw new Error('没有收到文本，请重试。')
      const keepInstruction = mode !== 'write' && (mode !== 'translate' || !!body)
      if (!controller.signal.aborted) {
        setUploaded('')
        setDraft({ instruction, result: { text, source, mode, mock, image, keepInstruction } })
      }
    } catch (err) {
      if (!controller.signal.aborted) setError(friendlyError(err).text)
    } finally {
      if (request.current === controller) {
        request.current = null
        setTask(undefined)
      }
    }
  }

  return <>
    {empty && (task || result || (!active && (instruction || draft.result))) ? (
      <div className="sf-text-staged">
        <strong>{active && preview ? <><ImageIcon size={15} />反推原图</> :
          active && task ? <><PenLine size={15} />{task.mode === 'describe' ? '正在上传图片' : '写作指令'}</> :
          <>{task ? <span className="sf-spin" /> : <PenLine size={15} />}{status}</>}</strong>
        {preview ? <img src={thumbUrl(preview, 480)} alt="反推原图" /> :
          <div>{active && instruction ? instruction : draft.result?.text || instruction}</div>}
      </div>
    ) : empty && <div className="sf-text-start" onDoubleClick={e => { e.stopPropagation(); onWrite() }}>
      <AlignLeft size={44} strokeWidth={2.8} aria-hidden />
      <small>开始创作</small>
      <div className="nodrag" data-canvas-no-drag onPointerDown={e => e.stopPropagation()} onClick={e => e.stopPropagation()}
        onDoubleClick={e => e.stopPropagation()}>
        <button type="button" onClick={() => onWrite()}><PenLine />自己编写内容<ChevronRight /></button>
        <button type="button" onClick={() => onWrite('image_generation')} title="连接图片节点，写好文字后再生成"><ImageIcon />文生图<ChevronRight /></button>
        <button type="button" onClick={() => onWrite('video_generation')} title="连接视频节点，写好文字后再生成"><Video />文生视频<ChevronRight /></button>
        <button type="button" disabled={busy || !!result} onClick={() => { onSelect(); fileInput.current?.click() }}
          title="选择并上传一张图片，使用文本模型解析"><ImageIcon />图片反推提示词<ChevronRight /></button>
        <button type="button" onClick={() => onWrite('audio_generation')} title="连接音乐节点，写好文字后再生成"><Music />文字生音乐<ChevronRight /></button>
        <input ref={fileInput} hidden type="file" accept="image/png,image/jpeg,image/webp" aria-label="选择反推图片" onChange={e => {
          const file = e.target.files?.[0]
          e.target.value = ''
          if (file) void run('describe', file)
        }} />
      </div>
    </div>}
    {!active && !empty && (task || draft.result || error || instruction) && (
      <span className="sf-text-pending">{status}</span>
    )}
    {active && <div className={'sf-node-composer sf-text-composer nodrag nowheel' + (expanded ? ' is-text-expanded' : '')}
      role="region" aria-label="文本生成编辑器" data-canvas-no-drag data-canvas-no-zoom
      onPointerDown={e => e.stopPropagation()} onClick={e => e.stopPropagation()} onDoubleClick={e => e.stopPropagation()}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) { e.stopPropagation(); return }
        if ((result || instruction) && (e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 's') {
          e.stopPropagation()
          e.preventDefault()
          if (e.repeat) return
          if (storageFailed.current) toast.warn('浏览器无法暂存，请先复制内容或写入正文')
          else toast.ok((result ? '草稿' : '写作指令') + '已暂存到当前标签页，未改动正文')
          return
        }
        if (e.key === 'Escape' && (expanded || showPresets || compare)) {
          e.stopPropagation()
          if (showPresets) setShowPresets(false)
          else if (compare) setCompare(false)
          else setExpanded(false)
        }
      }}>
        {outputs}
        <div className="sf-write-head">
          {task ? <>
            <strong role="status"><span className="sf-spin" />{status}</strong>
            <ElapsedClock since={task.since} running />
          </> : result ? <>
            <strong>{result.mode === 'polish' ? '优化结果' : '草稿'}<small>{Array.from(result.text.trim()).length} 字</small></strong>
            {result.mock && <small>本地规则</small>}
            {result.source && <button type="button" aria-pressed={compare} onClick={() => setCompare(!compare)}>
              {compare ? '返回草稿' : '对照原文'}
            </button>}
          </> : <>
            <button type="button" aria-expanded={showPresets} aria-label="预设提示词" onClick={() => setShowPresets(!showPresets)}>
              <BookOpenText />{preset?.[0] || '预设提示词'}<ChevronDown />
            </button>
            {preset && <button type="button" aria-label="移除预设" title="移除预设"
              onClick={() => { editInstruction(custom); setShowPresets(false); input.current?.focus() }}><X /></button>}
            {draft.result && <button type="button" className="sf-write-recover" title="找回上次取消的草稿" onClick={() => {
              setDraft({ ...draft, dismissed: false })
              setShowPresets(false)
              setError('')
            }}><History />找回草稿</button>}
            {!body && !!instructionLength && !preset && <button type="button" title="不调用模型，直接写入" onClick={() => applyText(instruction)}>直接用作正文</button>}
          </>}
          <button type="button" title={expanded ? '收起' : '展开编辑'} aria-label={expanded ? '收起编辑' : '展开编辑'}
            onClick={() => setExpanded(!expanded)}>{expanded ? <Minimize2 /> : <Maximize2 />}</button>
        </div>
        {showPresets && <div className="sf-write-presets">
          {presets.map(([name, prompt]) => <button type="button" key={name} title={prompt} aria-pressed={preset?.[0] === name} onClick={() => {
            const next = [prompt, custom].filter(Boolean).join('\n')
            if (Array.from(next.trim()).length > 4000) return setError('加入预设后将超过 4000 字，请先缩短写作指令。')
            editInstruction(next)
            setShowPresets(false)
            input.current?.focus()
          }}>{preset?.[0] === name && <Check size={13} />}{name}</button>)}
        </div>}
        {result ? <>
          <div className={'sf-write-drafts' + (compare ? ' is-comparing' : '')}>
            {compare && <label>原文
              <textarea className="sf-write-input is-result" aria-label="生成前的原文" readOnly value={result.source} />
            </label>}
            <label>{compare && '草稿 · 可编辑'}
              <textarea className="sf-write-input is-result" aria-label={result.mode === 'polish' ? '优化后的提示词' : '待采用的文本'} value={result.text}
                onChange={e => setDraft({ instruction, result: { ...result, text: e.target.value } })}
                onKeyDown={e => {
                  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                    e.preventDefault()
                    if (!stale) applyText(result.text)
                  }
                }} />
            </label>
          </div>
          {stale && <div className="sf-write-error" role="status">正文已修改，可追加草稿，原有内容会保留。</div>}
          <div className="sf-write-review">
            <button type="button" title="返回写作，保留这份草稿" onClick={() => { setDraft({ ...draft, dismissed: true }); setCompare(false) }}>取消</button>
            {(body || stale) && <button type="button" disabled={!result.text.trim()} onClick={() => {
              const gap = !source || source.endsWith('\n\n') ? '' : source.endsWith('\n') ? '\n' : '\n\n'
              applyText(source + gap + result.text)
            }}>追加到正文</button>}
            <button type="button" className="primary" title="采用草稿 (Ctrl+Enter)" disabled={stale || !result.text.trim()}
              onClick={() => applyText(result.text)}>采用</button>
          </div>
        </> : <>
          {task ? <div className="sf-write-wait">可切换到其他节点，完成后回这里查看草稿。</div> :
          <textarea ref={input} className="sf-write-input" aria-label="AI 写作指令" value={instruction}
            placeholder={body ? (outputs ? '想怎么修改这段正文？' : '想怎么修改正文？例如，保留对白，补充镜头动作。') : '写下你想讲的故事、场景或角色设定…'}
            onChange={e => editInstruction(e.target.value)}
            onFocus={() => setShowPresets(false)}
            onKeyDown={e => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault()
                if (canWrite) void run('write')
              }
            }} />}
          {!task && (error || instructionLength > 4000) && <div role="alert" className="sf-write-error">
            {error && uploaded && <img src={thumbUrl(uploaded, 160)} alt="已上传的图片" />}
            {error || `写作指令限 4000 字，已超出 ${instructionLength - 4000} 字。${!body && !preset ? '可直接用作正文。' : '请精简后生成。'}`}
            {error && uploaded && <button type="button" onClick={() => void run('describe')}>重试反推</button>}
          </div>}
          <div className="sf-node-composer-foot sf-prompt-node-actions">
            <div className="sf-node-composer-model">
              <ModelPicker scene="text_generation" value={model} onChange={onModel}
                autoDefault={false} preserveUnavailable disabled={busy} dark />
            </div>
            {!task && <>
              {instructionLength > 3500 && instructionLength <= 4000 && <small>{instructionLength}/4000</small>}
              {onRestore && <button type="button" onClick={onRestore}>恢复原文</button>}
              {body && <button type="button" aria-label="AI 优化提示词" title="AI 优化提示词" onClick={() => void run('polish')}>
                <WandSparkles />
              </button>}
              <button type="button" aria-label="翻译提示词" title={body ? '中英互译正文' : '中英互译输入内容'}
                disabled={!body && !instruction.trim()} onClick={() => void run('translate')}><Languages /></button>
            </>}
            {task ? <button type="button" title="停止等待，已提交的请求可能仍在运行" onClick={() => request.current?.abort()}><Square />停止等待</button> :
              <button type="button" className="sf-node-composer-send" title="生成文本 (Ctrl+Enter)" aria-label="生成文本"
                disabled={!canWrite} onClick={() => void run('write')}><ArrowUp /></button>}
          </div>
        </>}
    </div>}
  </>
}

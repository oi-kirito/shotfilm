import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type JSX,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { createPortal } from 'react-dom'
import {
  Eraser,
  Image as ImageIcon,
  ImageOff,
  Info,
  LoaderCircle,
  PaintBucket,
  Pencil,
  Redo2,
  Save,
  Square,
  SquarePlus,
  Trash2,
  Type,
  Undo2,
  X,
} from 'lucide-react'
import { mediaUrl } from '../lib/api'
import { useAsk, useToast } from '../lib/store'
import '../styles/canvas-annotate.css'

/* 图片标注编辑器：底图层 + 标注层两张 canvas，都按图片原始像素绘制，CSS 缩放进视口。
   画笔 / 橡皮的粗细按「屏幕像素」理解（和鼠标圆圈一样大），落到图上时再换算成图片像素。 */

type Tool = 'brush' | 'rect' | 'fill' | 'text' | 'eraser'
type Pt = { x: number; y: number }
type TextDraft = { x: number; y: number; sx: number; sy: number; value: string }

const HISTORY_LIMIT = 40
const PALETTE = ['#ff3b30', '#ffcc00', '#34c759', '#0a84ff', '#8b6bff', '#ffffff', '#000000']
const TOOL_LABEL: Record<Tool, string> = {
  brush: '画笔 (B)',
  rect: '矩形 (R)',
  fill: '填充 (G)',
  text: '文字 (T)',
  eraser: '橡皮擦 (E)',
}

function hexToRgb(hex: string): [number, number, number] {
  const value = hex.replace('#', '')
  const full = value.length === 3 ? value.split('').map((c) => c + c).join('') : value
  const n = parseInt(full, 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

/** 扫描线洪水填充：按「当前看到的画面」（底图 + 标注）找连通区域，结果只写进标注层 */
function floodFill(
  composite: ImageData,
  target: ImageData,
  sx: number,
  sy: number,
  rgb: [number, number, number],
  tolerance = 40,
): boolean {
  const { width, height, data } = composite
  const x0 = Math.floor(sx)
  const y0 = Math.floor(sy)
  if (x0 < 0 || y0 < 0 || x0 >= width || y0 >= height) return false
  const start = (y0 * width + x0) * 4
  const sr = data[start]
  const sg = data[start + 1]
  const sb = data[start + 2]
  const sa = data[start + 3]
  const seen = new Uint8Array(width * height)
  const match = (index: number) => {
    const o = index * 4
    return (
      Math.abs(data[o] - sr) <= tolerance &&
      Math.abs(data[o + 1] - sg) <= tolerance &&
      Math.abs(data[o + 2] - sb) <= tolerance &&
      Math.abs(data[o + 3] - sa) <= tolerance
    )
  }
  const out = target.data
  const stack: number[] = [x0, y0]
  let painted = 0
  while (stack.length) {
    const y = stack.pop() as number
    let x = stack.pop() as number
    let index = y * width + x
    while (x >= 0 && !seen[index] && match(index)) {
      x -= 1
      index -= 1
    }
    x += 1
    index += 1
    let up = false
    let down = false
    while (x < width && !seen[index] && match(index)) {
      seen[index] = 1
      const o = index * 4
      out[o] = rgb[0]
      out[o + 1] = rgb[1]
      out[o + 2] = rgb[2]
      out[o + 3] = 255
      painted += 1
      if (y > 0) {
        const above = index - width
        if (!seen[above] && match(above)) {
          if (!up) {
            stack.push(x, y - 1)
            up = true
          }
        } else up = false
      }
      if (y < height - 1) {
        const below = index + width
        if (!seen[below] && match(below)) {
          if (!down) {
            stack.push(x, y + 1)
            down = true
          }
        } else down = false
      }
      x += 1
      index += 1
    }
  }
  if (!painted) return false
  /* 向外扩 2 像素：盖住线条抗锯齿留下的半透明缝，填充和边框之间不会露白线 */
  let mask = seen
  for (let pass = 0; pass < 2; pass += 1) {
    const grown = new Uint8Array(mask)
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const index = y * width + x
        if (mask[index]) continue
        if (
          (x > 0 && mask[index - 1]) ||
          (x < width - 1 && mask[index + 1]) ||
          (y > 0 && mask[index - width]) ||
          (y < height - 1 && mask[index + width])
        ) {
          grown[index] = 1
          const o = index * 4
          out[o] = rgb[0]
          out[o + 1] = rgb[1]
          out[o + 2] = rgb[2]
          out[o + 3] = 255
        }
      }
    }
    mask = grown
  }
  return true
}

export default function CanvasAnnotateEditor(props: {
  src: string
  title?: string
  onClose: () => void
  onSave: (blob: Blob, mode: 'replace' | 'new') => void | Promise<void>
}) {
  const { src, title, onClose, onSave } = props
  const ask = useAsk()
  const toast = useToast()
  /* 统一确认框开着时，本编辑器的捕获阶段快捷键（Esc 关闭等）让给确认框 */
  const askingRef = useRef(false)
  const baseRef = useRef<HTMLCanvasElement>(null)
  const drawRef = useRef<HTMLCanvasElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const textInputRef = useRef<HTMLInputElement>(null)
  const bitmapRef = useRef<ImageBitmap | null>(null)

  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null)
  const [display, setDisplay] = useState<{ w: number; h: number }>({ w: 0, h: 0 })
  const [loadError, setLoadError] = useState('')
  const [tool, setTool] = useState<Tool>('brush')
  const [color, setColor] = useState('#ff3b30')
  const [size, setSize] = useState(40)
  const [showBase, setShowBase] = useState(true)
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [infoOpen, setInfoOpen] = useState(false)
  const [saving, setSaving] = useState<'replace' | 'new' | null>(null)
  const [cursor, setCursor] = useState<Pt | null>(null)
  const [textDraft, setTextDraftState] = useState<TextDraft | null>(null)
  /* 文字草稿同时放一份在 ref 里：回车提交后输入框卸载会再触发一次 blur，用 ref 防止重复落字 */
  const draftRef = useRef<TextDraft | null>(null)
  const setTextDraft = (value: TextDraft | null) => {
    draftRef.current = value
    setTextDraftState(value)
  }
  const [historyCount, setHistoryCount] = useState({ undo: 0, redo: 0 })
  const [dirty, setDirty] = useState(false)

  const undoRef = useRef<ImageData[]>([])
  const redoRef = useRef<ImageData[]>([])
  const strokeRef = useRef<{ points: Pt[]; startSnapshot: ImageData | null; origin: Pt } | null>(null)

  /* ---------- 载入图片（fetch → blob → bitmap，避免画布被跨域污染导致无法导出） ---------- */
  useEffect(() => {
    let cancelled = false
    setLoadError('')
    setNatural(null)
    ;(async () => {
      try {
        const response = await fetch(mediaUrl(src))
        if (!response.ok) throw new Error(`图片读取失败（${response.status}），文件可能已被删除或移动，暂时无法标注`)
        const bitmap = await createImageBitmap(await response.blob())
        if (cancelled) {
          bitmap.close()
          return
        }
        bitmapRef.current?.close()
        bitmapRef.current = bitmap
        setNatural({ w: bitmap.width, h: bitmap.height })
      } catch (error) {
        if (cancelled) return
        const message = (error as Error).message || ''
        setLoadError(
          /Failed to fetch|NetworkError|CORS/i.test(message)
            ? '图片加载失败：图片所在服务器不允许跨域读取，暂时无法标注'
            : message || '图片加载失败，暂时无法标注',
        )
      }
    })()
    return () => {
      cancelled = true
    }
  }, [src])

  useEffect(() => () => {
    bitmapRef.current?.close()
    bitmapRef.current = null
  }, [])

  /* 画布尺寸确定后把底图画上去，标注层清空 */
  useLayoutEffect(() => {
    if (!natural) return
    const base = baseRef.current
    const draw = drawRef.current
    const bitmap = bitmapRef.current
    if (!base || !draw || !bitmap) return
    base.width = natural.w
    base.height = natural.h
    draw.width = natural.w
    draw.height = natural.h
    base.getContext('2d')?.drawImage(bitmap, 0, 0)
    draw.getContext('2d')?.clearRect(0, 0, natural.w, natural.h)
    undoRef.current = []
    redoRef.current = []
    setHistoryCount({ undo: 0, redo: 0 })
    setDirty(false)
  }, [natural])

  /* 适配视口：最大 90vw × 78vh，小图最多放大 2 倍 */
  useEffect(() => {
    if (!natural) return
    const fit = () => {
      const scale = Math.min((window.innerWidth * 0.9) / natural.w, (window.innerHeight * 0.78) / natural.h, 2)
      setDisplay({ w: Math.round(natural.w * scale), h: Math.round(natural.h * scale) })
    }
    fit()
    window.addEventListener('resize', fit)
    return () => window.removeEventListener('resize', fit)
  }, [natural])

  /** 1 个屏幕像素 = 多少图片像素 */
  const ratio = natural && display.w ? natural.w / display.w : 1

  function ctx2d(): CanvasRenderingContext2D | null {
    return drawRef.current?.getContext('2d', { willReadFrequently: true }) ?? null
  }

  function snapshot(): ImageData | null {
    const ctx = ctx2d()
    if (!ctx || !natural) return null
    return ctx.getImageData(0, 0, natural.w, natural.h)
  }

  /** 每次改动前调用：把改动前的样子压进撤销栈 */
  const pushHistory = useCallback((data?: ImageData | null) => {
    const shot = data ?? snapshot()
    if (!shot) return
    undoRef.current.push(shot)
    if (undoRef.current.length > HISTORY_LIMIT) undoRef.current.shift()
    redoRef.current = []
    setHistoryCount({ undo: undoRef.current.length, redo: 0 })
    setDirty(true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [natural])

  const undo = useCallback(() => {
    const ctx = ctx2d()
    const previous = undoRef.current.pop()
    if (!ctx || !previous) return
    const current = snapshot()
    if (current) redoRef.current.push(current)
    ctx.putImageData(previous, 0, 0)
    setHistoryCount({ undo: undoRef.current.length, redo: redoRef.current.length })
    setDirty(true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [natural])

  const redo = useCallback(() => {
    const ctx = ctx2d()
    const next = redoRef.current.pop()
    if (!ctx || !next) return
    const current = snapshot()
    if (current) undoRef.current.push(current)
    ctx.putImageData(next, 0, 0)
    setHistoryCount({ undo: undoRef.current.length, redo: redoRef.current.length })
    setDirty(true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [natural])

  function clearAll() {
    const ctx = ctx2d()
    if (!ctx || !natural) return
    pushHistory()
    ctx.clearRect(0, 0, natural.w, natural.h)
  }

  /* ---------- 指针 ---------- */
  function toImage(event: { clientX: number; clientY: number }): Pt {
    const rect = drawRef.current?.getBoundingClientRect()
    if (!rect || !natural || !rect.width) return { x: 0, y: 0 }
    return {
      x: ((event.clientX - rect.left) * natural.w) / rect.width,
      y: ((event.clientY - rect.top) * natural.h) / rect.height,
    }
  }

  function updateCursor(event: { clientX: number; clientY: number }) {
    const rect = stageRef.current?.getBoundingClientRect()
    if (!rect) return
    setCursor({ x: event.clientX - rect.left, y: event.clientY - rect.top })
  }

  function setupStroke(ctx: CanvasRenderingContext2D) {
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    ctx.lineWidth = Math.max(1, size * ratio)
    ctx.strokeStyle = color
    ctx.fillStyle = color
    ctx.globalCompositeOperation = tool === 'eraser' ? 'destination-out' : 'source-over'
  }

  function commitText() {
    const draft = draftRef.current
    if (!draft) return
    setTextDraft(null)
    const ctx = ctx2d()
    const value = draft?.value.trim()
    if (!ctx || !draft || !value) return
    pushHistory()
    const fontSize = Math.max(12, size) * ratio
    ctx.save()
    ctx.globalCompositeOperation = 'source-over'
    ctx.fillStyle = color
    ctx.font = `600 ${fontSize}px "PingFang SC", "Microsoft YaHei", sans-serif`
    ctx.textBaseline = 'top'
    ctx.fillText(value, draft.x, draft.y)
    ctx.restore()
  }

  function onPointerDown(event: ReactPointerEvent<HTMLCanvasElement>) {
    if (event.button !== 0 || !natural || saving) return
    event.preventDefault()
    setPaletteOpen(false)
    setInfoOpen(false)
    const ctx = ctx2d()
    if (!ctx) return
    const point = toImage(event)

    if (tool === 'text') {
      if (draftRef.current) {
        commitText()
        return
      }
      const rect = stageRef.current?.getBoundingClientRect()
      setTextDraft({
        x: point.x,
        y: point.y,
        sx: rect ? event.clientX - rect.left : 0,
        sy: rect ? event.clientY - rect.top : 0,
        value: '',
      })
      window.setTimeout(() => textInputRef.current?.focus(), 0)
      return
    }

    if (tool === 'fill') {
      const base = baseRef.current
      const draw = drawRef.current
      if (!base || !draw) return
      const comp = document.createElement('canvas')
      comp.width = natural.w
      comp.height = natural.h
      const cctx = comp.getContext('2d', { willReadFrequently: true })
      if (!cctx) return
      if (showBase) cctx.drawImage(base, 0, 0)
      cctx.drawImage(draw, 0, 0)
      const before = snapshot()
      if (!before) return
      const target = new ImageData(new Uint8ClampedArray(before.data), natural.w, natural.h)
      if (floodFill(cctx.getImageData(0, 0, natural.w, natural.h), target, point.x, point.y, hexToRgb(color))) {
        pushHistory(before)
        ctx.putImageData(target, 0, 0)
      }
      return
    }

    event.currentTarget.setPointerCapture(event.pointerId)
    const before = snapshot()
    strokeRef.current = { points: [point], startSnapshot: before, origin: point }
    pushHistory(before)
    if (tool === 'brush' || tool === 'eraser') {
      setupStroke(ctx)
      ctx.beginPath()
      ctx.arc(point.x, point.y, ctx.lineWidth / 2, 0, Math.PI * 2)
      ctx.save()
      ctx.fillStyle = color
      ctx.fill()
      ctx.restore()
    }
  }

  function onPointerMove(event: ReactPointerEvent<HTMLCanvasElement>) {
    updateCursor(event)
    const stroke = strokeRef.current
    const ctx = ctx2d()
    if (!stroke || !ctx) return
    const point = toImage(event)

    if (tool === 'rect') {
      if (stroke.startSnapshot) ctx.putImageData(stroke.startSnapshot, 0, 0)
      ctx.save()
      ctx.globalCompositeOperation = 'source-over'
      ctx.strokeStyle = color
      ctx.lineJoin = 'miter'
      ctx.lineWidth = Math.max(2, size / 4) * ratio
      const { origin } = stroke
      ctx.strokeRect(
        Math.min(origin.x, point.x),
        Math.min(origin.y, point.y),
        Math.abs(point.x - origin.x),
        Math.abs(point.y - origin.y),
      )
      ctx.restore()
      return
    }

    /* 画笔 / 橡皮：二次贝塞尔中点法，转折处圆滑不起棱角 */
    const points = stroke.points
    const last = points[points.length - 1]
    if (Math.hypot(point.x - last.x, point.y - last.y) < 0.6 * ratio) return
    points.push(point)
    setupStroke(ctx)
    const n = points.length
    if (n < 3) {
      ctx.beginPath()
      ctx.moveTo(points[0].x, points[0].y)
      ctx.lineTo(point.x, point.y)
      ctx.stroke()
      return
    }
    const p0 = points[n - 3]
    const p1 = points[n - 2]
    const p2 = points[n - 1]
    ctx.beginPath()
    ctx.moveTo((p0.x + p1.x) / 2, (p0.y + p1.y) / 2)
    ctx.quadraticCurveTo(p1.x, p1.y, (p1.x + p2.x) / 2, (p1.y + p2.y) / 2)
    ctx.stroke()
  }

  function onPointerUp(event: ReactPointerEvent<HTMLCanvasElement>) {
    const stroke = strokeRef.current
    if (!stroke) return
    strokeRef.current = null
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    const ctx = ctx2d()
    if (ctx) ctx.globalCompositeOperation = 'source-over'
    /* 矩形没拖出面积：当作误点，把这一步撤回 */
    if (tool === 'rect') {
      const point = toImage(event)
      if (Math.abs(point.x - stroke.origin.x) < 2 && Math.abs(point.y - stroke.origin.y) < 2) {
        const previous = undoRef.current.pop()
        if (ctx && previous) ctx.putImageData(previous, 0, 0)
        setHistoryCount({ undo: undoRef.current.length, redo: redoRef.current.length })
      }
    }
  }

  /* ---------- 保存 / 关闭 ---------- */
  async function save(mode: 'replace' | 'new') {
    if (!natural || saving) return
    commitText()
    const base = baseRef.current
    const draw = drawRef.current
    if (!base || !draw) return
    setSaving(mode)
    try {
      const out = document.createElement('canvas')
      out.width = natural.w
      out.height = natural.h
      const octx = out.getContext('2d')
      if (!octx) throw new Error('浏览器不支持图片导出')
      if (showBase) octx.drawImage(base, 0, 0)
      octx.drawImage(draw, 0, 0)
      const blob = await new Promise<Blob>((resolve, reject) => {
        out.toBlob((value) => (value ? resolve(value) : reject(new Error('图片导出失败'))), 'image/png')
      })
      await onSave(blob, mode)
      setDirty(false)
    } catch (error) {
      /* 打磨16：英文报错（网络断了、后端报错原文）换成人话；画好的标注还在，可以再点保存 */
      const message = (error as Error)?.message || ''
      toast.err(/[\u4e00-\u9fa5]/.test(message) ? message : '标注没保存上（可能连不上后端），画好的内容还在，可以再点一次保存')
    } finally {
      setSaving(null)
    }
  }

  const requestClose = useCallback(async () => {
    if (saving || askingRef.current) return
    if (dirty) {
      askingRef.current = true
      try {
        const yes = await ask.confirm({ title: '标注还没保存，确定要关闭吗？', body: '关闭后这次画的标注会丢掉。', okText: '不保存，关闭', cancelText: '继续标注', danger: true })
        if (!yes) return
      } finally {
        askingRef.current = false
      }
    }
    onClose()
  }, [ask, dirty, onClose, saving])

  /* ---------- 快捷键：捕获阶段拦截，不让画布的快捷键（删除节点、撤销等）误触发 ---------- */
  const keyRef = useRef<(event: KeyboardEvent) => void>(() => undefined)
  keyRef.current = (event: KeyboardEvent) => {
    if (askingRef.current) return
    const typing = event.target === textInputRef.current
    if (typing) return
    const key = event.key
    const mod = event.ctrlKey || event.metaKey
    let handled = true
    if (key === 'Escape') {
      if (paletteOpen || infoOpen) {
        setPaletteOpen(false)
        setInfoOpen(false)
      } else void requestClose()
    } else if (mod && key.toLowerCase() === 'z' && event.shiftKey) redo()
    else if (mod && key.toLowerCase() === 'z') undo()
    else if (mod && key.toLowerCase() === 'y') redo()
    else if (mod && key.toLowerCase() === 's') void save('replace')
    else if (mod) handled = false
    else if (key === 'b' || key === 'B') setTool('brush')
    else if (key === 'r' || key === 'R') setTool('rect')
    else if (key === 'g' || key === 'G') setTool('fill')
    else if (key === 't' || key === 'T') setTool('text')
    else if (key === 'e' || key === 'E') setTool('eraser')
    else if (key === '[') setSize((value) => Math.max(1, value - (event.shiftKey ? 10 : 2)))
    else if (key === ']') setSize((value) => Math.min(100, value + (event.shiftKey ? 10 : 2)))
    else if (key === 'Delete' || key === 'Backspace' || key === ' ') handled = true
    else handled = false
    if (handled) {
      event.preventDefault()
      event.stopPropagation()
    }
  }
  useEffect(() => {
    const listener = (event: KeyboardEvent) => keyRef.current(event)
    window.addEventListener('keydown', listener, true)
    /* 打磨17：打开时把焦点移进标注层（以前焦点留在后面画布的「标注」按钮上，按 Tab 会跑到画布里）；关掉后还给原来的按钮 */
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    document.querySelector<HTMLElement>('.ca-mask')?.focus({ preventScroll: true })
    return () => {
      window.removeEventListener('keydown', listener, true)
      if (opener?.isConnected) opener.focus({ preventScroll: true })
    }
  }, [])

  const showCircle = cursor && !textDraft && (tool === 'brush' || tool === 'eraser')
  const stageCursor = tool === 'text' ? 'text' : tool === 'brush' || tool === 'eraser' ? 'none' : 'crosshair'
  const stop = (event: { stopPropagation: () => void }) => event.stopPropagation()

  const toolButton = (key: Tool, icon: JSX.Element) => (
    <button
      type="button"
      className={`ca-btn${tool === key ? ' on' : ''}`}
      title={TOOL_LABEL[key]}
      aria-label={TOOL_LABEL[key]}
      aria-pressed={tool === key}
      onClick={() => {
        commitText()
        setTool(key)
      }}
    >
      {icon}
    </button>
  )

  return createPortal(
    <div
      className="ca-mask"
      role="dialog"
      aria-modal="true"
      tabIndex={-1}
      aria-label={title ? `标注：${title}` : '图片标注'}
      onPointerDown={stop}
      onClick={stop}
      onDoubleClick={stop}
      onWheel={stop}
      onContextMenu={(event) => {
        event.preventDefault()
        event.stopPropagation()
      }}
      onKeyDown={stop}
    >
      <div className="ca-toolbar" role="toolbar" aria-label="标注工具">
        <button type="button" className="ca-btn ca-close" title="关闭 (Esc)" aria-label="关闭" onClick={requestClose}>
          <X size={17} />
        </button>
        <span className="ca-sep" />
        <button
          type="button"
          className={`ca-btn${showBase ? '' : ' on'}`}
          title={showBase ? '隐藏底图（只看 / 只导出标注）' : '显示底图'}
          aria-label="底图开关"
          aria-pressed={!showBase}
          onClick={() => setShowBase((value) => !value)}
        >
          {showBase ? <ImageIcon size={17} /> : <ImageOff size={17} />}
        </button>
        {toolButton('brush', <Pencil size={17} />)}
        {toolButton('rect', <Square size={17} />)}
        {toolButton('fill', <PaintBucket size={17} />)}
        {toolButton('text', <Type size={17} />)}
        {toolButton('eraser', <Eraser size={17} />)}
        <span className="ca-sep" />
        <div className="ca-pop-anchor">
          <button
            type="button"
            className="ca-btn ca-color"
            title="颜色"
            aria-label="颜色"
            onClick={() => {
              setInfoOpen(false)
              setPaletteOpen((value) => !value)
            }}
          >
            <span style={{ background: color }} />
          </button>
          {paletteOpen ? (
            <div className="ca-pop ca-palette">
              {PALETTE.map((item) => (
                <button
                  key={item}
                  type="button"
                  className={item === color ? 'on' : ''}
                  style={{ background: item }}
                  aria-label={item}
                  onClick={() => {
                    setColor(item)
                    setPaletteOpen(false)
                  }}
                />
              ))}
              <label className="ca-custom" title="自定义颜色">
                <input type="color" value={color} onChange={(event) => setColor(event.target.value)} />
                <span>自定义</span>
              </label>
            </div>
          ) : null}
        </div>
        <div className="ca-size" title="粗细（[ 和 ] 调整）">
          <b>{size}</b>
          <input
            type="range"
            min={1}
            max={100}
            value={size}
            aria-label="粗细"
            onChange={(event) => setSize(Number(event.target.value))}
            style={{ '--ca-fill': `${size}%` } as CSSProperties}
          />
        </div>
        <span className="ca-sep" />
        <div className="ca-pop-anchor">
          <button
            type="button"
            className={`ca-btn${infoOpen ? ' on' : ''}`}
            title="快捷键"
            aria-label="快捷键"
            onClick={() => {
              setPaletteOpen(false)
              setInfoOpen((value) => !value)
            }}
          >
            <Info size={17} />
          </button>
          {infoOpen ? (
            <div className="ca-pop ca-info">
              <div><kbd>B</kbd> 画笔　<kbd>R</kbd> 矩形　<kbd>G</kbd> 填充</div>
              <div><kbd>T</kbd> 文字　<kbd>E</kbd> 橡皮擦</div>
              <div><kbd>[</kbd> <kbd>]</kbd> 调粗细（按住 Shift 一次 10）</div>
              <div><kbd>Ctrl</kbd>+<kbd>Z</kbd> 撤销　<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Z</kbd> / <kbd>Ctrl</kbd>+<kbd>Y</kbd> 重做</div>
              <div><kbd>Ctrl</kbd>+<kbd>S</kbd> 保存　<kbd>Esc</kbd> 关闭</div>
              <div className="ca-muted">文字：点击放置，回车确认，Esc 取消。隐藏底图时保存只导出标注层（透明背景，可当蒙版）。</div>
            </div>
          ) : null}
        </div>
        <button type="button" className="ca-btn" title="撤销 (Ctrl+Z)" aria-label="撤销" disabled={!historyCount.undo} onClick={undo}>
          <Undo2 size={17} />
        </button>
        <button type="button" className="ca-btn" title="重做 (Ctrl+Shift+Z)" aria-label="重做" disabled={!historyCount.redo} onClick={redo}>
          <Redo2 size={17} />
        </button>
        <button type="button" className="ca-btn" title="清空标注" aria-label="清空标注" disabled={!natural} onClick={clearAll}>
          <Trash2 size={17} />
        </button>
        <span className="ca-sep" />
        <button
          type="button"
          className="ca-btn ca-text"
          title="另存为新的图片节点，原图不变"
          disabled={!natural || Boolean(saving)}
          onClick={() => void save('new')}
        >
          {saving === 'new' ? <LoaderCircle size={16} className="ca-spin" /> : <SquarePlus size={16} />}
          <span>新画板</span>
        </button>
        <button
          type="button"
          className="ca-btn ca-primary"
          title="保存到当前节点 (Ctrl+S)"
          disabled={!natural || Boolean(saving)}
          onClick={() => void save('replace')}
        >
          {saving === 'replace' ? <LoaderCircle size={16} className="ca-spin" /> : <Save size={16} />}
          <span>保存</span>
        </button>
      </div>

      <div className="ca-body">
        {loadError ? (
          <div className="ca-state ca-error">{loadError}</div>
        ) : !natural ? (
          <div className="ca-state"><LoaderCircle size={20} className="ca-spin" /> 正在载入图片…</div>
        ) : null}
        <div
          ref={stageRef}
          className="ca-stage"
          style={{
            width: display.w,
            height: display.h,
            visibility: natural && !loadError ? 'visible' : 'hidden',
            cursor: stageCursor,
          }}
          onPointerLeave={() => setCursor(null)}
        >
          <canvas ref={baseRef} className="ca-layer" style={{ opacity: showBase ? 1 : 0 }} />
          <canvas
            ref={drawRef}
            className="ca-layer ca-draw"
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
          />
          {showCircle ? (
            <span
              className={`ca-cursor${tool === 'eraser' ? ' eraser' : ''}`}
              style={{ left: cursor.x, top: cursor.y, width: size, height: size }}
            />
          ) : null}
          {textDraft ? (
            <input
              ref={textInputRef}
              className="ca-text-input"
              value={textDraft.value}
              placeholder="输入文字，回车确认"
              style={{
                left: textDraft.sx,
                top: textDraft.sy,
                color,
                fontSize: Math.max(12, size),
                lineHeight: 1.1,
              }}
              onChange={(event) => setTextDraft({ ...textDraft, value: event.target.value })}
              onKeyDown={(event) => {
                event.stopPropagation()
                /* 打磨16：中文输入法选词时按的回车不算「确认文字」 */
                if (event.nativeEvent.isComposing || event.keyCode === 229) return
                if (event.key === 'Enter') {
                  event.preventDefault()
                  commitText()
                } else if (event.key === 'Escape') {
                  event.preventDefault()
                  setTextDraft(null)
                }
              }}
              onBlur={() => commitText()}
            />
          ) : null}
        </div>
      </div>
    </div>,
    document.body,
  )
}
